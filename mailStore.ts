import type { D1Database, D1PreparedStatement, R2Bucket } from '@cloudflare/workers-types';
import type { UnifiedThread } from './mailService';
import { matchRoutingRule } from './routingRules';

export type IncomingAlert = {
  threadId: string;
  subject: string;
  snippet: string;
  fromName: string;
  fromAddress: string;
  timestamp: string;
  messageId?: string;
  participants: { name: string; address: string }[];
  tags: string[];
  spamStatus?: 'suspected' | 'not_spam';
  clefDecision?: any;
};

// Keep individual attachment and message JSON payloads safely under Cloudflare D1's 1 MB value limit
const MAX_D1_ATTACHMENT_BASE64_CHARS = 450_000;
const MAX_D1_MESSAGE_ATTACHMENTS_CHARS = 700_000;
const R2_OFFLOAD_THRESHOLD_CHARS = 44_000; // ~32 KB binary
const LOOKUP_CHUNK_SIZE = 40;

function base64ToUint8Array(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function prepareAttachmentsForStorage(
  attachments: UnifiedThread['messages'][number]['attachments'],
  context: { inboxId: string; messageId: string; r2?: R2Bucket }
): Promise<string | null> {
  if (!attachments || attachments.length === 0) return null;
  let remainingBudget = MAX_D1_MESSAGE_ATTACHMENTS_CHARS;
  const safe: any[] = [];
  for (let idx = 0; idx < attachments.length; idx++) {
    const att: any = attachments[idx];
    const b64 = typeof att?.contentBase64 === 'string' ? att.contentBase64 : undefined;
    if (b64 && context.r2 && b64.length >= R2_OFFLOAD_THRESHOLD_CHARS) {
      try {
        const safeInbox = context.inboxId.replace(/[^a-zA-Z0-9._-]/g, '_');
        const safeMsg = context.messageId.replace(/[^a-zA-Z0-9._-]/g, '_');
        const r2Key = `attachments/${safeInbox}/${safeMsg}/${idx}`;
        const bytes = base64ToUint8Array(b64);
        await context.r2.put(r2Key, bytes, {
          httpMetadata: { contentType: att.type || 'application/octet-stream' },
          customMetadata: { filename: String(att.name || 'attachment').slice(0, 180) },
        });
        const { contentBase64: _dropped, dataUrl: _droppedUrl, ...meta } = att;
        safe.push({ ...meta, url: `/api/attachments/${encodeURIComponent(r2Key)}`, r2Key });
        continue;
      } catch (err) {
        console.warn('R2 attachment offload failed, falling back to D1 guard:', err);
      }
    }
    if (b64 && b64.length <= MAX_D1_ATTACHMENT_BASE64_CHARS && b64.length <= remainingBudget) {
      remainingBudget -= b64.length;
      safe.push(att);
    } else if (b64) {
      const { contentBase64: _dropped, dataUrl: _droppedDataUrl, ...meta } = att;
      safe.push({ ...meta, oversized: true });
    } else {
      safe.push(att);
    }
  }
  return JSON.stringify(safe);
}

/** Record permanent-delete tombstones so deleted emails are never resurrected by future IMAP/Gmail syncs. */
export async function recordDeletedMessageTombstones(db: D1Database, threadIds: string[]): Promise<void> {
  if (!threadIds.length) return;
  const now = new Date().toISOString();
  try {
    for (let i = 0; i < threadIds.length; i += 80) {
      const chunk = threadIds.slice(i, i + 80);
      const placeholders = chunk.map(() => '?').join(',');
      const { results } = await db
        .prepare(`SELECT inbox_id, id, message_id FROM messages WHERE thread_id IN (${placeholders})`)
        .bind(...chunk)
        .all<any>();
      const stmts: D1PreparedStatement[] = [];
      for (const row of results || []) {
        if (!row.inbox_id) continue;
        if (row.id) {
          stmts.push(
            db
              .prepare('INSERT OR REPLACE INTO deleted_messages (inbox_id, message_id, deleted_at) VALUES (?, ?, ?)')
              .bind(row.inbox_id, row.id, now)
          );
        }
        const norm = normalizeRfcMessageId(row.message_id);
        if (norm) {
          stmts.push(
            db
              .prepare('INSERT OR REPLACE INTO deleted_messages (inbox_id, message_id, deleted_at) VALUES (?, ?, ?)')
              .bind(row.inbox_id, norm, now)
          );
        }
      }
      for (let j = 0; j < stmts.length; j += 100) {
        await db.batch(stmts.slice(j, j + 100));
      }
    }
  } catch {
    // Gracefully skip if migration 0010 has not been applied yet
  }
}

/** Automatically purge threads that have remained in Trash longer than `retentionDays` (default 30). */
export async function purgeExpiredTrash(db: D1Database, retentionDays = 30): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  try {
    const { results } = await db
      .prepare("SELECT id FROM threads WHERE trashed_at IS NOT NULL AND trashed_at <= ? LIMIT 100")
      .bind(cutoff)
      .all<{ id: string }>();
    const ids = (results || []).map((r) => r.id).filter(Boolean);
    if (ids.length === 0) return 0;

    await recordDeletedMessageTombstones(db, ids);
    for (let i = 0; i < ids.length; i += 40) {
      const chunk = ids.slice(i, i + 40);
      const placeholders = chunk.map(() => '?').join(',');
      const stmts = [
        db.prepare(`DELETE FROM messages WHERE thread_id IN (${placeholders})`).bind(...chunk),
        db.prepare(`DELETE FROM email_decisions WHERE thread_id IN (${placeholders})`).bind(...chunk),
        db.prepare(`DELETE FROM email_decision_feedback WHERE thread_id IN (${placeholders})`).bind(...chunk),
        db.prepare(`DELETE FROM threads WHERE id IN (${placeholders})`).bind(...chunk),
      ];
      await db.batch(stmts);
      await db.prepare(`DELETE FROM threads_fts WHERE thread_id IN (${placeholders})`).bind(...chunk).run().catch(() => {});
    }
    return ids.length;
  } catch {
    return 0;
  }
}

/** Best-effort FTS5 full-text search index refresh for the given thread IDs. */
export async function syncThreadFtsIndex(db: D1Database, threadIds: string[]): Promise<void> {
  const unique = Array.from(new Set(threadIds.filter(Boolean)));
  if (!unique.length) return;
  try {
    for (let i = 0; i < unique.length; i += 40) {
      const chunk = unique.slice(i, i + 40);
      const placeholders = chunk.map(() => '?').join(',');
      const { results: threadRows } = await db
        .prepare(`SELECT id, subject, snippet, participants_json FROM threads WHERE id IN (${placeholders})`)
        .bind(...chunk)
        .all<any>();
      const { results: msgRows } = await db
        .prepare(`SELECT thread_id, body_text FROM messages WHERE thread_id IN (${placeholders})`)
        .bind(...chunk)
        .all<any>();
      const bodyByThread = new Map<string, string[]>();
      for (const m of msgRows || []) {
        const list = bodyByThread.get(m.thread_id) || [];
        if (m.body_text) list.push(String(m.body_text).slice(0, 4000));
        bodyByThread.set(m.thread_id, list);
      }
      const stmts: D1PreparedStatement[] = [];
      for (const row of threadRows || []) {
        let participantsText = '';
        try {
          const parsed = JSON.parse(row.participants_json || '[]');
          if (Array.isArray(parsed)) {
            participantsText = parsed
              .map((p: any) => `${p?.name || ''} ${p?.address || ''}`.trim())
              .filter(Boolean)
              .join(' ');
          }
        } catch {}
        const bodyJoined = (bodyByThread.get(row.id) || []).join('\n').slice(0, 12000);
        stmts.push(db.prepare('DELETE FROM threads_fts WHERE thread_id = ?').bind(row.id));
        stmts.push(
          db
            .prepare('INSERT INTO threads_fts (thread_id, subject, snippet, participants, body_text) VALUES (?, ?, ?, ?, ?)')
            .bind(row.id, row.subject || '', row.snippet || '', participantsText, bodyJoined)
        );
      }
      for (let j = 0; j < stmts.length; j += 80) {
        await db.batch(stmts.slice(j, j + 80));
      }
    }
  } catch {
    // Gracefully skip if FTS5 table is not present yet
  }
}

/** Canonicalize RFC Message-ID / In-Reply-To / References tokens so <id@x> and id@x always match. */
export function normalizeRfcMessageId(value?: string | null): string {
  if (!value) return '';
  const trimmed = String(value).trim();
  const bracketed = trimmed.match(/<([^>]+)>/);
  const inner = (bracketed ? bracketed[1] : trimmed).trim().toLowerCase();
  return inner;
}

function lookupVariants(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const norm = normalizeRfcMessageId(trimmed);
  const out = new Set<string>([trimmed]);
  if (norm) {
    out.add(norm);
    out.add(`<${norm}>`);
  }
  return Array.from(out);
}

function sanitizeAttachmentsForD1(attachments?: UnifiedThread['messages'][number]['attachments']) {
  if (!attachments || attachments.length === 0) return null;
  let remainingBudget = MAX_D1_MESSAGE_ATTACHMENTS_CHARS;
  const safe = attachments.map((att: any) => {
    const b64 = typeof att?.contentBase64 === 'string' ? att.contentBase64 : undefined;
    if (b64 && b64.length <= MAX_D1_ATTACHMENT_BASE64_CHARS && b64.length <= remainingBudget) {
      remainingBudget -= b64.length;
      return att;
    }
    if (b64) {
      // Preserve attachment metadata so oversized files never fail the entire D1 batch/sync
      const { contentBase64: _dropped, dataUrl: _droppedDataUrl, ...meta } = att;
      return { ...meta, oversized: true };
    }
    return att;
  });
  return JSON.stringify(safe);
}

function mergeParticipantsJson(
  existingJson: string | null | undefined,
  incoming: { name: string; address: string; avatar?: string }[]
): string {
  let existing: { name: string; address: string; avatar?: string }[] = [];
  try {
    const parsed = JSON.parse(existingJson || '[]');
    if (Array.isArray(parsed)) existing = parsed;
  } catch {}
  const seen = new Set<string>();
  const merged: { name: string; address: string; avatar?: string }[] = [];
  for (const person of [...existing, ...(incoming || [])]) {
    const key = (person?.address || person?.name || '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(person);
  }
  return JSON.stringify(merged);
}

/** Find an existing thread in an inbox matching any candidate message id or RFC reference. */
export async function findExistingThreadForReferences(
  db: D1Database,
  inboxId: string,
  candidates: string[]
): Promise<{ threadId: string; projectId: string } | null> {
  const expanded = Array.from(new Set(candidates.flatMap((c) => lookupVariants(c)).filter(Boolean)));
  if (expanded.length === 0) return null;

  for (let i = 0; i < expanded.length; i += LOOKUP_CHUNK_SIZE) {
    const chunk = expanded.slice(i, i + LOOKUP_CHUNK_SIZE);
    const lowerChunk = chunk.map((v) => v.toLowerCase());
    const placeholders = chunk.map(() => '?').join(',');
    const row = await db
      .prepare(
        `SELECT m.thread_id, t.project_id
         FROM messages m
         JOIN threads t ON t.id = m.thread_id
         WHERE m.inbox_id = ? AND (m.id IN (${placeholders}) OR LOWER(m.message_id) IN (${placeholders}))
         LIMIT 1`
      )
      .bind(inboxId, ...chunk, ...lowerChunk)
      .first<{ thread_id: string; project_id: string }>();
    if (row?.thread_id) {
      return { threadId: row.thread_id, projectId: row.project_id };
    }
  }
  return null;
}

/** Commit complete messages and their checkpoint together. A failed write is retryable. */
export async function saveMailThreads(
  db: D1Database,
  threads: UnifiedThread[],
  checkpoint?: D1PreparedStatement,
  options?: { r2?: R2Bucket }
): Promise<IncomingAlert[]> {
  const alerts: IncomingAlert[] = [];
  const statements: D1PreparedStatement[] = [];
  const now = new Date().toISOString();
  const touchedThreadIds: string[] = [];

  // Skip backup-forwarded IMAP copies (tagged with X-ProjectInbox-Recipient by our own Worker)
  // when that RFC Message-ID is already saved in any inbox; otherwise recover them into the original recipient inbox.
  const forwardedMessageIds = new Set<string>();
  const forwardedTargetEmails = new Set<string>();
  for (const thread of threads) {
    for (const m of thread.messages || []) {
      if (!m.forwardedFor) continue;
      forwardedTargetEmails.add(m.forwardedFor.toLowerCase());
      if (m.messageId) {
        for (const variant of lookupVariants(m.messageId)) forwardedMessageIds.add(variant.toLowerCase());
      }
    }
  }
  const existingGlobalRfcIds = new Set<string>();
  if (forwardedMessageIds.size > 0) {
    const allRfc = Array.from(forwardedMessageIds);
    for (let i = 0; i < allRfc.length; i += LOOKUP_CHUNK_SIZE) {
      const chunk = allRfc.slice(i, i + LOOKUP_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = await db
        .prepare(`SELECT message_id FROM messages WHERE LOWER(message_id) IN (${placeholders})`)
        .bind(...chunk)
        .all<{ message_id: string }>();
      for (const r of rows.results || []) {
        const norm = normalizeRfcMessageId(r.message_id);
        if (norm) existingGlobalRfcIds.add(norm);
      }
    }
  }
  const forwardedInboxByEmail = new Map<string, { id: string; project_id: string; channel: string; role: string }>();
  if (forwardedTargetEmails.size > 0) {
    const emails = Array.from(forwardedTargetEmails);
    const placeholders = emails.map(() => '?').join(',');
    const rows = await db
      .prepare(`SELECT id, project_id, email, channel, role FROM inboxes WHERE LOWER(email) IN (${placeholders})`)
      .bind(...emails)
      .all<any>();
    for (const r of rows.results || []) {
      const e = String(r.email || '').toLowerCase();
      if (e && !forwardedInboxByEmail.has(e)) forwardedInboxByEmail.set(e, r);
    }
  }

  const effectiveThreads: UnifiedThread[] = [];
  for (const rawThread of threads) {
    const keptMessages = (rawThread.messages || []).filter((m) => {
      if (!m.forwardedFor) return true;
      const norm = normalizeRfcMessageId(m.messageId);
      return !(norm && existingGlobalRfcIds.has(norm));
    });
    if (keptMessages.length === 0) continue;
    const forwardedEmail = keptMessages.find((m) => m.forwardedFor)?.forwardedFor?.toLowerCase();
    const targetInbox = forwardedEmail ? forwardedInboxByEmail.get(forwardedEmail) : undefined;
    if (targetInbox && targetInbox.id !== rawThread.inboxId) {
      effectiveThreads.push({
        ...rawThread,
        inboxId: targetInbox.id,
        projectId: targetInbox.project_id,
        channel: targetInbox.channel,
        inboxRole: targetInbox.role,
        messages: keptMessages.map((m) => ({
          ...m,
          inboxId: targetInbox.id,
          projectId: targetInbox.project_id,
          channel: targetInbox.channel,
          inboxRole: targetInbox.role,
        })),
      });
    } else {
      effectiveThreads.push(
        keptMessages.length === rawThread.messages.length ? rawThread : { ...rawThread, messages: keptMessages }
      );
    }
  }

  // Map both raw ids and normalized RFC Message-IDs -> thread_id without scanning the whole inbox table
  const known = new Map<string, string>();
  const tombstoned = new Set<string>();
  const knownThreadMeta = new Map<string, { projectId: string; participantsJson: string | null; tagsJson: string | null }>();

  const candidatesByInbox = new Map<string, Set<string>>();
  for (const thread of effectiveThreads) {
    if (!candidatesByInbox.has(thread.inboxId)) candidatesByInbox.set(thread.inboxId, new Set());
    const bucket = candidatesByInbox.get(thread.inboxId)!;
    for (const m of thread.messages || []) {
      if (m.id) bucket.add(m.id);
      for (const ref of [m.messageId, m.inReplyTo, ...(m.references || [])]) {
        if (!ref) continue;
        for (const variant of lookupVariants(ref)) bucket.add(variant);
      }
    }
  }

  for (const [inboxId, candidateSet] of candidatesByInbox.entries()) {
    const allCandidates = Array.from(candidateSet);
    for (let i = 0; i < allCandidates.length; i += LOOKUP_CHUNK_SIZE) {
      const chunk = allCandidates.slice(i, i + LOOKUP_CHUNK_SIZE);
      const lowerChunk = chunk.map((v) => v.toLowerCase());
      const placeholders = chunk.map(() => '?').join(',');
      const rows = await db
        .prepare(
          `SELECT id, message_id, thread_id
           FROM messages
           WHERE inbox_id = ? AND (id IN (${placeholders}) OR LOWER(message_id) IN (${placeholders}))`
        )
        .bind(inboxId, ...chunk, ...lowerChunk)
        .all<any>();
      for (const row of rows.results || []) {
        known.set(`${inboxId}:${row.id}`, row.thread_id);
        if (row.message_id) {
          known.set(`${inboxId}:${row.message_id}`, row.thread_id);
          const norm = normalizeRfcMessageId(row.message_id);
          if (norm) known.set(`${inboxId}:rfc:${norm}`, row.thread_id);
        }
      }
      // Check deleted_messages tombstones so permanently deleted messages are never resurrected
      try {
        const tombRows = await db
          .prepare(`SELECT message_id FROM deleted_messages WHERE inbox_id = ? AND message_id IN (${placeholders})`)
          .bind(inboxId, ...lowerChunk)
          .all<{ message_id: string }>();
        for (const tRow of tombRows.results || []) {
          if (tRow.message_id) tombstoned.add(`${inboxId}:${tRow.message_id.toLowerCase()}`);
        }
      } catch {
        // deleted_messages table optional before migration 0010
      }
    }
  }

  // Also fetch project_id and participants_json for any already-existing threads (both matched by RFC ref and by thread.id)
  const existingThreadIds = Array.from(
    new Set([...known.values(), ...effectiveThreads.map((t) => t.id)].filter(Boolean))
  );
  for (let i = 0; i < existingThreadIds.length; i += 80) {
    const chunk = existingThreadIds.slice(i, i + 80);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await db
      .prepare(`SELECT id, project_id, participants_json, tags_json FROM threads WHERE id IN (${placeholders})`)
      .bind(...chunk)
      .all<any>();
    for (const row of rows.results || []) {
      knownThreadMeta.set(row.id, {
        projectId: row.project_id,
        participantsJson: row.participants_json || null,
        tagsJson: row.tags_json || null,
      });
    }
  }

  for (const thread of effectiveThreads) {
    const key = (id: string) => `${thread.inboxId}:${id}`;
    const lookupKnown = (id?: string | null): string | undefined => {
      if (!id) return undefined;
      const direct = known.get(key(id));
      if (direct) return direct;
      const norm = normalizeRfcMessageId(id);
      return norm ? known.get(`${thread.inboxId}:rfc:${norm}`) : undefined;
    };

    // Reuse imported conversations and RFC references, always within this account.
    const candidates = thread.messages.flatMap((m) => [m.id, m.messageId, m.inReplyTo, ...(m.references || [])]).filter(Boolean) as string[];
    const threadId = candidates.map((id) => lookupKnown(id)).find(Boolean) || thread.id;
    const existingMeta = knownThreadMeta.get(threadId);
    // Preserve the project the user moved an existing thread into; for brand-new threads, check deterministic routing rules
    let resolvedProjectId = existingMeta?.projectId || thread.projectId;
    let resolvedTags = [...(thread.tags || [])];
    let resolvedArchived = Boolean(thread.isArchived);
    if (!existingMeta) {
      const firstInbound = thread.messages.find((m) => !m.isOutgoing) || thread.messages[0];
      const rule = await matchRoutingRule(db, {
        senderAddress: firstInbound?.from?.address,
        recipientAddress: firstInbound?.to?.[0]?.address,
        subject: thread.subject,
      });
      if (rule) {
        resolvedProjectId = rule.targetProjectId;
        if (rule.targetStream) {
          const tag =
            rule.targetStream === 'feed'
              ? 'STREAM_FEED'
              : rule.targetStream === 'paper_trail'
              ? 'STREAM_PAPER_TRAIL'
              : 'STREAM_PRIMARY';
          if (!resolvedTags.includes(tag)) resolvedTags.push(tag);
        }
        if (rule.autoArchive) resolvedArchived = true;
      }
    }
    const isTrashedImport = resolvedTags.some((t) => String(t).toUpperCase() === 'TRASH');

    const isTombstoned = (m: UnifiedThread['messages'][number]) => {
      if (m.id && tombstoned.has(`${thread.inboxId}:${m.id.toLowerCase()}`)) return true;
      const norm = normalizeRfcMessageId(m.messageId);
      return Boolean(norm && tombstoned.has(`${thread.inboxId}:${norm}`));
    };

    const messages = thread.messages.filter(
      (m) => !isTombstoned(m) && !lookupKnown(m.id) && !(m.messageId && lookupKnown(m.messageId))
    );
    const spamUpdate = thread.spamStatus === 'suspected' || thread.tags.includes('SPAM')
      ? db.prepare("UPDATE threads SET spam_status = 'suspected', spam_reason = ?, updated_at = ? WHERE id = ? AND spam_reviewed_at IS NULL AND spam_status IS NOT 'suspected'")
        .bind(thread.spamReason || 'Your mail provider flagged a message as possible spam.', now, threadId)
      : null;
    if (!messages.length) {
      if (spamUpdate) statements.push(spamUpdate);
      continue;
    }

    const mergedParticipants = mergeParticipantsJson(existingMeta?.participantsJson, thread.participants);
    const hasIncoming = messages.some((m) => !m.isOutgoing) && !isTrashedImport && !resolvedArchived;

    // Merge tags for existing threads; if a genuine new incoming reply arrives, un-trash it so it reopens in Inbox
    let nextTagsJson: string | null = null;
    if (existingMeta?.tagsJson) {
      try {
        const parsed = JSON.parse(existingMeta.tagsJson);
        if (Array.isArray(parsed)) {
          const combined = new Set<string>(parsed.map(String));
          for (const tag of resolvedTags) {
            if (!hasIncoming || String(tag).toUpperCase() !== 'TRASH') combined.add(String(tag));
          }
          if (hasIncoming) {
            for (const tag of Array.from(combined)) {
              if (tag.toUpperCase() === 'TRASH') combined.delete(tag);
            }
          }
          nextTagsJson = JSON.stringify(Array.from(combined));
        }
      } catch {}
    }

    knownThreadMeta.set(threadId, {
      projectId: resolvedProjectId,
      participantsJson: mergedParticipants,
      tagsJson: nextTagsJson ?? JSON.stringify(resolvedTags),
    });
    touchedThreadIds.push(threadId);

    statements.push(db.prepare(`INSERT INTO threads
      (id,project_id,inbox_id,channel,inbox_role,subject,snippet,participants_json,last_message_timestamp,message_count,is_read,is_starred,is_archived,tags_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`).bind(
      threadId, resolvedProjectId, thread.inboxId, thread.channel, thread.inboxRole, thread.subject,
      thread.snippet, mergedParticipants, thread.lastMessageTimestamp,
      thread.isRead ? 1 : 0, thread.isStarred ? 1 : 0, resolvedArchived ? 1 : 0, JSON.stringify(resolvedTags), now, now));

    for (const m of messages) {
      if (!m.isOutgoing && !isTrashedImport) {
        alerts.push({
          threadId,
          subject: m.subject || thread.subject || '(No subject)',
          snippet: (m.bodyText || thread.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 140),
          fromName: m.from?.name || m.from?.address || 'New mail',
          fromAddress: m.from?.address || '',
          timestamp: m.timestamp,
          messageId: m.messageId,
          participants: thread.participants || [],
          tags: resolvedTags,
          spamStatus: thread.spamStatus,
          clefDecision: thread.clefDecision,
        });
      }
      const attJson = options?.r2
        ? await prepareAttachmentsForStorage(m.attachments, { inboxId: m.inboxId, messageId: m.id, r2: options.r2 })
        : sanitizeAttachmentsForD1(m.attachments);
      statements.push(db.prepare(`INSERT INTO messages
        (id,thread_id,inbox_id,project_id,channel,inbox_role,from_json,to_json,cc_json,bcc_json,subject,body_text,body_html,timestamp,is_outgoing,message_id,in_reply_to,references_json,attachments_json,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`).bind(
        m.id, threadId, m.inboxId, resolvedProjectId, m.channel, m.inboxRole, JSON.stringify(m.from), JSON.stringify(m.to),
        m.cc ? JSON.stringify(m.cc) : null, m.bcc ? JSON.stringify(m.bcc) : null, m.subject, m.bodyText, m.bodyHtml || null,
        m.timestamp, m.isOutgoing ? 1 : 0, m.messageId || null, m.inReplyTo || null, m.references ? JSON.stringify(m.references) : null,
        attJson, now));
      known.set(key(m.id), threadId);
      if (m.messageId) {
        known.set(key(m.messageId), threadId);
        const norm = normalizeRfcMessageId(m.messageId);
        if (norm) known.set(`${thread.inboxId}:rfc:${norm}`, threadId);
      }
    }

    statements.push(db.prepare(`UPDATE threads SET
      snippet = CASE WHEN last_message_timestamp <= ? THEN ? ELSE snippet END,
      participants_json = ?,
      tags_json = COALESCE(?, tags_json),
      last_message_timestamp = MAX(last_message_timestamp, ?),
      message_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ?),
      is_read = CASE WHEN ? = 1 AND last_message_timestamp <= ? THEN 0 ELSE is_read END,
      is_archived = CASE WHEN ? = 1 AND last_message_timestamp <= ? THEN 0 ELSE is_archived END,
      updated_at = ? WHERE id = ?`).bind(
      thread.lastMessageTimestamp, thread.snippet, mergedParticipants, nextTagsJson, thread.lastMessageTimestamp, threadId,
      hasIncoming && !thread.isRead ? 1 : 0, thread.lastMessageTimestamp, hasIncoming ? 1 : 0, thread.lastMessageTimestamp, now, threadId));
    if (spamUpdate) statements.push(spamUpdate);
  }
  if (checkpoint) statements.push(checkpoint);
  if (statements.length) {
    if (checkpoint || statements.length <= 100) {
      await db.batch(statements);
    } else {
      for (let i = 0; i < statements.length; i += 100) {
        await db.batch(statements.slice(i, i + 100));
      }
    }
    if (touchedThreadIds.length > 0) {
      await syncThreadFtsIndex(db, touchedThreadIds);
    }
  }
  return alerts;
}

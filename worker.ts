import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { D1Database, Fetcher, ExecutionContext, ForwardableEmailMessage, R2Bucket } from '@cloudflare/workers-types';
import { verifyMailConnection, fetchImapThreads, sendSmtpEmail, parseSkipTags, normalizeRecipientList } from './mailService';
import { cleanFormatText } from './src/utils/cleanFormatter';
import { GoogleGenAI } from '@google/genai';
import PostalMime from 'postal-mime';
import { createHash } from 'node:crypto';
import { assessSpam } from './src/utils/spam';
import { liftInlineImages } from './src/utils/composeMedia';
import {
  saveMailThreads,
  findExistingThreadForReferences,
  recordDeletedMessageTombstones,
  purgeExpiredTrash,
  syncThreadFtsIndex,
} from './mailStore';
import { isImapSyncEligible, syncMailbox, syncSavedMailboxes } from './mailboxSync';
import { b64urlToBytes, notifyNewMail } from './pushNotify';
import {
  listRoutingRules,
  upsertRoutingRule,
  deleteRoutingRule,
  matchRoutingRule,
} from './routingRules';
import {
  triageInboundEmail,
  constructEmailState,
  getCachedClefDecision,
  recordDecisionFeedback,
  generateClefEvaluationReport,
  loadProjectMatchingContext,
  clefTagsForDecision,
  resolveClefProjectRoute,
  triageStoredThreadsWithClef,
  backfillUntriagedThreads,
  type WorkersAiBinding,
  type ClefTriageMode,
  type ClefDecision,
} from './clefDecisionService';

const DEFAULT_GEMINI_MODEL = 'gemini-helium';

type Bindings = {
  DB: D1Database;
  ASSETS: Fetcher;
  AI?: WorkersAiBinding;
  MAIL_ATTACHMENTS?: R2Bucket;
  CLEF_TRIAGE_MODE?: ClefTriageMode;
  CLEF_MODEL?: string;
  GEMINI_MODEL?: string;
  GEMINI_API_KEY?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  ENVIRONMENT?: string;
  CLOUDFLARE_SENDING_DOMAINS?: string;
  FORWARD_EMAIL?: string;
  FORWARD_EMAIL_BY_DOMAIN?: string;
  /** Comma-separated warm-up markers. Set with `npx wrangler secret put WARMUP_FILTER_TAGS` so the phrase stays out of the repo. */
  WARMUP_FILTER_TAGS?: string;
  GATE_PASSWORD?: string;
  SESSION_SECRET?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  EMAIL?: {
    send(message: {
      to: string | string[];
      from: string | { email: string; name?: string };
      subject: string;
      text?: string;
      html?: string;
      cc?: string[];
      bcc?: string[];
      headers?: Record<string, string>;
      attachments?: { content: string; filename: string; type: string; disposition: 'attachment' | 'inline'; contentId?: string }[];
    }): Promise<{ messageId: string }>;
  };
};

const PUBLIC_WEBMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'zoho.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
]);

const RELAY_LOCAL_PARTS = new Set(['shared', 'relay', 'forward', 'forwards', 'inbound', 'catchall', 'routing']);

function parseCloudflareSendingDomains(env: Bindings): Set<string> {
  return new Set(
    (env.CLOUDFLARE_SENDING_DOMAINS || '')
      .split(/[\s,;]+/)
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean)
  );
}

function isDomainOnCloudflareSending(domain: string, env: Bindings): boolean {
  const clean = domain.trim().toLowerCase();
  if (!clean || PUBLIC_WEBMAIL_DOMAINS.has(clean)) return false;
  return parseCloudflareSendingDomains(env).has(clean);
}

function computeInboxSendCapability(
  row: {
    email?: string | null;
    channel?: string | null;
    hasAppPassword?: unknown;
    isResendKey?: unknown;
    smtpHost?: string | null;
    receivingMode?: string | null;
  },
  env: Bindings
): { canServerSend: boolean; sendProvider: 'resend' | 'smtp' | 'cloudflare' | 'gmail_oauth' | 'none' } {
  const email = String(row.email || '').trim().toLowerCase();
  const domain = email.includes('@') ? email.split('@')[1] : '';
  const hasPwd = Boolean(row.hasAppPassword);
  const isResend = Boolean(row.isResendKey) || String(row.smtpHost || '').toLowerCase().includes('resend');
  if (hasPwd && isResend) return { canServerSend: true, sendProvider: 'resend' };
  if (hasPwd) return { canServerSend: true, sendProvider: 'smtp' };
  if (row.channel === 'cloudflare' || isDomainOnCloudflareSending(domain, env)) {
    return { canServerSend: true, sendProvider: 'cloudflare' };
  }
  if (row.receivingMode === 'routing' && domain && !PUBLIC_WEBMAIL_DOMAINS.has(domain)) {
    return { canServerSend: true, sendProvider: 'cloudflare' };
  }
  if (row.channel === 'gmail') return { canServerSend: false, sendProvider: 'gmail_oauth' };
  return { canServerSend: false, sendProvider: 'none' };
}

/** Extract clean RFC <id@domain> message IDs and cap References safely under Cloudflare's 2,048-byte header limit. */
export function sanitizeThreadingHeaders(
  inReplyTo?: unknown,
  references?: unknown
): Record<string, string> {
  const headers: Record<string, string> = {};
  const normalizeId = (raw: string): string | null => {
    const cleaned = raw.replace(/[\r\n]+/g, ' ').trim();
    if (!cleaned) return null;
    const bracketed = cleaned.match(/<[^<>\s@]+@[^<>\s@]+>/);
    if (bracketed) return bracketed[0];
    if (/^[^<>\s@]+@[^<>\s@]+$/.test(cleaned)) return `<${cleaned}>`;
    return null;
  };

  if (typeof inReplyTo === 'string' && inReplyTo.trim()) {
    const valid = normalizeId(inReplyTo);
    if (valid) headers['In-Reply-To'] = valid;
  }

  const rawRefs: string[] = [];
  if (Array.isArray(references)) {
    for (const item of references) {
      if (typeof item !== 'string') continue;
      const matches = item.match(/<[^>]+>/g);
      if (matches) rawRefs.push(...matches);
      else rawRefs.push(item);
    }
  } else if (typeof references === 'string' && references.trim()) {
    const matches = references.match(/<[^>]+>/g);
    if (matches) rawRefs.push(...matches);
    else rawRefs.push(...references.split(/\s+/));
  }

  const validRefs: string[] = [];
  const seen = new Set<string>();
  for (const r of rawRefs) {
    const norm = normalizeId(r);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    validRefs.push(norm);
  }
  if (headers['In-Reply-To'] && !seen.has(headers['In-Reply-To'].toLowerCase())) {
    validRefs.push(headers['In-Reply-To']);
  }

  if (validRefs.length > 0) {
    // Preserve the root message ID and as many newest IDs as fit under 1,800 bytes
    let joined = validRefs.join(' ');
    if (joined.length > 1800) {
      const root = validRefs[0];
      const tail: string[] = [];
      let budget = 1800 - root.length - 1;
      for (let i = validRefs.length - 1; i >= 1; i--) {
        const token = validRefs[i];
        if (token.length + 1 <= budget) {
          tail.unshift(token);
          budget -= token.length + 1;
        } else {
          break;
        }
      }
      joined = [root, ...tail].join(' ');
    }
    headers.References = joined;
  }

  return headers;
}

const app = new Hono<{ Bindings: Bindings }>();

app.use('*', cors());

// Health Check
app.get('/api/health', async (c) => {
  let dbStatus = 'ok';
  try {
    const check = await c.env.DB.prepare('SELECT 1 as val').first();
    if (!check) dbStatus = 'error';
  } catch (err: any) {
    dbStatus = err?.message || 'error';
  }

  return c.json({
    status: 'ok',
    environment: c.env.ENVIRONMENT || 'production',
    timestamp: new Date().toISOString(),
    database: dbStatus,
    hasGeminiKey: Boolean(c.env.GEMINI_API_KEY),
  });
});

app.get('/api/push/public-key', (c) => {
  const publicKey = (c.env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = (c.env.VAPID_PRIVATE_KEY || '').trim();
  if (!publicKey || !privateKey) return c.json({ configured: false });
  try {
    const raw = b64urlToBytes(publicKey);
    if (raw.length !== 65 || raw[0] !== 4) return c.json({ configured: false });
  } catch {
    return c.json({ configured: false });
  }
  return c.json({ configured: true, publicKey });
});

app.post('/api/push/failure', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  console.error(JSON.stringify({ message: 'push subscribe failed', detail: String(body?.message || '').slice(0, 300) }));
  return c.json({ ok: true });
});

app.post('/api/push/subscribe', async (c) => {
  try {
    const body = await c.req.json();
    const endpoint = String(body?.endpoint || '');
    const p256dh = String(body?.keys?.p256dh || '');
    const auth = String(body?.keys?.auth || '');
    let url: URL;
    try { url = new URL(endpoint); } catch { return c.json({ error: 'Subscription endpoint is invalid.' }, 400); }
    if (url.protocol !== 'https:' || p256dh.length < 80 || auth.length < 16) {
      return c.json({ error: 'Subscription is incomplete.' }, 400);
    }
    const now = new Date().toISOString();
    const agent = (c.req.header('user-agent') || '').slice(0, 180);
    await c.env.DB.prepare(`INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent, last_seen_at = excluded.last_seen_at`
    ).bind(endpoint, p256dh, auth, agent, now, now).run();
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error?.message || 'Could not save this phone.' }, 500);
  }
});

app.delete('/api/push/subscribe', async (c) => {
  try {
    const body = await c.req.json();
    const endpoint = String(body?.endpoint || '');
    if (endpoint) await c.env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(endpoint).run();
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error?.message || 'Could not remove this phone.' }, 500);
  }
});

// PROJECTS CRUD
app.get('/api/projects', async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      'SELECT id, name, description, color, accent_color as accentColor, created_at as createdAt FROM projects ORDER BY created_at ASC'
    ).all();

    // Map each project to include inboxIds
    const inboxes = await c.env.DB.prepare('SELECT id, project_id FROM inboxes').all();
    const inboxMap = new Map<string, string[]>();
    for (const row of inboxes.results as any[]) {
      const list = inboxMap.get(row.project_id) || [];
      list.push(row.id);
      inboxMap.set(row.project_id, list);
    }

    const projects = (results || []).map((p: any) => ({
      ...p,
      inboxIds: inboxMap.get(p.id) || [],
    }));

    return c.json({ projects });
  } catch (err: any) {
    console.error('Error fetching projects:', err);
    return c.json({ error: 'Failed to fetch projects', details: err?.message }, 500);
  }
});

app.post('/api/projects', async (c) => {
  try {
    const body = await c.req.json();
    const id = body.id || `proj-${Date.now()}`;
    const createdAt = body.createdAt || new Date().toISOString();

    await c.env.DB.prepare(
      'INSERT OR REPLACE INTO projects (id, name, description, color, accent_color, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(id, body.name, body.description || '', body.color || '#2563EB', body.accentColor || '#DBEAFE', createdAt)
      .run();

    return c.json({
      project: {
        id,
        name: body.name,
        description: body.description || '',
        color: body.color || '#2563EB',
        accentColor: body.accentColor || '#DBEAFE',
        inboxIds: [],
        createdAt,
      },
    });
  } catch (err: any) {
    return c.json({ error: 'Failed to create project', details: err?.message }, 500);
  }
});

app.put('/api/projects/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const body = await c.req.json();
    await c.env.DB.prepare(
      `UPDATE projects SET
        name = COALESCE(?, name),
        description = COALESCE(?, description),
        color = COALESCE(?, color),
        accent_color = COALESCE(?, accent_color)
       WHERE id = ?`
    )
      .bind(body.name ?? null, body.description ?? null, body.color ?? null, body.accentColor ?? null, id)
      .run();
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: 'Failed to update project', details: err?.message }, 500);
  }
});

app.delete('/api/projects/:id', async (c) => {
  try {
    const id = c.req.param('id');
    // Atomic cascade cleanup across all project tables
    const stmts = [
      c.env.DB.prepare(
        'DELETE FROM messages WHERE thread_id IN (SELECT id FROM threads WHERE project_id = ?)'
      ).bind(id),
      c.env.DB.prepare('DELETE FROM threads WHERE project_id = ?').bind(id),
      c.env.DB.prepare(
        'DELETE FROM mailbox_sync WHERE inbox_id IN (SELECT id FROM inboxes WHERE project_id = ?)'
      ).bind(id),
      c.env.DB.prepare('DELETE FROM inboxes WHERE project_id = ?').bind(id),
      c.env.DB.prepare('DELETE FROM projects WHERE id = ?').bind(id),
    ];
    try {
      await c.env.DB.batch([
        c.env.DB.prepare(
          'DELETE FROM email_decision_feedback WHERE thread_id IN (SELECT id FROM threads WHERE project_id = ?)'
        ).bind(id),
        c.env.DB.prepare(
          'DELETE FROM email_decisions WHERE thread_id IN (SELECT id FROM threads WHERE project_id = ?)'
        ).bind(id),
        ...stmts,
      ]);
    } catch {
      await c.env.DB.batch(stmts);
    }
    return c.json({ success: true, deletedId: id });
  } catch (err: any) {
    return c.json({ error: 'Failed to delete project', details: err?.message }, 500);
  }
});

// INBOXES CRUD
app.get('/api/inboxes', async (c) => {
  try {
    let results: any[] = [];
    try {
      const extended = await c.env.DB.prepare(
        `SELECT inboxes.id, inboxes.project_id as projectId, inboxes.name, inboxes.email, inboxes.channel, inboxes.role,
                inboxes.badge_color as badgeColor, inboxes.status, inboxes.last_synced_at as lastSyncedAt,
                inboxes.imap_host as imapHost, inboxes.imap_port as imapPort,
                inboxes.smtp_host as smtpHost, inboxes.smtp_port as smtpPort,
                (inboxes.app_password IS NOT NULL AND inboxes.app_password != '') as hasAppPassword,
                (inboxes.app_password LIKE 're_%') as isResendKey,
                inboxes.auth_type as authType,
                inboxes.zoho_region as zohoRegion, inboxes.receiving_mode as receivingMode,
                inboxes.last_received_at as lastReceivedAt, inboxes.delivery_error as deliveryError,
                inboxes.signature as signature,
                inboxes.gmail_history_id as gmailHistoryId,
                inboxes.sync_actions_to_provider as syncActionsToProvider,
                ms.error as syncError,
                ms.pending as syncPending,
                ms.last_attempt_at as lastAttemptAt,
                ms.last_success_at as lastMailboxSyncAt
         FROM inboxes
         LEFT JOIN mailbox_sync ms ON ms.inbox_id = inboxes.id
         ORDER BY inboxes.created_at ASC`
      ).all();
      results = extended.results || [];
    } catch {
      const legacy = await c.env.DB.prepare(
        `SELECT inboxes.id, inboxes.project_id as projectId, inboxes.name, inboxes.email, inboxes.channel, inboxes.role,
                inboxes.badge_color as badgeColor, inboxes.status, inboxes.last_synced_at as lastSyncedAt,
                inboxes.imap_host as imapHost, inboxes.imap_port as imapPort,
                inboxes.smtp_host as smtpHost, inboxes.smtp_port as smtpPort,
                (inboxes.app_password IS NOT NULL AND inboxes.app_password != '') as hasAppPassword,
                (inboxes.app_password LIKE 're_%') as isResendKey,
                inboxes.auth_type as authType,
                inboxes.zoho_region as zohoRegion, inboxes.receiving_mode as receivingMode,
                inboxes.last_received_at as lastReceivedAt, inboxes.delivery_error as deliveryError,
                ms.error as syncError,
                ms.pending as syncPending,
                ms.last_attempt_at as lastAttemptAt,
                ms.last_success_at as lastMailboxSyncAt
         FROM inboxes
         LEFT JOIN mailbox_sync ms ON ms.inbox_id = inboxes.id
         ORDER BY inboxes.created_at ASC`
      ).all();
      results = legacy.results || [];
    }

    const inboxes = results.map((i: any) => {
      const capability = computeInboxSendCapability(i, c.env);
      const isRouting = i.receivingMode === 'routing' || i.channel === 'cloudflare';
      const { isResendKey: _dropResendFlag, ...rest } = i;
      return {
        ...rest,
        appPassword: undefined,
        unreadCount: 0,
        hasAppPassword: Boolean(i.hasAppPassword),
        canServerSend: capability.canServerSend,
        sendProvider: capability.sendProvider,
        syncActionsToProvider: Boolean(i.syncActionsToProvider),
        isLiveConnected: Boolean(i.lastSyncedAt || i.lastReceivedAt || capability.canServerSend),
        // Routing-mode inboxes receive live via Cloudflare Email Routing; don't mark them broken because optional Zoho IMAP is off.
        syncError: isRouting ? undefined : i.syncError || undefined,
        errorDetail: i.deliveryError || (!isRouting ? i.syncError : undefined) || undefined,
        zohoAppPassword: undefined,
      };
    });

    return c.json({ inboxes });
  } catch (err: any) {
    return c.json({ error: 'Failed to fetch inboxes', details: err?.message }, 500);
  }
});

app.post('/api/inboxes', async (c) => {
  try {
    const b = await c.req.json();
    const id = b.id || `inbox-${Date.now()}`;
    const createdAt = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO inboxes
       (id, project_id, name, email, channel, role, badge_color, status, last_synced_at, imap_host, imap_port, smtp_host, smtp_port, app_password, auth_type, zoho_region, receiving_mode, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        b.projectId,
        b.name,
        b.email,
        b.channel,
        b.role,
        b.badgeColor || '#4B5563',
        b.status || 'connected',
        b.lastSyncedAt || createdAt,
        b.imapHost || null,
        b.imapPort || 993,
        b.smtpHost || null,
        b.smtpPort || 465,
        b.appPassword || b.zohoAppPassword || null,
        b.authType || 'app_password',
        b.zohoRegion || null,
        b.receivingMode || (b.channel === 'cloudflare' ? 'routing' : 'mailbox'),
        createdAt
      )
      .run();

    return c.json({ success: true, id });
  } catch (err: any) {
    return c.json({ error: 'Failed to save inbox', details: err?.message }, 500);
  }
});

app.delete('/api/inboxes/:id', async (c) => {
  try {
    const id = c.req.param('id');
    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM mailbox_sync WHERE inbox_id = ?').bind(id),
      c.env.DB.prepare('DELETE FROM inboxes WHERE id = ?').bind(id),
    ]);
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: 'Failed to delete inbox', details: err?.message }, 500);
  }
});

app.put('/api/inboxes/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const nextPassword =
      typeof b.appPassword === 'string' && b.appPassword.trim()
        ? b.appPassword.trim()
        : typeof b.zohoAppPassword === 'string' && b.zohoAppPassword.trim()
        ? b.zohoAppPassword.trim()
        : null;
    const hasSignatureField = 'signature' in b;
    const nextSignature = hasSignatureField ? (b.signature ? String(b.signature) : null) : undefined;
    const syncFlag = typeof b.syncActionsToProvider === 'boolean' ? (b.syncActionsToProvider ? 1 : 0) : null;

    try {
      await c.env.DB.prepare(
        `UPDATE inboxes SET
          name = COALESCE(?, name),
          email = COALESCE(?, email),
          role = COALESCE(?, role),
          badge_color = COALESCE(?, badge_color),
          project_id = COALESCE(?, project_id),
          imap_host = COALESCE(?, imap_host),
          imap_port = COALESCE(?, imap_port),
          smtp_host = COALESCE(?, smtp_host),
          smtp_port = COALESCE(?, smtp_port),
          zoho_region = COALESCE(?, zoho_region),
          receiving_mode = COALESCE(?, receiving_mode),
          app_password = COALESCE(?, app_password),
          signature = CASE WHEN ? = 1 THEN ? ELSE signature END,
          sync_actions_to_provider = COALESCE(?, sync_actions_to_provider)
         WHERE id = ?`
      )
        .bind(
          b.name ?? null,
          b.email ?? null,
          b.role ?? null,
          b.badgeColor ?? null,
          b.projectId ?? null,
          b.imapHost ?? null,
          b.imapPort ?? null,
          b.smtpHost ?? null,
          b.smtpPort ?? null,
          b.zohoRegion ?? null,
          b.receivingMode ?? null,
          nextPassword,
          hasSignatureField ? 1 : 0,
          nextSignature ?? null,
          syncFlag,
          id
        )
        .run();
    } catch {
      await c.env.DB.prepare(
        `UPDATE inboxes SET
          name = COALESCE(?, name),
          email = COALESCE(?, email),
          role = COALESCE(?, role),
          badge_color = COALESCE(?, badge_color),
          project_id = COALESCE(?, project_id),
          imap_host = COALESCE(?, imap_host),
          imap_port = COALESCE(?, imap_port),
          smtp_host = COALESCE(?, smtp_host),
          smtp_port = COALESCE(?, smtp_port),
          zoho_region = COALESCE(?, zoho_region),
          receiving_mode = COALESCE(?, receiving_mode),
          app_password = COALESCE(?, app_password)
         WHERE id = ?`
      )
        .bind(
          b.name ?? null,
          b.email ?? null,
          b.role ?? null,
          b.badgeColor ?? null,
          b.projectId ?? null,
          b.imapHost ?? null,
          b.imapPort ?? null,
          b.smtpHost ?? null,
          b.smtpPort ?? null,
          b.zohoRegion ?? null,
          b.receivingMode ?? null,
          nextPassword,
          id
        )
        .run();
    }
    const connectionSettingsChanged = Boolean(
      nextPassword ||
        b.imapHost !== undefined ||
        b.imapPort !== undefined ||
        b.smtpHost !== undefined ||
        b.smtpPort !== undefined ||
        b.receivingMode !== undefined ||
        b.status === 'connected' ||
        b.clearErrors === true
    );
    if (connectionSettingsChanged) {
      await c.env.DB.prepare("UPDATE inboxes SET status = 'connected', delivery_error = NULL WHERE id = ?")
        .bind(id)
        .run()
        .catch(() => {});
      await c.env.DB.prepare('UPDATE mailbox_sync SET error = NULL, lease_until = 0 WHERE inbox_id = ?')
        .bind(id)
        .run()
        .catch(() => {});
    }
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: 'Failed to update inbox', details: err?.message }, 500);
  }
});

// THREADS & MESSAGES QUERY
app.get('/api/threads', async (c) => {
  try {
    // Refreshes must read the primary: a stale replica can hide mail already shown by a live sync.
    const readDb = c.env.DB.withSession?.('first-primary') ?? c.env.DB;
    const projectId = c.req.query('projectId');
    const inboxId = c.req.query('inboxId');
    const updatedSince = c.req.query('updatedSince');

    let query = 'SELECT * FROM threads WHERE 1=1';
    const params: any[] = [];

    if (updatedSince) {
      query += ' AND updated_at >= ?';
      params.push(updatedSince);
    }

    if (projectId && projectId !== 'all') {
      query += ' AND project_id = ?';
      params.push(projectId);
    }
    if (inboxId && inboxId !== 'all') {
      query += ' AND inbox_id = ?';
      params.push(inboxId);
    }

    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 100);
    const cursor = c.req.query('cursor');
    if (cursor) {
      let parsedCursor: unknown;
      try {
        parsedCursor = JSON.parse(cursor);
      } catch {
        return c.json({ error: 'Invalid pagination cursor' }, 400);
      }
      if (!Array.isArray(parsedCursor) || parsedCursor.length !== 2) {
        return c.json({ error: 'Invalid pagination cursor' }, 400);
      }
      const [timestamp, id] = parsedCursor;
      query += ' AND (last_message_timestamp < ? OR (last_message_timestamp = ? AND id < ?))';
      params.push(timestamp, timestamp, id);
    }
    query += ' ORDER BY last_message_timestamp DESC, id DESC LIMIT ?';
    params.push(limit + 1);

    const stmt = readDb.prepare(query);
    const { results } = await (params.length > 0 ? stmt.bind(...params) : stmt).all();

    if (!results || results.length === 0) {
      return c.json({ threads: [] });
    }

    const hasMore = results.length > limit;
    const page = results.slice(0, limit);
    const threadIds = page.map((t: any) => t.id);

    // Chunk IN (...) queries at <= 80 params to stay safely under Cloudflare D1's 100-parameter limit
    const messagesByThread = new Map<string, any[]>();
    const decisionMap = new Map<string, any>();
    const IN_CHUNK = 80;

    for (let i = 0; i < threadIds.length; i += IN_CHUNK) {
      const chunk = threadIds.slice(i, i + IN_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const msgRows = await readDb
        .prepare(`SELECT * FROM messages WHERE thread_id IN (${placeholders}) ORDER BY timestamp ASC`)
        .bind(...chunk)
        .all<any>();
      for (const m of msgRows.results || []) {
        const list = messagesByThread.get(m.thread_id) || [];
        list.push(m);
        messagesByThread.set(m.thread_id, list);
      }

      try {
        const decRows = await readDb
          .prepare(`SELECT * FROM email_decisions WHERE thread_id IN (${placeholders}) ORDER BY created_at DESC`)
          .bind(...chunk)
          .all<any>();
        for (const row of decRows.results || []) {
          if (!decisionMap.has(row.thread_id)) {
            decisionMap.set(row.thread_id, {
              id: row.id,
              threadId: row.thread_id,
              messageId: row.message_id || undefined,
              model: row.model,
              schemaVersion: row.schema_version,
              selectedChoices: JSON.parse(row.selected_choices_json || '{}'),
              probabilityDistributions: JSON.parse(row.probability_distributions_json || '{}'),
              latencyMs: row.latency_ms || 0,
              mode: row.mode,
              createdAt: row.created_at,
            });
          }
        }
      } catch {
        // Table may not exist yet or query may fail gracefully
      }
    }

    const threadsWithMessages = (page as any[]).map((t) => {
        const messages = (messagesByThread.get(t.id) || []).map((m: any) => ({
          id: m.id,
          threadId: m.thread_id,
          inboxId: m.inbox_id,
          projectId: m.project_id,
          channel: m.channel,
          inboxRole: m.inbox_role,
          from: JSON.parse(m.from_json || '{}'),
          to: JSON.parse(m.to_json || '[]'),
          cc: m.cc_json ? JSON.parse(m.cc_json) : undefined,
          bcc: m.bcc_json ? JSON.parse(m.bcc_json) : undefined,
          subject: m.subject,
          bodyText: m.body_text,
          bodyHtml: m.body_html || undefined,
          timestamp: m.timestamp,
          isOutgoing: Boolean(m.is_outgoing),
          messageId: m.message_id || undefined,
          inReplyTo: m.in_reply_to || undefined,
          references: m.references_json ? JSON.parse(m.references_json) : undefined,
          attachments: m.attachments_json ? JSON.parse(m.attachments_json) : undefined,
        }));

        return {
          id: t.id,
          projectId: t.project_id,
          inboxId: t.inbox_id,
          channel: t.channel,
          inboxRole: t.inbox_role,
          subject: t.subject,
          snippet: t.snippet,
          participants: JSON.parse(t.participants_json || '[]'),
          lastMessageTimestamp: t.last_message_timestamp,
          messageCount: t.message_count || messages.length || 1,
          isRead: Boolean(t.is_read),
          isStarred: Boolean(t.is_starred),
          isArchived: Boolean(t.is_archived),
          tags: JSON.parse(t.tags_json || '[]'),
          spamStatus: t.spam_status || undefined,
          spamReason: t.spam_reason || undefined,
          spamReviewedAt: t.spam_reviewed_at || undefined,
          trashedAt: t.trashed_at || undefined,
          snoozedUntil: t.snoozed_until || undefined,
          decision: decisionMap.get(t.id) || undefined,
          messages,
        };
      });

    const last = page[page.length - 1] as any;
    return c.json({ threads: threadsWithMessages, nextCursor: hasMore ? JSON.stringify([last.last_message_timestamp, last.id]) : null });
  } catch (err: any) {
    console.error('Error fetching threads:', err);
    return c.json({ error: 'Failed to fetch threads', details: err?.message }, 500);
  }
});

app.get('/api/mail/revision', async (c) => {
  const readDb = c.env.DB.withSession?.('first-primary') ?? c.env.DB;
  const row = await readDb.prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS updated FROM threads').first<{ n: number; updated: string | null }>();
  return c.json({ revision: `${row?.n ?? 0}:${row?.updated ?? ''}` });
});

// Thread Flag Updates in D1
app.post('/api/threads/:id/read', async (c) => {
  try {
    const id = c.req.param('id');
    const { isRead } = await c.req.json();
    await c.env.DB.prepare('UPDATE threads SET is_read = ?, updated_at = ? WHERE id = ?')
      .bind(isRead ? 1 : 0, new Date().toISOString(), id)
      .run();
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: 'Failed to update read state', details: err?.message }, 500);
  }
});

app.post('/api/threads/:id/star', async (c) => {
  try {
    const id = c.req.param('id');
    const { isStarred } = await c.req.json();
    await c.env.DB.prepare('UPDATE threads SET is_starred = ?, updated_at = ? WHERE id = ?')
      .bind(isStarred ? 1 : 0, new Date().toISOString(), id)
      .run();
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: 'Failed to update star state', details: err?.message }, 500);
  }
});

app.post('/api/threads/:id/archive', async (c) => {
  try {
    const id = c.req.param('id');
    const { isArchived } = await c.req.json();
    await c.env.DB.prepare('UPDATE threads SET is_archived = ?, updated_at = ? WHERE id = ?')
      .bind(isArchived ? 1 : 0, new Date().toISOString(), id)
      .run();
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: 'Failed to update archive state', details: err?.message }, 500);
  }
});

// Full-text server search (FTS5 with LIKE fallback)
app.get('/api/threads/search', async (c) => {
  try {
    const q = (c.req.query('q') || '').trim();
    if (!q) return c.json({ threadIds: [] });
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 100, 1), 200);
    const readDb = c.env.DB.withSession?.('first-primary') ?? c.env.DB;
    // Escape FTS5 syntax characters and perform prefix search per token
    const tokens = q
      .split(/\s+/)
      .map((t) => t.replace(/["'*:^()\-]/g, '').trim())
      .filter(Boolean);
    if (tokens.length > 0) {
      const ftsQuery = tokens.map((t) => `"${t}"*`).join(' ');
      try {
        const { results } = await readDb
          .prepare(
            `SELECT t.id
             FROM threads_fts f
             JOIN threads t ON t.id = f.thread_id
             WHERE threads_fts MATCH ?
             ORDER BY t.last_message_timestamp DESC
             LIMIT ?`
          )
          .bind(ftsQuery, limit)
          .all<{ id: string }>();
        if (results && results.length > 0) {
          return c.json({ threadIds: results.map((r) => r.id), engine: 'fts5' });
        }
      } catch {
        // Fallback to LIKE below if FTS5 table isn't populated or available
      }
    }
    const like = `%${q.toLowerCase()}%`;
    const { results } = await readDb
      .prepare(
        `SELECT DISTINCT t.id
         FROM threads t
         LEFT JOIN messages m ON m.thread_id = t.id
         WHERE LOWER(t.subject) LIKE ? OR LOWER(t.snippet) LIKE ? OR LOWER(t.participants_json) LIKE ? OR LOWER(m.body_text) LIKE ?
         ORDER BY t.last_message_timestamp DESC
         LIMIT ?`
      )
      .bind(like, like, like, like, limit)
      .all<{ id: string }>();
    return c.json({ threadIds: (results || []).map((r) => r.id), engine: 'like' });
  } catch (err: any) {
    return c.json({ error: 'Search failed', details: err?.message }, 500);
  }
});

// Server-synced snooze per thread
app.post('/api/threads/:id/snooze', async (c) => {
  try {
    const id = c.req.param('id');
    const body = await c.req.json();
    const snoozedUntil = body?.snoozedUntil ? String(body.snoozedUntil) : null;
    const now = new Date().toISOString();
    try {
      await c.env.DB.prepare('UPDATE threads SET snoozed_until = ?, updated_at = ? WHERE id = ?')
        .bind(snoozedUntil, now, id)
        .run();
    } catch {
      // Pre-0010 DB graceful no-op
    }
    return c.json({ success: true, snoozedUntil });
  } catch (err: any) {
    return c.json({ error: 'Failed to update snooze', details: err?.message }, 500);
  }
});

app.post('/api/threads/:id/trash', async (c) => {
  try {
    const id = c.req.param('id');
    const body = await c.req.json();
    const isTrashed = Boolean(body?.isTrashed);
    const keepArchived = body?.restoreArchived === true;
    const row = await c.env.DB.prepare('SELECT tags_json FROM threads WHERE id = ?')
      .bind(id)
      .first<{ tags_json: string | null }>();
    if (!row) return c.json({ error: 'Conversation not found.' }, 404);
    let currentTags: string[] = [];
    try {
      const parsed = JSON.parse(row.tags_json || '[]');
      if (Array.isArray(parsed)) currentTags = parsed.map(String);
    } catch {}
    const cleaned = currentTags.filter((tag) => tag.toUpperCase() !== 'TRASH');
    const nextTags = isTrashed ? [...cleaned, 'TRASH'] : cleaned;
    const now = new Date().toISOString();
    const trashedAt = isTrashed ? now : null;
    try {
      await c.env.DB.prepare(
        `UPDATE threads SET
          tags_json = ?,
          trashed_at = ?,
          is_archived = CASE WHEN ? = 0 AND ? = 0 THEN 0 ELSE is_archived END,
          updated_at = ?
         WHERE id = ?`
      )
        .bind(JSON.stringify(nextTags), trashedAt, isTrashed ? 1 : 0, keepArchived ? 1 : 0, now, id)
        .run();
    } catch {
      await c.env.DB.prepare(
        `UPDATE threads SET
          tags_json = ?,
          is_archived = CASE WHEN ? = 0 AND ? = 0 THEN 0 ELSE is_archived END,
          updated_at = ?
         WHERE id = ?`
      )
        .bind(JSON.stringify(nextTags), isTrashed ? 1 : 0, keepArchived ? 1 : 0, now, id)
        .run();
    }
    return c.json({ success: true, isTrashed, trashedAt, tags: nextTags });
  } catch (err: any) {
    return c.json({ error: 'Failed to update trash state', details: err?.message }, 500);
  }
});

// Atomic Empty Trash endpoint (records tombstones so deleted mail never resurrects)
app.delete('/api/trash', async (c) => {
  try {
    const projectId = c.req.query('projectId');
    const inboxId = c.req.query('inboxId');
    let sql = 'SELECT id, tags_json FROM threads WHERE 1=1';
    const params: any[] = [];
    if (projectId && projectId !== 'all') {
      sql += ' AND project_id = ?';
      params.push(projectId);
    }
    if (inboxId && inboxId !== 'all') {
      sql += ' AND inbox_id = ?';
      params.push(inboxId);
    }
    const stmt = c.env.DB.prepare(sql);
    const { results } = await (params.length ? stmt.bind(...params) : stmt).all<any>();
    const trashedIds = (results || [])
      .filter((row: any) => {
        try {
          const tags = JSON.parse(row.tags_json || '[]');
          return Array.isArray(tags) && tags.some((t: any) => String(t).toUpperCase() === 'TRASH');
        } catch {
          return false;
        }
      })
      .map((row: any) => row.id);

    if (trashedIds.length === 0) return c.json({ success: true, deletedCount: 0 });
    await recordDeletedMessageTombstones(c.env.DB, trashedIds);
    for (let i = 0; i < trashedIds.length; i += 40) {
      const chunk = trashedIds.slice(i, i + 40);
      const placeholders = chunk.map(() => '?').join(',');
      const core = [
        c.env.DB.prepare(`DELETE FROM messages WHERE thread_id IN (${placeholders})`).bind(...chunk),
        c.env.DB.prepare(`DELETE FROM threads WHERE id IN (${placeholders})`).bind(...chunk),
      ];
      try {
        await c.env.DB.batch([
          c.env.DB.prepare(`DELETE FROM email_decision_feedback WHERE thread_id IN (${placeholders})`).bind(...chunk),
          c.env.DB.prepare(`DELETE FROM email_decisions WHERE thread_id IN (${placeholders})`).bind(...chunk),
          ...core,
        ]);
      } catch {
        await c.env.DB.batch(core);
      }
      await c.env.DB.prepare(`DELETE FROM threads_fts WHERE thread_id IN (${placeholders})`).bind(...chunk).run().catch(() => {});
    }
    return c.json({ success: true, deletedCount: trashedIds.length });
  } catch (err: any) {
    return c.json({ error: 'Failed to empty trash', details: err?.message }, 500);
  }
});

app.delete('/api/threads/:id', async (c) => {
  try {
    const id = c.req.param('id');
    await recordDeletedMessageTombstones(c.env.DB, [id]);
    const core = [
      c.env.DB.prepare('DELETE FROM messages WHERE thread_id = ?').bind(id),
      c.env.DB.prepare('DELETE FROM threads WHERE id = ?').bind(id),
    ];
    try {
      await c.env.DB.batch([
        c.env.DB.prepare('DELETE FROM email_decision_feedback WHERE thread_id = ?').bind(id),
        c.env.DB.prepare('DELETE FROM email_decisions WHERE thread_id = ?').bind(id),
        ...core,
      ]);
    } catch {
      await c.env.DB.batch(core);
    }
    await c.env.DB.prepare('DELETE FROM threads_fts WHERE thread_id = ?').bind(id).run().catch(() => {});
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: 'Failed to delete thread', details: err?.message }, 500);
  }
});

// DETERMINISTIC ROUTING RULES CRUD
app.get('/api/routing-rules', async (c) => {
  const rules = await listRoutingRules(c.env.DB);
  return c.json({ rules });
});

app.post('/api/routing-rules', async (c) => {
  try {
    const body = await c.req.json();
    const rule = await upsertRoutingRule(c.env.DB, {
      matchType: body.matchType,
      matchValue: body.matchValue,
      targetProjectId: body.targetProjectId,
      targetStream: body.targetStream ?? null,
      autoArchive: Boolean(body.autoArchive),
    });

    // Optional retroactive move for existing threads matching this sender or domain
    let movedThreadIds: string[] = [];
    if (body.applyRetroactively && (rule.matchType === 'sender' || rule.matchType === 'domain')) {
      const pattern = rule.matchType === 'sender' ? `%${rule.matchValue}%` : `%@${rule.matchValue}%`;
      const { results } = await c.env.DB.prepare(
        `SELECT DISTINCT t.id
         FROM threads t
         JOIN messages m ON m.thread_id = t.id AND m.is_outgoing = 0
         WHERE t.project_id != ? AND LOWER(m.from_json) LIKE ?
         LIMIT 100`
      )
        .bind(rule.targetProjectId, pattern)
        .all<{ id: string }>();
      movedThreadIds = (results || []).map((r) => r.id);
      const now = new Date().toISOString();
      for (let i = 0; i < movedThreadIds.length; i += 40) {
        const chunk = movedThreadIds.slice(i, i + 40);
        const placeholders = chunk.map(() => '?').join(',');
        await c.env.DB.batch([
          c.env.DB.prepare(`UPDATE threads SET project_id = ?, updated_at = ? WHERE id IN (${placeholders})`).bind(
            rule.targetProjectId,
            now,
            ...chunk
          ),
          c.env.DB.prepare(`UPDATE messages SET project_id = ? WHERE thread_id IN (${placeholders})`).bind(
            rule.targetProjectId,
            ...chunk
          ),
        ]);
      }
    }

    return c.json({ success: true, rule, movedThreadIds });
  } catch (err: any) {
    return c.json({ error: err?.message || 'Failed to save routing rule' }, 400);
  }
});

app.delete('/api/routing-rules/:id', async (c) => {
  try {
    await deleteRoutingRule(c.env.DB, c.req.param('id'));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err?.message || 'Failed to delete routing rule' }, 500);
  }
});

// SERVER-SIDE SCHEDULED SEND (D1 + CRON)
app.get('/api/scheduled', async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT id, send_at, kind, status, subject, to_label, preview, payload_json, attempts, last_error, attempt_at
       FROM scheduled_messages
       WHERE status != 'sent'
       ORDER BY send_at ASC`
    ).all<any>();
    const items = (results || []).map((row: any) => {
      let payload: any = {};
      try {
        payload = JSON.parse(row.payload_json || '{}');
      } catch {}
      return {
        id: row.id,
        sendAt: row.send_at,
        kind: row.kind,
        subject: row.subject || '',
        toLabel: row.to_label || '',
        preview: row.preview || '',
        attempts: Number(row.attempts) || 0,
        error: row.last_error || undefined,
        attemptAt: row.attempt_at || undefined,
        ...(row.kind === 'reply' ? { reply: payload } : { message: payload }),
      };
    });
    return c.json({ items });
  } catch {
    return c.json({ items: [] });
  }
});

app.post('/api/scheduled', async (c) => {
  try {
    const item = await c.req.json();
    const id = item.id || `sched-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const payload = item.kind === 'reply' ? item.reply : item.message;
    if (!item.sendAt || !payload) return c.json({ error: 'Missing scheduled sendAt or payload.' }, 400);
    await c.env.DB.prepare(
      `INSERT OR REPLACE INTO scheduled_messages
       (id, send_at, kind, status, subject, to_label, preview, payload_json, attempts, last_error, attempt_at, created_at)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, 0, NULL, NULL, ?)`
    )
      .bind(
        id,
        String(item.sendAt),
        item.kind === 'reply' ? 'reply' : 'new',
        item.subject || '',
        item.toLabel || '',
        item.preview || '',
        JSON.stringify(payload),
        new Date().toISOString()
      )
      .run();
    return c.json({ success: true, id });
  } catch (err: any) {
    return c.json({ error: err?.message || 'Failed to schedule message' }, 500);
  }
});

app.delete('/api/scheduled/:id', async (c) => {
  try {
    await c.env.DB.prepare('DELETE FROM scheduled_messages WHERE id = ?').bind(c.req.param('id')).run();
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err?.message || 'Failed to cancel scheduled message' }, 500);
  }
});

// R2 ATTACHMENT SERVING (Authenticated)
app.get('/api/attachments/:key{.+}', async (c) => {
  if (!c.env.MAIL_ATTACHMENTS) {
    return c.json({ error: 'R2 attachment storage is not configured.' }, 404);
  }
  const key = decodeURIComponent(c.req.param('key'));
  if (!key.startsWith('attachments/') || key.includes('..')) {
    return c.json({ error: 'Invalid attachment key.' }, 400);
  }
  const obj = await c.env.MAIL_ATTACHMENTS.get(key);
  if (!obj) return c.json({ error: 'Attachment not found.' }, 404);
  const headers = new Headers();
  headers.set('Content-Type', obj.httpMetadata?.contentType || 'application/octet-stream');
  headers.set('Cache-Control', 'private, max-age=86400');
  const filename = (obj.customMetadata?.filename || 'attachment').replace(/[\r\n"]/g, '');
  headers.set('Content-Disposition', `inline; filename="${filename}"`);
  return new Response(obj.body as any, { status: 200, headers });
});

// SERVER-SIDE MULTI-ACCOUNT GOOGLE OAUTH STATUS
app.get('/api/oauth/google/status', (c) => {
  const configured = Boolean(c.env.GOOGLE_OAUTH_CLIENT_ID && c.env.GOOGLE_OAUTH_CLIENT_SECRET);
  return c.json({ configured });
});

app.post('/api/threads/:id/spam-review', async (c) => {
  try {
    const { spamStatus } = await c.req.json();
    if (!['suspected', 'not_spam'].includes(spamStatus)) return c.json({ error:'Invalid spam review.' },400);
    const id = c.req.param('id');
    const reviewedAt = new Date().toISOString();
    const result = await c.env.DB.prepare(`UPDATE threads SET spam_status = ?, spam_reviewed_at = ?,
      is_archived = CASE WHEN ? = 'not_spam' THEN 0 ELSE is_archived END, updated_at = ? WHERE id = ?`)
      .bind(spamStatus,reviewedAt,spamStatus,reviewedAt,id).run();
    if (!result.meta.changes) return c.json({ error:'Conversation not found.' },404);
    return c.json({ success:true,spamStatus,spamReviewedAt:reviewedAt });
  } catch {
    return c.json({ error:'Could not save the spam review. Please try again.' },500);
  }
});

app.put('/api/threads/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const b = await c.req.json();
    const tagsJson = b.tags ? JSON.stringify(b.tags) : null;
    const nextProjectId = typeof b.projectId === 'string' && b.projectId.trim() ? b.projectId.trim() : null;
    const now = new Date().toISOString();

    const statements = [
      c.env.DB.prepare(
        `UPDATE threads SET
          subject = COALESCE(?, subject),
          project_id = COALESCE(?, project_id),
          tags_json = COALESCE(?, tags_json),
          updated_at = ?
         WHERE id = ?`
      ).bind(b.subject ?? null, nextProjectId, tagsJson, now, id),
    ];

    if (nextProjectId) {
      statements.push(
        c.env.DB.prepare('UPDATE messages SET project_id = ? WHERE thread_id = ?').bind(nextProjectId, id)
      );
    }

    await c.env.DB.batch(statements);

    if (nextProjectId) {
      await recordDecisionFeedback(c.env.DB, {
        threadId: id,
        eventType: 'project_moved',
        eventData: { newProjectId: nextProjectId },
      });
    }

    return c.json({ success: true, projectId: nextProjectId || undefined });
  } catch (err: any) {
    return c.json({ error: 'Failed to update thread', details: err?.message }, 500);
  }
});

app.post('/api/threads', async (c) => {
  try {
    const b = await c.req.json();
    const id = b.id || `thread-${Date.now()}`;
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT OR REPLACE INTO threads
       (id, project_id, inbox_id, channel, inbox_role, subject, snippet, participants_json, last_message_timestamp, message_count, is_read, is_starred, is_archived, tags_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        b.projectId,
        b.inboxId,
        b.channel || 'gmail',
        b.role || b.inboxRole || 'support',
        b.subject || '(No Subject)',
        b.snippet || '',
        JSON.stringify(b.participants || []),
        b.lastMessageTimestamp || now,
        b.messageCount || 1,
        b.isRead ? 1 : 0,
        b.isStarred ? 1 : 0,
        b.isArchived ? 1 : 0,
        JSON.stringify(b.tags || []),
        b.createdAt || now,
        now
      )
      .run();
    return c.json({ success: true, id });
  } catch (err: any) {
    return c.json({ error: 'Failed to save thread', details: err?.message }, 500);
  }
});

// REAL MAIL API ENDPOINTS WITH D1 PERSISTENCE
app.post('/api/mail/verify', async (c) => {
  try {
    const body = await c.req.json();
    let { email, password, appPassword, imapHost, imapPort, smtpHost, smtpPort, inboxId } = body;
    let pwd = password || appPassword;
    let storedRow: any = null;

    // Allow verifying an existing stored inbox by inboxId without sending the password back to the browser
    if (!pwd && (inboxId || email)) {
      storedRow = inboxId
        ? await c.env.DB.prepare('SELECT id, email, channel, receiving_mode, app_password, imap_host, imap_port, smtp_host, smtp_port FROM inboxes WHERE id = ?')
            .bind(inboxId)
            .first<any>()
        : await c.env.DB.prepare('SELECT id, email, channel, receiving_mode, app_password, imap_host, imap_port, smtp_host, smtp_port FROM inboxes WHERE LOWER(email) = LOWER(?)')
            .bind(String(email))
            .first<any>();
      if (storedRow) {
        email = email || storedRow.email;
        if (storedRow.app_password) pwd = storedRow.app_password;
        imapHost = imapHost || storedRow.imap_host;
        imapPort = imapPort || storedRow.imap_port;
        smtpHost = smtpHost || storedRow.smtp_host;
        smtpPort = smtpPort || storedRow.smtp_port;
      }
    }

    const emailStr = String(email || '').trim();
    const domain = emailStr.includes('@') ? emailStr.split('@')[1].toLowerCase() : '';

    // Cloudflare Email Sending / Routing inbox without SMTP password
    if (!pwd) {
      if (emailStr && (storedRow?.channel === 'cloudflare' || isDomainOnCloudflareSending(domain, c.env) || (storedRow?.receiving_mode === 'routing' && domain && !PUBLIC_WEBMAIL_DOMAINS.has(domain)))) {
        const ready = Boolean(c.env.EMAIL);
        if (ready && storedRow?.id) {
          await c.env.DB.prepare("UPDATE inboxes SET status = 'connected', delivery_error = NULL WHERE id = ?")
            .bind(storedRow.id)
            .run()
            .catch(() => {});
          await c.env.DB.prepare('UPDATE mailbox_sync SET error = NULL, lease_until = 0 WHERE inbox_id = ?')
            .bind(storedRow.id)
            .run()
            .catch(() => {});
        }
        return c.json({
          success: ready,
          imap: {
            success: true,
            message: `Inbound live via Cloudflare Email Routing (${domain}).`,
          },
          smtp: {
            success: ready,
            message: ready
              ? `Cloudflare Email Sending ready for ${emailStr}.`
              : 'Cloudflare EMAIL binding is not configured on this Worker.',
          },
        });
      }
      return c.json({ success: false, message: 'Email and App Password are required' }, 400);
    }

    if (!emailStr) {
      return c.json({ success: false, message: 'Email and App Password are required' }, 400);
    }

    // Resend API key verification (supports both full-access and sending-only keys)
    if (String(pwd).trim().startsWith('re_') || (smtpHost && String(smtpHost).toLowerCase().includes('resend'))) {
      const start = Date.now();
      const resendRes = await fetch('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${String(pwd).trim()}` },
      });
      const resendData: any = await resendRes.json().catch(() => ({}));
      const msg = String(resendData?.message || '');
      const sendingOnlyValid = resendRes.status === 401 && /restricted to only send emails/i.test(msg);
      const ok = resendRes.ok || sendingOnlyValid;
      if (ok && storedRow?.id) {
        await c.env.DB.prepare("UPDATE inboxes SET status = 'connected', delivery_error = NULL WHERE id = ?").bind(storedRow.id).run().catch(() => {});
        await c.env.DB.prepare('UPDATE mailbox_sync SET error = NULL, lease_until = 0 WHERE inbox_id = ?').bind(storedRow.id).run().catch(() => {});
      }
      return c.json({
        success: ok,
        imap: {
          success: true,
          message: 'Inbound routed via Cloudflare / forwarding.',
          latencyMs: 0,
        },
        smtp: {
          success: ok,
          message: ok
            ? `Resend API key verified${sendingOnlyValid ? ' (sending-only key)' : ''}. Outbound ready.`
            : msg || `Resend authentication failed (HTTP ${resendRes.status}).`,
          latencyMs: Date.now() - start,
        },
      });
    }

    const isZoho =
      storedRow?.channel === 'zoho' ||
      emailStr.toLowerCase().includes('zoho') ||
      (imapHost && String(imapHost).toLowerCase().includes('zoho')) ||
      (smtpHost && String(smtpHost).toLowerCase().includes('zoho'));
    const defaultImap = isZoho ? 'imap.zoho.com' : 'imap.gmail.com';
    const defaultSmtp = isZoho ? 'smtp.zoho.com' : 'smtp.gmail.com';
    const skipImapCheck = Boolean(storedRow?.receiving_mode === 'routing' && isZoho);

    const result = await verifyMailConnection(
      {
        email: emailStr,
        password: pwd,
        imapHost: imapHost || defaultImap,
        imapPort: Number(imapPort) || 993,
        smtpHost: smtpHost || defaultSmtp,
        smtpPort: Number(smtpPort) || 465,
      },
      { skipImap: skipImapCheck }
    );

    // Auto-heal stored Zoho host/port and clear stale errors in D1 when verification succeeded
    if (storedRow?.id && (result.smtp.resolvedHost || result.imap.resolvedHost || result.smtp.success)) {
      const nextSmtpHost = result.smtp.resolvedHost || storedRow.smtp_host;
      const nextSmtpPort = result.smtp.resolvedPort || storedRow.smtp_port || 465;
      const nextImapHost = result.imap.resolvedHost || storedRow.imap_host;
      if (
        nextSmtpHost !== storedRow.smtp_host ||
        nextSmtpPort !== storedRow.smtp_port ||
        nextImapHost !== storedRow.imap_host ||
        result.smtp.success
      ) {
        await c.env.DB.prepare(
          "UPDATE inboxes SET smtp_host = COALESCE(?, smtp_host), smtp_port = COALESCE(?, smtp_port), imap_host = COALESCE(?, imap_host), status = CASE WHEN ? = 1 THEN 'connected' ELSE status END, delivery_error = CASE WHEN ? = 1 THEN NULL ELSE delivery_error END WHERE id = ?"
        )
          .bind(
            nextSmtpHost ?? null,
            nextSmtpPort ?? null,
            nextImapHost ?? null,
            result.smtp.success ? 1 : 0,
            result.smtp.success ? 1 : 0,
            storedRow.id
          )
          .run()
          .catch(() => {});
      }
      if (result.imap.success || storedRow.receiving_mode === 'routing') {
        await c.env.DB.prepare('UPDATE mailbox_sync SET error = NULL, lease_until = 0 WHERE inbox_id = ?')
          .bind(storedRow.id)
          .run()
          .catch(() => {});
      }
    }

    return c.json(result);
  } catch (error: any) {
    return c.json({ success: false, message: error?.message || 'Verification process encountered an error' }, 500);
  }
});

app.post('/api/mail/fetch', async (c) => {
  const { inboxId, force } = await c.req.json();
  const inbox = await c.env.DB.prepare('SELECT * FROM inboxes WHERE id = ?').bind(inboxId).first<any>();
  if (!inbox) return c.json({ success: false, message: 'Inbox not found.' }, 404);
  if (!isImapSyncEligible(inbox)) {
    if (inbox.receiving_mode === 'routing' || inbox.channel === 'cloudflare') {
      return c.json({ success: true, fetched: 0, skipped: 0, message: 'Inbound arrives live via Email Routing.' });
    }
    return c.json({ success: false, message: 'Save an App Password for this mailbox before syncing.' }, 400);
  }
  if (force) {
    await c.env.DB.prepare('UPDATE mailbox_sync SET lease_until = 0, error = NULL WHERE inbox_id = ?')
      .bind(inboxId)
      .run()
      .catch(() => {});
  }
  const result = await syncMailbox(c.env.DB, inbox, parseSkipTags(c.env.WARMUP_FILTER_TAGS));
  await notifyNewMail(c.env, result.inserted, 'recent');
  if (result.inserted.length > 0 && c.env.AI) {
    const task = triageStoredThreadsWithClef({ env: c.env, alerts: result.inserted, maxThreads: 5 });
    try { c.executionCtx.waitUntil(task); } catch { void task; }
  }
  const { inserted: _inserted, ...publicResult } = result;
  // A deferred result means we did not contact the mail server (still backing off from a stored failure), so it is not a gateway error.
  const status = result.success || ('deferred' in result && result.deferred) ? 200 : 502;
  return c.json({ ...publicResult, message: 'error' in publicResult ? publicResult.error : undefined }, status);
});

// One-click Resync & Auto-Repair endpoint for the UI's Sync All / Fix / Test buttons
app.post('/api/mail/resync', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const targetInboxId = typeof body?.inboxId === 'string' && body.inboxId.trim() ? body.inboxId.trim() : null;
    const repair = body?.repair !== false;
    const skipTags = parseSkipTags(c.env.WARMUP_FILTER_TAGS);
    const now = new Date().toISOString();

    const rows = targetInboxId
      ? [await c.env.DB.prepare('SELECT * FROM inboxes WHERE id = ?').bind(targetInboxId).first<any>()].filter(Boolean)
      : ((await c.env.DB.prepare('SELECT * FROM inboxes ORDER BY created_at ASC').all<any>()).results || []);

    if (targetInboxId && rows.length === 0) {
      return c.json({ success: false, message: 'Inbox not found.' }, 404);
    }

    const processInbox = async (inbox: any) => {
      const emailStr = String(inbox.email || '').trim();
      const domain = emailStr.includes('@') ? emailStr.split('@')[1].toLowerCase() : '';
      const pwd = typeof inbox.app_password === 'string' ? inbox.app_password.trim() : '';
      const isResend = Boolean(pwd && (pwd.startsWith('re_') || String(inbox.smtp_host || '').toLowerCase().includes('resend')));
      const isRouting = inbox.receiving_mode === 'routing' || inbox.channel === 'cloudflare';
      const hadError = Boolean(inbox.status === 'error' || inbox.delivery_error);
      let repaired = false;

      // 1. Resend-backed routing inbox (e.g. external-DNS forwarded mailbox)
      if (isResend) {
        try {
          const resendRes = await fetch('https://api.resend.com/domains', {
            headers: { Authorization: `Bearer ${pwd}` },
          });
          const resendData: any = await resendRes.json().catch(() => ({}));
          const msg = String(resendData?.message || '');
          const ok = resendRes.ok || (resendRes.status === 401 && /restricted to only send emails/i.test(msg));
          if (ok) {
            await c.env.DB.prepare("UPDATE inboxes SET status = 'connected', delivery_error = NULL, last_synced_at = ? WHERE id = ?")
              .bind(now, inbox.id).run().catch(() => {});
            await c.env.DB.prepare('UPDATE mailbox_sync SET error = NULL, lease_until = 0, pending = 0 WHERE inbox_id = ?')
              .bind(inbox.id).run().catch(() => {});
            return { inboxId: inbox.id, email: emailStr, ok: true, mode: 'resend', repaired: hadError, fetched: 0, message: 'Resend outbound & Cloudflare inbound ready.' };
          }
          return { inboxId: inbox.id, email: emailStr, ok: false, mode: 'resend', repaired: false, fetched: 0, message: msg || `Resend check failed (HTTP ${resendRes.status}).` };
        } catch (err: any) {
          return { inboxId: inbox.id, email: emailStr, ok: false, mode: 'resend', repaired: false, fetched: 0, message: err?.message || 'Resend verification failed.' };
        }
      }

      // 2. Mailbox-mode IMAP account (e.g. Gmail App Password or Zoho IMAP mailbox)
      if (isImapSyncEligible(inbox) && !isRouting) {
        if (repair) {
          await c.env.DB.prepare('UPDATE mailbox_sync SET lease_until = 0, error = NULL WHERE inbox_id = ?')
            .bind(inbox.id).run().catch(() => {});
        }
        const syncRes = await syncMailbox(c.env.DB, inbox, skipTags);
        if (syncRes.inserted.length > 0) {
          await notifyNewMail(c.env, syncRes.inserted, 'recent');
          if (c.env.AI) {
            const task = triageStoredThreadsWithClef({ env: c.env, alerts: syncRes.inserted, maxThreads: 5 });
            try { c.executionCtx.waitUntil(task); } catch { void task; }
          }
        }
        if (syncRes.success) {
          await c.env.DB.prepare("UPDATE inboxes SET status = 'connected', delivery_error = NULL WHERE id = ?")
            .bind(inbox.id).run().catch(() => {});
          return {
            inboxId: inbox.id,
            email: emailStr,
            ok: true,
            mode: 'imap',
            repaired: hadError,
            fetched: 'fetched' in syncRes ? (syncRes.fetched || 0) : 0,
            message: `Synced live (${'fetched' in syncRes ? (syncRes.fetched || 0) : 0} new).`,
          };
        }
        return {
          inboxId: inbox.id,
          email: emailStr,
          ok: false,
          mode: 'imap',
          repaired: false,
          fetched: 0,
          message: ('error' in syncRes && syncRes.error) ? String(syncRes.error) : 'Mailbox sync failed.',
        };
      }

      // 3. Routing-mode account with SMTP password (e.g. Zoho SMTP + Cloudflare Email Routing)
      if (pwd && isRouting) {
        const isZoho = inbox.channel === 'zoho' || String(inbox.smtp_host || '').toLowerCase().includes('zoho');
        const verify = await verifyMailConnection(
          {
            email: emailStr,
            password: pwd,
            imapHost: inbox.imap_host || (isZoho ? 'imap.zoho.com' : 'imap.gmail.com'),
            imapPort: Number(inbox.imap_port) || 993,
            smtpHost: inbox.smtp_host || (isZoho ? 'smtp.zoho.com' : 'smtp.gmail.com'),
            smtpPort: Number(inbox.smtp_port) || 465,
          },
          { skipImap: true }
        );
        const cfFallbackReady = Boolean(c.env.EMAIL) && isDomainOnCloudflareSending(domain, c.env);
        if (verify.smtp.success) {
          const nextHost = verify.smtp.resolvedHost || inbox.smtp_host;
          const nextPort = verify.smtp.resolvedPort || inbox.smtp_port || 465;
          if (nextHost !== inbox.smtp_host || nextPort !== inbox.smtp_port) repaired = true;
          await c.env.DB.prepare(
            "UPDATE inboxes SET smtp_host = COALESCE(?, smtp_host), smtp_port = COALESCE(?, smtp_port), status = 'connected', delivery_error = NULL, last_synced_at = ? WHERE id = ?"
          )
            .bind(nextHost ?? null, nextPort ?? null, now, inbox.id)
            .run()
            .catch(() => {});
          await c.env.DB.prepare('UPDATE mailbox_sync SET error = NULL, lease_until = 0, pending = 0 WHERE inbox_id = ?')
            .bind(inbox.id).run().catch(() => {});
          return {
            inboxId: inbox.id,
            email: emailStr,
            ok: true,
            mode: 'smtp',
            repaired: repaired || hadError,
            fetched: 0,
            message: `SMTP verified (${nextHost}:${nextPort}) & Cloudflare routing live.`,
          };
        }
        if (cfFallbackReady) {
          await c.env.DB.prepare("UPDATE inboxes SET status = 'connected', delivery_error = NULL, last_synced_at = ? WHERE id = ?")
            .bind(now, inbox.id).run().catch(() => {});
          await c.env.DB.prepare('UPDATE mailbox_sync SET error = NULL, lease_until = 0, pending = 0 WHERE inbox_id = ?')
            .bind(inbox.id).run().catch(() => {});
          return {
            inboxId: inbox.id,
            email: emailStr,
            ok: true,
            mode: 'cloudflare',
            repaired: true,
            fetched: 0,
            message: `Cloudflare Email Sending & Routing ready (SMTP fallback active: ${verify.smtp.message}).`,
          };
        }
        return {
          inboxId: inbox.id,
          email: emailStr,
          ok: false,
          mode: 'smtp',
          repaired: false,
          fetched: 0,
          message: verify.smtp.message || 'SMTP verification failed.',
        };
      }

      // 4. Passwordless Cloudflare Email Routing & Sending custom-domain account
      if (isRouting && domain && !PUBLIC_WEBMAIL_DOMAINS.has(domain)) {
        const ready = Boolean(c.env.EMAIL) && (isDomainOnCloudflareSending(domain, c.env) || inbox.channel === 'cloudflare');
        if (ready) {
          await c.env.DB.prepare("UPDATE inboxes SET status = 'connected', delivery_error = NULL, last_synced_at = ? WHERE id = ?")
            .bind(now, inbox.id).run().catch(() => {});
          await c.env.DB.prepare('UPDATE mailbox_sync SET error = NULL, lease_until = 0, pending = 0 WHERE inbox_id = ?')
            .bind(inbox.id).run().catch(() => {});
          return {
            inboxId: inbox.id,
            email: emailStr,
            ok: true,
            mode: 'cloudflare',
            repaired: hadError,
            fetched: 0,
            message: `Cloudflare Routing & Sending ready (${domain}).`,
          };
        }
        return {
          inboxId: inbox.id,
          email: emailStr,
          ok: false,
          mode: 'cloudflare',
          repaired: false,
          fetched: 0,
          message: `Cloudflare Email Sending is not enabled for ${domain}.`,
        };
      }

      // 5. Gmail OAuth-only inbox (synced in browser session)
      return {
        inboxId: inbox.id,
        email: emailStr,
        ok: true,
        mode: 'gmail_oauth',
        repaired: false,
        fetched: 0,
        message: 'Uses Google Sign-In in this browser.',
      };
    };

    const results: any[] = [];
    for (let i = 0; i < rows.length; i += 3) {
      results.push(...(await Promise.all(rows.slice(i, i + 3).map(processInbox))));
    }

    const failures = results.filter((r) => !r.ok).map((r) => `${r.email}: ${r.message}`);
    const healthy = results.filter((r) => r.ok).length;
    const repairedCount = results.filter((r) => r.repaired).length;
    const fetchedTotal = results.reduce((sum, r) => sum + (r.fetched || 0), 0);

    return c.json({
      success: failures.length === 0,
      total: results.length,
      healthy,
      repaired: repairedCount,
      fetched: fetchedTotal,
      failures,
      results,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error?.message || 'Resync failed' }, 500);
  }
});

// BATCH IMPORT THREADS & MESSAGES INTO D1
app.post('/api/import/batch', async (c) => {
  try {
    const { threads, notify } = await c.req.json();
    if (!Array.isArray(threads)) return c.json({ error: 'threads must be an array' }, 400);
    const inserted = await saveMailThreads(c.env.DB, threads, undefined, { r2: c.env.MAIL_ATTACHMENTS });
    if (notify !== false) await notifyNewMail(c.env, inserted, 'recent');
    if (inserted.length > 0 && c.env.AI) {
      // Triage only recent imported mail in the background so historical archive imports stay fast
      const recentCutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
      const recentAlerts = inserted.filter((a) => {
        const ts = Date.parse(a.timestamp);
        return Number.isFinite(ts) && ts >= recentCutoff;
      });
      if (recentAlerts.length > 0) {
        const task = triageStoredThreadsWithClef({ env: c.env, alerts: recentAlerts, maxThreads: 5 });
        try { c.executionCtx.waitUntil(task); } catch { void task; }
      }
    }
    return c.json({ success:true,threadsImported:threads.length,messagesImported:threads.reduce((n,t) => n + t.messages.length,0) });
  } catch (error:any) {
    return c.json({ success:false,error:error?.message || 'Mail persistence failed' },500);
  }
});

function addressList(value: unknown): string[] {
  return normalizeRecipientList(value);
}

function storedAddressJson(value: unknown): string | null {
  const list = addressList(value);
  return list.length ? JSON.stringify(list) : null;
}

function emailServiceFailure(error: any, from: string): string {
  const domain = from.split('@')[1] || from;
  switch (error?.code) {
    case 'E_SENDER_DOMAIN_NOT_AVAILABLE':
    case 'E_SENDER_NOT_VERIFIED':
      return `${from} cannot send yet. Onboard ${domain} in Cloudflare under Email Service → Email Sending, then try again.`;
    case 'E_DAILY_LIMIT_EXCEEDED':
      return 'The daily sending limit is reached. Try again tomorrow.';
    case 'E_RATE_LIMIT_EXCEEDED':
      return 'Sending too quickly. Wait a moment and try again.';
    default:
      return error?.message || 'Failed to send email';
  }
}

async function sendViaCloudflareEmail(
  env: Bindings,
  params: {
    email: string;
    senderName?: string;
    toList: string[];
    ccList: string[];
    bccList: string[];
    subject?: string;
    text?: string;
    body?: string;
    html?: string;
    inReplyTo?: unknown;
    references?: unknown;
    attachments?: any[];
  }
): Promise<{ success: boolean; messageId: string }> {
  if (!env.EMAIL) {
    throw new Error('Email sending is not configured on this inbox yet.');
  }
  const headers = sanitizeThreadingHeaders(params.inReplyTo, params.references);
  const lifted = liftInlineImages(params.html, Array.isArray(params.attachments) ? params.attachments : []);
  const files = lifted.files
    .filter((file: any) => file?.contentBase64)
    .map((file: any) => ({
      content: String(file.contentBase64).replace(/\s+/g, ''),
      filename: String(file.name || file.filename || 'attachment').replace(/[\r\n"]/g, ''),
      type: file.type || 'application/octet-stream',
      disposition: (file.inline && file.contentId ? 'inline' : 'attachment') as 'attachment' | 'inline',
      ...(file.inline && file.contentId ? { contentId: String(file.contentId) } : {}),
    }));
  const cleanName = (params.senderName || '').replace(/[\r\n<>]+/g, ' ').trim();
  const plainText = String(params.text || params.body || '');
  const safeText = plainText.trim() ? plainText : lifted.html ? undefined : '(Empty message)';
  const sent = await env.EMAIL.send({
    from: cleanName && cleanName.toLowerCase() !== params.email.toLowerCase() ? { email: params.email, name: cleanName } : params.email,
    to: params.toList,
    ...(params.ccList.length ? { cc: params.ccList } : {}),
    ...(params.bccList.length ? { bcc: params.bccList } : {}),
    subject: params.subject || 'No Subject',
    ...(safeText !== undefined ? { text: safeText } : {}),
    ...(lifted.html ? { html: lifted.html } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(files.length ? { attachments: files } : {}),
  });
  return { success: true, messageId: sent.messageId };
}

app.post('/api/mail/send', async (c) => {
  try {
    const {
      email,
      password,
      appPassword,
      smtpHost,
      smtpPort,
      to,
      subject,
      body,
      text,
      html,
      inReplyTo,
      references,
      threadId,
      inboxId,
      projectId,
      senderName,
      cc,
      bcc,
      attachments,
    } = await c.req.json();

    let pwd = password || appPassword;
    let host = smtpHost;
    let port = Number(smtpPort) || 465;
    let matchedInboxIdForHeal: string | null = null;
    const isSyntheticAlias = typeof inboxId === 'string' && inboxId.startsWith('sent-to-');

    // If password not passed in payload, look up from stored inboxes in D1 (exact email first, then inboxId if not synthetic)
    if (!pwd && (email || inboxId) && !isSyntheticAlias) {
      try {
        const inboxRow =
          (email
            ? await c.env.DB.prepare(
                'SELECT id, email, app_password, smtp_host, smtp_port FROM inboxes WHERE LOWER(email) = LOWER(?) AND app_password IS NOT NULL AND app_password != \'\''
              )
                .bind(String(email))
                .first<any>()
            : null) ||
          (inboxId
            ? await c.env.DB.prepare(
                'SELECT id, email, app_password, smtp_host, smtp_port FROM inboxes WHERE id = ? AND app_password IS NOT NULL AND app_password != \'\''
              )
                .bind(String(inboxId))
                .first<any>()
            : null);
        // Only apply a stored SMTP password when the row matches this email address (never authenticate as another user's Zoho mailbox)
        if (
          inboxRow &&
          inboxRow.app_password &&
          (!email || String(inboxRow.email || '').toLowerCase() === String(email).trim().toLowerCase())
        ) {
          pwd = inboxRow.app_password as string;
          host = host || (inboxRow.smtp_host as string) || undefined;
          port = Number(inboxRow.smtp_port) || port;
          matchedInboxIdForHeal = inboxRow.id || null;
        }
      } catch (dbLookupErr) {
        console.warn('Could not query inbox password from D1:', dbLookupErr);
      }
    }

    if (!email || !to) {
      return c.json({ success: false, message: 'Missing parameters (email, to)' }, 400);
    }

    const toList = addressList(to);
    const ccList = addressList(cc);
    const bccList = addressList(bcc);
    if (toList.length === 0) {
      return c.json({ success: false, message: 'Missing a recipient address.' }, 400);
    }

    const normalizedFrom = String(email).trim().toLowerCase();
    const fromDomain = normalizedFrom.includes('@') ? normalizedFrom.split('@')[1] : '';
    const canCloudflareDomainSend = isDomainOnCloudflareSending(fromDomain, c.env);

    let sendResult: any = { success: true, messageId: `msg-out-${Date.now()}` };

    if (!pwd) {
      let routingInbox = await c.env.DB.prepare(
        'SELECT id, channel, receiving_mode FROM inboxes WHERE LOWER(email) = ?'
      ).bind(normalizedFrom).first<any>();
      // Allow sending from synthetic catch-all aliases or any configured inbox on a connected custom domain
      if (!routingInbox && fromDomain && !PUBLIC_WEBMAIL_DOMAINS.has(fromDomain)) {
        routingInbox = await c.env.DB.prepare(
          "SELECT id, channel, receiving_mode FROM inboxes WHERE (channel = 'cloudflare' OR receiving_mode = 'routing') AND LOWER(email) LIKE ? LIMIT 1"
        ).bind(`%@${fromDomain}`).first<any>();
      }
      const allowedViaCloudflare =
        routingInbox?.channel === 'cloudflare' ||
        (Boolean(routingInbox) && (canCloudflareDomainSend || (routingInbox.receiving_mode === 'routing' && !PUBLIC_WEBMAIL_DOMAINS.has(fromDomain))));

      if (!allowedViaCloudflare) {
        return c.json({
          success: false,
          message: 'No SMTP password on file. Sign in with Gmail to send for free.',
        }, 400);
      }
      if (!c.env.EMAIL) {
        return c.json({ success: false, message: 'Email sending is not configured on this inbox yet.' }, 500);
      }
      try {
        sendResult = await sendViaCloudflareEmail(c.env, {
          email: String(email).trim(),
          senderName,
          toList,
          ccList,
          bccList,
          subject,
          text,
          body,
          html,
          inReplyTo,
          references,
          attachments,
        });
      } catch (error: any) {
        return c.json({ success: false, message: emailServiceFailure(error, String(email)) }, 502);
      }
    }

    // Dispatch via Resend API or SMTP if password/appPassword is provided
    if (pwd) {
      const isResend = String(pwd).startsWith('re_') || (host && String(host).toLowerCase().includes('resend'));
      if (isResend) {
        const headers = sanitizeThreadingHeaders(inReplyTo, references);
        const lifted = liftInlineImages(html, Array.isArray(attachments) ? attachments : []);
        const files = lifted.files
          .filter((file: any) => file?.contentBase64)
          .map((file: any) => ({
            content: String(file.contentBase64).replace(/\s+/g, ''),
            filename: String(file.name || file.filename || 'attachment').replace(/[\r\n"]/g, ''),
            ...(file.inline && file.contentId ? { content_id: String(file.contentId) } : {}),
          }));
        const cleanName = (senderName || '').replace(/[\r\n<>]+/g, ' ').trim();
        try {
          const resendRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${String(pwd).trim()}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              from: cleanName && cleanName.toLowerCase() !== normalizedFrom ? `${cleanName} <${email}>` : email,
              to: toList,
              ...(ccList.length ? { cc: ccList } : {}),
              ...(bccList.length ? { bcc: bccList } : {}),
              subject: subject || 'No Subject',
              text: text || body || '',
              ...(lifted.html ? { html: lifted.html } : {}),
              ...(Object.keys(headers).length ? { headers } : {}),
              ...(files.length ? { attachments: files } : {}),
            }),
          });
          const resendData: any = await resendRes.json().catch(() => ({}));
          if (!resendRes.ok) {
            return c.json({ success: false, message: resendData?.message || `Resend error (${resendRes.status})` }, 502);
          }
          sendResult = { success: true, messageId: resendData?.id };
        } catch (resendErr: any) {
          return c.json({ success: false, message: resendErr?.message || 'Failed to send email via Resend' }, 502);
        }
      } else {
        const isZoho = normalizedFrom.includes('zoho') || (host && String(host).toLowerCase().includes('zoho'));
        host = host || (isZoho ? 'smtp.zoho.com' : 'smtp.gmail.com');
        port = port || 465;
        const cleanHeaders = sanitizeThreadingHeaders(inReplyTo, references);

        try {
          sendResult = await sendSmtpEmail({
            config: {
              email: String(email).trim(),
              password: pwd,
              imapHost: '',
              smtpHost: host,
              smtpPort: port,
            },
            senderName,
            to: toList,
            cc: ccList,
            bcc: bccList,
            subject: subject || 'No Subject',
            text: text || body || '',
            html,
            inReplyTo: cleanHeaders['In-Reply-To'],
            references: cleanHeaders.References,
            attachments,
          });
          // Auto-heal smtp_host / smtp_port in D1 when Zoho fallback succeeded on a different host/port
          if (
            matchedInboxIdForHeal &&
            ((sendResult.resolvedHost && sendResult.resolvedHost !== host) ||
              (sendResult.resolvedPort && sendResult.resolvedPort !== port))
          ) {
            await c.env.DB.prepare('UPDATE inboxes SET smtp_host = ?, smtp_port = ? WHERE id = ?')
              .bind(sendResult.resolvedHost || host, sendResult.resolvedPort || port, matchedInboxIdForHeal)
              .run()
              .catch(() => {});
          }
        } catch (smtpErr: any) {
          // Automatic failover to Cloudflare Email Sending if this custom domain is onboarded on Cloudflare
          if (c.env.EMAIL && canCloudflareDomainSend) {
            console.warn(JSON.stringify({
              message: 'smtp send failed, falling back to Cloudflare Email Sending',
              from: normalizedFrom,
              smtpHost: host,
              error: String(smtpErr?.message || smtpErr).slice(0, 200),
            }));
            try {
              sendResult = await sendViaCloudflareEmail(c.env, {
                email: String(email).trim(),
                senderName,
                toList,
                ccList,
                bccList,
                subject,
                text,
                body,
                html,
                inReplyTo,
                references,
                attachments,
              });
            } catch (cfErr: any) {
              return c.json({
                success: false,
                message: `SMTP failed (${smtpErr?.message || 'error'}) and Cloudflare fallback failed (${emailServiceFailure(cfErr, String(email))})`,
              }, 502);
            }
          } else {
            return c.json({ success: false, message: smtpErr?.message || 'Failed to send email via SMTP' }, 500);
          }
        }
      }
    }

    // Persist sent email into Cloudflare D1
    const now = new Date().toISOString();
    const sentMsgId = `msg-out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const msgText = text || body || '';
    const toObjects = toList.map((addr: string) => ({ name: addr.split('@')[0], address: addr }));
    const emailLower = String(email).toLowerCase();

    let targetProjId = projectId;
    let targetInboxId = inboxId;
    let targetRole = 'general';
    let targetChannel = emailLower.includes('zoho') ? 'zoho' : emailLower.includes('gmail') ? 'gmail' : 'cloudflare';

    if (targetInboxId) {
      try {
        const inboxRow = await c.env.DB.prepare('SELECT * FROM inboxes WHERE id = ?').bind(targetInboxId).first();
        if (inboxRow) {
          targetProjId = targetProjId || (inboxRow.project_id as string);
          targetRole = (inboxRow.role as string) || targetRole;
          targetChannel = (inboxRow.channel as string) || targetChannel;
        }
      } catch {}
    }

    if (!targetProjId) {
      try {
        const firstProj = await c.env.DB.prepare('SELECT id FROM projects LIMIT 1').first();
        targetProjId = (firstProj?.id as string) || `proj-${Date.now()}`;
      } catch {}
    }

    let activeThreadId = threadId || `thread-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const existingThread = await c.env.DB.prepare('SELECT id, participants_json, tags_json FROM threads WHERE id = ?')
      .bind(activeThreadId)
      .first<{ id: string; participants_json: string | null; tags_json: string | null }>()
      .catch(() => null);

    const snippetText = msgText.length > 80 ? `You: ${msgText.slice(0, 80)}...` : `You: ${msgText}`;

    if (existingThread) {
      try {
        // Merge any new recipients into participants_json and strip TRASH tag when replying
        let mergedParticipantsJson = existingThread.participants_json || '[]';
        try {
          const parsedP = JSON.parse(existingThread.participants_json || '[]');
          const list = Array.isArray(parsedP) ? [...parsedP] : [];
          const seen = new Set(list.map((p: any) => String(p?.address || '').toLowerCase()).filter(Boolean));
          for (const person of [{ name: senderName || 'You', address: email }, ...toObjects]) {
            const key = person.address.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              list.push(person);
            }
          }
          mergedParticipantsJson = JSON.stringify(list);
        } catch {}

        let cleanedTagsJson = existingThread.tags_json || '[]';
        try {
          const parsedT = JSON.parse(existingThread.tags_json || '[]');
          if (Array.isArray(parsedT)) {
            cleanedTagsJson = JSON.stringify(parsedT.filter((tag: any) => String(tag).toUpperCase() !== 'TRASH'));
          }
        } catch {}

        await c.env.DB.prepare(
          `UPDATE threads SET
            snippet = ?,
            participants_json = ?,
            tags_json = ?,
            last_message_timestamp = ?,
            message_count = message_count + 1,
            is_read = 1,
            updated_at = ?
           WHERE id = ?`
        ).bind(snippetText, mergedParticipantsJson, cleanedTagsJson, now, now, activeThreadId).run();
        await recordDecisionFeedback(c.env.DB, { threadId: activeThreadId, eventType: 'user_replied' });
      } catch (dbErr) {
        console.warn('Failed to update thread in D1:', dbErr);
      }
    } else {
      try {
        await c.env.DB.prepare(
          `INSERT INTO threads
           (id, project_id, inbox_id, channel, inbox_role, subject, snippet, participants_json, last_message_timestamp, message_count, is_read, is_starred, is_archived, tags_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, 0, ?, ?, ?)`
        ).bind(
          activeThreadId,
          targetProjId || 'proj-default',
          targetInboxId || 'inbox-default',
          targetChannel,
          targetRole,
          subject || 'No Subject',
          snippetText,
          JSON.stringify([
            { name: senderName || 'You', address: email },
            ...toObjects,
          ]),
          now,
          JSON.stringify(['SENT']),
          now,
          now
        ).run();
      } catch (dbErr) {
        console.warn('Failed to insert thread in D1:', dbErr);
      }
    }

    // Store sent attachment metadata (and base64 if safely within D1 size limits)
    let storedAttachmentsJson: string | null = null;
    if (Array.isArray(attachments) && attachments.length > 0) {
      let budget = 700_000;
      const safeAtts = attachments.map((att: any) => {
        const b64 = typeof att?.contentBase64 === 'string' ? att.contentBase64 : undefined;
        if (b64 && b64.length <= 450_000 && b64.length <= budget) {
          budget -= b64.length;
          return {
            name: att.name || att.filename || 'attachment',
            size: att.size || `${Math.max(1, Math.round((b64.length * 3) / 4 / 1024))} KB`,
            type: att.type || 'application/octet-stream',
            contentBase64: b64,
          };
        }
        return {
          name: att.name || att.filename || 'attachment',
          size: att.size || '',
          type: att.type || 'application/octet-stream',
          ...(b64 ? { oversized: true } : {}),
        };
      });
      storedAttachmentsJson = JSON.stringify(safeAtts);
    }

    try {
      await c.env.DB.prepare(
        `INSERT INTO messages
         (id, thread_id, inbox_id, project_id, channel, inbox_role, from_json, to_json, cc_json, bcc_json, subject, body_text, body_html, timestamp, is_outgoing, message_id, in_reply_to, references_json, attachments_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
      ).bind(
        sentMsgId,
        activeThreadId,
        targetInboxId || 'inbox-default',
        targetProjId || 'proj-default',
        targetChannel,
        targetRole,
        JSON.stringify({ name: senderName || 'You', address: email }),
        JSON.stringify(toObjects),
        storedAddressJson(cc),
        storedAddressJson(bcc),
        subject || 'No Subject',
        msgText,
        html || null,
        now,
        sendResult.messageId || sentMsgId,
        inReplyTo || null,
        references ? JSON.stringify(references) : null,
        storedAttachmentsJson,
        now
      ).run();
    } catch (dbErr) {
      console.warn('Failed to insert message into D1:', dbErr);
    }

    const rejected = Array.isArray(sendResult?.envelope?.rejected)
      ? sendResult.envelope.rejected.filter((item: unknown) => typeof item === 'string' && item.includes('@'))
      : [];
    console.log(JSON.stringify({
      message: 'mail send accepted',
      to: addressList(to).length,
      cc: addressList(cc).length,
      bcc: addressList(bcc).length,
      rejected: rejected.length,
    }));

    return c.json({
      success: true,
      threadId: activeThreadId,
      messageId: sentMsgId,
      smtpResult: sendResult,
      rejected,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error?.message || 'Failed to send email via SMTP' }, 500);
  }
});

// CREATE / PERSIST OUTGOING OR INCOMING MESSAGE DIRECTLY IN D1
app.post('/api/messages', async (c) => {
  try {
    const body = await c.req.json();
    const {
      threadId,
      inboxId,
      projectId,
      channel,
      inboxRole,
      from,
      to,
      cc,
      bcc,
      subject,
      bodyText,
      bodyHtml,
      timestamp,
      isOutgoing,
      messageId,
      inReplyTo,
      references,
      attachments,
    } = body;

    const msgId = body.id || `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    const msgTime = timestamp || now;

    await c.env.DB.prepare(
      `INSERT OR REPLACE INTO messages
       (id, thread_id, inbox_id, project_id, channel, inbox_role, from_json, to_json, cc_json, bcc_json, subject, body_text, body_html, timestamp, is_outgoing, message_id, in_reply_to, references_json, attachments_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      msgId,
      threadId,
      inboxId,
      projectId,
      channel || 'cloudflare',
      inboxRole || 'general',
      JSON.stringify(from || {}),
      JSON.stringify(to || []),
      storedAddressJson(cc),
      storedAddressJson(bcc),
      subject || 'No Subject',
      bodyText || '',
      bodyHtml || null,
      msgTime,
      isOutgoing ? 1 : 0,
      messageId || null,
      inReplyTo || null,
      references ? JSON.stringify(references) : null,
      attachments ? JSON.stringify(attachments) : null,
      now
    ).run();

    // Check if thread exists; compute exact message_count and MAX timestamp so retries never double-count
    const thread = await c.env.DB.prepare('SELECT id FROM threads WHERE id = ?').bind(threadId).first();
    const snippetBody = (bodyText || '').length > 80 ? `${(bodyText || '').slice(0, 80)}...` : (bodyText || '');
    const snippetLine = `${isOutgoing ? 'You: ' : ''}${snippetBody}`;
    if (!thread) {
      await c.env.DB.prepare(
        `INSERT INTO threads
         (id, project_id, inbox_id, channel, inbox_role, subject, snippet, participants_json, last_message_timestamp, message_count, is_read, is_starred, is_archived, tags_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, 0, ?, ?, ?)`
      ).bind(
        threadId,
        projectId,
        inboxId,
        channel || 'cloudflare',
        inboxRole || 'general',
        subject || 'No Subject',
        snippetLine,
        JSON.stringify([from || {}, ...(to || [])]),
        msgTime,
        JSON.stringify([isOutgoing ? 'SENT' : 'INBOX']),
        now,
        now
      ).run();
    } else {
      await c.env.DB.prepare(
        `UPDATE threads SET
          snippet = CASE WHEN last_message_timestamp <= ? THEN ? ELSE snippet END,
          last_message_timestamp = MAX(last_message_timestamp, ?),
          message_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ?),
          updated_at = ?
         WHERE id = ?`
      ).bind(msgTime, snippetLine, msgTime, threadId, now, threadId).run();
    }

    return c.json({ success: true, id: msgId });
  } catch (err: any) {
    return c.json({ error: 'Failed to create message', details: err?.message }, 500);
  }
});

// INBOUND WEBHOOK / SIMULATOR ENDPOINT (TESTING & THIRD-PARTY WEBHOOKS)
app.post('/api/mail/inbound-webhook', async (c) => {
  try {
    const contentType = c.req.header('content-type') || '';
    let from = c.req.header('x-envelope-from') || '';
    let to = c.req.header('x-envelope-to') || '';

    if (contentType.includes('application/json')) {
      const json = await c.req.json();
      from = json.from || from || 'test@example.com';
      to = json.to || to || 'inbox@example.com';

      if (json.raw) {
        const res = await processInboundEmail(json.raw, from, to, c.env);
        return c.json(res, res.success ? 200 : 500);
      }

      const syntheticMime = `From: ${from}\r\nTo: ${to}\r\nSubject: ${json.subject || 'Inbound Message'}\r\nDate: ${new Date().toUTCString()}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${json.body || json.text || ''}`;
      const res = await processInboundEmail(syntheticMime, from, to, c.env);
      return c.json(res, res.success ? 200 : 500);
    } else {
      const rawText = await c.req.text();
      const res = await processInboundEmail(rawText, from, to, c.env);
      return c.json(res, res.success ? 200 : 500);
    }
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Inbound webhook error' }, 500);
  }
});

// CLOUDFLARE CLEF DECISION ENDPOINTS
app.post('/api/clef/triage', async (c) => {
  try {
    const body = await c.req.json();
    const { threadId, messageId, forceFresh, modelOverride } = body;
    if (!threadId) return c.json({ error: 'threadId is required' }, 400);

    if (!forceFresh) {
      const cached = await getCachedClefDecision(c.env.DB, messageId, threadId);
      if (cached) return c.json({ decision: cached, cached: true });
    }

    const thread = await c.env.DB.prepare('SELECT * FROM threads WHERE id = ?').bind(threadId).first<any>();
    if (!thread) return c.json({ error: 'Thread not found' }, 404);

    const msg = messageId
      ? await c.env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(messageId).first<any>()
      : await c.env.DB.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY timestamp DESC LIMIT 1').bind(threadId).first<any>();

    if (!msg) return c.json({ error: 'Message not found' }, 404);

    const inbox = (await c.env.DB.prepare('SELECT * FROM inboxes WHERE id = ?').bind(thread.inbox_id).first<any>()) || {
      id: thread.inbox_id,
      name: 'Inbox',
      email: 'user@example.com',
      role: thread.inbox_role,
      channel: thread.channel,
    };
    const from = JSON.parse(msg.from_json || '{}');
    const to = JSON.parse(msg.to_json || '[]');
    const cc = msg.cc_json ? JSON.parse(msg.cc_json) : undefined;
    const { availableProjects, learnedProjectHint } = await loadProjectMatchingContext(c.env.DB, from?.address);
    const currentProject = availableProjects.find((p) => p.id === thread.project_id) || {
      id: thread.project_id,
      name: thread.project_id,
    };

    const emailState = constructEmailState({
      subject: msg.subject || thread.subject,
      bodyText: msg.body_text || '',
      from,
      to,
      cc,
      currentProject,
      currentInbox: inbox,
      availableProjects,
      senderKnown: true,
      learnedProjectHint,
    });

    const decision = await triageInboundEmail({
      emailState,
      threadId,
      messageId: msg.id,
      env: c.env,
      forceFresh: Boolean(forceFresh),
      modelOverride,
    });

    return c.json({ decision, cached: false });
  } catch (err: any) {
    return c.json({ error: err?.message || 'Triage failed' }, 500);
  }
});

app.get('/api/clef/decisions/:threadId', async (c) => {
  const threadId = c.req.param('threadId');
  const decision = await getCachedClefDecision(c.env.DB, undefined, threadId);
  if (!decision) return c.json({ error: 'No decision found' }, 404);
  return c.json({ decision });
});

app.get('/api/clef/evaluation', async (c) => {
  const report = await generateClefEvaluationReport(c.env.DB);
  return c.json(report);
});

// AI SMART REPLY & BRIEFINGS
app.post('/api/ai/smart-reply', async (c) => {
  try {
    const {
      threadId,
      userRequested,
      threadSubject,
      latestMessage,
      senderName,
      inboxEmail,
      inboxRole,
      channel,
      tone,
      userInstructions,
    } = await c.req.json();

    const mode = c.env.CLEF_TRIAGE_MODE || 'primary';

    // Clef Draft Gating:
    // Do not call Gemini merely because an email exists.
    // Only offer/call generative drafting when Clef says needs_reply and safe_to_generate_draft,
    // or when the user explicitly requests a draft.
    if (mode === 'primary' && !userRequested && threadId) {
      const decision = await getCachedClefDecision(c.env.DB, undefined, threadId);
      if (decision) {
        const choices = decision.selectedChoices;
        const probs = decision.probabilityDistributions;
        const needsReply = choices.needs_reply && (probs.needs_reply >= 0.6);
        const safeDraft = choices.safe_to_generate_draft && (probs.safe_to_generate_draft >= 0.6);

        if (!needsReply || !safeDraft) {
          return c.json({
            reply: '',
            suggestions: [],
            gated: true,
            reason: 'Clef triage indicated this message does not require a reply or is not suitable for automated drafting.',
            source: 'clef_gated',
          });
        }
      }
    }

    const apiKey = c.env.GEMINI_API_KEY;
    if (!apiKey) {
      const fallbackReplies: Record<string, string> = {
        support: `Hello ${senderName || 'there'},\n\nThank you for reaching out to our support team. We have received your message regarding "${threadSubject || 'your inquiry'}" and are actively looking into it.\n\nCould you please confirm if this is still occurring on your end? We'll follow up shortly with a resolution.\n\nBest regards,\nSupport Team (${inboxEmail})`,
        admin: `Hi ${senderName || 'there'},\n\nThank you for the update. I have reviewed the details for "${threadSubject || 'this item'}" and approved the requested changes.\n\nPlease let me know if any further documentation or sign-off is needed from our side.\n\nRegards,\nOperations & Admin (${inboxEmail})`,
        notifications: `Acknowledged. The alert for "${threadSubject || 'System Alert'}" has been noted and assigned for verification.\n\n-- Automated acknowledgment from ${inboxEmail}`,
        general: `Hi ${senderName || 'there'},\n\nThanks for reaching out! Regarding "${threadSubject || 'your message'}", we've received your note and will get back to you with next steps shortly.\n\nBest,\n${inboxEmail}`,
      };

      if (threadId) {
        await recordDecisionFeedback(c.env.DB, {
          threadId,
          eventType: 'draft_used',
          eventData: { userRequested: Boolean(userRequested), source: 'template_fallback' },
        });
      }

      return c.json({
        reply: fallbackReplies[inboxRole] || fallbackReplies.general,
        source: 'template_fallback',
        suggestions: [
          'Thanks for the update, will check immediately.',
          'Acknowledged, our team is on it.',
          'Could you provide additional logs/details?',
        ],
      });
    }

    const ai = new GoogleGenAI({ apiKey });
    const prompt = `You are assisting an email user replying in a Unified Inbox.
Originating Inbox: ${inboxEmail} (${channel} - Role: ${inboxRole})
Thread Subject: ${threadSubject || 'No Subject'}
Sender: ${senderName || 'Sender'}
Tone Preference: ${tone || 'Professional and helpful'}
User Specific Guidance: ${userInstructions || 'Craft a professional response'}
Latest Message Body:
"""
${latestMessage || ''}
"""

Instructions:
1. Write an immediate, context-aware reply suitable to send directly to the customer or colleague.
2. Sign off appropriately matching the role (${inboxRole}).
3. Provide 3 quick 1-line followup suggestion chips.
Format your output as strict JSON:
{
  "reply": "string (the actual drafted reply body)",
  "suggestions": ["short suggestion 1", "short suggestion 2", "short suggestion 3"]
}`;

    const response = await ai.models.generateContent({
      model: c.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    });

    const parsed = JSON.parse(response.text || '{}');

    if (threadId) {
      await recordDecisionFeedback(c.env.DB, {
        threadId,
        eventType: 'draft_used',
        eventData: { userRequested: Boolean(userRequested), source: 'gemini' },
      });
    }

    return c.json({
      reply: parsed.reply || '',
      suggestions: parsed.suggestions || [],
      source: 'gemini',
    });
  } catch (error: any) {
    return c.json({ error: 'Failed to generate smart reply', details: error?.message }, 500);
  }
});

// AI Clean Formatting Endpoint
app.post('/api/ai/clean-format', async (c) => {
  let rawInputText = '';
  try {
    const body = await c.req.json().catch(() => ({}));
    rawInputText = String(body?.text || '');
    if (!rawInputText.trim()) {
      return c.json({ error: 'Text is required' }, 400);
    }
    const text = rawInputText;

    const apiKey = c.env.GEMINI_API_KEY;
    if (!apiKey) {
      const local = cleanFormatText(text);
      return c.json({
        html: local.html,
        plainText: local.plainText,
        summary: local.summary,
        source: 'local_engine',
      });
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const prompt = `You are a world-class executive email editor. A user has drafted an email or response and requested a clean, professional polish.
Your task is to take what they said and format and polish it so it reads clearly, eloquently, and effortlessly.

RULES:
1. PRESERVE INTENT, FACTS, & TONE: Keep all factual information, names, dates, amounts, and questions. Do not invent new facts or alter their authentic message.
2. NATURAL, COHESIVE PARAGRAPHS:
   - Group related sentences into natural paragraphs (2-4 sentences each).
   - DO NOT break every single sentence onto its own line.
   - Separate paragraphs with <p style="margin-bottom: 12px; line-height: 1.6;">...</p>.
3. REAL HTML LISTS:
   - If they list action items, deliverables, numbered steps, or questions, convert them into clean HTML <ul style="list-style-type: disc; margin: 12px 0; padding-left: 24px; line-height: 1.6;"> or <ol style="list-style-type: decimal; margin: 12px 0; padding-left: 24px; line-height: 1.6;"> with <li style="margin-bottom: 6px;"> items.
4. TASTEFUL EMPHASIS & NO UGLY UNDERLINES:
   - NEVER use <u> underline tags in emails (they look like broken links to recipients).
   - Only bold true action item labels or section headings (e.g., <b>Next steps:</b>). Do NOT bold random words, dates, or dollar amounts in running sentences.
5. GREETING & SIGN-OFF:
   - Keep greetings (e.g. "Hi Sarah,") and sign-offs (e.g. "Best regards,") on their own clean lines.

Raw text to format:
"""
${text}
"""

Return JSON in this format:
{
  "html": "<p style=\\"margin-bottom: 12px; line-height: 1.6;\\">...</p>...",
  "plainText": "Clean plain text version",
  "summary": "Short 1-sentence note of formatting applied (e.g., 'Polished grammar, grouped into clean paragraphs, and structured action items.')"
}`;

    const response = await ai.models.generateContent({
      model: c.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const responseText = response.text || '{}';
    let parsed: any;
    try {
      parsed = JSON.parse(responseText);
    } catch {
      const local = cleanFormatText(text);
      parsed = {
        html: local.html,
        plainText: local.plainText,
        summary: local.summary,
      };
    }

    const localFallback = cleanFormatText(text);
    return c.json({
      html: parsed.html || localFallback.html,
      plainText: parsed.plainText || localFallback.plainText,
      summary: parsed.summary || localFallback.summary,
      source: 'gemini_ai',
    });
  } catch (error: any) {
    const local = cleanFormatText(rawInputText || '');
    return c.json({
      html: local.html,
      plainText: local.plainText,
      summary: local.summary,
      source: 'fallback',
    });
  }
});

// PROJECT AI EXECUTIVE BRIEFING
// Uses Clef to decide which messages belong in the briefing and their priority,
// then gives only the selected structured items to Gemini for writing.
app.post('/api/ai/project-summary', async (c) => {
  try {
    const { projectName, inboxes, threads } = await c.req.json();
    const threadList = Array.isArray(threads) ? threads : [];

    // Prioritize threads using Clef decisions
    const prioritized = [...threadList].map((t: any) => {
      const dec = t.decision;
      let score = 0;
      if (dec?.selectedChoices) {
        const u = dec.selectedChoices.urgency;
        if (u === 'urgent') score += 100;
        else if (u === 'high') score += 70;
        else if (u === 'normal') score += 30;

        if (dec.selectedChoices.contains_action_item) score += 60;
        if (dec.selectedChoices.human_attention) score += 50;
        if (dec.selectedChoices.needs_reply) score += 40;

        if (dec.selectedChoices.likely_newsletter || dec.selectedChoices.category === 'newsletter') score -= 50;
        if (dec.selectedChoices.likely_automated_notification || dec.selectedChoices.category === 'automated') score -= 30;
      } else {
        if (!t.isRead) score += 20;
      }
      return { thread: t, score };
    });

    prioritized.sort((a, b) => b.score - a.score);
    const selected = prioritized.slice(0, 7).map((item) => item.thread);

    const apiKey = c.env.GEMINI_API_KEY;

    if (!apiKey) {
      const unreadCount = threadList.filter((t: any) => !t.isRead).length;
      return c.json({
        summary: `Project "${projectName}" currently tracks ${threadList.length} conversations across ${(inboxes || []).length} connected communication inboxes (${unreadCount} unread). Priority triage identified ${selected.length} items requiring attention.`,
        actionItems: ['Review recent priority messages', 'Check pending customer tickets'],
        clefPrioritized: true,
        selectedCount: selected.length,
      });
    }

    const ai = new GoogleGenAI({ apiKey });
    const threadSnippets = selected
      .map((t: any, idx: number) => {
        const dec = t.decision?.selectedChoices;
        const urgencyLabel = dec?.urgency || (t.isRead ? 'Low' : 'Normal');
        const catLabel = dec?.category || t.role || 'General';
        const actionLabel = dec?.contains_action_item ? ' [Action item detected]' : '';
        return `[${idx + 1}] Inbox: ${t.inboxEmail || t.channel || 'General'} | Subject: "${t.subject}" | Priority: ${urgencyLabel} | Category: ${catLabel}${actionLabel} | Status: ${t.isRead ? 'Read' : 'UNREAD'}`;
      })
      .join('\n');

    const prompt = `You are a productivity executive assistant in a Unified Inbox Hub.
Project Name: "${projectName}"
Connected Inboxes: ${(inboxes || []).map((i: any) => `${i.name} (${i.email})`).join(', ')}
High-Priority Threads (pre-filtered and triaged by Clef):
${threadSnippets || 'No active priority threads.'}

Instructions:
Provide a concise executive briefing based strictly on these prioritized items:
1. High-level summary (max 3 sentences).
2. 3-4 concrete Action Items.
Output strict JSON:
{
  "summary": "...",
  "actionItems": ["...", "..."],
  "urgentAlert": null
}`;

    const response = await ai.models.generateContent({
      model: c.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    });

    const parsed = JSON.parse(response.text || '{}');
    return c.json({
      ...parsed,
      clefPrioritized: true,
      selectedCount: selected.length,
    });
  } catch (error: any) {
    return c.json({ error: 'Failed to generate summary', details: error?.message }, 500);
  }
});

/** Extract normalized email addresses from header values like "Name <a@b.com>, c@d.com". */
function extractHeaderEmails(value: string | undefined | null): string[] {
  if (!value) return [];
  const matches = String(value).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  return Array.from(new Set(matches.map((m) => m.trim().toLowerCase())));
}

/** Save every accepted email, using the SMTP envelope (including BCC/aliases) while properly resolving forwarded relay mail (e.g. external domain -> shared@). */
export async function processInboundEmail(rawEmailStream: any, envelopeFrom: string, envelopeTo: string, env: Bindings) {
  try {
    const raw = typeof rawEmailStream === 'string' ? rawEmailStream : await new Response(rawEmailStream).arrayBuffer();
    const parsed = await PostalMime.parse(raw);
    const envelopeRecipient = (envelopeTo || parsed.to?.[0]?.address || '').trim().toLowerCase();
    if (!envelopeRecipient.includes('@')) throw new Error('Missing delivery recipient');
    const now = new Date().toISOString();

    const parsedToEmails = (parsed.to || [])
      .map((t: any) => String(t?.address || '').trim().toLowerCase())
      .filter((a: string) => a.includes('@'));
    const parsedCcEmails = (parsed.cc || [])
      .map((c: any) => String(c?.address || '').trim().toLowerCase())
      .filter((a: string) => a.includes('@'));
    const envelopeDirectlyAddressed =
      parsedToEmails.includes(envelopeRecipient) || parsedCcEmails.includes(envelopeRecipient);
    const [envelopeLocal, envelopeDomain] = envelopeRecipient.split('@');
    const isRelayEnvelope = RELAY_LOCAL_PARTS.has(envelopeLocal);

    // If mail was forwarded into a relay address (e.g. yehuda@lilmodlabs.com -> shared@kenegdo.app),
    // route it directly to the real connected destination inbox instead of filing under the relay inbox.
    let forwardedTargetInbox: any = null;
    if (!envelopeDirectlyAddressed) {
      const headerCandidates: string[] = [];
      for (const h of parsed.headers || []) {
        const key = String((h as any)?.key || '').toLowerCase();
        if (
          key === 'x-original-to' ||
          key === 'x-forwarded-to' ||
          key === 'original-recipient' ||
          key === 'delivered-to' ||
          key === 'x-projectinbox-recipient'
        ) {
          for (const addr of extractHeaderEmails((h as any)?.value)) {
            if (addr !== envelopeRecipient && !headerCandidates.includes(addr)) headerCandidates.push(addr);
          }
        }
      }
      const orderedCandidates = Array.from(
        new Set([...headerCandidates, ...parsedToEmails, ...parsedCcEmails])
      ).filter((addr) => addr !== envelopeRecipient);

      if (orderedCandidates.length > 0) {
        const placeholders = orderedCandidates.map(() => '?').join(',');
        const matchedRows = await env.DB.prepare(
          `SELECT * FROM inboxes WHERE LOWER(email) IN (${placeholders}) ORDER BY created_at ASC`
        )
          .bind(...orderedCandidates)
          .all<any>();
        const byEmail = new Map<string, any>();
        for (const row of matchedRows.results || []) {
          const e = String(row.email || '').toLowerCase();
          if (e && !byEmail.has(e)) byEmail.set(e, row);
        }
        for (const cand of orderedCandidates) {
          const matched = byEmail.get(cand);
          if (!matched) continue;
          const candDomain = cand.split('@')[1] || '';
          // Resolve to the addressed inbox when it's on another domain (external forwarding) or when the envelope is a dedicated relay alias
          if ((candDomain && candDomain !== envelopeDomain) || isRelayEnvelope) {
            forwardedTargetInbox = matched;
            break;
          }
        }
      }
    }

    const recipient = forwardedTargetInbox
      ? String(forwardedTargetInbox.email).trim().toLowerCase()
      : envelopeRecipient;

    let inbox =
      forwardedTargetInbox ||
      (await env.DB.prepare('SELECT * FROM inboxes WHERE LOWER(email) = ? ORDER BY created_at LIMIT 1')
        .bind(recipient)
        .first<any>());

    let envelopeInboxId: string | null = null;
    if (forwardedTargetInbox) {
      const envInbox = await env.DB.prepare('SELECT id FROM inboxes WHERE LOWER(email) = ? ORDER BY created_at LIMIT 1')
        .bind(envelopeRecipient)
        .first<{ id: string }>();
      envelopeInboxId = envInbox?.id || null;
    }

    if (!inbox) {
      const domain = recipient.split('@')[1];
      // Unknown aliases get their own account; never assign them to an unrelated mailbox.
      const related = await env.DB.prepare('SELECT project_id FROM inboxes WHERE LOWER(email) LIKE ? ORDER BY created_at LIMIT 1').bind(`%@${domain}`).first<any>();
      const projectId = related?.project_id || `routing-${domain}`;
      const inboxId = `routing-${recipient}`;
      await env.DB.batch([
        env.DB.prepare('INSERT OR IGNORE INTO projects (id,name,description,color,accent_color,created_at) VALUES (?,?,?,?,?,?)').bind(projectId,domain,'Incoming domain mail','#3B82F6','#E2E8F0',now),
        env.DB.prepare(`INSERT OR IGNORE INTO inboxes (id,project_id,name,email,channel,role,badge_color,status,receiving_mode,created_at)
          VALUES (?,?,?,?,'cloudflare','general','#3B82F6','connected','routing',?)`).bind(inboxId,projectId,recipient,recipient,now),
      ]);
      inbox = await env.DB.prepare('SELECT * FROM inboxes WHERE id = ?').bind(inboxId).first<any>();
    }
    const from = { name: parsed.from?.name || parsed.from?.address || envelopeFrom, address: parsed.from?.address || envelopeFrom };
    const to = (parsed.to || []).map((t: any) => ({ name: t.name || t.address, address: t.address }));
    const ccList = (parsed.cc || []).map((x: any) => x.address).filter(Boolean);
    const inToOrCc =
      to.some((t) => t.address?.toLowerCase() === recipient) ||
      ccList.some((c: string) => String(c).toLowerCase() === recipient);
    // Only append recipient to `to` for genuine BCCs (never inject forwarding relay addresses into `to`)
    if (!forwardedTargetInbox && !inToOrCc) {
      to.push({ name: recipient, address: recipient });
    }
    const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
    const identity = parsed.messageId || digest(typeof raw === 'string' ? raw : new Uint8Array(raw));
    const references = typeof parsed.references === 'string' ? parsed.references.match(/<[^>]+>/g) || [] : [];
    const fallbackThreadId = `inbound-thread-${digest(`${inbox.id}:${references[0] || parsed.inReplyTo || identity}`)}`;
    const id = `inbound-msg-${digest(`${inbox.id}:${identity}`)}`;
    const refCandidates = [id, parsed.messageId, parsed.inReplyTo, ...references].filter(Boolean) as string[];
    // Resolve existing thread BEFORE Clef triage so replies to outbound/moved threads reuse the real threadId & history
    const existingThreadMatch =
      (await findExistingThreadForReferences(env.DB, inbox.id, refCandidates)) ||
      (envelopeInboxId && envelopeInboxId !== inbox.id
        ? await findExistingThreadForReferences(env.DB, envelopeInboxId, refCandidates)
        : null);
    const threadId = existingThreadMatch?.threadId || fallbackThreadId;
    const baseProjectId = existingThreadMatch?.projectId || inbox.project_id;
    const parsedDate = parsed.date ? Date.parse(parsed.date) : NaN;
    const timestamp = Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : now;
    const body = parsed.text || (parsed.html || '').replace(/<[^>]+>/g, ' ');
    const message = { id,threadId,inboxId:inbox.id,projectId:baseProjectId,channel:inbox.channel,inboxRole:inbox.role,
      from,to,cc:ccList.length ? ccList : undefined,subject:parsed.subject || '(No Subject)',bodyText:body,
      bodyHtml:parsed.html,timestamp,isOutgoing:false,messageId:parsed.messageId,inReplyTo:parsed.inReplyTo,references,
      attachments:(parsed.attachments || []).map((att:any) => ({ name:att.filename || 'attachment',
        size:`${att.content?.byteLength || 0} B`,type:att.mimeType,contentBase64:Buffer.from(att.content).toString('base64') })) };

    // --- DETERMINISTIC ROUTING RULES (<1ms, pre-AI) ---
    let clefDecision: ClefDecision | null = null;
    let threadProjectId = baseProjectId;
    let ruleAutoArchive = false;
    const tags = ['INBOUND'];
    let matchedDeterministicRule = false;

    if (!existingThreadMatch) {
      const rule = await matchRoutingRule(env.DB, {
        senderAddress: from.address,
        recipientAddress: recipient,
        subject: message.subject,
      });
      if (rule) {
        threadProjectId = rule.targetProjectId;
        matchedDeterministicRule = true;
        if (rule.targetStream) {
          tags.push(
            rule.targetStream === 'feed'
              ? 'STREAM_FEED'
              : rule.targetStream === 'paper_trail'
              ? 'STREAM_PAPER_TRAIL'
              : 'STREAM_PRIMARY'
          );
        }
        if (rule.autoArchive) ruleAutoArchive = true;
      }
    }

    // --- CLOUDFLARE CLEF-FLASH TRIAGE ---
    try {
      const { availableProjects, learnedProjectHint } = await loadProjectMatchingContext(env.DB, from.address);
      const currentProject = availableProjects.find((p) => p.id === baseProjectId) || {
        id: baseProjectId,
        name: baseProjectId,
      };

      let senderKnown = Boolean(learnedProjectHint);
      if (!senderKnown) {
        try {
          const historySender = await env.DB.prepare(
            "SELECT 1 FROM messages WHERE LOWER(json_extract(from_json, '$.address')) = ? LIMIT 1"
          )
            .bind(from.address.toLowerCase())
            .first<any>();
          senderKnown = Boolean(historySender);
        } catch {}
      }

      let threadHistory: { from: string; bodyText: string; timestamp: string; isOutgoing: boolean }[] = [];
      try {
        const historyMsgs = await env.DB.prepare(
          'SELECT from_json, body_text, timestamp, is_outgoing FROM messages WHERE thread_id = ? ORDER BY timestamp DESC LIMIT 4'
        )
          .bind(threadId)
          .all<any>();
        threadHistory = (historyMsgs.results || []).reverse().map((m: any) => ({
          from: JSON.parse(m.from_json || '{}')?.address || '',
          bodyText: m.body_text || '',
          timestamp: m.timestamp,
          isOutgoing: Boolean(m.is_outgoing),
        }));
      } catch {}

      const emailState = constructEmailState({
        subject: message.subject,
        bodyText: message.bodyText,
        from,
        to,
        cc: message.cc,
        currentProject,
        currentInbox: {
          id: inbox.id,
          name: inbox.name,
          email: inbox.email,
          role: inbox.role,
          channel: inbox.channel,
        },
        availableProjects,
        senderKnown,
        learnedProjectHint,
        threadHistory,
      });

      clefDecision = await triageInboundEmail({
        emailState,
        threadId,
        messageId: id,
        env,
      });

      const mode = env.CLEF_TRIAGE_MODE || 'primary';
      if (mode === 'primary' && clefDecision) {
        // Never move an already-existing thread or override an explicit user routing rule
        if (!existingThreadMatch && !matchedDeterministicRule) {
          threadProjectId = resolveClefProjectRoute({
            decision: clefDecision,
            mode,
            currentProjectId: baseProjectId,
            availableProjects,
            learnedProjectHint,
          });
        }
        tags.push(...clefTagsForDecision(clefDecision, mode));
      }
    } catch (clefErr: any) {
      console.error('[Clef] Inbound triage failed, proceeding without AI classification:', clefErr?.message || clefErr);
      clefDecision = null;
    }

    // Keep message.projectId strictly aligned with threadProjectId
    message.projectId = threadProjectId;

    const inserted = await saveMailThreads(
      env.DB,
      [
        {
          id: threadId,
          projectId: threadProjectId,
          inboxId: inbox.id,
          channel: inbox.channel,
          inboxRole: inbox.role,
          subject: message.subject,
          snippet: body.slice(0, 100),
          participants: [from, ...to],
          lastMessageTimestamp: timestamp,
          messageCount: 1,
          isRead: false,
          isStarred: false,
          isArchived: ruleAutoArchive,
          tags,
          messages: [message],
          clefDecision: clefDecision || undefined,
          ...assessSpam({ headers: parsed.headers, subject: parsed.subject }),
        },
      ],
      env.DB.prepare("UPDATE inboxes SET last_received_at = ?, receiving_mode = 'routing' WHERE id = ?").bind(now, inbox.id),
      { r2: env.MAIL_ATTACHMENTS }
    );
    await notifyNewMail(env, inserted, 'live');
    return { success:true,threadId,messageId:id,resolvedRecipient:recipient,decision:clefDecision };
  } catch (error:any) {
    return { success:false,error:error?.message || 'Failed to store incoming mail' };
  }
}

const COOKIE_NAME = '__inbox_auth';
const SESSION_MAX_AGE = 60 * 60 * 24 * 7;
const MAX_ATTEMPTS_PER_MIN = 8;

function b64urlEncode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str: string): Uint8Array {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function hmacKey(secret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages
  );
}

async function signSession(secret: string, expiry: number): Promise<string> {
  const data = new TextEncoder().encode(`v1.${expiry}`);
  const key = await hmacKey(secret, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, data);
  return `v1.${expiry}.${b64urlEncode(new Uint8Array(sig))}`;
}

async function verifySession(secret: string, cookieValue: string): Promise<boolean> {
  try {
    const parts = cookieValue.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return false;
    const expiry = Number(parts[1]);
    if (!Number.isFinite(expiry) || expiry * 1000 < Date.now()) return false;
    const key = await hmacKey(secret, ['verify']);
    const data = new TextEncoder().encode(`v1.${parts[1]}`);
    return await crypto.subtle.verify('HMAC', key, b64urlDecode(parts[2]) as unknown as BufferSource, data);
  } catch {
    return false;
  }
}

function passwordsEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

const attempts = new Map<string, { count: number; resetAt: number }>();
function isRateLimited(ip: string): boolean {
  const now = Date.now();
  let rec = attempts.get(ip);
  if (!rec || now >= rec.resetAt) {
    if (attempts.size > 5000) attempts.clear();
    rec = { count: 0, resetAt: now + 60_000 };
    attempts.set(ip, rec);
  }
  return rec.count >= MAX_ATTEMPTS_PER_MIN;
}

function esc(s: any): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

function safeNext(raw: any): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  return raw;
}

function getCookie(request: Request): string | null {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === COOKIE_NAME) return rest.join('=');
  }
  return null;
}

function sessionCookie(value: string, maxAge: number): string {
  return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function loginPage(error: boolean, next: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Sign in — ProjectInbox</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0e14;color:#e6e9f0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}.card{width:340px;padding:32px 28px;background:#131722;border:1px solid #232a3a;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.45)}h1{margin:0 0 6px;font-size:20px}p{margin:0 0 20px;font-size:13px;color:#9aa3b5}label{display:block;font-size:12px;color:#9aa3b5;margin-bottom:6px}input{width:100%;padding:10px 12px;font-size:15px;color:#e6e9f0;background:#0b0e14;border:1px solid #2b3347;border-radius:8px;outline:none}input:focus{border-color:#4f7cff}button{width:100%;margin-top:14px;padding:11px;font-size:15px;font-weight:600;color:#fff;background:#2f6bff;border:0;border-radius:8px;cursor:pointer}button:hover{background:#245ae0}.err{margin-bottom:14px;padding:9px 11px;font-size:13px;color:#ffb4b4;background:rgba(255,80,80,.08);border:1px solid rgba(255,80,80,.25);border-radius:8px}</style></head><body><form class="card" method="post" action="/login"><h1>ProjectInbox</h1><p>Enter the password to open the inbox.</p>${error ? `<div class="err">Wrong password. Try again.</div>` : ''}<input type="hidden" name="next" value="${esc(next)}" /><label for="pw">Password</label><input id="pw" type="password" name="password" autocomplete="current-password" autofocus required /><button type="submit">Sign in</button></form></body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  );
}

function setupPage(): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Setup Required — ProjectInbox</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0e14;color:#e6e9f0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}.card{width:460px;max-width:92vw;padding:32px 28px;background:#131722;border:1px solid #232a3a;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.45)}h1{margin:0 0 8px;font-size:20px;color:#fff}p{margin:0 0 16px;font-size:13px;color:#9aa3b5;line-height:1.5}.step{background:#0b0e14;border:1px solid #2b3347;border-radius:8px;padding:12px;margin-bottom:12px}code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;color:#60a5fa;display:block;word-break:break-all;user-select:all}.num{font-size:11px;font-weight:700;color:#9aa3b5;text-transform:uppercase;margin-bottom:4px}</style></head><body><div class="card"><h1>⚡ Set Up Your Password Gate</h1><p>Welcome to your personal ProjectInbox! Before opening the app, create your gate password and session secret using Wrangler in your terminal:</p><div class="step"><div class="num">Step 1: Set your password</div><code>npx wrangler secret put GATE_PASSWORD</code></div><div class="step"><div class="num">Step 2: Set your session encryption key</div><code>npx wrangler secret put SESSION_SECRET</code></div><p style="margin-top:16px;font-size:12px">Once configured, refresh this page to sign in.</p></div></body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  );
}

async function authGuard(request: Request, env: Bindings): Promise<Response | null> {
  if (!env.GATE_PASSWORD || !env.SESSION_SECRET) {
    return setupPage();
  }
  const url = new URL(request.url);
  if (url.pathname === '/login') {
    if (request.method === 'POST') {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (isRateLimited(ip)) return new Response('Too many attempts. Wait a minute and try again.', { status: 429 });
      let form: any;
      try { form = await request.formData(); } catch { form = new Map(); }
      const password = form.get ? String(form.get('password') ?? '') : '';
      const next = safeNext(form.get ? String(form.get('next') ?? '/') : '/');
      if (passwordsEqual(password, env.GATE_PASSWORD)) {
        attempts.delete(ip);
        const expiry = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
        const token = await signSession(env.SESSION_SECRET, expiry);
        return new Response(null, { status: 302, headers: { Location: next, 'Set-Cookie': sessionCookie(token, SESSION_MAX_AGE), 'Cache-Control': 'no-store' } });
      }
      const rec = attempts.get(ip);
      if (rec) rec.count++;
      const q = new URLSearchParams({ error: '1', next });
      return Response.redirect(`${url.origin}/login?${q}`, 302);
    }
    const next = safeNext(url.searchParams.get('next') ?? '/');
    return loginPage(url.searchParams.get('error') === '1', next);
  }
  if (url.pathname === '/logout') {
    return new Response(null, { status: 302, headers: { Location: '/login', 'Set-Cookie': sessionCookie('', 0), 'Cache-Control': 'no-store' } });
  }
  // Chrome fetches this script without the session cookie and rejects any redirect.
  // The VAPID public key is not a secret; the phone must be able to read it while signing in.
  // PWA manifest and icons must be accessible for mobile browser install prompts.
  if (
    url.pathname === '/sw.js' ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname === '/favicon.svg' ||
    url.pathname === '/favicon.ico' ||
    url.pathname === '/favicon-32x32.png' ||
    url.pathname === '/icon-192.png' ||
    url.pathname === '/icon-512.png' ||
    url.pathname === '/apple-touch-icon.png'
  ) return null;
  if (url.pathname === '/api/push/public-key' && request.method === 'GET') return null;
  const token = getCookie(request);
  if (token && (await verifySession(env.SESSION_SECRET, token))) return null;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    return new Response(JSON.stringify({ error: 'Your session expired. Sign in again.' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
  const next = encodeURIComponent(url.pathname + url.search);
  return Response.redirect(`${url.origin}/login?next=${next}`, 302);
}

/** Dispatch due server-side scheduled emails stored in D1 (works even when the browser is closed). */
export async function dispatchDueScheduledMessages(env: Bindings, limit = 5): Promise<number> {
  const now = new Date().toISOString();
  try {
    const { results } = await env.DB.prepare(
      `SELECT id, kind, payload_json, attempts
       FROM scheduled_messages
       WHERE status = 'pending' AND send_at <= ? AND attempts < 5
       ORDER BY send_at ASC
       LIMIT ?`
    )
      .bind(now, limit)
      .all<any>();

    let sentCount = 0;
    for (const row of results || []) {
      const nextAttempts = (Number(row.attempts) || 0) + 1;
      await env.DB.prepare('UPDATE scheduled_messages SET attempts = ?, attempt_at = ? WHERE id = ?')
        .bind(nextAttempts, now, row.id)
        .run();

      let payload: any = null;
      try {
        payload = JSON.parse(row.payload_json || '{}');
      } catch {}
      if (!payload) continue;

      // Resolve inbox email & SMTP config from D1
      const fromInboxId = payload.fromInboxId || '';
      const inbox = fromInboxId
        ? await env.DB.prepare('SELECT * FROM inboxes WHERE id = ?').bind(fromInboxId).first<any>()
        : null;
      const fromEmail =
        inbox?.email ||
        (typeof fromInboxId === 'string' && fromInboxId.startsWith('sent-to-')
          ? fromInboxId.replace(/^sent-to-/, '')
          : '');
      if (!fromEmail) {
        await env.DB.prepare(
          "UPDATE scheduled_messages SET status = ?, last_error = ? WHERE id = ?"
        )
          .bind(nextAttempts >= 5 ? 'failed' : 'pending', 'Sender mailbox not found.', row.id)
          .run();
        continue;
      }

      const sendBody =
        row.kind === 'reply'
          ? {
              email: fromEmail,
              inboxId: inbox?.id || fromInboxId,
              projectId: inbox?.project_id,
              threadId: payload.threadId,
              to: payload.to,
              cc: payload.cc,
              bcc: payload.bcc,
              subject: payload.subject,
              body: payload.text || '',
              html: payload.html,
              senderName: inbox?.name,
              attachments: payload.attachments,
            }
          : {
              email: fromEmail,
              inboxId: inbox?.id || fromInboxId,
              projectId: payload.projectId || inbox?.project_id,
              to: payload.toAddress,
              cc: payload.cc,
              bcc: payload.bcc,
              subject: payload.subject,
              body: payload.body || '',
              html: payload.html,
              senderName: inbox?.name,
              attachments: payload.attachments,
            };

      try {
        const internalReq = new Request('https://internal/api/mail/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(sendBody),
        });
        const res = await app.fetch(internalReq, env);
        const data: any = await res.json().catch(() => ({}));
        if (res.ok && data?.success) {
          await env.DB.prepare("UPDATE scheduled_messages SET status = 'sent', last_error = NULL WHERE id = ?")
            .bind(row.id)
            .run();
          sentCount += 1;
        } else {
          await env.DB.prepare('UPDATE scheduled_messages SET status = ?, last_error = ? WHERE id = ?')
            .bind(nextAttempts >= 5 ? 'failed' : 'pending', data?.message || data?.error || 'Send failed', row.id)
            .run();
        }
      } catch (err: any) {
        await env.DB.prepare('UPDATE scheduled_messages SET status = ?, last_error = ? WHERE id = ?')
          .bind(nextAttempts >= 5 ? 'failed' : 'pending', err?.message || 'Send failed', row.id)
          .run();
      }
    }
    return sentCount;
  } catch {
    return 0;
  }
}

// Export both HTTP fetch handler and Cloudflare Email Worker handler
export default {
  fetch: async (request: Request, env: Bindings, ctx: ExecutionContext) => {
    const gate = await authGuard(request, env);
    if (gate) return gate;
    const pathname = new URL(request.url).pathname;
    if (pathname !== '/api' && !pathname.startsWith('/api/')) {
      // DOM and Workers expose different TypeScript Request types for the same runtime object.
      const asset = await env.ASSETS.fetch(request as unknown as Parameters<Fetcher['fetch']>[0]);
      if (pathname === '/sw.js' || pathname === '/manifest.webmanifest' || asset.headers.get('content-type')?.includes('text/html') || pathname === '/') {
        const headers = new Headers(asset.headers);
        headers.set('Cache-Control', 'no-cache');
        if (pathname === '/sw.js') headers.set('Service-Worker-Allowed', '/');
        return new Response(asset.body as unknown as BodyInit, { status: asset.status, headers });
      }
      return asset;
    }
    return app.fetch(request, env, ctx);
  },
  async scheduled(_event: unknown, env: Bindings, ctx: ExecutionContext) {
    const runs = await syncSavedMailboxes(env.DB, parseSkipTags(env.WARMUP_FILTER_TAGS));
    const inserted = runs.flatMap((run) => run.inserted);
    ctx.waitUntil(notifyNewMail(env, inserted, 'recent'));
    ctx.waitUntil(purgeExpiredTrash(env.DB, 30));
    ctx.waitUntil(dispatchDueScheduledMessages(env, 5));
    if (env.AI) {
      if (inserted.length > 0) {
        ctx.waitUntil(triageStoredThreadsWithClef({ env, alerts: inserted, maxThreads: 8 }));
      } else {
        ctx.waitUntil(backfillUntriagedThreads(env, 6));
      }
    }
  },
  async email(message: ForwardableEmailMessage, env: Bindings, _ctx: ExecutionContext) {
    const result = await processInboundEmail(message.raw, message.from, message.to, env);
    const envelopeRecipient = message.to.trim().toLowerCase();
    const resolvedRecipient = ((result as any).resolvedRecipient || envelopeRecipient).trim().toLowerCase();
    let forwardError: string | null = null;
    try {
      const rawOverrides = JSON.parse(env.FORWARD_EMAIL_BY_DOMAIN || '{}');
      const overrides: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawOverrides || {})) {
        if (typeof v === 'string') overrides[k.trim().toLowerCase()] = v;
      }
      const forwardTarget =
        overrides[resolvedRecipient.split('@')[1]] ||
        overrides[envelopeRecipient.split('@')[1]] ||
        env.FORWARD_EMAIL;
      if (forwardTarget && forwardTarget.toLowerCase() !== envelopeRecipient && forwardTarget.toLowerCase() !== resolvedRecipient) {
        await message.forward(forwardTarget, new Headers({ 'X-ProjectInbox-Recipient': resolvedRecipient }) as any);
      }
    } catch (error:any) { forwardError = error?.message || 'Backup forwarding failed'; }
    const isTransientForwardRateLimit =
      result.success &&
      Boolean(forwardError) &&
      /\b421\b|4\.7\.28|rate limit|unsolicited mail|temporarily/i.test(forwardError || '');
    if (isTransientForwardRateLimit) {
      console.warn(JSON.stringify({
        message: 'backup forward rate-limited after email was saved',
        recipient: resolvedRecipient,
        error: forwardError,
      }));
    }
    const error = !result.success ? result.error : isTransientForwardRateLimit ? null : forwardError;
    await env.DB.prepare('UPDATE inboxes SET delivery_error = ? WHERE LOWER(email) = ?').bind(error || null, resolvedRecipient).run();
    if (resolvedRecipient !== envelopeRecipient) {
      await env.DB.prepare('UPDATE inboxes SET delivery_error = NULL WHERE LOWER(email) = ?').bind(envelopeRecipient).run().catch(() => {});
    }
    // Returning normally used to silently acknowledge failed deliveries. Surface storage or permanent backup failures.
    if (error) throw new Error(error);
  },
};

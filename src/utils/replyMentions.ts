import type { Thread, Message, InboxAccount } from '../types';
import { parseAddress, type Contact } from './contacts';
import { splitRecipientAddresses } from './recipientAddresses';

export interface RecipientChip {
  name: string;
  address: string;
}

const PUBLIC_EMAIL_DOMAINS = new Set([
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

/** Returns targetMessage only when it actually belongs to thread (or one of its cross-inbox member threads); otherwise falls back to thread's own message. */
function resolveTargetMessage(thread: Thread & { memberIds?: string[] }, targetMessage?: Message): Message | undefined {
  const threadMessages = thread.messages || [];
  if (targetMessage) {
    const memberIds = Array.isArray(thread.memberIds) ? thread.memberIds : [];
    const matchesThreadId =
      !targetMessage.threadId ||
      targetMessage.threadId === thread.id ||
      memberIds.includes(targetMessage.threadId);
    const existsInThread =
      threadMessages.length === 0 ||
      !targetMessage.id ||
      threadMessages.some((m) => m.id === targetMessage.id);
    if (matchesThreadId && existsInThread) {
      return targetMessage;
    }
  }
  return (
    [...threadMessages].reverse().find((m) => !m.isOutgoing) ||
    threadMessages[threadMessages.length - 1]
  );
}

/** Resolves the default inbox account to reply from based on the email address the message was sent to, strictly respecting the thread's project. */
export function resolveReplyInbox(
  thread: Thread,
  targetMessage: Message | undefined,
  inboxes: InboxAccount[],
  projectInboxes?: InboxAccount[],
  gmailSendAs?: string[]
): InboxAccount | undefined {
  if (!inboxes || inboxes.length === 0) return undefined;

  // Strictly scope project inboxes to THIS thread's projectId (never trust a sidebar project filter from another project)
  const ownProjectInboxes = thread.projectId
    ? inboxes.filter((i) => i.projectId === thread.projectId)
    : (projectInboxes || []);

  // 1. Identify the source message to reply to (guarded against stale messages from another thread/project)
  const source = resolveTargetMessage(thread, targetMessage);

  // 2. Extract candidate recipient emails that the email was sent to
  const candidateEmails: string[] = [];
  if (source) {
    if (source.isOutgoing) {
      if (source.from?.address) candidateEmails.push(source.from.address.trim().toLowerCase());
    } else {
      if (Array.isArray(source.to)) {
        for (const t of source.to) {
          if (t?.address) candidateEmails.push(t.address.trim().toLowerCase());
        }
      }
      if (Array.isArray(source.cc)) {
        for (const c of source.cc) {
          const parsed = parseAddress(c);
          if (parsed.address) candidateEmails.push(parsed.address.trim().toLowerCase());
        }
      }
      if (Array.isArray(source.bcc)) {
        for (const b of source.bcc) {
          const parsed = parseAddress(b);
          if (parsed.address) candidateEmails.push(parsed.address.trim().toLowerCase());
        }
      }
    }
  }

  const findInPool = (pool: InboxAccount[]): InboxAccount | undefined => {
    if (pool.length === 0) return undefined;

    // A. Match candidate email directly against pool
    for (const email of candidateEmails) {
      const exact = pool.find((i) => (i?.email || '').toLowerCase() === email);
      if (exact) return exact;
    }

    // B. Match candidate email against Gmail Send-As aliases if pool has a Gmail inbox
    if (gmailSendAs && gmailSendAs.length > 0) {
      for (const email of candidateEmails) {
        if (gmailSendAs.some((alias) => (alias || '').toLowerCase() === email)) {
          const gmailInbox = pool.find((i) => i.channel === 'gmail');
          if (gmailInbox) return gmailInbox;
        }
      }
    }

    // C. Match candidate email sharing a custom domain of a pool inbox (never spoof public webmail domains like gmail.com)
    const knownDomains = new Set(
      pool
        .map((i) => (i?.email ? i.email.split('@')[1]?.toLowerCase() : undefined))
        .filter((d): d is string => typeof d === 'string' && d.length > 0 && !PUBLIC_EMAIL_DOMAINS.has(d))
    );
    for (const email of candidateEmails) {
      const domain = email.split('@')[1]?.toLowerCase();
      if (domain && knownDomains.has(domain)) {
        const carrier =
          pool.find((i) => (i?.email || '').toLowerCase().endsWith(`@${domain}`)) ||
          pool[0];
        return {
          ...carrier,
          id: `sent-to-${email}`,
          name: email.split('@')[0],
          email,
          channel: carrier?.channel || 'cloudflare',
          role: carrier?.role || 'general',
          projectId: thread.projectId || carrier?.projectId || 'default',
          badgeColor: carrier?.badgeColor || '#3B82F6',
          unreadCount: 0,
          status: 'connected',
          lastSyncedAt: new Date().toISOString(),
        };
      }
    }

    // D. Match by message inboxId (e.g. BCC or mailing list delivery)
    if (source?.inboxId) {
      const match = pool.find(
        (i) => i.id === source.inboxId || (i?.email && i.email.toLowerCase() === source.inboxId.toLowerCase())
      );
      if (match) return match;
    }

    // E. Match by thread inboxId
    if (thread.inboxId) {
      const match = pool.find(
        (i) => i.id === thread.inboxId || (i?.email && i.email.toLowerCase() === thread.inboxId.toLowerCase())
      );
      if (match) return match;
    }

    // F. Check any incoming messages in the thread (newest to oldest)
    const incomingMessages = [...(thread.messages || [])].reverse().filter((m) => !m.isOutgoing);
    for (const msg of incomingMessages) {
      for (const t of msg.to || []) {
        if (!t?.address) continue;
        const addr = t.address.trim().toLowerCase();
        const match = pool.find((i) => (i?.email || '').toLowerCase() === addr);
        if (match) return match;
      }
      if (msg.inboxId) {
        const match = pool.find(
          (i) => i.id === msg.inboxId || (i?.email && i.email.toLowerCase() === msg.inboxId.toLowerCase())
        );
        if (match) return match;
      }
    }

    // G. Check thread participants matching pool inbox email
    for (const p of thread.participants || []) {
      if (!p?.address) continue;
      const addr = p.address.trim().toLowerCase();
      const match = pool.find((i) => (i?.email || '').toLowerCase() === addr);
      if (match) return match;
    }

    return undefined;
  };

  // When this thread's project has its own connected inboxes, ALWAYS stay within this project's inboxes
  // so replies never silently send from another project's email address.
  if (ownProjectInboxes.length > 0) {
    return findInPool(ownProjectInboxes) || ownProjectInboxes[0];
  }

  // Only when the thread's project has no dedicated inboxes yet, fall back across all connected inboxes.
  return findInPool(inboxes) || inboxes[0];
}

/** The @token being typed at the caret. Names can include spaces; a newline or a second @ ends it. */
export function mentionAtCursor(text: string, cursor: number): { start: number; query: string } | null {
  const safe = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safe);
  const match = before.match(/(?:^|[\s([{])@([^\n@]{0,80})$/);
  if (!match) return null;
  const query = match[1];
  return { start: safe - query.length - 1, query };
}

/** People on this thread who may not be in the saved contact list yet. */
export function mergeMentionContacts(
  contacts: Contact[],
  people: RecipientChip[],
  projectId?: string
): Contact[] {
  const seen = new Set(contacts.map((contact) => (contact?.address || '').toLowerCase()).filter(Boolean));
  const extras: Contact[] = [];
  for (const person of people) {
    const address = person.address?.trim().toLowerCase();
    if (!address || !address.includes('@') || seen.has(address)) continue;
    seen.add(address);
    extras.push({
      address,
      displayAddress: address,
      name: person.name?.trim() || address,
      incomingCount: 1,
      outgoingCount: 0,
      lastInteractedAt: new Date().toISOString(),
      projectIds: projectId ? [projectId] : [],
      inboxIds: [],
      isSender: true,
    });
  }
  return [...extras, ...contacts];
}

/** @mention adds the person to To unless they are already a recipient or the sender. */
export function addMentionRecipient(
  to: RecipientChip[],
  cc: string,
  person: RecipientChip,
  ownEmail?: string | string[]
): { to: RecipientChip[]; cc: string } {
  const address = person.address?.trim().toLowerCase();
  if (!address || !address.includes('@')) return { to, cc };
  const own = new Set(
    (Array.isArray(ownEmail) ? ownEmail : ownEmail ? [ownEmail] : [])
      .filter(Boolean)
      .map((email) => email.trim().toLowerCase())
  );
  if (own.has(address)) return { to, cc };
  if (to.some((item) => (item?.address || '').toLowerCase() === address)) return { to, cc };
  const alreadyCc = splitRecipientAddresses(cc).some(
    (part) => (parseAddress(part).address || (part || '').toLowerCase()) === address
  );
  if (alreadyCc) return { to, cc };
  return {
    to: uniqueRecipients([...to, { name: person.name?.trim() || address, address }], ownEmail),
    cc,
  };
}

export function hasSendableContent(text: string, html: string, attachmentCount = 0): boolean {
  if (text.trim() || attachmentCount > 0) return true;
  return /<img\b/i.test(html);
}

export function insertMention(
  text: string,
  cursor: number,
  start: number,
  label: string
): { text: string; cursor: number } {
  const safeLabel = label.replace(/[\r\n]/g, ' ').trim() || 'someone';
  const insertion = `@${safeLabel} `;
  const next = text.slice(0, start) + insertion + text.slice(cursor);
  return { text: next, cursor: start + insertion.length };
}

export function uniqueRecipients(people: RecipientChip[], ownEmails?: string | string[]): RecipientChip[] {
  const ownSet = new Set<string>();
  if (Array.isArray(ownEmails)) {
    for (const e of ownEmails) {
      if (e) ownSet.add(e.trim().toLowerCase());
    }
  } else if (ownEmails) {
    ownSet.add(ownEmails.trim().toLowerCase());
  }
  const seen = new Set<string>();
  const out: RecipientChip[] = [];
  for (const person of people) {
    if (!person) continue;
    const address = person.address?.trim().toLowerCase();
    if (!address || !address.includes('@') || ownSet.has(address) || seen.has(address)) continue;
    seen.add(address);
    out.push({ name: person.name?.trim() || address, address });
  }
  // If removing ownEmails cleared every recipient, preserve the recipient so replies never remove the person
  if (out.length === 0 && people.length > 0) {
    for (const person of people) {
      if (!person) continue;
      const address = person.address?.trim().toLowerCase();
      if (!address || !address.includes('@') || seen.has(address)) continue;
      seen.add(address);
      out.push({ name: person.name?.trim() || address, address });
    }
  }
  return out;
}

/** Extracts only the single direct sender/recipient to reply to (ignoring others in multi-party threads). */
export function singleReplyRecipients(thread: Thread, ownEmail?: string | string[], targetMessage?: Message): RecipientChip[] {
  const source = resolveTargetMessage(thread, targetMessage);
  if (source) {
    if (source.isOutgoing) {
      const toPeople = (source.to || []).map((t) => ({ name: t.name || t.address, address: t.address }));
      if (toPeople.length > 0) {
        return uniqueRecipients(toPeople, ownEmail).slice(0, 1);
      }
    } else if (source.from?.address) {
      return uniqueRecipients([{ name: source.from.name || source.from.address, address: source.from.address }], ownEmail);
    }
  }
  const participants = uniqueRecipients(thread.participants || [], ownEmail);
  return participants.slice(0, 1);
}

/**
 * Returns all participants/recipients on a message/thread for Reply All,
 * excluding the user's own email.
 */
export function replyAllRecipients(thread: Thread, ownEmail?: string | string[], targetMessage?: Message): RecipientChip[] {
  const source = resolveTargetMessage(thread, targetMessage);
  const people: RecipientChip[] = [];
  if (source) {
    if (source.isOutgoing) {
      for (const person of source.to || []) {
        if (person?.address) people.push({ name: person.name || person.address, address: person.address });
      }
      for (const raw of source.cc || []) {
        const parsed = parseAddress(raw);
        if (parsed.address) people.push({ name: parsed.name || parsed.address, address: parsed.address });
      }
    } else {
      if (source.from?.address) people.push({ name: source.from.name || source.from.address, address: source.from.address });
      for (const person of source.to || []) {
        if (person?.address) people.push({ name: person.name || person.address, address: person.address });
      }
      for (const raw of source.cc || []) {
        const parsed = parseAddress(raw);
        if (parsed.address) people.push({ name: parsed.name || parsed.address, address: parsed.address });
      }
    }
  }
  // Include thread participants to ensure everyone involved in the conversation is included
  for (const person of thread.participants || []) {
    if (person?.address) people.push({ name: person.name || person.address, address: person.address });
  }
  if (!people.length) return uniqueRecipients(thread.participants || [], ownEmail);
  return uniqueRecipients(people, ownEmail);
}

/**
 * Default reply recipients:
 * When talking to multiple people in a thread, the default is Reply All (everyone on the thread).
 * If there is only one person, returns that single person.
 */
export function defaultReplyRecipients(thread: Thread, ownEmail?: string | string[], targetMessage?: Message): RecipientChip[] {
  const all = replyAllRecipients(thread, ownEmail, targetMessage);
  if (all.length > 0) {
    return all;
  }
  return uniqueRecipients(thread.participants || [], ownEmail);
}

/** Checks whether a reply to this thread/message defaults to multiple recipients */
export function hasMultipleReplyRecipients(thread: Thread, ownEmail?: string | string[], targetMessage?: Message): boolean {
  return defaultReplyRecipients(thread, ownEmail, targetMessage).length > 1;
}

export function quotedReplyMessage(thread: Thread, targetMessage?: Message) {
  return resolveTargetMessage(thread, targetMessage);
}

/** Add an address to a comma-separated field without duplicating To or Cc. */
export function appendAddress(existing: string, address: string, already: string[] = []): string {
  const normalized = parseAddress(address).address || address.trim().toLowerCase();
  if (!normalized.includes('@')) return existing;
  const taken = new Set(already.map((item) => parseAddress(item).address || item.trim().toLowerCase()));
  if (taken.has(normalized)) return existing;
  const parts = splitRecipientAddresses(existing);
  if (parts.some((part) => (parseAddress(part).address || part.trim().toLowerCase()) === normalized)) return existing;
  return parts.length ? `${parts.join(', ')}, ${address.trim()}` : address.trim();
}

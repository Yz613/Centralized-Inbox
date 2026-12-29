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

const RELAY_LOCAL_PARTS = new Set([
  'shared',
  'relay',
  'forward',
  'forwards',
  'inbound',
  'catchall',
  'routing',
]);

const AUTOMATED_LOCAL_PARTS = new Set([
  ...RELAY_LOCAL_PARTS,
  'dmarc',
  'posthog',
  'ipinfo',
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'postmaster',
  'bounce',
  'bounces',
  'notification',
  'notifications',
  'alert',
  'alerts',
  'waitlist',
]);

export function isForwardingRelayEmail(email?: string): boolean {
  const local = (email || '').trim().toLowerCase().split('@')[0] || '';
  return RELAY_LOCAL_PARTS.has(local);
}

export function isAutomatedOrRelayInbox(inbox?: Pick<InboxAccount, 'email' | 'role'> | null): boolean {
  if (!inbox) return false;
  const local = (inbox.email || '').trim().toLowerCase().split('@')[0] || '';
  if (AUTOMATED_LOCAL_PARTS.has(local)) return true;
  if ((inbox.role || '').toLowerCase() === 'notifications') return true;
  return false;
}

export function isInboxSendCapable(inbox?: InboxAccount | null, gmailSendAs?: string[]): boolean {
  if (!inbox) return false;
  if (inbox.canServerSend) return true;
  if (inbox.hasAppPassword || inbox.appPassword || inbox.zohoAppPassword) return true;
  if (inbox.channel === 'cloudflare' || inbox.receivingMode === 'routing') return true;
  if (gmailSendAs?.some((alias) => (alias || '').toLowerCase() === (inbox.email || '').toLowerCase())) return true;
  return false;
}

/** Pick the best human-usable, send-capable inbox from a pool when no direct recipient match exists. */
export function pickBestFallbackInbox(
  pool: InboxAccount[],
  gmailSendAs?: string[]
): InboxAccount | undefined {
  if (!pool || pool.length === 0) return undefined;
  let best = pool[0];
  let bestScore = -Infinity;
  for (const inbox of pool) {
    const email = (inbox?.email || '').trim().toLowerCase();
    const [local = '', domain = ''] = email.split('@');
    let score = 0;
    if (isInboxSendCapable(inbox, gmailSendAs)) score += 100;
    if (!isAutomatedOrRelayInbox(inbox)) score += 60;
    if (!isForwardingRelayEmail(email)) score += 30;
    if (domain && !PUBLIC_EMAIL_DOMAINS.has(domain)) score += 20;
    if (['general', 'support', 'client', 'sales', 'communication'].includes((inbox.role || '').toLowerCase())) {
      score += 10;
    }
    if (['yehuda', 'hello', 'support', 'contact', 'info', 'hi'].includes(local)) {
      score += 8;
    }
    if (score > bestScore) {
      bestScore = score;
      best = inbox;
    }
  }
  return best;
}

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

function buildSyntheticAliasInbox(
  email: string,
  carrier: InboxAccount | undefined,
  threadProjectId: string | undefined,
  override?: Partial<InboxAccount>
): InboxAccount {
  return {
    ...(carrier || {
      id: `sent-to-${email}`,
      name: email.split('@')[0],
      email,
      channel: 'cloudflare',
      role: 'general',
      projectId: threadProjectId || 'default',
      badgeColor: '#3B82F6',
      unreadCount: 0,
      status: 'connected' as const,
      lastSyncedAt: new Date().toISOString(),
    }),
    id: `sent-to-${email}`,
    name: email.split('@')[0],
    email,
    channel: 'cloudflare',
    role: carrier?.role || 'general',
    projectId: threadProjectId || carrier?.projectId || 'default',
    badgeColor: carrier?.badgeColor || '#3B82F6',
    unreadCount: 0,
    status: 'connected',
    appPassword: undefined,
    zohoAppPassword: undefined,
    hasAppPassword: false,
    canServerSend: carrier?.canServerSend ?? true,
    sendProvider: 'cloudflare',
    receivingMode: 'routing',
    lastSyncedAt: new Date().toISOString(),
    ...override,
  };
}

/** Resolves the default inbox account to reply from based on the email address the message was sent to, strictly respecting the thread's project unless the thread is an un-moved forwarded/backup copy explicitly addressed to another connected inbox. */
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

  // 2. Extract candidate recipient emails in priority order: To (or outgoing From) first, then Cc/Bcc
  const primaryEmails: string[] = [];
  const secondaryEmails: string[] = [];
  const pushUnique = (list: string[], raw?: string) => {
    const addr = (raw || '').trim().toLowerCase();
    if (addr && addr.includes('@') && !list.includes(addr)) list.push(addr);
  };

  if (source) {
    if (source.isOutgoing) {
      pushUnique(primaryEmails, source.from?.address);
    } else {
      if (Array.isArray(source.to)) {
        for (const t of source.to) pushUnique(primaryEmails, t?.address);
      }
      if (Array.isArray(source.cc)) {
        for (const c of source.cc) pushUnique(secondaryEmails, parseAddress(c).address);
      }
      if (Array.isArray(source.bcc)) {
        for (const b of source.bcc) pushUnique(secondaryEmails, parseAddress(b).address);
      }
    }
  }
  const allCandidates = [...primaryEmails, ...secondaryEmails.filter((e) => !primaryEmails.includes(e))];

  // Check if we already replied in this thread — strong signal of the identity used in this conversation
  const latestOutgoing = [...(thread.messages || [])].reverse().find((m) => m.isOutgoing);
  const latestOutgoingFrom = (latestOutgoing?.from?.address || '').trim().toLowerCase();

  const matchExactInPool = (
    addrs: string[],
    pool: InboxAccount[],
    opts: { skipRelays?: boolean } = {}
  ): InboxAccount | undefined => {
    const matches: InboxAccount[] = [];
    for (const email of addrs) {
      if (opts.skipRelays && isForwardingRelayEmail(email)) continue;
      const found = pool.find((i) => (i?.email || '').toLowerCase() === email);
      if (found && !matches.some((m) => m.id === found.id)) matches.push(found);
    }
    if (matches.length === 0) return undefined;
    if (matches.length === 1) return matches[0];
    // Multiple matching inboxes: prefer the one that matches our prior outgoing reply, source.inboxId, or send capability
    if (latestOutgoingFrom) {
      const prev = matches.find((m) => (m.email || '').toLowerCase() === latestOutgoingFrom);
      if (prev) return prev;
    }
    if (source?.inboxId) {
      const bySrc = matches.find((m) => m.id === source.inboxId);
      if (bySrc) return bySrc;
    }
    const sendable = matches.find((m) => isInboxSendCapable(m, gmailSendAs));
    return sendable || matches[0];
  };

  const findInPool = (pool: InboxAccount[], opts: { allowCrossProjectRescue?: boolean } = {}): InboxAccount | undefined => {
    if (pool.length === 0) return undefined;

    // A1. Direct To (or outgoing From) exact match against non-relay inboxes in pool
    const directPrimary = matchExactInPool(primaryEmails, pool, { skipRelays: true });
    if (directPrimary) return directPrimary;

    // A2. Cc/Bcc exact match against non-relay inboxes in pool
    const directSecondary = matchExactInPool(secondaryEmails, pool, { skipRelays: true });
    if (directSecondary) return directSecondary;

    // Compute whether cross-project rescue is permitted for this thread (un-moved forwarded/backup copy)
    const canRescueCrossProject = (() => {
      if (!opts.allowCrossProjectRescue) return false;
      const threadInbox = inboxes.find(
        (i) => i.id === thread.inboxId || (i?.email && thread.inboxId && i.email.toLowerCase() === thread.inboxId.toLowerCase())
      );
      const manuallyMoved = Boolean(
        thread.projectId &&
          threadInbox &&
          threadInbox.projectId &&
          threadInbox.projectId !== thread.projectId
      );
      const threadInboxEmail = (threadInbox?.email || '').toLowerCase();
      const threadInboxWasDirectlyAddressed =
        Boolean(threadInboxEmail) &&
        !isForwardingRelayEmail(threadInboxEmail) &&
        allCandidates.includes(threadInboxEmail);
      return !manuallyMoved && !threadInboxWasDirectlyAddressed;
    })();

    // A3. Cross-project rescue for forwarded/backup copies (e.g. a Refresh Queue or Self Esteem Trap email
    // synced via backup Gmail in AIZER, or a Lilmod Labs email forwarded through shared@kenegdo.app).
    // NEVER triggers when the user manually moved the thread to a new project (where threadInbox.projectId !== thread.projectId).
    if (canRescueCrossProject && allCandidates.length > 0) {
      const globalPrimary = matchExactInPool(primaryEmails, inboxes, { skipRelays: true });
      if (globalPrimary) return globalPrimary;
      const globalSecondary = matchExactInPool(secondaryEmails, inboxes, { skipRelays: true });
      if (globalSecondary) return globalSecondary;
    }

    // A4. Relay inbox exact match in pool (only if someone literally wrote directly to a relay like shared@)
    const relayDirect =
      matchExactInPool(primaryEmails, pool) || matchExactInPool(secondaryEmails, pool);
    if (relayDirect) return relayDirect;

    // B. Match candidate email sharing a custom domain of a pool inbox (never spoof public webmail domains like gmail.com)
    const matchCustomDomainInPool = (domainPool: InboxAccount[], targetProjectId?: string): InboxAccount | undefined => {
      const knownDomains = new Set(
        domainPool
          .map((i) => (i?.email ? i.email.split('@')[1]?.toLowerCase() : undefined))
          .filter((d): d is string => typeof d === 'string' && d.length > 0 && !PUBLIC_EMAIL_DOMAINS.has(d))
      );
      for (const email of allCandidates) {
        const domain = email.split('@')[1]?.toLowerCase();
        if (domain && knownDomains.has(domain)) {
          const carrier =
            domainPool.find((i) => (i?.email || '').toLowerCase().endsWith(`@${domain}`) && isInboxSendCapable(i, gmailSendAs)) ||
            domainPool.find((i) => (i?.email || '').toLowerCase().endsWith(`@${domain}`)) ||
            domainPool[0];
          return buildSyntheticAliasInbox(email, carrier, targetProjectId || carrier?.projectId || thread.projectId);
        }
      }
      return undefined;
    };

    const poolDomainAlias = matchCustomDomainInPool(pool, thread.projectId);
    if (poolDomainAlias) return poolDomainAlias;
    if (canRescueCrossProject && allCandidates.length > 0) {
      const globalDomainAlias = matchCustomDomainInPool(inboxes);
      if (globalDomainAlias) return globalDomainAlias;
    }

    // C. Match candidate email against verified Gmail Send-As aliases (preserving the alias address, not raw gmail.com)
    if (gmailSendAs && gmailSendAs.length > 0) {
      for (const email of allCandidates) {
        if (gmailSendAs.some((alias) => (alias || '').toLowerCase() === email)) {
          const exactInPool = pool.find((i) => (i?.email || '').toLowerCase() === email);
          if (exactInPool) return exactInPool;
          const gmailInbox = pool.find((i) => i.channel === 'gmail');
          if (gmailInbox) {
            if ((gmailInbox.email || '').toLowerCase() === email) return gmailInbox;
            return buildSyntheticAliasInbox(email, gmailInbox, thread.projectId, {
              channel: 'gmail',
              sendProvider: 'gmail_oauth',
              canServerSend: false,
            });
          }
        }
      }
    }

    // D. Preserve the identity WE already used to reply earlier in this thread (within pool, or rescued cross-project if un-moved)
    if (latestOutgoingFrom) {
      const prevSender = pool.find((i) => (i?.email || '').toLowerCase() === latestOutgoingFrom);
      if (prevSender && !isForwardingRelayEmail(prevSender.email)) return prevSender;
      if (canRescueCrossProject) {
        const globalPrevSender = inboxes.find((i) => (i?.email || '').toLowerCase() === latestOutgoingFrom);
        if (globalPrevSender && !isForwardingRelayEmail(globalPrevSender.email)) return globalPrevSender;
      }
    }

    // E. Match by message inboxId (e.g. BCC or mailing list delivery)
    if (source?.inboxId) {
      const match = pool.find(
        (i) => i.id === source.inboxId || (i?.email && i.email.toLowerCase() === source.inboxId.toLowerCase())
      );
      if (match && !isForwardingRelayEmail(match.email)) return match;
    }

    // F. Match by thread inboxId
    if (thread.inboxId) {
      const match = pool.find(
        (i) => i.id === thread.inboxId || (i?.email && i.email.toLowerCase() === thread.inboxId.toLowerCase())
      );
      if (match && !isForwardingRelayEmail(match.email)) return match;
    }

    // G. Check earlier incoming messages in the thread (newest to oldest)
    const incomingMessages = [...(thread.messages || [])].reverse().filter((m) => !m.isOutgoing);
    for (const msg of incomingMessages) {
      const msgAddrs = [
        ...(msg.to || []).map((t) => (t?.address || '').trim().toLowerCase()),
        ...(msg.cc || []).map((c) => parseAddress(c).address.trim().toLowerCase()),
      ].filter(Boolean);
      const found = matchExactInPool(msgAddrs, pool, { skipRelays: true });
      if (found) return found;
      if (msg.inboxId) {
        const match = pool.find(
          (i) => i.id === msg.inboxId || (i?.email && i.email.toLowerCase() === msg.inboxId.toLowerCase())
        );
        if (match && !isForwardingRelayEmail(match.email)) return match;
      }
    }

    // H. Check thread participants matching pool inbox email
    const participantAddrs = (thread.participants || [])
      .map((p) => (p?.address || '').trim().toLowerCase())
      .filter(Boolean);
    const participantMatch = matchExactInPool(participantAddrs, pool, { skipRelays: true });
    if (participantMatch) return participantMatch;

    return undefined;
  };

  // When this thread's project has its own connected inboxes, stay within this project's inboxes
  // (while rescuing un-moved forwarded/backup copies explicitly addressed to another connected inbox).
  if (ownProjectInboxes.length > 0) {
    return (
      findInPool(ownProjectInboxes, { allowCrossProjectRescue: true }) ||
      pickBestFallbackInbox(ownProjectInboxes, gmailSendAs)
    );
  }

  // Only when the thread's project has no dedicated inboxes yet, fall back across all connected inboxes.
  return findInPool(inboxes) || pickBestFallbackInbox(inboxes, gmailSendAs);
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

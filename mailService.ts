import { ImapFlow } from 'imapflow';
import type { ParsedMail, AddressObject } from 'mailparser';
import PostalMime from 'postal-mime';
import { assessSpam } from './src/utils/spam';
import { liftInlineImages } from './src/utils/composeMedia';
import { splitRecipientAddresses } from './src/utils/recipientAddresses';
import { parseAddress } from './src/utils/contacts';
import nodemailer from 'nodemailer';
import { createHash } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export interface MailServerConfig {
  email: string;
  password: string;
  imapHost: string;
  imapPort?: number;
  smtpHost: string;
  smtpPort?: number;
  secure?: boolean;
}

export interface VerifyResult {
  success: boolean;
  imap: {
    success: boolean;
    message: string;
    latencyMs?: number;
    totalMessages?: number;
    unreadMessages?: number;
    resolvedHost?: string;
  };
  smtp: {
    success: boolean;
    message: string;
    latencyMs?: number;
    resolvedHost?: string;
    resolvedPort?: number;
  };
}

export interface UnifiedMessage {
  id: string;
  threadId: string;
  inboxId: string;
  projectId: string;
  channel: string;
  inboxRole: string;
  from: {
    name: string;
    address: string;
    avatar?: string;
  };
  to: {
    name: string;
    address: string;
  }[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  timestamp: string;
  isOutgoing: boolean;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  forwardedFor?: string;
  attachments?: {
    name: string;
    size: string;
    type: string;
    contentBase64?: string;
  }[];
}

export interface UnifiedThread {
  id: string;
  projectId: string;
  inboxId: string;
  channel: string;
  inboxRole: string;
  subject: string;
  snippet: string;
  participants: {
    name: string;
    address: string;
    avatar?: string;
  }[];
  lastMessageTimestamp: string;
  messageCount: number;
  isRead: boolean;
  isStarred: boolean;
  isArchived: boolean;
  tags: string[];
  spamStatus?: 'suspected' | 'not_spam';
  spamReason?: string;
  clefDecision?: any;
  messages: UnifiedMessage[];
}

function normalizeSubject(subject: string): string {
  if (!subject) return 'No Subject';
  return subject
    .replace(/^((re|fwd|fw|aw|antw|wg)\s*:\s*)+/i, '')
    .trim();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseAddresses(addrObj?: AddressObject | AddressObject[]): { name: string; address: string }[] {
  if (!addrObj) return [];
  const list = Array.isArray(addrObj) ? addrObj : [addrObj];
  const results: { name: string; address: string }[] = [];
  for (const item of list) {
    if (item?.value) {
      for (const val of item.value) {
        if (val.address) {
          results.push({
            name: val.name || val.address.split('@')[0] || 'Unknown',
            address: val.address.toLowerCase(),
          });
        }
      }
    }
  }
  return results;
}

export function isZohoHost(host?: string): boolean {
  return Boolean(host && /(?:^|\.)zoho\.(?:com|eu|in|com\.au|com\.cn|jp)$/i.test(host.trim()));
}

export function alternateZohoSmtpHost(host: string): string | null {
  const trimmed = host.trim();
  if (!isZohoHost(trimmed)) return null;
  if (/^smtppro\./i.test(trimmed)) return trimmed.replace(/^smtppro\./i, 'smtp.');
  if (/^smtp\./i.test(trimmed)) return trimmed.replace(/^smtp\./i, 'smtppro.');
  return null;
}

export function alternateZohoImapHost(host: string): string | null {
  const trimmed = host.trim();
  if (!isZohoHost(trimmed)) return null;
  if (/^imappro\./i.test(trimmed)) return trimmed.replace(/^imappro\./i, 'imap.');
  if (/^imap\./i.test(trimmed)) return trimmed.replace(/^imap\./i, 'imappro.');
  return null;
}

export function isZohoHostMismatchError(err: unknown): boolean {
  const text = String((err as any)?.responseText || (err as any)?.response || (err as any)?.message || err || '');
  return /554\s+5\.7\.8|access restricted|server details you are using seems incorrect|zoho-mail-server-details/i.test(text);
}

/**
 * Verifies both IMAP and SMTP connections in parallel.
 */
export async function verifyMailConnection(
  config: MailServerConfig,
  options: { skipImap?: boolean } = {}
): Promise<VerifyResult> {
  const imapPort = config.imapPort || 993;
  const smtpPort = config.smtpPort || 465;

  let imapResult: VerifyResult['imap'] = {
    success: false,
    message: '',
    latencyMs: 0,
    totalMessages: 0,
    unreadMessages: 0,
  };

  let smtpResult: VerifyResult['smtp'] = {
    success: false,
    message: '',
    latencyMs: 0,
  };

  const tryImapHost = async (host: string) => {
    const client = new ImapFlow({
      host,
      port: imapPort,
      secure: imapPort === 993,
      auth: {
        user: config.email,
        pass: config.password,
      },
      logger: false,
      emitLogs: false,
      connectionTimeout: 8000,
      tls: {
        servername: host,
      },
    });
    try {
      await client.connect();
      let totalMessages = 0;
      let unreadMessages = 0;
      try {
        const status = await client.status('INBOX', { messages: true, unseen: true });
        totalMessages = status.messages || 0;
        unreadMessages = status.unseen || 0;
      } catch {
        try {
          const mb = await client.mailboxOpen('INBOX', { readOnly: true });
          totalMessages = mb.exists || 0;
        } catch {
          // Authentication succeeded even if mailbox count query was restricted
        }
      }
      await client.logout();
      return { totalMessages, unreadMessages, host };
    } catch (err) {
      try { await client.logout(); } catch { /* ignore */ }
      throw err;
    }
  };

  // Test IMAP (with automatic Zoho imap <-> imappro fallback on server-details mismatch)
  const imapStart = Date.now();
  const imapPromise = options.skipImap
    ? Promise.resolve().then(() => {
        imapResult = {
          success: true,
          message: 'Inbound routed live via Cloudflare Email Routing.',
          latencyMs: 0,
        };
      })
    : (async () => {
    try {
      const ok = await tryImapHost(config.imapHost);
      imapResult = {
        success: true,
        message: `IMAP authenticated on ${ok.host}:${imapPort} (${ok.totalMessages} messages).`,
        latencyMs: Date.now() - imapStart,
        totalMessages: ok.totalMessages,
        unreadMessages: ok.unreadMessages,
        resolvedHost: ok.host,
      };
    } catch (firstErr: any) {
      const altImap = alternateZohoImapHost(config.imapHost);
      if (altImap && isZohoHostMismatchError(firstErr)) {
        try {
          const ok = await tryImapHost(altImap);
          imapResult = {
            success: true,
            message: `IMAP authenticated on ${ok.host}:${imapPort} (${ok.totalMessages} messages).`,
            latencyMs: Date.now() - imapStart,
            totalMessages: ok.totalMessages,
            unreadMessages: ok.unreadMessages,
            resolvedHost: ok.host,
          };
          return;
        } catch (altErr: any) {
          firstErr = altErr;
        }
      }

      const serverResponse = firstErr?.responseText || firstErr?.response || '';
      let helpfulMsg = serverResponse || firstErr?.message || 'IMAP Authentication failed.';
      const isZoho = config.imapHost.toLowerCase().includes('zoho') || config.email.toLowerCase().includes('zoho');

      if (serverResponse.includes('enable IMAP') || serverResponse.includes('administrator')) {
        helpfulMsg = `Zoho IMAP is disabled for this account: "${serverResponse}". Fix: In Zoho Mail (mail.zoho.com) > Settings ⚙️ > Mail Accounts > POP/IMAP, check IMAP Access ON. If your email is under an organization domain, your administrator must enable IMAP under mailadmin.zoho.com > Users > Mail Settings > IMAP Access.`;
      } else if (firstErr?.message?.includes('Command failed') || firstErr?.command === 'AUTHENTICATE' || firstErr?.command === 'LOGIN') {
        if (isZoho) {
          helpfulMsg = `Zoho IMAP login was rejected ('Command failed'). In Zoho, IMAP is OFF by default. Fix: Log into mail.zoho.com > Settings ⚙️ > Mail Accounts > Email Forwarding and POP/IMAP > Check "IMAP Access" to ENABLED (or enable in mailadmin.zoho.com).`;
        } else {
          helpfulMsg = `IMAP login rejected (${firstErr?.command || 'LOGIN'}). Ensure IMAP access is enabled in your email provider settings.`;
        }
      }

      imapResult = {
        success: false,
        message: helpfulMsg,
        latencyMs: Date.now() - imapStart,
        totalMessages: 0,
        unreadMessages: 0,
      };
    }
  })();

  // Test SMTP (with automatic Zoho smtp <-> smtppro fallback)
  const smtpStart = Date.now();
  const smtpPromise = (async () => {
    const candidates: { host: string; port: number }[] = [{ host: config.smtpHost, port: smtpPort }];
    const altSmtp = alternateZohoSmtpHost(config.smtpHost);
    if (altSmtp) candidates.push({ host: altSmtp, port: smtpPort });
    if (smtpPort === 465) candidates.push({ host: config.smtpHost, port: 587 });

    let lastErr: any = null;
    for (let idx = 0; idx < candidates.length; idx++) {
      const candidate = candidates[idx];
      const transporter = createSmtpTransport(
        { ...config, smtpHost: candidate.host, smtpPort: candidate.port },
        { connectionTimeout: 8000 }
      );
      try {
        await transporter.verify();
        smtpResult = {
          success: true,
          message: `SMTP verified on ${candidate.host}:${candidate.port}. Outbound ready.`,
          latencyMs: Date.now() - smtpStart,
          resolvedHost: candidate.host,
          resolvedPort: candidate.port,
        };
        return;
      } catch (err: any) {
        lastErr = err;
        // Only try alternate host/port for Zoho host-mismatch or connection/socket errors
        const retryable =
          isZohoHostMismatchError(err) ||
          /ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|proxy request failed|socket|TLS/i.test(String(err?.message || ''));
        if (!retryable) break;
      }
    }

    smtpResult = {
      success: false,
      message: lastErr?.message || 'SMTP Authentication failed. Check your email & App Password.',
      latencyMs: Date.now() - smtpStart,
    };
  })();

  await Promise.all([imapPromise, smtpPromise]);

  return {
    success: imapResult.success && smtpResult.success,
    imap: imapResult,
    smtp: smtpResult,
  };
}

export interface ImapCursor {
  folderIndex?: number;
  folders?: Record<string, { uidValidity: string; uid: number; beforeUid?: number; pending?: boolean }>;
}

/** Comma-separated warm-up markers. The phrase itself stays in the WARMUP_FILTER_TAGS secret. */
export function parseSkipTags(raw?: string): string[] {
  return (raw || '').split(',').map(tag => tag.trim()).filter(Boolean);
}

function messageText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Case-insensitive match against the subject and both the plain and HTML bodies. */
function messageHasSkipTag(mail: { subject?: string | null; text?: string | null; html?: unknown }, tags: string[]): boolean {
  if (!tags.length) return false;
  const html = messageText(mail.html);
  const haystack = `${messageText(mail.subject)}\n${messageText(mail.text)}\n${html}\n${html.replace(/<[^>]+>/g, ' ')}`.toLowerCase();
  return tags.some(tag => haystack.includes(tag));
}

export async function fetchImapPage(params: {
  config: MailServerConfig;
  limit?: number;
  projectId?: string;
  inboxId?: string;
  role?: string;
  channel?: string;
  cursor?: ImapCursor;
  /** Case-insensitive markers. Matching messages are omitted, but their UIDs still advance the cursor. */
  skipTags?: string[];
}, makeClient = (options: any) => new ImapFlow(options)) {
  const imapPort = params.config.imapPort || 993;
  const limit = Math.min(Math.max(params.limit || 25, 1), 100);
  const projectId = params.projectId || 'proj-apex';
  const inboxId = params.inboxId || params.config.email.toLowerCase();
  const role = params.role || 'general';
  const channel = params.channel || 'zoho';
  const cursor: ImapCursor = structuredClone(params.cursor || {});
  cursor.folders ||= {};
  const client = makeClient({
    host: params.config.imapHost, port: imapPort, secure: imapPort === 993,
    auth: { user: params.config.email, pass: params.config.password },
    disableCompression: true, disableAutoIdle: true,
    logger: false, emitLogs: false, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
    tls: { servername: params.config.imapHost },
  });
  const parsedItems: { uid: number; folder: string; specialUse?: string; validity: string; flags: Set<string>; internalDate: Date; mail: ParsedMail; forwardedFor?: string; spam: ReturnType<typeof assessSpam> }[] = [];
  let pending = false;
  let folder = '';
  let stage = 'Connect';
  let socketError: Error | undefined;
  client.on?.('error', error => { socketError = error; });
  try {
    await client.connect();
    stage = 'List folders';
    const folders = (await client.list()).filter(f => !f.flags.has('\\Noselect')).sort((a,b) => (a.path === 'INBOX' ? -1 : b.path === 'INBOX' ? 1 : a.path.localeCompare(b.path)));
    if (!folders.length) throw new Error('No readable mail folders were returned by the provider.');
    const index = (cursor.folderIndex || 0) % folders.length;
    folder = folders[index].path;
    stage = `Open ${folder}`;
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const mailbox = client.mailbox;
      if (!mailbox) throw new Error(`Could not open ${folder}`);
      const validity = String(mailbox.uidValidity);
      const saved = cursor.folders[folder];
      const valid = saved?.uidValidity === validity ? saved : undefined;
      const previousUid = valid?.uid || 0;
      const upperUid = Number(mailbox.uidNext) - 1;
      const newMail = !!valid && upperUid > previousUid;
      const beforeUid = valid?.beforeUid ?? (valid ? 0 : upperUid);
      const lower = newMail ? previousUid + 1 : 1;
      const upper = newMail ? upperUid : beforeUid;
      let lastUid = valid?.uid || upperUid;
      let nextBefore = beforeUid;
      if (upper >= lower && mailbox.exists > 0) {
        stage = `Search ${folder}`;
        const found = await client.search({ uid: `${lower}:${upper}` }, { uid: true });
        const uids = (found || []).filter(uid => uid >= lower && uid <= upper).sort((a,b) => newMail ? a-b : b-a);
        const page = uids.slice(0, limit);
        if (page.length) {
          stage = `Download ${folder}`;
          // source uses BODY.PEEK and the mailbox was examined read-only, so this download does not set \Seen or otherwise write.
          for await (const message of client.fetch(page.join(','), { uid: true, flags: true, internalDate: true, source: true }, { uid: true })) {
            if (!message.source) throw new Error(`Missing source for ${folder} message ${message.uid}`);
            const parsed = await PostalMime.parse(message.source);
            const addressObject = (addresses: any[]) => ({ value:addresses });
            const mail = {
              from: addressObject(parsed.from ? [parsed.from] : []), to:addressObject(parsed.to || []),
              cc:addressObject(parsed.cc || []),bcc:addressObject(parsed.bcc || []),
              subject:parsed.subject,text:parsed.text,html:parsed.html,
              date:parsed.date && Number.isFinite(Date.parse(parsed.date)) ? new Date(parsed.date) : undefined,
              messageId:parsed.messageId,inReplyTo:parsed.inReplyTo,
              references:typeof parsed.references === 'string' ? parsed.references.match(/<[^>]+>/g) || [] : [],
              attachments:(parsed.attachments || []).map(att => {
                const content = typeof att.content === 'string' ? Buffer.from(att.content,'base64') : Buffer.from(new Uint8Array(att.content as ArrayBuffer));
                return { filename:att.filename,contentType:att.mimeType,content,size:content.byteLength };
              }),
            } as unknown as ParsedMail;
            const parsedInternalDate = message.internalDate ? new Date(message.internalDate) : new Date();
            const safeInternalDate = Number.isFinite(parsedInternalDate.getTime()) ? parsedInternalDate : new Date();
            const forwardedHeader = (parsed.headers || []).find(
              (h: any) => String(h?.key || '').toLowerCase() === 'x-projectinbox-recipient'
            );
            const forwardedFor = forwardedHeader?.value
              ? String(forwardedHeader.value).trim().toLowerCase()
              : undefined;
            parsedItems.push({ uid: message.uid, folder, specialUse: folders[index].specialUse, validity, flags: message.flags || new Set(),
              internalDate: safeInternalDate, mail, forwardedFor,
              spam: assessSpam({ folder, specialUse:folders[index].specialUse,headers:parsed.headers,subject:parsed.subject }) });
          }
          if (parsedItems.length !== page.length) throw new Error(`Incomplete download from ${folder}; the page will be retried.`);
          if (newMail) lastUid = page[page.length - 1];
          else nextBefore = uids.length > page.length ? page[page.length - 1] - 1 : 0;
        } else {
          if (newMail) lastUid = upperUid;
          else nextBefore = 0;
        }
      } else if (!mailbox.exists) { lastUid = upperUid; nextBefore = 0; }
      cursor.folders[folder] = { uidValidity:validity,uid:lastUid,beforeUid:nextBefore,pending:nextBefore > 0 || lastUid < upperUid };
      // Rotate so history recovery cannot starve incoming mail in another folder.
      cursor.folderIndex = (index + 1) % folders.length;
      pending = folders.some(f => !cursor.folders![f.path] || cursor.folders![f.path].pending);
    } finally { lock.release(); }
  } catch (error: any) {
    throw new Error(`${stage}: ${error?.responseText || socketError?.message || error?.message || 'Connection failed'}`);
  } finally {
    try { await client.logout(); } catch { client.close(); }
  }
  const folderKind = (folderName: string, specialUse?: string): 'trash' | 'sent' | 'drafts' | 'archive' | 'spam' | 'inbox' => {
    const su = (specialUse || '').toLowerCase();
    if (su === '\\trash' || /(?:^|[/\\])(trash|deleted(?:\s+items|\s+messages)?|bin)$/i.test(folderName)) return 'trash';
    if (su === '\\sent' || /(?:^|[/\\])(sent(?:\s+mail|\s+items|\s+messages)?)$/i.test(folderName)) return 'sent';
    if (su === '\\drafts' || /(?:^|[/\\])drafts?$/i.test(folderName)) return 'drafts';
    if (su === '\\junk' || /(?:^|[/\\])(spam|junk|junk e-?mail)$/i.test(folderName)) return 'spam';
    if (su === '\\archive' || /(?:^|[/\\])(archive|all mail)$/i.test(folderName)) return 'archive';
    return 'inbox';
  };

  // Convert each into a UnifiedMessage
  const unifiedMessages: (UnifiedMessage & {
    normSubject: string;
    rawMessageId?: string;
    isRead: boolean;
    isStarred: boolean;
    folderRole: ReturnType<typeof folderKind>;
    spam: ReturnType<typeof assessSpam>;
  })[] = [];

  const skipTags = (params.skipTags || []).map(tag => tag.trim().toLowerCase()).filter(Boolean);
  let skipped = 0;
  for (const item of parsedItems) {
    const { uid, flags, internalDate, mail } = item;
    // The cursor above already covers every UID in this page. Drop warm-up here so it is not stored or notified.
    if (messageHasSkipTag(mail, skipTags)) { skipped++; continue; }
    const isRead = flags.has('\\Seen');
    const isStarred = flags.has('\\Flagged');

    const fromAddrs = parseAddresses(mail.from);
    const primaryFrom = fromAddrs[0] || {
      name: params.config.email.split('@')[0],
      address: params.config.email,
    };

    const toAddrs = parseAddresses(mail.to);
    const ccAddrs = parseAddresses(mail.cc).map((a) => a.address);
    const bccAddrs = parseAddresses(mail.bcc).map((a) => a.address);

    const isOutgoing = primaryFrom.address.toLowerCase() === params.config.email.toLowerCase();

    // Attachments
    const attachments = (mail.attachments || []).map((att) => ({
      name: att.filename || 'attachment',
      size: formatBytes(att.size || 0),
      type: att.contentType || 'application/octet-stream',
      contentBase64: att.content.toString('base64'),
    }));

    const subject = mail.subject || '(No Subject)';
    const normSubject = normalizeSubject(subject);

    const bodyText = (mail.text || '')
      .replace(/\r\n/g, '\n')
      .trim() || (mail.html ? mail.html.replace(/<[^>]*>?/gm, ' ').replace(/\s+/g, ' ').trim() : '');

    const bodyHtml = mail.html || undefined;

    const references = Array.isArray(mail.references)
      ? mail.references
      : mail.references
      ? [mail.references]
      : [];

    unifiedMessages.push({
      id: `imap-msg-${createHash('sha256').update(`${inboxId}:${mail.messageId || `${item.folder}:${item.validity}:${uid}`}`).digest('hex')}`,
      threadId: '', // assigned below
      inboxId,
      projectId,
      channel,
      inboxRole: role,
      from: {
        name: primaryFrom.name,
        address: primaryFrom.address,
        avatar: primaryFrom.name.slice(0, 2).toUpperCase(),
      },
      to: toAddrs.length > 0 ? toAddrs : [{ name: 'Me', address: params.config.email }],
      cc: ccAddrs.length > 0 ? ccAddrs : undefined,
      bcc: bccAddrs.length > 0 ? bccAddrs : undefined,
      subject,
      normSubject,
      bodyText,
      bodyHtml,
      timestamp: (mail.date || internalDate).toISOString(),
      isOutgoing,
      messageId: mail.messageId,
      rawMessageId: mail.messageId,
      forwardedFor: item.forwardedFor,
      spam: item.spam,
      folderRole: folderKind(item.folder, item.specialUse),
      inReplyTo: mail.inReplyTo,
      references,
      attachments: attachments.length > 0 ? attachments : undefined,
      isRead,
      isStarred,
    });
  }

  // Thread grouping:
  // Group by references/inReplyTo chain, or fallback to normalized subject
  const threadMap = new Map<string, typeof unifiedMessages>();

  for (const msg of unifiedMessages) {
    let threadKey: string | null = null;

    if (msg.inReplyTo) {
      for (const [key, tMsgs] of threadMap.entries()) {
        if (tMsgs.some((m) => m.rawMessageId === msg.inReplyTo || (m.references && m.references.includes(msg.inReplyTo!)))) {
          threadKey = key;
          break;
        }
      }
    }

    if (!threadKey) {
      const root = msg.references?.[0] || msg.inReplyTo || msg.messageId || msg.id;
      threadKey = `imap-thread-${createHash('sha256').update(`${inboxId}:${root}`).digest('hex')}`;
    }

    const list = threadMap.get(threadKey) || [];
    list.push(msg);
    threadMap.set(threadKey, list);
  }

  const threads: UnifiedThread[] = [];

  threadMap.forEach((msgs, threadId) => {
    // Sort chronological inside thread
    msgs.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    msgs.forEach((m) => {
      m.threadId = threadId;
    });

    const latestMsg = msgs[msgs.length - 1];
    const isAnyUnread = msgs.some((m) => !m.isRead);
    const isAnyStarred = msgs.some((m) => m.isStarred);

    const participantsMap = new Map<string, { name: string; address: string; avatar?: string }>();
    msgs.forEach((m) => {
      if (m.from?.address) {
        participantsMap.set(m.from.address.toLowerCase(), m.from);
      }
      m.to.forEach((t) => {
        if (t.address && !participantsMap.has(t.address.toLowerCase())) {
          participantsMap.set(t.address.toLowerCase(), {
            name: t.name,
            address: t.address,
            avatar: t.name.slice(0, 2).toUpperCase(),
          });
        }
      });
    });

    const participants = Array.from(participantsMap.values());
    const roles = new Set(msgs.map((m) => m.folderRole));
    const folderTags: string[] = [];
    if (roles.has('trash')) folderTags.push('TRASH');
    if (roles.has('sent')) folderTags.push('SENT');
    if (roles.has('drafts')) folderTags.push('DRAFT');
    if (roles.has('spam')) folderTags.push('SPAM');
    const isArchivedFolder = roles.size === 1 && roles.has('archive');

    threads.push({
      id: threadId,
      projectId,
      inboxId,
      channel,
      inboxRole: role,
      subject: latestMsg.subject,
      snippet: latestMsg.bodyText.slice(0, 100).replace(/\n/g, ' ') || '(No content)',
      participants,
      lastMessageTimestamp: latestMsg.timestamp,
      messageCount: msgs.length,
      isRead: !isAnyUnread,
      isStarred: isAnyStarred,
      isArchived: isArchivedFolder,
      tags: Array.from(new Set([channel.toUpperCase(), 'LIVE_IMAP', ...folderTags])),
      ...msgs.find(m => m.spam.spamStatus)?.spam,
      messages: msgs.map(({ normSubject, rawMessageId, isRead, isStarred, folderRole, spam, ...rest }) => rest),
    });
  });

  threads.sort(
    (a, b) => new Date(b.lastMessageTimestamp).getTime() - new Date(a.lastMessageTimestamp).getTime()
  );

  return { threads, cursor, pending, folder, fetched: parsedItems.length, skipped };
}

// Local server compatibility: callers can resume with fetchImapPage for bounded backfills.
export async function fetchImapThreads(params: Parameters<typeof fetchImapPage>[0]): Promise<UnifiedThread[]> {
  return (await fetchImapPage(params)).threads;
}

/** Addresses for To/Cc/Bcc. Splits pasted lists and keeps the email inside "Name <email>". */
export function normalizeRecipientList(value: unknown): string[] {
  if (value == null || value === '') return [];
  const list = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    let raw = '';
    if (typeof item === 'string') raw = item;
    else if (item && typeof item === 'object' && 'address' in item) raw = String((item as { address?: unknown }).address || '');
    for (const part of splitRecipientAddresses(raw)) {
      const address = (parseAddress(part).address || part).trim();
      const key = address.toLowerCase();
      if (!key.includes('@') || seen.has(key)) continue;
      seen.add(key);
      out.push(address);
    }
  }
  return out;
}

export type SmtpSendParams = {
  config: MailServerConfig;
  senderName?: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  text: string;
  html?: string;
  inReplyTo?: string;
  references?: string[] | string;
  attachments?: {
    name: string;
    size?: string;
    type?: string;
    content?: any;
    contentBase64?: string;
    path?: string;
    contentId?: string;
    inline?: boolean;
  }[];
};

/**
 * Nodemailer payload for Zoho SMTP (and any other SMTP mailbox).
 * Reply sends and new sends use the same `cc` / `bcc` options. Those become
 * the message Cc and Bcc headers. Zoho's REST API names (ccAddress, bccAddress)
 * are not part of this payload.
 * A reply only adds In-Reply-To and References.
 */
export function buildSmtpMailOptions(params: SmtpSendParams): Record<string, unknown> {
  const cc = normalizeRecipientList(params.cc);
  const bcc = normalizeRecipientList(params.bcc);
  const prepared = liftInlineImages(params.html, (params.attachments || []).map((att) => ({
    name: att.name,
    size: att.size || '',
    type: att.type || 'application/octet-stream',
    contentBase64: att.contentBase64 || (typeof att.content === 'string' ? att.content : undefined),
    contentId: att.contentId,
    inline: att.inline,
  })));
  const cleanSenderName = (params.senderName || '').replace(/[\r\n]+/g, ' ').trim();
  const fromField =
    cleanSenderName && cleanSenderName.toLowerCase() !== params.config.email.trim().toLowerCase()
      ? { name: cleanSenderName, address: params.config.email }
      : params.config.email;
  const mailOptions: Record<string, unknown> = {
    from: fromField,
    to: normalizeRecipientList(params.to).length ? normalizeRecipientList(params.to) : params.to,
    subject: params.subject,
    text: params.text,
  };

  if (prepared.html) mailOptions.html = prepared.html;
  if (params.inReplyTo) mailOptions.inReplyTo = params.inReplyTo;
  if (params.references) mailOptions.references = params.references;
  if (cc.length) mailOptions.cc = cc;
  if (bcc.length) mailOptions.bcc = bcc;

  const smtpAttachments = [
    ...prepared.files.map((att) => {
      if (!att.contentBase64) return null;
      return {
        filename: att.name,
        content: Buffer.from(att.contentBase64, 'base64'),
        contentType: att.type || 'application/octet-stream',
        ...(att.contentId ? { cid: att.contentId, contentDisposition: 'inline' as const } : {}),
      };
    }),
    ...(params.attachments || []).map((att) => {
      if (att.contentBase64 || typeof att.content === 'string' || !att.content) return null;
      return {
        filename: att.name,
        content: att.content,
        contentType: att.type || 'application/octet-stream',
      };
    }),
  ].filter(Boolean);
  if (smtpAttachments.length > 0) mailOptions.attachments = smtpAttachments;

  return mailOptions;
}

type SmtpSocketCallback = (
  err: Error | null,
  socketOptions: false | { connection: net.Socket; secured?: boolean },
) => void;

/**
 * Nodemailer resolves the SMTP hostname and then opens TLS against the bare IP.
 * On Cloudflare Workers that implicit-TLS IP connect is rejected with
 * "proxy request failed, cannot connect to the specified address".
 * Open the socket by hostname instead, and keep certificate checks on that name.
 */
export function openSmtpSocketByHostname(
  host: string,
  port: number,
  secure: boolean,
  callback: SmtpSocketCallback,
): void {
  const socket = secure
    ? tls.connect({
        host,
        port,
        servername: host,
        rejectUnauthorized: true,
      })
    : net.connect({ host, port });

  let settled = false;
  const succeed = () => {
    if (settled) return;
    settled = true;
    socket.removeListener('error', fail);
    callback(null, secure ? { connection: socket, secured: true } : { connection: socket });
  };
  const fail = (error: Error) => {
    if (settled) return;
    settled = true;
    socket.removeListener(secure ? 'secureConnect' : 'connect', succeed);
    callback(error, false);
  };

  socket.once(secure ? 'secureConnect' : 'connect', succeed);
  socket.once('error', fail);
}

export function createSmtpTransport(
  config: MailServerConfig,
  extra: { connectionTimeout?: number } = {},
) {
  const smtpPort = config.smtpPort || 465;
  const host = config.smtpHost;
  const secure = smtpPort === 465;

  return nodemailer.createTransport({
    host,
    port: smtpPort,
    secure,
    auth: {
      user: config.email,
      pass: config.password,
    },
    tls: {
      servername: host,
      rejectUnauthorized: true,
    },
    ...(extra.connectionTimeout ? { connectionTimeout: extra.connectionTimeout } : {}),
    getSocket: (_options, callback) => {
      openSmtpSocketByHostname(host, smtpPort, secure, callback);
    },
  });
}

/**
 * Sends an email via SMTP using Nodemailer, with automatic Zoho host fallback (smtppro <-> smtp)
 * and STARTTLS port 587 fallback when implicit TLS 465 hits a transport/socket error.
 */
export async function sendSmtpEmail(params: SmtpSendParams): Promise<{ success: boolean; messageId: string; envelope: any; resolvedHost?: string; resolvedPort?: number }> {
  const initialPort = params.config.smtpPort || 465;
  const candidates: { host: string; port: number }[] = [{ host: params.config.smtpHost, port: initialPort }];
  const altHost = alternateZohoSmtpHost(params.config.smtpHost);
  if (altHost) candidates.push({ host: altHost, port: initialPort });
  if (initialPort === 465) candidates.push({ host: params.config.smtpHost, port: 587 });
  if (altHost && initialPort === 465) candidates.push({ host: altHost, port: 587 });

  const mailOptions = buildSmtpMailOptions(params);
  let lastError: any = null;

  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx];
    const transporter = createSmtpTransport({
      ...params.config,
      smtpHost: candidate.host,
      smtpPort: candidate.port,
    });
    try {
      const info = await transporter.sendMail(mailOptions);
      return {
        success: true,
        messageId: info.messageId,
        envelope: info.envelope,
        resolvedHost: candidate.host,
        resolvedPort: candidate.port,
      };
    } catch (err: any) {
      lastError = err;
      const retryable =
        isZohoHostMismatchError(err) ||
        /ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|proxy request failed|socket|TLS/i.test(String(err?.message || ''));
      if (!retryable) break;
    }
  }

  throw lastError;
}

import { Thread, Message, ChannelType, InboxRole } from '../types';
import { assessSpam } from '../utils/spam';
import { extractGmailAttachments, type GmailAttachmentPart } from '../utils/attachments';
import { liftInlineImages, type ComposeAttachment } from '../utils/composeMedia';
import { splitRecipientAddresses } from '../utils/recipientAddresses';

const getAccessToken = async () => (await import('./googleAuth')).getAccessToken();

interface GmailHeader {
  name: string;
  value: string;
}

type GmailPart = GmailAttachmentPart;

interface GmailMessageDetail {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate: string;
  payload?: {
    headers: GmailHeader[];
    mimeType: string;
    filename?: string;
    body?: {
      data?: string;
      size?: number;
      attachmentId?: string;
    };
    parts?: GmailPart[];
  };
}

function decodeBase64Url(input: string): string {
  try {
    const cleaned = input.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
    const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
    const binary = atob(cleaned + pad);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch (e) {
    console.warn('Failed to decode base64url payload', e);
    return '';
  }
}

function extractBody(payload?: GmailMessageDetail['payload']): { text: string; html?: string } {
  if (!payload) return { text: '' };

  let text = '';
  let html = '';

  const walk = (part: GmailPart) => {
    if (part.filename) return;
    if (part.mimeType === 'text/plain' && part.body?.data && !text) {
      text = decodeBase64Url(part.body.data);
    } else if (part.mimeType === 'text/html' && part.body?.data && !html) {
      html = decodeBase64Url(part.body.data);
    }
    if (part.parts) {
      part.parts.forEach(walk);
    }
  };

  if (payload.body?.data) {
    if (payload.mimeType === 'text/html') {
      html = decodeBase64Url(payload.body.data);
    } else {
      text = decodeBase64Url(payload.body.data);
    }
  }

  if (payload.parts) {
    payload.parts.forEach(walk);
  }

  const fallbackText = html
    ? html
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]*>?/gm, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
  return { text: text || fallbackText, html: html || undefined };
}

function parseHeader(headers: GmailHeader[], name: string): string {
  const found = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return found ? found.value : '';
}

function parseEmailAddress(raw: string): { name: string; address: string } {
  if (!raw) return { name: 'Unknown', address: '' };
  const match = raw.match(/^(.*?)\s*<(.+?)>$/);
  if (match) {
    return {
      name: match[1].replace(/^"|"$/g, '').trim() || match[2],
      address: match[2].trim(),
    };
  }
  return { name: raw.split('@')[0] || raw, address: raw.trim() };
}

function parseEmailAddressList(raw: string): { name: string; address: string }[] {
  if (!raw || !raw.trim()) return [];
  return splitRecipientAddresses(raw)
    .map((segment) => parseEmailAddress(segment))
    .filter((entry) => Boolean(entry.address));
}

export interface GmailFetchParams {
  projectId: string;
  inboxId: string;
  userEmail: string;
  inboxRole?: InboxRole;
  maxCount?: number;
  onPage?: (threads: Thread[]) => Promise<void>;
}

export async function fetchLiveGmailThreads(params: GmailFetchParams): Promise<Thread[]> {
  const token = await getAccessToken();
  if (!token) throw new Error('Reconnect your Google account to sync email.');
  return readGmailThreads(params, token);
}

export async function readGmailThreads(params: GmailFetchParams, token: string): Promise<Thread[]> {
  const request = async (path: string) => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if ((response.status === 429 || response.status >= 500) && attempt < 3) {
        await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
        continue;
      }
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(response.status === 401 ? `Reconnect ${params.userEmail}: Google access expired.` : error?.error?.message || `Gmail returned HTTP ${response.status}`);
      }
      return response.json();
    }
  };
  const profile = await request('profile');
  if (profile.emailAddress?.toLowerCase() !== params.userEmail.toLowerCase()) {
    throw new Error(`Sign in to ${params.userEmail} to sync this account.`);
  }
  const syncKey = `gmail-sync-${params.inboxId}`;
  const historyKey = `gmail-history-${params.inboxId}`;
  const startedAt = Date.now();
  const previous = Number(localStorage.getItem(syncKey) || 0);
  const storedHistoryId = localStorage.getItem(historyKey) || '';
  const allThreads: Thread[] = [];

  // Fast incremental sync via Gmail users.history.list when a historyId cursor exists
  let incrementalThreadIds: string[] | null = null;
  if (storedHistoryId && previous) {
    try {
      const changedIds = new Set<string>();
      let histPageToken = '';
      do {
        const hq = new URLSearchParams({
          startHistoryId: storedHistoryId,
          historyTypes: 'messageAdded',
          maxResults: '100',
        });
        if (histPageToken) hq.set('pageToken', histPageToken);
        const hRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/history?${hq}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (hRes.status === 404) {
          // History cursor expired; fall back to date-windowed threads.list
          incrementalThreadIds = null;
          break;
        }
        if (!hRes.ok) {
          incrementalThreadIds = null;
          break;
        }
        const hData = await hRes.json();
        for (const record of hData.history || []) {
          for (const added of record.messagesAdded || []) {
            if (added?.message?.threadId) changedIds.add(String(added.message.threadId));
          }
        }
        histPageToken = hData.nextPageToken || '';
        incrementalThreadIds = Array.from(changedIds);
      } while (histPageToken);
    } catch {
      incrementalThreadIds = null;
    }
  }

  let pageToken = '';
  let incrementalCursor = 0;
  do {
    let items: { id: string }[] = [];
    if (incrementalThreadIds !== null) {
      items = incrementalThreadIds.slice(incrementalCursor, incrementalCursor + 25).map((id) => ({ id }));
      incrementalCursor += 25;
      pageToken = incrementalCursor < incrementalThreadIds.length ? String(incrementalCursor) : '';
      if (items.length === 0) break;
    } else {
      const query = new URLSearchParams({ maxResults: '25', includeSpamTrash: 'true' });
      if (pageToken) query.set('pageToken', pageToken);
      if (previous) query.set('q', `after:${Math.floor(previous / 1000) - 86400}`);
      const page = await request(`threads?${query}`);
      items = page.threads || [];
      pageToken = page.nextPageToken || '';
    }
    const threadMap = new Map<string, GmailMessageDetail[]>();
    for (let start = 0; start < items.length; start += 4) {
      const details = await Promise.all(items.slice(start, start + 4).map((item: any) => request(`threads/${item.id}?format=full`)));
      for (const detail of details) {
        if (detail.messages?.length) threadMap.set(detail.id, detail.messages);
      }
    }
  const convertedThreads: Thread[] = [];

  threadMap.forEach((msgs, gThreadId) => {
    // Sort chronological inside thread
    msgs.sort((a, b) => Number(a.internalDate) - Number(b.internalDate));

    const latestMsg = msgs[msgs.length - 1];
    const headers = latestMsg.payload?.headers || [];
    const subject = parseHeader(headers, 'Subject') || '(No Subject)';

    const isUnread = msgs.some((m) => m.labelIds?.includes('UNREAD'));
    const isStarred = msgs.some((m) => m.labelIds?.includes('STARRED'));

    const internalMessages: Message[] = msgs.map((m) => {
      const mHeaders = m.payload?.headers || [];
      const mFrom = parseEmailAddress(parseHeader(mHeaders, 'From'));
      const mToList = parseEmailAddressList(parseHeader(mHeaders, 'To'));
      const { text, html } = extractBody(m.payload);
      const isOutgoing =
        mFrom.address.toLowerCase() === params.userEmail.toLowerCase() ||
        Boolean(m.labelIds?.includes('SENT'));

      return {
        id: `gmail-msg-${params.inboxId}-${m.id}`,
        threadId: `gmail-thread-${params.inboxId}:${gThreadId}`,
        inboxId: params.inboxId,
        projectId: params.projectId,
        channel: 'gmail' as ChannelType,
        inboxRole: params.inboxRole || 'general',
        from: {
          name: mFrom.name,
          address: mFrom.address,
          avatar: mFrom.name.slice(0, 2).toUpperCase(),
        },
        to: mToList.length > 0 ? mToList : [{ name: '', address: '' }],
        cc: parseHeader(mHeaders, 'Cc')
          ? splitRecipientAddresses(parseHeader(mHeaders, 'Cc'))
          : undefined,
        bcc: parseHeader(mHeaders, 'Bcc')
          ? splitRecipientAddresses(parseHeader(mHeaders, 'Bcc'))
          : undefined,
        subject: parseHeader(mHeaders, 'Subject') || subject,
        bodyText: text || m.snippet || '',
        bodyHtml: html,
        timestamp: new Date(Number(m.internalDate)).toISOString(),
        isOutgoing,
        messageId: parseHeader(mHeaders, 'Message-ID') || undefined,
        inReplyTo: parseHeader(mHeaders, 'In-Reply-To') || undefined,
        references: parseHeader(mHeaders, 'References').match(/<[^>]+>/g) || [],
        attachments: extractGmailAttachments(m.payload, m.id, params.userEmail),
      };
    });

    // Aggregate all unique participants across the entire thread (From, To, Cc)
    const participantsMap = new Map<string, { name: string; address: string }>();
    for (const msg of internalMessages) {
      if (msg.from?.address) {
        const key = msg.from.address.toLowerCase();
        if (!participantsMap.has(key)) participantsMap.set(key, { name: msg.from.name, address: msg.from.address });
      }
      for (const toPerson of msg.to || []) {
        if (toPerson?.address) {
          const key = toPerson.address.toLowerCase();
          if (!participantsMap.has(key)) participantsMap.set(key, toPerson);
        }
      }
      for (const ccRaw of msg.cc || []) {
        const parsedCc = parseEmailAddress(ccRaw);
        if (parsedCc.address) {
          const key = parsedCc.address.toLowerCase();
          if (!participantsMap.has(key)) participantsMap.set(key, parsedCc);
        }
      }
    }

    const allLabels = new Set(msgs.flatMap((m) => m.labelIds || []));
    const hasAnyLabels = allLabels.size > 0;
    // Only mark thread TRASH when EVERY message in the thread is in Trash (don't hide active threads because of a deleted draft)
    const allMessagesTrashed = msgs.length > 0 && msgs.every((m) => m.labelIds?.includes('TRASH'));
    const labelTags = ['SPAM', 'SENT', 'DRAFT'].filter((label) => allLabels.has(label));
    if (allMessagesTrashed) labelTags.push('TRASH');
    // Respect Gmail Archive state when labels are present (thread has no INBOX, SPAM, TRASH, SENT, or DRAFT label)
    const isArchived =
      hasAnyLabels &&
      !allLabels.has('INBOX') &&
      !allLabels.has('SPAM') &&
      !allLabels.has('TRASH') &&
      !allLabels.has('SENT') &&
      !allLabels.has('DRAFT');

    const threadObj: Thread = {
      id: `gmail-thread-${params.inboxId}:${gThreadId}`,
      projectId: params.projectId,
      inboxId: params.inboxId,
      channel: 'gmail',
      inboxRole: params.inboxRole || 'general',
      subject,
      snippet: latestMsg.snippet || internalMessages[internalMessages.length - 1]?.bodyText.slice(0, 90) || '',
      participants: Array.from(participantsMap.values()),
      lastMessageTimestamp: new Date(Number(latestMsg.internalDate)).toISOString(),
      messageCount: internalMessages.length,
      isRead: !isUnread,
      isStarred,
      isArchived,
      tags: ['GMAIL', 'LIVE', ...labelTags],
      messages: internalMessages,
      ...assessSpam({ labels:msgs.flatMap(m => m.labelIds || []), headers:msgs.flatMap(m => m.payload?.headers || []), subject }),
    };

    convertedThreads.push(threadObj);
  });

    if (params.onPage && convertedThreads.length > 0) await params.onPage(convertedThreads);
    allThreads.push(...convertedThreads);
  } while (pageToken);
  // Advance cursors only after every page and its persistence succeeded.
  if (params.onPage) {
    localStorage.setItem(syncKey, String(startedAt));
    if (profile.historyId) localStorage.setItem(historyKey, String(profile.historyId));
  }
  return allThreads;
}

/** Optional two-way provider sync for Gmail OAuth threads (trash, archive, read/unread). */
export async function syncGmailThreadAction(
  threadId: string,
  action: 'trash' | 'untrash' | 'archive' | 'unarchive' | 'read' | 'unread'
): Promise<boolean> {
  const match = threadId.match(/^gmail-thread-(?:[^:]+:)?(.+)$/);
  if (!match) return false;
  const gmailThreadId = match[1];
  const token = await getAccessToken();
  if (!token) return false;
  const base = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(gmailThreadId)}`;
  try {
    if (action === 'trash' || action === 'untrash') {
      const res = await fetch(`${base}/${action}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      return res.ok;
    }
    const body =
      action === 'archive'
        ? { removeLabelIds: ['INBOX'] }
        : action === 'unarchive'
        ? { addLabelIds: ['INBOX'] }
        : action === 'read'
        ? { removeLabelIds: ['UNREAD'] }
        : { addLabelIds: ['UNREAD'] };
    const res = await fetch(`${base}/modify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface GmailSendAsAlias {
  email: string;
  isDefault: boolean;
  verified: boolean;
}

export async function listGmailSendAs(): Promise<GmailSendAsAlias[]> {
  const token = await getAccessToken();
  if (!token) return [];
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return ((data.sendAs as any[]) || []).map((row) => ({
    email: String(row.sendAsEmail || '').toLowerCase(),
    isDefault: Boolean(row.isDefault),
    verified: row.verificationStatus === 'accepted' || Boolean(row.isDefault),
  })).filter((row) => row.email);
}

function utf8Base64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  const chunkSize = 0x2000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function encodeHeaderValue(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  return `=?utf-8?B?${utf8Base64(clean)}?=`;
}

function sanitizeHeaderLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function toBase64Url(raw: string): string {
  return utf8Base64(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function gmailRelayBody(bodyText: string, inboxEmail?: string, inboxName?: string): string {
  if (!inboxEmail) return bodyText;
  return `${bodyText}\n\n---\nSent for ${inboxName || inboxEmail} via ProjectInbox. Replies go to ${inboxEmail}.`;
}

function wrapBase64(value: string): string {
  const clean = value.replace(/\s+/g, '');
  return clean.replace(/.{1,76}/g, '$&\r\n').trim();
}

function mimeLeaf(type: string, headers: string[], base64: string): string {
  return [
    `Content-Type: ${type}`,
    ...headers,
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(base64),
  ].join('\r\n');
}

function mimeMultipart(subtype: string, boundary: string, parts: string[]): string {
  return [
    `Content-Type: multipart/${subtype}; boundary="${boundary}"`,
    '',
    ...parts.flatMap((part) => [`--${boundary}`, part]),
    `--${boundary}--`,
  ].join('\r\n');
}

function safeFilename(name: string | undefined): string {
  return (name || 'attachment').replace(/[\r\n"]/g, '');
}

export function buildGmailMime(params: {
  toAddress: string;
  subject: string;
  bodyText: string;
  html?: string;
  fromEmail?: string;
  replyTo?: string;
  inReplyTo?: string;
  references?: string[] | string;
  cc?: string[];
  bcc?: string[];
  attachments?: ComposeAttachment[];
}): string {
  const prepared = liftInlineImages(params.html, params.attachments || []);
  const files = (prepared.files || []).filter((file) => file.contentBase64);
  const inline = files.filter((file) => file.inline && file.contentId);
  const attached = files.filter((file) => !file.inline);
  const stamp = Date.now().toString(36);
  const refsHeader = Array.isArray(params.references)
    ? params.references.filter(Boolean).map(sanitizeHeaderLine).join(' ')
    : params.references
      ? sanitizeHeaderLine(params.references)
      : '';
  const headers = [
    `To: ${sanitizeHeaderLine(params.toAddress)}`,
    ...(params.fromEmail ? [`From: ${sanitizeHeaderLine(params.fromEmail)}`] : []),
    ...(params.replyTo ? [`Reply-To: ${sanitizeHeaderLine(params.replyTo)}`] : []),
    ...(params.cc?.length ? [`Cc: ${params.cc.map(sanitizeHeaderLine).filter(Boolean).join(', ')}`] : []),
    ...(params.bcc?.length ? [`Bcc: ${params.bcc.map(sanitizeHeaderLine).filter(Boolean).join(', ')}`] : []),
    ...(params.inReplyTo ? [`In-Reply-To: ${sanitizeHeaderLine(params.inReplyTo)}`] : []),
    ...(refsHeader ? [`References: ${refsHeader}`] : []),
    `Subject: ${encodeHeaderValue(params.subject)}`,
    'MIME-Version: 1.0',
  ];

  let body = prepared.html
    ? mimeMultipart('alternative', `inbox_alt_${stamp}`, [
        mimeLeaf('text/plain; charset="UTF-8"', [], utf8Base64(params.bodyText)),
        mimeLeaf('text/html; charset="UTF-8"', [], utf8Base64(prepared.html)),
      ])
    : mimeLeaf('text/plain; charset="UTF-8"', [], utf8Base64(params.bodyText));

  if (inline.length > 0) {
    body = mimeMultipart(
      'related',
      `inbox_rel_${stamp}`,
      [
        body,
        ...inline.map((file) => {
          const filename = safeFilename(file.name);
          return mimeLeaf(
            `${file.type || 'application/octet-stream'}; name="${filename}"`,
            [
              `Content-Disposition: inline; filename="${filename}"`,
              `Content-ID: <${file.contentId}>`,
            ],
            file.contentBase64 || ''
          );
        }),
      ]
    );
  }

  if (attached.length > 0) {
    body = mimeMultipart(
      'mixed',
      `inbox_mix_${stamp}`,
      [
        body,
        ...attached.map((file) => {
          const filename = safeFilename(file.name);
          return mimeLeaf(
            `${file.type || 'application/octet-stream'}; name="${filename}"`,
            [`Content-Disposition: attachment; filename="${filename}"`],
            file.contentBase64 || ''
          );
        }),
      ]
    );
  }

  return [...headers, body].join('\r\n');
}

export async function sendGmailEmail(params: {
  toAddress: string;
  subject: string;
  bodyText: string;
  html?: string;
  fromEmail?: string;
  replyTo?: string;
  inReplyTo?: string;
  references?: string[] | string;
  threadId?: string;
  cc?: string[];
  bcc?: string[];
  attachments?: ComposeAttachment[];
}): Promise<{ id: string; threadId: string }> {
  const token = await getAccessToken();
  if (!token) {
    throw new Error('Google authorization token expired or missing. Please sign in again.');
  }

  const emailRaw = buildGmailMime(params);

  const payload: { raw: string; threadId?: string } = { raw: toBase64Url(emailRaw) };
  if (params.threadId && params.threadId.startsWith('gmail-thread-')) {
    payload.threadId = params.threadId.replace('gmail-thread-', '').split(':').pop()!;
  }

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData?.error?.message || `Failed to send email: HTTP ${res.status}`);
  }

  return await res.json();
}

import { plainTextFromHtml, styleEmailHtml } from './emailFormatting';
import { escapeHtml } from './composeMedia';
import { sanitizeEmailHtml } from './trackerBlocking';

export interface SavedReply {
  id: string;
  projectId: string | 'all';
  title: string;
  body: string;
}

const SNOOZE_KEY = 'projectinbox_snooze_v1';
const REPLIES_KEY = 'projectinbox_saved_replies_v1';

type SnoozeMap = Record<string, string>;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore quota
  }
}

let snoozeCache: { raw: string | null; map: SnoozeMap } | null = null;

function readSnoozeMapRef(): SnoozeMap {
  try {
    const raw = localStorage.getItem(SNOOZE_KEY);
    if (!snoozeCache || snoozeCache.raw !== raw) {
      snoozeCache = { raw, map: raw ? (JSON.parse(raw) as SnoozeMap) : {} };
    }
    return snoozeCache.map;
  } catch {
    return {};
  }
}

export function getSnoozeMap(): SnoozeMap {
  return { ...readSnoozeMapRef() };
}

function writeSnoozeMap(map: SnoozeMap) {
  const raw = JSON.stringify(map);
  snoozeCache = { raw, map: { ...map } };
  try {
    localStorage.setItem(SNOOZE_KEY, raw);
  } catch {
    // ignore quota
  }
}

export function snoozeUntil(threadId: string, untilIso: string) {
  const map = getSnoozeMap();
  map[threadId] = untilIso;
  writeSnoozeMap(map);
}

export function clearSnooze(threadId: string) {
  const map = getSnoozeMap();
  if (!(threadId in map)) return;
  delete map[threadId];
  writeSnoozeMap(map);
}

export function pruneExpiredSnoozes(now = Date.now()): boolean {
  const ref = readSnoozeMapRef();
  let changed = false;
  const next: SnoozeMap = {};
  for (const [id, until] of Object.entries(ref)) {
    const ts = Date.parse(until);
    if (Number.isFinite(ts) && ts > now) {
      next[id] = until;
    } else {
      changed = true;
    }
  }
  if (changed) writeSnoozeMap(next);
  return changed;
}

export function hasActiveSnoozes(now = Date.now()): boolean {
  const ref = readSnoozeMapRef();
  for (const until of Object.values(ref)) {
    const ts = Date.parse(until);
    if (Number.isFinite(ts) && ts > now) return true;
  }
  return false;
}

export function getSnoozeUntil(threadId: string, now = Date.now()): string | undefined {
  const until = readSnoozeMapRef()[threadId];
  if (!until) return undefined;
  const ts = Date.parse(until);
  return Number.isFinite(ts) && ts > now ? until : undefined;
}

/** Pure read-only check safe inside React render/useMemo (never writes localStorage during render). */
export function isThreadSnoozed(threadId: string, now = Date.now()): boolean {
  return Boolean(getSnoozeUntil(threadId, now));
}

export function snoozeFor(threadId: string, ms: number) {
  snoozeUntil(threadId, new Date(Date.now() + ms).toISOString());
}

export function getSavedReplies(): SavedReply[] {
  return readJson<SavedReply[]>(REPLIES_KEY, []);
}

export function saveReplyTemplate(reply: Omit<SavedReply, 'id'> & { id?: string }): SavedReply {
  const next: SavedReply = {
    id: reply.id || `sr-${Date.now()}`,
    projectId: reply.projectId,
    title: reply.title.trim(),
    body: reply.body.trim(),
  };
  const list = getSavedReplies().filter((r) => r.id !== next.id);
  list.unshift(next);
  writeJson(REPLIES_KEY, list.slice(0, 40));
  return next;
}

export function deleteReplyTemplate(id: string) {
  writeJson(
    REPLIES_KEY,
    getSavedReplies().filter((r) => r.id !== id)
  );
}

export function repliesForProject(projectId: string | 'all'): SavedReply[] {
  return getSavedReplies().filter((r) => r.projectId === 'all' || r.projectId === projectId);
}

export function isLocalDevHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1';
}

export const SAMPLE_PROJECT_IDS = ['proj-apex', 'proj-nordic', 'proj-zenith'];

export function snoozeTonightIso(): string {
  const d = new Date();
  d.setHours(20, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.toISOString();
}

export function snoozeMondayIso(): string {
  const d = new Date();
  d.setHours(8, 0, 0, 0);
  const day = d.getDay(); // 0 Sun … 1 Mon
  let add = (8 - day) % 7;
  if (add === 0 && d.getTime() <= Date.now()) add = 7;
  d.setDate(d.getDate() + add);
  return d.toISOString();
}

export interface ComposerDraft {
  text: string;
  html?: string;
  subject?: string;
  cc?: string;
  bcc?: string;
  fromInboxId?: string;
  projectId?: string;
  toAddress?: string;
  toName?: string;
  toList?: string;
}

const DRAFTS_KEY = 'projectinbox_drafts_v1';
const FOLLOWUPS_KEY = 'projectinbox_followups_v1';
const NOTIF_KEY = 'projectinbox_notifications_v1';
const SIG_KEY = 'projectinbox_signatures_v1';
const COMPOSE_DRAFT_KEY = '__compose__';

function composeDraftKey(projectId?: string): string {
  return projectId && projectId !== 'all' ? `${COMPOSE_DRAFT_KEY}:${projectId}` : COMPOSE_DRAFT_KEY;
}

export function getDraft(threadId: string): ComposerDraft | undefined {
  return readJson<Record<string, ComposerDraft>>(DRAFTS_KEY, {})[threadId];
}

export function saveDraft(threadId: string, draft: ComposerDraft) {
  const map = readJson<Record<string, ComposerDraft>>(DRAFTS_KEY, {});
  map[threadId] = draft;
  writeJson(DRAFTS_KEY, map);
}

export function clearDraft(threadId: string) {
  const map = readJson<Record<string, ComposerDraft>>(DRAFTS_KEY, {});
  delete map[threadId];
  writeJson(DRAFTS_KEY, map);
}

export function getComposeDraft(projectId?: string): ComposerDraft | undefined {
  return getDraft(composeDraftKey(projectId));
}

export function saveComposeDraft(draft: ComposerDraft, projectId?: string) {
  const scopedProjectId = projectId && projectId !== 'all' ? projectId : draft.projectId;
  saveDraft(composeDraftKey(scopedProjectId), { ...draft, projectId: scopedProjectId });
}

export function clearComposeDraft(projectId?: string) {
  clearDraft(composeDraftKey(projectId));
}

export function getInboxSignatures(): Record<string, string> {
  return readJson<Record<string, string>>(SIG_KEY, {});
}

export function setInboxSignature(inboxId: string, signature: string) {
  const map = getInboxSignatures();
  if (signature.trim()) map[inboxId] = signature.trim();
  else delete map[inboxId];
  writeJson(SIG_KEY, map);
}

export interface FollowUp {
  id: string;
  projectId: string | 'all';
  text: string;
  done: boolean;
  createdAt: string;
}

export function getFollowUps(): FollowUp[] {
  return readJson<FollowUp[]>(FOLLOWUPS_KEY, []);
}

export function addFollowUps(projectId: string | 'all', texts: string[]): FollowUp[] {
  const existing = getFollowUps();
  const known = new Set(existing.map((f) => `${f.projectId}::${f.text.toLowerCase()}`));
  const added: FollowUp[] = [];
  for (const text of texts) {
    const trimmed = text.trim();
    if (!trimmed) continue;
    const key = `${projectId}::${trimmed.toLowerCase()}`;
    if (known.has(key)) continue;
    known.add(key);
    added.push({
      id: `fu-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      projectId,
      text: trimmed,
      done: false,
      createdAt: new Date().toISOString(),
    });
  }
  const next = [...added, ...existing].slice(0, 80);
  writeJson(FOLLOWUPS_KEY, next);
  return next;
}

export function toggleFollowUp(id: string): FollowUp[] {
  const next = getFollowUps().map((f) => (f.id === id ? { ...f, done: !f.done } : f));
  writeJson(FOLLOWUPS_KEY, next);
  return next;
}

export function deleteFollowUp(id: string): FollowUp[] {
  const next = getFollowUps().filter((f) => f.id !== id);
  writeJson(FOLLOWUPS_KEY, next);
  return next;
}

export function notificationsOptedIn(): boolean {
  const saved = readJson<{ enabled?: boolean }>(NOTIF_KEY, {}).enabled;
  if (saved !== undefined) return saved;
  return typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

export function setNotificationsOptedIn(enabled: boolean) {
  writeJson(NOTIF_KEY, { enabled });
}

const LIKELY_HTML_TAG_RE = /<(?:p|div|br|ul|ol|li|b|strong|i|em|u|s|a|span|blockquote|h[1-6]|img|table|tr|td|pre|code)\b[^>]*>/i;

export function formatOutboundBody(opts: {
  text: string;
  signature?: string;
  quote?: { name: string; date: string; body: string } | null;
}): string {
  // Only run plainTextFromHtml when real HTML markup is present so plain-text <email@domain.com> is never stripped
  const source = LIKELY_HTML_TAG_RE.test(opts.text) ? plainTextFromHtml(opts.text) : opts.text;
  let body = source.trim();
  if (opts.signature?.trim()) {
    body += `\n\n-- \n${opts.signature.trim()}`;
  }
  if (opts.quote?.body) {
    const quoted = opts.quote.body
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    body += `\n\nOn ${opts.quote.date}, ${opts.quote.name} wrote:\n${quoted}`;
  }
  return body;
}

export function formatOutboundHtml(opts: {
  html: string;
  signature?: string;
  quote?: { name: string; date: string; body: string; bodyHtml?: string } | null;
}): string {
  let content = styleEmailHtml(opts.html?.trim() || '');
  if (opts.signature?.trim()) {
    const sigHtml = escapeHtml(opts.signature.trim()).replace(/\n/g, '<br>');
    content += `<div class="gmail_signature" style="margin-top: 16px; color: #555;">-- <br>${sigHtml}</div>`;
  }
  if (opts.quote) {
    const quotedContent = opts.quote.bodyHtml
      ? styleEmailHtml(sanitizeEmailHtml(opts.quote.bodyHtml).cleanHtml)
      : escapeHtml(opts.quote.body || '').replace(/\n/g, '<br>');
    const safeDate = escapeHtml(opts.quote.date || '');
    const safeName = escapeHtml(opts.quote.name || '');
    content += `<div class="gmail_quote" style="margin-top: 20px; padding-top: 10px; border-top: 1px solid #e0e0e0;">
<p style="color: #666; font-size: 12px; margin-bottom: 8px;">On ${safeDate}, ${safeName} wrote:</p>
<blockquote style="margin: 0 0 0 0.8ex; border-left: 1px #ccc solid; padding-left: 1ex; color: #555;">
${quotedContent}
</blockquote>
</div>`;
  }
  return content;
}

export function lastMessageOutgoing(messages: { isOutgoing?: boolean }[]): boolean {
  if (!messages.length) return false;
  return Boolean(messages[messages.length - 1]?.isOutgoing);
}

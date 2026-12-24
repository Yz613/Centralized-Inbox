import type { Thread } from '../types';
import { getSpamStatus } from './spam';
import { isThreadTrashed } from './trash';

// Keep recent, complete conversations within a conservative localStorage budget.
// Bounding both size and count also bounds parsing and rendering work at startup.
export const STARTUP_CACHE_MAX_THREADS = 50;
export const STARTUP_CACHE_MAX_BYTES = 2_000_000;

function stripHeavyAttachmentBlobs(thread: Thread): Thread {
  if (!Array.isArray(thread.messages) || thread.messages.length === 0) return thread;
  let changed = false;
  const messages = thread.messages.map((msg) => {
    if (!Array.isArray(msg.attachments) || msg.attachments.length === 0) return msg;
    const lightAttachments = msg.attachments.map((att) => {
      if (!att.contentBase64 && !att.dataUrl) return att;
      changed = true;
      const { contentBase64: _b64, dataUrl: _url, ...rest } = att;
      return rest;
    });
    return changed ? { ...msg, attachments: lightAttachments } : msg;
  });
  return changed ? { ...thread, messages } : thread;
}

export function serializeStartupThreads(threads: Thread[]): string {
  const recent = [...threads].sort((a, b) => {
    const aHidden = isThreadTrashed(a) || getSpamStatus(a) === 'suspected' ? 1 : 0;
    const bHidden = isThreadTrashed(b) || getSpamStatus(b) === 'suspected' ? 1 : 0;
    if (aHidden !== bHidden) return aHidden - bHidden;
    return (Date.parse(b.lastMessageTimestamp) || 0) - (Date.parse(a.lastMessageTimestamp) || 0);
  });
  const entries: string[] = [];
  let bytes = 4; // UTF-16 storage for the surrounding brackets.
  for (const thread of recent) {
    if (entries.length === STARTUP_CACHE_MAX_THREADS) break;
    const entry = JSON.stringify(stripHeavyAttachmentBlobs(thread));
    const entryBytes = entry.length * 2 + (entries.length ? 2 : 0);
    if (bytes + entryBytes > STARTUP_CACHE_MAX_BYTES) continue;
    entries.push(entry);
    bytes += entryBytes;
  }
  return `[${entries.join(',')}]`;
}

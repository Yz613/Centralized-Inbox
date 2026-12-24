import { Thread, Message } from '../types';
import { getSpamStatus } from './spam';
import { isThreadTrashed } from './trash';

/**
 * Returns the latest eligible thread from a list of threads based on chronological timestamp.
 * Skips archived, trashed, and suspected spam threads by default unless specified.
 */
export function getLatestEligibleThread(
  threads: Thread[],
  options?: { includeArchived?: boolean; includeSpam?: boolean; includeTrashed?: boolean }
): Thread | null {
  if (!threads || threads.length === 0) return null;

  const eligible = threads.filter((t) => {
    if (!options?.includeTrashed && isThreadTrashed(t)) return false;
    if (!options?.includeArchived && t.isArchived) return false;
    if (!options?.includeSpam && getSpamStatus(t) === 'suspected') return false;
    return true;
  });

  if (eligible.length === 0) {
    // Never fall back to trashed or suspected spam threads unless explicitly requested
    const safeFallback = threads.filter((t) => {
      if (!options?.includeTrashed && isThreadTrashed(t)) return false;
      if (!options?.includeSpam && getSpamStatus(t) === 'suspected') return false;
      return true;
    });
    if (safeFallback.length === 0) return null;
    return safeFallback.slice().sort(
      (a, b) => (Date.parse(b.lastMessageTimestamp) || 0) - (Date.parse(a.lastMessageTimestamp) || 0)
    )[0];
  }

  return eligible.slice().sort(
    (a, b) => (Date.parse(b.lastMessageTimestamp) || 0) - (Date.parse(a.lastMessageTimestamp) || 0)
  )[0];
}

/**
 * Returns the latest message in a thread.
 */
export function getLatestMessage(thread: Thread): Message | null {
  if (!thread || !thread.messages || thread.messages.length === 0) return null;
  return thread.messages[thread.messages.length - 1];
}

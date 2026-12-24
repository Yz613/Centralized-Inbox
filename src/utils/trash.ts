import type { Thread } from '../types';

export const TRASH_TAG = 'TRASH';

export function isThreadTrashed(thread: Pick<Thread, 'tags'> | null | undefined): boolean {
  return Boolean(
    thread &&
      Array.isArray(thread.tags) &&
      thread.tags.some((tag) => String(tag).toUpperCase() === TRASH_TAG)
  );
}

export function withTrashedTag(tags: string[] | undefined | null, isTrashed: boolean): string[] {
  const cleaned = (Array.isArray(tags) ? tags : []).filter(
    (tag) => String(tag).toUpperCase() !== TRASH_TAG
  );
  return isTrashed ? [...cleaned, TRASH_TAG] : cleaned;
}

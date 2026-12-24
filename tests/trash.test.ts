import test from 'node:test';
import assert from 'node:assert/strict';
import { isThreadTrashed, withTrashedTag } from '../src/utils/trash';
import { getLatestEligibleThread } from '../src/utils/latestEmail';
import type { Thread } from '../src/types';

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 't-1',
    projectId: 'proj-1',
    inboxId: 'inbox-1',
    channel: 'gmail',
    inboxRole: 'general',
    subject: 'Test subject',
    snippet: 'Hello',
    participants: [{ name: 'Alice', address: 'alice@example.com' }],
    lastMessageTimestamp: '2026-12-14T12:00:00Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [],
    ...overrides,
  };
}

test('isThreadTrashed detects TRASH tag case-insensitively', () => {
  assert.equal(isThreadTrashed(makeThread({ tags: [] })), false);
  assert.equal(isThreadTrashed(makeThread({ tags: ['GMAIL', 'LIVE'] })), false);
  assert.equal(isThreadTrashed(makeThread({ tags: ['TRASH'] })), true);
  assert.equal(isThreadTrashed(makeThread({ tags: ['GMAIL', 'trash'] })), true);
  assert.equal(isThreadTrashed(null), false);
});

test('withTrashedTag adds and removes TRASH without duplicating or dropping other tags', () => {
  assert.deepEqual(withTrashedTag(['GMAIL', 'LIVE'], true), ['GMAIL', 'LIVE', 'TRASH']);
  assert.deepEqual(withTrashedTag(['GMAIL', 'TRASH'], true), ['GMAIL', 'TRASH']);
  assert.deepEqual(withTrashedTag(['GMAIL', 'TRASH', 'LIVE'], false), ['GMAIL', 'LIVE']);
  assert.deepEqual(withTrashedTag(['trash'], false), []);
});

test('getLatestEligibleThread skips trashed threads by default', () => {
  const olderActive = makeThread({
    id: 'active',
    lastMessageTimestamp: '2026-12-14T10:00:00Z',
    tags: ['GMAIL'],
  });
  const newerTrashed = makeThread({
    id: 'trashed',
    lastMessageTimestamp: '2026-12-14T12:00:00Z',
    tags: ['GMAIL', 'TRASH'],
  });

  const latest = getLatestEligibleThread([olderActive, newerTrashed]);
  assert.equal(latest?.id, 'active');

  const latestIncludingTrash = getLatestEligibleThread([olderActive, newerTrashed], { includeTrashed: true });
  assert.equal(latestIncludingTrash?.id, 'trashed');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../worker';
import {
  resolveReplyInbox,
  defaultReplyRecipients,
  replyAllRecipients,
  singleReplyRecipients,
} from '../src/utils/replyMentions';
import { collapseCrossInboxDuplicates } from '../src/utils/mergeThreads';
import { extractContacts, searchContacts } from '../src/utils/contacts';
import {
  getComposeDraft,
  saveComposeDraft,
  clearComposeDraft,
} from '../src/utils/operatorPrefs';
import type { InboxAccount, Message, Thread } from '../src/types';

const inboxProjectA: InboxAccount = {
  id: 'inbox-alpha',
  name: 'Alpha Sales',
  email: 'sales@alpha.io',
  channel: 'zoho',
  role: 'sales',
  projectId: 'proj-alpha',
  badgeColor: '#EF4444',
  unreadCount: 0,
  status: 'connected',
  lastSyncedAt: '2026-10-01T12:00:00Z',
};

const inboxProjectB: InboxAccount = {
  id: 'inbox-beta',
  name: 'Beta Support',
  email: 'support@beta.io',
  channel: 'cloudflare',
  role: 'support',
  projectId: 'proj-beta',
  badgeColor: '#3B82F6',
  unreadCount: 0,
  status: 'connected',
  lastSyncedAt: '2026-10-01T12:00:00Z',
};

const allInboxes = [inboxProjectA, inboxProjectB];

const messageFromProjectA: Message = {
  id: 'msg-alpha-1',
  threadId: 'thread-alpha',
  inboxId: 'inbox-alpha',
  projectId: 'proj-alpha',
  channel: 'zoho',
  inboxRole: 'sales',
  from: { name: 'Alice Alpha', address: 'alice@alpha-client.com' },
  to: [
    { name: 'Alpha Sales', address: 'sales@alpha.io' },
    { name: 'Aaron Alpha', address: 'aaron@alpha-client.com' },
  ],
  cc: ['cfo@alpha-client.com'],
  subject: 'Alpha Deal',
  bodyText: 'Let us finalize the Alpha contract.',
  timestamp: '2026-10-01T10:00:00Z',
  isOutgoing: false,
};

const messageFromProjectB: Message = {
  id: 'msg-beta-1',
  threadId: 'thread-beta',
  inboxId: 'inbox-beta',
  projectId: 'proj-beta',
  channel: 'cloudflare',
  inboxRole: 'support',
  from: { name: 'Bob Beta', address: 'bob@beta-customer.com' },
  to: [
    { name: 'Beta Support', address: 'support@beta.io' },
    { name: 'Bella Beta', address: 'bella@beta-customer.com' },
  ],
  cc: ['ops@beta-customer.com'],
  subject: 'Beta Onboarding',
  bodyText: 'We need help setting up Beta.',
  timestamp: '2026-10-01T11:00:00Z',
  isOutgoing: false,
};

const threadBeta: Thread = {
  id: 'thread-beta',
  projectId: 'proj-beta',
  inboxId: 'inbox-beta',
  channel: 'cloudflare',
  inboxRole: 'support',
  subject: 'Beta Onboarding',
  snippet: 'We need help setting up Beta.',
  participants: [
    { name: 'Bob Beta', address: 'bob@beta-customer.com' },
    { name: 'Beta Support', address: 'support@beta.io' },
    { name: 'Bella Beta', address: 'bella@beta-customer.com' },
  ],
  lastMessageTimestamp: '2026-10-01T11:00:00Z',
  messageCount: 1,
  isRead: false,
  isStarred: false,
  isArchived: false,
  tags: [],
  messages: [messageFromProjectB],
};

test('resolveReplyInbox and replyAllRecipients completely ignore a stale targetMessage from another project/thread', () => {
  // Simulate navigating from Project A (where messageFromProjectA was targeted) to Project B (threadBeta)
  const resolved = resolveReplyInbox(threadBeta, messageFromProjectA, allInboxes, [inboxProjectA]);
  assert.ok(resolved);
  assert.equal(resolved.id, 'inbox-beta');
  assert.equal(resolved.email, 'support@beta.io');

  const ownEmails = allInboxes.map((i) => i.email);
  const replyAll = replyAllRecipients(threadBeta, ownEmails, messageFromProjectA);
  const addresses = replyAll.map((r) => r.address);
  assert.deepEqual(addresses, ['bob@beta-customer.com', 'bella@beta-customer.com', 'ops@beta-customer.com']);
  assert.ok(!addresses.includes('alice@alpha-client.com'));
  assert.ok(!addresses.includes('aaron@alpha-client.com'));
  assert.ok(!addresses.includes('cfo@alpha-client.com'));

  const defaults = defaultReplyRecipients(threadBeta, ownEmails, messageFromProjectA);
  assert.deepEqual(defaults.map((r) => r.address), addresses);

  const single = singleReplyRecipients(threadBeta, ownEmails, messageFromProjectA);
  assert.deepEqual(single.map((r) => r.address), ['bob@beta-customer.com']);
});

test('resolveReplyInbox picks this project inbox even when another project inbox appears first in To or after a thread is moved', () => {
  // Email addressed to BOTH Project A and Project B, filed in Project B
  const multiInboxThread: Thread = {
    ...threadBeta,
    messages: [
      {
        ...messageFromProjectB,
        to: [
          { name: 'Alpha Sales', address: 'sales@alpha.io' },
          { name: 'Beta Support', address: 'support@beta.io' },
        ],
      },
    ],
  };

  const resolvedMulti = resolveReplyInbox(multiInboxThread, undefined, allInboxes);
  assert.equal(resolvedMulti?.id, 'inbox-beta');

  // Thread originally received at sales@alpha.io, then manually moved by the user to proj-beta
  const movedThread: Thread = {
    ...threadBeta,
    projectId: 'proj-beta',
    inboxId: 'inbox-alpha',
    messages: [
      {
        ...messageFromProjectB,
        projectId: 'proj-beta',
        inboxId: 'inbox-alpha',
        to: [{ name: 'Alpha Sales', address: 'sales@alpha.io' }],
      },
    ],
  };

  const resolvedMoved = resolveReplyInbox(movedThread, undefined, allInboxes);
  assert.equal(resolvedMoved?.id, 'inbox-beta');
  assert.equal(resolvedMoved?.email, 'support@beta.io');
});

test('collapseCrossInboxDuplicates never merges conversations across different projects', () => {
  const copyInAlpha: Thread = {
    ...threadBeta,
    id: 't-alpha-copy',
    projectId: 'proj-alpha',
    inboxId: 'inbox-alpha',
    participants: [{ name: 'Alice Alpha', address: 'alice@alpha-client.com' }],
    messages: [
      {
        ...messageFromProjectA,
        id: 'm-shared-1',
        threadId: 't-alpha-copy',
        messageId: '<shared-rfc-id@example.com>',
      },
    ],
  };

  const copyInBeta: Thread = {
    ...threadBeta,
    id: 't-beta-copy',
    projectId: 'proj-beta',
    inboxId: 'inbox-beta',
    participants: [{ name: 'Bob Beta', address: 'bob@beta-customer.com' }],
    messages: [
      {
        ...messageFromProjectB,
        id: 'm-shared-2',
        threadId: 't-beta-copy',
        messageId: '<shared-rfc-id@example.com>',
      },
    ],
  };

  const collapsed = collapseCrossInboxDuplicates([copyInAlpha, copyInBeta]);
  assert.equal(collapsed.length, 2);
  const betaEntry = collapsed.find((t) => t.projectId === 'proj-beta');
  assert.ok(betaEntry);
  assert.deepEqual(
    betaEntry.participants.map((p) => p.address),
    ['bob@beta-customer.com']
  );
});

test('searchContacts isolates active project contacts in zero-query and projectOnly mode', () => {
  const threadAlpha: Thread = {
    id: 'thread-alpha',
    projectId: 'proj-alpha',
    inboxId: 'inbox-alpha',
    channel: 'zoho',
    inboxRole: 'sales',
    subject: 'Alpha Deal',
    snippet: 'Finalizing contract',
    participants: [{ name: 'Alice Alpha', address: 'alice@alpha-client.com' }],
    lastMessageTimestamp: '2026-10-02T10:00:00Z',
    messageCount: 1,
    isRead: true,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [{ ...messageFromProjectA, timestamp: '2026-10-02T10:00:00Z' }],
  };

  const contacts = extractContacts([threadAlpha, threadBeta], allInboxes);
  const betaOnly = searchContacts(contacts, '', { currentProjectId: 'proj-beta', projectOnly: true });
  assert.ok(betaOnly.length > 0);
  assert.ok(betaOnly.every((c) => c.projectIds.includes('proj-beta')));
  assert.ok(!betaOnly.some((c) => c.address === 'alice@alpha-client.com'));

  // Even without projectOnly, zero-query prioritizes proj-beta contacts ahead of more recent proj-alpha senders
  const betaFirst = searchContacts(contacts, '', { currentProjectId: 'proj-beta' });
  assert.ok(betaFirst[0].projectIds.includes('proj-beta'));
});

test('compose drafts are isolated per project', () => {
  const store = new Map<string, string>();
  const origLocalStorage = (globalThis as any).localStorage;
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };

  try {
    saveComposeDraft(
      { text: 'Hello Alpha', toAddress: 'alice@alpha-client.com', fromInboxId: 'inbox-alpha' },
      'proj-alpha'
    );
    saveComposeDraft(
      { text: 'Hello Beta', toAddress: 'bob@beta-customer.com', fromInboxId: 'inbox-beta' },
      'proj-beta'
    );

    assert.equal(getComposeDraft('proj-alpha')?.toAddress, 'alice@alpha-client.com');
    assert.equal(getComposeDraft('proj-alpha')?.fromInboxId, 'inbox-alpha');
    assert.equal(getComposeDraft('proj-beta')?.toAddress, 'bob@beta-customer.com');
    assert.equal(getComposeDraft('proj-beta')?.fromInboxId, 'inbox-beta');

    clearComposeDraft('proj-alpha');
    assert.equal(getComposeDraft('proj-alpha'), undefined);
    assert.equal(getComposeDraft('proj-beta')?.toAddress, 'bob@beta-customer.com');
  } finally {
    (globalThis as any).localStorage = origLocalStorage;
  }
});

test('PUT /api/threads/:id moves both the thread and all its messages to the new project in D1', async () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync('migrations/0001_initial_schema.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0003_mail_coverage.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0004_spam_review.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0005_push_subscriptions.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0007_email_decisions.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0008_performance_indexes.sql', 'utf8'));

  sql.exec(`
    INSERT INTO projects(id, name, created_at) VALUES
      ('proj-alpha', 'Alpha', '2026-01-01'),
      ('proj-beta', 'Beta', '2026-01-01');
    INSERT INTO inboxes(id, project_id, name, email, channel, role, created_at) VALUES
      ('inbox-alpha', 'proj-alpha', 'Alpha', 'sales@alpha.io', 'cloudflare', 'general', '2026-01-01'),
      ('inbox-beta', 'proj-beta', 'Beta', 'support@beta.io', 'cloudflare', 'general', '2026-01-01');
    INSERT INTO threads(id, project_id, inbox_id, channel, inbox_role, subject, snippet, participants_json, last_message_timestamp, message_count, is_read, is_starred, is_archived, tags_json, created_at, updated_at) VALUES
      ('t-misfiled', 'proj-alpha', 'inbox-alpha', 'cloudflare', 'general', 'Wrong project email', 'Oops', '[]', '2026-10-01T10:00:00Z', 2, 0, 0, 0, '[]', '2026-10-01T10:00:00Z', '2026-10-01T10:00:00Z');
    INSERT INTO messages(id, thread_id, inbox_id, project_id, channel, inbox_role, from_json, to_json, subject, body_text, timestamp, is_outgoing, created_at) VALUES
      ('m-1', 't-misfiled', 'inbox-alpha', 'proj-alpha', 'cloudflare', 'general', '{"name":"Bob","address":"bob@beta-customer.com"}', '[{"name":"Alpha","address":"sales@alpha.io"}]', 'Wrong project email', 'First msg', '2026-10-01T10:00:00Z', 0, '2026-10-01T10:00:00Z'),
      ('m-2', 't-misfiled', 'inbox-alpha', 'proj-alpha', 'cloudflare', 'general', '{"name":"Alpha","address":"sales@alpha.io"}', '[{"name":"Bob","address":"bob@beta-customer.com"}]', 'Re: Wrong project email', 'Second msg', '2026-10-01T10:05:00Z', 1, '2026-10-01T10:05:00Z');
  `);

  const db: any = {
    prepare(query: string) {
      const statement: any = {
        values: [] as any[],
        bind(...values: any[]) {
          this.values = values;
          return this;
        },
        async first() {
          return sql.prepare(query).get(...this.values) || null;
        },
        async all() {
          return { results: sql.prepare(query).all(...this.values) };
        },
        async run() {
          return { success: true, meta: sql.prepare(query).run(...this.values) };
        },
      };
      return statement;
    },
    async batch(statements: any[]) {
      sql.exec('BEGIN');
      try {
        const results = [];
        for (const stmt of statements) results.push(await stmt.run());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };

  const env: any = {
    DB: db,
    GATE_PASSWORD: 'test-password',
    SESSION_SECRET: 'test-session-secret-for-project-separation',
  };
  const login = await worker.fetch(
    new Request('https://inbox.test/login', {
      method: 'POST',
      body: new URLSearchParams({ password: 'test-password' }),
    }),
    env,
    {} as any
  );
  const cookie = login.headers.get('set-cookie')!.split(';')[0];

  const res = await worker.fetch(
    new Request('https://inbox.test/api/threads/t-misfiled', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ projectId: 'proj-beta' }),
    }),
    env,
    {} as any
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.success, true);
  assert.equal(body.projectId, 'proj-beta');

  const threadRow = sql.prepare("SELECT project_id FROM threads WHERE id = 't-misfiled'").get() as any;
  assert.equal(threadRow.project_id, 'proj-beta');

  const msgRows = sql.prepare("SELECT project_id FROM messages WHERE thread_id = 't-misfiled'").all() as any[];
  assert.equal(msgRows.length, 2);
  assert.ok(msgRows.every((r) => r.project_id === 'proj-beta'));
});

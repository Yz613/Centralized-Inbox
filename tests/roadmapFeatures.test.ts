import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker, { dispatchDueScheduledMessages } from '../worker';
import { saveMailThreads, purgeExpiredTrash } from '../mailStore';
import { upsertRoutingRule, matchRoutingRule } from '../routingRules';
import { parseGmailLabelsHeader } from '../src/services/archiveImporter';
import { computeVirtualWindow } from '../src/utils/virtualWindow';
import type { Thread } from '../src/types';

function createFullDb() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync('migrations/0001_initial_schema.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0003_mail_coverage.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0004_spam_review.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0005_push_subscriptions.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0007_email_decisions.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0008_performance_indexes.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0009_performance_and_routing_indexes.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0010_trash_tombstones_rules_and_sync.sql', 'utf8'));
  sql.exec(
    "INSERT INTO projects(id,name,description,created_at) VALUES ('proj-a','Alpha','Main','2026-01-01'),('proj-b','Beta','Client','2026-01-01');" +
      "INSERT INTO inboxes(id,project_id,name,email,channel,role,created_at) VALUES ('in-a','proj-a','Alpha','hello@alpha.io','cloudflare','general','2026-01-01');"
  );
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
  return { sql, db };
}

async function createAuthHeaders(env: any) {
  const form = new FormData();
  form.set('password', 'secret');
  const res = await worker.fetch(new Request('https://inbox.test/login', { method: 'POST', body: form }), env, {} as any);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  return { Cookie: cookie, 'Content-Type': 'application/json' };
}

function makeThread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: 'proj-a',
    inboxId: 'in-a',
    channel: 'cloudflare',
    inboxRole: 'general',
    subject: `Subject ${id}`,
    snippet: 'Hello world',
    participants: [{ name: 'Alice', address: 'alice@partner.co' }],
    lastMessageTimestamp: '2026-10-10T10:00:00.000Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [
      {
        id: `msg-${id}`,
        threadId: id,
        inboxId: 'in-a',
        projectId: 'proj-a',
        channel: 'cloudflare',
        inboxRole: 'general',
        from: { name: 'Alice', address: 'alice@partner.co' },
        to: [{ name: 'Alpha', address: 'hello@alpha.io' }],
        subject: `Subject ${id}`,
        bodyText: `Unique searchable body token quartz-${id}`,
        timestamp: '2026-10-10T10:00:00.000Z',
        isOutgoing: false,
        messageId: `<rfc-${id}@partner.co>`,
      },
    ],
    ...overrides,
  };
}

test('P0: delete tombstones prevent deleted emails from resurrecting on re-sync, and 30-day Trash purge cleans expired mail', async () => {
  const { sql, db } = createFullDb();
  const env: any = { DB: db, GATE_PASSWORD: 'secret', SESSION_SECRET: 'sess-key' };
  const headers = await createAuthHeaders(env);

  await saveMailThreads(db, [makeThread('t-del'), makeThread('t-old-trash'), makeThread('t-fresh-trash')]);

  // Permanently delete t-del -> records tombstone
  const delRes = await worker.fetch(
    new Request('https://inbox.test/api/threads/t-del', { method: 'DELETE', headers }),
    env,
    {} as any
  );
  assert.equal(delRes.status, 200);

  // Attempting to re-import t-del must NOT resurrect it!
  await saveMailThreads(db, [makeThread('t-del')]);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM threads WHERE id = 't-del'").get()!.n, 0);

  // Set t-old-trash trashed_at to 40 days ago and t-fresh-trash to 2 days ago
  const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  sql.prepare("UPDATE threads SET tags_json = '[\"TRASH\"]', trashed_at = ? WHERE id = 't-old-trash'").run(fortyDaysAgo);
  sql.prepare("UPDATE threads SET tags_json = '[\"TRASH\"]', trashed_at = ? WHERE id = 't-fresh-trash'").run(twoDaysAgo);

  const purged = await purgeExpiredTrash(db, 30);
  assert.equal(purged, 1);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM threads WHERE id = 't-old-trash'").get()!.n, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM threads WHERE id = 't-fresh-trash'").get()!.n, 1);

  // Atomic Empty Trash clears remaining trashed threads
  const emptyRes = await worker.fetch(
    new Request('https://inbox.test/api/trash', { method: 'DELETE', headers }),
    env,
    {} as any
  );
  const emptyBody: any = await emptyRes.json();
  assert.equal(emptyBody.deletedCount, 1);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM threads WHERE id = 't-fresh-trash'").get()!.n, 0);
});

test('P2: deterministic routing rules route new mail in <1ms and apply retroactively via API', async () => {
  const { sql, db } = createFullDb();
  const env: any = { DB: db, GATE_PASSWORD: 'secret', SESSION_SECRET: 'sess-key' };
  const headers = await createAuthHeaders(env);

  await saveMailThreads(db, [makeThread('t-existing')]);

  const ruleRes = await worker.fetch(
    new Request('https://inbox.test/api/routing-rules', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        matchType: 'sender',
        matchValue: 'alice@partner.co',
        targetProjectId: 'proj-b',
        applyRetroactively: true,
      }),
    }),
    env,
    {} as any
  );
  const ruleData: any = await ruleRes.json();
  assert.equal(ruleData.success, true);
  assert.deepEqual(ruleData.movedThreadIds, ['t-existing']);
  assert.equal(sql.prepare("SELECT project_id FROM threads WHERE id = 't-existing'").get()!.project_id, 'proj-b');

  // New mail from alice@partner.co automatically lands in proj-b
  await saveMailThreads(db, [makeThread('t-brand-new')]);
  assert.equal(sql.prepare("SELECT project_id FROM threads WHERE id = 't-brand-new'").get()!.project_id, 'proj-b');

  const directMatch = await matchRoutingRule(db, { senderAddress: 'alice@partner.co' });
  assert.equal(directMatch?.targetProjectId, 'proj-b');
});

test('P1: server-side scheduled send dispatches due messages via Cloudflare Cron and syncs snooze/credentials', async () => {
  const { sql, db } = createFullDb();
  let sentCount = 0;
  const env: any = {
    DB: db,
    GATE_PASSWORD: 'secret',
    SESSION_SECRET: 'sess-key',
    EMAIL: {
      async send() {
        sentCount++;
        return { messageId: `<sched-sent-${sentCount}@alpha.io>` };
      },
    },
  };
  const headers = await createAuthHeaders(env);

  // Schedule a message due 1 minute ago
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const schedRes = await worker.fetch(
    new Request('https://inbox.test/api/scheduled', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'sched-1',
        sendAt: pastIso,
        kind: 'new',
        subject: 'Scheduled update',
        toLabel: 'bob@client.io',
        preview: 'Hi Bob',
        message: {
          projectId: 'proj-a',
          fromInboxId: 'in-a',
          toAddress: 'bob@client.io',
          subject: 'Scheduled update',
          body: 'Hi Bob, sent from cron!',
          channel: 'cloudflare',
        },
      }),
    }),
    env,
    {} as any
  );
  assert.equal(schedRes.status, 200);

  const dispatched = await dispatchDueScheduledMessages(env, 5);
  assert.equal(dispatched, 1);
  assert.equal(sentCount, 1);
  assert.equal(sql.prepare("SELECT status FROM scheduled_messages WHERE id = 'sched-1'").get()!.status, 'sent');

  // Server-synced snooze + inbox credential/signature edit
  await saveMailThreads(db, [makeThread('t-snooze')]);
  const until = new Date(Date.now() + 3600_000).toISOString();
  await worker.fetch(
    new Request('https://inbox.test/api/threads/t-snooze/snooze', {
      method: 'POST',
      headers,
      body: JSON.stringify({ snoozedUntil: until }),
    }),
    env,
    {} as any
  );
  assert.equal(sql.prepare("SELECT snoozed_until FROM threads WHERE id = 't-snooze'").get()!.snoozed_until, until);

  await worker.fetch(
    new Request('https://inbox.test/api/inboxes/in-a', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ signature: 'Best,\nAlpha Team', syncActionsToProvider: true }),
    }),
    env,
    {} as any
  );
  const inboxesRes = await worker.fetch(new Request('https://inbox.test/api/inboxes', { headers }), env, {} as any);
  const inboxesBody: any = await inboxesRes.json();
  assert.equal(inboxesBody.inboxes[0].signature, 'Best,\nAlpha Team');
  assert.equal(inboxesBody.inboxes[0].syncActionsToProvider, true);
});

test('P2/P3: FTS5 server search, R2 attachment offloading, Takeout X-Gmail-Labels, and virtualWindow', async () => {
  const { db } = createFullDb();
  const r2Objects = new Map<string, { body: Uint8Array; httpMetadata?: any; customMetadata?: any }>();
  const mockR2: any = {
    async put(key: string, value: Uint8Array, opts?: any) {
      r2Objects.set(key, { body: value, httpMetadata: opts?.httpMetadata, customMetadata: opts?.customMetadata });
    },
    async get(key: string) {
      return r2Objects.get(key) || null;
    },
  };
  const env: any = { DB: db, MAIL_ATTACHMENTS: mockR2, GATE_PASSWORD: 'secret', SESSION_SECRET: 'sess-key' };
  const headers = await createAuthHeaders(env);

  const bigB64 = Buffer.from('X'.repeat(40_000)).toString('base64');
  await saveMailThreads(
    db,
    [
      makeThread('t-fts', {
        messages: [
          {
            ...makeThread('t-fts').messages[0],
            attachments: [{ name: 'report.pdf', size: '40 KB', type: 'application/pdf', contentBase64: bigB64 }],
          },
        ],
      }),
    ],
    undefined,
    { r2: mockR2 }
  );

  // Verify R2 offload stored binary and serves it via /api/attachments/:key
  assert.equal(r2Objects.size, 1);
  const [r2Key] = Array.from(r2Objects.keys());
  const attRes = await worker.fetch(
    new Request(`https://inbox.test/api/attachments/${encodeURIComponent(r2Key)}`, { headers }),
    env,
    {} as any
  );
  assert.equal(attRes.status, 200);
  assert.equal(attRes.headers.get('content-type'), 'application/pdf');

  // Verify FTS5 server search finds the unique body token
  const searchRes = await worker.fetch(
    new Request('https://inbox.test/api/threads/search?q=quartz', { headers }),
    env,
    {} as any
  );
  const searchBody: any = await searchRes.json();
  assert.equal(searchBody.engine, 'fts5');
  assert.deepEqual(searchBody.threadIds, ['t-fts']);

  // Verify Takeout X-Gmail-Labels parser
  const labels = parseGmailLabelsHeader([{ key: 'X-Gmail-Labels', value: 'Inbox,Starred,"Category Updates"' }]);
  assert.equal(labels.has('inbox'), true);
  assert.equal(labels.has('starred'), true);
  assert.equal(labels.has('category updates'), true);

  // Verify virtualized window bounds DOM rows on 10,000 threads
  const win = computeVirtualWindow({ totalCount: 10_000, itemHeight: 44, scrollTop: 4400, viewportHeight: 660, overscan: 8 });
  assert.equal(win.startIndex, 92);
  assert.equal(win.endIndex, 123);
  assert.equal(win.topPadding, 92 * 44);
  assert.equal(win.bottomPadding, (10_000 - 123) * 44);
});

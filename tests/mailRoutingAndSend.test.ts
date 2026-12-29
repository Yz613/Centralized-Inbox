import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker, { processInboundEmail } from '../worker';
import { saveMailThreads } from '../mailStore';
import {
  alternateZohoImapHost,
  alternateZohoSmtpHost,
  isZohoHostMismatchError,
  type UnifiedThread,
} from '../mailService';
import {
  failureBackoffMs,
  isImapSyncEligible,
  PERMANENT_FAILURE_BACKOFF_MS,
  syncMailbox,
} from '../mailboxSync';
import {
  pickBestFallbackInbox,
  resolveReplyInbox,
} from '../src/utils/replyMentions';
import { collapseCrossInboxDuplicates } from '../src/utils/mergeThreads';
import type { InboxAccount, Message, Thread } from '../src/types';

function createTestEnv(extraEnv: Record<string, any> = {}) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync('migrations/0001_initial_schema.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0003_mail_coverage.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0004_spam_review.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0005_push_subscriptions.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0007_email_decisions.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0008_performance_indexes.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0009_performance_and_routing_indexes.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0010_trash_tombstones_rules_and_sync.sql', 'utf8'));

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
    SESSION_SECRET: 'test-session-secret-long-enough-for-hmac',
    CLOUDFLARE_SENDING_DOMAINS: 'aizer.app,kenegdo.app,refreshqueue.com,theselfesteemtrap.com,getrefreshqueue.com',
    ...extraEnv,
  };

  return { sql, db, env };
}

async function loginCookie(env: any): Promise<string> {
  const res = await worker.fetch(
    new Request('https://test/login', {
      method: 'POST',
      body: new URLSearchParams({ password: env.GATE_PASSWORD }),
    }),
    env,
    {} as any
  );
  return res.headers.get('set-cookie')!.split(';')[0];
}

// =========================================================================
// 1. Smart reply-from resolution (resolveReplyInbox & pickBestFallbackInbox)
// =========================================================================

const realWorldInboxes: InboxAccount[] = [
  {
    id: 'inbox-aizer-gmail',
    name: 'Aizer Gmail Backup',
    email: 'aizerkenegdoapp@gmail.com',
    channel: 'gmail',
    role: 'general',
    projectId: 'proj-aizer',
    badgeColor: '#EA4335',
    unreadCount: 0,
    status: 'connected',
    hasAppPassword: true,
    canServerSend: true,
    receivingMode: 'mailbox',
    lastSyncedAt: '2026-12-29T00:00:00Z',
  },
  {
    id: 'inbox-aizer-shadchanim',
    name: 'Aizer Shadchanim',
    email: 'shadchanim@aizer.app',
    channel: 'zoho',
    role: 'support',
    projectId: 'proj-aizer',
    badgeColor: '#6366F1',
    unreadCount: 0,
    status: 'connected',
    hasAppPassword: true,
    canServerSend: true,
    receivingMode: 'routing',
    lastSyncedAt: '2026-12-29T00:00:00Z',
  },
  {
    id: 'inbox-aizer-notifications',
    name: 'Aizer Notifications',
    email: 'notifications@aizer.app',
    channel: 'zoho',
    role: 'notifications',
    projectId: 'proj-aizer',
    badgeColor: '#94A3B8',
    unreadCount: 0,
    status: 'connected',
    hasAppPassword: false,
    canServerSend: true,
    receivingMode: 'routing',
    lastSyncedAt: '2026-12-29T00:00:00Z',
  },
  {
    id: 'inbox-rq-dmarc',
    name: 'DMARC',
    email: 'dmarc@refreshqueue.com',
    channel: 'cloudflare',
    role: 'general',
    projectId: 'proj-rq',
    badgeColor: '#94A3B8',
    unreadCount: 0,
    status: 'connected',
    canServerSend: true,
    receivingMode: 'routing',
    lastSyncedAt: '2026-12-29T00:00:00Z',
  },
  {
    id: 'inbox-rq-hello',
    name: 'Refresh Queue',
    email: 'hello@refreshqueue.com',
    channel: 'cloudflare',
    role: 'general',
    projectId: 'proj-rq',
    badgeColor: '#10B981',
    unreadCount: 0,
    status: 'connected',
    canServerSend: true,
    receivingMode: 'routing',
    lastSyncedAt: '2026-12-29T00:00:00Z',
  },
  {
    id: 'inbox-tset-hello',
    name: 'The Self Esteem Trap',
    email: 'hello@theselfesteemtrap.com',
    channel: 'cloudflare',
    role: 'general',
    projectId: 'proj-tset',
    badgeColor: '#F59E0B',
    unreadCount: 0,
    status: 'connected',
    canServerSend: true,
    receivingMode: 'routing',
    lastSyncedAt: '2026-12-29T00:00:00Z',
  },
  {
    id: 'routing-shared@kenegdo.app',
    name: 'shared@kenegdo.app',
    email: 'shared@kenegdo.app',
    channel: 'cloudflare',
    role: 'general',
    projectId: 'proj-kenegdo',
    badgeColor: '#8B5CF6',
    unreadCount: 0,
    status: 'connected',
    canServerSend: true,
    receivingMode: 'routing',
    lastSyncedAt: '2026-12-29T00:00:00Z',
  },
  {
    id: 'inbox-kenegdo-hello',
    name: 'Kenegdo Hello',
    email: 'hello@kenegdo.app',
    channel: 'zoho',
    role: 'general',
    projectId: 'proj-kenegdo',
    badgeColor: '#8B5CF6',
    unreadCount: 0,
    status: 'connected',
    canServerSend: true,
    receivingMode: 'routing',
    lastSyncedAt: '2026-12-29T00:00:00Z',
  },
  {
    id: 'inbox-lilmodlabs-yehuda',
    name: 'Yehuda Lilmod Labs',
    email: 'yehuda@lilmodlabs.com',
    channel: 'cloudflare',
    role: 'general',
    projectId: 'proj-lilmodlabs',
    badgeColor: '#0EA5E9',
    unreadCount: 0,
    status: 'connected',
    hasAppPassword: true,
    canServerSend: true,
    sendProvider: 'resend',
    receivingMode: 'routing',
    lastSyncedAt: '2026-12-29T00:00:00Z',
  },
];

test('resolveReplyInbox: rescues backup-forwarded other-project email sitting in AIZER Gmail', () => {
  const backupThread: Thread = {
    id: 'imap-thread-backup-rq',
    projectId: 'proj-aizer',
    inboxId: 'inbox-aizer-gmail',
    channel: 'gmail',
    inboxRole: 'general',
    subject: 'Question about Refresh Queue',
    snippet: 'Love the product!',
    participants: [
      { name: 'Customer', address: 'customer@example.com' },
      { name: 'Refresh Queue', address: 'hello@refreshqueue.com' },
    ],
    lastMessageTimestamp: '2026-12-28T10:00:00Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [
      {
        id: 'm-1',
        threadId: 'imap-thread-backup-rq',
        inboxId: 'inbox-aizer-gmail',
        projectId: 'proj-aizer',
        channel: 'gmail',
        inboxRole: 'general',
        from: { name: 'Customer', address: 'customer@example.com' },
        to: [{ name: 'Refresh Queue', address: 'hello@refreshqueue.com' }],
        subject: 'Question about Refresh Queue',
        bodyText: 'Love the product!',
        timestamp: '2026-12-28T10:00:00Z',
        isOutgoing: false,
      },
    ],
  };

  const resolved = resolveReplyInbox(backupThread, undefined, realWorldInboxes);
  assert.equal(resolved?.id, 'inbox-rq-hello');
  assert.equal(resolved?.email, 'hello@refreshqueue.com');
});

test('resolveReplyInbox: rescues Lilmod Labs email forwarded through shared@kenegdo.app (both To and Cc)', () => {
  const relayToThread: Thread = {
    id: 'inbound-thread-lilmod-1',
    projectId: 'proj-kenegdo',
    inboxId: 'routing-shared@kenegdo.app',
    channel: 'cloudflare',
    inboxRole: 'general',
    subject: 'Typesetting old sefer',
    snippet: 'Can we talk?',
    participants: [
      { name: 'Publisher', address: 'office@publisher.org' },
      { name: 'Yehuda', address: 'yehuda@lilmodlabs.com' },
      { name: 'shared@kenegdo.app', address: 'shared@kenegdo.app' },
    ],
    lastMessageTimestamp: '2026-12-28T10:00:00Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [
      {
        id: 'm-relay-1',
        threadId: 'inbound-thread-lilmod-1',
        inboxId: 'routing-shared@kenegdo.app',
        projectId: 'proj-kenegdo',
        channel: 'cloudflare',
        inboxRole: 'general',
        from: { name: 'Publisher', address: 'office@publisher.org' },
        to: [
          { name: 'Yehuda', address: 'yehuda@lilmodlabs.com' },
          { name: 'shared@kenegdo.app', address: 'shared@kenegdo.app' },
        ],
        subject: 'Typesetting old sefer',
        bodyText: 'Can we talk?',
        timestamp: '2026-12-28T10:00:00Z',
        isOutgoing: false,
      },
    ],
  };

  assert.equal(resolveReplyInbox(relayToThread, undefined, realWorldInboxes)?.email, 'yehuda@lilmodlabs.com');

  const relayCcThread: Thread = {
    ...relayToThread,
    id: 'inbound-thread-lilmod-cc',
    messages: [
      {
        ...relayToThread.messages[0],
        id: 'm-relay-cc',
        threadId: 'inbound-thread-lilmod-cc',
        to: [
          { name: 'Binyomin', address: 'binyomin@lilmodlabs.com' },
          { name: 'shared@kenegdo.app', address: 'shared@kenegdo.app' },
        ],
        cc: ['yehuda@lilmodlabs.com'],
      },
    ],
  };

  assert.equal(resolveReplyInbox(relayCcThread, undefined, realWorldInboxes)?.email, 'yehuda@lilmodlabs.com');
});

test('resolveReplyInbox: rescues unconfigured custom-domain alias and outgoing-identity threads from backup Gmail', () => {
  const unconfiguredAliasBackup: Thread = {
    id: 'imap-thread-tset-alias',
    projectId: 'proj-aizer',
    inboxId: 'inbox-aizer-gmail',
    channel: 'gmail',
    inboxRole: 'general',
    subject: 'Press request',
    snippet: 'Podcast interview',
    participants: [{ name: 'Host', address: 'host@podcast.com' }],
    lastMessageTimestamp: '2026-12-28T12:00:00Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [
      {
        id: 'm-tset-alias',
        threadId: 'imap-thread-tset-alias',
        inboxId: 'inbox-aizer-gmail',
        projectId: 'proj-aizer',
        channel: 'gmail',
        inboxRole: 'general',
        from: { name: 'Host', address: 'host@podcast.com' },
        to: [{ name: 'Press', address: 'press@theselfesteemtrap.com' }],
        subject: 'Press request',
        bodyText: 'Podcast interview',
        timestamp: '2026-12-28T12:00:00Z',
        isOutgoing: false,
      },
    ],
  };

  const resolvedAlias = resolveReplyInbox(unconfiguredAliasBackup, undefined, realWorldInboxes);
  assert.equal(resolvedAlias?.email, 'press@theselfesteemtrap.com');
  assert.equal(resolvedAlias?.id, 'sent-to-press@theselfesteemtrap.com');
  assert.equal(resolvedAlias?.channel, 'cloudflare');
  assert.equal(resolvedAlias?.hasAppPassword, false);
  assert.equal(resolvedAlias?.canServerSend, true);

  // Thread where latest incoming was to a mailing list, but earlier outgoing reply was from hello@theselfesteemtrap.com
  const priorOutBackup: Thread = {
    ...unconfiguredAliasBackup,
    id: 'imap-thread-tset-prev-out',
    messages: [
      {
        id: 'm-out-1',
        threadId: 'imap-thread-tset-prev-out',
        inboxId: 'inbox-aizer-gmail',
        projectId: 'proj-aizer',
        channel: 'gmail',
        inboxRole: 'general',
        from: { name: 'Yehuda', address: 'hello@theselfesteemtrap.com' },
        to: [{ name: 'Editor', address: 'editor@mag.com' }],
        subject: 'Op-ed pitch',
        bodyText: 'Here is our pitch',
        timestamp: '2026-12-28T11:00:00Z',
        isOutgoing: true,
      },
      {
        id: 'm-in-2',
        threadId: 'imap-thread-tset-prev-out',
        inboxId: 'inbox-aizer-gmail',
        projectId: 'proj-aizer',
        channel: 'gmail',
        inboxRole: 'general',
        from: { name: 'Editor', address: 'editor@mag.com' },
        to: [{ name: 'Undisclosed', address: 'undisclosed-recipients@mag.com' }],
        subject: 'Re: Op-ed pitch',
        bodyText: 'Looks great!',
        timestamp: '2026-12-28T12:00:00Z',
        isOutgoing: false,
      },
    ],
  };

  const resolvedPrevOut = resolveReplyInbox(priorOutBackup, undefined, realWorldInboxes);
  assert.equal(resolvedPrevOut?.id, 'inbox-tset-hello');
  assert.equal(resolvedPrevOut?.email, 'hello@theselfesteemtrap.com');
});

test('resolveReplyInbox: preserves Gmail Send-As alias email and never inherits Zoho password onto synthetic aliases', () => {
  const sendAsThread: Thread = {
    id: 't-sendas',
    projectId: 'proj-aizer',
    inboxId: 'inbox-aizer-gmail',
    channel: 'gmail',
    inboxRole: 'general',
    subject: 'Alias inquiry',
    snippet: 'Hello',
    participants: [{ name: 'Someone', address: 'someone@external.org' }],
    lastMessageTimestamp: '2026-12-28T12:00:00Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [
      {
        id: 'm-sendas',
        threadId: 't-sendas',
        inboxId: 'inbox-aizer-gmail',
        projectId: 'proj-aizer',
        channel: 'gmail',
        inboxRole: 'general',
        from: { name: 'Someone', address: 'someone@external.org' },
        to: [{ name: 'Verified Alias', address: 'alias@otherbrand.org' }],
        subject: 'Alias inquiry',
        bodyText: 'Hello',
        timestamp: '2026-12-28T12:00:00Z',
        isOutgoing: false,
      },
    ],
  };

  const resolvedSendAs = resolveReplyInbox(sendAsThread, undefined, realWorldInboxes, undefined, [
    'alias@otherbrand.org',
  ]);
  assert.equal(resolvedSendAs?.email, 'alias@otherbrand.org');
  assert.equal(resolvedSendAs?.channel, 'gmail');
  assert.equal(resolvedSendAs?.sendProvider, 'gmail_oauth');

  // Unconfigured alias on a Zoho-owned custom domain (aizer.app) must NOT inherit Zoho password
  const zohoAliasThread: Thread = {
    ...sendAsThread,
    id: 't-zoho-alias',
    inboxId: 'inbox-aizer-shadchanim',
    messages: [
      {
        ...sendAsThread.messages[0],
        id: 'm-zoho-alias',
        threadId: 't-zoho-alias',
        inboxId: 'inbox-aizer-shadchanim',
        to: [{ name: 'VIP', address: 'vip@aizer.app' }],
      },
    ],
  };

  const resolvedZohoAlias = resolveReplyInbox(zohoAliasThread, undefined, realWorldInboxes);
  assert.equal(resolvedZohoAlias?.id, 'sent-to-vip@aizer.app');
  assert.equal(resolvedZohoAlias?.email, 'vip@aizer.app');
  assert.equal(resolvedZohoAlias?.channel, 'cloudflare');
  assert.equal(resolvedZohoAlias?.hasAppPassword, false);
  assert.equal(resolvedZohoAlias?.appPassword, undefined);
  assert.equal(resolvedZohoAlias?.canServerSend, true);
});

test('pickBestFallbackInbox: skips automated and relay addresses like dmarc@, notifications@, shared@', () => {
  const rqPool = realWorldInboxes.filter((i) => i.projectId === 'proj-rq');
  assert.equal(pickBestFallbackInbox(rqPool)?.email, 'hello@refreshqueue.com');

  const kenegdoPool = realWorldInboxes.filter((i) => i.projectId === 'proj-kenegdo');
  assert.equal(pickBestFallbackInbox(kenegdoPool)?.email, 'hello@kenegdo.app');

  const aizerPool = realWorldInboxes.filter((i) => i.projectId === 'proj-aizer');
  assert.equal(pickBestFallbackInbox(aizerPool)?.email, 'shadchanim@aizer.app');
});

// =========================================================================
// 2. Cross-inbox duplicate collapsing prefers direct domain copy over Gmail backup
// =========================================================================

test('collapseCrossInboxDuplicates: direct inbound-thread beats imap-thread Gmail backup even at equal timestamps', () => {
  const msgBase: Message = {
    id: 'm-base',
    threadId: 't',
    inboxId: 'inbox-aizer-gmail',
    projectId: 'proj-aizer',
    channel: 'gmail',
    inboxRole: 'general',
    from: { name: 'Shadchan', address: 'shadchan@external.com' },
    to: [{ name: 'Shadchanim', address: 'shadchanim@aizer.app' }],
    subject: 'Match update',
    bodyText: 'Here is the match update.',
    timestamp: '2026-12-28T15:00:00.000Z',
    isOutgoing: false,
    messageId: '<unique-msg-123@external.com>',
  };

  const imapBackup: Thread = {
    id: 'imap-thread-0001',
    projectId: 'proj-aizer',
    inboxId: 'inbox-aizer-gmail',
    channel: 'gmail',
    inboxRole: 'general',
    subject: 'Match update',
    snippet: 'Here is the match update.',
    participants: [msgBase.from],
    lastMessageTimestamp: '2026-12-28T15:00:05.000Z', // 5s newer due to forwarding delay
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [{ ...msgBase, id: 'imap-msg-1', threadId: 'imap-thread-0001' }],
  };

  const directInbound: Thread = {
    ...imapBackup,
    id: 'inbound-thread-ffff', // Lexicographically AFTER 'imap-thread-0001'
    inboxId: 'inbox-aizer-shadchanim',
    channel: 'zoho',
    inboxRole: 'support',
    lastMessageTimestamp: '2026-12-28T15:00:00.000Z',
    messages: [
      {
        ...msgBase,
        id: 'inbound-msg-1',
        threadId: 'inbound-thread-ffff',
        inboxId: 'inbox-aizer-shadchanim',
        channel: 'zoho',
        inboxRole: 'support',
      },
    ],
  };

  const collapsed = collapseCrossInboxDuplicates([imapBackup, directInbound]);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].id, 'inbound-thread-ffff');
  assert.equal(collapsed[0].inboxId, 'inbox-aizer-shadchanim');
  assert.equal(collapsed[0].messages.length, 1);
  assert.equal(collapsed[0].messages[0].inboxId, 'inbox-aizer-shadchanim');
});

// =========================================================================
// 3. Inbound relay routing & Gmail 421 backup tolerance
// =========================================================================

test('processInboundEmail: routes relayed mail (shared@kenegdo.app -> yehuda@lilmodlabs.com) to true inbox without polluting to_json', async () => {
  const { sql, env } = createTestEnv();
  sql.exec(`
    INSERT INTO projects(id, name, created_at) VALUES
      ('proj-kenegdo', 'Kenegdo', '2026-01-01'),
      ('proj-lilmodlabs', 'Lilmod Labs', '2026-01-01');
    INSERT INTO inboxes(id, project_id, name, email, channel, role, receiving_mode, created_at) VALUES
      ('routing-shared@kenegdo.app', 'proj-kenegdo', 'shared@kenegdo.app', 'shared@kenegdo.app', 'cloudflare', 'general', 'routing', '2026-01-01'),
      ('inbox-lilmodlabs-yehuda', 'proj-lilmodlabs', 'Yehuda Lilmod Labs', 'yehuda@lilmodlabs.com', 'cloudflare', 'general', 'routing', '2026-01-01');
  `);

  const rawTo = [
    'From: Publisher <office@publisher.org>',
    'To: Yehuda Zahler <yehuda@lilmodlabs.com>',
    'Message-ID: <lilmod-1@publisher.org>',
    'Subject: Sefer OCR inquiry',
    'Date: Mon, 28 Dec 2026 12:00:00 +0000',
    '',
    'Can you digitize our volume?',
  ].join('\r\n');

  const resTo = await processInboundEmail(rawTo, 'office@publisher.org', 'shared@kenegdo.app', env);
  assert.equal(resTo.success, true);
  assert.equal(resTo.resolvedRecipient, 'yehuda@lilmodlabs.com');

  const threadRow = sql.prepare('SELECT project_id, inbox_id FROM threads').get() as any;
  assert.equal(threadRow.project_id, 'proj-lilmodlabs');
  assert.equal(threadRow.inbox_id, 'inbox-lilmodlabs-yehuda');

  const msgRow = sql.prepare('SELECT project_id, inbox_id, to_json FROM messages').get() as any;
  assert.equal(msgRow.project_id, 'proj-lilmodlabs');
  assert.equal(msgRow.inbox_id, 'inbox-lilmodlabs-yehuda');
  assert.ok(!String(msgRow.to_json).includes('shared@kenegdo.app'), 'relay address must not be injected into to_json');

  // Also works when yehuda@lilmodlabs.com is only in CC
  const rawCc = [
    'From: Binyomin <binyomin@lilmodlabs.com>',
    'To: Client <client@example.com>',
    'Cc: Yehuda <yehuda@lilmodlabs.com>',
    'Message-ID: <lilmod-cc-1@lilmodlabs.com>',
    'Subject: CC test',
    'Date: Mon, 28 Dec 2026 13:00:00 +0000',
    '',
    'Looping Yehuda in.',
  ].join('\r\n');

  const resCc = await processInboundEmail(rawCc, 'binyomin@lilmodlabs.com', 'shared@kenegdo.app', env);
  assert.equal(resCc.success, true);
  assert.equal(resCc.resolvedRecipient, 'yehuda@lilmodlabs.com');
  const ccMsg = sql.prepare("SELECT project_id, inbox_id, to_json FROM messages WHERE message_id = '<lilmod-cc-1@lilmodlabs.com>'").get() as any;
  assert.equal(ccMsg.project_id, 'proj-lilmodlabs');
  assert.equal(ccMsg.inbox_id, 'inbox-lilmodlabs-yehuda');
  assert.ok(!String(ccMsg.to_json).includes('shared@kenegdo.app'));
});

test('worker.email: swallows transient Gmail 421 backup rate-limit once email is safely stored in D1', async () => {
  const { sql, env } = createTestEnv({
    FORWARD_EMAIL: 'yehudazahler@gmail.com',
  });
  sql.exec(`
    INSERT INTO projects(id, name, created_at) VALUES ('proj-tset', 'The Self Esteem Trap', '2026-01-01');
    INSERT INTO inboxes(id, project_id, name, email, channel, role, receiving_mode, created_at) VALUES
      ('inbox-tset', 'proj-tset', 'Hello', 'hello@theselfesteemtrap.com', 'cloudflare', 'general', 'routing', '2026-01-01');
  `);

  const raw = [
    'From: Reader <reader@example.com>',
    'To: hello@theselfesteemtrap.com',
    'Message-ID: <tset-421@example.com>',
    'Subject: Loved the book',
    'Date: Mon, 28 Dec 2026 14:00:00 +0000',
    '',
    'Thank you!',
  ].join('\r\n');

  await assert.doesNotReject(
    worker.email(
      {
        raw,
        from: 'reader@example.com',
        to: 'hello@theselfesteemtrap.com',
        forward: async () => {
          throw new Error('could not send email: Temporary Unknown error: transient error (421): 4.7.28 Gmail has detected an unusual rate of unsolicited mail');
        },
      } as any,
      env,
      {} as any
    )
  );

  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM messages').get()!.n, 1);
  assert.equal(sql.prepare("SELECT delivery_error FROM inboxes WHERE id = 'inbox-tset'").get()!.delivery_error, null);
});

// =========================================================================
// 4. IMAP backup deduplication via X-ProjectInbox-Recipient (forwardedFor)
// =========================================================================

test('saveMailThreads: skips forwardedFor backup copy when RFC Message-ID exists elsewhere, and recovers when missing', async () => {
  const { sql, db } = createTestEnv();
  sql.exec(`
    INSERT INTO projects(id, name, created_at) VALUES
      ('proj-aizer', 'AIZER', '2026-01-01'),
      ('proj-rq', 'Refresh Queue', '2026-01-01');
    INSERT INTO inboxes(id, project_id, name, email, channel, role, receiving_mode, created_at) VALUES
      ('inbox-gmail', 'proj-aizer', 'Gmail Backup', 'aizerkenegdoapp@gmail.com', 'gmail', 'general', 'mailbox', '2026-01-01'),
      ('inbox-rq', 'proj-rq', 'RQ Hello', 'hello@refreshqueue.com', 'cloudflare', 'general', 'routing', '2026-01-01');
  `);

  // Primary direct copy already stored in Refresh Queue
  const directCopy: UnifiedThread = {
    id: 'inbound-thread-rq-1',
    projectId: 'proj-rq',
    inboxId: 'inbox-rq',
    channel: 'cloudflare',
    inboxRole: 'general',
    subject: 'Existing RQ message',
    snippet: 'Already delivered',
    participants: [{ name: 'User', address: 'user@example.com' }],
    lastMessageTimestamp: '2026-12-28T10:00:00Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [
      {
        id: 'inbound-msg-rq-1',
        threadId: 'inbound-thread-rq-1',
        inboxId: 'inbox-rq',
        projectId: 'proj-rq',
        channel: 'cloudflare',
        inboxRole: 'general',
        from: { name: 'User', address: 'user@example.com' },
        to: [{ name: 'RQ', address: 'hello@refreshqueue.com' }],
        subject: 'Existing RQ message',
        bodyText: 'Already delivered',
        timestamp: '2026-12-28T10:00:00Z',
        isOutgoing: false,
        messageId: '<already-in-rq@example.com>',
      },
    ],
  };
  await saveMailThreads(db, [directCopy]);

  // Now Gmail IMAP sync encounters the backup-forwarded duplicate AND a missed unique email for hello@refreshqueue.com
  const dupBackupFromImap: UnifiedThread = {
    id: 'imap-thread-dup-1',
    projectId: 'proj-aizer',
    inboxId: 'inbox-gmail',
    channel: 'gmail',
    inboxRole: 'general',
    subject: 'Existing RQ message',
    snippet: 'Already delivered',
    participants: [{ name: 'User', address: 'user@example.com' }],
    lastMessageTimestamp: '2026-12-28T10:00:05Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [
      {
        id: 'imap-msg-dup-1',
        threadId: 'imap-thread-dup-1',
        inboxId: 'inbox-gmail',
        projectId: 'proj-aizer',
        channel: 'gmail',
        inboxRole: 'general',
        from: { name: 'User', address: 'user@example.com' },
        to: [{ name: 'RQ', address: 'hello@refreshqueue.com' }],
        subject: 'Existing RQ message',
        bodyText: 'Already delivered',
        timestamp: '2026-12-28T10:00:05Z',
        isOutgoing: false,
        messageId: '<already-in-rq@example.com>',
        forwardedFor: 'hello@refreshqueue.com',
      },
    ],
  };

  const uniqueBackupFromImap: UnifiedThread = {
    id: 'imap-thread-recovered-1',
    projectId: 'proj-aizer',
    inboxId: 'inbox-gmail',
    channel: 'gmail',
    inboxRole: 'general',
    subject: 'Missed RQ message',
    snippet: 'Only reached backup',
    participants: [{ name: 'Lead', address: 'lead@example.com' }],
    lastMessageTimestamp: '2026-12-28T11:00:00Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [
      {
        id: 'imap-msg-recovered-1',
        threadId: 'imap-thread-recovered-1',
        inboxId: 'inbox-gmail',
        projectId: 'proj-aizer',
        channel: 'gmail',
        inboxRole: 'general',
        from: { name: 'Lead', address: 'lead@example.com' },
        to: [{ name: 'RQ', address: 'hello@refreshqueue.com' }],
        subject: 'Missed RQ message',
        bodyText: 'Only reached backup',
        timestamp: '2026-12-28T11:00:00Z',
        isOutgoing: false,
        messageId: '<missed-rq@example.com>',
        forwardedFor: 'hello@refreshqueue.com',
      },
    ],
  };

  await saveMailThreads(db, [dupBackupFromImap, uniqueBackupFromImap]);

  // Duplicate must NOT exist in proj-aizer
  const aizerCount = sql.prepare("SELECT COUNT(*) AS n FROM threads WHERE project_id = 'proj-aizer'").get()!.n;
  assert.equal(aizerCount, 0);

  // Recovered message must be filed into proj-rq / inbox-rq
  const rqThreads = sql.prepare("SELECT id, project_id, inbox_id FROM threads WHERE project_id = 'proj-rq' ORDER BY id").all() as any[];
  assert.equal(rqThreads.length, 2);
  assert.ok(rqThreads.every((t) => t.inbox_id === 'inbox-rq'));
});

// =========================================================================
// 5. Backend send, verify, threading headers, and inbox capabilities
// =========================================================================

test('POST /api/mail/send: sends passwordless zoho-routing & synthetic aliases via Cloudflare Email Sending with sanitized headers', async () => {
  const sentPayloads: any[] = [];
  const { sql, env } = createTestEnv({
    EMAIL: {
      send: async (payload: any) => {
        sentPayloads.push(payload);
        return { messageId: '<cf-sent-1@aizer.app>' };
      },
    },
  });

  sql.exec(`
    INSERT INTO projects(id, name, created_at) VALUES ('proj-aizer', 'AIZER', '2026-01-01');
    INSERT INTO inboxes(id, project_id, name, email, channel, role, receiving_mode, created_at) VALUES
      ('inbox-aizer-hello', 'proj-aizer', 'Aizer Hello', 'hello@aizer.app', 'zoho', 'general', 'routing', '2026-01-01');
  `);

  const cookie = await loginCookie(env);

  // 1) Passwordless channel='zoho' on CLOUDFLARE_SENDING_DOMAINS sends cleanly via env.EMAIL.send
  //    AND strips bogus non-RFC inReplyTo/references while capping oversized References under 1,800 bytes
  const longRefs = [
    'msg-out-12345', // non-RFC, should be dropped
    ...Array.from({ length: 60 }, (_, idx) => `<ref-${idx}-0123456789abcdef0123456789@example.com>`),
  ];

  const res1 = await worker.fetch(
    new Request('https://test/api/mail/send', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        inboxId: 'inbox-aizer-hello',
        email: 'hello@aizer.app',
        senderName: 'Yehuda\r\nInjected',
        to: 'user@example.com',
        subject: 'Hello from Aizer',
        text: '',
        html: '<p>Hi there!</p>',
        inReplyTo: 'msg-out-non-rfc',
        references: longRefs,
      }),
    }),
    env,
    {} as any
  );

  assert.equal(res1.status, 200);
  const body1 = (await res1.json()) as any;
  assert.equal(body1.success, true);
  assert.match(String(body1.messageId), /^msg-out-/);
  const storedMsg1 = sql.prepare('SELECT message_id FROM messages WHERE id = ?').get(body1.messageId) as any;
  assert.equal(storedMsg1?.message_id, '<cf-sent-1@aizer.app>');
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0].from, { email: 'hello@aizer.app', name: 'Yehuda Injected' });
  assert.equal(sentPayloads[0].headers?.['In-Reply-To'], undefined);
  assert.ok(sentPayloads[0].headers?.References, 'valid RFC references preserved');
  assert.ok(sentPayloads[0].headers.References.length <= 1800, 'References capped <= 1800 chars');
  assert.ok(!sentPayloads[0].headers.References.includes('msg-out-12345'));

  // 2) Synthetic sent-to-alias@aizer.app sends directly via env.EMAIL.send without needing a password
  const res2 = await worker.fetch(
    new Request('https://test/api/mail/send', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        inboxId: 'sent-to-vip@aizer.app',
        email: 'vip@aizer.app',
        to: 'client@example.com',
        subject: 'Alias reply',
        text: 'Replying from alias',
      }),
    }),
    env,
    {} as any
  );
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as any;
  assert.equal(body2.success, true);
  assert.match(String(body2.messageId), /^msg-out-/);
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[1].from, 'vip@aizer.app');
});

test('POST /api/mail/verify and GET /api/inboxes: support Resend sending-only key, Cloudflare sending, and hide routing Zoho IMAP noise', async (t) => {
  const { sql, env } = createTestEnv({
    EMAIL: { send: async () => ({ messageId: '<ok>' }) },
  });
  sql.exec(`
    INSERT INTO projects(id, name, created_at) VALUES
      ('proj-aizer', 'AIZER', '2026-01-01'),
      ('proj-lilmodlabs', 'Lilmod Labs', '2026-01-01');
    INSERT INTO inboxes(id, project_id, name, email, channel, role, receiving_mode, app_password, smtp_host, imap_host, created_at) VALUES
      ('inbox-aizer-admin', 'proj-aizer', 'Aizer Admin', 'admin@aizer.app', 'zoho', 'admin', 'routing', 'zoho-pw', 'smtp.zoho.com', 'imap.zoho.com', '2026-01-01'),
      ('inbox-aizer-hello', 'proj-aizer', 'Aizer Hello', 'hello@aizer.app', 'zoho', 'general', 'routing', NULL, 'smtp.zoho.com', 'imap.zoho.com', '2026-01-01'),
      ('inbox-lilmodlabs-yehuda', 'proj-lilmodlabs', 'Yehuda', 'yehuda@lilmodlabs.com', 'cloudflare', 'general', 'routing', 're_test_sending_only_key', 'smtp.resend.com', NULL, '2026-01-01');
    INSERT INTO mailbox_sync(inbox_id, error, lease_until) VALUES
      ('inbox-aizer-admin', 'Connect: You are yet to enable IMAP for your account. Please contact your administrator (Failure)', 9999999999999);
  `);

  const cookie = await loginCookie(env);

  // GET /api/inboxes returns accurate sendProvider, canServerSend, and suppresses Zoho IMAP-disabled noise on routing inbox
  const listRes = await worker.fetch(
    new Request('https://test/api/inboxes', { headers: { cookie } }),
    env,
    {} as any
  );
  assert.equal(listRes.status, 200);
  const { inboxes } = (await listRes.json()) as { inboxes: any[] };
  const admin = inboxes.find((i) => i.id === 'inbox-aizer-admin');
  const hello = inboxes.find((i) => i.id === 'inbox-aizer-hello');
  const lilmod = inboxes.find((i) => i.id === 'inbox-lilmodlabs-yehuda');

  assert.equal(admin.canServerSend, true);
  assert.equal(admin.sendProvider, 'smtp');
  assert.equal(admin.syncError, undefined, 'routing Zoho inbox hides irrelevant IMAP-disabled syncError');
  assert.equal(admin.errorDetail, undefined, 'routing Zoho inbox hides irrelevant IMAP-disabled errorDetail');

  assert.equal(hello.canServerSend, true);
  assert.equal(hello.sendProvider, 'cloudflare');

  assert.equal(lilmod.canServerSend, true);
  assert.equal(lilmod.sendProvider, 'resend');

  // POST /api/mail/verify accepts Resend sending-only API key (401 "restricted to only send emails")
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(
      JSON.stringify({ statusCode: 401, name: 'restricted_api_key', message: 'This API key is restricted to only send emails' }),
      { status: 401, headers: { 'content-type': 'application/json' } }
    )
  );
  const resendVerify = await worker.fetch(
    new Request('https://test/api/mail/verify', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ inboxId: 'inbox-lilmodlabs-yehuda', email: 'yehuda@lilmodlabs.com' }),
    }),
    env,
    {} as any
  );
  assert.equal(resendVerify.status, 200);
  const resendBody = (await resendVerify.json()) as any;
  assert.equal(resendBody.success, true);
  assert.equal(resendBody.smtp.success, true);

  // POST /api/mail/verify accepts passwordless Cloudflare Email Sending inbox
  const cfVerify = await worker.fetch(
    new Request('https://test/api/mail/verify', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ inboxId: 'inbox-aizer-hello', email: 'hello@aizer.app' }),
    }),
    env,
    {} as any
  );
  assert.equal(cfVerify.status, 200);
  const cfBody = (await cfVerify.json()) as any;
  assert.equal(cfBody.success, true);
  assert.equal(cfBody.smtp.success, true);
});

// =========================================================================
// 6. IMAP sync eligibility & Zoho host helpers
// =========================================================================

test('isImapSyncEligible skips Resend keys and pure Cloudflare routing inboxes; Zoho host fallback helpers work', async () => {
  assert.equal(
    isImapSyncEligible({ id: '1', channel: 'cloudflare', smtp_host: 'smtp.resend.com', app_password: 're_abc123' }),
    false
  );
  assert.equal(
    isImapSyncEligible({ id: '2', channel: 'cloudflare', imap_host: null, app_password: 'some-secret' }),
    false
  );
  assert.equal(
    isImapSyncEligible({ id: '3', channel: 'gmail', imap_host: 'imap.gmail.com', app_password: 'real-app-password' }),
    true
  );

  // syncMailbox returns clean success without touching D1 or IMAP for Resend accounts
  const { db } = createTestEnv();
  let imapCalled = false;
  const res = await syncMailbox(
    db,
    { id: 'inbox-lilmod', channel: 'cloudflare', smtp_host: 'smtp.resend.com', app_password: 're_key' },
    [],
    (() => {
      imapCalled = true;
      throw new Error('should not connect to IMAP');
    }) as any
  );
  assert.equal(res.success, true);
  assert.equal(imapCalled, false);

  assert.equal(failureBackoffMs('Connect: Your account is blocked'), PERMANENT_FAILURE_BACKOFF_MS);
  assert.equal(alternateZohoSmtpHost('smtppro.zoho.com'), 'smtp.zoho.com');
  assert.equal(alternateZohoSmtpHost('smtp.zoho.com'), 'smtppro.zoho.com');
  assert.equal(alternateZohoImapHost('imappro.zoho.com'), 'imap.zoho.com');
  assert.equal(alternateZohoImapHost('imap.zoho.com'), 'imappro.zoho.com');
  assert.equal(alternateZohoSmtpHost('smtp.gmail.com'), null);
  assert.equal(isZohoHostMismatchError({ responseText: '554 5.7.8 Access Restricted' }), true);
  assert.equal(
    isZohoHostMismatchError({ message: 'The server details you are using seems incorrect. Check zoho-mail-server-details' }),
    true
  );
});

// =========================================================================
// 7. One-click Resync & Auto-Repair endpoint (/api/mail/resync & PUT /api/inboxes/:id)
// =========================================================================

test('POST /api/mail/resync and PUT /api/inboxes/:id clear stale errors, repair routing/Resend accounts, and verify cleanly', async (t) => {
  const { sql, env } = createTestEnv({
    EMAIL: { send: async () => ({ messageId: '<ok>' }) },
  });
  sql.exec(`
    INSERT INTO projects(id, name, created_at) VALUES
      ('proj-rq', 'Refresh Queue', '2026-01-01'),
      ('proj-lilmodlabs', 'Lilmod Labs', '2026-01-01');
    INSERT INTO inboxes(id, project_id, name, email, channel, role, status, receiving_mode, delivery_error, app_password, smtp_host, created_at) VALUES
      ('inbox-rq-hello', 'proj-rq', 'RQ Hello', 'hello@refreshqueue.com', 'cloudflare', 'general', 'error', 'routing', 'transient 421 error', NULL, NULL, '2026-01-01'),
      ('inbox-lilmod-yehuda', 'proj-lilmodlabs', 'Yehuda', 'yehuda@lilmodlabs.com', 'cloudflare', 'general', 'error', 'routing', 'stale error', 're_test_key_123', 'smtp.resend.com', '2026-01-01');
    INSERT INTO mailbox_sync(inbox_id, error, lease_until) VALUES
      ('inbox-lilmod-yehuda', 'Connect: Invalid credentials (Failure)', 9999999999999);
  `);

  const cookie = await loginCookie(env);

  t.mock.method(globalThis, 'fetch', async () =>
    new Response(
      JSON.stringify({ statusCode: 401, name: 'restricted_api_key', message: 'This API key is restricted to only send emails' }),
      { status: 401, headers: { 'content-type': 'application/json' } }
    )
  );

  // Full resync & repair fixes both broken accounts
  const resyncRes = await worker.fetch(
    new Request('https://test/api/mail/resync', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ repair: true }),
    }),
    env,
    {} as any
  );
  assert.equal(resyncRes.status, 200);
  const resyncBody = (await resyncRes.json()) as any;
  assert.equal(resyncBody.success, true);
  assert.equal(resyncBody.total, 2);
  assert.equal(resyncBody.healthy, 2);
  assert.equal(resyncBody.repaired, 2);
  assert.deepEqual(resyncBody.failures, []);

  // Verify D1 state is clean after resync
  const rqRow = sql.prepare("SELECT status, delivery_error FROM inboxes WHERE id = 'inbox-rq-hello'").get() as any;
  assert.equal(rqRow.status, 'connected');
  assert.equal(rqRow.delivery_error, null);

  const lilmodSync = sql.prepare("SELECT error, lease_until FROM mailbox_sync WHERE inbox_id = 'inbox-lilmod-yehuda'").get() as any;
  assert.equal(lilmodSync.error, null);
  assert.equal(lilmodSync.lease_until, 0);

  // Calling /api/mail/fetch on a routing inbox returns clean 200 instead of 400
  const fetchRouting = await worker.fetch(
    new Request('https://test/api/mail/fetch', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ inboxId: 'inbox-rq-hello', force: true }),
    }),
    env,
    {} as any
  );
  assert.equal(fetchRouting.status, 200);
  assert.equal(((await fetchRouting.json()) as any).success, true);

  // Updating connection settings via PUT /api/inboxes/:id resets status, delivery_error, and mailbox_sync backoff
  sql.exec("UPDATE inboxes SET status = 'error', delivery_error = 'old err' WHERE id = 'inbox-rq-hello'");
  sql.exec("INSERT OR REPLACE INTO mailbox_sync(inbox_id, error, lease_until) VALUES ('inbox-rq-hello', 'old sync err', 9999999999999)");
  const putRes = await worker.fetch(
    new Request('https://test/api/inboxes/inbox-rq-hello', {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ smtpHost: 'smtp.zoho.com' }),
    }),
    env,
    {} as any
  );
  assert.equal(putRes.status, 200);
  const rqAfterPut = sql.prepare("SELECT status, delivery_error FROM inboxes WHERE id = 'inbox-rq-hello'").get() as any;
  const rqSyncAfterPut = sql.prepare("SELECT error, lease_until FROM mailbox_sync WHERE inbox_id = 'inbox-rq-hello'").get() as any;
  assert.equal(rqAfterPut.status, 'connected');
  assert.equal(rqAfterPut.delivery_error, null);
  assert.equal(rqSyncAfterPut.error, null);
  assert.equal(rqSyncAfterPut.lease_until, 0);
});

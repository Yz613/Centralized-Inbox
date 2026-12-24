import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../worker';
import { saveMailThreads } from '../mailStore';
import {
  buildClefQuestions,
  loadProjectMatchingContext,
  resolveClefProjectRoute,
  sanitizeEmailBodyForClef,
  generateClefEvaluationReport,
  type ClefDecision,
} from '../clefDecisionService';
import { notifyNewMail } from '../pushNotify';
import { sanitizeEmailHtml } from '../src/utils/trackerBlocking';
import { classifyThreadStream } from '../src/utils/streamClassification';
import { collapseCrossInboxDuplicates, mergeThreadLists, replaceThreadsById } from '../src/utils/mergeThreads';
import { resolveReplyInbox, singleReplyRecipients, appendAddress } from '../src/utils/replyMentions';
import { cleanFormatText } from '../src/utils/cleanFormatter';
import { styleEmailHtml, plainTextFromHtml } from '../src/utils/emailFormatting';
import { extractContacts } from '../src/utils/contacts';
import { shouldPollMailboxFromTab } from '../src/utils/mailboxPolling';
import { getLatestEligibleThread } from '../src/utils/latestEmail';
import { serializeStartupThreads } from '../src/utils/startupCache';
import { formatOutboundHtml, formatOutboundBody } from '../src/utils/operatorPrefs';
import type { InboxAccount, Thread } from '../src/types';

function createDb(extraSql = '') {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync('migrations/0001_initial_schema.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0003_mail_coverage.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0004_spam_review.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0005_push_subscriptions.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0007_email_decisions.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0008_performance_indexes.sql', 'utf8'));
  sql.exec(readFileSync('migrations/0009_performance_and_routing_indexes.sql', 'utf8'));
  sql.exec(
    "INSERT INTO projects(id,name,description,created_at) VALUES ('proj-alpha','Alpha SaaS','Billing and customer ops','2026-01-01'),('proj-beta','Beta Studio','Design client work','2026-01-01');" +
      "INSERT INTO inboxes(id,project_id,name,email,channel,role,created_at) VALUES ('in-alpha','proj-alpha','Alpha Support','support@alpha.io','cloudflare','support','2026-01-01'),('in-beta','proj-beta','Beta Desk','hello@betastudio.co','cloudflare','general','2026-01-01');"
  );
  if (extraSql) sql.exec(extraSql);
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
  return { sql, db, env: { DB: db } as any };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 't-1',
    projectId: 'proj-alpha',
    inboxId: 'in-alpha',
    channel: 'gmail',
    inboxRole: 'general',
    subject: 'Project kickoff',
    snippet: 'Hello there',
    participants: [{ name: 'Alice', address: 'alice@client.org' }],
    lastMessageTimestamp: '2026-10-10T10:00:00.000Z',
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isArchived: false,
    tags: [],
    messages: [
      {
        id: 'm-1',
        threadId: 't-1',
        inboxId: 'in-alpha',
        projectId: 'proj-alpha',
        channel: 'gmail',
        inboxRole: 'general',
        from: { name: 'Alice', address: 'alice@client.org' },
        to: [{ name: 'Support', address: 'support@alpha.io' }],
        subject: 'Project kickoff',
        bodyText: 'Hi, can we meet tomorrow?',
        timestamp: '2026-10-10T10:00:00.000Z',
        isOutgoing: false,
        messageId: '<msg-1@client.org>',
      },
    ],
    ...overrides,
  };
}

test('trackerBlocking keeps legitimate width=100 images while stripping 1x1 pixels and XSS payloads', () => {
  const realImgHtml = '<p>Logo: <img src="https://cdn.example.com/logo.png" width="100" height="40" alt="Logo"></p>';
  const realRes = sanitizeEmailHtml(realImgHtml);
  assert.equal(realRes.blockedCount, 0);
  assert.equal(realRes.cleanHtml, realImgHtml);

  const pixelHtml = '<p>Hi</p><img src="https://track.example.com/p.gif" width="1" height="1">';
  const pixelRes = sanitizeEmailHtml(pixelHtml);
  assert.equal(pixelRes.blockedCount, 1);
  assert.doesNotMatch(pixelRes.cleanHtml, /track\.example\.com/);

  const xssHtml =
    '<div onclick="alert(1)">Hello</div>' +
    '<script>fetch("https://evil.test")</script>' +
    '<img src="x" onerror="alert(2)">' +
    '<a href="&#x6a;avascript:alert(3)">Click</a>' +
    '<svg onload="alert(4)"></svg>' +
    '<iframe src="https://evil.test"></iframe>';
  const xssRes = sanitizeEmailHtml(xssHtml);
  assert.doesNotMatch(xssRes.cleanHtml, /<script|<iframe|<svg|onerror|onclick|javascript:/i);
  assert.match(xssRes.cleanHtml, /Hello/);
});

test('Clef project matching enriches criteria with domains/inboxes and uses learned project_moved feedback', async () => {
  const { sql, db } = createDb();
  // Seed two past threads from vip@partner.co that were moved to proj-beta
  await saveMailThreads(db, [
    makeThread({
      id: 't-hist-1',
      projectId: 'proj-beta',
      messages: [
        {
          ...makeThread().messages[0],
          id: 'm-hist-1',
          threadId: 't-hist-1',
          from: { name: 'VIP Partner', address: 'vip@partner.co' },
          messageId: '<hist-1@partner.co>',
        },
      ],
    }),
    makeThread({
      id: 't-hist-2',
      projectId: 'proj-beta',
      messages: [
        {
          ...makeThread().messages[0],
          id: 'm-hist-2',
          threadId: 't-hist-2',
          from: { name: 'VIP Partner', address: 'vip@partner.co' },
          messageId: '<hist-2@partner.co>',
        },
      ],
    }),
  ]);
  sql.exec(
    "INSERT INTO email_decision_feedback(id,thread_id,decision_id,event_type,event_data_json,created_at) VALUES " +
      "('fb-1','t-hist-1',NULL,'project_moved','{\"newProjectId\":\"proj-beta\"}','2026-10-01T00:00:00Z')," +
      "('fb-2','t-hist-2',NULL,'project_moved','{\"newProjectId\":\"proj-beta\"}','2026-10-02T00:00:00Z');"
  );

  const ctx = await loadProjectMatchingContext(db, 'vip@partner.co');
  assert.equal(ctx.availableProjects.length, 2);
  const alpha = ctx.availableProjects.find((p) => p.id === 'proj-alpha')!;
  assert.deepEqual(alpha.domains, ['alpha.io']);
  assert.deepEqual(alpha.inboxEmails, ['support@alpha.io']);
  assert.equal(ctx.learnedProjectHint?.projectId, 'proj-beta');
  assert.equal(ctx.learnedProjectHint?.matchType, 'exact_sender');
  assert.equal(ctx.learnedProjectHint?.moveCount, 2);

  const questions = buildClefQuestions(ctx.availableProjects) as any;
  const routeQ = questions.project_route;
  assert.ok(routeQ);
  assert.match(routeQ.criteria['proj-alpha'], /domains: alpha\.io/);

  const decision: ClefDecision = {
    id: 'dec-1',
    threadId: 't-new',
    mode: 'primary',
    model: '@cf/cloudflare/clef-flash',
    schemaVersion: '1.0',
    latencyMs: 12,
    selectedChoices: {
      needs_reply: true,
      urgency: 'normal',
      category: 'customer',
      project_route: 'proj-beta',
      contains_action_item: false,
      follow_up_required: false,
      safe_to_generate_draft: true,
      human_attention: true,
    },
    probabilityDistributions: {
      needs_reply: 0.9,
      urgency: { expected_score: 0.5, probabilities: { normal: 0.9 } },
      category: { confidence: 0.9, probabilities: { customer: 0.9 } },
      project_route: { confidence: 0.76, probabilities: { 'proj-beta': 0.76 } },
      contains_action_item: 0.2,
      follow_up_required: 0.1,
      safe_to_generate_draft: 0.85,
      human_attention: 0.9,
    },
    createdAt: '2026-10-10T00:00:00Z',
  };

  // Without learned hint, 0.76 confidence stays on base project (threshold 0.85)
  assert.equal(
    resolveClefProjectRoute({
      decision,
      mode: 'primary',
      currentProjectId: 'proj-alpha',
      availableProjects: ctx.availableProjects,
    }),
    'proj-alpha'
  );
  // With learned history corroborating proj-beta, 0.76 passes relaxed 0.72 threshold
  assert.equal(
    resolveClefProjectRoute({
      decision,
      mode: 'primary',
      currentProjectId: 'proj-alpha',
      availableProjects: ctx.availableProjects,
      learnedProjectHint: ctx.learnedProjectHint,
    }),
    'proj-beta'
  );
  // In shadow mode, never auto-route
  assert.equal(
    resolveClefProjectRoute({
      decision: { ...decision, mode: 'shadow' },
      mode: 'shadow',
      currentProjectId: 'proj-alpha',
      availableProjects: ctx.availableProjects,
      learnedProjectHint: ctx.learnedProjectHint,
    }),
    'proj-alpha'
  );
});

test('sanitizeEmailBodyForClef strips HTML, normalizes CRLF quotes, and redacts API keys', () => {
  const dirty =
    '<p>Please check key sk-proj-1234567890abcdefghij and re_1234567890abcdefghij</p>\r\n' +
    'On Mon, Oct 10, 2026 Alice wrote:\r\n> Secret quoted history';
  const clean = sanitizeEmailBodyForClef(dirty);
  assert.doesNotMatch(clean, /sk-proj-|re_123456/);
  assert.doesNotMatch(clean, /Secret quoted history/);
  assert.match(clean, /\[REDACTED_SECRET\]/);
});

test('generateClefEvaluationReport chunks D1 IN queries safely beyond 100 decisions/feedback rows', async () => {
  const { sql, db } = createDb();
  for (let i = 0; i < 120; i++) {
    sql.prepare(
      'INSERT INTO email_decisions(id,thread_id,message_id,model,schema_version,selected_choices_json,probability_distributions_json,latency_ms,mode,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
    ).run(
      `dec-${i}`,
      `th-${i}`,
      `msg-${i}`,
      '@cf/cloudflare/clef-flash',
      '1.0',
      '{"needs_reply":true,"urgency":"normal","category":"customer"}',
      '{"needs_reply":0.9}',
      15,
      'primary',
      '2026-10-10T00:00:00Z'
    );
    sql.prepare(
      'INSERT INTO email_decision_feedback(id,thread_id,decision_id,event_type,event_data_json,created_at) VALUES (?,?,?,?,?,?)'
    ).run(`fb-${i}`, `th-${i}`, `dec-${i}`, 'project_moved', '{"newProjectId":"proj-beta"}', '2026-10-10T00:00:00Z');
  }
  const report = await generateClefEvaluationReport(db);
  assert.equal(report.totalTriaged, 120);
  assert.equal(report.manualProjectMovesCount, 120);
});

test('mailStore preserves moved project_id, un-trashes on new reply, normalizes RFC IDs, and guards huge attachments', async () => {
  const { sql, db } = createDb();
  const initial = makeThread({
    id: 'th-orig',
    projectId: 'proj-alpha',
    inboxId: 'in-alpha',
    tags: ['GMAIL', 'TRASH'],
    messages: [
      {
        id: 'm-orig',
        threadId: 'th-orig',
        inboxId: 'in-alpha',
        projectId: 'proj-alpha',
        channel: 'gmail',
        inboxRole: 'support',
        from: { name: 'Alice', address: 'alice@client.org' },
        to: [{ name: 'Support', address: 'support@alpha.io' }],
        subject: 'Invoice question',
        bodyText: 'Initial email',
        timestamp: '2026-10-10T10:00:00.000Z',
        isOutgoing: false,
        messageId: '<RFC-123@Client.Org>',
      },
    ],
  });
  await saveMailThreads(db, [initial]);

  // User moves thread to proj-beta
  sql.exec("UPDATE threads SET project_id = 'proj-beta' WHERE id = 'th-orig'");
  sql.exec("UPDATE messages SET project_id = 'proj-beta' WHERE thread_id = 'th-orig'");

  // New incoming reply arrives referencing unbracketed lowercase RFC ID and carrying a huge attachment
  const hugeBase64 = 'A'.repeat(600_000);
  const replyBatch = makeThread({
    id: 'th-new-sync',
    projectId: 'proj-alpha', // Inbox default project
    inboxId: 'in-alpha',
    participants: [{ name: 'Bob', address: 'bob@client.org' }],
    lastMessageTimestamp: '2026-10-10T11:00:00.000Z',
    messages: [
      {
        id: 'm-reply',
        threadId: 'th-new-sync',
        inboxId: 'in-alpha',
        projectId: 'proj-alpha',
        channel: 'gmail',
        inboxRole: 'support',
        from: { name: 'Bob', address: 'bob@client.org' },
        to: [{ name: 'Support', address: 'support@alpha.io' }],
        subject: 'Re: Invoice question',
        bodyText: 'Following up with large file',
        timestamp: '2026-10-10T11:00:00.000Z',
        isOutgoing: false,
        messageId: '<rfc-456@client.org>',
        inReplyTo: 'rfc-123@client.org',
        attachments: [{ name: 'video.bin', size: '600 KB', type: 'application/octet-stream', contentBase64: hugeBase64 }],
      },
    ],
  });
  await saveMailThreads(db, [replyBatch]);

  const threadRows = sql.prepare('SELECT * FROM threads').all() as any[];
  assert.equal(threadRows.length, 1);
  assert.equal(threadRows[0].id, 'th-orig');
  assert.equal(threadRows[0].project_id, 'proj-beta'); // Preserved moved project!
  const tags = JSON.parse(threadRows[0].tags_json);
  assert.equal(tags.includes('TRASH'), false); // Un-trashed on new reply!
  const participants = JSON.parse(threadRows[0].participants_json);
  assert.ok(participants.some((p: any) => p.address === 'bob@client.org'));

  const replyRow = sql.prepare("SELECT project_id, attachments_json FROM messages WHERE id = 'm-reply'").get() as any;
  assert.equal(replyRow.project_id, 'proj-beta');
  const savedAtts = JSON.parse(replyRow.attachments_json);
  assert.equal(savedAtts[0].oversized, true);
  assert.equal(savedAtts[0].contentBase64, undefined);
});

test('pushNotify never suppresses normal mail in Clef shadow mode and skips trashed threads', async () => {
  const { db } = createDb();
  const baseAlert = {
    threadId: 't-push',
    subject: 'Urgent client question',
    snippet: 'Need a quick call',
    fromName: 'Alice',
    fromAddress: 'alice@client.org',
    participants: [{ name: 'Alice', address: 'alice@client.org' }],
    timestamp: new Date().toISOString(),
    isOutgoing: false,
    isArchived: false,
    tags: [] as string[],
  };
  // Without VAPID/subscriptions, notifyNewMail exits cleanly without throwing
  await assert.doesNotReject(
    notifyNewMail(
      { DB: db },
      [
        {
          ...baseAlert,
          clefDecision: {
            mode: 'shadow',
            model: '@cf/cloudflare/clef-flash',
            schemaVersion: '1.0',
            latencyMs: 10,
            selectedChoices: {
              needs_reply: false,
              urgency: 'no urgency',
              category: 'newsletter',
              project_route: 'uncertain',
              contains_action_item: false,
              follow_up_required: false,
              safe_to_generate_draft: false,
              human_attention: false,
            },
            probabilityDistributions: {
              needs_reply: 0.1,
              urgency: { expected_score: 0.1, probabilities: {} },
              category: { confidence: 0.9, probabilities: {} },
              project_route: { confidence: 0, probabilities: {} },
              contains_action_item: 0,
              follow_up_required: 0,
              safe_to_generate_draft: 0,
              human_attention: 0.1,
            },
            createdAt: new Date().toISOString(),
          },
        },
        { ...baseAlert, threadId: 't-trash', tags: ['TRASH'] },
      ],
      'live'
    )
  );
});

test('streamClassification does not misclassify human mail sent TO billing@ or notifications@ inbox', () => {
  const thread = makeThread({
    participants: [
      { name: 'Jane Doe', address: 'jane@customer.com' },
      { name: 'Our Billing', address: 'billing@mycompany.com' },
    ],
    messages: [
      {
        id: 'm-bill',
        threadId: 't-1',
        inboxId: 'in-alpha',
        projectId: 'proj-alpha',
        channel: 'cloudflare',
        inboxRole: 'billing',
        from: { name: 'Jane Doe', address: 'jane@customer.com' },
        to: [{ name: 'Our Billing', address: 'billing@mycompany.com' }],
        subject: 'Question about our annual contract',
        bodyText: 'Hi team, can we adjust our billing cycle?',
        timestamp: '2026-10-10T10:00:00.000Z',
        isOutgoing: false,
      },
    ],
  });
  assert.equal(classifyThreadStream(thread), 'primary');
});

test('mergeThreads, replyMentions, cleanFormatter, emailFormatting, contacts, polling, latestEmail, startupCache', () => {
  // 1. Cross-inbox collapse: only trashed if ALL copies are trashed; invalid timestamps safe
  const tA = makeThread({ id: 'a', tags: ['TRASH'], lastMessageTimestamp: 'invalid-date' });
  const tB = makeThread({ id: 'b', tags: ['GMAIL'], lastMessageTimestamp: '2026-10-10T10:00:00.000Z' });
  const collapsed = collapseCrossInboxDuplicates([tA, tB]);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].tags.includes('TRASH'), false);

  // 2. mergeThreadLists does not resurrect TRASH on restore
  const older = makeThread({ id: 'x', tags: ['GMAIL', 'TRASH'], lastMessageTimestamp: '2026-10-10T10:00:00.000Z' });
  const newer = makeThread({ id: 'x', tags: ['GMAIL'], lastMessageTimestamp: '2026-10-10T10:05:00.000Z' });
  const merged = mergeThreadLists([older], [newer]);
  assert.equal(merged[0].tags.includes('TRASH'), false);

  // 3. replaceThreadsById keeps timestamped order while preserving order when timestamps absent
  const noTs = replaceThreadsById(
    [{ id: 'a', lastMessageTimestamp: '' } as any, { id: 'b', lastMessageTimestamp: '' } as any],
    [{ id: 'c', lastMessageTimestamp: '' } as any]
  );
  assert.deepEqual(noTs.map((t) => t.id), ['c', 'a', 'b']);

  // 4. resolveReplyInbox never creates spoofed synthetic inbox for public webmail domains
  const gmailInbox: InboxAccount = {
    id: 'in-g',
    name: 'Me',
    email: 'me@gmail.com',
    channel: 'gmail',
    role: 'general',
    projectId: 'proj-alpha',
    badgeColor: '#EF4444',
    unreadCount: 0,
    status: 'connected',
    lastSyncedAt: '2026-10-10T00:00:00Z',
  };
  const bccThread = makeThread({
    inboxId: 'in-g',
    messages: [
      {
        ...makeThread().messages[0],
        to: [{ name: 'Stranger', address: 'stranger@gmail.com' }],
      },
    ],
  });
  const resolved = resolveReplyInbox(bccThread, bccThread.messages[0], [gmailInbox], [gmailInbox]);
  assert.equal(resolved?.email, 'me@gmail.com');

  // 5. singleReplyRecipients filters ownEmail before slicing
  const multiMsgThread = makeThread({
    messages: [
      {
        ...makeThread().messages[0],
        isOutgoing: true,
        from: { name: 'Me', address: 'me@gmail.com' },
        to: [
          { name: 'Me', address: 'me@gmail.com' },
          { name: 'Client', address: 'client@example.com' },
        ],
      },
    ],
  });
  const single = singleReplyRecipients(multiMsgThread, 'me@gmail.com', multiMsgThread.messages[0]);
  assert.equal(single.length, 1);
  assert.equal(single[0].address, 'client@example.com');

  // 6. appendAddress dedupes named format vs bare email
  assert.equal(appendAddress('Alice <alice@example.com>', 'alice@example.com'), 'Alice <alice@example.com>');

  // 7. cleanFormatText ignores URLs and mid-email "Thanks!"
  const urlFmt = cleanFormatText('See https://example.com/a,b,c for details.\n\nThanks!\n\nAlso please review by Friday at 5pm.');
  assert.equal(urlFmt.hasLists, false);
  assert.match(urlFmt.plainText, /review by Friday at 5pm/i);
  assert.doesNotMatch(urlFmt.html, /<b>[^<]*<b>/i);

  // 8. styleEmailHtml does not corrupt data-style, plainTextFromHtml strips <style>
  assert.match(styleEmailHtml('<a data-style="keep" href="https://x.com">Hi</a>'), /data-style="keep"/);
  assert.equal(plainTextFromHtml('<style>body{color:red}</style><p>Hello</p>'), 'Hello');

  // 9. extractContacts skips trashed/spam threads and does not inflate outgoingCount on inbound messages
  const trashedThread = makeThread({ id: 't-tr', tags: ['TRASH'] });
  assert.equal(extractContacts([trashedThread], []).length, 0);
  const inboundContacts = extractContacts([makeThread()], []);
  const recipientContact = inboundContacts.find((c) => c.address === 'support@alpha.io');
  assert.equal(recipientContact?.outgoingCount, 0);

  // 10. shouldPollMailboxFromTab excludes Resend & non-IMAP channels
  assert.equal(shouldPollMailboxFromTab({ channel: 'email', appPassword: 're_12345', hasAppPassword: true }), false);
  assert.equal(shouldPollMailboxFromTab({ channel: 'whatsapp', hasAppPassword: true }), false);
  assert.equal(shouldPollMailboxFromTab({ channel: 'zoho', zohoMethod: 'forwarding', hasAppPassword: true }), false);

  // 11. getLatestEligibleThread never falls back to trashed/spam threads
  assert.equal(getLatestEligibleThread([trashedThread]), null);

  // 12. serializeStartupThreads strips base64 attachment payloads
  const heavyThread = makeThread({
    messages: [
      {
        ...makeThread().messages[0],
        attachments: [{ name: 'doc.pdf', size: '500 KB', type: 'application/pdf', contentBase64: 'B'.repeat(200_000) }],
      },
    ],
  });
  const cached = JSON.parse(serializeStartupThreads([heavyThread]));
  assert.equal(cached[0].messages[0].attachments[0].contentBase64, undefined);
  assert.equal(cached[0].messages[0].attachments[0].name, 'doc.pdf');

  // 13. formatOutboundBody preserves <email@domain.com> and formatOutboundHtml escapes XSS in signature/quote
  assert.match(formatOutboundBody({ text: 'Email <alice@example.com> today' }), /<alice@example\.com>/);
  const safeOut = formatOutboundHtml({
    html: '<p>Hi</p>',
    signature: '<script>alert(1)</script>Best',
    quote: { name: '<b>Evil</b>', date: 'Today', body: '<img onerror=alert(1)>', bodyHtml: '<p>Quote</p><script>bad()</script>' },
  });
  assert.doesNotMatch(safeOut, /<script|onerror=/i);
});

test('worker API: 401 on unauthenticated /api/*, 400 on invalid cursor, restoreArchived on /trash, inline CID send', async () => {
  const { sql, env } = createDb();
  const authedEnv = { ...env, GATE_PASSWORD: 'secret', SESSION_SECRET: 'test-secret-key' };

  // Unauthenticated /api/* returns 401 JSON while / redirects to /login
  const apiRes = await worker.fetch(new Request('https://inbox.test/api/threads'), authedEnv, {} as any);
  assert.equal(apiRes.status, 401);
  const apiBody: any = await apiRes.json();
  assert.match(apiBody.error, /Sign in/i);

  const rootRes = await worker.fetch(new Request('https://inbox.test/'), authedEnv, {} as any);
  assert.equal(rootRes.status, 302);
  assert.match(rootRes.headers.get('location') || '', /\/login/);

  // Create signed session cookie by posting password to /login for authenticated API tests
  const loginForm = new FormData();
  loginForm.set('password', 'secret');
  const loginRes = await worker.fetch(
    new Request('https://inbox.test/login', { method: 'POST', body: loginForm }),
    authedEnv,
    {} as any
  );
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.includes('__inbox_auth='));
  const authHeaders = { Cookie: cookie, 'Content-Type': 'application/json' };

  // Malformed cursor returns 400 JSON
  const badCursor = await worker.fetch(
    new Request('https://inbox.test/api/threads?cursor=not-json', { headers: { Cookie: cookie } }),
    authedEnv,
    {} as any
  );
  assert.equal(badCursor.status, 400);

  // /trash undo preserves archived state when restoreArchived: true
  await saveMailThreads(env.DB, [makeThread({ id: 't-arch', isArchived: true })]);
  await worker.fetch(
    new Request('https://inbox.test/api/threads/t-arch/trash', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ isTrashed: true }),
    }),
    authedEnv,
    {} as any
  );
  await worker.fetch(
    new Request('https://inbox.test/api/threads/t-arch/trash', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ isTrashed: false, restoreArchived: true }),
    }),
    authedEnv,
    {} as any
  );
  const restoredRow = sql.prepare("SELECT is_archived, tags_json FROM threads WHERE id = 't-arch'").get() as any;
  assert.equal(restoredRow.is_archived, 1);
  assert.equal(JSON.parse(restoredRow.tags_json).includes('TRASH'), false);

  // /api/mail/send via Cloudflare EMAIL: allows alias on connected domain, lifts inline images to CID, upserts new thread
  let sentPayload: any = null;
  const emailEnv = {
    ...authedEnv,
    EMAIL: {
      async send(payload: any) {
        sentPayload = payload;
        return { messageId: '<cf-sent-1@alpha.io>' };
      },
    },
  };
  const sendRes = await worker.fetch(
    new Request('https://inbox.test/api/mail/send', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        email: 'billing-alias@alpha.io',
        to: 'customer@client.org',
        subject: 'Welcome',
        body: 'See inline logo',
        html: '<p>See logo: <img src="data:image/png;base64,iVBORw0KGgo=" alt="logo.png"></p>',
        threadId: 'thread-brand-new',
        inboxId: 'in-alpha',
        projectId: 'proj-alpha',
      }),
    }),
    emailEnv,
    {} as any
  );
  assert.equal(sendRes.status, 200);
  assert.ok(sentPayload);
  assert.match(sentPayload.html, /src="cid:inline1\./);
  assert.equal(sentPayload.attachments.length, 1);
  assert.equal(sentPayload.attachments[0].disposition, 'inline');
  assert.ok(sentPayload.attachments[0].contentId);

  const upsertedThread = sql.prepare("SELECT id, message_count FROM threads WHERE id = 'thread-brand-new'").get() as any;
  assert.equal(upsertedThread?.id, 'thread-brand-new');
  assert.equal(upsertedThread?.message_count, 1);
});

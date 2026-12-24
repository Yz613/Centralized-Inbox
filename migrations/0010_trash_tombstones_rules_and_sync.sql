-- Migration 0010: Trash auto-purge timestamp, delete tombstones, deterministic routing rules,
-- server-side scheduled send, server-synced snooze/signatures/drafts, Gmail history cursor, and FTS5 search.

ALTER TABLE threads ADD COLUMN trashed_at TEXT;
ALTER TABLE threads ADD COLUMN snoozed_until TEXT;

ALTER TABLE inboxes ADD COLUMN signature TEXT;
ALTER TABLE inboxes ADD COLUMN gmail_history_id TEXT;
ALTER TABLE inboxes ADD COLUMN oauth_refresh_token_enc TEXT;
ALTER TABLE inboxes ADD COLUMN sync_actions_to_provider INTEGER DEFAULT 0;

CREATE TABLE IF NOT EXISTS deleted_messages (
  inbox_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  PRIMARY KEY (inbox_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_deleted_messages_deleted_at ON deleted_messages(deleted_at DESC);

CREATE TABLE IF NOT EXISTS routing_rules (
  id TEXT PRIMARY KEY,
  match_type TEXT NOT NULL, -- 'sender' | 'domain' | 'subject_contains' | 'recipient_alias'
  match_value TEXT NOT NULL,
  target_project_id TEXT NOT NULL,
  target_stream TEXT,       -- optional: 'primary' | 'feed' | 'paper_trail'
  auto_archive INTEGER DEFAULT 0,
  hit_count INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_routing_rules_lookup ON routing_rules(match_type, match_value);

CREATE TABLE IF NOT EXISTS scheduled_messages (
  id TEXT PRIMARY KEY,
  send_at TEXT NOT NULL,
  kind TEXT NOT NULL,       -- 'reply' | 'new'
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'sent' | 'failed'
  subject TEXT,
  to_label TEXT,
  preview TEXT,
  payload_json TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  last_error TEXT,
  attempt_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_scheduled_messages_due ON scheduled_messages(status, send_at ASC);

CREATE TABLE IF NOT EXISTS user_drafts (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,      -- 'reply' | 'compose'
  project_id TEXT,
  thread_id TEXT,
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_threads_trashed_at ON threads(trashed_at);
CREATE INDEX IF NOT EXISTS idx_threads_snoozed_until ON threads(snoozed_until);

CREATE VIRTUAL TABLE IF NOT EXISTS threads_fts USING fts5(
  thread_id UNINDEXED,
  subject,
  snippet,
  participants,
  body_text,
  tokenize='unicode61'
);

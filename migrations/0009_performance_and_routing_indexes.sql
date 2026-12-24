-- Migration 0009: Indexes for incremental revision polling, feedback-informed AI routing, and per-inbox lookups
CREATE INDEX IF NOT EXISTS idx_threads_updated_at ON threads(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_feedback_event_created ON email_decision_feedback(event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_inbox_timestamp ON messages(inbox_id, timestamp DESC);

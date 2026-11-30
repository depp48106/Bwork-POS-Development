-- Migration 019: Staff LINE Notification Group & One-Time Link Codes
-- Keeps staff notification destination strictly separate from customer booking messaging.

CREATE TABLE IF NOT EXISTS staff_line_link_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_group_id TEXT,
  used_group_name TEXT,
  webhook_event_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_staff_line_link_tokens_code
ON staff_line_link_tokens (code);

CREATE INDEX IF NOT EXISTS idx_staff_line_link_tokens_expires
ON staff_line_link_tokens (expires_at);

CREATE TABLE IF NOT EXISTS staff_line_notification_group (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'unlinked',
  confirmed_group_id TEXT,
  confirmed_group_name TEXT,
  confirmed_by TEXT,
  confirmed_at TEXT,
  pending_group_id TEXT,
  pending_group_name TEXT,
  pending_received_at TEXT,
  pending_code TEXT,
  updated_at TEXT NOT NULL
);

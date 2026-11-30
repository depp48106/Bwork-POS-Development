-- Migration 020: Scheduled Room PIN Activation in POS + Separate LINE Notification Tracking
-- Effective timestamps are stored as Bangkok wall-clock ISO strings (YYYY-MM-DDTHH:MM:00)

CREATE TABLE IF NOT EXISTS room_pin_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  room_name TEXT NOT NULL,
  pin_type TEXT NOT NULL DEFAULT 'general', -- 'general' (rooms.pin_code) | 'builtland' (rooms.builtland_pin_code)
  new_pin TEXT NOT NULL,
  effective_at TEXT NOT NULL,               -- Bangkok wall-clock ISO: YYYY-MM-DDTHH:MM:00
  status TEXT NOT NULL DEFAULT 'pending',   -- 'pending' | 'processing' | 'applied' | 'failed' | 'cancelled'
  applied_at TEXT,                          -- Actual execution timestamp (Bangkok wall-clock ISO)
  error_message TEXT,
  notification_status TEXT NOT NULL DEFAULT 'not_sent', -- 'not_sent' | 'sent' | 'failed' | 'skipped_unlinked'
  notification_sent_at TEXT,
  notification_error TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_room_pin_schedules_status_effective
ON room_pin_schedules (status, effective_at);

CREATE INDEX IF NOT EXISTS idx_room_pin_schedules_room_effective
ON room_pin_schedules (room_id, pin_type, effective_at);

-- Migration 021: Add batch_id to room_pin_schedules for multi-room scheduled PIN batches
-- Existing single-room schedules remain valid with batch_id = NULL.

ALTER TABLE room_pin_schedules ADD COLUMN batch_id TEXT;

CREATE INDEX IF NOT EXISTS idx_room_pin_schedules_batch_id
  ON room_pin_schedules (batch_id, id);

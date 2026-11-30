-- Migration 022: Add opaque random pin_version ID to room_pin_schedules
-- Keeps the same random version ID until new_pin actually changes, enabling delivery audit
-- without ever storing plaintext PIN or PIN-derived hashes in history/logs.
ALTER TABLE room_pin_schedules ADD COLUMN pin_version TEXT;

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generatePinVersionId,
  createRoomPinSchedule,
  updateRoomPinSchedule,
  processDueRoomPinSchedules,
  resolveEffectiveRoomPinDetailForBooking,
  resolveBookingRoomPins,
  recordDoorPinDeliveryHistory,
  checkPinScheduleImpact,
  checkPinScheduleImpactBatch
} from '../roomPinSchedules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function createComprehensiveMockDb({ rooms = [], bookings = [], bookingItems = [], schedules = [], history = [] } = {}) {
  const roomsList = rooms.map(r => ({ ...r }));
  const bookingsList = bookings.map(b => ({ ...b }));
  const itemsList = bookingItems.map(bi => ({ ...bi }));
  const schedulesList = schedules.map(s => ({ ...s }));
  const historyList = history.map(h => ({ ...h }));
  let schedSeq = schedulesList.reduce((m, s) => Math.max(m, s.id || 0), 0) + 1;
  let histSeq = historyList.reduce((m, h) => Math.max(m, h.id || 0), 0) + 1;

  return {
    _state: { roomsList, bookingsList, itemsList, schedulesList, historyList },
    prepare(sql) {
      const n = sql.replace(/\s+/g, ' ').trim();
      return {
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
        async run() {
          if (n.startsWith('CREATE TABLE') || n.startsWith('ALTER TABLE')) return { meta: { changes: 0 } };
          if (n.startsWith('INSERT INTO room_pin_schedules')) {
            const [batch_id, room_id, room_name, pin_type, new_pin, pin_version, effective_at, created_by, created_at, updated_at] = this.args;
            const id = schedSeq++;
            schedulesList.push({
              id, batch_id, room_id, room_name, pin_type, new_pin, pin_version, effective_at,
              status: 'pending', applied_at: null, error_message: null,
              notification_status: 'not_sent', notification_sent_at: null, notification_error: null,
              created_by, created_at, updated_at
            });
            return { meta: { changes: 1, last_row_id: id } };
          }
          if (n.startsWith('UPDATE room_pin_schedules SET new_pin = ?')) {
            const [new_pin, effective_at, pin_type, pin_version, updated_at, id] = this.args;
            const row = schedulesList.find(s => s.id === Number(id) && s.status === 'pending');
            if (!row) return { meta: { changes: 0 } };
            row.new_pin = new_pin;
            row.effective_at = effective_at;
            row.pin_type = pin_type;
            row.pin_version = pin_version;
            row.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }
          if (n.startsWith('INSERT INTO booking_history')) {
            const [booking_id, action, details, performed_by, created_at] = this.args;
            const id = histSeq++;
            historyList.push({ id, booking_id, action, details, performed_by, created_at });
            return { meta: { changes: 1, last_row_id: id } };
          }
          if (n.startsWith("UPDATE room_pin_schedules SET status = 'processing'")) {
            const [updatedAt, id] = this.args;
            const row = schedulesList.find(s => s.id === Number(id) && s.status === 'pending');
            if (!row) return { meta: { changes: 0 } };
            row.status = 'processing';
            row.updated_at = updatedAt;
            return { meta: { changes: 1 } };
          }
          if (n.startsWith("UPDATE room_pin_schedules SET status = 'applied'")) {
            const [appliedAt, updatedAt, id] = this.args;
            const row = schedulesList.find(s => s.id === Number(id) && ['pending', 'processing'].includes(s.status));
            if (!row) return { meta: { changes: 0 } };
            row.status = 'applied';
            row.applied_at = appliedAt;
            row.updated_at = updatedAt;
            return { meta: { changes: 1 } };
          }
          if (n.startsWith('UPDATE rooms SET pin_code = ?')) {
            const [pin, id] = this.args;
            const r = roomsList.find(x => x.id === Number(id));
            if (r) r.pin_code = pin;
            return { meta: { changes: r ? 1 : 0 } };
          }
          if (n.startsWith('UPDATE rooms SET builtland_pin_code = ?')) {
            const [pin, id] = this.args;
            const r = roomsList.find(x => x.id === Number(id));
            if (r) r.builtland_pin_code = pin;
            return { meta: { changes: r ? 1 : 0 } };
          }
          return { meta: { changes: 0 } };
        },
        async first() {
          if (n.startsWith('SELECT * FROM room_pin_schedules WHERE id = ?') || n.startsWith('SELECT id, new_pin, pin_version, updated_at FROM room_pin_schedules WHERE id = ?')) {
            return schedulesList.find(s => s.id === Number(this.args[0])) || null;
          }
          if (n.includes('FROM rooms WHERE id = ?')) {
            return roomsList.find(r => r.id === Number(this.args[0])) || null;
          }
          if (n.includes("FROM room_pin_schedules WHERE room_id = ? AND pin_type = ? AND status IN ('pending', 'failed')")) {
            const [roomId, pinType, startIso] = this.args;
            const hits = schedulesList
              .filter(s => s.room_id === Number(roomId) && s.pin_type === pinType && ['pending', 'failed'].includes(s.status) && s.effective_at <= startIso)
              .sort((a, b) => b.effective_at.localeCompare(a.effective_at) || b.id - a.id);
            return hits[0] || null;
          }
          if (n.includes("FROM room_pin_schedules WHERE room_id = ? AND pin_type = ? AND status = 'applied'")) {
            const [roomId, pinType, startIso] = this.args;
            const hits = schedulesList
              .filter(s => s.room_id === Number(roomId) && s.pin_type === pinType && s.status === 'applied' && s.effective_at <= startIso)
              .sort((a, b) => b.effective_at.localeCompare(a.effective_at) || b.id - a.id);
            return hits[0] || null;
          }
          if (n.includes("FROM room_pin_schedules WHERE room_id = ? AND pin_type = ? AND status = 'pending' AND effective_at = ?")) {
            const [roomId, pinType, effAt] = this.args;
            return schedulesList.find(s => s.room_id === Number(roomId) && s.pin_type === pinType && s.status === 'pending' && s.effective_at === effAt) || null;
          }
          return null;
        },
        async all() {
          if (n.includes('FROM booking_items bi JOIN bookings b')) {
            const [roomId, effIso] = this.args;
            const results = [];
            for (const bi of itemsList) {
              if (bi.room_id !== Number(roomId)) continue;
              if (bi.end_time.replace(' ', 'T') <= effIso) continue;
              const b = bookingsList.find(x => x.id === bi.booking_id);
              if (!b) continue;
              if (['cancelled', 'failed', 'rejected'].includes(b.payment_status)) continue;
              if (['cancelled', 'checked_out', 'completed'].includes(bi.checkin_status)) continue;
              results.push({
                booking_id: b.id,
                receipt_number: b.receipt_number,
                customer_name: b.customer_name,
                customer_type: b.customer_type,
                booking_pin: b.pin_code ?? null,
                line_user_id: b.line_user_id ?? null,
                start_time: bi.start_time,
                end_time: bi.end_time,
                item_pin: bi.pin_code ?? null
              });
            }
            return { results };
          }
          if (n.includes('FROM booking_history')) {
            const ids = new Set(this.args.map(Number));
            return {
              results: historyList
                .filter(h => ids.has(Number(h.booking_id)))
                .sort((a, b) => b.id - a.id)
            };
          }
          if (n.includes("FROM room_pin_schedules WHERE status = 'pending' AND effective_at <= ?")) {
            const [nowIso] = this.args;
            return {
              results: schedulesList
                .filter(s => s.status === 'pending' && s.effective_at <= nowIso)
                .sort((a, b) => a.effective_at.localeCompare(b.effective_at) || a.id - b.id)
            };
          }
          return { results: [] };
        }
      };
    }
  };
}

test('1. Booking before rotation, usage after rotation: send BEFORE and AFTER effective_at both resolve NEW PIN without overwriting booking.pin_code', async () => {
  const MOCK_OLD = '111111';
  const MOCK_NEW = '222222';
  const db = createComprehensiveMockDb({
    rooms: [{ id: 1, name: 'Pluto (201)', pin_code: MOCK_OLD, builtland_pin_code: null }],
    bookings: [{ id: 501, customer_type: 'general', payment_status: 'paid', pin_code: MOCK_OLD, line_user_id: 'U_MOCK' }],
    bookingItems: [{ id: 601, booking_id: 501, room_id: 1, room_name: 'Pluto (201)', room_pin_code: MOCK_OLD, start_time: '2026-12-01T15:00:00', end_time: '2026-12-01T16:00:00', pin_code: MOCK_OLD }]
  });

  const created = await createRoomPinSchedule(db, {
    roomId: 1, pinType: 'general', newPin: MOCK_NEW, effectiveAt: '2026-12-01T14:00:00', createdBy: 'admin'
  });
  assert.equal(created.ok, true);

  // Send BEFORE rotation (13:00 BKK = 06:00 UTC)
  const beforeRes = await resolveBookingRoomPins(db, db._state.bookingsList[0], db._state.itemsList, {
    nowMs: Date.parse('2026-12-01T06:00:00Z')
  });
  assert.equal(beforeRes.room_pins.length, 1);
  assert.equal(beforeRes.room_pins[0].pin_code, MOCK_NEW);
  assert.equal(beforeRes.room_pins[0].pin_source, 'scheduled_pending');
  assert.equal(beforeRes.has_overdue_warning, false);
  // Original booking.pin_code untouched
  assert.equal(db._state.bookingsList[0].pin_code, MOCK_OLD);

  // Rotation executes at 14:05 BKK (07:05 UTC)
  await processDueRoomPinSchedules({ DB: db, DISABLE_LIVE_LINE: 'true' }, { nowMs: Date.parse('2026-12-01T07:05:00Z') });
  assert.equal(db._state.roomsList[0].pin_code, MOCK_NEW);
  assert.equal(db._state.schedulesList[0].status, 'applied');

  // Update item join snapshot to reflect updated rooms.pin_code
  db._state.itemsList[0].room_pin_code = db._state.roomsList[0].pin_code;

  // Send AFTER rotation (14:10 BKK = 07:10 UTC)
  const afterRes = await resolveBookingRoomPins(db, db._state.bookingsList[0], db._state.itemsList, {
    nowMs: Date.parse('2026-12-01T07:10:00Z')
  });
  assert.equal(afterRes.room_pins[0].pin_code, MOCK_NEW);
  assert.equal(afterRes.room_pins[0].pin_source, 'room_current_after_schedule');
  assert.equal(afterRes.room_pins[0].schedule_id, created.schedule.id);
  assert.equal(afterRes.has_overdue_warning, false);
  assert.equal(db._state.bookingsList[0].pin_code, MOCK_OLD);
});

test('2. Multi-room booking resolves distinct PIN per room without reusing first room PIN', async () => {
  const db = createComprehensiveMockDb({
    rooms: [
      { id: 1, name: 'Pluto (201)', pin_code: '111111' },
      { id: 4, name: 'Mars (301)', pin_code: '444444' }
    ],
    bookings: [{ id: 502, customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: null }],
    bookingItems: [
      { id: 601, booking_id: 502, room_id: 1, room_name: 'Pluto (201)', room_pin_code: '111111', start_time: '2026-12-01T15:00:00', end_time: '2026-12-01T16:00:00' },
      { id: 602, booking_id: 502, room_id: 4, room_name: 'Mars (301)', room_pin_code: '444444', start_time: '2026-12-01T15:00:00', end_time: '2026-12-01T16:00:00' }
    ],
    schedules: [
      { id: 9, room_id: 1, room_name: 'Pluto (201)', pin_type: 'general', new_pin: '222222', effective_at: '2026-12-01T14:00:00', status: 'pending' }
    ]
  });

  const resolved = await resolveBookingRoomPins(db, db._state.bookingsList[0], db._state.itemsList, {
    nowMs: Date.parse('2026-12-01T06:00:00Z')
  });
  assert.equal(resolved.room_pins.length, 2);
  assert.equal(resolved.room_pins[0].room_name, 'Pluto (201)');
  assert.equal(resolved.room_pins[0].pin_code, '222222');
  assert.equal(resolved.room_pins[1].room_name, 'Mars (301)');
  assert.equal(resolved.room_pins[1].pin_code, '444444');
});

test('3. Overdue unapplied/failed schedule NEVER exposes PIN and names exact blocked room in multi-room booking', async () => {
  const db = createComprehensiveMockDb({
    rooms: [
      { id: 1, name: 'Pluto (201)', pin_code: '111111' },
      { id: 4, name: 'Mars (301)', pin_code: '444444' }
    ],
    bookings: [{ id: 503, customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: 'U_MOCK' }],
    bookingItems: [
      { id: 601, booking_id: 503, room_id: 1, room_name: 'Pluto (201)', room_pin_code: '111111', start_time: '2026-12-01T15:00:00', end_time: '2026-12-01T16:00:00' },
      { id: 602, booking_id: 503, room_id: 4, room_name: 'Mars (301)', room_pin_code: '444444', start_time: '2026-12-01T15:00:00', end_time: '2026-12-01T16:00:00' }
    ],
    schedules: [
      { id: 12, room_id: 1, room_name: 'Pluto (201)', pin_type: 'general', new_pin: '333333', effective_at: '2026-12-01T14:00:00', status: 'failed' }
    ]
  });

  // Current time 14:20 BKK (07:20 UTC) — past 14:00 effective_at, Room 1 schedule failed, Room 2 healthy
  const resolved = await resolveBookingRoomPins(
    db,
    db._state.bookingsList[0],
    db._state.itemsList,
    { nowMs: Date.parse('2026-12-01T07:20:00Z') }
  );
  assert.equal(resolved.has_overdue_warning, true);
  assert.equal(resolved.overdue_rooms.length, 1);
  assert.equal(resolved.overdue_rooms[0].room_name, 'Pluto (201)');
  // Room 1 (overdue) MUST NOT expose unconfirmed PIN
  assert.equal(resolved.room_pins[0].pin_code, null);
  assert.equal(resolved.room_pins[0].overdue_unapplied, true);
  assert.ok(resolved.room_pins[0].warning.includes('Pluto (201)'));
  assert.ok(resolved.room_pins[0].warning.includes('ตัวล็อกประตูจริง'));
  // Room 2 (healthy) still resolves its PIN normally
  assert.equal(resolved.room_pins[1].pin_code, '444444');
  assert.equal(resolved.room_pins[1].overdue_unapplied, false);
});

test('4. Delivery history logs sent/failed with ZERO PIN digits, and DB write failure does not throw', async () => {
  const SECRET_MOCK_PIN = '778899';
  const db = createComprehensiveMockDb();
  const roomPins = [{
    booking_item_id: 601, room_id: 1, room_name: 'Pluto (201)',
    pin_code: SECRET_MOCK_PIN, pin_type: 'general', pin_source: 'scheduled_pending',
    schedule_id: 5, schedule_effective_at: '2026-12-01T14:00:00'
  }];

  const ok1 = await recordDoorPinDeliveryHistory(db, {
    bookingId: 501, roomPins, channel: 'line_oa', outcome: 'sent', httpStatus: 200, performedBy: 'reception1'
  });
  const ok2 = await recordDoorPinDeliveryHistory(db, {
    bookingId: 502, roomPins, channel: 'line_oa', outcome: 'failed', httpStatus: 500, errorReason: 'line_timeout', performedBy: 'reception1'
  });

  assert.equal(ok1, true);
  assert.equal(ok2, true);
  assert.equal(db._state.historyList.length, 2);
  assert.equal(db._state.historyList[0].action, 'door_pin_sent');
  assert.equal(db._state.historyList[1].action, 'door_pin_failed');
  for (const h of db._state.historyList) {
    assert.ok(!String(h.details).includes(SECRET_MOCK_PIN), 'History details must NOT contain actual PIN');
    const parsed = JSON.parse(h.details);
    assert.equal(parsed.channel, 'line_oa');
    assert.equal(parsed.rooms[0].schedule_id, 5);
    assert.equal(parsed.rooms[0].schedule_effective_at, '2026-12-01T14:00:00');
  }

  // Simulate DB write failure after LINE already accepted the message
  const failingDb = {
    prepare() {
      return {
        bind() { return this; },
        async run() { throw new Error('Simulated D1 history write error'); }
      };
    }
  };
  const failedWriteRes = await recordDoorPinDeliveryHistory(failingDb, {
    bookingId: 501, roomPins, channel: 'line_oa', outcome: 'sent', httpStatus: 200, performedBy: 'reception1'
  });
  assert.equal(failedWriteRes, false, 'History DB failure must return false without throwing');
});

test('5. PIN Schedule Impact: old PIN sent then new PIN sent later produces NO re-notify warning; failed LINE never claims unnotified via other channels', async () => {
  const db = createComprehensiveMockDb({
    rooms: [{ id: 10, name: 'Mars (301)' }],
    bookings: [
      { id: 1, receipt_number: 'BK-001', customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: 'U1' },
      { id: 2, receipt_number: 'BK-002', customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: 'U2' },
      { id: 3, receipt_number: 'BK-003', customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: 'U3' },
      { id: 4, receipt_number: 'BK-004', customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: 'U4' },
      { id: 5, receipt_number: 'BK-005', customer_type: 'general', payment_status: 'paid', pin_code: null, line_user_id: 'U5' },
      { id: 6, receipt_number: 'BK-006', customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: 'U6' }
    ],
    bookingItems: [
      { id: 11, booking_id: 1, room_id: 10, start_time: '2026-12-01T13:30:00', end_time: '2026-12-01T14:30:00', pin_code: '111111' },
      { id: 12, booking_id: 2, room_id: 10, start_time: '2026-12-01T15:00:00', end_time: '2026-12-01T16:00:00', pin_code: '111111' },
      { id: 13, booking_id: 3, room_id: 10, start_time: '2026-12-01T16:00:00', end_time: '2026-12-01T17:00:00', pin_code: '111111' },
      { id: 14, booking_id: 4, room_id: 10, start_time: '2026-12-01T17:00:00', end_time: '2026-12-01T18:00:00', pin_code: '111111' },
      { id: 15, booking_id: 5, room_id: 10, start_time: '2026-12-02T09:00:00', end_time: '2026-12-02T10:00:00', pin_code: null },
      { id: 16, booking_id: 6, room_id: 10, start_time: '2026-12-02T10:00:00', end_time: '2026-12-02T11:00:00', pin_code: '111111' }
    ],
    schedules: [
      { id: 55, room_id: 10, room_name: 'Mars (301)', pin_type: 'general', new_pin: '222222', pin_version: 'pv_sched55_v1', effective_at: '2026-12-01T14:00:00', status: 'pending' }
    ],
    history: [
      // Booking 2: sent OLD PIN only
      { id: 100, booking_id: 2, action: 'door_pin_sent', details: JSON.stringify({ rooms: [{ room_id: 10, pin_type: 'general', pin_source: 'room_current', schedule_id: null, pin_version: null }] }) },
      // Booking 3: LINE send failed
      { id: 101, booking_id: 3, action: 'door_pin_failed', details: JSON.stringify({ rooms: [{ room_id: 10, pin_type: 'general' }] }) },
      // Booking 6: sent OLD PIN first, then sent NEW scheduled PIN later -> must NOT warn!
      { id: 102, booking_id: 6, action: 'door_pin_sent', details: JSON.stringify({ rooms: [{ room_id: 10, pin_type: 'general', pin_source: 'room_current', schedule_id: null, pin_version: null }] }) },
      { id: 103, booking_id: 6, action: 'door_pin_sent', details: JSON.stringify({ rooms: [{ room_id: 10, pin_type: 'general', pin_source: 'scheduled_pending', schedule_id: 55, pin_version: 'pv_sched55_v1', schedule_effective_at: '2026-12-01T14:00:00' }] }) }
    ]
  });

  const impact = await checkPinScheduleImpact(db, {
    roomId: 10, pinType: 'general', effectiveAt: '2026-12-01T14:00:00', scheduleId: 55
  });

  assert.equal(impact.hasWarnings, true);
  assert.equal(impact.spanningBookings.length, 1);
  assert.equal(impact.confirmedSentBookings.length, 1); // Only booking 2
  assert.equal(impact.alreadySentNewPinBookings.length, 1); // Booking 6 suppressed from warning!
  assert.equal(impact.failedLineDeliveryBookings.length, 1); // Booking 3
  assert.equal(impact.savedPinNoDeliveryBookings.length, 1); // Booking 4
  assert.equal(impact.unknownStatusBookings.length, 1); // Booking 5

  const joined = impact.warningMessages.join('\n');
  assert.ok(joined.includes('คร่อมเวลาเปลี่ยนรหัส'));
  assert.ok(joined.includes('มีหลักฐานว่าส่งรหัสเดิมสำเร็จแล้ว'));
  assert.ok(joined.includes('ไม่สามารถยืนยันได้ว่าแจ้งผ่านช่องทางอื่นแล้วหรือไม่'));
  assert.ok(joined.includes('มีรหัสเดิมในรายการจอง กรุณาตรวจสอบก่อนส่ง'));
  assert.ok(joined.includes('ไม่ทราบสถานะการส่งรหัส'));
  assert.ok(!joined.includes('ยืนยันได้ว่ายังไม่ส่งรหัส'), 'Failed LINE must not claim customer was never notified via other channels');

  const batch = await checkPinScheduleImpactBatch(db, {
    items: [{ room_id: 10, pin_type: 'general' }],
    effectiveAt: '2026-12-01T14:00:00'
  });
  assert.equal(batch.hasWarnings, true);
  assert.equal(batch.byRoom.length, 1);
  assert.equal(batch.byRoom[0].room_name, 'Mars (301)');
});

test('6. Source contract: worker.js, server.js, and PendingBookings.jsx block overdue PINs, preserve history-failure safety, and preserve customer access guards', () => {
  const workerSrc = fs.readFileSync(path.join(ROOT, 'backend', 'worker.js'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
  const pendingSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'components', 'PendingBookings.jsx'), 'utf8');

  assert.ok(workerSrc.includes('ERR_OVERDUE_PIN_SCHEDULE'));
  assert.ok(workerSrc.includes('ERR_GUIDELINES_NOT_ACKNOWLEDGED'));
  assert.ok(workerSrc.includes('history_recorded'));
  assert.ok(serverSrc.includes('ERR_OVERDUE_PIN_SCHEDULE'));
  assert.ok(serverSrc.includes('history_recorded'));
  assert.ok(pendingSrc.includes('ERR_OVERDUE_PIN_SCHEDULE'));
  assert.ok(pendingSrc.includes('ไม่ต้องกดส่งซ้ำ'));
});

test('7. Random opaque pin_version stays constant when PIN is unchanged and rotates when PIN is edited on same schedule_id & effective_at', async () => {
  const PIN_V1 = '222222';
  const PIN_V2 = '333333';
  const vA = generatePinVersionId();
  const vB = generatePinVersionId();
  assert.notEqual(vA, vB, 'Random opaque pin_version must be unique per generation');
  assert.ok(vA.startsWith('pv_') && !vA.includes(PIN_V1));

  const db = createComprehensiveMockDb({
    rooms: [{ id: 10, name: 'Mars (301)', pin_code: '111111' }],
    bookings: [
      { id: 701, receipt_number: 'BK-701', customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: 'U701' }
    ],
    bookingItems: [
      { id: 711, booking_id: 701, room_id: 10, start_time: '2026-12-01T15:00:00', end_time: '2026-12-01T16:00:00', pin_code: '111111' }
    ]
  });

  const created = await createRoomPinSchedule(db, {
    roomId: 10, pinType: 'general', newPin: PIN_V1, effectiveAt: '2026-12-01T14:00:00', createdBy: 'admin'
  }, { nowMs: Date.parse('2026-12-01T01:00:00Z') });
  const schedId = created.schedule.id;
  const ver1 = created.schedule.pin_version;
  assert.ok(ver1 && ver1.startsWith('pv_'));

  // Simulate customer sent PIN_V1 with ver1
  await recordDoorPinDeliveryHistory(db, {
    bookingId: 701,
    roomPins: [{
      booking_item_id: 711, room_id: 10, room_name: 'Mars (301)',
      pin_code: PIN_V1, pin_type: 'general', pin_version: ver1,
      pin_source: 'scheduled_pending', schedule_id: schedId, schedule_effective_at: '2026-12-01T14:00:00'
    }],
    channel: 'line_oa', outcome: 'sent', httpStatus: 200, performedBy: 'reception1'
  });

  // Edit effective_at only (PIN unchanged) -> pin_version stays identical, NO duplicate warning!
  const updSamePin = await updateRoomPinSchedule(db, schedId, {
    newPin: PIN_V1, effectiveAt: '2026-12-01T14:00:00', pinType: 'general'
  }, { nowMs: Date.parse('2026-12-01T01:05:00Z') });
  assert.equal(updSamePin.schedule.pin_version, ver1);
  assert.equal(updSamePin.impact.hasWarnings, false);
  assert.equal(updSamePin.impact.alreadySentNewPinBookings.length, 1);

  // Pre-save check-impact when changing PIN to PIN_V2 (same schedule_id & effective_at) -> MUST warn!
  const impactBeforeSave = await checkPinScheduleImpact(db, {
    roomId: 10, pinType: 'general', effectiveAt: '2026-12-01T14:00:00', scheduleId: schedId, newPin: PIN_V2
  });
  assert.equal(impactBeforeSave.hasWarnings, true);
  assert.equal(impactBeforeSave.confirmedSentBookings.length, 1);

  // Save edited PIN_V2 -> pin_version rotates to a NEW random opaque ID!
  const updNewPin = await updateRoomPinSchedule(db, schedId, {
    newPin: PIN_V2, effectiveAt: '2026-12-01T14:00:00', pinType: 'general'
  }, { nowMs: Date.parse('2026-12-01T01:10:00Z') });
  assert.notEqual(updNewPin.schedule.pin_version, ver1);
  assert.equal(updNewPin.impact.hasWarnings, true);
  assert.equal(updNewPin.impact.confirmedSentBookings.length, 1);
});

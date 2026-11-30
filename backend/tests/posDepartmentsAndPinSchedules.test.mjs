import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadInternalDepartments,
  getActiveInternalDepartments,
  listInternalDepartmentsWithUsage,
  validateActiveInternalDepartment,
  addInternalDepartment,
  updateInternalDepartment,
  deleteInternalDepartment
} from '../internalDepartments.mjs';
import {
  resolveEffectiveRoomPinForBooking,
  checkPinScheduleImpact,
  checkPinScheduleImpactBatch,
  listRoomPinSchedules,
  getRoomPinScheduleSecret,
  createRoomPinSchedule,
  createRoomPinScheduleBatch,
  updateRoomPinSchedule,
  cancelRoomPinSchedule,
  processDueRoomPinSchedules,
  retryRoomPinScheduleNotification
} from '../roomPinSchedules.mjs';
import {
  buildPinActivationNotificationText,
  buildPinActivationBatchNotificationText
} from '../staffLineGroup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function createFullMockD1({ rooms = [], bookings = [], bookingItems = [], settings = {}, staffGroup = null, failOnInsertCount = 0 } = {}) {
  const settingsMap = new Map(Object.entries(settings));
  const roomsList = rooms.map(r => ({ ...r }));
  const bookingsList = bookings.map(b => ({ ...b }));
  const itemsList = bookingItems.map(i => ({ ...i }));
  const schedules = [];
  let schedSeq = 1;
  let roomUpdateCount = 0;
  let insertAttempts = 0;

  return {
    _debug: {
      rooms: roomsList,
      bookings: bookingsList,
      items: itemsList,
      schedules,
      getRoomUpdateCount: () => roomUpdateCount
    },
    prepare(sql) {
      const n = sql.replace(/\s+/g, ' ').trim();
      const stmt = {
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
        async run() {
          if (n.startsWith('CREATE TABLE IF NOT EXISTS')) return { meta: { changes: 0 } };
          if (n.startsWith('ALTER TABLE room_pin_schedules ADD COLUMN batch_id') || n.startsWith('ALTER TABLE room_pin_schedules ADD COLUMN pin_version')) return { meta: { changes: 0 } };

          if (n.startsWith("INSERT INTO settings (key, value) VALUES ('internal_departments'")) {
            settingsMap.set('internal_departments', this.args[0]);
            return { meta: { changes: 1 } };
          }

          if (n.startsWith('INSERT INTO room_pin_schedules')) {
            insertAttempts++;
            if (failOnInsertCount > 0 && insertAttempts === failOnInsertCount) {
              throw new Error('Simulated DB error mid-batch');
            }
            const [batch_id, room_id, room_name, pin_type, new_pin, pin_version, effective_at, created_by, created_at, updated_at] = this.args;
            const id = schedSeq++;
            schedules.push({
              id,
              batch_id,
              room_id,
              room_name,
              pin_type,
              new_pin,
              pin_version,
              effective_at,
              status: 'pending',
              applied_at: null,
              error_message: null,
              notification_status: 'not_sent',
              notification_sent_at: null,
              notification_error: null,
              created_by,
              created_at,
              updated_at
            });
            return { meta: { changes: 1, last_row_id: id } };
          }

          if (n.startsWith('DELETE FROM room_pin_schedules WHERE id = ?')) {
            const [id] = this.args;
            const idx = schedules.findIndex(s => s.id === id);
            if (idx >= 0) {
              schedules.splice(idx, 1);
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }

          if (n.startsWith('UPDATE room_pin_schedules SET new_pin = ?')) {
            const [new_pin, effective_at, pin_type, pin_version, updated_at, id] = this.args;
            const row = schedules.find(s => s.id === id && s.status === 'pending');
            if (!row) return { meta: { changes: 0 } };
            row.new_pin = new_pin;
            row.effective_at = effective_at;
            row.pin_type = pin_type;
            row.pin_version = pin_version;
            row.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }

          if (n.startsWith("UPDATE room_pin_schedules SET status = 'cancelled'")) {
            const [updated_at, id] = this.args;
            const row = schedules.find(s => s.id === id && s.status === 'pending');
            if (!row) return { meta: { changes: 0 } };
            row.status = 'cancelled';
            row.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }

          if (n.startsWith("UPDATE room_pin_schedules SET status = 'processing'")) {
            const [updated_at, id] = this.args;
            const row = schedules.find(s => s.id === id && s.status === 'pending');
            if (!row) return { meta: { changes: 0 } };
            row.status = 'processing';
            row.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }

          if (n.startsWith("UPDATE room_pin_schedules SET status = 'applied'")) {
            const [applied_at, updated_at, id] = this.args;
            const row = schedules.find(s => s.id === id);
            if (!row) return { meta: { changes: 0 } };
            row.status = 'applied';
            row.applied_at = applied_at;
            row.error_message = null;
            row.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }

          if (n.startsWith("UPDATE room_pin_schedules SET status = 'failed'")) {
            const [applied_at, error_message, updated_at, id] = this.args;
            const row = schedules.find(s => s.id === id);
            if (!row) return { meta: { changes: 0 } };
            row.status = 'failed';
            row.applied_at = applied_at;
            row.error_message = error_message;
            row.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }

          if (n.startsWith("UPDATE room_pin_schedules SET notification_status = 'sending'")) {
            const [updated_at, id] = this.args;
            const row = schedules.find(s => s.id === id && s.notification_status === 'not_sent');
            if (!row) return { meta: { changes: 0 } };
            row.notification_status = 'sending';
            row.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }

          if (n.startsWith('UPDATE room_pin_schedules SET notification_status = ?')) {
            const [notification_status, notification_sent_at, notification_error, updated_at, id] = this.args;
            const row = schedules.find(s => s.id === id);
            if (!row) return { meta: { changes: 0 } };
            row.notification_status = notification_status;
            row.notification_sent_at = notification_sent_at;
            row.notification_error = notification_error;
            row.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }

          if (n.startsWith('UPDATE rooms SET pin_code = ? WHERE id = ?')) {
            const [pin, roomId] = this.args;
            const r = roomsList.find(x => x.id === roomId);
            if (!r) return { meta: { changes: 0 } };
            r.pin_code = pin;
            roomUpdateCount++;
            return { meta: { changes: 1 } };
          }

          if (n.startsWith('UPDATE rooms SET builtland_pin_code = ? WHERE id = ?')) {
            const [pin, roomId] = this.args;
            const r = roomsList.find(x => x.id === roomId);
            if (!r) return { meta: { changes: 0 } };
            r.builtland_pin_code = pin;
            roomUpdateCount++;
            return { meta: { changes: 1 } };
          }

          if (n.startsWith('UPDATE booking_items SET pin_code = ?')) {
            const [pin, roomId, effAt] = this.args;
            let changes = 0;
            for (const it of itemsList) {
              if (it.room_id === roomId && String(it.start_time).replace(' ', 'T') >= effAt) {
                it.pin_code = pin;
                changes++;
              }
            }
            return { meta: { changes } };
          }

          throw new Error(`Unhandled run SQL: ${n}`);
        },
        async first() {
          if (n.includes("FROM settings WHERE key = 'internal_departments'")) {
            return settingsMap.has('internal_departments') ? { value: settingsMap.get('internal_departments') } : null;
          }
          if (n.includes("FROM settings WHERE key = 'line_channel_access_token'")) {
            return settingsMap.has('line_channel_access_token') ? { value: settingsMap.get('line_channel_access_token') } : null;
          }
          if (n.includes("FROM settings WHERE key = 'line_channel_secret'")) {
            return settingsMap.has('line_channel_secret') ? { value: settingsMap.get('line_channel_secret') } : null;
          }
          if (n.startsWith('SELECT id, name FROM rooms WHERE id = ?')) {
            const r = roomsList.find(x => x.id === this.args[0]);
            return r ? { id: r.id, name: r.name } : null;
          }
          if (n.startsWith('SELECT id, new_pin FROM room_pin_schedules WHERE id = ?')) {
            const s = schedules.find(x => x.id === this.args[0]);
            return s ? { id: s.id, new_pin: s.new_pin } : null;
          }
          if (n.startsWith('SELECT * FROM room_pin_schedules WHERE id = ?') || n.startsWith('SELECT id, new_pin, pin_version, updated_at FROM room_pin_schedules WHERE id = ?')) {
            const s = schedules.find(x => x.id === this.args[0]);
            return s ? { ...s } : null;
          }
          if (n.startsWith('SELECT new_pin, effective_at FROM room_pin_schedules') || n.startsWith('SELECT id, new_pin, effective_at, status')) {
            const [roomId, pinType, startIso] = this.args;
            const matches = schedules
              .filter(s => s.room_id === roomId && s.pin_type === pinType && ['pending', 'failed'].includes(s.status) && s.effective_at <= startIso)
              .sort((a, b) => b.effective_at.localeCompare(a.effective_at) || b.id - a.id);
            return matches[0] ? { ...matches[0] } : null;
          }
          if (n.startsWith('SELECT id, effective_at, status')) {
            const [roomId, pinType, startIso] = this.args;
            const matches = schedules
              .filter(s => s.room_id === roomId && s.pin_type === pinType && s.status === 'applied' && s.effective_at <= startIso)
              .sort((a, b) => b.effective_at.localeCompare(a.effective_at) || b.id - a.id);
            return matches[0] ? { ...matches[0] } : null;
          }
          if (n.startsWith('SELECT status, confirmed_group_id, confirmed_group_name FROM staff_line_notification_group')) {
            return staffGroup ? { ...staffGroup } : null;
          }
          throw new Error(`Unhandled first SQL: ${n}`);
        },
        async all() {
          if (n.includes('AS dept_name, COUNT(*) AS cnt FROM bookings')) {
            const counts = new Map();
            for (const b of bookingsList) {
              const isInternal = String(b.customer_type || '').toLowerCase() === 'builtland' ||
                String(b.booking_source || '').toLowerCase() === 'staff' ||
                Boolean(b.internal_department);
              if (!isInternal) continue;
              const name = String(b.internal_department || b.department || '').trim();
              if (name && name !== '-') counts.set(name, (counts.get(name) || 0) + 1);
            }
            return { results: Array.from(counts.entries()).map(([dept_name, cnt]) => ({ dept_name, cnt })) };
          }
          if (n.startsWith('SELECT * FROM room_pin_schedules ORDER BY')) {
            return { results: schedules.map(s => ({ ...s })) };
          }
          if (n.startsWith('SELECT * FROM room_pin_schedules WHERE batch_id = ?')) {
            const [batchId] = this.args;
            const rows = schedules.filter(s => s.batch_id === batchId).sort((a, b) => a.id - b.id);
            return { results: rows.map(s => ({ ...s })) };
          }
          if (n.startsWith('SELECT * FROM room_pin_schedules WHERE status = \'pending\' AND effective_at <= ?')) {
            const [nowBkk] = this.args;
            const due = schedules
              .filter(s => s.status === 'pending' && s.effective_at <= nowBkk)
              .sort((a, b) => a.effective_at.localeCompare(b.effective_at) || a.id - b.id);
            return { results: due.map(s => ({ ...s })) };
          }
          if (n.startsWith('SELECT b.id AS booking_id')) {
            const [roomId, normEff] = this.args;
            const results = [];
            for (const bi of itemsList) {
              if (bi.room_id !== roomId) continue;
              if (String(bi.end_time).replace(' ', 'T') <= normEff) continue;
              const b = bookingsList.find(x => x.id === bi.booking_id);
              if (!b || ['cancelled', 'failed', 'rejected'].includes(b.payment_status)) continue;
              results.push({
                booking_id: b.id,
                receipt_number: b.receipt_number,
                customer_name: b.customer_name,
                customer_type: b.customer_type,
                booking_pin: b.pin_code,
                line_user_id: b.line_user_id,
                start_time: bi.start_time,
                end_time: bi.end_time,
                item_pin: bi.pin_code
              });
            }
            return { results };
          }
          throw new Error(`Unhandled all SQL: ${n}`);
        }
      };
      return stmt;
    }
  };
}

test('Part 1: Internal Departments (Admin CRUD, Active-Only Sharing, Safe Delete, History Preservation)', async (t) => {
  await t.test('1.1 Add, rename (preserves old booking history), toggle inactive, delete unused, block delete when used', async () => {
    const db = createFullMockD1({
      bookings: [
        // Legacy internal booking without department_id — uses old name
        { id: 1, customer_type: 'builtland', booking_source: 'staff', department: 'ฝ่ายเทคโนโลยีสารสนเทศ (IT)', internal_department: null }
      ]
    });

    const initial = await listInternalDepartmentsWithUsage(db);
    const itDept = initial.find(d => d.name === 'ฝ่ายเทคโนโลยีสารสนเทศ (IT)');
    assert.equal(itDept.booking_count, 1);
    assert.equal(itDept.can_delete, false);

    // Deleting a department WITH booking history is blocked (409)
    const delUsed = await deleteInternalDepartment(db, itDept.id);
    assert.equal(delUsed.ok, false);
    assert.equal(delUsed.status, 409);

    // Add a new department with no bookings -> can delete
    const added = await addInternalDepartment(db, 'ฝ่ายออกแบบผลิตภัณฑ์');
    assert.equal(added.ok, true);
    const designDept = added.department;

    // Rename affects future list, while historical booking #1 still keeps its recorded name
    const renamed = await updateInternalDepartment(db, itDept.id, { name: 'ฝ่ายไอทีและดิจิทัล' });
    assert.equal(renamed.ok, true);
    assert.equal(db._debug.bookings[0].department, 'ฝ่ายเทคโนโลยีสารสนเทศ (IT)');

    // Disable a department -> disappears from active list & rejected by server validation
    await updateInternalDepartment(db, designDept.id, { active: false });
    const activeOnly = await getActiveInternalDepartments(db);
    assert.equal(activeOnly.some(d => d.id === designDept.id), false);

    const invalidCheck = await validateActiveInternalDepartment(db, 'ฝ่ายออกแบบผลิตภัณฑ์');
    assert.equal(invalidCheck.ok, false);

    const validCheck = await validateActiveInternalDepartment(db, 'ฝ่ายไอทีและดิจิทัล');
    assert.equal(validCheck.ok, true);

    // Unused department can be deleted cleanly
    const delUnused = await deleteInternalDepartment(db, designDept.id);
    assert.equal(delUnused.ok, true);
    const afterAll = await loadInternalDepartments(db);
    assert.equal(afterAll.some(d => d.id === designDept.id), false);
  });
});

test('Part 2: Settings 5-Group Sidebar, Masked Room PINs Page, and Clean Inventory Table', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'App.jsx'), 'utf8');
  const mgmtSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'components', 'Management.jsx'), 'utf8');
  const roomPinSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'components', 'RoomPinSettings.jsx'), 'utf8');

  // 5 Settings sidebar groups exist in App.jsx
  for (const grp of ['สินค้าและห้อง', 'ผู้ใช้และสิทธิ์', 'การจองและการเข้าห้อง', 'การขายและเอกสาร', 'ระบบ']) {
    assert.ok(appSrc.includes(grp), `App.jsx Settings sidebar must include group "${grp}"`);
  }
  assert.ok(appSrc.includes('แผนกจองภายใน'));
  assert.ok(appSrc.includes('รหัสเข้าห้อง'));
  assert.ok(appSrc.includes('กลุ่มแจ้งเตือนพนักงาน'));

  // Management.jsx no longer shows PIN column or sends pin_code in room update payload
  assert.ok(!mgmtSrc.includes('<th style={{ textAlign: \'center\' }}>รหัสผ่าน</th>'));
  assert.ok(!mgmtSrc.includes('pin_code: currentItemForm.pin_code'));

  // RoomPinSettings.jsx hides PIN digits behind mask until revealed
  assert.ok(roomPinSrc.includes('••••••'));
  assert.ok(roomPinSrc.includes('เปิดดูรหัส'));
});

test('Part 3 & 4: Scheduled Room PINs (Before/On-Time/Cancel/Idempotent/Impact Warning/Advance PIN/LINE Retry)', async (t) => {
  await t.test('3.1 Pre-save impact warning detects spanning booking & already-sent future booking, and advance PIN selects by start_time', async () => {
    const db = createFullMockD1({
      rooms: [{ id: 10, name: 'Mars (301)', pin_code: '111111', builtland_pin_code: '222222' }],
      bookings: [
        { id: 101, receipt_number: 'BK-101', customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: 'U1' },
        { id: 102, receipt_number: 'BK-102', customer_type: 'general', payment_status: 'paid', pin_code: '111111', line_user_id: 'U2' }
      ],
      bookingItems: [
        // Spans across 18:30 (17:30 - 19:30)
        { id: 1, booking_id: 101, room_id: 10, start_time: '2026-12-01T17:30:00', end_time: '2026-12-01T19:30:00', pin_code: '111111' },
        // Starts after 18:30 (19:00 - 20:00) and already had old PIN
        { id: 2, booking_id: 102, room_id: 10, start_time: '2026-12-01T19:00:00', end_time: '2026-12-01T20:00:00', pin_code: '111111' }
      ]
    });

    const impact = await checkPinScheduleImpact(db, {
      roomId: 10,
      pinType: 'general',
      effectiveAt: '2026-12-01T18:30:00'
    });
    assert.equal(impact.hasWarnings, true);
    assert.equal(impact.spanningBookings.length, 1);
    assert.equal(impact.alreadySentBookings.length, 1);

    // Create schedule for 18:30 -> 999888
    const tCreate = Date.parse('2026-12-01T08:00:00+07:00');
    const created = await createRoomPinSchedule(db, {
      roomId: 10,
      pinType: 'general',
      newPin: '999888',
      effectiveAt: '2026-12-01T18:30',
      createdBy: 'admin'
    }, { nowMs: tCreate });
    assert.equal(created.ok, true);

    // Advance PIN selection: booking at 17:00 gets OLD pin '111111'; booking at 18:30 or 19:00 gets NEW pin '999888'
    const room = db._debug.rooms[0];
    assert.equal(await resolveEffectiveRoomPinForBooking(db, room, '2026-12-01T17:00:00', false), '111111');
    assert.equal(await resolveEffectiveRoomPinForBooking(db, room, '2026-12-01T18:30:00', false), '999888');
    assert.equal(await resolveEffectiveRoomPinForBooking(db, room, '2026-12-01T19:00:00', false), '999888');
  });

  await t.test('3.2 Before time, edit, cancel, on-time activation, idempotent re-run, and separate LINE retry without re-changing PIN', async () => {
    const db = createFullMockD1({
      rooms: [{ id: 10, name: 'Mars (301)', pin_code: '111111', builtland_pin_code: '222222' }],
      settings: { line_channel_access_token: 'mock-token' },
      staffGroup: { status: 'linked', confirmed_group_id: 'C_STAFF_GRP', confirmed_group_name: 'กลุ่มพนักงาน Bwork' }
    });
    const env = { DB: db };
    const tCreate = Date.parse('2026-12-01T10:00:00+07:00');

    // Schedule A (will be edited then applied at 18:30)
    const sA = await createRoomPinSchedule(db, {
      roomId: 10, pinType: 'general', newPin: '555555', effectiveAt: '2026-12-01T18:00', createdBy: 'admin'
    }, { nowMs: tCreate });
    const editedA = await updateRoomPinSchedule(db, sA.schedule.id, {
      newPin: '777888', effectiveAt: '2026-12-01T18:30'
    }, { nowMs: tCreate });
    assert.equal(editedA.ok, true);

    // Schedule B (will be cancelled -> must NEVER apply)
    const sB = await createRoomPinSchedule(db, {
      roomId: 10, pinType: 'general', newPin: '000000', effectiveAt: '2026-12-01T18:15', createdBy: 'admin'
    }, { nowMs: tCreate });
    const cancelledB = await cancelRoomPinSchedule(db, sB.schedule.id, { nowMs: tCreate });
    assert.equal(cancelledB.ok, true);
    assert.equal(cancelledB.schedule.status, 'cancelled');

    // Before effective time (18:29 BKK): nothing applied
    const pushPayloads = [];
    const runEarly = await processDueRoomPinSchedules(env, {
      nowMs: Date.parse('2026-12-01T18:29:00+07:00'),
      fetchImpl: async (url, init) => {
        pushPayloads.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({}) };
      }
    });
    assert.equal(runEarly.applied, 0);
    assert.equal(db._debug.rooms[0].pin_code, '111111');

    // On time (18:30 BKK), simulate LINE API failure (500) -> POS PIN still applies, LINE recorded as failed!
    const runFailLine = await processDueRoomPinSchedules(env, {
      nowMs: Date.parse('2026-12-01T18:30:00+07:00'),
      fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ message: 'LINE temporary error' }) })
    });
    assert.equal(runFailLine.applied, 1);
    assert.equal(db._debug.rooms[0].pin_code, '777888');
    assert.equal(db._debug.getRoomUpdateCount(), 1);
    const schedAfter = db._debug.schedules.find(s => s.id === sA.schedule.id);
    assert.equal(schedAfter.status, 'applied');
    assert.equal(schedAfter.notification_status, 'failed');

    // Re-running cron at 18:31 -> idempotent (0 applied, no duplicate PIN write, no duplicate LINE send)
    const runRepeat = await processDueRoomPinSchedules(env, {
      nowMs: Date.parse('2026-12-01T18:31:00+07:00'),
      fetchImpl: async (url, init) => {
        pushPayloads.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({}) };
      }
    });
    assert.equal(runRepeat.scanned, 0);
    assert.equal(db._debug.getRoomUpdateCount(), 1);

    // Retry LINE notification -> sends ONLY LINE message, NEVER re-updates rooms.pin_code!
    const retryRes = await retryRoomPinScheduleNotification(env, sA.schedule.id, {
      nowMs: Date.parse('2026-12-01T18:32:00+07:00'),
      fetchImpl: async (url, init) => {
        pushPayloads.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({}) };
      }
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.schedule.notification_status, 'sent');
    assert.equal(db._debug.getRoomUpdateCount(), 1, 'Retry LINE must NOT re-update room PIN');
    assert.equal(pushPayloads.length, 1);
    const sentText = pushPayloads[0].messages[0].text;
    assert.equal(
      sentText,
      'เปลี่ยนรหัสผ่านห้องประชุมใน POS แล้ว\n\nMars (301) · รหัสใหม่ 777888\nรหัสลูกค้าทั่วไป · ดำเนินการ 01/12/2569 เวลา 18:30 น.'
    );
    assert.equal(
      buildPinActivationNotificationText({ roomName: 'Mars (301)', effectiveTimeLabel: '18:30', pinApplied: false }),
      'ห้อง Mars (301) · อัปเดตรหัสใหม่ใน POS ไม่สำเร็จ เวลา 18:30 น.'
    );
  });

  await t.test('3.3 Multi-room batch: two PIN types in same room, duplicate rejection, atomic rollback, masked list & Admin reveal', async () => {
    const db = createFullMockD1({
      rooms: [
        { id: 300, name: 'Jupiter (300)', pin_code: '111111', builtland_pin_code: '222222' },
        { id: 304, name: 'Venus (304)', pin_code: '333333', builtland_pin_code: '444444' }
      ],
      settings: { line_channel_access_token: 'mock-token' },
      staffGroup: { status: 'linked', confirmed_group_id: 'C_STAFF_GRP', confirmed_group_name: 'กลุ่มพนักงาน Bwork' }
    });
    const tCreate = Date.parse('2026-11-30T10:00:00+07:00');

    // Duplicate (room_id, pin_type) within same batch MUST be rejected with 0 rows created
    const dupRes = await createRoomPinScheduleBatch(db, {
      effectiveAt: '2026-11-30T18:30',
      createdBy: 'admin',
      items: [
        { room_id: 300, pin_type: 'general', new_pin: '551122' },
        { room_id: 300, pin_type: 'general', new_pin: '663344' }
      ]
    }, { nowMs: tCreate });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.status, 400);
    assert.equal(db._debug.schedules.length, 0);

    // Atomic rollback if DB fails mid-batch -> 0 partial rows left behind
    const failDb = createFullMockD1({
      rooms: [
        { id: 300, name: 'Jupiter (300)', pin_code: '111111', builtland_pin_code: '222222' },
        { id: 304, name: 'Venus (304)', pin_code: '333333', builtland_pin_code: '444444' }
      ],
      failOnInsertCount: 2
    });
    const rollbackRes = await createRoomPinScheduleBatch(failDb, {
      effectiveAt: '2026-11-30T18:30',
      createdBy: 'admin',
      items: [
        { room_id: 300, pin_type: 'general', new_pin: '551122' },
        { room_id: 304, pin_type: 'builtland', new_pin: '663344' }
      ]
    }, { nowMs: tCreate });
    assert.equal(rollbackRes.ok, false);
    assert.equal(failDb._debug.schedules.length, 0, 'Failed batch must roll back and leave zero partial rows');

    // Same room with TWO different PIN types (general + builtland) + second room -> succeeds as 1 batch
    const batchRes = await createRoomPinScheduleBatch(db, {
      effectiveAt: '2026-11-30T18:30',
      createdBy: 'admin',
      items: [
        { room_id: 300, pin_type: 'general', new_pin: '812345' },
        { room_id: 300, pin_type: 'builtland', new_pin: '823456' },
        { room_id: 304, pin_type: 'builtland', new_pin: '834567' }
      ]
    }, { nowMs: tCreate });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.count, 3);
    assert.ok(batchRes.batch_id);

    // List endpoint masks new_pin (null) and sets has_new_pin = true; reveal endpoint returns real PIN
    const listed = await listRoomPinSchedules(db);
    assert.equal(listed.length, 3);
    for (const row of listed) {
      assert.equal(row.new_pin, null, 'listRoomPinSchedules must mask new_pin by default');
      assert.equal(row.has_new_pin, true);
    }
    const revealed = await getRoomPinScheduleSecret(db, listed[0].id);
    assert.equal(revealed.ok, true);
    assert.equal(revealed.new_pin, '812345');

    // Verify worker.js enforces isStrictAdminUser on /pin reveal endpoint
    const workerSrc = fs.readFileSync(path.join(ROOT, 'backend', 'worker.js'), 'utf8');
    assert.ok(workerSrc.includes('pinRevealMatch') && workerSrc.includes('getRoomPinScheduleSecret'));
    assert.match(workerSrc, /isStrictAdminUser\(auth\.user\)/);
  });

  await t.test('3.4 Batch LINE summary: full success (1 message), partial failure (no PIN for failed row), cron re-run dedup, and LINE retry', async () => {
    const db = createFullMockD1({
      rooms: [
        { id: 300, name: 'Jupiter (300)', pin_code: '111111', builtland_pin_code: '222222' },
        { id: 304, name: 'Venus (304)', pin_code: '333333', builtland_pin_code: '444444' }
      ],
      settings: { line_channel_access_token: 'mock-token' },
      staffGroup: { status: 'linked', confirmed_group_id: 'C_STAFF_GRP', confirmed_group_name: 'กลุ่มพนักงาน Bwork' }
    });
    const env = { DB: db };
    const tCreate = Date.parse('2026-11-30T10:00:00+07:00');

    // Batch 1: Full success (Jupiter general + Venus builtland)
    await createRoomPinScheduleBatch(db, {
      effectiveAt: '2026-11-30T18:30',
      createdBy: 'admin',
      items: [
        { room_id: 300, pin_type: 'general', new_pin: '741852' },
        { room_id: 304, pin_type: 'builtland', new_pin: '963258' }
      ]
    }, { nowMs: tCreate });

    const pushes = [];
    const runFull = await processDueRoomPinSchedules(env, {
      nowMs: Date.parse('2026-11-30T18:30:00+07:00'),
      fetchImpl: async (url, init) => {
        pushes.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({}) };
      }
    });
    assert.equal(runFull.applied, 2);
    assert.equal(runFull.failed, 0);
    assert.equal(pushes.length, 1, 'Batch of 2 rooms must send ONE summary LINE message');
    assert.equal(
      pushes[0].messages[0].text,
      'เปลี่ยนรหัสผ่านห้องประชุมใน POS แล้ว\n\n' +
      'Jupiter (300) · รหัสใหม่ 741852\n' +
      'รหัสลูกค้าทั่วไป · ดำเนินการ 30/11/2569 เวลา 18:30 น.\n\n' +
      'Venus (304) · รหัสใหม่ 963258\n' +
      'รหัสพนักงาน Builtland · ดำเนินการ 30/11/2569 เวลา 18:30 น.'
    );

    // Cron re-run -> 0 new LINE messages, 0 new room updates
    const runDup = await processDueRoomPinSchedules(env, {
      nowMs: Date.parse('2026-11-30T18:31:00+07:00'),
      fetchImpl: async (url, init) => {
        pushes.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({}) };
      }
    });
    assert.equal(runDup.scanned, 0);
    assert.equal(pushes.length, 1);

    // Batch 2: Partial failure (Jupiter succeeds, Venus removed from rooms before cron -> fails!)
    const partialBatch = await createRoomPinScheduleBatch(db, {
      effectiveAt: '2026-11-30T19:00',
      createdBy: 'admin',
      items: [
        { room_id: 300, pin_type: 'general', new_pin: '550011' },
        { room_id: 304, pin_type: 'builtland', new_pin: 'SECRET99' }
      ]
    }, { nowMs: tCreate });
    // Simulate room 304 missing when cron executes so row 2 fails
    db._debug.rooms.splice(1, 1);

    const runPartial = await processDueRoomPinSchedules(env, {
      nowMs: Date.parse('2026-11-30T19:00:00+07:00'),
      fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ message: 'LINE down' }) })
    });
    assert.equal(runPartial.applied, 1);
    assert.equal(runPartial.failed, 1);
    const updatesBeforeRetry = db._debug.getRoomUpdateCount();

    // Retry LINE notification for partial batch -> sends ONE summary, includes applied PIN, hides failed PIN, never re-updates rooms!
    const retryPartial = await retryRoomPinScheduleNotification(env, partialBatch.schedules[0].id, {
      nowMs: Date.parse('2026-11-30T19:01:00+07:00'),
      fetchImpl: async (url, init) => {
        pushes.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({}) };
      }
    });
    assert.equal(retryPartial.ok, true);
    assert.equal(db._debug.getRoomUpdateCount(), updatesBeforeRetry, 'LINE retry must NOT re-update room PIN');
    const partialMsg = pushes[1].messages[0].text;
    assert.ok(partialMsg.includes('Jupiter (300) · รหัสใหม่ 550011'));
    assert.ok(partialMsg.includes('Venus (304) · อัปเดตไม่สำเร็จ'));
    assert.ok(partialMsg.includes('รหัสพนักงาน Builtland · ดำเนินการ 30/11/2569 เวลา 19:00 น.'));
    assert.ok(!partialMsg.includes('SECRET99'), 'Failed row must NEVER reveal its PIN in LINE message');
  });
});

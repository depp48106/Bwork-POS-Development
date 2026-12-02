const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const staffPageSrc = fs.readFileSync(path.join(ROOT, 'booking-app', 'src', 'pages', 'StaffAvailabilityPage.jsx'), 'utf8');
const staffCssSrc = fs.readFileSync(path.join(ROOT, 'booking-app', 'src', 'pages', 'StaffAvailabilityPage.css'), 'utf8');
const workerSrc = fs.readFileSync(path.join(ROOT, 'backend', 'worker.js'), 'utf8');

test('Staff Booking Rules: Booker Type Priority, Zero-PII Public API, Simplified Modal, Unified 409', async (t) => {
  const {
    resolveBookerType,
    ROOM_AVAILABILITY_INTERVALS_SQL,
    STAFF_ROOM_AVAILABILITY_INTERVALS_SQL,
    buildAvailabilityResponse,
    buildStaffAvailabilityResponse
  } = await import('file:///' + path.join(ROOT, 'backend', 'roomAvailabilityQuery.mjs').replace(/\\/g, '/'));

  await t.test('1. customer_type takes strict priority over booking_channel / booking_source', () => {
    assert.deepEqual(
      resolveBookerType({ customer_type: 'basecamp', booking_channel: 'pos', booking_source: 'pos' }),
      { type: 'ลูกค้าชั้น 4', code: 'basecamp' }
    );
    assert.deepEqual(
      resolveBookerType({ customer_type: 'shop', booking_channel: 'pos' }),
      { type: 'ลูกค้าห้อง Shop', code: 'shop' }
    );
    assert.deepEqual(
      resolveBookerType({ customer_type: 'ondemand', booking_channel: 'pos' }),
      { type: 'ลูกค้า Ondemand', code: 'ondemand' }
    );
    assert.deepEqual(
      resolveBookerType({ customer_type: 'builtland', booking_channel: 'pos', customer_name: 'สมชาย ใจดี' }),
      { type: 'พนักงาน Builtland', code: 'builtland' }
    );
    assert.deepEqual(
      resolveBookerType({ customer_type: 'builtland', booking_channel: 'staff_calendar', customer_name: 'สุดา ฝ่ายขาย' }),
      { type: 'พนักงาน Builtland', code: 'builtland' }
    );
    assert.deepEqual(
      resolveBookerType({ customer_type: 'general', booking_channel: 'line_oa' }),
      { type: 'ลูกค้าภายนอก', code: 'external' }
    );
    assert.deepEqual(
      resolveBookerType({ customer_type: 'walkin', booking_channel: 'pos' }),
      { type: 'ลูกค้าภายนอก', code: 'external' }
    );
    // Legacy/incomplete record without customer_type or recognizable channel -> never guesses
    assert.deepEqual(
      resolveBookerType({ customer_type: '', booking_channel: 'pos', booking_source: 'pos' }),
      { type: 'ไม่ระบุประเภท', code: 'unknown' }
    );
  });

  await t.test('2. Public availability API is strictly zero-PII; Staff API returns Builtland real name', () => {
    assert.ok(!ROOM_AVAILABILITY_INTERVALS_SQL.includes('customer_name'), 'Public SQL must NEVER select customer_name');
    assert.ok(!ROOM_AVAILABILITY_INTERVALS_SQL.includes('staff_booker_name'), 'Public SQL must NEVER select staff_booker_name');
    assert.ok(STAFF_ROOM_AVAILABILITY_INTERVALS_SQL.includes('b.customer_name'), 'Staff SQL must select customer_name');

    const sampleItems = [
      {
        room_id: 1,
        start_time: '2026-11-28T08:00:00',
        end_time: '2026-11-28T12:00:00',
        customer_type: 'builtland',
        booking_source: 'staff',
        booking_channel: 'staff_calendar',
        customer_name: 'สมชาย ใจดี'
      },
      {
        room_id: 2,
        start_time: '2026-11-28T09:00:00',
        end_time: '2026-11-28T11:00:00',
        customer_type: 'general',
        booking_channel: 'line_oa',
        customer_name: 'คุณลูกค้า ภายนอก'
      }
    ];
    const pubRes = buildAvailabilityResponse({ month: '2026-11' }, [], sampleItems, 30, (s) => s);
    for (const iv of pubRes.intervals) {
      assert.equal('customer_name' in iv, false, 'Public interval must not include customer_name key');
    }

    const staffRes = buildStaffAvailabilityResponse({ month: '2026-11' }, [], sampleItems, 30, (s) => s);
    assert.equal(staffRes.intervals[0].customer_name, 'สมชาย ใจดี');
  });

  await t.test('3. "ดูเพิ่มเติม" modal uses "ห้องที่มีการจอง", hides cleaning/buffer rows and removes "จองแล้ว" / "ไม่สามารถจองได้"', () => {
    assert.ok(!staffPageSrc.includes('ทำความสะอาด'), 'Must hide cleaning wording from /staff-booking');
    assert.ok(!staffPageSrc.includes('เว้นทำความสะอาด'), 'Must hide cleaning buffer wording from /staff-booking');
    assert.ok(!staffPageSrc.includes('isReservedBuffer'), 'Modal must not generate buffer rows');
    assert.ok(!staffPageSrc.includes('staff-booked-tag'), 'Modal must not render จองแล้ว badge');
    assert.ok(!staffPageSrc.includes('staff-reserved-tag'), 'Modal must not render ไม่สามารถจองได้ badge');
    assert.match(staffPageSrc, /ห้องที่มีการจอง/);
    assert.match(staffPageSrc, /\{item\.start_time\}–\{item\.end_time\} น\./);
  });

  await t.test('4. Past dates use disabled full-cell corner-to-corner X behind date number', () => {
    assert.match(staffPageSrc, /disabled=\{isPast\}/);
    assert.match(staffPageSrc, /staff-cal-day__past-x/);
    assert.match(staffCssSrc, /\.staff-cal-day__past-x/);
  });

  await t.test('5. Monthly calendar uses read-only chips and shows ดูเพิ่มเติม only when uniqueRoomCount >= 2', () => {
    assert.match(staffPageSrc, /const uniqueRoomCount = new Set\(dayEvents\.map\(ev => ev\.room_id\)\)\.size;/);
    assert.match(staffPageSrc, /const showMoreBtn = uniqueRoomCount >= 2;/);
    assert.match(staffPageSrc, /staff-pos-event-chip--readonly/);
    assert.match(staffPageSrc, /`\$\{ev\.room_name\} · \$\{ev\.start_time\}–\$\{ev\.end_time\} น\.`/);
  });

  await t.test('6. Overlap and 30-min buffer conflict returns unified message on both backend 409 and client', () => {
    assert.match(workerSrc, /ไม่สามารถจองช่วงเวลานี้ได้ กรุณาเลือกเวลาอื่น/);
    assert.match(staffPageSrc, /ไม่สามารถจองช่วงเวลานี้ได้ กรุณาเลือกเวลาอื่น/);
    assert.ok(!staffPageSrc.includes('ห้องไม่ว่างในช่วงเวลานี้'), 'Staff page should use unified 409 message');
  });
});

test('Staff Booking Time-Window Separation: Cutoff vs Full vs Past Date vs Slot Passed', async (t) => {
  const { getRoomAvailabilityForDay } = await import(
    'file:///' + path.join(ROOT, 'shared', 'roomAvailability.mjs').replace(/\\/g, '/')
  );
  const {
    STAFF_STATUS_LABELS,
    getStaffBangkokClock,
    evaluateStaffRoomDayAvailability,
    evaluateStaffCalendarDayState,
    validateStaffBookingTimeWindow
  } = await import(
    'file:///' + path.join(ROOT, 'booking-app', 'src', 'utils', 'staffAvailabilityState.mjs').replace(/\\/g, '/')
  );

  // Helper: Bangkok wall-clock ISO -> UTC ms
  const bkkMs = (iso) => Date.parse(`${iso}+07:00`);
  const TODAY = '2026-12-02';
  const YESTERDAY = '2026-12-01';
  const TOMORROW = '2026-12-03';

  await t.test('1. Before last slot (17:29 BKK): available room stays bookable (17:30-18:00), genuinely full room stays red "ห้องเต็มตลอดช่วงที่เหลือ"', () => {
    const clock1729 = getStaffBangkokClock(bkkMs(`${TODAY}T17:29:00`));
    assert.equal(clock1729.dateIso, TODAY);
    assert.equal(clock1729.isTodayBookingClosed, false);

    const openRaw = getRoomAvailabilityForDay(TODAY, [], 30);
    const fullRaw = getRoomAvailabilityForDay(TODAY, [
      { start: `${TODAY}T16:00:00`, end: `${TODAY}T18:00:00` }
    ], 30);

    const openRoom = evaluateStaffRoomDayAvailability(TODAY, openRaw, clock1729);
    assert.equal(openRoom.status, 'partial');
    assert.deepEqual(openRoom.ranges, [{ start: '17:30', end: '18:00' }]);
    assert.equal(openRoom.buttonLabel, 'จองห้องประชุม');

    const fullRoom = evaluateStaffRoomDayAvailability(TODAY, fullRaw, clock1729);
    assert.equal(fullRoom.status, 'full');
    assert.equal(fullRoom.badgeTone, 'full');
    assert.equal(fullRoom.badgeLabel, 'ห้องเต็มตลอดช่วงที่เหลือ');
    assert.equal(fullRoom.buttonLabel, 'ห้องเต็ม');

    // Calendar cell with 1 open + 1 full room -> shows 1 ห้อง
    const calMixed = evaluateStaffCalendarDayState(TODAY, [openRaw, fullRaw], clock1729);
    assert.equal(calMixed.state, 'free');
    assert.equal(calMixed.freeRoomsCount, 1);
    assert.equal(calMixed.badgeLabel, '1 ห้อง');

    // Calendar cell with ALL rooms genuinely full before cutoff -> red เต็ม
    const calAllFull = evaluateStaffCalendarDayState(TODAY, [fullRaw, fullRaw], clock1729);
    assert.equal(calAllFull.state, 'full');
    assert.equal(calAllFull.freeRoomsCount, 0);
    assert.equal(calAllFull.badgeLabel, 'เต็ม');
    assert.equal(calAllFull.ariaStatus, 'ห้องเต็มตลอดช่วงที่เหลือ');
  });

  await t.test('2. Crossing cutoff (17:29 -> 17:30 BKK): both calendar cell and room cards flip together to gray "หมดเวลาจองวันนี้"', () => {
    const openRaw = getRoomAvailabilityForDay(TODAY, [], 30);
    const fullRaw = getRoomAvailabilityForDay(TODAY, [
      { start: `${TODAY}T08:00:00`, end: `${TODAY}T18:00:00` }
    ], 30);

    // At 17:30 BKK -> no start slot left today
    const clock1730 = getStaffBangkokClock(bkkMs(`${TODAY}T17:30:00`));
    assert.equal(clock1730.isTodayBookingClosed, true);

    const openAfter = evaluateStaffRoomDayAvailability(TODAY, openRaw, clock1730);
    const fullAfter = evaluateStaffRoomDayAvailability(TODAY, fullRaw, clock1730);
    for (const room of [openAfter, fullAfter]) {
      assert.equal(room.status, 'closed_today');
      assert.equal(room.badgeTone, 'closed');
      assert.equal(room.badgeLabel, 'หมดเวลาจองวันนี้');
      assert.equal(room.buttonLabel, 'หมดเวลาจองวันนี้');
      assert.deepEqual(room.ranges, []);
    }

    const calAfter = evaluateStaffCalendarDayState(TODAY, [openRaw, fullRaw], clock1730);
    assert.equal(calAfter.state, 'closed_today');
    assert.equal(calAfter.isClosedToday, true);
    assert.equal(calAfter.badgeLabel, 'หมดเวลา');
    assert.equal(calAfter.ariaStatus, 'หมดเวลาจองวันนี้');

    const submitCheck = validateStaffBookingTimeWindow(TODAY, '17:30', '18:00', clock1730);
    assert.deepEqual(submitCheck, { ok: false, code: 'closed_today', message: 'หมดเวลาจองวันนี้' });

    // Tomorrow remains unaffected and open
    const tomorrowRaw = getRoomAvailabilityForDay(TOMORROW, [], 30);
    const tomorrowRoom = evaluateStaffRoomDayAvailability(TOMORROW, tomorrowRaw, clock1730);
    assert.equal(tomorrowRoom.status, 'free');
    assert.equal(tomorrowRoom.buttonLabel, 'จองห้องประชุม');
  });

  await t.test('3. Past date uses "วันที่เลือกผ่านไปแล้ว" and blocks booking', () => {
    const clock = getStaffBangkokClock(bkkMs(`${TODAY}T10:00:00`));
    const rawYesterday = getRoomAvailabilityForDay(YESTERDAY, [], 30);

    const room = evaluateStaffRoomDayAvailability(YESTERDAY, rawYesterday, clock);
    assert.equal(room.status, 'past');
    assert.equal(room.isPastDate, true);
    assert.equal(room.badgeTone, 'past');
    assert.equal(room.badgeLabel, 'วันที่เลือกผ่านไปแล้ว');
    assert.equal(room.buttonLabel, 'วันที่เลือกผ่านไปแล้ว');

    const cal = evaluateStaffCalendarDayState(YESTERDAY, [rawYesterday], clock);
    assert.equal(cal.state, 'past');
    assert.equal(cal.isPast, true);

    const submitCheck = validateStaffBookingTimeWindow(YESTERDAY, '10:00', '11:00', clock);
    assert.deepEqual(submitCheck, { ok: false, code: 'past_date', message: 'วันที่เลือกผ่านไปแล้ว' });
  });

  await t.test('4. Specific round passed while today is still open returns "ช่วงเวลานี้ผ่านไปแล้ว"', () => {
    const clock1405 = getStaffBangkokClock(bkkMs(`${TODAY}T14:05:00`));
    assert.equal(clock1405.isTodayBookingClosed, false);

    // 13:00-14:00 completely ended
    assert.deepEqual(
      validateStaffBookingTimeWindow(TODAY, '13:00', '14:00', clock1405),
      { ok: false, code: 'slot_passed', message: 'ช่วงเวลานี้ผ่านไปแล้ว' }
    );
    // 14:00-15:00 start time already passed
    assert.deepEqual(
      validateStaffBookingTimeWindow(TODAY, '14:00', '15:00', clock1405),
      { ok: false, code: 'slot_passed', message: 'ช่วงเวลานี้ผ่านไปแล้ว' }
    );
    // 14:30-15:30 still valid
    assert.deepEqual(
      validateStaffBookingTimeWindow(TODAY, '14:30', '15:30', clock1405),
      { ok: true, code: null, message: '' }
    );
  });

  await t.test('5. UI & CSS contract: gray closed/past badges, live ticker, and header replaces 0 ห้องว่าง', () => {
    assert.match(staffPageSrc, /staff-cal-day__badge--closed/);
    assert.match(staffPageSrc, /staff-status-badge--closed/);
    assert.match(staffPageSrc, /staff-status-badge--past/);
    assert.match(staffPageSrc, /STAFF_STATUS_LABELS\.CLOSED_TODAY/);
    assert.match(staffPageSrc, /STAFF_STATUS_LABELS\.PAST_DATE/);
    assert.match(staffPageSrc, /STAFF_STATUS_LABELS\.FULL_REMAINING/);
    assert.match(staffPageSrc, /STAFF_STATUS_LABELS\.SLOT_PASSED/);
    assert.match(staffPageSrc, /setBangkokNowMs\(Date\.now\(\)\)/);
    assert.match(staffCssSrc, /\.staff-cal-day__badge--closed/);
    assert.match(staffCssSrc, /\.staff-status-badge--closed/);
    assert.match(staffCssSrc, /\.staff-room-card--closed/);
    assert.equal(STAFF_STATUS_LABELS.CLOSED_TODAY, 'หมดเวลาจองวันนี้');
    assert.equal(STAFF_STATUS_LABELS.PAST_DATE, 'วันที่เลือกผ่านไปแล้ว');
    assert.equal(STAFF_STATUS_LABELS.SLOT_PASSED, 'ช่วงเวลานี้ผ่านไปแล้ว');
    assert.equal(STAFF_STATUS_LABELS.FULL_REMAINING, 'ห้องเต็มตลอดช่วงที่เหลือ');
  });
});

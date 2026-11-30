import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getBangkokNowParts,
  parseBangkokDateTimeParts,
  buildBangkokDateTimeIso,
  formatBangkokThaiDateTime,
  formatBangkokThaiDateTimeSplit
} from './thaiDateHelper.js';
import { normalizeBangkokEffectiveAt } from '../../../backend/roomPinSchedules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_SRC = path.resolve(__dirname, '..');

test('ThaiDateTimePicker & Asia/Bangkok 24h formatting/payload tests', async (t) => {
  await t.test('1. Formats and round-trips 00:00, 12:00, 13:36, and 23:59 with B.E. display and CE API payload', () => {
    const cases = [
      { hour: 0, minute: 0, iso: '2026-11-30T00:00', expectedTime: '00:00 น.', expectedFull: '30/11/2569 00:00 น.' },
      { hour: 12, minute: 0, iso: '2026-11-30T12:00', expectedTime: '12:00 น.', expectedFull: '30/11/2569 12:00 น.' },
      { hour: 13, minute: 36, iso: '2026-11-30T13:36', expectedTime: '13:36 น.', expectedFull: '30/11/2569 13:36 น.' },
      { hour: 23, minute: 59, iso: '2026-11-30T23:59', expectedTime: '23:59 น.', expectedFull: '30/11/2569 23:59 น.' }
    ];

    for (const c of cases) {
      // 1) Picker builds canonical CE payload
      const payload = buildBangkokDateTimeIso('2026-11-30', c.hour, c.minute);
      assert.equal(payload, c.iso);

      // 2) Trigger displays Buddhist Era date on top + 24h time on bottom (no AM/PM)
      const split = formatBangkokThaiDateTimeSplit(payload);
      assert.deepEqual(split, {
        dateLabel: '30/11/2569',
        shortDateLabel: '30 พ.ย. 2569',
        timeLabel: c.expectedTime
      });
      assert.ok(!/AM|PM/i.test(split.timeLabel));

      // 3) Backend normalizes Asia/Bangkok wall-clock string to YYYY-MM-DDTHH:MM:SS
      const storedInDb = normalizeBangkokEffectiveAt(payload);
      assert.equal(storedInDb, `${c.iso}:00`);

      // 4) Table columns "เวลาที่กำหนด" & "เวลาดำเนินการจริง" format stored value identically
      assert.equal(formatBangkokThaiDateTime(storedInDb), c.expectedFull);

      // 5) Reopening saved schedule for Edit restores exact same date, hour, and minute
      const editValue = String(storedInDb).replace(' ', 'T').slice(0, 16);
      assert.equal(editValue, c.iso);
      const parsedEdit = parseBangkokDateTimeParts(editValue);
      assert.equal(parsedEdit.dateIso, '2026-11-30');
      assert.equal(parsedEdit.hour, c.hour);
      assert.equal(parsedEdit.minute, c.minute);
      assert.equal(parsedEdit.time24, c.iso.slice(11, 16));
    }
  });

  await t.test('2. Rejects out-of-range 24h hours/minutes and never shifts getBangkokNowParts across browser timezones', () => {
    assert.equal(buildBangkokDateTimeIso('2026-11-30', 24, 0), '');
    assert.equal(buildBangkokDateTimeIso('2026-11-30', -1, 0), '');
    assert.equal(buildBangkokDateTimeIso('2026-11-30', 13, 60), '');
    assert.equal(parseBangkokDateTimeParts('2026-11-30T24:00'), null);
    assert.equal(parseBangkokDateTimeParts('2026-11-30T13:60'), null);

    // 2026-11-30T06:36:00Z === 2026-11-30T13:36:00 Asia/Bangkok (UTC+7)
    const utcMs = Date.parse('2026-11-30T06:36:00.000Z');
    const bkkNow = getBangkokNowParts(utcMs);
    assert.equal(bkkNow.dateIso, '2026-11-30');
    assert.equal(bkkNow.hour, 13);
    assert.equal(bkkNow.minute, 36);
    assert.equal(bkkNow.time24, '13:36');
    assert.equal(bkkNow.dateTimeIso, '2026-11-30T13:36');
  });

  await t.test('3. RoomPinSettings.jsx & ThaiDateTimePicker.jsx use two-row labeled trigger, single ตกลง button, multi-room batch & separate columns', () => {
    const src = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'RoomPinSettings.jsx'), 'utf8');
    const pickerSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'ThaiDateTimePicker.jsx'), 'utf8');
    assert.ok(!src.includes('type="datetime-local"'), 'RoomPinSettings.jsx must not use native datetime-local');
    assert.match(src, /<ThaiDateTimePicker/);
    assert.match(src, /formatBangkokThaiDateTime/);
    assert.match(src, /เพิ่มห้อง/);
    assert.match(src, /บันทึกกำหนดการ \$\{schedRows\.length\} รายการ/);
    assert.match(pickerSrc, /วันที่มีผล/);
    assert.match(pickerSrc, /เวลาไทย/);
    assert.ok(!pickerSrc.includes('วันนี้ / ตอนนี้'), 'Picker footer must have only the single ตกลง button');
  });
});

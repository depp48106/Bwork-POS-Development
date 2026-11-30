// Scheduled Room PIN Activation in POS (Bangkok Wall-Clock Time)
// - Admin schedules future PIN activation matching the door lock's pre-programmed time
// - Supports create, edit, cancel (before effective time), pre-save impact warning,
//   advance booking PIN selection by booking start_time, idempotent chronological cron execution,
//   and independent LINE staff-group notification with retry (never re-applying PIN).

import { sendStaffLinePinActivationNotification } from './staffLineGroup.mjs';

export function getBangkokNowLocalIso(nowMs = Date.now()) {
  const bkk = new Date(nowMs + 7 * 60 * 60 * 1000);
  return bkk.toISOString().slice(0, 19); // YYYY-MM-DDTHH:MM:SS
}

export function normalizeBangkokEffectiveAt(input) {
  const raw = String(input || '').trim().replace(' ', 'T');
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  return `${m[1]}T${m[2]}:${m[3] || '00'}`;
}

export function formatBangkokHHMM(localIso) {
  const s = String(localIso || '').replace(' ', 'T');
  const idx = s.indexOf('T');
  if (idx !== -1 && s.length >= idx + 6) {
    return s.slice(idx + 1, idx + 6);
  }
  return '--:--';
}

export function normalizePinType(raw) {
  const v = String(raw || 'general').toLowerCase().trim();
  return v === 'builtland' ? 'builtland' : 'general';
}

export async function ensureRoomPinScheduleTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS room_pin_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id INTEGER NOT NULL,
      room_name TEXT NOT NULL,
      pin_type TEXT NOT NULL DEFAULT 'general',
      new_pin TEXT NOT NULL,
      effective_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      applied_at TEXT,
      error_message TEXT,
      notification_status TEXT NOT NULL DEFAULT 'not_sent',
      notification_sent_at TEXT,
      notification_error TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();
}

/**
 * Selects the PIN that will be effective at a booking's start_time.
 * If a pending schedule for (room.id, pinType) has effective_at <= bookingStartIso,
 * picks the latest such scheduled PIN; otherwise falls back to the room's current PIN.
 */
export async function resolveEffectiveRoomPinForBooking(db, room, bookingStartTime, isBuiltland = false) {
  if (!room || !room.id) return null;
  const pinType = isBuiltland ? 'builtland' : 'general';
  const currentPin = isBuiltland
    ? (room.builtland_pin_code || room.pin_code || null)
    : (room.pin_code || null);

  const startIso = normalizeBangkokEffectiveAt(String(bookingStartTime || '').slice(0, 19));
  if (!startIso) return currentPin;

  try {
    await ensureRoomPinScheduleTable(db);
    const sched = await db.prepare(`
      SELECT new_pin, effective_at
      FROM room_pin_schedules
      WHERE room_id = ?
        AND pin_type = ?
        AND status = 'pending'
        AND effective_at <= ?
      ORDER BY effective_at DESC, id DESC
      LIMIT 1
    `).bind(room.id, pinType, startIso).first();

    if (sched && sched.new_pin && String(sched.new_pin).trim()) {
      return String(sched.new_pin).trim();
    }
  } catch (_) {}

  return currentPin;
}

/**
 * Pre-save warning check:
 * 1) Active bookings spanning across effective_at (start_time < effective_at AND end_time > effective_at)
 * 2) Active bookings starting at/after effective_at that already had the old PIN sent/assigned
 */
export async function checkPinScheduleImpact(db, { roomId, pinType = 'general', effectiveAt }) {
  const normEff = normalizeBangkokEffectiveAt(effectiveAt);
  if (!roomId || !normEff) {
    return { hasWarnings: false, spanningBookings: [], alreadySentBookings: [], warningMessages: [] };
  }

  const pType = normalizePinType(pinType);
  const res = await db.prepare(`
    SELECT b.id AS booking_id,
           b.receipt_number,
           b.customer_name,
           b.customer_type,
           b.pin_code AS booking_pin,
           b.line_user_id,
           bi.start_time,
           bi.end_time,
           bi.pin_code AS item_pin
    FROM booking_items bi
    JOIN bookings b ON b.id = bi.booking_id
    WHERE bi.room_id = ?
      AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
      AND (bi.checkin_status IS NULL OR bi.checkin_status NOT IN ('cancelled', 'checked_out', 'completed'))
      AND replace(bi.end_time, ' ', 'T') > ?
    ORDER BY bi.start_time ASC
  `).bind(roomId, normEff).all();

  const rows = res?.results || [];
  const spanningBookings = [];
  const alreadySentBookings = [];

  for (const r of rows) {
    const isRowBuiltland = String(r.customer_type || '').toLowerCase().trim() === 'builtland';
    if (pType === 'builtland' && !isRowBuiltland) continue;
    if (pType === 'general' && isRowBuiltland) continue;

    const sIso = String(r.start_time || '').replace(' ', 'T').slice(0, 19);
    const eIso = String(r.end_time || '').replace(' ', 'T').slice(0, 19);
    const summary = {
      booking_id: r.booking_id,
      receipt_number: r.receipt_number || `#${r.booking_id}`,
      start_time: sIso,
      end_time: eIso
    };

    if (sIso < normEff && eIso > normEff) {
      spanningBookings.push(summary);
    } else if (sIso >= normEff && (r.line_user_id || (r.booking_pin && r.booking_pin !== '------') || (r.item_pin && r.item_pin !== '------'))) {
      alreadySentBookings.push(summary);
    }
  }

  const warningMessages = [];
  if (spanningBookings.length > 0) {
    warningMessages.push(
      `พบรายการจองที่ใช้งานคร่อมเวลาเปลี่ยนรหัสจำนวน ${spanningBookings.length} รายการ (อาจได้รับผลกระทบระหว่างใช้งานห้อง)`
    );
  }
  if (alreadySentBookings.length > 0) {
    warningMessages.push(
      `พบรายการจองหลังเวลาเปลี่ยนรหัสที่ระบบอาจส่งหรือกำหนดรหัสเดิมไปแล้วจำนวน ${alreadySentBookings.length} รายการ`
    );
  }

  return {
    hasWarnings: warningMessages.length > 0,
    spanningBookings,
    alreadySentBookings,
    warningMessages
  };
}

export async function listRoomPinSchedules(db) {
  await ensureRoomPinScheduleTable(db);
  const res = await db.prepare(`
    SELECT * FROM room_pin_schedules
    ORDER BY
      CASE status WHEN 'pending' THEN 0 WHEN 'processing' THEN 1 WHEN 'failed' THEN 2 WHEN 'applied' THEN 3 ELSE 4 END ASC,
      effective_at DESC,
      id DESC
    LIMIT 100
  `).all();
  return res?.results || [];
}

export async function createRoomPinSchedule(db, { roomId, pinType = 'general', newPin, effectiveAt, createdBy }, options = {}) {
  await ensureRoomPinScheduleTable(db);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const nowBkk = getBangkokNowLocalIso(nowMs);
  const normEff = normalizeBangkokEffectiveAt(effectiveAt);
  const cleanPin = String(newPin || '').trim();
  const pType = normalizePinType(pinType);

  if (!roomId) return { ok: false, status: 400, error: 'กรุณาเลือกห้องประชุม' };
  if (!cleanPin || cleanPin.length < 4 || cleanPin.length > 12) {
    return { ok: false, status: 400, error: 'กรุณาระบุรหัสใหม่ให้ถูกต้อง (4–12 ตัวอักษร/ตัวเลข)' };
  }
  if (!normEff) {
    return { ok: false, status: 400, error: 'รูปแบบวันและเวลาที่มีผลไม่ถูกต้อง (ต้องเป็น YYYY-MM-DDTHH:MM)' };
  }
  if (normEff <= nowBkk) {
    return { ok: false, status: 400, error: 'กรุณาตั้งวันและเวลาที่มีผลเป็นเวลาในอนาคตตามเวลาไทย' };
  }

  const room = await db.prepare('SELECT id, name FROM rooms WHERE id = ?').bind(roomId).first();
  if (!room) return { ok: false, status: 404, error: 'ไม่พบห้องประชุมที่เลือก' };

  const impact = await checkPinScheduleImpact(db, { roomId: room.id, pinType: pType, effectiveAt: normEff });

  const ins = await db.prepare(`
    INSERT INTO room_pin_schedules
      (room_id, room_name, pin_type, new_pin, effective_at, status, notification_status, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pending', 'not_sent', ?, ?, ?)
  `).bind(room.id, room.name, pType, cleanPin, normEff, String(createdBy || 'admin'), nowBkk, nowBkk).run();

  const id = ins?.meta?.last_row_id || ins?.lastRowId;
  const created = await db.prepare('SELECT * FROM room_pin_schedules WHERE id = ?').bind(id).first();
  return {
    ok: true,
    status: 200,
    schedule: created,
    impact
  };
}

export async function updateRoomPinSchedule(db, scheduleId, { newPin, effectiveAt, pinType }, options = {}) {
  await ensureRoomPinScheduleTable(db);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const nowBkk = getBangkokNowLocalIso(nowMs);

  const existing = await db.prepare('SELECT * FROM room_pin_schedules WHERE id = ?').bind(scheduleId).first();
  if (!existing) return { ok: false, status: 404, error: 'ไม่พบกำหนดการเปลี่ยนรหัส' };
  if (existing.status !== 'pending') {
    return { ok: false, status: 400, error: 'สามารถแก้ไขได้เฉพาะกำหนดการที่อยู่ในสถานะรอมีผลเท่านั้น' };
  }

  const nextPin = newPin !== undefined ? String(newPin).trim() : existing.new_pin;
  const nextEff = effectiveAt !== undefined ? normalizeBangkokEffectiveAt(effectiveAt) : existing.effective_at;
  const nextType = pinType !== undefined ? normalizePinType(pinType) : existing.pin_type;

  if (!nextPin || nextPin.length < 4 || nextPin.length > 12) {
    return { ok: false, status: 400, error: 'กรุณาระบุรหัสใหม่ให้ถูกต้อง (4–12 ตัวอักษร/ตัวเลข)' };
  }
  if (!nextEff || nextEff <= nowBkk) {
    return { ok: false, status: 400, error: 'กรุณาตั้งวันและเวลาที่มีผลเป็นเวลาในอนาคตตามเวลาไทย' };
  }

  const upd = await db.prepare(`
    UPDATE room_pin_schedules
    SET new_pin = ?, effective_at = ?, pin_type = ?, updated_at = ?
    WHERE id = ? AND status = 'pending'
  `).bind(nextPin, nextEff, nextType, nowBkk, scheduleId).run();

  if (upd?.meta?.changes !== 1) {
    return { ok: false, status: 409, error: 'กำหนดการนี้ถูกดำเนินการไปแล้ว ไม่สามารถแก้ไขได้' };
  }

  const updated = await db.prepare('SELECT * FROM room_pin_schedules WHERE id = ?').bind(scheduleId).first();
  const impact = await checkPinScheduleImpact(db, { roomId: updated.room_id, pinType: updated.pin_type, effectiveAt: updated.effective_at });
  return { ok: true, status: 200, schedule: updated, impact };
}

export async function cancelRoomPinSchedule(db, scheduleId, options = {}) {
  await ensureRoomPinScheduleTable(db);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const nowBkk = getBangkokNowLocalIso(nowMs);

  const existing = await db.prepare('SELECT * FROM room_pin_schedules WHERE id = ?').bind(scheduleId).first();
  if (!existing) return { ok: false, status: 404, error: 'ไม่พบกำหนดการเปลี่ยนรหัส' };
  if (existing.status !== 'pending') {
    return { ok: false, status: 400, error: 'สามารถยกเลิกได้เฉพาะกำหนดการที่ยังรอมีผลเท่านั้น' };
  }

  const upd = await db.prepare(`
    UPDATE room_pin_schedules
    SET status = 'cancelled', updated_at = ?
    WHERE id = ? AND status = 'pending'
  `).bind(nowBkk, scheduleId).run();

  if (upd?.meta?.changes !== 1) {
    return { ok: false, status: 409, error: 'กำหนดการนี้ถูกดำเนินการไปแล้ว ไม่สามารถยกเลิกได้' };
  }

  const cancelled = await db.prepare('SELECT * FROM room_pin_schedules WHERE id = ?').bind(scheduleId).first();
  return { ok: true, status: 200, schedule: cancelled };
}

/**
 * Executes all due pending schedules in strict chronological order (effective_at ASC, id ASC).
 * Idempotent & safe under repeated/concurrent cron triggers:
 * - Atomically claims each pending row (WHERE id = ? AND status = 'pending')
 * - Applies PIN update to rooms table (and future active booking items starting >= effective_at)
 * - Records PIN outcome and LINE staff group notification outcome SEPARATELY
 */
export async function processDueRoomPinSchedules(env, options = {}) {
  await ensureRoomPinScheduleTable(env.DB);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const nowBkk = getBangkokNowLocalIso(nowMs);

  const dueRes = await env.DB.prepare(`
    SELECT * FROM room_pin_schedules
    WHERE status = 'pending' AND effective_at <= ?
    ORDER BY effective_at ASC, id ASC
  `).bind(nowBkk).all();

  const dueList = dueRes?.results || [];
  let applied = 0;
  let failed = 0;
  let skipped = 0;
  const results = [];

  for (const sched of dueList) {
    // Atomic claim so overlapping/re-run cron ticks never execute twice or out of order
    const claim = await env.DB.prepare(`
      UPDATE room_pin_schedules
      SET status = 'processing', updated_at = ?
      WHERE id = ? AND status = 'pending'
    `).bind(nowBkk, sched.id).run();

    if (claim?.meta?.changes !== 1) {
      skipped++;
      continue;
    }

    let pinApplied = false;
    let pinErr = null;

    try {
      const col = sched.pin_type === 'builtland' ? 'builtland_pin_code' : 'pin_code';
      const roomUpd = await env.DB.prepare(`UPDATE rooms SET ${col} = ? WHERE id = ?`)
        .bind(sched.new_pin, sched.room_id).run();

      if (roomUpd?.meta?.changes === 0) {
        throw new Error(`ไม่พบห้องรหัส ${sched.room_id} ในระบบ`);
      }

      // Also sync future active bookings starting at or after effective_at
      try {
        if (sched.pin_type === 'builtland') {
          await env.DB.prepare(`
            UPDATE booking_items
            SET pin_code = ?
            WHERE room_id = ?
              AND replace(start_time, ' ', 'T') >= ?
              AND (checkin_status IS NULL OR checkin_status NOT IN ('cancelled', 'checked_out', 'completed'))
              AND booking_id IN (SELECT id FROM bookings WHERE LOWER(TRIM(COALESCE(customer_type, ''))) = 'builtland')
          `).bind(sched.new_pin, sched.room_id, sched.effective_at).run();
        } else {
          await env.DB.prepare(`
            UPDATE booking_items
            SET pin_code = ?
            WHERE room_id = ?
              AND replace(start_time, ' ', 'T') >= ?
              AND (checkin_status IS NULL OR checkin_status NOT IN ('cancelled', 'checked_out', 'completed'))
              AND booking_id IN (SELECT id FROM bookings WHERE LOWER(TRIM(COALESCE(customer_type, ''))) != 'builtland')
          `).bind(sched.new_pin, sched.room_id, sched.effective_at).run();
        }
      } catch (_) {}

      pinApplied = true;
      applied++;
      await env.DB.prepare(`
        UPDATE room_pin_schedules
        SET status = 'applied', applied_at = ?, error_message = NULL, updated_at = ?
        WHERE id = ?
      `).bind(nowBkk, nowBkk, sched.id).run();
    } catch (err) {
      pinApplied = false;
      pinErr = err?.message || 'ไม่สามารถอัปเดตรหัสเข้าห้องใน POS ได้';
      failed++;
      await env.DB.prepare(`
        UPDATE room_pin_schedules
        SET status = 'failed', applied_at = ?, error_message = ?, updated_at = ?
        WHERE id = ?
      `).bind(nowBkk, pinErr, nowBkk, sched.id).run();
    }

    // Send LINE staff group alert independently of PIN update success
    const effectiveTimeLabel = formatBangkokHHMM(sched.effective_at);
    const notif = await sendStaffLinePinActivationNotification(
      env,
      { roomName: sched.room_name, effectiveTimeLabel, pinApplied },
      { fetchImpl: options.fetchImpl, forceMock: options.forceMock }
    );

    const notifSentAt = notif.notification_status === 'sent' ? nowBkk : null;
    await env.DB.prepare(`
      UPDATE room_pin_schedules
      SET notification_status = ?,
          notification_sent_at = ?,
          notification_error = ?,
          updated_at = ?
      WHERE id = ?
    `).bind(
      notif.notification_status,
      notifSentAt,
      notif.ok ? null : (notif.error || 'ส่งแจ้งเตือน LINE ไม่สำเร็จ'),
      nowBkk,
      sched.id
    ).run();

    results.push({
      id: sched.id,
      room_id: sched.room_id,
      room_name: sched.room_name,
      status: pinApplied ? 'applied' : 'failed',
      notification_status: notif.notification_status,
      notification_text: notif.text
    });
  }

  return { scanned: dueList.length, applied, failed, skipped, results };
}

/**
 * Retries ONLY the LINE staff group notification for an already executed schedule.
 * NEVER modifies rooms.pin_code or re-applies the PIN!
 */
export async function retryRoomPinScheduleNotification(env, scheduleId, options = {}) {
  await ensureRoomPinScheduleTable(env.DB);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const nowBkk = getBangkokNowLocalIso(nowMs);

  const sched = await env.DB.prepare('SELECT * FROM room_pin_schedules WHERE id = ?').bind(scheduleId).first();
  if (!sched) return { ok: false, status: 404, error: 'ไม่พบกำหนดการเปลี่ยนรหัส' };
  if (sched.status !== 'applied' && sched.status !== 'failed') {
    return { ok: false, status: 400, error: 'สามารถส่งแจ้งเตือนซ้ำได้เฉพาะรายการที่ดำเนินการแล้วเท่านั้น' };
  }
  if (sched.notification_status === 'sent') {
    return { ok: false, status: 400, error: 'รายการนี้ส่งแจ้งเตือนไปยังกลุ่ม LINE สำเร็จแล้ว' };
  }

  const effectiveTimeLabel = formatBangkokHHMM(sched.effective_at);
  const pinApplied = sched.status === 'applied';
  const notif = await sendStaffLinePinActivationNotification(
    env,
    { roomName: sched.room_name, effectiveTimeLabel, pinApplied },
    { fetchImpl: options.fetchImpl, forceMock: options.forceMock }
  );

  const notifSentAt = notif.notification_status === 'sent' ? nowBkk : null;
  await env.DB.prepare(`
    UPDATE room_pin_schedules
    SET notification_status = ?,
        notification_sent_at = ?,
        notification_error = ?,
        updated_at = ?
    WHERE id = ?
  `).bind(
    notif.notification_status,
    notifSentAt,
    notif.ok ? null : (notif.error || 'ส่งแจ้งเตือน LINE ไม่สำเร็จ'),
    nowBkk,
    sched.id
  ).run();

  const updated = await env.DB.prepare('SELECT * FROM room_pin_schedules WHERE id = ?').bind(scheduleId).first();
  if (!notif.ok) {
    return {
      ok: false,
      status: 502,
      error: notif.error || 'ส่งแจ้งเตือน LINE ไม่สำเร็จ',
      schedule: updated
    };
  }
  return {
    ok: true,
    status: 200,
    message: 'ส่งแจ้งเตือนไปยังกลุ่ม LINE พนักงานเรียบร้อยแล้ว',
    schedule: updated
  };
}

// Scheduled Room PIN Activation in POS (Bangkok Wall-Clock Time)
// - Admin schedules future PIN activation matching the door lock's pre-programmed time
// - Supports create, edit, cancel (before effective time), pre-save impact warning,
//   advance booking PIN selection by booking start_time, idempotent chronological cron execution,
//   and independent LINE staff-group notification with retry (never re-applying PIN).

import { sendStaffLinePinBatchNotification } from './staffLineGroup.mjs';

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

/**
 * Computes a non-reversible version fingerprint for a room PIN without storing plaintext PIN.
 * Changes whenever the PIN digits change even if schedule_id and effective_at stay identical.
 */
export async function computePinVersionHash(roomId, pinType, pinCode) {
  const cleanPin = String(pinCode || '').trim();
  if (!roomId || !cleanPin) return null;
  const input = `bwork-pin-v1:${Number(roomId)}:${normalizePinType(pinType)}:${cleanPin}`;
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `pv1_${hex.slice(0, 16)}`;
}

export function maskRoomPinScheduleRow(row) {
  if (!row) return null;
  return {
    ...row,
    new_pin: null,
    has_new_pin: Boolean(row.new_pin && String(row.new_pin).trim())
  };
}

export async function ensureRoomPinScheduleTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS room_pin_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT,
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
  try {
    await db.prepare('ALTER TABLE room_pin_schedules ADD COLUMN batch_id TEXT').run();
  } catch (_) {
    // Column already exists or handled by migration 021
  }
}

/**
 * Resolves the effective PIN for a booking room item at its start_time,
 * returning full metadata including schedule ID, source, and overdue-unapplied detection.
 */
export async function resolveEffectiveRoomPinDetailForBooking(
  db,
  room,
  bookingStartTime,
  isBuiltland = false,
  { nowMs = Date.now() } = {}
) {
  const pinType = isBuiltland ? 'builtland' : 'general';
  if (!room || !room.id) {
    return {
      pin_code: null,
      pin_type: pinType,
      pin_source: 'none',
      schedule_id: null,
      schedule_status: null,
      schedule_effective_at: null,
      overdue_unapplied: false,
      warning: null
    };
  }

  const currentPinRaw = isBuiltland
    ? (room.builtland_pin_code || room.pin_code || null)
    : (room.pin_code || null);
  const currentPin = currentPinRaw && String(currentPinRaw).trim() ? String(currentPinRaw).trim() : null;

  const startIso = normalizeBangkokEffectiveAt(String(bookingStartTime || '').slice(0, 19));
  if (!startIso) {
    return {
      pin_code: currentPin,
      pin_type: pinType,
      pin_source: currentPin ? 'room_current' : 'none',
      schedule_id: null,
      schedule_status: null,
      schedule_effective_at: null,
      overdue_unapplied: false,
      warning: null
    };
  }

  const nowIso = getBangkokNowLocalIso(nowMs);

  try {
    await ensureRoomPinScheduleTable(db);
    // Check latest pending or failed schedule effective at or before booking start_time
    const sched = await db.prepare(`
      SELECT id, new_pin, effective_at, status, updated_at
      FROM room_pin_schedules
      WHERE room_id = ?
        AND pin_type = ?
        AND status IN ('pending', 'failed')
        AND effective_at <= ?
      ORDER BY effective_at DESC, id DESC
      LIMIT 1
    `).bind(room.id, pinType, startIso).first();

    if (sched && sched.new_pin && String(sched.new_pin).trim()) {
      const isOverdueUnapplied = sched.effective_at <= nowIso;
      if (isOverdueUnapplied) {
        // CRITICAL: Do NOT return or expose unconfirmed PIN when schedule is past effective_at
        // and still pending/failed — physical lock state cannot be verified.
        return {
          pin_code: null,
          pin_version: null,
          pin_type: pinType,
          pin_source: 'scheduled_overdue_unapplied',
          schedule_id: sched.id || null,
          schedule_status: sched.status || 'pending',
          schedule_effective_at: sched.effective_at || null,
          schedule_updated_at: sched.updated_at || null,
          overdue_unapplied: true,
          warning: `ห้อง ${room.name || `#${room.id}`}: กำหนดการเปลี่ยนรหัสเลยเวลามีผลแล้ว (${sched.effective_at}) แต่ระบบยังดำเนินการไม่สำเร็จ ไม่สามารถยืนยันรหัสที่ตัวล็อกประตูจริงได้ กรุณาให้เจ้าหน้าที่ตรวจสอบตัวล็อกก่อนส่ง`
        };
      }
      const trimmedNewPin = String(sched.new_pin).trim();
      const pinVersion = await computePinVersionHash(room.id, pinType, trimmedNewPin);
      return {
        pin_code: trimmedNewPin,
        pin_version: pinVersion,
        pin_type: pinType,
        pin_source: 'scheduled_pending',
        schedule_id: sched.id || null,
        schedule_status: sched.status || 'pending',
        schedule_effective_at: sched.effective_at || null,
        schedule_updated_at: sched.updated_at || null,
        overdue_unapplied: false,
        warning: null
      };
    }

    // Check if an applied schedule exists for audit version linkage
    const appliedSched = await db.prepare(`
      SELECT id, effective_at, status, updated_at
      FROM room_pin_schedules
      WHERE room_id = ?
        AND pin_type = ?
        AND status = 'applied'
        AND effective_at <= ?
      ORDER BY effective_at DESC, id DESC
      LIMIT 1
    `).bind(room.id, pinType, startIso).first();

    if (appliedSched) {
      const pinVersion = currentPin ? await computePinVersionHash(room.id, pinType, currentPin) : null;
      return {
        pin_code: currentPin,
        pin_version: pinVersion,
        pin_type: pinType,
        pin_source: currentPin ? 'room_current_after_schedule' : 'none',
        schedule_id: appliedSched.id || null,
        schedule_status: 'applied',
        schedule_effective_at: appliedSched.effective_at || null,
        schedule_updated_at: appliedSched.updated_at || null,
        overdue_unapplied: false,
        warning: null
      };
    }
  } catch (_) {}

  const fallbackVersion = currentPin ? await computePinVersionHash(room.id, pinType, currentPin) : null;
  return {
    pin_code: currentPin,
    pin_version: fallbackVersion,
    pin_type: pinType,
    pin_source: currentPin ? 'room_current' : 'none',
    schedule_id: null,
    schedule_status: null,
    schedule_effective_at: null,
    schedule_updated_at: null,
    overdue_unapplied: false,
    warning: null
  };
}

/**
 * Selects the PIN that will be effective at a booking's start_time.
 * If a pending/failed schedule for (room.id, pinType) has effective_at <= bookingStartIso,
 * picks the latest such scheduled PIN; otherwise falls back to the room's current PIN.
 */
export async function resolveEffectiveRoomPinForBooking(db, room, bookingStartTime, isBuiltland = false, options = {}) {
  const detail = await resolveEffectiveRoomPinDetailForBooking(db, room, bookingStartTime, isBuiltland, options);
  return detail.pin_code;
}

/**
 * Resolves effective PINs for all room items in a booking (supports single-room and multi-room).
 */
export async function resolveBookingRoomPins(db, booking, itemsWithRooms = [], { nowMs = Date.now(), roomUsesDoorPinFn = null } = {}) {
  const isBuiltland = String(booking?.customer_type || '').toLowerCase().trim() === 'builtland';
  const roomPins = [];
  const overdueWarnings = [];

  for (const item of (itemsWithRooms || [])) {
    if (!item || !item.room_id) continue;
    const room = {
      id: item.room_id,
      name: item.room_name || item.name || `ห้อง #${item.room_id}`,
      pin_code: item.room_pin_code !== undefined ? item.room_pin_code : item.pin_code,
      builtland_pin_code: item.room_builtland_pin_code !== undefined ? item.room_builtland_pin_code : item.builtland_pin_code
    };
    if (typeof roomUsesDoorPinFn === 'function' && !roomUsesDoorPinFn(room)) {
      continue;
    }
    const detail = await resolveEffectiveRoomPinDetailForBooking(db, room, item.start_time, isBuiltland, { nowMs });
    if (detail.overdue_unapplied && detail.warning) {
      overdueWarnings.push(detail.warning);
    }
    roomPins.push({
      booking_item_id: item.id || item.booking_item_id || null,
      room_id: room.id,
      room_name: room.name,
      start_time: item.start_time || null,
      end_time: item.end_time || null,
      pin_code: detail.pin_code,
      pin_version: detail.pin_version || null,
      pin_type: detail.pin_type,
      pin_source: detail.pin_source,
      schedule_id: detail.schedule_id,
      schedule_status: detail.schedule_status,
      schedule_effective_at: detail.schedule_effective_at,
      schedule_updated_at: detail.schedule_updated_at || null,
      overdue_unapplied: detail.overdue_unapplied,
      warning: detail.warning
    });
  }

  const overdueRooms = roomPins
    .filter(rp => rp.overdue_unapplied)
    .map(rp => ({
      booking_item_id: rp.booking_item_id,
      room_id: rp.room_id,
      room_name: rp.room_name,
      schedule_id: rp.schedule_id,
      schedule_status: rp.schedule_status,
      schedule_effective_at: rp.schedule_effective_at,
      warning: rp.warning
    }));

  return {
    room_pins: roomPins,
    has_overdue_warning: overdueWarnings.length > 0,
    overdue_warnings: overdueWarnings,
    overdue_rooms: overdueRooms
  };
}

/**
 * Records LINE door PIN delivery outcome in booking_history WITHOUT storing actual PIN digits.
 * Only call when an actual delivery attempt was made (never for POS-only display).
 */
export async function recordDoorPinDeliveryHistory(db, {
  bookingId,
  roomPins = [],
  channel = 'line_oa',
  outcome = 'sent',
  httpStatus = null,
  errorReason = null,
  mocked = false,
  performedBy = 'staff',
  nowIso = getBangkokNowLocalIso()
}) {
  if (!db || !bookingId) return false;
  const action = outcome === 'sent' ? 'door_pin_sent' : 'door_pin_failed';
  const safeDetails = {
    channel,
    outcome,
    mocked: Boolean(mocked),
    http_status: httpStatus,
    error: errorReason || null,
    recorded_at: nowIso,
    rooms: (roomPins || []).map(rp => ({
      booking_item_id: rp.booking_item_id || null,
      room_id: rp.room_id,
      room_name: rp.room_name || null,
      pin_type: rp.pin_type || 'general',
      pin_version: rp.pin_version || null,
      pin_source: rp.pin_source || 'room_current',
      schedule_id: rp.schedule_id || null,
      schedule_effective_at: rp.schedule_effective_at || null,
      schedule_updated_at: rp.schedule_updated_at || null,
      overdue_unapplied: Boolean(rp.overdue_unapplied)
    }))
  };
  try {
    await db.prepare(`
      INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind(bookingId, action, JSON.stringify(safeDetails), performedBy, nowIso).run();
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Pre-save warning check:
 * 1) Active bookings spanning across effective_at (start_time < effective_at AND end_time > effective_at)
 * 2) Active bookings starting at/after effective_at that already had the old PIN sent/assigned
 */
export async function checkPinScheduleImpact(db, { roomId, pinType = 'general', effectiveAt, scheduleId = null, newPin = null }) {
  const normEff = normalizeBangkokEffectiveAt(effectiveAt);
  if (!roomId || !normEff) {
    return {
      hasWarnings: false,
      spanningBookings: [],
      alreadySentBookings: [],
      confirmedSentBookings: [],
      alreadySentNewPinBookings: [],
      confirmedNotSentBookings: [],
      failedLineDeliveryBookings: [],
      savedPinNoDeliveryBookings: [],
      unknownStatusBookings: [],
      warningMessages: []
    };
  }

  const pType = normalizePinType(pinType);
  let targetPinVersion = newPin ? await computePinVersionHash(roomId, pType, newPin) : null;
  let currentSchedUpdatedAt = null;
  if (!targetPinVersion && scheduleId) {
    try {
      const existingSched = await db.prepare('SELECT new_pin, updated_at FROM room_pin_schedules WHERE id = ?').bind(Number(scheduleId)).first();
      if (existingSched?.new_pin) {
        targetPinVersion = await computePinVersionHash(roomId, pType, existingSched.new_pin);
      }
      currentSchedUpdatedAt = existingSched?.updated_at || null;
    } catch (_) {}
  }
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

  // Safely check booking_history for explicit door PIN delivery evidence (ordered newest first)
  const deliveryMap = new Map();
  if (rows.length > 0) {
    try {
      const bookingIds = Array.from(new Set(rows.map(r => Number(r.booking_id)).filter(Boolean)));
      if (bookingIds.length > 0) {
        const ph = bookingIds.map(() => '?').join(', ');
        const histRes = await db.prepare(`
          SELECT id, booking_id, action, details, created_at
          FROM booking_history
          WHERE booking_id IN (${ph})
            AND action IN ('door_pin_sent', 'send_pin_success', 'door_pin_failed', 'send_pin_failed')
          ORDER BY id DESC
        `).bind(...bookingIds).all();
        for (const h of (histRes?.results || [])) {
          const bid = Number(h.booking_id);
          if (!deliveryMap.has(bid)) {
            let parsedDetails = null;
            try { parsedDetails = h.details ? JSON.parse(h.details) : null; } catch (_) {}
            const roomEntry = Array.isArray(parsedDetails?.rooms)
              ? parsedDetails.rooms.find(rm => Number(rm.room_id) === Number(roomId) && (!rm.pin_type || rm.pin_type === pType))
              : null;

            if (h.action === 'door_pin_sent' || h.action === 'send_pin_success') {
              // Check if this latest successful send ALREADY delivered the EXACT latest PIN version
              let sentNewSchedule = false;
              if (roomEntry) {
                if (targetPinVersion) {
                  // Strict version comparison: if PIN digits were edited (even on same schedule_id/effective_at),
                  // pin_version differs and old send is NOT treated as having sent the new PIN!
                  sentNewSchedule = Boolean(roomEntry.pin_version && roomEntry.pin_version === targetPinVersion);
                } else {
                  const idOrEffMatches = Boolean(
                    (scheduleId && Number(roomEntry.schedule_id) === Number(scheduleId)) ||
                    (roomEntry.schedule_effective_at && String(roomEntry.schedule_effective_at) >= normEff && ['scheduled_pending', 'room_current_after_schedule'].includes(roomEntry.pin_source))
                  );
                  const updatedAtMatches = !currentSchedUpdatedAt || (roomEntry.schedule_updated_at && roomEntry.schedule_updated_at === currentSchedUpdatedAt);
                  sentNewSchedule = idOrEffMatches && updatedAtMatches;
                }
              }
              deliveryMap.set(bid, sentNewSchedule ? 'sent_new' : 'sent_old');
            } else if (h.action === 'door_pin_failed' || h.action === 'send_pin_failed') {
              deliveryMap.set(bid, 'failed');
            }
          }
        }
      }
    } catch (_) {
      // booking_history may not exist in minimal mock DBs
    }
  }

  const spanningBookings = [];
  const confirmedSentBookings = [];
  const alreadySentNewPinBookings = [];
  const failedLineDeliveryBookings = [];
  const savedPinNoDeliveryBookings = [];
  const unknownStatusBookings = [];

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
    } else if (sIso >= normEff) {
      const deliveryEvidence = deliveryMap.get(Number(r.booking_id)) || null;
      const hasSavedPin = Boolean(
        (r.booking_pin && String(r.booking_pin).trim() !== '' && String(r.booking_pin).trim() !== '------') ||
        (r.item_pin && String(r.item_pin).trim() !== '' && String(r.item_pin).trim() !== '------')
      );

      if (deliveryEvidence === 'sent_new') {
        // Customer already received the new scheduled PIN after any previous send — no re-notify warning!
        alreadySentNewPinBookings.push(summary);
      } else if (deliveryEvidence === 'sent_old') {
        confirmedSentBookings.push(summary);
      } else if (deliveryEvidence === 'failed') {
        // LINE delivery failed, but we cannot assert customer was never notified via another channel
        failedLineDeliveryBookings.push(summary);
      } else if (hasSavedPin) {
        savedPinNoDeliveryBookings.push(summary);
      } else {
        unknownStatusBookings.push(summary);
      }
    }
  }

  const warningMessages = [];
  if (spanningBookings.length > 0) {
    warningMessages.push(
      `พบรายการจองที่ใช้งานคร่อมเวลาเปลี่ยนรหัสจำนวน ${spanningBookings.length} รายการ — อาจได้รับผลกระทบระหว่างใช้งานห้อง ควรแจ้งลูกค้าล่วงหน้า`
    );
  }
  if (confirmedSentBookings.length > 0) {
    warningMessages.push(
      `มีหลักฐานว่าส่งรหัสเดิมสำเร็จแล้วจำนวน ${confirmedSentBookings.length} รายการ — ควรแจ้งรหัสใหม่ให้ลูกค้าก่อนเข้าใช้ห้อง`
    );
  }
  if (savedPinNoDeliveryBookings.length > 0) {
    warningMessages.push(
      `มีรหัสเดิมในรายการจอง กรุณาตรวจสอบก่อนส่ง (จำนวน ${savedPinNoDeliveryBookings.length} รายการ — ไม่พบประวัติการส่งทาง LINE OA และไม่สามารถยืนยันการแจ้งผ่านช่องทางอื่นได้)`
    );
  }
  if (failedLineDeliveryBookings.length > 0) {
    warningMessages.push(
      `พบประวัติพยายามส่งรหัสทาง LINE OA ไม่สำเร็จจำนวน ${failedLineDeliveryBookings.length} รายการ (ไม่สามารถยืนยันได้ว่าแจ้งผ่านช่องทางอื่นแล้วหรือไม่ — กรุณาตรวจสอบก่อนแจ้งลูกค้า)`
    );
  }
  if (unknownStatusBookings.length > 0) {
    warningMessages.push(
      `ไม่ทราบสถานะการส่งรหัสจำนวน ${unknownStatusBookings.length} รายการ (การมีรายการจองล่วงหน้าอย่างเดียวไม่ถือว่าส่งรหัสแล้ว และไม่สามารถยืนยันการแจ้งผ่านช่องทางอื่นได้)`
    );
  }

  const alreadySentBookings = [...confirmedSentBookings, ...savedPinNoDeliveryBookings];

  return {
    hasWarnings: warningMessages.length > 0,
    spanningBookings,
    alreadySentBookings,
    confirmedSentBookings,
    alreadySentNewPinBookings,
    confirmedNotSentBookings: failedLineDeliveryBookings,
    failedLineDeliveryBookings,
    savedPinNoDeliveryBookings,
    unknownStatusBookings,
    warningMessages
  };
}

export async function checkPinScheduleImpactBatch(db, { items = [], effectiveAt }) {
  const normEff = normalizeBangkokEffectiveAt(effectiveAt);
  if (!normEff || !Array.isArray(items) || items.length === 0) {
    return { hasWarnings: false, byRoom: [], warningMessages: [] };
  }

  const byRoom = [];
  const warningMessages = [];
  const seen = new Set();

  for (const rawItem of items) {
    const roomId = Number(rawItem?.room_id ?? rawItem?.roomId);
    const pinType = normalizePinType(rawItem?.pin_type ?? rawItem?.pinType);
    if (!roomId) continue;
    const dedupKey = `${roomId}:${pinType}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const room = await db.prepare('SELECT id, name FROM rooms WHERE id = ?').bind(roomId).first();
    const roomName = room?.name || `ห้อง #${roomId}`;
    const impact = await checkPinScheduleImpact(db, {
      roomId,
      pinType,
      effectiveAt: normEff,
      scheduleId: rawItem?.schedule_id ?? rawItem?.scheduleId ?? null,
      newPin: rawItem?.new_pin ?? rawItem?.newPin ?? null
    });
    byRoom.push({
      room_id: roomId,
      room_name: roomName,
      pin_type: pinType,
      ...impact
    });
    if (impact.hasWarnings) {
      const typeLabel = pinType === 'builtland' ? 'พนักงาน Builtland' : 'ลูกค้าทั่วไป';
      for (const msg of impact.warningMessages) {
        warningMessages.push(`${roomName} (${typeLabel}): ${msg}`);
      }
    }
  }

  return {
    hasWarnings: warningMessages.length > 0,
    byRoom,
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
  return (res?.results || []).map(maskRoomPinScheduleRow);
}

/**
 * Server-side Admin-only PIN reveal for a single schedule row.
 * Caller MUST enforce authenticateUser + isStrictAdminUser before invoking.
 */
export async function getRoomPinScheduleSecret(db, scheduleId) {
  await ensureRoomPinScheduleTable(db);
  const row = await db.prepare('SELECT id, new_pin FROM room_pin_schedules WHERE id = ?').bind(scheduleId).first();
  if (!row) return { ok: false, status: 404, error: 'ไม่พบกำหนดการเปลี่ยนรหัส' };
  return {
    ok: true,
    status: 200,
    id: row.id,
    new_pin: row.new_pin
  };
}

/**
 * Atomically creates a batch of one or more scheduled room PIN activations sharing one effective_at.
 * - Validates ALL rows before writing anything.
 * - Rejects duplicate (room_id, pin_type) within the same batch.
 * - Uses D1 db.batch() transaction when available, or explicit rollback on error so partial rows are never left behind.
 */
export async function createRoomPinScheduleBatch(db, { effectiveAt, items = [], createdBy }, options = {}) {
  await ensureRoomPinScheduleTable(db);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const nowBkk = getBangkokNowLocalIso(nowMs);
  const normEff = normalizeBangkokEffectiveAt(effectiveAt);

  if (!normEff) {
    return { ok: false, status: 400, error: 'รูปแบบวันและเวลาที่มีผลไม่ถูกต้อง (ต้องเป็น YYYY-MM-DDTHH:MM)' };
  }
  if (normEff <= nowBkk) {
    return { ok: false, status: 400, error: 'กรุณาตั้งวันและเวลาที่มีผลเป็นเวลาในอนาคตตามเวลาไทย' };
  }
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, status: 400, error: 'กรุณาเพิ่มอย่างน้อย 1 ห้องสำหรับกำหนดการเปลี่ยนรหัส' };
  }

  const validatedRows = [];
  const seenPairs = new Set();

  for (let i = 0; i < items.length; i++) {
    const raw = items[i] || {};
    const roomId = Number(raw.room_id ?? raw.roomId);
    const pType = normalizePinType(raw.pin_type ?? raw.pinType);
    const cleanPin = String(raw.new_pin ?? raw.newPin ?? '').trim();

    if (!roomId) {
      return { ok: false, status: 400, error: `แถวที่ ${i + 1}: กรุณาเลือกห้องประชุม` };
    }
    if (!cleanPin || cleanPin.length < 4 || cleanPin.length > 12) {
      return { ok: false, status: 400, error: `แถวที่ ${i + 1}: กรุณาระบุรหัสใหม่ให้ถูกต้อง (4–12 ตัวอักษร/ตัวเลข)` };
    }

    const pairKey = `${roomId}:${pType}`;
    if (seenPairs.has(pairKey)) {
      const typeLabel = pType === 'builtland' ? 'พนักงาน Builtland' : 'ลูกค้าทั่วไป';
      return { ok: false, status: 400, error: `พบห้องและประเภทรหัสซ้ำในชุดเดียวกัน (${typeLabel}) กรุณาตรวจสอบอีกครั้ง` };
    }
    seenPairs.add(pairKey);

    const room = await db.prepare('SELECT id, name FROM rooms WHERE id = ?').bind(roomId).first();
    if (!room) {
      return { ok: false, status: 404, error: `แถวที่ ${i + 1}: ไม่พบห้องประชุมที่เลือก` };
    }

    validatedRows.push({
      roomId: room.id,
      roomName: room.name,
      pinType: pType,
      newPin: cleanPin
    });
  }

  const batchId = validatedRows.length > 1
    ? `batch_${(typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID().replace(/-/g, '').slice(0, 12) : `${nowMs}_${Math.random().toString(36).slice(2, 8)}`)}`
    : null;

  const creator = String(createdBy || 'admin');
  const insertedIds = [];

  try {
    if (typeof db.batch === 'function' && validatedRows.length > 1) {
      const stmts = validatedRows.map((row) =>
        db.prepare(`
          INSERT INTO room_pin_schedules
            (batch_id, room_id, room_name, pin_type, new_pin, effective_at, status, notification_status, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', 'not_sent', ?, ?, ?)
        `).bind(batchId, row.roomId, row.roomName, row.pinType, row.newPin, normEff, creator, nowBkk, nowBkk)
      );
      const batchRes = await db.batch(stmts);
      for (const r of batchRes || []) {
        const id = r?.meta?.last_row_id || r?.lastRowId;
        if (id) insertedIds.push(id);
      }
    } else {
      for (const row of validatedRows) {
        const ins = await db.prepare(`
          INSERT INTO room_pin_schedules
            (batch_id, room_id, room_name, pin_type, new_pin, effective_at, status, notification_status, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', 'not_sent', ?, ?, ?)
        `).bind(batchId, row.roomId, row.roomName, row.pinType, row.newPin, normEff, creator, nowBkk, nowBkk).run();
        const id = ins?.meta?.last_row_id || ins?.lastRowId;
        if (id) insertedIds.push(id);
      }
    }
  } catch (err) {
    // Roll back any partially inserted rows so a failed batch never leaves partial records
    for (const id of insertedIds) {
      try {
        await db.prepare('DELETE FROM room_pin_schedules WHERE id = ?').bind(id).run();
      } catch (_) {}
    }
    return { ok: false, status: 500, error: 'ไม่สามารถบันทึกชุดกำหนดการเปลี่ยนรหัสได้ กรุณาลองใหม่อีกครั้ง' };
  }

  const createdSchedules = [];
  for (const id of insertedIds) {
    const row = await db.prepare('SELECT * FROM room_pin_schedules WHERE id = ?').bind(id).first();
    if (row) createdSchedules.push(row);
  }

  const impact = await checkPinScheduleImpactBatch(db, {
    effectiveAt: normEff,
    items: validatedRows.map((r) => ({ room_id: r.roomId, pin_type: r.pinType }))
  });

  return {
    ok: true,
    status: 200,
    batch_id: batchId,
    count: createdSchedules.length,
    schedules: createdSchedules.map(maskRoomPinScheduleRow),
    schedule: createdSchedules[0] || null,
    impact
  };
}

export async function createRoomPinSchedule(db, { roomId, pinType = 'general', newPin, effectiveAt, createdBy }, options = {}) {
  const res = await createRoomPinScheduleBatch(
    db,
    {
      effectiveAt,
      createdBy,
      items: [{ room_id: roomId, pin_type: pinType, new_pin: newPin }]
    },
    options
  );
  if (!res.ok) return res;
  const singleImpact = res.impact?.byRoom?.[0] || { hasWarnings: false, spanningBookings: [], alreadySentBookings: [], warningMessages: [] };
  return {
    ok: true,
    status: 200,
    schedule: res.schedule,
    impact: {
      hasWarnings: singleImpact.hasWarnings,
      spanningBookings: singleImpact.spanningBookings || [],
      alreadySentBookings: singleImpact.alreadySentBookings || [],
      warningMessages: singleImpact.warningMessages || []
    }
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
  const executedMap = new Map();
  const groupKeys = [];
  const seenGroupKeys = new Set();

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

    const updatedSched = {
      ...sched,
      status: pinApplied ? 'applied' : 'failed',
      applied_at: nowBkk,
      error_message: pinErr
    };
    executedMap.set(sched.id, updatedSched);

    const gKey = sched.batch_id ? `batch:${sched.batch_id}` : `single:${sched.id}`;
    if (!seenGroupKeys.has(gKey)) {
      seenGroupKeys.add(gKey);
      groupKeys.push({ key: gKey, batchId: sched.batch_id || null, singleId: sched.id });
    }
  }

  // Send ONE summary LINE message per completed batch (or per legacy single schedule)
  const results = [];
  for (const grp of groupKeys) {
    let groupRows = [];
    if (grp.batchId) {
      const batchAllRes = await env.DB.prepare(`
        SELECT * FROM room_pin_schedules
        WHERE batch_id = ?
        ORDER BY id ASC
      `).bind(grp.batchId).all();
      const allInBatch = batchAllRes?.results || [];
      // Wait until every row in the batch has finished executing (no pending/processing left)
      const stillInFlight = allInBatch.some((r) => r.status === 'pending' || r.status === 'processing');
      if (stillInFlight) {
        continue;
      }
      groupRows = allInBatch.filter((r) => r.status === 'applied' || r.status === 'failed');
    } else {
      const single = executedMap.get(grp.singleId);
      if (single) groupRows = [single];
    }

    if (groupRows.length === 0) continue;

    // Atomic notification claim per row (prevents duplicate LINE messages on cron re-runs)
    const claimedIds = [];
    for (const r of groupRows) {
      if (r.notification_status === 'sent' || r.notification_status === 'sending') continue;
      const claimNotif = await env.DB.prepare(`
        UPDATE room_pin_schedules
        SET notification_status = 'sending', updated_at = ?
        WHERE id = ? AND notification_status = 'not_sent'
      `).bind(nowBkk, r.id).run();
      if (claimNotif?.meta?.changes === 1) {
        claimedIds.push(r.id);
      }
    }

    if (claimedIds.length === 0) continue;

    const notif = await sendStaffLinePinBatchNotification(
      env,
      groupRows,
      { fetchImpl: options.fetchImpl, forceMock: options.forceMock }
    );

    const notifSentAt = notif.notification_status === 'sent' ? nowBkk : null;
    for (const rowId of claimedIds) {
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
        rowId
      ).run();
    }

    for (const r of groupRows) {
      results.push({
        id: r.id,
        batch_id: r.batch_id || null,
        room_id: r.room_id,
        room_name: r.room_name,
        pin_type: r.pin_type,
        status: r.status,
        notification_status: notif.notification_status,
        notification_text: notif.text
      });
    }
  }

  return { scanned: dueList.length, applied, failed, skipped, results };
}

/**
 * Retries ONLY the LINE staff group notification for an already executed schedule (or its batch).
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

  let targetRows = [sched];
  if (sched.batch_id) {
    const batchRes = await env.DB.prepare(`
      SELECT * FROM room_pin_schedules
      WHERE batch_id = ?
      ORDER BY id ASC
    `).bind(sched.batch_id).all();
    const executedInBatch = (batchRes?.results || []).filter((r) => r.status === 'applied' || r.status === 'failed');
    if (executedInBatch.length > 0) {
      targetRows = executedInBatch;
    }
  }

  const notif = await sendStaffLinePinBatchNotification(
    env,
    targetRows,
    { fetchImpl: options.fetchImpl, forceMock: options.forceMock }
  );

  const notifSentAt = notif.notification_status === 'sent' ? nowBkk : null;
  for (const r of targetRows) {
    if (r.notification_status === 'sent') continue;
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
      r.id
    ).run();
  }

  const updated = await env.DB.prepare('SELECT * FROM room_pin_schedules WHERE id = ?').bind(scheduleId).first();
  const maskedUpdated = maskRoomPinScheduleRow(updated);
  if (!notif.ok) {
    return {
      ok: false,
      status: 502,
      error: notif.error || 'ส่งแจ้งเตือน LINE ไม่สำเร็จ',
      schedule: maskedUpdated
    };
  }
  return {
    ok: true,
    status: 200,
    message: 'ส่งแจ้งเตือนไปยังกลุ่ม LINE พนักงานเรียบร้อยแล้ว',
    schedule: maskedUpdated
  };
}

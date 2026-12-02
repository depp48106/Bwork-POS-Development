import {
  BUSINESS_CLOSE_MINS,
  getBangkokNow,
  getMinStartMinutesToday,
  minutesToHHMM
} from './bangkokTime.js';

export const STAFF_STATUS_LABELS = Object.freeze({
  FREE_ALL_DAY: 'ว่างทั้งวัน (08:00–18:00 น.)',
  PARTIAL: 'ว่างบางช่วง',
  FULL_REMAINING: 'ห้องเต็มตลอดช่วงที่เหลือ',
  CLOSED_TODAY: 'หมดเวลาจองวันนี้',
  CLOSED_TODAY_BADGE: 'หมดเวลา',
  PAST_DATE: 'วันที่เลือกผ่านไปแล้ว',
  SLOT_PASSED: 'ช่วงเวลานี้ผ่านไปแล้ว',
  FULL_BUTTON: 'ห้องเต็ม',
  BOOK_BUTTON: 'จองห้องประชุม'
});

export function hhmmToMinutes(hhmm) {
  if (typeof hhmm !== 'string' || !hhmm.includes(':')) return NaN;
  const [h, m] = hhmm.slice(0, 5).split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return NaN;
  return h * 60 + m;
}

/**
 * Pure Asia/Bangkok clock snapshot for /staff-booking cutoff & status rules.
 */
export function getStaffBangkokClock(nowMs = Date.now()) {
  const bkk = getBangkokNow(nowMs);
  const nextFutureMins = getMinStartMinutesToday(bkk.minutes);
  const isTodayBookingClosed = nextFutureMins >= BUSINESS_CLOSE_MINS;
  const timeStr = minutesToHHMM(bkk.minutes);
  return {
    ...bkk,
    timeStr,
    currentIso: `${bkk.dateIso}T${timeStr}:00`,
    nextFutureMins,
    isTodayBookingClosed
  };
}

/**
 * Evaluates a single room's availability on a specific date against Asia/Bangkok clock,
 * separating "หมดเวลาจองวันนี้" and "วันที่เลือกผ่านไปแล้ว" from genuine "ห้องเต็มตลอดช่วงที่เหลือ".
 */
export function evaluateStaffRoomDayAvailability(dateStr, rawDayAvail, clock) {
  const rangesInput = Array.isArray(rawDayAvail?.ranges) ? rawDayAvail.ranges : [];

  if (!dateStr || dateStr < clock.dateIso) {
    return {
      status: 'past',
      ranges: [],
      isPastDate: true,
      isClosedToday: false,
      badgeLabel: STAFF_STATUS_LABELS.PAST_DATE,
      buttonLabel: STAFF_STATUS_LABELS.PAST_DATE,
      badgeTone: 'past'
    };
  }

  const isToday = dateStr === clock.dateIso;

  if (isToday && clock.isTodayBookingClosed) {
    return {
      status: 'closed_today',
      ranges: [],
      isPastDate: false,
      isClosedToday: true,
      badgeLabel: STAFF_STATUS_LABELS.CLOSED_TODAY,
      buttonLabel: STAFF_STATUS_LABELS.CLOSED_TODAY,
      badgeTone: 'closed'
    };
  }

  let ranges = rangesInput;
  let status = rawDayAvail?.status || 'free';

  if (isToday) {
    const futureRanges = [];
    for (const r of rangesInput) {
      const rStartMins = hhmmToMinutes(r.start);
      const rEndMins = hhmmToMinutes(r.end);
      if (!Number.isFinite(rStartMins) || !Number.isFinite(rEndMins)) continue;
      if (rEndMins <= clock.nextFutureMins) continue;

      const effStartMins = Math.max(rStartMins, clock.nextFutureMins);
      if (effStartMins < rEndMins) {
        futureRanges.push({
          start: minutesToHHMM(effStartMins),
          end: r.end
        });
      }
    }
    ranges = futureRanges;
    if (ranges.length === 0) {
      status = 'full';
    } else if (ranges.length === 1 && ranges[0].start === '08:00' && ranges[0].end === '18:00') {
      status = 'free';
    } else {
      status = 'partial';
    }
  } else if (status === 'full' || ranges.length === 0) {
    status = 'full';
    ranges = [];
  }

  if (status === 'full') {
    return {
      status: 'full',
      ranges: [],
      isPastDate: false,
      isClosedToday: false,
      badgeLabel: STAFF_STATUS_LABELS.FULL_REMAINING,
      buttonLabel: STAFF_STATUS_LABELS.FULL_BUTTON,
      badgeTone: 'full'
    };
  }

  return {
    status,
    ranges,
    isPastDate: false,
    isClosedToday: false,
    badgeLabel: status === 'free' ? STAFF_STATUS_LABELS.FREE_ALL_DAY : STAFF_STATUS_LABELS.PARTIAL,
    buttonLabel: STAFF_STATUS_LABELS.BOOK_BUTTON,
    badgeTone: status
  };
}

/**
 * Evaluates a calendar day cell's badge & summary state using the exact same per-room rules,
 * keeping calendar cells and room cards synchronized when crossing cutoff time.
 */
export function evaluateStaffCalendarDayState(dateStr, rawRoomAvails, clock) {
  const isPast = !dateStr || dateStr < clock.dateIso;
  const isToday = dateStr === clock.dateIso;

  if (isPast) {
    return {
      state: 'past',
      isPast: true,
      isToday: false,
      isClosedToday: false,
      freeRoomsCount: 0,
      badgeLabel: '',
      ariaStatus: `(${STAFF_STATUS_LABELS.PAST_DATE})`
    };
  }

  if (isToday && clock.isTodayBookingClosed) {
    return {
      state: 'closed_today',
      isPast: false,
      isToday: true,
      isClosedToday: true,
      freeRoomsCount: 0,
      badgeLabel: STAFF_STATUS_LABELS.CLOSED_TODAY_BADGE,
      ariaStatus: STAFF_STATUS_LABELS.CLOSED_TODAY
    };
  }

  let freeRoomsCount = 0;
  for (const rawAvail of rawRoomAvails) {
    const evaluated = evaluateStaffRoomDayAvailability(dateStr, rawAvail, clock);
    if (evaluated.status === 'free' || evaluated.status === 'partial') {
      freeRoomsCount++;
    }
  }

  if (freeRoomsCount > 0) {
    return {
      state: 'free',
      isPast: false,
      isToday,
      isClosedToday: false,
      freeRoomsCount,
      badgeLabel: `${freeRoomsCount} ห้อง`,
      ariaStatus: `ว่าง ${freeRoomsCount} ห้อง`
    };
  }

  return {
    state: 'full',
    isPast: false,
    isToday,
    isClosedToday: false,
    freeRoomsCount: 0,
    badgeLabel: 'เต็ม',
    ariaStatus: STAFF_STATUS_LABELS.FULL_REMAINING
  };
}

/**
 * Validates a specific booking date/slot submission against Asia/Bangkok clock.
 */
export function validateStaffBookingTimeWindow(selectedDate, startTime, endTime, clock) {
  if (!selectedDate || selectedDate < clock.dateIso) {
    return { ok: false, code: 'past_date', message: STAFF_STATUS_LABELS.PAST_DATE };
  }

  if (selectedDate === clock.dateIso && clock.isTodayBookingClosed) {
    return { ok: false, code: 'closed_today', message: STAFF_STATUS_LABELS.CLOSED_TODAY };
  }

  if (selectedDate === clock.dateIso) {
    const startMins = hhmmToMinutes(startTime);
    const endMins = hhmmToMinutes(endTime);
    if ((Number.isFinite(endMins) && endMins <= clock.minutes) || (Number.isFinite(startMins) && startMins <= clock.minutes)) {
      return { ok: false, code: 'slot_passed', message: STAFF_STATUS_LABELS.SLOT_PASSED };
    }
  }

  return { ok: true, code: null, message: '' };
}

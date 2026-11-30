/**
 * thaiDateHelper.js
 * Central Thai Buddhist Era (พ.ศ.) Date Formatting & Calendar Utility for BWORK-POS
 *
 * Rules:
 * - Gregorian year + 543 = Buddhist Era (B.E.)
 * - Timezone: Asia/Bangkok (UTC+7)
 * - Safe string-based parser for 'YYYY-MM-DD' to prevent UTC/local timezone off-by-one shifts
 * - Display format: DD/MM/BBBB (e.g. 21/10/2569)
 */

export const THAI_MONTHS_FULL = [
  'มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
  'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'
];

export const THAI_MONTHS_SHORT = [
  'ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.',
  'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'
];

export const THAI_WEEKDAYS_SHORT = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];

/**
 * Checks if a given CE year, month (1-12), and day (1-31) is valid.
 */
export function isValidDate(ceYear, month, day) {
  if (!ceYear || !month || !day) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(ceYear, month - 1, day);
  return d.getFullYear() === ceYear && d.getMonth() === month - 1 && d.getDate() === day;
}

/**
 * Returns the number of days in a given CE year and month (1-12).
 */
export function getDaysInMonth(ceYear, month) {
  return new Date(ceYear, month, 0).getDate();
}

/**
 * Converts CE year to Buddhist Era (B.E.) year.
 */
export function toBuddhistYear(ceYear) {
  return parseInt(ceYear, 10) + 543;
}

/**
 * Converts Buddhist Era (B.E.) year to CE year.
 */
export function toGregorianYear(beYear) {
  return parseInt(beYear, 10) - 543;
}

/**
 * Parses user input in DD/MM/BBBB into ISO string 'YYYY-MM-DD'.
 * Returns null if invalid or incomplete.
 */
export function parseThaiDateInput(inputStr) {
  if (!inputStr) return null;
  const cleaned = inputStr.trim().replace(/[^0-9/]/g, '');
  const parts = cleaned.split('/');
  if (parts.length === 3) {
    const day = parseInt(parts[0], 10);
    const month = parseInt(parts[1], 10);
    const beYear = parseInt(parts[2], 10);
    if (!isNaN(day) && !isNaN(month) && !isNaN(beYear)) {
      const ceYear = beYear - 543;
      if (month >= 1 && month <= 12 && isValidDate(ceYear, month, day)) {
        return `${ceYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      }
    }
  }
  return null;
}

/**
 * Formats an ISO date string (YYYY-MM-DD or full ISO string) into DD/MM/BBBB (Thai Buddhist Era).
 * @param {string|Date} dateVal - Date string or Date object
 * @returns {string} Formatted date string in DD/MM/BBBB or '-' if invalid
 */
export function formatThaiDate(dateVal) {
  if (!dateVal) return '-';

  // If string starts with YYYY-MM-DD, parse year, month, day directly
  // This avoids any JavaScript Date UTC/local midnight timezone shifts
  const str = typeof dateVal === 'string' ? dateVal.trim() : (dateVal instanceof Date ? dateVal.toISOString() : String(dateVal));
  const isoDateMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);

  if (isoDateMatch) {
    const year = parseInt(isoDateMatch[1], 10);
    const month = isoDateMatch[2];
    const day = isoDateMatch[3];
    const beYear = year + 543;
    return `${day}/${month}/${beYear}`;
  }

  // Fallback for timestamps or arbitrary date formats using Intl.DateTimeFormat
  try {
    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return String(dateVal);
    const formatter = new Intl.DateTimeFormat('th-TH', {
      timeZone: 'Asia/Bangkok',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    });
    return formatter.format(d);
  } catch (e) {
    return String(dateVal);
  }
}

/**
 * Formats a date/timestamp into Thai Buddhist Era with time: DD/MM/BBBB HH:mm
 * @param {string|Date} dateVal - Date string or timestamp
 * @returns {string} Formatted date & time string or '-'
 */
export function formatThaiDateTime(dateVal) {
  if (!dateVal) return '-';

  try {
    // Check if it's already an SQLite timestamp 'YYYY-MM-DD HH:MM:SS'
    const sqlMatch = String(dateVal).trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
    if (sqlMatch) {
      const year = parseInt(sqlMatch[1], 10);
      const month = sqlMatch[2];
      const day = sqlMatch[3];
      const hours = sqlMatch[4];
      const minutes = sqlMatch[5];
      const beYear = year + 543;
      return `${day}/${month}/${beYear} ${hours}:${minutes}`;
    }

    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return String(dateVal);

    const formatter = new Intl.DateTimeFormat('th-TH', {
      timeZone: 'Asia/Bangkok',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    return formatter.format(d);
  } catch (e) {
    return String(dateVal);
  }
}

/**
 * Returns helper description text for native HTML date inputs or badges
 * @param {string} isoDate - YYYY-MM-DD
 * @returns {string} e.g. "พ.ศ. 2569 (21/10/2569)"
 */
export function getThaiDateInputHint(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate.trim())) {
    return 'ระบุวันที่ในปฏิทิน';
  }
  const formatted = formatThaiDate(isoDate);
  return `ตรงกับ พ.ศ. ${formatted}`;
}

/**
 * Returns current wall-clock parts in Asia/Bangkok (UTC+7),
 * completely independent of the browser's local timezone.
 */
export function getBangkokNowParts(nowMs = Date.now()) {
  const bkk = new Date(nowMs + 7 * 60 * 60 * 1000);
  const ceYear = bkk.getUTCFullYear();
  const month = bkk.getUTCMonth() + 1;
  const day = bkk.getUTCDate();
  const hour = bkk.getUTCHours();
  const minute = bkk.getUTCMinutes();
  const dateIso = `${ceYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const time24 = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return {
    ceYear,
    month,
    day,
    hour,
    minute,
    dateIso,
    time24,
    dateTimeIso: `${dateIso}T${time24}`
  };
}

/**
 * Pure string parser for Bangkok wall-clock datetime ('YYYY-MM-DDTHH:mm' or 'YYYY-MM-DD HH:mm:ss').
 * Never uses local browser timezone conversion.
 */
export function parseBangkokDateTimeParts(val) {
  if (!val) return null;
  const raw = String(val).trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const ceYear = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  const hour = parseInt(m[4], 10);
  const minute = parseInt(m[5], 10);
  if (!isValidDate(ceYear, month, day)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const dateIso = `${m[1]}-${m[2]}-${m[3]}`;
  const time24 = `${m[4]}:${m[5]}`;
  return {
    ceYear,
    month,
    day,
    hour,
    minute,
    dateIso,
    time24,
    dateTimeIso: `${dateIso}T${time24}`
  };
}

/**
 * Builds canonical API payload 'YYYY-MM-DDTHH:mm' (CE year, 24h Bangkok wall-clock).
 */
export function buildBangkokDateTimeIso(dateIso, hour, minute) {
  if (!dateIso || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateIso).trim())) return '';
  const h = Number(hour);
  const min = Number(minute);
  if (!Number.isInteger(h) || h < 0 || h > 23) return '';
  if (!Number.isInteger(min) || min < 0 || min > 59) return '';
  return `${String(dateIso).trim()}T${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/**
 * Formats Bangkok wall-clock datetime as split Thai B.E. date + 24h time:
 * { dateLabel: '30/11/2569', shortDateLabel: '30 พ.ย. 2569', timeLabel: '18:30 น.' }
 */
export function formatBangkokThaiDateTimeSplit(val) {
  const parts = parseBangkokDateTimeParts(val);
  if (parts) {
    const dd = String(parts.day).padStart(2, '0');
    const mm = String(parts.month).padStart(2, '0');
    const beYear = parts.ceYear + 543;
    const monthShort = THAI_MONTHS_SHORT[parts.month - 1] || mm;
    return {
      dateLabel: `${dd}/${mm}/${beYear}`,
      shortDateLabel: `${parts.day} ${monthShort} ${beYear}`,
      timeLabel: `${parts.time24} น.`
    };
  }
  return null;
}

/**
 * Formats Bangkok wall-clock datetime as 'DD/MM/พ.ศ. HH:mm น.' (e.g. '30/11/2569 13:36 น.').
 * Pure string formatting for wall-clock ISO so browser timezone never shifts the display.
 */
export function formatBangkokThaiDateTime(val) {
  if (!val) return '-';
  const split = formatBangkokThaiDateTimeSplit(val);
  if (split) {
    return `${split.dateLabel} ${split.timeLabel}`;
  }
  // Fallback for offset/UTC timestamps (e.g., ending with Z)
  try {
    const d = new Date(val);
    if (isNaN(d.getTime())) return String(val);
    const parts = getBangkokNowParts(d.getTime());
    const dd = String(parts.day).padStart(2, '0');
    const mm = String(parts.month).padStart(2, '0');
    return `${dd}/${mm}/${parts.ceYear + 543} ${parts.time24} น.`;
  } catch (_) {
    return String(val);
  }
}

// Pure Asia/Bangkok (UTC+7) Christmas & New Year seasonal window (Dec 20 – Jan 3)
// with user toggle persistence (localStorage) and preview query override (?holiday=1).
const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;
export const FESTIVE_STORAGE_KEY = 'pos_festive_theme';

export function getBangkokMonthDay(nowMs = Date.now()) {
  const bkk = new Date(nowMs + BANGKOK_OFFSET_MS);
  return {
    year: bkk.getUTCFullYear(),
    month: bkk.getUTCMonth() + 1, // 1..12
    day: bkk.getUTCDate()         // 1..31
  };
}

/**
 * Automatic seasonal window: December 20 through January 3 (inclusive), Asia/Bangkok time.
 */
export function isBangkokFestiveSeason(nowMs = Date.now()) {
  const { month, day } = getBangkokMonthDay(nowMs);
  return (month === 12 && day >= 20) || (month === 1 && day <= 3);
}

/**
 * Preview/Staging/Local host check. Never matches Production (bwork-pos.pages.dev).
 */
export function isFestivePreviewHost(hostname = '') {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.')) return true;
  if (host.includes('staging')) return true;
  if (host.startsWith('preview-')) return true;
  return false;
}

/**
 * Resolves initial festive theme state on load:
 * 1. Saved user preference in localStorage ('on' / 'off') always wins so user toggle persists across refresh.
 * 2. On preview/staging/local hosts without saved preference, ?holiday=1 / ?festive=1 opens festive theme immediately.
 * 3. Otherwise defaults to automatic Asia/Bangkok seasonal window (Dec 20 – Jan 3).
 */
export function getInitialFestiveThemeState({
  nowMs = Date.now(),
  hostname = typeof window !== 'undefined' ? window.location.hostname : '',
  search = typeof window !== 'undefined' ? window.location.search : '',
  storage = typeof window !== 'undefined' ? window.localStorage : null
} = {}) {
  try {
    const saved = storage?.getItem?.(FESTIVE_STORAGE_KEY);
    if (saved === 'on') return true;
    if (saved === 'off') return false;
  } catch (_) {}

  const params = new URLSearchParams(search || '');
  const overrideVal = (params.get('holiday') ?? params.get('festive') ?? '').trim().toLowerCase();
  if (isFestivePreviewHost(hostname)) {
    if (overrideVal === '1' || overrideVal === 'true' || overrideVal === 'preview') return true;
    if (overrideVal === '0' || overrideVal === 'false' || overrideVal === 'off') return false;
  }

  return isBangkokFestiveSeason(nowMs);
}

export function saveFestiveThemePreference(enabled, storage = typeof window !== 'undefined' ? window.localStorage : null) {
  try {
    storage?.setItem?.(FESTIVE_STORAGE_KEY, enabled ? 'on' : 'off');
  } catch (_) {}
}

// Backwards-compatible alias
export function isFestiveDashboardActive(options) {
  return getInitialFestiveThemeState({ ...options, storage: null });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FESTIVE_STORAGE_KEY,
  isBangkokFestiveSeason,
  isFestivePreviewHost,
  getInitialFestiveThemeState,
  saveFestiveThemePreference
} from '../src/utils/seasonalTheme.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.jsx'), 'utf8');
const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.css'), 'utf8');
const overlaySrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'FestiveSnowOverlay.jsx'), 'utf8');

const bkkMs = (iso) => Date.parse(`${iso}+07:00`);

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v))
  };
}

test('POS Festive Theme: Bangkok auto-window, toggle persistence, Light/Dark snow, Santa hat, and menu reset', async (t) => {
  await t.test('1. Auto-window defaults ON Dec 20 – Jan 3 Asia/Bangkok and OFF outside', () => {
    assert.equal(isBangkokFestiveSeason(bkkMs('2026-12-19T23:59:59')), false);
    assert.equal(isBangkokFestiveSeason(bkkMs('2026-12-20T00:00:00')), true);
    assert.equal(isBangkokFestiveSeason(bkkMs('2026-12-31T23:59:59')), true);
    assert.equal(isBangkokFestiveSeason(bkkMs('2027-01-01T00:00:00')), true);
    assert.equal(isBangkokFestiveSeason(bkkMs('2027-01-03T23:59:59')), true);
    assert.equal(isBangkokFestiveSeason(bkkMs('2027-01-04T00:00:00')), false);
  });

  await t.test('2. User toggle persists in localStorage any day of the year & overrides auto-default', () => {
    const offSeason = bkkMs('2026-12-08T20:10:00');
    const inSeason = bkkMs('2026-12-25T10:00:00');
    const storage = createMemoryStorage();

    // Off-season on Production without saved pref -> OFF
    assert.equal(getInitialFestiveThemeState({ nowMs: offSeason, hostname: 'bwork-pos.pages.dev', search: '', storage }), false);
    // User turns it ON -> saved in localStorage and stays ON on reload
    saveFestiveThemePreference(true, storage);
    assert.equal(storage.getItem(FESTIVE_STORAGE_KEY), 'on');
    assert.equal(getInitialFestiveThemeState({ nowMs: offSeason, hostname: 'bwork-pos.pages.dev', search: '', storage }), true);

    // User turns it OFF during Dec 25 -> stays OFF on reload
    saveFestiveThemePreference(false, storage);
    assert.equal(storage.getItem(FESTIVE_STORAGE_KEY), 'off');
    assert.equal(getInitialFestiveThemeState({ nowMs: inSeason, hostname: 'bwork-pos.pages.dev', search: '', storage }), false);
    // Saved 'off' even wins over ?holiday=1 on Preview reload
    assert.equal(getInitialFestiveThemeState({ nowMs: offSeason, hostname: 'preview-holiday-dashboard.bwork-pos-staging.pages.dev', search: '?holiday=1', storage }), false);

    // Preview ?holiday=1 works cleanly when no saved preference exists
    const freshStorage = createMemoryStorage();
    assert.equal(isFestivePreviewHost('preview-holiday-dashboard.bwork-pos-staging.pages.dev'), true);
    assert.equal(isFestivePreviewHost('bwork-pos.pages.dev'), false);
    assert.equal(getInitialFestiveThemeState({ nowMs: offSeason, hostname: 'preview-holiday-dashboard.bwork-pos-staging.pages.dev', search: '?holiday=1', storage: freshStorage }), true);
    assert.equal(getInitialFestiveThemeState({ nowMs: offSeason, hostname: 'bwork-pos.pages.dev', search: '?holiday=1', storage: freshStorage }), false);
  });

  await t.test('3. UI & CSS contract: Login/Loading crystals + logo hat, POS menu hat, toggle switch, Light/Dark snow & reduced motion', () => {
    assert.match(appSrc, /<FestiveSnowOverlay key="login" theme=\{theme\} includeCrystals \/>/);
    assert.match(appSrc, /key=\{isTransitioning \? 'loading' : `pos-\$\{activeTab\}`\}[\s\S]*includeCrystals/);
    assert.match(appSrc, /festive-santa-hat--login-logo/);
    assert.match(appSrc, /festive-santa-hat--loading-logo/);
    assert.match(cssSrc, /\.festive-santa-hat--login-logo[\s\S]*width:\s*48px;/);
    assert.match(cssSrc, /\.festive-santa-hat--loading-logo[\s\S]*width:\s*61px;/);
    assert.match(appSrc, /data-testid="festive-theme-toggle"/);
    assert.match(appSrc, /ธีมเทศกาล/);
    assert.match(appSrc, /FestiveSantaHat/);
    assert.match(cssSrc, /\.festive-snow-canvas[\s\S]*pointer-events:\s*none;/);
    assert.match(cssSrc, /\.festive-santa-hat[\s\S]*pointer-events:\s*none;/);
    assert.match(cssSrc, /\.festive-theme-toggle__label-mobile/);
    assert.match(overlaySrc, /prefers-reduced-motion:\s*reduce/);
    assert.match(overlaySrc, /visibilitychange/);
    assert.match(overlaySrc, /ctx\.shadowColor = 'rgba\(100, 134, 168, 0\.26\)'/);
    assert.match(overlaySrc, /createRadialGradient/);
    assert.match(overlaySrc, /drawCrystalFlake/);
    assert.match(appSrc, /santaVelvetRed/);
  });
});

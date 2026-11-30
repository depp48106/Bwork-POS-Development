import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SLIP_RECEIVED_BANNER_PATH,
  SLIP_RECEIVED_NOTICE_TEXT,
  resolveBookingAppBaseUrl,
  formatSlipReceivedThaiDateTime,
  buildLineSlipReceivedFlex,
  triggerLineSlipReceivedNotification
} from '../lineSlipReceived.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function createMockDb({ items = [], rooms = [], rejectedSlips = 0, settings = {} } = {}) {
  const claims = new Map();
  const history = [];
  const settingsMap = new Map(Object.entries(settings));
  let rejectedCount = rejectedSlips;

  return {
    _debug: { claims, history, setRejectedCount: (n) => { rejectedCount = n; } },
    prepare(sql) {
      const n = sql.replace(/\s+/g, ' ').trim();
      const stmt = {
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (n.includes("FROM slip_verifications WHERE booking_id = ? AND verification_status = 'rejected'")) {
            return { cnt: rejectedCount };
          }
          if (n.includes("FROM settings WHERE key = 'line_channel_access_token'")) {
            return settingsMap.has('line_channel_access_token')
              ? { value: settingsMap.get('line_channel_access_token') }
              : null;
          }
          if (n.startsWith('SELECT * FROM booking_items WHERE booking_id = ?')) {
            return items.find(i => i.booking_id === this.args[0]) || null;
          }
          if (n.startsWith('SELECT * FROM rooms WHERE id = ?')) {
            return rooms.find(r => r.id === this.args[0]) || null;
          }
          return null;
        },
        async run() {
          if (n.startsWith('INSERT INTO booking_history')) {
            history.push({ booking_id: this.args[0], details: this.args[1], created_at: this.args[2], sql: n });
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
      };
      return stmt;
    }
  };
}

function createMockClaimHelpers(db) {
  return {
    async acquireNotificationClaim(_db, bookingId, notificationType) {
      const key = `${bookingId}:${notificationType}`;
      const existing = db._debug.claims.get(key);
      if (existing && (existing.status === 'sent' || existing.status === 'processing')) {
        return { acquired: false, status: 'skipped', reason: 'already_notified', retryKey: existing.retryKey };
      }
      const claimToken = `ct-${Date.now()}-${Math.random()}`;
      const retryKey = existing?.retryKey || `rk-${bookingId}-${notificationType}`;
      db._debug.claims.set(key, { status: 'processing', claimToken, retryKey });
      return { acquired: true, claimToken, retryKey };
    },
    async finalizeNotificationClaim(_db, bookingId, notificationType, _claimToken, outcome) {
      const key = `${bookingId}:${notificationType}`;
      const cur = db._debug.claims.get(key);
      if (cur) {
        cur.status = outcome.status;
        cur.httpStatus = outcome.httpStatus || null;
        cur.errorMessage = outcome.errorMessage || null;
      }
    }
  };
}

test('LINE Slip-Received Flex Card & Automatic Trigger', async (t) => {
  await t.test('1. Banner PNG asset exists and Flex Message has dynamic booking info + env-aware URLs', () => {
    const bannerFile = path.join(ROOT, 'booking-app', 'public', 'line-banners', 'bwork-slip-received-banner.png');
    assert.ok(fs.existsSync(bannerFile), 'bwork-slip-received-banner.png must exist in booking-app/public/line-banners/');
    assert.ok(fs.statSync(bannerFile).size > 5000, 'Banner PNG should be a non-empty valid image');

    assert.equal(resolveBookingAppBaseUrl({ ENVIRONMENT: 'staging' }), 'https://bwork-booking-staging.pages.dev');
    assert.equal(resolveBookingAppBaseUrl({ ENVIRONMENT: 'production' }), 'https://bwork-booking.pages.dev');

    const booking = { id: 301, receipt_number: 'BK-2611301' };
    const item = { room_id: 4, start_time: '2026-12-02T14:00:00', end_time: '2026-12-02T15:00:00' };
    const room = { id: 4, name: 'Mars (301)' };

    assert.equal(formatSlipReceivedThaiDateTime(item, booking), '2 ธ.ค. 2569 · 14:00–15:00 น.');

    const flexStaging = buildLineSlipReceivedFlex(booking, item, room, { env: { ENVIRONMENT: 'staging' } });
    assert.equal(flexStaging.type, 'flex');
    assert.equal(flexStaging.contents.hero.url, `https://bwork-booking-staging.pages.dev${SLIP_RECEIVED_BANNER_PATH}`);
    const jsonStr = JSON.stringify(flexStaging);
    assert.ok(jsonStr.includes('BK-2611301'));
    assert.ok(jsonStr.includes('Mars (301)'));
    assert.ok(jsonStr.includes('2 ธ.ค. 2569 · 14:00–15:00 น.'));
    assert.ok(jsonStr.includes(SLIP_RECEIVED_NOTICE_TEXT));
    assert.equal(flexStaging.contents.footer.contents[0].action.label, 'เช็กสถานะการจอง');
    assert.equal(flexStaging.contents.footer.contents[0].action.uri, 'https://bwork-booking-staging.pages.dev/status');
    // Must not leak contact or access_token in URI
    assert.ok(!flexStaging.contents.footer.contents[0].action.uri.includes('contact='));
    assert.ok(!flexStaging.contents.footer.contents[0].action.uri.includes('token='));
  });

  await t.test('2. Sends once on accepted slip, deduplicates retry, resends after rejection + new slip, never affects booking_confirmation', async () => {
    const db = createMockDb({
      items: [{ booking_id: 500, room_id: 4, start_time: '2026-12-02T14:00:00', end_time: '2026-12-02T15:00:00' }],
      rooms: [{ id: 4, name: 'Mars (301)' }],
      rejectedSlips: 0,
      settings: { line_channel_access_token: 'mock-oa-token' }
    });
    const env = { DB: db, ENVIRONMENT: 'staging' };
    const { acquireNotificationClaim, finalizeNotificationClaim } = createMockClaimHelpers(db);
    const sentDispatches = [];
    const dispatchLineMessagePush = async (_env, _token, req) => {
      sentDispatches.push(req);
      return { ok: true, sent: true, mocked: false, status: 200 };
    };
    const isServerConfirmedLineBinding = ({ lineUserId, isVerified }) => Boolean(lineUserId && isVerified === 1);

    const booking = {
      id: 500,
      receipt_number: 'BK-2611500',
      payment_status: 'reviewing',
      slip_verify_status: 'pending_manual',
      line_user_id: 'U_CUSTOMER_VERIFIED_01',
      line_user_id_verified: 1
    };

    // First accepted slip -> sends once to individual customer
    const r1 = await triggerLineSlipReceivedNotification(env, booking, {
      isServerConfirmedLineBinding, acquireNotificationClaim, finalizeNotificationClaim, dispatchLineMessagePush
    });
    assert.equal(r1.success, true);
    assert.equal(r1.sent, true);
    assert.equal(r1.notification_type, 'slip_received:r0');
    assert.equal(sentDispatches.length, 1);
    assert.equal(sentDispatches[0].to, 'U_CUSTOMER_VERIFIED_01');

    // Duplicate / retry upload in same reviewing cycle -> deduplicated (no second send!)
    const rDup = await triggerLineSlipReceivedNotification(env, booking, {
      isServerConfirmedLineBinding, acquireNotificationClaim, finalizeNotificationClaim, dispatchLineMessagePush
    });
    assert.equal(rDup.sent, false);
    assert.equal(rDup.deduplicated, true);
    assert.equal(sentDispatches.length, 1);

    // Staff rejects slip -> rejectedSlips becomes 1 -> customer uploads new slip -> sends again with slip_received:r1!
    db._debug.setRejectedCount(1);
    const rResubmit = await triggerLineSlipReceivedNotification(env, booking, {
      isServerConfirmedLineBinding, acquireNotificationClaim, finalizeNotificationClaim, dispatchLineMessagePush
    });
    assert.equal(rResubmit.success, true);
    assert.equal(rResubmit.sent, true);
    assert.equal(rResubmit.notification_type, 'slip_received:r1');
    assert.equal(sentDispatches.length, 2);

    // Existing booking_confirmation claim key remains completely independent
    const confirmClaim = await acquireNotificationClaim(db, 500, 'booking_confirmation');
    assert.equal(confirmClaim.acquired, true);
  });

  await t.test('3. Skips on unattached booking, unlinked/unverified LINE user, and records LINE failure without throwing', async () => {
    const db = createMockDb({
      items: [{ booking_id: 501, room_id: 4, start_time: '2026-12-02T14:00:00', end_time: '2026-12-02T15:00:00' }],
      rooms: [{ id: 4, name: 'Mars (301)' }],
      settings: { line_channel_access_token: 'mock-oa-token' }
    });
    const env = { DB: db, ENVIRONMENT: 'staging' };
    const { acquireNotificationClaim, finalizeNotificationClaim } = createMockClaimHelpers(db);
    const isServerConfirmedLineBinding = ({ lineUserId, isVerified }) => Boolean(lineUserId && isVerified === 1);

    // Pending booking without slip -> skipped
    const rPending = await triggerLineSlipReceivedNotification(env, {
      id: 501, payment_status: 'pending', slip_verify_status: null, line_user_id: 'U1', line_user_id_verified: 1
    }, { isServerConfirmedLineBinding, acquireNotificationClaim, finalizeNotificationClaim, dispatchLineMessagePush: async () => ({ ok: true }) });
    assert.equal(rPending.status, 'skipped');
    assert.equal(rPending.reason, 'not_pending_review');

    // Customer not linked to LINE -> skipped
    const rNoLine = await triggerLineSlipReceivedNotification(env, {
      id: 501, payment_status: 'reviewing', slip_verify_status: 'pending_manual', line_user_id: null, line_user_id_verified: 0
    }, { isServerConfirmedLineBinding, acquireNotificationClaim, finalizeNotificationClaim, dispatchLineMessagePush: async () => ({ ok: true }) });
    assert.equal(rNoLine.status, 'skipped');
    assert.equal(rNoLine.reason, 'line_not_linked_or_unverified');

    // LINE API 500 failure -> returns status 'failed', logs history, does NOT throw
    const rFail = await triggerLineSlipReceivedNotification(env, {
      id: 501, receipt_number: 'BK-2611501', payment_status: 'reviewing', slip_verify_status: 'pending_manual', line_user_id: 'U_VERIFIED', line_user_id_verified: 1
    }, {
      isServerConfirmedLineBinding,
      acquireNotificationClaim,
      finalizeNotificationClaim,
      dispatchLineMessagePush: async () => ({ ok: false, sent: false, mocked: false, status: 500, reason: 'line_api_error' })
    });
    assert.equal(rFail.status, 'failed');
    assert.equal(rFail.http_status, 500);
    assert.ok(db._debug.history.some(h => h.sql.includes('line_slip_received_failed')));
  });
});

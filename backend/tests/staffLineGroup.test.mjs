import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STAFF_LINE_TEST_MESSAGE_TEXT,
  isStrictAdminUser,
  parseStaffLinkCommand,
  computeLineSignature,
  verifyLineWebhookSignature,
  getStaffLineGroupState,
  createStaffLineLinkCode,
  confirmPendingStaffLineGroup,
  sendStaffLineGroupTestMessage,
  processLineWebhookEvents,
  handleLineWebhookRequest
} from '../staffLineGroup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

/**
 * Lightweight in-memory D1 mock supporting the exact SQL statements used by staffLineGroup.mjs
 */
function createMockD1(initialSettings = {}, mockOpts = {}) {
  const settings = new Map(Object.entries(initialSettings));
  const tokens = [];
  let tokenSeq = 1;
  let groupRow = null;
  let failPendingGroupSaveRemaining = mockOpts.failPendingGroupSaveOnce ? 1 : 0;

  return {
    _debug: { settings, tokens, getGroupRow: () => groupRow },
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      const stmt = {
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
        async run() {
          if (normalized.startsWith('CREATE TABLE IF NOT EXISTS')) {
            return { meta: { changes: 0 } };
          }
          if (normalized.startsWith('UPDATE staff_line_link_tokens SET expires_at = ?')) {
            const [newExp, nowIso] = this.args;
            let changes = 0;
            for (const t of tokens) {
              if (t.used_at === null && t.expires_at > nowIso) {
                t.expires_at = newExp;
                changes++;
              }
            }
            return { meta: { changes } };
          }
          if (normalized.startsWith('INSERT INTO staff_line_link_tokens')) {
            const [code, created_by, created_at, expires_at] = this.args;
            tokens.push({
              id: tokenSeq++,
              code,
              created_by,
              created_at,
              expires_at,
              used_at: null,
              used_group_id: null,
              used_group_name: null,
              webhook_event_id: null
            });
            return { meta: { changes: 1 } };
          }
          if (normalized.startsWith('UPDATE staff_line_link_tokens SET used_at = NULL')) {
            const [code, usedAt] = this.args;
            let changes = 0;
            for (const t of tokens) {
              if (t.code === code && t.used_at === usedAt) {
                t.used_at = null;
                t.used_group_id = null;
                t.used_group_name = null;
                t.webhook_event_id = null;
                changes = 1;
                break;
              }
            }
            return { meta: { changes } };
          }
          if (normalized.startsWith('UPDATE staff_line_link_tokens SET used_at = ?')) {
            let used_at, used_group_id, used_group_name, webhook_event_id, code, nowIso;
            if (normalized.includes('used_group_name = ?')) {
              [used_at, used_group_id, used_group_name, webhook_event_id, code, nowIso] = this.args;
            } else {
              [used_at, used_group_id, webhook_event_id, code, nowIso] = this.args;
              used_group_name = null;
            }
            let changes = 0;
            for (const t of tokens) {
              if (t.code === code && t.used_at === null && t.expires_at > nowIso) {
                t.used_at = used_at;
                t.used_group_id = used_group_id;
                t.used_group_name = used_group_name;
                t.webhook_event_id = webhook_event_id;
                changes = 1;
                break;
              }
            }
            return { meta: { changes } };
          }
          if (normalized.startsWith('UPDATE staff_line_link_tokens SET used_group_name = ?')) {
            const [groupName, code] = this.args;
            for (const t of tokens) {
              if (t.code === code) {
                t.used_group_name = groupName;
              }
            }
            return { meta: { changes: 1 } };
          }
          if (normalized.startsWith('INSERT INTO staff_line_notification_group')) {
            if (failPendingGroupSaveRemaining > 0) {
              failPendingGroupSaveRemaining--;
              throw new Error('Simulated D1 write failure on staff_line_notification_group');
            }
            const [pending_group_id, pending_group_name, pending_received_at, pending_code, updated_at] = this.args;
            if (!groupRow) {
              groupRow = {
                id: 1,
                status: 'unlinked',
                confirmed_group_id: null,
                confirmed_group_name: null,
                confirmed_by: null,
                confirmed_at: null,
                pending_group_id,
                pending_group_name,
                pending_received_at,
                pending_code,
                updated_at
              };
            } else {
              groupRow.pending_group_id = pending_group_id;
              groupRow.pending_group_name = pending_group_name;
              groupRow.pending_received_at = pending_received_at;
              groupRow.pending_code = pending_code;
              groupRow.updated_at = updated_at;
            }
            return { meta: { changes: 1 } };
          }
          if (normalized.startsWith("UPDATE staff_line_notification_group SET status = 'linked'")) {
            const [confirmed_by, confirmed_at, updated_at] = this.args;
            if (groupRow) {
              groupRow.status = 'linked';
              groupRow.confirmed_group_id = groupRow.pending_group_id;
              groupRow.confirmed_group_name = groupRow.pending_group_name;
              groupRow.confirmed_by = confirmed_by;
              groupRow.confirmed_at = confirmed_at;
              groupRow.pending_group_id = null;
              groupRow.pending_group_name = null;
              groupRow.pending_received_at = null;
              groupRow.pending_code = null;
              groupRow.updated_at = updated_at;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          throw new Error(`Unhandled mock D1 run SQL: ${normalized}`);
        },
        async first() {
          if (normalized.includes("FROM settings WHERE key = 'line_channel_access_token'")) {
            return settings.has('line_channel_access_token')
              ? { value: settings.get('line_channel_access_token') }
              : null;
          }
          if (normalized.includes("FROM settings WHERE key = 'line_channel_secret'")) {
            return settings.has('line_channel_secret')
              ? { value: settings.get('line_channel_secret') }
              : null;
          }
          if (normalized.startsWith('SELECT * FROM staff_line_notification_group') ||
              normalized.startsWith('SELECT status, confirmed_group_id')) {
            return groupRow ? { ...groupRow } : null;
          }
          if (normalized.startsWith('SELECT id, code, used_at, expires_at, webhook_event_id FROM staff_line_link_tokens')) {
            const [code] = this.args;
            const found = tokens.find(t => t.code === code);
            return found ? { ...found } : null;
          }
          if (normalized.startsWith('SELECT code, created_at, expires_at FROM staff_line_link_tokens')) {
            const [nowIso] = this.args;
            const active = tokens
              .filter(t => t.used_at === null && t.expires_at > nowIso)
              .sort((a, b) => b.id - a.id);
            return active[0] ? { ...active[0] } : null;
          }
          throw new Error(`Unhandled mock D1 first SQL: ${normalized}`);
        }
      };
      return stmt;
    }
  };
}

test('Staff LINE Notification Group: Signature, Linking, Admin Auth, Isolation, and Test Push', async (t) => {
  await t.test('1. Webhook signature verification validates HMAC-SHA256 and rejects invalid/missing signatures', async () => {
    const secret = 'test-channel-secret-12345';
    const rawBody = JSON.stringify({ events: [{ type: 'message', source: { type: 'group', groupId: 'C123' } }] });
    const validSig = await computeLineSignature(rawBody, secret);

    assert.equal(await verifyLineWebhookSignature(rawBody, validSig, secret), true);
    assert.equal(await verifyLineWebhookSignature(rawBody + ' ', validSig, secret), false);
    assert.equal(await verifyLineWebhookSignature(rawBody, 'invalid-sig', secret), false);
    assert.equal(await verifyLineWebhookSignature(rawBody, '', secret), false);
    assert.equal(await verifyLineWebhookSignature(rawBody, validSig, ''), false);
  });

  await t.test('2. Strict Admin-only permission enforcement in backend helper, worker.js, and DoorAccessSettings.jsx', () => {
    assert.equal(isStrictAdminUser({ role: 'admin', username: 'boss' }), true);
    assert.equal(isStrictAdminUser({ role: 'staff', username: 'admin' }), true);
    assert.equal(isStrictAdminUser({ role: 'staff', username: 'frontdesk', permissions: 'admin-dooraccess' }), false);
    assert.equal(isStrictAdminUser({ role: 'manager', username: 'mgr' }), false);
    assert.equal(isStrictAdminUser(null), false);

    const workerSrc = fs.readFileSync(path.join(ROOT, 'backend', 'worker.js'), 'utf8');
    const staffGroupUiSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'components', 'StaffLineGroupSettings.jsx'), 'utf8');
    assert.match(workerSrc, /\/api\/settings\/staff-line-group/);
    assert.match(workerSrc, /isStrictAdminUser\(auth\.user\)/);
    assert.match(staffGroupUiSrc, /กลุ่มแจ้งเตือนพนักงาน/);
    assert.match(staffGroupUiSrc, /เชื่อมกลุ่ม LINE/);
    assert.match(staffGroupUiSrc, /ยืนยันกลุ่มนี้/);
    assert.match(staffGroupUiSrc, /ส่งข้อความทดสอบ/);
    assert.match(staffGroupUiSrc, /if \(!isAdminUser\)/);
  });

  await t.test('3. Group linking: success -> pending -> Admin confirm -> linked; rejects reused/duplicate and expired codes', async () => {
    const db = createMockD1({
      line_channel_access_token: 'mock-oa-token',
      line_channel_secret: 'mock-oa-secret'
    });
    const env = { DB: db };
    const t0 = Date.parse('2026-11-30T03:00:00.000Z');

    // Initial state: unlinked, test message blocked
    const initState = await getStaffLineGroupState(env, t0);
    assert.equal(initState.status, 'unlinked');
    assert.equal(initState.confirmed_group, null);
    const blockedTest = await sendStaffLineGroupTestMessage(env);
    assert.equal(blockedTest.ok, false);
    assert.equal(blockedTest.httpStatus, 400);

    // Admin generates one-time code
    const created = await createStaffLineLinkCode(env, 'admin', { nowMs: t0, ttlMinutes: 15, code: 'BW8K2M9P' });
    assert.equal(created.command, '/bwork-link BW8K2M9P');
    assert.equal(parseStaffLinkCommand(created.command), 'BW8K2M9P');

    // Mock LINE Group Summary API
    const summaryCalls = [];
    const mockFetch = async (url) => {
      summaryCalls.push(url);
      if (url.includes('/v2/bot/group/C_STAFF_GROUP_001/summary')) {
        return {
          ok: true,
          json: async () => ({ groupId: 'C_STAFF_GROUP_001', groupName: 'ทีมงาน Bwork Tower' })
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    // Group sends /bwork-link BW8K2M9P at t0 + 2 min -> recorded as PENDING (not auto-confirmed, no reply)
    const linkEvent = {
      type: 'message',
      webhookEventId: 'evt-001',
      source: { type: 'group', groupId: 'C_STAFF_GROUP_001' },
      message: { id: 'msg-001', type: 'text', text: '/bwork-link BW8K2M9P' }
    };
    const res1 = await processLineWebhookEvents(env, [linkEvent], {
      nowMs: t0 + 2 * 60 * 1000,
      fetchImpl: mockFetch
    });
    assert.equal(res1.groupEventsHandled, 1);
    assert.equal(res1.customerEventsForwarded, 0);
    assert.equal(res1.results[0].action, 'pending_link_recorded');
    assert.equal(res1.results[0].group_name, 'ทีมงาน Bwork Tower');
    assert.equal(res1.results[0].replied, false);
    assert.equal(summaryCalls.length, 1);

    // Still unlinked until Admin clicks "ยืนยันกลุ่มนี้"
    const pendingState = await getStaffLineGroupState(env, t0 + 3 * 60 * 1000);
    assert.equal(pendingState.status, 'unlinked');
    assert.equal(pendingState.pending_group.group_name, 'ทีมงาน Bwork Tower');
    assert.equal(pendingState.confirmed_group, null);

    // Duplicate webhook delivery OR reuse of same code from another group -> REJECTED
    const dupEvent = {
      type: 'message',
      webhookEventId: 'evt-001',
      source: { type: 'group', groupId: 'C_OTHER_GROUP_999' },
      message: { id: 'msg-002', type: 'text', text: '/bwork-link BW8K2M9P' }
    };
    const resDup = await processLineWebhookEvents(env, [dupEvent], {
      nowMs: t0 + 3 * 60 * 1000,
      fetchImpl: mockFetch
    });
    assert.equal(resDup.results[0].action, 'link_rejected');
    assert.equal(resDup.results[0].replied, false);
    // Pending group must remain unchanged (not overwritten by other group!)
    const stillPending = await getStaffLineGroupState(env, t0 + 3 * 60 * 1000);
    assert.equal(stillPending.pending_group.group_name, 'ทีมงาน Bwork Tower');

    // Expired code test: create code2 at t0 + 4 min (expires at t0 + 19 min), send at t0 + 20 min -> REJECTED
    await createStaffLineLinkCode(env, 'admin', { nowMs: t0 + 4 * 60 * 1000, ttlMinutes: 15, code: 'EXPIRED99' });
    const expEvent = {
      type: 'message',
      webhookEventId: 'evt-exp',
      source: { type: 'group', groupId: 'C_EXPIRED_GROUP' },
      message: { id: 'msg-exp', type: 'text', text: '/bwork-link EXPIRED99' }
    };
    const resExp = await processLineWebhookEvents(env, [expEvent], {
      nowMs: t0 + 20 * 60 * 1000,
      fetchImpl: mockFetch
    });
    assert.equal(resExp.results[0].action, 'link_rejected');
    assert.equal(resExp.results[0].replied, false);

    // Admin confirms pending group -> transitions to linked
    const confirmed = await confirmPendingStaffLineGroup(env, 'admin', { nowMs: t0 + 5 * 60 * 1000 });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.status, 'linked');
    assert.equal(confirmed.confirmed_group.group_name, 'ทีมงาน Bwork Tower');
    assert.equal(confirmed.pending_group, null);
  });

  await t.test('4. Group messages NEVER trigger 1-on-1 customer booking flow and NEVER reply; 1-on-1 chat NEVER links group', async () => {
    const db = createMockD1({ line_channel_access_token: 'mock-oa-token' });
    const env = { DB: db };
    const t0 = Date.parse('2026-11-30T04:00:00.000Z');
    await createStaffLineLinkCode(env, 'admin', { nowMs: t0, ttlMinutes: 15, code: 'PRIVATE11' });

    const customerForwarded = [];
    const mixedEvents = [
      // Normal chatter in group -> ignored, no reply, not forwarded to customer booking
      {
        type: 'message',
        source: { type: 'group', groupId: 'C_STAFF_GROUP_001' },
        message: { id: 'm1', type: 'text', text: 'สวัสดีครับ มีห้องว่างไหม' }
      },
      // 1-on-1 user sending /bwork-link -> MUST NOT link group, stays in 1-on-1 customer flow
      {
        type: 'message',
        source: { type: 'user', userId: 'U_CUSTOMER_001' },
        message: { id: 'm2', type: 'text', text: '/bwork-link PRIVATE11' }
      },
      // Normal 1-on-1 customer booking message -> forwarded cleanly
      {
        type: 'message',
        source: { type: 'user', userId: 'U_CUSTOMER_002' },
        message: { id: 'm3', type: 'text', text: 'จองห้องประชุม' }
      }
    ];

    const processed = await processLineWebhookEvents(env, mixedEvents, {
      nowMs: t0 + 60 * 1000,
      onCustomerPrivateEvent: async (ev) => customerForwarded.push(ev)
    });

    assert.equal(processed.groupEventsHandled, 1);
    assert.equal(processed.customerEventsForwarded, 2);
    assert.equal(processed.results[0].action, 'ignored_normal_message');
    assert.equal(processed.results[0].replied, false);
    assert.equal(customerForwarded.length, 2);
    assert.equal(customerForwarded[0].source.userId, 'U_CUSTOMER_001');
    assert.equal(customerForwarded[1].source.userId, 'U_CUSTOMER_002');

    // Code PRIVATE11 must still be unused and no pending group created from 1-on-1 chat
    const state = await getStaffLineGroupState(env, t0 + 60 * 1000);
    assert.equal(state.pending_group, null);
    assert.equal(state.active_link_command.code, 'PRIVATE11');
  });

  await t.test('5. Send test message uses server-stored groupId, exact text with zero PIN/booker data, and handles errors', async () => {
    const db = createMockD1({ line_channel_access_token: 'mock-oa-token' });
    const env = { DB: db };
    const t0 = Date.parse('2026-11-30T05:00:00.000Z');

    await createStaffLineLinkCode(env, 'admin', { nowMs: t0, code: 'TESTMSG1' });
    await processLineWebhookEvents(env, [{
      type: 'message',
      source: { type: 'group', groupId: 'C_CONFIRMED_GROUP_777' },
      message: { id: 'm-ok', type: 'text', text: '/bwork-link TESTMSG1' }
    }], { nowMs: t0 + 1000, mockGroupName: 'กลุ่มแจ้งเตือน Bwork' });
    await confirmPendingStaffLineGroup(env, 'admin', { nowMs: t0 + 2000 });

    // Capture push request payload
    const pushRequests = [];
    const mockPushOk = async (url, init) => {
      pushRequests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const okRes = await sendStaffLineGroupTestMessage(env, { fetchImpl: mockPushOk });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.sent, true);
    assert.equal(pushRequests.length, 1);
    assert.equal(pushRequests[0].url, 'https://api.line.me/v2/bot/message/push');
    assert.equal(pushRequests[0].body.to, 'C_CONFIRMED_GROUP_777');
    assert.deepEqual(pushRequests[0].body.messages, [
      { type: 'text', text: STAFF_LINE_TEST_MESSAGE_TEXT }
    ]);
    assert.equal(STAFF_LINE_TEST_MESSAGE_TEXT, 'ทดสอบการแจ้งเตือนจาก Bwork POS');
    assert.ok(!JSON.stringify(pushRequests[0].body).includes('PIN'), 'Test message must contain no PIN');

    // Staging/Mock mode never sends live push
    const mockEnvRes = await sendStaffLineGroupTestMessage({ ...env, DISABLE_LIVE_LINE: 'true' });
    assert.equal(mockEnvRes.ok, true);
    assert.equal(mockEnvRes.mocked, true);
    assert.equal(mockEnvRes.sent, false);

    // LINE API 403 error returns clear Thai failure reason
    const errRes = await sendStaffLineGroupTestMessage(env, {
      fetchImpl: async () => ({
        ok: false,
        status: 403,
        json: async () => ({ message: 'The bot is not a member of the group' })
      })
    });
    assert.equal(errRes.ok, false);
    assert.match(errRes.error, /ไม่สามารถส่งข้อความเข้ากลุ่มได้/);
  });

  await t.test('6. Fast-200 webhook ACK with ctx.waitUntil() under slow LINE Group Summary API (2200ms) + worker.js bypasses ensureD1Schema', async () => {
    // Verify worker.js routes /api/line/webhook BEFORE ensureD1Schema(env)
    const workerSrc = fs.readFileSync(path.join(ROOT, 'backend', 'worker.js'), 'utf8');
    const webhookIdx = workerSrc.indexOf("if (pathname === '/api/line/webhook')");
    const ensureSchemaIdx = workerSrc.indexOf('await ensureD1Schema(env);');
    assert.ok(webhookIdx > 0 && ensureSchemaIdx > 0, 'Both /api/line/webhook and ensureD1Schema must exist in worker.js');
    assert.ok(webhookIdx < ensureSchemaIdx, '/api/line/webhook must run BEFORE ensureD1Schema(env) to avoid cold-start timeout');

    const secret = 'mock-oa-secret-fast-ack';
    const db = createMockD1({
      line_channel_access_token: 'mock-oa-token',
      line_channel_secret: secret
    });
    const env = { DB: db };
    const t0 = Date.parse('2026-11-30T06:18:35.000Z');
    await createStaffLineLinkCode(env, 'admin', { nowMs: t0, ttlMinutes: 15, code: 'FAST200X' });

    // Simulate slow LINE Group Summary API (2,200 ms — longer than LINE's ~1.8s webhook timeout)
    const slowLineApiFetch = async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 2200));
      if (url.includes('/v2/bot/group/C_SLOW_GROUP_001/summary')) {
        return {
          ok: true,
          json: async () => ({ groupId: 'C_SLOW_GROUP_001', groupName: 'กลุ่มแจ้งเตือนพนักงาน Bwork' })
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const rawBody = JSON.stringify({
      events: [{
        type: 'message',
        webhookEventId: 'evt-slow-001',
        source: { type: 'group', groupId: 'C_SLOW_GROUP_001' },
        message: { id: 'msg-slow-001', type: 'text', text: '/bwork-link FAST200X' }
      }]
    });
    const sig = await computeLineSignature(rawBody, secret);
    const req = new Request('https://api.example.com/api/line/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Line-Signature': sig
      },
      body: rawBody
    });

    const waitUntilPromises = [];
    const ctx = { waitUntil: (p) => waitUntilPromises.push(p) };

    const startMs = Date.now();
    const res = await handleLineWebhookRequest(req, env, ctx, {}, {
      nowMs: t0 + 30_000,
      fetchImpl: slowLineApiFetch,
      groupSummaryTimeoutMs: 5000
    });
    const ackDurationMs = Date.now() - startMs;

    assert.equal(res.status, 200, 'Webhook must immediately return HTTP 200');
    assert.ok(ackDurationMs < 300, `Webhook ACK took ${ackDurationMs}ms, expected < 300ms (must not block on 2200ms LINE API)`);
    assert.equal(waitUntilPromises.length, 1, 'Group link command must be scheduled via ctx.waitUntil');

    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.group_events_queued, 1);

    // Wait for background ctx.waitUntil task to complete
    await Promise.all(waitUntilPromises);

    // Admin in POS must now see pending group name and be able to click "ยืนยันกลุ่มนี้"
    const state = await getStaffLineGroupState(env, t0 + 35_000);
    assert.equal(state.status, 'unlinked');
    assert.equal(state.pending_group?.group_name, 'กลุ่มแจ้งเตือนพนักงาน Bwork');

    const confirmed = await confirmPendingStaffLineGroup(env, 'admin', { nowMs: t0 + 40_000 });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.status, 'linked');
    assert.equal(confirmed.confirmed_group?.group_name, 'กลุ่มแจ้งเตือนพนักงาน Bwork');
  });

  await t.test('7. Concurrent / duplicate webhook redelivery processes link code only once', async () => {
    const db = createMockD1({
      line_channel_access_token: 'mock-oa-token',
      line_channel_secret: 'mock-secret'
    });
    const env = { DB: db };
    const t0 = Date.parse('2026-11-30T06:20:00.000Z');
    await createStaffLineLinkCode(env, 'admin', { nowMs: t0, ttlMinutes: 15, code: 'RACE9999' });

    const delayedFetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return {
        ok: true,
        json: async () => ({ groupId: 'C_RACE_GROUP', groupName: 'ทีมหน้าเคาน์เตอร์' })
      };
    };

    const ev = {
      type: 'message',
      webhookEventId: 'evt-race-1',
      source: { type: 'group', groupId: 'C_RACE_GROUP' },
      message: { id: 'm-race-1', type: 'text', text: '/bwork-link RACE9999' }
    };

    // Fire 2 concurrent deliveries for the exact same code
    const [r1, r2] = await Promise.all([
      processLineWebhookEvents(env, [ev], { nowMs: t0 + 5000, fetchImpl: delayedFetch }),
      processLineWebhookEvents(env, [ev], { nowMs: t0 + 5000, fetchImpl: delayedFetch })
    ]);

    const actions = [r1.results[0].action, r2.results[0].action].sort();
    assert.deepEqual(actions, ['link_rejected', 'pending_link_recorded']);

    const state = await getStaffLineGroupState(env, t0 + 6000);
    assert.equal(state.pending_group?.group_name, 'ทีมหน้าเคาน์เตอร์');
  });

  await t.test('8. Failed D1 pending group save rolls back token so one-time code is NOT burned', async () => {
    const db = createMockD1(
      { line_channel_access_token: 'mock-oa-token', line_channel_secret: 'mock-secret' },
      { failPendingGroupSaveOnce: true }
    );
    const env = { DB: db };
    const t0 = Date.parse('2026-11-30T06:25:00.000Z');
    await createStaffLineLinkCode(env, 'admin', { nowMs: t0, ttlMinutes: 15, code: 'SAFE4321' });

    const ev = {
      type: 'message',
      webhookEventId: 'evt-rollback-1',
      source: { type: 'group', groupId: 'C_SAFE_GROUP' },
      message: { id: 'm-safe-1', type: 'text', text: '/bwork-link SAFE4321' }
    };

    // First attempt fails on staff_line_notification_group write -> token MUST be rolled back
    const failRes = await processLineWebhookEvents(env, [ev], {
      nowMs: t0 + 5000,
      mockGroupName: 'กลุ่มสำรองปลอดภัย'
    });
    assert.equal(failRes.results[0].action, 'link_save_failed');
    assert.equal(failRes.results[0].rolled_back, true);

    const stateAfterFail = await getStaffLineGroupState(env, t0 + 6000);
    assert.equal(stateAfterFail.pending_group, null);
    assert.equal(stateAfterFail.active_link_command?.code, 'SAFE4321', 'Code must remain active after rollback');

    // Retry with the same code succeeds cleanly
    const retryRes = await processLineWebhookEvents(env, [ev], {
      nowMs: t0 + 7000,
      mockGroupName: 'กลุ่มสำรองปลอดภัย'
    });
    assert.equal(retryRes.results[0].action, 'pending_link_recorded');
    const stateAfterRetry = await getStaffLineGroupState(env, t0 + 8000);
    assert.equal(stateAfterRetry.pending_group?.group_name, 'กลุ่มสำรองปลอดภัย');
  });

  await t.test('9. 1-on-1 customer chat events remain isolated in handleLineWebhookRequest', async () => {
    const secret = 'mock-oa-secret-cust';
    const db = createMockD1({ line_channel_secret: secret });
    const env = { DB: db };
    const rawBody = JSON.stringify({
      events: [{
        type: 'message',
        source: { type: 'user', userId: 'U_CUST_777' },
        message: { id: 'm-c1', type: 'text', text: 'จองห้องประชุม' }
      }]
    });
    const sig = await computeLineSignature(rawBody, secret);
    const req = new Request('https://api.example.com/api/line/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Line-Signature': sig },
      body: rawBody
    });

    const waitUntilPromises = [];
    const forwarded = [];
    const res = await handleLineWebhookRequest(
      req,
      env,
      { waitUntil: (p) => waitUntilPromises.push(p) },
      {},
      { onCustomerPrivateEvent: async (ev) => forwarded.push(ev) }
    );
    assert.equal(res.status, 200);
    assert.equal(waitUntilPromises.length, 0, '1-on-1 customer chat must not schedule group link task');
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].source.userId, 'U_CUST_777');
  });
});

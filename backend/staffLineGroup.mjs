// Staff LINE Notification Group module
// - Isolated from customer booking LINE destinations (bookings.line_user_id)
// - Admin-only management, one-time expiring group link codes, webhook signature verification,
//   group vs 1-on-1 event separation, Admin confirmation before saving, and test push message.

export const STAFF_LINE_LINK_COMMAND_PREFIX = '/bwork-link';
export const STAFF_LINE_LINK_TTL_MINUTES = 15;
export const STAFF_LINE_TEST_MESSAGE_TEXT = 'ทดสอบการแจ้งเตือนจาก Bwork POS';

const LINK_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LINK_CODE_LENGTH = 8;

export function isStrictAdminUser(user) {
  if (!user) return false;
  const role = String(user.role || '').toLowerCase().trim();
  const username = String(user.username || '').toLowerCase().trim();
  return role === 'admin' || username === 'admin';
}

export async function ensureStaffLineGroupTables(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS staff_line_link_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      used_group_id TEXT,
      used_group_name TEXT,
      webhook_event_id TEXT
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS staff_line_notification_group (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      status TEXT NOT NULL DEFAULT 'unlinked',
      confirmed_group_id TEXT,
      confirmed_group_name TEXT,
      confirmed_by TEXT,
      confirmed_at TEXT,
      pending_group_id TEXT,
      pending_group_name TEXT,
      pending_received_at TEXT,
      pending_code TEXT,
      updated_at TEXT NOT NULL
    )
  `).run();
}

export function generateOneTimeLinkCode() {
  const bytes = new Uint8Array(LINK_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < LINK_CODE_LENGTH; i++) {
    out += LINK_CODE_ALPHABET[bytes[i] % LINK_CODE_ALPHABET.length];
  }
  return out;
}

export function parseStaffLinkCommand(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const match = trimmed.match(/^\/bwork-link\s+([A-Za-z0-9_-]{6,32})$/i);
  if (!match) return null;
  return match[1].toUpperCase();
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function computeLineSignature(rawBody, channelSecret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(channelSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody));
  const bytes = new Uint8Array(sigBuf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export async function verifyLineWebhookSignature(rawBody, signatureHeader, channelSecret) {
  if (!channelSecret || !String(channelSecret).trim()) return false;
  if (!signatureHeader || !String(signatureHeader).trim()) return false;
  const expected = await computeLineSignature(rawBody, String(channelSecret).trim());
  return timingSafeEqualStr(expected, String(signatureHeader).trim());
}

export async function resolveLineChannelSecret(env) {
  let channelSecret = '';
  try {
    const secretRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'line_channel_secret'").first();
    if (secretRow?.value && String(secretRow.value).trim()) {
      channelSecret = String(secretRow.value).trim();
    }
  } catch (_) {}
  if (!channelSecret && env?.LINE_CHANNEL_SECRET) {
    channelSecret = String(env.LINE_CHANNEL_SECRET).trim();
  }
  return channelSecret;
}

export async function resolveLineChannelCredentials(env) {
  let channelAccessToken = '';
  let channelSecret = '';

  try {
    const tokenRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'line_channel_access_token'").first();
    if (tokenRow?.value && String(tokenRow.value).trim()) {
      channelAccessToken = String(tokenRow.value).trim();
    }
  } catch (_) {}
  if (!channelAccessToken && env.LINE_CHANNEL_ACCESS_TOKEN) {
    channelAccessToken = String(env.LINE_CHANNEL_ACCESS_TOKEN).trim();
  }

  channelSecret = await resolveLineChannelSecret(env);

  return { channelAccessToken, channelSecret };
}

export async function fetchLineGroupName(groupId, channelAccessToken, fetchImpl = fetch, timeoutMs = 4000) {
  const fallbackName = `กลุ่ม LINE (${String(groupId).slice(0, 8)}…)`;
  if (!channelAccessToken || !groupId) return fallbackName;
  const controller = typeof AbortController !== 'undefined' && timeoutMs > 0 ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const fetchOpts = {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${channelAccessToken}`
      }
    };
    if (controller) {
      fetchOpts.signal = controller.signal;
    }
    const res = await fetchImpl(`https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/summary`, fetchOpts);
    if (!res.ok) return fallbackName;
    const data = await res.json().catch(() => null);
    if (data && typeof data.groupName === 'string' && data.groupName.trim()) {
      return data.groupName.trim();
    }
    return fallbackName;
  } catch (_) {
    return fallbackName;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function getStaffLineGroupState(env, nowMs = Date.now()) {
  await ensureStaffLineGroupTables(env.DB);
  const nowIso = new Date(nowMs).toISOString();

  const groupRow = await env.DB.prepare(
    'SELECT * FROM staff_line_notification_group WHERE id = 1'
  ).first();

  const activeTokenRow = await env.DB.prepare(`
    SELECT code, created_at, expires_at
    FROM staff_line_link_tokens
    WHERE used_at IS NULL AND expires_at > ?
    ORDER BY id DESC
    LIMIT 1
  `).bind(nowIso).first();

  const hasConfirmed = Boolean(groupRow?.confirmed_group_id && groupRow.status === 'linked');
  const hasPending = Boolean(groupRow?.pending_group_id);

  return {
    status: hasConfirmed ? 'linked' : 'unlinked',
    confirmed_group: hasConfirmed
      ? {
          group_name: groupRow.confirmed_group_name || 'กลุ่ม LINE พนักงาน',
          confirmed_by: groupRow.confirmed_by || null,
          confirmed_at: groupRow.confirmed_at || null
        }
      : null,
    pending_group: hasPending
      ? {
          group_name: groupRow.pending_group_name || 'กลุ่ม LINE พนักงาน',
          received_at: groupRow.pending_received_at || null
        }
      : null,
    active_link_command: activeTokenRow
      ? {
          code: activeTokenRow.code,
          command: `${STAFF_LINE_LINK_COMMAND_PREFIX} ${activeTokenRow.code}`,
          created_at: activeTokenRow.created_at,
          expires_at: activeTokenRow.expires_at
        }
      : null
  };
}

export async function createStaffLineLinkCode(env, adminUsername, options = {}) {
  await ensureStaffLineGroupTables(env.DB);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const ttlMinutes = typeof options.ttlMinutes === 'number' ? options.ttlMinutes : STAFF_LINE_LINK_TTL_MINUTES;
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + ttlMinutes * 60 * 1000).toISOString();

  // Expire any previous unused active codes so only the newest one-time code is valid
  await env.DB.prepare(`
    UPDATE staff_line_link_tokens
    SET expires_at = ?
    WHERE used_at IS NULL AND expires_at > ?
  `).bind(nowIso, nowIso).run();

  const code = options.code || generateOneTimeLinkCode();
  await env.DB.prepare(`
    INSERT INTO staff_line_link_tokens (code, created_by, created_at, expires_at)
    VALUES (?, ?, ?, ?)
  `).bind(code, String(adminUsername || 'admin'), nowIso, expiresAtIso).run();

  return {
    code,
    command: `${STAFF_LINE_LINK_COMMAND_PREFIX} ${code}`,
    created_at: nowIso,
    expires_at: expiresAtIso,
    ttl_minutes: ttlMinutes
  };
}

export async function confirmPendingStaffLineGroup(env, adminUsername, options = {}) {
  await ensureStaffLineGroupTables(env.DB);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const row = await env.DB.prepare(
    'SELECT * FROM staff_line_notification_group WHERE id = 1'
  ).first();

  if (!row || !row.pending_group_id) {
    return {
      ok: false,
      status: 400,
      error: 'ยังไม่มีกลุ่ม LINE ที่รอการยืนยัน กรุณาส่งคำสั่งเชื่อมกลุ่มในกลุ่ม LINE พนักงานก่อน'
    };
  }

  await env.DB.prepare(`
    UPDATE staff_line_notification_group
    SET status = 'linked',
        confirmed_group_id = pending_group_id,
        confirmed_group_name = pending_group_name,
        confirmed_by = ?,
        confirmed_at = ?,
        pending_group_id = NULL,
        pending_group_name = NULL,
        pending_received_at = NULL,
        pending_code = NULL,
        updated_at = ?
    WHERE id = 1
  `).bind(String(adminUsername || 'admin'), nowIso, nowIso).run();

  const state = await getStaffLineGroupState(env, nowMs);
  return {
    ok: true,
    status: 200,
    message: `ยืนยันกลุ่มแจ้งเตือนพนักงาน "${state.confirmed_group?.group_name || ''}" เรียบร้อยแล้ว`,
    ...state
  };
}

export async function sendStaffLineGroupTestMessage(env, options = {}) {
  await ensureStaffLineGroupTables(env.DB);
  const fetchImpl = options.fetchImpl || fetch;

  const row = await env.DB.prepare(
    'SELECT status, confirmed_group_id, confirmed_group_name FROM staff_line_notification_group WHERE id = 1'
  ).first();

  if (!row || row.status !== 'linked' || !row.confirmed_group_id) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'ยังไม่ได้เชื่อมและยืนยันกลุ่มแจ้งเตือนพนักงาน กรุณายืนยันกลุ่มก่อนส่งข้อความทดสอบ'
    };
  }

  const { channelAccessToken } = await resolveLineChannelCredentials(env);
  if (!channelAccessToken) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'ยังไม่ได้ตั้งค่า LINE Channel Access Token ในระบบ'
    };
  }

  const payload = {
    to: row.confirmed_group_id,
    messages: [
      {
        type: 'text',
        text: STAFF_LINE_TEST_MESSAGE_TEXT
      }
    ]
  };

  const isMockEnv = Boolean(
    options.forceMock ||
    (env && (
      env.ENVIRONMENT === 'staging' ||
      env.APP_ENV === 'staging' ||
      env.DISABLE_LIVE_LINE === 'true' ||
      env.STAGING_MOCK_LINE_API === 'true'
    ))
  );

  if (isMockEnv) {
    return {
      ok: true,
      httpStatus: 200,
      sent: false,
      mocked: true,
      group_name: row.confirmed_group_name || 'กลุ่ม LINE พนักงาน',
      text: STAFF_LINE_TEST_MESSAGE_TEXT,
      message: '[Staging/Mock Mode] จำลองการส่งข้อความทดสอบเรียบร้อย (ไม่ได้ส่งข้อความจริงเข้ากลุ่ม LINE)'
    };
  }

  try {
    const lineRes = await fetchImpl('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${channelAccessToken}`
      },
      body: JSON.stringify(payload)
    });

    if (lineRes.ok) {
      return {
        ok: true,
        httpStatus: 200,
        sent: true,
        mocked: false,
        group_name: row.confirmed_group_name || 'กลุ่ม LINE พนักงาน',
        text: STAFF_LINE_TEST_MESSAGE_TEXT,
        message: `ส่งข้อความทดสอบไปยังกลุ่ม "${row.confirmed_group_name || 'กลุ่ม LINE พนักงาน'}" เรียบร้อยแล้ว`
      };
    }

    const errBody = await lineRes.json().catch(() => ({}));
    let reason = errBody?.message || `LINE API ตอบกลับ HTTP ${lineRes.status}`;
    if (lineRes.status === 401) {
      reason = 'LINE Channel Access Token ไม่ถูกต้องหรือหมดอายุ (401)';
    } else if (lineRes.status === 400 || lineRes.status === 403) {
      reason = `ไม่สามารถส่งข้อความเข้ากลุ่มได้ (${errBody?.message || 'กรุณาตรวจสอบว่า Bwork OA ยังอยู่ในกลุ่ม LINE'})`;
    } else if (lineRes.status === 429) {
      reason = 'เกินโควต้าหรืออัตราการส่งข้อความของ LINE Messaging API (429)';
    }
    return {
      ok: false,
      httpStatus: 502,
      error: reason
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 502,
      error: `ไม่สามารถเชื่อมต่อ LINE Messaging API ได้: ${err?.message || 'Network error'}`
    };
  }
}

/**
 * Formats Bangkok wall-clock ISO ('YYYY-MM-DDTHH:MM:SS' or 'YYYY-MM-DD HH:MM:SS')
 * into Thai Buddhist Era label: '30/11/2569 เวลา 18:30 น.'
 */
export function formatBangkokThaiExecutionLabel(localIso) {
  const s = String(localIso || '').trim().replace(' ', 'T');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return '-';
  const beYear = parseInt(m[1], 10) + 543;
  return `${m[3]}/${m[2]}/${beYear} เวลา ${m[4]}:${m[5]} น.`;
}

function getPinTypeThaiLabel(pinType) {
  return String(pinType || '').toLowerCase().trim() === 'builtland'
    ? 'รหัสพนักงาน Builtland'
    : 'รหัสลูกค้าทั่วไป';
}

/**
 * Builds staff group summary notification text for one or more executed room PIN schedules.
 * - Intended ONLY for the Admin-linked staff notification group.
 * - Shows new PIN ONLY for items with status === 'applied'.
 * - Failed items show room name, PIN type, and "อัปเดตไม่สำเร็จ" WITHOUT any PIN.
 */
export function buildPinActivationBatchNotificationText(items = []) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return '';

  const appliedCount = list.filter((it) => it && (it.status === 'applied' || it.pinApplied === true)).length;
  const header = appliedCount > 0
    ? 'เปลี่ยนรหัสผ่านห้องประชุมใน POS แล้ว'
    : 'อัปเดตรหัสผ่านห้องประชุมใน POS ไม่สำเร็จ';

  const blocks = list.map((it) => {
    const safeRoom = String(it.room_name || it.roomName || 'ห้องประชุม').trim();
    const typeLabel = getPinTypeThaiLabel(it.pin_type || it.pinType);
    const isApplied = it.status === 'applied' || it.pinApplied === true;
    const execTimeSource = it.applied_at || it.appliedAt || it.effective_at || it.effectiveAt || '';
    const execLabel = formatBangkokThaiExecutionLabel(execTimeSource);

    if (isApplied) {
      const safePin = String(it.new_pin || it.newPin || '').trim();
      return `${safeRoom} · รหัสใหม่ ${safePin}\n${typeLabel} · ดำเนินการ ${execLabel}`;
    }
    return `${safeRoom} · อัปเดตไม่สำเร็จ\n${typeLabel} · ดำเนินการ ${execLabel}`;
  });

  return `${header}\n\n${blocks.join('\n\n')}`;
}

/**
 * Legacy single-item helper preserved for backwards compatibility.
 */
export function buildPinActivationNotificationText({ roomName, pinType = 'general', newPin = '', appliedAt = '', effectiveTimeLabel = '', pinApplied }) {
  if (appliedAt || newPin) {
    return buildPinActivationBatchNotificationText([{
      room_name: roomName,
      pin_type: pinType,
      new_pin: newPin,
      applied_at: appliedAt,
      status: pinApplied ? 'applied' : 'failed'
    }]);
  }
  const safeRoom = String(roomName || 'ห้องประชุม').trim();
  const safeTime = String(effectiveTimeLabel || '--:--').trim();
  if (pinApplied) {
    return `ห้อง ${safeRoom} · รหัสใหม่มีผลใน POS แล้ว เวลา ${safeTime} น.`;
  }
  return `ห้อง ${safeRoom} · อัปเดตรหัสใหม่ใน POS ไม่สำเร็จ เวลา ${safeTime} น.`;
}

/**
 * Sends a single summary LINE notification for a batch (or single) scheduled room PIN execution
 * to the Admin-confirmed staff LINE group. Never logs PIN digits.
 */
export async function sendStaffLinePinBatchNotification(env, items, options = {}) {
  await ensureStaffLineGroupTables(env.DB);
  const fetchImpl = options.fetchImpl || fetch;
  const text = buildPinActivationBatchNotificationText(items);

  const row = await env.DB.prepare(
    'SELECT status, confirmed_group_id, confirmed_group_name FROM staff_line_notification_group WHERE id = 1'
  ).first();

  if (!row || row.status !== 'linked' || !row.confirmed_group_id) {
    return {
      ok: false,
      notification_status: 'skipped_unlinked',
      text,
      error: 'ยังไม่ได้เชื่อมและยืนยันกลุ่มแจ้งเตือนพนักงาน'
    };
  }

  const { channelAccessToken } = await resolveLineChannelCredentials(env);
  if (!channelAccessToken) {
    return {
      ok: false,
      notification_status: 'failed',
      text,
      error: 'ยังไม่ได้ตั้งค่า LINE Channel Access Token ในระบบ'
    };
  }

  const isMockEnv = Boolean(
    options.forceMock ||
    (env && (
      env.ENVIRONMENT === 'staging' ||
      env.APP_ENV === 'staging' ||
      env.DISABLE_LIVE_LINE === 'true' ||
      env.STAGING_MOCK_LINE_API === 'true'
    ))
  );

  if (isMockEnv) {
    return {
      ok: true,
      notification_status: 'sent',
      mocked: true,
      text
    };
  }

  try {
    const lineRes = await fetchImpl('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${channelAccessToken}`
      },
      body: JSON.stringify({
        to: row.confirmed_group_id,
        messages: [{ type: 'text', text }]
      })
    });

    if (lineRes.ok) {
      return {
        ok: true,
        notification_status: 'sent',
        mocked: false,
        text
      };
    }

    const errBody = await lineRes.json().catch(() => ({}));
    return {
      ok: false,
      notification_status: 'failed',
      text,
      error: errBody?.message || `LINE API ตอบกลับ HTTP ${lineRes.status}`
    };
  } catch (err) {
    return {
      ok: false,
      notification_status: 'failed',
      text,
      error: err?.message || 'ไม่สามารถเชื่อมต่อ LINE Messaging API ได้'
    };
  }
}

/**
 * Single-item wrapper delegating to sendStaffLinePinBatchNotification.
 */
export async function sendStaffLinePinActivationNotification(env, params, options = {}) {
  return sendStaffLinePinBatchNotification(env, [{
    room_name: params.roomName,
    pin_type: params.pinType || 'general',
    new_pin: params.newPin || '',
    applied_at: params.appliedAt || params.effectiveAt || '',
    status: params.pinApplied ? 'applied' : 'failed'
  }], options);
}

function isMissingTableError(err) {
  return /no such table/i.test(String(err?.message || err || ''));
}

/**
 * Separates LINE webhook events BEFORE processing:
 * - Group/room events go ONLY to staff group link handling (never 1-on-1 customer booking flow, never auto-reply).
 * - 1-on-1 user events go ONLY to customer chat handler (never accept /bwork-link).
 */
export async function processLineWebhookEvents(env, events, options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const fetchImpl = options.fetchImpl || fetch;
  const groupSummaryTimeoutMs = typeof options.groupSummaryTimeoutMs === 'number' ? options.groupSummaryTimeoutMs : 4000;
  const onCustomerPrivateEvent = typeof options.onCustomerPrivateEvent === 'function'
    ? options.onCustomerPrivateEvent
    : null;

  const results = [];
  let groupEventsHandled = 0;
  let customerEventsForwarded = 0;

  for (const event of Array.isArray(events) ? events : []) {
    const sourceType = event?.source?.type || '';

    // 1. STRICT SEPARATION: Group & Room events NEVER enter 1-on-1 customer chat booking flow
    if (sourceType === 'group' || sourceType === 'room') {
      groupEventsHandled++;

      // Only accept text message from a LINE group (not room, not stickers/joins/etc.)
      if (sourceType !== 'group' || event.type !== 'message' || event.message?.type !== 'text' || !event.source?.groupId) {
        results.push({ type: 'group', action: 'ignored', replied: false });
        continue;
      }

      const code = parseStaffLinkCommand(event.message.text);
      if (!code) {
        // Normal group message: NEVER trigger booking flow and NEVER reply
        results.push({ type: 'group', action: 'ignored_normal_message', replied: false });
        continue;
      }

      const groupId = String(event.source.groupId).trim();
      const webhookEventId = String(event.webhookEventId || event.message?.id || '');

      // Step A: Fast read-only pre-check (avoids calling LINE API or burning codes on invalid/expired/duplicate events)
      let tokenRow = null;
      try {
        tokenRow = await env.DB.prepare(`
          SELECT id, code, used_at, expires_at, webhook_event_id
          FROM staff_line_link_tokens
          WHERE code = ?
        `).bind(code).first();
      } catch (err) {
        if (isMissingTableError(err)) {
          await ensureStaffLineGroupTables(env.DB);
          tokenRow = await env.DB.prepare(`
            SELECT id, code, used_at, expires_at, webhook_event_id
            FROM staff_line_link_tokens
            WHERE code = ?
          `).bind(code).first();
        } else {
          throw err;
        }
      }

      if (!tokenRow || tokenRow.used_at !== null || tokenRow.expires_at <= nowIso) {
        results.push({
          type: 'group',
          action: 'link_rejected',
          reason: 'invalid_expired_or_already_used',
          replied: false
        });
        continue;
      }

      // Step B: Resolve group name from LINE Messaging API BEFORE consuming the one-time code
      const { channelAccessToken } = await resolveLineChannelCredentials(env);
      const isMockGroupLookup = Boolean(
        options.mockGroupName ||
        (env && (env.STAGING_MOCK_LINE_API === 'true' || env.DISABLE_LIVE_LINE === 'true'))
      );
      const groupName = options.mockGroupName
        ? String(options.mockGroupName)
        : (isMockGroupLookup
            ? `กลุ่ม LINE (${groupId.slice(0, 8)}…)`
            : await fetchLineGroupName(groupId, channelAccessToken, fetchImpl, groupSummaryTimeoutMs));

      // Step C: Atomic single-use + expiry claim (immune to concurrent/duplicate webhook redelivery)
      const consumeRes = await env.DB.prepare(`
        UPDATE staff_line_link_tokens
        SET used_at = ?,
            used_group_id = ?,
            used_group_name = ?,
            webhook_event_id = ?
        WHERE code = ?
          AND used_at IS NULL
          AND expires_at > ?
      `).bind(nowIso, groupId, groupName, webhookEventId, code, nowIso).run();

      if (consumeRes?.meta?.changes !== 1) {
        results.push({
          type: 'group',
          action: 'link_rejected',
          reason: 'invalid_expired_or_already_used',
          replied: false
        });
        continue;
      }

      // Step D: Store as PENDING group awaiting Admin confirmation in POS.
      // If saving fails, roll back token consumption so the one-time code is NEVER burned!
      try {
        await env.DB.prepare(`
          INSERT INTO staff_line_notification_group
            (id, status, pending_group_id, pending_group_name, pending_received_at, pending_code, updated_at)
          VALUES (1, 'unlinked', ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            pending_group_id = excluded.pending_group_id,
            pending_group_name = excluded.pending_group_name,
            pending_received_at = excluded.pending_received_at,
            pending_code = excluded.pending_code,
            updated_at = excluded.updated_at
        `).bind(groupId, groupName, nowIso, code, nowIso).run();
      } catch (saveErr) {
        try {
          await env.DB.prepare(`
            UPDATE staff_line_link_tokens
            SET used_at = NULL,
                used_group_id = NULL,
                used_group_name = NULL,
                webhook_event_id = NULL
            WHERE code = ?
              AND used_at = ?
          `).bind(code, nowIso).run();
        } catch (rollbackErr) {
          console.error('[LINE-Webhook-Group] failed to roll back link code after save error:', rollbackErr?.message || rollbackErr);
        }
        console.error('[LINE-Webhook-Group] failed to save pending group:', saveErr?.message || saveErr);
        results.push({
          type: 'group',
          action: 'link_save_failed',
          reason: saveErr?.message || 'db_error',
          rolled_back: true,
          replied: false
        });
        continue;
      }

      results.push({
        type: 'group',
        action: 'pending_link_recorded',
        group_id: groupId,
        group_name: groupName,
        replied: false
      });
      continue;
    }

    // 2. 1-on-1 Customer Chat Events (completely isolated from staff group link command)
    customerEventsForwarded++;
    if (onCustomerPrivateEvent) {
      await onCustomerPrivateEvent(event);
    }
    results.push({ type: sourceType || 'user', action: 'customer_private_passthrough' });
  }

  return {
    groupEventsHandled,
    customerEventsForwarded,
    results
  };
}

/**
 * Fast-ACK HTTP handler for /api/line/webhook:
 * - Runs BEFORE ensureD1Schema(env) so cold-start DDL never delays LINE's ~1.5-2s webhook timeout.
 * - Verifies X-Line-Signature first, then returns HTTP 200 immediately.
 * - Runs group link command processing asynchronously inside ctx.waitUntil(...).
 */
export async function handleLineWebhookRequest(request, env, ctx, corsHeaders = {}, options = {}) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ success: true, message: 'LINE Webhook Ready' }), {
      status: 200,
      headers: corsHeaders
    });
  }

  const rawBody = await request.text();
  const signature = request.headers.get('x-line-signature') || request.headers.get('X-Line-Signature') || '';
  const channelSecret = await resolveLineChannelSecret(env);

  const sigOk = await verifyLineWebhookSignature(rawBody, signature, channelSecret);
  if (!sigOk) {
    return new Response(JSON.stringify({ success: false, error: 'Invalid LINE signature' }), {
      status: 401,
      headers: corsHeaders
    });
  }

  let payload = {};
  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch (_) {
    return new Response(JSON.stringify({ success: false, error: 'Invalid JSON payload' }), {
      status: 400,
      headers: corsHeaders
    });
  }

  const events = Array.isArray(payload.events) ? payload.events : [];
  const groupEvents = [];
  const customerEvents = [];
  for (const ev of events) {
    const sourceType = ev?.source?.type || '';
    if (sourceType === 'group' || sourceType === 'room') {
      groupEvents.push(ev);
    } else {
      customerEvents.push(ev);
    }
  }

  if (groupEvents.length > 0) {
    const bgTask = processLineWebhookEvents(env, groupEvents, options).catch((err) => {
      console.error('[LINE-Webhook-Group] async processing failed:', err?.message || err);
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(bgTask);
    } else {
      await bgTask;
    }
  }

  if (customerEvents.length > 0 && typeof options.onCustomerPrivateEvent === 'function') {
    for (const ev of customerEvents) {
      await options.onCustomerPrivateEvent(ev);
    }
  }

  return new Response(JSON.stringify({
    success: true,
    message: 'LINE Webhook Received',
    events_count: events.length,
    group_events_queued: groupEvents.length,
    customer_events_forwarded: customerEvents.length
  }), { status: 200, headers: corsHeaders });
}

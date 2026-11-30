// LINE Flex Message: "ได้รับสลิปแล้ว / รอเจ้าหน้าที่ตรวจสอบ"
// - Sent automatically after POST /api/public/bookings/:id/upload-slip accepts a slip
// - Individual verified customer LINE recipient ONLY (never staff group)
// - Atomic single-send per accepted slip cycle (slip_received:r<rejectedCount>);
//   deduplicates retries/double-clicks while allowing resend after staff rejection + new slip upload
// - Decoupled from slip upload status: LINE failure never fails the customer's upload response

const THAI_SHORT_MONTHS = [
  'ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.',
  'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'
];

export const SLIP_RECEIVED_BANNER_PATH = '/line-banners/bwork-slip-received-banner.png';
export const SLIP_RECEIVED_NOTICE_TEXT = 'เจ้าหน้าที่จะตรวจสอบยอดชำระและแจ้งยืนยันการจองผ่าน LINE อีกครั้งครับ';

export function resolveBookingAppBaseUrl(env) {
  if (env && typeof env.BOOKING_APP_URL === 'string' && env.BOOKING_APP_URL.trim()) {
    return env.BOOKING_APP_URL.trim().replace(/\/+$/, '');
  }
  const isStaging = Boolean(
    env && (
      String(env.ENVIRONMENT || '').toLowerCase() === 'staging' ||
      String(env.APP_ENV || '').toLowerCase() === 'staging' ||
      env.STAGING_ISOLATION_VERIFIED === 'true'
    )
  );
  return isStaging
    ? 'https://bwork-booking-staging.pages.dev'
    : 'https://bwork-booking.pages.dev';
}

export function formatSlipReceivedThaiDateTime(item, booking) {
  const sRaw = String(item?.start_time || booking?.start_time || '').replace(' ', 'T');
  const eRaw = String(item?.end_time || booking?.end_time || '').replace(' ', 'T');

  let datePart = '';
  let startHHMM = '';
  let endHHMM = '';

  if (sRaw.includes('T')) {
    const [d, t] = sRaw.split('T');
    datePart = d;
    startHHMM = (t || '').slice(0, 5);
  } else if (booking?.date) {
    datePart = String(booking.date).slice(0, 10);
    startHHMM = String(booking.start_time || '').slice(0, 5);
  }

  if (eRaw.includes('T')) {
    endHHMM = (eRaw.split('T')[1] || '').slice(0, 5);
  } else if (booking?.end_time) {
    endHHMM = String(booking.end_time).slice(0, 5);
  }

  let thaiDate = '-';
  const dm = datePart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dm) {
    const yearBE = Number(dm[1]) + 543;
    const monthIdx = Number(dm[2]) - 1;
    const dayNum = Number(dm[3]);
    const monthLabel = THAI_SHORT_MONTHS[monthIdx] || dm[2];
    thaiDate = `${dayNum} ${monthLabel} ${yearBE}`;
  }

  if (startHHMM && endHHMM) {
    return `${thaiDate} · ${startHHMM}–${endHHMM} น.`;
  }
  if (startHHMM) {
    return `${thaiDate} · ${startHHMM} น.`;
  }
  return thaiDate;
}

export function buildLineSlipReceivedFlex(booking, item, room, options = {}) {
  const baseUrl = (options.baseUrl || resolveBookingAppBaseUrl(options.env)).replace(/\/+$/, '');
  const roomName = room?.name || item?.room_name || booking?.room_name || 'ห้องประชุม B-WORK';
  const receiptNo = booking?.receipt_number || `BK-${String(booking?.id || 0).padStart(6, '0')}`;
  const dateTimeDisplay = formatSlipReceivedThaiDateTime(item, booking);
  const bannerUrl = `${baseUrl}${SLIP_RECEIVED_BANNER_PATH}`;
  const statusUrl = `${baseUrl}/status`;

  return {
    type: 'flex',
    altText: `ได้รับสลิปแล้ว (รอเจ้าหน้าที่ตรวจสอบ) - ${roomName} - ${receiptNo}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      hero: {
        type: 'image',
        url: bannerUrl,
        size: 'full',
        aspectRatio: '5:2',
        aspectMode: 'cover'
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '20px',
        spacing: 'md',
        contents: [
          {
            type: 'box',
            layout: 'vertical',
            spacing: 'sm',
            contents: [
              {
                type: 'box',
                layout: 'baseline',
                spacing: 'sm',
                contents: [
                  { type: 'text', text: 'เลขจอง', color: '#475569', size: 'sm', weight: 'bold', flex: 3 },
                  { type: 'text', text: receiptNo, color: '#0f172a', size: 'sm', weight: 'bold', flex: 5, wrap: true }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                spacing: 'sm',
                contents: [
                  { type: 'text', text: 'ห้องประชุม', color: '#475569', size: 'sm', weight: 'bold', flex: 3 },
                  { type: 'text', text: roomName, color: '#0f172a', size: 'sm', weight: 'bold', flex: 5, wrap: true }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                spacing: 'sm',
                contents: [
                  { type: 'text', text: 'วันและเวลา', color: '#475569', size: 'sm', weight: 'bold', flex: 3 },
                  { type: 'text', text: dateTimeDisplay, color: '#0f172a', size: 'sm', weight: 'bold', flex: 5, wrap: true }
                ]
              }
            ]
          },
          {
            type: 'separator',
            color: '#e2e8f0',
            margin: 'md'
          },
          {
            type: 'text',
            text: SLIP_RECEIVED_NOTICE_TEXT,
            size: 'xs',
            color: '#475569',
            wrap: true,
            lineSpacing: '4px'
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        paddingTop: '0px',
        paddingBottom: '16px',
        paddingStart: '20px',
        paddingEnd: '20px',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#0D5257',
            height: 'sm',
            action: {
              type: 'uri',
              label: 'เช็กสถานะการจอง',
              uri: statusUrl
            }
          }
        ]
      }
    }
  };
}

/**
 * Triggers the "ได้รับสลิปแล้ว" LINE Flex Message to the verified individual customer
 * after POST /api/public/bookings/:id/upload-slip accepts the slip.
 *
 * Idempotency:
 * - Uses `slip_received:r<rejectedCount>` as `notification_type` in `line_notification_claims`
 * - Duplicate/retried uploads in the same reviewing cycle share the same claim -> sent once
 * - After staff rejection (`verification_status = 'rejected'`), rejectedCount increments ->
 *   subsequent accepted slip upload gets a new claim cycle and sends again!
 */
export async function triggerLineSlipReceivedNotification(env, booking, deps = {}) {
  const nowIso = new Date().toISOString();
  const bookingId = booking?.id;
  if (!bookingId) {
    return { success: false, sent: false, status: 'skipped', reason: 'missing_booking_id' };
  }

  // 1. Must be in reviewing/pending_manual state (never on unattached creation or rejected upload)
  const payStatus = String(booking.payment_status || '').toLowerCase().trim();
  const slipStatus = String(booking.slip_verify_status || '').toLowerCase().trim();
  if (slipStatus !== 'pending_manual' || (payStatus !== 'reviewing' && payStatus !== 'deposit')) {
    return { success: false, sent: false, status: 'skipped', reason: 'not_pending_review' };
  }

  // 2. Recipient must pass existing server-confirmed LINE identity verification
  const isConfirmed = typeof deps.isServerConfirmedLineBinding === 'function'
    ? deps.isServerConfirmedLineBinding({
        lineUserId: booking.line_user_id,
        isVerified: booking.line_user_id_verified,
        verifiedTokenUserId: deps.verifiedTokenUserId
      })
    : Boolean(booking.line_user_id && (booking.line_user_id_verified === 1 || booking.line_user_id_verified === true));

  if (!isConfirmed) {
    return { success: false, sent: false, status: 'skipped', reason: 'line_not_linked_or_unverified' };
  }

  // 3. Determine stable submission cycle key (increments only after staff rejects a previous slip)
  let rejectedCount = 0;
  try {
    const rejRow = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM slip_verifications WHERE booking_id = ? AND verification_status = 'rejected'"
    ).bind(bookingId).first();
    rejectedCount = Number(rejRow?.cnt || 0);
  } catch (_) {}

  const notificationType = `slip_received:r${rejectedCount}`;

  // 4. Atomic claim check (prevents duplicate sends on double-click or retry)
  const claim = await deps.acquireNotificationClaim(env.DB, bookingId, notificationType);
  if (!claim.acquired) {
    return {
      success: claim.status === 'skipped' && claim.reason === 'already_notified',
      sent: false,
      deduplicated: true,
      status: claim.status || 'skipped',
      reason: claim.reason || 'already_notified',
      notification_type: notificationType
    };
  }

  // 5. Resolve LINE Channel Access Token
  let channelAccessToken = '';
  try {
    const tokenSetting = await env.DB.prepare("SELECT value FROM settings WHERE key = 'line_channel_access_token'").first();
    channelAccessToken = tokenSetting?.value?.trim() || '';
  } catch (_) {}
  if (!channelAccessToken && env.LINE_CHANNEL_ACCESS_TOKEN) {
    channelAccessToken = String(env.LINE_CHANNEL_ACCESS_TOKEN).trim();
  }

  if (!channelAccessToken) {
    await deps.finalizeNotificationClaim(env.DB, bookingId, notificationType, claim.claimToken, {
      status: 'failed',
      httpStatus: 401,
      errorMessage: 'no_channel_access_token'
    });
    return {
      success: false,
      sent: false,
      status: 'failed',
      reason: 'no_channel_access_token',
      notification_type: notificationType
    };
  }

  // 6. Load real booking item & room to build dynamic Flex Message
  let item = null;
  let room = null;
  try {
    item = await env.DB.prepare('SELECT * FROM booking_items WHERE booking_id = ? ORDER BY id ASC LIMIT 1').bind(bookingId).first();
    if (item?.room_id) {
      room = await env.DB.prepare('SELECT * FROM rooms WHERE id = ?').bind(item.room_id).first();
    }
  } catch (_) {}

  const flexCard = buildLineSlipReceivedFlex(booking, item, room, {
    env,
    baseUrl: deps.baseUrl
  });

  // 7. Dispatch ONLY to individual customer's LINE userId using existing dispatchLineMessagePush
  const dispatch = await deps.dispatchLineMessagePush(env, channelAccessToken, {
    to: booking.line_user_id,
    messages: [flexCard],
    retryKey: claim.retryKey
  });

  if (dispatch.ok || dispatch.mocked) {
    await deps.finalizeNotificationClaim(env.DB, bookingId, notificationType, claim.claimToken, {
      status: 'sent',
      httpStatus: dispatch.status || 200,
      acceptedRequestId: dispatch.accepted_request_id || null
    });
    try {
      await env.DB.prepare(
        `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
         VALUES (?, 'line_slip_received_sent', ?, 'system', ?)`
      ).bind(
        bookingId,
        JSON.stringify({ notification_type: notificationType, mocked: Boolean(dispatch.mocked), timestamp: nowIso }),
        nowIso
      ).run();
    } catch (_) {}

    return {
      success: true,
      sent: Boolean(dispatch.sent),
      mocked: Boolean(dispatch.mocked),
      status: dispatch.mocked ? 'mocked' : 'sent',
      notification_type: notificationType,
      flex_alt_text: flexCard.altText
    };
  }

  // LINE push failed — record failure independently without failing slip upload!
  const errReason = dispatch.reason || dispatch.error || `http_${dispatch.status || 'error'}`;
  await deps.finalizeNotificationClaim(env.DB, bookingId, notificationType, claim.claimToken, {
    status: 'failed',
    httpStatus: dispatch.status || null,
    errorMessage: errReason
  });
  try {
    await env.DB.prepare(
      `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
       VALUES (?, 'line_slip_received_failed', ?, 'system', ?)`
    ).bind(
      bookingId,
      JSON.stringify({ notification_type: notificationType, reason: errReason, http_status: dispatch.status || null, timestamp: nowIso }),
      nowIso
    ).run();
  } catch (_) {}

  return {
    success: false,
    sent: false,
    mocked: false,
    status: 'failed',
    reason: errReason,
    http_status: dispatch.status || null,
    notification_type: notificationType
  };
}

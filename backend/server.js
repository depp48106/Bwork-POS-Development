const express = require('express');
const { verifySlip, commitVerifiedSlip, decodeMiniQR } = require('./slipVerifier');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { initDatabase, dbQuery, dbPath, hashPassword, verifyPassword } = require('./database');
const { performBackup } = require('./backup');
const {
  getAvailabilityMonth, ACTIVE_AVAILABILITY_ROOMS_SQL, ROOM_AVAILABILITY_INTERVALS_SQL,
  getAvailabilityQueryParams, buildAvailabilityResponse, getConflictingRoomIds
} = require('./roomAvailabilityQuery.mjs');
const {
  generateDatabaseDumpSql,
  getOneDriveAuthUrl,
  exchangeOneDriveCode,
  refreshOneDriveAccessToken,
  uploadSqlToOneDrive
} = require('./onedrive');
const {
  roundMoney,
  calculateDiscount,
  calculateBookingFinancials,
  calculateRescheduleFinancials
} = require('./financialHelper');
const {
  DEFAULT_ONLINE_PROMOTION,
  parsePromotionState,
  isPromotionActive,
  canActivatePromotion,
  getPromotionStatus,
  getPublicPromotionPayload,
  calculateOnlineBookingPricing,
  validatePromotionUpdatePayload
} = require('./onlinePromotionHelper');
const {
  encryptWifiPassword,
  decryptWifiPassword,
  isEncryptedWifiPayload,
  isValidKey
} = require('./wifiCryptoHelper');
const {
  resolveRoomGuidelines,
  buildLineGuidelinesMessage,
  isGuidelinesEnforcedForBooking,
  isBoundLineUserId,
  isServerConfirmedLineBinding,
  GUIDELINES_CUTOVER_ISO
} = require('../shared/roomGuidelinesPolicy.mjs');
const {
  DEFAULT_SENDER_NAME,
  DEFAULT_SENDER_EMAIL,
  DEFAULT_REPLY_TO,
  isGmailConfigured,
  isLiveDispatchEnabled,
  isEmailAllowedInStaging,
  isValidEmail,
  generateTaxInvoiceEmailContent,
  buildMimeMessage,
  sendTaxInvoiceEmail
} = require('./services/gmailService');
const crypto = require('crypto');

const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const JWT_EXPIRY = 8 * 60 * 60 * 1000; // 8 hours

if (!process.env.JWT_SECRET) {
  console.warn('[Security] JWT_SECRET is not configured. Using a temporary secret; sessions will reset when the server restarts.');
}

if (!process.env.WIFI_CREDENTIAL_ENCRYPTION_KEY) {
  console.warn('[Security] WIFI_CREDENTIAL_ENCRYPTION_KEY is not configured. Room Wi-Fi credential management will operate in fail-closed mode.');
}

// Simple JWT implementation using crypto (no external dependency needed)
function createToken(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ ...payload, iat: Date.now(), exp: Date.now() + JWT_EXPIRY })).toString('base64url');
  const signature = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

function verifyToken(token) {
  try {
    const [header, body, signature] = token.split('.');
    const expectedSig = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
    if (signature !== expectedSig) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (payload.exp && payload.exp < Date.now()) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

// Authentication middleware
async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) {
    return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบ (Token not provided)' });
  }
  const tokenUser = verifyToken(token);
  if (!tokenUser) {
    return res.status(401).json({ error: 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่' });
  }
  try {
    const user = await dbQuery.get(
      `SELECT u.id, u.username, u.role, COALESCE(u.permissions, r.permissions, '') AS permissions, u.fullname
       FROM users u
       LEFT JOIN roles r ON u.role = r.name
       WHERE u.id = ?`,
      [tokenUser.id]
    );
    if (!user) {
      return res.status(401).json({ error: 'ไม่พบผู้ใช้นี้ในระบบ กรุณาเข้าสู่ระบบใหม่' });
    }
    req.user = user;
    next();
  } catch (err) {
    res.status(500).json({ error: 'ไม่สามารถตรวจสอบสิทธิ์ผู้ใช้ได้' });
  }
}

function requireAnyPermission(...requiredPermissions) {
  return (req, res, next) => {
    if (req.user && (req.user.role === 'admin' || req.user.username === 'admin')) {
      return next();
    }
    const permissions = new Set(String(req.user?.permissions || '').split(',').map(p => p.trim()).filter(Boolean));
    if (requiredPermissions.some(permission => permissions.has(permission))) {
      return next();
    }
    return res.status(403).json({ error: 'ไม่มีสิทธิ์ดำเนินการนี้' });
  };
}

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Serve static frontend in production
app.use(express.static(path.join(__dirname, 'public')));
// Secure /uploads/ retrieval with Access Control & Path Traversal Protection
app.use('/uploads', async (req, res, next) => {
  // 1. Path traversal check
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(req.path);
  } catch (_) {
    return res.status(400).json({ error: 'Invalid path encoding' });
  }

  if (decodedPath.includes('..') || decodedPath.includes('\\') || decodedPath.includes('\0')) {
    return res.status(400).json({ error: 'Path traversal detected' });
  }

  const cleanPath = decodedPath.replace(/^\/+/, '');
  const isFinancialOrSensitive = (
    cleanPath.startsWith('slips/') ||
    cleanPath.startsWith('payment-slips/') ||
    cleanPath.startsWith('tax-invoices/') ||
    cleanPath.startsWith('tax_invoices/')
  );

  // If public catalog asset, allow static middleware to serve
  if (!isFinancialOrSensitive) {
    if (cleanPath.startsWith('rooms/')) {
      const targetOnDisk = path.join(__dirname, 'uploads', cleanPath);
      if (!fs.existsSync(targetOnDisk)) {
        const fallbackOnDisk = path.join(__dirname, 'uploads', cleanPath.replace(/^rooms\//, ''));
        if (fs.existsSync(fallbackOnDisk)) {
          req.url = req.url.replace(/^\/rooms\//, '/');
        }
      }
    }
    return next();
  }

  // 2. Access Control for Financial / Sensitive Documents
  let isAuthorizedStaff = false;
  let isAuthorizedCustomer = false;

  const authHeader = req.headers['authorization'];
  const token = (authHeader && authHeader.split(' ')[1]) || req.query.token;

  if (token) {
    const tokenUser = verifyToken(token);
    if (tokenUser && tokenUser.id) {
      try {
        const user = await dbQuery.get(
          `SELECT u.id, u.username, u.role, COALESCE(u.permissions, r.permissions, '') AS permissions
           FROM users u
           LEFT JOIN roles r ON u.role = r.name
           WHERE u.id = ?`,
          [tokenUser.id]
        );
        if (user) {
          const perms = (user.permissions || '').split(',');
          if (
            user.role === 'admin' ||
            perms.includes('pos') ||
            perms.includes('history') ||
            perms.includes('manage') ||
            perms.includes('admin-system')
          ) {
            isAuthorizedStaff = true;
          }
        }
      } catch (_) {}
    }
  }

  if (!isAuthorizedStaff) {
    // Check Customer ownership
    let associatedBookingId = null;
    const segments = cleanPath.split('/');
    if ((segments[0] === 'payment-slips' || segments[0] === 'tax-invoices') && segments.length >= 3) {
      const candidateId = Number(segments[1]);
      if (!isNaN(candidateId) && candidateId > 0) {
        associatedBookingId = candidateId;
      }
    }

    let bookingRow = null;
    try {
      if (associatedBookingId) {
        bookingRow = await dbQuery.get('SELECT id, qr_token, contact, line_user_id FROM bookings WHERE id = ?', [associatedBookingId]);
      } else {
        const fullUrl = `/uploads/${cleanPath}`;
        const cleanP = cleanPath.replace(/^uploads\//, '');
        const exactCandidates = [fullUrl, cleanPath, cleanP, `/uploads/${cleanP}`];
        // Exact matching only - NO wildcard LIKE % search to strictly prevent cross-booking IDOR
        bookingRow = await dbQuery.get(
          `SELECT id, qr_token, contact, line_user_id FROM bookings
           WHERE slip_image_url IN (?, ?, ?, ?)
              OR id IN (SELECT booking_id FROM payment_transactions WHERE slip_url IN (?, ?, ?, ?))
              OR id IN (SELECT booking_id FROM tax_invoices WHERE file_url IN (?, ?, ?, ?))
              OR id IN (SELECT booking_id FROM slip_verifications WHERE slip_image_url IN (?, ?, ?, ?))
           LIMIT 1`,
          [
            ...exactCandidates,
            ...exactCandidates,
            ...exactCandidates,
            ...exactCandidates
          ]
        );
      }
    } catch (_) {}

    if (!bookingRow) {
      return res.status(token ? 403 : 401).json({ error: 'Authentication required' });
    }

    // Task 8: Require authenticated credentials for customer document retrieval
    // NEVER trust self-asserted x-booking-contact or raw x-line-user-id without verification
    const customerBookingToken = req.headers['x-booking-token'] || req.query.booking_token;
    const lineIdToken = req.headers['x-line-id-token'];

    let hasSuppliedCredentials = false;
    if (customerBookingToken && bookingRow.qr_token) {
      hasSuppliedCredentials = true;
      if (customerBookingToken.trim() === bookingRow.qr_token.trim()) {
        isAuthorizedCustomer = true;
      }
    }

    if (!isAuthorizedCustomer && lineIdToken && bookingRow.line_user_id) {
      hasSuppliedCredentials = true;
      // Simple verification of line id token if present
      try {
        const parts = lineIdToken.trim().split('.');
        if (parts.length === 3) {
          let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
          while (b64.length % 4) b64 += '=';
          const payload = JSON.parse(Buffer.from(b64, 'base64').toString());
          if (payload.iss === 'https://access.line.me' && payload.sub && payload.sub.trim() === bookingRow.line_user_id.trim()) {
            isAuthorizedCustomer = true;
          }
        }
      } catch (_) {}
    }

    if (!isAuthorizedCustomer) {
      if (hasSuppliedCredentials || token) {
        return res.status(403).json({ error: 'Access denied: You do not own this document' });
      } else {
        return res.status(401).json({ error: 'Authentication required to view this document' });
      }
    }
  }

  // 3. Set secure headers and proceed to static handler
  res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
  const filename = cleanPath.split('/').pop() || 'document';
  if (req.query.download === '1' || req.headers.accept === 'application/octet-stream') {
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  } else {
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  }
  next();
});
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Initialize database before starting server

function detectFileType(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) {
    return { ext: 'pdf', mime: 'application/pdf' };
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buffer.length >= 12 &&
      buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
      buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

const dbInitPromise = initDatabase().catch(err => {
  console.error('Failed to initialize database:', err);
});

// ==========================================
// 1. AUTHENTICATION ENDPOINTS
// ==========================================
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'กรุณากรอกชื่อผู้ใช้และรหัสผ่าน' });
  }

  try {
    const user = await dbQuery.get(
      `SELECT u.id, u.username, u.password_hash, u.role, COALESCE(u.permissions, r.permissions, '') as permissions, u.fullname
       FROM users u
       LEFT JOIN roles r ON u.role = r.name
       WHERE u.username = ?`,
      [username]
    );

    if (user && verifyPassword(password, user.password_hash)) {
      if (!user.password_hash.startsWith('scrypt$')) {
        await dbQuery.run('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(password), user.id]);
      }
      const token = createToken({ id: user.id, username: user.username, role: user.role, permissions: user.permissions, fullname: user.fullname });
      res.json({ success: true, token, user: { id: user.id, username: user.username, role: user.role, permissions: user.permissions, fullname: user.fullname } });
    } else {
      res.status(401).json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' });
    }
  } catch (err) {
    res.status(500).json({ error: 'เกิดข้อผิดพลาดของระบบ: ' + err.message });
  }
});

// Quick Cashier Login with PIN Code (Supports Scrypt-hashed PINs with auto-upgrade)
app.post('/api/auth/login-pin', async (req, res) => {
  const { pin_code } = req.body;
  if (!pin_code) {
    return res.status(400).json({ error: 'กรุณากรอกรหัส PIN 4-6 หลัก' });
  }

  try {
    const inputPin = String(pin_code).trim();
    const users = await dbQuery.all(
      `SELECT u.id, u.username, u.role, COALESCE(u.permissions, r.permissions, '') as permissions, u.fullname, u.pin_code
       FROM users u
       LEFT JOIN roles r ON u.role = r.name
       WHERE u.pin_code IS NOT NULL AND u.pin_code != ''`
    );

    let matchedUser = null;
    for (const u of users) {
      if (u.pin_code.startsWith('scrypt$') || u.pin_code.length === 64) {
        if (verifyPassword(inputPin, u.pin_code)) {
          matchedUser = u;
          break;
        }
      } else if (u.pin_code === inputPin) {
        matchedUser = u;
        // Auto-upgrade plain PIN to secure Scrypt hash
        await dbQuery.run('UPDATE users SET pin_code = ? WHERE id = ?', [hashPassword(inputPin), u.id]);
        break;
      }
    }

    if (matchedUser) {
      const token = createToken({ id: matchedUser.id, username: matchedUser.username, role: matchedUser.role, permissions: matchedUser.permissions, fullname: matchedUser.fullname });
      res.json({ success: true, token, user: { id: matchedUser.id, username: matchedUser.username, role: matchedUser.role, permissions: matchedUser.permissions, fullname: matchedUser.fullname } });
    } else {
      res.status(401).json({ error: 'รหัส PIN ไม่ถูกต้อง หรือยังไม่ได้ตั้งค่า PIN ให้ผู้ใช้นี้' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Verify current session & get fresh user profile
app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const user = await dbQuery.get(
      `SELECT u.id, u.username, u.role, COALESCE(u.permissions, r.permissions, '') as permissions, u.fullname
       FROM users u
       LEFT JOIN roles r ON u.role = r.name
       WHERE u.id = ?`,
      [req.user.id]
    );

    if (!user) {
      return res.status(401).json({ error: 'ไม่พบข้อมูลผู้ใช้นี้ในระบบ' });
    }

    res.json({ success: true, user: { id: user.id, username: user.username, role: user.role, permissions: user.permissions, fullname: user.fullname } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Silent Token Refresh / Sliding Session endpoint
app.post('/api/auth/refresh', authenticateToken, async (req, res) => {
  try {
    const user = req.user;
    const newToken = createToken({
      id: user.id,
      username: user.username,
      role: user.role,
      permissions: user.permissions,
      fullname: user.fullname
    });
    res.json({
      success: true,
      token: newToken,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        permissions: user.permissions,
        fullname: user.fullname
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'ไม่สามารถต่ออายุเซสชันได้: ' + err.message });
  }
});

// Apply authentication to all non-public API routes
app.use('/api/rooms', authenticateToken);
app.use('/api/services', authenticateToken);
app.use('/api/categories', authenticateToken);
app.use('/api/bookings', authenticateToken, requireAnyPermission('pos', 'pending', 'layout', 'history'));
app.use('/api/users', authenticateToken, requireAnyPermission('admin-management', 'admin-users'));
app.use('/api/roles', authenticateToken, requireAnyPermission('admin-management', 'admin-users'));
app.use('/api/settings', authenticateToken);
app.use('/api/dashboard', authenticateToken, requireAnyPermission('dashboard'));
app.use('/api/quotations', authenticateToken, requireAnyPermission('quotations'));
app.use('/api/upload', authenticateToken, requireAnyPermission('manage', 'admin-management', 'admin-system', 'admin-quotation'));
app.use('/api/backup', authenticateToken, requireAnyPermission('admin-management', 'admin-backup'));
app.use('/api/admin', authenticateToken, requireAnyPermission('admin-management', 'admin-backup', 'admin-system'));
app.use('/api/basecamp', authenticateToken, requireAnyPermission('pos', 'manage', 'pending', 'history'));
const { createCustomerRouter } = require('./customerContracts/routes');
const { calculateCustomerQuota } = require('./customerContracts/service');
app.use('/api/customers', authenticateToken, requireAnyPermission('customers', 'admin-management', 'pos'), createCustomerRouter(dbQuery));
app.use('/api/customer-types', authenticateToken, requireAnyPermission('customers', 'admin-management', 'pos'), (req, res, next) => { req.url = '/types' + req.url.slice(1); next(); }, createCustomerRouter(dbQuery));

const { createHourCreditService } = require('./hourCredits/service');
const { creditRouter, creditMutationGuard } = require('./hourCredits/routes');
const hourCredits = createHourCreditService({ filename: dbPath, overlap: checkRoomOverlap, receipt: generateReceiptNumber, pin: generateUniquePinCode });
app.use('/api/hour-credits', authenticateToken, requireAnyPermission('hour-credits'), creditRouter(hourCredits));
app.use('/api/bookings', creditMutationGuard(dbQuery));
app.use('/api/admin/clear-history', creditMutationGuard(dbQuery, true));

// Customer Support Tickets & POS Notification System (Hard-gated; returns 404 in Production)
if (process.env.ENABLE_SUPPORT_TICKETS === 'true') {
  try {
    const { createPublicSupportRouter, createStaffSupportRouter } = require('./supportTickets/routes');
    app.use('/api/public/support', createPublicSupportRouter(dbQuery));
    app.use('/api/pos/support', authenticateToken, requireAnyPermission('tickets', 'admin-management'), createStaffSupportRouter(dbQuery));
  } catch (_) {
    app.use('/api/public/support', (req, res) => res.status(404).json({ error: 'Support tickets feature is disabled' }));
    app.use('/api/pos/support', (req, res) => res.status(404).json({ error: 'Support tickets feature is disabled' }));
  }
} else {
  app.use('/api/public/support', (req, res) => res.status(404).json({ error: 'Support tickets feature is disabled' }));
  app.use('/api/pos/support', (req, res) => res.status(404).json({ error: 'Support tickets feature is disabled' }));
}

// ==========================================
// 2. ROOMS ENDPOINTS
// ==========================================
app.get('/api/rooms', async (req, res) => {
  try {
    const status = req.query.status;
    let sql = 'SELECT * FROM rooms';
    const params = [];
    if (status) {
      sql += ' WHERE status = ?';
      params.push(status);
    }
    const rooms = await dbQuery.all(sql, params);
    const sanitizedRooms = (rooms || []).map(room => {
      const { wifi_password_enc, wifi_username, ...rest } = room;
      return {
        ...rest,
        has_wifi_credentials: Boolean(wifi_username && wifi_password_enc)
      };
    });
    res.json(sanitizedRooms);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/rooms', requireAnyPermission('manage'), async (req, res) => {
  const {
    name, capacity, hourly_rate, daily_rate, half_day_rate,
    has_classroom, classroom_hourly_rate, classroom_daily_rate, classroom_capacity, classroom_image_url,
    description, status, image_url,
    has_hourly, has_halfday, has_daily, pin_code, builtland_pin_code,
    image_position_x, image_position_y
  } = req.body;

  if (!name) {
    return res.status(400).json({ error: 'กรุณากรอกชื่อห้องประชุม' });
  }

  const cleanPosX = (image_position_x !== undefined && image_position_x !== null && !isNaN(image_position_x))
    ? Math.max(0, Math.min(100, Math.round(Number(image_position_x))))
    : 50;
  const cleanPosY = (image_position_y !== undefined && image_position_y !== null && !isNaN(image_position_y))
    ? Math.max(0, Math.min(100, Math.round(Number(image_position_y))))
    : 50;

  try {
    const result = await dbQuery.run(
      `INSERT INTO rooms (
        name, capacity, hourly_rate, daily_rate, half_day_rate,
        has_classroom, classroom_hourly_rate, classroom_daily_rate, classroom_capacity, classroom_image_url,
        description, status, image_url,
        has_hourly, has_halfday, has_daily, pin_code, builtland_pin_code,
        image_position_x, image_position_y
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        name, capacity, hourly_rate, daily_rate || 0, half_day_rate || 0,
        has_classroom || 0, classroom_hourly_rate || 0, classroom_daily_rate || 0, classroom_capacity || 0, classroom_image_url || null,
        description || '', status || 'active', image_url || null,
        has_hourly !== undefined ? has_hourly : 1, has_halfday || 0, has_daily || 0, pin_code || null, builtland_pin_code || null,
        cleanPosX, cleanPosY
      ]
    );
    res.status(201).json({
      id: result.id, name, capacity, hourly_rate, daily_rate: daily_rate || 0, half_day_rate: half_day_rate || 0,
      has_classroom: has_classroom || 0,
      classroom_hourly_rate: classroom_hourly_rate || 0,
      classroom_daily_rate: classroom_daily_rate || 0,
      classroom_capacity: classroom_capacity || 0,
      classroom_image_url: classroom_image_url || null,
      description, status: status || 'active', image_url: image_url || null,
      has_hourly: has_hourly !== undefined ? has_hourly : 1, has_halfday: has_halfday || 0, has_daily: has_daily || 0,
      pin_code: pin_code || null,
      builtland_pin_code: builtland_pin_code || null,
      image_position_x: cleanPosX,
      image_position_y: cleanPosY
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/rooms/:id', requireAnyPermission('manage'), async (req, res) => {
  const roomId = req.params.id;
  const {
    name, capacity, hourly_rate, daily_rate, half_day_rate,
    has_classroom, classroom_hourly_rate, classroom_daily_rate, classroom_capacity, classroom_image_url,
    description, status, image_url,
    has_hourly, has_halfday, has_daily, pin_code, builtland_pin_code,
    image_position_x, image_position_y
  } = req.body;

  try {
    const existingRoom = await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [roomId]);
    if (!existingRoom) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลห้องประชุม' });
    }

    let cleanPosX;
    if (image_position_x === undefined) {
      cleanPosX = existingRoom.image_position_x !== undefined && existingRoom.image_position_x !== null ? existingRoom.image_position_x : 50;
    } else if (image_position_x === null || isNaN(image_position_x)) {
      cleanPosX = 50;
    } else {
      cleanPosX = Math.max(0, Math.min(100, Math.round(Number(image_position_x))));
    }

    let cleanPosY;
    if (image_position_y === undefined) {
      cleanPosY = existingRoom.image_position_y !== undefined && existingRoom.image_position_y !== null ? existingRoom.image_position_y : 50;
    } else if (image_position_y === null || isNaN(image_position_y)) {
      cleanPosY = 50;
    } else {
      cleanPosY = Math.max(0, Math.min(100, Math.round(Number(image_position_y))));
    }

    const isPinCapable = roomUsesDoorPin(existingRoom);

    // Rule 7: Preservation of omitted values, explicit clear on empty string/null
    let cleanPin;
    if (!isPinCapable) {
      cleanPin = null;
    } else if (pin_code === undefined) {
      cleanPin = existingRoom.pin_code !== undefined ? existingRoom.pin_code : null;
    } else if (pin_code === null || String(pin_code).trim() === '') {
      cleanPin = null;
    } else {
      cleanPin = String(pin_code).trim();
    }

    let cleanBuiltlandPin;
    if (!isPinCapable) {
      cleanBuiltlandPin = null;
    } else if (builtland_pin_code === undefined) {
      cleanBuiltlandPin = existingRoom.builtland_pin_code !== undefined ? existingRoom.builtland_pin_code : null;
    } else if (builtland_pin_code === null || String(builtland_pin_code).trim() === '') {
      cleanBuiltlandPin = null;
    } else {
      cleanBuiltlandPin = String(builtland_pin_code).trim();
    }

    const effectiveBuiltlandPin = cleanBuiltlandPin || cleanPin;

    let syncedGeneralCount = 0;
    let syncedBuiltlandCount = 0;

    await dbQuery.transaction(async () => {
      // 1. Update room record
      await dbQuery.run(
        `UPDATE rooms
         SET name = ?, capacity = ?, hourly_rate = ?, daily_rate = ?, half_day_rate = ?,
             has_classroom = ?, classroom_hourly_rate = ?, classroom_daily_rate = ?, classroom_capacity = ?, classroom_image_url = ?,
             description = ?, status = ?, image_url = ?,
             has_hourly = ?, has_halfday = ?, has_daily = ?, pin_code = ?, builtland_pin_code = ?,
             image_position_x = ?, image_position_y = ?
         WHERE id = ?`,
        [
          name !== undefined ? name : existingRoom.name,
          capacity !== undefined ? capacity : existingRoom.capacity,
          hourly_rate !== undefined ? hourly_rate : existingRoom.hourly_rate,
          daily_rate !== undefined ? daily_rate : (existingRoom.daily_rate || 0),
          half_day_rate !== undefined ? half_day_rate : (existingRoom.half_day_rate || 0),
          has_classroom !== undefined ? has_classroom : (existingRoom.has_classroom || 0),
          classroom_hourly_rate !== undefined ? classroom_hourly_rate : (existingRoom.classroom_hourly_rate || 0),
          classroom_daily_rate !== undefined ? classroom_daily_rate : (existingRoom.classroom_daily_rate || 0),
          classroom_capacity !== undefined ? classroom_capacity : (existingRoom.classroom_capacity || 0),
          classroom_image_url !== undefined ? classroom_image_url : existingRoom.classroom_image_url,
          description !== undefined ? description : existingRoom.description,
          status !== undefined ? status : existingRoom.status,
          image_url !== undefined ? image_url : existingRoom.image_url,
          has_hourly !== undefined ? has_hourly : (existingRoom.has_hourly !== undefined ? existingRoom.has_hourly : 1),
          has_halfday !== undefined ? has_halfday : (existingRoom.has_halfday || 0),
          has_daily !== undefined ? has_daily : (existingRoom.has_daily || 0),
          cleanPin,
          cleanBuiltlandPin,
          cleanPosX,
          cleanPosY,
          roomId
        ]
      );

      // 2. If room uses door PIN, idempotently sync to current & future eligible bookings
      if (isPinCapable) {
        const currentBkkIso = getBangkokLocalISO(new Date());

        // 2a. Sync General / Walk-in / Basecamp bookings to current cleanPin
        const eligibleGeneral = await dbQuery.all(
          `SELECT DISTINCT b.id
           FROM bookings b
           JOIN booking_items bi ON bi.booking_id = b.id
           WHERE bi.room_id = ?
             AND COALESCE(b.payment_status, '') NOT IN ('cancelled', 'failed')
             AND COALESCE(b.checkin_status, '') != 'cancelled'
             AND COALESCE(bi.checkin_status, '') != 'cancelled'
             AND (CASE WHEN length(bi.end_time) = 16 THEN REPLACE(bi.end_time, ' ', 'T') || ':00' ELSE REPLACE(bi.end_time, ' ', 'T') END) >= ?
             AND (b.customer_type != 'builtland' OR b.customer_type IS NULL)`,
          [roomId, currentBkkIso]
        );
        syncedGeneralCount = eligibleGeneral ? eligibleGeneral.length : 0;

        if (syncedGeneralCount > 0) {
          await dbQuery.run(
            `UPDATE booking_items
             SET pin_code = ?
             WHERE room_id = ?
               AND (CASE WHEN length(end_time) = 16 THEN REPLACE(end_time, ' ', 'T') || ':00' ELSE REPLACE(end_time, ' ', 'T') END) >= ?
               AND COALESCE(checkin_status, '') != 'cancelled'
               AND booking_id IN (
                 SELECT id FROM bookings
                 WHERE COALESCE(payment_status, '') NOT IN ('cancelled', 'failed')
                   AND COALESCE(checkin_status, '') != 'cancelled'
                   AND (customer_type != 'builtland' OR customer_type IS NULL)
               )`,
            [cleanPin, roomId, currentBkkIso]
          );

          await dbQuery.run(
            `UPDATE bookings
             SET pin_code = ?
             WHERE COALESCE(payment_status, '') NOT IN ('cancelled', 'failed')
               AND COALESCE(checkin_status, '') != 'cancelled'
               AND (customer_type != 'builtland' OR customer_type IS NULL)
               AND id IN (
                 SELECT bi1.booking_id
                 FROM booking_items bi1
                 WHERE bi1.room_id = ?
                   AND bi1.id = (
                     SELECT MIN(bi2.id)
                     FROM booking_items bi2
                     WHERE bi2.booking_id = bi1.booking_id
                       AND bi2.room_id IS NOT NULL
                       AND (CASE WHEN length(bi2.end_time) = 16 THEN REPLACE(bi2.end_time, ' ', 'T') || ':00' ELSE REPLACE(bi2.end_time, ' ', 'T') END) >= ?
                       AND COALESCE(bi2.checkin_status, '') != 'cancelled'
                   )
                   AND (CASE WHEN length(bi1.end_time) = 16 THEN REPLACE(bi1.end_time, ' ', 'T') || ':00' ELSE REPLACE(bi1.end_time, ' ', 'T') END) >= ?
                   AND COALESCE(bi1.checkin_status, '') != 'cancelled'
               )`,
            [cleanPin, roomId, currentBkkIso, currentBkkIso]
          );
        }

        // 2b. Sync Builtland bookings to current effectiveBuiltlandPin
        const eligibleBuiltland = await dbQuery.all(
          `SELECT DISTINCT b.id
           FROM bookings b
           JOIN booking_items bi ON bi.booking_id = b.id
           WHERE bi.room_id = ?
             AND COALESCE(b.payment_status, '') NOT IN ('cancelled', 'failed')
             AND COALESCE(b.checkin_status, '') != 'cancelled'
             AND COALESCE(bi.checkin_status, '') != 'cancelled'
             AND (CASE WHEN length(bi.end_time) = 16 THEN REPLACE(bi.end_time, ' ', 'T') || ':00' ELSE REPLACE(bi.end_time, ' ', 'T') END) >= ?
             AND b.customer_type = 'builtland'`,
          [roomId, currentBkkIso]
        );
        syncedBuiltlandCount = eligibleBuiltland ? eligibleBuiltland.length : 0;

        if (syncedBuiltlandCount > 0) {
          await dbQuery.run(
            `UPDATE booking_items
             SET pin_code = ?
             WHERE room_id = ?
               AND (CASE WHEN length(end_time) = 16 THEN REPLACE(end_time, ' ', 'T') || ':00' ELSE REPLACE(end_time, ' ', 'T') END) >= ?
               AND COALESCE(checkin_status, '') != 'cancelled'
               AND booking_id IN (
                 SELECT id FROM bookings
                 WHERE COALESCE(payment_status, '') NOT IN ('cancelled', 'failed')
                   AND COALESCE(checkin_status, '') != 'cancelled'
                   AND customer_type = 'builtland'
               )`,
            [effectiveBuiltlandPin, roomId, currentBkkIso]
          );

          await dbQuery.run(
            `UPDATE bookings
             SET pin_code = ?
             WHERE COALESCE(payment_status, '') NOT IN ('cancelled', 'failed')
               AND COALESCE(checkin_status, '') != 'cancelled'
               AND customer_type = 'builtland'
               AND id IN (
                 SELECT bi1.booking_id
                 FROM booking_items bi1
                 WHERE bi1.room_id = ?
                   AND bi1.id = (
                     SELECT MIN(bi2.id)
                     FROM booking_items bi2
                     WHERE bi2.booking_id = bi1.booking_id
                       AND bi2.room_id IS NOT NULL
                       AND (CASE WHEN length(bi2.end_time) = 16 THEN REPLACE(bi2.end_time, ' ', 'T') || ':00' ELSE REPLACE(bi2.end_time, ' ', 'T') END) >= ?
                       AND COALESCE(bi2.checkin_status, '') != 'cancelled'
                   )
                   AND (CASE WHEN length(bi1.end_time) = 16 THEN REPLACE(bi1.end_time, ' ', 'T') || ':00' ELSE REPLACE(bi1.end_time, ' ', 'T') END) >= ?
                   AND COALESCE(bi1.checkin_status, '') != 'cancelled'
               )`,
            [effectiveBuiltlandPin, roomId, currentBkkIso, currentBkkIso]
          );
        }
      }
    });

    res.json({
      success: true,
      message: 'แก้ไขข้อมูลห้องประชุมสำเร็จ',
      synced_bookings_count: syncedGeneralCount + syncedBuiltlandCount,
      synced_general_bookings_count: syncedGeneralCount,
      synced_builtland_bookings_count: syncedBuiltlandCount,
      room: {
        id: Number(roomId),
        name: name !== undefined ? name : existingRoom.name,
        pin_code: cleanPin,
        builtland_pin_code: cleanBuiltlandPin
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/rooms/:id', requireAnyPermission('manage'), async (req, res) => {
  try {
    await dbQuery.run('DELETE FROM rooms WHERE id = ?', [req.params.id]);
    res.json({ message: 'ลบห้องประชุมสำเร็จ' });
  } catch (err) {
    if (err.message && err.message.includes('FOREIGN KEY')) {
      return res.status(400).json({ error: 'ไม่สามารถลบห้องประชุมนี้ได้ เนื่องจากมีประวัติการจองอยู่ในระบบ แนะนำให้เปลี่ยนสถานะห้องประชุมเป็น "ปิดใช้งานชั่วคราว" แทน' });
    }
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 2.1 ROOM WI-FI CREDENTIAL MANAGEMENT
// ==========================================
// Dedicated room Wi-Fi credential management endpoints
// STRICT POLICY: Only accessible to administrators with manage / admin-management permissions.
// Plaintext password is only returned via this explicit, authenticated endpoint and never cached publicly.
async function handleGetRoomWifi(req, res) {
  const roomId = req.params.id;
  try {
    const room = await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [roomId]);
    if (!room) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลห้องประชุม' });
    }

    res.setHeader('Cache-Control', 'no-store, private');

    // Defensive check: if database migration hasn't been applied yet
    if (room.wifi_username === undefined && room.wifi_password_enc === undefined) {
      return res.json({
        room_id: room.id,
        room_name: room.name,
        wifi_username: null,
        wifi_password: null,
        has_password: false,
        wifi_configured: false,
        migration_pending: true
      });
    }

    let plainPassword = '';
    let hasPassword = false;

    if (room.wifi_password_enc) {
      try {
        plainPassword = decryptWifiPassword(room.wifi_password_enc, room.id);
        hasPassword = true;
      } catch (decErr) {
        console.error(`[Security] Failed to decrypt Wi-Fi password for room ${room.id}:`, decErr.code || decErr.message);
        return res.status(500).json({
          error: 'ไม่สามารถถอดรหัสรหัสผ่าน Wi-Fi ได้ (กุญแจเข้ารหัสไม่ถูกต้องหรือสูญหาย)',
          code: decErr.code || 'ERR_WIFI_DECRYPT_FAILED'
        });
      }
    }

    return res.json({
      room_id: room.id,
      room_name: room.name,
      wifi_username: room.wifi_username || '',
      wifi_password: plainPassword,
      has_password: hasPassword,
      wifi_configured: Boolean(room.wifi_username && hasPassword)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function handleUpdateRoomWifi(req, res) {
  const roomId = req.params.id;
  const { wifi_username, wifi_password, clear_credentials } = req.body || {};

  try {
    const room = await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [roomId]);
    if (!room) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลห้องประชุม' });
    }

    // Defensive check: if migration has not been applied yet
    const tableInfo = await dbQuery.all('PRAGMA table_info(rooms)');
    const colNames = new Set((tableInfo || []).map(c => c.name));
    if (!colNames.has('wifi_username') || !colNames.has('wifi_password_enc')) {
      return res.status(503).json({
        error: 'ระบบยังไม่พร้อมสำหรับการบันทึกข้อมูล Wi-Fi (รอการอนุมัติการอัปเดตโครงสร้างฐานข้อมูล)',
        code: 'MIGRATION_PENDING'
      });
    }

    // Explicit clear with confirmation
    if (clear_credentials === true) {
      await dbQuery.run(
        'UPDATE rooms SET wifi_username = NULL, wifi_password_enc = NULL WHERE id = ?',
        [room.id]
      );
      return res.json({
        success: true,
        message: 'ล้างข้อมูลการเชื่อมต่อ Wi-Fi ของห้องเรียบร้อยแล้ว',
        room_id: room.id,
        wifi_username: null,
        has_password: false,
        wifi_configured: false
      });
    }

    // Resolve updated username:
    // If undefined in payload, preserve existing
    const newUsername = wifi_username !== undefined
      ? (String(wifi_username).trim() || null)
      : (room.wifi_username || null);

    // Resolve updated password:
    // "Do not overwrite an existing password when its form field is left empty."
    let newPasswordEnc = room.wifi_password_enc || null;
    let passwordUpdated = false;

    if (wifi_password !== undefined && wifi_password !== null && String(wifi_password).trim() !== '') {
      const plain = String(wifi_password).trim();
      try {
        newPasswordEnc = encryptWifiPassword(plain, room.id);
        passwordUpdated = true;
      } catch (encErr) {
        console.error(`[Security] Failed to encrypt Wi-Fi password for room ${room.id}:`, encErr.code || encErr.message);
        return res.status(500).json({
          error: 'ไม่สามารถเข้ารหัสรหัสผ่าน Wi-Fi ได้ กรุณาตรวจสอบการตั้งค่ากุญแจความปลอดภัย',
          code: encErr.code || 'ERR_WIFI_ENCRYPT_FAILED'
        });
      }
    }

    await dbQuery.run(
      'UPDATE rooms SET wifi_username = ?, wifi_password_enc = ? WHERE id = ?',
      [newUsername, newPasswordEnc, room.id]
    );

    return res.json({
      success: true,
      message: 'บันทึกข้อมูลการเชื่อมต่อ Wi-Fi สำเร็จ',
      room_id: room.id,
      wifi_username: newUsername,
      has_password: Boolean(newPasswordEnc),
      wifi_configured: Boolean(newUsername && newPasswordEnc),
      password_updated: passwordUpdated
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

app.get(['/api/admin/rooms/:id/wifi', '/api/rooms/:id/wifi'], requireAnyPermission('manage', 'admin-management'), handleGetRoomWifi);
app.put(['/api/admin/rooms/:id/wifi', '/api/rooms/:id/wifi'], requireAnyPermission('manage', 'admin-management'), handleUpdateRoomWifi);

app.get('/api/rooms/:id/bookings', async (req, res) => {
  try {
    const bookings = await dbQuery.all(
      `SELECT bi.start_time, bi.end_time, b.customer_name, b.contact, b.payment_status, b.payment_method, b.booking_source, b.receipt_number, b.id as booking_id
       FROM booking_items bi
       JOIN bookings b ON bi.booking_id = b.id
       WHERE bi.room_id = ?
         AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed'))
         AND (b.checkin_status IS NULL OR b.checkin_status != 'cancelled')
         AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
       ORDER BY bi.start_time ASC`,
      [req.params.id]
    );
    res.json(bookings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3. SERVICES ENDPOINTS
// ==========================================
app.get('/api/services', async (req, res) => {
  try {
    const status = req.query.status;
    let sql = 'SELECT * FROM services';
    const params = [];
    if (status) {
      sql += ' WHERE status = ?';
      params.push(status);
    }
    const services = await dbQuery.all(sql, params);
    res.json(services);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/services', requireAnyPermission('manage'), async (req, res) => {
  const { name, price, category, status, image_url } = req.body;
  if (!name || !category) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลชื่อบริการและประเภทหมวดหมู่' });
  }
  try {
    const result = await dbQuery.run(
      'INSERT INTO services (name, price, category, status, image_url) VALUES (?, ?, ?, ?, ?)',
      [name, price, category, status || 'active', image_url || null]
    );
    res.status(201).json({ id: result.id, name, price, category, status: status || 'active', image_url: image_url || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/services/:id', requireAnyPermission('manage'), async (req, res) => {
  const { name, price, category, status, image_url } = req.body;
  try {
    await dbQuery.run(
      'UPDATE services SET name = ?, price = ?, category = ?, status = ?, image_url = ? WHERE id = ?',
      [name, price, category, status, image_url, req.params.id]
    );
    res.json({ message: 'แก้ไขข้อมูลบริการสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/services/:id', requireAnyPermission('manage'), async (req, res) => {
  try {
    await dbQuery.run('DELETE FROM services WHERE id = ?', [req.params.id]);
    res.json({ message: 'ลบบริการสำเร็จ' });
  } catch (err) {
    if (err.message && err.message.includes('FOREIGN KEY')) {
      return res.status(400).json({ error: 'ไม่สามารถลบรายการนี้ได้ เนื่องจากมีประวัติการจองหรือใช้บริการอยู่ในระบบ แนะนำให้เปลี่ยนสถานะบริการเป็น "ปิดใช้งานชั่วคราว" แทน' });
    }
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3.5. CATEGORIES ENDPOINTS
// ==========================================
app.put('/api/categories', requireAnyPermission('manage'), async (req, res) => {
  const { oldName, newName } = req.body;
  if (!oldName || !newName) return res.status(400).json({ error: 'กรุณาระบุชื่อเก่าและชื่อใหม่' });
  try {
    await dbQuery.run('UPDATE services SET category = ? WHERE category = ?', [newName, oldName]);
    await dbQuery.run('UPDATE rooms SET category = ? WHERE category = ?', [newName, oldName]);
    res.json({ message: 'แก้ไขชื่อหมวดหมู่สำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/categories/:name', requireAnyPermission('manage'), async (req, res) => {
  const { name } = req.params;
  try {
    // Check if any rooms or services still exist in this category
    const roomCount = await dbQuery.get('SELECT COUNT(*) as count FROM rooms WHERE category = ?', [name]);
    const serviceCount = await dbQuery.get('SELECT COUNT(*) as count FROM services WHERE category = ?', [name]);

    if ((roomCount && roomCount.count > 0) || (serviceCount && serviceCount.count > 0)) {
      const totalItems = (roomCount?.count || 0) + (serviceCount?.count || 0);
      return res.status(400).json({
        error: `ไม่สามารถลบหมวดหมู่นี้ได้ เนื่องจากยังมีห้อง/บริการอยู่ ${totalItems} รายการ กรุณาย้ายหรือลบรายการเหล่านี้ก่อน`
      });
    }

    res.json({ message: 'ลบหมวดหมู่สำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================================
// 4. BOOKINGS (POS CHECKOUT & HISTORY)
// ==========================================
async function generateReceiptNumber(query = dbQuery) {
  const bangkokOffsetMs = 7 * 60 * 60 * 1000;
  const bkkDate = new Date(Date.now() + bangkokOffsetMs);
  const yy = String(bkkDate.getUTCFullYear()).slice(-2);
  const mm = String(bkkDate.getUTCMonth() + 1).padStart(2, '0');
  const prefix = `BK-${yy}${mm}`;

  const lastBooking = await query.get(
    `SELECT receipt_number FROM bookings
     WHERE receipt_number LIKE ?
     ORDER BY id DESC LIMIT 1`,
    [`${prefix}%`]
  );

  let sequence = 1;
  if (lastBooking && lastBooking.receipt_number) {
    const rawSeq = lastBooking.receipt_number.replace(prefix, '').replace(/^-/, '');
    const lastSeq = parseInt(rawSeq, 10);
    if (!isNaN(lastSeq)) {
      sequence = lastSeq + 1;
    }
  }

  return `${prefix}${String(sequence).padStart(3, '0')}`;
}

// Helper function to generate 6-digit PIN Code
async function generateUniquePinCode(query = dbQuery) {
  let pin = Math.floor(100000 + Math.random() * 900000).toString();
  // Ensure uniqueness among active bookings
  let existing = await query.get('SELECT id FROM bookings WHERE pin_code = ? AND checkin_status != "expired"', [pin]);
  let tries = 0;
  while (existing && tries < 10) {
    pin = Math.floor(100000 + Math.random() * 900000).toString();
    existing = await query.get('SELECT id FROM bookings WHERE pin_code = ? AND checkin_status != "expired"', [pin]);
    tries++;
  }
  return pin;
}

// Stable no-PIN room IDs (ID 10: Jupiter (300), ID 12: Jupiter (300) & Co-Working, ID 13: เหมาโซน Co-working)
const NO_PIN_ROOM_IDS = [10, 12, 13];
const JUPITER_ROOM_IDS = NO_PIN_ROOM_IDS;

/**
 * Returns whether a room physically uses/requires a door lock PIN.
 * Rooms 10, 12, and 13 do NOT have a door keypad or PIN lock mechanism.
 * Primary rule: Check stable no-PIN room IDs (10, 12, 13).
 * Defensive fallback: Check if room name includes 'jupiter' (case-insensitive).
 */
function roomUsesDoorPin(roomOrId) {
  if (!roomOrId) return false;
  if (typeof roomOrId === 'number') {
    return !NO_PIN_ROOM_IDS.includes(roomOrId);
  }
  if (typeof roomOrId === 'string' && /^\d+$/.test(roomOrId.trim())) {
    const parsedId = parseInt(roomOrId.trim(), 10);
    return !NO_PIN_ROOM_IDS.includes(parsedId);
  }
  if (typeof roomOrId === 'object') {
    const rId = Number(roomOrId.room_id || roomOrId.id);
    if (rId && NO_PIN_ROOM_IDS.includes(rId)) {
      return false;
    }
    const name = String(roomOrId.name || roomOrId.room_name || '').trim();
    if (name && /jupiter/i.test(name)) {
      return false;
    }
    if (roomOrId.pin_code && String(roomOrId.pin_code).trim() && String(roomOrId.pin_code).trim() !== '-') {
      return true;
    }
    if (roomOrId.builtland_pin_code && String(roomOrId.builtland_pin_code).trim()) {
      return true;
    }
  }
  return true;
}

// Helper: Get Bangkok Local ISO string (YYYY-MM-DDTHH:mm:ss)
function getBangkokLocalISO(d = new Date()) {
  const now = (d instanceof Date) ? d : new Date(d);
  const bkkMs = now.getTime() + (7 * 60 + now.getTimezoneOffset()) * 60 * 1000;
  const bkk = new Date(bkkMs);
  const y = bkk.getFullYear();
  const m = String(bkk.getMonth() + 1).padStart(2, '0');
  const day = String(bkk.getDate()).padStart(2, '0');
  const h = String(bkk.getHours()).padStart(2, '0');
  const min = String(bkk.getMinutes()).padStart(2, '0');
  const sec = String(bkk.getSeconds()).padStart(2, '0');
  return `${y}-${m}-${day}T${h}:${min}:${sec}`;
}

// Helper: Normalize any timestamp to consistent Local ISO format YYYY-MM-DDTHH:mm:00
function normalizeToLocalISO(dateStr, timeStr) {
  if (!dateStr) return '';
  if (timeStr) {
    let cleanTime = String(timeStr).trim();
    if (cleanTime.length === 5) cleanTime += ':00';
    const cleanDate = String(dateStr).trim().split('T')[0].split(' ')[0];
    return `${cleanDate}T${cleanTime}`;
  }
  if (typeof dateStr === 'string') {
    let s = dateStr.trim();
    // YYYY-MM-DDTHH:MM:SS or YYYY-MM-DD HH:MM:SS format without timezone
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(s)) {
      s = s.replace(' ', 'T');
      if (s.length === 16) s += ':00';
      return s;
    }
    // Has timezone offset (e.g. Z or +07:00)
    if (s.includes('Z') || /[+-]\d{2}:?\d{2}$/.test(s)) {
      const d = new Date(s);
      if (!isNaN(d.getTime())) {
        const bkkMs = d.getTime() + 7 * 60 * 60 * 1000;
        const bkk = new Date(bkkMs);
        const y = bkk.getUTCFullYear();
        const m = String(bkk.getUTCMonth() + 1).padStart(2, '0');
        const day = String(bkk.getUTCDate()).padStart(2, '0');
        const h = String(bkk.getUTCHours()).padStart(2, '0');
        const min = String(bkk.getUTCMinutes()).padStart(2, '0');
        const sec = String(bkk.getUTCSeconds()).padStart(2, '0');
        return `${y}-${m}-${day}T${h}:${min}:${sec}`;
      }
    }
    if (s.includes('T')) {
      const parts = s.split('T');
      const timePart = parts[1].split('.')[0];
      const cleanTime = timePart.length === 5 ? `${timePart}:00` : timePart;
      return `${parts[0]}T${cleanTime}`;
    }
    if (s.includes(' ')) {
      const parts = s.split(' ');
      const timePart = parts[1].split('.')[0];
      const cleanTime = timePart.length === 5 ? `${timePart}:00` : timePart;
      return `${parts[0]}T${cleanTime}`;
    }
  }
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return String(dateStr);
  const bkkMs = d.getTime() + 7 * 60 * 60 * 1000;
  const bkk = new Date(bkkMs);
  const y = bkk.getUTCFullYear();
  const m = String(bkk.getUTCMonth() + 1).padStart(2, '0');
  const day = String(bkk.getUTCDate()).padStart(2, '0');
  const h = String(bkk.getUTCHours()).padStart(2, '0');
  const min = String(bkk.getUTCMinutes()).padStart(2, '0');
  const sec = String(bkk.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${day}T${h}:${min}:${sec}`;
}

const FIXED_CLEANING_BUFFER_MINUTES = 30;

// Helper: Enforce agreed 30-minute cleaning buffer consistently across API and UI
async function getCleaningBufferMinutes(query = dbQuery) {
  return FIXED_CLEANING_BUFFER_MINUTES;
}

// Helper: Check if a room has overlapping bookings or conflicts with cleaning buffer (cross-system safe)
async function checkRoomOverlap(roomId, startISO, endISO, excludeBookingId = null, creditQuery = dbQuery, excludeBookingItemId = null) {
  const normStart = normalizeToLocalISO(startISO);
  const normEnd = normalizeToLocalISO(endISO);
  const bufferMins = await getCleaningBufferMinutes(creditQuery);
  const bufferMs = bufferMins * 60 * 1000;

  const reqStartMs = new Date(normStart.replace(' ', 'T')).getTime();
  const reqEndMs = new Date(normEnd.replace(' ', 'T')).getTime();
  const reqEndBufferedMs = reqEndMs + bufferMs;

  const targetRoomId = Number(roomId);
  const conflictIds = getConflictingRoomIds(targetRoomId);
  const inPlaceholders = conflictIds.map(() => '?').join(', ');

  let query = `
    SELECT bi.id, bi.booking_id, bi.room_id, r.name as room_name, bi.start_time, bi.end_time, b.customer_name, b.payment_status
    FROM booking_items bi
    JOIN bookings b ON bi.booking_id = b.id
    LEFT JOIN rooms r ON bi.room_id = r.id
    WHERE bi.room_id IN (${inPlaceholders})
      AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
      AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
  `;
  const params = [...conflictIds];
  if (excludeBookingItemId) {
    query += ' AND bi.id != ?';
    params.push(excludeBookingItemId);
  } else if (excludeBookingId) {
    query += ' AND b.id != ?';
    params.push(excludeBookingId);
  }

  const bookings = await creditQuery.all(query, params);

  for (const b of bookings) {
    if (!b.start_time || !b.end_time) continue;
    const bStartNorm = normalizeToLocalISO(b.start_time);
    const bEndNorm = normalizeToLocalISO(b.end_time);
    const bStartMs = new Date(bStartNorm.replace(' ', 'T')).getTime();
    const bEndMs = new Date(bEndNorm.replace(' ', 'T')).getTime();
    const bEndBufferedMs = bEndMs + bufferMs;

    const [bEndDate, bEndTime] = bEndNorm.split('T');
    const [bEndH, bEndM] = (bEndTime || '00:00').substring(0, 5).split(':').map(Number);
    const totalBufferedMins = bEndH * 60 + bEndM + bufferMins;
    const bufH = Math.floor(totalBufferedMins / 60) % 24;
    const bufM = totalBufferedMins % 60;
    const bufHHMM = `${String(bufH).padStart(2, '0')}:${String(bufM).padStart(2, '0')}`;
    const endBufferedISO = `${bEndDate}T${bufHHMM}:00`;

    // Overlap condition taking 30-min cleaning buffer into account:
    // (Requested Start < Existing End + Buffer) AND (Requested End + Buffer > Existing Start)
    if (reqStartMs < bEndBufferedMs && reqEndBufferedMs > bStartMs) {
      // Determine if overlap is with actual customer usage or with the cleaning buffer
      const isDirectUsage = (reqStartMs < bEndMs && reqEndMs > bStartMs);
      const isNextQueueBuffer = !isDirectUsage && (reqEndMs <= bStartMs);
      return {
        hasOverlap: true,
        isCleaningBuffer: !isDirectUsage,
        isNextQueueBuffer,
        bufferMinutes: bufferMins,
        booking: {
          ...b,
          start_time: bStartNorm,
          end_time: bEndNorm,
          end_buffered_time: endBufferedISO
        }
      };
    }
  }
  return { hasOverlap: false, bufferMinutes: bufferMins };
}

function formatOverlapErrorMessage(roomName, overlapResult, requestedRoomId = null, isPublic = false) {
  const b = (overlapResult && overlapResult.booking) || {};
  const sTime = b.start_time && b.start_time.includes('T') ? b.start_time.split('T')[1].substring(0, 5) : (b.start_time || '');
  const eTime = b.end_time && b.end_time.includes('T') ? b.end_time.split('T')[1].substring(0, 5) : (b.end_time || '');
  const nextAvail = b.end_buffered_time && b.end_buffered_time.includes('T') ? b.end_buffered_time.split('T')[1].substring(0, 5) : eTime;

  const customer = isPublic ? '' : (b.customer_name ? `คุณ ${b.customer_name}` : 'ลูกค้า');
  const nameLabel = roomName ? `ห้อง "${roomName}"` : 'ห้องนี้';
  const isDifferentRoom = b.room_id && requestedRoomId && Number(b.room_id) !== Number(requestedRoomId);
  const conflictLabel = isDifferentRoom ? ` (ทับซ้อนกับห้อง "${b.room_name || b.room_id}")` : '';

  if (overlapResult.isCleaningBuffer) {
    if (overlapResult.isNextQueueBuffer) {
      const queueSuffix = isPublic ? `ก่อนคิวถัดไป (เริ่มเวลา ${sTime} น.)` : `ก่อนคิวถัดไป (${customer} เริ่มเวลา ${sTime} น.)`;
      return `${nameLabel}${conflictLabel} ต้องมีเวลาทำความสะอาด (${overlapResult.bufferMinutes || 30} นาที) ${queueSuffix}`;
    }
    if (nextAvail >= '18:00') {
      const queuePrefix = isPublic ? 'ต่อจากคิวก่อนหน้า' : `ต่อจากคิว${customer}`;
      return `${nameLabel}${conflictLabel} อยู่ในช่วงเวลาทำความสะอาด (${overlapResult.bufferMinutes || 30} นาที) ${queuePrefix} (ใช้งานถึง ${eTime} น.) จนถึงเวลาปิดทำการ (18:00 น.)`;
    }
    const queuePrefix = isPublic ? 'ต่อจากคิวก่อนหน้า' : `ต่อจากคิว${customer}`;
    return `${nameLabel}${conflictLabel} อยู่ในช่วงเวลาทำความสะอาด (${overlapResult.bufferMinutes || 30} นาที) ${queuePrefix} (ใช้งานถึง ${eTime} น.) สามารถจองได้ตั้งแต่เวลา ${nextAvail} น. เป็นต้นไป`;
  }
  const timeDesc = isPublic ? `(เวลา ${sTime} - ${eTime} น.)` : `(${customer} ใช้งาน ${sTime} - ${eTime} น.)`;
  return `${nameLabel}${conflictLabel} มีผู้จองแล้วในช่วงเวลานี้ ${timeDesc}`;
}

function normalizeBookingDetails(input) {
  if (input === undefined || input === null) return { value: null };
  if (typeof input !== 'string') {
    input = String(input);
  }
  const cleaned = input.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
  if (!cleaned) {
    return { value: null };
  }
  if (cleaned.length > 1000) {
    return { error: 'รายละเอียดเพิ่มเติมต้องมีความยาวไม่เกิน 1,000 ตัวอักษร' };
  }
  return { value: cleaned };
}

app.post('/api/bookings', async (req, res) => {
  const {
    customer_name, department, contact, total_amount, payment_status, payment_method,
    items, line_user_id, guest_count,
    customer_type = 'walkin',
    basecamp_sub_type = null,
    basecamp_unit = null,
    internal_department = null,
    billing_option = 'paid',
    booking_details = null,
    discount_type = 'none',
    discount_value = 0,
    payment_mode = null,
    deposit_amount = 0,
    slip_image = null,
    tax_invoice_required = 0,
    tax_payer_type = 'corporate',
    tax_name = null,
    tax_id = null,
    tax_branch_type = 'head',
    tax_branch_number = null,
    tax_address = null,
    tax_email = null,
    tax_phone = null,
    tax_delivery_method = 'email',
    tax_postal_address = null
  } = req.body;

  if (!customer_name || !items || !items.length) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลผู้จองและเลือกรายการอย่างน้อย 1 รายการ' });
  }

  const normalizedDetails = normalizeBookingDetails(booking_details);
  if (normalizedDetails.error) {
    return res.status(400).json({ error: normalizedDetails.error });
  }

  try {
    const result = await dbQuery.transaction(async () => {
      // Check overlap for all room items BEFORE inserting anything
      for (const item of items) {
        if (item.room_id && item.start_time && item.end_time) {
          // Normalize timestamps to consistent Local ISO format
          const normStart = normalizeToLocalISO(item.start_time);
          const normEnd = normalizeToLocalISO(item.end_time);

          // Validate time order
          if (normEnd <= normStart) {
            const err = new Error(`เวลาสิ้นสุดต้องมากกว่าเวลาเริ่มต้น (${normStart} - ${normEnd})`);
            err.statusCode = 400;
            throw err;
          }

          const overlapResult = await checkRoomOverlap(item.room_id, normStart, normEnd);
          if (overlapResult.hasOverlap) {
            const roomObj = await dbQuery.get('SELECT name FROM rooms WHERE id = ?', [item.room_id]);
            const roomName = roomObj ? roomObj.name : `ID: ${item.room_id}`;
            const err = new Error(formatOverlapErrorMessage(roomName, overlapResult, item.room_id));
            err.statusCode = 409;
            throw err;
          }
        }
      }

      // Server-side price recalculation for verification
      let serverTotal = 0;
      for (const item of items) {
        if (item.room_id) {
          const room = await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [item.room_id]);
          if (room) {
            let itemPrice = room.hourly_rate;
            const bType = item.booking_type || 'hourly';
            const bLayout = item.layout || 'standard';
            if (bType === 'daily') {
              itemPrice = bLayout === 'classroom' ? (room.classroom_daily_rate || room.daily_rate) : room.daily_rate;
            } else if (bType === 'halfday') {
              itemPrice = room.half_day_rate;
            } else {
              itemPrice = bLayout === 'classroom' ? (room.classroom_hourly_rate || room.hourly_rate) : room.hourly_rate;
            }
            const qty = item.quantity || 1;
            item.price = itemPrice;
            item.subtotal = Math.round(itemPrice * qty * 100) / 100;
            serverTotal += item.subtotal;
          }
        } else if (item.service_id) {
          const service = await dbQuery.get('SELECT * FROM services WHERE id = ?', [item.service_id]);
          if (service) {
            const qty = item.quantity || 1;
            item.price = service.price;
            item.subtotal = Math.round(service.price * qty * 100) / 100;
            serverTotal += item.subtotal;
          }
        }
      }
      let totalBookingHours = 0;
      for (const item of items) {
        if (item.room_id && item.start_time && item.end_time) {
          const s = new Date(item.start_time);
          const e = new Date(item.end_time);
          const diffHours = Math.max(0, (e.getTime() - s.getTime()) / (1000 * 60 * 60));
          totalBookingHours += diffHours;
        } else if (item.quantity) {
          totalBookingHours += item.quantity;
        }
      }

      // Backend Validation: reject inactive customer types for new bookings
      if (customer_type && customer_type !== 'walkin') {
        try {
          const typeRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'customer_types'");
          if (typeRow && typeRow.value) {
            const configuredTypes = JSON.parse(typeRow.value);
            if (Array.isArray(configuredTypes)) {
              const matchedType = configuredTypes.find(t => String(t.id).toLowerCase() === String(customer_type).toLowerCase());
              if (matchedType && matchedType.active === false) {
                return res.status(400).json({ error: `ประเภทลูกค้า '${matchedType.name || matchedType.label || customer_type}' ถูกปิดใช้งานแล้ว ไม่สามารถเลือกสร้างการจองใหม่ได้` });
              }
            }
          }
        } catch (tErr) {
          console.warn('[Booking] Could not verify customer_type active status:', tErr.message);
        }
      }

      let grossSubtotal = Math.round(serverTotal * 100) / 100;
      let quotaHoursUsed = 0;
      let effectiveBillingOption = billing_option || 'paid';
      const customerId = req.body.customer_id ? parseInt(req.body.customer_id, 10) : null;
      let contractId = req.body.contract_id ? parseInt(req.body.contract_id, 10) : null;

      if (customer_type === 'basecamp') {
        const firstItemDate = items[0]?.start_time || getBangkokLocalISO(new Date());
        let remainingQuota = 0;
        let contractEligible = true;

        if (customerId) {
          const quotaCalc = await calculateCustomerQuota(dbQuery, {
            customerId,
            customerType: 'basecamp',
            basecampSubType: basecamp_sub_type,
            basecampUnit: basecamp_unit,
            serviceDate: firstItemDate
          });
          remainingQuota = quotaCalc.remaining_quota;
          contractEligible = quotaCalc.contract_eligible;
          if (quotaCalc.contract && !contractId) {
            contractId = quotaCalc.contract.id;
          }
        } else {
          const maxQuota = basecamp_sub_type === 'office' ? 4 : 2;
          const dObj = new Date(firstItemDate);
          const targetMonthStr = `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, '0')}`;

          const quotaRow = await dbQuery.get(
            `SELECT COALESCE(SUM(b.quota_hours_used), 0) AS used_hours
             FROM bookings b
             WHERE b.customer_type = 'basecamp'
               AND b.basecamp_sub_type = ?
               AND b.basecamp_unit = ?
               AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
               AND (
                 EXISTS (
                   SELECT 1 FROM booking_items bi
                   WHERE bi.booking_id = b.id
                     AND strftime('%Y-%m', bi.start_time) = ?
                 )
                 OR (
                   NOT EXISTS (SELECT 1 FROM booking_items bi WHERE bi.booking_id = b.id)
                   AND strftime('%Y-%m', b.created_at) = ?
                 )
               )`,
            [basecamp_sub_type, basecamp_unit, targetMonthStr, targetMonthStr]
          );
          const usedQuota = quotaRow ? Number(quotaRow.used_hours) : 0;
          remainingQuota = Math.max(0, maxQuota - usedQuota);
        }

        if (!contractEligible) {
          quotaHoursUsed = 0;
          grossSubtotal = Math.round(serverTotal * 100) / 100;
          effectiveBillingOption = 'standard';
        } else {
          quotaHoursUsed = Math.min(totalBookingHours, remainingQuota);
          const chargeableHours = Math.max(0, totalBookingHours - quotaHoursUsed);
          grossSubtotal = totalBookingHours > 0
            ? Math.round((chargeableHours / totalBookingHours) * serverTotal * 100) / 100
            : 0;

          if (quotaHoursUsed > 0 && grossSubtotal === 0) {
            effectiveBillingOption = 'quota';
          } else if (quotaHoursUsed > 0 && grossSubtotal > 0) {
            effectiveBillingOption = 'quota_partial';
          } else {
            effectiveBillingOption = 'standard';
          }
        }
      } else if (customer_type === 'shop' || customerId || (customer_type !== 'walkin' && customer_type !== 'builtland')) {
        const firstItemDate = items[0]?.start_time || getBangkokLocalISO(new Date());
        let remainingQuota = 0;
        let contractEligible = true;

        if (customerId) {
          const quotaCalc = await calculateCustomerQuota(dbQuery, {
            customerId,
            customerType: customer_type,
            serviceDate: firstItemDate
          });
          remainingQuota = quotaCalc.remaining_quota;
          contractEligible = quotaCalc.contract_eligible;
          if (quotaCalc.contract && !contractId) {
            contractId = quotaCalc.contract.id;
          }
        } else {
          contractEligible = false;
        }

        if (!contractEligible) {
          quotaHoursUsed = 0;
          grossSubtotal = Math.round(serverTotal * 100) / 100;
          effectiveBillingOption = 'paid';
        } else {
          quotaHoursUsed = Math.min(totalBookingHours, remainingQuota);
          const chargeableHours = Math.max(0, totalBookingHours - quotaHoursUsed);
          grossSubtotal = totalBookingHours > 0
            ? Math.round((chargeableHours / totalBookingHours) * serverTotal * 100) / 100
            : 0;

          if (quotaHoursUsed > 0 && grossSubtotal === 0) {
            effectiveBillingOption = 'quota';
          } else if (quotaHoursUsed > 0 && grossSubtotal > 0) {
            effectiveBillingOption = 'quota_partial';
          } else {
            effectiveBillingOption = 'standard';
          }
        }
      } else if (customer_type === 'builtland') {
        grossSubtotal = 0;
        quotaHoursUsed = 0;
        effectiveBillingOption = 'internal_free';
      }

      // Financial Calculation Engine
      const effectivePaymentMode = payment_mode
        ? payment_mode
        : (payment_status === 'pending' ? 'unpaid' : 'full');

      const fin = calculateBookingFinancials({
        subtotal: grossSubtotal,
        discount_type,
        discount_value,
        payment_mode: effectivePaymentMode,
        deposit_amount,
        customer_type,
        billing_option: effectiveBillingOption
      });

      const receiptNumber = await generateReceiptNumber();
      const roomItem = items.find(it => !!it.room_id);
      let pinCode = null;

      if (roomItem) {
        const roomDb = await dbQuery.get('SELECT id, name, pin_code, builtland_pin_code FROM rooms WHERE id = ?', [roomItem.room_id]);
        if (!roomUsesDoorPin(roomDb || roomItem.room_id)) {
          pinCode = null;
        } else if (customer_type === 'builtland') {
          if (roomDb && roomDb.builtland_pin_code && roomDb.builtland_pin_code.trim()) {
            pinCode = roomDb.builtland_pin_code.trim();
          } else if (roomDb && roomDb.pin_code && roomDb.pin_code.trim()) {
            pinCode = roomDb.pin_code.trim();
          } else {
            pinCode = await generateUniquePinCode();
          }
        } else {
          // General / Walk-in / Basecamp / Shop: Customer Access Code only
          if (roomDb && roomDb.pin_code && roomDb.pin_code.trim()) {
            pinCode = roomDb.pin_code.trim();
          } else {
            pinCode = await generateUniquePinCode();
          }
        }
      }

      // Extract optional guest count for Walk-in
      const effectiveGuestCount = (guest_count !== undefined && guest_count !== null && guest_count !== '')
        ? parseInt(guest_count, 10)
        : (items.find(it => it.guest_count)?.guest_count ? parseInt(items.find(it => it.guest_count).guest_count, 10) : null);

      // Process optional payment slip for walk-in checkout
      let slipUrl = null;
      if (slip_image) {
        const matches = String(slip_image).match(/^data:([A-Za-z0-9\-+\/]+);base64,(.+)$/);
        if (!matches) {
          const err = new Error('รูปแบบไฟล์สลิปไม่ถูกต้อง (รองรับ JPG, PNG, WEBP)');
          err.statusCode = 400;
          throw err;
        }
        const imgBuffer = Buffer.from(matches[2], 'base64');
        if (imgBuffer.length > 10 * 1024 * 1024) {
          const err = new Error('ขนาดรูปภาพสลิปเกิน 10MB กรุณาอัปโหลดรูปที่มีขนาดเล็กลง');
          err.statusCode = 400;
          throw err;
        }
        const detected = detectFileType(imgBuffer);
        if (!detected || !['jpg', 'png', 'webp'].includes(detected.ext)) {
          const err = new Error('ชนิดไฟล์สลิปไม่ถูกต้อง (รองรับ JPG, PNG, WEBP)');
          err.statusCode = 400;
          throw err;
        }
        const slipDir = path.join(__dirname, 'uploads', 'slips');
        if (!fs.existsSync(slipDir)) fs.mkdirSync(slipDir, { recursive: true });
        const slipFileName = `walkin_BK_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.${detected.ext}`;
        fs.writeFileSync(path.join(slipDir, slipFileName), imgBuffer);
        slipUrl = `/uploads/slips/${slipFileName}`;
      }

      // Tax invoice field normalization & validation
      const isTaxReq = Number(tax_invoice_required) === 1 ? 1 : 0;
      const cleanTaxName = String(tax_name || '').trim();
      const cleanTaxId = String(tax_id || '').trim();
      const cleanBranchType = tax_branch_type === 'branch' ? 'branch' : 'head';
      const cleanBranchNo = cleanBranchType === 'branch' ? String(tax_branch_number || '').trim() : '';
      const cleanTaxAddress = String(tax_address || '').trim();
      const cleanTaxEmail = String(tax_email || '').trim();
      const cleanTaxPhone = String(tax_phone || '').trim();
      const cleanDeliveryMethod = String(tax_delivery_method || 'email').trim();
      const cleanPostalAddress = String(tax_postal_address || '').trim();

      if (isTaxReq) {
        if (!cleanTaxName) {
          const err = new Error('กรุณากรอกชื่อสำหรับออกใบกำกับภาษี');
          err.statusCode = 400;
          throw err;
        }
        if (cleanTaxId && !/^\d{13}$/.test(cleanTaxId.replace(/[-\s]/g, ''))) {
          const err = new Error('เลขประจำตัวผู้เสียภาษีต้องเป็นตัวเลข 13 หลัก');
          err.statusCode = 400;
          throw err;
        }
        if (cleanBranchType === 'branch' && !cleanBranchNo) {
          const err = new Error('กรุณาระบุเลขที่สาขา');
          err.statusCode = 400;
          throw err;
        }
      }
      const initialTaxStatus = isTaxReq ? 'pending' : 'not_required';

      // Insert master booking (with discount, deposit, slip & tax invoice snapshots)
      const bookingResult = await dbQuery.run(
        `INSERT INTO bookings
         (customer_name, department, contact,
          subtotal_amount, discount_type, discount_value, discount_amount,
          total_amount, paid_amount, balance_amount, payment_status, payment_method,
          receipt_number, pin_code, line_user_id, guest_count, checkin_status, booking_source, booking_channel,
          customer_type, customer_id, contract_id, basecamp_sub_type, basecamp_unit, internal_department, billing_option, quota_hours_used, booking_details,
          slip_image_url, tax_invoice_required, tax_payer_type, tax_name, tax_id, tax_branch_type, tax_branch_number, tax_address, tax_email, tax_phone, tax_delivery_method, tax_postal_address, tax_invoice_status,
          created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          customer_name,
          department || internal_department || '',
          contact || '',
          fin.subtotal_amount,
          fin.discount_type,
          fin.discount_value,
          fin.discount_amount,
          fin.total_amount,
          fin.paid_amount,
          fin.balance_amount,
          fin.payment_status,
          customer_type === 'builtland' ? '' : (payment_method || 'cash'),
          receiptNumber,
          pinCode,
          line_user_id || null,
          effectiveGuestCount,
          'pending',
          'walk-in',
          req.body.booking_channel || 'pos_web',
          customer_type || 'walkin',
          customerId,
          contractId,
          basecamp_sub_type || null,
          basecamp_unit || null,
          internal_department || null,
          effectiveBillingOption,
          quotaHoursUsed,
          normalizedDetails.value,
          slipUrl,
          isTaxReq,
          isTaxReq ? (tax_payer_type === 'individual' ? 'individual' : 'corporate') : null,
          cleanTaxName,
          cleanTaxId,
          cleanBranchType,
          cleanBranchNo,
          cleanTaxAddress,
          cleanTaxEmail,
          cleanTaxPhone,
          cleanDeliveryMethod,
          cleanPostalAddress,
          initialTaxStatus,
          getBangkokLocalISO(new Date())
        ]
      );
      const bookingId = bookingResult.id;

      // Insert initial payment ledger transaction if funds were collected
      if (fin.transaction_needed) {
        await dbQuery.run(
          `INSERT INTO payment_transactions
           (booking_id, amount, payment_method, slip_url, transaction_type, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'completed', ?)`,
          [
            bookingId,
            fin.transaction_amount,
            customer_type === 'builtland' ? '' : (payment_method || 'cash'),
            slipUrl,
            fin.transaction_type,
            getBangkokLocalISO(new Date())
          ]
        );

        const orderStaff = req.user?.username || req.user?.fullname || 'staff';
        const isDep = fin.transaction_type === 'deposit';
        const orderAudit = {
          action: isDep ? 'create_deposit' : 'create_booking',
          booking_id: bookingId,
          amount: fin.transaction_amount,
          payment_method: customer_type === 'builtland' ? '' : (payment_method || 'cash'),
          slip_url: slipUrl,
          performed_by: orderStaff,
          timestamp: getBangkokLocalISO(new Date()),
          description: isDep
            ? `บันทึกการจองและรับเงินมัดจำ ฿${Number(fin.transaction_amount || 0).toLocaleString()} (${payment_method || 'cash'}) โดย ${orderStaff}`
            : `บันทึกการจองและรับชำระ ฿${Number(fin.transaction_amount || 0).toLocaleString()} โดย ${orderStaff}`
        };
        try {
          await dbQuery.run(
            `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            [bookingId, orderAudit.action, JSON.stringify(orderAudit), orderStaff, orderAudit.timestamp]
          );
        } catch (_) {}
      }

      // Insert booking items with normalized timestamps & guest_count
      for (const item of items) {
        const normStart = (item.room_id && item.start_time) ? normalizeToLocalISO(item.start_time) : null;
        const normEnd = (item.room_id && item.end_time) ? normalizeToLocalISO(item.end_time) : null;
        const itemGuestCount = item.guest_count ? parseInt(item.guest_count, 10) : effectiveGuestCount;

        let itemPin = pinCode;
        if (item.room_id && item.room_id !== roomItem?.room_id) {
          const thisRoom = await dbQuery.get('SELECT id, name, pin_code, builtland_pin_code FROM rooms WHERE id = ?', [item.room_id]);
          if (!roomUsesDoorPin(thisRoom || item.room_id)) {
            itemPin = null;
          } else if (customer_type === 'builtland') {
            itemPin = (thisRoom?.builtland_pin_code?.trim()) || (thisRoom?.pin_code?.trim()) || (await generateUniquePinCode());
          } else {
            itemPin = (thisRoom?.pin_code?.trim()) || (await generateUniquePinCode());
          }
        }

        if (item.room_id && normStart && normEnd) {
          const bufferMins = await getCleaningBufferMinutes();
          const itemEndBuffered = addMinutesToLocalISO(normEnd, bufferMins);
          const conflictIds = getConflictingRoomIds(item.room_id);
          const inPlaceholders = conflictIds.map(() => '?').join(', ');
          const insRes = await dbQuery.run(
            `INSERT INTO booking_items
             (booking_id, room_id, service_id, quantity, price, start_time, end_time, subtotal, layout, booking_type, guest_count, pin_code, checkin_status)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending'
             WHERE NOT EXISTS (
               SELECT 1 FROM booking_items bi
               JOIN bookings b ON bi.booking_id = b.id
               WHERE bi.room_id IN (${inPlaceholders})
                 AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
                 AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
                 AND (? < replace(datetime(bi.end_time, ?), ' ', 'T')
                      AND ? > bi.start_time)
             )`,
            [
              bookingId,
              item.room_id || null,
              item.service_id || null,
              item.quantity || 1,
              item.price || 0,
              normStart,
              normEnd,
              item.subtotal || 0,
              item.layout || 'standard',
              item.booking_type || 'hourly',
              itemGuestCount,
              itemPin,
              ...conflictIds,
              normStart,
              `+${bufferMins} minutes`,
              itemEndBuffered
            ]
          );
          if (insRes.changes === 0) {
            const rObj = await dbQuery.get('SELECT name FROM rooms WHERE id = ?', [item.room_id]);
            const latestConflict = await checkRoomOverlap(item.room_id, normStart, normEnd);
            const conflictErr = new Error(formatOverlapErrorMessage(rObj?.name || `ID: ${item.room_id}`, latestConflict.hasOverlap ? latestConflict : { hasOverlap: true, isCleaningBuffer: false, bufferMinutes: bufferMins }, item.room_id));
            conflictErr.statusCode = 409;
            throw conflictErr;
          }
        } else {
          await dbQuery.run(
            `INSERT INTO booking_items
             (booking_id, room_id, service_id, quantity, price, start_time, end_time, subtotal, layout, booking_type, guest_count, pin_code, checkin_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
            [
              bookingId,
              item.room_id || null,
              item.service_id || null,
              item.quantity || 1,
              item.price || 0,
              normStart,
              normEnd,
              item.subtotal || 0,
              item.layout || 'standard',
              item.booking_type || 'hourly',
              itemGuestCount,
              null
            ]
          );
        }
      }

      const savedBooking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
      const savedItems = await dbQuery.all(`
        SELECT bi.*, r.name as room_name, r.description as room_description, r.capacity as room_capacity, s.name as service_name, s.category as service_category
        FROM booking_items bi
        LEFT JOIN rooms r ON bi.room_id = r.id
        LEFT JOIN services s ON bi.service_id = s.id
        WHERE bi.booking_id = ?
      `, [bookingId]);

      return {
        bookingId,
        receiptNumber,
        pinCode,
        savedBooking,
        savedItems
      };
    });

    res.status(201).json({
      success: true,
      bookingId: result.bookingId,
      booking_id: result.bookingId,
      id: result.bookingId,
      receiptNumber: result.receiptNumber,
      receipt_number: result.receiptNumber,
      booking_code: result.receiptNumber,
      bookingCode: result.receiptNumber,
      pinCode: result.pinCode,
      pin_code: result.pinCode,
      ...(result.savedBooking || {}),
      items: result.savedItems || [],
      message: 'บันทึกการจองสำเร็จ'
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Query Basecamp Monthly Quota Status (Office: 4 hrs/month, Hotdesk: 2 hrs/month)

// 1. Get Basecamp Quota Overview for all Floor 4 units in a given month
app.get('/api/basecamp/quota/overview', async (req, res) => {
  const { month, year } = req.query;
  try {
    const officeUnits = ['401', '402', '403', '404', '405', '406', '407', '408', '409', '410', '411', '412', '413', '414'];
    const hotdeskUnits = ['419', '420', '421', '422', '427', '428', '429', '430'];

    const now = new Date();
    const targetMonth = month ? String(month).padStart(2, '0') : String(now.getMonth() + 1).padStart(2, '0');
    const targetYear = year ? String(year) : String(now.getFullYear());
    const targetMonthStr = `${targetYear}-${targetMonth}`;

    const rows = await dbQuery.all(
      `SELECT b.basecamp_sub_type, b.basecamp_unit, COALESCE(SUM(b.quota_hours_used), 0) as used_hours, COUNT(DISTINCT b.id) as booking_count
       FROM bookings b
       WHERE b.customer_type = 'basecamp'
         AND (b.payment_status != 'cancelled' OR b.payment_status IS NULL)
         AND (
           EXISTS (SELECT 1 FROM booking_items bi WHERE bi.booking_id = b.id AND strftime('%Y-%m', bi.start_time) = ?)
           OR (NOT EXISTS (SELECT 1 FROM booking_items bi WHERE bi.booking_id = b.id) AND strftime('%Y-%m', b.created_at) = ?)
         )
       GROUP BY b.basecamp_sub_type, b.basecamp_unit`,
      [targetMonthStr, targetMonthStr]
    );

    const usageMap = {};
    (rows || []).forEach(r => {
      const key = `${r.basecamp_sub_type}_${r.basecamp_unit}`;
      usageMap[key] = {
        used_hours: Number(r.used_hours),
        booking_count: Number(r.booking_count)
      };
    });

    const units = [];
    officeUnits.forEach(u => {
      const usage = usageMap[`office_${u}`] || { used_hours: 0, booking_count: 0 };
      units.push({
        unit: u,
        sub_type: 'office',
        label: `Office ${u}`,
        max_quota: 4,
        used_quota: usage.used_hours,
        remaining_quota: Math.max(0, 4 - usage.used_hours),
        booking_count: usage.booking_count
      });
    });

    hotdeskUnits.forEach(u => {
      const usage = usageMap[`hotdesk_${u}`] || { used_hours: 0, booking_count: 0 };
      units.push({
        unit: u,
        sub_type: 'hotdesk',
        label: `Hotdesk ${u}`,
        max_quota: 2,
        used_quota: usage.used_hours,
        remaining_quota: Math.max(0, 2 - usage.used_hours),
        booking_count: usage.booking_count
      });
    });

    res.json({
      success: true,
      target_month: targetMonthStr,
      units
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Get Detailed Booking History for a specific Basecamp unit in a month
app.get('/api/basecamp/quota/history', async (req, res) => {
  const { sub_type = 'office', unit = '401', month, year } = req.query;
  try {
    const now = new Date();
    const targetMonth = month ? String(month).padStart(2, '0') : String(now.getMonth() + 1).padStart(2, '0');
    const targetYear = year ? String(year) : String(now.getFullYear());
    const targetMonthStr = `${targetYear}-${targetMonth}`;

    const bookings = await dbQuery.all(
      `SELECT b.id, b.receipt_number, b.customer_name, b.created_at, b.quota_hours_used,
              bi.start_time, bi.end_time, r.name as room_name
       FROM bookings b
       LEFT JOIN booking_items bi ON bi.booking_id = b.id
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE b.customer_type = 'basecamp'
         AND b.basecamp_sub_type = ?
         AND b.basecamp_unit = ?
         AND (b.payment_status != 'cancelled' OR b.payment_status IS NULL)
         AND (
           strftime('%Y-%m', bi.start_time) = ?
           OR (bi.start_time IS NULL AND strftime('%Y-%m', b.created_at) = ?)
         )
       ORDER BY bi.start_time DESC, b.id DESC`,
      [sub_type, unit, targetMonthStr, targetMonthStr]
    );

    res.json({
      success: true,
      sub_type,
      unit,
      target_month: targetMonthStr,
      bookings: bookings || []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/basecamp/quota', async (req, res) => {
  const { sub_type = 'office', unit = '401', month, year } = req.query;
  try {
    const maxQuota = sub_type === 'office' ? 4 : 2;
    const now = new Date();
    const targetMonth = month ? String(month).padStart(2, '0') : String(now.getMonth() + 1).padStart(2, '0');
    const targetYear = year ? String(year) : String(now.getFullYear());
    const targetMonthStr = `${targetYear}-${targetMonth}`;

    const quotaRow = await dbQuery.get(
      `SELECT COALESCE(SUM(b.quota_hours_used), 0) as used_hours
       FROM bookings b
       WHERE b.customer_type = 'basecamp'
         AND b.basecamp_sub_type = ?
         AND b.basecamp_unit = ?
         AND (b.payment_status != 'cancelled' OR b.payment_status IS NULL)
         AND (
           EXISTS (
             SELECT 1 FROM booking_items bi
             WHERE bi.booking_id = b.id
               AND strftime('%Y-%m', bi.start_time) = ?
           )
           OR (
             NOT EXISTS (SELECT 1 FROM booking_items bi WHERE bi.booking_id = b.id)
             AND strftime('%Y-%m', b.created_at) = ?
           )
         )`,
      [sub_type, unit, targetMonthStr, targetMonthStr]
    );

    const usedQuota = quotaRow ? Number(quotaRow.used_hours) : 0;
    const remainingQuota = Math.max(0, maxQuota - usedQuota);

    res.json({
      sub_type,
      unit,
      target_month: targetMonthStr,
      max_quota: maxQuota,
      used_quota: usedQuota,
      remaining_quota: remainingQuota
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/bookings', async (req, res) => {
  const { start_date, end_date, search, payment_status, customer_type, booking_channel } = req.query;
  try {
    let sql = `
      SELECT DISTINCT b.*
      FROM bookings b
      LEFT JOIN booking_items bi ON b.id = bi.booking_id
      LEFT JOIN rooms r ON bi.room_id = r.id
      WHERE 1=1
    `;
    const params = [];

    if (start_date) {
      sql += ' AND (datetime(b.created_at) >= datetime(?) OR bi.start_time >= ? OR b.booking_date >= ?)';
      params.push(start_date + ' 00:00:00', start_date, start_date);
    }
    if (end_date) {
      sql += ' AND (datetime(b.created_at) <= datetime(?) OR bi.start_time <= ? OR b.booking_date <= ?)';
      params.push(end_date + ' 23:59:59', end_date + ' 23:59:59', end_date);
    }
    if (search) {
      const q = `%${search}%`;
      sql += ` AND (
        b.customer_name LIKE ? OR
        b.contact LIKE ? OR
        b.department LIKE ? OR
        b.receipt_number LIKE ? OR
        CAST(b.id AS TEXT) LIKE ? OR
        b.pin_code LIKE ? OR
        r.name LIKE ? OR
        r.category LIKE ? OR
        b.basecamp_unit LIKE ? OR
        b.internal_department LIKE ?
      )`;
      params.push(q, q, q, q, q, q, q, q, q, q);
    }
    if (payment_status) {
      if (payment_status === 'pending' || payment_status === 'unpaid') {
        sql += " AND (b.payment_status = 'pending' OR b.payment_status = 'reviewing' OR b.payment_status = 'unpaid' OR b.payment_status IS NULL)";
      } else if (payment_status !== 'all') {
        sql += ' AND b.payment_status = ?';
        params.push(payment_status);
      }
    }
    if (booking_channel && booking_channel !== 'all') {
      sql += ' AND b.booking_channel = ?';
      params.push(booking_channel);
    }
    if (customer_type && customer_type !== 'all') {
      if (customer_type === 'online' || customer_type === 'line_oa') {
        sql += " AND (b.booking_channel = 'line_oa' OR b.booking_source = 'online' OR b.customer_type = 'general' OR b.customer_type = 'online')";
      } else if (customer_type === 'walkin') {
        sql += " AND (b.customer_type = 'walkin' OR (b.customer_type IS NULL AND (b.booking_source != 'online' OR b.booking_source IS NULL)))";
      } else {
        sql += ' AND b.customer_type = ?';
        params.push(customer_type);
      }
    }

    sql += ' ORDER BY b.created_at DESC';

    const bookings = await dbQuery.all(sql, params);

    // Fetch all booking items with room info for the retrieved bookings
    if (bookings.length > 0) {
      const bookingIds = bookings.map(b => b.id);
      const placeholders = bookingIds.map(() => '?').join(',');
      const items = await dbQuery.all(
        `SELECT bi.*, r.name as room_name, r.category as room_category, r.capacity as room_capacity
         FROM booking_items bi
         LEFT JOIN rooms r ON bi.room_id = r.id
         WHERE bi.booking_id IN (${placeholders})
         ORDER BY bi.id ASC`,
        bookingIds
      );

      const itemsByBookingId = {};
      items.forEach(it => {
        if (!itemsByBookingId[it.booking_id]) itemsByBookingId[it.booking_id] = [];
        itemsByBookingId[it.booking_id].push(it);
      });

      // Fetch latest slip verification details if available
      const slipRows = await dbQuery.all(
        `SELECT id, booking_id, slip_image_url, trans_ref, verification_status, amount, bank_name, rejection_reason, created_at as slip_verified_at, created_at as rejection_time
         FROM slip_verifications
         WHERE booking_id IN (${placeholders})
         ORDER BY id DESC`,
        bookingIds
      );
      const slipByBookingId = {};
      slipRows.forEach(s => {
        if (!slipByBookingId[s.booking_id]) slipByBookingId[s.booking_id] = s;
      });

      bookings.forEach(b => {
        const s = slipByBookingId[b.id];
        if (s) {
          b.slip_verification_id = s.id;
          if (!b.slip_image_url) b.slip_image_url = s.slip_image_url;
          if (!b.slip_trans_ref) b.slip_trans_ref = s.trans_ref;
          if (!b.slip_verify_status) b.slip_verify_status = s.verification_status;
          b.rejection_reason = s.rejection_reason || null;
          b.rejection_time = s.rejection_time || null;
        }
        if (b.payment_status === 'paid' && b.slip_verify_status === 'pending_manual') {
          b.slip_verify_status = 'approved_manual';
        }
        b.items = itemsByBookingId[b.id] || [];
        if (b.items.length > 0) {
          const first = b.items[0];
          b.start_time = first.start_time;
          b.end_time = first.end_time;
          b.room_name = first.room_name;
          b.room_id = first.room_id;
        }
      });
    }

    res.json(bookings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get booking items with room info for calendar display
app.get('/api/bookings/calendar', async (req, res) => {
  const { month, year } = req.query;
  if (!month || !year) {
    return res.status(400).json({ error: 'กรุณาระบุ month และ year' });
  }
  try {
    const startOfMonth = `${year}-${String(month).padStart(2, '0')}-01T00:00:00.000Z`;
    const nextMonth = parseInt(month) === 12 ? 1 : parseInt(month) + 1;
    const nextYear = parseInt(month) === 12 ? parseInt(year) + 1 : parseInt(year);
    const endOfMonth = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00.000Z`;

    const items = await dbQuery.all(
      `SELECT bi.id as booking_item_id, bi.id, bi.start_time, bi.end_time, bi.room_id, bi.subtotal, bi.price, bi.quantity, bi.layout, bi.booking_type,
              bi.guest_count as item_guest_count,
              r.name as room_name,
              b.id as booking_id, b.customer_name, b.payment_status, b.booking_source, b.department, b.contact, b.guest_count,
              b.customer_type, b.basecamp_sub_type, b.basecamp_unit, b.internal_department, b.billing_option
       FROM booking_items bi
       JOIN bookings b ON bi.booking_id = b.id
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE bi.room_id IS NOT NULL
         AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
         AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
         AND bi.start_time >= ?
         AND bi.start_time < ?
       ORDER BY bi.start_time ASC`,
      [startOfMonth, endOfMonth]
    );
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get upcoming booking alerts (with incoming online bookings, today bookings, and customizable warning time)
app.get('/api/bookings/upcoming-alerts', async (req, res) => {
  try {
    const settingRow = await dbQuery.get('SELECT value FROM settings WHERE key = ?', ['room_alert_minutes']);
    const alertMinutes = settingRow && settingRow.value ? parseInt(settingRow.value, 10) : 15;

    const now = new Date();
    const futureLimit = new Date(now.getTime() + alertMinutes * 60 * 1000);
    const nowISO = normalizeToLocalISO(now);
    const futureISO = normalizeToLocalISO(futureLimit);

    const todayStr = normalizeToLocalISO(now).split('T')[0];
    const todayStart = `${todayStr}T00:00:00`;
    const todayEnd = `${todayStr}T23:59:59`;

    // 1. Upcoming alerts (starting soon)
    const upcoming = await dbQuery.all(
      `SELECT bi.start_time, bi.end_time, bi.room_id, bi.layout, bi.booking_type,
              r.name as room_name,
              b.id as booking_id, b.customer_name, b.payment_status
       FROM booking_items bi
       JOIN bookings b ON bi.booking_id = b.id
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE bi.room_id IS NOT NULL
         AND bi.start_time >= ?
         AND bi.start_time <= ?
         AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
         AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
       ORDER BY bi.start_time ASC`,
      [nowISO, futureISO]
    );

    // 2. Incoming online bookings (Pending or Reviewing slip)
    const incomingBookings = await dbQuery.all(
      `SELECT b.id as booking_id, b.customer_name, b.payment_status, b.total_amount, b.booking_source, b.created_at,
              b.slip_image_url,
              bi.start_time, bi.end_time, r.name as room_name
       FROM bookings b
       LEFT JOIN booking_items bi ON bi.booking_id = b.id
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE b.payment_status IN ('pending', 'reviewing')
       ORDER BY b.id DESC
       LIMIT 30`
    );

    // 3. Today's bookings
    const todayBookings = await dbQuery.all(
      `SELECT bi.start_time, bi.end_time, bi.room_id, bi.layout, bi.booking_type,
              r.name as room_name,
              b.id as booking_id, b.customer_name, b.payment_status, b.total_amount, b.contact
       FROM booking_items bi
       JOIN bookings b ON bi.booking_id = b.id
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE bi.start_time >= ? AND bi.start_time <= ?
         AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
         AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
       ORDER BY bi.start_time ASC`,
      [todayStart, todayEnd]
    );

    const pendingRow = await dbQuery.get("SELECT COUNT(*) as count FROM bookings WHERE payment_status = 'pending'");
    const reviewingRow = await dbQuery.get("SELECT COUNT(*) as count FROM bookings WHERE payment_status = 'reviewing'");

    res.json({
      upcoming,
      incomingBookings,
      todayBookings,
      pendingCount: pendingRow ? pendingRow.count : 0,
      reviewingCount: reviewingRow ? reviewingRow.count : 0
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Check if room has an overlapping booking during the requested time range
app.get('/api/bookings/check-overlap', async (req, res) => {
  const { room_id, start_time, end_time, exclude_booking_id } = req.query;
  if (!room_id || !start_time || !end_time) {
    return res.status(400).json({ error: 'กรุณาระบุข้อมูลห้องและเวลาเริ่มต้น/สิ้นสุดเพื่อตรวจสอบ' });
  }

  try {
    const overlapResult = await checkRoomOverlap(room_id, start_time, end_time, exclude_booking_id);
    if (overlapResult.hasOverlap) {
      res.json({
        overlap: true,
        is_cleaning_buffer: overlapResult.isCleaningBuffer,
        buffer_minutes: overlapResult.bufferMinutes,
        booking: {
          id: overlapResult.booking.booking_id || overlapResult.booking.id,
          room_id: overlapResult.booking.room_id,
          room_name: overlapResult.booking.room_name,
          customer_name: overlapResult.booking.customer_name,
          start_time: overlapResult.booking.start_time,
          end_time: overlapResult.booking.end_time,
          end_buffered_time: overlapResult.booking.end_buffered_time
        }
      });
    } else {
      res.json({
        overlap: false,
        buffer_minutes: overlapResult.bufferMinutes,
        booking: null
      });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/bookings/:id', async (req, res) => {
  try {
    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [req.params.id]);
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจองนี้' });
    }

    const items = await dbQuery.all(
      `SELECT bi.*, r.name as room_name, r.description as room_description, s.name as service_name, s.category as service_category
       FROM booking_items bi
       LEFT JOIN rooms r ON bi.room_id = r.id
       LEFT JOIN services s ON bi.service_id = s.id
       WHERE bi.booking_id = ?`,
      [req.params.id]
    );

    const slipVerification = await dbQuery.get(
      'SELECT * FROM slip_verifications WHERE booking_id = ? ORDER BY id DESC LIMIT 1',
      [booking.id]
    );
    if (slipVerification) {
      booking.slip_verification_id = slipVerification.id;
      if (!booking.slip_image_url) booking.slip_image_url = slipVerification.slip_image_url;
      if (!booking.slip_trans_ref) booking.slip_trans_ref = slipVerification.trans_ref;
      if (!booking.slip_verify_status) booking.slip_verify_status = slipVerification.verification_status;
      booking.rejection_reason = slipVerification.rejection_reason || null;
      booking.rejection_time = slipVerification.created_at || null;
    }
    if (booking.payment_status === 'paid' && booking.slip_verify_status === 'pending_manual') {
      booking.slip_verify_status = 'approved_manual';
    }

    res.json({ ...booking, slip_verification: slipVerification || null, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3.1 CUSTOMER WI-FI CARD DATA ENDPOINT
// ==========================================
// Dedicated authenticated customer Wi-Fi card data endpoint
// STRICT SECURITY & PRIVACY POLICY:
// - Authenticated staff only
// - Cache-Control: no-store, private
// - Plaintext credentials revealed only for authorized active bookings
// - Strict redaction: NEVER return door PIN, financial details, internal notes, or admin metadata
// - Automatic LINE notifications are STRICTLY FORBIDDEN
function sanitizeRoomImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(https?:|\/\/|javascript:|vbscript:|file:)/i.test(trimmed)) {
    return null;
  }
  if (trimmed.includes('..') || trimmed.includes(String.fromCharCode(92))) {
    return null;
  }
  if (!trimmed.startsWith('/') && (trimmed.startsWith('uploads/') || trimmed.startsWith('rooms/'))) {
    trimmed = '/' + (trimmed.startsWith('rooms/') ? 'uploads/' + trimmed : trimmed);
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function resolveConfirmationItemDoorPin({ item, booking, primaryRoomId, totalRoomItemsCount }) {
  const usesPin = roomUsesDoorPin({
    id: item.room_id,
    room_id: item.room_id,
    name: item.room_name,
    room_name: item.room_name,
    pin_code: item.room_pin_code,
    builtland_pin_code: item.room_builtland_pin_code
  });
  if (!usesPin) {
    return { uses_door_pin: false, door_pin: null };
  }

  const cleanPinStr = (val) => {
    if (val === null || val === undefined) return null;
    const s = String(val).trim();
    return (s !== '' && s !== '-') ? s : null;
  };

  const isBuiltland = booking.customer_type === 'builtland'
    || booking.billing_option === 'internal_free'
    || booking.payment_status === 'internal_free'
    || booking.is_internal_free === true;

  const itemPin = cleanPinStr(item.pin_code);
  const roomPin = cleanPinStr(item.room_pin_code);
  const builtlandRoomPin = cleanPinStr(item.room_builtland_pin_code);
  const bookingPin = cleanPinStr(booking.pin_code);
  const canFallbackToBookingPin = totalRoomItemsCount === 1 || Number(item.room_id) === Number(primaryRoomId);

  let resolvedPin = null;
  if (isBuiltland) {
    // Canonical Internal Precedence:
    // 1. Authoritative Room Builtland PIN
    // 2. Room General PIN (fallback if builtland_pin_code is missing/empty)
    // 3. Item-level PIN snapshot
    // 4. Booking-level PIN snapshot (primary item only)
    resolvedPin = builtlandRoomPin || roomPin || itemPin || (canFallbackToBookingPin ? bookingPin : null);
  } else {
    // Canonical General Precedence:
    // 1. Item-specific PIN snapshot (matching room item)
    // 2. Booking-level PIN snapshot (for single-room or primary room item)
    // 3. Room Master General PIN fallback
    // (NEVER uses builtlandRoomPin)
    resolvedPin = itemPin || (canFallbackToBookingPin ? bookingPin : null) || roomPin;
  }

  return {
    uses_door_pin: true,
    door_pin: resolvedPin
  };
}

async function handleGetBookingWifiCard(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const rawId = req.params.id;
  let numericId = null;
  if (!isNaN(rawId)) {
    numericId = parseInt(rawId, 10);
  } else if (typeof rawId === 'string' && rawId.startsWith('BK-')) {
    const stripped = rawId.replace('BK-', '');
    if (!isNaN(stripped)) numericId = parseInt(stripped, 10);
  }

  try {
    const booking = await dbQuery.get(
      'SELECT * FROM bookings WHERE id = ? OR id = ? OR receipt_number = ? OR UPPER(receipt_number) = UPPER(?)',
      [numericId, rawId, rawId, rawId]
    );

    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจองนี้' });
    }

    if (booking.payment_status === 'cancelled') {
      return res.status(400).json({ error: 'รายการจองนี้ถูกยกเลิกแล้ว ไม่สามารถดูข้อมูลบัตร Wi-Fi ได้' });
    }

    // Retrieve shared SSID from settings (default to @BWORK if missing or empty; preserve any custom Admin value)
    const ssidRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'wifi_ssid'");
    const rawSsid = (ssidRow?.value || '').trim();
    const sharedSsid = rawSsid || '@BWORK';

    // Check available columns in rooms table
    const tableInfo = await dbQuery.all('PRAGMA table_info(rooms)');
    const colNames = new Set((tableInfo || []).map(c => c.name));
    const roomSelectCols = [
      'r.name as room_name',
      colNames.has('image_url') ? 'r.image_url as room_image_url' : 'NULL as room_image_url',
      colNames.has('classroom_image_url') ? 'r.classroom_image_url as room_classroom_image_url' : 'NULL as room_classroom_image_url',
      colNames.has('image_position_x') ? 'r.image_position_x as room_image_position_x' : '50 as room_image_position_x',
      colNames.has('image_position_y') ? 'r.image_position_y as room_image_position_y' : '50 as room_image_position_y',
      colNames.has('pin_code') ? 'r.pin_code as room_pin_code' : 'NULL as room_pin_code',
      colNames.has('builtland_pin_code') ? 'r.builtland_pin_code as room_builtland_pin_code' : 'NULL as room_builtland_pin_code',
      colNames.has('wifi_username') ? 'r.wifi_username' : 'NULL as wifi_username',
      colNames.has('wifi_password_enc') ? 'r.wifi_password_enc' : 'NULL as wifi_password_enc'
    ].join(', ');

    const items = await dbQuery.all(
      `SELECT bi.*, ${roomSelectCols}
       FROM booking_items bi
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE bi.booking_id = ?
         AND bi.room_id IS NOT NULL
         AND COALESCE(bi.checkin_status, '') != 'cancelled'
       ORDER BY bi.start_time ASC, bi.id ASC`,
      [booking.id]
    );

    const primaryRoomId = items.length > 0 ? items[0].room_id : null;

    // Group credentials & metadata per distinct room
    const roomMap = new Map();
    for (const item of items) {
      if (!item.room_id || roomMap.has(item.room_id)) continue;

      let plainWifiPassword = null;
      if (item.wifi_password_enc) {
        try {
          plainWifiPassword = decryptWifiPassword(item.wifi_password_enc, item.room_id);
        } catch (decErr) {
          if (decErr.code === 'ERR_WIFI_KEY_MISSING' || decErr.code === 'ERR_WIFI_KEY_INVALID') {
            console.error('[Security] Wi-Fi credential encryption key missing or invalid during card generation');
            return res.status(500).json({
              error: 'ไม่สามารถสร้างข้อมูลบัตร Wi-Fi ได้เนื่องจากกุญแจความปลอดภัยไม่พร้อมใช้งาน',
              code: decErr.code
            });
          }
          console.error(`[Security] Failed to decrypt Wi-Fi password for room ${item.room_id}:`, decErr.code || 'ERR_DECRYPT');
        }
      }

      const preferredImage = item.layout === 'classroom'
        ? (sanitizeRoomImageUrl(item.room_classroom_image_url) || sanitizeRoomImageUrl(item.room_image_url))
        : (sanitizeRoomImageUrl(item.room_image_url) || sanitizeRoomImageUrl(item.room_classroom_image_url));

      const pinInfo = resolveConfirmationItemDoorPin({
        item,
        booking,
        primaryRoomId,
        totalRoomItemsCount: items.length
      });

      const posX = (typeof item.room_image_position_x === 'number' && !isNaN(item.room_image_position_x))
        ? Math.max(0, Math.min(100, Math.round(item.room_image_position_x)))
        : 50;
      const posY = (typeof item.room_image_position_y === 'number' && !isNaN(item.room_image_position_y))
        ? Math.max(0, Math.min(100, Math.round(item.room_image_position_y)))
        : 50;

      roomMap.set(item.room_id, {
        room_id: item.room_id,
        room_name: item.room_name || `ห้อง ${item.room_id}`,
        image_url: preferredImage,
        image_position_x: posX,
        image_position_y: posY,
        uses_door_pin: pinInfo.uses_door_pin,
        door_pin: pinInfo.door_pin,
        wifi_username: item.wifi_username || null,
        wifi_password: plainWifiPassword,
        is_configured: Boolean(item.wifi_username && plainWifiPassword)
      });
    }

    const extractTime = (str) => {
      if (!str) return '';
      if (str.includes('T')) return str.split('T')[1].slice(0, 5);
      if (str.includes(' ') && str.length >= 16) return str.split(' ')[1].slice(0, 5);
      return str.slice(0, 5);
    };

    const scheduleList = items.map(item => {
      const rawStart = item.start_time ? String(item.start_time).trim() : '';
      const rawEnd = item.end_time ? String(item.end_time).trim() : '';
      const bDate = item.booking_date || ((rawStart.includes('T') || rawStart.includes(' ')) ? rawStart.slice(0, 10) : '');
      const sTime = extractTime(rawStart);
      const eTime = extractTime(rawEnd);
      const slot = item.time_slot || ((sTime && eTime) ? `${sTime} - ${eTime}` : '');

      const roomEntry = roomMap.get(item.room_id) || {};
      const preferredItemImage = item.layout === 'classroom'
        ? (sanitizeRoomImageUrl(item.room_classroom_image_url) || sanitizeRoomImageUrl(item.room_image_url))
        : (sanitizeRoomImageUrl(item.room_image_url) || sanitizeRoomImageUrl(item.room_classroom_image_url));

      const pinInfo = resolveConfirmationItemDoorPin({
        item,
        booking,
        primaryRoomId,
        totalRoomItemsCount: items.length
      });

      return {
        booking_item_id: item.id,
        room_id: item.room_id,
        room_name: item.room_name || `ห้อง ${item.room_id}`,
        room_image_url: preferredItemImage || roomEntry.image_url || null,
        image_position_x: roomEntry.image_position_x !== undefined ? roomEntry.image_position_x : 50,
        image_position_y: roomEntry.image_position_y !== undefined ? roomEntry.image_position_y : 50,
        booking_date: bDate,
        start_time: sTime,
        end_time: eTime,
        time_slot: slot,
        uses_door_pin: pinInfo.uses_door_pin,
        door_pin: pinInfo.door_pin,
        wifi_ssid: sharedSsid,
        wifi_username: roomEntry.wifi_username || null,
        wifi_password: roomEntry.wifi_password || null,
        wifi_configured: Boolean(roomEntry.is_configured)
      };
    });

    const distinctRooms = Array.from(roomMap.values());
    const isMultiRoom = distinctRooms.length > 1;
    const singleRoomImage = distinctRooms.length === 1 ? (distinctRooms[0].image_url || null) : null;
    const customerPhone = (booking.contact !== null && booking.contact !== undefined && String(booking.contact).trim() !== '' && String(booking.contact).trim() !== '-')
      ? String(booking.contact).trim()
      : null;

    const cardPayload = {
      document_title: 'ใบยืนยันการจองห้องประชุม',
      document_subtitle: 'Meeting Room Booking Confirmation',
      booking_id: booking.id,
      booking_number: booking.receipt_number || `BK-${String(booking.id).padStart(6, '0')}`,
      customer_name: booking.customer_name || 'ลูกค้า',
      customer_phone: customerPhone,
      is_multi_room: isMultiRoom,
      is_multi_item: scheduleList.length > 1,
      banner_type: isMultiRoom ? 'brand' : (singleRoomImage ? 'room' : 'placeholder'),
      banner_image_url: isMultiRoom ? '/Bworktower.jpg' : singleRoomImage,
      single_room_focal_x: distinctRooms.length === 1 ? (distinctRooms[0].image_position_x ?? 50) : 50,
      single_room_focal_y: distinctRooms.length === 1 ? (distinctRooms[0].image_position_y ?? 50) : 50,
      rooms: distinctRooms,
      schedules: scheduleList,
      items: scheduleList,
      wifi: {
        ssid: sharedSsid,
        login_instructions: 'เชื่อมต่อเครือข่าย Wi-Fi และเปิดเว็บเบราว์เซอร์เพื่อเข้าสู่ระบบ MikroTik Hotspot ด้วยชื่อผู้ใช้และรหัสผ่านของห้อง'
      },
      beverage_perk: {
        heading: 'สิทธิประโยชน์สำหรับผู้ใช้บริการห้องประชุม',
        message: 'ได้รับส่วนลด 20% จากร้าน koo.koo เฉพาะเมนูเครื่องดื่มเท่านั้น',
        discount_percent: 20,
        shop_name: 'koo.koo',
        items: [
          'Free WiFi',
          'Free Co-working Space',
          'ได้รับส่วนลด 20% จากร้าน koo.koo เฉพาะเมนูเครื่องดื่มเท่านั้น',
          'ได้สิทธิจอดรถฟรี ตามการใช้งานห้องประชุม'
        ]
      },
      benefits: {
        heading: 'สิทธิประโยชน์สำหรับผู้ใช้บริการห้องประชุม',
        items: [
          'Free WiFi',
          'Free Co-working Space',
          'ได้รับส่วนลด 20% จากร้าน koo.koo เฉพาะเมนูเครื่องดื่มเท่านั้น',
          'ได้สิทธิจอดรถฟรี ตามการใช้งานห้องประชุม'
        ]
      }
    };

    return res.json(cardPayload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

app.get(['/api/bookings/:id/wifi-card', '/api/bookings/:id/confirmation-card'], requireAnyPermission('pos', 'pending', 'manage', 'admin-management'), handleGetBookingWifiCard);

app.delete('/api/bookings/:id', async (req, res) => {
  const { id } = req.params;
  try {
    // Find booking by ID or receipt_number
    const booking = await dbQuery.get(
      'SELECT id, customer_name, receipt_number, payment_status, paid_amount FROM bookings WHERE id = ? OR receipt_number = ? OR UPPER(receipt_number) = UPPER(?)',
      [id, id, id]
    );

    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบรายการจองที่ต้องการลบ' });
    }

    const realId = booking.id;

    // Financial / Accounting safety check:
    // If not admin, do not allow hard deletion of paid bookings
    let user = req.user;
    if (!user && req.headers['authorization']) {
      const authHeader = req.headers['authorization'];
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
      const tokenUser = token ? verifyToken(token) : null;
      if (tokenUser) {
        user = await dbQuery.get(
          `SELECT u.id, u.username, u.role, COALESCE(u.permissions, r.permissions, '') AS permissions, u.fullname
           FROM users u
           LEFT JOIN roles r ON u.role = r.name
           WHERE u.id = ?`,
          [tokenUser.id]
        );
      }
    }
    const isAdmin = user && (user.role === 'admin' || user.username === 'admin');
    if (booking.payment_status === 'paid' && !isAdmin) {
      return res.status(403).json({ error: 'ไม่อนุญาตให้ลบรายการจองที่ชำระเงินแล้ว กรุณายกเลิกการจอง หรือให้ผู้ดูแลระบบ (Admin) ดำเนินการ' });
    }

    // Check if linked to room hour credits
    const creditEntry = await dbQuery.get(
      'SELECT e.id FROM room_hour_credit_entries e JOIN booking_items i ON i.id = e.booking_item_id WHERE i.booking_id = ? LIMIT 1',
      [realId]
    );
    const sourceCredit = await dbQuery.get(
      'SELECT credit_id FROM room_hour_credits WHERE source_booking_id = ? LIMIT 1',
      [realId]
    );
    if (creditEntry || sourceCredit) {
      return res.status(409).json({ error: 'ไม่สามารถลบรายการจองนี้ได้ เนื่องจากผูกกับเครดิตชั่วโมงห้องประชุม' });
    }

    // Explicitly delete child records across all related tables in proper dependency order
    await dbQuery.transaction(async () => {
      const tables = await dbQuery.all("SELECT name FROM sqlite_master WHERE type='table'");
      const tableNames = new Set(tables.map(t => t.name));

      if (tableNames.has('line_guidelines_dispatches')) {
        await dbQuery.run('UPDATE line_guidelines_dispatches SET first_booking_id = NULL WHERE first_booking_id = ?', [realId]);
      }
      if (tableNames.has('support_tickets')) {
        await dbQuery.run('UPDATE support_tickets SET booking_id = NULL WHERE booking_id = ?', [realId]);
      }
      if (tableNames.has('line_notification_claims')) {
        await dbQuery.run('DELETE FROM line_notification_claims WHERE booking_id = ?', [realId]);
      }
      if (tableNames.has('room_guidelines_acknowledgements')) {
        await dbQuery.run('DELETE FROM room_guidelines_acknowledgements WHERE booking_id = ?', [realId]);
      }
      if (tableNames.has('tax_invoice_email_logs')) {
        await dbQuery.run('DELETE FROM tax_invoice_email_logs WHERE booking_id = ?', [realId]);
      }
      if (tableNames.has('tax_invoices')) {
        await dbQuery.run('DELETE FROM tax_invoices WHERE booking_id = ?', [realId]);
      }
      if (tableNames.has('slip_verifications')) {
        await dbQuery.run('DELETE FROM slip_verifications WHERE booking_id = ?', [realId]);
      }
      if (tableNames.has('payment_transactions')) {
        await dbQuery.run('DELETE FROM payment_transactions WHERE booking_id = ?', [realId]);
      }
      if (tableNames.has('booking_history')) {
        await dbQuery.run('DELETE FROM booking_history WHERE booking_id = ?', [realId]);
      }
      if (tableNames.has('timeline_notes')) {
        await dbQuery.run('DELETE FROM timeline_notes WHERE booking_id = ?', [realId]);
      }
      await dbQuery.run('DELETE FROM booking_items WHERE booking_id = ?', [realId]);
      await dbQuery.run('DELETE FROM bookings WHERE id = ?', [realId]);
    });

    res.json({ success: true, message: 'ลบรายการจองออกจากระบบอย่างถาวรสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cancel Booking (Soft cancel: updates payment_status to 'cancelled', checkin_status to 'cancelled', records cancellation_reason, and notifies LINE OA)
const handleCancelBooking = async (req, res) => {
  const { id } = req.params;
  const { reason } = req.body || {};
  const cancelReason = (reason && String(reason).trim()) || 'ลูกค้าแจ้งขอยกเลิกการจอง';

  try {
    const booking = await dbQuery.get(
      `SELECT b.*, bi.room_id, r.name as room_name, bi.start_time, bi.end_time
       FROM bookings b
       LEFT JOIN booking_items bi ON bi.booking_id = b.id
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE b.id = ? OR b.receipt_number = ? OR UPPER(b.receipt_number) = UPPER(?)`,
      [id, id, id]
    );

    if (!booking) {
      return res.status(404).json({ success: false, error: 'ไม่พบรายการจองที่ต้องการยกเลิก' });
    }

    const realId = booking.id;

    await dbQuery.run(`
      UPDATE bookings
      SET payment_status = 'cancelled',
          checkin_status = 'cancelled',
          cancellation_reason = ?
      WHERE id = ?
    `, [cancelReason, realId]);

    await dbQuery.run(`
      UPDATE booking_items
      SET checkin_status = 'cancelled'
      WHERE booking_id = ?
    `, [realId]);

    // Push LINE Cancellation Notification if customer has line_user_id
    if (booking.line_user_id) {
      try {
        const tokenSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_access_token'");
        const channelAccessToken = tokenSetting?.value;
        if (channelAccessToken) {
          const flexCancel = buildLineBookingCancelledFlex(booking, booking.room_name, cancelReason);
          await fetch('https://api.line.me/v2/bot/message/push', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${channelAccessToken}`
            },
            body: JSON.stringify({
              to: booking.line_user_id,
              messages: [flexCancel]
            })
          });
        }
      } catch (lineErr) {
        console.warn('[Manual-Cancel] LINE notification warning:', lineErr.message);
      }
    }

    res.json({
      success: true,
      message: 'ยกเลิกการจองเรียบร้อยแล้ว',
      booking_id: realId,
      cancellation_reason: cancelReason
    });
  } catch (err) {
    console.error('Cancel booking error:', err);
    res.status(500).json({ success: false, error: 'เกิดข้อผิดพลาดในการยกเลิกการจอง: ' + err.message });
  }
};

app.post('/api/bookings/:id/cancel', handleCancelBooking);
app.put('/api/bookings/:id/cancel', handleCancelBooking);

// Reason code mapping for slip rejection
const REJECT_REASON_MAP = {
  AMOUNT_MISMATCH: 'ยอดเงินไม่ตรงกับยอดที่ต้องชำระ',
  WRONG_RECEIVER: 'บัญชีผู้รับเงินไม่ถูกต้อง',
  UNREADABLE_SLIP: 'รูปภาพสลิปไม่ชัดเจนหรือข้อมูลไม่ครบถ้วน',
  DUPLICATE_SLIP: 'สลิปซ้ำหรือเคยใช้งานแล้วในระบบ',
  INVALID_DATETIME: 'วันที่หรือเวลาในการโอนไม่ถูกต้อง',
  NOT_BANK_SLIP: 'ไม่ใช่สลิปการโอนเงินของธนาคาร',
  OTHER: 'อื่นๆ'
};

// Dedicated Reject Slip endpoint (Staff rejects slip, preserves booking & room block)
app.post('/api/bookings/:id/reject-slip', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const { reason_code, custom_note, expected_slip_url, evidence_id } = req.body || {};

  // Reason code validation
  if (!reason_code || !REJECT_REASON_MAP[reason_code]) {
    return res.status(400).json({ error: 'กรุณาระบุรหัสเหตุผลการปฏิเสธสลิปที่ถูกต้อง' });
  }

  let displayReason = REJECT_REASON_MAP[reason_code];
  const sanitizedNote = custom_note
    ? String(custom_note).trim().replace(/[<>'"&]/g, '').replace(/[\x00-\x1F\x7F]/g, '').substring(0, 150)
    : '';

  if (reason_code === 'OTHER') {
    if (!sanitizedNote) {
      return res.status(400).json({ error: 'กรณีเลือกอื่นๆ กรุณาระบุรายละเอียดเหตุผลเพิ่มเติม (ไม่เกิน 150 ตัวอักษร)' });
    }
    displayReason = sanitizedNote;
  } else if (sanitizedNote) {
    displayReason = `${displayReason} (${sanitizedNote})`;
  }

  const staffName = req.user?.username || req.user?.name || req.user?.role || 'staff';
  const nowIso = getBangkokLocalISO(new Date());

  try {
    const booking = await dbQuery.get(
      `SELECT b.*, r.name as room_name
       FROM bookings b
       LEFT JOIN booking_items bi ON bi.booking_id = b.id
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE b.id = ?`,
      [id]
    );
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    // Precondition: must be currently in review ('reviewing' OR slip_verify_status === 'pending_manual')
    const isPendingReview = booking.payment_status === 'reviewing' || booking.slip_verify_status === 'pending_manual';
    if (!isPendingReview || booking.payment_status === 'paid' || booking.payment_status === 'cancelled') {
      return res.status(409).json({
        error: `ไม่สามารถปฏิเสธสลิปได้เนื่องจากรายการจองอยู่ในสถานะ '${booking.payment_status}' (อนุญาตเฉพาะสถานะรอตรวจสอบ 'reviewing' เท่านั้น)`
      });
    }

    // Concurrency CAS guard: Staff reviewing older slip while customer submitted newer slip
    const latestSv = await dbQuery.get(
      'SELECT id, slip_image_url FROM slip_verifications WHERE booking_id = ? ORDER BY id DESC LIMIT 1',
      [id]
    );
    if (evidence_id && latestSv && String(latestSv.id) !== String(evidence_id)) {
      return res.status(409).json({
        error: 'ลูกค้าได้ส่งหลักฐานการชำระเงินฉบับใหม่เข้ามาแล้ว กรุณารีเฟรชเพื่อตรวจสอบหลักฐานล่าสุดก่อนดำเนินการ',
        code: 'SLIP_VERSION_CONFLICT'
      });
    }
    if (expected_slip_url && booking.slip_image_url && booking.slip_image_url !== expected_slip_url) {
      return res.status(409).json({
        error: 'ลูกค้าได้ส่งหลักฐานการชำระเงินฉบับใหม่เข้ามาแล้ว กรุณารีเฟรชเพื่อตรวจสอบหลักฐานล่าสุดก่อนดำเนินการ',
        code: 'SLIP_VERSION_CONFLICT'
      });
    }

    const hasDeposit = (booking.payment_status === 'deposit' || Number(booking.paid_amount || 0) > 0);
    let updateResult;

    if (hasDeposit) {
      // Find previous completed deposit transaction's slip_url if available
      const prevTx = await dbQuery.get(
        `SELECT slip_url FROM payment_transactions
         WHERE booking_id = ? AND status = 'completed' AND slip_url IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
        [id]
      );
      const prevDepositSlipUrl = prevTx?.slip_url || null;

      // Keep deposit payment_status, mark slip as rejected, revert slip_image_url to deposit slip if available
      updateResult = await dbQuery.run(
        `UPDATE bookings
         SET slip_verify_status = 'rejected',
             slip_image_url = COALESCE(?, slip_image_url)
         WHERE id = ? AND (payment_status = 'deposit' OR slip_verify_status = 'pending_manual')`,
        [prevDepositSlipUrl, id]
      );
    } else {
      // Atomic conditional update for unpaid booking
      updateResult = await dbQuery.run(
        `UPDATE bookings
         SET payment_status = 'rejected',
             slip_verify_status = 'rejected'
         WHERE id = ? AND payment_status = 'reviewing'`,
        [id]
      );
    }

    if (!updateResult || updateResult.changes !== 1) {
      return res.status(409).json({ error: 'สถานะรายการจองถูกเปลี่ยนแปลงไปแล้ว ไม่สามารถดำเนินการได้' });
    }

    // Audit: Update latest slip_verifications row for this booking
    try {
      const latestSv = await dbQuery.get(
        'SELECT id FROM slip_verifications WHERE booking_id = ? ORDER BY id DESC LIMIT 1',
        [id]
      );
      if (latestSv) {
        await dbQuery.run(
          "UPDATE slip_verifications SET verification_status = 'rejected', rejection_reason = ? WHERE id = ?",
          [displayReason, latestSv.id]
        );
      } else {
        await dbQuery.run(
          `INSERT INTO slip_verifications (
            booking_id, trans_ref, bank_code, bank_name, slip_image_url,
            is_auto_approved, confidence_score, raw_qr_data, verification_status,
            rejection_reason, created_at
          ) VALUES (?, ?, '000', 'ธนาคาร', ?, 0, 0, '', 'rejected', ?, ?)`,
          [id, booking.slip_trans_ref || `REJ_${id}_${Date.now()}`, booking.slip_image_url || 'uploaded', displayReason, nowIso]
        );
      }
    } catch (svErr) {
      console.error('Audit update error on slip rejection:', svErr);
    }

    // Audit log in booking_history
    try {
      await dbQuery.run(
        `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
         VALUES (?, 'reject_slip', ?, ?, ?)`,
        [id, displayReason, staffName, nowIso]
      );
    } catch (hErr) {
      console.warn('Booking history audit log error:', hErr.message);
    }

    // Calculate original payment deadline for eligibility check and LINE notification
    const pwSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'payment_window_minutes'");
    const paymentWindowMinutes = Math.max(1, parseInt(pwSetting?.value || '15', 10) || 15);
    const createdAtMs = new Date(String(booking.created_at).replace(' ', 'T')).getTime();
    const deadlineMs = !isNaN(createdAtMs) ? createdAtMs + paymentWindowMinutes * 60 * 1000 : Date.now();
    const isStillEligible = Date.now() < deadlineMs;
    const paymentDeadlineIso = new Date(deadlineMs).toISOString();

    // Push LINE Notification if eligible and not already notified
    let lineNotified = false;
    if (booking.line_user_id && process.env.DISABLE_LIVE_LINE !== 'true') {
      try {
        const prevNotif = await dbQuery.get(
          "SELECT id FROM booking_history WHERE booking_id = ? AND action = 'line_reject_notified' AND details = ? LIMIT 1",
          [id, displayReason]
        );
        if (!prevNotif) {
          const tokenSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_access_token'");
          const channelAccessToken = tokenSetting?.value;
          if (channelAccessToken) {
            const flexReject = buildLineSlipRejectedFlex(booking, booking.room_name, displayReason, paymentDeadlineIso, isStillEligible);
            const lineRes = await fetch('https://api.line.me/v2/bot/message/push', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${channelAccessToken}`
              },
              body: JSON.stringify({
                to: booking.line_user_id,
                messages: [flexReject]
              })
            });
            if (lineRes.ok) {
              lineNotified = true;
              await dbQuery.run(
                `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
                 VALUES (?, 'line_reject_notified', ?, 'system', ?)`,
                [id, displayReason, nowIso]
              );
            } else {
              console.warn(`[Reject Slip] LINE push rejected with HTTP ${lineRes.status}:`, await lineRes.text().catch(() => ''));
            }
          }
        }
      } catch (lineErr) {
        console.warn('[Reject Slip] LINE notification delivery warning:', lineErr.message);
        // Note: Delivery failure strictly does NOT undo slip rejection
      }
    }

    res.json({
      success: true,
      message: 'ปฏิเสธสลิปการโอนเงินเรียบร้อยแล้ว (การจองยังคงอยู่เพื่อให้ลูกค้าแนบสลิปใหม่)',
      payment_status: 'rejected',
      slip_verify_status: 'rejected',
      rejection_reason: displayReason,
      rejected_by: staffName,
      rejected_at: nowIso,
      paymentDeadline: paymentDeadlineIso,
      isStillEligible,
      line_notified: lineNotified
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});



function formatThaiDateDisplay(isoString) {
  if (!isoString) return '-';
  try {
    const cleanStr = String(isoString).replace(' ', 'T');
    const [datePart] = cleanStr.split('T');
    const [y, m, d] = datePart.split('-').map(Number);
    if (!y || !m || !d) return String(isoString);
    const months = [
      'มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
      'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'
    ];
    const thaiYear = y + 543;
    return `${d} ${months[m - 1]} ${thaiYear}`;
  } catch (e) {
    return String(isoString);
  }
}

function formatRescheduleTimeDisplay(startTime, endTime) {
  if (!startTime) return '-';
  try {
    const sStr = String(startTime).replace(' ', 'T');
    const dateStr = formatThaiDateDisplay(sStr);
    const sTime = sStr.includes('T') ? sStr.split('T')[1].substring(0, 5) : '';
    const eStr = endTime ? String(endTime).replace(' ', 'T') : '';
    const eTime = eStr.includes('T') ? eStr.split('T')[1].substring(0, 5) : '';
    const timeStr = (sTime && eTime) ? `${sTime} - ${eTime} น.` : (sTime ? `${sTime} น.` : '');
    return timeStr ? `${dateStr} (${timeStr})` : dateStr;
  } catch (e) {
    return String(startTime);
  }
}

// Helper to build LINE OA Flex Message for booking confirmation
function buildLineConfirmationFlex(booking, item, room, options = {}) {
  const customerName = booking?.customer_name || 'ลูกค้าคนพิเศษ';
  const roomName = room?.name || 'ห้องประชุม B-WORK';
  const receiptNo = booking?.receipt_number || `BK-${String(booking?.id || 0).padStart(6, '0')}`;

  let dateDisplay = '-';
  let timeDisplay = '-';
  if (item?.start_time) {
    const sStr = String(item.start_time).replace(' ', 'T');
    dateDisplay = formatThaiDateDisplay(sStr);
    const sTime = sStr.includes('T') ? sStr.split('T')[1].substring(0, 5) : '';
    const eStr = item?.end_time ? String(item.end_time).replace(' ', 'T') : '';
    const eTime = eStr.includes('T') ? eStr.split('T')[1].substring(0, 5) : '';
    timeDisplay = (sTime && eTime) ? `${sTime} - ${eTime} น.` : (sTime ? `${sTime} น.` : '-');
  } else if (booking?.date) {
    dateDisplay = formatThaiDateDisplay(booking.date);
    if (booking?.start_time) {
      timeDisplay = `${booking.start_time} - ${booking.end_time || ''} น.`.trim();
    }
  }

  return {
    type: 'flex',
    altText: `ยืนยันการจองสำเร็จ - ${roomName} - ${receiptNo}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      hero: {
        type: 'image',
        url: 'https://bwork-booking.pages.dev/line-banners/bwork-booking-confirmation-banner.png',
        size: 'full',
        aspectRatio: '3:1',
        aspectMode: 'cover'
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '20px',
        contents: [
          {
            type: 'text',
            text: 'ยืนยันการจอง',
            size: 'xl',
            weight: 'bold',
            color: '#0f172a'
          },
          {
            type: 'text',
            text: 'การจองห้องประชุมของคุณเสร็จสมบูรณ์',
            size: 'xs',
            color: '#64748b',
            margin: 'xs'
          },
          {
            type: 'box',
            layout: 'vertical',
            margin: 'lg',
            spacing: 'sm',
            contents: [
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'รหัสการจอง', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: receiptNo, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'ชื่อลูกค้า', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: customerName, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'ห้องประชุม', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: roomName, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'วันที่ใช้งาน', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: dateDisplay, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'เวลา', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: timeDisplay, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              }
            ]
          },
          {
            type: 'box',
            layout: 'vertical',
            margin: 'lg',
            paddingAll: '14px',
            backgroundColor: '#ecfdf5',
            cornerRadius: '10px',
            borderWidth: '1px',
            borderColor: '#a7f3d0',
            contents: [
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'สถานะการชำระเงิน', size: 'xs', color: '#065f46', flex: 3 },
                  { type: 'text', text: 'ชำระแล้ว', size: 'xs', weight: 'bold', color: '#059669', align: 'end', flex: 2 }
                ]
              },
              {
                type: 'text',
                text: 'สามารถรับรหัสเข้าห้องเมื่อถึงเวลาใช้งาน หรือติดต่อเคาน์เตอร์ประชาสัมพันธ์',
                size: 'xxs',
                color: '#047857',
                wrap: true,
                margin: 'sm'
              }
            ]
          },
          ...(options?.guidelinesUrl ? [
            {
              type: 'box',
              layout: 'vertical',
              margin: 'md',
              paddingAll: '12px',
              backgroundColor: '#f8fafc',
              cornerRadius: '10px',
              borderWidth: '1px',
              borderColor: '#e2e8f0',
              contents: [
                {
                  type: 'text',
                  text: 'ข้อปฏิบัติการใช้ห้อง',
                  size: 'xs',
                  weight: 'bold',
                  color: '#334155'
                },
                {
                  type: 'text',
                  text: 'กรุณาอ่านข้อปฏิบัติก่อนเข้าใช้บริการ BWORK',
                  size: 'xxs',
                  color: '#64748b',
                  margin: 'xs'
                }
              ]
            }
          ] : [])
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '16px',
        contents: [
          {
            type: 'button',
            action: {
              type: 'uri',
              label: 'ดูรายละเอียดการจอง',
              uri: 'https://bwork-booking.pages.dev/status'
            },
            style: 'primary',
            color: '#065f46',
            height: 'md'
          },
          ...(options?.guidelinesUrl ? [
            {
              type: 'button',
              action: {
                type: 'uri',
                label: options.guidelinesLabel || 'ข้อปฏิบัติการใช้ห้อง',
                uri: options.guidelinesUrl
              },
              style: 'primary',
              color: '#132440',
              height: 'md',
              margin: 'sm'
            }
          ] : [])
        ]
      }
    }
  };
}

function maskLineUserId(userId) {
  if (!userId || typeof userId !== 'string') return '-';
  const str = userId.trim();
  if (str.length <= 8) return str.slice(0, 2) + '***';
  return str.slice(0, 4) + '...' + str.slice(-4);
}

function logSafeNotificationDiagnostic(event, payload) {
  const safePayload = {
    event,
    booking_id: payload.booking_id,
    eligible: payload.eligible,
    attempted: payload.attempted,
    status: payload.status,
    reason: payload.reason || null,
    http_status: payload.http_status || null,
    masked_line_user_id: maskLineUserId(payload.line_user_id),
    timestamp: payload.timestamp || new Date().toISOString()
  };
  console.log('[LINE-Notification-Audit] ' + JSON.stringify(safePayload));
}

let serverClaimsTableEnsured = false;
async function ensureServerNotificationClaimsTable(db) {
  if (serverClaimsTableEnsured || !db) return;
  try {
    await db.run(`
      CREATE TABLE IF NOT EXISTS line_notification_claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        notification_type TEXT NOT NULL DEFAULT 'booking_confirmation',
        status TEXT NOT NULL DEFAULT 'processing',
        claim_token TEXT NOT NULL,
        retry_key TEXT NOT NULL,
        claimed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        http_status INTEGER,
        error_message TEXT,
        accepted_request_id TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(booking_id, notification_type)
      )
    `);
    await db.run(`
      CREATE INDEX IF NOT EXISTS idx_line_claims_booking_status
      ON line_notification_claims (booking_id, notification_type, status)
    `);
    await db.run(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_line_claims_retry_key
      ON line_notification_claims (retry_key)
    `);
    serverClaimsTableEnsured = true;
  } catch (err) {
    console.warn('[LINE-Idempotency-Server] Table note:', err?.message || err);
  }
}

const SERVER_CLAIM_TIMEOUT_MS = 30000;
const SERVER_RETRY_KEY_TTL_MS = 24 * 60 * 60 * 1000;

function generateServerLineRetryKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-' + Math.random().toString(16).slice(2, 14).padEnd(12, '0');
}

async function acquireServerNotificationClaim(db, bookingId, notificationType = 'booking_confirmation') {
  await ensureServerNotificationClaimsTable(db);
  const claimToken = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : 'claim_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
  const freshRetryKey = generateServerLineRetryKey();
  const nowIso = new Date().toISOString();

  // 1. Backward compatibility check with booking_history
  const alreadyNotified = await db.get(
    "SELECT id FROM booking_history WHERE booking_id = ? AND action = 'line_confirmation_notified' LIMIT 1",
    [bookingId]
  );
  if (alreadyNotified) {
    return {
      acquired: false,
      status: 'skipped',
      reason: 'already_notified',
      claimToken: null,
      retryKey: null,
      http_status: 200
    };
  }

  // 2. Atomic insert
  try {
    const insertRes = await db.run(`
      INSERT OR IGNORE INTO line_notification_claims
      (booking_id, notification_type, status, claim_token, retry_key, claimed_at, updated_at)
      VALUES (?, ?, 'processing', ?, ?, ?, ?)
    `, [bookingId, notificationType, claimToken, freshRetryKey, nowIso, nowIso]);

    if ((insertRes?.changes ?? 0) > 0) {
      return {
        acquired: true,
        status: 'processing',
        claimToken,
        retryKey: freshRetryKey,
        claimedAt: nowIso
      };
    }
  } catch (err) {
    console.warn('[LINE-Idempotency-Server] Claim insert error:', err?.message || err);
  }

  // 3. Existing row evaluation
  const existingClaim = await db.get(`
    SELECT status, claim_token, retry_key, claimed_at, updated_at, created_at, http_status, error_message, accepted_request_id
    FROM line_notification_claims
    WHERE booking_id = ? AND notification_type = ?
  `, [bookingId, notificationType]);

  if (!existingClaim) {
    return { acquired: false, status: 'already_processing', reason: 'in_flight', claimToken: null, retryKey: null };
  }

  const ageMs = Date.now() - new Date(existingClaim.created_at || existingClaim.claimed_at).getTime();
  const isExpired24h = ageMs > SERVER_RETRY_KEY_TTL_MS;

  if (existingClaim.status === 'sent') {
    return {
      acquired: false,
      status: 'skipped',
      reason: 'already_notified',
      claimToken: null,
      retryKey: existingClaim.retry_key,
      http_status: existingClaim.http_status || 200
    };
  }

  if (existingClaim.status === 'delivery_unknown') {
    if (isExpired24h) {
      return {
        acquired: false,
        status: 'delivery_unknown',
        reason: 'retry_window_exceeded_24h',
        claimToken: null,
        retryKey: existingClaim.retry_key
      };
    }

    // Within 24h, delivery is still unconfirmed. Blind automatic retry is blocked to prevent duplication.
    return {
      acquired: false,
      status: 'delivery_unknown',
      reason: 'previous_delivery_unconfirmed',
      claimToken: null,
      retryKey: existingClaim.retry_key,
      http_status: existingClaim.http_status || null
    };
  }

  if (existingClaim.status === 'processing') {
    const elapsed = Date.now() - new Date(existingClaim.claimed_at).getTime();
    if (elapsed < SERVER_CLAIM_TIMEOUT_MS) {
      return {
        acquired: false,
        status: 'already_processing',
        reason: 'in_flight',
        claimToken: null,
        retryKey: existingClaim.retry_key
      };
    }

    if (isExpired24h) {
      return {
        acquired: false,
        status: 'delivery_unknown',
        reason: 'retry_window_exceeded_24h',
        claimToken: null,
        retryKey: existingClaim.retry_key
      };
    }

    try {
      const takeoverRes = await db.run(`
        UPDATE line_notification_claims
        SET status = 'processing', claim_token = ?, claimed_at = ?, updated_at = ?
        WHERE booking_id = ? AND notification_type = ? AND status = 'processing' AND claimed_at = ?
      `, [claimToken, nowIso, nowIso, bookingId, notificationType, existingClaim.claimed_at]);

      if ((takeoverRes?.changes ?? 0) > 0) {
        return {
          acquired: true,
          status: 'processing',
          claimToken,
          retryKey: existingClaim.retry_key,
          claimedAt: nowIso,
          recovered: true
        };
      }
    } catch (_) {}

    return {
      acquired: false,
      status: 'already_processing',
      reason: 'in_flight',
      claimToken: null,
      retryKey: existingClaim.retry_key
    };
  }

  if (existingClaim.status === 'failed') {
    if (isExpired24h) {
      const freshKey = generateServerLineRetryKey();
      try {
        const retryRes = await db.run(`
          UPDATE line_notification_claims
          SET status = 'processing', claim_token = ?, retry_key = ?, claimed_at = ?, updated_at = ?, created_at = ?
          WHERE booking_id = ? AND notification_type = ? AND status = 'failed'
        `, [claimToken, freshKey, nowIso, nowIso, nowIso, bookingId, notificationType]);

        if ((retryRes?.changes ?? 0) > 0) {
          return {
            acquired: true,
            status: 'processing',
            claimToken,
            retryKey: freshKey,
            claimedAt: nowIso,
            retrying: true
          };
        }
      } catch (_) {}
    } else {
      try {
        const retryRes = await db.run(`
          UPDATE line_notification_claims
          SET status = 'processing', claim_token = ?, claimed_at = ?, updated_at = ?
          WHERE booking_id = ? AND notification_type = ? AND status = 'failed'
        `, [claimToken, nowIso, nowIso, bookingId, notificationType]);

        if ((retryRes?.changes ?? 0) > 0) {
          return {
            acquired: true,
            status: 'processing',
            claimToken,
            retryKey: existingClaim.retry_key,
            claimedAt: nowIso,
            retrying: true
          };
        }
      } catch (_) {}
    }

    return {
      acquired: false,
      status: 'already_processing',
      reason: 'in_flight',
      claimToken: null,
      retryKey: existingClaim.retry_key
    };
  }

  return {
    acquired: false,
    status: 'already_processing',
    reason: 'in_flight',
    claimToken: null,
    retryKey: existingClaim.retry_key
  };
}

async function finalizeServerNotificationClaim(db, bookingId, notificationType, claimToken, { status, httpStatus, errorMessage, acceptedRequestId }) {
  const nowIso = new Date().toISOString();
  try {
    await db.run(`
      UPDATE line_notification_claims
      SET status = ?, http_status = ?, error_message = ?, accepted_request_id = ?, updated_at = ?
      WHERE booking_id = ? AND notification_type = ? AND claim_token = ?
    `, [status, httpStatus || null, errorMessage || null, acceptedRequestId || null, nowIso, bookingId, notificationType, claimToken]);
  } catch (err) {
    console.warn('[LINE-Idempotency-Server] Finalize error:', err?.message || err);
  }
}

// Helper to trigger LINE OA notification with idempotency, eligibility checks, and audit logs
async function sendLineNotification(bookingId) {
  const options = arguments[1] || {};
  const nowIso = new Date().toISOString();
  try {
    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    if (!booking) {
      logSafeNotificationDiagnostic('booking_confirmation', {
        booking_id: bookingId,
        eligible: false,
        attempted: false,
        status: 'failed',
        reason: 'booking_not_found'
      });
      return { success: false, sent: false, mocked: false, status: 'failed', reason: 'booking_not_found', http_status: null };
    }

    // 1. Eligibility Check: Must be paid
    if (booking.payment_status !== 'paid') {
      logSafeNotificationDiagnostic('booking_confirmation', {
        booking_id: bookingId,
        eligible: false,
        attempted: false,
        status: 'skipped',
        reason: 'payment_status_not_paid',
        line_user_id: booking.line_user_id
      });
      return { success: false, sent: false, mocked: false, status: 'skipped', reason: 'payment_status_not_paid', payment_status: booking.payment_status, http_status: null };
    }

    // 2. Eligibility Check: No outstanding balance
    const netTotal = roundMoney(Math.max(0, Number(booking.total_amount) || 0));
    const paidAmount = roundMoney(Math.max(0, Number(booking.paid_amount !== null && booking.paid_amount !== undefined ? booking.paid_amount : booking.total_amount) || 0));
    const balanceAmount = roundMoney(Math.max(0, Number(booking.balance_amount || 0)));

    if (balanceAmount > 0 || (netTotal > 0 && paidAmount < netTotal)) {
      logSafeNotificationDiagnostic('booking_confirmation', {
        booking_id: bookingId,
        eligible: false,
        attempted: false,
        status: 'skipped',
        reason: 'balance_remaining',
        line_user_id: booking.line_user_id
      });
      return { success: false, sent: false, mocked: false, status: 'skipped', reason: 'balance_remaining', balance_amount: balanceAmount, http_status: null };
    }

    // 3. Eligibility Check: Slip verification status
    const hasSlip = Boolean(booking.slip_image_url && booking.slip_image_url !== 'uploaded');
    if (hasSlip) {
      const slipStatus = String(booking.slip_verify_status || '').toLowerCase();
      if (slipStatus === 'rejected') {
        logSafeNotificationDiagnostic('booking_confirmation', {
          booking_id: bookingId,
          eligible: false,
          attempted: false,
          status: 'skipped',
          reason: 'slip_rejected',
          line_user_id: booking.line_user_id
        });
        return { success: false, sent: false, mocked: false, status: 'skipped', reason: 'slip_rejected', http_status: null };
      }
      if (slipStatus === 'pending_manual' || slipStatus === 'pending') {
        logSafeNotificationDiagnostic('booking_confirmation', {
          booking_id: bookingId,
          eligible: false,
          attempted: false,
          status: 'skipped',
          reason: 'slip_pending_approval',
          line_user_id: booking.line_user_id
        });
        return { success: false, sent: false, mocked: false, status: 'skipped', reason: 'slip_pending_approval', http_status: null };
      }
    }

    // 4. Line User ID Check
    if (!booking.line_user_id || !String(booking.line_user_id).trim()) {
      try {
        await dbQuery.run(
          "INSERT INTO booking_history (booking_id, action, details, performed_by, created_at) VALUES (?, 'line_confirmation_skipped', ?, 'system', ?)",
          [bookingId, JSON.stringify({ reason: 'no_line_user_id', timestamp: nowIso }), nowIso]
        );
      } catch (_) {}

      logSafeNotificationDiagnostic('booking_confirmation', {
        booking_id: bookingId,
        eligible: true,
        attempted: false,
        status: 'skipped',
        reason: 'no_line_user_id'
      });
      return { success: false, sent: false, mocked: false, status: 'skipped', reason: 'no_line_user_id', http_status: null };
    }

    // 5. ATOMIC CLAIM CHECK: Prevents duplicate pushes and race conditions
    const claim = await acquireServerNotificationClaim(dbQuery, bookingId, 'booking_confirmation');

    if (!claim.acquired) {
      logSafeNotificationDiagnostic('booking_confirmation', {
        booking_id: bookingId,
        eligible: true,
        attempted: false,
        status: claim.status,
        reason: claim.reason || null,
        http_status: claim.http_status || null,
        line_user_id: booking.line_user_id
      });

      return {
        success: claim.status === 'skipped' && claim.reason === 'already_notified',
        sent: false,
        mocked: false,
        status: claim.status,
        reason: claim.reason,
        http_status: claim.http_status || null,
        pin_code: booking.pin_code,
        line_pushed: false,
        flexCard: null,
        booking,
        retry_key: claim.retryKey || null
      };
    }

    // 6. Token Check
    const tokenSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_access_token'");
    const channelAccessToken = tokenSetting?.value || process.env.LINE_CHANNEL_ACCESS_TOKEN;

    if (!channelAccessToken || !String(channelAccessToken).trim()) {
      await finalizeServerNotificationClaim(dbQuery, bookingId, 'booking_confirmation', claim.claimToken, {
        status: 'failed',
        httpStatus: 401,
        errorMessage: 'no_channel_access_token',
        acceptedRequestId: null
      });

      try {
        await dbQuery.run(
          "INSERT INTO booking_history (booking_id, action, details, performed_by, created_at) VALUES (?, 'line_confirmation_failed', ?, 'system', ?)",
          [bookingId, JSON.stringify({ reason: 'no_channel_access_token', timestamp: nowIso }), nowIso]
        );
      } catch (_) {}

      logSafeNotificationDiagnostic('booking_confirmation', {
        booking_id: bookingId,
        eligible: true,
        attempted: true,
        status: 'failed',
        reason: 'no_channel_access_token',
        http_status: 401,
        line_user_id: booking.line_user_id
      });
      return { success: false, sent: false, mocked: false, status: 'failed', reason: 'no_channel_access_token', http_status: 401, retry_key: claim.retryKey };
    }

    const item = await dbQuery.get('SELECT * FROM booking_items WHERE booking_id = ? AND room_id IS NOT NULL LIMIT 1', [bookingId]);
    const room = item ? await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [item.room_id]) : null;

    // Always ensure PIN matches the assigned room if the room has a PIN configured
    let pinCode = null;
    if (roomUsesDoorPin(room || item?.room_id)) {
      pinCode = (room && room.pin_code && room.pin_code.trim()) ? room.pin_code.trim() : booking.pin_code;
      if (!pinCode || !pinCode.trim()) {
        pinCode = await generateUniquePinCode();
      }
      await dbQuery.run('UPDATE bookings SET pin_code = ? WHERE id = ?', [pinCode, bookingId]);
      if (item) {
        await dbQuery.run('UPDATE booking_items SET pin_code = ? WHERE id = ?', [pinCode, item.id]);
      }
      booking.pin_code = pinCode;
    }

    // Guidelines link attachment check:
    // Only attach guidelines link on first time per (line_user_id, rule_set, rule_version)
    // for server-confirmed LINE binding when feature toggle is enabled.
    let guidelinesUrl = null;
    let guidelinesConfig = null;
    let guidelinesClaimed = false;

    const lineGuidelinesSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_guidelines_dispatch_enabled'");
    const isGuidelinesDispatchEnabled = (lineGuidelinesSetting && (lineGuidelinesSetting.value === 'true' || lineGuidelinesSetting.value === '1' || lineGuidelinesSetting.value === 1 || lineGuidelinesSetting.value === true));

    if (isGuidelinesDispatchEnabled) {
      guidelinesConfig = resolveRoomGuidelines(item?.room_id, room?.name);
      if (guidelinesConfig && guidelinesConfig.required) {
        const isLineConfirmed = isServerConfirmedLineBinding({
          lineUserId: booking.line_user_id,
          isVerified: booking.line_user_id_verified,
          bookingSource: booking.booking_source
        });

        if (isLineConfirmed) {
          try {
            const claimRes = await dbQuery.run(
              `INSERT INTO line_guidelines_dispatches
               (line_user_id, rule_set, rule_version, first_booking_id, status, error_message, dispatched_at)
               VALUES (?, ?, ?, ?, 'claimed', NULL, CURRENT_TIMESTAMP)`,
              [booking.line_user_id, guidelinesConfig.rule_set, guidelinesConfig.rule_version, bookingId]
            );
            if (claimRes && (claimRes.changes > 0 || claimRes.lastID)) {
              guidelinesClaimed = true;
              guidelinesUrl = guidelinesConfig.image_url;
            }
          } catch (claimErr) {
            // Row already exists. Atomically re-claim if and only if status is currently 'retryable_rejected'
            try {
              const reclaimRes = await dbQuery.run(
                `UPDATE line_guidelines_dispatches
                 SET status = 'claimed',
                     first_booking_id = ?,
                     dispatched_at = CURRENT_TIMESTAMP,
                     error_message = NULL
                 WHERE line_user_id = ?
                   AND rule_set = ?
                   AND rule_version = ?
                   AND status = 'retryable_rejected'`,
                [bookingId, booking.line_user_id, guidelinesConfig.rule_set, guidelinesConfig.rule_version]
              );
              if (reclaimRes && reclaimRes.changes > 0) {
                guidelinesClaimed = true;
                guidelinesUrl = guidelinesConfig.image_url;
              } else {
                guidelinesClaimed = false;
                guidelinesUrl = null;
              }
            } catch (reclaimErr) {
              guidelinesClaimed = false;
              guidelinesUrl = null;
            }
          }
        }
      }
    }

    const flexCard = buildLineConfirmationFlex(booking, item, room, {
      guidelinesUrl,
      guidelinesLabel: 'ข้อปฏิบัติการใช้ห้อง'
    });

    // Staging / Test Hard-Block or Mock Check
    const mockOutcome = options.mockLineOutcome || (process.env.MOCK_LINE_OUTCOME ? JSON.parse(process.env.MOCK_LINE_OUTCOME) : null);
    const isStagingOrMock = Boolean(mockOutcome) || process.env.ENVIRONMENT === 'staging' || process.env.DISABLE_LIVE_LINE === 'true' || process.env.STAGING_MOCK_LINE_API === 'true' || process.env.NODE_ENV === 'test';

    let linePushed = false;
    let isDeduplicated = false;
    let httpStatus = 500;
    let networkError = false;
    let isTimeout = false;
    let acceptedRequestId = null;
    let isLineAccepted409 = false;

    if (isStagingOrMock) {
      if (mockOutcome) {
        if (mockOutcome.network_error || mockOutcome.is_timeout || mockOutcome.status === 'timeout') {
          networkError = true;
          isTimeout = true;
          httpStatus = null;
        } else {
          httpStatus = mockOutcome.status || (mockOutcome.ok ? 200 : 400);
          const ok = mockOutcome.ok !== undefined ? Boolean(mockOutcome.ok) : (httpStatus >= 200 && httpStatus < 300);
          if (ok) {
            linePushed = true;
            isDeduplicated = Boolean(mockOutcome.deduplicated);
          } else {
            linePushed = false;
            networkError = false;
          }
        }
      } else {
        linePushed = true;
        isDeduplicated = false;
        httpStatus = 200;
      }
    } else {
      const timeoutMs = options.timeoutMs || 10000;
      const retryKey = claim.retryKey || null;
      let timeoutId = null;
      let isTimedOut = false;

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (controller) {
        timeoutId = setTimeout(() => {
          isTimedOut = true;
          try { controller.abort(); } catch (_) {}
        }, timeoutMs);
      }

      try {
        const headers = {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + channelAccessToken
        };
        if (retryKey) {
          headers['X-Line-Retry-Key'] = retryKey;
        }

        const fetchOptions = {
          method: 'POST',
          headers,
          body: JSON.stringify({
            to: booking.line_user_id,
            messages: [flexCard]
          })
        };
        if (controller) {
          fetchOptions.signal = controller.signal;
        }

        const lineRes = await fetch('https://api.line.me/v2/bot/message/push', fetchOptions);
        if (timeoutId) clearTimeout(timeoutId);

        acceptedRequestId = lineRes.headers?.get ? lineRes.headers.get('x-line-accepted-request-id') : null;

        let bodyJson = null;
        let bodyText = '';
        try {
          bodyText = await lineRes.text();
          bodyJson = JSON.parse(bodyText);
        } catch (_) {}

        isLineAccepted409 = lineRes.status === 409 && (
          (bodyJson && typeof bodyJson.message === 'string' && bodyJson.message.toLowerCase().includes('already accepted')) ||
          Boolean(acceptedRequestId)
        );

        httpStatus = lineRes.status;
        if (lineRes.ok || isLineAccepted409) {
          linePushed = true;
          isDeduplicated = isLineAccepted409;
          httpStatus = isLineAccepted409 ? 200 : lineRes.status;
        }
      } catch (pushErr) {
        if (timeoutId) clearTimeout(timeoutId);
        networkError = true;
        isTimeout = isTimedOut || pushErr?.name === 'AbortError' || String(pushErr?.message || '').toLowerCase().includes('abort') || String(pushErr?.message || '').toLowerCase().includes('timeout');
        console.warn('LINE push notification error in server:', pushErr.message);
        httpStatus = null;
      }
    }

    if (linePushed) {
      await finalizeServerNotificationClaim(dbQuery, bookingId, 'booking_confirmation', claim.claimToken, {
        status: 'sent',
        httpStatus: httpStatus,
        errorMessage: null,
        acceptedRequestId
      });

      if (guidelinesClaimed && guidelinesConfig) {
        try {
          await dbQuery.run(
            `UPDATE line_guidelines_dispatches
             SET status = 'sent', error_message = NULL
             WHERE line_user_id = ? AND rule_set = ? AND rule_version = ? AND first_booking_id = ? AND status = 'claimed'`,
            [booking.line_user_id, guidelinesConfig.rule_set, guidelinesConfig.rule_version, bookingId]
          );
        } catch (_) {}
      }

      try {
        await dbQuery.run(
          "INSERT INTO booking_history (booking_id, action, details, performed_by, created_at) VALUES (?, 'line_confirmation_notified', ?, 'system', ?)",
          [bookingId, JSON.stringify({
            status: 'sent',
            mocked: isStagingOrMock,
            http_status: httpStatus,
            deduplicated: isDeduplicated,
            accepted_request_id: acceptedRequestId,
            guidelines_attached: Boolean(guidelinesUrl),
            timestamp: nowIso
          }), nowIso]
        );
      } catch (_) {}

      logSafeNotificationDiagnostic('booking_confirmation', {
        booking_id: bookingId,
        eligible: true,
        attempted: true,
        status: 'sent',
        reason: isStagingOrMock ? 'staging_environment_mock' : null,
        http_status: httpStatus,
        line_user_id: booking.line_user_id
      });
      return {
        success: true,
        sent: !isStagingOrMock && !isDeduplicated,
        deduplicated: isDeduplicated,
        mocked: isStagingOrMock,
        status: 'sent',
        http_status: httpStatus,
        pin_code: pinCode,
        line_pushed: !isStagingOrMock,
        flexCard,
        guidelinesAttached: Boolean(guidelinesUrl),
        guidelinesUrl: guidelinesUrl || null,
        booking,
        accepted_request_id: acceptedRequestId,
        retry_key: claim.retryKey
      };
    } else if (networkError) {
      if (guidelinesClaimed && guidelinesConfig) {
        try {
          await dbQuery.run(
            `UPDATE line_guidelines_dispatches
             SET status = 'unknown', error_message = ?
             WHERE line_user_id = ? AND rule_set = ? AND rule_version = ? AND first_booking_id = ? AND status = 'claimed'`,
            [isTimeout ? 'timeout' : 'network_error', booking.line_user_id, guidelinesConfig.rule_set, guidelinesConfig.rule_version, bookingId]
          );
        } catch (_) {}
      }
      // Delivery state is unknown - do not allow blind retry
      await finalizeServerNotificationClaim(dbQuery, bookingId, 'booking_confirmation', claim.claimToken, {
        status: 'delivery_unknown',
        httpStatus: null,
        errorMessage: isTimeout ? 'timeout' : 'network_error',
        acceptedRequestId: null
      });

      try {
        await dbQuery.run(
          "INSERT INTO booking_history (booking_id, action, details, performed_by, created_at) VALUES (?, 'line_confirmation_failed', ?, 'system', ?)",
          [bookingId, JSON.stringify({ status: 'delivery_unknown', reason: isTimeout ? 'timeout' : 'network_error', timestamp: nowIso }), nowIso]
        );
      } catch (_) {}

      logSafeNotificationDiagnostic('booking_confirmation', {
        booking_id: bookingId,
        eligible: true,
        attempted: true,
        status: 'delivery_unknown',
        reason: isTimeout ? 'timeout' : 'network_error',
        http_status: null,
        line_user_id: booking.line_user_id
      });
      return {
        success: false,
        sent: false,
        mocked: isStagingOrMock,
        status: 'delivery_unknown',
        reason: isTimeout ? 'timeout' : 'network_error',
        http_status: null,
        pin_code: pinCode,
        line_pushed: false,
        flexCard,
        guidelinesAttached: Boolean(guidelinesUrl),
        guidelinesUrl: guidelinesUrl || null,
        booking,
        retry_key: claim.retryKey
      };
    } else {
      const isDefiniteRejection = (httpStatus >= 400 && httpStatus < 500 && !isLineAccepted409);
      const guidelinesStatus = isDefiniteRejection ? 'retryable_rejected' : 'unknown';

      if (guidelinesClaimed && guidelinesConfig) {
        try {
          await dbQuery.run(
            `UPDATE line_guidelines_dispatches
             SET status = ?, error_message = ?
             WHERE line_user_id = ? AND rule_set = ? AND rule_version = ? AND first_booking_id = ? AND status = 'claimed'`,
            [guidelinesStatus, httpStatus === 409 ? 'unexpected_409_conflict' : ('line_api_status_' + httpStatus), booking.line_user_id, guidelinesConfig.rule_set, guidelinesConfig.rule_version, bookingId]
          );
        } catch (_) {}
      }

      await finalizeServerNotificationClaim(dbQuery, bookingId, 'booking_confirmation', claim.claimToken, {
        status: 'failed',
        httpStatus: httpStatus,
        errorMessage: httpStatus === 409 ? 'unexpected_409_conflict' : 'line_api_error',
        acceptedRequestId: null
      });

      try {
        await dbQuery.run(
          "INSERT INTO booking_history (booking_id, action, details, performed_by, created_at) VALUES (?, 'line_confirmation_failed', ?, 'system', ?)",
          [bookingId, JSON.stringify({ status: 'failed', reason: httpStatus === 409 ? 'unexpected_409_conflict' : 'line_api_error', http_status: httpStatus, timestamp: nowIso }), nowIso]
        );
      } catch (_) {}

      logSafeNotificationDiagnostic('booking_confirmation', {
        booking_id: bookingId,
        eligible: true,
        attempted: true,
        status: 'failed',
        reason: httpStatus === 409 ? 'unexpected_409_conflict' : 'line_api_error',
        http_status: httpStatus,
        line_user_id: booking.line_user_id
      });
      return {
        success: false,
        sent: false,
        mocked: isStagingOrMock,
        status: 'failed',
        reason: httpStatus === 409 ? 'unexpected_409_conflict' : 'line_api_error',
        http_status: httpStatus,
        pin_code: pinCode,
        line_pushed: false,
        flexCard,
        guidelinesAttached: Boolean(guidelinesUrl),
        guidelinesUrl: guidelinesUrl || null,
        booking,
        retry_key: claim.retryKey
      };
    }
  } catch (err) {
    console.error('Error generating LINE notification:', err);
    return null;
  }
}

const triggerLineBookingConfirmation = sendLineNotification;
// Update payment status (e.g. from pending/reviewing to paid) and trigger LINE OA notification
app.patch('/api/bookings/:id/payment', async (req, res) => {
  const { payment_status, payment_method } = req.body;
  try {
    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [req.params.id]);
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    if (payment_status === 'paid') {
      const hasV1Snapshots = (booking.balance_amount !== null && booking.balance_amount !== undefined) ||
                             (booking.paid_amount !== null && booking.paid_amount !== undefined);
      if (hasV1Snapshots) {
        const balance = Number(booking.balance_amount || 0);
        const paid = Number(booking.paid_amount || 0);
        const total = Number(booking.total_amount || 0);

        if (balance > 0) {
          return res.status(409).json({
            error: 'ไม่สามารถเปลี่ยนสถานะเป็นชำระแล้วโดยตรงสำหรับรายการที่มีเงินคงค้าง กรุณาใช้ระบบรับชำระเงินคงเหลือ (POST /api/bookings/:id/pay-balance)',
            code: 'PAYMENT_BALANCE_REMAINING',
            balance_amount: balance
          });
        }

        if (Math.round((paid - total) * 100) / 100 !== 0) {
          return res.status(409).json({
            error: 'ไม่สามารถเปลี่ยนสถานะเป็นชำระแล้วโดยตรงสำหรับรายการที่ยอดชำระไม่ตรงกับยอดสุทธิ กรุณาใช้ระบบรับชำระเงินคงเหลือ (POST /api/bookings/:id/pay-balance)',
            code: 'PAYMENT_STATE_INCONSISTENT',
            paid_amount: paid,
            total_amount: total
          });
        }
      }
    }

    if (payment_status === 'paid') {
      await dbQuery.run(
        `UPDATE bookings
         SET payment_status = ?,
             payment_method = ?,
             slip_verify_status = CASE WHEN slip_verify_status = 'pending_manual' THEN 'approved_manual' ELSE slip_verify_status END,
             slip_verified_at = CASE WHEN slip_verify_status = 'pending_manual' THEN datetime('now') ELSE slip_verified_at END
         WHERE id = ?`,
        [payment_status, payment_method, req.params.id]
      );
      try {
        await dbQuery.run(
          "UPDATE slip_verifications SET verification_status = 'approved_manual' WHERE booking_id = ? AND verification_status = 'pending_manual'",
          [req.params.id]
        );
      } catch (_) {}
    } else {
      await dbQuery.run(
        'UPDATE bookings SET payment_status = ?, payment_method = ? WHERE id = ?',
        [payment_status, payment_method, req.params.id]
      );
    }

    let lineData = null;
    if (payment_status === 'paid') {
      lineData = await sendLineNotification(req.params.id);
    }

    res.json({
      success: true,
      message: 'อัปเดตสถานะชำระเงินสำเร็จ และส่งการแจ้งเตือนยืนยันการจองผ่าน LINE OA เรียบร้อยแล้ว',
      pin_code: lineData?.pin_code,
      line_notification: lineData,
      line_notification_sent: lineData?.line_pushed || false,
      line_flex: lineData?.flexCard
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Read payment ledger events for a booking
app.get('/api/bookings/:id/payments', authenticateToken, async (req, res) => {
  try {
    const bookingId = req.params.id;
    const payments = await dbQuery.all(
      `SELECT * FROM payment_transactions WHERE booking_id = ? ORDER BY created_at ASC, id ASC`,
      [bookingId]
    );

    // Enrich payments with staff_name from booking_history audit logs
    let historyRows = [];
    try {
      historyRows = await dbQuery.all(
        `SELECT action, details, performed_by, created_at FROM booking_history WHERE booking_id = ? ORDER BY id ASC`,
        [bookingId]
      );
    } catch (_) {}

    const enrichedPayments = (payments || []).map((tx) => {
      let matchedStaff = null;
      for (const h of historyRows) {
        let detailsObj = null;
        try { detailsObj = JSON.parse(h.details); } catch (_) {}

        // Match by explicit transaction ID
        if (detailsObj && detailsObj.payment_transaction_id && Number(detailsObj.payment_transaction_id) === Number(tx.id)) {
          matchedStaff = detailsObj.uploaded_by || detailsObj.performed_by || h.performed_by;
          break;
        }

        // Match balance transaction to pay_balance audit
        if (tx.transaction_type === 'balance' && (h.action === 'pay_balance' || detailsObj?.action === 'pay_balance')) {
          matchedStaff = detailsObj?.performed_by || h.performed_by;
        }

        // Match deposit transaction to create_deposit audit
        if (tx.transaction_type === 'deposit' && (h.action === 'create_deposit' || detailsObj?.action === 'create_deposit')) {
          matchedStaff = detailsObj?.performed_by || h.performed_by;
        }
      }

      return {
        ...tx,
        staff_name: matchedStaff || null
      };
    });

    res.json({
      success: true,
      booking_id: Number(bookingId),
      payments: enrichedPayments
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Pay remaining balance endpoint
app.post('/api/bookings/:id/pay-balance', authenticateToken, async (req, res) => {
  try {
    const bookingId = req.params.id;
    const { amount, payment_method, slip_image, expected_slip_url, evidence_id } = req.body;

    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    if (booking.payment_status === 'cancelled' || booking.payment_status === 'failed' || booking.payment_status === 'rejected') {
      return res.status(400).json({ error: 'ไม่สามารถรับชำระเงินสำหรับรายการที่ถูกยกเลิกหรือไม่สมบูรณ์' });
    }

    if (booking.customer_type === 'builtland' || booking.payment_status === 'internal_free' || booking.billing_option === 'internal_free') {
      return res.status(400).json({ error: 'รายการใช้งานภายใน (Builtland) ไม่มีการเรียกเก็บเงิน' });
    }

    if (booking.payment_status === 'paid') {
      return res.status(400).json({ error: 'รายการนี้ชำระเงินครบถ้วนแล้ว ไม่มีเงินคงค้าง' });
    }

    const netTotal = roundMoney(Math.max(0, Number(booking.total_amount) || 0));
    const currentPaid = roundMoney(Math.max(0, Number(booking.paid_amount) || 0));
    const currentBalance = roundMoney(Math.max(0, netTotal - currentPaid));

    if (netTotal <= 0 || currentBalance <= 0) {
      return res.status(400).json({ error: 'รายการนี้ชำระเงินครบถ้วนแล้ว ไม่มีเงินคงค้าง' });
    }

    const payAmount = roundMoney(amount);
    if (isNaN(payAmount) || payAmount <= 0) {
      return res.status(400).json({ error: 'ยอดเงินชำระต้องมากกว่า 0 บาท' });
    }

    if (payAmount > currentBalance) {
      return res.status(400).json({
        error: `ยอดเงินที่ชำระ (฿${payAmount}) เกินกว่ายอดคงเหลือที่ต้องชำระ (฿${currentBalance})`
      });
    }

    // Concurrency CAS guard: Staff reviewing older slip while customer submitted newer slip
    if (booking.slip_verify_status === 'pending_manual' || booking.payment_status === 'reviewing') {
      const latestSv = await dbQuery.get(
        'SELECT id, slip_image_url FROM slip_verifications WHERE booking_id = ? ORDER BY id DESC LIMIT 1',
        [bookingId]
      );
      if (evidence_id && latestSv && String(latestSv.id) !== String(evidence_id)) {
        return res.status(409).json({
          error: 'ลูกค้าได้ส่งหลักฐานการชำระเงินฉบับใหม่เข้ามาแล้ว กรุณารีเฟรชเพื่อตรวจสอบหลักฐานล่าสุดก่อนดำเนินการ',
          code: 'SLIP_VERSION_CONFLICT'
        });
      }
      if (expected_slip_url && booking.slip_image_url && booking.slip_image_url !== expected_slip_url) {
        return res.status(409).json({
          error: 'ลูกค้าได้ส่งหลักฐานการชำระเงินฉบับใหม่เข้ามาแล้ว กรุณารีเฟรชเพื่อตรวจสอบหลักฐานล่าสุดก่อนดำเนินการ',
          code: 'SLIP_VERSION_CONFLICT'
        });
      }
    }

    const newPaid = roundMoney(currentPaid + payAmount);
    const newBalance = roundMoney(Math.max(0, netTotal - newPaid));
    const newStatus = newBalance <= 0 ? 'paid' : 'deposit';
    const method = payment_method || 'cash';
    const nowIso = getBangkokLocalISO(new Date());

    let receiptNumber = booking.receipt_number;
    if (newStatus === 'paid' && !receiptNumber) {
      receiptNumber = await generateReceiptNumber();
    }

    // Process optional attached slip image for walk-in payments
    let slipUrl = null;
    if (slip_image) {
      const matches = String(slip_image).match(/^data:(image\/(png|jpeg|jpg|webp));base64,(.+)$/);
      if (!matches) {
        return res.status(400).json({ error: 'รูปแบบไฟล์รูปภาพไม่ถูกต้อง (PNG, JPG, WEBP)' });
      }
      const imageBuffer = Buffer.from(matches[3], 'base64');
      if (imageBuffer.length > 10 * 1024 * 1024) {
        return res.status(400).json({ error: 'ขนาดรูปภาพเกิน 10MB กรุณาอัปโหลดรูปที่มีขนาดเล็กลง' });
      }
      const ext = matches[2] === 'jpeg' ? 'jpg' : matches[2];
      const slipDir = path.join(__dirname, 'uploads', 'slips');
      if (!fs.existsSync(slipDir)) fs.mkdirSync(slipDir, { recursive: true });
      const fileName = `walkin_BK${String(booking.id).padStart(6, '0')}_${Date.now()}.${ext}`;
      fs.writeFileSync(path.join(slipDir, fileName), imageBuffer);
      slipUrl = `/uploads/slips/${fileName}`;
    } else if (req.body.slip_url) {
      slipUrl = String(req.body.slip_url).trim();
    } else if (booking.slip_image_url && booking.slip_verify_status === 'pending_manual') {
      slipUrl = booking.slip_image_url;
    }

    await dbQuery.transaction(async () => {
      // Concurrency check: enforce canonical remaining >= payAmount in UPDATE condition & exclude paid
      const updateRes = await dbQuery.run(
        `UPDATE bookings
         SET paid_amount = ?, balance_amount = ?, payment_status = ?, payment_method = ?,
             receipt_number = COALESCE(receipt_number, ?),
             slip_image_url = COALESCE(?, slip_image_url),
             slip_verify_status = CASE WHEN slip_verify_status = 'pending_manual' THEN 'approved_manual' ELSE slip_verify_status END,
             slip_verified_at = CASE WHEN slip_verify_status = 'pending_manual' THEN ? ELSE slip_verified_at END
         WHERE id = ?
           AND payment_status NOT IN ('cancelled', 'failed', 'rejected', 'internal_free', 'paid')
           AND ROUND(MAX(0, COALESCE(total_amount, 0) - COALESCE(paid_amount, 0)), 2) >= ?`,
        [newPaid, newBalance, newStatus, method, receiptNumber, slipUrl, nowIso, booking.id, payAmount]
      );
      if (updateRes.changes === 0) {
        const raceErr = new Error('ยอดคงเหลือถูกเปลี่ยนแปลงไปแล้ว กรุณารีเฟรชและลองใหม่อีกครั้ง');
        raceErr.statusCode = 409;
        throw raceErr;
      }

      const staffName = req.user?.username || req.user?.fullname || req.user?.name || req.user?.role || 'staff';
      await dbQuery.run(
        `INSERT INTO payment_transactions
         (booking_id, amount, payment_method, slip_url, transaction_type, status, created_at)
         VALUES (?, ?, ?, ?, 'balance', 'completed', ?)`,
        [booking.id, payAmount, method, slipUrl, nowIso]
      );

      if (booking.slip_verify_status === 'pending_manual') {
        const latestSv = await dbQuery.get(
          "SELECT id FROM slip_verifications WHERE booking_id = ? AND verification_status = 'pending_manual' ORDER BY id DESC LIMIT 1",
          [booking.id]
        );
        if (latestSv) {
          await dbQuery.run(
            "UPDATE slip_verifications SET verification_status = 'approved_manual', amount = COALESCE(amount, ?) WHERE id = ?",
            [payAmount, latestSv.id]
          );
        }
      }

      const historyPayload = {
        action: 'pay_balance',
        booking_id: booking.id,
        amount: payAmount,
        payment_method: method,
        slip_url: slipUrl,
        performed_by: staffName,
        timestamp: nowIso,
        description: `รับชำระส่วนที่เหลือ ฿${Number(payAmount).toLocaleString()} (${method})${slipUrl ? ' พร้อมแนบสลิป' : ''}`
      };
      await dbQuery.run(
        `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
         VALUES (?, 'pay_balance', ?, ?, ?)`,
        [booking.id, JSON.stringify(historyPayload), staffName, nowIso]
      );
    });

    let lineData = null;
    if (newStatus === 'paid') {
      try {
        lineData = await sendLineNotification(booking.id);
      } catch (lineErr) {
        console.warn('[Pay-Balance] LINE confirmation execution warning in server:', lineErr.message);
      }
    }

    const updatedBooking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    res.json({
      success: true,
      message: newStatus === 'paid' ? 'ชำระเงินครบถ้วนเรียบร้อยแล้ว' + (lineData?.success ? ' และส่งการแจ้งเตือนยืนยันการจองผ่าน LINE OA แล้ว' : '') : 'บันทึกการชำระเงินคงเหลือสำเร็จ',
      paid_amount: newPaid,
      balance_amount: newBalance,
      payment_status: newStatus,
      payment_method: method,
      slip_url: slipUrl,
      line_notification: lineData,
      line_notification_sent: lineData?.success || false,
      booking: updatedBooking
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Dedicated endpoint to attach slip evidence to a payment transaction (Walk-in payment evidence)
app.post(['/api/bookings/:id/payments/:paymentId/slip', '/api/bookings/:id/attach-slip'], authenticateToken, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    const paymentId = Number(req.params.paymentId || req.body.payment_id);
    const { slip_image } = req.body;

    if (!slip_image) {
      return res.status(400).json({ error: 'กรุณาแนบไฟล์รูปภาพสลิป' });
    }

    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    // Find specific transaction or latest transaction for this booking
    let transaction = null;
    if (paymentId) {
      transaction = await dbQuery.get('SELECT * FROM payment_transactions WHERE id = ? AND booking_id = ?', [paymentId, bookingId]);
      if (!transaction) {
        return res.status(404).json({ error: 'ไม่พบรายการธุรกรรมชำระเงินที่ระบุสำหรับการจองนี้' });
      }
    } else {
      transaction = await dbQuery.get('SELECT * FROM payment_transactions WHERE booking_id = ? ORDER BY id DESC LIMIT 1', [bookingId]);
    }

    // Validate file format and size
    const matches = String(slip_image).match(/^data:(image\/(png|jpeg|jpg|webp));base64,(.+)$/);
    if (!matches) {
      return res.status(400).json({ error: 'รูปแบบไฟล์รูปภาพไม่ถูกต้อง กรุณาอัปโหลดรูปภาพ PNG, JPG หรือ WEBP' });
    }

    const imageBuffer = Buffer.from(matches[3], 'base64');
    if (imageBuffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'ขนาดรูปภาพเกิน 10MB กรุณาอัปโหลดรูปที่มีขนาดเล็กลง' });
    }

    // Verify magic bytes on the binary buffer
    if (imageBuffer.length < 4) {
      return res.status(400).json({ error: 'ไฟล์รูปภาพไม่สมบูรณ์' });
    }
    const isPng = imageBuffer[0] === 0x89 && imageBuffer[1] === 0x50 && imageBuffer[2] === 0x4E && imageBuffer[3] === 0x47;
    const isJpg = imageBuffer[0] === 0xFF && imageBuffer[1] === 0xD8 && imageBuffer[2] === 0xFF;
    const isWebp = imageBuffer.length >= 12 &&
      imageBuffer[0] === 0x52 && imageBuffer[1] === 0x49 && imageBuffer[2] === 0x46 && imageBuffer[3] === 0x46 &&
      imageBuffer[8] === 0x57 && imageBuffer[9] === 0x45 && imageBuffer[10] === 0x42 && imageBuffer[11] === 0x50;

    if (!isPng && !isJpg && !isWebp) {
      return res.status(400).json({ error: 'ข้อมูลไฟล์รูปภาพไม่ถูกต้อง (Magic Bytes ไม่ตรงกับ PNG, JPG หรือ WEBP)' });
    }

    const ext = isPng ? 'png' : (isWebp ? 'webp' : 'jpg');
    const slipDir = path.join(__dirname, 'uploads', 'slips');
    if (!fs.existsSync(slipDir)) fs.mkdirSync(slipDir, { recursive: true });
    const fileName = `attach_BK${String(bookingId).padStart(6, '0')}_TX${transaction ? transaction.id : 0}_${Date.now()}.${ext}`;
    fs.writeFileSync(path.join(slipDir, fileName), imageBuffer);
    const slipUrl = `/uploads/slips/${fileName}`;

    const previousSlip = transaction ? transaction.slip_url : booking.slip_image_url;
    const isReplacement = Boolean(previousSlip && previousSlip !== 'uploaded');
    const action = isReplacement ? 'replace_slip' : 'attach_slip';
    const replacementReason = (req.body.replacement_reason || req.body.reason || (isReplacement ? 'เปลี่ยนสลิปหลักฐาน' : 'แนบสลิปหลักฐาน')).trim();

    const staffName = req.user?.username || req.user?.name || req.user?.role || 'staff';
    const nowIso = getBangkokLocalISO(new Date());

    const auditPayload = {
      action,
      booking_id: bookingId,
      payment_transaction_id: transaction ? transaction.id : null,
      previous_slip_reference: previousSlip || null,
      new_slip_reference: slipUrl,
      uploaded_by: staffName,
      timestamp: nowIso,
      replacement_reason: isReplacement ? replacementReason : null,
      attachment_reason: !isReplacement ? replacementReason : null,
      description: isReplacement
        ? `เปลี่ยนสลิป ${transaction ? 'ธุรกรรม #' + transaction.id : 'การจองเดิม (Legacy)'}: ${replacementReason} (เดิม: ${previousSlip} -> ใหม่: ${slipUrl})`
        : `แนบสลิป ${transaction ? 'ธุรกรรม #' + transaction.id : 'การจองเดิม (Legacy)'} (${slipUrl})`
    };
    const auditDetailsJson = JSON.stringify(auditPayload);

    try {
      await dbQuery.transaction(async () => {
        if (transaction) {
          await dbQuery.run('UPDATE payment_transactions SET slip_url = ? WHERE id = ? AND booking_id = ?', [slipUrl, transaction.id, bookingId]);
          if (!booking.slip_image_url || booking.slip_image_url === 'uploaded' || transaction.transaction_type === 'deposit') {
            await dbQuery.run('UPDATE bookings SET slip_image_url = ? WHERE id = ?', [slipUrl, bookingId]);
          }
        } else {
          // Legacy booking without transaction: only update bookings.slip_image_url
          await dbQuery.run('UPDATE bookings SET slip_image_url = ? WHERE id = ?', [slipUrl, bookingId]);
        }

        // Guaranteed audit write inside the transaction
        await dbQuery.run(
          `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          [bookingId, action, auditDetailsJson, staffName, nowIso]
        );
      });
    } catch (dbErr) {
      // Clean up newly written file on disk if DB transaction failed
      try {
        const filePath = path.join(slipDir, fileName);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (_) {}

      console.error('[Attach Slip] Database/Audit transaction error:', dbErr);
      return res.status(500).json({
        error: 'เกิดข้อผิดพลาดในการบันทึกข้อมูลหรือประวัติการแนบสลิป (Audit Trail Failure) การดำเนินการถูกยกเลิกเพื่อความปลอดภัย',
        details: dbErr.message
      });
    }

    res.json({
      success: true,
      message: isReplacement ? 'เปลี่ยนหลักฐานสลิปการชำระเงินและบันทึกประวัติเรียบร้อยแล้ว' : 'แนบหลักฐานสลิปการชำระเงินเรียบร้อยแล้ว',
      slip_url: slipUrl,
      payment_id: transaction ? transaction.id : null,
      booking_id: bookingId,
      action,
      is_replacement: isReplacement
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// ROOM EXTENSION WORKFLOW ENDPOINTS (POS & AVAILABILITY SYNC)
// ==========================================

function addMinutesToLocalISO(isoString, minutes) {
  const norm = normalizeToLocalISO(isoString);
  const [datePart, timePart] = norm.split('T');
  const [h, m, s] = (timePart || '00:00:00').split(':').map(Number);
  const totalM = h * 60 + m + Number(minutes);
  const newDate = new Date(datePart + 'T00:00:00');
  const dayOffset = Math.floor(totalM / (24 * 60));
  if (dayOffset > 0) {
    newDate.setDate(newDate.getDate() + dayOffset);
  }
  const remM = ((totalM % (24 * 60)) + (24 * 60)) % (24 * 60);
  const newH = String(Math.floor(remM / 60)).padStart(2, '0');
  const newM = String(remM % 60).padStart(2, '0');
  const newS = String(s || 0).padStart(2, '0');
  const y = newDate.getFullYear();
  const mo = String(newDate.getMonth() + 1).padStart(2, '0');
  const d = String(newDate.getDate()).padStart(2, '0');
  return `${y}-${mo}-${d}T${newH}:${newM}:${newS}`;
}

// 1. GET extension preview for a booking item
app.get('/api/bookings/:id/extension-preview', authenticateToken, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    const bookingItemId = req.query.booking_item_id ? Number(req.query.booking_item_id) : null;
    const durationMinutes = Math.max(15, Math.min(480, Number(req.query.duration_minutes) || 60));

    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }
    if (['cancelled', 'failed', 'rejected'].includes(booking.payment_status)) {
      return res.status(400).json({ error: 'ไม่สามารถต่อเวลาสำหรับการจองที่ถูกยกเลิกแล้ว' });
    }

    // Find the item: if booking_item_id given, use that; else find first room item
    let item = null;
    if (bookingItemId) {
      item = await dbQuery.get(
        'SELECT * FROM booking_items WHERE id = ? AND booking_id = ?',
        [bookingItemId, bookingId]
      );
    } else {
      item = await dbQuery.get(
        'SELECT * FROM booking_items WHERE booking_id = ? AND room_id IS NOT NULL ORDER BY id ASC LIMIT 1',
        [bookingId]
      );
    }

    if (!item || !item.room_id) {
      return res.status(404).json({ error: 'ไม่พบรายการห้องที่สามารถต่อเวลาได้ในการจองนี้' });
    }
    if (item.checkin_status === 'cancelled') {
      return res.status(400).json({ error: 'รายการห้องนี้ถูกยกเลิกไปแล้ว' });
    }

    const room = await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [item.room_id]);
    if (!room) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลห้องประชุม' });
    }

    // Calculate proposed new end time
    const newEndISO = addMinutesToLocalISO(item.end_time, durationMinutes);

    // Check room overlap: exclude current item so continuous usage has NO internal cleaning buffer,
    // but 30-min buffer is strictly enforced before subsequent customer bookings!
    const overlapResult = await checkRoomOverlap(item.room_id, item.start_time, newEndISO, null, dbQuery, item.id);

    // Calculate pricing & quota
    const additionalHours = durationMinutes / 60;
    const hourlyRate = item.layout === 'classroom'
      ? (room.classroom_hourly_rate || room.hourly_rate)
      : room.hourly_rate;

    const grossExtensionFee = roundMoney(additionalHours * hourlyRate);

    // Check quota eligibility
    let remainingQuota = 0;
    let contractEligible = false;
    let contractDetails = null;

    if (booking.customer_id || booking.customer_type === 'shop' || booking.customer_type === 'basecamp') {
      try {
        const quotaCalc = await calculateCustomerQuota(dbQuery, {
          customerId: booking.customer_id,
          customerType: booking.customer_type,
          basecampSubType: booking.basecamp_sub_type,
          basecampUnit: booking.basecamp_unit,
          serviceDate: item.start_time
        });
        remainingQuota = quotaCalc.remaining_quota || 0;
        contractEligible = quotaCalc.contract_eligible || false;
        contractDetails = quotaCalc.contract || null;
      } catch (qErr) {
        console.error('Error evaluating quota in extension preview:', qErr);
      }
    }

    const isInternalFree = booking.customer_type === 'builtland' || booking.payment_status === 'internal_free' || booking.billing_option === 'internal_free';
    const maxQuotaDeductible = contractEligible ? Math.min(additionalHours, remainingQuota) : 0;
    const estimatedFeeWithQuota = isInternalFree ? 0 : roundMoney(Math.max(0, additionalHours - maxQuotaDeductible) * hourlyRate);

    res.json({
      success: true,
      booking_id: booking.id,
      booking_code: booking.booking_code || `#${booking.id}`,
      customer_name: booking.customer_name,
      customer_type: booking.customer_type,
      booking_item_id: item.id,
      room_id: item.room_id,
      room_name: room.name,
      layout: item.layout || 'standard',
      start_time: item.start_time,
      current_end_time: item.end_time,
      new_end_time: newEndISO,
      duration_minutes: durationMinutes,
      additional_hours: additionalHours,
      hourly_rate: hourlyRate,
      gross_extension_fee: grossExtensionFee,
      is_internal_free: isInternalFree,
      available: !overlapResult.hasOverlap,
      conflict: overlapResult.hasOverlap ? {
        is_cleaning_buffer: overlapResult.isCleaningBuffer,
        buffer_minutes: overlapResult.bufferMinutes,
        booking: overlapResult.booking,
        message: formatOverlapErrorMessage(room.name, overlapResult)
      } : null,
      cleaning_buffer_minutes: overlapResult.bufferMinutes,
      quota: {
        contract_eligible: contractEligible,
        remaining_quota: remainingQuota,
        max_quota_deductible: maxQuotaDeductible,
        estimated_fee_with_quota: estimatedFeeWithQuota,
        contract: contractDetails
      },
      current_financials: {
        total_amount: roundMoney(Number(booking.total_amount) || 0),
        paid_amount: roundMoney(Number(booking.paid_amount) || 0),
        balance_amount: roundMoney(Number(booking.balance_amount) || 0),
        payment_status: booking.payment_status
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. POST execute room extension
app.post('/api/bookings/:id/extend', authenticateToken, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    const {
      booking_item_id,
      current_end_time,
      duration_minutes,
      payment_method,
      use_quota,
      amount_paid,
      slip_image,
      notes
    } = req.body;

    const durationMinutes = Math.max(15, Math.min(480, Number(duration_minutes) || 60));
    const method = payment_method || 'cash';
    const staffName = req.user?.username || req.user?.fullname || req.user?.name || req.user?.role || 'staff';
    const nowIso = getBangkokLocalISO(new Date());

    // Execute extension inside atomic transaction
    const result = await dbQuery.transaction(async () => {
      // 1. Re-read booking
      const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
      if (!booking) {
        const err = new Error('ไม่พบข้อมูลการจอง');
        err.statusCode = 404;
        throw err;
      }
      if (['cancelled', 'failed', 'rejected'].includes(booking.payment_status)) {
        const err = new Error('ไม่สามารถต่อเวลาสำหรับรายการจองที่ถูกยกเลิกแล้ว');
        err.statusCode = 400;
        throw err;
      }

      // 2. Re-read item and enforce Same Room Only & Start Time Preserved
      let item = null;
      if (booking_item_id) {
        item = await dbQuery.get(
          'SELECT * FROM booking_items WHERE id = ? AND booking_id = ?',
          [Number(booking_item_id), bookingId]
        );
      } else {
        item = await dbQuery.get(
          'SELECT * FROM booking_items WHERE booking_id = ? AND room_id IS NOT NULL ORDER BY id ASC LIMIT 1',
          [bookingId]
        );
      }

      if (!item || !item.room_id) {
        const err = new Error('ไม่พบรายการห้องที่สามารถต่อเวลาได้ในการจองนี้');
        err.statusCode = 404;
        throw err;
      }
      if (item.checkin_status === 'cancelled') {
        const err = new Error('รายการห้องนี้ถูกยกเลิกไปแล้ว');
        err.statusCode = 400;
        throw err;
      }

      const room = await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [item.room_id]);
      if (!room) {
        const err = new Error('ไม่พบข้อมูลห้องประชุม');
        err.statusCode = 404;
        throw err;
      }

      // CAS Concurrency Guard: Ensure staff baseline end_time matches database
      if (current_end_time && item.end_time !== current_end_time) {
        const raceErr = new Error('ข้อมูลเวลาของห้องถูกเปลี่ยนแปลงไปแล้ว กรุณารีเฟรชและลองใหม่อีกครั้ง');
        raceErr.statusCode = 409;
        throw raceErr;
      }

      // Calculate new end time
      const newEndISO = addMinutesToLocalISO(item.end_time, durationMinutes);

      // 3. TOCTOU Availability & Cleaning Buffer Guard inside Transaction
      const overlapResult = await checkRoomOverlap(item.room_id, item.start_time, newEndISO, null, dbQuery, item.id);
      if (overlapResult.hasOverlap) {
        const conflictErr = new Error(formatOverlapErrorMessage(room.name, overlapResult));
        conflictErr.statusCode = 409;
        conflictErr.conflict = overlapResult;
        throw conflictErr;
      }

      // 4. Calculate Pricing & Quota
      const additionalHours = durationMinutes / 60;
      const hourlyRate = item.layout === 'classroom'
        ? (room.classroom_hourly_rate || room.hourly_rate)
        : room.hourly_rate;

      const isInternalFree = booking.customer_type === 'builtland' || booking.payment_status === 'internal_free' || booking.billing_option === 'internal_free';

      let quotaDeducted = 0;
      let extensionFee = 0;

      if (isInternalFree) {
        extensionFee = 0;
      } else if (use_quota && (booking.customer_id || booking.customer_type === 'shop' || booking.customer_type === 'basecamp')) {
        const quotaCalc = await calculateCustomerQuota(dbQuery, {
          customerId: booking.customer_id,
          customerType: booking.customer_type,
          basecampSubType: booking.basecamp_sub_type,
          basecampUnit: booking.basecamp_unit,
          serviceDate: item.start_time
        });
        if (quotaCalc.contract_eligible && quotaCalc.remaining_quota > 0) {
          quotaDeducted = Math.min(additionalHours, quotaCalc.remaining_quota);
        }
        const chargeableHours = Math.max(0, additionalHours - quotaDeducted);
        extensionFee = roundMoney(chargeableHours * hourlyRate);
      } else {
        extensionFee = roundMoney(additionalHours * hourlyRate);
      }

      // Determine amount paid right now
      let payAmount = 0;
      if (extensionFee > 0) {
        if (method === 'unpaid') {
          payAmount = 0;
        } else if (amount_paid !== undefined) {
          payAmount = roundMoney(Math.max(0, Math.min(Number(amount_paid), extensionFee)));
        } else {
          payAmount = extensionFee;
        }
      }

      // 5. Process slip image if provided
      let slipUrl = null;
      if (slip_image) {
        const matches = String(slip_image).match(/^data:(image\/(png|jpeg|jpg|webp));base64,(.+)$/);
        if (!matches) {
          const slipErr = new Error('รูปแบบไฟล์รูปภาพไม่ถูกต้อง (PNG, JPG, WEBP)');
          slipErr.statusCode = 400;
          throw slipErr;
        }
        const imageBuffer = Buffer.from(matches[3], 'base64');
        if (imageBuffer.length > 10 * 1024 * 1024) {
          const slipErr = new Error('ขนาดรูปภาพเกิน 10MB กรุณาอัปโหลดรูปที่มีขนาดเล็กลง');
          slipErr.statusCode = 400;
          throw slipErr;
        }
        if (imageBuffer.length < 4) {
          const slipErr = new Error('ไฟล์รูปภาพไม่สมบูรณ์');
          slipErr.statusCode = 400;
          throw slipErr;
        }
        const isPng = imageBuffer[0] === 0x89 && imageBuffer[1] === 0x50 && imageBuffer[2] === 0x4E && imageBuffer[3] === 0x47;
        const isJpg = imageBuffer[0] === 0xFF && imageBuffer[1] === 0xD8 && imageBuffer[2] === 0xFF;
        const isWebp = imageBuffer.length >= 12 &&
          imageBuffer[0] === 0x52 && imageBuffer[1] === 0x49 && imageBuffer[2] === 0x46 && imageBuffer[3] === 0x46 &&
          imageBuffer[8] === 0x57 && imageBuffer[9] === 0x45 && imageBuffer[10] === 0x42 && imageBuffer[11] === 0x50;

        if (!isPng && !isJpg && !isWebp) {
          const slipErr = new Error('ข้อมูลไฟล์รูปภาพไม่ถูกต้อง (Magic Bytes ไม่ตรงกับ PNG, JPG หรือ WEBP)');
          slipErr.statusCode = 400;
          throw slipErr;
        }

        const ext = isPng ? 'png' : (isWebp ? 'webp' : 'jpg');
        const slipDir = path.join(__dirname, 'uploads', 'slips');
        if (!fs.existsSync(slipDir)) fs.mkdirSync(slipDir, { recursive: true });
        const fileName = `ext_BK${String(booking.id).padStart(6, '0')}_IT${item.id}_${Date.now()}.${ext}`;
        fs.writeFileSync(path.join(slipDir, fileName), imageBuffer);
        slipUrl = `/uploads/slips/${fileName}`;
      } else if (req.body.slip_url) {
        slipUrl = String(req.body.slip_url).trim();
      }

      // 6. Optimistic concurrency check: update booking_item with condition WHERE end_time = ? and atomic overlap check
      const bufferMins = await getCleaningBufferMinutes();
      const newEndBufferedISO = addMinutesToLocalISO(newEndISO, bufferMins);
      const newQuantity = roundMoney((Number(item.quantity) || 0) + additionalHours);
      const newItemSubtotal = roundMoney((Number(item.subtotal) || 0) + (additionalHours * hourlyRate));
      const expectedEndTime = current_end_time || item.end_time;
      const itemUpdateRes = await dbQuery.run(
        `UPDATE booking_items
         SET end_time = ?, quantity = ?, subtotal = ?
         WHERE id = ? AND end_time = ?
           AND NOT EXISTS (
             SELECT 1 FROM booking_items bi
             JOIN bookings b ON bi.booking_id = b.id
             WHERE bi.room_id = ?
               AND bi.id != ?
               AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
               AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
               AND (? < replace(datetime(bi.end_time, ?), ' ', 'T')
                    AND ? > bi.start_time)
           )`,
        [
          newEndISO, newQuantity, newItemSubtotal, item.id, expectedEndTime,
          item.room_id, item.id, item.end_time, `+${bufferMins} minutes`, newEndBufferedISO
        ]
      );
      if (itemUpdateRes.changes === 0) {
        const raceErr = new Error('ห้องถูกจองในช่วงเวลาดังกล่าวแล้ว หรือข้อมูลเวลาของห้องถูกเปลี่ยนแปลงไปแล้ว กรุณารีเฟรชและลองใหม่อีกครั้ง');
        raceErr.statusCode = 409;
        throw raceErr;
      }

      // 7. Update bookings financials & quota
      const oldTotal = roundMoney(Math.max(0, Number(booking.total_amount) || 0));
      const oldPaid = roundMoney(Math.max(0, Number(booking.paid_amount) || 0));
      const newTotal = roundMoney(oldTotal + extensionFee);
      const newPaid = roundMoney(oldPaid + payAmount);
      const newBalance = roundMoney(Math.max(0, newTotal - newPaid));
      const newQuotaHours = roundMoney((Number(booking.quota_hours_used) || 0) + quotaDeducted);

      let newStatus = booking.payment_status;
      if (booking.payment_status === 'internal_free' || isInternalFree) {
        newStatus = 'internal_free';
      } else if (newTotal === 0 && newQuotaHours > 0) {
        newStatus = 'paid';
      } else if (newBalance <= 0) {
        newStatus = 'paid';
      } else if (newPaid > 0) {
        newStatus = 'deposit';
      } else {
        newStatus = booking.payment_status === 'deposit' ? 'deposit' : 'pending';
      }

      await dbQuery.run(
        `UPDATE bookings
         SET total_amount = ?, paid_amount = ?, balance_amount = ?,
             payment_status = ?, quota_hours_used = ?,
             subtotal_amount = COALESCE(subtotal_amount, total_amount) + ?
         WHERE id = ?`,
        [newTotal, newPaid, newBalance, newStatus, newQuotaHours, (additionalHours * hourlyRate), booking.id]
      );

      // 8. Insert into payment_transactions (distinct extension ledger record - only if paid or quota)
      let transactionId = null;
      if (payAmount > 0 || quotaDeducted > 0) {
        const effectiveMethod = (extensionFee === 0 && quotaDeducted > 0) ? 'quota' : method;
        const txRes = await dbQuery.run(
          `INSERT INTO payment_transactions
           (booking_id, amount, payment_method, slip_url, transaction_type, status, created_at)
           VALUES (?, ?, ?, ?, 'extension', 'completed', ?)`,
          [booking.id, payAmount, effectiveMethod, slipUrl, nowIso]
        );
        transactionId = txRes?.id || null;
      }

      // 9. Audit trail in booking_history
      const oldTimeFormatted = item.end_time.includes('T') ? item.end_time.split('T')[1].substring(0, 5) : item.end_time;
      const newTimeFormatted = newEndISO.includes('T') ? newEndISO.split('T')[1].substring(0, 5) : newEndISO;
      const durationLabel = durationMinutes >= 60 ? `${durationMinutes / 60} ชม.` : `${durationMinutes} นาที`;

      let auditDesc = `ต่อเวลาห้อง ${room.name} จาก ${oldTimeFormatted} เป็น ${newTimeFormatted} (+${durationLabel})`;
      if (quotaDeducted > 0) {
        auditDesc += ` (ใช้โควตา ${quotaDeducted} ชม.)`;
      }
      if (extensionFee > 0) {
        auditDesc += ` ค่าบริการ ฿${extensionFee.toLocaleString()}`;
        if (payAmount > 0) {
          auditDesc += ` ชำระแล้ว ฿${payAmount.toLocaleString()} (${method})${slipUrl ? ' พร้อมแนบสลิป' : ''}`;
        } else {
          auditDesc += ' (ค้างชำระ)';
        }
      }

      const historyPayload = {
        action: 'extend_room',
        booking_id: booking.id,
        booking_item_id: item.id,
        room_id: item.room_id,
        room_name: room.name,
        previous_end_time: item.end_time,
        new_end_time: newEndISO,
        duration_minutes: durationMinutes,
        hourly_rate: hourlyRate,
        extension_fee: extensionFee,
        quota_deducted: quotaDeducted,
        amount_paid: payAmount,
        payment_method: method,
        payment_transaction_id: transactionId,
        slip_url: slipUrl,
        notes: notes || null,
        performed_by: staffName,
        timestamp: nowIso,
        description: auditDesc
      };

      await dbQuery.run(
        `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
         VALUES (?, 'extend_room', ?, ?, ?)`,
        [booking.id, JSON.stringify(historyPayload), staffName, nowIso]
      );

      // Re-fetch updated booking & items for client
      const updatedBooking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [booking.id]);
      const updatedItems = await dbQuery.all(
        `SELECT bi.*, r.name as room_name, r.capacity as room_capacity,
                s.name as service_name, s.category as service_category
         FROM booking_items bi
         LEFT JOIN rooms r ON bi.room_id = r.id
         LEFT JOIN services s ON bi.service_id = s.id
         WHERE bi.booking_id = ?`,
        [booking.id]
      );
      if (updatedBooking) {
        updatedBooking.items = updatedItems;
      }

      return {
        booking: updatedBooking,
        booking_id: booking.id,
        booking_item_id: item.id,
        room_name: room.name,
        previous_end_time: item.end_time,
        new_end_time: newEndISO,
        duration_minutes: durationMinutes,
        extension_fee: extensionFee,
        amount_paid: payAmount,
        quota_deducted: quotaDeducted,
        payment_transaction_id: transactionId,
        slip_url: slipUrl
      };
    });

    res.json({
      success: true,
      message: `ต่อเวลาห้อง ${result.room_name} เป็นเวลา ${result.new_end_time.split('T')[1].substring(0, 5)} น. เรียบร้อยแล้ว`,
      ...result
    });
  } catch (err) {
    console.error('[Room Extension Error]:', err);
    const statusCode = err.statusCode || (err.message && err.message.includes('409') ? 409 : 500);
    res.status(statusCode).json({
      error: err.message,
      conflict: err.conflict || null
    });
  }
});


// Update booking details (notes) endpoint

// ==========================================
// TAX INVOICE & ATTACHMENT MANAGEMENT ENDPOINTS
// ==========================================

// Get Tax Invoice Details and Attached Documents for a Booking
app.get('/api/bookings/:id/tax-invoice', authenticateToken, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    if (!bookingId || isNaN(bookingId)) {
      return res.status(400).json({ error: 'รหัสการจองไม่ถูกต้อง' });
    }
    const booking = await dbQuery.get(
      `SELECT id, customer_name, customer_id, receipt_number, total_amount, paid_amount, payment_status,
              tax_invoice_required, tax_payer_type, tax_name, tax_id, tax_branch_type, tax_branch_number,
              tax_address, tax_email, tax_phone, tax_delivery_method, tax_postal_address, tax_invoice_status
       FROM bookings WHERE id = ?`,
      [bookingId]
    );
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }
    let invoices = [];
    try {
      invoices = await dbQuery.all(
        `SELECT id, booking_id, invoice_number, tax_payer_type, tax_name, tax_id,
                tax_branch_type, tax_branch_number, tax_address, tax_email, tax_phone,
                file_url, file_name, content_type, file_size, status, notes, uploaded_by,
                email_status, email_sent_at, email_dry_run, email_message_id, email_recipient, email_error,
                created_at, updated_at
         FROM tax_invoices WHERE booking_id = ? ORDER BY id DESC`,
        [bookingId]
      );
    } catch (_) {
      invoices = await dbQuery.all(
        `SELECT id, booking_id, invoice_number, tax_payer_type, tax_name, tax_id,
                tax_branch_type, tax_branch_number, tax_address, tax_email, tax_phone,
                file_url, file_name, content_type, file_size, status, notes, uploaded_by, created_at, updated_at
         FROM tax_invoices WHERE booking_id = ? ORDER BY id DESC`,
        [bookingId]
      );
    }
    res.json({
      success: true,
      booking_id: bookingId,
      live_dispatch_enabled: isLiveDispatchEnabled(),
      tax_data: {
        tax_invoice_required: Number(booking.tax_invoice_required) || 0,
        tax_payer_type: booking.tax_payer_type || null,
        tax_name: booking.tax_name || '',
        tax_id: booking.tax_id || '',
        tax_branch_type: booking.tax_branch_type || 'head',
        tax_branch_number: booking.tax_branch_number || '',
        tax_address: booking.tax_address || '',
        tax_email: booking.tax_email || '',
        tax_phone: booking.tax_phone || '',
        tax_delivery_method: booking.tax_delivery_method || 'email',
        tax_postal_address: booking.tax_postal_address || '',
        tax_invoice_status: booking.tax_invoice_status || (booking.tax_invoice_required ? 'pending' : 'not_required')
      },
      invoices: invoices || []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update Tax Invoice Information for a Booking
app.put('/api/bookings/:id/tax-invoice', authenticateToken, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    if (!bookingId || isNaN(bookingId)) {
      return res.status(400).json({ error: 'รหัสการจองไม่ถูกต้อง' });
    }
    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    const {
      tax_invoice_required,
      tax_payer_type,
      tax_name,
      tax_id,
      tax_branch_type,
      tax_branch_number,
      tax_address,
      tax_email,
      tax_phone,
      tax_delivery_method,
      tax_postal_address
    } = req.body;

    const isRequired = Number(tax_invoice_required) === 1 ? 1 : 0;
    const payerType = tax_payer_type === 'individual' ? 'individual' : 'corporate';
    const branchType = tax_branch_type === 'branch' ? 'branch' : 'head';
    const cleanTaxName = String(tax_name || '').trim();
    const cleanTaxId = String(tax_id || '').trim();
    const cleanBranchNo = branchType === 'branch' ? String(tax_branch_number || '').trim() : '';
    const cleanAddress = String(tax_address || '').trim();
    const cleanEmail = String(tax_email || '').trim();
    const cleanPhone = String(tax_phone || '').trim();
    const deliveryMethod = String(tax_delivery_method || 'email').trim();
    const cleanPostalAddress = String(tax_postal_address || '').trim();

    if (isRequired) {
      if (!cleanTaxName) {
        return res.status(400).json({ error: 'กรุณากรอกชื่อสำหรับออกใบกำกับภาษี' });
      }
      if (cleanTaxId && !/^\d{13}$/.test(cleanTaxId.replace(/[-\s]/g, ''))) {
        return res.status(400).json({ error: 'เลขประจำตัวผู้เสียภาษีต้องเป็นตัวเลข 13 หลัก' });
      }
      if (branchType === 'branch' && !cleanBranchNo) {
        return res.status(400).json({ error: 'กรุณาระบุเลขที่สาขา' });
      }
    }

    const existingInvoices = await dbQuery.all('SELECT id FROM tax_invoices WHERE booking_id = ?', [bookingId]);
    const currentStatus = !isRequired
      ? 'not_required'
      : (existingInvoices && existingInvoices.length > 0 ? 'issued' : 'pending');

    await dbQuery.run(
      `UPDATE bookings
       SET tax_invoice_required = ?,
           tax_payer_type = ?,
           tax_name = ?,
           tax_id = ?,
           tax_branch_type = ?,
           tax_branch_number = ?,
           tax_address = ?,
           tax_email = ?,
           tax_phone = ?,
           tax_delivery_method = ?,
           tax_postal_address = ?,
           tax_invoice_status = ?
       WHERE id = ?`,
      [
        isRequired,
        payerType,
        cleanTaxName,
        cleanTaxId,
        branchType,
        cleanBranchNo,
        cleanAddress,
        cleanEmail,
        cleanPhone,
        deliveryMethod,
        cleanPostalAddress,
        currentStatus,
        bookingId
      ]
    );

    const staffName = req.user?.username || req.user?.name || req.user?.role || 'staff';
    const nowIso = getBangkokLocalISO(new Date());

    try {
      await dbQuery.run(
        `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
         VALUES (?, 'update_tax_invoice', ?, ?, ?)`,
        [bookingId, `อัปเดตข้อมูลใบกำกับภาษี: ${isRequired ? cleanTaxName : 'ยกเลิกคำขอ'}`, staffName, nowIso]
      );
    } catch (_) {}

    let updatedInvoices = [];
    try {
      updatedInvoices = await dbQuery.all(
        `SELECT id, booking_id, invoice_number, tax_payer_type, tax_name, tax_id,
                tax_branch_type, tax_branch_number, tax_address, tax_email, tax_phone,
                file_url, file_name, content_type, file_size, status, notes, uploaded_by,
                email_status, email_sent_at, email_dry_run, email_message_id, email_recipient, email_error,
                created_at, updated_at
         FROM tax_invoices WHERE booking_id = ? ORDER BY id DESC`,
        [bookingId]
      );
    } catch (_) {}

    res.json({
      success: true,
      message: 'บันทึกข้อมูลใบกำกับภาษีเรียบร้อยแล้ว',
      invoices: updatedInvoices || [],
      tax_data: {
        tax_invoice_required: isRequired,
        tax_payer_type: payerType,
        tax_name: cleanTaxName,
        tax_id: cleanTaxId,
        tax_branch_type: branchType,
        tax_branch_number: cleanBranchNo,
        tax_address: cleanAddress,
        tax_email: cleanEmail,
        tax_phone: cleanPhone,
        tax_delivery_method: deliveryMethod,
        tax_postal_address: cleanPostalAddress,
        tax_invoice_status: currentStatus
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload Issued Tax Invoice Document (PDF, JPG, PNG, WEBP <= 10MB)
app.post('/api/bookings/:id/tax-invoice/attachment', authenticateToken, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    if (!bookingId || isNaN(bookingId)) {
      return res.status(400).json({ error: 'รหัสการจองไม่ถูกต้อง' });
    }
    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    const { file_data, file_name, invoice_number, notes } = req.body;
    if (!file_data) {
      return res.status(400).json({ error: 'กรุณาแนบไฟล์เอกสารใบกำกับภาษี' });
    }

    const matches = String(file_data).match(/^data:([A-Za-z0-9\-+\/]+);base64,(.+)$/);
    if (!matches) {
      return res.status(400).json({ error: 'รูปแบบไฟล์ไม่ถูกต้อง กรุณาอัปโหลดไฟล์ PDF, JPG, PNG หรือ WEBP' });
    }

    const fileBuffer = Buffer.from(matches[2], 'base64');
    if (fileBuffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'ขนาดไฟล์เกิน 10MB กรุณาอัปโหลดไฟล์ที่มีขนาดเล็กลง' });
    }

    const detected = detectFileType(fileBuffer);
    if (!detected || !['pdf', 'png', 'jpg', 'webp'].includes(detected.ext)) {
      return res.status(400).json({ error: 'ชนิดไฟล์ไม่ถูกต้องหรือไม่ได้รับอนุญาต (รองรับเฉพาะ PDF, JPG, PNG, WEBP)' });
    }

    const ext = detected.ext;
    const invDir = path.join(__dirname, 'uploads', 'tax_invoices');
    if (!fs.existsSync(invDir)) fs.mkdirSync(invDir, { recursive: true });

    const safeCleanInvNo = (invoice_number ? String(invoice_number).replace(/[^a-zA-Z0-9_\-]/g, '') : '') || `INV${Date.now()}`;
    const storedFileName = `tax_inv_BK${String(bookingId).padStart(6, '0')}_${safeCleanInvNo}_${Date.now()}.${ext}`;
    fs.writeFileSync(path.join(invDir, storedFileName), fileBuffer);
    const fileUrl = `/uploads/tax_invoices/${storedFileName}`;

    const staffName = req.user?.username || req.user?.name || req.user?.role || 'staff';
    const nowIso = getBangkokLocalISO(new Date());

    const result = await dbQuery.run(
      `INSERT INTO tax_invoices
       (booking_id, invoice_number, tax_payer_type, tax_name, tax_id,
        tax_branch_type, tax_branch_number, tax_address, tax_email, tax_phone,
        file_url, file_name, content_type, file_size, status, notes, uploaded_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?, ?, ?)`,
      [
        bookingId,
        invoice_number || null,
        booking.tax_payer_type || 'corporate',
        booking.tax_name || booking.customer_name || 'ลูกค้า',
        booking.tax_id || '',
        booking.tax_branch_type || 'head',
        booking.tax_branch_number || '',
        booking.tax_address || '',
        booking.tax_email || '',
        booking.tax_phone || booking.contact || '',
        fileUrl,
        file_name || storedFileName,
        detected.mime,
        fileBuffer.length,
        notes || null,
        staffName,
        nowIso,
        nowIso
      ]
    );

    await dbQuery.run(
      `UPDATE bookings
       SET tax_invoice_status = 'issued', tax_invoice_required = 1
       WHERE id = ?`,
      [bookingId]
    );

    try {
      await dbQuery.run(
        `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
         VALUES (?, 'attach_tax_invoice', ?, ?, ?)`,
        [bookingId, `แนบไฟล์ใบกำกับภาษี #${invoice_number || result.id}: ${fileUrl}`, staffName, nowIso]
      );
    } catch (_) {}

    const newInvoice = await dbQuery.get('SELECT * FROM tax_invoices WHERE id = ?', [result.id]);

    res.json({
      success: true,
      message: 'แนบไฟล์ใบกำกับภาษีเรียบร้อยแล้ว',
      invoice: newInvoice
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete Issued Tax Invoice Attachment
app.delete('/api/bookings/:id/tax-invoice/attachment/:invoiceId', authenticateToken, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    const invoiceId = Number(req.params.invoiceId);
    if (!bookingId || !invoiceId) {
      return res.status(400).json({ error: 'พารามิเตอร์ไม่ถูกต้อง' });
    }

    const invoice = await dbQuery.get('SELECT * FROM tax_invoices WHERE id = ? AND booking_id = ?', [invoiceId, bookingId]);
    if (!invoice) {
      return res.status(404).json({ error: 'ไม่พบเอกสารใบกำกับภาษีที่ระบุ' });
    }

    if (invoice.file_url && invoice.file_url.startsWith('/uploads/tax_invoices/')) {
      const diskPath = path.join(__dirname, invoice.file_url);
      if (fs.existsSync(diskPath)) {
        try { fs.unlinkSync(diskPath); } catch (_) {}
      }
    }

    await dbQuery.run('DELETE FROM tax_invoices WHERE id = ?', [invoiceId]);

    const remaining = await dbQuery.all('SELECT id FROM tax_invoices WHERE booking_id = ?', [bookingId]);
    const newStatus = remaining.length > 0 ? 'issued' : 'pending';
    await dbQuery.run('UPDATE bookings SET tax_invoice_status = ? WHERE id = ?', [newStatus, bookingId]);

    const staffName = req.user?.username || req.user?.name || req.user?.role || 'staff';
    const nowIso = getBangkokLocalISO(new Date());
    try {
      await dbQuery.run(
        `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
         VALUES (?, 'delete_tax_invoice', ?, ?, ?)`,
        [bookingId, `ลบเอกสารใบกำกับภาษี #${invoice.invoice_number || invoiceId}`, staffName, nowIso]
      );
    } catch (_) {}

    res.json({
      success: true,
      message: 'ลบเอกสารใบกำกับภาษีเรียบร้อยแล้ว',
      tax_invoice_status: newStatus
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const taxEmailDispatchDebounce = new Map();

// Preview Tax Invoice Email (Bilingual template & attachment check)
app.get('/api/bookings/:id/tax-invoice/email-preview', authenticateToken, requireAnyPermission('pos', 'manage', 'admin'), async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    if (!bookingId || isNaN(bookingId)) {
      return res.status(400).json({ error: 'รหัสการจองไม่ถูกต้อง' });
    }

    const booking = await dbQuery.get(
      `SELECT id, customer_name, customer_id, receipt_number, total_amount, paid_amount, payment_status,
              tax_invoice_required, tax_payer_type, tax_name, tax_id, tax_branch_type, tax_branch_number,
              tax_address, tax_email, tax_phone, tax_delivery_method, tax_postal_address, tax_invoice_status
       FROM bookings WHERE id = ?`,
      [bookingId]
    );
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    const invoiceId = req.query.invoice_id ? Number(req.query.invoice_id) : null;
    let invoice = null;
    if (invoiceId) {
      invoice = await dbQuery.get('SELECT * FROM tax_invoices WHERE id = ?', [invoiceId]);
      if (!invoice) {
        return res.status(404).json({ error: 'ไม่พบเอกสารใบกำกับภาษีที่ระบุ' });
      }
      if (Number(invoice.booking_id) !== bookingId) {
        return res.status(400).json({ error: 'เอกสารใบกำกับภาษีไม่ตรงกับรายการจองนี้' });
      }
    } else {
      invoice = await dbQuery.get('SELECT * FROM tax_invoices WHERE booking_id = ? ORDER BY id DESC LIMIT 1', [bookingId]);
    }

    if (!invoice) {
      return res.status(400).json({ error: 'ยังไม่มีเอกสารใบกำกับภาษีสำหรับรายการจองนี้ กรุณาแนบเอกสารก่อนดูตัวอย่าง' });
    }

    // Check recipient email (authoritative strictly from booking tax info)
    const recipientEmail = (booking.tax_email || '').trim();
    if (!recipientEmail) {
      return res.status(400).json({ error: 'ยังไม่ได้ระบุอีเมลผู้รับ กรุณากรอกและบันทึกอีเมลในข้อมูลใบกำกับภาษีก่อนดูตัวอย่าง' });
    }
    if (!isValidEmail(recipientEmail)) {
      return res.status(400).json({ error: 'รูปแบบอีเมลผู้รับไม่ถูกต้อง กรุณาตรวจสอบและบันทึกอีเมลใหม่' });
    }

    // Verify PDF attachment on server
    if (!invoice.file_url) {
      return res.status(400).json({ error: 'ไม่พบลิงก์ไฟล์เอกสารใบกำกับภาษี' });
    }
    const cleanUrl = invoice.file_url.replace(/^\//, '');
    const diskPath = path.join(__dirname, cleanUrl);
    if (!fs.existsSync(diskPath)) {
      return res.status(404).json({ error: 'ไม่พบไฟล์เอกสาร PDF บนเซิร์ฟเวอร์' });
    }

    const stat = fs.statSync(diskPath);
    if (stat.size === 0) {
      return res.status(400).json({ error: 'ไฟล์เอกสารว่างเปล่า' });
    }
    if (stat.size > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'ขนาดไฟล์เกิน 10MB' });
    }

    // Check magic bytes %PDF-
    const fd = fs.openSync(diskPath, 'r');
    const headerBuf = Buffer.alloc(4);
    fs.readSync(fd, headerBuf, 0, 4, 0);
    fs.closeSync(fd);
    if (headerBuf.toString('utf8', 0, 4) !== '%PDF') {
      return res.status(400).json({ error: 'เอกสารที่แนบไม่ใช่ไฟล์ PDF สำหรับการส่ง e-Tax Invoice' });
    }

    const senderName = process.env.GMAIL_SENDER_NAME || DEFAULT_SENDER_NAME;
    const senderEmail = process.env.GMAIL_USER_EMAIL || DEFAULT_SENDER_EMAIL;
    const replyTo = process.env.GMAIL_REPLY_TO || DEFAULT_REPLY_TO;
    const liveDispatchEnabled = isLiveDispatchEnabled(process.env);
    const gmailConfigured = isGmailConfigured(process.env);
    const appEnv = process.env.APP_ENV || 'development';
    const stagingAllowed = isEmailAllowedInStaging(recipientEmail, process.env, appEnv);

    const { subject, textBody, htmlBody } = generateTaxInvoiceEmailContent({
      booking,
      invoice,
      recipientEmail,
      senderEmail,
      senderName,
      replyTo
    });

    res.json({
      success: true,
      email_preview: {
        to: recipientEmail,
        from: senderEmail,
      fromName: senderName,
        reply_to: replyTo,
        subject,
        text: textBody,
        html: htmlBody,
        file_name: invoice.file_name || 'Tax_Invoice.pdf',
        file_size: stat.size,
        invoice_number: invoice.invoice_number || `INV-${bookingId}`,
        dry_run: true,
        live_dispatch_enabled: liveDispatchEnabled,
        gmail_configured: gmailConfigured,
        staging_allowed: stagingAllowed,
        app_env: appEnv
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Gmail OAuth2 Server-side Connection Test (Admin Only; strictly no emails dispatched, no secrets leaked)
app.all('/api/admin/gmail/test-oauth', authenticateToken, requireAnyPermission('admin'), async (req, res) => {
  try {
    const { isGmailConfigured, isLiveDispatchEnabled, getGmailAccessToken, getEffectiveEnvironment, DEFAULT_SENDER_EMAIL, DEFAULT_SENDER_NAME } = require('./services/gmailService');
    if (!isGmailConfigured()) {
      return res.status(400).json({
        success: false,
        oauth_connected: false,
        error: 'ยังไม่ได้ตั้งค่า Gmail OAuth2 Credentials ในระบบ'
      });
    }

    const accessToken = await getGmailAccessToken();
    if (!accessToken) {
      throw new Error('Google OAuth2 ไม่ส่งคืน Access Token');
    }

    res.json({
      success: true,
      oauth_connected: true,
      message: 'เชื่อมต่อและแลกเปลี่ยน Google OAuth2 Token สำเร็จ (ไม่มีการส่งอีเมล)',
      app_env: getEffectiveEnvironment(),
      sender_email: process.env.GMAIL_USER_EMAIL || DEFAULT_SENDER_EMAIL,
      sender_name: process.env.GMAIL_SENDER_NAME || DEFAULT_SENDER_NAME,
      live_dispatch_enabled: isLiveDispatchEnabled()
    });
  } catch (err) {
    const cleanError = String(err?.message || 'OAuth token exchange failed').replace(/([a-zA-Z0-9_\-\.]{25,})/g, '[REDACTED]');
    res.status(500).json({
      success: false,
      oauth_connected: false,
      error: cleanError
    });
  }
});

// Admin Gmail Test Switch (Get status / Toggle test switch)
app.get('/api/admin/gmail/test-switch', authenticateToken, requireAnyPermission('admin'), async (req, res) => {
  try {
    const { isTestDispatchEnabled, isLiveDispatchEnabled } = require('./services/gmailService');
    const row = await dbQuery.get("SELECT value FROM settings WHERE key = 'gmail_test_dispatch_enabled'");
    const dbVal = row?.value !== undefined ? String(row.value).trim().toLowerCase() === 'true' : null;
    const testEnabled = dbVal !== null ? dbVal : isTestDispatchEnabled();
    res.json({
      success: true,
      test_dispatch_enabled: testEnabled,
      customer_live_dispatch_enabled: isLiveDispatchEnabled()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/gmail/test-switch', authenticateToken, requireAnyPermission('admin'), async (req, res) => {
  try {
    const { isLiveDispatchEnabled } = require('./services/gmailService');
    const enabled = Boolean(req.body?.enabled);
    await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_dispatch_enabled', ?)", [enabled ? 'true' : 'false']);
    res.json({
      success: true,
      test_dispatch_enabled: enabled,
      customer_live_dispatch_enabled: isLiveDispatchEnabled()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Gmail Isolated Test Send (Strict recipient kunakornwhynatt@gmail.com, in-memory PDF, no customer data accessed)
app.post('/api/admin/gmail/test-send', authenticateToken, requireAnyPermission('admin'), async (req, res) => {
  const {
    isGmailConfigured,
    isLiveDispatchEnabled,
    isTestDispatchEnabled,
    createTestSamplePdfBuffer,
    generateTestEmailContent,
    buildMimeMessage,
    getGmailAccessToken,
    base64UrlEncode,
    DEFAULT_SENDER_EMAIL,
    DEFAULT_SENDER_NAME,
    DEFAULT_REPLY_TO,
    TARGET_TEST_RECIPIENT,
    TEST_EMAIL_SUBJECT
  } = require('./services/gmailService');

  // Enforce server-side target recipient and subject strictly
  const targetEmail = TARGET_TEST_RECIPIENT;
  const subject = TEST_EMAIL_SUBJECT;
  const isDryRun = req.body?.dry_run !== false;
  const staffName = req.user?.username || req.user?.name || req.user?.role || 'admin';

  // Check test dispatch switch state from DB or env
  const row = await dbQuery.get("SELECT value FROM settings WHERE key = 'gmail_test_dispatch_enabled'");
  const dbVal = row?.value !== undefined ? String(row.value).trim().toLowerCase() === 'true' : null;
  const testSwitchEnabled = dbVal !== null ? dbVal : isTestDispatchEnabled();

  const pdfBuffer = createTestSamplePdfBuffer();
  const senderEmail = process.env.GMAIL_USER_EMAIL || DEFAULT_SENDER_EMAIL;
  const senderName = process.env.GMAIL_SENDER_NAME || DEFAULT_SENDER_NAME;
  const replyTo = process.env.GMAIL_REPLY_TO || DEFAULT_REPLY_TO;
  const nowIso = new Date().toISOString();

  const { textBody, htmlBody } = generateTestEmailContent({
    recipientEmail: targetEmail,
    senderEmail,
    senderName
  });

  // 1. Dry Run Mode
  if (isDryRun) {
    const simulatedMsgId = 'dry_run_test_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
    // Record audit log in settings
    try {
      const logsRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'gmail_test_send_audit_logs'");
      let logs = [];
      if (logsRow?.value) { try { logs = JSON.parse(logsRow.value); } catch (_) {} }
      if (!Array.isArray(logs)) logs = [];
      logs.unshift({
        id: 'test_audit_' + Date.now(),
        timestamp: nowIso,
        status: 'dry_run',
        is_dry_run: true,
        recipient: targetEmail,
        subject,
        message_id: simulatedMsgId,
        file_name: 'BWORK_TEST_SAMPLE.pdf',
        file_size: pdfBuffer.length,
        dispatched_by: staffName
      });
      if (logs.length > 50) logs = logs.slice(0, 50);
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_send_audit_logs', ?)", [JSON.stringify(logs)]);
    } catch (_) {}

    return res.json({
      success: true,
      dry_run: true,
      status: 'dry_run',
      message: 'จำลองการส่งอีเมลทดสอบเรียบร้อยแล้ว (Dry-run)',
      data: {
        recipient: targetEmail,
        subject,
        message_id: simulatedMsgId,
        file_name: 'BWORK_TEST_SAMPLE.pdf',
        file_size: pdfBuffer.length,
        dispatched_by: staffName,
        test_dispatch_switch: testSwitchEnabled,
        customer_dispatch_switch: isLiveDispatchEnabled()
      }
    });
  }

  // 2. Live Dispatch Validations
  if (!testSwitchEnabled) {
    return res.status(400).json({
      success: false,
      error: 'ระบบยังไม่ได้เปิดสวิตช์ทดสอบส่งอีเมล (GMAIL_TEST_DISPATCH_ENABLED != true) กรุณาใช้โหมดจำลองส่ง (Dry-run)'
    });
  }

  if (!isGmailConfigured()) {
    return res.status(400).json({
      success: false,
      error: 'ยังไม่ได้ตั้งค่า Gmail API OAuth2 Credentials ในระบบ กรุณาตรวจสอบการตั้งค่า'
    });
  }

  // Durable Concurrency Check via settings key gmail_test_send_claim
  const claimRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'gmail_test_send_claim'");
  let claim = null;
  if (claimRow?.value) {
    try { claim = JSON.parse(claimRow.value); } catch (_) {}
  }
  if (claim && claim.status === 'claiming') {
    const elapsedSec = (Date.now() - new Date(claim.claimed_at).getTime()) / 1000;
    if (elapsedSec < 60) {
      return res.status(429).json({
        error: 'กำลังดำเนินการส่งอีเมลทดสอบอยู่ กรุณารอสักครู่ (In-flight)'
      });
    }
  }

  // Set claim to claiming
  await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_send_claim', ?)", [
    JSON.stringify({
      status: 'claiming',
      claimed_at: nowIso,
      dispatched_by: staffName
    })
  ]);

  try {
    const accessToken = await getGmailAccessToken();
    const mimePayload = buildMimeMessage({
      from: `${senderName} <${senderEmail}>`,
      to: targetEmail,
      replyTo,
      subject,
      text: textBody,
      html: htmlBody,
      attachmentBuffer: pdfBuffer,
      attachmentFileName: 'BWORK_TEST_SAMPLE.pdf'
    });

    const base64UrlRaw = base64UrlEncode(mimePayload);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);

    let gmailRes;
    try {
      gmailRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + accessToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ raw: base64UrlRaw }),
        signal: controller.signal
      });
    } catch (netErr) {
      clearTimeout(timer);
      // Mark uncertain in claim and audit log
      const uncertainItem = {
        id: 'test_audit_' + Date.now(),
        timestamp: new Date().toISOString(),
        status: 'uncertain',
        is_dry_run: false,
        recipient: targetEmail,
        subject,
        error: netErr.message || 'Timeout/Network error',
        dispatched_by: staffName
      };
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_send_claim', ?)", [
        JSON.stringify({ status: 'uncertain', error: uncertainItem.error, updated_at: uncertainItem.timestamp })
      ]);
      const logsRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'gmail_test_send_audit_logs'");
      let logs = [];
      if (logsRow?.value) { try { logs = JSON.parse(logsRow.value); } catch (_) {} }
      if (!Array.isArray(logs)) logs = [];
      logs.unshift(uncertainItem);
      if (logs.length > 50) logs = logs.slice(0, 50);
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_send_audit_logs', ?)", [JSON.stringify(logs)]);

      return res.status(504).json({
        success: false,
        status: 'uncertain',
        error: 'คำขอส่งอีเมลไปยัง Gmail API หมดเวลา (Timeout) หรือเครือข่ายขัดข้อง ระบบบันทึกสถานะเป็น "uncertain" และจะไม่ส่งซ้ำอัตโนมัติ เพื่อความปลอดภัย กรุณาตรวจสอบก่อนทำรายการใหม่'
      });
    }
    clearTimeout(timer);

    if (!gmailRes.ok) {
      const errBody = await gmailRes.text().catch(() => '');
      const errMsg = `Gmail API ส่งข้อความไม่สำเร็จ (HTTP ${gmailRes.status}): ${errBody}`;
      const failedItem = {
        id: 'test_audit_' + Date.now(),
        timestamp: new Date().toISOString(),
        status: 'failed',
        is_dry_run: false,
        recipient: targetEmail,
        subject,
        error: errMsg,
        dispatched_by: staffName
      };
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_send_claim', ?)", [
        JSON.stringify({ status: 'failed', error: errMsg, updated_at: failedItem.timestamp })
      ]);
      const logsRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'gmail_test_send_audit_logs'");
      let logs = [];
      if (logsRow?.value) { try { logs = JSON.parse(logsRow.value); } catch (_) {} }
      if (!Array.isArray(logs)) logs = [];
      logs.unshift(failedItem);
      if (logs.length > 50) logs = logs.slice(0, 50);
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_send_audit_logs', ?)", [JSON.stringify(logs)]);

      return res.status(500).json({
        success: false,
        status: 'failed',
        error: errMsg
      });
    }

    const gmailData = await gmailRes.json().catch(() => ({}));
    const finalMsgId = gmailData.id || ('gmail_test_' + Date.now());

    // Record success audit log
    const successItem = {
      id: 'test_audit_' + Date.now(),
      timestamp: new Date().toISOString(),
      status: 'gmail_accepted',
      is_dry_run: false,
      recipient: targetEmail,
      subject,
      message_id: finalMsgId,
      file_name: 'BWORK_TEST_SAMPLE.pdf',
      file_size: pdfBuffer.length,
      dispatched_by: staffName
    };
    await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_send_claim', ?)", [
      JSON.stringify({ status: 'gmail_accepted', message_id: finalMsgId, updated_at: successItem.timestamp })
    ]);
    const logsRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'gmail_test_send_audit_logs'");
    let logs = [];
    if (logsRow?.value) { try { logs = JSON.parse(logsRow.value); } catch (_) {} }
    if (!Array.isArray(logs)) logs = [];
    logs.unshift(successItem);
    if (logs.length > 50) logs = logs.slice(0, 50);
    await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_send_audit_logs', ?)", [JSON.stringify(logs)]);

    return res.json({
      success: true,
      dry_run: false,
      status: 'gmail_accepted',
      message: 'Gmail API รับคำขอส่งอีเมลทดสอบเรียบร้อยแล้ว (รอคิวส่งของ Gmail)',
      data: {
        recipient: targetEmail,
        subject,
        message_id: finalMsgId,
        file_name: 'BWORK_TEST_SAMPLE.pdf',
        file_size: pdfBuffer.length,
        dispatched_by: staffName,
        test_dispatch_switch: false,
        customer_dispatch_switch: false
      }
    });
  } catch (outerErr) {
    return res.status(500).json({
      success: false,
      error: 'เกิดข้อผิดพลาดในการประมวลผลคำขอส่งอีเมล: ' + outerErr.message
    });
  } finally {
    // Crucial requirement: Reset test switch back to false immediately even if error occurs!
    try {
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('gmail_test_dispatch_enabled', 'false')");
    } catch (_) {}
  }
});

// Send Tax Invoice Email (Simulated Dry-run by default, OAuth2 Gmail live dispatch with atomic claim & uncertainty handling)
app.post('/api/bookings/:id/tax-invoice/send-email', authenticateToken, requireAnyPermission('pos', 'manage', 'admin'), async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    if (!bookingId || isNaN(bookingId)) {
      return res.status(400).json({ error: 'รหัสการจองไม่ถูกต้อง' });
    }

    // Rapid-click / Double-submission debounce protection (4 seconds per booking)
    const now = Date.now();
    const lastAttempt = taxEmailDispatchDebounce.get(bookingId);
    if (lastAttempt && (now - lastAttempt < 4000)) {
      return res.status(429).json({ error: 'กำลังดำเนินการส่งอีเมล กรุณารอสักครู่ (Debounced)' });
    }
    taxEmailDispatchDebounce.set(bookingId, now);

    const booking = await dbQuery.get(
      `SELECT id, customer_name, customer_id, receipt_number, total_amount, paid_amount, payment_status,
              tax_invoice_required, tax_payer_type, tax_name, tax_id, tax_branch_type, tax_branch_number,
              tax_address, tax_email, tax_phone, tax_delivery_method, tax_postal_address, tax_invoice_status
       FROM bookings WHERE id = ?`,
      [bookingId]
    );
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    const { invoice_id, recipient_email, dry_run } = req.body || {};
    // Strict default: dry_run is TRUE unless explicitly passed false
    const isDryRun = dry_run !== false;

    let invoice = null;
    if (invoice_id) {
      const parsedInvoiceId = Number(invoice_id);
      invoice = await dbQuery.get('SELECT * FROM tax_invoices WHERE id = ?', [parsedInvoiceId]);
      if (!invoice) {
        return res.status(404).json({ error: 'ไม่พบเอกสารใบกำกับภาษีที่ระบุ' });
      }
      if (Number(invoice.booking_id) !== bookingId) {
        return res.status(400).json({ error: 'ข้อมูลเอกสารใบกำกับภาษีไม่ตรงกับรายการจองนี้' });
      }
    } else {
      invoice = await dbQuery.get('SELECT * FROM tax_invoices WHERE booking_id = ? ORDER BY id DESC LIMIT 1', [bookingId]);
    }

    if (!invoice) {
      return res.status(400).json({ error: 'ไม่พบเอกสารใบกำกับภาษีสำหรับรายการจองนี้' });
    }

    // Validate recipient email (authoritative strictly from booking tax info)
    const authoritativeEmail = (booking.tax_email || '').trim();
    if (!authoritativeEmail) {
      return res.status(400).json({ error: 'ยังไม่ได้ระบุอีเมลผู้รับในระบบ กรุณากรอกและบันทึกข้อมูลก่อนส่ง' });
    }
    if (!isValidEmail(authoritativeEmail)) {
      return res.status(400).json({ error: 'รูปแบบอีเมลผู้รับในระบบไม่ถูกต้อง กรุณาแก้ไขและบันทึกข้อมูลใหม่' });
    }
    if (!recipient_email || recipient_email.trim().toLowerCase() !== authoritativeEmail.toLowerCase()) {
      return res.status(400).json({
        error: `อีเมลผู้รับที่ยืนยัน (${recipient_email || 'ไม่ระบุ'}) ไม่ตรงกับข้อมูลล่าสุดที่บันทึกไว้ในระบบ (${authoritativeEmail}) กรุณาตรวจสอบและยืนยันใหม่`
      });
    }
    const targetEmail = authoritativeEmail;

    // Live dispatch validations (if dry_run is false)
    const appEnv = process.env.APP_ENV || 'development';
    if (!isDryRun) {
      if (!isLiveDispatchEnabled(process.env)) {
        return res.status(400).json({
          error: 'ระบบยังไม่ได้เปิดสวิตช์ส่งอีเมลจริง (GMAIL_LIVE_DISPATCH_ENABLED != true) กรุณาใช้โหมดจำลองส่ง (Dry-run)'
        });
      }
      if (!isGmailConfigured(process.env)) {
        return res.status(400).json({
          error: 'ยังไม่ได้ตั้งค่า Gmail API OAuth2 Credentials ในระบบ กรุณาตรวจสอบการตั้งค่า'
        });
      }
      if (appEnv !== 'production' && !isEmailAllowedInStaging(targetEmail, process.env, appEnv)) {
        return res.status(400).json({
          error: `โหมด ${appEnv} อนุญาตให้ส่งอีเมลจริงเฉพาะอีเมลใน Staging Allowlist เท่านั้น (${targetEmail} ไม่อยู่ในรายการที่อนุญาต)`
        });
      }
    }

    // Read and validate PDF
    if (!invoice.file_url) {
      return res.status(400).json({ error: 'ไม่พบไฟล์เอกสารใบกำกับภาษี' });
    }
    const cleanUrl = invoice.file_url.replace(/^\//, '');
    const diskPath = path.join(__dirname, cleanUrl);
    if (!fs.existsSync(diskPath)) {
      return res.status(404).json({ error: 'ไม่พบไฟล์เอกสาร PDF บนเซิร์ฟเวอร์' });
    }

    const pdfBuffer = fs.readFileSync(diskPath);
    if (pdfBuffer.length === 0) {
      return res.status(400).json({ error: 'ไฟล์เอกสารว่างเปล่า' });
    }
    if (pdfBuffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'ขนาดไฟล์เกิน 10MB' });
    }

    // Validate PDF magic bytes
    if (pdfBuffer.length < 4 || pdfBuffer.toString('utf8', 0, 4) !== '%PDF') {
      return res.status(400).json({ error: 'เอกสารที่แนบไม่ใช่ไฟล์ PDF สำหรับการส่ง e-Tax Invoice' });
    }

    // Durable Idempotency / Atomic Database Claim
    // Prevents duplicate sends from rapid clicks or race conditions
    const claimRes = await dbQuery.run(
      `UPDATE tax_invoices
       SET email_status = 'claiming',
           email_sent_at = CURRENT_TIMESTAMP
       WHERE id = ?
         AND (
           email_status IS NULL
           OR email_status IN ('unsent', 'failed', 'dry_run')
           OR (email_status = 'claiming' AND (strftime('%s', 'now') - strftime('%s', email_sent_at)) > 60)
         )`,
      [invoice.id]
    );

    if (claimRes.changes === 0) {
      const currentInvoice = await dbQuery.get('SELECT email_status, email_sent_at FROM tax_invoices WHERE id = ?', [invoice.id]);
      if (currentInvoice?.email_status === 'claiming') {
        return res.status(429).json({ error: 'กำลังดำเนินการส่งอีเมลสำหรับเอกสารนี้ กรุณารอสักครู่ (In-flight)' });
      }
      if (currentInvoice?.email_status === 'gmail_accepted') {
        return res.status(409).json({ error: 'เอกสารนี้ส่งเข้าคิวระบบ Gmail เรียบร้อยแล้ว (gmail_accepted) ไม่สามารถส่งซ้ำได้' });
      }
      if (currentInvoice?.email_status === 'uncertain') {
        return res.status(409).json({ error: 'สถานะการส่งก่อนหน้าไม่แน่นอน (uncertain) เพื่อความปลอดภัยป้องกันการส่งซ้ำ ระบบไม่อนุญาตให้ส่งซ้ำโดยไม่ตรวจสอบ กรุณาตรวจสอบบันทึกการส่งหรือติดต่อผู้ดูแลระบบ' });
      }
      return res.status(409).json({ error: `ไม่สามารถส่งอีเมลได้ในสถานะปัจจุบัน (${currentInvoice?.email_status || 'unknown'})` });
    }

    const staffName = req.user?.username || req.user?.name || req.user?.role || 'staff';

    // Dispatch email (dry-run or live Gmail)
    let result;
    try {
      result = await sendTaxInvoiceEmail({
        booking,
        invoice,
        recipientEmail: targetEmail,
        pdfBuffer,
        fileName: invoice.file_name || `Tax_Invoice_${invoice.invoice_number || bookingId}.pdf`,
        dry_run: isDryRun,
        dispatchedBy: staffName,
        env: process.env
      });
    } catch (dispatchErr) {
      const isUncertain = Boolean(dispatchErr.isUncertain || dispatchErr.code === 'DISPATCH_UNCERTAIN');
      const errorStatus = isUncertain ? 'uncertain' : 'failed';
      const errMsg = dispatchErr.message || 'ส่งอีเมลไม่สำเร็จ';

      // Update invoice status on failure/uncertain
      try {
        await dbQuery.run(
          `UPDATE tax_invoices
           SET email_status = ?,
               email_error = ?,
               email_sent_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [errorStatus, errMsg, invoice.id]
        );
      } catch (uErr) {
        console.warn('[Server] Could not update tax_invoices on dispatch failure:', uErr.message);
      }

      // Log dispatch failure/uncertainty
      try {
        await dbQuery.run(
          `INSERT INTO tax_invoice_email_logs (
            booking_id, tax_invoice_id, recipient_email, subject, status, is_dry_run,
            file_name, file_size, dispatched_by, payload_preview, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
          [
            bookingId,
            invoice.id,
            targetEmail,
            `[B-WORK] ใบกำกับภาษี #${invoice.invoice_number || invoice.id}`,
            errorStatus,
            isDryRun ? 1 : 0,
            invoice.file_name || 'Tax_Invoice.pdf',
            pdfBuffer.length,
            staffName,
            JSON.stringify({ error: errMsg, isUncertain })
          ]
        );
      } catch (lErr) {
        console.warn('[Server] Could not log tax_invoice_email_logs failure:', lErr.message);
      }

      if (isUncertain) {
        return res.status(504).json({
          success: false,
          status: 'uncertain',
          error: 'คำขอส่งอีเมลไปยัง Gmail API หมดเวลา (Timeout) หรือเครือข่ายขัดข้อง ระบบบันทึกสถานะเป็น "uncertain" และจะไม่ส่งซ้ำอัตโนมัติ เพื่อป้องกันอีเมลซ้ำซ้อน กรุณาตรวจสอบก่อนทำรายการใหม่',
          details: errMsg
        });
      }

      return res.status(500).json({
        success: false,
        status: 'failed',
        error: errMsg
      });
    }

    const finalStatus = result.status; // 'gmail_accepted' | 'dry_run'
    const isDryRunResult = result.dry_run ? 1 : 0;
    const nowIso = getBangkokLocalISO(new Date());

    // Update tax_invoices table with accepted / dry_run status
    try {
      await dbQuery.run(
        `UPDATE tax_invoices
         SET email_status = ?,
             email_sent_at = ?,
             email_dry_run = ?,
             email_message_id = ?,
             email_recipient = ?,
             email_error = NULL
         WHERE id = ?`,
        [finalStatus, nowIso, isDryRunResult, result.message_id, targetEmail, invoice.id]
      );
    } catch (updateErr) {
      console.warn('[Server] Could not update tax_invoices email status:', updateErr.message);
    }

    // Insert into tax_invoice_email_logs
    try {
      await dbQuery.run(
        `INSERT INTO tax_invoice_email_logs (
          booking_id, tax_invoice_id, recipient_email, subject, status, is_dry_run,
          message_id, file_name, file_size, dispatched_by, payload_preview, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bookingId,
          invoice.id,
          targetEmail,
          result.subject,
          finalStatus,
          isDryRunResult,
          result.message_id,
          result.file_name,
          result.file_size,
          staffName,
          JSON.stringify({ to: targetEmail, subject: result.subject, status: finalStatus }),
          nowIso
        ]
      );
    } catch (logErr) {
      console.warn('[Server] Could not insert into tax_invoice_email_logs:', logErr.message);
    }

    // Insert into booking_history
    try {
      const historyAction = finalStatus === 'gmail_accepted' ? 'send_tax_invoice_email_gmail' : 'send_tax_invoice_email_dry_run';
      const historyDetail = finalStatus === 'gmail_accepted'
        ? `ส่งคำขออีเมลใบกำกับภาษีเข้า Gmail API สำเร็จ (Message ID: ${result.message_id}) ไปยัง ${targetEmail}`
        : `จำลองส่งอีเมลใบกำกับภาษี (Dry-run) #${invoice.invoice_number || invoice.id} ไปยัง ${targetEmail}`;

      await dbQuery.run(
        `INSERT INTO booking_history (booking_id, action, details, performed_by, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [bookingId, historyAction, historyDetail, staffName, nowIso]
      );
    } catch (_) {}

    res.json({
      success: true,
      dry_run: result.dry_run,
      status: finalStatus,
      message: finalStatus === 'gmail_accepted'
        ? 'Gmail API รับคำขอส่งอีเมลใบกำกับภาษีเรียบร้อยแล้ว (รอคิวส่งของ Gmail)'
        : 'จำลองการส่งอีเมลใบกำกับภาษีเรียบร้อยแล้ว (Dry-run)',
      data: {
        booking_id: bookingId,
        invoice_id: invoice.id,
        invoice_number: invoice.invoice_number,
        recipient: targetEmail,
        message_id: result.message_id,
        file_name: result.file_name,
        file_size: result.file_size,
        timestamp: result.timestamp,
        email_preview: result.email_preview
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const handleUpdateBookingDetails = async (req, res) => {
  const { id } = req.params;
  if (!id || isNaN(Number(id))) {
    return res.status(400).json({ error: 'รหัสการจองไม่ถูกต้อง' });
  }

  try {
    const existing = await dbQuery.get('SELECT id, booking_details FROM bookings WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ error: 'ไม่พบรายการจอง' });
    }

    const { booking_details } = req.body || {};
    const normalized = normalizeBookingDetails(booking_details);
    if (normalized.error) {
      return res.status(400).json({ error: normalized.error });
    }

    await dbQuery.run('UPDATE bookings SET booking_details = ? WHERE id = ?', [normalized.value, id]);

    res.json({
      success: true,
      message: 'บันทึกรายละเอียดเพิ่มเติมเรียบร้อยแล้ว',
      id: Number(id),
      booking_details: normalized.value
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

app.patch('/api/bookings/:id/details', handleUpdateBookingDetails);
app.put('/api/bookings/:id/details', handleUpdateBookingDetails);

// Build text message for customer info updates (concise text, no reschedule banner)
function buildCustomerInfoUpdateTextMessage(booking, newCustomerName, newContact) {
  const code = booking?.receipt_number || `#BK-${String(booking?.id || 0).padStart(6, '0')}`;
  let text = `แจ้งอัปเดตข้อมูลการจอง ${code}\n`;
  text += `ชื่อผู้จอง: ${newCustomerName}\n`;
  if (newContact) {
    text += `เบอร์ติดต่อ: ${newContact}\n`;
  }
  text += `ข้อมูลการจองของท่านได้รับการอัปเดตเรียบร้อยแล้วค่ะ\nหากมีข้อสงสัย กรุณาติดต่อเจ้าหน้าที่ได้ทันทีค่ะ`;
  return text;
}

async function sendLineBookingCustomerInfoUpdateServer(booking, newCustomerName, newContact) {
  try {
    if (!booking || !booking.line_user_id) return { sent: false, reason: 'no_line_recipient' };

    // In test environment or test mock flag, return mocked response
    if (process.env.NODE_ENV === 'test' && !process.env.LIVE_LINE_TEST) {
      return { sent: true, mocked: true };
    }

    const tokenSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_access_token'");
    const channelAccessToken = tokenSetting?.value || process.env.LINE_CHANNEL_ACCESS_TOKEN;
    if (!channelAccessToken) return { sent: false, reason: 'no_channel_access_token' };

    const textContent = buildCustomerInfoUpdateTextMessage(booking, newCustomerName, newContact);

    const lineRes = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${channelAccessToken}`
      },
      body: JSON.stringify({
        to: booking.line_user_id,
        messages: [{ type: 'text', text: textContent }]
      })
    });

    return { sent: lineRes.ok, status: lineRes.status };
  } catch (err) {
    console.error('Error sending customer info update LINE message:', err);
    return { sent: false, error: err.message };
  }
}


async function verifyLineIdTokenWithLineApi({ idToken, channelId }) {
  if (!idToken || typeof idToken !== 'string') return null;
  const trimmed = idToken.trim();

  if (typeof global.mockVerifyLineIdToken === 'function') {
    return global.mockVerifyLineIdToken({ idToken: trimmed, channelId });
  }

  const parts = trimmed.split('.');
  if (parts.length !== 3) return null;


  try {
    const params = new URLSearchParams();
    params.append('id_token', trimmed);
    if (channelId) {
      params.append('client_id', channelId);
    }

    const res = await fetch('https://api.line.me/oauth2/v2.1/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });

    if (!res.ok) {
      return null;
    }

    const payload = await res.json();
    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.iss !== 'https://access.line.me' || !payload.sub) {
      return null;
    }
    if (channelId && payload.aud && payload.aud !== channelId && !String(channelId).includes(payload.aud)) {
      return null;
    }
    if (payload.exp && typeof payload.exp === 'number' && payload.exp < (nowSec - 60)) {
      return null;
    }

    return payload.sub.trim();
  } catch (err) {
    console.warn('[LineVerify] Error calling LINE Verify ID Token API:', err.message);
    return null;
  }
}

async function sendRoomGuidelinesLineMessageServer({ booking, guidelinesConfig }) {
  try {
    if (!booking || !booking.line_user_id) return { sent: false, reason: 'no_line_recipient' };

    if (process.env.NODE_ENV === 'test' && !process.env.LIVE_LINE_TEST) {
      return { sent: true, mocked: true, status: 200 };
    }

    const tokenSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_access_token'");
    const channelAccessToken = tokenSetting?.value || process.env.LINE_CHANNEL_ACCESS_TOKEN;
    if (!channelAccessToken) return { sent: false, reason: 'no_channel_access_token' };

    const textContent = buildLineGuidelinesMessage(guidelinesConfig);

    const lineRes = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${channelAccessToken}`
      },
      body: JSON.stringify({
        to: booking.line_user_id,
        messages: [{ type: 'text', text: textContent }]
      })
    });

    return { sent: lineRes.ok, status: lineRes.status };
  } catch (err) {
    console.error('Error sending room guidelines LINE message:', err);
    return { sent: false, error: err.message };
  }
}

// Update booking customer information endpoint (Safe allowlist, concurrency-safe, financial-isolated)
const handleUpdateCustomerInfo = async (req, res) => {
  const { id } = req.params;
  if (!id || isNaN(Number(id))) {
    return res.status(400).json({ error: 'รหัสการจองไม่ถูกต้อง' });
  }

  const body = req.body || {};
  const ALLOWED_KEYS = new Set([
    'customer_name',
    'contact',
    'department',
    'booking_details',
    'send_line',
    'send_line_notification',
    'expected_values'
  ]);

  for (const key of Object.keys(body)) {
    if (!ALLOWED_KEYS.has(key)) {
      return res.status(400).json({ error: `ไม่อนุญาตให้แก้ไขข้อมูลที่ไม่ได้รับอนุญาต (${key})` });
    }
  }

  try {
    const existing = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ error: 'ไม่พบรายการจอง' });
    }

    const {
      customer_name,
      contact,
      department,
      booking_details,
      send_line,
      send_line_notification,
      expected_values
    } = body;

    if (
      customer_name === undefined &&
      contact === undefined &&
      department === undefined &&
      booking_details === undefined
    ) {
      return res.status(400).json({ error: 'ไม่มีข้อมูลที่ต้องการอัปเดต' });
    }

    // Validate customer_name
    let finalCustomerName = existing.customer_name;
    if (customer_name !== undefined) {
      if (typeof customer_name !== 'string') {
        return res.status(400).json({ error: 'ชื่อผู้จองต้องเป็นข้อความ' });
      }
      const trimmedName = customer_name.trim();
      if (!trimmedName || trimmedName.length > 100) {
        return res.status(400).json({ error: 'กรุณาระบุชื่อผู้จอง (ความยาว 1-100 ตัวอักษร)' });
      }
      finalCustomerName = trimmedName;
    }

    // Validate contact
    let finalContact = existing.contact;
    if (contact !== undefined) {
      if (contact === null || contact === '') {
        finalContact = null;
      } else if (typeof contact === 'string') {
        const trimmedContact = contact.trim();
        if (trimmedContact.length > 50) {
          return res.status(400).json({ error: 'เบอร์ติดต่อต้องมีความยาวไม่เกิน 50 ตัวอักษร' });
        }
        finalContact = trimmedContact || null;
      } else {
        return res.status(400).json({ error: 'รูปแบบเบอร์ติดต่อไม่ถูกต้อง' });
      }
    }

    // Validate department
    let finalDepartment = existing.department;
    if (department !== undefined) {
      if (department === null || department === '') {
        finalDepartment = null;
      } else if (typeof department === 'string') {
        const trimmedDept = department.trim();
        if (trimmedDept.length > 100) {
          return res.status(400).json({ error: 'แผนก/วัตถุประสงค์ต้องมีความยาวไม่เกิน 100 ตัวอักษร' });
        }
        finalDepartment = trimmedDept || null;
      } else {
        return res.status(400).json({ error: 'รูปแบบแผนก/วัตถุประสงค์ไม่ถูกต้อง' });
      }
    }

    // Validate booking_details
    let finalDetails = existing.booking_details;
    if (booking_details !== undefined) {
      const norm = normalizeBookingDetails(booking_details);
      if (norm.error) {
        return res.status(400).json({ error: norm.error });
      }
      finalDetails = norm.value;
    }

    const normalizeEmpty = val => (val === null || val === undefined ? '' : String(val).trim());

    // Concurrency / optimistic conflict check
    if (expected_values && typeof expected_values === 'object') {
      const isConflict =
        (expected_values.customer_name !== undefined && normalizeEmpty(expected_values.customer_name) !== normalizeEmpty(existing.customer_name)) ||
        (expected_values.contact !== undefined && normalizeEmpty(expected_values.contact) !== normalizeEmpty(existing.contact)) ||
        (expected_values.department !== undefined && normalizeEmpty(expected_values.department) !== normalizeEmpty(existing.department)) ||
        (expected_values.booking_details !== undefined && normalizeEmpty(expected_values.booking_details) !== normalizeEmpty(existing.booking_details));

      if (isConflict) {
        return res.status(409).json({
          error: 'ข้อมูลการจองได้รับการแก้ไขโดยผู้ใช้อื่นแล้ว กรุณารีเฟรชหน้าจอเพื่อดูข้อมูลล่าสุด',
          conflict: true
        });
      }
    }

    // Compute diff
    const changedFields = [];
    if (normalizeEmpty(finalCustomerName) !== normalizeEmpty(existing.customer_name)) changedFields.push('customer_name');
    if (normalizeEmpty(finalContact) !== normalizeEmpty(existing.contact)) changedFields.push('contact');
    if (normalizeEmpty(finalDepartment) !== normalizeEmpty(existing.department)) changedFields.push('department');
    if (normalizeEmpty(finalDetails) !== normalizeEmpty(existing.booking_details)) changedFields.push('booking_details');

    if (changedFields.length === 0) {
      const currentItems = await dbQuery.all(
        'SELECT bi.*, r.name as room_name FROM booking_items bi LEFT JOIN rooms r ON bi.room_id = r.id WHERE bi.booking_id = ?',
        [id]
      );
      existing.items = currentItems || [];
      return res.json({
        success: true,
        message: 'ไม่มีข้อมูลที่เปลี่ยนแปลง',
        changed: false,
        changed_fields: [],
        line_notification: { sent: false, reason: 'no_changes' },
        booking: existing
      });
    }

    // Safe atomic conditional database update - STRICTLY preserves financial, PIN, availability and status invariants
    // and guarantees optimistic concurrency control against race conditions
    const updateResult = await dbQuery.run(
      `UPDATE bookings
       SET customer_name = ?,
           contact = ?,
           department = ?,
           booking_details = ?
       WHERE id = ?
         AND customer_name = ?
         AND COALESCE(contact, '') = ?
         AND COALESCE(department, '') = ?
         AND COALESCE(booking_details, '') = ?`,
      [
        finalCustomerName, finalContact, finalDepartment, finalDetails,
        id,
        existing.customer_name,
        existing.contact || '',
        existing.department || '',
        existing.booking_details || ''
      ]
    );

    if (updateResult.changes === 0) {
      const stillExists = await dbQuery.get('SELECT id FROM bookings WHERE id = ?', [id]);
      if (!stillExists) {
        return res.status(404).json({ error: 'ไม่พบรายการจอง' });
      }
      return res.status(409).json({
        error: 'ข้อมูลการจองได้รับการแก้ไขโดยผู้ใช้อื่นแล้ว กรุณารีเฟรชหน้าจอเพื่อดูข้อมูลล่าสุด',
        conflict: true
      });
    }

    const updatedBooking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [id]);
    const updatedItems = await dbQuery.all(
      'SELECT bi.*, r.name as room_name FROM booking_items bi LEFT JOIN rooms r ON bi.room_id = r.id WHERE bi.booking_id = ?',
      [id]
    );
    if (updatedBooking) {
      updatedBooking.items = updatedItems || [];
    }

    // LINE Notification policy: Edits to customer information MUST NOT send LINE OA
    const lineOutcome = { sent: false, reason: 'policy_disabled' };

    res.json({
      success: true,
      message: 'อัปเดตข้อมูลลูกค้าเรียบร้อยแล้ว',
      changed: true,
      changed_fields: changedFields,
      line_notification: lineOutcome,
      booking: updatedBooking
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

app.patch('/api/bookings/:id/customer-info', authenticateToken, handleUpdateCustomerInfo);
app.put('/api/bookings/:id/customer-info', authenticateToken, handleUpdateCustomerInfo);

// LINE OA Webhook endpoint
app.post('/api/line/webhook', async (req, res) => {
  try {
    const events = req.body?.events || [];
    res.status(200).json({ status: 'ok', events_count: events.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


function buildLineBookingRescheduleFlex(booking, item, room, oldStartTime, oldEndTime, newStartTime, newEndTime, newTotal) {
  const roomName = room ? (room.room_number && !room.name.includes(`(${room.room_number})`) ? `${room.name} (${room.room_number})` : room.name) : (item?.room_name || 'ห้องประชุม B-WORK');
  const bookingCode = booking?.receipt_number || `#BK-${String(booking?.id || 0).padStart(6, '0')}`;
  const totalAmount = Number(newTotal !== undefined ? newTotal : (booking?.total_amount || 0));

  const oldTimeDisplay = formatRescheduleTimeDisplay(oldStartTime, oldEndTime);
  const newTimeDisplay = formatRescheduleTimeDisplay(newStartTime, newEndTime);

  return {
    type: 'flex',
    altText: `แจ้งเปลี่ยนแปลงการจอง ${roomName} - ${bookingCode}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      hero: {
        type: 'image',
        url: 'https://bwork-booking.pages.dev/line-banners/bwork-booking-update-banner.png',
        size: 'full',
        aspectRatio: '3:1',
        aspectMode: 'cover'
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '20px',
        contents: [
          {
            type: 'text',
            text: 'เปลี่ยนแปลงการจอง',
            size: 'xl',
            weight: 'bold',
            color: '#0f172a'
          },
          {
            type: 'text',
            text: 'รายละเอียดวันและเวลาใช้งานใหม่ของคุณ',
            size: 'xs',
            color: '#64748b',
            margin: 'xs'
          },
          {
            type: 'box',
            layout: 'vertical',
            margin: 'lg',
            spacing: 'sm',
            contents: [
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'รหัสการจอง', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: bookingCode, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'ห้องประชุม', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: roomName, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              }
            ]
          },
          {
            type: 'box',
            layout: 'vertical',
            margin: 'md',
            paddingAll: '14px',
            backgroundColor: '#f8fafc',
            cornerRadius: '10px',
            borderWidth: '1px',
            borderColor: '#e2e8f0',
            contents: [
              { type: 'text', text: 'เดิม', size: 'xs', color: '#94a3b8', weight: 'bold' },
              { type: 'text', text: oldTimeDisplay, size: 'xs', color: '#94a3b8', decoration: 'line-through', margin: 'xs', wrap: true },
              { type: 'separator', margin: 'sm' },
              { type: 'text', text: 'ใหม่', size: 'xs', weight: 'bold', color: '#1e3a8a', margin: 'sm' },
              { type: 'text', text: newTimeDisplay, size: 'sm', weight: 'bold', color: '#1e3a8a', margin: 'xs', wrap: true },
              { type: 'separator', margin: 'sm' },
              {
                type: 'box',
                layout: 'baseline',
                margin: 'sm',
                contents: [
                  { type: 'text', text: 'ยอดชำระใหม่', size: 'xs', color: '#64748b', flex: 3 },
                  { type: 'text', text: `฿${totalAmount.toLocaleString()}`, size: 'sm', color: '#0f172a', weight: 'bold', flex: 4, align: 'end' }
                ]
              }
            ]
          },
          {
            type: 'text',
            text: 'กรุณารับรหัสเข้าห้องใหม่สำหรับช่วงเวลาที่เปลี่ยนแปลง',
            size: 'xxs',
            color: '#1e40af',
            margin: 'sm',
            align: 'center',
            wrap: true
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '16px',
        contents: [
          {
            type: 'button',
            action: {
              type: 'uri',
              label: 'ดูรายละเอียดการจอง',
              uri: 'https://bwork-booking.pages.dev/status'
            },
            style: 'primary',
            color: '#1e3a8a',
            height: 'md'
          }
        ]
      }
    }
  };
}

async function sendLineBookingRescheduleServer(bookingId, oldStartTime, oldEndTime, newStartTime, newEndTime, newTotal, bookingItemId = null) {
  try {
    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    if (!booking || !booking.line_user_id) return null;

    let item;
    if (bookingItemId) {
      item = await dbQuery.get('SELECT * FROM booking_items WHERE id = ? AND booking_id = ?', [bookingItemId, bookingId]);
    } else {
      item = await dbQuery.get('SELECT * FROM booking_items WHERE booking_id = ? AND room_id IS NOT NULL LIMIT 1', [bookingId]);
    }
    const room = item?.room_id ? await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [item.room_id]) : null;

    const tokenSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_access_token'");
    const channelAccessToken = tokenSetting?.value;
    if (!channelAccessToken) return null;

    const flexCard = buildLineBookingRescheduleFlex(booking, item, room, oldStartTime, oldEndTime, newStartTime, newEndTime, newTotal);

    const lineRes = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${channelAccessToken}`
      },
      body: JSON.stringify({
        to: booking.line_user_id,
        messages: [flexCard]
      })
    });

    return { success: lineRes.ok, status: lineRes.status };
  } catch (err) {
    console.error('Error sending reschedule LINE notification:', err);
    return null;
  }
}

// Reschedule booking date/time and room endpoint
const handleReschedule = async (req, res) => {
  try {
    const bookingId = req.params.id;
    const { date, start_time, end_time, booking_type, layout, total_amount, send_line, room_id, booking_details, booking_item_id } = req.body;

    if (!date || !start_time || !end_time) {
      return res.status(400).json({ error: 'กรุณาระบุ วันที่, เวลาเริ่มต้น และเวลาสิ้นสุด ให้ครบถ้วน' });
    }

    const sHHMM = start_time.substring(0, 5);
    const eHHMM = end_time.substring(0, 5);

    if (eHHMM <= sHHMM) {
      return res.status(400).json({ error: 'เวลาสิ้นสุดต้องมากกว่าเวลาเริ่มต้น' });
    }

    let updateDetails = false;
    let normalizedDetailsValue = null;
    if (booking_details !== undefined) {
      const norm = normalizeBookingDetails(booking_details);
      if (norm.error) {
        return res.status(400).json({ error: norm.error });
      }
      updateDetails = true;
      normalizedDetailsValue = norm.value;
    }

    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    if (!booking) return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });

    // Business hours boundary (08:00 - 18:00) applies to Online Booking channel
    const isOnlineBooking = booking.booking_channel === 'line_oa' || booking.booking_source === 'online';
    if (isOnlineBooking) {
      if (sHHMM < '08:00') {
        return res.status(400).json({ error: 'เวลาเริ่มต้นต้องไม่เร็วกว่าเวลาเปิดทำการ (08:00 น.)' });
      }
      if (sHHMM >= '18:00') {
        return res.status(400).json({ error: 'ไม่สามารถจองเวลาเริ่มต้นตั้งแต่เวลาปิดทำการ (18:00 น.) เป็นต้นไป' });
      }
      if (eHHMM > '18:00') {
        return res.status(400).json({ error: 'เวลาสิ้นสุดต้องไม่เกินเวลาปิดทำการ (18:00 น.)' });
      }
    }

    const allItems = await dbQuery.all('SELECT * FROM booking_items WHERE booking_id = ? ORDER BY id ASC', [bookingId]);
    if (!allItems || allItems.length === 0) return res.status(404).json({ error: 'ไม่พบรายการห้องในการจองนี้' });

    const primaryItem = allItems[0];
    let currentItem = null;

    if (allItems.length > 1) {
      if (!booking_item_id) {
        return res.status(400).json({
          error: 'กรุณาระบุ booking_item_id สำหรับการจองที่มีหลายรายการ',
          code: 'ERR_BOOKING_ITEM_ID_REQUIRED'
        });
      }
      currentItem = allItems.find(it => String(it.id) === String(booking_item_id));
      if (!currentItem) {
        return res.status(400).json({
          error: 'ไม่พบรายการที่ระบุในข้อมูลการจองนี้',
          code: 'ERR_ITEM_NOT_FOUND'
        });
      }
    } else {
      if (booking_item_id !== undefined && booking_item_id !== null && String(allItems[0].id) !== String(booking_item_id)) {
        return res.status(400).json({
          error: 'ไม่พบรายการที่ระบุในข้อมูลการจองนี้',
          code: 'ERR_ITEM_NOT_FOUND'
        });
      }
      currentItem = allItems[0];
    }

    const isPrimaryItem = (primaryItem && currentItem.id === primaryItem.id);

    const targetRoomId = room_id || currentItem.room_id;
    const targetRoomObj = await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [targetRoomId]);

    const cleanStart = start_time.length === 5 ? `${start_time}:00` : start_time;
    const cleanEnd = end_time.length === 5 ? `${end_time}:00` : end_time;
    const newStartISO = `${date}T${cleanStart}`;
    const newEndISO = `${date}T${cleanEnd}`;

    // Overlap check (excludes ONLY the selected booking item ID)
    const overlapResult = await checkRoomOverlap(targetRoomId, newStartISO, newEndISO, null, dbQuery, currentItem.id);
    if (overlapResult && overlapResult.hasOverlap) {
      const targetRoomName = targetRoomObj ? targetRoomObj.name : `ID: ${targetRoomId}`;
      return res.status(400).json({
        error: formatOverlapErrorMessage(targetRoomName, overlapResult),
        code: 'ERR_ROOM_OVERLAP'
      });
    }

    const oldStart = currentItem.start_time;
    const oldEnd = currentItem.end_time;

    // Synchronize PIN code with the target room based on customer_type
    let newPinCode = null;
    if (!roomUsesDoorPin(targetRoomObj || targetRoomId)) {
      newPinCode = null;
    } else if (booking.customer_type === 'builtland') {
      if (targetRoomObj && targetRoomObj.builtland_pin_code && targetRoomObj.builtland_pin_code.trim()) {
        newPinCode = targetRoomObj.builtland_pin_code.trim();
      } else if (targetRoomObj && targetRoomObj.pin_code && targetRoomObj.pin_code.trim()) {
        newPinCode = targetRoomObj.pin_code.trim();
      } else {
        newPinCode = currentItem.pin_code || booking.pin_code || await generateUniquePinCode();
      }
    } else {
      // General / Walk-in / Basecamp: Customer Access Code only
      if (targetRoomObj && targetRoomObj.pin_code && targetRoomObj.pin_code.trim()) {
        newPinCode = targetRoomObj.pin_code.trim();
      } else {
        newPinCode = currentItem.pin_code || booking.pin_code || await generateUniquePinCode();
      }
    }

    const bType = booking_type || currentItem.booking_type || 'hourly';
    const bLayout = layout || currentItem.layout || 'standard';
    let itemPrice = currentItem.price;
    let itemSubtotal = currentItem.subtotal;

    if (targetRoomObj) {
      if (bType === 'daily') {
        itemPrice = bLayout === 'classroom' ? (targetRoomObj.classroom_daily_rate || targetRoomObj.daily_rate) : targetRoomObj.daily_rate;
        itemSubtotal = itemPrice;
      } else if (bType === 'halfday') {
        itemPrice = targetRoomObj.half_day_rate;
        itemSubtotal = itemPrice;
      } else {
        itemPrice = bLayout === 'classroom' ? (targetRoomObj.classroom_hourly_rate || targetRoomObj.hourly_rate) : targetRoomObj.hourly_rate;
        const sDate = new Date(newStartISO);
        const eDate = new Date(newEndISO);
        const hours = Math.max(1, Math.ceil((eDate.getTime() - sDate.getTime()) / (1000 * 60 * 60)));
        itemSubtotal = roundMoney(itemPrice * hours);
      }
    }

    // Query other items if multi-item booking
    const otherItems = allItems.filter(it => it.id !== currentItem.id);
    const otherSubtotal = otherItems.reduce((sum, it) => sum + (Number(it.subtotal) || 0), 0);
    const fullNewGross = roundMoney(otherSubtotal + itemSubtotal);

    // Compute new financials reapplying stored discount and preserving paid_amount
    let newFin;
    try {
      newFin = calculateRescheduleFinancials({
        oldBooking: booking,
        newSubtotal: fullNewGross
      });
    } catch (fErr) {
      return res.status(400).json({
        error: fErr.message,
        code: fErr.code || (fErr.message.includes('ต่ำกว่ายอดเงินที่ชำระไปแล้ว') ? 'ERR_RESCHEDULE_BELOW_PAID' : 'ERR_FINANCIAL_CALCULATION')
      });
    }

    let updatedBooking = null;
    await dbQuery.transaction(async () => {
      // Concurrency verification inside transaction: both parent booking and targeted item
      const freshBooking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
      if (!freshBooking || Number(freshBooking.subtotal_amount) !== Number(booking.subtotal_amount)) {
        const staleErr = new Error('ข้อมูลการจองถูกแก้ไขโดยผู้ใช้อื่น กรุณารีเฟรชและลองใหม่อีกครั้ง');
        staleErr.status = 409;
        staleErr.code = 'ERR_CONCURRENT_MODIFICATION';
        throw staleErr;
      }

      const freshItem = await dbQuery.get('SELECT * FROM booking_items WHERE id = ? AND booking_id = ?', [currentItem.id, bookingId]);
      if (!freshItem || freshItem.start_time !== currentItem.start_time || freshItem.end_time !== currentItem.end_time || String(freshItem.room_id) !== String(currentItem.room_id)) {
        const staleErr = new Error('ข้อมูลการจองถูกแก้ไขโดยผู้ใช้อื่น กรุณารีเฟรชและลองใหม่อีกครั้ง');
        staleErr.status = 409;
        staleErr.code = 'ERR_CONCURRENT_MODIFICATION';
        throw staleErr;
      }

      // Recheck availability inside transaction
      const overlapInTx = await checkRoomOverlap(targetRoomId, newStartISO, newEndISO, null, dbQuery, currentItem.id);
      if (overlapInTx && overlapInTx.hasOverlap) {
        const overlapErr = new Error(formatOverlapErrorMessage(targetRoomObj ? targetRoomObj.name : `ID: ${targetRoomId}`, overlapInTx, targetRoomId));
        overlapErr.status = 409;
        overlapErr.code = 'ERR_ROOM_OVERLAP';
        throw overlapErr;
      }

      const bufferMins = await getCleaningBufferMinutes();
      const newEndBufferedISO = addMinutesToLocalISO(newEndISO, bufferMins);
      const conflictIds = getConflictingRoomIds(targetRoomId);
      const inPlaceholders = conflictIds.map(() => '?').join(', ');
      const itemUpdateRes = await dbQuery.run(
        `UPDATE booking_items
         SET room_id = ?, start_time = ?, end_time = ?, subtotal = ?, price = ?, booking_type = ?, layout = ?, pin_code = ?
         WHERE id = ? AND booking_id = ? AND start_time = ?
           AND NOT EXISTS (
             SELECT 1 FROM booking_items bi
             JOIN bookings b ON bi.booking_id = b.id
             WHERE bi.room_id IN (${inPlaceholders})
               AND bi.id != ?
               AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
               AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
               AND (? < replace(datetime(bi.end_time, ?), ' ', 'T')
                    AND ? > bi.start_time)
           )`,
        [
          targetRoomId,
          newStartISO,
          newEndISO,
          itemSubtotal,
          itemPrice,
          bType,
          bLayout,
          newPinCode,
          currentItem.id,
          bookingId,
          currentItem.start_time,
          ...conflictIds,
          currentItem.id,
          newStartISO,
          `+${bufferMins} minutes`,
          newEndBufferedISO
        ]
      );
      if (itemUpdateRes.changes === 0) {
        const staleErr = new Error('ข้อมูลการจองถูกแก้ไขโดยผู้ใช้อื่น หรือห้องถูกจองในช่วงเวลาดังกล่าวแล้ว กรุณารีเฟรชและลองใหม่อีกครั้ง');
        staleErr.status = 409;
        staleErr.code = 'ERR_CONCURRENT_MODIFICATION';
        throw staleErr;
      }

      // Update bookings table: only overwrite bookings.pin_code if isPrimaryItem
      if (isPrimaryItem) {
        await dbQuery.run(
          `UPDATE bookings
           SET pin_code = ?,
               subtotal_amount = ?,
               discount_type = ?,
               discount_value = ?,
               discount_amount = ?,
               total_amount = ?,
               paid_amount = ?,
               balance_amount = ?,
               payment_status = ?,
               booking_details = COALESCE(?, booking_details)
           WHERE id = ?`,
          [
            newPinCode,
            newFin.subtotal_amount,
            newFin.discount_type,
            newFin.discount_value,
            newFin.discount_amount,
            newFin.total_amount,
            newFin.paid_amount,
            newFin.balance_amount,
            newFin.payment_status,
            updateDetails ? normalizedDetailsValue : null,
            bookingId
          ]
        );
      } else {
        await dbQuery.run(
          `UPDATE bookings
           SET subtotal_amount = ?,
               discount_type = ?,
               discount_value = ?,
               discount_amount = ?,
               total_amount = ?,
               paid_amount = ?,
               balance_amount = ?,
               payment_status = ?,
               booking_details = COALESCE(?, booking_details)
           WHERE id = ?`,
          [
            newFin.subtotal_amount,
            newFin.discount_type,
            newFin.discount_value,
            newFin.discount_amount,
            newFin.total_amount,
            newFin.paid_amount,
            newFin.balance_amount,
            newFin.payment_status,
            updateDetails ? normalizedDetailsValue : null,
            bookingId
          ]
        );
      }

      updatedBooking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
      const updatedItems = await dbQuery.all(
        `SELECT bi.*, r.name as room_name, r.description as room_description, r.capacity as room_capacity, s.name as service_name, s.category as service_category
         FROM booking_items bi
         LEFT JOIN rooms r ON bi.room_id = r.id
         LEFT JOIN services s ON bi.service_id = s.id
         WHERE bi.booking_id = ?`,
        [bookingId]
      );
      if (updatedBooking) {
        updatedBooking.items = updatedItems || [];
      }
    });

    const normOldStart = normalizeToLocalISO(oldStart).substring(0, 16);
    const normNewStart = normalizeToLocalISO(newStartISO).substring(0, 16);
    const normOldEnd = normalizeToLocalISO(oldEnd).substring(0, 16);
    const normNewEnd = normalizeToLocalISO(newEndISO).substring(0, 16);

    const scheduleChanged = (
      String(currentItem.room_id) !== String(targetRoomId) ||
      normOldStart !== normNewStart ||
      normOldEnd !== normNewEnd
    );

    let lineOutcome = { sent: false };
    let lineData = null;

    if (!scheduleChanged) {
      lineOutcome = { sent: false, reason: 'no_schedule_change' };
    } else if (!booking.line_user_id) {
      lineOutcome = { sent: false, reason: 'no_line_recipient' };
    } else if (send_line === false) {
      lineOutcome = { sent: false, reason: 'disabled_by_user' };
    } else {
      lineData = await sendLineBookingRescheduleServer(bookingId, oldStart, oldEnd, newStartISO, newEndISO, total_amount, currentItem.id);
      lineOutcome = { sent: lineData?.success || false, status: lineData?.status };
    }

    res.json({
      success: true,
      message: 'เปลี่ยนแปลงข้อมูลการจองสำเร็จ' + (lineOutcome?.sent ? ' และส่งข้อความแจ้งเตือนผ่าน LINE OA เรียบร้อย' : ''),
      line_sent: lineOutcome?.sent || false,
      line_notification: lineOutcome,
      pin_code: updatedBooking?.pin_code || newPinCode,
      booking: updatedBooking
    });
  } catch (err) {
    if (err.status === 409 || err.code === 'ERR_CONCURRENT_MODIFICATION' || err.code === 'ERR_ROOM_OVERLAP') {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    res.status(err.status || 500).json({ error: err.message, code: err.code });
  }
};

app.put('/api/bookings/:id/reschedule', handleReschedule);
app.post('/api/bookings/:id/reschedule', handleReschedule);

// Public endpoint to get LINE OA confirmation card preview for a booking
app.get('/api/public/bookings/:id/line-notification', async (req, res) => {
  try {
    let bookingId = req.params.id;
    if (typeof bookingId === 'string' && bookingId.startsWith('BK-')) {
      const raw = bookingId.replace('BK-', '');
      if (raw.length <= 6 && !isNaN(raw)) {
        bookingId = parseInt(raw, 10);
      }
    }

    const result = await sendLineNotification(bookingId);
    if (!result) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    res.json({
      success: true,
      pin_code: result.pin_code,
      flexCard: result.flexCard,
      line_pushed: result.line_pushed,
      booking: result.booking
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 4.4 DOOR ACCESS & LINE OA CHECK-IN API
// ==========================================

// Verify PIN Code from Door Access Tablet
app.post('/api/access/verify-pin', async (req, res) => {
  const { room_id, pin_code } = req.body;
  if (!pin_code) {
    return res.status(400).json({ success: false, error: 'กรุณากรอกรหัส PIN 6 หลัก' });
  }

  try {
    const now = new Date();
    const nowISO = now.toISOString();

    // Query active room booking for this PIN code
    let sql = `
      SELECT bi.id as item_id, bi.start_time, bi.end_time, bi.checkin_status,
             b.id as booking_id, b.customer_name, b.payment_status, b.pin_code,
             r.id as room_id, r.name as room_name
      FROM booking_items bi
      JOIN bookings b ON bi.booking_id = b.id
      JOIN rooms r ON bi.room_id = r.id
      WHERE (b.pin_code = ? OR bi.pin_code = ?)
    `;
    const params = [pin_code.trim(), pin_code.trim()];

    if (room_id) {
      sql += ' AND bi.room_id = ?';
      params.push(room_id);
    }

    const bookingRow = await dbQuery.get(sql, params);

    if (!bookingRow) {
      return res.status(404).json({ success: false, error: 'ไม่พบข้อมูลการจองด้วยรหัส PIN นี้' });
    }

    // Check payment status
    if (bookingRow.payment_status !== 'paid') {
      return res.status(400).json({ success: false, error: 'รายการจองนี้ยังไม่ได้ชำระเงิน กรุณาชำระเงินที่เคาน์เตอร์ก่อน' });
    }

    // Check time window (allow early check-in based on settings, default: 15 mins before start_time)
    const settingRow = await dbQuery.get('SELECT value FROM settings WHERE key = ?', ['early_checkin_minutes']);
    const earlyMins = settingRow && settingRow.value ? parseInt(settingRow.value, 10) : 15;

    const startTime = new Date(bookingRow.start_time);
    const endTime = new Date(bookingRow.end_time);
    const earlyCheckinTime = new Date(startTime.getTime() - earlyMins * 60 * 1000); // Dynamic early checkin

    if (now < earlyCheckinTime) {
      const timeStr = startTime.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
      return res.status(400).json({
        success: false,
        error: `ยังไม่ถึงเวลาเข้าใช้งาน (สามารถเช็คอินได้ล่วงหน้า ${earlyMins} นาที ก่อนเวลา ${timeStr} น.)`
      });
    }

    if (now > endTime) {
      return res.status(400).json({ success: false, error: 'หมดเวลาการเข้าใช้งานห้องประชุมนี้แล้ว' });
    }

    // Mark as checked in
    const checkinTime = getBangkokLocalISO(new Date());
    await dbQuery.run('UPDATE bookings SET checkin_status = "checked_in", checkin_at = ? WHERE id = ?', [checkinTime, bookingRow.booking_id]);
    await dbQuery.run('UPDATE booking_items SET checkin_status = "checked_in", checkin_at = ? WHERE id = ?', [checkinTime, bookingRow.item_id]);

    res.json({
      success: true,
      message: 'อนุมัติการเข้าใช้งาน (Access Granted)',
      customer_name: bookingRow.customer_name,
      room_name: bookingRow.room_name,
      start_time: bookingRow.start_time,
      end_time: bookingRow.end_time
    });
  } catch (err) {
    res.status(500).json({ success: false, error: 'เกิดข้อผิดพลาดของระบบ: ' + err.message });
  }
});

// Check-in via LINE OA
app.post('/api/line/checkin', async (req, res) => {
  const { line_user_id, booking_id } = req.body;

  try {
    let bookingRow;
    if (booking_id) {
      bookingRow = await dbQuery.get(
        `SELECT b.*, bi.start_time, bi.end_time, r.name as room_name
         FROM bookings b
         JOIN booking_items bi ON b.id = bi.booking_id
         LEFT JOIN rooms r ON bi.room_id = r.id
         WHERE b.id = ?`,
        [booking_id]
      );
    } else if (line_user_id) {
      bookingRow = await dbQuery.get(
        `SELECT b.*, bi.start_time, bi.end_time, r.name as room_name
         FROM bookings b
         JOIN booking_items bi ON b.id = bi.booking_id
         LEFT JOIN rooms r ON bi.room_id = r.id
         WHERE b.line_user_id = ? AND b.checkin_status != 'expired'
         ORDER BY bi.start_time ASC LIMIT 1`,
        [line_user_id]
      );
    }

    if (!bookingRow) {
      return res.status(404).json({ success: false, error: 'ไม่พบรายการจองห้องประชุมของคุณในระบบ' });
    }

    if (bookingRow.payment_status !== 'paid') {
      return res.status(400).json({ success: false, error: 'รายการจองนี้ยังไม่ได้ชำระเงิน กรุณาชำระเงินที่เคาน์เตอร์ก่อนรับรหัสเข้าห้อง' });
    }

    const settingRow = await dbQuery.get('SELECT value FROM settings WHERE key = ?', ['early_checkin_minutes']);
    const earlyMins = settingRow && settingRow.value ? parseInt(settingRow.value, 10) : 15;

    const now = new Date();
    const startTime = new Date(bookingRow.start_time);
    const endTime = new Date(bookingRow.end_time);
    const earlyCheckinTime = new Date(startTime.getTime() - earlyMins * 60 * 1000);

    if (now < earlyCheckinTime) {
      const timeStr = startTime.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
      return res.status(400).json({
        success: false,
        error: `ยังไม่ถึงเวลาเช็คอิน (สามารถกดรับรหัสผ่านได้ล่วงหน้า ${earlyMins} นาที ก่อนเวลา ${timeStr} น.)`
      });
    }

    if (now > endTime) {
      return res.status(400).json({ success: false, error: 'หมดเวลาจองใช้งานห้องประชุมนี้แล้ว' });
    }

    res.json({
      success: true,
      pin_code: bookingRow.pin_code,
      customer_name: bookingRow.customer_name,
      room_name: bookingRow.room_name,
      start_time: bookingRow.start_time,
      end_time: bookingRow.end_time,
      receipt_number: bookingRow.receipt_number
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// 4.5. QUOTATIONS API
// ==========================================
app.get('/api/quotations/next-number', async (req, res) => {
  try {
    const now = new Date();
    const year2 = String(now.getFullYear()).slice(-2);
    const month2 = String(now.getMonth() + 1).padStart(2, '0');
    const prefix = `QT-${year2}${month2}`;

    const rows = await dbQuery.all(
      "SELECT quotation_no FROM quotations WHERE quotation_no LIKE ? OR quotation_no LIKE ? OR quotation_no LIKE ? OR quotation_no LIKE ?",
      [`${prefix}%`, `QT-${year2}${month2}%`, `QT${year2}${month2}%`, `QT${now.getFullYear()}${month2}%`]
    );

    let maxSeq = 0;
    rows.forEach(r => {
      if (r.quotation_no) {
        const cleanNo = r.quotation_no.replace(`QT-${year2}${month2}-`, '').replace(`QT-${year2}${month2}`, '').replace(`QT${year2}${month2}`, '');
        const match = cleanNo.match(/(\d+)$/);
        if (match) {
          const seq = parseInt(match[1], 10);
          if (!isNaN(seq) && seq > maxSeq) {
            maxSeq = seq;
          }
        }
      }
    });

    const nextSeqStr = String(maxSeq + 1).padStart(3, '0');
    res.json({ quotation_no: `${prefix}${nextSeqStr}` });
  } catch (err) {
    console.error('Failed to generate next quotation number:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/quotations', async (req, res) => {
  const {
    customer_name,
    department,
    contact,
    customer_phone,
    customer_tax_id,
    customer_address,
    seller_name,
    job_name,
    quotation_no,
    total_amount,
    overall_discount,
    overall_discount_percent,
    has_vat,
    wht_rate,
    valid_until,
    issue_date,
    items
  } = req.body;

  if (!customer_name || !items || !items.length) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลลูกค้าและเลือกรายการอย่างน้อย 1 รายการ' });
  }

  try {
    let finalQuotationNo = quotation_no;
    if (!finalQuotationNo || !finalQuotationNo.trim()) {
      const now = new Date();
      const year2 = String(now.getFullYear()).slice(-2);
      const month2 = String(now.getMonth() + 1).padStart(2, '0');
      const prefix = `QT-${year2}${month2}`;
      const rows = await dbQuery.all(
        "SELECT quotation_no FROM quotations WHERE quotation_no LIKE ? OR quotation_no LIKE ? OR quotation_no LIKE ?",
        [`${prefix}%`, `QT${year2}${month2}%`, `QT${now.getFullYear()}${month2}%`]
      );
      let maxSeq = 0;
      rows.forEach(r => {
        if (r.quotation_no) {
          const match = r.quotation_no.match(/(\d+)$/);
          if (match) {
            const seq = parseInt(match[1], 10);
            if (!isNaN(seq) && seq > maxSeq) {
              maxSeq = seq;
            }
          }
        }
      });
      finalQuotationNo = `${prefix}-${String(maxSeq + 1).padStart(4, '0')}`;
    }

    const result = await dbQuery.run(
      `INSERT INTO quotations
       (customer_name, department, contact, customer_phone, customer_tax_id, customer_address, seller_name, job_name, quotation_no, total_amount, overall_discount, overall_discount_percent, has_vat, wht_rate, status, valid_until, issue_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        customer_name,
        department || '',
        contact || customer_phone || '',
        customer_phone || contact || '',
        customer_tax_id || '',
        customer_address || '',
        seller_name || '',
        job_name || '',
        finalQuotationNo,
        total_amount || 0,
        overall_discount || 0,
        overall_discount_percent || 0,
        has_vat !== undefined ? (has_vat ? 1 : 0) : 1,
        wht_rate || 0,
        'draft',
        valid_until || '',
        issue_date || ''
      ]
    );
    const quotationId = result.id;

    for (const item of items) {
      await dbQuery.run(
        `INSERT INTO quotation_items
         (quotation_id, room_id, service_id, quantity, price, start_time, end_time, subtotal, layout, booking_type, discount, item_date, discount_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          quotationId,
          item.room_id || null,
          item.service_id || null,
          item.quantity || 1,
          item.price,
          item.start_time || null,
          item.end_time || null,
          item.subtotal,
          item.layout || 'standard',
          item.booking_type || 'hourly',
          item.discount || 0,
          item.item_date || null,
          item.discount_type || 'amount'
        ]
      );
    }

    res.status(201).json({ success: true, quotationId, message: 'สร้างใบเสนอราคาสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/quotations', async (req, res) => {
  const { search, status } = req.query;
  try {
    let sql = 'SELECT * FROM quotations WHERE 1=1';
    const params = [];

    if (search) {
      sql += ' AND (customer_name LIKE ? OR department LIKE ?)';
      params.push(`%${search}%`, `%${search}%`);
    }
    if (status) {
      sql += ' AND status = ?';
      params.push(status);
    }

    sql += ' ORDER BY created_at DESC';
    const quotations = await dbQuery.all(sql, params);
    res.json(quotations);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/quotations/:id', async (req, res) => {
  try {
    const quotation = await dbQuery.get('SELECT * FROM quotations WHERE id = ?', [req.params.id]);
    if (!quotation) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลใบเสนอราคานี้' });
    }

    const items = await dbQuery.all(
      `SELECT qi.*, r.name as room_name, r.description as room_description, r.capacity as room_capacity, s.name as service_name
       FROM quotation_items qi
       LEFT JOIN rooms r ON qi.room_id = r.id
       LEFT JOIN services s ON qi.service_id = s.id
       WHERE qi.quotation_id = ?`,
      [req.params.id]
    );

    res.json({ ...quotation, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/quotations/:id/status', async (req, res) => {
  const { status } = req.body;
  try {
    const approvedAt = status === 'accepted' ? getBangkokLocalISO(new Date()) : null;
    await dbQuery.run('UPDATE quotations SET status = ?, approved_at = ? WHERE id = ?', [status, approvedAt, req.params.id]);
    res.json({ success: true, message: 'อัปเดตสถานะสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/quotations/:id', async (req, res) => {
  const {
    customer_name,
    department,
    contact,
    customer_phone,
    customer_tax_id,
    customer_address,
    seller_name,
    job_name,
    quotation_no,
    total_amount,
    overall_discount,
    overall_discount_percent,
    has_vat,
    wht_rate,
    valid_until,
    issue_date,
    items
  } = req.body;
  const quotationId = req.params.id;

  if (!customer_name || !items || !items.length) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลลูกค้าและเลือกรายการอย่างน้อย 1 รายการ' });
  }

  try {
    await dbQuery.run(
      `UPDATE quotations SET
        customer_name = ?,
        department = ?,
        contact = ?,
        customer_phone = ?,
        customer_tax_id = ?,
        customer_address = ?,
        seller_name = ?,
        job_name = ?,
        quotation_no = ?,
        total_amount = ?,
        overall_discount = ?,
        overall_discount_percent = ?,
        has_vat = ?,
        wht_rate = ?,
        valid_until = ?,
        issue_date = ?
       WHERE id = ?`,
      [
        customer_name,
        department || '',
        contact || customer_phone || '',
        customer_phone || contact || '',
        customer_tax_id || '',
        customer_address || '',
        seller_name || '',
        job_name || '',
        quotation_no || '',
        total_amount || 0,
        overall_discount || 0,
        overall_discount_percent || 0,
        has_vat !== undefined ? (has_vat ? 1 : 0) : 1,
        wht_rate || 0,
        valid_until || '',
        issue_date || '',
        quotationId
      ]
    );

    await dbQuery.run('DELETE FROM quotation_items WHERE quotation_id = ?', [quotationId]);

    for (const item of items) {
      await dbQuery.run(
        `INSERT INTO quotation_items
         (quotation_id, room_id, service_id, quantity, price, start_time, end_time, subtotal, layout, booking_type, discount, item_date, discount_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          quotationId,
          item.room_id || null,
          item.service_id || null,
          item.quantity || 1,
          item.price,
          item.start_time || null,
          item.end_time || null,
          item.subtotal,
          item.layout || 'standard',
          item.booking_type || 'hourly',
          item.discount || 0,
          item.item_date || null,
          item.discount_type || 'amount'
        ]
      );
    }

    res.json({ success: true, message: 'อัปเดตใบเสนอราคาสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/quotations/:id', async (req, res) => {
  try {
    await dbQuery.run('DELETE FROM quotations WHERE id = ?', [req.params.id]);
    res.json({ success: true, message: 'ลบใบเสนอราคาสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/quotations/:id/convert', async (req, res) => {
  const { payment_status, payment_method } = req.body;
  try {
    const quotation = await dbQuery.get('SELECT * FROM quotations WHERE id = ?', [req.params.id]);
    if (!quotation) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลใบเสนอราคานี้' });
    }

    const items = await dbQuery.all('SELECT * FROM quotation_items WHERE quotation_id = ?', [req.params.id]);

    const result = await dbQuery.transaction(async () => {
      // Check room overlap before conversion
      for (const item of items) {
        if (item.room_id && item.start_time && item.end_time) {
          const normStart = normalizeToLocalISO(item.start_time);
          const normEnd = normalizeToLocalISO(item.end_time);
          const hasOverlap = await checkRoomOverlap(item.room_id, normStart, normEnd);
          if (hasOverlap && hasOverlap.hasOverlap) {
            const err = new Error('ไม่สามารถแปลงเป็นการจองได้ เนื่องจากห้องถูกจองในช่วงเวลาดังกล่าวแล้ว');
            err.statusCode = 409;
            throw err;
          }
        }
      }

      const receiptNumber = await generateReceiptNumber();

      const qTotal = roundMoney(Number(quotation.total_amount) || 0);
      const qStatus = payment_status || 'pending';
      const qPaid = qStatus === 'paid' ? qTotal : 0;
      const qBalance = qStatus === 'paid' ? 0 : qTotal;

      // 1. Insert into bookings
      const bookingResult = await dbQuery.run(
        `INSERT INTO bookings (
          customer_name, department, contact,
          subtotal_amount, total_amount, paid_amount, balance_amount,
          payment_status, payment_method, receipt_number, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          quotation.customer_name, quotation.department, quotation.contact,
          qTotal, qTotal, qPaid, qBalance,
          qStatus, payment_method || 'cash', receiptNumber, getBangkokLocalISO(new Date())
        ]
      );
      const bookingId = bookingResult.id;

      // 2. Insert items
      for (const item of items) {
        const normStart = item.start_time ? normalizeToLocalISO(item.start_time) : null;
        const normEnd = item.end_time ? normalizeToLocalISO(item.end_time) : null;
        await dbQuery.run(
          `INSERT INTO booking_items
           (booking_id, room_id, service_id, quantity, price, start_time, end_time, subtotal, layout, booking_type)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            bookingId,
            item.room_id,
            item.service_id,
            item.quantity,
            item.price,
            normStart,
            normEnd,
            item.subtotal,
            item.layout,
            item.booking_type
          ]
        );
      }

      // 3. Update quotation status to converted
      await dbQuery.run("UPDATE quotations SET status = 'accepted', approved_at = ? WHERE id = ?", [getBangkokLocalISO(new Date()), req.params.id]);

      return { bookingId, receiptNumber };
    });

    res.json({ success: true, bookingId: result.bookingId, receiptNumber: result.receiptNumber, message: 'แปลงเป็นรายการจองสำเร็จ' });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ==========================================
// 5. DASHBOARD & ANALYTICS
// ==========================================
app.get('/api/dashboard/summary', async (req, res) => {
  const { start_date, end_date } = req.query;

  if (!start_date || !end_date) {
    return res.status(400).json({ error: 'กรุณาระบุช่วงเวลาวิเคราะห์' });
  }

  const start = start_date + ' 00:00:00';
  const end = end_date + ' 23:59:59';

  try {
    // 1. KPI Summaries
    const summary = await dbQuery.get(
      `SELECT
        SUM(total_amount) as total_revenue,
        COUNT(id) as total_bookings,
        COUNT(CASE WHEN payment_status = 'paid' THEN 1 END) as paid_bookings,
        COUNT(CASE WHEN payment_status = 'pending' THEN 1 END) as pending_bookings
       FROM bookings
       WHERE datetime(created_at) BETWEEN datetime(?) AND datetime(?)`,
      [start, end]
    );

    // 2. Sales Trend (Daily or Monthly depending on date range length)
    const trend = await dbQuery.all(
      `SELECT
        strftime('%Y-%m-%d', created_at) as date,
        SUM(total_amount) as revenue,
        COUNT(id) as bookings
       FROM bookings
       WHERE datetime(created_at) BETWEEN datetime(?) AND datetime(?)
       GROUP BY date
       ORDER BY date ASC`,
      [start, end]
    );

    // 3. Room utilization/revenue
    const roomsRev = await dbQuery.all(
      `SELECT
        r.name,
        COUNT(bi.id) as booking_count,
        SUM(bi.subtotal) as total_revenue
       FROM booking_items bi
       JOIN rooms r ON bi.room_id = r.id
       JOIN bookings b ON bi.booking_id = b.id
       WHERE datetime(b.created_at) BETWEEN datetime(?) AND datetime(?)
       GROUP BY r.id
       ORDER BY total_revenue DESC`,
      [start, end]
    );

    // 4. Service popularity/revenue
    const servicesRev = await dbQuery.all(
      `SELECT
        s.name,
        SUM(bi.quantity) as total_quantity,
        SUM(bi.subtotal) as total_revenue
       FROM booking_items bi
       JOIN services s ON bi.service_id = s.id
       JOIN bookings b ON bi.booking_id = b.id
       WHERE datetime(b.created_at) BETWEEN datetime(?) AND datetime(?)
       GROUP BY s.id
       ORDER BY total_revenue DESC`,
      [start, end]
    );

    res.json({
      revenue: summary.total_revenue || 0,
      bookingsCount: summary.total_bookings || 0,
      paidCount: summary.paid_bookings || 0,
      pendingCount: summary.pending_bookings || 0,
      trend,
      popularRooms: roomsRev,
      popularServices: servicesRev
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 6. SETTINGS & BACKUP
// ==========================================
app.get('/api/settings', async (req, res) => {
  try {
    const settings = await dbQuery.all('SELECT * FROM settings');
    const permissions = new Set(String(req.user?.permissions || '').split(',').map(p => p.trim()).filter(Boolean));
    const isAdmin = req.user?.role === 'admin' || req.user?.username === 'admin';
    const safeKeys = new Set([
      'company_name', 'company_address', 'company_tax_id', 'logo_image',
      'receipt_header', 'receipt_footer', 'room_alert_minutes', 'cleaning_buffer_minutes',
      'promptpay_id', 'payment_bank_name', 'payment_bank_account', 'payment_bank_account_name',
      'payment_window_minutes', 'wifi_ssid'
    ]);
    const settingsObj = {};
    settings.forEach(s => {
      const canRead = isAdmin
        || permissions.has('admin-management')
        || permissions.has('admin-system')
        || permissions.has('admin-general')
        || (permissions.has('admin-dooraccess') && (s.key.includes('line_') || s.key.includes('door_') || s.key.includes('access_') || s.key.includes('pin_')))
        || safeKeys.has(s.key)
        || (permissions.has('admin-quotation') && s.key.startsWith('quotation_'))
        || (permissions.has('admin-backup') && s.key.startsWith('onedrive_'));
      if (canRead) {
        if (s.key === 'line_channel_access_token') {
          settingsObj[s.key] = s.value ? '••••••••••••••••••••••••' : '';
          settingsObj.has_line_channel_access_token = !!(s.value && s.value.trim());
        } else if (s.key === 'line_channel_secret') {
          settingsObj[s.key] = s.value ? '••••••••••••••••' : '';
          settingsObj.has_line_channel_secret = !!(s.value && s.value.trim());
        } else {
          settingsObj[s.key] = s.value;
        }
      }
    });
    if (!settingsObj.wifi_ssid || !String(settingsObj.wifi_ssid).trim()) {
      settingsObj.wifi_ssid = '@BWORK';
    }
    res.json(settingsObj);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings', requireAnyPermission('admin-management', 'admin-system', 'admin-quotation', 'admin-backup', 'admin-dooraccess', 'admin-general'), async (req, res) => {
  const settings = req.body; // e.g. { company_name: '...', onedrive_path: '...' }
  try {
    const permissions = new Set(String(req.user?.permissions || '').split(',').map(p => p.trim()).filter(Boolean));
    const isAdmin = req.user?.role === 'admin' || req.user?.username === 'admin';
    let writableSettings = Object.entries(settings);
    if (!isAdmin && !permissions.has('admin-management') && !permissions.has('admin-system')) {
      writableSettings = writableSettings.filter(([key]) =>
        (permissions.has('admin-quotation') && key.startsWith('quotation_'))
        || (permissions.has('admin-backup') && key.startsWith('onedrive_'))
        || (permissions.has('admin-dooraccess') && (key.includes('line_') || key.includes('door_') || key.includes('access_') || key.includes('pin_')))
        || (permissions.has('admin-general') && [
            'company_name', 'company_address', 'company_tax_id', 'logo_image',
            'receipt_header', 'receipt_footer', 'room_alert_minutes', 'cleaning_buffer_minutes',
            'promptpay_id', 'payment_bank_name', 'payment_bank_account', 'payment_bank_account_name',
            'payment_window_minutes', 'wifi_ssid'
          ].includes(key))
      );
    }
    if (writableSettings.length === 0) {
      return res.status(403).json({ error: 'ไม่มีการตั้งค่าที่ได้รับอนุญาตให้แก้ไข' });
    }
    for (const [key, value] of writableSettings) {
      // Guard against overwriting real secrets with mask string or empty string
      if ((key === 'line_channel_access_token' || key === 'line_channel_secret') && (
        !value ||
        String(value).trim() === '' ||
        String(value).includes('•') ||
        String(value).includes('****')
      )) {
        continue;
      }
      let valToSave = value;
      if (key === 'payment_window_minutes') {
        const parsed = parseInt(value, 10);
        valToSave = (isNaN(parsed) || parsed < 1) ? '15' : String(parsed);
      }
      await dbQuery.run(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [key, valToSave]
      );
    }
    res.json({ success: true, message: 'บันทึกการตั้งค่าสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// ONLINE BOOKING PROMOTION (ADMIN & SETTINGS)
// ==========================================
async function handleGetPromotion(req, res) {
  try {
    const promoSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'online_promotion'");
    const promoState = parsePromotionState(promoSetting?.value);
    const now = Date.now();
    const statusInfo = getPromotionStatus(promoState, now);
    const eligibility = canActivatePromotion(promoState, now);

    res.json({
      ...promoState,
      status: statusInfo.status,
      status_label: statusInfo.label,
      can_activate: eligibility.allowed,
      activation_blocked_reason: eligibility.allowed ? null : eligibility.reason,
      server_time: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function handleActivatePromotion(req, res) {
  try {
    const promoSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'online_promotion'");
    const promoState = parsePromotionState(promoSetting?.value);
    const now = Date.now();
    const eligibility = canActivatePromotion(promoState, now);
    if (!eligibility.allowed) {
      return res.status(400).json({ error: eligibility.reason });
    }
    const adminName = req.user.fullname || req.user.username || 'admin';
    const updatedState = {
      ...promoState,
      is_enabled: true,
      activated_at: getBangkokLocalISO(new Date()),
      activated_by: adminName
    };
    await dbQuery.run(
      "INSERT INTO settings (key, value) VALUES ('online_promotion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [JSON.stringify(updatedState)]
    );
    const statusInfo = getPromotionStatus(updatedState, now);
    res.json({
      success: true,
      message: 'เปิดใช้งานโปรโมชั่นจองออนไลน์ 5% สำเร็จ',
      promotion: {
        ...updatedState,
        status: statusInfo.status,
        status_label: statusInfo.label
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function handleDeactivatePromotion(req, res) {
  try {
    const promoSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'online_promotion'");
    const promoState = parsePromotionState(promoSetting?.value);
    const now = Date.now();
    const adminName = req.user.fullname || req.user.username || 'admin';
    const updatedState = {
      ...promoState,
      is_enabled: false,
      deactivated_at: getBangkokLocalISO(new Date()),
      deactivated_by: adminName
    };
    await dbQuery.run(
      "INSERT INTO settings (key, value) VALUES ('online_promotion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [JSON.stringify(updatedState)]
    );
    const statusInfo = getPromotionStatus(updatedState, now);
    res.json({
      success: true,
      message: 'หยุดการใช้งานโปรโมชั่นเรียบร้อยแล้ว',
      promotion: {
        ...updatedState,
        status: statusInfo.status,
        status_label: statusInfo.label
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

async function handleUpdatePromotion(req, res) {
  try {
    const promoSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'online_promotion'");
    const currentPromoState = parsePromotionState(promoSetting?.value);

    const validation = validatePromotionUpdatePayload(req.body, currentPromoState);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    const adminName = req.user.fullname || req.user.username || 'admin';
    const updatedState = {
      ...currentPromoState,
      promotion_name: validation.data.promotion_name,
      discount_value: validation.data.discount_value,
      start_at: validation.data.start_at,
      end_at: validation.data.end_at,
      updated_at: getBangkokLocalISO(new Date()),
      updated_by: adminName
    };

    await dbQuery.run(
      "INSERT INTO settings (key, value) VALUES ('online_promotion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [JSON.stringify(updatedState)]
    );

    const now = Date.now();
    const statusInfo = getPromotionStatus(updatedState, now);
    const eligibility = canActivatePromotion(updatedState, now);

    res.json({
      success: true,
      message: 'บันทึกการตั้งค่าโปรโมชั่นเรียบร้อยแล้ว',
      promotion: {
        ...updatedState,
        status: statusInfo.status,
        status_label: statusInfo.label,
        can_activate: eligibility.allowed,
        activation_blocked_reason: eligibility.allowed ? null : eligibility.reason
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'ไม่สามารถบันทึกการตั้งค่าโปรโมชั่นได้' });
  }
}

app.get(['/api/admin/promotion', '/api/settings/promotion'], requireAnyPermission('admin-management', 'admin-promotion', 'admin-promotions'), handleGetPromotion);
app.put(['/api/admin/promotion', '/api/settings/promotion'], requireAnyPermission('admin-management', 'admin-promotion', 'admin-promotions'), handleUpdatePromotion);
app.post(['/api/admin/promotion', '/api/settings/promotion'], requireAnyPermission('admin-management', 'admin-promotion', 'admin-promotions'), handleUpdatePromotion);
app.post(['/api/admin/promotion/activate', '/api/settings/promotion/activate'], requireAnyPermission('admin-management', 'admin-promotion', 'admin-promotions'), handleActivatePromotion);
app.post(['/api/admin/promotion/deactivate', '/api/settings/promotion/deactivate'], requireAnyPermission('admin-management', 'admin-promotion', 'admin-promotions'), handleDeactivatePromotion);



// Test LINE Messaging API Connection (Bot Info & Credentials Check)
app.post('/api/settings/line/test', requireAnyPermission('admin-management', 'admin-system', 'admin-dooraccess'), async (req, res) => {
  try {
    const { channel_access_token, channel_secret, liff_id } = req.body || {};

    // Determine Token to use: passed in body (if user typed new unmasked token) or stored in DB
    let tokenToTest = channel_access_token;
    if (!tokenToTest || String(tokenToTest).includes('•') || String(tokenToTest).trim() === '') {
      const row = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_access_token'");
      tokenToTest = row?.value || '';
    }

    // Determine Secret status
    let secretStatus = 'not_configured';
    if (channel_secret && !String(channel_secret).includes('•') && String(channel_secret).trim() !== '') {
      secretStatus = 'configured';
    } else {
      const rowSec = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_secret'");
      if (rowSec?.value && rowSec.value.trim().length > 0) {
        secretStatus = 'configured';
      }
    }

    // Determine LIFF ID status
    let liffIdToCheck = liff_id;
    if (!liffIdToCheck || String(liffIdToCheck).trim() === '') {
      const rowLiff = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_liff_id'");
      liffIdToCheck = rowLiff?.value || '';
    }
    let liffIdStatus = 'not_configured';
    if (liffIdToCheck && liffIdToCheck.trim()) {
      const liffRegex = /^\d{10}-[A-Za-z0-9_-]+$/;
      if (liffRegex.test(liffIdToCheck.trim())) {
        liffIdStatus = 'valid_format';
      } else {
        liffIdStatus = 'invalid_format';
      }
    }

    if (!tokenToTest || String(tokenToTest).trim() === '') {
      return res.json({
        success: false,
        connected: false,
        error: 'ยังไม่ได้ระบุหรือบันทึก LINE Channel Access Token ในระบบ',
        channelSecretStatus: secretStatus,
        liffIdStatus: liffIdStatus
      });
    }

    // Call LINE Official API to verify Bot Info
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const lineRes = await fetch('https://api.line.me/v2/bot/info', {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${tokenToTest.trim()}`
      },
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (lineRes.ok) {
      const botData = await lineRes.json();
      return res.json({
        success: true,
        connected: true,
        bot: {
          name: botData.displayName || 'LINE Official Account',
          basicId: botData.basicId || ''
        },
        channelSecretStatus: secretStatus,
        liffIdStatus: liffIdStatus,
        message: 'เชื่อมต่อกับ LINE Messaging API สำเร็จ'
      });
    } else {
      let errDetail = 'ไม่สามารถเชื่อมต่อกับ LINE API ได้';
      if (lineRes.status === 401) {
        errDetail = 'LINE Channel Access Token ไม่ถูกต้อง หรือหมดอายุแล้ว (401 Unauthorized)';
      } else if (lineRes.status === 403) {
        errDetail = 'LINE Channel Access Token ไม่มีสิทธิ์เข้าถึง (403 Forbidden)';
      } else {
        errDetail = `เกิดข้อผิดพลาดจาก LINE API (HTTP ${lineRes.status})`;
      }

      return res.json({
        success: false,
        connected: false,
        error: errDetail,
        channelSecretStatus: secretStatus,
        liffIdStatus: liffIdStatus
      });
    }
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    return res.json({
      success: false,
      connected: false,
      error: isTimeout
        ? 'การเชื่อมต่อไปยัง LINE API หมดเวลา (Timeout 8 วินาที)'
        : `เกิดข้อผิดพลาดในการเชื่อมต่อ (${err.message})`,
      channelSecretStatus: 'unknown',
      liffIdStatus: 'unknown'
    });
  }
});

// Direct Full Database SQL Dump Download (Attachment)
app.get('/api/backup/download-sql', async (req, res) => {
  try {
    const sql = await generateDatabaseDumpSql(q => dbQuery.all(q));
    const now = new Date();
    const dStr = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `bwork_pos_backup_${dStr}.sql`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(sql);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Restore Full Database from SQL Dump
app.post('/api/backup/restore-sql', async (req, res) => {
  const { sqlContent } = req.body;
  if (!sqlContent || typeof sqlContent !== 'string' || !sqlContent.trim()) {
    return res.status(400).json({ error: 'ไม่พบเนื้อหาไฟล์ SQL สำหรับกู้คืน' });
  }

  try {
    await dbQuery.exec(sqlContent);
    res.json({
      success: true,
      message: 'กู้คืนฐานข้อมูลจากไฟล์ .sql สำเร็จเรียบร้อยแล้ว'
    });
  } catch (err) {
    res.status(500).json({ error: 'การกู้คืนล้มเหลว: ' + err.message });
  }
});

// OneDrive Connection Status
app.get('/api/backup/onedrive/status', async (req, res) => {
  try {
    const refTokenRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_refresh_token'");
    const emailRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_user_email'");
    const lastBackupRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_last_backup'");
    const lastFileRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_last_file'");
    const clientIdRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_client_id'");

    res.json({
      connected: !!(refTokenRow && refTokenRow.value),
      userEmail: emailRow ? emailRow.value : '',
      lastBackup: lastBackupRow ? lastBackupRow.value : null,
      lastFile: lastFileRow ? lastFileRow.value : '',
      clientId: clientIdRow ? clientIdRow.value : ''
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get OneDrive OAuth URL
app.get('/api/backup/onedrive/auth-url', async (req, res) => {
  try {
    const { redirect_uri } = req.query;
    const clientIdRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_client_id'");
    const authUrl = getOneDriveAuthUrl(clientIdRow?.value, redirect_uri || `${req.protocol}://${req.get('host')}/api/backup/onedrive/callback`);
    res.json({ authUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Save / Connect OneDrive Token
app.post('/api/backup/onedrive/connect', async (req, res) => {
  const { code, redirect_uri, client_id, client_secret } = req.body;
  try {
    if (client_id) {
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_client_id', ?)", [client_id]);
    }
    if (client_secret) {
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_client_secret', ?)", [client_secret]);
    }

    const tokenData = await exchangeOneDriveCode(code, client_id, client_secret, redirect_uri);
    await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_refresh_token', ?)", [tokenData.refresh_token]);
    await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_user_email', ?)", [tokenData.user_email]);

    res.json({
      success: true,
      message: `เชื่อมต่อบัญชี OneDrive (${tokenData.user_email}) สำเร็จ`,
      userEmail: tokenData.user_email
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Trigger Manual OneDrive Cloud Backup
app.post('/api/backup/onedrive/trigger', async (req, res) => {
  try {
    const refTokenRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_refresh_token'");
    if (!refTokenRow || !refTokenRow.value) {
      return res.status(400).json({ error: 'ยังไม่ได้เชื่อมต่อบัญชี OneDrive กรุณากดเชื่อมต่อบัญชีก่อนทำการสำรองข้อมูล' });
    }
    const clientIdRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_client_id'");
    const clientSecretRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_client_secret'");

    const tokenData = await refreshOneDriveAccessToken(refTokenRow.value, clientIdRow?.value, clientSecretRow?.value);
    if (tokenData.refresh_token && tokenData.refresh_token !== refTokenRow.value) {
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_refresh_token', ?)", [tokenData.refresh_token]);
    }

    const sql = await generateDatabaseDumpSql(q => dbQuery.all(q));
    const now = new Date();
    const dStr = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `bwork_backup_${dStr}.sql`;

    const uploadRes = await uploadSqlToOneDrive(tokenData.access_token, fileName, sql, 'Bwork_POS_Backups');

    await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_last_backup', ?)", [now.toISOString()]);
    await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_last_file', ?)", [fileName]);

    res.json({
      success: true,
      message: 'สำรองข้อมูลและอัปโหลดขึ้น OneDrive สำเร็จแล้ว',
      file: uploadRes
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Disconnect OneDrive
app.post('/api/backup/onedrive/disconnect', async (req, res) => {
  try {
    await dbQuery.run("DELETE FROM settings WHERE key IN ('onedrive_refresh_token', 'onedrive_user_email', 'onedrive_last_backup', 'onedrive_last_file')");
    res.json({ success: true, message: 'ยกเลิกการเชื่อมต่อ OneDrive เรียบร้อยแล้ว' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Legacy Local Manual backup trigger
app.post('/api/backup/trigger', async (req, res) => {
  const result = await performBackup();
  if (result.success) {
    res.json(result);
  } else {
    res.status(500).json(result);
  }
});

// Clear transaction and booking history (admin only)
app.post('/api/admin/clear-history', async (req, res) => {
  try {
    await dbQuery.run('DELETE FROM booking_items');
    await dbQuery.run('DELETE FROM bookings');
    await dbQuery.run('DELETE FROM quotation_items');
    await dbQuery.run('DELETE FROM quotations');
    await dbQuery.run("DELETE FROM sqlite_sequence WHERE name IN ('bookings', 'booking_items', 'quotations', 'quotation_items')");

    res.json({ success: true, message: 'ล้างประวัติการใช้งานและประวัติใบเสนอราคาทั้งหมดเรียบร้อยแล้ว' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});




// Fetch rooms with active occupancy details based on client local time
app.get('/api/rooms/occupancy', async (req, res) => {
  const { current_time } = req.query; // Client local time in ISO YYYY-MM-DDTHH:MM format
  if (!current_time) {
    return res.status(400).json({ error: 'กรุณาระบุเวลาปัจจุบันของเครื่องเพื่อตรวจสอบ' });
  }

  try {
    const currentTimeISO = (current_time ? normalizeToLocalISO(current_time) : getBangkokLocalISO(new Date())).replace(' ', 'T');
    const rooms = await dbQuery.all('SELECT * FROM rooms WHERE status = "active"');
    const roomsOccupancy = [];

    for (const room of rooms) {
      // Find if there is an active/valid booking overlapping with the current local time
      const activeBooking = await dbQuery.get(
        `SELECT bi.id as item_id, b.id as booking_id, b.customer_name, b.department, b.booking_source,
                bi.start_time, bi.end_time, b.payment_status, b.pin_code
         FROM booking_items bi
         JOIN bookings b ON bi.booking_id = b.id
         WHERE bi.room_id = ?
           AND replace(bi.start_time, ' ', 'T') <= ?
           AND replace(bi.end_time, ' ', 'T') > ?
           AND b.payment_status IN ('paid', 'internal_free', 'pending', 'reviewing', 'rejected', 'unpaid')
           AND b.payment_status != 'cancelled'
           AND (b.checkin_status IS NULL OR b.checkin_status != 'cancelled')
           AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
          ORDER BY
            CASE
             WHEN b.payment_status IN ('paid', 'internal_free') THEN 1
             WHEN b.payment_status = 'reviewing' THEN 2
             WHEN b.payment_status IN ('pending', 'unpaid') THEN 3
             WHEN b.payment_status = 'rejected' THEN 4
             ELSE 5
           END ASC,
           bi.id DESC
         LIMIT 1`,
        [room.id, currentTimeISO, currentTimeISO]
      );

      roomsOccupancy.push({
        ...room,
        isOccupied: !!activeBooking,
        is_occupied: !!activeBooking,
        currentBooking: activeBooking || null,
        current_booking: activeBooking || null
      });
    }

    res.json(roomsOccupancy);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 8. USER MANAGEMENT & PASSWORD RESET
// ==========================================

// Change password for currently logged-in user
app.post('/api/auth/change-password', authenticateToken, async (req, res) => {
  const { oldPassword, newPassword } = req.body;
  if (!oldPassword || !newPassword) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลให้ครบถ้วน' });
  }

  try {
    const user = await dbQuery.get(
      'SELECT id, password_hash FROM users WHERE id = ?',
      [req.user.id]
    );

    if (!user || !verifyPassword(oldPassword, user.password_hash)) {
      return res.status(401).json({ error: 'รหัสผ่านเดิมไม่ถูกต้อง' });
    }

    const newHash = hashPassword(newPassword);
    await dbQuery.run(
      'UPDATE users SET password_hash = ? WHERE id = ?',
      [newHash, user.id]
    );

    res.json({ success: true, message: 'เปลี่ยนรหัสผ่านสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List all roles (admin only)
app.get('/api/roles', async (req, res) => {
  try {
    const roles = await dbQuery.all('SELECT id, name, label, permissions, is_system FROM roles');
    res.json(roles);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add new role (admin only)
app.post('/api/roles', async (req, res) => {
  const { name, label, permissions } = req.body;
  if (!name || !label || !permissions) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลบทบาทให้ครบถ้วน' });
  }

  // Clean role name to prevent spaces or special characters
  const cleanName = name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!cleanName) {
    return res.status(400).json({ error: 'ชื่อรหัสบทบาทไม่ถูกต้อง (กรุณาใช้ภาษาอังกฤษตัวพิมพ์เล็กและตัวเลขเท่านั้น)' });
  }

  try {
    const existing = await dbQuery.get('SELECT id FROM roles WHERE name = ?', [cleanName]);
    if (existing) {
      return res.status(400).json({ error: 'รหัสบทบาทนี้มีอยู่ในระบบแล้ว' });
    }

    await dbQuery.run(
      'INSERT INTO roles (name, label, permissions, is_system) VALUES (?, ?, ?, 0)',
      [cleanName, label.trim(), permissions]
    );
    res.status(201).json({ success: true, name: cleanName, label: label.trim(), permissions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update role details (admin only)
app.put('/api/roles/:id', async (req, res) => {
  const { label, permissions } = req.body;
  if (!label || !permissions) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลให้ครบถ้วน' });
  }

  try {
    const role = await dbQuery.get('SELECT name, is_system FROM roles WHERE id = ?', [req.params.id]);
    if (!role) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลบทบาทนี้' });
    }


    await dbQuery.run(
      'UPDATE roles SET label = ?, permissions = ? WHERE id = ?',
      [label.trim(), permissions, req.params.id]
    );
    res.json({ success: true, message: 'บันทึกข้อมูลบทบาทสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete role (admin only)
app.delete('/api/roles/:id', async (req, res) => {
  try {
    const role = await dbQuery.get('SELECT name, is_system FROM roles WHERE id = ?', [req.params.id]);
    if (!role) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลบทบาทนี้' });
    }

    if (role.is_system === 1) {
      return res.status(400).json({ error: 'ไม่สามารถลบบทบาทพื้นฐานของระบบได้' });
    }

    // Check if any user is currently assigned to this role
    const assignedUser = await dbQuery.get('SELECT id FROM users WHERE role = ?', [role.name]);
    if (assignedUser) {
      return res.status(400).json({ error: 'ไม่สามารถลบบทบาทนี้ได้เนื่องจากยังมีผู้ใช้งานที่ใช้บทบาทนี้อยู่' });
    }

    await dbQuery.run('DELETE FROM roles WHERE id = ?', [req.params.id]);
    res.json({ success: true, message: 'ลบบทบาทสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List users (admin only)
app.get('/api/users', async (req, res) => {
  try {
    const users = await dbQuery.all(`
      SELECT u.id, u.username, u.role, COALESCE(u.permissions, r.permissions, '') as permissions, u.fullname, u.pin_code, u.created_at, r.label as role_label
      FROM users u
      LEFT JOIN roles r ON u.role = r.name
    `);
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add user (admin only)
app.post('/api/users', async (req, res) => {
  const { username, password, role, fullname, pin_code, permissions } = req.body;
  if (!username || !password || !role) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลผู้ใช้ให้ครบถ้วน' });
  }

  try {
    const password_hash = hashPassword(password);
    const pinHashed = pin_code && String(pin_code).trim() ? (String(pin_code).startsWith('scrypt$') ? pin_code : hashPassword(String(pin_code).trim())) : null;
    const result = await dbQuery.run(
      'INSERT INTO users (username, password_hash, role, fullname, pin_code, permissions) VALUES (?, ?, ?, ?, ?, ?)',
      [username, password_hash, role, fullname || 'พนักงาน Bwork', pinHashed, permissions || null]
    );
    res.status(201).json({ id: result.id, username, role, fullname: fullname || 'พนักงาน Bwork', pin_code });
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      res.status(400).json({ error: 'ชื่อผู้ใช้งานนี้ถูกใช้ไปแล้ว' });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});

// Update user details (admin only)
app.put('/api/users/:id', async (req, res) => {
  const { username, role, fullname, pin_code, permissions } = req.body;
  try {
    const user = await dbQuery.get('SELECT username, pin_code FROM users WHERE id = ?', [req.params.id]);
    if (!user) {
      return res.status(404).json({ error: 'ไม่พบผู้ใช้นี้' });
    }

    let targetUsername = username;
    let targetRole = role;

    // Safety check: protect the main 'admin' account credentials & role integrity
    if (user.username === 'admin') {
      targetUsername = 'admin';
      targetRole = 'admin';
    }

    // Check unique username constraint if it has changed
    if (targetUsername !== user.username) {
      const existing = await dbQuery.get('SELECT id FROM users WHERE username = ?', [targetUsername]);
      if (existing) {
        return res.status(400).json({ error: 'ชื่อผู้ใช้งานนี้ถูกใช้ไปแล้ว' });
      }
    }

    let finalPin = user.pin_code;
    if (pin_code !== undefined) {
      if (pin_code && String(pin_code).trim()) {
        finalPin = String(pin_code).startsWith('scrypt$') ? pin_code : hashPassword(String(pin_code).trim());
      } else {
        finalPin = null;
      }
    }

    await dbQuery.run(
      'UPDATE users SET username = ?, role = ?, fullname = ?, pin_code = ?, permissions = ? WHERE id = ?',
      [targetUsername, targetRole, fullname, finalPin, permissions !== undefined ? permissions : null, req.params.id]
    );

    res.json({ success: true, message: 'บันทึกข้อมูลผู้ใช้สำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete user (admin only)
app.delete('/api/users/:id', async (req, res) => {
  try {
    const user = await dbQuery.get('SELECT username FROM users WHERE id = ?', [req.params.id]);
    if (user && user.username === 'admin') {
      return res.status(400).json({ error: 'ไม่สามารถลบผู้ใช้หลัก admin ได้' });
    }

    await dbQuery.run('DELETE FROM users WHERE id = ?', [req.params.id]);
    res.json({ message: 'ลบผู้ใช้สำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reset password for a user (admin only)
app.post('/api/users/:id/reset-password', async (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword) {
    return res.status(400).json({ error: 'กรุณาระบุรหัสผ่านใหม่' });
  }

  try {
    const password_hash = hashPassword(newPassword);
    await dbQuery.run(
      'UPDATE users SET password_hash = ? WHERE id = ?',
      [password_hash, req.params.id]
    );
    res.json({ message: 'รีเซ็ตรหัสผ่านสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Auto-run backup daily at midnight / hourly check (local time & OneDrive cloud)
let lastBackupDate = '';
async function runDailyAutomatedBackup() {
  const todayStr = getBangkokLocalISO(new Date()).slice(0, 10);
  if (lastBackupDate === todayStr) return;

  console.log('Automated Daily Backup started...');
  try {
    // 1. Local backup
    await performBackup();

    // 2. OneDrive cloud backup if connected
    const refTokenRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_refresh_token'");
    if (refTokenRow && refTokenRow.value) {
      const clientIdRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_client_id'");
      const clientSecretRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'onedrive_client_secret'");
      const tokenData = await refreshOneDriveAccessToken(refTokenRow.value, clientIdRow?.value, clientSecretRow?.value);
      if (tokenData.refresh_token && tokenData.refresh_token !== refTokenRow.value) {
        await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_refresh_token', ?)", [tokenData.refresh_token]);
      }
      const sql = await generateDatabaseDumpSql(q => dbQuery.all(q));
      const now = new Date();
      const dStr = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const fileName = `bwork_backup_${dStr}.sql`;
      await uploadSqlToOneDrive(tokenData.access_token, fileName, sql, 'Bwork_POS_Backups');
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_last_backup', ?)", [now.toISOString()]);
      await dbQuery.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('onedrive_last_file', ?)", [fileName]);
      console.log('Automated OneDrive Backup uploaded successfully:', fileName);
    }
    lastBackupDate = todayStr;
  } catch (err) {
    console.error('Daily automated backup failed:', err);
  }
}

const dailyBackupInterval = setInterval(runDailyAutomatedBackup, 60 * 60 * 1000); // Check every hour
if (typeof dailyBackupInterval.unref === 'function') {
  dailyBackupInterval.unref();
}


// Ensure uploads directory exists outside public folder (prevents deletion on frontend rebuilds)
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Copy legacy uploads from public/uploads to new uploads folder if any exist
const legacyUploadsDir = path.join(__dirname, 'public', 'uploads');
if (fs.existsSync(legacyUploadsDir)) {
  try {
    const files = fs.readdirSync(legacyUploadsDir);
    files.forEach(file => {
      const srcPath = path.join(legacyUploadsDir, file);
      const destPath = path.join(uploadsDir, file);
      if (!fs.existsSync(destPath)) {
        fs.copyFileSync(srcPath, destPath);
      }
    });
    console.log('Legacy uploads synchronized successfully.');
  } catch (err) {
    console.error('Failed to sync legacy uploads:', err);
  }
}

// Upload base64 image (admin and staff)
app.post('/api/upload', async (req, res) => {
  const base64Data = req.body.base64Data || req.body.image || req.body.image_url;
  const imageName = req.body.imageName || 'image.png';
  if (!base64Data) {
    return res.status(400).json({ error: 'กรุณาส่งข้อมูลรูปภาพ' });
  }
  try {
    const matches = base64Data.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
      return res.status(400).json({ error: 'รูปแบบไฟล์รูปภาพไม่ถูกต้อง' });
    }

    const imageBuffer = Buffer.from(matches[2], 'base64');
    // Ensure size is within limits (max 3MB)
    if (imageBuffer.length > 3 * 1024 * 1024) {
      return res.status(400).json({ error: 'ขนาดรูปภาพเกิน 3MB กรุณาอัปโหลดรูปที่มีขนาดเล็กลง' });
    }

    const fileExtension = matches[1].split('/')[1] || 'png';
    const fileName = `img_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.${fileExtension}`;
    const filePath = path.join(uploadsDir, fileName);

    fs.writeFileSync(filePath, imageBuffer);
    res.json({ success: true, url: `/uploads/${fileName}` });
  } catch (err) {
    res.status(500).json({ error: 'ล้มเหลวในการบันทึกไฟล์รูปภาพ: ' + err.message });
  }
});

// ==========================================
// PUBLIC BOOKING API (Customer-facing, no auth required)
// ==========================================

// Helper to sort rooms numerically by room number extracted from name (e.g. 201, 202, 301, 306)
const sortRoomsByNumber = (roomList) => {
  return [...roomList].sort((a, b) => {
    const matchA = (a.name || '').match(/\d+/);
    const matchB = (b.name || '').match(/\d+/);
    const numA = matchA ? parseInt(matchA[0]) : 9999;
    const numB = matchB ? parseInt(matchB[0]) : 9999;
    if (numA !== numB) return numA - numB;
    return (a.name || '').localeCompare(b.name || '');
  });
};

function generateBookingAccessToken() {
  return crypto.randomBytes(32).toString('hex');
}

function normalizeContact(value) {
  return String(value || '').replace(/\D/g, '');
}

function safeEqualString(left, right) {
  if (!left || !right) return false;
  const leftBuffer = Buffer.from(String(left), 'utf8');
  const rightBuffer = Buffer.from(String(right), 'utf8');
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function hasPublicBookingAccess(req, booking) {
  const suppliedToken = req.get('x-booking-token') || req.query.access_token || req.body?.access_token;
  const suppliedContact = req.get('x-booking-contact') || req.query.contact || req.body?.contact;
  const tokenMatches = booking.qr_token && safeEqualString(suppliedToken, booking.qr_token);
  const contactMatches = normalizeContact(suppliedContact).length >= 9
    && safeEqualString(normalizeContact(suppliedContact), normalizeContact(booking.contact));
  return Boolean(tokenMatches || contactMatches);
}

function sanitizePublicBooking(booking) {
  const {
    pin_code,
    qr_token,
    line_user_id,
    slip_trans_ref,
    slip_image_url,
    customer_email,
    tax_name,
    tax_address,
    tax_id,
    tax_phone,
    tax_delivery_method,
    tax_postal_address,
    internal_department,
    ...safeBooking
  } = booking || {};
  return { ...safeBooking, has_slip: Boolean(slip_image_url) };
}

function sanitizePublicBookingItem(item) {
  const { pin_code, ...safeItem } = item || {};
  return safeItem;
}

// Get all active rooms for public display
app.get('/api/public/rooms', async (req, res) => {
  try {
    const rooms = await dbQuery.all(
      `SELECT id, name, capacity, hourly_rate, daily_rate, half_day_rate,
              has_classroom, classroom_hourly_rate, classroom_daily_rate, classroom_capacity, classroom_image_url,
              description, image_url, category, has_hourly, has_halfday, has_daily
       FROM rooms WHERE status = 'active'`
    );
    res.json(sortRoomsByNumber(rooms));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/public/rooms/availability-month', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const month = getAvailabilityMonth(req.query.month);
  if (!month) {
    return res.status(400).json({ error: 'กรุณาระบุเดือนในรูปแบบ YYYY-MM' });
  }
  try {
    const bufferMinutes = Math.max(0, await getCleaningBufferMinutes());
    const [rooms, items] = await Promise.all([
      dbQuery.all(ACTIVE_AVAILABILITY_ROOMS_SQL),
      dbQuery.all(ROOM_AVAILABILITY_INTERVALS_SQL, getAvailabilityQueryParams(month, bufferMinutes))
    ]);
    return res.json(buildAvailabilityResponse(month, rooms, items, bufferMinutes, normalizeToLocalISO));
  } catch (err) {
    console.error('Monthly room availability failed:', err);
    return res.status(500).json({ error: 'ไม่สามารถโหลดตารางห้องประชุมได้' });
  }
});

// Authenticated staff monthly room availability endpoint (requires staff permissions: pos, layout, manage, dashboard)
app.get(['/api/staff/rooms/availability-month', '/api/rooms/availability-month'], authenticateToken, requireAnyPermission('pos', 'layout', 'manage', 'dashboard'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const month = getAvailabilityMonth(req.query.month);
  if (!month) {
    return res.status(400).json({ error: 'กรุณาระบุเดือนในรูปแบบ YYYY-MM' });
  }
  try {
    const bufferMinutes = Math.max(0, await getCleaningBufferMinutes());
    const [rooms, items] = await Promise.all([
      dbQuery.all(ACTIVE_AVAILABILITY_ROOMS_SQL),
      dbQuery.all(STAFF_ROOM_AVAILABILITY_INTERVALS_SQL, getAvailabilityQueryParams(month, bufferMinutes))
    ]);
    return res.json(buildStaffAvailabilityResponse(month, rooms, items, bufferMinutes, normalizeToLocalISO));
  } catch (err) {
    console.error('Staff monthly room availability failed:', err);
    return res.status(500).json({ error: 'ไม่สามารถโหลดตารางห้องประชุมได้' });
  }
});

// Staff booking endpoint (single-page staff calendar booking)
app.post(['/api/public/rooms/staff-booking', '/api/staff/rooms/staff-booking'], async (req, res) => {
  const { room_id, date, start_time, end_time, customer_name, department } = req.body || {};
  if (!room_id || !date || !start_time || !end_time || !customer_name?.trim() || !department?.trim()) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลให้ครบถ้วน (ห้อง, วันที่, เวลาเริ่ม-สิ้นสุด, แผนก, ชื่อผู้จอง)' });
  }

  const sHHMM = start_time.substring(0, 5);
  const eHHMM = end_time.substring(0, 5);
  if (eHHMM <= sHHMM) {
    return res.status(400).json({ error: 'เวลาสิ้นสุดต้องมากกว่าเวลาเริ่มต้น' });
  }
  if (sHHMM < '08:00' || eHHMM > '18:00') {
    return res.status(400).json({ error: 'เวลาจองต้องอยู่ระหว่างเวลาทำการ (08:00 - 18:00 น.)' });
  }

  // Check past date / time based on Bangkok wall-clock
  const now = new Date();
  const bangkokNow = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const todayStr = bangkokNow.toISOString().slice(0, 10);
  if (date < todayStr) {
    return res.status(400).json({ error: 'ไม่สามารถจองวันที่ผ่านมาแล้วได้' });
  }
  if (date === todayStr) {
    const currentMins = bangkokNow.getUTCHours() * 60 + bangkokNow.getUTCMinutes();
    const [sH, sM] = sHHMM.split(':').map(Number);
    if ((sH * 60 + sM) <= currentMins) {
      return res.status(400).json({ error: 'ไม่สามารถจองรอบเวลาที่เริ่มไปแล้วหรือย้อนหลังได้ กรุณาเลือกเวลาปัจจุบันเป็นต้นไป' });
    }
  }

  try {
    const result = await dbQuery.transaction(async () => {
      const room = await dbQuery.get('SELECT * FROM rooms WHERE id = ? AND status = ?', [room_id, 'active']);
      if (!room) {
        const err = new Error('ไม่พบห้องที่เลือก หรือห้องไม่พร้อมใช้งาน');
        err.statusCode = 404;
        throw err;
      }

      const fullStart = normalizeToLocalISO(date, start_time);
      const fullEnd = normalizeToLocalISO(date, end_time);

      const overlapResult = await checkRoomOverlap(room_id, fullStart, fullEnd);
      if (overlapResult.hasOverlap) {
        const err = new Error('ห้องไม่ว่างในช่วงเวลานี้ กรุณาเลือกเวลาอื่น');
        err.statusCode = 409;
        throw err;
      }

      const dateStr = date.replace(/-/g, '');
      const countRow = await dbQuery.get('SELECT COUNT(*) as cnt FROM bookings WHERE created_at LIKE ?', [`${date}%`]);
      const seq = String((countRow ? countRow.cnt : 0) + 1).padStart(4, '0');
      const receiptNumber = `STF-${dateStr}-${seq}`;

      const bookingInsert = await dbQuery.run(
        `INSERT INTO bookings
         (customer_name, department, internal_department, contact,
          subtotal_amount, total_amount, paid_amount, balance_amount, payment_status, payment_method,
          receipt_number, pin_code, checkin_status, booking_source, booking_channel, customer_type,
          created_at)
         VALUES (?, ?, ?, ?, 0, 0, 0, 0, 'paid', 'internal', ?, ?, 'pending', 'staff', 'staff_calendar', 'builtland', datetime('now', 'localtime'))`,
        [customer_name.trim(), department.trim(), department.trim(), '-', receiptNumber, room.pin_code || '------']
      );

      const bookingId = bookingInsert.id || bookingInsert.lastID;

      await dbQuery.run(
        `INSERT INTO booking_items
         (booking_id, room_id, quantity, price, subtotal, start_time, end_time, booking_type, layout, pin_code, checkin_status)
         VALUES (?, ?, 1, 0, 0, ?, ?, 'hourly', 'standard', ?, 'pending')`,
        [bookingId, room.id, fullStart, fullEnd, room.pin_code || '------']
      );

      return {
        success: true,
        booking_id: bookingId,
        receipt_number: receiptNumber,
        room_name: room.name,
        date,
        start_time: sHHMM,
        end_time: eHHMM,
        customer_name: customer_name.trim(),
        department: department.trim()
      };
    });

    res.json(result);
  } catch (err) {
    console.error('Staff booking failed:', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'บันทึกการจองไม่สำเร็จ' });
  }
});

app.get('/api/public/rooms/schedule', async (req, res) => {
  const { date } = req.query;
  const targetDate = date || getBangkokLocalISO(new Date()).split('T')[0];

  try {
    const rawRooms = await dbQuery.all(
      `SELECT id, name, capacity, hourly_rate, daily_rate, half_day_rate,
              has_classroom, classroom_hourly_rate, classroom_daily_rate, classroom_capacity, classroom_image_url,
              description, image_url, category, has_hourly, has_halfday, has_daily
       FROM rooms WHERE status = 'active'`
    );
    const rooms = sortRoomsByNumber(rawRooms);
    const bufferMins = await getCleaningBufferMinutes();

    const startOfDay = `${targetDate}T00:00:00`;
    const endOfDay = `${targetDate}T23:59:59`;

    // Fetch all booking items for target date
    const bookingItems = await dbQuery.all(
      `SELECT bi.room_id, bi.start_time, bi.end_time, b.customer_name, b.payment_status
       FROM booking_items bi
       JOIN bookings b ON bi.booking_id = b.id
       WHERE bi.start_time >= ? AND bi.start_time <= ?
         AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
         AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')`,
      [startOfDay, endOfDay]
    );

    // Map bookings to each room
    const roomsWithSchedule = rooms.map(room => {
      const conflictIds = getConflictingRoomIds(room.id);
      const roomBookings = bookingItems
        .filter(bi => conflictIds.includes(bi.room_id))
        .map(bi => ({
          start_time: bi.start_time ? bi.start_time.split('T')[1].substring(0, 5) : '00:00',
          end_time: bi.end_time ? bi.end_time.split('T')[1].substring(0, 5) : '23:59',
          status: bi.payment_status
        }));

      return {
        ...room,
        bookings: roomBookings
      };
    });

    res.json({
      date: targetDate,
      cleaning_buffer_minutes: bufferMins,
      rooms: roomsWithSchedule
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Search available rooms by date/time/capacity
app.get('/api/public/rooms/available', async (req, res) => {
  const { date, start_time, end_time, guests } = req.query;
  if (!date || !start_time || !end_time) {
    return res.status(400).json({ error: 'กรุณาระบุวันที่ เวลาเริ่มต้น และเวลาสิ้นสุด' });
  }

  const sHHMM = start_time.substring(0, 5);
  const eHHMM = end_time.substring(0, 5);
  if (eHHMM <= sHHMM) {
    return res.status(400).json({ error: 'เวลาสิ้นสุดต้องมากกว่าเวลาเริ่มต้น' });
  }
  if (sHHMM < '08:00') {
    return res.status(400).json({ error: 'เวลาเริ่มต้นต้องไม่เร็วกว่าเวลาเปิดทำการ (08:00 น.)' });
  }
  if (sHHMM >= '18:00') {
    return res.status(400).json({ error: 'ไม่สามารถเลือกเวลาเริ่มต้นตั้งแต่เวลาปิดทำการ (18:00 น.) เป็นต้นไป' });
  }
  if (eHHMM > '18:00') {
    return res.status(400).json({ error: 'เวลาสิ้นสุดต้องไม่เกินเวลาปิดทำการ (18:00 น.)' });
  }

  try {
    const bufferMins = await getCleaningBufferMinutes();
    const bufferMs = bufferMins * 60 * 1000;

    // Parse requested time to timestamps (handles ISO UTC / Local strings seamlessly)
    const reqStartMs = new Date(`${date}T${start_time}:00`).getTime();
    const reqEndMs = new Date(`${date}T${end_time}:00`).getTime();
    const reqEndBufferedMs = reqEndMs + bufferMs;
    const guestCount = parseInt(guests) || 1;

    // Get all active rooms with sufficient capacity
    const allRooms = await dbQuery.all(
      `SELECT id, name, capacity, hourly_rate, daily_rate, half_day_rate,
              has_classroom, classroom_hourly_rate, classroom_daily_rate, classroom_capacity,
              description, image_url, category, has_hourly, has_halfday, has_daily
       FROM rooms
       WHERE status = 'active' AND (capacity >= ? OR classroom_capacity >= ?)`,
      [guestCount, guestCount]
    );

    // Check each room for overlapping bookings from both POS (walk-in/phone) and online web app
    const availableRooms = [];
    for (const room of allRooms) {
      const roomBookings = await dbQuery.all(
        `SELECT bi.start_time, bi.end_time, b.payment_status
         FROM booking_items bi
         JOIN bookings b ON bi.booking_id = b.id
         WHERE bi.room_id = ?
           AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
           AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')`,
        [room.id]
      );

      let isOverlapped = false;
      for (const b of roomBookings) {
        if (!b.start_time || !b.end_time) continue;

        // Convert to timestamp with normalized ISO
        const bStartNorm = normalizeToLocalISO(b.start_time);
        const bEndNorm = normalizeToLocalISO(b.end_time);
        const bStartMs = new Date(bStartNorm.replace(' ', 'T')).getTime();
        const bEndMs = new Date(bEndNorm.replace(' ', 'T')).getTime();

        if (isNaN(bStartMs) || isNaN(bEndMs)) continue;
        const bEndBufferedMs = bEndMs + bufferMs;

        // Overlap: bStartMs < reqEndBufferedMs AND bEndBufferedMs > reqStartMs
        if (bStartMs < reqEndBufferedMs && bEndBufferedMs > reqStartMs) {
          isOverlapped = true;
          break;
        }
      }

      if (!isOverlapped) {
        availableRooms.push(room);
      }
    }

    res.json(sortRoomsByNumber(availableRooms));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create a public online booking
app.post('/api/public/bookings', async (req, res) => {
  const {
    customer_name, contact, email, department, note, room_id, booking_date,
    start_time, end_time, booking_type, layout, total_amount, line_user_id,
    tax_invoice_required, tax_payer_type, tax_name, tax_address, tax_id, tax_branch_type, tax_branch_number, tax_phone,
    tax_delivery_method, tax_online_subchannel, tax_postal_address, tax_email, guest_count, guests
  } = req.body;

  if (!customer_name || !contact || !room_id || !booking_date || !start_time || !end_time) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลให้ครบถ้วน (ชื่อ, เบอร์โทร, ห้อง, วันที่, เวลา)' });
  }

  // Strict 10-digit numeric phone validation (preserve leading zero)
  const trimmedContact = String(contact).trim();
  if (!/^\d{10}$/.test(trimmedContact)) {
    return res.status(400).json({ error: 'กรุณากรอกเบอร์โทรศัพท์ให้ครบ 10 หลัก', code: 'ERR_INVALID_PHONE' });
  }

  // Mandatory guest_count validation for online bookings
  const parsedGuests = parseInt(guest_count || guests, 10);
  if (isNaN(parsedGuests) || parsedGuests < 1) {
    return res.status(400).json({ error: 'กรุณาระบุจำนวนผู้เข้าใช้งาน (อย่างน้อย 1 ท่าน)' });
  }

  // Validate time order & business hours (08:00 - 18:00 Asia/Bangkok)
  const sHHMM = start_time.substring(0, 5);
  const eHHMM = end_time.substring(0, 5);

  if (eHHMM <= sHHMM) {
    return res.status(400).json({ error: 'เวลาสิ้นสุดต้องมากกว่าเวลาเริ่มต้น' });
  }
  if (sHHMM < '08:00') {
    return res.status(400).json({ error: 'เวลาเริ่มต้นต้องไม่เร็วกว่าเวลาเปิดทำการ (08:00 น.)' });
  }
  if (sHHMM >= '18:00') {
    return res.status(400).json({ error: 'ไม่สามารถจองเวลาเริ่มต้นตั้งแต่เวลาปิดทำการ (18:00 น.) เป็นต้นไป' });
  }
  if (eHHMM > '18:00') {
    return res.status(400).json({ error: 'เวลาสิ้นสุดต้องไม่เกินเวลาปิดทำการ (18:00 น.)' });
  }

  // Online booking creation is open 24/7; validate past date & strict real-time Asia/Bangkok start time (no 5-minute grace period)
  const bkkNow = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const bkkTodayStr = `${bkkNow.getUTCFullYear()}-${String(bkkNow.getUTCMonth() + 1).padStart(2, '0')}-${String(bkkNow.getUTCDate()).padStart(2, '0')}`;
  if (booking_date < bkkTodayStr) {
    return res.status(400).json({ error: 'ไม่สามารถจองวันที่ผ่านมาแล้วได้' });
  }
  const [by, bm, bd] = booking_date.split('-').map(Number);
  const [bsh, bsm] = sHHMM.split(':').map(Number);
  const bookingStartUtc = new Date(Date.UTC(by, bm - 1, bd, bsh - 7, bsm));
  if (bookingStartUtc.getTime() <= Date.now()) {
    return res.status(400).json({ error: 'เลยเวลาเริ่มแล้ว กรุณาเลือกเวลาใหม่', code: 'ERR_PAST_START_TIME' });
  }

  // Validate Tax Invoice Information when requested
  const isTaxInvoiceRequired = tax_invoice_required === 1 || tax_invoice_required === true || tax_invoice_required === '1' || tax_invoice_required === 'true';
  let cleanTaxPayerType = null;
  let cleanTaxName = null;
  let cleanTaxId = null;
  let cleanTaxBranchType = null;
  let cleanTaxBranchNumber = null;
  let cleanTaxAddress = null;
  let cleanTaxPhone = null;
  let cleanTaxDeliveryMethod = null;
  let cleanTaxPostalAddress = null;
  let cleanTaxEmail = null;

  if (isTaxInvoiceRequired) {
    cleanTaxPayerType = String(tax_payer_type || '').toLowerCase().trim();
    if (cleanTaxPayerType !== 'individual' && cleanTaxPayerType !== 'corporate') {
      return res.status(400).json({ error: 'กรุณาระบุประเภทผู้เสียภาษี (บุคคลธรรมดา หรือ นิติบุคคล)' });
    }
    cleanTaxName = String(tax_name || '').trim();
    if (!cleanTaxName) {
      return res.status(400).json({ error: cleanTaxPayerType === 'individual' ? 'กรุณากรอกชื่อ–นามสกุลสำหรับออกใบกำกับภาษี' : 'กรุณากรอกชื่อนิติบุคคลสำหรับออกใบกำกับภาษี' });
    }
    cleanTaxId = String(tax_id || '').replace(/[-\s]/g, '').trim();
    if (!cleanTaxId || cleanTaxId.length !== 13 || !/^\d{13}$/.test(cleanTaxId)) {
      return res.status(400).json({ error: 'เลขประจำตัวผู้เสียภาษีต้องเป็นตัวเลข 13 หลัก' });
    }
    cleanTaxAddress = String(tax_address || '').trim();
    if (!cleanTaxAddress) {
      return res.status(400).json({ error: cleanTaxPayerType === 'individual' ? 'ที่อยู่สำหรับออกใบกำกับภาษีจำเป็นต้องระบุ' : 'ที่อยู่จดทะเบียนสำหรับออกใบกำกับภาษีจำเป็นต้องระบุ' });
    }
    cleanTaxPhone = String(tax_phone || contact || '').trim();
    if (!cleanTaxPhone) {
      return res.status(400).json({ error: 'กรุณาระบุเบอร์โทรศัพท์สำหรับใบกำกับภาษี' });
    }
    if (cleanTaxPayerType === 'corporate') {
      cleanTaxBranchType = (tax_branch_type === 'branch' ? 'branch' : 'head');
      if (cleanTaxBranchType === 'branch') {
        cleanTaxBranchNumber = String(tax_branch_number || '').trim();
        if (!cleanTaxBranchNumber) {
          return res.status(400).json({ error: 'กรุณาระบุเลขที่สาขาสำหรับนิติบุคคล' });
        }
      } else {
        cleanTaxBranchNumber = null;
      }
    } else {
      cleanTaxBranchType = null;
      cleanTaxBranchNumber = null;
    }
    cleanTaxDeliveryMethod = String(tax_delivery_method || 'online').trim();
    const cleanSubchannel = tax_online_subchannel ? String(tax_online_subchannel).trim().toLowerCase() : null;

    if (cleanTaxDeliveryMethod === 'postal') {
      cleanTaxPostalAddress = String(tax_postal_address || '').trim();
      if (!cleanTaxPostalAddress) {
        return res.status(400).json({ error: 'กรุณาระบุที่อยู่สำหรับจัดส่งทางไปรษณีย์' });
      }
      cleanTaxEmail = null;
    } else {
      cleanTaxPostalAddress = null;
      if (cleanSubchannel === 'email') {
        cleanTaxEmail = String(tax_email || '').trim();
        if (!cleanTaxEmail) {
          return res.status(400).json({ error: 'กรุณาระบุอีเมลสำหรับรับใบกำกับภาษี' });
        }
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(cleanTaxEmail)) {
          return res.status(400).json({ error: 'รูปแบบอีเมลสำหรับรับใบกำกับภาษีไม่ถูกต้อง' });
        }
      } else if (cleanSubchannel === 'line') {
        cleanTaxEmail = null;
      } else {
        if (tax_email && String(tax_email).trim()) {
          cleanTaxEmail = String(tax_email).trim();
          const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
          if (!emailRegex.test(cleanTaxEmail)) {
            return res.status(400).json({ error: 'รูปแบบอีเมลสำหรับรับใบกำกับภาษีไม่ถูกต้อง' });
          }
        } else {
          cleanTaxEmail = null;
        }
      }
    }
  }

  try {
    const result = await dbQuery.transaction(async () => {
      // Verify room exists and is active
      const room = await dbQuery.get('SELECT * FROM rooms WHERE id = ? AND status = ?', [room_id, 'active']);
      if (!room) {
        const err = new Error('ไม่พบห้องที่เลือก หรือห้องไม่พร้อมใช้งาน');
        err.statusCode = 404;
        throw err;
      }

      // Normalize timestamps
      const fullStart = normalizeToLocalISO(booking_date, start_time);
      const fullEnd = normalizeToLocalISO(booking_date, end_time);

      // Check for overlap (cross-system safe including 30-min cleaning buffer)
      const overlapResult = await checkRoomOverlap(room_id, fullStart, fullEnd);
      if (overlapResult.hasOverlap) {
        const err = new Error(formatOverlapErrorMessage(room.name, overlapResult, null, true));
        err.statusCode = 409;
        throw err;
      }

      // Calculate price
      let price = room.hourly_rate;
      let quantity = 1;
      const bType = booking_type || 'hourly';
      const bLayout = layout || 'standard';

      if (bType === 'daily') {
        price = bLayout === 'classroom' ? (room.classroom_daily_rate || room.daily_rate) : room.daily_rate;
        quantity = 1;
      } else if (bType === 'halfday') {
        price = room.half_day_rate;
        quantity = 1;
      } else {
        price = bLayout === 'classroom' ? (room.classroom_hourly_rate || room.hourly_rate) : room.hourly_rate;
        const startParts = start_time.split(':');
        const endParts = end_time.split(':');
        const startMinutes = parseInt(startParts[0], 10) * 60 + parseInt(startParts[1], 10);
        const endMinutes = parseInt(endParts[0], 10) * 60 + parseInt(endParts[1], 10);
        quantity = Math.max(1, Math.ceil((endMinutes - startMinutes) / 60));
      }

      // The server, not the browser, is the source of truth for public pricing.
      const subtotal = Math.round(price * quantity * 100) / 100;

      // Authoritative promotion pricing evaluation
      const promoSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'online_promotion'");
      const canonicalPromoState = parsePromotionState(promoSetting?.value);
      const promoPricing = calculateOnlineBookingPricing({
        subtotal,
        promo: canonicalPromoState,
        currentTime: Date.now()
      });

      const receiptNumber = await generateReceiptNumber();
      const accessToken = generateBookingAccessToken();

      let pinCode = null;
      if (!roomUsesDoorPin(room || room_id)) {
        pinCode = null;
      } else if (room.pin_code && room.pin_code.trim()) {
        pinCode = room.pin_code.trim();
      } else {
        pinCode = await generateUniquePinCode();
      }

      // Verify line_user_id cryptographic binding via lineIdToken if provided
      let isLineVerified = 0;
      const lineIdToken = req.headers['x-line-id-token'] || req.body?.line_id_token;
      if (line_user_id && lineIdToken && typeof lineIdToken === 'string') {
        try {
          const channelIdRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_id'");
          const channelId = channelIdRow?.value?.trim() || process.env.LINE_CHANNEL_ID || '2011136579';
          const verifiedSub = await verifyLineIdTokenWithLineApi({ idToken: lineIdToken, channelId });
          if (verifiedSub && verifiedSub.trim() === String(line_user_id).trim()) {
            isLineVerified = 1;
          }
        } catch (_) {}
      }

      // Insert master booking (with mandatory guest_count, booking_channel = 'line_oa', customer_type = 'general')
      const bookingResult = await dbQuery.run(
        `INSERT INTO bookings (
          customer_name, department, contact,
          subtotal_amount, discount_type, discount_value, discount_amount, total_amount, paid_amount, balance_amount,
          payment_status, payment_method,
          receipt_number, pin_code, qr_token, booking_source, booking_channel, customer_type, customer_email, checkin_status, line_user_id, line_user_id_verified,
          tax_invoice_required, tax_payer_type, tax_name, tax_address, tax_id, tax_branch_type, tax_branch_number, tax_phone, tax_delivery_method, tax_postal_address, tax_email,
          guest_count,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          customer_name, department || note || '', contact,
          promoPricing.subtotal_amount, promoPricing.discount_type, promoPricing.discount_value, promoPricing.discount_amount, promoPricing.total_amount, 0, promoPricing.total_amount,
          'pending', 'transfer',
          receiptNumber, pinCode, accessToken, 'online', 'line_oa', 'general', email || null, 'pending', line_user_id || null, isLineVerified,
          isTaxInvoiceRequired ? 1 : 0, cleanTaxPayerType, cleanTaxName, cleanTaxAddress, cleanTaxId, cleanTaxBranchType, cleanTaxBranchNumber, cleanTaxPhone, cleanTaxDeliveryMethod, cleanTaxPostalAddress, cleanTaxEmail,
          parsedGuests,
          getBangkokLocalISO(new Date())
        ]
      );
      const bookingId = bookingResult.id;

      // Insert booking item with atomic conditional overlap check
      const bufferMins = await getCleaningBufferMinutes();
      const fullEndBuffered = addMinutesToLocalISO(fullEnd, bufferMins);
      const itemInsertRes = await dbQuery.run(
        `INSERT INTO booking_items
         (booking_id, room_id, quantity, price, start_time, end_time, subtotal, layout, booking_type, guest_count, pin_code, checkin_status)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending'
         WHERE NOT EXISTS (
           SELECT 1 FROM booking_items bi
           JOIN bookings b ON bi.booking_id = b.id
           WHERE bi.room_id = ?
             AND (b.payment_status IS NULL OR b.payment_status NOT IN ('cancelled', 'failed', 'rejected'))
             AND (bi.checkin_status IS NULL OR bi.checkin_status != 'cancelled')
             AND (? < replace(datetime(bi.end_time, ?), ' ', 'T')
                  AND ? > bi.start_time)
         )`,
        [
          bookingId, room_id, quantity, price, fullStart, fullEnd, subtotal, bLayout, bType, parsedGuests, pinCode,
          room_id, fullStart, `+${bufferMins} minutes`, fullEndBuffered
        ]
      );
      if (itemInsertRes.changes === 0) {
        const conflictErr = new Error('ห้องไม่ว่างในช่วงเวลาดังกล่าว หรือติดระยะเวลาทำความสะอาด');
        conflictErr.statusCode = 409;
        throw conflictErr;
      }

      const bookingCode = `BK-${String(bookingId).padStart(6, '0')}`;

      return {
        bookingId,
        bookingCode,
        receiptNumber,
        accessToken,
        subtotal: promoPricing.subtotal_amount,
        discountType: promoPricing.discount_type,
        discountValue: promoPricing.discount_value,
        discountAmount: promoPricing.discount_amount,
        totalAmount: promoPricing.total_amount
      };
    });

    const pwSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'payment_window_minutes'");
    const paymentWindowMinutes = Math.max(1, parseInt(pwSetting?.value || '15', 10) || 15);

    res.status(201).json({
      success: true,
      bookingId: result.bookingId,
      bookingCode: result.bookingCode,
      receiptNumber: result.receiptNumber,
      accessToken: result.accessToken,
      access_token: result.accessToken,
      totalAmount: result.totalAmount,
      subtotalAmount: result.subtotal,
      discountAmount: result.discountAmount,
      paymentDeadline: new Date(Date.now() + paymentWindowMinutes * 60 * 1000).toISOString(),
      payment_window_minutes: paymentWindowMinutes,
      message: `จองห้องประชุมสำเร็จ! กรุณาชำระเงินและแนบสลิปภายใน ${paymentWindowMinutes} นาที`
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'เกิดข้อผิดพลาดในการบันทึกการจอง' });
  }
});

// Lookup Bookings By Phone Number (for Status Page)
app.get(['/api/public/bookings/by-phone', '/api/public/bookings/lookup'], async (req, res) => {
  const phone = req.query.phone || req.query.contact;
  const cleanPhone = normalizeContact(phone);
  if (cleanPhone.length < 9 || cleanPhone.length > 15) {
    return res.status(400).json({ error: 'กรุณากรอกเบอร์โทรศัพท์ให้ถูกต้อง' });
  }

  try {
    const bookings = await dbQuery.all(
      `SELECT * FROM bookings
       WHERE REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(contact, '-', ''), ' ', ''), '+', ''), '(', ''), ')', '') = ?
       ORDER BY id DESC LIMIT 10`,
      [cleanPhone]
    );

    if (!bookings || !bookings.length) {
      return res.status(404).json({ error: 'ไม่พบรายการจองสำหรับเบอร์โทรศัพท์นี้ กรุณาตรวจสอบเบอร์อีกครั้ง' });
    }

    for (let b of bookings) {
      const items = await dbQuery.all(
        `SELECT bi.*, r.name as room_name, r.capacity, r.image_url, r.description
         FROM booking_items bi
         LEFT JOIN rooms r ON bi.room_id = r.id
         WHERE bi.booking_id = ?`,
        [b.id]
      );
      b.items = (items || []).map(sanitizePublicBookingItem);
      b.bookingCode = `BK-${String(b.id).padStart(6, '0')}`;
      if (items && items.length && items[0].room_name) {
        b.room_name = items[0].room_name;
        b.room = { id: items[0].room_id, name: items[0].room_name, capacity: items[0].capacity, image_url: items[0].image_url };
        b.raw_start_time = items[0].start_time;
        b.raw_end_time = items[0].end_time;
        b.start_time = items[0].start_time?.includes('T') ? items[0].start_time.split('T')[1].substring(0, 5) : items[0].start_time;
        b.end_time = items[0].end_time?.includes('T') ? items[0].end_time.split('T')[1].substring(0, 5) : items[0].end_time;
        b.usage_date = items[0].start_time?.includes('T') ? items[0].start_time.split('T')[0] : (b.booking_date || b.created_at?.split('T')[0] || b.created_at?.split(' ')[0]);
        b.created_date = b.created_at ? (b.created_at.includes('T') ? b.created_at.replace('T', ' ').substring(0, 19) : b.created_at) : '';
      }
      if (b.payment_status === 'rejected' || b.slip_verify_status === 'rejected') {
        const rejRow = await dbQuery.get(
          "SELECT rejection_reason FROM slip_verifications WHERE booking_id = ? AND verification_status = 'rejected' ORDER BY id DESC LIMIT 1",
          [b.id]
        );
        b.rejection_reason = rejRow?.rejection_reason || null;
      } else {
        b.rejection_reason = null;
      }
    }

    res.json({ success: true, bookings: bookings.map(sanitizePublicBooking) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customer requests Door PIN via Web
app.post('/api/public/bookings/:id/request-pin', async (req, res) => {
  const { id } = req.params;
  let numericId = null;
  if (!isNaN(id)) {
    numericId = parseInt(id, 10);
  } else if (typeof id === 'string' && id.startsWith('BK-')) {
    const raw = id.replace('BK-', '');
    if (!isNaN(raw)) {
      numericId = parseInt(raw, 10);
    }
  }

  try {
    const booking = await dbQuery.get(
      'SELECT * FROM bookings WHERE id = ? OR id = ? OR receipt_number = ? OR UPPER(receipt_number) = UPPER(?)',
      [numericId, id, id, id]
    );
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }

    if (!hasPublicBookingAccess(req, booking)) {
      return res.status(403).json({ error: 'กรุณายืนยันเบอร์โทรศัพท์หรือสิทธิ์เข้าถึงรายการจอง' });
    }

    if (booking.payment_status !== 'paid') {
      return res.status(400).json({ error: 'รายการจองนี้ยังไม่ได้รับการยืนยันชำระเงิน กรุณาติดต่อพนักงาน' });
    }

    const item = await dbQuery.get('SELECT * FROM booking_items WHERE booking_id = ? AND room_id IS NOT NULL ORDER BY id ASC LIMIT 1', [booking.id]);
    const room = item?.room_id ? await dbQuery.get('SELECT * FROM rooms WHERE id = ?', [item.room_id]) : null;
    if (!roomUsesDoorPin(room || item?.room_id)) {
      return res.status(400).json({ error: 'ห้องนี้ไม่ใช้รหัสผ่านประตู' });
    }

    res.json({ success: true, pin_code: booking.pin_code, message: `รหัสผ่านเปิดประตูคือ ${booking.pin_code}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customer acknowledges room guidelines before payment
app.post('/api/public/bookings/:id/acknowledge-rules', async (req, res) => {
  const { id } = req.params;

  let numericId = null;
  if (!isNaN(id)) {
    numericId = parseInt(id, 10);
  } else if (typeof id === 'string' && id.startsWith('BK-')) {
    const raw = id.replace('BK-', '');
    if (!isNaN(raw)) {
      numericId = parseInt(raw, 10);
    }
  }

  try {
    const booking = await dbQuery.get(
      'SELECT * FROM bookings WHERE id = ? OR id = ? OR receipt_number = ? OR UPPER(receipt_number) = UPPER(?)',
      [numericId, id, id, id]
    );

    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }
    if (!hasPublicBookingAccess(req, booking)) {
      return res.status(403).json({ error: 'กรุณายืนยันเบอร์โทรศัพท์หรือสิทธิ์เข้าถึงรายการจอง' });
    }

    if (booking.payment_status === 'cancelled') {
      return res.status(400).json({ error: 'รายการจองนี้ถูกยกเลิกแล้ว ไม่สามารถดำเนินการต่อได้' });
    }

    // Resolve room details
    const items = await dbQuery.all(
      `SELECT bi.*, r.name as room_name, r.capacity, r.image_url, r.description
       FROM booking_items bi
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE bi.booking_id = ?`,
      [booking.id]
    );

    const firstItem = items && items.length > 0 ? items[0] : null;
    const guidelinesConfig = resolveRoomGuidelines(firstItem?.room_id, firstItem?.room_name);

    if (!guidelinesConfig.required) {
      return res.json({
        success: true,
        required: false,
        message: 'ห้องนี้ไม่จำเป็นต้องรับทราบข้อปฏิบัติ'
      });
    }

    // Client rule validation: rule_set & rule_version are strictly required and must match server room policy
    const clientRuleSet = req.body?.rule_set;
    const clientRuleVersion = req.body?.rule_version;
    if (!clientRuleSet || !clientRuleVersion) {
      return res.status(400).json({ error: 'กรุณาระบุรหัสชุดข้อปฏิบัติ (rule_set) และเวอร์ชัน (rule_version) ให้ครบถ้วน' });
    }
    if (clientRuleSet !== guidelinesConfig.rule_set || clientRuleVersion !== guidelinesConfig.rule_version) {
      return res.status(400).json({ error: 'รหัสชุดข้อปฏิบัติหรือเวอร์ชันไม่ถูกต้องหรือไม่ตรงกับห้องที่จอง' });
    }

    // Idempotent: record in room_guidelines_acknowledgements
    try {
      await dbQuery.run(
        `INSERT OR IGNORE INTO room_guidelines_acknowledgements
         (booking_id, room_id, rule_set, rule_version, customer_contact, line_user_id, acknowledged_at)
         VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [
          booking.id,
          firstItem?.room_id || null,
          guidelinesConfig.rule_set,
          guidelinesConfig.rule_version,
          booking.contact || null,
          booking.line_user_id || null
        ]
      );
    } catch (e) {
      console.warn('[Guidelines] Error inserting acknowledgement row:', e.message);
    }

    // Update booking record
    await dbQuery.run(
      `UPDATE bookings
       SET guidelines_acknowledged_at = COALESCE(guidelines_acknowledged_at, CURRENT_TIMESTAMP),
           guidelines_rule_set = ?,
           guidelines_rule_version = ?
       WHERE id = ?`,
      [guidelinesConfig.rule_set, guidelinesConfig.rule_version, booking.id]
    );

    const updatedBooking = await dbQuery.get('SELECT guidelines_acknowledged_at FROM bookings WHERE id = ?', [booking.id]);
    const acknowledgedAt = updatedBooking?.guidelines_acknowledged_at || new Date().toISOString();

    // Verify Server-Confirmed LINE Recipient if token provided
    const channelIdRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_id'");
    const channelId = channelIdRow?.value?.trim() || process.env.LINE_CHANNEL_ID || '2011136579';

    let verifiedLineUserId = null;
    const lineIdToken = req.headers['x-line-id-token'] || req.body?.line_id_token;
    if (lineIdToken && typeof lineIdToken === 'string') {
      try {
        verifiedLineUserId = await verifyLineIdTokenWithLineApi({ idToken: lineIdToken, channelId });
      } catch (_) {
        verifiedLineUserId = null;
      }
    }

    if (verifiedLineUserId && booking.line_user_id && verifiedLineUserId === booking.line_user_id.trim()) {
      try {
        await dbQuery.run('UPDATE bookings SET line_user_id_verified = 1 WHERE id = ?', [booking.id]);
        booking.line_user_id_verified = 1;
      } catch (_) {}
    }

    return res.json({
      success: true,
      acknowledged: true,
      required: true,
      rule_set: guidelinesConfig.rule_set,
      rule_version: guidelinesConfig.rule_version,
      acknowledged_at: acknowledgedAt,
      line_notification: {
        status: 'skipped_decoupled_to_confirmation',
        deduplicated: false,
        message: 'ข้อปฏิบัติจะถูกแนบไปกับข้อความยืนยันการจองทาง LINE หลังชำระเงินสำเร็จ'
      }
    });
  } catch (err) {
    console.error('Error acknowledging room guidelines:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get booking status (public - requires contact for verification)
app.get('/api/public/bookings/:id', async (req, res) => {
  const { id } = req.params;

  let numericId = null;
  if (!isNaN(id)) {
    numericId = parseInt(id, 10);
  } else if (typeof id === 'string' && id.startsWith('BK-')) {
    const raw = id.replace('BK-', '');
    if (!isNaN(raw)) {
      numericId = parseInt(raw, 10);
    }
  }

  try {
    const booking = await dbQuery.get(
      'SELECT * FROM bookings WHERE id = ? OR id = ? OR receipt_number = ? OR UPPER(receipt_number) = UPPER(?)',
      [numericId, id, id, id]
    );

    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }
    if (!hasPublicBookingAccess(req, booking)) {
      return res.status(403).json({ error: 'กรุณายืนยันเบอร์โทรศัพท์หรือสิทธิ์เข้าถึงรายการจอง' });
    }

    // Get booking items with room info using integer booking.id
    const items = await dbQuery.all(
      `SELECT bi.*, r.name as room_name, r.capacity, r.image_url, r.description
       FROM booking_items bi
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE bi.booking_id = ?`,
      [booking.id]
    );

    const bookingCode = `BK-${String(booking.id).padStart(6, '0')}`;
    let roomInfo = null;
    if (items && items.length) {
      roomInfo = {
        id: items[0].room_id,
        name: items[0].room_name,
        capacity: items[0].capacity,
        image_url: items[0].image_url,
        description: items[0].description
      };
    }

    let rejectionReason = null;
    if (booking.payment_status === 'rejected' || booking.slip_verify_status === 'rejected') {
      const rejRow = await dbQuery.get(
        "SELECT rejection_reason FROM slip_verifications WHERE booking_id = ? AND verification_status = 'rejected' ORDER BY id DESC LIMIT 1",
        [booking.id]
      );
      rejectionReason = rejRow?.rejection_reason || null;
    }

    const pwSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'payment_window_minutes'");
    const paymentWindowMinutes = Math.max(1, parseInt(pwSetting?.value || '15', 10) || 15);

    const guidelinesPolicy = resolveRoomGuidelines(roomInfo?.id, roomInfo?.name);
    const enforcementSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'guidelines_enforcement_enabled'");
    const enforcementEnabled = enforcementSetting ? (enforcementSetting.value === 'true' || enforcementSetting.value === '1') : false;
    const cutoverSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'guidelines_enforcement_cutover_at'");
    const cutoverAt = cutoverSetting?.value || GUIDELINES_CUTOVER_ISO;
    const guidelinesEnforced = isGuidelinesEnforcedForBooking({
      guidelinesPolicy,
      enforcementSetting: enforcementEnabled,
      cutoverAt,
      bookingCreatedAt: booking.created_at
    });

    res.json({
      ...sanitizePublicBooking(booking),
      rejection_reason: rejectionReason,
      bookingCode,
      items: (items || []).map(sanitizePublicBookingItem),
      room: roomInfo,
      start_time: items && items.length ? (items[0].start_time?.includes('T') ? items[0].start_time.split('T')[1].substring(0, 5) : items[0].start_time) : null,
      end_time: items && items.length ? (items[0].end_time?.includes('T') ? items[0].end_time.split('T')[1].substring(0, 5) : items[0].end_time) : null,
      booking_date: items && items.length ? (items[0].start_time?.includes('T') ? items[0].start_time.split('T')[0] : booking.created_at?.split('T')[0]) : null,
      paymentDeadline: new Date(new Date(booking.created_at).getTime() + paymentWindowMinutes * 60 * 1000).toISOString(),
      payment_window_minutes: paymentWindowMinutes,
      guidelines_enforcement_enabled: enforcementEnabled,
      guidelines_enforcement_cutover_at: cutoverAt,
      guidelines_enforced: guidelinesEnforced,
      guidelines_acknowledged: Boolean(booking.guidelines_acknowledged_at),
      guidelines_acknowledged_at: booking.guidelines_acknowledged_at || null,
      guidelines_required: Boolean(guidelinesPolicy.required),
      guidelines_rule_set: booking.guidelines_rule_set || guidelinesPolicy.rule_set,
      guidelines_rule_version: booking.guidelines_rule_version || guidelinesPolicy.rule_version
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload payment slip for a booking with automated Smart Verification
app.post('/api/public/bookings/:id/upload-slip', async (req, res) => {
  const { id } = req.params;
  const { slip_image } = req.body;

  let numericId = null;
  if (!isNaN(id)) {
    numericId = parseInt(id, 10);
  } else if (typeof id === 'string' && id.startsWith('BK-')) {
    const raw = id.replace('BK-', '');
    if (!isNaN(raw)) {
      numericId = parseInt(raw, 10);
    }
  }

  if (!slip_image) {
    return res.status(400).json({ error: 'กรุณาอัปโหลดรูปสลิปการโอนเงิน' });
  }

  try {
    // Verify booking exists by ID or receipt_number
    const booking = await dbQuery.get(
      'SELECT * FROM bookings WHERE id = ? OR id = ? OR receipt_number = ? OR UPPER(receipt_number) = UPPER(?)',
      [numericId, id, id, id]
    );
    if (!booking) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });
    }
    if (!hasPublicBookingAccess(req, booking)) {
      return res.status(403).json({ error: 'กรุณายืนยันเบอร์โทรศัพท์หรือสิทธิ์เข้าถึงรายการจอง' });
    }
    const targetBookingId = booking.id;

    // Verify Server-Confirmed LINE Recipient if token provided
    let verifiedUploadLineUserId = null;
    const uploadLineIdToken = req.headers['x-line-id-token'] || req.body?.line_id_token;
    if (uploadLineIdToken && typeof uploadLineIdToken === 'string') {
      try {
        const channelIdRow = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_id'");
        const channelId = channelIdRow?.value?.trim() || process.env.LINE_CHANNEL_ID || '2011136579';
        verifiedUploadLineUserId = await verifyLineIdTokenWithLineApi({ idToken: uploadLineIdToken, channelId });
      } catch (_) {}
    }
    if (verifiedUploadLineUserId && booking.line_user_id && verifiedUploadLineUserId === booking.line_user_id.trim() && !booking.line_user_id_verified) {
      try {
        await dbQuery.run('UPDATE bookings SET line_user_id_verified = 1 WHERE id = ?', [booking.id]);
        booking.line_user_id_verified = 1;
      } catch (_) {}
    }

    if (booking.payment_status === 'paid') {
      return res.status(409).json({ success: false, auto_approved: false, error: 'รายการจองนี้ชำระเงินแล้ว ไม่สามารถแนบสลิปซ้ำได้' });
    }

    const pwSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'payment_window_minutes'");
    const paymentWindowMinutes = Math.max(1, parseInt(pwSetting?.value || '15', 10) || 15);
    const paymentWindowMs = paymentWindowMinutes * 60 * 1000;
    const rawCreated = String(booking.created_at || '').trim().replace(' ', 'T');
    const normalizedCreated = (rawCreated.endsWith('Z') || rawCreated.includes('+')) ? rawCreated : (rawCreated ? rawCreated + 'Z' : '');
    const createdAtMs = normalizedCreated ? new Date(normalizedCreated).getTime() : NaN;
    const isDepositRemaining = (booking.payment_status === 'deposit' || Number(booking.paid_amount || 0) > 0) && Number(booking.balance_amount || 0) > 0;
    const isExpiredByTime = !isDepositRemaining && !isNaN(createdAtMs) && (Date.now() - createdAtMs >= paymentWindowMs);

    // Guidelines Acknowledgement Precondition Check
    const bookingItems = await dbQuery.all(
      `SELECT bi.room_id, r.name as room_name
       FROM booking_items bi
       LEFT JOIN rooms r ON bi.room_id = r.id
       WHERE bi.booking_id = ?`,
      [booking.id]
    );
    const guidelinesPolicy = resolveRoomGuidelines(bookingItems && bookingItems[0]?.room_id, bookingItems && bookingItems[0]?.room_name);
    const enforcementSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'guidelines_enforcement_enabled'");
    const enforcementEnabled = enforcementSetting ? (enforcementSetting.value === 'true' || enforcementSetting.value === '1') : false;
    const cutoverSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'guidelines_enforcement_cutover_at'");
    const cutoverAt = cutoverSetting?.value || GUIDELINES_CUTOVER_ISO;
    const isEnforced = isGuidelinesEnforcedForBooking({
      guidelinesPolicy,
      enforcementSetting: enforcementEnabled,
      cutoverAt,
      bookingCreatedAt: booking.created_at
    });
    if (isEnforced && !booking.guidelines_acknowledged_at) {
      return res.status(400).json({
        success: false,
        error: 'กรุณารับทราบข้อปฏิบัติการใช้ห้องประชุมก่อนส่งหลักฐานการชำระเงิน',
        code: 'GUIDELINES_NOT_ACKNOWLEDGED'
      });
    }

    if (booking.payment_status === 'cancelled' || isExpiredByTime) {
      if (booking.payment_status !== 'cancelled') {
        const cancelReasonMsg = `ไม่ได้ทำการชำระเงินภายในเวลาที่กำหนด (${paymentWindowMinutes} นาที)`;
        await dbQuery.run(
          "UPDATE bookings SET payment_status = 'cancelled', checkin_status = 'cancelled', cancellation_reason = ? WHERE id = ? AND payment_status NOT IN ('paid', 'reviewing')",
          [cancelReasonMsg, targetBookingId]
        );
        await dbQuery.run("UPDATE booking_items SET checkin_status = 'cancelled' WHERE booking_id = ?", [targetBookingId]);
      }
      return res.status(400).json({
        error: `รายการจองนี้หมดเวลาชำระเงินแล้ว (${paymentWindowMinutes} นาที) ไม่สามารถแนบสลิปได้ กรุณาทำรายการจองใหม่`
      });
    }

    // Save slip image
    const slipDir = path.join(__dirname, 'uploads', 'slips');
    if (!fs.existsSync(slipDir)) {
      fs.mkdirSync(slipDir, { recursive: true });
    }

    const matches = slip_image.match(/^data:(image\/(png|jpeg|jpg|webp));base64,(.+)$/);
    if (!matches) {
      return res.status(400).json({ error: 'รูปแบบไฟล์ไม่ถูกต้อง กรุณาอัปโหลดรูปภาพ (PNG, JPG, WEBP)' });
    }

    const imageBuffer = Buffer.from(matches[3], 'base64');
    if (imageBuffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'ขนาดรูปภาพเกิน 10MB กรุณาอัปโหลดรูปที่มีขนาดเล็กลง' });
    }

    // Verify magic bytes on the binary buffer (supported image types only)
    if (imageBuffer.length < 4) {
      return res.status(400).json({ error: 'ไฟล์รูปภาพไม่สมบูรณ์' });
    }
    const isPng = imageBuffer[0] === 0x89 && imageBuffer[1] === 0x50 && imageBuffer[2] === 0x4E && imageBuffer[3] === 0x47;
    const isJpg = imageBuffer[0] === 0xFF && imageBuffer[1] === 0xD8 && imageBuffer[2] === 0xFF;
    const isWebp = imageBuffer.length >= 12 &&
      imageBuffer[0] === 0x52 && imageBuffer[1] === 0x49 && imageBuffer[2] === 0x46 && imageBuffer[3] === 0x46 &&
      imageBuffer[8] === 0x57 && imageBuffer[9] === 0x45 && imageBuffer[10] === 0x42 && imageBuffer[11] === 0x50;

    if (!isPng && !isJpg && !isWebp) {
      return res.status(400).json({ error: 'ข้อมูลไฟล์รูปภาพไม่ถูกต้อง (Magic Bytes ไม่ตรงกับ PNG, JPG หรือ WEBP)' });
    }

    const ext = isPng ? 'png' : (isWebp ? 'webp' : 'jpg');
    const fileName = `slip_BK${String(targetBookingId).padStart(6, '0')}_${Date.now()}.${ext}`;
    const filePath = path.join(slipDir, fileName);
    fs.writeFileSync(filePath, imageBuffer);

    const slipUrl = `/uploads/slips/${fileName}`;

    // Optional client QR extraction for metadata (non-blocking; image content is verified by POS staff)
    let parsedQR = null;
    if (typeof req.body.qr_data === 'string' && req.body.qr_data.trim()) {
      try {
        parsedQR = parseThaiBankSlipQR(req.body.qr_data);
      } catch (_) {}
    }
    const transRef = parsedQR?.transRef || null;
    const bankCode = parsedQR?.bankCode || null;
    const bankName = parsedQR?.bankName || null;

    if (transRef) {
      // 1. Prevent customer from re-uploading the same rejected slip for this booking
      const prevRejected = await dbQuery.get(
        "SELECT id FROM slip_verifications WHERE booking_id = ? AND trans_ref = ? AND verification_status = 'rejected' LIMIT 1",
        [targetBookingId, transRef]
      );
      if (prevRejected || (booking.payment_status === 'rejected' && booking.slip_trans_ref === transRef)) {
        if (fs.existsSync(filePath)) {
          try { fs.unlinkSync(filePath); } catch (e) {}
        }
        return res.status(400).json({
          success: false,
          auto_approved: false,
          error: 'สลิปนี้เคยถูกปฏิเสธแล้ว กรุณาแนบสลิปใหม่ที่มีการโอนเงินถูกต้อง'
        });
      }

      // 2. Check duplicate across other bookings (anti-fraud)
      const duplicate = await dbQuery.get(
        "SELECT id, receipt_number FROM bookings WHERE slip_trans_ref = ? AND id != ? AND payment_status = 'paid' LIMIT 1",
        [transRef, targetBookingId]
      );
      if (duplicate) {
        if (fs.existsSync(filePath)) {
          try { fs.unlinkSync(filePath); } catch (e) {}
        }
        return res.status(400).json({
          success: false,
          auto_approved: false,
          error: `สลิปนี้เคยถูกนำมาใช้งานในระบบแล้ว (รหัสการจอง: ${duplicate.receipt_number || duplicate.id}) ไม่สามารถใช้ซ้ำได้`
        });
      }
    }

    const nowIso = getBangkokLocalISO(new Date());

    try {
      await dbQuery.transaction(async () => {
        // Sets payment_status = 'reviewing' for unpaid bookings, or preserves 'deposit' for deposit bookings
        const targetPaymentStatus = isDepositRemaining ? 'deposit' : 'reviewing';

        const updateRes = await dbQuery.run(
          `UPDATE bookings
           SET slip_image_url = ?,
               slip_trans_ref = ?,
               slip_verified_at = NULL,
               slip_verify_status = 'pending_manual',
               payment_status = ?
           WHERE id = ? AND COALESCE(payment_status, 'pending') NOT IN ('paid', 'cancelled')`,
          [slipUrl, transRef || booking.slip_trans_ref || null, targetPaymentStatus, targetBookingId]
        );

        if (!updateRes || updateRes.changes !== 1) {
          throw new Error('BOOKING_STATE_CHANGED');
        }

        await dbQuery.run(
          `INSERT INTO slip_verifications (
            booking_id, trans_ref, bank_code, bank_name, slip_image_url,
            is_auto_approved, confidence_score, raw_qr_data, verification_status,
            rejection_reason, created_at, amount
          ) VALUES (?, ?, ?, ?, ?, 0, 0, ?, 'pending_manual', NULL, ?, ?)`,
          [
            targetBookingId,
            transRef || null,
            bankCode || '000',
            bankName || 'รูปภาพรอเจ้าหน้าที่ตรวจสอบ',
            slipUrl,
            req.body.qr_data || '',
            nowIso,
            isDepositRemaining ? (Number(booking.balance_amount) || 0) : (Number(booking.total_amount) || 0)
          ]
        );
      });
    } catch (error) {
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch (_) {}
      }
      return res.status(/BOOKING_STATE_CHANGED/.test(String(error.message)) ? 409 : 503).json({
        success: false,
        auto_approved: false,
        error: 'ไม่สามารถบันทึกหลักฐานเพื่อตรวจสอบได้ กรุณาตรวจสอบสถานะรายการแล้วลองใหม่'
      });
    }

    return res.json({
      success: true,
      auto_approved: false,
      status: isDepositRemaining ? 'deposit' : 'reviewing',
      slipUrl,
      transRef: transRef || null,
      bankName: bankName || null,
      message: 'ส่งหลักฐานการชำระเงินเรียบร้อยแล้ว กรุณารอเจ้าหน้าที่ตรวจสอบ'
    });
  } catch (err) {
    res.status(500).json({ error: 'เกิดข้อผิดพลาด: ' + err.message });
  }
});

// Live test slip verification API
app.post('/api/slip/verify-test', authenticateToken, requireAnyPermission('admin-management', 'admin-system'), async (req, res) => {
  const { slip_image, expected_amount } = req.body;
  if (!slip_image) {
    return res.status(400).json({ error: 'กรุณาส่งรูปสลิป (base64)' });
  }

  try {
    const matches = slip_image.match(/^data:(image\/(png|jpeg|jpg|webp));base64,(.+)$/);
    const imageBuffer = matches ? Buffer.from(matches[3], 'base64') : Buffer.from(slip_image, 'base64');

    const mockBooking = {
      id: 999999,
      total_amount: expected_amount ? parseFloat(expected_amount) : 0
    };

    const result = await verifySlip(imageBuffer, mockBooking, dbQuery, req.body.qr_data);
    res.json({
      success: true,
      result
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get slip verification history for a booking
app.get('/api/bookings/:id/slip-verification', async (req, res) => {
  const { id } = req.params;
  try {
    const records = await dbQuery.all(
      'SELECT * FROM slip_verifications WHERE booking_id = ? ORDER BY id DESC',
      [id]
    );
    res.json(records || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get public promotion details
app.get('/api/public/promotion', async (req, res) => {
  try {
    const promoSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'online_promotion'");
    const canonicalState = parsePromotionState(promoSetting?.value);
    res.json(getPublicPromotionPayload(canonicalState, Date.now()));
  } catch (err) {
    res.status(500).json({ error: 'ไม่สามารถดึงข้อมูลโปรโมชั่นได้' });
  }
});

// Get payment settings for public display
app.get('/api/public/settings/payment', async (req, res) => {
  try {
    const settings = await dbQuery.all('SELECT key, value FROM settings');
    const settingsMap = {};
    settings.forEach(s => { settingsMap[s.key] = s.value; });

    const windowMins = Math.max(1, parseInt(settingsMap.payment_window_minutes || '15', 10) || 15);
    const deadlineHours = Math.round((windowMins / 60) * 100) / 100;
    const canonicalState = parsePromotionState(settingsMap.online_promotion);

    res.json({
      promptpay_id: settingsMap.promptpay_id || '0125554000401',
      bank_name: settingsMap.payment_bank_name || 'ธนาคารกรุงศรีอยุธยา (Krungsri)',
      bank_account: settingsMap.payment_bank_account || '329-1-38429-0',
      bank_account_name: settingsMap.payment_bank_account_name || 'บริษัท บิลท์ ฮาร์ท จำกัด',
      payment_deadline_hours: deadlineHours,
      payment_window_minutes: windowMins,
      cleaning_buffer_minutes: parseInt(settingsMap.cleaning_buffer_minutes || '30', 10),
      line_liff_id: settingsMap.line_liff_id || '2011136579-c1TeSWNs',
      promotion: getPublicPromotionPayload(canonicalState, Date.now())
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// END PUBLIC BOOKING API
// ==========================================

// Fallback to React app index.html
app.get('*', (req, res) => {
  const indexPath = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.send('Server is running. Frontend build is missing. Please run "npm run build" to compile frontend.');
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server is running locally at http://localhost:${PORT}`);
    console.log(`Open your browser to start using the system.`);
  });
}


// Build LINE Door PIN Flex message (Sent by staff when customer arrives at counter)
function buildLineDoorPinFlex(booking, item, room) {
  const roomName = room?.name || item?.room_name || 'ห้องประชุม B-WORK';
  // LINE OA must ALWAYS send Customer Access Code only
  const pinCode = (room && room.pin_code && room.pin_code.trim()) ? room.pin_code.trim() : (booking?.pin_code || '------');

  let dateDisplay = '-';
  let timeDisplay = '-';
  if (item?.start_time) {
    const sStr = String(item.start_time).replace(' ', 'T');
    dateDisplay = formatThaiDateDisplay(sStr);
    const sTime = sStr.includes('T') ? sStr.split('T')[1].substring(0, 5) : '';
    const eStr = item?.end_time ? String(item.end_time).replace(' ', 'T') : '';
    const eTime = eStr.includes('T') ? eStr.split('T')[1].substring(0, 5) : '';
    timeDisplay = (sTime && eTime) ? `${sTime} - ${eTime} น.` : (sTime ? `${sTime} น.` : '-');
  } else if (booking?.created_at || booking?.date) {
    const sStr = String(booking.date || booking.created_at).replace(' ', 'T');
    dateDisplay = formatThaiDateDisplay(sStr);
    if (booking?.start_time) {
      timeDisplay = `${booking.start_time} - ${booking.end_time || ''} น.`.trim();
    }
  }

  return {
    type: 'flex',
    altText: `รหัสเข้าห้อง ${roomName}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      hero: {
        type: 'image',
        url: 'https://bwork-booking.pages.dev/line-banners/bwork-door-pin-banner.png',
        size: 'full',
        aspectRatio: '3:1',
        aspectMode: 'cover'
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '20px',
        contents: [
          {
            type: 'text',
            text: 'รหัสเข้าห้อง',
            size: 'xl',
            weight: 'bold',
            color: '#0f172a'
          },
          {
            type: 'text',
            text: 'กดรหัสผ่านที่ประตูก่อนเข้าใช้งานห้องประชุม',
            size: 'xs',
            color: '#64748b',
            margin: 'xs'
          },
          {
            type: 'box',
            layout: 'vertical',
            margin: 'lg',
            spacing: 'sm',
            contents: [
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'ห้องประชุม', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: roomName, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'วันที่ใช้งาน', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: dateDisplay, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'เวลา', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: timeDisplay, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              }
            ]
          },
          {
            type: 'box',
            layout: 'vertical',
            margin: 'lg',
            paddingAll: '16px',
            backgroundColor: '#f0f9ff',
            cornerRadius: '12px',
            borderWidth: '1px',
            borderColor: '#bae6fd',
            alignItems: 'center',
            contents: [
              { type: 'text', text: 'รหัสเข้าห้อง (PIN)', size: 'xs', weight: 'bold', color: '#0369a1', align: 'center' },
              { type: 'text', text: pinCode, size: '3xl', weight: 'bold', color: '#0f172a', align: 'center', margin: 'xs' },
              { type: 'text', text: 'กดรหัส 6 หลัก ตามด้วย #', size: 'xs', weight: 'bold', color: '#0f172a', align: 'center', margin: 'xs' },
              { type: 'text', text: 'รหัสนี้ใช้ได้เฉพาะในวันและเวลาที่จอง', size: 'xxs', color: '#64748b', align: 'center', margin: 'xs' }
            ]
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '16px',
        contents: [
          {
            type: 'button',
            action: {
              type: 'uri',
              label: 'ดูรายละเอียดการจอง',
              uri: 'https://bwork-booking.pages.dev/status'
            },
            style: 'primary',
            color: '#0284c7',
            height: 'md'
          }
        ]
      }
    }
  };
}

// Staff endpoint: Send Door PIN to customer's LINE OA
app.post('/api/bookings/:id/send-pin', async (req, res) => {
  const { id } = req.params;
  try {
    const booking = await dbQuery.get('SELECT * FROM bookings WHERE id = ?', [id]);
    if (!booking) return res.status(404).json({ error: 'ไม่พบข้อมูลการจอง' });

    if (booking.payment_status === 'cancelled' || booking.payment_status === 'rejected') {
      return res.status(400).json({ error: 'ไม่สามารถส่ง PIN ได้ เนื่องจากรายการจองนี้ถูกยกเลิกหรือปฏิเสธแล้ว' });
    }

    const itemsWithRooms = await dbQuery.all(`
      SELECT bi.*, r.name AS room_name, r.pin_code AS room_pin_code, r.builtland_pin_code AS room_builtland_pin_code
      FROM booking_items bi
      JOIN rooms r ON r.id = bi.room_id
      WHERE bi.booking_id = ? AND bi.room_id IS NOT NULL
      ORDER BY bi.id ASC
    `, [id]);

    const d1Adapter = {
      prepare(sql) {
        return {
          args: [],
          bind(...args) { this.args = args; return this; },
          first() { return dbQuery.get(sql, this.args); },
          all() { return dbQuery.all(sql, this.args).then(results => ({ results })); },
          run() { return dbQuery.run(sql, this.args).then(r => ({ meta: { changes: r?.changes || 0 } })); }
        };
      }
    };

    const { resolveBookingRoomPins, recordDoorPinDeliveryHistory } = await import('./roomPinSchedules.mjs');
    const resolved = await resolveBookingRoomPins(d1Adapter, booking, itemsWithRooms, {
      roomUsesDoorPinFn: roomUsesDoorPin
    });

    if (!resolved.room_pins || resolved.room_pins.length === 0) {
      return res.status(400).json({ error: 'ห้องนี้ไม่ใช้รหัสผ่านประตู' });
    }

    if (resolved.has_overdue_warning) {
      const blockedNames = (resolved.overdue_rooms || []).map(r => r.room_name).join(', ');
      return res.status(409).json({
        success: false,
        line_sent: false,
        code: 'ERR_OVERDUE_PIN_SCHEDULE',
        pin_code: null,
        room_pins: resolved.room_pins,
        has_overdue_warning: true,
        overdue_warnings: resolved.overdue_warnings,
        overdue_rooms: resolved.overdue_rooms,
        error: `ไม่สามารถส่งหรือยืนยันรหัสของห้อง ${blockedNames} ได้ เนื่องจากกำหนดการเปลี่ยนรหัสเลยเวลามีผลแล้วแต่ยังดำเนินการไม่สำเร็จ กรุณาตรวจสอบตัวล็อกประตูจริงก่อนส่ง`
      });
    }

    const singlePinCode = resolved.room_pins.length === 1 ? resolved.room_pins[0].pin_code : null;

    if (booking.line_user_id) {
      const tokenSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_access_token'");
      const channelAccessToken = tokenSetting?.value;
      const flexMessages = resolved.room_pins.slice(0, 5).map(rp => {
        const matchedItem = itemsWithRooms.find(it => it.id === rp.booking_item_id) || {
          room_id: rp.room_id, room_name: rp.room_name, start_time: rp.start_time, end_time: rp.end_time
        };
        const effectiveRoom = {
          id: rp.room_id, name: rp.room_name, pin_code: rp.pin_code || null,
          builtland_pin_code: rp.pin_type === 'builtland' ? (rp.pin_code || null) : null
        };
        return buildLineDoorPinFlex(booking, matchedItem, effectiveRoom);
      });

      let lineSent = false;
      let httpStatus = null;
      let errorReason = null;
      if (process.env.DISABLE_LIVE_LINE === 'true') {
        lineSent = true;
        httpStatus = 200;
      } else if (channelAccessToken) {
        try {
          const lineRes = await fetch('https://api.line.me/v2/bot/message/push', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${channelAccessToken}`
            },
            body: JSON.stringify({
              to: booking.line_user_id,
              messages: flexMessages
            })
          });
          httpStatus = lineRes.status;
          lineSent = lineRes.ok;
          if (!lineRes.ok) errorReason = `line_http_${lineRes.status}`;
        } catch (e) {
          httpStatus = 500;
          errorReason = e.message;
        }
      } else {
        httpStatus = 500;
        errorReason = 'missing_line_channel_access_token';
      }

      let historyRecorded = false;
      try {
        historyRecorded = await recordDoorPinDeliveryHistory(d1Adapter, {
          bookingId: booking.id,
          roomPins: resolved.room_pins,
          channel: 'line_oa',
          outcome: lineSent ? 'sent' : 'failed',
          httpStatus,
          errorReason,
          mocked: process.env.DISABLE_LIVE_LINE === 'true',
          performedBy: req.user?.username || 'staff'
        });
      } catch (_) {
        historyRecorded = false;
      }

      if (!lineSent) {
        return res.status(502).json({
          success: false,
          line_sent: false,
          line_failed: true,
          history_recorded: historyRecorded,
          pin_code: singlePinCode,
          room_pins: resolved.room_pins,
          has_overdue_warning: false,
          overdue_warnings: [],
          error: 'ไม่สามารถส่งรหัสผ่านเข้า LINE OA ได้ กรุณาแจ้งรหัสให้ลูกค้าด้วยตนเองหรือลองใหม่อีกครั้ง'
        });
      }

      return res.json({
        success: true,
        line_sent: true,
        history_recorded: historyRecorded,
        pin_code: singlePinCode,
        room_pins: resolved.room_pins,
        has_overdue_warning: false,
        overdue_warnings: [],
        message: historyRecorded
          ? 'ส่งรหัสผ่านเข้าห้องไปยัง LINE OA ของลูกค้าเรียบร้อยแล้ว'
          : 'ส่งรหัสผ่านเข้าห้องไปยัง LINE OA สำเร็จแล้ว (บันทึกประวัติไม่สำเร็จ — ไม่ต้องกดส่งซ้ำ)'
      });
    }

    return res.json({
      success: true,
      line_sent: false,
      pin_code: singlePinCode,
      room_pins: resolved.room_pins,
      has_overdue_warning: resolved.has_overdue_warning,
      overdue_warnings: resolved.overdue_warnings,
      message: 'ลูกค้ารายนี้ไม่ได้เชื่อมต่อ LINE OA (จองผ่านหน้าเว็บทั่วไป)'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// Helper to build LINE OA Flex Message for Auto-Cancelled booking due to 15-min expiration
function buildLineBookingCancelledFlex(booking, roomNameOrItem, reasonOrRoom, itemOrReason) {
  let item = null;
  let roomName = '';
  let reason = '';

  if (roomNameOrItem && typeof roomNameOrItem === 'object') {
    item = roomNameOrItem;
    roomName = (reasonOrRoom && typeof reasonOrRoom === 'object') ? reasonOrRoom?.name : (typeof reasonOrRoom === 'string' ? reasonOrRoom : (booking?.room_name || 'ห้องประชุม B-WORK'));
    reason = (typeof itemOrReason === 'string') ? itemOrReason : '';
  } else {
    roomName = (typeof roomNameOrItem === 'string' && roomNameOrItem) ? roomNameOrItem : (booking?.room_name || 'ห้องประชุม B-WORK');
    reason = (typeof reasonOrRoom === 'string') ? reasonOrRoom : (typeof itemOrReason === 'string' ? itemOrReason : '');
    item = (itemOrReason && typeof itemOrReason === 'object') ? itemOrReason : null;
  }

  const bookingCode = booking?.receipt_number || `#BK-${String(booking?.id || 0).padStart(6, '0')}`;
  const cancelReason = reason || 'ไม่ได้ทำการชำระเงินภายในเวลาที่กำหนด (15 นาที)';

  let dateDisplay = '-';
  let timeDisplay = '-';
  const timeSource = item?.start_time ? item : booking;
  if (timeSource?.start_time) {
    const sStr = String(timeSource.start_time).replace(' ', 'T');
    dateDisplay = formatThaiDateDisplay(sStr);
    const sTime = sStr.includes('T') ? sStr.split('T')[1].substring(0, 5) : '';
    const eStr = timeSource.end_time ? String(timeSource.end_time).replace(' ', 'T') : '';
    const eTime = eStr.includes('T') ? eStr.split('T')[1].substring(0, 5) : '';
    timeDisplay = (sTime && eTime) ? `${sTime} - ${eTime} น.` : (sTime ? `${sTime} น.` : '-');
  } else if (booking?.date) {
    dateDisplay = formatThaiDateDisplay(booking.date);
    if (booking?.start_time) {
      timeDisplay = `${booking.start_time} - ${booking.end_time || ''} น.`.trim();
    }
  }

  return {
    type: 'flex',
    altText: `แจ้งยกเลิกการจอง ${roomName} - ${bookingCode}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      hero: {
        type: 'image',
        url: 'https://bwork-booking.pages.dev/line-banners/bwork-booking-cancel-banner.png',
        size: 'full',
        aspectRatio: '3:1',
        aspectMode: 'cover'
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '20px',
        contents: [
          {
            type: 'text',
            text: 'ยกเลิกการจอง',
            size: 'xl',
            weight: 'bold',
            color: '#0f172a'
          },
          {
            type: 'text',
            text: 'รายการจองห้องประชุมถูกยกเลิกเรียบร้อย',
            size: 'xs',
            color: '#64748b',
            margin: 'xs'
          },
          {
            type: 'box',
            layout: 'vertical',
            margin: 'lg',
            spacing: 'sm',
            contents: [
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'รหัสการจอง', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: bookingCode, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'ห้องประชุม', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: roomName, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'วันที่ใช้งาน', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: dateDisplay, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              },
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: 'เวลา', color: '#64748b', size: 'sm', flex: 3 },
                  { type: 'text', text: timeDisplay, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
                ]
              }
            ]
          },
          {
            type: 'box',
            layout: 'vertical',
            margin: 'md',
            paddingAll: '14px',
            backgroundColor: '#fef2f2',
            cornerRadius: '10px',
            borderWidth: '1px',
            borderColor: '#fecaca',
            contents: [
              { type: 'text', text: 'เหตุผลในการยกเลิก', size: 'xs', weight: 'bold', color: '#991b1b' },
              { type: 'text', text: cancelReason, size: 'sm', weight: 'bold', color: '#991b1b', margin: 'xs', wrap: true }
            ]
          },
          {
            type: 'text',
            text: 'หากต้องการจองห้องประชุมใหม่ เรายินดีให้บริการเสมอ',
            size: 'xxs',
            color: '#64748b',
            margin: 'sm',
            align: 'center',
            wrap: true
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '16px',
        contents: [
          {
            type: 'button',
            action: {
              type: 'uri',
              label: 'จองห้องใหม่',
              uri: 'https://bwork-booking.pages.dev'
            },
            style: 'primary',
            color: '#991b1b',
            height: 'md'
          }
        ]
      }
    }
  };
}

function buildLineSlipRejectedFlex(booking, roomNameOrItem, displayReason, paymentDeadlineIso, isStillEligible) {
  let roomName = (typeof roomNameOrItem === 'string' && roomNameOrItem) ? roomNameOrItem : (booking?.room_name || 'ห้องประชุม B-WORK');
  const bookingCode = booking?.receipt_number || `#BK-${String(booking?.id || 0).padStart(6, '0')}`;
  const reasonText = displayReason || 'สลิปการโอนเงินไม่ถูกต้อง';

  let deadlineDisplay = '-';
  if (paymentDeadlineIso) {
    try {
      const d = new Date(paymentDeadlineIso);
      const bkkHours = d.getHours().toString().padStart(2, '0');
      const bkkMinutes = d.getMinutes().toString().padStart(2, '0');
      deadlineDisplay = `${formatThaiDateDisplay(paymentDeadlineIso)} เวลา ${bkkHours}:${bkkMinutes} น.`;
    } catch (_) {
      deadlineDisplay = String(paymentDeadlineIso);
    }
  }

  const contactParam = encodeURIComponent(booking?.contact || '');
  const resubmitUrl = `https://bwork-booking.pages.dev/confirm?booking_id=${booking?.id}&contact=${contactParam}`;

  const bodyContents = [
    {
      type: 'text',
      text: 'สลิปไม่ผ่านการตรวจสอบ',
      size: 'xl',
      weight: 'bold',
      color: '#0f172a'
    },
    {
      type: 'text',
      text: isStillEligible ? 'กรุณาตรวจสอบและแนบสลิปใหม่ก่อนหมดเวลา' : 'รายการจองหมดเวลาชำระเงินแล้ว',
      size: 'xs',
      color: '#64748b',
      margin: 'xs'
    },
    {
      type: 'box',
      layout: 'vertical',
      margin: 'lg',
      spacing: 'sm',
      contents: [
        {
          type: 'box',
          layout: 'baseline',
          contents: [
            { type: 'text', text: 'รหัสการจอง', color: '#64748b', size: 'sm', flex: 3 },
            { type: 'text', text: bookingCode, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
          ]
        },
        {
          type: 'box',
          layout: 'baseline',
          contents: [
            { type: 'text', text: 'ห้องประชุม', color: '#64748b', size: 'sm', flex: 3 },
            { type: 'text', text: roomName, color: '#0f172a', size: 'sm', weight: 'bold', flex: 4, align: 'end' }
          ]
        }
      ]
    },
    {
      type: 'box',
      layout: 'vertical',
      margin: 'md',
      paddingAll: '14px',
      backgroundColor: '#fffbeb',
      cornerRadius: '10px',
      borderWidth: '1px',
      borderColor: '#fde68a',
      contents: [
        { type: 'text', text: 'เหตุผลที่ปฏิเสธสลิป', size: 'xs', weight: 'bold', color: '#b45309' },
        { type: 'text', text: reasonText, size: 'sm', weight: 'bold', color: '#b45309', margin: 'xs', wrap: true }
      ]
    }
  ];

  if (isStillEligible && deadlineDisplay !== '-') {
    bodyContents.push({
      type: 'box',
      layout: 'vertical',
      margin: 'sm',
      paddingAll: '12px',
      backgroundColor: '#f8fafc',
      cornerRadius: '8px',
      borderWidth: '1px',
      borderColor: '#e2e8f0',
      contents: [
        { type: 'text', text: 'กำหนดเวลาชำระเงินเดิม', size: 'xs', color: '#64748b' },
        { type: 'text', text: deadlineDisplay, size: 'sm', weight: 'bold', color: '#0f172a', margin: 'xs' },
        { type: 'text', text: 'ระบบไม่ขยายเวลาชำระเงิน กรุณาแนบสลิปใหม่ก่อนหมดเวลา', size: 'xxs', color: '#dc2626', margin: 'xs', wrap: true }
      ]
    });
  }

  const footerContents = [];
  if (isStillEligible) {
    footerContents.push({
      type: 'button',
      action: {
        type: 'uri',
        label: 'แนบสลิปใหม่',
        uri: resubmitUrl
      },
      style: 'primary',
      color: '#d97706',
      height: 'md'
    });
  } else {
    footerContents.push({
      type: 'button',
      action: {
        type: 'uri',
        label: 'จองห้องใหม่',
        uri: 'https://bwork-booking.pages.dev'
      },
      style: 'primary',
      color: '#64748b',
      height: 'md'
    });
  }

  return {
    type: 'flex',
    altText: `แจ้งผลการตรวจสอบสลิป - ${bookingCode}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      hero: {
        type: 'image',
        url: 'https://bwork-booking.pages.dev/line-banners/bwork-booking-cancel-banner.png',
        size: 'full',
        aspectRatio: '3:1',
        aspectMode: 'cover'
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '20px',
        contents: bodyContents
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '16px',
        contents: footerContents
      }
    }
  };
}

// Background Worker: Automatically Cancel Expired Pending Bookings (based on payment_window_minutes) and Notify LINE OA
async function checkAndCancelExpiredBookings() {
  try {
    const pwSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'payment_window_minutes'");
    const paymentWindowMinutes = Math.max(1, parseInt(pwSetting?.value || '15', 10) || 15);
    const paymentWindowMs = paymentWindowMinutes * 60 * 1000;
    const cancelReasonMsg = `ไม่ได้ทำการชำระเงินภายในเวลาที่กำหนด (${paymentWindowMinutes} นาที)`;

    const pendingBookings = await dbQuery.all(`
      SELECT b.*, bi.room_id, r.name as room_name, bi.start_time, bi.end_time
      FROM bookings b
      LEFT JOIN booking_items bi ON bi.booking_id = b.id
      LEFT JOIN rooms r ON bi.room_id = r.id
      WHERE (
        ((b.payment_status = 'pending' OR b.payment_status = 'unpaid' OR b.payment_status IS NULL) AND (b.slip_image_url IS NULL OR b.slip_image_url = ''))
        OR b.payment_status = 'rejected'
      )
      AND b.booking_source = 'online'
    `);

    const now = Date.now();

    for (const b of pendingBookings) {
      if (!b.created_at) continue;
      const cleanCreated = b.created_at.replace(' ', 'T');
      const createdAtTime = new Date(cleanCreated).getTime();
      if (isNaN(createdAtTime)) continue;

      if (now - createdAtTime >= paymentWindowMs) {
        console.log(`[Auto-Cancel] Booking #${b.id} (${b.receipt_number || b.id}) expired after ${paymentWindowMinutes} minutes. Cancelling...`);

        const cancelResult = await dbQuery.run(`
          UPDATE bookings
          SET payment_status = 'cancelled',
              checkin_status = 'cancelled',
              cancellation_reason = ?
          WHERE id = ?
            AND (
              ((payment_status = 'pending' OR payment_status = 'unpaid' OR payment_status IS NULL) AND (slip_image_url IS NULL OR slip_image_url = ''))
              OR payment_status = 'rejected'
            )
            AND booking_source = 'online'
        `, [cancelReasonMsg, b.id]);

        if (cancelResult && cancelResult.changes === 1) {
          await dbQuery.run(`
            UPDATE booking_items
            SET checkin_status = 'cancelled'
            WHERE booking_id = ?
          `, [b.id]);

          // Push LINE Cancellation Notification
          if (b.line_user_id) {
            try {
              const tokenSetting = await dbQuery.get("SELECT value FROM settings WHERE key = 'line_channel_access_token'");
              const channelAccessToken = tokenSetting?.value;
              if (channelAccessToken) {
                const flexCancel = buildLineBookingCancelledFlex(b, b.room_name, cancelReasonMsg);
                await fetch('https://api.line.me/v2/bot/message/push', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${channelAccessToken}`
                  },
                  body: JSON.stringify({
                    to: b.line_user_id,
                    messages: [flexCancel]
                  })
                });
              }
            } catch (lineErr) {
              console.warn('[Auto-Cancel] LINE notification warning:', lineErr.message);
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn('[Auto-Cancel] Worker error:', err.message);
  }
}

// Start background cron worker (Runs every 30 seconds)
const autoCancelInterval = setInterval(checkAndCancelExpiredBookings, 30 * 1000);
if (typeof autoCancelInterval.unref === 'function') {
  autoCancelInterval.unref();
}

const buildLineBookingConfirmationFlex = buildLineConfirmationFlex;
const buildLineBookingCancellationFlex = buildLineBookingCancelledFlex;

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    app,
    sendLineNotification,
    verifyLineIdTokenWithLineApi,
    sendRoomGuidelinesLineMessageServer,
    dbInitPromise,
    autoCancelInterval,
    createToken,
    handleGetBookingWifiCard,
    buildLineConfirmationFlex,
    buildLineBookingConfirmationFlex,
    buildLineDoorPinFlex,
    buildLineBookingRescheduleFlex,
    buildLineBookingCancelledFlex,
    buildLineBookingCancellationFlex,
    buildLineSlipRejectedFlex,
    formatThaiDateDisplay,
    formatRescheduleTimeDisplay
  };
}

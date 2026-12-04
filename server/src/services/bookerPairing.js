// Booker pairing service — pairing codes, claims, device tokens, PINs, audit.
// The claim is processed by the Firebase watcher (bookerWatcher.js), never
// by a phone talking to this server directly (plan §2.1).
//
// Security notes:
// - Pairing codes are stored hashed (sha256); the plaintext is shown to the
//   desk once, at generation, and never stored or returned afterwards.
// - A code is single-use and lives 10 minutes (D5). Generating a new code
//   for a booker deletes that booker's unclaimed codes (plan §3).
// - A device token is a personal_access_tokens row named 'booker_device'.
//   It is a Bearer credential for /api/booker/* ONLY (the web auth layer
//   rejects it — see auth.js). It dies after 90 days unused (plan §3) and
//   has a 365-day absolute backstop expiry.
// - Datetimes are stored as UTC 'YYYY-MM-DD HH:MM:SS' and compared in JS,
//   so the same code behaves identically on the SQLite and MySQL drivers
//   (their NOW()/CURRENT_TIMESTAMP timezones differ).
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const bookerFirebase = require('./bookerFirebase');

const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // D5: 10 minutes, single-use
const DEVICE_TOKEN_UNUSED_DAYS = 90;
const DEVICE_TOKEN_MAX_DAYS = 365;
const FIREBASE_PROJECT_ID = 'karobar-app-399ae'; // Legacy: the original single test project. The live project now comes from the shop's own Firebase config (bookerFirebase.js) — see the v2 QR payload.
const BOOKER_PIN_MODULE = 'booker';

// PINs that are too easy to guess — never generated for a booker. Mirrors
// the operator-PIN exclusion list (operatorPins.js TRIVIAL_PINS).
const TRIVIAL_MANUAL_CODES = new Set([
  '000000', '111111', '222222', '333333', '444444',
  '555555', '666666', '777777', '888888', '999999',
  '123456', '654321', '012345',
]);

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

// Format a Date as UTC 'YYYY-MM-DD HH:MM:SS' (driver-neutral storage).
function formatDbDatetime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

// Parse a DB datetime string as UTC (the format above, or an ISO string).
function parseDbDatetime(s) {
  if (!s) return null;
  if (s instanceof Date) return s;
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function getBusinessName() {
  const [rows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1');
  const name = rows.length && rows[0].store_name ? String(rows[0].store_name) : '';
  return name || 'Karobar App';
}

async function audit(event, { bookerUserId = null, deviceId = null, actorUserId = null, detail = null } = {}) {
  try {
    await pool.query(
      'INSERT INTO booker_audit_log (event, booker_user_id, device_id, actor_user_id, detail) VALUES (?, ?, ?, ?, ?)',
      [event, bookerUserId, deviceId, actorUserId, detail === null ? null : JSON.stringify(detail)]
    );
  } catch (e) {
    // The audit trail must never break the flow it records.
    console.error('[booker] audit write failed:', e.message);
  }
}

// Generate a fresh pairing code for a booker. Returns the plaintext codes
// (shown to the desk once) + the QR payload. Any unclaimed code for the
// same booker is deleted first (plan §3: generating a new code revokes the
// previous unclaimed one).
async function generatePairingCode({ bookerUserId, createdByUserId }) {
  const [users] = await pool.query(
    'SELECT id, name, email, status FROM users WHERE id = ? LIMIT 1',
    [bookerUserId]
  );
  if (!users.length) {
    const err = new Error('Booker not found');
    err.status = 404;
    throw err;
  }
  const booker = users[0];
  if ((booker.status || 'active') !== 'active') {
    const err = new Error('Booker account is inactive');
    err.status = 422;
    throw err;
  }
  const [roleRows] = await pool.query(
    `SELECT r.name FROM roles r
     JOIN model_has_roles mhr ON mhr.role_id = r.id
     WHERE mhr.model_type IN ('App\\\\Models\\\\User', 'AppModelsUser') AND mhr.model_id = ? AND r.name = 'Booker'`,
    [bookerUserId]
  );
  if (!roleRows.length) {
    const err = new Error('User is not a Booker (missing the Booker role)');
    err.status = 422;
    throw err;
  }

  const businessName = await getBusinessName();
  const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS);

  let code;
  let manualCode;
  for (let attempt = 0; attempt < 200; attempt++) {
    code = crypto.randomBytes(16).toString('hex'); // 32 hex chars
    manualCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    if (TRIVIAL_MANUAL_CODES.has(manualCode)) continue;
    const [clash] = await pool.query(
      'SELECT id FROM booker_pairing_codes WHERE code_hash = ? OR manual_code_hash = ? LIMIT 1',
      [sha256(code), sha256(manualCode)]
    );
    if (!clash.length) break;
    code = null;
    manualCode = null;
  }
  if (!code) {
    const err = new Error('Could not generate a fresh pairing code');
    err.status = 500;
    throw err;
  }

  const [superseded] = await pool.query(
    'DELETE FROM booker_pairing_codes WHERE booker_user_id = ? AND claimed_at IS NULL',
    [bookerUserId]
  );
  await pool.query(
    `INSERT INTO booker_pairing_codes
       (code_hash, manual_code_hash, booker_user_id, business_name, expires_at, created_by_user_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [sha256(code), sha256(manualCode), bookerUserId, businessName, formatDbDatetime(expiresAt), createdByUserId]
  );
  await audit('pairing_code.generate', {
    bookerUserId,
    actorUserId: createdByUserId,
    detail: { business_name: businessName, superseded_unclaimed: superseded.affectedRows || 0 },
  });

  // The QR payload (plan §3, adapted for the Firebase mailbox in §2.1):
  // version + Firebase project + business name + code + expiry. No secrets,
  // no tokens, no passwords — the code is single-use and dies in 10 minutes.
  //
  // v2 (Stage 2 Firebase, per-shop): the payload ALSO carries the shop's
  // PUBLIC Firebase web config (`w`) so the phone can init Firebase for
  // THAT shop's project — one app works for every shop, no baked-in
  // project. `project` is kept for backward compatibility (the Stage 1 app
  // checks it). When the shop has not configured Firebase, `w` is absent
  // and `project` is null — the app must refuse to pair and tell the user
  // to ask the desk to set up Firebase on the Bookers page.
  const fb = await bookerFirebase.getQrFirebase();
  const qrPayload = {
    v: 2,
    project: fb.project,
    ...(fb.webConfig ? { w: fb.webConfig } : {}),
    b: businessName,
    c: code,
    e: expiresAt.getTime(),
  };
  return {
    code,
    manualCode,
    expiresAt,
    businessName,
    booker: { id: booker.id, name: booker.name, email: booker.email },
    qrPayload,
  };
}

// Create a device token for a booker user (personal_access_tokens row named
// 'booker_device'). Returns the Sanctum-style plain text "<id>|<random>".
// `conn` defaults to the pool; pass a transaction connection to keep the
// token insert atomic with the pairing insert.
async function createBookerDeviceToken(userId, conn = pool) {
  const plain = crypto.randomBytes(32).toString('hex');
  const hashed = sha256(plain);
  const expiresAt = new Date(Date.now() + DEVICE_TOKEN_MAX_DAYS * 24 * 3600 * 1000);
  const [res] = await conn.query(
    `INSERT INTO personal_access_tokens
       (tokenable_type, tokenable_id, name, token, abilities, expires_at)
     VALUES (?, ?, 'booker_device', ?, '["booker"]', ?)`,
    ['App\\Models\\User', userId, hashed, formatDbDatetime(expiresAt)]
  );
  return { plainText: `${res.insertId}|${plain}`, tokenId: res.insertId, expiresAt };
}

// Process one pairing claim (called by the Firebase watcher). The claim
// carries either the QR code or the 6-digit manual code, plus the phone's
// device ID. Returns { ok: true, ... } on success or { ok: false, error,
// message } on refusal. The claim service runs sequentially in the watcher,
// so the code-burn + pairing insert cannot race another claim.
async function processClaim({ code, deviceId, deviceName = null, claimUid = null }) {
  const fail = async (error, message, extra = {}) => {
    await audit('pairing_claim.failed', {
      deviceId: deviceId || null,
      detail: { error, ...extra },
    });
    return { ok: false, error, message };
  };
  const rawCode = String(code || '').trim();
  if (!rawCode || !deviceId) {
    return fail('invalid_claim', 'A pairing code and a device ID are required.');
  }
  const hash = sha256(rawCode);
  const [rows] = await pool.query(
    'SELECT * FROM booker_pairing_codes WHERE code_hash = ? OR manual_code_hash = ? LIMIT 1',
    [hash, hash]
  );
  if (!rows.length) {
    return fail('invalid_code', 'Pairing code not recognized. Ask the order desk to generate a fresh QR in Karobar-App.');
  }
  const codeRow = rows[0];
  if (codeRow.claimed_at) {
    return fail('already_claimed', 'This pairing code was already used. Ask the order desk to generate a fresh QR in Karobar-App.');
  }
  const expires = parseDbDatetime(codeRow.expires_at);
  if (!expires || expires.getTime() < Date.now()) {
    return fail('expired', 'This pairing code has expired. Ask the order desk to generate a fresh QR in Karobar-App.');
  }
  const [activeForDevice] = await pool.query(
    'SELECT id FROM booker_pairings WHERE device_id = ? AND revoked_at IS NULL LIMIT 1',
    [deviceId]
  );
  if (activeForDevice.length) {
    return fail('device_already_paired', 'This phone is already paired. Disconnect first, then pair again.', { booker_user_id: codeRow.booker_user_id });
  }
  const [users] = await pool.query(
    'SELECT id, name, email, status FROM users WHERE id = ? LIMIT 1',
    [codeRow.booker_user_id]
  );
  if (!users.length || (users[0].status || 'active') !== 'active') {
    return fail('booker_inactive', 'This booker account is inactive. Ask the order desk for help.');
  }
  const booker = users[0];

  // Burn the code + create the pairing + token atomically. A second claim
  // with the same code (or the same device) arriving later sees claimed_at
  // set / the active pairing and is refused above.
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      'UPDATE booker_pairing_codes SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL',
      [formatDbDatetime(new Date()), codeRow.id]
    );
    const token = await createBookerDeviceToken(booker.id, conn);
    const [pairingRes] = await conn.query(
      `INSERT INTO booker_pairings (device_id, booker_user_id, device_token_id, paired_at)
       VALUES (?, ?, ?, ?)`,
      [deviceId, booker.id, token.tokenId, formatDbDatetime(new Date())]
    );
    await conn.commit();
    await audit('pairing.claim', {
      bookerUserId: booker.id,
      deviceId,
      detail: { pairing_id: pairingRes.insertId, device_name: deviceName, claim_uid: claimUid },
    });
    return {
      ok: true,
      device_token: token.plainText,
      pairing_id: pairingRes.insertId,
      booker: { id: booker.id, name: booker.name, email: booker.email },
      business_name: codeRow.business_name,
      scope: [
        'view products, prices and stock',
        'view and add permitted shops',
        'send order requests',
      ],
      scope_does_not_include: [
        'create invoices', 'take payments', 'change stock',
      ],
    };
  } catch (e) {
    await conn.rollback();
    // The SQLite partial unique index (or a racing claim) refuses a second
    // active pairing for the same device — report it as a refusal, not a 500.
    if (/UNIQUE constraint failed|Duplicate entry/i.test(e.message)) {
      return fail('device_already_paired', 'This phone is already paired. Disconnect first, then pair again.');
    }
    throw e;
  } finally {
    conn.release();
  }
}

// Revoke a pairing: mark it revoked and delete its device token, so the
// next call from that token gets 401. Returns true when a pairing was revoked.
async function revokePairing(pairingId, actorUserId = null) {
  const [rows] = await pool.query(
    'SELECT * FROM booker_pairings WHERE id = ? LIMIT 1',
    [pairingId]
  );
  if (!rows.length || rows[0].revoked_at) return false;
  const pairing = rows[0];
  await pool.query(
    'UPDATE booker_pairings SET revoked_at = ?, revoked_by_user_id = ? WHERE id = ?',
    [formatDbDatetime(new Date()), actorUserId, pairingId]
  );
  if (pairing.device_token_id) {
    await pool.query('DELETE FROM personal_access_tokens WHERE id = ?', [pairing.device_token_id]);
  }
  await audit('pairing.revoke', {
    bookerUserId: pairing.booker_user_id,
    deviceId: pairing.device_id,
    actorUserId,
    detail: { pairing_id: pairingId },
  });
  return true;
}

async function revokePairingForDevice(deviceId, actorUserId = null) {
  const [rows] = await pool.query(
    'SELECT id FROM booker_pairings WHERE device_id = ? AND revoked_at IS NULL LIMIT 1',
    [deviceId]
  );
  if (!rows.length) return false;
  return revokePairing(rows[0].id, actorUserId);
}

// Verify a booker PIN (operator-PIN pattern, module 'booker'). Returns
// { valid: true } or { valid: false, reason }. A wrong PIN never reveals
// whether the booker exists.
async function verifyBookerPin(bookerUserId, pin) {
  const rawPin = String(pin || '').trim();
  if (!/^\d{4}$/.test(rawPin)) return { valid: false, reason: 'invalid_format' };
  const [rows] = await pool.query(
    `SELECT pin_hash FROM operator_pins
     WHERE owner_type = 'user' AND owner_id = ? AND module IN ('booker', 'all')`,
    [bookerUserId]
  );
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop
    if (await bcrypt.compare(rawPin, row.pin_hash)) return { valid: true };
  }
  return { valid: false, reason: 'invalid_pin' };
}

// PIN verify rate limiting — mirrors operatorPins (5 fails / 2 min → 60 s
// lockout 429), keyed per device instead of per IP (the phone has no
// stable IP; the device ID is the identity that matters here).
const PIN_MAX_FAILED = 5;
const PIN_FAILURE_WINDOW_MS = 2 * 60 * 1000;
const PIN_LOCKOUT_MS = 60 * 1000;
const pinBuckets = new Map(); // deviceId -> { failures: [ts], lockedUntil: ts|null }

function pinLockoutSeconds(deviceId) {
  const bucket = pinBuckets.get(deviceId);
  if (!bucket || !bucket.lockedUntil) return 0;
  const remaining = Math.ceil((bucket.lockedUntil - Date.now()) / 1000);
  if (remaining <= 0) {
    bucket.lockedUntil = null;
    bucket.failures = [];
    return 0;
  }
  return Math.max(1, remaining);
}

function recordPinFailure(deviceId) {
  const now = Date.now();
  let bucket = pinBuckets.get(deviceId);
  if (!bucket) {
    bucket = { failures: [], lockedUntil: null };
    pinBuckets.set(deviceId, bucket);
  }
  if (bucket.lockedUntil && bucket.lockedUntil > now) return Math.ceil((bucket.lockedUntil - now) / 1000);
  if (bucket.lockedUntil && bucket.lockedUntil <= now) {
    bucket.lockedUntil = null;
    bucket.failures = [];
  }
  const cutoff = now - PIN_FAILURE_WINDOW_MS;
  bucket.failures = bucket.failures.filter((t) => t > cutoff);
  bucket.failures.push(now);
  if (bucket.failures.length >= PIN_MAX_FAILED) {
    bucket.lockedUntil = now + PIN_LOCKOUT_MS;
    bucket.failures = [];
    return PIN_LOCKOUT_MS / 1000;
  }
  return 0;
}

function clearPinFailures(deviceId) {
  pinBuckets.delete(deviceId);
}

module.exports = {
  PAIRING_CODE_TTL_MS,
  DEVICE_TOKEN_UNUSED_DAYS,
  DEVICE_TOKEN_MAX_DAYS,
  FIREBASE_PROJECT_ID,
  BOOKER_PIN_MODULE,
  sha256,
  formatDbDatetime,
  parseDbDatetime,
  getBusinessName,
  audit,
  generatePairingCode,
  createBookerDeviceToken,
  processClaim,
  revokePairing,
  revokePairingForDevice,
  verifyBookerPin,
  pinLockoutSeconds,
  recordPinFailure,
  clearPinFailures,
};

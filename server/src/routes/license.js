// License activation — real key flow (Phase C feature 12).
// Mirrors .NET LicenseService / LicenseController (native-windows-app):
//   * Signed keys are KRBL.<base64url signature>.<base64url JSON payload>,
//     verified OFFLINE with Ed25519 against the same master public key
//     .NET uses (MASTER_PUBLIC_KEY below; integrity-checked by SHA-256,
//     exactly like LicenseService.GetPublicKey()).
//   * Payload carries iss / sub / exp / nbf / tier / modules / seats.
//     Tier + module resolution mirrors LicenseService.ResolveTier() /
//     ResolveModules(), and the same TIERS / MODULES catalogues are
//     returned by GET /api/license/status.
//   * Activate requires setting.update (Admin bypasses, as everywhere);
//     deactivate additionally requires the user's own password, like .NET.
// Deliberate differences from .NET (do not "fix" without Malik's say-so):
//   * NO hardware / machine-ID binding: machine_hash is never written and
//     never gates validity. A key is valid iff its signature checks out
//     (or a configured license server says so) and it has not expired.
//   * NO license-server URL is invented. A key that is NOT a signed KRBL.
//     key (e.g. a short code issued by a vendor portal) is only verifiable
//     via a license server. The server is consulted ONLY when the
//     LICENSE_SERVER_URL env var is set (it must point at the vendor's
//     activation endpoint; requests time out after LICENSE_SERVER_TIMEOUT_MS,
//     default 8000). When no server is configured, or it cannot be reached,
//     the key is recorded with status 'pending' — NEVER reported as valid.
//   * GET /api/license/status therefore reports the true stored state:
//     none / pending / valid / invalid / expired, with the masked key,
//     tier / modules / seats, expiry and how it was verified.
//
// Mounting: this router MUST be mounted BEFORE the settings router in
// server/src/index.js (e.g. app.use('/api', require('./routes/license'))
// placed above app.use('/api', require('./routes/settings'))), because
// settings.js still carries the old dev-mode license stubs that always
// report valid. The coordinator removes those stubs; until then, mount
// order is what makes this router win.
//
// Permissions: reuses the existing 'setting.view' / 'setting.update'
// (already used by the settings routes). No new 'license.manage'
// permission was added — that would require editing server/src/seed.js,
// which this feature does not touch.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm, bcrypt } = require('../auth');
const { getMachineId } = require('../services/machineId');
const {
  MODULES,
  TIERS,
  normalizeKey,
  maskKey,
  isSignedKeyFormat,
  resolveTier,
  resolveModules,
  payloadExpiryISO,
  verifySignedKey,
} = require('../services/licenseVerifier');

const router = express.Router();
router.use(authMiddleware);

// ---- License-server attempt (only when LICENSE_SERVER_URL is set) ----
// The URL must be the vendor's activation endpoint (POST { license_key }).
// Any transport failure, non-2xx status, or unparsable body means "could
// not verify" — the caller records the key as pending, never as valid.
// Returns { verified: bool, payload, tier, modules, expires_at, reason }
// or { verified: false, reason, unreachable: true }.
async function tryLicenseServer(licenseKey) {
  const base = (process.env.LICENSE_SERVER_URL || '').trim();
  if (!base) return { verified: false, unreachable: true, reason: 'No license server configured (LICENSE_SERVER_URL is not set)' };
  const timeoutMs = parseInt(process.env.LICENSE_SERVER_TIMEOUT_MS || '8000', 10) || 8000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ license_key: licenseKey }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      return { verified: false, unreachable: true, reason: `License server returned HTTP ${res.status}` };
    }
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      return { verified: false, unreachable: true, reason: 'License server returned an unreadable response' };
    }
    if (data.valid !== true && data.ok !== true) {
      return { verified: false, unreachable: false, reason: data.reason || 'License server rejected the key' };
    }
    const payload = (data.payload && typeof data.payload === 'object') ? data.payload : {};
    return {
      verified: true,
      payload,
      tier: data.tier || resolveTier(payload),
      modules: Array.isArray(data.modules) ? data.modules : resolveModules(payload),
      expires_at: data.expires_at || payloadExpiryISO(payload),
      reason: null,
    };
  } catch (e) {
    return { verified: false, unreachable: true, reason: `License server could not be reached (${e.name === 'AbortError' ? 'timed out' : 'connection failed'})` };
  } finally {
    clearTimeout(timer);
  }
}

// ---- Storage helpers ----
// The migration adds status / verified_via; tolerate a DB where it has not
// been applied yet (fresh install from schema.sql) by detecting columns once.
let licenseColsCache = null;
async function licenseColumns() {
  if (licenseColsCache) return licenseColsCache;
  try {
    const [rows] = await pool.query(
      "SELECT COLUMN_NAME AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'licenses'"
    );
    licenseColsCache = new Set(rows.map((r) => r.c));
  } catch (_) {
    licenseColsCache = new Set(['id', 'license_key', 'payload', 'valid', 'reason', 'machine_hash', 'activated_at', 'expires_at', 'last_verified_at']);
  }
  return licenseColsCache;
}

async function latestLicenseRow() {
  const [rows] = await pool.query('SELECT * FROM licenses ORDER BY id DESC LIMIT 1');
  return rows[0] || null;
}

async function storeLicense({ key, payload, valid, status, reason, expiresAt, verifiedVia }) {
  const cols = await licenseColumns();
  const hasStatus = cols.has('status');
  const hasVerifiedVia = cols.has('verified_via');
  const now = new Date();
  const row = {
    license_key: key,
    payload: JSON.stringify(payload || {}),
    valid: valid ? 1 : 0,
    reason: reason || null,
    machine_hash: payload?.machine_id && payload.machine_id !== '*' ? String(payload.machine_id) : null,
    activated_at: now,
    expires_at: expiresAt ? new Date(expiresAt) : null,
    last_verified_at: valid ? now : null,
  };
  if (hasStatus) row.status = status;
  if (hasVerifiedVia) row.verified_via = verifiedVia;
  await pool.query('DELETE FROM licenses');
  const keys = Object.keys(row);
  await pool.query(
    `INSERT INTO licenses (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((k) => row[k])
  );
}

function statusOf(rec) {
  if (!rec) return 'none';
  // Prefer the stored status column (post-migration truth).
  if (rec.status && ['valid', 'pending', 'invalid', 'expired'].includes(rec.status)) {
    if (rec.status === 'valid' && rec.expires_at && new Date(rec.expires_at).getTime() < Date.now()) return 'expired';
    // Column-default 'pending' on a verified signed key (SQLite
    // store paths that do not write status) is still valid.
    if (rec.status === 'pending' && Number(rec.valid) === 1
        && String(rec.license_key || '').startsWith('KRBL.')
        && isSignedKeyFormat(rec.license_key)) {
      if (rec.expires_at && new Date(rec.expires_at).getTime() < Date.now()) return 'expired';
      return 'valid';
    }
    return rec.status;
  }
  // Legacy rows (migration not applied): a row is only "valid" if it looks
  // like a verified signed key. The old dev placeholder ('node-dev-license')
  // and any unsigned key are never valid — they are pending, not licensed.
  if (Number(rec.valid) === 1 && String(rec.license_key || '').startsWith('KRBL.') && isSignedKeyFormat(rec.license_key)) {
    if (rec.expires_at && new Date(rec.expires_at).getTime() < Date.now()) return 'expired';
    return 'valid';
  }
  if (Number(rec.valid) === 1) return 'pending';
  return 'invalid';
}

function publicStatus(rec) {
  const status = statusOf(rec);
  const valid = status === 'valid';
  let payload = null;
  try { payload = rec?.payload ? JSON.parse(rec.payload) : null; } catch (_) { payload = null; }
  if (payload && payload._seal) { const { _seal, ...rest } = payload; payload = rest; }
  const tier = valid && payload ? resolveTier(payload) : null;
  const tierMeta = tier ? TIERS[tier] : null;
  const modules = valid && payload ? resolveModules(payload) : [];
  const seats = valid && payload
    ? (Number.isInteger(payload.seats) ? payload.seats : (tierMeta?.default_seats ?? 0))
    : 0;
  // Expiry: prefer the payload exp (unix seconds, .NET shape) for the
  // LicenseContext, but also expose the stored ISO datetime.
  const expUnix = payload?.exp ? Number(payload.exp) : null;
  return {
    status,
    valid,
    reason: status === 'none' ? 'No license installed' : (rec?.reason || null),
    license_key: null, // never return the full key
    license_key_masked: rec ? maskKey(rec.license_key) : null,
    has_license: !!rec,
    tier,
    tier_label: tierMeta?.label || null,
    modules,
    seats,
    payload, // payload is shown (it holds no secret); the key itself never is
    expires_at: rec?.expires_at ? serialize(rec.expires_at) : (expUnix ? new Date(expUnix * 1000).toISOString() : null),
    expires_at_unix: expUnix,
    activated_at: rec?.activated_at ? serialize(rec.activated_at) : null,
    last_verified_at: rec?.last_verified_at ? serialize(rec.last_verified_at) : null,
    verified_via: rec?.verified_via || null,
    machine_id: getMachineId(),
    binding_type: (payload?.machine_id && payload.machine_id !== '*' && String(payload.machine_id).toLowerCase() !== 'open') ? 'machine_bound' : 'open',
    license_server_configured: !!(process.env.LICENSE_SERVER_URL || '').trim(),
    tiers_catalog: TIERS,
    modules_catalog: MODULES,
  };
}

// ---- Minimal throttle (mirrors .NET throttle_10_1 on activate/deactivate) ----
const attempts = new Map(); // ip -> [timestamps]
function throttle(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const windowStart = now - 60_000;
  const list = (attempts.get(ip) || []).filter((t) => t > windowStart);
  if (list.length >= 10) return res.status(429).json({ message: 'Too many license attempts. Try again in a minute.' });
  list.push(now);
  attempts.set(ip, list);
  next();
}

// ---- Routes ----

// GET /api/license/status — true stored state, never "valid" unless verified.
router.get('/license/status', requirePerm('setting.view'), async (req, res, next) => {
  try {
    const rec = await latestLicenseRow();
    const status = publicStatus(rec);
    // Module 5: Distribution add-on card data rides on licence
    // status (status/expiry/seats/bookers/trial/warning). No price.
    try {
      const m5 = require('../services/distributionModule5');
      const addon = await m5.addonStateFor(pool);
      status.distribution_addon = {
        ...addon,
        whatsapp_request_link: m5.whatsappRequestLink(addon,
          { licenceMasked: status.license_key_masked }),
      };
    } catch (_) { status.distribution_addon = null; }
    res.json(status);
  } catch (e) { next(e); }
});

// POST /api/license/activate — { license_key }
router.post('/license/activate', throttle, requirePerm('setting.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const rawKey = typeof b.license_key === 'string' ? b.license_key.trim() : '';
    if (!rawKey) return validationError(res, { license_key: ['The license key field is required.'] });
    if (rawKey.length > 8192) return validationError(res, { license_key: ['The license key is too long.'] });
    if (!/^[A-Za-z0-9._\-+=\/]+$/.test(rawKey.replace(/\s+/g, ''))) {
      return res.status(422).json({ ok: false, valid: false, status: 'invalid', reason: 'Malformed license' });
    }
    const canonicalKey = normalizeKey(rawKey, true);

    // 1) Signed KRBL. key: verify offline (Ed25519, same as .NET).
    if (isSignedKeyFormat(rawKey)) {
      const { ok, payload, reason } = verifySignedKey(rawKey);
      if (!ok) {
        // A signed-format key that fails verification is INVALID — it is
        // not stored as a license (mirrors .NET ActivateLicenseKeyAsync).
        return res.status(422).json({
          ok: false, valid: false, status: 'invalid', reason: reason || 'Invalid license',
          license_key_masked: maskKey(canonicalKey),
        });
      }
      // Module 5 shop-match: a key issued to another shop is
      // refused plainly and the old licence keeps running (nothing
      // is stored). Only checked when both names are present.
      const keyShop = String(payload.shop_name || payload.licensed_to
        || payload.owner_name || '').trim();
      if (keyShop) {
        let shopName = '';
        try {
          const [srows] = await pool.query(
            'SELECT store_name FROM settings WHERE id = 1 LIMIT 1');
          shopName = String(srows[0]?.store_name || '').trim();
        } catch (_) { shopName = ''; }
        const norm = (v) => v.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (shopName && norm(keyShop) !== norm(shopName)) {
          return res.status(422).json({
            ok: false, valid: false, status: 'invalid',
            reason: `This licence key belongs to another shop (${keyShop}). Your current licence is unchanged.`,
            code: 'licence_other_shop',
            license_key_masked: maskKey(canonicalKey),
          });
        }
      }
      const tier = resolveTier(payload);
      const expiresAt = payloadExpiryISO(payload);
      await storeLicense({
        key: canonicalKey, payload, valid: true, status: 'valid', reason: null,
        expiresAt, verifiedVia: 'offline-signature',
      });
      return res.json({
        ok: true, valid: true, status: 'valid', reason: null,
        tier, tier_label: TIERS[tier].label, modules: resolveModules(payload),
        seats: Number.isInteger(payload.seats) ? payload.seats : TIERS[tier].default_seats,
        expires_at: expiresAt, license_key_masked: maskKey(canonicalKey),
        distribution_addon: await require('../services/distributionModule5')
          .addonStateFor(pool).catch(() => null),
        backup_reminder: 'Upgrading keeps the same install and data. Keep a fresh backup before changing licence keys.',
      });
    }

    // 2) Unsigned key (short code): only a license server can verify it.
    const server = await tryLicenseServer(canonicalKey);
    if (server.verified) {
      const tier = server.tier || resolveTier(server.payload);
      await storeLicense({
        key: canonicalKey, payload: server.payload, valid: true, status: 'valid', reason: null,
        expiresAt: server.expires_at, verifiedVia: 'license-server',
      });
      return res.json({
        ok: true, valid: true, status: 'valid', reason: null,
        tier, tier_label: (TIERS[tier] || {}).label || null, modules: server.modules,
        seats: Number.isInteger(server.payload?.seats) ? server.payload.seats : ((TIERS[tier] || {}).default_seats ?? 0),
        expires_at: server.expires_at, license_key_masked: maskKey(canonicalKey),
      });
    }

    // 3) Could not verify: never overwrite an existing valid license with a pending one.
    const existingValid = await latestLicenseRow();
    if (existingValid && publicStatus(existingValid).valid) {
      return res.status(422).json({
        ok: false,
        valid: false,
        status: 'invalid',
        reason: 'Unable to verify license key; active license preserved.',
        license_key_masked: maskKey(canonicalKey),
      });
    }
    const reason = server.unreachable
      ? `Pending verification — ${server.reason}. The key has been recorded but is not active; configure LICENSE_SERVER_URL or use a signed KRBL. license key.`
      : `Pending verification — ${server.reason || 'the license server rejected the key'}.`;
    await storeLicense({
      key: canonicalKey, payload: { status: 'pending', key_format: 'unsigned', submitted_at: new Date().toISOString() },
      valid: false, status: 'pending', reason, expiresAt: null, verifiedVia: 'pending',
    });
    return res.status(202).json({
      ok: false, valid: false, status: 'pending', reason,
      license_key_masked: maskKey(canonicalKey),
    });
  } catch (e) { next(e); }
});

// POST /api/license/deactivate — { password } (mirrors .NET: password
// confirmation, admin-only in effect via setting.update + Admin bypass).
router.post('/license/deactivate', throttle, requirePerm('setting.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const password = typeof b.password === 'string' ? b.password : '';
    if (!password) return validationError(res, { password: ['The password field is required.'] });
    const [rows] = await pool.query('SELECT password FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    const storedHash = rows[0]?.password || '';
    const match = storedHash ? await bcrypt.compare(password, storedHash) : false;
    if (!match) return validationError(res, { password: ['The provided password is incorrect.'] });
    await pool.query('DELETE FROM licenses');
    return res.json({ ok: true, valid: false, status: 'none', reason: 'No license installed' });
  } catch (e) { next(e); }
});

module.exports = router;

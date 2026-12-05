// Order Booker API — pairing + auth (Stage 1).
// Two audiences, two credentials:
// - Desk (web UI): the admin's normal Bearer token + booker.* permissions.
// - Booker phone: a device token (personal_access_tokens row named
//   'booker_device', issued by the Firebase claim flow) — it works ONLY
//   under /api/booker/* and only for its own booker (plan §8). The web
//   auth layer rejects booker device tokens (see auth.js).
//
// The claim itself never hits this router: the phone writes a claim to
// Firestore and the PC watcher (bookerWatcher.js) answers it. This router
// serves the desk (generate/status/revoke/bookers) and the phone's
// post-pairing calls (disconnect, PIN, sync state).
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const { pool } = require('../db');
const { serialize, paginate, pageParams } = require('../helpers');
const {
  authMiddleware,
  requirePerm,
  findTokenRow,
  tokenExpired,
  loadUserWithAccess,
} = require('../auth');
const bookerFirebase = require('../services/bookerFirebase');
const bookerWatcher = require('../services/bookerWatcher');
const {
  DEVICE_TOKEN_UNUSED_DAYS,
  BOOKER_PIN_MODULE,
  parseDbDatetime,
  getBusinessName,
  audit,
  generatePairingCode,
  revokePairing,
  verifyBookerPin,
  pinLockoutSeconds,
  recordPinFailure,
  clearPinFailures,
} = require('../services/bookerPairing');

const router = express.Router();

// ---- Device-token auth (booker phone) ------------------------------------
// Resolves the Bearer device token to its pairing + booker user. A token
// dies when its pairing is revoked, when it is past its absolute expiry,
// or when it has gone unused for 90 days (plan §3 — the last-use check
// uses the pairing's last_seen_at, falling back to the token's created_at).
async function bookerAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!bearer) return res.status(401).json({ message: 'Unauthenticated.' });
    const row = await findTokenRow(bearer);
    if (!row || row.name !== 'booker_device') {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }
    if (tokenExpired(row)) {
      return res.status(401).json({ message: 'Token has expired.' });
    }
    const [pairings] = await pool.query(
      'SELECT * FROM booker_pairings WHERE device_token_id = ? AND revoked_at IS NULL LIMIT 1',
      [row.id]
    );
    if (!pairings.length) return res.status(401).json({ message: 'Unauthenticated.' });
    const pairing = pairings[0];
    const baseline = parseDbDatetime(pairing.last_seen_at || row.created_at);
    if (baseline && Date.now() - baseline.getTime() > DEVICE_TOKEN_UNUSED_DAYS * 24 * 3600 * 1000) {
      // Tidy up: revoke the dead pairing so it never authenticates again.
      await revokePairing(pairing.id, null);
      return res.status(401).json({ message: 'Token has expired.' });
    }
    const user = await loadUserWithAccess(row.tokenable_id);
    if (!user || (user.status || 'active') !== 'active') {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }
    // Touch last-use (exact, per request — booker traffic is a few phones,
    // not the web's every-request volume, so no throttling is needed here).
    await pool.query('UPDATE personal_access_tokens SET last_used_at = NOW() WHERE id = ?', [row.id]);
    await pool.query('UPDATE booker_pairings SET last_seen_at = NOW() WHERE id = ?', [pairing.id]);
    req.bookerUser = user;
    req.pairing = pairing;
    req.deviceId = pairing.device_id;
    req.tokenRow = row;
    next();
  } catch (e) {
    next(e);
  }
}

function pinChallenge(res, message, status = 422) {
  return res.status(status).json({
    message,
    requires_operator_pin: true,
    module: BOOKER_PIN_MODULE,
    errors: { operator_pin: [message] },
  });
}

// ---- Desk: bookers --------------------------------------------------------

// GET /api/booker/bookers — users with the Booker role, with PIN status and
// their active pairing (the Bookers desk page).
router.get(
  '/bookers',
  authMiddleware,
  requirePerm('booker.manage', 'booker.view'),
  async (req, res, next) => {
    try {
      const { perPage, page, offset } = pageParams(req, 25, 100);
      const [[cnt]] = await pool.query(
        `SELECT COUNT(*) AS n FROM users u
         JOIN model_has_roles mhr ON mhr.role_id = (SELECT id FROM roles WHERE name = 'Booker' AND guard_name = 'sanctum')
           AND mhr.model_type IN ('App\\\\Models\\\\User', 'AppModelsUser') AND mhr.model_id = u.id`
      );
      const [rows] = await pool.query(
        `SELECT u.id, u.name, u.email, u.status, u.created_at FROM users u
         JOIN model_has_roles mhr ON mhr.role_id = (SELECT id FROM roles WHERE name = 'Booker' AND guard_name = 'sanctum')
           AND mhr.model_type IN ('App\\\\Models\\\\User', 'AppModelsUser') AND mhr.model_id = u.id
         ORDER BY u.name ASC LIMIT ? OFFSET ?`,
        [perPage, offset]
      );
      const bookers = [];
      for (const u of rows) {
        const [pins] = await pool.query(
          `SELECT module FROM operator_pins WHERE owner_type = 'user' AND owner_id = ? AND module IN ('booker', 'all')`,
          [u.id]
        );
        const [pairings] = await pool.query(
          `SELECT id, device_id, paired_at, last_seen_at FROM booker_pairings
           WHERE booker_user_id = ? AND revoked_at IS NULL ORDER BY paired_at DESC LIMIT 1`,
          [u.id]
        );
        bookers.push({
          ...u,
          has_pin: pins.length > 0,
          pin_modules: pins.map((p) => p.module),
          active_pairing: pairings.length ? pairings[0] : null,
        });
      }
      res.json(paginate(req, Number(cnt.n), bookers, perPage, page));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/bookers — create a booker user (Booker role). Bookers
// never log in with a password: they sign in by PIN on a paired phone, so
// the password is a random unusable value.
router.post(
  '/bookers',
  authMiddleware,
  requirePerm('booker.manage'),
  async (req, res, next) => {
    try {
      const body = req.body || {};
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(422).json({
          message: 'A booker name and a valid email are required.',
          errors: { email: ['A booker name and a valid email are required.'] },
        });
      }
      const [existing] = await pool.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
      if (existing.length) {
        return res.status(422).json({
          message: 'A user with this email already exists.',
          errors: { email: ['A user with this email already exists.'] },
        });
      }
      const password = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
      const [res2] = await pool.query(
        'INSERT INTO users (name, email, password, status) VALUES (?, ?, ?, ?)',
        [name, email, password, 'active']
      );
      const userId = res2.insertId;
      const [roleRows] = await pool.query(
        "SELECT id FROM roles WHERE name = 'Booker' AND guard_name = 'sanctum' LIMIT 1"
      );
      if (roleRows.length) {
        await pool.query(
          "INSERT INTO model_has_roles (role_id, model_type, model_id) VALUES (?, 'App\\\\Models\\\\User', ?)",
          [roleRows[0].id, userId]
        );
      }
      await audit('booker.create', { bookerUserId: userId, actorUserId: req.user.id, detail: { name, email } });
      res.status(201).json(serialize({ id: userId, name, email, status: 'active', has_pin: false, active_pairing: null }));
    } catch (e) { next(e); }
  }
);

// Load a user and confirm they are a Booker-role user. 404 when the user
// does not exist, 422 when they exist but are not a booker (never an
// Admin — the booker endpoints must not be usable to edit/delete staff).
async function loadBookerUser(userId) {
  const [rows] = await pool.query('SELECT id, name, email, status FROM users WHERE id = ? LIMIT 1', [userId]);
  if (!rows.length) {
    const err = new Error('Booker not found');
    err.status = 404;
    throw err;
  }
  const [roleRows] = await pool.query(
    `SELECT r.name FROM roles r
     JOIN model_has_roles mhr ON mhr.role_id = r.id
     WHERE mhr.model_type IN ('App\\\\Models\\\\User', 'AppModelsUser') AND mhr.model_id = ? AND r.name = 'Booker'`,
    [userId]
  );
  if (!roleRows.length) {
    const err = new Error('User is not a Booker (missing the Booker role)');
    err.status = 422;
    throw err;
  }
  return rows[0];
}

// Same guard as the users admin delete (users.js): a user who owns posted
// financial history cannot be deleted, or the delete would cascade away
// invoices/returns/drafts/sessions. Bookers never create those by design,
// but the guard is the real protection if one ever does.
async function bookerOwnedHistory(userId) {
  const checks = [
    ['sale_invoices', 'sale invoice(s)', ''],
    ['sale_returns', 'sale return(s)', ''],
    ['invoice_drafts', 'invoice draft(s)', ' AND deleted_at IS NULL'],
    ['cash_drawer_sessions', 'cash-drawer session(s)', ''],
  ];
  const owned = [];
  for (const [table, label, extra] of checks) {
    const [[row]] = await pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?${extra}`, [userId]);
    if (Number(row?.n || 0) > 0) owned.push(`${Number(row.n)} ${label}`);
  }
  return owned;
}

// PUT /api/booker/bookers/:id — edit a booker (name + email only).
router.put(
  '/bookers/:id',
  authMiddleware,
  requirePerm('booker.manage'),
  async (req, res, next) => {
    try {
      const userId = Number(req.params.id);
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(404).json({ message: 'Booker not found' });
      }
      const booker = await loadBookerUser(userId);
      const body = req.body || {};
      const name = body.name === undefined ? booker.name : String(body.name || '').trim();
      const email = body.email === undefined ? booker.email : String(body.email || '').trim().toLowerCase();
      if (!name || name.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 255) {
        return res.status(422).json({
          message: 'A booker name and a valid email are required.',
          errors: { email: ['A booker name and a valid email are required.'] },
        });
      }
      const [dup] = await pool.query('SELECT id FROM users WHERE email = ? AND id != ? LIMIT 1', [email, userId]);
      if (dup.length) {
        return res.status(422).json({
          message: 'A user with this email already exists.',
          errors: { email: ['A user with this email already exists.'] },
        });
      }
      await pool.query('UPDATE users SET name = ?, email = ? WHERE id = ?', [name, email, userId]);
      await audit('booker.update', {
        bookerUserId: userId,
        actorUserId: req.user.id,
        detail: { name, email, previous: { name: booker.name, email: booker.email } },
      });
      res.json(serialize({ id: userId, name, email, status: booker.status }));
    } catch (e) {
      if (e.status) return res.status(e.status).json({ message: e.message });
      next(e);
    }
  }
);

// DELETE /api/booker/bookers/:id — delete a booker and revoke everything
// tied to them: active pairings first (each revoke deletes its device
// token, so the phone 401s at once), then pairing codes, shop
// assignments, PINs and role rows, then the user row. Audit rows are kept
// as the trail (no FK on booker_audit_log). A second delete 404s because
// the user is gone.
router.delete(
  '/bookers/:id',
  authMiddleware,
  requirePerm('booker.manage'),
  async (req, res, next) => {
    try {
      const userId = Number(req.params.id);
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(404).json({ message: 'Booker not found' });
      }
      if (userId === Number(req.user.id)) {
        return res.status(422).json({ message: 'You cannot delete your own account.' });
      }
      const booker = await loadBookerUser(userId);
      const owned = await bookerOwnedHistory(userId);
      if (owned.length) {
        return res.status(422).json({ message: `Cannot delete: booker owns ${owned.join(', ')}.` });
      }
      const [activePairings] = await pool.query(
        'SELECT id FROM booker_pairings WHERE booker_user_id = ? AND revoked_at IS NULL',
        [userId]
      );
      let revoked = 0;
      for (const p of activePairings) {
        if (await revokePairing(p.id, req.user.id)) revoked += 1;
      }
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query('DELETE FROM booker_pairing_codes WHERE booker_user_id = ?', [userId]);
        await conn.query('DELETE FROM booker_shop_assignments WHERE booker_user_id = ?', [userId]);
        await conn.query("DELETE FROM operator_pins WHERE owner_type = 'user' AND owner_id = ?", [userId]);
        await conn.query('DELETE FROM model_has_roles WHERE model_type IN (?, ?) AND model_id = ?', ['App\\Models\\User', 'AppModelsUser', userId]);
        await conn.query('DELETE FROM model_has_permissions WHERE model_type IN (?, ?) AND model_id = ?', ['App\\Models\\User', 'AppModelsUser', userId]);
        const [del] = await conn.query('DELETE FROM users WHERE id = ?', [userId]);
        if (del.affectedRows === 0) {
          await conn.rollback();
          return res.status(404).json({ message: 'Booker not found' });
        }
        await conn.commit();
      } catch (e) {
        await conn.rollback();
        throw e;
      } finally {
        conn.release();
      }
      await audit('booker.delete', {
        bookerUserId: userId,
        actorUserId: req.user.id,
        detail: { name: booker.name, email: booker.email, revoked_pairings: revoked },
      });
      res.json({ deleted: true, booker: { name: booker.name, email: booker.email }, revoked_pairings: revoked });
    } catch (e) {
      if (e.status) return res.status(e.status).json({ message: e.message });
      next(e);
    }
  }
);

// ---- Desk: pairing --------------------------------------------------------

// POST /api/booker/pairing/generate — fresh 10-minute single-use code + QR
// for one booker. The raw QR code is NOT returned: the desk page renders
// the QR image from qr_data_url, and the booker types the 6-digit manual
// code if scanning fails.
router.post(
  '/pairing/generate',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const bookerUserId = Number((req.body || {}).booker_user_id);
      if (!Number.isInteger(bookerUserId) || bookerUserId <= 0) {
        return res.status(422).json({
          message: 'booker_user_id is required.',
          errors: { booker_user_id: ['booker_user_id is required.'] },
        });
      }
      const generated = await generatePairingCode({
        bookerUserId,
        createdByUserId: req.user.id,
      });
      const qrDataUrl = await QRCode.toDataURL(JSON.stringify(generated.qrPayload), {
        errorCorrectionLevel: 'M',
        margin: 1,
        width: 320,
      });
      res.json(serialize({
        qr_data_url: qrDataUrl,
        manual_code: generated.manualCode,
        expires_at: generated.expiresAt.toISOString(),
        expires_in_seconds: 600,
        business_name: generated.businessName,
        booker: generated.booker,
        firebase_project: generated.qrPayload.project,
        firebase_web_config: generated.qrPayload.w || null,
      }));
    } catch (e) {
      if (e.status) return res.status(e.status).json({ message: e.message });
      next(e);
    }
  }
);

// GET /api/booker/pairing/status — paired phones + watcher state + recent
// pairing audit (the Bookers desk page).
router.get(
  '/pairing/status',
  authMiddleware,
  requirePerm('booker.pairing.view', 'booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const [pairings] = await pool.query(
        `SELECT p.id, p.device_id, p.booker_user_id, p.paired_at, p.last_seen_at,
                p.revoked_at, p.revoked_by_user_id, u.name AS booker_name, u.email AS booker_email
         FROM booker_pairings p
         JOIN users u ON u.id = p.booker_user_id
         ORDER BY p.paired_at DESC LIMIT 100`
      );
      const [auditRows] = await pool.query(
        `SELECT id, event, booker_user_id, device_id, actor_user_id, detail, created_at
         FROM booker_audit_log ORDER BY id DESC LIMIT 20`
      );
      res.json(serialize({
        watcher: {
          enabled: bookerFirebase.isEnabled(),
          started: bookerWatcher.isWatcherStarted(),
          error: bookerFirebase.getInitError(),
        },
        pairings,
        recent_audit: auditRows,
      }));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/pairing/revoke — admin revokes a paired phone (lost
// phone, booker leaves). The device token is deleted at once.
router.post(
  '/pairing/revoke',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const pairingId = Number((req.body || {}).pairing_id);
      if (!Number.isInteger(pairingId) || pairingId <= 0) {
        return res.status(422).json({
          message: 'pairing_id is required.',
          errors: { pairing_id: ['pairing_id is required.'] },
        });
      }
      const revoked = await revokePairing(pairingId, req.user.id);
      if (!revoked) return res.status(404).json({ message: 'Pairing not found or already revoked.' });
      res.json({ revoked: true, pairing_id: pairingId });
    } catch (e) { next(e); }
  }
);

// ---- Desk: Firebase mailbox (per-shop, Stage 2) --------------------------
// Each shop configures ITS OWN Firebase project on the Bookers page. The
// service-account key is saved as a 0600 file on the shop PC — it never
// enters the DB and is never returned by any endpoint. Save/disconnect
// re-initialize the Admin SDK live; the watcher is stopped first and
// restarted after (it holds a listener on the OLD Firestore handle, and a
// stale `started` flag would leave it deaf on the new one). A claim that
// arrives during the gap waits in Firebase as 'pending' and fires when
// the watcher restarts — nothing is lost.
function firebaseStatusResponse(status) {
  return serialize({
    configured: status.configured,
    source: status.source,
    project_id: status.project_id,
    client_email: status.client_email,
    web_config: status.web_config,
    watcher: {
      enabled: bookerFirebase.isEnabled(),
      started: bookerWatcher.isWatcherStarted(),
      error: bookerFirebase.getInitError(),
    },
    last_test: status.last_test,
  });
}

// GET /api/booker/firebase/status — mailbox state for the Bookers page.
router.get(
  '/firebase/status',
  authMiddleware,
  requirePerm('booker.pairing.view', 'booker.pairing.manage'),
  async (req, res, next) => {
    try {
      res.json(firebaseStatusResponse(await bookerFirebase.getStatus()));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/firebase/save — paste the service-account JSON + the
// Firebase web config (or the .json file read client-side into the same
// field). Validates both (422 with a clear message), saves the key as a
// 0600 file, stores only metadata in the DB, reconnects live.
router.post(
  '/firebase/save',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const body = req.body || {};
      if (body.service_account === undefined || body.service_account === null || body.service_account === ''
        || body.web_config === undefined || body.web_config === null || body.web_config === '') {
        return res.status(422).json({
          message: 'Paste both the service-account JSON and the Firebase web config.',
          errors: { service_account: ['Both the service-account JSON and the web config are required.'] },
        });
      }
      // Validate before touching the running watcher: a bad key must not
      // stop pairing for the shop. (saveUiConfig re-validates; cheap.)
      bookerFirebase.parseServiceAccount(body.service_account);
      bookerFirebase.parseWebConfig(body.web_config);
      bookerWatcher.stopBookerWatcher();
      let status;
      try {
        status = await bookerFirebase.saveUiConfig({
          serviceAccount: body.service_account,
          webConfig: body.web_config,
        });
      } finally {
        await bookerWatcher.startBookerWatcher();
      }
      await audit('firebase.config.save', {
        actorUserId: req.user.id,
        detail: { project_id: status.project_id, source: status.source },
      });
      res.json(firebaseStatusResponse(status));
    } catch (e) {
      if (e.status) return res.status(e.status).json({ message: e.message });
      next(e);
    }
  }
);

// POST /api/booker/firebase/test — write + read a heartbeat document in
// this project's Firestore. 422 with the exact error when it fails.
router.post(
  '/firebase/test',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const result = await bookerFirebase.testConnection();
      await audit('firebase.config.test', {
        actorUserId: req.user.id,
        detail: { project_id: result.project_id, ok: result.ok },
      });
      if (!result.ok) {
        return res.status(422).json({ message: result.error, project_id: result.project_id, ok: false });
      }
      res.json(serialize({ ok: true, project_id: result.project_id, tested_at: result.tested_at }));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/firebase/disconnect — delete the saved key + metadata.
// The mailbox falls back to BOOKER_FIREBASE_KEY_PATH when one is set.
router.post(
  '/firebase/disconnect',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      bookerWatcher.stopBookerWatcher();
      let status;
      try {
        status = await bookerFirebase.disconnectUiConfig();
      } finally {
        await bookerWatcher.startBookerWatcher();
      }
      await audit('firebase.config.disconnect', {
        actorUserId: req.user.id,
        detail: { project_id: status.project_id, source: status.source },
      });
      res.json(firebaseStatusResponse(status));
    } catch (e) {
      if (e.status) return res.status(e.status).json({ message: e.message });
      next(e);
    }
  }
);

// GET /api/booker/audit — pairing/auth audit trail (latest first).
router.get(
  '/audit',
  authMiddleware,
  requirePerm('booker.pairing.view', 'booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const { perPage, page, offset } = pageParams(req, 25, 100);
      const [[cnt]] = await pool.query('SELECT COUNT(*) AS n FROM booker_audit_log');
      const [rows] = await pool.query(
        `SELECT a.*, u.name AS booker_name FROM booker_audit_log a
         LEFT JOIN users u ON u.id = a.booker_user_id
         ORDER BY a.id DESC LIMIT ? OFFSET ?`,
        [perPage, offset]
      );
      res.json(paginate(req, Number(cnt.n), rows, perPage, page));
    } catch (e) { next(e); }
  }
);

// ---- Booker phone: disconnect / PIN / sync --------------------------------

// POST /api/booker/pairing/disconnect — the phone unpairs itself. The token
// is deleted at once; the next call from it gets 401.
router.post('/pairing/disconnect', bookerAuth, async (req, res, next) => {
  try {
    await revokePairing(req.pairing.id, req.bookerUser.id);
    await audit('pairing.disconnect', {
      bookerUserId: req.bookerUser.id,
      deviceId: req.deviceId,
      actorUserId: req.bookerUser.id,
      detail: { pairing_id: req.pairing.id },
    });
    res.json({ disconnected: true });
  } catch (e) { next(e); }
});

// POST /api/booker/auth/pin — the booker proves who is holding the phone
// right now (operator-PIN pattern, module 'booker', same 5-fails/2-min →
// 60 s lockout as operatorPins). The device token says which phone; the
// PIN says which booker is holding it.
router.post('/auth/pin', bookerAuth, async (req, res, next) => {
  try {
    const deviceId = req.deviceId;
    const lockedSeconds = pinLockoutSeconds(deviceId);
    if (lockedSeconds > 0) {
      return pinChallenge(
        res,
        `Too many invalid PIN attempts. Please wait ${lockedSeconds} seconds before trying again.`,
        429
      );
    }
    const result = await verifyBookerPin(req.bookerUser.id, (req.body || {}).pin_code);
    if (!result.valid) {
      const retryAfter = recordPinFailure(deviceId);
      if (retryAfter > 0) {
        return pinChallenge(
          res,
          `Too many invalid PIN attempts. Please wait ${retryAfter} seconds before trying again.`,
          429
        );
      }
      return pinChallenge(res, 'Invalid 4-digit PIN. Please check and try again.');
    }
    clearPinFailures(deviceId);
    await audit('pairing.pin_verified', {
      bookerUserId: req.bookerUser.id,
      deviceId,
      detail: {},
    });
    res.json(serialize({
      valid: true,
      booker: { id: req.bookerUser.id, name: req.bookerUser.name, email: req.bookerUser.email },
    }));
  } catch (e) { next(e); }
});

// GET /api/booker/sync/state — version stamps the phone stores and sends
// back on the next sync (Stage 2 implements the deltas; Stage 1 proves the
// call authenticates and the stamps are stable).
router.get('/sync/state', bookerAuth, async (req, res, next) => {
  try {
    const [catRows] = await pool.query(
      'SELECT COUNT(*) AS n, MAX(updated_at) AS m FROM products'
    );
    const [shopRows] = await pool.query(
      'SELECT COUNT(*) AS n FROM booker_shop_assignments WHERE booker_user_id = ?',
      [req.bookerUser.id]
    );
    const [schemeRows] = await pool.query(
      'SELECT COUNT(*) AS n, MAX(updated_at) AS m FROM trade_schemes'
    );
    const businessName = await getBusinessName();
    res.json(serialize({
      business_name: businessName,
      booker: { id: req.bookerUser.id, name: req.bookerUser.name },
      catalogue_version: `${catRows[0].n}:${catRows[0].m || 'none'}`,
      shops_version: `${shopRows[0].n}`,
      schemes_version: `${schemeRows[0].n}:${schemeRows[0].m || 'none'}`,
      stock_as_of: new Date().toISOString(),
    }));
  } catch (e) { next(e); }
});

module.exports = router;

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
const customerAppWatcher = require('../services/customerAppWatcher');
const bookerMailboxApi = require('../services/bookerMailboxApi');
const bookerOrders = require('../services/bookerOrders');
const { validateCoordinates, haversineMeters } = require('../services/geo');
const { getFieldForceSettings, formatUtcDatetime } = require('../services/fieldForceSettings');
const { broadcastFieldForceEvent } = require('../services/fieldForceWs');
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
        // Routes: drop their area assignments; clear them as a delivery assignee.
        await conn.query('DELETE FROM booker_area_assignments WHERE booker_user_id = ?', [userId]);
        await conn.query('UPDATE booker_areas SET delivery_user_id = NULL WHERE delivery_user_id = ?', [userId]);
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
        `SELECT a.id, a.event, a.booker_user_id, a.device_id, a.actor_user_id, a.detail, a.created_at,
                bu.name AS booker_name, au.name AS actor_name
         FROM booker_audit_log a
         LEFT JOIN users bu ON bu.id = a.booker_user_id
         LEFT JOIN users au ON au.id = a.actor_user_id
         ORDER BY a.id DESC LIMIT 30`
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

// DELETE /api/booker/pairing/revoked — remove all old (revoked) pairing records.
router.delete(
  '/pairing/revoked',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const [result] = await pool.query('DELETE FROM booker_pairings WHERE revoked_at IS NOT NULL');
      res.json({ deleted: Number(result.affectedRows || 0) });
    } catch (e) { next(e); }
  }
);

// DELETE /api/booker/pairing/:id — delete a single old (revoked) pairing record.
router.delete(
  '/pairing/:id',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const pairingId = Number(req.params.id);
      if (!Number.isInteger(pairingId) || pairingId <= 0) {
        return res.status(422).json({ message: 'Invalid pairing id.' });
      }
      const [[row]] = await pool.query('SELECT id, revoked_at FROM booker_pairings WHERE id = ? LIMIT 1', [pairingId]);
      if (!row) return res.status(404).json({ message: 'Pairing not found.' });
      if (!row.revoked_at) {
        return res.status(409).json({ message: 'Active pairings must be revoked before deleting.' });
      }
      await pool.query('DELETE FROM booker_pairings WHERE id = ?', [pairingId]);
      res.json({ deleted: true, id: pairingId });
    } catch (e) { next(e); }
  }
);

// DELETE /api/booker/audit — clear pairing & booker activity log entries.
router.delete(
  '/audit',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const [result] = await pool.query('DELETE FROM booker_audit_log');
      res.json({ deleted: Number(result.affectedRows || 0) });
    } catch (e) { next(e); }
  }
);

// DELETE /api/booker/audit/:id — delete a single activity log entry.
router.delete(
  '/audit/:id',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(422).json({ message: 'Invalid activity id.' });
      }
      const [result] = await pool.query('DELETE FROM booker_audit_log WHERE id = ?', [id]);
      if (!result.affectedRows) return res.status(404).json({ message: 'Activity entry not found.' });
      res.json({ deleted: true, id });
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
    // Truthful state: connected only when Google answered a probe.
    connected: status.connected,
    connection_state: status.connection_state,
    health: status.health,
    source: status.source,
    project_id: status.project_id,
    client_email: status.client_email,
    web_config: status.web_config,
    warning: status.warning || null,
    watcher: {
      enabled: bookerFirebase.isEnabled(),
      started: bookerWatcher.isWatcherStarted(),
      error: bookerFirebase.getInitError(),
      listener_error: bookerWatcher.getWatcherHealth().listener_error,
      listener_error_at: bookerWatcher.getWatcherHealth().listener_error_at,
    },
    mailbox_api: {
      started: bookerMailboxApi.isMailboxApiStarted(),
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
      customerAppWatcher.stopCustomerAppWatcher({ keepSupervisor: true });
      let status;
      try {
        status = await bookerFirebase.saveUiConfig({
          serviceAccount: body.service_account,
          webConfig: body.web_config,
        });
      } finally {
        await bookerWatcher.startBookerWatcher();
        await customerAppWatcher.startCustomerAppWatcher();
        customerAppWatcher.startCustomerAppWatcherSupervisor();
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
// this project's Firestore. When Google rejects the login, run ONE
// full reconnect recovery first (stop watchers → re-read the saved key
// from disk → rebuild the Admin app → restart watchers → retest), the
// same self-heal the customer supervisor does in the background —
// Malik pressing Test must not just re-print the raw Google error
// (2026-12-23 photo). A truly deleted/revoked key still fails, with
// plain words + the new-key steps, never raw provider text.
router.post(
  '/firebase/test',
  authMiddleware,
  requirePerm('booker.pairing.manage'),
  async (req, res, next) => {
    try {
      let result = await bookerFirebase.testConnection();
      let recovered = false;
      if (!result.ok && result.error_code === 'unauthenticated') {
        bookerWatcher.stopBookerWatcher();
        customerAppWatcher.stopCustomerAppWatcher({ keepSupervisor: true });
        try {
          await bookerFirebase.reconnect();
        } finally {
          await bookerWatcher.startBookerWatcher();
          await customerAppWatcher.startCustomerAppWatcher();
          customerAppWatcher.startCustomerAppWatcherSupervisor();
        }
        result = await bookerFirebase.testConnection();
        recovered = result.ok;
      }
      await audit('firebase.config.test', {
        actorUserId: req.user.id,
        detail: { project_id: result.project_id, ok: result.ok, recovered },
      });
      if (!result.ok) {
        return res.status(422).json({
          message: result.error,
          error_code: result.error_code,
          project_id: result.project_id,
          ok: false,
          health: result.health,
          connection_state: result.error_code === 'unauthenticated'
            ? 'login_rejected' : 'problem',
        });
      }
      res.json(serialize({
        ok: true,
        project_id: result.project_id,
        tested_at: result.tested_at,
        recovered,
        connection_state: 'connected',
      }));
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
      customerAppWatcher.stopCustomerAppWatcher({ keepSupervisor: true });
      let status;
      try {
        status = await bookerFirebase.disconnectUiConfig();
      } finally {
        await bookerWatcher.startBookerWatcher();
        await customerAppWatcher.startCustomerAppWatcher();
        customerAppWatcher.startCustomerAppWatcherSupervisor();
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
// call authenticates and the stamps are stable). The Stage 1 stamp fields
// are unchanged; Stage 2 adds orders_version (the booker's own orders) and
// pending_shops_version (their new-shop requests still awaiting approval).
router.get('/sync/state', bookerAuth, async (req, res, next) => {
  try {
    const [catRows] = await pool.query(
      'SELECT COUNT(*) AS n, MAX(updated_at) AS m FROM products'
    );
    const routeIds = await routeShopIds(req.bookerUser.id);
    const [schemeRows] = await pool.query(
      'SELECT COUNT(*) AS n, MAX(updated_at) AS m FROM trade_schemes'
    );
    const [orderRows] = await pool.query(
      'SELECT COUNT(*) AS n, MAX(updated_at) AS m FROM order_requests WHERE booker_user_id = ?',
      [req.bookerUser.id]
    );
    const [pendingRows] = await pool.query(
      `SELECT COUNT(*) AS n FROM shop_approval_requests
       WHERE requested_by_booker_id = ? AND status = 'pending'`,
      [req.bookerUser.id]
    );
    // The booker's route areas (with booking + delivery days) and a stamp so
    // the phone can tell when its cached route changed. The phone stores this
    // on every sync — see api-contract.md §4.2.
    const [areaRows] = await pool.query(
      `SELECT ar.id, ar.name, aa.booking_days, ar.delivery_days
       FROM booker_area_assignments aa
       JOIN booker_areas ar ON ar.id = aa.area_id
       WHERE aa.booker_user_id = ? ORDER BY ar.name ASC`,
      [req.bookerUser.id]
    );
    const [routeVer] = await pool.query(
      'SELECT COUNT(*) AS n, MAX(updated_at) AS m FROM booker_area_assignments WHERE booker_user_id = ?',
      [req.bookerUser.id]
    );
    const businessName = await getBusinessName();
    res.json(serialize({
      business_name: businessName,
      booker: { id: req.bookerUser.id, name: req.bookerUser.name },
      catalogue_version: `${catRows[0].n}:${catRows[0].m || 'none'}`,
      shops_version: `${routeIds.size}`,
      schemes_version: `${schemeRows[0].n}:${schemeRows[0].m || 'none'}`,
      orders_version: `${orderRows[0].n}:${orderRows[0].m || 'none'}`,
      pending_shops_version: `${pendingRows[0].n}`,
      routes_version: `${routeVer[0].n}:${routeVer[0].m || 'none'}`,
      areas: areaRows.map((r) => ({
        id: r.id,
        name: r.name,
        booking_days: parseDaysJson(r.booking_days),
        delivery_days: parseDaysJson(r.delivery_days),
      })),
      stock_as_of: new Date().toISOString(),
    }));
  } catch (e) { next(e); }
});

// ---- Booker phone: catalogue / shops / schemes / orders (Stage 2) -------
// All behind bookerAuth (device token, own booker only). The phone NEVER
// creates an invoice, takes a payment or deducts stock — the only
// money/stock effect in this whole section is the desk's convert-to-invoice
// below, through the existing sale-invoice create path.

const {
  r2: bookerR2,
  r4: bookerR4,
  EDITABLE_STATUSES,
  STAGE_AT_COLUMN,
  todayStr: bookerTodayStr,
  orderPayloadHash,
  nextOrderReference,
  availableStockForProducts,
  validateAndPriceLines,
  loadOrder,
  serializeOrder,
  loadSaleInvoiceLink,
} = bookerOrders;

// Routes & areas (2026-12-05): a booker's fixed route (Q1/D7) is their directly
// assigned shops (booker_shop_assignments) OR the shops in areas assigned to
// them (booker_area_assignments + booker_area_shops). One shop belongs to at
// most one area; one area has at most one booker in v1.
const ROUTE_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

// Validate a weekday list: array, JSON array string, or comma list → the
// validated subset in Mon..Sun order, or null when the input is unusable.
function parseWeekdays(value) {
  let list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = list.split(','); }
  }
  if (!Array.isArray(list)) return null;
  const days = [];
  for (const d of list) {
    const day = String(d || '').trim().toLowerCase();
    if (day === '') continue;
    // An unrecognised day is a client error, not a silent drop — the desk
    // would otherwise show "no days" for a typo like "funday".
    if (!ROUTE_WEEKDAYS.includes(day)) return null;
    if (!days.includes(day)) days.push(day);
  }
  return ROUTE_WEEKDAYS.filter((d) => days.includes(d));
}

// Days stored as JSON text on a row (booking_days / delivery_days) → array.
function parseDaysJson(text) {
  if (!text) return [];
  const days = parseWeekdays(text);
  return days === null ? [] : days;
}

// All customer ids on this booker's route (direct assignment OR via an area
// assigned to them), as a Set of numbers.
async function routeShopIds(bookerUserId) {
  const [direct] = await pool.query(
    'SELECT customer_id FROM booker_shop_assignments WHERE booker_user_id = ?',
    [bookerUserId]
  );
  const [viaArea] = await pool.query(
    `SELECT s.customer_id FROM booker_area_shops s
     JOIN booker_area_assignments a ON a.area_id = s.area_id
     WHERE a.booker_user_id = ?`,
    [bookerUserId]
  );
  return new Set([...direct, ...viaArea].map((r) => Number(r.customer_id)));
}

// Who owns this shop's route, if anyone: { booker_user_id, booker_name, via }
// with via 'direct' or 'area'. Direct assignment wins when both exist.
async function routeOwnerOfShop(customerId) {
  const [direct] = await pool.query(
    `SELECT a.booker_user_id, u.name AS booker_name FROM booker_shop_assignments a
     LEFT JOIN users u ON u.id = a.booker_user_id WHERE a.customer_id = ? LIMIT 1`,
    [customerId]
  );
  if (direct.length) return { booker_user_id: direct[0].booker_user_id, booker_name: direct[0].booker_name, via: 'direct' };
  const [viaArea] = await pool.query(
    `SELECT aa.booker_user_id, u.name AS booker_name FROM booker_area_shops s
     JOIN booker_area_assignments aa ON aa.area_id = s.area_id
     LEFT JOIN users u ON u.id = aa.booker_user_id WHERE s.customer_id = ? LIMIT 1`,
    [customerId]
  );
  if (viaArea.length) return { booker_user_id: viaArea[0].booker_user_id, booker_name: viaArea[0].booker_name, via: 'area' };
  return null;
}

// The area a shop belongs to, if any: { area_id, area_name }.
async function areaOfShop(customerId) {
  const [rows] = await pool.query(
    `SELECT ar.id AS area_id, ar.name AS area_name FROM booker_area_shops s
     JOIN booker_areas ar ON ar.id = s.area_id WHERE s.customer_id = ? LIMIT 1`,
    [customerId]
  );
  return rows.length ? { area_id: rows[0].area_id, area_name: rows[0].area_name } : null;
}

// Is this customer on this booker's fixed route? (Q1/D7.)
async function isShopOnRoute(bookerUserId, customerId) {
  const [direct] = await pool.query(
    'SELECT id FROM booker_shop_assignments WHERE booker_user_id = ? AND customer_id = ? LIMIT 1',
    [bookerUserId, customerId]
  );
  if (direct.length) return true;
  const [viaArea] = await pool.query(
    `SELECT s.id FROM booker_area_shops s
     JOIN booker_area_assignments a ON a.area_id = s.area_id
     WHERE a.booker_user_id = ? AND s.customer_id = ? LIMIT 1`,
    [bookerUserId, customerId]
  );
  return viaArea.length > 0;
}

function parseOrderIdParam(req, res, notFound = 'Order request not found') {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(404).json({ message: notFound });
    return null;
  }
  return id;
}

// Serialize one catalogue row (derived-table row — see GET /catalogue).
function catalogueRow(row, stockAsOf) {
  const onHand = Number(row.on_hand) || 0;
  const expiredQty = Number(row.expired_qty) || 0;
  const availableUnits = Math.max(0, onHand - expiredQty);
  const packSize = Math.max(1, Number(row.pack_size) || 1);
  return {
    id: row.id,
    name: row.name,
    product_code: row.product_code,
    barcode: row.barcode,
    formulation: row.formulation,
    category: row.category_id ? { id: row.category_id, name: row.category_name } : null,
    brand: row.brand_id ? { id: row.brand_id, name: row.brand_name } : null,
    pack_size: packSize,
    pack_sale_price: row.pack_sale_price === null ? null : Number(row.pack_sale_price),
    whole_sale_pack_price: row.whole_sale_pack_price === null ? null : Number(row.whole_sale_pack_price),
    // The booker price for this shop (PRICE RULE, bookerOrders.js): customer
    // override, else wholesale pack price, else retail pack price.
    pack_price: row.pack_price === null ? null : Number(row.pack_price),
    price_source: row.price_source,
    available_units: availableUnits,
    available_packs: Math.floor(availableUnits / packSize),
    stock_as_of: stockAsOf,
    // products.image is a stored path, not a served URL, and 0 products in
    // the test DB have one — return null, never invent a URL (D11).
    image: null,
    updated_at: row.updated_at,
  };
}

// GET /api/booker/catalogue — products the business sells, paginated
// (existing paginator style, default 25, max 100). ?search= (prefix over
// name/code/barcode/formulation/brand, mirroring GET /api/products),
// ?category_id=, ?in_stock=1 (available_packs > 0), ?customer_id= (prices
// resolve for that shop — must be on the booker's route), ?since= /
// ?updated_since= (delta: only rows with updated_at after the stamp — the
// phone sends its stored catalogue_version's max updated_at).
// Delta coverage: changed/added rows only. deleted_ids is always [] —
// products are never deleted and have no soft-delete column, so there is
// nothing to report as deleted. Full-catalogue pull: page through until
// next_page_url is null; ordering is stable (id ASC).
router.get('/catalogue', bookerAuth, async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const customerId = req.query.customer_id !== undefined && req.query.customer_id !== null && req.query.customer_id !== ''
      ? Number(req.query.customer_id) : null;
    if (customerId !== null && (!Number.isInteger(customerId) || customerId <= 0)) {
      return res.status(422).json({ message: 'customer_id is invalid.', errors: { customer_id: ['customer_id is invalid.'] } });
    }
    if (customerId !== null && !(await isShopOnRoute(req.bookerUser.id, customerId))) {
      return res.status(422).json({ message: 'That shop is not on your route.', errors: { customer_id: ['That shop is not on your route.'] } });
    }
    const search = String(req.query.search || req.query.q || '').trim();
    const categoryId = req.query.category_id !== undefined && req.query.category_id !== null && req.query.category_id !== ''
      ? Number(req.query.category_id) : null;
    const inStock = req.query.in_stock === '1' || req.query.in_stock === 'true';
    const sinceRaw = String(req.query.since || req.query.updated_since || '').trim();
    const since = sinceRaw ? sinceRaw.replace('T', ' ').slice(0, 19) : null;
    const stockAsOf = new Date().toISOString();
    const priceCustomerId = customerId || 0;

    // Derived table: per-product expired-batch qty + the booker price for
    // this shop, so the outer query can filter/sort on computed columns.
    const derived = `
      SELECT p.id, p.product_code, p.barcode, p.name, p.formulation,
             p.pack_size, p.pack_sale_price, p.whole_sale_pack_price,
             p.category_id, c.name AS category_name, p.brand_id, br.name AS brand_name,
             COALESCE(p.quantity, 0) AS on_hand,
             (SELECT COALESCE(SUM(b.quantity), 0) FROM batches b
              WHERE b.product_id = p.id AND b.expiry_date < CURDATE()) AS expired_qty,
             COALESCE(cwp.pack_price, p.whole_sale_pack_price, p.pack_sale_price) AS pack_price,
             CASE WHEN cwp.pack_price IS NOT NULL THEN 'customer'
                  WHEN p.whole_sale_pack_price IS NOT NULL THEN 'wholesale'
                  ELSE 'retail' END AS price_source,
             p.updated_at
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      LEFT JOIN brands br ON br.id = p.brand_id
      LEFT JOIN customer_whole_sale_prices cwp
        ON cwp.product_id = p.id AND cwp.customer_id = ?`;
    const where = [];
    const params = [priceCustomerId];
    if (search !== '') {
      const pat = search + '%';
      where.push('(t.name LIKE ? OR t.product_code LIKE ? OR t.barcode LIKE ? OR t.formulation LIKE ? OR t.brand_name LIKE ?)');
      params.push(pat, pat, pat, '%' + search + '%', pat);
    }
    if (categoryId !== null && Number.isInteger(categoryId) && categoryId > 0) {
      where.push('t.category_id = ?');
      params.push(categoryId);
    }
    if (inStock) {
      where.push('(t.on_hand - t.expired_qty) >= t.pack_size');
    }
    if (since) {
      where.push('t.updated_at > ?');
      params.push(since);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(
      `SELECT COUNT(*) AS n FROM (${derived}) t${whereSql}`, params
    );
    const total = Number(cnt.n);
    const [rows] = await pool.query(
      `SELECT * FROM (${derived}) t${whereSql} ORDER BY t.id ASC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]
    );
    const [catRows] = await pool.query(
      'SELECT COUNT(*) AS n, MAX(updated_at) AS m FROM products'
    );
    const out = paginate(req, total, rows.map((r) => catalogueRow(r, stockAsOf)), perPage, page);
    res.json({
      ...out,
      stock_as_of: stockAsOf,
      catalogue_version: `${catRows[0].n}:${catRows[0].m || 'none'}`,
      customer_id: customerId,
      deleted_ids: [],
    });
  } catch (e) { next(e); }
});

// Serialize one shop for the phone: safe fields only — never credit limits,
// credit status, tax or refill data (plan §4.1). `area` (when the shop sits
// in an area on this booker's route) is { area_id, area_name, booking_days }
// with booking_days as the stored JSON text.
function shopRow(c, status, assignedAt, lastOrder, area = null) {
  return {
    id: c.id,
    name: c.name,
    phone: c.phone,
    address: c.address,
    latitude: c.latitude === null || c.latitude === undefined ? null : Number(c.latitude),
    longitude: c.longitude === null || c.longitude === undefined ? null : Number(c.longitude),
    status,
    assigned_at: assignedAt || null,
    area_id: area ? area.area_id : null,
    area_name: area ? area.area_name : null,
    booking_days: area ? parseDaysJson(area.booking_days) : [],
    last_order: lastOrder ? {
      reference: lastOrder.reference,
      status: lastOrder.status,
      created_at: lastOrder.created_at,
    } : null,
  };
}

// GET /api/booker/shops — exactly the booker's assigned shops, plus their
// own pending new-shop requests (status 'pending_approval'). Nothing else.
// last_order is the booker's latest order request for that shop, where one
// exists — cheap (one query over the booker's own orders).
router.get('/shops', bookerAuth, async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    // Assigned = direct assignment OR a shop in an area assigned to this
    // booker (route membership, Q1). A directly assigned shop is listed once
    // (the area branch excludes it).
    const [assigned] = await pool.query(
      `SELECT c.*, a.assigned_at, ar.id AS area_id, ar.name AS area_name, aa.booking_days
       FROM customers c
       JOIN booker_shop_assignments a ON a.customer_id = c.id
       LEFT JOIN booker_area_shops s ON s.customer_id = c.id
       LEFT JOIN booker_areas ar ON ar.id = s.area_id
       LEFT JOIN booker_area_assignments aa ON aa.area_id = ar.id AND aa.booker_user_id = ?
       WHERE a.booker_user_id = ?
       UNION ALL
       SELECT c.*, aa.assigned_at, ar.id AS area_id, ar.name AS area_name, aa.booking_days
       FROM customers c
       JOIN booker_area_shops s ON s.customer_id = c.id
       JOIN booker_areas ar ON ar.id = s.area_id
       JOIN booker_area_assignments aa ON aa.area_id = ar.id
       WHERE aa.booker_user_id = ?
         AND NOT EXISTS (SELECT 1 FROM booker_shop_assignments a2 WHERE a2.customer_id = c.id AND a2.booker_user_id = ?)
       ORDER BY name ASC`,
      [req.bookerUser.id, req.bookerUser.id, req.bookerUser.id, req.bookerUser.id]
    );
    const [pending] = await pool.query(
      `SELECT c.*, NULL AS assigned_at FROM customers c
       JOIN shop_approval_requests sar ON sar.customer_id = c.id
       WHERE sar.requested_by_booker_id = ? AND sar.status = 'pending'
         AND NOT EXISTS (SELECT 1 FROM booker_shop_assignments a2 WHERE a2.customer_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM booker_area_shops s2 JOIN booker_area_assignments aa2 ON aa2.area_id = s2.area_id WHERE s2.customer_id = c.id)
       ORDER BY c.name ASC`,
      [req.bookerUser.id]
    );
    const [lastOrders] = await pool.query(
      `SELECT o.* FROM order_requests o
       WHERE o.booker_user_id = ?
         AND o.id IN (SELECT MAX(id) FROM order_requests WHERE booker_user_id = ? GROUP BY customer_id)`,
      [req.bookerUser.id, req.bookerUser.id]
    );
    const lastByCustomer = new Map(lastOrders.map((o) => [Number(o.customer_id), o]));
    const shops = [
      ...assigned.map((c) => shopRow(c, 'active', c.assigned_at, lastByCustomer.get(Number(c.id)) || null,
        c.area_id ? { area_id: c.area_id, area_name: c.area_name, booking_days: c.booking_days } : null)),
      ...pending.map((c) => shopRow(c, 'pending_approval', null, lastByCustomer.get(Number(c.id)) || null)),
    ];
    const total = shops.length;
    const pageRows = shops.slice(offset, offset + perPage);
    res.json(paginate(req, total, pageRows, perPage, page));
  } catch (e) { next(e); }
});

// GET /api/booker/schemes — trade schemes applicable to the booker's shops
// (same matching rules as resolveAutoTradeBonus: active, in date window,
// sale_type 'all' or wholesale, customer NULL-or-one-of-the-route). Display
// data only — the phone never computes a bonus; the invoice path does.
// 0 schemes in the test DB returns [] — correct, not an error.
router.get('/schemes', bookerAuth, async (req, res, next) => {
  try {
    // Schemes match the booker's whole route (direct + area shops).
    const customerIds = [...(await routeShopIds(req.bookerUser.id))];
    const [schemes] = await pool.query(
      `SELECT * FROM trade_schemes
       WHERE is_active = 1
         AND (start_date IS NULL OR start_date <= CURDATE())
         AND (end_date IS NULL OR end_date >= CURDATE())
         AND (sale_type = 'all' OR sale_type = ?)
         AND (customer_id IS NULL ${customerIds.length ? `OR customer_id IN (${customerIds.map(() => '?').join(',')})` : ''})
       ORDER BY priority DESC, id ASC`,
      ['wholesale', ...customerIds]
    );
    const out = [];
    for (const s of schemes) {
      let targetName = null;
      try {
        if (s.target_type === 'product') {
          const [r] = await pool.query('SELECT name FROM products WHERE id = ? LIMIT 1', [s.target_id]);
          targetName = r[0]?.name || null;
        } else if (s.target_type === 'brand') {
          const [r] = await pool.query('SELECT name FROM brands WHERE id = ? LIMIT 1', [s.target_id]);
          targetName = r[0]?.name || null;
        } else if (s.target_type === 'category') {
          const [r] = await pool.query('SELECT name FROM categories WHERE id = ? LIMIT 1', [s.target_id]);
          targetName = r[0]?.name || null;
        }
      } catch { /* name stays null */ }
      const [slabs] = await pool.query(
        'SELECT * FROM trade_scheme_slabs WHERE trade_scheme_id = ? ORDER BY min_qty ASC, id ASC',
        [s.id]
      );
      const slabRows = [];
      for (const sl of slabs) {
        let bonusProductName = null;
        if (sl.bonus_product_id) {
          const [r] = await pool.query('SELECT name FROM products WHERE id = ? LIMIT 1', [sl.bonus_product_id]);
          bonusProductName = r[0]?.name || null;
        }
        slabRows.push({
          id: sl.id,
          min_qty: Number(sl.min_qty),
          max_qty: sl.max_qty === null ? null : Number(sl.max_qty),
          bonus_qty: Number(sl.bonus_qty),
          bonus_product_id: sl.bonus_product_id,
          bonus_product_name: bonusProductName,
        });
      }
      out.push({
        id: s.id,
        name: s.name,
        scheme_type: s.scheme_type,
        target_type: s.target_type,
        target_id: s.target_id,
        target_name: targetName,
        bonus_type: s.bonus_type,
        customer_id: s.customer_id,
        sale_type: s.sale_type,
        start_date: s.start_date,
        end_date: s.end_date,
        priority: s.priority,
        notes: s.notes,
        slabs: slabRows,
      });
    }
    res.json(serialize({ data: out }));
  } catch (e) { next(e); }
});

// POST /api/booker/order-requests — the booker sends an order request.
// Body: idempotency_key (REQUIRED, phone UUID — a retry returns the
// original order, never a duplicate), customer_id, lines [{product_id,
// pack_quantity | unit_quantity, pack_price (snapshot)}], delivery_note.
// The server re-validates everything: shop on the route, products exist,
// pack-or-unit quantities, prices re-resolved server-side (a moved price
// is a 409 conflict with old/new values, never a silent rewrite), stock
// re-checked (over-stock accepted WITH needs_stock_confirmation, never
// clamped). Transactional save. Returns the server reference + received.
router.post('/order-requests', bookerAuth, async (req, res, next) => {
  try {
    const body = req.body || {};
    const idemKey = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
    if (!idemKey || idemKey.length > 100) {
      return res.status(422).json({
        message: 'idempotency_key is required (phone-generated UUID).',
        errors: { idempotency_key: ['idempotency_key is required (phone-generated UUID).'] },
      });
    }
    const customerId = Number(body.customer_id);
    if (!Number.isInteger(customerId) || customerId <= 0) {
      return res.status(422).json({
        message: 'customer_id is required.',
        errors: { customer_id: ['customer_id is required.'] },
      });
    }
    const deliveryNote = body.delivery_note !== undefined && body.delivery_note !== null
      ? String(body.delivery_note).slice(0, 1000) : null;
    const lines = Array.isArray(body.lines) ? body.lines : [];

    // Idempotent retry: same key + same payload returns the original
    // order (200); same key + different payload is a 409 (SQ5-BUG-01).
    const [existing] = await pool.query(
      'SELECT * FROM order_requests WHERE idempotency_key = ? AND booker_user_id = ? LIMIT 1',
      [idemKey, req.bookerUser.id]
    );
    if (existing.length) {
      const payloadHash = orderPayloadHash(customerId, lines, deliveryNote);
      if (existing[0].payload_hash && existing[0].payload_hash !== payloadHash) {
        return res.status(409).json({
          message: `Idempotency key already used for a different order (${existing[0].reference}) — start a new order instead of retrying this one.`,
          id: existing[0].id, reference: existing[0].reference, already_submitted: true, payload_mismatch: true,
        });
      }
      const loaded = await loadOrder(pool, existing[0].id);
      const invoice = await loadSaleInvoiceLink(pool, existing[0].sale_invoice_id);
      return res.status(200).json(serialize({
        ...serializeOrder(loaded.order, loaded.items, invoice),
        already_submitted: true,
      }));
    }
    if (!(await isShopOnRoute(req.bookerUser.id, customerId))) {
      return res.status(422).json({
        message: 'That shop is not on your route.',
        errors: { customer_id: ['That shop is not on your route.'] },
      });
    }

    const conn = await pool.getConnection();
    try {
      const priced = await validateAndPriceLines(conn, customerId, lines);
      if (Object.keys(priced.errors).length) {
        return res.status(422).json({ message: 'The given data was invalid.', errors: priced.errors });
      }
      if (priced.conflicts.length) {
        return res.status(409).json({
          message: 'Prices have changed since you synced. Review the new prices and submit again.',
          price_conflicts: priced.conflicts,
        });
      }
      const payloadHash = orderPayloadHash(customerId, lines, deliveryNote);
      let created = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await conn.beginTransaction();
          const reference = await nextOrderReference(conn);
          const [ins] = await conn.query(
            `INSERT INTO order_requests
               (reference, booker_user_id, customer_id, status, delivery_note,
                estimated_total, idempotency_key, payload_hash, received_at)
             VALUES (?, ?, ?, 'received', ?, ?, ?, ?, NOW())`,
            [reference, req.bookerUser.id, customerId, deliveryNote,
             priced.estimated_total, idemKey, payloadHash]
          );
          const orderId = ins.insertId;
          for (const l of priced.lines) {
            await conn.query(
              `INSERT INTO order_request_items
                 (order_request_id, product_id, pack_size, pack_quantity, unit_quantity,
                  pack_price, needs_stock_confirmation, trade_scheme_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [orderId, l.product_id, l.pack_size, l.pack_quantity, l.unit_quantity,
               l.pack_price, l.needs_stock_confirmation ? 1 : 0, l.trade_scheme_id]
            );
          }
          await conn.commit();
          created = orderId;
          break;
        } catch (e) {
          await conn.rollback().catch(() => {});
          const isRefCollision = e.code === 'ER_DUP_ENTRY'
            && String(e.message || '').includes('order_requests_reference_unique');
          if (!isRefCollision || attempt === 3) throw e;
        }
      }
      const loaded = await loadOrder(pool, created);
      await audit('order_request.submit', {
        bookerUserId: req.bookerUser.id,
        deviceId: req.deviceId,
        detail: { order_id: created, reference: loaded.order.reference, customer_id: customerId, lines: priced.lines.length, estimated_total: priced.estimated_total },
      });
      res.status(201).json(serialize(serializeOrder(loaded.order, loaded.items, null)));
    } finally {
      conn.release();
    }
  } catch (e) { next(e); }
});

// GET /api/booker/order-requests — the booker's own orders, server status +
// stage timestamps, paginated. ?status= / ?customer_id= filters.
router.get('/order-requests', bookerAuth, async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const where = ['o.booker_user_id = ?'];
    const params = [req.bookerUser.id];
    const status = String(req.query.status || '').trim();
    if (status !== '') { where.push('o.status = ?'); params.push(status); }
    const customerId = Number(req.query.customer_id);
    if (Number.isInteger(customerId) && customerId > 0) { where.push('o.customer_id = ?'); params.push(customerId); }
    const [[cnt]] = await pool.query(
      `SELECT COUNT(*) AS n FROM order_requests o WHERE ${where.join(' AND ')}`, params
    );
    const [rows] = await pool.query(
      `SELECT o.* FROM order_requests o WHERE ${where.join(' AND ')}
       ORDER BY o.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]
    );
    const out = [];
    for (const row of rows) {
      const loaded = await loadOrder(pool, row.id);
      const invoice = await loadSaleInvoiceLink(pool, row.sale_invoice_id);
      out.push(serializeOrder(loaded.order, loaded.items, invoice));
    }
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

// GET /api/booker/order-requests/:id — one order + stage timeline (server
// timestamps only). Another booker's order is a 404, never a leak.
router.get('/order-requests/:id', bookerAuth, async (req, res, next) => {
  try {
    const orderId = parseOrderIdParam(req, res);
    if (orderId === null) return;
    const loaded = await loadOrder(pool, orderId);
    if (!loaded || Number(loaded.order.booker_user_id) !== Number(req.bookerUser.id)) {
      return res.status(404).json({ message: 'Order request not found' });
    }
    const invoice = await loadSaleInvoiceLink(pool, loaded.order.sale_invoice_id);
    res.json(serialize(serializeOrder(loaded.order, loaded.items, invoice)));
  } catch (e) { next(e); }
});

// PUT /api/booker/order-requests/:id — edit lines, only while received /
// under_review (Q9). After the desk accepts: 422 "Contact the order desk".
// Lines are re-validated and re-priced exactly like a fresh submit
// (price conflict → 409, no order change).
router.put('/order-requests/:id', bookerAuth, async (req, res, next) => {
  try {
    const orderId = parseOrderIdParam(req, res);
    if (orderId === null) return;
    const loaded = await loadOrder(pool, orderId);
    if (!loaded || Number(loaded.order.booker_user_id) !== Number(req.bookerUser.id)) {
      return res.status(404).json({ message: 'Order request not found' });
    }
    if (!EDITABLE_STATUSES.includes(loaded.order.status)) {
      return res.status(422).json({ message: 'This order can no longer be edited. Contact the order desk.' });
    }
    const body = req.body || {};
    const lines = Array.isArray(body.lines) ? body.lines : null;
    const deliveryNote = body.delivery_note !== undefined
      ? (body.delivery_note === null ? null : String(body.delivery_note).slice(0, 1000))
      : loaded.order.delivery_note;
    if (lines === null && body.delivery_note === undefined) {
      return res.status(422).json({ message: 'Nothing to update.', errors: { lines: ['Send lines and/or delivery_note.'] } });
    }
    const conn = await pool.getConnection();
    try {
      let priced = null;
      if (lines !== null) {
        priced = await validateAndPriceLines(conn, loaded.order.customer_id, lines);
        if (Object.keys(priced.errors).length) {
          return res.status(422).json({ message: 'The given data was invalid.', errors: priced.errors });
        }
        if (priced.conflicts.length) {
          return res.status(409).json({
            message: 'Prices have changed since you synced. Review the new prices and submit again.',
            price_conflicts: priced.conflicts,
          });
        }
      }
      await conn.beginTransaction();
      if (priced !== null) {
        await conn.query('DELETE FROM order_request_items WHERE order_request_id = ?', [orderId]);
        for (const l of priced.lines) {
          await conn.query(
            `INSERT INTO order_request_items
               (order_request_id, product_id, pack_size, pack_quantity, unit_quantity,
                pack_price, needs_stock_confirmation, trade_scheme_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [orderId, l.product_id, l.pack_size, l.pack_quantity, l.unit_quantity,
             l.pack_price, l.needs_stock_confirmation ? 1 : 0, l.trade_scheme_id]
          );
        }
      }
      const payloadHash = priced !== null
        ? orderPayloadHash(loaded.order.customer_id, lines, deliveryNote)
        : loaded.order.payload_hash;
      await conn.query(
        `UPDATE order_requests SET delivery_note = ?, estimated_total = ?,
           payload_hash = ?, updated_at = NOW() WHERE id = ?`,
        [deliveryNote, priced !== null ? priced.estimated_total : loaded.order.estimated_total,
         payloadHash, orderId]
      );
      await conn.commit();
      const reloaded = await loadOrder(pool, orderId);
      await audit('order_request.edit', {
        bookerUserId: req.bookerUser.id,
        deviceId: req.deviceId,
        detail: { order_id: orderId, reference: reloaded.order.reference },
      });
      res.json(serialize(serializeOrder(reloaded.order, reloaded.items, null)));
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  } catch (e) { next(e); }
});

// POST /api/booker/order-requests/:id/cancel — same window as edit (Q9).
router.post('/order-requests/:id/cancel', bookerAuth, async (req, res, next) => {
  try {
    const orderId = parseOrderIdParam(req, res);
    if (orderId === null) return;
    const loaded = await loadOrder(pool, orderId);
    if (!loaded || Number(loaded.order.booker_user_id) !== Number(req.bookerUser.id)) {
      return res.status(404).json({ message: 'Order request not found' });
    }
    if (!EDITABLE_STATUSES.includes(loaded.order.status)) {
      return res.status(422).json({ message: 'This order can no longer be cancelled. Contact the order desk.' });
    }
    await pool.query(
      "UPDATE order_requests SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW() WHERE id = ?",
      [orderId]
    );
    const reloaded = await loadOrder(pool, orderId);
    await audit('order_request.cancel', {
      bookerUserId: req.bookerUser.id,
      deviceId: req.deviceId,
      detail: { order_id: orderId, reference: reloaded.order.reference },
    });
    res.json(serialize(serializeOrder(reloaded.order, reloaded.items, null)));
  } catch (e) { next(e); }
});

// POST /api/booker/shops — request a new shop (Q2). Creates a pending
// customer + a shop_approval_requests row; the shop joins the booker's
// route only after a manager approves (desk). Duplicate check on name /
// phone via server query: an existing shop is returned for the booker to
// open instead of silently duplicating. lat/lng are saved when provided
// (the generic POST /api/customers cannot save them — CUSTOMER_FIELDS
// omits latitude/longitude).
router.post('/shops', bookerAuth, async (req, res, next) => {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const phone = String(body.phone || '').trim();
    const address = String(body.address || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const latitude = body.latitude !== undefined && body.latitude !== null && body.latitude !== ''
      ? Number(body.latitude) : null;
    const longitude = body.longitude !== undefined && body.longitude !== null && body.longitude !== ''
      ? Number(body.longitude) : null;
    const errors = {};
    if (!name || name.length > 255) errors.name = ['The shop name is required.'];
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = ['The email must be a valid email address.'];
    if (latitude !== null && (Number.isNaN(latitude) || latitude < -90 || latitude > 90)) errors.latitude = ['Latitude must be between -90 and 90.'];
    if (longitude !== null && (Number.isNaN(longitude) || longitude < -180 || longitude > 180)) errors.longitude = ['Longitude must be between -180 and 180.'];
    if (Object.keys(errors).length) {
      return res.status(422).json({ message: 'The given data was invalid.', errors });
    }

    // Duplicate check: same name (UNIQUE) or same phone.
    let existing = null;
    const [byName] = await pool.query('SELECT * FROM customers WHERE name = ? LIMIT 1', [name]);
    if (byName.length) existing = byName[0];
    else if (phone !== '') {
      const [byPhone] = await pool.query('SELECT * FROM customers WHERE phone = ? LIMIT 1', [phone]);
      if (byPhone.length) existing = byPhone[0];
    }
    if (email !== '') {
      const [byEmail] = await pool.query('SELECT * FROM customers WHERE email = ? LIMIT 1', [email]);
      if (byEmail.length && (!existing || Number(byEmail[0].id) !== Number(existing.id))) {
        return res.status(422).json({
          message: 'A customer with this email already exists.',
          errors: { email: ['A customer with this email already exists.'] },
        });
      }
    }

    const shopResponse = async (customer, approval) => {
      const lastByCustomer = null;
      return serialize({
        shop: shopRow(customer, approval && approval.status === 'pending' ? 'pending_approval' : 'active', null, lastByCustomer),
        approval: approval ? {
          id: approval.id, status: approval.status,
          requested_at: approval.requested_at, decided_at: approval.decided_at,
        } : null,
      });
    };

    if (existing) {
      // Route ownership covers direct assignment AND area membership.
      const owner = await routeOwnerOfShop(existing.id);
      if (owner && Number(owner.booker_user_id) === Number(req.bookerUser.id)) {
        return res.status(200).json(await shopResponse(existing, null));
      }
      if (owner) {
        return res.status(422).json({
          message: 'That shop is already on another booker\'s route.',
          errors: { name: ['That shop is already on another booker\'s route.'] },
        });
      }
      const [pend] = await pool.query(
        "SELECT * FROM shop_approval_requests WHERE customer_id = ? AND status = 'pending' LIMIT 1",
        [existing.id]
      );
      if (pend.length) {
        if (Number(pend[0].requested_by_booker_id) === Number(req.bookerUser.id)) {
          return res.status(200).json(await shopResponse(existing, pend[0]));
        }
        return res.status(422).json({
          message: 'That shop is already waiting for approval from another booker.',
          errors: { name: ['That shop is already waiting for approval from another booker.'] },
        });
      }
      const [ins] = await pool.query(
        'INSERT INTO shop_approval_requests (customer_id, requested_by_booker_id, status) VALUES (?, ?, \'pending\')',
        [existing.id, req.bookerUser.id]
      );
      const [approval] = await pool.query('SELECT * FROM shop_approval_requests WHERE id = ? LIMIT 1', [ins.insertId]);
      await audit('shop_request.create', {
        bookerUserId: req.bookerUser.id,
        deviceId: req.deviceId,
        detail: { customer_id: existing.id, name: existing.name, existing_customer: true },
      });
      return res.status(201).json(await shopResponse(existing, approval[0]));
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [ins] = await conn.query(
        'INSERT INTO customers (name, email, phone, address, latitude, longitude) VALUES (?, ?, ?, ?, ?, ?)',
        [name, email || null, phone || null, address || null, latitude, longitude]
      );
      const customerId = ins.insertId;
      const [appr] = await conn.query(
        'INSERT INTO shop_approval_requests (customer_id, requested_by_booker_id, status) VALUES (?, ?, \'pending\')',
        [customerId, req.bookerUser.id]
      );
      await conn.commit();
      const [cust] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
      const [approval] = await pool.query('SELECT * FROM shop_approval_requests WHERE id = ? LIMIT 1', [appr.insertId]);
      await audit('shop_request.create', {
        bookerUserId: req.bookerUser.id,
        deviceId: req.deviceId,
        detail: { customer_id: customerId, name, existing_customer: false },
      });
      res.status(201).json(await shopResponse(cust[0], approval[0]));
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  } catch (e) { next(e); }
});

// ---- Desk: order queue + shop approvals (Stage 2, API only) --------------
// Minimal desk UI is OUT of scope for this stage (API only). Desk calls use
// the admin web token + booker.orders.* permissions (booker.manage for shop
// approvals — booker administration). The desk user also needs
// sale-invoice.create for convert-to-invoice: the conversion calls the
// existing POST /api/sale-invoices path with the caller's own token.

const DESK_ORDER_QUEUE_ORDER = `CASE o.status
  WHEN 'received' THEN 0 WHEN 'under_review' THEN 1 WHEN 'accepted' THEN 2
  WHEN 'packing' THEN 3 WHEN 'invoiced' THEN 4 WHEN 'dispatched' THEN 5
  WHEN 'delivered' THEN 6 WHEN 'rejected' THEN 7 ELSE 8 END, o.id DESC`;

async function serializeDeskOrder(row) {
  const loaded = await loadOrder(pool, row.id);
  const invoice = await loadSaleInvoiceLink(pool, row.sale_invoice_id);
  const base = serializeOrder(loaded.order, loaded.items, invoice);
  return {
    ...base,
    booker: row.booker_name ? { id: row.booker_user_id, name: row.booker_name, email: row.booker_email || null } : null,
    shop: row.shop_name ? { id: row.customer_id, name: row.shop_name, phone: row.shop_phone || null } : null,
    lines_count: loaded.items.length,
  };
}

// GET /api/booker/desk/order-requests — the desk queue: received /
// under-review first, with booker, shop, totals, over-stock flags.
router.get(
  '/desk/order-requests',
  authMiddleware,
  requirePerm('booker.orders.view', 'booker.orders.manage'),
  async (req, res, next) => {
    try {
      const { perPage, page, offset } = pageParams(req, 25, 100);
      const where = ['1 = 1'];
      const params = [];
      // Comma-separated statuses (e.g. the "Awaiting Action" KPI card sends
      // "received,under_review"); a single value behaves exactly as before.
      const statuses = String(req.query.status || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (statuses.length === 1) { where.push('o.status = ?'); params.push(statuses[0]); }
      else if (statuses.length > 1) {
        where.push(`o.status IN (${statuses.map(() => '?').join(',')})`);
        params.push(...statuses);
      }
      const bookerId = Number(req.query.booker_user_id);
      if (Number.isInteger(bookerId) && bookerId > 0) { where.push('o.booker_user_id = ?'); params.push(bookerId); }
      const customerId = Number(req.query.customer_id);
      if (Number.isInteger(customerId) && customerId > 0) { where.push('o.customer_id = ?'); params.push(customerId); }
      const [[cnt]] = await pool.query(
        `SELECT COUNT(*) AS n FROM order_requests o WHERE ${where.join(' AND ')}`, params
      );
      const [rows] = await pool.query(
        `SELECT o.*, u.name AS booker_name, u.email AS booker_email,
                c.name AS shop_name, c.phone AS shop_phone
         FROM order_requests o
         LEFT JOIN users u ON u.id = o.booker_user_id
         LEFT JOIN customers c ON c.id = o.customer_id
         WHERE ${where.join(' AND ')}
         ORDER BY ${DESK_ORDER_QUEUE_ORDER} LIMIT ? OFFSET ?`,
        [...params, perPage, offset]
      );
      const out = [];
      for (const row of rows) out.push(await serializeDeskOrder(row));
      res.json(paginate(req, Number(cnt.n), out, perPage, page));
    } catch (e) { next(e); }
  }
);

// GET /api/booker/desk/order-requests/:id — one order for the desk.
router.get(
  '/desk/order-requests/:id',
  authMiddleware,
  requirePerm('booker.orders.view', 'booker.orders.manage'),
  async (req, res, next) => {
    try {
      const orderId = parseOrderIdParam(req, res);
      if (orderId === null) return;
      const [rows] = await pool.query(
        `SELECT o.*, u.name AS booker_name, u.email AS booker_email,
                c.name AS shop_name, c.phone AS shop_phone
         FROM order_requests o
         LEFT JOIN users u ON u.id = o.booker_user_id
         LEFT JOIN customers c ON c.id = o.customer_id
         WHERE o.id = ? LIMIT 1`,
        [orderId]
      );
      if (!rows.length) return res.status(404).json({ message: 'Order request not found' });
      res.json(serialize(await serializeDeskOrder(rows[0])));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/desk/order-requests/:id/accept — received/under_review
// → accepted.
router.post(
  '/desk/order-requests/:id/accept',
  authMiddleware,
  requirePerm('booker.orders.manage'),
  async (req, res, next) => {
    try {
      const orderId = parseOrderIdParam(req, res);
      if (orderId === null) return;
      const loaded = await loadOrder(pool, orderId);
      if (!loaded) return res.status(404).json({ message: 'Order request not found' });
      if (!['received', 'under_review'].includes(loaded.order.status)) {
        return res.status(422).json({ message: `Only a received or under-review order can be accepted (current: ${loaded.order.status}).` });
      }
      await pool.query(
        "UPDATE order_requests SET status = 'accepted', accepted_at = NOW(), updated_at = NOW() WHERE id = ?",
        [orderId]
      );
      const reloaded = await loadOrder(pool, orderId);
      await audit('order_request.accept', {
        bookerUserId: reloaded.order.booker_user_id,
        actorUserId: req.user.id,
        detail: { order_id: orderId, reference: reloaded.order.reference },
      });
      res.json(serialize(serializeOrder(reloaded.order, reloaded.items, null)));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/desk/order-requests/:id/reject — received/under_review
// → rejected. A reason is required.
router.post(
  '/desk/order-requests/:id/reject',
  authMiddleware,
  requirePerm('booker.orders.manage'),
  async (req, res, next) => {
    try {
      const orderId = parseOrderIdParam(req, res);
      if (orderId === null) return;
      const reason = String((req.body || {}).rejected_reason || '').trim();
      if (!reason) {
        return res.status(422).json({
          message: 'A rejection reason is required.',
          errors: { rejected_reason: ['A rejection reason is required.'] },
        });
      }
      const loaded = await loadOrder(pool, orderId);
      if (!loaded) return res.status(404).json({ message: 'Order request not found' });
      if (!['received', 'under_review'].includes(loaded.order.status)) {
        return res.status(422).json({ message: `Only a received or under-review order can be rejected (current: ${loaded.order.status}).` });
      }
      await pool.query(
        "UPDATE order_requests SET status = 'rejected', rejected_reason = ?, rejected_at = NOW(), updated_at = NOW() WHERE id = ?",
        [reason, orderId]
      );
      const reloaded = await loadOrder(pool, orderId);
      await audit('order_request.reject', {
        bookerUserId: reloaded.order.booker_user_id,
        actorUserId: req.user.id,
        detail: { order_id: orderId, reference: reloaded.order.reference, reason },
      });
      res.json(serialize(serializeOrder(reloaded.order, reloaded.items, null)));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/desk/order-requests/:id/stage — packing / dispatched /
// delivered transitions (packer/shipper actions), plus under_review from
// received (the desk marking an order as being reviewed). The phone only
// ever reads these, with the server's timestamp.
const DESK_STAGE_TRANSITIONS = {
  received: ['under_review'],
  accepted: ['packing'],
  invoiced: ['dispatched'],
  dispatched: ['delivered'],
};
router.post(
  '/desk/order-requests/:id/stage',
  authMiddleware,
  requirePerm('booker.orders.manage'),
  async (req, res, next) => {
    try {
      const orderId = parseOrderIdParam(req, res);
      if (orderId === null) return;
      const stage = String((req.body || {}).stage || '').trim();
      const loaded = await loadOrder(pool, orderId);
      if (!loaded) return res.status(404).json({ message: 'Order request not found' });
      const allowed = DESK_STAGE_TRANSITIONS[loaded.order.status] || [];
      if (!allowed.includes(stage)) {
        return res.status(422).json({
          message: `Cannot move an order from ${loaded.order.status} to ${stage || '(none)'}. Allowed from ${loaded.order.status}: ${allowed.join(', ') || 'none'}.`,
          errors: { stage: [`Cannot move an order from ${loaded.order.status} to ${stage || '(none)'}.`] },
        });
      }
      const atColumn = STAGE_AT_COLUMN[stage];
      await pool.query(
        `UPDATE order_requests SET status = ?, ${atColumn} = NOW(), updated_at = NOW() WHERE id = ?`,
        [stage, orderId]
      );
      const reloaded = await loadOrder(pool, orderId);
      await audit('order_request.stage', {
        bookerUserId: reloaded.order.booker_user_id,
        actorUserId: req.user.id,
        detail: { order_id: orderId, reference: reloaded.order.reference, stage },
      });
      res.json(serialize(serializeOrder(reloaded.order, reloaded.items, null)));
    } catch (e) { next(e); }
  }
);

// Allocate one order line's units across unbatched stock first, then
// non-expired batches in FEFO order (earliest expiry first). The existing
// sale-invoice validator rejects an unbatched item when the unbatched
// balance is short even though batched stock exists ("Please select a
// batch"), so the conversion must name batches — this allocation is what
// makes convert work for batched products. Returns invoice items
// [{product_id, pack_size, pack_quantity, unit_quantity, quantity,
// pack_price, price, sale_type, is_custom_price, batch_number, expiry}]
// or { shortfall: [...] } when the sellable stock cannot cover a line
// (the desk must confirm stock first — an over-stock order converts only
// once the stock is actually there).
async function allocateConvertItems(conn, orderItems) {
  const productIds = [...new Set(orderItems.map((i) => Number(i.product_id)))];
  const [products] = await conn.query(
    `SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds
  );
  const productById = new Map(products.map((p) => [Number(p.id), p]));
  const [batchRows] = await conn.query(
    `SELECT * FROM batches WHERE product_id IN (${productIds.map(() => '?').join(',')})
     ORDER BY expiry_date ASC, id ASC`,
    productIds
  );
  const batchesByProduct = new Map();
  for (const b of batchRows) {
    if (!batchesByProduct.has(Number(b.product_id))) batchesByProduct.set(Number(b.product_id), []);
    batchesByProduct.get(Number(b.product_id)).push(b);
  }
  const stock = await availableStockForProducts(conn, productIds);
  const today = bookerTodayStr();
  const isExpiredBatch = (b) => String(b.expiry_date || '').slice(0, 10) < today;

  // Aggregate units per product across the order's lines (duplicate product
  // lines are merged for allocation; the price is per product+customer).
  const unitsByProduct = new Map();
  for (const it of orderItems) {
    const units = Math.round(Number(it.pack_quantity) * Number(it.pack_size)) + Math.round(Number(it.unit_quantity));
    unitsByProduct.set(Number(it.product_id), (unitsByProduct.get(Number(it.product_id)) || 0) + units);
  }

  const shortfall = [];
  const invoiceItems = [];
  for (const [productId, units] of unitsByProduct) {
    const product = productById.get(productId);
    const avail = stock.get(productId);
    const sellable = avail ? avail.available_units : 0;
    if (units > sellable) {
      shortfall.push({ product_id: productId, product_name: product?.name || null, requested_units: units, available_units: sellable });
      continue;
    }
    const line = orderItems.find((i) => Number(i.product_id) === productId);
    const packSize = Math.max(1, Number(line.pack_size) || Number(product.pack_size) || 1);
    const packPrice = bookerR2(Number(line.pack_price));
    const unitPrice = bookerR4(packPrice / packSize);
    const batches = (batchesByProduct.get(productId) || []).filter((b) => !isExpiredBatch(b) && Number(b.quantity) > 0);
    const totalBatched = (batchesByProduct.get(productId) || []).reduce((s, b) => s + (Number(b.quantity) || 0), 0);
    let unbatchedAvailable = Math.max(0, (Number(product.quantity) || 0) - totalBatched);
    let remaining = units;
    const pushItem = (qty, batchNumber, expiry) => {
      if (qty <= 0) return;
      invoiceItems.push({
        product_id: productId,
        pack_size: packSize,
        pack_quantity: bookerR2(qty / packSize),
        unit_quantity: qty,
        quantity: qty,
        pack_price: packPrice,
        price: unitPrice,
        sale_type: 'wholesale',
        is_custom_price: false,
        batch_number: batchNumber || null,
        expiry: expiry || null,
      });
    };
    const unbatchedTake = Math.min(remaining, unbatchedAvailable);
    pushItem(unbatchedTake, null, null);
    remaining -= unbatchedTake;
    for (const b of batches) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, Number(b.quantity));
      pushItem(take, b.batch_number, String(b.expiry_date).slice(0, 10));
      remaining -= take;
    }
    if (remaining > 0) {
      shortfall.push({ product_id: productId, product_name: product?.name || null, requested_units: units, available_units: sellable });
    }
  }
  if (shortfall.length) return { shortfall };
  return { invoiceItems };
}

// POST /api/booker/desk/order-requests/:id/convert-to-invoice — the ONLY
// place a booker order becomes a sale invoice. Calls the existing
// POST /api/sale-invoices path (same server, loopback, with the desk
// caller's own Authorization header, so its permissions and the invoice
// path's pricing/stock/ledger rules all apply unchanged) with
// idempotency_key = the order's key — converting twice returns the same
// invoice, never a second one. The invoice is a CREDIT invoice (the shop
// owes the distributor; nothing is received at conversion) with
// sale_type wholesale. Only accepted/packing orders convert; an over-stock
// order converts only once the stock is actually there (422 otherwise).
// POST /api/booker/desk/order-requests/:id/link-invoice — link a manually
// saved wholesale invoice from the Wholesale Invoice Form to an accepted/packing
// booker order request and mark the order as invoiced.
router.post(
  '/desk/order-requests/:id/link-invoice',
  authMiddleware,
  requirePerm('booker.orders.manage', 'sale-invoice.create'),
  async (req, res, next) => {
    try {
      const orderId = parseOrderIdParam(req, res);
      if (orderId === null) return;
      const saleInvoiceId = Number((req.body || {}).sale_invoice_id);
      if (!Number.isInteger(saleInvoiceId) || saleInvoiceId <= 0) {
        return res.status(422).json({ message: 'sale_invoice_id is required.' });
      }
      const loaded = await loadOrder(pool, orderId);
      if (!loaded) return res.status(404).json({ message: 'Order request not found' });
      const [[inv]] = await pool.query('SELECT id, posted_number FROM sale_invoices WHERE id = ? LIMIT 1', [saleInvoiceId]);
      if (!inv) return res.status(404).json({ message: 'Sale invoice not found.' });

      // Link both ways (plan §7), mirroring convert-to-invoice: the invoice
      // row carries order_request_id, the order carries sale_invoice_id.
      await pool.query(
        'UPDATE sale_invoices SET order_request_id = ? WHERE id = ? AND (order_request_id IS NULL OR order_request_id = ?)',
        [orderId, saleInvoiceId, orderId]
      );
      await pool.query(
        "UPDATE order_requests SET status = 'invoiced', sale_invoice_id = ?, invoiced_at = COALESCE(invoiced_at, NOW()), updated_at = NOW() WHERE id = ?",
        [saleInvoiceId, orderId]
      );
      await audit('order_request.convert', {
        bookerUserId: loaded.order.booker_user_id,
        actorUserId: req.user.id,
        detail: {
          order_id: orderId,
          reference: loaded.order.reference,
          sale_invoice_id: saleInvoiceId,
          posted_number: inv.posted_number || null,
        },
      });
      const reloaded = await loadOrder(pool, orderId);
      const linked = await loadSaleInvoiceLink(pool, saleInvoiceId);
      res.json(serialize(serializeOrder(reloaded.order, reloaded.items, linked)));
    } catch (e) { next(e); }
  }
);

router.post(
  '/desk/order-requests/:id/convert-to-invoice',
  authMiddleware,
  requirePerm('booker.orders.manage'),
  async (req, res, next) => {
    try {
      const orderId = parseOrderIdParam(req, res);
      if (orderId === null) return;
      const loaded = await loadOrder(pool, orderId);
      if (!loaded) return res.status(404).json({ message: 'Order request not found' });
      const order = loaded.order;
      // Already converted: return the same invoice, never a second one.
      if (order.sale_invoice_id) {
        const invoice = await loadSaleInvoiceLink(pool, order.sale_invoice_id);
        return res.status(200).json(serialize({
          ...serializeOrder(order, loaded.items, invoice),
          already_converted: true,
          sale_invoice: invoice,
        }));
      }
      if (!['accepted', 'packing'].includes(order.status)) {
        return res.status(422).json({ message: `Only an accepted or packing order can be converted to an invoice (current: ${order.status}).` });
      }
      const allocated = await allocateConvertItems(pool, loaded.items);
      if (allocated.shortfall) {
        return res.status(422).json({
          message: 'Not enough stock to convert this order. Confirm stock availability first.',
          errors: { stock: ['Not enough stock to convert this order.'] },
          shortfall: allocated.shortfall,
        });
      }
      // Re-resolve prices at conversion time: a customer override set since
      // submit wins (is_custom_price=1 keeps it in customer_whole_sale_prices).
      const priced = await validateAndPriceLines(pool, order.customer_id, loaded.items.map((it) => ({
        product_id: it.product_id,
        pack_quantity: Number(it.pack_quantity),
        unit_quantity: Number(it.unit_quantity),
        pack_price: Number(it.pack_price),
      })));
      if (Object.keys(priced.errors).length) {
        return res.status(422).json({ message: 'The given data was invalid.', errors: priced.errors });
      }
      const priceByProduct = new Map(priced.lines.map((l) => [Number(l.product_id), l]));
      for (const it of allocated.invoiceItems) {
        const p = priceByProduct.get(Number(it.product_id));
        if (p) {
          it.pack_price = p.pack_price;
          it.price = bookerR4(p.pack_price / Math.max(1, Number(it.pack_size)));
          it.is_custom_price = p.is_custom_price;
        }
      }
      const port = Number(process.env.PORT || 3001);
      const saleBody = {
        customer_id: order.customer_id,
        date: bookerTodayStr(),
        sale_type: 'wholesale',
        wholesale_type: 'pack',
        invoice_type: 'credit',
        total_receive: 0,
        payment_method: 'cash',
        remarks: `Order ${order.reference} (booker)`,
        idempotency_key: order.idempotency_key,
        items: allocated.invoiceItems,
      };
      let saleRes;
      try {
        saleRes = await fetch(`http://127.0.0.1:${port}/api/sale-invoices`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: req.headers.authorization || '',
            // Correction 1: convert is NOT internal-marker exempt. The
            // desk caller's terminal credential forwards to the inner
            // sale create, so in server mode conversion requires an
            // authorized terminal at the desk (server shell or counter)
            // exactly like ringing the sale there, and the invoice
            // stamps that terminal. Standalone: header absent, sale
            // proceeds unattributed as before.
            ...(req.headers['x-terminal-credential']
              ? { 'X-Terminal-Credential': req.headers['x-terminal-credential'] }
              : {}),
          },
          body: JSON.stringify(saleBody),
          signal: AbortSignal.timeout(60000),
        });
      } catch (e) {
        return res.status(502).json({ message: `Could not reach the sale-invoice service: ${e.message}` });
      }
      const saleJson = await saleRes.json().catch(() => ({}));
      if (!saleRes.ok) {
        return res.status(saleRes.status).json(saleJson.message ? saleJson : { message: 'Sale invoice creation failed.', errors: saleJson.errors || {} });
      }
      const invoiceId = Number(saleJson.id);
      if (!invoiceId) {
        return res.status(502).json({ message: 'Sale invoice creation returned no invoice id.' });
      }
      // Link both ways (plan §7): invoice -> order_request_id, order ->
      // sale_invoice_id + invoiced. If a concurrent convert already marked
      // the order, the WHERE clause matches 0 rows and we return the
      // already-linked invoice instead of double-marking.
      await pool.query(
        'UPDATE sale_invoices SET order_request_id = ? WHERE id = ? AND (order_request_id IS NULL OR order_request_id = ?)',
        [orderId, invoiceId, orderId]
      );
      const [upd] = await pool.query(
        "UPDATE order_requests SET sale_invoice_id = ?, status = 'invoiced', invoiced_at = NOW(), updated_at = NOW() WHERE id = ? AND status IN ('accepted', 'packing')",
        [invoiceId, orderId]
      );
      const finalLoaded = await loadOrder(pool, orderId);
      const invoice = await loadSaleInvoiceLink(pool, finalLoaded.order.sale_invoice_id || invoiceId);
      if (upd.affectedRows === 0 && Number(finalLoaded.order.sale_invoice_id) !== invoiceId) {
        // A concurrent convert won: the order points at the other invoice.
        return res.status(200).json(serialize({
          ...serializeOrder(finalLoaded.order, finalLoaded.items, invoice),
          already_converted: true,
          sale_invoice: invoice,
        }));
      }
      await audit('order_request.convert', {
        bookerUserId: finalLoaded.order.booker_user_id,
        actorUserId: req.user.id,
        detail: { order_id: orderId, reference: finalLoaded.order.reference, sale_invoice_id: invoiceId, posted_number: saleJson.posted_number || null },
      });
      res.status(201).json(serialize({
        ...serializeOrder(finalLoaded.order, finalLoaded.items, invoice),
        already_converted: false,
        sale_invoice: invoice,
      }));
    } catch (e) { next(e); }
  }
);

// GET /api/booker/desk/shops — new-shop approval queue (pending first).
router.get(
  '/desk/shops',
  authMiddleware,
  requirePerm('booker.orders.view', 'booker.orders.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const { perPage, page, offset } = pageParams(req, 25, 100);
      const status = String(req.query.status || '').trim();
      const where = ['1 = 1'];
      const params = [];
      if (status !== '') { where.push('sar.status = ?'); params.push(status); }
      const [[cnt]] = await pool.query(
        `SELECT COUNT(*) AS n FROM shop_approval_requests sar WHERE ${where.join(' AND ')}`, params
      );
      const [rows] = await pool.query(
        `SELECT sar.*, c.name AS shop_name, c.phone AS shop_phone, c.address AS shop_address,
                c.latitude, c.longitude, u.name AS booker_name, u.email AS booker_email,
                d.name AS decided_by_name
         FROM shop_approval_requests sar
         JOIN customers c ON c.id = sar.customer_id
         JOIN users u ON u.id = sar.requested_by_booker_id
         LEFT JOIN users d ON d.id = sar.decided_by_user_id
         WHERE ${where.join(' AND ')}
         ORDER BY CASE sar.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, sar.id DESC
         LIMIT ? OFFSET ?`,
        [...params, perPage, offset]
      );
      res.json(paginate(req, Number(cnt.n), rows, perPage, page));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/desk/shops/:id/approve — approve a new shop: the customer
// is activated on the route (booker_shop_assignments row for the requesting
// booker; D7 one shop, one booker — the UNIQUE key is the backstop).
router.post(
  '/desk/shops/:id/approve',
  authMiddleware,
  requirePerm('booker.manage'),
  async (req, res, next) => {
    try {
      const approvalId = parseOrderIdParam(req, res, 'Shop approval request not found');
      if (approvalId === null) return;
      const [rows] = await pool.query('SELECT * FROM shop_approval_requests WHERE id = ? LIMIT 1', [approvalId]);
      if (!rows.length) return res.status(404).json({ message: 'Shop approval request not found' });
      const approval = rows[0];
      if (approval.status !== 'pending') {
        return res.status(422).json({ message: `This request is already ${approval.status}.` });
      }
      const [assigned] = await pool.query(
        'SELECT * FROM booker_shop_assignments WHERE customer_id = ? LIMIT 1', [approval.customer_id]
      );
      if (assigned.length) {
        return res.status(422).json({ message: 'That shop is already assigned to a booker.' });
      }
      // D7 via areas: the shop may sit in an area assigned to another booker.
      const areaOwner = await routeOwnerOfShop(approval.customer_id);
      if (areaOwner) {
        return res.status(422).json({ message: `That shop is already on ${areaOwner.booker_name || 'another booker'}'s route via an area.` });
      }
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query(
          'INSERT INTO booker_shop_assignments (booker_user_id, customer_id, assigned_by_user_id) VALUES (?, ?, ?)',
          [approval.requested_by_booker_id, approval.customer_id, req.user.id]
        );
        await conn.query(
          "UPDATE shop_approval_requests SET status = 'approved', decided_by_user_id = ?, decided_at = NOW(), updated_at = NOW() WHERE id = ?",
          [req.user.id, approvalId]
        );
        await conn.commit();
      } catch (e) {
        await conn.rollback().catch(() => {});
        if (e.code === 'ER_DUP_ENTRY') {
          return res.status(422).json({ message: 'That shop is already assigned to a booker.' });
        }
        throw e;
      } finally {
        conn.release();
      }
      const [cust] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [approval.customer_id]);
      await audit('shop_request.approve', {
        bookerUserId: approval.requested_by_booker_id,
        actorUserId: req.user.id,
        detail: { approval_id: approvalId, customer_id: approval.customer_id, name: cust[0]?.name || null },
      });
      res.json(serialize({
        approval: { id: approvalId, status: 'approved', customer_id: approval.customer_id },
        shop: shopRow(cust[0], 'active', new Date().toISOString(), null),
        assigned: true,
      }));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/desk/shops/:id/reject — reject a new-shop request. A
// reason is required.
router.post(
  '/desk/shops/:id/reject',
  authMiddleware,
  requirePerm('booker.manage'),
  async (req, res, next) => {
    try {
      const approvalId = parseOrderIdParam(req, res, 'Shop approval request not found');
      if (approvalId === null) return;
      const reason = String((req.body || {}).rejected_reason || '').trim();
      if (!reason) {
        return res.status(422).json({
          message: 'A rejection reason is required.',
          errors: { rejected_reason: ['A rejection reason is required.'] },
        });
      }
      const [rows] = await pool.query('SELECT * FROM shop_approval_requests WHERE id = ? LIMIT 1', [approvalId]);
      if (!rows.length) return res.status(404).json({ message: 'Shop approval request not found' });
      const approval = rows[0];
      if (approval.status !== 'pending') {
        return res.status(422).json({ message: `This request is already ${approval.status}.` });
      }
      await pool.query(
        "UPDATE shop_approval_requests SET status = 'rejected', rejected_reason = ?, decided_by_user_id = ?, decided_at = NOW(), updated_at = NOW() WHERE id = ?",
        [reason, req.user.id, approvalId]
      );
      await audit('shop_request.reject', {
        bookerUserId: approval.requested_by_booker_id,
        actorUserId: req.user.id,
        detail: { approval_id: approvalId, customer_id: approval.customer_id, reason },
      });
      res.json(serialize({ approval: { id: approvalId, status: 'rejected', customer_id: approval.customer_id, rejected_reason: reason } }));
    } catch (e) { next(e); }
  }
);

// ---- Desk: routes & areas -------------------------------------------------
// Logical areas group shops; one area has one booker in v1 (booking days live
// on the area+booker assignment); delivery days + delivery assignee live on
// the area itself — there is no delivery-person role yet, so delivery_user_id
// may hold any user id. A booker's route = directly assigned shops OR shops in
// areas assigned to them (see routeShopIds/isShopOnRoute).

async function loadArea(areaId, res) {
  const [rows] = await pool.query('SELECT * FROM booker_areas WHERE id = ? LIMIT 1', [areaId]);
  if (!rows.length) {
    res.status(404).json({ message: 'Area not found' });
    return null;
  }
  return rows[0];
}

async function loadBookerRoleUser(userId) {
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.email FROM users u
     JOIN model_has_roles mhr ON mhr.role_id = (SELECT id FROM roles WHERE name = 'Booker' AND guard_name = 'sanctum')
       AND mhr.model_type IN ('App\\\\Models\\\\User', 'AppModelsUser') AND mhr.model_id = u.id
     WHERE u.id = ? LIMIT 1`,
    [userId]
  );
  return rows.length ? rows[0] : null;
}

async function serializeArea(area) {
  const [shops] = await pool.query(
    `SELECT c.id, c.name, c.phone, c.address FROM booker_area_shops s
     JOIN customers c ON c.id = s.customer_id WHERE s.area_id = ? ORDER BY c.name ASC`,
    [area.id]
  );
  const [assign] = await pool.query(
    `SELECT aa.*, u.name AS booker_name, u.email AS booker_email
     FROM booker_area_assignments aa LEFT JOIN users u ON u.id = aa.booker_user_id
     WHERE aa.area_id = ? LIMIT 1`,
    [area.id]
  );
  const [deliveryUsers] = area.delivery_user_id
    ? await pool.query('SELECT id, name, email FROM users WHERE id = ? LIMIT 1', [area.delivery_user_id])
    : [[]];
  return serialize({
    id: area.id,
    name: area.name,
    description: area.description,
    booking_days: assign.length ? parseDaysJson(assign[0].booking_days) : [],
    delivery_days: parseDaysJson(area.delivery_days),
    delivery_user: deliveryUsers[0] ? { id: deliveryUsers[0].id, name: deliveryUsers[0].name, email: deliveryUsers[0].email } : null,
    booker: assign.length ? { id: assign[0].booker_user_id, name: assign[0].booker_name, email: assign[0].booker_email } : null,
    shops,
    shop_count: shops.length,
    created_at: area.created_at,
    updated_at: area.updated_at,
  });
}

// GET /api/booker/desk/routes/areas — all areas with their booker, days and counts.
router.get(
  '/desk/routes/areas',
  authMiddleware,
  requirePerm('booker.routes.view', 'booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const [areas] = await pool.query('SELECT * FROM booker_areas ORDER BY name ASC');
      const out = [];
      for (const a of areas) out.push(await serializeArea(a));
      res.json(serialize({ data: out, total: out.length }));
    } catch (e) { next(e); }
  }
);

// POST /api/booker/desk/routes/areas — create an area.
router.post(
  '/desk/routes/areas',
  authMiddleware,
  requirePerm('booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const name = String((req.body || {}).name || '').trim();
      const description = String((req.body || {}).description || '').trim() || null;
      if (!name) {
        return res.status(422).json({ message: 'Area name is required.', errors: { name: ['Area name is required.'] } });
      }
      if (name.length > 100) {
        return res.status(422).json({ message: 'Area name is too long (max 100).', errors: { name: ['Area name is too long (max 100).'] } });
      }
      let ins;
      try {
        [ins] = await pool.query(
          'INSERT INTO booker_areas (name, description, created_by_user_id) VALUES (?, ?, ?)',
          [name, description, req.user.id]
        );
      } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') {
          return res.status(422).json({ message: 'An area with this name already exists.', errors: { name: ['An area with this name already exists.'] } });
        }
        throw e;
      }
      const area = await loadArea(ins.insertId, res);
      await audit('route.area.create', { actorUserId: req.user.id, detail: { area_id: area.id, name } });
      res.status(201).json(await serializeArea(area));
    } catch (e) { next(e); }
  }
);

// GET /api/booker/desk/routes/areas/:id — one area with shops + booker + days.
router.get(
  '/desk/routes/areas/:id',
  authMiddleware,
  requirePerm('booker.routes.view', 'booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const areaId = parseOrderIdParam(req, res, 'Area not found');
      if (areaId === null) return;
      const area = await loadArea(areaId, res);
      if (!area) return;
      res.json(await serializeArea(area));
    } catch (e) { next(e); }
  }
);

// PUT /api/booker/desk/routes/areas/:id — rename / change description.
router.put(
  '/desk/routes/areas/:id',
  authMiddleware,
  requirePerm('booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const areaId = parseOrderIdParam(req, res, 'Area not found');
      if (areaId === null) return;
      const area = await loadArea(areaId, res);
      if (!area) return;
      const name = String((req.body || {}).name ?? area.name).trim();
      const description = (req.body || {}).description === undefined
        ? area.description
        : (String((req.body || {}).description || '').trim() || null);
      if (!name) {
        return res.status(422).json({ message: 'Area name is required.', errors: { name: ['Area name is required.'] } });
      }
      try {
        await pool.query('UPDATE booker_areas SET name = ?, description = ?, updated_at = NOW() WHERE id = ?', [name, description, areaId]);
      } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') {
          return res.status(422).json({ message: 'An area with this name already exists.', errors: { name: ['An area with this name already exists.'] } });
        }
        throw e;
      }
      await audit('route.area.update', { actorUserId: req.user.id, detail: { area_id: areaId, name } });
      res.json(await serializeArea(await loadArea(areaId, res)));
    } catch (e) { next(e); }
  }
);

// DELETE /api/booker/desk/routes/areas/:id — delete an area. Its shops are
// unassigned (never deleted) and its booker assignment is dropped.
router.delete(
  '/desk/routes/areas/:id',
  authMiddleware,
  requirePerm('booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const areaId = parseOrderIdParam(req, res, 'Area not found');
      if (areaId === null) return;
      const area = await loadArea(areaId, res);
      if (!area) return;
      const conn = await pool.getConnection();
      let unassigned = 0;
      try {
        await conn.beginTransaction();
        const [shops] = await conn.query('SELECT COUNT(*) AS n FROM booker_area_shops WHERE area_id = ?', [areaId]);
        unassigned = Number(shops[0]?.n || 0);
        await conn.query('DELETE FROM booker_area_shops WHERE area_id = ?', [areaId]);
        await conn.query('DELETE FROM booker_area_assignments WHERE area_id = ?', [areaId]);
        await conn.query('DELETE FROM booker_areas WHERE id = ?', [areaId]);
        await conn.commit();
      } catch (e) {
        await conn.rollback();
        throw e;
      } finally {
        conn.release();
      }
      await audit('route.area.delete', { actorUserId: req.user.id, detail: { area_id: areaId, name: area.name, unassigned_shops: unassigned } });
      res.json({ deleted: true, area_id: areaId, unassigned_shops: unassigned });
    } catch (e) { next(e); }
  }
);

// PUT /api/booker/desk/routes/areas/:id/shops — set the area's shops (replace).
// Shops owned by another booker (directly or via another area) are skipped
// and reported as conflicts; the rest are assigned. Shops left out of the
// list are unassigned from this area.
router.put(
  '/desk/routes/areas/:id/shops',
  authMiddleware,
  requirePerm('booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const areaId = parseOrderIdParam(req, res, 'Area not found');
      if (areaId === null) return;
      const area = await loadArea(areaId, res);
      if (!area) return;
      const raw = (req.body || {}).customer_ids;
      if (!Array.isArray(raw)) {
        return res.status(422).json({ message: 'customer_ids must be an array of shop ids.', errors: { customer_ids: ['customer_ids must be an array of shop ids.'] } });
      }
      const wanted = [...new Set(raw.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0))];
      const [assignRows] = await pool.query('SELECT booker_user_id FROM booker_area_assignments WHERE area_id = ? LIMIT 1', [areaId]);
      const areaBookerId = assignRows.length ? Number(assignRows[0].booker_user_id) : null;
      const assigned = [];
      const conflicts = [];
      for (const customerId of wanted) {
        const [cust] = await pool.query('SELECT id, name FROM customers WHERE id = ? LIMIT 1', [customerId]);
        if (!cust.length) {
          conflicts.push({ customer_id: customerId, name: null, reason: 'Shop not found.' });
          continue;
        }
        const owner = await routeOwnerOfShop(customerId);
        if (owner && areaBookerId !== null && Number(owner.booker_user_id) !== areaBookerId) {
          conflicts.push({ customer_id: customerId, name: cust[0].name, reason: `Already on ${owner.booker_name || 'another booker'}'s route.` });
          continue;
        }
        if (owner && areaBookerId === null && owner.via === 'direct') {
          // No booker on this area yet — a directly assigned shop may join;
          // it stays on its booker's route and joins the area as well.
        }
        const otherArea = await areaOfShop(customerId);
        if (otherArea && Number(otherArea.area_id) !== Number(areaId)) {
          conflicts.push({ customer_id: customerId, name: cust[0].name, reason: `Already in area ${otherArea.area_name}.` });
          continue;
        }
        assigned.push(customerId);
      }
      const conn = await pool.getConnection();
      let removed = [];
      try {
        await conn.beginTransaction();
        const [current] = await conn.query('SELECT customer_id FROM booker_area_shops WHERE area_id = ?', [areaId]);
        removed = current.map((r) => Number(r.customer_id)).filter((id) => !assigned.includes(id));
        await conn.query('DELETE FROM booker_area_shops WHERE area_id = ?', [areaId]);
        for (const customerId of assigned) {
          await conn.query(
            'INSERT INTO booker_area_shops (area_id, customer_id, assigned_by_user_id) VALUES (?, ?, ?)',
            [areaId, customerId, req.user.id]
          );
        }
        await conn.commit();
      } catch (e) {
        await conn.rollback();
        throw e;
      } finally {
        conn.release();
      }
      await audit('route.area.shops.set', {
        actorUserId: req.user.id,
        detail: { area_id: areaId, assigned, removed, conflicts: conflicts.map((c) => c.customer_id) },
      });
      res.json(serialize({ area_id: areaId, assigned, removed, conflicts }));
    } catch (e) { next(e); }
  }
);

// DELETE /api/booker/desk/routes/areas/:id/shops/:customerId — unassign one shop.
router.delete(
  '/desk/routes/areas/:id/shops/:customerId',
  authMiddleware,
  requirePerm('booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const areaId = parseOrderIdParam(req, res, 'Area not found');
      if (areaId === null) return;
      const area = await loadArea(areaId, res);
      if (!area) return;
      const customerId = Number(req.params.customerId);
      if (!Number.isInteger(customerId) || customerId <= 0) {
        return res.status(404).json({ message: 'Shop not found' });
      }
      const [del] = await pool.query('DELETE FROM booker_area_shops WHERE area_id = ? AND customer_id = ?', [areaId, customerId]);
      if (del.affectedRows === 0) {
        return res.status(404).json({ message: 'That shop is not in this area.' });
      }
      await audit('route.area.shop.unassign', { actorUserId: req.user.id, detail: { area_id: areaId, customer_id: customerId } });
      res.json({ unassigned: true, area_id: areaId, customer_id: customerId });
    } catch (e) { next(e); }
  }
);

// PUT /api/booker/desk/routes/areas/:id/booker — assign (or replace) the
// area's booker + booking days. One area, one booker in v1. Refused when the
// area holds shops owned by another booker — move those shops out first.
router.put(
  '/desk/routes/areas/:id/booker',
  authMiddleware,
  requirePerm('booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const areaId = parseOrderIdParam(req, res, 'Area not found');
      if (areaId === null) return;
      const area = await loadArea(areaId, res);
      if (!area) return;
      const bookerUserId = Number((req.body || {}).booker_user_id);
      if (!Number.isInteger(bookerUserId) || bookerUserId <= 0) {
        return res.status(422).json({ message: 'booker_user_id is required.', errors: { booker_user_id: ['booker_user_id is required.'] } });
      }
      const booker = await loadBookerRoleUser(bookerUserId);
      if (!booker) {
        return res.status(422).json({ message: 'That user is not a booker.', errors: { booker_user_id: ['That user is not a booker.'] } });
      }
      const days = parseWeekdays((req.body || {}).booking_days ?? []);
      if (days === null) {
        return res.status(422).json({ message: 'booking_days must be weekday names (mon..sun).', errors: { booking_days: ['booking_days must be weekday names (mon..sun).'] } });
      }
      const [shops] = await pool.query(
        `SELECT c.id, c.name FROM booker_area_shops s JOIN customers c ON c.id = s.customer_id WHERE s.area_id = ?`,
        [areaId]
      );
      const conflicts = [];
      for (const shop of shops) {
        const owner = await routeOwnerOfShop(Number(shop.id));
        if (owner && Number(owner.booker_user_id) !== bookerUserId && owner.via === 'direct') {
          conflicts.push({ customer_id: Number(shop.id), name: shop.name, booker_name: owner.booker_name });
        }
      }
      if (conflicts.length) {
        return res.status(422).json({
          message: 'These shops are already on another booker\'s route — move them out of this area first.',
          errors: { booker_user_id: ['These shops are already on another booker\'s route.'] },
          conflicts,
        });
      }
      await pool.query(
        `INSERT INTO booker_area_assignments (area_id, booker_user_id, booking_days, assigned_by_user_id)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE booker_user_id = VALUES(booker_user_id), booking_days = VALUES(booking_days), assigned_by_user_id = VALUES(assigned_by_user_id), updated_at = NOW()`,
        [areaId, bookerUserId, JSON.stringify(days), req.user.id]
      );
      await audit('route.area.booker.assign', {
        bookerUserId,
        actorUserId: req.user.id,
        detail: { area_id: areaId, booking_days: days },
      });
      res.json(await serializeArea(await loadArea(areaId, res)));
    } catch (e) { next(e); }
  }
);

// DELETE /api/booker/desk/routes/areas/:id/booker — remove the area's booker.
// Its shops leave that booker's route unless directly assigned to them.
router.delete(
  '/desk/routes/areas/:id/booker',
  authMiddleware,
  requirePerm('booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const areaId = parseOrderIdParam(req, res, 'Area not found');
      if (areaId === null) return;
      const area = await loadArea(areaId, res);
      if (!area) return;
      const [del] = await pool.query('DELETE FROM booker_area_assignments WHERE area_id = ?', [areaId]);
      if (del.affectedRows === 0) {
        return res.status(404).json({ message: 'This area has no booker assigned.' });
      }
      await audit('route.area.booker.unassign', { actorUserId: req.user.id, detail: { area_id: areaId } });
      res.json(await serializeArea(await loadArea(areaId, res)));
    } catch (e) { next(e); }
  }
);

// PUT /api/booker/desk/routes/areas/:id/delivery — set the area's delivery
// days + delivery assignee (any user id; null clears the assignee).
router.put(
  '/desk/routes/areas/:id/delivery',
  authMiddleware,
  requirePerm('booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const areaId = parseOrderIdParam(req, res, 'Area not found');
      if (areaId === null) return;
      const area = await loadArea(areaId, res);
      if (!area) return;
      const days = parseWeekdays((req.body || {}).delivery_days ?? []);
      if (days === null) {
        return res.status(422).json({ message: 'delivery_days must be weekday names (mon..sun).', errors: { delivery_days: ['delivery_days must be weekday names (mon..sun).'] } });
      }
      const rawAssignee = (req.body || {}).delivery_user_id;
      const deliveryUserId = rawAssignee === null || rawAssignee === undefined || rawAssignee === ''
        ? null
        : Number(rawAssignee);
      if (deliveryUserId !== null && (!Number.isInteger(deliveryUserId) || deliveryUserId <= 0)) {
        return res.status(422).json({ message: 'delivery_user_id must be a user id or null.', errors: { delivery_user_id: ['delivery_user_id must be a user id or null.'] } });
      }
      if (deliveryUserId !== null) {
        const [users] = await pool.query('SELECT id FROM users WHERE id = ? LIMIT 1', [deliveryUserId]);
        if (!users.length) {
          return res.status(422).json({ message: 'That delivery user does not exist.', errors: { delivery_user_id: ['That delivery user does not exist.'] } });
        }
      }
      await pool.query('UPDATE booker_areas SET delivery_days = ?, delivery_user_id = ?, updated_at = NOW() WHERE id = ?', [JSON.stringify(days), deliveryUserId, areaId]);
      await audit('route.area.delivery.update', {
        actorUserId: req.user.id,
        detail: { area_id: areaId, delivery_days: days, delivery_user_id: deliveryUserId },
      });
      res.json(await serializeArea(await loadArea(areaId, res)));
    } catch (e) { next(e); }
  }
);

const APPROVED_SHOP_SQL = `(
  EXISTS (SELECT 1 FROM booker_shop_assignments bsa WHERE bsa.customer_id = c.id)
  OR EXISTS (SELECT 1 FROM booker_area_shops bas2 WHERE bas2.customer_id = c.id)
  OR EXISTS (SELECT 1 FROM shop_approval_requests sar WHERE sar.customer_id = c.id AND sar.status = 'approved')
  OR c.location_source IS NOT NULL
)
AND NOT EXISTS (
  SELECT 1 FROM shop_approval_requests sar_p
  WHERE sar_p.customer_id = c.id AND sar_p.status IN ('pending', 'rejected')
    AND NOT EXISTS (SELECT 1 FROM booker_shop_assignments bsa2 WHERE bsa2.customer_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM booker_area_shops bas3 WHERE bas3.customer_id = c.id)
)`;

// GET /api/booker/desk/routes/shops — shop picker for area assignment:
// approved/route shops with their area + route owner, searchable by name/phone.
router.get(
  '/desk/routes/shops',
  authMiddleware,
  requirePerm('booker.routes.view', 'booker.routes.manage', 'booker.manage'),
  async (req, res, next) => {
    try {
      const { perPage, page, offset } = pageParams(req, 25, 100);
      const search = String(req.query.search || '').trim();
      const includeCustomers = req.query.include_customers === '1' || req.query.include_customers === 'true';
      const where = ['1 = 1'];
      const params = [];
      if (!includeCustomers) {
        where.push(APPROVED_SHOP_SQL);
      }
      if (search !== '') {
        where.push('(c.name LIKE ? OR c.phone LIKE ?)');
        params.push(`${search}%`, `${search}%`);
      }
      const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM customers c WHERE ${where.join(' AND ')}`, params);
      const [rows] = await pool.query(
        `SELECT c.id, c.name, c.phone, c.address FROM customers c
         WHERE ${where.join(' AND ')} ORDER BY c.name ASC LIMIT ? OFFSET ?`,
        [...params, perPage, offset]
      );
      const out = [];
      for (const c of rows) {
        const area = await areaOfShop(Number(c.id));
        const owner = await routeOwnerOfShop(Number(c.id));
        out.push(serialize({
          id: c.id, name: c.name, phone: c.phone, address: c.address,
          area_id: area ? area.area_id : null,
          area_name: area ? area.area_name : null,
          route_booker_id: owner ? owner.booker_user_id : null,
          route_booker_name: owner ? owner.booker_name : null,
          route_via: owner ? owner.via : null,
        }));
      }
      res.json(paginate(req, Number(cnt.n), out, perPage, page));
    } catch (e) { next(e); }
  }
);

// ---- Mobile GPS Tracking, Territories & Shop Visits (bookerAuth) ---------

function normalizeDeviceUtc(ts) {
  if (!ts) return formatUtcDatetime(new Date());
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  // Reject timestamps more than 5 minutes in the future or older than 30 days
  const diffMs = d.getTime() - Date.now();
  if (diffMs > 5 * 60 * 1000) return null;
  if (diffMs < -30 * 24 * 3600 * 1000) return null;
  return formatUtcDatetime(d);
}

// POST /api/booker/tracking/sessions/start
router.post('/tracking/sessions/start', bookerAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const bookerId = req.bookerUser.id;
    const now = formatUtcDatetime(new Date());

    // Return existing active session for this booker if one is already open
    const [active] = await pool.query(
      "SELECT * FROM booker_tracking_sessions WHERE booker_user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
      [bookerId]
    );
    if (active.length) {
      return res.json({ data: active[0], reused: true });
    }

    let startLat = null;
    let startLng = null;
    if (b.latitude !== undefined && b.longitude !== undefined && b.latitude !== null && b.longitude !== null) {
      const check = validateCoordinates(b.latitude, b.longitude);
      if (!check.valid) return res.status(422).json({ message: check.error });
      startLat = check.latitude;
      startLng = check.longitude;
    }

    const [ins] = await pool.query(
      `INSERT INTO booker_tracking_sessions
         (booker_user_id, device_id, pairing_id, status, started_at, last_heartbeat_at,
          last_location_at, last_latitude, last_longitude, start_latitude, start_longitude, notes)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bookerId,
        req.deviceId || null,
        req.pairing ? req.pairing.id : null,
        now,
        now,
        startLat !== null ? now : null,
        startLat,
        startLng,
        startLat,
        startLng,
        b.notes ? String(b.notes).slice(0, 500) : null,
      ]
    );
    const [created] = await pool.query('SELECT * FROM booker_tracking_sessions WHERE id = ? LIMIT 1', [ins.insertId]);
    await audit('tracking.session.start', { bookerUserId: bookerId, deviceId: req.deviceId, detail: { session_id: ins.insertId } });
    broadcastFieldForceEvent('booker.session.started', {
      booker_user_id: bookerId,
      booker_name: req.bookerUser.name,
      session: created[0],
    });
    res.status(201).json({ data: created[0] });
  } catch (e) { next(e); }
});

// POST /api/booker/tracking/sessions/heartbeat
router.post('/tracking/sessions/heartbeat', bookerAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const bookerId = req.bookerUser.id;
    const sessionId = Number(b.session_id);
    if (!sessionId) return res.status(422).json({ message: 'session_id is required.' });
    const [rows] = await pool.query(
      "SELECT * FROM booker_tracking_sessions WHERE id = ? AND booker_user_id = ? AND status = 'active' LIMIT 1",
      [sessionId, bookerId]
    );
    if (!rows.length) return res.status(404).json({ message: 'Active tracking session not found.' });
    const now = formatUtcDatetime(new Date());
    await pool.query(
      'UPDATE booker_tracking_sessions SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?',
      [now, now, sessionId]
    );
    res.json({ ok: true, session_id: sessionId, server_time: new Date().toISOString() });
  } catch (e) { next(e); }
});

// POST /api/booker/tracking/sessions/stop
router.post('/tracking/sessions/stop', bookerAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const bookerId = req.bookerUser.id;
    const sessionId = Number(b.session_id);
    const [rows] = sessionId
      ? await pool.query("SELECT * FROM booker_tracking_sessions WHERE id = ? AND booker_user_id = ? AND status = 'active' LIMIT 1", [sessionId, bookerId])
      : await pool.query("SELECT * FROM booker_tracking_sessions WHERE booker_user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1", [bookerId]);
    if (!rows.length) return res.status(404).json({ message: 'Active tracking session not found.' });
    const session = rows[0];
    const now = formatUtcDatetime(new Date());
    let endLat = null;
    let endLng = null;
    if (b.latitude !== undefined && b.longitude !== undefined && b.latitude !== null && b.longitude !== null) {
      const check = validateCoordinates(b.latitude, b.longitude);
      if (check.valid) {
        endLat = check.latitude;
        endLng = check.longitude;
      }
    }
    await pool.query(
      `UPDATE booker_tracking_sessions
       SET status = 'ended', ended_at = ?, end_latitude = ?, end_longitude = ?, updated_at = ?
       WHERE id = ?`,
      [now, endLat, endLng, now, session.id]
    );
    await audit('tracking.session.stop', { bookerUserId: bookerId, deviceId: req.deviceId, detail: { session_id: session.id } });
    broadcastFieldForceEvent('booker.session.ended', {
      booker_user_id: bookerId,
      session_id: session.id,
      ended_at: now,
    });
    res.json({ ok: true, session_id: session.id, ended_at: now });
  } catch (e) { next(e); }
});

async function ingestLocationPoints(bookerUser, session, pointsList) {
  const receivedAt = formatUtcDatetime(new Date());
  let accepted = 0;
  let duplicates = 0;
  const rejected = [];
  let newestPoint = null;

  for (let i = 0; i < pointsList.length; i++) {
    const p = pointsList[i] || {};
    const clientEventId = String(p.client_event_id || '').trim();
    if (!clientEventId || clientEventId.length > 100) {
      rejected.push({ index: i, reason: 'Invalid or missing client_event_id' });
      continue;
    }
    const coord = validateCoordinates(p.latitude, p.longitude);
    if (!coord.valid) {
      rejected.push({ index: i, client_event_id: clientEventId, reason: coord.error });
      continue;
    }
    const accuracy = p.accuracy !== undefined && p.accuracy !== null ? Number(p.accuracy) : null;
    if (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 50000)) {
      rejected.push({ index: i, client_event_id: clientEventId, reason: 'Invalid accuracy' });
      continue;
    }
    const capturedAt = normalizeDeviceUtc(p.captured_at);
    if (!capturedAt) {
      rejected.push({ index: i, client_event_id: clientEventId, reason: 'Invalid or out-of-range captured_at timestamp' });
      continue;
    }
    const speed = p.speed !== undefined && p.speed !== null && Number.isFinite(Number(p.speed)) ? Number(p.speed) : null;
    const heading = p.heading !== undefined && p.heading !== null && Number.isFinite(Number(p.heading)) ? Number(p.heading) : null;
    const seq = p.sequence_no !== undefined && p.sequence_no !== null && Number.isInteger(Number(p.sequence_no)) ? Number(p.sequence_no) : null;

    try {
      await pool.query(
        `INSERT INTO booker_location_points
           (session_id, booker_user_id, client_event_id, latitude, longitude, accuracy, speed, heading, sequence_no, captured_at, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [session.id, bookerUser.id, clientEventId, coord.latitude, coord.longitude, accuracy, speed, heading, seq, capturedAt, receivedAt]
      );
      accepted++;
      if (!newestPoint || capturedAt >= newestPoint.captured_at) {
        newestPoint = {
          latitude: coord.latitude,
          longitude: coord.longitude,
          accuracy,
          speed,
          heading,
          captured_at: capturedAt,
          received_at: receivedAt,
        };
      }
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY' || /UNIQUE constraint failed/i.test(e.message)) {
        duplicates++;
      } else {
        rejected.push({ index: i, client_event_id: clientEventId, reason: e.message });
      }
    }
  }

  if (newestPoint) {
    const shouldUpdateLatest = !session.last_location_at || newestPoint.captured_at >= session.last_location_at;
    if (shouldUpdateLatest) {
      await pool.query(
        `UPDATE booker_tracking_sessions
         SET last_location_at = ?, last_heartbeat_at = ?, last_latitude = ?, last_longitude = ?,
             last_accuracy = ?, last_speed = ?, last_heading = ?, points_count = points_count + ?, updated_at = ?
         WHERE id = ?`,
        [
          newestPoint.captured_at,
          receivedAt,
          newestPoint.latitude,
          newestPoint.longitude,
          newestPoint.accuracy,
          newestPoint.speed,
          newestPoint.heading,
          accepted,
          receivedAt,
          session.id,
        ]
      );
      broadcastFieldForceEvent('booker.location.updated', {
        booker_user_id: bookerUser.id,
        booker_name: bookerUser.name,
        session_id: session.id,
        latitude: newestPoint.latitude,
        longitude: newestPoint.longitude,
        accuracy: newestPoint.accuracy,
        speed: newestPoint.speed,
        heading: newestPoint.heading,
        captured_at: newestPoint.captured_at,
        received_at: newestPoint.received_at,
        tracking_status: 'live',
      });
    } else if (accepted > 0) {
      await pool.query(
        'UPDATE booker_tracking_sessions SET points_count = points_count + ?, updated_at = ? WHERE id = ?',
        [accepted, receivedAt, session.id]
      );
    }
  }

  return { accepted, duplicates, rejected, server_time: new Date().toISOString() };
}

// POST /api/booker/tracking/points (single GPS point)
router.post('/tracking/points', bookerAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const sessionId = Number(b.session_id);
    if (!sessionId) return res.status(422).json({ message: 'session_id is required.' });
    const [rows] = await pool.query(
      "SELECT * FROM booker_tracking_sessions WHERE id = ? AND booker_user_id = ? AND status = 'active' LIMIT 1",
      [sessionId, req.bookerUser.id]
    );
    if (!rows.length) return res.status(403).json({ message: 'Active tracking session not found or not owned by this booker.' });
    const result = await ingestLocationPoints(req.bookerUser, rows[0], [b]);
    if (result.rejected.length && result.accepted === 0 && result.duplicates === 0) {
      return res.status(422).json({ message: result.rejected[0].reason, ...result });
    }
    res.json(result);
  } catch (e) { next(e); }
});

// POST /api/booker/tracking/points/batch (batch GPS points up to 500)
router.post('/tracking/points/batch', bookerAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const sessionId = Number(b.session_id);
    const points = Array.isArray(b.points) ? b.points : [];
    if (!sessionId) return res.status(422).json({ message: 'session_id is required.' });
    if (!points.length) return res.status(422).json({ message: 'points array is required.' });
    if (points.length > 500) return res.status(422).json({ message: 'Maximum 500 points per batch.' });

    const [rows] = await pool.query(
      "SELECT * FROM booker_tracking_sessions WHERE id = ? AND booker_user_id = ? AND status = 'active' LIMIT 1",
      [sessionId, req.bookerUser.id]
    );
    if (!rows.length) return res.status(403).json({ message: 'Active tracking session not found or not owned by this booker.' });
    const result = await ingestLocationPoints(req.bookerUser, rows[0], points);
    res.json(result);
  } catch (e) { next(e); }
});

// GET /api/booker/tracking/territories — active territories assigned to this booker
router.get('/tracking/territories', bookerAuth, async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      `SELECT ba.id, ba.name, ba.code, ba.color, ba.description, ba.boundary_geojson,
              baa.booking_days, baa.effective_from, baa.effective_to
       FROM booker_area_assignments baa
       JOIN booker_areas ba ON ba.id = baa.area_id
       WHERE baa.booker_user_id = ? AND COALESCE(baa.is_active, 1) = 1 AND COALESCE(ba.is_active, 1) = 1
       ORDER BY ba.name ASC`,
      [req.bookerUser.id]
    );
    res.json({
      data: rows.map((r) => ({
        id: r.id,
        name: r.name,
        code: r.code || null,
        color: r.color || '#0F766E',
        description: r.description || null,
        boundary_geojson: r.boundary_geojson ? JSON.parse(r.boundary_geojson) : null,
        booking_days: parseDaysJson(r.booking_days),
        effective_from: r.effective_from || null,
        effective_to: r.effective_to || null,
      })),
    });
  } catch (e) { next(e); }
});

// GET /api/booker/tracking/points — booker's own historical tracking points for a session
router.get('/tracking/points', bookerAuth, async (req, res, next) => {
  try {
    const sessionId = Number(req.query.session_id);
    if (!sessionId) return res.status(422).json({ message: 'session_id is required.' });
    const [sess] = await pool.query(
      'SELECT id FROM booker_tracking_sessions WHERE id = ? AND booker_user_id = ? LIMIT 1',
      [sessionId, req.bookerUser.id]
    );
    if (!sess.length) return res.status(404).json({ message: 'Session not found.' });
    const { perPage, page, offset } = pageParams(req, 200, 500);
    const [[cnt]] = await pool.query('SELECT COUNT(*) AS n FROM booker_location_points WHERE session_id = ?', [sessionId]);
    const [rows] = await pool.query(
      'SELECT id, latitude, longitude, accuracy, speed, heading, sequence_no, captured_at, received_at FROM booker_location_points WHERE session_id = ? ORDER BY captured_at ASC LIMIT ? OFFSET ?',
      [sessionId, perPage, offset]
    );
    res.json(paginate(req, Number(cnt.n), rows, perPage, page));
  } catch (e) { next(e); }
});

// POST /api/booker/visits/check-in — record shop arrival (idempotent)
router.post('/visits/check-in', bookerAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const bookerId = req.bookerUser.id;
    const customerId = Number(b.customer_id);
    if (!customerId) return res.status(422).json({ message: 'customer_id is required.' });
    if (!(await isShopOnRoute(bookerId, customerId))) {
      return res.status(403).json({ message: 'This shop is not assigned to your route.' });
    }

    const clientEventId = b.client_checkin_event_id ? String(b.client_checkin_event_id).trim() : null;
    if (clientEventId) {
      const [existingByEvent] = await pool.query(
        'SELECT * FROM booker_shop_visits WHERE client_checkin_event_id = ? LIMIT 1',
        [clientEventId]
      );
      if (existingByEvent.length) {
        return res.json({ data: existingByEvent[0], duplicate: true });
      }
    }

    // Prevent duplicate open check-in at same shop
    const [openVisit] = await pool.query(
      "SELECT * FROM booker_shop_visits WHERE booker_user_id = ? AND customer_id = ? AND status = 'checked_in' ORDER BY id DESC LIMIT 1",
      [bookerId, customerId]
    );
    if (openVisit.length) {
      return res.status(409).json({ message: 'You already have an active check-in at this shop.', data: openVisit[0] });
    }

    let lat = null;
    let lng = null;
    if (b.latitude !== undefined && b.longitude !== undefined && b.latitude !== null && b.longitude !== null) {
      const coord = validateCoordinates(b.latitude, b.longitude);
      if (!coord.valid) return res.status(422).json({ message: coord.error });
      lat = coord.latitude;
      lng = coord.longitude;
    }

    const [shopRows] = await pool.query('SELECT id, latitude, longitude FROM customers WHERE id = ? LIMIT 1', [customerId]);
    const shop = shopRows[0];
    const settings = await getFieldForceSettings();
    let distanceM = null;
    let geofenceMatched = 0;
    if (lat !== null && shop && shop.latitude !== null && shop.longitude !== null) {
      distanceM = Math.round(haversineMeters(lat, lng, Number(shop.latitude), Number(shop.longitude)) * 100) / 100;
      geofenceMatched = distanceM <= settings.geofence_distance_m ? 1 : 0;
    }

    const area = await areaOfShop(customerId);
    const arrivedAt = normalizeDeviceUtc(b.arrived_at) || formatUtcDatetime(new Date());
    const accuracy = b.accuracy !== undefined && b.accuracy !== null ? Number(b.accuracy) : null;

    const [ins] = await pool.query(
      `INSERT INTO booker_shop_visits
         (booker_user_id, customer_id, area_id, session_id, status, arrived_at,
          arrival_latitude, arrival_longitude, accuracy, distance_from_shop_m, geofence_matched, notes, client_checkin_event_id)
       VALUES (?, ?, ?, ?, 'checked_in', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bookerId,
        customerId,
        area ? area.area_id : null,
        b.session_id ? Number(b.session_id) : null,
        arrivedAt,
        lat,
        lng,
        accuracy,
        distanceM,
        geofenceMatched,
        b.notes ? String(b.notes).slice(0, 500) : null,
        clientEventId,
      ]
    );
    const [created] = await pool.query('SELECT * FROM booker_shop_visits WHERE id = ? LIMIT 1', [ins.insertId]);
    broadcastFieldForceEvent('booker.visit.updated', { booker_user_id: bookerId, visit: created[0] });
    res.status(201).json({ data: created[0] });
  } catch (e) { next(e); }
});

// POST /api/booker/visits/check-out — record shop departure (optionally linked to order_request_id)
router.post('/visits/check-out', bookerAuth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const bookerId = req.bookerUser.id;
    const visitId = Number(b.visit_id);
    const customerId = Number(b.customer_id);

    let rows;
    if (visitId) {
      [rows] = await pool.query('SELECT * FROM booker_shop_visits WHERE id = ? AND booker_user_id = ? LIMIT 1', [visitId, bookerId]);
    } else if (customerId) {
      [rows] = await pool.query(
        "SELECT * FROM booker_shop_visits WHERE booker_user_id = ? AND customer_id = ? AND status = 'checked_in' ORDER BY id DESC LIMIT 1",
        [bookerId, customerId]
      );
    } else {
      return res.status(422).json({ message: 'visit_id or customer_id is required.' });
    }
    if (!rows.length) return res.status(404).json({ message: 'Visit not found.' });
    const visit = rows[0];
    if (visit.status === 'checked_out') {
      return res.json({ data: visit, duplicate: true });
    }

    let lat = null;
    let lng = null;
    if (b.latitude !== undefined && b.longitude !== undefined && b.latitude !== null && b.longitude !== null) {
      const coord = validateCoordinates(b.latitude, b.longitude);
      if (coord.valid) {
        lat = coord.latitude;
        lng = coord.longitude;
      }
    }
    const departedAt = normalizeDeviceUtc(b.departed_at) || formatUtcDatetime(new Date());
    const orderRequestId = b.order_request_id ? Number(b.order_request_id) : visit.order_request_id;
    const notes = b.notes !== undefined ? String(b.notes).slice(0, 500) : visit.notes;

    await pool.query(
      `UPDATE booker_shop_visits
       SET status = 'checked_out', departed_at = ?, departure_latitude = ?, departure_longitude = ?,
           order_request_id = ?, notes = ?, client_checkout_event_id = ?, updated_at = ?
       WHERE id = ?`,
      [
        departedAt,
        lat,
        lng,
        orderRequestId,
        notes,
        b.client_checkout_event_id ? String(b.client_checkout_event_id).trim() : null,
        formatUtcDatetime(new Date()),
        visit.id,
      ]
    );
    const [updated] = await pool.query('SELECT * FROM booker_shop_visits WHERE id = ? LIMIT 1', [visit.id]);
    broadcastFieldForceEvent('booker.visit.updated', { booker_user_id: bookerId, visit: updated[0] });
    res.json({ data: updated[0] });
  } catch (e) { next(e); }
});

// GET /api/booker/visits — booker's own visit history
router.get('/visits', bookerAuth, async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const [[cnt]] = await pool.query('SELECT COUNT(*) AS n FROM booker_shop_visits WHERE booker_user_id = ?', [req.bookerUser.id]);
    const [rows] = await pool.query(
      `SELECT v.*, c.name AS shop_name, ba.name AS area_name
       FROM booker_shop_visits v
       JOIN customers c ON c.id = v.customer_id
       LEFT JOIN booker_areas ba ON ba.id = v.area_id
       WHERE v.booker_user_id = ?
       ORDER BY v.arrived_at DESC
       LIMIT ? OFFSET ?`,
      [req.bookerUser.id, perPage, offset]
    );
    res.json(paginate(req, Number(cnt.n), rows, perPage, page));
  } catch (e) { next(e); }
});

module.exports = router;

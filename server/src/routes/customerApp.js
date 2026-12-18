// City Pharmacy customer app desk API (/api/customer-app/*).
// Phase 1 Slice A: settings (GET/PUT), gated by customer_app.settings.
// Phase 1 Slice B: catalogue publish + publish status, same gate.
// Order import and desk order routes live in customerAppOrders.js.
// Phase 1 Slice E: blocklist list/add/remove, same settings gate.
// Ordering defaults OFF in the settings row; publishing a catalogue
// while ordering is OFF is allowed (the published profile carries
// ordering_enabled=false).
const express = require('express');
const { authMiddleware, requirePerm } = require('../auth');
const { validationError } = require('../helpers');
const { pool } = require('../db');
const customerAppSettings = require('../services/customerAppSettings');
const fs = require('fs');
const path = require('path');
const customerAppPublisher = require('../services/customerAppPublisher');
const {
  getRelayAdapter, resolveRelayMode, isFirebaseConfigured,
  COLLECTIONS, MANIFEST_DOC_ID,
} = require('../services/customerAppRelay');
const bookerFirebase = require('../services/bookerFirebase');
const customerAppWatcher = require('../services/customerAppWatcher');
const customerAppOtp = require('../services/customerAppOtp');
const { normalizePhone } = require('../services/customerAppOrders');
const { recordHistory } = require('../services/documentHistory');

const router = express.Router();
router.use(authMiddleware);

router.get('/customer-app/settings', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      return res.json(await customerAppSettings.getSettings());
    } catch (e) { return next(e); }
  });

router.put('/customer-app/settings', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const settings = await customerAppSettings.updateSettings(req.body || {}, {
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
      });
      // Ordering ON is a watcher trigger: if the relay watcher is
      // down (config arrived after boot, earlier start failed), this
      // save must bring it up so pending orders import — never leave
      // "ordering on, watcher down" stranded (2026-12-18).
      let watcherRunning = customerAppWatcher.isWatcherStarted();
      if (settings.ordering_enabled) {
        watcherRunning = await customerAppWatcher
          .ensureCustomerAppWatcher({}, 'ordering-enabled')
          .catch(() => false);
      }
      return res.json({ ...settings, watcher_running: watcherRunning });
    } catch (e) {
      if (e.status === 422 && e.errors) return validationError(res, e.errors);
      return next(e);
    }
  });

// Manual publish (Slice B). The banned-field scan runs inside
// publishCatalogue and fails the publish before anything reaches the
// relay; the audit event is recorded there too.
router.post('/customer-app/publish', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const relay = getRelayAdapter();
      const { manifest } = await customerAppPublisher.publishCatalogue(
        pool, relay, {
          userId: req.user?.id ?? null,
          terminalId: req.terminal?.id ?? null,
        });
      const watcherRunning = await customerAppWatcher
        .ensureCustomerAppWatcher({}, 'catalogue-publish')
        .catch(() => false);
      return res.json({
        watcher_running: watcherRunning,
        version: manifest.version,
        published_at: manifest.published_at,
        product_count: manifest.product_count,
        chunk_count: manifest.chunk_count,
        relay: relay.kind,
      });
    } catch (e) {
      if (e.code === 'CUSTOMER_APP_BANNED_FIELD'
        || e.code === 'CUSTOMER_APP_RELAY_NOT_CONFIGURED') {
        return res.status(e.status || 422).json({ message: e.message });
      }
      return next(e);
    }
  });

router.get('/customer-app/publish-status', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      return res.json(await customerAppPublisher.getPublishStatus(pool));
    } catch (e) { return next(e); }
  });

// Connect info for the customer Android app + relay status for the
// Settings tab (Phase 2). Permission-gated like every customer-app
// setting. Contains ONLY public client identifiers: the Firebase web
// config is the same public config the Booker pairing QR embeds
// (apiKey etc. identify the project, they are not secrets); the
// service-account key, client_email and every other credential stay
// on the shop PC and are never returned here.
router.get('/customer-app/connect-info', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const settings = await customerAppSettings.getSettings();
      // Opening Settings is a self-heal trigger: config present but
      // watcher down starts it now instead of only reporting it.
      if (resolveRelayMode() === 'firebase'
        && !customerAppWatcher.isWatcherStarted()) {
        await customerAppWatcher
          .ensureCustomerAppWatcher({}, 'settings-connect-info')
          .catch(() => false);
      }
      const firebaseStatus = await bookerFirebase.getStatus().catch(() => null);
      let firestoreRules = null;
      try {
        firestoreRules = fs.readFileSync(
          path.join(__dirname, '..', '..', 'firestore.rules'), 'utf8');
      } catch { /* rules file missing: report null, UI says so */ }
      let storageRules = null;
      try {
        storageRules = fs.readFileSync(
          path.join(__dirname, '..', '..', 'storage.rules'), 'utf8');
      } catch { /* rules file missing: report null, UI says so */ }
      return res.json({
        relay_mode: resolveRelayMode(),
        firebase_configured: isFirebaseConfigured(),
        watcher_running: customerAppWatcher.isWatcherStarted(),
        watcher_state: resolveRelayMode() !== 'firebase'
          ? 'no_config'
          : (customerAppWatcher.isWatcherStarted() ? 'running' : 'down'),
        watcher_health: customerAppWatcher.getWatcherHealth(),
        otp_watcher_running: customerAppOtp.isCustomerOtpWatcherStarted(),
        ordering_enabled: settings.ordering_enabled,
        project_id: firebaseStatus?.project_id
          || firebaseStatus?.web_config?.projectId || null,
        web_config: firebaseStatus?.web_config || null,
        shop: {
          name: settings.effective?.name || null,
          phone: settings.effective?.phone || null,
          whatsapp_phone: settings.effective?.whatsapp_phone || null,
          address: settings.effective?.address || null,
        },
        collections: { ...COLLECTIONS },
        manifest_doc_id: MANIFEST_DOC_ID,
        auth: 'anonymous',
        last_published_at: settings.last_published_at,
        last_published_version: settings.last_published_version,
        last_published_count: settings.last_published_count,
        firestore_rules: firestoreRules,
        storage_rules: storageRules,
        // Prescription upload contract for the Android app: files go
        // to Firebase Storage under prescriptions/{uid}/, the order
        // doc carries metadata only (never a URL).
        prescription_upload: {
          storage_path_prefix: 'prescriptions/{uid}/',
          max_files: 5,
          max_bytes_per_file: 10 * 1024 * 1024,
          content_types: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
          metadata_fields: ['storage_path', 'file_name', 'content_type',
            'size_bytes', 'uploaded_at'],
        },
      });
    } catch (e) { return next(e); }
  });

// Manual watcher restart (Settings → Customer App connection).
// Stop + start + pending drain; returns the same status shape the
// Settings tab renders so the UI updates without a page reload.
router.post('/customer-app/watcher/restart',
  requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const running = await customerAppWatcher
        .restartCustomerAppWatcher()
        .catch(() => false);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_watcher', entityId: 0,
        action: 'restarted',
        reason: `Customer app order watcher manually restarted `
          + `(running: ${running}, relay: ${resolveRelayMode()})`,
        before: null, after: { running },
      }).catch(() => {});
      return res.json({
        watcher_running: running,
        watcher_state: resolveRelayMode() !== 'firebase'
          ? 'no_config' : (running ? 'running' : 'down'),
        relay_mode: resolveRelayMode(),
        firebase_configured: isFirebaseConfigured(),
        watcher_health: customerAppWatcher.getWatcherHealth(),
      });
    } catch (e) { return next(e); }
  });

// ---- blocklist (Slice E) ---------------------------------------------------
// Gate choice: customer_app.settings for view AND manage. The blocklist
// is an anti-abuse shop policy managed from the Settings tab (same home
// as per-phone caps), not a per-order desk action — refuse-cod on an
// order remains the desk path (customer_app.orders.manage) and writes
// the same table. Phones are stored normalized (+923XXXXXXXXX) via the
// import path's normalizePhone, so a block typed as 03xx… matches the
// +92 form import checks. Add/remove are audited (entity
// customer_app_blocklist); a duplicate add is a clear 409, never a
// silent no-op, so staff know the number was already blocked.
const serializeBlocklistRow = (r) => ({
  id: r.id,
  phone: r.phone,
  reason: r.reason ?? null,
  created_by: r.created_by ?? null,
  created_by_name: r.created_by_name ?? null,
  created_at: r.created_at ?? null,
});

router.get('/customer-app/blocklist', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        `SELECT b.id, b.phone, b.reason, b.created_by, b.created_at,
                u.name AS created_by_name
           FROM customer_app_blocklist b
           LEFT JOIN users u ON u.id = b.created_by
          ORDER BY b.id DESC`);
      return res.json({ data: rows.map(serializeBlocklistRow) });
    } catch (e) { return next(e); }
  });

router.post('/customer-app/blocklist', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const body = req.body || {};
      const phone = normalizePhone(body.phone);
      if (!phone) {
        return validationError(res, {
          phone: ['Enter a valid Pakistani mobile number (e.g. 0300 1234567).'],
        });
      }
      const reason = String(body.reason || '').trim().slice(0, 1000) || null;
      const [[existing]] = await pool.query(
        'SELECT id, phone, reason, created_by, created_at FROM customer_app_blocklist WHERE phone = ? LIMIT 1',
        [phone]);
      if (existing) {
        return res.status(409).json({
          message: `${phone} is already on the blocklist.`,
          data: serializeBlocklistRow(existing),
        });
      }
      const [ins] = await pool.query(
        'INSERT INTO customer_app_blocklist (phone, reason, created_by) VALUES (?, ?, ?)',
        [phone, reason, req.user?.id ?? null]);
      const [[row]] = await pool.query(
        `SELECT b.id, b.phone, b.reason, b.created_by, b.created_at,
                u.name AS created_by_name
           FROM customer_app_blocklist b
           LEFT JOIN users u ON u.id = b.created_by
          WHERE b.id = ? LIMIT 1`, [ins.insertId]);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_blocklist',
        entityId: row.id,
        action: 'created',
        reason: `Phone ${phone} added to customer app blocklist${reason ? `: ${reason}` : ''}`,
        before: null,
        after: serializeBlocklistRow(row),
      });
      return res.status(201).json({ data: serializeBlocklistRow(row) });
    } catch (e) { return next(e); }
  });

router.delete('/customer-app/blocklist/:id', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(404).json({ message: 'Blocklist entry not found.' });
      }
      const [[row]] = await pool.query(
        'SELECT id, phone, reason, created_by, created_at FROM customer_app_blocklist WHERE id = ? LIMIT 1',
        [id]);
      if (!row) {
        return res.status(404).json({ message: 'Blocklist entry not found.' });
      }
      await pool.query('DELETE FROM customer_app_blocklist WHERE id = ?', [id]);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_blocklist',
        entityId: row.id,
        action: 'deleted',
        reason: `Phone ${row.phone} removed from customer app blocklist`,
        before: serializeBlocklistRow(row),
        after: null,
      });
      return res.json({ data: serializeBlocklistRow(row), deleted: true });
    } catch (e) { return next(e); }
  });

module.exports = router;

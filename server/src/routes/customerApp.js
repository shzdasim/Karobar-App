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
const customerAppDeals = require('../services/customerAppDeals');
const customerAppCoupons = require('../services/customerAppCoupons');
const customerAppFeedback = require('../services/customerAppFeedback');
const { isNarcotic } = require('../services/customerAppPublisher');
const { recordHistory } = require('../services/documentHistory');
const { isWatcherServiceEnv } = require('./appUpdate');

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
      const { manifest, image_audit: imageAudit, publish } = await customerAppPublisher.publishCatalogue(
        pool, relay, {
          userId: req.user?.id ?? null,
          terminalId: req.terminal?.id ?? null,
          // Recovery valve: ignore remembered chunk hashes and
          // rewrite every chunk (e.g. relay project switched, remote
          // chunks wiped). Same permission gate as publish itself.
          force: req.body?.force === true,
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
        deal_count: (manifest.deals || []).length,
        image_audit: imageAudit || null,
        publish: publish || null,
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
          : (!customerAppWatcher.isWatcherStarted() ? 'down'
            : customerAppWatcher.getWatcherHealth().firebase_state === 'auth_failed'
              ? 'auth_failed'
              : customerAppWatcher.getWatcherHealth().firebase_state === 'degraded'
                ? 'degraded' : 'running'),
        watcher_health: customerAppWatcher.getWatcherHealth(),
        firebase_health: bookerFirebase.getFirebaseHealth(),
        otp_watcher_running: customerAppOtp.isCustomerOtpWatcherStarted(),
        otp_watcher_health: customerAppOtp.getCustomerOtpWatcherHealth(),
        // Shop PC 24/7 health: WhatsApp sidecar state (OTP + order
        // alerts depend on it) — safe subset only, no agent URL/key.
        whatsapp_status: await require('../services/whatsappAgent')
          .getStatus()
          .then((s) => ({
            running: Boolean(s.running), connected: Boolean(s.connected),
            linked: Boolean(s.linked), status: s.status || null,
          }))
          .catch(() => ({ running: false, connected: false, linked: false, status: 'unknown' })),
        keep_shop_pc_on_24_7: settings.keep_shop_pc_on_24_7,
        ordering_enabled: settings.ordering_enabled,
        // Headless watcher service: attached=true means THIS backend
        // is the always-on service process (KAROBAR_WATCHER_SERVICE),
        // so Karobar's window can close without pausing OTP/orders.
        // attached=false = fallback mode (window-spawned backend).
        watcher_service: {
          attached: isWatcherServiceEnv(),
        },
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
        // through the Firestore chunked relay (no Firebase Storage /
        // Blaze needed); the order doc carries metadata only (never
        // a URL). Legacy Storage uploads are still imported.
        prescription_upload: {
          relay: 'firestore',
          relay_collection: 'customer_prescription_uploads',
          storage_path_prefix: 'prescriptions/{uid}/',
          max_files: 5,
          max_bytes_per_file: 3 * 1024 * 1024,
          max_pdf_bytes: 3 * 1024 * 1024,
          image_max_dimension_px: 2048,
          chunk_raw_bytes: 600 * 1024,
          content_types: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
          metadata_fields: ['storage_path', 'file_name', 'content_type',
            'size_bytes', 'uploaded_at', 'relay', 'upload_id', 'sha256',
            'chunk_count'],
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
        firebase_health: bookerFirebase.getFirebaseHealth(),
        otp_watcher_running: customerAppOtp.isCustomerOtpWatcherStarted(),
        otp_watcher_health: customerAppOtp.getCustomerOtpWatcherHealth(),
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


// ---- deals (DVAGO Phase 2/3, Malik 2026-12-18) -----------------------------
// Desktop-built offers for the customer app, same customer_app.settings
// gate as the rest of this tab (deals are shop policy, built in
// Settings). The server re-evaluates deals at order import — publishing
// only advertises them. A deal whose free/bundle product is a narcotic
// is allowed but flagged requires_prescription: the free line still
// holds the order for a prescription, exactly like a paid narcotic.
async function serializeDealRows(rows) {
  const deals = rows.map((r) => customerAppDeals.dealFromRow(r));
  const products = await customerAppDeals.loadProductsForDeals(pool, deals);
  return deals.map((d) => customerAppDeals.serializeDeal(
    customerAppDeals.dealFromRow(
      { ...d, config: { buy: d.buy, get: d.get, bundle: d.bundle } }, products),
    products, isNarcotic));
}

async function validateDealBody(body, res) {
  const { errors, value } = customerAppDeals.normalizeDealInput(body || {});
  const ids = customerAppDeals.dealProductIds(value.config);
  if (ids.length) {
    const [rows] = await pool.query(
      `SELECT id FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    const found = new Set(rows.map((r) => Number(r.id)));
    for (const id of ids) {
      if (!found.has(id)) {
        errors.products = [`Product #${id} does not exist. Pick products from the list.`];
      }
    }
  }
  if (Object.keys(errors).length) {
    validationError(res, errors);
    return null;
  }
  return value;
}

router.get('/customer-app/deals', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        'SELECT * FROM customer_app_deals ORDER BY id DESC');
      return res.json({ data: await serializeDealRows(rows) });
    } catch (e) { return next(e); }
  });

router.post('/customer-app/deals', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const value = await validateDealBody(req.body, res);
      if (!value) return undefined;
      const [ins] = await pool.query(
        `INSERT INTO customer_app_deals
           (title, type, config_json, active, starts_at, ends_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [value.title, value.type, JSON.stringify(value.config),
          value.active ? 1 : 0, value.starts_at, value.ends_at]);
      const [[row]] = await pool.query(
        'SELECT * FROM customer_app_deals WHERE id = ? LIMIT 1', [ins.insertId]);
      const [data] = await serializeDealRows([row]);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_deal',
        entityId: row.id,
        action: 'created',
        reason: `Customer app deal created: ${value.title} (${value.type})`,
        before: null,
        after: data,
      });
      return res.status(201).json({ data });
    } catch (e) { return next(e); }
  });

router.put('/customer-app/deals/:id', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(404).json({ message: 'Deal not found.' });
      }
      const [[existing]] = await pool.query(
        'SELECT * FROM customer_app_deals WHERE id = ? LIMIT 1', [id]);
      if (!existing) {
        return res.status(404).json({ message: 'Deal not found.' });
      }
      // Enable/disable is a partial update: { active } alone must not
      // demand the whole deal be re-sent (and re-validated) — merge it
      // over the stored deal, then validate the merged whole.
      const stored = customerAppDeals.dealFromRow(existing);
      const body = req.body || {};
      const merged = {
        title: stored.title,
        type: stored.type,
        buy: stored.buy,
        get: stored.get,
        bundle: stored.bundle,
        active: stored.active,
        starts_at: stored.starts_at,
        ends_at: stored.ends_at,
        ...body,
      };
      const value = await validateDealBody(merged, res);
      if (!value) return undefined;
      await pool.query(
        `UPDATE customer_app_deals
            SET title = ?, type = ?, config_json = ?, active = ?,
                starts_at = ?, ends_at = ?, updated_at = NOW()
          WHERE id = ?`,
        [value.title, value.type, JSON.stringify(value.config),
          value.active ? 1 : 0, value.starts_at, value.ends_at, id]);
      const [[row]] = await pool.query(
        'SELECT * FROM customer_app_deals WHERE id = ? LIMIT 1', [id]);
      const [before] = await serializeDealRows([existing]);
      const [data] = await serializeDealRows([row]);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_deal',
        entityId: id,
        action: 'updated',
        reason: `Customer app deal updated: ${value.title} (${value.type}, ${value.active ? 'on' : 'off'})`,
        before,
        after: data,
      });
      return res.json({ data });
    } catch (e) { return next(e); }
  });

router.delete('/customer-app/deals/:id', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(404).json({ message: 'Deal not found.' });
      }
      const [[row]] = await pool.query(
        'SELECT * FROM customer_app_deals WHERE id = ? LIMIT 1', [id]);
      if (!row) {
        return res.status(404).json({ message: 'Deal not found.' });
      }
      const [data] = await serializeDealRows([row]);
      await pool.query('DELETE FROM customer_app_deals WHERE id = ?', [id]);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_deal',
        entityId: id,
        action: 'deleted',
        reason: `Customer app deal deleted: ${row.title}`,
        before: data,
        after: null,
      });
      return res.json({ data, deleted: true });
    } catch (e) { return next(e); }
  });


// ---- coupons / vouchers (Phase 3, Malik 2026-12-18) ------------------------
// Same customer_app.settings gate as deals (shop policy, built in
// Settings). Codes are never published; only coupons.enabled reaches
// the app (publisher). The server validates + applies coupon_code at
// order import, stacked after deals (customerAppCoupons.js).
async function findCouponByCode(code, exceptId = null) {
  const [rows] = await pool.query(
    'SELECT * FROM customer_app_coupons WHERE code = ? LIMIT 1', [code]);
  const row = rows[0] || null;
  if (row && exceptId !== null && Number(row.id) === Number(exceptId)) return null;
  return row;
}

router.get('/customer-app/coupons', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        'SELECT * FROM customer_app_coupons ORDER BY id DESC');
      return res.json({ data: rows.map(customerAppCoupons.serializeCoupon) });
    } catch (e) { return next(e); }
  });

router.post('/customer-app/coupons', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const { errors, value } = customerAppCoupons.normalizeCouponInput(req.body || {});
      if (Object.keys(errors).length) return validationError(res, errors);
      if (await findCouponByCode(value.code)) {
        return res.status(409).json({
          message: `Coupon code ${value.code} already exists. Edit that coupon or pick another code.`,
        });
      }
      const [ins] = await pool.query(
        `INSERT INTO customer_app_coupons
           (code, title, type, value, min_order, max_discount, active,
            starts_at, ends_at, usage_limit_total, usage_limit_per_phone)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [value.code, value.title, value.type, value.value, value.min_order,
          value.max_discount, value.active ? 1 : 0, value.starts_at,
          value.ends_at, value.usage_limit_total, value.usage_limit_per_phone]);
      const [[row]] = await pool.query(
        'SELECT * FROM customer_app_coupons WHERE id = ? LIMIT 1', [ins.insertId]);
      const data = customerAppCoupons.serializeCoupon(row);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_coupon',
        entityId: row.id,
        action: 'created',
        reason: `Customer app coupon created: ${value.code} (${value.type} ${value.value})`,
        before: null,
        after: data,
      });
      return res.status(201).json({ data });
    } catch (e) { return next(e); }
  });

router.put('/customer-app/coupons/:id', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(404).json({ message: 'Coupon not found.' });
      }
      const [[existing]] = await pool.query(
        'SELECT * FROM customer_app_coupons WHERE id = ? LIMIT 1', [id]);
      if (!existing) {
        return res.status(404).json({ message: 'Coupon not found.' });
      }
      // Enable/disable partial update, deals pattern: merge over stored.
      const stored = customerAppCoupons.serializeCoupon(existing);
      const merged = { ...stored, ...(req.body || {}) };
      const { errors, value } = customerAppCoupons.normalizeCouponInput(merged);
      if (Object.keys(errors).length) return validationError(res, errors);
      if (await findCouponByCode(value.code, id)) {
        return res.status(409).json({
          message: `Coupon code ${value.code} already exists. Edit that coupon or pick another code.`,
        });
      }
      await pool.query(
        `UPDATE customer_app_coupons
            SET code = ?, title = ?, type = ?, value = ?, min_order = ?,
                max_discount = ?, active = ?, starts_at = ?, ends_at = ?,
                usage_limit_total = ?, usage_limit_per_phone = ?,
                updated_at = NOW()
          WHERE id = ?`,
        [value.code, value.title, value.type, value.value, value.min_order,
          value.max_discount, value.active ? 1 : 0, value.starts_at,
          value.ends_at, value.usage_limit_total, value.usage_limit_per_phone, id]);
      const [[row]] = await pool.query(
        'SELECT * FROM customer_app_coupons WHERE id = ? LIMIT 1', [id]);
      const data = customerAppCoupons.serializeCoupon(row);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_coupon',
        entityId: id,
        action: 'updated',
        reason: `Customer app coupon updated: ${value.code} (${value.active ? 'on' : 'off'})`,
        before: stored,
        after: data,
      });
      return res.json({ data });
    } catch (e) { return next(e); }
  });

router.delete('/customer-app/coupons/:id', requirePerm('customer_app.settings'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(404).json({ message: 'Coupon not found.' });
      }
      const [[row]] = await pool.query(
        'SELECT * FROM customer_app_coupons WHERE id = ? LIMIT 1', [id]);
      if (!row) {
        return res.status(404).json({ message: 'Coupon not found.' });
      }
      const data = customerAppCoupons.serializeCoupon(row);
      await pool.query('DELETE FROM customer_app_coupons WHERE id = ?', [id]);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_coupon',
        entityId: id,
        action: 'deleted',
        reason: `Customer app coupon deleted: ${row.code} (orders already placed keep their discount)`,
        before: data,
        after: null,
      });
      return res.json({ data, deleted: true });
    } catch (e) { return next(e); }
  });

// ---- feedback / complaints (Phase 4) ---------------------------------------
// Phone feedback arrives via the customer_feedback relay collection
// (watcher imports it — the phone cannot reach this API). This list
// feeds the Online Orders page section; the POST is desk-entered
// feedback only (authenticated, orders.manage), never a public route.
router.get('/customer-app/feedback', requirePerm('customer_app.orders.view'),
  async (req, res, next) => {
    try {
      const status = String(req.query.status || '').trim().toLowerCase();
      const where = customerAppFeedback.STATUSES.includes(status)
        ? 'WHERE status = ?' : '';
      const params = where ? [status] : [];
      const [rows] = await pool.query(
        `SELECT * FROM customer_app_feedback ${where}
          ORDER BY id DESC LIMIT 200`, params);
      const [[counts]] = await pool.query(
        `SELECT SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END) AS new_count
           FROM customer_app_feedback`);
      return res.json({
        data: rows.map(customerAppFeedback.serializeFeedback),
        new_count: Number(counts?.new_count) || 0,
      });
    } catch (e) { return next(e); }
  });

router.post('/customer-app/feedback', requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const value = customerAppFeedback.normalizeFeedback(
        req.body || {}, { normalizePhone });
      const [ins] = await pool.query(
        `INSERT INTO customer_app_feedback
           (customer_name, customer_phone, category, rating, message,
            order_reference, status, source)
         VALUES (?, ?, ?, ?, ?, ?, 'new', 'desk')`,
        [value.customer_name, value.customer_phone, value.category,
          value.rating, value.message, value.order_reference]);
      const [[row]] = await pool.query(
        'SELECT * FROM customer_app_feedback WHERE id = ? LIMIT 1',
        [ins.insertId]);
      return res.status(201).json({
        data: customerAppFeedback.serializeFeedback(row),
      });
    } catch (e) {
      if (e.status === 422 && e.errors) return validationError(res, e.errors);
      return next(e);
    }
  });

router.patch('/customer-app/feedback/:id',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const status = String(req.body?.status || '').trim().toLowerCase();
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(404).json({ message: 'Feedback not found.' });
      }
      if (!customerAppFeedback.STATUSES.includes(status)) {
        return validationError(res, {
          status: [`status must be one of: ${customerAppFeedback.STATUSES.join(', ')}.`],
        });
      }
      const [[row]] = await pool.query(
        'SELECT * FROM customer_app_feedback WHERE id = ? LIMIT 1', [id]);
      if (!row) {
        return res.status(404).json({ message: 'Feedback not found.' });
      }
      await pool.query(
        `UPDATE customer_app_feedback
            SET status = ?, read_by = ?, read_at = NOW(), updated_at = NOW()
          WHERE id = ?`,
        [status, req.user?.id ?? null, id]);
      const [[updated]] = await pool.query(
        'SELECT * FROM customer_app_feedback WHERE id = ? LIMIT 1', [id]);
      await recordHistory({
        userId: req.user?.id ?? null,
        terminalId: req.terminal?.id ?? null,
        entityType: 'customer_app_feedback',
        entityId: id,
        action: 'updated',
        reason: `Customer feedback #${id} marked ${status}`,
        before: customerAppFeedback.serializeFeedback(row),
        after: customerAppFeedback.serializeFeedback(updated),
      });
      return res.json({ data: customerAppFeedback.serializeFeedback(updated) });
    } catch (e) { return next(e); }
  });

module.exports = router;

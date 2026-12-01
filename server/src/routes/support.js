// Supporting Phase 1 routes: batches, formulations, storage locations,
// notifications, batch expiry, user demands, user preferences.
// Mirrors the Laravel controllers at a functional level.
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

// ---- Batches (product batches) ----
// GET /api/products/:product/batches
router.get('/products/:product/batches', requirePerm('product.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      `SELECT b.*, sl.code AS storage_location_code, sl.name AS storage_location_name
       FROM batches b LEFT JOIN storage_locations sl ON sl.id = b.storage_location_id
       WHERE b.product_id = ? ORDER BY b.expiry_date`, [req.params.product]);
    res.json(serialize(rows));
  } catch (e) { next(e); }
});
// POST /api/products/:product/batches
router.post('/products/:product/batches', requirePerm('product.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.batch_number || !b.expiry_date) {
      return validationError(res, {
        ...( !b.batch_number ? { batch_number: ['The batch number field is required.'] } : {}),
        ...( !b.expiry_date ? { expiry_date: ['The expiry date field is required.'] } : {}),
      });
    }
    const [ins] = await pool.query(
      `INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_purchase_price, unit_purchase_price,
        pack_sale_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, storage_location_id, rack)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.params.product, b.batch_number, b.expiry_date, b.quantity || 0,
        b.pack_purchase_price || null, b.unit_purchase_price || null, b.pack_sale_price || null,
        b.unit_sale_price || null, b.whole_sale_pack_price || null, b.whole_sale_unit_price || null,
        b.storage_location_id || null, b.rack || null]);
    const [rows] = await pool.query('SELECT * FROM batches WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// PUT /api/batches/:batch
router.put('/batches/:batch', requirePerm('product.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const allowed = ['batch_number', 'expiry_date', 'quantity', 'pack_purchase_price', 'unit_purchase_price',
      'pack_sale_price', 'unit_sale_price', 'whole_sale_pack_price', 'whole_sale_unit_price', 'storage_location_id', 'rack'];
    const updates = {};
    for (const k of allowed) if (b[k] !== undefined) updates[k] = b[k];
    if (Object.keys(updates).length) {
      const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
      await pool.query(`UPDATE batches SET ${sets} WHERE id = ?`, [...Object.values(updates), req.params.batch]);
    }
    const [rows] = await pool.query('SELECT * FROM batches WHERE id = ? LIMIT 1', [req.params.batch]);
    if (!rows.length) return res.status(404).json({ message: 'Batch not found' });
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// POST /api/batches/:batch/move-location
router.post('/batches/:batch/move-location', requirePerm('product.update'), async (req, res, next) => {
  try {
    const { storage_location_id, rack } = req.body || {};
    await pool.query('UPDATE batches SET storage_location_id = ?, rack = ? WHERE id = ?',
      [storage_location_id || null, rack || null, req.params.batch]);
    const [rows] = await pool.query('SELECT * FROM batches WHERE id = ? LIMIT 1', [req.params.batch]);
    if (!rows.length) return res.status(404).json({ message: 'Batch not found' });
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// DELETE /api/batches/:batch
router.delete('/batches/:batch', requirePerm('product.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM batches WHERE id = ? LIMIT 1', [req.params.batch]);
    if (!rows.length) return res.status(404).json({ message: 'Batch not found' });
    if (Number(rows[0].quantity || 0) > 0) {
      return res.status(422).json({ message: 'Cannot delete: batch has quantity.' });
    }
    await pool.query('DELETE FROM batches WHERE id = ?', [req.params.batch]);
    res.json({ message: 'Batch deleted' });
  } catch (e) { next(e); }
});

// ---- Formulations ----
// GET /api/formulations/search
router.get('/formulations/search', requirePerm('product.view'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 50, 1000));
    let sql = 'SELECT id, name, normalized_name FROM formulations';
    const params = [];
    if (q !== '') { sql += ' WHERE name LIKE ?'; params.push(`%${q}%`); }
    sql += ' ORDER BY name LIMIT ?';
    params.push(limit);
    const [rows] = await pool.query(sql, params);
    res.json(serialize(rows));
  } catch (e) { next(e); }
});
// GET /api/formulations
router.get('/formulations', requirePerm('product.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const q = String(req.query.q || '').trim();
    const where = []; const params = [];
    if (q !== '') { where.push('name LIKE ?'); params.push(`%${q}%`); }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM formulations${whereSql}`, params);
    const [rows] = await pool.query(`SELECT * FROM formulations${whereSql} ORDER BY name LIMIT ? OFFSET ?`, [...params, perPage, offset]);
    res.json(paginate(req, Number(cnt.n), rows, perPage, page));
  } catch (e) { next(e); }
});
// POST /api/formulations
router.post('/formulations', requirePerm('product.create'), async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return validationError(res, { name: ['The name field is required.'] });
    const norm = name.toLowerCase();
    await pool.query('INSERT INTO formulations (name, normalized_name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)', [name, norm]);
    const [rows] = await pool.query('SELECT * FROM formulations WHERE normalized_name = ? LIMIT 1', [norm]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});

// ---- Storage locations ----
// GET /api/storage-locations
router.get('/storage-locations', requirePerm('product.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM storage_locations ORDER BY is_default DESC, id');
    res.json(serialize(rows));
  } catch (e) { next(e); }
});
// POST /api/storage-locations
router.post('/storage-locations', requirePerm('product.create'), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.code || !b.name) {
      return validationError(res, {
        ...( !b.code ? { code: ['The code field is required.'] } : {}),
        ...( !b.name ? { name: ['The name field is required.'] } : {}),
      });
    }
    if (b.is_default) await pool.query('UPDATE storage_locations SET is_default = 0');
    const [ins] = await pool.query(
      'INSERT INTO storage_locations (code, name, type, default_rack, is_default, is_active, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [b.code, b.name, b.type || 'shop', b.default_rack || null, b.is_default ? 1 : 0, b.is_active === undefined ? 1 : (b.is_active ? 1 : 0), b.notes || null]);
    const [rows] = await pool.query('SELECT * FROM storage_locations WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// PUT /api/storage-locations/:id
router.put('/storage-locations/:id', requirePerm('product.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const allowed = ['code', 'name', 'type', 'default_rack', 'is_default', 'is_active', 'notes'];
    const updates = {};
    for (const k of allowed) {
      if (b[k] !== undefined) updates[k] = (k === 'is_default' || k === 'is_active') ? (b[k] ? 1 : 0) : b[k];
    }
    if (updates.is_default) await pool.query('UPDATE storage_locations SET is_default = 0 WHERE id != ?', [req.params.id]);
    if (Object.keys(updates).length) {
      const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
      await pool.query(`UPDATE storage_locations SET ${sets} WHERE id = ?`, [...Object.values(updates), req.params.id]);
    }
    const [rows] = await pool.query('SELECT * FROM storage_locations WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// DELETE /api/storage-locations/:id
router.delete('/storage-locations/:id', requirePerm('product.delete'), async (req, res, next) => {
  try {
    const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM products WHERE storage_location_id = ?', [req.params.id]);
    if (Number(c.n) > 0) return res.status(422).json({ message: 'Cannot delete: location is used by products.' });
    await pool.query('DELETE FROM storage_locations WHERE id = ?', [req.params.id]);
    res.status(204).send();
  } catch (e) { next(e); }
});

// ---- Notifications ----
// GET /api/notifications/low-stock
router.get('/notifications/low-stock', requirePerm('product.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      `SELECT p.id, p.name, p.product_code, p.quantity, p.pack_size, b.name AS brand_name
       FROM products p LEFT JOIN brands b ON b.id = p.brand_id
       WHERE EXISTS (SELECT 1 FROM purchase_invoice_items pii WHERE pii.product_id = p.id)
         AND p.quantity IS NOT NULL AND p.quantity < p.pack_size
       ORDER BY p.name LIMIT 200`
    );
    res.json(serialize(rows));
  } catch (e) { next(e); }
});
// GET /api/notifications/expiry-alerts
router.get('/notifications/expiry-alerts', requirePerm('product.view'), async (req, res, next) => {
  try {
    const today = todayStr();
    const to = new Date(); to.setMonth(to.getMonth() + 3);
    const pad = (n) => String(n).padStart(2, '0');
    const toStr = `${to.getFullYear()}-${pad(to.getMonth() + 1)}-${pad(to.getDate())}`;
    const [rows] = await pool.query(
      `SELECT b.id AS batch_id, b.batch_number, b.expiry_date, b.quantity,
              p.id AS product_id, p.name AS product_name, p.product_code
       FROM batches b JOIN products p ON p.id = b.product_id
       WHERE b.expiry_date IS NOT NULL AND b.expiry_date BETWEEN ? AND ? AND b.quantity > 0
       ORDER BY b.expiry_date LIMIT 200`,
      [today, toStr]
    );
    res.json(serialize(rows));
  } catch (e) { next(e); }
});
router.post('/notifications/dismiss', async (req, res) => res.json({ ok: true }));
router.post('/notifications/dismiss-all', async (req, res) => res.json({ ok: true }));
router.post('/notifications/ack-demand', async (req, res, next) => {
  try {
    const { demand_id } = req.body || {};
    if (demand_id) {
      await pool.query("UPDATE user_demands SET status = 'acknowledged' WHERE id = ?", [demand_id]);
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---- Batch expiry ----
// GET /api/batch-expiry
router.get('/batch-expiry', requirePerm('batch-expiry.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const [[cnt]] = await pool.query(
      'SELECT COUNT(*) AS n FROM batches b WHERE b.expiry_date IS NOT NULL AND b.quantity > 0');
    const [rows] = await pool.query(
      `SELECT b.*, p.name AS product_name, p.product_code, p.brand_id, br.name AS brand_name,
              s.name AS supplier_name
       FROM batches b JOIN products p ON p.id = b.product_id
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       WHERE b.expiry_date IS NOT NULL AND b.quantity > 0
       ORDER BY b.expiry_date LIMIT ? OFFSET ?`, [perPage, offset]);
    res.json(paginate(req, Number(cnt.n), rows, perPage, page));
  } catch (e) { next(e); }
});
router.put('/batch-expiry/product-warning/:product', requirePerm('batch-expiry.update'), async (req, res, next) => {
  try {
    const days = parseInt(req.body?.expiry_warning_days, 10);
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      return validationError(res, { expiry_warning_days: ['The expiry warning days must be between 1 and 3650.'] });
    }
    await pool.query('UPDATE products SET expiry_warning_days = ? WHERE id = ?', [days, req.params.product]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
router.put('/batch-expiry/global-warning', requirePerm('batch-expiry.update'), async (req, res, next) => {
  try {
    const days = parseInt(req.body?.expiry_warning_days, 10);
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      return validationError(res, { expiry_warning_days: ['The expiry warning days must be between 1 and 3650.'] });
    }
    await pool.query('UPDATE settings SET expiry_warning_days = ? WHERE id = 1', [days]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---- User demands ----
// GET /api/user-demands/count
router.get('/user-demands/count', requirePerm('user-demands.view'), async (req, res, next) => {
  try {
    const [[c]] = await pool.query("SELECT COUNT(*) AS n FROM user_demands WHERE status = 'pending'");
    res.json({ count: Number(c.n), pending: Number(c.n) });
  } catch (e) { next(e); }
});
// GET /api/user-demands
router.get('/user-demands', requirePerm('user-demands.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const [[cnt]] = await pool.query('SELECT COUNT(*) AS n FROM user_demands');
    const [rows] = await pool.query(
      `SELECT ud.*, p.name AS product_name, c.name AS customer_name
       FROM user_demands ud
       LEFT JOIN products p ON p.id = ud.product_id
       LEFT JOIN customers c ON c.id = ud.customer_id
       ORDER BY ud.id DESC LIMIT ? OFFSET ?`, [perPage, offset]);
    res.json(paginate(req, Number(cnt.n), rows, perPage, page));
  } catch (e) { next(e); }
});
// POST /api/user-demands
router.post('/user-demands', requirePerm('user-demands.create'), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.product_id || !b.requested_name) {
      return validationError(res, {
        ...( !b.product_id ? { product_id: ['The product id field is required.'] } : {}),
        ...( !b.requested_name ? { requested_name: ['The requested name field is required.'] } : {}),
      });
    }
    const [ins] = await pool.query(
      'INSERT INTO user_demands (product_id, requested_by, requested_name, requested_quantity, notes, status, customer_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [b.product_id, req.user.id, b.requested_name, b.requested_quantity || 1, b.notes || null, 'pending', b.customer_id || null]);
    const [rows] = await pool.query('SELECT * FROM user_demands WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// GET /api/user-demands/:id
router.get('/user-demands/:id', requirePerm('user-demands.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM user_demands WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// PUT /api/user-demands/:id
router.put('/user-demands/:id', requirePerm('user-demands.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const allowed = ['requested_name', 'requested_quantity', 'notes', 'status', 'customer_id'];
    const updates = {};
    for (const k of allowed) if (b[k] !== undefined) updates[k] = b[k];
    if (Object.keys(updates).length) {
      const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
      await pool.query(`UPDATE user_demands SET ${sets} WHERE id = ?`, [...Object.values(updates), req.params.id]);
    }
    const [rows] = await pool.query('SELECT * FROM user_demands WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// DELETE /api/user-demands/:id
router.delete('/user-demands/:id', requirePerm('user-demands.delete'), async (req, res, next) => {
  try {
    await pool.query('DELETE FROM user_demands WHERE id = ?', [req.params.id]);
    res.status(204).send();
  } catch (e) { next(e); }
});

// ---- User preferences (stored on users.preferences JSON) ----
// GET /api/preferences
router.get('/preferences', async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT preferences FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    let prefs = {};
    if (rows.length && rows[0].preferences) {
      try { prefs = JSON.parse(rows[0].preferences); } catch { prefs = {}; }
    }
    res.json({ preferences: prefs });
  } catch (e) { next(e); }
});
// PUT /api/preferences
router.put('/preferences', async (req, res, next) => {
  try {
    const incoming = req.body?.preferences || req.body || {};
    const [rows] = await pool.query('SELECT preferences FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    let current = {};
    if (rows.length && rows[0].preferences) {
      try { current = JSON.parse(rows[0].preferences); } catch { current = {}; }
    }
    const merged = { ...current, ...incoming };
    await pool.query('UPDATE users SET preferences = ? WHERE id = ?', [JSON.stringify(merged), req.user.id]);
    res.json({ preferences: merged });
  } catch (e) { next(e); }
});
// GET /api/preferences/:key
router.get('/preferences/:key', async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT preferences FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    let prefs = {};
    if (rows.length && rows[0].preferences) {
      try { prefs = JSON.parse(rows[0].preferences); } catch { prefs = {}; }
    }
    res.json({ value: prefs[req.params.key] ?? null });
  } catch (e) { next(e); }
});
// POST /api/preferences/:key
router.post('/preferences/:key', async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT preferences FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    let prefs = {};
    if (rows.length && rows[0].preferences) {
      try { prefs = JSON.parse(rows[0].preferences); } catch { prefs = {}; }
    }
    prefs[req.params.key] = req.body?.value ?? req.body;
    await pool.query('UPDATE users SET preferences = ? WHERE id = ?', [JSON.stringify(prefs), req.user.id]);
    res.json({ value: prefs[req.params.key] });
  } catch (e) { next(e); }
});

module.exports = router;

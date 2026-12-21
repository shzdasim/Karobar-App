// Products routes — mirrors Laravel ProductController.
// Speed: prefix LIKE on the indexed products.name, single-query lists with
// joined relations + indexed subqueries for batch counts/sums.
const express = require('express');
const { pool } = require('../db');
const { authMiddleware, requirePerm, isAdmin, can } = require('../auth');
const { paginate, pageParams, validationError, validateBody, sendCsv, serialize, allocDocumentNumber, peekDocumentNumber } = require('../helpers');
const { checkStringLengths } = require('../crud');
const clinical = require('../services/clinicalChecks');
const purchaseTax = require('../services/purchaseTax');
const productFts = require('../services/productSearchFts');

const router = express.Router();
router.use(authMiddleware);
// Gap #6: drug_class / pregnancy_warning / min-max age may not exist on
// an unmigrated DB yet — runtime ensure (cached, best-effort).
router.use(async (req, res, next) => {
  try { await clinical.ensureClinicalSchema(); } catch { /* migrator is the backstop */ }
  // Per-item purchase tax profile columns (tax_*) may not exist on an
  // unmigrated DB yet — runtime ensure (cached, best-effort).
  try { await purchaseTax.ensurePurchaseTaxSchema(); } catch { /* migrator is the backstop */ }
  next();
});

const SEARCH_COLS = `p.id, p.name, p.product_code, p.barcode, p.formulation, p.rack,
  p.storage_location_id, p.narcotic, p.drug_schedule, p.default_dosage, p.requires_cold_chain, p.pack_size,
  p.drug_class, p.pregnancy_warning, p.min_age_years, p.max_age_years,
  p.hs_code, p.fbr_sale_type, p.fbr_rate, p.fbr_uom,
  p.tax_gst_rate, p.tax_further_rate, p.tax_adv_rate, p.tax_fed_rate,
  p.tax_wht_rate, p.tax_gst_claimable,
  p.unit_purchase_price, p.unit_sale_price, p.pack_purchase_price, p.pack_sale_price,
  p.whole_sale_pack_price, p.whole_sale_unit_price, p.quantity, p.margin, p.avg_price,
  p.category_id, p.brand_id, p.supplier_id`;

function nestProduct(row) {
  const p = { ...row };
  p.brand = row.brand_id ? { id: row.brand_id, name: row.brand_name } : null;
  p.supplier = row.supplier_id ? { id: row.supplier_id, name: row.supplier_name } : null;
  p.category = row.category_id ? { id: row.category_id, name: row.category_name } : null;
  if (row.storage_location_id) {
    p.storage_location = {
      id: row.storage_location_id, code: row.sl_code, name: row.sl_name, type: row.sl_type,
    };
  } else {
    p.storage_location = null;
  }
  delete p.brand_name; delete p.supplier_name; delete p.category_name;
  delete p.sl_code; delete p.sl_name; delete p.sl_type;
  return p;
}

const PRODUCT_JOINS = `
  LEFT JOIN brands br ON br.id = p.brand_id
  LEFT JOIN suppliers s ON s.id = p.supplier_id
  LEFT JOIN categories c ON c.id = p.category_id
  LEFT JOIN storage_locations sl ON sl.id = p.storage_location_id`;

const PRODUCT_EXTRA = `,
  br.name AS brand_name, s.name AS supplier_name, c.name AS category_name,
  sl.code AS sl_code, sl.name AS sl_name, sl.type AS sl_type,
  (SELECT COUNT(*) FROM batches b WHERE b.product_id = p.id) AS batches_count,
  (SELECT COALESCE(SUM(b.quantity), 0) FROM batches b WHERE b.product_id = p.id) AS batches_sum_quantity`;

// SWEEP2-A1-BUG-09: create accepted pack_size 0 / negative, negative
// quantity and negative prices (pack_size is a divisor in unit-price/stock
// maths — 0 is a division-by-zero). Range-check the numeric fields on both
// POST and PUT. Returns true when it answered 422.
function validateProductRanges(res, b, data) {
  const errors = {};
  const packSize = data?.pack_size !== undefined ? Number(data.pack_size) : Number(b?.pack_size);
  if (b?.pack_size !== undefined && b.pack_size !== null && b.pack_size !== '') {
    if (!Number.isInteger(packSize) || packSize < 1) {
      errors.pack_size = ['The pack size must be a positive integer.'];
    }
  }
  if (b?.quantity !== undefined && b.quantity !== null && b.quantity !== '') {
    const q = Number(b.quantity);
    if (!Number.isFinite(q) || q < 0) errors.quantity = ['The quantity must be greater than or equal to 0.'];
  }
  for (const f of ['unit_purchase_price', 'unit_sale_price', 'pack_purchase_price', 'pack_sale_price',
    'whole_sale_pack_price', 'whole_sale_unit_price', 'avg_price']) {
    if (b?.[f] !== undefined && b[f] !== null && b[f] !== '') {
      const v = Number(b[f]);
      if (!Number.isFinite(v) || v < 0) errors[f] = [`The ${f.replace(/_/g, ' ')} must be greater than or equal to 0.`];
    }
  }
  // Gap #6 clinical age limits: years, fractional allowed (infants).
  const ageVals = {};
  for (const f of ['min_age_years', 'max_age_years']) {
    if (b?.[f] !== undefined && b[f] !== null && b[f] !== '') {
      const v = Number(b[f]);
      if (!Number.isFinite(v) || v < 0 || v > 150) {
        errors[f] = [`The ${f.replace(/_/g, ' ')} must be a number between 0 and 150.`];
      } else ageVals[f] = v;
    }
  }
  if (ageVals.min_age_years !== undefined && ageVals.max_age_years !== undefined
    && ageVals.min_age_years > ageVals.max_age_years) {
    errors.max_age_years = ['The max age years must be greater than or equal to min age years.'];
  }
  if (Object.keys(errors).length) {
    validationError(res, errors);
    return true;
  }
  return false;
}

// Gap #6: pregnancy_warning accepts a level (none/caution/avoid/
// contraindicated), free text, or a boolean (true = caution).
function normalizePregnancyWarning(v) {
  if (v === undefined || v === null || v === '') return null;
  if (v === true || v === 1 || v === '1') return 'caution';
  if (v === false || v === 0 || v === '0') return 'none';
  return String(v).trim();
}

// GET /api/products/search
router.get('/search', requirePerm('product.view'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const idsRaw = req.query.ids;
    // Perf Batch 3 (audit Q10): picker search cap 250 (was 1,000).
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 30, 250));
    let sql = `SELECT ${SEARCH_COLS}${PRODUCT_EXTRA} FROM products p ${PRODUCT_JOINS}`;
    const params = [];
    if (idsRaw) {
      const ids = String(idsRaw).split(',').map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n));
      if (ids.length) {
        sql += ` WHERE p.id IN (${ids.map(() => '?').join(',')})`;
        params.push(...ids);
        const [rows] = await pool.query(sql, params);
        return res.json(serialize(rows.map(nestProduct)));
      }
    }
    if (q !== '') {
      sql += ' WHERE p.name LIKE ?';
      params.push(q + '%');
    }
    sql += ' ORDER BY p.name LIMIT ?';
    params.push(limit);
    // Perf Batch 5: FTS5 candidate narrowing (exact LIKE predicate,
    // ordering and limit unchanged; see services/productSearchFts.js).
    // Any FTS failure retries the plain LIKE query above.
    if (q !== '' && productFts.ftsEligible(q) && await productFts.ensureProductFts(pool)) {
      try {
        const ftsSql = sql.replace('WHERE p.name LIKE ?',
          `WHERE ${productFts.CANDIDATE_SQL} AND p.name LIKE ?`);
        const [rows] = await pool.query(ftsSql,
          [productFts.ftsPhrase(q, 'name'), ...params]);
        return res.json(serialize(rows.map(nestProduct)));
      } catch (_) {
        productFts.noteFtsError();
      }
    }
    const [rows] = await pool.query(sql, params);
    res.json(serialize(rows.map(nestProduct)));
  } catch (e) { next(e); }
});

// GET /api/products/by-ids (same as search with ids)
router.get('/by-ids', requirePerm('product.view'), async (req, res, next) => {
  try {
    const idsRaw = req.query.ids;
    if (!idsRaw) return res.json([]);
    const ids = String(idsRaw).split(',').map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n));
    if (!ids.length) return res.json([]);
    const [rows] = await pool.query(
      `SELECT ${SEARCH_COLS}${PRODUCT_EXTRA} FROM products p ${PRODUCT_JOINS}
       WHERE p.id IN (${ids.map(() => '?').join(',')}) ORDER BY p.name`,
      ids
    );
    res.json(serialize(rows.map(nestProduct)));
  } catch (e) { next(e); }
});

// GET /api/products/new-code
router.get('/new-code', requirePerm('product.create'), async (req, res, next) => {
  try {
    // OPTIMIZATION: peek at the PRD sequence WITHOUT allocating (same
    // document_sequences mechanism as sale invoices). Falls back to the old
    // MAX+REGEXP scan only when no sequence row exists yet.
    const peeked = await peekDocumentNumber(pool, 'PRD');
    let n = peeked;
    if (n === null) {
      const [[row]] = await pool.query(
        "SELECT MAX(CAST(SUBSTRING(product_code, 5) AS UNSIGNED)) AS m FROM products WHERE product_code REGEXP '^PRD-[0-9]+$'"
      );
      n = (Number(row?.m) || 0) + 1;
    }
    let code;
    while (true) {
      code = 'PRD-' + String(n).padStart(4, '0');
      const [dup] = await pool.query('SELECT id FROM products WHERE product_code = ? LIMIT 1', [code]);
      if (!dup.length) break;
      n++;
    }
    const barcode = 'PRD' + String(Math.floor(Math.random() * 10000000000)).padStart(10, '0');
    res.json({ product_code: code, barcode });
  } catch (e) { next(e); }
});

// GET /api/products/available-quantity
router.get('/available-quantity', requirePerm('product.view'), async (req, res, next) => {
  try {
    return availableQuantity(req, res, req.query.product_id);
  } catch (e) { next(e); }
});

async function availableQuantity(req, res, productId) {
  const batch = String(req.query.batch || '').trim();
  if (!productId) return res.status(422).json({ message: 'product_id is required' });
  const [prows] = await pool.query('SELECT id, quantity FROM products WHERE id = ? LIMIT 1', [productId]);
  if (!prows.length) return res.status(404).json({ message: 'Product not found' });
  const totalQty = Number(prows[0].quantity || 0);
  const [batches] = await pool.query('SELECT batch_number, quantity FROM batches WHERE product_id = ?', [productId]);
  const totalBatched = batches.reduce((a, b) => a + Number(b.quantity || 0), 0);
  const unbatchedQty = Math.max(0, totalQty - totalBatched);
  let available = 0;
  if (batch !== '' && batch !== '__unbatched__') {
    available = batches.filter((b) => b.batch_number === batch).reduce((a, b) => a + Number(b.quantity || 0), 0);
  } else {
    available = batches.length ? unbatchedQty : totalQty;
  }
  return res.json({
    product_id: Number(productId), batch,
    available_units: available, unbatched_units: unbatchedQty,
    batched_units: totalBatched, total_units: totalQty,
  });
}

// GET /api/products/:product/available-quantity
router.get('/:product/available-quantity', requirePerm('product.view'), async (req, res, next) => {
  try { return availableQuantity(req, res, req.params.product); } catch (e) { next(e); }
});

// GET /api/products/:product/substitutes
router.get('/:product/substitutes', async (req, res, next) => {
  try {
    const user = req.user;
    if (!user || (!isAdmin(user) && !can(user, 'product.view', 'barcode-pos.view', 'barcode-pos.create', 'sale-invoice.view', 'sale-invoice.create', 'sale-invoice.update'))) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    const [prows] = await pool.query('SELECT * FROM products WHERE id = ? LIMIT 1', [req.params.product]);
    if (!prows.length) return res.status(404).json({ message: 'Product not found' });
    const product = prows[0];
    const formulation = String(product.formulation || '').trim();
    const today = new Date().toISOString().slice(0, 10);
    let matchType = 'formulation';
    let where = 'p.id != ?';
    const params = [product.id];
    if (formulation !== '') {
      const primary = formulation.replace(/\b\d+(\.\d+)?\s*(mg|ml|mcg|g|iu|%)\b/gi, '').trim();
      where += ' AND (p.formulation LIKE ?';
      params.push('%' + formulation + '%');
      if (primary && primary.length >= 3 && primary.toLowerCase() !== formulation.toLowerCase()) {
        where += ' OR p.formulation LIKE ?';
        params.push('%' + primary + '%');
      }
      where += ')';
    } else if (product.category_id) {
      matchType = 'category';
      where += ' AND p.category_id = ?';
      params.push(product.category_id);
    } else {
      return res.json({
        product: { id: product.id, name: product.name, formulation: product.formulation, unit_sale_price: Number(product.unit_sale_price || 0), quantity: Number(product.quantity || 0) },
        match_type: 'none', substitutes: [],
      });
    }
    const [rows] = await pool.query(
      `SELECT p.*, br.name AS brand_name, c.name AS category_name, s.name AS supplier_name
       FROM products p
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       WHERE ${where}
       ORDER BY (COALESCE(p.quantity, 0) > 0) DESC, p.unit_sale_price ASC LIMIT 25`,
      params
    );
    const subs = [];
    for (const sub of rows) {
      const [batches] = await pool.query(
        `SELECT * FROM batches WHERE product_id = ? AND quantity > 0
         ORDER BY (expiry_date IS NOT NULL AND expiry_date >= ?) DESC, expiry_date ASC`,
        [sub.id, today]
      );
      const fefo = batches[0] || null;
      const effPrice = fefo && fefo.unit_sale_price !== null && Number(fefo.unit_sale_price) > 0
        ? Number(fefo.unit_sale_price) : Number(sub.unit_sale_price || 0);
      const base = Number(product.unit_sale_price || 0);
      subs.push({
        id: sub.id, name: sub.name, product_code: sub.product_code, barcode: sub.barcode,
        formulation: sub.formulation,
        is_exact_formulation: formulation !== '' && String(sub.formulation || '').trim().toLowerCase() === formulation.toLowerCase(),
        rack: sub.rack, pack_size: Number(sub.pack_size || 1), quantity: Number(sub.quantity || 0),
        unit_sale_price: effPrice, pack_sale_price: Number(sub.pack_sale_price || 0),
        whole_sale_unit_price: Number(sub.whole_sale_unit_price || 0),
        whole_sale_pack_price: Number(sub.whole_sale_pack_price || 0),
        tax_gst_rate: Number(sub.tax_gst_rate || 0),
        tax_further_rate: Number(sub.tax_further_rate || 0),
        tax_adv_rate: Number(sub.tax_adv_rate || 0),
        tax_fed_rate: Number(sub.tax_fed_rate || 0),
        tax_wht_rate: Number(sub.tax_wht_rate || 0),
        tax_gst_claimable: Number(sub.tax_gst_claimable || 0),
        price_diff: Math.round((effPrice - base) * 100) / 100,
        brand: sub.brand_id ? { id: sub.brand_id, name: sub.brand_name } : null,
        category: sub.category_id ? { id: sub.category_id, name: sub.category_name } : null,
        Earliest_expiry: fefo ? fefo.expiry_date : null,
        fefo_batch: fefo ? { id: fefo.id, batch_number: fefo.batch_number, expiry_date: fefo.expiry_date, quantity: Number(fefo.quantity), unit_sale_price: effPrice } : null,
      });
    }
    res.json({
      product: { id: product.id, name: product.name, formulation: product.formulation, category_id: product.category_id, unit_sale_price: Number(product.unit_sale_price || 0), quantity: Number(product.quantity || 0) },
      match_type: matchType, substitutes: subs,
    });
  } catch (e) { next(e); }
});

// GET /api/products/:product/suppliers
router.get('/:product/suppliers', requirePerm('product.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      `SELECT ps.*, s.name AS supplier_name, s.phone AS supplier_phone, s.email AS supplier_email
       FROM product_suppliers ps JOIN suppliers s ON s.id = ps.supplier_id
       WHERE ps.product_id = ? ORDER BY ps.is_preferred DESC, ps.id`,
      [req.params.product]
    );
    res.json(serialize(rows.map((r) => ({
      ...r,
      supplier: { id: r.supplier_id, name: r.supplier_name, phone: r.supplier_phone, email: r.supplier_email },
    }))));
  } catch (e) { next(e); }
});

// POST /api/products/:product/suppliers
router.post('/:product/suppliers', requirePerm('product.update'), async (req, res, next) => {
  try {
    const productId = Number(req.params.product);
    const { supplier_id, supplier_sku, last_purchase_price, lead_time_days, min_order_qty, is_preferred, notes } = req.body || {};
    if (!supplier_id) return validationError(res, { supplier_id: ['The supplier id field is required.'] });
    const [prows] = await pool.query('SELECT unit_purchase_price FROM products WHERE id = ? LIMIT 1', [productId]);
    if (!prows.length) return res.status(404).json({ message: 'Product not found' });
    if (is_preferred) {
      await pool.query('UPDATE product_suppliers SET is_preferred = 0 WHERE product_id = ? AND supplier_id != ?', [productId, supplier_id]);
    }
    await pool.query(
      `INSERT INTO product_suppliers (product_id, supplier_id, supplier_sku, last_purchase_price, lead_time_days, min_order_qty, is_preferred, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE supplier_sku = VALUES(supplier_sku), last_purchase_price = VALUES(last_purchase_price),
         lead_time_days = VALUES(lead_time_days), min_order_qty = VALUES(min_order_qty), is_preferred = VALUES(is_preferred), notes = VALUES(notes)`,
      [productId, supplier_id, supplier_sku || null, last_purchase_price ?? prows[0].unit_purchase_price, lead_time_days ?? null, min_order_qty ?? 1, is_preferred ? 1 : 0, notes || null]
    );
    const [rows] = await pool.query(
      `SELECT ps.*, s.name AS supplier_name, s.phone AS supplier_phone, s.email AS supplier_email
       FROM product_suppliers ps JOIN suppliers s ON s.id = ps.supplier_id
       WHERE ps.product_id = ? AND ps.supplier_id = ? LIMIT 1`,
      [productId, supplier_id]
    );
    const r = rows[0];
    res.status(201).json(serialize({ ...r, supplier: { id: r.supplier_id, name: r.supplier_name, phone: r.supplier_phone, email: r.supplier_email } }));
  } catch (e) { next(e); }
});

// DELETE /api/products/:product/suppliers/:supplierId
router.delete('/:product/suppliers/:supplierId', requirePerm('product.update'), async (req, res, next) => {
  try {
    const [prows] = await pool.query('SELECT supplier_id FROM products WHERE id = ? LIMIT 1', [req.params.product]);
    if (!prows.length) return res.status(404).json({ message: 'Product not found' });
    if (Number(prows[0].supplier_id) === Number(req.params.supplierId)) {
      return res.status(422).json({ message: 'Cannot remove the primary supplier. Change the product primary supplier first.' });
    }
    await pool.query('DELETE FROM product_suppliers WHERE product_id = ? AND supplier_id = ?', [req.params.product, req.params.supplierId]);
    res.json({ message: 'Supplier mapping removed' });
  } catch (e) { next(e); }
});

// GET /api/products/export (CSV)
router.get('/export', requirePerm('product.view', 'product.export'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      `SELECT p.*, c.name AS category_name, br.name AS brand_name, s.name AS supplier_name
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       ORDER BY p.id`
    );
    const file = 'products_' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
    sendCsv(res, file,
      ['product_code', 'name', 'pack_size', 'unit_purchase_price', 'unit_sale_price', 'pack_purchase_price', 'pack_sale_price', 'whole_sale_pack_price', 'whole_sale_unit_price', 'avg_price', 'margin', 'quantity', 'category', 'brand', 'supplier', 'barcode', 'narcotic', 'max_discount', 'formulation', 'description', 'rack'],
      rows.map((p) => [p.product_code, p.name, Number(p.pack_size || 0), p.unit_purchase_price, p.unit_sale_price, p.pack_purchase_price, p.pack_sale_price, p.whole_sale_pack_price, p.whole_sale_unit_price, p.avg_price, p.margin, Number(p.quantity || 0), p.category_name, p.brand_name, p.supplier_name, p.barcode, p.narcotic || 'no', p.max_discount, p.formulation, p.description, p.rack]));
  } catch (e) { next(e); }
});

// PATCH /api/products/bulk-update-meta
router.patch('/bulk-update-meta', requirePerm('product.update'), async (req, res, next) => {
  try {
    const { product_ids, category_id, brand_id, supplier_id } = req.body || {};
    if (!Array.isArray(product_ids) || !product_ids.length) {
      return validationError(res, { product_ids: ['The product ids field is required.'] });
    }
    const updates = {};
    if (category_id != null) updates.category_id = category_id;
    if (brand_id != null) updates.brand_id = brand_id;
    if (supplier_id != null) updates.supplier_id = supplier_id;
    if (!Object.keys(updates).length) {
      return res.status(422).json({ message: 'Provide at least one of category_id, brand_id, supplier_id to update.' });
    }
    // Audit 2026-12-17: a dangling category/brand/supplier id 500'd on the
    // FK (or dangled with FKs off) instead of a clean 422.
    for (const [field, table] of [['category_id', 'categories'], ['brand_id', 'brands'], ['supplier_id', 'suppliers']]) {
      if (updates[field] === undefined) continue;
      const [[fk]] = await pool.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [updates[field]]);
      if (!fk) return validationError(res, { [field]: [`The selected ${field} is invalid.`] });
    }
    const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    const [r] = await pool.query(
      `UPDATE products SET ${sets} WHERE id IN (${product_ids.map(() => '?').join(',')})`,
      [...Object.values(updates), ...product_ids]
    );
    res.json({ updated: r.affectedRows, updates, product_ids });
  } catch (e) { next(e); }
});

// POST /api/products/bulk-destroy
router.post('/bulk-destroy', requirePerm('product.delete'), async (req, res, next) => {
  try {
    const { product_ids } = req.body || {};
    if (!Array.isArray(product_ids) || !product_ids.length) {
      return validationError(res, { product_ids: ['The product ids field is required.'] });
    }
    let deleted = 0;
    const failed = [];
    for (const id of product_ids) {
      const [rows] = await pool.query('SELECT * FROM products WHERE id = ? LIMIT 1', [id]);
      if (!rows.length) { failed.push({ id, name: null, reason: 'Not found' }); continue; }
      const p = rows[0];
      if (Number(p.quantity || 0) > 0) { failed.push({ id, name: p.name, reason: 'Has on-hand quantity' }); continue; }
      const refs = await productRefs(id);
      if (refs) { failed.push({ id, name: p.name, reason: 'Exists in: ' + refs }); continue; }
      const [[b]] = await pool.query('SELECT COUNT(*) AS n, COALESCE(SUM(quantity), 0) AS qty FROM batches WHERE product_id = ?', [id]);
      if (Number(b.qty) > 0) { failed.push({ id, name: p.name, reason: 'Has stocked batch records' }); continue; }
      if (Number(b.n) > 0) {
        await pool.query('DELETE FROM batches WHERE product_id = ? AND quantity <= 0', [id]);
      }
      await pool.query('DELETE FROM products WHERE id = ?', [id]);
      deleted++;
    }
    res.json({ deleted, failed });
  } catch (e) { next(e); }
});

async function productRefs(productId) {
  const [pi] = await pool.query(
    `SELECT pi.posted_number FROM purchase_invoice_items pii JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id WHERE pii.product_id = ? LIMIT 8`, [productId]);
  const [si] = await pool.query(
    `SELECT si.posted_number FROM sale_invoice_items sii JOIN sale_invoices si ON si.id = sii.sale_invoice_id WHERE sii.product_id = ? LIMIT 8`, [productId]);
  const [pr] = await pool.query(
    `SELECT pr.posted_number FROM purchase_return_items pri JOIN purchase_returns pr ON pr.id = pri.purchase_return_id WHERE pri.product_id = ? LIMIT 8`, [productId]);
  const [sr] = await pool.query(
    `SELECT sr.posted_number FROM sale_return_items sri JOIN sale_returns sr ON sr.id = sri.sale_return_id WHERE sri.product_id = ? LIMIT 8`, [productId]);
  const [sa] = await pool.query(
    `SELECT sa.posted_number FROM stock_adjustment_items sai JOIN stock_adjustments sa ON sa.id = sai.stock_adjustment_id WHERE sai.product_id = ? LIMIT 8`, [productId]);
  const [po] = await pool.query(
    `SELECT po.id, po.number FROM purchase_order_items poi JOIN purchase_orders po ON po.id = poi.purchase_order_id WHERE poi.product_id = ? LIMIT 8`, [productId]);
  const [st] = await pool.query(
    `SELECT ss.reference_no FROM stocktake_items sti JOIN stocktake_sessions ss ON ss.id = sti.stocktake_session_id WHERE sti.product_id = ? LIMIT 8`, [productId]);
  const [sd] = await pool.query(
    `SELECT sd.disposal_number FROM stock_disposal_items sdi JOIN stock_disposals sd ON sd.id = sdi.stock_disposal_id WHERE sdi.product_id = ? LIMIT 8`, [productId]);
  const parts = [];
  if (pi.length) parts.push('Purchase Invoices: ' + pi.map((r) => r.posted_number).join(', '));
  if (si.length) parts.push('Sale Invoices: ' + si.map((r) => r.posted_number).join(', '));
  if (pr.length) parts.push('Purchase Returns: ' + pr.map((r) => r.posted_number).join(', '));
  if (sr.length) parts.push('Sale Returns: ' + sr.map((r) => r.posted_number).join(', '));
  if (sa.length) parts.push('Stock Adjustments: ' + sa.map((r) => r.posted_number).join(', '));
  if (po.length) parts.push('Purchase Orders: ' + po.map((r) => r.number || ('#' + r.id)).join(', '));
  if (st.length) parts.push('Stocktake Sessions: ' + st.map((r) => r.reference_no).join(', '));
  if (sd.length) parts.push('Stock Disposals: ' + sd.map((r) => r.disposal_number).join(', '));
  return parts.length ? parts.join(' | ') : null;
}

// GET /api/products (index, paginated)
router.get('/', requirePerm('product.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const search = String(req.query.q || req.query.search || '').trim();
    const qName = String(req.query.q_name || '').trim();
    const qBrand = String(req.query.q_brand || '').trim();
    const qSupplier = String(req.query.q_supplier || '').trim();
    const qFormulation = String(req.query.q_formulation || '').trim();
    const qBarcode = String(req.query.q_barcode || '').trim();
    const qRack = String(req.query.q_rack || '').trim();
    const lowStock = parseInt(req.query.low_stock, 10) === 1;

    const where = [];
    const params = [];
    if (search !== '') {
      const pat = search + '%';
      where.push(`(p.name LIKE ? OR p.product_code LIKE ? OR br.name LIKE ? OR s.name LIKE ? OR p.barcode LIKE ? OR p.formulation LIKE ? OR p.rack LIKE ?)`);
      params.push(pat, pat, pat, pat, pat, '%' + search + '%', pat);
    }
    if (qName !== '') { where.push('p.name LIKE ?'); params.push(qName + '%'); }
    if (qBrand !== '') { where.push('br.name LIKE ?'); params.push(qBrand + '%'); }
    if (qSupplier !== '') {
      where.push(`(s.name LIKE ? OR EXISTS (SELECT 1 FROM product_suppliers ps JOIN suppliers sx ON sx.id = ps.supplier_id WHERE ps.product_id = p.id AND sx.name LIKE ?))`);
      params.push(qSupplier + '%', qSupplier + '%');
    }
    if (qFormulation !== '') { where.push('p.formulation LIKE ?'); params.push('%' + qFormulation + '%'); }
    if (qBarcode !== '') { where.push('p.barcode LIKE ?'); params.push(qBarcode + '%'); }
    if (qRack !== '') { where.push('p.rack LIKE ?'); params.push(qRack + '%'); }
    if (lowStock) {
      where.push(`EXISTS (SELECT 1 FROM purchase_invoice_items pii WHERE pii.product_id = p.id) AND p.quantity IS NOT NULL AND p.quantity < p.pack_size`);
    }
    const runIndex = async (withFts) => {
      // Perf Batch 5: FTS5 candidate narrowing for the free-text
      // search only; every original LIKE leg, filter, ordering and
      // pagination stay exactly as built above.
      const clauses = withFts ? [productFts.CANDIDATE_SQL, ...where] : where;
      const clauseParams = withFts ? [productFts.ftsPhrase(search), ...params] : params;
      const whereSql = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
      const [[cnt]] = await pool.query(
        `SELECT COUNT(*) AS n FROM products p ${PRODUCT_JOINS}${whereSql}`, clauseParams);
      const [rows] = await pool.query(
        `SELECT p.id, p.product_code, p.barcode, p.name, p.formulation, p.rack, p.storage_location_id, p.image,
                p.category_id, p.brand_id, p.supplier_id, p.quantity, p.pack_size, p.drug_schedule, p.default_dosage, p.requires_cold_chain,
                p.tax_gst_rate, p.tax_further_rate, p.tax_adv_rate, p.tax_fed_rate, p.tax_wht_rate, p.tax_gst_claimable${PRODUCT_EXTRA}
         FROM products p ${PRODUCT_JOINS}${whereSql}
         ORDER BY p.id DESC LIMIT ? OFFSET ?`,
        [...clauseParams, perPage, offset]
      );
      return { total: Number(cnt.n), rows };
    };
    let result = null;
    if (search !== '' && productFts.ftsEligible(search)
      && await productFts.ensureProductFts(pool)) {
      try {
        result = await runIndex(true);
      } catch (_) {
        productFts.noteFtsError();
        result = null;
      }
    }
    if (!result) result = await runIndex(false);
    res.json(paginate(req, result.total, result.rows.map(nestProduct), perPage, page));
  } catch (e) { next(e); }
});

// POST /api/products
router.post('/', requirePerm('product.create'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const data = validateBody(req, res, {
      product_code: 'required|string', name: 'required|string', pack_size: 'required|integer',
      category_id: 'required|integer', brand_id: 'required|integer', supplier_id: 'required|integer',
      barcode: 'required|string', narcotic: 'required|string',
    });
    if (!data) return;
    // R14-BUG-01: per-column VARCHAR lengths (shared validator, R13-BUG-03).
    // Only `name` was checked before; product_code/barcode/rack/drug_schedule/
    // default_dosage/image/formulation all 500'd on 300 chars. `description`
    // is TEXT so the shared check correctly leaves it uncapped.
    // R15-BUG-04: TEXT caps at 65,535 — the shared validator now includes
    // TEXT at its real capacity, so description is checked here too.
    if (await checkStringLengths(res, 'products', {
      product_code: b.product_code, name: b.name, barcode: b.barcode, image: b.image,
      formulation: b.formulation, drug_schedule: b.drug_schedule, default_dosage: b.default_dosage,
      rack: b.rack, narcotic: b.narcotic, description: b.description,
      hs_code: b.hs_code, fbr_sale_type: b.fbr_sale_type, fbr_rate: b.fbr_rate, fbr_uom: b.fbr_uom,
      drug_class: b.drug_class,
      pregnancy_warning: typeof b.pregnancy_warning === 'string' ? b.pregnancy_warning : undefined,
    })) return;
    if (b.formulation && await checkStringLengths(res, 'formulations', { name: String(b.formulation).trim() })) return;
    // Uniqueness (audit 2026-12-17: trim first, and compare case-
    // insensitively — SQLite '=' is case-sensitive, MySQL ci masked it)
    for (const f of ['product_code', 'name', 'barcode']) { data[f] = String(data[f]).trim(); b[f] = data[f]; }
    if (!data.product_code || !data.name || !data.barcode) {
      const blank = ['product_code', 'name', 'barcode'].find((f) => !data[f]);
      return validationError(res, { [blank]: [`The ${blank} field is required.`] });
    }
    for (const [field, val] of [['product_code', data.product_code], ['name', data.name], ['barcode', data.barcode]]) {
      const [dup] = await pool.query(`SELECT id FROM products WHERE LOWER(TRIM(${field})) = LOWER(?) LIMIT 1`, [val]);
      if (dup.length) return validationError(res, { [field]: [`The ${field} has already been taken.`] });
    }
    // FK existence
    for (const [table, id, label] of [['categories', data.category_id, 'category_id'], ['brands', data.brand_id, 'brand_id'], ['suppliers', data.supplier_id, 'supplier_id']]) {
      const [r] = await pool.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [id]);
      if (!r.length) return validationError(res, { [label]: ['The selected ' + label + ' is invalid.'] });
    }
    if (data.narcotic !== 'yes' && data.narcotic !== 'no') {
      return validationError(res, { narcotic: ['The selected narcotic is invalid.'] });
    }
    for (const [fkField, fkTable] of [['category_id', 'categories'], ['brand_id', 'brands'], ['supplier_id', 'suppliers']]) {
      const [[fkRow]] = await pool.query(`SELECT id FROM ${fkTable} WHERE id = ? LIMIT 1`, [data[fkField]]);
      if (!fkRow) {
        return validationError(res, { [fkField]: [`The selected ${fkField.replace('_', ' ')} is invalid.`] });
      }
    }
    if (b.storage_location_id !== undefined && b.storage_location_id !== null && b.storage_location_id !== '') {
      const [[slRow]] = await pool.query('SELECT id FROM storage_locations WHERE id = ? LIMIT 1', [b.storage_location_id]);
      if (!slRow) {
        return validationError(res, { storage_location_id: ['The selected storage location is invalid.'] });
      }
    }
    // SWEEP2-A1-BUG-09: range-check pack_size / quantity / prices.
    if (validateProductRanges(res, b, data)) return;
    // Per-item purchase tax profile: rates 0-100, claimable boolean.
    let taxProfile;
    try { taxProfile = purchaseTax.normalizeProductTaxProfile(b); }
    catch (e) { if (e.status && e.body) return res.status(e.status).json(e.body); throw e; }
    // Narcotic / drug-schedule sync (mirrors .NET ProductForm).
    if (b.drug_schedule === 'narcotic') b.narcotic = 'yes';
    else if (data.narcotic === 'yes' && !b.drug_schedule) b.drug_schedule = 'narcotic';
    const fields = ['product_code', 'name', 'image', 'formulation', 'description', 'pack_size', 'quantity',
      'pack_purchase_price', 'pack_sale_price', 'unit_purchase_price', 'unit_sale_price',
      'whole_sale_pack_price', 'whole_sale_unit_price', 'whole_sale_margin', 'avg_price', 'margin',
      'narcotic', 'drug_schedule', 'default_dosage', 'requires_cold_chain', 'max_discount', 'expiry_warning_days', 'category_id', 'brand_id', 'supplier_id',
      'rack', 'storage_location_id', 'barcode',
      // FBR Digital Invoicing item fields (blank/null = shop default).
      'hs_code', 'fbr_sale_type', 'fbr_rate', 'fbr_uom',
      // Gap #6 clinical-check fields.
      'drug_class', 'pregnancy_warning', 'min_age_years', 'max_age_years',
      // Per-item purchase tax profile (defaults for purchase rows).
      'tax_gst_rate', 'tax_further_rate', 'tax_adv_rate', 'tax_fed_rate',
      'tax_wht_rate', 'tax_gst_claimable'];
    const vals = fields.map((f) => (b[f] === undefined || b[f] === '' ? null : b[f]));
    for (const f of purchaseTax.PRODUCT_TAX_FIELDS) vals[fields.indexOf(f)] = taxProfile[f];
    vals[fields.indexOf('requires_cold_chain')] = b.requires_cold_chain ? 1 : 0;
    if (b.pregnancy_warning !== undefined) {
      vals[fields.indexOf('pregnancy_warning')] = normalizePregnancyWarning(b.pregnancy_warning);
    }
    // Default storage location
    if (!vals[fields.indexOf('storage_location_id')]) {
      const [sl] = await pool.query('SELECT id FROM storage_locations WHERE is_default = 1 LIMIT 1');
      if (sl.length) vals[fields.indexOf('storage_location_id')] = sl[0].id;
      else {
        const [sl2] = await pool.query('SELECT id FROM storage_locations ORDER BY id LIMIT 1');
        if (sl2.length) vals[fields.indexOf('storage_location_id')] = sl2[0].id;
      }
    }
    // Resolve formulation (create if new)
    if (b.formulation) {
      const norm = String(b.formulation).trim().toLowerCase();
      await pool.query(
        'INSERT INTO formulations (name, normalized_name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)',
        [String(b.formulation).trim(), norm]
      );
      vals[fields.indexOf('formulation')] = String(b.formulation).trim();
    }
    const [ins] = await pool.query(
      `INSERT INTO products (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`, vals);
    if (data.supplier_id) {
      await pool.query(
        `INSERT INTO product_suppliers (product_id, supplier_id, last_purchase_price, is_preferred)
         VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE last_purchase_price = VALUES(last_purchase_price), is_preferred = VALUES(is_preferred)`,
        [ins.insertId, data.supplier_id, b.unit_purchase_price || null]
      );
    }
    const [rows] = await pool.query('SELECT * FROM products WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});

// GET /api/products/:id
router.get('/:id', requirePerm('product.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      `SELECT p.*${PRODUCT_EXTRA} FROM products p ${PRODUCT_JOINS} WHERE p.id = ? LIMIT 1`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ message: 'Product not found' });
    const product = nestProduct(rows[0]);
    const [links] = await pool.query(
      `SELECT ps.*, s.name AS supplier_name, s.phone AS supplier_phone, s.email AS supplier_email
       FROM product_suppliers ps JOIN suppliers s ON s.id = ps.supplier_id WHERE ps.product_id = ? ORDER BY ps.is_preferred DESC, ps.id`,
      [req.params.id]
    );
    product.product_suppliers = links.map((r) => ({
      ...r, supplier: { id: r.supplier_id, name: r.supplier_name, phone: r.supplier_phone, email: r.supplier_email },
    }));
    res.json(serialize(product));
  } catch (e) { next(e); }
});

// PUT /api/products/:id
router.put('/:id', requirePerm('product.update'), async (req, res, next) => {
  try {
    const id = req.params.id;
    const [existing] = await pool.query('SELECT * FROM products WHERE id = ? LIMIT 1', [id]);
    if (!existing.length) return res.status(404).json({ message: 'Product not found' });
    const b = req.body || {};
    const data = validateBody(req, res, {
      product_code: 'required|string', name: 'required|string', pack_size: 'required|integer',
      category_id: 'required|integer', brand_id: 'required|integer', supplier_id: 'required|integer',
      barcode: 'required|string', narcotic: 'required|string',
    });
    if (!data) return;
    // R14-BUG-01: same per-column check as POST (see above).
    // R15-BUG-04: description included — TEXT caps at 65,535.
    if (await checkStringLengths(res, 'products', {
      product_code: b.product_code, name: b.name, barcode: b.barcode, image: b.image,
      formulation: b.formulation, drug_schedule: b.drug_schedule, default_dosage: b.default_dosage,
      rack: b.rack, narcotic: b.narcotic, description: b.description,
      hs_code: b.hs_code, fbr_sale_type: b.fbr_sale_type, fbr_rate: b.fbr_rate, fbr_uom: b.fbr_uom,
      drug_class: b.drug_class,
      pregnancy_warning: typeof b.pregnancy_warning === 'string' ? b.pregnancy_warning : undefined,
    })) return;
    if (b.formulation && await checkStringLengths(res, 'formulations', { name: String(b.formulation).trim() })) return;
    for (const f of ['product_code', 'name', 'barcode']) { data[f] = String(data[f]).trim(); b[f] = data[f]; }
    if (!data.product_code || !data.name || !data.barcode) {
      const blank = ['product_code', 'name', 'barcode'].find((f) => !data[f]);
      return validationError(res, { [blank]: [`The ${blank} field is required.`] });
    }
    for (const [field, val] of [['product_code', data.product_code], ['name', data.name], ['barcode', data.barcode]]) {
      const [dup] = await pool.query(`SELECT id FROM products WHERE LOWER(TRIM(${field})) = LOWER(?) AND id != ? LIMIT 1`, [val, id]);
      if (dup.length) return validationError(res, { [field]: [`The ${field} has already been taken.`] });
    }
    if (data.narcotic !== 'yes' && data.narcotic !== 'no') {
      return validationError(res, { narcotic: ['The selected narcotic is invalid.'] });
    }
    for (const [fkField, fkTable] of [['category_id', 'categories'], ['brand_id', 'brands'], ['supplier_id', 'suppliers']]) {
      const [[fkRow]] = await pool.query(`SELECT id FROM ${fkTable} WHERE id = ? LIMIT 1`, [data[fkField]]);
      if (!fkRow) {
        return validationError(res, { [fkField]: [`The selected ${fkField.replace('_', ' ')} is invalid.`] });
      }
    }
    if (b.storage_location_id !== undefined && b.storage_location_id !== null && b.storage_location_id !== '') {
      const [[slRow]] = await pool.query('SELECT id FROM storage_locations WHERE id = ? LIMIT 1', [b.storage_location_id]);
      if (!slRow) {
        return validationError(res, { storage_location_id: ['The selected storage location is invalid.'] });
      }
    }
    // SWEEP2-A1-BUG-09: same range checks as POST.
    if (validateProductRanges(res, b, data)) return;
    // Per-item purchase tax profile: omitted fields keep the stored
    // profile (same preserve-on-omit contract as the other fields).
    let taxProfile;
    try { taxProfile = purchaseTax.normalizeProductTaxProfile(b, existing[0]); }
    catch (e) { if (e.status && e.body) return res.status(e.status).json(e.body); throw e; }
    // Narcotic / drug-schedule sync (mirrors .NET ProductForm).
    if (b.drug_schedule === 'narcotic') b.narcotic = 'yes';
    else if (data.narcotic === 'yes' && !b.drug_schedule) b.drug_schedule = 'narcotic';
    const fields = ['product_code', 'name', 'image', 'formulation', 'description', 'pack_size', 'quantity',
      'pack_purchase_price', 'pack_sale_price', 'unit_purchase_price', 'unit_sale_price',
      'whole_sale_pack_price', 'whole_sale_unit_price', 'whole_sale_margin', 'avg_price', 'margin',
      'narcotic', 'drug_schedule', 'default_dosage', 'requires_cold_chain', 'max_discount', 'expiry_warning_days', 'category_id', 'brand_id', 'supplier_id',
      'rack', 'storage_location_id', 'barcode',
      // FBR Digital Invoicing item fields (blank/null = shop default).
      'hs_code', 'fbr_sale_type', 'fbr_rate', 'fbr_uom',
      // Gap #6 clinical-check fields.
      'drug_class', 'pregnancy_warning', 'min_age_years', 'max_age_years',
      // Per-item purchase tax profile (defaults for purchase rows).
      'tax_gst_rate', 'tax_further_rate', 'tax_adv_rate', 'tax_fed_rate',
      'tax_wht_rate', 'tax_gst_claimable'];
    const vals = fields.map((f) => (b[f] === undefined ? existing[0][f] : (b[f] === '' ? null : b[f])));
    for (const f of purchaseTax.PRODUCT_TAX_FIELDS) vals[fields.indexOf(f)] = taxProfile[f];
    if (b.pregnancy_warning !== undefined) {
      vals[fields.indexOf('pregnancy_warning')] = normalizePregnancyWarning(b.pregnancy_warning);
    }
    if (b.formulation) {
      const norm = String(b.formulation).trim().toLowerCase();
      await pool.query(
        'INSERT INTO formulations (name, normalized_name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)',
        [String(b.formulation).trim(), norm]
      );
      vals[fields.indexOf('formulation')] = String(b.formulation).trim();
    }
    const sets = fields.map((f) => `${f} = ?`).join(', ');
    await pool.query(`UPDATE products SET ${sets} WHERE id = ?`, [...vals, id]);
    if (data.supplier_id) {
      await pool.query(
        `INSERT INTO product_suppliers (product_id, supplier_id, last_purchase_price, is_preferred)
         VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE last_purchase_price = VALUES(last_purchase_price), is_preferred = VALUES(is_preferred)`,
        [id, data.supplier_id, b.unit_purchase_price || null]
      );
    }
    const [rows] = await pool.query('SELECT * FROM products WHERE id = ? LIMIT 1', [id]);
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});

// DELETE /api/products/:id
router.delete('/:id', requirePerm('product.delete'), async (req, res, next) => {
  try {
    const id = req.params.id;
    const [rows] = await pool.query('SELECT * FROM products WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Product not found' });
    const p = rows[0];
    if (Number(p.quantity || 0) > 0) {
      return res.status(422).json({ message: 'Cannot delete: product has on-hand quantity.' });
    }
    const refs = await productRefs(id);
    if (refs) {
      return res.status(422).json({ message: 'Product cannot be deleted because it exists in the following documents. ' + refs });
    }
    const [[b]] = await pool.query('SELECT COUNT(*) AS n, COALESCE(SUM(quantity), 0) AS qty FROM batches WHERE product_id = ?', [id]);
    if (Number(b.qty) > 0) {
      return res.status(422).json({ message: 'Cannot delete: product has stocked batch records.' });
    }
    if (Number(b.n) > 0) {
      await pool.query('DELETE FROM batches WHERE product_id = ? AND quantity <= 0', [id]);
    }
    await pool.query('DELETE FROM products WHERE id = ?', [id]);
    res.json({ message: 'Product deleted' });
  } catch (e) { next(e); }
});

module.exports = router;

// Barcodes — port of App\Http\Controllers\BarcodeController: template CRUD,
// product search for label printing, purchase orders / purchase invoices for
// label printing, and the high-speed POS scanner lookup (incl. weight-
// embedded EAN-13 parsing and FEFO batch selection).
const express = require('express');
const { pool } = require('../db');
const { validationError, serialize, todayStr } = require('../helpers');
const { authMiddleware, requirePerm, can } = require('../auth');
const { resolvePrintGeometry } = require('../services/printGeometry');

const router = express.Router();
router.use(authMiddleware);

const TEMPLATE_FIELDS = ['name', 'paper_type', 'width_mm', 'height_mm', 'orientation',
  'columns', 'rows', 'gap_x_mm', 'gap_y_mm', 'margin_top_mm', 'margin_left_mm',
  'margin_right_mm', 'margin_bottom_mm', 'layout_options', 'is_default'];

// Print geometry (schema v2) for a label template. Roll = die-cut label
// is the physical paper (exact W x H @page, content = label minus its
// margins); sheet = A4 with the template margins as body padding. The
// client label document mirrors this in utils/printGeometry.js.
function templateGeometry(row) {
  if (!row) return null;
  const w = Number(row.width_mm) || 50;
  const h = Number(row.height_mm) || 30;
  const ml = Number(row.margin_left_mm) || 0;
  const mr = Number(row.margin_right_mm) || 0;
  if (row.paper_type === 'sheet') {
    const g = resolvePrintGeometry({}, { paper: 'a4', template: 'barcode-label-sheet' });
    return { ...g, pageCss: '@page{size:A4 portrait;margin:0;}' };
  }
  const content = Math.max(10, Math.round((w - ml - mr) * 100) / 100);
  const effective = { paperWidthMm: w, printableWidthMm: content, contentWidthMm: content, leftOffsetMm: ml };
  return {
    schemaVersion: 2, paper: 'thermal', template: 'barcode-label', isThermal: true,
    requested: { paperWidthMm: w, printableWidthMm: content, leftOffsetMm: ml, device: null },
    effective, warnings: [],
    paperWidthMm: w, printableWidthMm: content, contentWidthMm: content, leftOffsetMm: ml,
    widthCss: `${content}mm`, pageCss: `@page{size:${w}mm ${h}mm;margin:0;}`,
    margins: { top: Number(row.margin_top_mm) || 0, right: mr, bottom: Number(row.margin_bottom_mm) || 0, left: ml },
    fontScale: 100, scaleMode: 'noscale', contrastCss: '', showLogo: true,
  };
}

function parseTemplate(row) {
  if (!row) return null;
  const out = { ...row };
  if (typeof out.layout_options === 'string') {
    try { out.layout_options = JSON.parse(out.layout_options); } catch { out.layout_options = null; }
  }
  out.is_default = Boolean(out.is_default);
  out.print_geometry = templateGeometry(row);
  return out;
}

function validateTemplate(data, partial) {
  const errors = {};
  const req = (f) => !partial || data[f] !== undefined;
  if (req('name') && (!data.name || String(data.name).trim() === '' || String(data.name).length > 100)) {
    errors.name = ['The name field is required and must not be greater than 100 characters.'];
  }
  if (req('paper_type') && !['roll', 'sheet'].includes(data.paper_type)) errors.paper_type = ['The selected paper type is invalid.'];
  const num = (f, min, max) => {
    if (data[f] === undefined || data[f] === null) return;
    const n = Number(data[f]);
    if (Number.isNaN(n) || n < min || n > max) errors[f] = [`The ${f} must be between ${min} and ${max}.`];
  };
  if (req('width_mm')) num('width_mm', 15, 300);
  if (req('height_mm')) num('height_mm', 10, 300);
  if (req('orientation') && !['landscape', 'portrait'].includes(data.orientation)) errors.orientation = ['The selected orientation is invalid.'];
  const int = (f, min, max) => {
    if (data[f] === undefined || data[f] === null) return;
    const n = Number(data[f]);
    if (!Number.isInteger(n) || n < min || n > max) errors[f] = [`The ${f} must be between ${min} and ${max}.`];
  };
  int('columns', 1, 10);
  int('rows', 1, 50);
  num('gap_x_mm', 0, 50);
  num('gap_y_mm', 0, 50);
  num('margin_top_mm', 0, 50);
  num('margin_left_mm', 0, 50);
  num('margin_right_mm', 0, 50);
  num('margin_bottom_mm', 0, 50);
  if (req('width_mm') && (data.width_mm === undefined || data.width_mm === null || data.width_mm === '')) errors.width_mm = ['The width mm field is required.'];
  if (req('height_mm') && (data.height_mm === undefined || data.height_mm === null || data.height_mm === '')) errors.height_mm = ['The height mm field is required.'];
  return errors;
}

function templatePayload(data) {
  const out = {};
  for (const f of TEMPLATE_FIELDS) {
    if (data[f] === undefined) continue;
    if (f === 'layout_options') out[f] = data[f] === null ? null : JSON.stringify(data[f]);
    else if (f === 'is_default') out[f] = data[f] ? 1 : 0;
    else out[f] = data[f];
  }
  return out;
}

async function storeInfo() {
  const [rows] = await pool.query('SELECT * FROM settings ORDER BY id LIMIT 1');
  const s = rows[0] || {};
  return {
    store_name: s.store_name ?? 'Karobar Pharmacy',
    phone_number: s.phone_number ?? '',
    currency_symbol: s.currency_symbol ?? 'Rs.',
    currency_position: s.currency_position ?? 'before',
    currency_decimal_places: Number(s.currency_decimal_places ?? 2),
  };
}

// GET /api/barcodes/templates
router.get('/barcodes/templates', requirePerm('barcode.view', 'barcode.print'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM barcode_templates ORDER BY is_default DESC, id ASC');
    res.json({ templates: rows.map(parseTemplate), store_info: await storeInfo() });
  } catch (e) { next(e); }
});

// POST /api/barcodes/templates
router.post('/barcodes/templates', requirePerm('barcode.create', 'barcode.update'), async (req, res, next) => {
  try {
    const errors = validateTemplate(req.body || {}, false);
    if (Object.keys(errors).length) return validationError(res, errors);
    const payload = templatePayload(req.body);
    if (payload.is_default) await pool.query('UPDATE barcode_templates SET is_default = 0 WHERE is_default = 1');
    const [ins] = await pool.query(
      `INSERT INTO barcode_templates
         (name, paper_type, width_mm, height_mm, orientation, \`columns\`, \`rows\`, gap_x_mm, gap_y_mm,
          margin_top_mm, margin_left_mm, margin_right_mm, margin_bottom_mm, layout_options, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [payload.name, payload.paper_type ?? 'roll', payload.width_mm, payload.height_mm,
       payload.orientation ?? 'landscape', payload.columns ?? 1, payload.rows ?? 1,
       payload.gap_x_mm ?? 0, payload.gap_y_mm ?? 0, payload.margin_top_mm ?? 0,
       payload.margin_left_mm ?? 0, payload.margin_right_mm ?? 0, payload.margin_bottom_mm ?? 0,
       payload.layout_options ?? null, payload.is_default ? 1 : 0]);
    const [rows] = await pool.query('SELECT * FROM barcode_templates WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json({ message: 'Template saved successfully', template: parseTemplate(rows[0]) });
  } catch (e) { next(e); }
});

// PUT /api/barcodes/templates/:id
router.put('/barcodes/templates/:id', requirePerm('barcode.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM barcode_templates WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const errors = validateTemplate(req.body || {}, true);
    if (Object.keys(errors).length) return validationError(res, errors);
    const payload = templatePayload(req.body);
    if (payload.is_default) {
      await pool.query('UPDATE barcode_templates SET is_default = 0 WHERE is_default = 1 AND id != ?', [req.params.id]);
    }
    const sets = Object.keys(payload).map((k) => (k === 'columns' || k === 'rows' ? `\`${k}\`` : k) + ' = ?').join(', ');
    if (sets) await pool.query(`UPDATE barcode_templates SET ${sets} WHERE id = ?`, [...Object.values(payload), req.params.id]);
    const [fresh] = await pool.query('SELECT * FROM barcode_templates WHERE id = ? LIMIT 1', [req.params.id]);
    res.json({ message: 'Template updated successfully', template: parseTemplate(fresh[0]) });
  } catch (e) { next(e); }
});

// DELETE /api/barcodes/templates/:id
router.delete('/barcodes/templates/:id', requirePerm('barcode.delete'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM barcode_templates WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM barcode_templates');
    if (Number(n) <= 1) return res.status(422).json({ message: 'Cannot delete the only remaining template' });
    const wasDefault = Boolean(rows[0].is_default);
    await pool.query('DELETE FROM barcode_templates WHERE id = ?', [req.params.id]);
    if (wasDefault) {
      const [first] = await pool.query('SELECT id FROM barcode_templates ORDER BY id LIMIT 1');
      if (first.length) await pool.query('UPDATE barcode_templates SET is_default = 1 WHERE id = ?', [first[0].id]);
    }
    res.json({ message: 'Template deleted successfully' });
  } catch (e) { next(e); }
});

// GET /api/barcodes/products-search
router.get('/barcodes/products-search', requirePerm('barcode.view', 'barcode.print'), async (req, res, next) => {
  try {
    const search = String(req.query.search || req.query.q || '').trim();
    const categoryId = req.query.category_id;
    const productIds = req.query.product_ids;
    const where = [];
    const params = [];
    if (productIds) {
      const ids = (Array.isArray(productIds) ? productIds : String(productIds).split(','))
        .map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0);
      if (ids.length) { where.push(`p.id IN (${ids.map(() => '?').join(',')})`); params.push(...ids); }
    } else if (search !== '') {
      const like = `%${search}%`;
      where.push('(p.name LIKE ? OR p.barcode LIKE ? OR p.product_code LIKE ? OR p.formulation LIKE ? OR p.rack LIKE ?)');
      params.push(like, like, like, like, like);
    } else if (categoryId) {
      where.push('p.category_id = ?');
      params.push(categoryId);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [rows] = await pool.query(
      `SELECT p.id, p.product_code, p.name, p.formulation, p.rack, p.barcode, p.unit_sale_price,
              p.whole_sale_unit_price, p.quantity, p.pack_size, p.category_id, p.brand_id
       FROM products p${whereSql} LIMIT 50`, params);
    const ids = rows.map((r) => r.id);
    let batchesByProduct = new Map();
    if (ids.length) {
      const [batches] = await pool.query(
        `SELECT * FROM batches WHERE product_id IN (${ids.map(() => '?').join(',')}) ORDER BY expiry_date ASC, id ASC`, ids);
      for (const b of batches) {
        if (!batchesByProduct.has(Number(b.product_id))) batchesByProduct.set(Number(b.product_id), []);
        batchesByProduct.get(Number(b.product_id)).push(b);
      }
    }
    res.json({
      products: rows.map((p) => ({ ...p, batches: batchesByProduct.get(Number(p.id)) || [] })),
    });
  } catch (e) { next(e); }
});

async function loadProductWithRelations(productId) {
  const [rows] = await pool.query(
    `SELECT p.id, p.name, p.product_code, p.barcode, p.unit_sale_price, p.whole_sale_unit_price,
            p.quantity, p.pack_size, p.brand_id, p.supplier_id,
            b.id AS b_id, b.name AS b_name, s.id AS s_id, s.name AS s_name
     FROM products p LEFT JOIN brands b ON b.id = p.brand_id LEFT JOIN suppliers s ON s.id = p.supplier_id
     WHERE p.id = ? LIMIT 1`, [productId]);
  if (!rows.length) return null;
  const p = rows[0];
  const [batches] = await pool.query('SELECT * FROM batches WHERE product_id = ? ORDER BY expiry_date ASC, id ASC', [productId]);
  return {
    ...p,
    brand: p.b_id ? { id: p.b_id, name: p.b_name } : null,
    supplier: p.s_id ? { id: p.s_id, name: p.s_name } : null,
    batches,
    b_id: undefined, b_name: undefined, s_id: undefined, s_name: undefined,
  };
}

// GET /api/barcodes/purchase-orders
router.get('/barcodes/purchase-orders', requirePerm('barcode.view', 'barcode.print'), async (req, res, next) => {
  try {
    const canViewCosts = can(req.user, 'purchase-order.view');
    const loadOne = async (id) => {
      const [rows] = await pool.query(
        `SELECT po.*, s.id AS s_id, s.name AS s_name,
                (SELECT COUNT(*) FROM purchase_order_items i WHERE i.purchase_order_id = po.id) AS items_count,
                (SELECT COALESCE(SUM(i.ordered_quantity), 0) FROM purchase_order_items i WHERE i.purchase_order_id = po.id) AS items_ordered_quantity_sum
         FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id WHERE po.id = ? LIMIT 1`, [id]);
      if (!rows.length) return null;
      const po = rows[0];
      const [items] = await pool.query(
        'SELECT * FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY id', [id]);
      po.supplier = po.s_id ? { id: po.s_id, name: po.s_name } : null;
      po.items = [];
      for (const it of items) {
        po.items.push({ ...it, product: await loadProductWithRelations(it.product_id) });
      }
      delete po.s_id; delete po.s_name;
      if (!canViewCosts) {
        delete po.subtotal; delete po.tax; delete po.total; delete po.total_amount;
        for (const it of po.items) {
          delete it.unit_price; delete it.pack_purchase_price; delete it.unit_purchase_price;
          delete it.line_total; delete it.total;
        }
      }
      return po;
    };
    if (req.query.id) {
      const po = await loadOne(req.query.id);
      if (!po) return res.status(404).json({ message: 'Purchase order not found' });
      return res.json({ purchase_order: serialize(po) });
    }
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 50, 100));
    const where = [];
    const params = [];
    if (req.query.supplier_id) { where.push('po.supplier_id = ?'); params.push(req.query.supplier_id); }
    if (req.query.brand_id) {
      where.push(`EXISTS (SELECT 1 FROM purchase_order_items i JOIN products p ON p.id = i.product_id
                  WHERE i.purchase_order_id = po.id AND p.brand_id = ?)`);
      params.push(req.query.brand_id);
    }
    if (String(req.query.search || '').trim() !== '') {
      const like = `%${String(req.query.search).trim()}%`;
      where.push(`(po.reference LIKE ? OR po.id LIKE ? OR EXISTS (SELECT 1 FROM suppliers s WHERE s.id = po.supplier_id AND s.name LIKE ?))`);
      params.push(like, like, like);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [rows] = await pool.query(
      `SELECT po.id FROM purchase_orders po${whereSql} ORDER BY po.id DESC LIMIT ?`, [...params, limit]);
    const orders = [];
    for (const r of rows) orders.push(await loadOne(r.id));
    res.json({ purchase_orders: serialize(orders) });
  } catch (e) { next(e); }
});

// GET /api/barcodes/purchase-invoices
router.get('/barcodes/purchase-invoices', requirePerm('barcode.view', 'barcode.print'), async (req, res, next) => {
  try {
    const canViewCosts = can(req.user, 'purchase-invoice.view');
    const loadOne = async (id) => {
      const [rows] = await pool.query(
        `SELECT pi.*, s.id AS s_id, s.name AS s_name,
                (SELECT COUNT(*) FROM purchase_invoice_items i WHERE i.purchase_invoice_id = pi.id) AS items_count,
                (SELECT COALESCE(SUM(i.quantity), 0) FROM purchase_invoice_items i WHERE i.purchase_invoice_id = pi.id) AS items_quantity_sum
         FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id WHERE pi.id = ? LIMIT 1`, [id]);
      if (!rows.length) return null;
      const pi = rows[0];
      const [items] = await pool.query(
        'SELECT * FROM purchase_invoice_items WHERE purchase_invoice_id = ? ORDER BY id', [id]);
      pi.supplier = pi.s_id ? { id: pi.s_id, name: pi.s_name } : null;
      pi.items = [];
      for (const it of items) {
        pi.items.push({ ...it, product: await loadProductWithRelations(it.product_id) });
      }
      delete pi.s_id; delete pi.s_name;
      if (!canViewCosts) {
        delete pi.total_amount; delete pi.total_paid; delete pi.tax_amount; delete pi.discount_amount;
        for (const it of pi.items) {
          delete it.pack_purchase_price; delete it.unit_purchase_price; delete it.sub_total;
          delete it.item_discount_percentage; delete it.margin;
        }
      }
      return pi;
    };
    if (req.query.id) {
      const pi = await loadOne(req.query.id);
      if (!pi) return res.status(404).json({ message: 'Purchase invoice not found' });
      return res.json({ purchase_invoice: serialize(pi) });
    }
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 50, 100));
    const where = ["(pi.status IS NULL OR pi.status != 'reversed')"];
    const params = [];
    if (req.query.supplier_id) { where.push('pi.supplier_id = ?'); params.push(req.query.supplier_id); }
    if (req.query.brand_id) {
      where.push(`EXISTS (SELECT 1 FROM purchase_invoice_items i JOIN products p ON p.id = i.product_id
                  WHERE i.purchase_invoice_id = pi.id AND p.brand_id = ?)`);
      params.push(req.query.brand_id);
    }
    if (String(req.query.search || '').trim() !== '') {
      const like = `%${String(req.query.search).trim()}%`;
      where.push(`(pi.posted_number LIKE ? OR pi.invoice_number LIKE ? OR EXISTS (SELECT 1 FROM suppliers s WHERE s.id = pi.supplier_id AND s.name LIKE ?))`);
      params.push(like, like, like);
    }
    const [rows] = await pool.query(
      `SELECT pi.id FROM purchase_invoices pi WHERE ${where.join(' AND ')} ORDER BY pi.id DESC LIMIT ?`,
      [...params, limit]);
    const invoices = [];
    for (const r of rows) invoices.push(await loadOne(r.id));
    res.json({ purchase_invoices: serialize(invoices) });
  } catch (e) { next(e); }
});

// GET /api/barcodes/scan
router.get('/barcodes/scan', requirePerm('barcode-pos.view', 'barcode-pos.create'), async (req, res, next) => {
  try {
    const code = String(req.query.barcode ?? req.query.code ?? '').trim();
    const productId = req.query.product_id;
    if (!productId && code === '') {
      return res.status(422).json({ found: false, message: 'Please provide a barcode, product code, or product ID' });
    }
    const today = todayStr();
    const loadProduct = async (whereSql, params) => {
      const [rows] = await pool.query(
        `SELECT p.*, b.id AS b_id, b.name AS b_name, c.id AS c_id, c.name AS c_name
         FROM products p LEFT JOIN brands b ON b.id = p.brand_id LEFT JOIN categories c ON c.id = p.category_id
         WHERE ${whereSql} LIMIT 1`, params);
      if (!rows.length) return null;
      const p = rows[0];
      const [batches] = await pool.query(
        `SELECT * FROM batches WHERE product_id = ?
         ORDER BY CASE WHEN expiry_date IS NOT NULL AND expiry_date >= ? THEN 0 ELSE 1 END,
                  expiry_date ASC, id ASC`, [p.id, today]);
      return {
        ...p,
        brand: p.b_id ? { id: p.b_id, name: p.b_name } : null,
        category: p.c_id ? { id: p.c_id, name: p.c_name } : null,
        batches,
        b_id: undefined, b_name: undefined, c_id: undefined, c_name: undefined,
      };
    };
    let product = null;
    let isWeightBarcode = false;
    let parsedQuantity = 1;
    let parsedWeightGrams = null;
    if (productId) {
      product = await loadProduct('p.id = ?', [productId]);
    } else {
      product = await loadProduct('(p.barcode = ? OR p.product_code = ?)', [code, code]);
      // Weight-embedded EAN-13 (prefixes 20-29: 2P IIIII WWWWW C).
      if (!product) {
        const m = code.match(/^(2[0-9])(\d{5})(\d{5})(\d)$/);
        if (m) {
          const prefix = m[1];
          const plu = m[2];
          const weightRaw = parseInt(m[3], 10);
          const pluStripped = plu.replace(/^0+/, '') || '0';
          const candidates = [...new Set([
            plu, pluStripped,
            `PRD-${pluStripped.padStart(4, '0')}`,
            `PRD-${plu}`,
            prefix + plu,
          ])];
          const placeholders = candidates.map(() => '?').join(',');
          product = await loadProduct(
            `(p.barcode IN (${placeholders}) OR p.product_code IN (${placeholders}))`,
            [...candidates, ...candidates]);
          if (product) {
            isWeightBarcode = true;
            parsedWeightGrams = weightRaw;
            parsedQuantity = weightRaw > 0 ? Math.round((weightRaw / 1000) * 1000) / 1000 : 1;
          }
        }
      }
    }
    if (!product) {
      const identifier = productId ? `ID '${productId}'` : `barcode '${code}'`;
      return res.status(404).json({ found: false, barcode: code, message: `Product with ${identifier} not found` });
    }
    const defUnitSale = Number(product.unit_sale_price || 0);
    const defPackSale = Number(product.pack_sale_price || 0);
    const defWsUnit = Number(product.whole_sale_unit_price || 0);
    const defWsPack = Number(product.whole_sale_pack_price || 0);
    const defUnitCost = Number(product.unit_purchase_price || 0);
    const formatBatch = (b, isFefo = false) => ({
      id: b.id,
      batch_number: b.batch_number,
      expiry_date: b.expiry_date,
      quantity: Number(b.quantity || 0),
      is_expired: Boolean(b.expiry_date && String(b.expiry_date).slice(0, 10) < today),
      is_fefo: isFefo,
      unit_sale_price: b.unit_sale_price !== null && Number(b.unit_sale_price) > 0 ? Number(b.unit_sale_price) : defUnitSale,
      pack_sale_price: b.pack_sale_price !== null && Number(b.pack_sale_price) > 0 ? Number(b.pack_sale_price) : defPackSale,
      whole_sale_unit_price: b.whole_sale_unit_price !== null && Number(b.whole_sale_unit_price) > 0 ? Number(b.whole_sale_unit_price) : defWsUnit,
      whole_sale_pack_price: b.whole_sale_pack_price !== null && Number(b.whole_sale_pack_price) > 0 ? Number(b.whole_sale_pack_price) : defWsPack,
      unit_purchase_price: b.unit_purchase_price !== null && Number(b.unit_purchase_price) > 0 ? Number(b.unit_purchase_price) : defUnitCost,
    });
    const batches = product.batches || [];
    const fefoBatch = batches.find((b) =>
      (!b.expiry_date || String(b.expiry_date).slice(0, 10) >= today) && Number(b.quantity || 0) > 0);
    const totalProductQty = Number(product.quantity || 0);
    const totalBatchedQty = batches.reduce((s, b) => s + Number(b.quantity || 0), 0);
    const unbatchedQty = Math.max(0, totalProductQty - totalBatchedQty);
    let selectedBatch = null;
    if (fefoBatch) selectedBatch = formatBatch(fefoBatch, true);
    else if (unbatchedQty > 0 || batches.length === 0) {
      selectedBatch = {
        id: null, batch_number: '', expiry_date: null, quantity: unbatchedQty,
        is_expired: false, is_unbatched: true,
        unit_sale_price: defUnitSale, pack_sale_price: defPackSale,
        whole_sale_unit_price: defWsUnit, whole_sale_pack_price: defWsPack,
        unit_purchase_price: defUnitCost,
      };
    } else if (batches.length) selectedBatch = formatBatch(batches[0], false);
    const effectiveUnitSale = (selectedBatch && selectedBatch.unit_sale_price > 0)
      ? Number(selectedBatch.unit_sale_price) : defUnitSale;
    res.json({
      found: true,
      is_weight_barcode: isWeightBarcode,
      parsed_quantity: parsedQuantity,
      weight_grams: parsedWeightGrams,
      product: {
        id: product.id,
        name: product.name,
        product_code: product.product_code,
        barcode: product.barcode,
        formulation: product.formulation,
        rack: product.rack,
        pack_size: Number(product.pack_size ?? 1),
        unit_sale_price: effectiveUnitSale,
        product_unit_sale_price: defUnitSale,
        whole_sale_unit_price: defWsUnit,
        quantity: totalProductQty,
        max_discount: Number(product.max_discount ?? 100),
        is_narcotic: Boolean(product.is_narcotic || product.narcotic === 'yes'),
        brand: product.brand,
        category: product.category,
        unassigned_quantity: unbatchedQty,
        is_weight_barcode: isWeightBarcode,
        parsed_quantity: parsedQuantity,
        weight_grams: parsedWeightGrams,
        selected_batch: selectedBatch,
        batches: batches.map((b) => formatBatch(b, fefoBatch ? b.id === fefoBatch.id : false)),
      },
    });
  } catch (e) { next(e); }
});

module.exports = router;

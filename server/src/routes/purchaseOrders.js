// Purchase Orders — port of App\Http\Controllers\PurchaseOrderController.
//
// NOTES / deltas vs Laravel:
// - `receive` in Laravel is DRAFT-ONLY: it returns a prefilled purchase-invoice
//   draft (receipt_key + remaining items) and moves no stock; stock moves when
//   the draft is saved as a Purchase Invoice (already ported in
//   routes/purchaseInvoices.js via purchase_order_id + receipt_key).
//   This port keeps that draft mode as the default (no `items` in the body).
//   It ALSO accepts an `items` array to perform the receipt directly: it
//   records the receipt as a real debit Purchase Invoice linked by
//   purchase_order_id + receipt_key (the same record the Laravel frontend
//   creates after fetching the draft), applies stock via applyPurchaseChanges
//   and syncs the order status per PurchaseOrderReceiving::sync, so a receipt
//   can be executed standalone and remaining/received quantities stay
//   consistent. The direct mode is used by the Phase 3 verification harness.
// - `supplier-sort-order` reads `supplier_product_positions`; that table does
//   not exist in this DB, so it returns an empty order (items keep their
//   saved order) until the table is added.
const express = require('express');
const crypto = require('crypto');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm, can } = require('../auth');
const { signedUrl, requireSignedOrBearer } = require('../services/signedUrls');
const poPrintScope = (id, q) => `print:purchase_order:${id}:type=${String(q.type||'a4').toLowerCase()==='thermal'?'thermal':'a4'}:template=${String(q.template||'standard').toLowerCase()}`;
const { currentTerminalId, emitSupplierChangedFromPo, emitProductPriceUpdates } = require('../services/actorContext');
const { vfail, calculateAndValidatePurchase } = require('../services/invoiceCalc');
const { withdraw, resolvePurchasePaymentAccount, piMethodLabel, SETTLED_NONCASH_METHODS, METHOD_TYPE_MAP } = require('../routes/accounts');
const advanceTax = require('../services/advanceTax');
const purchaseTax = require('../services/purchaseTax');
const { applyPurchaseChanges, syncProductSupplierLinks, fulfillUserDemands, bulkInsert, toNum, createSupplierInvoiceLedger } = require('../services/stock');
const companyLedger = require('../services/distributionCompanyLedger');

const router = express.Router();

router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) {
    return res.status(404).json({ message: 'Purchase order not found' });
  }
  next();
});
// Phase 0.4: signed-URL/Bearer only; unsigned/expired/tampered -> 403.
router.get('/:id/print', requireSignedOrBearer((req) => poPrintScope(req.params.id, req.query)), async (req, res, next) => {
  try {
    const order = await loadOrderWithItems(pool, Number(req.params.id));
    if (!order) return res.status(404).send('Purchase Order not found');
    const [setRows] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    const setting = setRows[0] || {};
    // Single resolution service; template resolves from Settings at
    // RENDER time unless explicitly overridden. Invalid = loud 422.
    const { resolveOrSend } = require('../services/printResolution');
    const resolvedPrint = resolveOrSend(res, setting, { paper: req.query.type, template: req.query.template });
    if (!resolvedPrint) return;
    const { paper, template } = resolvedPrint;
    const doc = {
      kind: 'purchase_order',
      title: 'PURCHASE ORDER',
      docNo: order.order_number || String(order.id),
      date: String(order.order_date || '').slice(0, 10),
      partyLabel: 'Supplier',
      partyName: order.supplier?.name || 'Supplier',
      partyPhone: order.supplier?.phone || '',
      partyAddress: order.supplier?.address || '',
      modeLabel: 'Order Status',
      modeValue: order.status || 'ordered',
      gross: Number(order.total_amount || 0),
      itemDiscount: 0,
      billDiscount: 0,
      tax: 0,
      total: Number(order.total_amount || 0),
      received: 0,
      showPay: false,
      statusText: String(order.status || '').toUpperCase(),
      remarks: order.notes || '',
      items: (order.items || []).map((it) => ({
        name: it.product_name || ('#' + it.product_id),
        code: it.product_code || '',
        barcode: it.barcode || it.product_code || '',
        qty: it.ordered_packs ?? it.ordered_quantity ?? 0,
        bonus: 0,
        price: it.pack_purchase_price ?? it.unit_purchase_price ?? 0,
        discPct: it.item_discount_percentage == null ? null : Number(it.item_discount_percentage),
        sub: it.sub_total ?? 0,
      })),
    };
    const { renderInvoiceHtml } = require('./printPreviews');
    res.type('html').send(renderInvoiceHtml({ doc, setting, template, paper, isSample: false }));
  } catch (e) { next(e); }
});

router.use(authMiddleware);

router.get('/:id/print-url', requirePerm('purchase-order.view'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT id FROM purchase_orders WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Purchase order not found' });
    // Render-time resolution: only explicit caller overrides are baked
    // into the signed URL; Settings decide paper/template at print time.
    const q = {};
    if (req.query.type) q.type = String(req.query.type).toLowerCase();
    if (req.query.template) q.template = String(req.query.template).toLowerCase();
    const qs = Object.keys(q).length ? `?${new URLSearchParams(q).toString()}` : '';
    res.json({ url: signedUrl(`${req.protocol}://${req.get('host')}/api/purchase-orders/${id}/print${qs}`,
      poPrintScope(id, q)) });
  } catch (e) { next(e); }
});

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function withTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

async function loadOrderWithItems(conn, id) {
  const [rows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const order = rows[0];
  const [sup] = await conn.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [order.supplier_id]);
  order.supplier = sup[0] || null;
  const [items] = await conn.query(
    `SELECT poi.*, p.id AS product_id, p.name AS product_name, p.product_code, p.brand_id,
            br.name AS brand_name,
            p.unit_sale_price, p.whole_sale_unit_price, p.pack_size AS product_pack_size
     FROM purchase_order_items poi JOIN products p ON p.id = poi.product_id
     LEFT JOIN brands br ON br.id = p.brand_id
     WHERE poi.purchase_order_id = ? ORDER BY poi.id`, [id]);
  // Received quantities come from purchase invoice items linked by
  // purchase_order_item_id, counting only non-reversed invoices
  // (port of PurchaseOrderReceiving::sync).
  const itemIds = items.map((i) => Number(i.id));
  const receivedByItem = new Map();
  const unlinkedByProduct = new Map();
  if (itemIds.length) {
    const [rec] = await conn.query(
      `SELECT pii.purchase_order_item_id, COALESCE(SUM(pii.unit_quantity), 0) AS received_qty,
              COALESCE(SUM(pii.unit_bonus), 0) AS received_bonus
       FROM purchase_invoice_items pii
       JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
       WHERE pi.purchase_order_id = ? AND (pi.status IS NULL OR pi.status != 'reversed')
         AND pii.purchase_order_item_id IN (${itemIds.map(() => '?').join(',')})
       GROUP BY pii.purchase_order_item_id`,
      [id, ...itemIds]);
    for (const r of rec) receivedByItem.set(Number(r.purchase_order_item_id), r);

    const [unlinked] = await conn.query(
      `SELECT pii.product_id, COALESCE(SUM(pii.unit_quantity), 0) AS received_qty,
              COALESCE(SUM(pii.unit_bonus), 0) AS received_bonus
       FROM purchase_invoice_items pii
       JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
       WHERE pi.purchase_order_id = ? AND (pi.status IS NULL OR pi.status != 'reversed')
         AND (pii.purchase_order_item_id IS NULL OR pii.purchase_order_item_id NOT IN (${itemIds.map(() => '?').join(',')}))
       GROUP BY pii.product_id`,
      [id, ...itemIds]);
    for (const u of unlinked) {
      unlinkedByProduct.set(Number(u.product_id), {
        qty: Number(u.received_qty || 0),
        bonus: Number(u.received_bonus || 0),
      });
    }
  }
  const [invRows] = await conn.query(
    'SELECT * FROM purchase_invoices WHERE purchase_order_id = ? ORDER BY id', [id]);
  order.invoices = invRows;
  order.items = items.map((it) => {
    const rec = receivedByItem.get(Number(it.id)) || { received_qty: 0, received_bonus: 0 };
    let received = Number(rec.received_qty || 0);
    let receivedBonus = Number(rec.received_bonus || 0);
    const unl = unlinkedByProduct.get(Number(it.product_id));
    if (unl && unl.qty > 0) {
      const cap = Math.max(0, Number(it.ordered_quantity) - received);
      const take = Math.min(cap, unl.qty);
      received += take;
      unl.qty -= take;
    }
    if (unl && unl.bonus > 0) {
      const capB = Math.max(0, Number(it.unit_bonus || 0) - receivedBonus);
      const takeB = Math.min(capB, unl.bonus);
      receivedBonus += takeB;
      unl.bonus -= takeB;
    }
    return {
      ...it,
      product: it.product_id ? {
        id: it.product_id, name: it.product_name, product_code: it.product_code,
        brand_id: it.brand_id, brand_name: it.brand_name || null,
        brand: it.brand_id ? { id: it.brand_id, name: it.brand_name || null } : null,
        unit_sale_price: it.unit_sale_price,
        whole_sale_unit_price: it.whole_sale_unit_price, pack_size: it.product_pack_size,
      } : null,
      received_quantity: received,
      received_bonus: receivedBonus,
      remaining_quantity: Math.max(0, Number(it.ordered_quantity) - received),
      remaining_bonus: Math.max(0, Number(it.unit_bonus || 0) - receivedBonus),
    };
  });
  return order;
}

// SupplierProductSorting::productIds — empty until the positions table exists.
async function supplierSortProductIds(conn, supplierId) {
  try {
    const [rows] = await conn.query(
      'SELECT product_id FROM supplier_product_positions WHERE supplier_id = ? ORDER BY position',
      [supplierId]);
    return rows.map((r) => Number(r.product_id));
  } catch (e) {
    if (e.code === 'ER_NO_SUCH_TABLE') return [];
    throw e;
  }
}
function sortLinesByProductIds(lines, productIds) {
  if (!productIds.length) return lines;
  const rank = new Map(productIds.map((id, i) => [id, i]));
  const offset = productIds.length;
  return [...lines]
    .map((line, idx) => [line, rank.has(Number(line.product_id)) ? rank.get(Number(line.product_id)) : offset + idx])
    .sort((a, b) => a[1] - b[1])
    .map(([line]) => line);
}

// Most recent batch (or last purchase-invoice item batch) for a product,
// mirroring the Laravel receive() prefill.
async function recentBatchForProduct(conn, productId) {
  const [batches] = await conn.query(
    `SELECT * FROM batches WHERE product_id = ? AND TRIM(batch_number) != '' ORDER BY id DESC LIMIT 1`,
    [productId]);
  if (batches.length) {
    return {
      batch_number: String(batches[0].batch_number).trim(),
      expiry: batches[0].expiry_date ? String(batches[0].expiry_date).slice(0, 10) : '',
    };
  }
  const [piItems] = await conn.query(
    `SELECT batch, expiry FROM purchase_invoice_items
     WHERE product_id = ? AND batch IS NOT NULL AND TRIM(batch) != '' ORDER BY id DESC LIMIT 1`,
    [productId]);
  if (piItems.length) {
    return {
      batch_number: String(piItems[0].batch).trim(),
      expiry: piItems[0].expiry ? String(piItems[0].expiry).slice(0, 10) : '',
    };
  }
  return { batch_number: '', expiry: '' };
}

// Validate + normalise an order payload (port of validateOrder).
async function validateOrder(conn, body, isUpdate = false) {
  const errors = {};
  const data = {};
  const supplierId = Number(body.supplier_id);
  if (!body.supplier_id || !Number.isInteger(supplierId)) errors.supplier_id = ['Please select a supplier before saving the Purchase Order.'];
  else {
    const [s] = await conn.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!s.length) errors.supplier_id = ['The selected supplier id is invalid.'];
    else data.supplier_id = supplierId;
  }
  // SQ9-BUG-03: the old format-only check accepted impossible dates
  // (2026-02-30, 2026-13-01) and stored them verbatim. Same strict
  // isCalendarDate contract as PI posted_date / HR dates.
  if (!body.date) errors.date = ['The date field is required.'];
  else if (!isCalendarDate(String(body.date))) errors.date = ['The date is not a valid date.'];
  else data.date = String(body.date).slice(0, 10);
  if (!body.expected_received_date) {
    errors.expected_received_date = ['The expected received date field is required.'];
  } else if (!isCalendarDate(String(body.expected_received_date))) {
    errors.expected_received_date = ['The expected received date is not a valid date.'];
  } else {
    data.expected_received_date = String(body.expected_received_date).slice(0, 10);
    if (data.date && data.expected_received_date < data.date) {
      errors.expected_received_date = ['The expected received date must be a date after or equal to date.'];
    }
  }
  // SQ6-BUG-09: the old code silently truncated an overlong reference to
  // 255 chars (String(...).slice(0, 255)) — the user lost the tail of their
  // reference with no warning. 422 instead (SQ1-BUG-02 length-validation
  // convention); the column is VARCHAR(255).
  if (body.reference !== undefined && body.reference !== null && String(body.reference).length > 255) {
    errors.reference = ['The reference field must not be greater than 255 characters.'];
  }
  if (body.reference !== undefined && body.reference !== null) data.reference = String(body.reference);
  if (body.notes !== undefined && body.notes !== null) data.notes = String(body.notes).slice(0, 10000);
  if (!Array.isArray(body.items) || body.items.length < 1) errors.items = ['At least one item is required.'];
  if (Object.keys(errors).length) return { errors, data: null };

  const items = [];
  const seenProducts = new Set();
  const productIds = [...new Set(body.items.map((i) => Number(i.product_id)).filter(Boolean))];
  const [products] = productIds.length
    ? await conn.query(`SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds)
    : [[]];
  const productById = new Map(products.map((p) => [Number(p.id), p]));

  for (let idx = 0; idx < body.items.length; idx++) {
    const raw = body.items[idx] || {};
    const pfx = `items.${idx}`;
    const productId = Number(raw.product_id);
    if (!raw.product_id || !Number.isInteger(productId)) { errors[`${pfx}.product_id`] = ['The product id field is required.']; continue; }
    if (seenProducts.has(productId)) { errors[`${pfx}.product_id`] = ['The product id field has a duplicate value.']; continue; }
    seenProducts.add(productId);
    const product = productById.get(productId);
    if (!product) { errors[`${pfx}.product_id`] = ['The selected product id is invalid.']; continue; }
    const packSize = Math.max(1, Number(product.pack_size) || 1);
    if (Number(raw.pack_size) !== packSize) {
      errors[`${pfx}.pack_size`] = ['Pack size must match the selected product.'];
      continue;
    }
    let quantity;
    if (raw.ordered_packs !== undefined && raw.ordered_packs !== null && raw.ordered_packs !== '') {
      const packs = Number(raw.ordered_packs);
      if (!Number.isInteger(packs) || packs < 1) { errors[`${pfx}.ordered_packs`] = ['The ordered packs must be an integer greater than or equal to 1.']; continue; }
      quantity = packs * packSize;
    } else if (raw.ordered_quantity !== undefined && raw.ordered_quantity !== null && raw.ordered_quantity !== '') {
      const q = Number(raw.ordered_quantity);
      if (!Number.isInteger(q) || q < 1) { errors[`${pfx}.ordered_quantity`] = ['The ordered quantity must be an integer greater than or equal to 1.']; continue; }
      quantity = q;
    } else {
      errors[`${pfx}.ordered_quantity`] = ['The ordered quantity field is required.'];
      continue;
    }
    if (quantity > 2147483647 || quantity % packSize !== 0) {
      errors[`${pfx}.ordered_packs`] = ['Order a positive whole number of packs.'];
      continue;
    }
    let unitPrice = null;
    if (raw.pack_purchase_price !== undefined && raw.pack_purchase_price !== null && raw.pack_purchase_price !== '') {
      const pp = Number(raw.pack_purchase_price);
      if (Number.isNaN(pp) || pp < 0) { errors[`${pfx}.pack_purchase_price`] = ['The pack purchase price must be a number greater than or equal to 0.']; continue; }
      unitPrice = pp / packSize;
    } else if (raw.unit_purchase_price !== undefined && raw.unit_purchase_price !== null && raw.unit_purchase_price !== '') {
      const up = Number(raw.unit_purchase_price);
      if (Number.isNaN(up) || up < 0) { errors[`${pfx}.unit_purchase_price`] = ['The unit purchase price must be a number greater than or equal to 0.']; continue; }
      unitPrice = up;
    } else {
      errors[`${pfx}.unit_purchase_price`] = ['The unit purchase price field is required.'];
      continue;
    }
    const disc = raw.item_discount_percentage === undefined || raw.item_discount_percentage === null || raw.item_discount_percentage === ''
      ? 0 : Number(raw.item_discount_percentage);
    if (Number.isNaN(disc) || disc < 0 || disc > 100) { errors[`${pfx}.item_discount_percentage`] = ['The item discount percentage must be between 0 and 100.']; continue; }
    const bonus = raw.unit_bonus === undefined || raw.unit_bonus === null || raw.unit_bonus === '' ? 0 : Number(raw.unit_bonus);
    if (!Number.isInteger(bonus) || bonus < 0) { errors[`${pfx}.unit_bonus`] = ['The unit bonus must be an integer greater than or equal to 0.']; continue; }
    items.push({
      product_id: productId,
      ordered_quantity: quantity,
      pack_size: packSize,
      unit_purchase_price: unitPrice,
      item_discount_percentage: disc,
      unit_bonus: bonus,
    });
  }
  if (Object.keys(errors).length) return { errors, data: null };
  data.items = items;
  return { errors: null, data };
}

function orderTotalAmount(items) {
  return r2(items.reduce((s, it) => s + Number(it.ordered_quantity) * Number(it.unit_purchase_price) * (1 - Number(it.item_discount_percentage || 0) / 100), 0));
}

// ---------- static routes first (before /:id) ----------

// GET /api/purchase-orders/forecast
router.get('/forecast', requirePerm('purchase-order.generate'), async (req, res, next) => {
  try {
    const body = req.query;
    const errors = {};
    // SQ9-BUG-03 audit (sibling): format-only range check accepted
    // impossible dates (2026-02-30) into a sales-range query.
    if (!body.date_from) errors.date_from = ['The date from field is required.'];
    else if (!isCalendarDate(String(body.date_from))) errors.date_from = ['The date from is not a valid date.'];
    if (!body.date_to) errors.date_to = ['The date to field is required.'];
    else if (!isCalendarDate(String(body.date_to))) errors.date_to = ['The date to is not a valid date.'];
    const projectedDays = Number(body.projected_days);
    if (!body.projected_days || !Number.isInteger(projectedDays) || projectedDays < 1) errors.projected_days = ['The projected days must be an integer greater than or equal to 1.'];
    if (body.date_from && body.date_to && String(body.date_to) < String(body.date_from)) errors.date_to = ['The date to must be a date after or equal to date from.'];
    for (const f of ['safety_packs', 'moq_packs']) {
      if (body[f] !== undefined && body[f] !== ''
        && (!Number.isInteger(Number(body[f])) || Number(body[f]) < 0)) {
        errors[f] = [`The ${f.replace('_', ' ')} must be a non-negative integer.`];
      }
    }
    if (body.supplier_id !== undefined && body.supplier_id !== ''
      && (!Number.isInteger(Number(body.supplier_id)) || Number(body.supplier_id) <= 0)) {
      errors.supplier_id = ['The supplier id must be a positive integer.'];
    }
    if (body.brand_id !== undefined && body.brand_id !== ''
      && (!Number.isInteger(Number(body.brand_id)) || Number(body.brand_id) <= 0)) {
      errors.brand_id = ['The brand id must be a positive integer.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    const from = String(body.date_from).slice(0, 10);
    const to = String(body.date_to).slice(0, 10);
    const days = Math.max(1, Math.round((new Date(to) - new Date(from)) / 86400000) + 1);
    const proj = projectedDays;
    const safetyPacks = Math.max(0, Number(body.safety_packs) || 0);
    const moqPacks = Math.max(0, Number(body.moq_packs) || 0);
    const supplierId = body.supplier_id ? Number(body.supplier_id) : null;
    let brandIds = [];
    if (body.brand_id) brandIds.push(Number(body.brand_id));
    if (body.brand_ids) {
      const arr = Array.isArray(body.brand_ids) ? body.brand_ids : String(body.brand_ids).split(',');
      for (const b of arr) { const n = Number(b); if (Number.isInteger(n) && n > 0) brandIds.push(n); }
    }
    brandIds = [...new Set(brandIds)];

    // Sales in range (excluding reversed), net of sale returns in range.
    const [saleRows] = await pool.query(
      `SELECT sii.product_id, SUM(sii.quantity + COALESCE(sii.bonus, 0)) AS units_sold_raw,
              MAX(si.date) AS last_sold_date_in_range
       FROM sale_invoice_items sii JOIN sale_invoices si ON si.id = sii.sale_invoice_id
       WHERE si.date >= ? AND si.date <= ? AND (si.status IS NULL OR si.status != 'reversed')
       GROUP BY sii.product_id`, [from, `${to} 23:59:59`]);
    const [retRows] = await pool.query(
      `SELECT sri.product_id, SUM(sri.unit_return_quantity) AS units_returned
       FROM sale_return_items sri JOIN sale_returns sr ON sr.id = sri.sale_return_id
       WHERE sr.date >= ? AND sr.date <= ?
       GROUP BY sri.product_id`, [from, `${to} 23:59:59`]);
    const returnedByProduct = new Map(retRows.map((r) => [Number(r.product_id), Number(r.units_returned)]));
    const soldByProduct = new Map();
    for (const r of saleRows) {
      const units = Math.max(0, Number(r.units_sold_raw) - (returnedByProduct.get(Number(r.product_id)) || 0));
      if (units > 0) soldByProduct.set(Number(r.product_id), { units_sold: units, last_sold_date: r.last_sold_date_in_range });
    }

    const productFilter = (alias) => {
      const conds = [];
      const params = [];
      if (supplierId) {
        conds.push(`(${alias}.supplier_id = ? OR EXISTS (SELECT 1 FROM product_suppliers psf
          WHERE psf.product_id = ${alias}.id AND psf.supplier_id = ?))`);
        params.push(supplierId, supplierId);
      }
      if (brandIds.length) { conds.push(`${alias}.brand_id IN (${brandIds.map(() => '?').join(',')})`); params.push(...brandIds); }
      return { conds, params };
    };

    const soldIds = [...soldByProduct.keys()];
    let soldRows = [];
    if (soldIds.length) {
      const { conds, params } = productFilter('p');
      const [rows] = await pool.query(
        `SELECT p.id AS product_id, p.product_code, p.name AS product_name, p.pack_size AS product_pack_size,
                p.quantity AS current_stock_units, p.unit_purchase_price, p.pack_purchase_price,
                p.unit_sale_price, p.brand_id, p.supplier_id, p.avg_price, b.name AS brand_name, s.name AS supplier_name,
                (SELECT ps.last_purchase_price FROM product_suppliers ps WHERE ps.product_id = p.id ${supplierId ? `AND ps.supplier_id = ${Number(supplierId)}` : ''} ORDER BY ps.is_preferred DESC, ps.id LIMIT 1) AS supplier_last_price
         FROM products p LEFT JOIN brands b ON b.id = p.brand_id LEFT JOIN suppliers s ON s.id = p.supplier_id
         WHERE p.id IN (${soldIds.map(() => '?').join(',')}) ${conds.length ? 'AND ' + conds.join(' AND ') : ''}
         ORDER BY CASE p.id ${soldIds.map((_, i) => `WHEN ? THEN ${i}`).join(' ')} ELSE ${soldIds.length} END`,
        [...soldIds, ...params, ...soldIds]);
      // Order by units sold desc (Laravel orderByDesc sx.units_sold).
      soldRows = rows
        .map((r) => ({ ...r, units_sold: soldByProduct.get(Number(r.product_id)).units_sold, last_sold_date: soldByProduct.get(Number(r.product_id)).last_sold_date, is_user_demand: 0 }))
        .sort((a, b) => b.units_sold - a.units_sold);
    }

    // Pending user demands (even for products that did not sell).
    const { conds: dConds, params: dParams } = productFilter('p');
    const [demandRows] = await pool.query(
      `SELECT p.id AS product_id, p.product_code, p.name AS product_name, p.pack_size AS product_pack_size,
              p.quantity AS current_stock_units, p.unit_purchase_price, p.pack_purchase_price,
              p.unit_sale_price, p.brand_id, p.supplier_id, p.avg_price, b.name AS brand_name, s.name AS supplier_name,
              (SELECT ps.last_purchase_price FROM product_suppliers ps WHERE ps.product_id = p.id ${supplierId ? `AND ps.supplier_id = ${Number(supplierId)}` : ''} ORDER BY ps.is_preferred DESC, ps.id LIMIT 1) AS supplier_last_price,
              SUM(ud.requested_quantity) AS units_sold, MAX(ud.created_at) AS last_sold_date, 1 AS is_user_demand
       FROM user_demands ud JOIN products p ON p.id = ud.product_id
       LEFT JOIN brands b ON b.id = p.brand_id LEFT JOIN suppliers s ON s.id = p.supplier_id
       WHERE ud.status = 'pending' ${dConds.length ? 'AND ' + dConds.join(' AND ') : ''}
       GROUP BY p.id, p.product_code, p.name, p.pack_size, p.quantity, p.unit_purchase_price,
                p.pack_purchase_price, p.unit_sale_price, p.brand_id, p.supplier_id, p.avg_price, b.name, s.name`,
      dParams);
    const [demandInfoRows] = await pool.query(
      `SELECT ud.product_id, GROUP_CONCAT(DISTINCT COALESCE(c.name, ud.requested_name)) AS customer_names,
              SUM(ud.requested_quantity) AS demand_quantity
       FROM user_demands ud LEFT JOIN customers c ON c.id = ud.customer_id
       WHERE ud.status = 'pending' GROUP BY ud.product_id`);
    const demandInfoByProduct = new Map(demandInfoRows.map((r) => [Number(r.product_id), r]));
    const pendingDemandProductIds = new Set(demandInfoRows.map((r) => Number(r.product_id)));

    const [purchaseRetRows] = await pool.query(
      `SELECT pri.product_id, SUM(pri.return_unit_quantity) AS returned_units, MAX(pr.date) AS last_purchase_return_date
       FROM purchase_return_items pri JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
       WHERE pr.date >= ? AND pr.date <= ?
       GROUP BY pri.product_id`, [from, `${to} 23:59:59`]);
    const purchaseRetByProduct = new Map(purchaseRetRows.map((r) => [Number(r.product_id), r]));

    const seen = new Set();
    const merged = [];
    for (const r of soldRows) {
      seen.add(Number(r.product_id));
      r.is_user_demand = pendingDemandProductIds.has(Number(r.product_id)) ? 1 : 0;
      merged.push(r);
    }
    for (const r of demandRows) {
      if (seen.has(Number(r.product_id))) continue;
      merged.push({ ...r, units_sold: Number(r.units_sold), is_user_demand: 1 });
    }

    // Open PO still-to-receive units (ordered + bonus - received on
    // linked non-reversed purchase invoices) are already coming:
    // deduct them so the forecast does not double-order.
    const onOrderByProduct = new Map();
    if (merged.length) {
      const ids = merged.map((r) => Number(r.product_id));
      const [poRows] = await pool.query(
        `SELECT poi.product_id,
                SUM(COALESCE(poi.ordered_quantity, 0) + COALESCE(poi.unit_bonus, 0)) AS ordered_units
         FROM purchase_order_items poi
         JOIN purchase_orders po ON po.id = poi.purchase_order_id
         WHERE po.status IN ('ordered', 'partially_received')
           AND poi.product_id IN (${ids.map(() => '?').join(',')})
         GROUP BY poi.product_id`, ids).catch(() => [[]]);
      const [recvRows] = await pool.query(
        `SELECT pii.product_id,
                SUM(COALESCE(pii.unit_quantity, 0) + COALESCE(pii.unit_bonus, 0)) AS received_units
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
         JOIN purchase_orders po ON po.id = pi.purchase_order_id
         WHERE po.status IN ('ordered', 'partially_received')
           AND (pi.status IS NULL OR pi.status != 'reversed')
           AND pii.product_id IN (${ids.map(() => '?').join(',')})
         GROUP BY pii.product_id`, ids).catch(() => [[]]);
      const recv = new Map(recvRows.map((r) => [Number(r.product_id), Number(r.received_units || 0)]));
      for (const r of poRows) {
        onOrderByProduct.set(Number(r.product_id),
          Math.max(0, Number(r.ordered_units || 0) - (recv.get(Number(r.product_id)) || 0)));
      }
    }

    const items = merged.map((row) => {
      const packSize = Math.max(1, Number(row.product_pack_size || 0));
      const unitsSold = Number(row.units_sold || 0);
      const dailyUnits = days > 0 ? unitsSold / days : 0;
      const projUnits = dailyUnits * proj;
      const stockUnits = Number(row.current_stock_units || 0);
      const safetyUnits = safetyPacks * packSize;
      const onOrderUnits = onOrderByProduct.get(Number(row.product_id)) || 0;
      const endingUnits = stockUnits + onOrderUnits - projUnits;
      const dueUnits = Math.max(0, safetyUnits - endingUnits);
      let suggested = Math.ceil(dueUnits / packSize);
      if (suggested > 0 && moqPacks > 0) suggested = Math.max(suggested, moqPacks);
      // One consistent cost: landed average, else this supplier's last
      // price, else product unit price, else pack price / pack size.
      const unitCost = Number(row.avg_price || 0) > 0 ? Number(row.avg_price)
        : Number(row.supplier_last_price || 0) > 0 ? Number(row.supplier_last_price)
        : Number(row.unit_purchase_price || 0) > 0 ? Number(row.unit_purchase_price)
        : Number(row.pack_purchase_price || 0) > 0 ? Number(row.pack_purchase_price) / packSize : 0;
      const ppu = r2(unitCost);
      const packPrice = r2(unitCost * packSize);
      const ppp = packPrice;
      const demandInfo = demandInfoByProduct.get(Number(row.product_id));
      const returnInfo = purchaseRetByProduct.get(Number(row.product_id));
      const isUserDemand = Number(row.is_user_demand) === 1 || !!demandInfo;
      return {
        product_id: Number(row.product_id),
        product_code: row.product_code,
        product_name: row.product_name,
        brand_id: row.brand_id,
        brand_name: row.brand_name,
        supplier_id: row.supplier_id,
        supplier_name: row.supplier_name,
        pack_size: packSize,
        units_sold: unitsSold,
        current_stock_units: stockUnits,
        on_order_units: onOrderUnits,
        projected_days: proj,
        suggested_packs: suggested,
        suggested_units: suggested * packSize,
        pack_price: r2(packPrice),
        pack_purchase_price: ppp,
        last_sold_date: row.last_sold_date ? (row.last_sold_date instanceof Date ? row.last_sold_date.toISOString().slice(0, 10) : String(row.last_sold_date).slice(0, 10)) : null,
        unit_purchase_price: ppu,
        unit_sale_price: row.unit_sale_price,
        is_user_demand: isUserDemand ? 1 : 0,
        user_demand_customers: demandInfo?.customer_names ?? null,
        user_demand_quantity: demandInfo ? Number(demandInfo.demand_quantity) : 0,
        has_purchase_return: returnInfo ? 1 : 0,
        purchase_return_units: returnInfo ? Number(returnInfo.returned_units) : 0,
        last_purchase_return_date: returnInfo ? (returnInfo.last_purchase_return_date instanceof Date ? returnInfo.last_purchase_return_date.toISOString().slice(0, 10) : String(returnInfo.last_purchase_return_date).slice(0, 10)) : null,
        policy: {
          daily_units: Math.round(dailyUnits * 10000) / 10000,
          proj_units: r2(projUnits),
          ending_units: r2(endingUnits),
          safety_units: safetyUnits,
          due_units: r2(dueUnits),
          moq_packs: moqPacks,
        },
      };
    });

    res.json(serialize({
      meta: {
        date_from: from,
        date_to: to,
        days,
        projected_days: proj,
        filter: {
          supplier_id: supplierId,
          brand_id: body.brand_id ? Number(body.brand_id) : null,
          brand_ids: brandIds.length ? brandIds : null,
          safety_packs: safetyPacks,
          moq_packs: moqPacks,
        },
      },
      items,
    }));
  } catch (e) { next(e); }
});

// GET /api/purchase-orders/supplier-sort-order/:supplier
router.get('/supplier-sort-order/:supplier', requirePerm('purchase-order.view'), async (req, res, next) => {
  try {
    const supplierId = Number(req.params.supplier);
    const [s] = await pool.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!s.length) return res.status(404).json({ message: 'Not found' });
    const productIds = await supplierSortProductIds(pool, supplierId);
    res.json({ product_ids: productIds });
  } catch (e) { next(e); }
});

// POST /api/purchase-orders/:id/receive
// Draft mode (no `items`): Laravel-faithful prefilled invoice draft.
// Receipt mode (`items` present): validates against remaining ordered
// quantities, then records the receipt as a real Purchase Invoice
// linked by purchase_order_id + receipt_key — exactly the flow the
// Laravel frontend performs after fetching the draft — applies stock
// via the stock service and syncs the order status per
// PurchaseOrderReceiving::sync (received / partially_received).
// Everything in the draft is changeable (Malik): supplier, date,
// invoice no, products/qty/batch/expiry/prices, discount, tax,
// payment (type/method/account/amount paid) and remarks. Absent
// fields keep the historical defaults (PO supplier, debit paid in
// full, PO notes); a changed supplier is audited and the PO itself
// never changes supplier.
router.post('/:id/receive', requirePerm('purchase-order.view'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const hasItems = Array.isArray(body.items) && body.items.length > 0;
    if (hasItems && !can(req.user, 'purchase-order.update', 'purchase-invoice.create')) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    // SWEEP2-A3-BUG-01: the preview returns a receipt_key for the client to
    // echo, but receive minted a fresh UUID and never read body.receipt_key
    // — re-sending the same receipt created a second purchase invoice and
    // doubled the stock. Validate the client key up front (same UUID rule
    // as POST /api/purchase-invoices); the in-transaction replay check below
    // honors it.
    const clientKey = typeof body.receipt_key === 'string' && body.receipt_key !== '' ? body.receipt_key : null;
    if (clientKey && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientKey)) {
      return validationError(res, { receipt_key: ['The receipt key must be a valid UUID.'] });
    }

    if (!hasItems) {
      const result = await withTx(async (conn) => {
        const [rows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
        if (!rows.length) return null;
        const order = rows[0];
        if (!['ordered', 'partially_received'].includes(order.status)) {
          vfail({ purchase_order: ['This order cannot be received.'] });
        }
        const full = await loadOrderWithItems(conn, id);
        const remainingUnits = full.items.reduce((s, it) => s + it.remaining_quantity, 0);
        const [invCount] = await conn.query(
          'SELECT COUNT(*) AS n FROM purchase_invoices WHERE purchase_order_id = ?', [id]);
        const items = [];
        for (const line of full.items) {
          // R15-BUG-03: skip a line only when NOTHING remains — paid units
          // AND bonus. The old `remaining_quantity <= 0` check dropped lines
          // whose paid units were all received while bonus units remained,
          // so the preview returned zero items for a partially_received PO
          // and the bonus remainder was stranded on the receive screen.
          if (line.remaining_quantity <= 0 && line.remaining_bonus <= 0) continue;
          const prodRows = await conn.query(
            `SELECT p.*, br.name AS brand_name FROM products p
             LEFT JOIN brands br ON br.id = p.brand_id WHERE p.id = ? LIMIT 1`, [line.product_id]);
          const p = prodRows[0][0];
          const recent = await recentBatchForProduct(conn, line.product_id);
          const hasBatch = recent.batch_number !== '';
          const bonusRemaining = line.remaining_bonus;
          items.push({
            purchase_order_item_id: line.id,
            product_id: p.id,
            // Brand name must ride the prefilled invoice: the raw product
            // row only has brand_id, so Arrange-by-Brand grouped every
            // received line under "No Brand" (Malik 2026-12-18).
            brand_id: p.brand_id || null,
            brand_name: p.brand_name || null,
            pack_size: line.pack_size,
            unit_quantity: line.remaining_quantity,
            pack_quantity: line.remaining_quantity / line.pack_size,
            unit_purchase_price: Number(line.unit_purchase_price),
            pack_purchase_price: Number(line.unit_purchase_price) * line.pack_size,
            unit_sale_price: Number(p.unit_sale_price || 0),
            pack_sale_price: Number(p.unit_sale_price || 0) * line.pack_size,
            whole_sale_unit_price: Number(p.whole_sale_unit_price || 0),
            whole_sale_pack_price: Number(p.whole_sale_unit_price || 0) * line.pack_size,
            item_discount_percentage: Number(line.item_discount_percentage || 0),
            unit_bonus: bonusRemaining,
            pack_bonus: bonusRemaining / line.pack_size,
            batch: hasBatch ? recent.batch_number : '',
            expiry: hasBatch ? recent.expiry : '',
            is_unbatched: !hasBatch,
            product: {
              ...p,
              brand: p.brand_id ? { id: p.brand_id, name: p.brand_name || null } : null,
            },
          });
        }
        const sorted = sortLinesByProductIds(items, await supplierSortProductIds(conn, order.supplier_id));
        return {
          purchase_order_id: order.id,
          receipt_key: crypto.randomUUID(),
          purchase_order: {
            id: order.id,
            number: order.number,
            previous_receipts: Number(invCount[0].n),
            remaining_units: remainingUnits,
          },
          supplier_id: order.supplier_id,
          supplier: full.supplier,
          purchase_order_supplier_id: Number(order.supplier_id),
          supplier_changed_from_po: false,
          posted_date: todayStr(),
          remarks: order.notes,
          items: sorted,
        };
      });
      if (!result) return res.status(404).json({ message: 'Not found' });
      return res.json(serialize(result));
    }

    // ---- Receipt mode: record a purchase invoice and apply stock ----
    // SQ9-BUG-03 audit (sibling): posted_date was sliced and stored with
    // no calendar check — an impossible receipt date 422s here, before
    // any stock or invoice row is created.
    if (body.posted_date !== undefined && body.posted_date !== null && String(body.posted_date) !== ''
      && !isCalendarDate(String(body.posted_date).slice(0, 10))) {
      vfail({ posted_date: ['The posted date is not a valid date.'] });
    }
    // Method/account validation reuses the direct purchase-invoice
    // contract: an unknown method used to be stored verbatim with
    // total_paid = total and no money movement at all.
    const receiveMethod = body.payment_method || 'cash';
    if (!['cash', 'card', 'bank_transfer', 'cheque', 'mobile_wallet', 'other'].includes(receiveMethod)) {
      return validationError(res, { payment_method: ['The selected payment method is invalid.'] });
    }
    if (body.account_id !== undefined && body.account_id !== null && body.account_id !== ''
      && (!Number.isInteger(Number(body.account_id)) || Number(body.account_id) <= 0)) {
      return validationError(res, { account_id: ['The selected account id is invalid.'] });
    }
    // Malik: everything in the converted draft is changeable on the
    // direct receive too — supplier, invoice type, amount paid,
    // remarks, due date. Absent fields keep the historical receipt
    // defaults (PO supplier, debit paid in full, PO notes).
    if (body.supplier_id !== undefined && body.supplier_id !== null && body.supplier_id !== ''
      && (!Number.isInteger(Number(body.supplier_id)) || Number(body.supplier_id) <= 0)) {
      return validationError(res, { supplier_id: ['The selected supplier id is invalid.'] });
    }
    if (body.invoice_type !== undefined && body.invoice_type !== null && body.invoice_type !== ''
      && !['credit', 'debit'].includes(body.invoice_type)) {
      return validationError(res, { invoice_type: ['The selected invoice type is invalid.'] });
    }
    if (body.total_paid !== undefined && body.total_paid !== null && body.total_paid !== ''
      && (!Number.isFinite(Number(body.total_paid)) || Number(body.total_paid) < 0)) {
      return validationError(res, { total_paid: ['The total paid must be at least 0.'] });
    }
    if (body.due_date !== undefined && body.due_date !== null && String(body.due_date) !== ''
      && !isCalendarDate(String(body.due_date).slice(0, 10))) {
      return validationError(res, { due_date: ['The due date is not a valid date.'] });
    }
    if (body.invoice_number !== undefined && body.invoice_number !== null
      && String(body.invoice_number).length > 255) {
      return validationError(res, { invoice_number: ['The invoice number must not be greater than 255 characters.'] });
    }
    await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
    await purchaseTax.ensurePurchaseTaxSchema().catch(() => {});
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const order = rows[0];
      // SWEEP2-A3-BUG-01 (idempotency replay): a receipt_key already saved
      // for this PO returns the already-created invoice — same key + same
      // items -> 200 replay (sale-invoice idempotency pattern), same key +
      // different items -> 409, key used by another PO -> 422. This runs
      // BEFORE the status check below: a retry of a completed receipt must
      // return the original invoice even when the PO is now 'received'.
      // The PO row lock above serializes concurrent receives of the same
      // order, so a double-submit cannot slip between lookup and insert.
      if (clientKey) {
        const [dupRows] = await conn.query('SELECT * FROM purchase_invoices WHERE receipt_key = ? LIMIT 1', [clientKey]);
        if (dupRows.length) {
          const dup = dupRows[0];
          if (Number(dup.purchase_order_id) !== Number(id)) {
            vfail({ receipt_key: ['This receipt key was already used for another purchase order.'] });
          }
          const [dupItems] = await conn.query(
            'SELECT product_id, COALESCE(SUM(unit_quantity), 0) AS qty, COALESCE(SUM(unit_bonus), 0) AS bonus FROM purchase_invoice_items WHERE purchase_invoice_id = ? GROUP BY product_id',
            [dup.id]);
          const want = new Map();
          for (const raw of body.items) {
            const pid = Number(raw.product_id);
            const cur = want.get(pid) || { qty: 0, bonus: 0 };
            cur.qty += Number(raw.unit_quantity ?? raw.quantity ?? 0);
            cur.bonus += Number(raw.unit_bonus ?? raw.bonus ?? 0);
            want.set(pid, cur);
          }
          const got = new Map(dupItems.map((r) => [Number(r.product_id), { qty: Number(r.qty), bonus: Number(r.bonus) }]));
          const tenderMismatch = (dup.payment_method || 'cash') !== receiveMethod
            || (body.supplier_id !== undefined && body.supplier_id !== null && body.supplier_id !== ''
              && Number(dup.supplier_id) !== Number(body.supplier_id))
            || (body.invoice_type && (dup.invoice_type || 'debit') !== body.invoice_type)
            || (body.total_paid !== undefined && body.total_paid !== null && body.total_paid !== ''
              && Math.abs(r2(Number(dup.total_paid || 0)) - r2(Number(body.total_paid))) > 0.009)
            || (body.invoice_number && String(dup.invoice_number || '') !== String(body.invoice_number))
            || (body.account_id !== undefined && body.account_id !== null && body.account_id !== ''
              && Number(dup.account_id || 0) !== Number(body.account_id))
            || (body.advance_tax_amount !== undefined && body.advance_tax_amount !== null
              && body.advance_tax_amount !== ''
              && Math.abs(r2(Number(dup.advance_tax_amount || 0)) - r2(Number(body.advance_tax_amount))) > 0.009);
          const mismatch = tenderMismatch || want.size !== got.size || [...want.entries()].some(([pid, w]) => {
            const g = got.get(pid);
            return !g || g.qty !== w.qty || g.bonus !== w.bonus;
          });
          if (mismatch) {
            const e = new Error('This receipt was already saved with different items.');
            e.status = 409;
            e.body = { message: 'This receipt was already saved with different items.', already_received: true, payload_mismatch: true, id: dup.id, posted_number: dup.posted_number };
            throw e;
          }
          const replay = await loadOrderWithItems(conn, id);
          replay.purchase_invoice = dup;
          replay.receipt_key = clientKey;
          replay.already_received = true;
          return replay;
        }
      }
      if (!['ordered', 'partially_received'].includes(order.status)) {
        vfail({ purchase_order: ['This order cannot be received.'] });
      }
      // The invoice supplier may differ from the PO supplier (Malik);
      // the PO row itself never changes supplier.
      const receiveSupplierId = body.supplier_id !== undefined
        && body.supplier_id !== null && body.supplier_id !== ''
        ? Number(body.supplier_id) : Number(order.supplier_id);
      const [receiveSupRows] = await conn.query(
        'SELECT * FROM suppliers WHERE id = ? LIMIT 1', [receiveSupplierId]);
      if (!receiveSupRows.length) {
        vfail({ supplier_id: ['The selected supplier id is invalid.'] });
      }
      const receiveSupplier = receiveSupRows[0];
      if (body.invoice_number) {
        const [dupBill] = await conn.query(
          'SELECT id FROM purchase_invoices WHERE invoice_number = ? AND supplier_id = ? LIMIT 1',
          [body.invoice_number, receiveSupplierId]);
        if (dupBill.length) {
          vfail({ invoice_number: ['The invoice number has already been taken.'] });
        }
      }
      const full = await loadOrderWithItems(conn, id);
      const lineByProduct = new Map(full.items.map((it) => [Number(it.product_id), it]));
      const errors = {};
      const invoiceItems = [];
      for (let i = 0; i < body.items.length; i++) {
        const raw = body.items[i] || {};
        const productId = Number(raw.product_id);
        const line = lineByProduct.get(productId) || null;
        const qty = Number(raw.unit_quantity ?? raw.quantity ?? 0);
        const bonus = Number(raw.unit_bonus ?? raw.bonus ?? 0);
        if (!Number.isInteger(qty) || qty < 0) { errors[`items.${i}.unit_quantity`] = ['The unit quantity must be an integer greater than or equal to 0.']; continue; }
        if (!Number.isInteger(bonus) || bonus < 0) { errors[`items.${i}.unit_bonus`] = ['The unit bonus must be an integer greater than or equal to 0.']; continue; }
        // Malik (2026-12-17): extra product not on the PO is receivable
        // on the same receipt (purchase_order_item_id NULL, entered
        // prices/batch, no remaining cap, PO completion unchanged).
        // Malik (2026-12-22): paid quantity on an ordered line may
        // also exceed ordered/remaining (ordered 12, supplier sent
        // 14) — the row stays linked to its PO line, received shows
        // the true total, remaining floors at 0, and completion still
        // requires every ordered line covered (extra never offsets a
        // short line). Invoice calc/stock/money use entered quantity.
        // Malik (2026-12-18): bonus is NOT capped by the PO — supplier
        // may give bonus that was never ordered (ordered bonus 0), and
        // the user must be able to add it on receive. Bonus stocks in
        // free: sub_total charges paid units only and avg_price spreads
        // the net cost over paid + bonus (invoiceCalc), so cost/stock
        // stay correct. PO completion still only needs ordered bonus.
        if (qty + bonus <= 0) continue;
        const [pRows] = await conn.query('SELECT * FROM products WHERE id = ? LIMIT 1', [productId]);
        const p = pRows[0];
        if (!p) { errors[`items.${i}.product_id`] = ['The selected product id is invalid.']; continue; }
        const recent = await recentBatchForProduct(conn, productId);
        const batch = raw.batch !== undefined && raw.batch !== null && String(raw.batch) !== '' ? String(raw.batch) : recent.batch_number;
        const expiry = raw.expiry !== undefined && raw.expiry !== null && String(raw.expiry) !== '' ? String(raw.expiry).slice(0, 10) : recent.expiry;
        // SQ12 sweep: same as PI item expiry — a supplied receipt expiry
        // creates a batch with that expiry verbatim. This path bypasses
        // validatePurchasePayload, so it needs its own identical check.
        if (raw.expiry !== undefined && raw.expiry !== null && String(raw.expiry) !== ''
          && !isCalendarDate(String(raw.expiry).slice(0, 10))) {
          errors[`items.${i}.expiry`] = ['The items.' + i + '.expiry is not a valid date.'];
          continue;
        }
        const unitPrice = raw.unit_purchase_price !== undefined && raw.unit_purchase_price !== null && raw.unit_purchase_price !== ''
          ? Number(raw.unit_purchase_price)
          : Number(line ? line.unit_purchase_price : (p.unit_purchase_price || 0));
        const packSize = Number(raw.pack_size || (line ? line.pack_size : p.pack_size)) || 1;
        invoiceItems.push({
          product_id: productId,
          purchase_order_item_id: line ? line.id : null,
          pack_size: packSize,
          pack_quantity: qty / packSize,
          unit_quantity: qty,
          pack_bonus: bonus / packSize,
          unit_bonus: bonus,
          pack_purchase_price: r2(unitPrice * packSize),
          unit_purchase_price: unitPrice,
          pack_sale_price: r2(Number(raw.unit_sale_price ?? p.unit_sale_price ?? 0) * packSize),
          unit_sale_price: Number(raw.unit_sale_price ?? p.unit_sale_price ?? 0),
          whole_sale_pack_price: r2(Number(raw.whole_sale_unit_price ?? p.whole_sale_unit_price ?? 0) * packSize),
          whole_sale_unit_price: Number(raw.whole_sale_unit_price ?? p.whole_sale_unit_price ?? 0),
          item_discount_percentage: Number(raw.item_discount_percentage ?? (line ? line.item_discount_percentage : 0) ?? 0),
          batch: batch || null,
          expiry: expiry || null,
          storage_location_id: raw.storage_location_id ?? null,
          rack: raw.rack ?? null,
          // Per-item tax snapshot inputs (validated/computed in calc).
          ...Object.fromEntries(purchaseTax.ITEM_TAX_FIELDS
            .filter((f) => raw[f] !== undefined).map((f) => [f, raw[f]])),
        });
      }
      if (Object.keys(errors).length) vfail(errors);
      if (!invoiceItems.length) vfail({ items: ['At least one item with a quantity to receive is required.'] });

      // Settings auto advance withholding tax: no Adv% sent on any row
      // and no invoice amount -> Settings rate populates every row, so
      // row Adv% and the invoice Adv total are the same rate/sum.
      // Explicit row rates (0/exceptions) or amount win.
      if ((body.advance_tax_amount === undefined || body.advance_tax_amount === null
          || body.advance_tax_amount === '')
        && invoiceItems.every((it) => it.adv_tax_rate === undefined
          && it.adv_tax_amount === undefined)) {
        const autoSettings = await advanceTax.loadAdvanceTaxSettings(conn);
        const [autoSup] = await conn.query(
          'SELECT id, atl_status FROM suppliers WHERE id = ? LIMIT 1',
          [receiveSupplierId]).catch(() => [[]]);
        const autoRate = advanceTax.purchaseAdvRate(autoSettings, autoSup[0] || null);
        if (autoRate !== null && autoRate > 0) {
          for (const it of invoiceItems) it.adv_tax_rate = autoRate;
        }
      }

      // Server-authoritative purchase totals (same calc as purchase invoices).
      const calc = await calculateAndValidatePurchase({
        // Typed supplier Bill Amt rides through calc (never replaced
        // by the PO/goods amount when it is greater).
        invoice_amount: body.invoice_amount,
        total_amount: body.total_amount,
        items: invoiceItems,
        discount_amount: body.discount_amount,
        discount_percentage: body.discount_percentage,
        tax_amount: body.tax_amount,
        tax_percentage: body.tax_percentage,
      }, req.user);
      const postedDate = body.posted_date ? String(body.posted_date).slice(0, 10) : todayStr();
      const [[last]] = await conn.query("SELECT posted_number FROM purchase_invoices WHERE posted_number LIKE 'PRINV-%' ORDER BY id DESC LIMIT 1 FOR UPDATE");
      let nextNum = 1;
      if (last?.posted_number) {
        const m = /^PRINV-(\d+)$/.exec(last.posted_number);
        if (m) nextNum = parseInt(m[1], 10) + 1;
      }
      const nextCode = 'PRINV-' + String(nextNum).padStart(4, '0');
      // SWEEP2-A3-BUG-01: use the client-supplied key when present; mint
      // one only when the client did not send one (backwards compatible).
      const receiptKey = clientKey || crypto.randomUUID();
      const paymentMethod = receiveMethod;
      const invoiceType = body.invoice_type || 'debit';
      const willPayNow = body.total_paid !== undefined && body.total_paid !== null
        && body.total_paid !== ''
        ? Number(body.total_paid) > 0 : invoiceType !== 'credit';
      // Named account must exist, be active and match the method type
      // (cash->cash, bank_transfer/cheque->bank, card->card,
      // mobile_wallet->mobile_wallet, other->other). A settled non-cash
      // receipt must name one; cash may omit it (drawer); a cheque may
      // omit it (clearance names/defaults the bank later).
      let receiveAccount = null;
      if (body.account_id) {
        const [accRows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1',
          [Number(body.account_id)]);
        receiveAccount = accRows[0] || null;
        if (!receiveAccount) vfail({ account_id: ['The selected account does not exist.'] });
        if (!receiveAccount.is_active) vfail({ account_id: ['The selected account is inactive.'] });
        const expectedType = METHOD_TYPE_MAP[paymentMethod];
        if (expectedType && receiveAccount.type !== expectedType) {
          vfail({ account_id: [`A ${piMethodLabel(paymentMethod).toLowerCase()} receipt must move a ${expectedType.replace(/_/g, ' ')} account, not ${receiveAccount.name} (${receiveAccount.type}).`] });
        }
      } else if (willPayNow && SETTLED_NONCASH_METHODS.includes(paymentMethod)) {
        vfail({ account_id: [`A ${piMethodLabel(paymentMethod).toLowerCase()} receipt must name the account it is paid from. Please select the account.`] });
      }
      // Advance tax 236H: same computation/validation as a direct
      // purchase invoice (prepareAdvanceTaxPurchase) — a PO receipt is
      // a purchase invoice and must not silently drop the supplier-
      // charged tax, its payable total or its ledger entry.
      const advSettings = await advanceTax.loadAdvanceTaxSettings(conn);
      const [supRows] = await conn.query(
        'SELECT id, name, tax_number, atl_status FROM suppliers WHERE id = ? LIMIT 1',
        [receiveSupplierId]).catch(() => [[]]);
      const advSupplier = supRows[0] || null;
      const advBase = r2(Math.max(0,
        calc.items.reduce((s, it) => s + Number(it.sub_total || 0), 0)
        - Number(calc.discount_amount || 0)));
      // Per-item Advance sum is already inside calc.total_amount and
      // becomes advance_tax_amount (never added twice); otherwise the
      // legacy invoice-level computation applies on top.
      const perItemAdv = r2(calc.adv_tax_amount || 0);
      const advSection = body.advance_tax_section !== undefined
        && String(body.advance_tax_section || '').trim() !== ''
        ? String(body.advance_tax_section).trim().slice(0, 16)
        : advanceTax.SECTION;
      const adv = perItemAdv > 0
        ? {
          rate: calc.adv_tax_base_amount > 0
            ? r2((perItemAdv / calc.adv_tax_base_amount) * 100) : 0,
          amount: perItemAdv,
          base_amount: r2(calc.adv_tax_base_amount || 0),
          atl_status: advSettings.advance_tax_shop_atl ? 'atl' : 'non_atl',
          section: advSection,
        }
        : advanceTax.computePurchaseAdvanceTax({
          settings: advSettings, supplier: advSupplier, baseAmount: advBase,
          clientAmount: body.advance_tax_amount, clientRate: body.advance_tax_rate,
        });
      if (adv && adv.amount > 0 && !adv.section) adv.section = advSection;
      const advAmount = adv ? adv.amount : 0;
      const totalAmount = perItemAdv > 0
        ? r2(calc.total_amount) : r2(calc.total_amount + advAmount);
      const advCprNo = body.advance_tax_cpr_no !== undefined
        ? (String(body.advance_tax_cpr_no || '').trim().slice(0, 100) || null) : null;
      let totalPaid = body.total_paid !== undefined && body.total_paid !== null
        && body.total_paid !== ''
        ? r2(Number(body.total_paid))
        : (invoiceType === 'credit' ? 0 : totalAmount);
      if (invoiceType !== 'credit') {
        // Same guard as PI create: debit cannot pay past the total
        // (credit overpay stays supplier credit, as on PI create).
        if (totalPaid > totalAmount + 0.009) {
          vfail({ total_paid: ['Total Paid cannot exceed Total Amount'] });
        }
        if (totalPaid > totalAmount) totalPaid = totalAmount;
      }
      let dueDate = postedDate;
      if (body.due_date) {
        dueDate = String(body.due_date).slice(0, 10);
      } else if (invoiceType === 'credit') {
        const days = receiveSupplier.credit_days !== null
          && receiveSupplier.credit_days !== undefined
          ? Number(receiveSupplier.credit_days) : 30;
        const base = new Date(postedDate + 'T00:00:00Z');
        base.setUTCDate(base.getUTCDate() + days);
        dueDate = base.toISOString().slice(0, 10);
      }
      const companyRule = await companyLedger.assertPurchaseCompanyRule(conn, {
        allocations: body.company_allocations,
        invoiceTotal: totalAmount, supplierId: receiveSupplierId,
      });
      const [ins] = await conn.query(
        `INSERT INTO purchase_invoices (supplier_id, user_id, terminal_id, invoice_type, payment_method, posted_number, posted_date, due_date,
           remarks, invoice_number, invoice_amount, tax_percentage, tax_amount, discount_percentage, discount_amount,
           total_amount, total_paid, purchase_order_id, receipt_key, account_id,
           advance_tax_rate, advance_tax_amount, advance_tax_section, advance_tax_cpr_no,
           gst_amount, gst_claimable_amount, further_amount, fed_amount, wht_amount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [receiveSupplierId, req.user?.id ?? null, currentTerminalId(), invoiceType, paymentMethod, nextCode, postedDate, dueDate,
         body.remarks !== undefined ? body.remarks : (order.notes ?? null),
         body.invoice_number ?? nextCode,
         calc.invoice_amount, calc.tax_percentage ?? 0, calc.tax_amount ?? 0,
         calc.discount_percentage ?? 0, calc.discount_amount ?? 0, totalAmount,
         totalPaid, order.id, receiptKey,
         receiveAccount ? receiveAccount.id : null,
         adv && adv.amount > 0 ? adv.rate : null, advAmount,
         adv && adv.amount > 0 ? adv.section : null, advCprNo,
         calc.gst_amount || 0, calc.gst_claimable_amount || 0, calc.further_amount || 0,
         calc.fed_amount || 0, calc.wht_amount || 0]);
      const invoiceId = ins.insertId;
      const itemFields = ['purchase_invoice_id', 'product_id', 'batch', 'expiry', 'pack_quantity',
        'pack_size', 'unit_quantity', 'pack_purchase_price', 'unit_purchase_price', 'pack_sale_price',
        'unit_sale_price', 'pack_bonus', 'unit_bonus', 'item_discount_percentage', 'margin', 'sub_total',
        'avg_price', 'quantity', 'whole_sale_pack_price', 'whole_sale_unit_price', 'whole_sale_margin',
        'purchase_order_item_id',
        'gst_rate', 'gst_amount', 'gst_claimable', 'further_rate', 'further_amount',
        'adv_tax_rate', 'adv_tax_amount', 'fed_rate', 'fed_amount', 'wht_rate', 'wht_amount'];
      const itemRows = calc.items.map((it) => ({
        purchase_invoice_id: invoiceId,
        product_id: it.product_id,
        batch: it.batch ?? null,
        expiry: it.expiry ? String(it.expiry).slice(0, 10) : null,
        pack_quantity: Number(it.pack_quantity || 0),
        pack_size: it.pack_size !== undefined && it.pack_size !== null ? Number(it.pack_size) : null,
        unit_quantity: Number(it.unit_quantity || 0),
        pack_purchase_price: Number(it.pack_purchase_price || 0),
        unit_purchase_price: Number(it.unit_purchase_price || 0),
        pack_sale_price: Number(it.pack_sale_price || 0),
        unit_sale_price: Number(it.unit_sale_price || 0),
        pack_bonus: it.pack_bonus !== undefined && it.pack_bonus !== null ? Number(it.pack_bonus) : null,
        unit_bonus: it.unit_bonus !== undefined && it.unit_bonus !== null ? Number(it.unit_bonus) : null,
        item_discount_percentage: it.item_discount_percentage !== undefined && it.item_discount_percentage !== null ? Number(it.item_discount_percentage) : null,
        margin: 0,
        sub_total: Number(it.sub_total || 0),
        avg_price: Number(it.avg_price || 0),
        quantity: Number(it.quantity || 0),
        whole_sale_pack_price: it.whole_sale_pack_price !== undefined && it.whole_sale_pack_price !== null ? Number(it.whole_sale_pack_price) : null,
        whole_sale_unit_price: it.whole_sale_unit_price !== undefined && it.whole_sale_unit_price !== null ? Number(it.whole_sale_unit_price) : null,
        whole_sale_margin: null,
        purchase_order_item_id: it.purchase_order_item_id ? Number(it.purchase_order_item_id) : null,
        gst_rate: Number(it.gst_rate || 0),
        gst_amount: Number(it.gst_amount || 0),
        gst_claimable: Number(it.gst_claimable || 0),
        further_rate: Number(it.further_rate || 0),
        further_amount: Number(it.further_amount || 0),
        adv_tax_rate: Number(it.adv_tax_rate || 0),
        adv_tax_amount: Number(it.adv_tax_amount || 0),
        fed_rate: Number(it.fed_rate || 0),
        fed_amount: Number(it.fed_amount || 0),
        wht_rate: Number(it.wht_rate || 0),
        wht_amount: Number(it.wht_amount || 0),
      }));
      await bulkInsert(conn, 'purchase_invoice_items', itemRows, itemFields);
      // Batched stock-in, grouped by stock key (same shape as purchaseInvoices).
      const groups = new Map();
      for (const it of calc.items) {
        const key = [Number(it.product_id || 0), String(it.batch ?? '').trim(), String(it.expiry ?? '').trim().slice(0, 10), Number(it.pack_size || 0)].join('|');
        if (!groups.has(key)) groups.set(key, { product_id: Number(it.product_id), quantity: 0, avg_total: 0, avg_price: 0, source: it });
        const g = groups.get(key);
        const qty = Number(it.quantity || 0);
        const avg = Number(it.avg_price ?? it.unit_purchase_price ?? 0);
        g.quantity += qty;
        g.avg_total += qty * avg;
      }
      for (const g of groups.values()) {
        g.avg_price = g.quantity > 0 ? r2(g.avg_total / g.quantity) : 0;
        delete g.avg_total;
      }
      const [oldPriceRows] = await conn.query(
        `SELECT id, name, pack_sale_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price
           FROM products WHERE id IN (${[...groups.values()].map(() => '?').join(',') || 'NULL'})`,
        [...groups.values()].map((g) => g.product_id));
      await applyPurchaseChanges(conn, [...groups.values()].map((g) => ({
        product_id: g.product_id,
        delta: g.quantity,
        effCost: g.avg_price,
        batch: g.source.batch ?? null,
        expiry: g.source.expiry ?? null,
        pack_size: g.source.pack_size ?? null,
        pricing: g.source,
        storage_location_id: g.source.storage_location_id ?? null,
        rack: g.source.rack ?? null,
      })));
      await emitProductPriceUpdates(conn, {
        invoiceId, postedNumber: nextCode, source: 'purchase_order_receive',
        items: calc.items,
        oldById: new Map(oldPriceRows.map((r) => [Number(r.id), r])),
      });
      await syncProductSupplierLinks(conn, receiveSupplierId, calc.items);
      await fulfillUserDemands(conn, calc.items.map((i) => i.product_id));
      // Sync PO status per PurchaseOrderReceiving::sync. R13-BUG-02: a PO is
      // complete only when units AND bonus are fully received — checking
      // units alone stranded remaining bonus units as "received".
      const after = await loadOrderWithItems(conn, id);
      const complete = after.items.every((it) => it.received_quantity >= Number(it.ordered_quantity) && it.received_bonus >= Number(it.unit_bonus || 0));
      const newStatus = complete ? 'received' : 'partially_received';
      await conn.query(
        'UPDATE purchase_orders SET status = ?, received_by = COALESCE(received_by, ?), received_at = COALESCE(received_at, ?), updated_by = ? WHERE id = ?',
        [newStatus, req.user?.id ?? null, new Date().toISOString().slice(0, 19).replace('T', ' '), req.user?.id ?? null, id]);
      // SQ9-BUG-01 + SQ10-BUG-01: the receipt PI is created debit with
      // total_paid = total_amount, and the receipt must move the money the
      // direct-PI path moves: cash withdraws Cash in Hand, and a settled
      // non-cash method (bank_transfer / card / mobile_wallet / other)
      // withdraws the named account — via the same withdraw(). A cash
      // receipt may take Cash in Hand negative (Malik, 2026-12-12, exactly
      // like a direct PI); the overdraw guard still applies to non-cash
      // accounts and rolls the whole receipt back. A bank receipt with no (or a
      // nonexistent) account_id 422s instead of charging an arbitrary
      // account; a cheque receipt moves nothing (cheques move only once
      // cleared). Reverse/delete already read this log
      // (invoiceCashMoved), so reversing the receipt returns the money.
      if (totalPaid > 0 && (paymentMethod === 'cash' || SETTLED_NONCASH_METHODS.includes(paymentMethod))) {
        const piAccount = receiveAccount
          || await resolvePurchasePaymentAccount(conn, null, paymentMethod);
        await withdraw(conn, piAccount, totalPaid, 'purchase_invoice', invoiceId, `${piMethodLabel(paymentMethod)} purchase ${nextCode} paid`, req.user?.id, { allowNegative: piAccount.type === 'cash' });
      }
      if (invoiceType === 'credit') {
        await createSupplierInvoiceLedger(conn, {
          supplierId: receiveSupplierId, invoiceId, entryDate: postedDate,
          dueDate, postedNumber: nextCode,
          invoiceNumber: body.invoice_number ?? nextCode,
          total: totalAmount, paid: totalPaid,
        });
      }
      await emitSupplierChangedFromPo(conn, {
        invoiceId, postedNumber: nextCode, purchaseOrderId: order.id,
        poSupplierId: order.supplier_id, invoiceSupplierId: receiveSupplierId,
        source: 'purchase_order_receive',
      });
      let companyAllocations = [];
      if (companyRule.checked) {
        companyAllocations = await companyLedger.insertAllocations(conn, {
          id: invoiceId, supplier_id: receiveSupplierId,
          posted_date: postedDate, due_date: dueDate, posted_number: nextCode,
        }, companyRule.checked.allocations, req.user);
      }
      if (adv && adv.amount > 0) {
        await advanceTax.syncAdvanceTaxEntry(conn, {
          direction: 'paid', partyType: 'supplier', partyId: receiveSupplierId,
          partyName: advSupplier?.name || null,
          partyTaxNumber: advSupplier?.tax_number || null,
          invoiceType: 'purchase_invoice', invoiceId, invoiceNumber: nextCode,
          date: postedDate, rate: adv.rate, baseAmount: adv.base_amount,
          amount: adv.amount, mode: 'paid', atlStatus: adv.atl_status,
          cprNo: advCprNo, userId: req.user?.id, section: adv.section,
        });
      }
      const updated = await loadOrderWithItems(conn, id);
      const [invRows] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [invoiceId]);
      updated.purchase_invoice = invRows[0] || null;
      updated.receipt_key = receiptKey;
      updated.purchase_order_supplier_id = Number(order.supplier_id);
      updated.supplier_changed_from_po = Number(order.supplier_id) !== receiveSupplierId;
      updated.company_allocations = companyAllocations;
      updated.company_allocation_warning = companyRule.warning;
      return updated;
    });
    if (!result) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    // SWEEP2-A3-BUG-01 (race guard): two different POs receiving with the
    // same key concurrently can both pass the lookup above; the UNIQUE
    // index on purchase_invoices.receipt_key rejects the second insert —
    // answer 422 like POST /api/purchase-invoices does, not a 500.
    if (e.message && String(e.message).includes('receipt_key')) {
      return res.status(422).json({
        message: 'This receipt has already been saved. Open the Purchase Order to review its invoices.',
        errors: { receipt_key: ['This receipt has already been saved. Open the Purchase Order to review its invoices.'] },
      });
    }
    next(e);
  }
});

// POST /api/purchase-orders/:id/cancel
router.post('/:id/cancel', requirePerm('purchase-order.cancel'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const order = rows[0];
      const [[invCount]] = await conn.query(
        'SELECT COUNT(*) AS n FROM purchase_invoices WHERE purchase_order_id = ?', [id]);
      if (order.status !== 'ordered' || Number(invCount.n) > 0) {
        const e = new Error('Only unreceived orders can be cancelled.');
        e.status = 409; e.body = { message: 'Only unreceived orders can be cancelled.' };
        throw e;
      }
      await conn.query('UPDATE purchase_orders SET status = ?, updated_by = ? WHERE id = ?',
        ['cancelled', req.user?.id ?? null, id]);
      return loadOrderWithItems(conn, id);
    });
    if (!result) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/purchase-orders
router.get('/', requirePerm('purchase-order.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 20, 100);
    // R16-BUG-01: honour ?status= when present (validated against the status
    // enum); without it, keep the historical default of open orders only.
    // An invalid value is a 422 — it must never silently return the wrong set.
    const statusParam = String(req.query.status ?? '').trim();
    const where = [];
    const params = [];
    if (statusParam !== '') {
      if (!['ordered', 'partially_received', 'received', 'cancelled'].includes(statusParam)) {
        return validationError(res, { status: ['The selected status is invalid.'] });
      }
      where.push('purchase_orders.status = ?');
      params.push(statusParam);
    }
    // No explicit status: the default list is decided below, once the
    // still-to-receive expression exists. "All" must mean still to
    // receive (matching the Active / All count), not every row that is
    // not received — cancelled and fully invoiced orders made the list
    // total disagree with its own tab count (Malik, 2026-12-18).
    const supplier = String(req.query.supplier ?? req.query.search ?? req.query.q ?? '').trim();
    if (supplier !== '') {
      where.push(`EXISTS (SELECT 1 FROM suppliers s WHERE s.id = purchase_orders.supplier_id AND s.name LIKE ?)`);
      params.push(`%${supplier}%`);
    }
    // Malik 2026-12-18: the summary cards/tabs are filters, not labels.
    // Filtering must happen here, before pagination — filtering only the
    // loaded page hid matching orders on other pages and made the list
    // disagree with the card counts. A delivery bucket means exactly what
    // the cards count: status 'ordered' with quantity still to receive.
    const deliveryFilter = String(req.query.delivery_filter ?? 'all').trim() || 'all';
    if (!['all', 'overdue', 'today', 'upcoming', 'history'].includes(deliveryFilter)) {
      return validationError(res, { delivery_filter: ['The selected delivery filter is invalid.'] });
    }
    const deliveryDate = String(req.query.delivery_date ?? '').trim();
    if (deliveryDate !== '' && !isCalendarDate(deliveryDate)) {
      return validationError(res, { delivery_date: ['The delivery date is not a valid date.'] });
    }
    // Received quantity per order item, computed ONCE per query.
    // The old form inlined a correlated SUM subquery twice inside the
    // remaining-quantity expression, and the summary below repeated
    // that expression ~16 times: 32 subquery executions per order
    // item, each scanning purchase_invoice_items by product. On real
    // shop data the list took 2-3 minutes and, SQLite being
    // synchronous, blocked every other page (User Demands included)
    // behind it (Malik, 2026-12-21). This CTE only touches invoice
    // items on invoices linked to a purchase order, via indexes, and
    // every consumer below joins it. Semantics unchanged: linked
    // items match by purchase_order_item_id, unlinked items match by
    // product within the same order, reversed invoices excluded.
    const receivedCte = `WITH po_item_received AS (
       SELECT poi_id, COALESCE(SUM(qty), 0) AS received_qty FROM (
         SELECT pii.purchase_order_item_id AS poi_id, pii.unit_quantity AS qty
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
         JOIN purchase_order_items poi ON poi.id = pii.purchase_order_item_id
         WHERE pi.purchase_order_id = poi.purchase_order_id
           AND (pi.status IS NULL OR pi.status <> 'reversed')
         UNION ALL
         SELECT poi.id AS poi_id, pii.unit_quantity AS qty
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
         JOIN purchase_order_items poi
           ON poi.purchase_order_id = pi.purchase_order_id AND poi.product_id = pii.product_id
         WHERE pii.purchase_order_item_id IS NULL
           AND (pi.status IS NULL OR pi.status <> 'reversed')
       ) received_rows GROUP BY poi_id
     )`;
    const stillToReceiveFor = (poAlias, poiAlias) => `EXISTS (SELECT 1 FROM purchase_order_items ${poiAlias}
       LEFT JOIN po_item_received rec_${poiAlias} ON rec_${poiAlias}.poi_id = ${poiAlias}.id
       WHERE ${poiAlias}.purchase_order_id = ${poAlias}.id
         AND ${poiAlias}.ordered_quantity > COALESCE(rec_${poiAlias}.received_qty, 0))`;
    const stillToReceive = stillToReceiveFor('purchase_orders', 'poi_filter');
    const today = todayStr();
    if (deliveryDate !== '') {
      where.push("purchase_orders.status = 'ordered'", stillToReceive,
        'purchase_orders.expected_received_date = ?');
      params.push(deliveryDate);
    } else if (deliveryFilter === 'history') {
      // History is its own clear list: everything no longer still to
      // receive — cancelled, received, partly received, and ordered
      // orders already fully invoiced (remaining quantity zero).
      where.push(`NOT (purchase_orders.status = 'ordered' AND ${stillToReceive})`);
    } else if (deliveryFilter !== 'all') {
      where.push("purchase_orders.status = 'ordered'", stillToReceive);
      if (deliveryFilter === 'overdue') {
        where.push('purchase_orders.expected_received_date IS NOT NULL AND purchase_orders.expected_received_date < ?');
      } else if (deliveryFilter === 'today') {
        where.push('purchase_orders.expected_received_date = ?');
      } else {
        // Upcoming means after today only. It previously included Due
        // Today in the browser, so its rows never matched its count.
        where.push('purchase_orders.expected_received_date > ?');
      }
      params.push(today);
    } else if (statusParam === '') {
      // All = still to receive, exactly what Active Orders counts:
      // status 'ordered' with quantity remaining. Cancelled and fully
      // invoiced orders live under History, so tab count = list total.
      where.push("purchase_orders.status = 'ordered'", stillToReceive);
    }
    const totalAmountSub = `(SELECT COALESCE(SUM(ordered_quantity * unit_purchase_price * (1 - COALESCE(item_discount_percentage, 0) / 100.0)), 0)
       FROM purchase_order_items WHERE purchase_order_items.purchase_order_id = purchase_orders.id)`;
    const supplierNameSub = `(SELECT name FROM suppliers WHERE suppliers.id = purchase_orders.supplier_id LIMIT 1)`;
    let orderBy = 'purchase_orders.id DESC';
    switch (String(req.query.sort || 'newest')) {
      case 'oldest': orderBy = 'purchase_orders.id ASC'; break;
      case 'date_desc': orderBy = 'purchase_orders.date DESC, purchase_orders.id DESC'; break;
      case 'date_asc': orderBy = 'purchase_orders.date ASC, purchase_orders.id ASC'; break;
      case 'supplier_asc': orderBy = `${supplierNameSub} ASC, purchase_orders.id DESC`; break;
      case 'supplier_desc': orderBy = `${supplierNameSub} DESC, purchase_orders.id DESC`; break;
      case 'total_desc': orderBy = 'total_amount DESC, purchase_orders.id DESC'; break;
      case 'total_asc': orderBy = 'total_amount ASC, purchase_orders.id DESC'; break;
      case 'units_desc': orderBy = 'items_sum_ordered_quantity DESC, purchase_orders.id DESC'; break;
      case 'units_asc': orderBy = 'items_sum_ordered_quantity ASC, purchase_orders.id DESC'; break;
      case 'items_desc': orderBy = 'items_count DESC, purchase_orders.id DESC'; break;
      case 'items_asc': orderBy = 'items_count ASC, purchase_orders.id DESC'; break;
      case 'status_asc': orderBy = 'purchase_orders.status ASC, purchase_orders.id DESC'; break;
      case 'status_desc': orderBy = 'purchase_orders.status DESC, purchase_orders.id DESC'; break;
      case 'delivery_asc': orderBy = 'purchase_orders.expected_received_date ASC, purchase_orders.id DESC'; break;
      case 'delivery_desc': orderBy = 'purchase_orders.expected_received_date DESC, purchase_orders.id DESC'; break;
      case 'packs_desc': orderBy = 'total_packs DESC, purchase_orders.id DESC'; break;
      case 'packs_asc': orderBy = 'total_packs ASC, purchase_orders.id DESC'; break;
      default: orderBy = 'purchase_orders.id DESC';
    }
    const [[countRow]] = await pool.query(
      `${receivedCte} SELECT COUNT(*) AS n FROM purchase_orders WHERE ${where.join(' AND ')}`, params);
    const [rows] = await pool.query(
      `${receivedCte} SELECT purchase_orders.*,
              ${totalAmountSub} AS total_amount,
              (SELECT COUNT(*) FROM purchase_order_items WHERE purchase_order_items.purchase_order_id = purchase_orders.id) AS items_count,
              (SELECT COALESCE(SUM(ordered_quantity), 0) FROM purchase_order_items WHERE purchase_order_items.purchase_order_id = purchase_orders.id) AS items_sum_ordered_quantity,
              (SELECT COALESCE(SUM(ordered_quantity * 1.0 / CASE WHEN pack_size > 0 THEN pack_size ELSE 1 END), 0) FROM purchase_order_items WHERE purchase_order_items.purchase_order_id = purchase_orders.id) AS total_packs
       FROM purchase_orders WHERE ${where.join(' AND ')}
       ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const supplierIds = [...new Set(rows.map((r) => Number(r.supplier_id)))];
    const supById = new Map();
    if (supplierIds.length) {
      const [sups] = await pool.query(`SELECT * FROM suppliers WHERE id IN (${supplierIds.map(() => '?').join(',')})`, supplierIds);
      for (const s of sups) supById.set(Number(s.id), s);
    }
    const [invCounts] = rows.length
      ? await pool.query(
          `SELECT purchase_order_id, COUNT(*) AS n FROM purchase_invoices
           WHERE purchase_order_id IN (${rows.map(() => '?').join(',')}) GROUP BY purchase_order_id`,
          rows.map((r) => r.id))
      : [[]];
    const invCountByOrder = new Map(invCounts.map((r) => [Number(r.purchase_order_id), Number(r.n)]));
    const data = rows.map((r) => ({
      ...r,
      supplier: supById.get(Number(r.supplier_id)) || null,
      invoices_count: invCountByOrder.get(Number(r.id)) || 0,
    }));
    // Card summary over ALL orders still awaiting delivery (not just
    // this page), matching the list below: status 'ordered' only.
    // Partially received orders are deliberately excluded — their
    // delivery already arrived (supplier short-supplied the rest, which
    // is not coming), they are hidden from this list, and counting them
    // made the cards show 110 "overdue" deliveries that do not exist
    // plus a still-to-receive value for goods that will never arrive
    // (Malik, 2026-12-18). Cancelled/received excluded too. Respects
    // the supplier search.
    const summaryWhere = ["po.status = 'ordered'"];
    const summaryParams = [];
    if (supplier !== '') {
      summaryWhere.push(`EXISTS (SELECT 1 FROM suppliers s WHERE s.id = po.supplier_id AND s.name LIKE ?)`);
      summaryParams.push(`%${supplier}%`);
    }
    const remainingExpr = `(CASE WHEN poi.ordered_quantity > COALESCE(rec.received_qty, 0) THEN poi.ordered_quantity - COALESCE(rec.received_qty, 0) ELSE 0 END)`;
    const valueExpr = `${remainingExpr} * poi.unit_purchase_price * (1 - COALESCE(poi.item_discount_percentage, 0) / 100.0)`;
    const packsExpr = `${remainingExpr} * 1.0 / CASE WHEN poi.pack_size > 0 THEN poi.pack_size ELSE 1 END`;
    const [[sumRow]] = await pool.query(
      `${receivedCte} SELECT
         COUNT(DISTINCT CASE WHEN ${remainingExpr} > 0 THEN po.id END) AS active_orders,
         COUNT(DISTINCT CASE WHEN ${remainingExpr} > 0 AND po.expected_received_date IS NOT NULL AND po.expected_received_date < ? THEN po.id END) AS overdue_orders,
         COUNT(DISTINCT CASE WHEN ${remainingExpr} > 0 AND po.expected_received_date = ? THEN po.id END) AS due_today_orders,
         COUNT(DISTINCT CASE WHEN ${remainingExpr} > 0 AND po.expected_received_date > ? THEN po.id END) AS upcoming_orders,
         COALESCE(SUM(${valueExpr}), 0) AS committed_value,
         COALESCE(SUM(${packsExpr}), 0) AS packs_in_pipeline,
         COALESCE(SUM(CASE WHEN po.expected_received_date IS NOT NULL AND po.expected_received_date < ? THEN ${valueExpr} ELSE 0 END), 0) AS overdue_value,
         COALESCE(SUM(CASE WHEN po.expected_received_date IS NOT NULL AND po.expected_received_date < ? THEN ${packsExpr} ELSE 0 END), 0) AS overdue_packs,
         COALESCE(SUM(CASE WHEN po.expected_received_date = ? THEN ${valueExpr} ELSE 0 END), 0) AS due_today_value,
         COALESCE(SUM(CASE WHEN po.expected_received_date = ? THEN ${packsExpr} ELSE 0 END), 0) AS due_today_packs,
         COALESCE(SUM(CASE WHEN po.expected_received_date > ? THEN ${valueExpr} ELSE 0 END), 0) AS upcoming_value,
         COALESCE(SUM(CASE WHEN po.expected_received_date > ? THEN ${packsExpr} ELSE 0 END), 0) AS upcoming_packs,
         COUNT(DISTINCT CASE WHEN ${remainingExpr} > 0 AND po.expected_received_date = ? THEN po.id END) AS selected_date_orders,
         COALESCE(SUM(CASE WHEN po.expected_received_date = ? THEN ${valueExpr} ELSE 0 END), 0) AS selected_date_value,
         COALESCE(SUM(CASE WHEN po.expected_received_date = ? THEN ${packsExpr} ELSE 0 END), 0) AS selected_date_packs
       FROM purchase_orders po
       LEFT JOIN purchase_order_items poi ON poi.purchase_order_id = po.id
       LEFT JOIN po_item_received rec ON rec.poi_id = poi.id
       WHERE ${summaryWhere.join(' AND ')}`,
      [today, today, today, today, today, today, today, today, today, deliveryDate || today, deliveryDate || today, deliveryDate || today, ...summaryParams]);
    const [[histRow]] = await pool.query(
      `${receivedCte} SELECT COUNT(*) AS n FROM purchase_orders po
       WHERE NOT (po.status = 'ordered' AND ${stillToReceiveFor('po', 'poi_hist')})
       ${supplier !== '' ? 'AND EXISTS (SELECT 1 FROM suppliers s WHERE s.id = po.supplier_id AND s.name LIKE ?)' : ''}`,
      supplier !== '' ? [`%${supplier}%`] : []);
    const summary = {
      active_orders: Number(sumRow?.active_orders || 0),
      history_orders: Number(histRow?.n || 0),
      overdue_orders: Number(sumRow?.overdue_orders || 0),
      due_today_orders: Number(sumRow?.due_today_orders || 0),
      upcoming_orders: Number(sumRow?.upcoming_orders || 0),
      committed_value: Math.round(Number(sumRow?.committed_value || 0) * 100) / 100,
      packs_in_pipeline: Number(sumRow?.packs_in_pipeline || 0),
      // Per-bucket totals so Still to Receive / Packs follow the clicked
      // card/tab (Due Today shows today's money, not all open money).
      overdue_value: Math.round(Number(sumRow?.overdue_value || 0) * 100) / 100,
      overdue_packs: Number(sumRow?.overdue_packs || 0),
      due_today_value: Math.round(Number(sumRow?.due_today_value || 0) * 100) / 100,
      due_today_packs: Number(sumRow?.due_today_packs || 0),
      upcoming_value: Math.round(Number(sumRow?.upcoming_value || 0) * 100) / 100,
      upcoming_packs: Number(sumRow?.upcoming_packs || 0),
      selected_date_orders: deliveryDate ? Number(sumRow?.selected_date_orders || 0) : 0,
      selected_date_value: deliveryDate ? Math.round(Number(sumRow?.selected_date_value || 0) * 100) / 100 : 0,
      selected_date_packs: deliveryDate ? Number(sumRow?.selected_date_packs || 0) : 0,
    };
    res.json({ ...paginate(req, Number(countRow.n), data, perPage, page), summary });
  } catch (e) { next(e); }
});

// POST /api/purchase-orders
router.post('/', requirePerm('purchase-order.create'), async (req, res, next) => {
  try {
    const result = await withTx(async (conn) => {
      const { errors, data } = await validateOrder(conn, req.body || {});
      if (errors) vfail(errors);
      const [ins] = await conn.query(
        `INSERT INTO purchase_orders (supplier_id, date, expected_received_date, reference, notes, status, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, 'ordered', ?, ?)`,
        [data.supplier_id, data.date, data.expected_received_date, data.reference ?? null,
         data.notes ?? null, req.user?.id ?? null, req.user?.id ?? null]);
      const orderId = ins.insertId;
      const number = 'PO-' + String(orderId).padStart(5, '0');
      await conn.query('UPDATE purchase_orders SET number = ? WHERE id = ?', [number, orderId]);
      for (const it of data.items) {
        await conn.query(
          `INSERT INTO purchase_order_items (purchase_order_id, product_id, ordered_quantity, pack_size,
             unit_purchase_price, item_discount_percentage, unit_bonus) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [orderId, it.product_id, it.ordered_quantity, it.pack_size, it.unit_purchase_price,
           it.item_discount_percentage, it.unit_bonus]);
      }
      const productIds = [...new Set(data.items.map((i) => i.product_id))];
      if (productIds.length) {
        await conn.query(
          `UPDATE user_demands SET status = 'ordered' WHERE product_id IN (${productIds.map(() => '?').join(',')}) AND status = 'pending'`,
          productIds);
      }
      return loadOrderWithItems(conn, orderId);
    });
    res.status(201).json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/purchase-orders/:id
router.get('/:id', requirePerm('purchase-order.view'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const order = await loadOrderWithItems(pool, id);
    if (!order) return res.status(404).json({ message: 'Not found' });
    // Load brand on each item's product (Laravel: items.product.brand).
    const brandIds = [...new Set(order.items.map((i) => i.product?.brand_id).filter(Boolean))];
    const brandById = new Map();
    if (brandIds.length) {
      const [brands] = await pool.query(`SELECT * FROM brands WHERE id IN (${brandIds.map(() => '?').join(',')})`, brandIds);
      for (const b of brands) brandById.set(Number(b.id), b);
    }
    for (const it of order.items) {
      if (it.product) it.product.brand = it.product.brand_id ? (brandById.get(Number(it.product.brand_id)) || null) : null;
    }
    order.items = sortLinesByProductIds(order.items, await supplierSortProductIds(pool, order.supplier_id));
    res.json(serialize(order));
  } catch (e) { next(e); }
});

// PUT /api/purchase-orders/:id
router.put('/:id', requirePerm('purchase-order.update'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const order = rows[0];
      const [[invCount]] = await conn.query(
        'SELECT COUNT(*) AS n FROM purchase_invoices WHERE purchase_order_id = ?', [id]);
      if (order.status !== 'ordered' || Number(invCount.n) > 0) {
        const e = new Error('Only unreceived orders can be edited.');
        e.status = 409; e.body = { message: 'Only unreceived orders can be edited.' };
        throw e;
      }
      const { errors, data } = await validateOrder(conn, req.body || {}, true);
      if (errors) vfail(errors);
      await conn.query(
        `UPDATE purchase_orders SET supplier_id = ?, date = ?, expected_received_date = ?,
           reference = ?, notes = ?, updated_by = ? WHERE id = ?`,
        [data.supplier_id, data.date, data.expected_received_date, data.reference ?? null,
         data.notes ?? null, req.user?.id ?? null, id]);
      await conn.query('DELETE FROM purchase_order_items WHERE purchase_order_id = ?', [id]);
      for (const it of data.items) {
        await conn.query(
          `INSERT INTO purchase_order_items (purchase_order_id, product_id, ordered_quantity, pack_size,
             unit_purchase_price, item_discount_percentage, unit_bonus) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [id, it.product_id, it.ordered_quantity, it.pack_size, it.unit_purchase_price,
           it.item_discount_percentage, it.unit_bonus]);
      }
      const productIds = [...new Set(data.items.map((i) => i.product_id))];
      if (productIds.length) {
        await conn.query(
          `UPDATE user_demands SET status = 'ordered' WHERE product_id IN (${productIds.map(() => '?').join(',')}) AND status = 'pending'`,
          productIds);
      }
      return loadOrderWithItems(conn, id);
    });
    if (!result) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/purchase-orders/:id
router.delete('/:id', requirePerm('purchase-order.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    await withTx(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) {
        const e = new Error('Not found');
        e.status = 404; e.body = { message: 'Not found' };
        throw e;
      }
      const order = rows[0];
      // SQ6-BUG-10: the old guard counted ANY linked purchase invoice, even
      // fully reversed ones, so an effectively dead `ordered` PO could never
      // be deleted. Count only live (non-reversed) invoices. Reversed
      // invoices are audit history and stay — but their purchase_order_id
      // FK is ON DELETE RESTRICT, so unlink them first or the DELETE
      // itself would fail with a foreign-key error.
      const [[invCount]] = await conn.query(
        "SELECT COUNT(*) AS n FROM purchase_invoices WHERE purchase_order_id = ? AND (status IS NULL OR status != 'reversed')", [id]);
      if (!['ordered', 'cancelled'].includes(order.status) || Number(invCount.n) > 0) {
        const e = new Error('Received Purchase Orders cannot be deleted.');
        e.status = 409; e.body = { message: 'Received Purchase Orders cannot be deleted.' };
        throw e;
      }
      // SQ6-BUG-10 (continued): the reversed PI's LINES also reference this
      // PO's items (purchase_invoice_items.purchase_order_item_id, ON DELETE
      // RESTRICT), which would block the CASCADE delete of the PO's items.
      // Unlink those lines first, then the PIs, then the PO.
      await conn.query(
        `UPDATE purchase_invoice_items SET purchase_order_item_id = NULL
          WHERE purchase_order_item_id IN (SELECT id FROM purchase_order_items WHERE purchase_order_id = ?)
            AND purchase_invoice_id IN (SELECT id FROM purchase_invoices WHERE purchase_order_id = ? AND status = 'reversed')`,
        [id, id]);
      await conn.query(
        "UPDATE purchase_invoices SET purchase_order_id = NULL WHERE purchase_order_id = ? AND status = 'reversed'", [id]);
      await conn.query('DELETE FROM purchase_orders WHERE id = ?', [id]);
    });
    res.status(204).send();
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

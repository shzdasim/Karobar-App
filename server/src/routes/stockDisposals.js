// Stock disposals — port of App\Http\Controllers\StockDisposalController +
// App\Services\StockDisposalService. A voucher is created as `quarantined`
// (stock already deducted at creation, linked stock adjustment) or directly
// as `disposed`; quarantined vouchers are then finalized via /dispose or
// returned to sellable stock via /restore.
//
// NOTE: the Laravel service posts a non-cash P&L write-off Expense when a
// voucher is disposed with record_expense=true. That is skipped here: the
// `expenses` / `expense_categories` tables do not exist in this Node MySQL
// DB yet (Phase 3 accounting is a separate module) — same skip as
// src/routes/stockAdjustments.js. `expense_id` therefore stays null.
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { currentTerminalId } = require('../services/actorContext');
const { checkStringLengths } = require('../crud');
const { createSystemExpenseTx } = require('../services/expenseHelper');
const { bulkInsert, bulkUpdate } = require('../services/stock');

const router = express.Router();
router.use(authMiddleware);

const CAUSES = {
  shelf_expiry: 'Shelf Expiry (Expired Batch)',
  breakage_damage: 'Physical Breakage / Packaging Damage',
  temperature_spoilage: 'Cold-Chain / Temperature Spoilage',
  customer_return_defect: 'Defective Customer Return',
  manufacturer_recall: 'Manufacturer / Regulatory Recall',
  water_pest_damage: 'Moisture / Pest Contamination',
  theft_shrinkage: 'Unrecoverable Shrinkage / Pilferage',
  other: 'Other Cause',
};
const METHODS = {
  incineration: 'High-Temperature Incineration',
  chemical_neutralization: 'Chemical Neutralization / Encapsulation',
  municipal_waste: 'Authorized Bio-Hazard / Municipal Waste',
  supplier_destruction: 'Handed to Supplier (No Credit)',
  drain_flush: 'Authorized Dilution & Drain Flush',
  quarantine_holding: 'In Quarantine Bay (Pending Destruction)',
  other: 'Other Method',
};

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

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function fail422(message, errors) {
  const e = new Error(message);
  e.status = 422;
  e.body = errors ? { message: 'The given data was invalid.', errors } : { message };
  throw e;
}

function isNarcotic(product) {
  return ['yes', '1', 'true'].includes(String(product.narcotic ?? 'no').toLowerCase());
}

function resolveUnitCost(product) {
  let cost = Number(product.unit_purchase_price || 0);
  if (cost <= 0 && product.avg_price) cost = Number(product.avg_price);
  if (cost <= 0 && product.pack_purchase_price) {
    cost = Number(product.pack_purchase_price) / Math.max(1, Number(product.pack_size || 1));
  }
  return r2(Math.max(0, cost));
}

async function generateDisposalNumber(conn, dateStr) {
  const d = dateStr ? new Date(String(dateStr).slice(0, 10) + 'T00:00:00Z') : new Date();
  const prefix = `DSP-${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}-`;
  const [rows] = await conn.query(
    'SELECT disposal_number FROM stock_disposals WHERE disposal_number LIKE ? ORDER BY id DESC LIMIT 1',
    [`${prefix}%`]);
  let next = 1;
  if (rows.length) {
    const m = String(rows[0].disposal_number).match(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`));
    if (m) next = parseInt(m[1], 10) + 1;
  }
  return prefix + String(next).padStart(4, '0');
}

async function loadDisposal(conn, id) {
  const [rows] = await conn.query('SELECT * FROM stock_disposals WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const d = rows[0];
  const [items] = await conn.query(
    `SELECT sdi.*, p.id AS p_id, p.name AS p_name, p.product_code AS p_code, p.barcode AS p_barcode,
            p.narcotic AS p_narcotic, p.pack_size AS p_pack, p.unit_purchase_price AS p_upp, p.unit_sale_price AS p_usp
     FROM stock_disposal_items sdi LEFT JOIN products p ON p.id = sdi.product_id
     WHERE sdi.stock_disposal_id = ? ORDER BY sdi.id`, [id]);
  d.items = items.map((it) => ({
    ...it,
    product: it.p_id ? {
      id: it.p_id, name: it.p_name, product_code: it.p_code, barcode: it.p_barcode,
      narcotic: it.p_narcotic, pack_size: it.p_pack,
      unit_purchase_price: it.p_upp, unit_sale_price: it.p_usp,
    } : null,
    p_id: undefined, p_name: undefined, p_code: undefined, p_barcode: undefined,
    p_narcotic: undefined, p_pack: undefined, p_upp: undefined, p_usp: undefined,
  }));
  const [creator] = d.created_by ? await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [d.created_by]) : [[]];
  const [disposer] = d.disposed_by ? await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [d.disposed_by]) : [[]];
  const [restorer] = d.restored_by ? await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [d.restored_by]) : [[]];
  const [adj] = d.stock_adjustment_id
    ? await conn.query('SELECT id, posted_number, posted_date, total_worth FROM stock_adjustments WHERE id = ? LIMIT 1', [d.stock_adjustment_id])
    : [[]];
  d.creator = creator[0] || null;
  d.disposer = disposer[0] || null;
  d.restorer = restorer[0] || null;
  d.expense = null; // expenses table does not exist in the Node DB yet
  d.stock_adjustment = adj[0] || null;
  d.cause_label = CAUSES[d.cause] || String(d.cause || '').replace(/_/g, ' ');
  d.disposal_method_label = METHODS[d.disposal_method] || String(d.disposal_method || '').replace(/_/g, ' ');
  return d;
}

// GET /api/stock-disposals/new-code
router.get('/stock-disposals/new-code', requirePerm('stock-disposal.create'), async (req, res, next) => {
  try {
    res.json({
      disposal_number: await generateDisposalNumber(pool, req.query.date || null),
      causes: CAUSES,
      methods: METHODS,
    });
  } catch (e) { next(e); }
});

// GET /api/stock-disposals
router.get('/stock-disposals', requirePerm('stock-disposal.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 20, 100);
    const where = [];
    const params = [];
    if (req.query.status && req.query.status !== 'all') { where.push('d.status = ?'); params.push(req.query.status); }
    if (req.query.cause && req.query.cause !== 'all') { where.push('d.cause = ?'); params.push(req.query.cause); }
    if (req.query.disposal_method && req.query.disposal_method !== 'all') { where.push('d.disposal_method = ?'); params.push(req.query.disposal_method); }
    if (req.query.from) { where.push('d.disposal_date >= ?'); params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) { where.push('d.disposal_date <= ?'); params.push(String(req.query.to).slice(0, 10)); }
    if (req.query.has_narcotics === 'true' || req.query.has_narcotics === '1') { where.push('d.has_narcotics = 1'); }
    if (req.query.search) {
      const s = `%${String(req.query.search).trim()}%`;
      where.push(`(d.disposal_number LIKE ? OR d.reference_no LIKE ? OR d.witness_name LIKE ? OR d.notes LIKE ?
        OR EXISTS (SELECT 1 FROM stock_disposal_items i JOIN products p ON p.id = i.product_id
                   WHERE i.stock_disposal_id = d.id
                     AND (i.batch_number LIKE ? OR p.name LIKE ? OR p.product_code LIKE ?)))`);
      params.push(s, s, s, s, s, s, s);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM stock_disposals d${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT d.*, (SELECT COUNT(*) FROM stock_disposal_items i WHERE i.stock_disposal_id = d.id) AS items_count
       FROM stock_disposals d${whereSql} ORDER BY d.disposal_date DESC, d.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const now = new Date();
    const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const monthEndStr = `${monthEnd.getFullYear()}-${String(monthEnd.getMonth() + 1).padStart(2, '0')}-${String(monthEnd.getDate()).padStart(2, '0')}`;
    const [[qStats]] = await pool.query(
      "SELECT COUNT(*) AS count, COALESCE(SUM(total_qty), 0) AS qty, COALESCE(SUM(total_cost_value), 0) AS value FROM stock_disposals WHERE status = 'quarantined'");
    const [[mStats]] = await pool.query(
      "SELECT COUNT(*) AS count, COALESCE(SUM(total_qty), 0) AS qty, COALESCE(SUM(total_cost_value), 0) AS value FROM stock_disposals WHERE status = 'disposed' AND disposal_date BETWEEN ? AND ?",
      [monthStart, monthEndStr]);
    const [[aStats]] = await pool.query(
      "SELECT COUNT(*) AS count, COALESCE(SUM(total_cost_value), 0) AS value FROM stock_disposals WHERE status = 'disposed'");
    const [[narc]] = await pool.query(
      "SELECT COUNT(*) AS n FROM stock_disposals WHERE has_narcotics = 1 AND status IN ('quarantined', 'disposed')");
    const pagePayload = paginate(req, Number(cnt.n), rows.map((r) => ({ ...r, items_count: Number(r.items_count) })), perPage, page);
    res.json({
      disposals: pagePayload,
      summary: {
        quarantined_count: Number(qStats.count),
        quarantined_qty: Number(qStats.qty),
        quarantined_value: r2(Number(qStats.value)),
        disposed_month_count: Number(mStats.count),
        disposed_month_qty: Number(mStats.qty),
        disposed_month_value: r2(Number(mStats.value)),
        total_disposed_count: Number(aStats.count),
        total_writeoff_value: r2(Number(aStats.value)),
        narcotic_disposals_count: Number(narc.n),
      },
      causes: CAUSES,
      methods: METHODS,
    });
  } catch (e) { next(e); }
});

// GET /api/stock-disposals/:id
router.get('/stock-disposals/:id', requirePerm('stock-disposal.view'), async (req, res, next) => {
  try {
    const disposal = await loadDisposal(pool, req.params.id);
    if (!disposal) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(disposal));
  } catch (e) { next(e); }
});

// POST /api/stock-disposals
router.post('/stock-disposals', requirePerm('stock-disposal.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    // SQ9-BUG-03: the old presence-only check stored any string verbatim —
    // a disposal dated 2026-02-30 even got number DSP-202603-0001, rolled
    // forward from the impossible date. Same strict isCalendarDate
    // contract as PI posted_date / HR dates. No PUT path takes a date.
    if (!data.disposal_date) errors.disposal_date = ['The disposal date field is required.'];
    else if (!isCalendarDate(String(data.disposal_date))) errors.disposal_date = ['The disposal date is not a valid date.'];
    if (!['quarantined', 'disposed'].includes(data.status)) errors.status = ['The selected status is invalid.'];
    if (!Object.keys(CAUSES).includes(data.cause)) errors.cause = ['The selected cause is invalid.'];
    if (!Object.keys(METHODS).includes(data.disposal_method)) errors.disposal_method = ['The selected disposal method is invalid.'];
    if (!Array.isArray(data.items) || data.items.length < 1) errors.items = ['The items field is required.'];
    else {
      data.items.forEach((it, i) => {
        if (!it || !it.product_id) errors[`items.${i}.product_id`] = ['The items.' + i + '.product id field is required.'];
        if (!it || it.dispose_qty === undefined || it.dispose_qty === null || Number(it.dispose_qty) < 0.01) {
          errors[`items.${i}.dispose_qty`] = ['The items.' + i + '.dispose qty field is required and must be at least 0.01.'];
        }
        if (it && it.pack_size !== undefined && it.pack_size !== null && Number(it.pack_size) < 1) {
          errors[`items.${i}.pack_size`] = ['The items.' + i + '.pack size must be at least 1.'];
        }
      });
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'stock_disposals', { disposal_number: data.disposal_number, reference_no: data.reference_no, witness_name: data.witness_name, witness_designation: data.witness_designation })) return;
    for (const it of data.items) {
      // SQ7-BUG-03 audit: batch_number is VARCHAR(191) here and a
      // user-supplied value with no matching batch is stored as-is.
      if (await checkStringLengths(res, 'stock_disposal_items', { item_note: it.item_note, batch_number: it.batch_number })) return;
    }
    const disposalId = await withTx(async (conn) => {
      const status = data.status;
      const disposalDate = String(data.disposal_date).slice(0, 10);
      let disposalNumber = data.disposal_number && String(data.disposal_number).trim() !== ''
        ? String(data.disposal_number).trim()
        : await generateDisposalNumber(conn, disposalDate);
      const [[dup]] = await conn.query('SELECT id FROM stock_disposals WHERE disposal_number = ? LIMIT 1', [disposalNumber]);
      if (dup) disposalNumber = await generateDisposalNumber(conn, disposalDate);
      const cause = data.cause || 'shelf_expiry';
      const disposalMethod = data.disposal_method || (status === 'quarantined' ? 'quarantine_holding' : 'incineration');
      const recordExpense = data.record_expense === undefined ? true : Boolean(data.record_expense);

      // Validate + prepare every item (stock availability, narcotics, values).
      const prepared = [];
      let hasNarcotics = false;
      let totalQty = 0;
      let totalCostValue = 0;
      let totalRetailValue = 0;
      const unbatchedUsed = new Map();
      const batchUsed = new Map();
      for (let idx = 0; idx < data.items.length; idx++) {
        const row = data.items[idx];
        const disposeQty = Number(row.dispose_qty);
        const [pRows] = await conn.query('SELECT * FROM products WHERE id = ? FOR UPDATE', [row.product_id]);
        const product = pRows[0];
        if (!product) fail422(`Product #${row.product_id} not found.`);
        if (isNarcotic(product)) hasNarcotics = true;
        let batch = null;
        let batchNumber = row.batch_number && String(row.batch_number).trim() !== '' ? String(row.batch_number).trim() : null;
        let expiryDate = row.expiry_date ? String(row.expiry_date).slice(0, 10) : null;
        let previousQty;
        let remainingQty;
        if (row.batch_id) {
          const [bRows] = await conn.query(
            'SELECT * FROM batches WHERE product_id = ? AND id = ? FOR UPDATE', [product.id, row.batch_id]);
          batch = bRows[0] || null;
        } else if (batchNumber !== null) {
          const [bRows] = await conn.query(
            'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? FOR UPDATE', [product.id, batchNumber]);
          batch = bRows[0] || null;
        }
        // Audit 2026-12-17: a named batch that does not exist silently
        // fell back to disposing UNBATCHED stock (and stored the phantom
        // batch number), so the wrong pool shrank.
        if (!batch && (row.batch_id || batchNumber !== null)) {
          fail422(`Batch '${batchNumber || row.batch_id}' was not found for '${product.name}'.`,
            { [`items.${idx}.batch_number`]: [`Batch '${batchNumber || row.batch_id}' was not found for '${product.name}'.`] });
        }
        if (batch) {
          const alreadyUsed = batchUsed.get(Number(batch.id)) || 0;
          previousQty = Math.max(0, Number(batch.quantity || 0) - alreadyUsed);
          if (disposeQty > previousQty) {
            fail422(`Insufficient stock in batch '${batch.batch_number}' for '${product.name}'. Available: ${previousQty}, requested: ${disposeQty}.`,
              { [`items.${idx}.dispose_qty`]: [`Insufficient stock in batch '${batch.batch_number}' for '${product.name}'. Available: ${previousQty}, requested: ${disposeQty}.`] });
          }
          batchUsed.set(Number(batch.id), alreadyUsed + disposeQty);
          remainingQty = Math.max(0, previousQty - disposeQty);
          batchNumber = batch.batch_number;
          expiryDate = batch.expiry_date ? String(batch.expiry_date).slice(0, 10) : expiryDate;
        } else {
          // SQ7-BUG-02: an unbatched line is measured against the UNBATCHED
          // remainder (product qty minus batch sum), not the total product
          // quantity — otherwise a mixed voucher silently leaves the
          // unbatched qty behind (20 = ub 10 + batches 3+7 disposed as
          // [3,7,10] stayed 10 instead of 0).
          const alreadyUsed = unbatchedUsed.get(Number(product.id)) || 0;
          const [[sumRow]] = await conn.query(
            'SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ?', [product.id]);
          const totalBatchQty = Number(sumRow.s);
          const unbatchedAvailable = Math.max(0, Number(product.quantity || 0) - totalBatchQty);
          previousQty = Math.max(0, unbatchedAvailable - alreadyUsed);
          if (disposeQty > previousQty) {
            fail422(totalBatchQty > 0
              ? `Insufficient unbatched stock for '${product.name}' (unbatched available: ${previousQty}, batched stock: ${totalBatchQty}). Please select a specific batch to dispose.`
              : `Insufficient stock for '${product.name}'. Available: ${previousQty}, requested: ${disposeQty}.`,
              { [`items.${idx}.dispose_qty`]: ['Insufficient stock for disposal.'] });
          }
          unbatchedUsed.set(Number(product.id), alreadyUsed + disposeQty);
          remainingQty = Math.max(0, previousQty - disposeQty);
        }
        const packSize = Math.max(1, Number(row.pack_size ?? product.pack_size ?? 1));
        const unitCost = row.unit_purchase_price !== undefined && row.unit_purchase_price !== '' && row.unit_purchase_price !== null
          ? r2(Number(row.unit_purchase_price)) : resolveUnitCost(product);
        const unitSale = Number(product.unit_sale_price || 0);
        const costValue = r2(disposeQty * unitCost);
        const retailValue = r2(disposeQty * unitSale);
        totalQty = r2(totalQty + disposeQty);
        totalCostValue = r2(totalCostValue + costValue);
        totalRetailValue = r2(totalRetailValue + retailValue);
        prepared.push({
          product, batch, batchNumber, expiryDate, packSize, previousQty, disposeQty,
          remainingQty, unitCost, unitSale, costValue, retailValue,
          itemNote: row.item_note ?? null, batchId: batch ? batch.id : null,
        });
      }
      if (status === 'disposed' && hasNarcotics && !(data.witness_name && String(data.witness_name).trim() !== '')) {
        fail422('A witness name (Pharmacist / Supervisor) is mandatory when disposing controlled or narcotic products.',
          { witness_name: ['A witness name (Pharmacist / Supervisor) is mandatory when disposing controlled or narcotic products.'] });
      }
      const causeLabel = CAUSES[cause] || cause;
      const methodLabel = METHODS[disposalMethod] || disposalMethod;
      const adjNotePrefix = status === 'disposed'
        ? `[Stock Disposal ${disposalNumber} - ${causeLabel} via ${methodLabel}]`
        : `[Quarantine Hold ${disposalNumber} - ${causeLabel}]`;
      // 1. Linked stock adjustment header (movement reports reflect the deduction).
      const [adjIns] = await conn.query(
        'INSERT INTO stock_adjustments (posted_number, posted_date, note, total_worth, user_id, terminal_id) VALUES (?, ?, ?, ?, ?, ?)',
        [disposalNumber, disposalDate, `${adjNotePrefix}${data.notes ? ' ' + data.notes : ''}`.trim(), r2(totalCostValue), req.user.id, currentTerminalId()]);
      const adjId = adjIns.insertId;
      // 2. Disposal header.
      const [dIns] = await conn.query(
        `INSERT INTO stock_disposals
           (disposal_number, disposal_date, status, cause, disposal_method, reference_no, witness_name,
            witness_designation, notes, total_qty, total_cost_value, total_retail_value, has_narcotics,
            record_expense, stock_adjustment_id, expense_id, created_by, disposed_by, disposed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        [disposalNumber, disposalDate, status, cause, disposalMethod, data.reference_no ?? null,
         data.witness_name ?? null, data.witness_designation ?? null, data.notes ?? null,
         totalQty, totalCostValue, totalRetailValue, hasNarcotics ? 1 : 0, recordExpense ? 1 : 0,
         adjId, req.user.id,
         status === 'disposed' ? req.user.id : null,
         status === 'disposed' ? new Date() : null]);
      const newId = dIns.insertId;
      // 3. Items + stock deduction.
      const disposalItemRows = prepared.map((p) => ({
        stock_disposal_id: newId, product_id: p.product.id, batch_id: p.batchId,
        batch_number: p.batchNumber, expiry_date: p.expiryDate, pack_size: p.packSize,
        previous_qty: p.previousQty, dispose_qty: p.disposeQty, remaining_qty: p.remainingQty,
        unit_purchase_price: p.unitCost, unit_sale_price: p.unitSale,
        cost_value: p.costValue, retail_value: p.retailValue, item_note: p.itemNote,
      }));
      await bulkInsert(conn, 'stock_disposal_items', disposalItemRows,
        ['stock_disposal_id', 'product_id', 'batch_id', 'batch_number', 'expiry_date', 'pack_size',
         'previous_qty', 'dispose_qty', 'remaining_qty', 'unit_purchase_price', 'unit_sale_price',
         'cost_value', 'retail_value', 'item_note']);
      const adjItemRows = prepared.map((p) => ({
        stock_adjustment_id: adjId, product_id: p.product.id, batch_number: p.batchNumber,
        expiry: p.expiryDate, pack_size: p.packSize, previous_qty: p.previousQty,
        actual_qty: p.remainingQty, diff_qty: -p.disposeQty,
        unit_purchase_price: p.unitCost, worth_adjusted: p.costValue,
      }));
      await bulkInsert(conn, 'stock_adjustment_items', adjItemRows,
        ['stock_adjustment_id', 'product_id', 'batch_number', 'expiry', 'pack_size',
         'previous_qty', 'actual_qty', 'diff_qty', 'unit_purchase_price', 'worth_adjusted']);
      const touched = new Set();
      const batchSetQty = new Map();
      // SQ6-BUG-02 (R18-BUG-01 class, mirrored from stockAdjustments.js):
      // the trailing sync below overwrites batch-only products with the
      // batch-quantity sum, silently destroying the unbatched remainder
      // (qty 20 = 10 unbatched + batches 3+7 became 8 after disposing 2
      // from a batch). Capture each touched product's unbatched remainder
      // BEFORE any quantity is written, and sync every touched product to
      // unbatchedAfter + batch sum — never the batch sum alone, and never
      // the unbatched remainder alone (SQ7-BUG-02: a mixed voucher that
      // only partly disposes its batches would otherwise lose the
      // surviving batch qty from the product total).
      const unbatchedBeforeByProduct = new Map();
      const unbatchedDisposedByProduct = new Map();
      for (const p of prepared) {
        const pid = Number(p.product.id);
        touched.add(pid);
        if (p.batch) {
          batchSetQty.set(Number(p.batch.id), p.remainingQty);
        } else {
          unbatchedDisposedByProduct.set(pid, (unbatchedDisposedByProduct.get(pid) || 0) + p.disposeQty);
        }
        if (unbatchedBeforeByProduct.has(pid)) continue;
        const [[sumRow]] = await conn.query(
          'SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ?', [pid]);
        unbatchedBeforeByProduct.set(pid,
          Math.max(0, Number(p.product.quantity || 0) - Number(sumRow.s || 0)));
      }
      const batchUpdates = [...batchSetQty.entries()].map(([id, quantity]) => ({ id, quantity }));
      if (batchUpdates.length) await bulkUpdate(conn, 'batches', batchUpdates, ['quantity']);
      for (const pid of touched) {
        const [allBatches] = await conn.query('SELECT quantity FROM batches WHERE product_id = ?', [pid]);
        const sum = allBatches.reduce((s, b) => s + Number(b.quantity || 0), 0);
        const qty = Math.max(0, (unbatchedBeforeByProduct.get(pid) || 0)
          - (unbatchedDisposedByProduct.get(pid) || 0)) + sum;
        await conn.query(
          qty <= 0
            ? 'UPDATE products SET quantity = ?, avg_price = 0, margin = 0, whole_sale_margin = 0 WHERE id = ?'
            : 'UPDATE products SET quantity = ? WHERE id = ?',
          [qty, pid]);
      }
      if (status === 'disposed' && recordExpense && r2(totalCostValue) > 0) {
        const causeLabel = CAUSES[cause] || cause;
        const methodLabel = METHODS[disposalMethod] || disposalMethod;
        const expenseId = await createSystemExpenseTx(conn, {
          categoryName: 'Stock Write-Off / Shrinkage',
          categoryDescription: 'Inventory disposal and stock shrinkage write-offs',
          amount: r2(totalCostValue),
          date: todayStr(),
          paymentMethod: 'other',
          referenceNumber: disposalNumber,
          description: `Stock Disposal ${disposalNumber} (${causeLabel} via ${methodLabel})`,
          userId: req.user.id,
          withdrawAccount: false,
        });
        if (expenseId) {
          await conn.query('UPDATE stock_disposals SET expense_id = ? WHERE id = ?', [expenseId, newId]);
        }
      }
      return newId;
    });
    const disposal = await loadDisposal(pool, disposalId);
    res.status(201).json({
      message: disposal.status === 'disposed'
        ? `Stock disposal ${disposal.disposal_number} finalized and written off successfully.`
        : `Stock moved to Quarantine (${disposal.disposal_number}) and isolated from sellable inventory.`,
      disposal: serialize(disposal),
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/stock-disposals/:id/dispose
router.post('/stock-disposals/:id/dispose', requirePerm('stock-disposal.dispose'), async (req, res, next) => {
  try {
    const disposal = await loadDisposal(pool, req.params.id);
    if (!disposal) return res.status(404).json({ message: 'Not found' });
    const data = req.body || {};
    const errors = {};
    if (!Object.keys(METHODS).includes(data.disposal_method)) errors.disposal_method = ['The selected disposal method is invalid.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'stock_disposals', { witness_name: data.witness_name, witness_designation: data.witness_designation })) return;
    if (disposal.status !== 'quarantined') {
      fail422(`Only quarantined vouchers can be finalized for disposal. Current status: ${disposal.status}.`);
    }
    let method = data.disposal_method;
    if (method === 'quarantine_holding') method = 'incineration';
    const witnessName = data.witness_name !== undefined ? String(data.witness_name).trim() : disposal.witness_name;
    if (disposal.has_narcotics && !witnessName) {
      fail422('A witness name (Pharmacist / Supervisor) is mandatory when disposing controlled or narcotic products.',
        { witness_name: ['A witness name (Pharmacist / Supervisor) is mandatory when disposing controlled or narcotic products.'] });
    }
    const notes = data.notes !== undefined && data.notes !== null ? data.notes : disposal.notes;
    await withTx(async (conn) => {
      const [lockedRows] = await conn.query('SELECT status FROM stock_disposals WHERE id = ? FOR UPDATE', [disposal.id]);
      if (!lockedRows.length || lockedRows[0].status !== 'quarantined') {
        fail422(`Only quarantined vouchers can be finalized for disposal. Current status: ${lockedRows[0]?.status || 'unknown'}.`);
      }
      await conn.query(
        `UPDATE stock_disposals SET status = 'disposed', disposal_method = ?, witness_name = ?,
           witness_designation = ?, notes = ?, record_expense = ?, disposed_by = ?, disposed_at = NOW() WHERE id = ?`,
        [method,
         witnessName || null,
         data.witness_designation !== undefined ? data.witness_designation : disposal.witness_designation,
         notes, data.record_expense !== undefined ? (data.record_expense ? 1 : 0) : disposal.record_expense,
         req.user.id, disposal.id]);
      if (disposal.stock_adjustment_id) {
        const causeLabel = CAUSES[disposal.cause] || disposal.cause;
        const methodLabel = METHODS[method] || method;
        await conn.query('UPDATE stock_adjustments SET note = ? WHERE id = ?',
          [`[Stock Disposal ${disposal.disposal_number} - ${causeLabel} via ${methodLabel}] ${(notes || '')}`.trim(),
           disposal.stock_adjustment_id]);
      }
      const shouldRecordExpense = data.record_expense !== undefined ? !!data.record_expense : !!disposal.record_expense;
      const writeOffAmount = r2(disposal.total_cost_value || 0);
      if (shouldRecordExpense && writeOffAmount > 0) {
        const causeLabel = CAUSES[disposal.cause] || disposal.cause;
        const methodLabel = METHODS[method] || method;
        const expenseId = await createSystemExpenseTx(conn, {
          categoryName: 'Stock Write-Off / Shrinkage',
          categoryDescription: 'Inventory disposal and stock shrinkage write-offs',
          amount: writeOffAmount,
          date: todayStr(),
          paymentMethod: 'other',
          referenceNumber: disposal.disposal_number,
          description: `Stock Disposal ${disposal.disposal_number} (${causeLabel} via ${methodLabel})`,
          userId: req.user.id,
          withdrawAccount: false,
        });
        if (expenseId) {
          await conn.query('UPDATE stock_disposals SET expense_id = ? WHERE id = ?', [expenseId, disposal.id]);
        }
      }
    });
    const updated = await loadDisposal(pool, disposal.id);
    res.json({
      message: `Quarantine voucher ${updated.disposal_number} has been permanently disposed and written off.`,
      disposal: serialize(updated),
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/stock-disposals/:id/restore
router.post('/stock-disposals/:id/restore', requirePerm('stock-disposal.restore'), async (req, res, next) => {
  try {
    const disposal = await loadDisposal(pool, req.params.id);
    if (!disposal) return res.status(404).json({ message: 'Not found' });
    if (disposal.status !== 'quarantined') {
      fail422(`Only quarantined vouchers can be restored to stock. Current status: ${disposal.status}.`);
    }
    const reason = req.body?.reason ? String(req.body.reason) : null;
    await withTx(async (conn) => {
      const [lockedRows] = await conn.query('SELECT status FROM stock_disposals WHERE id = ? FOR UPDATE', [disposal.id]);
      if (!lockedRows.length || lockedRows[0].status !== 'quarantined') {
        fail422(`Only quarantined vouchers can be restored to stock. Current status: ${lockedRows[0]?.status || 'unknown'}.`);
      }
      const touched = new Set();
      // SQ6-BUG-02 (R18-BUG-01 class, mirrored from stockAdjustments.js
      // DELETE): the trailing sync below overwrites batch-only products
      // with the batch-quantity sum, so a restore returned qty 10 (= batch
      // sum 3+7) instead of 20. SQ7-BUG-02: the same sync skipped products
      // with an unbatched line entirely, so restoring a mixed voucher
      // after the create fix would leave qty 10 instead of 20 (the batch
      // restores never reach the product total). Capture each touched
      // product's batch sum BEFORE restoring, then sync every touched
      // product to (product qty after the loop − batch sum before) +
      // batch sum after.
      const restoreBatchSumBefore = new Map();
      for (const item of disposal.items) {
        const pid = Number(item.product_id);
        if (restoreBatchSumBefore.has(pid)) continue;
        const [[sumRow]] = await conn.query(
          'SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ?', [pid]);
        restoreBatchSumBefore.set(pid, Number(sumRow.s || 0));
      }
      for (const item of disposal.items) {
        const [pRows] = await conn.query('SELECT * FROM products WHERE id = ? FOR UPDATE', [item.product_id]);
        const product = pRows[0];
        if (!product) continue;
        let batch = null;
        if (item.batch_id) {
          const [bRows] = await conn.query(
            'SELECT * FROM batches WHERE product_id = ? AND id = ? FOR UPDATE', [product.id, item.batch_id]);
          batch = bRows[0] || null;
        } else if (item.batch_number) {
          const [bRows] = await conn.query(
            'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? FOR UPDATE', [product.id, item.batch_number]);
          batch = bRows[0] || null;
        }
        if (batch) {
          await conn.query('UPDATE batches SET quantity = quantity + ? WHERE id = ?',
            [Number(item.dispose_qty), batch.id]);
        } else {
          const newQty = Number(product.quantity || 0) + Number(item.dispose_qty);
          await conn.query('UPDATE products SET quantity = ? WHERE id = ?', [newQty, product.id]);
        }
        touched.add(Number(product.id));
      }
      for (const pid of touched) {
        const [pRows] = await conn.query('SELECT quantity FROM products WHERE id = ? FOR UPDATE', [pid]);
        const [allBatches] = await conn.query('SELECT quantity FROM batches WHERE product_id = ?', [pid]);
        const sum = allBatches.reduce((s, b) => s + Number(b.quantity || 0), 0);
        // SQ6-BUG-02 / SQ7-BUG-02: unbatched remainder after the loop
        // (= product qty after the loop minus the pre-restore batch sum)
        // plus the post-restore batch sum — never the batch sum alone,
        // and never the product qty alone when batches were restored.
        const qty = Math.max(0, Number(pRows[0]?.quantity || 0) - (restoreBatchSumBefore.get(pid) || 0)) + sum;
        await conn.query('UPDATE products SET quantity = ? WHERE id = ?', [qty, pid]);
      }
      // Remove the linked stock adjustment so adjustment reports reflect restoration.
      if (disposal.stock_adjustment_id) {
        await conn.query('DELETE FROM stock_adjustment_items WHERE stock_adjustment_id = ?', [disposal.stock_adjustment_id]);
        await conn.query('DELETE FROM stock_adjustments WHERE id = ?', [disposal.stock_adjustment_id]);
      }
      const notes = reason
        ? `${disposal.notes ? disposal.notes + '\n' : ''}[Restored to Shelf: ${reason}]`
        : disposal.notes;
      await conn.query(
        "UPDATE stock_disposals SET status = 'restored', stock_adjustment_id = NULL, restored_by = ?, restored_at = NOW(), notes = ? WHERE id = ?",
        [req.user.id, notes, disposal.id]);
    });
    const updated = await loadDisposal(pool, disposal.id);
    res.json({
      message: `Quarantine voucher ${updated.disposal_number} restored to sellable stock.`,
      disposal: serialize(updated),
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

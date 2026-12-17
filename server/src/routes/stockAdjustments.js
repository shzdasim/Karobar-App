// Stock adjustments — port of App\Http\Controllers\StockAdjustmentController.
// Adjustments are immutable audit records: update aborts 405, delete reverses
// the recorded diffs. Shrinkage-expense sync is skipped: the `expenses`
// table does not exist yet (Phase 3). Stocktake/disposal link checks are
// skipped for the same reason (those tables do not exist yet).
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { currentTerminalId } = require('../services/actorContext');
const { checkStringLengths } = require('../crud');
const { bulkUpdate, bulkInsert } = require('../services/stock');
const { r2 } = require('../services/invoiceCalc');
const { createSystemExpenseTx, deleteSystemExpenseByRefTx } = require('../services/expenseHelper');

const router = express.Router();
router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) return res.status(404).json({ message: 'Stock adjustment not found' });
  next();
});
router.use(authMiddleware);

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

// Set product quantities in bulk. Rows hitting zero also reset avg/margins
// (Laravel setProductQty); rows above zero keep their price columns —
// bulkUpdate would write NULL for any field missing from a row, so the two
// groups are updated with different field lists.
async function applyProductQuantities(conn, updates) {
  const zero = updates.filter((u) => u.quantity <= 0)
    .map((u) => ({ id: u.id, quantity: u.quantity, avg_price: 0, margin: 0, whole_sale_margin: 0 }));
  const rest = updates.filter((u) => u.quantity > 0);
  if (rest.length) await bulkUpdate(conn, 'products', rest, ['quantity']);
  if (zero.length) await bulkUpdate(conn, 'products', zero, ['quantity', 'avg_price', 'margin', 'whole_sale_margin']);
}

async function loadAdjustment(conn, id) {
  const [rows] = await conn.query('SELECT * FROM stock_adjustments WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const adj = rows[0];
  const [userRows] = await conn.query('SELECT id, name, email FROM users WHERE id = ? LIMIT 1', [adj.user_id]);
  const [itemRows] = await conn.query(
    `SELECT sai.*, p.name AS product_name FROM stock_adjustment_items sai
     LEFT JOIN products p ON p.id = sai.product_id
     WHERE sai.stock_adjustment_id = ? ORDER BY sai.id`, [id]);
  const [cnt] = await conn.query('SELECT COUNT(*) AS n FROM stock_adjustment_items WHERE stock_adjustment_id = ?', [id]);
  return {
    ...adj,
    user: userRows[0] || null,
    items: itemRows.map((it) => ({
      ...it,
      product: it.product_id ? { id: it.product_id, name: it.product_name } : null,
    })),
    items_count: Number(cnt[0].n),
    stocktake_session: null,
    stock_disposal: null,
    expense: null,
  };
}

// GET /api/stock-adjustments/new-code
router.get('/new-code', requirePerm('stock-adjustment.create'), async (req, res, next) => {
  try {
    const [[row]] = await pool.query(
      "SELECT posted_number FROM stock_adjustments WHERE posted_number LIKE 'STADJ-%' ORDER BY id DESC LIMIT 1");
    let nextNum = 1;
    if (row?.posted_number) {
      const m = /^STADJ-(\d+)$/.exec(row.posted_number);
      if (m) nextNum = parseInt(m[1], 10) + 1;
    }
    res.json({ posted_number: 'STADJ-' + String(nextNum).padStart(5, '0') });
  } catch (e) { next(e); }
});

// GET /api/stock-adjustments
router.get('/', requirePerm('stock-adjustment.view'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const search = String(req.query.search || '').trim();
    const { perPage, page, offset } = pageParams(req, 50, 200);
    const where = [];
    const params = [];
    if (q !== '') {
      where.push('(posted_number LIKE ? OR note LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }
    // SQ7-BUG-05: ?search= was silently ignored (total = all rows) — the
    // behaviour behind Incident I-1. Match posted number, note, or product
    // name, consistent with the SQ2-BUG-01 returns fix.
    if (search !== '') {
      const s = `%${search}%`;
      where.push(`(posted_number LIKE ? OR note LIKE ?
        OR EXISTS (SELECT 1 FROM stock_adjustment_items sai JOIN products p ON p.id = sai.product_id
                   WHERE sai.stock_adjustment_id = stock_adjustments.id AND p.name LIKE ?))`);
      params.push(s, s, s);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM stock_adjustments${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT * FROM stock_adjustments${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const out = [];
    for (const row of rows) {
      const [u] = await pool.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [row.user_id]);
      const [c] = await pool.query('SELECT COUNT(*) AS n FROM stock_adjustment_items WHERE stock_adjustment_id = ?', [row.id]);
      out.push({
        ...row,
        user: u[0] || null,
        items_count: Number(c[0].n),
        stocktake_session: null,
        stock_disposal: null,
        expense: null,
      });
    }
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

// GET /api/stock-adjustments/:id
router.get('/:id', requirePerm('stock-adjustment.view'), async (req, res, next) => {
  try {
    const adj = await loadAdjustment(pool, req.params.id);
    if (!adj) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(adj));
  } catch (e) { next(e); }
});

// POST /api/stock-adjustments
router.post('/', requirePerm('stock-adjustment.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!data.posted_number) errors.posted_number = ['The posted number field is required.'];
    else {
      const [dup] = await pool.query('SELECT id FROM stock_adjustments WHERE posted_number = ? LIMIT 1', [data.posted_number]);
      if (dup.length) errors.posted_number = ['The posted number has already been taken.'];
    }
    // SQ9-BUG-03: the old presence-only check stored any string verbatim
    // (2026-02-30, 'not-a-date'). Same strict isCalendarDate contract as
    // PI posted_date / HR dates. PUT is 405 (immutable), so POST is the
    // only date path here.
    if (!data.posted_date) errors.posted_date = ['The posted date field is required.'];
    else if (!isCalendarDate(String(data.posted_date))) errors.posted_date = ['The posted date is not a valid date.'];
    if (!data.note || String(data.note).trim() === '') errors.note = ['The note field is required.'];
    else if (String(data.note).length > 2000) errors.note = ['The note must not be greater than 2000 characters.'];
    if (!Array.isArray(data.items) || data.items.length < 1) {
      errors.items = ['The items field is required.'];
    } else {
      data.items.forEach((it, i) => {
        if (!it || it.product_id === undefined || it.product_id === null) errors[`items.${i}.product_id`] = ['The items.' + i + '.product id field is required.'];
        // Audit 2026-12-17: NaN actual_qty passed '< 0' and poisoned stock;
        // duplicate product/batch rows double-counted worth and the delete
        // reversal then moved stock twice.
        if (!it || it.actual_qty === undefined || it.actual_qty === null || it.actual_qty === '' || !Number.isFinite(Number(it.actual_qty)) || Number(it.actual_qty) < 0) errors[`items.${i}.actual_qty`] = ['The items.' + i + '.actual qty field is required and must be at least 0.'];
        if (it && it.unit_purchase_price !== undefined && it.unit_purchase_price !== null && it.unit_purchase_price !== ''
          && (!Number.isFinite(Number(it.unit_purchase_price)) || Number(it.unit_purchase_price) < 0)) {
          errors[`items.${i}.unit_purchase_price`] = ['The items.' + i + '.unit purchase price must be at least 0.'];
        }
        // SQ12 sweep: a supplied item expiry creates a batch with that
        // expiry verbatim when the batch does not exist yet — 2026-02-30
        // became a real batch expiry_date. Same strict calendar contract.
        // Only when supplied; empty expiry stays allowed (existing batch
        // resolves it, or the new-batch check below 422s without one).
        if (it && it.expiry !== undefined && it.expiry !== null && String(it.expiry).trim() !== ''
          && !isCalendarDate(String(it.expiry).slice(0, 10))) errors[`items.${i}.expiry`] = ['The items.' + i + '.expiry is not a valid date.'];
      });
    }
    if (Array.isArray(data.items)) {
      const seenRows = new Set();
      data.items.forEach((it, i) => {
        if (!it || it.product_id === undefined || it.product_id === null) return;
        const key = `${Number(it.product_id)}|${String(it.batch_number || '').trim()}`;
        if (seenRows.has(key)) errors[`items.${i}.product_id`] = ['Duplicate adjustment row for this product/batch — combine them into one row.'];
        seenRows.add(key);
      });
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    // SQ7-BUG-03: this route never called checkStringLengths (SQ1-BUG-02
    // class) — a 300-char batch_number was accepted into VARCHAR(255).
    if (await checkStringLengths(res, 'stock_adjustments', { posted_number: data.posted_number, note: data.note })) return;
    for (const it of data.items) {
      if (await checkStringLengths(res, 'stock_adjustment_items', { batch_number: it.batch_number })) return;
    }
    const result = await withTx(async (conn) => {
      const [ins] = await conn.query(
        'INSERT INTO stock_adjustments (posted_number, posted_date, note, total_worth, user_id, terminal_id) VALUES (?, ?, ?, 0, ?, ?)',
        [data.posted_number, String(data.posted_date).slice(0, 10), data.note, req.user.id, currentTerminalId()]);
      const adjId = ins.insertId;

      // Load all products + the referenced batches once (FOR UPDATE).
      const productIds = [...new Set(data.items.map((r) => Number(r.product_id)))];
      const [products] = await conn.query(
        `SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')}) FOR UPDATE`, productIds);
      const prodById = new Map(products.map((p) => [Number(p.id), p]));
      for (const pid of productIds) {
        if (!prodById.has(pid)) {
          const e = new Error('Validation failed');
          e.status = 422;
          e.body = { message: 'The given data was invalid.', errors: { [`items`]: [`The selected product ${pid} is invalid.`] } };
          throw e;
        }
      }
      const batchKeys = data.items
        .filter((r) => String(r.batch_number || '').trim() !== '')
        .map((r) => ({ product_id: Number(r.product_id), batch_number: String(r.batch_number).trim() }));
      const batchByKey = new Map();
      if (batchKeys.length) {
        const conds = batchKeys.map(() => '(product_id = ? AND batch_number = ?)').join(' OR ');
        const params = batchKeys.flatMap((k) => [k.product_id, k.batch_number]);
        const [batches] = await conn.query(`SELECT * FROM batches WHERE ${conds} FOR UPDATE`, params);
        for (const b of batches) batchByKey.set(`${b.product_id}|${b.batch_number}`, b);
      }

      const itemRows = [];
      let totalWorth = 0;
      // productId -> new product quantity (set, not delta)
      const productSetQty = new Map();
      // batchKey -> { row (existing or new), quantity }
      const batchSetQty = new Map();
      const touchedProducts = new Set();
      const hasUnbatchedRow = new Set();

      for (const row of data.items) {
        const product = prodById.get(Number(row.product_id));
        const useBatch = String(row.batch_number || '').trim() !== '';
        const unitCost = Number(row.unit_purchase_price ?? product.unit_purchase_price ?? 0);
        let previous;
        let actual = Number(row.actual_qty);
        if (useBatch) {
          const key = `${product.id}|${String(row.batch_number).trim()}`;
          const batch = batchByKey.get(key);
          previous = batch ? Number(batch.quantity || 0) : 0;
          const diff = actual - previous;
          const worth = Math.abs(diff) * unitCost;
          totalWorth += worth;
          itemRows.push({
            stock_adjustment_id: adjId, product_id: product.id,
            batch_number: String(row.batch_number).trim(),
            expiry: row.expiry ? String(row.expiry).slice(0, 10) : null,
            pack_size: row.pack_size !== undefined && row.pack_size !== null ? Number(row.pack_size) : null,
            previous_qty: previous, actual_qty: actual, diff_qty: diff,
            unit_purchase_price: unitCost, worth_adjusted: worth,
          });
          if (!batch && (!row.expiry || String(row.expiry).trim() === '')) {
            const e = new Error('Validation failed');
            e.status = 422;
            e.body = { message: 'The given data was invalid.', errors: { items: ['Expiry date is required when creating a new batch.'] } };
            throw e;
          }
          batchSetQty.set(key, { batch, quantity: actual, expiry: row.expiry ? String(row.expiry).slice(0, 10) : null });
        } else {
          previous = Number(product.quantity ?? 0);
          const diff = actual - previous;
          const worth = Math.abs(diff) * unitCost;
          totalWorth += worth;
          itemRows.push({
            stock_adjustment_id: adjId, product_id: product.id,
            batch_number: null, expiry: null,
            pack_size: row.pack_size !== undefined && row.pack_size !== null ? Number(row.pack_size) : null,
            previous_qty: previous, actual_qty: actual, diff_qty: diff,
            unit_purchase_price: unitCost, worth_adjusted: worth,
          });
          productSetQty.set(product.id, actual);
          hasUnbatchedRow.add(product.id);
        }
        touchedProducts.add(product.id);
      }
      await bulkInsert(conn, 'stock_adjustment_items', itemRows,
        ['stock_adjustment_id', 'product_id', 'batch_number', 'expiry', 'pack_size',
         'previous_qty', 'actual_qty', 'diff_qty', 'unit_purchase_price', 'worth_adjusted']);

      // Capture pre-adjustment unbatched quantities before modifying batches.
      const unbatchedBeforeByProduct = new Map();
      for (const pid of touchedProducts) {
        if (hasUnbatchedRow.has(pid)) continue;
        const [[preRow]] = await conn.query('SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ?', [pid]);
        const prod = prodById.get(pid);
        unbatchedBeforeByProduct.set(pid, Math.max(0, Number(prod?.quantity || 0) - Number(preRow.s || 0)));
      }

      // Apply batch quantities (set to actual; create missing batches).
      const newBatches = [];
      const batchUpdates = [];
      for (const [key, info] of batchSetQty.entries()) {
        if (info.batch) batchUpdates.push({ id: info.batch.id, quantity: info.quantity });
        else {
          const [pid, batchNumber] = key.split('|');
          newBatches.push({
            product_id: Number(pid), batch_number: batchNumber,
            expiry_date: info.expiry, quantity: info.quantity,
          });
        }
      }
      if (batchUpdates.length) await bulkUpdate(conn, 'batches', batchUpdates, ['quantity']);
      if (newBatches.length) {
        await bulkInsert(conn, 'batches', newBatches,
          ['product_id', 'batch_number', 'expiry_date', 'quantity']);
      }
      // Apply product-level quantities (set to actual).
      await applyProductQuantities(conn,
        [...productSetQty.entries()].map(([id, quantity]) => ({ id, quantity })));
      // Sync product totals with batch sums for products whose items were
      // all batch-level (Laravel behaviour).
      for (const pid of touchedProducts) {
        if (hasUnbatchedRow.has(pid)) continue;
        const [allBatches] = await conn.query('SELECT quantity FROM batches WHERE product_id = ?', [pid]);
        if (allBatches.length) {
          const sum = allBatches.reduce((s, b) => s + Number(b.quantity || 0), 0);
          const unbatchedBefore = unbatchedBeforeByProduct.get(pid) || 0;
          await applyProductQuantities(conn, [{ id: pid, quantity: unbatchedBefore + sum }]);
        }
      }
      await conn.query('UPDATE stock_adjustments SET total_worth = ? WHERE id = ?', [r2(totalWorth), adjId]);
      const netLoss = r2(itemRows.reduce((s, r) => s + (r.diff_qty < 0 ? Number(r.worth_adjusted || 0) : 0), 0));
      if (netLoss > 0) {
        const adjDate = String(data.posted_date).slice(0, 10);
        const adjNote = data.note ? String(data.note).trim() : '';
        await createSystemExpenseTx(conn, {
          categoryName: 'Stock Write-Off / Shrinkage',
          categoryDescription: 'Inventory disposal and stock shrinkage write-offs',
          amount: netLoss,
          date: adjDate,
          paymentMethod: 'other',
          referenceNumber: data.posted_number,
          description: `Stock Adjustment Shrinkage ${data.posted_number}${adjNote ? ` — ${adjNote}` : ''}`,
          userId: req.user?.id ?? null,
          withdrawAccount: false,
        });
      }
      const created = await loadAdjustment(conn, adjId);
      // Laravel store() returns show() (200), not 201.
      return { status: 200, body: serialize(created) };
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/stock-adjustments/:id — immutable audit records.
router.put('/:id', requirePerm('stock-adjustment.view'), async (req, res) => {
  return res.status(405).json({ message: 'Stock adjustments are immutable audit records and cannot be edited.' });
});

// DELETE /api/stock-adjustments/:id
router.delete('/:id', requirePerm('stock-adjustment.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM stock_adjustments WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    // Audit 2026-12-17: a disposal/stocktake-linked adjustment deleted here
    // reversed the stock behind the parent voucher — restoring the
    // quarantine then added it a second time. Reverse via the parent.
    for (const [table, label] of [['stock_disposals', 'stock disposal'], ['stocktake_sessions', 'stocktake session']]) {
      try {
        const [[linked]] = await pool.query(`SELECT id FROM ${table} WHERE stock_adjustment_id = ? LIMIT 1`, [id]);
        if (linked) return res.status(422).json({ message: `Cannot delete: this adjustment belongs to a ${label}. Reverse it from there instead.` });
      } catch { /* table absent on an unmigrated DB */ }
    }
    await withTx(async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM stock_adjustments WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      const [items] = await conn.query('SELECT * FROM stock_adjustment_items WHERE stock_adjustment_id = ?', [id]);
      const touchedProducts = new Set();
      const batchDeltas = new Map();
      const productDeltas = new Map();
      for (const item of items) {
        const inverseDiff = Number(item.diff_qty ?? (Number(item.actual_qty) - Number(item.previous_qty)));
        if (item.batch_number) {
          const key = `${item.product_id}|${item.batch_number}`;
          batchDeltas.set(key, (batchDeltas.get(key) || 0) - inverseDiff);
        } else {
          productDeltas.set(Number(item.product_id), (productDeltas.get(Number(item.product_id)) || 0) - inverseDiff);
        }
        touchedProducts.add(Number(item.product_id));
      }
      // R18-BUG-01: the trailing sync below used to overwrite every touched
      // product with the batch-quantity sum, silently destroying the unbatched
      // remainder (qty 5 with one batch of 1 became 1 on delete). Mirror the
      // CREATE handler: capture each touched product's unbatched remainder
      // BEFORE the reversal. Products with an unbatched item in this
      // adjustment are restored exactly by productDeltas, so the sync skips
      // them; batch-only products sync to unbatchedBefore + batch sum.
      const hasUnbatchedRow = new Set();
      for (const item of items) {
        if (!item.batch_number) hasUnbatchedRow.add(Number(item.product_id));
      }
      const unbatchedBeforeByProduct = new Map();
      {
        const pids = [...touchedProducts];
        const [products] = await conn.query(
          `SELECT * FROM products WHERE id IN (${pids.map(() => '?').join(',')}) FOR UPDATE`, pids);
        const prodById = new Map(products.map((p) => [Number(p.id), p]));
        for (const pid of pids) {
          if (hasUnbatchedRow.has(pid)) continue;
          const [[sumRow]] = await conn.query('SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ?', [pid]);
          const prod = prodById.get(pid);
          unbatchedBeforeByProduct.set(pid, Math.max(0, Number(prod?.quantity || 0) - Number(sumRow.s || 0)));
        }
      }
      if (batchDeltas.size) {
        const conds = [...batchDeltas.keys()].map(() => '(product_id = ? AND batch_number = ?)').join(' OR ');
        const params = [...batchDeltas.keys()].flatMap((k) => { const [p, b] = k.split('|'); return [Number(p), b]; });
        const [batches] = await conn.query(`SELECT * FROM batches WHERE ${conds} FOR UPDATE`, params);
        const batchUpdates = [];
        for (const b of batches) {
          const delta = batchDeltas.get(`${b.product_id}|${b.batch_number}`) || 0;
          batchUpdates.push({ id: b.id, quantity: Number(b.quantity || 0) + delta });
        }
        if (batchUpdates.length) await bulkUpdate(conn, 'batches', batchUpdates, ['quantity']);
      }
      if (productDeltas.size) {
        const pids = [...productDeltas.keys()];
        const [products] = await conn.query(`SELECT * FROM products WHERE id IN (${pids.map(() => '?').join(',')}) FOR UPDATE`, pids);
        await applyProductQuantities(conn, products.map((p) => ({
          id: p.id, quantity: Number(p.quantity || 0) + (productDeltas.get(Number(p.id)) || 0),
        })));
      }
      await deleteSystemExpenseByRefTx(conn, locked.posted_number, req.user?.id ?? null);
      await conn.query('DELETE FROM stock_adjustment_items WHERE stock_adjustment_id = ?', [id]);
      await conn.query('DELETE FROM stock_adjustments WHERE id = ?', [id]);
      for (const pid of touchedProducts) {
        // R18-BUG-01: skip products whose quantity productDeltas already
        // restored (they have an unbatched item in this adjustment); for
        // batch-only products restore unbatchedBefore + batch sum, never
        // the batch sum alone.
        if (hasUnbatchedRow.has(pid)) continue;
        const [allBatches] = await conn.query('SELECT quantity FROM batches WHERE product_id = ?', [pid]);
        if (allBatches.length) {
          const sum = allBatches.reduce((s, b) => s + Number(b.quantity || 0), 0);
          const unbatchedBefore = unbatchedBeforeByProduct.get(pid) || 0;
          await applyProductQuantities(conn, [{ id: pid, quantity: unbatchedBefore + sum }]);
        }
      }
      return { status: 204 };
    });
    return res.status(204).send();
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

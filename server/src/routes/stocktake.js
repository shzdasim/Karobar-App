// Stocktake — port of App\Http\Controllers\StocktakeController +
// App\Services\StocktakeService. Draft -> in_progress (snapshot) ->
// pending_review -> finalized (posts a real stock adjustment and applies
// the stock changes, same effect as StockAdjustmentController store).
//
// NOTE: the Laravel finalize also posts a non-cash shrinkage expense when the
// net variance is negative. That is skipped here: the `expenses` /
// `expense_categories` tables do not exist in this Node MySQL DB yet
// (Phase 3 accounting is a separate module) — same skip as
// src/routes/stockAdjustments.js.
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm, can } = require('../auth');
const { currentTerminalId } = require('../services/actorContext');
const { bulkInsert, bulkUpdate } = require('../services/stock');
const { checkStringLengths } = require('../crud');
const { createSystemExpenseTx } = require('../services/expenseHelper');

const router = express.Router();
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

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

// SQ9-BUG-02: the count endpoint admitted products outside the session
// scope, and finalize then posted adjustments for them. A 'full' session
// covers everything; a 'cycle' session covers only its scope (category /
// brand / supplier). The snapshot is derived from the same scope, so a
// scope check is the session's contract — a product added after the
// snapshot that matches the scope still counts; one outside it never does.
function productInScope(session, product) {
  if (!session || session.session_type === 'full') return true;
  if (session.scope_type === 'category') return Number(product.category_id) === Number(session.scope_id);
  if (session.scope_type === 'brand') return Number(product.brand_id) === Number(session.scope_id);
  if (session.scope_type === 'supplier') return Number(product.supplier_id) === Number(session.scope_id);
  return true;
}

function fail422(message) {
  const e = new Error(message);
  e.status = 422;
  e.body = { message };
  throw e;
}

function maskBlind(item, reveal) {
  if (reveal) return item;
  return { ...item, system_qty: null, variance_qty: null, variance_value: null, unit_purchase_price: null, unit_cost: null };
}

// Laravel: a blind session hides system qty unless the user can finalize or
// the session is no longer in_progress.
function canReveal(req, session) {
  return can(req.user, 'stocktake.finalize') || session.status !== 'in_progress';
}

async function loadSession(conn, id) {
  const [rows] = await conn.query('SELECT * FROM stocktake_sessions WHERE id = ? LIMIT 1', [id]);
  return rows[0] || null;
}

async function loadSessionFull(conn, id) {
  const session = await loadSession(conn, id);
  if (!session) return null;
  const [items] = await conn.query(
    `SELECT si.*, p.id AS p_id, p.name AS p_name, p.product_code AS p_code, p.barcode AS p_barcode,
            p.rack AS p_rack, p.unit_purchase_price AS p_upp, p.avg_price AS p_avg,
            p.category_id AS p_cat, p.brand_id AS p_brand, p.supplier_id AS p_sup,
            b.id AS b_id, b.name AS b_name, u.id AS u_id, u.name AS u_name
     FROM stocktake_items si
     LEFT JOIN products p ON p.id = si.product_id
     LEFT JOIN brands b ON b.id = p.brand_id
     LEFT JOIN users u ON u.id = si.counted_by
     WHERE si.stocktake_session_id = ? ORDER BY si.id`, [id]);
  const [uRows] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [session.user_id]);
  const [adjRows] = session.stock_adjustment_id
    ? await conn.query('SELECT id, posted_number FROM stock_adjustments WHERE id = ? LIMIT 1', [session.stock_adjustment_id])
    : [[]];
  session.user = uRows[0] || null;
  session.stock_adjustment = adjRows[0] || null;
  session.items = items.map((it) => ({
    ...it,
    product: it.p_id ? {
      id: it.p_id, name: it.p_name, product_code: it.p_code, barcode: it.p_barcode,
      rack: it.p_rack, unit_purchase_price: it.p_upp, avg_price: it.p_avg,
      category_id: it.p_cat, brand_id: it.p_brand, supplier_id: it.p_sup,
      brand: it.b_id ? { id: it.b_id, name: it.b_name } : null,
    } : null,
    counter: it.u_id ? { id: it.u_id, name: it.u_name } : null,
    p_id: undefined, p_name: undefined, p_code: undefined, p_barcode: undefined,
    p_rack: undefined, p_upp: undefined, p_avg: undefined, p_cat: undefined,
    p_brand: undefined, p_sup: undefined, b_id: undefined, b_name: undefined,
    u_id: undefined, u_name: undefined,
  }));
  return session;
}

function nextReferenceNo(last, prefix) {
  let next = 1;
  if (last) {
    const m = String(last).match(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`));
    if (m) next = parseInt(m[1], 10) + 1;
  }
  return prefix + String(next).padStart(3, '0');
}

async function generateReferenceNo(conn) {
  const now = new Date();
  const prefix = `ST-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}-`;
  const [rows] = await conn.query(
    'SELECT reference_no FROM stocktake_sessions WHERE reference_no LIKE ? ORDER BY id DESC LIMIT 1',
    [`${prefix}%`]);
  return nextReferenceNo(rows[0]?.reference_no, prefix);
}

// Port of StocktakeService::snapshotItems.
async function snapshotItems(conn, session) {
  await conn.query('DELETE FROM stocktake_items WHERE stocktake_session_id = ?', [session.id]);
  let products = [];
  if (session.session_type === 'full') {
    [products] = await conn.query('SELECT * FROM products ORDER BY id');
  } else if (session.scope_type === 'category') {
    [products] = await conn.query('SELECT * FROM products WHERE category_id = ? ORDER BY id', [session.scope_id]);
  } else if (session.scope_type === 'brand') {
    [products] = await conn.query('SELECT * FROM products WHERE brand_id = ? ORDER BY id', [session.scope_id]);
  } else if (session.scope_type === 'supplier') {
    [products] = await conn.query('SELECT * FROM products WHERE supplier_id = ? ORDER BY id', [session.scope_id]);
  }
  const productIds = products.map((p) => Number(p.id));
  let batches = [];
  if (productIds.length) {
    [batches] = await conn.query(
      `SELECT * FROM batches WHERE product_id IN (${productIds.map(() => '?').join(',')}) ORDER BY id`, productIds);
  }
  const batchesByProduct = new Map();
  for (const b of batches) {
    if (!batchesByProduct.has(Number(b.product_id))) batchesByProduct.set(Number(b.product_id), []);
    batchesByProduct.get(Number(b.product_id)).push(b);
  }
  const rows = [];
  for (const product of products) {
    const pb = batchesByProduct.get(Number(product.id)) || [];
    const unitCost = Number(product.unit_purchase_price || 0);
    if (pb.length) {
      for (const batch of pb) {
        rows.push({
          stocktake_session_id: session.id, product_id: product.id,
          batch_number: batch.batch_number, expiry_date: batch.expiry_date,
          system_qty: Number(batch.quantity || 0), counted_qty: null,
          variance_qty: 0, variance_value: 0, unit_purchase_price: unitCost,
          status: 'pending', discrepancy_reason: null, counted_by: null, counted_at: null,
        });
      }
      const batchSum = pb.reduce((s, b) => s + Number(b.quantity || 0), 0);
      const unbatched = Number(product.quantity || 0) - batchSum;
      if (unbatched > 0) {
        rows.push({
          stocktake_session_id: session.id, product_id: product.id,
          batch_number: null, expiry_date: null, system_qty: unbatched, counted_qty: null,
          variance_qty: 0, variance_value: 0, unit_purchase_price: unitCost,
          status: 'pending', discrepancy_reason: null, counted_by: null, counted_at: null,
        });
      }
    } else {
      rows.push({
        stocktake_session_id: session.id, product_id: product.id,
        batch_number: null, expiry_date: null, system_qty: Number(product.quantity || 0), counted_qty: null,
        variance_qty: 0, variance_value: 0, unit_purchase_price: unitCost,
        status: 'pending', discrepancy_reason: null, counted_by: null, counted_at: null,
      });
    }
  }
  // Bulk insert in chunks (same 50-row chunks as Laravel's SQLite-safe path).
  for (let i = 0; i < rows.length; i += 50) {
    await bulkInsert(conn, 'stocktake_items', rows.slice(i, i + 50),
      ['stocktake_session_id', 'product_id', 'batch_number', 'expiry_date', 'system_qty',
       'counted_qty', 'variance_qty', 'variance_value', 'unit_purchase_price', 'status',
       'discrepancy_reason', 'counted_by', 'counted_at']);
  }
  return rows.length;
}

async function recordCountTx(conn, item, countedQty, reason, userId) {
  const [sRows] = await conn.query('SELECT * FROM stocktake_sessions WHERE id = ? LIMIT 1', [item.stocktake_session_id]);
  const session = sRows[0];
  if (!session || !['in_progress', 'pending_review'].includes(session.status)) {
    fail422(`Counts cannot be recorded for a session with status: ${session?.status}`);
  }
  const varianceQty = r3(countedQty - Number(item.system_qty || 0));
  const varianceValue = r2(Math.abs(varianceQty) * Number(item.unit_purchase_price || 0));
  let finalReason = reason ?? null;
  if ((finalReason === null || String(finalReason).trim() === '') && varianceQty !== 0) {
    finalReason = varianceQty > 0 ? 'Unexpected stock found during count' : 'Shortage found during count';
  }
  await conn.query(
    `UPDATE stocktake_items SET counted_qty = ?, variance_qty = ?, variance_value = ?, status = 'counted',
       discrepancy_reason = ?, counted_by = ?, counted_at = NOW() WHERE id = ?`,
    [countedQty, varianceQty, varianceValue, finalReason, userId ?? null, item.id]);
  const [rows] = await conn.query('SELECT * FROM stocktake_items WHERE id = ? LIMIT 1', [item.id]);
  return rows[0];
}

// GET /api/stocktake-sessions/new-code
router.get('/stocktake-sessions/new-code', requirePerm('stocktake.create'), async (req, res, next) => {
  try {
    res.json({ reference_no: await generateReferenceNo(pool) });
  } catch (e) { next(e); }
});

// GET /api/stocktake-sessions
router.get('/stocktake-sessions', requirePerm('stocktake.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 50, 100);
    // SQ7-BUG-05 sweep: ?search= was silently ignored (only ?q= worked —
    // the pre-fix sweep missed it because the table was empty at the time).
    // Accept search as an alias of q.
    const q = String(req.query.q || req.query.search || '').trim();
    const where = [];
    const params = [];
    if (req.query.status) { where.push('s.status = ?'); params.push(req.query.status); }
    if (q) {
      where.push(`(s.reference_no LIKE ? OR s.notes LIKE ?
        OR (s.scope_type = 'brand' AND s.scope_id IN (SELECT id FROM brands WHERE name LIKE ?))
        OR (s.scope_type = 'category' AND s.scope_id IN (SELECT id FROM categories WHERE name LIKE ?))
        OR (s.scope_type = 'supplier' AND s.scope_id IN (SELECT id FROM suppliers WHERE name LIKE ?)))`);
      const like = `%${q}%`;
      params.push(like, like, like, like, like);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM stocktake_sessions s${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT s.*,
              (SELECT COUNT(*) FROM stocktake_items i WHERE i.stocktake_session_id = s.id) AS items_count,
              (SELECT COUNT(*) FROM stocktake_items i WHERE i.stocktake_session_id = s.id AND i.status = 'counted') AS counted_items_count
       FROM stocktake_sessions s${whereSql} ORDER BY s.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    res.json(paginate(req, Number(cnt.n), rows.map((r) => ({
      ...r, items_count: Number(r.items_count), counted_items_count: Number(r.counted_items_count),
    })), perPage, page));
  } catch (e) { next(e); }
});

// POST /api/stocktake-sessions
router.post('/stocktake-sessions', requirePerm('stocktake.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!['full', 'cycle'].includes(data.session_type)) errors.session_type = ['The selected session type is invalid.'];
    if (data.session_type === 'cycle') {
      if (!['category', 'brand', 'supplier'].includes(data.scope_type)) errors.scope_type = ['The selected scope type is invalid.'];
      if (!data.scope_id || !Number.isInteger(Number(data.scope_id)) || Number(data.scope_id) < 1) errors.scope_id = ['The scope id field is required.'];
    } else if (data.scope_type && !['category', 'brand', 'supplier'].includes(data.scope_type)) {
      errors.scope_type = ['The selected scope type is invalid.'];
    }
    if (data.notes !== undefined && data.notes !== null && String(data.notes).length > 2000) {
      errors.notes = ['The notes must not be greater than 2000 characters.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    // SQ7-BUG-03 audit: reference_no is VARCHAR(255) and was stored
    // unchecked (same SQ1-BUG-02 class as adjustments). notes is TEXT with
    // its own 2000-char check above.
    if (await checkStringLengths(res, 'stocktake_sessions', { reference_no: data.reference_no })) return;
    const referenceNo = data.reference_no || await generateReferenceNo(pool);
    const [ins] = await pool.query(
      `INSERT INTO stocktake_sessions
         (reference_no, session_type, is_blind, status, scope_type, scope_id, notes, user_id)
       VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)`,
      [referenceNo, data.session_type, data.is_blind === undefined ? 1 : (data.is_blind ? 1 : 0),
       data.scope_type ?? null, data.scope_id ?? null, data.notes ?? null, req.user.id]);
    const session = await loadSession(pool, ins.insertId);
    res.status(201).json(serialize(session));
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(422).json({ message: 'The given data was invalid.', errors: { reference_no: ['The reference no has already been taken.'] } });
    next(e);
  }
});

// GET /api/stocktake-sessions/:id
router.get('/stocktake-sessions/:id', requirePerm('stocktake.view'), async (req, res, next) => {
  try {
    const session = await loadSessionFull(pool, req.params.id);
    if (!session) return res.status(404).json({ message: 'Not found' });
    const reveal = canReveal(req, session);
    if (session.is_blind && !reveal) session.items = session.items.map((it) => maskBlind(it, false));
    res.json(serialize(session));
  } catch (e) { next(e); }
});

// DELETE /api/stocktake-sessions/:id
router.delete('/stocktake-sessions/:id', requirePerm('stocktake.delete'), async (req, res, next) => {
  try {
    const session = await loadSession(pool, req.params.id);
    if (!session) return res.status(404).json({ message: 'Not found' });
    if (!['draft', 'cancelled'].includes(session.status)) {
      return res.status(422).json({ message: 'Only draft or cancelled sessions can be deleted.' });
    }
    await withTx(async (conn) => {
      await conn.query('DELETE FROM stocktake_items WHERE stocktake_session_id = ?', [session.id]);
      await conn.query('DELETE FROM stocktake_sessions WHERE id = ?', [session.id]);
    });
    res.status(204).send();
  } catch (e) { next(e); }
});

// PATCH /api/stocktake-sessions/:id/start
router.patch('/stocktake-sessions/:id/start', requirePerm('stocktake.update'), async (req, res, next) => {
  try {
    const session = await loadSession(pool, req.params.id);
    if (!session) return res.status(404).json({ message: 'Not found' });
    if (session.status !== 'draft') fail422(`Only draft sessions can be started. Current status: ${session.status}`);
    await withTx(async (conn) => {
      await snapshotItems(conn, session);
      await conn.query("UPDATE stocktake_sessions SET status = 'in_progress', started_at = NOW() WHERE id = ?", [session.id]);
    });
    res.json(serialize(await loadSession(pool, session.id)));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PATCH /api/stocktake-sessions/:id/submit-review
router.patch('/stocktake-sessions/:id/submit-review', requirePerm('stocktake.update'), async (req, res, next) => {
  try {
    const session = await loadSession(pool, req.params.id);
    if (!session) return res.status(404).json({ message: 'Not found' });
    if (session.status !== 'in_progress') fail422('Only in-progress sessions can be submitted for review.');
    const [[{ n }]] = await pool.query(
      "SELECT COUNT(*) AS n FROM stocktake_items WHERE stocktake_session_id = ? AND status = 'pending'", [session.id]);
    if (Number(n) > 0) fail422(`All items must be counted before submitting for review. ${n} item(s) still pending.`);
    await pool.query("UPDATE stocktake_sessions SET status = 'pending_review' WHERE id = ?", [session.id]);
    res.json(serialize(await loadSession(pool, session.id)));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/stocktake-sessions/:id/finalize
router.post('/stocktake-sessions/:id/finalize', requirePerm('stocktake.finalize'), async (req, res, next) => {
  try {
    const session = await loadSession(pool, req.params.id);
    if (!session) return res.status(404).json({ message: 'Not found' });
    if (session.status !== 'pending_review') fail422('Only sessions in pending_review can be finalized.');
    const [[{ n }]] = await pool.query(
      "SELECT COUNT(*) AS n FROM stocktake_items WHERE stocktake_session_id = ? AND status = 'pending'", [session.id]);
    if (Number(n) > 0) fail422(`All items must be counted before finalizing. ${n} item(s) still pending.`);
    const adjId = await withTx(async (conn) => {
      // 1. StockAdjustment header (same as StockAdjustmentController store shape).
      const postedNumber = `STOCKTAKE-${session.reference_no}`;
      const [adjIns] = await conn.query(
        'INSERT INTO stock_adjustments (posted_number, posted_date, note, total_worth, user_id, terminal_id) VALUES (?, ?, ?, 0, ?, ?)',
        [postedNumber, todayStr(), `Stocktake finalization for session ${session.reference_no}`, req.user.id, currentTerminalId()]);
      const newAdjId = adjIns.insertId;
      const [items] = await conn.query(
        'SELECT * FROM stocktake_items WHERE stocktake_session_id = ? ORDER BY id FOR UPDATE', [session.id]);
      let totalWorth = 0;
      const touchedProducts = new Set();
      const adjItemRows = [];
      const productSetQty = new Map(); // pid -> new product quantity
      const batchSetQty = new Map(); // `${pid}|${batch}` -> {batch row|null, quantity, expiry}
      // Laravel checks ALL session items (not just variance ones) for an
      // unbatched row when deciding whether to sync from batch sums.
      const hasUnbatchedItem = new Set(items.filter((it) => !it.batch_number).map((it) => Number(it.product_id)));

      const matchedBatchIds = new Set();
      for (const item of items) {
        const [pRows] = await conn.query('SELECT * FROM products WHERE id = ? FOR UPDATE', [item.product_id]);
        const product = pRows[0];
        if (!product) fail422(`Product #${item.product_id} not found.`);
        // SQ9-BUG-02 (defense in depth): an item counted before the
        // count-endpoint fix — or slipped in any other way — must never
        // move stock at finalize. Skip it entirely: no adjustment row,
        // no batch/product change, and no snapshot refresh for it. The
        // session still finalizes; the stray row stays inert.
        if (!productInScope(session, product)) continue;
        let batch = null;
        let liveSystemQty;
        if (item.batch_number) {
          const itemExp = item.expiry_date ? String(item.expiry_date).slice(0, 10) : null;
          let [bRows] = itemExp
            ? await conn.query(
                'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? AND expiry_date = ? ORDER BY id FOR UPDATE',
                [item.product_id, item.batch_number, itemExp])
            : await conn.query(
                'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY id FOR UPDATE',
                [item.product_id, item.batch_number]);
          if (!bRows.length && itemExp) {
            [bRows] = await conn.query(
              'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY id FOR UPDATE',
              [item.product_id, item.batch_number]);
          }
          batch = bRows.find((b) => !matchedBatchIds.has(Number(b.id))) || bRows[0] || null;
          if (batch) matchedBatchIds.add(Number(batch.id));
          liveSystemQty = batch ? Number(batch.quantity || 0) : 0;
        } else {
          const [[sumRow]] = await conn.query(
            'SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ?', [item.product_id]);
          liveSystemQty = Math.max(0, Number(product.quantity || 0) - Number(sumRow.s || 0));
        }
        const countedQty = Number(item.counted_qty ?? liveSystemQty);
        const liveVariance = r3(countedQty - liveSystemQty);
        // Refresh the item's snapshot if live stock moved since the snapshot.
        if (Math.abs(liveSystemQty - Number(item.system_qty || 0)) > 0.0001
          || Math.abs(liveVariance - Number(item.variance_qty || 0)) > 0.0001) {
          const unitCost = Number(item.unit_purchase_price || 0) || Number(product.unit_purchase_price || 0);
          await conn.query(
            'UPDATE stocktake_items SET system_qty = ?, variance_qty = ?, variance_value = ? WHERE id = ?',
            [liveSystemQty, liveVariance, r2(Math.abs(liveVariance) * unitCost), item.id]);
        }
        if (liveVariance === 0) continue;
        const unitCost = Number(item.unit_purchase_price || 0) || Number(product.unit_purchase_price || 0);
        const worth = r2(Math.abs(liveVariance) * unitCost);
        adjItemRows.push({
          stock_adjustment_id: newAdjId, product_id: item.product_id,
          batch_number: item.batch_number || null,
          expiry: item.expiry_date ? String(item.expiry_date).slice(0, 10) : null,
          pack_size: null, previous_qty: liveSystemQty, actual_qty: countedQty,
          diff_qty: liveVariance, unit_purchase_price: unitCost, worth_adjusted: worth,
        });
        totalWorth = r2(totalWorth + worth);
        touchedProducts.add(Number(item.product_id));
        // Product qty moves by each item's variance (accumulated across items).
        const baseQty = productSetQty.has(Number(item.product_id))
          ? productSetQty.get(Number(item.product_id))
          : Number(product.quantity || 0);
        if (item.batch_number) {
          const expStr = item.expiry_date ? String(item.expiry_date).slice(0, 10) : null;
          const bKey = batch ? `id:${batch.id}` : `${item.product_id}|${item.batch_number}|${expStr || ''}`;
          batchSetQty.set(bKey,
            { batch, productId: Number(item.product_id), batchNumber: item.batch_number, quantity: Math.max(0, countedQty), expiry: expStr });
          // A batch-sum sync below may override this for pure-batched products.
          productSetQty.set(Number(item.product_id), Math.max(0, baseQty + liveVariance));
        } else {
          productSetQty.set(Number(item.product_id), Math.max(0, baseQty + liveVariance));
        }
      }
      if (adjItemRows.length) {
        await bulkInsert(conn, 'stock_adjustment_items', adjItemRows,
          ['stock_adjustment_id', 'product_id', 'batch_number', 'expiry', 'pack_size',
           'previous_qty', 'actual_qty', 'diff_qty', 'unit_purchase_price', 'worth_adjusted']);
      }
      // Audit 2026-12-17: pure-batched sync wrote the batch sum alone,
      // eating any unbatched remainder that arrived after the snapshot
      // (no unbatched snapshot row). Capture it before batch writes land:
      // product qty now minus the pre-finalize batch sum.
      const unbatchedBeforeByProduct = new Map();
      for (const pid of touchedProducts) {
        if (hasUnbatchedItem.has(pid)) continue;
        const [pRows] = await conn.query('SELECT quantity FROM products WHERE id = ? LIMIT 1', [pid]);
        const [[sumRow]] = await conn.query(
          'SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ?', [pid]);
        unbatchedBeforeByProduct.set(pid,
          Math.max(0, Number(pRows[0]?.quantity || 0) - Number(sumRow.s || 0)));
      }
      // Apply batch quantities (set to counted; create a missing batch when counted > 0).
      const batchUpdates = [];
      const newBatches = [];
      for (const [, info] of batchSetQty.entries()) {
        if (info.batch) batchUpdates.push({ id: info.batch.id, quantity: info.quantity });
        else if (info.quantity > 0) {
          newBatches.push({ product_id: info.productId, batch_number: info.batchNumber, expiry_date: info.expiry, quantity: info.quantity });
        }
      }
      if (batchUpdates.length) await bulkUpdate(conn, 'batches', batchUpdates, ['quantity']);
      if (newBatches.length) {
        await bulkInsert(conn, 'batches', newBatches, ['product_id', 'batch_number', 'expiry_date', 'quantity']);
      }
      // Apply product quantities; sync pure-batched products from batch sums.
      for (const pid of touchedProducts) {
        if (hasUnbatchedItem.has(pid)) {
          const qty = productSetQty.get(pid);
          const zero = qty <= 0;
          await conn.query(
            zero
              ? 'UPDATE products SET quantity = ?, avg_price = 0, margin = 0, whole_sale_margin = 0 WHERE id = ?'
              : 'UPDATE products SET quantity = ? WHERE id = ?',
            [qty, pid]);
        } else {
          const [allBatches] = await conn.query('SELECT quantity FROM batches WHERE product_id = ?', [pid]);
          if (allBatches.length) {
            const sum = (unbatchedBeforeByProduct.get(pid) || 0)
              + allBatches.reduce((s, b) => s + Number(b.quantity || 0), 0);
            await conn.query(
              sum <= 0
                ? 'UPDATE products SET quantity = ?, avg_price = 0, margin = 0, whole_sale_margin = 0 WHERE id = ?'
                : 'UPDATE products SET quantity = ? WHERE id = ?',
              [sum, pid]);
          } else if (productSetQty.has(pid)) {
            const qty = productSetQty.get(pid);
            await conn.query(
              qty <= 0
                ? 'UPDATE products SET quantity = ?, avg_price = 0, margin = 0, whole_sale_margin = 0 WHERE id = ?'
                : 'UPDATE products SET quantity = ? WHERE id = ?',
              [qty, pid]);
          }
        }
      }
      await conn.query('UPDATE stock_adjustments SET total_worth = ? WHERE id = ?', [totalWorth, newAdjId]);
      const netLoss = r2(adjItemRows.reduce((s, r) => s + (r.diff_qty < 0 ? Number(r.worth_adjusted || 0) : 0), 0));
      if (netLoss > 0) {
        await createSystemExpenseTx(conn, {
          categoryName: 'Stock Write-Off / Shrinkage',
          categoryDescription: 'Inventory disposal and stock shrinkage write-offs',
          amount: netLoss,
          date: todayStr(),
          paymentMethod: 'other',
          referenceNumber: postedNumber,
          description: `Stocktake Shrinkage ${postedNumber}`,
          userId: req.user?.id ?? null,
          withdrawAccount: false,
        });
      }
      await conn.query(
        "UPDATE stocktake_sessions SET status = 'finalized', completed_at = NOW(), stock_adjustment_id = ? WHERE id = ?",
        [newAdjId, session.id]);
      return newAdjId;
    });
    const finalized = await loadSessionFull(pool, session.id);
    res.json(serialize({ ...finalized, stock_adjustment_id: adjId }));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PATCH /api/stocktake-sessions/:id/cancel
router.patch('/stocktake-sessions/:id/cancel', requirePerm('stocktake.update'), async (req, res, next) => {
  try {
    const session = await loadSession(pool, req.params.id);
    if (!session) return res.status(404).json({ message: 'Not found' });
    if (!['draft', 'in_progress'].includes(session.status)) {
      fail422(`Only draft or in-progress sessions can be cancelled. Current status: ${session.status}`);
    }
    await pool.query("UPDATE stocktake_sessions SET status = 'cancelled' WHERE id = ?", [session.id]);
    res.json(serialize(await loadSession(pool, session.id)));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/stocktake-sessions/:id/items
router.get('/stocktake-sessions/:id/items', requirePerm('stocktake.view'), async (req, res, next) => {
  try {
    const session = await loadSession(pool, req.params.id);
    if (!session) return res.status(404).json({ message: 'Not found' });
    const { perPage, page, offset } = pageParams(req, 100, 500);
    const statusFilter = req.query.status;
    const where = ['si.stocktake_session_id = ?'];
    const params = [session.id];
    if (['pending', 'counted'].includes(statusFilter)) { where.push('si.status = ?'); params.push(statusFilter); }
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM stocktake_items si WHERE ${where.join(' AND ')}`, params);
    const [rows] = await pool.query(
      `SELECT si.*, p.id AS p_id, p.name AS p_name, p.product_code AS p_code, p.barcode AS p_barcode,
              p.rack AS p_rack, p.unit_purchase_price AS p_upp, p.brand_id AS p_brand, p.category_id AS p_cat,
              p.supplier_id AS p_sup, b.id AS b_id, b.name AS b_name, u.id AS u_id, u.name AS u_name
       FROM stocktake_items si
       LEFT JOIN products p ON p.id = si.product_id
       LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN users u ON u.id = si.counted_by
       WHERE ${where.join(' AND ')} ORDER BY si.id LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const reveal = (req.query.reveal === 'true' || req.query.reveal === '1') && canReveal(req, session);
    const out = rows.map((it) => {
      const row = {
        ...it,
        product: it.p_id ? {
          id: it.p_id, name: it.p_name, product_code: it.p_code, barcode: it.p_barcode,
          rack: it.p_rack, unit_purchase_price: it.p_upp, brand_id: it.p_brand,
          category_id: it.p_cat, supplier_id: it.p_sup,
          brand: it.b_id ? { id: it.b_id, name: it.b_name } : null,
        } : null,
        counter: it.u_id ? { id: it.u_id, name: it.u_name } : null,
      };
      for (const k of ['p_id', 'p_name', 'p_code', 'p_barcode', 'p_rack', 'p_upp', 'p_brand', 'p_cat', 'p_sup', 'b_id', 'b_name', 'u_id', 'u_name']) delete row[k];
      return session.is_blind && !reveal ? maskBlind(row, false) : row;
    });
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

// POST /api/stocktake-sessions/:id/items
router.post('/stocktake-sessions/:id/items', requirePerm('stocktake.update'), async (req, res, next) => {
  try {
    const session = await loadSession(pool, req.params.id);
    if (!session) return res.status(404).json({ message: 'Not found' });
    const data = req.body || {};
    const errors = {};
    if (!data.product_id) errors.product_id = ['The product id field is required.'];
    // SQ12 sweep: a supplied expiry_date is stored on the counted item and
    // finalize creates a batch with that expiry verbatim when no batch
    // matches — 2026-02-30 became a real batch expiry_date. Same strict
    // calendar contract. Only when supplied; empty stays allowed (the
    // batch's own expiry is resolved at finalize).
    if (data.expiry_date !== undefined && data.expiry_date !== null && String(data.expiry_date).trim() !== ''
      && !isCalendarDate(String(data.expiry_date).slice(0, 10))) errors.expiry_date = ['The expiry date is not a valid date.'];
    if (data.counted_qty !== undefined && data.counted_qty !== null && data.counted_qty !== ''
      && (Number.isNaN(Number(data.counted_qty)) || Number(data.counted_qty) < 0)) {
      errors.counted_qty = ['The counted qty must be at least 0.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    if (session.status !== 'in_progress') fail422('Items can only be added to in-progress stocktake sessions.');
    const [pRows] = await pool.query('SELECT * FROM products WHERE id = ? LIMIT 1', [data.product_id]);
    if (!pRows.length) return res.status(404).json({ message: 'Not found' });
    const product = pRows[0];
    // SQ9-BUG-02: 422 a product outside the session scope (same contract
    // as the nonexistent-product 404 / negative-qty 422). Checked before
    // any item is created or an existing snapshot row is (re)counted.
    if (!productInScope(session, product)) {
      return res.status(422).json({ message: 'The given data was invalid.', errors: { product_id: ['This product is outside the stocktake session scope.'] } });
    }
    const batchNumber = data.batch_number && String(data.batch_number).trim() !== '' ? String(data.batch_number).trim() : null;
    const expiryDate = data.expiry_date ? String(data.expiry_date).slice(0, 10) : null;
    // SQ7-BUG-03 audit: batch_number is VARCHAR(255) in stocktake_items
    // and was stored unchecked. discrepancy_reason is TEXT (no column cap).
    if (await checkStringLengths(res, 'stocktake_items', { batch_number: batchNumber })) return;
    const item = await withTx(async (conn) => {
      let exRows = [];
      const itemId = data.stocktake_item_id ?? data.item_id ?? null;
      if (itemId) {
        [exRows] = await conn.query(
          'SELECT * FROM stocktake_items WHERE id = ? AND stocktake_session_id = ? LIMIT 1',
          [itemId, session.id]);
      }
      if (!exRows.length && batchNumber !== null && expiryDate) {
        [exRows] = await conn.query(
          "SELECT * FROM stocktake_items WHERE stocktake_session_id = ? AND product_id = ? AND batch_number = ? AND expiry_date = ? ORDER BY (status = 'pending') DESC, id ASC LIMIT 1",
          [session.id, product.id, batchNumber, expiryDate]);
      }
      if (!exRows.length) {
        [exRows] = await conn.query(
          batchNumber !== null
            ? "SELECT * FROM stocktake_items WHERE stocktake_session_id = ? AND product_id = ? AND batch_number = ? ORDER BY (status = 'pending') DESC, id ASC LIMIT 1"
            : "SELECT * FROM stocktake_items WHERE stocktake_session_id = ? AND product_id = ? AND batch_number IS NULL ORDER BY (status = 'pending') DESC, id ASC LIMIT 1",
          [session.id, product.id, ...(batchNumber !== null ? [batchNumber] : [])]);
      }
      if (exRows.length) {
        const existing = exRows[0];
        // SQ13-BUG-01: this branch only updated counted_qty, so a supplied
        // expiry_date was silently dropped — the 201 returned the row with
        // its old (or null) expiry. A snapshot row's expiry IS the expiry
        // of the batch it was snapshotted from, so a supplied expiry that
        // disagrees with a stored non-null expiry is a conflict: 422
        // rather than re-pointing the count at a different batch at
        // finalize (finalize matches by (batch_number, expiry_date)
        // first, so storing a different expiry could land the count on
        // another batch sharing the batch_number). When the stored expiry
        // is null (unbatched rows, or a batch with no expiry) there is
        // nothing to contradict, so store the supplied expiry — same as
        // the new-row path below.
        if (expiryDate) {
          const storedExp = existing.expiry_date ? String(existing.expiry_date).slice(0, 10) : null;
          if (storedExp && storedExp !== expiryDate) {
            fail422('The supplied expiry date does not match the expiry date of the counted item.');
          }
          if (!storedExp) {
            await conn.query('UPDATE stocktake_items SET expiry_date = ? WHERE id = ?', [expiryDate, existing.id]);
            existing.expiry_date = expiryDate;
          }
        }
        if (data.counted_qty !== undefined && data.counted_qty !== null && data.counted_qty !== '') {
          return recordCountTx(conn, existing, Number(data.counted_qty),
            data.discrepancy_reason ?? existing.discrepancy_reason, req.user.id);
        }
        return existing;
      }
      let systemQty = 0;
      let expiry = expiryDate;
      if (batchNumber !== null) {
        const [bRows] = await conn.query(
          'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? LIMIT 1', [product.id, batchNumber]);
        systemQty = bRows.length ? Number(bRows[0].quantity || 0) : 0;
        if (!expiry && bRows.length) expiry = bRows[0].expiry_date ? String(bRows[0].expiry_date).slice(0, 10) : null;
      } else {
        const [[sumRow]] = await conn.query(
          'SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ?', [product.id]);
        systemQty = Math.max(0, Number(product.quantity || 0) - Number(sumRow.s || 0));
      }
      const [ins] = await conn.query(
        `INSERT INTO stocktake_items
           (stocktake_session_id, product_id, batch_number, expiry_date, system_qty, counted_qty,
            variance_qty, variance_value, unit_purchase_price, status, discrepancy_reason, counted_by, counted_at)
         VALUES (?, ?, ?, ?, ?, NULL, 0, 0, ?, 'pending', ?, NULL, NULL)`,
        [session.id, product.id, batchNumber, expiry, systemQty,
         Number(product.unit_purchase_price || 0), data.discrepancy_reason ?? null]);
      const [rows] = await conn.query('SELECT * FROM stocktake_items WHERE id = ? LIMIT 1', [ins.insertId]);
      const created = rows[0];
      if (data.counted_qty !== undefined && data.counted_qty !== null && data.counted_qty !== '') {
        const cQty = Number(data.counted_qty);
        const sQty = Number(created.system_qty || 0);
        const autoReason = cQty > sQty
          ? 'Unexpected stock found during count'
          : (cQty < sQty ? 'Shortage found during count' : null);
        return recordCountTx(conn, created, cQty,
          data.discrepancy_reason ?? autoReason, req.user.id);
      }
      return created;
    });
    const [loaded] = await pool.query(
      `SELECT si.*, p.id AS p_id, p.name AS p_name, p.barcode AS p_barcode, p.rack AS p_rack,
              p.unit_purchase_price AS p_upp, u.id AS u_id, u.name AS u_name
       FROM stocktake_items si LEFT JOIN products p ON p.id = si.product_id
       LEFT JOIN users u ON u.id = si.counted_by WHERE si.id = ? LIMIT 1`, [item.id]);
    const row = loaded[0];
    const out = {
      ...row,
      product: row.p_id ? { id: row.p_id, name: row.p_name, barcode: row.p_barcode, rack: row.p_rack, unit_purchase_price: row.p_upp } : null,
      counter: row.u_id ? { id: row.u_id, name: row.u_name } : null,
    };
    for (const k of ['p_id', 'p_name', 'p_barcode', 'p_rack', 'p_upp', 'u_id', 'u_name']) delete out[k];
    res.status(201).json(serialize(canReveal(req, session) || !session.is_blind ? out : maskBlind(out, false)));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PATCH /api/stocktake-items/:id (recordCount)
router.patch('/stocktake-items/:id', requirePerm('stocktake.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM stocktake_items WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const item = rows[0];
    const session = await loadSession(pool, item.stocktake_session_id);
    const data = req.body || {};
    const errors = {};
    if (data.counted_qty === undefined || data.counted_qty === null || data.counted_qty === ''
      || Number.isNaN(Number(data.counted_qty)) || Number(data.counted_qty) < 0) {
      errors.counted_qty = ['The counted qty field is required and must be at least 0.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    // SQ9-BUG-02: PATCH is the other count path — an out-of-scope item
    // already sitting in the session must not be (re)counted through it.
    const [ppRows] = await pool.query('SELECT * FROM products WHERE id = ? LIMIT 1', [item.product_id]);
    if (ppRows.length && !productInScope(session, ppRows[0])) {
      return res.status(422).json({ message: 'The given data was invalid.', errors: { product_id: ['This product is outside the stocktake session scope.'] } });
    }
    const updated = await withTx(async (conn) =>
      recordCountTx(conn, item, Number(data.counted_qty), data.discrepancy_reason ?? null, req.user.id));
    const [loaded] = await pool.query(
      `SELECT si.*, p.id AS p_id, p.name AS p_name, p.barcode AS p_barcode, p.rack AS p_rack
       FROM stocktake_items si LEFT JOIN products p ON p.id = si.product_id WHERE si.id = ? LIMIT 1`, [updated.id]);
    const row = loaded[0];
    const out = {
      ...row,
      product: row.p_id ? { id: row.p_id, name: row.p_name, barcode: row.p_barcode, rack: row.p_rack } : null,
    };
    for (const k of ['p_id', 'p_name', 'p_barcode', 'p_rack']) delete out[k];
    res.json(serialize(canReveal(req, session) || !session.is_blind ? out : maskBlind(out, false)));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

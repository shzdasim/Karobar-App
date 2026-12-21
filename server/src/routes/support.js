// Supporting Phase 1 routes: batches, formulations, storage locations,
// notifications, batch expiry, user demands, user preferences.
// Mirrors the Laravel controllers at a functional level.
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { checkStringLengths } = require('../crud');

const router = express.Router();
router.use(authMiddleware);

// ---- Batches (product batches) — port of App\Http\Controllers\BatchController ----
// GET /api/products/:product/batches — FEFO-sorted, optional storage_location_id
// filter, optional include_unbatched virtual row, X-*-Units headers.
router.get('/products/:product/batches',
  requirePerm('product.view', 'barcode.view', 'barcode.print', 'barcode-pos.view', 'barcode-pos.create',
    'batch-expiry.view', 'sale-invoice.create', 'sale-invoice.update', 'purchase-invoice.create',
    'purchase-invoice.update', 'sale-return.create', 'sale-return.update', 'purchase-return.create',
    'purchase-return.update', 'stock-adjustment.create', 'stock-adjustment.update',
    'stock-disposal.create', 'stocktake.create', 'stocktake.update'),
  async (req, res, next) => {
  try {
    const [pRows] = await pool.query('SELECT * FROM products WHERE id = ? LIMIT 1', [req.params.product]);
    if (!pRows.length) return res.status(404).json({ message: 'Not found' });
    const product = pRows[0];
    const today = todayStr();
    const [rows] = await pool.query(
      `SELECT b.*, sl.code AS storage_location_code, sl.name AS storage_location_name,
              sl.type AS storage_location_type, sl.default_rack AS storage_location_default_rack
       FROM batches b LEFT JOIN storage_locations sl ON sl.id = b.storage_location_id
       WHERE b.product_id = ? ${req.query.storage_location_id ? 'AND b.storage_location_id = ?' : ''}
       ORDER BY b.expiry_date, b.id`,
      req.query.storage_location_id ? [req.params.product, req.query.storage_location_id] : [req.params.product]);
    const locRank = (type) => (type === 'shop' ? 0 : (type === 'cold_storage' ? 1 : 2));
    const isExpired = (exp) => Boolean(exp && String(exp).slice(0, 10) < today);
    const sorted = [...rows].sort((a, b) => {
      const aExp = a.expiry_date ? String(a.expiry_date).slice(0, 10) : null;
      const bExp = b.expiry_date ? String(b.expiry_date).slice(0, 10) : null;
      const aValid = (aExp && aExp >= today) ? 0 : 1;
      const bValid = (bExp && bExp >= today) ? 0 : 1;
      if (aValid !== bValid) return aValid - bValid;
      const expCmp = (aExp || '9999-12-31').localeCompare(bExp || '9999-12-31');
      if (expCmp !== 0) return expCmp;
      const rank = locRank(a.storage_location_type) - locRank(b.storage_location_type);
      if (rank !== 0) return rank;
      return Number(a.id) - Number(b.id);
    });
    let fefoFound = false;
    const priceFields = ['unit_sale_price', 'pack_sale_price', 'unit_purchase_price',
      'pack_purchase_price', 'whole_sale_unit_price', 'whole_sale_pack_price'];
    const out = sorted.map((b) => {
      const expired = isExpired(b.expiry_date);
      const eligible = !expired && Number(b.quantity || 0) > 0;
      const isFefo = eligible && !fefoFound;
      if (isFefo) fefoFound = true;
      const { storage_location_code, storage_location_name, storage_location_type,
        storage_location_default_rack, ...row } = b;
      row.is_expired = expired;
      row.is_fefo_recommended = isFefo;
      for (const f of priceFields) {
        if (row[f] === null && product[f] !== null && product[f] !== undefined) row[f] = Number(product[f]);
      }
      row.storage_location = b.storage_location_id ? {
        id: b.storage_location_id, code: storage_location_code,
        name: storage_location_name, type: storage_location_type,
        default_rack: storage_location_default_rack,
      } : null;
      return row;
    });
    const totalProductQty = Math.trunc(Number(product.quantity || 0));
    const totalBatchedQty = rows.reduce((s, b) => s + Math.trunc(Number(b.quantity || 0)), 0);
    const unbatchedQty = Math.max(0, totalProductQty - totalBatchedQty);
    if ((req.query.include_unbatched === '1' || req.query.include_unbatched === 'true') && unbatchedQty > 0) {
      out.push({
        id: null, product_id: product.id, batch_number: '', expiry_date: null,
        quantity: unbatchedQty, storage_location_id: product.storage_location_id ?? null,
        rack: product.rack ?? null,
        unit_sale_price: product.unit_sale_price, pack_sale_price: product.pack_sale_price,
        unit_purchase_price: product.unit_purchase_price, pack_purchase_price: product.pack_purchase_price,
        whole_sale_unit_price: product.whole_sale_unit_price, whole_sale_pack_price: product.whole_sale_pack_price,
        storage_location: null, is_unbatched: true, display_label: 'Unbatched Stock',
        is_fefo_recommended: false, is_expired: false,
      });
    }
    res.set('X-Total-Units', String(totalProductQty));
    res.set('X-Batched-Units', String(totalBatchedQty));
    res.set('X-Unbatched-Units', String(unbatchedQty));
    res.json(serialize(out));
  } catch (e) { next(e); }
});

async function loadBatchWithLocation(conn, id) {
  const [rows] = await conn.query(
    `SELECT b.*, sl.code AS storage_location_code, sl.name AS storage_location_name,
            sl.type AS storage_location_type, sl.default_rack AS storage_location_default_rack
     FROM batches b LEFT JOIN storage_locations sl ON sl.id = b.storage_location_id
     WHERE b.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  const b = rows[0];
  const { storage_location_code, storage_location_name, storage_location_type,
    storage_location_default_rack, ...rest } = b;
  return {
    ...rest,
    storage_location: b.storage_location_id ? {
      id: b.storage_location_id, code: storage_location_code,
      name: storage_location_name, type: storage_location_type,
      default_rack: storage_location_default_rack,
    } : null,
  };
}

// POST /api/products/:product/batches — allocate from unassigned stock only;
// product total is preserved.
router.post('/products/:product/batches', requirePerm('product.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const errors = {};
    if (!b.batch_number || String(b.batch_number).trim() === '') errors.batch_number = ['The batch number field is required.'];
    if (!b.expiry_date) errors.expiry_date = ['The expiry date field is required.'];
    // SQ12 sweep: presence-only check stored any string verbatim (sliced
    // to 10 chars), so 2026-02-30 became a real batch expiry_date feeding
    // expiry reports. Same strict calendar contract. POST only here — the
    // PUT below has its own identical check.
    else if (!isCalendarDate(String(b.expiry_date).slice(0, 10))) errors.expiry_date = ['The expiry date is not a valid date.'];
    if (b.quantity !== undefined && b.quantity !== null && (Number.isNaN(Number(b.quantity)) || Number(b.quantity) < 0)) errors.quantity = ['The quantity must be at least 0.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'batches', { batch_number: b.batch_number, rack: b.rack })) return;
    const batchNumber = String(b.batch_number).trim();
    const expiryDate = String(b.expiry_date).slice(0, 10);
    const qty = parseInt(b.quantity ?? 0, 10);
    const priceFields = ['unit_sale_price', 'pack_sale_price', 'unit_purchase_price',
      'pack_purchase_price', 'whole_sale_unit_price', 'whole_sale_pack_price'];
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [pRows] = await conn.query('SELECT * FROM products WHERE id = ? FOR UPDATE', [req.params.product]);
      if (!pRows.length) {
        const e = new Error('Not found'); e.status = 404; e.body = { message: 'Not found' }; throw e;
      }
      const product = pRows[0];
      const currentTotal = Math.max(0, Math.trunc(Number(product.quantity || 0)));
      const [[sumRow]] = await conn.query('SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ?', [product.id]);
      const alreadyBatched = Math.trunc(Number(sumRow.s || 0));
      const [[defLoc]] = await conn.query('SELECT id FROM storage_locations WHERE is_default = 1 ORDER BY id LIMIT 1');
      const [[firstLoc]] = await conn.query('SELECT id FROM storage_locations ORDER BY id LIMIT 1');
      const defaultLocationId = defLoc?.id ?? firstLoc?.id ?? null;
      const locationId = (b.storage_location_id !== undefined && b.storage_location_id !== null && b.storage_location_id !== '')
        ? Number(b.storage_location_id) : (product.storage_location_id ?? defaultLocationId);
      const rack = b.rack !== undefined ? (String(b.rack).trim() || null) : (product.rack ?? null);
      let existing = null;
      if (locationId !== null) {
        const [ex] = await conn.query(
          'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? AND storage_location_id = ? LIMIT 1 FOR UPDATE',
          [product.id, batchNumber, locationId]);
        existing = ex[0] || null;
      } else {
        const [ex] = await conn.query(
          'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? LIMIT 1 FOR UPDATE',
          [product.id, batchNumber]);
        existing = ex[0] || null;
      }
      const existingBatchQty = existing ? Math.trunc(Number(existing.quantity || 0)) : 0;
      const otherBatched = Math.max(0, alreadyBatched - existingBatchQty);
      const availableUnassigned = Math.max(0, currentTotal - otherBatched);
      if (!existing) {
        if (availableUnassigned <= 0) {
          const e = new Error('Validation failed'); e.status = 422;
          e.body = { message: 'The given data was invalid.', errors: { quantity: [`Cannot add a new batch because this product has 0 unassigned stock available (Total on-hand: ${currentTotal}, already batched: ${otherBatched}).`] } };
          throw e;
        }
        if (qty <= 0) {
          const e = new Error('Validation failed'); e.status = 422;
          e.body = { message: 'The given data was invalid.', errors: { quantity: [`Batch quantity must be at least 1 unit from unassigned stock (Available unassigned: ${availableUnassigned}).`] } };
          throw e;
        }
      }
      if (qty > availableUnassigned) {
        const e = new Error('Validation failed'); e.status = 422;
        e.body = { message: 'The given data was invalid.', errors: { quantity: [`Cannot assign ${qty} units to batch. Only ${availableUnassigned} unassigned units are available for this batch (Total on-hand: ${currentTotal}, other batches: ${otherBatched}).`] } };
        throw e;
      }
      let batchId;
      if (existing) {
        const updates = { expiry_date: expiryDate, quantity: qty, storage_location_id: locationId, rack };
        for (const f of priceFields) {
          if (b[f] !== undefined && b[f] !== null) updates[f] = Number(b[f]);
        }
        const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
        await conn.query(`UPDATE batches SET ${sets} WHERE id = ?`, [...Object.values(updates), existing.id]);
        batchId = existing.id;
      } else {
        const payload = {
          product_id: product.id, batch_number: batchNumber, expiry_date: expiryDate,
          quantity: qty, storage_location_id: locationId, rack,
        };
        for (const f of priceFields) {
          payload[f] = (b[f] !== undefined && b[f] !== null) ? Number(b[f]) : (product[f] ?? null);
        }
        const [ins] = await conn.query(
          `INSERT INTO batches (product_id, batch_number, expiry_date, quantity, storage_location_id, rack,
             unit_sale_price, pack_sale_price, unit_purchase_price, pack_purchase_price,
             whole_sale_unit_price, whole_sale_pack_price)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [payload.product_id, payload.batch_number, payload.expiry_date, payload.quantity,
           payload.storage_location_id, payload.rack, payload.unit_sale_price, payload.pack_sale_price,
           payload.unit_purchase_price, payload.pack_purchase_price,
           payload.whole_sale_unit_price, payload.whole_sale_pack_price]);
        batchId = ins.insertId;
      }
      const batch = await loadBatchWithLocation(conn, batchId);
      await conn.commit();
      return res.status(201).json(serialize(batch));
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/batches/:batch
router.put('/batches/:batch', requirePerm('product.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const errors = {};
    if (!b.batch_number || String(b.batch_number).trim() === '') errors.batch_number = ['The batch number field is required.'];
    if (!b.expiry_date) errors.expiry_date = ['The expiry date field is required.'];
    // SQ12 sweep: same as the batch POST above — PUT wrote expiry_date
    // verbatim too (2026-04-31 stored). Same strict calendar contract.
    else if (!isCalendarDate(String(b.expiry_date).slice(0, 10))) errors.expiry_date = ['The expiry date is not a valid date.'];
    if (b.quantity === undefined || b.quantity === null || Number.isNaN(Number(b.quantity)) || Number(b.quantity) < 0) errors.quantity = ['The quantity field is required and must be at least 0.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'batches', { batch_number: b.batch_number, rack: b.rack })) return;
    const [bRows] = await pool.query('SELECT * FROM batches WHERE id = ? LIMIT 1', [req.params.batch]);
    if (!bRows.length) return res.status(404).json({ message: 'Batch not found' });
    const batch = bRows[0];
    const targetLocationId = b.storage_location_id !== undefined
      ? (b.storage_location_id !== null && b.storage_location_id !== '' ? Number(b.storage_location_id) : null)
      : batch.storage_location_id;
    const [dup] = targetLocationId !== null
      ? await pool.query(
          'SELECT id FROM batches WHERE product_id = ? AND storage_location_id = ? AND batch_number = ? AND id != ? LIMIT 1',
          [batch.product_id, targetLocationId, String(b.batch_number).trim(), batch.id])
      : await pool.query(
          'SELECT id FROM batches WHERE product_id = ? AND storage_location_id IS NULL AND batch_number = ? AND id != ? LIMIT 1',
          [batch.product_id, String(b.batch_number).trim(), batch.id]);
    if (dup.length) {
      return validationError(res, { batch_number: ['The batch number has already been taken.'] });
    }
    const newQty = parseInt(b.quantity, 10);
    const priceFields = ['unit_sale_price', 'pack_sale_price', 'unit_purchase_price',
      'pack_purchase_price', 'whole_sale_unit_price', 'whole_sale_pack_price'];
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [pRows] = await conn.query('SELECT * FROM products WHERE id = ? FOR UPDATE', [batch.product_id]);
      const product = pRows[0];
      const currentTotal = Math.max(0, Math.trunc(Number(product.quantity || 0)));
      const [[sumRow]] = await conn.query('SELECT COALESCE(SUM(quantity), 0) AS s FROM batches WHERE product_id = ? AND id != ?', [batch.product_id, batch.id]);
      const otherBatched = Math.trunc(Number(sumRow.s || 0));
      const availableUnassigned = Math.max(0, currentTotal - otherBatched);
      if (newQty > availableUnassigned) {
        const unbatchedPool = Math.max(0, currentTotal - (otherBatched + Math.trunc(Number(batch.quantity || 0))));
        const e = new Error('Validation failed'); e.status = 422;
        e.body = { message: 'The given data was invalid.', errors: { quantity: [`Cannot assign ${newQty} units to batch. Maximum assignable quantity is ${availableUnassigned} units (Current batch: ${batch.quantity}, unassigned stock: ${unbatchedPool}).`] } };
        throw e;
      }
      const updates = {
        batch_number: String(b.batch_number).trim(),
        expiry_date: String(b.expiry_date).slice(0, 10),
        quantity: newQty,
        storage_location_id: targetLocationId,
      };
      if (b.rack !== undefined) updates.rack = String(b.rack).trim() || null;
      for (const f of priceFields) {
        if (b[f] !== undefined && b[f] !== null) updates[f] = Number(b[f]);
      }
      const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
      await conn.query(`UPDATE batches SET ${sets} WHERE id = ?`, [...Object.values(updates), batch.id]);
      const fresh = await loadBatchWithLocation(conn, batch.id);
      await conn.commit();
      return res.json(serialize(fresh));
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/batches/:batch/move-location — split/merge by (product, batch_number,
// storage_location); full move reassigns the row; same-location move updates rack only.
router.post('/batches/:batch/move-location',
  requirePerm('product.update', 'batch-expiry.update', 'stock-adjustment.create'),
  async (req, res, next) => {
  try {
    const b = req.body || {};
    const errors = {};
    if (!b.to_storage_location_id) errors.to_storage_location_id = ['The to storage location id field is required.'];
    if (b.quantity === undefined || b.quantity === null || parseInt(b.quantity, 10) < 1) errors.quantity = ['The quantity field is required and must be at least 1.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const moveQty = parseInt(b.quantity, 10);
    const toLocationId = Number(b.to_storage_location_id);
    const [locRows] = await pool.query('SELECT * FROM storage_locations WHERE id = ? LIMIT 1', [toLocationId]);
    if (!locRows.length) return validationError(res, { to_storage_location_id: ['The selected to storage location id is invalid.'] });
    const toLocation = locRows[0];
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [sRows] = await conn.query('SELECT * FROM batches WHERE id = ? FOR UPDATE', [req.params.batch]);
      if (!sRows.length) {
        const e = new Error('Not found'); e.status = 404; e.body = { message: 'Batch not found' }; throw e;
      }
      const sourceBatch = sRows[0];
      const sourceQty = Math.trunc(Number(sourceBatch.quantity || 0));
      const targetRack = (b.rack !== undefined && String(b.rack).trim() !== '')
        ? String(b.rack).trim() : (toLocation.default_rack ?? sourceBatch.rack ?? null);
      if (moveQty > sourceQty) {
        const e = new Error('Validation failed'); e.status = 422;
        e.body = { message: 'The given data was invalid.', errors: { quantity: [`Cannot move ${moveQty} units. Only ${sourceQty} units are available in this batch location.`] } };
        throw e;
      }
      if (Number(sourceBatch.storage_location_id) === toLocationId) {
        await conn.query('UPDATE batches SET rack = ? WHERE id = ?', [targetRack, sourceBatch.id]);
        const fresh = await loadBatchWithLocation(conn, sourceBatch.id);
        await conn.commit();
        return res.json({ message: 'Batch rack/location updated.', source_batch: serialize(fresh), target_batch: serialize(fresh) });
      }
      const [tRows] = await conn.query(
        `SELECT * FROM batches WHERE product_id = ? AND batch_number = ? AND storage_location_id = ? AND id != ? LIMIT 1 FOR UPDATE`,
        [sourceBatch.product_id, sourceBatch.batch_number, toLocationId, sourceBatch.id]);
      const targetBatch = tRows[0] || null;
      if (targetBatch) {
        await conn.query('UPDATE batches SET quantity = ?, rack = ? WHERE id = ?',
          [Math.trunc(Number(targetBatch.quantity || 0)) + moveQty, targetRack ?? targetBatch.rack, targetBatch.id]);
        let sourceResult = null;
        if (sourceQty - moveQty <= 0) {
          await conn.query('DELETE FROM batches WHERE id = ?', [sourceBatch.id]);
        } else {
          await conn.query('UPDATE batches SET quantity = ? WHERE id = ?', [sourceQty - moveQty, sourceBatch.id]);
          sourceResult = await loadBatchWithLocation(conn, sourceBatch.id);
        }
        const freshTarget = await loadBatchWithLocation(conn, targetBatch.id);
        await conn.commit();
        return res.json({
          message: `Moved ${moveQty} units to ${toLocation.name}.`,
          source_batch: sourceResult ? serialize(sourceResult) : null,
          target_batch: serialize(freshTarget),
        });
      }
      if (moveQty === sourceQty) {
        await conn.query('UPDATE batches SET storage_location_id = ?, rack = ? WHERE id = ?',
          [toLocationId, targetRack, sourceBatch.id]);
        const fresh = await loadBatchWithLocation(conn, sourceBatch.id);
        await conn.commit();
        return res.json({
          message: `Moved all ${moveQty} units to ${toLocation.name}.`,
          source_batch: null,
          target_batch: serialize(fresh),
        });
      }
      await conn.query('UPDATE batches SET quantity = ? WHERE id = ?', [sourceQty - moveQty, sourceBatch.id]);
      const [ins] = await conn.query(
        `INSERT INTO batches (product_id, batch_number, expiry_date, quantity, storage_location_id, rack,
           pack_purchase_price, unit_purchase_price, pack_sale_price, unit_sale_price,
           whole_sale_pack_price, whole_sale_unit_price)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sourceBatch.product_id, sourceBatch.batch_number, sourceBatch.expiry_date, moveQty, toLocationId, targetRack,
         sourceBatch.pack_purchase_price, sourceBatch.unit_purchase_price, sourceBatch.pack_sale_price,
         sourceBatch.unit_sale_price, sourceBatch.whole_sale_pack_price, sourceBatch.whole_sale_unit_price]);
      const sourceResult = await loadBatchWithLocation(conn, sourceBatch.id);
      const targetResult = await loadBatchWithLocation(conn, ins.insertId);
      await conn.commit();
      return res.json({
        message: `Split and moved ${moveQty} units to ${toLocation.name}.`,
        source_batch: serialize(sourceResult),
        target_batch: serialize(targetResult),
      });
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/batches/:batch — blocked when sale transactions reference the batch.
router.delete('/batches/:batch', requirePerm('product.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM batches WHERE id = ? LIMIT 1', [req.params.batch]);
    if (!rows.length) return res.status(404).json({ message: 'Batch not found' });
    const batch = rows[0];
    if (Number(batch.quantity || 0) > 0) {
      return res.status(422).json({
        message: `Cannot delete batch '${batch.batch_number}' because it still holds ${Number(batch.quantity)} unit(s) of stock. Adjust its quantity to 0 first.`,
        errors: { batch: [`Cannot delete batch '${batch.batch_number}' while it still has stock (${Number(batch.quantity)} units).`] },
      });
    }
    const [[sale]] = await pool.query(
      'SELECT id FROM sale_invoice_items WHERE product_id = ? AND batch_number = ? LIMIT 1',
      [batch.product_id, batch.batch_number]);
    if (sale) {
      return res.status(422).json({
        message: 'The given data was invalid.',
        errors: { batch: [`Cannot delete batch '${batch.batch_number}' because sale transactions are recorded for it. Adjust its quantity to 0 instead.`] },
      });
    }
    await pool.query('DELETE FROM batches WHERE id = ?', [batch.id]);
    res.json({ message: 'Batch deleted successfully' });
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
    // SQ7-BUG-05 sweep: ?search= was silently ignored (only ?q= worked).
    // Accept search as an alias of q — match by name.
    const q = String(req.query.q || req.query.search || '').trim();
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
    if (await checkStringLengths(res, 'formulations', { name })) return;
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
    // SQ7-BUG-05 sweep: ?search= was silently ignored. Match code, name,
    // type, or default rack.
    const search = String(req.query.search || '').trim();
    const where = search !== '' ? ' WHERE (code LIKE ? OR name LIKE ? OR type LIKE ? OR default_rack LIKE ?)' : '';
    const params = search !== '' ? [`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`] : [];
    const [rows] = await pool.query(`SELECT * FROM storage_locations${where} ORDER BY is_default DESC, id`, params);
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
    if (await checkStringLengths(res, 'storage_locations', { code: b.code, name: b.name, type: b.type, default_rack: b.default_rack, notes: b.notes })) return;
    // R16-BUG-02 sweep: duplicate code 500'd on the unique constraint — the
    // only route in the sweep without a pre-check (same pattern as CoA code).
    {
      const [[dup]] = await pool.query('SELECT id FROM storage_locations WHERE code = ? LIMIT 1', [String(b.code)]);
      if (dup) return validationError(res, { code: ['The code has already been taken.'] });
    }
    if (b.is_default) await pool.query('UPDATE storage_locations SET is_default = 0');
    const [ins] = await pool.query(
      'INSERT INTO storage_locations (code, name, type, default_rack, is_default, is_active, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [b.code, b.name, b.type || 'shop', b.default_rack || null, b.is_default ? 1 : 0, b.is_active === undefined ? 1 : (b.is_active ? 1 : 0), b.notes || null]);
    const [rows] = await pool.query('SELECT * FROM storage_locations WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// GET /api/storage-locations/:id
// SWEEP2-A1-BUG-12: PUT/DELETE :id existed but no show route — every other
// master-data resource has GET /:id.
router.get('/storage-locations/:id', requirePerm('product.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM storage_locations WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(rows[0]));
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
    if (await checkStringLengths(res, 'storage_locations', updates)) return;
    // R16-BUG-02 sweep: same duplicate-code pre-check as POST (see above).
    if (updates.code !== undefined) {
      const [[dup]] = await pool.query('SELECT id FROM storage_locations WHERE code = ? AND id != ? LIMIT 1', [String(updates.code), req.params.id]);
      if (dup) return validationError(res, { code: ['The code has already been taken.'] });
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
    // SWEEP2-A1-BUG-07: the unconditional delete 204'd for a nonexistent id.
    const [del] = await pool.query('DELETE FROM storage_locations WHERE id = ?', [req.params.id]);
    if (!del.affectedRows) return res.status(404).json({ message: 'Not found' });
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
// SWEEP-A5-BUG-01: the page reads `data.data` (Laravel paginator), the
// summary buckets, `days_remaining` / `effective_warning_days` per row, and
// sends status + supplier/brand/category/location/sort filters — the old
// handler returned `summary: { global_warning_days }` only and ignored every
// filter except `search`, so both pages rendered 0 rows with 0 counts.
// Bucketing + summary are computed in JS over the base-filtered set (not in
// SQL): the warning window is per-product (products.expiry_warning_days,
// falling back to the global setting), which has no portable MySQL/SQLite
// date arithmetic. The batches table is small (hundreds of rows), so one
// unpaginated base query keeps the tab counts and the list in exact
// agreement. Buckets match the pages' own definitions:
//   expired  = days_remaining < 0
//   critical = 0..30 days left
//   warning  = 31..effective_warning_days days left
//   safe     = beyond the warning window
router.get('/batch-expiry', requirePerm('batch-expiry.view'), async (req, res, next) => {
  try {
    const { perPage, page } = pageParams(req, 25, 100);
    // SQ7-BUG-05 sweep: ?search= was silently ignored. Match product name,
    // product code, batch number, brand, or supplier.
    const search = String(req.query.search || '').trim();
    const status = ['all', 'expired', 'critical', 'warning', 'safe'].includes(String(req.query.status || '').trim().toLowerCase())
      ? String(req.query.status).trim().toLowerCase() : 'all';
    const includeZeroQty = req.query.include_zero_qty === '1' || req.query.include_zero_qty === 1 || req.query.include_zero_qty === true;
    const numParam = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
    const supplierId = numParam(req.query.supplier_id);
    const brandId = numParam(req.query.brand_id);
    const categoryId = numParam(req.query.category_id);
    const storageLocationId = numParam(req.query.storage_location_id);
    const sortBy = ['expiry_date', 'days_remaining', 'quantity', 'value_at_risk'].includes(String(req.query.sort_by || ''))
      ? String(req.query.sort_by) : 'expiry_date';
    const sortDir = String(req.query.sort_dir || 'asc').toLowerCase() === 'desc' ? -1 : 1;

    const where = ['b.expiry_date IS NOT NULL'];
    const params = [];
    if (!includeZeroQty) where.push('b.quantity > 0');
    if (search !== '') {
      where.push('(p.name LIKE ? OR p.product_code LIKE ? OR b.batch_number LIKE ? OR br.name LIKE ? OR s.name LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (supplierId) { where.push('p.supplier_id = ?'); params.push(supplierId); }
    if (brandId) { where.push('p.brand_id = ?'); params.push(brandId); }
    if (categoryId) { where.push('p.category_id = ?'); params.push(categoryId); }
    if (storageLocationId) { where.push('b.storage_location_id = ?'); params.push(storageLocationId); }

    const [[setRow]] = await pool.query('SELECT expiry_warning_days FROM settings WHERE id = 1 LIMIT 1');
    const globalWarningDays = Number(setRow?.expiry_warning_days ?? 90);

    const [rows] = await pool.query(
      `SELECT b.*, b.id AS batch_id, b.rack AS batch_rack,
              p.name AS product_name, p.product_code, p.brand_id, p.pack_size,
              p.rack AS product_rack, p.expiry_warning_days AS product_warning_days,
              br.name AS brand_name, s.name AS supplier_name,
              sl.name AS storage_location_name, sl.type AS storage_location_type
       FROM batches b JOIN products p ON p.id = b.product_id
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       LEFT JOIN storage_locations sl ON sl.id = b.storage_location_id
       WHERE ${where.join(' AND ')}`,
      params);

    // UTC-midnight day diff, so the bucket never depends on server TZ.
    const todayMs = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
    const round2 = (n) => Math.round(n * 100) / 100;
    const enriched = rows.map((r) => {
      const daysRemaining = Math.round((Date.parse(`${String(r.expiry_date).slice(0, 10)}T00:00:00Z`) - todayMs) / 86400000);
      const effectiveWarningDays = r.product_warning_days === null || r.product_warning_days === undefined
        ? globalWarningDays : Number(r.product_warning_days);
      const value = round2(Number(r.quantity || 0) * Number(r.unit_purchase_price || 0));
      const bucket = daysRemaining < 0 ? 'expired'
        : daysRemaining <= 30 ? 'critical'
        : daysRemaining <= effectiveWarningDays ? 'warning' : 'safe';
      return { ...r, days_remaining: daysRemaining, effective_warning_days: effectiveWarningDays, _bucket: bucket, _value: value };
    });

    // Summary over the base set (status excluded, so tab counts stay
    // comparable when switching tabs). Value = qty x unit cost.
    const sumBucket = (bucket) => enriched.filter((r) => r._bucket === bucket);
    const sumQty = (list) => list.reduce((a, r) => a + Number(r.quantity || 0), 0);
    const sumVal = (list) => round2(list.reduce((a, r) => a + r._value, 0));
    const expired = sumBucket('expired');
    const critical = sumBucket('critical');
    const warning = sumBucket('warning');
    const summary = {
      global_warning_days: globalWarningDays,
      total_batches_tracked: enriched.length,
      total_expired_batches: expired.length,
      total_expired_qty: sumQty(expired),
      total_expired_value: sumVal(expired),
      total_critical_batches: critical.length,
      total_critical_qty: sumQty(critical),
      total_critical_value: sumVal(critical),
      total_warning_batches: warning.length,
      total_warning_qty: sumQty(warning),
      total_warning_value: sumVal(warning),
      total_stock_value_at_risk: sumVal([...expired, ...critical, ...warning]),
    };

    const filtered = status === 'all' ? enriched : enriched.filter((r) => r._bucket === status);
    const sortVal = (r) => (sortBy === 'days_remaining' ? r.days_remaining : sortBy === 'quantity' ? Number(r.quantity || 0) : sortBy === 'value_at_risk' ? r._value : String(r.expiry_date || ''));
    filtered.sort((a, b) => {
      const av = sortVal(a); const bv = sortVal(b);
      if (av < bv) return -1 * sortDir;
      if (av > bv) return 1 * sortDir;
      if (a.expiry_date < b.expiry_date) return -1;
      if (a.expiry_date > b.expiry_date) return 1;
      return a.id - b.id;
    });

    const offset = (page - 1) * perPage;
    const pageRows = filtered.slice(offset, offset + perPage).map(({ _bucket, _value, ...r }) => r);
    const payload = paginate(req, filtered.length, pageRows, perPage, page);
    payload.summary = summary;
    res.json(payload);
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
    const limitParam = Number(req.query.limit || req.query.per_page || 25);
    const perPage = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : 25;
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const offset = (page - 1) * perPage;

    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim();
    const conds = [];
    const params = [];
    if (status && ['pending', 'ordered', 'fulfilled', 'cancelled'].includes(status)) {
      conds.push('ud.status = ?');
      params.push(status);
    }
    if (search !== '') {
      conds.push('(ud.requested_name LIKE ? OR p.name LIKE ? OR c.name LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    const whereSql = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';

    const [[cnt]] = await pool.query(
      `SELECT COUNT(*) AS n FROM user_demands ud
       LEFT JOIN products p ON p.id = ud.product_id
       LEFT JOIN customers c ON c.id = ud.customer_id${whereSql}`, params);

    const [statusCounts] = await pool.query(
      `SELECT status, COUNT(*) AS n FROM user_demands GROUP BY status`
    );
    const countsByStatus = { pending: 0, ordered: 0, fulfilled: 0, cancelled: 0 };
    let totalAll = 0;
    for (const sc of statusCounts) {
      const n = Number(sc.n || 0);
      totalAll += n;
      if (sc.status in countsByStatus) countsByStatus[sc.status] = n;
    }

    const [rawRows] = await pool.query(
      `SELECT ud.*,
              p.name AS product_name, p.product_code AS product_code, p.quantity AS product_quantity,
              b.name AS product_brand_name, s.name AS product_supplier_name,
              c.name AS customer_name, u.name AS requester_name
       FROM user_demands ud
       LEFT JOIN products p ON p.id = ud.product_id
       LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       LEFT JOIN customers c ON c.id = ud.customer_id
       LEFT JOIN users u ON u.id = ud.requested_by
       ${whereSql}
       ORDER BY ud.id DESC LIMIT ? OFFSET ?`, [...params, perPage, offset]);

    const formattedRows = rawRows.map((r) => ({
      ...serialize(r),
      product: r.product_id
        ? { id: r.product_id, name: r.product_name, product_code: r.product_code, quantity: r.product_quantity }
        : null,
      requester: r.requested_by ? { id: r.requested_by, name: r.requester_name } : null,
      customer: r.customer_id ? { id: r.customer_id, name: r.customer_name } : null,
    }));

    const paginated = paginate(req, Number(cnt.n), formattedRows, perPage, page);
    res.json({
      ...paginated,
      rows: formattedRows,
      count: totalAll,
      pending_count: countsByStatus.pending,
      ordered_count: countsByStatus.ordered,
      fulfilled_count: countsByStatus.fulfilled,
      cancelled_count: countsByStatus.cancelled,
    });
  } catch (e) { next(e); }
});
// POST /api/user-demands
router.post('/user-demands', requirePerm('user-demands.create'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const itemsInput = Array.isArray(b.items) ? b.items : [b];
    if (!itemsInput.length) {
      return validationError(res, { items: ['Please select at least one product.'] });
    }

    // Atomic multi-item create (full-page test): validate EVERY item
    // first, then insert all in one transaction. The old loop inserted
    // as it went, so item 2 failing (bad product/customer) left item 1
    // already saved — a partial demand the operator never confirmed.
    const prepared = [];
    for (let idx = 0; idx < itemsInput.length; idx++) {
      const item = itemsInput[idx] || {};
      const productId = item.product_id ? Number(item.product_id) : null;
      let requestedName = String(item.requested_name || '').trim();
      if (!requestedName && productId) {
        const [prodRows] = await pool.query('SELECT name FROM products WHERE id = ? LIMIT 1', [productId]);
        if (prodRows.length) requestedName = String(prodRows[0].name || '').trim();
      }
      if (!productId && !requestedName) {
        return validationError(res, {
          [`items.${idx}.product_id`]: ['Please select a product or provide a requested name.'],
        });
      }
      // SWEEP2-A1-BUG-04: a nonexistent product_id 500'd on the FK — check
      // existence first and 422 like the other master-data routes.
      if (productId) {
        const [prodRows] = await pool.query('SELECT id FROM products WHERE id = ? LIMIT 1', [productId]);
        if (!prodRows.length) {
          return validationError(res, {
            [`items.${idx}.product_id`]: ['The selected product is invalid.'],
          });
        }
      }
      // Same FK class: a nonexistent customer_id would 500 the same way.
      const custId = item.customer_id ?? b.customer_id ?? null;
      if (custId !== null && custId !== undefined && custId !== '') {
        const [custRows] = await pool.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [custId]);
        if (!custRows.length) {
          return validationError(res, {
            [`items.${idx}.customer_id`]: ['The selected customer is invalid.'],
          });
        }
      }
      const finalName = requestedName || `Product #${productId}`;
      if (await checkStringLengths(res, 'user_demands', { requested_name: finalName, notes: item.notes })) return;
      const qty = Math.max(1, Number(item.requested_quantity || 1) || 1);
      prepared.push([productId, req.user.id, finalName, qty, item.notes || null, 'pending', custId || null]);
    }

    const conn = await pool.getConnection();
    let created;
    try {
      await conn.beginTransaction();
      created = [];
      for (const params of prepared) {
        const [ins] = await conn.query(
          'INSERT INTO user_demands (product_id, requested_by, requested_name, requested_quantity, notes, status, customer_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
          params
        );
        const [rows] = await conn.query('SELECT * FROM user_demands WHERE id = ? LIMIT 1', [ins.insertId]);
        if (rows.length) created.push(serialize(rows[0]));
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }

    res.status(201).json(Array.isArray(b.items) ? { created, count: created.length } : (created[0] || {}));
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
    // SWEEP2-A1-BUG-06: update accepted any status string and quantity 0
    // (create clamps to >= 1, update did not). Validate both here.
    if (updates.status !== undefined && !['pending', 'ordered', 'fulfilled', 'cancelled'].includes(String(updates.status))) {
      return validationError(res, { status: ['The selected status is invalid.'] });
    }
    if (updates.requested_quantity !== undefined) {
      updates.requested_quantity = Math.max(1, Number(updates.requested_quantity) || 1);
    }
    if (updates.customer_id !== undefined && updates.customer_id !== null && updates.customer_id !== '') {
      const [custRows] = await pool.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [updates.customer_id]);
      if (!custRows.length) {
        return validationError(res, { customer_id: ['The selected customer is invalid.'] });
      }
    }
    if (await checkStringLengths(res, 'user_demands', updates)) return;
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
    // SWEEP2-A1-BUG-07: the unconditional delete 204'd for a nonexistent id.
    const [del] = await pool.query('DELETE FROM user_demands WHERE id = ?', [req.params.id]);
    if (!del.affectedRows) return res.status(404).json({ message: 'Not found' });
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

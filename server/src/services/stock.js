// Batched stock engine + ledger / allocation helpers for Phase 2.
//
// THE SPEED FIX: the Laravel/.NET invoice save loops per item (re-query
// batches + product, save batch, save product — hundreds of round trips for
// a 50-100 line invoice). Here every invoice save does:
//   1. ONE SELECT for all involved products (FOR UPDATE)
//   2. ONE SELECT for all involved batches (FOR UPDATE)
//   3. All stock maths in memory
//   4. ONE multi-row CASE UPDATE for products, ONE for batches,
//      ONE multi-row INSERT for invoice items
// inside a single transaction. Statement count is O(1) in the number of
// invoice lines, not O(n).
//
// Dates are NEVER wrapped in DATE() — direct date ranges keep indexes usable.
const { pool } = require('../db');
const { vfail, fail, r2 } = require('./invoiceCalc');

const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const toNum = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));
const todayStr = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const isExpired = (dateStr) => {
  if (!dateStr) return false;
  return String(dateStr).slice(0, 10) < todayStr();
};

// ---------- generic bulk helpers ----------
// Single UPDATE with CASE expressions: one statement for any number of rows.
async function bulkUpdate(conn, table, rows, fields) {
  if (!rows.length) return;
  const ids = rows.map((r) => r.id);
  const sets = fields.map((f) => {
    const whens = rows.map(() => `WHEN ? THEN ?`).join(' ');
    return `${f} = CASE id ${whens} ELSE ${f} END`;
  }).join(', ');
  const params = [];
  for (const f of fields) {
    for (const r of rows) { params.push(r.id, r[f]); }
  }
  await conn.query(`UPDATE ${table} SET ${sets} WHERE id IN (${ids.map(() => '?').join(',')})`, [...params, ...ids]);
}

async function bulkInsert(conn, table, rows, fields) {
  if (!rows.length) return [];
  const placeholders = rows.map(() => `(${fields.map(() => '?').join(', ')})`).join(', ');
  const params = [];
  for (const r of rows) for (const f of fields) params.push(r[f] === undefined ? null : r[f]);
  const [res] = await conn.query(`INSERT INTO ${table} (${fields.join(', ')}) VALUES ${placeholders}`, params);
  return res;
}

function refreshMargins(p) {
  const avg = toNum(p.avg_price);
  const retail = toNum(p.unit_sale_price);
  const wholesale = toNum(p.whole_sale_unit_price);
  p.margin = (retail > 0 && avg > 0) ? r2(((retail - avg) / retail) * 100) : 0;
  p.whole_sale_margin = (wholesale > 0 && avg > 0) ? r2(((wholesale - avg) / wholesale) * 100) : 0;
}

// ---------- sale stock availability (port of SaleStockAvailability::validate) ----------
function matchingBatches(batches, row) {
  const number = String(row.batch_number ?? row.batch ?? '').trim();
  if (number === '' || number === '__unbatched__') return [];
  const expiry = String(row.expiry ?? row.expiry_date ?? '').trim().slice(0, 10);
  const matches = batches.filter((b) =>
    Number(b.product_id) === Number(row.product_id)
    && String(b.batch_number).trim() === number
    && (expiry === '' || String(b.expiry_date || '').slice(0, 10) === expiry));
  // Laravel: sortByDesc((qty>0 ? 1000000 : 0) + qty - id) — biggest stock first, ties → lowest id.
  matches.sort((a, b) => {
    const va = (toNum(a.quantity) > 0 ? 1000000 : 0) + toNum(a.quantity) - Number(a.id);
    const vb = (toNum(b.quantity) > 0 ? 1000000 : 0) + toNum(b.quantity) - Number(b.id);
    return vb - va;
  });
  return matches;
}

function matchBatch(batches, row) {
  const number = String(row.batch_number ?? row.batch ?? '').trim();
  if (number === '' || number === '__unbatched__') return null;
  if (row.batch_id) {
    const byId = batches.find((b) => Number(b.id) === Number(row.batch_id) && Number(b.product_id) === Number(row.product_id));
    if (byId) return byId;
  }
  const matches = matchingBatches(batches, row);
  if (!matches.length) return null;
  if (matches.length === 1) return matches[0];
  if (row.storage_location_id) {
    const byLoc = matches.find((b) => Number(b.storage_location_id) === Number(row.storage_location_id));
    if (byLoc) return byLoc;
  }
  return matches[0];
}

const unitsOf = (row) => (Number(row.quantity) || 0) + Math.max(0, Number(row.bonus) || 0);

// Validate requested sale quantities against on-hand stock, honouring the
// original items of an invoice being updated (their stock is "restored").
async function validateSaleAvailability(conn, items, originalItems, opts = {}) {
  const { user, expiredOverride = false, canOverrideExpired, allowFreeDuplicateLine = false } = opts;
  const originals = originalItems || [];
  const ids = [...new Set([...items, ...originals].map((r) => Number(r.product_id)).filter(Boolean))].sort((a, b) => a - b);
  const [products] = ids.length
    ? await conn.query(`SELECT * FROM products WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, ids)
    : [[]];
  const productById = new Map(products.map((p) => [Number(p.id), p]));
  const [batches] = ids.length
    ? await conn.query(`SELECT * FROM batches WHERE product_id IN (${ids.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, ids)
    : [[]];

  const restored = new Map(); // productId -> units restored by original items
  const batchRestored = new Map(); // batchId -> units restored
  const unbatchedRestored = new Map();
  for (const old of originals) {
    const units = unitsOf(old);
    restored.set(Number(old.product_id), (restored.get(Number(old.product_id)) || 0) + units);
    const b = matchBatch(batches, old);
    if (b) batchRestored.set(Number(b.id), (batchRestored.get(Number(b.id)) || 0) + units);
    else unbatchedRestored.set(Number(old.product_id), (unbatchedRestored.get(Number(old.product_id)) || 0) + units);
  }

  const requested = new Map();
  const batchRequested = new Map();
  const unbatchedRequested = new Map();
  const seenAllocations = new Map(); // productId -> Map(allocationKey -> {paid, free})

  const expiredBlock = (product, batch, index) => {
    if (!expiredOverride) {
      fail(422, {
        message: batch
          ? `Batch '${batch.batch_number}' for '${product.name}' expired on ${String(batch.expiry_date).slice(0, 10)} and cannot be sold without supervisor override.`
          : `Stock for '${product.name}' has expired and cannot be sold without supervisor override.`,
        requires_expired_override: true,
        product_id: product.id, product_name: product.name,
        ...(batch ? { batch_number: batch.batch_number, expiry_date: String(batch.expiry_date).slice(0, 10) } : {}),
        errors: { [`items.${index}.batch_number`]: ['Expired stock requires supervisor override.'] },
      });
    }
    if (!canOverrideExpired || !canOverrideExpired(user)) {
      fail(403, { message: 'You do not have permission to sell expired stock.', code: 'EXPIRED_STOCK_UNAUTHORIZED' });
    }
  };

  for (let index = 0; index < items.length; index++) {
    const row = items[index];
    const product = productById.get(Number(row.product_id));
    if (!product) vfail({ [`items.${index}.product_id`]: ['This product is no longer available.'] });
    const rowUnits = unitsOf(row);
    const pid = Number(product.id);
    requested.set(pid, (requested.get(pid) || 0) + rowUnits);
    const available = toNum(product.quantity) + (restored.get(pid) || 0);
    if (requested.get(pid) > available) {
      vfail({ [`items.${index}.quantity`]: [`Insufficient stock for ${product.name}. Available: ${available} units; requested: ${requested.get(pid)} units.`] });
    }

    const batchNo = String(row.batch_number ?? row.batch ?? '').trim();
    const allocationKey = (batchNo !== '' && batchNo !== '__unbatched__') ? `batch:${batchNo}` : 'unbatched';
    // Customer-app deal free lines (2026-12-18) ride as their own
    // 0-price line for a product the customer also paid for, from the
    // same batch/unbatched stock. That ONE free duplicate is allowed
    // ONLY for a customer-app order invoice (allowFreeDuplicateLine,
    // set by saleInvoices create/update for a linked customer order);
    // every other sale keeps the strict one-line-per-allocation rule:
    // requested/unbatchedRequested accumulate across rows, so the
    // availability maths above stays exact. Two paid lines (or two
    // free lines) on one allocation still reject as before.
    const rowIsFree = Number(row.price) === 0;
    if (!seenAllocations.has(pid)) seenAllocations.set(pid, new Map());
    const seenForProduct = seenAllocations.get(pid);
    const prior = seenForProduct.get(allocationKey);
    if (prior && !(allowFreeDuplicateLine && rowIsFree && !prior.free)) {
      if (allocationKey === 'unbatched') {
        vfail({ [`items.${index}.quantity`]: [`Unassigned stock for ${product.name} can only be added once per invoice.`] });
      }
      vfail({ [`items.${index}.batch_number`]: [`Duplicate batch '${batchNo}' for ${product.name}. Each batch can only be selected once per invoice.`] });
    }
    seenForProduct.set(allocationKey, {
      paid: Boolean(prior?.paid) || !rowIsFree,
      free: Boolean(prior?.free) || rowIsFree,
    });

    if (allocationKey.startsWith('batch:')) {
      const batch = matchBatch(batches, row);
      if (!batch) {
        vfail({ [`items.${index}.batch_number`]: [`The selected batch for ${product.name} is unavailable or ambiguous. Select a valid batch and expiry.`] });
      }
      if (isExpired(batch.expiry_date)) expiredBlock(product, batch, index);
      const groupKey = `${pid}:${batch.batch_number}`;
      batchRequested.set(groupKey, (batchRequested.get(groupKey) || 0) + rowUnits);
      const matching = matchingBatches(batches, row);
      const availableBatchQty = matching.reduce((s, b) => s + toNum(b.quantity), 0)
        + matching.reduce((s, b) => s + (batchRestored.get(Number(b.id)) || 0), 0);
      if (batchRequested.get(groupKey) > availableBatchQty) {
        vfail({ [`items.${index}.quantity`]: [`Insufficient stock in batch ${batch.batch_number} for ${product.name}. Available: ${availableBatchQty} units; requested: ${batchRequested.get(groupKey)} units.`] });
      }
    } else {
      const productBatches = batches.filter((b) => Number(b.product_id) === pid);
      if (productBatches.length) {
        const totalBatched = productBatches.reduce((s, b) => s + toNum(b.quantity), 0);
        const unbatchedAvailable = Math.max(0, (toNum(product.quantity) + (unbatchedRestored.get(pid) || 0)) - totalBatched);
        unbatchedRequested.set(pid, (unbatchedRequested.get(pid) || 0) + rowUnits);
        if (unbatchedRequested.get(pid) > unbatchedAvailable) {
          const allExpired = productBatches.every((b) => isExpired(b.expiry_date));
          if (unbatchedAvailable === 0 && allExpired) {
            const earliest = [...productBatches].sort((a, b) => String(a.expiry_date || '').localeCompare(String(b.expiry_date || '')))[0];
            if (!expiredOverride) {
              fail(422, {
                message: `Stock for '${product.name}' has expired (${String(earliest.expiry_date).slice(0, 10)}) and cannot be sold without supervisor override.`,
                requires_expired_override: true, product_id: pid, product_name: product.name,
                expiry_date: String(earliest.expiry_date).slice(0, 10),
                errors: { [`items.${index}.quantity`]: [`Stock for '${product.name}' has expired and cannot be sold without supervisor override.`] },
              });
            }
            if (!canOverrideExpired || !canOverrideExpired(user)) {
              fail(403, { message: 'You do not have permission to sell expired stock.', code: 'EXPIRED_STOCK_UNAUTHORIZED' });
            }
          }
          vfail({ [`items.${index}.quantity`]: [`Insufficient unbatched stock for ${product.name}. Available unbatched: ${unbatchedAvailable} units (${totalBatched} units are assigned to batches). Please select a batch.`] });
        }
      }
    }
  }
  return { products: productById, batches };
}

// ---------- batched sale stock application ----------
// deltas: [{ product_id, batch_number, expiry, delta }] (delta < 0 = sale, > 0 = restore).
// Loads products + batches ONCE, computes everything in memory, applies with
// one CASE UPDATE per table. Throws 422 on insufficient stock.
async function applySaleDeltas(conn, deltas) {
  if (!deltas.length) return;
  const productIds = [...new Set(deltas.map((d) => Number(d.product_id)).filter(Boolean))];
  const [products] = await conn.query(
    `SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')}) FOR UPDATE`, productIds);
  const productById = new Map(products.map((p) => [Number(p.id), { ...p }]));
  const [batchRows] = await conn.query(
    `SELECT * FROM batches WHERE product_id IN (${productIds.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, productIds);
  const batchesByProduct = new Map();
  for (const b of batchRows) {
    if (!batchesByProduct.has(Number(b.product_id))) batchesByProduct.set(Number(b.product_id), []);
    batchesByProduct.get(Number(b.product_id)).push({ ...b });
  }

  const batchUpdates = new Map(); // batchId -> new quantity
  const productUpdates = [];

  for (const pid of productIds) {
    const product = productById.get(pid);
    if (!product) vfail({ items: [`Product #${pid} not found.`] });
    const pDeltas = deltas.filter((d) => Number(d.product_id) === pid);
    const batches = batchesByProduct.get(pid) || [];
    const batchQty = new Map(batches.map((b) => [Number(b.id), toNum(b.quantity)]));

    // Batched (named) deltas first.
    for (const d of pDeltas) {
      const batchNo = String(d.batch_number ?? '').trim();
      if (batchNo === '' || batchNo === '__unbatched__') continue;
      const matches = matchingBatches(batches.map((b) => ({ ...b, quantity: batchQty.get(Number(b.id)) })), d);
      if (!matches.length) continue; // no matching batch: product qty still moves
      if (d.delta < 0) {
        let remaining = Math.abs(d.delta);
        const totalAvail = matches.reduce((s, b) => s + batchQty.get(Number(b.id)), 0);
        if (totalAvail < remaining) {
          vfail({ items: ['Selected batch has insufficient stock.'] });
        }
        for (const b of matches) {
          if (remaining <= 0) break;
          const before = batchQty.get(Number(b.id));
          const deduct = Math.min(before, remaining);
          if (deduct > 0) { batchQty.set(Number(b.id), before - deduct); remaining -= deduct; }
        }
      } else {
        const first = matches[0];
        batchQty.set(Number(first.id), batchQty.get(Number(first.id)) + d.delta);
      }
    }

    const totalDelta = pDeltas.reduce((s, d) => s + d.delta, 0);
    let newQty = toNum(product.quantity) + totalDelta;
    if (newQty < 0) vfail({ items: ['Product has insufficient stock.'] });

    // Unbatched sale: if product stock falls below total batch stock, pull the
    // excess out of batches in FEFO order (non-expired first, earliest expiry).
    const hasUnbatchedNegative = pDeltas.some((d) => {
      const bn = String(d.batch_number ?? '').trim();
      return (bn === '' || bn === '__unbatched__') && d.delta < 0;
    });
    if (hasUnbatchedNegative) {
      let totalBatchQty = 0;
      for (const q of batchQty.values()) totalBatchQty += q;
      if (totalBatchQty > newQty) {
        let excess = totalBatchQty - newQty;
        const fefo = [...batches].sort((a, b) => {
          const aExp = isExpired(a.expiry_date) ? 1 : 0;
          const bExp = isExpired(b.expiry_date) ? 1 : 0;
          if (aExp !== bExp) return aExp - bExp;
          const cmp = String(a.expiry_date || '').localeCompare(String(b.expiry_date || ''));
          return cmp !== 0 ? cmp : Number(a.id) - Number(b.id);
        });
        for (const b of fefo) {
          if (excess <= 0) break;
          const before = batchQty.get(Number(b.id));
          const deduct = Math.min(before, excess);
          if (deduct > 0) { batchQty.set(Number(b.id), before - deduct); excess -= deduct; }
        }
      }
    }

    const upd = {
      id: pid,
      quantity: newQty,
      avg_price: toNum(product.avg_price),
      margin: toNum(product.margin),
      whole_sale_margin: toNum(product.whole_sale_margin),
    };
    if (newQty <= 0) { upd.avg_price = 0; upd.margin = 0; upd.whole_sale_margin = 0; }
    productUpdates.push(upd);
    for (const b of batches) {
      const nq = batchQty.get(Number(b.id));
      if (nq !== toNum(b.quantity)) batchUpdates.set(Number(b.id), nq);
    }
  }

  await bulkUpdate(conn, 'products', productUpdates,
    ['quantity', 'avg_price', 'margin', 'whole_sale_margin']);
  if (batchUpdates.size) {
    await bulkUpdate(conn, 'batches',
      [...batchUpdates.entries()].map(([id, quantity]) => ({ id, quantity })), ['quantity']);
  }
}

// ---------- batched purchase stock application ----------
// changes: [{ product_id, delta, effCost, batch, expiry, pack_size, pricing: {...}, storage_location_id, rack }]
// delta > 0 = stock in (moving weighted avg), delta < 0 = stock out (revert).
// Grouped by stock key by the caller; applied per product in memory, then
// one CASE UPDATE for products, one for batches, one multi-row INSERT for
// brand-new batches.
async function applyPurchaseChanges(conn, changes) {
  if (!changes.length) return { newBatches: [] };
  const productIds = [...new Set(changes.map((c) => Number(c.product_id)).filter(Boolean))];
  const [products] = await conn.query(
    `SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')}) FOR UPDATE`, productIds);
  const productById = new Map(products.map((p) => [Number(p.id), { ...p }]));
  const [batchRows] = await conn.query(
    `SELECT * FROM batches WHERE product_id IN (${productIds.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, productIds);
  const batchByKey = new Map(); // product|batch|expiry -> row
  for (const b of batchRows) {
    batchByKey.set(`${b.product_id}|${String(b.batch_number).trim()}|${String(b.expiry_date || '').slice(0, 10)}`, { ...b });
  }

  const productUpdates = new Map(); // pid -> updated product row (working copy)
  const batchUpdates = new Map(); // batchId -> {id, quantity, ...pricing}
  const newBatches = [];

  const workingProduct = (pid) => {
    if (!productUpdates.has(pid)) {
      const p = productById.get(pid);
      if (!p) vfail({ items: [`Product #${pid} not found.`] });
      productUpdates.set(pid, { ...p });
    }
    return productUpdates.get(pid);
  };

  for (const c of changes) {
    const pid = Number(c.product_id);
    const p = workingProduct(pid);
    const currentQty = toNum(p.quantity);
    const oldAvg = toNum(p.avg_price);
    const delta = c.delta;
    const effCost = Number(c.effCost) || 0;

    if (delta > 0) {
      // applyPurchaseFromItem: moving weighted average on on-hand stock.
      if (currentQty < 0) {
        const totalQty = currentQty + delta;
        p.quantity = totalQty;
        if (totalQty <= 0) { p.avg_price = 0; refreshMargins(p); }
        else { p.avg_price = r2(Math.max(effCost, 0)); refreshMargins(p); }
      } else {
        const totalQty = currentQty + delta;
        let weighted;
        if (oldAvg <= 0 && effCost > 0) {
          weighted = effCost;
        } else if (effCost <= 0 && oldAvg > 0) {
          weighted = oldAvg;
        } else {
          weighted = totalQty > 0 ? ((Math.max(0, currentQty) * oldAvg + delta * effCost) / totalQty) : 0;
        }
        p.quantity = totalQty;
        if (c.pricing) {
          for (const f of ['pack_purchase_price', 'unit_purchase_price', 'pack_sale_price', 'unit_sale_price', 'whole_sale_pack_price', 'whole_sale_unit_price']) {
            if (c.pricing[f] !== undefined && c.pricing[f] !== null) p[f] = c.pricing[f];
          }
        }
        p.avg_price = r2(Math.max(weighted, 0));
        refreshMargins(p);
      }
    } else if (delta < 0) {
      // revertPurchaseFromItem
      const removal = Math.abs(delta);
      const remainingQty = currentQty - removal;
      if (remainingQty <= 0) {
        p.quantity = 0;
        p.avg_price = 0;
        refreshMargins(p);
      } else {
        const remainingValue = Math.max(0, currentQty * oldAvg - removal * effCost);
        p.quantity = remainingQty;
        p.avg_price = r2(remainingValue / remainingQty);
        refreshMargins(p);
      }
    }

    // Batch side.
    const batchNo = String(c.batch ?? '').trim();
    const expiry = String(c.expiry ?? '').trim().slice(0, 10);
    if (batchNo !== '' && expiry !== '') {
      const key = `${pid}|${batchNo}|${expiry}`;
      let b = batchByKey.get(key);
      if (!b) {
        const pending = newBatches.find((nb) => nb._key === key);
        if (pending) { b = pending; }
      }
      if (b) {
        const newQty = Math.max(0, toNum(b.quantity) + delta);
        b.quantity = newQty;
        if (c.pricing && delta > 0) {
          for (const f of ['pack_purchase_price', 'unit_purchase_price', 'pack_sale_price', 'unit_sale_price', 'whole_sale_pack_price', 'whole_sale_unit_price']) {
            if (c.pricing[f] !== undefined && c.pricing[f] !== null) b[f] = c.pricing[f];
          }
        }
        if (!b._new) batchUpdates.set(Number(b.id), b);
      } else if (delta > 0) {
        const nb = {
          _key: key, _new: true,
          product_id: pid, batch_number: batchNo, expiry_date: expiry, quantity: delta,
          storage_location_id: c.storage_location_id ?? p.storage_location_id ?? null,
          rack: c.rack ?? p.rack ?? null,
          pack_purchase_price: c.pricing?.pack_purchase_price ?? p.pack_purchase_price ?? null,
          unit_purchase_price: c.pricing?.unit_purchase_price ?? p.unit_purchase_price ?? null,
          pack_sale_price: c.pricing?.pack_sale_price ?? p.pack_sale_price ?? null,
          unit_sale_price: c.pricing?.unit_sale_price ?? p.unit_sale_price ?? null,
          whole_sale_pack_price: c.pricing?.whole_sale_pack_price ?? p.whole_sale_pack_price ?? null,
          whole_sale_unit_price: c.pricing?.whole_sale_unit_price ?? p.whole_sale_unit_price ?? null,
        };
        newBatches.push(nb);
        batchByKey.set(key, nb);
      }
    }
  }

  // One CASE UPDATE for all touched products.
  const prodRows = [...productUpdates.values()].map((p) => ({
    id: p.id, quantity: p.quantity, avg_price: p.avg_price, margin: p.margin, whole_sale_margin: p.whole_sale_margin,
    pack_purchase_price: p.pack_purchase_price, unit_purchase_price: p.unit_purchase_price,
    pack_sale_price: p.pack_sale_price, unit_sale_price: p.unit_sale_price,
    whole_sale_pack_price: p.whole_sale_pack_price, whole_sale_unit_price: p.whole_sale_unit_price,
  }));
  await bulkUpdate(conn, 'products', prodRows,
    ['quantity', 'avg_price', 'margin', 'whole_sale_margin', 'pack_purchase_price', 'unit_purchase_price',
     'pack_sale_price', 'unit_sale_price', 'whole_sale_pack_price', 'whole_sale_unit_price']);

  if (batchUpdates.size) {
    await bulkUpdate(conn, 'batches',
      [...batchUpdates.values()].map((b) => ({
        id: b.id, quantity: b.quantity,
        pack_purchase_price: b.pack_purchase_price, unit_purchase_price: b.unit_purchase_price,
        pack_sale_price: b.pack_sale_price, unit_sale_price: b.unit_sale_price,
        whole_sale_pack_price: b.whole_sale_pack_price, whole_sale_unit_price: b.whole_sale_unit_price,
      })),
      ['quantity', 'pack_purchase_price', 'unit_purchase_price', 'pack_sale_price', 'unit_sale_price',
       'whole_sale_pack_price', 'whole_sale_unit_price']);
  }
  if (newBatches.length) {
    await bulkInsert(conn, 'batches', newBatches,
      ['product_id', 'batch_number', 'expiry_date', 'quantity', 'storage_location_id', 'rack',
       'pack_purchase_price', 'unit_purchase_price', 'pack_sale_price', 'unit_sale_price',
       'whole_sale_pack_price', 'whole_sale_unit_price']);
  }
  return { newBatches };
}

// Recalc margins for products (avg already correct) — one bulk UPDATE.
async function recalcProductAverages(conn, productIds) {
  const ids = [...new Set(productIds.map(Number).filter(Boolean))];
  if (!ids.length) return;
  const [rows] = await conn.query(`SELECT * FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  const updates = rows.map((p) => {
    const copy = { ...p };
    copy.avg_price = r2(toNum(p.avg_price));
    refreshMargins(copy);
    return { id: p.id, avg_price: copy.avg_price, margin: copy.margin, whole_sale_margin: copy.whole_sale_margin };
  });
  await bulkUpdate(conn, 'products', updates, ['avg_price', 'margin', 'whole_sale_margin']);
}

// Sync product-supplier links in bulk (last purchase price + preferred flag).
async function syncProductSupplierLinks(conn, supplierId, items) {
  if (!supplierId || !items.length) return;
  const productIds = [...new Set(items.map((i) => Number(i.product_id)).filter(Boolean))];
  if (!productIds.length) return;
  const [existing] = await conn.query(
    `SELECT * FROM product_suppliers WHERE supplier_id = ? AND product_id IN (${productIds.map(() => '?').join(',')})`,
    [supplierId, ...productIds]);
  const existingByProduct = new Map(existing.map((r) => [Number(r.product_id), r]));
  const [anyRows] = await conn.query(
    `SELECT product_id FROM product_suppliers WHERE product_id IN (${productIds.map(() => '?').join(',')}) GROUP BY product_id`,
    productIds);
  const hasAny = new Set(anyRows.map((r) => Number(r.product_id)));
  const toInsert = [];
  const toUpdate = [];
  for (const item of items) {
    const pid = Number(item.product_id);
    const unitCost = (item.unit_purchase_price !== undefined && item.unit_purchase_price !== '' && item.unit_purchase_price !== null)
      ? Number(item.unit_purchase_price)
      : (item.avg_price !== undefined && item.avg_price !== '' ? Number(item.avg_price) : null);
    const ex = existingByProduct.get(pid);
    if (ex) {
      if (unitCost !== null && unitCost > 0) toUpdate.push({ id: ex.id, last_purchase_price: unitCost });
    } else if (!toInsert.some((r) => r.product_id === pid)) {
      toInsert.push({ product_id: pid, supplier_id: supplierId, last_purchase_price: unitCost, min_order_qty: 1, is_preferred: hasAny.has(pid) ? 0 : 1 });
    }
  }
  if (toUpdate.length) await bulkUpdate(conn, 'product_suppliers', toUpdate, ['last_purchase_price']);
  if (toInsert.length) await bulkInsert(conn, 'product_suppliers', toInsert,
    ['product_id', 'supplier_id', 'last_purchase_price', 'min_order_qty', 'is_preferred']);
}

// Mark pending/ordered user demands for received products as fulfilled (one UPDATE).
async function fulfillUserDemands(conn, productIds) {
  const ids = [...new Set(productIds.map(Number).filter(Boolean))];
  if (!ids.length) return;
  await conn.query(
    `UPDATE user_demands SET status = 'fulfilled' WHERE product_id IN (${ids.map(() => '?').join(',')}) AND status IN ('pending', 'ordered')`,
    ids);
}

// ---------- ledgers ----------
async function createCustomerInvoiceLedger(conn, { customerId, invoiceId, entryDate, dueDate, postedNumber, total, received }) {
  const recvOnInv = Math.min(received, total);
  const excess = Math.max(0, received - total);
  await conn.query(
    `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual, entry_date, due_date, posted_number, invoice_total, total_received, balance_remaining, credited_amount, payment_ref, description, created_by)
     VALUES (?, ?, 'invoice', 0, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
    [customerId, invoiceId, entryDate, dueDate || null, postedNumber, total, recvOnInv, Math.max(total - recvOnInv, 0), `Sale invoice ${postedNumber}`, null]);
  if (excess > 0) {
    await conn.query(
      `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual, entry_date, posted_number, invoice_total, total_received, balance_remaining, credited_amount, payment_ref, description, created_by)
       VALUES (?, NULL, 'payment', 0, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
      [customerId, entryDate, postedNumber, excess, `Inv #${postedNumber}`, `Payment received on invoice ${postedNumber}`, null]);
  }
}

async function createSupplierInvoiceLedger(conn, { supplierId, invoiceId, entryDate, dueDate, postedNumber, invoiceNumber, total, paid }) {
  const paidOnInv = Math.min(paid, total);
  const excess = Math.max(0, paid - total);
  await conn.query(
    `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, is_manual, entry_date, due_date, posted_number, invoice_number, invoice_total, total_paid, debited_amount, credit_remaining, payment_ref, description, created_by)
     VALUES (?, ?, 'invoice', 0, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)`,
    [supplierId, invoiceId, entryDate, dueDate || null, postedNumber, invoiceNumber, total, paidOnInv, Math.max(total - paidOnInv, 0), `Purchase invoice ${postedNumber}`, null]);
  if (excess > 0) {
    await conn.query(
      `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, is_manual, entry_date, posted_number, invoice_number, invoice_total, total_paid, debited_amount, credit_remaining, payment_ref, description, created_by)
       VALUES (?, NULL, 'payment', 0, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?)`,
      [supplierId, entryDate, postedNumber, invoiceNumber, excess, `Inv #${postedNumber}`, `Payment made on invoice ${postedNumber}`, null]);
  }
}

async function deleteCustomerInvoiceLedger(conn, customerId, invoiceId, postedNumber) {
  await conn.query('DELETE FROM customer_ledgers WHERE sale_invoice_id = ?', [invoiceId]);
  await conn.query(
    "DELETE FROM customer_ledgers WHERE customer_id = ? AND payment_ref = ? AND entry_type = 'payment'",
    [customerId, `Inv #${postedNumber}`]);
}
async function deleteSupplierInvoiceLedger(conn, supplierId, invoiceId, postedNumber) {
  await conn.query('DELETE FROM supplier_ledgers WHERE purchase_invoice_id = ?', [invoiceId]);
  await conn.query(
    "DELETE FROM supplier_ledgers WHERE supplier_id = ? AND payment_ref = ? AND entry_type = 'payment' AND payment_id IS NULL",
    [supplierId, `Inv #${postedNumber}`]);
}

// Port of CustomerLedger::getCustomerNetBalance.
async function customerNetBalance(conn, customerId) {
  const [[walk]] = await conn.query(
    `SELECT id FROM customers WHERE id = ? AND (UPPER(name) LIKE '%WALK-IN%' OR UPPER(name) LIKE '%WALK IN%' OR UPPER(name) LIKE '%WALK_IN%' OR UPPER(name) LIKE '%WALKIN%')`,
    [customerId]);
  if (walk) return 0;
  // R13-BUG-01: same double-count as totalReceivables — received on an
  // invoice row is the LIVE total_receive (capped), and a payment row
  // credits only its unapplied part. See accounting.js.
  // The two ledger aggregates are independent — run them together
  // (share/print hot path; on MySQL this is two pool connections).
  const [[ [agg] ], [ [pay] ]] = await Promise.all([
    conn.query(
    `SELECT COALESCE(SUM(COALESCE(cl.invoice_total, 0)), 0) AS total_invoiced,
            COALESCE(SUM(CASE WHEN si.id IS NOT NULL THEN LEAST(COALESCE(cl.invoice_total, 0), GREATEST(COALESCE(si.total_receive, 0), 0)) WHEN COALESCE(cl.total_received, 0) < COALESCE(cl.invoice_total, 0) THEN COALESCE(cl.total_received, 0) ELSE COALESCE(cl.invoice_total, 0) END), 0) AS received_on_inv
     FROM customer_ledgers cl LEFT JOIN sale_invoices si ON si.id = cl.sale_invoice_id
     WHERE cl.customer_id = ? AND cl.entry_type IN ('invoice', 'manual')
       AND (cl.sale_invoice_id IS NULL OR si.status IS NULL OR si.status != 'reversed')`,
    [customerId]),
    conn.query(
    `SELECT COALESCE(SUM(CASE WHEN cl.money_direction = 'paid' THEN -GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) ELSE GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) END), 0) AS s
     FROM customer_ledgers cl LEFT JOIN payments pay ON pay.id = cl.payment_id
     WHERE cl.customer_id = ? AND cl.entry_type = 'payment'
       AND (pay.status IS NULL OR pay.status != 'reversed')`,
    [customerId]),
  ]);
  const net = (Number(agg.total_invoiced) - Number(agg.received_on_inv)) - Number(pay.s);
  return net > 0 ? r2(net) : 0;
}

// Port of SupplierLedger::getSupplierNetBalance (single-supplier form).
async function supplierNetBalance(conn, supplierId) {
  const [rows] = await conn.query(
    `SELECT sl.*, pi.id AS inv_id, pi.total_amount AS inv_total_amount, pi.total_paid AS inv_total_paid, pi.status AS inv_status
     FROM supplier_ledgers sl LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
     WHERE sl.supplier_id = ?`, [supplierId]);
  const linkedInvIds = [...new Set(rows.map((r) => r.purchase_invoice_id).filter(Boolean).map(Number))];
  const [unlinked] = await conn.query(
    `SELECT id, total_amount, total_paid FROM purchase_invoices
     WHERE supplier_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')`,
    [supplierId]);
  const allInvIds = [...new Set([...linkedInvIds, ...unlinked.map((u) => Number(u.id))])];
  let allocatedByInvoice = {};
  if (allInvIds.length) {
    const [allocs] = await conn.query(
      `SELECT pa.invoice_id, COALESCE(SUM(pa.amount), 0) AS s FROM payment_allocations pa
       JOIN payments p ON p.id = pa.payment_id
       WHERE pa.invoice_type = 'purchase_invoice' AND pa.invoice_id IN (${allInvIds.map(() => '?').join(',')}) AND p.status = 'posted'
       GROUP BY pa.invoice_id`, allInvIds);
    allocatedByInvoice = Object.fromEntries(allocs.map((a) => [Number(a.invoice_id), Number(a.s)]));
  }
  let totalInvoiced = 0, paidOnInvoice = 0, paymentsDebited = 0;
  for (const row of rows) {
    if (row.entry_type === 'invoice' && row.purchase_invoice_id) {
      if (row.inv_status === 'reversed') continue;
      const invTotal = Number(row.inv_total_amount ?? row.invoice_total ?? 0);
      const rawPaid = Number(row.inv_total_paid ?? row.total_paid ?? 0);
      const allocated = allocatedByInvoice[Number(row.purchase_invoice_id)] || 0;
      totalInvoiced += invTotal;
      paidOnInvoice += Math.max(0, Math.min(rawPaid - allocated, invTotal));
    } else if (row.entry_type === 'invoice' || row.entry_type === 'manual') {
      const invTotal = Number(row.invoice_total || 0);
      totalInvoiced += invTotal;
      paidOnInvoice += Math.min(Number(row.total_paid || 0), invTotal);
    } else if (row.entry_type === 'payment') {
      paymentsDebited += Number(row.debited_amount || 0);
    }
  }
  const linkedSet = new Set(linkedInvIds);
  for (const u of unlinked) {
    if (linkedSet.has(Number(u.id))) continue;
    const uTotal = Number(u.total_amount || 0);
    const uAlloc = allocatedByInvoice[Number(u.id)] || 0;
    totalInvoiced += uTotal;
    paidOnInvoice += Math.max(0, Math.min(Number(u.total_paid || 0) - uAlloc, uTotal));
  }
  const net = (totalInvoiced - paidOnInvoice) - paymentsDebited;
  return net > 0 ? r2(net) : 0;
}

// ---------- payment allocations (shared by invoices + payments) ----------
async function getAllocatedAmountForInvoice(conn, invoiceType, invoiceId) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(SUM(pa.amount), 0) AS s FROM payment_allocations pa
     JOIN payments p ON p.id = pa.payment_id
     WHERE pa.invoice_type = ? AND pa.invoice_id = ? AND p.status = 'posted'`,
    [invoiceType, invoiceId]);
  return r2(Number(row.s));
}

// Detach all allocations from an invoice being reversed/deleted: restore
// unapplied credit to the underlying payments and reduce the invoice's
// total_receive / total_paid. Returns the total detached amount.
async function detachInvoiceAllocations(conn, invoiceType, invoiceId) {
  const [allocs] = await conn.query(
    'SELECT * FROM payment_allocations WHERE invoice_type = ? AND invoice_id = ? FOR UPDATE',
    [invoiceType, invoiceId]);
  if (!allocs.length) return 0;
  let totalDetached = 0;
  const paymentIds = [...new Set(allocs.map((a) => Number(a.payment_id)))];
  const [payments] = paymentIds.length
    ? await conn.query(`SELECT * FROM payments WHERE id IN (${paymentIds.map(() => '?').join(',')}) FOR UPDATE`, paymentIds)
    : [[]];
  const payById = new Map(payments.map((p) => [Number(p.id), p]));
  for (const alloc of allocs) {
    const amt = r2(Number(alloc.amount));
    const payment = payById.get(Number(alloc.payment_id));
    if (payment && payment.status === 'posted' && amt > 0) {
      const newAllocated = Math.max(0, r2(Number(payment.allocated_amount) - amt));
      const newUnapplied = r2(Math.max(Number(payment.amount) - newAllocated, 0));
      await conn.query('UPDATE payments SET allocated_amount = ?, unapplied_amount = ? WHERE id = ?',
        [newAllocated, newUnapplied, payment.id]);
      payment.allocated_amount = newAllocated;
      payment.unapplied_amount = newUnapplied;
      totalDetached = r2(totalDetached + amt);
    }
    await conn.query('DELETE FROM payment_allocations WHERE id = ?', [alloc.id]);
  }
  if (totalDetached > 0) {
    if (invoiceType === 'sale_invoice') {
      await conn.query('UPDATE sale_invoices SET total_receive = GREATEST(0, ROUND(total_receive - ?, 2)) WHERE id = ?', [totalDetached, invoiceId]);
    } else if (invoiceType === 'purchase_invoice') {
      await conn.query('UPDATE purchase_invoices SET total_paid = GREATEST(0, ROUND(total_paid - ?, 2)) WHERE id = ?', [totalDetached, invoiceId]);
    }
  }
  return totalDetached;
}

// SQ5-BUG-02 (fix run 5): reversing a settled invoice left its settle
// payment POSTED — the allocation was detached and the money became
// spendable unapplied credit, so one payment could fund two invoices in
// sequence and the operator reversing the sale had no idea the payment
// survived. The reversal (and delete) handlers must BLOCK while a posted
// payment that was made to settle THIS invoice is still allocated to it —
// the operator reverses the payment first, explicitly, instead of the
// reversal silently keeping it as credit (R17-BUG-01 precedent: block,
// don't silently unwind third-party money; also the PUT guard's
// "Detach or reverse payments first").
//
// Only "settle-origin" allocations block: a payment created at/after the
// invoice itself was necessarily made against this invoice (a settle, or a
// direct payment with allocations, can only be created once the invoice
// exists). Older credit consumed via apply-credits / allocate-payment is
// EXCLUDED on purpose: that money predates the invoice and correctly
// returns to unapplied on detach — blocking it would make reversing a sale
// paid with stored credit require reversing a historical payment.
// KNOWN LIMITATION: `created_at` is second-granularity CURRENT_TIMESTAMP
// on both drivers, so a payment created and consumed within the SAME second
// as the invoice cannot be told apart from a settle payment and the
// reversal 422s naming the payment. A human operator never hits this
// (seconds pass between steps); a scripted flow that does must reverse the
// payment first — the money stays exact either way. The `>=` (not `>`)
// comparison is deliberate: a settle issued in the same second as the
// invoice create must still block, or the orphan would survive in fast
// flows. `created_at` is second-granularity CURRENT_TIMESTAMP on both
// drivers, so the comparison is a plain string comparison.
async function findPostedSettleAllocations(conn, invoiceType, invoiceId) {
  const invTable = invoiceType === 'sale_invoice' ? 'sale_invoices' : 'purchase_invoices';
  const [rows] = await conn.query(
    `SELECT p.id AS payment_id, p.payment_number, pa.amount FROM payment_allocations pa
     JOIN payments p ON p.id = pa.payment_id
     JOIN ${invTable} inv ON inv.id = pa.invoice_id
     WHERE pa.invoice_type = ? AND pa.invoice_id = ? AND p.status = 'posted'
       AND p.created_at >= inv.created_at`,
    [invoiceType, invoiceId]);
  return rows;
}

async function getOpenInvoicesForCustomer(conn, customerId) {
  const [rows] = await conn.query(
    `SELECT id, posted_number, date, due_date, total, total_receive FROM sale_invoices
     WHERE customer_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')
       AND (COALESCE(total, 0) - COALESCE(total_receive, 0)) > 0.01
     ORDER BY date ASC, id ASC`, [customerId]);
  return rows.map((inv) => {
    const total = Number(inv.total || 0);
    const received = Number(inv.total_receive || 0);
    const remaining = r2(Math.max(total - received, 0));
    return {
      id: inv.id,
      posted_number: inv.posted_number || `#${inv.id}`,
      date: inv.date,
      due_date: inv.due_date ? String(inv.due_date).slice(0, 10) : inv.date,
      total, received, due: remaining,
    };
  }).filter((r) => r.due > 0.01);
}

async function getOpenInvoicesForSupplier(conn, supplierId) {
  const [rows] = await conn.query(
    `SELECT id, posted_number, invoice_number, posted_date, due_date, total_amount, total_paid FROM purchase_invoices
     WHERE supplier_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')
       AND (COALESCE(total_amount, 0) - COALESCE(total_paid, 0)) > 0.01
     ORDER BY posted_date ASC, id ASC`, [supplierId]);
  return rows.map((inv) => {
    const total = Number(inv.total_amount || 0);
    const paid = Number(inv.total_paid || 0);
    const remaining = r2(Math.max(total - paid, 0));
    return {
      id: inv.id,
      posted_number: inv.posted_number || (inv.invoice_number || `#${inv.id}`),
      date: inv.posted_date,
      due_date: inv.due_date ? String(inv.due_date).slice(0, 10) : inv.posted_date,
      total, paid, due: remaining,
    };
  }).filter((r) => r.due > 0.01);
}

async function getAvailableCreditsForParty(conn, partyType, partyId) {
  const [credits] = await conn.query(
    `SELECT * FROM payments WHERE party_type = ? AND party_id = ? AND status = 'posted' AND unapplied_amount > 0
     ORDER BY payment_date ASC, id ASC`, [partyType, partyId]);
  return {
    party_type: partyType,
    party_id: partyId,
    total_unapplied: r2(credits.reduce((s, c) => s + Number(c.unapplied_amount || 0), 0)),
    credits,
  };
}

module.exports = {
  r4, toNum, todayStr, isExpired,
  bulkUpdate, bulkInsert, refreshMargins,
  matchingBatches, matchBatch, unitsOf,
  validateSaleAvailability, applySaleDeltas, applyPurchaseChanges,
  recalcProductAverages, syncProductSupplierLinks, fulfillUserDemands,
  createCustomerInvoiceLedger, createSupplierInvoiceLedger,
  deleteCustomerInvoiceLedger, deleteSupplierInvoiceLedger,
  customerNetBalance, supplierNetBalance,
  getAllocatedAmountForInvoice, detachInvoiceAllocations,
  findPostedSettleAllocations,
  getOpenInvoicesForCustomer, getOpenInvoicesForSupplier, getAvailableCreditsForParty,
};

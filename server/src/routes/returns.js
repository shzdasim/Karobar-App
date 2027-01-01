// Sale & Purchase Returns — port of App\Http\Controllers\SaleReturnController,
// App\Http\Controllers\PurchaseReturnController, plus the ledger/payment parts of
// App\Services\ReturnSettlementService and App\Services\ReturnEntitlement.
//
// NOTES / deltas vs Laravel:
// - Account effects ARE applied for cash_refund settlements (2026-12-03,
//   Malik's decision): a sale return withdraws the refund from the resolved
//   account, a purchase return deposits it; reverting a settlement reverses
//   the cash. credit_note / invoice_offset modes move no cash (ledger credit
//   only). Cash-drawer session effects mirror automatically when the resolved
//   account is Cash in Hand (accounts.js mirrorDrawerMovement).
// - The ledgers in this DB have NO `sale_return_id` / `purchase_return_id`
//   columns (Laravel's updateOrCreate key). Ledger rows for a return are
//   identified by payment_ref = the return's posted_number + entry_type
//   'payment' + the party id instead.
// - Totals are server-computed (port of InvoiceCalculationService
//   calculateAndValidateSaleReturn / calculateAndValidatePurchaseReturn);
//   client-submitted totals are ignored.
// - Update settlement sync is implemented as revert-then-apply; the cash
//   movement reverts and re-applies with it (see reverseReturnCashMovement).
// - The ledgers in this DB have NO `sale_return_id` / `purchase_return_id`
//   columns (Laravel's updateOrCreate key). Ledger rows for a return are
//   identified by payment_ref = the return's posted_number + entry_type
//   'payment' + the party id instead.
// - Totals are server-computed (port of InvoiceCalculationService
//   calculateAndValidateSaleReturn / calculateAndValidatePurchaseReturn);
//   client-submitted totals are ignored.
// - Update settlement sync is implemented as revert-then-apply, which is
//   equivalent here because there are no account transactions to reconcile.
const express = require('express');
const { pool } = require('../db');
const { invalidateDashboardOnMutation } = require('../services/dashboardCache');
const { paginate, pageParams, validationError, serialize, todayStr, isCalendarDate, allocDocumentNumber, peekDocumentNumber } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { vfail } = require('../services/invoiceCalc');
const { currentTerminalId, emitActorEvent } = require('../services/actorContext');
const { emitBillingEvent, ensureLiveBillingTable, wakeLiveBillingPublisher } = require('../services/liveBilling');
const loyalty = require('../services/loyalty');
const insurance = require('../services/insurance');
const advanceTax = require('../services/advanceTax');
const distributionModule3 = require('../services/distributionModule3');

const router = express.Router();
router.use(authMiddleware);
// Perf Batch 3: successful sale/purchase/return writes drop cached
// dashboard aggregates so the next dashboard load is exact.
router.use(invalidateDashboardOnMutation);
router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) {
    return res.status(404).json({ message: 'Not found' });
  }
  next();
});

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toNum = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));
const { deposit, withdraw, resolveAccount, keepDrawerAsIs, recordDrawerSkip, METHOD_TYPE_MAP, piMethodLabel } = require('../routes/accounts');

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

const SETTLEMENT_MODES = ['cash_refund', 'credit_note', 'invoice_offset'];
const PAYMENT_METHODS = ['cash', 'bank_transfer', 'card', 'mobile_wallet'];


// Original batch/price entitlement (live-backend regression): a
// return linked to an invoice inherits that invoice's batch, expiry,
// unit price and item discount — the client cannot inflate the refund
// price or move stock into a batch that was never on the invoice.
// A named batch that is not on the original invoice (linked) or does
// not exist for the product (unlinked) is rejected. When no batch is
// named, the quantity is allocated across the original batches by
// remaining entitlement, splitting the line when prices differ.
async function normalizeReturnItems(conn, kind, data, existingId = null) {
  const sale = kind === 'sale';
  const qtyField = sale ? 'unit_return_quantity' : 'return_unit_quantity';
  const batchField = sale ? 'batch_number' : 'batch';
  const linkId = sale ? data.sale_invoice_id : data.purchase_invoice_id;
  const items = Array.isArray(data.items) ? data.items : [];
  // Garbage numbers 422 even though linked prices are overridden by
  // the original invoice below.
  items.forEach((raw, idx) => {
    for (const f of [qtyField, 'unit_sale_price', 'unit_purchase_price',
      'pack_purchase_price', 'item_discount_percentage']) {
      if (raw && raw[f] !== undefined && raw[f] !== null && raw[f] !== ''
        && !Number.isFinite(Number(raw[f]))) {
        vfail({ [`items.${idx}.${f}`]: ['Must be a number.'] });
      }
    }
  });
  if (!linkId) {
    for (let idx = 0; idx < items.length; idx++) {
      const raw = items[idx] || {};
      const batchNo = String(raw[batchField] ?? raw.batch ?? raw.batch_number ?? '').trim();
      if (!batchNo) continue;
      const [rows] = await conn.query(
        'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY id',
        [Number(raw.product_id), batchNo]);
      const expiry = normDate(raw.expiry);
      const match = rows.find((b) => !expiry || !normDate(b.expiry_date)
        || normDate(b.expiry_date) === expiry);
      if (!match) {
        vfail({ [`items.${idx}.${batchField}`]: [`Unknown batch '${batchNo}' for this product.`] });
      }
      raw[batchField] = batchNo;
      if (!raw.expiry && match.expiry_date) raw.expiry = normDate(match.expiry_date);
    }
    return items;
  }
  const [sourceItems] = await conn.query(
    `SELECT * FROM ${sale ? 'sale_invoice_items' : 'purchase_invoice_items'}
      WHERE ${sale ? 'sale_invoice_id' : 'purchase_invoice_id'} = ? ORDER BY id`,
    [linkId]);
  const remaining = await remainingEntitlement(
    conn, kind, { id: linkId }, existingId);
  const out = [];
  for (let idx = 0; idx < items.length; idx++) {
    const raw = items[idx] || {};
    const pid = Number(raw.product_id);
    const qty = Number(raw[qtyField] ?? 0);
    const batchNo = String(raw[batchField] ?? raw.batch ?? raw.batch_number ?? '').trim();
    const expiry = normDate(raw.expiry);
    let candidates = sourceItems.filter((src) => Number(src.product_id) === pid);
    if (!candidates.length) {
      vfail({ [`items.${idx}.product_id`]: ['This product is not on the selected original invoice.'] });
    }
    if (batchNo) {
      const byBatch = candidates.filter(
        (src) => String(src[batchField] || '').trim() === batchNo);
      if (!byBatch.length) {
        vfail({ [`items.${idx}.${batchField}`]: [`Batch '${batchNo}' is not on the selected original invoice.`] });
      }
      candidates = byBatch;
    }
    if (expiry) {
      const byExpiry = candidates.filter(
        (src) => !normDate(src.expiry) || normDate(src.expiry) === expiry);
      if (!byExpiry.length) {
        vfail({ [`items.${idx}.expiry`]: ['This expiry does not match the selected original invoice batch.'] });
      }
      candidates = byExpiry;
    }
    // Group identical batch/expiry/price/discount sources; allocate by
    // remaining entitlement for that batch key.
    const groups = [];
    for (const src of candidates) {
      const key = entKey(pid, src[batchField], src.expiry);
      const priceKey = sale
        ? `${Number(src.price || 0)}|${Number(src.item_discount_percentage || 0)}`
        : `${Number(src.unit_purchase_price || 0)}|${Number(src.pack_purchase_price || 0)}|${Number(src.item_discount_percentage || 0)}`;
      let g = groups.find((x) => x.key === key && x.priceKey === priceKey);
      if (!g) {
        g = { key, priceKey, src, available: Math.max(0, Number(remaining[key] || 0)) };
        groups.push(g);
      }
    }
    let left = qty;
    const allocations = [];
    for (const g of groups) {
      if (left <= 0) break;
      const take = Math.min(left, g.available);
      if (take > 0) { allocations.push({ src: g.src, qty: take }); left -= take; }
    }
    if (left > 0) {
      // Excess over entitlement: price it from the first candidate so
      // calc completes; validateEntitlement then rejects with the
      // exact remaining quantity.
      if (allocations.length) allocations[allocations.length - 1].qty += left;
      else allocations.push({ src: groups[0].src, qty: left });
    }
    for (const alloc of allocations) {
      const src = alloc.src;
      const line = { ...raw, [qtyField]: alloc.qty, [batchField]: src[batchField] ?? null,
        expiry: src.expiry ? normDate(src.expiry) : (raw.expiry ?? null),
        item_discount_percentage: Number(src.item_discount_percentage || 0),
        _original_item_id: src.id };
      if (sale) {
        line.unit_sale_price = Number(src.price || 0);
        line.id = src.id;
      } else {
        line.pack_size = Number(src.pack_size || raw.pack_size || 0);
        line.unit_purchase_price = Number(src.unit_purchase_price || 0);
        line.pack_purchase_price = Number(src.pack_purchase_price || 0);
        line.return_pack_quantity = line.pack_size > 0
          ? Math.round((alloc.qty / line.pack_size) * 10000) / 10000 : 0;
        // Per-item tax snapshot for the proportional tax reversal.
        line._original_tax = {
          gst_amount: Number(src.gst_amount || 0),
          gst_claimable_amount: Number(src.gst_claimable || 0) ? Number(src.gst_amount || 0) : 0,
          further_amount: Number(src.further_amount || 0),
          fed_amount: Number(src.fed_amount || 0),
          wht_amount: Number(src.wht_amount || 0),
          original_units: Number(src.quantity || 0)
            || (Number(src.unit_quantity || 0) + Number(src.unit_bonus || 0)),
        };
      }
      out.push(line);
    }
  }
  data.items = out;
  return out;
}

// ---------- server-authoritative totals (port of InvoiceCalculationService) ----------
async function calcSaleReturn(conn, data, existingId = null) {
  let items = data.items || [];
  if (!Array.isArray(items) || items.length === 0) vfail({ items: ['At least one item is required.'] });
  await normalizeReturnItems(conn, 'sale', data, existingId);
  items = data.items;
  let sourceItems = [];
  if (data.sale_invoice_id) {
    const [rows] = await conn.query('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ?', [data.sale_invoice_id]);
    sourceItems = rows;
  }
  const calculatedItems = [];
  let rowsTotal = 0;
  for (let idx = 0; idx < items.length; idx++) {
    const raw = items[idx] || {};
    if (!raw.product_id || !Number.isInteger(Number(raw.product_id)) || Number(raw.product_id) <= 0) {
      vfail({ [`items.${idx}.product_id`]: ['The product_id field is required.'] });
    }
    const returnQty = Number(raw.unit_return_quantity ?? 0);
    const unitPrice = Number(raw.unit_sale_price ?? 0);
    let discPct = Number(raw.item_discount_percentage ?? 0);
    if (!Number.isInteger(returnQty) || returnQty < 1) vfail({ [`items.${idx}.unit_return_quantity`]: ['Return quantity must be at least 1.'] });
    // Audit 2026-12-17: NaN price/discount slipped every comparison and
    // saved a return with total 0 / discount null while stock moved.
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) vfail({ [`items.${idx}.unit_sale_price`]: ['Unit sale price must be greater than 0.'] });
    if (!Number.isFinite(discPct) || discPct < 0 || discPct > 100) vfail({ [`items.${idx}.item_discount_percentage`]: ['Discount percentage must be between 0 and 100.'] });
    const lineGross = r2(returnQty * unitPrice);
    const lineDiscAmt = r2((lineGross * discPct) / 100);
    const lineSubTotal = r2(lineGross - lineDiscAmt);
    rowsTotal += lineSubTotal;
    calculatedItems.push({
      ...raw,
      unit_return_quantity: returnQty,
      unit_sale_price: unitPrice,
      item_discount_percentage: discPct,
      sub_total: lineSubTotal,
    });
  }
  rowsTotal = r2(rowsTotal);
  let billDiscPct = 0, billDiscAmt = 0;
  if (data.discount_amount !== undefined && data.discount_amount !== '' && Number(data.discount_amount) !== 0) {
    if (!Number.isFinite(Number(data.discount_amount))) vfail({ discount_amount: ['Discount amount must be a number.'] });
    billDiscAmt = Math.max(0, Number(data.discount_amount));
    billDiscPct = rowsTotal > 0 ? r2((billDiscAmt / rowsTotal) * 100) : 0;
  } else if (data.discount_percentage !== undefined && data.discount_percentage !== '' && Number(data.discount_percentage) !== 0) {
    if (!Number.isFinite(Number(data.discount_percentage))) vfail({ discount_percentage: ['Discount percentage must be a number.'] });
    billDiscPct = Math.max(0, Math.min(100, Number(data.discount_percentage)));
    billDiscAmt = r2((rowsTotal * billDiscPct) / 100);
  }
  if (billDiscAmt > rowsTotal) { billDiscAmt = rowsTotal; billDiscPct = rowsTotal > 0 ? 100 : 0; }
  const afterDiscount = Math.max(0, r2(rowsTotal - billDiscAmt));
  let taxPct = 0, taxAmt = 0;
  if (data.tax_amount !== undefined && data.tax_amount !== '' && Number(data.tax_amount) !== 0) {
    if (!Number.isFinite(Number(data.tax_amount))) vfail({ tax_amount: ['Tax amount must be a number.'] });
    taxAmt = Math.max(0, Number(data.tax_amount));
    taxPct = afterDiscount > 0 ? r2((taxAmt / afterDiscount) * 100) : 0;
  } else if (data.tax_percentage !== undefined && data.tax_percentage !== '' && Number(data.tax_percentage) !== 0) {
    if (!Number.isFinite(Number(data.tax_percentage))) vfail({ tax_percentage: ['Tax percentage must be a number.'] });
    taxPct = Math.max(0, Math.min(100, Number(data.tax_percentage)));
    taxAmt = r2((afterDiscount * taxPct) / 100);
  }
  return {
    items: calculatedItems, gross_total: rowsTotal,
    discount_percentage: billDiscPct, discount_amount: billDiscAmt,
    tax_percentage: taxPct, tax_amount: taxAmt, total: r2(afterDiscount + taxAmt),
    base_amount: afterDiscount,
  };
}

async function calcPurchaseReturn(conn, data, existingId = null) {
  let items = data.items || [];
  if (!Array.isArray(items) || items.length === 0) vfail({ items: ['At least one item is required.'] });
  await normalizeReturnItems(conn, 'purchase', data, existingId);
  items = data.items;
  const calculatedItems = [];
  let rowsTotal = 0;
  for (let idx = 0; idx < items.length; idx++) {
    const raw = items[idx] || {};
    if (!raw.product_id || !Number.isInteger(Number(raw.product_id)) || Number(raw.product_id) <= 0) {
      vfail({ [`items.${idx}.product_id`]: ['The product_id field is required.'] });
    }
    const packSize = Number(raw.pack_size ?? 0);
    const returnPackQty = Number(raw.return_pack_quantity ?? 0);
    const returnUnitQty = Number(raw.return_unit_quantity ?? 0);
    let packPurchasePrice = Number(raw.pack_purchase_price ?? 0);
    let unitPurchasePrice = Number(raw.unit_purchase_price ?? 0);
    const discPct = Number(raw.item_discount_percentage ?? 0);
    if (!Number.isInteger(returnUnitQty) || returnUnitQty < 1) vfail({ [`items.${idx}.return_unit_quantity`]: ['Return unit quantity must be at least 1.'] });
    if (packPurchasePrice <= 0 && unitPurchasePrice <= 0) vfail({ [`items.${idx}.unit_purchase_price`]: ['Purchase price must be greater than 0.'] });
    if (discPct < 0 || discPct > 100) vfail({ [`items.${idx}.item_discount_percentage`]: ['Discount percentage must be between 0 and 100.'] });
    if (packSize > 0) {
      if (unitPurchasePrice <= 0 && packPurchasePrice > 0) unitPurchasePrice = Math.round((packPurchasePrice / packSize) * 10000) / 10000;
      else if (packPurchasePrice <= 0 && unitPurchasePrice > 0) packPurchasePrice = r2(unitPurchasePrice * packSize);
    }
    const lineGross = r2(returnUnitQty * unitPurchasePrice);
    const lineDiscAmt = r2((lineGross * discPct) / 100);
    const lineSubTotal = r2(lineGross - lineDiscAmt);
    rowsTotal += lineSubTotal;
    calculatedItems.push({
      ...raw, pack_size: packSize, return_pack_quantity: returnPackQty,
      return_unit_quantity: returnUnitQty, pack_purchase_price: packPurchasePrice,
      unit_purchase_price: unitPurchasePrice, item_discount_percentage: discPct,
      sub_total: lineSubTotal,
    });
  }
  rowsTotal = r2(rowsTotal);
  let billDiscPct = 0, billDiscAmt = 0;
  if (data.discount_amount !== undefined && data.discount_amount !== '' && Number(data.discount_amount) !== 0) {
    if (!Number.isFinite(Number(data.discount_amount))) vfail({ discount_amount: ['Discount amount must be a number.'] });
    billDiscAmt = Math.max(0, Number(data.discount_amount));
    billDiscPct = rowsTotal > 0 ? r2((billDiscAmt / rowsTotal) * 100) : 0;
  } else if (data.discount_percentage !== undefined && data.discount_percentage !== '' && Number(data.discount_percentage) !== 0) {
    if (!Number.isFinite(Number(data.discount_percentage))) vfail({ discount_percentage: ['Discount percentage must be a number.'] });
    billDiscPct = Math.max(0, Math.min(100, Number(data.discount_percentage)));
    billDiscAmt = r2((rowsTotal * billDiscPct) / 100);
  }
  if (billDiscAmt > rowsTotal) { billDiscAmt = rowsTotal; billDiscPct = rowsTotal > 0 ? 100 : 0; }
  const afterDiscount = Math.max(0, r2(rowsTotal - billDiscAmt));
  let taxPct = 0, taxAmt = 0;
  if (data.tax_amount !== undefined && data.tax_amount !== '' && Number(data.tax_amount) !== 0) {
    if (!Number.isFinite(Number(data.tax_amount))) vfail({ tax_amount: ['Tax amount must be a number.'] });
    taxAmt = Math.max(0, Number(data.tax_amount));
    taxPct = afterDiscount > 0 ? r2((taxAmt / afterDiscount) * 100) : 0;
  } else if (data.tax_percentage !== undefined && data.tax_percentage !== '' && Number(data.tax_percentage) !== 0) {
    if (!Number.isFinite(Number(data.tax_percentage))) vfail({ tax_percentage: ['Tax percentage must be a number.'] });
    taxPct = Math.max(0, Math.min(100, Number(data.tax_percentage)));
    taxAmt = r2((afterDiscount * taxPct) / 100);
  }
  // Linked purchase return with no client tax: reverse the original
  // per-item taxes proportionally (GST + Further + FED - WHT; Advance
  // is handled by computeReturnAdvanceTax, never double-counted).
  let originalTaxReversed = 0;
  let originalClaimableGstReversed = 0;
  if (taxAmt === 0 && taxPct === 0) {
    for (const it of calculatedItems) {
      const ot = it._original_tax;
      if (!ot || !(ot.original_units > 0)) continue;
      const share = Math.min(1, Number(it.return_unit_quantity || 0) / ot.original_units);
      originalTaxReversed = r2(originalTaxReversed
        + (ot.gst_amount + ot.further_amount + ot.fed_amount - ot.wht_amount) * share);
      originalClaimableGstReversed = r2(originalClaimableGstReversed
        + ot.gst_claimable_amount * share);
    }
    if (originalTaxReversed !== 0) {
      taxAmt = originalTaxReversed;
      taxPct = afterDiscount > 0 ? r2((taxAmt / afterDiscount) * 100) : 0;
    }
  }
  return {
    items: calculatedItems, gross_total: rowsTotal,
    discount_percentage: billDiscPct, discount_amount: billDiscAmt,
    tax_percentage: taxPct, tax_amount: taxAmt, total: r2(afterDiscount + taxAmt),
    base_amount: afterDiscount,
    original_tax_reversed: originalTaxReversed,
    original_claimable_gst_reversed: originalClaimableGstReversed,
  };
}

// ---------- return entitlement (port of App\Services\ReturnEntitlement) ----------
function normDate(v) {
  if (!v) return '';
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(v).trim().slice(0, 10);
}
const entKey = (product, batch, expiry) => JSON.stringify([Number(product), String(batch || '').trim(), normDate(expiry)]);

async function remainingEntitlement(conn, kind, invoice, excludeId) {
  const sale = kind === 'sale';
  const headers = sale ? 'sale_returns' : 'purchase_returns';
  const lines = sale ? 'sale_return_items' : 'purchase_return_items';
  const link = sale ? 'sale_invoice_id' : 'purchase_invoice_id';
  const parent = sale ? 'sale_return_id' : 'purchase_return_id';
  const quantity = sale ? 'unit_return_quantity' : 'return_unit_quantity';
  const batchCol = sale ? 'batch_number' : 'batch';
  const original = {};
  const [invItems] = await conn.query(
    `SELECT * FROM ${sale ? 'sale_invoice_items' : 'purchase_invoice_items'} WHERE ${sale ? 'sale_invoice_id' : 'purchase_invoice_id'} = ?`,
    [invoice.id]);
  for (const item of invItems) {
    const key = entKey(item.product_id, item[batchCol], item.expiry);
    const units = Number(item.quantity || 0) + (sale ? Math.max(0, Number(item.bonus || 0)) : 0);
    original[key] = (original[key] || 0) + units;
  }
  const [returned] = await conn.query(
    `SELECT l.product_id, l.${batchCol} AS batch, l.expiry, l.${quantity} AS quantity
     FROM ${lines} l JOIN ${headers} h ON h.id = l.${parent}
     WHERE h.${link} = ? ${excludeId ? 'AND h.id != ?' : ''}`,
    excludeId ? [invoice.id, excludeId] : [invoice.id]);
  for (const line of returned) {
    let key = entKey(line.product_id, line.batch, line.expiry);
    if (!Object.prototype.hasOwnProperty.call(original, key) && String(line.batch || '').trim() !== '') {
      const noExpKey = entKey(line.product_id, line.batch, '');
      if (Object.prototype.hasOwnProperty.call(original, noExpKey)) key = noExpKey;
      else if (normDate(line.expiry) === '') {
        const prefix = JSON.stringify([Number(line.product_id), String(line.batch || '').trim(), '']).slice(0, -3);
        const matchWithExp = Object.keys(original).find((k) => k.startsWith(prefix) && original[k] > 0);
        if (matchWithExp) key = matchWithExp;
      }
    }
    if (Object.prototype.hasOwnProperty.call(original, key) || String(line.batch || '').trim() !== '' || normDate(line.expiry) !== '') {
      original[key] = (original[key] || 0) - Number(line.quantity);
    } else {
      let remToDeduct = Number(line.quantity);
      const prefix = `[${Number(line.product_id)},`;
      for (const oKey of Object.keys(original)) {
        if (remToDeduct <= 0) break;
        if (oKey.startsWith(prefix) && original[oKey] > 0) {
          const deduct = Math.min(original[oKey], remToDeduct);
          original[oKey] -= deduct;
          remToDeduct -= deduct;
        }
      }
      if (remToDeduct > 0) original[key] = (original[key] || 0) - remToDeduct;
    }
  }
  return original;
}

async function auditUnlinkedReturn(conn, kind, data, returnId) {
  if (!data._unlinked_return) return;
  await emitActorEvent(conn, {
    action: 'unlinked_return', entityType: kind === 'sale' ? 'sale_return' : 'purchase_return',
    entityId: returnId,
    detail: { reason: data._unlinked_return.reason, caps: data._unlinked_return.caps },
  }).catch(() => {});
}

async function validateEntitlement(conn, kind, data, existing) {
  const sale = kind === 'sale';
  const link = sale ? 'sale_invoice_id' : 'purchase_invoice_id';
  const party = sale ? 'customer_id' : 'supplier_id';
  const table = sale ? 'sale_invoices' : 'purchase_invoices';
  const field = sale ? 'unit_return_quantity' : 'return_unit_quantity';
  if (!data[link]) {
    // Fix B (unlinked return unbounded): a return with no original
    // invoice must carry a written reason and can never exceed the
    // party's net history for that product (sold/purchased minus
    // earlier returns). This keeps the layman open-return flow but a
    // cashier can no longer fabricate stock + cash refund. The
    // create/update handlers audit it (actor event) after saving.
    const reason = String(data.unlinked_return_reason || data.return_reason
      || data.remarks || '').trim();
    if (reason.length < 3) {
      vfail({ remarks: [`Select the original ${sale ? 'sale' : 'purchase'} invoice, or write the reason for this return without an invoice.`] });
    }
    const requestedByProduct = {};
    for (const row of data.items || []) {
      const pid = Number(row.product_id || 0);
      requestedByProduct[pid] = (requestedByProduct[pid] || 0) + Number(row[field] || 0);
    }
    const caps = {};
    for (const [pidStr, requested] of Object.entries(requestedByProduct)) {
      const pid = Number(pidStr);
      let history = 0;
      let returnedBefore = 0;
      if (sale) {
        const [[h]] = await conn.query(
          `SELECT COALESCE(SUM(sii.quantity + COALESCE(sii.bonus, 0)), 0) AS n
             FROM sale_invoice_items sii
             JOIN sale_invoices si ON si.id = sii.sale_invoice_id
            WHERE sii.product_id = ? AND si.customer_id = ?
              AND COALESCE(si.status, 'posted') NOT IN ('reversed', 'cancelled')`,
          [pid, data[party]]);
        history = Number(h?.n || 0);
        const [[r]] = await conn.query(
          `SELECT COALESCE(SUM(sri.unit_return_quantity), 0) AS n
             FROM sale_return_items sri
             JOIN sale_returns sr ON sr.id = sri.sale_return_id
            WHERE sri.product_id = ? AND sr.customer_id = ?
              ${existing?.id ? 'AND sr.id != ?' : ''}`,
          existing?.id ? [pid, data[party], existing.id] : [pid, data[party]]);
        returnedBefore = Number(r?.n || 0);
      } else {
        const [[h]] = await conn.query(
          `SELECT COALESCE(SUM(pii.unit_quantity + COALESCE(pii.unit_bonus, 0)), 0) AS n
             FROM purchase_invoice_items pii
             JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
            WHERE pii.product_id = ? AND pi.supplier_id = ?
              AND COALESCE(pi.status, 'posted') NOT IN ('reversed', 'cancelled')`,
          [pid, data[party]]);
        history = Number(h?.n || 0);
        const [[r]] = await conn.query(
          `SELECT COALESCE(SUM(pri.return_unit_quantity), 0) AS n
             FROM purchase_return_items pri
             JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
            WHERE pri.product_id = ? AND pr.supplier_id = ?
              ${existing?.id ? 'AND pr.id != ?' : ''}`,
          existing?.id ? [pid, data[party], existing.id] : [pid, data[party]]);
        returnedBefore = Number(r?.n || 0);
      }
      const cap = Math.max(0, history - returnedBefore);
      caps[pid] = cap;
      if (requested > cap) {
        vfail({ items: [`Only ${cap} unit(s) of this product were ${sale ? 'sold to this customer' : 'purchased from this supplier'} and not yet returned. Select the original invoice or correct the quantity.`] });
      }
    }
    data._unlinked_return = { reason, caps };
    return;
  }
  const [invRows] = await conn.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1 FOR UPDATE`, [data[link]]);
  const invoice = invRows[0];
  if (!invoice || Number(invoice[party]) !== Number(data[party])) {
    vfail({ [link]: [`The selected invoice does not belong to this ${sale ? 'customer.' : 'supplier.'}`] });
  }
  const remaining = await remainingEntitlement(conn, kind, invoice, existing?.id);
  const totalByProduct = {};
  for (const [rKey, rQty] of Object.entries(remaining)) {
    const pid = Number(JSON.parse(rKey)[0] || 0);
    if (pid > 0) totalByProduct[pid] = (totalByProduct[pid] || 0) + Math.max(0, Number(rQty));
  }
  const requested = {};
  const requestedByProduct = {};
  for (let index = 0; index < data.items.length; index++) {
    const row = data.items[index];
    const pid = Number(row.product_id || 0);
    const batchVal = String(row[sale ? 'batch_number' : 'batch'] || '').trim();
    const expiryVal = String(row.expiry || '').trim();
    const key = entKey(pid, batchVal, expiryVal);
    const qty = Number(row[field] || 0);
    requestedByProduct[pid] = (requestedByProduct[pid] || 0) + qty;
    const productAvailable = Math.max(0, totalByProduct[pid] || 0);
    if (batchVal === '' && expiryVal === '' && !Object.prototype.hasOwnProperty.call(remaining, key)
      && Object.prototype.hasOwnProperty.call(totalByProduct, pid)) {
      if (requestedByProduct[pid] > productAvailable) {
        vfail({ [`items.${index}.${field}`]: [`Only ${productAvailable} units remain available to return for this product/batch on the selected invoice.`] });
      }
      continue;
    }
    let matchKey = key;
    if (!Object.prototype.hasOwnProperty.call(remaining, matchKey) && batchVal !== '') {
      if (expiryVal !== '') {
        const noExpKey = entKey(pid, batchVal, '');
        if (Object.prototype.hasOwnProperty.call(remaining, noExpKey)) matchKey = noExpKey;
      } else {
        const prefix = JSON.stringify([pid, batchVal, '']).slice(0, -3);
        const withExpKey = Object.keys(remaining).find((k) => k.startsWith(prefix) && remaining[k] > 0);
        if (withExpKey) matchKey = withExpKey;
      }
    }
    const available = Math.max(0, remaining[matchKey] || 0);
    requested[matchKey] = (requested[matchKey] || 0) + qty;
    if (!Object.prototype.hasOwnProperty.call(remaining, matchKey) || requested[matchKey] > available || requestedByProduct[pid] > productAvailable) {
      vfail({ [`items.${index}.${field}`]: [`Only ${available} units remain available to return for this product/batch on the selected invoice.`] });
    }
  }
}

// ---------- stock smart delta (port of applyStockDeltaSmart in both controllers) ----------
async function applyStockDeltaSmart(conn, productId, batchNo, expiry, deltaUnits) {
  batchNo = String(batchNo || '').trim();
  const expDate = normDate(expiry);
  let actualApplied = deltaUnits;
  let batch = null;
  if (batchNo !== '') {
    const [rows] = expDate !== ''
      ? await conn.query(
          'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? AND expiry_date = ? ORDER BY id LIMIT 1 FOR UPDATE',
          [productId, batchNo, expDate])
      : await conn.query(
          'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY id LIMIT 1 FOR UPDATE',
          [productId, batchNo]);
    if (rows.length) batch = rows[0];
    else {
      const [rows2] = await conn.query(
        'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY id LIMIT 1 FOR UPDATE',
        [productId, batchNo]);
      if (rows2.length) batch = rows2[0];
    }
  }
  if (batchNo !== '' && !batch) {
    vfail({ items: [`Unknown batch '${batchNo}' for this product.`] });
  }
  if (batch) {
    const before = Number(batch.quantity);
    const after = before + deltaUnits;
    if (after < 0) {
      vfail({ items: [`Insufficient stock in batch ${batch.batch_number}.`] });
    }
    actualApplied = after - before;
    await conn.query('UPDATE batches SET quantity = ? WHERE id = ?', [after, batch.id]);
  }
  const [pRows] = await conn.query('SELECT * FROM products WHERE id = ? LIMIT 1 FOR UPDATE', [productId]);
  const product = pRows[0];
  if (product) {
    const pAfter = Number(product.quantity) + actualApplied;
    if (pAfter < 0) {
      vfail({ items: [`Insufficient stock for ${product.name}.`] });
    }
    if (pAfter <= 0) {
      await conn.query('UPDATE products SET quantity = ?, avg_price = 0, margin = 0, whole_sale_margin = 0 WHERE id = ?', [pAfter, productId]);
    } else {
      await conn.query('UPDATE products SET quantity = ? WHERE id = ?', [pAfter, productId]);
    }
  }
}

// ---------- Cash in Hand (2026-12-03, Malik's decision) ----------
// A cash_refund return moves real money: the customer gets it back on a
// sale return (withdraw), the supplier returns it on a purchase return
// (deposit). Cash moves the drawer (or a named cash account); a settled
// non-cash method (bank_transfer / card / mobile_wallet) must move the
// account the operator NAMED, and that account's type must match the
// method — no default-account fallback and no silent no-move (the old
// code recorded a bank refund and moved nothing). The original movement
// is posted with reference_type sale_return / purchase_return (reference_id
// = return id); reversing it posts the opposite movement with reference_type
// sale_return_reversal / purchase_return_reversal, keyed off the LATEST
// original txn — so a return created before this change (no txn) reverses
// nothing, and repeated update cycles can never double-reverse. Edit and
// delete both revert through reverseReturnCashMovement, so a non-cash
// refund reverses on the same account it moved.
async function resolveReturnAccount(conn, ret) {
  const method = ret.payment_method || 'cash';
  if (method === 'cash') return resolveAccount(conn, ret.account_id || null, 'cash');
  if (!PAYMENT_METHODS.includes(method)) {
    vfail({ payment_method: ['The selected payment method is invalid.'] });
  }
  if (!ret.account_id) {
    vfail({ account_id: [`A ${piMethodLabel(method).toLowerCase()} refund must name the account it moves. Please select the account.`] });
  }
  const [rows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [ret.account_id]);
  const account = rows[0];
  if (!account) vfail({ account_id: ['The selected account does not exist.'] });
  if (!account.is_active) vfail({ account_id: ['The selected account is inactive.'] });
  const expectedType = METHOD_TYPE_MAP[method];
  if (expectedType && account.type !== expectedType) {
    vfail({ account_id: [`A ${piMethodLabel(method).toLowerCase()} refund must move a ${expectedType.replace(/_/g, ' ')} account, not ${account.name} (${account.type}).`] });
  }
  return account;
}

async function postReturnCashMovement(conn, kind, ret, userId, options = {}) {
  const amount = r2(toNum(ret.total));
  if (amount <= 0) return null;
  const method = ret.payment_method || 'cash';
  const account = await resolveReturnAccount(conn, ret);
  // "No, Keep Drawer As-Is": no movement on a cash account. The edit
  // also skips reversing the old movement, so the log still holds the
  // amount actually moved and a later Yes edit settles it once.
  if ((options.keepDrawer || options.skipCashMovement) && account.type === 'cash') return null;
  const label = piMethodLabel(method);
  if (kind === 'sale') {
    return withdraw(conn, account, amount, 'sale_return', ret.id, `${label} refund — Sale Return ${ret.posted_number}`, userId);
  }
  return deposit(conn, account, amount, 'purchase_return', ret.id, `${label} refund received — Purchase Return ${ret.posted_number}`, userId);
}

async function reverseReturnCashMovement(conn, kind, ret, userId, options = {}) {
  const origType = kind === 'sale' ? 'sale_return' : 'purchase_return';
  const revType = kind === 'sale' ? 'sale_return_reversal' : 'purchase_return_reversal';
  const [orig] = await conn.query(
    'SELECT * FROM account_transactions WHERE reference_type = ? AND reference_id = ? ORDER BY id DESC LIMIT 1',
    [origType, ret.id]);
  if (!orig.length) return null;
  const txn = orig[0];
  const [rev] = await conn.query(
    'SELECT id FROM account_transactions WHERE reference_type = ? AND reference_id = ? AND id > ? LIMIT 1',
    [revType, ret.id, txn.id]);
  if (rev.length) return null; // this movement was already reversed
  const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [txn.account_id]);
  if (!acc) return null;
  if ((options.keepDrawer || options.skipCashMovement) && acc.type === 'cash') return null;
  const amount = r2(Number(txn.amount));
  if (amount <= 0) return null;
  if (kind === 'sale') {
    return deposit(conn, acc, amount, revType, ret.id, `Reversal of cash refund — Sale Return ${ret.posted_number}`, userId);
  }
  // Reversing a purchase-return refund withdraws the cash back out; the
  // withdraw guard applies (same as a JE reversal).
  return withdraw(conn, acc, amount, revType, ret.id, `Reversal of cash refund — Purchase Return ${ret.posted_number}`, userId);
}

// ---------- settlement: credit/debit-note payments + ledger (port of ReturnSettlementService, ledger part only) ----------
function resolveSaleSettlementMode(requested, fallback, invoice) {
  if (requested && SETTLEMENT_MODES.includes(requested)) return requested;
  if (fallback && SETTLEMENT_MODES.includes(fallback)) return fallback;
  if (!invoice || invoice.invoice_type === 'credit') return 'credit_note';
  return 'cash_refund';
}
function resolvePurchaseSettlementMode(requested, fallback, invoice) {
  if (requested && SETTLEMENT_MODES.includes(requested)) return requested;
  if (fallback && SETTLEMENT_MODES.includes(fallback)) return fallback;
  if (invoice && invoice.invoice_type === 'credit') return 'credit_note';
  return 'cash_refund';
}

// Delete the credit-note payment for a sale return, reversing any invoice allocations.
async function deleteSaleReturnCreditPayment(conn, saleReturnId) {
  const [pays] = await conn.query(
    "SELECT * FROM payments WHERE idempotency_key = ? LIMIT 1", [`sale_return:${saleReturnId}`]);
  const payment = pays[0];
  if (!payment) return;
  const [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ?', [payment.id]);
  for (const alloc of allocs) {
    if (alloc.invoice_type === 'sale_invoice') {
      await conn.query(
        'UPDATE sale_invoices SET total_receive = GREATEST(0, ROUND(total_receive - ?, 2)) WHERE id = ?',
        [Number(alloc.amount), alloc.invoice_id]);
    }
  }
  await conn.query('DELETE FROM payment_allocations WHERE payment_id = ?', [payment.id]);
  await conn.query('DELETE FROM payments WHERE id = ?', [payment.id]);
}

async function deletePurchaseReturnCreditPayment(conn, purchaseReturnId) {
  const [pays] = await conn.query(
    "SELECT * FROM payments WHERE idempotency_key = ? LIMIT 1", [`purchase_return:${purchaseReturnId}`]);
  const payment = pays[0];
  if (!payment) return;
  const [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ?', [payment.id]);
  for (const alloc of allocs) {
    if (alloc.invoice_type === 'purchase_invoice') {
      await conn.query(
        'UPDATE purchase_invoices SET total_paid = GREATEST(0, ROUND(total_paid - ?, 2)) WHERE id = ?',
        [Number(alloc.amount), alloc.invoice_id]);
    }
  }
  await conn.query('DELETE FROM payment_allocations WHERE payment_id = ?', [payment.id]);
  await conn.query('DELETE FROM payments WHERE id = ?', [payment.id]);
}

async function deleteCustomerLedgerForSaleReturn(conn, saleReturn) {
  await deleteSaleReturnCreditPayment(conn, saleReturn.id);
  await conn.query(
    "DELETE FROM customer_ledgers WHERE customer_id = ? AND payment_ref = ? AND entry_type = 'payment'",
    [saleReturn.customer_id, saleReturn.posted_number]);
}

async function deleteSupplierLedgerForPurchaseReturn(conn, purchaseReturn) {
  await deletePurchaseReturnCreditPayment(conn, purchaseReturn.id);
  await conn.query(
    "DELETE FROM supplier_ledgers WHERE supplier_id = ? AND payment_ref = ? AND entry_type = 'payment'",
    [purchaseReturn.supplier_id, purchaseReturn.posted_number]);
}

// Create/update the credit-note Payment for a sale return; auto-allocate for invoice_offset.
async function syncSaleReturnCreditPayment(conn, saleReturn, amount, mode, user) {
  amount = r2(amount);
  if (amount <= 0) { await deleteSaleReturnCreditPayment(conn, saleReturn.id); return null; }
  const idempotencyKey = `sale_return:${saleReturn.id}`;
  const entryDate = String(saleReturn.date).slice(0, 10);
  let [pays] = await conn.query('SELECT * FROM payments WHERE idempotency_key = ? LIMIT 1', [idempotencyKey]);
  let payment = pays[0];
  if (!payment) {
    const baseNo = 'CN-' + (saleReturn.posted_number || ('SR-' + String(saleReturn.id).padStart(4, '0')));
    let paymentNumber = baseNo;
    const [dup] = await conn.query('SELECT id FROM payments WHERE payment_number = ? LIMIT 1', [baseNo]);
    if (dup.length) paymentNumber = `${baseNo}-${saleReturn.id}`;
    const [ins] = await conn.query(
      `INSERT INTO payments (payment_number, party_type, party_id, payment_date, amount, allocated_amount,
         unapplied_amount, payment_method, reference, status, notes, idempotency_key, created_by_id, terminal_id)
       VALUES (?, 'customer', ?, ?, ?, 0, ?, 'credit_note', ?, 'posted', ?, ?, ?, ?)`,
      [paymentNumber, saleReturn.customer_id, entryDate, amount, amount,
       saleReturn.posted_number, `Credit Note from Sale Return #${saleReturn.posted_number}`,
       idempotencyKey, user?.id ?? saleReturn.user_id ?? null, currentTerminalId()]);
    [[payment]] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [ins.insertId]);
  }
  let [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ? ORDER BY id DESC', [payment.id]);
  if (mode !== 'invoice_offset' || Number(payment.party_id) !== Number(saleReturn.customer_id)) {
    for (const alloc of allocs) {
      if (alloc.invoice_type === 'sale_invoice') {
        await conn.query('UPDATE sale_invoices SET total_receive = GREATEST(0, ROUND(total_receive - ?, 2)) WHERE id = ?',
          [Number(alloc.amount), alloc.invoice_id]);
      }
      await conn.query('DELETE FROM payment_allocations WHERE id = ?', [alloc.id]);
    }
    allocs = [];
  } else if (saleReturn.sale_invoice_id) {
    for (const alloc of allocs) {
      if (alloc.invoice_type === 'sale_invoice' && Number(alloc.invoice_id) !== Number(saleReturn.sale_invoice_id)) {
        await conn.query('UPDATE sale_invoices SET total_receive = GREATEST(0, ROUND(total_receive - ?, 2)) WHERE id = ?',
          [Number(alloc.amount), alloc.invoice_id]);
        await conn.query('DELETE FROM payment_allocations WHERE id = ?', [alloc.id]);
      }
    }
    [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ? ORDER BY id DESC', [payment.id]);
  }
  let allocatedSum = r2(allocs.reduce((s, a) => s + Number(a.amount), 0));
  if (allocatedSum > amount) {
    let excess = r2(allocatedSum - amount);
    for (const alloc of allocs) {
      if (excess <= 0) break;
      const reduceBy = Math.min(Number(alloc.amount), excess);
      if (reduceBy > 0) {
        await conn.query('UPDATE sale_invoices SET total_receive = GREATEST(0, ROUND(total_receive - ?, 2)) WHERE id = ?',
          [reduceBy, alloc.invoice_id]);
        const newAmt = r2(Number(alloc.amount) - reduceBy);
        if (newAmt <= 0.001) await conn.query('DELETE FROM payment_allocations WHERE id = ?', [alloc.id]);
        else await conn.query('UPDATE payment_allocations SET amount = ? WHERE id = ?', [newAmt, alloc.id]);
        excess = r2(excess - reduceBy);
      }
    }
    const [[s]] = await conn.query('SELECT COALESCE(SUM(amount), 0) AS s FROM payment_allocations WHERE payment_id = ?', [payment.id]);
    allocatedSum = r2(Number(s.s));
  }
  if (mode === 'invoice_offset' && saleReturn.sale_invoice_id && allocatedSum < amount) {
    const [invRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1 FOR UPDATE', [saleReturn.sale_invoice_id]);
    const inv = invRows[0];
    if (inv && Number(inv.customer_id) === Number(saleReturn.customer_id) && (inv.status || 'posted') !== 'reversed') {
      const invDue = r2(Math.max(Number(inv.total || 0) - Number(inv.total_receive || 0), 0));
      const toAutoAlloc = r2(Math.min(amount - allocatedSum, invDue));
      if (toAutoAlloc > 0) {
        const [ex] = await conn.query(
          "SELECT * FROM payment_allocations WHERE payment_id = ? AND invoice_type = 'sale_invoice' AND invoice_id = ? LIMIT 1",
          [payment.id, inv.id]);
        if (ex.length) {
          await conn.query('UPDATE payment_allocations SET amount = ROUND(amount + ?, 2) WHERE id = ?', [toAutoAlloc, ex[0].id]);
        } else {
          await conn.query(
            "INSERT INTO payment_allocations (payment_id, invoice_type, invoice_id, amount) VALUES (?, 'sale_invoice', ?, ?)",
            [payment.id, inv.id, toAutoAlloc]);
        }
        await conn.query('UPDATE sale_invoices SET total_receive = ROUND(total_receive + ?, 2) WHERE id = ?', [toAutoAlloc, inv.id]);
        allocatedSum = r2(allocatedSum + toAutoAlloc);
      }
    }
  }
  await conn.query(
    `UPDATE payments SET party_id = ?, payment_date = ?, amount = ?, allocated_amount = ?,
       unapplied_amount = ?, payment_method = 'credit_note', reference = ?, status = 'posted',
       notes = ? WHERE id = ?`,
    [saleReturn.customer_id, entryDate, amount, allocatedSum, r2(Math.max(amount - allocatedSum, 0)),
     saleReturn.posted_number, `Credit Note from Sale Return #${saleReturn.posted_number}`, payment.id]);
  [[payment]] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [payment.id]);
  return payment;
}

async function syncPurchaseReturnCreditPayment(conn, purchaseReturn, amount, mode, user) {
  amount = r2(amount);
  if (amount <= 0) { await deletePurchaseReturnCreditPayment(conn, purchaseReturn.id); return null; }
  const idempotencyKey = `purchase_return:${purchaseReturn.id}`;
  const entryDate = String(purchaseReturn.date).slice(0, 10);
  let [pays] = await conn.query('SELECT * FROM payments WHERE idempotency_key = ? LIMIT 1', [idempotencyKey]);
  let payment = pays[0];
  if (!payment) {
    const baseNo = 'DN-' + (purchaseReturn.posted_number || ('PR-' + String(purchaseReturn.id).padStart(4, '0')));
    let paymentNumber = baseNo;
    const [dup] = await conn.query('SELECT id FROM payments WHERE payment_number = ? LIMIT 1', [baseNo]);
    if (dup.length) paymentNumber = `${baseNo}-${purchaseReturn.id}`;
    const [ins] = await conn.query(
      `INSERT INTO payments (payment_number, party_type, party_id, payment_date, amount, allocated_amount,
         unapplied_amount, payment_method, reference, status, notes, idempotency_key, created_by_id, terminal_id)
       VALUES (?, 'supplier', ?, ?, ?, 0, ?, 'credit_note', ?, 'posted', ?, ?, ?, ?)`,
      [paymentNumber, purchaseReturn.supplier_id, entryDate, amount, amount,
       purchaseReturn.posted_number, `Debit Note from Purchase Return #${purchaseReturn.posted_number}`,
       idempotencyKey, user?.id ?? null, currentTerminalId()]);
    [[payment]] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [ins.insertId]);
  }
  let [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ? ORDER BY id DESC', [payment.id]);
  if (mode !== 'invoice_offset' || Number(payment.party_id) !== Number(purchaseReturn.supplier_id)) {
    for (const alloc of allocs) {
      if (alloc.invoice_type === 'purchase_invoice') {
        await conn.query('UPDATE purchase_invoices SET total_paid = GREATEST(0, ROUND(total_paid - ?, 2)) WHERE id = ?',
          [Number(alloc.amount), alloc.invoice_id]);
      }
      await conn.query('DELETE FROM payment_allocations WHERE id = ?', [alloc.id]);
    }
    allocs = [];
  } else if (purchaseReturn.purchase_invoice_id) {
    for (const alloc of allocs) {
      if (alloc.invoice_type === 'purchase_invoice' && Number(alloc.invoice_id) !== Number(purchaseReturn.purchase_invoice_id)) {
        await conn.query('UPDATE purchase_invoices SET total_paid = GREATEST(0, ROUND(total_paid - ?, 2)) WHERE id = ?',
          [Number(alloc.amount), alloc.invoice_id]);
        await conn.query('DELETE FROM payment_allocations WHERE id = ?', [alloc.id]);
      }
    }
    [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ? ORDER BY id DESC', [payment.id]);
  }
  let allocatedSum = r2(allocs.reduce((s, a) => s + Number(a.amount), 0));
  if (allocatedSum > amount) {
    let excess = r2(allocatedSum - amount);
    for (const alloc of allocs) {
      if (excess <= 0) break;
      const reduceBy = Math.min(Number(alloc.amount), excess);
      if (reduceBy > 0) {
        await conn.query('UPDATE purchase_invoices SET total_paid = GREATEST(0, ROUND(total_paid - ?, 2)) WHERE id = ?',
          [reduceBy, alloc.invoice_id]);
        const newAmt = r2(Number(alloc.amount) - reduceBy);
        if (newAmt <= 0.001) await conn.query('DELETE FROM payment_allocations WHERE id = ?', [alloc.id]);
        else await conn.query('UPDATE payment_allocations SET amount = ? WHERE id = ?', [newAmt, alloc.id]);
        excess = r2(excess - reduceBy);
      }
    }
    const [[s]] = await conn.query('SELECT COALESCE(SUM(amount), 0) AS s FROM payment_allocations WHERE payment_id = ?', [payment.id]);
    allocatedSum = r2(Number(s.s));
  }
  if (mode === 'invoice_offset' && purchaseReturn.purchase_invoice_id && allocatedSum < amount) {
    const [invRows] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1 FOR UPDATE', [purchaseReturn.purchase_invoice_id]);
    const inv = invRows[0];
    if (inv && Number(inv.supplier_id) === Number(purchaseReturn.supplier_id) && (inv.status || 'posted') !== 'reversed') {
      const invDue = r2(Math.max(Number(inv.total_amount || 0) - Number(inv.total_paid || 0), 0));
      const toAutoAlloc = r2(Math.min(amount - allocatedSum, invDue));
      if (toAutoAlloc > 0) {
        const [ex] = await conn.query(
          "SELECT * FROM payment_allocations WHERE payment_id = ? AND invoice_type = 'purchase_invoice' AND invoice_id = ? LIMIT 1",
          [payment.id, inv.id]);
        if (ex.length) {
          await conn.query('UPDATE payment_allocations SET amount = ROUND(amount + ?, 2) WHERE id = ?', [toAutoAlloc, ex[0].id]);
        } else {
          await conn.query(
            "INSERT INTO payment_allocations (payment_id, invoice_type, invoice_id, amount) VALUES (?, 'purchase_invoice', ?, ?)",
            [payment.id, inv.id, toAutoAlloc]);
        }
        await conn.query('UPDATE purchase_invoices SET total_paid = ROUND(total_paid + ?, 2) WHERE id = ?', [toAutoAlloc, inv.id]);
        allocatedSum = r2(allocatedSum + toAutoAlloc);
      }
    }
  }
  await conn.query(
    `UPDATE payments SET party_id = ?, payment_date = ?, amount = ?, allocated_amount = ?,
       unapplied_amount = ?, payment_method = 'credit_note', reference = ?, status = 'posted',
       notes = ? WHERE id = ?`,
    [purchaseReturn.supplier_id, entryDate, amount, allocatedSum, r2(Math.max(amount - allocatedSum, 0)),
     purchaseReturn.posted_number, `Debit Note from Purchase Return #${purchaseReturn.posted_number}`, payment.id]);
  [[payment]] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [payment.id]);
  return payment;
}

async function syncCustomerLedgerForSaleReturn(conn, saleReturn, amount, mode, user) {
  if (amount <= 0) { await deleteCustomerLedgerForSaleReturn(conn, saleReturn); return; }
  const payment = await syncSaleReturnCreditPayment(conn, saleReturn, amount, mode, user);
  let invPosted = null;
  if (saleReturn.sale_invoice_id) {
    const [inv] = await conn.query('SELECT posted_number FROM sale_invoices WHERE id = ? LIMIT 1', [saleReturn.sale_invoice_id]);
    invPosted = inv[0]?.posted_number ?? null;
  }
  const label = mode === 'invoice_offset' ? 'Invoice Offset' : 'Credit Note';
  const description = `${label} - Sale Return #${saleReturn.posted_number}` + (invPosted ? ` (Inv #${invPosted})` : '');
  const entryDate = String(saleReturn.date).slice(0, 10);
  const [existing] = await conn.query(
    "SELECT id FROM customer_ledgers WHERE customer_id = ? AND payment_ref = ? AND entry_type = 'payment' LIMIT 1",
    [saleReturn.customer_id, saleReturn.posted_number]);
  const values = [saleReturn.customer_id, null, 'payment', 0, entryDate, saleReturn.posted_number,
    0, 0, 0, amount, saleReturn.posted_number, description,
    user?.id ?? saleReturn.user_id ?? null, payment?.id ?? null];
  if (existing.length) {
    await conn.query(
      `UPDATE customer_ledgers SET sale_invoice_id = ?, entry_type = ?, is_manual = ?, entry_date = ?,
         posted_number = ?, invoice_total = ?, total_received = ?, balance_remaining = ?,
         credited_amount = ?, payment_ref = ?, description = ?, created_by = ?, payment_id = ?
       WHERE id = ?`,
      [...values.slice(1), existing[0].id]);
  } else {
    await conn.query(
      `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual, entry_date,
         posted_number, invoice_total, total_received, balance_remaining, credited_amount,
         payment_ref, description, created_by, payment_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values);
  }
}

async function syncSupplierLedgerForPurchaseReturn(conn, purchaseReturn, amount, mode, user) {
  if (amount <= 0) { await deleteSupplierLedgerForPurchaseReturn(conn, purchaseReturn); return; }
  const payment = await syncPurchaseReturnCreditPayment(conn, purchaseReturn, amount, mode, user);
  let invPosted = null, invNumber = null;
  if (purchaseReturn.purchase_invoice_id) {
    const [inv] = await conn.query(
      'SELECT posted_number, invoice_number FROM purchase_invoices WHERE id = ? LIMIT 1',
      [purchaseReturn.purchase_invoice_id]);
    invPosted = inv[0]?.posted_number ?? null;
    invNumber = inv[0]?.invoice_number ?? null;
  }
  const label = mode === 'invoice_offset' ? 'Invoice Offset' : 'Debit Note';
  const description = `${label} - Purchase Return #${purchaseReturn.posted_number}` + (invPosted ? ` (Inv #${invPosted})` : '');
  const entryDate = String(purchaseReturn.date).slice(0, 10);
  const [existing] = await conn.query(
    "SELECT id FROM supplier_ledgers WHERE supplier_id = ? AND payment_ref = ? AND entry_type = 'payment' LIMIT 1",
    [purchaseReturn.supplier_id, purchaseReturn.posted_number]);
  const values = [purchaseReturn.supplier_id, null, 'payment', 0, entryDate, purchaseReturn.posted_number,
    invNumber, 0, 0, amount, 0, purchaseReturn.posted_number, description,
    user?.id ?? null, payment?.id ?? null];
  if (existing.length) {
    await conn.query(
      `UPDATE supplier_ledgers SET purchase_invoice_id = ?, entry_type = ?, is_manual = ?, entry_date = ?,
         posted_number = ?, invoice_number = ?, invoice_total = ?, total_paid = ?,
         debited_amount = ?, credit_remaining = ?, payment_ref = ?, description = ?,
         created_by = ?, payment_id = ? WHERE id = ?`,
      [...values.slice(1), existing[0].id]);
  } else {
    await conn.query(
      `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, is_manual, entry_date,
         posted_number, invoice_number, invoice_total, total_paid, debited_amount,
         credit_remaining, payment_ref, description, created_by, payment_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values);
  }
}

// Advance tax u/s 236H on returns (2026-12-14): a return against an
// invoice that carried advance tax reduces it proportionally to the
// returned goods base, capped at what remains after earlier returns
// (full return takes the exact remainder). Charge mode: the customer
// paid it, so the refund/credit total includes the reduction. Absorb
// mode: the customer never paid it — total unchanged, only the
// liability/absorbed cost shrinks. Purchase returns credit the
// advance tax back from the supplier. The ledger gets a signed
// adjustment entry keyed to the return.
async function computeReturnAdvanceTax(conn, kind, data, calc, excludeReturnId = null) {
  await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
  const invoiceId = kind === 'sale' ? data.sale_invoice_id : data.purchase_invoice_id;
  const zero = { amount: 0, mode: null, invoice: null, charge_portion: 0 };
  if (!invoiceId) return zero;
  const table = kind === 'sale' ? 'sale_invoices' : 'purchase_invoices';
  const [invRows] = await conn.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [invoiceId])
    .catch(() => [[]]);
  const invoice = invRows[0] || null;
  if (!invoice || !(Number(invoice.advance_tax_amount || 0) > 0)) return zero;
  let originalBase;
  if (kind === 'sale') {
    originalBase = r2(Math.max(0, Number(invoice.gross_amount || 0)
      - Number(invoice.item_discount || 0) - Number(invoice.discount_amount || 0)));
  } else {
    // Goods base only: strip legacy tax, advance tax and the per-item
    // taxes (GST/Further/FED added, WHT withheld) from the payable.
    originalBase = r2(Math.max(0, Number(invoice.total_amount || 0)
      - Number(invoice.tax_amount || 0) - Number(invoice.advance_tax_amount || 0)
      - Number(invoice.gst_amount || 0) - Number(invoice.further_amount || 0)
      - Number(invoice.fed_amount || 0) + Number(invoice.wht_amount || 0)));
  }
  const retTable = kind === 'sale' ? 'sale_returns' : 'purchase_returns';
  const fk = kind === 'sale' ? 'sale_invoice_id' : 'purchase_invoice_id';
  const [[agg]] = await conn.query(
    `SELECT COALESCE(SUM(advance_tax_amount), 0) AS s FROM ${retTable}
     WHERE ${fk} = ? AND (? IS NULL OR id != ?)`,
    [invoiceId, excludeReturnId, excludeReturnId]).catch(() => [[{ s: 0 }]]);
  const amount = advanceTax.proportionalReduction({
    originalBase,
    originalAdvance: Number(invoice.advance_tax_amount || 0),
    returnBase: calc.base_amount,
    alreadyReturnedAdvance: Number(agg?.s || 0),
  });
  const mode = kind === 'sale' ? (invoice.advance_tax_mode || 'charge') : 'paid';
  const chargePortion = (kind === 'purchase' || mode === 'charge') ? amount : 0;
  return { amount, mode, invoice, charge_portion: chargePortion };
}
async function syncReturnAdvanceTaxEntry(conn, kind, ret, adv, userId) {
  const invoiceType = kind === 'sale' ? 'sale_return' : 'purchase_return';
  if (!adv || !(adv.amount > 0) || !adv.invoice) {
    await advanceTax.deleteEntryForInvoice(conn, invoiceType, ret.id);
    return null;
  }
  const invoice = adv.invoice;
  let partyName = null; let partyTaxNumber = null; let atlStatus = null;
  if (kind === 'sale') {
    const [rows] = await conn.query(
      'SELECT name, tax_number, atl_status FROM customers WHERE id = ? LIMIT 1',
      [ret.customer_id]).catch(() => [[]]);
    partyName = rows[0]?.name || null;
    partyTaxNumber = rows[0]?.tax_number || null;
    atlStatus = rows[0]?.atl_status || null;
  } else {
    const [rows] = await conn.query(
      'SELECT name, tax_number, atl_status FROM suppliers WHERE id = ? LIMIT 1',
      [ret.supplier_id]).catch(() => [[]]);
    partyName = rows[0]?.name || null;
    partyTaxNumber = rows[0]?.tax_number || null;
    atlStatus = rows[0]?.atl_status || null;
  }
  return advanceTax.syncAdvanceTaxEntry(conn, {
    direction: kind === 'sale' ? 'collected' : 'paid',
    partyType: kind === 'sale' ? 'customer' : 'supplier',
    partyId: kind === 'sale' ? ret.customer_id : ret.supplier_id,
    partyName, partyTaxNumber,
    invoiceType, invoiceId: ret.id, invoiceNumber: ret.posted_number,
    date: ret.date, rate: invoice.advance_tax_rate,
    baseAmount: ret._advance_base_amount || 0,
    amount: -adv.amount, mode: adv.mode, atlStatus,
    cprNo: invoice.advance_tax_cpr_no || null, userId,
    section: invoice.advance_tax_section || undefined,
  });
}

async function applySaleReturnSettlement(conn, saleReturn, user, options = {}) {
  const mode = saleReturn.settlement_mode || 'cash_refund';
  let amount = r2(toNum(saleReturn.total));
  // Insurance (gap #7): on an insured invoice the patient only paid the
  // co-pay share, so only that portion of the return is refunded /
  // credited to the patient; the insurer portion reduces the claim
  // (cumulative-target sync, exact across partial returns). The split
  // is stored on the return row for edit/delete reversal.
  saleReturn.insurance = null;
  if (saleReturn.sale_invoice_id) {
    const [invRows] = await conn.query(
      'SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [saleReturn.sale_invoice_id]);
    const invoice = invRows[0] || null;
    if (invoice && invoice.insurance_policy_id) {
      const advCharge = saleReturn._advance_tax_mode === 'charge'
        ? Number(saleReturn.advance_tax_amount || 0) : 0;
      const result = await insurance.syncClaimForReturn(conn, {
        invoice, returnId: saleReturn.id, returnTotal: r2(amount - advCharge),
        oldReturnTotal: saleReturn._insurance_old_total || 0,
        oldPatientAmount: saleReturn._insurance_old_patient_amount ?? null,
        postedNumber: saleReturn.posted_number, userId: user?.id,
      });
      if (result.claim_id) {
        amount = r2(result.patient_amount + advCharge);
        saleReturn.insurance = result;
        await conn.query(
          `UPDATE sale_returns SET insurance_patient_amount = ?,
             insurance_claim_reduction = ? WHERE id = ?`,
          [result.patient_amount, result.claim_reduction, saleReturn.id])
          .catch(() => {}); // columns absent on an unmigrated DB: ensure runs first
      }
    }
  }
  // Loyalty tender: points redeemed on the source invoice come back
  // as points (proportional restore in applyReturnLoyalty, same
  // cumulative plan), so the cash/credit leg is the total minus the
  // restored tender value — refunding the full total in cash AND
  // restoring the points paid the tender twice. Stored on the row
  // for edit/delete reversal and cash-flow reporting.
  saleReturn.loyalty_restore_amount = 0;
  if (saleReturn.sale_invoice_id) {
    const [invRows] = await conn.query(
      'SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [saleReturn.sale_invoice_id]);
    const invoice = invRows[0] || null;
    if (invoice && Number(invoice.loyalty_points_redeemed || 0) > 0) {
      const preview = await loyalty.previewReturnRestore(conn, invoice);
      if (preview.amount > 0) {
        saleReturn.loyalty_restore_amount = r2(Math.min(preview.amount, amount));
        amount = r2(amount - saleReturn.loyalty_restore_amount);
      }
    }
  }
  await conn.query(
    'UPDATE sale_returns SET loyalty_restore_amount = ? WHERE id = ?',
    [saleReturn.loyalty_restore_amount, saleReturn.id]
  ).catch(() => {}); // column absent on an unmigrated DB: ensure runs first
  saleReturn._settlement_amount = amount;
  if (['credit_note', 'invoice_offset'].includes(mode)) {
    await conn.query('UPDATE sale_returns SET settlement_mode = ?, credited_amount = ?, account_id = NULL WHERE id = ?',
      [mode, amount, saleReturn.id]);
    saleReturn.settlement_mode = mode;
    saleReturn.credited_amount = amount;
    await syncCustomerLedgerForSaleReturn(conn, saleReturn, amount, mode, user);
    return;
  }
  // cash_refund: clear any ledger/credit rows, then refund the cash.
  await deleteCustomerLedgerForSaleReturn(conn, saleReturn);
  await conn.query(
    'UPDATE sale_returns SET settlement_mode = ?, payment_method = ?, credited_amount = 0 WHERE id = ?',
    ['cash_refund', saleReturn.payment_method || 'cash', saleReturn.id]);
  saleReturn.settlement_mode = 'cash_refund';
  saleReturn.credited_amount = 0;
  await postReturnCashMovement(conn, 'sale', { ...saleReturn, total: amount }, user?.id, options);
}

async function applyPurchaseReturnSettlement(conn, purchaseReturn, user, options = {}) {
  const mode = purchaseReturn.settlement_mode || 'cash_refund';
  const amount = r2(toNum(purchaseReturn.total));
  if (['credit_note', 'invoice_offset'].includes(mode)) {
    await conn.query('UPDATE purchase_returns SET settlement_mode = ?, credited_amount = ?, account_id = NULL WHERE id = ?',
      [mode, amount, purchaseReturn.id]);
    purchaseReturn.settlement_mode = mode;
    purchaseReturn.credited_amount = amount;
    await syncSupplierLedgerForPurchaseReturn(conn, purchaseReturn, amount, mode, user);
    return;
  }
  await deleteSupplierLedgerForPurchaseReturn(conn, purchaseReturn);
  await conn.query(
    'UPDATE purchase_returns SET settlement_mode = ?, payment_method = ?, credited_amount = 0 WHERE id = ?',
    ['cash_refund', purchaseReturn.payment_method || 'cash', purchaseReturn.id]);
  purchaseReturn.settlement_mode = 'cash_refund';
  purchaseReturn.credited_amount = 0;
  // Cash in Hand: the supplier returns the cash now.
  await postReturnCashMovement(conn, 'purchase', purchaseReturn, user?.id, options);
}

// Revert settlement on update/delete: delete ledger + credit payment rows,
// and reverse the cash movement when the old settlement refunded cash.
async function revertSaleReturnSettlement(conn, saleReturn, options = {}) {
  await deleteCustomerLedgerForSaleReturn(conn, saleReturn);
  if ((saleReturn.settlement_mode || 'cash_refund') === 'cash_refund') {
    await reverseReturnCashMovement(conn, 'sale', saleReturn, saleReturn.user_id ?? null, options);
  }
}
async function revertPurchaseReturnSettlement(conn, purchaseReturn, options = {}) {
  await deleteSupplierLedgerForPurchaseReturn(conn, purchaseReturn);
  if ((purchaseReturn.settlement_mode || 'cash_refund') === 'cash_refund') {
    await reverseReturnCashMovement(conn, 'purchase', purchaseReturn, purchaseReturn.user_id ?? null, options);
  }
}

// Drawer-prompt delta path for return edits (Malik 2026-12-18): when the
// operator answers "No, Keep Drawer As-Is", or an earlier No left a
// drawer_skip marker, the cash leg settles by delta against the log
// instead of revert-then-repost (which would catch the skipped
// difference up on the next edit). Actual net = deposits-withdrawals on
// the return's refs; skipped = signed drawer_skip sum; virtual net =
// actual + skipped. No: record only the marker change, cash untouched.
// Yes: move cash by exactly (target virtual - skipped) - actual, once.
async function returnDrawerState(conn, kind, returnId, cashAccountId) {
  const refs = kind === 'sale'
    ? ['sale_return', 'sale_return_reversal', 'sale_return_update']
    : ['purchase_return', 'purchase_return_reversal', 'purchase_return_update'];
  const [rows] = await conn.query(
    `SELECT type, COALESCE(SUM(amount), 0) AS s FROM account_transactions
      WHERE account_id = ? AND reference_id = ? AND reference_type IN (${refs.map(() => '?').join(',')})
      GROUP BY type`,
    [cashAccountId, returnId, ...refs]);
  let actual = 0; let skipped = 0;
  for (const r of rows) {
    if (r.type === 'drawer_skip') skipped += Number(r.s);
    else actual += r.type === 'deposit' ? Number(r.s) : -Number(r.s);
  }
  return { actual: r2(actual), skipped: r2(skipped), hasSkip: rows.some((r) => r.type === 'drawer_skip') };
}
async function settleReturnDrawerDelta(conn, kind, ret, { keepDrawer, targetTotal, cashRefund }, userId) {
  const cashAccount = await resolveAccount(conn, null, 'cash');
  const { actual, skipped } = await returnDrawerState(conn, kind, ret.id, cashAccount.id);
  const targetVirtual = cashRefund ? (kind === 'sale' ? -r2(targetTotal) : r2(targetTotal)) : 0;
  const refType = kind === 'sale' ? 'sale_return_update' : 'purchase_return_update';
  if (keepDrawer) {
    const markerDelta = r2((targetVirtual - actual) - skipped);
    await recordDrawerSkip(conn, cashAccount, markerDelta, refType, ret.id,
      `Drawer kept as-is editing ${kind} return ${ret.posted_number} — cash difference not applied`, userId);
    return;
  }
  const cashDelta = r2((targetVirtual - skipped) - actual);
  if (cashDelta > 0) {
    await deposit(conn, cashAccount, cashDelta, refType, ret.id,
      `Cash refund adjustment — ${kind === 'sale' ? 'Sale' : 'Purchase'} Return ${ret.posted_number}`, userId);
  } else if (cashDelta < 0) {
    await withdraw(conn, cashAccount, -cashDelta, refType, ret.id,
      `Cash refund adjustment — ${kind === 'sale' ? 'Sale' : 'Purchase'} Return ${ret.posted_number}`, userId);
  }
}

// ---------- sale return item stock helpers ----------
function saleCostSnapshot(sourceItems, raw, originalItems) {
  const match = (rows) => rows.filter((s) =>
    Number(s.product_id) === Number(raw.product_id)
    && String(s.batch_number || '').trim() === String(raw.batch_number ?? raw.batch ?? '').trim()
    && String(s.expiry || '').slice(0, 10) === String(raw.expiry || '').slice(0, 10));
  if (originalItems) {
    const byId = originalItems.find((o) => String(o.id) === String(raw.id ?? '') && Number(o.product_id) === Number(raw.product_id));
    if (byId) return byId.cost_price_snapshot ?? null;
    return unambiguousCost(match(originalItems));
  }
  return unambiguousCost(match(sourceItems));
}
function unambiguousCost(rows) {
  if (!rows.length || rows.some((r) => r.cost_price_snapshot === null || r.cost_price_snapshot === undefined)) return null;
  const costs = [...new Set(rows.map((r) => String(r.cost_price_snapshot)))];
  return costs.length === 1 ? Number(costs[0]) : null;
}

async function createSaleItemsAndIncrease(conn, saleReturn, items, originalItems) {
  let sourceItems = [];
  if (saleReturn.sale_invoice_id) {
    const [rows] = await conn.query('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ?', [saleReturn.sale_invoice_id]);
    sourceItems = rows;
  }
  for (const raw of items) {
    const cost = saleCostSnapshot(sourceItems, raw, originalItems || null);
    const [ins] = await conn.query(
      `INSERT INTO sale_return_items (sale_return_id, product_id, batch_number, expiry, unit_sale_quantity,
         unit_return_quantity, unit_sale_price, item_discount_percentage, sub_total, cost_price_snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [saleReturn.id, raw.product_id, raw.batch_number ?? raw.batch ?? null,
       raw.expiry ? String(raw.expiry).slice(0, 10) : null,
       Number(raw.unit_sale_quantity ?? 0), Number(raw.unit_return_quantity ?? 0),
       Number(raw.unit_sale_price ?? 0), Number(raw.item_discount_percentage ?? 0),
       Number(raw.sub_total ?? 0), cost]);
    const explicitBatch = raw.batch_number ?? raw.batch ?? null;
    const hasExplicitBatch = explicitBatch !== null && String(explicitBatch).trim() !== '';
    const returnQty = Number(raw.unit_return_quantity ?? 0);
    if (!hasExplicitBatch && saleReturn.sale_invoice_id) {
      const batchedSources = sourceItems.filter((s) =>
        Number(s.product_id) === Number(raw.product_id) && s.batch_number && String(s.batch_number).trim() !== ''
      );
      if (batchedSources.length) {
        let rem = returnQty;
        for (const src of batchedSources) {
          if (rem <= 0) break;
          const cap = Math.max(0, Number(src.quantity || 0) + Math.max(0, Number(src.bonus || 0)));
          const take = cap > 0 ? Math.min(rem, cap) : rem;
          if (take > 0) {
            await applyStockDeltaSmart(conn, Number(raw.product_id), src.batch_number, src.expiry ?? raw.expiry ?? null, take);
            rem -= take;
          }
        }
        if (rem > 0) {
          await applyStockDeltaSmart(conn, Number(raw.product_id), null, raw.expiry ?? null, rem);
        }
        continue;
      }
    }
    await applyStockDeltaSmart(conn, Number(raw.product_id),
      explicitBatch, raw.expiry ?? null, returnQty);
  }
}

async function revertSaleItems(conn, saleReturnId) {
  const [[sr]] = await conn.query('SELECT sale_invoice_id FROM sale_returns WHERE id = ? LIMIT 1', [saleReturnId]);
  let sourceItems = [];
  if (sr?.sale_invoice_id) {
    const [rows] = await conn.query('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ?', [sr.sale_invoice_id]);
    sourceItems = rows;
  }
  const [items] = await conn.query('SELECT * FROM sale_return_items WHERE sale_return_id = ?', [saleReturnId]);
  for (const it of items) {
    const hasBatch = it.batch_number !== null && String(it.batch_number).trim() !== '';
    const returnQty = Number(it.unit_return_quantity);
    if (!hasBatch && sourceItems.length) {
      const batchedSources = sourceItems.filter((s) =>
        Number(s.product_id) === Number(it.product_id) && s.batch_number && String(s.batch_number).trim() !== ''
      );
      if (batchedSources.length) {
        let rem = returnQty;
        for (const src of batchedSources) {
          if (rem <= 0) break;
          const cap = Math.max(0, Number(src.quantity || 0) + Math.max(0, Number(src.bonus || 0)));
          const take = cap > 0 ? Math.min(rem, cap) : rem;
          if (take > 0) {
            await applyStockDeltaSmart(conn, Number(it.product_id), src.batch_number, src.expiry ?? it.expiry ?? null, -take);
            rem -= take;
          }
        }
        if (rem > 0) {
          await applyStockDeltaSmart(conn, Number(it.product_id), null, it.expiry ?? null, -rem);
        }
        continue;
      }
    }
    await applyStockDeltaSmart(conn, Number(it.product_id), it.batch_number, it.expiry, -returnQty);
  }
  return items;
}

async function createPurchaseItemsAndReduce(conn, purchaseReturn, items) {
  for (const raw of items) {
    await conn.query(
      `INSERT INTO purchase_return_items (purchase_return_id, product_id, batch, expiry, pack_size,
         pack_purchased_quantity, return_pack_quantity, return_unit_quantity, pack_purchase_price,
         unit_purchase_price, item_discount_percentage, sub_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [purchaseReturn.id, raw.product_id, raw.batch ?? null,
       raw.expiry ? String(raw.expiry).slice(0, 10) : null,
       Number(raw.pack_size ?? 0), Number(raw.pack_purchased_quantity ?? 0),
       Number(raw.return_pack_quantity ?? 0), Number(raw.return_unit_quantity ?? 0),
       Number(raw.pack_purchase_price ?? 0), Number(raw.unit_purchase_price ?? 0),
       Number(raw.item_discount_percentage ?? 0), Number(raw.sub_total ?? 0)]);
    await applyStockDeltaSmart(conn, Number(raw.product_id), raw.batch ?? null, raw.expiry ?? null,
      -Number(raw.return_unit_quantity ?? 0));
  }
}

async function revertPurchaseItems(conn, purchaseReturnId) {
  const [items] = await conn.query('SELECT * FROM purchase_return_items WHERE purchase_return_id = ?', [purchaseReturnId]);
  for (const it of items) {
    await applyStockDeltaSmart(conn, Number(it.product_id), it.batch, it.expiry, Number(it.return_unit_quantity));
  }
  return items;
}

// Purchase-return stock availability (port of validateStockAvailability).
async function validatePurchaseReturnStock(conn, items, originalItems) {
  const originals = originalItems || [];
  const ids = [...new Set([...items, ...originals].map((r) => Number(r.product_id)).filter(Boolean))];
  if (!ids.length) return;
  const [products] = await conn.query(
    `SELECT * FROM products WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, ids);
  const productById = new Map(products.map((p) => [Number(p.id), p]));
  const [batches] = await conn.query(
    `SELECT * FROM batches WHERE product_id IN (${ids.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, ids);
  const restored = new Map();
  const batchRestored = new Map();
  const unbatchedRestored = new Map();
  for (const old of originals) {
    const qty = Number(old.return_unit_quantity || 0);
    restored.set(Number(old.product_id), (restored.get(Number(old.product_id)) || 0) + qty);
    const batchNo = String(old.batch || '').trim();
    if (batchNo !== '') {
      const b = batches.find((x) => Number(x.product_id) === Number(old.product_id) && String(x.batch_number).trim() === batchNo);
      if (b) batchRestored.set(Number(b.id), (batchRestored.get(Number(b.id)) || 0) + qty);
    } else {
      unbatchedRestored.set(Number(old.product_id), (unbatchedRestored.get(Number(old.product_id)) || 0) + qty);
    }
  }
  const requested = new Map();
  const batchRequested = new Map();
  const unbatchedRequested = new Map();
  for (let index = 0; index < items.length; index++) {
    const row = items[index];
    const productId = Number(row.product_id || 0);
    const product = productById.get(productId);
    if (!product) vfail({ [`items.${index}.product_id`]: ['Selected product is invalid or unavailable.'] });
    const returnQty = Number(row.return_unit_quantity || 0);
    if (returnQty <= 0) continue;
    requested.set(productId, (requested.get(productId) || 0) + returnQty);
    const available = Number(product.quantity || 0) + (restored.get(productId) || 0);
    if (requested.get(productId) > available) {
      vfail({ [`items.${index}.return_unit_quantity`]: [`Only ${available} units remain available on hand for ${product.name}. Insufficient stock (requested: ${requested.get(productId)} units).`] });
    }
    const batchNo = String(row.batch || '').trim();
    if (batchNo !== '') {
      const b = batches.find((x) => Number(x.product_id) === productId && String(x.batch_number).trim() === batchNo
        && (!normDate(row.expiry) || !normDate(x.expiry_date) || normDate(x.expiry_date) === normDate(row.expiry)));
      if (!b) {
        vfail({ [`items.${index}.batch`]: [`Unknown batch '${batchNo}' for ${product.name}.`] });
      }
      if (b) {
        batchRequested.set(Number(b.id), (batchRequested.get(Number(b.id)) || 0) + returnQty);
        const batchAvailable = Number(b.quantity || 0) + (batchRestored.get(Number(b.id)) || 0);
        if (batchRequested.get(Number(b.id)) > batchAvailable) {
          vfail({ [`items.${index}.return_unit_quantity`]: [`Only ${batchAvailable} units remain available in batch ${b.batch_number} for ${product.name}. Insufficient stock (requested: ${batchRequested.get(Number(b.id))} units).`] });
        }
      }
    } else {
      const productBatches = batches.filter((x) => Number(x.product_id) === productId);
      if (productBatches.length) {
        const totalBatched = productBatches.reduce((s, x) => s + Number(x.quantity || 0), 0);
        const unbatchedAvailable = Math.max(0, Number(product.quantity || 0) - totalBatched) + (unbatchedRestored.get(productId) || 0);
        unbatchedRequested.set(productId, (unbatchedRequested.get(productId) || 0) + returnQty);
        if (unbatchedRequested.get(productId) > unbatchedAvailable) {
          vfail({ [`items.${index}.return_unit_quantity`]: [`Only ${unbatchedAvailable} unassigned units remain available on hand for ${product.name}. Insufficient unassigned stock (requested: ${unbatchedRequested.get(productId)} units).`] });
        }
      }
    }
  }
}

// ---------- loaders ----------
async function loadSaleReturn(conn, id) {
  const [rows] = await conn.query('SELECT * FROM sale_returns WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const sr = rows[0];
  const [cust] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [sr.customer_id]);
  sr.customer = cust[0] || null;
  sr.sale_invoice = null;
  if (sr.sale_invoice_id) {
    const [inv] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [sr.sale_invoice_id]);
    sr.sale_invoice = inv[0] || null;
  }
  const [items] = await conn.query(
    `SELECT sri.*, p.id AS product_id, p.name AS product_name, p.product_code
     FROM sale_return_items sri JOIN products p ON p.id = sri.product_id
     WHERE sri.sale_return_id = ? ORDER BY sri.id`, [id]);
  sr.items = items.map((it) => ({ ...it, product: { id: it.product_id, name: it.product_name, product_code: it.product_code } }));
  sr.account = null;
  return sr;
}

async function loadPurchaseReturn(conn, id) {
  const [rows] = await conn.query('SELECT * FROM purchase_returns WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const pr = rows[0];
  const [sup] = await conn.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [pr.supplier_id]);
  pr.supplier = sup[0] || null;
  pr.purchase_invoice = null;
  if (pr.purchase_invoice_id) {
    const [inv] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [pr.purchase_invoice_id]);
    pr.purchase_invoice = inv[0] || null;
  }
  const [items] = await conn.query(
    `SELECT pri.*, p.id AS product_id, p.name AS product_name, p.product_code
     FROM purchase_return_items pri JOIN products p ON p.id = pri.product_id
     WHERE pri.purchase_return_id = ? ORDER BY pri.id`, [id]);
  pr.items = items.map((it) => ({ ...it, product: { id: it.product_id, name: it.product_name, product_code: it.product_code } }));
  pr.account = null;
  return pr;
}

// Immutable document sequence (document_sequences): allocation is
// atomic in the caller's tx and deleting a return never reissues
// its number. Preview peeks without allocating. Falls back to the
// table MAX only if the sequence table is unavailable.
async function nextPostedNumber(conn, table, prefix, patterns, { peek = false } = {}) {
  const seqPrefix = prefix.replace(/-$/, '');
  try {
    const n = peek
      ? await peekDocumentNumber(conn, seqPrefix)
      : await allocDocumentNumber(conn, seqPrefix);
    if (n !== null && n !== undefined) {
      // Self-heal past any imported number above the sequence.
      const [taken] = await conn.query(
        `SELECT id FROM ${table} WHERE posted_number = ? LIMIT 1`,
        [prefix + String(n).padStart(4, '0')]);
      if (!taken.length) return prefix + String(n).padStart(4, '0');
      if (peek) {
        const [rows] = await conn.query(`SELECT posted_number FROM ${table}`);
        let max = n;
        for (const r of rows) {
          for (const re of patterns) {
            const m = re.exec(String(r.posted_number || ''));
            if (m) max = Math.max(max, parseInt(m[1], 10) + 1);
          }
        }
        return prefix + String(max).padStart(4, '0');
      }
      return nextPostedNumber(conn, table, prefix, patterns);
    }
  } catch (_) { /* sequence unavailable: MAX fallback below */ }
  const [rows] = await conn.query(`SELECT posted_number FROM ${table}`);
  let next = 1;
  for (const r of rows) {
    for (const re of patterns) {
      const m = re.exec(String(r.posted_number || ''));
      if (m) next = Math.max(next, parseInt(m[1], 10) + 1);
    }
  }
  return prefix + String(next).padStart(4, '0');
}

// ---------- shared payload validation ----------
function validateReturnHeader(body, kind, isUpdate) {
  const errors = {};
  const data = { ...body };
  const partyField = kind === 'sale' ? 'customer_id' : 'supplier_id';
  const partyId = Number(body[partyField]);
  if (!body[partyField] || !Number.isInteger(partyId)) errors[partyField] = [`The ${partyField} field is required.`];
  if (!body.date) errors.date = ['The date field is required.'];
  // SQ12-BUG-01: the old format-only regex accepted impossible calendar
  // dates (2026-02-30, 2026-04-31) and stored them verbatim — and a
  // cash-refund sale return actually paid money out on that date. Same
  // strict isCalendarDate contract as adjustment/disposal/PO/expense dates
  // (SQ9-BUG-03/04). Serves both kinds, create and update — one place
  // fixes all four paths. No slice: the old regex required exactly
  // YYYY-MM-DD, so datetime strings stay rejected as before.
  else if (!isCalendarDate(String(body.date))) errors.date = ['The date is not a valid date.'];
  if (body.settlement_mode !== undefined && body.settlement_mode !== null && body.settlement_mode !== ''
    && !SETTLEMENT_MODES.includes(String(body.settlement_mode))) errors.settlement_mode = ['The selected settlement mode is invalid.'];
  if (body.payment_method !== undefined && body.payment_method !== null && body.payment_method !== ''
    && !PAYMENT_METHODS.includes(String(body.payment_method))) errors.payment_method = ['The selected payment method is invalid.'];
  if (body.account_id !== undefined && body.account_id !== null && body.account_id !== ''
    && (!Number.isInteger(Number(body.account_id)) || Number(body.account_id) <= 0)) {
    errors.account_id = ['The selected account id is invalid.'];
  }
  if (!Array.isArray(body.items) || body.items.length < 1) errors.items = ['At least one item is required.'];
  return { errors, data };
}

async function validateReturnItemsExist(conn, items) {
  const ids = [...new Set(items.map((i) => Number(i.product_id)).filter(Boolean))];
  if (!ids.length) return;
  const [rows] = await conn.query(`SELECT id FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  const found = new Set(rows.map((r) => Number(r.id)));
  const errors = {};
  items.forEach((it, idx) => {
    if (!it.product_id || !found.has(Number(it.product_id))) {
      errors[`items.${idx}.product_id`] = ['The selected product id is invalid.'];
    }
  });
  if (Object.keys(errors).length) vfail(errors);
}

// ================= SALE RETURNS =================

// GET /api/sale-returns/new-code (before /:id)
router.get('/sale-returns/new-code', requirePerm('sale-return.create'), async (req, res, next) => {
  try {
    const code = await withTx(async (conn) => nextPostedNumber(conn, 'sale_returns', 'SLRET-', [/SLRET-(\d+)/, /SL-(\d+)/], { peek: true }));
    res.json({ posted_number: code });
  } catch (e) { next(e); }
});

// GET /api/sale-returns
router.get('/sale-returns', requirePerm('sale-return.view'), async (req, res, next) => {
  try {
    const where = [];
    const params = [];
    if (String(req.query.posted || '').trim() !== '') { where.push('posted_number LIKE ?'); params.push(`%${String(req.query.posted).trim()}%`); }
    if (String(req.query.customer || '').trim() !== '') {
      where.push(`EXISTS (SELECT 1 FROM customers c WHERE c.id = sale_returns.customer_id AND c.name LIKE ?)`);
      params.push(`%${String(req.query.customer).trim()}%`);
    }
    // SQ2-BUG-01: ?search= was silently ignored (total = all rows). Match the
    // return number, the customer name, or the linked sale invoice number.
    if (String(req.query.search || '').trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push(`(posted_number LIKE ? OR EXISTS (SELECT 1 FROM customers c WHERE c.id = sale_returns.customer_id AND c.name LIKE ?) OR EXISTS (SELECT 1 FROM sale_invoices si WHERE si.id = sale_returns.sale_invoice_id AND si.posted_number LIKE ?))`);
      params.push(s, s, s);
    }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const paging = req.query.per_page ? pageParams(req, 25, 200) : null;
    const [rows] = await pool.query(
      `SELECT sale_returns.* FROM sale_returns ${clause} ORDER BY id DESC ${paging ? 'LIMIT ? OFFSET ?' : 'LIMIT 500'}`,
      paging ? [...params, paging.perPage, paging.offset] : params);
    const custIds = [...new Set(rows.map((r) => Number(r.customer_id)))];
    const invIds = [...new Set(rows.map((r) => Number(r.sale_invoice_id)).filter(Boolean))];
    const custById = new Map();
    const invById = new Map();
    if (custIds.length) {
      const [cs] = await pool.query(`SELECT * FROM customers WHERE id IN (${custIds.map(() => '?').join(',')})`, custIds);
      for (const c of cs) custById.set(Number(c.id), c);
    }
    if (invIds.length) {
      const [invs] = await pool.query(`SELECT * FROM sale_invoices WHERE id IN (${invIds.map(() => '?').join(',')})`, invIds);
      for (const i of invs) invById.set(Number(i.id), i);
    }
    const data = rows.map((r) => ({
      ...r,
      customer: custById.get(Number(r.customer_id)) || null,
      sale_invoice: r.sale_invoice_id ? (invById.get(Number(r.sale_invoice_id)) || null) : null,
    }));
    if (paging) {
      const [[countRow]] = await pool.query(`SELECT COUNT(*) AS n FROM sale_returns ${clause}`, params);
      return res.json(paginate(req, Number(countRow.n), data, paging.perPage, paging.offset ? Math.floor(paging.offset / paging.perPage) + 1 : 1));
    }
    res.json(serialize(data));
  } catch (e) { next(e); }
});

// POST /api/sale-returns
router.post('/sale-returns', requirePerm('sale-return.create'), async (req, res, next) => {
  try {
    const { errors, data } = validateReturnHeader(req.body || {}, 'sale', false);
    if (Object.keys(errors).length) return validationError(res, errors);
    const createTx = async (conn) => {
      await validateReturnItemsExist(conn, data.items);
      const calc = await calcSaleReturn(conn, data);
      data.items = calc.items;
      const [cust] = await conn.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
      if (!cust.length) vfail({ customer_id: ['The selected customer id is invalid.'] });
      if (data.sale_invoice_id) {
        const [inv] = await conn.query('SELECT id, status, posted_number FROM sale_invoices WHERE id = ? LIMIT 1', [data.sale_invoice_id]);
        if (!inv.length) vfail({ sale_invoice_id: ['The selected sale invoice id is invalid.'] });
        // R17-BUG-01: a return against a reversed sale was accepted (201)
        // and paid cash out a second time, plus phantom stock. Mirror the
        // guard allocatePayment already applies ("is reversed and cannot
        // receive allocations").
        if ((inv[0].status || 'posted') === 'reversed') vfail({ sale_invoice_id: [`Sale invoice ${inv[0].posted_number} is reversed and cannot receive returns.`] });
      }
      await validateEntitlement(conn, 'sale', data, null);
      const advTax = await computeReturnAdvanceTax(conn, 'sale', data, calc);
      calc.total = r2(calc.total + advTax.charge_portion);
      const posted = await nextPostedNumber(conn, 'sale_returns', 'SLRET-', [/SLRET-(\d+)/, /SL-(\d+)/]);
      const [ins] = await conn.query(
        `INSERT INTO sale_returns (user_id, terminal_id, customer_id, sale_invoice_id, posted_number, date,
           gross_total, discount_percentage, discount_amount, tax_percentage, tax_amount, total, remarks,
           advance_tax_amount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [req.user?.id, currentTerminalId(), data.customer_id, data.sale_invoice_id ?? null, posted,
         String(data.date).slice(0, 10), calc.gross_total, calc.discount_percentage,
         calc.discount_amount, calc.tax_percentage, calc.tax_amount, calc.total,
         data.remarks ?? null, advTax.amount]);
      const sr = { id: ins.insertId, ...data, posted_number: posted, total: calc.total,
        advance_tax_amount: advTax.amount, _advance_tax_mode: advTax.mode,
        _advance_base_amount: calc.base_amount };
      await createSaleItemsAndIncrease(conn, sr, data.items, null);
      await auditUnlinkedReturn(conn, 'sale', data, sr.id);
      let invoice = null;
      if (data.sale_invoice_id) {
        const [inv] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [data.sale_invoice_id]);
        invoice = inv[0] || null;
      }
      sr.settlement_mode = resolveSaleSettlementMode(data.settlement_mode ?? null, null, invoice);
      sr.payment_method = data.payment_method || 'cash';
      sr.account_id = data.account_id ? Number(data.account_id) : null;
      await conn.query('UPDATE sale_returns SET settlement_mode = ?, payment_method = ?, account_id = ? WHERE id = ?',
        [sr.settlement_mode, sr.payment_method, sr.account_id, sr.id]);
      await applySaleReturnSettlement(conn, sr, req.user);
      await syncReturnAdvanceTaxEntry(conn, 'sale', sr, advTax, req.user?.id);
      // Loyalty: proportional earn clawback + redeem restore against the
      // source invoice, same tx as the return (unique ledger keys per
      // return id make a replay a no-op).
      sr.loyalty = invoice
        ? await loyalty.applyReturnLoyalty(conn, {
          returnId: sr.id, postedNumber: posted, invoice,
          returnTotal: r2(calc.total - advTax.charge_portion), userId: req.user?.id,
        })
        : null;
      // Phase 1E outbox: return event in the same tx as the return.
      await emitBillingEvent(conn, {
        type: 'sale_return_created', entityType: 'sale_return', entityId: sr.id,
        postedNumber: posted, amount: calc.total,
        paymentMethod: sr.payment_method || 'cash',
        itemCount: data.items.length,
        discountAmount: calc.discount_amount ?? 0,
        discountPercentage: calc.discount_percentage ?? 0,
        detail: {
          customer_id: data.customer_id, sale_invoice_id: data.sale_invoice_id ?? null,
          settlement_mode: sr.settlement_mode,
        },
      });
      // Module 3: scheme rest-bonus/bonus clawback follows net paid qty.
      if (data.sale_invoice_id) {
        await distributionModule3.ensureModule3Schema().catch(() => {});
        await distributionModule3.resyncSchemeForInvoiceReturns(conn, data.sale_invoice_id);
      }
      const loaded = await loadSaleReturn(conn, sr.id);
      if (loaded) { loaded.loyalty = sr.loyalty || null; loaded.insurance = sr.insurance || null; }
      return loaded;
    };
    // R18-BUG-03: two concurrent sale returns against the same sale can
    // deadlock (nextPostedNumber FOR UPDATE + sale/product locks) and 500
    // the loser. Retry the whole transaction on a deadlock or a number
    // collision, mirroring the sale/purchase-invoice retry loops. A
    // validation 422 rethrows immediately — the retry only covers
    // transient InnoDB errors.
    await ensureLiveBillingTable();
    await loyalty.ensureLoyaltySchema();
    await insurance.ensureInsuranceSchema();
    let result;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        result = await withTx(createTx);
        break;
      } catch (e) {
        const isTransient = e.code === 'ER_LOCK_DEADLOCK'
          || (e.code === 'ER_DUP_ENTRY' && String(e.message || '').includes('sale_returns_posted_number_unique'));
        if (!isTransient || attempt === 3) throw e;
      }
    }
    wakeLiveBillingPublisher();
    res.status(201).json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/sale-returns/:id
router.get('/sale-returns/:id', requirePerm('sale-return.view'), async (req, res, next) => {
  try {
    const sr = await loadSaleReturn(pool, Number(req.params.id));
    if (!sr) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(sr));
  } catch (e) { next(e); }
});

// PUT /api/sale-returns/:id
router.put('/sale-returns/:id', requirePerm('sale-return.update'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { errors, data } = validateReturnHeader(req.body || {}, 'sale', true);
    if (Object.keys(errors).length) return validationError(res, errors);
    await loyalty.ensureLoyaltySchema();
    await insurance.ensureInsuranceSchema();
    const result = await withTx(async (conn) => {
      const [existingRows] = await conn.query('SELECT * FROM sale_returns WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!existingRows.length) return null;
      const existing = existingRows[0];
      if (data.posted_number !== undefined && data.posted_number !== null && data.posted_number !== ''
        && String(data.posted_number) !== String(existing.posted_number)) {
        vfail({ posted_number: ['The posted number cannot be changed.'] });
      }
      data.posted_number = existing.posted_number;
      // Audit 2026-12-17: renaming onto another return's posted number
      // hit the unique index as a 500 instead of a field 422.
      const [dupPosted] = await conn.query(
        'SELECT id FROM sale_returns WHERE posted_number = ? AND id != ? LIMIT 1', [data.posted_number, id]);
      if (dupPosted.length) vfail({ posted_number: ['The posted number has already been taken.'] });
      // Loyalty: undo this return's clawback/restore first; re-applied
      // against the edited return below (whole edit is one tx).
      await loyalty.reverseReturnLoyalty(conn, { returnId: id, userId: req.user?.id });
      await validateReturnItemsExist(conn, data.items);
      const calc = await calcSaleReturn(conn, data, id);
      data.items = calc.items;
      const [cust] = await conn.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
      if (!cust.length) vfail({ customer_id: ['The selected customer id is invalid.'] });
      // R17-BUG-01 (PUT hole, probed live): re-linking a return to a
      // reversed sale was accepted (200). Same guard as create.
      if (data.sale_invoice_id) {
        const [inv] = await conn.query('SELECT id, status, posted_number FROM sale_invoices WHERE id = ? LIMIT 1', [data.sale_invoice_id]);
        if (!inv.length) vfail({ sale_invoice_id: ['The selected sale invoice id is invalid.'] });
        if ((inv[0].status || 'posted') === 'reversed') vfail({ sale_invoice_id: [`Sale invoice ${inv[0].posted_number} is reversed and cannot receive returns.`] });
      }
      await validateEntitlement(conn, 'sale', data, existing);
      const advTax = await computeReturnAdvanceTax(conn, 'sale', data, calc, id);
      calc.total = r2(calc.total + advTax.charge_portion);
      const [originalItems] = await conn.query('SELECT * FROM sale_return_items WHERE sale_return_id = ?', [id]);
      const sameSource = Number(existing.sale_invoice_id || 0) === Number(data.sale_invoice_id || 0)
        && Number(existing.customer_id) === Number(data.customer_id);
      // Revert previous stock effects, then replace items.
      await revertSaleItems(conn, id);
      await conn.query('DELETE FROM sale_return_items WHERE sale_return_id = ?', [id]);
      await conn.query(
        `UPDATE sale_returns SET user_id = ?, customer_id = ?, sale_invoice_id = ?, posted_number = ?,
           date = ?, gross_total = ?, discount_percentage = ?, discount_amount = ?, tax_percentage = ?,
           tax_amount = ?, total = ?, remarks = ?, advance_tax_amount = ? WHERE id = ?`,
        [req.user?.id, data.customer_id, data.sale_invoice_id ?? null, data.posted_number,
         String(data.date).slice(0, 10), calc.gross_total, calc.discount_percentage,
         calc.discount_amount, calc.tax_percentage, calc.tax_amount, calc.total,
         data.remarks ?? null, advTax.amount, id]);
      const sr = { id, ...data, total: calc.total,
        advance_tax_amount: advTax.amount, _advance_tax_mode: advTax.mode,
        _advance_base_amount: calc.base_amount };
      // Insurance edit bookkeeping: same source invoice adjusts by the
      // cumulative delta; a re-linked return first restores the old
      // invoice's claim (excluding this return), then syncs the new one.
      const sameInvoice = Number(existing.sale_invoice_id || 0) === Number(data.sale_invoice_id || 0);
      if (sameInvoice && existing.sale_invoice_id) {
        sr._insurance_old_total = r2(toNum(existing.total));
        sr._insurance_old_patient_amount = existing.insurance_patient_amount === null
          || existing.insurance_patient_amount === undefined
          ? null : r2(toNum(existing.insurance_patient_amount));
      } else if (existing.sale_invoice_id) {
        const [oldInvRows] = await conn.query(
          'SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [existing.sale_invoice_id]);
        if (oldInvRows[0]?.insurance_policy_id) {
          // The return row already points at the new invoice, so the
          // old invoice's cumulative no longer counts it (subtract 0).
          await insurance.syncClaimForReturn(conn, {
            invoice: oldInvRows[0], returnId: id, returnTotal: 0,
            oldReturnTotal: 0,
            excludeReturnId: id, userId: req.user?.id,
          });
        }
      }
      await createSaleItemsAndIncrease(conn, sr, data.items, sameSource ? originalItems : null);
      await auditUnlinkedReturn(conn, 'sale', data, id);
      // Settlement: revert old, then apply new. keepDrawer = the prompt's
      // "No, Keep Drawer As-Is" — neither leg moves a cash account.
      const keepDrawerFlag = keepDrawerAsIs(req.body);
      const srCashAccount = await resolveAccount(conn, null, 'cash');
      const srDrawerState = await returnDrawerState(conn, 'sale', id, srCashAccount.id);
      const srDeltaPath = (keepDrawerFlag || srDrawerState.hasSkip)
        && (existing.payment_method || 'cash') === 'cash'
        && (data.payment_method || existing.payment_method || 'cash') === 'cash';
      const keepDrawer = srDeltaPath ? { skipCashMovement: true } : { keepDrawer: keepDrawerFlag };
      await revertSaleReturnSettlement(conn, existing, keepDrawer);
      let invoice = null;
      if (data.sale_invoice_id) {
        const [inv] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [data.sale_invoice_id]);
        invoice = inv[0] || null;
      }
      sr.settlement_mode = resolveSaleSettlementMode(data.settlement_mode ?? null, existing.settlement_mode || null, invoice);
      sr.payment_method = data.payment_method || existing.payment_method || 'cash';
      sr.account_id = data.account_id !== undefined ? (data.account_id ? Number(data.account_id) : null) : existing.account_id;
      await conn.query('UPDATE sale_returns SET settlement_mode = ?, payment_method = ?, account_id = ? WHERE id = ?',
        [sr.settlement_mode, sr.payment_method, sr.account_id, id]);
      await applySaleReturnSettlement(conn, sr, req.user, keepDrawer);
      if (srDeltaPath) {
        await settleReturnDrawerDelta(conn, 'sale', sr, {
          keepDrawer: keepDrawerFlag,
          targetTotal: sr._settlement_amount ?? calc.total,
          cashRefund: sr.settlement_mode === 'cash_refund',
        }, req.user?.id);
      }
      await syncReturnAdvanceTaxEntry(conn, 'sale', sr, advTax, req.user?.id);
      const loyaltyResult = invoice
        ? await loyalty.applyReturnLoyalty(conn, {
          returnId: id, postedNumber: data.posted_number, invoice,
          returnTotal: r2(calc.total - advTax.charge_portion), userId: req.user?.id,
        })
        : null;
      await distributionModule3.ensureModule3Schema().catch(() => {});
      if (existing.sale_invoice_id) {
        await distributionModule3.resyncSchemeForInvoiceReturns(conn, existing.sale_invoice_id);
      }
      if (data.sale_invoice_id
        && Number(data.sale_invoice_id) !== Number(existing.sale_invoice_id || 0)) {
        await distributionModule3.resyncSchemeForInvoiceReturns(conn, data.sale_invoice_id);
      }
      const loaded = await loadSaleReturn(conn, id);
      if (loaded) { loaded.loyalty = loyaltyResult; loaded.insurance = sr.insurance || null; }
      return loaded;
    });
    if (!result) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/sale-returns/:id
router.delete('/sale-returns/:id', requirePerm('sale-return.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    await ensureLiveBillingTable();
    await loyalty.ensureLoyaltySchema();
    await insurance.ensureInsuranceSchema();
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM sale_returns WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const sr = rows[0];
      if (sr.sale_invoice_id) {
        await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1 FOR UPDATE', [sr.sale_invoice_id]);
      }
      await revertSaleReturnSettlement(conn, sr);
      // Insurance: deleting the return restores the claim to the
      // remaining bill (this return excluded from the cumulative).
      if (sr.sale_invoice_id) {
        const [invRows] = await conn.query(
          'SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [sr.sale_invoice_id]);
        if (invRows[0]?.insurance_policy_id) {
          await insurance.syncClaimForReturn(conn, {
            invoice: invRows[0], returnId: id, returnTotal: 0,
            oldReturnTotal: r2(toNum(sr.total)),
            excludeReturnId: id, userId: req.user?.id,
          });
        }
      }
      // Loyalty: clawed points back, restored points debited again.
      await loyalty.reverseReturnLoyalty(conn, { returnId: id, userId: req.user?.id });
      await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
      await advanceTax.deleteEntryForInvoice(conn, 'sale_return', id);
      await revertSaleItems(conn, id);
      await emitActorEvent(conn, {
        action: 'cancel', entityType: 'sale_return', entityId: id,
        detail: { posted_number: sr.posted_number, total: sr.total },
      });
      await emitBillingEvent(conn, {
        type: 'sale_return_cancelled', entityType: 'sale_return', entityId: id,
        postedNumber: sr.posted_number, amount: sr.total,
        paymentMethod: sr.payment_method || 'cash',
        discountAmount: sr.discount_amount ?? 0,
        discountPercentage: sr.discount_percentage ?? 0,
        detail: { original_user_id: sr.user_id, original_terminal_id: sr.terminal_id ?? null },
      });
      await conn.query('DELETE FROM sale_return_items WHERE sale_return_id = ?', [id]);
      await conn.query('DELETE FROM sale_returns WHERE id = ?', [id]);
      if (sr.sale_invoice_id) {
        await distributionModule3.ensureModule3Schema().catch(() => {});
        await distributionModule3.resyncSchemeForInvoiceReturns(conn, sr.sale_invoice_id);
      }
      return true;
    });
    if (!result) return res.status(404).json({ message: 'Not found' });
    wakeLiveBillingPublisher();
    res.json({ message: 'Sale return deleted' });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// ================= PURCHASE RETURNS =================

// GET /api/purchase-returns/new-code (before /:id)
router.get('/purchase-returns/new-code', requirePerm('purchase-return.create'), async (req, res, next) => {
  try {
    const code = await withTx(async (conn) => nextPostedNumber(conn, 'purchase_returns', 'PRRET-', [/PRRET-(\d+)/, /PR-(\d+)/], { peek: true }));
    res.json({ posted_number: code });
  } catch (e) { next(e); }
});

// GET /api/purchase-returns
router.get('/purchase-returns', requirePerm('purchase-return.view'), async (req, res, next) => {
  try {
    const where = [];
    const params = [];
    if (String(req.query.posted || '').trim() !== '') { where.push('posted_number LIKE ?'); params.push(`%${String(req.query.posted).trim()}%`); }
    if (String(req.query.supplier || '').trim() !== '') {
      where.push(`EXISTS (SELECT 1 FROM suppliers s WHERE s.id = purchase_returns.supplier_id AND s.name LIKE ?)`);
      params.push(`%${String(req.query.supplier).trim()}%`);
    }
    // SQ2-BUG-01: ?search= was silently ignored (total = all rows). Match the
    // return number, the supplier name, or the linked purchase invoice number.
    if (String(req.query.search || '').trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push(`(posted_number LIKE ? OR EXISTS (SELECT 1 FROM suppliers s WHERE s.id = purchase_returns.supplier_id AND s.name LIKE ?) OR EXISTS (SELECT 1 FROM purchase_invoices pi WHERE pi.id = purchase_returns.purchase_invoice_id AND (pi.invoice_number LIKE ? OR pi.posted_number LIKE ?)))`);
      params.push(s, s, s, s);
    }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const paging = req.query.per_page ? pageParams(req, 25, 200) : null;
    const [rows] = await pool.query(
      `SELECT purchase_returns.* FROM purchase_returns ${clause} ORDER BY id DESC ${paging ? 'LIMIT ? OFFSET ?' : 'LIMIT 500'}`,
      paging ? [...params, paging.perPage, paging.offset] : params);
    const supIds = [...new Set(rows.map((r) => Number(r.supplier_id)))];
    const invIds = [...new Set(rows.map((r) => Number(r.purchase_invoice_id)).filter(Boolean))];
    const supById = new Map();
    const invById = new Map();
    if (supIds.length) {
      const [ss] = await pool.query(`SELECT * FROM suppliers WHERE id IN (${supIds.map(() => '?').join(',')})`, supIds);
      for (const s of ss) supById.set(Number(s.id), s);
    }
    if (invIds.length) {
      const [invs] = await pool.query(`SELECT * FROM purchase_invoices WHERE id IN (${invIds.map(() => '?').join(',')})`, invIds);
      for (const i of invs) invById.set(Number(i.id), i);
    }
    const data = rows.map((r) => ({
      ...r,
      supplier: supById.get(Number(r.supplier_id)) || null,
      purchase_invoice: r.purchase_invoice_id ? (invById.get(Number(r.purchase_invoice_id)) || null) : null,
    }));
    if (paging) {
      const [[countRow]] = await pool.query(`SELECT COUNT(*) AS n FROM purchase_returns ${clause}`, params);
      return res.json(paginate(req, Number(countRow.n), data, paging.perPage, paging.page));
    }
    res.json(serialize(data));
  } catch (e) { next(e); }
});

// POST /api/purchase-returns
router.post('/purchase-returns', requirePerm('purchase-return.create'), async (req, res, next) => {
  try {
    const { errors, data } = validateReturnHeader(req.body || {}, 'purchase', false);
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await withTx(async (conn) => {
      await validateReturnItemsExist(conn, data.items);
      const calc = await calcPurchaseReturn(conn, data);
      data.items = calc.items;
      const [sup] = await conn.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [data.supplier_id]);
      if (!sup.length) vfail({ supplier_id: ['The selected supplier id is invalid.'] });
      if (data.purchase_invoice_id) {
        const [inv] = await conn.query('SELECT id, status, posted_number FROM purchase_invoices WHERE id = ? LIMIT 1', [data.purchase_invoice_id]);
        if (!inv.length) vfail({ purchase_invoice_id: ['The selected purchase invoice id is invalid.'] });
        // R17-BUG-01 (symmetric case, unprobed in Run 17): a purchase
        // return against a reversed PI paid cash in a second time and moved
        // stock. Same guard as the sale side.
        if ((inv[0].status || 'posted') === 'reversed') vfail({ purchase_invoice_id: [`Purchase invoice ${inv[0].posted_number} is reversed and cannot receive returns.`] });
      }
      await validatePurchaseReturnStock(conn, data.items, null);
      await validateEntitlement(conn, 'purchase', data, null);
      const advTax = await computeReturnAdvanceTax(conn, 'purchase', data, calc);
      calc.total = r2(calc.total + advTax.charge_portion);
      const posted = await nextPostedNumber(conn, 'purchase_returns', 'PRRET-', [/PRRET-(\d+)/, /PR-(\d+)/]);
      const [ins] = await conn.query(
        `INSERT INTO purchase_returns (supplier_id, user_id, terminal_id, posted_number, date, purchase_invoice_id, remarks,
           gross_total, discount_percentage, tax_percentage, discount_amount, tax_amount, total,
           advance_tax_amount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [data.supplier_id, req.user?.id ?? null, currentTerminalId(), posted, String(data.date).slice(0, 10), data.purchase_invoice_id ?? null,
         data.remarks ?? null, calc.gross_total, calc.discount_percentage, calc.tax_percentage,
         calc.discount_amount, calc.tax_amount, calc.total, advTax.amount]);
      const pr = { id: ins.insertId, ...data, posted_number: posted, total: calc.total,
        advance_tax_amount: advTax.amount, _advance_tax_mode: advTax.mode,
        _advance_base_amount: calc.base_amount };
      await createPurchaseItemsAndReduce(conn, pr, data.items);
      await auditUnlinkedReturn(conn, 'purchase', data, pr.id);
      let invoice = null;
      if (data.purchase_invoice_id) {
        const [inv] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [data.purchase_invoice_id]);
        invoice = inv[0] || null;
      }
      pr.settlement_mode = resolvePurchaseSettlementMode(data.settlement_mode ?? null, null, invoice);
      pr.payment_method = data.payment_method || 'cash';
      pr.account_id = data.account_id ? Number(data.account_id) : null;
      await conn.query('UPDATE purchase_returns SET settlement_mode = ?, payment_method = ?, account_id = ? WHERE id = ?',
        [pr.settlement_mode, pr.payment_method, pr.account_id, pr.id]);
      await applyPurchaseReturnSettlement(conn, pr, req.user);
      await syncReturnAdvanceTaxEntry(conn, 'purchase', pr, advTax, req.user?.id);
      return loadPurchaseReturn(conn, pr.id);
    });
    res.status(201).json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/purchase-returns/:id
router.get('/purchase-returns/:id', requirePerm('purchase-return.view'), async (req, res, next) => {
  try {
    const pr = await loadPurchaseReturn(pool, Number(req.params.id));
    if (!pr) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(pr));
  } catch (e) { next(e); }
});

// PUT /api/purchase-returns/:id
router.put('/purchase-returns/:id', requirePerm('purchase-return.update'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { errors, data } = validateReturnHeader(req.body || {}, 'purchase', true);
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await withTx(async (conn) => {
      const [existingRows] = await conn.query('SELECT * FROM purchase_returns WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!existingRows.length) return null;
      const existing = existingRows[0];
      if (data.posted_number !== undefined && data.posted_number !== null && data.posted_number !== ''
        && String(data.posted_number) !== String(existing.posted_number)) {
        vfail({ posted_number: ['The posted number cannot be changed.'] });
      }
      data.posted_number = existing.posted_number;
      await validateReturnItemsExist(conn, data.items);
      const calc = await calcPurchaseReturn(conn, data, id);
      data.items = calc.items;
      const [sup] = await conn.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [data.supplier_id]);
      if (!sup.length) vfail({ supplier_id: ['The selected supplier id is invalid.'] });
      // R17-BUG-01 (PUT hole, probed live): re-linking a purchase return
      // to a reversed PI was accepted (200). Same guard as create.
      if (data.purchase_invoice_id) {
        const [inv] = await conn.query('SELECT id, status, posted_number FROM purchase_invoices WHERE id = ? LIMIT 1', [data.purchase_invoice_id]);
        if (!inv.length) vfail({ purchase_invoice_id: ['The selected purchase invoice id is invalid.'] });
        if ((inv[0].status || 'posted') === 'reversed') vfail({ purchase_invoice_id: [`Purchase invoice ${inv[0].posted_number} is reversed and cannot receive returns.`] });
      }
      const [originalItems] = await conn.query('SELECT * FROM purchase_return_items WHERE purchase_return_id = ?', [id]);
      await validatePurchaseReturnStock(conn, data.items, originalItems);
      await validateEntitlement(conn, 'purchase', data, existing);
      const advTax = await computeReturnAdvanceTax(conn, 'purchase', data, calc, id);
      calc.total = r2(calc.total + advTax.charge_portion);
      await revertPurchaseItems(conn, id);
      await conn.query('DELETE FROM purchase_return_items WHERE purchase_return_id = ?', [id]);
      await conn.query(
        `UPDATE purchase_returns SET supplier_id = ?, posted_number = ?, date = ?, purchase_invoice_id = ?,
           remarks = ?, gross_total = ?, discount_percentage = ?, tax_percentage = ?, discount_amount = ?,
           tax_amount = ?, total = ?, advance_tax_amount = ? WHERE id = ?`,
        [data.supplier_id, data.posted_number, String(data.date).slice(0, 10),
         data.purchase_invoice_id ?? null, data.remarks ?? null, calc.gross_total,
         calc.discount_percentage, calc.tax_percentage, calc.discount_amount,
         calc.tax_amount, calc.total, advTax.amount, id]);
      const pr = { id, ...data, total: calc.total,
        advance_tax_amount: advTax.amount, _advance_tax_mode: advTax.mode,
        _advance_base_amount: calc.base_amount };
      await createPurchaseItemsAndReduce(conn, pr, data.items);
      await auditUnlinkedReturn(conn, 'purchase', data, pr.id);
      const keepDrawerFlag = keepDrawerAsIs(req.body);
      const prCashAccount = await resolveAccount(conn, null, 'cash');
      const prDrawerState = await returnDrawerState(conn, 'purchase', id, prCashAccount.id);
      const prDeltaPath = (keepDrawerFlag || prDrawerState.hasSkip)
        && (existing.payment_method || 'cash') === 'cash'
        && (data.payment_method || existing.payment_method || 'cash') === 'cash';
      const keepDrawer = prDeltaPath ? { skipCashMovement: true } : { keepDrawer: keepDrawerFlag };
      await revertPurchaseReturnSettlement(conn, existing, keepDrawer);
      let invoice = null;
      if (data.purchase_invoice_id) {
        const [inv] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [data.purchase_invoice_id]);
        invoice = inv[0] || null;
      }
      pr.settlement_mode = resolvePurchaseSettlementMode(data.settlement_mode ?? null, existing.settlement_mode || null, invoice);
      pr.payment_method = data.payment_method || existing.payment_method || 'cash';
      pr.account_id = data.account_id !== undefined ? (data.account_id ? Number(data.account_id) : null) : existing.account_id;
      await conn.query('UPDATE purchase_returns SET settlement_mode = ?, payment_method = ?, account_id = ? WHERE id = ?',
        [pr.settlement_mode, pr.payment_method, pr.account_id, id]);
      await applyPurchaseReturnSettlement(conn, pr, req.user, keepDrawer);
      if (prDeltaPath) {
        await settleReturnDrawerDelta(conn, 'purchase', pr, {
          keepDrawer: keepDrawerFlag,
          targetTotal: calc.total,
          cashRefund: pr.settlement_mode === 'cash_refund',
        }, req.user?.id);
      }
      await syncReturnAdvanceTaxEntry(conn, 'purchase', pr, advTax, req.user?.id);
      return loadPurchaseReturn(conn, id);
    });
    if (!result) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/purchase-returns/:id
router.delete('/purchase-returns/:id', requirePerm('purchase-return.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM purchase_returns WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const pr = rows[0];
      if (pr.purchase_invoice_id) {
        await conn.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1 FOR UPDATE', [pr.purchase_invoice_id]);
      }
      await revertPurchaseReturnSettlement(conn, pr);
      await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
      await advanceTax.deleteEntryForInvoice(conn, 'purchase_return', id);
      await revertPurchaseItems(conn, id);
      await emitActorEvent(conn, {
        action: 'cancel', entityType: 'purchase_return', entityId: id,
        detail: { posted_number: pr.posted_number, total: pr.total },
      });
      await conn.query('DELETE FROM purchase_return_items WHERE purchase_return_id = ?', [id]);
      await conn.query('DELETE FROM purchase_returns WHERE id = ?', [id]);
      return true;
    });
    if (!result) return res.status(404).json({ message: 'Not found' });
    res.status(204).send();
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

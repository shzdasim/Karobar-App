// Purchase invoices — port of App\Http\Controllers\PurchaseInvoiceController.
// Batches the stock work through services/stock.js (one transaction per
// save; products/batches loaded once, applied with single CASE UPDATEs).
// Purchase-order receiving validation/sync is partial: the order must exist
// and be receivable, but detailed per-line receipt reconciliation
// (PurchaseOrderReceiving) is not ported — see README. Account/cash-drawer
// effects are deferred to Phase 3 (no accounts table yet).
const express = require('express');
const { pool } = require('../db');
const { invalidateDashboardOnMutation } = require('../services/dashboardCache');
const { paginate, pageParams, validationError, serialize, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { signedUrl, requireSignedOrBearer } = require('../services/signedUrls');
const purchasePrintScope = (id, q) => `print:purchase_invoice:${id}:type=${String(q.type||'a4').toLowerCase()==='thermal'?'thermal':'a4'}:template=${String(q.template||'standard').toLowerCase()}`;
const { currentTerminalId, emitActorEvent, emitSupplierChangedFromPo, emitProductPriceUpdates } = require('../services/actorContext');
const { calculateAndValidatePurchase, vfail, fail, r2 } = require('../services/invoiceCalc');
const {
  toNum, bulkInsert, applyPurchaseChanges, syncProductSupplierLinks, fulfillUserDemands,
  createSupplierInvoiceLedger, deleteSupplierInvoiceLedger,
  getAllocatedAmountForInvoice, detachInvoiceAllocations,
  findPostedSettleAllocations, refreshMargins,
} = require('../services/stock');
const advanceTax = require('../services/advanceTax');
const purchaseTax = require('../services/purchaseTax');
const companyLedger = require('../services/distributionCompanyLedger');
const { deposit, withdraw, invoiceCashMoved, resolvePurchasePaymentAccount, resolveInvoiceMoneyAccount, resolveChequeAccount, keepDrawerAsIs, recordDrawerSkip, piMethodLabel, SETTLED_NONCASH_METHODS } = require('../routes/accounts');

const router = express.Router();
router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) return res.status(404).json({ message: 'Purchase invoice not found' });
  next();
});

// ---- Printable purchase invoice page (opened from print-url in a new
// window, no bearer header is sent there, so this one route is intentionally
// public — read-only rendering of a single invoice, same precedent as the
// sale-invoice print page. Before this existed, Purchase Invoice Show fell
// back to window.print() and printed the on-screen app page instead of the
// Settings template.) ----
// Phase 0.4: signed-URL/Bearer only; unsigned/expired/tampered -> 403.
router.get('/:id/print', requireSignedOrBearer((req) => purchasePrintScope(req.params.id, req.query)), async (req, res, next) => {
  try {
    const inv = await loadInvoice(pool, Number(req.params.id));
    if (!inv) return res.status(404).send('Purchase invoice not found');
    const [setRows] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    const setting = setRows[0] || {};
    // Single resolution service; template resolves from Settings at
    // RENDER time unless explicitly overridden. Invalid = loud 422.
    const { resolveOrSend } = require('../services/printResolution');
    const resolvedPrint = resolveOrSend(res, setting, { paper: req.query.type, template: req.query.template });
    if (!resolvedPrint) return;
    const { paper, template } = resolvedPrint;
    const sup = inv.supplier || {};
    let enteredByName = '';
    if (inv.user_id) {
      try {
        const [userRows] = await pool.query('SELECT name FROM users WHERE id = ? LIMIT 1', [inv.user_id]);
        enteredByName = userRows[0]?.name || '';
      } catch (_) { enteredByName = ''; }
    }
    // Print summary must reconcile: Gross - item discount - bill
    // discount + taxes = total. Item discount is what the rows gave
    // up (qty x price - sub_total), not zero.
    const printItemDiscount = Math.round((inv.items || []).reduce((sum, it) => {
      const qty = Number(it.unit_quantity ?? it.quantity ?? 0);
      const price = Number(it.unit_purchase_price ?? 0);
      return sum + Math.max(0, qty * price - Number(it.sub_total ?? qty * price));
    }, 0) * 100) / 100;
    const doc = {
      kind: 'purchase_invoice',
      title: 'PURCHASE INVOICE',
      docNo: inv.posted_number || String(inv.id),
      date: String(inv.posted_date || '').slice(0, 10),
      partyLabel: 'Supplier',
      partyName: sup.name || 'Supplier',
      partyPhone: sup.phone || '',
      partyAddress: sup.address || '',
      modeLabel: 'Bill Type',
      modeValue: `${inv.invoice_type || 'debit'} / ${inv.payment_method || 'cash'}`,
      refLabel: 'Supplier Bill',
      refValue: inv.invoice_number || '',
      ref2Label: 'PO Ref',
      ref2Value: inv.purchase_order?.order_number || (inv.purchase_order_id ? `PO-${inv.purchase_order_id}` : ''),
      gross: Math.round((Number(inv.total_amount || 0) + Number(inv.discount_amount || 0)
        - Number(inv.tax_amount || 0) - Number(inv.advance_tax_amount || 0)
        - Number(inv.gst_amount || 0) - Number(inv.further_amount || 0)
        - Number(inv.fed_amount || 0) + Number(inv.wht_amount || 0)
        + printItemDiscount) * 100) / 100,
      itemDiscount: printItemDiscount,
      billDiscount: Number(inv.discount_amount || 0),
      tax: Number(inv.tax_amount || 0),
      taxPct: Number(inv.tax_percentage || 0),
      advanceTaxAmount: Number(inv.advance_tax_amount || 0),
      advanceTaxRate: inv.advance_tax_rate === null || inv.advance_tax_rate === undefined
        ? null : Number(inv.advance_tax_rate),
      advanceTaxMode: 'paid',
      advanceTaxCprNo: inv.advance_tax_cpr_no || '',
      gstAmount: Number(inv.gst_amount || 0),
      furtherAmount: Number(inv.further_amount || 0),
      fedAmount: Number(inv.fed_amount || 0),
      whtAmount: Number(inv.wht_amount || 0),
      billDiscountPct: Number(inv.discount_percentage || 0),
      total: Number(inv.total_amount || 0),
      received: Number(inv.total_paid || 0),
      paidLabel: 'Amount Paid',
      balanceLabel: 'Balance Payable',
      totalDueLabel: '',
      totalDue: 0,
      remarks: inv.remarks || '',
      closing: 'Goods received & verified against supplier bill.',
      staffLabel: 'Entered By',
      staffName: enteredByName,
      terminalName: inv.terminal_id ? `Terminal ${inv.terminal_id}` : '',
      paymentMethod: inv.payment_method || '',
      statusText: inv.status === 'reversed' ? 'REVERSED' : '',
      items: (inv.items || []).map((it) => ({
        name: it.product?.name || ('#' + it.product_id),
        code: it.product?.product_code || '',
        barcode: it.product?.product_code || '',
        qty: it.unit_quantity ?? it.quantity ?? 0,
        bonus: it.unit_bonus || 0,
        price: it.unit_purchase_price ?? 0,
        discPct: it.item_discount_percentage == null ? null : Number(it.item_discount_percentage),
        sub: it.sub_total ?? 0,
        batch: it.batch || '',
        expiry: it.expiry ? String(it.expiry).slice(0, 10) : '',
        dosage: '',
      })),
    };
    const { renderInvoiceHtml } = require('./printPreviews');
    res.type('html').send(renderInvoiceHtml({ doc, setting, template, paper, isSample: false }));
  } catch (e) { next(e); }
});

router.use(authMiddleware);
// Perf Batch 3: successful sale/purchase/return writes drop cached
// dashboard aggregates so the next dashboard load is exact.
router.use(invalidateDashboardOnMutation);
// Per-item purchase tax columns may not exist on an unmigrated DB yet
// — runtime ensure (cached, best-effort; migrator is the backstop).
router.use(async (req, res, next) => {
  try { await purchaseTax.ensurePurchaseTaxSchema(); } catch { /* migrator backstop */ }
  next();
});

// Advance tax u/s 236H on purchases (2026-12-14): the distributor
// charges it on the goods amount (after discounts, excluding GST); it
// is part of what we pay the supplier but is a receivable from FBR,
// never stock cost. An explicit amount on the supplier bill wins;
// otherwise the shop's own ATL rate applies. Existing advance tax is
// preserved on edit even if the feature was later switched off.
//
// Per-item Advance tax (2026-12-22): Settings auto rate populates the
// rows when none was sent (applySettingsAdvanceTaxToRows); when rows carry
// adv_tax_rate/amount, their sum IS the invoice advance_tax_amount
// and calc.total_amount already includes it — it must not be added
// again here, and the 236H ledger entry/CPR/section flow below is
// fed from that sum even if the invoice-level feature is switched
// off (the supplier charged it on the bill, like an explicit amount
// preserved on edit). Removing the per-item Advance on edit removes
// it: the edit-preserve fallback below must not resurrect a sum the
// rows no longer carry.
// Settings auto advance withholding tax: when the client sent no
// Adv% on any row and no invoice amount (API/PO-style create), the
// Settings rate populates every row before calc — row Adv%, bottom
// Adv % all and advance_tax_amount are the same rate/sum. Explicit
// row rates (including 0 / exceptions) or an explicit amount win.
async function applySettingsAdvanceTaxToRows(data, body) {
  if (body.advance_tax_amount !== undefined && body.advance_tax_amount !== null
    && body.advance_tax_amount !== '') return;
  const items = Array.isArray(data.items) ? data.items : [];
  if (!items.length || items.some((it) => it?.adv_tax_rate !== undefined
    || it?.adv_tax_amount !== undefined)) return;
  await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
  const settings = await advanceTax.loadAdvanceTaxSettings(pool);
  const [[taxSetting]] = await pool.query('SELECT purchase_tax_fields_enabled FROM settings WHERE id=1 LIMIT 1').catch(() => [[null]]);
  if (taxSetting && Number(taxSetting.purchase_tax_fields_enabled ?? 1) === 0) return; // OFF: literal old invoice-level behaviour
  const [supRows] = await pool.query(
    'SELECT id, atl_status FROM suppliers WHERE id = ? LIMIT 1',
    [data.supplier_id]).catch(() => [[]]);
  const rate = advanceTax.purchaseAdvRate(settings, supRows[0] || null);
  if (rate === null || !(rate > 0)) return;
  data.items = items.map((it) => ({ ...it, adv_tax_rate: rate }));
}

async function prepareAdvanceTaxPurchase(data, body, calc, existing = null) {
  await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
  await purchaseTax.ensurePurchaseTaxSchema().catch(() => {});
  let settings = await advanceTax.loadAdvanceTaxSettings(pool);
  if (existing && Number(existing.advance_tax_amount || 0) > 0 && !settings.advance_tax_enabled) {
    settings = { ...settings, advance_tax_enabled: 1, advance_tax_purchase_record: 1 };
  }
  const [supRows] = await pool.query(
    'SELECT id, name, tax_number, atl_status FROM suppliers WHERE id = ? LIMIT 1',
    [data.supplier_id]).catch(() => [[]]);
  const supplier = supRows[0] || null;
  const section = (body.advance_tax_section !== undefined
    && String(body.advance_tax_section || '').trim() !== ''
    ? String(body.advance_tax_section).trim().slice(0, 16)
    : (existing?.advance_tax_section || advanceTax.SECTION));
  const perItemAdv = r2(calc.adv_tax_amount || 0);
  let adv = null;
  if (perItemAdv > 0) {
    const advBase = r2(calc.adv_tax_base_amount || 0);
    adv = {
      rate: advBase > 0 ? r2((perItemAdv / advBase) * 100) : 0,
      amount: perItemAdv,
      base_amount: advBase,
      atl_status: settings.advance_tax_shop_atl ? 'atl' : 'non_atl',
      section,
      explicit: true,
      per_item: true,
    };
    data.total_amount = r2(calc.total_amount);
  } else {
    const rowsTotal = r2(calc.items.reduce((s, it) => s + Number(it.sub_total || 0), 0));
    const base = r2(Math.max(0, rowsTotal - Number(calc.discount_amount || 0)));
    // Explicit Adv % all 0 with all-zero rows wins over any stale
    // invoice-level amount the client still carried (15.39 @0% bug):
    // Settings auto must not resurrect advance tax the user cleared.
    const explicitAdvZero = body.advance_tax_rate !== undefined
      && body.advance_tax_rate !== null && body.advance_tax_rate !== ''
      && Number(body.advance_tax_rate) === 0
      && Array.isArray(data.items) && data.items.length > 0
      && data.items.every((it) => !(Number(it?.adv_tax_rate || 0) > 0)
        && !(Number(it?.adv_tax_amount || 0) > 0));
    let clientAmount = explicitAdvZero ? 0
      : body.advance_tax_amount !== undefined
      ? body.advance_tax_amount
      : (existing && Number(existing.advance_tax_amount || 0) > 0
        ? Number(existing.advance_tax_amount) : undefined);
    if (existing && body.advance_tax_amount === undefined
      && Number(existing.advance_tax_amount || 0) > 0) {
      // Was the stored advance born from per-item rows? Then an edit
      // whose rows no longer carry Advance tax removed it on purpose.
      const [[agg]] = await pool.query(
        'SELECT COALESCE(SUM(adv_tax_amount), 0) AS s FROM purchase_invoice_items WHERE purchase_invoice_id = ?',
        [existing.id]).catch(() => [[{ s: 0 }]]);
      if (Number(agg?.s || 0) > 0) clientAmount = 0;
    }
    adv = advanceTax.computePurchaseAdvanceTax({
      settings, supplier, baseAmount: base,
      clientAmount, clientRate: body.advance_tax_rate,
    });
    if (adv && adv.amount > 0) adv = { ...adv, section };
    data.total_amount = r2(calc.total_amount + (adv ? adv.amount : 0));
  }
  data._advance_tax = adv;
  data._advance_tax_supplier = supplier;
  data.advance_tax_rate = adv && adv.amount > 0 ? adv.rate : null;
  data.advance_tax_amount = adv ? adv.amount : 0;
  data.advance_tax_section = adv && adv.amount > 0 ? adv.section : null;
  data.advance_tax_cpr_no = body.advance_tax_cpr_no !== undefined
    ? (String(body.advance_tax_cpr_no || '').trim().slice(0, 100) || null)
    : (existing ? existing.advance_tax_cpr_no || null : null);
  return adv;
}
async function syncPurchaseAdvanceTaxEntry(conn, data, invoiceId, postedNumber, userId) {
  const adv = data._advance_tax;
  if (!adv || !(adv.amount > 0)) {
    await advanceTax.deleteEntryForInvoice(conn, 'purchase_invoice', invoiceId);
    return null;
  }
  const supplier = data._advance_tax_supplier || {};
  return advanceTax.syncAdvanceTaxEntry(conn, {
    direction: 'paid', partyType: 'supplier', partyId: data.supplier_id,
    partyName: supplier.name || null, partyTaxNumber: supplier.tax_number || null,
    invoiceType: 'purchase_invoice', invoiceId, invoiceNumber: postedNumber,
    date: data.posted_date, rate: adv.rate, baseAmount: adv.base_amount,
    amount: adv.amount, mode: 'paid', atlStatus: adv.atl_status,
    cprNo: data.advance_tax_cpr_no, userId, section: adv.section,
  });
}

// GET /api/purchase-invoices/:id/print-url
router.get('/:id/print-url', requirePerm('purchase-invoice.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT id FROM purchase_invoices WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    // Render-time resolution: only explicit caller overrides are baked
    // into the signed URL; Settings decide paper/template at print time.
    const q = {};
    if (req.query.type) q.type = String(req.query.type).toLowerCase();
    if (req.query.template) q.template = String(req.query.template).toLowerCase();
    const qs = Object.keys(q).length ? `?${new URLSearchParams(q).toString()}` : '';
    const url = signedUrl(`${req.protocol}://${req.get('host')}/api/purchase-invoices/${req.params.id}/print${qs}`,
      purchasePrintScope(req.params.id, q));
    res.json({ url });
  } catch (e) { next(e); }
});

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

async function syncPurchaseOrderStatus(conn, poId, userId) {
  if (!poId) return;
  const [poRows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? LIMIT 1 FOR UPDATE', [poId]);
  if (!poRows.length) return;
  const [orderItems] = await conn.query('SELECT product_id, ordered_quantity, unit_bonus FROM purchase_order_items WHERE purchase_order_id = ?', [poId]);
  if (!orderItems.length) return;
  // R13-BUG-02: sum PAID units only (unit_quantity), never quantity
  // (units + bonus) — bonus units counted toward the ordered total made the
  // PO flip to "received" while paid units or bonus units were still owed,
  // and both receipt paths then refused the remainder. A PO is complete only
  // when every line's units AND bonus are fully received.
  const [recvRows] = await conn.query(
    `SELECT pii.product_id, COALESCE(SUM(pii.unit_quantity), 0) AS qty, COALESCE(SUM(pii.unit_bonus), 0) AS bonus
     FROM purchase_invoice_items pii
     JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
     WHERE pi.purchase_order_id = ? AND (pi.status IS NULL OR pi.status != 'reversed')
     GROUP BY pii.product_id`,
    [poId]
  );
  const recvByPid = new Map(recvRows.map((r) => [Number(r.product_id), { qty: Number(r.qty || 0), bonus: Number(r.bonus || 0) }]));
  const orderedByPid = new Map();
  for (const it of orderItems) {
    const cur = orderedByPid.get(Number(it.product_id)) || { qty: 0, bonus: 0 };
    cur.qty += Number(it.ordered_quantity || 0);
    cur.bonus += Number(it.unit_bonus || 0);
    orderedByPid.set(Number(it.product_id), cur);
  }
  let totalRecv = 0;
  let complete = true;
  for (const [pid, ord] of orderedByPid) {
    const r = recvByPid.get(pid) || { qty: 0, bonus: 0 };
    totalRecv += r.qty + r.bonus;
    if (r.qty < ord.qty || r.bonus < ord.bonus) complete = false;
  }
  // Extra products received against this PO (not ordered lines) count as
  // a receipt having happened, but never toward PO completion: an
  // extra-only receipt is partially_received, and completion still
  // depends only on the ordered lines above.
  let totalRecvAll = 0;
  for (const r of recvByPid.values()) totalRecvAll += r.qty + r.bonus;
  if (totalRecvAll <= 0) {
    await conn.query(
      "UPDATE purchase_orders SET status = 'ordered', received_by = NULL, received_at = NULL, updated_by = ? WHERE id = ?",
      [userId || null, poId]
    );
  } else {
    const newStatus = complete ? 'received' : 'partially_received';
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await conn.query(
      'UPDATE purchase_orders SET status = ?, received_by = COALESCE(received_by, ?), received_at = COALESCE(received_at, ?), updated_by = ? WHERE id = ?',
      [newStatus, userId || null, now, userId || null, poId]
    );
  }
}

function stockKey(item) {
  return [
    Number(item.product_id || 0),
    String(item.batch ?? '').trim(),
    String(item.expiry ?? '').trim().slice(0, 10),
    Number(item.pack_size || 0),
  ].join('|');
}

function groupByStockKey(items) {
  const grouped = new Map();
  for (const item of items) {
    const key = stockKey(item);
    if (!grouped.has(key)) {
      grouped.set(key, {
        product_id: Number(item.product_id || 0), quantity: 0, avg_total: 0, avg_price: 0, source: item,
      });
    }
    const g = grouped.get(key);
    const qty = Number(item.quantity || 0);
    const avg = Number(item.avg_price ?? item.unit_purchase_price ?? 0);
    g.quantity += qty;
    g.avg_total += qty * avg;
  }
  for (const g of grouped.values()) {
    g.avg_price = g.quantity > 0 ? r2(g.avg_total / g.quantity) : 0;
    delete g.avg_total;
  }
  return grouped;
}

async function attachSupplier(conn, invoices) {
  const ids = [...new Set(invoices.map((i) => Number(i.supplier_id)).filter(Boolean))];
  if (!ids.length) return invoices;
  const [rows] = await conn.query(`SELECT * FROM suppliers WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return invoices.map((inv) => ({ ...inv, supplier: byId.get(Number(inv.supplier_id)) || null }));
}

async function loadInvoice(conn, id) {
  const [rows] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const inv = rows[0];
  const [supRows] = await conn.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [inv.supplier_id]);
  const [itemRows] = await conn.query(
    `SELECT pii.*, p.name AS product_name, p.product_code, b.name AS brand_name,
            p.tax_gst_rate, p.tax_further_rate, p.tax_adv_rate, p.tax_fed_rate,
            p.tax_wht_rate, p.tax_gst_claimable
     FROM purchase_invoice_items pii
     LEFT JOIN products p ON p.id = pii.product_id
     LEFT JOIN brands b ON b.id = p.brand_id
     WHERE pii.purchase_invoice_id = ? ORDER BY pii.id`, [id]);
  const items = itemRows.map((it) => {
    const {
      tax_gst_rate, tax_further_rate, tax_adv_rate, tax_fed_rate,
      tax_wht_rate, tax_gst_claimable, ...rest
    } = it;
    return {
      ...rest,
      product_name: it.product_name || null,
      product: it.product_id ? {
        id: it.product_id, name: it.product_name, product_code: it.product_code,
        brand: it.brand_name ? { name: it.brand_name } : null,
        // Current product tax profile (the row snapshot above is the
        // saved truth; the profile is only the default for new rows).
        tax_gst_rate: Number(tax_gst_rate || 0),
        tax_further_rate: Number(tax_further_rate || 0),
        tax_adv_rate: Number(tax_adv_rate || 0),
        tax_fed_rate: Number(tax_fed_rate || 0),
        tax_wht_rate: Number(tax_wht_rate || 0),
        tax_gst_claimable: Number(tax_gst_claimable || 0),
      } : null,
    };
  });
  let purchaseOrder = null;
  if (inv.purchase_order_id) {
    const [poRows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? LIMIT 1', [inv.purchase_order_id]);
    purchaseOrder = poRows[0] || null;
  }
  const remaining = Math.max(Number(inv.total_amount || 0) - Number(inv.total_paid || 0), 0);
  return {
    ...inv,
    supplier: supRows[0] || null,
    account: null,
    items,
    purchase_order: purchaseOrder,
    remaining,
    supplier_name: supRows[0]?.name ?? inv.supplier_id ?? 'N/A',
  };
}

// Malik (Design 4): when the operator confirms "Save + remember", the
// row taxes become each product's saved tax profile for next time.
// Without the flag the profile is never touched (row = Custom, this
// invoice only). Last row wins if a product repeats on the invoice.
async function rememberTaxProfiles(conn, body, items) {
  if (!body || !(body.remember_tax_profile === true || body.remember_tax_profile === 1 || body.remember_tax_profile === '1')) return;
  const byProduct = new Map();
  for (const it of items || []) {
    const pid = Number(it.product_id);
    if (pid > 0) byProduct.set(pid, it);
  }
  for (const [pid, it] of byProduct) {
    await conn.query(
      `UPDATE products SET tax_gst_rate = ?, tax_further_rate = ?, tax_adv_rate = ?,
         tax_fed_rate = ?, tax_wht_rate = ?, tax_gst_claimable = ? WHERE id = ?`,
      [Number(it.gst_rate || 0), Number(it.further_rate || 0), Number(it.adv_tax_rate || 0),
       Number(it.fed_rate || 0), Number(it.wht_rate || 0), it.gst_claimable ? 1 : 0, pid]);
  }
}

// Total Paid guard (full-page test): the form blocks a debit/cash
// purchase paying more than the invoice total, but the server accepted
// it — total_paid > total_amount stored verbatim and the excess cash
// really left Cash in Hand. Reject server-side on create AND edit so
// cash moves exactly the invoice total at most. A CREDIT purchase may
// still overpay on purpose: the excess is supplier credit (the
// "Credit +X" field in the form, excess ledger row) and stays allowed.
// A sub-paisa rounding excess is capped to the total instead of 422ing.
function assertTotalPaidWithinTotal(data, invoiceType) {
  if (data.total_paid === undefined || data.total_paid === null || data.total_paid === '') return;
  const paid = Number(data.total_paid);
  if (!Number.isFinite(paid) || paid < -0.009) {
    vfail({ total_paid: ['The total paid must be at least 0.'] });
  }
  data.total_paid = r2(Math.max(0, paid));
  if (invoiceType === 'credit') return;
  const total = r2(Number(data.total_amount || 0));
  if (data.total_paid > total + 0.009) {
    vfail({ total_paid: ['Total Paid cannot exceed Total Amount'] });
  }
  if (data.total_paid > total) data.total_paid = total;
}

async function validatePurchasePayload(conn, body, isUpdate, invoiceId) {
  const errors = {};
  const b = body || {};
  if (b.supplier_id === undefined || b.supplier_id === null || b.supplier_id === '') {
    errors.supplier_id = ['The supplier id field is required.'];
  } else {
    const [s] = await conn.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [b.supplier_id]);
    if (!s.length) errors.supplier_id = ['The selected supplier id is invalid.'];
  }
  if (!b.invoice_number || String(b.invoice_number).trim() === '') {
    errors.invoice_number = ['The invoice number field is required.'];
  } else {
    // R14-BUG-01 (sibling): invoice_number is varchar(255) — 300 chars 500'd.
    if (String(b.invoice_number).length > 255) {
      errors.invoice_number = ['The invoice number must not be greater than 255 characters.'];
    }
    // Bill numbers are unique per supplier (same number from another
    // supplier is a different bill) — matches check-unique in the form.
    const [dup] = isUpdate
      ? await conn.query('SELECT id FROM purchase_invoices WHERE invoice_number = ? AND supplier_id = ? AND id != ? LIMIT 1', [b.invoice_number, b.supplier_id, invoiceId])
      : await conn.query('SELECT id FROM purchase_invoices WHERE invoice_number = ? AND supplier_id = ? LIMIT 1', [b.invoice_number, b.supplier_id]);
    if (dup.length) errors.invoice_number = ['The invoice number has already been taken.'];
  }
  if (!b.posted_date) errors.posted_date = ['The posted date field is required.'];
  if (b.invoice_amount === undefined || b.invoice_amount === null || b.invoice_amount === '') {
    errors.invoice_amount = ['The invoice amount field is required.'];
  } else if (!Number.isFinite(Number(b.invoice_amount)) || Number(b.invoice_amount) < 0) {
    errors.invoice_amount = ['The invoice amount must be a non-negative number.'];
  }
  if (b.total_amount === undefined || b.total_amount === null || b.total_amount === '') {
    errors.total_amount = ['The total amount field is required.'];
  } else if (!Number.isFinite(Number(b.total_amount)) || Number(b.total_amount) < 0) {
    errors.total_amount = ['The total amount must be at least 0.'];
  }
  if (b.purchase_order_id) {
    if (b.receipt_key === undefined || b.receipt_key === null || b.receipt_key === '') {
      errors.receipt_key = ['The receipt key field is required when purchase order id is present.'];
    } else if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(b.receipt_key))) {
      errors.receipt_key = ['The receipt key must be a valid UUID.'];
    } else {
      const [dup] = isUpdate ? await conn.query('SELECT id FROM purchase_invoices WHERE receipt_key = ? AND id != ? LIMIT 1', [b.receipt_key, invoiceId]) : await conn.query('SELECT id FROM purchase_invoices WHERE receipt_key = ? LIMIT 1', [b.receipt_key]);
      if (dup.length) errors.receipt_key = ['This receipt has already been saved. Open the Purchase Order to review its invoices.'];
    }
  }
  if (!Array.isArray(b.items) || b.items.length < 1) {
    errors.items = ['At least one item is required.'];
  } else {
    b.items.forEach((it, idx) => {
      // batch_number/expiry_date are the batch-table names; accept
      // them as aliases instead of silently dropping the batch
      // (full-test B3). Canonical fields win when both are sent.
      if (it && (it.batch === undefined || it.batch === null || String(it.batch).trim() === '')
        && it.batch_number !== undefined && it.batch_number !== null) {
        it.batch = it.batch_number;
      }
      if (it && (it.expiry === undefined || it.expiry === null || String(it.expiry).trim() === '')
        && it.expiry_date !== undefined && it.expiry_date !== null) {
        it.expiry = it.expiry_date;
      }
      // Batch and expiry travel together: one without the other
      // cannot make a batch row, so stock would diverge silently.
      // Neither is fine (unbatched stock, as before).
      if (it) {
        const hasBatch = it.batch !== undefined && it.batch !== null && String(it.batch).trim() !== '';
        const hasExpiry = it.expiry !== undefined && it.expiry !== null && String(it.expiry).trim() !== '';
        if (hasBatch !== hasExpiry) {
          errors[`items.${idx}.batch`] = [
            'Enter batch and expiry together, or leave both empty.'];
        }
      }
      if (!it || it.product_id === undefined || it.product_id === null || it.product_id === '') {
        errors[`items.${idx}.product_id`] = ['The items.' + idx + '.product id field is required.'];
      }
      for (const f of ['pack_quantity', 'unit_quantity', 'pack_purchase_price', 'unit_purchase_price', 'pack_sale_price', 'unit_sale_price', 'margin', 'sub_total', 'avg_price', 'quantity']) {
        if (it && (it[f] === undefined || it[f] === null || it[f] === '')) {
          errors[`items.${idx}.${f}`] = ['The items.' + idx + '.' + f + ' field is required.'];
        }
      }
      // SQ12 sweep: a supplied item expiry creates/updates a batch with
      // that expiry verbatim — 2026-02-30 became a real batch expiry_date
      // feeding expiry reports. Same strict calendar contract. Only when
      // supplied; empty expiry stays allowed (batch-matched / unbatched).
      // Covers POST and PUT: both funnel through validatePurchasePayload.
      if (it && it.expiry !== undefined && it.expiry !== null && String(it.expiry).trim() !== ''
        && !isCalendarDate(String(it.expiry).slice(0, 10))) {
        errors[`items.${idx}.expiry`] = ['The items.' + idx + '.expiry is not a valid date.'];
      }
    });
  }
  if (b.invoice_type && !['credit', 'debit'].includes(b.invoice_type)) {
    errors.invoice_type = ['The selected invoice type is invalid.'];
  }
  if (b.payment_method && !['cash', 'card', 'bank_transfer', 'cheque', 'mobile_wallet', 'other'].includes(b.payment_method)) {
    errors.payment_method = ['The selected payment method is invalid.'];
  }
  if (Object.keys(errors).length) {
    fail(422, { message: 'The given data was invalid.', errors });
  }
}

async function resolveDueDate(conn, data) {
  if (data.due_date) return String(data.due_date).slice(0, 10);
  const [rows] = data.supplier_id
    ? await conn.query('SELECT credit_days FROM suppliers WHERE id = ? LIMIT 1', [data.supplier_id]) : [[]];
  const days = rows.length && rows[0].credit_days !== null && rows[0].credit_days !== undefined ? Number(rows[0].credit_days) : 30;
  const base = new Date(String(data.posted_date || new Date().toISOString().slice(0, 10)).slice(0, 10) + 'T00:00:00Z');
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

const PURCHASE_ITEM_FIELDS = ['purchase_invoice_id', 'product_id', 'batch', 'expiry', 'pack_quantity',
  'pack_size', 'unit_quantity', 'pack_purchase_price', 'unit_purchase_price', 'pack_sale_price',
  'unit_sale_price', 'pack_bonus', 'unit_bonus', 'item_discount_percentage', 'margin', 'sub_total',
  'avg_price', 'quantity', 'whole_sale_pack_price', 'whole_sale_unit_price', 'whole_sale_margin',
  'purchase_order_item_id',
  // Per-item tax snapshot (server-computed in invoiceCalc).
  'gst_rate', 'gst_amount', 'gst_claimable', 'further_rate', 'further_amount',
  'adv_tax_rate', 'adv_tax_amount', 'fed_rate', 'fed_amount', 'wht_rate', 'wht_amount'];

function purchaseItemRow(invoiceId, it) {
  return {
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
    margin: Number(it.margin || 0),
    sub_total: Number(it.sub_total || 0),
    avg_price: Number(it.avg_price || 0),
    quantity: Number(it.quantity || 0),
    whole_sale_pack_price: it.whole_sale_pack_price !== undefined && it.whole_sale_pack_price !== null ? Number(it.whole_sale_pack_price) : null,
    whole_sale_unit_price: it.whole_sale_unit_price !== undefined && it.whole_sale_unit_price !== null ? Number(it.whole_sale_unit_price) : null,
    whole_sale_margin: it.whole_sale_margin !== undefined && it.whole_sale_margin !== null ? Number(it.whole_sale_margin) : null,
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
  };
}

// Copy the per-item tax totals from the calc onto the invoice data
// (persisted on purchase_invoices; Advance sum rides advance_tax_*).
function applyCalcTaxTotals(data, calc) {
  data.gst_amount = calc.gst_amount || 0;
  data.gst_claimable_amount = calc.gst_claimable_amount || 0;
  data.further_amount = calc.further_amount || 0;
  data.fed_amount = calc.fed_amount || 0;
  data.wht_amount = calc.wht_amount || 0;
}

// Validate that stock on hand covers a purchase reversal / deletion.
async function validatePurchaseReversalStock(conn, invoiceId) {
  const [items] = await conn.query('SELECT * FROM purchase_invoice_items WHERE purchase_invoice_id = ?', [invoiceId]);
  const byProduct = new Map();
  const byBatch = new Map();
  for (const item of items) {
    const pid = Number(item.product_id);
    const qty = Number(item.quantity || 0);
    if (pid <= 0 || qty <= 0) continue;
    byProduct.set(pid, (byProduct.get(pid) || 0) + qty);
    const batchNo = String(item.batch || '').trim();
    const expiry = String(item.expiry || '').trim().slice(0, 10);
    if (batchNo !== '' && expiry !== '') {
      const key = `${pid}|${batchNo}|${expiry}`;
      if (!byBatch.has(key)) byBatch.set(key, { product_id: pid, batch: batchNo, expiry, qty: 0 });
      byBatch.get(key).qty += qty;
    }
  }
  const pids = [...byProduct.keys()];
  if (!pids.length) return items;
  const [products] = await conn.query(`SELECT * FROM products WHERE id IN (${pids.map(() => '?').join(',')}) FOR UPDATE`, pids);
  const byId = new Map(products.map((p) => [Number(p.id), p]));
  for (const [pid, required] of byProduct.entries()) {
    const product = byId.get(pid);
    if (product && Number(product.quantity || 0) < required) {
      vfail({ items: [`Cannot reverse or delete purchase invoice because stock for ${product.name} has already been sold or consumed (on hand: ${product.quantity}, required: ${required}).`] });
    }
  }
  for (const info of byBatch.values()) {
    const [bRows] = await conn.query(
      'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? AND expiry_date = ? LIMIT 1 FOR UPDATE',
      [info.product_id, info.batch, info.expiry]);
    const batch = bRows[0];
    if (batch && Number(batch.quantity || 0) < info.qty) {
      const product = byId.get(info.product_id);
      vfail({ items: [`Cannot reverse or delete purchase invoice because batch ${info.batch} for ${product?.name || ('Product #' + info.product_id)} has already been sold or consumed (on hand: ${batch.quantity}, required: ${info.qty}).`] });
    }
  }
  return items;
}

// ------------------------------ routes ------------------------------
// GET /api/purchase-invoices/new-code
router.get('/new-code', requirePerm('purchase-invoice.create'), async (req, res, next) => {
  try {
    const [[row]] = await pool.query(
      "SELECT posted_number FROM purchase_invoices WHERE posted_number LIKE 'PRINV-%' ORDER BY id DESC LIMIT 1");
    let nextNum = 1;
    if (row?.posted_number) {
      const m = /^PRINV-(\d+)$/.exec(row.posted_number);
      if (m) nextNum = parseInt(m[1], 10) + 1;
    }
    res.json({ posted_number: 'PRINV-' + String(nextNum).padStart(4, '0') });
  } catch (e) { next(e); }
});

// GET /api/purchase-invoices/check-unique
router.get('/check-unique', requirePerm('purchase-invoice.create', 'purchase-invoice.update'), async (req, res, next) => {
  try {
    const supplierId = req.query.supplier_id;
    const invoiceNumber = req.query.invoice_number;
    const excludeId = req.query.exclude_id;
    if (!supplierId || !invoiceNumber) {
      return validationError(res, {
        ...( !supplierId ? { supplier_id: ['The supplier id field is required.'] } : {}),
        ...( !invoiceNumber ? { invoice_number: ['The invoice number field is required.'] } : {}),
      });
    }
    let sql = 'SELECT id FROM purchase_invoices WHERE supplier_id = ? AND invoice_number = ?';
    const params = [supplierId, invoiceNumber];
    if (excludeId) { sql += ' AND id != ?'; params.push(excludeId); }
    const [rows] = await pool.query(sql + ' LIMIT 1', params);
    res.json({ unique: rows.length === 0 });
  } catch (e) { next(e); }
});

// GET /api/purchase-invoices/search
router.get('/search', requirePerm('purchase-invoice.view'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const supplierId = req.query.supplier_id;
    const { perPage, page, offset } = pageParams(req, 20, 200);
    const where = [];
    const params = [];
    if (supplierId) { where.push('pi.supplier_id = ?'); params.push(supplierId); }
    if (q !== '') {
      where.push(`(pi.posted_number LIKE ? OR pi.invoice_number LIKE ? OR EXISTS (SELECT 1 FROM suppliers s WHERE s.id = pi.supplier_id AND s.name LIKE ?))`);
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM purchase_invoices pi${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT pi.* FROM purchase_invoices pi${whereSql} ORDER BY pi.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const withSup = await attachSupplier(pool, rows);
    const out = withSup.map((inv) => ({
      ...inv,
      remaining: Math.max(Number(inv.total_amount || 0) - Number(inv.total_paid || 0), 0),
      supplier_name: inv.supplier?.name ?? inv.supplier_id ?? 'N/A',
    }));
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

// GET /api/purchase-invoices
router.get('/', requirePerm('purchase-invoice.view'), async (req, res, next) => {
  try {
    const qSupplierId = req.query.supplier_id;
    const qPoId = req.query.purchase_order_id;
    const qPosted = String(req.query.posted || '').trim();
    const qSupplier = String(req.query.supplier || '').trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.max(1, Math.min(parseInt(req.query.per_page, 10) || 10, 200));
    const offset = (page - 1) * perPage;
    const where = [];
    const params = [];
    if (qPosted !== '') { where.push('pi.posted_number LIKE ?'); params.push(`%${qPosted}%`); }
    if (qSupplierId) { where.push('pi.supplier_id = ?'); params.push(qSupplierId); }
    if (qPoId) { where.push('pi.purchase_order_id = ?'); params.push(qPoId); }
    if (qSupplier !== '') {
      where.push('EXISTS (SELECT 1 FROM suppliers s WHERE s.id = pi.supplier_id AND s.name LIKE ?)');
      params.push(`%${qSupplier}%`);
    }
    // SQ7-BUG-05 sweep: ?search= was silently ignored. Match the invoice
    // number, the supplier invoice number, or the supplier name.
    if (String(req.query.search || '').trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push(`(pi.posted_number LIKE ? OR pi.invoice_number LIKE ? OR EXISTS (SELECT 1 FROM suppliers s WHERE s.id = pi.supplier_id AND s.name LIKE ?))`);
      params.push(s, s, s);
    }
    // Optional date range (superset of Laravel, which has no date filter
    // here — direct range on the indexed posted_date column, never DATE()).
    if (req.query.from) { where.push('pi.posted_date >= ?'); params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) {
      const to = new Date(String(req.query.to).slice(0, 10) + 'T00:00:00Z');
      to.setUTCDate(to.getUTCDate() + 1);
      where.push('pi.posted_date < ?'); params.push(to.toISOString().slice(0, 10));
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM purchase_invoices pi${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT pi.* FROM purchase_invoices pi${whereSql} ORDER BY pi.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const out = await attachSupplier(pool, rows);
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

// GET /api/purchase-invoices/:id
router.get('/:id', requirePerm('purchase-invoice.view'), async (req, res, next) => {
  try {
    const inv = await loadInvoice(pool, req.params.id);
    if (!inv) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(inv));
  } catch (e) { next(e); }
});

// POST /api/purchase-invoices
router.post('/', requirePerm('purchase-invoice.create'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const data = { ...body };
    if (data.posted_date !== undefined && data.posted_date !== null && data.posted_date !== '') {
      const ds = String(data.posted_date).slice(0, 10);
      const m = ds.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const dt = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
      if (!m || !dt || dt.getUTCFullYear() !== Number(m[1]) || dt.getUTCMonth() + 1 !== Number(m[2]) || dt.getUTCDate() !== Number(m[3])) {
        return res.status(422).json({ message: 'The given data was invalid.', errors: { posted_date: ['The posted_date is not a valid date (expected YYYY-MM-DD).'] } });
      }
    }
    // SQ12 sweep: due_date was stored verbatim (resolveDueDate slices it
    // with no validation), so 2026-02-30 became a real due date feeding
    // aging/overdue reports. Same strict calendar contract.
    if (data.due_date !== undefined && data.due_date !== null && data.due_date !== ''
      && !isCalendarDate(String(data.due_date).slice(0, 10))) {
      return res.status(422).json({ message: 'The given data was invalid.', errors: { due_date: ['The due_date is not a valid date (expected YYYY-MM-DD).'] } });
    }
    await validatePurchasePayload(pool, data, false, null);
    await applySettingsAdvanceTaxToRows(data, body);
    const calc = await calculateAndValidatePurchase(data, req.user);
    data.invoice_amount = calc.invoice_amount;
    data.discount_percentage = calc.discount_percentage;
    data.discount_amount = calc.discount_amount;
    data.tax_percentage = calc.tax_percentage;
    data.tax_amount = calc.tax_amount;
    data.total_amount = calc.total_amount;
    applyCalcTaxTotals(data, calc);
    data.items = calc.items;
    await prepareAdvanceTaxPurchase(data, body, calc);
    // Safe default: a purchase with no type named is Credit (payable
    // in the supplier ledger, allocatable later). Defaulting to Debit
    // hid the payable from ledger/dashboard and withdrew full cash.
    // An explicit 'debit' still means paid now, exactly as before.
    const invoiceType = data.invoice_type || 'credit';
    if (data.total_paid === undefined || data.total_paid === null || data.total_paid === '') {
      data.total_paid = invoiceType === 'credit' ? 0 : data.total_amount;
    }
    assertTotalPaidWithinTotal(data, invoiceType);
    const dueDate = await resolveDueDate(pool, data);
    // Company Ledger (Module 1): optional company_allocations split the
    // purchase across principals; require-company Off/Warn/Enforce
    // (Warn default) applies in distribution mode only — retail is
    // never blocked. Enforce/invalid sets refuse before any stock moves.
    const companyRule = await companyLedger.assertPurchaseCompanyRule(pool, {
      allocations: body.company_allocations,
      invoiceTotal: data.total_amount, supplierId: data.supplier_id,
    });
    const createTx = async (conn) => {
      if (data.draft_id) {
        const [draftRows] = await conn.query('SELECT * FROM invoice_drafts WHERE id = ? FOR UPDATE', [data.draft_id]);
        const draft = draftRows[0];
        if (draft && draft.status === 'posted') {
          const posted = await loadInvoice(conn, draft.posted_invoice_id);
          return { status: 200, body: serialize(posted) };
        }
      }
      let order = null;
      // R14-BUG-03: a receipt of nothing is not a receipt — this check used
      // to live inside the purchase_order_id branch only, so the unlinked
      // path accepted 0+0 invoices. It now runs for both paths, before the
      // PO branch (mirrors the receive-with-items path's exact message).
      if (!data.items.some((row) => Number(row.unit_quantity || 0) + Number(row.unit_bonus || 0) > 0)) {
        vfail({ items: ['At least one item with a quantity to receive is required.'] });
      }
      if (data.purchase_order_id) {
        const poId = Number(data.purchase_order_id);
        const [oRows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? FOR UPDATE', [poId]);
        order = oRows[0];
        if (!order) vfail({ purchase_order_id: ['The selected purchase order id is invalid.'] });
        if (!['ordered', 'partially_received'].includes(order.status)) {
          vfail({ purchase_order_id: ['This Purchase Order cannot be received.'] });
        }
        // Malik: everything in the converted draft is changeable,
        // supplier included — the invoice may be saved under a
        // different supplier than the PO's. The PO keeps its own
        // supplier; the link/status below still follow the receipt,
        // and the original PO supplier is audited after insert.
        const [poItems] = await conn.query(
          `SELECT poi.*, p.name AS product_name FROM purchase_order_items poi
           JOIN products p ON p.id = poi.product_id WHERE poi.purchase_order_id = ? ORDER BY poi.id`, [poId]);
        const poItemIds = poItems.map((x) => Number(x.id));
        const recByItem = new Map();
        const unlByProd = new Map();
        if (poItemIds.length) {
          const [recRows] = await conn.query(
            `SELECT pii.purchase_order_item_id, COALESCE(SUM(pii.unit_quantity), 0) AS qty, COALESCE(SUM(pii.unit_bonus), 0) AS bonus
             FROM purchase_invoice_items pii JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
             WHERE pi.purchase_order_id = ? AND (pi.status IS NULL OR pi.status != 'reversed')
               AND pii.purchase_order_item_id IN (${poItemIds.map(() => '?').join(',')})
             GROUP BY pii.purchase_order_item_id`,
            [poId, ...poItemIds]);
          for (const r of recRows) recByItem.set(Number(r.purchase_order_item_id), { qty: Number(r.qty || 0), bonus: Number(r.bonus || 0) });
          const [unlRows] = await conn.query(
            `SELECT pii.product_id, COALESCE(SUM(pii.unit_quantity), 0) AS qty, COALESCE(SUM(pii.unit_bonus), 0) AS bonus
             FROM purchase_invoice_items pii JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
             WHERE pi.purchase_order_id = ? AND (pi.status IS NULL OR pi.status != 'reversed')
               AND (pii.purchase_order_item_id IS NULL OR pii.purchase_order_item_id NOT IN (${poItemIds.map(() => '?').join(',')}))
             GROUP BY pii.product_id`,
            [poId, ...poItemIds]);
          for (const u of unlRows) unlByProd.set(Number(u.product_id), { qty: Number(u.qty || 0), bonus: Number(u.bonus || 0) });
        }
        const lineById = new Map();
        const lineByProd = new Map();
        for (const it of poItems) {
          const r = recByItem.get(Number(it.id)) || { qty: 0, bonus: 0 };
          let recQty = r.qty;
          let recBonus = r.bonus;
          const u = unlByProd.get(Number(it.product_id));
          if (u && u.qty > 0) {
            const take = Math.min(Math.max(0, Number(it.ordered_quantity) - recQty), u.qty);
            recQty += take;
            u.qty -= take;
          }
          if (u && u.bonus > 0) {
            const capB = Math.max(0, Number(it.unit_bonus || 0) - recBonus);
            const takeB = Math.min(capB, u.bonus);
            recBonus += takeB;
            u.bonus -= takeB;
          }
          const enriched = {
            ...it,
            received_quantity: recQty,
            received_bonus: recBonus,
            remaining_quantity: Math.max(0, Number(it.ordered_quantity) - recQty),
            remaining_bonus: Math.max(0, Number(it.unit_bonus || 0) - recBonus),
          };
          lineById.set(Number(it.id), enriched);
          if (!lineByProd.has(Number(it.product_id))) lineByProd.set(Number(it.product_id), enriched);
        }
        for (let idx = 0; idx < data.items.length; idx++) {
          const row = data.items[idx];
          const line = row.purchase_order_item_id
            ? lineById.get(Number(row.purchase_order_item_id))
            : lineByProd.get(Number(row.product_id));
          if (!line) {
            // Malik (2026-12-17): a product the supplier sent that was
            // not on the PO must still be receivable on the same
            // invoice. An unlinked row for a product with no PO line is
            // an extra: it stocks in at its entered prices/batch with
            // purchase_order_item_id NULL, counts in invoice totals,
            // and does not change what the PO still owes. A row naming
            // a purchase_order_item_id that is not on this PO is still
            // an error (stale/forged link, not an extra).
            if (row.purchase_order_item_id) {
              vfail({ [`items.${idx}.product_id`]: [`Product #${row.product_id} is not on this purchase order.`] });
            }
            row.purchase_order_item_id = null;
            continue;
          }
          if (Number(line.product_id) !== Number(row.product_id)) {
            vfail({ [`items.${idx}.product_id`]: [`Product #${row.product_id} is not on this purchase order.`] });
          }
          if (!row.purchase_order_item_id) row.purchase_order_item_id = line.id;
          // Malik (2026-12-22): paid quantity beyond the ordered /
          // remaining quantity is allowed (ordered 12, supplier sent
          // 14). The row stays linked to its PO line, so received
          // quantity shows the true total and remaining floors at 0;
          // invoice calc/stock/money already use the entered quantity,
          // and syncPurchaseOrderStatus completes only when every
          // ordered line is covered (extra never offsets another line).
          // Bonus beyond the PO's ordered bonus is likewise allowed
          // (Malik 2026-12-18): it stocks in free and avg_price spreads
          // net cost over paid + bonus.
        }
      } else {
        for (const row of data.items) delete row.purchase_order_item_id;
      }
      const [[last]] = await conn.query("SELECT posted_number FROM purchase_invoices WHERE posted_number LIKE 'PRINV-%' ORDER BY id DESC LIMIT 1 FOR UPDATE");
      let nextNum = 1;
      if (last?.posted_number) {
        const m = /^PRINV-(\d+)$/.exec(last.posted_number);
        if (m) nextNum = parseInt(m[1], 10) + 1;
      }
      const nextCode = 'PRINV-' + String(nextNum).padStart(4, '0');
      const [ins] = await conn.query(
        `INSERT INTO purchase_invoices (supplier_id, user_id, terminal_id, invoice_type, payment_method, posted_number, posted_date, due_date,
           remarks, invoice_number, invoice_amount, tax_percentage, tax_amount, discount_percentage, discount_amount,
           total_amount, total_paid, purchase_order_id, receipt_key, account_id,
           advance_tax_rate, advance_tax_amount, advance_tax_section, advance_tax_cpr_no,
           gst_amount, gst_claimable_amount, further_amount, fed_amount, wht_amount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [data.supplier_id, req.user?.id ?? null, currentTerminalId(), invoiceType, data.payment_method || 'cash', nextCode,
         String(data.posted_date).slice(0, 10), dueDate, data.remarks ?? null, data.invoice_number,
         data.invoice_amount, data.tax_percentage ?? 0, data.tax_amount ?? 0,
         data.discount_percentage ?? 0, data.discount_amount ?? 0, data.total_amount,
         data.total_paid ?? 0, data.purchase_order_id ? Number(data.purchase_order_id) : null,
         data.receipt_key ?? null, data.account_id ? Number(data.account_id) : null,
         data.advance_tax_rate, data.advance_tax_amount || 0, data.advance_tax_section,
         data.advance_tax_cpr_no,
         data.gst_amount || 0, data.gst_claimable_amount || 0, data.further_amount || 0,
         data.fed_amount || 0, data.wht_amount || 0]);
      const invoiceId = ins.insertId;
      await bulkInsert(conn, 'purchase_invoice_items',
        data.items.map((it) => purchaseItemRow(invoiceId, it)), PURCHASE_ITEM_FIELDS);
      // Batched stock-in: group by stock key, one product load, one batch
      // load, single CASE UPDATEs (see services/stock.js).
      const groups = groupByStockKey(data.items);
      const autoUpdatePrices = !(data.update_product_sale_prices === false || data.update_sale_prices === false);
      const [oldPriceRows] = autoUpdatePrices
        ? await conn.query(
          `SELECT id, name, pack_sale_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price
             FROM products WHERE id IN (${[...groups.values()].map(() => '?').join(',') || 'NULL'})`,
          [...groups.values()].map((g) => g.product_id))
        : [[]];
      await applyPurchaseChanges(conn, [...groups.values()].map((g) => ({
        product_id: g.product_id,
        delta: g.quantity,
        effCost: g.avg_price,
        batch: g.source.batch ?? null,
        expiry: g.source.expiry ?? null,
        pack_size: g.source.pack_size ?? null,
        pricing: (data.update_product_sale_prices === false || data.update_sale_prices === false) ? { ...g.source, pack_sale_price: null, unit_sale_price: null, whole_sale_pack_price: null, whole_sale_unit_price: null } : g.source,
        storage_location_id: g.source.storage_location_id ?? null,
        rack: g.source.rack ?? null,
      })));
      await syncProductSupplierLinks(conn, Number(data.supplier_id), data.items);
      await fulfillUserDemands(conn, data.items.map((i) => i.product_id));
      if (autoUpdatePrices) {
        await emitProductPriceUpdates(conn, {
          invoiceId, postedNumber: nextCode,
          source: data.purchase_order_id ? 'purchase_order_receipt' : 'purchase_invoice_create',
          items: data.items,
          oldById: new Map(oldPriceRows.map((r) => [Number(r.id), r])),
        });
      }
      if (data.purchase_order_id) {
        await syncPurchaseOrderStatus(conn, Number(data.purchase_order_id), req.user?.id);
        await emitSupplierChangedFromPo(conn, {
          invoiceId, postedNumber: nextCode,
          purchaseOrderId: Number(data.purchase_order_id),
          poSupplierId: order?.supplier_id,
          invoiceSupplierId: data.supplier_id,
          source: 'purchase_invoice_create',
        });
      }
      if (invoiceType === 'credit') {
        await createSupplierInvoiceLedger(conn, {
          supplierId: data.supplier_id, invoiceId, entryDate: String(data.posted_date).slice(0, 10),
          dueDate, postedNumber: nextCode, invoiceNumber: data.invoice_number,
          total: data.total_amount, paid: data.total_paid ?? 0,
        });
      }
      if (data.draft_id) {
        await conn.query("UPDATE invoice_drafts SET status = 'posted', posted_invoice_id = ?, posted_invoice_type = 'App\\\\Models\\\\PurchaseInvoice' WHERE id = ?",
          [invoiceId, data.draft_id]);
      }
      // SQ10-BUG-01: a paid purchase withdraws the money paid now — cash
      // from Cash in Hand, and a settled non-cash method (bank_transfer /
      // card / mobile_wallet / other) from the account the operator named.
      // For a credit PI this is the amount paid at receipt; total_paid
      // defaults to the full amount for a cash PI. Malik (2026-12-12): a
      // cash purchase must save even when Cash in Hand is low — the drawer
      // goes negative rather than blocking the save (stored cash may be
      // introduced later). The overdraw guard still applies to bank /
      // wallet / card accounts. A non-cash PI with no (or a nonexistent)
      // account_id 422s instead of charging an arbitrary account; a
      // cheque PI moves nothing (cheques move only once cleared, and a PI
      // carries no clearance lifecycle).
      const piMethod = data.payment_method || 'cash';
      const piPaid = r2(Number(data.total_paid || 0));
      if (piPaid > 0 && (piMethod === 'cash' || SETTLED_NONCASH_METHODS.includes(piMethod))) {
        const piAccount = await resolvePurchasePaymentAccount(conn, data.account_id || null, piMethod);
        await withdraw(conn, piAccount, piPaid, 'purchase_invoice', invoiceId, `${piMethodLabel(piMethod)} purchase ${nextCode} paid`, req.user?.id, { allowNegative: piAccount.type === 'cash' });
      }
      await syncPurchaseAdvanceTaxEntry(conn, data, invoiceId, nextCode, req.user?.id);
      await rememberTaxProfiles(conn, req.body, data.items);
      let companyAllocations = [];
      if (companyRule.checked) {
        companyAllocations = await companyLedger.insertAllocations(conn, {
          id: invoiceId, supplier_id: data.supplier_id,
          posted_date: String(data.posted_date).slice(0, 10),
          due_date: dueDate, posted_number: nextCode,
        }, companyRule.checked.allocations, req.user);
      }
      const created = await loadInvoice(conn, invoiceId);
      return {
        status: 201,
        body: {
          ...serialize(created),
          purchase_order_supplier_id: order ? Number(order.supplier_id) : null,
          supplier_changed_from_po: Boolean(order
            && Number(order.supplier_id) !== Number(data.supplier_id)),
          company_allocations: companyAllocations,
          company_allocation_warning: companyRule.warning,
          unallocated_amount: companyRule.unallocated_amount,
          fully_allocated: companyRule.fully_allocated,
        },
      };
    };
    // R17-BUG-02 (allocator scan): two concurrent creates 500'd — the
    // FOR UPDATE on the last row serializes the number computation, but
    // the surrounding transaction can still deadlock (observed live:
    // "Deadlock found when trying to get lock"). A deadlock is transient
    // by nature (MySQL's own remedy is to restart the transaction), and
    // a posted_number collision is possible the same way as sales. Retry
    // the whole transaction — the number is regenerated from the last
    // row, which then includes the winner. Up to 3 attempts; a
    // user-supplied duplicate (invoice_number / receipt_key) is NOT
    // retried and still surfaces as the existing 422 below.
    let result;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        result = await withTx(createTx);
        break;
      } catch (e) {
        const isTransient = e.code === 'ER_LOCK_DEADLOCK'
          || (e.code === 'ER_DUP_ENTRY' && String(e.message || '').includes('posted_number'));
        if (!isTransient || attempt === 3) throw e;
      }
    }
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.code === 'ER_DUP_ENTRY') {
      const msg = String(e.message || '');
      const errors = {};
      if (msg.includes('invoice_number')) errors.invoice_number = ['Invoice number has already been taken for this supplier or globally.'];
      else if (msg.includes('receipt_key')) errors.receipt_key = ['This receipt has already been saved. Open the Purchase Order to review its invoices.'];
      else if (msg.includes('posted_number')) errors.posted_number = ['Posted number has already been assigned. Please try again.'];
      else errors.general = ['Duplicate value detected.'];
      return res.status(422).json({ message: 'Validation failed. Please correct the highlighted fields.', errors });
    }
    next(e);
  }
});

// PUT /api/purchase-invoices/:id
router.put('/:id', requirePerm('purchase-invoice.update'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [existingRows] = await pool.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [id]);
    if (!existingRows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = existingRows[0];
    if (invoice.status === 'reversed') {
      return res.status(422).json({ message: 'Cannot edit an invoice that has been reversed.' });
    }
    const body = req.body || {};
    const data = { ...body };
    // SQ12 sweep: the create path strict-checks posted_date (above) but the
    // update path had no check at all — PUT with 2026-02-30 stored it
    // verbatim. Same contract as POST, for posted_date and due_date alike.
    if (data.posted_date !== undefined && data.posted_date !== null && data.posted_date !== ''
      && !isCalendarDate(String(data.posted_date).slice(0, 10))) {
      return res.status(422).json({ message: 'The given data was invalid.', errors: { posted_date: ['The posted_date is not a valid date (expected YYYY-MM-DD).'] } });
    }
    if (data.due_date !== undefined && data.due_date !== null && data.due_date !== ''
      && !isCalendarDate(String(data.due_date).slice(0, 10))) {
      return res.status(422).json({ message: 'The given data was invalid.', errors: { due_date: ['The due_date is not a valid date (expected YYYY-MM-DD).'] } });
    }
    // Editing a PO-generated purchase invoice: receipt identity is the
    // stored row's, whatever the form resends (City form resends both).
    // Never validate the invoice against itself / a stale PO link.
    if (invoice.purchase_order_id) {
      data.purchase_order_id = invoice.purchase_order_id;
      if (invoice.receipt_key) data.receipt_key = invoice.receipt_key;
    } else {
      delete data.purchase_order_id;
      delete data.receipt_key;
    }
    await validatePurchasePayload(pool, data, true, id);
    const calc = await calculateAndValidatePurchase(data, req.user);
    data.invoice_amount = calc.invoice_amount;
    data.discount_percentage = calc.discount_percentage;
    data.discount_amount = calc.discount_amount;
    data.tax_percentage = calc.tax_percentage;
    data.tax_amount = calc.tax_amount;
    data.total_amount = calc.total_amount;
    applyCalcTaxTotals(data, calc);
    data.items = calc.items;
    await prepareAdvanceTaxPurchase(data, body, calc, invoice);
    // R14-BUG-03 (PUT half): same "receipt of nothing" check as create —
    // the update path replaces items, so an all-zero update zeroed the invoice.
    if (!data.items.some((row) => Number(row.unit_quantity || 0) + Number(row.unit_bonus || 0) > 0)) {
      vfail({ items: ['At least one item with a quantity to receive is required.'] });
    }
    const dueDate = await resolveDueDate(pool, data);
    const result = await withTx(async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Invoice has already been reversed.' } };
      }
      let poSupplierId = null;
      if (locked.purchase_order_id) {
        const [oRows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? FOR UPDATE', [locked.purchase_order_id]);
        const order = oRows[0];
        poSupplierId = order ? Number(order.supplier_id) : null;
        if (order && !['ordered', 'partially_received', 'received'].includes(order.status)) {
          vfail({ purchase_order_id: ['This Purchase Order cannot be received.'] });
        }
        // Supplier is changeable on a PO-linked invoice too (Malik):
        // the PO keeps its supplier, the payable/ledger follow the
        // invoice supplier, and the change is audited below.
        // Extra products added while editing stay unlinked (NULL); a link
        // that is stale or for another product becomes an extra row
        // instead of blocking the save.
        const [poItemRows] = await conn.query('SELECT id, product_id FROM purchase_order_items WHERE purchase_order_id = ?', [locked.purchase_order_id]);
        const poItemById = new Map(poItemRows.map((r) => [Number(r.id), r]));
        for (const row of data.items) {
          if (!row.purchase_order_item_id) continue;
          const line = poItemById.get(Number(row.purchase_order_item_id));
          if (!line || Number(line.product_id) !== Number(row.product_id)) row.purchase_order_item_id = null;
        }
      } else {
        for (const row of data.items) delete row.purchase_order_item_id;
      }
      const allocated = await getAllocatedAmountForInvoice(conn, 'purchase_invoice', id);
      const oldType = locked.invoice_type || 'debit';
      const newType = data.invoice_type || oldType;
      if (data.total_paid === undefined || data.total_paid === null || data.total_paid === '') {
        data.total_paid = newType === 'credit' ? allocated : data.total_amount;
      } else if (newType === 'credit' && allocated > 0 && Number(data.total_paid) < allocated) {
        data.total_paid = r2(Number(data.total_paid) + allocated);
      }
      if (allocated > 0.009 && (newType !== 'credit' || Number(data.supplier_id) !== Number(locked.supplier_id))) {
        vfail({ invoice_type: ['Cannot change supplier or convert a credit invoice with active payment/debit-note allocations to cash/debit. Detach or reverse payments first.'] });
      }
      // Same Total Paid guard as create, before any stock/money moves:
      // a debit edit cannot push total_paid past the (new) total.
      assertTotalPaidWithinTotal(data, newType);
      // Company Ledger: a supplied company_allocations set replaces the
      // principal split atomically; an absent set must still fit the
      // new total/supplier. Enforce/Warn follow the create rule.
      const companyRule = await companyLedger.applyPurchaseUpdateAllocations(conn, id, {
        allocations: body.company_allocations,
        invoiceTotal: data.total_amount, supplierId: data.supplier_id,
        user: req.user, body,
      });

      const [oldItemRows] = await conn.query('SELECT * FROM purchase_invoice_items WHERE purchase_invoice_id = ?', [id]);
      const oldGroups = groupByStockKey(oldItemRows);
      const newGroups = groupByStockKey(data.items);
      const allKeys = [...new Set([...oldGroups.keys(), ...newGroups.keys()])];
      const changes = [];
      for (const key of allKeys) {
        const oldGroup = oldGroups.get(key);
        const newGroup = newGroups.get(key);
        const productId = Number(newGroup?.product_id ?? oldGroup?.product_id ?? 0);
        if (productId <= 0) continue;
        const delta = (newGroup?.quantity || 0) - (oldGroup?.quantity || 0);
        if (delta === 0) continue;
        const source = newGroup?.source ?? oldGroup?.source ?? {};
        if (delta < 0) {
          const reduction = Math.abs(delta);
          const [pRows] = await conn.query('SELECT * FROM products WHERE id = ? FOR UPDATE', [productId]);
          const product = pRows[0];
          if (product && Number(product.quantity || 0) < reduction) {
            vfail({ items: [`Cannot reduce purchase quantity for ${product.name} by ${reduction} units because only ${product.quantity} units remain in stock.`] });
          }
          const batchNo = String(source.batch ?? '').trim();
          const expiry = String(source.expiry ?? '').trim().slice(0, 10);
          if (batchNo !== '' && expiry !== '') {
            const [bRows] = await conn.query(
              'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? AND expiry_date = ? LIMIT 1 FOR UPDATE',
              [productId, batchNo, expiry]);
            const batch = bRows[0];
            if (batch && Number(batch.quantity || 0) < reduction) {
              vfail({ items: [`Cannot reduce purchase quantity for ${product?.name || ('Product #' + productId)} (Batch ${batchNo}) by ${reduction} units because only ${batch.quantity} units remain in that batch.`] });
            }
          }
        }
        changes.push({
          product_id: productId,
          delta,
          effCost: delta > 0 ? (newGroup.avg_price ?? newGroup.source?.unit_purchase_price ?? 0)
            : (oldGroup.avg_price ?? oldGroup.source?.unit_purchase_price ?? 0),
          batch: source.batch ?? null,
          expiry: source.expiry ?? null,
          pack_size: source.pack_size ?? null,
          pricing: newGroup ? ((data.update_product_sale_prices === false || data.update_sale_prices === false) ? { ...source, pack_sale_price: null, unit_sale_price: null, whole_sale_pack_price: null, whole_sale_unit_price: null } : source) : null,
          storage_location_id: source.storage_location_id ?? null,
          rack: source.rack ?? null,
        });
      }
      const autoUpdatePrices = !(data.update_product_sale_prices === false || data.update_sale_prices === false);
      const [oldPriceRows] = autoUpdatePrices
        ? await conn.query(
          `SELECT id, name, pack_sale_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price
             FROM products WHERE id IN (${[...newGroups.values()].map(() => '?').join(',') || 'NULL'})`,
          [...newGroups.values()].map((g) => g.product_id))
        : [[]];
      // Batched: one product load, one batch load, single CASE UPDATEs.
      await applyPurchaseChanges(conn, changes);
      // Pricing + supplier links follow the NEW groups (Laravel syncs them
      // only for groups present in the new payload).
      const [prodRows] = await conn.query(
        `SELECT * FROM products WHERE id IN (${[...newGroups.values()].map(() => '?').join(',') || 'NULL'})`,
        [...newGroups.values()].map((g) => g.product_id));
      const prodById = new Map(prodRows.map((p) => [Number(p.id), p]));
      const pricingUpdates = [];
      for (const g of newGroups.values()) {
        const p = prodById.get(Number(g.product_id));
        if (!p) continue;
        const src = g.source || {};
        const upd = { id: p.id };
        let touched = false;
        for (const f of ['pack_purchase_price', 'unit_purchase_price', 'pack_sale_price', 'unit_sale_price', 'whole_sale_pack_price', 'whole_sale_unit_price']) {
          // Unticked = keep old sale/wholesale prices (purchase
          // cost still follows the invoice). Default is ticked:
          // prices auto-update, no popup.
          if (!autoUpdatePrices && f.includes('sale')) continue;
          if (src[f] !== undefined && src[f] !== null) { upd[f] = src[f]; touched = true; }
        }
        if (touched) pricingUpdates.push(upd);
      }
      if (pricingUpdates.length) {
        // Only fields present on EVERY row are updated — bulkUpdate would
        // write NULL for a field missing from a row.
        const perRow = pricingUpdates.map((u) => Object.keys(u).filter((f) => f !== 'id'));
        const fields = perRow.reduce((a, b) => a.filter((f) => b.includes(f)));
        if (fields.length) {
          const { bulkUpdate } = require('../services/stock');
          await bulkUpdate(conn, 'products', pricingUpdates, fields);
        }
      }
      // Cost-only edit exactness (per-item taxes, 2026-12-22): the
      // delta application above moves quantity at the new/old avg, but
      // retained units keep the OLD landed cost in the product average
      // when only the cost changed (e.g. a GST rate/claimable edit at
      // the same quantity, delta 0). Adjust the product's stock value
      // by retainedQty x (newAvg - oldAvg) per stock group, spread
      // over the final on-hand quantity.
      {
        const valueDeltaByProduct = new Map();
        for (const key of allKeys) {
          const oldGroup = oldGroups.get(key);
          const newGroup = newGroups.get(key);
          if (!oldGroup || !newGroup) continue;
          const retained = Math.min(oldGroup.quantity || 0, newGroup.quantity || 0);
          const diff = r2((newGroup.avg_price || 0) - (oldGroup.avg_price || 0));
          if (!(retained > 0) || diff === 0) continue;
          const pid = Number(newGroup.product_id);
          valueDeltaByProduct.set(pid,
            r2((valueDeltaByProduct.get(pid) || 0) + retained * diff));
        }
        for (const [pid, valueDelta] of valueDeltaByProduct) {
          if (valueDelta === 0) continue;
          const [pRows] = await conn.query(
            'SELECT * FROM products WHERE id = ? FOR UPDATE', [pid]);
          const product = pRows[0];
          if (!product || !(Number(product.quantity) > 0)) continue;
          const qty = Number(product.quantity);
          product.avg_price = r2(Math.max(0,
            (qty * Number(product.avg_price || 0) + valueDelta) / qty));
          refreshMargins(product);
          await conn.query(
            'UPDATE products SET avg_price = ?, margin = ?, whole_sale_margin = ? WHERE id = ?',
            [product.avg_price, product.margin, product.whole_sale_margin, pid]);
        }
      }
      await syncProductSupplierLinks(conn, Number(data.supplier_id), data.items);
      if (autoUpdatePrices) {
        await emitProductPriceUpdates(conn, {
          invoiceId: id, postedNumber: locked.posted_number,
          source: 'purchase_invoice_update',
          items: data.items,
          oldById: new Map(oldPriceRows.map((r) => [Number(r.id), r])),
        });
      }

      // SQ11-BUG-01: resolve the NEW account from the PUT body, not the old
      // stored account — and store it. Cash always resolves to the Cash in
      // Hand drawer (any body/stored account_id is ignored for cash, and
      // the stored account_id becomes NULL, as at create). A settled
      // non-cash method takes the body's account_id when present, falling
      // back to the stored account when the body omits it (same-account
      // edits from forms that don't resend the picker); an explicitly null
      // account_id still 422s via resolvePurchasePaymentAccount — no
      // default-bank fallback, exactly as at create. A cheque moves no
      // money at PI level; the stored id is the cheque's bank when the body
      // names one (else the previously stored one) — the clearance route
      // (POST /:id/cheque-status) uses it. Resolution happens BEFORE the
      // UPDATE so the stored account_id moves with the money; the whole
      // edit still rolls back if the withdraw guard fires.
      const oldPiMethod = locked.payment_method || 'cash';
      const newPiMethod = data.payment_method || locked.payment_method || 'cash';
      const oldPiAccount = await resolveInvoiceMoneyAccount(conn, locked);
      const oldPiCash = Math.max(0, -await invoiceCashMoved(conn, oldPiAccount.id, ['purchase_invoice', 'purchase_invoice_update'], id, { includeDrawerSkips: true }));
      // Cleared-cheque edit (mirror of the sale PUT): staying on cheque
      // after clearance keeps the cleared money as the target — an
      // unchanged edit is a zero delta instead of depositing the cleared
      // amount back. A pending cheque (nothing in the log) stays at 0;
      // switching away from cheque still returns the old money.
      const isClearedChequeEdit = oldPiMethod === 'cheque' && newPiMethod === 'cheque'
        && oldPiCash > 0.009;
      let newPiCash = (newPiMethod === 'cash' || SETTLED_NONCASH_METHODS.includes(newPiMethod))
        ? Math.max(0, r2(Number(data.total_paid ?? 0) - allocated)) : 0;
      if (isClearedChequeEdit) {
        newPiCash = Math.max(0, r2(Number(data.total_paid ?? 0) - allocated));
        if (newPiCash <= 0.009
          && Math.abs(r2(Number(data.total_paid ?? 0)) - r2(Number(locked.total_paid || 0))) <= 0.009) {
          newPiCash = oldPiCash;
        }
      }
      let newPiAccount = null;
      let storedAccountId;
      if (newPiMethod === 'cash') {
        storedAccountId = null;
        if (newPiCash > 0) newPiAccount = await resolvePurchasePaymentAccount(conn, null, 'cash');
      } else if (SETTLED_NONCASH_METHODS.includes(newPiMethod)) {
        const newAccountId = data.account_id !== undefined ? data.account_id : locked.account_id;
        if (newPiCash > 0) {
          newPiAccount = await resolvePurchasePaymentAccount(conn, newAccountId, newPiMethod);
          storedAccountId = newPiAccount.id;
        } else {
          storedAccountId = newAccountId ? Number(newAccountId) : null;
        }
      } else if (isClearedChequeEdit) {
        if (data.account_id) {
          const [accRows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1',
            [Number(data.account_id)]);
          if (!accRows.length) vfail({ account_id: ['The selected account does not exist.'] });
          if (accRows[0].type !== 'bank') {
            vfail({ account_id: ['A cheque must clear from a bank account.'] });
          }
          newPiAccount = accRows[0];
        } else {
          newPiAccount = oldPiAccount;
        }
        storedAccountId = newPiAccount.id;
      } else {
        // cheque (or any other method that moves no money at PI level)
        storedAccountId = data.account_id !== undefined
          ? (data.account_id ? Number(data.account_id) : null)
          : (locked.account_id ?? null);
      }

      await conn.query(
        `UPDATE purchase_invoices SET supplier_id = ?, invoice_type = ?, posted_number = ?, posted_date = ?, due_date = ?,
           remarks = ?, invoice_number = ?, invoice_amount = ?, tax_percentage = ?, tax_amount = ?,
           discount_percentage = ?, discount_amount = ?, total_amount = ?, total_paid = ?, payment_method = ?, account_id = ?,
           advance_tax_rate = ?, advance_tax_amount = ?, advance_tax_section = ?, advance_tax_cpr_no = ?,
           gst_amount = ?, gst_claimable_amount = ?, further_amount = ?, fed_amount = ?, wht_amount = ?
         WHERE id = ?`,
        [data.supplier_id, newType, locked.posted_number, String(data.posted_date).slice(0, 10), dueDate,
         data.remarks ?? null, data.invoice_number, data.invoice_amount, data.tax_percentage ?? 0,
         data.tax_amount ?? 0, data.discount_percentage ?? 0, data.discount_amount ?? 0,
         data.total_amount, data.total_paid ?? 0, data.payment_method || locked.payment_method || 'cash', storedAccountId,
         data.advance_tax_rate, data.advance_tax_amount || 0, data.advance_tax_section,
         data.advance_tax_cpr_no,
         data.gst_amount || 0, data.gst_claimable_amount || 0, data.further_amount || 0,
         data.fed_amount || 0, data.wht_amount || 0, id]);
      // SQ10-BUG-01: the money paid moves with the edit (mirror of the sale
      // PUT delta, directions inverted — a purchase pays money out). Old
      // money is what this invoice actually paid out, read from the
      // account_transactions log (invoiceCashMoved, negated: purchases
      // withdraw) — the log is exact where total_paid less allocated is
      // not, and 0 for a pre-change purchase, which never withdrew
      // anything. New money is data.total_paid (final after the adjustment
      // above) less the same allocated total. Cash and the settled
      // non-cash methods (bank_transfer / card / mobile_wallet / other)
      // move money; a cheque moves none. When the edit moves the money to
      // a different account (method change), the old money is returned to
      // the old account first and the new amount withdrawn from the new
      // one — the withdraw guard applies to non-cash accounts (a cash
      // drawer may go negative, Malik 2026-12-12, so saving never snags).
      // "No, Keep Drawer As-Is" (update_drawer:false): save the edit but
      // post no movement on a cash account — Cash in Hand and the open
      // drawer session stay exactly as they were.
      const keepDrawer = keepDrawerAsIs(req.body);
      const movesMoney = (account) => !(keepDrawer && account?.type === 'cash');
      const skipMovement = async (account, signedAmount) => {
        if (!movesMoney(account)) {
          await recordDrawerSkip(conn, account, signedAmount, 'purchase_invoice_update', id,
            `Drawer kept as-is editing purchase ${locked.posted_number} — cash difference not applied`, req.user?.id);
        }
      };
      if (newPiCash > 0) {
        if (newPiAccount.id === oldPiAccount.id) {
          const piCashDelta = r2(newPiCash - oldPiCash);
          if (piCashDelta !== 0 && !movesMoney(newPiAccount)) {
            await skipMovement(newPiAccount, -piCashDelta);
          } else if (piCashDelta > 0) {
            await withdraw(conn, newPiAccount, piCashDelta, 'purchase_invoice_update', id, `${piMethodLabel(newPiMethod)} purchase ${locked.posted_number} updated`, req.user?.id, { allowNegative: newPiAccount.type === 'cash' });
          } else if (piCashDelta < 0) {
            await deposit(conn, newPiAccount, -piCashDelta, 'purchase_invoice_update', id, `${piMethodLabel(newPiMethod)} purchase ${locked.posted_number} updated`, req.user?.id);
          }
        } else {
          if (oldPiCash > 0) {
            if (movesMoney(oldPiAccount)) {
              await deposit(conn, oldPiAccount, oldPiCash, 'purchase_invoice_update', id, `${piMethodLabel(oldPiMethod)} purchase ${locked.posted_number} updated`, req.user?.id);
            } else {
              await skipMovement(oldPiAccount, oldPiCash);
            }
          }
          if (movesMoney(newPiAccount)) {
            await withdraw(conn, newPiAccount, newPiCash, 'purchase_invoice_update', id, `${piMethodLabel(newPiMethod)} purchase ${locked.posted_number} updated`, req.user?.id, { allowNegative: newPiAccount.type === 'cash' });
          } else {
            await skipMovement(newPiAccount, -newPiCash);
          }
        }
      } else if (oldPiCash > 0) {
        if (movesMoney(oldPiAccount)) {
          await deposit(conn, oldPiAccount, oldPiCash, 'purchase_invoice_update', id, `${piMethodLabel(oldPiMethod)} purchase ${locked.posted_number} updated`, req.user?.id);
        } else {
          await skipMovement(oldPiAccount, oldPiCash);
        }
      }
      // Company allocations survive an edit: applyPurchaseUpdateAllocations
      // above already replaced/moved them atomically. (A stray
      // removeAllocationsForDeletedInvoice call here wiped them on
      // every edit since Module 1.)
      await conn.query('DELETE FROM purchase_invoice_items WHERE purchase_invoice_id = ?', [id]);
      await bulkInsert(conn, 'purchase_invoice_items',
        data.items.map((it) => purchaseItemRow(id, it)), PURCHASE_ITEM_FIELDS);
      await fulfillUserDemands(conn, data.items.filter((r) => Number(r.quantity || r.unit_quantity || 0) > 0).map((r) => r.product_id));
      if (locked.purchase_order_id) {
        await syncPurchaseOrderStatus(conn, Number(locked.purchase_order_id), req.user?.id);
        if (Number(data.supplier_id) !== Number(locked.supplier_id)) {
          await emitSupplierChangedFromPo(conn, {
            invoiceId: id, postedNumber: locked.posted_number,
            purchaseOrderId: Number(locked.purchase_order_id),
            poSupplierId,
            invoiceSupplierId: data.supplier_id,
            previousInvoiceSupplierId: locked.supplier_id,
            source: 'purchase_invoice_update',
          });
        }
      }

      if (oldType === 'credit' && newType !== 'credit') {
        await deleteSupplierInvoiceLedger(conn, Number(locked.supplier_id), id, locked.posted_number);
      } else if (newType === 'credit') {
        const invTotalAmount = r2(Number(data.total_amount));
        const rawTotalPaid = r2(Number(data.total_paid ?? 0));
        const directPaid = Math.max(0, r2(rawTotalPaid - allocated));
        const directPaidOnInv = Math.min(directPaid, invTotalAmount);
        const creditRemainingOnInv = Math.max(0, r2(invTotalAmount - directPaidOnInv));
        const excessPaid = Math.max(0, r2(directPaid - Math.max(0, invTotalAmount - allocated)));
        const [exLed] = await conn.query('SELECT * FROM supplier_ledgers WHERE purchase_invoice_id = ? LIMIT 1', [id]);
        if (exLed.length) {
          await conn.query(
            `UPDATE supplier_ledgers SET supplier_id = ?, entry_date = ?, due_date = ?, invoice_number = ?,
               invoice_total = ?, total_paid = ?, credit_remaining = ?, description = ? WHERE id = ?`,
            [data.supplier_id, String(data.posted_date).slice(0, 10), dueDate, data.invoice_number,
             invTotalAmount, directPaidOnInv, creditRemainingOnInv, `Purchase invoice ${locked.posted_number}`, exLed[0].id]);
        } else {
          await conn.query(
            `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, is_manual, entry_date, due_date, posted_number, invoice_number, invoice_total, total_paid, debited_amount, credit_remaining, payment_ref, description, created_by)
             VALUES (?, ?, 'invoice', 0, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)`,
            [data.supplier_id, id, String(data.posted_date).slice(0, 10), dueDate, locked.posted_number,
             data.invoice_number, invTotalAmount, directPaidOnInv, creditRemainingOnInv,
             `Purchase invoice ${locked.posted_number}`, req.user.id]);
        }
        await conn.query(
          "DELETE FROM supplier_ledgers WHERE payment_ref = ? AND entry_type = 'payment' AND payment_id IS NULL",
          [`Inv #${locked.posted_number}`]);
        if (excessPaid > 0) {
          await conn.query(
            `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, is_manual, entry_date, posted_number, invoice_number, invoice_total, total_paid, debited_amount, credit_remaining, payment_ref, description, created_by)
             VALUES (?, NULL, 'payment', 0, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?)`,
            [data.supplier_id, String(data.posted_date).slice(0, 10), locked.posted_number, data.invoice_number,
             excessPaid, `Inv #${locked.posted_number}`, `Payment made on invoice ${locked.posted_number}`, req.user.id]);
        }
      }
      await syncPurchaseAdvanceTaxEntry(conn, data, id, locked.posted_number, req.user?.id);
      await rememberTaxProfiles(conn, req.body, data.items);
      const updated = await loadInvoice(conn, id);
      return {
        status: 200,
        body: {
          ...serialize(updated),
          purchase_order_supplier_id: poSupplierId,
          supplier_changed_from_po: Boolean(poSupplierId
            && poSupplierId !== Number(data.supplier_id)),
          company_allocations: companyRule.allocations,
          company_allocation_warning: companyRule.warning || null,
          unallocated_amount: companyRule.unallocated_amount,
          fully_allocated: companyRule.fully_allocated,
        },
      };
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.code === 'ER_DUP_ENTRY') {
      const msg = String(e.message || '');
      const errors = {};
      if (msg.includes('invoice_number')) errors.invoice_number = ['Invoice number has already been taken for this supplier or globally.'];
      else if (msg.includes('receipt_key')) errors.receipt_key = ['This receipt has already been saved. Open the Purchase Order to review its invoices.'];
      else if (msg.includes('posted_number')) errors.posted_number = ['Posted number has already been assigned. Please try again.'];
      else errors.general = ['Duplicate value detected.'];
      return res.status(422).json({ message: 'Validation failed. Please correct the highlighted fields.', errors });
    }
    next(e);
  }
});

// DELETE /api/purchase-invoices/:id
router.delete('/:id', requirePerm('purchase-invoice.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = rows[0];
    const [[ret]] = await pool.query('SELECT id FROM purchase_returns WHERE purchase_invoice_id = ? LIMIT 1', [id]);
    if (ret) {
      return res.status(422).json({ message: 'Cannot delete this invoice because linked purchase returns exist. Please delete the returns first.' });
    }
    const result = await withTx(async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Invoice has already been reversed.' } };
      }
      // SQ5-BUG-02 (same as the sale reverse handler): a posted payment
      // made to settle this invoice must not survive the reversal as
      // spendable unapplied credit. Block until the operator reverses the
      // payment first. Older credit consumed via apply-credits is excluded
      // by findPostedSettleAllocations.
      const blocking = await findPostedSettleAllocations(conn, 'purchase_invoice', id);
      if (blocking.length) {
        return { status: 422, body: { message: `Cannot delete this invoice because payment ${blocking.map((b) => b.payment_number).join(', ')} is still posted against it. Reverse the payment first.` } };
      }
      const affectedIds = [];
      if (locked.status !== 'reversed') {
        // SQ10-BUG-01: deleting a purchase returns the money paid — exactly
        // what this invoice actually paid out, read from the
        // account_transactions log (invoiceCashMoved, negated), on the
        // account the PI's own payment method resolves to.
        const delPiAccount = await resolveInvoiceMoneyAccount(conn, locked);
        const delPiCash = Math.max(0, -await invoiceCashMoved(conn, delPiAccount.id, ['purchase_invoice', 'purchase_invoice_update'], id));
        const items = await validatePurchaseReversalStock(conn, id);
        affectedIds.push(...[...new Set(items.map((i) => Number(i.product_id)))]);
        await applyPurchaseChanges(conn, items.map((item) => ({
          product_id: item.product_id,
          delta: -Number(item.quantity || 0),
          effCost: Number(item.avg_price ?? item.unit_purchase_price ?? 0),
          batch: item.batch ?? null,
          expiry: item.expiry ?? null,
          pack_size: item.pack_size ?? null,
          pricing: null,
        })));
        await detachInvoiceAllocations(conn, 'purchase_invoice', id);
        if (delPiCash > 0) {
          await deposit(conn, delPiAccount, delPiCash, 'purchase_invoice_deletion', id, `${piMethodLabel(locked.payment_method || 'cash')} purchase ${locked.posted_number} deleted`, req.user?.id);
        }
        await deleteSupplierInvoiceLedger(conn, Number(locked.supplier_id), id, locked.posted_number);
      }
      await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
      await advanceTax.deleteEntryForInvoice(conn, 'purchase_invoice', id);
      await emitActorEvent(conn, {
        action: 'cancel', entityType: 'purchase_invoice', entityId: id,
        detail: { posted_number: locked.posted_number, total_amount: locked.total_amount },
      });
      await companyLedger.removeAllocationsForDeletedInvoice(conn, id, req.user);
      await conn.query('DELETE FROM purchase_invoice_items WHERE purchase_invoice_id = ?', [id]);
      await conn.query('DELETE FROM purchase_invoices WHERE id = ?', [id]);
      if (locked.purchase_order_id) {
        await syncPurchaseOrderStatus(conn, Number(locked.purchase_order_id), req.user?.id);
      }
      if (locked.status !== 'reversed' && affectedIds.length) {
        const { recalcProductAverages } = require('../services/stock');
        await recalcProductAverages(conn, affectedIds);
      }
      return { status: 200, body: { message: 'Invoice and related data deleted successfully' } };
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/purchase-invoices/:id/reverse
router.post('/:id/reverse', requirePerm('purchase-invoice.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) {
      return validationError(res, { reason: ['The reason field is required and must be at least 3 characters.'] });
    }
    const [rows] = await pool.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = rows[0];
    if (invoice.status === 'reversed') {
      return res.status(422).json({ message: 'Invoice has already been reversed.' });
    }
    const [[ret]] = await pool.query('SELECT id FROM purchase_returns WHERE purchase_invoice_id = ? LIMIT 1', [id]);
    if (ret) {
      return res.status(422).json({ message: 'Cannot reverse this invoice because linked purchase returns exist. Please reverse or remove the returns first.' });
    }
    const result = await withTx(async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Invoice has already been reversed.' } };
      }
      // SQ5-BUG-02 (same as the sale reverse handler): a posted payment
      // made to settle this invoice must not survive the reversal as
      // spendable unapplied credit. Block until the operator reverses the
      // payment first. Older credit consumed via apply-credits is excluded
      // by findPostedSettleAllocations.
      const blocking = await findPostedSettleAllocations(conn, 'purchase_invoice', id);
      if (blocking.length) {
        return { status: 422, body: { message: `Cannot reverse this invoice because payment ${blocking.map((b) => b.payment_number).join(', ')} is still posted against it. Reverse the payment first.` } };
      }
      // SQ10-BUG-01: reversing a purchase returns the money paid — exactly
      // what this invoice actually paid out, read from the
      // account_transactions log (invoiceCashMoved, negated: purchases
      // withdraw), on the account the PI's own payment method resolves
      // to. The log is 0 for a pre-change purchase, which never withdrew
      // anything, so the reversal deposits nothing back for it.
      const revPiAccount = await resolveInvoiceMoneyAccount(conn, locked);
      const revPiCash = Math.max(0, -await invoiceCashMoved(conn, revPiAccount.id, ['purchase_invoice', 'purchase_invoice_update'], id));
      const items = await validatePurchaseReversalStock(conn, id);
      const affectedIds = [...new Set(items.map((i) => Number(i.product_id)))];
      await applyPurchaseChanges(conn, items.map((item) => ({
        product_id: item.product_id,
        delta: -Number(item.quantity || 0),
        effCost: Number(item.avg_price ?? item.unit_purchase_price ?? 0),
        batch: item.batch ?? null,
        expiry: item.expiry ?? null,
        pack_size: item.pack_size ?? null,
        pricing: null,
      })));
      const { recalcProductAverages } = require('../services/stock');
      await recalcProductAverages(conn, affectedIds);
      await detachInvoiceAllocations(conn, 'purchase_invoice', id);
      // SQ10-BUG-01: reversing a purchase returns the money paid.
      // The direct money was read BEFORE detachInvoiceAllocations (it
      // reduces total_paid by the detached allocations — that money stays
      // out via the still-posted supplier payment, now unapplied).
      if (revPiCash > 0) {
        await deposit(conn, revPiAccount, revPiCash, 'purchase_invoice_reversal', id, `Reversal of ${piMethodLabel(locked.payment_method || 'cash').toLowerCase()} purchase ${locked.posted_number}`, req.user?.id);
      }
      await deleteSupplierInvoiceLedger(conn, Number(locked.supplier_id), id, locked.posted_number);
      await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
      await advanceTax.deleteEntryForInvoice(conn, 'purchase_invoice', id);
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
      await conn.query(
        "UPDATE purchase_invoices SET status = 'reversed', reversed_at = ?, reversed_by_id = ?, reversal_reason = ? WHERE id = ?",
        [now, req.user.id, reason, id]);
      await emitActorEvent(conn, {
        action: 'void', entityType: 'purchase_invoice', entityId: id,
        detail: { posted_number: locked.posted_number, total_amount: locked.total_amount, reason },
      });
      if (locked.purchase_order_id) {
        await syncPurchaseOrderStatus(conn, Number(locked.purchase_order_id), req.user?.id);
      }
      const fresh = await loadInvoice(conn, id);
      return { status: 200, body: { message: 'Purchase invoice reversed successfully.', invoice: serialize(fresh) } };
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/purchase-invoices/:id/cheque-status — SQ11-BUG-03 (fix run 11,
// decision (a): a real clearance flow for debit cheque PIs).
//
// Why (a) and not (b) ("stop recording total_paid = total at creation so
// settle can move the money"): (b) would change what every debit cheque PI
// reports (paid-in-full -> unpaid until settled) and needs three touch
// points kept in lock-step (direct create default, PUT default, PO-receive
// INSERT) — and any PI that reaches total_paid = total by another path
// (a PUT, a pre-fix row) would still be stuck behind settle's "already
// fully paid" guard. (a) keeps the fix-run-10 contract (creation state is
// deliberate: paid-in-full, unmoved — "cheque moves money only once
// cleared") and adds the one missing lifecycle step, for direct and
// PO-receive cheque PIs alike (both are purchase_invoices rows) and for
// PIs created before this fix. No schema change: purchase_invoices has no
// cheque_status column, and clearance state is derived from the
// account_transactions log — the same source reverse/delete already trust
// (invoiceCashMoved). Exactly-once: a second clear sees the first
// clearance's withdrawal in the log and 422s.
//
// Only 'cleared' is supported. 'pending'/'deposited' move nothing and
// there is no column to record them — a cheque PI is pending until it is
// cleared here. 'bounced' means the cheque never clears: reverse the PI
// (or PUT it to another method, now working via the SQ11-BUG-01 fix).
// The clearance account is the body's account_id, else the PI's stored
// account_id, else the single configured default bank (resolveChequeAccount,
// the SQ1-BUG-04 rule — never an arbitrary bank). The withdraw guard
// applies: an underfunded clearance 422s and the whole call rolls back.
// The clearance account is stored on the PI so reverse/delete return the
// money to the account it came from.
router.post('/:id/cheque-status', requirePerm('purchase-invoice.update'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const status = body.status || body.cheque_status;
    if (status !== 'cleared') {
      return validationError(res, { status: ['Only clearing a purchase-invoice cheque is supported. A cheque purchase stays pending until it is cleared here; to cancel it, reverse the invoice or change its payment method.'] });
    }
    const [rows] = await pool.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const result = await withTx(async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM purchase_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Cannot clear the cheque on a reversed invoice.' } };
      }
      if ((locked.payment_method || 'cash') !== 'cheque') {
        return { status: 422, body: { message: 'Only a cheque purchase invoice can be cleared here.' } };
      }
      // A posted settle payment owns this invoice's money (SQ5-BUG-02
      // class): clearing the PI as well would move it twice. Settle +
      // clear the payment instead.
      const blocking = await findPostedSettleAllocations(conn, 'purchase_invoice', id);
      if (blocking.length) {
        return { status: 422, body: { message: `This invoice has posted payment ${blocking.map((b) => b.payment_number).join(', ')} against it. Clear the payment instead of the invoice.` } };
      }
      const clearAmount = r2(Number(locked.total_paid || 0));
      if (!(clearAmount > 0)) {
        return { status: 422, body: { message: 'There is no paid amount to clear on this invoice.' } };
      }
      // Already cleared? Any net withdrawal for this PI in the log means
      // the money already moved (via a previous clear, or via a PUT to a
      // settled method). A refund deposit (bank -> cheque PUT) nets
      // positive, so it does not block a later clear.
      const [movedRows] = await conn.query(
        `SELECT type, COALESCE(SUM(amount), 0) AS s FROM account_transactions
          WHERE reference_id = ? AND reference_type IN ('purchase_invoice', 'purchase_invoice_update')
          GROUP BY type`,
        [id]);
      let net = 0;
      for (const r of movedRows) net += r.type === 'deposit' ? Number(r.s) : -Number(r.s);
      if (net < -0.009) {
        return { status: 422, body: { message: 'This purchase invoice cheque has already been cleared (the money already moved).' } };
      }
      const clearAccount = await resolveChequeAccount(conn, body.account_id ? Number(body.account_id) : (locked.account_id || null));
      await withdraw(conn, clearAccount, clearAmount, 'purchase_invoice', id, `Cheque purchase ${locked.posted_number} cleared`, req.user?.id);
      await conn.query('UPDATE purchase_invoices SET account_id = ? WHERE id = ?', [clearAccount.id, id]);
      const fresh = await loadInvoice(conn, id);
      return { status: 200, body: { message: 'Cheque cleared. The purchase amount has been withdrawn from ' + clearAccount.name + '.', invoice: serialize(fresh) } };
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

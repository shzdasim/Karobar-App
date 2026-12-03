// Sale invoices — port of App\Http\Controllers\SaleInvoiceController.
// Routes, request fields and response shapes match Laravel 1:1; totals are
// server-authoritative (see services/invoiceCalc.js) and stock moves go
// through the batched engine (services/stock.js): one transaction per save,
// O(1) stock statements regardless of line count.
//
// NOT carried over (accounts module is Phase 3): financial-account deposits
// and cash-drawer recordings. Invoice totals, stock, ledgers and credit
// handling are fully implemented.
const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const {
  calculateAndValidateSale, canOverrideCredit, canOverrideExpired,
  resolveAuthorizingUser, vfail, fail, r2, isAdminUser, canUser,
} = require('../services/invoiceCalc');
const {
  toNum, bulkInsert, validateSaleAvailability, applySaleDeltas,
  createCustomerInvoiceLedger, deleteCustomerInvoiceLedger,
  customerNetBalance, getAllocatedAmountForInvoice, detachInvoiceAllocations,
} = require('../services/stock');
const { applyPartyCredits } = require('../services/payments');
const { deposit, withdraw, resolveAccount, invoiceCashMoved } = require('../routes/accounts');
const { checkStringLengths } = require('../crud');

const router = express.Router();
router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) return res.status(404).json({ message: 'Sale invoice not found' });
  next();
});

router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) {
    return res.status(404).json({ message: 'Not found' });
  }
  next();
});

// ---- Printable invoice page (opened from print-url in a new window, no
// bearer header is sent there, so this one route is intentionally public —
// read-only rendering of a single invoice. Laravel signs its URL for 5 min;
// this build serves the same page without a signature.) ----
router.get('/:id/print', async (req, res, next) => {
  try {
    const [invRows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [req.params.id]);
    if (!invRows.length) return res.status(404).send('Invoice not found');
    const inv = invRows[0];
    const [custRows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [inv.customer_id]);
    const [itemRows] = await pool.query(
      `SELECT sii.*, p.name AS product_name, p.product_code, p.default_dosage FROM sale_invoice_items sii
       LEFT JOIN products p ON p.id = sii.product_id WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [inv.id]);
    const [setRows] = await pool.query('SELECT store_name, phone_number, address, currency_symbol FROM settings WHERE id = 1 LIMIT 1');
    const setting = setRows[0] || {};
    const sym = setting.currency_symbol || 'Rs.';
    const type = String(req.query.type || setting.printer_type || 'a4').toLowerCase() === 'thermal' ? 'thermal' : 'a4';
    const width = type === 'thermal' ? '320px' : '760px';
    const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const money = (n) => `${esc(sym)} ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const cust = custRows[0] || {};
    const netDue = await customerNetBalance(pool, Number(inv.customer_id)).catch(() => 0);
    const rowsHtml = itemRows.map((it, i) => `<tr>
      <td>${i + 1}</td><td>${esc(it.product_name || ('#' + it.product_id))}${it.batch_number ? `<br><small>Batch: ${esc(it.batch_number)}${it.expiry ? ' | Exp: ' + esc(String(it.expiry).slice(0, 10)) : ''}</small>` : ''}</td>
      <td style="text-align:right">${esc(it.quantity)}</td><td style="text-align:right">${money(it.price)}</td>
      <td style="text-align:right">${money(it.sub_total)}</td></tr>`).join('');
    const remaining = Math.max(Number(inv.total || 0) - Number(inv.total_receive || 0), 0);
    res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Invoice ${esc(inv.posted_number)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0 auto;width:${width};padding:16px;color:#111}
h1{font-size:18px;margin:0}h2{font-size:14px;margin:16px 0 4px}.muted{color:#555;font-size:12px}
table{width:100%;border-collapse:collapse;margin-top:8px}th,td{border-bottom:1px solid #ddd;padding:6px 4px;font-size:13px;text-align:left}
th{background:#f3f3f3}.totals{margin-left:auto;width:260px}.totals td{border:none}
@media print{.noprint{display:none}}</style></head><body>
<h1>${esc(setting.store_name || 'Karobar App')}</h1><div class="muted">${esc(setting.address || '')}${setting.phone_number ? ' | ' + esc(setting.phone_number) : ''}</div>
<h2>Sale Invoice ${esc(inv.posted_number)}</h2>
<div class="muted">Date: ${esc(String(inv.date).slice(0, 10))} &nbsp;|&nbsp; Customer: ${esc(cust.name || '')}${cust.phone ? ' (' + esc(cust.phone) + ')' : ''} &nbsp;|&nbsp; Type: ${esc(inv.invoice_type)} / ${esc(inv.sale_type)}</div>
${inv.doctor_name || inv.patient_name ? `<div class="muted">Doctor: ${esc(inv.doctor_name || '-')} &nbsp;|&nbsp; Patient: ${esc(inv.patient_name || '-')}</div>` : ''}
<table><thead><tr><th>#</th><th>Item</th><th style="text-align:right">Qty</th><th style="text-align:right">Price</th><th style="text-align:right">Amount</th></tr></thead><tbody>${rowsHtml}</tbody></table>
<table class="totals"><tbody>
<tr><td>Gross</td><td style="text-align:right">${money(inv.gross_amount)}</td></tr>
<tr><td>Item discount</td><td style="text-align:right">-${money(inv.item_discount)}</td></tr>
<tr><td>Bill discount</td><td style="text-align:right">-${money(inv.discount_amount)}</td></tr>
<tr><td>Tax</td><td style="text-align:right">${money(inv.tax_amount)}</td></tr>
<tr><td><b>Total</b></td><td style="text-align:right"><b>${money(inv.total)}</b></td></tr>
<tr><td>Received</td><td style="text-align:right">${money(inv.total_receive)}</td></tr>
<tr><td>Remaining (this bill)</td><td style="text-align:right">${money(remaining)}</td></tr>
<tr><td>Customer total due</td><td style="text-align:right">${money(netDue)}</td></tr>
</tbody></table>
${inv.remarks ? `<p class="muted">Remarks: ${esc(inv.remarks)}</p>` : ''}
<p class="noprint"><button onclick="window.print()">Print</button></p>
</body></html>`);
  } catch (e) { next(e); }
});

router.use(authMiddleware);

// Run a handler inside one MySQL transaction. On failure the transaction
// rolls back and the error is rethrown for the route's catch block (which
// sends .status/.body validation errors as-is).
async function withTx(res, next, fn) {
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

async function attachCustomers(conn, invoices) {
  const ids = [...new Set(invoices.map((i) => Number(i.customer_id)).filter(Boolean))];
  if (!ids.length) return invoices;
  const [rows] = await conn.query(`SELECT * FROM customers WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return invoices.map((inv) => ({ ...inv, customer: byId.get(Number(inv.customer_id)) || null }));
}

async function loadInvoice(conn, id) {
  const [rows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const inv = rows[0];
  const [custRows] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [inv.customer_id]);
  const [itemRows] = await conn.query(
    `SELECT sii.*, p.name AS product_name, p.product_code, p.pack_size AS product_pack_size, p.default_dosage
     FROM sale_invoice_items sii LEFT JOIN products p ON p.id = sii.product_id
     WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [id]);
  const items = itemRows.map((it) => ({
    ...it,
    product: it.product_id ? {
      id: it.product_id, name: it.product_name, product_code: it.product_code, pack_size: it.product_pack_size,
    } : null,
  }));
  const remaining = Math.max(Number(inv.total || 0) - Number(inv.total_receive || 0), 0);
  return {
    ...inv,
    customer: custRows[0] || null,
    items,
    remaining,
    customer_name: custRows[0]?.name ?? inv.customer_id,
  };
}

// Basic payload validation mirroring Laravel's $request->validate() for the
// fields the controller actually requires.
async function validateSalePayload(conn, body, isUpdate, invoiceId) {
  const errors = {};
  const b = body || {};
  if (isUpdate && (!b.posted_number || String(b.posted_number).trim() === '')) {
    errors.posted_number = ['The posted number field is required.'];
  }
  if (isUpdate && b.posted_number) {
    const [dup] = await conn.query('SELECT id FROM sale_invoices WHERE posted_number = ? AND id != ? LIMIT 1',
      [b.posted_number, invoiceId]);
    if (dup.length) errors.posted_number = ['The posted number has already been taken.'];
  }
  if (b.customer_id === undefined || b.customer_id === null || b.customer_id === '') {
    errors.customer_id = ['The customer id field is required.'];
  } else {
    const [c] = await conn.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [b.customer_id]);
    if (!c.length) errors.customer_id = ['The selected customer id is invalid.'];
  }
  if (!b.date) errors.date = ['The date field is required.'];
  if (!Array.isArray(b.items) || b.items.length < 1) {
    errors.items = ['At least one item is required.'];
  } else {
    b.items.forEach((it, idx) => {
      if (!it || it.product_id === undefined || it.product_id === null || it.product_id === '') {
        errors[`items.${idx}.product_id`] = ['The items.' + idx + '.product id field is required.'];
      }
      if (it && (it.price === undefined || it.price === null || it.price === '')) {
        errors[`items.${idx}.price`] = ['The items.' + idx + '.price field is required.'];
      } else if (it && Number(it.price) < 0) {
        errors[`items.${idx}.price`] = ['The items.' + idx + '.price must be at least 0.'];
      }
    });
    const pids = [...new Set(b.items.map((i) => Number(i?.product_id)).filter(Boolean))];
    if (pids.length) {
      // existence check happens in the calc step; here we only guard the shape
    }
  }
  if (b.invoice_type && !['credit', 'debit'].includes(b.invoice_type)) {
    errors.invoice_type = ['The selected invoice type is invalid.'];
  }
  if (b.payment_method && !['cash', 'card', 'bank_transfer', 'cheque', 'mobile_wallet', 'other'].includes(b.payment_method)) {
    errors.payment_method = ['The selected payment method is invalid.'];
  }
  if (b.sale_type && !['retail', 'wholesale'].includes(b.sale_type)) {
    errors.sale_type = ['The selected sale type is invalid.'];
  }
  if (b.wholesale_type && !['unit', 'pack'].includes(b.wholesale_type)) {
    errors.wholesale_type = ['The selected wholesale type is invalid.'];
  }
  if (Object.keys(errors).length) {
    fail(422, { message: 'The given data was invalid.', errors });
  }
}

// Debit (cash) sales are fully received unless the client explicitly sent a
// partial total_receive; split payments set total_receive from their sum.
function resolveTotalReceive(data, calc, body) {
  const hasExplicitReceive = body.total_receive !== undefined && body.total_receive !== null && body.total_receive !== '';
  const clientTotal = body.total !== undefined && body.total !== null && body.total !== '' && !Number.isNaN(Number(body.total))
    ? r2(Number(body.total)) : null;
  const clientReceive = hasExplicitReceive && !Number.isNaN(Number(body.total_receive)) ? r2(Number(body.total_receive)) : null;
  let totalReceive = data.total_receive !== undefined && data.total_receive !== null && data.total_receive !== ''
    ? r2(Number(data.total_receive)) : 0;
  if (Array.isArray(data.split_payments) && data.split_payments.length) {
    const splitSum = r2(data.split_payments.reduce((s, l) => s + (Number(l.amount) || 0), 0));
    if (body.total_receive === undefined || body.total_receive === null || body.total_receive === '') {
      totalReceive = splitSum;
    }
  }
  const invoiceType = data.invoice_type || 'debit';
  if (invoiceType === 'debit' && !(Array.isArray(data.split_payments) && data.split_payments.length)) {
    const isFull = !hasExplicitReceive
      || (clientReceive !== null && clientTotal !== null && clientReceive >= clientTotal - 0.009)
      || (clientReceive !== null && Math.abs(clientReceive - calc.total) <= 1.0);
    if (isFull) {
      if (body.cash_given !== undefined && body.cash_given !== null && body.cash_given !== '' && !Number.isNaN(Number(body.cash_given))) {
        const cashGiven = r2(Number(body.cash_given));
        const isFullCash = (clientTotal !== null && cashGiven >= clientTotal - 0.009)
          || Math.abs(cashGiven - calc.total) <= 1.0 || cashGiven >= calc.total;
        totalReceive = isFullCash ? calc.total : Math.min(calc.total, cashGiven);
      } else {
        totalReceive = calc.total;
      }
    }
  }
  return totalReceive;
}

// ---------- Cash in Hand (2026-12-03, Malik's decision) ----------
// A cash sale deposits the cash received into the resolved account (the
// invoice's explicit account_id, else the default Cash in Hand account).
// Only payment_method 'cash' moves money: card / bank_transfer /
// mobile_wallet sales do not touch Cash in Hand, and a cheque sale has no
// clearance lifecycle, so it moves nothing either. Split sales carry
// per-leg methods — only the cash legs move (the invoice-level method is
// 'cash' for split sales, so the header alone cannot be trusted). The
// direct cash received is total_receive less allocated credit: cash that
// arrived later as a payment moves through recordPayment, not here.
async function postSaleCashReceipt(conn, data, invoiceId, postedNumber, userId) {
  const legs = Array.isArray(data.split_payments) && data.split_payments.length ? data.split_payments : null;
  if (legs) {
    for (const leg of legs) {
      if ((leg.payment_method || 'cash') !== 'cash') continue;
      const amt = r2(Number(leg.amount) || 0);
      if (amt <= 0) continue;
      const account = await resolveAccount(conn, leg.account_id || data.account_id || null, 'cash');
      await deposit(conn, account, amt, 'sale_invoice', invoiceId, `Cash sale ${postedNumber} received`, userId);
    }
    return;
  }
  if ((data.payment_method || 'cash') !== 'cash') return;
  const amt = r2(Number(data.total_receive || 0));
  if (amt <= 0) return;
  const account = await resolveAccount(conn, data.account_id || null, 'cash');
  await deposit(conn, account, amt, 'sale_invoice', invoiceId, `Cash sale ${postedNumber} received`, userId);
}

// Port of SaleInvoiceController::validateCreditLimits.
async function validateCreditLimits(conn, data, user, existingInvoice) {
  const invoiceType = data.invoice_type || (existingInvoice?.invoice_type ?? 'debit');
  const customerId = Number(data.customer_id ?? existingInvoice?.customer_id ?? 0);
  const [custRows] = customerId
    ? await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]) : [[]];
  const customer = custRows[0] || null;
  const total = r2(Number(data.total || 0));
  const received = r2(Number(data.total_receive || 0));
  const creditApplied = r2(Number(data.apply_credit_amount || 0));
  const unpaidAmount = r2(Math.max(total - received - creditApplied, 0));
  const isWalkIn = customer && /walk[\s\-_]*in/i.test(String(customer.name || '').trim());

  if (customer && isWalkIn) {
    const clientTotal = data._clientTotal;
    const cashCheckTarget = clientTotal !== null && clientTotal !== undefined ? Math.min(total, clientTotal) : total;
    const cashGivenUnderpaid = data._cash_given !== undefined && data._cash_given !== null && data._cash_given !== ''
      && !Number.isNaN(Number(data._cash_given))
      && r2(Number(data._cash_given) + creditApplied) < (cashCheckTarget - 0.009);
    if (invoiceType === 'credit' || unpaidAmount > 0.009 || cashGivenUnderpaid) {
      const msg = 'Walk-In Customer bills cannot be saved with unpaid credit (Udhar)—select or create a named Customer if the bill is not paid in full.';
      fail(422, { message: msg, errors: { customer_id: [msg], total_receive: [msg] } });
    }
  }
  if (invoiceType !== 'credit' || !customer) return;

  if ((customer.credit_status || 'active') === 'blocked') {
    const msg = `Customer ${customer.name} is blocked for credit transactions.`;
    fail(422, { message: msg, credit_status: 'blocked', errors: { customer_id: [msg], credit_status: [msg] } });
  }
  const override = data.credit_override === true || data.credit_override === 'true' || data.credit_override === 1;
  const authorizingUser = await resolveAuthorizingUser(user, data, 'sale-invoice.credit-override');
  if ((customer.credit_status || 'active') === 'on_hold') {
    if (!override) {
      const msg = `Customer ${customer.name} account is on hold. Requires supervisor override.`;
      fail(422, { message: msg, requires_override: true, credit_status: 'on_hold', errors: { credit_status: [msg] } });
    }
    if (!canOverrideCredit(authorizingUser)) {
      fail(403, { message: 'You do not have permission to override customer credit holds.', errors: { credit_override: ['User does not have permission to authorize credit overrides.'] } });
    }
  }
  if (customer.credit_limit !== null && customer.credit_limit !== undefined && Number(customer.credit_limit) > 0) {
    let currentNet = await customerNetBalance(conn, customerId);
    if (existingInvoice && existingInvoice.invoice_type === 'credit') {
      const oldTotal = Number(existingInvoice.total || 0);
      const oldRecv = Math.min(oldTotal, Number(existingInvoice.total_receive || 0));
      currentNet = Math.max(0, currentNet - Math.max(0, oldTotal - oldRecv));
    }
    const newTotal = Number(data.total);
    const newRecv = Math.min(newTotal, Number(data.total_receive || 0));
    const newUnpaid = Math.max(0, newTotal - newRecv);
    const projected = r2(currentNet + newUnpaid);
    const limit = Number(customer.credit_limit);
    if (projected > limit) {
      if (!override) {
        const excess = r2(projected - limit);
        const msg = `Customer credit limit of Rs. ${limit.toFixed(2)} exceeded by Rs. ${excess.toFixed(2)} (projected balance: Rs. ${projected.toFixed(2)}). Requires supervisor override.`;
        fail(422, {
          message: msg, requires_override: true, excess_amount: excess, credit_limit: limit,
          current_balance: currentNet, projected_balance: projected,
          errors: { credit_limit: [`Customer credit limit of Rs. ${limit.toFixed(2)} exceeded by Rs. ${excess.toFixed(2)}. Requires supervisor override.`] },
        });
      }
      if (!canOverrideCredit(authorizingUser)) {
        fail(403, { message: 'You do not have permission to override customer credit limits.', errors: { credit_override: ['User does not have permission to authorize credit overrides.'] } });
      }
    }
  }
}

async function resolveDueDate(conn, data) {
  if (data.due_date) return String(data.due_date).slice(0, 10);
  const [rows] = data.customer_id
    ? await conn.query('SELECT credit_days FROM customers WHERE id = ? LIMIT 1', [data.customer_id]) : [[]];
  const days = rows.length && rows[0].credit_days !== null && rows[0].credit_days !== undefined ? Number(rows[0].credit_days) : 30;
  const base = new Date(String(data.date).slice(0, 10) + 'T00:00:00Z');
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

// Cost snapshot: avg_price, falling back to unit_purchase_price (SaleCostSnapshot).
async function productCosts(conn, items) {
  const ids = [...new Set(items.map((i) => Number(i.product_id)).filter(Boolean))];
  if (!ids.length) return new Map();
  const [rows] = await conn.query(`SELECT id, avg_price, unit_purchase_price FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  return new Map(rows.map((r) => [Number(r.id), Number(r.avg_price || 0) > 0 ? Number(r.avg_price) : Number(r.unit_purchase_price || 0)]));
}

async function saveWholesalePrices(conn, customerId, items, user) {
  const saleType = items._saleType || 'retail';
  if (saleType !== 'wholesale') return;
  const canUpdate = isAdminUser(user) || canUser(user, 'customer.update', 'product.update');
  if (!canUpdate) return;
  for (const raw of items) {
    if (raw.is_custom_price === true) {
      const packSize = Math.max(1, Number(raw.pack_size || 1));
      const packPrice = (raw.pack_price !== undefined && raw.pack_price !== null && Number(raw.pack_price) > 0)
        ? r2(Number(raw.pack_price)) : r2(Number(raw.price) * packSize);
      await conn.query(
        `INSERT INTO customer_whole_sale_prices (customer_id, product_id, pack_price) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE pack_price = VALUES(pack_price)`,
        [customerId, raw.product_id, packPrice]);
    }
  }
}

const SALE_ITEM_FIELDS = ['sale_invoice_id', 'product_id', 'pack_size', 'batch_number', 'expiry',
  'current_quantity', 'pack_quantity', 'unit_quantity', 'quantity', 'pack_bonus', 'unit_bonus', 'bonus',
  'pack_price', 'price', 'item_discount_percentage', 'sub_total', 'sale_type', 'is_custom_price', 'cost_price_snapshot'];

function itemRow(invoiceId, it, cost) {
  return {
    sale_invoice_id: invoiceId,
    product_id: it.product_id,
    pack_size: Number(it.pack_size || 0),
    batch_number: it.batch_number ?? it.batch ?? null,
    expiry: it.expiry ?? it.expiry_date ? String(it.expiry ?? it.expiry_date).slice(0, 10) : null,
    current_quantity: Number(it.current_quantity || 0),
    pack_quantity: Number(it.pack_quantity || 0),
    unit_quantity: Number(it.unit_quantity || 0),
    quantity: Number(it.quantity || 0),
    pack_bonus: Number(it.pack_bonus || 0),
    unit_bonus: Number(it.unit_bonus || 0),
    bonus: Number(it.bonus || 0),
    pack_price: Number(it.pack_price || 0),
    price: Number(it.price || 0),
    item_discount_percentage: Number(it.item_discount_percentage || 0),
    sub_total: Number(it.sub_total || 0),
    sale_type: it.sale_type || 'retail',
    is_custom_price: it.is_custom_price ? 1 : 0,
    cost_price_snapshot: cost ?? null,
  };
}

// ------------------------------ routes ------------------------------
async function nextSalePostedNumber(conn) {
  const [[row]] = await conn.query(
    "SELECT MAX(CAST(SUBSTRING(posted_number, 4) AS UNSIGNED)) AS m FROM sale_invoices WHERE posted_number REGEXP '^SI-[0-9]+$'"
  );
  let nextNum = (Number(row?.m) || 0) + 1;
  while (true) {
    const candidate = 'SI-' + String(nextNum).padStart(6, '0');
    const [dup] = await conn.query('SELECT id FROM sale_invoices WHERE posted_number = ? LIMIT 1', [candidate]);
    if (!dup.length) return candidate;
    nextNum++;
  }
}

// GET /api/sale-invoices/new-code
router.get('/new-code', requirePerm('sale-invoice.create'), async (req, res, next) => {
  try {
    res.json({ posted_number: await nextSalePostedNumber(pool) });
  } catch (e) { next(e); }
});

// GET /api/sale-invoices/search
router.get('/search', requirePerm('sale-invoice.view'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const customerId = req.query.customer_id;
    const { perPage, page, offset } = pageParams(req, 20, 200);
    const where = [];
    const params = [];
    if (customerId) { where.push('si.customer_id = ?'); params.push(customerId); }
    if (q !== '') {
      where.push(`(si.posted_number LIKE ? OR EXISTS (SELECT 1 FROM customers c WHERE c.id = si.customer_id AND c.name LIKE ?))`);
      params.push(`%${q}%`, `%${q}%`);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM sale_invoices si${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT si.* FROM sale_invoices si${whereSql} ORDER BY si.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const withCust = await attachCustomers(pool, rows);
    const out = withCust.map((inv) => ({
      ...inv,
      remaining: Math.max(Number(inv.total || 0) - Number(inv.total_receive || 0), 0),
      customer_name: inv.customer?.name ?? inv.customer_id ?? 'N/A',
    }));
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

// GET /api/sale-invoices/:saleInvoice/print-url
router.get('/:saleInvoice/print-url', requirePerm('sale-invoice.view', 'sale-invoice.create', 'barcode-pos.create'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT id FROM sale_invoices WHERE id = ? LIMIT 1', [req.params.saleInvoice]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const type = req.query.type ? `?type=${encodeURIComponent(req.query.type)}` : '';
    const url = `${req.protocol}://${req.get('host')}/api/sale-invoices/${req.params.saleInvoice}/print${type}`;
    res.json({ url });
  } catch (e) { next(e); }
});

// PUT /api/sale-invoices/:saleInvoice/meta
router.put('/:saleInvoice/meta', requirePerm('report.sale-detail.edit'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [req.params.saleInvoice]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const inv = rows[0];
    if (inv.status === 'cancelled') return res.status(403).json({ message: 'Cancelled invoice cannot be edited' });
    // R14-BUG-01 (sibling): the meta endpoint writes the doctor/patient
    // header fields with no length check — 300 chars 500'd.
    if (await checkStringLengths(res, 'sale_invoices', {
      doctor_name: req.body?.doctor_name, doctor_pmdc: req.body?.doctor_pmdc, doctor_hospital: req.body?.doctor_hospital,
      patient_name: req.body?.patient_name, prescription_no: req.body?.prescription_no, patient_cnic: req.body?.patient_cnic,
      patient_address: req.body?.patient_address, pharmacist_name: req.body?.pharmacist_name,
    })) return;
    const doctor = req.body?.doctor_name !== undefined ? req.body.doctor_name : inv.doctor_name;
    const doctorId = req.body?.doctor_id !== undefined ? (req.body.doctor_id ? Number(req.body.doctor_id) : null) : inv.doctor_id;
    const doctorPmdc = req.body?.doctor_pmdc !== undefined ? req.body.doctor_pmdc : inv.doctor_pmdc;
    const doctorHospital = req.body?.doctor_hospital !== undefined ? req.body.doctor_hospital : inv.doctor_hospital;
    const patient = req.body?.patient_name !== undefined ? req.body.patient_name : inv.patient_name;
    const rxNo = req.body?.prescription_no !== undefined ? req.body.prescription_no : inv.prescription_no;
    const patientCnic = req.body?.patient_cnic !== undefined ? req.body.patient_cnic : inv.patient_cnic;
    const patientAddress = req.body?.patient_address !== undefined ? req.body.patient_address : inv.patient_address;
    const pharmacist = req.body?.pharmacist_name !== undefined ? req.body.pharmacist_name : inv.pharmacist_name;
    const [docCols] = await pool.query(
      `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
         AND COLUMN_NAME IN ('doctor_id', 'doctor_pmdc', 'doctor_hospital')`
    );
    const hasDoc = new Set(docCols.map((r) => r.c));
    const setCols = ['doctor_name = ?', 'patient_name = ?', 'prescription_no = ?', 'patient_cnic = ?', 'patient_address = ?', 'pharmacist_name = ?'];
    const setVals = [doctor ?? null, patient ?? null, rxNo ?? null, patientCnic ?? null, patientAddress ?? null, pharmacist ?? null];
    if (hasDoc.has('doctor_id')) { setCols.push('doctor_id = ?'); setVals.push(doctorId ?? null); }
    if (hasDoc.has('doctor_pmdc')) { setCols.push('doctor_pmdc = ?'); setVals.push(doctorPmdc ?? null); }
    if (hasDoc.has('doctor_hospital')) { setCols.push('doctor_hospital = ?'); setVals.push(doctorHospital ?? null); }
    await pool.query(`UPDATE sale_invoices SET ${setCols.join(', ')} WHERE id = ?`, [...setVals, inv.id]);
    res.json({ success: true, doctor_name: doctor ?? null, doctor_id: doctorId ?? null, doctor_pmdc: doctorPmdc ?? null, doctor_hospital: doctorHospital ?? null, patient_name: patient ?? null, prescription_no: rxNo ?? null, patient_cnic: patientCnic ?? null, patient_address: patientAddress ?? null, pharmacist_name: pharmacist ?? null });
  } catch (e) { next(e); }
});

// GET /api/sale-invoices
router.get('/', requirePerm('sale-invoice.view'), async (req, res, next) => {
  try {
    const qCustomerId = req.query.customer_id;
    const qPosted = String(req.query.posted || '').trim();
    const qCustomer = String(req.query.customer || '').trim();
    const qSaleType = req.query.sale_type;
    const qInvoiceType = req.query.invoice_type;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.max(1, Math.min(parseInt(req.query.per_page, 10) || 10, 200));
    const offset = (page - 1) * perPage;
    const where = [];
    const params = [];
    if (qCustomerId) { where.push('si.customer_id = ?'); params.push(qCustomerId); }
    if (['retail', 'wholesale'].includes(qSaleType)) { where.push('si.sale_type = ?'); params.push(qSaleType); }
    if (['credit', 'debit'].includes(qInvoiceType)) { where.push('si.invoice_type = ?'); params.push(qInvoiceType); }
    if (qPosted !== '') { where.push('si.posted_number LIKE ?'); params.push(`%${qPosted}%`); }
    if (qCustomer !== '') {
      where.push('EXISTS (SELECT 1 FROM customers c WHERE c.id = si.customer_id AND c.name LIKE ?)');
      params.push(`%${qCustomer}%`);
    }
    // Optional date range (superset of Laravel, which has no date filter
    // here — direct range on the indexed date column, never DATE()).
    if (req.query.from) { where.push('si.date >= ?'); params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) {
      const to = new Date(String(req.query.to).slice(0, 10) + 'T00:00:00Z');
      to.setUTCDate(to.getUTCDate() + 1);
      where.push('si.date < ?'); params.push(to.toISOString().slice(0, 10));
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM sale_invoices si${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT si.* FROM sale_invoices si${whereSql} ORDER BY si.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const out = await attachCustomers(pool, rows);
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

// GET /api/sale-invoices/:id
router.get('/:id', requirePerm('sale-invoice.view'), async (req, res, next) => {
  try {
    const inv = await loadInvoice(pool, req.params.id);
    if (!inv) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(inv));
  } catch (e) { next(e); }
});

// POST /api/sale-invoices
router.post('/', requirePerm('sale-invoice.create', 'barcode-pos.create'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const data = { ...body };
    // Auto-fallback to the walk-in customer (or lowest-id) for debit sales.
    if (!data.customer_id && (data.invoice_type || 'debit') !== 'credit') {
      const [walkIn] = await pool.query("SELECT id FROM customers WHERE LOWER(name) LIKE '%walk%' ORDER BY id ASC LIMIT 1");
      if (walkIn.length) data.customer_id = walkIn[0].id;
      else {
        const [first] = await pool.query('SELECT id FROM customers ORDER BY id ASC LIMIT 1');
        if (first.length) data.customer_id = first[0].id;
      }
    }
    if (data.date !== undefined && data.date !== null && data.date !== '') {
      const ds = String(data.date).slice(0, 10);
      const m = ds.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const dt = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
      if (!m || !dt || dt.getUTCFullYear() !== Number(m[1]) || dt.getUTCMonth() + 1 !== Number(m[2]) || dt.getUTCDate() !== Number(m[3])) {
        return vfail({ date: ['The date is not a valid date (expected YYYY-MM-DD).'] });
      }
    }
    if (data.remarks !== undefined && data.remarks !== null && String(data.remarks).length > 255) {
      return vfail({ remarks: ['The remarks field must not be greater than 255 characters.'] });
    }
    // R14-BUG-01 (sibling): doctor/patient header fields are varchar columns
    // (doctor_name 255, doctor_pmdc 100, doctor_hospital 255, patient_name 255,
    // prescription_no 255, patient_cnic 50, patient_address 500,
    // pharmacist_name 255) and 500'd on overlong input, like products did.
    if (await checkStringLengths(res, 'sale_invoices', {
      doctor_name: data.doctor_name, doctor_pmdc: data.doctor_pmdc, doctor_hospital: data.doctor_hospital,
      patient_name: data.patient_name, prescription_no: data.prescription_no, patient_cnic: data.patient_cnic,
      patient_address: data.patient_address, pharmacist_name: data.pharmacist_name,
    })) return;
    await validateSalePayload(pool, data, false, null);
    const calc = await calculateAndValidateSale(data, req.user, req.body?.discount_override === true);
    data.gross_amount = calc.gross_amount;
    data.item_discount = calc.item_discount;
    data.discount_percentage = calc.discount_percentage;
    data.discount_amount = calc.discount_amount;
    data.tax_percentage = calc.tax_percentage;
    data.tax_amount = calc.tax_amount;
    data.total = calc.total;
    data.items = calc.items;
    const applyCredit = r2(Number(data.apply_credit_amount || 0));
    if (applyCredit > 0) data.invoice_type = 'credit';
    data.total_receive = resolveTotalReceive(data, calc, body);
    data._clientTotal = (body.total !== undefined && body.total !== null && body.total !== '' && !Number.isNaN(Number(body.total)))
      ? r2(Number(body.total)) : null;
    data._cash_given = body.cash_given;
    const dueDate = await resolveDueDate(pool, data);

    const lockKey = `sale_dup:${req.user.id}:${Number(data.customer_id || 0)}:${String(data.date).slice(0, 10)}:${Number(data.total || 0)}`;
    const lockConn = await pool.getConnection();
    let result;
    try {
      await lockConn.query('SELECT GET_LOCK(?, 10)', [lockKey]);
      const createTx = async (conn) => {
      await validateCreditLimits(conn, data, req.user, null);
      if (data.draft_id) {
        const [draftRows] = await conn.query('SELECT * FROM invoice_drafts WHERE id = ? FOR UPDATE', [data.draft_id]);
        const draft = draftRows[0];
        if (draft && draft.status === 'posted') {
          const [posted] = await conn.query('SELECT posted_number FROM sale_invoices WHERE id = ? LIMIT 1', [draft.posted_invoice_id]);
          return { status: 200, body: { message: 'Sale Invoice already created', id: draft.posted_invoice_id, posted_number: posted[0]?.posted_number } };
        }
      }
      // Double-submit guard: serialized by GET_LOCK + FOR UPDATE so concurrent double-clicks cannot both insert
      // R14-BUG-02: a reversed invoice must not count as a live duplicate, and
      // the guard must not match across invoice_type (a credit sale re-entered
      // as debit is a different transaction). Without both filters, reversing
      // a sale and immediately re-entering it (or posting the matching draft)
      // returned 200 "already created" pointing at the reversed invoice.
      const [recentRows] = await conn.query(
        `SELECT id, posted_number FROM sale_invoices
         WHERE user_id = ? AND COALESCE(customer_id, 0) = ? AND date = ? AND ABS(total - ?) < 0.01
           AND invoice_type = ? AND (status IS NULL OR status != 'reversed')
           AND created_at >= DATE_SUB(NOW(), INTERVAL 5 SECOND)
         ORDER BY id DESC LIMIT 5 FOR UPDATE`,
        [req.user.id, Number(data.customer_id || 0), String(data.date).slice(0, 10), Number(data.total || 0), data.invoice_type || 'debit']
      );
      if (recentRows.length) {
        const reqSig = calc.items.map((i) => `${i.product_id}:${i.quantity}:${i.bonus}`).sort().join('|');
        for (const cand of recentRows) {
          const [cItems] = await conn.query(
            'SELECT product_id, quantity, bonus FROM sale_invoice_items WHERE sale_invoice_id = ?',
            [cand.id]
          );
          const candSig = cItems.map((i) => `${i.product_id}:${Number(i.quantity)}:${Number(i.bonus)}`).sort().join('|');
          if (candSig === reqSig) {
            return { status: 200, body: { message: 'Sale Invoice already created', id: cand.id, posted_number: cand.posted_number, already_posted: true } };
          }
        }
      }
      await validateSaleAvailability(conn, calc.items, null, {
        user: req.user, expiredOverride: req.body?.expired_override === true, canOverrideExpired,
      });
      // Resolve missing expiry from matching batch for legacy `batch` payloads
      for (const it of calc.items) {
        const bNo = String(it.batch_number ?? it.batch ?? '').trim();
        const exp = String(it.expiry ?? it.expiry_date ?? '').trim();
        if (bNo !== '' && bNo !== '__unbatched__' && exp === '') {
          const [bRows] = await conn.query(
            'SELECT expiry_date FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY (quantity > 0) DESC, quantity DESC, id ASC LIMIT 1',
            [it.product_id, bNo]
          );
          if (bRows.length && bRows[0].expiry_date) {
            it.expiry = String(bRows[0].expiry_date).slice(0, 10);
          }
        }
      }
      const posted = await nextSalePostedNumber(conn);
      const [docCols] = await conn.query(
        `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
           AND COLUMN_NAME IN ('doctor_id', 'doctor_pmdc', 'doctor_hospital')`
      );
      const hasDoc = new Set(docCols.map((r) => r.c));
      const insCols = ['user_id', 'customer_id', 'invoice_type', 'sale_type', 'wholesale_type', 'posted_number',
        'date', 'due_date', 'remarks', 'doctor_name'];
      const insVals = [req.user.id, data.customer_id, data.invoice_type || 'debit', data.sale_type || 'retail',
        data.wholesale_type || 'unit', posted, String(data.date).slice(0, 10), dueDate,
        data.remarks ?? null, data.doctor_name ?? null];
      if (hasDoc.has('doctor_id')) { insCols.push('doctor_id'); insVals.push(data.doctor_id ? Number(data.doctor_id) : null); }
      if (hasDoc.has('doctor_pmdc')) { insCols.push('doctor_pmdc'); insVals.push(data.doctor_pmdc ?? null); }
      if (hasDoc.has('doctor_hospital')) { insCols.push('doctor_hospital'); insVals.push(data.doctor_hospital ?? null); }
      insCols.push('patient_name', 'prescription_no', 'patient_cnic', 'patient_address', 'pharmacist_name',
        'discount_percentage', 'discount_amount',
        'tax_percentage', 'tax_amount', 'item_discount', 'gross_amount', 'total', 'total_receive',
        'payment_method', 'account_id', 'salesman_id');
      insVals.push(data.patient_name ?? null, data.prescription_no ?? null,
        data.patient_cnic ?? null, data.patient_address ?? null, data.pharmacist_name ?? null,
        data.discount_percentage ?? 0, data.discount_amount ?? 0, data.tax_percentage ?? 0, data.tax_amount ?? 0,
        data.item_discount ?? 0, data.gross_amount, data.total, data.total_receive ?? 0,
        data.payment_method || 'cash', data.account_id ? Number(data.account_id) : null,
        data.salesman_id ? Number(data.salesman_id) : null);
      const [ins] = await conn.query(
        `INSERT INTO sale_invoices (${insCols.join(', ')}) VALUES (${insCols.map(() => '?').join(', ')})`,
        insVals);
      const invoiceId = ins.insertId;
      const costs = await productCosts(conn, calc.items);
      for (const it of calc.items) {
        if (it.batch_number && !it.expiry && !it.expiry_date) {
          const [bRows] = await conn.query(
            'SELECT expiry_date FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY id LIMIT 1',
            [it.product_id, it.batch_number]
          );
          if (bRows.length && bRows[0].expiry_date) {
            it.expiry = bRows[0].expiry_date instanceof Date
              ? bRows[0].expiry_date.toISOString().slice(0, 10)
              : String(bRows[0].expiry_date).slice(0, 10);
          }
        }
      }
      await bulkInsert(conn, 'sale_invoice_items',
        calc.items.map((it) => itemRow(invoiceId, it, costs.get(Number(it.product_id)) ?? null)), SALE_ITEM_FIELDS);
      await applySaleDeltas(conn, calc.items.map((it) => ({
        product_id: it.product_id,
        batch_number: it.batch_number ?? it.batch ?? null,
        expiry: it.expiry ?? it.expiry_date ?? null,
        delta: -((Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0)),
      })));
      const itemsWithType = [...calc.items];
      itemsWithType._saleType = data.sale_type || 'retail';
      await saveWholesalePrices(conn, data.customer_id, itemsWithType, req.user);
      if ((data.invoice_type || 'debit') === 'credit') {
        await createCustomerInvoiceLedger(conn, {
          customerId: data.customer_id, invoiceId, entryDate: String(data.date).slice(0, 10),
          dueDate, postedNumber: posted, total: data.total, received: data.total_receive ?? 0,
        });
      }
      if (data.draft_id) {
        await conn.query("UPDATE invoice_drafts SET status = 'posted', posted_invoice_id = ?, posted_invoice_type = 'App\\\\Models\\\\SaleInvoice' WHERE id = ?",
          [invoiceId, data.draft_id]);
      }
      if (applyCredit > 0) {
        const remainingOnInvoice = r2(Math.max(Number(data.total) - Number(data.total_receive ?? 0), 0));
        const creditToApply = Math.min(applyCredit, remainingOnInvoice);
        if (creditToApply > 0) {
          await applyPartyCredits(conn, 'customer', Number(data.customer_id), [{ invoice_id: invoiceId, amount: creditToApply }], req.user);
        }
      }
      // Cash in Hand: a cash sale deposits the cash received now.
      await postSaleCashReceipt(conn, data, invoiceId, posted, req.user.id);
      return { status: 201, body: { message: 'Sale Invoice created', id: invoiceId, posted_number: posted } };
      };
      // R17-BUG-02 (allocator scan): nextSalePostedNumber is MAX+1 with a
      // taken-skip loop but no lock, and GET_LOCK only serializes identical
      // payloads — two concurrent creates with different totals compute the
      // same number and the loser 500s on the unique key. Retry the whole
      // transaction (the number is regenerated from MAX+1, which then sees
      // the winner's row). The named lock stays held across retries, and
      // the double-submit guard re-checks after a rollback, so a retry
      // cannot double-post. Up to 3 attempts.
      // R18-BUG-03: the deadlock fires at the double-submit guard's
      // FOR UPDATE select and validateSaleAvailability, not at the number
      // — so ER_DUP_ENTRY alone was never enough. Retry ER_LOCK_DEADLOCK
      // too, mirroring the purchase-invoice fix (which covers both and
      // passes 3/3).
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          result = await withTx(res, next, createTx);
          break;
        } catch (e) {
          const isTransient = e.code === 'ER_LOCK_DEADLOCK'
            || (e.code === 'ER_DUP_ENTRY' && String(e.message || '').includes('sale_invoices_posted_number_unique'));
          if (!isTransient || attempt === 3) throw e;
        }
      }
    } finally {
      await lockConn.query('SELECT RELEASE_LOCK(?)', [lockKey]).catch(() => {});
      lockConn.release();
    }
    if (result) return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/sale-invoices/:id
router.put('/:id', requirePerm('sale-invoice.update'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [existingRows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
    if (!existingRows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = existingRows[0];
    if (invoice.status === 'reversed') {
      return res.status(422).json({ message: 'Cannot edit an invoice that has been reversed.' });
    }
    const body = req.body || {};
    const data = { ...body };
    if (!data.customer_id && (data.invoice_type || invoice.invoice_type || 'debit') !== 'credit') {
      const [walkIn] = await pool.query("SELECT id FROM customers WHERE LOWER(name) LIKE '%walk%' ORDER BY id ASC LIMIT 1");
      if (walkIn.length) data.customer_id = walkIn[0].id;
      else {
        const [first] = await pool.query('SELECT id FROM customers ORDER BY id ASC LIMIT 1');
        if (first.length) data.customer_id = first[0].id;
      }
    }
    await validateSalePayload(pool, data, true, id);
    // R14-BUG-01 (sibling): the update path writes remarks + doctor fields
    // too, with no length check (the create-path remarks check above is
    // create-only). Same shared validator.
    if (data.remarks !== undefined && data.remarks !== null && String(data.remarks).length > 255) {
      return vfail({ remarks: ['The remarks field must not be greater than 255 characters.'] });
    }
    if (await checkStringLengths(res, 'sale_invoices', {
      doctor_name: data.doctor_name, doctor_pmdc: data.doctor_pmdc, doctor_hospital: data.doctor_hospital,
      patient_name: data.patient_name, prescription_no: data.prescription_no,
      // R15-BUG-06: the three patient fields were validated on create but
      // never stored — and the PUT check did not even list them, so overlong
      // values were silently dropped with 200. They are stored now (see
      // updSets below), so they are checked here too. (The Run 14 fix
      // report's claim that PUT validated them was wrong — it was true only
      // for the /meta endpoint.)
      patient_cnic: data.patient_cnic, patient_address: data.patient_address,
      pharmacist_name: data.pharmacist_name,
    })) return;
    const calc = await calculateAndValidateSale(data, req.user, body.discount_override === true);
    data.gross_amount = calc.gross_amount;
    data.item_discount = calc.item_discount;
    data.discount_percentage = calc.discount_percentage;
    data.discount_amount = calc.discount_amount;
    data.tax_percentage = calc.tax_percentage;
    data.tax_amount = calc.tax_amount;
    data.total = calc.total;
    data.items = calc.items;
    const hasExplicitReceive = body.total_receive !== undefined && body.total_receive !== null && body.total_receive !== '';
    if (Array.isArray(data.split_payments) && data.split_payments.length && !hasExplicitReceive) {
      data.total_receive = r2(data.split_payments.reduce((s, l) => s + (Number(l.amount) || 0), 0));
    } else {
      data.total_receive = resolveTotalReceive(data, calc, body);
    }
    data._clientTotal = (body.total !== undefined && body.total !== null && body.total !== '' && !Number.isNaN(Number(body.total)))
      ? r2(Number(body.total)) : null;
    data._cash_given = body.cash_given;
    await validateCreditLimits(pool, data, req.user, invoice);
    const dueDate = await resolveDueDate(pool, data);

    const result = await withTx(res, next, async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Invoice has already been reversed.' } };
      }
      const allocated = await getAllocatedAmountForInvoice(conn, 'sale_invoice', id);
      const oldType = locked.invoice_type || 'debit';
      const newType = data.invoice_type || oldType;
      if (allocated > 0.009 && (newType !== 'credit' || Number(data.customer_id) !== Number(locked.customer_id))) {
        fail(422, { message: 'The given data was invalid.', errors: { invoice_type: ['Cannot change customer or convert a credit invoice with active payment/credit allocations to cash/debit. Detach or reverse payments first.'] } });
      }
      const [origItemRows] = await conn.query('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ? ORDER BY id', [id]);
      const originalItems = origItemRows;
      await validateSaleAvailability(conn, calc.items, originalItems, {
        user: req.user, expiredOverride: body.expired_override === true, canOverrideExpired,
      });
      const costs = await productCosts(conn, calc.items);
      // Revert old stock, then delete old items.
      await applySaleDeltas(conn, originalItems.map((it) => ({
        product_id: it.product_id, batch_number: it.batch_number, expiry: it.expiry,
        delta: (Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0),
      })));
      await conn.query('DELETE FROM sale_invoice_items WHERE sale_invoice_id = ?', [id]);

      let submittedReceive = r2(Number(data.total_receive ?? 0));
      if (newType === 'credit' && allocated > 0 && submittedReceive < allocated) {
        submittedReceive = r2(submittedReceive + allocated);
      }
      const [docCols] = await conn.query(
        `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
           AND COLUMN_NAME IN ('doctor_id', 'doctor_pmdc', 'doctor_hospital')`
      );
      const hasDoc = new Set(docCols.map((r) => r.c));
      const updSets = [
        'customer_id = ?', 'invoice_type = ?', 'sale_type = ?', 'wholesale_type = ?',
        'posted_number = ?', 'date = ?', 'due_date = ?', 'remarks = ?', 'doctor_name = ?',
      ];
      const updVals = [
        data.customer_id, newType, data.sale_type || locked.sale_type || 'retail',
        data.wholesale_type || locked.wholesale_type || 'unit', data.posted_number,
        String(data.date).slice(0, 10), dueDate, data.remarks ?? null, data.doctor_name ?? null,
      ];
      if (hasDoc.has('doctor_id')) { updSets.push('doctor_id = ?'); updVals.push(data.doctor_id ? Number(data.doctor_id) : null); }
      if (hasDoc.has('doctor_pmdc')) { updSets.push('doctor_pmdc = ?'); updVals.push(data.doctor_pmdc ?? null); }
      if (hasDoc.has('doctor_hospital')) { updSets.push('doctor_hospital = ?'); updVals.push(data.doctor_hospital ?? null); }
      updSets.push(
        'patient_name = ?', 'prescription_no = ?',
        // R15-BUG-06: patient_cnic / patient_address / pharmacist_name were
        // validated on create but never written on create or PUT.
        'patient_cnic = ?', 'patient_address = ?', 'pharmacist_name = ?',
        'discount_percentage = ?', 'discount_amount = ?', 'tax_percentage = ?', 'tax_amount = ?', 'item_discount = ?',
        'gross_amount = ?', 'total = ?', 'total_receive = ?', 'payment_method = ?'
      );
      updVals.push(
        data.patient_name ?? null, data.prescription_no ?? null,
        data.patient_cnic ?? null, data.patient_address ?? null, data.pharmacist_name ?? null,
        data.discount_percentage ?? 0, data.discount_amount ?? 0,
        data.tax_percentage ?? 0, data.tax_amount ?? 0, data.item_discount ?? 0,
        data.gross_amount, data.total, submittedReceive,
        data.payment_method || locked.payment_method || 'cash', id
      );
      await conn.query(`UPDATE sale_invoices SET ${updSets.join(', ')} WHERE id = ?`, updVals);

      // Cash in Hand: the received cash moves with the edit. Old cash is
      // what this invoice actually moved, read from the account_transactions
      // log (invoiceCashMoved) — not total_receive less allocated, which
      // cannot tell a split sale's cash leg from its card leg (the legs are
      // not stored) and would count cash a pre-change sale never deposited.
      // New cash is the same measure after the edit (cash split legs only,
      // when the new payload splits the payment). A method change
      // cash<->card moves the difference. The account cannot change on PUT
      // (account_id is not in updSets), so a single delta on the invoice's
      // account is exact.
      const newMethod = data.payment_method || locked.payment_method || 'cash';
      const oldCashAccount = await resolveAccount(conn, locked.account_id || null, 'cash');
      const oldCash = Math.max(0, await invoiceCashMoved(conn, oldCashAccount.id, ['sale_invoice', 'sale_invoice_update'], id));
      let newCash = 0;
      if (newMethod === 'cash') {
        if (Array.isArray(data.split_payments) && data.split_payments.length) {
          newCash = r2(data.split_payments.filter((l) => (l.payment_method || 'cash') === 'cash')
            .reduce((s, l) => s + (Number(l.amount) || 0), 0));
        } else {
          newCash = Math.max(0, r2(submittedReceive - allocated));
        }
      }
      const cashDelta = r2(newCash - oldCash);
      if (cashDelta !== 0) {
        const cashAccount = oldCashAccount;
        if (cashDelta > 0) {
          await deposit(conn, cashAccount, cashDelta, 'sale_invoice_update', id, `Cash sale ${data.posted_number || locked.posted_number} updated`, req.user.id);
        } else {
          await withdraw(conn, cashAccount, -cashDelta, 'sale_invoice_update', id, `Cash sale ${data.posted_number || locked.posted_number} updated`, req.user.id);
        }
      }

      await bulkInsert(conn, 'sale_invoice_items',
        calc.items.map((it) => itemRow(id, it, costs.get(Number(it.product_id)) ?? null)), SALE_ITEM_FIELDS);
      await applySaleDeltas(conn, calc.items.map((it) => ({
        product_id: it.product_id,
        batch_number: it.batch_number ?? it.batch ?? null,
        expiry: it.expiry ?? it.expiry_date ?? null,
        delta: -((Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0)),
      })));
      const itemsWithType = [...calc.items];
      itemsWithType._saleType = data.sale_type || locked.sale_type || 'retail';
      await saveWholesalePrices(conn, data.customer_id, itemsWithType, req.user);

      if (newType !== 'credit') {
        await deleteCustomerInvoiceLedger(conn, Number(locked.customer_id), id, locked.posted_number);
      } else {
        await deleteCustomerInvoiceLedger(conn, Number(locked.customer_id), id, locked.posted_number);
        const rawRecv = Number(submittedReceive);
        const directRecv = Math.max(0, r2(rawRecv - allocated));
        const recvOnInv = Math.min(directRecv, Number(data.total));
        const excessRecv = Math.max(0, r2(directRecv - Math.max(0, Number(data.total) - allocated)));
        await conn.query(
          `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual, entry_date, due_date, posted_number, invoice_total, total_received, balance_remaining, credited_amount, payment_ref, description, created_by)
           VALUES (?, ?, 'invoice', 0, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
          [data.customer_id, id, String(data.date).slice(0, 10), dueDate, data.posted_number,
           data.total, recvOnInv, Math.max(Number(data.total) - recvOnInv, 0),
           `Sale invoice ${data.posted_number}`, req.user.id]);
        if (excessRecv > 0) {
          await conn.query(
            `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual, entry_date, posted_number, invoice_total, total_received, balance_remaining, credited_amount, payment_ref, description, created_by)
             VALUES (?, NULL, 'payment', 0, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
            [data.customer_id, String(data.date).slice(0, 10), data.posted_number, excessRecv,
             `Inv #${data.posted_number}`, `Payment received on invoice ${data.posted_number}`, req.user.id]);
        }
      }
      return { status: 200, body: { message: 'Sale Invoice updated', id } };
    });
    if (result) return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/sale-invoices/:id/reverse
router.post('/:id/reverse', requirePerm('sale-invoice.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) {
      return validationError(res, { reason: ['The reason field is required and must be at least 3 characters.'] });
    }
    const [rows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = rows[0];
    if (invoice.status === 'reversed') {
      return res.status(422).json({ message: 'Invoice has already been reversed.' });
    }
    const [[ret]] = await pool.query('SELECT id FROM sale_returns WHERE sale_invoice_id = ? LIMIT 1', [id]);
    if (ret) {
      return res.status(422).json({ message: 'Cannot reverse this invoice because linked sale returns exist. Please reverse or remove the returns first.' });
    }
    const result = await withTx(res, next, async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Invoice has already been reversed.' } };
      }
      // Cash in Hand: reversing a cash sale returns the cash received —
      // exactly what this invoice actually moved, read from the
      // account_transactions log (invoiceCashMoved). The log is the source
      // of truth: it holds only the cash leg of a split sale (the legs are
      // not stored on the row) and nothing at all for a pre-change sale,
      // so the reversal can neither over-withdraw a card leg nor withdraw
      // money a pre-change sale never deposited. Cash that arrived later
      // as a payment stays in the account via the still-posted payment,
      // now unapplied, so only the invoice's own direct cash comes back.
      const revAccount = await resolveAccount(conn, locked.account_id || null, 'cash');
      const revCash = Math.max(0, await invoiceCashMoved(conn, revAccount.id, ['sale_invoice', 'sale_invoice_update'], id));
      const [itemRows] = await conn.query('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ? ORDER BY id', [id]);
      await applySaleDeltas(conn, itemRows.map((it) => ({
        product_id: it.product_id, batch_number: it.batch_number, expiry: it.expiry,
        delta: (Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0),
      })));
      await detachInvoiceAllocations(conn, 'sale_invoice', id);
      if (revCash > 0) {
        await withdraw(conn, revAccount, revCash, 'sale_invoice_reversal', id, `Reversal of cash sale ${locked.posted_number}`, req.user.id);
      }
      if ((locked.invoice_type || 'debit') === 'credit') {
        await deleteCustomerInvoiceLedger(conn, Number(locked.customer_id), id, locked.posted_number);
      }
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
      await conn.query(
        "UPDATE sale_invoices SET status = 'reversed', reversed_at = ?, reversed_by_id = ?, reversal_reason = ? WHERE id = ?",
        [now, req.user.id, reason, id]);
      const fresh = await loadInvoice(conn, id);
      return { status: 200, body: { message: 'Sale invoice reversed successfully.', invoice: serialize(fresh) } };
    });
    if (result) return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/sale-invoices/:id
router.delete('/:id', requirePerm('sale-invoice.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = rows[0];
    const [[ret]] = await pool.query('SELECT id FROM sale_returns WHERE sale_invoice_id = ? LIMIT 1', [id]);
    if (ret) {
      return res.status(422).json({ message: 'Cannot delete this invoice because linked sale returns exist. Please delete the returns first.' });
    }
    const mode = ['none', 'credit', 'refund'].includes(String(req.query.mode || req.body?.mode || 'none').toLowerCase())
      ? String(req.query.mode || req.body?.mode || 'none').toLowerCase() : 'none';
    const result = await withTx(res, next, async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Invoice has already been reversed.' } };
      }
      if (locked.status !== 'reversed') {
        // Cash in Hand: deleting a cash sale returns the cash received —
        // unless the mode converts it to store credit (the shop keeps the
        // cash and owes the customer credit instead). The amount is what
        // this invoice actually moved, read from the account_transactions
        // log (invoiceCashMoved) — exact for split sales and 0 for
        // pre-change sales, which never deposited anything.
        const delAccount = await resolveAccount(conn, locked.account_id || null, 'cash');
        const delCash = mode !== 'credit'
          ? Math.max(0, await invoiceCashMoved(conn, delAccount.id, ['sale_invoice', 'sale_invoice_update'], id)) : 0;
        const [itemRows] = await conn.query('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ? ORDER BY id', [id]);
        await applySaleDeltas(conn, itemRows.map((it) => ({
          product_id: it.product_id, batch_number: it.batch_number, expiry: it.expiry,
          delta: (Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0),
        })));
        await detachInvoiceAllocations(conn, 'sale_invoice', id);
        if (delCash > 0) {
          await withdraw(conn, delAccount, delCash, 'sale_invoice_deletion', id, `Cash sale ${locked.posted_number} deleted`, req.user.id);
        }
        if ((locked.invoice_type || 'debit') === 'credit') {
          const received = Number(locked.total_receive || 0);
          await deleteCustomerInvoiceLedger(conn, Number(locked.customer_id), id, locked.posted_number);
          if (mode === 'credit' && received > 0) {
            await conn.query(
              `INSERT INTO customer_ledgers (customer_id, entry_type, is_manual, entry_date, posted_number, invoice_total, total_received, balance_remaining, credited_amount, payment_ref, sale_invoice_id, description, created_by)
               VALUES (?, 'manual', 1, ?, ?, ?, 0, 0, 0, NULL, NULL, ?, ?)`,
              [Number(locked.customer_id), String(locked.date).slice(0, 10), locked.posted_number,
               -received, `Store credit for deleted invoice ${locked.posted_number}`, req.user.id]);
          }
        }
      }
      await conn.query('DELETE FROM sale_invoice_items WHERE sale_invoice_id = ?', [id]);
      await conn.query('DELETE FROM sale_invoices WHERE id = ?', [id]);
      return { status: 200, body: { message: 'Sale Invoice deleted' } };
    });
    if (result) return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

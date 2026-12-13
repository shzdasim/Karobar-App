// Supplier ledger — port of App\Http\Controllers\SupplierLedgerController.
// Unlike the customer ledger, rows live entirely in supplier_ledgers;
// invoice rows are refreshed read-through from purchase_invoices on read.
// The print route is public (unsigned URL, same divergence as the
// sale-invoice print route). Account / cash-drawer effects in settle-invoice
// are deferred to Phase 3.
const express = require('express');
const { pool } = require('../db');
const { validationError, serialize, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { signedUrl, requireSignedOrBearer } = require('../services/signedUrls');
const suppLedgerScope = (q) => `print:supplier_ledger:${Number(q.supplier_id)||0}:type=${String(q.type||'a4').toLowerCase()==='thermal'?'thermal':'a4'}:from=${q.from||''}:to=${q.to||''}`;
const { checkStringLengths } = require('../crud');
const { recordPayment, reversePayment, applyPartyCredits } = require('../services/payments');

const router = express.Router();

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const dateOnly = (v) => (v ? String(v).slice(0, 10) : null);

async function allocatedByInvoice(conn, invoiceType, ids) {
  if (!ids.length) return {};
  const [rows] = await conn.query(
    `SELECT pa.invoice_id, COALESCE(SUM(pa.amount), 0) AS total FROM payment_allocations pa
     JOIN payments p ON p.id = pa.payment_id AND p.status = 'posted'
     WHERE pa.invoice_type = ? AND pa.invoice_id IN (${ids.map(() => '?').join(',')}) GROUP BY pa.invoice_id`,
    [invoiceType, ...ids]);
  const map = {};
  for (const r of rows) map[Number(r.invoice_id)] = Number(r.total);
  return map;
}

async function calculateOpeningBalance(conn, supplierId, from) {
  if (!from) return 0;
  const [priorRows] = await conn.query(
    `SELECT sl.*, pi.status AS inv_status, pi.total_amount AS inv_total_amount, pi.total_paid AS inv_total_paid
     FROM supplier_ledgers sl
     LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
     WHERE sl.supplier_id = ? AND sl.entry_date < ?`,
    [supplierId, from]);
  const priorInvIds = [...new Set(priorRows.map((r) => r.purchase_invoice_id).filter(Boolean))];
  const priorAllocated = await allocatedByInvoice(conn, 'purchase_invoice', priorInvIds);
  let opening = 0;
  for (const row of priorRows) {
    if (row.entry_type === 'invoice' && row.inv_status === 'reversed') continue;
    let invTotal = Number(row.invoice_total || 0);
    let paidOnInv = Number(row.total_paid || 0);
    if (row.entry_type === 'invoice' && row.purchase_invoice_id) {
      invTotal = Number(row.inv_total_amount ?? invTotal);
      const rawPaid = Number(row.inv_total_paid ?? paidOnInv);
      const alloc = priorAllocated[Number(row.purchase_invoice_id)] || 0;
      paidOnInv = Math.max(0, Math.min(rawPaid - alloc, invTotal));
    }
    if (['invoice', 'manual'].includes(row.entry_type)) opening += invTotal - paidOnInv;
    else if (row.entry_type === 'payment') opening -= Number(row.debited_amount || 0);
  }
  return r2(opening);
}

async function buildSupplierView(conn, supplierId, from, to) {
  const toPlusOne = to ? (() => { const d = new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })() : null;
  const [rows] = await conn.query(
    `SELECT * FROM supplier_ledgers WHERE supplier_id = ?
     ${from ? 'AND entry_date >= ?' : ''} ${toPlusOne ? 'AND entry_date < ?' : ''}
     ORDER BY entry_date ASC, id ASC`,
    [supplierId, ...(from ? [from] : []), ...(toPlusOne ? [toPlusOne] : [])]);
  const invIds = [...new Set(rows.map((r) => r.purchase_invoice_id).filter(Boolean))];
  const allocated = await allocatedByInvoice(conn, 'purchase_invoice', invIds);
  let invoicesById = new Map();
  if (invIds.length) {
    const [invRows] = await conn.query(
      `SELECT id, invoice_number, posted_number, total_amount, total_paid FROM purchase_invoices WHERE id IN (${invIds.map(() => '?').join(',')})`,
      invIds);
    invoicesById = new Map(invRows.map((i) => [Number(i.id), i]));
  }
  const out = rows.map((row) => {
    const r = { ...row, purchase_invoice: null };
    const inv = row.purchase_invoice_id ? invoicesById.get(Number(row.purchase_invoice_id)) : null;
    if (inv) {
      r.purchase_invoice = { ...inv };
      if (row.entry_type === 'invoice') {
        const invTotal = Number(inv.total_amount ?? row.invoice_total ?? 0);
        const rawPaid = Number(inv.total_paid ?? row.total_paid ?? 0);
        const alloc = allocated[Number(inv.id)] || 0;
        const cashPaidOnInv = Math.max(0, Math.min(rawPaid - alloc, invTotal));
        const invSettled = Math.min(rawPaid, invTotal);
        const invDue = Math.max(0, r2(invTotal - invSettled));
        r.invoice_total = invTotal;
        r.total_paid = r2(invSettled);
        r.credit_remaining = invDue;
        r.invoice_settled = r2(invSettled);
        r.invoice_due = invDue;
        r._cash_paid = r2(cashPaidOnInv);
      }
    }
    return r;
  });
  const openingBalance = await calculateOpeningBalance(conn, supplierId, from);
  const invoiceRows = out.filter((r) => ['invoice', 'manual'].includes(r.entry_type));
  const paymentRows = out.filter((r) => r.entry_type === 'payment');
  const sum = (arr, f) => arr.reduce((s, r) => s + Number(r[f] || 0), 0);
  const cashPaidTotal = invoiceRows.reduce((s, r) => s + Number(r._cash_paid ?? r.total_paid ?? 0), 0);
  for (const r of out) delete r._cash_paid;
  const summary = {
    opening_balance: openingBalance,
    total_invoiced: r2(sum(invoiceRows, 'invoice_total')),
    paid_on_invoice: r2(sum(invoiceRows, 'total_paid')),
    payments_debited: r2(sum(paymentRows, 'debited_amount')),
    net_balance: r2(openingBalance + sum(invoiceRows, 'invoice_total') - (cashPaidTotal + sum(paymentRows, 'debited_amount'))),
  };
  return { data: out, summary };
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// GET /api/supplier-ledger/print — public (unsigned URL, see print-url).
router.get('/print', requireSignedOrBearer((req) => suppLedgerScope(req.query)), async (req, res, next) => {
  try {
    const supplierId = Number(req.query.supplier_id);
    if (!supplierId) return res.status(404).json({ message: 'Supplier is required' });
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const supplier = sRows[0];
    const [setRows] = await pool.query('SELECT * FROM settings ORDER BY id LIMIT 1');
    const setting = setRows[0] || {};
    const type = ['a4', 'thermal'].includes(String(req.query.type || setting.printer_type || 'a4').toLowerCase())
      ? String(req.query.type || setting.printer_type || 'a4').toLowerCase() : 'a4';
    // Central resolution (corrective pass): Settings template (incl.
    // custom) validated here, loud 422 on unknown — no bypass.
    const { resolveOrSend } = require('../services/printResolution');
    const resolved = resolveOrSend(res, setting, { paper: type, template: req.query.template });
    if (!resolved) return;
    const { getPrintCalibration } = require('../services/printCalibration');
    const cal = getPrintCalibration(setting, resolved.paper, resolved.customTemplate ? resolved.customTemplate.base : resolved.template);
    cal.template = resolved.template;
    const pageCss = type === 'thermal'
      ? `${cal.pageCss}*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;}body{font-family:Arial,sans-serif;font-weight:600;margin:0 0 0 ${cal.leftOffsetMm}mm;width:${cal.widthCss};max-width:100%;padding:${cal.marginTopMm}mm 2px ${cal.marginBottomMm}mm 2px;color:#000;font-size:${(11.5 * cal.fontScale / 100).toFixed(1)}px}table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{overflow-wrap:anywhere}th,td{border-bottom:1px solid #000;padding:3px 2px;font-size:${(11 * cal.fontScale / 100).toFixed(1)}px}th{background:#000;color:#fff;font-weight:800;text-align:left}h1{font-size:16px;font-weight:800;margin:0}h2{font-size:13px;font-weight:800;color:#000;margin:4px 0}.summary{margin:6px 0;font-size:11.5px;font-weight:700}b,strong{font-weight:800}${cal.contrastCss}`
      : `${cal.pageCss}*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;}body{font-family:Arial,sans-serif;font-weight:600;margin:0 0 0 ${cal.leftOffsetMm}mm;width:${cal.widthCss};max-width:100%;padding:${cal.marginTopMm}mm 2px ${cal.marginBottomMm}mm 2px;color:#000;font-size:${(14 * cal.fontScale / 100).toFixed(1)}px}table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{overflow-wrap:anywhere}th,td{border:1px solid #000;padding:6px 8px;font-size:${(14 * cal.fontScale / 100).toFixed(1)}px}th{background:#000;color:#fff;font-weight:800;text-align:left}h1{font-size:21px;font-weight:800}h2{font-size:15px;font-weight:800;color:#000}.summary{margin:12px 0;font-size:15px;font-weight:700}b,strong{font-weight:800}${cal.contrastCss}`;
    const from = req.query.from || null;
    const to = req.query.to || null;
    const { data, summary } = await buildSupplierView(pool, supplierId, from, to);
    let balance = summary.opening_balance;
    const rowsHtml = data.map((r) => {
      const invoiceTotal = Number(r.invoice_total || 0);
      const paidOnInv = Number(r.total_paid || 0);
      const payment = Number(r.debited_amount || 0);
      let creditRemaining = 0;
      if (['invoice', 'manual'].includes(r.entry_type)) {
        creditRemaining = Math.max(0, r2(invoiceTotal - paidOnInv));
        balance += invoiceTotal - paidOnInv;
      }
      if (r.entry_type === 'payment') balance -= payment;
      return `<tr>
        <td>${esc(dateOnly(r.entry_date))}</td><td>${esc(r.posted_number || '')}</td>
        <td>${esc(r.entry_type)}</td><td>${esc(r.description || '')}</td>
        <td style="text-align:right">${invoiceTotal.toFixed(2)}</td>
        <td style="text-align:right">${paidOnInv.toFixed(2)}</td>
        <td style="text-align:right">${payment.toFixed(2)}</td>
        <td style="text-align:right">${creditRemaining.toFixed(2)}</td>
        <td style="text-align:right">${r2(balance).toFixed(2)}</td></tr>`;
    }).join('');
    res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="karobar-print-config" content="${esc(require('../services/printGeometry').printMetaContent(cal.geometry,{document:'ledger'}))}"><meta name="karobar-template" content="${cal.template}"><title>Supplier Ledger — ${esc(supplier.name)}</title>
      <style>${pageCss}</style></head>
      <body><h1>${esc(setting.store_name || setting.name || 'Karobar')}</h1><h2>Supplier Ledger — ${esc(supplier.name)}${from ? ` (${esc(from)} to ${esc(to || '')})` : ''}</h2>
      <div class="summary">Opening: ${summary.opening_balance.toFixed(2)} &nbsp;|&nbsp; Total invoiced: ${summary.total_invoiced.toFixed(2)} &nbsp;|&nbsp; Paid on invoice: ${summary.paid_on_invoice.toFixed(2)} &nbsp;|&nbsp; Payments debited: ${summary.payments_debited.toFixed(2)} &nbsp;|&nbsp; <strong>Net balance: ${summary.net_balance.toFixed(2)}</strong></div>
      <table><thead><tr><th>Date</th><th>Posted #</th><th>Type</th><th>Description</th><th style="text-align:right">Invoiced</th><th style="text-align:right">Paid</th><th style="text-align:right">Debited</th><th style="text-align:right">Credit rem.</th><th style="text-align:right">Running</th></tr></thead>
      <tbody>${rowsHtml}</tbody></table>
      ${require('../services/printGeometry').OVERFLOW_CHECK_SCRIPT}</body></html>`);
  } catch (e) { next(e); }
});

router.use(authMiddleware);

// GET /api/supplier-ledger
router.get('/', requirePerm('supplier-ledger.view'), async (req, res, next) => {
  try {
    if (!req.query.supplier_id) return validationError(res, { supplier_id: ['The supplier id field is required.'] });
    const supplierId = Number(req.query.supplier_id);
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const view = await buildSupplierView(pool, supplierId, req.query.from || null, req.query.to || null);
    res.json(serialize(view));
  } catch (e) { next(e); }
});

// GET /api/supplier-ledger/print-url
router.get('/print-url', requirePerm('supplier-ledger.view'), async (req, res, next) => {
  try {
    const supplierId = Number(req.query.supplier_id);
    if (!supplierId) return res.status(422).json({ message: 'Supplier is required' });
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const params = new URLSearchParams();
    params.set('supplier_id', String(supplierId));
    for (const k of ['type', 'from', 'to']) if (req.query[k]) params.set(k, req.query[k]);
    res.json({ url: signedUrl(`/api/supplier-ledger/print?${params.toString()}`, suppLedgerScope(req.query)) });
  } catch (e) { next(e); }
});

// POST /api/supplier-ledger
router.post('/', requirePerm('supplier-ledger.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!data.supplier_id) errors.supplier_id = ['The supplier id field is required.'];
    if (!data.entry_date) errors.entry_date = ['The entry date field is required.'];
    // SQ12 sweep: presence-only check stored any string verbatim (sliced
    // to 10 chars on insert), so 2026-02-30 became a real ledger date.
    // Same strict calendar contract.
    else if (!isCalendarDate(String(data.entry_date).slice(0, 10))) errors.entry_date = ['The entry date is not a valid date.'];
    if (data.entry_type && !['payment', 'manual'].includes(data.entry_type)) errors.entry_type = ['The selected entry type is invalid.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'supplier_ledgers', { description: data.description, payment_ref: data.payment_ref, posted_number: data.posted_number, invoice_number: data.invoice_number })) return;
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [data.supplier_id]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const isPayment = data.entry_type === 'payment'
      || (Number(data.debited_amount ?? 0) > 0 && !data.purchase_invoice_id);
    const entryType = isPayment ? 'payment' : (data.purchase_invoice_id ? 'invoice' : 'manual');
    const invoiceTotal = Number(data.invoice_total ?? 0);
    const totalPaid = Number(data.total_paid ?? 0);
    const credit = Math.max(0, r2(invoiceTotal - totalPaid));
    const [ins] = await pool.query(
      `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, entry_date, description,
         posted_number, invoice_number, invoice_total, total_paid, debited_amount, payment_ref,
         credit_remaining, is_manual, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [data.supplier_id, data.purchase_invoice_id || null, entryType, String(data.entry_date).slice(0, 10),
       data.description ?? null, data.posted_number ?? null, data.invoice_number ?? null,
       invoiceTotal, totalPaid, Number(data.debited_amount ?? 0), data.payment_ref ?? null,
       credit, entryType !== 'invoice', req.user.id]);
    const [rows] = await pool.query('SELECT * FROM supplier_ledgers WHERE id = ? LIMIT 1', [ins.insertId]);
    return res.status(201).json({ data: serialize(rows[0]) });
  } catch (e) { next(e); }
});

// PUT /api/supplier-ledger/bulk
router.put('/bulk', requirePerm('supplier-ledger.update'), async (req, res, next) => {
  try {
    const rows = req.body?.rows;
    if (!Array.isArray(rows) || rows.length < 1) {
      return validationError(res, { rows: ['The rows field is required.'] });
    }
    const errors = {};
    rows.forEach((r, i) => {
      if (!r || !r.id) errors[`rows.${i}.id`] = ['The rows.' + i + '.id field is required.'];
      if (!r || !r.entry_date) errors[`rows.${i}.entry_date`] = ['The rows.' + i + '.entry date field is required.'];
      // SQ12 sweep: bulk PUT wrote entry_date verbatim too. Same contract.
      else if (!isCalendarDate(String(r.entry_date).slice(0, 10))) errors[`rows.${i}.entry_date`] = ['The rows.' + i + '.entry date is not a valid date.'];
      if (!r || r.invoice_total === undefined || r.invoice_total === null) errors[`rows.${i}.invoice_total`] = ['The rows.' + i + '.invoice total field is required.'];
      if (!r || r.total_paid === undefined || r.total_paid === null) errors[`rows.${i}.total_paid`] = ['The rows.' + i + '.total paid field is required.'];
    });
    if (Object.keys(errors).length) return validationError(res, errors);
    for (const r of rows) {
      if (await checkStringLengths(res, 'supplier_ledgers', { description: r.description, posted_number: r.posted_number, invoice_number: r.invoice_number, payment_ref: r.payment_ref })) return;
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const r of rows) {
        const [found] = await conn.query('SELECT * FROM supplier_ledgers WHERE id = ? FOR UPDATE', [r.id]);
        const row = found[0];
        if (!row) continue;
        const isSystemLinked = Boolean(row.payment_id);
        const isSystemInvoice = row.entry_type === 'invoice' && !row.is_manual;
        const invTotal = (isSystemInvoice || isSystemLinked) ? Number(row.invoice_total) : Number(r.invoice_total ?? 0);
        const totalPaid = (isSystemInvoice || isSystemLinked) ? Number(row.total_paid) : Number(r.total_paid ?? 0);
        const debited = isSystemLinked ? Number(row.debited_amount) : Number(r.debited_amount ?? 0);
        const credit = Math.max(0, r2(invTotal - totalPaid));
        await conn.query(
          `UPDATE supplier_ledgers SET entry_date = ?, description = ?, posted_number = ?, invoice_number = ?,
             invoice_total = ?, total_paid = ?, debited_amount = ?, payment_ref = ?, credit_remaining = ? WHERE id = ?`,
          [String(r.entry_date).slice(0, 10), r.description ?? null, r.posted_number ?? null,
           r.invoice_number ?? null, invTotal, totalPaid, debited,
           isSystemLinked ? row.payment_ref : (r.payment_ref ?? null), credit, r.id]);
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    res.json({ status: 'ok' });
  } catch (e) { next(e); }
});

// DELETE /api/supplier-ledger/:id
router.delete('/:id', requirePerm('supplier-ledger.delete'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM supplier_ledgers WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const row = rows[0];
    if (!row.is_manual && row.entry_type === 'invoice') {
      return res.status(422).json({ message: 'Cannot delete auto-synced invoice row.' });
    }
    if (row.payment_id) {
      const [pRows] = await pool.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [row.payment_id]);
      const payment = pRows[0];
      if (payment && payment.status !== 'reversed') {
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          await reversePayment(conn, payment, 'Deleted from Supplier Ledger', req.user);
          await conn.commit();
        } catch (e) {
          await conn.rollback().catch(() => {});
          throw e;
        } finally {
          conn.release();
        }
        return res.json({ status: 'ok' });
      }
    }
    await pool.query('DELETE FROM supplier_ledgers WHERE id = ?', [row.id]);
    res.json({ status: 'ok' });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/supplier-ledger/rebuild
router.post('/rebuild', requirePerm('supplier-ledger.update'), async (req, res, next) => {
  try {
    const supplierId = Number(req.body?.supplier_id);
    if (!supplierId) return validationError(res, { supplier_id: ['The supplier id field is required.'] });
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const conn = await pool.getConnection();
    let count = 0;
    try {
      await conn.beginTransaction();
      const [reversed] = await conn.query(
        "SELECT id FROM purchase_invoices WHERE supplier_id = ? AND status = 'reversed'", [supplierId]);
      const revIds = reversed.map((r) => r.id);
      if (revIds.length) {
        await conn.query(
          `DELETE FROM supplier_ledgers WHERE supplier_id = ? AND purchase_invoice_id IN (${revIds.map(() => '?').join(',')})`,
          [supplierId, ...revIds]);
      }
      const [invoices] = await conn.query(
        `SELECT id, supplier_id, invoice_number, posted_number, posted_date, total_amount, total_paid
         FROM purchase_invoices
         WHERE supplier_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')`,
        [supplierId]);
      const allocated = await allocatedByInvoice(conn, 'purchase_invoice', invoices.map((i) => i.id));
      for (const inv of invoices) {
        count += 1;
        const invTotal = r2(Number(inv.total_amount || 0));
        const rawPaid = r2(Number(inv.total_paid || 0));
        const alloc = r2(allocated[Number(inv.id)] || 0);
        const directPaid = Math.max(0, r2(rawPaid - alloc));
        const paidOnInv = Math.min(rawPaid, invTotal);
        const credit = Math.max(0, r2(invTotal - paidOnInv));
        const excessPaid = Math.max(0, r2(directPaid - Math.max(0, invTotal - alloc)));
        const entryDate = dateOnly(inv.posted_date) || new Date().toISOString().slice(0, 10);
        const [existing] = await conn.query(
          'SELECT id FROM supplier_ledgers WHERE supplier_id = ? AND purchase_invoice_id = ? LIMIT 1',
          [supplierId, inv.id]);
        if (existing.length) {
          await conn.query(
            `UPDATE supplier_ledgers SET entry_type = 'invoice', entry_date = ?, description = ?, posted_number = ?,
               invoice_number = ?, invoice_total = ?, total_paid = ?, debited_amount = 0, credit_remaining = ?,
               is_manual = 0 WHERE id = ?`,
            [entryDate, 'Invoice #' + inv.invoice_number, inv.posted_number, inv.invoice_number,
             invTotal, paidOnInv, credit, existing[0].id]);
        } else {
          await conn.query(
            `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, entry_date, description,
               posted_number, invoice_number, invoice_total, total_paid, debited_amount, credit_remaining,
               is_manual, created_by)
             VALUES (?, ?, 'invoice', ?, ?, ?, ?, ?, ?, 0, ?, 0, ?)`,
            [supplierId, inv.id, entryDate, 'Invoice #' + inv.invoice_number, inv.posted_number,
             inv.invoice_number, invTotal, paidOnInv, credit, req.user.id]);
        }
        if (inv.posted_number) {
          await conn.query(
            "DELETE FROM supplier_ledgers WHERE supplier_id = ? AND payment_ref = ? AND entry_type = 'payment' AND payment_id IS NULL",
            [supplierId, 'Inv #' + inv.posted_number]);
          if (excessPaid > 0) {
            await conn.query(
              `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, entry_date, description,
                 posted_number, invoice_number, invoice_total, total_paid, debited_amount, credit_remaining,
                 is_manual, payment_ref, created_by)
               VALUES (?, NULL, 'payment', ?, ?, ?, ?, 0, 0, ?, 0, 0, ?, ?)`,
              [supplierId, entryDate, 'Payment made on invoice ' + inv.posted_number, inv.posted_number,
               inv.invoice_number, excessPaid, 'Inv #' + inv.posted_number, req.user.id]);
          }
        }
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    res.json({ status: 'ok', count });
  } catch (e) { next(e); }
});

// POST /api/supplier-ledger/settle-invoice
router.post('/settle-invoice', requirePerm('supplier-ledger.update'), async (req, res, next) => {
  try {
    const data = req.body || {};
    // SQ3-BUG-02: any payment_method string was accepted and stored verbatim
    // (recordPayment gets data.payment_method || 'cash' below). Same enum as
    // POST /api/payments (fix run 2); credit_note is created internally only.
    if (data.payment_method && !['cash', 'card', 'bank_transfer', 'cheque', 'mobile_wallet', 'other'].includes(data.payment_method)) return validationError(res, { payment_method: ['The selected payment method is invalid.'] });
    // SQ11-BUG-02: the settle call used to drop cheque_status/cheque_date,
    // so a cheque settled as pending was stored cleared and debited the
    // bank at once (recordPayment derives 'cleared' for a status-less,
    // date-less cheque). Pass them through; an invalid status 422s (same
    // enum as POST /api/payments). Absent, the default is unchanged
    // (chequeStatusFor derives cleared unless a future cheque_date says
    // pending).
    if (data.cheque_status && !['pending', 'deposited', 'cleared'].includes(data.cheque_status)) return validationError(res, { cheque_status: ['The selected cheque status is invalid.'] });
    if (!data.purchase_invoice_id) return validationError(res, { purchase_invoice_id: ['The purchase invoice id field is required.'] });
    const [invRows] = await pool.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [data.purchase_invoice_id]);
    if (!invRows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = invRows[0];
    const invoiceTotal = Number(invoice.total_amount || 0);
    const paid = Number(invoice.total_paid || 0);
    const balance = r2(Math.max(invoiceTotal - paid, 0));
    if (balance <= 0) {
      return res.json({ status: 'ok', settled: 0, message: 'Invoice is already fully paid' });
    }
    const reqAmount = data.amount !== undefined && data.amount !== null && data.amount !== '' ? r2(Number(data.amount)) : balance;
    if (!(reqAmount > 0)) {
      return validationError(res, { amount: ['The amount must be greater than 0.'] });
    }
    const targetSettle = r2(Math.min(balance, reqAmount));
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [invoice.supplier_id]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const refLabel = invoice.posted_number || invoice.invoice_number || ('#' + invoice.id);
    const entryDate = data.entry_date ? String(data.entry_date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const conn = await pool.getConnection();
    let paymentId = null;
    let creditApplied = 0;
    try {
      await conn.beginTransaction();
      if (data.use_unallocated !== false) {
        const [[unapp]] = await conn.query(
          "SELECT COALESCE(SUM(unapplied_amount), 0) AS s FROM payments WHERE party_type = 'supplier' AND party_id = ? AND status = 'posted' AND unapplied_amount > 0",
          [invoice.supplier_id]
        );
        const availCredit = r2(Number(unapp?.s || 0));
        if (availCredit > 0) {
          creditApplied = r2(Math.min(targetSettle, availCredit));
          if (creditApplied > 0) {
            await applyPartyCredits(conn, 'supplier', Number(invoice.supplier_id), [{ invoice_id: invoice.id, amount: creditApplied }], req.user);
          }
        }
      }
      const cashToPay = r2(Math.max(targetSettle - creditApplied, 0));
      if (cashToPay > 0) {
        const payment = await recordPayment(conn, 'supplier', Number(invoice.supplier_id), {
          payment_date: entryDate,
          amount: cashToPay,
          payment_method: data.payment_method || 'cash',
          account_id: data.account_id || null,
          cheque_status: data.cheque_status ?? null,
          cheque_date: data.cheque_date ? String(data.cheque_date).slice(0, 10) : null,
          reference: 'Inv ' + refLabel,
          notes: 'Settled Purchase Invoice ' + refLabel,
          allocations: [{ invoice_id: invoice.id, amount: cashToPay }],
        }, req.user);
        paymentId = payment.id;
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    res.json({
      status: 'ok', settled: targetSettle, credit_applied: creditApplied, cash_paid: r2(targetSettle - creditApplied),
      purchase_invoice_id: invoice.id, posted_number: invoice.posted_number, payment_id: paymentId,
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

// Party info card — one read-only endpoint behind the compact
// expandable party strip on the purchase / sale / distribution
// invoice forms (Malik: select supplier/customer, see phone, address,
// old/remaining bills, credit/debit leftover, NTN/licence, limit and
// terms in one line, expandable, no space waste).
//
// GET /api/party-info/customer/:id?channel=retail|wholesale
// GET /api/party-info/supplier/:id
//
// Why a new endpoint instead of the existing credit-summary routes:
// those return no address/NTN/licence/open-bill detail, and the
// customer one nets sale_invoices only (manual/opening ledger rows
// and payments never move it), so the strip could show a stale
// balance. Here net_balance is SIGNED (+ = party owes us / we owe
// the supplier, - = advance leftover) and computed from the ledger
// exactly the way the ledger pages compute their header net:
//
// Customer (mirrors customerLedger buildLedgerView summary):
//   credit sale invoices (non-reversed, read live):
//     total - clamp(total_receive - allocated, 0, total)
//     (allocated receipts step on their own payment row, never twice)
//   + manual ledger rows: invoice_total - total_received
//   + unlinked invoice ledger rows (opening/imported, no live bill):
//     invoice_total - total_received
//   + payment ledger rows: paid-to-customer +, received -
//   + debit (cash) bill shortfall: 0 < total_receive < total
//     (a legacy debit bill with total_receive 0 was paid in full at
//     the counter — same convention as accounting.js / payableSql)
//   Walk-In has no party account: net is 0, is_walk_in true.
//
// Supplier (mirrors supplierLedger buildSupplierView summary and
// suppliers.js payableSql, plus unlinked credit bills the ledger
// view cannot see):
//   supplier_ledgers rows: payment -debited_amount; invoice linked
//     to a purchase bill: total_amount - clamp(total_paid -
//     allocated, 0, total_amount); manual/unlinked invoice rows:
//     invoice_total - total_paid
//   + credit purchase bills with no ledger invoice row:
//     total_amount - clamp(total_paid - allocated, 0, total_amount)
//   + debit purchase bill shortfall with no ledger row (same
//     legacy total_paid = 0 means paid-in-full convention)
//
// debit_leftover / credit_leftover name the same signed net in
// accounting words: a customer due is a debit leftover and their
// advance a credit leftover; a supplier payable is a credit
// leftover and an advance paid to them a debit leftover.
const express = require('express');
const { pool } = require('../db');
const { todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const channelSep = require('../services/channelSeparation');
const distribution = require('../services/distribution');

const router = express.Router();
router.use(authMiddleware);

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const d10 = (v) => {
  if (!v) return null;
  if (v instanceof Date) {
    const p = (x) => String(x).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return String(v).slice(0, 10) || null;
};
const isWalkInName = (name) => /walk[\s\-_]*in/i.test(String(name || '').trim());

// Posted payment allocations per invoice (cash-basis step guard).
const ALLOC_JOIN = (invoiceType, idRef) => `LEFT JOIN (
    SELECT pa.invoice_id, SUM(pa.amount) AS alloc FROM payment_allocations pa
    JOIN payments p ON p.id = pa.payment_id AND p.status = 'posted'
    WHERE pa.invoice_type = '${invoiceType}' GROUP BY pa.invoice_id
  ) a ON a.invoice_id = ${idRef}`;
// clamp(received - allocated, 0, total); total <= 0 clamps to 0 so the
// delta stays the (negative) total, exactly like the ledger views.
const cashOnInvoice = (totalRef, receivedRef) => `CASE
    WHEN ${totalRef} <= 0 THEN 0
    WHEN (COALESCE(${receivedRef}, 0) - COALESCE(a.alloc, 0)) <= 0 THEN 0
    WHEN (COALESCE(${receivedRef}, 0) - COALESCE(a.alloc, 0)) >= ${totalRef} THEN ${totalRef}
    ELSE (COALESCE(${receivedRef}, 0) - COALESCE(a.alloc, 0)) END`;

async function unappliedCredit(partyType, partyId) {
  try {
    const [[row]] = await pool.query(
      `SELECT COALESCE(SUM(unapplied_amount), 0) AS s FROM payments
       WHERE party_type = ? AND party_id = ? AND status = 'posted'`,
      [partyType, partyId]);
    return r2(row.s);
  } catch { return 0; }
}

function openBillStats(openRows, today) {
  let amount = 0, overdueAmount = 0, overdueCount = 0, oldestDue = null;
  for (const inv of openRows) {
    const due = r2(Math.max(Number(inv.due || 0), 0));
    amount = r2(amount + due);
    const dueDate = d10(inv.due_date) || d10(inv.date);
    if (dueDate && (!oldestDue || dueDate < oldestDue)) oldestDue = dueDate;
    if (dueDate && dueDate < today && due > 0.005) {
      overdueAmount = r2(overdueAmount + due);
      overdueCount += 1;
    }
  }
  return {
    open_bills_count: openRows.length,
    open_bills_amount: amount,
    overdue_count: overdueCount,
    overdue_amount: overdueAmount,
    oldest_due_date: oldestDue,
  };
}

function balanceFields(net, partyType) {
  const due = r2(Math.max(net, 0));
  const advance = r2(Math.max(-net, 0));
  return {
    net_balance: r2(net),
    due_amount: due,
    advance_amount: advance,
    debit_leftover: partyType === 'customer' ? due : advance,
    credit_leftover: partyType === 'customer' ? advance : due,
  };
}

async function customerPartyInfo(id, channel) {
  const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const c = rows[0];
  const walkIn = isWalkInName(c.name);
  const today = todayStr();

  const [[invAgg]] = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN COALESCE(si.total_receive, 0) > 0
                               AND si.total > si.total_receive
                              THEN si.total - si.total_receive ELSE 0 END), 0) AS debit_shortfall
     FROM sale_invoices si
     WHERE si.customer_id = ? AND COALESCE(si.invoice_type, 'debit') = 'debit'
       AND (si.status IS NULL OR si.status != 'reversed')`,
    [id]);
  const [[creditAgg]] = await pool.query(
    `SELECT COALESCE(SUM(si.total - ${cashOnInvoice('si.total', 'si.total_receive')}), 0) AS net
     FROM sale_invoices si ${ALLOC_JOIN('sale_invoice', 'si.id')}
     WHERE si.customer_id = ? AND si.invoice_type = 'credit'
       AND (si.status IS NULL OR si.status != 'reversed')`,
    [id]);
  const [[ledgerAgg]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN entry_type = 'manual'
                          OR (entry_type = 'invoice' AND sale_invoice_id IS NULL)
                         THEN COALESCE(invoice_total, 0) - COALESCE(total_received, 0)
                         ELSE 0 END), 0) AS manual_net,
       COALESCE(SUM(CASE WHEN entry_type = 'manual'
                          OR (entry_type = 'invoice' AND sale_invoice_id IS NULL)
                         THEN GREATEST(COALESCE(invoice_total, 0) - COALESCE(total_received, 0), 0)
                         ELSE 0 END), 0) AS manual_due,
       COALESCE(SUM(CASE WHEN entry_type = 'payment'
                         THEN CASE WHEN money_direction = 'paid'
                                   THEN COALESCE(credited_amount, 0)
                                   ELSE -COALESCE(credited_amount, 0) END
                         ELSE 0 END), 0) AS payment_net
     FROM customer_ledgers WHERE customer_id = ?`,
    [id]);
  const net = walkIn ? 0 : r2(
    Number(creditAgg.net) + Number(invAgg.debit_shortfall)
    + Number(ledgerAgg.manual_net) + Number(ledgerAgg.payment_net));

  const [open] = await pool.query(
    `SELECT id, date, due_date, (total - total_receive) AS due FROM sale_invoices
     WHERE customer_id = ? AND invoice_type = 'credit'
       AND (status IS NULL OR status != 'reversed')
       AND (total - total_receive) > 0.005 ORDER BY date ASC, id ASC`,
    [id]);
  const terms = channelSep.creditTermsFor(c, channel);
  const creditLimit = terms.limit === null || terms.limit === undefined ? null : Number(terms.limit);

  let licence = null;
  try {
    const ctx = await distribution.distributionContext();
    const lic = distribution.primaryLicence
      ? distribution.primaryLicence(c) : null;
    licence = {
      number: lic?.no || c.drug_licence_no || c.registration_no || null,
      expiry: lic?.expiry || d10(c.drug_licence_expiry) || d10(c.registration_expiry),
      kind: lic?.kind || (c.drug_licence_no ? 'drug_licence' : c.registration_no ? 'registration' : null),
      status: distribution.licenceStatus(c, { warnDays: ctx.warn_days }),
    };
  } catch {
    licence = {
      number: c.drug_licence_no || c.registration_no || null,
      expiry: d10(c.drug_licence_expiry) || d10(c.registration_expiry),
      kind: c.drug_licence_no ? 'drug_licence' : c.registration_no ? 'registration' : null,
      status: distribution.licenceStatus(c),
    };
  }

  let townName = null, areaName = c.area_name || null, salesmanName = null;
  try {
    if (c.town_id) {
      const [t] = await pool.query('SELECT name FROM distribution_towns WHERE id = ? LIMIT 1', [c.town_id]);
      townName = t[0]?.name || null;
    }
    if (c.area_id) {
      const [a] = await pool.query('SELECT name FROM distribution_areas WHERE id = ? LIMIT 1', [c.area_id]);
      if (a.length) areaName = a[0].name;
    }
    if (c.distribution_salesman_id) {
      const [s] = await pool.query('SELECT name FROM distribution_salesmen WHERE id = ? LIMIT 1', [c.distribution_salesman_id]);
      salesmanName = s[0]?.name || null;
    }
  } catch { /* distribution masters absent on an unmigrated DB */ }

  return {
    party_type: 'customer',
    party_id: Number(c.id),
    channel,
    is_walk_in: walkIn,
    name: c.name,
    phone: c.phone || c.mobile || null,
    mobile: c.mobile || null,
    email: c.email || null,
    address: c.address || null,
    tax_number: c.tax_number || null,
    tax_status: c.tax_status || null,
    atl_status: c.atl_status || null,
    strn: c.strn || null,
    licence,
    credit_status: c.credit_status || 'active',
    credit_limit: creditLimit,
    credit_days: terms.days,
    available_credit: creditLimit !== null && creditLimit > 0
      ? Math.max(0, r2(creditLimit - net)) : null,
    is_limit_exceeded: creditLimit !== null && creditLimit > 0 && net > creditLimit,
    ...balanceFields(net, 'customer'),
    ...openBillStats(open, today),
    opening_manual_due: r2(ledgerAgg.manual_due),
    unapplied_credit: await unappliedCredit('customer', id),
    distribution_customer_type: c.distribution_customer_type || null,
    proprietor_name: c.proprietor_name || null,
    contact_person: c.contact_person || null,
    contact_mobile: c.contact_mobile || null,
    town_name: townName,
    area_name: areaName,
    salesman_name: salesmanName,
    balance_source: 'ledger',
  };
}

async function supplierPartyInfo(id) {
  const [rows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const s = rows[0];
  const today = todayStr();

  const [[ledgerAgg]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE
         WHEN sl.entry_type = 'payment' THEN -COALESCE(sl.debited_amount, 0)
         WHEN sl.entry_type = 'invoice' AND pi.id IS NOT NULL
           THEN pi.total_amount - ${cashOnInvoice('pi.total_amount', 'pi.total_paid')}
         ELSE COALESCE(sl.invoice_total, 0) - COALESCE(sl.total_paid, 0) END), 0) AS ledger_net,
       COALESCE(SUM(CASE
         WHEN sl.entry_type IN ('manual', 'invoice') AND sl.purchase_invoice_id IS NULL
           THEN GREATEST(COALESCE(sl.invoice_total, 0) - COALESCE(sl.total_paid, 0), 0)
         ELSE 0 END), 0) AS manual_due
     FROM supplier_ledgers sl
     LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
     ${ALLOC_JOIN('purchase_invoice', 'sl.purchase_invoice_id')}
     WHERE sl.supplier_id = ?`,
    [id]);
  const [[unlinkedAgg]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN pi.invoice_type = 'credit'
                         THEN pi.total_amount - ${cashOnInvoice('pi.total_amount', 'pi.total_paid')}
                         ELSE 0 END), 0) AS unlinked_credit_net,
       COALESCE(SUM(CASE WHEN COALESCE(pi.invoice_type, 'debit') = 'debit'
                          AND COALESCE(pi.total_paid, 0) > 0
                          AND pi.total_amount > pi.total_paid
                         THEN pi.total_amount - pi.total_paid ELSE 0 END), 0) AS debit_shortfall
     FROM purchase_invoices pi ${ALLOC_JOIN('purchase_invoice', 'pi.id')}
     WHERE pi.supplier_id = ? AND (pi.status IS NULL OR pi.status != 'reversed')
       AND NOT EXISTS (
         SELECT 1 FROM supplier_ledgers sl2
         WHERE sl2.purchase_invoice_id = pi.id AND sl2.entry_type = 'invoice')`,
    [id]);
  const net = r2(Number(ledgerAgg.ledger_net)
    + Number(unlinkedAgg.unlinked_credit_net)
    + Number(unlinkedAgg.debit_shortfall));

  const [open] = await pool.query(
    `SELECT id, posted_date AS date, due_date, (total_amount - total_paid) AS due
     FROM purchase_invoices
     WHERE supplier_id = ? AND invoice_type = 'credit'
       AND (status IS NULL OR status != 'reversed')
       AND (total_amount - total_paid) > 0.005 ORDER BY posted_date ASC, id ASC`,
    [id]);
  const creditLimit = s.credit_limit === null || s.credit_limit === undefined
    ? null : Number(s.credit_limit);

  return {
    party_type: 'supplier',
    party_id: Number(s.id),
    channel: null,
    is_walk_in: false,
    name: s.name,
    phone: s.phone || null,
    mobile: s.mobile || null,
    email: s.email || null,
    address: s.address || null,
    tax_number: s.tax_number || null,
    tax_status: s.tax_status || null,
    atl_status: s.atl_status || null,
    strn: s.strn || null,
    // Suppliers carry no licence columns today; surface them if a
    // future schema adds them so the card needs no change.
    licence: (s.drug_licence_no || s.registration_no || s.licence_no)
      ? {
        number: s.drug_licence_no || s.registration_no || s.licence_no,
        expiry: d10(s.drug_licence_expiry) || d10(s.registration_expiry) || d10(s.licence_expiry),
        kind: 'drug_licence',
        status: null,
      }
      : null,
    credit_status: s.credit_status || 'active',
    credit_limit: creditLimit,
    credit_days: s.credit_days === null || s.credit_days === undefined ? 30 : Number(s.credit_days),
    available_credit: creditLimit !== null && creditLimit > 0
      ? Math.max(0, r2(creditLimit - net)) : null,
    is_limit_exceeded: creditLimit !== null && creditLimit > 0 && net > creditLimit,
    ...balanceFields(net, 'supplier'),
    ...openBillStats(open, today),
    opening_manual_due: r2(ledgerAgg.manual_due),
    unapplied_credit: await unappliedCredit('supplier', id),
    balance_source: 'ledger',
  };
}

router.get('/party-info/customer/:id',
  requirePerm('customer.view', 'sale-invoice.view', 'sale-invoice.create'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(422).json({ message: 'The customer id field is required.' });
      }
      const channel = String(req.query.channel || 'retail').toLowerCase() === 'wholesale'
        ? 'wholesale' : 'retail';
      const info = await customerPartyInfo(id, channel);
      if (!info) return res.status(404).json({ message: 'Customer not found' });
      res.json(info);
    } catch (e) { next(e); }
  });

router.get('/party-info/supplier/:id',
  requirePerm('supplier.view', 'purchase-invoice.view', 'purchase-invoice.create'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(422).json({ message: 'The supplier id field is required.' });
      }
      const info = await supplierPartyInfo(id);
      if (!info) return res.status(404).json({ message: 'Supplier not found' });
      res.json(info);
    } catch (e) { next(e); }
  });

module.exports = router;

// Party Credits — port of the .NET Windows app's party-credits /
// party-due-details actions (PaymentController + PaymentService).
//
// GET /api/payments/party-credits — per-party credit/due overview.
//   Mirrors GetPartyCreditsSummaryAsync: one row per party with a positive
//   net due (ledger-based, see below), plus the party's unapplied payment
//   credit. Filters: ?party_type=customer|supplier|all (alias ?type=),
//   ?status=all|overdue, ?search= (?q= alias), ?min_amount=, ?sort=highest|
//   lowest|overdue|name_asc. Response: { summary, rows } (no pagination,
//   exactly like .NET — the summary must cover every filtered row).
// GET /api/payments/party-due-details — open due items for one party.
//   Mirrors GetPartyDueDetailsAsync: open credit invoices + open manual /
//   opening ledger entries, each with due date, overdue flag and days
//   overdue. Params: ?party_type=customer|supplier & party_id=.
//
// How the numbers are computed (same as .NET):
// - total_due ("net due") comes from the ledgers, NOT from invoice totals:
//   customers: SUM(invoice_total) - SUM(MIN(total_received, invoice_total))
//   over entry_type IN ('invoice','manual') on non-reversed invoices, minus
//   SUM(credited_amount) over entry_type='payment' rows. Walk-in / cash
//   customers are excluded. (Node: services/stock.js customerNetBalance;
//   bulk form inlined below, ported from GetBulkCustomerNetBalancesAsync.)
// - suppliers: same idea but per-ledger-row, netting posted payment
//   allocations against each invoice's total_paid so a payment allocated
//   to an invoice is not double-counted, plus unlinked credit purchase
//   invoices. (Node: services/stock.js supplierNetBalance; bulk form
//   inlined below, ported from GetBulkSupplierNetBalancesAsync.)
// - Available credit is the payments-table side, same as the existing
//   /available-credits endpoint (services/stock.js getAvailableCreditsForParty):
//   available_credit = SUM(unapplied_amount) over posted payments;
//   credit_used = SUM(allocated_amount) over posted payments (amount already
//   applied to invoices); total_credit = available_credit + credit_used
//   (= SUM(amount) over posted payments, by the allocated+unapplied invariant).
//   "balance" on a row is the remaining available_credit.
// - overdue_amount / overdue_count / oldest_due_date come from the party's
//   open credit invoices (due_date, falling back to the invoice date;
//   overdue when due_date < today, UTC).
//
// Permissions: requirePerm('payment.view', 'customer-ledger.view',
// 'supplier-ledger.view') — any-of, matching .NET CanAsync(...) with the
// same three names. All three already exist in seed.js; no new permission
// is needed. No new tables/columns are needed: everything reads payments,
// payment_allocations, sale/purchase_invoices, customer/supplier_ledgers,
// customers and suppliers.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const {
  customerNetBalance,
  supplierNetBalance,
  getOpenInvoicesForCustomer,
  getOpenInvoicesForSupplier,
} = require('../services/stock');

const router = express.Router();
router.use(authMiddleware);

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const todayStr = () => new Date().toISOString().slice(0, 10);

// MySQL DATE/DATETIME columns arrive as Date objects or 'YYYY-MM-DD ...'
// strings depending on the driver; normalise to 'YYYY-MM-DD' (or '').
function d10(v) {
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    // Local parts, not toISOString (UTC): mysql2 returns DATE columns as
    // midnight-local Dates, and UTC conversion would shift the day back
    // in timezones ahead of UTC.
    const p = (n) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return String(v).slice(0, 10);
}

function daysBetween(a, b) {
  // Whole days from a ('YYYY-MM-DD') to b ('YYYY-MM-DD').
  const ms = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`);
  return Number.isNaN(ms) ? 0 : Math.max(0, Math.round(ms / 86400000));
}

const WALK_IN_NAMES = ['walk-in customer', 'walk in customer', 'walking customer', 'cash customer'];
const walkInSql = `LOWER(TRIM(name)) IN (${WALK_IN_NAMES.map(() => '?').join(', ')})`;

// Credit aggregates (posted payments) grouped by party. Returns a Map
// partyId -> { total_credit, credit_used, available_credit }.
async function creditAggByParty(partyType) {
  const [rows] = await pool.query(
    `SELECT party_id,
            COALESCE(SUM(amount), 0) AS total_credit,
            COALESCE(SUM(allocated_amount), 0) AS credit_used,
            COALESCE(SUM(unapplied_amount), 0) AS available_credit
     FROM payments
     WHERE party_type = ? AND status = 'posted'
     GROUP BY party_id`,
    [partyType]);
  const map = new Map();
  for (const r of rows) {
    map.set(Number(r.party_id), {
      total_credit: r2(r.total_credit),
      credit_used: r2(r.credit_used),
      available_credit: r2(r.available_credit),
    });
  }
  return map;
}

const noCredit = { total_credit: 0, credit_used: 0, available_credit: 0 };

// Open-credit-invoice stats per party: open count, overdue amount/count and
// oldest due date. `openRows` are invoice rows with partyId/date/due/total/dueAmt.
function openInvoiceStats(openRows, today) {
  const byParty = new Map();
  for (const inv of openRows) {
    const pid = Number(inv.partyId);
    const dueAmt = r2(Math.max(Number(inv.dueAmt || 0), 0));
    const dueDate = d10(inv.dueDate) || d10(inv.date);
    let s = byParty.get(pid);
    if (!s) {
      s = { open_invoices_count: 0, overdue_count: 0, overdue_amount: 0, oldest_due_date: null };
      byParty.set(pid, s);
    }
    s.open_invoices_count += 1;
    if (dueDate && (!s.oldest_due_date || dueDate < s.oldest_due_date)) s.oldest_due_date = dueDate;
    if (dueDate && dueDate < today && dueAmt > 0.01) {
      s.overdue_count += 1;
      s.overdue_amount = r2(s.overdue_amount + dueAmt);
    }
  }
  return byParty;
}

function makeRow(partyType, party, netDue, openStats, credit) {
  const overdueAmount = Math.min(r2(openStats?.overdue_amount || 0), r2(netDue));
  return {
    party_type: partyType,
    party_id: Number(party.id),
    party_name: party.name || `${partyType === 'customer' ? 'Customer' : 'Supplier'} #${party.id}`,
    party_phone: party.phone || '',
    party_email: party.email || '',
    credit_limit: party.credit_limit === null || party.credit_limit === undefined
      ? null : r2(party.credit_limit),
    credit_days: party.credit_days === null || party.credit_days === undefined
      ? 30 : Number(party.credit_days),
    open_invoices_count: openStats?.open_invoices_count || 0,
    overdue_count: openStats?.overdue_count || 0,
    overdue_amount: overdueAmount,
    oldest_due_date: openStats?.oldest_due_date || null,
    total_due: r2(netDue),
    // Payment-credit side (see header): available = still unapplied,
    // used = already allocated to invoices, balance = available.
    total_credit: credit.total_credit,
    credit_used: credit.credit_used,
    available_credit: credit.available_credit,
    credit_balance: credit.available_credit,
  };
}

// GET /api/payments/party-credits
router.get('/party-credits',
  requirePerm('payment.view', 'customer-ledger.view', 'supplier-ledger.view'),
  async (req, res, next) => {
    try {
      const partyTypeFilter = String(req.query.party_type || req.query.type || 'all').toLowerCase();
      const statusFilter = String(req.query.status || 'all').toLowerCase();
      const search = String(req.query.search || req.query.q || '').trim();
      const minAmountRaw = req.query.min_amount;
      const minAmount = minAmountRaw !== undefined && minAmountRaw !== '' && !Number.isNaN(Number(minAmountRaw))
        ? Number(minAmountRaw) : null;
      const sort = String(req.query.sort || 'highest').toLowerCase();
      const today = todayStr();
      const rows = [];

      if (partyTypeFilter === 'all' || partyTypeFilter === 'customer') {
        // Bulk customer net balances — port of GetBulkCustomerNetBalancesAsync.
        // R13-BUG-01: same double-count as totalReceivables — received on an
        // invoice row is the LIVE total_receive (capped), and a payment row
        // credits only its unapplied part. See accounting.js.
        const [invRows] = await pool.query(
          `SELECT cl.customer_id,
                  COALESCE(SUM(cl.invoice_total), 0) AS total_inv,
                  COALESCE(SUM(CASE WHEN si.id IS NOT NULL THEN LEAST(COALESCE(cl.invoice_total, 0), GREATEST(COALESCE(si.total_receive, 0), 0)) WHEN COALESCE(cl.total_received, 0) < COALESCE(cl.invoice_total, 0)
                    THEN COALESCE(cl.total_received, 0) ELSE COALESCE(cl.invoice_total, 0) END), 0) AS received_on_inv
           FROM customer_ledgers cl
           LEFT JOIN sale_invoices si ON si.id = cl.sale_invoice_id
           WHERE cl.customer_id IS NOT NULL
             AND cl.entry_type IN ('invoice', 'manual')
             AND (cl.sale_invoice_id IS NULL OR si.status IS NULL OR si.status != 'reversed')
             AND cl.customer_id NOT IN (SELECT id FROM customers WHERE ${walkInSql})
           GROUP BY cl.customer_id`,
          WALK_IN_NAMES);
        const [payRows] = await pool.query(
          `SELECT cl.customer_id, COALESCE(SUM(CASE WHEN cl.money_direction = 'paid' THEN -GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) ELSE GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) END), 0) AS total_credited
           FROM customer_ledgers cl
           LEFT JOIN payments pay ON pay.id = cl.payment_id
           WHERE cl.customer_id IS NOT NULL AND cl.entry_type = 'payment'
             AND (pay.status IS NULL OR pay.status != 'reversed')
             AND cl.customer_id NOT IN (SELECT id FROM customers WHERE ${walkInSql})
           GROUP BY cl.customer_id`,
          WALK_IN_NAMES);
        const credited = new Map(payRows.map((r) => [Number(r.customer_id), Number(r.total_credited || 0)]));
        const invByCust = new Map(invRows.map((r) => [Number(r.customer_id), r]));
        const netDueByCust = new Map();
        for (const cid of new Set([...invByCust.keys(), ...credited.keys()])) {
          const r = invByCust.get(cid);
          const net = r2(((r ? Number(r.total_inv || 0) - Number(r.received_on_inv || 0) : 0))
            - (credited.get(cid) || 0));
          if (net > 0.01) netDueByCust.set(cid, net);
        }
        // Parties holding unapplied credit but with no net due still belong
        // on a credits page (deviation from .NET, which lists due>0 only).
        const creditByCust = await creditAggByParty('customer');
        const custIds = [...new Set([...netDueByCust.keys(), ...[...creditByCust.keys()].filter((id) => creditByCust.get(id).available_credit > 0.01)])];
        if (custIds.length) {
          const [customers] = await pool.query(
            `SELECT id, name, phone, email, credit_limit, credit_days FROM customers
             WHERE id IN (${custIds.map(() => '?').join(',')})`,
            custIds);
          const custById = new Map(customers.map((c) => [Number(c.id), c]));
          const [openSales] = await pool.query(
            `SELECT id, customer_id, date, due_date, total, total_receive
             FROM sale_invoices
             WHERE customer_id IN (${custIds.map(() => '?').join(',')})
               AND invoice_type = 'credit'
               AND (status IS NULL OR status != 'reversed')
               AND (COALESCE(total, 0) - COALESCE(total_receive, 0)) > 0.01`,
            custIds);
          const openStats = openInvoiceStats(openSales.map((inv) => ({
            partyId: inv.customer_id,
            date: inv.date,
            dueDate: inv.due_date,
            dueAmt: Math.max(Number(inv.total || 0) - Number(inv.total_receive || 0), 0),
          })), today);
          for (const cid of custIds) {
            const netDue = netDueByCust.get(cid) || 0;
            if (netDue <= 0.01 && (creditByCust.get(cid)?.available_credit || 0) <= 0.01) continue;
            const party = custById.get(cid);
            if (!party) continue;
            rows.push(makeRow('customer', party, netDue, openStats.get(cid), creditByCust.get(cid) || noCredit));
          }
        }
      }

      if (partyTypeFilter === 'all' || partyTypeFilter === 'supplier') {
        // Bulk supplier net balances — port of GetBulkSupplierNetBalancesAsync.
        const [suppliers] = await pool.query('SELECT id, name, phone, email, credit_limit, credit_days FROM suppliers');
        if (suppliers.length) {
          const supIds = suppliers.map((s) => Number(s.id));
          const inList = `(${supIds.map(() => '?').join(',')})`;
          const [ledgerRows] = await pool.query(
            `SELECT sl.*, pi.id AS inv_id, pi.total_amount AS inv_total_amount,
                    pi.total_paid AS inv_total_paid, pi.status AS inv_status
             FROM supplier_ledgers sl
             LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
             WHERE sl.supplier_id IN ${inList}`,
            supIds);
          const linkedInvIds = [...new Set(ledgerRows.map((r) => Number(r.purchase_invoice_id)).filter(Boolean))];
          const [unlinked] = await pool.query(
            `SELECT id, supplier_id, total_amount, total_paid FROM purchase_invoices
             WHERE supplier_id IN ${inList} AND invoice_type = 'credit'
               AND (status IS NULL OR status != 'reversed')`,
            supIds);
          const allInvIds = [...new Set([...linkedInvIds, ...unlinked.map((u) => Number(u.id))])];
          const allocatedByInvoice = new Map();
          if (allInvIds.length) {
            const [allocs] = await pool.query(
              `SELECT pa.invoice_id, COALESCE(SUM(pa.amount), 0) AS s
               FROM payment_allocations pa
               JOIN payments p ON p.id = pa.payment_id
               WHERE pa.invoice_type = 'purchase_invoice'
                 AND pa.invoice_id IN (${allInvIds.map(() => '?').join(',')})
                 AND p.status = 'posted'
               GROUP BY pa.invoice_id`,
              allInvIds);
            for (const a of allocs) allocatedByInvoice.set(Number(a.invoice_id), Number(a.s || 0));
          }
          const netDueBySup = new Map();
          const linkedSet = new Set(linkedInvIds);
          for (const supId of supIds) {
            let totalInvoiced = 0, paidOnInvoice = 0, paymentsDebited = 0;
            for (const row of ledgerRows) {
              if (Number(row.supplier_id) !== supId) continue;
              const pInvId = Number(row.purchase_invoice_id || 0);
              if (row.entry_type === 'invoice' && pInvId > 0 && row.inv_id) {
                if (String(row.inv_status || '').toLowerCase() === 'reversed') continue;
                const invTotal = Number(row.inv_total_amount ?? row.invoice_total ?? 0);
                const rawPaid = Number(row.inv_total_paid ?? row.total_paid ?? 0);
                const allocated = allocatedByInvoice.get(pInvId) || 0;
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
            for (const u of unlinked) {
              if (Number(u.supplier_id) !== supId || linkedSet.has(Number(u.id))) continue;
              const uTotal = Number(u.total_amount || 0);
              const uAlloc = allocatedByInvoice.get(Number(u.id)) || 0;
              totalInvoiced += uTotal;
              paidOnInvoice += Math.max(0, Math.min(Number(u.total_paid || 0) - uAlloc, uTotal));
            }
            const net = r2((totalInvoiced - paidOnInvoice) - paymentsDebited);
            if (net > 0.01) netDueBySup.set(supId, net);
          }
          const creditBySup = await creditAggByParty('supplier');
          const supIdsWithData = [...new Set([...netDueBySup.keys(), ...[...creditBySup.keys()].filter((id) => creditBySup.get(id).available_credit > 0.01)])];
          if (supIdsWithData.length) {
            const [openPurchases] = await pool.query(
              `SELECT id, supplier_id, posted_date, due_date, total_amount, total_paid
               FROM purchase_invoices
               WHERE supplier_id IN (${supIdsWithData.map(() => '?').join(',')})
                 AND invoice_type = 'credit'
                 AND (status IS NULL OR status != 'reversed')
                 AND (COALESCE(total_amount, 0) - COALESCE(total_paid, 0)) > 0.01`,
              supIdsWithData);
            const openStats = openInvoiceStats(openPurchases.map((inv) => ({
              partyId: inv.supplier_id,
              date: inv.posted_date,
              dueDate: inv.due_date,
              dueAmt: Math.max(Number(inv.total_amount || 0) - Number(inv.total_paid || 0), 0),
            })), today);
            const supById = new Map(suppliers.map((s) => [Number(s.id), s]));
            for (const sid of supIdsWithData) {
              const netDue = netDueBySup.get(sid) || 0;
              if (netDue <= 0.01 && (creditBySup.get(sid)?.available_credit || 0) <= 0.01) continue;
              const party = supById.get(sid);
              if (!party) continue;
              rows.push(makeRow('supplier', party, netDue, openStats.get(sid), creditBySup.get(sid) || noCredit));
            }
          }
        }
      }

      // Filters + sort — same order/semantics as .NET.
      let filtered = rows.filter((row) => {
        if (search) {
          const hay = `${row.party_name} ${row.party_phone} ${row.party_email}`.toLowerCase();
          if (!hay.includes(search.toLowerCase())) return false;
        }
        if (statusFilter === 'overdue' && !(row.overdue_amount > 0.01)) return false;
        if (minAmount !== null && !(row.total_due >= minAmount)) return false;
        return true;
      });
      if (sort === 'lowest') filtered.sort((a, b) => a.total_due - b.total_due);
      else if (sort === 'name_asc') filtered.sort((a, b) => String(a.party_name).localeCompare(String(b.party_name)));
      else if (sort === 'overdue') filtered.sort((a, b) => (b.overdue_amount - a.overdue_amount) || (b.total_due - a.total_due));
      else filtered.sort((a, b) => b.total_due - a.total_due);

      const summary = {
        total_due: 0, supplier_total: 0, supplier_count: 0,
        customer_total: 0, customer_count: 0, overdue_total: 0,
        party_count: filtered.length,
        total_available_credit: 0, total_credit_used: 0, total_credit: 0,
      };
      for (const r of filtered) {
        summary.overdue_total = r2(summary.overdue_total + r.overdue_amount);
        summary.total_available_credit = r2(summary.total_available_credit + r.available_credit);
        summary.total_credit_used = r2(summary.total_credit_used + r.credit_used);
        summary.total_credit = r2(summary.total_credit + r.total_credit);
        if (r.party_type === 'supplier') {
          summary.supplier_total = r2(summary.supplier_total + r.total_due);
          summary.supplier_count += 1;
        } else {
          summary.customer_total = r2(summary.customer_total + r.total_due);
          summary.customer_count += 1;
        }
      }
      summary.total_due = r2(summary.supplier_total + summary.customer_total);

      res.json(serialize({ summary, rows: filtered }));
    } catch (e) { next(e); }
  });

// GET /api/payments/party-due-details
router.get('/party-due-details',
  requirePerm('payment.view', 'customer-ledger.view', 'supplier-ledger.view'),
  async (req, res, next) => {
    try {
      const partyType = String(req.query.party_type || '').toLowerCase();
      const partyId = Number(req.query.party_id);
      const errors = {};
      if (!['customer', 'supplier'].includes(partyType)) errors.party_type = ['The selected party type is invalid.'];
      if (!partyId || partyId <= 0) errors.party_id = ['The party id field is required.'];
      if (Object.keys(errors).length) return validationError(res, errors);

      const today = todayStr();
      const isCustomer = partyType === 'customer';
      const partyTable = isCustomer ? 'customers' : 'suppliers';
      const [partyRows] = await pool.query(`SELECT * FROM ${partyTable} WHERE id = ? LIMIT 1`, [partyId]);
      if (!partyRows.length) return res.status(404).json({ message: isCustomer ? 'Customer not found.' : 'Supplier not found.' });
      const party = partyRows[0];
      const creditDays = party.credit_days === null || party.credit_days === undefined ? 30 : Number(party.credit_days);

      const netDue = isCustomer
        ? await customerNetBalance(pool, partyId)
        : await supplierNetBalance(pool, partyId);

      const items = [];
      const pushItem = (id, type, reference, date, dueDate, total, paidOrReceived, due) => {
        const dueStr = d10(dueDate) || d10(date);
        const isOverdue = Boolean(dueStr) && dueStr < today;
        items.push({
          id,
          type,
          reference_number: reference || '—',
          date: d10(date),
          due_date: dueStr,
          is_overdue: isOverdue,
          days_overdue: isOverdue ? daysBetween(dueStr, today) : 0,
          total: r2(total),
          paid_or_received: r2(paidOrReceived),
          due: r2(due),
        });
      };

      if (isCustomer) {
        const open = await getOpenInvoicesForCustomer(pool, partyId);
        for (const inv of open) {
          pushItem(`inv-${inv.id}`, 'Sale Invoice', inv.posted_number, inv.date, inv.due_date,
            inv.total, inv.received, inv.due);
        }
        const [manualRows] = await pool.query(
          `SELECT * FROM customer_ledgers
           WHERE customer_id = ? AND sale_invoice_id IS NULL AND entry_type IN ('manual', 'invoice')
           ORDER BY entry_date ASC`,
          [partyId]);
        for (const m of manualRows) {
          const mTotal = r2(m.invoice_total);
          const mPaid = r2(m.total_received);
          const mDue = Math.max(0, r2(mTotal - mPaid));
          if (mDue <= 0.01) continue;
          const eDate = d10(m.entry_date);
          // entry_date + credit_days when the ledger row has no due_date.
          const computedDue = d10(m.due_date) || (eDate
            ? (() => { const d = new Date(`${eDate}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + creditDays); return d.toISOString().slice(0, 10); })()
            : '');
          pushItem(`manual-${m.id}`, 'Opening / Manual',
            m.description || `Entry #${m.id}`, eDate, computedDue, mTotal, mPaid, mDue);
        }
      } else {
        const open = await getOpenInvoicesForSupplier(pool, partyId);
        for (const inv of open) {
          pushItem(`inv-${inv.id}`, 'Purchase Invoice', inv.posted_number, inv.date, inv.due_date,
            inv.total, inv.paid, inv.due);
        }
        const [manualRows] = await pool.query(
          `SELECT * FROM supplier_ledgers
           WHERE supplier_id = ? AND purchase_invoice_id IS NULL AND entry_type IN ('manual', 'invoice')
           ORDER BY entry_date ASC`,
          [partyId]);
        for (const m of manualRows) {
          const mTotal = r2(m.invoice_total);
          const mPaid = r2(m.total_paid);
          const mDue = Math.max(0, r2(mTotal - mPaid));
          if (mDue <= 0.01) continue;
          const eDate = d10(m.entry_date);
          const computedDue = d10(m.due_date) || (eDate
            ? (() => { const d = new Date(`${eDate}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + creditDays); return d.toISOString().slice(0, 10); })()
            : '');
          pushItem(`manual-${m.id}`, 'Opening / Manual',
            m.description || `Entry #${m.id}`, eDate, computedDue, mTotal, mPaid, mDue);
        }
      }

      let totalOverdue = 0, overdueCount = 0;
      for (const it of items) {
        if (it.is_overdue) { totalOverdue = r2(totalOverdue + it.due); overdueCount += 1; }
      }
      totalOverdue = Math.min(totalOverdue, r2(netDue));

      const credit = (await creditAggByParty(partyType)).get(partyId) || noCredit;

      res.json(serialize({
        party_type: partyType,
        party_id: partyId,
        party_name: party.name,
        party_phone: party.phone || '',
        party_email: party.email || '',
        credit_limit: party.credit_limit === null || party.credit_limit === undefined ? null : r2(party.credit_limit),
        credit_days: creditDays,
        total_due: r2(netDue),
        total_overdue: totalOverdue,
        overdue_count: overdueCount,
        total_credit: credit.total_credit,
        credit_used: credit.credit_used,
        available_credit: credit.available_credit,
        credit_balance: credit.available_credit,
        items,
      }));
    } catch (e) { next(e); }
  });

module.exports = router;

// Outstanding aging + overdue work queue — extracted verbatim from
// routes/reports.js (Perf Batch 5 Lane 3) so the SAME code can run
// inline on the main connection or in the read-only report worker
// thread (services/reportWorker.js) with its own DB connection.
// The query function is injected: (sql, params) => Promise<[rows]>.
// Money maths, SQL and ordering are unchanged from the Batch 4
// FIFO-pool rewrite; equivalence is pinned by
// server/tests/perf-batch4-aging-ledger.test.mjs (endpoint vs old
// algorithm) and perf-batch5-backend.test.mjs (worker vs inline).
'use strict';

const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
function daysBetween(a, b) {
  return Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));

function createOutstandingAging(query) {

  function bucketForEntry(entryDate, dueDate, asOf, agingBy) {
    if (agingBy === 'due_date') {
      const target = dueDate || entryDate;
      if (target >= asOf) return 'current';
      const overdueDays = daysBetween(target, asOf);
      if (overdueDays <= 30) return 'days_1_30';
      if (overdueDays <= 60) return 'days_31_60';
      if (overdueDays <= 90) return 'days_61_90';
      return 'over_90';
    }
    const days = daysBetween(entryDate, asOf);
    if (days <= 30) return 'days_0_30';
    if (days <= 60) return 'days_31_60';
    if (days <= 90) return 'days_61_90';
    return 'over_90';
  }

  function buildPartyAging(entries, party, amountField, paidField, paymentField, asOf, agingBy, hasCreditStatus) {
    const obligations = [];
    let availableCredit = 0;
    // Perf Batch 4 (audit M5): FIFO pointer instead of re-scanning every
    // obligation on every entry (was O(n^2) — 658ms p50 in the audit,
    // blocking the whole server). Obligations are only ever paid down,
    // in creation order, and never re-open, so a monotonic head pointer
    // visits exactly the same obligations in the same order with the
    // same r2 rounding steps as the old full scan; settled obligations
    // the old scan touched with applied=0 are simply skipped. Output is
    // byte-identical (proven by perf-batch4-aging-ledger test vs a copy
    // of the old algorithm).
    let fifoHead = 0;
    const applyCredit = () => {
      while (availableCredit > 0 && fifoHead < obligations.length) {
        const ob = obligations[fifoHead];
        if (ob.outstanding <= 0) { fifoHead++; continue; }
        const applied = Math.min(ob.outstanding, availableCredit);
        ob.payments_applied = r2(ob.payments_applied + applied);
        ob.outstanding = r2(ob.outstanding - applied);
        availableCredit = r2(availableCredit - applied);
        if (ob.outstanding <= 0) fifoHead++;
      }
    };
    for (const e of entries) {
      if (e.entry_type === 'invoice' || e.entry_type === 'manual') {
        const invoiceAmount = Math.max(n(e[amountField]), 0);
        const paidOnInvoice = Math.min(invoiceAmount, Math.max(n(e[paidField]), 0));
        const dueDate = e.due_date ? dateOnly(e.due_date) : dateOnly(e.entry_date);
        obligations.push({
          ledger_id: e.id,
          reference: e.posted_number || e.invoice_number
            || (e.entry_type === 'manual' ? `Manual entry #${e.id}` : `Ledger entry #${e.id}`),
          entry_type: e.entry_type,
          date: dateOnly(e.entry_date),
          due_date: dueDate,
          invoice_amount: r2(invoiceAmount),
          paid_on_invoice: r2(paidOnInvoice),
          payments_applied: 0,
          outstanding: r2(Math.max(invoiceAmount - paidOnInvoice, 0)),
        });
        applyCredit();
      } else if (e.entry_type === 'payment') {
        const amt = n(e[paymentField]);
        if (amt < 0) {
          // Cash given TO the customer (paid direction): an amount owed
          // back, aged like any other obligation.
          const dueDate = e.due_date ? dateOnly(e.due_date) : dateOnly(e.entry_date);
          obligations.push({
            ledger_id: e.id,
            reference: e.posted_number || e.invoice_number || `Ledger entry #${e.id}`,
            entry_type: e.entry_type,
            date: dateOnly(e.entry_date),
            due_date: dueDate,
            invoice_amount: r2(-amt),
            paid_on_invoice: 0,
            payments_applied: 0,
            outstanding: r2(-amt),
          });
        } else {
          availableCredit = r2(availableCredit + amt);
        }
        applyCredit();
      }
    }
    const buckets = { current: 0, days_1_30: 0, days_31_60: 0, days_61_90: 0, over_90: 0, days_0_30: 0 };
    const open = [];
    for (const ob of obligations) {
      if (ob.outstanding <= 0) continue;
      ob.age_days = daysBetween(ob.date, asOf);
      ob.is_overdue = ob.due_date < asOf;
      ob.days_overdue = ob.is_overdue ? daysBetween(ob.due_date, asOf) : 0;
      ob.aging_bucket = bucketForEntry(ob.date, ob.due_date, asOf, agingBy);
      buckets[ob.aging_bucket] = r2(buckets[ob.aging_bucket] + ob.outstanding);
      open.push(ob);
    }
    let totalOverdue;
    if (agingBy === 'due_date') {
      buckets.days_0_30 = r2(buckets.current + buckets.days_1_30);
      totalOverdue = r2(buckets.days_1_30 + buckets.days_31_60 + buckets.days_61_90 + buckets.over_90);
    } else {
      buckets.days_1_30 = buckets.days_0_30;
      totalOverdue = r2(buckets.days_31_60 + buckets.days_61_90 + buckets.over_90);
    }
    const total = r2(open.reduce((a, o) => a + o.outstanding, 0));
    if (total <= 0) return null;
    const creditLimit = party.credit_limit !== null && party.credit_limit !== undefined ? n(party.credit_limit) : null;
    return {
      party_id: party.id,
      party_name: party.name,
      party_phone: party.phone ?? null,
      credit_limit: creditLimit,
      credit_days: party.credit_days ?? 30,
      credit_status: hasCreditStatus ? (party.credit_status ?? 'active') : 'active',
      is_limit_exceeded: creditLimit !== null && creditLimit > 0 && total > creditLimit,
      total_overdue: totalOverdue,
      open_entry_count: open.length,
      current: r2(buckets.current),
      days_1_30: r2(buckets.days_1_30),
      days_31_60: r2(buckets.days_31_60),
      days_61_90: r2(buckets.days_61_90),
      over_90: r2(buckets.over_90),
      days_0_30: r2(buckets.days_0_30),
      total,
      entries: open,
    };
  }

  // Perf Batch 4 (audit M5): fetch only what the FIFO walk needs.
  // The old code selected l.* for EVERY ledger row up to as_of (both
  // parties, all history) and re-scanned obligations per entry.
  // Now, per side:
  //  1. obligations only — invoice/manual rows plus negative payments
  //     (cash given to the party, aged as an obligation) — slim columns,
  //     index-ordered by (party, entry_date, id);
  //  2. one credit-pool SUM per party over positive payments;
  //  3. party master rows once (was a JOIN repeating name/phone/limit
  //     on every historical row).
  // Why the pool is exact: in the old chronological walk, after every
  // entry either the credit is exhausted or every obligation is settled,
  // and credit never expires — so the final allocation is exactly the
  // FIFO allocation of the total positive-payment pool over the
  // obligations in creation order, regardless of when each payment
  // arrived. All amounts are DECIMAL(15,2), so the r2 rounding steps
  // land on the same paisa values. Proven against a verbatim copy of
  // the old algorithm + old l.* query in
  // server/tests/perf-batch4-aging-ledger.test.mjs (partial payments,
  // overpayment/credit, returns via reversed/allocated payments,
  // opening/manual balances, paid-direction rows, both sides, both
  // aging_by modes). Orphan ledger rows (party deleted) were dropped
  // by the old JOIN and are dropped here by the party-map lookup.
  async function fetchAgingSide(cfg, asOf, agingBy) {
    const effPaid = `CASE WHEN l.entry_type = 'invoice' AND inv.id IS NOT NULL
                   THEN LEAST(l.invoice_total, GREATEST(COALESCE(inv.${cfg.invoicePaidCol}, 0), 0))
                   ELSE l.${cfg.ledgerPaidCol} END`;
    const effPay = `CASE WHEN l.entry_type = 'payment' AND pay.id IS NOT NULL AND pay.status = 'reversed'
                   THEN 0
                   ${cfg.moneyDirectionPaid ? `WHEN l.entry_type = 'payment' AND l.money_direction = 'paid'
                   THEN -l.${cfg.ledgerPaymentCol}` : ''}
                   WHEN l.entry_type = 'payment' AND pay.id IS NOT NULL
                   THEN GREATEST(0, l.${cfg.ledgerPaymentCol} - COALESCE(pay.allocated_amount, 0))
                   ELSE l.${cfg.ledgerPaymentCol} END`;
    const [[partyRows], [obligations], [pools]] = await Promise.all([
      query(
        `SELECT id, name, phone, credit_limit, credit_days${cfg.hasCreditStatus ? ', credit_status' : ''}
         FROM ${cfg.partyTable}`),
      query(
        `SELECT l.id, l.${cfg.partyKey} AS party_id, l.entry_type, l.entry_date, l.due_date,
                l.posted_number, l.invoice_number, l.invoice_total,
                ${effPaid} AS ${cfg.paidField},
                ${effPay} AS ${cfg.paymentField}
         FROM ${cfg.ledgerTable} l
         LEFT JOIN ${cfg.invoiceTable} inv ON inv.id = l.${cfg.invoiceFk}
         LEFT JOIN payments pay ON pay.id = l.payment_id
         WHERE l.entry_date <= ?
           AND (l.entry_type IN ('invoice', 'manual')
                OR (l.entry_type = 'payment' AND (${effPay}) < 0))
         ORDER BY l.${cfg.partyKey} ASC, l.entry_date ASC, l.id ASC`,
        [asOf]),
      query(
        `SELECT l.${cfg.partyKey} AS party_id,
                SUM(CASE WHEN (${effPay}) >= 0 THEN (${effPay}) ELSE 0 END) AS credit_pool,
                MIN(CAST(REPLACE(SUBSTR(l.entry_date, 1, 10), '-', '') AS SIGNED) * 100000000 + l.id) AS first_payment_key
         FROM ${cfg.ledgerTable} l
         LEFT JOIN payments pay ON pay.id = l.payment_id
         WHERE l.entry_date <= ? AND l.entry_type = 'payment'
         GROUP BY l.${cfg.partyKey}`,
        [asOf]),
    ]);
    const partyById = new Map(partyRows.map((p) => [Number(p.id), p]));
    const poolByParty = new Map(pools.map((r) => [Number(r.party_id), r2(r.credit_pool)]));
    const firstPaymentKey = new Map(pools.map((r) => [Number(r.party_id), Number(r.first_payment_key)]));
    const entriesByParty = new Map();
    for (const row of obligations) {
      const pid = Number(row.party_id);
      if (!partyById.has(pid)) continue; // orphan row: old JOIN dropped it
      if (!entriesByParty.has(pid)) entriesByParty.set(pid, []);
      entriesByParty.get(pid).push(row);
    }
    const parties = [];
    for (const [pid, entries] of entriesByParty) {
      const poolAmt = poolByParty.get(pid) || 0;
      if (poolAmt > 0) {
        entries.push({ entry_type: 'payment', [cfg.paymentField]: poolAmt });
      }
      const built = buildPartyAging(entries, partyById.get(pid),
        'invoice_total', cfg.paidField, cfg.paymentField, asOf, agingBy, cfg.hasCreditStatus);
      if (built) {
        // Restore the old group order (first entry in global
        // entry_date/id order) so equal-total parties keep their exact
        // old relative order after the stable total-desc sort. The
        // earliest entry is the earlier of the first obligation and
        // the first payment (entry_type is CHECK-limited to
        // invoice/manual/payment).
        const firstOb = entries[0];
        const obKey = Number(String(firstOb.entry_date).slice(0, 10).replace(/-/g, '')) * 1e12 + Number(firstOb.id);
        built._firstKey = Math.min(obKey, firstPaymentKey.get(pid) ?? Infinity);
        parties.push(built);
      }
    }
    parties.sort((a, b) => a._firstKey - b._firstKey);
    for (const p of parties) delete p._firstKey;
    return parties.sort((a, b) => b.total - a.total);
  }

  async function buildOutstandingAging({ asOf, agingBy }) {
    const [customers, suppliers] = await Promise.all([
      fetchAgingSide({
        ledgerTable: 'customer_ledgers', partyTable: 'customers', partyKey: 'customer_id',
        invoiceTable: 'sale_invoices', invoiceFk: 'sale_invoice_id',
        invoicePaidCol: 'total_receive', ledgerPaidCol: 'total_received',
        ledgerPaymentCol: 'credited_amount', paidField: 'effective_received',
        paymentField: 'effective_credited', hasCreditStatus: true,
        moneyDirectionPaid: true,
      }, asOf, agingBy),
      fetchAgingSide({
        ledgerTable: 'supplier_ledgers', partyTable: 'suppliers', partyKey: 'supplier_id',
        invoiceTable: 'purchase_invoices', invoiceFk: 'purchase_invoice_id',
        invoicePaidCol: 'total_paid', ledgerPaidCol: 'total_paid',
        ledgerPaymentCol: 'debited_amount', paidField: 'effective_paid',
        paymentField: 'effective_debited', hasCreditStatus: false,
        moneyDirectionPaid: false,
      }, asOf, agingBy),
    ]);
    const sumBuckets = (parties) => ({
      current: r2(parties.reduce((a, p) => a + p.current, 0)),
      days_1_30: r2(parties.reduce((a, p) => a + p.days_1_30, 0)),
      days_0_30: r2(parties.reduce((a, p) => a + p.days_0_30, 0)),
      days_31_60: r2(parties.reduce((a, p) => a + p.days_31_60, 0)),
      days_61_90: r2(parties.reduce((a, p) => a + p.days_61_90, 0)),
      over_90: r2(parties.reduce((a, p) => a + p.over_90, 0)),
      total_overdue: r2(parties.reduce((a, p) => a + p.total_overdue, 0)),
      total: r2(parties.reduce((a, p) => a + p.total, 0)),
      party_count: parties.length,
      open_entry_count: parties.reduce((a, p) => a + p.open_entry_count, 0),
    });
    return {
      as_of: asOf,
      aging_by: agingBy,
      customers,
      suppliers,
      summary: { customers: sumBuckets(customers), suppliers: sumBuckets(suppliers) },
    };
  }

  // ============================================================================
  // OVERDUE WORK QUEUE — GET /reports/overdue-work-queue
  // Derived from outstanding-aging (due_date). Params: party_type=customers|
  // suppliers, as_of, min_overdue, q (name/phone search).
  // ============================================================================
  async function buildOverdueWorkQueue({ partyType, asOf, minOverdue, search }, agingFn) {
    const aging = await (agingFn || buildOutstandingAging)({ asOf, agingBy: 'due_date' });
    const q = (search || '').toLowerCase();
    const parties = (aging[partyType] || [])
      .filter((p) => p.total_overdue > minOverdue)
      .filter((p) => {
        if (!q) return true;
        return (p.party_name || '').toLowerCase().includes(q)
          || (p.party_phone || '').toLowerCase().includes(q);
      })
      .map((p) => {
        const overdueEntries = (p.entries || [])
          .filter((e) => e.is_overdue && e.outstanding > 0)
          .sort((a, b) => b.days_overdue - a.days_overdue);
        return {
          ...p,
          overdue_entries: overdueEntries,
          max_days_overdue: overdueEntries.length ? Math.max(...overdueEntries.map((e) => e.days_overdue)) : 0,
        };
      })
      .sort((a, b) => b.total_overdue - a.total_overdue);
    return {
      as_of: asOf,
      party_type: partyType,
      total_parties: parties.length,
      total_overdue_sum: r2(parties.reduce((a, p) => a + p.total_overdue, 0)),
      parties,
    };
  }

  return { buildPartyAging, buildOutstandingAging, buildOverdueWorkQueue };
}

module.exports = { createOutstandingAging };

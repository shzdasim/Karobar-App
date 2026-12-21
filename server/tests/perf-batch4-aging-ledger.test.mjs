// Perf Batch 4 lane A (audit M5/M6): outstanding-aging rewrite,
// ledger recent-window, payroll summaries. Money exactness gates:
//  1. Aging endpoint output must deep-equal a verbatim copy of the
//     OLD algorithm (l.* full-history select + O(n^2) rescan walk)
//     on synthetic data: partial payments, overpayment/credit,
//     allocated + reversed payments (returns path), manual/opening
//     balances, paid-direction rows, linked invoices, paisa amounts,
//     settled/credit-only parties, both sides, both aging_by modes,
//     two as_of dates.
//  2. Ledger ?recent=N: shown rows' running_balance and summary
//     net_balance identical to the full-history view; opening carried
//     exactly. Full history (no param / all=1) unchanged shape.
//  3. Payroll ?summary=1: summaries + items_count, items on demand
//     via GET /:id; default list shape unchanged.
// Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3984;
const scratchDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `perf-batch4-aging-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token; let pool;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
const ids = {};

async function api(pathname) {
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { headers: { Authorization: `Bearer ${token}` } });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

// ---- verbatim OLD aging algorithm (pre-Batch-4 reports.js) ----
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
function daysBetween(a, b) {
  return Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
function bucketForEntryOld(entryDate, dueDate, asOf, agingBy) {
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
function buildPartyAgingOld(entries, partyKey, amountField, paidField, paymentField, asOf, agingBy, hasCreditStatus) {
  const obligations = [];
  let availableCredit = 0;
  const applyCredit = () => {
    for (const ob of obligations) {
      if (availableCredit <= 0) break;
      const applied = Math.min(ob.outstanding, availableCredit);
      ob.payments_applied = r2(ob.payments_applied + applied);
      ob.outstanding = r2(ob.outstanding - applied);
      availableCredit = r2(availableCredit - applied);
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
    ob.aging_bucket = bucketForEntryOld(ob.date, ob.due_date, asOf, agingBy);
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
  const first = entries[0];
  const creditLimit = first.credit_limit !== null && first.credit_limit !== undefined ? n(first.credit_limit) : null;
  return {
    party_id: first[partyKey],
    party_name: first.party_name,
    party_phone: first.party_phone ?? null,
    credit_limit: creditLimit,
    credit_days: first.credit_days ?? 30,
    credit_status: hasCreditStatus ? (first.credit_status ?? 'active') : 'active',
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
function groupByPartyOld(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row[key])) groups.set(row[key], []);
    groups.get(row[key]).push(row);
  }
  return [...groups.values()];
}
async function buildOutstandingAgingOld({ asOf, agingBy }) {
  const [custRows] = await pool.query(
    `SELECT l.*, p.name AS party_name, p.phone AS party_phone,
            p.credit_limit, p.credit_days, p.credit_status,
            CASE WHEN l.entry_type = 'invoice' AND si.id IS NOT NULL
                 THEN LEAST(l.invoice_total, GREATEST(COALESCE(si.total_receive, 0), 0))
                 ELSE l.total_received END AS effective_received,
            CASE WHEN l.entry_type = 'payment' AND pay.id IS NOT NULL AND pay.status = 'reversed'
                 THEN 0
                 WHEN l.entry_type = 'payment' AND l.money_direction = 'paid'
                 THEN -l.credited_amount
                 WHEN l.entry_type = 'payment' AND pay.id IS NOT NULL
                 THEN GREATEST(0, l.credited_amount - COALESCE(pay.allocated_amount, 0))
                 ELSE l.credited_amount END AS effective_credited
     FROM customer_ledgers l
     JOIN customers p ON p.id = l.customer_id
     LEFT JOIN sale_invoices si ON si.id = l.sale_invoice_id
     LEFT JOIN payments pay ON pay.id = l.payment_id
     WHERE l.entry_date <= ? ORDER BY l.entry_date ASC, l.id ASC`,
    [asOf]);
  const [supRows] = await pool.query(
    `SELECT l.*, p.name AS party_name, p.phone AS party_phone,
            p.credit_limit, p.credit_days,
            CASE WHEN l.entry_type = 'invoice' AND pi.id IS NOT NULL
                 THEN LEAST(l.invoice_total, GREATEST(COALESCE(pi.total_paid, 0), 0))
                 ELSE l.total_paid END AS effective_paid,
            CASE WHEN l.entry_type = 'payment' AND pay.id IS NOT NULL AND pay.status = 'reversed'
                 THEN 0
                 WHEN l.entry_type = 'payment' AND pay.id IS NOT NULL
                 THEN GREATEST(0, l.debited_amount - COALESCE(pay.allocated_amount, 0))
                 ELSE l.debited_amount END AS effective_debited
     FROM supplier_ledgers l
     JOIN suppliers p ON p.id = l.supplier_id
     LEFT JOIN purchase_invoices pi ON pi.id = l.purchase_invoice_id
     LEFT JOIN payments pay ON pay.id = l.payment_id
     WHERE l.entry_date <= ? ORDER BY l.entry_date ASC, l.id ASC`,
    [asOf]);
  const customers = groupByPartyOld(custRows, 'customer_id')
    .map((g) => buildPartyAgingOld(g, 'customer_id', 'invoice_total', 'effective_received', 'effective_credited', asOf, agingBy, true))
    .filter(Boolean)
    .sort((a, b) => b.total - a.total);
  const suppliers = groupByPartyOld(supRows, 'supplier_id')
    .map((g) => buildPartyAgingOld(g, 'supplier_id', 'invoice_total', 'effective_paid', 'effective_debited', asOf, agingBy, false))
    .filter(Boolean)
    .sort((a, b) => b.total - a.total);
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
    as_of: asOf, aging_by: agingBy, customers, suppliers,
    summary: { customers: sumBuckets(customers), suppliers: sumBuckets(suppliers) },
  };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  ({ pool } = require('../src/db.js'));
  const mod = await import('../src/index.js');
  server = mod.server || mod.default?.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
      if (r.ok) break;
    } catch { /* retry */ }
    await sleep(200);
  }
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  token = (await login.json()).token;
  assert.ok(token, 'admin login');

  // ---- synthetic aging parties ----
  let sql = `
INSERT INTO customers (name, phone, credit_limit, credit_days, credit_status) VALUES
 ('AGE CUST A', '03001', 5000, 30, 'active'),
 ('AGE CUST B SETTLED', '03002', NULL, 30, 'active'),
 ('AGE CUST C CREDIT', '03003', NULL, 15, 'on_hold'),
 ('AGE CUST D CLAMP', '03004', 100000, 45, 'active'),
 ('LEDGER CUST E', '03005', NULL, 30, 'active');
INSERT INTO suppliers (name, phone, credit_limit, credit_days) VALUES
 ('AGE SUPP A', '03011', 8000, 30),
 ('AGE SUPP B SETTLED', '03012', NULL, 30),
 ('AGE SUPP C CREDIT', '03013', NULL, 30),
 ('LEDGER SUPP E', '03015', NULL, 30);`;
  dbq(sql);
  ids.custA = Number(dbq("SELECT id FROM customers WHERE name='AGE CUST A';"));
  ids.custB = Number(dbq("SELECT id FROM customers WHERE name='AGE CUST B SETTLED';"));
  ids.custC = Number(dbq("SELECT id FROM customers WHERE name='AGE CUST C CREDIT';"));
  ids.custD = Number(dbq("SELECT id FROM customers WHERE name='AGE CUST D CLAMP';"));
  ids.custE = Number(dbq("SELECT id FROM customers WHERE name='LEDGER CUST E';"));
  ids.suppA = Number(dbq("SELECT id FROM suppliers WHERE name='AGE SUPP A';"));
  ids.suppB = Number(dbq("SELECT id FROM suppliers WHERE name='AGE SUPP B SETTLED';"));
  ids.suppC = Number(dbq("SELECT id FROM suppliers WHERE name='AGE SUPP C CREDIT';"));
  ids.suppE = Number(dbq("SELECT id FROM suppliers WHERE name='LEDGER SUPP E';"));

  // Linked invoices + payments (allocated / reversed).
  dbq(`INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total, total_receive, invoice_type, status)
       VALUES (${ids.custA}, 'SI-A1', '2025-06-01', 6000, 6000, 4500, 'credit', 'posted');`);
  const siA = Number(dbq("SELECT id FROM sale_invoices WHERE posted_number='SI-A1';"));
  dbq(`INSERT INTO purchase_invoices (supplier_id, posted_number, posted_date, invoice_number, invoice_amount, total_amount, total_paid, status)
       VALUES (${ids.suppA}, 'PI-A1', '2025-06-01', 'PI-A1', 9000, 9000, 9000, 'posted');`);
  const piA = Number(dbq("SELECT id FROM purchase_invoices WHERE posted_number='PI-A1';"));
  dbq(`INSERT INTO payments (payment_number, party_type, party_id, payment_date, amount, allocated_amount, status) VALUES
       ('PAY-C-ALLOC', 'customer', ${ids.custA}, '2025-07-01', 5000, 4000, 'posted'),
       ('PAY-C-REV', 'customer', ${ids.custA}, '2025-07-02', 7000, 0, 'reversed'),
       ('PAY-S-ALLOC', 'supplier', ${ids.suppA}, '2025-07-01', 6000, 5500, 'posted'),
       ('PAY-S-REV', 'supplier', ${ids.suppA}, '2025-07-02', 8000, 0, 'reversed');`);
  const payCAlloc = Number(dbq("SELECT id FROM payments WHERE payment_number='PAY-C-ALLOC';"));
  const payCRev = Number(dbq("SELECT id FROM payments WHERE payment_number='PAY-C-REV';"));
  const paySAlloc = Number(dbq("SELECT id FROM payments WHERE payment_number='PAY-S-ALLOC';"));
  const paySRev = Number(dbq("SELECT id FROM payments WHERE payment_number='PAY-S-REV';"));

  sql = `
-- Customer A: opening/manual, partial, overpay credit, current-due
-- invoice, paid-direction obligation, linked SI, allocated + reversed
-- payments, paisa rows.
INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, invoice_total, total_received, credited_amount, due_date, money_direction) VALUES
 (${ids.custA}, '2025-01-05', 'manual', 1, 5000, 1000, 0, '2025-02-04', 'received'),
 (${ids.custA}, '2025-02-01', 'invoice', 0, 10000, 2500, 0, '2025-03-03', 'received'),
 (${ids.custA}, '2025-02-10', 'payment', 1, 0, 0, 3000, NULL, 'received'),
 (${ids.custA}, '2025-03-01', 'payment', 1, 0, 0, 20000, NULL, 'received'),
 (${ids.custA}, '2025-04-01', 'invoice', 0, 8000, 0, 0, '2026-12-25', 'received'),
 (${ids.custA}, '2025-05-01', 'payment', 1, 0, 0, 1500, '2025-05-31', 'paid'),
 (${ids.custA}, '2026-11-01', 'manual', 1, 1234.56, 234.56, 0, '2026-12-01', 'received'),
 (${ids.custA}, '2026-11-15', 'payment', 1, 0, 0, 111.11, NULL, 'received'),
 (${ids.custA}, '2026-12-10', 'invoice', 0, 40000, 0, 0, '2026-11-20', 'received');
INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_date, entry_type, is_manual, posted_number, invoice_total, total_received, credited_amount, due_date, money_direction)
 VALUES (${ids.custA}, ${siA}, '2025-06-01', 'invoice', 0, 'SI-A1', 6000, 0, 0, '2025-07-01', 'received');
INSERT INTO customer_ledgers (customer_id, payment_id, entry_date, entry_type, is_manual, invoice_total, total_received, credited_amount, money_direction) VALUES
 (${ids.custA}, ${payCAlloc}, '2025-07-01', 'payment', 0, 0, 0, 5000, 'received'),
 (${ids.custA}, ${payCRev}, '2025-07-02', 'payment', 0, 0, 0, 7000, 'received');
-- Customer B settled, C credit-only, D manual clamp edge.
INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, invoice_total, total_received, credited_amount, money_direction) VALUES
 (${ids.custB}, '2025-01-01', 'invoice', 0, 1000, 0, 0, 'received'),
 (${ids.custB}, '2025-01-02', 'payment', 1, 0, 0, 1000, 'received'),
 (${ids.custC}, '2025-01-01', 'payment', 1, 0, 0, 5000, 'received'),
 (${ids.custD}, '2025-01-01', 'manual', 1, 1000, 1500, 0, 'received'),
 (${ids.custD}, '2025-02-01', 'invoice', 0, 2000, 0, 0, 'received');
-- Supplier A mirror + negative debited obligation.
INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, invoice_total, total_paid, debited_amount, credit_remaining, due_date) VALUES
 (${ids.suppA}, '2025-01-05', 'manual', 1, 7000, 2000, 0, 5000, '2025-02-04'),
 (${ids.suppA}, '2025-02-01', 'invoice', 0, 12000, 3000, 0, 9000, '2025-03-03'),
 (${ids.suppA}, '2025-02-10', 'payment', 1, 0, 0, 4000, 0, NULL),
 (${ids.suppA}, '2025-03-01', 'payment', 1, 0, 0, 25000, 0, NULL),
 (${ids.suppA}, '2025-04-01', 'invoice', 0, 9000, 0, 0, 9000, '2026-12-25'),
 (${ids.suppA}, '2025-05-01', 'payment', 1, 0, 0, -800, 0, '2025-05-31'),
 (${ids.suppA}, '2026-11-01', 'manual', 1, 2222.22, 222.22, 0, 2000, '2026-12-01'),
 (${ids.suppA}, '2026-11-15', 'payment', 1, 0, 0, 333.33, 0, NULL),
 (${ids.suppA}, '2026-12-10', 'invoice', 0, 30000, 0, 0, 30000, '2026-11-20');
INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_date, entry_type, is_manual, posted_number, invoice_total, total_paid, debited_amount, credit_remaining, due_date)
 VALUES (${ids.suppA}, ${piA}, '2025-06-01', 'invoice', 0, 'PI-A1', 9000, 0, 0, 9000, '2025-07-01');
INSERT INTO supplier_ledgers (supplier_id, payment_id, entry_date, entry_type, is_manual, invoice_total, total_paid, debited_amount, credit_remaining) VALUES
 (${ids.suppA}, ${paySAlloc}, '2025-07-01', 'payment', 0, 0, 0, 6000, 0),
 (${ids.suppA}, ${paySRev}, '2025-07-02', 'payment', 0, 0, 0, 8000, 0);
INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, invoice_total, total_paid, debited_amount, credit_remaining) VALUES
 (${ids.suppB}, '2025-01-01', 'invoice', 0, 1000, 0, 0, 1000),
 (${ids.suppB}, '2025-01-02', 'payment', 1, 0, 0, 1000, 0),
 (${ids.suppC}, '2025-01-01', 'payment', 1, 0, 0, 5000, 0);`;
  dbq(sql);

  // ---- ledger window parties: 60 mixed entries each ----
  const day = (base, i) => new Date(Date.parse(base) + i * 86400000).toISOString().slice(0, 10);
  let rows = [];
  for (let i = 0; i < 30; i++) {
    const d = day('2024-01-01', i * 20);
    rows.push(`INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total, total_receive, invoice_type, status)
      VALUES (${ids.custE}, 'LE-${i}', '${d}', ${1000 + i * 37.25}, ${1000 + i * 37.25}, ${400 + i * 11.5}, 'credit', 'posted');`);
    rows.push(`INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, credited_amount, money_direction, description)
      VALUES (${ids.custE}, '${day(d, 5)}', 'payment', 1, ${500 + i * 13.75}, '${i === 7 ? 'paid' : 'received'}', 'p${i}');`);
  }
  // manual clamp edge in the hidden prefix + one manual in window
  rows.push(`INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, invoice_total, total_received, credited_amount, money_direction)
    VALUES (${ids.custE}, '2024-02-01', 'manual', 1, 1000, 1600, 0, 'received');`);
  rows.push(`INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, invoice_total, total_received, credited_amount, money_direction)
    VALUES (${ids.custE}, '2025-12-01', 'manual', 1, 3000, 1000, 0, 'received');`);
  dbq(rows.join('\n'));
  // allocation against one E invoice (affects cash-received split)
  const leInv = Number(dbq("SELECT id FROM sale_invoices WHERE posted_number='LE-10';"));
  dbq(`INSERT INTO payments (payment_number, party_type, party_id, payment_date, amount, allocated_amount, status)
       VALUES ('PAY-E-ALLOC', 'customer', ${ids.custE}, '2024-08-01', 900, 900, 'posted');`);
  const payE = Number(dbq("SELECT id FROM payments WHERE payment_number='PAY-E-ALLOC';"));
  dbq(`INSERT INTO payment_allocations (payment_id, invoice_type, invoice_id, amount)
       VALUES (${payE}, 'sale_invoice', ${leInv}, 300);`);

  rows = [];
  for (let i = 0; i < 30; i++) {
    const d = day('2024-01-01', i * 20);
    rows.push(`INSERT INTO purchase_invoices (supplier_id, posted_number, posted_date, invoice_number, invoice_amount, total_amount, total_paid, status)
      VALUES (${ids.suppE}, 'LPE-${i}', '${d}', 'LPE-${i}', ${2000 + i * 41.5}, ${2000 + i * 41.5}, ${700 + i * 17.25}, 'posted');`);
    rows.push(`INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, debited_amount, description)
      VALUES (${ids.suppE}, '${day(d, 5)}', 'payment', 1, ${800 + i * 19.75}, 'p${i}');`);
  }
  dbq(rows.join('\n'));
  // link supplier ledger invoice rows to the PIs (read-through totals)
  dbq(`INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_date, entry_type, is_manual, posted_number, invoice_total, total_paid, credit_remaining)
       SELECT supplier_id, id, posted_date, 'invoice', 0, posted_number, total_amount, total_paid, total_amount - total_paid
       FROM purchase_invoices WHERE supplier_id = ${ids.suppE};`);
  // manual clamp edge in prefix
  dbq(`INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, invoice_total, total_paid, credit_remaining)
       VALUES (${ids.suppE}, '2024-02-01', 'manual', 1, 1000, 1700, 0);`);
  const lpInv = Number(dbq("SELECT id FROM purchase_invoices WHERE posted_number='LPE-10';"));
  dbq(`INSERT INTO payments (payment_number, party_type, party_id, payment_date, amount, allocated_amount, status)
       VALUES ('PAY-SE-ALLOC', 'supplier', ${ids.suppE}, '2024-08-01', 900, 900, 'posted');`);
  const paySE = Number(dbq("SELECT id FROM payments WHERE payment_number='PAY-SE-ALLOC';"));
  dbq(`INSERT INTO payment_allocations (payment_id, invoice_type, invoice_id, amount)
       VALUES (${paySE}, 'purchase_invoice', ${lpInv}, 250);`);

  // ---- payroll: 3 runs x 4 items ----
  dbq(`INSERT INTO employees (employee_code, name, basic_salary, status, advance_balance) VALUES
       ('EMP-P4-1','P4 EMP 1',50000,'active',0),('EMP-P4-2','P4 EMP 2',40000,'active',0),
       ('EMP-P4-3','P4 EMP 3',30000,'active',0),('EMP-P4-4','P4 EMP 4',20000,'active',0);`);
  const empIds = dbq("SELECT GROUP_CONCAT(id) FROM employees WHERE employee_code LIKE 'EMP-P4-%';").split(',').map(Number);
  dbq(`INSERT INTO payroll_runs (run_number, period_month, start_date, end_date, status, total_basic, total_net_payable, total_paid) VALUES
       ('PR-P4-1','2026-10','2026-10-01','2026-10-31','paid',140000,126000,126000),
       ('PR-P4-2','2026-11','2026-11-01','2026-11-30','paid',140000,126000,126000),
       ('PR-P4-3','2026-12','2026-12-01','2026-12-31','draft',140000,126000,0);`);
  const runIds = dbq("SELECT GROUP_CONCAT(id) FROM payroll_runs WHERE run_number LIKE 'PR-P4-%';").split(',').map(Number);
  ids.runIds = runIds;
  rows = [];
  for (const rid of runIds) for (const eid of empIds) {
    rows.push(`INSERT INTO payroll_items (payroll_run_id, employee_id, basic_salary, net_payable, payment_status)
      VALUES (${rid}, ${eid}, 35000, 31500, 'unpaid');`);
  }
  dbq(rows.join('\n'));
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('aging: endpoint deep-equals old O(n^2) algorithm (both modes, two as_of)', async () => {
  for (const asOf of ['2026-12-21', '2025-03-15']) {
    for (const agingBy of ['due_date', 'invoice_date']) {
      const expected = JSON.parse(JSON.stringify(
        await buildOutstandingAgingOld({ asOf, agingBy })));
      const { status, json } = await api(
        `/api/reports/outstanding-aging?as_of=${asOf}&aging_by=${agingBy}&per_page=200`);
      assert.equal(status, 200, JSON.stringify(json).slice(0, 200));
      assert.equal(json.as_of, expected.as_of);
      assert.equal(json.aging_by, expected.aging_by);
      assert.deepEqual(json.customers.data, expected.customers,
        `customers differ as_of=${asOf} aging_by=${agingBy}`);
      assert.deepEqual(json.suppliers.data, expected.suppliers,
        `suppliers differ as_of=${asOf} aging_by=${agingBy}`);
      assert.deepEqual(json.summary, expected.summary,
        `summary differs as_of=${asOf} aging_by=${agingBy}`);
    }
  }
  // Settled + credit-only parties dropped; clamp party present.
  const { json } = await api('/api/reports/outstanding-aging?as_of=2026-12-21&per_page=200');
  const custIds = json.customers.data.map((p) => p.party_id);
  assert.ok(!custIds.includes(ids.custB), 'settled customer dropped');
  assert.ok(!custIds.includes(ids.custC), 'credit-only customer dropped');
  assert.ok(custIds.includes(ids.custD), 'clamp customer present');
});

test('customer ledger recent window: running + net identical to full view', async () => {
  const full = await api(`/api/customer-ledger?customer_id=${ids.custE}`);
  assert.equal(full.status, 200);
  assert.ok(!('window' in full.json), 'full view shape unchanged (no window key)');
  const win = await api(`/api/customer-ledger?customer_id=${ids.custE}&recent=10`);
  assert.equal(win.status, 200);
  assert.equal(win.json.window.has_older, true);
  assert.equal(win.json.window.total_entries, full.json.data.length);
  assert.equal(win.json.window.shown_entries, win.json.data.length);
  assert.ok(win.json.data.length >= 10 && win.json.data.length <= 12,
    `shown ~10, got ${win.json.data.length}`);
  // Net identical; opening = full running just before first shown row.
  assert.equal(win.json.summary.net_balance, full.json.summary.net_balance,
    'net balance exact');
  const key = (r) => `${r.entry_type}:${r.id}`;
  const fullByKey = new Map(full.json.data.map((r) => [key(r), r]));
  for (const row of win.json.data) {
    assert.equal(row.running_balance, fullByKey.get(key(row)).running_balance,
      `running balance exact for ${key(row)}`);
  }
  const firstShownIdx = full.json.data.findIndex((r) => key(r) === key(win.json.data[0]));
  const expectedOpening = firstShownIdx === 0
    ? full.json.summary.opening_balance
    : full.json.data[firstShownIdx - 1].running_balance;
  assert.equal(win.json.summary.opening_balance, expectedOpening,
    'opening carried exactly');
  // all=1 explicit full history equals default full.
  const all = await api(`/api/customer-ledger?customer_id=${ids.custE}&recent=10&all=1`);
  assert.deepEqual(all.json, full.json, 'all=1 returns full history');
  // recent larger than history: everything, has_older false.
  const big = await api(`/api/customer-ledger?customer_id=${ids.custE}&recent=5000`);
  assert.equal(big.json.window.has_older, false);
  assert.deepEqual(big.json.data, full.json.data);
  assert.deepEqual(big.json.summary, full.json.summary);
});

test('supplier ledger recent window: opening + net identical to full view', async () => {
  const full = await api(`/api/supplier-ledger?supplier_id=${ids.suppE}`);
  assert.equal(full.status, 200);
  assert.ok(!('window' in full.json), 'full view shape unchanged');
  const win = await api(`/api/supplier-ledger?supplier_id=${ids.suppE}&recent=10`);
  assert.equal(win.status, 200);
  assert.equal(win.json.window.has_older, true);
  assert.equal(win.json.window.total_entries, full.json.data.length);
  assert.equal(win.json.summary.net_balance, full.json.summary.net_balance,
    'net balance exact');
  // Frontend running balance: opening + credit_remaining / -debited.
  const runningOf = (rows, opening) => {
    let bal = opening;
    return rows.map((r) => {
      if (r.entry_type === 'invoice' || r.entry_type === 'manual') bal += Number(r.credit_remaining || 0);
      else if (r.entry_type === 'payment') bal -= Number(r.debited_amount || 0);
      return r2(bal);
    });
  };
  const fullRunning = runningOf(full.json.data, full.json.summary.opening_balance);
  const winRunning = runningOf(win.json.data, win.json.summary.opening_balance);
  const firstShownIdx = full.json.data.length - win.json.data.length;
  assert.deepEqual(winRunning, fullRunning.slice(firstShownIdx),
    'shown running balances identical to full view');
  const expectedOpening = firstShownIdx === 0
    ? full.json.summary.opening_balance : fullRunning[firstShownIdx - 1];
  assert.equal(win.json.summary.opening_balance, expectedOpening,
    'opening carried exactly');
  const all = await api(`/api/supplier-ledger?supplier_id=${ids.suppE}&recent=10&all=1`);
  assert.deepEqual(all.json, full.json, 'all=1 returns full history');
});

test('payroll summary list + items on demand; default shape unchanged', async () => {
  const summary = await api('/api/hr/payroll-runs?summary=1');
  assert.equal(summary.status, 200);
  const sRun = summary.json.find((r) => r.run_number === 'PR-P4-3');
  assert.ok(sRun, 'summary run present');
  assert.deepEqual(sRun.items, [], 'summary items empty');
  assert.equal(sRun.items_count, 4, 'items_count');
  assert.equal(Number(sRun.total_net_payable), 126000, 'summary totals intact');

  const detail = await api(`/api/hr/payroll-runs/${sRun.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.items.length, 4, 'detail items on demand');
  assert.ok(detail.json.items[0].employee?.name, 'employee attached');

  const missing = await api('/api/hr/payroll-runs/999999');
  assert.equal(missing.status, 404);

  const full = await api('/api/hr/payroll-runs');
  assert.equal(full.status, 200);
  const fRun = full.json.find((r) => r.run_number === 'PR-P4-3');
  assert.equal(fRun.items.length, 4, 'default list still carries items (compat)');
  assert.ok(!('items_count' in fRun), 'default shape unchanged');
});

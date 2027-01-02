// Party info card endpoint (Malik): GET /api/party-info/:type/:id
// must return identity (phone/address/NTN/licence), limit/terms,
// old/remaining bills and a SIGNED ledger-exact balance
// (+ due, - advance) — verified against the customer/supplier
// ledger page header nets, plus the debit-bill shortfall and
// unlinked credit bills those headers cannot see. Scratch DB only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3577;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `party-info-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token;
let custId; let advanceCustId; let walkInId; let supId; let advanceSupId;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(pathname, { method = 'GET', body = null, auth = true } = {}) {
  const headers = auth ? { Authorization: `Bearer ${token}` } : {};
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: resp.status, json, text };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await login.json();
  assert.equal(login.status, 200, JSON.stringify(loginJson));
  token = loginJson.token;

  dbq(`
    INSERT INTO customers (name, phone, address, tax_number, credit_limit, credit_days,
      wholesale_credit_limit, wholesale_credit_days, drug_licence_no, drug_licence_expiry)
    VALUES ('PI Ahmed Traders', '03001234567', 'Main Bazaar, Sillanwali', '1234567-8',
      500000, 30, 900000, 45, 'DL-99', '2027-06-30');
    INSERT INTO customers (name, phone) VALUES ('PI Advance Customer', '03001111111');
    INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer', '03000000000');
    INSERT INTO suppliers (name, phone, address, tax_number, credit_limit, credit_days)
    VALUES ('PI Premier Distributors', '03009876543', 'Industrial Estate', '7654321-0', 1000000, 45);
    INSERT INTO suppliers (name, phone) VALUES ('PI Advance Supplier', '03002222222');
  `);
  custId = Number(dbq("SELECT id FROM customers WHERE name='PI Ahmed Traders';"));
  advanceCustId = Number(dbq("SELECT id FROM customers WHERE name='PI Advance Customer';"));
  walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  supId = Number(dbq("SELECT id FROM suppliers WHERE name='PI Premier Distributors';"));
  advanceSupId = Number(dbq("SELECT id FROM suppliers WHERE name='PI Advance Supplier';"));

  // Customer: credit bill 1,000, received 400 (100 cash on bill +
  // 300 allocated from a 500 payment, 200 still unapplied);
  // opening/manual 5,000 received 1,000; debit bill 200 received 50.
  dbq(`
    INSERT INTO sale_invoices (customer_id, posted_number, date, due_date, gross_amount, total, total_receive, invoice_type, sale_type)
    VALUES (${custId}, 'PI-S1', '2026-11-01', '2026-12-01', 1000, 1000, 400, 'credit', 'wholesale');
    INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total, total_receive, invoice_type, sale_type)
    VALUES (${custId}, 'PI-S2', '2026-12-15', 200, 200, 50, 'debit', 'retail');
    INSERT INTO payments (payment_number, party_type, party_id, payment_date, amount, allocated_amount, unapplied_amount, status)
    VALUES ('PI-PAY1', 'customer', ${custId}, '2026-11-20', 500, 300, 200, 'posted');
  `);
  const saleId = Number(dbq("SELECT id FROM sale_invoices WHERE posted_number='PI-S1';"));
  const payId = Number(dbq("SELECT id FROM payments WHERE payment_number='PI-PAY1';"));
  dbq(`
    INSERT INTO payment_allocations (payment_id, invoice_type, invoice_id, amount)
    VALUES (${payId}, 'sale_invoice', ${saleId}, 300);
    INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_date, entry_type, is_manual, invoice_total, total_received, credited_amount, payment_id, money_direction)
    VALUES (${custId}, NULL, '2026-11-20', 'payment', 0, 0, 0, 500, ${payId}, 'received');
    INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, invoice_total, total_received, description)
    VALUES (${custId}, '2026-10-01', 'manual', 1, 5000, 1000, 'Opening Balance');
    INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, credited_amount, money_direction)
    VALUES (${advanceCustId}, '2026-12-01', 'payment', 1, 700, 'received');
    INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, invoice_total, total_received)
    VALUES (${walkInId}, '2026-12-01', 'manual', 1, 999, 0);
  `);

  // Supplier: credit bill 2,000 paid 1,200 (700 cash + 500 allocated);
  // opening/manual 3,000 paid 500; unlinked credit bill 800 paid 300;
  // debit bill 600 paid 250 (shortfall); legacy debit 400 paid 0.
  dbq(`
    INSERT INTO purchase_invoices (supplier_id, posted_number, posted_date, due_date, invoice_number, invoice_amount, total_amount, total_paid, invoice_type)
    VALUES (${supId}, 'PI-B1', '2026-11-01', '2026-12-16', 'BILL-1', 2000, 2000, 1200, 'credit');
    INSERT INTO purchase_invoices (supplier_id, posted_number, posted_date, due_date, invoice_number, invoice_amount, total_amount, total_paid, invoice_type)
    VALUES (${supId}, 'PI-B2', '2026-12-01', '2027-01-15', 'BILL-2', 800, 800, 300, 'credit');
    INSERT INTO purchase_invoices (supplier_id, posted_number, posted_date, invoice_number, invoice_amount, total_amount, total_paid, invoice_type)
    VALUES (${supId}, 'PI-B3', '2026-12-10', 'BILL-3', 600, 600, 250, 'debit');
    INSERT INTO purchase_invoices (supplier_id, posted_number, posted_date, invoice_number, invoice_amount, total_amount, total_paid, invoice_type)
    VALUES (${supId}, 'PI-B4', '2026-12-11', 'BILL-4', 400, 400, 0, 'debit');
    INSERT INTO payments (payment_number, party_type, party_id, payment_date, amount, allocated_amount, unapplied_amount, status)
    VALUES ('PI-PAY2', 'supplier', ${supId}, '2026-11-20', 500, 500, 0, 'posted');
  `);
  const purchId = Number(dbq("SELECT id FROM purchase_invoices WHERE posted_number='PI-B1';"));
  const supPayId = Number(dbq("SELECT id FROM payments WHERE payment_number='PI-PAY2';"));
  dbq(`
    INSERT INTO payment_allocations (payment_id, invoice_type, invoice_id, amount)
    VALUES (${supPayId}, 'purchase_invoice', ${purchId}, 500);
    INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_date, entry_type, is_manual, invoice_total, total_paid)
    VALUES (${supId}, ${purchId}, '2026-11-01', 'invoice', 0, 2000, 700);
    INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, debited_amount, payment_id)
    VALUES (${supId}, '2026-11-20', 'payment', 0, 500, ${supPayId});
    INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, invoice_total, total_paid, description)
    VALUES (${supId}, '2026-10-01', 'manual', 1, 3000, 500, 'Opening Balance');
    INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, debited_amount)
    VALUES (${advanceSupId}, '2026-12-01', 'payment', 1, 900);
  `);
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

test('customer: identity, terms by channel, signed ledger-exact balance', async () => {
  const r = await api(`/api/party-info/customer/${custId}?channel=wholesale`);
  assert.equal(r.status, 200, r.text.slice(0, 400));
  const i = r.json;
  assert.equal(i.name, 'PI Ahmed Traders');
  assert.equal(i.phone, '03001234567');
  assert.equal(i.address, 'Main Bazaar, Sillanwali');
  assert.equal(i.tax_number, '1234567-8');
  assert.equal(i.licence.number, 'DL-99');
  assert.equal(i.licence.expiry, '2027-06-30');
  assert.equal(i.licence.status, 'valid');
  // Wholesale channel terms win over the general ones.
  assert.equal(i.credit_limit, 900000);
  assert.equal(i.credit_days, 45);
  // Ledger view net 4,400 (900 bill step - 500 payment + 4,000
  // opening) + 150 debit-bill shortfall = 4,550 due.
  assert.equal(i.net_balance, 4550);
  assert.equal(i.due_amount, 4550);
  assert.equal(i.advance_amount, 0);
  assert.equal(i.debit_leftover, 4550);
  assert.equal(i.credit_leftover, 0);
  assert.equal(i.open_bills_count, 1);
  assert.equal(i.open_bills_amount, 600);
  assert.equal(i.overdue_count, 1);
  assert.equal(i.overdue_amount, 600);
  assert.equal(i.oldest_due_date, '2026-12-01');
  assert.equal(i.opening_manual_due, 4000);
  assert.equal(i.unapplied_credit, 200);
  assert.equal(i.available_credit, 900000 - 4550);
  assert.equal(i.is_limit_exceeded, false);

  // Retail channel reads the general limit/terms.
  const retail = await api(`/api/party-info/customer/${custId}?channel=retail`);
  assert.equal(retail.json.credit_limit, 500000);
  assert.equal(retail.json.credit_days, 30);
  assert.equal(retail.json.net_balance, 4550);

  // Ties to the customer ledger page header (+ debit shortfall).
  const led = await api(`/api/customer-ledger?customer_id=${custId}&all=1`);
  assert.equal(led.status, 200, led.text.slice(0, 300));
  assert.equal(led.json.summary.net_balance, 4400);
  assert.equal(i.net_balance, led.json.summary.net_balance + 150);
});

test('customer advance is a credit leftover; Walk-In has no account', async () => {
  const adv = await api(`/api/party-info/customer/${advanceCustId}`);
  assert.equal(adv.status, 200, adv.text.slice(0, 300));
  assert.equal(adv.json.net_balance, -700);
  assert.equal(adv.json.advance_amount, 700);
  assert.equal(adv.json.credit_leftover, 700);
  assert.equal(adv.json.debit_leftover, 0);

  const walk = await api(`/api/party-info/customer/${walkInId}`);
  assert.equal(walk.json.is_walk_in, true);
  assert.equal(walk.json.net_balance, 0);
});

test('supplier: identity, signed ledger-exact payable, open bills', async () => {
  const r = await api(`/api/party-info/supplier/${supId}`);
  assert.equal(r.status, 200, r.text.slice(0, 400));
  const i = r.json;
  assert.equal(i.name, 'PI Premier Distributors');
  assert.equal(i.phone, '03009876543');
  assert.equal(i.address, 'Industrial Estate');
  assert.equal(i.tax_number, '7654321-0');
  assert.equal(i.licence, null);
  assert.equal(i.credit_limit, 1000000);
  assert.equal(i.credit_days, 45);
  // Ledger view net 3,300 (1,300 bill step - 500 payment + 2,500
  // opening) + 500 unlinked credit bill + 350 debit shortfall.
  assert.equal(i.net_balance, 4150);
  assert.equal(i.due_amount, 4150);
  assert.equal(i.credit_leftover, 4150);
  assert.equal(i.debit_leftover, 0);
  assert.equal(i.open_bills_count, 2);
  assert.equal(i.open_bills_amount, 1300);
  assert.equal(i.overdue_count, 1);
  assert.equal(i.overdue_amount, 800);
  assert.equal(i.opening_manual_due, 2500);

  const led = await api(`/api/supplier-ledger?supplier_id=${supId}&all=1`);
  assert.equal(led.status, 200, led.text.slice(0, 300));
  assert.equal(led.json.summary.net_balance, 3300);
  assert.equal(i.net_balance, led.json.summary.net_balance + 500 + 350);
});

test('supplier advance paid is a debit leftover', async () => {
  const adv = await api(`/api/party-info/supplier/${advanceSupId}`);
  assert.equal(adv.status, 200, adv.text.slice(0, 300));
  assert.equal(adv.json.net_balance, -900);
  assert.equal(adv.json.advance_amount, 900);
  assert.equal(adv.json.debit_leftover, 900);
  assert.equal(adv.json.credit_leftover, 0);
});

test('guards: auth required, unknown party 404, bad id 422', async () => {
  const noAuth = await api(`/api/party-info/customer/${custId}`, { auth: false });
  assert.equal(noAuth.status, 401);
  assert.equal((await api('/api/party-info/customer/999999')).status, 404);
  assert.equal((await api('/api/party-info/supplier/999999')).status, 404);
  assert.equal((await api('/api/party-info/customer/abc')).status, 422);
});

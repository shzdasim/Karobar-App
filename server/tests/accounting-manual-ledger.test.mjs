// Manual customer/supplier ledger treasury effect (2026-12-17).
//
// New manual/payment rows move real money by default: customer
// total_received + credited_amount deposits into Cash in Hand (or the
// explicitly named matching account for a settled non-cash method);
// supplier total_paid + debited_amount withdraws (cash may go negative,
// non-cash keeps the guard). cash_effect=false is historical and moves
// nothing. treasury_posted_amount is what actually posted, so bulk edit
// moves only the delta (reverse + repost on method/account change) and
// delete reverses exactly the posted amount. Pre-existing rows
// (cash_effect=0, posted=0) edit/delete with no phantom movement unless
// cash_effect is explicitly turned on.
//
// The columns are dropped after migrate+seed so the first ledger call
// also proves the runtime ensure re-adds them with safe defaults, and the
// "pre-existing" rows below are inserted exactly as an old database
// would hold them. Every balance assertion is exact.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3523;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `manual-ledger-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let bearer;
let customerId;
let supplierId;
let cashId;
let bankId;
let walletId;
let preCustomerRowId;
let preSupplierRowId;

async function api(pathname, { method = 'GET', body = null } = {}) {
  const headers = { Authorization: `Bearer ${bearer}` };
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
const balance = (id) => Number(dbq(`SELECT current_balance FROM accounts WHERE id=${id};`));
function assertBalances(cash, bank, wallet, label) {
  assert.equal(balance(cashId), cash, `${label}: Cash in Hand`);
  assert.equal(balance(bankId), bank, `${label}: bank`);
  assert.equal(balance(walletId), wallet, `${label}: wallet`);
}
const ledgerRow = (table, id) => dbq(
  `SELECT payment_method || '|' || COALESCE(account_id,'null') || '|' || printf('%.2f', treasury_posted_amount) || '|' || cash_effect FROM ${table} WHERE id=${id};`);

async function bulkCustomer(row) {
  const r = await api('/api/customer-ledger/bulk', { method: 'PUT', body: { rows: [row] } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r;
}
async function bulkSupplier(row) {
  const r = await api('/api/supplier-ledger/bulk', { method: 'PUT', body: { rows: [row] } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r;
}
const custBulkRow = (id, over = {}) => ({
  id, entry_date: '2026-12-17', description: 'bulk', posted_number: null,
  invoice_total: 0, total_received: 0, credited_amount: 0, payment_ref: null, ...over,
});
const suppBulkRow = (id, over = {}) => ({
  id, entry_date: '2026-12-17', description: 'bulk', posted_number: null, invoice_number: null,
  invoice_total: 0, total_paid: 0, debited_amount: 0, payment_ref: null, ...over,
});

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  // Simulate a pre-feature database: no treasury columns, and manual rows
  // whose money was never posted by the ledger.
  for (const table of ['customer_ledgers', 'supplier_ledgers']) {
    for (const col of ['payment_method', 'account_id', 'treasury_posted_amount', 'cash_effect', ...(table === 'customer_ledgers' ? ['money_direction'] : [])]) {
      dbq(`ALTER TABLE ${table} DROP COLUMN ${col};`);
    }
  }
  dbq(`INSERT INTO customers (name, phone) VALUES ('TEST MANUAL CUSTOMER','03005550001');
       INSERT INTO suppliers (name, phone) VALUES ('TEST MANUAL SUPPLIER','03005550002');
       INSERT INTO accounts (name, type, code, current_balance, opening_balance, is_default, is_active)
         SELECT 'Cash in Hand (Drawer)','cash','cash_drawer',1000,1000,1,1
         WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE type='cash' AND is_default=1);
       INSERT INTO accounts (name, type, code, current_balance, opening_balance, is_default, is_active)
         VALUES ('TEST MANUAL BANK','bank','test_manual_bank',1000,1000,0,1);
       INSERT INTO accounts (name, type, code, current_balance, opening_balance, is_default, is_active)
         VALUES ('TEST MANUAL WALLET','mobile_wallet','test_manual_wallet',500,500,0,1);`);
  dbq("UPDATE accounts SET current_balance = 1000, opening_balance = 1000 WHERE type='cash' AND is_default=1;");
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST MANUAL CUSTOMER';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST MANUAL SUPPLIER';"));
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  bankId = Number(dbq("SELECT id FROM accounts WHERE code='test_manual_bank';"));
  walletId = Number(dbq("SELECT id FROM accounts WHERE code='test_manual_wallet';"));
  dbq(`INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, invoice_total, total_received, balance_remaining, credited_amount, description)
       VALUES (${customerId}, '2026-12-01', 'manual', 1, 1000, 700, 300, 0, 'pre-existing customer row');
       INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, invoice_total, total_paid, debited_amount, credit_remaining, description)
       VALUES (${supplierId}, '2026-12-01', 'manual', 1, 1000, 400, 0, 600, 'pre-existing supplier row');`);
  preCustomerRowId = Number(dbq("SELECT id FROM customer_ledgers WHERE description='pre-existing customer row';"));
  preSupplierRowId = Number(dbq("SELECT id FROM supplier_ledgers WHERE description='pre-existing supplier row';"));

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const json = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(json));
  bearer = json.token;
  assertBalances(1000, 1000, 500, 'setup');
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('customer: create defaults to cash deposit; noncash needs explicit matching account; historical moves nothing', async () => {
  // Runtime ensure re-added the columns; the pre-existing row is historical.
  const view = await api(`/api/customer-ledger?customer_id=${customerId}`);
  assert.equal(view.status, 200, JSON.stringify(view.json));
  const pre = view.json.data.find((r) => Number(r.id) === preCustomerRowId);
  assert.ok(pre, 'pre-existing row in view');
  assert.equal(pre.cash_effect, false);
  assert.equal(Number(pre.treasury_posted_amount), 0);
  assertBalances(1000, 1000, 500, 'after ensure + view');

  // Editing the pre-existing row (no cash fields, then explicit
  // historical) must not invent a movement.
  await bulkCustomer(custBulkRow(preCustomerRowId, { invoice_total: 1000, total_received: 750 }));
  assertBalances(1000, 1000, 500, 'pre-existing amount edit, no cash fields');
  await bulkCustomer(custBulkRow(preCustomerRowId, {
    invoice_total: 1000, total_received: 750, payment_method: 'cash', account_id: null, cash_effect: false,
  }));
  assertBalances(1000, 1000, 500, 'pre-existing explicit historical');
  assert.equal(ledgerRow('customer_ledgers', preCustomerRowId).split('|')[2], '0.00');

  // New manual row: total_received deposits into Cash in Hand by default.
  const manual = await api('/api/customer-ledger', {
    method: 'POST',
    body: { customer_id: customerId, entry_date: '2026-12-17', entry_type: 'manual', invoice_total: 1000, total_received: 300, description: 'manual cash' },
  });
  assert.equal(manual.status, 201, JSON.stringify(manual.json));
  assertBalances(1300, 1000, 500, 'manual cash create');
  assert.equal(ledgerRow('customer_ledgers', manual.json.row.id), `cash|${cashId}|300.00|1`);

  // New payment row: credited_amount deposits too.
  const payment = await api('/api/customer-ledger', {
    method: 'POST',
    body: { customer_id: customerId, entry_date: '2026-12-17', entry_type: 'payment', credited_amount: 200, description: 'payment cash' },
  });
  assert.equal(payment.status, 201, JSON.stringify(payment.json));
  assertBalances(1500, 1000, 500, 'payment cash create');

  // Settled non-cash: total_received + credited_amount into the named bank.
  const bankRow = await api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: customerId, entry_date: '2026-12-17', entry_type: 'manual',
      invoice_total: 500, total_received: 100, credited_amount: 50,
      payment_method: 'bank_transfer', account_id: bankId, description: 'manual bank',
    },
  });
  assert.equal(bankRow.status, 201, JSON.stringify(bankRow.json));
  assertBalances(1500, 1150, 500, 'manual bank create (100 + 50)');
  assert.equal(ledgerRow('customer_ledgers', bankRow.json.row.id), `bank_transfer|${bankId}|150.00|1`);

  // Validation: noncash without account, mismatched account, cheque,
  // negative amounts — all 422, nothing saved, balances exact.
  const rowsBefore = Number(dbq('SELECT COUNT(*) FROM customer_ledgers;'));
  const bad = [
    { entry_type: 'manual', total_received: 10, payment_method: 'bank_transfer' },
    { entry_type: 'manual', total_received: 10, payment_method: 'bank_transfer', account_id: walletId },
    { entry_type: 'manual', total_received: 10, payment_method: 'cash', account_id: bankId },
    { entry_type: 'manual', total_received: 10, payment_method: 'cheque', account_id: bankId },
    { entry_type: 'manual', invoice_total: -1, total_received: 10 },
    { entry_type: 'manual', total_received: -10 },
    { entry_type: 'payment', credited_amount: -10 },
  ];
  for (const extra of bad) {
    const r = await api('/api/customer-ledger', {
      method: 'POST',
      body: { customer_id: customerId, entry_date: '2026-12-17', ...extra },
    });
    assert.equal(r.status, 422, `${JSON.stringify(extra)}: ${JSON.stringify(r.json)}`);
  }
  assert.equal(Number(dbq('SELECT COUNT(*) FROM customer_ledgers;')), rowsBefore, 'bad creates saved nothing');
  assertBalances(1500, 1150, 500, 'after rejected creates');

  // Historical rows record only.
  const hist = await api('/api/customer-ledger', {
    method: 'POST',
    body: { customer_id: customerId, entry_date: '2026-12-17', entry_type: 'manual', invoice_total: 400, total_received: 400, cash_effect: false, description: 'historical' },
  });
  assert.equal(hist.status, 201, JSON.stringify(hist.json));
  assertBalances(1500, 1150, 500, 'historical create');
  assert.equal(ledgerRow('customer_ledgers', hist.json.row.id).split('|')[2], '0.00');
  assert.equal(ledgerRow('customer_ledgers', hist.json.row.id).split('|')[3], '0');

  // Stash ids for the edit/delete test via descriptions.
  assert.ok(manual.json.row.id && payment.json.row.id && bankRow.json.row.id && hist.json.row.id);
});

test('customer: bulk edit delta, reverse-repost on method/account, toggle on/off, delete reversal', async () => {
  const idOf = (desc) => Number(dbq(`SELECT id FROM customer_ledgers WHERE description='${desc}';`));
  const manualId = idOf('manual cash');
  const paymentId = idOf('payment cash');
  const bankRowId = idOf('manual bank');
  const histId = idOf('historical');
  assertBalances(1500, 1150, 500, 'edit test start');

  // Same account: only the delta moves (300 -> 450 -> 400).
  await bulkCustomer(custBulkRow(manualId, {
    invoice_total: 1000, total_received: 450, payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(1650, 1150, 500, 'edit up delta +150');
  await bulkCustomer(custBulkRow(manualId, {
    invoice_total: 1000, total_received: 400, payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(1600, 1150, 500, 'edit down delta -50');

  // Method/account change: reverse bank 150, repost wallet 150; then an
  // amount edit on the wallet moves only the delta (150 -> 180).
  await bulkCustomer(custBulkRow(bankRowId, {
    invoice_total: 500, total_received: 100, credited_amount: 50,
    payment_method: 'mobile_wallet', account_id: walletId, cash_effect: true,
  }));
  assertBalances(1600, 1000, 650, 'bank -> wallet reverse-repost');
  await bulkCustomer(custBulkRow(bankRowId, {
    invoice_total: 500, total_received: 130, credited_amount: 50,
    payment_method: 'mobile_wallet', account_id: walletId, cash_effect: true,
  }));
  assertBalances(1600, 1000, 680, 'wallet delta +30');

  // Toggle off reverses in full; explicit toggle back on reposts in full.
  await bulkCustomer(custBulkRow(bankRowId, {
    invoice_total: 500, total_received: 130, credited_amount: 50,
    payment_method: 'mobile_wallet', account_id: walletId, cash_effect: false,
  }));
  assertBalances(1600, 1000, 500, 'toggle off reversal');
  await bulkCustomer(custBulkRow(bankRowId, {
    invoice_total: 500, total_received: 130, credited_amount: 50,
    payment_method: 'mobile_wallet', account_id: walletId, cash_effect: true,
  }));
  assertBalances(1600, 1000, 680, 'explicit toggle on repost');

  // Negative bulk amount is rejected and moves nothing.
  const neg = await api('/api/customer-ledger/bulk', {
    method: 'PUT',
    body: { rows: [custBulkRow(bankRowId, { invoice_total: 500, total_received: -1, credited_amount: 50, payment_method: 'mobile_wallet', account_id: walletId, cash_effect: true })] },
  });
  assert.equal(neg.status, 422, JSON.stringify(neg.json));
  assertBalances(1600, 1000, 680, 'negative bulk rejected');

  // Explicitly turning the pre-existing row on posts its full amount;
  // turning it off reverses it. (750 on top of 1600, then back.)
  await bulkCustomer(custBulkRow(preCustomerRowId, {
    invoice_total: 1000, total_received: 750, payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(2350, 1000, 680, 'pre-existing explicit on posts 750');
  await bulkCustomer(custBulkRow(preCustomerRowId, {
    invoice_total: 1000, total_received: 750, payment_method: 'cash', account_id: null, cash_effect: false,
  }));
  assertBalances(1600, 1000, 680, 'pre-existing off reverses 750');

  // Deletes reverse exactly what posted; historical/pre-existing delete free.
  for (const [id, cash, bank, wallet, label] of [
    [histId, 1600, 1000, 680, 'delete historical'],
    [paymentId, 1400, 1000, 680, 'delete payment 200'],
    [manualId, 1000, 1000, 680, 'delete manual 400'],
    [preCustomerRowId, 1000, 1000, 680, 'delete pre-existing'],
    [bankRowId, 1000, 1000, 500, 'delete wallet 180'],
  ]) {
    const r = await api(`/api/customer-ledger/${id}`, { method: 'DELETE' });
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
    assertBalances(cash, bank, wallet, label);
  }
});

test('supplier: create defaults to cash withdraw (allowNegative); noncash explicit + guarded; historical moves nothing', async () => {
  const view = await api(`/api/supplier-ledger?supplier_id=${supplierId}`);
  assert.equal(view.status, 200, JSON.stringify(view.json));
  const pre = view.json.data.find((r) => Number(r.id) === preSupplierRowId);
  assert.ok(pre, 'pre-existing supplier row in view');
  assert.equal(pre.cash_effect, false);
  assert.equal(Number(pre.treasury_posted_amount), 0);
  assertBalances(1000, 1000, 500, 'supplier start');

  // Pre-existing edit with no cash fields: no phantom withdrawal.
  await bulkSupplier(suppBulkRow(preSupplierRowId, { invoice_total: 1000, total_paid: 450 }));
  assertBalances(1000, 1000, 500, 'pre-existing supplier edit');

  // Manual total_paid withdraws from Cash in Hand by default.
  const manual = await api('/api/supplier-ledger', {
    method: 'POST',
    body: { supplier_id: supplierId, entry_date: '2026-12-17', entry_type: 'manual', invoice_total: 2000, total_paid: 600, description: 'supplier manual cash' },
  });
  assert.equal(manual.status, 201, JSON.stringify(manual.json));
  assertBalances(400, 1000, 500, 'supplier manual cash create');
  assert.equal(ledgerRow('supplier_ledgers', manual.json.data.id), `cash|${cashId}|600.00|1`);

  // Payment debited_amount withdraws too, and cash may go negative.
  const payment = await api('/api/supplier-ledger', {
    method: 'POST',
    body: { supplier_id: supplierId, entry_date: '2026-12-17', entry_type: 'payment', debited_amount: 900, description: 'supplier payment cash' },
  });
  assert.equal(payment.status, 201, JSON.stringify(payment.json));
  assertBalances(-500, 1000, 500, 'supplier payment cash create (negative drawer)');

  // Settled non-cash: total_paid + debited_amount out of the named bank.
  const bankRow = await api('/api/supplier-ledger', {
    method: 'POST',
    body: {
      supplier_id: supplierId, entry_date: '2026-12-17', entry_type: 'manual',
      invoice_total: 500, total_paid: 100, debited_amount: 50,
      payment_method: 'bank_transfer', account_id: bankId, description: 'supplier manual bank',
    },
  });
  assert.equal(bankRow.status, 201, JSON.stringify(bankRow.json));
  assertBalances(-500, 850, 500, 'supplier manual bank create (100 + 50)');

  // Validation + non-cash overdraw guard: 422, nothing saved.
  const rowsBefore = Number(dbq('SELECT COUNT(*) FROM supplier_ledgers;'));
  const bad = [
    { entry_type: 'manual', total_paid: 10, payment_method: 'bank_transfer' },
    { entry_type: 'manual', total_paid: 10, payment_method: 'bank_transfer', account_id: walletId },
    { entry_type: 'manual', total_paid: 10, payment_method: 'cheque', account_id: bankId },
    { entry_type: 'manual', invoice_total: -1, total_paid: 10 },
    { entry_type: 'manual', total_paid: -10 },
    { entry_type: 'payment', debited_amount: -10 },
    { entry_type: 'payment', debited_amount: 9999, payment_method: 'bank_transfer', account_id: bankId },
  ];
  for (const extra of bad) {
    const r = await api('/api/supplier-ledger', {
      method: 'POST',
      body: { supplier_id: supplierId, entry_date: '2026-12-17', ...extra },
    });
    assert.equal(r.status, 422, `${JSON.stringify(extra)}: ${JSON.stringify(r.json)}`);
  }
  assert.equal(Number(dbq('SELECT COUNT(*) FROM supplier_ledgers;')), rowsBefore, 'bad supplier creates saved nothing');
  assertBalances(-500, 850, 500, 'after rejected supplier creates');

  const hist = await api('/api/supplier-ledger', {
    method: 'POST',
    body: { supplier_id: supplierId, entry_date: '2026-12-17', entry_type: 'manual', invoice_total: 300, total_paid: 300, cash_effect: false, description: 'supplier historical' },
  });
  assert.equal(hist.status, 201, JSON.stringify(hist.json));
  assertBalances(-500, 850, 500, 'supplier historical create');
});

test('supplier: bulk edit delta, reverse-repost, explicit on, delete reversal', async () => {
  const idOf = (desc) => Number(dbq(`SELECT id FROM supplier_ledgers WHERE description='${desc}';`));
  const manualId = idOf('supplier manual cash');
  const paymentId = idOf('supplier payment cash');
  const bankRowId = idOf('supplier manual bank');
  const histId = idOf('supplier historical');
  assertBalances(-500, 850, 500, 'supplier edit start');

  // Same account delta: 600 -> 500 deposits 100 back; 500 -> 800 withdraws 300.
  await bulkSupplier(suppBulkRow(manualId, {
    invoice_total: 2000, total_paid: 500, payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(-400, 850, 500, 'supplier edit down delta');
  await bulkSupplier(suppBulkRow(manualId, {
    invoice_total: 2000, total_paid: 800, payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(-700, 850, 500, 'supplier edit up delta');

  // Bank -> cash reverse-repost of 150, then toggle off reverses it.
  await bulkSupplier(suppBulkRow(bankRowId, {
    invoice_total: 500, total_paid: 100, debited_amount: 50,
    payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(-850, 1000, 500, 'supplier bank -> cash reverse-repost');
  await bulkSupplier(suppBulkRow(bankRowId, {
    invoice_total: 500, total_paid: 100, debited_amount: 50,
    payment_method: 'cash', account_id: null, cash_effect: false,
  }));
  assertBalances(-700, 1000, 500, 'supplier toggle off reversal');

  // Negative bulk amount rejected, nothing moves.
  const neg = await api('/api/supplier-ledger/bulk', {
    method: 'PUT',
    body: { rows: [suppBulkRow(manualId, { invoice_total: 2000, total_paid: -1, payment_method: 'cash', account_id: null, cash_effect: true })] },
  });
  assert.equal(neg.status, 422, JSON.stringify(neg.json));
  assertBalances(-700, 1000, 500, 'supplier negative bulk rejected');

  // Explicitly turning the pre-existing row on withdraws its full 450;
  // deleting it then deposits the 450 back.
  await bulkSupplier(suppBulkRow(preSupplierRowId, {
    invoice_total: 1000, total_paid: 450, payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(-1150, 1000, 500, 'pre-existing supplier explicit on');
  const delPre = await api(`/api/supplier-ledger/${preSupplierRowId}`, { method: 'DELETE' });
  assert.equal(delPre.status, 200, JSON.stringify(delPre.json));
  assertBalances(-700, 1000, 500, 'delete pre-existing supplier reverses 450');

  for (const [id, cash, bank, wallet, label] of [
    [histId, -700, 1000, 500, 'delete supplier historical'],
    [paymentId, 200, 1000, 500, 'delete supplier payment 900'],
    [manualId, 1000, 1000, 500, 'delete supplier manual 800'],
    [bankRowId, 1000, 1000, 500, 'delete supplier toggled-off row'],
  ]) {
    const r = await api(`/api/supplier-ledger/${id}`, { method: 'DELETE' });
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
    assertBalances(cash, bank, wallet, label);
  }

  // Treasury audit trail exists for both ledgers.
  assert.ok(Number(dbq("SELECT COUNT(*) FROM account_transactions WHERE reference_type='customer_ledger';")) > 0);
  assert.ok(Number(dbq("SELECT COUNT(*) FROM account_transactions WHERE reference_type='supplier_ledger';")) > 0);
});

test('exact UI payloads: Add manual row defaults post to Cash in Hand + open drawer; re-save does not double-post', async () => {
  // Balances are back to the setup truth after the delete tests above.
  assertBalances(1000, 1000, 500, 'exact-UI start');
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com' LIMIT 1;"));
  dbq(`INSERT INTO cash_drawer_sessions (user_id, opened_at, status, opening_balance, closing_balance_expected)
       VALUES (${adminId}, '2026-12-17 09:00:00', 'open', 1000, 1000);`);
  const sessionId = Number(dbq("SELECT id FROM cash_drawer_sessions WHERE status='open' ORDER BY id DESC LIMIT 1;"));

  // Byte-for-byte what CustomerLedgerPage.doBulkSave sends for a fresh
  // "Add manual row" (addManualNow defaults: cash / account null /
  // cash_effect true / Historical unchecked) with Bill 1000, Received 300
  // typed in. customer_id is the page's string state, refs are "".
  const created = await api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: String(customerId), entry_type: 'manual', is_manual: true,
      entry_date: '2026-12-17', description: '', posted_number: '',
      invoice_total: 1000, total_received: 300, credited_amount: 0,
      payment_ref: '', sale_invoice_id: null,
      payment_method: 'cash', account_id: null, cash_effect: true,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assertBalances(1300, 1000, 500, 'exact UI customer manual row deposits Received');
  assert.equal(ledgerRow('customer_ledgers', created.json.row.id), `cash|${cashId}|300.00|1`);
  // The open shop drawer mirrors it as cash_in and its expected follows.
  assert.equal(
    dbq(`SELECT type || '|' || printf('%.2f', amount) || '|' || reference_type FROM cash_drawer_transactions
         WHERE session_id=${sessionId} AND reference_type='customer_ledger' AND reference_id=${created.json.row.id};`),
    'cash_in|300.00|customer_ledger');
  assert.equal(Number(dbq(`SELECT closing_balance_expected FROM cash_drawer_sessions WHERE id=${sessionId};`)), 1300);

  // The next plain "Save changes" re-sends this row in the bulk payload
  // exactly as the page builds it — delta is zero, nothing double-posts.
  const resave = await api('/api/customer-ledger/bulk', {
    method: 'PUT',
    body: { rows: [{
      id: created.json.row.id, entry_date: '2026-12-17', description: '',
      posted_number: '', invoice_total: 1000, total_received: 300,
      credited_amount: 0, payment_ref: '',
      payment_method: 'cash', account_id: null, cash_effect: true,
    }] },
  });
  assert.equal(resave.status, 200, JSON.stringify(resave.json));
  assertBalances(1300, 1000, 500, 'exact UI bulk re-save moves nothing twice');

  // Same payload with Historical ticked records only.
  const hist = await api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: String(customerId), entry_type: 'manual', is_manual: true,
      entry_date: '2026-12-17', description: '', posted_number: '',
      invoice_total: 1000, total_received: 300, credited_amount: 0,
      payment_ref: '', sale_invoice_id: null,
      payment_method: 'cash', account_id: null, cash_effect: false,
    },
  });
  assert.equal(hist.status, 201, JSON.stringify(hist.json));
  assertBalances(1300, 1000, 500, 'exact UI historical row moves nothing');

  // Supplier page equivalent: Bill 800, Paid 250 withdraws from the drawer.
  const supp = await api('/api/supplier-ledger', {
    method: 'POST',
    body: {
      supplier_id: String(supplierId), entry_type: 'manual', is_manual: true,
      entry_date: '2026-12-17', description: '', posted_number: '',
      invoice_total: 800, total_paid: 250, debited_amount: 0,
      payment_ref: '', purchase_invoice_id: null,
      payment_method: 'cash', account_id: null, cash_effect: true,
    },
  });
  assert.equal(supp.status, 201, JSON.stringify(supp.json));
  assertBalances(1050, 1000, 500, 'exact UI supplier manual row withdraws Paid');
  assert.equal(
    dbq(`SELECT type || '|' || printf('%.2f', amount) || '|' || reference_type FROM cash_drawer_transactions
         WHERE session_id=${sessionId} AND reference_type='supplier_ledger' AND reference_id=${supp.json.data.id};`),
    'cash_out|250.00|supplier_ledger');

  for (const [pathName, cash] of [
    [`/api/customer-ledger/${hist.json.row.id}`, 1050],
    [`/api/supplier-ledger/${supp.json.data.id}`, 1300],
    [`/api/customer-ledger/${created.json.row.id}`, 1000],
  ]) {
    const r = await api(pathName, { method: 'DELETE' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assertBalances(cash, 1000, 500, `exact-UI cleanup ${pathName}`);
  }
});

test('customer paid direction: money given to customer leaves Cash in Hand + drawer (10000 -> 6000), edit/flip/delete reverse exactly', async () => {
  assertBalances(1000, 1000, 500, 'paid-direction start');
  const sessionId = Number(dbq("SELECT id FROM cash_drawer_sessions WHERE status='open' ORDER BY id DESC LIMIT 1;"));
  const drawerExpected = () => Number(dbq(`SELECT closing_balance_expected FROM cash_drawer_sessions WHERE id=${sessionId};`));
  assert.equal(drawerExpected(), 1000, 'drawer expected at start');

  // Seed the drawer to Malik's exact figure: Rs.10,000 in Cash in Hand.
  const seed = await api('/api/customer-ledger', {
    method: 'POST',
    body: { customer_id: customerId, entry_date: '2026-12-18', entry_type: 'manual', invoice_total: 9000, total_received: 9000, description: 'paid-direction seed' },
  });
  assert.equal(seed.status, 201, JSON.stringify(seed.json));
  assertBalances(10000, 1000, 500, 'seeded to 10000');
  assert.equal(drawerExpected(), 10000, 'drawer seeded to 10000');

  // Malik's case: Rs.4,000 GIVEN to the customer. Drawer must fall to 6,000
  // and the customer balance must rise by 4,000 (advance / amount owed).
  const paid = await api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: customerId, entry_date: '2026-12-18', entry_type: 'payment',
      credited_amount: 4000, money_direction: 'paid', payment_method: 'cash',
      account_id: null, cash_effect: true, description: 'cash given to customer',
    },
  });
  assert.equal(paid.status, 201, JSON.stringify(paid.json));
  assertBalances(6000, 1000, 500, 'paid 4000 to customer: 10000 -> 6000');
  assert.equal(drawerExpected(), 6000, 'drawer expected 6000 after payout');
  assert.equal(
    dbq(`SELECT type || '|' || printf('%.2f', amount) || '|' || reference_type FROM cash_drawer_transactions
         WHERE session_id=${sessionId} AND reference_type='customer_ledger' AND reference_id=${paid.json.row.id}
         ORDER BY id DESC LIMIT 1;`),
    'cash_out|4000.00|customer_ledger');
  assert.equal(
    dbq(`SELECT money_direction || '|' || printf('%.2f', treasury_posted_amount) FROM customer_ledgers WHERE id=${paid.json.row.id};`),
    'paid|4000.00');
  const view1 = await api(`/api/customer-ledger?customer_id=${customerId}`);
  const paidRow = view1.json.data.find((r) => Number(r.id) === Number(paid.json.row.id));
  assert.equal(paidRow.money_direction, 'paid');
  assert.equal(Number(view1.json.summary.net_balance), 4000, 'customer owes the 4000 given');
  assert.equal(Number(view1.json.summary.payments_credited), -4000, 'paid payment is a negative credit');

  // Paid manual row: Bill 2000 given, 500 already returned on the row,
  // so Rs.1,500 more leaves the drawer and 1,500 stays owed.
  const paidManual = await api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: customerId, entry_date: '2026-12-18', entry_type: 'manual',
      invoice_total: 2000, total_received: 500, money_direction: 'paid',
      payment_method: 'cash', account_id: null, cash_effect: true,
      description: 'manual cash given',
    },
  });
  assert.equal(paidManual.status, 201, JSON.stringify(paidManual.json));
  assertBalances(4500, 1000, 500, 'paid manual net 1500 out');
  assert.equal(drawerExpected(), 4500, 'drawer follows paid manual row');

  // Edit the paid payment up: only the extra 500 leaves.
  await bulkCustomer(custBulkRow(paid.json.row.id, {
    credited_amount: 4500, money_direction: 'paid', payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(4000, 1000, 500, 'paid edit 4000 -> 4500 delta out');
  // Flip direction to received: reverse the payout, then deposit.
  await bulkCustomer(custBulkRow(paid.json.row.id, {
    credited_amount: 4500, money_direction: 'received', payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(13000, 1000, 500, 'flip paid -> received reverses + deposits');
  // Flip back to paid: reverse the deposit, then withdraw.
  await bulkCustomer(custBulkRow(paid.json.row.id, {
    credited_amount: 4500, money_direction: 'paid', payment_method: 'cash', account_id: null, cash_effect: true,
  }));
  assertBalances(4000, 1000, 500, 'flip received -> paid reverses + withdraws');
  assert.equal(drawerExpected(), 4000, 'drawer follows direction flips');

  // Historical paid row records the balance only; no money moves.
  const histPaid = await api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: customerId, entry_date: '2026-12-18', entry_type: 'payment',
      credited_amount: 1000, money_direction: 'paid', cash_effect: false,
      description: 'historical cash given',
    },
  });
  assert.equal(histPaid.status, 201, JSON.stringify(histPaid.json));
  assertBalances(4000, 1000, 500, 'historical paid moves nothing');

  // Non-cash payout withdraws from the named account only, with the guard.
  const bankPaid = await api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: customerId, entry_date: '2026-12-18', entry_type: 'payment',
      credited_amount: 700, money_direction: 'paid', payment_method: 'bank_transfer',
      account_id: bankId, cash_effect: true, description: 'bank paid to customer',
    },
  });
  assert.equal(bankPaid.status, 201, JSON.stringify(bankPaid.json));
  assertBalances(4000, 300, 500, 'bank payout 700');
  const rowsBefore = Number(dbq('SELECT COUNT(*) FROM customer_ledgers;'));
  for (const extra of [
    { entry_type: 'payment', credited_amount: 9999, money_direction: 'paid', payment_method: 'bank_transfer', account_id: bankId },
    { entry_type: 'payment', credited_amount: 10, money_direction: 'sideways' },
    { entry_type: 'manual', invoice_total: 100, total_received: 200, money_direction: 'paid' },
  ]) {
    const r = await api('/api/customer-ledger', {
      method: 'POST',
      body: { customer_id: customerId, entry_date: '2026-12-18', ...extra },
    });
    assert.equal(r.status, 422, `${JSON.stringify(extra)}: ${JSON.stringify(r.json)}`);
  }
  assert.equal(Number(dbq('SELECT COUNT(*) FROM customer_ledgers;')), rowsBefore, 'rejected payouts saved nothing');
  assertBalances(4000, 300, 500, 'after rejected payouts');

  // Deletes deposit payouts back exactly; historical delete is free.
  for (const [id, cash, bank, label] of [
    [histPaid.json.row.id, 4000, 300, 'delete historical paid'],
    [bankPaid.json.row.id, 4000, 1000, 'delete bank payout returns 700'],
    [paidManual.json.row.id, 5500, 1000, 'delete paid manual returns 1500'],
    [paid.json.row.id, 10000, 1000, 'delete paid payment returns 4500'],
    [seed.json.row.id, 1000, 1000, 'delete seed receipt'],
  ]) {
    const r = await api(`/api/customer-ledger/${id}`, { method: 'DELETE' });
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
    assertBalances(cash, bank, 500, label);
  }
  assert.equal(drawerExpected(), 1000, 'drawer back to 1000 after cleanup');
});

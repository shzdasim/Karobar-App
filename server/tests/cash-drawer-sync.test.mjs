// Malik 2026-12-12: Cash in Hand and the cash drawer must be synced — one
// cash truth. A purchase invoice paid beyond the balance made Cash in Hand
// negative but the drawer did not move. Pins: every Cash in Hand movement
// mirrors into the open drawer session exactly once (and vice versa for
// drawer manual/open/close), no-session movements align at next open, and
// close variance stays exact.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3414;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `drawer-sync-${process.pid}-`));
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
let supplierId;
let customerId;
let productId;
let categoryId;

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
function cashInHand() {
  return Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
}
async function drawerState() {
  const r = await api('/api/cash-drawer/current');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}
async function assertSynced(expected, label) {
  assert.equal(cashInHand(), expected, `${label}: Cash in Hand`);
  const d = await drawerState();
  assert.equal(d.is_open, true, `${label}: drawer open`);
  assert.equal(Number(d.summary.expected_balance), expected, `${label}: drawer expected`);
  assert.equal(Number(d.cash_in_hand_balance), expected, `${label}: cash_in_hand_balance field`);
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
  bearer = loginJson.token;
  dbq(`INSERT INTO categories (name) VALUES ('TEST SYNC CAT');
       INSERT INTO brands (name) VALUES ('TEST SYNC BRAND');
       INSERT INTO suppliers (name, phone) VALUES ('TEST SYNC SUPPLIER','03001111111');
       INSERT INTO customers (name, phone) VALUES ('TEST SYNC CUSTOMER','03002222222');
       INSERT INTO expense_categories (name, is_active) VALUES ('TEST SYNC EXPENSE', 1);`);
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST SYNC SUPPLIER';"));
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST SYNC CUSTOMER';"));
  categoryId = Number(dbq("SELECT id FROM expense_categories WHERE name='TEST SYNC EXPENSE';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST SYNC CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST SYNC BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('SYNC-A','TEST SYNC PRODUCT',10,10000,100,150,10,15,${catId},${brandId},'999');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='SYNC-A';"));
  // Known starting truth: Cash in Hand 100, no drawer session.
  dbq("UPDATE accounts SET current_balance = 100, opening_balance = 100 WHERE type='cash' AND is_default=1;");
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

function piPayload(amount) {
  return {
    supplier_id: supplierId,
    invoice_number: `SUP-SYNC-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    posted_date: '2026-12-12', invoice_amount: amount, total_amount: amount, total_paid: amount,
    invoice_type: 'debit', payment_method: 'cash',
    items: [{
      product_id: productId, batch: 'B-SYNC', expiry: '2027-01-01',
      pack_quantity: amount / 100, pack_size: 10, unit_quantity: amount / 10,
      pack_purchase_price: 100, unit_purchase_price: 10, pack_sale_price: 150, unit_sale_price: 15,
      margin: 50, sub_total: amount, avg_price: 10, quantity: amount / 10,
    }],
  };
}

test("Malik's case: purchase invoice beyond balance makes BOTH Cash in Hand and drawer negative", async () => {
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  await assertSynced(100, 'after open');
  const r = await api('/api/purchase-invoices', { method: 'POST', body: piPayload(500) });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  await assertSynced(-400, 'after over-balance purchase invoice');
  const d = await drawerState();
  assert.equal(Number(d.summary.cash_purchases), 500);
  assert.equal(d.summary.transactions_count, 1, 'exactly one drawer movement, no double-post');
});

test('matrix: sale receipt, customer/supplier payments, expense, drawer in/out, adjustment move both once', async () => {
  // Sale cash receipt 1000: -400 -> 600
  const sale = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
      customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
      gross_amount: 1000, total: 1000, total_receive: 1000,
      items: [{ product_id: productId, pack_size: 10, quantity: 100, price: 10, sub_total: 1000 }],
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  await assertSynced(600, 'after sale receipt');

  // Customer payment 200 -> 800
  const cp = await api('/api/payments', {
    method: 'POST',
    body: { party_type: 'customer', party_id: customerId, amount: 200, payment_date: '2026-12-12', payment_method: 'cash' },
  });
  assert.equal(cp.status, 201, JSON.stringify(cp.json).slice(0, 400));
  await assertSynced(800, 'after customer payment');

  // Supplier payment 300 -> 500
  const sp = await api('/api/payments', {
    method: 'POST',
    body: { party_type: 'supplier', party_id: supplierId, amount: 300, payment_date: '2026-12-12', payment_method: 'cash' },
  });
  assert.equal(sp.status, 201, JSON.stringify(sp.json).slice(0, 400));
  await assertSynced(500, 'after supplier payment');

  // Expense 50 -> 450 (must not double-post: expense already linked to drawer)
  const exp = await api('/api/expenses', {
    method: 'POST',
    body: { expense_category_id: categoryId, amount: 50, date: '2026-12-12', payment_method: 'cash', payee: 'TEST SYNC PAYEE', description: 'sync test expense' },
  });
  assert.equal(exp.status, 201, JSON.stringify(exp.json).slice(0, 400));
  await assertSynced(450, 'after expense');
  const expTxns = Number(dbq("SELECT COUNT(*) FROM cash_drawer_transactions WHERE type='expense';"));
  assert.equal(expTxns, 1, 'expense drawer movement exactly once');

  // Drawer manual cash_out (payout) 150 -> 300; cash_in (deposit) 25 -> 325
  const out = await api('/api/cash-drawer/transaction', {
    method: 'POST', body: { type: 'cash_out', amount: 150, notes: 'TEST payout' },
  });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  await assertSynced(300, 'after drawer payout');
  const inn = await api('/api/cash-drawer/transaction', {
    method: 'POST', body: { type: 'cash_in', amount: 25, notes: 'TEST deposit' },
  });
  assert.equal(inn.status, 200, JSON.stringify(inn.json));
  await assertSynced(325, 'after drawer deposit');

  // Manual account adjustment deposit 75 -> 400
  const cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  const adj = await api(`/api/accounts/${cashId}/adjust`, {
    method: 'POST', body: { type: 'deposit', amount: 75, reason: 'TEST sync adjustment' },
  });
  assert.equal(adj.status, 200, JSON.stringify(adj.json));
  await assertSynced(400, 'after manual adjustment');

  // Transfer Cash in Hand -> bank 100 -> 300; bank -> Cash in Hand 100 -> 400
  dbq("INSERT INTO accounts (name, type, code, current_balance, opening_balance, is_default, is_active) VALUES ('TEST SYNC BANK','bank','test_sync_bank',1000,1000,0,1);");
  const bankId = Number(dbq("SELECT id FROM accounts WHERE code='test_sync_bank';"));
  const trOut = await api('/api/accounts/transfer', {
    method: 'POST', body: { from_account_id: cashId, to_account_id: bankId, amount: 100, notes: 'TEST sync transfer out' },
  });
  assert.equal(trOut.status, 200, JSON.stringify(trOut.json).slice(0, 400));
  await assertSynced(300, 'after transfer to bank');
  const trIn = await api('/api/accounts/transfer', {
    method: 'POST', body: { from_account_id: bankId, to_account_id: cashId, amount: 100, notes: 'TEST sync transfer in' },
  });
  assert.equal(trIn.status, 200, JSON.stringify(trIn.json).slice(0, 400));
  await assertSynced(400, 'after transfer from bank');
});

test('close variance exact, account aligns to counted; no-session movement aligns at next open', async () => {
  // Expected 400, counted 390 -> difference -10, Cash in Hand becomes 390.
  const close = await api('/api/cash-drawer/close', {
    method: 'POST', body: { closing_balance_actual: 390 },
  });
  assert.equal(close.status, 200, JSON.stringify(close.json));
  assert.equal(Number(close.json.summary.expected_balance), 400);
  assert.equal(Number(close.json.summary.difference), -10);
  assert.equal(cashInHand(), 390, 'Cash in Hand aligns to counted cash at close');

  // No session open: purchase invoice 490 paid cash -> Cash in Hand -100.
  const r = await api('/api/purchase-invoices', { method: 'POST', body: piPayload(490) });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  assert.equal(cashInHand(), -100);
  const d = await drawerState();
  assert.equal(d.is_open, false);
  assert.equal(Number(d.cash_in_hand_balance), -100, 'closed state still reports Cash in Hand');

  // Next open with the book figure (-100, stored cash not yet introduced):
  // opening must accept it and both agree at -100.
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: -100 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  await assertSynced(-100, 'after reopen at negative book balance');

  // Introduce stored cash via drawer deposit 600 -> both 500.
  const inn = await api('/api/cash-drawer/transaction', {
    method: 'POST', body: { type: 'cash_in', amount: 600, notes: 'TEST stored cash introduced' },
  });
  assert.equal(inn.status, 200, JSON.stringify(inn.json));
  await assertSynced(500, 'after introducing stored cash');

  // Reconciliation check must report balanced.
  const rec = await api('/api/cash-drawer/reconciliation-check');
  assert.equal(rec.status, 200, JSON.stringify(rec.json));
  assert.equal(Number(rec.json.difference), 0, JSON.stringify(rec.json));
  assert.equal(rec.json.needs_reconciliation, false);
});

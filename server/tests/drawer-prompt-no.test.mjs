// Malik 2026-12-18: editing an old (pre-shift) bill asks "Update Cash
// Drawer?" — answering No ("Keep Drawer As-Is") still changed drawer cash
// because the server ignored update_drawer entirely. Pins: explicit
// update_drawer:false saves the edit but moves neither Cash in Hand nor
// the open drawer session (no account/drawer txn for the cash delta);
// update_drawer:true applies the delta exactly once. Sale, purchase and
// both returns (every form that shows the prompt). Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3961;
const DATE = '2026-12-17';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `drawer-no-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token;
let productId; let cashId; let customerId; let supplierId; let seq = 0;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
const cashBal = () => Number(dbq(`SELECT current_balance FROM accounts WHERE id=${cashId};`));
const drawerTxns = () => Number(dbq('SELECT COUNT(*) FROM cash_drawer_transactions;'));
const acctTxns = () => Number(dbq(`SELECT COUNT(*) FROM account_transactions WHERE account_id=${cashId} AND type IN ('deposit','withdrawal');`));
async function drawerExpected() {
  const r = await api('/api/cash-drawer/current');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.is_open, true);
  return Number(r.json.summary.expected_balance);
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(pathname, { method = 'GET', body = null } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
const line = (qty) => ({ product_id: productId, pack_size: 10, quantity: qty, price: 100, sub_total: qty * 100 });
function saleBody(qty, extra = {}) {
  const total = qty * 100;
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: DATE, payment_method: 'cash',
    gross_amount: total, total, total_receive: total, items: [line(qty)], ...extra,
  };
}
const purchaseItem = (qty) => ({
  product_id: productId, pack_size: 10, pack_quantity: qty / 10, unit_quantity: qty,
  pack_purchase_price: 500, unit_purchase_price: 50, sub_total: qty * 50,
  pack_sale_price: 1000, unit_sale_price: 100, margin: 50, avg_price: 50, quantity: qty,
});
function purchaseBody(qty, extra = {}) {
  seq += 1;
  const total = qty * 50;
  return {
    supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
    posted_date: DATE, invoice_number: `DRAWER-NO-PI-${seq}`,
    invoice_amount: total, total_amount: total, total_paid: total,
    items: [purchaseItem(qty)], ...extra,
  };
}
async function snapshot() {
  return { cash: cashBal(), drawer: await drawerExpected(), dTxns: drawerTxns(), aTxns: acctTxns() };
}
function assertUnchanged(beforeSnap, afterSnap, label) {
  assert.equal(afterSnap.cash, beforeSnap.cash, `${label}: Cash in Hand unchanged`);
  assert.equal(afterSnap.drawer, beforeSnap.drawer, `${label}: drawer expected unchanged`);
  assert.equal(afterSnap.dTxns, beforeSnap.dTxns, `${label}: no drawer txn`);
  assert.equal(afterSnap.aTxns, beforeSnap.aTxns, `${label}: no cash account txn`);
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST DRAWER CAT');
       INSERT INTO brands (name) VALUES ('TEST DRAWER BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');
       INSERT INTO customers (name, phone) VALUES ('TEST DRAWER CUST','03001112222');
       INSERT INTO suppliers (name, phone) VALUES ('TEST DRAWER SUP','03003334444');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST DRAWER CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST DRAWER BRAND';"));
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST DRAWER CUST';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST DRAWER SUP';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('DRAWER-A','TEST DRAWER-A',10,100000,500,1000,50,100,${catId},${brandId},'DRAWER-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='DRAWER-A';"));
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await login.json();
  assert.equal(login.status, 200, JSON.stringify(loginJson));
  token = loginJson.token;
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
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

test('sale edit: No keeps cash/drawer, Yes applies delta once', async () => {
  const sale = await api('/api/sale-invoices', { method: 'POST', body: saleBody(10) });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  const s0 = await snapshot();
  // Edit 1000 -> 1500, answer No.
  const no = await api(`/api/sale-invoices/${sale.json.id}`, {
    method: 'PUT', body: saleBody(15, { update_drawer: false, posted_number: sale.json.posted_number }),
  });
  assert.equal(no.status, 200, JSON.stringify(no.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT total FROM sale_invoices WHERE id=${sale.json.id};`)), 1500,
    'edit itself saved');
  assertUnchanged(s0, await snapshot(), 'sale No');
  // Edit 1500 -> 2000, answer Yes: +500 exactly once (not +1000 catch-up).
  const yes = await api(`/api/sale-invoices/${sale.json.id}`, {
    method: 'PUT', body: saleBody(20, { update_drawer: true, posted_number: sale.json.posted_number }),
  });
  assert.equal(yes.status, 200, JSON.stringify(yes.json).slice(0, 400));
  const s1 = await snapshot();
  assert.equal(s1.cash, s0.cash + 500, 'sale Yes: Cash in Hand +500 once');
  assert.equal(s1.drawer, s0.drawer + 500, 'sale Yes: drawer +500 once');
  assert.equal(s1.dTxns, s0.dTxns + 1, 'sale Yes: one drawer txn');
  // Edit down 2000 -> 1200, answer No (outflow direction also respected).
  const noDown = await api(`/api/sale-invoices/${sale.json.id}`, {
    method: 'PUT', body: saleBody(12, { update_drawer: false, posted_number: sale.json.posted_number }),
  });
  assert.equal(noDown.status, 200, JSON.stringify(noDown.json).slice(0, 400));
  assertUnchanged(s1, await snapshot(), 'sale No down');
});

test('purchase edit: No keeps cash/drawer, Yes applies delta once', async () => {
  const pi = await api('/api/purchase-invoices', { method: 'POST', body: purchaseBody(20) });
  assert.equal(pi.status, 201, JSON.stringify(pi.json).slice(0, 400));
  const s0 = await snapshot();
  const body = purchaseBody(30, { update_drawer: false, update_drawer_if_pre_shift: false });
  const no = await api(`/api/purchase-invoices/${pi.json.id}`, { method: 'PUT', body });
  assert.equal(no.status, 200, JSON.stringify(no.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${pi.json.id};`)), 1500);
  assertUnchanged(s0, await snapshot(), 'purchase No');
  const yesBody = purchaseBody(40, { update_drawer: true, update_drawer_if_pre_shift: true });
  const yes = await api(`/api/purchase-invoices/${pi.json.id}`, { method: 'PUT', body: yesBody });
  assert.equal(yes.status, 200, JSON.stringify(yes.json).slice(0, 400));
  const s1 = await snapshot();
  assert.equal(s1.cash, s0.cash - 500, 'purchase Yes: Cash in Hand -500 once');
  assert.equal(s1.drawer, s0.drawer - 500, 'purchase Yes: drawer -500 once');
  assert.equal(s1.dTxns, s0.dTxns + 1, 'purchase Yes: one drawer txn');
});

test('sale return edit: No keeps cash/drawer, Yes applies delta once', async () => {
  const sale = await api('/api/sale-invoices', { method: 'POST', body: saleBody(20) });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  const retBody = (qty, extra = {}) => ({
    customer_id: customerId, sale_invoice_id: sale.json.id, date: DATE,
    settlement_mode: 'cash_refund', payment_method: 'cash',
    items: [{ product_id: productId, unit_return_quantity: qty, unit_sale_price: 100 }],
    ...extra,
  });
  const ret = await api('/api/sale-returns', { method: 'POST', body: retBody(2) });
  assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 400));
  const s0 = await snapshot();
  const no = await api(`/api/sale-returns/${ret.json.id}`, {
    method: 'PUT',
    body: retBody(5, { posted_number: ret.json.posted_number, update_drawer_if_pre_shift: false }),
  });
  assert.equal(no.status, 200, JSON.stringify(no.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT total FROM sale_returns WHERE id=${ret.json.id};`)), 500);
  assertUnchanged(s0, await snapshot(), 'sale return No');
  const yes = await api(`/api/sale-returns/${ret.json.id}`, {
    method: 'PUT',
    body: retBody(8, { posted_number: ret.json.posted_number, update_drawer_if_pre_shift: true }),
  });
  assert.equal(yes.status, 200, JSON.stringify(yes.json).slice(0, 400));
  const s1 = await snapshot();
  assert.equal(s1.cash, s0.cash - 300, 'sale return Yes: refund delta -300 once');
  assert.equal(s1.drawer, s0.drawer - 300, 'sale return Yes: drawer -300 once');
});

test('purchase return edit: No keeps cash/drawer, Yes applies delta once', async () => {
  const pi = await api('/api/purchase-invoices', { method: 'POST', body: purchaseBody(40) });
  assert.equal(pi.status, 201, JSON.stringify(pi.json).slice(0, 400));
  const retBody = (qty, extra = {}) => ({
    supplier_id: supplierId, purchase_invoice_id: pi.json.id, date: DATE,
    settlement_mode: 'cash_refund', payment_method: 'cash',
    items: [{
      product_id: productId, pack_size: 10, return_pack_quantity: qty / 10,
      return_unit_quantity: qty, pack_purchase_price: 500, unit_purchase_price: 50,
    }],
    ...extra,
  });
  const ret = await api('/api/purchase-returns', { method: 'POST', body: retBody(4) });
  assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 400));
  const s0 = await snapshot();
  const no = await api(`/api/purchase-returns/${ret.json.id}`, {
    method: 'PUT',
    body: retBody(10, { posted_number: ret.json.posted_number, update_drawer_if_pre_shift: false }),
  });
  assert.equal(no.status, 200, JSON.stringify(no.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT total FROM purchase_returns WHERE id=${ret.json.id};`)), 500);
  assertUnchanged(s0, await snapshot(), 'purchase return No');
  const yes = await api(`/api/purchase-returns/${ret.json.id}`, {
    method: 'PUT',
    body: retBody(16, { posted_number: ret.json.posted_number, update_drawer_if_pre_shift: true }),
  });
  assert.equal(yes.status, 200, JSON.stringify(yes.json).slice(0, 400));
  const s1 = await snapshot();
  assert.equal(s1.cash, s0.cash + 300, 'purchase return Yes: refund delta +300 once');
  assert.equal(s1.drawer, s0.drawer + 300, 'purchase return Yes: drawer +300 once');
});

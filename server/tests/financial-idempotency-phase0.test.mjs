// Multi-terminal Phase 0.5 (2026-12-12): financial idempotency on ALL
// financial mutations.
//
// Pre-existing mechanisms kept (entity-column keys): sale create,
// payment create, PO receive receipt_key, booker order keys. This suite
// proves their semantics still hold (plus new per user+terminal scope),
// and that the generic layer (services/idempotency.js) gives every other
// money-moving mutation the same guarantees:
//   same key + same payload  -> original result, money moves once
//   same key + other payload -> 409, nothing moves
//   parallel same-key fire   -> exactly one mutation
//   failed operation         -> not recorded, same key may retry
//   no key                   -> each POST creates (documented behaviour)
//   key scope                -> per user + terminal + operation
//   expiry/tombstone (1A)    -> body expires at 72h, permanent tombstone
//                               replays already_posted, mismatch still 409
//   atomicity                -> record-insert failure rolls the mutation
//                               back; SIGKILL mid-mutation + restart +
//                               retry = exactly once, never partial
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3423;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `idem05-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const TERMINAL_ID = 7;
const TERMINAL_SECRET = 'test-terminal-secret';
const CRED = { 'X-Terminal-Credential': `${TERMINAL_ID}|${TERMINAL_SECRET}` };

let server;
let agent;
let customerId;
let supplierId;
let productId;
let adminToken;
let cashierToken;
let bankAccountId;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
function cashBalance() {
  return Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
}
function stockQty() {
  return Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`));
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null, headers = {}, port = SERVER_PORT } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers: h, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json, headers: resp.headers };
}
async function login(email, password, port = SERVER_PORT) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password }, port });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
function saleBody(amount, extra = {}) {
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
    gross_amount: amount, total: amount, total_receive: amount,
    items: [{ product_id: productId, pack_size: 10, quantity: amount / 10, price: 10, sub_total: amount }],
    ...extra,
  };
}
function piBody(amount, extra = {}) {
  return {
    supplier_id: supplierId, invoice_number: `SUP-IDEM-${Math.random().toString(36).slice(2, 10)}`,
    posted_date: '2026-12-12', invoice_amount: amount, total_amount: amount, total_paid: amount,
    invoice_type: 'debit', payment_method: 'cash',
    items: [{
      product_id: productId, batch: 'B-IDEM', expiry: '2027-01-01',
      pack_quantity: amount / 100, pack_size: 10, unit_quantity: amount / 10,
      pack_purchase_price: 100, unit_purchase_price: 10, pack_sale_price: 150, unit_sale_price: 15,
      margin: 50, sub_total: amount, avg_price: 10, quantity: amount / 10,
    }],
    ...extra,
  };
}
function expenseBody(amount, extra = {}) {
  return {
    expense_category_id: 1, amount, date: '2026-12-12',
    payment_method: 'cash', description: 'TEST IDEM EXPENSE', ...extra,
  };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST IDEM CAT');
       INSERT INTO brands (name) VALUES ('TEST IDEM BRAND');
       INSERT INTO suppliers (name, phone) VALUES ('TEST IDEM SUPPLIER','03003333333');
       INSERT INTO customers (name, phone) VALUES ('TEST IDEM CUSTOMER','03004444444');`);
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST IDEM SUPPLIER';"));
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST IDEM CUSTOMER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST IDEM CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST IDEM BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('IDEM-A','TEST IDEM PRODUCT',10,100000,100,150,10,15,${catId},${brandId},'997');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='IDEM-A';"));
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  // Named bank with a small known balance: a huge bank_transfer
  // expense against it must 422 on the overdraw guard (physical cash
  // may go negative, a bank account may not).
  dbq(`INSERT INTO accounts (name, type, opening_balance, current_balance, is_active, is_default)
       VALUES ('TEST IDEM BANK','bank',1000,1000,1,0);`);
  bankAccountId = Number(dbq("SELECT id FROM accounts WHERE name='TEST IDEM BANK';"));
  // Terminal registry contract (Phase 1 shape), disposable DB only.
  const hash = crypto.createHash('sha256').update(TERMINAL_SECRET).digest('hex');
  // Real Phase 1A registry table (created by migrate.js).
  dbq(`INSERT INTO terminals (id, uuid, name, kind, credential_hash, status) VALUES (${TERMINAL_ID}, 'idem-counter-1', 'TEST Counter 1', 'counter', '${hash}', 'authorized');`);
  // Second cashier with the admin role (copy of admin credentials/role).
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST IDEM CASHIER','idem-cashier@karobar.test','${adminHash}','active');`);
  const cashierId = Number(dbq("SELECT id FROM users WHERE email='idem-cashier@karobar.test';"));
  dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id)
       SELECT role_id, model_type, ${cashierId} FROM model_has_roles WHERE model_id=${adminId};`);
  adminToken = await login('admin@example.com', 'password');
  cashierToken = await login('idem-cashier@karobar.test', 'password');
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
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

test('sale create (entity-column key): replay, mismatch 409, money/stock once, cross-user/terminal scope', async () => {
  const cash0 = cashBalance(); const stock0 = stockQty();
  const body = saleBody(200, { idempotency_key: 'idem-sale-1' });
  const first = await api(adminToken, '/api/sale-invoices', { method: 'POST', body });
  assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 300));
  const replay = await api(adminToken, '/api/sale-invoices', { method: 'POST', body });
  assert.equal(replay.status, 200, JSON.stringify(replay.json));
  assert.equal(replay.json.id, first.json.id);
  assert.equal(replay.json.already_posted, true);
  const mismatch = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(300, { idempotency_key: 'idem-sale-1' }) });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json));
  // Another cashier with the same key must never replay this sale.
  const crossUser = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body });
  assert.equal(crossUser.status, 409, JSON.stringify(crossUser.json));
  assert.equal(crossUser.json.id, undefined, 'cross-user 409 must not name the original invoice');
  // Same user, different terminal: also out of scope.
  const crossTerminal = await api(adminToken, '/api/sale-invoices', { method: 'POST', body, headers: CRED });
  assert.equal(crossTerminal.status, 409, JSON.stringify(crossTerminal.json));
  assert.equal(cashBalance(), cash0 + 200, 'cash moved exactly once');
  assert.equal(stockQty(), stock0 - 20, 'stock moved exactly once');
  assert.equal(dbq("SELECT COUNT(*) FROM sale_invoices WHERE idempotency_key='idem-sale-1';"), '1');
  // The create key + payload hash are server dedup state: GET by id,
  // list and search must never hand them back to a client.
  const got = await api(adminToken, `/api/sale-invoices/${first.json.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.json.idempotency_key, undefined, 'GET by id strips idempotency_key');
  assert.equal(got.json.idempotency_payload_hash, undefined, 'GET by id strips payload hash');
  const list = await api(adminToken, `/api/sale-invoices?customer_id=${customerId}&per_page=50`);
  const listed = list.json.data.find((r) => r.id === first.json.id);
  assert.ok(listed, 'sale appears in list');
  assert.equal(listed.idempotency_key, undefined, 'list strips idempotency_key');
  assert.equal(listed.idempotency_payload_hash, undefined, 'list strips payload hash');
  const search = await api(adminToken, `/api/sale-invoices/search?customer_id=${customerId}&per_page=50`);
  const found = search.json.data.find((r) => r.id === first.json.id);
  assert.ok(found, 'sale appears in search');
  assert.equal(found.idempotency_key, undefined, 'search strips idempotency_key');
  assert.equal(found.idempotency_payload_hash, undefined, 'search strips payload hash');
});

test('customer payment (header key) + supplier pay-all allocations: replay, mismatch, cash once', async () => {
  const cash0 = cashBalance();
  const payBody = { party_type: 'customer', party_id: customerId, amount: 80, payment_date: '2026-12-12', payment_method: 'cash' };
  const first = await api(adminToken, '/api/payments', { method: 'POST', body: payBody, headers: { 'Idempotency-Key': 'idem-pay-1' } });
  assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 300));
  const replay = await api(adminToken, '/api/payments', { method: 'POST', body: { ...payBody, idempotency_key: 'idem-pay-1' } });
  assert.equal(replay.status, 200, JSON.stringify(replay.json).slice(0, 300));
  assert.equal(replay.json.payment.id, first.json.payment.id);
  assert.equal(replay.json.already_posted, true);
  const mismatch = await api(adminToken, '/api/payments', { method: 'POST', body: { ...payBody, amount: 81 }, headers: { 'Idempotency-Key': 'idem-pay-1' } });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json));
  const crossUser = await api(cashierToken, '/api/payments', { method: 'POST', body: payBody, headers: { 'Idempotency-Key': 'idem-pay-1' } });
  assert.equal(crossUser.status, 409, JSON.stringify(crossUser.json));
  assert.equal(cashBalance(), cash0 + 80, 'customer payment cash moved once');

  // Supplier pay-all: one payment allocating across two open PIs.
  const pi1 = await api(adminToken, '/api/purchase-invoices', { method: 'POST', body: piBody(100, { total_paid: 0 }) });
  const pi2 = await api(adminToken, '/api/purchase-invoices', { method: 'POST', body: piBody(100, { total_paid: 0 }) });
  assert.equal(pi1.status, 201, JSON.stringify(pi1.json).slice(0, 300));
  assert.equal(pi2.status, 201, JSON.stringify(pi2.json).slice(0, 300));
  const cash1 = cashBalance();
  const supBody = {
    party_type: 'supplier', party_id: supplierId, amount: 200, payment_date: '2026-12-12',
    payment_method: 'cash', idempotency_key: 'idem-sup-payall-1',
    allocations: [{ invoice_id: pi1.json.id, amount: 100 }, { invoice_id: pi2.json.id, amount: 100 }],
  };
  const supFirst = await api(adminToken, '/api/payments', { method: 'POST', body: supBody });
  assert.equal(supFirst.status, 201, JSON.stringify(supFirst.json).slice(0, 300));
  const supReplay = await api(adminToken, '/api/payments', { method: 'POST', body: supBody });
  assert.equal(supReplay.status, 200);
  assert.equal(supReplay.json.payment.id, supFirst.json.payment.id);
  assert.equal(cashBalance(), cash1 - 200, 'supplier pay-all cash moved once');
  assert.equal(dbq(`SELECT COUNT(*) FROM payment_allocations WHERE payment_id=${supFirst.json.payment.id};`), '2');
});

test('purchase invoice (generic): replay, mismatch, parallel 5x same key = one mutation', async () => {
  const cash0 = cashBalance(); const stock0 = stockQty();
  const body = piBody(500);
  const headers = { 'Idempotency-Key': 'idem-pi-1' };
  const first = await api(adminToken, '/api/purchase-invoices', { method: 'POST', body, headers });
  assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 300));
  const replay = await api(adminToken, '/api/purchase-invoices', { method: 'POST', body, headers });
  assert.equal(replay.status, 201, 'replay returns the original status');
  assert.equal(replay.json.id, first.json.id);
  assert.equal(replay.json.idempotent_replay, true);
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  const mismatch = await api(adminToken, '/api/purchase-invoices', { method: 'POST', body: piBody(600), headers });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json));
  assert.equal(cashBalance(), cash0 - 500, 'PI cash moved once');
  assert.equal(stockQty(), stock0 + 50, 'PI stock moved once');

  // Parallel fire: 5 simultaneous, same key + payload.
  const parBody = piBody(300);
  const parHeaders = { 'Idempotency-Key': 'idem-pi-parallel' };
  const cash1 = cashBalance(); const stock1 = stockQty();
  const results = await Promise.all(
    Array.from({ length: 5 }, () => api(adminToken, '/api/purchase-invoices', { method: 'POST', body: parBody, headers: parHeaders }))
  );
  assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.status)));
  assert.equal(new Set(results.map((r) => r.json.id)).size, 1, 'all five answered with the one invoice');
  assert.equal(results.filter((r) => r.json.idempotent_replay).length, 4, 'one execution + four replays');
  assert.equal(cashBalance(), cash1 - 300, 'parallel PI cash moved once');
  assert.equal(stockQty(), stock1 + 30, 'parallel PI stock moved once');
  assert.equal(dbq("SELECT COUNT(*) FROM idempotency_records WHERE idempotency_key='idem-pi-parallel';"), '1');
});

test('sale return (generic): replay, mismatch, stock/cash once', async () => {
  const sale = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(100) });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  const cash0 = cashBalance(); const stock0 = stockQty();
  const body = {
    customer_id: customerId, sale_invoice_id: sale.json.id, date: '2026-12-12',
    settlement_mode: 'cash_refund', payment_method: 'cash',
    items: [{ product_id: productId, unit_return_quantity: 2, unit_sale_price: 10 }],
  };
  const headers = { 'Idempotency-Key': 'idem-sret-1' };
  const first = await api(adminToken, '/api/sale-returns', { method: 'POST', body, headers });
  assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 300));
  const replay = await api(adminToken, '/api/sale-returns', { method: 'POST', body, headers });
  assert.equal(replay.json.id, first.json.id);
  assert.equal(replay.json.idempotent_replay, true);
  const mismatch = await api(adminToken, '/api/sale-returns', {
    method: 'POST', headers,
    body: { ...body, items: [{ product_id: productId, unit_return_quantity: 3, unit_sale_price: 10 }] },
  });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json));
  assert.equal(cashBalance(), cash0 - 20, 'refund cash moved once');
  assert.equal(stockQty(), stock0 + 2, 'returned stock moved once');
  assert.equal(dbq(`SELECT COUNT(*) FROM sale_returns WHERE sale_invoice_id=${sale.json.id};`), '1');
});

test('drawer payout (generic): replay, mismatch, drawer + cash once', async () => {
  const cash0 = cashBalance();
  const body = { type: 'cash_out', amount: 50, notes: 'TEST IDEM PAYOUT' };
  const headers = { 'Idempotency-Key': 'idem-drawer-1' };
  const first = await api(adminToken, '/api/cash-drawer/transaction', { method: 'POST', body, headers });
  assert.equal(first.status, 200, JSON.stringify(first.json).slice(0, 300));
  const replay = await api(adminToken, '/api/cash-drawer/transaction', { method: 'POST', body, headers });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.idempotent_replay, true);
  const mismatch = await api(adminToken, '/api/cash-drawer/transaction', { method: 'POST', body: { ...body, amount: 60 }, headers });
  assert.equal(mismatch.status, 409);
  assert.equal(cashBalance(), cash0 - 50, 'payout cash moved once');
  assert.equal(dbq("SELECT COUNT(*) FROM cash_drawer_transactions WHERE notes='TEST IDEM PAYOUT';"), '1');
  const current = await api(adminToken, '/api/cash-drawer/current');
  assert.equal(Number(current.json.summary.expected_balance), cashBalance(), 'drawer expected = Cash in Hand');
});

test('void/reverse (generic): replay returns original 200, mismatch 409, reversed once', async () => {
  const sale = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(100) });
  assert.equal(sale.status, 201);
  const cash0 = cashBalance(); const stock0 = stockQty();
  const headers = { 'Idempotency-Key': 'idem-void-1' };
  const body = { reason: 'TEST IDEM VOID' };
  const first = await api(adminToken, `/api/sale-invoices/${sale.json.id}/reverse`, { method: 'POST', body, headers });
  assert.equal(first.status, 200, JSON.stringify(first.json).slice(0, 300));
  const replay = await api(adminToken, `/api/sale-invoices/${sale.json.id}/reverse`, { method: 'POST', body, headers });
  assert.equal(replay.status, 200, 'keyed retry replays instead of already-reversed error');
  assert.equal(replay.json.idempotent_replay, true);
  const mismatch = await api(adminToken, `/api/sale-invoices/${sale.json.id}/reverse`, { method: 'POST', body: { reason: 'DIFFERENT REASON' }, headers });
  assert.equal(mismatch.status, 409);
  assert.equal(cashBalance(), cash0 - 100, 'void cash reversed once');
  assert.equal(stockQty(), stock0 + 10, 'void stock restored once');
  assert.equal(dbq(`SELECT status FROM sale_invoices WHERE id=${sale.json.id};`), 'reversed');
});

test('expense + journal + stock adjustment (generic): replay each, money once', async () => {
  const cash0 = cashBalance();
  const headers = { 'Idempotency-Key': 'idem-exp-1' };
  const first = await api(adminToken, '/api/expenses', { method: 'POST', body: expenseBody(123.45), headers });
  assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 300));
  const replay = await api(adminToken, '/api/expenses', { method: 'POST', body: expenseBody(123.45), headers });
  assert.equal(replay.json.expense.id, first.json.expense.id);
  assert.equal(replay.json.idempotent_replay, true);
  assert.equal(cashBalance(), cash0 - 123.45, 'expense cash moved once');

  const jeBody = {
    entry_date: '2026-12-12', description: 'TEST IDEM JOURNAL',
    lines: [
      { chart_of_account_id: 1, debit: 40, credit: 0 },
      { chart_of_account_id: 2, debit: 0, credit: 40 },
    ],
  };
  const jeHeaders = { 'Idempotency-Key': 'idem-je-1' };
  const je1 = await api(adminToken, '/api/accounting/journal-entries', { method: 'POST', body: jeBody, headers: jeHeaders });
  assert.equal(je1.status, 201, JSON.stringify(je1.json).slice(0, 300));
  const je2 = await api(adminToken, '/api/accounting/journal-entries', { method: 'POST', body: jeBody, headers: jeHeaders });
  assert.equal(je2.json.entry.id, je1.json.entry.id);
  assert.equal(dbq("SELECT COUNT(*) FROM journal_entries WHERE description='TEST IDEM JOURNAL';"), '1');

  const stock0 = stockQty();
  const adjBody = {
    posted_number: 'ADJ-IDEM-1', posted_date: '2026-12-12', note: 'TEST IDEM ADJ',
    items: [{ product_id: productId, actual_qty: stock0 + 5 }],
  };
  const adjHeaders = { 'Idempotency-Key': 'idem-adj-1' };
  const adj1 = await api(adminToken, '/api/stock-adjustments', { method: 'POST', body: adjBody, headers: adjHeaders });
  assert.ok([200, 201].includes(adj1.status), JSON.stringify(adj1.json).slice(0, 300));
  const adj2 = await api(adminToken, '/api/stock-adjustments', { method: 'POST', body: adjBody, headers: adjHeaders });
  assert.equal(adj2.json.idempotent_replay, true);
  assert.equal(stockQty(), stock0 + 5, 'stock adjustment applied once');
});

test('scope: same key across user / terminal / operation are distinct operations', async () => {
  const body = expenseBody(10, { description: 'TEST IDEM SCOPE' });
  const headers = { 'Idempotency-Key': 'idem-scope-1' };
  const a = await api(adminToken, '/api/expenses', { method: 'POST', body, headers });
  assert.equal(a.status, 201, JSON.stringify(a.json).slice(0, 200));
  const b = await api(cashierToken, '/api/expenses', { method: 'POST', body, headers });
  assert.equal(b.status, 201, 'other user, same key: executes (never replays admin)');
  assert.notEqual(b.json.expense.id, a.json.expense.id);
  assert.equal(b.json.idempotent_replay, undefined);
  const c = await api(adminToken, '/api/expenses', { method: 'POST', body, headers: { ...headers, ...CRED } });
  assert.equal(c.status, 201, 'same user, other terminal, same key: executes');
  assert.notEqual(c.json.expense.id, a.json.expense.id);
  const d = await api(adminToken, '/api/cash-drawer/transaction', {
    method: 'POST', headers, body: { type: 'cash_out', amount: 10, notes: 'TEST IDEM SCOPE' },
  });
  assert.equal(d.status, 200, 'same key, different operation: executes');
  assert.equal(d.json.idempotent_replay, undefined);
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description='TEST IDEM SCOPE';"), '3');
});

test('no key: identical POSTs each create (documented behaviour preserved)', async () => {
  const e1 = await api(adminToken, '/api/expenses', { method: 'POST', body: expenseBody(15, { description: 'TEST IDEM NOKEY' }) });
  const e2 = await api(adminToken, '/api/expenses', { method: 'POST', body: expenseBody(15, { description: 'TEST IDEM NOKEY' }) });
  assert.equal(e1.status, 201); assert.equal(e2.status, 201);
  assert.notEqual(e1.json.expense.id, e2.json.expense.id);
  const s1 = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(50) });
  const s2 = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(50) });
  assert.equal(s1.status, 201); assert.equal(s2.status, 201);
  assert.notEqual(s1.json.id, s2.json.id);
});

test('failed operation is not recorded: same key retries, even with corrected payload', async () => {
  const headers = { 'Idempotency-Key': 'idem-fail-1' };
  // Huge bank_transfer against the NAMED small-balance bank: the
  // overdraw guard 422s. (A huge CASH expense no longer fails —
  // physical cash may go negative by design — and an unnamed
  // bank_transfer would fall back to a default bank, so the named
  // account is what makes this deterministic.)
  const bad = await api(adminToken, '/api/expenses', {
    method: 'POST', headers,
    body: expenseBody(99999999, {
      payment_method: 'bank_transfer', account_id: bankAccountId,
      description: 'TEST IDEM FAIL HUGE',
    }),
  });
  assert.equal(bad.status, 422, JSON.stringify(bad.json).slice(0, 200));
  assert.match(JSON.stringify(bad.json), /Insufficient balance/);
  assert.equal(dbq("SELECT COUNT(*) FROM idempotency_records WHERE idempotency_key='idem-fail-1';"), '0');
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description='TEST IDEM FAIL HUGE';"), '0',
    'failed expense recorded nothing');
  assert.equal(Number(dbq(`SELECT current_balance FROM accounts WHERE id=${bankAccountId};`)), 1000,
    'named bank untouched by the failed expense');
  const good = await api(adminToken, '/api/expenses', { method: 'POST', body: expenseBody(20, { description: 'TEST IDEM FAIL RETRY' }), headers });
  assert.equal(good.status, 201, JSON.stringify(good.json).slice(0, 200));
  const replay = await api(adminToken, '/api/expenses', { method: 'POST', body: expenseBody(20, { description: 'TEST IDEM FAIL RETRY' }), headers });
  assert.equal(replay.json.expense.id, good.json.expense.id);
});

test('atomicity: idempotency-record insert failure rolls the mutation back', async () => {
  const cash0 = cashBalance();
  dbq(`CREATE TRIGGER trg_idem_fail BEFORE INSERT ON idempotency_records
       WHEN NEW.idempotency_key = 'idem-atomic-1'
       BEGIN SELECT RAISE(ABORT, 'forced record failure'); END;`);
  try {
    const r = await api(adminToken, '/api/expenses', {
      method: 'POST', body: expenseBody(33, { description: 'TEST IDEM ATOMIC' }),
      headers: { 'Idempotency-Key': 'idem-atomic-1' },
    });
    assert.equal(r.status, 500, JSON.stringify(r.json));
  } finally {
    dbq('DROP TRIGGER trg_idem_fail;');
  }
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description='TEST IDEM ATOMIC';"), '0',
    'mutation rolled back with the failed record — never one without the other');
  assert.equal(cashBalance(), cash0, 'cash untouched');
  const retry = await api(adminToken, '/api/expenses', {
    method: 'POST', body: expenseBody(33, { description: 'TEST IDEM ATOMIC' }),
    headers: { 'Idempotency-Key': 'idem-atomic-1' },
  });
  assert.equal(retry.status, 201, JSON.stringify(retry.json).slice(0, 200));
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description='TEST IDEM ATOMIC';"), '1');
  assert.equal(cashBalance(), cash0 - 33);
});

test('expiry/tombstone (1A): body expires, tombstone replays already_posted and never re-executes; cleanup tombstones, entity keys permanent', async () => {
  const headers = { 'Idempotency-Key': 'idem-expire-1' };
  const body = expenseBody(11, { description: 'TEST IDEM EXPIRE' });
  const first = await api(adminToken, '/api/expenses', { method: 'POST', body, headers });
  assert.equal(first.status, 201);
  const cashAfterFirst = cashBalance();
  // Force body expiry: replay must NOT execute again (Phase 1A
  // tombstone), it returns already_posted with the entity reference.
  dbq(`UPDATE idempotency_records SET expires_at = ${Date.now() - 1000} WHERE idempotency_key='idem-expire-1';`);
  const second = await api(adminToken, '/api/expenses', { method: 'POST', body, headers });
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.already_posted, true);
  assert.equal(second.json.tombstone, true);
  assert.equal(second.json.result_entity_id, first.json.expense.id, 'tombstone carries the original entity reference');
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description='TEST IDEM EXPIRE';"), '1', 'no second expense');
  assert.equal(cashBalance(), cashAfterFirst, 'money moved once');
  // Same key + different payload after expiry still 409s.
  const mismatch = await api(adminToken, '/api/expenses', {
    method: 'POST', headers, body: expenseBody(12, { description: 'TEST IDEM EXPIRE' }),
  });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json));
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description='TEST IDEM EXPIRE';"), '1');

  // Cleanup converts expired rows to tombstones (body dropped, row
  // kept); sale/payment entity-column keys are permanent on the entity
  // row (reversal releases them, cleanup never does).
  const { cleanupExpired } = await import('../src/services/idempotency.js');
  dbq("UPDATE sale_invoices SET created_at = datetime('now', '-80 hours') WHERE idempotency_key='idem-sale-1';");
  const retPayKey = dbq("SELECT idempotency_key FROM payments WHERE idempotency_key LIKE 'sale_return:%' LIMIT 1;");
  if (retPayKey) dbq(`UPDATE payments SET created_at = datetime('now', '-80 hours') WHERE idempotency_key='${retPayKey}';`);
  await cleanupExpired(true);
  assert.equal(dbq("SELECT COUNT(*) FROM idempotency_records WHERE idempotency_key='idem-expire-1' AND response_body IS NULL AND tombstoned_at IS NOT NULL;"), '1',
    'expired record tombstoned, not deleted');
  assert.equal(dbq("SELECT COUNT(*) FROM sale_invoices WHERE idempotency_key='idem-sale-1';"), '1',
    'entity key retained permanently (entity row is the tombstone)');
  if (retPayKey) {
    assert.equal(dbq(`SELECT COUNT(*) FROM payments WHERE idempotency_key='${retPayKey}';`), '1',
      'internal return-credit key is permanent');
  }
});

test('crash: SIGKILL mid-mutation, restart, retry same key = exactly once, never partial', async () => {
  const crashDir = fs.mkdtempSync(path.join(os.tmpdir(), `idem05-crash-${process.pid}-`));
  const crashDb = path.join(crashDir, 'karobar.sqlite');
  const crashPort = 3424;
  const childEnv = {
    ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH: crashDb,
    PORT: String(crashPort), KAROBAR_STORAGE_DIR: path.join(crashDir, 'storage'),
  };
  delete childEnv.BOOKER_FIREBASE_KEY_PATH;
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env: childEnv, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env: childEnv, stdio: 'pipe' });
  const cdbq = (sql) => execFileSync('sqlite3', [crashDb, sql], { encoding: 'utf8' }).trim();
  cdbq(`INSERT INTO categories (name) VALUES ('TEST CRASH CAT');
        INSERT INTO brands (name) VALUES ('TEST CRASH BRAND');
        INSERT INTO suppliers (name, phone) VALUES ('TEST CRASH SUPPLIER','03003333333');`);
  const cSupplier = Number(cdbq("SELECT id FROM suppliers WHERE name='TEST CRASH SUPPLIER';"));
  const cCat = Number(cdbq("SELECT id FROM categories WHERE name='TEST CRASH CAT';"));
  const cBrand = Number(cdbq("SELECT id FROM brands WHERE name='TEST CRASH BRAND';"));
  cdbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
        VALUES ('CRASH-A','TEST CRASH PRODUCT',10,0,100,150,10,15,${cCat},${cBrand},'996');`);
  const cProduct = Number(cdbq("SELECT id FROM products WHERE product_code='CRASH-A';"));
  cdbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");

  const startChild = () => spawn('node', ['server/src/index.js'], {
    cwd: REPO_ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let child = startChild();
  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${crashPort}/api/system/version`)).ok, 'crash child boot');
    const tok = await login('admin@example.com', 'password', crashPort);
    // An 800-line purchase invoice: slow enough to kill mid-transaction.
    const items = Array.from({ length: 800 }, () => ({
      product_id: cProduct, batch: 'B-CRASH', expiry: '2027-01-01',
      pack_quantity: 0.1, pack_size: 10, unit_quantity: 1,
      pack_purchase_price: 100, unit_purchase_price: 10, pack_sale_price: 150, unit_sale_price: 15,
      margin: 50, sub_total: 10, avg_price: 10, quantity: 1,
    }));
    const body = {
      supplier_id: cSupplier, invoice_number: 'SUP-CRASH-1', posted_date: '2026-12-12',
      invoice_amount: 8000, total_amount: 8000, total_paid: 8000,
      invoice_type: 'debit', payment_method: 'cash', items,
    };
    const headers = { 'Idempotency-Key': 'idem-crash-1' };
    const inflight = api(tok, '/api/purchase-invoices', { method: 'POST', body, headers, port: crashPort })
      .catch(() => ({ status: 0, json: {} }));
    await new Promise((r) => setTimeout(r, 60));
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    const firstOutcome = await inflight;
    // Whatever side of the commit the kill landed on, the DB must be
    // consistent: invoice + stock + cash + record all-or-nothing.
    const piCountAfterKill = Number(cdbq("SELECT COUNT(*) FROM purchase_invoices WHERE invoice_number='SUP-CRASH-1';"));
    const stockAfterKill = Number(cdbq(`SELECT quantity FROM products WHERE id=${cProduct};`));
    const recordAfterKill = Number(cdbq("SELECT COUNT(*) FROM idempotency_records WHERE idempotency_key='idem-crash-1';"));
    console.log(`[crash-test] first response status=${firstOutcome.status} pi=${piCountAfterKill} stock=${stockAfterKill} record=${recordAfterKill}`);
    assert.equal(recordAfterKill, piCountAfterKill, 'record and mutation commit together or not at all');
    assert.equal(stockAfterKill, piCountAfterKill * 800, 'stock is whole or absent, never partial');

    child = startChild();
    await waitFor(async () => (await fetch(`http://127.0.0.1:${crashPort}/api/system/version`)).ok, 'crash child restart');
    const tok2 = await login('admin@example.com', 'password', crashPort);
    const retry = await api(tok2, '/api/purchase-invoices', { method: 'POST', body, headers, port: crashPort });
    assert.equal(retry.status, 201, JSON.stringify(retry.json).slice(0, 300));
    assert.equal(cdbq("SELECT COUNT(*) FROM purchase_invoices WHERE invoice_number='SUP-CRASH-1';"), '1',
      'exactly one purchase invoice after crash + retry');
    assert.equal(Number(cdbq(`SELECT quantity FROM products WHERE id=${cProduct};` )), 800, 'stock moved exactly once');
    assert.equal(Number(cdbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1;")), 1000000 - 8000,
      'cash moved exactly once');
    assert.equal(cdbq("SELECT COUNT(*) FROM idempotency_records WHERE idempotency_key='idem-crash-1';"), '1');
    // One more retry still replays.
    const again = await api(tok2, '/api/purchase-invoices', { method: 'POST', body, headers, port: crashPort });
    assert.equal(again.json.id, retry.json.id);
    assert.equal(again.json.idempotent_replay, true);
    // Committed side: kill + restart after a completed keyed mutation,
    // retry with the same key -> replay of the original, still one PI.
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    child = startChild();
    await waitFor(async () => (await fetch(`http://127.0.0.1:${crashPort}/api/system/version`)).ok, 'crash child second restart');
    const tok3 = await login('admin@example.com', 'password', crashPort);
    const afterRestart = await api(tok3, '/api/purchase-invoices', { method: 'POST', body, headers, port: crashPort });
    assert.equal(afterRestart.json.id, retry.json.id);
    assert.equal(afterRestart.json.idempotent_replay, true);
    assert.equal(cdbq("SELECT COUNT(*) FROM purchase_invoices WHERE invoice_number='SUP-CRASH-1';"), '1');
  } finally {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.rmSync(crashDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

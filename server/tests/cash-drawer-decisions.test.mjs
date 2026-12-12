// Malik 2026-12-12 decisions on top of the cash-drawer sync fix:
//  1. "save negative for supplier payments" — standalone supplier cash
//     payments (single + pay-all allocations) save with Cash in Hand and
//     the drawer going negative; bank/wallet/card/cheque keep the guard.
//  2. "one shop wide session" — one open drawer session for the whole
//     shop; a second user sees/uses it, mirrors into it, and may close it;
//     legacy multi-open data heals deterministically (oldest wins, later
//     sessions auto-close with history retained).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3415;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `drawer-decisions-${process.pid}-`));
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
let bearerA;
let bearerB;
let userBId;
let supplierId;
let customerId;
let productId;
let bankId;
let walletId;
let shopSessionId;

async function api(pathname, { method = 'GET', body = null, bearer = bearerA } = {}) {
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
function accountBalance(id) {
  return Number(dbq(`SELECT current_balance FROM accounts WHERE id=${id};`));
}
async function assertSynced(expected, label, bearer = bearerA) {
  assert.equal(cashInHand(), expected, `${label}: Cash in Hand`);
  const d = await api('/api/cash-drawer/current', { bearer });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  assert.equal(d.json.is_open, true, `${label}: drawer open`);
  assert.equal(Number(d.json.summary.expected_balance), expected, `${label}: drawer expected`);
  assert.equal(Number(d.json.cash_in_hand_balance), expected, `${label}: cash_in_hand_balance field`);
  return d.json;
}
async function login(email) {
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password' }),
  });
  const json = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(json));
  return json.token;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  bearerA = await login('admin@example.com');
  // Second authorised user (same role as admin) for shop-session tests.
  dbq(`INSERT INTO users (name, email, password, status)
       SELECT 'TEST CASHIER B', 'cashier-b@example.com', password, 'active' FROM users WHERE email='admin@example.com';`);
  userBId = Number(dbq("SELECT id FROM users WHERE email='cashier-b@example.com';"));
  dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id)
       SELECT role_id, model_type, ${userBId} FROM model_has_roles
       WHERE model_id = (SELECT id FROM users WHERE email='admin@example.com');`);
  bearerB = await login('cashier-b@example.com');
  dbq(`INSERT INTO categories (name) VALUES ('TEST DEC CAT');
       INSERT INTO brands (name) VALUES ('TEST DEC BRAND');
       INSERT INTO suppliers (name, phone) VALUES ('TEST DEC SUPPLIER','03003333333');
       INSERT INTO customers (name, phone) VALUES ('TEST DEC CUSTOMER','03004444444');
       INSERT INTO accounts (name, type, code, current_balance, opening_balance, is_default, is_active)
         VALUES ('TEST DEC BANK','bank','test_dec_bank',100,100,0,1);
       INSERT INTO accounts (name, type, code, current_balance, opening_balance, is_default, is_active)
         VALUES ('TEST DEC WALLET','wallet','test_dec_wallet',100,100,0,1);`);
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST DEC SUPPLIER';"));
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST DEC CUSTOMER';"));
  bankId = Number(dbq("SELECT id FROM accounts WHERE code='test_dec_bank';"));
  walletId = Number(dbq("SELECT id FROM accounts WHERE code='test_dec_wallet';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST DEC CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST DEC BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('DEC-A','TEST DEC PRODUCT',10,10000,100,150,10,15,${catId},${brandId},'998');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='DEC-A';"));
  dbq("UPDATE accounts SET current_balance = 1000, opening_balance = 1000 WHERE type='cash' AND is_default=1;");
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

function piPayload(amount, paid) {
  return {
    supplier_id: supplierId,
    invoice_number: `SUP-DEC-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    posted_date: '2026-12-12', invoice_amount: amount, total_amount: amount, total_paid: paid,
    invoice_type: paid > 0 ? 'debit' : 'credit', payment_method: 'cash',
    items: [{
      product_id: productId, batch: 'B-DEC', expiry: '2027-01-01',
      pack_quantity: amount / 100, pack_size: 10, unit_quantity: amount / 10,
      pack_purchase_price: 100, unit_purchase_price: 10, pack_sale_price: 150, unit_sale_price: 15,
      margin: 50, sub_total: amount, avg_price: 10, quantity: amount / 10,
    }],
  };
}

test('decision 1: supplier cash payment + pay-all save negative; bank/wallet/cheque still block', async () => {
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  shopSessionId = open.json.session.id;
  await assertSynced(1000, 'after open');

  // Single supplier cash payment beyond Cash in Hand: saves, both negative.
  const sp = await api('/api/payments', {
    method: 'POST',
    body: { party_type: 'supplier', party_id: supplierId, amount: 1500, payment_date: '2026-12-12', payment_method: 'cash' },
  });
  assert.equal(sp.status, 201, JSON.stringify(sp.json).slice(0, 400));
  const afterSingle = await assertSynced(-500, 'after over-balance supplier cash payment');
  assert.equal(Number(afterSingle.summary.supplier_payments), 1500);

  // Pay-all: two credit purchase invoices (300 + 200) settled by one cash
  // payment allocated across both, again beyond the (negative) balance.
  const pi1 = await api('/api/purchase-invoices', { method: 'POST', body: piPayload(300, 0) });
  assert.equal(pi1.status, 201, JSON.stringify(pi1.json).slice(0, 400));
  const pi2 = await api('/api/purchase-invoices', { method: 'POST', body: piPayload(200, 0) });
  assert.equal(pi2.status, 201, JSON.stringify(pi2.json).slice(0, 400));
  await assertSynced(-500, 'credit PIs move no cash');
  const pi1Id = pi1.json.purchase_invoice?.id || pi1.json.id || pi1.json.data?.id;
  const pi2Id = pi2.json.purchase_invoice?.id || pi2.json.id || pi2.json.data?.id;
  assert.ok(pi1Id && pi2Id, `PI ids: ${JSON.stringify(pi1.json).slice(0, 300)}`);
  const payAll = await api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'supplier', party_id: supplierId, amount: 500,
      payment_date: '2026-12-12', payment_method: 'cash',
      allocations: [
        { invoice_id: pi1Id, amount: 300 },
        { invoice_id: pi2Id, amount: 200 },
      ],
    },
  });
  assert.equal(payAll.status, 201, JSON.stringify(payAll.json).slice(0, 400));
  await assertSynced(-1000, 'after pay-all beyond balance');
  assert.equal(Number(dbq(`SELECT total_paid FROM purchase_invoices WHERE id=${pi1Id};`)), 300);
  assert.equal(Number(dbq(`SELECT total_paid FROM purchase_invoices WHERE id=${pi2Id};`)), 200);

  // Bank / wallet / cash-method-on-bank / cleared cheque: guard intact,
  // 422, nothing saved, balances untouched.
  const paymentsBefore = Number(dbq("SELECT COUNT(*) FROM payments WHERE party_type='supplier';"));
  const blocked = [
    { payment_method: 'bank_transfer', account_id: bankId },
    { payment_method: 'mobile_wallet', account_id: walletId },
    { payment_method: 'cash', account_id: bankId },
    { payment_method: 'cheque', cheque_status: 'cleared', account_id: bankId },
  ];
  for (const extra of blocked) {
    const r = await api('/api/payments', {
      method: 'POST',
      body: { party_type: 'supplier', party_id: supplierId, amount: 500, payment_date: '2026-12-12', ...extra },
    });
    assert.equal(r.status, 422, `${extra.payment_method}: ${JSON.stringify(r.json).slice(0, 300)}`);
  }
  assert.equal(Number(dbq("SELECT COUNT(*) FROM payments WHERE party_type='supplier';")), paymentsBefore,
    'blocked payments saved nothing');
  assert.equal(accountBalance(bankId), 100);
  assert.equal(accountBalance(walletId), 100);
  await assertSynced(-1000, 'after blocked bank/wallet/cheque attempts');
});

test('decision 2: second user sees/uses/closes the one shop session', async () => {
  // B sees A's session as the shop session, with opener identity.
  const curB = await api('/api/cash-drawer/current', { bearer: bearerB });
  assert.equal(curB.status, 200, JSON.stringify(curB.json));
  assert.equal(curB.json.is_open, true);
  assert.equal(Number(curB.json.session.id), Number(shopSessionId));
  assert.equal(curB.json.session.user.name, 'Admin User');

  // B "opens" with a different float: same session returned, no second
  // row, Cash in Hand NOT realigned to B's float.
  const openB = await api('/api/cash-drawer/open', {
    method: 'POST', body: { opening_balance: 9999 }, bearer: bearerB,
  });
  assert.equal(openB.status, 200, JSON.stringify(openB.json));
  assert.equal(openB.json.already_open, true);
  assert.equal(Number(openB.json.session.id), Number(shopSessionId));
  assert.equal(Number(dbq("SELECT COUNT(*) FROM cash_drawer_sessions WHERE status='open';")), 1);
  await assertSynced(-1000, 'after B open attempt', bearerB);

  // B's sale receipt and purchase mirror into A's (the shop) session.
  const sale = await api('/api/sale-invoices', {
    method: 'POST', bearer: bearerB,
    body: {
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
      customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
      gross_amount: 2000, total: 2000, total_receive: 2000,
      items: [{ product_id: productId, pack_size: 10, quantity: 100, price: 20, sub_total: 2000 }],
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  await assertSynced(1000, 'after B sale receipt', bearerB);
  const pi = await api('/api/purchase-invoices', { method: 'POST', body: piPayload(400, 400), bearer: bearerB });
  assert.equal(pi.status, 201, JSON.stringify(pi.json).slice(0, 400));
  await assertSynced(600, 'after B purchase invoice', bearerB);
  const bTxns = Number(dbq(
    `SELECT COUNT(*) FROM cash_drawer_transactions WHERE session_id=${shopSessionId} AND user_id=${userBId};`));
  assert.equal(bTxns, 2, "B's movements recorded in the shop session under B");

  // B closes with a count: variance exact, Cash in Hand aligned.
  const close = await api('/api/cash-drawer/close', {
    method: 'POST', body: { closing_balance_actual: 590 }, bearer: bearerB,
  });
  assert.equal(close.status, 200, JSON.stringify(close.json));
  assert.equal(Number(close.json.summary.expected_balance), 600);
  assert.equal(Number(close.json.summary.difference), -10);
  assert.equal(cashInHand(), 590);

  // A can then open a fresh session.
  const reopen = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 590 } });
  assert.equal(reopen.status, 201, JSON.stringify(reopen.json));
  assert.notEqual(Number(reopen.json.session.id), Number(shopSessionId));
  await assertSynced(590, 'after A reopen');
  const close2 = await api('/api/cash-drawer/close', {
    method: 'POST', body: { closing_balance_actual: 590 },
  });
  assert.equal(close2.status, 200, JSON.stringify(close2.json));
  assert.equal(cashInHand(), 590);
});

test('decision 2 healing: legacy multi-open sessions collapse deterministically', async () => {
  const closedBefore = dbq(
    "SELECT GROUP_CONCAT(id || ':' || status || ':' || closing_balance_actual || ':' || difference, ',') FROM (SELECT * FROM cash_drawer_sessions WHERE status='closed' ORDER BY id);");
  // Seed three legacy open sessions: oldest (A, opening 500, +100 in),
  // middle (B, opening 200, -50 out), newest (B, opening 999, no moves).
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  dbq(`INSERT INTO cash_drawer_sessions (user_id, opened_at, status, opening_balance, closing_balance_expected, difference, notes)
       VALUES (${adminId}, '2026-12-10 08:00:00', 'open', 500, 600, 0, 'legacy oldest');`);
  const oldestId = Number(dbq("SELECT MAX(id) FROM cash_drawer_sessions;"));
  dbq(`INSERT INTO cash_drawer_transactions (session_id, user_id, type, amount, reference_type, notes)
       VALUES (${oldestId}, ${adminId}, 'cash_in', 100, 'manual', 'legacy in');`);
  dbq(`INSERT INTO cash_drawer_sessions (user_id, opened_at, status, opening_balance, closing_balance_expected, difference, notes)
       VALUES (${userBId}, '2026-12-11 08:00:00', 'open', 200, 150, 0, 'legacy middle');`);
  const middleId = Number(dbq("SELECT MAX(id) FROM cash_drawer_sessions;"));
  dbq(`INSERT INTO cash_drawer_transactions (session_id, user_id, type, amount, reference_type, notes)
       VALUES (${middleId}, ${userBId}, 'cash_out', 50, 'manual', 'legacy out');`);
  dbq(`INSERT INTO cash_drawer_sessions (user_id, opened_at, status, opening_balance, closing_balance_expected, difference, notes)
       VALUES (${userBId}, '2026-12-12 08:00:00', 'open', 999, 999, 0, 'legacy newest');`);
  const newestId = Number(dbq("SELECT MAX(id) FROM cash_drawer_sessions;"));
  assert.equal(cashInHand(), 590, 'seeded CIH truth');

  // Any drawer access heals: oldest is the shop session, extras auto-close
  // at expected with history retained, shop expected heals to CIH 590
  // (600 - 10 sync row).
  const cur = await api('/api/cash-drawer/current', { bearer: bearerB });
  assert.equal(cur.status, 200, JSON.stringify(cur.json));
  assert.equal(Number(cur.json.session.id), oldestId, 'oldest open session wins');
  assert.equal(Number(dbq("SELECT COUNT(*) FROM cash_drawer_sessions WHERE status='open';")), 1);
  for (const [id, expected] of [[middleId, 150], [newestId, 999]]) {
    const row = dbq(`SELECT status || '|' || closing_balance_actual || '|' || difference FROM cash_drawer_sessions WHERE id=${id};`);
    assert.equal(row, `closed|${expected}|0`, `extra session ${id} auto-closed at expected`);
    assert.match(dbq(`SELECT notes FROM cash_drawer_sessions WHERE id=${id};`), /Auto-closed: one shop-wide/);
  }
  assert.equal(Number(dbq(`SELECT COUNT(*) FROM cash_drawer_transactions WHERE session_id=${middleId};`)), 1,
    'extra session movements retained, not moved or deleted');
  await assertSynced(590, 'after healing', bearerB);
  const closedAfter = dbq(
    `SELECT GROUP_CONCAT(id || ':' || status || ':' || closing_balance_actual || ':' || difference, ',') FROM (SELECT * FROM cash_drawer_sessions WHERE status='closed' AND id NOT IN (${middleId}, ${newestId}) ORDER BY id);`);
  assert.equal(closedAfter, closedBefore, 'previously closed history untouched');

  // Cash keeps flowing into the healed shop session, negative included.
  const sp = await api('/api/payments', {
    method: 'POST', bearer: bearerB,
    body: { party_type: 'supplier', party_id: supplierId, amount: 690, payment_date: '2026-12-12', payment_method: 'cash' },
  });
  assert.equal(sp.status, 201, JSON.stringify(sp.json).slice(0, 400));
  await assertSynced(-100, 'supplier payment into healed shop session', bearerB);
});

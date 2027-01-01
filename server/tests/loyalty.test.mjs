// Loyalty points (2026-12-14): settings/defaults, earn (excluded category
// + controlled), redeem validation (disabled/min/max/value/balance/
// walk-in), money-vs-tender accounting (stored total_receive includes the
// loyalty amount, cash deposits money only), edit reverse+reapply,
// invoice reversal, proportional return clawback/restore, lazy expiry,
// idempotent replay, adjust + report + print lines.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3443;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `loyalty-${process.pid}-`));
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
let adminToken;
let plainToken;
let productId;
let excludedProductId;
let controlledProductId;
let excludedCategoryId;
let walkInId;
let redeemSaleId;
let customerSeq = 0;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
function cashBalance() {
  return Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
}
function balanceOf(customerId) {
  return Number(dbq(`SELECT loyalty_points_balance FROM customers WHERE id=${customerId};`));
}
function makeCustomer(label) {
  customerSeq += 1;
  const name = `TEST LOYALTY ${label} ${customerSeq}`;
  dbq(`INSERT INTO customers (name, phone) VALUES ('${name}','030055500${String(customerSeq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM customers WHERE name='${name}';`));
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* print HTML */ }
  return { status: resp.status, json, text };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
function saleBody(customerId, items, extra = {}) {
  const total = items.reduce((s, i) => s + i.sub_total, 0);
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: total, total, total_receive: total,
    items, ...extra,
  };
}
const line = (pid, qty, price = 100) => ({
  product_id: pid, pack_size: 10, quantity: qty, price, sub_total: qty * price,
});
async function adjust(customerId, points, extra = {}) {
  return api(adminToken, `/api/loyalty/customers/${customerId}/adjust`, {
    method: 'POST', body: { points, reason: 'Test grant', ...extra },
  });
}
async function setLoyalty(patch) {
  const r = await api(adminToken, '/api/settings', { method: 'POST', body: patch });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST LOYALTY CAT');
       INSERT INTO categories (name) VALUES ('TEST LOYALTY EXCLUDED CAT');
       INSERT INTO brands (name) VALUES ('TEST LOYALTY BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST LOYALTY CAT';"));
  excludedCategoryId = Number(dbq("SELECT id FROM categories WHERE name='TEST LOYALTY EXCLUDED CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST LOYALTY BRAND';"));
  walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  const mkProduct = (code, categoryId, narcotic = 'no', schedule = 'otc') => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode, narcotic, drug_schedule)
         VALUES ('${code}','TEST ${code}',10,100000,500,1000,50,100,${categoryId},${brandId},'${code}-BC','${narcotic}','${schedule}');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  productId = mkProduct('LOY-A', catId);
  excludedProductId = mkProduct('LOY-B', excludedCategoryId);
  controlledProductId = mkProduct('LOY-C', catId, 'yes', 'narcotic');
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST LOYALTY PLAIN','loyalty-plain@karobar.test','${adminHash}','active');`);
  adminToken = await login('admin@example.com', 'password');
  plainToken = await login('loyalty-plain@karobar.test', 'password');
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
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

test('disabled by default: no earn, redeem 422, defaults in sale-system', async () => {
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.status, 200);
  assert.equal(sys.json.loyalty_enabled, false);
  assert.equal(sys.json.loyalty_earn_rs_per_point, 100);
  assert.equal(sys.json.loyalty_point_value, 1);
  assert.equal(sys.json.loyalty_expiry_months, 12);
  assert.equal(sys.json.loyalty_min_redeem_points, 100);
  assert.equal(sys.json.loyalty_max_redeem_percent, 50);
  assert.equal(sys.json.loyalty_exclude_controlled, true);
  assert.deepEqual(sys.json.loyalty_excluded_category_ids, []);

  const cust = makeCustomer('DISABLED');
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, [line(productId, 10)]),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  assert.equal(sale.json.loyalty_points_earned, 0);
  assert.equal(balanceOf(cust), 0);

  const redeem = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(productId, 10)], { total_receive: 900, loyalty_redeem_points: 100 }),
  });
  assert.equal(redeem.status, 422, JSON.stringify(redeem.json).slice(0, 300));
  assert.match(redeem.json.message, /not enabled/i);
});

test('settings validation + enable', async () => {
  const bad = await api(adminToken, '/api/settings', {
    method: 'POST', body: { loyalty_max_redeem_percent: 101 },
  });
  assert.equal(bad.status, 422);
  const badCats = await api(adminToken, '/api/settings', {
    method: 'POST', body: { loyalty_excluded_category_ids: ['x'] },
  });
  assert.equal(badCats.status, 422);
  const saved = await setLoyalty({
    loyalty_enabled: 1, loyalty_earn_rs_per_point: 100, loyalty_point_value: 1,
    loyalty_expiry_months: 12, loyalty_min_redeem_points: 100,
    loyalty_max_redeem_percent: 50, loyalty_exclude_controlled: 1,
    loyalty_excluded_category_ids: [excludedCategoryId],
    loyalty_whatsapp_template: 'Hi {customer_name}, balance {points_balance}',
  });
  assert.equal(saved.loyalty_enabled, 1);
  assert.deepEqual(saved.loyalty_excluded_category_ids, [excludedCategoryId]);
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.loyalty_enabled, true);
  assert.deepEqual(sys.json.loyalty_excluded_category_ids, [excludedCategoryId]);
});

test('earn: eligible lines only (excluded category + controlled removed)', async () => {
  const cust = makeCustomer('EARN');
  // 1000 eligible + 500 excluded-category + 500 controlled = 2000 bill, 10 points.
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(productId, 10), line(excludedProductId, 5), line(controlledProductId, 5)]),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  assert.equal(sale.json.loyalty_points_earned, 10);
  assert.equal(balanceOf(cust), 10);
  assert.equal(dbq(`SELECT loyalty_points_earned FROM sale_invoices WHERE id=${sale.json.id};`), '10');
  assert.equal(dbq(`SELECT points_remaining FROM loyalty_points_lots WHERE customer_id=${cust};`), '10');
});

test('adjust: reason required, idempotent key, permission gate', async () => {
  const cust = makeCustomer('ADJUST');
  const noReason = await api(adminToken, `/api/loyalty/customers/${cust}/adjust`, {
    method: 'POST', body: { points: 100 },
  });
  assert.equal(noReason.status, 422);
  const forbidden = await api(plainToken, `/api/loyalty/customers/${cust}/adjust`, {
    method: 'POST', body: { points: 100, reason: 'Nope nope' },
  });
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json).slice(0, 200));
  const first = await adjust(cust, 500, { idempotency_key: 'adj-1' });
  assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 300));
  assert.equal(first.json.balance, 500);
  const replay = await adjust(cust, 500, { idempotency_key: 'adj-1' });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.already_applied, true);
  assert.equal(balanceOf(cust), 500, 'adjust applied once');
  const walkAdjust = await adjust(walkInId, 100);
  assert.equal(walkAdjust.status, 422);
});

test('redeem: stored total_receive includes tender, cash deposits money only', async () => {
  const cust = makeCustomer('REDEEM');
  await adjust(cust, 500);
  const cash0 = cashBalance();
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(productId, 10)], { total_receive: 900, loyalty_redeem_points: 100 }),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  redeemSaleId = sale.json.id;
  assert.equal(sale.json.loyalty_points_redeemed, 100);
  assert.equal(sale.json.loyalty_redeem_amount, 100);
  assert.equal(sale.json.loyalty_points_earned, 10);
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale.json.id};`)), 1000);
  assert.equal(cashBalance(), cash0 + 900, 'only money deposited');
  assert.equal(balanceOf(cust), 410);
  const view = await api(adminToken, `/api/loyalty/customers/${cust}`);
  assert.equal(view.status, 200);
  assert.equal(view.json.balance, 410);
  assert.ok(view.json.ledger.some((l) => l.entry_type === 'redeem' && l.points === -100));
  assert.ok(view.json.ledger.some((l) => l.entry_type === 'earn' && l.points === 10));
});

test('redeem validation: min, max %, value > total, balance, walk-in', async () => {
  const cust = makeCustomer('VALIDATE');
  await adjust(cust, 910);
  const attempt = (extra, items = [line(productId, 10)]) => api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, items, extra),
  });
  const min = await attempt({ total_receive: 950, loyalty_redeem_points: 50 });
  assert.equal(min.status, 422);
  assert.match(min.json.message, /Minimum 100/);
  const max = await attempt({ total_receive: 400, loyalty_redeem_points: 600 });
  assert.equal(max.status, 422);
  assert.match(max.json.message, /limited to 50%/);
  const overTotal = await attempt(
    { total_receive: 0, loyalty_redeem_points: 900 }, [line(productId, 8)]);
  assert.equal(overTotal.status, 422);
  assert.match(overTotal.json.message, /exceeds the bill total/);
  const overBalance = await attempt(
    { total_receive: 4000, loyalty_redeem_points: 1000 }, [line(productId, 50)]);
  assert.equal(overBalance.status, 422);
  assert.match(overBalance.json.message, /910 loyalty points available/);
  assert.equal(balanceOf(cust), 910, 'failed redeems move nothing');

  const walkRedeem = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(walkInId, [line(productId, 10)], { total_receive: 900, loyalty_redeem_points: 100 }),
  });
  assert.equal(walkRedeem.status, 422);
  assert.match(walkRedeem.json.message, /Walk-in/);
  const walkEarn = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(walkInId, [line(productId, 10)]),
  });
  assert.equal(walkEarn.status, 201);
  assert.equal(walkEarn.json.loyalty_points_earned, 0, 'walk-in earns nothing');
});

test('idempotency: replayed create never double earn/redeem', async () => {
  const cust = makeCustomer('IDEM');
  await adjust(cust, 500);
  const body = saleBody(cust, [line(productId, 10)], {
    total_receive: 900, loyalty_redeem_points: 100, idempotency_key: 'loyalty-sale-1',
  });
  const first = await api(adminToken, '/api/sale-invoices', { method: 'POST', body });
  assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 300));
  assert.equal(balanceOf(cust), 410);
  const replay = await api(adminToken, '/api/sale-invoices', { method: 'POST', body });
  assert.equal(replay.status, 200, JSON.stringify(replay.json).slice(0, 300));
  assert.equal(replay.json.id, first.json.id);
  assert.equal(balanceOf(cust), 410, 'replay moved no points');
  assert.equal(dbq(`SELECT COUNT(*) FROM loyalty_points_ledger WHERE sale_invoice_id=${first.json.id} AND entry_type='earn';`), '1');
  assert.equal(dbq(`SELECT COUNT(*) FROM loyalty_points_ledger WHERE sale_invoice_id=${first.json.id} AND entry_type='redeem';`), '1');
  const mismatch = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: { ...body, loyalty_redeem_points: 200, total_receive: 800 },
  });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json).slice(0, 300));
  assert.equal(balanceOf(cust), 410);
});

test('update: reverse + reapply earn/redeem and money', async () => {
  const cust = makeCustomer('UPDATE');
  await adjust(cust, 500);
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(productId, 20)], { total_receive: 1900, loyalty_redeem_points: 100 }),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  assert.equal(balanceOf(cust), 420); // 500 - 100 + 20
  const cash0 = cashBalance();
  const view = await api(adminToken, `/api/sale-invoices/${sale.json.id}`);
  const put = await api(adminToken, `/api/sale-invoices/${sale.json.id}`, {
    method: 'PUT',
    body: saleBody(cust, [line(productId, 10)], {
      posted_number: view.json.posted_number,
      total_receive: 900, loyalty_redeem_points: 100,
    }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 400));
  assert.equal(put.json.loyalty_points_earned, 10);
  assert.equal(put.json.loyalty_points_redeemed, 100);
  assert.equal(balanceOf(cust), 410); // 420 -20 +100 -100 +10
  assert.equal(cashBalance(), cash0 - 1000, 'money leg 1900 -> 900');
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale.json.id};`)), 1000);
});

test('reverse invoice: earn clawed, redeem restored', async () => {
  const cust = makeCustomer('REVERSE');
  await adjust(cust, 500);
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(productId, 10)], { total_receive: 900, loyalty_redeem_points: 100 }),
  });
  assert.equal(sale.status, 201);
  assert.equal(balanceOf(cust), 410);
  const rev = await api(adminToken, `/api/sale-invoices/${sale.json.id}/reverse`, {
    method: 'POST', body: { reason: 'Test reversal' },
  });
  assert.equal(rev.status, 200, JSON.stringify(rev.json).slice(0, 400));
  assert.equal(rev.json.loyalty.earned_reversed, 10);
  assert.equal(rev.json.loyalty.redeemed_restored, 100);
  assert.equal(balanceOf(cust), 500);
});

test('sale return: proportional clawback + redeem restore, twice to full', async () => {
  const cust = makeCustomer('RETURN');
  await adjust(cust, 200);
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(productId, 20)], { total_receive: 1800, loyalty_redeem_points: 200 }),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  assert.equal(balanceOf(cust), 20); // 200 - 200 + 20 earn
  const retBody = {
    customer_id: cust, sale_invoice_id: sale.json.id, date: '2026-12-14',
    settlement_mode: 'cash_refund', payment_method: 'cash',
    items: [{ product_id: productId, unit_return_quantity: 10, unit_sale_price: 100 }],
  };
  const ret1 = await api(adminToken, '/api/sale-returns', { method: 'POST', body: retBody });
  assert.equal(ret1.status, 201, JSON.stringify(ret1.json).slice(0, 400));
  assert.equal(ret1.json.loyalty.clawed_back, 10);
  assert.equal(ret1.json.loyalty.redeem_restored, 100);
  assert.equal(balanceOf(cust), 110);
  const ret2 = await api(adminToken, '/api/sale-returns', { method: 'POST', body: retBody });
  assert.equal(ret2.status, 201, JSON.stringify(ret2.json).slice(0, 400));
  assert.equal(ret2.json.loyalty.clawed_back, 10);
  assert.equal(ret2.json.loyalty.redeem_restored, 100);
  assert.equal(balanceOf(cust), 200, 'full return restores the starting balance');
});

test('credit sale: loyalty counts toward received, remaining is money due', async () => {
  const cust = makeCustomer('CREDIT');
  await adjust(cust, 200);
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(productId, 10)], {
      invoice_type: 'credit', total_receive: 0, loyalty_redeem_points: 100,
    }),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale.json.id};`)), 100);
  const view = await api(adminToken, `/api/sale-invoices/${sale.json.id}`);
  assert.equal(Number(view.json.remaining), 900);
  assert.equal(balanceOf(cust), 110);
});

test('expiry: lazy sweep on balance read, once only', async () => {
  const cust = makeCustomer('EXPIRY');
  await adjust(cust, 150);
  assert.equal(balanceOf(cust), 150);
  dbq(`UPDATE loyalty_points_lots SET expires_at='2020-01-01 00:00:00' WHERE customer_id=${cust};`);
  const view = await api(adminToken, `/api/loyalty/customers/${cust}`);
  assert.equal(view.status, 200);
  assert.equal(view.json.balance, 0);
  assert.ok(view.json.ledger.some((l) => l.entry_type === 'expire' && l.points === -150));
  const again = await api(adminToken, `/api/loyalty/customers/${cust}`);
  assert.equal(again.json.balance, 0);
  assert.equal(dbq(`SELECT COUNT(*) FROM loyalty_points_ledger WHERE customer_id=${cust} AND entry_type='expire';`), '1');
});

test('report: liability, top holders, expiring; print lines', async () => {
  const cust = makeCustomer('REPORT');
  await adjust(cust, 777);
  dbq(`UPDATE loyalty_points_lots SET expires_at=datetime('now','+10 days') WHERE customer_id=${cust};`);
  const report = await api(adminToken, '/api/loyalty/report?expiring_days=30');
  assert.equal(report.status, 200, JSON.stringify(report.json).slice(0, 300));
  assert.equal(report.json.loyalty_enabled, true);
  assert.ok(report.json.liability.points >= 777);
  assert.ok(report.json.liability.value >= 777);
  assert.ok(report.json.top_holders.some((t) => t.id === cust && t.balance === 777));
  assert.ok(report.json.expiring.some((e) => e.customer_id === cust && e.points === 777));
  assert.ok(report.json.expiring_points >= 777);

  const print = await api(adminToken, `/api/sale-invoices/${redeemSaleId}/print?type=thermal`);
  assert.equal(print.status, 200);
  assert.match(print.text, /Points earned/);
  assert.match(print.text, /Points redeemed/);
  assert.match(print.text, /Points balance/);
  assert.match(print.text, /Paid by loyalty points/);
});

test('audit actor events recorded', async () => {
  const actions = dbq(
    "SELECT GROUP_CONCAT(DISTINCT action) FROM actor_events WHERE action LIKE 'loyalty_%';");
  for (const a of ['loyalty_earn', 'loyalty_redeem', 'loyalty_reverse', 'loyalty_return', 'loyalty_adjust', 'loyalty_expire']) {
    assert.ok(actions.includes(a), `${a} in ${actions}`);
  }
});

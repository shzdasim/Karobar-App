// Loyalty stress (2026-12-14): many customers, partial/fractional redeem,
// concurrency double-spend, FIFO expiry, customer-change edit, negative
// adjust, return-reverse, exact ledger/lots/cache/report reconciliation.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3444;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `loyalty-stress-${process.pid}-`));
const DB = path.join(scratch, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratch, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = DB;
process.env.PORT = String(PORT);
process.env.no_proxy = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token; let productId; let controlledId; let seq = 0;
const dbq = (sql) => execFileSync('sqlite3', [DB, sql], { encoding: 'utf8' }).trim();
const bal = (id) => Number(dbq(`SELECT loyalty_points_balance FROM customers WHERE id=${id};`));
const ledger = (id) => Number(dbq(`SELECT COALESCE(SUM(points),0) FROM loyalty_points_ledger WHERE customer_id=${id};`));
const lots = (id) => Number(dbq(`SELECT COALESCE(SUM(points_remaining),0) FROM loyalty_points_lots WHERE customer_id=${id};`));
function cust(label) {
  seq += 1;
  const name = `TEST STRESS ${label} ${seq}`;
  dbq(`INSERT INTO customers (name,phone) VALUES ('${name}','030066600${String(seq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM customers WHERE name='${name}';`));
}
async function api(p, { method = 'GET', body = null } = {}) {
  const h = { Authorization: `Bearer ${token}` };
  if (body) h['Content-Type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method, headers: h, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = {}; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: r.status, json, text };
}
const line = (pid, qty, price = 100) => ({ product_id: pid, pack_size: 10, quantity: qty, price, sub_total: qty * price });
function sale(customerId, items, extra = {}) {
  const total = items.reduce((s, i) => s + i.sub_total, 0);
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: total, total, total_receive: total, items, ...extra,
  };
}
const adjust = (id, points, extra = {}) => api(`/api/loyalty/customers/${id}/adjust`, {
  method: 'POST', body: { points, reason: 'Stress grant', ...extra },
});
async function settings(patch) {
  const r = await api('/api/settings', { method: 'POST', body: patch });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
}
function reconcile(id, label) {
  assert.equal(bal(id), ledger(id), `${label}: cache=ledger`);
  // Lots can exceed ledger only when balance is negative (clawback debt);
  // otherwise open lots must equal the spendable balance exactly.
  if (ledger(id) >= 0) assert.equal(lots(id), ledger(id), `${label}: lots=ledger`);
}

before(async () => {
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env: process.env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env: process.env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/system/version`)).ok) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  dbq(`INSERT INTO categories (name) VALUES ('TEST STRESS CAT');
       INSERT INTO brands (name) VALUES ('TEST STRESS BRAND');
       INSERT OR IGNORE INTO customers (name,phone) VALUES ('Walk-In Customer','03000000000');`);
  const cat = Number(dbq("SELECT id FROM categories WHERE name='TEST STRESS CAT';"));
  const brand = Number(dbq("SELECT id FROM brands WHERE name='TEST STRESS BRAND';"));
  const mk = (code, narcotic, schedule) => {
    dbq(`INSERT INTO products (product_code,name,pack_size,quantity,pack_purchase_price,pack_sale_price,unit_purchase_price,unit_sale_price,category_id,brand_id,barcode,narcotic,drug_schedule)
         VALUES ('${code}','TEST ${code}',10,1000000,500,1000,50,100,${cat},${brand},'${code}-BC','${narcotic}','${schedule}');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  productId = mk('STR-A', 'no', 'otc');
  controlledId = mk('STR-C', 'yes', 'narcotic');
  dbq("UPDATE accounts SET current_balance=10000000, opening_balance=10000000 WHERE type='cash' AND is_default=1;");
  const login = await fetch(`http://127.0.0.1:${PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  token = (await login.json()).token;
  assert.ok(token);
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 10000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  await settings({
    loyalty_enabled: 1, loyalty_earn_rs_per_point: 100, loyalty_point_value: 1,
    loyalty_expiry_months: 12, loyalty_min_redeem_points: 100,
    loyalty_max_redeem_percent: 50, loyalty_exclude_controlled: 1,
    loyalty_excluded_category_ids: [],
  });
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { (await import('../src/services/bookerWatcher.js')).stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('25 customers earn + partial redeem, all reconcile', async () => {
  for (let i = 0; i < 25; i += 1) {
    const c = cust(`BULK${i}`);
    await adjust(c, 300);
    const r = await api('/api/sale-invoices', {
      method: 'POST',
      body: sale(c, [line(productId, 20)], { total_receive: 1850, loyalty_redeem_points: 150 }),
    });
    assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 200));
    assert.equal(bal(c), 170); // 300-150+20
    reconcile(c, `bulk${i}`);
  }
});

test('concurrent redeems cannot double-spend one balance', async () => {
  const c = cust('CONCURRENT');
  await adjust(c, 500);
  const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) => api('/api/sale-invoices', {
    method: 'POST',
    body: sale(c, [line(productId, 20)], {
      total_receive: 1900, loyalty_redeem_points: 100, idempotency_key: `conc-${i}`,
    }),
  })));
  const ok = attempts.filter((r) => r.status === 201);
  const rejected = attempts.filter((r) => r.status === 422);
  // Each success earns 20, so a 6th redeem is legitimately funded
  // (500-600+120=20); the remaining 4 must reject, never overdraw.
  assert.equal(ok.length, 6, `statuses ${attempts.map((r) => r.status).join(',')}`);
  assert.equal(rejected.length, 4);
  assert.equal(bal(c), 20);
  reconcile(c, 'concurrent');
});

test('fractional point value + partial redeem money exact', async () => {
  await settings({ loyalty_point_value: 2.5, loyalty_min_redeem_points: 10 });
  const c = cust('FRACTION');
  await adjust(c, 200);
  const cash0 = Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1;"));
  // Bill 1000, redeem 101 pts = Rs252.50 (<=50%), money 747.50, earn 10.
  const r = await api('/api/sale-invoices', {
    method: 'POST',
    body: sale(c, [line(productId, 10)], { total_receive: 747.5, loyalty_redeem_points: 101 }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 300));
  assert.equal(r.json.loyalty_redeem_amount, 252.5);
  assert.equal(bal(c), 109);
  const cash1 = Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1;"));
  assert.equal(Math.round((cash1 - cash0) * 100) / 100, 747.5);
  reconcile(c, 'fraction');
  await settings({ loyalty_point_value: 1, loyalty_min_redeem_points: 100 });
});

test('FIFO expiry: oldest lot consumed first, remainder expires once', async () => {
  const c = cust('FIFO');
  await adjust(c, 100);
  await adjust(c, 100);
  const lotIds = dbq(`SELECT GROUP_CONCAT(id) FROM (SELECT id FROM loyalty_points_lots WHERE customer_id=${c} ORDER BY id);`).split(',').map(Number);
  dbq(`UPDATE loyalty_points_lots SET expires_at='2027-01-01 00:00:00' WHERE id=${lotIds[0]};`);
  dbq(`UPDATE loyalty_points_lots SET expires_at='2028-01-01 00:00:00' WHERE id=${lotIds[1]};`);
  const r = await api('/api/sale-invoices', {
    method: 'POST',
    body: sale(c, [line(productId, 20)], { total_receive: 1900, loyalty_redeem_points: 100 }),
  });
  assert.equal(r.status, 201);
  assert.equal(dbq(`SELECT points_remaining FROM loyalty_points_lots WHERE id=${lotIds[0]};`), '0', 'oldest consumed');
  assert.equal(dbq(`SELECT points_remaining FROM loyalty_points_lots WHERE id=${lotIds[1]};`), '100');
  dbq(`UPDATE loyalty_points_lots SET expires_at='2020-01-01 00:00:00' WHERE id=${lotIds[1]};`);
  const view = await api(`/api/loyalty/customers/${c}`);
  assert.equal(view.json.balance, 20); // only the 20 earned remain
  reconcile(c, 'fifo');
});

test('edit changing customer moves earn/redeem to new customer', async () => {
  const a = cust('EDIT-A'); const b = cust('EDIT-B');
  await adjust(a, 500); await adjust(b, 500);
  const r = await api('/api/sale-invoices', {
    method: 'POST',
    body: sale(a, [line(productId, 20)], { total_receive: 1900, loyalty_redeem_points: 100 }),
  });
  assert.equal(r.status, 201);
  assert.equal(bal(a), 420);
  const view = await api(`/api/sale-invoices/${r.json.id}`);
  const put = await api(`/api/sale-invoices/${r.json.id}`, {
    method: 'PUT',
    body: sale(b, [line(productId, 20)], {
      posted_number: view.json.posted_number, total_receive: 1900, loyalty_redeem_points: 100,
    }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 300));
  assert.equal(bal(a), 500, 'old customer restored');
  assert.equal(bal(b), 420, 'new customer charged/earned');
  reconcile(a, 'edit-a'); reconcile(b, 'edit-b');
});

test('manual negative adjust cannot go below zero; zero/fraction rejected', async () => {
  const c = cust('NEGATIVE');
  await adjust(c, 150);
  const tooMuch = await adjust(c, -200);
  assert.equal(tooMuch.status, 422, JSON.stringify(tooMuch.json).slice(0, 200));
  assert.equal(bal(c), 150);
  const ok = await adjust(c, -50);
  assert.equal(ok.status, 201);
  assert.equal(bal(c), 100);
  assert.equal((await adjust(c, 0)).status, 422);
  assert.equal((await adjust(c, 10.5)).status, 422);
  reconcile(c, 'negative');
});

test('return then reverse return restores loyalty exactly', async () => {
  const c = cust('RETREV');
  await adjust(c, 200);
  const r = await api('/api/sale-invoices', {
    method: 'POST',
    body: sale(c, [line(productId, 20)], { total_receive: 1800, loyalty_redeem_points: 200 }),
  });
  assert.equal(r.status, 201);
  assert.equal(bal(c), 20);
  const ret = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: c, sale_invoice_id: r.json.id, date: '2026-12-14',
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 20, unit_sale_price: 100 }],
    },
  });
  assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 300));
  assert.equal(bal(c), 200);
  const rev = await api(`/api/sale-returns/${ret.json.id}`, { method: 'DELETE' });
  assert.equal(rev.status, 200, JSON.stringify(rev.json).slice(0, 300));
  assert.equal(bal(c), 20, 'return reversal re-applies clawback/restore reversal');
  reconcile(c, 'retrev');
});

test('controlled-only bill earns zero; wholesale earns', async () => {
  const c = cust('CONTROLLED');
  const r = await api('/api/sale-invoices', {
    method: 'POST', body: sale(c, [line(controlledId, 20)]),
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.loyalty_points_earned, 0);
  const w = await api('/api/sale-invoices', {
    method: 'POST',
    body: { ...sale(c, [line(productId, 30)]), sale_type: 'wholesale' },
  });
  assert.equal(w.status, 201, JSON.stringify(w.json).slice(0, 200));
  assert.equal(w.json.loyalty_points_earned, 30);
  assert.equal(bal(c), 30);
  reconcile(c, 'controlled');
});

test('report liability reconciles ledger, lots and cache globally', async () => {
  const report = await api('/api/loyalty/report?expiring_days=3650');
  assert.equal(report.status, 200);
  const ledgerTotal = Number(dbq(
    `SELECT COALESCE(SUM(points),0) FROM loyalty_points_ledger l
      JOIN customers c ON c.id=l.customer_id WHERE c.name LIKE 'TEST STRESS%';`));
  const cacheTotal = Number(dbq(
    "SELECT COALESCE(SUM(loyalty_points_balance),0) FROM customers WHERE name LIKE 'TEST STRESS%';"));
  const lotsTotal = Number(dbq(
    `SELECT COALESCE(SUM(points_remaining),0) FROM loyalty_points_lots l
      JOIN customers c ON c.id=l.customer_id WHERE c.name LIKE 'TEST STRESS%';`));
  assert.equal(cacheTotal, ledgerTotal, 'cache=ledger');
  assert.equal(lotsTotal, ledgerTotal, 'lots=ledger');
  assert.equal(report.json.liability.points, ledgerTotal, 'report=ledger');
  assert.equal(report.json.liability.value, ledgerTotal * 1, 'value at Rs1/pt');
  const topSum = report.json.top_holders.reduce((s, t) => s + t.balance, 0);
  assert.ok(topSum <= ledgerTotal);
});

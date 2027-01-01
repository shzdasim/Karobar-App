// FULL-test FIX phase (2026-12-27): E-B1 Urdu print on the real
// signed print route, E-B2 read-only wholesale edit/delete, E-B3
// period-enforce bypasses + policy weakening PIN, E-B4 future close,
// D-1 negative day-close, F-1 import all-or-nothing, B plain
// wholesale free + unlinked return cap, A-05 seed permissions,
// seed re-run password safety, unlock PIN rate limit.
// Scratch SQLite; only rows this test enters.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3490;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `fullfix-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_BACKUP_DIR = path.join(scratchDir, 'backups');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const urduPrintHtml = require('../src/services/urduPrintHtml.js');
const m4 = require('../src/services/distributionModule4.js');

const pad = (x) => String(x).padStart(2, '0');
const now = new Date();
const TODAY = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const prev = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 15));
const PREV_PERIOD = `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}`;
const PREV_DAY = `${PREV_PERIOD}-15`;
const future = new Date(Date.UTC(now.getFullYear(), now.getMonth() + 1, 1));
const FUTURE_PERIOD = `${future.getUTCFullYear()}-${pad(future.getUTCMonth() + 1)}`;

let server; let agent; let adminToken; let adminId;
let customerId; let supplierId; let productId; let catId; let brandId;
let wholesaleId; let retailId; let retailDeleteId; let cashAccountId;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
function dbNum(sql) { return Number(dbq(sql) || 0); }
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* html/binary */ }
  return { status: resp.status, json, text };
}
function saleBody(saleType, qty = 10, extra = {}) {
  const retail = saleType === 'retail';
  const price = retail ? 100 : 80;
  return {
    invoice_type: retail ? 'debit' : 'credit', sale_type: saleType,
    wholesale_type: 'unit', customer_id: customerId, date: TODAY,
    payment_method: 'cash', gross_amount: qty * price, total: qty * price,
    total_receive: retail ? qty * price : 0,
    items: [{
      product_id: productId, batch_number: 'FIX-B1', pack_size: 10,
      quantity: qty, price, item_discount_percentage: 0, sub_total: qty * price,
    }],
    ...extra,
  };
}
function productBody(quantity) {
  return {
    product_code: 'FIX-A', name: 'FIX PRODUCT A', pack_size: 10, quantity,
    pack_purchase_price: 500, pack_sale_price: 1000, unit_purchase_price: 50,
    unit_sale_price: 100, whole_sale_pack_price: 800, whole_sale_unit_price: 80,
    category_id: catId, brand_id: brandId, supplier_id: supplierId,
    barcode: 'FIX-A-BC', narcotic: 'no',
  };
}

test('pure: urdu renderer RTL + totals, lang normalize, unlock rate limit', () => {
  assert.equal(urduPrintHtml.normalizePrintLang('urdu'), 'ur');
  assert.equal(urduPrintHtml.normalizePrintLang('both'), 'both');
  assert.equal(urduPrintHtml.normalizePrintLang('english'), 'en');
  assert.equal(urduPrintHtml.normalizePrintLang('banana'), null);
  const html = urduPrintHtml.urduInvoicePrintHtml({
    shop: { name: 'My Shop' },
    customer: { name: 'Cust', urdu_name: 'گاہک', town_name: 'Town X', salesman_name: 'Sales Y' },
    invoice: { posted_number: 'WS-1', date: TODAY },
    items: [{ product_name: 'Prod A', batch_number: 'B1', quantity: 10, bonus: 2, price: 80, sub_total: 800 }],
    totals: {
      gross_amount: 800, discount: 0, tax_amount: 0, total: 800,
      received: 0, previous_balance: 200, show_previous_balance: true, to_collect: 1000,
    },
  }, { language: 'both', paper: 'a4' });
  assert.match(html, /dir="rtl"/);
  assert.match(html, /فروخت کا بل/);
  assert.match(html, /Sale Invoice/);
  assert.match(html, /وصول کرنا ہے/);
  assert.match(html, /Rs 800\.00/);
  assert.match(html, /Rs 1,000\.00/);
  assert.match(html, /Town X/);
  // Unlock PIN rate limit: 5 fails lock, success clears.
  for (let i = 0; i < 5; i++) m4.recordUnlockPinResult(424242, false);
  assert.equal(m4.unlockPinLocked(424242), true);
  m4.recordUnlockPinResult(424242, true);
  assert.equal(m4.unlockPinLocked(424242), false);
});

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await api(null, '/api/login', {
    method: 'POST', body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, login.text);
  adminToken = login.json.token;
  adminId = dbNum("SELECT id FROM users WHERE email='admin@example.com';");
  dbq(`UPDATE settings SET store_name='Fix Test Shop', business_mode='both',
       sale_system='retail_wholesale', distribution_grandfathered=0 WHERE id=1;`);
  dbq(`INSERT INTO categories (name) VALUES ('FIX CAT');
       INSERT INTO brands (name) VALUES ('FIX BRAND');
       INSERT INTO suppliers (name) VALUES ('FIX SUPPLIER');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  catId = dbNum("SELECT id FROM categories WHERE name='FIX CAT';");
  brandId = dbNum("SELECT id FROM brands WHERE name='FIX BRAND';");
  supplierId = dbNum("SELECT id FROM suppliers WHERE name='FIX SUPPLIER';");
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('FIX-A','FIX PRODUCT A',10,10000,500,1000,50,100,800,80,${catId},${brandId},'FIX-A-BC');`);
  productId = dbNum("SELECT id FROM products WHERE product_code='FIX-A';");
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_purchase_price)
       VALUES (${productId},'FIX-B1','2030-01-01',10000,50);`);
  const cust = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: { name: 'Fix Pharmacy', phone: '03002220002', credit_limit: 100000, credit_days: 30 },
  });
  assert.equal(cust.status, 201, cust.text);
  customerId = cust.json.id || cust.json.customer?.id;
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  cashAccountId = dbNum("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;");
  const open = await api(adminToken, '/api/cash-drawer/open', {
    method: 'POST', body: { opening_balance: 100000 },
  });
  assert.equal(open.status, 201, open.text);
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('B: plain wholesale free toggle/channel; Distribution API still paid-gated', async () => {
  let r = await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'retail' } });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'retail_wholesale' } });
  assert.equal(r.status, 200, `back to retail+wholesale free: ${r.text}`);
  r = await api(adminToken, '/api/settings', { method: 'POST', body: { business_mode: 'retail' } });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/settings', { method: 'POST', body: { business_mode: 'both' } });
  assert.equal(r.status, 200, `mode both free: ${r.text}`);
  // Distribution modules/API remain paid-gated for a non-buyer.
  r = await api(adminToken, '/api/distribution/towns');
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'distribution_addon_required');
  r = await api(adminToken, '/api/distribution/claims');
  assert.equal(r.status, 403, r.text);
  // Wholesale + retail channels both post.
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('wholesale') });
  assert.equal(r.status, 201, r.text);
  wholesaleId = r.json.id;
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('retail') });
  assert.equal(r.status, 201, r.text);
  retailId = r.json.id;
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('retail', 1) });
  assert.equal(r.status, 201, r.text);
  retailDeleteId = r.json.id;
});

test('E-B1: signed print URL honours lang=urdu|both|english, totals identical', async () => {
  dbq(`UPDATE customers SET urdu_name='فکس فارمیسی' WHERE id=${customerId};`);
  dbq(`UPDATE sale_invoices SET distribution_town_name='Fix Town', distribution_salesman_name='Fix Salesman' WHERE id=${wholesaleId};`);
  const mint = await api(adminToken, `/api/sale-invoices/${wholesaleId}/print-url?lang=urdu`);
  assert.equal(mint.status, 200, mint.text);
  assert.match(mint.json.url, /lang=urdu/);
  const fetchUrl = async (url) => {
    const resp = await fetch(url);
    return { status: resp.status, text: await resp.text() };
  };
  const urdu = await fetchUrl(mint.json.url);
  assert.equal(urdu.status, 200);
  assert.match(urdu.text, /dir="rtl"/);
  assert.match(urdu.text, /فروخت کا بل/);
  assert.match(urdu.text, /وصول کرنا ہے/);
  assert.match(urdu.text, /فکس فارمیسی/);
  assert.match(urdu.text, /Fix Town/);
  assert.match(urdu.text, /Fix Salesman/);
  assert.match(urdu.text, /Rs 800\.00/);
  const both = await fetchUrl(mint.json.url.replace('lang=urdu', 'lang=both'));
  assert.match(both.text, /فروخت کا بل/);
  assert.match(both.text, /Sale Invoice/);
  assert.match(both.text, /Rs 800\.00/);
  const english = await fetchUrl(mint.json.url.replace('lang=urdu', 'lang=english'));
  assert.doesNotMatch(english.text, /فروخت کا بل/);
  assert.match(english.text, /800/);
  assert.notEqual(urdu.text, english.text);
});

test('F-1: import all-or-nothing aborts and stats are correct', async () => {
  const rows = [{ name: 'Fix Import Supplier' }, { name: '' }];
  let r = await api(adminToken, '/api/suppliers/import/validate', { method: 'POST', body: { rows } });
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.invalid, 1);
  assert.equal(r.json.valid, 1);
  r = await api(adminToken, '/api/suppliers/import/commit', {
    method: 'POST', body: { rows, insert_valid_only: false },
  });
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.stats.invalid, 1);
  assert.equal(r.json.stats.committed, 0);
  assert.equal(dbNum("SELECT COUNT(*) FROM suppliers WHERE name='Fix Import Supplier';"), 0);
  r = await api(adminToken, '/api/suppliers/import/commit', {
    method: 'POST', body: { rows, insert_valid_only: true },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.stats.invalid, 1);
  assert.equal(r.json.stats.committed, 1);
  assert.equal(dbNum("SELECT COUNT(*) FROM suppliers WHERE name='Fix Import Supplier';"), 1);
});

test('D-1: day-close negative counted cash rejected', async () => {
  const r = await api(adminToken, '/api/distribution/books/close', {
    method: 'POST',
    body: {
      date: TODAY, account_id: cashAccountId, counted_amount: -500,
      post_difference: true, note: 'negative probe',
    },
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.text, /Counted cash cannot be less than 0/);
});

test('B: unlinked returns need reason and are capped to net history', async () => {
  // Customer bought 10 wholesale + 10 + 1 retail = 21 units.
  let r = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerId, date: TODAY, settlement_mode: 'credit_note',
      items: [{ product_id: productId, unit_return_quantity: 200, unit_sale_price: 100 }],
    },
  });
  assert.equal(r.status, 422, `no reason: ${r.text}`);
  r = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerId, date: TODAY, settlement_mode: 'credit_note',
      remarks: 'Customer brought back without bill',
      items: [{ product_id: productId, unit_return_quantity: 200, unit_sale_price: 100 }],
    },
  });
  assert.equal(r.status, 422, `over cap: ${r.text}`);
  assert.match(r.text, /Only 21 unit/);
  r = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerId, date: TODAY, settlement_mode: 'credit_note',
      remarks: 'Customer brought back without bill',
      items: [{ product_id: productId, unit_return_quantity: 5, unit_sale_price: 100 }],
    },
  });
  assert.equal(r.status, 201, r.text);
  // Purchase side: buy 100, unlinked return over cap blocked, within cap ok.
  r = await api(adminToken, '/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierId, invoice_type: 'credit', payment_method: 'cash',
      posted_date: TODAY, invoice_number: 'FIX-PI-1', invoice_amount: 5000,
      total_amount: 5000, total_paid: 0,
      items: [{
        product_id: productId, pack_size: 10, pack_quantity: 10, unit_quantity: 100,
        pack_purchase_price: 500, unit_purchase_price: 50, sub_total: 5000,
        pack_sale_price: 1000, unit_sale_price: 100, margin: 50, avg_price: 50, quantity: 100,
      }],
    },
  });
  assert.equal(r.status, 201, r.text);
  r = await api(adminToken, '/api/purchase-returns', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: TODAY, remarks: 'Damaged, no bill copy',
      items: [{ product_id: productId, return_unit_quantity: 200, unit_purchase_price: 50, pack_size: 10 }],
    },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/purchase-returns', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: TODAY, remarks: 'Damaged, no bill copy',
      items: [{ product_id: productId, return_unit_quantity: 5, unit_purchase_price: 50, pack_size: 10 }],
    },
  });
  assert.equal(r.status, 201, r.text);
});

test('E-B2: expired trial read-only blocks wholesale edit/delete/reverse/meta; retail + collect/export/view allowed', async () => {
  let r = await api(adminToken, '/api/distribution/module5/trial/start', {
    method: 'POST', body: { business_mode: 'both' },
  });
  assert.equal(r.status, 201, r.text);
  // Trial bill, then expire the trial.
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('wholesale') });
  assert.equal(r.status, 201, r.text);
  const trialWholesaleId = r.json.id;
  dbq(`UPDATE settings SET distribution_trial_ends_at='${new Date(Date.now() - 86400000).toISOString()}' WHERE id=1;`);
  // New wholesale blocked (existing), edit/delete/reverse/meta blocked (fix).
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('wholesale', 1) });
  assert.equal(r.status, 403, r.text);
  r = await api(adminToken, `/api/sale-invoices/${trialWholesaleId}`, {
    method: 'PUT', body: saleBody('wholesale', 99),
  });
  assert.equal(r.status, 403, `wholesale edit: ${r.text}`);
  assert.equal(r.json.code, 'distribution_read_only');
  r = await api(adminToken, `/api/sale-invoices/${trialWholesaleId}`, { method: 'DELETE' });
  assert.equal(r.status, 403, `wholesale delete: ${r.text}`);
  r = await api(adminToken, `/api/sale-invoices/${trialWholesaleId}/reverse`, {
    method: 'POST', body: { reason: 'probe reverse' },
  });
  assert.equal(r.status, 403, `wholesale reverse: ${r.text}`);
  r = await api(adminToken, `/api/sale-invoices/${trialWholesaleId}/meta`, {
    method: 'PUT', body: { doctor_name: 'Probe' },
  });
  assert.equal(r.status, 403, `wholesale meta: ${r.text}`);
  // Retail edit + delete unaffected.
  r = await api(adminToken, `/api/sale-invoices/${retailId}`, {
    method: 'PUT',
    body: { ...saleBody('retail', 9), posted_number: dbq(`SELECT posted_number FROM sale_invoices WHERE id=${retailId};`) },
  });
  assert.equal(r.status, 200, `retail edit: ${r.text}`);
  r = await api(adminToken, `/api/sale-invoices/${retailDeleteId}`, { method: 'DELETE' });
  assert.equal(r.status, 200, `retail delete: ${r.text}`);
  // View / collect / export allowed in read-only.
  r = await api(adminToken, '/api/distribution/towns');
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/distribution/recovery/collect', {
    method: 'POST',
    body: {
      customer_id: customerId, amount: 100, date: TODAY, method: 'cash',
      allocation_mode: 'oldest_first',
    },
  });
  assert.equal(r.status, 201, `collect: ${r.text}`);
  r = await api(adminToken, '/api/distribution/module5/export');
  assert.equal(r.status, 200, r.text);
  // Restore entitlement for period tests.
  dbq('UPDATE settings SET distribution_grandfathered=1 WHERE id=1;');
});

test('E-B3/E-B4: period enforce bypasses blocked; future close blocked; policy weakening needs PIN+reason+audit', async () => {
  const bcrypt = require('bcryptjs');
  dbq(`INSERT INTO operator_pins (owner_type, owner_id, module, pin_hash)
       VALUES ('user', ${adminId}, 'period_unlock', '${bcrypt.hashSync('2468', 10)}');`);
  dbq(`INSERT INTO backup_logs (filename, type, size, path, status, created_at)
       VALUES ('fix-backup.zip', 'full', 12345, '/tmp/fix-backup.zip', 'completed', '${TODAY} 01:00:00');`);
  let r = await api(adminToken, `/api/distribution/periods/${FUTURE_PERIOD}/close`, {
    method: 'POST', body: { confirm_text: 'CLOSE', password: 'password' },
  });
  assert.equal(r.status, 422, `future close: ${r.text}`);
  assert.match(r.text, /future month cannot be closed/i);
  r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/close`, {
    method: 'POST', body: { confirm_text: 'CLOSE', password: 'password' },
  });
  assert.equal(r.status, 200, `close prev: ${r.text}`);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_period_lock_policy: 'enforce' },
  });
  assert.equal(r.status, 200, r.text);

  const qtyBefore = dbNum(`SELECT quantity FROM products WHERE id=${productId};`);
  r = await api(adminToken, `/api/products/${productId}`, {
    method: 'PUT', body: productBody(qtyBefore + 777),
  });
  assert.equal(r.status, 423, `product qty edit: ${r.text}`);
  r = await api(adminToken, '/api/accounts', {
    method: 'POST', body: { name: 'Fix Bank', type: 'bank', opening_balance: 55555 },
  });
  assert.equal(r.status, 423, `account opening: ${r.text}`);
  r = await api(adminToken, '/api/accounts', {
    method: 'POST', body: { name: 'Fix Bank Zero', type: 'bank', opening_balance: 0 },
  });
  assert.equal(r.status, 201, `account zero opening allowed: ${r.text}`);
  // Company for claim/scheme (grandfathered, API allowed).
  r = await api(adminToken, '/api/distribution/companies', {
    method: 'POST', body: { name: 'Fix Principal Co', default_supplier_id: supplierId },
  });
  assert.equal(r.status, 201, r.text);
  const companyId = r.json.id;
  r = await api(adminToken, '/api/distribution/claims', {
    method: 'POST',
    body: {
      company_id: companyId, claim_type: 'Expiry', claim_date: PREV_DAY,
      items: [{ product_id: productId, quantity: 1, rate: 50, claim_percent: 100 }],
    },
  });
  assert.equal(r.status, 423, `backdated claim: ${r.text}`);
  r = await api(adminToken, '/api/distribution/schemes', {
    method: 'POST',
    body: {
      name: 'Fix Scheme', company_id: companyId, applies_scope: 'product',
      applies_id: productId, kind: 'bonus', buy_qty: 10, get_qty: 2,
      valid_from: PREV_DAY, valid_to: PREV_DAY,
    },
  });
  assert.equal(r.status, 423, `backdated scheme: ${r.text}`);
  r = await api(adminToken, '/api/hr/payroll-runs/generate', {
    method: 'POST', body: { period_month: PREV_PERIOD },
  });
  assert.equal(r.status, 423, `payroll generate locked month: ${r.text}`);
  r = await api(adminToken, '/api/settings/sqlite-import/commit', {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 423, `sqlite import commit: ${r.text}`);

  // Policy weakening: no PIN -> 422, wrong PIN -> 422, PIN+reason -> 200 + audit.
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_period_lock_policy: 'off' },
  });
  assert.equal(r.status, 422, `weaken no pin: ${r.text}`);
  assert.equal(r.json.code, 'manager_pin_required');
  r = await api(adminToken, '/api/settings', {
    method: 'POST',
    body: {
      distribution_period_lock_policy: 'off',
      period_lock_policy_pin: '9999', period_lock_policy_reason: 'probe',
    },
  });
  assert.equal(r.status, 422, `weaken wrong pin: ${r.text}`);
  r = await api(adminToken, '/api/settings', {
    method: 'POST',
    body: {
      distribution_period_lock_policy: 'warn',
      period_lock_policy_pin: '2468', period_lock_policy_reason: 'Fix test warn',
    },
  });
  assert.equal(r.status, 200, `weaken with pin: ${r.text}`);
  assert.equal(dbNum(
    "SELECT COUNT(*) FROM distribution_period_events WHERE event='lock_policy_weakened';"), 1);
  // Warn: quantity edit needs confirm, then audited.
  r = await api(adminToken, `/api/products/${productId}`, {
    method: 'PUT', body: productBody(qtyBefore + 1),
  });
  assert.equal(r.status, 409, `warn no confirm: ${r.text}`);
  r = await api(adminToken, `/api/products/${productId}`, {
    method: 'PUT', body: { ...productBody(qtyBefore + 1), period_lock_confirm: true },
  });
  assert.equal(r.status, 200, `warn confirmed: ${r.text}`);
  r = await api(adminToken, '/api/settings', {
    method: 'POST',
    body: {
      distribution_period_lock_policy: 'off',
      period_lock_policy_pin: '2468', period_lock_policy_reason: 'Fix test done',
    },
  });
  assert.equal(r.status, 200, r.text);
});

test('A-05 + seed: new perms seeded once, no duplicate, re-run keeps admin password', async () => {
  for (const perm of ['brand.import', 'category.import', 'customer.import',
    'product.import', 'supplier.create', 'supplier.update',
    'storage-location.create', 'expense-category.create']) {
    assert.equal(dbNum(`SELECT COUNT(*) FROM permissions WHERE name='${perm}';`), 1, perm);
  }
  assert.equal(dbNum("SELECT COUNT(*) FROM permissions WHERE name='system.view';"), 1);
  const marker = require('bcryptjs').hashSync('owner-secret', 10);
  dbq(`UPDATE users SET password='${marker}' WHERE id=${adminId};`);
  execFileSync('node', ['server/src/seed.js'], {
    cwd: REPO_ROOT, env: { ...process.env }, stdio: 'pipe',
  });
  assert.equal(dbq(`SELECT password FROM users WHERE id=${adminId};`), marker);
});

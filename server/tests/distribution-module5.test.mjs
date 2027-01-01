// Distribution Module 5 (2026-12-27): licence add-on packaging,
// 30-day start-empty trial (own data only, never sample data),
// expiry warnings 30/7/1, 7-day grace then read-only (retail +
// collect dues + export always allowed, data never deleted),
// key accept/reject (wrong/expired/other-shop), grandfathering,
// non-buyer menus/API blocked, wizard skip/save/resume, help
// EN/Urdu search, go-live, export identity trial->buy.
// Scratch SQLite; the only data rows are ones this test enters as
// the "customer's own data" through the API.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3900;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `dist5-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_BACKUP_DIR = path.join(scratchDir, 'backups');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

// Test-only signing keypair: the verifier accepts LICENSE_PUBLIC_KEY_B64U.
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const spki = publicKey.export({ format: 'der', type: 'spki' });
process.env.LICENSE_PUBLIC_KEY_B64U = spki.subarray(spki.length - 32).toString('base64url');

const require = createRequire(import.meta.url);
const m5 = require('../src/services/distributionModule5.js');

const DAY = 86400000;
const nowSec = () => Math.floor(Date.now() / 1000);
function signKey(payload) {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const sig = crypto.sign(null, bytes, privateKey);
  return `KRBL.${sig.toString('base64url')}.${bytes.toString('base64url')}`;
}
function addonPayload(extra = {}) {
  return {
    iss: 'Karobar', sub: 'KarobarApp', tier: 'platinum', seats: 3,
    modules: ['distribution'], bookers: 2,
    shop_name: 'M5 Test Shop', exp: nowSec() + 365 * 86400, ...extra,
  };
}

// ---------- pure state machine ----------
test('pure: warning boundaries 30/7/1 inclusive, 31 quiet', () => {
  assert.equal(m5.warningLevel(31), null);
  assert.equal(m5.warningLevel(30), 30);
  assert.equal(m5.warningLevel(8), 30);
  assert.equal(m5.warningLevel(7), 7);
  assert.equal(m5.warningLevel(2), 7);
  assert.equal(m5.warningLevel(1), 1);
  assert.equal(m5.warningLevel(0), 1);
  assert.equal(m5.warningLevel(-1), null);
});

test('pure: addonState matrix (active/grace/read-only/trial/grandfathered/non-buyer)', () => {
  const t0 = Date.UTC(2027, 0, 1);
  const payload = { tier: 'platinum', modules: ['distribution'], bookers: 2, seats: 3, exp: t0 / 1000 };
  const at = (ms, extra = {}) => m5.addonState({
    licencePayload: payload, licenceStatus: 'valid', nowMs: ms, ...extra,
  });
  assert.equal(at(t0 - 30 * DAY).warning_level, 30);
  assert.equal(at(t0 - 7 * DAY).warning_level, 7);
  assert.equal(at(t0 - 1 * DAY).warning_level, 1);
  assert.equal(at(t0 - 31 * DAY).warning_level, null);
  assert.equal(at(t0 - DAY).status, 'active');
  const grace = m5.addonState({ licencePayload: payload, licenceStatus: 'expired', nowMs: t0 + 3 * DAY });
  assert.equal(grace.status, 'grace');
  assert.equal(grace.can_write, true);
  assert.equal(m5.addonState({ licencePayload: payload, licenceStatus: 'expired', nowMs: t0 + 7 * DAY }).status, 'grace');
  const ro = m5.addonState({ licencePayload: payload, licenceStatus: 'expired', nowMs: t0 + 7 * DAY + 1 });
  assert.equal(ro.status, 'read_only');
  assert.equal(ro.can_write, false);
  assert.equal(ro.can_view, true);
  assert.equal(ro.retail_allowed, true);
  assert.equal(ro.collect_dues_allowed, true);
  assert.equal(ro.export_allowed, true);
  assert.equal(ro.data_deleted, false);
  assert.equal(ro.bookers_included, 2);
  assert.equal(ro.seats, 3);
  const trial = m5.addonState({
    trialStartedAt: new Date(t0).toISOString(),
    trialEndsAt: new Date(t0 + 30 * DAY).toISOString(), nowMs: t0 + 5 * DAY,
  });
  assert.equal(trial.status, 'trial');
  assert.equal(trial.trial.day, 6);
  assert.equal(trial.can_write, true);
  const trialRo = m5.addonState({
    trialStartedAt: new Date(t0).toISOString(),
    trialEndsAt: new Date(t0 + 30 * DAY).toISOString(), nowMs: t0 + 31 * DAY,
  });
  assert.equal(trialRo.status, 'read_only');
  assert.equal(trialRo.export_allowed, true);
  assert.equal(m5.addonState({ grandfathered: true, nowMs: t0 }).status, 'grandfathered');
  assert.equal(m5.addonState({ grandfathered: true, nowMs: t0 }).can_write, true);
  const none = m5.addonState({ nowMs: t0 });
  assert.equal(none.status, 'not_included');
  assert.equal(none.entitled, false);
  // No price anywhere in customer-facing state messages.
  for (const s of [grace, ro, trial, trialRo, none]) {
    assert.ok(!/Rs\.?\s*\d/.test(s.message), s.message);
  }
});

test('pure: guard decision (non-buyer blocked, read-only writes blocked, collect/export allowed)', () => {
  const none = m5.addonState({});
  assert.equal(m5.guardDecision({ method: 'GET', path: '/distribution/towns', state: none }).allowed, false);
  assert.equal(m5.guardDecision({ method: 'GET', path: '/distribution/books/day', state: none }).allowed, true);
  assert.equal(m5.guardDecision({ method: 'GET', path: '/distribution/module5/help', state: none }).allowed, true);
  const ro = { status: 'read_only', can_view: true, can_write: false, message: 'ro' };
  assert.equal(m5.guardDecision({ method: 'GET', path: '/distribution/claims', state: ro }).allowed, true);
  assert.equal(m5.guardDecision({ method: 'POST', path: '/distribution/claims', state: ro }).allowed, false);
  assert.equal(m5.guardDecision({ method: 'POST', path: '/distribution/gatepasses', state: ro }).allowed, false);
  assert.equal(m5.guardDecision({ method: 'POST', path: '/distribution/recovery/collect', state: ro }).allowed, true);
  assert.equal(m5.guardDecision({ method: 'POST', path: '/distribution/excel-pack/download', state: ro }).allowed, true);
  assert.equal(m5.guardDecision({ method: 'GET', path: '/distribution/reports/group/export', state: ro }).allowed, true);
  assert.equal(m5.guardDecision({ method: 'DELETE', path: '/distribution/towns/1', state: ro }).allowed, false);
});

test('pure: help search EN+Urdu, wizard state, whatsapp link blank-safe', () => {
  assert.equal(m5.HELP_TOPICS.length, 9);
  assert.ok(m5.searchHelp('claim').some((t) => t.id === 'claims'));
  assert.ok(m5.searchHelp('کلیم').some((t) => t.id === 'claims'));
  assert.ok(m5.searchHelp('گیٹ پاس').some((t) => t.id === 'gatepass'));
  assert.equal(m5.WIZARD_STEPS.length, 6);
  assert.equal(m5.GO_LIVE_ITEMS.length, 12);
  const setup = m5.parseSetupState('{"step":"companies","completed":["business_mode"],"skipped":["towns_salesmen","bogus"]}');
  assert.equal(setup.step, 'companies');
  assert.deepEqual(setup.skipped, ['towns_salesmen']);
  assert.equal(m5.whatsappRequestLink({}), null);
  const link = m5.whatsappRequestLink({ request_whatsapp_number: '+92 300 0000000', shop_name: 'My Shop' });
  assert.ok(link.startsWith('https://wa.me/923000000000?text='));
  assert.ok(!/Rs/.test(decodeURIComponent(link)));
});

// ---------- integration ----------
let server; let agent; let adminToken;
let townId; let salesmanId; let companyId; let customerId; let productId;
let wholesaleInvoiceId; let batchId; let exportHashBeforeBuy; let countsBeforeBuy;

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
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: resp.status, json, text };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
function saleBody(saleType, extra = {}) {
  const retail = saleType === 'retail';
  return {
    invoice_type: 'debit', sale_type: saleType, wholesale_type: 'unit',
    customer_id: customerId, date: new Date().toISOString().slice(0, 10),
    payment_method: 'cash',
    gross_amount: retail ? 1000 : 800, total: retail ? 1000 : 800,
    total_receive: retail ? 1000 : 0,
    items: [{ product_id: productId, batch_number: 'M5-B1', expiry_date: '2030-01-01', pack_size: 10, quantity: 10,
      price: retail ? 100 : 80, item_discount_percentage: 0,
      sub_total: retail ? 1000 : 800 }],
    ...extra,
  };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  adminToken = await login('admin@example.com', 'password');
  dbq("UPDATE settings SET store_name='M5 Test Shop' WHERE id=1;");
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('fresh install: zero sample rows in every business list', async () => {
  // The one customers row is the necessary Walk-In counter default
  // (system row, not sample data) — no named/sample customer ships.
  assert.equal(dbNum('SELECT COUNT(*) FROM customers;'), 1, 'only Walk-In exists');
  assert.equal(dbNum(
    "SELECT COUNT(*) FROM customers WHERE LOWER(TRIM(name)) LIKE '%walk%in%';"), 1,
  'the single customer is Walk-In');
  for (const table of ['products', 'suppliers', 'sale_invoices',
    'purchase_invoices', 'distribution_towns', 'distribution_areas',
    'distribution_salesmen', 'distribution_companies', 'distribution_claims',
    'distribution_gatepasses', 'distribution_scheme_declarations']) {
    assert.equal(dbNum(`SELECT COUNT(*) FROM ${table};`), 0, `${table} must start empty`);
  }
  const r = await api(adminToken, '/api/distribution/module5/status');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'not_included');
  assert.equal(r.json.counts.preloaded_sample_data, 'none');
  assert.equal(r.json.counts.customers, 0, 'own customers = 0; Walk-In default not counted');
  assert.equal(r.json.whatsapp_request_link, null, 'blank number = no fake link');
});

test('non-buyer: distribution API blocked, help + mode-neutral still work', async () => {
  let r = await api(adminToken, '/api/distribution/context');
  assert.equal(r.json.entitled, false);
  assert.equal(r.json.addon_status, 'not_included');
  r = await api(adminToken, '/api/distribution/towns');
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'distribution_addon_required');
  r = await api(adminToken, '/api/distribution/towns', { method: 'POST', body: { name: 'Nope' } });
  assert.equal(r.status, 403);
  r = await api(adminToken, '/api/distribution/claims');
  assert.equal(r.status, 403);
  r = await api(adminToken, '/api/distribution/module5/help?q=' + encodeURIComponent('کلیم'));
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.topics.some((t) => t.id === 'claims'));
  assert.match(r.json.support_first_question, /add-on on your licence/);
  const article = await api(adminToken, '/api/distribution/module5/help/claims');
  assert.equal(article.status, 200);
  assert.ok(article.json.steps_ur.length >= 3);
  assert.ok(article.json.mistake_ur.length > 0);
});

test('trial starts with no sample data; customer enters own data; wholesale bill works', async () => {
  let r = await api(adminToken, '/api/distribution/module5/trial/start',
    { method: 'POST', body: { business_mode: 'both' } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.status, 'trial');
  assert.equal(r.json.trial.day, 1);
  assert.equal(r.json.trial.of_days, 30);
  assert.equal(r.json.counts.customers, 0, 'trial seeds no sample customers (Walk-In default only)');
  assert.equal(r.json.counts.products, 0);
  // Second start while running is a no-op, not a reset.
  r = await api(adminToken, '/api/distribution/module5/trial/start',
    { method: 'POST', body: { business_mode: 'both' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.already_running, true);

  r = await api(adminToken, '/api/distribution/salesmen',
    { method: 'POST', body: { name: 'M5 Salesman', mobile: '03001110001' } });
  assert.equal(r.status, 201, r.text);
  salesmanId = r.json.id;
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'M5 Town', default_salesman_id: salesmanId, areas: ['Main Bazaar'] } });
  assert.equal(r.status, 201, r.text);
  townId = r.json.id;
  r = await api(adminToken, '/api/distribution/companies',
    { method: 'POST', body: { name: 'M5 Principal Co' } });
  assert.equal(r.status, 201, r.text);
  companyId = r.json.id;
  r = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: {
      name: 'M5 Pharmacy', phone: '03002220001', town_id: townId,
      distribution_salesman_id: salesmanId,
      distribution_customer_type: 'Retail Pharmacy',
      drug_licence_no: 'LIC-M5-1', tax_number: 'NTN-M5-1',
      credit_limit: 100000, credit_days: 30,
    },
  });
  assert.equal(r.status, 201, r.text);
  customerId = r.json.id;
  // Own product/stock (entered data, like an import would land).
  dbq(`INSERT INTO categories (name) VALUES ('M5 CAT');
       INSERT INTO brands (name) VALUES ('M5 BRAND');
       INSERT INTO suppliers (name) VALUES ('M5 SUPPLIER');`);
  const catId = dbNum("SELECT id FROM categories WHERE name='M5 CAT';");
  const brandId = dbNum("SELECT id FROM brands WHERE name='M5 BRAND';");
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('M5-A','M5 PRODUCT A',10,10000,500,1000,50,100,800,80,${catId},${brandId},'M5-A-BC');`);
  productId = dbNum("SELECT id FROM products WHERE product_code='M5-A';");
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_purchase_price)
       VALUES (${productId},'M5-B1','2030-01-01',10000,50);`);
  batchId = dbNum("SELECT id FROM batches WHERE batch_number='M5-B1';");
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  const open = await api(adminToken, '/api/cash-drawer/open',
    { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, open.text);

  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('wholesale') });
  assert.equal(r.status, 201, r.text);
  wholesaleInvoiceId = r.json.id;
  assert.equal(dbNum(`SELECT total FROM sale_invoices WHERE id=${wholesaleInvoiceId};`), 800);

  const exp = await api(adminToken, '/api/distribution/module5/export');
  assert.equal(exp.status, 200);
  exportHashBeforeBuy = exp.json.sha256;
  countsBeforeBuy = exp.json.counts;
  assert.equal(countsBeforeBuy.customers, 2, 'export rows: 1 own customer + Walk-In default');
  assert.equal(countsBeforeBuy.sale_invoices, 1);
});

test('wizard skip/save/resume + go-live from own data', async () => {
  let r = await api(adminToken, '/api/distribution/module5/setup');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.steps.length, 6);
  assert.equal(r.json.counts.towns, 1);
  r = await api(adminToken, '/api/distribution/module5/setup', {
    method: 'POST',
    body: { step: 'companies', completed: ['business_mode'], skipped: ['towns_salesmen'] },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.setup.step, 'companies');
  assert.equal(r.json.steps.find((s) => s.id === 'towns_salesmen').status, 'done',
    'own entered town counts as done even if skipped earlier');
  // Resume: a fresh GET returns the saved step.
  r = await api(adminToken, '/api/distribution/module5/setup');
  assert.equal(r.json.setup.step, 'companies');
  r = await api(adminToken, '/api/distribution/module5/go-live');
  assert.equal(r.status, 200);
  assert.equal(r.json.items.length, 12);
  assert.equal(r.json.items.find((i) => i.id === 'addon_active').status, 'done');
  assert.equal(r.json.items.find((i) => i.id === 'customers').status, 'done');
});

test('key reject: wrong signature, expired, other shop — old state preserved', async () => {
  const good = signKey(addonPayload());
  const wrong = `KRBL.${Buffer.alloc(64, 7).toString('base64url')}.${good.split('.')[2]}`;
  let r = await api(adminToken, '/api/license/activate',
    { method: 'POST', body: { license_key: wrong } });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/license/activate', {
    method: 'POST',
    body: { license_key: signKey(addonPayload({ exp: nowSec() - 86400 })) },
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.reason, /Expired/);
  r = await api(adminToken, '/api/license/activate', {
    method: 'POST',
    body: { license_key: signKey(addonPayload({ shop_name: 'Some Other Shop' })) },
  });
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.code, 'licence_other_shop');
  // Trial + data untouched by every rejection.
  r = await api(adminToken, '/api/distribution/module5/status');
  assert.equal(r.json.status, 'trial');
  assert.equal(r.json.counts.customers, 1);
});

test('buying keeps identical data (counts + hash), add-on active with bookers/seats', async () => {
  let r = await api(adminToken, '/api/license/activate',
    { method: 'POST', body: { license_key: signKey(addonPayload()) } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.distribution_addon.status, 'active', JSON.stringify(r.json));
  assert.equal(r.json.distribution_addon.bookers_included, 2);
  assert.equal(r.json.distribution_addon.seats, 3);
  const exp = await api(adminToken, '/api/distribution/module5/export');
  assert.equal(exp.json.sha256, exportHashBeforeBuy, 'identical data after buying');
  assert.deepEqual(exp.json.counts, countsBeforeBuy);
  r = await api(adminToken, '/api/license/status');
  assert.equal(r.json.distribution_addon.status, 'active', JSON.stringify(r.json));
  assert.ok(r.json.modules.includes('distribution'));
  // Trial cannot restart over a paid licence.
  r = await api(adminToken, '/api/distribution/module5/trial/start',
    { method: 'POST', body: {} });
  assert.equal(r.status, 422);
});

test('expiry warnings 30/7/1 via status, grace writes, then read-only matrix', async () => {
  const setExpiryDays = (days) => {
    const payload = addonPayload({ exp: nowSec() + days * 86400 });
    dbq(`UPDATE licenses SET status='${days < 0 ? 'expired' : 'valid'}', valid=${days < 0 ? 0 : 1},
         payload='${JSON.stringify(payload)}', expires_at=datetime('now','${days} days')
         WHERE id=(SELECT MAX(id) FROM licenses);`);
  };
  for (const [days, level] of [[31, null], [30, 30], [7, 7], [1, 1]]) {
    setExpiryDays(days);
    // eslint-disable-next-line no-await-in-loop
    const r = await api(adminToken, '/api/distribution/module5/status');
    assert.equal(r.json.status, 'active', `days=${days}`);
    assert.equal(r.json.warning_level, level, `days=${days}`);
  }
  // Grace: expired 3 days ago, writes still work.
  setExpiryDays(-3);
  let r = await api(adminToken, '/api/distribution/module5/status');
  assert.equal(r.json.status, 'grace');
  assert.equal(r.json.can_write, true);
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'Grace Town' } });
  assert.equal(r.status, 201, r.text);
  const graceTownId = r.json.id;

  // Read-only: expired 8 days ago (past 7-day grace).
  setExpiryDays(-8);
  r = await api(adminToken, '/api/distribution/module5/status');
  assert.equal(r.json.status, 'read_only');
  assert.equal(r.json.can_write, false);
  assert.equal(r.json.retail_allowed, true);
  assert.equal(r.json.collect_dues_allowed, true);
  assert.equal(r.json.export_allowed, true);
  // Viewing allowed.
  r = await api(adminToken, '/api/distribution/towns');
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.data ? r.json.data.length >= 2 : r.json.length >= 2);
  r = await api(adminToken, '/api/distribution/claims');
  assert.equal(r.status, 200, r.text);
  // Distribution writes blocked.
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'Blocked Town' } });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'distribution_read_only');
  r = await api(adminToken, `/api/distribution/towns/${graceTownId}`, { method: 'DELETE' });
  assert.equal(r.status, 403);
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('wholesale') });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'distribution_read_only');
  // Retail never blocked.
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('retail') });
  assert.equal(r.status, 201, r.text);
  // Collecting old dues always allowed (Rs 800 wholesale bill).
  r = await api(adminToken, '/api/distribution/recovery/collect', {
    method: 'POST',
    body: { customer_id: customerId, amount: 800, date: new Date().toISOString().slice(0, 10),
      method: 'cash', salesman_id: salesmanId, allocation_mode: 'oldest_first' },
  });
  assert.equal(r.status, 201, r.text);
  // Export own data allowed; data intact.
  r = await api(adminToken, '/api/distribution/module5/export');
  assert.equal(r.status, 200);
  assert.equal(r.json.counts.customers, 2, 'export rows: 1 own customer + Walk-In default');
  assert.ok(r.json.counts.sale_invoices >= 2);
  assert.equal(dbNum('SELECT COUNT(*) FROM distribution_towns;'), 2, 'nothing deleted');
  assert.equal(dbNum(`SELECT COUNT(*) FROM sale_invoices WHERE id=${wholesaleInvoiceId};`), 1);
});

test('renewal restores writing on same data; grandfathered shop never expires', async () => {
  let r = await api(adminToken, '/api/license/activate',
    { method: 'POST', body: { license_key: signKey(addonPayload()) } });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'Renewed Town' } });
  assert.equal(r.status, 201, r.text);
  // Grandfathered: no module on key, still entitled + writable.
  dbq("UPDATE settings SET distribution_grandfathered=1 WHERE id=1;");
  dbq(`UPDATE licenses SET status='valid', valid=1,
       payload='{"tier":"basic","modules":[]}' WHERE id=(SELECT MAX(id) FROM licenses);`);
  r = await api(adminToken, '/api/distribution/module5/status');
  assert.equal(r.json.status, 'grandfathered');
  assert.equal(r.json.can_write, true);
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'Grandfather Town' } });
  assert.equal(r.status, 201, r.text);
  dbq("UPDATE settings SET distribution_grandfathered=0 WHERE id=1;");
});

test('settings: request number/message/help language round-trip, no price field', async () => {
  let r = await api(adminToken, '/api/settings', {
    method: 'POST',
    body: {
      distribution_request_whatsapp_number: '+92 300 1234567',
      distribution_request_whatsapp_message: '',
      distribution_help_language: 'urdu',
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.distribution_help_language, 'urdu');
  assert.equal(r.json.distribution_trial_used, undefined, 'trial internals not editable settings');
  r = await api(adminToken, '/api/distribution/module5/status');
  assert.ok(r.json.whatsapp_request_link.startsWith('https://wa.me/923001234567?text='));
  assert.ok(!/Rs\.?\s*\d/.test(decodeURIComponent(r.json.whatsapp_request_link)));
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_help_language: 'french' },
  });
  assert.equal(r.status, 422);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_request_whatsapp_number: 'not-a-number' },
  });
  assert.equal(r.status, 422);
});

test('trial expiry read-only + export (fresh trial dates in past)', async () => {
  // Remove paid module + grandfathering, put trial in the past.
  dbq(`UPDATE licenses SET status='pending', valid=0, payload='{}'
       WHERE id=(SELECT MAX(id) FROM licenses);`);
  dbq(`UPDATE settings SET distribution_grandfathered=0,
       distribution_trial_started_at=datetime('now','-40 days'),
       distribution_trial_ends_at=datetime('now','-10 days'),
       distribution_trial_used=1 WHERE id=1;`);
  let r = await api(adminToken, '/api/distribution/module5/status');
  assert.equal(r.json.status, 'read_only');
  assert.equal(r.json.can_write, false);
  assert.equal(r.json.export_allowed, true);
  r = await api(adminToken, '/api/distribution/towns');
  assert.equal(r.status, 200, 'viewing own trial data allowed');
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'Trial Blocked Town' } });
  assert.equal(r.status, 403);
  r = await api(adminToken, '/api/distribution/module5/export');
  assert.equal(r.status, 200);
  assert.equal(r.json.counts.customers, 2, 'trial data intact after expiry (1 own + Walk-In default)');
  // One trial per install: cannot restart.
  r = await api(adminToken, '/api/distribution/module5/trial/start',
    { method: 'POST', body: {} });
  assert.equal(r.status, 422);
  assert.equal(r.json.code, 'trial_already_used');
  // Retail still works.
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('retail') });
  assert.equal(r.status, 201, r.text);
});

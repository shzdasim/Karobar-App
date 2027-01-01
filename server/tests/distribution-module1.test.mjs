// Distribution Module 1 (2026-12-27): Business Mode + paid add-on gate,
// masters CRUD, customer licence/NTN identity + documents, invoice
// snapshot, licence Enforce + manager PIN, backup document bundle.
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
const SERVER_PORT = 3477;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `dist1-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const STORAGE_DIR = path.join(scratchDir, 'storage');
const BACKUP_DIR = path.join(scratchDir, 'backups');
process.env.KAROBAR_STORAGE_DIR = STORAGE_DIR;
process.env.KAROBAR_BACKUP_DIR = BACKUP_DIR;
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

// Require DB-touching modules only after scratch env is set, or the
// pool binds to the default server/karobar.sqlite path.
const require = createRequire(import.meta.url);
const dist = require('../src/services/distribution.js');
const licenseVerifier = require('../src/services/licenseVerifier.js');

// ---------- pure helpers ----------
test('pure: sale_system <-> business mode mapping', () => {
  assert.equal(dist.businessModeFromSaleSystem('retail'), 'retail');
  assert.equal(dist.businessModeFromSaleSystem('wholesale'), 'distribution');
  assert.equal(dist.businessModeFromSaleSystem('retail_wholesale'), 'both');
  assert.equal(dist.saleSystemFromBusinessMode('retail'), 'retail');
  assert.equal(dist.saleSystemFromBusinessMode('distribution'), 'wholesale');
  assert.equal(dist.saleSystemFromBusinessMode('both'), 'retail_wholesale');
});

test('pure: distribution is an extra module in no tier', () => {
  assert.ok(licenseVerifier.MODULES.distribution);
  for (const tier of Object.values(licenseVerifier.TIERS)) {
    assert.ok(!tier.modules.includes('distribution'), `${tier.key} must not include distribution`);
  }
  assert.ok(!licenseVerifier.resolveModules({ tier: 'platinum' }).includes('distribution'));
  assert.ok(licenseVerifier.resolveModules({ tier: 'basic', modules: ['distribution'] })
    .includes('distribution'));
});

test('pure: licence status boundaries', () => {
  const today = '2026-12-27';
  const c = (expiry) => ({ drug_licence_no: 'DL-1', drug_licence_expiry: expiry });
  assert.equal(dist.licenceStatus({}, { today }), 'missing');
  assert.equal(dist.licenceStatus({ drug_licence_no: 'DL-1' }, { today }), 'missing');
  assert.equal(dist.licenceStatus(c('2026-12-26'), { today }), 'expired');
  assert.equal(dist.licenceStatus(c('2026-12-27'), { today, warnDays: 30 }), 'expiring');
  assert.equal(dist.licenceStatus(c('2027-01-26'), { today, warnDays: 30 }), 'expiring');
  assert.equal(dist.licenceStatus(c('2027-01-27'), { today, warnDays: 30 }), 'valid');
  // Doctor: registration pair drives status when no drug licence.
  assert.equal(dist.licenceStatus(
    { registration_no: 'PMDC-1', registration_expiry: '2027-06-01' }, { today }), 'valid');
});

test('pure: enforce decision matrix (retail/warn/off never block)', () => {
  const bad = { drug_licence_no: 'DL-1', drug_licence_expiry: '2020-01-01', tax_number: '' };
  const base = { businessMode: 'both', saleType: 'wholesale', licenceMode: 'enforce', customer: bad };
  assert.equal(dist.licenceEnforceDecision(base).blocked, true);
  assert.deepEqual(dist.licenceEnforceDecision(base).problems, ['licence_expired', 'ntn_missing']);
  assert.equal(dist.licenceEnforceDecision({ ...base, saleType: 'retail' }).blocked, false);
  assert.equal(dist.licenceEnforceDecision({ ...base, licenceMode: 'warn' }).blocked, false);
  assert.equal(dist.licenceEnforceDecision({ ...base, licenceMode: 'off' }).blocked, false);
  assert.equal(dist.licenceEnforceDecision({ ...base, businessMode: 'retail' }).blocked, false);
  const good = { drug_licence_no: 'DL-1', drug_licence_expiry: '2030-01-01', tax_number: '1234567-8' };
  assert.equal(dist.licenceEnforceDecision({ ...base, customer: good }).blocked, false);
  // Expiring (not expired) does not block.
  const expiring = { drug_licence_no: 'DL-1', drug_licence_expiry: '2027-01-05', tax_number: '1' };
  assert.equal(dist.licenceEnforceDecision(
    { ...base, customer: expiring, today: '2026-12-27' }).blocked, false);
});

test('pure: invoice snapshot + document validation', () => {
  const snap = dist.buildInvoiceSnapshot({
    customer: { tax_number: '1234567-8', drug_licence_no: 'DL-9', drug_licence_expiry: '2028-01-01', area_name: 'Free Text' },
    town: { id: 3, name: 'Sillanwali' }, area: null, salesman: { id: 7, name: 'Ali' },
  });
  assert.equal(snap.distribution_town_name, 'Sillanwali');
  assert.equal(snap.distribution_area_name, 'Free Text');
  assert.equal(snap.customer_licence_no, 'DL-9');
  assert.equal(snap.customer_ntn, '1234567-8');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(dist.validateDocumentUpload(
    { slot: 'licence', originalName: 'a.png', size: 100, head: png }).ok, true);
  assert.equal(dist.validateDocumentUpload(
    { slot: 'licence', originalName: 'a.png', size: 100, head: Buffer.from('%PDF-1.4') }).ok, false);
  assert.equal(dist.validateDocumentUpload(
    { slot: 'other', originalName: 'a.png', size: 100, head: png }).ok, false);
  assert.equal(dist.validateDocumentUpload(
    { slot: 'ntn_certificate', originalName: 'a.exe', size: 100, head: png }).ok, false);
  assert.equal(dist.validateDocumentUpload(
    { slot: 'licence', originalName: 'a.pdf', size: 11 * 1024 * 1024, head: Buffer.from('%PDF') }).ok, false);
  assert.deepEqual(dist.parseCustomerTypes('not json'), dist.DEFAULT_CUSTOMER_TYPES);
  assert.deepEqual(dist.parseCustomerTypes('["Doctor","Doctor"," Clinic "]'), ['Doctor', 'Clinic']);
});

// ---------- integration ----------
let server; let agent; let adminToken;
let townId; let areaId; let salesmanId; let companyId; let brandId;
let customerId; let productId; let docId; let docStoredName;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null, form = null } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: resp.status, json, text, headers: resp.headers };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  adminToken = await login('admin@example.com', 'password');
  dbq(`INSERT INTO categories (name) VALUES ('TEST DIST CAT');
       INSERT INTO brands (name) VALUES ('TEST DIST BRAND');
       INSERT INTO suppliers (name) VALUES ('TEST DIST SUPPLIER');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST DIST CAT';"));
  brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST DIST BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('DIST-A','TEST DIST-A',10,100000,500,1000,50,100,800,80,${catId},${brandId},'DIST-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='DIST-A';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('context: fresh install both mode, not entitled, warn default', async () => {
  const r = await api(adminToken, '/api/distribution/context');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.business_mode, 'both');
  assert.equal(r.json.entitled, false);
  assert.equal(r.json.grandfathered, false);
  assert.equal(r.json.licence_mode, 'warn');
  assert.equal(r.json.warn_days, 30);
  assert.ok(r.json.customer_types.includes('Retail Pharmacy'));
  assert.equal(r.json.print_licence_ntn, true);
  assert.equal(r.json.sale_system, 'retail_wholesale');
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.business_mode, 'both');
  assert.equal(sys.json.distribution_entitled, false);
});

test('grandfathered legacy + licence add-on entitlement', async () => {
  // Legacy row: business_mode NULL, sale_system wholesale -> derives
  // distribution + grandfathered on first read.
  dbq("UPDATE settings SET business_mode=NULL, sale_system='wholesale', distribution_grandfathered=0 WHERE id=1;");
  let r = await api(adminToken, '/api/distribution/context');
  assert.equal(r.json.business_mode, 'distribution');
  assert.equal(r.json.grandfathered, true);
  assert.equal(r.json.entitled, true);
  // Fresh-style row + signed-payload module -> entitled, not grandfathered.
  dbq("UPDATE settings SET business_mode='both', sale_system='retail_wholesale', distribution_grandfathered=0 WHERE id=1;");
  dbq(`UPDATE licenses SET status='valid', valid=1,
       payload='{"tier":"basic","modules":["distribution"]}' WHERE id=(SELECT MAX(id) FROM licenses);`);
  r = await api(adminToken, '/api/distribution/context');
  assert.equal(r.json.grandfathered, false);
  assert.equal(r.json.entitled, true);
  dbq("UPDATE licenses SET status='pending', valid=0, payload='{}' WHERE id=(SELECT MAX(id) FROM licenses);");
  r = await api(adminToken, '/api/distribution/context');
  assert.equal(r.json.entitled, false);
});

test('settings: plain wholesale toggle free, Distribution API paid-gated (fix B)', async () => {
  // Malik pricing decision (FULL-test fix): plain legacy wholesale
  // (sale_system toggle + wholesale channel) was free before the
  // Distribution add-on and stays free; Distribution modules/pages/
  // API remain paid-gated.
  let r = await api(adminToken, '/api/settings', { method: 'POST', body: { business_mode: 'retail' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.business_mode, 'retail');
  assert.equal(r.json.sale_system, 'retail');
  r = await api(adminToken, '/api/settings', { method: 'POST', body: { business_mode: 'distribution' } });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/settings', { method: 'PUT', body: { sale_system: 'retail_wholesale' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.business_mode, 'both');
  // ...but the Distribution API itself is still paid-gated.
  r = await api(adminToken, '/api/distribution/towns');
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'distribution_addon_required');
  dbq('UPDATE settings SET distribution_grandfathered=1 WHERE id=1;');
  r = await api(adminToken, '/api/settings', { method: 'PUT', body: { sale_system: 'retail_wholesale' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.business_mode, 'both');
  // Licence settings validate + save.
  r = await api(adminToken, '/api/settings', {
    method: 'POST',
    body: { distribution_licence_mode: 'warn', distribution_licence_warn_days: 45,
      distribution_customer_types: ['Retail Pharmacy', 'Doctor'] },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.distribution_customer_types, ['Retail Pharmacy', 'Doctor']);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_licence_warn_days: 30 },
  });
  assert.equal(r.status, 200);
});

test('masters CRUD: towns+areas, salesmen+routes, companies+brands', async () => {
  let r = await api(adminToken, '/api/distribution/salesmen', {
    method: 'POST', body: { name: 'TEST Salesman Ali', mobile: '03001112222', role: 'both', commission_percent: 2.5 },
  });
  assert.equal(r.status, 201, r.text);
  salesmanId = r.json.id;
  r = await api(adminToken, '/api/distribution/towns', {
    method: 'POST',
    body: { name: 'TEST Town', code: 'TT', supply_days: 'Mon, Thu', default_salesman_id: salesmanId,
      areas: ['Main Bazaar', 'Station Road'] },
  });
  assert.equal(r.status, 201, r.text);
  townId = r.json.id;
  assert.equal(r.json.areas_count, 2);
  assert.equal(r.json.default_salesman_name, 'TEST Salesman Ali');
  areaId = r.json.areas.find((a) => a.name === 'Main Bazaar').id;
  r = await api(adminToken, `/api/distribution/salesmen/${salesmanId}`, {
    method: 'PUT', body: { town_ids: [townId] },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.town_ids, [townId]);
  const supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST DIST SUPPLIER';"));
  r = await api(adminToken, '/api/distribution/companies', {
    method: 'POST',
    body: { name: 'TEST Company', code: 'TC', default_supplier_id: supplierId,
      claim_contact: 'claims@test', expiry_claim_policy: '3 months', brand_ids: [brandId] },
  });
  assert.equal(r.status, 201, r.text);
  companyId = r.json.id;
  assert.equal(r.json.brands_count, 1);
  assert.equal(r.json.products_count, 1);
  assert.equal(r.json.claim_balance, 0);
  assert.equal(r.json.default_supplier_name, 'TEST DIST SUPPLIER');
  r = await api(adminToken, '/api/distribution/towns');
  assert.ok(Array.isArray(r.json) && r.json.some((t) => t.id === townId));
  r = await api(adminToken, `/api/distribution/areas?town_id=${townId}`);
  assert.equal(r.json.length, 2);
});

test('customer distribution fields, filters, licence status, search', async () => {
  const expired = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  let r = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: {
      name: 'TEST Dist Pharmacy', phone: '03003334444', mobile: '03005556666',
      distribution_customer_type: 'Retail Pharmacy', proprietor_name: 'Test Owner',
      landmark: 'Near Chowk', contact_person: 'Counter Man', contact_mobile: '03007778888',
      town_id: townId, area_id: areaId, distribution_salesman_id: salesmanId,
      supply_day: 'Monday', price_list: 'Trade', drug_licence_no: 'DL-TEST-1',
      drug_licence_category: 'Retail Sale', drug_licence_expiry: expired,
      strn: 'STRN-1', cnic: '35202-0000000-1',
    },
  });
  assert.equal(r.status, 201, r.text);
  customerId = r.json.id;
  assert.equal(r.json.town_name, 'TEST Town');
  assert.equal(r.json.salesman_name, 'TEST Salesman Ali');
  assert.equal(r.json.area_name, 'Main Bazaar');
  assert.equal(r.json.licence_status, 'expired');
  r = await api(adminToken, `/api/customers?licence_status=expired&town_id=${townId}`);
  assert.ok(r.json.data.some((c) => c.id === customerId), JSON.stringify(r.json.data?.length));
  r = await api(adminToken, '/api/customers?licence_status=valid');
  assert.ok(!r.json.data.some((c) => c.id === customerId));
  r = await api(adminToken, '/api/customers?q=DL-TEST-1');
  assert.ok(r.json.data.some((c) => c.id === customerId));
  r = await api(adminToken, `/api/customers/${customerId}`);
  assert.equal(r.json.drug_licence_no, 'DL-TEST-1');
  assert.equal(r.json.licence_status, 'expired');
});

test('customer documents: upload/list/download, salesman-own view only', async () => {
  const form = new FormData();
  form.append('slot', 'licence');
  form.append('file', new Blob([PNG_1PX], { type: 'image/png' }), 'licence.png');
  let r = await api(adminToken, `/api/customers/${customerId}/documents`, { method: 'POST', form });
  assert.equal(r.status, 201, r.text);
  docId = r.json.id;
  assert.equal(r.json.slot, 'licence');
  assert.ok(r.json.url.includes('/storage/customer-documents/'));
  docStoredName = fs.readdirSync(path.join(STORAGE_DIR, 'customer-documents'))[0];
  assert.ok(docStoredName);
  r = await api(adminToken, `/api/customers/${customerId}/documents`);
  assert.equal(r.json.length, 1);
  const dl = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/customers/${customerId}/documents/${docId}/download`,
    { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(dl.status, 200);
  assert.equal(Buffer.from(await dl.arrayBuffer()).length, PNG_1PX.length);
  // Bad type refused.
  const bad = new FormData();
  bad.append('slot', 'ntn_certificate');
  bad.append('file', new Blob(['not a pdf'], { type: 'application/pdf' }), 'ntn.pdf');
  r = await api(adminToken, `/api/customers/${customerId}/documents`, { method: 'POST', form: bad });
  assert.equal(r.status, 422, r.text);

  // Replace same slot: still one document, new file.
  const formR = new FormData();
  formR.append('slot', 'licence');
  formR.append('file', new Blob([PNG_1PX], { type: 'image/png' }), 'licence-v2.png');
  r = await api(adminToken, `/api/customers/${customerId}/documents`, { method: 'POST', form: formR });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.original_name, 'licence-v2.png');
  docId = r.json.id;
  docStoredName = fs.readdirSync(path.join(STORAGE_DIR, 'customer-documents'))[0];
  r = await api(adminToken, `/api/customers/${customerId}/documents`);
  assert.equal(r.json.length, 1);

  // Salesman login linked to the salesman record: own customer view, no manage.
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST Salesman User','dist-salesman@karobar.test','${adminHash}','active');`);
  const uid = Number(dbq("SELECT id FROM users WHERE email='dist-salesman@karobar.test';"));
  dbq(`UPDATE distribution_salesmen SET user_id=${uid} WHERE id=${salesmanId};`);
  const salesmanToken = await login('dist-salesman@karobar.test', 'password');
  r = await api(salesmanToken, `/api/customers/${customerId}/documents`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.length, 1);
  const walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  r = await api(salesmanToken, `/api/customers/${walkInId}/documents`);
  assert.equal(r.status, 403);
  const form2 = new FormData();
  form2.append('slot', 'ntn_certificate');
  form2.append('file', new Blob([PNG_1PX], { type: 'image/png' }), 'ntn.png');
  r = await api(salesmanToken, `/api/customers/${customerId}/documents`, { method: 'POST', form: form2 });
  assert.equal(r.status, 403);
});

function saleBody(saleType, extra = {}) {
  return {
    invoice_type: 'debit', sale_type: saleType, wholesale_type: 'unit',
    customer_id: customerId, date: new Date().toISOString().slice(0, 10),
    payment_method: 'cash', gross_amount: 800, total: 800, total_receive: 800,
    items: [{ product_id: productId, pack_size: 10, quantity: 10, price: 80,
      item_discount_percentage: 0, sub_total: 800 }],
    ...extra,
  };
}

test('wholesale snapshot + licence enforce + manager PIN; retail never blocked', async () => {
  // Warn mode (default): wholesale saves, snapshot defaults from customer.
  let r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('wholesale') });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.distribution_snapshot.distribution_town_name, 'TEST Town');
  assert.equal(r.json.distribution_snapshot.distribution_salesman_name, 'TEST Salesman Ali');
  assert.equal(r.json.distribution_snapshot.customer_licence_no, 'DL-TEST-1');
  assert.equal(r.json.distribution_licence_status, 'expired');
  const inv = await api(adminToken, `/api/sale-invoices/${r.json.id}`);
  assert.equal(inv.json.distribution_town_id, townId);
  assert.equal(inv.json.customer_licence_no, 'DL-TEST-1');
  // Update: explicit null clears town, omitted salesman keeps snapshot.
  r = await api(adminToken, `/api/sale-invoices/${inv.json.id}`, {
    method: 'PUT', body: saleBody('wholesale', { posted_number: inv.json.posted_number, distribution_town_id: null, distribution_area_id: null }),
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.distribution_snapshot.distribution_town_id, null);
  assert.equal(r.json.distribution_snapshot.distribution_salesman_id, salesmanId);

  // Enforce: expired licence + missing NTN blocks wholesale.
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_licence_mode: 'enforce' },
  });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody('wholesale') });
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.requires_distribution_licence_override, true);
  // Retail to the same customer is never blocked.
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: { ...saleBody('retail'), gross_amount: 1000, total: 1000, total_receive: 1000,
      items: [{ product_id: productId, pack_size: 10, quantity: 10, price: 100,
        item_discount_percentage: 0, sub_total: 1000 }] },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.distribution_snapshot.distribution_town_id, null);
  // Manager PIN override (operator PIN of the admin, sale_invoice module).
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  r = await api(adminToken, '/api/operator-pins/assign', {
    method: 'PUT', body: { type: 'user', id: adminId, pin_code: '2468', module: 'sale_invoice' },
  });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('wholesale', { manager_pin: '9999' }),
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('wholesale', { manager_pin: '2468' }),
  });
  assert.equal(r.status, 201, r.text);
  // Back to warn for the backup test.
  await api(adminToken, '/api/settings', { method: 'POST', body: { distribution_licence_mode: 'warn' } });
});

test('backup bundle includes document files and restore brings them back', async () => {
  let r = await api(adminToken, '/api/backups', { method: 'POST', body: { type: 'full' } });
  assert.equal(r.status, 201, r.text);
  const backup = r.json.backup;
  assert.equal(backup.metadata.customer_documents.count, 1);
  const sidecar = path.join(BACKUP_DIR, backup.metadata.customer_documents.file);
  assert.ok(fs.existsSync(sidecar), sidecar);
  // Lose the stored file, restore, file returns.
  const stored = path.join(STORAGE_DIR, 'customer-documents', docStoredName);
  fs.unlinkSync(stored);
  assert.ok(!fs.existsSync(stored));
  r = await api(adminToken, `/api/backups/${backup.id}/restore`, {
    method: 'POST', body: { password: 'password' },
  });
  assert.equal(r.status, 200, r.text);
  assert.ok(fs.existsSync(stored), 'document file restored from backup bundle');
  assert.equal(fs.readFileSync(stored).length, PNG_1PX.length);
});

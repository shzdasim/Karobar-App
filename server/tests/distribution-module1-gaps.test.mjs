// Distribution Module 1 gaps (2026-12-27): GAP A encrypted-backup
// customer-document sidecar + GAP B restricted roles on the live API.
// Roles under test: salesman (linked, own customers only), counter
// staff (no distribution/setting permissions), manager
// (distribution.manage + documents + setting.view/update, NOT Admin),
// admin. Settings search catalog permission filtering is unit-proven
// against the real frontend catalog (live UI not driven headless).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3483;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `dist1-gaps-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const STORAGE_DIR = path.join(scratchDir, 'storage');
const BACKUP_DIR = path.join(scratchDir, 'backups');
const OFFSITE_DIR = path.join(scratchDir, 'offsite');
process.env.KAROBAR_STORAGE_DIR = STORAGE_DIR;
process.env.KAROBAR_BACKUP_DIR = BACKUP_DIR;
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const ENC_PASSWORD = 'gaps backup password 1';
let server; let agent;
const tok = {};
let salesmanId; let townId; let ownCustomerId; let otherCustomerId;
let productId; let licenceDocId; let ntnDocId;
let encBackup; let recoveryKey;

const LIC_PNG = Buffer.concat([
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64'),
  Buffer.from('LICENCE-MARKER-7f3a9c'),
]);
const NTN_PDF = Buffer.from('%PDF-1.4\nNTN-CERT-MARKER-51bd02\n%%EOF\n');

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
  return { status: resp.status, json, text };
}
async function login(email) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password: 'password' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
function makeUser(name, email, roleName, perms) {
  const hash = dbq("SELECT password FROM users WHERE email='admin@example.com';");
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('${name}','${email}','${hash}','active');
       INSERT INTO roles (name, guard_name) VALUES ('${roleName}','sanctum');`);
  const uid = Number(dbq(`SELECT id FROM users WHERE email='${email}';`));
  const rid = Number(dbq(`SELECT id FROM roles WHERE name='${roleName}';`));
  dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id) VALUES (${rid}, 'App\\Models\\User', ${uid});`);
  for (const p of perms) {
    dbq(`INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
         SELECT id, ${rid} FROM permissions WHERE name='${p}';`);
  }
  return uid;
}
async function uploadDoc(token, customerId, slot, bytes, filename, type) {
  const form = new FormData();
  form.append('slot', slot);
  form.append('file', new Blob([bytes], { type }), filename);
  return api(token, `/api/customers/${customerId}/documents`, { method: 'POST', form });
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  tok.admin = await login('admin@example.com');

  // Grandfathered both-mode shop so distribution + enforce are live.
  dbq(`UPDATE settings SET business_mode='both', sale_system='retail_wholesale',
       distribution_grandfathered=1, distribution_licence_mode='warn' WHERE id=1;`);
  dbq(`INSERT INTO categories (name) VALUES ('GAPS CAT');
       INSERT INTO brands (name) VALUES ('GAPS BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='GAPS CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='GAPS BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('GAPS-A','GAPS-A',10,100000,500,1000,50,100,800,80,${catId},${brandId},'GAPS-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='GAPS-A';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const open = await api(tok.admin, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));

  // Restricted roles.
  const salesmanUid = makeUser('Gaps Salesman User', 'gaps-salesman@karobar.test', 'GapsSalesman',
    ['customer.view', 'sale-invoice.view']);
  const counterUid = makeUser('Gaps Counter User', 'gaps-counter@karobar.test', 'GapsCounter',
    ['customer.view', 'sale-invoice.view', 'sale-invoice.create', 'sale-invoice.wholesale', 'sale-invoice.retail']);
  const managerUid = makeUser('Gaps Manager User', 'gaps-manager@karobar.test', 'GapsManager',
    ['customer.view', 'customer.update', 'sale-invoice.view', 'sale-invoice.create',
     'sale-invoice.wholesale', 'sale-invoice.retail', 'distribution.view', 'distribution.manage',
     'distribution.documents.view', 'distribution.documents.manage', 'setting.view', 'setting.update']);
  tok.salesman = await login('gaps-salesman@karobar.test');
  tok.counter = await login('gaps-counter@karobar.test');
  tok.manager = await login('gaps-manager@karobar.test');

  // Masters + customers (own = assigned to the linked salesman).
  let r = await api(tok.admin, '/api/distribution/salesmen', {
    method: 'POST', body: { name: 'Gaps Salesman', mobile: '03001110000', role: 'salesman' },
  });
  assert.equal(r.status, 201, r.text);
  salesmanId = r.json.id;
  dbq(`UPDATE distribution_salesmen SET user_id=${salesmanUid} WHERE id=${salesmanId};`);
  r = await api(tok.admin, '/api/distribution/towns', {
    method: 'POST', body: { name: 'Gaps Town', default_salesman_id: salesmanId, areas: ['Main Bazaar'] },
  });
  assert.equal(r.status, 201, r.text);
  townId = r.json.id;
  const expired = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  r = await api(tok.admin, '/api/customers', {
    method: 'POST',
    body: {
      name: 'Gaps Own Pharmacy', phone: '03002220000', town_id: townId,
      distribution_salesman_id: salesmanId, distribution_customer_type: 'Retail Pharmacy',
      drug_licence_no: 'DL-GAPS-1', drug_licence_expiry: expired, tax_number: '7654321-0',
      strn: 'STRN-GAPS', cnic: '35202-1111111-1', proprietor_name: 'Gaps Owner',
    },
  });
  assert.equal(r.status, 201, r.text);
  ownCustomerId = r.json.id;
  r = await api(tok.admin, '/api/customers', {
    method: 'POST', body: { name: 'Gaps Other Pharmacy', phone: '03003330000' },
  });
  assert.equal(r.status, 201, r.text);
  otherCustomerId = r.json.id;

  // Both document slots on the own customer: PNG licence + PDF NTN.
  r = await uploadDoc(tok.admin, ownCustomerId, 'licence', LIC_PNG, 'licence.png', 'image/png');
  assert.equal(r.status, 201, r.text);
  licenceDocId = r.json.id;
  r = await uploadDoc(tok.admin, ownCustomerId, 'ntn_certificate', NTN_PDF, 'ntn.pdf', 'application/pdf');
  assert.equal(r.status, 201, r.text);
  ntnDocId = r.json.id;

  // Operator PINs: counter 1357, salesman 8642, manager 2468.
  for (const [uid, pin] of [[counterUid, '1357'], [salesmanUid, '8642'], [managerUid, '2468']]) {
    r = await api(tok.admin, '/api/operator-pins/assign', {
      method: 'PUT', body: { type: 'user', id: uid, pin_code: pin, module: 'sale_invoice' },
    });
    assert.equal(r.status, 200, r.text);
  }
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------- GAP B: restricted roles ----------
test('B: counter + salesman denied distribution masters list/create/update/delete; manager allowed', async () => {
  for (const [who, token] of [['counter', tok.counter], ['salesman', tok.salesman]]) {
    for (const pathName of ['/api/distribution/towns', '/api/distribution/salesmen',
      '/api/distribution/companies', '/api/distribution/areas']) {
      const r = await api(token, pathName);
      assert.equal(r.status, 403, `${who} GET ${pathName} -> ${r.status}`);
    }
    for (const pathName of ['/api/distribution/towns', '/api/distribution/salesmen', '/api/distribution/companies']) {
      const r = await api(token, pathName, { method: 'POST', body: { name: 'Nope Town' } });
      assert.equal(r.status, 403, `${who} POST ${pathName} -> ${r.status}`);
    }
    const put = await api(token, `/api/distribution/towns/${townId}`, { method: 'PUT', body: { name: 'Hacked' } });
    assert.equal(put.status, 403, `${who} PUT town`);
    const del = await api(token, `/api/distribution/towns/${townId}`, { method: 'DELETE' });
    assert.equal(del.status, 403, `${who} DELETE town`);
  }
  assert.equal(dbq(`SELECT name FROM distribution_towns WHERE id=${townId};`), 'Gaps Town');
  let r = await api(tok.manager, '/api/distribution/towns');
  assert.equal(r.status, 200, r.text);
  r = await api(tok.manager, '/api/distribution/towns', { method: 'POST', body: { name: 'Manager Town' } });
  assert.equal(r.status, 201, r.text);
  r = await api(tok.admin, '/api/distribution/companies');
  assert.equal(r.status, 200, r.text);
});

test('B: documents — salesman own view/download only, counter none, manage denied salesman/counter, manager manages', async () => {
  // Salesman: own customer list + both downloads byte-identical.
  let r = await api(tok.salesman, `/api/customers/${ownCustomerId}/documents`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.length, 2);
  for (const [docId, bytes] of [[licenceDocId, LIC_PNG], [ntnDocId, NTN_PDF]]) {
    const dl = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/customers/${ownCustomerId}/documents/${docId}/download`,
      { headers: { Authorization: `Bearer ${tok.salesman}` } });
    assert.equal(dl.status, 200);
    assert.ok(Buffer.from(await dl.arrayBuffer()).equals(bytes));
  }
  // Salesman: other customer denied; manage denied even on own.
  r = await api(tok.salesman, `/api/customers/${otherCustomerId}/documents`);
  assert.equal(r.status, 403);
  r = await uploadDoc(tok.salesman, ownCustomerId, 'licence', LIC_PNG, 'x.png', 'image/png');
  assert.equal(r.status, 403);
  r = await api(tok.salesman, `/api/customers/${ownCustomerId}/documents/${licenceDocId}`, { method: 'DELETE' });
  assert.equal(r.status, 403);
  // Counter: no document access at all.
  r = await api(tok.counter, `/api/customers/${ownCustomerId}/documents`);
  assert.equal(r.status, 403);
  const dlCounter = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/customers/${ownCustomerId}/documents/${licenceDocId}/download`,
    { headers: { Authorization: `Bearer ${tok.counter}` } });
  assert.equal(dlCounter.status, 403);
  r = await uploadDoc(tok.counter, ownCustomerId, 'licence', LIC_PNG, 'x.png', 'image/png');
  assert.equal(r.status, 403);
  // Manager: view + manage (upload to other customer, then remove).
  r = await api(tok.manager, `/api/customers/${ownCustomerId}/documents`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.length, 2);
  r = await uploadDoc(tok.manager, otherCustomerId, 'licence', LIC_PNG, 'mgr.png', 'image/png');
  assert.equal(r.status, 201, r.text);
  const mgrDocId = r.json.id;
  r = await api(tok.manager, `/api/customers/${otherCustomerId}/documents/${mgrDocId}`, { method: 'DELETE' });
  assert.equal(r.status, 204, r.text);
});

function saleBody(extra = {}) {
  return {
    invoice_type: 'debit', sale_type: 'wholesale', wholesale_type: 'unit',
    customer_id: ownCustomerId, date: new Date().toISOString().slice(0, 10),
    payment_method: 'cash', gross_amount: 800, total: 800, total_receive: 800,
    items: [{ product_id: productId, pack_size: 10, quantity: 10, price: 80,
      item_discount_percentage: 0, sub_total: 800 }],
    ...extra,
  };
}

test('B: licence Enforce PIN — counter/salesman PIN rejected, manager PIN accepted', async () => {
  // Own customer licence is expired; NTN present, so licence blocks.
  let r = await api(tok.admin, '/api/settings', {
    method: 'POST', body: { distribution_licence_mode: 'enforce' },
  });
  assert.equal(r.status, 200, r.text);
  r = await api(tok.counter, '/api/sale-invoices', { method: 'POST', body: saleBody() });
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.requires_distribution_licence_override, true);
  r = await api(tok.counter, '/api/sale-invoices', { method: 'POST', body: saleBody({ manager_pin: '1357' }) });
  assert.equal(r.status, 422, `counter own PIN must not override: ${r.text}`);
  r = await api(tok.counter, '/api/sale-invoices', { method: 'POST', body: saleBody({ manager_pin: '8642' }) });
  assert.equal(r.status, 422, `salesman PIN must not override: ${r.text}`);
  r = await api(tok.counter, '/api/sale-invoices', { method: 'POST', body: saleBody({ manager_pin: '2468' }) });
  assert.equal(r.status, 201, `manager PIN overrides: ${r.text}`);
  r = await api(tok.admin, '/api/settings', {
    method: 'POST', body: { distribution_licence_mode: 'warn' },
  });
  assert.equal(r.status, 200, r.text);
});

test('B: Business Mode change denied non-admin (incl. sale_system mirror + add-on bypass); admin allowed', async () => {
  // No setting.update at all: plain 403.
  for (const [who, token] of [['counter', tok.counter], ['salesman', tok.salesman]]) {
    const r = await api(token, '/api/settings', { method: 'POST', body: { business_mode: 'retail' } });
    assert.equal(r.status, 403, `${who} business_mode -> ${r.status}`);
    const g = await api(token, '/api/settings');
    assert.equal(g.status, 403, `${who} GET settings (no setting.view) -> ${g.status}`);
  }
  // Manager HAS setting.view/update but is not Admin: mode change denied
  // both directly and through the legacy sale_system mirror.
  let r = await api(tok.manager, '/api/settings');
  assert.equal(r.status, 200, r.text);
  r = await api(tok.manager, '/api/settings', { method: 'POST', body: { business_mode: 'retail' } });
  assert.equal(r.status, 403, `manager business_mode -> ${r.status} ${r.text}`);
  r = await api(tok.manager, '/api/settings', { method: 'POST', body: { sale_system: 'retail' } });
  assert.equal(r.status, 403, `manager sale_system -> ${r.status} ${r.text}`);
  assert.equal(dbq('SELECT business_mode FROM settings WHERE id=1;'), 'both');
  // Re-saving the SAME mode + other settings still works for manager
  // (Settings page posts whole tabs; no blanket lockout).
  r = await api(tok.manager, '/api/settings', {
    method: 'POST', body: { business_mode: 'both', distribution_licence_warn_days: 31 },
  });
  assert.equal(r.status, 200, r.text);
  r = await api(tok.manager, '/api/settings', {
    method: 'POST', body: { distribution_licence_warn_days: 30 },
  });
  assert.equal(r.status, 200, r.text);
  // Admin can switch. Fix B (Malik pricing decision): plain legacy
  // wholesale is free — mode/sale_system switching is NOT paywalled
  // even without the add-on (no one-way door). The Distribution
  // modules/API stay paid-gated (asserted in the fix suite).
  r = await api(tok.admin, '/api/settings', { method: 'POST', body: { business_mode: 'retail' } });
  assert.equal(r.status, 200, r.text);
  dbq('UPDATE settings SET distribution_grandfathered=0 WHERE id=1;');
  r = await api(tok.admin, '/api/settings', { method: 'POST', body: { business_mode: 'both' } });
  assert.equal(r.status, 200, `admin business_mode free wholesale -> ${r.status} ${r.text}`);
  r = await api(tok.admin, '/api/settings', { method: 'POST', body: { sale_system: 'retail' } });
  assert.equal(r.status, 200, r.text);
  r = await api(tok.admin, '/api/settings', { method: 'POST', body: { sale_system: 'retail_wholesale' } });
  assert.equal(r.status, 200, `admin sale_system back to retail+wholesale free -> ${r.status} ${r.text}`);
  assert.equal(dbq('SELECT business_mode FROM settings WHERE id=1;'), 'both');
  dbq('UPDATE settings SET distribution_grandfathered=1 WHERE id=1;');
});

test('B: settings search catalog permission filtering (frontend unit + source guard)', async () => {
  const catalog = await import('../../resources/js/components/settings/settingsCatalog.js');
  const index = catalog.buildSettingsSearchIndex({ includeCity: true });
  const visibleFor = (perms) => {
    const has = (p) => perms.includes(p);
    return index.filter((e) => e.perms.some((p) => has(p)));
  };
  // Counter/salesman (no setting.view): search finds nothing at all.
  for (const perms of [[], ['customer.view', 'sale-invoice.create']]) {
    assert.equal(visibleFor(perms).length, 0);
    assert.equal(catalog.searchSettings('business mode', visibleFor(perms)).length, 0);
    assert.equal(catalog.searchSettings('backup encryption', visibleFor(perms)).length, 0);
  }
  // Manager (setting.view, no backup/field-force/customer-app perms):
  // business mode findable; hidden-perm settings never leak.
  const mgr = visibleFor(['setting.view', 'distribution.manage']);
  assert.ok(catalog.searchSettings('business mode', mgr).some((e) => e.key === 'business_mode'));
  assert.ok(!mgr.some((e) => e.tab === 'bookers'), 'bookers settings hidden');
  assert.ok(!mgr.some((e) => e.tab === 'customer-app'), 'customer-app settings hidden');
  assert.ok(!mgr.some((e) => e.key === 'backup_encryption'), 'backup encryption hidden');
  // Tab list filtering + loading skeleton guard in the page source, so
  // the unfiltered index is never rendered while permissions load.
  const page = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/pages/Setting.jsx'), 'utf8');
  assert.match(page, /entitledTabs\.filter\(\(t\) => t\.perms\.some/);
  assert.match(page, /index\.filter\(\(e\) => e\.perms\.some/);
  assert.match(page, /if \(permsLoading \|\| \(can\.view && loading\)\) return <PageSkeleton/);
  // Business Mode cards disabled for non-admin in the UI (server 403s).
  assert.match(page, /BusinessModeSetting[^>]*disableInputs=\{disableInputs \|\| !isAdminUser\}/);
});

// ---------- GAP A: encrypted backup sidecar ----------
test('A: encrypted backup writes .enc DB + .enc sidecar, no plaintext, offsite copy included', async () => {
  let r = await api(tok.admin, '/api/backups/encryption/setup', {
    method: 'POST', body: { password: ENC_PASSWORD, password_confirmation: ENC_PASSWORD },
  });
  assert.equal(r.status, 200, r.text);
  recoveryKey = r.json.recovery_key;
  r = await api(tok.admin, '/api/backups/encryption/confirm', {
    method: 'POST', body: { recovery_key: recoveryKey },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status.enabled, true);
  // Offsite folder on the schedule row, then a fresh encrypted backup.
  await api(tok.admin, '/api/backups/schedule');
  dbq(`UPDATE backup_schedules SET offsite_path='${OFFSITE_DIR}' WHERE id=(SELECT MAX(id) FROM backup_schedules);`);
  r = await api(tok.admin, '/api/backups', { method: 'POST', body: { type: 'full' } });
  assert.equal(r.status, 201, r.text);
  encBackup = r.json.backup;
  assert.match(encBackup.filename, /\.sqlite\.enc$/);
  assert.equal(encBackup.encrypted, true);
  assert.equal(encBackup.metadata.customer_documents.count, 2);
  assert.equal(encBackup.metadata.customer_documents.encrypted, true);
  assert.match(encBackup.metadata.customer_documents.file, /\.customer-documents\.json\.enc$/);

  const dbFile = path.join(BACKUP_DIR, encBackup.filename);
  const sidecar = path.join(BACKUP_DIR, encBackup.metadata.customer_documents.file);
  assert.ok(fs.existsSync(dbFile), dbFile);
  assert.ok(fs.existsSync(sidecar), sidecar);
  assert.ok(!fs.existsSync(`${dbFile}.customer-documents.json`), 'no plaintext sidecar');
  assert.ok(!fs.readdirSync(BACKUP_DIR).some((f) => f.endsWith('.customer-documents.json')),
    'no plaintext sidecar anywhere in backup dir');
  const sidecarBytes = fs.readFileSync(sidecar);
  for (const marker of ['LICENCE-MARKER-7f3a9c', 'NTN-CERT-MARKER-51bd02',
    'karobar-customer-documents', LIC_PNG.toString('base64').slice(0, 40)]) {
    assert.ok(!sidecarBytes.includes(Buffer.from(marker)), `sidecar leaks ${marker}`);
  }
  assert.ok(!fs.readFileSync(dbFile).subarray(0, 15).toString('utf8').startsWith('SQLite format 3'));
  // Offsite copy carries DB + encrypted sidecar, still no plaintext.
  assert.equal(encBackup.remote_status, 'success', JSON.stringify(encBackup));
  const offsiteFiles = fs.readdirSync(OFFSITE_DIR);
  assert.ok(offsiteFiles.includes(encBackup.filename), offsiteFiles.join(','));
  assert.ok(offsiteFiles.includes(encBackup.metadata.customer_documents.file), offsiteFiles.join(','));
  assert.ok(!offsiteFiles.some((f) => f.endsWith('.customer-documents.json')));
});

test('A: wrong backup password fails without destroying data; correct restore is byte-identical', async () => {
  const docsDir = path.join(STORAGE_DIR, 'customer-documents');
  const storedNames = fs.readdirSync(docsDir).sort();
  assert.equal(storedNames.length, 2);
  // Mutate live state: documents deleted, customer fields changed,
  // marker row added.
  for (const n of storedNames) fs.unlinkSync(path.join(docsDir, n));
  dbq(`UPDATE customers SET name='Mutated Name', drug_licence_no='DL-MUTATED',
       tax_number='0000000-0' WHERE id=${ownCustomerId};
       INSERT INTO categories (name) VALUES ('GAPS-RESTORE-MARKER');`);

  let r = await api(tok.admin, `/api/backups/${encBackup.id}/restore`, {
    method: 'POST', body: { password: 'password', encryption_secret: 'wrong backup password' },
  });
  assert.equal(r.status, 422, r.text);
  assert.equal(dbq(`SELECT name FROM customers WHERE id=${ownCustomerId};`), 'Mutated Name');
  assert.equal(dbq("SELECT COUNT(*) FROM categories WHERE name='GAPS-RESTORE-MARKER';"), '1');
  assert.equal(fs.readdirSync(docsDir).length, 0, 'wrong password restored nothing');

  r = await api(tok.admin, `/api/backups/${encBackup.id}/restore`, {
    method: 'POST', body: { password: 'password', encryption_secret: ENC_PASSWORD },
  });
  assert.equal(r.status, 200, r.text);
  // Documents byte-identical on disk and via download.
  assert.deepEqual(fs.readdirSync(docsDir).sort(), storedNames);
  const bySlot = {};
  for (const n of storedNames) bySlot[n.includes('-licence-') ? 'licence' : 'ntn'] = fs.readFileSync(path.join(docsDir, n));
  assert.ok(bySlot.licence.equals(LIC_PNG));
  assert.ok(bySlot.ntn.equals(NTN_PDF));
  // Customer fields + DB rewound; permissions/sessions intact.
  const cust = await api(tok.admin, `/api/customers/${ownCustomerId}`);
  assert.equal(cust.json.name, 'Gaps Own Pharmacy');
  assert.equal(cust.json.drug_licence_no, 'DL-GAPS-1');
  assert.equal(cust.json.tax_number, '7654321-0');
  assert.equal(dbq("SELECT COUNT(*) FROM categories WHERE name='GAPS-RESTORE-MARKER';"), '0');
  r = await api(tok.manager, '/api/distribution/towns');
  assert.equal(r.status, 200, 'manager distribution.manage intact after restore');
  r = await api(tok.salesman, `/api/customers/${ownCustomerId}/documents`);
  assert.equal(r.status, 200, 'salesman own-document view intact after restore');
  assert.equal(r.json.length, 2);
  r = await api(tok.counter, '/api/distribution/towns');
  assert.equal(r.status, 403, 'counter still denied after restore');
});

test('A: tampered encrypted sidecar fails restore BEFORE the database is rewound', async () => {
  let r = await api(tok.admin, '/api/backups', { method: 'POST', body: { type: 'full' } });
  assert.equal(r.status, 201, r.text);
  const backup = r.json.backup;
  const sidecar = path.join(BACKUP_DIR, backup.metadata.customer_documents.file);
  const buf = fs.readFileSync(sidecar);
  buf[buf.length - 20] ^= 0xff;
  fs.writeFileSync(sidecar, buf);
  dbq(`UPDATE customers SET name='Pre-Tamper-Restore Name' WHERE id=${ownCustomerId};`);
  r = await api(tok.admin, `/api/backups/${backup.id}/restore`, {
    method: 'POST', body: { password: 'password', encryption_secret: ENC_PASSWORD },
  });
  assert.equal(r.status, 422, r.text);
  assert.equal(dbq(`SELECT name FROM customers WHERE id=${ownCustomerId};`),
    'Pre-Tamper-Restore Name', 'DB must not rewind when the document bundle is damaged');
});

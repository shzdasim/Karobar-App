// Server-side Rx validation (gap #3, 2026-12-14): every sale path —
// retail, wholesale, Barcode-POS-shaped API, held-draft convert, edit,
// meta — is blocked 422 without doctor/patient (+ prescription evidence
// for controlled), valid Rx passes, manager override needs reason +
// PIN/password and is audited, non-Rx sales unaffected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3447; // unique: backup-scheduler owns 3441
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `rxval-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent;
let adminToken; let cashierToken;
let customerId; let alpId; let lexId; let panadolId;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
function saleBody(productId, extra = {}) {
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: 100, total: 100, total_receive: 100,
    items: [{ product_id: productId, pack_size: 10, quantity: 10, price: 10, sub_total: 100 }],
    ...extra,
  };
}
const VALID_RX = { doctor_name: 'Dr. Sara Malik', patient_name: 'Malik Asim', prescription_no: 'RX-1001' };

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST RX CAT');
       INSERT INTO brands (name) VALUES ('TEST RX BRAND');
       INSERT INTO customers (name, phone) VALUES ('TEST RX CUSTOMER','03005555555');`);
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST RX CUSTOMER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST RX CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST RX BRAND';"));
  const prod = (code, name, narcotic, schedule, barcode) => dbq(
    `INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price,
       unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price,
       category_id, brand_id, barcode, narcotic, drug_schedule)
     VALUES ('${code}','${name}',10,100000,50,100,5,10,90,9,${catId},${brandId},'${barcode}','${narcotic}','${schedule}');`);
  prod('RXVAL-ALP', 'ALP 5MG', 'yes', 'narcotic', '881001');
  prod('RXVAL-LEX', 'LEXOTAN 3MG', 'no', 'schedule_h', '881002');
  prod('RXVAL-PAN', 'PANADOL', 'no', 'otc', '881003');
  alpId = Number(dbq("SELECT id FROM products WHERE product_code='RXVAL-ALP';"));
  lexId = Number(dbq("SELECT id FROM products WHERE product_code='RXVAL-LEX';"));
  panadolId = Number(dbq("SELECT id FROM products WHERE product_code='RXVAL-PAN';"));
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  dbq("UPDATE settings SET shop_type = 'pharmacy' WHERE id = 1;");
  // Cashier: sale create/update/view only, NO rx-override permission.
  const adminHash = dbq("SELECT password FROM users WHERE email='admin@example.com';");
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST RX CASHIER','rx-cashier@karobar.test','${adminHash}','active');`);
  const cashierId = Number(dbq("SELECT id FROM users WHERE email='rx-cashier@karobar.test';"));
  for (const perm of ['sale-invoice.create', 'sale-invoice.update', 'sale-invoice.view', 'barcode-pos.create']) {
    const pid = Number(dbq(`SELECT id FROM permissions WHERE name='${perm}';`));
    assert.ok(pid, `permission ${perm} seeded`);
    dbq(`INSERT INTO model_has_permissions (permission_id, model_type, model_id) VALUES (${pid}, 'App\\Models\\User', ${cashierId});`);
  }
  // Manager operator PIN for the admin (module sale_invoice).
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const pinHash = bcrypt.hashSync('2468', 10);
  dbq(`INSERT INTO operator_pins (owner_type, owner_id, module, pin_hash) VALUES ('user', ${adminId}, 'sale_invoice', '${pinHash}');`);
  adminToken = await login('admin@example.com', 'password');
  cashierToken = await login('rx-cashier@karobar.test', 'password');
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


test('modes: default off allows, warn allows with rx_warning, invalid mode 422, then enforce', async () => {
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.rx_enforcement_mode, 'off');
  const off = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(alpId) });
  assert.equal(off.status, 201, JSON.stringify(off.json));
  assert.equal(off.json.rx_warning, undefined);
  const bad = await api(adminToken, '/api/settings', { method: 'POST', body: { rx_enforcement_mode: 'strict' } });
  assert.equal(bad.status, 422, JSON.stringify(bad.json));
  const setWarn = await api(adminToken, '/api/settings', { method: 'POST', body: { rx_enforcement_mode: 'warn' } });
  assert.equal(setWarn.status, 200, JSON.stringify(setWarn.json));
  const warn = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(alpId) });
  assert.equal(warn.status, 201, JSON.stringify(warn.json));
  assert.match(warn.json.rx_warning.message, /ALP 5MG/);
  assert.deepEqual(warn.json.rx_warning.missing.sort(), ['doctor_name', 'patient_name', 'prescription']);
  const setEnforce = await api(adminToken, '/api/settings', { method: 'POST', body: { rx_enforcement_mode: 'enforce' } });
  assert.equal(setEnforce.status, 200, JSON.stringify(setEnforce.json));
});

test('retail API bypass blocked: controlled without doctor/patient/prescription', async () => {
  const r = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(alpId) });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.equal(r.json.requires_rx_override, true);
  assert.match(r.json.message, /ALP 5MG/);
  assert.deepEqual(r.json.missing_fields.sort(), ['doctor_name', 'patient_name', 'prescription']);
  assert.equal(dbq('SELECT COUNT(*) FROM sale_invoices;'), '2'); // only off+warn sales above
});

test('wholesale + Barcode-POS-shaped + Schedule H bypasses blocked', async () => {
  const wholesale = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(alpId, { sale_type: 'wholesale' }),
  });
  assert.equal(wholesale.status, 422, JSON.stringify(wholesale.json));
  // POS payload shape: no doctor/patient fields at all.
  const pos = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: { ...saleBody(alpId), remarks: 'High-Speed Barcode POS Checkout', cash_given: 100 },
  });
  assert.equal(pos.status, 422, JSON.stringify(pos.json));
  // Schedule H needs doctor+patient (no prescription evidence required).
  const lex = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(lexId) });
  assert.equal(lex.status, 422, JSON.stringify(lex.json));
  assert.deepEqual(lex.json.missing_fields.sort(), ['doctor_name', 'patient_name']);
  const lexOk = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(lexId, { doctor_name: 'Dr. Sara Malik', patient_name: 'Malik Asim' }),
  });
  assert.equal(lexOk.status, 201, JSON.stringify(lexOk.json));
});

test('valid controlled Rx passes; non-Rx unaffected', async () => {
  const ok = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(alpId, VALID_RX),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const pan = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(panadolId) });
  assert.equal(pan.status, 201, JSON.stringify(pan.json));
});

test('override: reason + manager PIN audited; cashier alone refused', async () => {
  const noReason = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(alpId, { rx_override: true, rx_override_pin: '2468' }),
  });
  assert.equal(noReason.status, 422, JSON.stringify(noReason.json));
  const selfOverride = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(alpId, { rx_override: true, rx_override_reason: 'patient known to shop' }),
  });
  assert.equal(selfOverride.status, 403, JSON.stringify(selfOverride.json));
  const wrongPin = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(alpId, { rx_override: true, rx_override_reason: 'patient known to shop', rx_override_pin: '9999' }),
  });
  assert.equal(wrongPin.status, 403, JSON.stringify(wrongPin.json));
  const ok = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(alpId, { rx_override: true, rx_override_reason: 'prescription seen at counter', rx_override_pin: '2468' }),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const audit = dbq(`SELECT detail FROM actor_events WHERE action='rx_override' AND entity_id=${ok.json.id};`);
  assert.match(audit, /prescription seen at counter/);
  assert.match(audit, /ALP 5MG/);
  // Supervisor password path also works.
  const ok2 = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(alpId, { rx_override: true, rx_override_reason: 'manager approved by phone', supervisor_password: 'password' }),
  });
  assert.equal(ok2.status, 201, JSON.stringify(ok2.json));
});

test('held draft convert blocked, then posts with Rx details', async () => {
  const draft = await api(cashierToken, '/api/invoice-drafts', {
    method: 'POST',
    body: { type: 'sale_retail', payload: saleBody(alpId) },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.json));
  const blocked = await api(cashierToken, `/api/invoice-drafts/${draft.json.id}/post`, { method: 'POST', body: {} });
  assert.equal(blocked.status, 422, JSON.stringify(blocked.json));
  assert.equal(blocked.json.requires_rx_override, true);
  const posted = await api(cashierToken, `/api/invoice-drafts/${draft.json.id}/post`, {
    method: 'POST', body: VALID_RX,
  });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
});

test('edit + meta cannot strip Rx details', async () => {
  const created = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(alpId, VALID_RX),
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.id;
  const inv = await api(cashierToken, `/api/sale-invoices/${id}`);
  assert.equal(inv.status, 200);
  const editBody = {
    ...saleBody(alpId, { doctor_name: '', patient_name: '', prescription_no: '' }),
    posted_number: inv.json.posted_number,
  };
  const edit = await api(cashierToken, `/api/sale-invoices/${id}`, { method: 'PUT', body: editBody });
  assert.equal(edit.status, 422, JSON.stringify(edit.json));
  assert.equal(edit.json.requires_rx_override, true);
  // Meta endpoint (report.sale-detail.edit is admin-held here).
  const meta = await api(adminToken, `/api/sale-invoices/${id}/meta`, {
    method: 'PUT', body: { doctor_name: '', patient_name: '', prescription_no: '' },
  });
  assert.equal(meta.status, 422, JSON.stringify(meta.json));
  const still = await api(cashierToken, `/api/sale-invoices/${id}`);
  assert.equal(still.json.doctor_name, 'Dr. Sara Malik');
});

test('idempotent replay returns original, never a second sale', async () => {
  const body = saleBody(alpId, { ...VALID_RX, idempotency_key: 'rx-idem-1' });
  const first = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body });
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const count = dbq('SELECT COUNT(*) FROM sale_invoices;');
  // Replay with Rx fields stripped (hash excludes them): original answers.
  const replay = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(alpId, { idempotency_key: 'rx-idem-1' }),
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.json));
  assert.equal(replay.json.id, first.json.id);
  assert.equal(dbq('SELECT COUNT(*) FROM sale_invoices;'), count);
  // Blocked attempt does not burn the key: retry with details creates.
  const blocked = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(alpId, { idempotency_key: 'rx-idem-2' }),
  });
  assert.equal(blocked.status, 422);
  const retry = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(alpId, { ...VALID_RX, idempotency_key: 'rx-idem-2' }),
  });
  assert.equal(retry.status, 201, JSON.stringify(retry.json));
});

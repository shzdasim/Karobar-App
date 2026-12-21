// Home / Personal Use HU- (2026-12-14): user-configurable categories,
// stock out at batch cost, journal per treatment (drawings/welfare/
// salary/promotion/consumables), PIN above Rs.2,000 owner exempt,
// controlled note+person, reverse, monthly report, home-customer
// migration preview/convert/archive, permissions.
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
const SERVER_PORT = 3501;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `home-use-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
let server; let agent; let adminToken; let plainToken; let cashierToken;
let productId; let controlledId; let employeeId; let homeCustomerId; let homeInvoiceId;
let familyCatId; let salaryCatId;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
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
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: resp.status, json, text };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
const issue = (token, body) => api(token, '/api/home-issues', { method: 'POST', body });

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');

  dbq(`INSERT INTO categories (name) VALUES ('TEST HU CAT');
       INSERT INTO brands (name) VALUES ('TEST HU BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST HU CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST HU BRAND';"));
  // Panadol-like: pack 10, cost 45/unit (450 pack), retail 50/unit.
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price,
         pack_sale_price, unit_purchase_price, unit_sale_price, avg_price,
         whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('HU-A','TEST HU Panadol',10,1000,450,500,45,50,45,480,48,${catId},${brandId},'HU-A-BC'),
              ('HU-C','TEST HU Controlled',10,100,900,1000,90,100,90,950,95,${catId},${brandId},'HU-C-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='HU-A';"));
  controlledId = Number(dbq("SELECT id FROM products WHERE product_code='HU-C';"));
  dbq(`UPDATE products SET narcotic='yes', drug_schedule='narcotic' WHERE id=${controlledId};`);
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity,
         unit_purchase_price, unit_sale_price, whole_sale_unit_price)
       VALUES (${productId},'EARLY','2027-01-01',900,45,50,48),
              (${productId},'LATE','2028-01-01',100,60,50,48),
              (${controlledId},'CTRL','2027-06-01',100,90,100,95);`);
  dbq(`INSERT INTO employees (employee_code, name, advance_balance)
       VALUES ('HU-EMP-1','TEST HU Staff',0);`);
  employeeId = Number(dbq("SELECT id FROM employees WHERE employee_code='HU-EMP-1';"));

  // Old "home" customer with a fake credit sale: 2 packs billed 1000,
  // cost snapshot 45/unit x 20 = 900, nothing received.
  dbq(`INSERT INTO customers (name, phone) VALUES ('home','03001110001');`);
  homeCustomerId = Number(dbq("SELECT id FROM customers WHERE name='home';"));
  dbq(`INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total,
         total_receive, invoice_type, sale_type, status)
       VALUES (${homeCustomerId},'SI-HOME-1','2026-12-10',1000,1000,0,'credit','retail','posted');`);
  homeInvoiceId = Number(dbq("SELECT id FROM sale_invoices WHERE posted_number='SI-HOME-1';"));
  dbq(`INSERT INTO sale_invoice_items (sale_invoice_id, product_id, pack_size, batch_number,
         quantity, price, sub_total, cost_price_snapshot, pack_quantity, unit_quantity)
       VALUES (${homeInvoiceId},${productId},10,'EARLY',20,50,1000,45,2,0);`);
  dbq(`INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_date, invoice_total, total_received, entry_type)
       VALUES (${homeCustomerId},${homeInvoiceId},'2026-12-10',1000,0,'invoice');`);

  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  const bcrypt = require('bcryptjs');
  dbq(`INSERT INTO operator_pins (owner_type, owner_id, module, pin_hash)
       VALUES ('user',${adminId},'home_issue','${bcrypt.hashSync('1234', 4)}');`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES
       ('TEST HU PLAIN','hu-plain@karobar.test','${adminHash}','active'),
       ('TEST HU CASHIER','hu-cashier@karobar.test','${adminHash}','active');`);
  const cashierId = Number(dbq("SELECT id FROM users WHERE email='hu-cashier@karobar.test';"));
  // Cashier gets create+view only (no approve/manage) via own role.
  dbq(`INSERT INTO roles (name, guard_name) VALUES ('HU Cashier','sanctum');`);
  const roleId = Number(dbq("SELECT id FROM roles WHERE name='HU Cashier';"));
  adminToken = await login('admin@example.com', 'password');
  // First meta call seeds categories + permissions.
  const meta = await api(adminToken, '/api/home-issues/meta');
  assert.equal(meta.status, 200, JSON.stringify(meta.json).slice(0, 300));
  familyCatId = meta.json.categories.find((c) => c.code === 'family_home').id;
  salaryCatId = meta.json.categories.find((c) => c.code === 'staff_salary').id;
  dbq(`INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
       SELECT id, ${roleId} FROM permissions WHERE name IN ('home-issue.view','home-issue.create');`);
  dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id)
       VALUES (${roleId},'App\\Models\\User',${cashierId});`);
  plainToken = await login('hu-plain@karobar.test', 'password');
  cashierToken = await login('hu-cashier@karobar.test', 'password');
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('meta: default categories seeded, threshold 2000, plain user 403', async () => {
  const meta = await api(adminToken, '/api/home-issues/meta');
  assert.equal(meta.json.pin_threshold, 2000);
  assert.equal(meta.json.is_admin, true);
  const names = meta.json.categories.map((c) => c.name);
  for (const n of ['Family / Home', 'Staff (Free)', 'Staff (Salary Deduct)', 'Doctor Sample', 'Shop Use']) {
    assert.ok(names.includes(n), n);
  }
  const plain = await api(plainToken, '/api/home-issues/meta');
  assert.equal(plain.status, 403);
});

test('family issue: stock out at batch cost, drawings journal, no sale', async () => {
  const beforeQty = Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`));
  const r = await issue(adminToken, {
    category_id: familyCatId, person_name: 'Malik',
    items: [{ product_id: productId, pack_qty: 1, unit_qty: 0 }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  assert.match(r.json.posted_number, /^HU-\d{6}$/);
  assert.equal(r.json.total_cost, 450); // 10 units x batch cost 45
  assert.equal(r.json.total_retail, 500);
  assert.equal(r.json.accounting_treatment, 'drawings');
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`)), beforeQty - 10);
  assert.equal(Number(dbq(`SELECT quantity FROM batches WHERE product_id=${productId} AND batch_number='EARLY';`)), 890);
  const journal = dbq(`SELECT je.reference_number || '|' || coa.code || '|' || jel.debit || '|' || jel.credit
    FROM journal_entry_lines jel
    JOIN journal_entries je ON je.id = jel.journal_entry_id
    JOIN chart_of_accounts coa ON coa.id = jel.chart_of_account_id
    WHERE je.reference_type='home_issue' AND je.reference_number='${r.json.posted_number}'
    ORDER BY jel.id;`);
  assert.match(journal, /3200\|450(\.0+)?\|0/);
  assert.match(journal, /1300\|0\|450/);
});

test('user-configurable categories: add own, edit, duplicate 422, delete rules', async () => {
  const created = await api(adminToken, '/api/home-issues/categories', {
    method: 'POST',
    body: { name: 'Brother Home', accounting_treatment: 'drawings', description: 'Bhai ke ghar' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const dup = await api(adminToken, '/api/home-issues/categories', {
    method: 'POST', body: { name: 'brother home', accounting_treatment: 'welfare' },
  });
  assert.equal(dup.status, 422);
  const bad = await api(adminToken, '/api/home-issues/categories', {
    method: 'POST', body: { name: 'X', accounting_treatment: 'magic' },
  });
  assert.equal(bad.status, 422);
  const edited = await api(adminToken, `/api/home-issues/categories/${created.json.id}`, {
    method: 'PUT', body: { name: 'Brother Home', accounting_treatment: 'welfare', is_active: true },
  });
  assert.equal(edited.json.accounting_treatment, 'welfare');
  const del = await api(adminToken, `/api/home-issues/categories/${created.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 204);
  const cashierCreate = await api(cashierToken, '/api/home-issues/categories', {
    method: 'POST', body: { name: 'Cashier Cat', accounting_treatment: 'drawings' },
  });
  assert.equal(cashierCreate.status, 403);
});

test('salary deduct: employee advance balance carries cost, reverse restores', async () => {
  const r = await issue(adminToken, {
    category_id: salaryCatId, person_name: 'TEST HU Staff', employee_id: employeeId,
    items: [{ product_id: productId, pack_qty: 2, unit_qty: 0 }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  assert.equal(r.json.total_cost, 900);
  assert.equal(Number(dbq(`SELECT advance_balance FROM employees WHERE id=${employeeId};`)), 900);
  assert.equal(dbq(`SELECT type || '|' || amount FROM employee_advances WHERE reference_number='${r.json.posted_number}';`), 'advance|900');
  const noEmp = await issue(adminToken, {
    category_id: salaryCatId, person_name: 'Someone',
    items: [{ product_id: productId, pack_qty: 1, unit_qty: 0 }],
  });
  assert.equal(noEmp.status, 422);
  const rev = await api(adminToken, `/api/home-issues/${r.json.id}/reverse`, { method: 'POST', body: {} });
  assert.equal(rev.status, 200, JSON.stringify(rev.json).slice(0, 300));
  assert.equal(rev.json.status, 'reversed');
  assert.equal(Number(dbq(`SELECT advance_balance FROM employees WHERE id=${employeeId};`)), 0);
  const again = await api(adminToken, `/api/home-issues/${r.json.id}/reverse`, { method: 'POST', body: {} });
  assert.equal(again.status, 422);
});

test('PIN above 2000: cashier blocked, wrong PIN blocked, manager PIN passes, owner exempt', async () => {
  // 5 packs = 50 units x 45 = 2250 > 2000.
  const body = {
    category_id: familyCatId, person_name: 'Malik',
    items: [{ product_id: productId, pack_qty: 5, unit_qty: 0 }],
  };
  const blocked = await issue(cashierToken, body);
  assert.equal(blocked.status, 422);
  assert.equal(blocked.json.requires_pin, true);
  const wrong = await issue(cashierToken, { ...body, manager_pin: '9999' });
  assert.equal(wrong.status, 422);
  assert.equal(wrong.json.requires_pin, true);
  const ok = await issue(cashierToken, { ...body, manager_pin: '1234' });
  assert.equal(ok.status, 201, JSON.stringify(ok.json).slice(0, 400));
  assert.equal(ok.json.approval_method, 'manager_pin');
  const owner = await issue(adminToken, body);
  assert.equal(owner.status, 201);
  assert.equal(owner.json.approval_method, 'owner');
  // Below threshold cashier needs no PIN.
  const small = await issue(cashierToken, {
    category_id: familyCatId, person_name: 'Ammi',
    items: [{ product_id: productId, pack_qty: 1, unit_qty: 0 }],
  });
  assert.equal(small.status, 201);
});

test('controlled needs note + person; insufficient stock 422; person required', async () => {
  const noNote = await issue(adminToken, {
    category_id: familyCatId, person_name: 'Malik',
    items: [{ product_id: controlledId, pack_qty: 1, unit_qty: 0 }],
  });
  assert.equal(noNote.status, 422);
  assert.match(noNote.json.message, /note/i);
  const ok = await issue(adminToken, {
    category_id: familyCatId, person_name: 'Malik', note: 'Dr. Test prescription for father',
    items: [{ product_id: controlledId, pack_qty: 1, unit_qty: 0 }],
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json).slice(0, 300));
  const noPerson = await issue(adminToken, {
    category_id: familyCatId, person_name: '  ',
    items: [{ product_id: productId, pack_qty: 1, unit_qty: 0 }],
  });
  assert.equal(noPerson.status, 422);
  const tooMany = await issue(adminToken, {
    category_id: familyCatId, person_name: 'Malik',
    items: [{ product_id: productId, pack_qty: 9999, unit_qty: 0 }],
  });
  assert.equal(tooMany.status, 422);
  assert.match(tooMany.json.message, /Insufficient stock/);
});

test('monthly report: category/person/product totals reconcile', async () => {
  const month = new Date().toISOString().slice(0, 7);
  const r = await api(adminToken, `/api/home-issues/report?month=${month}`);
  assert.equal(r.status, 200);
  const catSum = r.json.by_category.reduce((s, c) => s + c.total_cost, 0);
  const personSum = r.json.by_person.reduce((s, c) => s + c.total_cost, 0);
  assert.equal(Math.round(catSum * 100), Math.round(r.json.summary.total_cost * 100));
  assert.equal(Math.round(personSum * 100), Math.round(r.json.summary.total_cost * 100));
  assert.ok(r.json.by_product.some((p) => Number(p.product_id) === productId));
  assert.ok(r.json.summary.issues >= 4);
});

test('migration: preview, convert, receivable zeroed, customer archived, idempotent', async () => {
  const preview = await api(adminToken, '/api/home-issues/migration/preview');
  assert.equal(preview.status, 200);
  const entry = preview.json.customers.find((c) => c.customer.id === homeCustomerId);
  assert.ok(entry, 'home customer in preview');
  assert.equal(entry.invoice_count, 1);
  assert.equal(entry.total_billed, 1000);
  assert.equal(entry.total_outstanding, 1000);
  assert.equal(entry.total_cost, 900);

  const stockBefore = Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`));
  const conv = await api(adminToken, '/api/home-issues/migration/convert', {
    method: 'POST', body: { customer_id: homeCustomerId },
  });
  assert.equal(conv.status, 200, JSON.stringify(conv.json).slice(0, 400));
  assert.equal(conv.json.converted, 1);
  assert.equal(conv.json.total_cost, 900);
  // Stock does not move on migration (already left at fake sale).
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`)), stockBefore);
  assert.equal(dbq(`SELECT status FROM sale_invoices WHERE id=${homeInvoiceId};`), 'reversed');
  assert.equal(Number(dbq(`SELECT COUNT(*) FROM customer_ledgers WHERE sale_invoice_id=${homeInvoiceId};`)), 0);
  assert.equal(dbq(`SELECT credit_status FROM customers WHERE id=${homeCustomerId};`), 'blocked');
  const hu = dbq(`SELECT posted_number || '|' || total_cost || '|' || source FROM home_issues WHERE migrated_from_invoice_id=${homeInvoiceId};`);
  assert.match(hu, /^HU-\d{6}\|900(\.0+)?\|migration$/);
  // Second convert: nothing left.
  const again = await api(adminToken, '/api/home-issues/migration/convert', {
    method: 'POST', body: { customer_id: homeCustomerId },
  });
  assert.equal(again.json.converted, 0);
  const preview2 = await api(adminToken, '/api/home-issues/migration/preview');
  assert.equal(preview2.json.customers.find((c) => c.customer.id === homeCustomerId).invoice_count, 0);
});

async function makeSaleInvoice({ qty = 10, price = 50, receive = null, type = 'debit', product = null } = {}) {
  const pid = product || productId;
  dbq(`INSERT INTO customers (name, phone) VALUES ('TEST HU Buyer ${Date.now()}-${Math.random()}','03001110002');`);
  const customerId = Number(dbq('SELECT MAX(id) FROM customers;'));
  const total = qty * price;
  const r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: type, sale_type: 'retail', wholesale_type: 'unit',
      customer_id: customerId, date: new Date().toISOString().slice(0, 10),
      payment_method: 'cash', gross_amount: total, total,
      total_receive: receive === null ? total : receive,
      items: [{ product_id: pid, pack_size: 10, pack_quantity: qty / 10, unit_quantity: 0,
        quantity: qty, price, sub_total: total, batch_number: 'EARLY' }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 500));
  return { id: r.json.id || Number(dbq('SELECT MAX(id) FROM sale_invoices;')), customerId, total };
}
const cashBalance = () => Number(dbq(
  "SELECT COALESCE(SUM(current_balance),0) FROM accounts WHERE type='cash';"));

test('sale conversion: paid cash returned, stock stays out, HU at cost, duplicate blocked', async () => {
  const cashBeforeSale = cashBalance();
  const sale = await makeSaleInvoice({ qty: 10 });
  assert.equal(cashBalance(), cashBeforeSale + 500);
  const stockBefore = Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`));
  const preview = await api(adminToken, `/api/sale-invoices/${sale.id}/home-use-preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.json).slice(0, 400));
  assert.equal(preview.json.total_cost, 450);
  assert.equal(preview.json.bill_total, 500);
  assert.equal(preview.json.money_to_return, 500);
  assert.equal(preview.json.outstanding_removed, 0);
  const conv = await api(adminToken, `/api/sale-invoices/${sale.id}/convert-home-use`, {
    method: 'POST', body: { category_id: familyCatId, person_name: 'Malik' },
  });
  assert.equal(conv.status, 201, JSON.stringify(conv.json).slice(0, 500));
  assert.match(conv.json.home_use_number, /^HU-\d{6}$/);
  assert.equal(cashBalance(), cashBeforeSale);
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`)), stockBefore);
  assert.equal(dbq(`SELECT status FROM sale_invoices WHERE id=${sale.id};`), 'reversed');
  assert.equal(dbq(`SELECT source || '|' || total_cost FROM home_issues WHERE migrated_from_invoice_id=${sale.id};`),
    'sale_conversion|450');
  const again = await api(adminToken, `/api/sale-invoices/${sale.id}/convert-home-use`, {
    method: 'POST', body: { category_id: familyCatId, person_name: 'Malik' },
  });
  assert.equal(again.status, 422);
});

test('sale conversion: credit udhar removed, part money returned, ledger gone', async () => {
  const cashBeforeSale = cashBalance();
  const sale = await makeSaleInvoice({ qty: 10, type: 'credit', receive: 200 });
  const preview = await api(adminToken, `/api/sale-invoices/${sale.id}/home-use-preview`);
  assert.equal(preview.json.money_to_return, 200);
  assert.equal(preview.json.outstanding_removed, 300);
  const conv = await api(adminToken, `/api/sale-invoices/${sale.id}/convert-home-use`, {
    method: 'POST', body: { category_id: familyCatId, person_name: 'Ammi' },
  });
  assert.equal(conv.status, 201, JSON.stringify(conv.json).slice(0, 500));
  assert.equal(cashBalance(), cashBeforeSale);
  assert.equal(Number(dbq(`SELECT COUNT(*) FROM customer_ledgers WHERE sale_invoice_id=${sale.id};`)), 0);
});

test('sale conversion: salary category cuts employee advance; controlled needs note', async () => {
  const sale = await makeSaleInvoice({ qty: 10 });
  const before = Number(dbq(`SELECT advance_balance FROM employees WHERE id=${employeeId};`));
  const conv = await api(adminToken, `/api/sale-invoices/${sale.id}/convert-home-use`, {
    method: 'POST',
    body: { category_id: salaryCatId, person_name: 'TEST HU Staff', employee_id: employeeId },
  });
  assert.equal(conv.status, 201, JSON.stringify(conv.json).slice(0, 500));
  assert.equal(Number(dbq(`SELECT advance_balance FROM employees WHERE id=${employeeId};`)), before + 450);

  dbq(`INSERT INTO customers (name) VALUES ('TEST HU Controlled Buyer');`);
  const custId = Number(dbq("SELECT id FROM customers WHERE name='TEST HU Controlled Buyer';"));
  dbq(`INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total,
         total_receive, invoice_type, sale_type, status)
       VALUES (${custId},'SI-HU-CTRL','2026-12-21',1000,1000,0,'credit','retail','posted');`);
  const invId = Number(dbq("SELECT id FROM sale_invoices WHERE posted_number='SI-HU-CTRL';"));
  dbq(`INSERT INTO sale_invoice_items (sale_invoice_id, product_id, pack_size, batch_number,
         quantity, price, sub_total, cost_price_snapshot, pack_quantity, unit_quantity)
       VALUES (${invId},${controlledId},10,'CTRL',10,100,1000,90,1,0);`);
  const preview = await api(adminToken, `/api/sale-invoices/${invId}/home-use-preview`);
  assert.equal(preview.json.controlled, true);
  const noNote = await api(adminToken, `/api/sale-invoices/${invId}/convert-home-use`, {
    method: 'POST', body: { category_id: familyCatId, person_name: 'Malik' },
  });
  assert.equal(noNote.status, 422);
  const ok = await api(adminToken, `/api/sale-invoices/${invId}/convert-home-use`, {
    method: 'POST', body: { category_id: familyCatId, person_name: 'Malik', note: 'Doctor prescription' },
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json).slice(0, 500));
});

test('sale conversion: PIN above threshold for cashier, manager PIN passes', async () => {
  const sale = await makeSaleInvoice({ qty: 50 }); // cost 2250 > 2000
  const blocked = await api(cashierToken, `/api/sale-invoices/${sale.id}/convert-home-use`, {
    method: 'POST', body: { category_id: familyCatId, person_name: 'Malik' },
  });
  assert.equal(blocked.status, 422);
  assert.equal(blocked.json.requires_pin, true);
  assert.equal(dbq(`SELECT status FROM sale_invoices WHERE id=${sale.id};`), 'posted');
  const ok = await api(cashierToken, `/api/sale-invoices/${sale.id}/convert-home-use`, {
    method: 'POST', body: { category_id: familyCatId, person_name: 'Malik', manager_pin: '1234' },
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json).slice(0, 500));
});

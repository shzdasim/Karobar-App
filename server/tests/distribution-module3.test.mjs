// Distribution Module 3 (2026-12-27): Supply / Gatepass lifecycle +
// freight/collection money, Schemes & Rates (bonus rest-bonus,
// precedence, combinable, manual override), late discount + claim,
// scheme report, mode/permission guards, settings. Seeded exact-money
// scenario on scratch SQLite; fake data only, no real records.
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
const SERVER_PORT = 3484;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `dist3-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_STORAGE_DIR = STORAGE_DIR;
process.env.KAROBAR_BACKUP_DIR = path.join(scratchDir, 'backups');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const m3 = require('../src/services/distributionModule3.js');

const day = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toISOString().slice(0, 10);
};
const TODAY = day(0);

// ---------- pure helpers ----------
test('pure: settings defaults, bonus math, scheme selection', () => {
  const s = m3.module3Settings({});
  assert.equal(s.gatepass_enabled, true);
  assert.equal(s.gatepass_cartons_mode, 'warn');
  assert.equal(s.gatepass_freight_mode, 'warn');
  assert.equal(s.gatepass_number_prefix, 'GP');
  assert.equal(s.gatepass_print_a4_copies, 2);
  assert.equal(s.gatepass_print_thermal_copies, 1);
  assert.equal(s.schemes_enabled, true);
  assert.equal(s.scheme_auto_apply, true);
  assert.equal(s.scheme_approval_required, false);
  assert.equal(s.scheme_manual_override_permission, 'schemes.manual-override');
  assert.equal(s.scheme_rest_end_rule, 'carry_forward');
  assert.equal(s.late_discount_approval_required, true);
  // Buy 10 Get 2: qty 25 from zero -> 4 free, rest 5/10.
  assert.deepEqual(m3.bonusMath(0, 25, 10, 2), { sets: 2, bonus_units: 4, rest_after: 5 });
  // Second invoice qty 5 completes the set -> 2 free, rest 0.
  assert.deepEqual(m3.bonusMath(5, 5, 10, 2), { sets: 1, bonus_units: 2, rest_after: 0 });
  assert.deepEqual(m3.bonusMath(0, 9, 10, 2), { sets: 0, bonus_units: 0, rest_after: 9 });
  // Selection: one scheme per line unless combinable (bonus + rate).
  const bonus = { id: 1, kind: 'bonus', tier: 3, combinable: 0, scheme_number: 'SCH-0001' };
  const rate = { id: 2, kind: 'percent', tier: 3, combinable: 0, scheme_number: 'SCH-0002' };
  let sel = m3.selectSchemes([bonus, rate]);
  assert.equal(sel.selected.length, 1);
  assert.match(sel.warning, /2 schemes match/);
  sel = m3.selectSchemes([{ ...bonus, combinable: 1 }, rate]);
  assert.equal(sel.selected.length, 2);
  const rate2 = { id: 3, kind: 'rs_off', tier: 2, combinable: 1, scheme_number: 'SCH-0003' };
  sel = m3.selectSchemes([{ ...rate, combinable: 1 }, rate2]);
  assert.equal(sel.selected.length, 1); // two rate schemes never stack
  // Tier: customer > type > company > default.
  const cust = { id: 7, distribution_customer_type: 'Retail Pharmacy' };
  assert.equal(m3.schemeTier({ customer_id: 7 }, cust), 4);
  assert.equal(m3.schemeTier({ customer_type: 'Retail Pharmacy' }, cust), 3);
  assert.equal(m3.schemeTier({ company_id: 1 }, cust), 2);
  assert.equal(m3.schemeTier({}, cust), 1);
});

// ---------- integration ----------
let server; let agent; let adminToken;
let townA; let salesmanA; let companyA; let companyB;
let productA; let productB; let productC;
let customerA; let customerB; let customerC;
let cashAccountId; let bankAccountId;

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
async function api(token, pathname, { method = 'GET', body = null, form = null } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML/binary */ }
  return { status: resp.status, json, text, headers: resp.headers };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
const stock = (pid) => dbNum(`SELECT quantity FROM products WHERE id=${pid};`);
const batchQty = (batch) => dbNum(`SELECT quantity FROM batches WHERE batch_number='${batch}';`);
const cashBal = () => dbNum(`SELECT current_balance FROM accounts WHERE id=${cashAccountId};`);
const restProgress = (cust, pid) => dbNum(
  `SELECT COALESCE(SUM(progress_qty),0) FROM distribution_rest_bonus_balances
    WHERE customer_id=${cust} AND product_id=${pid};`);
const invoiceDue = (invId) => dbNum(
  `SELECT total - total_receive FROM sale_invoices WHERE id=${invId};`);
const unapplied = (cust) => dbNum(
  `SELECT COALESCE(SUM(unapplied_amount),0) FROM payments
    WHERE party_type='customer' AND party_id=${cust}
      AND status='posted' AND reversed_at IS NULL;`);

async function sale(customerId, items, extra = {}) {
  const total = items.reduce((sum, i) => sum + i.quantity * i.price
    * (1 - (i.item_discount_percentage || 0) / 100), 0);
  const res = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: 'wholesale', wholesale_type: 'unit',
      customer_id: customerId, date: TODAY, payment_method: 'cash',
      gross_amount: total, total, total_receive: 0,
      items: items.map((i) => ({
        pack_size: 10, item_discount_percentage: 0,
        sub_total: i.quantity * i.price, ...i,
      })),
      ...extra,
    },
  });
  assert.equal(res.status, 201, res.text);
  // Create response carries id + scheme_tags; total truth is in DB.
  res.json.total = dbNum(`SELECT total FROM sale_invoices WHERE id=${res.json.id};`);
  return res.json;
}
async function declareScheme(body) {
  const r = await api(adminToken, '/api/distribution/schemes', { method: 'POST', body });
  assert.equal(r.status, 201, r.text);
  return r.json;
}
async function gatepassAction(id, action, body = {}) {
  return api(adminToken, `/api/distribution/gatepasses/${id}/${action}`, { method: 'POST', body });
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  adminToken = await login('admin@example.com', 'password');

  dbq(`UPDATE settings SET business_mode='both', sale_system='retail_wholesale',
       distribution_grandfathered=1 WHERE id=1;`);
  dbq(`INSERT INTO categories (name) VALUES ('M3 CAT');
       INSERT INTO brands (name) VALUES ('M3 BRAND A'), ('M3 BRAND B'), ('M3 BRAND UNLINKED');
       INSERT INTO suppliers (name) VALUES ('M3 SUPPLIER A'), ('M3 SUPPLIER B');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='M3 CAT';"));
  const brandA = Number(dbq("SELECT id FROM brands WHERE name='M3 BRAND A';"));
  const brandB = Number(dbq("SELECT id FROM brands WHERE name='M3 BRAND B';"));
  const brandC = Number(dbq("SELECT id FROM brands WHERE name='M3 BRAND UNLINKED';"));
  const supplierA = Number(dbq("SELECT id FROM suppliers WHERE name='M3 SUPPLIER A';"));
  const supplierB = Number(dbq("SELECT id FROM suppliers WHERE name='M3 SUPPLIER B';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('M3-A','M3 PRODUCT A',10,100000,500,1000,50,100,800,80,${catId},${brandA},'M3-A-BC'),
              ('M3-B','M3 PRODUCT B',10,100000,200,400,20,40,320,32,${catId},${brandB},'M3-B-BC'),
              ('M3-C','M3 PRODUCT C',10,100000,100,200,10,20,160,16,${catId},${brandC},'M3-C-BC');`);
  productA = Number(dbq("SELECT id FROM products WHERE product_code='M3-A';"));
  productB = Number(dbq("SELECT id FROM products WHERE product_code='M3-B';"));
  productC = Number(dbq("SELECT id FROM products WHERE product_code='M3-C';"));
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_purchase_price)
       VALUES (${productA},'M3-BA1','${day(365)}',100000,50),
              (${productB},'M3-BB1','${day(365)}',100000,20),
              (${productC},'M3-BC1','${day(365)}',100000,10);`);

  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  cashAccountId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  dbq(`INSERT INTO accounts (name, type, opening_balance, current_balance, is_active, is_default)
       VALUES ('M3 BANK','bank',50000,50000,1,0);`);
  bankAccountId = Number(dbq("SELECT id FROM accounts WHERE name='M3 BANK';"));
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));

  let r = await api(adminToken, '/api/distribution/salesmen', {
    method: 'POST', body: { name: 'M3 Supply Man Ali', mobile: '03001110001', role: 'both' },
  });
  assert.equal(r.status, 201, r.text); salesmanA = r.json.id;
  r = await api(adminToken, '/api/distribution/towns', {
    method: 'POST', body: { name: 'M3 Town Alpha', default_salesman_id: salesmanA, areas: ['Main Bazaar'] },
  });
  assert.equal(r.status, 201, r.text); townA = r.json.id;
  r = await api(adminToken, '/api/distribution/companies', {
    method: 'POST', body: { name: 'M3 Company A', default_supplier_id: supplierA, brand_ids: [brandA] },
  });
  assert.equal(r.status, 201, r.text); companyA = r.json.id;
  r = await api(adminToken, '/api/distribution/companies', {
    method: 'POST', body: { name: 'M3 Company B', default_supplier_id: supplierB, brand_ids: [brandB] },
  });
  assert.equal(r.status, 201, r.text); companyB = r.json.id;

  const mkCustomer = async (body) => {
    const res = await api(adminToken, '/api/customers', { method: 'POST', body });
    assert.equal(res.status, 201, res.text);
    return res.json.id;
  };
  customerA = await mkCustomer({
    name: 'M3 Pharmacy Alpha', phone: '03002220001',
    distribution_customer_type: 'Retail Pharmacy',
    town_id: townA, distribution_salesman_id: salesmanA,
    credit_limit: 500000, credit_days: 15,
    drug_licence_no: 'M3-LIC-001', tax_number: 'M3-NTN-001',
  });
  customerB = await mkCustomer({
    name: 'M3 Pharmacy Beta', phone: '03002220002',
    distribution_customer_type: 'Wholesale',
    town_id: townA, distribution_salesman_id: salesmanA,
    credit_limit: 500000, credit_days: 30,
  });
  customerC = await mkCustomer({
    name: 'M3 Walk Pharmacy', phone: '03002220003', credit_limit: 500000,
  });
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('settings: Module 3 defaults + validation + save round-trip', async () => {
  let r = await api(adminToken, '/api/settings');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.distribution_gatepass_enabled, 1);
  assert.equal(r.json.distribution_gatepass_cartons_mode, 'warn');
  assert.equal(r.json.distribution_gatepass_freight_mode, 'warn');
  assert.equal(r.json.distribution_gatepass_number_prefix, 'GP');
  assert.equal(r.json.distribution_gatepass_print_a4_copies, 2);
  assert.equal(r.json.distribution_gatepass_print_thermal_copies, 1);
  assert.equal(r.json.distribution_schemes_enabled, 1);
  assert.equal(r.json.distribution_scheme_auto_apply, 1);
  assert.equal(r.json.distribution_scheme_approval_required, 0);
  assert.equal(r.json.distribution_scheme_manual_override_permission, 'schemes.manual-override');
  assert.equal(r.json.distribution_scheme_rest_end_rule, 'carry_forward');
  assert.equal(r.json.distribution_late_discount_approval_required, 1);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_gatepass_cartons_mode: 'nonsense' },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_scheme_rest_end_rule: 'nonsense' },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_gatepass_print_a4_copies: 99 },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_gatepass_number_prefix: 'GPX' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.distribution_gatepass_number_prefix, 'GPX');
  await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_gatepass_number_prefix: 'GP' },
  });
});

let bonusScheme; let saleBonus1; let saleBonus2;

test('scheme bonus: Buy 10 Get 2, qty 25 => 4 free + rest 5/10; second invoice completes', async () => {
  bonusScheme = await declareScheme({
    name: 'M3 Buy 10 Get 2 Retail', kind: 'bonus', applies_scope: 'product',
    applies_id: productA, company_id: companyA,
    customer_type: 'Retail Pharmacy', buy_qty: 10, get_qty: 2,
    valid_from: day(-1), valid_to: day(30),
  });
  assert.match(bonusScheme.scheme_number, /^SCH-\d{4}$/);
  assert.equal(bonusScheme.approval_status, 'approved'); // approval default OFF
  assert.equal(bonusScheme.offer_label, 'Buy 10 Get 2 Free');

  const stockBefore = stock(productA);
  saleBonus1 = await sale(customerA, [{
    product_id: productA, quantity: 25, price: 80, batch_number: 'M3-BA1',
  }]);
  assert.equal(Number(saleBonus1.total), 2000); // bonus at Rs 0
  assert.equal(saleBonus1.scheme_tags.length, 1);
  assert.match(saleBonus1.scheme_tags[0].label, /4 free, rest 5\/10/);
  assert.equal(dbNum(`SELECT bonus FROM sale_invoice_items WHERE sale_invoice_id=${saleBonus1.id};`), 4);
  assert.equal(stock(productA), stockBefore - 29); // paid + bonus deduct once
  assert.equal(restProgress(customerA, productA), 5);

  // Rest-bonus owed screen data.
  let r = await api(adminToken, '/api/distribution/rest-bonus');
  assert.equal(r.status, 200, r.text);
  const restRow = r.json.rows.find((x) => x.customer_id === customerA && x.product_id === productA);
  assert.ok(restRow, JSON.stringify(r.json.rows));
  assert.equal(restRow.progress_qty, 5);
  assert.equal(restRow.packs_to_go, 5);
  assert.equal(restRow.expected_free_units, 1);
  assert.equal(restRow.hint, '5 more = 2 free');

  // Price list: declared for Retail Pharmacy, default for Wholesale.
  r = await api(adminToken, '/api/distribution/price-list');
  assert.equal(r.status, 200, r.text);
  const priceRow = r.json.rows.find((x) => x.product_id === productA);
  assert.equal(priceRow.default_pack_rate, 800);
  assert.equal(priceRow.cells['Retail Pharmacy'].is_declared, true);
  assert.match(priceRow.cells['Retail Pharmacy'].scheme_label, /Buy 10 Get 2/);
  assert.equal(priceRow.cells.Wholesale.is_declared, false);
  assert.equal(priceRow.cells.Wholesale.pack_rate, 800);
  r = await api(adminToken, '/api/distribution/price-list?format=csv');
  assert.match(r.text, /M3 PRODUCT A/);
  assert.match(r.headers.get('content-type'), /text\/csv/);

  const stockBefore2 = stock(productA);
  saleBonus2 = await sale(customerA, [{
    product_id: productA, quantity: 5, price: 80, batch_number: 'M3-BA1',
  }]);
  assert.equal(Number(saleBonus2.total), 400);
  assert.match(saleBonus2.scheme_tags[0].label, /2 free, rest 0\/10/);
  assert.equal(dbNum(`SELECT bonus FROM sale_invoice_items WHERE sale_invoice_id=${saleBonus2.id};`), 2);
  assert.equal(stock(productA), stockBefore2 - 7);
  assert.equal(restProgress(customerA, productA), 0);

  // GET invoice carries line tags.
  r = await api(adminToken, `/api/sale-invoices/${saleBonus1.id}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.scheme_tags.length, 1);
  assert.match(r.json.scheme_tags[0].label, /4 free, rest 5\/10/);
});

test('scheme reversal: invoice reverse restores rest exactly; sale return claws back', async () => {
  // Reverse second invoice: rest goes 0 -> 5, stock back, application reversed.
  const stockBefore = stock(productA);
  let r = await api(adminToken, `/api/sale-invoices/${saleBonus2.id}/reverse`, {
    method: 'POST', body: { reason: 'M3 test reversal' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(restProgress(customerA, productA), 5);
  assert.equal(stock(productA), stockBefore + 7);
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_scheme_applications
      WHERE invoice_id=${saleBonus2.id} AND status='reversed';`), 1);

  // Partial sale return of 5 paid units on first invoice: net paid 20
  // still earns 4 free; rest 5 -> 0, no bonus clawback yet.
  r = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerA, sale_invoice_id: saleBonus1.id, date: TODAY,
      settlement_mode: 'credit_note',
      items: [{ product_id: productA, unit_return_quantity: 5, unit_sale_price: 80, batch_number: 'M3-BA1' }],
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(restProgress(customerA, productA), 0);
  assert.equal(dbNum(
    `SELECT bonus_clawed FROM distribution_scheme_applications
      WHERE invoice_id=${saleBonus1.id} AND kind='bonus';`), 0);

  // Return 10 more: net paid 10 earns 2 free, so 2 bonus clawed, rest 0.
  r = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerA, sale_invoice_id: saleBonus1.id, date: TODAY,
      settlement_mode: 'credit_note',
      items: [{ product_id: productA, unit_return_quantity: 10, unit_sale_price: 80, batch_number: 'M3-BA1' }],
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(restProgress(customerA, productA), 0);
  assert.equal(dbNum(
    `SELECT bonus_clawed FROM distribution_scheme_applications
      WHERE invoice_id=${saleBonus1.id} AND kind='bonus';`), 2);
});

test('scheme edit: invoice update supersedes and reapplies without double rest', async () => {
  // Fresh customer B is Wholesale; declare type scheme for product B.
  const scheme = await declareScheme({
    name: 'M3 Buy 10 Get 2 Wholesale B', kind: 'bonus', applies_scope: 'product',
    applies_id: productB, company_id: companyB,
    customer_type: 'Wholesale', buy_qty: 10, get_qty: 2,
    valid_from: day(-1), valid_to: day(30),
  });
  const inv = await sale(customerB, [{
    product_id: productB, quantity: 25, price: 32, batch_number: 'M3-BB1',
  }]);
  assert.equal(restProgress(customerB, productB), 5);
  // Edit qty 25 -> 15: bonus 2, rest 5 (not 5+5 double-counted).
  const r = await api(adminToken, `/api/sale-invoices/${inv.id}`, {
    method: 'PUT',
    body: {
      invoice_type: 'credit', sale_type: 'wholesale', wholesale_type: 'unit',
      customer_id: customerB, date: TODAY, payment_method: 'cash',
      posted_number: inv.posted_number,
      gross_amount: 480, total: 480, total_receive: 0,
      items: [{
        product_id: productB, pack_size: 10, quantity: 15, price: 32,
        item_discount_percentage: 0, sub_total: 480, batch_number: 'M3-BB1',
      }],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(dbNum(`SELECT bonus FROM sale_invoice_items WHERE sale_invoice_id=${inv.id};`), 2);
  assert.equal(restProgress(customerB, productB), 5);
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_scheme_applications
      WHERE invoice_id=${inv.id} AND status='superseded';`), 1);
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_scheme_applications
      WHERE invoice_id=${inv.id} AND status='applied';`), 1);
  // Deactivate so later product-B sales are clean.
  await api(adminToken, `/api/distribution/schemes/${scheme.id}`, {
    method: 'PUT', body: { is_active: false },
  });
});

test('precedence: customer > type > company > default; newest same-tier wins', async () => {
  // Product C (unlinked brand): default special rate 150/pack (15/unit),
  // company scheme needs company brand link, so use scope company on
  // company A with product A instead for the company tier below.
  const mk = (body) => declareScheme({
    kind: 'special_rate', applies_scope: 'product', applies_id: productC,
    valid_from: day(-1), valid_to: day(30), ...body,
  });
  const def = await mk({ name: 'M3 Default Rate C', special_rate: 150 });
  const type = await mk({
    name: 'M3 Type Rate C', special_rate: 140, customer_type: 'Retail Pharmacy',
  });
  const cust = await mk({
    name: 'M3 Customer Rate C', special_rate: 130, customer_id: customerA,
  });
  // Customer A (Retail Pharmacy + specific): 130/pack = 13/unit x10 = 130.
  let inv = await sale(customerA, [{
    product_id: productC, quantity: 10, price: 16, batch_number: 'M3-BC1',
  }]);
  assert.equal(Number(inv.total), 130);
  assert.equal(inv.scheme_tags[0].rate_source, 'customer');
  // Customer B (Wholesale, no type scheme): default 150.
  inv = await sale(customerB, [{
    product_id: productC, quantity: 10, price: 16, batch_number: 'M3-BC1',
  }]);
  assert.equal(Number(inv.total), 150);
  assert.equal(inv.scheme_tags[0].rate_source, 'default');
  // Deactivate customer scheme: type rate 140 wins for customer A.
  await api(adminToken, `/api/distribution/schemes/${cust.id}`, {
    method: 'PUT', body: { is_active: false },
  });
  inv = await sale(customerA, [{
    product_id: productC, quantity: 10, price: 16, batch_number: 'M3-BC1',
  }]);
  assert.equal(Number(inv.total), 140);
  assert.equal(inv.scheme_tags[0].rate_source, 'customer_type');
  // Newest same-tier (type) scheme wins with warning.
  const type2 = await mk({
    name: 'M3 Type Rate C Newer', special_rate: 120, customer_type: 'Retail Pharmacy',
  });
  inv = await sale(customerA, [{
    product_id: productC, quantity: 10, price: 16, batch_number: 'M3-BC1',
  }]);
  assert.equal(Number(inv.total), 120);
  assert.match(inv.scheme_tags[0].warning || '', /schemes match/);
  for (const s of [def, type, type2]) {
    await api(adminToken, `/api/distribution/schemes/${s.id}`, {
      method: 'PUT', body: { is_active: false },
    });
  }
  // Company tier: company-scope percent on company A (brand A = product A)
  // beats nothing/default for Wholesale customer B.
  const comp = await declareScheme({
    name: 'M3 Company A 10pct', kind: 'percent', applies_scope: 'company',
    applies_id: companyA, percent: 10, valid_from: day(-1), valid_to: day(30),
  });
  inv = await sale(customerB, [{
    product_id: productA, quantity: 10, price: 80, batch_number: 'M3-BA1',
  }]);
  assert.equal(Number(inv.total), 720); // 800 - 10%
  assert.equal(inv.scheme_tags[0].rate_source, 'company');
  await api(adminToken, `/api/distribution/schemes/${comp.id}`, {
    method: 'PUT', body: { is_active: false },
  });
});

test('percent, Rs-off, special-rate totals exact; combinable vs not; validity', async () => {
  // Percent 10% on product B for customer C: 10 x 32 = 320 -> 288.
  let s = await declareScheme({
    name: 'M3 Percent B', kind: 'percent', applies_scope: 'product',
    applies_id: productB, customer_id: customerC, percent: 10,
    valid_from: day(-1), valid_to: day(30),
  });
  let inv = await sale(customerC, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]);
  assert.equal(Number(inv.total), 288);
  await api(adminToken, `/api/distribution/schemes/${s.id}`, {
    method: 'PUT', body: { is_active: false },
  });
  // Rs off 20/pack on product B: 10 units = 1 pack -> 320-20=300.
  s = await declareScheme({
    name: 'M3 RsOff B', kind: 'rs_off', applies_scope: 'product',
    applies_id: productB, customer_id: customerC, rs_off: 20,
    valid_from: day(-1), valid_to: day(30),
  });
  inv = await sale(customerC, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]);
  assert.equal(Number(inv.total), 300);
  await api(adminToken, `/api/distribution/schemes/${s.id}`, {
    method: 'PUT', body: { is_active: false },
  });
  // Combinable bonus + percent both apply; non-combinable only primary.
  const bonus = await declareScheme({
    name: 'M3 Combo Bonus B', kind: 'bonus', applies_scope: 'product',
    applies_id: productB, customer_id: customerC, buy_qty: 10, get_qty: 2,
    combinable: true, valid_from: day(-1), valid_to: day(30),
  });
  const pct = await declareScheme({
    name: 'M3 Combo Percent B', kind: 'percent', applies_scope: 'product',
    applies_id: productB, customer_id: customerC, percent: 10,
    valid_from: day(-1), valid_to: day(30),
  });
  inv = await sale(customerC, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]);
  assert.equal(Number(inv.total), 288); // percent applied
  assert.equal(dbNum(`SELECT bonus FROM sale_invoice_items WHERE sale_invoice_id=${inv.id};`), 2);
  await api(adminToken, `/api/distribution/schemes/${bonus.id}`, {
    method: 'PUT', body: { combinable: false },
  });
  inv = await sale(customerC, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]);
  // Only one of bonus/percent applies now.
  const bonusUnits = dbNum(`SELECT bonus FROM sale_invoice_items WHERE sale_invoice_id=${inv.id};`);
  assert.ok((Number(inv.total) === 320 && bonusUnits === 2)
    || (Number(inv.total) === 288 && bonusUnits === 0),
  `total=${inv.total} bonus=${bonusUnits}`);
  for (const x of [bonus, pct]) {
    await api(adminToken, `/api/distribution/schemes/${x.id}`, {
      method: 'PUT', body: { is_active: false },
    });
  }
  // Validity: expired scheme does not apply; future scheme does not apply.
  const expired = await declareScheme({
    name: 'M3 Expired Percent B', kind: 'percent', applies_scope: 'product',
    applies_id: productB, customer_id: customerC, percent: 50,
    valid_from: day(-30), valid_to: day(-1),
  });
  inv = await sale(customerC, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]);
  assert.equal(Number(inv.total), 320);
  const future = await declareScheme({
    name: 'M3 Future Percent B', kind: 'percent', applies_scope: 'product',
    applies_id: productB, customer_id: customerC, percent: 50,
    valid_from: day(1), valid_to: day(30),
  });
  inv = await sale(customerC, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]);
  assert.equal(Number(inv.total), 320);
  for (const x of [expired, future]) {
    await api(adminToken, `/api/distribution/schemes/${x.id}`, {
      method: 'PUT', body: { is_active: false },
    });
  }
});

test('scheme approval ON: draft does not apply until approved', async () => {
  await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_scheme_approval_required: 1 },
  });
  const s = await declareScheme({
    name: 'M3 Approval Percent C', kind: 'percent', applies_scope: 'product',
    applies_id: productC, customer_id: customerC, percent: 25,
    valid_from: day(-1), valid_to: day(30),
  });
  assert.equal(s.approval_status, 'draft');
  let inv = await sale(customerC, [{
    product_id: productC, quantity: 10, price: 16, batch_number: 'M3-BC1',
  }]);
  assert.equal(Number(inv.total), 160); // draft: no discount
  const r = await api(adminToken, `/api/distribution/schemes/${s.id}/approve`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.approval_status, 'approved');
  inv = await sale(customerC, [{
    product_id: productC, quantity: 10, price: 16, batch_number: 'M3-BC1',
  }]);
  assert.equal(Number(inv.total), 120); // 160 - 25%
  await api(adminToken, `/api/distribution/schemes/${s.id}`, {
    method: 'PUT', body: { is_active: false },
  });
  await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_scheme_approval_required: 0 },
  });
});

async function mkUser(email, perms) {
  const adminHash = dbq("SELECT password FROM users WHERE email='admin@example.com';");
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('M3 ${email}','${email}','${adminHash}','active');`);
  const uid = Number(dbq(`SELECT id FROM users WHERE email='${email}';`));
  dbq(`INSERT INTO roles (name, guard_name) VALUES ('M3-${email}', 'sanctum');`);
  const roleId = Number(dbq(`SELECT id FROM roles WHERE name='M3-${email}';`));
  for (const perm of perms) {
    dbq(`INSERT INTO role_has_permissions (permission_id, role_id)
         SELECT id, ${roleId} FROM permissions WHERE name='${perm}';`);
  }
  dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id)
       VALUES (${roleId}, 'App\\Models\\User', ${uid});`);
  return login(email, 'password');
}

test('manual override: permission required, rate kept, audit recorded', async () => {
  const s = await declareScheme({
    name: 'M3 Manual Guard Percent C', kind: 'percent', applies_scope: 'product',
    applies_id: productC, customer_id: customerC, percent: 10,
    valid_from: day(-1), valid_to: day(30),
  });
  // User with sale create but no manual-override permission: blocked.
  const noOverride = await mkUser('m3-nooverride@karobar.test',
    ['sale-invoice.create', 'sale-invoice.view']);
  let r = await api(noOverride, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: 'wholesale', wholesale_type: 'unit',
      customer_id: customerC, date: TODAY, payment_method: 'cash',
      gross_amount: 150, total: 150, total_receive: 0,
      items: [{
        product_id: productC, pack_size: 10, quantity: 10, price: 15,
        pack_price: 150, manual_rate: true, item_discount_percentage: 0,
        sub_total: 150, batch_number: 'M3-BC1',
      }],
    },
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.text, /Manual rate/);
  // Admin (has permission): manual 150 kept, scheme 10% NOT applied on top.
  const inv = await sale(customerC, [{
    product_id: productC, quantity: 10, price: 15, pack_price: 150,
    manual_rate: true, batch_number: 'M3-BC1',
  }]);
  assert.equal(Number(inv.total), 150);
  assert.equal(inv.scheme_tags[0].label, 'Manual Rate');
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_scheme_audit
      WHERE invoice_id=${inv.id} AND event='manual_rate_override';`), 1);
  await api(adminToken, `/api/distribution/schemes/${s.id}`, {
    method: 'PUT', body: { is_active: false },
  });
});

let gpInvoice; let gpMain;

test('gatepass: stock once across book/pack/issue/out/close; split + guards', async () => {
  // Deactivate bonus scheme so this invoice is plain: 20 x 80 = 1600.
  await api(adminToken, `/api/distribution/schemes/${bonusScheme.id}`, {
    method: 'PUT', body: { is_active: false },
  });
  gpInvoice = await sale(customerA, [{
    product_id: productA, quantity: 20, price: 80, batch_number: 'M3-BA1',
  }]);
  assert.equal(Number(gpInvoice.total), 1600);
  const stockAfterInvoice = stock(productA);
  const batchAfterInvoice = batchQty('M3-BA1');

  // Candidates show remaining 20.
  let r = await api(adminToken,
    `/api/distribution/gatepasses/candidates?customer_id=${customerA}`);
  assert.equal(r.status, 200, r.text);
  const cand = r.json.candidates.find((c) => c.invoice_id === gpInvoice.id);
  assert.ok(cand);
  assert.equal(cand.lines[0].remaining_qty, 20);
  const itemId = cand.lines[0].invoice_item_id;

  // Split: first gatepass 12 units.
  r = await api(adminToken, '/api/distribution/gatepasses', {
    method: 'POST',
    body: {
      customer_id: customerA, supply_date: TODAY,
      invoices: [{ invoice_id: gpInvoice.id, items: [{ invoice_item_id: itemId, qty: 12 }] }],
      vehicle_no: 'M3-VEH-1', driver_name: 'M3 Driver',
    },
  });
  assert.equal(r.status, 201, r.text);
  gpMain = r.json;
  assert.match(gpMain.gatepass_number, /^GP-\d{4}-\d{5}$/);
  assert.equal(gpMain.status, 'booked');
  assert.equal(gpMain.goods_value, 960);
  assert.equal(gpMain.to_collect, 960);
  assert.equal(stock(productA), stockAfterInvoice); // never re-deducts

  // Over-assignment blocked (12 + 9 > 20).
  r = await api(adminToken, '/api/distribution/gatepasses', {
    method: 'POST',
    body: {
      customer_id: customerA, supply_date: TODAY,
      invoices: [{ invoice_id: gpInvoice.id, items: [{ invoice_item_id: itemId, qty: 9 }] }],
    },
  });
  assert.equal(r.status, 422, r.text);
  // Wrong customer blocked.
  r = await api(adminToken, '/api/distribution/gatepasses', {
    method: 'POST',
    body: { customer_id: customerB, supply_date: TODAY, invoice_ids: [gpInvoice.id] },
  });
  assert.equal(r.status, 422, r.text);
  // State guards: issue/close before pack blocked.
  r = await gatepassAction(gpMain.id, 'issue');
  assert.equal(r.status, 422, r.text);
  r = await gatepassAction(gpMain.id, 'close', { items: [] });
  assert.equal(r.status, 422, r.text);
  r = await gatepassAction(gpMain.id, 'out');
  assert.equal(r.status, 422, r.text);

  // Packing: batch mismatch blocked; short without reason blocked.
  const gpItemId = gpMain.items[0].id;
  r = await gatepassAction(gpMain.id, 'pack', {
    items: [{ id: gpItemId, packed_qty: 12, carton_no: '1', batch_number: 'WRONG' }],
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.text, /does not match invoice batch/);
  r = await gatepassAction(gpMain.id, 'pack', {
    items: [{ id: gpItemId, packed_qty: 10, carton_no: '1', batch_number: 'M3-BA1' }],
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.text, /short 2/);
  // Pack 10, short 2 with reason -> backorder, status packed, 1 carton.
  r = await gatepassAction(gpMain.id, 'pack', {
    items: [{
      id: gpItemId, packed_qty: 10, carton_no: '1', batch_number: 'M3-BA1',
      short_reason: 'Stock shortage',
    }],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'packed');
  assert.equal(r.json.cartons, 1);
  assert.equal(stock(productA), stockAfterInvoice);
  r = await api(adminToken, '/api/distribution/backorders');
  const bo = r.json.backorders.find((b) => b.gatepass_id === gpMain.id);
  assert.ok(bo);
  assert.equal(bo.qty, 2);
  assert.equal(bo.reason, 'Stock shortage');

  // Issue with Warn settings: transporter/builty missing -> warning, proceeds.
  r = await gatepassAction(gpMain.id, 'issue');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'issued');
  assert.ok(r.json.warnings.length >= 1);
  // Out, then cancel blocked.
  r = await gatepassAction(gpMain.id, 'out');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'out');
  r = await gatepassAction(gpMain.id, 'cancel', { reason: 'try' });
  assert.equal(r.status, 422, r.text);
  assert.match(r.text, /cannot be cancelled/);
  assert.equal(stock(productA), stockAfterInvoice);
  assert.equal(batchQty('M3-BA1'), batchAfterInvoice);
});

test('gatepass close: partial, good restock same batch, damaged quarantine, short collection', async () => {
  const stockBefore = stock(productA);
  const batchBefore = batchQty('M3-BA1');
  const cashBefore = cashBal();
  const dueBefore = invoiceDue(gpInvoice.id);
  // Packed 10: deliver 7, return good 2, damaged 1. Collect 500 cash.
  const gpItemId = gpMain.items[0].id;
  const r = await gatepassAction(gpMain.id, 'close', {
    items: [{
      id: gpItemId, delivered_qty: 7, returned_good_qty: 2, returned_damaged_qty: 1,
    }],
    collected_amount: 500,
    collection: { amount: 500, method: 'cash' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'partial');
  assert.equal(r.json.collected_amount, 500);
  // Return credit: 3 paid units x 80 = 240. Short = 960 - 500 - 240 = 220.
  assert.equal(r.json.short_amount, 220);
  assert.equal(r.json.sale_returns.length, 1);
  assert.equal(r.json.sale_returns[0].total, 240);
  // Good 2 restocked same batch; damaged 1 NOT saleable.
  assert.equal(stock(productA), stockBefore + 2);
  assert.equal(batchQty('M3-BA1'), batchBefore + 2);
  assert.equal(dbNum(
    `SELECT COALESCE(SUM(qty),0) FROM distribution_quarantine_items
      WHERE gatepass_id=${gpMain.id} AND status='quarantined';`), 1);
  // Cash collected once. Collection allocates oldest-first across the
  // customer's bills (older dues first); return credit hits source invoice.
  assert.equal(cashBal(), cashBefore + 500);
  assert.equal(invoiceDue(gpInvoice.id), dueBefore - 240);
  assert.equal(dbNum(
    `SELECT COALESCE(SUM(pa.amount),0) FROM payment_allocations pa
       JOIN payments p ON p.id = pa.payment_id
      WHERE p.party_type='customer' AND p.party_id=${customerA}
        AND p.notes LIKE 'Gatepass % collection';`), 500);
  // Challan print totals data.
  const print = await api(adminToken, `/api/distribution/gatepasses/${gpMain.id}/print?format=a4`);
  assert.equal(print.status, 200);
  assert.match(print.text, new RegExp(gpMain.gatepass_number));
  assert.match(print.text, /Cartons: 1/);
  assert.match(print.text, /Goods value: Rs 960\.00/);
  assert.match(print.text, /M3-LIC-001/);
  assert.match(print.text, /A4 x2 \+ Thermal x1/);
  const thermal = await api(adminToken, `/api/distribution/gatepasses/${gpMain.id}/print?format=thermal`);
  assert.match(thermal.text, /Gatepass \/ Delivery Challan/);
  // Supply board + load sheet.
  const board = await api(adminToken, '/api/distribution/supply/board');
  assert.equal(board.status, 200, board.text);
  assert.ok(board.json.by_town.length >= 1);
  assert.ok(board.json.totals.supplies_today >= 1);
  const sheet = await api(adminToken, '/api/distribution/supply/load-sheet');
  assert.match(sheet.text, /Load Sheet/);
  assert.match(sheet.text, new RegExp(gpMain.gatepass_number));
});

test('gatepass cancel before Out: no stock move, invoice freed; freight bearers exact', async () => {
  // Remaining 8 units of gpInvoice go on a new gatepass, then cancel.
  let r = await api(adminToken, '/api/distribution/gatepasses', {
    method: 'POST',
    body: { customer_id: customerA, supply_date: TODAY, invoice_ids: [gpInvoice.id] },
  });
  assert.equal(r.status, 201, r.text);
  const gp2 = r.json;
  assert.equal(gp2.items[0].qty, 8);
  const stockBefore = stock(productA);
  r = await gatepassAction(gp2.id, 'cancel', { reason: 'Customer postponed' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'cancelled');
  assert.equal(stock(productA), stockBefore);
  // Invoice freed again.
  r = await api(adminToken, `/api/distribution/gatepasses/candidates?customer_id=${customerA}`);
  const cand = r.json.candidates.find((c) => c.invoice_id === gpInvoice.id);
  assert.equal(cand.lines[0].remaining_qty, 8);

  // Freight matrix on fresh invoices for customer B.
  const mkGp = async (freight) => {
    const inv = await sale(customerB, [{
      product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
    }]);
    const res = await api(adminToken, '/api/distribution/gatepasses', {
      method: 'POST',
      body: {
        customer_id: customerB, supply_date: TODAY, invoice_ids: [inv.id],
        transporter: 'M3 Transport', builty_no: `BL-${inv.id}`, ...freight,
      },
    });
    assert.equal(res.status, 201, res.text);
    return res.json;
  };
  // We Pay + paid: expense + cash out once; cancel reverses.
  let cashBefore = cashBal();
  let gp = await mkGp({ freight_amount: 300, freight_bearer: 'we', freight_paid: true });
  assert.ok(gp.freight_expense_id);
  assert.equal(cashBal(), cashBefore - 300);
  assert.equal(dbNum(
    `SELECT amount FROM expenses WHERE id=${gp.freight_expense_id};`), 300);
  r = await gatepassAction(gp.id, 'cancel', { reason: 'reverse freight' });
  assert.equal(r.status, 200, r.text);
  assert.equal(cashBal(), cashBefore);
  // We Pay unpaid: payable note, no cash, no expense.
  cashBefore = cashBal();
  gp = await mkGp({ freight_amount: 300, freight_bearer: 'we', freight_paid: false });
  assert.equal(gp.freight_expense_id, null);
  assert.equal(cashBal(), cashBefore);
  // Customer Pays: note only.
  gp = await mkGp({ freight_amount: 300, freight_bearer: 'customer', freight_paid: true });
  assert.equal(gp.freight_expense_id, null);
  assert.equal(cashBal(), cashBefore);
  // Added in Invoice: shown, never recharged.
  gp = await mkGp({ freight_amount: 300, freight_bearer: 'invoice', freight_paid: true });
  assert.equal(gp.freight_expense_id, null);
  assert.equal(cashBal(), cashBefore);
  assert.equal(gp.freight_bearer_label, 'Added in Invoice');
  // Enforce settings block issue without cartons/transporter.
  await api(adminToken, '/api/settings', {
    method: 'POST',
    body: {
      distribution_gatepass_cartons_mode: 'enforce',
      distribution_gatepass_freight_mode: 'enforce',
    },
  });
  const inv = await sale(customerB, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]);
  r = await api(adminToken, '/api/distribution/gatepasses', {
    method: 'POST',
    body: { customer_id: customerB, supply_date: TODAY, invoice_ids: [inv.id] },
  });
  const gpEnforce = r.json;
  await gatepassAction(gpEnforce.id, 'pack', {
    items: [{ id: gpEnforce.items[0].id, packed_qty: 10, carton_no: '' }],
    cartons: 0,
  });
  r = await gatepassAction(gpEnforce.id, 'issue');
  assert.equal(r.status, 422, r.text);
  assert.match(r.text, /carton/i);
  await api(adminToken, '/api/settings', {
    method: 'POST',
    body: {
      distribution_gatepass_cartons_mode: 'warn',
      distribution_gatepass_freight_mode: 'warn',
    },
  });
});

test('collection: over-collection becomes advance; cheque allocates oldest first', async () => {
  // Fresh customer: two invoices 320 + 320. Gatepass on second, collect
  // 1000 cheque -> oldest first clears both (640), advance 360.
  const custRes = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: { name: 'M3 Pharmacy Collect', phone: '03002220009', credit_limit: 500000 },
  });
  assert.equal(custRes.status, 201, custRes.text);
  const customerCollect = custRes.json.id;
  const inv1 = await sale(customerCollect, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]);
  const inv2 = await sale(customerCollect, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]);
  let r = await api(adminToken, '/api/distribution/gatepasses', {
    method: 'POST',
    body: { customer_id: customerCollect, supply_date: TODAY, invoice_ids: [inv2.id] },
  });
  assert.equal(r.status, 201, r.text);
  const gp = r.json;
  await gatepassAction(gp.id, 'pack', {
    items: [{ id: gp.items[0].id, packed_qty: 10, carton_no: '1', batch_number: 'M3-BB1' }],
  });
  await gatepassAction(gp.id, 'issue');
  await gatepassAction(gp.id, 'out');
  const bankBefore = dbNum(`SELECT current_balance FROM accounts WHERE id=${bankAccountId};`);
  r = await gatepassAction(gp.id, 'close', {
    items: [{ id: gp.items[0].id, delivered_qty: 10, returned_good_qty: 0, returned_damaged_qty: 0 }],
    collected_amount: 1000,
    collection: {
      amount: 1000, method: 'cheque', account_id: bankAccountId,
      cheque_number: 'CHQ-M3-1', bank_name: 'M3 Bank', cheque_date: TODAY,
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'delivered');
  assert.equal(r.json.advance_amount, 360);
  assert.equal(r.json.short_amount, 0);
  assert.equal(invoiceDue(inv1.id), 0);
  assert.equal(invoiceDue(inv2.id), 0);
  assert.equal(unapplied(customerCollect), 360);
  // Pending cheque moves no bank money until it clears (existing rule).
  assert.equal(dbNum(`SELECT current_balance FROM accounts WHERE id=${bankAccountId};`),
    bankBefore);
  assert.equal(dbq(
    `SELECT cheque_status FROM payments
      WHERE party_type='customer' AND party_id=${customerCollect}
        AND payment_method='cheque' ORDER BY id DESC LIMIT 1;`), 'pending');
});

test('late discount: approval posts credit once, invoice untouched, claim no double', async () => {
  const inv = await sale(customerB, [{
    product_id: productB, quantity: 10, price: 32, batch_number: 'M3-BB1',
  }]); // 320
  const dueBefore = invoiceDue(inv.id);
  const unappliedBefore = unapplied(customerB);
  // Approval default ON: draft, no credit yet.
  let r = await api(adminToken, '/api/distribution/late-discounts', {
    method: 'POST',
    body: {
      customer_id: customerB, invoice_ids: [inv.id], kind: 'percent', percent: 10,
      company_id: companyB, discount_date: TODAY,
    },
  });
  assert.equal(r.status, 201, r.text);
  const doc = r.json;
  assert.match(doc.document_number, /^LD-\d{4}-\d{5}$/);
  assert.equal(doc.status, 'draft');
  assert.equal(doc.amount, 32);
  assert.equal(unapplied(customerB), unappliedBefore);
  // Approve: credit posts once as unapplied; invoice total/history untouched.
  r = await api(adminToken, `/api/distribution/late-discounts/${doc.id}/approve`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'posted');
  assert.ok(r.json.payment_id);
  assert.equal(unapplied(customerB), unappliedBefore + 32);
  assert.equal(dbNum(`SELECT total FROM sale_invoices WHERE id=${inv.id};`), 320);
  assert.equal(invoiceDue(inv.id), dueBefore);
  // Double approve blocked; reject after post blocked.
  r = await api(adminToken, `/api/distribution/late-discounts/${doc.id}/approve`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `/api/distribution/late-discounts/${doc.id}/reject`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 422, r.text);
  // Raise Scheme claim: links claim, no second credit.
  r = await api(adminToken, `/api/distribution/late-discounts/${doc.id}/raise-claim`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.claim.claim_type, 'Scheme');
  assert.equal(Number(r.json.claim.claim_amount), 32);
  assert.equal(unapplied(customerB), unappliedBefore + 32);
  r = await api(adminToken, `/api/distribution/late-discounts/${doc.id}/raise-claim`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 422, r.text); // double claim blocked
  // Fixed + bonus kinds; over-amount blocked.
  r = await api(adminToken, '/api/distribution/late-discounts', {
    method: 'POST',
    body: {
      customer_id: customerB, invoice_ids: [inv.id], kind: 'fixed', amount: 9999,
      discount_date: TODAY,
    },
  });
  assert.equal(r.status, 422, r.text);
  // Approval OFF: posts immediately.
  await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_late_discount_approval_required: 0 },
  });
  r = await api(adminToken, '/api/distribution/late-discounts', {
    method: 'POST',
    body: {
      customer_id: customerB, invoice_ids: [inv.id], kind: 'bonus',
      bonus_units: 2, rate: 32, discount_date: TODAY,
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.status, 'posted');
  assert.equal(r.json.amount, 64);
  assert.equal(unapplied(customerB), unappliedBefore + 96);
  await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_late_discount_approval_required: 1 },
  });
});

test('scheme report: given/claimed/settled/rest/unclaimed + CSV + raise claim', async () => {
  const r = await api(adminToken,
    `/api/distribution/schemes/report?from=${day(-7)}&to=${TODAY}&group_by=scheme`);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.rows.length >= 1);
  assert.ok(r.json.totals.scheme_cost > 0);
  assert.ok(r.json.totals.late_discount >= 96);
  assert.ok(r.json.totals.claimed >= 32);
  assert.equal(r.json.totals.unclaimed,
    Math.max(Math.round((r.json.totals.scheme_cost - r.json.totals.claimed) * 100) / 100, 0));
  const byCompany = await api(adminToken,
    `/api/distribution/schemes/report?from=${day(-7)}&to=${TODAY}&group_by=company`);
  assert.equal(byCompany.status, 200, byCompany.text);
  const byType = await api(adminToken,
    `/api/distribution/schemes/report?from=${day(-7)}&to=${TODAY}&group_by=customer_type`);
  assert.equal(byType.status, 200, byType.text);
  const csv = await api(adminToken,
    `/api/distribution/schemes/report?format=csv&from=${day(-7)}&to=${TODAY}`);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.text, /scheme_cost/);
  assert.match(csv.text, /TOTAL/);
  const claim = await api(adminToken, '/api/distribution/schemes/report/raise-claim', {
    method: 'POST',
    body: { company_id: companyA, amount: 100, reference_no: 'M3-REPORT' },
  });
  assert.equal(claim.status, 201, claim.text);
  assert.equal(claim.json.claim.claim_type, 'Scheme');
  assert.equal(Number(claim.json.claim.claim_amount), 100);
});

test('rest-bonus end rules: carry forward, expire, give discount', async () => {
  // Build progress 5 for customer A product A again (scheme reactivated).
  await api(adminToken, `/api/distribution/schemes/${bonusScheme.id}`, {
    method: 'PUT', body: { is_active: true, rest_end_rule: 'carry_forward' },
  });
  await sale(customerA, [{
    product_id: productA, quantity: 5, price: 80, batch_number: 'M3-BA1',
  }]);
  assert.equal(restProgress(customerA, productA), 5);
  let r = await api(adminToken, '/api/distribution/rest-bonus');
  let row = r.json.rows.find((x) => x.customer_id === customerA && x.product_id === productA);
  assert.ok(row);
  // Carry forward: progress kept, no money.
  const unappliedBefore = unapplied(customerA);
  r = await api(adminToken, `/api/distribution/rest-bonus/${row.id}/settle-end`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.rule, 'carry_forward');
  assert.equal(restProgress(customerA, productA), 5);
  assert.equal(unapplied(customerA), unappliedBefore);
  // Give discount: expected 1 unit x trade 80 = 80 credit, progress cleared.
  await api(adminToken, `/api/distribution/schemes/${bonusScheme.id}`, {
    method: 'PUT', body: { rest_end_rule: 'give_discount' },
  });
  r = await api(adminToken, `/api/distribution/rest-bonus/${row.id}/settle-end`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.amount, 80);
  assert.equal(restProgress(customerA, productA), 0);
  assert.equal(unapplied(customerA), unappliedBefore + 80);
  // Expire: progress cleared, no money.
  await sale(customerA, [{
    product_id: productA, quantity: 5, price: 80, batch_number: 'M3-BA1',
  }]);
  assert.equal(restProgress(customerA, productA), 5);
  await api(adminToken, `/api/distribution/schemes/${bonusScheme.id}`, {
    method: 'PUT', body: { rest_end_rule: 'expire' },
  });
  r = await api(adminToken, '/api/distribution/rest-bonus');
  row = r.json.rows.find((x) => x.customer_id === customerA && x.product_id === productA);
  r = await api(adminToken, `/api/distribution/rest-bonus/${row.id}/settle-end`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.amount, 0);
  assert.equal(restProgress(customerA, productA), 0);
  assert.equal(unapplied(customerA), unappliedBefore + 80);
  await api(adminToken, `/api/distribution/schemes/${bonusScheme.id}`, {
    method: 'PUT', body: { is_active: false, rest_end_rule: 'carry_forward' },
  });
});

test('widgets: supply + rest-bonus in Both; pending count endpoint', async () => {
  let r = await api(adminToken, '/api/distribution/widgets');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.has_distribution, true);
  assert.ok(r.json.supply);
  assert.ok(r.json.rest_bonus);
  assert.ok(Array.isArray(r.json.needs_attention));
  r = await api(adminToken, '/api/distribution/gatepasses/pending-count');
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.pending_count >= 1);
});

test('mode guard: Retail gets 403 for Module 3 APIs and widgets hide', async () => {
  dbq("UPDATE settings SET business_mode='retail' WHERE id=1;");
  for (const url of [
    '/api/distribution/supply/board',
    '/api/distribution/gatepasses',
    '/api/distribution/schemes',
    '/api/distribution/price-list',
    '/api/distribution/rest-bonus',
    '/api/distribution/late-discounts',
    '/api/distribution/backorders',
  ]) {
    const r = await api(adminToken, url);
    assert.equal(r.status, 403, `${url} -> ${r.status} ${r.text.slice(0, 120)}`);
  }
  const w = await api(adminToken, '/api/distribution/widgets');
  assert.equal(w.status, 200, w.text);
  assert.ok(!w.json.supply, 'supply widget hidden in Retail');
  assert.ok(!w.json.rest_bonus, 'rest widget hidden in Retail');
  dbq("UPDATE settings SET business_mode='both' WHERE id=1;");
  const r = await api(adminToken, '/api/distribution/gatepasses');
  assert.equal(r.status, 200, r.text);
});

test('permission guards: view-only cannot create/pack/close/declare/approve', async () => {
  const viewOnly = await mkUser('m3-view@karobar.test',
    ['gatepass.view', 'schemes.view', 'late_discount.view']);
  let r = await api(viewOnly, '/api/distribution/gatepasses');
  assert.equal(r.status, 200, r.text);
  r = await api(viewOnly, '/api/distribution/schemes');
  assert.equal(r.status, 200, r.text);
  r = await api(viewOnly, '/api/distribution/gatepasses', {
    method: 'POST',
    body: { customer_id: customerA, supply_date: TODAY, invoice_ids: [gpInvoice.id] },
  });
  assert.equal(r.status, 403);
  r = await api(viewOnly, `/api/distribution/gatepasses/${gpMain.id}/pack`, {
    method: 'POST', body: { items: [] },
  });
  assert.equal(r.status, 403);
  r = await api(viewOnly, `/api/distribution/gatepasses/${gpMain.id}/close`, {
    method: 'POST', body: { items: [] },
  });
  assert.equal(r.status, 403);
  r = await api(viewOnly, '/api/distribution/schemes', {
    method: 'POST',
    body: {
      name: 'Nope', kind: 'percent', applies_scope: 'all', percent: 5,
    },
  });
  assert.equal(r.status, 403);
  r = await api(viewOnly, '/api/distribution/late-discounts', {
    method: 'POST',
    body: {
      customer_id: customerA, invoice_ids: [gpInvoice.id], kind: 'fixed',
      amount: 10, discount_date: TODAY,
    },
  });
  assert.equal(r.status, 403);
  const noPerms = await mkUser('m3-none@karobar.test', []);
  r = await api(noPerms, '/api/distribution/gatepasses');
  assert.equal(r.status, 403);
  r = await api(noPerms, '/api/distribution/schemes');
  assert.equal(r.status, 403);
  // Permissions seeded.
  for (const perm of [
    'gatepass.view', 'gatepass.create', 'gatepass.pack', 'gatepass.issue',
    'gatepass.close', 'gatepass.collect', 'gatepass.cancel',
    'schemes.view', 'schemes.declare', 'schemes.approve',
    'schemes.manual-override', 'rates.declare',
    'late_discount.view', 'late_discount.create', 'late_discount.approve',
  ]) {
    assert.equal(dbNum(`SELECT COUNT(*) FROM permissions WHERE name='${perm}';`), 1, perm);
  }
});

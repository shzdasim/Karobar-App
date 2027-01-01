// Med Rep / Doctor / SPO (Missing-features Module 3): masters + links,
// visits with sample placeholders (NO stock), SPO orders (no stock /
// money before conversion), convert exactly once through the sale
// invoice path (stock + money exact, totals = invoice), double
// convert, cancel rules, reports + commission estimate, require
// rep/doctor Off/Warn/Enforce (retail never blocked), permissions,
// migration preview/apply idempotent. Scratch SQLite, no real data.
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
const SERVER_PORT = 3498;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `medrep-${process.pid}-`));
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
const medrep = require('../src/services/distributionMedRep.js');
const TODAY = new Date().toISOString().slice(0, 10);

test('pure: gate, SPO totals, commission, migration row', () => {
  // Retail never blocked/warned, even Enforce + no rep/doctor.
  assert.equal(medrep.medrepGateDecision({
    businessMode: 'both', saleType: 'retail', mode: 'enforce',
  }).blocked, false);
  assert.equal(medrep.medrepGateDecision({
    businessMode: 'retail', saleType: 'wholesale', mode: 'enforce',
  }).blocked, false);
  assert.equal(medrep.medrepGateDecision({
    businessMode: 'both', saleType: 'wholesale', mode: 'enforce', medRepId: 1,
  }).blocked, true);
  assert.equal(medrep.medrepGateDecision({
    businessMode: 'both', saleType: 'wholesale', mode: 'warn',
  }).warned, true);
  assert.equal(medrep.medrepGateDecision({
    businessMode: 'both', saleType: 'wholesale', mode: 'off',
  }).warned, false);
  assert.equal(medrep.medrepGateDecision({
    businessMode: 'both', saleType: 'wholesale', mode: 'enforce',
    medRepId: 1, doctorId: 2,
  }).blocked, false);
  assert.equal(medrep.normalizeRequireMode('junk'), 'off');
  assert.deepEqual(medrep.spoLineTotals(
    { qty_packs: 10, rate_pack: 800, discount_percent: 5 }),
  { gross: 8000, discount: 400, net: 7600 });
  assert.deepEqual(medrep.spoTotals([
    { qty_packs: 10, rate_pack: 800, discount_percent: 5 },
    { qty_packs: 2, rate_pack: 500, discount_percent: 0 },
  ]), { subtotal: 9000, discount_total: 400, total: 8600 });
  assert.equal(medrep.commissionEstimate(7600, 2.5), 190);
  assert.equal(medrep.normalizeCommission('101'), Number.NaN);
  const row = medrep.normalizeMigrationRow(
    { kind: 'doctor', name: 'Dr A', clinic: 'City Clinic', pmdc: '123' }, 0);
  assert.equal(row.kind, 'doctor');
  assert.equal(row.pmdc_no, '123');
  assert.deepEqual(row.errors, []);
});

let server; let agent; let adminToken; let viewerToken;
let productId; let product2Id; let companyId; let townId; let zoneId; let blockId;
let cust1; let rep1; let rep2; let doctor1; let spo1; let spoInvoiceId;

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
  return { status: resp.status, json, text, headers: resp.headers };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
const stockOf = (pid) => dbNum(`SELECT quantity FROM products WHERE id=${pid};`);
const invoiceCount = () => dbNum('SELECT COUNT(*) FROM sale_invoices;');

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
       distribution_grandfathered=1, is_setup_completed=1 WHERE id=1;`);
  dbq(`INSERT INTO categories (name) VALUES ('MR CAT');
       INSERT INTO brands (name) VALUES ('MR BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='MR CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='MR BRAND';"));
  // Product 1: pack 10, cost 50/unit, wholesale 800/pack, stock 1000 units.
  // Product 2: pack 10, wholesale 500/pack, stock 500 units in one batch.
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price,
       pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price,
       whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('MR-P1','MR PRODUCT ONE',10,1000,500,1000,50,100,800,80,${catId},${brandId},'MR-BC1'),
              ('MR-P2','MR PRODUCT TWO',10,500,300,600,30,60,500,50,${catId},${brandId},'MR-BC2');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='MR-P1';"));
  product2Id = Number(dbq("SELECT id FROM products WHERE product_code='MR-P2';"));
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity,
       pack_purchase_price, unit_purchase_price)
       VALUES (${product2Id}, 'MRB-1', '2099-01-01', 500, 300, 30);`);
  const open = await api(adminToken, '/api/cash-drawer/open',
    { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, open.text);
  let r = await api(adminToken, '/api/distribution/companies',
    { method: 'POST', body: { name: 'MR Pharma', code: 'MRP' } });
  assert.equal(r.status, 201, r.text); companyId = r.json.id;
  r = await api(adminToken, '/api/distribution/zones',
    { method: 'POST', body: { name: 'MR Zone' } });
  assert.equal(r.status, 201, r.text); zoneId = r.json.id;
  r = await api(adminToken, '/api/distribution/blocks',
    { method: 'POST', body: { name: 'MR Block', zone_id: zoneId } });
  assert.equal(r.status, 201, r.text); blockId = r.json.id;
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'MR Town', zone_id: zoneId, block_id: blockId } });
  assert.equal(r.status, 201, r.text); townId = r.json.id;
  r = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: { name: 'MR Pharmacy', phone: '03001112222', town_id: townId },
  });
  assert.equal(r.status, 201, r.text); cust1 = r.json.id;
  // Settings: default commission 2%, require mode Off.
  r = await api(adminToken, '/api/settings', {
    method: 'POST',
    body: {
      distribution_medrep_commission_percent: 2,
      distribution_require_medrep_mode: 'off',
    },
  });
  assert.equal(r.status, 200, r.text);
  // View-only user for permission checks.
  dbq(`INSERT INTO roles (name, guard_name) VALUES ('MR Viewer', 'sanctum');`);
  const roleId = Number(dbq("SELECT id FROM roles WHERE name='MR Viewer';"));
  const permId = Number(dbq("SELECT id FROM permissions WHERE name='distribution.medrep.view';"));
  assert.ok(permId > 0, 'medrep.view permission seeded');
  dbq(`INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id) VALUES (${permId}, ${roleId});`);
  r = await api(adminToken, '/api/users', {
    method: 'POST',
    body: {
      name: 'MR Viewer', email: 'mr-viewer@example.com',
      password: 'password123', role: 'MR Viewer',
    },
  });
  assert.ok([200, 201].includes(r.status), r.text);
  viewerToken = await login('mr-viewer@example.com', 'password123');
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('masters: reps + doctors CRUD, links, duplicates refused', async () => {
  let r = await api(adminToken, '/api/distribution/med-reps', {
    method: 'POST',
    body: {
      name: 'Rep One', code: 'R1', phone: '03000000001', company_id: companyId,
      territory: 'North side', zone_id: zoneId, block_id: blockId, town_id: townId,
      commission_percent: 2.5,
    },
  });
  assert.equal(r.status, 201, r.text); rep1 = r.json.id;
  assert.equal(r.json.company_name, 'MR Pharma');
  assert.equal(r.json.commission_percent, 2.5);
  r = await api(adminToken, '/api/distribution/med-reps',
    { method: 'POST', body: { name: 'Rep Two', code: 'R1' } });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/distribution/med-reps',
    { method: 'POST', body: { name: 'Rep Two', code: 'R2', commission_percent: 150 } });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/distribution/med-reps',
    { method: 'POST', body: { name: 'Rep Two', code: 'R2', company_id: companyId } });
  assert.equal(r.status, 201, r.text); rep2 = r.json.id;
  assert.equal(r.json.commission_percent, null, 'null = settings default');

  r = await api(adminToken, '/api/distribution/doctors', {
    method: 'POST',
    body: {
      name: 'Dr One', clinic: 'City Clinic', phone: '03000000002',
      pmdc_no: 'PMDC-1', town_id: townId, zone_id: zoneId, block_id: blockId,
      customer_ids: [cust1], company_ids: [companyId], med_rep_ids: [rep1, rep2],
    },
  });
  assert.equal(r.status, 201, r.text); doctor1 = r.json.id;
  assert.deepEqual(r.json.customer_ids, [cust1]);
  assert.deepEqual(r.json.company_ids, [companyId]);
  assert.deepEqual(r.json.med_rep_ids.sort(), [rep1, rep2].sort());
  r = await api(adminToken, '/api/distribution/doctors',
    { method: 'POST', body: { name: 'Dr Dup', pmdc_no: 'pmdc-1' } });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `/api/distribution/doctors/${doctor1}`, {
    method: 'PUT', body: { med_rep_ids: [rep1] },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.med_rep_ids, [rep1]);
  r = await api(adminToken, '/api/distribution/med-reps?q=rep%20one');
  assert.equal(r.json.length, 1);
  r = await api(adminToken, '/api/distribution/doctors?q=city%20clinic');
  assert.equal(r.json.length, 1);
});

test('visits + sample placeholder: recorded, NO stock deducted', async () => {
  const beforeStock = stockOf(productId);
  let r = await api(adminToken, '/api/distribution/visits', {
    method: 'POST',
    body: {
      visit_date: TODAY, med_rep_id: rep1, doctor_id: doctor1,
      purpose: 'Product detailing', outcome: 'Agreed to prescribe',
      next_visit_date: TODAY, notes: 'Follow up next week',
      samples: [
        { product_id: productId, qty: 20, batch_number: 'SMP-1', expiry_date: '2099-01-01' },
        { product_name: 'MR Sample Syrup', qty: 5 },
      ],
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.samples.length, 2);
  assert.equal(r.json.samples[0].status, 'pending_link');
  assert.equal(r.json.samples[0].stock_deducted, false);
  assert.match(r.json.samples_note, /no stock deducted/i);
  assert.equal(stockOf(productId), beforeStock, 'samples never deduct stock');
  const visitId = r.json.id;
  r = await api(adminToken, `/api/distribution/visits/${visitId}`, {
    method: 'PUT',
    body: { outcome: 'Prescribing now', samples: [{ product_id: productId, qty: 10 }] },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.samples.length, 1);
  assert.equal(stockOf(productId), beforeStock);
  r = await api(adminToken, '/api/distribution/visits', {
    method: 'POST', body: { visit_date: TODAY, samples: [{ qty: 1 }] },
  });
  assert.equal(r.status, 422, r.text);
});

test('SPO: no stock/money before convert; convert once exact; double convert same invoice', async () => {
  const stock1Before = stockOf(productId);
  const stock2Before = stockOf(product2Id);
  const invoicesBefore = invoiceCount();
  let r = await api(adminToken, '/api/distribution/spo-orders', {
    method: 'POST',
    body: {
      order_date: TODAY, customer_id: cust1, doctor_id: doctor1,
      med_rep_id: rep1, company_id: companyId, status: 'confirmed',
      lines: [
        // 10 packs x 800 less 5% = 7600; bonus 1 pack free.
        { product_id: productId, qty_packs: 10, bonus_packs: 1, rate_pack: 800, discount_percent: 5 },
        // 2 packs x 500 = 1000 (batched product, FEFO allocation).
        { product_id: product2Id, qty_packs: 2, bonus_packs: 0, rate_pack: 500, discount_percent: 0 },
      ],
    },
  });
  assert.equal(r.status, 201, r.text); spo1 = r.json.id;
  assert.match(r.json.spo_number, /^SPO-\d{4}-\d{4}$/);
  assert.equal(r.json.subtotal, 9000);
  assert.equal(r.json.discount_total, 400);
  assert.equal(r.json.total, 8600);
  assert.equal(stockOf(productId), stock1Before, 'SPO creation moves no stock');
  assert.equal(stockOf(product2Id), stock2Before);
  assert.equal(invoiceCount(), invoicesBefore, 'SPO creation posts no invoice/money');

  r = await api(adminToken, `/api/distribution/spo-orders/${spo1}/convert`, { method: 'POST', body: {} });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.status, 'converted');
  assert.equal(r.json.already_converted, false);
  spoInvoiceId = r.json.sale_invoice_id;
  assert.ok(spoInvoiceId > 0);
  assert.equal(r.json.sale_invoice.total, 8600, 'invoice total = SPO total');
  // Stock: product1 -100 paid -10 bonus; product2 -20 paid (batch too).
  assert.equal(stockOf(productId), stock1Before - 110);
  assert.equal(stockOf(product2Id), stock2Before - 20);
  assert.equal(dbNum(`SELECT quantity FROM batches WHERE batch_number='MRB-1';`), 480);
  assert.equal(invoiceCount(), invoicesBefore + 1);
  // Invoice tags + snapshots + commission rate snapshot (rep override 2.5%).
  const inv = dbq(`SELECT distribution_med_rep_id||'|'||distribution_med_rep_name||'|'||
      distribution_doctor_id||'|'||distribution_spo_id||'|'||distribution_company_id||'|'||
      distribution_commission_percent
    FROM sale_invoices WHERE id=${spoInvoiceId};`);
  assert.equal(inv, `${rep1}|Rep One|${doctor1}|${spo1}|${companyId}|2.5`);
  assert.equal(dbNum(`SELECT total FROM sale_invoices WHERE id=${spoInvoiceId};`), 8600);
  assert.equal(dbNum(`SELECT total_receive FROM sale_invoices WHERE id=${spoInvoiceId};`), 0);
  // Customer owes exactly the invoice total (credit, nothing received).
  assert.equal(dbNum(`SELECT COALESCE(SUM(balance_remaining),0) FROM customer_ledgers WHERE customer_id=${cust1} AND sale_invoice_id=${spoInvoiceId};`), 8600);

  // Double convert: same invoice, no second stock/money move.
  r = await api(adminToken, `/api/distribution/spo-orders/${spo1}/convert`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.already_converted, true);
  assert.equal(r.json.sale_invoice_id, spoInvoiceId);
  assert.equal(stockOf(productId), stock1Before - 110);
  assert.equal(invoiceCount(), invoicesBefore + 1);
  // Converted SPO cannot be cancelled/edited/deleted.
  r = await api(adminToken, `/api/distribution/spo-orders/${spo1}/cancel`, { method: 'POST', body: {} });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `/api/distribution/spo-orders/${spo1}`,
    { method: 'PUT', body: { notes: 'late change' } });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `/api/distribution/spo-orders/${spo1}`, { method: 'DELETE' });
  assert.equal(r.status, 422, r.text);
});

test('SPO cancel + insufficient stock convert refused, SPO stays open', async () => {
  let r = await api(adminToken, '/api/distribution/spo-orders', {
    method: 'POST',
    body: {
      customer_id: cust1, med_rep_id: rep2, doctor_id: doctor1,
      lines: [{ product_id: productId, qty_packs: 1, rate_pack: 800 }],
    },
  });
  assert.equal(r.status, 201, r.text);
  const cancelId = r.json.id;
  r = await api(adminToken, `/api/distribution/spo-orders/${cancelId}/cancel`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'cancelled');
  r = await api(adminToken, `/api/distribution/spo-orders/${cancelId}/convert`, { method: 'POST', body: {} });
  assert.equal(r.status, 422, r.text);

  const invoicesBefore = invoiceCount();
  r = await api(adminToken, '/api/distribution/spo-orders', {
    method: 'POST',
    body: {
      customer_id: cust1, med_rep_id: rep2,
      lines: [{ product_id: productId, qty_packs: 9999, rate_pack: 800 }],
    },
  });
  assert.equal(r.status, 201, r.text);
  const bigId = r.json.id;
  r = await api(adminToken, `/api/distribution/spo-orders/${bigId}/convert`, { method: 'POST', body: {} });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /Not enough stock/i);
  assert.equal(invoiceCount(), invoicesBefore, 'failed convert posts nothing');
  r = await api(adminToken, `/api/distribution/spo-orders/${bigId}`);
  assert.equal(r.json.status, 'draft', 'SPO stays open after failed convert');
  // Duplicate product line refused in plain words.
  r = await api(adminToken, '/api/distribution/spo-orders', {
    method: 'POST',
    body: {
      customer_id: cust1,
      lines: [
        { product_id: productId, qty_packs: 1, rate_pack: 800 },
        { product_id: productId, qty_packs: 2, rate_pack: 800 },
      ],
    },
  });
  assert.equal(r.status, 422, r.text);
});

test('manual wholesale tag + require rep/doctor Enforce/Warn; retail never blocked', async () => {
  const sale = (body) => api(adminToken, '/api/sale-invoices', { method: 'POST', body });
  const wholesale = {
    invoice_type: 'credit', sale_type: 'wholesale', wholesale_type: 'pack',
    customer_id: cust1, date: TODAY, payment_method: 'cash', total_receive: 0,
    items: [{ product_id: productId, pack_size: 10, pack_quantity: 1, quantity: 10,
      pack_price: 800, price: 80, sale_type: 'wholesale' }],
  };
  // Tagged manual bill: rep2 has no override -> settings default 2%.
  let r = await sale({
    ...wholesale, distribution_med_rep_id: rep2, distribution_doctor_id: doctor1,
    distribution_company_id: companyId,
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.distribution_snapshot.distribution_med_rep_name, 'Rep Two');
  assert.equal(r.json.distribution_snapshot.distribution_commission_percent, 2);
  // Bad tag id refused.
  r = await sale({ ...wholesale, distribution_med_rep_id: 999999 });
  assert.equal(r.status, 422, r.text);

  // Enforce: wholesale without rep/doctor refused; retail still saves.
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_require_medrep_mode: 'enforce' },
  });
  assert.equal(r.status, 200, r.text);
  r = await sale({ ...wholesale });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /med rep/i);
  r = await sale({
    invoice_type: 'debit', sale_type: 'retail', customer_id: cust1, date: TODAY,
    payment_method: 'cash', total_receive: 100,
    items: [{ product_id: productId, pack_size: 10, quantity: 1, price: 100, pack_price: 1000 }],
  });
  assert.equal(r.status, 201, `retail never blocked: ${r.text}`);
  // Warn: wholesale saves, warning reported.
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_require_medrep_mode: 'warn' },
  });
  assert.equal(r.status, 200, r.text);
  r = await sale({ ...wholesale });
  assert.equal(r.status, 201, r.text);
  assert.ok(r.json.distribution_warnings.includes('med_rep_missing'));
  assert.ok(r.json.distribution_warnings.includes('doctor_missing'));
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_require_medrep_mode: 'off' },
  });
  assert.equal(r.status, 200, r.text);
});

test('reports: by rep/doctor/company/SPO status, commission, reconcile, export', async () => {
  const r = await api(adminToken, '/api/distribution/medrep-reports');
  assert.equal(r.status, 200, r.text);
  const repOne = r.json.by_rep.find((x) => x.id === rep1);
  assert.equal(repOne.sales_total, 8600);
  assert.equal(repOne.commission_percent, 2.5);
  assert.equal(repOne.commission_source, 'rep');
  assert.equal(repOne.commission_estimate, 215); // 8600 x 2.5%
  const repTwo = r.json.by_rep.find((x) => x.id === rep2);
  assert.equal(repTwo.sales_total, 800);
  assert.equal(repTwo.commission_percent, 2);
  assert.equal(repTwo.commission_source, 'settings_default');
  assert.equal(repTwo.commission_estimate, 16); // 800 x 2%
  const doctor = r.json.by_doctor.find((x) => x.id === doctor1);
  assert.equal(doctor.sales_total, 9400);
  const company = r.json.by_company.find((x) => x.id === companyId);
  assert.equal(company.sales_total, 9400);
  assert.equal(r.json.totals.tagged_sales, 9400);
  assert.equal(r.json.totals.reconciles, true);
  const converted = r.json.spo_by_status.find((x) => x.status === 'converted');
  assert.equal(converted.orders, 1);
  assert.equal(converted.total, 8600);
  assert.equal(r.json.converted.length, 1);
  assert.equal(r.json.converted[0].matches, true);
  assert.equal(r.json.visits_by_rep.find((x) => x.id === rep1).visits, 1);
  assert.equal(r.json.samples_pending.lines, 1);
  assert.match(r.json.samples_pending.note, /no stock deducted/i);

  const xlsx = await api(adminToken, '/api/distribution/medrep-reports/export?format=xlsx');
  assert.equal(xlsx.status, 200);
  assert.match(xlsx.headers.get('content-type'), /spreadsheetml/);
  assert.ok(xlsx.text.startsWith('PK'), 'real xlsx zip');
  const csv = await api(adminToken, '/api/distribution/medrep-reports/export?format=csv');
  assert.equal(csv.status, 200);
  assert.match(csv.text, /By Med Rep/);
  assert.match(csv.text, /Rep One/);
});

test('permissions: view-only cannot manage or convert', async () => {
  let r = await api(viewerToken, '/api/distribution/med-reps');
  assert.equal(r.status, 200, r.text);
  r = await api(viewerToken, '/api/distribution/med-reps',
    { method: 'POST', body: { name: 'Nope' } });
  assert.equal(r.status, 403, r.text);
  r = await api(viewerToken, `/api/distribution/spo-orders/${spo1}/convert`,
    { method: 'POST', body: {} });
  assert.equal(r.status, 403, r.text);
  r = await api(viewerToken, '/api/distribution/medrep-migration/apply',
    { method: 'POST', body: { confirm: true, rows: [] } });
  assert.equal(r.status, 403, r.text);
  r = await api(null, '/api/distribution/med-reps');
  assert.equal(r.status, 401, r.text);
});

test('migration: preview writes nothing, apply idempotent, no money/stock', async () => {
  const rows = [
    { kind: 'rep', name: 'Rep Migrated', code: 'RM1', phone: '03000000003', company: 'MR Pharma', town: 'MR Town', commission_percent: 3 },
    { kind: 'doctor', name: 'Dr Migrated', clinic: 'Migrated Clinic', pmdc_no: 'PMDC-9', town: 'MR Town', company: 'MR Pharma' },
    { kind: 'doctor', name: 'Dr One', clinic: 'City Clinic', pmdc_no: 'PMDC-1' },
    { kind: 'rep', name: 'Rep Unknown Town', code: 'RM2', town: 'No Such Town' },
    { kind: 'banana', name: 'Bad Row' },
  ];
  const repsBefore = dbNum('SELECT COUNT(*) FROM distribution_med_reps;');
  const stockBefore = stockOf(productId);
  const invoicesBefore = invoiceCount();
  let r = await api(adminToken, '/api/distribution/medrep-migration/preview',
    { method: 'POST', body: { rows } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.summary.create, 3);
  assert.equal(r.json.summary.exists, 1);
  assert.equal(r.json.summary.errors, 1);
  assert.ok(r.json.summary.warnings >= 1);
  assert.equal(dbNum('SELECT COUNT(*) FROM distribution_med_reps;'), repsBefore,
    'preview writes nothing');
  r = await api(adminToken, '/api/distribution/medrep-migration/apply',
    { method: 'POST', body: { rows } });
  assert.equal(r.status, 422, 'apply without confirm refused');
  r = await api(adminToken, '/api/distribution/medrep-migration/apply',
    { method: 'POST', body: { rows, confirm: true } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.created, 3);
  // Idempotent: second apply creates nothing.
  r = await api(adminToken, '/api/distribution/medrep-migration/apply',
    { method: 'POST', body: { rows, confirm: true } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.created, 0);
  assert.equal(dbNum("SELECT COUNT(*) FROM distribution_med_reps WHERE code='RM1';"), 1);
  assert.equal(dbNum("SELECT COUNT(*) FROM distribution_doctors WHERE pmdc_no='PMDC-9';"), 1);
  assert.equal(stockOf(productId), stockBefore);
  assert.equal(invoiceCount(), invoicesBefore);
});

test('delete guards: used rep/doctor cannot be deleted', async () => {
  let r = await api(adminToken, `/api/distribution/med-reps/${rep1}`, { method: 'DELETE' });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `/api/distribution/doctors/${doctor1}`, { method: 'DELETE' });
  assert.equal(r.status, 422, r.text);
});

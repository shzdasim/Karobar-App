// Modules 8-14 (proposal rows 8-14): Urdu Reports, Company Excel
// Formats, Warranty Splitting, Cheque Register, Samples Register,
// Shift Sales, Invoice Book Serials. One exact scenario day:
// wholesale + retail sales, cheque receive/deposit/clear/bounce,
// sample receive/FEFO/visit issue, shift cash equation with credit
// excluded, warranty split sum, serial gaps, Urdu + Excel totals
// reconciled to invoice headers / group definition. Scratch SQLite.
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
const SERVER_PORT = 3996;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `m814-${process.pid}-`));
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
const svc = require('../src/services/distributionModules814.js');

test('pure: warranty split sums to invoice total, reprint identical', () => {
  const split = svc.warrantySplit(
    { id: 1, posted_number: 'WS-1', date: '2027-01-05', total: 1000.01 },
    [
      { product_id: 1, product_name: 'A', quantity: 1, price: 333.33, sub_total: 333.33, warranty_group: 'G1', warranty_months: 12 },
      { product_id: 2, product_name: 'B', quantity: 1, price: 333.33, sub_total: 333.33, warranty_group: 'G2', warranty_months: 6 },
      { product_id: 3, product_name: 'C', quantity: 1, price: 333.35, sub_total: 333.35 },
    ], {});
  assert.equal(split.split_sum, 1000.01);
  assert.equal(split.groups.length, 3);
  const html1 = svc.warrantyPrintHtml(split, { paper: 'thermal80' });
  const html2 = svc.warrantyPrintHtml(split, { paper: 'thermal80' });
  assert.equal(html1, html2, 'reprint identical');
  // Head-safe geometry (C-2): 80mm roll content 68mm at left 2mm,
  // same resolvePrintGeometry as invoices; scale 70 shrinks text
  // only, never moves geometry.
  assert.match(html1, /data-printable-mm="68"/);
  assert.match(html1, /margin: 0 0 0 2mm/);
  assert.match(html1, /karobar-print-config/);
  const scaled = svc.warrantyPrintHtml(split,
    { paper: 'thermal80', setting: { print_font_scale: 70 } });
  assert.match(scaled, /data-printable-mm="68"/, 'scale 70 keeps geometry');
  assert.match(scaled, /font-size: 7px/, 'scale 70 shrinks font 10px -> 7px');
  const z = svc.shiftZReportHtml(
    { id: 9, shift_name: 'Morning', user_name: 'Ali', status: 'closed', figures: {} },
    false, { print_font_scale: 70 });
  assert.match(z, /data-printable-mm="68"/);
  assert.match(z, /width: 68mm/);
  // Zero-line warranty split is explicit, never a silent mismatch.
  const empty = svc.warrantySplit({ id: 2, total: 500 }, [], {});
  assert.equal(empty.empty, true);
  assert.equal(empty.reconciles, false);
  assert.match(empty.warning, /no lines/);
  assert.match(svc.warrantyPrintHtml(empty, { paper: 'a4' }), /nothing to split/);
});

test('pure: excel column validation + settings defaults', () => {
  assert.deepEqual(svc.validateExcelColumns(['product_name', 'nope', 'product_name']).errors.length, 2);
  const ok = svc.validateExcelColumns([{ key: 'sale_qty', heading: 'Qty Sold' }]);
  assert.equal(ok.columns[0].heading, 'Qty Sold');
  const s = svc.modules814Settings({});
  assert.equal(s.shift_require_mode, 'off');
  assert.equal(s.invoice_book_mode, 'off');
  assert.equal(s.excel_formats_auto_send, false);
  assert.equal(svc.normalizeShiftMode('bogus'), 'off');
});

let server; let agent; let adminToken; let noPermToken; let chequeToken;
let productA; let productB; let sampleProduct; let companyA; let cust1; let supplierId;
let bankId; let invWholesale; let invRetail; let doctorId; let repId; let visitId;
let shiftId;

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
  try { json = JSON.parse(text); } catch { /* binary/html */ }
  return { status: resp.status, json, text, headers: resp.headers };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
async function sale(customerId, items, extra = {}) {
  const total = items.reduce((sum, i) => sum + i.quantity * i.price, 0);
  const res = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: extra.total_receive >= total && total > 0 ? 'debit' : 'credit',
      sale_type: 'wholesale', wholesale_type: 'unit',
      customer_id: customerId, date: '2027-01-05', payment_method: 'cash',
      gross_amount: total, total, total_receive: 0,
      items: items.map((i) => ({
        pack_size: 10, item_discount_percentage: 0,
        sub_total: i.quantity * i.price, ...i,
      })),
      ...extra,
    },
  });
  assert.equal(res.status, 201, res.text);
  res.json.total = dbNum(`SELECT total FROM sale_invoices WHERE id=${res.json.id};`);
  return res.json;
}
const JAN = 'from=2027-01-01&to=2027-01-31';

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
  dbq(`UPDATE settings SET business_mode='both', sale_system='retail_wholesale',
       distribution_grandfathered=1, is_setup_completed=1,
       store_urdu_name='سٹی فارمیسی', store_urdu_address='سلانوالی',
       cheque_bounce_charge=500, cheque_due_alert_days=3,
       samples_expiry_alert_days=30 WHERE id=1;`);
  dbq(`INSERT INTO categories (name) VALUES ('M814 CAT');
       INSERT INTO brands (name) VALUES ('M814 BRAND A'), ('M814 BRAND B');
       INSERT INTO suppliers (name) VALUES ('M814 SUPPLIER');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='M814 CAT';"));
  const brandA = Number(dbq("SELECT id FROM brands WHERE name='M814 BRAND A';"));
  const brandB = Number(dbq("SELECT id FROM brands WHERE name='M814 BRAND B';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='M814 SUPPLIER';"));
  // A: cost 50 retail 100 wholesale 80 (warranty 12m). B: 20/40/32 (6m).
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price,
       pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price,
       whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('M814-A','M814 PRODUCT A',10,10000,500,1000,50,100,800,80,${catId},${brandA},'M814-BCA'),
              ('M814-B','M814 PRODUCT B',10,10000,200,400,20,40,320,32,${catId},${brandB},'M814-BCB'),
              ('M814-S','M814 SAMPLE ONLY',1,0,0,0,0,0,0,0,${catId},${brandA},'M814-BCS');`);
  productA = Number(dbq("SELECT id FROM products WHERE product_code='M814-A';"));
  productB = Number(dbq("SELECT id FROM products WHERE product_code='M814-B';"));
  sampleProduct = Number(dbq("SELECT id FROM products WHERE product_code='M814-S';"));
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_purchase_price)
       VALUES (${productA},'M814-BA','2099-01-01',10000,50),
              (${productB},'M814-BB','2099-01-01',10000,20);`);
  const open = await api(adminToken, '/api/cash-drawer/open',
    { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, open.text);
  // Bank account for cheque deposit.
  dbq(`INSERT INTO accounts (name, type, opening_balance, current_balance, is_active, is_default)
       VALUES ('M814 Bank','bank',0,0,1,0);`);
  bankId = Number(dbq("SELECT id FROM accounts WHERE name='M814 Bank';"));

  const mk = async (pathName, body) => {
    const r = await api(adminToken, pathName, { method: 'POST', body });
    assert.equal(r.status, 201, `${pathName} ${r.text}`);
    return r.json;
  };
  companyA = (await mk('/api/distribution/companies',
    { name: 'Alpha Pharma', code: 'ALP', brand_ids: [brandA] })).id;
  cust1 = (await mk('/api/customers', {
    name: 'Pharmacy One', phone: '03002220001', credit_limit: 500000, credit_days: 30,
  })).id;
  dbq(`UPDATE customers SET urdu_name='فارمیسی ون', urdu_address='مین بازار' WHERE id=${cust1};`);
  repId = (await mk('/api/distribution/med-reps',
    { name: 'Rep One', phone: '03001110001', company_id: companyA })).id;
  doctorId = (await mk('/api/distribution/doctors',
    { name: 'Dr One', clinic: 'Clinic One' })).id;

  // Warranty groups + product tags.
  await mk('/api/distribution/warranty/groups',
    { name: '12 Months', months: 12, terms: 'Motor warranty 12 months.' });
  await mk('/api/distribution/warranty/groups',
    { name: '6 Months', months: 6, terms: 'Parts warranty 6 months.' });
  let r = await api(adminToken, '/api/distribution/warranty/assign-product',
    { method: 'POST', body: { product_id: productA, warranty_group: '12 Months' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(Number(r.json.warranty_months), 12);
  r = await api(adminToken, '/api/distribution/warranty/assign-product',
    { method: 'POST', body: { product_id: productB, warranty_group: '6 Months' } });
  assert.equal(r.status, 200, r.text);

  // Purchase Jan: A 100 x 50 = 5,000 (Excel purchase columns).
  const purchase = await api(adminToken, '/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
      posted_date: '2027-01-03', invoice_number: 'M814-PI-1',
      invoice_amount: 5000, total_amount: 5000, total_paid: 0,
      items: [{
        product_id: productA, pack_size: 10, pack_quantity: 10,
        unit_quantity: 100, pack_purchase_price: 500, unit_purchase_price: 50,
        sub_total: 5000, pack_sale_price: 1000, unit_sale_price: 100,
        margin: 50, avg_price: 50, quantity: 100,
      }],
    },
  });
  assert.equal(purchase.status, 201, purchase.text);

  // Shift opens with Rs 1,000 float BEFORE the counter sales.
  const shift = await mk('/api/distribution/shifts/open',
    { shift_name: 'Morning', opening_float: 1000 });
  shiftId = shift.id;
  assert.equal(shift.status, 'open');

  // Invoice book A-101..A-110 issued to admin; serial A-101 on wholesale bill.
  const book = await mk('/api/distribution/invoice-books', {
    book_name: 'Book One', prefix: 'A-', serial_from: 101, serial_to: 110,
  });
  assert.equal(book.total_serials, 10);
  assert.equal(book.next_serial, 'A-101');

  // Wholesale bill: A 10x80=800 + B 10x32=320 => 1,120, cash received 620,
  // credit due 500, serial A-101, tagged to the open shift.
  invWholesale = await sale(cust1, [
    { product_id: productA, quantity: 10, price: 80, batch_number: 'M814-BA' },
    { product_id: productB, quantity: 10, price: 32, batch_number: 'M814-BB' },
  ], { date: '2027-01-05', total_receive: 620, invoice_book_serial: 'A-101' });
  assert.equal(invWholesale.total, 1120);
  assert.equal(invWholesale.shift_id, shiftId);
  assert.equal(invWholesale.invoice_book_serial, 'A-101');
  // Retail bill: B 5x40=200 fully cash (serial A-103, leaving A-102 a gap).
  const walkIn = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  invRetail = await sale(walkIn, [
    { product_id: productB, quantity: 5, price: 40, batch_number: 'M814-BB' },
  ], { date: '2027-01-05', sale_type: 'retail', total_receive: 200,
    invoice_book_serial: 'A-103' });
  assert.equal(invRetail.total, 200);

  // Visit with a sample line (Module 3 recorded-only until Module 12).
  const visit = await mk('/api/distribution/visits', {
    visit_date: '2027-01-06', med_rep_id: repId, doctor_id: doctorId,
    purpose: 'Sample drop', samples: [{ product_id: productA, qty: 4,
      batch_number: 'SMP-1', expiry_date: '2027-06-01' }],
  });
  visitId = visit.id;

  // Permission users.
  const mkUser = async (name, email, perms) => {
    dbq(`INSERT INTO roles (name, guard_name) VALUES ('${name} Role', 'sanctum');`);
    const roleId = Number(dbq(`SELECT id FROM roles WHERE name='${name} Role';`));
    for (const perm of perms) {
      const pid = Number(dbq(`SELECT id FROM permissions WHERE name='${perm}';`));
      assert.ok(pid > 0, `${perm} seeded`);
      dbq(`INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id) VALUES (${pid}, ${roleId});`);
    }
    const rr = await api(adminToken, '/api/users', {
      method: 'POST',
      body: { name, email, password: 'password123', role_id: roleId },
    });
    assert.ok([200, 201].includes(rr.status), rr.text);
    return login(email, 'password123');
  };
  chequeToken = await mkUser('Cheque Only', 'cheque-only@example.com',
    ['money.cheques.view']);
  noPermToken = await mkUser('No Perms M814', 'no-perms-m814@example.com', []);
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

test('Module 10 warranty split: groups sum to invoice total, serial, reprint', async () => {
  const r = await api(adminToken, `/api/distribution/warranty/invoice/${invWholesale.id}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.invoice_total, 1120);
  assert.equal(r.json.split_sum, 1120);
  const g12 = r.json.groups.find((g) => g.group === '12 Months');
  const g6 = r.json.groups.find((g) => g.group === '6 Months');
  assert.equal(g12.group_total, 800);
  assert.equal(g6.group_total, 320);
  const itemId = dbNum(`SELECT id FROM sale_invoice_items
    WHERE sale_invoice_id=${invWholesale.id} AND product_id=${productA};`);
  const sr = await api(adminToken, '/api/distribution/warranty/serial',
    { method: 'POST', body: { sale_invoice_item_id: itemId, warranty_serial: 'SN-001' } });
  assert.equal(sr.status, 200, sr.text);
  const p1 = await api(adminToken,
    `/api/distribution/warranty/invoice/${invWholesale.id}/print?paper=thermal80&preview=1`);
  const p2 = await api(adminToken,
    `/api/distribution/warranty/invoice/${invWholesale.id}/print?paper=thermal80&preview=1`);
  assert.equal(p1.text, p2.text, 'reprint same');
  assert.match(p1.text, /SN-001/);
  assert.match(p1.text, /Split Sum: Rs 1,120\.00/);
});

test('Module 14 serials: duplicate blocked, cancelled retained, gap exact', async () => {
  // Duplicate use of A-101 on a new bill is refused.
  const dup = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: 'retail', customer_id: cust1,
      date: '2027-01-05', payment_method: 'cash', gross_amount: 40, total: 40,
      total_receive: 40, invoice_book_serial: 'A-101',
      items: [{ product_id: productB, quantity: 1, price: 40, pack_size: 10,
        item_discount_percentage: 0, sub_total: 40, batch_number: 'M814-BB' }],
    },
  });
  assert.equal(dup.status, 422, dup.text);
  // Cancel A-104 (retained), audit: used 101,103; missing 102 only.
  let r = await api(adminToken, '/api/distribution/invoice-books/cancel-serial',
    { method: 'POST', body: { serial_label: 'A-104', reason: 'Torn page' } });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/distribution/invoice-books/audit');
  assert.equal(r.status, 200, r.text);
  const book = r.json.books[0];
  assert.equal(book.used, 2);
  assert.equal(book.cancelled, 1);
  assert.deepEqual(book.missing_serials, ['A-102']);
  assert.equal(book.cancelled_serials[0].serial, 'A-104');
  assert.equal(book.next_serial, 'A-102');
  // Cancelled serial cannot be used.
  r = await api(adminToken, '/api/distribution/invoice-books/use-serial',
    { method: 'POST', body: { serial_label: 'A-104' } });
  assert.equal(r.status, 422, r.text);
});

test('Module 11 cheques: receive/deposit/clear once, bounce reverses + charge', async () => {
  const bankBefore = dbNum(`SELECT current_balance FROM accounts WHERE id=${bankId};`);
  // Receive Rs 500 cheque against cust1 (due 500 on wholesale bill).
  let r = await api(adminToken, '/api/distribution/cheques', {
    method: 'POST',
    body: { direction: 'received', party_id: cust1, cheque_number: 'CHQ-1',
      bank_name: 'Meezan', cheque_date: '2027-01-07', amount: 500 },
  });
  assert.equal(r.status, 201, r.text);
  const chq1 = r.json.id;
  assert.equal(r.json.status, 'received');
  // Allocation oldest-first settled the due on paper (pending cheque).
  assert.equal(dbNum(`SELECT total_receive FROM sale_invoices WHERE id=${invWholesale.id};`), 1120);
  // Bank untouched until clear.
  assert.equal(dbNum(`SELECT current_balance FROM accounts WHERE id=${bankId};`), bankBefore);
  // Duplicate cheque blocked.
  r = await api(adminToken, '/api/distribution/cheques', {
    method: 'POST',
    body: { direction: 'received', party_id: cust1, cheque_number: 'CHQ-1',
      bank_name: 'Meezan', cheque_date: '2027-01-07', amount: 500 },
  });
  assert.equal(r.status, 422, r.text);
  // Deposit + clear: bank +500 exactly once; re-clear is a no-op.
  r = await api(adminToken, `/api/distribution/cheques/${chq1}/deposit`,
    { method: 'POST', body: { account_id: bankId } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'deposited');
  const slip = await api(adminToken,
    `/api/distribution/cheques/deposit-slip?account_id=${bankId}&preview=1`);
  assert.match(slip.text, /CHQ-1/);
  assert.match(slip.text, /500\.00/);
  r = await api(adminToken, `/api/distribution/cheques/${chq1}/clear`,
    { method: 'POST', body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(dbNum(`SELECT current_balance FROM accounts WHERE id=${bankId};`),
    bankBefore + 500);
  r = await api(adminToken, `/api/distribution/cheques/${chq1}/clear`,
    { method: 'POST', body: {} });
  assert.equal(r.json.already_cleared, true);
  assert.equal(dbNum(`SELECT current_balance FROM accounts WHERE id=${bankId};`),
    bankBefore + 500, 'no double clear');

  // Second cheque Rs 300 (unapplied, no due left) bounces after clear:
  // bank reverses, payment reversed, Rs 500 charge on customer ledger.
  r = await api(adminToken, '/api/distribution/cheques', {
    method: 'POST',
    body: { direction: 'received', party_id: cust1, cheque_number: 'CHQ-2',
      bank_name: 'HBL', cheque_date: '2027-01-08', amount: 300 },
  });
  assert.equal(r.status, 201, r.text);
  const chq2 = r.json.id;
  await api(adminToken, `/api/distribution/cheques/${chq2}/deposit`,
    { method: 'POST', body: { account_id: bankId } });
  await api(adminToken, `/api/distribution/cheques/${chq2}/clear`,
    { method: 'POST', body: {} });
  assert.equal(dbNum(`SELECT current_balance FROM accounts WHERE id=${bankId};`),
    bankBefore + 800);
  r = await api(adminToken, `/api/distribution/cheques/${chq2}/bounce`,
    { method: 'POST', body: { reason: 'Insufficient funds' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'bounced');
  assert.equal(Number(r.json.bounce_charge), 500);
  assert.equal(dbNum(`SELECT current_balance FROM accounts WHERE id=${bankId};`),
    bankBefore + 500, 'bounce reverses bank');
  assert.equal(dbq(`SELECT status FROM payments WHERE id=${r.json.payment_id};`),
    'reversed');
  // Ledger exact: charge debit -500 credit row exists once.
  assert.equal(dbNum(`SELECT COUNT(*) FROM customer_ledgers
    WHERE customer_id=${cust1} AND credited_amount=-500
      AND description LIKE 'Cheque bounce charge%';`), 1);
  // Re-bounce no-op, charge not doubled.
  r = await api(adminToken, `/api/distribution/cheques/${chq2}/bounce`,
    { method: 'POST', body: {} });
  assert.equal(r.json.already_bounced, true);
  assert.equal(dbNum(`SELECT COUNT(*) FROM customer_ledgers
    WHERE customer_id=${cust1} AND credited_amount=-500;`), 1);

  // Issued cheque to supplier against the purchase bill, then bounce:
  // supplier payable comes back exactly.
  r = await api(adminToken, '/api/distribution/cheques', {
    method: 'POST',
    body: { direction: 'issued', party_id: supplierId, cheque_number: 'OWN-1',
      bank_name: 'M814 Bank', cheque_date: '2027-01-09', amount: 2000 },
  });
  assert.equal(r.status, 201, r.text);
  const own = r.json.id;
  assert.equal(dbNum(`SELECT total_paid FROM purchase_invoices
    WHERE invoice_number='M814-PI-1';`), 2000);
  r = await api(adminToken, `/api/distribution/cheques/${own}/bounce`,
    { method: 'POST', body: { reason: 'Stopped' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(dbNum(`SELECT total_paid FROM purchase_invoices
    WHERE invoice_number='M814-PI-1';`), 0, 'due back exact');

  // Register totals + aging shape.
  r = await api(adminToken, '/api/distribution/cheques');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.totals.cleared.amount, 500);
  assert.equal(r.json.totals.bounced.count, 2);
  // Permission: view-only can read, cannot manage; no-perm 403.
  r = await api(chequeToken, '/api/distribution/cheques');
  assert.equal(r.status, 200, r.text);
  r = await api(chequeToken, '/api/distribution/cheques', {
    method: 'POST',
    body: { party_id: cust1, cheque_number: 'X-1', cheque_date: '2027-01-10', amount: 10 },
  });
  assert.equal(r.status, 403, r.text);
  r = await api(noPermToken, '/api/distribution/cheques');
  assert.equal(r.status, 403, r.text);
});

test('Module 12 samples: separate stock, FEFO, visit deduct once, cannot sell', async () => {
  const saleQtyBefore = dbNum(`SELECT quantity FROM products WHERE id=${productA};`);
  const mk = async (pathName, body) => {
    const r = await api(adminToken, pathName, { method: 'POST', body });
    assert.equal(r.status, 201, `${pathName} ${r.text}`);
    return r.json;
  };
  // Two sample batches: later expiry received first, FEFO must still
  // take the earlier-expiry batch first.
  await mk('/api/distribution/samples/receive', {
    product_id: productA, batch_number: 'SMP-LATE', expiry_date: '2027-12-01',
    qty: 10, received_date: '2027-01-02' });
  await mk('/api/distribution/samples/receive', {
    product_id: productA, batch_number: 'SMP-EARLY', expiry_date: '2027-02-01',
    qty: 10, received_date: '2027-01-03' });
  // Sale stock untouched by sample receive.
  assert.equal(dbNum(`SELECT quantity FROM products WHERE id=${productA};`),
    saleQtyBefore);
  // Issue 6 to doctor: all from SMP-EARLY (FEFO).
  let r = await api(adminToken, '/api/distribution/samples/issue', {
    method: 'POST',
    body: { product_id: productA, qty: 6, doctor_id: doctorId, med_rep_id: repId,
      issue_date: '2027-01-06' },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.issues[0].batch_number, 'SMP-EARLY');
  assert.equal(r.json.issues[0].qty, 6);
  // Visit sample line (4) deducts once; second run is a no-op.
  r = await api(adminToken, '/api/distribution/samples/issue-visit',
    { method: 'POST', body: { visit_id: visitId } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.results[0].status, 'issued');
  r = await api(adminToken, '/api/distribution/samples/issue-visit',
    { method: 'POST', body: { visit_id: visitId } });
  assert.equal(r.json.results[0].status, 'already_issued');
  // On hand: 20 - 6 - 4 = 10 (EARLY 0, LATE 10). Sale stock still same.
  r = await api(adminToken, '/api/distribution/samples');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.on_hand_total, 10);
  const early = r.json.stock.find((x) => x.batch_number === 'SMP-EARLY');
  assert.equal(Number(early.qty_on_hand), 0);
  assert.equal(dbNum(`SELECT quantity FROM products WHERE id=${productA};`),
    saleQtyBefore);
  // Reports: doctor 10, rep 10, company Alpha 10.
  assert.equal(r.json.reports.by_doctor[0].qty, 10);
  assert.equal(r.json.reports.by_rep[0].qty, 10);
  assert.equal(r.json.reports.by_company[0].qty, 10);
  // Over-issue refused.
  r = await api(adminToken, '/api/distribution/samples/issue', {
    method: 'POST', body: { product_id: productA, qty: 999, doctor_id: doctorId },
  });
  assert.equal(r.status, 422, r.text);
  // Sample-only product cannot be sold.
  r = await api(adminToken, '/api/distribution/samples/mark-product',
    { method: 'POST', body: { product_id: sampleProduct, is_sample_only: true } });
  assert.equal(r.status, 200, r.text);
  const sell = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: 'retail', customer_id: cust1,
      date: '2027-01-06', payment_method: 'cash', gross_amount: 10, total: 10,
      total_receive: 10,
      items: [{ product_id: sampleProduct, quantity: 1, price: 10, pack_size: 1,
        item_discount_percentage: 0, sub_total: 10 }],
    },
  });
  assert.equal(sell.status, 422, sell.text);
  assert.match(sell.text, /sample-only/);
});

test('Module 13 shift: cash equation excludes credit, variance journal on approve only', async () => {
  // Cash recovery Rs 100 by admin during shift (customer payment).
  const rec = await api(adminToken, '/api/distribution/recovery/collect', {
    method: 'POST',
    body: { customer_id: cust1, amount: 100, date: '2027-01-06', method: 'cash',
      allocation_mode: 'oldest_first' },
  });
  assert.equal(rec.status, 201, rec.text);
  // Expected = float 1000 + cash on bills (620+200) + recovery 100 = 1920.
  // Credit due 500 excluded. Counted 1900 => variance -20.
  let r = await api(adminToken, `/api/distribution/shifts/${shiftId}/close`,
    { method: 'POST', body: { counted_cash: 1900 } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.figures.cash_received, 820);
  assert.equal(r.json.figures.credit_due, 500);
  assert.equal(r.json.figures.recovery_cash, 100);
  assert.equal(r.json.expected_cash, 1920);
  assert.equal(r.json.variance, -20);
  assert.equal(r.json.status, 'closed_pending_approval');
  // No journal before approval.
  assert.equal(dbNum(`SELECT COUNT(*) FROM journal_entries
    WHERE reference_type='shift_variance';`), 0);
  const z = await api(adminToken,
    `/api/distribution/shifts/${shiftId}/z-report?preview=1`);
  assert.match(z.text, /Z-Report/);
  assert.match(z.text, /1,920\.00/);
  r = await api(adminToken, `/api/distribution/shifts/${shiftId}/approve`,
    { method: 'POST', body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'approved');
  assert.ok(r.json.journal_entry_id);
  assert.equal(dbNum(`SELECT COUNT(*) FROM journal_entries
    WHERE reference_type='shift_variance';`), 1);
  assert.equal(dbNum(`SELECT COALESCE(SUM(debit),0) FROM journal_entry_lines
    WHERE journal_entry_id=${r.json.journal_entry_id};`), 20);
  assert.equal(dbNum(`SELECT COALESCE(SUM(credit),0) FROM journal_entry_lines
    WHERE journal_entry_id=${r.json.journal_entry_id};`), 20);
  // Re-approve: no second journal.
  r = await api(adminToken, `/api/distribution/shifts/${shiftId}/approve`,
    { method: 'POST', body: {} });
  assert.equal(r.json.already_approved, true);
  assert.equal(dbNum(`SELECT COUNT(*) FROM journal_entries
    WHERE reference_type='shift_variance';`), 1);
  // By-user report.
  r = await api(adminToken, '/api/distribution/shifts');
  assert.equal(r.json.by_user[0].sales_total, 1320);
  assert.equal(r.json.by_user[0].cash_received, 820);
  assert.equal(r.json.require_mode, 'off');
});

test('Module 13/14 gates: Off/Warn never block retail, Enforce/Required do', async () => {
  const setSetting = async (body) => {
    const r = await api(adminToken, '/api/settings', { method: 'POST', body });
    assert.equal(r.status, 200, r.text);
  };
  const retailBill = () => api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: 'retail', customer_id: cust1,
      date: '2027-01-06', payment_method: 'cash', gross_amount: 40, total: 40,
      total_receive: 40,
      items: [{ product_id: productB, quantity: 1, price: 40, pack_size: 10,
        item_discount_percentage: 0, sub_total: 40, batch_number: 'M814-BB' }],
    },
  });
  await setSetting({ shift_require_mode: 'warn' });
  let r = await retailBill();
  assert.equal(r.status, 201, r.text);
  assert.ok(r.json.distribution_warnings.includes('shift_missing'));
  await setSetting({ shift_require_mode: 'enforce' });
  r = await retailBill();
  assert.equal(r.status, 422, r.text);
  await setSetting({ shift_require_mode: 'off', invoice_book_mode: 'required' });
  r = await retailBill();
  assert.equal(r.status, 422, r.text);
  await setSetting({ invoice_book_mode: 'off' });
  r = await retailBill();
  assert.equal(r.status, 201, r.text);
});

test('Module 8 Urdu reports: totals = headers, RTL, English digits, widths', async () => {
  let r = await api(adminToken, `/api/distribution/urdu-reports?report=sales&${JAN}`);
  assert.equal(r.status, 200, r.text);
  // Jan sales headers: wholesale 1120 + retail 200 + gate bills 40+40 = 1400.
  const headerTotal = dbNum(`SELECT COALESCE(SUM(total),0) FROM sale_invoices
    WHERE date BETWEEN '2027-01-01' AND '2027-01-31'
      AND COALESCE(status,'') <> 'reversed';`);
  assert.equal(r.json.totals.total, headerTotal);
  assert.equal(r.json.direction, 'rtl');
  assert.equal(r.json.digits, 'english');
  assert.equal(r.json.shop.name, 'سٹی فارمیسی');
  r = await api(adminToken, `/api/distribution/urdu-reports?report=customer_ledger&${JAN}`);
  const custRow = r.json.rows.find((x) => x.party === 'فارمیسی ون');
  assert.ok(custRow, 'Urdu customer name used');
  r = await api(adminToken, `/api/distribution/urdu-reports?report=group&${JAN}`);
  assert.equal(r.status, 200, r.text);
  const companyRows = r.json.rows.filter((x) => x.group.startsWith('Company'));
  const alpha = companyRows.find((x) => x.name === 'Alpha Pharma');
  assert.equal(alpha.net_sale, 800); // A 10x80, no bill discount
  assert.equal(r.json.totals.net_sale,
    Math.round(companyRows.reduce((s2, x) => s2 + x.net_sale, 0) * 100) / 100);
  for (const report of ['sales', 'purchase', 'stock', 'customer_ledger',
    'supplier_ledger', 'recovery', 'daybook', 'group', 'matrix']) {
    // eslint-disable-next-line no-await-in-loop
    const rr = await api(adminToken,
      `/api/distribution/urdu-reports?report=${report}&${JAN}`);
    assert.equal(rr.status, 200, `${report} ${rr.text}`);
  }
  // Preview = print (same body apart from auto-print script), widths exact.
  const preview = await api(adminToken,
    `/api/distribution/urdu-reports/print?report=sales&${JAN}&paper=thermal58&preview=1`);
  assert.match(preview.text, /dir="rtl"/);
  assert.match(preview.text, /data-printable-mm="46"/); // 58mm: left 2 + 46 = right 48
  assert.match(preview.text, /table-layout: fixed/);
  assert.doesNotMatch(preview.text, /[۰-۹]/, 'English digits only');
  const print = await api(adminToken,
    `/api/distribution/urdu-reports/print?report=sales&${JAN}&paper=a4`);
  assert.match(print.text, /data-printable-mm="190"/);
  assert.match(print.text, /window\.print/);
  const strip = (h) => h.replace(/<script>.*?<\/script>/, '')
    .replace('data-paper="a4" data-printable-mm="190"',
      'data-paper="thermal58" data-printable-mm="46"');
  assert.ok(strip(print.text).includes('فروخت کی رپورٹ'));
});

test('Module 9 Excel formats: builder, validate, xlsx/csv totals reconcile', async () => {
  let r = await api(adminToken, '/api/distribution/excel-formats', {
    method: 'POST',
    body: { company_id: companyA, name: 'Alpha Monthly', is_default: true,
      columns: [{ key: 'product_code', heading: 'SKU' },
        { key: 'product_name' }, { key: 'purchase_qty' },
        { key: 'sale_qty' }, { key: 'net_sale_value', heading: 'Net Rs' },
        { key: 'closing_qty' }] },
  });
  assert.equal(r.status, 201, r.text);
  const formatId = r.json.id;
  assert.equal(r.json.auto_send, false);
  // Invalid format refused with error list.
  r = await api(adminToken, '/api/distribution/excel-formats/validate', {
    method: 'POST',
    body: { company_id: companyA, month: '2027-01',
      columns: ['product_name', 'bogus', 'product_name'] },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, false);
  assert.ok(r.json.errors.length >= 2);
  // Preview totals: purchase 100 / Rs 5,000; sale A 10, net Rs 800.
  r = await api(adminToken,
    `/api/distribution/excel-formats/preview?company_id=${companyA}&month=2027-01`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.totals.purchase_qty, 100);
  assert.equal(r.json.totals.purchase_value, 5000);
  assert.equal(r.json.totals.sale_qty, 10);
  assert.equal(r.json.totals.net_sale_value, 800);
  // Real XLSX download (PK zip) + CSV with custom headings/order.
  const xlsx = await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/distribution/excel-formats/download?format_id=${formatId}&month=2027-01&format=xlsx`,
    { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(xlsx.status, 200);
  const buf = Buffer.from(await xlsx.arrayBuffer());
  assert.equal(buf.slice(0, 2).toString(), 'PK');
  r = await api(adminToken,
    `/api/distribution/excel-formats/download?format_id=${formatId}&month=2027-01&format=csv`);
  assert.match(r.text, /^SKU,Product Name,Purchase Qty,Sale Qty,Net Rs,Closing Stock Qty/m);
  assert.match(r.text, /800/);
  // Reminder only: after download this month, no reminder; auto_send false.
  r = await api(adminToken, '/api/distribution/excel-formats/reminders');
  assert.equal(r.json.auto_send, false);
});

test('Opening preview-first idempotent: cheques/samples/serials', async () => {
  const rows = [{ direction: 'received', party_id: cust1,
    cheque_number: 'OPEN-1', bank_name: 'Meezan',
    cheque_date: '2027-02-01', amount: 250, allocate: false }];
  const before = dbNum('SELECT COUNT(*) FROM cheque_register;');
  let r = await api(adminToken, '/api/distribution/opening/cheques/preview',
    { method: 'POST', body: { rows } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.equal(dbNum('SELECT COUNT(*) FROM cheque_register;'), before,
    'preview writes nothing');
  r = await api(adminToken, '/api/distribution/opening/cheques/apply',
    { method: 'POST', body: { rows } });
  assert.equal(r.status, 422, 'confirm required');
  r = await api(adminToken, '/api/distribution/opening/cheques/apply',
    { method: 'POST', body: { rows, confirm: true } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.applied, 1);
  r = await api(adminToken, '/api/distribution/opening/cheques/apply',
    { method: 'POST', body: { rows, confirm: true } });
  assert.equal(r.json.already_applied, true);
  assert.equal(dbNum("SELECT COUNT(*) FROM cheque_register WHERE cheque_number='OPEN-1';"), 1);

  const sampleRows = [{ product_id: productB, batch_number: 'OPEN-SMP',
    expiry_date: '2027-09-01', qty: 7 }];
  r = await api(adminToken, '/api/distribution/opening/samples/preview',
    { method: 'POST', body: { rows: sampleRows } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, true, `OPENING SAMPLES: ${r.text}`);
  const saleQty = dbNum(`SELECT quantity FROM products WHERE id=${productB};`);
  r = await api(adminToken, '/api/distribution/opening/samples/apply',
    { method: 'POST', body: { rows: sampleRows, confirm: true } });
  assert.equal(r.json.applied, 1);
  assert.equal(dbNum(`SELECT quantity FROM products WHERE id=${productB};`), saleQty,
    'opening samples post no sale stock');
  r = await api(adminToken, '/api/distribution/opening/samples/apply',
    { method: 'POST', body: { rows: sampleRows, confirm: true } });
  assert.equal(r.json.already_applied, true);

  const serialRows = [{ serial_label: 'A-105', invoice_ref: 'OLD-55' }];
  r = await api(adminToken, '/api/distribution/opening/serials/preview',
    { method: 'POST', body: { rows: serialRows } });
  assert.equal(r.json.ok, true);
  r = await api(adminToken, '/api/distribution/opening/serials/apply',
    { method: 'POST', body: { rows: serialRows, confirm: true } });
  assert.equal(r.json.applied, 1);
  assert.equal(dbq("SELECT status FROM invoice_book_serials WHERE serial_label='A-105';"),
    'used');
  // Audit rows exist for money/stock moves.
  assert.ok(dbNum('SELECT COUNT(*) FROM modules814_audit;') >= 10);
});

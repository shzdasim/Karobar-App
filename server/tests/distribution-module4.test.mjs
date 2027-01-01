// Distribution Module 4 (2026-12-27): Period Close/Lock (checklist,
// opening=closing, CLOSE+password, mismatch block, close posts
// nothing, Enforce/Warn/Off on EVERY dated posting path, manager
// PIN+reason unlock audited, re-close, year close), Principal Excel
// Pack (real .xlsx, totals reconcile with Module 2 group-by, preview
// = file, recovery off default, manual share, reminder), Urdu print
// payload (licence/NTN/town/salesman/scheme/previous/to-collect,
// Urdu customer fields, English product names/digits, no CNIC).
// Seeded exact-money scenario on scratch SQLite; fake data only.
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
const SERVER_PORT = 3485;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `dist4-${process.pid}-`));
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
const periodLock = require('../src/services/periodLock.js');
const { buildXlsx } = require('../src/services/xlsxWriter.js');

const pad = (x) => String(x).padStart(2, '0');
const now = new Date();
const TODAY = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const prevDate = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 15));
const PREV_PERIOD = `${prevDate.getUTCFullYear()}-${pad(prevDate.getUTCMonth() + 1)}`;
const PREV_DAY = `${PREV_PERIOD}-15`;
const PREV_FROM = `${PREV_PERIOD}-01`;
const PREV_TO = `${PREV_PERIOD}-${pad(new Date(Date.UTC(
  prevDate.getUTCFullYear(), prevDate.getUTCMonth() + 1, 0)).getUTCDate())}`;

// ---------- pure helpers ----------
test('pure: settings defaults (Off/optional/off), period maths, xlsx zip', () => {
  const s = periodLock.module4Settings({});
  assert.equal(s.period_lock_policy, 'off');
  assert.equal(s.period_stock_count_required, false);
  assert.equal(s.period_close_reminder, true);
  assert.equal(s.excel_reminder_enabled, true);
  assert.equal(s.excel_auto_send_enabled, false);
  assert.equal(s.excel_recovery_sheet_default, false);
  assert.equal(s.print_language, 'english');
  assert.equal(periodLock.periodLabel('2026-12'), 'December 2026');
  assert.equal(periodLock.nextPeriod('2026-12'), '2027-01');
  assert.deepEqual(periodLock.periodRange('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
  assert.match(periodLock.lockMessage('2026-12'), /December 2026 is closed\. Use a January date/);
  const buf = buildXlsx([{
    name: 'Summary', titleRows: ['Shop', 'Co — Summary', 'Period: x'],
    columns: [{ header: 'Item', width: 30 }, { header: 'Amount', width: 16, format: 'money' }],
    rows: [['Net', 1234.5]], totalsRow: ['TOTAL', 1234.5],
  }]);
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  assert.ok(buf.length > 500);
});

// ---------- integration ----------
let server; let agent; let adminToken; let adminId;
let companyA; let productA; let productB; let customerA; let supplierA;
let cashAccountId; let expenseCategoryId;
let saleLocked; let purchaseLocked; let saleReturnLocked; let purchaseReturnLocked;
let paymentLocked; let manualLedgerId; let expenseLocked;
let claimId; let settlementId; let gatepassLocked; let lateDiscountLocked;
let openingAtClose;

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
  const buf = Buffer.from(await resp.arrayBuffer());
  const text = buf.toString('utf8');
  let json = {};
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: resp.status, json, text, buf, headers: resp.headers };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
async function setPolicy(policy) {
  const r = await api(adminToken, '/api/settings', {
    method: 'POST',
    // Weakening the lock needs manager PIN + reason (fix E-B3);
    // sending them always is harmless when strengthening.
    body: {
      distribution_period_lock_policy: policy,
      period_lock_policy_pin: '2468',
      period_lock_policy_reason: 'Test policy change',
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.distribution_period_lock_policy, policy);
}
function assertLocked(r, label) {
  assert.equal(r.status, 423, `${label}: expected 423, got ${r.status} ${r.text}`);
  assert.equal(r.json.code, 'period_locked', label);
  assert.equal(r.json.period, PREV_PERIOD, label);
  assert.match(r.json.message, /is closed\. Use a .* date, or ask a manager to unlock\./, label);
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
  adminId = dbNum("SELECT id FROM users WHERE email='admin@example.com';");

  dbq(`UPDATE settings SET business_mode='both', sale_system='retail_wholesale',
       distribution_grandfathered=1, store_name='M4 Test Shop' WHERE id=1;`);
  dbq(`INSERT INTO categories (name) VALUES ('M4 CAT');
       INSERT INTO brands (name) VALUES ('M4 BRAND A'), ('M4 BRAND B');
       INSERT INTO suppliers (name) VALUES ('M4 SUPPLIER A');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = dbNum("SELECT id FROM categories WHERE name='M4 CAT';");
  const brandA = dbNum("SELECT id FROM brands WHERE name='M4 BRAND A';");
  const brandB = dbNum("SELECT id FROM brands WHERE name='M4 BRAND B';");
  supplierA = dbNum("SELECT id FROM suppliers WHERE name='M4 SUPPLIER A';");
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('M4-A','M4 PRODUCT A',10,10000,500,1000,50,100,800,80,${catId},${brandA},'M4-A-BC'),
              ('M4-B','M4 PRODUCT B',10,5000,200,400,20,40,320,32,${catId},${brandB},'M4-B-BC');`);
  productA = dbNum("SELECT id FROM products WHERE product_code='M4-A';");
  productB = dbNum("SELECT id FROM products WHERE product_code='M4-B';");
  const expirySoon = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
  const expiryPast = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_purchase_price)
       VALUES (${productA},'M4-BA1','${expirySoon}',100,50),
              (${productA},'M4-BA-EXP','${expiryPast}',40,50),
              (${productB},'M4-BB1','2030-01-01',5000,20);`);
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  cashAccountId = dbNum("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;");
  const open = await api(adminToken, '/api/cash-drawer/open',
    { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, open.text);
  expenseCategoryId = dbNum('SELECT id FROM expense_categories ORDER BY id LIMIT 1;');
  if (!expenseCategoryId) {
    dbq("INSERT INTO expense_categories (name) VALUES ('M4 EXPENSE');");
    expenseCategoryId = dbNum("SELECT id FROM expense_categories WHERE name='M4 EXPENSE';");
  }

  // Company with the NEW email/whatsapp fields + brand link.
  let r = await api(adminToken, '/api/distribution/companies', {
    method: 'POST',
    body: {
      name: 'M4 Principal Co', code: 'M4P', default_supplier_id: supplierA,
      email: 'principal@example.com', whatsapp: '03001234567', brand_ids: [brandA],
    },
  });
  assert.equal(r.status, 201, r.text);
  companyA = r.json.id;
  assert.equal(r.json.email, 'principal@example.com');
  assert.equal(r.json.whatsapp, '03001234567');

  // Town + salesman + customer with Urdu print identity.
  r = await api(adminToken, '/api/distribution/salesmen',
    { method: 'POST', body: { name: 'M4 Salesman', mobile: '03001110001' } });
  assert.equal(r.status, 201, r.text);
  const salesmanId = r.json.id;
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'M4 Town', default_salesman_id: salesmanId } });
  assert.equal(r.status, 201, r.text);
  const townId = r.json.id;
  r = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: {
      name: 'M4 Pharmacy', phone: '03002220001', address: 'Main Bazaar',
      urdu_name: 'ایم فور فارمیسی', urdu_address: 'مین بازار',
      print_language: 'urdu',
      distribution_customer_type: 'Retail Pharmacy',
      town_id: townId, distribution_salesman_id: salesmanId,
      drug_licence_no: 'LIC-M4-1', tax_number: 'NTN-M4-1', cnic: '35202-0000000-1',
      credit_limit: 100000, credit_days: 30,
    },
  });
  assert.equal(r.status, 201, r.text);
  customerA = r.json.id || r.json.customer?.id;
  assert.ok(customerA, r.text);
  assert.equal(dbq(`SELECT urdu_name FROM customers WHERE id=${customerA};`), 'ایم فور فارمیسی');
  assert.equal(dbq(`SELECT print_language FROM customers WHERE id=${customerA};`), 'urdu');

  // Scheme Buy 10 Get 2 for product A (company scheme) before sales.
  r = await api(adminToken, '/api/distribution/schemes', {
    method: 'POST',
    body: {
      name: 'M4 Buy10 Get2', company_id: companyA, applies_scope: 'product',
      applies_id: productA, kind: 'bonus', buy_qty: 10, get_qty: 2,
    },
  });
  assert.equal(r.status, 201, r.text);

  // ---- Documents dated in the PREVIOUS month (to be locked) ----
  const sale = async (date, qty, price, discPct = 0) => {
    const gross = qty * price;
    const total = gross * (1 - discPct / 100);
    const res = await api(adminToken, '/api/sale-invoices', {
      method: 'POST',
      body: {
        invoice_type: 'credit', sale_type: 'wholesale', wholesale_type: 'unit',
        customer_id: customerA, date, payment_method: 'cash',
        gross_amount: gross, total, total_receive: 0,
        items: [{
          product_id: productA, pack_size: 10, quantity: qty, price,
          item_discount_percentage: discPct, sub_total: total, batch_number: 'M4-BA1',
        }],
      },
    });
    assert.equal(res.status, 201, res.text);
    return res.json;
  };
  // 25 x 80, 10% item discount: gross 2000, discount 200, net 1800,
  // bonus 4 free (scheme), rest 5.
  saleLocked = await sale(PREV_DAY, 25, 80, 10);

  const purchase = async (date, qty, unit) => {
    const total = qty * unit;
    const res = await api(adminToken, '/api/purchase-invoices', {
      method: 'POST',
      body: {
        supplier_id: supplierA, invoice_type: 'credit', payment_method: 'cash',
        posted_date: date, invoice_number: `M4-PI-${date}-${qty}`,
        invoice_amount: total, total_amount: total, total_paid: 0,
        items: [{
          product_id: productA, pack_size: 10, pack_quantity: qty / 10,
          unit_quantity: qty, pack_purchase_price: unit * 10,
          unit_purchase_price: unit, sub_total: total,
          pack_sale_price: unit * 20, unit_sale_price: unit * 2, margin: 50,
          avg_price: unit, quantity: qty,
        }],
      },
    });
    assert.equal(res.status, 201, res.text);
    return res.json;
  };
  purchaseLocked = await purchase(PREV_DAY, 100, 50); // 5,000 payable

  r = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerA, sale_invoice_id: saleLocked.id, date: PREV_DAY,
      settlement_mode: 'credit_note',
      items: [{ product_id: productA, unit_return_quantity: 2, unit_sale_price: 80, batch_number: 'M4-BA1' }],
    },
  });
  assert.equal(r.status, 201, r.text);
  saleReturnLocked = r.json;

  r = await api(adminToken, '/api/purchase-returns', {
    method: 'POST',
    body: {
      supplier_id: supplierA, purchase_invoice_id: purchaseLocked.id, date: PREV_DAY,
      items: [{ product_id: productA, return_unit_quantity: 5, unit_purchase_price: 50, pack_size: 10 }],
    },
  });
  assert.equal(r.status, 201, r.text);
  purchaseReturnLocked = r.json;

  r = await api(adminToken, '/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: customerA, amount: 500,
      payment_date: PREV_DAY, payment_method: 'cash',
    },
  });
  assert.equal(r.status, 201, r.text);
  paymentLocked = r.json.payment || r.json;

  r = await api(adminToken, '/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: customerA, entry_date: PREV_DAY, entry_type: 'manual',
      invoice_total: 300, total_received: 0, description: 'M4 manual udhar',
    },
  });
  assert.equal(r.status, 201, r.text);
  manualLedgerId = dbNum(
    `SELECT id FROM customer_ledgers WHERE customer_id=${customerA} AND entry_type='manual' ORDER BY id DESC LIMIT 1;`);

  r = await api(adminToken, '/api/expenses', {
    method: 'POST',
    body: {
      expense_category_id: expenseCategoryId, amount: 250, date: PREV_DAY,
      payment_method: 'cash', description: 'M4 locked expense',
    },
  });
  assert.equal(r.status, 201, r.text);
  expenseLocked = r.json.expense || r.json;

  // Claim sent+approved (waiting) and one settlement dated PREV_DAY.
  r = await api(adminToken, '/api/distribution/claims', {
    method: 'POST',
    body: {
      company_id: companyA, claim_type: 'Expiry', claim_date: PREV_DAY,
      items: [{ product_id: productA, quantity: 40, rate: 50, claim_percent: 100 }],
    },
  });
  assert.equal(r.status, 201, r.text);
  claimId = r.json.id;
  await api(adminToken, `/api/distribution/claims/${claimId}/send`, { method: 'POST', body: {} });
  r = await api(adminToken, `/api/distribution/claims/${claimId}/approve`,
    { method: 'POST', body: { approved_amount: 1800 } });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, `/api/distribution/claims/${claimId}/settle`, {
    method: 'POST',
    body: {
      settlement_type: 'credit_note', amount: 800, settlement_date: PREV_DAY,
      reference: 'M4-CN-1',
    },
  });
  assert.equal(r.status, 201, r.text);
  settlementId = dbNum(
    `SELECT id FROM distribution_claim_settlements WHERE claim_id=${claimId} ORDER BY id DESC LIMIT 1;`);
  // Settle endpoint dates today; backdate the row so its cancel is a
  // locked-period posting in the enforce test.
  dbq(`UPDATE distribution_claim_settlements SET settlement_date='${PREV_DAY}' WHERE id=${settlementId};`);

  // Recurring monthly expense head two months back: process-recurring
  // would spawn one dated in the locked month.
  const twoBack = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 2, 15)).toISOString().slice(0, 10);
  r = await api(adminToken, '/api/expenses', {
    method: 'POST',
    body: {
      expense_category_id: expenseCategoryId, amount: 100, date: twoBack,
      payment_method: 'cash', description: 'M4 recurring rent',
      is_recurring: true, recurring_frequency: 'monthly',
    },
  });
  assert.equal(r.status, 201, r.text);

  // Gatepass with supply date in the locked month.
  r = await api(adminToken, '/api/distribution/gatepasses', {
    method: 'POST',
    body: { customer_id: customerA, supply_date: PREV_DAY, invoice_ids: [saleLocked.id] },
  });
  assert.equal(r.status, 201, r.text);
  gatepassLocked = r.json;

  // Late discount draft dated in the locked month.
  r = await api(adminToken, '/api/distribution/late-discounts', {
    method: 'POST',
    body: {
      customer_id: customerA, invoice_ids: [saleLocked.id], kind: 'percent',
      percent: 5, company_id: companyA, discount_date: PREV_DAY,
    },
  });
  assert.equal(r.status, 201, r.text);
  lateDiscountLocked = r.json;

  // Fresh completed backup so the checklist can pass.
  dbq(`INSERT INTO backup_logs (filename, type, size, path, status, created_at)
       VALUES ('m4-backup.zip', 'full', 12345, '/tmp/m4-backup.zip', 'completed', '${TODAY} 01:00:00');`);
  // Manager PIN for unlock (fake test PIN, admin-owned).
  const bcrypt = require('bcryptjs');
  dbq(`INSERT INTO operator_pins (owner_type, owner_id, module, pin_hash)
       VALUES ('user', ${adminId}, 'period_unlock', '${bcrypt.hashSync('2468', 10)}');`);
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

test('checklist + opening balances: closing = opening, exact snapshot fields', async () => {
  let r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/checklist`);
  assert.equal(r.status, 200, r.text);
  const byKey = Object.fromEntries(r.json.items.map((i) => [i.key, i]));
  assert.equal(byKey.backup.status, 'done');
  assert.equal(byKey.backup.backup_ref, 'm4-backup.zip');
  assert.equal(byKey.stock_count.required, false);
  assert.equal(byKey.claims.open_count, 1);
  assert.equal(byKey.claims.waiting_amount, 1200); // expected 2000 - settled 800
  assert.ok(byKey.recovery.total_due > 0);
  assert.equal(r.json.can_close, true);
  assert.deepEqual(r.json.must_fix, []);

  r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/opening-balances`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.matches, true);
  for (const row of r.json.rows) {
    assert.equal(row.closing, row.opening, row.key);
    assert.equal(row.difference, 0, row.key);
  }
  openingAtClose = r.json.closing;
  assert.ok(openingAtClose.receivable > 0, JSON.stringify(openingAtClose));
  assert.ok(openingAtClose.payable > 0);
  assert.ok(openingAtClose.stock_value > 0);
  assert.equal(openingAtClose.claims_waiting, 1200);
  assert.equal(openingAtClose.cash_bank,
    Math.round((openingAtClose.cash + openingAtClose.bank) * 100) / 100);
});

test('close gates: type CLOSE, own password, mismatch blocks, then close posts nothing', async () => {
  const counts = () => ({
    invoices: dbNum('SELECT COUNT(*) FROM sale_invoices;'),
    purchases: dbNum('SELECT COUNT(*) FROM purchase_invoices;'),
    payments: dbNum('SELECT COUNT(*) FROM payments;'),
    custLedger: dbNum('SELECT COUNT(*) FROM customer_ledgers;'),
    suppLedger: dbNum('SELECT COUNT(*) FROM supplier_ledgers;'),
    expenses: dbNum('SELECT COUNT(*) FROM expenses;'),
    cash: dbNum(`SELECT current_balance FROM accounts WHERE id=${cashAccountId};`),
    stockA: dbNum(`SELECT quantity FROM products WHERE id=${productA};`),
  });
  const beforeCounts = counts();

  let r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/close`,
    { method: 'POST', body: { confirm_text: 'close', password: 'password' } });
  assert.equal(r.status, 422, r.text);
  assert.match(r.text, /Type CLOSE/);

  r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/close`,
    { method: 'POST', body: { confirm_text: 'CLOSE', password: 'wrong-password' } });
  assert.equal(r.status, 422, r.text);
  assert.match(r.text, /password is not correct/i);

  r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/close`, {
    method: 'POST',
    body: {
      confirm_text: 'CLOSE', password: 'password',
      expected_opening: { ...openingAtClose, receivable: openingAtClose.receivable + 100 },
    },
  });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'opening_balance_mismatch');
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_periods WHERE period='${PREV_PERIOD}' AND status='closed';`), 0);

  r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/close`, {
    method: 'POST',
    body: {
      confirm_text: 'CLOSE', password: 'password',
      expected_opening: openingAtClose,
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.period.status, 'closed');
  assert.equal(r.json.period.locked, true);
  assert.equal(r.json.period.backup_ref, 'm4-backup.zip');
  assert.equal(r.json.period.receivable_total, openingAtClose.receivable);
  assert.equal(r.json.period.payable_total, openingAtClose.payable);
  assert.equal(r.json.period.stock_value_total, openingAtClose.stock_value);
  assert.equal(r.json.period.cash_bank_total, openingAtClose.cash_bank);
  assert.equal(r.json.period.claims_waiting_total, 1200);
  assert.equal(r.json.period.opening_snapshot.receivable, openingAtClose.receivable);

  // Close posted NOTHING.
  assert.deepEqual(counts(), beforeCounts);

  // Double close refused.
  r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/close`,
    { method: 'POST', body: { confirm_text: 'CLOSE', password: 'password' } });
  assert.equal(r.status, 409, r.text);

  // Audit event written.
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_period_events WHERE period='${PREV_PERIOD}' AND event='close';`), 1);
});

test('enforce: every dated posting path into the locked month is blocked', async () => {
  await setPolicy('enforce');
  const saleBody = (date) => ({
    invoice_type: 'credit', sale_type: 'wholesale', wholesale_type: 'unit',
    customer_id: customerA, date, payment_method: 'cash',
    gross_amount: 80, total: 80, total_receive: 0,
    items: [{ product_id: productA, pack_size: 10, quantity: 1, price: 80, item_discount_percentage: 0, sub_total: 80 }],
  });
  const attempts = [
    ['sale create backdated', 'POST', '/api/sale-invoices', saleBody(PREV_DAY)],
    ['sale edit locked doc', 'PUT', `/api/sale-invoices/${saleLocked.id}`, saleBody(TODAY)],
    ['sale edit backdate to locked', 'PUT', `/api/sale-invoices/${saleLocked.id}`, saleBody(PREV_DAY)],
    ['sale reverse locked', 'POST', `/api/sale-invoices/${saleLocked.id}/reverse`, { reason: 'test reverse' }],
    ['sale delete locked', 'DELETE', `/api/sale-invoices/${saleLocked.id}`, null],
    ['purchase create backdated', 'POST', '/api/purchase-invoices', {
      supplier_id: supplierA, invoice_type: 'credit', payment_method: 'cash',
      posted_date: PREV_DAY, invoice_number: 'M4-PI-BLOCK', invoice_amount: 50,
      total_amount: 50, total_paid: 0,
      items: [{ product_id: productA, pack_size: 10, pack_quantity: 0.1, unit_quantity: 1, pack_purchase_price: 500, unit_purchase_price: 50, sub_total: 50, quantity: 1 }],
    }],
    ['purchase edit locked', 'PUT', `/api/purchase-invoices/${purchaseLocked.id}`, { posted_date: TODAY }],
    ['purchase reverse locked', 'POST', `/api/purchase-invoices/${purchaseLocked.id}/reverse`, { reason: 'test' }],
    ['purchase delete locked', 'DELETE', `/api/purchase-invoices/${purchaseLocked.id}`, null],
    ['sale return backdated', 'POST', '/api/sale-returns', {
      customer_id: customerA, sale_invoice_id: saleLocked.id, date: PREV_DAY,
      settlement_mode: 'credit_note',
      items: [{ product_id: productA, unit_return_quantity: 1, unit_sale_price: 80 }],
    }],
    ['sale return edit locked', 'PUT', `/api/sale-returns/${saleReturnLocked.id}`, { date: TODAY }],
    ['sale return delete locked', 'DELETE', `/api/sale-returns/${saleReturnLocked.id}`, null],
    ['purchase return backdated', 'POST', '/api/purchase-returns', {
      supplier_id: supplierA, purchase_invoice_id: purchaseLocked.id, date: PREV_DAY,
      items: [{ product_id: productA, return_unit_quantity: 1, unit_purchase_price: 50, pack_size: 10 }],
    }],
    ['purchase return edit locked', 'PUT', `/api/purchase-returns/${purchaseReturnLocked.id}`, { date: TODAY }],
    ['purchase return delete locked', 'DELETE', `/api/purchase-returns/${purchaseReturnLocked.id}`, null],
    ['payment backdated', 'POST', '/api/payments', {
      party_type: 'customer', party_id: customerA, amount: 10,
      payment_date: PREV_DAY, payment_method: 'cash',
    }],
    ['payment reverse locked', 'POST', `/api/payments/${paymentLocked.id}/reverse`, { reason: 'test' }],
    ['payment allocate locked', 'POST', `/api/payments/${paymentLocked.id}/allocate`, { allocations: [] }],
    ['apply credits consuming locked credit', 'POST', '/api/payments/apply-credits', {
      party_type: 'customer', party_id: customerA,
      allocations: [{ invoice_id: saleLocked.id, amount: 10 }],
    }],
    ['manual ledger backdated', 'POST', '/api/customer-ledger', {
      customer_id: customerA, entry_date: PREV_DAY, entry_type: 'manual',
      invoice_total: 10, total_received: 0, description: 'blocked',
    }],
    ['manual ledger bulk edit locked', 'PUT', '/api/customer-ledger/bulk',
      { rows: [{ id: manualLedgerId, entry_date: TODAY, invoice_total: 300, total_received: 0 }] }],
    ['manual ledger delete locked', 'DELETE', `/api/customer-ledger/${manualLedgerId}`, null],
    ['supplier ledger backdated', 'POST', '/api/supplier-ledger', {
      supplier_id: supplierA, entry_date: PREV_DAY, entry_type: 'manual',
      invoice_total: 10, total_paid: 0, description: 'blocked',
    }],
    ['settle invoice backdated', 'POST', '/api/customer-ledger/settle-invoice',
      { sale_invoice_id: saleLocked.id, entry_date: PREV_DAY, amount: 10 }],
    ['expense backdated', 'POST', '/api/expenses', {
      expense_category_id: expenseCategoryId, amount: 10, date: PREV_DAY,
      payment_method: 'cash', description: 'blocked',
    }],
    ['expense edit locked', 'PUT', `/api/expenses/${expenseLocked.id}`, { date: TODAY, amount: 250, expense_category_id: expenseCategoryId }],
    ['expense delete locked', 'DELETE', `/api/expenses/${expenseLocked.id}`, null],
    ['recurring generation into locked month', 'POST', '/api/expenses/process-recurring', {}],
    ['journal backdated', 'POST', '/api/accounting/journal-entries', {
      entry_date: PREV_DAY, description: 'blocked', lines: [],
    }],
    ['claim settlement backdated', 'POST', `/api/distribution/claims/${claimId}/settle`, {
      settlement_type: 'credit_note', amount: 100, settlement_date: PREV_DAY,
    }],
    ['claim settlement cancel locked', 'POST',
      `/api/distribution/claims/settlements/${settlementId}/cancel`, { reason: 'test' }],
    ['recovery collect backdated', 'POST', '/api/distribution/recovery/collect', {
      customer_id: customerA, amount: 10, collection_date: PREV_DAY, method: 'cash',
    }],
    ['gatepass create backdated', 'POST', '/api/distribution/gatepasses',
      { customer_id: customerA, supply_date: PREV_DAY, invoice_ids: [saleLocked.id] }],
    ['gatepass close locked', 'POST', `/api/distribution/gatepasses/${gatepassLocked.id}/close`,
      { collected_amount: 100 }],
    ['gatepass cancel locked', 'POST', `/api/distribution/gatepasses/${gatepassLocked.id}/cancel`,
      { reason: 'test' }],
    ['late discount backdated', 'POST', '/api/distribution/late-discounts', {
      customer_id: customerA, invoice_ids: [saleLocked.id], kind: 'percent',
      percent: 1, company_id: companyA, discount_date: PREV_DAY,
    }],
    ['late discount approve locked', 'POST',
      `/api/distribution/late-discounts/${lateDiscountLocked.id}/approve`, {}],
    ['stock adjustment backdated', 'POST', '/api/stock-adjustments',
      { posted_date: PREV_DAY, items: [] }],
    ['account transfer backdated', 'POST', '/api/accounts/transfer',
      { from_account_id: cashAccountId, to_account_id: cashAccountId, amount: 1, date: PREV_DAY }],
    ['day book close backdated', 'POST', '/api/distribution/books/close',
      { close_date: PREV_DAY, account_id: cashAccountId, counted_amount: 0 }],
  ];
  for (const [label, method, pathname, body] of attempts) {
    // eslint-disable-next-line no-await-in-loop
    const r = await api(adminToken, pathname, { method, body });
    assertLocked(r, label);
  }
});

test('enforce: viewing, printing and new-period collection/correction stay allowed', async () => {
  let r = await api(adminToken, `/api/sale-invoices/${saleLocked.id}`);
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, `/api/distribution/print/invoice/${saleLocked.id}`);
  assert.equal(r.status, 200, r.text);
  // Collect TODAY against the locked-period bill: allowed.
  r = await api(adminToken, '/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: customerA, amount: 100,
      payment_date: TODAY, payment_method: 'cash',
      allocations: [{ invoice_id: saleLocked.id, amount: 100 }],
    },
  });
  assert.equal(r.status, 201, r.text);
  // Correction as a new-period return against the locked bill: allowed.
  r = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerA, sale_invoice_id: saleLocked.id, date: TODAY,
      settlement_mode: 'credit_note',
      items: [{ product_id: productA, unit_return_quantity: 1, unit_sale_price: 80, batch_number: 'M4-BA1' }],
    },
  });
  assert.equal(r.status, 201, r.text);
});

test('locked badge fields: sale list/show + customer ledger, policy-independent', async () => {
  const label = periodLock.periodLabel(PREV_PERIOD);
  let r = await api(adminToken, `/api/sale-invoices/${saleLocked.id}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.period_locked, true, 'show badge');
  assert.equal(r.json.locked_period, PREV_PERIOD);
  assert.equal(r.json.period_label, label);
  r = await api(adminToken, '/api/sale-invoices?per_page=200');
  assert.equal(r.status, 200, r.text);
  const listed = (r.json.data || []).find((x) => Number(x.id) === Number(saleLocked.id));
  assert.ok(listed, 'locked invoice in list');
  assert.equal(listed.period_locked, true, 'list badge');
  assert.equal(listed.locked_period, PREV_PERIOD);
  assert.equal(listed.period_label, label);
  r = await api(adminToken, `/api/customer-ledger?customer_id=${customerA}&all=1`);
  assert.equal(r.status, 200, r.text);
  const rows = r.json.data || [];
  const lockedRows = rows.filter((x) => String(x.entry_date).startsWith(PREV_PERIOD));
  assert.ok(lockedRows.length >= 1, 'ledger has locked-period rows');
  for (const row of lockedRows) {
    assert.equal(row.period_locked, true, `ledger badge ${row.entry_date}`);
    assert.equal(row.locked_period, PREV_PERIOD);
    assert.equal(row.period_label, label);
  }
  const openRows = rows.filter((x) => !String(x.entry_date).startsWith(PREV_PERIOD));
  assert.ok(openRows.length >= 1, 'ledger has open-period rows (today collection)');
  for (const row of openRows) {
    assert.equal(row.period_locked, false, `open row unbadged ${row.entry_date}`);
    assert.equal(row.locked_period, null);
    assert.equal(row.period_label, null);
  }
  // Policy-independent: Off stops enforcement, not the badge.
  await setPolicy('off');
  r = await api(adminToken, `/api/sale-invoices/${saleLocked.id}`);
  assert.equal(r.json.period_locked, true, 'badge stays under Off policy');
  await setPolicy('enforce');
});

test('warn: confirm flag required, confirmed posting audited; off: allowed silently', async () => {
  await setPolicy('warn');
  const expense = (extra = {}) => api(adminToken, '/api/expenses', {
    method: 'POST',
    body: {
      expense_category_id: expenseCategoryId, amount: 60, date: PREV_DAY,
      payment_method: 'cash', description: 'M4 warn expense', ...extra,
    },
  });
  let r = await expense();
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'period_lock_warn');
  assert.equal(r.json.requires_confirm, true);
  const warnBefore = dbNum(
    `SELECT COUNT(*) FROM distribution_period_events WHERE period='${PREV_PERIOD}' AND event='warn_posting';`);
  r = await expense({ period_lock_confirm: true });
  assert.equal(r.status, 201, r.text);
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_period_events WHERE period='${PREV_PERIOD}' AND event='warn_posting';`),
  warnBefore + 1);
  const detail = dbq(
    `SELECT detail FROM distribution_period_events WHERE period='${PREV_PERIOD}' AND event='warn_posting' ORDER BY id DESC LIMIT 1;`);
  assert.match(detail, /Expense create/);

  await setPolicy('off');
  r = await expense();
  assert.equal(r.status, 201, r.text);
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_period_events WHERE period='${PREV_PERIOD}' AND event='warn_posting';`),
  warnBefore + 1, 'off policy writes no warn audit');
  await setPolicy('enforce');
});

test('unlock: manager PIN + reason required, audited before/after, re-close locks again', async () => {
  let r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/unlock`,
    { method: 'POST', body: { manager_pin: '2468' } });
  assert.equal(r.status, 422, r.text);
  assert.match(r.text, /reason/i);

  r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/unlock`,
    { method: 'POST', body: { manager_pin: '9999', reason: 'Fix a missed bill' } });
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.code, 'manager_pin_required');
  assert.equal(dbq(
    `SELECT status FROM distribution_periods WHERE period='${PREV_PERIOD}';`), 'closed');

  r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/unlock`,
    { method: 'POST', body: { manager_pin: '2468', reason: 'Fix a missed bill' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.period.status, 'open');
  assert.equal(r.json.period.unlock_count, 1);
  assert.equal(r.json.authorized_by.id, adminId);
  const events = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/events`);
  const unlock = events.json.events.find((e) => e.event === 'unlock');
  assert.ok(unlock, JSON.stringify(events.json));
  assert.equal(unlock.reason, 'Fix a missed bill');
  assert.ok(unlock.before_snapshot.balances.receivable >= 0);
  assert.ok(unlock.after_snapshot.balances.receivable >= 0);
  assert.equal(unlock.authorizer_id, adminId);

  // While unlocked (Enforce policy), a locked-month posting works.
  r = await api(adminToken, '/api/expenses', {
    method: 'POST',
    body: {
      expense_category_id: expenseCategoryId, amount: 70, date: PREV_DAY,
      payment_method: 'cash', description: 'M4 unlocked correction',
    },
  });
  assert.equal(r.status, 201, r.text);

  // Re-close runs the same gates and locks again.
  const opening = await api(adminToken,
    `/api/distribution/periods/${PREV_PERIOD}/opening-balances`);
  r = await api(adminToken, `/api/distribution/periods/${PREV_PERIOD}/close`, {
    method: 'POST',
    body: {
      confirm_text: 'CLOSE', password: 'password',
      expected_opening: opening.json.closing,
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.period.close_count, 2);
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_period_events WHERE period='${PREV_PERIOD}' AND event='reclose';`), 1);
  r = await api(adminToken, '/api/expenses', {
    method: 'POST',
    body: {
      expense_category_id: expenseCategoryId, amount: 70, date: PREV_DAY,
      payment_method: 'cash', description: 'blocked again',
    },
  });
  assertLocked(r, 'after re-close');
});

test('excel pack: preview reconciles with Module 2 group-by; recovery off default', async () => {
  const body = { company_id: companyA, from: PREV_FROM, to: PREV_TO };
  let r = await api(adminToken, '/api/distribution/excel-pack/preview',
    { method: 'POST', body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.sheets,
    ['summary', 'sales', 'stock', 'expiry', 'claims', 'scheme']);
  assert.equal(r.json.data.recovery, undefined, 'recovery off by default');
  const s = r.json.summary;
  // Sale: gross 2000, discount 200, returns 144 (2x80 less 10% item discount in period;
  // the today return is outside), net 1656, bonus 4 separate.
  assert.equal(s.gross, 2000);
  assert.equal(s.discount, 200);
  assert.equal(s.returns, 144);
  assert.equal(s.net_sale, 1656);
  assert.equal(s.bonus_units, 4);
  assert.equal(s.claims_waiting, 1200);
  assert.ok(s.stock_value > 0);
  assert.equal(r.json.data.sales.totals.net, 1656);
  assert.equal(r.json.data.claims.totals.waiting_amount, 1200);
  assert.ok(r.json.data.expiry.rows.some((x) => x.batch_number === 'M4-BA-EXP'
    && x.status === 'Expired'));
  assert.ok(r.json.data.scheme.totals.bonus_units >= 4);

  // Reconcile with Module 2 group-by (sales by company, same range).
  const group = await api(adminToken,
    `/api/distribution/reports/group?report_type=sales&group_by=company&from=${PREV_FROM}&to=${PREV_TO}&compare=none`);
  assert.equal(group.status, 200, group.text);
  const companyRow = group.json.rows.find((x) => x.group_label === 'M4 Principal Co');
  assert.ok(companyRow, JSON.stringify(group.json.rows));
  assert.equal(companyRow.gross, s.gross);
  assert.equal(companyRow.discount, s.discount);
  assert.equal(companyRow.returns, s.returns);
  assert.equal(companyRow.net_sale, s.net_sale);

  const stockGroup = await api(adminToken,
    '/api/distribution/reports/group?report_type=stock&group_by=company&compare=none');
  const stockRow = stockGroup.json.rows.find((x) => x.group_label === 'M4 Principal Co');
  assert.ok(stockRow, JSON.stringify(stockGroup.json.rows));
  assert.equal(stockRow.stock_value, s.stock_value);
  assert.equal(stockRow.claims_waiting, s.claims_waiting);

  // Recovery only when deliberately included.
  r = await api(adminToken, '/api/distribution/excel-pack/preview',
    { method: 'POST', body: { ...body, include_recovery: true } });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.sheets.includes('recovery'));
  assert.ok(r.json.data.recovery.totals.due > 0);
  assert.match(r.json.data.recovery.note, /whole shop/);
});

test('excel pack: real .xlsx download opens valid, totals cells = preview, audited', async () => {
  const body = { company_id: companyA, from: PREV_FROM, to: PREV_TO };
  const preview = await api(adminToken, '/api/distribution/excel-pack/preview',
    { method: 'POST', body });
  const r = await api(adminToken, '/api/distribution/excel-pack/download',
    { method: 'POST', body });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.match(r.headers.get('content-type'), /spreadsheetml\.sheet/);
  assert.match(r.headers.get('content-disposition'), /\.xlsx/);
  assert.equal(r.buf.subarray(0, 2).toString(), 'PK');
  const file = path.join(scratchDir, 'pack.xlsx');
  fs.writeFileSync(file, r.buf);

  // openpyxl (real Excel reader) + LibreOffice headless conversion.
  const py = `
import json, sys
from openpyxl import load_workbook
wb = load_workbook(sys.argv[1])
out = {"sheets": wb.sheetnames}
ws = wb["Sales"]
out["sales_freeze"] = ws.freeze_panes
out["sales_filter"] = ws.auto_filter.ref
rows = list(ws.iter_rows(values_only=True))
out["sales_title"] = rows[0][0]
out["sales_header"] = list(rows[3])
out["sales_totals"] = list(rows[-1])
ws = wb["Summary"]
out["summary_rows"] = [list(r) for r in ws.iter_rows(values_only=True)]
ws = wb["Claims Status"]
out["claims_totals"] = list(list(ws.iter_rows(values_only=True))[-1])
print(json.dumps(out, ensure_ascii=False, default=str))
`;
  const parsed = JSON.parse(execFileSync('python3', ['-c', py, file], { encoding: 'utf8' }));
  assert.deepEqual(parsed.sheets,
    ['Summary', 'Sales', 'Stock in Hand', 'Expiry', 'Claims Status', 'Scheme & Rest-Bonus']);
  assert.equal(parsed.sales_title, 'M4 Test Shop');
  assert.equal(parsed.sales_header[1], 'Product');
  assert.ok(parsed.sales_freeze, 'freeze panes set');
  assert.ok(parsed.sales_filter, 'auto filter set');
  // Sales totals row: TOTAL, '', '', qty, bonus, gross, discount,
  // return_qty, returns, net, tax, stock_left
  assert.equal(parsed.sales_totals[0], 'TOTAL');
  assert.equal(parsed.sales_totals[5], preview.json.summary.gross);
  assert.equal(parsed.sales_totals[6], preview.json.summary.discount);
  assert.equal(parsed.sales_totals[8], preview.json.summary.returns);
  assert.equal(parsed.sales_totals[9], preview.json.summary.net_sale);
  assert.equal(parsed.sales_totals[4], preview.json.summary.bonus_units);
  assert.equal(parsed.claims_totals[9], preview.json.summary.claims_waiting);
  const netRow = parsed.summary_rows.find((x) => String(x[0]).startsWith('Net sale'));
  assert.equal(netRow[1], preview.json.summary.net_sale);

  const loDir = path.join(scratchDir, 'lo');
  fs.mkdirSync(loDir, { recursive: true });
  execFileSync('soffice', ['--headless', '--convert-to', 'csv', '--outdir', loDir, file],
    { encoding: 'utf8', timeout: 60000 });
  const csv = fs.readFileSync(path.join(loDir, 'pack.csv'), 'utf8');
  assert.match(csv, /M4 Principal Co/);
  assert.match(csv, /1656/);

  // Generation audited.
  assert.ok(dbNum(
    "SELECT COUNT(*) FROM distribution_excel_pack_logs WHERE channel='download';") >= 1);
});

test('excel share: email needs saved address (SMTP error surfaces), whatsapp payload, reminder', async () => {
  let r = await api(adminToken, '/api/distribution/excel-pack/reminder');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.excel_reminder.enabled, true);
  assert.equal(r.json.excel_reminder.auto_send_enabled, false);

  // WhatsApp: share payload (agent document path is PDF-only).
  r = await api(adminToken, '/api/distribution/excel-pack/share/whatsapp', {
    method: 'POST', body: { company_id: companyA, from: PREV_FROM, to: PREV_TO },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.sent, false);
  assert.equal(r.json.share_payload.phone, '03001234567');
  assert.match(r.json.share_payload.wa_link, /^https:\/\/wa\.me\/03001234567/);
  assert.match(r.json.share_payload.filename, /\.xlsx$/);

  // Email with no SMTP configured: plain error, nothing silently sent.
  r = await api(adminToken, '/api/distribution/excel-pack/share/email', {
    method: 'POST', body: { company_id: companyA, from: PREV_FROM, to: PREV_TO },
  });
  assert.notEqual(r.status, 200, r.text);
  assert.match(r.text, /SMTP/);
});

test('urdu print payload: licence/NTN/town/salesman/scheme/previous/to-collect, no CNIC', async () => {
  const r = await api(adminToken, `/api/distribution/print/invoice/${saleLocked.id}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.customer.urdu_name, 'ایم فور فارمیسی');
  assert.equal(r.json.customer.display_name_urdu, 'ایم فور فارمیسی');
  assert.equal(r.json.customer.licence_no, 'LIC-M4-1');
  assert.equal(r.json.customer.ntn, 'NTN-M4-1');
  assert.equal(r.json.customer.town_name, 'M4 Town');
  assert.equal(r.json.customer.salesman_name, 'M4 Salesman');
  assert.equal(r.json.print.language, 'urdu', 'per-customer language wins');
  assert.equal(r.json.print.digits, 'english');
  assert.equal(r.json.print.product_names, 'english');
  assert.equal(r.json.items[0].product_name, 'M4 PRODUCT A');
  assert.ok(r.json.scheme_tags.length >= 1, JSON.stringify(r.json.scheme_tags));
  assert.ok(r.json.totals.previous_balance >= 0);
  assert.equal(r.json.totals.to_collect,
    Math.round((r.json.totals.previous_balance + r.json.totals.due) * 100) / 100);
  assert.ok(!r.text.includes('35202-0000000-1'), 'CNIC never prints');
  // Per-print override beats customer choice.
  const r2 = await api(adminToken,
    `/api/distribution/print/invoice/${saleLocked.id}?language=both`);
  assert.equal(r2.json.print.language, 'both');
});

test('urdu totals identical to english: payload + rendered template amounts', async () => {
  const en = await api(adminToken,
    `/api/distribution/print/invoice/${saleLocked.id}?language=english`);
  const ur = await api(adminToken,
    `/api/distribution/print/invoice/${saleLocked.id}?language=urdu`);
  assert.equal(en.status, 200, en.text);
  assert.equal(ur.status, 200, ur.text);
  assert.equal(en.json.print.language, 'english');
  assert.equal(ur.json.print.language, 'urdu');
  assert.deepEqual(ur.json.totals, en.json.totals, 'totals identical EN vs Urdu');
  assert.deepEqual(
    ur.json.items.map((i) => [i.quantity, i.bonus, i.price, i.sub_total]),
    en.json.items.map((i) => [i.quantity, i.bonus, i.price, i.sub_total]),
    'line amounts identical EN vs Urdu');
  assert.equal(ur.json.invoice.total, en.json.invoice.total);
  // Rendered template: every numeric token (English digits) in the
  // Urdu sheet equals the English sheet, in order — template-only.
  const { urduInvoiceHtml } = await import(
    '../../resources/js/utils/urduPrint.js');
  const shape = (payload, language) => ({
    language, paper: 'a4',
    shop: { name: payload.shop.name, licence_no: payload.shop.drug_licence_no, ntn: payload.shop.ntn_no },
    customer: {
      name: payload.customer.name, urdu_name: payload.customer.urdu_name,
      licence_no: payload.customer.licence_no, ntn: payload.customer.ntn,
      town: payload.customer.town_name, salesman: payload.customer.salesman_name,
    },
    invoice: {
      number: payload.invoice.posted_number, date: payload.invoice.date,
      items: payload.items.map((i) => ({
        name: i.product_name, batch: i.batch_number, qty: i.quantity,
        bonus: i.bonus, rate: i.price, discount: 0, amount: i.sub_total,
      })),
      subtotal: payload.totals.gross_amount, discount: payload.totals.discount,
      total: payload.totals.total,
      previous_balance: payload.totals.previous_balance,
      paid: payload.totals.received, to_collect: payload.totals.to_collect,
    },
  });
  const nums = (html) => (html.replace(/<style>[\s\S]*?<\/style>/g, '')
    .match(/[0-9][0-9,]*\.?[0-9]*/g) || []);
  const enNums = nums(urduInvoiceHtml(shape(en.json, 'en')));
  const urNums = nums(urduInvoiceHtml(shape(ur.json, 'ur')));
  assert.ok(enNums.length >= 10, `numeric tokens found: ${enNums.length}`);
  assert.deepEqual(urNums, enNums, 'rendered amounts identical EN vs Urdu');
  assert.ok(!/[\u06F0-\u06F9]/.test(urduInvoiceHtml(shape(ur.json, 'ur'))),
    'no Urdu numerals in Urdu sheet');
});

test('excel pack performance sanity: 2000 extra lines preview stays fast + exact', async () => {
  const before = await api(adminToken, '/api/distribution/excel-pack/preview', {
    method: 'POST', body: { company_id: companyA, from: PREV_FROM, to: PREV_TO },
  });
  // 100 invoices x 20 lines, each 1 x Rs 80, dated in range (direct
  // DB seed for volume; totals must move by exactly 160,000 gross).
  dbq(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<100)
       INSERT INTO sale_invoices (posted_number, customer_id, date, invoice_type, sale_type, gross_amount, total, total_receive, status)
       SELECT 'M4-PERF-' || x, ${customerA}, '${PREV_DAY}', 'credit', 'wholesale', 1600, 1600, 0, 'posted' FROM c;`);
  dbq(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<20)
       INSERT INTO sale_invoice_items (sale_invoice_id, product_id, pack_size, quantity, price, item_discount_percentage, sub_total)
       SELECT si.id, ${productA}, 10, 1, 80, 0, 80
         FROM sale_invoices si CROSS JOIN c
        WHERE si.posted_number LIKE 'M4-PERF-%';`);
  const started = Date.now();
  const r = await api(adminToken, '/api/distribution/excel-pack/preview', {
    method: 'POST', body: { company_id: companyA, from: PREV_FROM, to: PREV_TO },
  });
  const elapsed = Date.now() - started;
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.summary.gross, before.json.summary.gross + 160000);
  assert.equal(r.json.summary.net_sale, before.json.summary.net_sale + 160000);
  assert.ok(elapsed < 5000, `preview took ${elapsed}ms`);
});

test('year close: requires all 12 months, then archives as view only', async () => {
  const year = Number(PREV_PERIOD.slice(0, 4));
  let r = await api(adminToken, `/api/distribution/years/${year}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.months.length, 12);
  assert.ok(r.json.closed_count >= 1);
  if (r.json.closed_count < 12) {
    r = await api(adminToken, `/api/distribution/years/${year}/close`, {
      method: 'POST', body: { confirm_text: 'CLOSE', password: 'password' },
    });
    assert.equal(r.status, 422, r.text);
    assert.equal(r.json.code, 'year_months_open');
    // Close the remaining months of that year.
    for (let m = 1; m <= 12; m++) {
      const period = `${year}-${pad(m)}`;
      if (period === PREV_PERIOD) continue;
      // eslint-disable-next-line no-await-in-loop
      const c = await api(adminToken, `/api/distribution/periods/${period}/close`, {
        method: 'POST', body: { confirm_text: 'CLOSE', password: 'password' },
      });
      assert.equal(c.status, 200, `${period}: ${c.text}`);
    }
  }
  r = await api(adminToken, `/api/distribution/years/${year}`);
  assert.equal(r.json.closed_count, 12);
  assert.equal(r.json.can_close_year, true);
  r = await api(adminToken, `/api/distribution/years/${year}/close`, {
    method: 'POST', body: { confirm_text: 'CLOSE', password: 'password' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.year_closed, true);
  assert.match(r.json.archive_note, /deletes and moves nothing/);
  // Data still there + reportable.
  assert.ok(dbNum('SELECT COUNT(*) FROM sale_invoices;') > 100);
  const inv = await api(adminToken, `/api/sale-invoices/${saleLocked.id}`);
  assert.equal(inv.status, 200);
});

test('modes + auth: excel pack distribution-only, period close both modes, 401 unauthenticated', async () => {
  let r = await api(null, '/api/distribution/periods');
  assert.equal(r.status, 401);
  await api(adminToken, '/api/settings',
    { method: 'POST', body: { business_mode: 'retail' } });
  r = await api(adminToken, '/api/distribution/excel-pack/preview', {
    method: 'POST', body: { company_id: companyA, from: PREV_FROM, to: PREV_TO },
  });
  assert.equal(r.status, 403, r.text);
  r = await api(adminToken, '/api/distribution/periods');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.policy, 'enforce');
  await api(adminToken, '/api/settings',
    { method: 'POST', body: { business_mode: 'both' } });
});

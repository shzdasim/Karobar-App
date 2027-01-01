// Distribution Module 2 (2026-12-27): Company Claims lifecycle +
// settlement money, Recovery = Aging, group-by reconciliation,
// Day/Cash Book, Dead Stock, mode/permission matrix, settings.
// Seeded exact-money scenario on scratch SQLite; no real data.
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
const SERVER_PORT = 3479;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `dist2-${process.pid}-`));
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
const m2 = require('../src/services/distributionModule2.js');

const day = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toISOString().slice(0, 10);
};
const TODAY = day(0);

// ---------- pure helpers ----------
test('pure: claim types, settings defaults, compare math, FIFO plan', () => {
  assert.deepEqual(m2.parseClaimTypes(null), m2.DEFAULT_CLAIM_TYPES);
  assert.deepEqual(m2.parseClaimTypes('["Expiry","Expiry"," Custom "]'), ['Expiry', 'Custom']);
  const s = m2.module2Settings({});
  assert.equal(s.claim_approval_required, false);
  assert.equal(s.claim_settlement_default, 'credit_note');
  assert.equal(s.recovery_print_default, 'a4');
  assert.equal(s.collection_allocation_default, 'oldest_first');
  assert.equal(s.dead_stock_days, 90);
  assert.equal(s.report_compare_default, 'previous_month');
  assert.deepEqual(m2.compareRange('2026-12-10', '2026-12-19', 'previous_period'),
    { from: '2026-11-30', to: '2026-12-09' });
  assert.deepEqual(m2.compareRange('2026-03-01', '2026-03-31', 'previous_month'),
    { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(m2.compareRange('2026-12-01', '2026-12-27', 'same_month_last_year'),
    { from: '2025-12-01', to: '2025-12-27' });
  assert.equal(m2.comparePercent(150, 100), 50);
  assert.equal(m2.comparePercent(150, 0), null);
  const plan = m2.fifoAllocationPlan(
    [{ invoice_id: 1, allocatable_due: 300 }, { invoice_id: 2, allocatable_due: 500 }], 1000);
  assert.deepEqual(plan.allocations, [
    { invoice_id: 1, amount: 300 }, { invoice_id: 2, amount: 500 }]);
  assert.equal(plan.advance, 200);
});

// ---------- integration ----------
let server; let agent; let adminToken;
let townA; let townB; let salesmanA; let salesmanB;
let companyA; let companyB; let supplierA; let supplierB;
let productA; let productB; let productC;
let customerA; let customerB; let customerC;
let cashAccountId; let bankAccountId;
let purchaseA1; let purchaseA2;
let saleA1; let saleA2; let saleB1;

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
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');

function supplierPayable(supplierId) {
  return dbNum(`SELECT COALESCE(SUM(total_amount - total_paid),0) FROM purchase_invoices
                 WHERE supplier_id=${supplierId} AND reversed_at IS NULL;`)
    - dbNum(`SELECT COALESCE(SUM(unapplied_amount),0) FROM payments
              WHERE party_type='supplier' AND party_id=${supplierId}
                AND status='posted' AND reversed_at IS NULL;`);
}
function accountBalance(accountId) {
  return dbNum(`SELECT current_balance FROM accounts WHERE id=${accountId};`);
}
function drawerExpected() {
  return dbNum(`SELECT COALESCE(closing_balance_expected,0) FROM cash_drawer_sessions
                 WHERE status='open' ORDER BY id DESC LIMIT 1;`);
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

  // Both mode, grandfathered entitlement (Module 1 pattern).
  dbq(`UPDATE settings SET business_mode='both', sale_system='retail_wholesale',
       distribution_grandfathered=1 WHERE id=1;`);

  dbq(`INSERT INTO categories (name) VALUES ('M2 CAT');
       INSERT INTO brands (name) VALUES ('M2 BRAND A'), ('M2 BRAND B'), ('M2 BRAND UNLINKED');
       INSERT INTO suppliers (name) VALUES ('M2 SUPPLIER A'), ('M2 SUPPLIER B');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='M2 CAT';"));
  const brandA = Number(dbq("SELECT id FROM brands WHERE name='M2 BRAND A';"));
  const brandB = Number(dbq("SELECT id FROM brands WHERE name='M2 BRAND B';"));
  const brandC = Number(dbq("SELECT id FROM brands WHERE name='M2 BRAND UNLINKED';"));
  supplierA = Number(dbq("SELECT id FROM suppliers WHERE name='M2 SUPPLIER A';"));
  supplierB = Number(dbq("SELECT id FROM suppliers WHERE name='M2 SUPPLIER B';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('M2-A','M2 PRODUCT A',10,100000,500,1000,50,100,800,80,${catId},${brandA},'M2-A-BC'),
              ('M2-B','M2 PRODUCT B',10,100000,200,400,20,40,320,32,${catId},${brandB},'M2-B-BC'),
              ('M2-C','M2 PRODUCT C',10,100000,100,200,10,20,160,16,${catId},${brandC},'M2-C-BC');`);
  productA = Number(dbq("SELECT id FROM products WHERE product_code='M2-A';"));
  productB = Number(dbq("SELECT id FROM products WHERE product_code='M2-B';"));
  productC = Number(dbq("SELECT id FROM products WHERE product_code='M2-C';"));

  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  cashAccountId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  dbq(`INSERT INTO accounts (name, type, opening_balance, current_balance, is_active, is_default)
       VALUES ('M2 BANK','bank',50000,50000,1,0);`);
  bankAccountId = Number(dbq("SELECT id FROM accounts WHERE name='M2 BANK';"));
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));

  // Masters via API.
  let r = await api(adminToken, '/api/distribution/salesmen', {
    method: 'POST', body: { name: 'M2 Salesman Ali', mobile: '03001110001', role: 'both' },
  });
  assert.equal(r.status, 201, r.text); salesmanA = r.json.id;
  r = await api(adminToken, '/api/distribution/salesmen', {
    method: 'POST', body: { name: 'M2 Salesman Bilal', mobile: '03001110002', role: 'salesman' },
  });
  assert.equal(r.status, 201, r.text); salesmanB = r.json.id;
  r = await api(adminToken, '/api/distribution/towns', {
    method: 'POST', body: { name: 'M2 Town Alpha', default_salesman_id: salesmanA, areas: ['Main Bazaar'] },
  });
  assert.equal(r.status, 201, r.text); townA = r.json.id;
  r = await api(adminToken, '/api/distribution/towns', {
    method: 'POST', body: { name: 'M2 Town Beta', default_salesman_id: salesmanB, areas: [] },
  });
  assert.equal(r.status, 201, r.text); townB = r.json.id;
  r = await api(adminToken, '/api/distribution/companies', {
    method: 'POST', body: { name: 'M2 Company A', default_supplier_id: supplierA, brand_ids: [brandA] },
  });
  assert.equal(r.status, 201, r.text); companyA = r.json.id;
  r = await api(adminToken, '/api/distribution/companies', {
    method: 'POST', body: { name: 'M2 Company B', default_supplier_id: supplierB, brand_ids: [brandB] },
  });
  assert.equal(r.status, 201, r.text); companyB = r.json.id;

  // Customers: A in Town Alpha (Ali), B in Town Beta (Bilal), C untagged.
  const mkCustomer = async (body) => {
    const res = await api(adminToken, '/api/customers', { method: 'POST', body });
    assert.equal(res.status, 201, res.text);
    return res.json.id;
  };
  customerA = await mkCustomer({
    name: 'M2 Pharmacy Alpha', phone: '03002220001',
    distribution_customer_type: 'Retail Pharmacy',
    town_id: townA, distribution_salesman_id: salesmanA,
    credit_limit: 50000, credit_days: 15,
  });
  customerB = await mkCustomer({
    name: 'M2 Pharmacy Beta', phone: '03002220002',
    distribution_customer_type: 'Wholesale',
    town_id: townB, distribution_salesman_id: salesmanB,
    credit_limit: 50000, credit_days: 30,
  });
  customerC = await mkCustomer({ name: 'M2 Walk Pharmacy', phone: '03002220003' });

  // Purchases: supplier A owes 10,000 + 4,000 unpaid; supplier B 2,000.
  const purchase = async (supplierId, productId, qty, unit, date, paid) => {
    const total = qty * unit;
    const res = await api(adminToken, '/api/purchase-invoices', {
      method: 'POST',
      body: {
        supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
        posted_date: date, invoice_number: `M2-PI-${supplierId}-${qty}-${date}`,
        invoice_amount: total, total_amount: total, total_paid: paid,
        items: [{
          product_id: productId, pack_size: 10, pack_quantity: qty / 10, unit_quantity: qty,
          pack_purchase_price: unit * 10, unit_purchase_price: unit, sub_total: total,
          pack_sale_price: unit * 20, unit_sale_price: unit * 2, margin: 50,
          avg_price: unit, quantity: qty,
        }],
      },
    });
    assert.equal(res.status, 201, res.text);
    return res.json;
  };
  purchaseA1 = await purchase(supplierA, productA, 200, 50, day(-40), 0); // 10,000
  purchaseA2 = await purchase(supplierA, productA, 80, 50, day(-10), 0); // 4,000
  await purchase(supplierB, productB, 100, 20, day(-20), 0); // 2,000

  // Wholesale credit sales (udhar): A owes 3,200 (old) + 1,600; B owes 960.
  const sale = async (customerId, productId, qty, price, date) => {
    const total = qty * price;
    const res = await api(adminToken, '/api/sale-invoices', {
      method: 'POST',
      body: {
        invoice_type: 'credit', sale_type: 'wholesale', wholesale_type: 'unit',
        customer_id: customerId, date, payment_method: 'cash',
        gross_amount: total, total, total_receive: 0,
        items: [{ product_id: productId, pack_size: 10, quantity: qty, price,
          item_discount_percentage: 0, sub_total: total }],
      },
    });
    assert.equal(res.status, 201, res.text);
    return res.json;
  };
  saleA1 = await sale(customerA, productA, 40, 80, day(-35)); // 3,200 overdue (15d credit)
  saleA2 = await sale(customerA, productA, 20, 80, day(-5)); // 1,600
  saleB1 = await sale(customerB, productB, 30, 32, day(-3)); // 960
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function makeClaim(body) {
  const r = await api(adminToken, '/api/distribution/claims', { method: 'POST', body });
  assert.equal(r.status, 201, r.text);
  return r.json;
}
async function claimAction(id, action, body = {}) {
  return api(adminToken, `/api/distribution/claims/${id}/${action}`, { method: 'POST', body });
}

test('settings: Module 2 defaults + validation + save round-trip', async () => {
  let r = await api(adminToken, '/api/settings');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.distribution_claims_enabled, 1);
  assert.equal(r.json.distribution_claim_approval_required, 0);
  assert.deepEqual(r.json.distribution_claim_types,
    ['Expiry', 'Damage', 'Rate Difference', 'Scheme', 'Shortage']);
  assert.equal(r.json.distribution_claim_expiry_window_days, 90);
  assert.equal(r.json.distribution_claim_settlement_default, 'credit_note');
  assert.equal(r.json.distribution_recovery_print_default, 'a4');
  assert.equal(r.json.distribution_recovery_urdu_headings, 0);
  assert.equal(r.json.distribution_collection_allocation_default, 'oldest_first');
  assert.equal(r.json.distribution_dead_stock_days, 90);
  assert.equal(r.json.distribution_report_compare_default, 'previous_month');
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_claim_settlement_default: 'nonsense' },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_dead_stock_days: -5 },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/settings', {
    method: 'POST',
    body: { distribution_claim_types: ['Expiry', 'Damage', 'Rate Difference', 'Scheme', 'Shortage', 'Transit Loss'] },
  });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.distribution_claim_types.includes('Transit Loss'));
  // Restore defaults for later tests.
  await api(adminToken, '/api/settings', {
    method: 'POST',
    body: { distribution_claim_types: ['Expiry', 'Damage', 'Rate Difference', 'Scheme', 'Shortage'] },
  });
});

test('claims: lifecycle posts no money/stock until settlement; credit note exact', async () => {
  const stockBefore = dbNum(`SELECT quantity FROM products WHERE id=${productA};`);
  const payableBefore = supplierPayable(supplierA);
  const cashBefore = accountBalance(cashAccountId);
  assert.equal(payableBefore, 14000);

  const claim = await makeClaim({
    company_id: companyA, claim_type: 'Expiry', claim_date: TODAY,
    reference_no: 'M2-REF-1',
    items: [{ product_id: productA, product_name: 'M2 PRODUCT A', batch_no: 'B-EXP-1',
      expiry_date: day(-2), quantity: 40, rate: 50, claim_percent: 100 }],
  });
  assert.match(claim.claim_number, /^CLM-\d{4}-\d{5}$/);
  assert.equal(claim.status, 'draft');
  assert.equal(claim.claim_amount, 2000);
  assert.equal(claim.expected_amount, 2000);

  let r = await claimAction(claim.id, 'send');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'sent');
  // Part-approve: company gives 1,500 of 2,000.
  r = await claimAction(claim.id, 'approve', { approved_amount: 1500 });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'approved');
  assert.equal(r.json.remaining_amount, 1500);

  // Nothing posted yet.
  assert.equal(supplierPayable(supplierA), payableBefore);
  assert.equal(accountBalance(cashAccountId), cashBefore);
  assert.equal(dbNum(`SELECT quantity FROM products WHERE id=${productA};`), stockBefore);
  assert.equal(dbNum(`SELECT COUNT(*) FROM payments WHERE party_type='supplier' AND party_id=${supplierA};`), 0);

  // Part-settle 1,000 by credit note: FIFO to oldest purchase (10,000).
  r = await claimAction(claim.id, 'settle', {
    settlement_type: 'credit_note', amount: 1000, reference: 'CN-001',
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.claim.status, 'approved');
  assert.equal(r.json.claim.settled_amount, 1000);
  assert.equal(r.json.claim.remaining_amount, 500);
  assert.equal(supplierPayable(supplierA), 13000);
  assert.equal(accountBalance(cashAccountId), cashBefore, 'credit note moves no cash');
  assert.equal(dbNum(`SELECT total_paid FROM purchase_invoices WHERE id=${purchaseA1.id};`), 1000);
  assert.equal(dbNum(`SELECT total_paid FROM purchase_invoices WHERE id=${purchaseA2.id};`), 0);
  // Supplier ledger debit posted.
  assert.ok(dbNum(`SELECT COALESCE(SUM(debited_amount),0) FROM supplier_ledgers WHERE supplier_id=${supplierA};`) >= 1000);

  // Over-settle blocked (double-settlement cap).
  r = await claimAction(claim.id, 'settle', { settlement_type: 'credit_note', amount: 501 });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /more than/);
  assert.equal(supplierPayable(supplierA), 13000);

  // Settle remainder -> Settled; further settle blocked.
  r = await claimAction(claim.id, 'settle', { settlement_type: 'credit_note' });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.claim.status, 'settled');
  assert.equal(r.json.claim.settled_amount, 1500);
  assert.equal(supplierPayable(supplierA), 12500);
  r = await claimAction(claim.id, 'settle', { settlement_type: 'cash_received', amount: 1 });
  assert.equal(r.status, 422, r.text);

  // Traceable links: settlement -> payment -> claim.
  const detail = await api(adminToken, `/api/distribution/claims/${claim.id}`);
  assert.equal(detail.json.settlements.length, 2);
  assert.ok(detail.json.settlements.every((s) => s.payment_id && s.supplier_id === supplierA));
  assert.ok(detail.json.events.some((e) => e.event === 'settled'));
  assert.equal(dbNum(`SELECT quantity FROM products WHERE id=${productA};`), stockBefore,
    'claim never removes stock');
});

test('claims: cash + bank settlement exact; supplier payable untouched; cancel reverses', async () => {
  const cashBefore = accountBalance(cashAccountId);
  const bankBefore = accountBalance(bankAccountId);
  const drawerBefore = drawerExpected();
  const payableBefore = supplierPayable(supplierB);
  assert.equal(payableBefore, 2000);

  const claim = await makeClaim({
    company_id: companyB, claim_type: 'Damage', claim_date: TODAY,
    items: [{ product_id: productB, product_name: 'M2 PRODUCT B', quantity: 50, rate: 20, claim_percent: 100 }],
  }); // 1,000
  await claimAction(claim.id, 'send');
  await claimAction(claim.id, 'approve', { approved_amount: 1000 });

  let r = await claimAction(claim.id, 'settle', {
    settlement_type: 'cash_received', amount: 400, reference: 'CASH-SLIP-1',
  });
  assert.equal(r.status, 201, r.text);
  const cashSettlementId = r.json.settlement.id;
  assert.equal(accountBalance(cashAccountId), cashBefore + 400);
  assert.equal(drawerExpected(), drawerBefore + 400, 'drawer mirrors cash settlement');
  assert.equal(supplierPayable(supplierB), payableBefore, 'cash settlement leaves payable alone');
  assert.ok(r.json.settlement.account_transaction_id);

  r = await claimAction(claim.id, 'settle', {
    settlement_type: 'bank_received', amount: 600, account_id: bankAccountId, reference: 'IBFT-9',
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.claim.status, 'settled');
  assert.equal(accountBalance(bankAccountId), bankBefore + 600);
  assert.equal(accountBalance(cashAccountId), cashBefore + 400);
  assert.equal(supplierPayable(supplierB), payableBefore);

  // Bank settlement into cash account is refused (fresh claim).
  const claim2 = await makeClaim({
    company_id: companyB, claim_type: 'Shortage', claim_date: TODAY,
    items: [{ product_id: productB, product_name: 'M2 PRODUCT B', quantity: 5, rate: 20 }],
  });
  await claimAction(claim2.id, 'send');
  await claimAction(claim2.id, 'approve', {});
  r = await claimAction(claim2.id, 'settle', {
    settlement_type: 'bank_received', amount: 100, account_id: cashAccountId,
  });
  assert.equal(r.status, 422, r.text);

  // Cancel cash settlement: money reverses, claim back to approved.
  r = await api(adminToken, `/api/distribution/claims/settlements/${cashSettlementId}/cancel`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.claim.status, 'approved');
  assert.equal(r.json.claim.settled_amount, 600);
  assert.equal(accountBalance(cashAccountId), cashBefore);
  assert.equal(drawerExpected(), drawerBefore);
  // Re-settle the 400 by credit note to close it.
  r = await claimAction(claim.id, 'settle', { settlement_type: 'credit_note', amount: 400 });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.claim.status, 'settled');
  assert.equal(supplierPayable(supplierB), payableBefore - 400);
});

test('claims: adjust in next purchase held -> applied exact', async () => {
  const payableBefore = supplierPayable(supplierA); // 12,500
  const claim = await makeClaim({
    company_id: companyA, claim_type: 'Rate Difference', claim_date: TODAY,
    items: [{ product_id: productA, product_name: 'M2 PRODUCT A', quantity: 100, rate: 50, claim_percent: 10 }],
  }); // claim 5,000 expected 500
  assert.equal(claim.claim_amount, 5000);
  assert.equal(claim.expected_amount, 500);
  await claimAction(claim.id, 'send');
  await claimAction(claim.id, 'approve', { approved_amount: 500 });
  let r = await claimAction(claim.id, 'settle', { settlement_type: 'adjust_next_purchase' });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.settlement.status, 'held');
  assert.equal(r.json.claim.status, 'settled', 'held counts as settled for the claim');
  assert.equal(supplierPayable(supplierA), payableBefore, 'held posts nothing');
  const heldId = r.json.settlement.id;

  // Apply to purchaseA2 (4,000 due): payable falls exactly 500.
  r = await api(adminToken, `/api/distribution/claims/settlements/${heldId}/apply`, {
    method: 'POST', body: { purchase_invoice_id: purchaseA2.id },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.settlement.status, 'applied');
  assert.equal(r.json.settlement.purchase_invoice_id, purchaseA2.id);
  assert.ok(r.json.settlement.payment_id);
  assert.equal(supplierPayable(supplierA), payableBefore - 500);
  assert.equal(dbNum(`SELECT total_paid FROM purchase_invoices WHERE id=${purchaseA2.id};`), 500);
  // Double-apply blocked.
  r = await api(adminToken, `/api/distribution/claims/settlements/${heldId}/apply`, {
    method: 'POST', body: { purchase_invoice_id: purchaseA2.id },
  });
  assert.equal(r.status, 422, r.text);
});

test('claims: rejected -> edit -> resend same number; approval-before-send gate', async () => {
  const claim = await makeClaim({
    company_id: companyA, claim_type: 'Scheme', claim_date: TODAY,
    items: [{ product_id: productA, product_name: 'M2 PRODUCT A', quantity: 10, rate: 50 }],
  });
  await claimAction(claim.id, 'send');
  let r = await claimAction(claim.id, 'reject', { reason: 'Scheme paper missing' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'rejected');
  // Edit while rejected, then resend: same number, revision 2.
  r = await api(adminToken, `/api/distribution/claims/${claim.id}`, {
    method: 'PUT',
    body: {
      company_id: companyA, claim_type: 'Scheme', claim_date: TODAY,
      notes: 'Scheme paper attached now',
      items: [{ product_id: productA, product_name: 'M2 PRODUCT A', quantity: 12, rate: 50 }],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.claim_amount, 600);
  r = await claimAction(claim.id, 'send');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.claim_number, claim.claim_number);
  assert.equal(r.json.revision, 2);
  assert.equal(r.json.status, 'sent');
  const detail = await api(adminToken, `/api/distribution/claims/${claim.id}`);
  assert.ok(detail.json.events.some((e) => e.event === 'resent'));
  assert.ok(detail.json.events.some((e) => e.event === 'rejected'));
  // Sent claim cannot be edited.
  r = await api(adminToken, `/api/distribution/claims/${claim.id}`, {
    method: 'PUT',
    body: { company_id: companyA, claim_type: 'Scheme', claim_date: TODAY,
      items: [{ product_name: 'X', quantity: 1, rate: 1 }] },
  });
  assert.equal(r.status, 422, r.text);

  // Approval-before-send ON: creator without claims.approve cannot send.
  await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_claim_approval_required: 1 },
  });
  const gated = await makeClaim({
    company_id: companyA, claim_type: 'Damage', claim_date: TODAY,
    items: [{ product_id: productA, product_name: 'M2 PRODUCT A', quantity: 2, rate: 50 }],
  });
  // Admin has claims.approve, so admin can send; internal-approve path also works.
  r = await claimAction(gated.id, 'internal-approve');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.internally_approved, true);
  r = await claimAction(gated.id, 'send');
  assert.equal(r.status, 200, r.text);
  await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_claim_approval_required: 0 },
  });
});

test('claims: expiry generation grouped by company, stock unchanged, Not Set refused', async () => {
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_purchase_price)
       VALUES (${productA}, 'M2-EXP-OLD', '${day(-5)}', 10, 50),
              (${productA}, 'M2-EXP-SOON', '${day(30)}', 20, 50),
              (${productA}, 'M2-EXP-FAR', '${day(400)}', 99, 50),
              (${productB}, 'M2-EXP-B', '${day(10)}', 5, 20),
              (${productC}, 'M2-EXP-C', '${day(10)}', 7, 10);`);
  const stockA = dbNum(`SELECT quantity FROM products WHERE id=${productA};`);
  let r = await api(adminToken, '/api/distribution/claims/expiry-candidates?window_days=90');
  assert.equal(r.status, 200, r.text);
  const groupA = r.json.groups.find((g) => g.company_id === companyA);
  assert.ok(groupA, JSON.stringify(r.json.groups.map((g) => g.company_name)));
  assert.equal(groupA.lines.length, 2, 'expired + near only, far batch excluded');
  assert.equal(groupA.total_amount, 10 * 50 + 20 * 50);
  const notSet = r.json.groups.find((g) => !g.company_id);
  assert.ok(notSet && notSet.lines.some((b) => b.product_id === productC));

  const batchIds = groupA.lines.map((b) => b.batch_id);
  r = await api(adminToken, '/api/distribution/claims/expiry-generate', {
    method: 'POST', body: { batch_ids: batchIds, claim_percent: 100, window_days: 90 },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.claims.length, 1);
  assert.equal(r.json.claims[0].status, 'draft');
  assert.equal(r.json.claims[0].claim_amount, 1500);
  assert.equal(dbNum(`SELECT quantity FROM products WHERE id=${productA};`), stockA);
  assert.equal(dbNum(`SELECT quantity FROM batches WHERE batch_number='M2-EXP-OLD';`), 10,
    'batch stock untouched by claim');

  // Not Set company batch cannot generate.
  const cBatch = notSet.lines[0].batch_id;
  r = await api(adminToken, '/api/distribution/claims/expiry-generate', {
    method: 'POST', body: { batch_ids: [cBatch], claim_percent: 100 },
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /company/i);
});

test('claims: documents direct upload + phone inbox link + summary', async () => {
  const claim = await makeClaim({
    company_id: companyA, claim_type: 'Expiry', claim_date: TODAY,
    items: [{ product_id: productA, product_name: 'M2 PRODUCT A', quantity: 1, rate: 50 }],
  });
  const form = new FormData();
  form.append('file', new Blob([PNG_1PX], { type: 'image/png' }), 'claim-form.png');
  let r = await api(adminToken, `/api/distribution/claims/${claim.id}/documents`, { method: 'POST', form });
  assert.equal(r.status, 201, r.text);
  const docId = r.json.id;
  r = await api(adminToken, `/api/distribution/claims/${claim.id}/documents/${docId}/download`);
  assert.equal(r.status, 200);
  // Bad file type refused.
  const bad = new FormData();
  bad.append('file', new Blob([Buffer.from('MZ exe')], { type: 'application/octet-stream' }), 'evil.exe');
  r = await api(adminToken, `/api/distribution/claims/${claim.id}/documents`, { method: 'POST', form: bad });
  assert.equal(r.status, 422, r.text);

  // Phone Upload other-document in inbox -> link to claim.
  const storedRel = 'phone-upload/m2-claim-doc.png';
  fs.mkdirSync(path.join(STORAGE_DIR, 'phone-upload'), { recursive: true });
  fs.writeFileSync(path.join(STORAGE_DIR, storedRel), PNG_1PX);
  dbq(`INSERT INTO phone_upload_inbox (client_upload_id, section, status, target_label, file_count)
       VALUES ('m2-claim-doc-1', 'other_document', 'approved', 'Company letter', 1);`);
  const inboxId = Number(dbq("SELECT id FROM phone_upload_inbox WHERE client_upload_id='m2-claim-doc-1';"));
  dbq(`INSERT INTO phone_upload_files (inbox_id, page_no, original_name, stored_path, mime_type, size_bytes)
       VALUES (${inboxId}, 1, 'company-letter.png', '${storedRel}', 'image/png', ${PNG_1PX.length});`);
  r = await api(adminToken, '/api/distribution/claims-documents/inbox');
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.some((row) => row.id === inboxId));
  r = await api(adminToken, `/api/distribution/claims/${claim.id}/documents`, {
    method: 'POST', body: { phone_upload_inbox_id: inboxId },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.source, 'phone_upload');
  const linkedId = r.json.id;
  r = await api(adminToken, `/api/distribution/claims/${claim.id}/documents`, {
    method: 'POST', body: { phone_upload_inbox_id: inboxId },
  });
  assert.equal(r.status, 422, 'duplicate link blocked');
  r = await api(adminToken, `/api/distribution/claims/${claim.id}/documents/${linkedId}/download`);
  assert.equal(r.status, 200);
  // Deleting claim document keeps phone archive file.
  r = await api(adminToken, `/api/distribution/claims/${claim.id}/documents/${linkedId}`, { method: 'DELETE' });
  assert.equal(r.status, 200, r.text);
  assert.ok(fs.existsSync(path.join(STORAGE_DIR, storedRel)));

  r = await api(adminToken, '/api/distribution/claims/summary');
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.companies.some((c) => c.company_id === companyA));
  assert.ok(r.json.totals.draft_count >= 1);
  // Company claim_balance reflects sent/approved waiting.
  const companies = await api(adminToken, '/api/distribution/companies');
  const compA = companies.json.find((c) => c.id === companyA);
  assert.ok(compA.claim_balance > 0, `claim_balance ${compA.claim_balance}`);
});

test('recovery: town totals = Aging exactly; FIFO, manual override, advance, cheque', async () => {
  let r = await api(adminToken, '/api/distribution/recovery');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.totals.total_due, 4800 + 960);
  assert.equal(r.json.totals.total_due, r.json.totals.aging_total_due);
  const townAlpha = r.json.towns.find((t) => t.town_id === townA);
  assert.equal(townAlpha.total_due, 4800);
  assert.ok(townAlpha.total_overdue >= 3200, `overdue ${townAlpha.total_overdue}`);
  const custA = townAlpha.customers.find((c) => c.customer_id === customerA);
  assert.equal(custA.salesman_name, 'M2 Salesman Ali');
  assert.equal(custA.customer_type, 'Retail Pharmacy');

  // Cross-check against existing Aging endpoint.
  const aging = await api(adminToken, '/api/reports/outstanding-aging?per_page=1000');
  assert.equal(aging.status, 200, aging.text);
  const agingTotal = aging.json.summary.customers.total_due
    ?? aging.json.summary.customers.total
    ?? aging.json.customers.data.reduce((s, c) => s + Number(c.total_due || 0), 0);
  assert.equal(Number(agingTotal), r.json.totals.total_due);

  // Print totals match screen (A4 + thermal + Urdu headings).
  for (const format of ['a4', 'thermal']) {
    const print = await api(adminToken, `/api/distribution/recovery/print?format=${format}&urdu=1`);
    assert.equal(print.status, 200);
    assert.match(print.text, /5,760/);
    assert.match(print.text, /ریکوری|Recovery/);
  }

  // FIFO collect 3,500 cash from A: clears 3,200 old bill + 300 of next.
  const cashBefore = accountBalance(cashAccountId);
  r = await api(adminToken, '/api/distribution/recovery/collect', {
    method: 'POST',
    body: { customer_id: customerA, amount: 3500, date: TODAY, method: 'cash',
      salesman_id: salesmanA, allocation_mode: 'oldest_first' },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.advance, 0);
  assert.deepEqual(r.json.allocations.map((a) => [a.invoice_id, a.amount]),
    [[saleA1.id, 3200], [saleA2.id, 300]]);
  assert.equal(accountBalance(cashAccountId), cashBefore + 3500);
  assert.equal(dbNum(`SELECT total_receive FROM sale_invoices WHERE id=${saleA1.id};`), 3200);
  assert.equal(dbNum(`SELECT total_receive FROM sale_invoices WHERE id=${saleA2.id};`), 300);

  // Manual override: pay B's bill partially 460 by cheque (pending).
  r = await api(adminToken, '/api/distribution/recovery/collect', {
    method: 'POST',
    body: { customer_id: customerB, amount: 460, date: TODAY, method: 'cheque',
      salesman_id: salesmanB, cheque_no: 'CHQ-77', bank_name: 'M2 Bank', cheque_date: TODAY, allocation_mode: 'manual',
      allocations: [{ sale_invoice_id: saleB1.id, amount: 460 }] },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.payment.cheque_status, 'pending');
  assert.equal(accountBalance(cashAccountId), cashBefore + 3500, 'uncleared cheque moves no cash');

  // Over-collection: A owes 1,300 now; collect 2,000 -> 700 advance.
  r = await api(adminToken, '/api/distribution/recovery/collect', {
    method: 'POST',
    body: { customer_id: customerA, amount: 2000, date: TODAY, method: 'cash',
      salesman_id: salesmanA, allocation_mode: 'oldest_first' },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.advance, 700);
  r = await api(adminToken, `/api/distribution/recovery/customer/${customerA}/bills`);
  assert.equal(r.json.unapplied_credit, 700);
  assert.equal(r.json.bills.length, 0);

  // Recovery now: only B 500 left; still equals Aging.
  r = await api(adminToken, '/api/distribution/recovery');
  assert.equal(r.json.totals.total_due, 500);
  assert.equal(r.json.totals.total_due, r.json.totals.aging_total_due);
  assert.equal(r.json.totals.collected_today, 3500 + 460 + 2000);

  // Day-wise: cash 5,500, cheque 460 waiting, by salesman.
  r = await api(adminToken, `/api/distribution/recovery/daywise?from=${TODAY}&to=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.totals.cash, 5500);
  assert.equal(r.json.totals.cheque, 460);
  assert.equal(r.json.totals.cheques_waiting_count, 1);
  assert.ok(r.json.salesmen.some((d) => d.salesman_name === 'M2 Salesman Ali' && d.cash === 5500));
});

test('group reports: reconciliation, Not Set, snapshot, boundaries, compare, saved, drill, export', async () => {
  const from = day(-40); const to = TODAY;
  // Sales by town: Alpha 4,800, Beta 960. Net sale = gross (no discount/returns yet).
  let r = await api(adminToken,
    `/api/distribution/reports/group?report=sales&group_by=town&from=${from}&to=${to}&compare=none`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.totals.net_sale, 5760);
  assert.equal(r.json.totals.gross, 5760);
  const alpha = r.json.rows.find((row) => row.label === 'M2 Town Alpha');
  assert.equal(alpha.net_sale, 4800);
  assert.match(r.json.definition, /Net Sale/);

  // Snapshot: move customer A to Town Beta + change type AFTER sales;
  // report must still group under Alpha / Retail Pharmacy.
  dbq(`UPDATE customers SET town_id=${townB}, distribution_customer_type='Doctor',
       distribution_salesman_id=${salesmanB} WHERE id=${customerA};`);
  r = await api(adminToken,
    `/api/distribution/reports/group?report=sales&group_by=town&from=${from}&to=${to}&compare=none`);
  assert.equal(r.json.rows.find((row) => row.label === 'M2 Town Alpha').net_sale, 4800);
  r = await api(adminToken,
    `/api/distribution/reports/group?report=sales&group_by=customer_type&from=${from}&to=${to}&compare=none`);
  assert.equal(r.json.rows.find((row) => row.label === 'Retail Pharmacy').net_sale, 4800);
  assert.equal(r.json.rows.find((row) => row.label === 'Wholesale').net_sale, 960);
  r = await api(adminToken,
    `/api/distribution/reports/group?report=sales&group_by=salesman&from=${from}&to=${to}&compare=none`);
  assert.equal(r.json.rows.find((row) => row.label === 'M2 Salesman Ali').net_sale, 4800);
  // Restore customer A.
  dbq(`UPDATE customers SET town_id=${townA}, distribution_customer_type='Retail Pharmacy',
       distribution_salesman_id=${salesmanA} WHERE id=${customerA};`);

  // Untagged retail sale -> Not Set bucket, totals still reconcile.
  const retail = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
      customer_id: customerC, date: TODAY, payment_method: 'cash',
      gross_amount: 200, total: 200, total_receive: 200,
      items: [{ product_id: productC, pack_size: 10, quantity: 10, price: 20,
        item_discount_percentage: 0, sub_total: 200 }],
    },
  });
  assert.equal(retail.status, 201, retail.text);
  r = await api(adminToken,
    `/api/distribution/reports/group?report=sales&group_by=town&from=${from}&to=${to}&compare=none`);
  assert.equal(r.json.totals.net_sale, 5960);
  assert.equal(r.json.rows.find((row) => row.label === 'Not Set').net_sale, 200);

  // Reconcile vs existing cost-of-sale endpoint (net incl tax; tax=0 here).
  const cos = await api(adminToken, `/api/reports/cost-of-sale?from=${from}&to=${to}`);
  assert.equal(cos.status, 200, cos.text);
  const cosNet = Number(cos.json.net_sales ?? cos.json.sales_net ?? cos.json.net_sale
    ?? cos.json.summary?.net_sales ?? NaN);
  if (Number.isFinite(cosNet)) assert.equal(cosNet, 5960);

  // Date boundaries inclusive: saleA1 on day(-35) only.
  r = await api(adminToken,
    `/api/distribution/reports/group?report=sales&group_by=customer&from=${day(-35)}&to=${day(-35)}&compare=none`);
  assert.equal(r.json.totals.net_sale, 3200);
  r = await api(adminToken,
    `/api/distribution/reports/group?report=sales&group_by=customer&from=${day(-34)}&to=${day(-34)}&compare=none`);
  assert.equal(r.json.totals.net_sale, 0);

  // Compare previous period: current window day(-5)..today has 1600+960+200=2760;
  // previous same-length window day(-11)..day(-6) has 0 -> change % is null (—).
  r = await api(adminToken,
    `/api/distribution/reports/group?report=sales&group_by=town&from=${day(-5)}&to=${TODAY}&compare=previous_period`);
  assert.equal(r.json.totals.net_sale, 2760);
  assert.equal(r.json.totals.compare_value, 0);
  assert.equal(r.json.totals.change_percent, null);

  // Profit by company: A net 4800, COGS 60 units*50=3000, profit 1800.
  r = await api(adminToken,
    `/api/distribution/reports/group?report=profit&group_by=company&from=${from}&to=${to}&compare=none`);
  assert.equal(r.status, 200, r.text);
  const compA = r.json.rows.find((row) => row.label === 'M2 Company A');
  assert.equal(compA.net_sale, 4800);
  assert.equal(compA.cogs, 3000);
  assert.equal(compA.profit, 1800);

  // Purchase by company + claim adjustment column (settlements in period).
  r = await api(adminToken,
    `/api/distribution/reports/group?report=purchase&group_by=company&from=${from}&to=${to}&compare=none`);
  assert.equal(r.status, 200, r.text);
  const purchA = r.json.rows.find((row) => row.label === 'M2 Company A');
  assert.equal(purchA.net_purchase, 14000);
  assert.ok(purchA.claim_adjustment > 0, `claim adjustment ${purchA.claim_adjustment}`);
  assert.equal(r.json.totals.net_purchase, 16000);

  // Stock by company reconciles with current-stock endpoint total value.
  r = await api(adminToken, '/api/distribution/reports/group?report=stock&group_by=company');
  assert.equal(r.status, 200, r.text);
  const stockTotal = r.json.totals.stock_value;
  const currentStock = await api(adminToken, '/api/reports/current-stock?per_page=1000');
  assert.equal(currentStock.status, 200, currentStock.text);
  const csTotal = Number(currentStock.json.summary?.total_value
    ?? currentStock.json.totals?.stock_value
    ?? (currentStock.json.data || []).reduce((s, p) => s + Number(p.stock_value || p.value || 0), 0));
  if (csTotal > 0) assert.ok(Math.abs(csTotal - stockTotal) < 1, `${csTotal} vs ${stockTotal}`);

  // Aging by town = recovery total (500).
  r = await api(adminToken, '/api/distribution/reports/group?report=aging&group_by=town');
  assert.equal(r.json.totals.total_due, 500);

  // Drill-down sales by town Alpha -> 2 invoices.
  r = await api(adminToken,
    `/api/distribution/reports/group/drilldown?report=sales&group_by=town&from=${from}&to=${to}&group_key=${encodeURIComponent('M2 Town Alpha')}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.rows.length, 2);

  // Saved defaults = 9 (6 + Sales by Zone/Block + Aging by Block); user saved create/delete.
  r = await api(adminToken, '/api/distribution/reports/saved');
  assert.equal(r.json.reports.filter((s) => s.is_default).length, 9);
  r = await api(adminToken, '/api/distribution/reports/saved', {
    method: 'POST',
    body: { name: 'M2 My Report', report: 'profit', group_by: 'town', compare: 'previous_month' },
  });
  assert.equal(r.status, 201, r.text);
  const savedId = r.json.id;
  r = await api(adminToken, `/api/distribution/reports/saved/${savedId}`, { method: 'DELETE' });
  assert.equal(r.status, 200, r.text);

  // CSV + PDF export contain totals.
  r = await api(adminToken,
    `/api/distribution/reports/group/export?report=sales&group_by=town&from=${from}&to=${to}&format=csv`);
  assert.equal(r.status, 200);
  assert.match(r.text, /M2 Town Alpha/);
  assert.match(r.text, /5960|5,960/);
  r = await api(adminToken,
    `/api/distribution/reports/group/export?report=sales&group_by=town&from=${from}&to=${to}&format=pdf`);
  assert.equal(r.status, 200);
  assert.ok(r.text.startsWith('%PDF'));
});

test('day/cash book: memo excluded, closing ties to account, day-close difference', async () => {
  let r = await api(adminToken, `/api/distribution/books/day?date=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  const memo = r.json.entries.filter((e) => e.is_memo);
  assert.ok(memo.some((e) => e.type === 'claim'), 'claim memo entries present');
  assert.ok(memo.every((e) => e.cash_in === 0 && e.cash_out === 0));
  const cashIn = r.json.entries.reduce((s, e) => s + e.cash_in, 0);
  assert.equal(Math.round(cashIn * 100) / 100, r.json.totals.cash_in);
  // Recovery cash 5,500 + retail 200 + claim cash settlement net 0 (400-400)
  // are inside today's cash-in; cheque 460 is memo/no-cash.
  assert.ok(r.json.totals.cash_in >= 5700, `cash_in ${r.json.totals.cash_in}`);

  r = await api(adminToken, `/api/distribution/books/cash?date=${TODAY}&account_id=${cashAccountId}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.closing, accountBalance(cashAccountId));
  assert.equal(Math.round((r.json.opening + r.json.received - r.json.paid) * 100) / 100, r.json.closing);
  const closing = r.json.closing;

  // Count 250 short, record only: balance unchanged.
  r = await api(adminToken, '/api/distribution/books/close', {
    method: 'POST',
    body: { date: TODAY, account_id: cashAccountId, counted_amount: closing - 250,
      note: 'M2 count', post_difference: false },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.difference, -250);
  assert.equal(r.json.posted, false);
  assert.equal(accountBalance(cashAccountId), closing);

  // Post difference without note refused; with note posts exactly.
  r = await api(adminToken, '/api/distribution/books/close', {
    method: 'POST',
    body: { date: TODAY, account_id: cashAccountId, counted_amount: closing - 250,
      post_difference: true },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/distribution/books/close', {
    method: 'POST',
    body: { date: TODAY, account_id: cashAccountId, counted_amount: closing - 250,
      note: 'Short found at close', post_difference: true },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.posted, true);
  assert.equal(accountBalance(cashAccountId), closing - 250);
});

test('dead stock: exactly 90d included, 89d excluded, never-sold, value, draft actions', async () => {
  // Product C sold today (retail) -> not dead. Make dedicated products.
  const mk = (code, name, qty, cost, brandId) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price,
           pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
         VALUES ('${code}','${name}',10,${qty},${cost * 10},${cost * 20},${cost},${cost * 2},
           (SELECT id FROM categories WHERE name='M2 CAT'), ${brandId || 'NULL'}, '${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  const brandA = Number(dbq("SELECT id FROM brands WHERE name='M2 BRAND A';"));
  const dead90 = mk('M2-DEAD90', 'M2 DEAD 90', 10, 30, brandA);
  const dead89 = mk('M2-DEAD89', 'M2 DEAD 89', 10, 30, brandA);
  const neverSold = mk('M2-NEVER', 'M2 NEVER SOLD', 4, 25, brandA);
  // Last sale dates via sale items on old invoices (direct seed rows).
  const seedSale = (productId, date, qty) => {
    dbq(`INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total,
           total_receive, invoice_type, sale_type, payment_method, status)
         VALUES (${customerC}, 'M2-SEED-${productId}-${date}', '${date}', ${qty * 60}, ${qty * 60},
           ${qty * 60}, 'debit', 'retail', 'cash', 'posted');`);
    const invId = Number(dbq(`SELECT id FROM sale_invoices WHERE posted_number='M2-SEED-${productId}-${date}';`));
    dbq(`INSERT INTO sale_invoice_items (sale_invoice_id, product_id, quantity, price, sub_total, pack_size)
         VALUES (${invId}, ${productId}, ${qty}, 60, ${qty * 60}, 10);`);
  };
  seedSale(dead90, day(-90), 1);
  seedSale(dead89, day(-89), 1);
  // Never-sold stock-in 120 days ago via purchase item.
  dbq(`INSERT INTO purchase_invoices (supplier_id, posted_number, invoice_number, posted_date,
         invoice_amount, total_amount, total_paid, status)
       VALUES (${supplierA}, 'M2-NEVER-PN', 'M2-NEVER-PI', '${day(-120)}', 100, 100, 100, 'posted');`);
  const neverPi = Number(dbq("SELECT id FROM purchase_invoices WHERE invoice_number='M2-NEVER-PI';"));
  dbq(`INSERT INTO purchase_invoice_items (purchase_invoice_id, product_id, pack_quantity,
         unit_quantity, pack_purchase_price, unit_purchase_price, pack_sale_price,
         unit_sale_price, margin, sub_total, avg_price, quantity, pack_size, created_at)
       VALUES (${neverPi}, ${neverSold}, 0, 4, 250, 25, 500, 50, 50, 100, 25, 4, 10,
         '${day(-120)} 10:00:00');`);
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_purchase_price)
       VALUES (${dead90}, 'M2-DEAD90-B', '${day(20)}', 10, 30),
              (${neverSold}, 'M2-NEVER-B', '${day(300)}', 4, 25);`);

  let r = await api(adminToken, '/api/distribution/dead-stock?days=90');
  assert.equal(r.status, 200, r.text);
  const ids = r.json.rows.map((p) => p.product_id);
  assert.ok(ids.includes(dead90), 'exactly 90 days is dead');
  assert.ok(!ids.includes(dead89), '89 days is not dead');
  const never = r.json.rows.find((p) => p.product_id === neverSold);
  assert.ok(never && never.never_sold === true);
  assert.equal(never.value_at_cost, 100);
  const d90 = r.json.rows.find((p) => p.product_id === dead90);
  assert.equal(d90.value_at_cost, 300);
  assert.equal(d90.expiry_risk_value, 300);

  const stockBefore = dbNum(`SELECT quantity FROM products WHERE id=${dead90};`);
  const cashBefore = accountBalance(cashAccountId);
  // Create claim draft from dead stock.
  r = await api(adminToken, '/api/distribution/dead-stock/action', {
    method: 'POST', body: { action: 'create_claim', product_ids: [dead90], days: 90 },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.claims[0].status, 'draft');
  assert.equal(dbNum(`SELECT quantity FROM products WHERE id=${dead90};`), stockBefore);
  assert.equal(accountBalance(cashAccountId), cashBefore);
  // Discount scheme draft inactive.
  r = await api(adminToken, '/api/distribution/dead-stock/action', {
    method: 'POST', body: { action: 'discount_scheme', product_ids: [neverSold], days: 90 },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(dbNum(`SELECT is_active FROM trade_schemes WHERE id=${r.json.schemes[0].id};`), 0);
  // Return draft link only.
  r = await api(adminToken, '/api/distribution/dead-stock/action', {
    method: 'POST', body: { action: 'return_to_supplier', product_ids: [neverSold], days: 90 },
  });
  assert.equal(r.status, 201, r.text);
  assert.match(r.json.link, /purchase-returns/);
  assert.equal(dbNum(`SELECT quantity FROM products WHERE id=${neverSold};`), 4);
  // Export CSV.
  r = await api(adminToken, '/api/distribution/dead-stock/action', {
    method: 'POST', body: { action: 'export', product_ids: [dead90, neverSold], days: 90 },
  });
  assert.equal(r.status, 200);
  assert.match(r.text, /M2 DEAD 90/);
});

test('widgets: distribution overview numbers', async () => {
  const r = await api(adminToken, '/api/distribution/widgets');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.has_distribution, true);
  assert.equal(r.json.recovery.total_due, 500);
  assert.ok(r.json.claims.waiting_amount > 0);
  assert.ok(r.json.dead_stock.value_at_cost > 0);
  assert.ok(Array.isArray(r.json.needs_attention));
});

test('mode matrix: Retail hides claims/recovery/reports, books+dead stock work, sale unaffected', async () => {
  dbq("UPDATE settings SET business_mode='retail', sale_system='retail' WHERE id=1;");
  for (const path of [
    '/api/distribution/claims',
    '/api/distribution/recovery',
    '/api/distribution/reports/group?report_type=sales&group_by=town',
  ]) {
    const r = await api(adminToken, path);
    assert.equal(r.status, 403, `${path} -> ${r.status} ${r.text.slice(0, 200)}`);
  }
  let r = await api(adminToken, `/api/distribution/books/day?date=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/distribution/dead-stock?days=90');
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, '/api/distribution/widgets');
  assert.equal(r.json.has_distribution, false);
  assert.equal(r.json.recovery, null);
  // Retail sale still works.
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
      customer_id: customerC, date: TODAY, payment_method: 'cash',
      gross_amount: 20, total: 20, total_receive: 20,
      items: [{ product_id: productC, pack_size: 10, quantity: 1, price: 20,
        item_discount_percentage: 0, sub_total: 20 }],
    },
  });
  assert.equal(r.status, 201, r.text);
  dbq("UPDATE settings SET business_mode='both', sale_system='retail_wholesale' WHERE id=1;");
  r = await api(adminToken, '/api/distribution/claims');
  assert.equal(r.status, 200, r.text);
});

test('permission matrix: view-only / create-only / approve-only / collect / export / close', async () => {
  const adminHash = dbq("SELECT password FROM users WHERE email='admin@example.com';");
  const mkUser = async (email, perms) => {
    dbq(`INSERT INTO users (name, email, password, status) VALUES ('M2 ${email}','${email}','${adminHash}','active');`);
    const uid = Number(dbq(`SELECT id FROM users WHERE email='${email}';`));
    dbq(`INSERT INTO roles (name, guard_name) VALUES ('M2-${email}', 'sanctum');`);
    const roleId = Number(dbq(`SELECT id FROM roles WHERE name='M2-${email}';`));
    for (const perm of perms) {
      dbq(`INSERT INTO role_has_permissions (permission_id, role_id)
           SELECT id, ${roleId} FROM permissions WHERE name='${perm}';`);
    }
    dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id)
         VALUES (${roleId}, 'App\\Models\\User', ${uid});`);
    return login(email, 'password');
  };

  const viewOnly = await mkUser('m2-view@karobar.test',
    ['claims.view', 'recovery.view', 'distribution.reports.view', 'books.view', 'dead-stock.view']);
  let r = await api(viewOnly, '/api/distribution/claims');
  assert.equal(r.status, 200, r.text);
  r = await api(viewOnly, '/api/distribution/claims', {
    method: 'POST',
    body: { company_id: companyA, claim_type: 'Expiry', claim_date: TODAY,
      items: [{ product_name: 'X', quantity: 1, rate: 10 }] },
  });
  assert.equal(r.status, 403);
  r = await api(viewOnly, '/api/distribution/recovery/collect', {
    method: 'POST', body: { customer_id: customerB, amount: 10, date: TODAY, method: 'cash' },
  });
  assert.equal(r.status, 403);
  r = await api(viewOnly, '/api/distribution/reports/group/export?report_type=sales&group_by=town&format=csv');
  // Export is its own permission: view-only cannot export.
  assert.equal(r.status, 403, r.text);
  r = await api(viewOnly, '/api/distribution/books/close', {
    method: 'POST', body: { date: TODAY, counted_amount: 0 },
  });
  assert.equal(r.status, 403);
  r = await api(viewOnly, '/api/distribution/dead-stock/action', {
    method: 'POST', body: { action: 'export', product_ids: [productA], days: 90 },
  });
  assert.equal(r.status, 403);

  const createOnly = await mkUser('m2-create@karobar.test', ['claims.create', 'claims.view']);
  r = await api(createOnly, '/api/distribution/claims', {
    method: 'POST',
    body: { company_id: companyA, claim_type: 'Damage', claim_date: TODAY,
      items: [{ product_id: productA, product_name: 'M2 PRODUCT A', quantity: 1, rate: 50 }] },
  });
  assert.equal(r.status, 201, r.text);
  const claimId = r.json.id;
  r = await api(createOnly, `/api/distribution/claims/${claimId}/send`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, r.text);
  r = await api(createOnly, `/api/distribution/claims/${claimId}/approve`, {
    method: 'POST', body: { approved_amount: 50 },
  });
  assert.equal(r.status, 403, 'create cannot approve');
  r = await api(createOnly, `/api/distribution/claims/${claimId}/settle`, {
    method: 'POST', body: { settlement_type: 'credit_note', amount: 50 },
  });
  assert.equal(r.status, 403, 'create cannot settle');

  const approveOnly = await mkUser('m2-approve@karobar.test', ['claims.view', 'claims.approve']);
  r = await api(approveOnly, `/api/distribution/claims/${claimId}/approve`, {
    method: 'POST', body: { approved_amount: 50 },
  });
  assert.equal(r.status, 200, r.text);
  r = await api(approveOnly, `/api/distribution/claims/${claimId}/settle`, {
    method: 'POST', body: { settlement_type: 'credit_note', amount: 50 },
  });
  assert.equal(r.status, 403, 'approve cannot settle');

  // Approval-before-send: create-only user blocked when setting ON.
  await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_claim_approval_required: 1 },
  });
  r = await api(createOnly, '/api/distribution/claims', {
    method: 'POST',
    body: { company_id: companyA, claim_type: 'Damage', claim_date: TODAY,
      items: [{ product_id: productA, product_name: 'M2 PRODUCT A', quantity: 1, rate: 50 }] },
  });
  assert.equal(r.status, 201, r.text);
  const gatedId = r.json.id;
  r = await api(createOnly, `/api/distribution/claims/${gatedId}/send`, { method: 'POST', body: {} });
  assert.equal(r.status, 403, r.text);
  assert.match(r.json.message, /approval/i);
  await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_claim_approval_required: 0 },
  });
});

test('recovery: zone filter keeps no-town dues visible; block-only customer + purchase batch aliases (B2/B3)', async () => {
  dbq(`UPDATE settings SET business_mode='both', distribution_grandfathered=1 WHERE id=1;`);
  let r = await api(adminToken, '/api/distribution/zones',
    { method: 'POST', body: { name: 'M2 Zone B2' } });
  assert.equal(r.status, 201, r.text);
  const zoneId = r.json.id;
  r = await api(adminToken, '/api/distribution/blocks',
    { method: 'POST', body: { name: 'M2 Block B2', zone_id: zoneId } });
  assert.equal(r.status, 201, r.text);
  const blockId = r.json.id;
  // Customer with a due but NO town (block cannot be stored on them).
  r = await api(adminToken, '/api/customers', {
    method: 'POST', body: { name: 'M2 No Town Pharmacy', phone: '03002220009' },
  });
  assert.equal(r.status, 201, r.text);
  const noTown = r.json.id;
  // Block-only assignment is explained, never silently dropped.
  r = await api(adminToken, `/api/customers/${noTown}`,
    { method: 'PUT', body: { block_id: blockId } });
  assert.equal(r.status, 422, r.text);
  assert.match(JSON.stringify(r.json), /Block comes from the town/);
  // Credit sale 461 due.
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: 'wholesale', wholesale_type: 'unit',
      customer_id: noTown, date: day(-1), payment_method: 'cash',
      gross_amount: 461, total: 461, total_receive: 0,
      items: [{ product_id: productC, pack_size: 10, quantity: 1, price: 461,
        item_discount_percentage: 0, sub_total: 461 }],
    },
  });
  assert.equal(r.status, 201, r.text);
  // Zone-filtered recovery: the 461 must appear as unassigned, not vanish.
  r = await api(adminToken, `/api/distribution/recovery?zone_id=${zoneId}`);
  assert.equal(r.status, 200, r.text);
  // Unassigned is separate from the filtered route rows/totals.
  assert.ok(!r.json.rows.some((x) => x.customer_id === noTown),
    'no-town due not mixed into filtered rows');
  const row = (r.json.unassigned_rows || []).find((x) => x.customer_id === noTown);
  assert.ok(row, `no-town due visible as unassigned: ${JSON.stringify(r.json.totals)}`);
  assert.equal(row.total_due, 461);
  assert.equal(row.unassigned, true);
  assert.match(row.assignment_issue, /assign town/);
  assert.ok(r.json.totals.unassigned_due >= 461);
  assert.equal(r.json.totals.total_due, r.json.totals.filtered_due);
  assert.equal(r.json.totals.grand_total_due,
    Math.round((r.json.totals.filtered_due + r.json.totals.unassigned_due) * 100) / 100);

  // Purchase batch_number/expiry_date aliases create the batch row.
  const before = Number(dbq(`SELECT quantity FROM products WHERE id=${productC};`));
  r = await api(adminToken, '/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierB, invoice_type: 'debit', payment_method: 'cash',
      posted_date: day(0), invoice_number: 'M2-PI-ALIAS-1',
      invoice_amount: 100, total_amount: 100, total_paid: 0,
      items: [{
        product_id: productC, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
        pack_purchase_price: 100, unit_purchase_price: 10, sub_total: 100,
        pack_sale_price: 200, unit_sale_price: 20, margin: 50, avg_price: 10,
        quantity: 10, batch_number: 'M2-ALIAS-B1', expiry_date: '2099-06-30',
      }],
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(Number(dbq(
    `SELECT quantity FROM batches WHERE product_id=${productC} AND batch_number='M2-ALIAS-B1';`)), 10,
    'alias batch stocked');
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${productC};`)), before + 10);
  // Batch without expiry (and the reverse) is a layman 422, no divergence.
  for (const extra of [{ batch: 'M2-ONLY-B' }, { expiry: '2099-06-30' }]) {
    r = await api(adminToken, '/api/purchase-invoices', {
      method: 'POST',
      body: {
        supplier_id: supplierB, invoice_type: 'debit', payment_method: 'cash',
        posted_date: day(0), invoice_number: `M2-PI-PAIR-${Object.keys(extra)[0]}`,
        invoice_amount: 100, total_amount: 100, total_paid: 0,
        items: [{
          product_id: productC, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
          pack_purchase_price: 100, unit_purchase_price: 10, sub_total: 100,
          pack_sale_price: 200, unit_sale_price: 20, margin: 50, avg_price: 10,
          quantity: 10, ...extra,
        }],
      },
    });
    assert.equal(r.status, 422, r.text);
    assert.match(JSON.stringify(r.json), /batch and expiry together/i);
  }
});

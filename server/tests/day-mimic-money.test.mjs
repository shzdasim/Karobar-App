// Day-mimic money blockers (PD2010 day test), scratch SQLite only.
// Exact scenario: cash sale 90 + credit sale 180 with a 100 allocated
// receipt (due 80; cash in for the day is 190, not 290), credit
// purchase 648.48 with a 500 allocated payment (due 148.48), a 32,000
// credit purchase, and a purchase saved with no invoice_type named.
// Pins: ledger running balances never double-count allocated payments,
// supplier list payable matches the ledger header, dashboard
// Paid/Dues + Received/Dues are settled-vs-owed (not Debit/Credit
// invoice totals), purchase default is Credit, Walk-In always exists
// and is the only counter-sale default, expense category has no
// alphabetical default, and money displays exact to the paisa.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3561;
const DATE = new Date().toISOString().slice(0, 10);
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `day-mimic-money-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token;
let productId; let customerId; let supplierA; let supplierB;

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
async function api(pathname, { method = 'GET', body = null } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: resp.status, json, text };
}
const saleLine = (qty, price) => ({
  product_id: productId, pack_size: 10, quantity: qty, price, sub_total: qty * price,
});
const purchaseItem = (amount) => ({
  product_id: productId, pack_size: 1, pack_quantity: 1, unit_quantity: 1,
  pack_purchase_price: amount, unit_purchase_price: amount, sub_total: amount,
  pack_sale_price: amount * 2, unit_sale_price: amount * 2,
  margin: 50, avg_price: amount, quantity: 1,
});
async function makePurchase(supplierId, amount, extra = {}) {
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierId, payment_method: 'cash', posted_date: DATE,
      invoice_number: `DAY-${amount}-${Math.random().toString(36).slice(2, 8)}`,
      invoice_amount: amount, total_amount: amount,
      items: [purchaseItem(amount)], ...extra,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await login.json();
  assert.equal(login.status, 200, JSON.stringify(loginJson));
  token = loginJson.token;
  dbq(`INSERT INTO categories (name) VALUES ('DAY CAT');
       INSERT INTO brands (name) VALUES ('DAY BRAND');
       INSERT INTO customers (name, phone) VALUES ('DAY Named Customer', '03001000001');
       INSERT INTO suppliers (name, phone) VALUES ('DAY Supplier A', '03002000001'), ('DAY Supplier B', '03002000002');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='DAY CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='DAY BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('DAY-P1', 'DAY Product', 10, 100000, 500, 1000, 50, 100, ${catId}, ${brandId}, 'DAY-BC1');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='DAY-P1';"));
  customerId = Number(dbq("SELECT id FROM customers WHERE name='DAY Named Customer';"));
  supplierA = Number(dbq("SELECT id FROM suppliers WHERE name='DAY Supplier A';"));
  supplierB = Number(dbq("SELECT id FROM suppliers WHERE name='DAY Supplier B';"));
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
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

test('walk-in exists after migrate/seed and is the only counter default', async () => {
  assert.equal(Number(dbq(
    "SELECT COUNT(*) FROM customers WHERE LOWER(TRIM(name)) LIKE '%walk%in%';")), 1,
  'exactly one Walk-In Customer on a fresh database');
  // Even if it is deleted, a counter sale recreates Walk-In instead of
  // billing the lowest-id named customer.
  dbq("DELETE FROM customers WHERE LOWER(TRIM(name)) LIKE '%walk%in%';");
  const sale = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'debit', sale_type: 'retail', date: DATE, payment_method: 'cash',
      gross_amount: 90, total: 90, total_receive: 90, items: [saleLine(1, 90)],
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  const billedName = dbq(
    `SELECT c.name FROM sale_invoices si JOIN customers c ON c.id = si.customer_id WHERE si.id = ${sale.json.id};`);
  assert.match(billedName, /walk[\s\-_]*in/i, 'counter sale billed to Walk-In, not the named customer');
});

test('customer ledger running balance does not double-count the allocated receipt', async () => {
  const sale = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: 'retail', customer_id: customerId,
      date: DATE, payment_method: 'cash',
      gross_amount: 180, total: 180, total_receive: 0, items: [saleLine(2, 90)],
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  const receipt = await api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: customerId, amount: 100,
      payment_date: DATE, payment_method: 'cash',
      allocations: [{ invoice_id: sale.json.id, amount: 100 }],
    },
  });
  assert.equal(receipt.status, 201, JSON.stringify(receipt.json).slice(0, 400));

  const led = await api(`/api/customer-ledger?customer_id=${customerId}&all=1`);
  assert.equal(led.status, 200, JSON.stringify(led.json).slice(0, 400));
  assert.equal(led.json.summary.net_balance, 80, 'due is 80');
  assert.equal(led.json.summary.received_on_invoice, 0,
    'allocated receipt is not also received-on-invoice');
  assert.equal(led.json.summary.payments_credited, 100);
  assert.deepEqual(led.json.data.map((r) => r.running_delta), [180, -100]);
  assert.deepEqual(led.json.data.map((r) => r.running_balance), [180, 80],
    'running ends at due 80, never -20');
  assert.equal(led.json.data[0].balance_remaining, 80, 'invoice due column stays 80');
});

test('supplier ledger, list payable and exact paisa purchase', async () => {
  const pi = await makePurchase(supplierA, 648.48, { invoice_type: 'credit', total_paid: 0 });
  assert.equal(pi.total_amount, 648.48, 'purchase total exact, never rounded to 648');
  const pay = await api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'supplier', party_id: supplierA, amount: 500,
      payment_date: DATE, payment_method: 'cash',
      allocations: [{ invoice_id: pi.id, amount: 500 }],
    },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json).slice(0, 400));

  const led = await api(`/api/supplier-ledger?supplier_id=${supplierA}&all=1`);
  assert.equal(led.json.summary.net_balance, 148.48, 'due is 148.48');
  assert.equal(led.json.summary.paid_on_invoice, 0,
    'allocated payment is not also paid-on-invoice');
  assert.equal(led.json.summary.payments_debited, 500);
  assert.deepEqual(led.json.data.map((r) => r.running_delta), [648.48, -500],
    'running steps end at 148.48, never -351.52');
  assert.equal(led.json.data[0].credit_remaining, 148.48, 'invoice due column stays 148.48');

  await makePurchase(supplierB, 32000, { invoice_type: 'credit', total_paid: 0 });
  const list = await api('/api/suppliers');
  assert.equal(list.status, 200);
  const byName = Object.fromEntries(list.json.map((s) => [s.name, s]));
  assert.equal(Number(byName['DAY Supplier A'].current_payable), 148.48,
    'supplier list payable matches ledger header');
  assert.equal(Number(byName['DAY Supplier B'].current_payable), 32000,
    'supplier list payable is 32000, never 0');
  const summary = await api(`/api/suppliers/${supplierB}/credit-summary`);
  assert.equal(summary.json.net_balance, 32000);
});

test('purchase with no invoice_type defaults to Credit payable', async () => {
  const pi = await makePurchase(supplierA, 100);
  assert.equal(pi.invoice_type, 'credit', 'safe default is Credit');
  assert.equal(Number(pi.total_paid), 0, 'nothing withdrawn as paid-now');
  assert.equal(Number(dbq(
    `SELECT COUNT(*) FROM supplier_ledgers WHERE purchase_invoice_id = ${pi.id} AND entry_type = 'invoice';`)), 1,
  'payable is in the supplier ledger and allocatable');
  const list = await api('/api/suppliers');
  const a = list.json.find((s) => s.name === 'DAY Supplier A');
  assert.equal(Number(a.current_payable), 248.48, '148.48 + 100 default-credit due');
});

test('dashboard Paid/Dues and Received/Dues are settled vs owed', async () => {
  for (const pathName of [
    `/api/dashboard/overview?date_from=${DATE}&date_to=${DATE}`,
    `/api/dashboard/summary?date_from=${DATE}&date_to=${DATE}&totals_only=1`,
  ]) {
    const r = await api(pathName);
    assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 400));
    const t = r.json.summary ? r.json.summary.totals : r.json.totals;
    assert.equal(t.sales, 270);
    assert.equal(t.sales_received, 190, 'cash 90 + receipt 100');
    assert.equal(t.sales_due, 80);
    assert.equal(t.purchases, 32748.48, '648.48 + 32000 + 100 exact');
    assert.equal(t.purchases_paid, 500, 'only the 500 actually paid');
    assert.equal(t.purchases_due, 32248.48, '148.48 + 32000 + 100 owed');
  }
});

test('day book is cash-basis: allocated receipt/payment counted once, on the payment row', async () => {
  // State so far: Walk-In cash sale 90, credit sale 180 + allocated
  // receipt 100, credit purchase 648.48 + allocated payment 500,
  // credit purchases 32,000 and 100 unpaid. Cash in is 190 (never
  // 290), cash out is 500 (never 1,000).
  let r = await api(`/api/distribution/books/day?date=${DATE}`);
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 400));
  assert.equal(r.json.totals.cash_in, 190, '90 counter + 100 receipt, allocated not repeated');
  assert.equal(r.json.totals.cash_out, 500, 'only the supplier payment row');
  const creditSale = r.json.rows.find((x) => x.type === 'sale' && x.amount === 180);
  assert.equal(creditSale.cash_in, 0, 'credit sale row carries no counter cash');
  const receipt = r.json.rows.find((x) => x.type === 'receipt');
  assert.equal(receipt.cash_in, 100, 'receipt row carries the allocated cash once');
  const creditPurchase = r.json.rows.find((x) => x.type === 'purchase' && x.amount === 648.48);
  assert.equal(creditPurchase.cash_out, 0, 'credit purchase row carries no counter cash');
  const supplierPay = r.json.rows.find((x) => x.type === 'payment');
  assert.equal(supplierPay.cash_out, 500, 'payment row carries the allocated cash once');

  // Partial counter cash + allocated remainder: invoice row keeps
  // only the counter part (settled - allocated).
  const partialSale = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: 'retail', customer_id: customerId,
      date: DATE, payment_method: 'cash',
      gross_amount: 200, total: 200, total_receive: 50, items: [saleLine(2, 100)],
    },
  });
  assert.equal(partialSale.status, 201, JSON.stringify(partialSale.json).slice(0, 400));
  const partialReceipt = await api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: customerId, amount: 70,
      payment_date: DATE, payment_method: 'cash',
      allocations: [{ invoice_id: partialSale.json.id, amount: 70 }],
    },
  });
  assert.equal(partialReceipt.status, 201, JSON.stringify(partialReceipt.json).slice(0, 400));
  const partialPurchase = await makePurchase(supplierA, 300, { invoice_type: 'credit', total_paid: 40 });
  const partialPay = await api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'supplier', party_id: supplierA, amount: 60,
      payment_date: DATE, payment_method: 'cash',
      allocations: [{ invoice_id: partialPurchase.id, amount: 60 }],
    },
  });
  assert.equal(partialPay.status, 201, JSON.stringify(partialPay.json).slice(0, 400));

  r = await api(`/api/distribution/books/day?date=${DATE}`);
  assert.equal(r.json.totals.cash_in, 310, '190 + 50 counter + 70 receipt');
  assert.equal(r.json.totals.cash_out, 600, '500 + 40 counter + 60 payment');
  assert.equal(r.json.rows.find((x) => x.type === 'sale' && x.amount === 200).cash_in, 50,
    'settled 120 - allocated 70 = 50 counter cash');
  assert.equal(r.json.rows.find((x) => x.type === 'purchase' && x.amount === 300).cash_out, 40,
    'settled 100 - allocated 60 = 40 counter cash');
});

test('frontend defaults: purchase Credit + Debit warning, expense, walk-in, paisa', () => {
  const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  for (const form of [
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx',
  ]) {
    const src = read(form);
    assert.match(src, /invoice_type: "credit", \/\/ safe default/, `${form} defaults to Credit`);
    assert.match(src, /no supplier payable will be created/, `${form} warns on Debit`);
  }
  const expenses = read('resources/js/pages/Expenses/index.jsx');
  assert.doesNotMatch(expenses, /expense_category_id: categories\[0\]/,
    'expense category never defaults to the first alphabetical category');
  const retail = read('resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx');
  assert.doesNotMatch(retail, /return sorted\[0\]\?\.id/,
    'retail default never falls back to a named customer');
  assert.match(retail, /keeps a NAMED customer/,
    'credit toggle preserves a named customer');
  const currency = read('resources/js/context/CurrencyContext.jsx');
  assert.match(currency, /Math\.max\(2, Number\(decimals\)/,
    'money display never rounds away the paisa');
  const dashboard = read('resources/js/pages/Dashboard.jsx');
  assert.match(dashboard, /money\(cards\.purchasesPaid\)/);
  assert.match(dashboard, /money\(cards\.purchasesDue\)/);
});

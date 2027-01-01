// Exhaustive cash drawer + treasury scenario (Malik, 2026-12-18).
// One sequential scratch shop, exact paisa accounting after every step:
// sales/purchases/returns/payments/manual received+paid/expenses/salary/
// advances/bank-cash split/cheques/edit/delete/reverse/historical/drawer
// open-close-variance/reconcile/idempotency/concurrent cash movements.
// Invariants after each movement: account balances equal the expected
// cent ledger, every account_transactions balance_after chain is exact,
// and the open drawer expected balance equals Cash in Hand.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3971;
const DATE = '2026-12-18';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `cash-exhaustive-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token;
let cashId; let bankId; let walletId; let cardId;
let customerId; let supplierId; let productId; let categoryId; let employeeId;
let seq = 0;
let drawerOpen = false;
// Expected balances in integer paisa. No float ever decides an assertion.
const expected = { cash: 0, bank: 0, wallet: 0, card: 0 };
const ids = () => ({ cash: cashId, bank: bankId, wallet: walletId, card: cardId });
const cents = (n) => Math.round(Number(n) * 100);
const money = (c) => c / 100;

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
async function api(pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const h = { Authorization: `Bearer ${token}`, ...headers };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: resp.status, json, text };
}
function assertAccountChain(label) {
  for (const [name, id] of Object.entries(ids())) {
    const out = dbq(`SELECT type || '|' || amount || '|' || balance_after FROM account_transactions WHERE account_id=${id} ORDER BY id;`);
    let running = 0;
    for (const row of out.split('\n').filter(Boolean)) {
      const [type, amountRaw, afterRaw] = row.split('|');
      const amount = Number(amountRaw);
      const balanceAfter = Number(afterRaw);
      assert.ok(Math.abs(amount * 100 - cents(amount)) < 1e-9, `${label}: ${name} txn amount has sub-paisa ${amount}`);
      assert.ok(Math.abs(balanceAfter * 100 - cents(balanceAfter)) < 1e-9, `${label}: ${name} balance_after sub-paisa`);
      if (type === 'drawer_skip') {
        assert.equal(cents(balanceAfter), running, `${label}: drawer_skip must not move ${name}`);
      } else if (['deposit', 'transfer_in', 'opening_balance'].includes(type)) {
        running += cents(amount);
        assert.equal(cents(balanceAfter), running, `${label}: ${name} ${type} chain`);
      } else if (['withdrawal', 'transfer_out'].includes(type)) {
        running -= cents(amount);
        assert.equal(cents(balanceAfter), running, `${label}: ${name} ${type} chain`);
      } else if (type === 'adjustment') {
        assert.equal(Math.abs(cents(balanceAfter) - running), cents(amount), `${label}: ${name} adjustment magnitude`);
        running = cents(balanceAfter);
      } else {
        assert.fail(`${label}: unknown account transaction type ${type}`);
      }
    }
    assert.equal(running, expected[name], `${label}: ${name} ledger chain total`);
  }
}
async function assertAll(label) {
  for (const [name, id] of Object.entries(ids())) {
    const bal = Number(dbq(`SELECT current_balance FROM accounts WHERE id=${id};`));
    assert.equal(cents(bal), expected[name], `${label}: ${name} balance`);
    assert.ok(!Object.is(bal, -0), `${label}: ${name} negative zero`);
  }
  assertAccountChain(label);
  if (drawerOpen) {
    const current = await api('/api/cash-drawer/current');
    assert.equal(current.status, 200, JSON.stringify(current.json));
    assert.equal(current.json.is_open, true, `${label}: drawer open`);
    assert.equal(cents(current.json.summary.expected_balance), expected.cash, `${label}: drawer expected = Cash in Hand`);
    assert.equal(cents(current.json.cash_in_hand_balance), expected.cash, `${label}: current cash field`);
    const sessionId = Number(dbq("SELECT id FROM cash_drawer_sessions WHERE status='open' ORDER BY id DESC LIMIT 1;"));
    const opening = cents(dbq(`SELECT opening_balance FROM cash_drawer_sessions WHERE id=${sessionId};`));
    const signed = Number(dbq(`SELECT COALESCE(SUM(CASE
      WHEN type IN ('cash_sale','customer_payment','purchase_return','cash_in') THEN amount
      WHEN type IN ('cash_purchase','cash_return','supplier_payment','expense','cash_out') THEN -amount
      ELSE 0 END),0) FROM cash_drawer_transactions WHERE session_id=${sessionId};`));
    assert.equal(opening + cents(signed), expected.cash, `${label}: drawer txn signed sum`);
    const unknown = dbq(`SELECT GROUP_CONCAT(DISTINCT type) FROM cash_drawer_transactions
      WHERE session_id=${sessionId} AND type NOT IN
      ('cash_sale','customer_payment','purchase_return','cash_in','cash_purchase','cash_return','supplier_payment','expense','cash_out');`);
    assert.equal(unknown, '', `${label}: unknown drawer txn types ${unknown}`);
  }
}
async function move(label, deltas) {
  for (const [name, delta] of Object.entries(deltas)) expected[name] += delta;
  await assertAll(label);
}
async function expectStatus(promise, statuses, label) {
  const r = await promise;
  assert.ok(statuses.includes(r.status), `${label}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 500)}`);
  return r;
}
const saleLine = (amountCents, qty = 1) => ({
  product_id: productId, pack_size: 10, quantity: qty,
  price: money(amountCents / qty), sub_total: money(amountCents),
});
function saleBody(amountCents, extra = {}) {
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: DATE, payment_method: 'cash',
    gross_amount: money(amountCents), total: money(amountCents),
    total_receive: money(amountCents), items: [saleLine(amountCents)], ...extra,
  };
}
async function makeSale(amountCents, extra = {}, headers = {}) {
  const r = await expectStatus(api('/api/sale-invoices', {
    method: 'POST', body: saleBody(amountCents, extra), headers,
  }), [201], 'sale create');
  return r.json;
}
function purchaseBody(amountCents, extra = {}) {
  seq += 1;
  return {
    supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
    posted_date: DATE, invoice_number: `EXH-PI-${seq}`,
    invoice_amount: money(amountCents), total_amount: money(amountCents),
    total_paid: money(amountCents),
    items: [{
      product_id: productId, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
      pack_purchase_price: money(amountCents), unit_purchase_price: money(amountCents / 10),
      pack_sale_price: 1000, unit_sale_price: 100, margin: 50,
      sub_total: money(amountCents), avg_price: money(amountCents / 10), quantity: 10,
    }],
    ...extra,
  };
}
async function makePurchase(amountCents, extra = {}) {
  const r = await expectStatus(api('/api/purchase-invoices', {
    method: 'POST', body: purchaseBody(amountCents, extra),
  }), [201], 'purchase create');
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

  dbq(`INSERT INTO categories (name) VALUES ('TEST EXH CAT');
       INSERT INTO brands (name) VALUES ('TEST EXH BRAND');
       INSERT INTO customers (name, phone) VALUES ('TEST EXH CUSTOMER','03006660001');
       INSERT INTO suppliers (name, phone) VALUES ('TEST EXH SUPPLIER','03006660002');
       INSERT INTO expense_categories (name, is_active) VALUES ('TEST EXH EXPENSE',1);`);
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST EXH CUSTOMER';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST EXH SUPPLIER';"));
  categoryId = Number(dbq("SELECT id FROM expense_categories WHERE name='TEST EXH EXPENSE';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST EXH CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST EXH BRAND';"));
  dbq(`INSERT INTO products (product_code,name,pack_size,quantity,pack_purchase_price,pack_sale_price,unit_purchase_price,unit_sale_price,category_id,brand_id,barcode)
       VALUES ('EXH-A','TEST EXH PRODUCT',10,1000000,500,1000,50,100,${catId},${brandId},'EXH-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='EXH-A';"));

  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 ORDER BY id LIMIT 1;"));
  assert.ok(cashId, 'default Cash in Hand seeded');
  // Establish a clean, fully ledger-backed opening truth.
  dbq(`DELETE FROM account_transactions WHERE account_id=${cashId};
       UPDATE accounts SET current_balance=0, opening_balance=0 WHERE id=${cashId};`);
  for (const [name, type, opening] of [
    ['TEST EXH BANK', 'bank', 500025],
    ['TEST EXH WALLET', 'mobile_wallet', 200010],
    ['TEST EXH CARD', 'card', 100000],
  ]) {
    const r = await expectStatus(api('/api/accounts', {
      method: 'POST',
      body: { name, type, opening_balance: money(opening), is_default: true },
    }), [201], `create ${name}`);
    if (type === 'bank') { bankId = r.json.account.id; expected.bank = opening; }
    if (type === 'mobile_wallet') { walletId = r.json.account.id; expected.wallet = opening; }
    if (type === 'card') { cardId = r.json.account.id; expected.card = opening; }
  }
  await expectStatus(api(`/api/accounts/${cashId}/adjust`, {
    method: 'POST', body: { type: 'deposit', amount: 10000, reason: 'TEST exhaustive opening cash' },
  }), [200], 'opening cash adjust');
  expected.cash = 1000000;
  await assertAll('opening balances');
  const open = await expectStatus(api('/api/cash-drawer/open', {
    method: 'POST', body: { opening_balance: 10000, notes: 'TEST exhaustive' },
  }), [201], 'drawer open');
  assert.ok(open.json.session?.id);
  drawerOpen = true;
  // Duplicate open returns the same shop session and moves nothing.
  const again = await expectStatus(api('/api/cash-drawer/open', {
    method: 'POST', body: { opening_balance: 1 },
  }), [200], 'duplicate drawer open');
  assert.equal(again.json.already_open, true);
  await assertAll('drawer open + duplicate open');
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

test('sales purchases returns: cash/bank/split/credit, edit Yes/No, reverse/delete, exact paisa', async () => {
  // Sale bill totals are paisa-exact: a 123.45 line bills and
  // deposits exactly 123.45 (no integer rounding, no drawer mismatch).
  const roundedSale = await makeSale(12345);
  assert.equal(cents(dbq(`SELECT total FROM sale_invoices WHERE id=${roundedSale.id};`)), 12345);
  await move('cash sale paisa-exact bill', { cash: 12345 });
  await expectStatus(api(`/api/sale-invoices/${roundedSale.id}/reverse`, {
    method: 'POST', body: { reason: 'exhaustive rounding' },
  }), [200, 201], 'rounded sale reverse');
  await move('rounded sale reverse', { cash: -12345 });

  const sale = await makeSale(12300);
  await move('cash sale 123.00', { cash: 12300 });
  let r = await expectStatus(api(`/api/sale-invoices/${sale.id}`, {
    method: 'PUT', body: saleBody(15000, { posted_number: sale.posted_number }),
  }), [200], 'sale edit up');
  await move('sale edit delta +27.00', { cash: 2700 });
  // Drawer prompt No: bill changes, cash does not; later delete returns
  // only money actually moved (150.00), never the skipped 50.00.
  r = await expectStatus(api(`/api/sale-invoices/${sale.id}`, {
    method: 'PUT',
    body: saleBody(20000, { posted_number: sale.posted_number, update_drawer: false }),
  }), [200], 'sale edit drawer No');
  await assertAll('sale edit drawer No moves no cash');
  r = await expectStatus(api(`/api/sale-invoices/${sale.id}`, { method: 'DELETE' }), [200, 204], 'sale delete after skip');
  await move('sale delete returns actual 150.00 only', { cash: -15000 });

  const bankSale = await makeSale(20000, { payment_method: 'bank_transfer', account_id: bankId });
  await move('bank sale', { bank: 20000 });
  await expectStatus(api(`/api/sale-invoices/${bankSale.id}/reverse`, {
    method: 'POST', body: { reason: 'exhaustive test' },
  }), [200, 201], 'bank sale reverse');
  await move('bank sale reverse', { bank: -20000 });

  // Split thirds: 33.33 + 33.33 + 33.34 = 100.00, no paisa loss.
  const split = await makeSale(10000, {
    split_payments: [
      { payment_method: 'cash', amount: 33.33 },
      { payment_method: 'bank_transfer', account_id: bankId, amount: 33.33 },
      { payment_method: 'mobile_wallet', account_id: walletId, amount: 33.34 },
    ],
  });
  await move('split sale thirds', { cash: 3333, bank: 3333, wallet: 3334 });
  await expectStatus(api(`/api/sale-invoices/${split.id}`, { method: 'DELETE' }), [200, 204], 'split sale delete');
  await move('split sale delete reverses every leg', { cash: -3333, bank: -3333, wallet: -3334 });

  const creditSale = await makeSale(30015, { invoice_type: 'credit', total_receive: money(10001), items: [saleLine(30015, 15)] });
  await move('credit sale partial cash', { cash: 10001 });
  const saleReturn = await expectStatus(api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerId, sale_invoice_id: creditSale.id, date: DATE,
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 1, unit_sale_price: 20.01 }],
    },
  }), [201], 'cash sale return');
  await move('cash sale return', { cash: -2001 });
  await expectStatus(api(`/api/sale-returns/${saleReturn.json.id}`, {
    method: 'PUT',
    body: {
      customer_id: customerId, sale_invoice_id: creditSale.id, date: DATE,
      posted_number: saleReturn.json.posted_number,
      settlement_mode: 'cash_refund', payment_method: 'bank_transfer', account_id: bankId,
      items: [{ product_id: productId, unit_return_quantity: 1, unit_sale_price: 25.02 }],
    },
  }), [200], 'sale return edit cash->bank');
  await move('sale return edit method switch', { cash: 2001, bank: -2001 });
  await expectStatus(api(`/api/sale-returns/${saleReturn.json.id}`, { method: 'DELETE' }), [200], 'sale return delete');
  await move('sale return delete', { bank: 2001 });
  await expectStatus(api(`/api/sale-invoices/${creditSale.id}/reverse`, {
    method: 'POST', body: { reason: 'exhaustive test' },
  }), [200, 201], 'credit sale reverse');
  await move('credit sale reverse cash leg', { cash: -10001 });

  const purchase = await makePurchase(20002);
  await move('cash purchase', { cash: -20002 });
  const got = await expectStatus(api(`/api/purchase-invoices/${purchase.id}`), [200], 'purchase get');
  const inv = got.json.data || got.json;
  await expectStatus(api(`/api/purchase-invoices/${purchase.id}`, {
    method: 'PUT',
    body: purchaseBody(18003, { invoice_number: inv.invoice_number }),
  }), [200], 'purchase edit down');
  await move('purchase edit refund delta', { cash: 1999 });
  const purchaseReturn = await expectStatus(api('/api/purchase-returns', {
    method: 'POST',
    body: {
      supplier_id: supplierId, purchase_invoice_id: purchase.id, date: DATE,
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{
        product_id: productId, pack_size: 10, return_pack_quantity: 0.1,
        return_unit_quantity: 1, pack_purchase_price: 100.20, unit_purchase_price: 10.02,
      }],
    },
  }), [201], 'cash purchase return');
  await move('cash purchase return', { cash: 1800 });
  await expectStatus(api(`/api/purchase-returns/${purchaseReturn.json.id}`, { method: 'DELETE' }), [200, 204], 'purchase return delete');
  await move('purchase return delete', { cash: -1800 });
  await expectStatus(api(`/api/purchase-invoices/${purchase.id}/reverse`, {
    method: 'POST', body: { reason: 'exhaustive test' },
  }), [200, 201], 'purchase reverse');
  await move('purchase reverse', { cash: 18003 });

  const bankPurchase = await makePurchase(5001, { payment_method: 'bank_transfer', account_id: bankId });
  await move('bank purchase', { bank: -5001 });
  await expectStatus(api(`/api/purchase-invoices/${bankPurchase.id}`, { method: 'DELETE' }), [200, 204], 'bank purchase delete');
  await move('bank purchase delete', { bank: 5001 });
});

test('payments and manual ledger received/paid/historical, reverse/delete exact', async () => {
  let r = await expectStatus(api('/api/payments', {
    method: 'POST',
    body: { party_type: 'customer', party_id: customerId, amount: 40.03, payment_date: DATE, payment_method: 'cash' },
  }), [201], 'customer cash payment');
  const customerPaymentId = r.json.id || r.json.payment?.id;
  await move('customer payment received', { cash: 4003 });
  await expectStatus(api(`/api/payments/${customerPaymentId}/reverse`, {
    method: 'POST', body: { reason: 'exhaustive test' },
  }), [200, 201], 'customer payment reverse');
  await move('customer payment reverse', { cash: -4003 });

  r = await expectStatus(api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'supplier', party_id: supplierId, amount: 30.04, payment_date: DATE,
      payment_method: 'bank_transfer', account_id: bankId,
    },
  }), [201], 'supplier bank payment');
  const supplierPaymentId = r.json.id || r.json.payment?.id;
  await move('supplier bank payment', { bank: -3004 });
  await expectStatus(api(`/api/payments/${supplierPaymentId}/reverse`, {
    method: 'POST', body: { reason: 'exhaustive test' },
  }), [200, 201], 'supplier payment reverse');
  await move('supplier payment reverse', { bank: 3004 });

  // Malik's exact direction case in miniature: paid-to-customer leaves cash.
  r = await expectStatus(api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: customerId, entry_date: DATE, entry_type: 'payment',
      credited_amount: 4000, money_direction: 'paid', description: 'EXH paid to customer',
    },
  }), [201], 'manual paid to customer');
  const paidId = r.json.row.id;
  await move('manual paid to customer 4000', { cash: -400000 });
  r = await expectStatus(api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: customerId, entry_date: DATE, entry_type: 'payment',
      credited_amount: 4000, money_direction: 'received', description: 'EXH received back',
    },
  }), [201], 'manual received back');
  await move('manual received back', { cash: 400000 });
  await expectStatus(api(`/api/customer-ledger/${r.json.row.id}`, { method: 'DELETE' }), [200, 204], 'manual received delete');
  await move('manual received delete', { cash: -400000 });
  await expectStatus(api(`/api/customer-ledger/${paidId}`, { method: 'DELETE' }), [200, 204], 'manual paid delete');
  await move('manual paid delete restores cash', { cash: 400000 });

  r = await expectStatus(api('/api/customer-ledger', {
    method: 'POST',
    body: {
      customer_id: customerId, entry_date: DATE, entry_type: 'manual',
      invoice_total: 111.11, total_received: 111.11, cash_effect: false,
      description: 'EXH historical customer',
    },
  }), [201], 'historical customer row');
  await assertAll('historical customer moves nothing');
  await expectStatus(api(`/api/customer-ledger/${r.json.row.id}`, { method: 'DELETE' }), [200, 204], 'historical delete');
  await assertAll('historical delete moves nothing');

  r = await expectStatus(api('/api/supplier-ledger', {
    method: 'POST',
    body: {
      supplier_id: supplierId, entry_date: DATE, entry_type: 'payment',
      debited_amount: 55.05, description: 'EXH supplier manual paid',
    },
  }), [201], 'supplier manual payment');
  await move('supplier manual cash paid', { cash: -5505 });
  await expectStatus(api(`/api/supplier-ledger/${r.json.data.id}`, { method: 'DELETE' }), [200, 204], 'supplier manual delete');
  await move('supplier manual delete', { cash: 5505 });
});

test('expenses salary advances: edit/delete/reverse and cheque pending-clear-bounce', async () => {
  const expenseBody = (over = {}) => ({
    expense_category_id: categoryId, amount: 10.01, date: DATE,
    payment_method: 'cash', payee: 'TEST EXH PAYEE', ...over,
  });
  let r = await expectStatus(api('/api/expenses', { method: 'POST', body: expenseBody() }), [201], 'cash expense');
  const expenseId = r.json.expense.id;
  await move('cash expense 10.01', { cash: -1001 });
  r = await expectStatus(api(`/api/expenses/${expenseId}`, {
    method: 'PUT',
    body: expenseBody({ amount: 12.02, payment_method: 'bank_transfer', account_id: bankId }),
  }), [200], 'expense edit cash->bank');
  await move('expense edit method switch', { cash: 1001, bank: -1202 });
  await expectStatus(api(`/api/expenses/${expenseId}`, { method: 'DELETE' }), [200], 'expense delete');
  await move('expense delete', { bank: 1202 });

  // Recurring expense due spawn moves cash once per spawned row.
  const past = new Date(Date.now() - 8 * 86400000).toISOString().slice(0, 10);
  r = await expectStatus(api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ amount: 1.01, date: past, is_recurring: true, recurring_frequency: 'weekly' }),
  }), [201], 'recurring expense head');
  await move('recurring head expense', { cash: -101 });
  r = await expectStatus(api('/api/expenses/process-recurring', { method: 'POST', body: {} }), [200], 'process recurring');
  assert.ok(r.json.processed_count >= 1, JSON.stringify(r.json));
  await move('recurring spawned expense(s)', { cash: -101 * r.json.processed_count });

  r = await expectStatus(api('/api/hr/employees', {
    method: 'POST',
    body: { name: 'TEST EXH EMPLOYEE', basic_salary: 1000.01, payment_method: 'cash' },
  }), [201], 'employee create');
  employeeId = r.json.id;
  r = await expectStatus(api('/api/hr/payroll-runs/generate', {
    method: 'POST', body: { period_month: '2026-12' },
  }), [201], 'payroll generate');
  const item = r.json.items.find((i) => Number(i.employee_id) === employeeId);
  assert.ok(item, JSON.stringify(r.json).slice(0, 400));
  const netCents = cents(item.net_payable);
  r = await expectStatus(api(`/api/hr/payroll-items/${item.id}/pay`, {
    method: 'POST', body: { payment_method: 'cash', date: DATE },
  }), [200], 'salary pay cash');
  await move('salary cash paid', { cash: -netCents });

  r = await expectStatus(api('/api/hr/advances', {
    method: 'POST',
    body: { employee_id: employeeId, type: 'advance', amount: 100.03, date: DATE, payment_method: 'cash' },
  }), [201], 'cash advance');
  const advanceId = r.json.id;
  await move('cash advance', { cash: -10003 });
  r = await expectStatus(api('/api/hr/advances', {
    method: 'POST',
    body: { employee_id: employeeId, type: 'repayment', amount: 40.01, date: DATE, payment_method: 'cash' },
  }), [201], 'advance repayment');
  const repaymentId = r.json.id;
  await move('advance repayment', { cash: 4001 });
  await expectStatus(api(`/api/hr/advances/${advanceId}/reverse`, { method: 'POST', body: {} }), [422], 'advance reverse blocked after partial repayment');
  await assertAll('blocked advance reverse moves nothing');
  await expectStatus(api(`/api/hr/advances/${repaymentId}/reverse`, { method: 'POST', body: {} }), [200, 201], 'repayment reverse');
  await move('repayment reverse', { cash: -4001 });
  await expectStatus(api(`/api/hr/advances/${advanceId}/reverse`, { method: 'POST', body: {} }), [200, 201], 'advance reverse');
  await move('advance reverse', { cash: 10003 });

  // Cheque expense: pending no move, clear withdraws, bounce deposits back.
  r = await expectStatus(api('/api/expenses', {
    method: 'POST', body: expenseBody({ amount: 70.07, payment_method: 'cheque', account_id: bankId }),
  }), [201], 'cheque expense');
  const chequeExpenseId = r.json.expense.id;
  await assertAll('pending cheque expense moves nothing');
  await expectStatus(api(`/api/expenses/${chequeExpenseId}/cheque-status`, {
    method: 'POST', body: { cheque_status: 'cleared' },
  }), [200], 'cheque expense clear');
  await move('cheque expense cleared', { bank: -7007 });
  await expectStatus(api(`/api/expenses/${chequeExpenseId}/cheque-status`, {
    method: 'POST', body: { cheque_status: 'bounced' },
  }), [200], 'cheque expense bounce');
  await move('cheque expense bounced back', { bank: 7007 });
});

test('cheque sale/purchase/payment bounce, transfers, adjustments, guards', async () => {
  const chequeSale = await makeSale(9000, { payment_method: 'cheque', account_id: bankId });
  await assertAll('pending cheque sale moves nothing');
  await expectStatus(api(`/api/sale-invoices/${chequeSale.id}/cheque-status`, {
    method: 'POST', body: { status: 'cleared', account_id: bankId },
  }), [200], 'cheque sale clear');
  await move('cheque sale cleared', { bank: 9000 });
  await expectStatus(api(`/api/sale-invoices/${chequeSale.id}/cheque-status`, {
    method: 'POST', body: { status: 'bounced', account_id: bankId },
  }), [422], 'cheque sale bounce guard');
  await assertAll('cheque sale bounce guard moves nothing');
  await expectStatus(api(`/api/sale-invoices/${chequeSale.id}/reverse`, {
    method: 'POST', body: { reason: 'cheque bounced' },
  }), [200, 201], 'cheque sale reverse after bounce');
  await move('cheque sale reversed back', { bank: -9000 });

  const chequePurchase = await makePurchase(8008, { payment_method: 'cheque', account_id: bankId });
  await assertAll('pending cheque purchase moves nothing');
  await expectStatus(api(`/api/purchase-invoices/${chequePurchase.id}/cheque-status`, {
    method: 'POST', body: { status: 'cleared', account_id: bankId },
  }), [200], 'cheque purchase clear');
  await move('cheque purchase cleared', { bank: -8008 });
  await expectStatus(api(`/api/purchase-invoices/${chequePurchase.id}/cheque-status`, {
    method: 'POST', body: { status: 'bounced', account_id: bankId },
  }), [422], 'cheque purchase bounce guard');
  await assertAll('cheque purchase bounce guard moves nothing');
  await expectStatus(api(`/api/purchase-invoices/${chequePurchase.id}/reverse`, {
    method: 'POST', body: { reason: 'cheque bounced' },
  }), [200, 201], 'cheque purchase reverse after bounce');
  await move('cheque purchase reversed back', { bank: 8008 });

  let r = await expectStatus(api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: customerId, amount: 60.06, payment_date: DATE,
      payment_method: 'cheque', cheque_number: 'EXH-1', bank_name: 'TEST BANK',
      cheque_date: DATE, cheque_status: 'pending', account_id: bankId,
    },
  }), [201], 'cheque payment create');
  const paymentId = r.json.id || r.json.payment?.id;
  await assertAll('pending cheque payment moves nothing');
  await expectStatus(api(`/api/payments/${paymentId}/cheque-status`, {
    method: 'POST', body: { status: 'cleared', account_id: bankId },
  }), [200], 'cheque payment clear');
  await move('cheque payment cleared', { bank: 6006 });
  await expectStatus(api(`/api/payments/${paymentId}/cheque-status`, {
    method: 'POST', body: { status: 'bounced', account_id: bankId },
  }), [200], 'cheque payment bounce');
  await move('cheque payment bounced back', { bank: -6006 });

  await expectStatus(api('/api/accounts/transfer', {
    method: 'POST', body: { from_account_id: cashId, to_account_id: bankId, amount: 100.01, notes: 'EXH transfer' },
  }), [200], 'cash to bank transfer');
  await move('cash->bank transfer', { cash: -10001, bank: 10001 });
  await expectStatus(api('/api/accounts/transfer', {
    method: 'POST', body: { from_account_id: bankId, to_account_id: cashId, amount: 100.01, notes: 'EXH transfer back' },
  }), [200], 'bank to cash transfer');
  await move('bank->cash transfer', { cash: 10001, bank: -10001 });
  // Guards move nothing.
  await expectStatus(api('/api/accounts/transfer', {
    method: 'POST', body: { from_account_id: cashId, to_account_id: cashId, amount: 1 },
  }), [422], 'self transfer guard');
  await expectStatus(api('/api/accounts/transfer', {
    method: 'POST', body: { from_account_id: walletId, to_account_id: bankId, amount: 999999 },
  }), [422], 'insufficient transfer guard');
  await expectStatus(api(`/api/accounts/${bankId}/adjust`, {
    method: 'POST', body: { type: 'withdrawal', amount: 999999, reason: 'EXH guard' },
  }), [422], 'adjust overdraw guard');
  await assertAll('transfer/adjust guards move nothing');
  await expectStatus(api(`/api/accounts/${bankId}/adjust`, {
    method: 'POST', body: { type: 'withdrawal', amount: 0.01, reason: 'EXH one paisa' },
  }), [200], 'bank adjust withdrawal 0.01');
  await move('bank adjustment -0.01', { bank: -1 });
  await expectStatus(api(`/api/accounts/${bankId}/adjust`, {
    method: 'POST', body: { type: 'deposit', amount: 0.01, reason: 'EXH one paisa back' },
  }), [200], 'bank adjust deposit 0.01');
  await move('bank adjustment +0.01', { bank: 1 });
});

test('idempotency, concurrent cash movements, drawer in/out exact once', async () => {
  const key = `exh-sale-${Date.now()}`;
  const body = saleBody(1100);
  const first = await expectStatus(api('/api/sale-invoices', {
    method: 'POST', body, headers: { 'Idempotency-Key': key },
  }), [201], 'idempotent sale first');
  await move('idempotent sale first', { cash: 1100 });
  const replay = await expectStatus(api('/api/sale-invoices', {
    method: 'POST', body, headers: { 'Idempotency-Key': key },
  }), [200, 201], 'idempotent sale replay');
  assert.equal(replay.json.id, first.json.id, 'replay returns original sale');
  await assertAll('idempotent replay moves nothing');
  await expectStatus(api('/api/sale-invoices', {
    method: 'POST', body: saleBody(2200), headers: { 'Idempotency-Key': key },
  }), [409], 'idempotency mismatch');
  await assertAll('idempotency mismatch moves nothing');

  // Concurrent counter movements: two cash sales + drawer payout + expense.
  const results = await Promise.all([
    api('/api/sale-invoices', { method: 'POST', body: saleBody(1000) }),
    api('/api/sale-invoices', { method: 'POST', body: saleBody(2000) }),
    api('/api/cash-drawer/transaction', { method: 'POST', body: { type: 'cash_out', amount: 5.03, notes: 'EXH concurrent payout' } }),
    api('/api/expenses', {
      method: 'POST',
      body: { expense_category_id: categoryId, amount: 4.04, date: DATE, payment_method: 'cash', payee: 'EXH concurrent' },
    }),
  ]);
  for (const r of results) assert.ok([200, 201].includes(r.status), JSON.stringify(r.json).slice(0, 400));
  await move('concurrent sales/payout/expense net', { cash: 1000 + 2000 - 503 - 404 });

  await expectStatus(api('/api/cash-drawer/transaction', {
    method: 'POST', body: { type: 'cash_in', amount: 0.01, notes: 'EXH one paisa in' },
  }), [200], 'drawer cash in 0.01');
  await move('drawer cash in 0.01', { cash: 1 });
  await expectStatus(api('/api/cash-drawer/transaction', {
    method: 'POST', body: { type: 'cash_out', amount: 0.01, notes: 'EXH one paisa out' },
  }), [200], 'drawer cash out 0.01');
  await move('drawer cash out 0.01', { cash: -1 });
});

test('reconcile counted, close positive/negative variance, reopen aligns, final reconcile', async () => {
  let check = await expectStatus(api('/api/cash-drawer/reconciliation-check'), [200], 'reconciliation check');
  assert.equal(cents(check.json.difference), 0, JSON.stringify(check.json));
  assert.equal(cents(check.json.account_ledger_sum), expected.cash, 'ledger sum incl. drawer_skip rows');
  assert.equal(cents(check.json.account_balance_vs_ledger_diff), 0);
  assert.equal(check.json.needs_reconciliation, false);
  await assertAll('reconciliation check balanced');

  // Counted 12.34 more than books: reconcile deposits exactly that, then
  // the drawer view aligns its expected balance to the counted truth.
  const counted = expected.cash + 1234;
  let r = await expectStatus(api('/api/cash-drawer/reconcile', {
    method: 'POST', body: { counted_total: money(counted), note: 'EXH counted more' },
  }), [200], 'reconcile counted more');
  assert.equal(cents(r.json.adjustment_amount), 1234, JSON.stringify(r.json));
  expected.cash = counted;
  await assertAll('after reconcile counted +12.34');
  check = await expectStatus(api('/api/cash-drawer/reconciliation-check'), [200], 'reconciliation check after');
  assert.equal(cents(check.json.difference), 0, JSON.stringify(check.json));

  // Positive variance close: counted 0.01 over expected.
  const closeExpected = expected.cash;
  r = await expectStatus(api('/api/cash-drawer/close', {
    method: 'POST', body: { closing_balance_actual: money(closeExpected + 1), notes: 'EXH positive variance' },
  }), [200], 'drawer close positive variance');
  drawerOpen = false;
  expected.cash = closeExpected + 1;
  assert.equal(cents(r.json.summary.difference), 1, JSON.stringify(r.json.summary));
  await assertAll('close positive variance aligns cash');
  // Close again / payout with no session: guards, nothing moves.
  await expectStatus(api('/api/cash-drawer/close', {
    method: 'POST', body: { closing_balance_actual: money(expected.cash) },
  }), [422], 'double close guard');
  await expectStatus(api('/api/cash-drawer/transaction', {
    method: 'POST', body: { type: 'cash_out', amount: 1, notes: 'EXH no session' },
  }), [422], 'no-session payout guard');
  await assertAll('closed drawer guards move nothing');

  // No-session cash movement, then reopen at counted float aligns exactly.
  const noSessionSale = await makeSale(3000);
  assert.ok(noSessionSale.id);
  expected.cash += 3000;
  await assertAll('no-session cash sale');
  r = await expectStatus(api('/api/cash-drawer/open', {
    method: 'POST', body: { opening_balance: money(expected.cash), notes: 'EXH reopen' },
  }), [201], 'drawer reopen');
  drawerOpen = true;
  await assertAll('drawer reopen aligns');

  // Negative variance close: counted 10.01 under expected.
  const expectedBefore = expected.cash;
  r = await expectStatus(api('/api/cash-drawer/close', {
    method: 'POST', body: { closing_balance_actual: money(expectedBefore - 1001), notes: 'EXH negative variance' },
  }), [200], 'drawer close negative variance');
  drawerOpen = false;
  expected.cash = expectedBefore - 1001;
  assert.equal(cents(r.json.summary.difference), -1001, JSON.stringify(r.json.summary));
  await assertAll('close negative variance aligns cash');

  check = await expectStatus(api('/api/cash-drawer/reconciliation-check'), [200], 'final reconciliation check');
  assert.equal(cents(check.json.difference), 0, JSON.stringify(check.json));
  assert.equal(check.json.needs_reconciliation, false);
  const history = await expectStatus(api('/api/cash-drawer/history'), [200], 'drawer history');
  assert.ok(JSON.stringify(history.json).length > 2);
  await assertAll('final balances reconcile to paisa');
});

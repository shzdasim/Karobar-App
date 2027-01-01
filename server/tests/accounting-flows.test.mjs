// Severe accounting flows: non-cash returns move the named matching
// account (edit/delete reverse), split tender validation, cleared-cheque
// edit preservation (sale + purchase), duplicate allocation aggregation,
// pending cheque is not usable credit, insurance cheque pending/clear/
// reverse + patient shortfall receivable, zakat withdraw/reverse/cap/
// idempotency, advance-tax deposit account validation + idempotency,
// PO receive method/account/advance-tax validation, sale idempotency
// hash binds tender/account/credit. Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3521;
const DATE = '2026-12-17';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `acct-flows-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken;
let productId; let bankId; let cardId; let walletId; let cashId;
let seq = 0;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
const bal = (accountId) => Number(dbq(
  `SELECT current_balance FROM accounts WHERE id=${accountId};`));
function makeCustomer(label, atl = null) {
  seq += 1;
  const name = `TEST ACCT CUST ${label} ${seq}`;
  dbq(`INSERT INTO customers (name, phone) VALUES ('${name}','030077700${String(seq).padStart(2, '0')}');`);
  const id = Number(dbq(`SELECT id FROM customers WHERE name='${name}';`));
  if (atl) dbq(`UPDATE customers SET atl_status='${atl}' WHERE id=${id};`);
  return id;
}
function makeSupplier(label) {
  seq += 1;
  const name = `TEST ACCT SUP ${label} ${seq}`;
  dbq(`INSERT INTO suppliers (name, phone) VALUES ('${name}','030088800${String(seq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM suppliers WHERE name='${name}';`));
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
  const h = { Authorization: `Bearer ${adminToken}`, ...headers };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: resp.status, json, text };
}
const line = (qty, price = 100) => ({
  product_id: productId, pack_size: 10, quantity: qty, price, sub_total: qty * price,
});
function saleBody(customerId, items, extra = {}) {
  const total = items.reduce((s, i) => s + i.sub_total, 0);
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: DATE, payment_method: 'cash',
    gross_amount: total, total, total_receive: total, items, ...extra,
  };
}
async function makeSale(customerId, items, extra = {}) {
  const r = await api('/api/sale-invoices', { method: 'POST', body: saleBody(customerId, items, extra) });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}
const purchaseItem = (qty, unit = 50) => ({
  product_id: productId, pack_size: 10, pack_quantity: qty / 10, unit_quantity: qty,
  pack_purchase_price: unit * 10, unit_purchase_price: unit, sub_total: qty * unit,
  pack_sale_price: 1000, unit_sale_price: 100, margin: 50, avg_price: unit, quantity: qty,
});
async function makePurchase(supplierId, qty, extra = {}) {
  seq += 1;
  const total = qty * 50;
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, invoice_number: `ACCT-PI-${seq}`,
      invoice_amount: total, total_amount: total, total_paid: total,
      items: [purchaseItem(qty)], ...extra,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}
async function setSettings(body) {
  const r = await api('/api/settings', { method: 'POST', body });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST ACCT CAT');
       INSERT INTO brands (name) VALUES ('TEST ACCT BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST ACCT CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST ACCT BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('ACCT-A','TEST ACCT-A',10,100000,500,1000,50,100,${catId},${brandId},'ACCT-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='ACCT-A';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  dbq(`INSERT INTO accounts (name, type, opening_balance, current_balance, is_active, is_default)
       VALUES ('TEST BANK','bank',100000,100000,1,0),
              ('TEST CARD','card',50000,50000,1,0),
              ('TEST WALLET','mobile_wallet',50000,50000,1,0);`);
  bankId = Number(dbq("SELECT id FROM accounts WHERE name='TEST BANK';"));
  cardId = Number(dbq("SELECT id FROM accounts WHERE name='TEST CARD';"));
  walletId = Number(dbq("SELECT id FROM accounts WHERE name='TEST WALLET';"));
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(loginJson));
  adminToken = loginJson.token;
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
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

test('non-cash returns move named matching account; edit/delete reverse', async () => {
  const cust = makeCustomer('RET');
  const sale = await makeSale(cust, [line(10)]);
  const bank0 = bal(bankId);
  // No account named -> 422, nothing moves.
  const noAcct = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: cust, sale_invoice_id: sale.id, date: DATE,
      settlement_mode: 'cash_refund', payment_method: 'bank_transfer',
      items: [{ product_id: productId, unit_return_quantity: 2, unit_sale_price: 100 }],
    },
  });
  assert.equal(noAcct.status, 422, JSON.stringify(noAcct.json).slice(0, 300));
  // Wrong-type account (wallet for bank_transfer) -> 422.
  const wrongType = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: cust, sale_invoice_id: sale.id, date: DATE,
      settlement_mode: 'cash_refund', payment_method: 'bank_transfer', account_id: walletId,
      items: [{ product_id: productId, unit_return_quantity: 2, unit_sale_price: 100 }],
    },
  });
  assert.equal(wrongType.status, 422, JSON.stringify(wrongType.json).slice(0, 300));
  assert.equal(bal(bankId), bank0);
  // Named bank account: refund withdraws it.
  const ret = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: cust, sale_invoice_id: sale.id, date: DATE,
      settlement_mode: 'cash_refund', payment_method: 'bank_transfer', account_id: bankId,
      items: [{ product_id: productId, unit_return_quantity: 2, unit_sale_price: 100 }],
    },
  });
  assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 400));
  assert.equal(bal(bankId), bank0 - 200);
  // Edit to 3 units: reversal + new movement net -300.
  const edit = await api(`/api/sale-returns/${ret.json.id}`, {
    method: 'PUT',
    body: {
      customer_id: cust, sale_invoice_id: sale.id, date: DATE,
      posted_number: ret.json.posted_number,
      settlement_mode: 'cash_refund', payment_method: 'bank_transfer', account_id: bankId,
      items: [{ product_id: productId, unit_return_quantity: 3, unit_sale_price: 100 }],
    },
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.json).slice(0, 400));
  assert.equal(bal(bankId), bank0 - 300);
  // Delete reverses fully.
  const del = await api(`/api/sale-returns/${ret.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.json).slice(0, 300));
  assert.equal(bal(bankId), bank0);

  // Purchase return via wallet deposits the named wallet; delete reverses.
  const sup = makeSupplier('RET');
  const pi = await makePurchase(sup, 10);
  const wallet0 = bal(walletId);
  const pret = await api('/api/purchase-returns', {
    method: 'POST',
    body: {
      supplier_id: sup, purchase_invoice_id: pi.id, date: DATE,
      settlement_mode: 'cash_refund', payment_method: 'mobile_wallet', account_id: walletId,
      items: [{
        product_id: productId, pack_size: 10, return_pack_quantity: 0.2,
        return_unit_quantity: 2, pack_purchase_price: 500, unit_purchase_price: 50,
      }],
    },
  });
  assert.equal(pret.status, 201, JSON.stringify(pret.json).slice(0, 400));
  assert.equal(bal(walletId), wallet0 + 100);
  const pdel = await api(`/api/purchase-returns/${pret.json.id}`, { method: 'DELETE' });
  assert.equal(pdel.status, 204, JSON.stringify(pdel.json).slice(0, 300));
  assert.equal(bal(walletId), wallet0);
});

test('split tender: positive/allowed/sum validated; valid split moves legs', async () => {
  const cust = makeCustomer('SPLIT');
  const bad = async (split, extra = {}) => {
    const r = await api('/api/sale-invoices', {
      method: 'POST',
      body: saleBody(cust, [line(10)], { split_payments: split, ...extra }),
    });
    assert.equal(r.status, 422, JSON.stringify(r.json).slice(0, 300));
  };
  await bad([{ payment_method: 'cash', amount: 1100 }, { payment_method: 'card', account_id: cardId, amount: -100 }]);
  await bad([{ payment_method: 'cheque', account_id: bankId, amount: 1000 }]);
  await bad([{ payment_method: 'bitcoin', amount: 1000 }]);
  await bad([{ payment_method: 'cash', amount: 400 }, { payment_method: 'card', account_id: cardId, amount: 500 }],
    { total_receive: 1000 }); // sum != received
  await bad([{ payment_method: 'cash', amount: 600 }, { payment_method: 'card', account_id: cardId, amount: 600 }],
    { total_receive: 1200 }); // sum > bill
  const cash0 = bal(cashId); const card0 = bal(cardId);
  const ok = await makeSale(cust, [line(10)], {
    split_payments: [
      { payment_method: 'cash', amount: 400 },
      { payment_method: 'card', account_id: cardId, amount: 600 },
    ],
    total_receive: 1000,
  });
  assert.ok(ok.id);
  assert.equal(bal(cashId), cash0 + 400);
  assert.equal(bal(cardId), card0 + 600);
});

test('sale idempotency hash binds split account and store credit', async () => {
  const cust = makeCustomer('IDEM');
  const body = saleBody(cust, [line(10)], {
    idempotency_key: 'acct-idem-split-1',
    split_payments: [
      { payment_method: 'cash', amount: 400 },
      { payment_method: 'card', account_id: cardId, amount: 600 },
    ],
    total_receive: 1000,
  });
  const first = await api('/api/sale-invoices', { method: 'POST', body });
  assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 300));
  const replay = await api('/api/sale-invoices', { method: 'POST', body });
  assert.equal(replay.status, 200, JSON.stringify(replay.json).slice(0, 300));
  assert.equal(replay.json.id, first.json.id);
  const diffAccount = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      ...body,
      split_payments: [
        { payment_method: 'cash', amount: 400 },
        { payment_method: 'bank_transfer', account_id: bankId, amount: 600 },
      ],
    },
  });
  assert.equal(diffAccount.status, 409, JSON.stringify(diffAccount.json).slice(0, 300));

  // Store credit: same key, different apply_credit_amount -> 409.
  const cust2 = makeCustomer('IDEMCREDIT');
  const pay = await api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: cust2, amount: 100, payment_date: DATE,
      payment_method: 'cash',
    },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json).slice(0, 300));
  const creditBody = saleBody(cust2, [line(10)], {
    idempotency_key: 'acct-idem-credit-1', total_receive: 900, apply_credit_amount: 100,
  });
  const cFirst = await api('/api/sale-invoices', { method: 'POST', body: creditBody });
  assert.equal(cFirst.status, 201, JSON.stringify(cFirst.json).slice(0, 300));
  const cDiff = await api('/api/sale-invoices', {
    method: 'POST',
    body: { ...creditBody, total_receive: 1000, apply_credit_amount: 0 },
  });
  assert.equal(cDiff.status, 409, JSON.stringify(cDiff.json).slice(0, 300));
});

test('cleared cheque sale/purchase: unchanged edit preserves cleared money', async () => {
  const cust = makeCustomer('CHQSALE');
  const bank0 = bal(bankId);
  const sale = await makeSale(cust, [line(10)], {
    payment_method: 'cheque', account_id: bankId,
  });
  assert.equal(bal(bankId), bank0, 'pending cheque moves nothing');
  const clear = await api(`/api/sale-invoices/${sale.id}/cheque-status`, {
    method: 'POST', body: { status: 'cleared', account_id: bankId },
  });
  assert.equal(clear.status, 200, JSON.stringify(clear.json).slice(0, 300));
  assert.equal(bal(bankId), bank0 + 1000);
  const putBody = {
    posted_number: sale.posted_number, customer_id: cust, date: DATE,
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    payment_method: 'cheque', account_id: bankId,
    gross_amount: 1000, total: 1000, total_receive: 1000, items: [line(10)],
  };
  const edit = await api(`/api/sale-invoices/${sale.id}`, { method: 'PUT', body: putBody });
  assert.equal(edit.status, 200, JSON.stringify(edit.json).slice(0, 400));
  assert.equal(bal(bankId), bank0 + 1000, 'unchanged edit must not refund cleared cheque');
  const reclear = await api(`/api/sale-invoices/${sale.id}/cheque-status`, {
    method: 'POST', body: { status: 'cleared', account_id: bankId },
  });
  assert.equal(reclear.status, 422, 'already cleared');
  // Amount edit adjusts by the difference only.
  const edit2 = await api(`/api/sale-invoices/${sale.id}`, {
    method: 'PUT',
    body: { ...putBody, gross_amount: 900, total: 900, total_receive: 900, items: [line(9)] },
  });
  assert.equal(edit2.status, 200, JSON.stringify(edit2.json).slice(0, 400));
  assert.equal(bal(bankId), bank0 + 900);

  const sup = makeSupplier('CHQPI');
  const bank1 = bal(bankId);
  const pi = await makePurchase(sup, 10, { payment_method: 'cheque', account_id: bankId });
  assert.equal(bal(bankId), bank1, 'pending PI cheque moves nothing');
  const pclear = await api(`/api/purchase-invoices/${pi.id}/cheque-status`, {
    method: 'POST', body: { status: 'cleared', account_id: bankId },
  });
  assert.equal(pclear.status, 200, JSON.stringify(pclear.json).slice(0, 300));
  assert.equal(bal(bankId), bank1 - 500);
  seq += 1;
  const pedit = await api(`/api/purchase-invoices/${pi.id}`, {
    method: 'PUT',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cheque',
      account_id: bankId, posted_date: DATE,
      invoice_number: dbq(`SELECT invoice_number FROM purchase_invoices WHERE id=${pi.id};`),
      invoice_amount: 500, total_amount: 500, total_paid: 500,
      items: [purchaseItem(10)],
    },
  });
  assert.equal(pedit.status, 200, JSON.stringify(pedit.json).slice(0, 400));
  assert.equal(bal(bankId), bank1 - 500, 'unchanged PI edit must not refund cleared cheque');
});

test('duplicate allocations aggregate; pending cheque is not usable credit', async () => {
  const cust = makeCustomer('ALLOC');
  const sale = await makeSale(cust, [line(10)], {
    invoice_type: 'credit', total_receive: 0,
  });
  const pay = await api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: cust, amount: 120, payment_date: DATE,
      payment_method: 'cash',
      allocations: [
        { invoice_id: sale.id, amount: 60 },
        { invoice_id: sale.id, amount: 60 },
      ],
    },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale.id};`)), 120);
  assert.equal(Number(dbq(
    `SELECT COUNT(*) FROM payment_allocations WHERE invoice_id=${sale.id};`)), 1);
  // Duplicates that together exceed the due are rejected as one sum.
  const over = await api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: cust, amount: 1000, payment_date: DATE,
      payment_method: 'cash',
      allocations: [
        { invoice_id: sale.id, amount: 500 },
        { invoice_id: sale.id, amount: 500 },
      ],
    },
  });
  assert.equal(over.status, 422, JSON.stringify(over.json).slice(0, 300));

  // Pending cheque unapplied amount cannot fund another invoice.
  const cust2 = makeCustomer('PENDCHQ');
  const sale2 = await makeSale(cust2, [line(10)], {
    invoice_type: 'credit', total_receive: 0,
  });
  const chq = await api('/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: cust2, amount: 500, payment_date: DATE,
      payment_method: 'cheque', cheque_number: 'CHQ-1', bank_name: 'TEST BANK',
      cheque_date: '2027-01-15', cheque_status: 'pending', account_id: bankId,
    },
  });
  assert.equal(chq.status, 201, JSON.stringify(chq.json).slice(0, 400));
  const chqId = chq.json.payment?.id || chq.json.id;
  const apply = await api('/api/payments/apply-credits', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: cust2,
      allocations: [{ invoice_id: sale2.id, amount: 100 }],
    },
  });
  assert.equal(apply.status, 422, JSON.stringify(apply.json).slice(0, 300));
  const allocate = await api(`/api/payments/${chqId}/allocate`, {
    method: 'POST', body: { allocations: [{ invoice_id: sale2.id, amount: 100 }] },
  });
  assert.equal(allocate.status, 422, JSON.stringify(allocate.json).slice(0, 300));
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale2.id};`)), 0);
  // After clearance the credit is usable.
  const clear = await api(`/api/payments/${chqId}/cheque-status`, {
    method: 'POST', body: { status: 'cleared', account_id: bankId },
  });
  assert.equal(clear.status, 200, JSON.stringify(clear.json).slice(0, 300));
  const apply2 = await api('/api/payments/apply-credits', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: cust2,
      allocations: [
        { invoice_id: sale2.id, amount: 60 },
        { invoice_id: sale2.id, amount: 40 },
      ],
    },
  });
  assert.equal(apply2.status, 200, JSON.stringify(apply2.json).slice(0, 300));
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale2.id};`)), 100);
});

test('insurance: shortfall patient receivable; cheque pending/clear/reverse', async () => {
  await setSettings({ insurance_enabled: 1 });
  const payer = await api('/api/insurance/payers', {
    method: 'POST', body: { name: 'TEST ACCT PAYER', type: 'tpa' },
  });
  assert.equal(payer.status, 201, JSON.stringify(payer.json).slice(0, 300));
  const cust = makeCustomer('INS');
  const policy = await api(`/api/insurance/customers/${cust}/policies`, {
    method: 'POST',
    body: {
      payer_id: payer.json.data.id, member_no: 'M-ACCT-1', plan_name: 'Gold',
      copay_percent: 20, valid_from: '2020-01-01', valid_to: '2030-12-31',
    },
  });
  assert.equal(policy.status, 201, JSON.stringify(policy.json).slice(0, 300));
  const sale = await makeSale(cust, [line(10)], {
    insurance_policy_id: policy.json.data.id, total_receive: 200,
  });
  const claimId = Number(dbq(
    `SELECT id FROM insurance_claims WHERE sale_invoice_id=${sale.id};`));
  assert.equal(Number(dbq(`SELECT claim_amount FROM insurance_claims WHERE id=${claimId};`)), 800);
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale.id};`)), 1000);
  const submit = await api(`/api/insurance/claims/${claimId}/transition`, {
    method: 'POST', body: { to: 'submitted' },
  });
  assert.equal(submit.status, 200, JSON.stringify(submit.json).slice(0, 300));
  const approve = await api(`/api/insurance/claims/${claimId}/transition`, {
    method: 'POST', body: { to: 'approved', approved_amount: 600 },
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.json).slice(0, 300));
  // Shortfall 200 is patient receivable: total_receive backs it out and
  // the customer ledger shows the balance.
  assert.equal(Number(dbq(`SELECT patient_shortfall_amount FROM insurance_claims WHERE id=${claimId};`)), 200);
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale.id};`)), 800);
  assert.equal(Number(dbq(
    `SELECT balance_remaining FROM customer_ledgers WHERE sale_invoice_id=${sale.id} AND entry_type='invoice';`)), 200);
  // Unchanged sale edit preserves the shortfall (not back to 1000).
  const edit = await api(`/api/sale-invoices/${sale.id}`, {
    method: 'PUT',
    body: {
      posted_number: sale.posted_number, customer_id: cust, date: DATE,
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
      payment_method: 'cash', gross_amount: 1000, total: 1000, total_receive: 200,
      insurance_policy_id: policy.json.data.id, items: [line(10)],
    },
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale.id};`)), 800);

  const bank0 = bal(bankId);
  const chqPay = await api(`/api/insurance/claims/${claimId}/payments`, {
    method: 'POST',
    body: {
      amount: 600, payment_method: 'cheque', account_id: bankId,
      payment_date: DATE, reference: 'INS-CHQ-1', idempotency_key: 'acct-ins-chq-1',
    },
  });
  assert.equal(chqPay.status, 201, JSON.stringify(chqPay.json).slice(0, 400));
  assert.equal(chqPay.json.payment.cheque_status, 'pending');
  assert.equal(Number(dbq(`SELECT paid_amount FROM insurance_claims WHERE id=${claimId};`)), 0);
  assert.equal(dbq(`SELECT status FROM insurance_claims WHERE id=${claimId};`), 'approved');
  assert.equal(bal(bankId), bank0, 'pending insurance cheque deposits nothing');
  // Pending cheque reserves the outstanding amount.
  const overPay = await api(`/api/insurance/claims/${claimId}/payments`, {
    method: 'POST',
    body: { amount: 1, payment_method: 'cash', payment_date: DATE },
  });
  assert.equal(overPay.status, 422, JSON.stringify(overPay.json).slice(0, 300));
  const paymentId = chqPay.json.payment.id;
  const clear = await api(
    `/api/insurance/claims/${claimId}/payments/${paymentId}/cheque-status`,
    { method: 'POST', body: { status: 'cleared', account_id: bankId } });
  assert.equal(clear.status, 200, JSON.stringify(clear.json).slice(0, 400));
  assert.equal(bal(bankId), bank0 + 600);
  assert.equal(Number(dbq(`SELECT paid_amount FROM insurance_claims WHERE id=${claimId};`)), 600);
  assert.equal(dbq(`SELECT status FROM insurance_claims WHERE id=${claimId};`), 'paid');
  const reclear = await api(
    `/api/insurance/claims/${claimId}/payments/${paymentId}/cheque-status`,
    { method: 'POST', body: { status: 'cleared', account_id: bankId } });
  assert.equal(reclear.status, 200);
  assert.equal(bal(bankId), bank0 + 600, 're-clear is idempotent');
  // Reverse the cleared cheque: money back out, claim reopens.
  const reverse = await api(
    `/api/insurance/claims/${claimId}/payments/${paymentId}/cheque-status`,
    { method: 'POST', body: { status: 'reversed' } });
  assert.equal(reverse.status, 200, JSON.stringify(reverse.json).slice(0, 400));
  assert.equal(bal(bankId), bank0);
  assert.equal(Number(dbq(`SELECT paid_amount FROM insurance_claims WHERE id=${claimId};`)), 0);
  assert.equal(dbq(`SELECT status FROM insurance_claims WHERE id=${claimId};`), 'approved');
  // A fresh pending cheque that bounces settles nothing.
  const chq2 = await api(`/api/insurance/claims/${claimId}/payments`, {
    method: 'POST',
    body: {
      amount: 600, payment_method: 'cheque', account_id: bankId,
      payment_date: DATE, reference: 'INS-CHQ-2',
    },
  });
  assert.equal(chq2.status, 201, JSON.stringify(chq2.json).slice(0, 300));
  const bounce = await api(
    `/api/insurance/claims/${claimId}/payments/${chq2.json.payment.id}/cheque-status`,
    { method: 'POST', body: { status: 'bounced' } });
  assert.equal(bounce.status, 200, JSON.stringify(bounce.json).slice(0, 300));
  assert.equal(bal(bankId), bank0);
  assert.equal(Number(dbq(`SELECT paid_amount FROM insurance_claims WHERE id=${claimId};`)), 0);
  // Settled payment still works after the bounce released the reserve.
  const settled = await api(`/api/insurance/claims/${claimId}/payments`, {
    method: 'POST',
    body: { amount: 600, payment_method: 'bank_transfer', account_id: bankId, payment_date: DATE },
  });
  assert.equal(settled.status, 201, JSON.stringify(settled.json).slice(0, 300));
  assert.equal(bal(bankId), bank0 + 600);
  assert.equal(dbq(`SELECT status FROM insurance_claims WHERE id=${claimId};`), 'paid');
});

test('PO receive: method/account validation + advance tax reuse', async () => {
  await setSettings({
    advance_tax_enabled: 1, advance_tax_shop_atl: 1,
    advance_tax_atl_rate: 0.5, advance_tax_non_atl_rate: 2.5,
    advance_tax_wholesale_mode: 'charge', advance_tax_purchase_record: 1,
  });
  const sup = makeSupplier('PO');
  const po = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: sup, date: DATE, expected_received_date: DATE,
      items: [{
        product_id: productId, pack_size: 10, ordered_quantity: 20,
        unit_purchase_price: 50, item_discount_percentage: 0, unit_bonus: 0,
      }],
    },
  });
  assert.equal(po.status, 201, JSON.stringify(po.json).slice(0, 400));
  const poId = po.json.id;
  const receiveItems = [{ product_id: productId, unit_quantity: 20, unit_bonus: 0 }];
  const badMethod = await api(`/api/purchase-orders/${poId}/receive`, {
    method: 'POST', body: { items: receiveItems, payment_method: 'bitcoin' },
  });
  assert.equal(badMethod.status, 422, JSON.stringify(badMethod.json).slice(0, 300));
  const noAccount = await api(`/api/purchase-orders/${poId}/receive`, {
    method: 'POST', body: { items: receiveItems, payment_method: 'bank_transfer' },
  });
  assert.equal(noAccount.status, 422, JSON.stringify(noAccount.json).slice(0, 300));
  const wrongAccount = await api(`/api/purchase-orders/${poId}/receive`, {
    method: 'POST',
    body: { items: receiveItems, payment_method: 'bank_transfer', account_id: cashId },
  });
  assert.equal(wrongAccount.status, 422, JSON.stringify(wrongAccount.json).slice(0, 300));
  const bank0 = bal(bankId);
  const receiptKey = '123e4567-e89b-12d3-a456-426614174000';
  const receiveBody = {
    items: receiveItems, payment_method: 'bank_transfer', account_id: bankId,
    receipt_key: receiptKey, posted_date: DATE, advance_tax_amount: 10,
  };
  const received = await api(`/api/purchase-orders/${poId}/receive`, {
    method: 'POST', body: receiveBody,
  });
  assert.equal(received.status, 200, JSON.stringify(received.json).slice(0, 500));
  const piId = received.json.purchase_invoice.id;
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${piId};`)), 1010);
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM purchase_invoices WHERE id=${piId};`)), 10);
  assert.equal(bal(bankId), bank0 - 1010);
  assert.equal(Number(dbq(
    `SELECT COALESCE(SUM(amount),0) FROM advance_tax_entries
      WHERE invoice_type='purchase_invoice' AND invoice_id=${piId} AND direction='paid';`)), 10);
  const replay = await api(`/api/purchase-orders/${poId}/receive`, {
    method: 'POST', body: receiveBody,
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.json).slice(0, 300));
  assert.equal(bal(bankId), bank0 - 1010, 'replay moves nothing again');
  const diffMethod = await api(`/api/purchase-orders/${poId}/receive`, {
    method: 'POST', body: { ...receiveBody, payment_method: 'cash', account_id: undefined },
  });
  assert.equal(diffMethod.status, 409, JSON.stringify(diffMethod.json).slice(0, 300));
});

test('advance tax deposit: account validation + idempotency', async () => {
  const cust = makeCustomer('ADV', 'atl');
  const sale = await makeSale(cust, [line(100, 80)], {
    sale_type: 'wholesale', total: 8040, total_receive: 8040, gross_amount: 8000,
  });
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM sale_invoices WHERE id=${sale.id};`)), 40);
  const bank0 = bal(bankId); const cash0 = bal(cashId);
  const badAccount = await api('/api/advance-tax/deposits', {
    method: 'POST',
    body: { amount: 40, deposit_date: DATE, account_id: 999999, challan_no: 'CH-1' },
  });
  assert.equal(badAccount.status, 422, JSON.stringify(badAccount.json).slice(0, 300));
  assert.equal(bal(bankId), bank0);
  assert.equal(bal(cashId), cash0, 'bad account must not fall back to drawer');
  const depBody = {
    amount: 40, deposit_date: DATE, account_id: bankId,
    challan_no: 'CH-1', idempotency_key: 'acct-adv-dep-1',
  };
  const dep = await api('/api/advance-tax/deposits', { method: 'POST', body: depBody });
  assert.equal(dep.status, 201, JSON.stringify(dep.json).slice(0, 400));
  assert.equal(bal(bankId), bank0 - 40);
  const replay = await api('/api/advance-tax/deposits', { method: 'POST', body: depBody });
  assert.equal(replay.status, 200, JSON.stringify(replay.json).slice(0, 300));
  assert.equal(replay.json.data.id, dep.json.data.id);
  assert.equal(bal(bankId), bank0 - 40, 'replay withdraws nothing again');
  const mismatch = await api('/api/advance-tax/deposits', {
    method: 'POST', body: { ...depBody, amount: 39 },
  });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json).slice(0, 300));
});

test('zakat payment: withdraw, cap at due, idempotency, delete reverses', async () => {
  await setSettings({
    zakat_enabled: 1, zakat_valuation_basis: 'retail', zakat_nisab_basis: 'silver',
    zakat_silver_price_per_tola: 100, zakat_gold_price_per_tola: 300000,
    zakat_metal_price_date: DATE, zakat_doubtful_percent: 0,
    zakat_liabilities_mode: 'due_12m', zakat_include_advance_tax: 0,
    zakat_anniversary_type: 'hijri', zakat_anniversary_date: DATE,
  });
  const snap = await api('/api/zakat/snapshots', {
    method: 'POST', body: { snapshot_date: DATE },
  });
  assert.equal(snap.status, 201, JSON.stringify(snap.json).slice(0, 400));
  const snapId = snap.json.data.id;
  const fin = await api(`/api/zakat/snapshots/${snapId}/finalise`, { method: 'POST', body: {} });
  assert.equal(fin.status, 200, JSON.stringify(fin.json).slice(0, 300));
  const due = Number(dbq(`SELECT zakat_due FROM zakat_snapshots WHERE id=${snapId};`));
  assert.ok(due > 2000, `zakat due ${due}`);
  const overCap = await api(`/api/zakat/snapshots/${snapId}/payments`, {
    method: 'POST',
    body: { amount: due + 1, payment_date: DATE, method: 'cash', recipient: 'TEST' },
  });
  assert.equal(overCap.status, 422, JSON.stringify(overCap.json).slice(0, 300));
  const bankNoAcct = await api(`/api/zakat/snapshots/${snapId}/payments`, {
    method: 'POST',
    body: { amount: 100, payment_date: DATE, method: 'bank', recipient: 'TEST' },
  });
  assert.equal(bankNoAcct.status, 422, JSON.stringify(bankNoAcct.json).slice(0, 300));
  const cash0 = bal(cashId);
  const payBody = {
    amount: 1000, payment_date: DATE, method: 'cash', recipient: 'TEST RECIPIENT',
    idempotency_key: 'acct-zakat-pay-1',
  };
  const pay = await api(`/api/zakat/snapshots/${snapId}/payments`, {
    method: 'POST', body: payBody,
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json).slice(0, 400));
  assert.equal(bal(cashId), cash0 - 1000);
  const replay = await api(`/api/zakat/snapshots/${snapId}/payments`, {
    method: 'POST', body: payBody,
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.json).slice(0, 300));
  assert.equal(replay.json.data.payment_id, pay.json.data.payment_id);
  assert.equal(bal(cashId), cash0 - 1000, 'replay withdraws nothing again');
  const mismatch = await api(`/api/zakat/snapshots/${snapId}/payments`, {
    method: 'POST', body: { ...payBody, amount: 1001 },
  });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json).slice(0, 300));
  const bank0 = bal(bankId);
  const bankPay = await api(`/api/zakat/snapshots/${snapId}/payments`, {
    method: 'POST',
    body: {
      amount: 500, payment_date: DATE, method: 'bank',
      account_id: bankId, recipient: 'TEST RECIPIENT',
    },
  });
  assert.equal(bankPay.status, 201, JSON.stringify(bankPay.json).slice(0, 400));
  assert.equal(bal(bankId), bank0 - 500);
  const delBank = await api(
    `/api/zakat/snapshots/${snapId}/payments/${bankPay.json.data.payment_id}`,
    { method: 'DELETE' });
  assert.equal(delBank.status, 200, JSON.stringify(delBank.json).slice(0, 300));
  assert.equal(bal(bankId), bank0, 'delete deposits the zakat payment back');
  const delCash = await api(
    `/api/zakat/snapshots/${snapId}/payments/${pay.json.data.payment_id}`,
    { method: 'DELETE' });
  assert.equal(delCash.status, 200, JSON.stringify(delCash.json).slice(0, 300));
  assert.equal(bal(cashId), cash0);
});

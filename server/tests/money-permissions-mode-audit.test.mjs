// Money / permissions / mode audit (2026-12-14): ONE exact sample run
// through purchase -> supplier payment -> retail sale (loyalty redeem)
// -> wholesale credit sale (advance tax 236H) -> customer payment ->
// insurance sale + claim payment -> sale return (loyalty restore) ->
// purchase return -> advance-tax deposit -> drawer close -> zakat.
// Every surface must agree to the paisa: cash account, drawer,
// customer/supplier ledgers, trial balance, balance sheet, cash flow,
// net-profit, loyalty liability, insurance outstanding, advance-tax
// summary and the zakat snapshot. Then channel modes (retail-only /
// wholesale-only) and a retail-only cashier permission matrix.
// Disposable DB only; all parties are TEST rows.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3473;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `money-audit-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const DATE = '2026-12-14';
let server; let agent; let adminToken; let cashierToken;
let productId; let walkInId; let custA; let custB; let custC; let supplierId;
let purchaseId; let retailSaleId; let wholesaleSaleId; let payerId;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
const cash = () => Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
const stock = () => Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`));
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
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: resp.status, json, text };
}
async function login(email) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password: 'password' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
async function settings(body) {
  const r = await api(adminToken, '/api/settings', { method: 'POST', body });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  return r;
}
const line = (qty, price) => ({
  product_id: productId, pack_size: 10, quantity: qty, price, sub_total: qty * price,
});
function saleBody(customerId, saleType, items, extra = {}) {
  const gross = items.reduce((s, i) => s + i.sub_total, 0);
  return {
    invoice_type: 'debit', sale_type: saleType, wholesale_type: 'unit',
    customer_id: customerId, date: DATE, payment_method: 'cash',
    gross_amount: gross, total: gross, total_receive: gross, items, ...extra,
  };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST AUDIT CAT');
       INSERT INTO brands (name) VALUES ('TEST AUDIT BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');
       INSERT INTO customers (name, phone, customer_type) VALUES ('TEST AUDIT RETAIL','03001110001','retail');
       INSERT INTO customers (name, phone, customer_type, atl_status, tax_number)
         VALUES ('TEST AUDIT WHOLESALE','03001110002','wholesale','atl','35202-0000001-1');
       INSERT INTO customers (name, phone, customer_type) VALUES ('TEST AUDIT INSURED','03001110003','retail');
       INSERT INTO suppliers (name, phone, atl_status, tax_number)
         VALUES ('TEST AUDIT SUPPLIER','03002220001','atl','35202-0000002-1');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST AUDIT CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST AUDIT BRAND';"));
  walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  custA = Number(dbq("SELECT id FROM customers WHERE name='TEST AUDIT RETAIL';"));
  custB = Number(dbq("SELECT id FROM customers WHERE name='TEST AUDIT WHOLESALE';"));
  custC = Number(dbq("SELECT id FROM customers WHERE name='TEST AUDIT INSURED';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST AUDIT SUPPLIER';"));
  // Stock starts at ZERO: every unit below arrives on the purchase.
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('AUD-A','TEST AUDIT-A',10,0,500,1000,50,100,800,80,${catId},${brandId},'AUD-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='AUD-A';"));
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  // Retail-only cashier: sell retail + see the drawer, nothing else.
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST AUDIT CASHIER','audit-cashier@karobar.test','${adminHash}','active');
       INSERT INTO roles (name, guard_name) VALUES ('Audit Retail Cashier','sanctum');`);
  const uid = Number(dbq("SELECT id FROM users WHERE email='audit-cashier@karobar.test';"));
  const roleId = Number(dbq("SELECT id FROM roles WHERE name='Audit Retail Cashier';"));
  dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id) VALUES (${roleId}, 'AppModelsUser', ${uid});
       INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
         SELECT id, ${roleId} FROM permissions
         WHERE name IN ('sale-invoice.create','sale-invoice.view','sale-invoice.retail','customer.view','cash-drawer.view');`);
  adminToken = await login('admin@example.com');
  cashierToken = await login('audit-cashier@karobar.test');
  await settings({
    sale_system: 'retail_wholesale',
    loyalty_enabled: 1, loyalty_earn_rs_per_point: 100, loyalty_point_value: 1,
    loyalty_min_redeem_points: 100, loyalty_max_redeem_percent: 50,
    insurance_enabled: 1,
    advance_tax_enabled: 1, advance_tax_shop_atl: 1,
    advance_tax_atl_rate: 0.5, advance_tax_non_atl_rate: 2.5,
    advance_tax_wholesale_mode: 'charge', advance_tax_purchase_record: 1,
  });
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  // Loyalty float for customer A.
  const grant = await api(adminToken, `/api/loyalty/customers/${custA}/adjust`, {
    method: 'POST', body: { points: 500, reason: 'Audit grant' },
  });
  assert.equal(grant.status, 201, JSON.stringify(grant.json));
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('sample: purchase, payments, retail/loyalty, wholesale/advance-tax, insurance, returns, deposit', async () => {
  // 1) Credit purchase 200 @ 50 = 10,000 goods + 0.5% advance tax 50
  //    = 10,050 payable, nothing paid. Stock 0 -> 200, cash unmoved.
  const pi = await api(adminToken, '/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierId, invoice_type: 'credit', payment_method: 'cash',
      posted_date: DATE, invoice_number: 'AUD-PI-1',
      invoice_amount: 10000, total_amount: 10050, total_paid: 0,
      items: [{
        product_id: productId, pack_size: 10, pack_quantity: 20, unit_quantity: 200,
        pack_purchase_price: 500, unit_purchase_price: 50, sub_total: 10000,
        pack_sale_price: 1000, unit_sale_price: 100, margin: 50, avg_price: 50, quantity: 200,
      }],
    },
  });
  assert.equal(pi.status, 201, JSON.stringify(pi.json).slice(0, 400));
  purchaseId = pi.json.id;
  assert.equal(cash(), 100000);
  assert.equal(stock(), 200);

  // 2) Supplier payment 4,050 allocated: cash 95,950, payable 6,000.
  const sp = await api(adminToken, '/api/payments', {
    method: 'POST',
    body: {
      party_type: 'supplier', party_id: supplierId, amount: 4050,
      payment_date: DATE, payment_method: 'cash',
      allocations: [{ invoice_id: purchaseId, amount: 4050 }],
    },
  });
  assert.equal(sp.status, 201, JSON.stringify(sp.json).slice(0, 400));
  assert.equal(cash(), 95950);

  // 3) Retail sale A: 20 @ 100 = 2,000; redeem 200 pts (=200), cash
  //    1,800; earn 20. Points 500-200+20=320. Cash 97,750, stock 180.
  const retail = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(custA, 'retail', [line(20, 100)], { total_receive: 1800, loyalty_redeem_points: 200 }),
  });
  assert.equal(retail.status, 201, JSON.stringify(retail.json).slice(0, 400));
  retailSaleId = retail.json.id;
  assert.match(retail.json.posted_number, /^SI-\d{6}$/);
  assert.equal(retail.json.loyalty_points_earned, 20);
  assert.equal(cash(), 97750);
  assert.equal(stock(), 180);

  // 4) Wholesale credit sale B: 50 @ 80 = 4,000 + 0.5% tax 20 = 4,020
  //    receivable, no cash. Earn 40. Stock 130.
  const ws = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(custB, 'wholesale', [line(50, 80)], {
      invoice_type: 'credit', total: 4020, total_receive: 0,
    }),
  });
  assert.equal(ws.status, 201, JSON.stringify(ws.json).slice(0, 400));
  wholesaleSaleId = ws.json.id;
  assert.match(ws.json.posted_number, /^WS-\d{6}$/);
  assert.equal(ws.json.advance_tax.amount, 20);
  assert.equal(cash(), 97750);
  assert.equal(stock(), 130);

  // 5) Customer payment B 2,020 allocated: cash 99,770, due 2,000.
  const cp = await api(adminToken, '/api/payments', {
    method: 'POST',
    body: {
      party_type: 'customer', party_id: custB, amount: 2020,
      payment_date: DATE, payment_method: 'cash',
      allocations: [{ invoice_id: wholesaleSaleId, amount: 2020 }],
    },
  });
  assert.equal(cp.status, 201, JSON.stringify(cp.json).slice(0, 400));
  assert.equal(cash(), 99770);

  // 6) Insurance sale C: 10 @ 100 = 1,000, 20% co-pay -> patient 200
  //    cash, insurer claim 800. Earn 10. Cash 99,970, stock 120.
  const payer = await api(adminToken, '/api/insurance/payers', {
    method: 'POST', body: { name: 'TEST AUDIT PAYER', type: 'tpa' },
  });
  assert.equal(payer.status, 201, JSON.stringify(payer.json));
  payerId = payer.json.data.id;
  const policy = await api(adminToken, `/api/insurance/customers/${custC}/policies`, {
    method: 'POST',
    body: {
      payer_id: payerId, member_no: 'AUD-M-1', plan_name: 'Gold', copay_percent: 20,
      valid_from: '2020-01-01', valid_to: '2030-12-31',
    },
  });
  assert.equal(policy.status, 201, JSON.stringify(policy.json));
  const insured = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(custC, 'retail', [line(10, 100)], { insurance_policy_id: policy.json.data.id }),
  });
  assert.equal(insured.status, 201, JSON.stringify(insured.json).slice(0, 400));
  assert.equal(insured.json.insurance.patient_amount, 200);
  assert.equal(insured.json.insurance.insurer_amount, 800);
  assert.equal(cash(), 99970);
  assert.equal(stock(), 120);

  // Claim submitted -> approved 800 -> paid 300: cash 100,270,
  // outstanding 500.
  const claimId = Number(dbq(`SELECT id FROM insurance_claims WHERE sale_invoice_id=${insured.json.id};`));
  for (const body of [{ to: 'submitted' }, { to: 'approved', approved_amount: 800 }]) {
    const tr = await api(adminToken, `/api/insurance/claims/${claimId}/transition`, { method: 'POST', body });
    assert.equal(tr.status, 200, JSON.stringify(tr.json));
  }
  const claimPay = await api(adminToken, `/api/insurance/claims/${claimId}/payments`, {
    method: 'POST', body: { amount: 300, payment_method: 'cash', payment_date: DATE, idempotency_key: 'audit-claim-1' },
  });
  assert.equal(claimPay.status, 201, JSON.stringify(claimPay.json));
  assert.equal(cash(), 100270);

  // 7) Sale return A: 5 @ 100 = 500 goods. Tender was 200/2,000 pts,
  //    so 50 pts come back and cash refund is 450 ONLY (full 500 cash
  //    + 50 pts would pay the loyalty tender twice). Earn claw 5.
  //    Points 320-5+50=365. Cash 99,820, stock 125.
  const sret = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: custA, sale_invoice_id: retailSaleId, date: DATE,
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 5, unit_sale_price: 100 }],
    },
  });
  assert.equal(sret.status, 201, JSON.stringify(sret.json).slice(0, 400));
  assert.equal(sret.json.loyalty.clawed_back, 5);
  assert.equal(sret.json.loyalty.redeem_restored, 50);
  assert.equal(cash(), 99820, 'cash refund excludes restored loyalty tender');
  assert.equal(stock(), 125);
  assert.equal(Number(dbq(`SELECT loyalty_points_balance FROM customers WHERE id=${custA};`)), 365);

  // 8) Purchase return: 20 @ 50 = 1,000 + advance-tax credit 5 = 1,005
  //    cash back from supplier. Cash 100,825, stock 105. Payable stays
  //    6,000 (kept goods 9,045 - net paid 3,045).
  const pret = await api(adminToken, '/api/purchase-returns', {
    method: 'POST',
    body: {
      supplier_id: supplierId, purchase_invoice_id: purchaseId, date: DATE,
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{
        product_id: productId, pack_size: 10, return_pack_quantity: 2,
        return_unit_quantity: 20, pack_purchase_price: 500, unit_purchase_price: 50,
      }],
    },
  });
  assert.equal(pret.status, 201, JSON.stringify(pret.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT total FROM purchase_returns WHERE id=${pret.json.id};`)), 1005);
  assert.equal(cash(), 100825);
  assert.equal(stock(), 105);

  // 9) Advance-tax deposit 20 (the collected 236H): cash 100,805.
  const dep = await api(adminToken, '/api/advance-tax/deposits', {
    method: 'POST', body: { amount: 20, date: DATE, challan_no: 'AUD-CH-1' },
  });
  assert.equal(dep.status, 201, JSON.stringify(dep.json).slice(0, 400));
  assert.equal(cash(), 100805);
});

test('ledgers, drawer and reconciliation agree with the sample', async () => {
  const custLedger = await api(adminToken, `/api/customer-ledger?customer_id=${custB}`);
  assert.equal(custLedger.status, 200, JSON.stringify(custLedger.json).slice(0, 300));
  assert.equal(Number(custLedger.json.summary.net_balance), 2000, 'wholesale due 4,020-2,020');

  const custALedger = await api(adminToken, `/api/customer-ledger?customer_id=${custA}`);
  assert.equal(Number(custALedger.json.summary.net_balance), 0, 'retail paid in full (cash+points)');

  const suppLedger = await api(adminToken, `/api/supplier-ledger?supplier_id=${supplierId}`);
  assert.equal(suppLedger.status, 200, JSON.stringify(suppLedger.json).slice(0, 300));
  assert.equal(Number(suppLedger.json.summary.net_balance), 6000, 'payable 10,050-4,050, return refunded in cash');

  const drawer = await api(adminToken, '/api/cash-drawer/current');
  assert.equal(drawer.status, 200, JSON.stringify(drawer.json).slice(0, 300));
  assert.equal(drawer.json.is_open, true);
  assert.equal(Number(drawer.json.summary.expected_balance), 100805);
  assert.equal(Number(drawer.json.cash_in_hand_balance), 100805);

  const recon = await api(adminToken, '/api/cash-drawer/reconciliation-check');
  assert.equal(recon.status, 200, JSON.stringify(recon.json).slice(0, 300));
  assert.equal(Number(recon.json.difference), 0);
  assert.equal(recon.json.needs_reconciliation, false);
});

test('loyalty / insurance / advance-tax totals agree', async () => {
  // Points: A 365 + B 40 (wholesale earn) + C 10 = 415 liability @ Rs1.
  const loyalty = await api(adminToken, '/api/loyalty/report');
  assert.equal(loyalty.status, 200, JSON.stringify(loyalty.json).slice(0, 300));
  assert.equal(loyalty.json.liability.points, 415);
  assert.equal(loyalty.json.liability.value, 415);

  const insurance = await api(adminToken, `/api/insurance/report?payer_id=${payerId}`);
  assert.equal(insurance.status, 200, JSON.stringify(insurance.json).slice(0, 400));
  assert.equal(insurance.json.totals.claim_amount, 800);
  assert.equal(insurance.json.totals.paid_amount, 300);
  assert.equal(insurance.json.totals.outstanding, 500);
  assert.equal(insurance.json.by_payer.find((p) => Number(p.payer_id) === payerId).outstanding, 500);

  // Advance tax: receivable 50-5=45; collected 20, deposited 20, payable 0.
  const adv = await api(adminToken, `/api/advance-tax/summary?from=${DATE}&to=${DATE}`);
  assert.equal(adv.status, 200, JSON.stringify(adv.json).slice(0, 300));
  assert.equal(adv.json.receivable_balance, 45);
  assert.equal(adv.json.payable_balance, 0);
  assert.equal(adv.json.deposited_total, 20);
});

test('trial balance, balance sheet, cash flow and net profit reconcile', async () => {
  const ov = await api(adminToken, `/api/accounting/overview?from=2026-12-01&to=${DATE}`);
  assert.equal(ov.status, 200, JSON.stringify(ov.json).slice(0, 400));
  const tb = ov.json.trial_balance;
  const row = (key) => tb.rows.find((r) => r.system_key === key);
  assert.equal(row('cash_and_banks').debit, 100805);
  assert.equal(row('accounts_receivable').debit, 2000);
  assert.equal(row('merchandise_inventory').debit, 5250, '105 units @ avg 50');
  assert.equal(row('advance_tax_receivable').debit, 45, '236H paid 50 - return credit 5');
  assert.equal(row('accounts_payable').credit, 6000);
  assert.equal(row('withholding_tax_payable').credit, 0, 'collected 20 - deposited 20');
  assert.equal(row('gross_sales_revenue').credit, 7000, '2,000 retail + 4,000 wholesale + 1,000 insurance');
  assert.equal(row('sales_returns').debit, 500);
  assert.equal(row('cost_of_goods_sold').debit, 3750, '(80 sold - 5 returned) @ 50');
  assert.equal(tb.is_balanced, true);
  assert.equal(tb.total_debit, tb.total_credit);
  assert.equal(ov.json.balance_sheet.is_balanced, true);

  // Cash flow must count MONEY only: loyalty tender (200) and the
  // insurer share (800) are not counter cash; the claim payment (300)
  // and advance-tax deposit (20) are real cash legs.
  const cf = ov.json.cash_flow;
  assert.equal(cf.operating.cash_from_sales, 2000, 'retail 1,800 + co-pay 200 (wholesale via voucher)');
  assert.equal(cf.operating.customer_payment_vouchers, 2020);
  assert.equal(cf.operating.purchase_return_refunds, 1005);
  assert.equal(cf.operating.insurance_claim_payments, 300);
  assert.equal(cf.operating.supplier_payment_vouchers, 4050);
  assert.equal(cf.operating.sale_return_refunds, 450, '500 goods - 50 restored points');
  assert.equal(cf.operating.advance_tax_deposits, 20);
  assert.equal(cf.net_cash_change, 805, '100,805 closing - 100,000 opening');
  assert.equal(cf.closing_cash_and_bank, 100805);

  const profit = await api(adminToken, `/api/reports/net-profit?from=${DATE}&to=${DATE}`);
  assert.equal(profit.status, 200, JSON.stringify(profit.json).slice(0, 300));
  const k = profit.json.kpis;
  assert.equal(k.net_sales, 6500, '7,000 goods - 500 returns, advance tax excluded');
  assert.equal(k.cost_of_goods_sold, 3750);
  assert.equal(k.gross_profit, 2750);
  assert.equal(k.advance_tax_collected, 20);
  assert.equal(k.advance_tax_paid, 45);
});

test('drawer close variance aligns Cash in Hand; zakat snapshot totals', async () => {
  const close = await api(adminToken, '/api/cash-drawer/close', {
    method: 'POST', body: { closing_balance_actual: 100800 },
  });
  assert.equal(close.status, 200, JSON.stringify(close.json).slice(0, 300));
  assert.equal(Number(close.json.summary.expected_balance), 100805);
  assert.equal(Number(close.json.summary.difference), -5);
  assert.equal(cash(), 100800, 'counted cash is the truth after close');

  // Zakat: stock retail 105x100=10,500 + cash 100,800 + receivable
  // 2,000 = 113,300 assets; payable 6,000; base 107,300. Silver
  // Rs1,000/tola -> nisab 52,500, met; due 2.5% = 2,682.50.
  await settings({
    zakat_enabled: 1, zakat_valuation_basis: 'retail', zakat_nisab_basis: 'silver',
    zakat_silver_price_per_tola: 1000, zakat_gold_price_per_tola: 300000,
    zakat_metal_price_date: DATE, zakat_metal_price_source: 'Audit rate',
    zakat_doubtful_percent: 0, zakat_liabilities_mode: 'due_12m',
    zakat_include_advance_tax: 0, zakat_anniversary_type: 'hijri',
    zakat_anniversary_date: DATE,
  });
  const snap = await api(adminToken, '/api/zakat/snapshots', {
    method: 'POST', body: { snapshot_date: DATE },
  });
  assert.equal(snap.status, 201, JSON.stringify(snap.json).slice(0, 400));
  const s = snap.json.data;
  assert.equal(s.stock_retail_value, 10500);
  assert.equal(s.stock_wholesale_value, 8400);
  assert.equal(s.stock_cost_value, 5250);
  assert.equal(s.cash_bank_total, 100800);
  assert.equal(s.receivables_total, 2000);
  assert.equal(s.advance_tax_receivable, 45);
  assert.equal(s.assets_total, 113300, 'advance tax excluded by setting');
  assert.equal(s.supplier_payables_total, 6000);
  assert.equal(s.zakatable_base, 107300);
  assert.equal(s.nisab_amount, 52500);
  assert.equal(s.nisab_met, true);
  assert.equal(s.zakat_due, 2682.5);

  const fin = await api(adminToken, `/api/zakat/snapshots/${s.id}/finalise`, { method: 'POST' });
  assert.equal(fin.status, 200, JSON.stringify(fin.json).slice(0, 300));
  const pay = await api(adminToken, `/api/zakat/snapshots/${s.id}/payments`, {
    method: 'POST', body: { amount: 682.5, payment_date: DATE, method: 'cash', recipient: 'Audit recipient' },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json).slice(0, 300));
  assert.equal(Number(pay.json.data.remaining ?? pay.json.data.balance_due ?? pay.json.data.outstanding), 2000,
    JSON.stringify(pay.json.data).slice(0, 300));
  // A cash zakat payment withdraws Cash in Hand in the same
  // transaction (bank/bank_deducted/other name their account; advance
  // moves nothing). Drawer is closed here, so only the account moves.
  assert.equal(cash(), 100117.5);
});

test('channel modes: retail-only blocks wholesale and vice versa', async () => {
  await settings({ sale_system: 'retail' });
  const blockedWs = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(custB, 'wholesale', [line(1, 80)], { total: 80.4, total_receive: 80.4 }),
  });
  assert.equal(blockedWs.status, 422);
  assert.match(blockedWs.json.message, /Retail Only/i);

  await settings({ sale_system: 'wholesale' });
  const blockedRetail = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(walkInId, 'retail', [line(1, 100)]),
  });
  assert.equal(blockedRetail.status, 422);
  assert.match(blockedRetail.json.message, /Wholesale Only/i);

  await settings({ sale_system: 'retail_wholesale' });
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.sale_system, 'retail_wholesale');
});

test('cashier permissions: retail sale yes, money/admin surfaces no', async () => {
  // Reopen the drawer at the counted balance for the cashier sale.
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100800 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));

  const ok = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(walkInId, 'retail', [line(1, 100)]),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json).slice(0, 300));
  assert.equal(cash(), 100900);
  const drawer = await api(cashierToken, '/api/cash-drawer/current');
  assert.equal(drawer.status, 200);
  assert.equal(Number(drawer.json.summary.expected_balance), 100900);

  const denied = [
    ['wholesale sale', '/api/sale-invoices', 'POST', saleBody(custB, 'wholesale', [line(1, 80)], { total: 80.4, total_receive: 80.4 })],
    ['purchase invoice', '/api/purchase-invoices', 'POST', { supplier_id: supplierId, invoice_number: 'AUD-DENY', posted_date: DATE, items: [] }],
    ['payment', '/api/payments', 'POST', { party_type: 'customer', party_id: custB, amount: 1, payment_date: DATE, payment_method: 'cash' }],
    ['sale return', '/api/sale-returns', 'POST', { customer_id: custA, sale_invoice_id: retailSaleId, date: DATE, items: [{ product_id: productId, unit_return_quantity: 1, unit_sale_price: 100 }] }],
    ['customer ledger', `/api/customer-ledger?customer_id=${custB}`, 'GET', null],
    ['supplier ledger', `/api/supplier-ledger?supplier_id=${supplierId}`, 'GET', null],
    ['accounting overview', '/api/accounting/overview', 'GET', null],
    ['loyalty adjust', `/api/loyalty/customers/${custA}/adjust`, 'POST', { points: 1, reason: 'nope' }],
    ['insurance payer create', '/api/insurance/payers', 'POST', { name: 'Nope', type: 'tpa' }],
    ['advance-tax deposit', '/api/advance-tax/deposits', 'POST', { amount: 1, date: DATE }],
    ['zakat snapshot', '/api/zakat/snapshots', 'POST', { snapshot_date: DATE }],
    ['drawer reconcile', '/api/cash-drawer/reconcile', 'POST', { counted_total: 100900 }],
    ['drawer close', '/api/cash-drawer/close', 'POST', { closing_balance_actual: 100900 }],
    ['settings', '/api/settings', 'POST', { sale_system: 'retail' }],
  ];
  for (const [label, pathname, method, body] of denied) {
    const r = await api(cashierToken, pathname, { method, body });
    assert.equal(r.status, 403, `${label}: expected 403, got ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  }
  // Denied attempts moved nothing.
  assert.equal(cash(), 100900);
  assert.equal(stock(), 104);
});

test('loyalty return edit/delete: settlement follows restored tender exactly', async () => {
  // A holds 365 pts. Sale 10 @ 100, redeem 100, cash 900, earn 10 -> 275.
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(custA, 'retail', [line(10, 100)], { total_receive: 900, loyalty_redeem_points: 100 }),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  assert.equal(cash(), 101800);
  // Return half: restore 50 pts, claw 5, cash refund 450 (not 500).
  const ret = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: custA, sale_invoice_id: sale.json.id, date: DATE,
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 5, unit_sale_price: 100 }],
    },
  });
  assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 300));
  assert.equal(ret.json.loyalty.restore_amount, 50);
  assert.equal(Number(dbq(`SELECT loyalty_restore_amount FROM sale_returns WHERE id=${ret.json.id};`)), 50);
  assert.equal(cash(), 101350);
  assert.equal(Number(dbq(`SELECT loyalty_points_balance FROM customers WHERE id=${custA};`)), 320);
  // Edit down to 2 units: restore 20, claw 2, refund 180; the old
  // 450 refund reverses first, so cash rises by 270 net.
  const view = await api(adminToken, `/api/sale-returns/${ret.json.id}`);
  const edit = await api(adminToken, `/api/sale-returns/${ret.json.id}`, {
    method: 'PUT',
    body: {
      customer_id: custA, sale_invoice_id: sale.json.id, date: DATE,
      posted_number: view.json.posted_number,
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 2, unit_sale_price: 100 }],
    },
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.json).slice(0, 400));
  assert.equal(edit.json.loyalty.restore_amount, 20);
  assert.equal(Number(dbq(`SELECT loyalty_restore_amount FROM sale_returns WHERE id=${ret.json.id};`)), 20);
  assert.equal(cash(), 101620);
  assert.equal(Number(dbq(`SELECT loyalty_points_balance FROM customers WHERE id=${custA};`)), 293);
  // Delete: the 180 refund reverses back into the drawer, points
  // undo to the post-sale 275.
  const del = await api(adminToken, `/api/sale-returns/${ret.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.json).slice(0, 300));
  assert.equal(cash(), 101800);
  assert.equal(Number(dbq(`SELECT loyalty_points_balance FROM customers WHERE id=${custA};`)), 275);
  assert.equal(stock(), 94);
});

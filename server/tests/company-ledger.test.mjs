// Company Ledger + Purchase-to-Principal (Missing-features Module 1):
// parked opening review, purchase allocations exact to the paisa,
// derived claim receivable/settlement (exactly once), manual
// payment/receipt/adjustment/reversal, running balance, aging,
// require-company Off/Warn/Enforce, permissions, Excel/print data.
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
const SERVER_PORT = 3497;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `coledger-${process.pid}-`));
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
const cl = require('../src/services/distributionCompanyLedger.js');

const day = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toISOString().slice(0, 10);
};
const TODAY = day(0);
const CL = '/api/distribution/company-ledger';

test('pure: direction words, exact paisa, balance words, opening row, aging FIFO', () => {
  assert.equal(cl.normalizeDirection('DR'), 'payable');
  assert.equal(cl.normalizeDirection('cr'), 'receivable');
  assert.equal(cl.normalizeDirection('payable'), 'payable');
  assert.equal(cl.normalizeDirection('nonsense'), null);
  assert.equal(cl.toPaisa(648.48), 64848);
  assert.equal(cl.toPaisa(10.005), null); // >2 decimals refused, never rounded
  assert.equal(cl.toPaisa('abc'), null);
  assert.deepEqual(cl.balanceWords(210), {
    net_balance: 210, balance_direction: 'payable',
    payable_amount: 210, receivable_amount: 0,
  });
  assert.equal(cl.balanceWords(-40).balance_direction, 'receivable');
  assert.equal(cl.balanceWords(0).balance_direction, 'settled');
  const row = cl.normalizeOpeningRow(
    { company_name: 'X', amount: 100, direction: 'CR', date: '2026-01-01' }, 0);
  assert.equal(row.signed_amount, -100);
  assert.deepEqual(row.errors, []);
  const noDir = cl.normalizeOpeningRow({ company_name: 'X', amount: 100 }, 0);
  assert.ok(noDir.errors.some((e) => e.includes('Direction is required')));
  const aging = cl.agingBuckets([
    { allocation_id: 1, source_id: 1, date: '2026-01-01', due_date: '2026-01-31', signed_amount: 100, amount: 100 },
    { allocation_id: 2, source_id: 2, date: '2026-02-01', due_date: '2026-03-01', signed_amount: 50, amount: 50 },
  ], 120, '2026-02-15');
  // Credit pool 120 FIFO: first allocation fully covered, 20 of the
  // second covered, 30 outstanding.
  assert.equal(aging.details[0].outstanding_amount, 0);
  assert.equal(aging.details[1].outstanding_amount, 30);
  assert.equal(aging.buckets.not_due, 30);
});

let server; let agent; let adminToken;
let supplierId; let supplier2Id; let productId;
let companyA; let companyB; let cashAccountId;
let dayPurchaseId;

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
async function summaryCompany(companyId) {
  const r = await api(adminToken, `${CL}/summary`);
  assert.equal(r.status, 200, r.text);
  return { all: r.json, company: r.json.companies.find((c) => c.company_id === companyId) };
}
let purchaseSeq = 0;
async function makePurchase({ total, date = TODAY, dueDate = null, allocations, supplier = null }) {
  purchaseSeq += 1;
  const unit = total / 10;
  const body = {
    supplier_id: supplier || supplierId, invoice_type: 'credit', payment_method: 'cash',
    posted_date: date, due_date: dueDate,
    invoice_number: `CL-PI-${purchaseSeq}-${date}`,
    invoice_amount: total, total_amount: total, total_paid: 0,
    items: [{
      product_id: productId, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
      pack_purchase_price: total, unit_purchase_price: unit, sub_total: total,
      pack_sale_price: total * 2, unit_sale_price: unit * 2, margin: 50,
      avg_price: unit, quantity: 10,
    }],
  };
  if (allocations !== undefined) body.company_allocations = allocations;
  return api(adminToken, '/api/purchase-invoices', { method: 'POST', body });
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
  dbq(`INSERT INTO categories (name) VALUES ('CL CAT');
       INSERT INTO brands (name) VALUES ('CL BRAND');
       INSERT INTO suppliers (name) VALUES ('CL SUPPLIER'), ('CL SUPPLIER TWO');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='CL CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='CL BRAND';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='CL SUPPLIER';"));
  supplier2Id = Number(dbq("SELECT id FROM suppliers WHERE name='CL SUPPLIER TWO';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('CL-P','CL PRODUCT',10,100000,500,1000,50,100,800,80,${catId},${brandId},'CL-P-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='CL-P';"));
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  cashAccountId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  const open = await api(adminToken, '/api/cash-drawer/open',
    { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  let r = await api(adminToken, '/api/distribution/companies', {
    method: 'POST',
    body: { name: 'CL Company A', code: 'CLA', default_supplier_id: supplierId },
  });
  assert.equal(r.status, 201, r.text); companyA = r.json.id;
  r = await api(adminToken, '/api/distribution/companies', {
    method: 'POST',
    body: { name: 'CL Company B', code: 'CLB', default_supplier_id: supplierId },
  });
  assert.equal(r.status, 201, r.text); companyB = r.json.id;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('settings: require-company defaults Warn, validates, round-trips', async () => {
  let r = await api(adminToken, '/api/settings');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.distribution_purchase_company_mode, 'warn');
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_purchase_company_mode: 'nonsense' },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_purchase_company_mode: 'off' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.distribution_purchase_company_mode, 'off');
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_purchase_company_mode: 'warn' },
  });
  assert.equal(r.json.distribution_purchase_company_mode, 'warn');
});

test('day scenario: purchase 648.48 allocated + claim + payment = net exact', async () => {
  // Purchase Rs 648.48 split A 400.00 / B 248.48 in the create payload.
  purchaseSeq += 1;
  let r = await api(adminToken, '/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierId, invoice_type: 'credit', payment_method: 'cash',
      posted_date: TODAY, due_date: day(30),
      invoice_number: `CL-DAY-${purchaseSeq}`,
      invoice_amount: 648.48, total_amount: 648.48, total_paid: 0,
      items: [{
        product_id: productId, pack_size: 10, pack_quantity: 0.8, unit_quantity: 8,
        pack_purchase_price: 810.60, unit_purchase_price: 81.06, sub_total: 648.48,
        pack_sale_price: 1621.20, unit_sale_price: 162.12, margin: 50,
        avg_price: 81.06, quantity: 8,
      }],
      company_allocations: [
        { company_id: companyA, amount: 400.00, due_date: day(-40) },
        { company_id: companyB, amount: 248.48, due_date: day(10) },
      ],
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(Number(r.json.total_amount), 648.48);
  assert.equal(r.json.company_allocations.length, 2);
  assert.equal(r.json.unallocated_amount, 0);
  assert.equal(r.json.fully_allocated, true);
  assert.equal(r.json.company_allocation_warning, null);
  dayPurchaseId = r.json.id;

  // Claim A approved 100 -> receivable; settle credit note 60 once.
  r = await api(adminToken, '/api/distribution/claims', {
    method: 'POST',
    body: {
      company_id: companyA, claim_type: 'Expiry', claim_date: TODAY,
      claim_amount: 100, expected_amount: 100,
    },
  });
  assert.equal(r.status, 201, r.text);
  const claimId = r.json.id;
  // Draft claim: no ledger effect yet.
  let s = await summaryCompany(companyA);
  assert.equal(s.company.net_balance, 400);
  assert.equal(s.company.claim_receivable, 0);
  r = await api(adminToken, `/api/distribution/claims/${claimId}/send`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, `/api/distribution/claims/${claimId}/approve`,
    { method: 'POST', body: { approved_amount: 100 } });
  assert.equal(r.status, 200, r.text);
  s = await summaryCompany(companyA);
  assert.equal(s.company.net_balance, 300); // 400 payable - 100 claim receivable
  assert.equal(s.company.claim_approved, 100);
  assert.equal(s.company.claim_receivable, 100);
  r = await api(adminToken, `/api/distribution/claims/${claimId}/settle`, {
    method: 'POST',
    body: { settlement_type: 'credit_note', amount: 60, date: TODAY, reference: 'CN-CL-1' },
  });
  assert.equal(r.status, 201, r.text);
  s = await summaryCompany(companyA);
  assert.equal(s.company.net_balance, 360); // settlement closes 60 of receivable, once
  assert.equal(s.company.claim_settled, 60);
  assert.equal(s.company.claim_receivable, 40);
  // Double-settle past approved is blocked by Module 2 cap.
  r = await api(adminToken, `/api/distribution/claims/${claimId}/settle`, {
    method: 'POST',
    body: { settlement_type: 'credit_note', amount: 40.01, date: TODAY },
  });
  assert.equal(r.status, 422, r.text);

  // Manual payment to company A 150 (ledger only, drawer untouched).
  const cashBefore = dbNum(`SELECT current_balance FROM accounts WHERE id=${cashAccountId};`);
  r = await api(adminToken, `${CL}/entries`, {
    method: 'POST',
    body: {
      company_id: companyA, entry_type: 'payment', amount: 150,
      date: TODAY, method: 'bank', reference: 'PAY-CL-1',
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.entry.signed_amount, -150);
  assert.equal(r.json.entry.cash_posted, false);
  assert.equal(dbNum(`SELECT current_balance FROM accounts WHERE id=${cashAccountId};`), cashBefore);

  s = await summaryCompany(companyA);
  assert.equal(s.company.net_balance, 210); // 400 - 100 + 60 - 150
  assert.equal(s.company.balance_direction, 'payable');
  assert.equal(s.company.payable_amount, 210);
  const sb = await summaryCompany(companyB);
  assert.equal(sb.company.net_balance, 248.48);
  assert.equal(s.all.totals.net_balance, 458.48);
  assert.equal(s.all.totals.unallocated_purchase_amount, 0);

  // Ledger running balance, exact rows in order.
  r = await api(adminToken, `${CL}/companies/${companyA}/ledger`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.opening_balance, 0);
  assert.deepEqual(r.json.rows.map((x) => [x.entry_type, x.signed_amount, x.running_balance]), [
    ['purchase_allocation', 400, 400],
    ['claim_approved', -100, 300],
    ['claim_settlement', 60, 360],
    ['payment', -150, 210],
  ]);
  assert.equal(r.json.closing_balance, 210);
  assert.equal(r.json.totals.debit_amount, 460);
  assert.equal(r.json.totals.credit_amount, 250);

  // Aging: A allocation due 40 days ago, credits FIFO-applied.
  r = await api(adminToken, `${CL}/companies/${companyA}/aging?as_of=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.buckets.overdue_31_60, 210);
  assert.equal(r.json.allocation_gross, 400);
  assert.equal(r.json.allocation_outstanding, 210);
  assert.equal(r.json.total_payable, 210);
  r = await api(adminToken, `${CL}/companies/${companyB}/aging?as_of=${TODAY}`);
  assert.equal(r.json.buckets.not_due, 248.48);
  assert.equal(r.json.total_payable, 248.48);
});

test('allocations: over-total, duplicate, supplier mismatch, paisa, edit/delete audit', async () => {
  let r = await makePurchase({ total: 1000 });
  assert.equal(r.status, 201, r.text);
  // Warn mode: saved, warning + full remainder reported.
  assert.ok(r.json.company_allocation_warning.includes('unallocated'));
  assert.equal(r.json.unallocated_amount, 1000);
  const invId = r.json.id;

  r = await api(adminToken, `${CL}/allocations`, {
    method: 'POST',
    body: { purchase_invoice_id: invId, company_id: companyA, amount: 1000.01 },
  });
  assert.equal(r.status, 422, r.text); // over invoice net
  r = await api(adminToken, `${CL}/allocations`, {
    method: 'POST',
    body: { purchase_invoice_id: invId, company_id: companyA, amount: 10.005 },
  });
  assert.equal(r.status, 422, r.text); // not exact paisa
  r = await api(adminToken, `${CL}/allocations`, {
    method: 'POST',
    body: {
      purchase_invoice_id: invId, company_id: companyA, amount: 100,
      supplier_id: supplier2Id,
    },
  });
  assert.equal(r.status, 422, r.text); // supplier must be invoice supplier
  r = await api(adminToken, `${CL}/allocations`, {
    method: 'POST',
    body: { purchase_invoice_id: invId, company_id: 999999, amount: 100 },
  });
  assert.equal(r.status, 422, r.text); // company must exist

  r = await api(adminToken, `${CL}/allocations`, {
    method: 'POST',
    body: { purchase_invoice_id: invId, company_id: companyA, amount: 600 },
  });
  assert.equal(r.status, 201, r.text);
  const allocId = r.json.allocation.id;
  assert.equal(r.json.invoice.unallocated_amount, 400);
  r = await api(adminToken, `${CL}/allocations`, {
    method: 'POST',
    body: { purchase_invoice_id: invId, company_id: companyA, amount: 1 },
  });
  assert.equal(r.status, 422, r.text); // duplicate company row
  r = await api(adminToken, `${CL}/allocations/${allocId}`, {
    method: 'PUT', body: { amount: 1000.01 },
  });
  assert.equal(r.status, 422, r.text); // edit over total
  r = await api(adminToken, `${CL}/allocations/${allocId}`, {
    method: 'PUT', body: { amount: 700, reason: 'principal split corrected' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.invoice.unallocated_amount, 300);

  // Replace whole set atomically; over-set refused with old set intact.
  r = await api(adminToken, `${CL}/purchases/${invId}/allocations`, {
    method: 'POST',
    body: { allocations: [{ company_id: companyA, amount: 900 }, { company_id: companyB, amount: 200 }] },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `${CL}/purchases/${invId}/allocations`);
  assert.equal(r.json.allocated_amount, 700);
  r = await api(adminToken, `${CL}/purchases/${invId}/allocations`, {
    method: 'POST',
    body: { allocations: [{ company_id: companyA, amount: 700 }, { company_id: companyB, amount: 300 }] },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.invoice.fully_allocated, true);
  assert.equal(r.json.invoice.unallocated_amount, 0);

  // Delete one allocation: remainder reappears, audit keeps the trail.
  const bAlloc = r.json.allocations.find((a) => a.company_id === companyB);
  r = await api(adminToken, `${CL}/allocations/${bAlloc.id}`, {
    method: 'DELETE', body: { reason: 'wrong principal' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.invoice.unallocated_amount, 300);
  r = await api(adminToken, `${CL}/audit?company_id=${companyB}&entity_type=purchase_allocation`);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.audit.some((a) => a.action === 'allocation_deleted'
    && a.reason === 'wrong principal'));
  r = await api(adminToken, `${CL}/unallocated-purchases`);
  assert.ok(r.json.purchases.some((p) => p.purchase_invoice_id === invId
    && p.unallocated_amount === 300));

  // Clean up this invoice's allocation so later totals stay readable:
  // reverse the purchase; derived ledger drops its allocations.
  r = await api(adminToken, `/api/purchase-invoices/${invId}/reverse`, {
    method: 'POST', body: { reason: 'company ledger test cleanup' },
  });
  assert.equal(r.status, 200, r.text);
  const s = await summaryCompany(companyA);
  assert.equal(s.company.purchase_allocated, 400); // only the day purchase remains
});

test('opening: preview writes nothing, import parks, approve once, reject posts nothing', async () => {
  const beforeA = (await summaryCompany(companyA)).company;
  const rows = [
    { company_name: 'CL Company A', company_code: 'CLA', amount: 1000, direction: 'DR', date: day(-90), reference: 'COMPANYS-A' },
    { company_name: 'CL New Principal', company_code: 'CLN', amount: 250, direction: 'CR', date: day(-90), reference: 'COMPANYS-N' },
    { company_name: 'CL Company B', amount: 777, direction: 'payable', date: day(-90), reference: 'COMPANYS-B' },
  ];
  let r = await api(adminToken, `${CL}/opening/preview`, { method: 'POST', body: { rows } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.posted, false);
  assert.equal(r.json.matched_count, 2);
  assert.equal(r.json.new_company_count, 1);
  assert.equal(r.json.total_payable, 1777);
  assert.equal(r.json.total_receivable, 250);
  assert.equal(dbNum('SELECT COUNT(*) FROM distribution_company_opening_batches;'), 0);
  assert.equal(dbNum("SELECT COUNT(*) FROM distribution_companies WHERE name='CL New Principal';"), 0);

  r = await api(adminToken, `${CL}/opening/import`, {
    method: 'POST',
    body: { rows, source: 'pd2010_companys', reference: 'COMPANYS opening', idempotency_key: 'cl-open-1' },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.posted, false);
  const batch = r.json.batch;
  assert.equal(batch.status, 'parked');
  assert.equal(batch.counts.parked, 3);
  // Parked: balances unchanged, company not created yet.
  let s = await summaryCompany(companyA);
  assert.equal(s.company.net_balance, beforeA.net_balance);
  assert.equal(s.company.parked_opening_count, 1);
  assert.equal(s.company.parked_opening_signed, 1000);
  assert.equal(dbNum("SELECT COUNT(*) FROM distribution_companies WHERE name='CL New Principal';"), 0);
  assert.equal(dbNum("SELECT COUNT(*) FROM distribution_company_ledger_entries WHERE entry_type='opening';"), 0);

  // Same idempotency key: same batch, no second parked copy.
  r = await api(adminToken, `${CL}/opening/import`, {
    method: 'POST', body: { rows, idempotency_key: 'cl-open-1' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.duplicate, true);
  assert.equal(r.json.batch.id, batch.id);

  const itemA = batch.items.find((i) => i.company_name === 'CL Company A');
  const itemNew = batch.items.find((i) => i.company_name === 'CL New Principal');
  const itemB = batch.items.find((i) => i.company_name === 'CL Company B');
  r = await api(adminToken, `${CL}/opening/items/${itemA.id}/approve`,
    { method: 'POST', body: { reason: 'matched COMPANYS print' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.entry.signed_amount, 1000);
  s = await summaryCompany(companyA);
  assert.equal(s.company.net_balance, beforeA.net_balance + 1000);
  assert.equal(s.company.opening_signed, 1000);
  // Double approve blocked; balance does not move again.
  r = await api(adminToken, `${CL}/opening/items/${itemA.id}/approve`,
    { method: 'POST', body: {} });
  assert.equal(r.status, 422, r.text);
  s = await summaryCompany(companyA);
  assert.equal(s.company.net_balance, beforeA.net_balance + 1000);

  // Reject B: nothing posts.
  const beforeB = (await summaryCompany(companyB)).company.net_balance;
  r = await api(adminToken, `${CL}/opening/items/${itemB.id}/reject`,
    { method: 'POST', body: {} });
  assert.equal(r.status, 422, r.text); // reason required
  r = await api(adminToken, `${CL}/opening/items/${itemB.id}/reject`,
    { method: 'POST', body: { reason: 'balance already in supplier ledger' } });
  assert.equal(r.status, 200, r.text);
  assert.equal((await summaryCompany(companyB)).company.net_balance, beforeB);

  // Approve new principal: company created only now, receivable balance.
  r = await api(adminToken, `${CL}/opening/items/${itemNew.id}/approve`,
    { method: 'POST', body: { reason: 'COMPANYS print verified' } });
  assert.equal(r.status, 200, r.text);
  const newCompanyId = r.json.company.id;
  s = await summaryCompany(newCompanyId);
  assert.equal(s.company.net_balance, -250);
  assert.equal(s.company.balance_direction, 'receivable');
  assert.equal(s.company.receivable_amount, 250);
  // Batch fully decided: approving again posts nothing.
  r = await api(adminToken, `${CL}/opening/batches/${batch.id}/approve`,
    { method: 'POST', body: {} });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `${CL}/opening/batches/${batch.id}`);
  assert.equal(r.json.batch.counts.approved, 2);
  assert.equal(r.json.batch.counts.rejected, 1);
  // Audit carries decider + reason.
  r = await api(adminToken, `${CL}/audit?entity_type=opening_item&entity_id=${itemA.id}`);
  assert.ok(r.json.audit.some((a) => a.action === 'opening_approved'
    && a.reason === 'matched COMPANYS print' && a.user_name));
});

test('manual entries: receipt, adjustment directions, reversal, cash posting', async () => {
  const beforeB = (await summaryCompany(companyB)).company.net_balance; // 248.48
  let r = await api(adminToken, `${CL}/entries`, {
    method: 'POST',
    body: { company_id: companyB, entry_type: 'receipt', amount: 48.48, date: TODAY, method: 'bank', reference: 'RCPT-1' },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.entry.signed_amount, 48.48);
  r = await api(adminToken, `${CL}/entries`, {
    method: 'POST',
    body: { company_id: companyB, entry_type: 'adjustment', amount: 20, date: TODAY },
  });
  assert.equal(r.status, 422, r.text); // direction required
  r = await api(adminToken, `${CL}/entries`, {
    method: 'POST',
    body: {
      company_id: companyB, entry_type: 'adjustment', amount: 20, date: TODAY,
      direction: 'receivable', method: 'adjust', note: 'rate difference agreed',
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.entry.signed_amount, -20);
  r = await api(adminToken, `${CL}/entries`, {
    method: 'POST',
    body: {
      company_id: companyB, entry_type: 'adjustment', amount: 5, date: TODAY,
      direction: 'payable', method: 'adjust',
    },
  });
  assert.equal(r.status, 201, r.text);
  const adjId = r.json.entry.id;
  assert.equal((await summaryCompany(companyB)).company.net_balance,
    Math.round((beforeB + 48.48 - 20 + 5) * 100) / 100);
  r = await api(adminToken, `${CL}/entries/${adjId}/reverse`,
    { method: 'POST', body: {} });
  assert.equal(r.status, 422, r.text); // reason required
  r = await api(adminToken, `${CL}/entries/${adjId}/reverse`,
    { method: 'POST', body: { reason: 'entered twice', date: TODAY } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.entry.status, 'reversed');
  assert.equal(r.json.reversal.signed_amount, -5);
  assert.equal((await summaryCompany(companyB)).company.net_balance,
    Math.round((beforeB + 48.48 - 20) * 100) / 100);
  r = await api(adminToken, `${CL}/entries/${adjId}/reverse`,
    { method: 'POST', body: { reason: 'again' } });
  assert.equal(r.status, 422, r.text); // double reversal blocked

  // post_to_account: cash actually moves, reversal returns it.
  const cashBefore = dbNum(`SELECT current_balance FROM accounts WHERE id=${cashAccountId};`);
  r = await api(adminToken, `${CL}/entries`, {
    method: 'POST',
    body: {
      company_id: companyB, entry_type: 'payment', amount: 100, date: TODAY,
      method: 'cash', post_to_account: true, reference: 'CASH-PAY-1',
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.entry.cash_posted, true);
  assert.equal(dbNum(`SELECT current_balance FROM accounts WHERE id=${cashAccountId};`),
    cashBefore - 100);
  const payId = r.json.entry.id;
  r = await api(adminToken, `${CL}/entries/${payId}/reverse`,
    { method: 'POST', body: { reason: 'wrong company', date: TODAY } });
  assert.equal(r.status, 201, r.text);
  assert.equal(dbNum(`SELECT current_balance FROM accounts WHERE id=${cashAccountId};`),
    cashBefore);
});

test('require-company Enforce blocks distribution purchase; Retail never blocked', async () => {
  let r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_purchase_company_mode: 'enforce' },
  });
  assert.equal(r.status, 200, r.text);
  r = await makePurchase({ total: 500 });
  assert.equal(r.status, 422, r.text);
  assert.ok(JSON.stringify(r.json).includes('Company is required'));
  r = await makePurchase({
    total: 500, allocations: [{ company_id: companyA, amount: 499.99 }],
  });
  assert.equal(r.status, 422, r.text); // partial does not satisfy Enforce
  r = await makePurchase({
    total: 500, allocations: [{ company_id: companyA, amount: 500 }],
  });
  assert.equal(r.status, 201, r.text);
  const enforceInv = r.json.id;
  // Editing the total up without allocations breaks Enforce too.
  r = await api(adminToken, `/api/purchase-invoices/${enforceInv}`, {
    method: 'PUT',
    body: {
      supplier_id: supplierId, invoice_type: 'credit', payment_method: 'cash',
      posted_date: TODAY, invoice_number: dbq(`SELECT invoice_number FROM purchase_invoices WHERE id=${enforceInv};`),
      invoice_amount: 600, total_amount: 600, total_paid: 0,
      items: [{
        product_id: productId, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
        pack_purchase_price: 600, unit_purchase_price: 60, sub_total: 600,
        pack_sale_price: 1200, unit_sale_price: 120, margin: 50, avg_price: 60, quantity: 10,
      }],
    },
  });
  assert.equal(r.status, 422, r.text);
  // With a full replacement set the edit saves.
  r = await api(adminToken, `/api/purchase-invoices/${enforceInv}`, {
    method: 'PUT',
    body: {
      supplier_id: supplierId, invoice_type: 'credit', payment_method: 'cash',
      posted_date: TODAY, invoice_number: dbq(`SELECT invoice_number FROM purchase_invoices WHERE id=${enforceInv};`),
      invoice_amount: 600, total_amount: 600, total_paid: 0,
      items: [{
        product_id: productId, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
        pack_purchase_price: 600, unit_purchase_price: 60, sub_total: 600,
        pack_sale_price: 1200, unit_sale_price: 120, margin: 50, avg_price: 60, quantity: 10,
      }],
      company_allocations: [{ company_id: companyA, amount: 600 }],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.fully_allocated, true);
  r = await api(adminToken, `/api/purchase-invoices/${enforceInv}/reverse`, {
    method: 'POST', body: { reason: 'enforce test cleanup' },
  });
  assert.equal(r.status, 200, r.text);

  // Retail mode: Enforce never blocks the counter; ledger screens close.
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { business_mode: 'retail' },
  });
  assert.equal(r.status, 200, r.text);
  r = await makePurchase({ total: 300 });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.company_allocation_warning, null);
  const retailInv = r.json.id;
  r = await makePurchase({
    total: 300, allocations: [{ company_id: companyA, amount: 300 }],
  });
  assert.equal(r.status, 422, r.text); // explicit allocations need Distribution mode
  r = await api(adminToken, `${CL}/summary`);
  assert.equal(r.status, 403, r.text);
  r = await api(adminToken, '/api/settings', {
    method: 'POST',
    body: { business_mode: 'both', distribution_purchase_company_mode: 'warn' },
  });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, `/api/purchase-invoices/${retailInv}/reverse`, {
    method: 'POST', body: { reason: 'retail test cleanup' },
  });
  assert.equal(r.status, 200, r.text);
});

test('permissions: no-perm 403, view-only read, manage cannot approve opening', async () => {
  const hash = dbq("SELECT password FROM users WHERE email='admin@example.com';");
  const mkUser = (name, email, perms) => {
    dbq(`INSERT INTO users (name, email, password, status) VALUES ('${name}', '${email}', '${hash}', 'active');`);
    const uid = Number(dbq(`SELECT id FROM users WHERE email='${email}';`));
    for (const perm of perms) {
      const pid = Number(dbq(`SELECT id FROM permissions WHERE name='${perm}';`));
      assert.ok(pid > 0, `permission ${perm} seeded`);
      dbq(`INSERT INTO model_has_permissions (permission_id, model_type, model_id) VALUES (${pid}, 'App\\Models\\User', ${uid});`);
    }
    return uid;
  };
  mkUser('CL NoPerm', 'cl-noperm@example.com', []);
  mkUser('CL View', 'cl-view@example.com', ['distribution.company_ledger.view']);
  mkUser('CL Manage', 'cl-manage@example.com', ['distribution.company_ledger.manage']);
  const noPerm = await login('cl-noperm@example.com', 'password');
  const viewOnly = await login('cl-view@example.com', 'password');
  const manageOnly = await login('cl-manage@example.com', 'password');

  let r = await api(noPerm, `${CL}/summary`);
  assert.equal(r.status, 403, r.text);
  r = await api(viewOnly, `${CL}/summary`);
  assert.equal(r.status, 200, r.text);
  r = await api(viewOnly, `${CL}/entries`, {
    method: 'POST',
    body: { company_id: companyA, entry_type: 'payment', amount: 1, date: TODAY },
  });
  assert.equal(r.status, 403, r.text);
  // Park one opening item as admin; manage-only must not approve it.
  r = await api(adminToken, `${CL}/opening/import`, {
    method: 'POST',
    body: { rows: [{ company_name: 'CL Company A', amount: 10, direction: 'payable', date: TODAY }] },
  });
  assert.equal(r.status, 201, r.text);
  const itemId = r.json.batch.items[0].id;
  r = await api(manageOnly, `${CL}/opening/items/${itemId}/approve`,
    { method: 'POST', body: {} });
  assert.equal(r.status, 403, r.text);
  r = await api(adminToken, `${CL}/opening/items/${itemId}/reject`,
    { method: 'POST', body: { reason: 'permission test cleanup' } });
  assert.equal(r.status, 200, r.text);
});

test('export xlsx, print data, PD2010 preview, period lock', async () => {
  let r = await api(adminToken, `${CL}/companies/${companyA}/export.xlsx`);
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.ok(r.headers.get('content-type').includes('spreadsheetml'));
  assert.equal(r.buf.subarray(0, 2).toString(), 'PK'); // real zip/xlsx
  r = await api(adminToken, `${CL}/export.xlsx`);
  assert.equal(r.status, 200);
  assert.equal(r.buf.subarray(0, 2).toString(), 'PK');
  r = await api(adminToken, `${CL}/companies/${companyA}/print-data`);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.balance_label.includes('Payable to CL Company A'));
  assert.equal(r.json.closing_balance,
    (await summaryCompany(companyA)).company.net_balance);

  // PD2010 rows supplied: preview only, parked nothing.
  const batchesBefore = dbNum('SELECT COUNT(*) FROM distribution_company_opening_batches;');
  r = await api(adminToken, `${CL}/opening/pd2010-preview`, {
    method: 'POST',
    body: { rows: [{ company_name: 'CL Company A', debit_amount: 500, date: day(-60) }] },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.available, true);
  assert.equal(r.json.rows[0].direction, 'payable');
  assert.equal(dbNum('SELECT COUNT(*) FROM distribution_company_opening_batches;'), batchesBefore);
  // Audit-table discovery: create a COMPANYS-like parked table.
  dbq(`CREATE TABLE pd2010_companys_audit (company_name TEXT, company_code TEXT, debit_amount NUMERIC, credit_amount NUMERIC, bal_date TEXT);
       INSERT INTO pd2010_companys_audit VALUES ('CL Company B', 'CLB', 0, 125.50, '${day(-60)}');`);
  r = await api(adminToken, `${CL}/opening/pd2010-preview`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.available, true);
  assert.equal(r.json.table, 'pd2010_companys_audit');
  assert.equal(r.json.rows[0].direction, 'receivable');
  assert.equal(r.json.rows[0].amount, 125.50);
  dbq('DROP TABLE pd2010_companys_audit;');
  r = await api(adminToken, `${CL}/opening/pd2010-preview`);
  assert.equal(r.json.available, false);

  // Compatibility aliases used by the frontend contract.
  r = await api(adminToken, `${CL}/${companyA}`);
  assert.equal(r.status, 200, r.text);
  assert.ok(Array.isArray(r.json.entries));
  assert.equal(r.json.entries[0].amount, r.json.entries[0].signed_amount);
  r = await api(adminToken, `${CL}/purchases/unallocated`);
  assert.equal(r.status, 200, r.text);
  assert.ok(Array.isArray(r.json.purchases));
  r = await api(adminToken, `${CL}/opening`);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.batches.length >= 1 && Array.isArray(r.json.batches[0].rows));
  r = await api(adminToken, `${CL}/export?company_id=${companyA}`);
  assert.equal(r.status, 200);
  assert.equal(r.buf.subarray(0, 2).toString(), 'PK');
  r = await api(adminToken, '/api/settings');
  assert.equal(r.json.distribution_require_company_on_purchase,
    r.json.distribution_purchase_company_mode);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_require_company_on_purchase: 'off' },
  });
  assert.equal(r.json.distribution_purchase_company_mode, 'off');
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { distribution_require_company_on_purchase: 'warn' },
  });
  assert.equal(r.json.distribution_purchase_company_mode, 'warn');

  // Period lock Enforce: backdated manual entry refused.
  const prev = new Date();
  prev.setMonth(prev.getMonth() - 1);
  const prevPeriod = prev.toISOString().slice(0, 7);
  dbq(`UPDATE settings SET distribution_period_lock_policy='enforce' WHERE id=1;
       INSERT OR REPLACE INTO distribution_periods (period, status) VALUES ('${prevPeriod}', 'closed');`);
  r = await api(adminToken, `${CL}/entries`, {
    method: 'POST',
    body: {
      company_id: companyA, entry_type: 'payment', amount: 1,
      date: `${prevPeriod}-15`, method: 'cash',
    },
  });
  assert.equal(r.status, 423, r.text);
  dbq(`UPDATE settings SET distribution_period_lock_policy='off' WHERE id=1;
       DELETE FROM distribution_periods WHERE period='${prevPeriod}';`);
});

test('allocations follow a changed invoice supplier on purchase save/edit (Malik draft rule)', async () => {
  // Draft saved under supplier2 while the allocation payload still
  // carries the old (PO) supplier: the allocation follows the bill
  // instead of blocking the save. Direct allocation CRUD above stays
  // strict (supplier mismatch 422).
  let r = await makePurchase({
    total: 500, supplier: supplier2Id,
    allocations: [{ company_id: companyA, amount: 500, supplier_id: supplierId }],
  });
  assert.equal(r.status, 201, r.text);
  const invId = r.json.id;
  assert.equal(dbNum(
    `SELECT supplier_id FROM distribution_purchase_company_allocations
      WHERE purchase_invoice_id=${invId};`), supplier2Id,
  'allocation supplier follows the invoice supplier on create');
  // Edit changes the supplier again, no allocation set resent: the
  // existing allocation moves with the bill, audited.
  purchaseSeq += 1;
  r = await api(adminToken, `/api/purchase-invoices/${invId}`, {
    method: 'PUT',
    body: {
      supplier_id: supplierId, invoice_type: 'credit', payment_method: 'cash',
      posted_date: TODAY, invoice_number: `CL-PI-CHG-${purchaseSeq}`,
      invoice_amount: 500, total_amount: 500, total_paid: 0,
      items: [{
        product_id: productId, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
        pack_purchase_price: 500, unit_purchase_price: 50, sub_total: 500,
        pack_sale_price: 1000, unit_sale_price: 100, margin: 50,
        avg_price: 50, quantity: 10,
      }],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(Number(r.json.supplier_id), supplierId);
  assert.equal(dbNum(
    `SELECT supplier_id FROM distribution_purchase_company_allocations
      WHERE purchase_invoice_id=${invId};`), supplierId,
  'allocation supplier follows the invoice supplier on edit');
  assert.equal(dbNum(
    `SELECT COUNT(*) FROM distribution_company_ledger_audit
      WHERE action='allocation_supplier_followed_invoice'
        AND entity_type='purchase_allocation';`), 1,
  'allocation supplier move audited');
});

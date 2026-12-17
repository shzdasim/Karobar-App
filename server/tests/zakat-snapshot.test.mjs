// Zakat snapshot (2026-12-14): default OFF, settings method choices,
// live capture (stock by basis, expired excluded, cash/bank per
// account, receivables, supplier payables, advance-tax toggle),
// doubtful %, liabilities modes, manual loan lines, nisab silver/gold
// with exact boundary, below-nisab zero, solar 2.577%, finalise
// immutable (edit/delete 422), revision linked draft, paid tracking,
// statement HTML/PDF, history compare, permissions, audit.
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
const SERVER_PORT = 3491;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `zakat-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
let server; let agent; let adminToken; let plainToken;
let snapshotId;
let bankAccountId;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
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
  const buf = Buffer.from(await resp.arrayBuffer());
  const text = buf.toString('utf8');
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML/PDF */ }
  return { status: resp.status, json, text, buf };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
async function setSettings(body) {
  const r = await api(adminToken, '/api/settings', { method: 'POST', body });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  return r;
}
const putDraft = (body) => api(adminToken, `/api/zakat/snapshots/${snapshotId}`,
  { method: 'PUT', body });

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');

  // Deterministic live figures:
  //  stock 900 good units (retail 100 / wholesale 80 / cost 50)
  //        + 100 expired units excluded at every basis
  //  cash 100,000 + bank 50,000; receivable 30,000; payable 15,000;
  //  advance-tax receivable 4,000.
  dbq(`INSERT INTO categories (name) VALUES ('TEST ZAKAT CAT');
       INSERT INTO brands (name) VALUES ('TEST ZAKAT BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST ZAKAT CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST ZAKAT BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price,
         pack_sale_price, unit_purchase_price, unit_sale_price, avg_price,
         whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('ZAK-A','TEST ZAK-A',10,1000,500,1000,50,100,50,800,80,${catId},${brandId},'ZAK-A-BC');`);
  const productId = Number(dbq("SELECT id FROM products WHERE product_code='ZAK-A';"));
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity,
         unit_purchase_price, unit_sale_price, whole_sale_unit_price)
       VALUES (${productId},'GOOD','2027-06-01',900,50,100,80),
              (${productId},'EXPIRED','2026-01-01',100,50,100,80);`);
  dbq('UPDATE accounts SET current_balance = 0, opening_balance = 0;');
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  dbq(`INSERT INTO accounts (name, type, opening_balance, current_balance, is_active, is_default)
       VALUES ('TEST ZAKAT BANK','bank',50000,50000,1,0);`);
  bankAccountId = Number(dbq("SELECT id FROM accounts WHERE name='TEST ZAKAT BANK';"));
  dbq(`INSERT INTO customers (name, phone) VALUES ('TEST ZAKAT CUST','03003330001');
       INSERT INTO suppliers (name, phone) VALUES ('TEST ZAKAT SUP','03004440001');`);
  const custId = Number(dbq("SELECT id FROM customers WHERE name='TEST ZAKAT CUST';"));
  const supId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST ZAKAT SUP';"));
  dbq(`INSERT INTO customer_ledgers (customer_id, entry_date, invoice_total, total_received, entry_type)
       VALUES (${custId},'2026-12-01',40000,10000,'manual');`);
  dbq(`INSERT INTO supplier_ledgers (supplier_id, entry_date, invoice_total, total_paid, entry_type)
       VALUES (${supId},'2026-12-01',20000,5000,'manual');`);
  dbq(`INSERT INTO advance_tax_entries (direction, party_type, party_id, party_name,
         invoice_type, entry_date, section, base_amount, amount, status)
       VALUES ('paid','supplier',${supId},'TEST ZAKAT SUP','purchase_invoice','2026-12-01','236H',800000,4000,'recorded');`);

  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST ZAKAT PLAIN','zakat-plain@karobar.test','${adminHash}','active');`);
  adminToken = await login('admin@example.com', 'password');
  plainToken = await login('zakat-plain@karobar.test', 'password');
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('pure maths: nisab boundary exact, below zero, solar rate', () => {
  const { computeZakat, nisabAmount } = require('../src/services/zakat.js');
  assert.equal(nisabAmount('silver', 4000, 0), 210000);
  assert.equal(nisabAmount('gold', 0, 300000), 2250000);
  const at = computeZakat({ cashBankTotal: 210000, silverPricePerTola: 4000 });
  assert.equal(at.nisab_met, 1);
  assert.equal(at.zakat_due, 5250);
  const below = computeZakat({ cashBankTotal: 209999.99, silverPricePerTola: 4000 });
  assert.equal(below.nisab_met, 0);
  assert.equal(below.zakat_due, 0);
  const solar = computeZakat({
    cashBankTotal: 210000, silverPricePerTola: 4000, anniversaryType: 'gregorian',
  });
  assert.equal(solar.rate_percent, 2.577);
  assert.equal(solar.zakat_due, 5411.7);
  const floored = computeZakat({
    cashBankTotal: 1000, supplierPayablesTotal: 5000, silverPricePerTola: 4000,
  });
  assert.equal(floored.zakatable_base, 0);
  assert.equal(floored.zakat_due, 0);
});

test('default OFF: capture 422, sale-system flags, plain user 403', async () => {
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.zakat_enabled, false);
  assert.equal(sys.json.zakat_valuation_basis, 'retail');
  assert.equal(sys.json.zakat_nisab_basis, 'silver');
  const create = await api(adminToken, '/api/zakat/snapshots',
    { method: 'POST', body: { snapshot_date: '2026-12-14' } });
  assert.equal(create.status, 422);
  assert.match(create.json.message, /switched off/);
  const plain = await api(plainToken, '/api/zakat/snapshots');
  assert.equal(plain.status, 403);
  const bad = await api(adminToken, '/api/settings',
    { method: 'POST', body: { zakat_valuation_basis: 'market' } });
  assert.equal(bad.status, 422);
});

test('enable + capture live: bases, expired excluded, per-account lines', async () => {
  await setSettings({
    zakat_enabled: 1, zakat_valuation_basis: 'retail', zakat_nisab_basis: 'silver',
    zakat_silver_price_per_tola: 4000, zakat_gold_price_per_tola: 300000,
    zakat_metal_price_date: '2026-12-14', zakat_metal_price_source: 'TEST rate',
    zakat_doubtful_percent: 0, zakat_liabilities_mode: 'due_12m',
    zakat_include_advance_tax: 0, zakat_anniversary_type: 'hijri',
    zakat_anniversary_date: '2026-12-14',
  });
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.zakat_enabled, true);
  const r = await api(adminToken, '/api/zakat/snapshots',
    { method: 'POST', body: { snapshot_date: '2026-12-14' } });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  const s = r.json.data;
  snapshotId = s.id;
  assert.equal(s.status, 'draft');
  assert.equal(s.stock_retail_value, 90000);
  assert.equal(s.stock_wholesale_value, 72000);
  assert.equal(s.stock_cost_value, 45000);
  assert.equal(s.expired_stock_value, 10000);
  assert.equal(s.stock_value, 90000);
  assert.equal(s.cash_bank_total, 150000);
  assert.equal(s.receivables_total, 30000);
  assert.equal(s.receivables_included, 30000);
  assert.equal(s.advance_tax_receivable, 4000);
  assert.equal(s.assets_total, 270000); // advance tax NOT included
  assert.equal(s.supplier_payables_total, 15000);
  assert.equal(s.liabilities_deducted, 15000);
  assert.equal(s.zakatable_base, 255000);
  assert.equal(s.nisab_amount, 210000);
  assert.equal(s.nisab_met, true);
  assert.equal(s.rate_percent, 2.5);
  assert.equal(s.zakat_due, 6375);
  const cashLines = s.lines.filter((l) => l.line_type === 'cash_bank');
  assert.ok(cashLines.some((l) => l.label === 'TEST ZAKAT BANK' && l.amount === 50000));
  assert.ok(s.lines.some((l) => l.line_type === 'receivable' && l.amount === 30000));
  assert.ok(s.lines.some((l) => l.line_type === 'supplier_payable' && l.amount === 15000));
  const adv = s.lines.find((l) => l.line_type === 'advance_tax');
  assert.equal(adv.amount, 4000);
  assert.equal(adv.included_amount, 0);
});

test('draft edits: valuation bases, doubtful, advance-tax toggle, solar', async () => {
  let r = await putDraft({ valuation_basis: 'wholesale' });
  assert.equal(r.json.data.stock_value, 72000);
  assert.equal(r.json.data.expired_stock_value, 8000);
  r = await putDraft({ valuation_basis: 'cost' });
  assert.equal(r.json.data.stock_value, 45000);
  assert.equal(r.json.data.expired_stock_value, 5000);
  r = await putDraft({ valuation_basis: 'retail', doubtful_percent: 10 });
  assert.equal(r.json.data.receivables_included, 27000);
  assert.equal(r.json.data.zakatable_base, 252000);
  r = await putDraft({ doubtful_percent: 0, include_advance_tax: true });
  assert.equal(r.json.data.assets_total, 274000);
  assert.equal(r.json.data.zakatable_base, 259000);
  r = await putDraft({ include_advance_tax: false, anniversary_type: 'gregorian' });
  assert.equal(r.json.data.rate_percent, 2.577);
  assert.equal(r.json.data.zakat_due, 6571.35);
  r = await putDraft({ anniversary_type: 'hijri' });
  assert.equal(r.json.data.zakat_due, 6375);
});

test('manual liabilities + liabilities modes', async () => {
  const manual = [
    { label: 'Bank loan', amount: 30000, due_date: '2027-06-01' },
    { label: 'Far loan', amount: 10000, due_date: '2028-06-01' },
  ];
  let r = await putDraft({ manual_liabilities: manual, liabilities_mode: 'due_12m' });
  assert.equal(r.json.data.manual_liabilities_total, 40000);
  assert.equal(r.json.data.liabilities_deducted, 45000); // supplier + near loan
  assert.equal(r.json.data.zakatable_base, 225000);
  r = await putDraft({ liabilities_mode: 'due_now' });
  assert.equal(r.json.data.liabilities_deducted, 15000); // supplier only
  assert.equal(r.json.data.zakatable_base, 255000);
  r = await putDraft({ liabilities_mode: 'none' });
  assert.equal(r.json.data.liabilities_deducted, 0);
  assert.equal(r.json.data.zakatable_base, 270000);
  const bad = await putDraft({ manual_liabilities: [{ label: '', amount: 5 }] });
  assert.equal(bad.status, 422);
});

test('nisab exact boundary + below + gold basis', async () => {
  let r = await putDraft({
    liabilities_mode: 'due_12m',
    manual_liabilities: [{ label: 'Loan', amount: 45000, due_date: '2027-01-01' }],
  });
  assert.equal(r.json.data.zakatable_base, 210000);
  assert.equal(r.json.data.nisab_met, true);
  assert.equal(r.json.data.zakat_due, 5250);
  r = await putDraft({
    manual_liabilities: [{ label: 'Loan', amount: 45000.01, due_date: '2027-01-01' }],
  });
  assert.equal(r.json.data.zakatable_base, 209999.99);
  assert.equal(r.json.data.nisab_met, false);
  assert.equal(r.json.data.zakat_due, 0);
  r = await putDraft({
    manual_liabilities: [], nisab_basis: 'gold',
  });
  assert.equal(r.json.data.nisab_amount, 2250000);
  assert.equal(r.json.data.zakat_due, 0);
  r = await putDraft({ nisab_basis: 'silver' });
  assert.equal(r.json.data.zakatable_base, 255000);
  assert.equal(r.json.data.zakat_due, 6375);
});

test('finalise needs a metal price; draft delete works', async () => {
  const r = await api(adminToken, '/api/zakat/snapshots', {
    method: 'POST',
    body: { snapshot_date: '2026-12-14', silver_price_per_tola: 0 },
  });
  assert.equal(r.status, 201);
  const id = r.json.data.id;
  const fin = await api(adminToken, `/api/zakat/snapshots/${id}/finalise`, { method: 'POST' });
  assert.equal(fin.status, 422);
  assert.match(fin.json.message, /silver price per tola/);
  const pay = await api(adminToken, `/api/zakat/snapshots/${id}/payments`,
    { method: 'POST', body: { amount: 100 } });
  assert.equal(pay.status, 422); // draft cannot take payments
  const del = await api(adminToken, `/api/zakat/snapshots/${id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
});

test('finalise freezes: edit/delete 422, payments tracked, statement', async () => {
  const fin = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/finalise`,
    { method: 'POST' });
  assert.equal(fin.status, 200, JSON.stringify(fin.json).slice(0, 300));
  assert.equal(fin.json.data.status, 'finalised');
  assert.ok(fin.json.data.finalised_at);
  const edit = await putDraft({ doubtful_percent: 50 });
  assert.equal(edit.status, 422);
  assert.match(edit.json.message, /immutable/);
  const del = await api(adminToken, `/api/zakat/snapshots/${snapshotId}`, { method: 'DELETE' });
  assert.equal(del.status, 422);
  const refinalise = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/finalise`,
    { method: 'POST' });
  assert.equal(refinalise.status, 422);

  const bankBalance = () => Number(dbq(
    `SELECT current_balance FROM accounts WHERE id=${bankAccountId};`));
  // Bank payments must name the bank account they move: unnamed 422s
  // and moves nothing (no default-bank guessing).
  let pay = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/payments`, {
    method: 'POST',
    body: { amount: 4000, payment_date: '2026-12-20', recipient: 'TEST recipient', method: 'bank' },
  });
  assert.equal(pay.status, 422, JSON.stringify(pay.json).slice(0, 300));
  assert.match(pay.json.message, /must name the account/);
  assert.equal(bankBalance(), 50000);
  pay = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/payments`, {
    method: 'POST',
    body: {
      amount: 4000, payment_date: '2026-12-20', recipient: 'TEST recipient',
      method: 'bank', account_id: bankAccountId,
    },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json).slice(0, 300));
  assert.equal(pay.json.data.paid_total, 4000);
  assert.equal(pay.json.data.remaining, 2375);
  assert.equal(bankBalance(), 46000, 'named bank account charged');
  assert.equal(pay.json.data.snapshot.payments[0].account_id, bankAccountId);
  // Cap: overpaying the remaining due is a 422, nothing moves/records.
  pay = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/payments`, {
    method: 'POST',
    body: {
      amount: 3000, payment_date: '2026-12-21', method: 'bank_deducted',
      account_id: bankAccountId,
    },
  });
  assert.equal(pay.status, 422, JSON.stringify(pay.json).slice(0, 300));
  assert.match(pay.json.message, /exceeds the zakat remaining/);
  assert.equal(bankBalance(), 46000, 'overpay attempt moved nothing');
  const afterOverpay = await api(adminToken, `/api/zakat/snapshots/${snapshotId}`);
  assert.equal(afterOverpay.json.data.paid_total, 4000);
  assert.equal(afterOverpay.json.data.payment_count, 1);
  // Exact remaining due settles it: remaining 0, no overpaid.
  pay = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/payments`, {
    method: 'POST',
    body: {
      amount: 2375, payment_date: '2026-12-21', method: 'bank_deducted',
      account_id: bankAccountId,
    },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json).slice(0, 300));
  assert.equal(pay.json.data.paid_total, 6375);
  assert.equal(pay.json.data.remaining, 0);
  assert.equal(pay.json.data.overpaid, 0);
  assert.equal(bankBalance(), 43625);
  // Fully paid: any further payment exceeds the (zero) remaining.
  pay = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/payments`, {
    method: 'POST', body: { amount: 1, payment_date: '2026-12-22', method: 'cash' },
  });
  assert.equal(pay.status, 422);
  assert.match(pay.json.message, /exceeds the zakat remaining/);
  const badMethod = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/payments`,
    { method: 'POST', body: { amount: 1, method: 'cheque' } });
  assert.equal(badMethod.status, 422);

  const html = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/statement`);
  assert.equal(html.status, 200);
  assert.match(html.text, /Zakat Statement/);
  assert.match(html.text, /52\.5 tola silver/);
  assert.match(html.text, /confirm the method with a scholar/);
  const pdf = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/statement.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.buf.subarray(0, 4).toString(), '%PDF');
});

test('revision creates linked draft; original untouched; history compares', async () => {
  const rev = await api(adminToken, `/api/zakat/snapshots/${snapshotId}/revision`,
    { method: 'POST' });
  assert.equal(rev.status, 201, JSON.stringify(rev.json).slice(0, 300));
  const draft = rev.json.data;
  assert.equal(draft.status, 'draft');
  assert.equal(draft.revision_of_id, snapshotId);
  assert.equal(draft.revision_number, 2);
  assert.equal(draft.zakat_due, 6375);
  assert.equal(draft.payments.length, 0);
  const edit = await api(adminToken, `/api/zakat/snapshots/${draft.id}`, {
    method: 'PUT',
    body: {
      snapshot_date: '2027-12-04',
      manual_liabilities: [{ label: 'Loan', amount: 55000, due_date: '2028-01-01' }],
    },
  });
  assert.equal(edit.status, 200);
  assert.equal(edit.json.data.zakatable_base, 200000);
  assert.equal(edit.json.data.zakat_due, 0); // below nisab in revision year
  const orig = await api(adminToken, `/api/zakat/snapshots/${snapshotId}`);
  assert.equal(orig.json.data.zakat_due, 6375);
  assert.equal(orig.json.data.paid_total, 6375);
  const fin = await api(adminToken, `/api/zakat/snapshots/${draft.id}/finalise`,
    { method: 'POST' });
  assert.equal(fin.status, 200);
  const hist = await api(adminToken, '/api/zakat/history');
  assert.equal(hist.json.data.length, 2);
  assert.equal(hist.json.data[0].base_change, null);
  assert.equal(hist.json.data[1].base_change, -55000);
  assert.equal(hist.json.data[1].due_change, -6375);
  const audit = dbq(
    "SELECT COUNT(*) FROM actor_events WHERE action LIKE 'zakat_%';");
  assert.ok(Number(audit) >= 6, `audit rows ${audit}`);
});

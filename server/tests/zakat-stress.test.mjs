// Zakat stress (2026-12-14): valuation bases incl. pack-only /
// batch-less / batch>product / negative prices, expiry boundary,
// negative + inactive accounts, overpaid customer / supplier advance
// exclusion, advance-tax toggle netting, doubtful rounding
// reconciliation, liabilities leap-year boundary, nisab fractional
// boundary, invalid settings/draft/payment input, concurrent finalise
// + payments, partial/over payment + delete correction, revision
// chain, statement HTML/PDF content + escaping, history.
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
const SERVER_PORT = 3493;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `zakat-stress-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
let server; let agent; let adminToken; let mainId;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(pathname, { method = 'GET', body = null, token = adminToken } = {}) {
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
const put = (id, body) => api(`/api/zakat/snapshots/${id}`, { method: 'PUT', body });

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');

  dbq(`INSERT INTO categories (name) VALUES ('TEST ZAKS CAT');
       INSERT INTO brands (name) VALUES ('TEST ZAKS BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST ZAKS CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST ZAKS BRAND';"));
  const product = (code, qty, packBuy, packSell, unitBuy, unitSell, avg, wsPack, wsUnit) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price,
           pack_sale_price, unit_purchase_price, unit_sale_price, avg_price,
           whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
         VALUES ('${code}','TEST ${code}',10,${qty},${packBuy},${packSell},${unitBuy},${unitSell},${avg},${wsPack},${wsUnit},${catId},${brandId},'${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  // A: batches 60 good + 10 expires-on-day + 20 expired, residual 10.
  const a = product('ZAKS-A', 100, 500, 1000, 50, 100, 50, 800, 80);
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity,
         unit_purchase_price, unit_sale_price, whole_sale_unit_price) VALUES
       (${a},'GOOD','2026-12-15',60,50,100,80),
       (${a},'TODAY','2026-12-14',10,50,100,80),
       (${a},'EXPIRED','2026-12-13',20,50,100,80);`);
  // B: batch-less, pack prices only, no wholesale price (retail fallback).
  product('ZAKS-B', 50, 500, 1000, 0, 0, 0, 0, 0);
  // C: batch qty (30) exceeds product qty (10) — batch authoritative.
  const c = product('ZAKS-C', 10, 50, 100, 5, 10, 5, 80, 8);
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity,
         unit_purchase_price, unit_sale_price, whole_sale_unit_price)
       VALUES (${c},'OVER','2027-06-01',30,5,10,8);`);
  // D: corrupt negative prices must never subtract from the base.
  const d = product('ZAKS-D', 10, -500, -1000, -50, -100, -50, -800, -80);
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity,
         unit_purchase_price, unit_sale_price, whole_sale_unit_price)
       VALUES (${d},'NEG','2027-06-01',10,-50,-100,-80);`);

  dbq('UPDATE accounts SET current_balance = 0, opening_balance = 0;');
  dbq("UPDATE accounts SET current_balance = -20000, opening_balance = -20000 WHERE type='cash' AND is_default=1;");
  dbq(`INSERT INTO accounts (name, type, opening_balance, current_balance, is_active, is_default) VALUES
       ('TEST ZAKS BANK','bank',300000,300000,1,0),
       ('TEST ZAKS INACTIVE','bank',999999,999999,0,0);`);

  dbq(`INSERT INTO customers (name, phone) VALUES
       ('TEST ZAKS CUST','03003330002'), ('TEST ZAKS OVERPAID','03003330003'),
       ('Walk-in Customer','03003330004');
       INSERT INTO suppliers (name, phone) VALUES
       ('TEST ZAKS SUP','03004440002'), ('TEST ZAKS ADVANCE SUP','03004440003');`);
  const cust = Number(dbq("SELECT id FROM customers WHERE name='TEST ZAKS CUST';"));
  const over = Number(dbq("SELECT id FROM customers WHERE name='TEST ZAKS OVERPAID';"));
  const walk = Number(dbq("SELECT id FROM customers WHERE name='Walk-in Customer';"));
  const sup = Number(dbq("SELECT id FROM suppliers WHERE name='TEST ZAKS SUP';"));
  const advSup = Number(dbq("SELECT id FROM suppliers WHERE name='TEST ZAKS ADVANCE SUP';"));
  // 101 one-paisa receivables for doubtful rounding reconciliation.
  for (let i = 0; i < 101; i += 1) {
    dbq(`INSERT INTO customers (name, phone) VALUES ('TEST ZAKS PAISA ${i}','0300555${String(i).padStart(4, '0')}');`);
    const pid = Number(dbq(`SELECT id FROM customers WHERE name='TEST ZAKS PAISA ${i}';`));
    dbq(`INSERT INTO customer_ledgers (customer_id, entry_date, invoice_total, total_received, entry_type)
         VALUES (${pid},'2026-12-01',0.01,0,'manual');`);
  }
  dbq(`INSERT INTO customer_ledgers (customer_id, entry_date, invoice_total, total_received, entry_type) VALUES
       (${cust},'2026-12-01',100000,20000,'manual'),
       (${over},'2026-12-01',10000,0,'manual'),
       (${walk},'2026-12-01',999999,0,'manual');`);
  dbq(`INSERT INTO customer_ledgers (customer_id, entry_date, credited_amount, entry_type)
       VALUES (${over},'2026-12-02',50000,'payment');`);
  dbq(`INSERT INTO supplier_ledgers (supplier_id, entry_date, invoice_total, total_paid, entry_type)
       VALUES (${sup},'2026-12-01',30000,0,'manual');`);
  dbq(`INSERT INTO supplier_ledgers (supplier_id, entry_date, debited_amount, entry_type)
       VALUES (${advSup},'2026-12-02',20000,'payment');`);
  dbq(`INSERT INTO advance_tax_entries (direction, party_type, party_id, party_name,
         invoice_type, entry_date, section, base_amount, amount, status) VALUES
       ('paid','supplier',${sup},'TEST ZAKS SUP','purchase_invoice','2026-12-01','236H',1200000,6000,'recorded'),
       ('paid','supplier',${sup},'TEST ZAKS SUP','purchase_return','2026-12-02','236H',200000,-1000,'recorded'),
       ('collected','customer',${cust},'TEST ZAKS CUST','sale_invoice','2026-12-01','236H',900000,4500,'recorded');`);

  const login = await api('/api/login', {
    method: 'POST', token: null, body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  adminToken = login.json.token;
  const set = await api('/api/settings', {
    method: 'POST',
    body: {
      zakat_enabled: 1, zakat_valuation_basis: 'retail', zakat_nisab_basis: 'silver',
      zakat_silver_price_per_tola: 4000, zakat_gold_price_per_tola: 300000,
      zakat_doubtful_percent: 0, zakat_liabilities_mode: 'due_12m',
      zakat_include_advance_tax: 0, zakat_anniversary_type: 'hijri',
    },
  });
  assert.equal(set.status, 200, JSON.stringify(set.json).slice(0, 300));
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('capture: bases, expiry boundary, negative prices/accounts, exclusions', async () => {
  const r = await api('/api/zakat/snapshots', {
    method: 'POST',
    body: { snapshot_date: '2026-12-14', title: 'Stress <script>alert(1)</script>' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  const s = r.json.data;
  mainId = s.id;
  // A 80 units incl. expires-today + residual; B 50 pack-only;
  // C 30 batch-authoritative; D negative prices clamped to 0.
  assert.equal(s.stock_retail_value, 13300); // 8000+5000+300+0
  assert.equal(s.stock_wholesale_value, 11640); // 6400+5000(fallback)+240+0 = 11640
  assert.equal(s.stock_cost_value, 6650); // 4000+2500+150+0
  assert.equal(s.expired_stock_value, 2000);
  assert.equal(s.cash_bank_total, 280000); // -20k cash + 300k bank, inactive excluded
  assert.equal(s.receivables_total, 80001.01); // 80k + 101 paisa; overpaid/walk-in out
  assert.equal(s.supplier_payables_total, 30000); // advance supplier out
  assert.equal(s.advance_tax_receivable, 5000); // paid net of return, collected ignored
  assert.equal(s.assets_total, 373301.01); // advance tax not counted
  assert.equal(s.zakatable_base, 343301.01);
  assert.equal(s.zakat_due, 8582.53);
  const stock = s.lines.find((l) => l.line_type === 'stock');
  assert.equal(stock.quantity, 170); // 80+50+30+10
});

test('valuation bases + doubtful 100 + advance-tax toggle', async () => {
  let r = await put(mainId, { valuation_basis: 'wholesale' });
  assert.equal(r.json.data.stock_value, 11640);
  assert.equal(r.json.data.expired_stock_value, 1600);
  r = await put(mainId, { valuation_basis: 'cost' });
  assert.equal(r.json.data.stock_value, 6650);
  assert.equal(r.json.data.expired_stock_value, 1000);
  r = await put(mainId, { valuation_basis: 'retail', doubtful_percent: 100 });
  assert.equal(r.json.data.receivables_included, 0);
  assert.equal(r.json.data.assets_total, 293300);
  r = await put(mainId, { doubtful_percent: 50 });
  // Total-level: 80001.01 * 50% = 40000.5 (r2). Per-line included
  // amounts must reconcile to the same paisa, not drift by rounding.
  assert.equal(r.json.data.receivables_included, 40000.5);
  const lineSum = Math.round(r.json.data.lines
    .filter((l) => l.line_type === 'receivable')
    .reduce((sum, l) => sum + l.included_amount, 0) * 100) / 100;
  assert.equal(lineSum, 40000.5);
  const counted = Math.round(r.json.data.lines
    .filter((l) => ['stock', 'cash_bank', 'receivable', 'advance_tax'].includes(l.line_type))
    .reduce((sum, l) => sum + l.included_amount, 0) * 100) / 100;
  assert.equal(counted, r.json.data.assets_total);
  r = await put(mainId, { doubtful_percent: 0, include_advance_tax: true });
  assert.equal(r.json.data.assets_total, 378301.01);
  r = await put(mainId, { include_advance_tax: false });
  assert.equal(r.json.data.assets_total, 373301.01);
});

test('liabilities: leap-year 12m boundary, due_now, none, negative base', () => {
  const { computeZakat, addMonths } = require('../src/services/zakat.js');
  assert.equal(addMonths('2024-02-29', 12), '2025-02-28');
  const leap = computeZakat({
    cashBankTotal: 300000, silverPricePerTola: 4000, snapshotDate: '2024-02-29',
    manualLiabilities: [
      { amount: 10000, due_date: '2025-02-28' },
      { amount: 20000, due_date: '2025-03-01' },
    ],
  });
  assert.equal(leap.liabilities_deducted, 10000);
  const neg = computeZakat({
    cashBankTotal: -50000, receivablesTotal: -1000, supplierPayablesTotal: -2000,
    manualLiabilities: [{ amount: -5000, due_date: null }],
    silverPricePerTola: 4000,
  });
  assert.equal(neg.receivables_included, 0);
  assert.equal(neg.liabilities_deducted, 0);
  assert.equal(neg.zakatable_base, 0);
  assert.equal(neg.zakat_due, 0);
});

test('nisab fractional boundary + invalid input is loud 422', async () => {
  let r = await put(mainId, { silver_price_per_tola: 4000.01 });
  assert.equal(r.json.data.nisab_amount, 210000.53);
  r = await put(mainId, { silver_price_per_tola: 4000 });
  assert.equal(r.json.data.nisab_amount, 210000);
  for (const body of [
    { valuation_basis: 'market' }, { doubtful_percent: 101 },
    { doubtful_percent: -1 }, { silver_price_per_tola: -5 },
    { snapshot_date: '2026-02-30' },
    { manual_liabilities: [{ label: 'Loan', amount: -1 }] },
    { manual_liabilities: [{ label: 'Loan', amount: 1, due_date: '2026-13-01' }] },
  ]) {
    const bad = await put(mainId, body);
    assert.equal(bad.status, 422, JSON.stringify(body));
  }
  // Settings: impossible calendar dates and null numerics must not
  // silently store / 500.
  for (const body of [
    { zakat_anniversary_date: '2026-02-30' },
    { zakat_metal_price_date: '2026-02-30' },
    { zakat_doubtful_percent: null },
    { zakat_silver_price_per_tola: null },
  ]) {
    const bad = await api('/api/settings', { method: 'POST', body });
    assert.equal(bad.status, 422, JSON.stringify(body));
  }
});

test('concurrent finalise: exactly one wins; immutable after', async () => {
  const results = await Promise.all(Array.from({ length: 5 },
    () => api(`/api/zakat/snapshots/${mainId}/finalise`, { method: 'POST' })));
  assert.equal(results.filter((r) => r.status === 200).length, 1,
    results.map((r) => r.status).join(','));
  assert.equal(results.filter((r) => r.status === 422).length, 4);
  const edit = await put(mainId, { doubtful_percent: 10 });
  assert.equal(edit.status, 422);
  const del = await api(`/api/zakat/snapshots/${mainId}`, { method: 'DELETE' });
  assert.equal(del.status, 422);
});

test('payments: concurrent partials, overpay, delete correction, invalid', async () => {
  const results = await Promise.all(Array.from({ length: 10 },
    () => api(`/api/zakat/snapshots/${mainId}/payments`, {
      method: 'POST', body: { amount: 100, payment_date: '2026-12-20', method: 'cash' },
    })));
  assert.ok(results.every((r) => r.status === 201),
    results.map((r) => r.status).join(','));
  let snap = (await api(`/api/zakat/snapshots/${mainId}`)).json.data;
  assert.equal(snap.paid_total, 1000);
  assert.equal(snap.remaining, 7582.53);
  const bankId = Number(dbq("SELECT id FROM accounts WHERE name='TEST ZAKS BANK';"));
  // Cap: paying more than the remaining due 422s (named bank or not).
  const over = await api(`/api/zakat/snapshots/${mainId}/payments`, {
    method: 'POST',
    body: {
      amount: 9000, payment_date: '2026-12-21', recipient: '<b>Recipient</b>',
      method: 'bank', account_id: bankId,
    },
  });
  assert.equal(over.status, 422, JSON.stringify(over.json).slice(0, 300));
  assert.match(over.json.message, /exceeds the zakat remaining/);
  // Exact remaining due via the named bank settles it, no overpaid.
  const exact = await api(`/api/zakat/snapshots/${mainId}/payments`, {
    method: 'POST',
    body: {
      amount: 7582.53, payment_date: '2026-12-21',
      recipient: '<b>Recipient</b>', method: 'bank', account_id: bankId,
    },
  });
  assert.equal(exact.status, 201, JSON.stringify(exact.json).slice(0, 300));
  assert.equal(exact.json.data.paid_total, 8582.53);
  assert.equal(exact.json.data.remaining, 0);
  assert.equal(exact.json.data.overpaid, 0);
  for (const body of [
    { amount: 0 }, { amount: -5 }, { amount: 0.001 },
    { amount: 1, payment_date: '2026-02-30' }, { amount: 1, method: 'cheque' },
  ]) {
    const bad = await api(`/api/zakat/snapshots/${mainId}/payments`,
      { method: 'POST', body });
    assert.equal(bad.status, 422, JSON.stringify(body));
  }
  const wrongSnap = await api(`/api/zakat/snapshots/${mainId + 999}/payments/${exact.json.data.payment_id}`,
    { method: 'DELETE' });
  assert.equal(wrongSnap.status, 404);
  const del = await api(`/api/zakat/snapshots/${mainId}/payments/${exact.json.data.payment_id}`,
    { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(del.json.data.paid_total, 1000);
  assert.equal(del.json.data.remaining, 7582.53);
  snap = (await api(`/api/zakat/snapshots/${mainId}`)).json.data;
  assert.equal(snap.payment_count, 10);
});

test('statement HTML escaped + PDF text inspected', async () => {
  const html = await api(`/api/zakat/snapshots/${mainId}/statement`);
  assert.equal(html.status, 200);
  assert.match(html.text, /Zakat Statement/);
  assert.doesNotMatch(html.text, /<script>alert\(1\)<\/script>/);
  assert.match(html.text, /&lt;script&gt;/);
  assert.match(html.text, /343,301\.01/);
  assert.match(html.text, /8,582\.53/);
  const pdf = await api(`/api/zakat/snapshots/${mainId}/statement.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.buf.subarray(0, 4).toString(), '%PDF');
  const pdfPath = path.join(scratchDir, 'zakat-statement.pdf');
  fs.writeFileSync(pdfPath, pdf.buf);
  const text = execFileSync('pdftotext', [pdfPath, '-'], { encoding: 'utf8' });
  assert.match(text, /Zakat Statement/);
  assert.match(text, /343,301\.01/);
  assert.match(text, /8,582\.53/);
  assert.match(text, /confirm the method with a scholar/);
});

test('revision chain + history', async () => {
  const rev1 = await api(`/api/zakat/snapshots/${mainId}/revision`, { method: 'POST' });
  assert.equal(rev1.status, 201);
  assert.equal(rev1.json.data.revision_number, 2);
  assert.equal(rev1.json.data.payments.length, 0);
  const fin1 = await api(`/api/zakat/snapshots/${rev1.json.data.id}/finalise`, { method: 'POST' });
  assert.equal(fin1.status, 200);
  const rev2 = await api(`/api/zakat/snapshots/${rev1.json.data.id}/revision`, { method: 'POST' });
  assert.equal(rev2.status, 201);
  assert.equal(rev2.json.data.revision_number, 3);
  assert.equal(rev2.json.data.revision_of_id, rev1.json.data.id);
  const orig = (await api(`/api/zakat/snapshots/${mainId}`)).json.data;
  assert.equal(orig.zakat_due, 8582.53);
  assert.equal(orig.paid_total, 1000);
  const hist = await api('/api/zakat/history');
  assert.equal(hist.json.data.length, 2); // original + finalised revision
  assert.equal(hist.json.data[1].base_change, 0);
  assert.equal(hist.json.data[1].due_change, 0);
  // Draft revision cannot take payments or be revised again.
  const pay = await api(`/api/zakat/snapshots/${rev2.json.data.id}/payments`,
    { method: 'POST', body: { amount: 1 } });
  assert.equal(pay.status, 422);
  const revDraft = await api(`/api/zakat/snapshots/${rev2.json.data.id}/revision`, { method: 'POST' });
  assert.equal(revDraft.status, 422);
});

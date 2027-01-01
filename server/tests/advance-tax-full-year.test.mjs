// Advance tax 236H full-year stress (2026-12-14, Malik): simulate a
// whole calendar year of purchases + wholesale/retail sales across
// ATL/non-ATL/unknown/exempt and charge/absorb/none, returns, edit,
// reverse, CPR, deposits — then reconcile ledger, annual year-end
// report (month/supplier/customer), CSV/PDF export and profit KPIs
// against an independent money model.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3468;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `advtax-year-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let productId; let seq = 0;
const cust = {}; const sup = {};

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(pathname, { method = 'GET', body = null } = {}) {
  const h = { Authorization: `Bearer ${adminToken}` };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const buf = Buffer.from(await resp.arrayBuffer());
  const text = buf.toString('utf8');
  let json = {};
  try { json = JSON.parse(text); } catch { /* CSV/PDF */ }
  return { status: resp.status, json, text, buf, type: resp.headers.get('content-type') || '' };
}
const line = (qty, price) => ({ product_id: productId, pack_size: 10, quantity: qty, price, sub_total: qty * price });
function sale(customerId, saleType, qty, price, date, extra = {}) {
  const gross = qty * price;
  return api('/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'debit', sale_type: saleType, wholesale_type: 'unit',
      customer_id: customerId, date, payment_method: 'cash',
      gross_amount: gross, total: Math.round(gross), total_receive: Math.round(gross),
      items: [line(qty, price)], ...extra,
    },
  });
}
function purchase(supplierId, units, date, extra = {}) {
  const goods = units * 50;
  return api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
      posted_date: date, invoice_number: `YEAR-PI-${++seq}`,
      invoice_amount: goods, total_amount: goods, total_paid: goods,
      items: [{
        product_id: productId, pack_size: 10, pack_quantity: units / 10, unit_quantity: units,
        pack_purchase_price: 500, unit_purchase_price: 50, sub_total: goods,
        pack_sale_price: 1000, unit_sale_price: 100, margin: 50, avg_price: 50, quantity: units,
      }],
      ...extra,
    },
  });
}
const must201 = (r, label) => assert.equal(r.status, 201, `${label}: ${JSON.stringify(r.json).slice(0, 300)}`);

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('YEAR CAT');
       INSERT INTO brands (name) VALUES ('YEAR BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='YEAR CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='YEAR BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('YEAR-A','TEST YEAR-A',10,1000000,500,1000,50,100,800,80,${catId},${brandId},'YEAR-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='YEAR-A';"));
  for (const atl of ['atl', 'non_atl', 'unknown', 'exempt']) {
    dbq(`INSERT INTO customers (name, phone, atl_status, tax_number, customer_type)
         VALUES ('YEAR CUST ${atl}','03003330001','${atl}','35202-2222222-2','wholesale');`);
    cust[atl] = Number(dbq(`SELECT id FROM customers WHERE name='YEAR CUST ${atl}';`));
  }
  for (const name of ['MAIN', 'EXTRA']) {
    dbq(`INSERT INTO suppliers (name, phone, atl_status, tax_number)
         VALUES ('YEAR SUP ${name}','03004440001','atl','35202-3333333-3');`);
    sup[name] = Number(dbq(`SELECT id FROM suppliers WHERE name='YEAR SUP ${name}';`));
  }
  dbq("UPDATE accounts SET current_balance = 10000000, opening_balance = 10000000 WHERE type='cash' AND is_default=1;");
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  adminToken = (await login.json()).token;
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 10000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  const set = await api('/api/settings', {
    method: 'POST',
    body: {
      advance_tax_enabled: 1, advance_tax_shop_atl: 1,
      advance_tax_atl_rate: 0.5, advance_tax_non_atl_rate: 2.5,
      advance_tax_wholesale_mode: 'charge', advance_tax_purchase_record: 1,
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

// Independent model for the simulated year (see header):
// monthly: purchase 10000 -> paid 50; wholesale ATL 8000 -> 40 charge;
// non-ATL 4000 -> 100 charge; unknown 2000 -> 50 absorb;
// exempt + retail -> 0. Extras in Feb net +15 paid, +10 collected.
const MODEL = {
  paid: 615, collected: 2290, charged: 1690, absorbed: 600,
  deposits: 2000, receivable: 615, payable: 290,
};

test('simulate full year: 12 months purchases + wholesale/retail sales', async () => {
  for (let m = 1; m <= 12; m += 1) {
    const date = `2026-${String(m).padStart(2, '0')}-15`;
    const p = await purchase(sup.MAIN, 200, date, {
      advance_tax_cpr_no: `CPR-YEAR-${String(m).padStart(2, '0')}`,
      total_amount: 10050, total_paid: 10050,
    });
    must201(p, `purchase ${date}`);
    assert.equal(Number(dbq(`SELECT advance_tax_amount FROM purchase_invoices WHERE id=${p.json.id};`)), 50);
    const wAtl = await sale(cust.atl, 'wholesale', 100, 80, date, { total: 8040, total_receive: 8040 });
    must201(wAtl, `wholesale atl ${date}`);
    assert.equal(wAtl.json.advance_tax.amount, 40);
    const wNon = await sale(cust.non_atl, 'wholesale', 50, 80, date, { total: 4100, total_receive: 4100 });
    must201(wNon, `wholesale non-atl ${date}`);
    assert.equal(wNon.json.advance_tax.amount, 100);
    const wAbs = await sale(cust.unknown, 'wholesale', 25, 80, date, { advance_tax_mode: 'absorb' });
    must201(wAbs, `wholesale absorb ${date}`);
    assert.equal(wAbs.json.advance_tax.amount, 50);
    assert.match(wAbs.json.advance_tax_warning, /unknown/i);
    const wEx = await sale(cust.exempt, 'wholesale', 10, 80, date);
    must201(wEx, `wholesale exempt ${date}`);
    assert.equal(wEx.json.advance_tax, null);
    const wNone = await sale(cust.atl, 'wholesale', 10, 80, date, { advance_tax_mode: 'none' });
    must201(wNone, `wholesale none ${date}`);
    assert.equal(Number(dbq(`SELECT advance_tax_amount FROM sale_invoices WHERE id=${wNone.json.id};`)), 0);
    const retail = await sale(cust.non_atl, 'retail', 10, 100, date, { advance_tax_mode: 'charge' });
    must201(retail, `retail ${date}`);
    assert.equal(Number(dbq(`SELECT advance_tax_amount FROM sale_invoices WHERE id=${retail.json.id};`)), 0);
  }
});

test('extras: edit, sale return, reverse, purchase return net into model', async () => {
  const date = '2026-02-20';
  const w = await sale(cust.atl, 'wholesale', 100, 80, date, { total: 8040, total_receive: 8040 });
  must201(w, 'extra sale');
  const put = await api(`/api/sale-invoices/${w.json.id}`, {
    method: 'PUT',
    body: {
      invoice_type: 'debit', sale_type: 'wholesale', wholesale_type: 'unit',
      customer_id: cust.atl, date, payment_method: 'cash',
      posted_number: w.json.posted_number,
      gross_amount: 4000, total: 4020, total_receive: 4020, items: [line(50, 80)],
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 300));
  assert.equal(put.json.advance_tax.amount, 20);
  const ret = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: cust.atl, sale_invoice_id: w.json.id, date: '2026-02-21',
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 25, unit_sale_price: 80 }],
    },
  });
  must201(ret, 'extra sale return'); // advance reduction 10 -> net +10
  const revSale = await sale(cust.atl, 'wholesale', 100, 80, date, { total: 8040, total_receive: 8040 });
  must201(revSale, 'reverse sale');
  const rev = await api(`/api/sale-invoices/${revSale.json.id}/reverse`, {
    method: 'POST', body: { reason: 'full-year test reversal' },
  });
  assert.equal(rev.status, 200, JSON.stringify(rev.json).slice(0, 300));
  const p = await purchase(sup.EXTRA, 100, date, { total_amount: 5025, total_paid: 5025 });
  must201(p, 'extra purchase'); // paid 25
  const pret = await api('/api/purchase-returns', {
    method: 'POST',
    body: {
      supplier_id: sup.EXTRA, purchase_invoice_id: p.json.id, date: '2026-02-21',
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{
        product_id: productId, pack_size: 10, return_pack_quantity: 4,
        return_unit_quantity: 40, pack_purchase_price: 500, unit_purchase_price: 50,
      }],
    },
  });
  must201(pret, 'extra purchase return'); // credit 10 -> net paid +15
});

test('deposits + CPR during year', async () => {
  const entries = await api('/api/advance-tax/entries?from=2026-01-01&to=2026-12-31&direction=paid');
  assert.equal(entries.status, 200);
  const withCpr = entries.json.data.filter((e) => String(e.cpr_no || '').startsWith('CPR-YEAR-'));
  assert.equal(withCpr.length, 12);
  const cpr = await api(`/api/advance-tax/entries/${withCpr[0].id}/cpr`, {
    method: 'PUT', body: { cpr_no: 'CPR-YEAR-FINAL' },
  });
  assert.equal(cpr.status, 200);
  for (const [amount, date, challan] of [[1000, '2026-07-20', 'CH-YEAR-1'], [1000, '2026-12-20', 'CH-YEAR-2']]) {
    const dep = await api('/api/advance-tax/deposits', {
      method: 'POST', body: { amount, date, challan_no: challan, cpr_no: `CPR-${challan}` },
    });
    assert.equal(dep.status, 201, JSON.stringify(dep.json).slice(0, 300));
  }
  const over = await api('/api/advance-tax/deposits', {
    method: 'POST', body: { amount: MODEL.payable + 1, date: '2026-12-21' },
  });
  assert.equal(over.status, 422);
});

test('year-end annual report reconciles ledger + model', async () => {
  const a = await api('/api/advance-tax/annual?year=2026');
  assert.equal(a.status, 200, JSON.stringify(a.json).slice(0, 300));
  assert.equal(a.json.paid_total, MODEL.paid);
  assert.equal(a.json.collected_total, MODEL.collected);
  assert.equal(a.json.charged_total, MODEL.charged);
  assert.equal(a.json.absorbed_total, MODEL.absorbed);
  assert.equal(a.json.deposits_made_total, MODEL.deposits);
  assert.equal(a.json.receivable_balance, MODEL.receivable);
  assert.equal(a.json.payable_balance, MODEL.payable);
  assert.equal(a.json.opening.receivable, 0);
  assert.equal(a.json.opening.payable, 0);
  assert.equal(a.json.by_month.length, 12);
  const jan = a.json.by_month[0];
  assert.deepEqual([jan.paid, jan.collected, jan.absorbed, jan.deposited], [50, 190, 50, 0]);
  const feb = a.json.by_month[1];
  assert.deepEqual([feb.paid, feb.collected], [65, 200]);
  assert.equal(a.json.by_month[6].deposited, 1000); // July
  assert.equal(a.json.by_month[11].deposited, 1000); // December
  const monthPaid = a.json.by_month.reduce((s, m) => s + m.paid, 0);
  const monthCollected = a.json.by_month.reduce((s, m) => s + m.collected, 0);
  assert.equal(monthPaid, MODEL.paid);
  assert.equal(monthCollected, MODEL.collected);
  const byName = (rows) => Object.fromEntries(rows.map((r) => [r.party_name, r.amount_total]));
  assert.deepEqual(byName(a.json.by_supplier), { 'YEAR SUP MAIN': 600, 'YEAR SUP EXTRA': 15 });
  assert.deepEqual(byName(a.json.by_customer), {
    'YEAR CUST atl': 490, 'YEAR CUST non_atl': 1200, 'YEAR CUST unknown': 600,
  });
  assert.equal(a.json.deposits.length, 2);
  // Ledger direct reconcile.
  assert.equal(Number(dbq("SELECT COALESCE(SUM(amount),0) FROM advance_tax_entries WHERE direction='paid';")), MODEL.paid);
  assert.equal(Number(dbq("SELECT COALESCE(SUM(amount),0) FROM advance_tax_entries WHERE direction='collected';")), MODEL.collected);
  assert.equal(Number(dbq("SELECT COALESCE(SUM(deposited_amount),0) FROM advance_tax_entries WHERE direction='collected';")), MODEL.deposits);
  // Summary endpoint agrees for the year range.
  const s = await api('/api/advance-tax/summary?from=2026-01-01&to=2026-12-31');
  assert.equal(s.json.paid_total, MODEL.paid);
  assert.equal(s.json.collected_total, MODEL.collected);
  assert.equal(s.json.receivable_balance, MODEL.receivable);
  assert.equal(s.json.payable_balance, MODEL.payable);
  // Bad year rejected.
  assert.equal((await api('/api/advance-tax/annual?year=99')).status, 422);
});

test('annual CSV + PDF export content', async () => {
  const csv = await api('/api/advance-tax/export?kind=annual&year=2026');
  assert.equal(csv.status, 200);
  assert.match(csv.type, /text\/csv/);
  assert.match(csv.text, /Year-End Report 2026/);
  assert.match(csv.text, /Paid on purchases \(receivable\),615\.00/);
  assert.match(csv.text, /Closing payable to FBR,290\.00/);
  assert.match(csv.text, /YEAR SUP MAIN/);
  assert.match(csv.text, /YEAR CUST non_atl/);
  assert.match(csv.text, /CH-YEAR-1/);
  const pdf = await api('/api/advance-tax/export?kind=annual-pdf&year=2026');
  assert.equal(pdf.status, 200);
  assert.match(pdf.type, /application\/pdf/);
  assert.equal(pdf.buf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.buf.length > 2000, `pdf size ${pdf.buf.length}`);
  fs.writeFileSync(path.join(scratchDir, 'annual.pdf'), pdf.buf);
});

test('profit KPIs for the year exclude advance tax, absorbed is cost', async () => {
  const profit = await api('/api/reports/net-profit?from=2026-01-01&to=2026-12-31');
  assert.equal(profit.status, 200, JSON.stringify(profit.json).slice(0, 300));
  const k = profit.json.kpis;
  assert.equal(k.advance_tax_collected, MODEL.charged); // KPI = charge-mode; +absorbed = collected
  assert.equal(k.advance_tax_absorbed, MODEL.absorbed);
  assert.equal(k.advance_tax_paid, MODEL.paid);
  assert.ok(k.net_sales < k.invoiced_sales);
});

test('shop non-ATL purchase rate 2.5% (next year, annual 2026 unchanged)', async () => {
  const set = await api('/api/settings', { method: 'POST', body: { advance_tax_shop_atl: 0 } });
  assert.equal(set.status, 200);
  const p = await purchase(sup.MAIN, 40, '2027-01-15', { total_amount: 2050, total_paid: 2050 });
  must201(p, 'non-atl shop purchase'); // 2000 x 2.5% = 50
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM purchase_invoices WHERE id=${p.json.id};`)), 50);
  assert.equal(Number(dbq(`SELECT advance_tax_rate FROM purchase_invoices WHERE id=${p.json.id};`)), 2.5);
  const a = await api('/api/advance-tax/annual?year=2026');
  assert.equal(a.json.paid_total, MODEL.paid);
  const a27 = await api('/api/advance-tax/annual?year=2027');
  assert.equal(a27.json.paid_total, 50);
  assert.equal(a27.json.opening.receivable, MODEL.receivable);
  assert.equal(a27.json.receivable_balance, MODEL.receivable + 50);
});

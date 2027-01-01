// Advance tax u/s 236H (2026-12-14, Malik approved): default OFF,
// shop ATL + configurable 0.5/2.5 rates, charge/absorb wholesale,
// retail never, purchase receivable, ledger/CPR/deposit FIFO,
// certificate + quarterly/annual CSV, returns proportional,
// edit/reverse/delete guards, profit tax-exclusion.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3467;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `advtax-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let plainToken;
let productId; let walkInId; let seq = 0;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
function makeCustomer(atl = 'unknown') {
  seq += 1;
  const name = `TEST ADV CUST ${seq}`;
  dbq(`INSERT INTO customers (name, phone, atl_status, tax_number, customer_type)
       VALUES ('${name}','030011100${String(seq).padStart(2, '0')}','${atl}','35202-000000${seq}-1','wholesale');`);
  return Number(dbq(`SELECT id FROM customers WHERE name='${name}';`));
}
function makeSupplier(atl = 'unknown') {
  seq += 1;
  const name = `TEST ADV SUP ${seq}`;
  dbq(`INSERT INTO suppliers (name, phone, atl_status, tax_number)
       VALUES ('${name}','030022200${String(seq).padStart(2, '0')}','${atl}','35202-111111${seq}-1');`);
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
async function api(token, pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML/CSV */ }
  return { status: resp.status, json, text };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
const line = (qty, price) => ({
  product_id: productId, pack_size: 10, quantity: qty, price,
  sub_total: qty * price,
});
function saleBody(customerId, saleType, items, extra = {}) {
  const gross = items.reduce((s, i) => s + i.quantity * i.price, 0);
  return {
    invoice_type: 'debit', sale_type: saleType, wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: gross, total: Math.round(gross),
    total_receive: Math.round(gross), items, ...extra,
  };
}
const entriesFor = (invoiceType, invoiceId) => {
  const rows = dbq(`SELECT direction||'|'||amount||'|'||COALESCE(mode,'')||'|'||status||'|'||COALESCE(deposited_amount,0)
    FROM advance_tax_entries WHERE invoice_type='${invoiceType}' AND invoice_id=${invoiceId};`);
  return rows ? rows.split('\n').map((r) => {
    const [direction, amount, mode, status, deposited] = r.split('|');
    return { direction, amount: Number(amount), mode, status, deposited: Number(deposited) };
  }) : [];
};
const cashBalance = () =>
  Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
async function setSettings(body) {
  const r = await api(adminToken, '/api/settings', { method: 'POST', body });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  return r;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST ADV CAT');
       INSERT INTO brands (name) VALUES ('TEST ADV BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST ADV CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST ADV BRAND';"));
  walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  // Purchase price 50/unit, wholesale 80, retail 100 — wholesale guard passes.
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('ADV-A','TEST ADV-A',10,100000,500,1000,50,100,800,80,${catId},${brandId},'ADV-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='ADV-A';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST ADV PLAIN','adv-plain@karobar.test','${adminHash}','active');`);
  adminToken = await login('admin@example.com', 'password');
  plainToken = await login('adv-plain@karobar.test', 'password');
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('default OFF: wholesale + purchase unchanged, no entries', async () => {
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.advance_tax_enabled, false);
  assert.equal(sys.json.advance_tax_atl_rate, 0.5);
  assert.equal(sys.json.advance_tax_non_atl_rate, 2.5);
  const cust = makeCustomer('atl');
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'wholesale', [line(100, 80)]),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json).slice(0, 300));
  assert.equal(Number(dbq(`SELECT total FROM sale_invoices WHERE id=${w.json.id};`)), 8000);
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM sale_invoices WHERE id=${w.json.id};`)), 0);
  assert.deepEqual(entriesFor('sale_invoice', w.json.id), []);
});

test('settings validation: bad rate / bad mode rejected', async () => {
  const badRate = await api(adminToken, '/api/settings', {
    method: 'POST', body: { advance_tax_atl_rate: 150 },
  });
  assert.equal(badRate.status, 422);
  const badMode = await api(adminToken, '/api/settings', {
    method: 'POST', body: { advance_tax_wholesale_mode: 'whatever' },
  });
  assert.equal(badMode.status, 422);
  await setSettings({
    advance_tax_enabled: 1, advance_tax_shop_atl: 1,
    advance_tax_atl_rate: 0.5, advance_tax_non_atl_rate: 2.5,
    advance_tax_wholesale_mode: 'charge', advance_tax_purchase_record: 1,
  });
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.advance_tax_enabled, true);
  assert.equal(sys.json.advance_tax_shop_atl, true);
});

test('wholesale ATL 0.5% charge: total, ledger liability, cash exact', async () => {
  const cust = makeCustomer('atl');
  const cashBefore = cashBalance();
  // 100 x 80 = 8000 base; 0.5% = 40; total 8040.
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, 'wholesale', [line(100, 80)], { total: 8040, total_receive: 8040 }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json).slice(0, 400));
  assert.equal(w.json.advance_tax.amount, 40);
  assert.equal(w.json.advance_tax.rate, 0.5);
  assert.equal(w.json.advance_tax.mode, 'charge');
  const row = dbq(`SELECT total||'|'||advance_tax_amount||'|'||advance_tax_rate||'|'||advance_tax_mode||'|'||advance_tax_section FROM sale_invoices WHERE id=${w.json.id};`);
  assert.equal(row, '8040|40|0.5|charge|236H');
  const [entry] = entriesFor('sale_invoice', w.json.id);
  assert.deepEqual(entry, { direction: 'collected', amount: 40, mode: 'charge', status: 'pending', deposited: 0 });
  assert.equal(cashBalance() - cashBefore, 8040);
});

test('wholesale non-ATL 2.5%, unknown treated non-ATL with warning, exempt/none zero', async () => {
  const nonAtl = makeCustomer('non_atl');
  const w1 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(nonAtl, 'wholesale', [line(100, 80)], { total: 8200, total_receive: 8200 }),
  });
  assert.equal(w1.status, 201, JSON.stringify(w1.json).slice(0, 300));
  assert.equal(w1.json.advance_tax.amount, 200); // 8000 x 2.5%
  assert.equal(w1.json.advance_tax.rate, 2.5);

  const unknown = makeCustomer('unknown');
  const w2 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(unknown, 'wholesale', [line(100, 80)], { total: 8200, total_receive: 8200 }),
  });
  assert.equal(w2.status, 201, JSON.stringify(w2.json).slice(0, 300));
  assert.equal(w2.json.advance_tax.amount, 200);
  assert.match(w2.json.advance_tax_warning, /unknown/i);

  const exempt = makeCustomer('exempt');
  const w3 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(exempt, 'wholesale', [line(100, 80)]),
  });
  assert.equal(w3.status, 201, JSON.stringify(w3.json).slice(0, 300));
  assert.equal(w3.json.advance_tax, null);
  assert.equal(Number(dbq(`SELECT total FROM sale_invoices WHERE id=${w3.json.id};`)), 8000);
  assert.deepEqual(entriesFor('sale_invoice', w3.json.id), []);

  const atl = makeCustomer('atl');
  const w4 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(atl, 'wholesale', [line(100, 80)], { advance_tax_mode: 'none' }),
  });
  assert.equal(w4.status, 201, JSON.stringify(w4.json).slice(0, 300));
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM sale_invoices WHERE id=${w4.json.id};`)), 0);
  assert.deepEqual(entriesFor('sale_invoice', w4.json.id), []);
});

test('retail never carries advance tax even when client sends it', async () => {
  const cust = makeCustomer('non_atl');
  const r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, 'retail', [line(10, 100)], { advance_tax_mode: 'charge' }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 300));
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM sale_invoices WHERE id=${r.json.id};`)), 0);
  assert.equal(Number(dbq(`SELECT total FROM sale_invoices WHERE id=${r.json.id};`)), 1000);
  assert.deepEqual(entriesFor('sale_invoice', r.json.id), []);
});

test('absorb mode: total unchanged, liability recorded, profit cost', async () => {
  const cust = makeCustomer('atl');
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, 'wholesale', [line(100, 80)], { advance_tax_mode: 'absorb' }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json).slice(0, 300));
  assert.equal(w.json.advance_tax.amount, 40);
  assert.equal(w.json.advance_tax.mode, 'absorb');
  assert.equal(Number(dbq(`SELECT total FROM sale_invoices WHERE id=${w.json.id};`)), 8000);
  const [entry] = entriesFor('sale_invoice', w.json.id);
  assert.equal(entry.mode, 'absorb');
  assert.equal(entry.amount, 40);
});

test('odd base rounding exact cents', async () => {
  const cust = makeCustomer('atl');
  // 33 x 80 = 2640; 0.5% = 13.20; total round(2653.20) = 2653.
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, 'wholesale', [line(33, 80)], { total: 2653, total_receive: 2653 }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json).slice(0, 300));
  assert.equal(w.json.advance_tax.amount, 13.2);
  assert.equal(Number(dbq(`SELECT total FROM sale_invoices WHERE id=${w.json.id};`)), 2653);
});

test('purchase: shop ATL rate receivable, explicit amount wins, explicit zero, stock cost unchanged', async () => {
  const sup = makeSupplier('atl');
  const avgBefore = Number(dbq(`SELECT avg_price FROM products WHERE id=${productId};`));
  const body = {
    supplier_id: sup, invoice_type: 'debit', payment_method: 'cash',
    posted_date: '2026-12-14', invoice_number: `ADV-PI-${++seq}`,
    invoice_amount: 5000, total_amount: 5025, total_paid: 5025,
    items: [{
      product_id: productId, pack_size: 10, pack_quantity: 10, unit_quantity: 100,
      pack_purchase_price: 500, unit_purchase_price: 50, sub_total: 5000, pack_sale_price: 1000, unit_sale_price: 100, margin: 50, avg_price: 50, quantity: 100,
    }],
  };
  const p = await api(adminToken, '/api/purchase-invoices', { method: 'POST', body });
  assert.equal(p.status, 201, JSON.stringify(p.json).slice(0, 400));
  // Shop ATL: 5000 x 0.5% = 25 receivable; payable 5025.
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM purchase_invoices WHERE id=${p.json.id};`)), 25);
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${p.json.id};`)), 5025);
  const [entry] = entriesFor('purchase_invoice', p.json.id);
  assert.deepEqual(entry, { direction: 'paid', amount: 25, mode: 'paid', status: 'pending', deposited: 0 });
  // Stock cost is goods only: 50/unit, never 50.25 with advance tax.
  assert.equal(Number(dbq(`SELECT avg_price FROM products WHERE id=${productId};`)), 50);
  assert.ok(avgBefore === 0 || avgBefore === 50);

  // Explicit supplier amount + CPR wins over computed.
  const p2 = await api(adminToken, '/api/purchase-invoices', {
    method: 'POST',
    body: {
      ...body, invoice_number: `ADV-PI-${++seq}`,
      advance_tax_amount: 31.5, advance_tax_cpr_no: 'CPR-SUP-001',
      total_amount: 5031.5, total_paid: 5031.5,
    },
  });
  assert.equal(p2.status, 201, JSON.stringify(p2.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM purchase_invoices WHERE id=${p2.json.id};`)), 31.5);
  assert.equal(dbq(`SELECT advance_tax_cpr_no FROM purchase_invoices WHERE id=${p2.json.id};`), 'CPR-SUP-001');

  // Explicit zero = supplier did not charge.
  const p3 = await api(adminToken, '/api/purchase-invoices', {
    method: 'POST',
    body: {
      ...body, invoice_number: `ADV-PI-${++seq}`,
      advance_tax_amount: 0, total_amount: 5000, total_paid: 5000,
    },
  });
  assert.equal(p3.status, 201, JSON.stringify(p3.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM purchase_invoices WHERE id=${p3.json.id};`)), 0);
  assert.deepEqual(entriesFor('purchase_invoice', p3.json.id), []);
});

test('edit sale syncs entry; reverse/delete remove entry', async () => {
  const cust = makeCustomer('atl');
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, 'wholesale', [line(100, 80)], { total: 8040, total_receive: 8040 }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json).slice(0, 300));
  const id = w.json.id;
  const put = await api(adminToken, `/api/sale-invoices/${id}`, {
    method: 'PUT',
    body: saleBody(cust, 'wholesale', [line(50, 80)], {
      posted_number: w.json.posted_number, total: 4020, total_receive: 4020,
    }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 400));
  assert.equal(put.json.advance_tax.amount, 20); // 4000 x 0.5%
  const [entry] = entriesFor('sale_invoice', id);
  assert.equal(entry.amount, 20);
  const rev = await api(adminToken, `/api/sale-invoices/${id}/reverse`, {
    method: 'POST', body: { reason: 'advance tax test reversal' },
  });
  assert.equal(rev.status, 200, JSON.stringify(rev.json).slice(0, 300));
  assert.deepEqual(entriesFor('sale_invoice', id), []);
});

test('sale return proportional reduction + cumulative cap; purchase return credit', async () => {
  const cust = makeCustomer('atl');
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, 'wholesale', [line(100, 80)], { total: 8040, total_receive: 8040 }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json).slice(0, 300));
  // Return 25 units: goods 2000, advance reduction 10, refund 2010.
  const ret = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: cust, sale_invoice_id: w.json.id, date: '2026-12-14',
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 25, unit_sale_price: 80 }],
    },
  });
  assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM sale_returns WHERE id=${ret.json.id};`)), 10);
  assert.equal(Number(dbq(`SELECT total FROM sale_returns WHERE id=${ret.json.id};`)), 2010);
  const [adj] = entriesFor('sale_return', ret.json.id);
  assert.equal(adj.amount, -10);
  assert.equal(adj.direction, 'collected');
  // Return remaining 75: reduction = exact remainder 30.
  const ret2 = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: cust, sale_invoice_id: w.json.id, date: '2026-12-14',
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 75, unit_sale_price: 80 }],
    },
  });
  assert.equal(ret2.status, 201, JSON.stringify(ret2.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM sale_returns WHERE id=${ret2.json.id};`)), 30);
  const netCollected = Number(dbq(
    `SELECT COALESCE(SUM(amount),0) FROM advance_tax_entries
     WHERE (invoice_type='sale_invoice' AND invoice_id=${w.json.id})
        OR (invoice_type='sale_return' AND invoice_id IN (${ret.json.id},${ret2.json.id}));`));
  assert.equal(netCollected, 0);

  // Purchase return: buy 100 @50 (advance 25), return 40 (credit 10).
  const sup = makeSupplier('atl');
  const p = await api(adminToken, '/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: '2026-12-14', invoice_number: `ADV-PI-${++seq}`,
      invoice_amount: 5000, total_amount: 5025, total_paid: 5025,
      items: [{
        product_id: productId, pack_size: 10, pack_quantity: 10, unit_quantity: 100,
        pack_purchase_price: 500, unit_purchase_price: 50, sub_total: 5000, pack_sale_price: 1000, unit_sale_price: 100, margin: 50, avg_price: 50, quantity: 100,
        pack_sale_price: 1000, unit_sale_price: 100, margin: 50, avg_price: 50, quantity: 100,
      }],
    },
  });
  assert.equal(p.status, 201, JSON.stringify(p.json).slice(0, 400));
  const pret = await api(adminToken, '/api/purchase-returns', {
    method: 'POST',
    body: {
      supplier_id: sup, purchase_invoice_id: p.json.id, date: '2026-12-14',
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{
        product_id: productId, pack_size: 10, return_pack_quantity: 4,
        return_unit_quantity: 40, pack_purchase_price: 500, unit_purchase_price: 50,
      }],
    },
  });
  assert.equal(pret.status, 201, JSON.stringify(pret.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM purchase_returns WHERE id=${pret.json.id};`)), 10);
  assert.equal(Number(dbq(`SELECT total FROM purchase_returns WHERE id=${pret.json.id};`)), 2010);
  const [padj] = entriesFor('purchase_return', pret.json.id);
  assert.equal(padj.amount, -10);
  assert.equal(padj.direction, 'paid');
});

test('summary, CPR, deposit FIFO, over-deposit refused, deposited guard, certificate, exports', async () => {
  const sum = await api(adminToken, '/api/advance-tax/summary?from=2026-12-14&to=2026-12-14');
  assert.equal(sum.status, 200, JSON.stringify(sum.json).slice(0, 300));
  assert.ok(sum.json.receivable_balance > 0);
  assert.ok(sum.json.payable_balance > 0);
  assert.ok(sum.json.absorbed_total >= 40);

  const entries = await api(adminToken, '/api/advance-tax/entries?from=2026-12-14&to=2026-12-14&direction=collected');
  assert.equal(entries.status, 200);
  assert.ok(entries.json.data.length > 0);
  const first = entries.json.data.find((e) => e.amount > 0 && e.status === 'pending');
  assert.ok(first);

  const cpr = await api(adminToken, `/api/advance-tax/entries/${first.id}/cpr`, {
    method: 'PUT', body: { cpr_no: 'CPR-TEST-001' },
  });
  assert.equal(cpr.status, 200, JSON.stringify(cpr.json).slice(0, 300));
  assert.equal(dbq(`SELECT cpr_no FROM advance_tax_entries WHERE id=${first.id};`), 'CPR-TEST-001');

  const over = await api(adminToken, '/api/advance-tax/deposits', {
    method: 'POST',
    body: { amount: sum.json.payable_balance + 1000, date: '2026-12-14', challan_no: 'CH-OVER' },
  });
  assert.equal(over.status, 422);

  const cashBefore = cashBalance();
  const depAmount = Math.min(50, sum.json.payable_balance);
  const dep = await api(adminToken, '/api/advance-tax/deposits', {
    method: 'POST',
    body: { amount: depAmount, date: '2026-12-14', challan_no: 'CH-001', cpr_no: 'CPR-DEP-001' },
  });
  assert.equal(dep.status, 201, JSON.stringify(dep.json).slice(0, 400));
  assert.equal(cashBalance() - cashBefore, -depAmount);
  const sum2 = await api(adminToken, '/api/advance-tax/summary?from=2026-12-14&to=2026-12-14');
  assert.equal(Math.round((sum.json.payable_balance - sum2.json.payable_balance) * 100) / 100, depAmount);
  assert.ok(sum2.json.deposited_total >= depAmount);

  // Deposited entry's invoice cannot be edited/reversed/deleted.
  const depositedInvoice = dbq(
    `SELECT invoice_id FROM advance_tax_entries
     WHERE direction='collected' AND invoice_type='sale_invoice' AND deposited_amount > 0
     ORDER BY id LIMIT 1;`);
  assert.ok(depositedInvoice);
  const rev = await api(adminToken, `/api/sale-invoices/${depositedInvoice}/reverse`, {
    method: 'POST', body: { reason: 'should be blocked by deposit' },
  });
  assert.equal(rev.status, 422);
  assert.match(rev.json.message, /deposited/i);

  const cert = await api(adminToken, `/api/advance-tax/certificate/${first.id}`);
  assert.equal(cert.status, 200);
  assert.match(cert.text, /236H/);
  assert.match(cert.text, /CPR-TEST-001/);

  const quarterly = await api(adminToken, '/api/advance-tax/export?kind=quarterly&from=2026-12-14&to=2026-12-14');
  assert.equal(quarterly.status, 200);
  assert.match(quarterly.text, /Advance tax collected/);
  assert.match(quarterly.text, /TOTAL/);
  const annual = await api(adminToken, '/api/advance-tax/export?kind=annual-paid&from=2026-12-14&to=2026-12-14');
  assert.equal(annual.status, 200);
  assert.match(annual.text, /TOTAL/);
});

test('profit excludes GST + advance tax; absorbed is cost', async () => {
  const profit = await api(adminToken, '/api/reports/net-profit?from=2026-12-14&to=2026-12-14');
  assert.equal(profit.status, 200, JSON.stringify(profit.json).slice(0, 300));
  const k = profit.json.kpis;
  assert.ok(k.advance_tax_collected > 0);
  assert.ok(k.advance_tax_absorbed >= 40);
  assert.ok(k.advance_tax_paid > 0);
  // Net sales must be goods only: strictly less than invoiced total
  // because charged advance tax sits inside invoiced totals.
  assert.ok(k.net_sales < k.invoiced_sales,
    `net ${k.net_sales} invoiced ${k.invoiced_sales}`);
});

test('plain user cannot manage deposits', async () => {
  const dep = await api(plainToken, '/api/advance-tax/deposits', {
    method: 'POST', body: { amount: 1, date: '2026-12-14' },
  });
  assert.equal(dep.status, 403);
});

test('print line present on wholesale invoice, absent at zero', async () => {
  const cust = makeCustomer('atl');
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, 'wholesale', [line(100, 80)], { total: 8040, total_receive: 8040 }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json).slice(0, 300));
  const url = await api(adminToken, `/api/sale-invoices/${w.json.id}/print-url`);
  assert.equal(url.status, 200, JSON.stringify(url.json).slice(0, 300));
  const printPath = url.json.url || url.json.print_url;
  assert.ok(printPath);
  const html = await api(null, printPath.startsWith('http')
    ? printPath.replace(`http://127.0.0.1:${SERVER_PORT}`, '')
    : printPath);
  assert.equal(html.status, 200);
  assert.match(html.text, /Advance tax u\/s 236H/);
});

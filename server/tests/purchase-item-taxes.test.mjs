// Per-item purchase taxes (2026-12-22): product tax profile, purchase
// item tax snapshot (GST/Further/Advance/FED/WHT), paisa-exact bill-
// discount allocation, claimable vs non-claimable landed cost, bonus
// avg, WHT/Advance payable-but-not-cost, legacy invoice tax unchanged
// when per-item taxes are all zero/absent and suppressed (never
// double-counted) when present, per-item Advance sum feeding the
// 236H invoice flow without double-adding, edit/delete/reverse exact.
// Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3988;
const DATE = '2026-12-22';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `pitax-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken;
let catId; let brandId; let supplierId; let seq = 0;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
const cashBalance = () =>
  Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
const prodRow = (id) => {
  const [quantity, avg] = dbq(`SELECT quantity || '|' || COALESCE(avg_price, 0) FROM products WHERE id=${id};`).split('|');
  return { quantity: Number(quantity), avg_price: Number(avg) };
};
function makeProduct(code, extra = {}) {
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, supplier_id, barcode)
       VALUES ('${code}','TEST PITAX ${code}',10,${extra.quantity || 0},1000,2000,100,200,1800,180,${catId},${brandId},${supplierId},'${code}-BC');`);
  return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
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
  const h = { Authorization: `Bearer ${adminToken}` };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: resp.status, json, text };
}
const item = (productId, qty, price, extra = {}) => {
  const bonus = extra.unit_bonus || 0;
  return {
    product_id: productId, pack_size: 10,
    pack_quantity: qty / 10, unit_quantity: qty,
    pack_bonus: bonus / 10, unit_bonus: bonus,
    pack_purchase_price: price * 10, unit_purchase_price: price,
    pack_sale_price: 2000, unit_sale_price: 200, margin: 0,
    sub_total: qty * price, avg_price: price, quantity: qty + bonus,
    ...extra,
  };
};
function purchaseBody(items, extra = {}) {
  seq += 1;
  return {
    supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
    posted_date: DATE, invoice_number: `PITAX-PI-${seq}`,
    invoice_amount: 0, total_amount: 0, items, ...extra,
  };
}
const advEntries = (invoiceId) => {
  const rows = dbq(`SELECT direction || '|' || amount || '|' || base_amount || '|' || COALESCE(rate, '') || '|' || section || '|' || COALESCE(cpr_no, '')
    FROM advance_tax_entries WHERE invoice_type='purchase_invoice' AND invoice_id=${invoiceId};`);
  return rows ? rows.split('\n') : [];
};

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST PITAX CAT');
       INSERT INTO brands (name) VALUES ('TEST PITAX BRAND');
       INSERT INTO suppliers (name, phone) VALUES ('TEST PITAX SUP','03003330001');`);
  catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PITAX CAT';"));
  brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PITAX BRAND';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST PITAX SUP';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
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
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('mixed rates exact paisa: bill-discount allocation, claimable split, bonus avg, legacy tax suppressed, adv sum not double-added', async () => {
  const a = makeProduct('PITAX-A');
  const b = makeProduct('PITAX-B');
  const cash0 = cashBalance();
  // A: 10 @100 +2 bonus, item disc 10% -> sub_total 900.
  // B: 3 @33.33 -> sub_total 99.99. Rows 999.99, bill discount 99.99.
  // Paisa allocation: A share 89.99, B share 10.00 (largest remainder)
  // -> bases A 810.01, B 89.99 (sum = 900 goods after discount).
  // A taxes: GST18 claimable 145.80, Further3 24.30, FED5 40.50,
  //          Adv0.5 4.05, WHT2 16.20.
  // B taxes: GST18 non-claimable 16.20.
  // Total = 900 + GST162 + Further24.30 + FED40.50 + Adv4.05 - WHT16.20
  //       = 1114.65. Legacy tax_amount 999 sent too: dropped, not added.
  const body = purchaseBody([
    item(a, 10, 100, {
      unit_bonus: 2, item_discount_percentage: 10,
      gst_rate: 18, gst_claimable: 1, further_rate: 3, fed_rate: 5,
      adv_tax_rate: 0.5, wht_rate: 2,
    }),
    item(b, 3, 33.33, { gst_rate: 18, gst_claimable: 0 }),
  ], {
    discount_amount: 99.99, tax_amount: 999, total_amount: 1114.65,
    total_paid: 1114.65, advance_tax_cpr_no: 'CPR-TAX-1',
  });
  const r = await api('/api/purchase-invoices', { method: 'POST', body });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 500));
  const inv = r.json;
  assert.equal(Number(inv.total_amount), 1114.65);
  assert.equal(Number(inv.tax_amount), 0, 'legacy tax suppressed');
  assert.equal(Number(inv.gst_amount), 162);
  assert.equal(Number(inv.gst_claimable_amount), 145.8);
  assert.equal(Number(inv.further_amount), 24.3);
  assert.equal(Number(inv.fed_amount), 40.5);
  assert.equal(Number(inv.wht_amount), 16.2);
  assert.equal(Number(inv.advance_tax_amount), 4.05, 'per-item adv sum is advance_tax_amount');
  assert.equal(Number(inv.advance_tax_rate), 0.5);
  assert.equal(inv.advance_tax_section, '236H');
  assert.equal(inv.advance_tax_cpr_no, 'CPR-TAX-1');
  assert.equal(cashBalance(), cash0 - 1114.65, 'cash moves exactly the total (adv not double-added)');

  const [ia, ib] = inv.items;
  assert.equal(Number(ia.sub_total), 900, 'sub_total stays goods net after item discount');
  assert.equal(Number(ia.gst_amount), 145.8);
  assert.equal(Number(ia.further_amount), 24.3);
  assert.equal(Number(ia.fed_amount), 40.5);
  assert.equal(Number(ia.adv_tax_amount), 4.05);
  assert.equal(Number(ia.wht_amount), 16.2);
  assert.equal(Number(ia.gst_claimable), 1);
  // Landed A = 810.01 + 0 (claimable GST) + 24.30 + 40.50 = 874.81
  // over 12 units (paid + bonus) = 72.9008.
  assert.equal(Number(ia.avg_price), 72.9008);
  assert.equal(Number(ib.gst_amount), 16.2);
  // Landed B = 89.99 + 16.20 (non-claimable GST) = 106.19 / 3.
  assert.equal(Number(ib.avg_price), 35.3967);
  // Server margin = landed avg + Adv/unit once (client sent margin 0):
  // A cost 72.9008 + 4.05/12=0.3375 -> (200-73.2383)/200=63.38.
  // Avg_price itself excludes Adv. B has no Adv: (200-35.3967)/200.
  assert.equal(Number(ia.margin), 63.38);
  assert.equal(Number(ib.margin), 82.3);
  assert.deepEqual(prodRow(a), { quantity: 12, avg_price: 72.9 });
  assert.deepEqual(prodRow(b), { quantity: 3, avg_price: 35.4 });

  // 236H ledger entry fed from the per-item sum (feature default OFF).
  assert.deepEqual(advEntries(inv.id), ['paid|4.05|810.01|0.5|236H|CPR-TAX-1']);

  // Detail returns the same snapshot + invoice totals.
  const detail = await api(`/api/purchase-invoices/${inv.id}`);
  assert.equal(detail.status, 200);
  assert.equal(Number(detail.json.items[0].gst_amount), 145.8);
  assert.equal(Number(detail.json.gst_claimable_amount), 145.8);
  assert.equal(Number(detail.json.items[0].product.tax_gst_rate), 0);
});

test('claimable GST excluded from cost, non-claimable in cost; WHT/Advance payable not cost', async () => {
  const claim = makeProduct('PITAX-CLAIM');
  const nonClaim = makeProduct('PITAX-NONCLAIM');
  const whtAdv = makeProduct('PITAX-WHTADV');
  for (const [pid, extra, total, avg, margin] of [
    [claim, { gst_rate: 18, gst_claimable: true }, 1180, 100, 50],
    [nonClaim, { gst_rate: 18, gst_claimable: false }, 1180, 118, 41],
    // 1000 + Adv25 - WHT50 = 975 payable. Avg stays 100 (Adv is a
    // receivable, WHT withheld — neither stock cost) but margin
    // deducts Adv 2.50/unit once: (200-102.50)/200 = 48.75.
    [whtAdv, { adv_tax_rate: 2.5, wht_rate: 5 }, 975, 100, 48.75],
  ]) {
    const r = await api('/api/purchase-invoices', {
      method: 'POST',
      // Deliberately wrong client margin: server must overwrite it.
      body: purchaseBody([item(pid, 10, 100, { ...extra, margin: 99, whole_sale_margin: 99 })],
        { total_amount: total, total_paid: total }),
    });
    assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
    assert.equal(Number(r.json.total_amount), total);
    assert.equal(Number(r.json.items[0].avg_price), avg);
    assert.equal(Number(r.json.items[0].margin), margin);
  }
  assert.deepEqual(prodRow(claim), { quantity: 10, avg_price: 100 });
  assert.deepEqual(prodRow(nonClaim), { quantity: 10, avg_price: 118 });
  assert.deepEqual(prodRow(whtAdv), { quantity: 10, avg_price: 100 });
});

test('legacy unchanged when per-item taxes absent or all zero', async () => {
  const p1 = makeProduct('PITAX-LEGACY1');
  const cash0 = cashBalance();
  // No tax fields at all: 1000 - bill disc 100 + legacy tax 10% of 900.
  const r1 = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody([item(p1, 10, 100)], {
      discount_amount: 100, tax_percentage: 10, total_amount: 990, total_paid: 990,
    }),
  });
  assert.equal(r1.status, 201, JSON.stringify(r1.json).slice(0, 400));
  assert.equal(Number(r1.json.total_amount), 990);
  assert.equal(Number(r1.json.tax_amount), 90);
  assert.equal(Number(r1.json.gst_amount), 0);
  assert.equal(Number(r1.json.items[0].gst_amount), 0);
  assert.equal(Number(r1.json.advance_tax_amount), 0);
  assert.equal(cashBalance(), cash0 - 990);

  const p2 = makeProduct('PITAX-LEGACY2');
  // All-zero per-item rates + legacy tax amount: legacy still applies.
  const r2res = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody([item(p2, 10, 100, {
      gst_rate: 0, further_rate: 0, adv_tax_rate: 0, fed_rate: 0, wht_rate: 0,
    })], { tax_amount: 50, total_amount: 1050, total_paid: 1050 }),
  });
  assert.equal(r2res.status, 201, JSON.stringify(r2res.json).slice(0, 400));
  assert.equal(Number(r2res.json.total_amount), 1050);
  assert.equal(Number(r2res.json.tax_amount), 50);
});

test('amount-only row keeps supplier amount and derives rate', async () => {
  const p = makeProduct('PITAX-AMTONLY');
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody([item(p, 10, 100, { gst_amount: 175.55, gst_claimable: 1 })],
      { total_amount: 1175.55, total_paid: 1175.55 }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  assert.equal(Number(r.json.items[0].gst_amount), 175.55);
  assert.equal(Number(r.json.items[0].gst_rate), 17.555);
  assert.equal(Number(r.json.total_amount), 1175.55);
  assert.deepEqual(prodRow(p), { quantity: 10, avg_price: 100 });
});

test('rate validation: out of range, non-numeric, boolean, bad claimable, product profile', async () => {
  const p = makeProduct('PITAX-VALID');
  for (const extra of [
    { gst_rate: 101 }, { gst_rate: -1 }, { wht_rate: 'abc' },
    { fed_rate: true }, { gst_rate: 18, gst_claimable: 'maybe' },
    { further_amount: -5 },
  ]) {
    const r = await api('/api/purchase-invoices', {
      method: 'POST',
      body: purchaseBody([item(p, 10, 100, extra)], { total_amount: 1000, total_paid: 1000 }),
    });
    assert.equal(r.status, 422, JSON.stringify(extra) + JSON.stringify(r.json).slice(0, 300));
  }
  assert.deepEqual(prodRow(p), { quantity: 0, avg_price: 0 }, 'no stock from rejected saves');
});

test('product tax profile: create/update/list/search + sale payload marks taxed', async () => {
  const create = await api('/api/products', {
    method: 'POST',
    body: {
      product_code: 'PITAX-PROFILE', name: 'TEST PITAX PROFILE', pack_size: 10,
      category_id: catId, brand_id: brandId, supplier_id: supplierId,
      barcode: 'PITAX-PROFILE-BC', narcotic: 'no', quantity: 100,
      unit_purchase_price: 100, unit_sale_price: 200,
      pack_purchase_price: 1000, pack_sale_price: 2000,
      tax_gst_rate: 18, tax_further_rate: 3, tax_adv_rate: 0.5,
      tax_fed_rate: 5, tax_wht_rate: 2, tax_gst_claimable: 1,
    },
  });
  assert.equal(create.status, 201, JSON.stringify(create.json).slice(0, 400));
  const pid = create.json.id;
  assert.equal(Number(create.json.tax_gst_rate), 18);
  assert.equal(Number(create.json.tax_gst_claimable), 1);

  const bad = await api('/api/products', {
    method: 'POST',
    body: {
      product_code: 'PITAX-BADPROFILE', name: 'TEST PITAX BADPROFILE', pack_size: 10,
      category_id: catId, brand_id: brandId, supplier_id: supplierId,
      barcode: 'PITAX-BADPROFILE-BC', narcotic: 'no', tax_gst_rate: 101,
    },
  });
  assert.equal(bad.status, 422, JSON.stringify(bad.json).slice(0, 300));

  const search = await api('/api/products/search?q=TEST%20PITAX%20PROFILE');
  assert.equal(search.status, 200);
  const found = search.json.find((x) => Number(x.id) === Number(pid));
  assert.ok(found, 'search returns the product');
  assert.equal(Number(found.tax_gst_rate), 18);
  assert.equal(Number(found.tax_wht_rate), 2);

  const list = await api('/api/products?per_page=100');
  const listed = list.json.data.find((x) => Number(x.id) === Number(pid));
  assert.ok(listed, 'index returns the product');
  assert.equal(Number(listed.tax_fed_rate), 5);

  // Update omitting the profile preserves it; explicit change applies.
  const base = {
    product_code: 'PITAX-PROFILE', name: 'TEST PITAX PROFILE', pack_size: 10,
    category_id: catId, brand_id: brandId, supplier_id: supplierId,
    barcode: 'PITAX-PROFILE-BC', narcotic: 'no',
  };
  const put1 = await api(`/api/products/${pid}`, { method: 'PUT', body: base });
  assert.equal(put1.status, 200, JSON.stringify(put1.json).slice(0, 400));
  assert.equal(Number(put1.json.tax_gst_rate), 18, 'omitted profile preserved');
  const put2 = await api(`/api/products/${pid}`, {
    method: 'PUT', body: { ...base, tax_gst_rate: 17, tax_gst_claimable: 0 },
  });
  assert.equal(put2.status, 200, JSON.stringify(put2.json).slice(0, 400));
  assert.equal(Number(put2.json.tax_gst_rate), 17);
  assert.equal(Number(put2.json.tax_gst_claimable), 0);
  assert.equal(Number(put2.json.tax_further_rate), 3, 'other profile fields preserved');

  // Sale invoice detail exposes the profile on the item product.
  dbq("INSERT INTO customers (name, phone) VALUES ('TEST PITAX WALKIN','03004440001');");
  const custId = Number(dbq("SELECT id FROM customers WHERE name='TEST PITAX WALKIN';"));
  const sale = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'debit', sale_type: 'retail', customer_id: custId,
      date: DATE, payment_method: 'cash', gross_amount: 200, total: 200,
      total_receive: 200,
      items: [{ product_id: pid, pack_size: 10, quantity: 1, price: 200, sub_total: 200 }],
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  const detail = await api(`/api/sale-invoices/${sale.json.id}`);
  assert.equal(detail.status, 200);
  assert.equal(Number(detail.json.items[0].product.tax_gst_rate), 17);
  assert.equal(Number(detail.json.items[0].product.tax_further_rate), 3);
});

test('edit exact: claimable flip at same qty, tax removal, adv add/remove without resurrection', async () => {
  const p = makeProduct('PITAX-EDIT');
  const create = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody([item(p, 10, 100, { gst_rate: 18, gst_claimable: 0 })],
      { total_amount: 1180, total_paid: 1180 }),
  });
  assert.equal(create.status, 201, JSON.stringify(create.json).slice(0, 400));
  const id = create.json.id;
  const invNo = create.json.invoice_number;
  assert.deepEqual(prodRow(p), { quantity: 10, avg_price: 118 });

  const put = async (extra, total) => {
    const cash0 = cashBalance();
    const r = await api(`/api/purchase-invoices/${id}`, {
      method: 'PUT',
      body: {
        supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
        posted_date: DATE, invoice_number: invNo,
        invoice_amount: 1000, total_amount: total, total_paid: total,
        items: [item(p, 10, 100, extra)],
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 500));
    return { r, cashDelta: cashBalance() - cash0 };
  };

  // Same qty/total, GST becomes claimable: avg 118 -> 100, cash exact 0.
  let { r, cashDelta } = await put({ gst_rate: 18, gst_claimable: 1 }, 1180);
  assert.equal(Number(r.json.gst_claimable_amount), 180);
  assert.deepEqual(prodRow(p), { quantity: 10, avg_price: 100 });
  assert.equal(cashDelta, 0);

  // GST removed, WHT 10% added: total 900, cash refunded 280.
  ({ r, cashDelta } = await put({ gst_rate: 0, wht_rate: 10 }, 900));
  assert.equal(Number(r.json.gst_amount), 0);
  assert.equal(Number(r.json.wht_amount), 100);
  assert.deepEqual(prodRow(p), { quantity: 10, avg_price: 100 });
  assert.equal(cashDelta, 280);

  // Per-item Advance 1% added: total 910, advance_tax_amount 10, entry.
  ({ r, cashDelta } = await put({ wht_rate: 10, adv_tax_rate: 1 }, 910));
  assert.equal(Number(r.json.advance_tax_amount), 10);
  assert.deepEqual(advEntries(id), ['paid|10|1000|1|236H|']);
  assert.equal(cashDelta, -10);

  // Advance removed from rows: not resurrected by edit-preserve.
  ({ r, cashDelta } = await put({ wht_rate: 10, adv_tax_rate: 0 }, 900));
  assert.equal(Number(r.json.advance_tax_amount), 0);
  assert.deepEqual(advEntries(id), []);
  assert.equal(cashDelta, 10);
  assert.deepEqual(prodRow(p), { quantity: 10, avg_price: 100 });
});

test('reverse and delete exact: stock, avg, cash, advance entry', async () => {
  const p = makeProduct('PITAX-REVERSE');
  const cash0 = cashBalance();
  const create = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody([item(p, 10, 100, { gst_rate: 18, gst_claimable: 0, wht_rate: 5 })],
      { total_amount: 1130, total_paid: 1130 }),
  });
  assert.equal(create.status, 201, JSON.stringify(create.json).slice(0, 400));
  assert.deepEqual(prodRow(p), { quantity: 10, avg_price: 118 });
  assert.equal(cashBalance(), cash0 - 1130);
  const rev = await api(`/api/purchase-invoices/${create.json.id}/reverse`, {
    method: 'POST', body: { reason: 'per-item tax test reversal' },
  });
  assert.equal(rev.status, 200, JSON.stringify(rev.json).slice(0, 400));
  assert.deepEqual(prodRow(p), { quantity: 0, avg_price: 0 });
  assert.equal(cashBalance(), cash0, 'cash returned exactly');
  assert.equal(Number(rev.json.invoice.items[0].gst_amount), 180, 'snapshot kept on reversed invoice');

  const q = makeProduct('PITAX-DELETE');
  const cash1 = cashBalance();
  const create2 = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody([item(q, 10, 100, { gst_rate: 18, gst_claimable: 1, adv_tax_rate: 2 })],
      { total_amount: 1200, total_paid: 1200 }),
  });
  assert.equal(create2.status, 201, JSON.stringify(create2.json).slice(0, 400));
  assert.equal(advEntries(create2.json.id).length, 1);
  const del = await api(`/api/purchase-invoices/${create2.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.json).slice(0, 400));
  assert.deepEqual(prodRow(q), { quantity: 0, avg_price: 0 });
  assert.equal(cashBalance(), cash1);
  assert.deepEqual(advEntries(create2.json.id), []);
  const gone = await api(`/api/purchase-invoices/${create2.json.id}`);
  assert.equal(gone.status, 404);
});

test('credit purchase: supplier ledger follows taxed total on create/edit/delete', async () => {
  const p = makeProduct('PITAX-CREDIT');
  const cash0 = cashBalance();
  const create = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody([item(p, 10, 100, { gst_rate: 18, gst_claimable: 1 })], {
      invoice_type: 'credit', total_amount: 1180, total_paid: 0,
    }),
  });
  assert.equal(create.status, 201, JSON.stringify(create.json).slice(0, 400));
  const id = create.json.id;
  assert.equal(cashBalance(), cash0, 'credit moves no cash');
  assert.equal(dbq(`SELECT invoice_total || '|' || credit_remaining FROM supplier_ledgers WHERE purchase_invoice_id=${id};`),
    '1180|1180');

  const put = await api(`/api/purchase-invoices/${id}`, {
    method: 'PUT',
    body: {
      supplier_id: supplierId, invoice_type: 'credit', payment_method: 'cash',
      posted_date: DATE, invoice_number: create.json.invoice_number,
      invoice_amount: 1000, total_amount: 1100, total_paid: 0,
      items: [item(p, 10, 100, { gst_rate: 10, gst_claimable: 1 })],
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 500));
  assert.equal(Number(put.json.gst_amount), 100);
  assert.equal(dbq(`SELECT invoice_total || '|' || credit_remaining FROM supplier_ledgers WHERE purchase_invoice_id=${id};`),
    '1100|1100');

  const del = await api(`/api/purchase-invoices/${id}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.json).slice(0, 400));
  assert.equal(dbq(`SELECT COUNT(*) FROM supplier_ledgers WHERE purchase_invoice_id=${id};`), '0');
  assert.deepEqual(prodRow(p), { quantity: 0, avg_price: 0 });
  assert.equal(cashBalance(), cash0);
});

test('PO receive carries per-item taxes into the receipt invoice', async () => {
  const p = makeProduct('PITAX-PO');
  const po = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: DATE, expected_received_date: DATE,
      items: [{
        product_id: p, pack_size: 10, ordered_quantity: 10,
        unit_purchase_price: 100, item_discount_percentage: 0, unit_bonus: 0,
      }],
    },
  });
  assert.equal(po.status, 201, JSON.stringify(po.json).slice(0, 400));
  const cash0 = cashBalance();
  // 1000 + GST180 claimable + Adv5 - WHT20 = 1165.
  const recv = await api(`/api/purchase-orders/${po.json.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      items: [{
        product_id: p, unit_quantity: 10, unit_bonus: 0,
        gst_rate: 18, gst_claimable: 1, adv_tax_rate: 0.5, wht_rate: 2,
      }],
    },
  });
  assert.equal(recv.status, 200, JSON.stringify(recv.json).slice(0, 500));
  const pi = recv.json.purchase_invoice;
  assert.equal(Number(pi.total_amount), 1165);
  assert.equal(Number(pi.gst_amount), 180);
  assert.equal(Number(pi.wht_amount), 20);
  assert.equal(Number(pi.advance_tax_amount), 5);
  assert.equal(cashBalance(), cash0 - 1165);
  assert.deepEqual(prodRow(p), { quantity: 10, avg_price: 100 });
  assert.equal(dbq(`SELECT gst_amount || '|' || adv_tax_amount || '|' || wht_amount
    FROM purchase_invoice_items WHERE purchase_invoice_id=${pi.id};`), '180|5|20');
  assert.deepEqual(advEntries(pi.id), ['paid|5|1000|0.5|236H|']);
});

test('remember_tax_profile: flag updates product profile, no flag leaves it', async () => {
  const p = makeProduct('PITAX-REMEMBER');
  const profile = () => dbq(`SELECT tax_gst_rate || '|' || tax_further_rate || '|' || tax_adv_rate || '|' || tax_fed_rate || '|' || tax_wht_rate || '|' || tax_gst_claimable FROM products WHERE id=${p};`);
  assert.equal(profile(), '0|0|0|0|0|0');
  const noFlag = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody([item(p, 10, 100, { gst_rate: 1, further_rate: 4, adv_tax_rate: 0.5 })]),
  });
  assert.equal(noFlag.status, 201, JSON.stringify(noFlag.json).slice(0, 400));
  assert.equal(profile(), '0|0|0|0|0|0');
  const flagged = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody([item(p, 10, 100, { gst_rate: 18, gst_claimable: 1, adv_tax_rate: 0.5, fed_rate: 20, wht_rate: 2 })],
      { remember_tax_profile: true }),
  });
  assert.equal(flagged.status, 201, JSON.stringify(flagged.json).slice(0, 400));
  assert.equal(profile(), '18|0|0.5|20|2|1');
});


test('Settings auto Adv populates rows when absent; explicit 0/exception wins', async () => {
  dbq(`UPDATE settings SET advance_tax_enabled=1, advance_tax_shop_atl=1,
       advance_tax_atl_rate=0.5, advance_tax_non_atl_rate=2.5,
       advance_tax_purchase_record=1 WHERE id=1;`);
  try {
    const p = makeProduct('PITAX-SETTINGS-ADV');
    // No Adv fields at all: Settings 0.5% lands on the row, the invoice
    // total/bottom amount is the same sum once, margin deducts it.
    const auto = await api('/api/purchase-invoices', {
      method: 'POST', body: purchaseBody([item(p, 10, 100)]),
    });
    assert.equal(auto.status, 201, JSON.stringify(auto.json).slice(0, 400));
    assert.equal(Number(auto.json.items[0].adv_tax_rate), 0.5);
    assert.equal(Number(auto.json.items[0].adv_tax_amount), 5);
    assert.equal(Number(auto.json.advance_tax_rate), 0.5);
    assert.equal(Number(auto.json.advance_tax_amount), 5);
    assert.equal(Number(auto.json.total_amount), 1005);
    assert.equal(Number(auto.json.items[0].avg_price), 100);
    assert.equal(Number(auto.json.items[0].margin), 49.75);
    assert.equal(Number(auto.json.items[0].whole_sale_margin), 49.75);
    assert.deepEqual(advEntries(auto.json.id), ['paid|5|1000|0.5|236H|']);

    // Explicit row 0 (bottom cleared / exception) is never overwritten.
    const cleared = await api('/api/purchase-invoices', {
      method: 'POST',
      body: purchaseBody([item(p, 10, 100, { adv_tax_rate: 0 })],
        { advance_tax_amount: 0 }),
    });
    assert.equal(cleared.status, 201, JSON.stringify(cleared.json).slice(0, 400));
    assert.equal(Number(cleared.json.items[0].adv_tax_rate), 0);
    assert.equal(Number(cleared.json.advance_tax_amount), 0);
    assert.equal(Number(cleared.json.total_amount), 1000);
    assert.equal(Number(cleared.json.items[0].margin), 50);
    // Stale invoice amount + explicit Adv % all 0: server must not
    // resurrect it (shop screenshot: Adv 236H 15.39 @0%).
    const staleZero = await api('/api/purchase-invoices', {
      method: 'POST',
      body: purchaseBody([item(p, 10, 100, { adv_tax_rate: 0, adv_tax_amount: 0 })],
        { advance_tax_rate: 0, advance_tax_amount: 15.39 }),
    });
    assert.equal(staleZero.status, 201, JSON.stringify(staleZero.json).slice(0, 400));
    assert.equal(Number(staleZero.json.advance_tax_amount), 0);
    assert.equal(Number(staleZero.json.total_amount), 1000);
    assert.deepEqual(advEntries(staleZero.json.id), []);
  } finally {
    dbq('UPDATE settings SET advance_tax_enabled=0 WHERE id=1;');
  }
});

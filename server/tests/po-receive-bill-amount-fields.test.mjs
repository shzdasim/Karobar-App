// Malik 2026-12-22: supplier sent more paid units than ordered
// (MUCAINE ordered 12, invoice quantity changed to 14) and save was
// blocked by the remaining-quantity cap. Over-receipt is a real paid
// purchase: all entered units stock in and are charged/taxed, the PO
// line's remaining floors at 0 (extra never offsets another line),
// PO completion follows every ordered line, and the received
// product's User Demand is fulfilled. Scratch SQLite only.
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
const SERVER_PORT = 3997;
const DATE = '2026-12-22';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `po-bill-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let cashId;
let prodA; let prodB; let seq = 0;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
const bal = (id) => Number(dbq(`SELECT current_balance FROM accounts WHERE id=${id};`));
const stock = (id) => Number(dbq(`SELECT quantity FROM products WHERE id=${id};`));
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
function makeSupplier() {
  seq += 1;
  const name = `TEST PO BILL SUP ${seq}`;
  dbq(`INSERT INTO suppliers (name, phone) VALUES ('${name}','030077700${String(seq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM suppliers WHERE name='${name}';`));
}
async function makePo(supplierId, lines) {
  const r = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: DATE, expected_received_date: DATE,
      items: lines.map((l) => ({
        product_id: l.product_id, pack_size: 1, ordered_quantity: l.qty,
        unit_purchase_price: l.price, item_discount_percentage: 0, unit_bonus: 0,
      })),
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}
function addDemand(productId, qty = 1) {
  dbq(`INSERT INTO user_demands (product_id, requested_name, requested_quantity, status)
       VALUES (${productId}, 'TEST OVER DEMAND', ${qty}, 'pending');`);
  return Number(dbq('SELECT MAX(id) FROM user_demands;'));
}
const demandStatus = (id) => dbq(`SELECT status FROM user_demands WHERE id=${id};`);
async function poLine(poId, productId) {
  const got = await api(`/api/purchase-orders/${poId}`);
  assert.equal(got.status, 200, JSON.stringify(got.json).slice(0, 300));
  return {
    order: got.json,
    line: (got.json.items || []).find((i) => Number(i.product_id) === productId),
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
  dbq(`INSERT INTO categories (name) VALUES ('TEST PO BILL CAT');
       INSERT INTO brands (name) VALUES ('TEST PO BILL BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PO BILL CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PO BILL BRAND';"));
  const mk = (code, name, purchase, sale) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
         VALUES ('${code}','${name}',1,0,${purchase},${sale},${purchase},${sale},${sale},${sale},${catId},${brandId},'${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  prodA = mk('POB-A', 'TEST POB A', 225.25, 265);
  prodB = mk('POB-B', 'TEST POB B', 100, 150);
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(loginJson));
  adminToken = loginJson.token;
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  const set = await api('/api/settings', { method: 'POST', body: { advance_tax_enabled: 1, advance_tax_shop_atl: 1, advance_tax_atl_rate: 0.5, advance_tax_non_atl_rate: 2.5, advance_tax_purchase_record: 1 } });
  assert.equal(set.status, 200, JSON.stringify(set.json).slice(0, 300));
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

// Malik 2026-12-24: PO receive, Bill Amt changed greater than the PO
// amount and saved, but Show/Edit reverted to the PO/goods amount.
// Root cause: invoiceCalc discarded the typed invoice_amount whenever
// the client total differed >= 1 from the server calc total (the
// invoice-level Advance tax is added after calc, so every legacy-form
// bill with Adv > Rs 1 mismatched) and stored rowsTotal instead.
// The typed supplier Bill Amt is authoritative; only an absent/zero
// placeholder falls back to the goods total. Scratch SQLite only.
const r2 = (v) => Math.round(v * 100) / 100;
const row = (product_id, o = {}) => ({
  product_id, pack_size: 1, pack_quantity: o.qty ?? 10, unit_quantity: o.qty ?? 10,
  pack_purchase_price: o.price ?? 100, unit_purchase_price: o.price ?? 100,
  pack_sale_price: o.sale ?? 150, unit_sale_price: o.sale ?? 150,
  whole_sale_pack_price: o.ws ?? 140, whole_sale_unit_price: o.ws ?? 140,
  margin: 0, sub_total: (o.qty ?? 10) * (o.price ?? 100), avg_price: o.price ?? 100,
  quantity: (o.qty ?? 10) + (o.bonus ?? 0), pack_bonus: o.bonus ?? 0, unit_bonus: o.bonus ?? 0,
  item_discount_percentage: o.disc ?? 0, batch: o.batch ?? 'BILL-B1', expiry: o.expiry ?? '2028-12-31',
  ...(o.extra || {}),
});

test('exact Malik case: Bill Amt greater than PO amount survives save, Show and Edit', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, [{ product_id: prodA, qty: 10, price: 100 }]); // PO amount 1000
  const draft = await api(`/api/purchase-orders/${po.id}/receive`, { method: 'POST', body: {} });
  assert.equal(draft.status, 200, JSON.stringify(draft.json).slice(0, 400));
  assert.equal(Number(draft.json.supplier_id), sup);
  assert.equal(draft.json.items.length, 1);
  assert.equal(Number(draft.json.items[0].unit_quantity), 10);
  assert.equal(Number(draft.json.items[0].unit_purchase_price), 100);
  assert.ok(draft.json.items[0].brand_name, 'draft carries brand name');
  const cash0 = bal(cashId); const stock0 = stock(prodA);
  seq += 1;
  // Goods 1000 + invoice-level Adv 5 = Bill Amt 1005 (greater than PO).
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, due_date: '2027-01-15', remarks: 'PO bill greater',
      invoice_number: `PO-BILL-${seq}`, invoice_amount: 1005, total_amount: 1005, total_paid: 1005,
      advance_tax_amount: 5, purchase_order_id: po.id, receipt_key: draft.json.receipt_key,
      items: [row(prodA, { extra: { purchase_order_item_id: draft.json.items[0].purchase_order_item_id } })],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 600));
  const show = await api(`/api/purchase-invoices/${r.json.id}`);
  assert.equal(Number(show.json.invoice_amount), 1005, 'Show keeps typed Bill Amt, not PO amount 1000');
  assert.equal(Number(show.json.total_amount), 1005);
  assert.equal(Number(show.json.advance_tax_amount), 5);
  assert.equal(show.json.remarks, 'PO bill greater');
  assert.equal(String(show.json.due_date).slice(0, 10), '2027-01-15');
  assert.equal(bal(cashId), cash0 - 1005);
  assert.equal(stock(prodA), stock0 + 10);
  // Edit: qty 10 -> 14, Bill Amt 1407 (1400 + Adv 7).
  const put = await api(`/api/purchase-invoices/${r.json.id}`, {
    method: 'PUT',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, due_date: '2027-01-20', remarks: 'edited greater',
      invoice_number: `PO-BILL-${seq}`, invoice_amount: 1407, total_amount: 1407, total_paid: 1407,
      advance_tax_amount: 7,
      items: [row(prodA, { qty: 14, batch: 'BILL-B2', expiry: '2029-06-30' })],
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 600));
  const show2 = await api(`/api/purchase-invoices/${r.json.id}`);
  assert.equal(Number(show2.json.invoice_amount), 1407, 'Edit keeps new Bill Amt');
  assert.equal(Number(show2.json.items[0].unit_quantity), 14);
  assert.equal(show2.json.items[0].batch, 'BILL-B2');
  assert.equal(String(show2.json.items[0].expiry).slice(0, 10), '2029-06-30');
  assert.equal(bal(cashId), cash0 - 1407, 'cash follows edited total exactly');
  assert.equal(stock(prodA), stock0 + 14);
});

test('every header/row field: partial PO + extra product, taxes, discount, credit, then edit all', async () => {
  const sup = makeSupplier();
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('POB-C','TEST POB EXTRA',1,0,50,80,50,80,75,75,(SELECT category_id FROM products WHERE id=${prodA}),(SELECT brand_id FROM products WHERE id=${prodA}),'POB-C-BC');`);
  const prodC = Number(dbq("SELECT id FROM products WHERE product_code='POB-C';"));
  const po = await makePo(sup, [
    { product_id: prodA, qty: 10, price: 100 },
    { product_id: prodB, qty: 5, price: 100 },
  ]);
  const draft = await api(`/api/purchase-orders/${po.id}/receive`, { method: 'POST', body: {} });
  const lineA = draft.json.items.find((i) => Number(i.product_id) === prodA);
  const lineB = draft.json.items.find((i) => Number(i.product_id) === prodB);
  // A: 12 x 110 less 10% = 1188; B: 3 x 90 = 270 (partial); C extra 4 x 50 = 200. Goods 1658.
  // Bill discount 58 -> tax bases pro-rata; per-item taxes below.
  const items = [
    row(prodA, { qty: 12, price: 110, bonus: 2, disc: 10, sale: 180, ws: 170, batch: 'F-A', expiry: '2029-01-31',
      extra: { purchase_order_item_id: lineA.purchase_order_item_id, gst_rate: 18, gst_claimable: 1, further_rate: 4, adv_tax_rate: 0.5, fed_rate: 2, wht_rate: 1 } }),
    row(prodB, { qty: 3, price: 90, bonus: 1, sale: 150, ws: 140, batch: 'F-B', expiry: '2028-08-31',
      extra: { purchase_order_item_id: lineB.purchase_order_item_id, gst_rate: 1, gst_claimable: 0 } }),
    row(prodC, { qty: 4, price: 50, sale: 80, ws: 75, batch: 'F-C', expiry: '2028-05-31' }),
  ];
  const goods = [1188, 270, 200]; const goodsTotal = 1658; const billDisc = 58;
  const shares = goods.map((g) => Math.floor((billDisc * 100 * g) / goodsTotal) / 100);
  shares[0] = r2(billDisc - shares[1] - shares[2]); // largest remainder lands on A here
  const bases = goods.map((g, i) => r2(g - shares[i]));
  const gstA = r2(bases[0] * 0.18), furA = r2(bases[0] * 0.04), advA = r2(bases[0] * 0.005),
    fedA = r2(bases[0] * 0.02), whtA = r2(bases[0] * 0.01), gstB = r2(bases[1] * 0.01);
  const total = r2(goodsTotal - billDisc + gstA + furA + advA + fedA - whtA + gstB);
  const stockA0 = stock(prodA), stockB0 = stock(prodB), stockC0 = stock(prodC);
  seq += 1;
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: sup, invoice_type: 'credit', payment_method: 'cash',
      posted_date: DATE, due_date: '2027-02-01', remarks: 'all fields',
      invoice_number: `PO-BILL-F-${seq}`, invoice_amount: total, total_amount: total, total_paid: 100,
      discount_amount: billDisc, advance_tax_cpr_no: 'CPR-123',
      purchase_order_id: po.id, receipt_key: draft.json.receipt_key, items,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 800));
  const show = (await api(`/api/purchase-invoices/${r.json.id}`)).json;
  assert.equal(Number(show.invoice_amount), total, 'Bill Amt = typed total with all taxes');
  assert.equal(Number(show.total_amount), total);
  assert.equal(Number(show.total_paid), 100);
  assert.equal(Number(show.discount_amount), billDisc);
  assert.equal(Number(show.gst_amount), r2(gstA + gstB));
  assert.equal(Number(show.gst_claimable_amount), gstA);
  assert.equal(Number(show.further_amount), furA);
  assert.equal(Number(show.fed_amount), fedA);
  assert.equal(Number(show.wht_amount), whtA);
  assert.equal(Number(show.advance_tax_amount), advA);
  assert.equal(show.advance_tax_cpr_no, 'CPR-123');
  assert.equal(show.invoice_type, 'credit');
  const byProd = new Map(show.items.map((i) => [Number(i.product_id), i]));
  const a = byProd.get(prodA), b = byProd.get(prodB), c = byProd.get(prodC);
  assert.equal(Number(a.unit_quantity), 12); assert.equal(Number(a.unit_bonus), 2);
  assert.equal(Number(a.quantity), 14); assert.equal(Number(a.unit_purchase_price), 110);
  assert.equal(Number(a.item_discount_percentage), 10);
  assert.equal(Number(a.unit_sale_price), 180); assert.equal(Number(a.whole_sale_unit_price), 170);
  assert.equal(Number(a.gst_amount), gstA); assert.equal(Number(a.adv_tax_amount), advA);
  assert.equal(a.batch, 'F-A'); assert.ok(a.purchase_order_item_id, 'A linked to PO line');
  assert.equal(Number(b.unit_quantity), 3); assert.equal(Number(b.gst_amount), gstB);
  assert.ok(b.purchase_order_item_id, 'B linked to PO line');
  assert.equal(Number(c.unit_quantity), 4);
  assert.ok(!c.purchase_order_item_id, 'extra product unlinked');
  assert.equal(stock(prodA), stockA0 + 14);
  assert.equal(stock(prodB), stockB0 + 4);
  assert.equal(stock(prodC), stockC0 + 4);
  const { order, line } = await poLine(po.id, prodB);
  assert.equal(order.status, 'partially_received', 'B short keeps PO partial');
  assert.equal(Number(line.remaining_quantity), 2);
  assert.equal(dbq(`SELECT invoice_total || '|' || credit_remaining FROM supplier_ledgers WHERE purchase_invoice_id=${r.json.id};`),
    `${total}|${r2(total - 100)}`, 'credit ledger exact');
  // Edit every field: A qty/price/batch, drop C, B completes, bill smaller.
  const items2 = [
    row(prodA, { qty: 10, price: 100, bonus: 0, disc: 0, sale: 160, ws: 150, batch: 'F-A2', expiry: '2030-01-31',
      extra: { gst_rate: 0, further_rate: 0, adv_tax_rate: 0, fed_rate: 0, wht_rate: 0 } }),
    row(prodB, { qty: 5, price: 95, bonus: 0, sale: 150, ws: 140, batch: 'F-B2', expiry: '2029-08-31',
      extra: { gst_rate: 0 } }),
  ];
  const total2 = 10 * 100 + 5 * 95; // 1475, no taxes/discount
  const put = await api(`/api/purchase-invoices/${r.json.id}`, {
    method: 'PUT',
    body: {
      supplier_id: sup, invoice_type: 'credit', payment_method: 'cash',
      posted_date: '2026-12-23', due_date: '2027-03-01', remarks: 'all fields edited',
      invoice_number: `PO-BILL-F-${seq}-E`, invoice_amount: total2, total_amount: total2, total_paid: 0,
      discount_amount: 0, advance_tax_amount: 0, items: items2,
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 800));
  const show2 = (await api(`/api/purchase-invoices/${r.json.id}`)).json;
  assert.equal(Number(show2.invoice_amount), total2, 'edited Bill Amt kept');
  assert.equal(Number(show2.total_amount), total2);
  assert.equal(show2.invoice_number, `PO-BILL-F-${seq}-E`);
  assert.equal(String(show2.posted_date).slice(0, 10), '2026-12-23');
  assert.equal(show2.items.length, 2, 'extra row removed on edit');
  assert.equal(stock(prodA), stockA0 + 10);
  assert.equal(stock(prodB), stockB0 + 5);
  assert.equal(stock(prodC), stockC0, 'removed extra stock reversed');
  assert.equal(dbq(`SELECT invoice_total || '|' || credit_remaining FROM supplier_ledgers WHERE purchase_invoice_id=${r.json.id};`),
    `${total2}|${total2}`, 'credit ledger follows edit');
});

test('direct PO receive endpoint keeps typed Bill Amt; placeholder 0 falls back; negative rejected', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, [{ product_id: prodA, qty: 10, price: 100 }]);
  const r = await api(`/api/purchase-orders/${po.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      invoice_number: 'PO-BILL-DIRECT-1', invoice_amount: 1005, total_amount: 1005,
      advance_tax_amount: 5,
      items: [{ product_id: prodA, unit_quantity: 10, unit_bonus: 0, batch: 'D-1', expiry: '2028-12-31' }],
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 600));
  const piId = r.json.purchase_invoice.id;
  assert.equal(Number(dbq(`SELECT invoice_amount FROM purchase_invoices WHERE id=${piId};`)), 1005,
    'direct receive Bill Amt kept, not goods 1000');
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${piId};`)), 1005);
  // Placeholder invoice_amount 0 (API clients) -> goods total, never 0 on Show.
  const po2 = await makePo(sup, [{ product_id: prodB, qty: 2, price: 100 }]);
  seq += 1;
  const r2res = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash', posted_date: DATE,
      invoice_number: `PO-BILL-Z-${seq}`, invoice_amount: 0, total_amount: 0, total_paid: 200,
      purchase_order_id: po2.id, receipt_key: crypto.randomUUID(),
      items: [row(prodB, { qty: 2, extra: { adv_tax_rate: 0 } })],
    },
  });
  assert.equal(r2res.status, 201, JSON.stringify(r2res.json).slice(0, 600));
  assert.equal(Number(dbq(`SELECT invoice_amount FROM purchase_invoices WHERE id=${r2res.json.id};`)), 200);
  // Negative / non-numeric Bill Amt is a validation error, never stored.
  for (const bad of [-5, 'abc']) {
    seq += 1;
    const badRes = await api('/api/purchase-invoices', {
      method: 'POST',
      body: {
        supplier_id: sup, invoice_type: 'debit', payment_method: 'cash', posted_date: DATE,
        invoice_number: `PO-BILL-BAD-${seq}`, invoice_amount: bad, total_amount: 100, total_paid: 100,
        items: [row(prodB, { qty: 1, extra: { adv_tax_rate: 0 } })],
      },
    });
    assert.equal(badRes.status, 422, `invoice_amount ${bad} -> 422, got ${badRes.status}`);
  }
});

test('PO supplier can be changed in the converted draft; same bill number allowed for another supplier', async () => {
  // Malik reversed the old lock: everything in the PO -> Purchase
  // Invoice draft is changeable, supplier included. The PO keeps its
  // own supplier, the receipt still drives PO status, and the
  // original PO supplier is audited (po-ocr-changed-supplier.test).
  const sup = makeSupplier(); const other = makeSupplier();
  const po = await makePo(sup, [{ product_id: prodA, qty: 2, price: 100 }]);
  seq += 1;
  const changed = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: other, invoice_type: 'debit', payment_method: 'cash', posted_date: DATE,
      invoice_number: `PO-BILL-SUP-${seq}`, invoice_amount: 200, total_amount: 200, total_paid: 200,
      purchase_order_id: po.id, receipt_key: crypto.randomUUID(),
      items: [row(prodA, { qty: 2, extra: { adv_tax_rate: 0 } })],
    },
  });
  assert.equal(changed.status, 201, JSON.stringify(changed.json).slice(0, 400));
  assert.equal(Number(changed.json.supplier_id), other, 'changed supplier saved');
  assert.equal(Number(changed.json.purchase_order_id), Number(po.id), 'PO link kept');
  assert.equal(dbq(`SELECT supplier_id FROM purchase_orders WHERE id=${po.id};`), String(sup),
    'PO keeps its own supplier');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received',
    'receipt still completes the PO');
  // Same supplier bill number for two different suppliers = two bills.
  for (const s of [sup, other]) {
    const r = await api('/api/purchase-invoices', {
      method: 'POST',
      body: {
        supplier_id: s, invoice_type: 'debit', payment_method: 'cash', posted_date: DATE,
        invoice_number: 'SHARED-BILL-1', invoice_amount: 100, total_amount: 100, total_paid: 100,
        items: [row(prodB, { qty: 1, extra: { adv_tax_rate: 0 } })],
      },
    });
    assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  }
  const dup = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash', posted_date: DATE,
      invoice_number: 'SHARED-BILL-1', invoice_amount: 100, total_amount: 100, total_paid: 100,
      items: [row(prodB, { qty: 1, extra: { adv_tax_rate: 0 } })],
    },
  });
  assert.equal(dup.status, 422, 'same supplier + same bill number still blocked');
});

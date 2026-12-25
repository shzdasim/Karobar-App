// PO-first purchase-invoice OCR matching (Malik, 2026-12-25):
// scan checks open POs first; extra invoice product flagged and kept
// as invoice row; missing PO product NOT added, shown short on PO.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'karobar-po-ocr-'));
process.env.SQLITE_PATH = path.join(tmp, 'scratch.sqlite');
const db = new DatabaseSync(process.env.SQLITE_PATH);
db.exec(`
CREATE TABLE suppliers (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE brands (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, product_code TEXT,
  brand_id INTEGER, pack_size INTEGER, pack_purchase_price REAL,
  unit_purchase_price REAL, pack_sale_price REAL, unit_sale_price REAL,
  whole_sale_pack_price REAL, whole_sale_unit_price REAL, avg_price REAL,
  tax_gst_rate REAL DEFAULT 0, tax_further_rate REAL DEFAULT 0,
  tax_adv_rate REAL DEFAULT 0, tax_fed_rate REAL DEFAULT 0,
  tax_wht_rate REAL DEFAULT 0, tax_gst_claimable INTEGER DEFAULT 0);
CREATE TABLE purchase_orders (id INTEGER PRIMARY KEY, number TEXT, date TEXT,
  supplier_id INTEGER, status TEXT DEFAULT 'ordered', reference TEXT,
  notes TEXT, expected_received_date TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE purchase_order_items (id INTEGER PRIMARY KEY,
  purchase_order_id INTEGER, product_id INTEGER, ordered_quantity INTEGER,
  pack_size INTEGER, unit_purchase_price REAL,
  item_discount_percentage REAL DEFAULT 0, unit_bonus INTEGER DEFAULT 0);
CREATE TABLE purchase_invoices (id INTEGER PRIMARY KEY, supplier_id INTEGER,
  posted_number TEXT, posted_date TEXT, invoice_number TEXT,
  invoice_amount REAL, total_amount REAL, status TEXT, purchase_order_id INTEGER);
CREATE TABLE purchase_invoice_items (id INTEGER PRIMARY KEY,
  purchase_invoice_id INTEGER, product_id INTEGER,
  purchase_order_item_id INTEGER, unit_quantity INTEGER, unit_bonus INTEGER DEFAULT 0);
INSERT INTO suppliers VALUES (1,'UDL DISTRIBUTORS'),(2,'OTHER DISTRIBUTORS');
INSERT INTO brands VALUES (1,'LCI');
INSERT INTO products (id,name,brand_id,pack_size,pack_purchase_price,unit_purchase_price,pack_sale_price,unit_sale_price,whole_sale_pack_price,whole_sale_unit_price) VALUES
 (101,'INDERAL TAB 10MG',1,50,147.74,2.9548,200,4,190,3.8),
 (102,'TENORMIN TAB 50MG',1,21,389.30,18.538,450,21.43,430,20.48),
 (103,'ZESTRIL TAB 10MG',1,28,1113.50,39.768,1250,44.64,1200,42.86),
 (104,'DEXATOB EAR DROPS 5ML',1,1,204.37,204.37,260,260,250,250),
 (105,'PANADOL 500MG TABLET',1,100,250,2.5,300,3,290,2.9);
INSERT INTO purchase_orders (id,number,date,supplier_id,status,expected_received_date)
 VALUES (1,'PO-1','2026-12-20',1,'ordered','2026-12-24');
INSERT INTO purchase_order_items
 (id,purchase_order_id,product_id,ordered_quantity,pack_size,unit_purchase_price,unit_bonus) VALUES
 (11,1,101,100,50,2.9548,0),
 (12,1,102,42,21,18.538,0),
 (13,1,103,28,28,39.768,0),
 (14,1,104,2,1,204.37,0);
`);
db.close();

const review = require('../src/services/purchaseOcr/review');
const { scorePoCandidate } = require('../src/services/purchaseOcr/poMatch');

const udlRows = () => ([
  { invoice_name: 'INDERAL TAB 10MG 50S', qty: 2, bonus: 0, tp: 147.74, mrp: 200, batch: '268D101', expiry: null, amount: 295, adv: 1, net: 296.96, flags: ['expiry missing — enter manually'] },
  { invoice_name: 'TENORMIN TAB 50 MG 21S', qty: 2, bonus: 0, tp: 389.30, mrp: 450, batch: '264D023', expiry: null, amount: 779, adv: 4, net: 782.49, flags: [] },
  { invoice_name: 'ZESTRIL TAB 10MG 28S', qty: 1, bonus: 0, tp: 1113.50, mrp: 1250, batch: '262E011', expiry: null, amount: 1114, adv: 6, net: 1119.07, flags: [] },
  { invoice_name: 'DEXATOB EAR DROPS 5ML 1S', qty: 2, bonus: 0, tp: 204.37, mrp: 260, batch: 'AS-215', expiry: null, amount: 409, adv: 2, net: 410.78, flags: [] },
]);
const parsed = (rows) => ({
  supplier_name: 'UDL DISTRIBUTION (PVT) LTD', format: 'udl',
  invoice: { number: '982523', date: '2026-12-24', total: 2609, advance_tax: 13, adv_in_net: true },
  rows, totals: { amount: 2597, gst: 0, add_gst: 0, net: 2609.30, printed: {} },
  warnings: [],
});

test('PO exact: UDL invoice matches PO-1 perfectly, prefill linked', async () => {
  const out = await review.buildReview(parsed(udlRows()));
  assert.equal(out.po_best_id, 1);
  assert.equal(out.po_ambiguous, false);
  const best = out.po_candidates[0];
  assert.ok(best.confidence >= 0.9, `confidence ${best.confidence}`);
  assert.equal(best.matched_rows, 4);
  assert.equal(best.extra.length, 0);
  assert.equal(best.not_on_invoice.length, 0);
  assert.deepEqual(best.differences, []);
  assert.ok(out.rows.every((r) => r.po && r.po.purchase_order_item_id));
  const prefill = await review.buildPrefill({
    supplier_id: 1, invoice: out.invoice, rows: out.rows, purchase_order_id: 1,
  });
  assert.equal(prefill.purchase_order_id, 1);
  assert.equal(prefill.invoice_amount, 2609);
  assert.ok(prefill.receipt_key);
  assert.deepEqual(prefill.items.map((i) => i.purchase_order_item_id), [11, 12, 13, 14]);
  assert.deepEqual(prefill.items.map((i) => i.batch),
    ['268D101', '264D023', '262E011', 'AS-215']); // batch from invoice
});

test('PO extra product: flagged, kept as invoice row, unlinked in prefill', async () => {
  const rows = [...udlRows(),
    { invoice_name: 'PANADOL 500MG TABLET', qty: 1, bonus: 0, tp: 250, mrp: 300, batch: 'P1', expiry: '12-28', amount: 250, net: 250, flags: [] }];
  const out = await review.buildReview(parsed(rows));
  assert.equal(out.po_best_id, 1);
  assert.equal(out.po_candidates[0].extra.length, 1);
  assert.equal(out.rows.length, 5);
  assert.equal(out.rows[4].po_extra, true);
  assert.ok(out.rows[4].flags.some((f) => /not on Purchase Order PO-1/.test(f)));
  const prefill = await review.buildPrefill({
    supplier_id: 1, invoice: out.invoice, rows: out.rows, purchase_order_id: 1,
  });
  assert.equal(prefill.items.length, 5);
  assert.equal(prefill.items[4].purchase_order_item_id, null);
});

test('PO missing product: not added to invoice rows, shown short on PO', async () => {
  const out = await review.buildReview(parsed(udlRows().slice(0, 3)));
  assert.equal(out.rows.length, 3);
  assert.equal(out.po_candidates[0].not_on_invoice.length, 1);
  assert.match(out.po_candidates[0].not_on_invoice[0].product_name, /DEXATOB/);
  assert.ok(out.po_candidates[0].differences.some((d) => /missing|not on this invoice/.test(d)));
  assert.ok(out.warnings.some((w) => /missing from this invoice/.test(w)));
  const prefill = await review.buildPrefill({
    supplier_id: 1, invoice: out.invoice, rows: out.rows, purchase_order_id: 1,
  });
  assert.equal(prefill.items.length, 3);
  assert.ok(!prefill.items.some((i) => i.product_id === 104));
});

test('PO qty/rate differences flagged, invoice truth wins', async () => {
  const rows = udlRows();
  rows[0] = { ...rows[0], qty: 3, tp: 160, amount: 480, net: 481 };
  const out = await review.buildReview(parsed(rows));
  const line = out.po_candidates[0].lines[0];
  assert.equal(line.qty_diff_packs, 1);
  assert.ok(line.rate_diff_pct > 1);
  assert.ok(out.rows[0].flags.some((f) => /over-receive/.test(f)));
  assert.ok(out.rows[0].flags.some((f) => /rate changed/.test(f)));
  assert.equal(out.rows[0].qty, 3);
  assert.equal(out.rows[0].tp, 160);
});

test('PO partial + over-receive 12->14 (pure scoring)', () => {
  const po = {
    id: 9, number: 'PO-9', date: '2026-12-20', status: 'partially_received',
    supplier_id: 1, supplier_name: 'UDL DISTRIBUTORS',
    items: [{ id: 91, product_id: 104, product_name: 'DEXATOB EAR DROPS 5ML',
      pack_size: 1, ordered_quantity: 12, received_quantity: 0,
      remaining_quantity: 12, unit_bonus: 0, remaining_bonus: 0,
      unit_purchase_price: 204.37, item_discount_percentage: 0 }],
  };
  const c = scorePoCandidate(
    [{ invoice_name: 'DEXATOB', product_id: 104, qty: 14, bonus: 0, tp: 204.37, pack_size: 1 }],
    { total: 2861.18, date: '2026-12-24' }, po);
  assert.equal(c.lines[0].qty_diff_packs, 2);
  assert.ok(c.differences.some((d) => /over-receive/.test(d)));
});

test('PO wrong supplier similar products never matches; no PO unchanged', async () => {
  const db2 = new DatabaseSync(process.env.SQLITE_PATH);
  db2.exec(`UPDATE purchase_orders SET status='received' WHERE id=1;
    INSERT INTO purchase_orders (id,number,date,supplier_id,status,expected_received_date)
     VALUES (2,'PO-OTHER','2026-12-20',2,'ordered','2026-12-24');
    INSERT INTO purchase_order_items
     (id,purchase_order_id,product_id,ordered_quantity,pack_size,unit_purchase_price,unit_bonus)
     SELECT id+100,2,product_id,ordered_quantity,pack_size,unit_purchase_price,unit_bonus
       FROM purchase_order_items WHERE purchase_order_id=1;`);
  db2.close();
  const out = await review.buildReview(parsed(udlRows()));
  assert.deepEqual(out.po_candidates, []);
  assert.equal(out.po_best_id, null);
  assert.equal(out.rows.length, 4);
});

test('PO multiple identical POs are ambiguous choices', async () => {
  const db2 = new DatabaseSync(process.env.SQLITE_PATH);
  db2.exec(`UPDATE purchase_orders SET status='received' WHERE id=2;
    INSERT INTO purchase_orders (id,number,date,supplier_id,status,expected_received_date)
     VALUES (3,'PO-3','2026-12-20',1,'ordered','2026-12-24'),
            (4,'PO-4','2026-12-20',1,'ordered','2026-12-24');
    INSERT INTO purchase_order_items
     (id,purchase_order_id,product_id,ordered_quantity,pack_size,unit_purchase_price,unit_bonus)
     SELECT id+200,3,product_id,ordered_quantity,pack_size,unit_purchase_price,unit_bonus
       FROM purchase_order_items WHERE purchase_order_id=1;
    INSERT INTO purchase_order_items
     (id,purchase_order_id,product_id,ordered_quantity,pack_size,unit_purchase_price,unit_bonus)
     SELECT id+300,4,product_id,ordered_quantity,pack_size,unit_purchase_price,unit_bonus
       FROM purchase_order_items WHERE purchase_order_id=1;`);
  db2.close();
  const out = await review.buildReview(parsed(udlRows()));
  assert.equal(out.po_ambiguous, true);
  assert.equal(out.po_best_id, null);
  assert.equal(out.po_candidates.length, 2);
});

test('PO partial remaining: prior receipt reduces still-to-receive', async () => {
  const db2 = new DatabaseSync(process.env.SQLITE_PATH);
  db2.exec(`UPDATE purchase_orders SET status='received' WHERE id IN (3,4);
    UPDATE purchase_orders SET status='partially_received' WHERE id=1;
    INSERT INTO purchase_invoices (id,supplier_id,posted_number,posted_date,invoice_number,invoice_amount,total_amount,status,purchase_order_id)
     VALUES (50,1,'PRINV-0050','2026-12-22','111',295,295,'posted',1);
    INSERT INTO purchase_invoice_items (id,purchase_invoice_id,product_id,purchase_order_item_id,unit_quantity,unit_bonus)
     VALUES (50,50,101,11,50,0);`);
  db2.close();
  const rows = udlRows();
  rows[0] = { ...rows[0], qty: 1, amount: 148, net: 149 };
  const out = await review.buildReview(parsed(rows));
  assert.equal(out.po_best_id, 1);
  assert.equal(out.po_candidates[0].lines[0].remaining_packs, 1);
  assert.equal(out.po_candidates[0].lines[0].qty_diff_packs, 0);
});

test('ECP row discount: review + prefill keep 7.85 on product, no bill discount', async () => {
  const rows = [{
    invoice_name: 'PANADOL 500MG TABLET', qty: 10, bonus: 0, tp: 26.17,
    batch: '349', expiry: '9-31', amount: 261.70,
    disc_pct: (7.85 / 261.70) * 100, disc_amt: 7.85,
    gst: 0, further: 0, add_gst: 0, adv: 1.27, net: 255.12, flags: [],
  }];
  const out = await review.buildReview({
    supplier_name: 'UDL DISTRIBUTION (PVT) LTD', format: 'generic',
    invoice: { number: 'M1', date: '2026-12-23', total: 255.12, advance_tax: 1.27, adv_in_net: true, bill_discount: null },
    rows, totals: { amount: 261.70, discount: 7.85, gst: 0, further: 0, add_gst: 0, net: 255.12, printed: {} },
    warnings: [],
  });
  assert.equal(out.rows[0].disc_amt, 7.85);
  assert.equal(out.totals.discount, 7.85);
  assert.equal(out.totals.bill_discount, null);
  const prefill = await review.buildPrefill({ supplier_id: 1, invoice: out.invoice, rows: out.rows });
  assert.equal(prefill.discount_amount, '');
  assert.equal(prefill.items[0].item_discount_amount, 7.85);
  assert.ok(Math.abs(prefill.items[0].item_discount_percentage - (7.85 / 261.70) * 100) < 1e-9);
  const rowNet = 10 * 26.17 * (1 - prefill.items[0].item_discount_percentage / 100) + 1.27;
  assert.ok(Math.abs(rowNet - 255.12) < 0.005);
});

// Full-test PO regressions (2026-12-25): wrong-strength candidate,
// fully-received line, duplicate PO-item claim, coverage >100%.
test('PO candidate identity: wrong strength / fully-received / duplicate claim never preselect', () => {
  const po = {
    id: 88, number: 'PO-88', date: '2026-12-20', status: 'partially_received',
    supplier_id: 1, supplier_name: 'AL AZIZ DISTRIBUTORS',
    items: [
      { id: 881, product_id: 501, product_name: 'EXTOR TABLET 5/80 MG', pack_size: 14,
        ordered_quantity: 70, received_quantity: 70, remaining_quantity: 0,
        unit_bonus: 0, remaining_bonus: 0, unit_purchase_price: 29.75,
        item_discount_percentage: 0 },
      { id: 882, product_id: 502, product_name: 'GRAVINATE TABLET', pack_size: 10,
        ordered_quantity: 10, received_quantity: 0, remaining_quantity: 10,
        unit_bonus: 0, remaining_bonus: 0, unit_purchase_price: 29.75,
        item_discount_percentage: 0 },
    ],
  };
  const rows = [
    // EXTOR 10/160 must not map to PO EXTOR 5/80 (strength blocker,
    // and that line is fully received anyway).
    { invoice_name: 'EXTOR 10/160 TABLETS 14S', product_id: 503, qty: 1, bonus: 0,
      tp: 595, pack_size: 14, candidate_ids: [501],
      candidates: [{ product_id: 501, blockers: ['strength 10/160MG != 5/80MG'] }] },
    // Two rows claiming the same open PO line for different
    // products: only the first candidate claim stands.
    { invoice_name: 'GRAVINATE 50MG TAB', product_id: 504, qty: 1, bonus: 0,
      tp: 297.5, pack_size: 10, candidate_ids: [502],
      candidates: [{ product_id: 502, blockers: [] }] },
    { invoice_name: 'OTHER TAB', product_id: 505, qty: 1, bonus: 0,
      tp: 297.5, pack_size: 10, candidate_ids: [502],
      candidates: [{ product_id: 502, blockers: [] }] },
  ];
  const c = scorePoCandidate(rows, { total: 1190, date: '2026-12-23' }, po);
  assert.equal(c.matched_rows, 1);
  assert.equal(c.lines[0].row_index, 1);
  assert.equal(c.extra.length, 2);
  assert.ok(c.confidence <= 1);
});

test('PO fully-received matches do not inflate confidence/coverage', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: 900 + i, product_id: 600 + i, product_name: `PRODUCT ${i} TAB`,
    pack_size: 10, ordered_quantity: 10, received_quantity: 10,
    remaining_quantity: 0, unit_bonus: 0, remaining_bonus: 0,
    unit_purchase_price: 10, item_discount_percentage: 0,
  }));
  items.push({ id: 999, product_id: 699, product_name: 'OPEN TAB', pack_size: 10,
    ordered_quantity: 10, received_quantity: 0, remaining_quantity: 10,
    unit_bonus: 0, remaining_bonus: 0, unit_purchase_price: 10,
    item_discount_percentage: 0 });
  const po = { id: 99, number: 'PO-99', date: '2026-12-20',
    status: 'partially_received', supplier_id: 1,
    supplier_name: 'MULLER', items };
  const rows = items.slice(0, 10).map((it) => ({
    invoice_name: it.product_name, product_id: it.product_id,
    qty: 1, bonus: 0, tp: 100, pack_size: 10,
  }));
  const c = scorePoCandidate(rows, { total: 1000, date: '2026-12-23' }, po);
  // Repeat-order products already received: weak evidence only,
  // never a 100% "receive against this PO" match.
  assert.ok(c.confidence < 0.6, `confidence ${c.confidence}`);
});

// Malik: a PO -> Purchase Invoice converted draft (and a Scan/OCR
// draft, incl. one matched to a PO) must let EVERYTHING be changed
// before saving — supplier, date, invoice no, products, qty, batch,
// expiry, prices, discount, tax, payment, remarks. The PO link and
// PO received-status still follow the receipt, the PO's own supplier
// never changes, and the original (PO) supplier is audited when the
// invoice supplier differs. Scratch SQLite only.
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
const SERVER_PORT = 4131;
const DATE = '2026-12-17';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `po-chg-sup-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let viewerToken; let cashId;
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
async function api(pathname, { method = 'GET', body = null, token = adminToken } = {}) {
  const h = { Authorization: `Bearer ${token}` };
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
  const name = `TEST CHG SUP ${seq}`;
  dbq(`INSERT INTO suppliers (name, phone) VALUES ('${name}','030077700${String(seq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM suppliers WHERE name='${name}';`));
}
async function makePo(supplierId, qty = 20) {
  const r = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: DATE, expected_received_date: DATE,
      notes: 'original PO note',
      items: [{
        product_id: prodA, pack_size: 10, ordered_quantity: qty,
        unit_purchase_price: 50, item_discount_percentage: 0, unit_bonus: 0,
      }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}
const piItem = (productId, qty, unit, sale, extra = {}) => ({
  product_id: productId, pack_size: 10, pack_quantity: qty / 10, unit_quantity: qty,
  pack_purchase_price: unit * 10, unit_purchase_price: unit, sub_total: qty * unit,
  pack_sale_price: sale * 10, unit_sale_price: sale, margin: 0,
  avg_price: unit, quantity: qty, unit_bonus: 0, pack_bonus: 0, ...extra,
});

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST CHG CAT');
       INSERT INTO brands (name) VALUES ('TEST CHG BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST CHG CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST CHG BRAND';"));
  const mk = (code, name) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
         VALUES ('${code}','${name}',10,0,500,1000,50,100,900,90,${catId},${brandId},'${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  prodA = mk('CHG-A', 'TEST CHG ORDERED');
  prodB = mk('CHG-B', 'TEST CHG EXTRA');
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  dbq('UPDATE settings SET purchase_ocr_enabled = 1 WHERE id = 1;');
  // Viewer: may look at POs/invoices, may not create a purchase invoice.
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST CHG VIEWER','chg-viewer@karobar.test','${adminHash}','active');
       INSERT INTO roles (name, guard_name) VALUES ('Chg Viewer','sanctum');`);
  const uid = Number(dbq("SELECT id FROM users WHERE email='chg-viewer@karobar.test';"));
  const roleId = Number(dbq("SELECT id FROM roles WHERE name='Chg Viewer';"));
  dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id) VALUES (${roleId}, 'AppModelsUser', ${uid});
       INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
         SELECT id, ${roleId} FROM permissions
         WHERE name IN ('purchase-order.view','purchase-invoice.view');`);
  const login = async (email) => {
    const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'password' }),
    });
    const json = await resp.json();
    assert.equal(resp.status, 200, JSON.stringify(json));
    return json.token;
  };
  adminToken = await login('admin@example.com');
  viewerToken = await login('chg-viewer@karobar.test');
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

test('PO->PI draft: supplier + every field changed saves; money/stock/PO exact; duplicate receipt refused', async () => {
  const poSup = makeSupplier();
  const newSup = makeSupplier();
  const po = await makePo(poSup, 20);
  const receiptKey = crypto.randomUUID();
  const cash0 = bal(cashId); const stockA0 = stock(prodA); const stockB0 = stock(prodB);
  // A: 20 x 62.50 less 20% item discount = 1000; B (extra): 10+5 bonus x 40 = 400.
  // Bill discount 140 -> 1260; GST 10% on A's post-discount base 900 = 90.
  // Total 1350, credit, 350 paid in cash now.
  const body = {
    supplier_id: newSup, invoice_type: 'credit', payment_method: 'cash',
    posted_date: '2026-12-20', invoice_number: 'CHANGED-BILL-1',
    invoice_amount: 1350, total_amount: 1350, total_paid: 350,
    discount_amount: 140, remarks: 'supplier changed at counter',
    purchase_order_id: po.id, receipt_key: receiptKey,
    items: [
      piItem(prodA, 20, 62.5, 110, {
        item_discount_percentage: 20, gst_rate: 10, adv_tax_rate: 0,
        batch: 'CHG-A1', expiry: '2028-02-29',
      }),
      piItem(prodB, 10, 40, 90, {
        unit_bonus: 5, pack_bonus: 0.5, quantity: 15, adv_tax_rate: 0,
        batch: 'CHG-B1', expiry: '2028-03-31',
      }),
    ],
  };
  const r = await api('/api/purchase-invoices', { method: 'POST', body });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 600));
  const piId = r.json.id;
  assert.equal(Number(r.json.supplier_id), newSup, 'changed supplier saved');
  assert.equal(Number(r.json.purchase_order_id), Number(po.id), 'PO link kept');
  assert.equal(Number(r.json.total_amount), 1350);
  assert.equal(Number(r.json.total_paid), 350);
  assert.equal(String(r.json.posted_date).slice(0, 10), '2026-12-20');
  assert.equal(r.json.invoice_number, 'CHANGED-BILL-1');
  assert.equal(r.json.remarks, 'supplier changed at counter');
  assert.equal(dbq(`SELECT supplier_id FROM purchase_orders WHERE id=${po.id};`), String(poSup),
    'PO keeps its own supplier');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received',
    'PO completes on the ordered line despite supplier change');
  assert.equal(stock(prodA), stockA0 + 20);
  assert.equal(stock(prodB), stockB0 + 15, 'extra qty + bonus stock in');
  assert.equal(Number(dbq(
    `SELECT quantity FROM batches WHERE product_id=${prodA} AND batch_number='CHG-A1';`)), 20);
  assert.equal(bal(cashId), cash0 - 350, 'only the amount paid now leaves cash');
  // Payable sits with the NEW supplier, not the PO supplier.
  assert.equal(dbq(
    `SELECT supplier_id || ':' || invoice_total || ':' || total_paid || ':' || credit_remaining
       FROM supplier_ledgers WHERE purchase_invoice_id=${piId} AND entry_type='invoice';`),
  `${newSup}:1350:350:1000`);
  assert.equal(dbq(
    `SELECT COUNT(*) FROM supplier_ledgers WHERE supplier_id=${poSup} AND purchase_invoice_id=${piId};`), '0');
  // Original PO supplier audited.
  const audit = dbq(
    `SELECT detail FROM actor_events WHERE entity_type='purchase_invoice' AND entity_id=${piId}
       AND action='supplier_changed_from_po' ORDER BY id DESC LIMIT 1;`);
  assert.ok(audit.includes(`"po_supplier_id":${poSup}`), `audit keeps PO supplier: ${audit}`);
  assert.ok(audit.includes(`"invoice_supplier_id":${newSup}`), `audit keeps invoice supplier: ${audit}`);

  // Same receipt again: refused, nothing moves twice.
  const dup = await api('/api/purchase-invoices', { method: 'POST', body });
  assert.equal(dup.status, 422, JSON.stringify(dup.json).slice(0, 400));
  assert.equal(stock(prodA), stockA0 + 20, 'duplicate receipt does not restock');
  assert.equal(bal(cashId), cash0 - 350, 'duplicate receipt does not repay');
  assert.equal(dbq(`SELECT COUNT(*) FROM purchase_invoices WHERE purchase_order_id=${po.id};`), '1');

  // Permission: a viewer cannot save the converted draft at all.
  const po2 = await makePo(poSup, 20);
  const denied = await api('/api/purchase-invoices', {
    method: 'POST', token: viewerToken,
    body: { ...body, invoice_number: 'CHANGED-BILL-DENIED', purchase_order_id: po2.id, receipt_key: crypto.randomUUID() },
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.json).slice(0, 300));
  assert.equal(dbq(`SELECT COUNT(*) FROM purchase_invoices WHERE purchase_order_id=${po2.id};`), '0');
  // A supplier that does not exist still 422s and moves nothing.
  const bad = await api('/api/purchase-invoices', {
    method: 'POST',
    body: { ...body, supplier_id: 999999, invoice_number: 'CHANGED-BILL-BAD', purchase_order_id: po2.id, receipt_key: crypto.randomUUID() },
  });
  assert.equal(bad.status, 422, JSON.stringify(bad.json).slice(0, 400));
  assert.equal(dbq(`SELECT COUNT(*) FROM purchase_invoices WHERE purchase_order_id=${po2.id};`), '0');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po2.id};`), 'ordered');
});

test('editing a PO-linked PI: supplier can change again; ledger follows, PO status stays', async () => {
  const poSup = makeSupplier();
  const firstSup = makeSupplier();
  const secondSup = makeSupplier();
  const po = await makePo(poSup, 20);
  const created = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: firstSup, invoice_type: 'credit', payment_method: 'cash',
      posted_date: DATE, invoice_number: 'CHG-EDIT-1',
      invoice_amount: 1000, total_amount: 1000, total_paid: 0,
      purchase_order_id: po.id, receipt_key: crypto.randomUUID(),
      items: [piItem(prodA, 20, 50, 100, { adv_tax_rate: 0 })],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 500));
  const piId = created.json.id;
  const cash0 = bal(cashId); const stockA0 = stock(prodA);
  const put = await api(`/api/purchase-invoices/${piId}`, {
    method: 'PUT',
    body: {
      supplier_id: secondSup, invoice_type: 'credit', payment_method: 'cash',
      posted_date: '2026-12-21', invoice_number: 'CHG-EDIT-1R',
      invoice_amount: 1200, total_amount: 1200, total_paid: 200,
      remarks: 'supplier corrected on edit',
      items: [piItem(prodA, 20, 60, 105, { adv_tax_rate: 0, batch: 'CHG-E1', expiry: '2028-04-30' })],
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 600));
  assert.equal(Number(put.json.supplier_id), secondSup);
  assert.equal(Number(put.json.purchase_order_id), Number(po.id), 'PO link kept on edit');
  assert.equal(Number(put.json.total_amount), 1200);
  assert.equal(stock(prodA), stockA0, 'same qty: stock unchanged by supplier/price edit');
  assert.equal(bal(cashId), cash0 - 200, 'new amount paid leaves cash once');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
  assert.equal(dbq(`SELECT supplier_id FROM purchase_orders WHERE id=${po.id};`), String(poSup));
  assert.equal(dbq(
    `SELECT supplier_id || ':' || invoice_total || ':' || total_paid || ':' || credit_remaining
       FROM supplier_ledgers WHERE purchase_invoice_id=${piId} AND entry_type='invoice';`),
  `${secondSup}:1200:200:1000`, 'payable moved to the corrected supplier');
  assert.equal(dbq(
    `SELECT COUNT(*) FROM supplier_ledgers WHERE supplier_id IN (${poSup},${firstSup}) AND purchase_invoice_id=${piId};`), '0');
  const audit = dbq(
    `SELECT detail FROM actor_events WHERE entity_type='purchase_invoice' AND entity_id=${piId}
       AND action='supplier_changed_from_po' ORDER BY id DESC LIMIT 1;`);
  assert.ok(audit.includes(`"po_supplier_id":${poSup}`), `edit audit keeps PO supplier: ${audit}`);
  assert.ok(audit.includes(`"invoice_supplier_id":${secondSup}`), `edit audit keeps invoice supplier: ${audit}`);
});

test('direct PO receive with items: changed supplier/payment/remarks honoured, replay is idempotent', async () => {
  const poSup = makeSupplier();
  const newSup = makeSupplier();
  const po = await makePo(poSup, 20);
  const receiptKey = crypto.randomUUID();
  const cash0 = bal(cashId); const stockA0 = stock(prodA);
  const body = {
    supplier_id: newSup, invoice_type: 'credit', payment_method: 'cash',
    posted_date: '2026-12-22', invoice_number: 'CHG-RECV-1',
    invoice_amount: 1100, total_amount: 1100, total_paid: 100,
    remarks: 'received from another supplier',
    receipt_key: receiptKey,
    items: [{
      product_id: prodA, unit_quantity: 20, unit_bonus: 0, pack_size: 10,
      unit_purchase_price: 55, unit_sale_price: 100, whole_sale_unit_price: 90,
      batch: 'CHG-R1', expiry: '2028-05-31', adv_tax_rate: 0,
    }],
  };
  const r = await api(`/api/purchase-orders/${po.id}/receive`, { method: 'POST', body });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 600));
  const pi = r.json.purchase_invoice;
  assert.ok(pi, 'receive returns the purchase invoice');
  assert.equal(Number(pi.supplier_id), newSup, 'changed supplier saved on direct receive');
  assert.equal(pi.invoice_type, 'credit');
  assert.equal(Number(pi.total_amount), 1100);
  assert.equal(Number(pi.total_paid), 100);
  assert.equal(String(pi.posted_date).slice(0, 10), '2026-12-22');
  assert.equal(pi.invoice_number, 'CHG-RECV-1');
  assert.equal(pi.remarks, 'received from another supplier');
  assert.equal(stock(prodA), stockA0 + 20);
  assert.equal(bal(cashId), cash0 - 100, 'only amount paid now leaves cash');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
  assert.equal(dbq(`SELECT supplier_id FROM purchase_orders WHERE id=${po.id};`), String(poSup));
  assert.equal(dbq(
    `SELECT supplier_id || ':' || credit_remaining FROM supplier_ledgers
      WHERE purchase_invoice_id=${pi.id} AND entry_type='invoice';`),
  `${newSup}:1000`, 'payable with the changed supplier');
  const audit = dbq(
    `SELECT detail FROM actor_events WHERE entity_type='purchase_invoice' AND entity_id=${pi.id}
       AND action='supplier_changed_from_po' ORDER BY id DESC LIMIT 1;`);
  assert.ok(audit.includes(`"po_supplier_id":${poSup}`), `receive audit: ${audit}`);

  // Replay same key + same payload: same invoice, no double stock/money.
  const replay = await api(`/api/purchase-orders/${po.id}/receive`, { method: 'POST', body });
  assert.equal(replay.status, 200, JSON.stringify(replay.json).slice(0, 400));
  assert.equal(Number(replay.json.purchase_invoice.id), Number(pi.id));
  assert.equal(stock(prodA), stockA0 + 20);
  assert.equal(bal(cashId), cash0 - 100);
  assert.equal(dbq(`SELECT COUNT(*) FROM purchase_invoices WHERE purchase_order_id=${po.id};`), '1');
  // Same key, different supplier: conflict, not a silent second receipt.
  const otherSup = makeSupplier();
  const conflict = await api(`/api/purchase-orders/${po.id}/receive`, {
    method: 'POST', body: { ...body, supplier_id: otherSup },
  });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.json).slice(0, 400));
  assert.equal(dbq(`SELECT COUNT(*) FROM purchase_invoices WHERE purchase_order_id=${po.id};`), '1');
});

test('OCR prefill against a PO with a changed supplier, then save the draft changed again', async () => {
  const poSup = makeSupplier();
  const ocrSup = makeSupplier();
  const finalSup = makeSupplier();
  const po = await makePo(poSup, 20);
  // Scan matched this PO but the operator picked a different supplier
  // in review: prefill must still build, PO-linked, with that supplier.
  const pre = await api('/api/purchase-ocr/prefill', {
    method: 'POST',
    body: {
      supplier_id: ocrSup, purchase_order_id: po.id,
      invoice: { number: 'OCR-BILL-1', date: '2026-12-23', total: 1000 },
      rows: [{
        product_id: prodA, invoice_name: 'TEST CHG ORDERED', qty: 2, bonus: 0,
        tp: 500, batch: 'OCR-A1', expiry: '5-28', amount: 1000, net: 1000,
      }],
    },
  });
  assert.equal(pre.status, 200, JSON.stringify(pre.json).slice(0, 600));
  assert.equal(Number(pre.json.supplier_id), ocrSup);
  assert.equal(Number(pre.json.purchase_order_id), Number(po.id));
  assert.ok(pre.json.receipt_key, 'prefill carries a receipt key');
  assert.equal(pre.json.items.length, 1);
  assert.notEqual(pre.json.items[0].purchase_order_item_id, null, 'row linked to PO line');

  // In the converted draft the operator changes supplier once more
  // (plus date/invoice no/remarks/payment) and saves.
  const cash0 = bal(cashId); const stockA0 = stock(prodA);
  const items = pre.json.items.map((it) => ({
    ...it, sub_total: 1000, margin: 0, avg_price: 50, quantity: 20, adv_tax_rate: 0,
  }));
  const saved = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: finalSup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: '2026-12-24', invoice_number: 'OCR-BILL-1R',
      invoice_amount: 1000, total_amount: 1000, total_paid: 1000,
      remarks: 'OCR supplier corrected',
      purchase_order_id: po.id, receipt_key: pre.json.receipt_key, items,
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.json).slice(0, 600));
  assert.equal(Number(saved.json.supplier_id), finalSup);
  assert.equal(Number(saved.json.purchase_order_id), Number(po.id));
  assert.equal(stock(prodA), stockA0 + 20);
  assert.equal(bal(cashId), cash0 - 1000);
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
  assert.equal(dbq(`SELECT supplier_id FROM purchase_orders WHERE id=${po.id};`), String(poSup));
  const audit = dbq(
    `SELECT detail FROM actor_events WHERE entity_type='purchase_invoice' AND entity_id=${saved.json.id}
       AND action='supplier_changed_from_po' ORDER BY id DESC LIMIT 1;`);
  assert.ok(audit.includes(`"po_supplier_id":${poSup}`), `OCR save audit: ${audit}`);
  assert.ok(audit.includes(`"invoice_supplier_id":${finalSup}`), `OCR save audit: ${audit}`);

  // OCR draft with NO PO: supplier change was and stays a plain save.
  const pre2 = await api('/api/purchase-ocr/prefill', {
    method: 'POST',
    body: {
      supplier_id: ocrSup,
      invoice: { number: 'OCR-BILL-2', date: '2026-12-23', total: 500 },
      rows: [{
        product_id: prodB, invoice_name: 'TEST CHG EXTRA', qty: 1, bonus: 0,
        tp: 500, batch: 'OCR-B1', expiry: '6-28', amount: 500, net: 500,
      }],
    },
  });
  assert.equal(pre2.status, 200, JSON.stringify(pre2.json).slice(0, 400));
  assert.equal(pre2.json.purchase_order_id, null);
  const stockB0 = stock(prodB);
  const saved2 = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: finalSup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: '2026-12-24', invoice_number: 'OCR-BILL-2R',
      invoice_amount: 500, total_amount: 500, total_paid: 500,
      items: pre2.json.items.map((it) => ({
        ...it, sub_total: 500, margin: 0, avg_price: 50, quantity: 10, adv_tax_rate: 0,
      })),
    },
  });
  assert.equal(saved2.status, 201, JSON.stringify(saved2.json).slice(0, 500));
  assert.equal(Number(saved2.json.supplier_id), finalSup);
  assert.equal(stock(prodB), stockB0 + 10);
});

// Sales/POS/returns/customers/doctors/products/brands/categories/barcodes/
// stock audit regression (2026-12-17): page-workflow create/edit/delete/
// reverse/add/save against a scratch SQLite DB, plus the bugs the audit
// found (blank/duplicate master names, customer-delete cascade into sale
// returns, bulk-update-meta dangling FKs, stock-adjustment duplicate/NaN
// rows + linked disposal/stocktake reversal, disposal against a missing
// batch falling back to unbatched, NaN money in sale/return calcs, return
// posted-number collision 500, posted-draft rewrite by uuid, store-credit
// delete of a cash sale keeping the money with no credit, meta edit of a
// reversed invoice, stocktake finalize eating the unbatched remainder).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3953;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `salesaudit-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let tok;
let catId; let brandId; let supplierId; let custId; let walkInId; let productId;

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
  const h = { Authorization: `Bearer ${tok}` };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: resp.status, json, text };
}
const qty = (pid = productId) => Number(dbq(`SELECT quantity FROM products WHERE id=${pid};`));
const batchQty = (pid, bn) => Number(dbq(`SELECT COALESCE(SUM(quantity),0) FROM batches WHERE product_id=${pid} AND batch_number='${bn}';`));

function saleBody({ customer = custId, qty: q = 2, price = 100, type = 'debit', receive = null, ...extra } = {}) {
  const total = q * price;
  return {
    invoice_type: type, sale_type: 'retail', customer_id: customer, date: '2026-12-17',
    payment_method: 'cash', gross_amount: total, total,
    total_receive: receive === null ? (type === 'credit' ? 0 : total) : receive,
    items: [{ product_id: productId, pack_size: 10, pack_quantity: q / 10, unit_quantity: q, quantity: q, pack_price: price * 10, price, item_discount_percentage: 0, sub_total: total }],
    ...extra,
  };
}
function productBody(name, code, barcode, extra = {}) {
  return {
    product_code: code, name, pack_size: 10, category_id: catId, brand_id: brandId,
    supplier_id: supplierId, barcode, narcotic: 'no', quantity: 0,
    pack_purchase_price: 500, pack_sale_price: 1000, unit_purchase_price: 50, unit_sale_price: 100,
    whole_sale_pack_price: 800, whole_sale_unit_price: 80, ...extra,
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
       INSERT INTO suppliers (name, phone) VALUES ('TEST AUDIT SUPPLIER','03000000009');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');
       INSERT INTO customers (name, phone) VALUES ('TEST AUDIT Customer','03000000001');`);
  catId = Number(dbq("SELECT id FROM categories WHERE name='TEST AUDIT CAT';"));
  brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST AUDIT BRAND';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST AUDIT SUPPLIER';"));
  walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  custId = Number(dbq("SELECT id FROM customers WHERE name='TEST AUDIT Customer';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, supplier_id, barcode, narcotic)
       VALUES ('AUD-A','TEST AUDIT-A',10,1000,500,1000,50,100,800,80,${catId},${brandId},${supplierId},'AUD-A-BC','no');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='AUD-A';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const lj = await login.json();
  assert.equal(login.status, 200, JSON.stringify(lj));
  tok = lj.token;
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

test('masters: category/brand/customer/doctor create-edit-delete + blank & case-duplicate names rejected', async () => {
  // Category
  let r = await api('/api/categories', { method: 'POST', body: { name: '  Audit Cat Two  ' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.name, 'Audit Cat Two');
  const c2 = r.json.id;
  r = await api('/api/categories', { method: 'POST', body: { name: 'audit cat two' } });
  assert.equal(r.status, 422, `case dup category: ${JSON.stringify(r.json)}`);
  r = await api(`/api/categories/${c2}`, { method: 'PUT', body: { name: '   ' } });
  assert.equal(r.status, 422);
  r = await api(`/api/categories/${c2}`, { method: 'PUT', body: { name: 'Audit Cat Renamed' } });
  assert.equal(r.status, 200);
  r = await api(`/api/categories/${catId}`, { method: 'DELETE' });
  assert.equal(r.status, 422, 'category in use blocked');
  r = await api(`/api/categories/${c2}`, { method: 'DELETE' });
  assert.equal(r.status, 204);

  // Brand
  r = await api('/api/brands', { method: 'POST', body: { name: '   ' } });
  assert.equal(r.status, 422, `blank brand: ${JSON.stringify(r.json)}`);
  r = await api('/api/brands', { method: 'POST', body: { name: 'Audit Brand Two' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const b2 = r.json.id;
  r = await api('/api/brands', { method: 'POST', body: { name: ' audit brand two ' } });
  assert.equal(r.status, 422, `dup brand: ${JSON.stringify(r.json)}`);
  r = await api(`/api/brands/${b2}`, { method: 'PUT', body: { name: '' } });
  assert.equal(r.status, 422, `blank brand edit: ${JSON.stringify(r.json)}`);
  r = await api(`/api/brands/${b2}`, { method: 'PUT', body: { name: 'Audit Brand Renamed' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await api(`/api/brands/${brandId}`, { method: 'DELETE' });
  assert.equal(r.status, 422, 'brand in use blocked');
  r = await api(`/api/brands/${b2}`, { method: 'DELETE' });
  assert.equal(r.status, 204);

  // Customer
  r = await api('/api/customers', { method: 'POST', body: { name: '   ', phone: '03001111111' } });
  assert.equal(r.status, 422, `blank customer: ${JSON.stringify(r.json)}`);
  r = await api('/api/customers', { method: 'POST', body: { name: 'Audit Cust Two', phone: '03001111112' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const cu2 = r.json.id;
  r = await api('/api/customers', { method: 'POST', body: { name: 'audit cust two', phone: '03001111113' } });
  assert.equal(r.status, 422, `dup customer: ${JSON.stringify(r.json)}`);
  r = await api(`/api/customers/${cu2}`, { method: 'PUT', body: { name: '' } });
  assert.equal(r.status, 422, `blank customer edit: ${JSON.stringify(r.json)}`);
  r = await api(`/api/customers/${cu2}`, { method: 'PUT', body: { name: 'Audit Cust Renamed', phone: '03001111112' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await api(`/api/customers/${cu2}`, { method: 'DELETE' });
  assert.equal(r.status, 204);

  // Doctor
  r = await api('/api/doctors', { method: 'POST', body: { name: '   ' } });
  assert.equal(r.status, 422);
  r = await api('/api/doctors', { method: 'POST', body: { name: 'Dr Audit', pmdc_number: '12345', hospital_clinic: 'Audit Clinic', is_active: 1 } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const d1 = r.json.id;
  assert.equal(r.json.hospital, 'Audit Clinic');
  r = await api(`/api/doctors/${d1}`, { method: 'PUT', body: { name: 'Dr Audit Edited', is_active: 0 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(Number(r.json.is_active), 0);
  r = await api(`/api/doctors/${d1}`, { method: 'DELETE' });
  assert.equal(r.status, 204);
});

test('products: create-edit-delete, trim/case-duplicate, bulk-update-meta FK validation', async () => {
  let r = await api('/api/products', { method: 'POST', body: productBody('  Audit Prod Two  ', 'AUD-B', 'AUD-B-BC') });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.name, 'Audit Prod Two');
  const p2 = r.json.id;
  r = await api('/api/products', { method: 'POST', body: productBody('audit prod two', 'AUD-C', 'AUD-C-BC') });
  assert.equal(r.status, 422, `case dup product name: ${JSON.stringify(r.json)}`);
  r = await api('/api/products', { method: 'POST', body: productBody('Audit Prod Three', 'aud-b', 'AUD-D-BC') });
  assert.equal(r.status, 422, `case dup product code: ${JSON.stringify(r.json)}`);
  r = await api(`/api/products/${p2}`, { method: 'PUT', body: productBody('   ', 'AUD-B', 'AUD-B-BC') });
  assert.equal(r.status, 422, `blank product edit: ${JSON.stringify(r.json)}`);
  r = await api(`/api/products/${p2}`, { method: 'PUT', body: productBody('Audit Prod Two Edited', 'AUD-B', 'AUD-B-BC', { unit_sale_price: 120 }) });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // bulk meta: dangling FK must 422, not 500/dangle; valid move works
  r = await api('/api/products/bulk-update-meta', { method: 'PATCH', body: { product_ids: [p2], category_id: 999999 } });
  assert.equal(r.status, 422, `bulk meta bad fk: ${r.status} ${JSON.stringify(r.json)}`);
  r = await api('/api/products/bulk-update-meta', { method: 'PATCH', body: { product_ids: [p2], brand_id: brandId } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // delete: stocked product blocked, zero-qty unused deletes
  r = await api(`/api/products/${productId}`, { method: 'DELETE' });
  assert.equal(r.status, 422);
  r = await api(`/api/products/${p2}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
});

test('sale POS: create, edit, reverse, delete + NaN discount/tax + negative receive rejected', async () => {
  const q0 = qty();
  let r = await api('/api/sale-invoices', { method: 'POST', body: saleBody({ qty: 2 }) });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const inv1 = r.json.id || r.json.invoice?.id;
  assert.ok(inv1, JSON.stringify(r.json));
  assert.equal(qty(), q0 - 2);
  // edit qty 2 -> 3
  const show = await api(`/api/sale-invoices/${inv1}`);
  const editBody = saleBody({ qty: 3, posted_number: show.json.posted_number });
  r = await api(`/api/sale-invoices/${inv1}`, { method: 'PUT', body: editBody });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(qty(), q0 - 3);
  // reverse restores stock; second reverse 422; meta edit of reversed blocked
  r = await api(`/api/sale-invoices/${inv1}/reverse`, { method: 'POST', body: { reason: 'audit reverse' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(qty(), q0);
  r = await api(`/api/sale-invoices/${inv1}/reverse`, { method: 'POST', body: { reason: 'again please' } });
  assert.equal(r.status, 422);
  r = await api(`/api/sale-invoices/${inv1}/meta`, { method: 'PUT', body: { doctor_name: 'Dr Sneaky' } });
  assert.equal(r.status, 422, `meta on reversed: ${r.status} ${JSON.stringify(r.json)}`);
  // NaN money must 422 and save nothing
  const invCount = Number(dbq('SELECT COUNT(*) FROM sale_invoices;'));
  r = await api('/api/sale-invoices', { method: 'POST', body: saleBody({ discount_amount: 'abc' }) });
  assert.equal(r.status, 422, `NaN discount: ${r.status} ${JSON.stringify(r.json)}`);
  r = await api('/api/sale-invoices', { method: 'POST', body: saleBody({ tax_amount: 'xyz' }) });
  assert.equal(r.status, 422, `NaN tax: ${r.status} ${JSON.stringify(r.json)}`);
  r = await api('/api/sale-invoices', { method: 'POST', body: saleBody({ receive: -50 }) });
  assert.equal(r.status, 422, `negative receive: ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(Number(dbq('SELECT COUNT(*) FROM sale_invoices;')), invCount);
  assert.equal(qty(), q0);
  // delete cash sale with mode=credit must record the store credit owed
  r = await api('/api/sale-invoices', { method: 'POST', body: saleBody({ qty: 1 }) });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const inv2 = r.json.id || r.json.invoice?.id;
  const posted2 = (await api(`/api/sale-invoices/${inv2}`)).json.posted_number;
  r = await api(`/api/sale-invoices/${inv2}?mode=credit`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(qty(), q0);
  const credit = Number(dbq(`SELECT COALESCE(SUM(-invoice_total),0) FROM customer_ledgers WHERE customer_id=${custId} AND posted_number='${posted2}';`));
  assert.equal(credit, 100, 'store credit ledger for deleted cash sale');
});

test('sale return: create-edit-delete restores stock/cash; NaN + posted-number collision 422', async () => {
  const q0 = qty();
  let r = await api('/api/sale-invoices', { method: 'POST', body: saleBody({ qty: 4 }) });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const invId = r.json.id || r.json.invoice?.id;
  assert.equal(qty(), q0 - 4);
  const retBody = (q, extra = {}) => ({
    customer_id: custId, sale_invoice_id: invId, date: '2026-12-17',
    settlement_mode: 'cash_refund', payment_method: 'cash',
    items: [{ product_id: productId, unit_sale_quantity: 4, unit_return_quantity: q, unit_sale_price: 100, item_discount_percentage: 0 }],
    ...extra,
  });
  r = await api('/api/sale-returns', { method: 'POST', body: retBody(2, { discount_amount: 'abc' }) });
  assert.equal(r.status, 422, `NaN return discount: ${r.status} ${JSON.stringify(r.json)}`);
  r = await api('/api/sale-returns', { method: 'POST', body: { ...retBody(2), items: [{ product_id: productId, unit_return_quantity: 2, unit_sale_price: 'abc' }] } });
  assert.equal(r.status, 422, `NaN return price: ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(qty(), q0 - 4);
  r = await api('/api/sale-returns', { method: 'POST', body: retBody(2) });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const retId = r.json.id;
  const retPosted = r.json.posted_number;
  assert.equal(qty(), q0 - 2);
  // over-return beyond entitlement blocked
  r = await api('/api/sale-returns', { method: 'POST', body: retBody(3) });
  assert.equal(r.status, 422, `over-return: ${JSON.stringify(r.json)}`);
  // edit 2 -> 1
  r = await api(`/api/sale-returns/${retId}`, { method: 'PUT', body: { ...retBody(1), posted_number: retPosted } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(qty(), q0 - 3);
  // second return, then rename first onto its number -> 422 not 500
  r = await api('/api/sale-returns', { method: 'POST', body: retBody(1) });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const ret2 = r.json.id; const ret2Posted = r.json.posted_number;
  r = await api(`/api/sale-returns/${retId}`, { method: 'PUT', body: { ...retBody(1), posted_number: ret2Posted } });
  assert.equal(r.status, 422, `posted dup: ${r.status} ${JSON.stringify(r.json)}`);
  // customer with returns (but delete invoices first is blocked by returns) —
  // delete guard: customer delete must not cascade-destroy returns
  r = await api(`/api/customers/${custId}`, { method: 'DELETE' });
  assert.equal(r.status, 422);
  // delete both returns: stock back to q0-4, then reverse sale
  r = await api(`/api/sale-returns/${ret2}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await api(`/api/sale-returns/${retId}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(qty(), q0 - 4);
  r = await api(`/api/sale-invoices/${invId}/reverse`, { method: 'POST', body: { reason: 'audit cleanup' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(qty(), q0);
});

test('customer delete blocked by sale return alone (no invoice)', async () => {
  let r = await api('/api/customers', { method: 'POST', body: { name: 'Audit Return Only Cust', phone: '03002222222' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const c = r.json.id;
  // Unlinked returns are capped to net sold history + need a reason
  // (FULL-test fix B): sell 1 first, return it unlinked, then remove
  // the invoice rows so the return alone remains.
  r = await api('/api/sale-invoices', { method: 'POST', body: saleBody({ customer: c, qty: 1 }) });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const seedInvId = r.json.id;
  r = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: c, date: '2026-12-17', settlement_mode: 'cash_refund', payment_method: 'cash',
      remarks: 'Returned without bill copy',
      items: [{ product_id: productId, unit_return_quantity: 1, unit_sale_price: 100, item_discount_percentage: 0 }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const retId = r.json.id;
  dbq(`DELETE FROM sale_invoice_items WHERE sale_invoice_id=${seedInvId};
       DELETE FROM sale_invoices WHERE id=${seedInvId};`);
  r = await api(`/api/customers/${c}`, { method: 'DELETE' });
  assert.equal(r.status, 422, `delete cust with return: ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(Number(dbq(`SELECT COUNT(*) FROM sale_returns WHERE id=${retId};`)), 1);
  r = await api(`/api/sale-returns/${retId}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
});

test('barcodes: template create-edit-delete + scan lookup', async () => {
  let r = await api('/api/barcodes/templates', {
    method: 'POST',
    body: { name: 'Audit Label', paper_type: 'roll', width_mm: 50, height_mm: 30, orientation: 'landscape', columns: 1, rows: 1 },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const tId = r.json.template.id;
  r = await api(`/api/barcodes/templates/${tId}`, { method: 'PUT', body: { name: 'Audit Label Edited', width_mm: 60 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.template.name, 'Audit Label Edited');
  r = await api('/api/barcodes/scan?barcode=AUD-A-BC');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.product.id, productId);
  r = await api('/api/barcodes/scan?barcode=NOPE-404');
  assert.equal(r.status, 404);
  r = await api(`/api/barcodes/templates/${tId}`, { method: 'DELETE' });
  // 422 only if it is the sole template; otherwise deleted
  assert.ok([200, 422].includes(r.status), JSON.stringify(r.json));
});

test('stock adjustment: create-delete reverses; duplicate rows + NaN rejected', async () => {
  const q0 = qty();
  let r = await api('/api/stock-adjustments', {
    method: 'POST',
    body: {
      posted_number: 'STADJ-AUDIT-1', posted_date: '2026-12-17', note: 'audit dup',
      items: [
        { product_id: productId, actual_qty: q0 - 5 },
        { product_id: productId, actual_qty: q0 - 5 },
      ],
    },
  });
  assert.equal(r.status, 422, `dup adjustment rows: ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(qty(), q0);
  r = await api('/api/stock-adjustments', {
    method: 'POST',
    body: { posted_number: 'STADJ-AUDIT-2', posted_date: '2026-12-17', note: 'audit nan', items: [{ product_id: productId, actual_qty: 'abc' }] },
  });
  assert.equal(r.status, 422, `NaN actual: ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(qty(), q0);
  r = await api('/api/stock-adjustments', {
    method: 'POST',
    body: { posted_number: 'STADJ-AUDIT-3', posted_date: '2026-12-17', note: 'audit ok', items: [{ product_id: productId, actual_qty: q0 - 5 }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const adjId = r.json.id;
  assert.equal(qty(), q0 - 5);
  r = await api(`/api/stock-adjustments/${adjId}`, { method: 'PUT', body: {} });
  assert.equal(r.status, 405);
  r = await api(`/api/stock-adjustments/${adjId}`, { method: 'DELETE' });
  assert.equal(r.status, 204);
  assert.equal(qty(), q0);
});

test('stock disposal: missing batch 422 (no unbatched fallback); quarantine-restore; linked adjustment delete blocked', async () => {
  const q0 = qty();
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity) VALUES (${productId},'AUD-BATCH-1','2027-06-01',10);`);
  // product qty includes the batch for this probe: bump total by 10
  dbq(`UPDATE products SET quantity = quantity + 10 WHERE id=${productId};`);
  const q1 = qty();
  let r = await api('/api/stock-disposals', {
    method: 'POST',
    body: {
      disposal_date: '2026-12-17', status: 'quarantined', cause: 'shelf_expiry', disposal_method: 'quarantine_holding',
      items: [{ product_id: productId, batch_number: 'NO-SUCH-BATCH', dispose_qty: 3 }],
    },
  });
  assert.equal(r.status, 422, `missing batch disposal: ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(qty(), q1);
  r = await api('/api/stock-disposals', {
    method: 'POST',
    body: {
      disposal_date: '2026-12-17', status: 'quarantined', cause: 'shelf_expiry', disposal_method: 'quarantine_holding',
      items: [{ product_id: productId, batch_number: 'AUD-BATCH-1', dispose_qty: 4 }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const dispId = r.json.disposal.id;
  const adjId = r.json.disposal.stock_adjustment_id;
  assert.equal(batchQty(productId, 'AUD-BATCH-1'), 6);
  assert.equal(qty(), q1 - 4);
  // deleting the linked adjustment directly must not reverse behind the disposal
  r = await api(`/api/stock-adjustments/${adjId}`, { method: 'DELETE' });
  assert.equal(r.status, 422, `linked adj delete: ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(qty(), q1 - 4);
  // restore returns stock exactly once
  r = await api(`/api/stock-disposals/${dispId}/restore`, { method: 'POST', body: { reason: 'audit restore' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(batchQty(productId, 'AUD-BATCH-1'), 10);
  assert.equal(qty(), q1);
  r = await api(`/api/stock-disposals/${dispId}/restore`, { method: 'POST', body: {} });
  assert.equal(r.status, 422);
  // cleanup batch probe stock
  dbq(`DELETE FROM batches WHERE product_id=${productId} AND batch_number='AUD-BATCH-1'; UPDATE products SET quantity=${q0} WHERE id=${productId};`);
});

test('stocktake: create-start-count-finalize keeps unbatched remainder; linked adjustment delete blocked', async () => {
  // fresh product: total 20 = batch 10 + unbatched 10; count batch 8, unbatched row absent
  // (snapshot creates unbatched row when >0, so instead: total 20, batch 20 at snapshot,
  // then unbatched appears via direct qty bump before finalize)
  let r = await api('/api/products', { method: 'POST', body: productBody('Audit Stocktake Prod', 'AUD-ST', 'AUD-ST-BC', { quantity: 20 }) });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const pid = r.json.id;
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity) VALUES (${pid},'AUD-ST-B1','2027-06-01',20);`);
  r = await api('/api/stocktake-sessions', { method: 'POST', body: { session_type: 'cycle', scope_type: 'category', scope_id: catId, is_blind: 0 } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const sessId = r.json.id;
  r = await api(`/api/stocktake-sessions/${sessId}/start`, { method: 'PATCH', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // unbatched stock arrives after snapshot (e.g. return): total 25 = batch 20 + unbatched 5
  dbq(`UPDATE products SET quantity=25 WHERE id=${pid};`);
  const items = await api(`/api/stocktake-sessions/${sessId}/items?per_page=500`);
  const rows = items.json.data || items.json;
  for (const it of rows) {
    const counted = Number(it.product_id) === pid ? 18 : Number(it.system_qty || 0);
    const pr = await api(`/api/stocktake-items/${it.id}`, { method: 'PATCH', body: { counted_qty: counted } });
    assert.equal(pr.status, 200, JSON.stringify(pr.json));
  }
  r = await api(`/api/stocktake-sessions/${sessId}/submit-review`, { method: 'PATCH', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await api(`/api/stocktake-sessions/${sessId}/finalize`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(batchQty(pid, 'AUD-ST-B1'), 18);
  assert.equal(qty(pid), 23, 'finalize keeps unbatched 5 + counted batch 18');
  const adjId = r.json.stock_adjustment_id;
  assert.ok(adjId);
  r = await api(`/api/stock-adjustments/${adjId}`, { method: 'DELETE' });
  assert.equal(r.status, 422, `stocktake adj delete: ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(qty(pid), 23);
});

test('invoice draft: hold, post once, posted draft cannot be rewritten by uuid; discard works', async () => {
  const q0 = qty();
  const payload = saleBody({ qty: 1 });
  let r = await api('/api/invoice-drafts', { method: 'POST', body: { type: 'sale_retail', uuid: 'audit-draft-uuid-1', payload } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const draftId = r.json.id;
  r = await api(`/api/invoice-drafts/${draftId}/post`, { method: 'POST', body: {} });
  assert.ok([200, 201].includes(r.status), `${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(qty(), q0 - 1);
  // re-post is idempotent
  r = await api(`/api/invoice-drafts/${draftId}/post`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(qty(), q0 - 1);
  // rewriting the posted draft via POST-by-uuid must be refused
  r = await api('/api/invoice-drafts', { method: 'POST', body: { type: 'sale_retail', uuid: 'audit-draft-uuid-1', payload: saleBody({ qty: 9 }) } });
  assert.equal(r.status, 422, `posted draft rewrite: ${r.status} ${JSON.stringify(r.json)}`);
  // discard a fresh draft
  r = await api('/api/invoice-drafts', { method: 'POST', body: { type: 'sale_retail', payload: saleBody({ qty: 1 }) } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const d2 = r.json.id;
  r = await api(`/api/invoice-drafts/${d2}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await api(`/api/invoice-drafts/${d2}/post`, { method: 'POST', body: {} });
  assert.ok([404, 422].includes(r.status), JSON.stringify(r.json));
  assert.equal(qty(), q0 - 1);
});

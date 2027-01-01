// Live-backend regressions (2027-01-01 investigation), scratch SQLite.
// Dashboard invalidation/r2/date/KPI, sale paisa total, credit method,
// returns original batch/price + unknown batch, purchase GST explicit
// zero / tax report / print summary / float qty, forecast supplier /
// cost / date / PO deduct, Recovery unassigned separate, negative
// batch guards, accounting/HR item discount + commission dates,
// cheque validation/status/cash account, PRRET sequence immutable.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 4127;
const pad = (n) => String(n).padStart(2, '0');
const day = (offset) => {
  const d = new Date(); d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const TODAY = day(0);
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `live-backend-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token;
let productId; let customerId; let supplierId; let supplier2Id; let cashAccountId; let bankAccountId;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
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
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: resp.status, json, text };
}
const saleBody = (extra = {}) => ({
  invoice_type: 'debit', sale_type: 'retail', customer_id: customerId,
  date: TODAY, payment_method: 'cash', total_receive: 90.50,
  items: [{ product_id: productId, pack_size: 10, quantity: 1, price: 90.50, sub_total: 90.50, batch_number: 'LB-B1', expiry: '2099-06-30' }],
  ...extra,
});
const purchaseBody = (extra = {}) => ({
  supplier_id: supplierId, invoice_type: 'credit', payment_method: 'cash',
  posted_date: TODAY, invoice_number: `LB-${Math.random().toString(36).slice(2, 9)}`,
  invoice_amount: 500, total_amount: 500,
  items: [{
    product_id: productId, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
    pack_purchase_price: 500, unit_purchase_price: 50, sub_total: 500,
    pack_sale_price: 1000, unit_sale_price: 100, margin: 50, avg_price: 50,
    quantity: 10, batch: 'LB-B1', expiry: '2099-06-30',
  }],
  ...extra,
});

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await login.json();
  assert.equal(login.status, 200, JSON.stringify(loginJson));
  token = loginJson.token || loginJson.access_token;
  dbq(`INSERT INTO categories (name) VALUES ('LB CAT');
       INSERT INTO brands (name) VALUES ('LB BRAND');
       INSERT INTO customers (name, phone) VALUES ('LB Customer', '03001110001');
       INSERT INTO suppliers (name, phone) VALUES ('LB Supplier', '03002220001'), ('LB Supplier2', '03002220002');
       UPDATE settings SET business_mode='both', distribution_grandfathered=1 WHERE id=1;`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='LB CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='LB BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, avg_price, category_id, brand_id, barcode)
       VALUES ('LB-P1', 'LB Product', 10, 1000, 500, 1000, 50, 100, 50, ${catId}, ${brandId}, 'LB-BC1');
       INSERT INTO batches (product_id, batch_number, expiry_date, quantity)
       VALUES ((SELECT id FROM products WHERE product_code='LB-P1'), 'LB-B1', '2099-06-30', 1000);`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='LB-P1';"));
  customerId = Number(dbq("SELECT id FROM customers WHERE name='LB Customer';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='LB Supplier';"));
  supplier2Id = Number(dbq("SELECT id FROM suppliers WHERE name='LB Supplier2';"));
  cashAccountId = Number(dbq("SELECT id FROM accounts WHERE type='cash' ORDER BY is_default DESC, id LIMIT 1;"));
  bankAccountId = Number(dbq("SELECT id FROM accounts WHERE type='bank' AND is_active=1 ORDER BY is_default DESC, id LIMIT 1;"));
  if (!bankAccountId) {
    dbq("INSERT INTO accounts (name, type, opening_balance, current_balance, is_default, is_active) VALUES ('LB Bank', 'bank', 100000, 100000, 1, 1);");
    bankAccountId = Number(dbq("SELECT id FROM accounts WHERE name='LB Bank';"));
  }
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.ok([200, 201].includes(open.status), JSON.stringify(open.json));
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

test('dashboard dates validated, paisa totals, category last-day, cache invalidation', async () => {
  let r = await api('/api/dashboard/summary?date_from=2027-02-30&date_to=2027-03-01');
  assert.equal(r.status, 422, r.text);
  r = await api(`/api/dashboard/summary?date_from=${TODAY}&date_to=${day(-1)}`);
  assert.equal(r.status, 422, r.text);

  r = await api('/api/sale-invoices', { method: 'POST', body: saleBody() });
  assert.equal(r.status, 201, r.text);
  assert.equal(Number(dbq(`SELECT total FROM sale_invoices WHERE id=${r.json.id};`)), 90.50, 'paisa total not integer-rounded');

  r = await api(`/api/dashboard/summary?date_from=${TODAY}&date_to=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.totals.sales, 90.50);
  assert.equal(r.json.series.sales[0].value, 90.50);

  // Sale dated with a time on the last day still counts in category.
  dbq(`UPDATE sale_invoices SET date='${TODAY} 15:30:00' WHERE id=(SELECT MAX(id) FROM sale_invoices);`);
  r = await api(`/api/dashboard/sales-by-category?date_from=${TODAY}&date_to=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  const cat = (r.json.data || []).find((c) => c.category === 'LB CAT');
  assert.ok(cat && cat.value === 90.50, JSON.stringify(r.json));

  // Mutation outside sale/purchase/return routers invalidates KPI cache.
  r = await api(`/api/dashboard/kpi-metrics?date_from=${TODAY}&date_to=${TODAY}`);
  const beforeCount = r.json.customers;
  const created = await api('/api/customers', {
    method: 'POST', body: { name: 'LB Cache Customer', phone: '03001110002' },
  });
  assert.equal(created.status, 201, created.text);
  r = await api(`/api/dashboard/kpi-metrics?date_from=${TODAY}&date_to=${TODAY}`);
  assert.equal(r.json.customers, beforeCount + 1, 'KPI cache invalidated by customer create');
});

test('credit sale payment method null/credit/stale cash stores credit', async () => {
  for (const method of [null, 'credit', 'cash', undefined]) {
    const body = saleBody({
      invoice_type: 'credit', total_receive: 0,
      items: [{ product_id: productId, pack_size: 10, quantity: 1, price: 100, sub_total: 100, batch_number: 'LB-B1', expiry: '2099-06-30' }],
    });
    if (method === undefined) delete body.payment_method;
    else body.payment_method = method;
    const r = await api('/api/sale-invoices', { method: 'POST', body });
    assert.equal(r.status, 201, `${method}: ${r.text}`);
    const stored = dbq(`SELECT payment_method || '|' || COALESCE(account_id,'null') FROM sale_invoices WHERE id=${r.json.id};`);
    assert.equal(stored, 'credit|null', `method ${method}`);
  }
  let r = await api('/api/sale-invoices', {
    method: 'POST', body: saleBody({ payment_method: 'credit' }),
  });
  assert.equal(r.status, 422, 'debit sale with credit method rejects');
  r = await api('/api/sale-invoices', {
    method: 'POST',
    body: saleBody({ invoice_type: 'credit', payment_method: 'credit', total_receive: 10 }),
  });
  assert.equal(r.status, 422, 'received money needs a real method');
});

test('purchase float qty, GST explicit zero, tax report, print summary', async () => {
  let r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody({
      items: [{ ...purchaseBody().items[0], unit_quantity: 2.5, quantity: 2.5 }],
    }),
  });
  assert.equal(r.status, 422, `float unit qty: ${r.text}`);

  // Fractional pack resolving to whole units succeeds (0.2 x 10 = 2).
  r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody({
      invoice_amount: 100, total_amount: 100,
      items: [{ ...purchaseBody().items[0], pack_quantity: 0.2, unit_quantity: 2, quantity: 2, sub_total: 100 }],
    }),
  });
  assert.equal(r.status, 201, `fractional pack whole units: ${r.text}`);

  // Explicit GST amount 0 clears a stale profile rate.
  r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody({
      invoice_amount: 450, total_amount: 450,
      items: [{
        ...purchaseBody().items[0], item_discount_percentage: 10, sub_total: 450,
        gst_rate: 18, gst_amount: 0, gst_claimable: 1,
      }],
    }),
  });
  assert.equal(r.status, 201, r.text);
  const gstZeroId = r.json.id;
  assert.equal(Number(dbq(`SELECT COALESCE(gst_amount,0) FROM purchase_invoices WHERE id=${gstZeroId};`)), 0);
  assert.equal(Number(dbq(`SELECT COALESCE(gst_rate,0) FROM purchase_invoice_items WHERE purchase_invoice_id=${gstZeroId};`)), 0);

  // Claimable GST purchase: tax report input tax + base, print item discount.
  r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody({
      invoice_amount: 531, total_amount: 531,
      items: [{
        ...purchaseBody().items[0], item_discount_percentage: 10, sub_total: 450,
        gst_rate: 18, gst_claimable: 1,
      }],
    }),
  });
  assert.equal(r.status, 201, r.text);
  const gstId = r.json.id;
  const gstAmt = Number(dbq(`SELECT gst_claimable_amount FROM purchase_invoices WHERE id=${gstId};`));
  assert.ok(gstAmt > 0, `claimable GST stored ${gstAmt}`);

  r = await api(`/api/reports/tax-return?date_from=${TODAY}&date_to=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  const rows = r.json.input_register?.data || r.json.input_register || [];
  const row = rows.find((x) => x.id === `PI-${gstId}`);
  assert.ok(row, `input register row: ${JSON.stringify(rows).slice(0, 500)}`);
  assert.equal(row.tax_amount, gstAmt, 'input tax includes claimable GST');
  assert.equal(row.taxable_amount, 450, 'taxable base strips GST');
  assert.equal(row.gst_claimable_amount, gstAmt);

  r = await api(`/api/purchase-invoices/${gstId}/print`);
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.match(r.text, /Item Discount|Item discount/i);
  assert.match(r.text, /50\.00/, 'print shows Rs 50 item discount');
});

test('returns inherit original batch/price; unknown batch rejects', async () => {
  // Original sale at Rs 100 with 10% item discount, batch LB-B1.
  let r = await api('/api/sale-invoices', {
    method: 'POST',
    body: saleBody({
      total_receive: 180,
      items: [{
        product_id: productId, pack_size: 10, quantity: 2, price: 100,
        item_discount_percentage: 10, sub_total: 180,
        batch_number: 'LB-B1', expiry: '2099-06-30',
      }],
    }),
  });
  assert.equal(r.status, 201, r.text);
  const saleId = r.json.id;
  const stockBefore = Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`));

  // Inflated client price is overridden by the original price/discount.
  r = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerId, sale_invoice_id: saleId, date: TODAY,
      settlement_mode: 'credit_note',
      items: [{
        product_id: productId, unit_return_quantity: 1,
        unit_sale_price: 9999, item_discount_percentage: 0,
        batch_number: 'LB-B1', expiry: '2099-06-30',
      }],
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(Number(r.json.total), 90, 'refund at original 100 - 10%');
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`)), stockBefore + 1);

  // Unknown batch on a linked return rejects, stock unchanged.
  r = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerId, sale_invoice_id: saleId, date: TODAY,
      settlement_mode: 'credit_note',
      items: [{
        product_id: productId, unit_return_quantity: 1, unit_sale_price: 100,
        batch_number: 'LB-NOPE', expiry: '2099-06-30',
      }],
    },
  });
  assert.equal(r.status, 422, r.text);
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`)), stockBefore + 1);

  // Unlinked unknown batch rejects too.
  r = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerId, date: TODAY, settlement_mode: 'credit_note',
      reason: 'customer return',
      items: [{
        product_id: productId, unit_return_quantity: 1, unit_sale_price: 100,
        batch_number: 'LB-GHOST', expiry: '2099-06-30',
      }],
    },
  });
  assert.equal(r.status, 422, r.text);
});

test('PRRET sequence immutable: peek, PUT change, delete-recreate', async () => {
  let r = await api('/api/purchase-returns/new-code');
  assert.equal(r.status, 200, r.text);
  const peeked = r.json.posted_number;
  r = await api('/api/purchase-returns/new-code');
  assert.equal(r.json.posted_number, peeked, 'peek does not allocate');

  const mkReturn = () => api('/api/purchase-returns', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: TODAY, settlement_mode: 'credit_note', remarks: 'damaged stock return',
      items: [{
        product_id: productId, pack_size: 10, return_pack_quantity: 0.1,
        return_unit_quantity: 1, pack_purchase_price: 500,
        unit_purchase_price: 50, batch: 'LB-B1', expiry: '2099-06-30',
      }],
    },
  });
  r = await mkReturn();
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.posted_number, peeked);
  const firstId = r.json.id;

  r = await api(`/api/purchase-returns/${firstId}`, {
    method: 'PUT',
    body: {
      supplier_id: supplierId, date: TODAY, settlement_mode: 'credit_note', remarks: 'damaged stock return',
      posted_number: 'PRRET-9999',
      items: [{
        product_id: productId, pack_size: 10, return_pack_quantity: 0.1,
        return_unit_quantity: 1, pack_purchase_price: 500,
        unit_purchase_price: 50, batch: 'LB-B1', expiry: '2099-06-30',
      }],
    },
  });
  assert.equal(r.status, 422, `posted number immutable: ${r.text}`);

  r = await api(`/api/purchase-returns/${firstId}`, { method: 'DELETE' });
  assert.ok([200, 204].includes(r.status), r.text);
  r = await mkReturn();
  assert.equal(r.status, 201, r.text);
  assert.notEqual(r.json.posted_number, peeked, 'deleted PRRET number never reused');
});

test('negative batch guard: purchase delete after stock sold rejects', async () => {
  // Small dedicated product: buy 10 in batch, sell 8, delete purchase.
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, avg_price, barcode, category_id, brand_id)
       VALUES ('LB-P2', 'LB Product2', 10, 0, 500, 1000, 50, 100, 50, 'LB-BC2',
         (SELECT id FROM categories WHERE name='LB CAT'),
         (SELECT id FROM brands WHERE name='LB BRAND'));`);
  const p2 = Number(dbq("SELECT id FROM products WHERE product_code='LB-P2';"));
  let r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody({
      items: [{ ...purchaseBody().items[0], product_id: p2, batch: 'LB-B2' }],
    }),
  });
  assert.equal(r.status, 201, r.text);
  const piId = r.json.id;
  r = await api('/api/sale-invoices', {
    method: 'POST',
    body: saleBody({
      total_receive: 800,
      items: [{
        product_id: p2, pack_size: 10, quantity: 8, price: 100, sub_total: 800,
        batch_number: 'LB-B2', expiry: '2099-06-30',
      }],
    }),
  });
  assert.equal(r.status, 201, r.text);
  r = await api(`/api/purchase-invoices/${piId}`, { method: 'DELETE' });
  assert.equal(r.status, 422, `delete purchase with sold stock: ${r.text}`);
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${p2};`)), 2);
  assert.equal(Number(dbq(`SELECT quantity FROM batches WHERE product_id=${p2} AND batch_number='LB-B2';`)), 2);
});

test('forecast supplier link, last-day sale, open PO deducted, consistent cost', async () => {
  dbq(`INSERT INTO product_suppliers (product_id, supplier_id, last_purchase_price, is_preferred)
       VALUES (${productId}, ${supplier2Id}, 55, 0)
       ON CONFLICT(product_id, supplier_id) DO UPDATE SET last_purchase_price=55;`);
  // Open PO for 100 units of the product (still to receive).
  let r = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplier2Id, date: TODAY, expected_received_date: day(3), status: 'ordered',
      items: [{
        product_id: productId, pack_size: 10, ordered_quantity: 100,
        unit_purchase_price: 50, pack_purchase_price: 500,
      }],
    },
  });
  assert.ok([200, 201].includes(r.status), r.text);
  r = await api(`/api/purchase-orders/forecast?date_from=${TODAY}&date_to=${TODAY}&projected_days=30&supplier_id=${supplier2Id}`);
  assert.equal(r.status, 200, r.text);
  const item = (r.json.items || []).find((i) => i.product_id === productId);
  assert.ok(item, `forecast via product_suppliers link: ${JSON.stringify(r.json).slice(0, 400)}`);
  assert.ok(item.units_sold > 0, 'last-day sale counted');
  assert.equal(item.on_order_units, 100, 'open PO still-to-receive reported');
  assert.equal(item.pack_price, Math.round(item.unit_purchase_price * item.pack_size * 100) / 100,
    'pack/unit cost consistent');
});

test('recovery unassigned separate from filtered route', async () => {
  let r = await api('/api/distribution/zones', { method: 'POST', body: { name: 'LB Zone' } });
  assert.equal(r.status, 201, r.text);
  const zoneId = r.json.id;
  r = await api('/api/customers', {
    method: 'POST', body: { name: 'LB No Town Due', phone: '03001110003' },
  });
  assert.equal(r.status, 201, r.text);
  const noTown = r.json.id;
  r = await api('/api/sale-invoices', {
    method: 'POST',
    body: saleBody({
      invoice_type: 'credit', customer_id: noTown, payment_method: 'credit',
      total_receive: 0,
      items: [{ product_id: productId, pack_size: 10, quantity: 1, price: 461, sub_total: 461, batch_number: 'LB-B1', expiry: '2099-06-30' }],
    }),
  });
  assert.equal(r.status, 201, r.text);
  r = await api(`/api/distribution/recovery?zone_id=${zoneId}`);
  assert.equal(r.status, 200, r.text);
  assert.ok(!r.json.rows.some((x) => x.customer_id === noTown),
    'unassigned not in filtered rows');
  const un = (r.json.unassigned_rows || []).find((x) => x.customer_id === noTown);
  assert.ok(un && un.total_due === 461, `unassigned separate: ${JSON.stringify(r.json.totals)}`);
  assert.equal(r.json.totals.total_due, r.json.totals.filtered_due);
  assert.equal(r.json.totals.grand_total_due,
    Math.round((r.json.totals.filtered_due + r.json.totals.unassigned_due) * 100) / 100);
});

test('accounting item discount and HR commission period rules', async () => {
  // Sale with item discount today: accounting discounts include it.
  let r = await api('/api/sale-invoices', {
    method: 'POST',
    body: saleBody({
      total_receive: 90,
      items: [{
        product_id: productId, pack_size: 10, quantity: 1, price: 100,
        item_discount_percentage: 10, sub_total: 90,
        batch_number: 'LB-B1', expiry: '2099-06-30',
      }],
    }),
  });
  assert.equal(r.status, 201, r.text);
  r = await api(`/api/accounting/overview?date_from=${TODAY}&date_to=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  const discRow = (r.json.trial_balance?.rows || []).find((x) => x.code === '4300');
  const discounts = discRow ? Number(discRow.debit) : null;
  assert.ok(discounts >= 10, `item discount in accounting: ${JSON.stringify(r.json).slice(0, 400)}`);

  // Employee fixed-per-invoice; sale today counts, future return does
  // not claw back this period.
  dbq(`INSERT INTO employees (employee_code, name, commission_type, commission_rate, status)
       VALUES ('LB-E1', 'LB Salesman', 'fixed_per_invoice', 25, 'active');`);
  const empId = Number(dbq("SELECT id FROM employees WHERE employee_code='LB-E1';"));
  r = await api('/api/sale-invoices', {
    method: 'POST',
    body: saleBody({
      salesman_id: empId, total_receive: 100,
      items: [{ product_id: productId, pack_size: 10, quantity: 1, price: 100, sub_total: 100, batch_number: 'LB-B1', expiry: '2099-06-30' }],
    }),
  });
  assert.equal(r.status, 201, r.text);
  const empSaleId = r.json.id;
  r = await api('/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: customerId, sale_invoice_id: empSaleId, date: day(10),
      settlement_mode: 'credit_note',
      items: [{ product_id: productId, unit_return_quantity: 1, unit_sale_price: 100 }],
    },
  });
  assert.equal(r.status, 201, r.text);
  r = await api(`/api/hr/commissions?from=${TODAY}&to=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  const rows = r.json.rows || r.json.data || [];
  const emp = rows.find((x) => Number(x.employee_id) === empId);
  assert.ok(emp, `commission row: ${JSON.stringify(r.json).slice(0, 400)}`);
  assert.equal(emp.commission_earned, 25, 'future return does not reduce this period');
  assert.equal(emp.net_sales, 100);
});

test('cheque validation, future cleared, deposit cash account, register sync', async () => {
  const base = {
    party_type: 'customer', party_id: customerId, amount: 100,
    payment_date: TODAY, payment_method: 'cheque',
  };
  let r = await api('/api/payments', { method: 'POST', body: { ...base } });
  assert.equal(r.status, 422, `missing cheque identity: ${r.text}`);
  r = await api('/api/payments', {
    method: 'POST',
    body: {
      ...base, cheque_number: 'LB-CHQ-1', bank_name: 'LB Bank',
      cheque_date: day(5), cheque_status: 'cleared',
    },
  });
  assert.equal(r.status, 422, `future cheque cleared: ${r.text}`);
  r = await api('/api/payments', {
    method: 'POST',
    body: { ...base, payment_method: 'cash', cheque_status: 'pending' },
  });
  assert.equal(r.status, 422, 'cheque status on cash rejects');

  r = await api('/api/payments', {
    method: 'POST',
    body: {
      ...base, cheque_number: 'LB-CHQ-2', bank_name: 'LB Bank',
      cheque_date: TODAY, cheque_status: 'pending',
    },
  });
  assert.equal(r.status, 201, r.text);
  const paymentId = r.json.payment?.id || r.json.id;
  // Deposit into Cash in Hand rejects.
  r = await api(`/api/payments/${paymentId}/cheque-status`, {
    method: 'POST', body: { status: 'deposited', account_id: cashAccountId },
  });
  assert.equal(r.status, 422, `deposit into cash: ${r.text}`);
  // Deposit into bank works and syncs a register row if present.
  dbq(`INSERT INTO cheque_register (direction, party_type, party_id, payment_id, cheque_number, bank_name, cheque_date, amount, status)
       VALUES ('received', 'customer', ${customerId}, ${paymentId}, 'LB-CHQ-2', 'LB Bank', '${TODAY}', 100, 'received')
       ON CONFLICT(payment_id) DO NOTHING;`);
  r = await api(`/api/payments/${paymentId}/cheque-status`, {
    method: 'POST', body: { status: 'deposited', account_id: bankAccountId },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(dbq(`SELECT status FROM cheque_register WHERE payment_id=${paymentId};`), 'deposited');
  assert.equal(Number(dbq(`SELECT deposit_account_id FROM cheque_register WHERE payment_id=${paymentId};`)), bankAccountId);
});

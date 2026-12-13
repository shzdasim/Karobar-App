// FBR Digital Invoicing v1.12 — payload builder, response parser and
// sync-core tests. The gateway is ALWAYS mocked (injected fetch); no
// live FBR call is made. Integration part runs against a throwaway
// SQLite DB created in /tmp.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildDiPayload, validateDiPayload, parseFbrResponse, distribute } =
  require('../src/services/fbrDi.js');

const settings = {
  store_name: 'City Pharmacy',
  address: 'Main Bazaar Road',
  fbr_seller_ntn: '1234567-8',
  fbr_seller_province: 'Punjab',
  fbr_default_hs_code: '3004.9099',
  fbr_scenario_id: 'SN001',
  fbr_default_sale_type: 'Goods at standard rate (default)',
  fbr_default_rate: '18%',
  fbr_default_uom: 'Numbers, pieces, units',
};
const customer = {
  name: 'Walk-in Customer', address: '', tax_number: '', tax_status: 'unregistered',
};
const invoice = {
  id: 1, posted_number: 'SI-1', date: '2026-12-01', customer_id: 1,
  discount_amount: 10, tax_percentage: 18, tax_amount: 32.4, total: 212,
};
const items = [
  { product_id: 1, product_name: 'Paracetamol 500mg', quantity: 2, price: 50, sub_total: 90, hs_code: '3004.9099' },
  { product_id: 2, product_name: 'Vitamin C', quantity: 1, price: 100, sub_total: 100 },
];

test('builder: sale invoice header + item arithmetic (sandbox)', () => {
  const { payload, errors } = buildDiPayload({
    documentType: 'sale_invoice', document: invoice, items, customer,
    settings, environment: 'sandbox',
  });
  assert.deepEqual(errors, []);
  assert.equal(payload.invoiceType, 'Sale Invoice');
  assert.equal(payload.invoiceDate, '2026-12-01');
  assert.equal(payload.sellerNTNCNIC, '1234567-8');
  assert.equal(payload.sellerBusinessName, 'City Pharmacy');
  assert.equal(payload.sellerAddress, 'Main Bazaar Road');
  assert.equal(payload.buyerRegistrationType, 'Unregistered');
  assert.equal(payload.buyerProvince, 'Punjab'); // falls back to seller province
  assert.equal(payload.scenarioId, 'SN001');
  assert.equal('invoiceRefNo' in payload, false);
  assert.equal(payload.items.length, 2);
  const [a, b] = payload.items;
  // Line A: gross 100, item discount 10, bill-discount share, tax share.
  assert.equal(a.hsCode, '3004.9099');
  assert.equal(a.valueSalesExcludingST, 100);
  assert.equal(a.rate, '18%');
  assert.equal(a.uoM, 'Numbers, pieces, units');
  assert.equal(a.saleType, 'Goods at standard rate (default)');
  for (const it of payload.items) {
    const expected = Math.round((it.valueSalesExcludingST - it.discount
      + it.salesTaxApplicable + it.extraTax + it.furtherTax + it.fedPayable) * 100) / 100;
    assert.equal(it.totalValues, expected);
    for (const f of ['fixedNotifiedValueOrRetailPrice', 'salesTaxWithheldAtSource',
      'extraTax', 'furtherTax', 'fedPayable']) assert.equal(it[f], 0);
    assert.equal(it.sroScheduleNo, '');
    assert.equal(it.sroItemSerialNo, '');
  }
  const sum = (f) => Math.round(payload.items.reduce((s, i) => s + i[f], 0) * 100) / 100;
  assert.equal(sum('discount'), 20); // 10 item + 10 bill
  assert.equal(sum('salesTaxApplicable'), 32.4); // header tax, exact
  assert.equal(b.hsCode, '3004.9099'); // default HS fallback
});

test('builder: production omits scenarioId; tax-free bill labels 0% not 18%', () => {
  const { payload, errors } = buildDiPayload({
    documentType: 'sale_invoice',
    document: { ...invoice, discount_amount: 0, tax_percentage: 0, tax_amount: 0 },
    items, customer, settings, environment: 'production',
  });
  assert.deepEqual(errors, []);
  assert.equal('scenarioId' in payload, false);
  assert.equal(payload.items[0].rate, '0%');
  assert.equal(payload.items[0].salesTaxApplicable, 0);
});

test('builder: registered buyer without NTN is an error', () => {
  const { errors } = buildDiPayload({
    documentType: 'sale_invoice', document: invoice, items,
    customer: { ...customer, tax_status: 'registered' },
    settings, environment: 'sandbox',
  });
  assert.ok(errors.some((e) => e.includes('buyerNTNCNIC')));
});

test('builder: debit note carries invoiceRefNo; 180-day cap enforced', () => {
  const ret = {
    id: 9, posted_number: 'SR-1', date: '2026-12-10', customer_id: 1,
    sale_invoice_id: 1, discount_amount: 0, tax_percentage: 0, tax_amount: 0, total: 50,
  };
  const retItems = [{ product_id: 1, product_name: 'Paracetamol 500mg', unit_return_quantity: 1, unit_sale_price: 50, sub_total: 50 }];
  const original = { ...invoice, fbr_invoice_number: 'FBR-ORIG-1' };
  const ok = buildDiPayload({
    documentType: 'sale_return', document: ret, items: retItems, customer,
    settings, environment: 'production', original,
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.payload.invoiceType, 'Debit Note');
  assert.equal(ok.payload.invoiceRefNo, 'FBR-ORIG-1');

  const late = buildDiPayload({
    documentType: 'sale_return', document: { ...ret, date: '2027-07-01' },
    items: retItems, customer, settings, environment: 'production', original,
  });
  assert.ok(late.errors.some((e) => e.includes('180')));

  const unsynced = buildDiPayload({
    documentType: 'sale_return', document: ret, items: retItems, customer,
    settings, environment: 'production', original: { ...invoice, fbr_invoice_number: null },
  });
  assert.ok(unsynced.errors.some((e) => e.includes('no FBR invoice number')));
});

test('validate: tampered totalValues fails arithmetic', () => {
  const { payload } = buildDiPayload({
    documentType: 'sale_invoice', document: invoice, items, customer,
    settings, environment: 'sandbox',
  });
  payload.items[0].totalValues += 5;
  const errors = validateDiPayload(payload, { environment: 'sandbox' });
  assert.ok(errors.some((e) => e.includes('totalValues')));
});

test('distribute: parts sum exactly with residual on last line', () => {
  assert.deepEqual(distribute(10, [1, 1, 1]), [3.33, 3.33, 3.34]);
  assert.deepEqual(distribute(0, [5, 5]), [0, 0]);
});

test('parser: success extracts invoice + item numbers', () => {
  const p = parseFbrResponse(200, {
    invoiceNumber: 'FBR-123', dated: '2026-12-01',
    items: [{ itemSNo: 1, invoiceNumber: 'FBR-123-1' }, { itemSNo: 2, invoiceNumber: 'FBR-123-2' }],
  });
  assert.equal(p.ok, true);
  assert.equal(p.invoiceNumber, 'FBR-123');
  assert.deepEqual(p.itemNumbers, ['FBR-123-1', 'FBR-123-2']);
});

test('parser: business rejection inside HTTP 200 is a failure', () => {
  const p = parseFbrResponse(200, { response: { errorCode: '0001', error: 'Invalid HS code' } });
  assert.equal(p.ok, false);
  assert.equal(p.errorCode, '0001');
  assert.match(p.error, /Invalid HS code/);
  const noNumber = parseFbrResponse(200, { status: 'Success' });
  assert.equal(noNumber.ok, false);
  const httpFail = parseFbrResponse(500, { raw: 'boom' });
  assert.equal(httpFail.ok, false);
  // Validate endpoint: no invoice number expected.
  const v = parseFbrResponse(200, { status: 'Valid' }, { requireInvoiceNumber: false });
  assert.equal(v.ok, true);
});

// ---------------------------------------------------------------------------
// Sync core against a throwaway SQLite DB, gateway mocked via injected fetch.
// ---------------------------------------------------------------------------
const tmpDb = path.join(os.tmpdir(), `karobar-fbr-di-test-${process.pid}.sqlite`);
for (const suffix of ['', '-wal', '-shm']) fs.rmSync(tmpDb + suffix, { force: true });
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = tmpDb;

const { pool } = require('../src/db.js');
const fbr = require('../src/routes/fbr.js');
const { syncDocumentCore, resolveValidateUrl, resolvePosId, effectiveConfig } = fbr._internals;

function mockFetch(handler) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
    const { status = 200, data } = handler(url, JSON.parse(opts.body));
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) };
  };
  fn.calls = calls;
  return fn;
}

async function seedDb() {
  await pool.query(`CREATE TABLE settings (
    id INTEGER PRIMARY KEY, store_name TEXT, address TEXT,
    fbr_enabled INTEGER DEFAULT 0, fbr_environment TEXT DEFAULT 'sandbox',
    fbr_mode TEXT DEFAULT 'digital_invoicing', fbr_bearer_token TEXT,
    fbr_pos_id TEXT, fbr_seller_ntn TEXT, fbr_seller_strn TEXT,
    fbr_seller_province TEXT DEFAULT 'Punjab', fbr_sandbox_url TEXT,
    fbr_production_url TEXT, fbr_default_hs_code TEXT DEFAULT '3004.9099',
    fbr_scenario_id TEXT DEFAULT 'SN001', fbr_auto_sync INTEGER DEFAULT 1)`);
  await pool.query(`CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT)`);
  await pool.query(`CREATE TABLE customers (
    id INTEGER PRIMARY KEY, name TEXT, address TEXT, tax_number TEXT, tax_status TEXT)`);
  await pool.query(`CREATE TABLE sale_invoices (
    id INTEGER PRIMARY KEY, customer_id INTEGER, posted_number TEXT, date TEXT,
    discount_amount NUMERIC DEFAULT 0, tax_percentage NUMERIC DEFAULT 0,
    tax_amount NUMERIC DEFAULT 0, total NUMERIC DEFAULT 0, terminal_id INTEGER)`);
  await pool.query(`CREATE TABLE sale_invoice_items (
    id INTEGER PRIMARY KEY, sale_invoice_id INTEGER, product_id INTEGER,
    quantity INTEGER, price NUMERIC, sub_total NUMERIC)`);
  await pool.query(`CREATE TABLE sale_returns (
    id INTEGER PRIMARY KEY, sale_invoice_id INTEGER, customer_id INTEGER,
    posted_number TEXT, date TEXT, discount_amount NUMERIC DEFAULT 0,
    tax_percentage NUMERIC DEFAULT 0, tax_amount NUMERIC DEFAULT 0,
    total NUMERIC DEFAULT 0, terminal_id INTEGER)`);
  await pool.query(`CREATE TABLE sale_return_items (
    id INTEGER PRIMARY KEY, sale_return_id INTEGER, product_id INTEGER,
    unit_return_quantity INTEGER, unit_sale_price NUMERIC, sub_total NUMERIC)`);
  await pool.query(`CREATE TABLE terminals (
    id INTEGER PRIMARY KEY, name TEXT, kind TEXT, status TEXT, fbr_pos_id TEXT)`);
  await fbr.ensureFbrSchema();
  await pool.query(
    `INSERT INTO settings (id, store_name, address, fbr_enabled, fbr_bearer_token,
       fbr_seller_ntn, fbr_pos_id) VALUES (1, 'City Pharmacy', 'Main Bazaar Road', 1, 'test-token', '1234567-8', 'SHOP-POS')`
  );
  await pool.query("INSERT INTO customers (id, name, tax_status) VALUES (1, 'Walk-in Customer', 'unregistered')");
  await pool.query("INSERT INTO products (id, name, hs_code) VALUES (1, 'Paracetamol 500mg', '3004.9099')");
  await pool.query("INSERT INTO terminals (id, name, kind, status, fbr_pos_id) VALUES (7, 'Counter 2', 'counter', 'authorized', 'TERM-POS-7')");
}

async function addInvoice(id, extra = {}) {
  await pool.query(
    `INSERT INTO sale_invoices (id, customer_id, posted_number, date, discount_amount,
       tax_percentage, tax_amount, total, terminal_id)
     VALUES (?, 1, ?, '2026-12-01', 0, 0, 0, 100, ?)`,
    [id, `SI-${id}`, extra.terminal_id || null]
  );
  await pool.query(
    `INSERT INTO sale_invoice_items (sale_invoice_id, product_id, quantity, price, sub_total)
     VALUES (?, 1, 2, 50, 100)`, [id]
  );
}

test('sync core: success persists FBR number; second sync never re-posts', async () => {
  await seedDb();
  await addInvoice(101);
  const fetchImpl = mockFetch(() => ({
    data: { invoiceNumber: 'FBR-101', items: [{ itemSNo: 1, invoiceNumber: 'FBR-101-1' }] },
  }));
  const first = await syncDocumentCore('sale_invoice', 101, { fetchImpl });
  assert.equal(first.httpStatus, 200);
  assert.equal(first.body.status, 'synced');
  assert.equal(first.body.fbr_invoice_number, 'FBR-101');
  assert.equal(fetchImpl.calls.length, 1);
  assert.match(fetchImpl.calls[0].url, /postinvoicedata_sb$/);
  assert.equal(fetchImpl.calls[0].headers.Authorization, 'Bearer test-token');
  assert.equal(fetchImpl.calls[0].body.invoiceType, 'Sale Invoice');
  assert.equal(fetchImpl.calls[0].body.items[0].hsCode, '3004.9099');

  const [[doc]] = await pool.query('SELECT * FROM sale_invoices WHERE id = 101');
  assert.equal(doc.fbr_invoice_number, 'FBR-101');
  assert.equal(doc.fbr_status, 'synced');
  assert.deepEqual(JSON.parse(doc.fbr_item_numbers), ['FBR-101-1']);
  assert.ok(doc.fbr_synced_at);
  assert.match(doc.fbr_response, /FBR-101/);
  const [[q]] = await pool.query(
    "SELECT * FROM fbr_sync_queue WHERE document_type = 'sale_invoice' AND document_id = 101");
  assert.equal(q.status, 'synced');
  assert.equal(q.fbr_invoice_number, 'FBR-101');
  assert.match(q.response, /FBR-101/);

  const second = await syncDocumentCore('sale_invoice', 101, { fetchImpl });
  assert.equal(second.body.status, 'already_synced');
  assert.equal(fetchImpl.calls.length, 1); // no second POST
});

test('sync core: HTTP 200 business rejection marks failed, error persisted', async () => {
  await addInvoice(102);
  const fetchImpl = mockFetch(() => ({
    data: { response: { errorCode: '0052', error: 'Buyer province invalid' } },
  }));
  const r = await syncDocumentCore('sale_invoice', 102, { fetchImpl });
  assert.equal(r.httpStatus, 502);
  assert.equal(r.body.status, 'failed');
  assert.equal(r.body.error_code, '0052');
  const [[doc]] = await pool.query('SELECT * FROM sale_invoices WHERE id = 102');
  assert.equal(doc.fbr_status, 'failed');
  assert.match(doc.fbr_error, /Buyer province invalid/);
  assert.equal(doc.fbr_invoice_number, null);
});

test('sync core: concurrent claim returns in_progress without posting', async () => {
  await addInvoice(103);
  const claim = await fbr._internals.claimQueueRow('sale_invoice', 103);
  assert.equal(claim.claimed, true);
  const fetchImpl = mockFetch(() => ({ data: { invoiceNumber: 'FBR-103' } }));
  const r = await syncDocumentCore('sale_invoice', 103, { fetchImpl });
  assert.equal(r.httpStatus, 409);
  assert.equal(r.body.status, 'in_progress');
  assert.equal(fetchImpl.calls.length, 0);
  // Stale claim (crashed attempt) can be re-claimed.
  await pool.query(
    "UPDATE fbr_sync_queue SET updated_at = datetime('now', '-10 minutes') WHERE document_id = 103");
  const retry = await syncDocumentCore('sale_invoice', 103, { fetchImpl });
  assert.equal(retry.body.status, 'synced');
  assert.equal(fetchImpl.calls.length, 1);
});

test('sync core: return syncs as Debit Note referencing original FBR number', async () => {
  await pool.query(
    `INSERT INTO sale_returns (id, sale_invoice_id, customer_id, posted_number, date, total)
     VALUES (201, 101, 1, 'SR-201', '2026-12-05', 50)`);
  await pool.query(
    `INSERT INTO sale_return_items (sale_return_id, product_id, unit_return_quantity, unit_sale_price, sub_total)
     VALUES (201, 1, 1, 50, 50)`);
  const fetchImpl = mockFetch(() => ({ data: { invoiceNumber: 'FBR-DN-201', items: [] } }));
  const r = await syncDocumentCore('sale_return', 201, { fetchImpl });
  assert.equal(r.body.status, 'synced');
  assert.equal(fetchImpl.calls[0].body.invoiceType, 'Debit Note');
  assert.equal(fetchImpl.calls[0].body.invoiceRefNo, 'FBR-101');
});

test('auto-sync: disabled does nothing; enabled+auto syncs', async () => {
  await addInvoice(104);
  await pool.query('UPDATE settings SET fbr_enabled = 0 WHERE id = 1');
  const off = await fbr.maybeTriggerFbrAutoSync(104, { awaitSync: true });
  assert.equal(off.triggered, false);
  const [[docOff]] = await pool.query('SELECT fbr_status FROM sale_invoices WHERE id = 104');
  assert.equal(docOff.fbr_status, null);

  await pool.query('UPDATE settings SET fbr_enabled = 1, fbr_auto_sync = 1 WHERE id = 1');
  const fetchImpl = mockFetch(() => ({ data: { invoiceNumber: 'FBR-104', items: [] } }));
  const on = await fbr.maybeTriggerFbrAutoSync(104, { awaitSync: true, fetchImpl });
  assert.equal(on.triggered, true);
  assert.equal(on.result.body.status, 'synced');
});

test('validate URL derivation + per-terminal POS id', async () => {
  const cfg = effectiveConfig({ fbr_environment: 'sandbox', fbr_mode: 'digital_invoicing' });
  assert.match(resolveValidateUrl(cfg), /validateinvoicedata_sb$/);
  const prodCfg = effectiveConfig({ fbr_environment: 'production', fbr_mode: 'digital_invoicing' });
  assert.match(resolveValidateUrl(prodCfg), /validateinvoicedata$/);
  const posCfg = effectiveConfig({ fbr_pos_id: 'SHOP-POS' });
  assert.equal(await resolvePosId(posCfg, { terminal_id: 7 }), 'TERM-POS-7');
  assert.equal(await resolvePosId(posCfg, { terminal_id: null }), 'SHOP-POS');
  assert.equal(await resolvePosId(posCfg, {}), 'SHOP-POS');
});

test('cleanup: remove throwaway DB', async () => {
  try { await pool.end(); } catch (_) { /* shim may not need it */ }
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(tmpDb + suffix, { force: true });
});

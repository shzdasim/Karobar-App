// Perf Batch 3 City (audit Q11): Online Orders desk list batching.
// Was ~4 sequential queries per row; a 50-order page must now load
// in a handful of queries with identical output (lines, invoice
// snapshot/link, channel, badge counts). Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3984;
const scratchDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `perf-batch3-city-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
process.env.CUSTOMER_APP_RELAY = 'file';

let server; let agent; let token; let pool;
let queryCount = 0;
let orderQueryCount = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();

async function api(pathname) {
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { headers: { Authorization: `Bearer ${token}` } });
  return { status: resp.status, json: await resp.json().catch(() => ({})) };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  ({ pool } = require('../src/db.js'));
  const orig = pool.query.bind(pool);
  pool.query = (...a) => {
    queryCount++;
    if (/order_request|sale_invoice/.test(String(a[0] || ''))) orderQueryCount++;
    return orig(...a);
  };
  const mod = await import('../src/index.js');
  server = mod.server || mod.default?.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
      if (r.ok) break;
    } catch { /* retry */ }
    await sleep(200);
  }
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  token = (await login.json()).token;
  assert.ok(token, 'admin login');

  dbq(`INSERT INTO categories (name) VALUES ('PerfCat');
       INSERT INTO brands (name) VALUES ('PerfBrand');`);
  const cat = dbq("SELECT id FROM categories WHERE name='PerfCat';");
  const brand = dbq("SELECT id FROM brands WHERE name='PerfBrand';");
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity,
         pack_sale_price, unit_sale_price, narcotic, drug_schedule, category_id, brand_id, barcode)
       VALUES ('PERF-1', 'Perf Med', 10, 1000, 1800, 200, 'no', 'otc', ${cat}, ${brand}, 'BC-PERF-1');`);
  const productId = Number(dbq("SELECT id FROM products WHERE product_code='PERF-1';"));

  // One sale invoice linked from every invoiced order below.
  const customerId = Number(dbq('SELECT id FROM customers ORDER BY id LIMIT 1;')) || 1;
  dbq(`INSERT INTO sale_invoices (customer_id, date, invoice_type, gross_amount, total, discount_amount, delivery_fee, posted_number, status)
       VALUES (${customerId}, '2026-12-20', 'debit', 400, 550, 0, 150, 'SI-PERF-1', 'posted');`);
  const invoiceId = Number(dbq("SELECT id FROM sale_invoices WHERE posted_number='SI-PERF-1';"));
  dbq(`INSERT INTO sale_invoice_items (sale_invoice_id, product_id, pack_size, quantity, price, sub_total)
       VALUES (${invoiceId}, ${productId}, 10, 2, 200, 400);`);

  let sql = '';
  for (let i = 1; i <= 25; i++) {
    sql += `INSERT INTO order_requests
      (reference, channel, status, estimated_total, idempotency_key, sale_invoice_id, customer_name, customer_phone)
      VALUES ('CP-PERF-${i}', 'customer_app', '${i % 2 ? 'received' : 'invoiced'}', 400,
              'perf-cust-${i}', ${i % 2 ? 'NULL' : invoiceId}, 'Perf Patient', '03000000000');\n`;
    sql += `INSERT INTO order_requests
      (reference, channel, booker_user_id, customer_id, status, estimated_total, idempotency_key, sale_invoice_id)
      VALUES ('ORD-PERF-${i}', 'booker', 7, ${customerId}, 'received', 5000,
              'perf-booker-${i}', ${i % 2 ? 'NULL' : invoiceId});\n`;
  }
  dbq(sql);
  const orderIds = dbq("SELECT GROUP_CONCAT(id) FROM order_requests WHERE reference LIKE '%PERF%';")
    .split(',').map(Number);
  sql = '';
  for (const oid of orderIds) {
    sql += `INSERT INTO order_request_items
      (order_request_id, product_id, pack_size, pack_quantity, unit_quantity, pack_price, sell_kind)
      VALUES (${oid}, ${productId}, 10, 0, 2, 2000, 'unit');\n`;
  }
  dbq(sql);
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('Online Orders list: 50 orders batched, output intact', async () => {
  queryCount = 0; orderQueryCount = 0;
  const { status, json } = await api('/api/customer-app/orders?channel=all&per_page=100');
  const queries = orderQueryCount;
  assert.equal(status, 200, JSON.stringify(json).slice(0, 300));
  assert.equal(json.data.length, 50);
  console.log(`online orders list order-queries=${queries} total=${queryCount} for 50 orders`);
  assert.ok(queries < 12, `expected batched order queries, got ${queries}`);
  assert.equal(json.counts.customer_app.open, 13, 'badge counts intact');
  assert.equal(json.counts.booker.open, 25);
  const cust = json.data.find((o) => o.reference === 'CP-PERF-2');
  assert.equal(cust.channel, 'customer_app');
  assert.equal(cust.lines.length, 1, 'customer lines attached');
  assert.equal(cust.invoice_no, 'SI-PERF-1', 'invoice snapshot attached');
  assert.equal(cust.invoice_total, 550);
  assert.equal(cust.invoice_items.length, 1);
  const booker = json.data.find((o) => o.reference === 'ORD-PERF-2');
  assert.equal(booker.channel, 'booker');
  assert.equal(booker.lines.length, 1, 'booker lines attached');
  assert.equal(booker.sale_invoice.posted_number, 'SI-PERF-1', 'booker invoice link attached');
  const uninvoiced = json.data.find((o) => o.reference === 'CP-PERF-1');
  assert.equal(uninvoiced.invoice_no ?? null, null, 'uninvoiced stays null');
});

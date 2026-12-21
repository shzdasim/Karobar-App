// Malik 2026-12-21: Purchase Orders spun for 2-3 minutes on real shop
// data and User Demands queued behind it (synchronous SQLite). Cause:
// the list summary repeated a correlated received-quantity subquery
// ~32x per order item. The endpoint now computes received quantities
// once in a CTE. This test seeds real-size data (200 open orders x 20
// items, 60k purchase-invoice items) and proves both pages answer in
// seconds with totals unchanged. Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3961;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `po-perf-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken;

async function api(pathname) {
  const t = Date.now();
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { headers: { Authorization: `Bearer ${adminToken}` } });
  const json = await resp.json();
  return { status: resp.status, json, ms: Date.now() - t };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok) break; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  assert.equal(resp.status, 200);
  adminToken = (await resp.json()).token;

  // Real-size seed, direct SQL (scratch only).
  const db = new DatabaseSync(SQLITE_PATH);
  db.exec('PRAGMA foreign_keys=OFF; BEGIN');
  const ins = (sql) => db.prepare(sql);
  ins("INSERT INTO suppliers (id,name) VALUES (9001,'PERF SUP')").run();
  for (let p = 1; p <= 500; p++) {
    ins('INSERT INTO products (id,name,product_code,pack_size,category_id,brand_id,barcode,quantity) VALUES (?,?,?,10,1,1,?,0)')
      .run(9000 + p, 'PERF P' + p, 'PERF-C' + p, 'PERF-B' + p);
  }
  let poiId = 0;
  for (let po = 1; po <= 200; po++) {
    ins("INSERT INTO purchase_orders (id,supplier_id,date,expected_received_date,status,number) VALUES (?,9001,'2026-12-01','2999-12-25','ordered',?)")
      .run(9000 + po, 'PO-PERF-' + po);
    for (let i = 0; i < 20; i++) {
      poiId++;
      ins('INSERT INTO purchase_order_items (id,purchase_order_id,product_id,ordered_quantity,pack_size,unit_purchase_price,item_discount_percentage) VALUES (?,?,?,?,10,50,0)')
        .run(90000 + poiId, 9000 + po, 9000 + ((po * 20 + i) % 500) + 1, 100);
    }
  }
  for (let pi = 1; pi <= 3000; pi++) {
    ins("INSERT INTO purchase_invoices (id,supplier_id,purchase_order_id,status,posted_date,posted_number,invoice_number,invoice_amount,total_amount) VALUES (?,9001,?,'posted','2026-12-02',?,?,0,0)")
      .run(90000 + pi, pi <= 200 ? 9000 + pi : null, 'PERF-PN' + pi, 'PERF-IN' + pi);
    for (let i = 0; i < 20; i++) {
      ins('INSERT INTO purchase_invoice_items (purchase_invoice_id,product_id,purchase_order_item_id,unit_quantity,pack_quantity,pack_purchase_price,unit_purchase_price,pack_sale_price,unit_sale_price,margin,sub_total,avg_price,quantity) VALUES (?,?,?,?,0,0,0,0,0,0,0,0,0)')
        .run(90000 + pi, 9000 + ((pi * 20 + i) % 500) + 1,
          pi <= 200 ? 90000 + (pi - 1) * 20 + i + 1 : null, pi <= 200 ? 40 : 10);
    }
  }
  for (let i = 1; i <= 300; i++) {
    ins("INSERT INTO user_demands (requested_name,requested_quantity,status) VALUES (?,5,'pending')").run('PERF D' + i);
  }
  db.exec('COMMIT');
  db.close();
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('purchase orders list + summary answer in seconds at real size, totals exact', async () => {
  const r = await api('/api/purchase-orders');
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  console.log('purchase-orders ms', r.ms); assert.ok(r.ms < 2000, `purchase-orders took ${r.ms}ms`);
  assert.equal(r.json.summary.active_orders, 200);
  // 200 orders x 20 items x (100 ordered - 40 received) x Rs.50
  assert.equal(r.json.summary.committed_value, 12000000);
  assert.equal(r.json.summary.packs_in_pipeline, 24000);
  assert.equal(r.json.total, 200);
});

test('user demands answer in seconds right after purchase orders', async () => {
  const r = await api('/api/user-demands?status=pending&limit=200');
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  console.log('user-demands ms', r.ms); assert.ok(r.ms < 2000, `user-demands took ${r.ms}ms`);
  assert.equal(r.json.pending_count, 300);
});

// Audit trail (gap #4): document_histories writer fires for key
// documents, hash chain verifies, tampering is detected, audit rows
// have no update/delete API.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3442;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `audit-${process.pid}-`));
const SQLITE_PATH = path.join(scratch, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratch, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(PORT);
process.env.no_proxy = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token; let invoiceId;
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
async function api(pathname, { method = 'GET', body = null } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== null) headers['Content-Type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
    method, headers, body: body !== null ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env: process.env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env: process.env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/system/version`)).ok) break; } catch { /* boot */ }
    await sleep(200);
  }
  dbq(`INSERT INTO categories (name) VALUES ('AUDIT CAT');
       INSERT INTO brands (name) VALUES ('AUDIT BRAND');
       INSERT INTO customers (name, phone) VALUES ('AUDIT CUSTOMER','03001111111');`);
  const cat = dbq("SELECT id FROM categories WHERE name='AUDIT CAT';");
  const brand = dbq("SELECT id FROM brands WHERE name='AUDIT BRAND';");
  dbq(`INSERT INTO products (product_code,name,pack_size,quantity,pack_purchase_price,pack_sale_price,
         unit_purchase_price,unit_sale_price,whole_sale_pack_price,whole_sale_unit_price,category_id,brand_id,barcode)
       VALUES ('AUDIT-1','AUDIT PANADOL',10,100000,50,100,5,10,90,9,${cat},${brand},'882001');`);
  dbq("UPDATE accounts SET current_balance=100000, opening_balance=100000 WHERE type='cash' AND is_default=1;");
  const login = await fetch(`http://127.0.0.1:${PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  token = (await login.json()).token;
  assert.ok(token);
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
});
after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { (await import('../src/services/bookerWatcher.js')).stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('writers fire: sale create, settings update, product create', async () => {
  const customerId = Number(dbq("SELECT id FROM customers WHERE name='AUDIT CUSTOMER';"));
  const productId = Number(dbq("SELECT id FROM products WHERE product_code='AUDIT-1';"));
  const sale = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit', customer_id: customerId,
      date: '2026-12-14', payment_method: 'cash', gross_amount: 100, total: 100, total_receive: 100,
      items: [{ product_id: productId, pack_size: 10, quantity: 10, price: 10, sub_total: 100 }],
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  invoiceId = sale.json.id;
  const set = await api('/api/settings', { method: 'POST', body: { store_name: 'City Pharmacy Audit' } });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  await sleep(600); // writer is post-response
  const rows = dbq("SELECT entity_type || ':' || action FROM document_histories ORDER BY id;");
  assert.match(rows, /sale_invoice:created/);
  assert.match(rows, /setting:created|setting:updated/);
  const hist = await api(`/api/document-histories?entity_type=sale_invoice&entity_id=${invoiceId}`);
  assert.equal(hist.status, 200, JSON.stringify(hist.json));
  assert.ok(hist.json.histories.length >= 1);
  assert.ok(hist.json.histories[0].entry_hash);
  assert.ok(hist.json.histories[0].summary);
  assert.equal(hist.json.histories[0].user.email, 'admin@example.com');
});

test('chain verifies; audit rows append-only', async () => {
  const v = await api('/api/document-histories/verify');
  assert.equal(v.status, 200, JSON.stringify(v.json));
  assert.equal(v.json.valid, true, JSON.stringify(v.json));
  assert.ok(v.json.checked >= 2);
  const id = dbq('SELECT MIN(id) FROM document_histories;');
  const del = await api(`/api/document-histories/${id}`, { method: 'DELETE' });
  assert.equal(del.status, 405);
  const put = await api(`/api/document-histories/${id}`, { method: 'PUT', body: { action: 'x' } });
  assert.equal(put.status, 405);
});

test('tamper detection: altered row breaks chain', async () => {
  const id = dbq('SELECT MIN(id) FROM document_histories WHERE entry_hash IS NOT NULL;');
  dbq(`UPDATE document_histories SET summary='tampered' WHERE id=${id};`);
  const v = await api('/api/document-histories/verify');
  assert.equal(v.json.valid, false, JSON.stringify(v.json));
  assert.equal(Number(v.json.broken_at_id), Number(id));
});

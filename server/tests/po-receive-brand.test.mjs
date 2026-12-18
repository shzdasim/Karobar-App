// Malik 2026-12-18: PO -> Receive Order -> prefilled purchase invoice,
// Arrange by Brand showed "No Brand" for every product. The receive
// draft embedded the raw product row (brand_id only, no brand name),
// so brand grouping had no name to group by. The draft must carry
// brand_name on each line and product.brand {id, name}; the PO detail
// product must too. Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3967;
const DATE = '2026-12-18';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `po-brand-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken;
let prodZeta; let prodAlpha; let supplierId;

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

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST PO BRAND CAT');
       INSERT INTO brands (name) VALUES ('TEST ZETA BRAND'), ('TEST ALPHA BRAND');
       INSERT INTO suppliers (name, phone) VALUES ('TEST PO BRAND SUP','03008889999');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PO BRAND CAT';"));
  const zetaId = Number(dbq("SELECT id FROM brands WHERE name='TEST ZETA BRAND';"));
  const alphaId = Number(dbq("SELECT id FROM brands WHERE name='TEST ALPHA BRAND';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST PO BRAND SUP';"));
  const ins = (code, name, brandId) => dbq(
    `INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
     VALUES ('${code}','${name}',10,0,500,1000,50,100,900,90,${catId},${brandId ?? 'NULL'},'${code}-BC');`);
  ins('POBR-Z', 'TEST POBR ZETA ITEM', zetaId);
  ins('POBR-A', 'TEST POBR ALPHA ITEM', alphaId);
  prodZeta = Number(dbq("SELECT id FROM products WHERE product_code='POBR-Z';"));
  prodAlpha = Number(dbq("SELECT id FROM products WHERE product_code='POBR-A';"));
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(loginJson));
  adminToken = loginJson.token;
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

test('PO receive draft and PO detail carry real brand names', async () => {
  const line = (product_id) => ({
    product_id, pack_size: 10, ordered_quantity: 20,
    unit_purchase_price: 50, item_discount_percentage: 0, unit_bonus: 0,
  });
  const created = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: DATE, expected_received_date: DATE,
      items: [line(prodZeta), line(prodAlpha)],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 400));
  const poId = created.json.id;

  const draft = await api(`/api/purchase-orders/${poId}/receive`, { method: 'POST', body: {} });
  assert.equal(draft.status, 200, JSON.stringify(draft.json).slice(0, 400));
  const byProduct = new Map(draft.json.items.map((i) => [Number(i.product_id), i]));
  assert.equal(byProduct.get(prodZeta).brand_name, 'TEST ZETA BRAND');
  assert.equal(byProduct.get(prodZeta).product.brand.name, 'TEST ZETA BRAND');
  assert.equal(byProduct.get(prodAlpha).brand_name, 'TEST ALPHA BRAND');
  assert.equal(byProduct.get(prodAlpha).product.brand.name, 'TEST ALPHA BRAND');

  const detail = await api(`/api/purchase-orders/${poId}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.json).slice(0, 400));
  const detailByProduct = new Map(detail.json.items.map((i) => [Number(i.product_id), i]));
  assert.equal(detailByProduct.get(prodZeta).product.brand.name, 'TEST ZETA BRAND');
  assert.equal(detailByProduct.get(prodAlpha).product.brand.name, 'TEST ALPHA BRAND');
});

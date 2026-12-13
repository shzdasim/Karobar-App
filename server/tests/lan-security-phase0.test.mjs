// Multi-terminal Phase 0.4 (2026-12-12): close the LAN security holes.
// - Print pages (sale/purchase/PO/ledgers/dosage) + /print previews:
//   5-minute HMAC-signed URLs minted by permission-gated endpoints, or
//   Bearer. Unsigned/expired/tampered/id-swapped -> 403.
// - /storage: authenticated file route (Bearer or signed URL scoped to
//   the path). No public listing, traversal/symlink/dotfile refused.
// - CORS: same-origin + loopback-dev only; native clients (no Origin)
//   unaffected.
// - Login throttle: per IP+email exponential backoff, loopback exempt.
// Disposable SQLite DB + scratch storage only; TEST parties only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3417;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `phase04-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_STORAGE_DIR = STORAGE_DIR;
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
delete process.env.KAROBAR_SIGNING_SECRET;

let server;
let agent;
let customerId;
let supplierId;
let productId;
let saleId;
let token;

const BASE = `http://127.0.0.1:${SERVER_PORT}`;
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
async function login(email, password, base = BASE) {
  const resp = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(8000),
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json, token: json.token, headers: resp.headers };
}
async function api(pathname, { method = 'GET', body = null, auth = token, headers = {} } = {}) {
  const h = { ...headers };
  if (auth) h.Authorization = `Bearer ${auth}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`${BASE}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: resp.status, json, text, headers: resp.headers };
}
// A non-loopback address of this machine, to simulate another LAN device
// (req.ip is then that address, not 127.0.0.1).
function lanBase() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === 'IPv4' && !i.internal) return `http://${i.address}:${SERVER_PORT}`;
    }
  }
  return null;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  // Stored files: a logo + product image, plus a symlink escaping storage.
  fs.mkdirSync(path.join(STORAGE_DIR, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(STORAGE_DIR, 'uploads', 'test-logo.png'), 'PNG-LOGO-BYTES');
  fs.writeFileSync(path.join(STORAGE_DIR, 'uploads', 'test-product.png'), 'PNG-PRODUCT-BYTES');
  fs.writeFileSync(path.join(scratchDir, 'outside-secret.txt'), 'OUTSIDE');
  try { fs.symlinkSync(path.join(scratchDir, 'outside-secret.txt'), path.join(STORAGE_DIR, 'uploads', 'escape.txt')); } catch { /* fs may not allow */ }
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`${BASE}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST P04 CAT');
       INSERT INTO brands (name, image) VALUES ('TEST P04 BRAND', 'uploads/test-product.png');
       INSERT INTO suppliers (name, phone) VALUES ('TEST P04 SUPPLIER','03003333333');
       INSERT INTO customers (name, phone) VALUES ('TEST P04 CUSTOMER','03004444444');`);
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST P04 SUPPLIER';"));
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST P04 CUSTOMER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST P04 CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST P04 BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode, image)
       VALUES ('P04-A','TEST P04 PRODUCT',10,100000,100,150,10,15,${catId},${brandId},'997','uploads/test-product.png');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='P04-A';"));
  dbq("UPDATE accounts SET current_balance = 1000, opening_balance = 1000 WHERE type='cash' AND is_default=1;");
  dbq("UPDATE settings SET logo_path = 'uploads/test-logo.png' WHERE id = 1;");
  const l = await login('admin@example.com', 'password');
  assert.equal(l.status, 200, JSON.stringify(l.json));
  token = l.token;
  const sale = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
      customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
      gross_amount: 100, total: 100, total_receive: 100,
      items: [{ product_id: productId, pack_size: 10, quantity: 10, price: 10, sub_total: 100 }],
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  saleId = sale.json.id;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try {
    await Promise.race([
      new Promise((r) => server?.close(r)),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
  } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('0.4 unit: signed URL mint/verify/expiry/tamper + secret persisted 0600, never in URL', async () => {
  const { sign, verify, signedStorageUrl } = (await import('../src/services/signedUrls.js')).default;
  const { exp, sig } = sign('print:sale_invoice:1:type=a4:template=standard', 300);
  assert.ok(verify('print:sale_invoice:1:type=a4:template=standard', exp, sig));
  assert.ok(!verify('print:sale_invoice:2:type=a4:template=standard', exp, sig), 'id swap fails');
  assert.ok(!verify('print:sale_invoice:1:type=thermal:template=standard', exp, sig), 'param tamper fails');
  const past = sign('print:sale_invoice:1:type=a4:template=standard', -10);
  assert.ok(!verify('print:sale_invoice:1:type=a4:template=standard', past.exp, past.sig), 'expired fails');
  const url = signedStorageUrl('uploads/test-logo.png');
  assert.match(url, /^\/storage\/uploads\/test-logo\.png\?exp=\d+&sig=[0-9a-f]{64}$/);
  const secretFile = path.join(STORAGE_DIR, '.signing-secret');
  assert.ok(fs.existsSync(secretFile), 'per-install secret generated in storage dir');
  assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600, 'secret file is 0600');
  assert.ok(!url.includes(fs.readFileSync(secretFile, 'utf8').trim()), 'secret never in URL');
});

test('0.4 probe: unauthenticated LAN context gets 403/401 everywhere enumerable', async () => {
  for (const p of [
    `/api/sale-invoices/${saleId}/print?type=a4&template=standard`,
    `/api/sale-invoices/${saleId}/dosage-labels`,
    `/api/purchase-invoices/1/print`,
    `/api/purchase-orders/1/print`,
    `/api/customer-ledger/print?customer_id=${customerId}`,
    `/api/supplier-ledger/print?supplier_id=${supplierId}`,
    '/print/thermal-preview/standard',
    '/print/a4-preview/standard',
    '/print/sticker-preview/classic',
    '/print/share-preview/a4/standard',
  ]) {
    const r = await api(p, { auth: null });
    assert.equal(r.status, 403, `${p} -> ${r.status}`);
  }
  assert.equal((await api('/storage/uploads/test-logo.png', { auth: null })).status, 401);
  assert.equal((await api('/api/products', { auth: null })).status, 401);
  assert.equal((await api('/api/whatsapp/media/1', { auth: null })).status, 401);
});

test('0.4: minted signed print URL works; tampered/expired/id-swapped fail; Bearer still works', async () => {
  const mint = await api(`/api/sale-invoices/${saleId}/print-url`);
  assert.equal(mint.status, 200, JSON.stringify(mint.json));
  assert.match(mint.json.url, /[?&]exp=\d+&sig=[0-9a-f]{64}/);
  const signedPath = new URL(mint.json.url).pathname + new URL(mint.json.url).search;
  const ok = await api(signedPath, { auth: null });
  assert.equal(ok.status, 200);
  assert.ok(ok.text.includes('TEST P04'), 'signed print renders the invoice');
  // Logo inside the print page is a signed storage URL that loads unsigned.
  const logoMatch = ok.text.match(/\/storage\/uploads\/test-logo\.png\?exp=\d+&(?:amp;)?sig=[0-9a-f]{64}/);
  assert.ok(logoMatch, 'print page logo is signed');
  assert.equal((await api(logoMatch[0].replace('&amp;', '&'), { auth: null })).status, 200);

  const swapped = signedPath.replace(`/sale-invoices/${saleId}/`, `/sale-invoices/${saleId + 1}/`);
  assert.equal((await api(swapped, { auth: null })).status, 403, 'id swap 403');
  // Render-time resolution: minted URL carries no template; ADDING one
  // must break the signature (scope binds template, default standard).
  const tampered = signedPath + '&template=detailed';
  assert.equal((await api(tampered, { auth: null })).status, 403, 'template tamper 403');
  const expired = signedPath.replace(/exp=\d+/, 'exp=1000000000');
  assert.equal((await api(expired, { auth: null })).status, 403, 'expired 403');
  assert.equal((await api(`/api/sale-invoices/${saleId}/print`, {})).status, 200, 'Bearer print still works');

  // Ledger + dosage mints
  const ledger = await api(`/api/customer-ledger/print-url?customer_id=${customerId}`);
  assert.equal(ledger.status, 200, JSON.stringify(ledger.json));
  assert.equal((await api(ledger.json.url, { auth: null })).status, 200);
  assert.equal((await api(ledger.json.url.replace(`customer_id=${customerId}`, `customer_id=${customerId + 1}`), { auth: null })).status, 403);
  const dosage = await api(`/api/sale-invoices/${saleId}/dosage-labels-url?width_mm=72&height_mm=35`);
  assert.equal(dosage.status, 200, JSON.stringify(dosage.json).slice(0, 200));
  assert.equal((await api(dosage.json.url, { auth: null })).status, 200, 'signed dosage labels load');

  // Preview mint (Settings iframe path)
  const prev = await api(`/print/preview-url?path=${encodeURIComponent('/print/thermal-preview/standard')}`);
  assert.equal(prev.status, 200, JSON.stringify(prev.json));
  assert.equal((await api(prev.json.url, { auth: null })).status, 200);
  assert.equal((await api(prev.json.url.replace('standard', 'bold'), { auth: null })).status, 403, 'preview retarget 403');
  assert.equal((await api(`/print/preview-url?path=${encodeURIComponent('/api/products')}`)).status, 422, 'mint refuses non-preview paths');
  assert.equal((await api(`/print/preview-url?path=${encodeURIComponent('/print/thermal-preview/standard')}`, { auth: null })).status, 401, 'mint requires auth');
});

test('0.4: /storage — signed + Bearer work, tamper/traversal/symlink/dotfile refused, image_url signed', async () => {
  const sys = await api('/api/sale-system');
  assert.match(sys.json.logo_url, /^\/storage\/uploads\/test-logo\.png\?exp=\d+&sig=/, 'sale-system logo_url signed');
  assert.equal((await api(sys.json.logo_url, { auth: null })).status, 200, 'signed logo loads in <img>');
  const tampered = sys.json.logo_url.replace('test-logo', 'test-product');
  assert.equal((await api(tampered, { auth: null })).status, 401, 'path tamper refused');
  assert.equal((await api('/storage/uploads/test-logo.png', {})).status, 200, 'Bearer storage works');

  const prod = await api(`/api/products/${productId}`);
  assert.match(prod.json.image_url || '', /sig=[0-9a-f]{64}/, 'product image_url signed');
  assert.equal((await api(prod.json.image_url, { auth: null })).status, 200);
  const brands = await api('/api/brands');
  const brand = (brands.json.data || []).find((b) => b.name === 'TEST P04 BRAND');
  assert.match(brand?.image_url || '', /sig=[0-9a-f]{64}/, 'brand image_url signed');

  // Raw HTTP paths (fetch/URL would normalise ../ away client-side).
  const http = await import('node:http');
  const rawGet = (rawPath) => new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: SERVER_PORT, path: rawPath, agent: false, headers: { Authorization: `Bearer ${token}` } },
      (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, text: d })); });
    req.on('error', reject);
    req.end();
  });
  for (const p of [
    '/storage/../outside-secret.txt',
    '/storage/%2e%2e/outside-secret.txt',
    '/storage/uploads/../../outside-secret.txt',
    '/storage/uploads/escape.txt',
    '/storage/.signing-secret',
    '/storage/uploads',
    '/storage/',
  ]) {
    const r = await rawGet(p);
    assert.ok([401, 403, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.ok(!r.text.includes('OUTSIDE'), `${p} must not leak outside file`);
  }
});

test('0.4: CORS — cross-origin browser gets no ACAO; loopback dev + no-Origin native pass', async () => {
  const evil = await api('/api/system/version', { auth: null, headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null, 'no ACAO for cross-origin');
  const dev = await api('/api/system/version', { auth: null, headers: { Origin: 'http://127.0.0.1:5173' } });
  assert.equal(dev.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173', 'loopback dev allowed');
  const native = await api('/api/user', {});
  assert.equal(native.status, 200, 'no-Origin native client unaffected');
  const pre = await fetch(`${BASE}/api/login`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(pre.headers.get('access-control-allow-origin'), null, 'cross-origin preflight not approved');
});

test('0.4: login throttle — non-loopback backoff, loopback exempt, success clears', async () => {
  const throttle = (await import('../src/services/loginThrottle.js')).default;
  throttle._reset();
  // Unit: bucket math with a fake LAN IP.
  for (let i = 0; i < throttle.FREE_FAILURES; i++) throttle.recordFailure('192.168.1.50', 'a@b.c');
  assert.ok(throttle.check('192.168.1.50', 'a@b.c').throttled, 'throttled after free failures');
  assert.ok(!throttle.check('192.168.1.50', 'other@b.c').throttled, 'other email on same NAT IP unaffected');
  assert.ok(!throttle.check('127.0.0.1', 'a@b.c').throttled, 'loopback exempt');
  throttle.recordSuccess('192.168.1.50', 'a@b.c');
  assert.ok(!throttle.check('192.168.1.50', 'a@b.c').throttled, 'success clears bucket');
  throttle._reset();

  // Loopback integration: many bad logins never throttle the server PC,
  // and the correct login still works (multi-terminal logins unaffected).
  for (let i = 0; i < 8; i++) {
    assert.equal((await login('admin@example.com', 'wrong-password')).status, 401);
  }
  assert.equal((await login('admin@example.com', 'password')).status, 200, 'loopback correct login after failures');

  // Non-loopback integration via this machine's LAN address, if any.
  // Non-loopback integration: connect to loopback but bind the client
  // socket to this machine's LAN address, so the server sees a LAN
  // source IP (another shop machine) rather than 127.0.0.1.
  const lan = lanBase();
  if (lan) {
    const lanIp = new URL(lan).hostname;
    const http = await import('node:http');
    const lanLogin = (password) => new Promise((resolve) => {
      const body = JSON.stringify({ email: 'admin@example.com', password });
      const req = http.request(
        { host: '127.0.0.1', port: SERVER_PORT, path: '/api/login', method: 'POST', agent: false,
          localAddress: lanIp, timeout: 8000,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
        (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers })); });
      req.on('timeout', () => { req.destroy(); resolve({ status: 0, headers: {} }); });
      req.on('error', () => resolve({ status: 0, headers: {} }));
      req.end(body);
    });
    const probe = await lanLogin('wrong-password');
    if (probe.status !== 0) {
      let last = probe;
      for (let i = 0; i < 6; i++) last = await lanLogin('wrong-password');
      assert.equal(last.status, 429, `LAN bad logins throttled (got ${last.status})`);
      assert.ok(Number(last.headers['retry-after']) >= 1, 'Retry-After sent');
      const blocked = await lanLogin('password');
      assert.equal(blocked.status, 429, 'even correct password waits out the backoff');
      assert.equal((await login('admin@example.com', 'password')).status, 200, 'loopback still fine meanwhile');
    }
  }
});

test('0.4: legit flows — share PDF + WhatsApp media route still authed/working', async () => {
  const share = await api(`/api/share/pdf?type=sale_invoice&id=${saleId}`);
  assert.equal(share.status, 200, share.text.slice(0, 200));
  assert.equal((await api(`/api/share/pdf?type=sale_invoice&id=${saleId}`, { auth: null })).status, 401);
  // WhatsApp media: authed route exists (404 for missing id, never public).
  assert.equal((await api('/api/whatsapp/media/999999', {})).status, 404);
});

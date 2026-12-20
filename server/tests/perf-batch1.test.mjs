// Perf Batch 1 (2026-12-20 audit): auth-once, windowed pagination,
// gzip compression, lazy firebase-admin, SPA modulepreload/cache.
// Behaviour/security must be identical — only weight changes.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3981;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `perf-batch1-${process.pid}-`));
const publicDir = path.join(scratchDir, 'public');
fs.mkdirSync(path.join(publicDir, 'build', 'assets'), { recursive: true });
fs.writeFileSync(path.join(publicDir, 'build', 'assets', 'app-test.js'), 'x'.repeat(5000));
fs.writeFileSync(path.join(publicDir, 'build', 'assets', 'vendor-test.js'), 'y'.repeat(5000));
fs.writeFileSync(path.join(publicDir, 'build', 'assets', 'app-test.css'), 'z'.repeat(5000));
fs.writeFileSync(path.join(publicDir, 'build', 'manifest.json'), JSON.stringify({
  'resources/js/app.jsx': {
    file: 'assets/app-test.js', isEntry: true,
    imports: ['_vendor-test.js'],
  },
  '_vendor-test.js': { file: 'assets/vendor-test.js' },
  'resources/css/app.css': { file: 'assets/app-test.css', isEntry: true },
}));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.KAROBAR_PUBLIC_DIR = publicDir;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token; let queryCount = 0;

function rawGet(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  // Count SQL queries from before the server (and its routers) load.
  const { pool } = require('../src/db.js');
  const orig = pool.query.bind(pool);
  pool.query = (...a) => { queryCount++; return orig(...a); };
  const mod = await import('../src/index.js');
  server = mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
      if (r.ok) break;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const lj = await login.json();
  token = lj.token || lj.access_token;
  assert.ok(token, 'admin login');
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('auth-once: settings fall-through routers do not re-authenticate (was 105 queries)', async () => {
  // Warm one-time ensure-schema work, then count the steady state.
  await fetch(`http://127.0.0.1:${SERVER_PORT}/api/settings`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((r) => r.json());
  queryCount = 0;
  const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/settings`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(r.status, 200);
  await r.json();
  assert.ok(queryCount <= 10, `settings used ${queryCount} queries, expected <=10`);
});

test('auth-once: unauthenticated and bad token still 401', async () => {
  const noTok = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/settings`);
  assert.equal(noTok.status, 401);
  const bad = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/settings`, {
    headers: { Authorization: 'Bearer 999999|deadbeef' },
  });
  assert.equal(bad.status, 401);
  const products = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/products?per_page=5`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(products.status, 200, 'valid token still works after 401s');
});

test('windowed pagination: 60k rows ship a handful of links, shape preserved', () => {
  const { paginate } = require('../src/helpers.js');
  const req = {
    protocol: 'http', get: () => '127.0.0.1',
    baseUrl: '/api', path: '/sale-invoices', query: { per_page: '25' },
  };
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));
  const pg = paginate(req, 60079, rows, 25, 1200);
  assert.equal(pg.last_page, 2404);
  assert.equal(pg.current_page, 1200);
  assert.ok(pg.links.length <= 11, `links=${pg.links.length}`);
  assert.ok(JSON.stringify(pg).length < 4000, 'payload stays small');
  const labels = pg.links.map((l) => l.label);
  assert.ok(labels.includes('1') && labels.includes('2404') && labels.includes('1200'));
  assert.ok(labels.includes('...'));
  assert.equal(pg.links.find((l) => l.label === '1200').active, true);
  assert.ok(pg.next_page_url.includes('page=1201'));
  assert.ok(pg.prev_page_url.includes('page=1199'));
  const first = paginate(req, 60079, rows, 25, 1);
  assert.equal(first.prev_page_url, null);
  assert.ok(first.links.length <= 8);
});

test('compression: JSON gzips when accepted, identity otherwise, body identical', async () => {
  const identity = await rawGet('/api/settings', { Authorization: `Bearer ${token}` });
  assert.equal(identity.status, 200);
  assert.equal(identity.headers['content-encoding'], undefined);
  const gz = await rawGet('/api/settings', {
    Authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip',
  });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.ok(gz.body.length < identity.body.length, 'wire bytes shrink');
  assert.equal(zlib.gunzipSync(gz.body).toString(), identity.body.toString());
});

test('compression: static build asset gzips and caches; SPA shell modulepreloads', async () => {
  const asset = await rawGet('/build/assets/app-test.js', { 'Accept-Encoding': 'gzip' });
  assert.equal(asset.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(asset.body).length, 5000);
  const spa = await rawGet('/dashboard');
  const html = spa.body.toString();
  assert.ok(html.includes('rel="modulepreload" href="/build/assets/vendor-test.js"'), html);
  assert.ok(html.includes('/build/assets/app-test.js'));
  assert.ok(html.includes('/build/assets/app-test.css'));
});

test('lazy firebase-admin: not loaded at boot when Firebase disabled', () => {
  const loaded = Object.keys(require.cache).filter((k) => k.includes('firebase-admin'));
  assert.deepEqual(loaded, [], `firebase-admin loaded eagerly: ${loaded[0]}`);
});

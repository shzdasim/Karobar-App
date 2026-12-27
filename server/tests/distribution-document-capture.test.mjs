// Scan with Phone for customer licence/NTN documents (Distribution
// Module 1): simulated phone against the real server + real HTTPS
// capture listener. Proves: OCR-off independence, permission gate,
// code/approval gate, identical validation to direct upload,
// stored document + audit, one-time token (reuse = 410), expiry,
// cancel, wrong phone, owner-only desktop session.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3478;
const CAPTURE_PORT = 3544;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `distcap-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_STORAGE_DIR = STORAGE_DIR;
process.env.KAROBAR_BACKUP_DIR = path.join(scratchDir, 'backups');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.KAROBAR_CAPTURE_HOST = '127.0.0.1';
process.env.KAROBAR_CAPTURE_HTTPS_PORT = String(CAPTURE_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const capture = require('../src/services/purchaseOcr/captureSessions.js');

let server; let agent; let adminToken; let plainToken; let customerId; let adminId;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: resp.status, json, text, headers: resp.headers };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}

// Simulated phone: plain HTTP to the main listener (same routes the
// HTTPS capture listener serves; one test below uses HTTPS itself).
function phoneClient() {
  let cookie = '';
  async function req(pathname, { method = 'GET', body = null, headers = {} } = {}) {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body });
    const setCookie = resp.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await resp.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* html */ }
    return { status: resp.status, json, text };
  }
  return { req };
}

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  adminToken = await login('admin@example.com', 'password');
  adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  // Plain user: no roles, no distribution permissions.
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST Plain','dist-plain@karobar.test','${adminHash}','active');`);
  plainToken = await login('dist-plain@karobar.test', 'password');
  const r = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: { name: 'TEST Scan Pharmacy', phone: '03003334444', drug_licence_no: 'DL-SCAN-1' },
  });
  assert.equal(r.status, 201, r.text);
  customerId = r.json.id;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { await require('../src/services/purchaseOcr/captureHttps.js').stopCaptureHttps(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function startSession(slot = 'licence', token = adminToken) {
  const r = await api(token, `/api/customers/${customerId}/documents/capture-session`, {
    method: 'POST', body: { slot },
  });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.url, new RegExp(`^https://127\\.0\\.0\\.1:${CAPTURE_PORT}/api/document-capture/[a-f0-9]{32}$`));
  assert.match(r.json.code, /^\d{6}$/);
  assert.ok(r.json.qr_data_url.startsWith('data:image/png'));
  return { ...r.json, captureToken: r.json.url.split('/').pop() };
}

test('permission gate + OCR-off independence + slot validation', async () => {
  // Purchase OCR is off (default): its capture session 403s...
  const ocr = await api(adminToken, '/api/purchase-ocr/capture-session', { method: 'POST', body: {} });
  assert.equal(ocr.status, 403, ocr.text);
  // ...but document capture is not gated by it.
  const s = await startSession('licence');
  assert.equal(s.https, true);
  // Plain user without distribution.documents.manage cannot start,
  // poll, approve or cancel.
  let r = await api(plainToken, `/api/customers/${customerId}/documents/capture-session`, {
    method: 'POST', body: { slot: 'licence' },
  });
  assert.equal(r.status, 403, r.text);
  r = await api(plainToken, `/api/customers/${customerId}/documents/capture-session/${s.id}`);
  assert.equal(r.status, 403);
  r = await api(plainToken, `/api/customers/${customerId}/documents/capture-session/${s.id}/approve`, { method: 'POST' });
  assert.equal(r.status, 403);
  // No login at all.
  r = await api(null, `/api/customers/${customerId}/documents/capture-session`, {
    method: 'POST', body: { slot: 'licence' },
  });
  assert.equal(r.status, 401);
  // Bad slot / unknown customer.
  r = await api(adminToken, `/api/customers/${customerId}/documents/capture-session`, {
    method: 'POST', body: { slot: 'passport' },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/customers/999999/documents/capture-session', {
    method: 'POST', body: { slot: 'licence' },
  });
  assert.equal(r.status, 404);
  // Cancel kills the token.
  r = await api(adminToken, `/api/customers/${customerId}/documents/capture-session/${s.id}`, { method: 'DELETE' });
  assert.equal(r.status, 200, r.text);
  const phone = phoneClient();
  const gone = await phone.req(`/api/document-capture/${s.captureToken}`);
  assert.equal(gone.status, 410);
});

test('full flow: phone page, approval gate, upload, finish, stored + audit, token one-time', async () => {
  const s = await startSession('licence');
  const phone = phoneClient();
  // Phone opens QR page: code shown, document wording.
  let r = await phone.req(`/api/document-capture/${s.captureToken}`);
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /Send Licence Photo/);
  assert.match(r.text, new RegExp(s.code));
  assert.match(r.text, /capture="environment"/);
  // Upload before desktop approval is refused.
  r = await phone.req(`/api/document-capture/${s.captureToken}/upload?name=licence.jpg`, {
    method: 'POST', body: JPEG, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 403, r.text);
  // Desktop sees phone_connected, approves.
  r = await api(adminToken, `/api/customers/${customerId}/documents/capture-session/${s.id}`);
  assert.equal(r.json.status, 'phone_connected');
  assert.deepEqual(r.json.target, { type: 'customer-document', customerId, slot: 'licence' });
  r = await api(adminToken, `/api/customers/${customerId}/documents/capture-session/${s.id}/approve`, { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'approved');
  // Second phone with same QR is refused.
  const phone2 = phoneClient();
  r = await phone2.req(`/api/document-capture/${s.captureToken}`);
  assert.equal(r.status, 409, r.text);
  // Identical validation to direct upload: magic/extension mismatch,
  // webp, oversize all refused before anything is held.
  r = await phone.req(`/api/document-capture/${s.captureToken}/upload?name=licence.png`, {
    method: 'POST', body: JPEG, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /do not match/);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
  r = await phone.req(`/api/document-capture/${s.captureToken}/upload?name=licence.webp`, {
    method: 'POST', body: webp, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 422, r.text);
  const big = Buffer.concat([JPEG, Buffer.alloc(10 * 1024 * 1024, 1)]);
  r = await phone.req(`/api/document-capture/${s.captureToken}/upload?name=licence.jpg`, {
    method: 'POST', body: big, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /10 MB/);
  // Good upload, then retake replaces it (still one file).
  r = await phone.req(`/api/document-capture/${s.captureToken}/upload?name=licence.jpg`, {
    method: 'POST', body: JPEG, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.pages_received, 1);
  r = await phone.req(`/api/document-capture/${s.captureToken}/upload?name=licence-final.png`, {
    method: 'POST', body: PNG_1PX, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.pages_received, 1);
  // Wrong phone cannot finish.
  r = await phone2.req(`/api/document-capture/${s.captureToken}/finish`, { method: 'POST' });
  assert.equal(r.status, 403, r.text);
  // Finish stores the retaken PNG in the licence slot.
  r = await phone.req(`/api/document-capture/${s.captureToken}/finish`, { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.document.slot, 'licence');
  assert.equal(r.json.document.original_name, 'licence-final.png');
  assert.equal(r.json.document.mime_type, 'image/png');
  assert.equal(r.json.document.size_bytes, PNG_1PX.length);
  assert.equal(r.json.document.uploaded_by, adminId);
  // Desktop poll: done with the document.
  r = await api(adminToken, `/api/customers/${customerId}/documents/capture-session/${s.id}`);
  assert.equal(r.json.status, 'done');
  assert.equal(r.json.result.original_name, 'licence-final.png');
  // Document list + file on disk.
  r = await api(adminToken, `/api/customers/${customerId}/documents`);
  assert.equal(r.json.length, 1);
  const stored = fs.readdirSync(path.join(STORAGE_DIR, 'customer-documents'));
  assert.equal(stored.length, 1);
  assert.ok(fs.readFileSync(path.join(STORAGE_DIR, 'customer-documents', stored[0])).equals(PNG_1PX));
  // Audit row: actor = desktop user, reason Scan with Phone.
  const audit = dbq(
    `SELECT user_id || '|' || action || '|' || reason FROM document_histories
     WHERE entity_type='customer_document' ORDER BY id DESC LIMIT 1;`);
  assert.equal(audit, `${adminId}|created|Scan with Phone`);
  // Token is one-time: every reuse is 410.
  for (const [method, suffix] of [['GET', ''], ['GET', '/status'], ['POST', '/finish']]) {
    const reuse = await phone.req(`/api/document-capture/${s.captureToken}${suffix}`, { method });
    assert.equal(reuse.status, 410, `${method} ${suffix}`);
  }
  const reuseUpload = await phone.req(`/api/document-capture/${s.captureToken}/upload?name=x.jpg`, {
    method: 'POST', body: JPEG, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(reuseUpload.status, 410);
});

test('HTTPS capture listener serves phone routes and nothing else', async () => {
  const s = await startSession('ntn_certificate');
  const get = (pathname) => new Promise((resolve, reject) => {
    https.get({
      host: '127.0.0.1', port: CAPTURE_PORT, path: pathname, rejectUnauthorized: false,
    }, (resp) => {
      let text = '';
      resp.on('data', (d) => { text += d; });
      resp.on('end', () => resolve({ status: resp.statusCode, text }));
    }).on('error', reject);
  });
  const page = await get(`/api/document-capture/${s.captureToken}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Send NTN Certificate Photo/);
  // Desktop/app routes are not exposed on the phone listener.
  for (const p of ['/api/customers', `/api/customers/${customerId}/documents`,
    `/api/customers/${customerId}/documents/capture-session/${s.id}`, '/api/settings']) {
    const blocked = await get(p);
    assert.equal(blocked.status, 404, p);
  }
  await api(adminToken, `/api/customers/${customerId}/documents/capture-session/${s.id}`, { method: 'DELETE' });
});

test('expired token refused; replace via phone keeps one document + audit updated', async () => {
  // Expiry: force the session past its window (same store the routes use).
  const s = await startSession('ntn_certificate');
  const session = capture.getById(s.id);
  session.expiresAt = Date.now() - 1000;
  const phone = phoneClient();
  let r = await phone.req(`/api/document-capture/${s.captureToken}`);
  assert.equal(r.status, 410, r.text);
  r = await api(adminToken, `/api/customers/${customerId}/documents/capture-session/${s.id}`);
  assert.equal(r.json.status, 'expired');

  // Replace the licence document by phone: one row, old file gone.
  const s2 = await startSession('licence');
  const phone2 = phoneClient();
  r = await phone2.req(`/api/document-capture/${s2.captureToken}`);
  assert.equal(r.status, 200);
  await api(adminToken, `/api/customers/${customerId}/documents/capture-session/${s2.id}/approve`, { method: 'POST' });
  r = await phone2.req(`/api/document-capture/${s2.captureToken}/upload?name=licence-new.jpg`, {
    method: 'POST', body: JPEG, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 200, r.text);
  r = await phone2.req(`/api/document-capture/${s2.captureToken}/finish`, { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.document.mime_type, 'image/jpeg');
  r = await api(adminToken, `/api/customers/${customerId}/documents`);
  assert.equal(r.json.length, 1);
  assert.equal(r.json[0].original_name, 'licence-new.jpg');
  const stored = fs.readdirSync(path.join(STORAGE_DIR, 'customer-documents'));
  assert.equal(stored.length, 1, 'old copy removed on replace');
  const audit = dbq(
    `SELECT action || '|' || reason FROM document_histories
     WHERE entity_type='customer_document' ORDER BY id DESC LIMIT 1;`);
  assert.equal(audit, 'updated|Scan with Phone');
});

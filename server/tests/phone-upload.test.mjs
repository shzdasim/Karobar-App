// Phone Upload hub (Malik-approved design 2026-12-27): simulated
// phone against the real server + real HTTPS capture listener.
// Proves pairing gates (wrong/expired code, non-admin denied,
// pending expiry, rate limit), per-section upload -> inbox ->
// approve/reject, direct-save setting, invoice approval -> OCR
// review, failure/retry idempotence, duplicate flag, disconnect /
// new QR / restart invalidation, IP-change flag, upload-only token
// scope, customer-search privacy, audit rows, HTTPS whitelist.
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
const SERVER_PORT = 3901;
const CAPTURE_PORT = 3554;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `phoneup-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_BACKUP_DIR = path.join(scratchDir, 'backups');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.KAROBAR_CAPTURE_HOST = '127.0.0.1';
process.env.KAROBAR_CAPTURE_HTTPS_PORT = String(CAPTURE_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
const SQLITE_PATH = process.env.SQLITE_PATH;

const require = createRequire(import.meta.url);
const hub = require('../src/services/phoneUpload.js');

let server; let agent;
let adminToken; let plainToken; let managerToken;
let customerId; let supplierId;
let deviceToken; let phoneId;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null && !Buffer.isBuffer(body)) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  } else if (Buffer.isBuffer(body)) {
    payload = body;
  }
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
const phoneApi = (pathname, opts = {}) => api(null, pathname, {
  ...opts,
  headers: { ...(opts.headers || {}), ...(deviceToken ? { 'X-Phone-Token': deviceToken } : {}) },
});

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const JPEG2 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 9)]);

function textPdf(lines) {
  const content = ['BT /F1 12 Tf 50 800 Td',
    ...lines.map((l) => `(${l.replace(/[()\\]/g, '')}) Tj 0 -18 Td`),
    'ET'].join('\n');
  const stream = `stream\n${content}\nendstream`;
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n`
    + `2 0 obj\n<< /Length ${content.length} >>\n${stream}\nendobj\n%%EOF\n`, 'latin1');
}
const INVOICE_PDF = textPdf([
  'TEST Pharma Distributors Agency',
  'Invoice No: 12345',
  'Panadol Extra Tablets 100 2 200',
  'Grand Total 200',
]);

async function pairPhone(name = 'Counter phone') {
  const st = await api(adminToken, '/api/phone-upload/status');
  assert.equal(st.status, 200, st.text);
  assert.ok(st.json.pairing.qr_data_url.startsWith('data:image/png'));
  const pairToken = st.json.pairing.url.split('/').pop();
  const req = await api(null, '/api/phone-upload/phone/pair', {
    method: 'POST',
    body: { pair_token: pairToken, code: st.json.pairing.code, phone_name: name },
  });
  assert.equal(req.status, 200, req.text);
  const pending = (await api(adminToken, '/api/phone-upload/status')).json.pending;
  assert.equal(pending.length, 1);
  const ok = await api(adminToken, `/api/phone-upload/pairing/${pending[0].id}/approve`, { method: 'POST' });
  assert.equal(ok.status, 200, ok.text);
  const poll = await api(null,
    `/api/phone-upload/phone/pair/${req.json.pending_id}?secret=${req.json.secret}`);
  assert.equal(poll.json.status, 'approved', poll.text);
  deviceToken = poll.json.device_token;
  const phones = (await api(adminToken, '/api/phone-upload/status')).json.phones;
  phoneId = phones[phones.length - 1].id;
  return { pairToken, code: st.json.pairing.code };
}

async function phoneUpload({ clientId, section, customer_id = null, supplier_id = null, note = null, files }) {
  const start = await phoneApi('/api/phone-upload/phone/uploads', {
    method: 'POST',
    body: { client_upload_id: clientId, section, customer_id, supplier_id, note },
  });
  assert.ok([200, 201].includes(start.status), start.text);
  const id = start.json.id;
  for (let i = 0; i < files.length; i++) {
    const up = await phoneApi(
      `/api/phone-upload/phone/uploads/${id}/files?page_no=${i + 1}&name=${encodeURIComponent(files[i].name)}`,
      { method: 'POST', body: files[i].buffer, headers: { 'Content-Type': 'application/octet-stream' } });
    assert.equal(up.status, 200, up.text);
  }
  const fin = await phoneApi(`/api/phone-upload/phone/uploads/${id}/finish`, { method: 'POST', body: {} });
  assert.equal(fin.status, 200, fin.text);
  return { id, finish: fin.json };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  adminToken = await login('admin@example.com', 'password');
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST Plain','pu-plain@karobar.test','${adminHash}','active');`);
  plainToken = await login('pu-plain@karobar.test', 'password');
  // Manager role user (pairing must accept Manager, not only Admin).
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST Manager','pu-manager@karobar.test','${adminHash}','active');`);
  dbq("INSERT OR IGNORE INTO roles (name, guard_name) VALUES ('Manager','sanctum');");
  const managerId = Number(dbq("SELECT id FROM users WHERE email='pu-manager@karobar.test';"));
  const managerRoleId = Number(dbq("SELECT id FROM roles WHERE name='Manager';"));
  dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id) VALUES (${managerRoleId}, 'AppModelsUser', ${managerId});`);
  managerToken = await login('pu-manager@karobar.test', 'password');
  const c = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: {
      name: 'TEST Hub Pharmacy', phone: '03009998888',
      tax_number: '1234567-8', drug_licence_no: 'DL-HUB-1',
      drug_licence_expiry: '2030-01-01',
    },
  });
  assert.equal(c.status, 201, c.text);
  customerId = c.json.id;
  const s = await api(adminToken, '/api/suppliers', {
    method: 'POST', body: { name: 'TEST Hub Supplier', phone: '03007776666' },
  });
  assert.ok([200, 201].includes(s.status), s.text);
  supplierId = s.json.id;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { await require('../src/services/purchaseOcr/captureHttps.js').stopCaptureHttps(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('pairing gates: non-admin denied, manager allowed, wrong/expired code, rate limit, pending expiry', async () => {
  // Plain user cannot see QR/code or pair.
  let r = await api(plainToken, '/api/phone-upload/status');
  assert.equal(r.status, 403, r.text);
  r = await api(null, '/api/phone-upload/status');
  assert.equal(r.status, 401);
  // Manager sees pairing QR + code.
  r = await api(managerToken, '/api/phone-upload/status');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.can_pair, true);
  assert.match(r.json.pairing.code, /^\d{6}$/);
  assert.match(r.json.pairing.url,
    new RegExp(`^https://127\\.0\\.0\\.1:${CAPTURE_PORT}/api/phone-upload/pair/[a-f0-9]{32}$`));
  const pairToken = r.json.pairing.url.split('/').pop();
  const goodCode = r.json.pairing.code;
  // Plain user cannot approve/new-qr/disconnect.
  r = await api(plainToken, '/api/phone-upload/pairing/new-qr', { method: 'POST' });
  assert.equal(r.status, 403);
  // Wrong code.
  r = await api(null, '/api/phone-upload/phone/pair', {
    method: 'POST',
    body: { pair_token: pairToken, code: goodCode === '000000' ? '111111' : '000000', phone_name: 'X' },
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /Wrong code/);
  // Expired code: force rotation, old code says expired.
  hub._state.pairing.codeExpiresAt = Date.now() - 1;
  const rotated = await api(adminToken, '/api/phone-upload/status');
  assert.notEqual(rotated.json.pairing.code, undefined);
  if (rotated.json.pairing.code !== goodCode) {
    r = await api(null, '/api/phone-upload/phone/pair', {
      method: 'POST', body: { pair_token: pairToken, code: goodCode, phone_name: 'X' },
    });
    assert.equal(r.status, 422, r.text);
    assert.match(r.json.message, /expired/);
  }
  // Rate limit: 5 wrong codes lock pairing.
  hub._state.pairFails.clear();
  const cur = (await api(adminToken, '/api/phone-upload/status')).json.pairing.code;
  const wrong = cur === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    r = await api(null, '/api/phone-upload/phone/pair', {
      method: 'POST', body: { pair_token: pairToken, code: wrong, phone_name: 'X' },
    });
    assert.equal(r.status, 422);
  }
  r = await api(null, '/api/phone-upload/phone/pair', {
    method: 'POST', body: { pair_token: pairToken, code: cur, phone_name: 'X' },
  });
  assert.equal(r.status, 429, r.text);
  hub._state.pairFails.clear();
  // Pending request expiry: desktop cannot approve after expiry.
  r = await api(null, '/api/phone-upload/phone/pair', {
    method: 'POST', body: { pair_token: pairToken, code: cur, phone_name: 'Slow phone' },
  });
  assert.equal(r.status, 200, r.text);
  const pendingId = r.json.pending_id;
  const secret = r.json.secret;
  hub._state.pending.get(pendingId).expiresAt = Date.now() - 1;
  const approve = await api(adminToken, `/api/phone-upload/pairing/${pendingId}/approve`, { method: 'POST' });
  assert.equal(approve.status, 410, approve.text);
  const poll = await api(null, `/api/phone-upload/phone/pair/${pendingId}?secret=${secret}`);
  assert.equal(poll.json.status, 'expired');
  // Bad pair token.
  r = await api(null, '/api/phone-upload/phone/pair', {
    method: 'POST', body: { pair_token: 'deadbeef'.repeat(4), code: cur, phone_name: 'X' },
  });
  assert.equal(r.status, 410, r.text);
  assert.doesNotMatch(r.json.message, /rescan/i);
});

test('pair + phone page labels + customer search privacy + intent prefill', async () => {
  await pairPhone('Counter phone');
  // Phone page: sections EN+Urdu, Retry label exact, no rescan wording.
  let r = await api(null, '/api/phone-upload/app');
  assert.equal(r.status, 200);
  for (const text of ['Purchase Invoice', 'خریداری انوائس', 'Drug Licence', 'ڈرگ لائسنس',
    'NTN Certificate', 'Other Document', 'Retry · دوبارہ کوشش', 'My Uploads',
    'Take Photo', 'capture="environment"', 'indexedDB']) {
    assert.ok(r.text.includes(text), `phone page missing: ${text}`);
  }
  assert.doesNotMatch(r.text, /rescan/i);
  // Unauthenticated phone routes denied.
  const saved = deviceToken; deviceToken = '';
  r = await phoneApi('/api/phone-upload/phone/me');
  assert.equal(r.status, 401);
  assert.equal(r.json.code, 'phone_not_connected');
  r = await phoneApi('/api/phone-upload/phone/customers?q=Hub');
  assert.equal(r.status, 401);
  deviceToken = saved;
  // Customer search: name/town/licence status only, no money/phone/NTN.
  r = await phoneApi('/api/phone-upload/phone/customers?q=Hub');
  assert.equal(r.status, 200, r.text);
  const hit = r.json.find((c) => c.id === customerId);
  assert.ok(hit, JSON.stringify(r.json));
  assert.deepEqual(Object.keys(hit).sort(), ['id', 'licence_status', 'name', 'town']);
  assert.equal(hit.licence_status, 'valid');
  assert.ok(!JSON.stringify(r.json).includes('03009998888'));
  assert.ok(!JSON.stringify(r.json).includes('1234567'));
  // Supplier search: id+name only.
  r = await phoneApi('/api/phone-upload/phone/suppliers?q=Hub');
  assert.deepEqual(Object.keys(r.json[0]).sort(), ['id', 'name']);
  // Shortcut intent pre-fills section + customer on the phone.
  r = await api(adminToken, '/api/phone-upload/intent', {
    method: 'POST', body: { section: 'drug_licence', customer_id: customerId },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.phones_connected, 1);
  r = await phoneApi('/api/phone-upload/phone/me');
  assert.equal(r.json.intent.section, 'drug_licence');
  assert.equal(r.json.intent.customer_id, customerId);
  assert.equal(r.json.intent.label, 'TEST Hub Pharmacy');
});

test('licence upload -> inbox -> approve -> customer slot + audit + phone status', async () => {
  const { id, finish } = await phoneUpload({
    clientId: 'test-licence-1', section: 'drug_licence', customer_id: customerId,
    files: [{ name: 'licence.jpg', buffer: JPEG }],
  });
  assert.equal(finish.status, 'waiting');
  let r = await api(adminToken, '/api/phone-upload/waiting-count');
  assert.equal(r.json.waiting_count, 1);
  r = await api(adminToken, '/api/phone-upload/inbox?status=waiting');
  assert.equal(r.json.items.length, 1);
  assert.equal(r.json.items[0].section_label, 'Drug Licence');
  assert.equal(r.json.items[0].target_label, 'TEST Hub Pharmacy');
  assert.equal(r.json.items[0].phone_name, 'Counter phone');
  // Preview file bytes.
  const fileId = r.json.items[0].files[0].id;
  const preview = await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/phone-upload/inbox/${id}/files/${fileId}`,
    { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(preview.status, 200);
  assert.equal(Buffer.from(await preview.arrayBuffer()).length, JPEG.length);
  // Plain user cannot approve.
  r = await api(plainToken, `/api/phone-upload/inbox/${id}/approve`, { method: 'POST' });
  assert.equal(r.status, 403);
  // Approve -> customer document slot.
  r = await api(adminToken, `/api/phone-upload/inbox/${id}/approve`, { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.item.status, 'approved');
  assert.equal(dbq(`SELECT COUNT(*) FROM customer_documents WHERE customer_id=${customerId} AND slot='licence';`), '1');
  // Phone sees approved.
  r = await phoneApi('/api/phone-upload/phone/uploads?client_ids=test-licence-1');
  assert.equal(r.json[0].status, 'approved');
  // Double approve refused.
  r = await api(adminToken, `/api/phone-upload/inbox/${id}/approve`, { method: 'POST' });
  assert.equal(r.status, 409);
});

test('NTN reject -> phone Retake state, retake approve; other document supplier archive', async () => {
  const first = await phoneUpload({
    clientId: 'test-ntn-1', section: 'ntn_certificate', customer_id: customerId,
    files: [{ name: 'ntn.png', buffer: PNG_1PX }],
  });
  let r = await api(adminToken, `/api/phone-upload/inbox/${first.id}/reject`, {
    method: 'POST', body: { reason: 'Photo was blurry. Please take it again.' },
  });
  assert.equal(r.status, 200, r.text);
  r = await phoneApi('/api/phone-upload/phone/uploads?client_ids=test-ntn-1');
  assert.equal(r.json[0].status, 'rejected');
  assert.match(r.json[0].reject_reason, /blurry/);
  // Retake = new queue item, same customer/section.
  const second = await phoneUpload({
    clientId: 'test-ntn-2', section: 'ntn_certificate', customer_id: customerId,
    files: [{ name: 'ntn.jpg', buffer: JPEG2 }],
  });
  r = await api(adminToken, `/api/phone-upload/inbox/${second.id}/approve`, { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(dbq(`SELECT COUNT(*) FROM customer_documents WHERE customer_id=${customerId} AND slot='ntn_certificate';`), '1');
  // Other document for supplier stays in inbox archive, downloadable.
  const other = await phoneUpload({
    clientId: 'test-other-1', section: 'other_document', supplier_id: supplierId,
    note: 'Agreement copy',
    files: [{ name: 'agreement.pdf', buffer: INVOICE_PDF }],
  });
  r = await api(adminToken, `/api/phone-upload/inbox/${other.id}/approve`, { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.item.file_count, 1);
  const fileId = r.json.item.files[0].id;
  const dl = await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/phone-upload/inbox/${other.id}/files/${fileId}?download=1`,
    { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /attachment/);
});

test('validation layman messages + duplicate/retry idempotence + duplicate flag', async () => {
  // Wrong type / magic mismatch / too big.
  let start = await phoneApi('/api/phone-upload/phone/uploads', {
    method: 'POST',
    body: { client_upload_id: 'test-bad-1', section: 'drug_licence', customer_id: customerId },
  });
  const badId = start.json.id;
  let r = await phoneApi(`/api/phone-upload/phone/uploads/${badId}/files?page_no=1&name=licence.png`, {
    method: 'POST', body: JPEG, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /do not match/);
  const big = Buffer.concat([JPEG, Buffer.alloc(10 * 1024 * 1024, 1)]);
  r = await phoneApi(`/api/phone-upload/phone/uploads/${badId}/files?page_no=1&name=licence.jpg`, {
    method: 'POST', body: big, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /Photo too big — max 10 MB/);
  r = await phoneApi(`/api/phone-upload/phone/uploads/${badId}/files?page_no=1&name=licence.txt`, {
    method: 'POST', body: JPEG, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 422);
  assert.match(r.json.message, /Only JPG\/PNG photos or PDF/);
  // Retry after network drop: same client id returns same inbox,
  // received pages listed, finish is idempotent, no duplicate row.
  const first = await phoneUpload({
    clientId: 'test-retry-1', section: 'other_document', customer_id: customerId,
    files: [{ name: 'doc.jpg', buffer: JPEG2 }],
  });
  const again = await phoneApi('/api/phone-upload/phone/uploads', {
    method: 'POST',
    body: { client_upload_id: 'test-retry-1', section: 'other_document', customer_id: customerId },
  });
  assert.equal(again.json.id, first.id);
  assert.equal(again.json.duplicate, true);
  const finAgain = await phoneApi(`/api/phone-upload/phone/uploads/${first.id}/finish`, {
    method: 'POST', body: {},
  });
  assert.equal(finAgain.json.already_finished, true);
  assert.equal(dbq("SELECT COUNT(*) FROM phone_upload_inbox WHERE client_upload_id='test-retry-1';"), '1');
  // Same photo as a new queue item is flagged duplicate in inbox.
  const dup = await phoneUpload({
    clientId: 'test-retry-2', section: 'other_document', customer_id: customerId,
    files: [{ name: 'doc.jpg', buffer: JPEG2 }],
  });
  assert.equal(dup.finish.duplicate_of_id, first.id);
  // Clean both waiting items.
  for (const id of [first.id, dup.id]) {
    await api(adminToken, `/api/phone-upload/inbox/${id}/reject`, { method: 'POST', body: {} });
  }
});

test('invoice multi-page: OCR off blocks approve, OCR on approve opens review result', async () => {
  const inv = await phoneUpload({
    clientId: 'test-invoice-1', section: 'purchase_invoice',
    files: [
      { name: 'page1.pdf', buffer: INVOICE_PDF },
      { name: 'page2.pdf', buffer: INVOICE_PDF },
    ],
  });
  assert.equal(inv.finish.status, 'waiting');
  let r = await api(adminToken, `/api/phone-upload/inbox/${inv.id}`);
  assert.equal(r.json.file_count, 2);
  // OCR off (default): approve refused in layman words, stays waiting.
  r = await api(adminToken, `/api/phone-upload/inbox/${inv.id}/approve`, { method: 'POST' });
  assert.equal(r.status, 422, r.text);
  assert.match(r.json.message, /Invoice scanning \(OCR\) is off/);
  r = await api(adminToken, `/api/phone-upload/inbox/${inv.id}`);
  assert.equal(r.json.status, 'waiting');
  // Turn OCR on, approve -> OCR review result with rows.
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { purchase_ocr_enabled: '1' },
  });
  assert.equal(r.status, 200, r.text);
  r = await api(adminToken, `/api/phone-upload/inbox/${inv.id}/approve`, { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.item.status, 'approved');
  assert.ok(r.json.ocr_result, 'OCR review result returned');
  assert.ok(Array.isArray(r.json.ocr_result.rows) && r.json.ocr_result.rows.length >= 1,
    JSON.stringify(r.json.ocr_result).slice(0, 400));
  // Reopen review later from inbox detail.
  r = await api(adminToken, `/api/phone-upload/inbox/${inv.id}`);
  assert.ok(r.json.ocr_result.rows.length >= 1);
  // Phone sees approved.
  r = await phoneApi('/api/phone-upload/phone/uploads?client_ids=test-invoice-1');
  assert.equal(r.json[0].status, 'approved');
});

test('direct-save setting: documents save directly, invoice still waits; off = approval', async () => {
  let r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { phone_upload_document_approval: 'direct' },
  });
  assert.equal(r.status, 200, r.text);
  const lic = await phoneUpload({
    clientId: 'test-direct-1', section: 'drug_licence', customer_id: customerId,
    files: [{ name: 'licence2.jpg', buffer: JPEG2 }],
  });
  assert.equal(lic.finish.status, 'approved');
  assert.equal(lic.finish.direct_saved, true);
  r = await api(adminToken, `/api/phone-upload/inbox/${lic.id}`);
  assert.equal(r.json.direct_saved, true);
  // Invoice never direct-saves.
  const inv = await phoneUpload({
    clientId: 'test-direct-invoice', section: 'purchase_invoice',
    files: [{ name: 'inv.pdf', buffer: INVOICE_PDF }],
  });
  assert.equal(inv.finish.status, 'waiting');
  await api(adminToken, `/api/phone-upload/inbox/${inv.id}/reject`, { method: 'POST', body: {} });
  // Back to approval: document waits again.
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { phone_upload_document_approval: 'approval' },
  });
  assert.equal(r.status, 200, r.text);
  const lic2 = await phoneUpload({
    clientId: 'test-direct-2', section: 'drug_licence', customer_id: customerId,
    files: [{ name: 'licence3.jpg', buffer: JPEG }],
  });
  assert.equal(lic2.finish.status, 'waiting');
  await api(adminToken, `/api/phone-upload/inbox/${lic2.id}/approve`, { method: 'POST' });
});

test('settings off blocks pairing + uploads; audit rows complete; token scope; rate limits', async () => {
  let r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { phone_upload_enabled: '0' },
  });
  assert.equal(r.status, 200, r.text);
  r = await phoneApi('/api/phone-upload/phone/uploads', {
    method: 'POST', body: { client_upload_id: 'test-off-1', section: 'purchase_invoice' },
  });
  assert.equal(r.status, 403, r.text);
  assert.match(r.json.message, /turned off/);
  const st = await api(adminToken, '/api/phone-upload/status');
  assert.equal(st.json.enabled, false);
  assert.equal(st.json.pairing, null);
  r = await api(adminToken, '/api/settings', {
    method: 'POST', body: { phone_upload_enabled: '1' },
  });
  assert.equal(r.status, 200, r.text);
  // Device token is upload-only: not a login for app routes.
  r = await api(deviceToken, '/api/customers');
  assert.equal(r.status, 401);
  r = await api(null, '/api/phone-upload/inbox', {
    headers: { 'X-Phone-Token': deviceToken },
  });
  assert.equal(r.status, 401);
  // Upload rate limit.
  hub._state.uploadHits.set(phoneId, Array(120).fill(Date.now()));
  r = await phoneApi('/api/phone-upload/phone/uploads', {
    method: 'POST', body: { client_upload_id: 'test-rate-1', section: 'purchase_invoice' },
  });
  assert.equal(r.status, 429, r.text);
  hub._state.uploadHits.delete(phoneId);
  // Search rate limit.
  hub._state.searchHits.set(phoneId, Array(180).fill(Date.now()));
  r = await phoneApi('/api/phone-upload/phone/customers?q=Hub');
  assert.equal(r.status, 429);
  hub._state.searchHits.delete(phoneId);
  // Audit: pair/upload/approve/reject/direct_saved all recorded.
  const actions = dbq(
    "SELECT GROUP_CONCAT(DISTINCT action) FROM document_histories WHERE entity_type='phone_upload';");
  for (const action of ['paired', 'uploaded', 'approved', 'rejected', 'direct_saved']) {
    assert.ok(actions.includes(action), `audit missing ${action}: ${actions}`);
  }
});

test('HTTPS listener whitelist + IP change flag', async () => {
  const get = (pathname) => new Promise((resolve, reject) => {
    https.get({
      host: '127.0.0.1', port: CAPTURE_PORT, path: pathname, rejectUnauthorized: false,
    }, (resp) => {
      let data = '';
      resp.on('data', (c) => { data += c; });
      resp.on('end', () => resolve({ status: resp.statusCode, data }));
    }).on('error', reject);
  });
  // Ensure listener up via status.
  await api(adminToken, '/api/phone-upload/status');
  let r = await get('/api/phone-upload/app');
  assert.equal(r.status, 200);
  assert.match(r.data, /Phone Upload/);
  r = await get('/api/customers');
  assert.equal(r.status, 404);
  r = await get('/api/settings');
  assert.equal(r.status, 404);
  // REGRESSION (Malik iPhone 2026-12-29): pairing POST through the
  // real HTTPS capture listener (3444 in the shop) must register a
  // pending request. The capture app once had no JSON body parser,
  // so pair_token arrived empty -> 410 "connection has ended" and
  // the desktop never saw a pending phone. Main-HTTP pairing in
  // pairPhone() could not catch that.
  const httpsReq = (pathname, { method = 'GET', body = null, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const payload = body === null ? null : JSON.stringify(body);
      const req = https.request({
        host: '127.0.0.1', port: CAPTURE_PORT, path: pathname, method,
        rejectUnauthorized: false,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      }, (resp) => {
        let data = '';
        resp.on('data', (c) => { data += c; });
        resp.on('end', () => {
          let json = {};
          try { json = JSON.parse(data); } catch { /* html */ }
          resolve({ status: resp.statusCode, json, text: data });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  const stHttps = await api(adminToken, '/api/phone-upload/status');
  const httpsPairToken = stHttps.json.pairing.url.split('/').pop();
  let hp = await httpsReq('/api/phone-upload/phone/pair', {
    method: 'POST',
    body: { pair_token: httpsPairToken, code: stHttps.json.pairing.code, phone_name: 'Iphone' },
  });
  assert.equal(hp.status, 200, hp.text);
  const pendingHttps = (await api(adminToken, '/api/phone-upload/status')).json.pending;
  assert.equal(pendingHttps.length, 1, 'desktop must see the pending iPhone');
  assert.equal(pendingHttps[0].phone_name, 'Iphone');
  const wc = await api(adminToken, '/api/phone-upload/waiting-count');
  assert.equal(wc.json.pending_count, 1, 'sidebar badge must count pending approval');
  const approveHttps = await api(adminToken,
    `/api/phone-upload/pairing/${pendingHttps[0].id}/approve`, { method: 'POST' });
  assert.equal(approveHttps.status, 200, approveHttps.text);
  hp = await httpsReq(
    `/api/phone-upload/phone/pair/${hp.json.pending_id}?secret=${hp.json.secret}`);
  assert.equal(hp.json.status, 'approved', hp.text);
  const httpsDevice = hp.json.device_token;
  hp = await httpsReq('/api/phone-upload/phone/me', {
    headers: { 'X-Phone-Token': httpsDevice },
  });
  assert.equal(hp.status, 200, hp.text);
  assert.equal(hp.json.phone_name, 'Iphone');
  // JSON upload-start through HTTPS too (same parser), then clean up
  // the extra phone so later disconnect counts stay exact.
  hp = await httpsReq('/api/phone-upload/phone/uploads', {
    method: 'POST',
    headers: { 'X-Phone-Token': httpsDevice },
    body: { client_upload_id: 'test-https-pair-1', section: 'other_document', customer_id: customerId },
  });
  assert.ok([200, 201].includes(hp.status), hp.text);
  // REGRESSION (Malik iPhone 2026-12-29): 2-page purchase invoice
  // send through HTTPS: start -> raw pages -> finish must land in
  // desktop inbox Waiting. Raw pages were only ever tested via
  // main HTTP, never the capture listener the iPhone actually uses.
  const httpsRaw = (pathname, buffer, headers = {}) => new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: CAPTURE_PORT, path: pathname, method: 'POST',
      rejectUnauthorized: false,
      headers: { 'Content-Type': 'application/octet-stream',
        'Content-Length': buffer.length, ...headers },
    }, (resp) => {
      let data = '';
      resp.on('data', (c) => { data += c; });
      resp.on('end', () => {
        let json = {};
        try { json = JSON.parse(data); } catch { /* html */ }
        resolve({ status: resp.statusCode, json, text: data });
      });
    });
    req.on('error', reject);
    req.write(buffer); req.end();
  });
  hp = await httpsReq('/api/phone-upload/phone/uploads', {
    method: 'POST', headers: { 'X-Phone-Token': httpsDevice },
    body: { client_upload_id: 'test-https-invoice-2p', section: 'purchase_invoice' },
  });
  assert.ok([200, 201].includes(hp.status), hp.text);
  const httpsInvId = hp.json.id;
  const BIG1 = Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xe0]), Buffer.alloc(3*1024*1024, 7)]);
  const BIG2 = Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xe0]), Buffer.alloc(3*1024*1024, 9)]);
  for (const [pageNo, buf] of [[1, BIG1], [2, BIG2]]) {
    const fr = await httpsRaw(
      `/api/phone-upload/phone/uploads/${httpsInvId}/files?page_no=${pageNo}&name=IMG_${pageNo}.jpg`,
      buf, { 'X-Phone-Token': httpsDevice });
    assert.equal(fr.status, 200, `page ${pageNo}: ${fr.text}`);
  }
  hp = await httpsReq(`/api/phone-upload/phone/uploads/${httpsInvId}/finish`, {
    method: 'POST', headers: { 'X-Phone-Token': httpsDevice }, body: {},
  });
  assert.equal(hp.status, 200, hp.text);
  assert.equal(hp.json.status, 'waiting', hp.text);
  const inboxWaiting = await api(adminToken, '/api/phone-upload/inbox?status=waiting');
  // Phone page must never sit grey/silent: timeout + Sending label
  // + ArrayBuffer queue (Safari Blob-in-IDB) are in the served page.
  const pageHtml = await get('/api/phone-upload/app');
  for (const needle of ['Sending page', 'AbortController', 'arrayBuffer',
    'queuePutSafe', 'did not answer in time']) {
    assert.ok(pageHtml.data.includes(needle), `phone page missing ${needle}`);
  }
  assert.ok(inboxWaiting.json.items?.some((i) => i.id === httpsInvId),
    `inbox Waiting must show invoice: ${inboxWaiting.text}`);
  const phonesNow = (await api(adminToken, '/api/phone-upload/status')).json.phones;
  const iphoneRow = phonesNow.find((p) => p.name === 'Iphone');
  assert.ok(iphoneRow);
  const disc = await api(adminToken, `/api/phone-upload/phones/${iphoneRow.id}`, { method: 'DELETE' });
  assert.equal(disc.status, 200, disc.text);
  // IP change since pairing QR creation is flagged on desktop.
  hub._state.pairing.hostIp = '10.0.0.99';
  const st = await api(adminToken, '/api/phone-upload/status');
  assert.equal(st.json.pairing.ip_changed, true);
  hub._state.pairing.hostIp = '127.0.0.1';
});

test('disconnect instant, new QR revokes all, restart invalidates phones but inbox survives', async () => {
  // Waiting item that must survive a restart.
  const keep = await phoneUpload({
    clientId: 'test-keep-1', section: 'other_document', customer_id: customerId,
    files: [{ name: 'keep.jpg', buffer: JPEG }],
  });
  assert.equal(keep.finish.status, 'waiting');
  // Disconnect: token dies instantly.
  let r = await api(adminToken, `/api/phone-upload/phones/${phoneId}`, { method: 'DELETE' });
  assert.equal(r.status, 200, r.text);
  r = await phoneApi('/api/phone-upload/phone/me');
  assert.equal(r.status, 401);
  assert.equal(r.json.code, 'phone_not_connected');
  // Re-pair, then New QR kills device + old QR token.
  const { pairToken: oldPairToken } = await pairPhone('Counter phone');
  const oldDevice = deviceToken;
  r = await api(adminToken, '/api/phone-upload/pairing/new-qr', { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.disconnected, 1);
  r = await phoneApi('/api/phone-upload/phone/me');
  assert.equal(r.status, 401);
  const st = await api(adminToken, '/api/phone-upload/status');
  r = await api(null, '/api/phone-upload/phone/pair', {
    method: 'POST',
    body: { pair_token: oldPairToken, code: st.json.pairing.code, phone_name: 'Old QR phone' },
  });
  assert.equal(r.status, 410, r.text);
  assert.ok(oldDevice);
  // Restart simulation: in-memory pairing/phones gone.
  await pairPhone('Counter phone');
  r = await phoneApi('/api/phone-upload/phone/me');
  assert.equal(r.status, 200);
  hub.resetState();
  r = await phoneApi('/api/phone-upload/phone/me');
  assert.equal(r.status, 401);
  // Inbox item from before restart still approvable.
  r = await api(adminToken, `/api/phone-upload/inbox/${keep.id}/approve`, { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.item.status, 'approved');
  // Audit covers disconnect + new QR.
  const actions = dbq(
    "SELECT GROUP_CONCAT(DISTINCT action) FROM document_histories WHERE entity_type='phone_upload';");
  assert.ok(actions.includes('disconnected'), actions);
  assert.ok(actions.includes('new_qr'), actions);
});

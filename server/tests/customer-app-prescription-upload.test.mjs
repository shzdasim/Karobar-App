// City Pharmacy customer app prescription uploads (2026-12-16):
// metadata validation (uid-scoped path, type/size/count, no URLs),
// watcher download via MOCK Firebase Storage into local storage,
// audited desk view/download, pharmacist accept/reject gating the
// narcotic hold, reference-only legacy marking, convert attaching
// files to the invoice prescriptions, storage.rules contract.
// Scratch SQLite only; CUSTOMER_APP_RELAY=file pins the spawned
// server so no configured shop Firebase is ever touched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3961;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-app-rx-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.CUSTOMER_APP_RELAY_DIR = path.join(scratchDir, 'relay');
process.env.CUSTOMER_APP_RELAY = 'file';
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
delete process.env.CUSTOMER_APP_STORAGE_BUCKET;

let server; let agent; let adminToken; let plainToken;
let rxSvc; let watcher;
let narcoticId; let otcId;
let phoneSeq = 0;
const nextPhone = () => `0321${String(++phoneSeq).padStart(7, '0')}`;

// ---- Mock Firebase Storage -------------------------------------------------
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const PDF = Buffer.from('%PDF-1.4\n%mock prescription\n');
const storageObjects = new Map(); // storage_path -> Buffer
const mockStorage = {
  kind: 'mock-storage',
  async download(storagePath) {
    const buf = storageObjects.get(storagePath);
    if (!buf) throw new Error(`No such object: ${storagePath}`);
    return buf;
  },
};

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
async function api(token, pathname, { method = 'GET', body = null } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const buf = Buffer.from(await resp.arrayBuffer());
  const text = buf.toString('utf8');
  let json = {};
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: resp.status, json, text, buf, headers: resp.headers };
}

let keySeq = 0;
function rxFile(uid, name = 'rx.jpg', overrides = {}) {
  const isPdf = name.endsWith('.pdf');
  return {
    storage_path: `prescriptions/${uid}/${name}`,
    file_name: name,
    content_type: isPdf ? 'application/pdf' : 'image/jpeg',
    size_bytes: isPdf ? PDF.length : JPEG.length,
    uploaded_at: '2026-12-16T07:00:00.000Z',
    ...overrides,
  };
}
function orderDoc(uid, overrides = {}) {
  return {
    doc_id: `doc-${++keySeq}`,
    v: 1,
    uid,
    relay_status: 'pending',
    idempotency_key: `uuid-rx-${keySeq}-${Date.now()}`,
    customer: { name: 'Rx Patient', phone: nextPhone(), address: 'House 1', area: null },
    fulfilment: 'delivery',
    payment_method: 'cod',
    lines: [{ product_id: narcoticId, sell_kind: 'unit', qty: 1, price_seen: 800 }],
    prescription_refs: [],
    prescription_files: [],
    note: null,
    catalogue_version_seen: 'cat-test',
    created_at: '2026-12-16T07:00:00.000Z',
    ...overrides,
  };
}
function mockRelay() {
  return {
    statusDocs: new Map(),
    stamps: new Map(),
    async writeOrderStatus(reference, doc) {
      this.statusDocs.set(doc.idempotency_key || reference, structuredClone(doc));
    },
    async updateOrderDoc(docId, patch) {
      this.stamps.set(docId, { ...(this.stamps.get(docId) || {}), ...patch });
    },
    async readOrderQueue() { return []; },
  };
}
const auditCount = (orderId, action) => Number(dbq(
  `SELECT COUNT(*) FROM document_histories
    WHERE entity_type='customer_app_order' AND entity_id=${orderId}
      AND action='${action}';`));

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/migrate.js', '--force'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  dbq(`
    INSERT INTO categories (id, name) VALUES (1, 'General');
    INSERT INTO brands (id, name) VALUES (1, 'BrandA');
    INSERT INTO products
      (id, product_code, name, pack_size, quantity, unit_sale_price,
       pack_sale_price, unit_purchase_price, whole_sale_pack_price,
       narcotic, drug_schedule, category_id, brand_id, barcode)
    VALUES
      (1,'RX-OTC','OTC Med',1,50,500,NULL,300,400,'no','otc',1,1,'RXB1'),
      (2,'RX-NARC','Narcotic Med',1,50,800,NULL,300,400,'yes','narcotic',1,1,'RXB2');
    UPDATE customer_app_settings SET ordering_enabled = 1 WHERE id = 1;
  `);
  otcId = 1; narcoticId = 2;
  // Migration columns landed.
  const cols = dbq("SELECT sql FROM sqlite_master WHERE name='order_requests';");
  for (const c of ['prescription_files', 'prescription_status',
    'prescription_viewed_by', 'prescription_reviewed_by',
    'prescription_reject_reason']) assert.match(cols, new RegExp(c));

  rxSvc = require('../src/services/customerAppPrescriptions.js');
  rxSvc.__setStorageAdapterForTests(mockStorage);
  watcher = require('../src/services/customerAppWatcher.js');

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await api(null, '/api/login', {
    method: 'POST', body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  adminToken = login.json.token;
  const bcrypt = (await import('bcryptjs')).default;
  dbq(`INSERT INTO users (name, email, password, status)
       VALUES ('Plain User', 'plain@example.com', '${bcrypt.hashSync('password', 10)}', 'active');`);
  const plain = await api(null, '/api/login', {
    method: 'POST', body: { email: 'plain@example.com', password: 'password' },
  });
  plainToken = plain.json.token;
});

after(async () => {
  try { watcher?.stopCustomerAppWatcher(); } catch { /* ignore */ }
  try { rxSvc?.__setStorageAdapterForTests(null); } catch { /* ignore */ }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('validator: uid-scoped path, type/size/count, no URLs', () => {
  const ok = rxSvc.validatePrescriptionFiles([rxFile('uid-1')], { uid: 'uid-1' });
  assert.equal(ok.length, 1);
  assert.equal(ok[0].download_status, 'pending');
  assert.deepEqual(rxSvc.validatePrescriptionFiles(undefined, {}), []);
  const bad = (files, uid, code) => assert.throws(
    () => rxSvc.validatePrescriptionFiles(files, { uid }),
    (e) => e.status === 422 && e.code === code, code);
  // Someone else's folder, traversal, catalogue object.
  bad([rxFile('uid-2')], 'uid-1', 'prescription_file_path_invalid');
  bad([rxFile('uid-1', 'rx.jpg', { storage_path: 'prescriptions/uid-1/../uid-2/rx.jpg' })],
    'uid-1', 'prescription_file_path_invalid');
  bad([rxFile('uid-1', 'rx.jpg', { storage_path: 'customer_catalogue_chunks/chunk-000' })],
    'uid-1', 'prescription_file_path_invalid');
  // URLs anywhere.
  bad([rxFile('uid-1', 'rx.jpg', { download_url: 'https://example.com/rx.jpg' })],
    'uid-1', 'prescription_file_url_forbidden');
  bad([rxFile('uid-1', 'rx.jpg', { storage_path: 'https://storage.example/rx.jpg' })],
    'uid-1', 'prescription_file_url_forbidden');
  // Type claims.
  bad([rxFile('uid-1', 'rx.exe', { content_type: 'application/octet-stream' })],
    'uid-1', 'prescription_file_type_invalid');
  bad([rxFile('uid-1', 'rx.jpg', { content_type: 'application/pdf' })],
    'uid-1', 'prescription_file_type_invalid');
  bad([rxFile('uid-1', 'rx.png')], 'uid-1', 'prescription_file_type_invalid');
  // Size + count + uid.
  bad([rxFile('uid-1', 'rx.jpg', { size_bytes: 10 * 1024 * 1024 + 1 })],
    'uid-1', 'prescription_file_size_invalid');
  bad(Array.from({ length: 6 }, (_, i) => rxFile('uid-1', `rx${i}.jpg`)),
    'uid-1', 'prescription_files_too_many');
  bad([rxFile('uid-1')], null, 'prescription_uid_required');
  bad('rx.jpg', 'uid-1', 'prescription_files_invalid');
});

test('watcher: narcotic + uploaded file imports HELD pending review, bytes downloaded locally', async () => {
  const uid = 'anon-rx-1';
  storageObjects.set(`prescriptions/${uid}/rx.jpg`, JPEG);
  const relay = mockRelay();
  const data = orderDoc(uid, { prescription_files: [rxFile(uid)] });
  const outcome = await watcher.handleOrderData(data, relay, { storage: mockStorage });
  assert.equal(outcome.outcome, 'imported');
  assert.equal(outcome.prescription_download.failed, 0);
  assert.equal(relay.stamps.get(data.doc_id).relay_status, 'imported');
  const status = relay.statusDocs.get(data.idempotency_key);
  assert.equal(status.prescription_hold, true);
  assert.equal(status.prescription_status, 'pending_review');
  assert.match(status.prescription_hold_reason, /awaiting pharmacist review/i);

  const id = Number(dbq(`SELECT id FROM order_requests
                         WHERE idempotency_key='${data.idempotency_key}';`));
  const detail = await api(adminToken, `/api/customer-app/orders/${id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.prescription_hold, true);
  assert.equal(detail.json.prescription_status, 'pending_review');
  assert.equal(detail.json.prescription_evidence, 'files');
  assert.equal(detail.json.prescription_files.length, 1);
  assert.equal(detail.json.prescription_files[0].available, true);
  assert.ok(detail.json.flags.includes('prescription_pending_review'));
  // No storage/local paths leak to the desk payload.
  assert.doesNotMatch(detail.text, /prescriptions\/anon-rx-1|local_path|storage_path/);
  // Local copy exists under storage/prescriptions/.
  const local = dbq(`SELECT prescription_files FROM order_requests WHERE id=${id};`);
  const localPath = JSON.parse(local)[0].local_path;
  assert.match(localPath, /^prescriptions\/customer-app-\d+-/);
  assert.ok(fs.existsSync(path.join(process.env.KAROBAR_STORAGE_DIR, localPath)));

  // Held: order accept blocked; prescription accept blocked pre-view.
  const acceptOrder = await api(adminToken, `/api/customer-app/orders/${id}/accept`,
    { method: 'POST', body: {} });
  assert.equal(acceptOrder.status, 422);
  assert.equal(acceptOrder.json.code, 'narcotic_prescription_required');
  assert.equal(acceptOrder.json.prescription_status, 'pending_review');
  const acceptRxEarly = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-accept`, { method: 'POST', body: {} });
  assert.equal(acceptRxEarly.status, 422);
  assert.equal(acceptRxEarly.json.code, 'prescription_not_viewed');

  // File endpoint: auth + permission gated, audited view + download.
  assert.equal((await api(null, `/api/customer-app/orders/${id}/prescription-files/0`)).status, 401);
  assert.equal((await api(plainToken, `/api/customer-app/orders/${id}/prescription-files/0`)).status, 403);
  assert.equal((await api(adminToken, `/api/customer-app/orders/${id}/prescription-files/9`)).status, 404);
  const view = await api(adminToken, `/api/customer-app/orders/${id}/prescription-files/0`);
  assert.equal(view.status, 200);
  assert.deepEqual(view.buf, JPEG);
  assert.match(view.headers.get('content-type'), /image\/jpeg/);
  assert.match(view.headers.get('content-disposition'), /inline/);
  assert.match(view.headers.get('cache-control'), /no-store/);
  const dl = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-files/0?download=1`);
  assert.match(dl.headers.get('content-disposition'), /attachment/);
  assert.equal(auditCount(id, 'prescription_file_viewed'), 1);
  assert.equal(auditCount(id, 'prescription_file_downloaded'), 1);

  // Accept now lifts the hold, audited.
  const acceptRx = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-accept`, { method: 'POST', body: {} });
  assert.equal(acceptRx.status, 200, acceptRx.text);
  assert.equal(acceptRx.json.prescription_status, 'accepted');
  assert.equal(acceptRx.json.prescription_hold, false);
  assert.equal(auditCount(id, 'prescription_accepted'), 1);

  // Convert: file attaches to invoice prescriptions; replay idempotent.
  assert.equal((await api(adminToken, `/api/customer-app/orders/${id}/accept`,
    { method: 'POST', body: {} })).status, 200);
  const conv = await api(adminToken,
    `/api/customer-app/orders/${id}/convert-to-invoice`, { method: 'POST', body: {} });
  assert.equal(conv.status, 201, conv.text);
  assert.equal(conv.json.prescription_files_attached, 1);
  const invoiceId = conv.json.sale_invoice.id;
  assert.equal(dbq(`SELECT source || '|' || mime_type FROM sale_invoice_prescriptions
                    WHERE sale_invoice_id=${invoiceId};`), 'customer_app|image/jpeg');
  const replay = await api(adminToken,
    `/api/customer-app/orders/${id}/convert-to-invoice`, { method: 'POST', body: {} });
  assert.equal(replay.json.already_converted, true);
  assert.equal(replay.json.prescription_files_attached, 0);
  assert.equal(dbq(`SELECT COUNT(*) FROM sale_invoice_prescriptions
                    WHERE sale_invoice_id=${invoiceId};`), '1');
});

test('reject prescription: reason required, hold returns, text ref cannot bypass, accept after re-view lifts', async () => {
  const uid = 'anon-rx-2';
  storageObjects.set(`prescriptions/${uid}/rx.pdf`, PDF);
  const relay = mockRelay();
  const data = orderDoc(uid, { prescription_files: [rxFile(uid, 'rx.pdf')] });
  const outcome = await watcher.handleOrderData(data, relay, { storage: mockStorage });
  assert.equal(outcome.outcome, 'imported');
  const id = Number(dbq(`SELECT id FROM order_requests
                         WHERE idempotency_key='${data.idempotency_key}';`));
  const view = await api(adminToken, `/api/customer-app/orders/${id}/prescription-files/0`);
  assert.equal(view.status, 200);
  assert.match(view.headers.get('content-type'), /application\/pdf/);

  const noReason = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-reject`, { method: 'POST', body: {} });
  assert.equal(noReason.status, 422);
  const rejected = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-reject`,
    { method: 'POST', body: { reason: 'Photo unreadable' } });
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(rejected.json.prescription_status, 'rejected');
  assert.equal(rejected.json.prescription_reject_reason, 'Photo unreadable');
  assert.equal(rejected.json.prescription_hold, true);
  assert.match(rejected.json.prescription_hold_reason, /rejected.*Photo unreadable/i);
  assert.ok(rejected.json.flags.includes('prescription_rejected'));
  assert.equal(auditCount(id, 'prescription_rejected'), 1);
  assert.equal((await api(adminToken, `/api/customer-app/orders/${id}/accept`,
    { method: 'POST', body: {} })).status, 422);

  // A text reference alongside uploaded files does NOT lift the hold.
  const ref = await api(adminToken, `/api/customer-app/orders/${id}/prescription-refs`,
    { method: 'POST', body: { ref: 'whatsapp/photo-123' } });
  assert.equal(ref.status, 200, ref.text);
  assert.equal(ref.json.prescription_hold, true);
  assert.equal(ref.json.prescription_evidence, 'files');

  // Pharmacist changes mind after customer clarifies: accept lifts.
  const acceptRx = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-accept`, { method: 'POST', body: {} });
  assert.equal(acceptRx.status, 200, acceptRx.text);
  assert.equal(acceptRx.json.prescription_hold, false);
  assert.equal(acceptRx.json.prescription_reject_reason, null);
});

test('reference-only legacy: narcotic + text ref stays HELD until pharmacist view + accept', async () => {
  const relay = mockRelay();
  const data = orderDoc('anon-rx-3', { prescription_refs: ['rx/legacy/abc.jpg'] });
  const outcome = await watcher.handleOrderData(data, relay, { storage: mockStorage });
  assert.equal(outcome.outcome, 'imported');
  const id = Number(dbq(`SELECT id FROM order_requests
                         WHERE idempotency_key='${data.idempotency_key}';`));
  const detail = await api(adminToken, `/api/customer-app/orders/${id}`);
  assert.equal(detail.json.prescription_hold, true,
    'legacy typed reference never lifts the hold by itself');
  assert.equal(detail.json.prescription_evidence, 'reference_only');
  assert.equal(detail.json.prescription_status, 'reference_only');
  assert.ok(detail.json.flags.includes('prescription_reference_only'));
  const view = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-view`,
    { method: 'POST', body: { ref: 'rx/legacy/abc.jpg' } });
  assert.equal(view.status, 200);
  assert.equal(view.json.evidence, 'reference_only');
  assert.equal(view.json.available, false);
  const rxAccept = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-accept`,
    { method: 'POST', body: {} });
  assert.equal(rxAccept.status, 200, rxAccept.text);
  assert.equal(rxAccept.json.prescription_hold, false);
  assert.equal(rxAccept.json.prescription_status, 'accepted');
});

test('download failure: order held pending, desk view retries on demand', async () => {
  const uid = 'anon-rx-4';
  const relay = mockRelay();
  const data = orderDoc(uid, { prescription_files: [rxFile(uid)] });
  // Object not in mock storage yet.
  const outcome = await watcher.handleOrderData(data, relay, { storage: mockStorage });
  assert.equal(outcome.outcome, 'imported-prescription-pending');
  assert.equal(relay.stamps.get(data.doc_id), undefined, 'doc stays pending for retry');
  const id = Number(dbq(`SELECT id FROM order_requests
                         WHERE idempotency_key='${data.idempotency_key}';`));
  const detail = await api(adminToken, `/api/customer-app/orders/${id}`);
  assert.equal(detail.json.prescription_hold, true);
  assert.equal(detail.json.prescription_files[0].download_status, 'failed');
  assert.equal(detail.json.prescription_files[0].available, false);
  const viewFail = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-files/0`);
  assert.equal(viewFail.status, 502);
  assert.equal(viewFail.json.code, 'prescription_download_failed');
  assert.equal(auditCount(id, 'prescription_file_viewed'), 0,
    'failed download is not a view');

  // Upload lands; desk view downloads on demand and serves.
  storageObjects.set(`prescriptions/${uid}/rx.jpg`, JPEG);
  const view = await api(adminToken, `/api/customer-app/orders/${id}/prescription-files/0`);
  assert.equal(view.status, 200);
  assert.deepEqual(view.buf, JPEG);
  watcher.stopCustomerAppWatcher(); // clear retry timer
});

test('prescription-only order with files; idempotency binds file metadata', async () => {
  const uid = 'anon-rx-5';
  storageObjects.set(`prescriptions/${uid}/only.jpg`, JPEG);
  const relay = mockRelay();
  const data = orderDoc(uid, {
    lines: [],
    fulfilment: 'pickup',
    payment_method: 'pay_at_pickup',
    prescription_files: [rxFile(uid, 'only.jpg')],
  });
  const outcome = await watcher.handleOrderData(data, relay, { storage: mockStorage });
  assert.equal(outcome.outcome, 'imported');
  const replay = await watcher.handleOrderData(data, relay, { storage: mockStorage });
  assert.equal(replay.already_submitted, true);
  // Same key, different file = conflict, stamped failed.
  const changed = {
    ...data, doc_id: 'doc-changed',
    prescription_files: [rxFile(uid, 'other.jpg')],
  };
  storageObjects.set(`prescriptions/${uid}/other.jpg`, JPEG);
  const conflict = await watcher.handleOrderData(changed, relay, { storage: mockStorage });
  assert.equal(conflict.outcome, 'failed');
  assert.equal(conflict.code, 'idempotency_conflict');
});

test('invalid prescription metadata stamps order failed at import', async () => {
  const relay = mockRelay();
  const data = orderDoc('anon-rx-6', {
    prescription_files: [rxFile('someone-else')],
  });
  const outcome = await watcher.handleOrderData(data, relay, { storage: mockStorage });
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.code, 'prescription_file_path_invalid');
  assert.equal(relay.stamps.get(data.doc_id).relay_status, 'failed');
});

test('storage.rules: uid-scoped own folder, type/size caps, rest denied; firestore caps files', () => {
  const rules = fs.readFileSync(path.join(REPO_ROOT, 'server', 'storage.rules'), 'utf8');
  assert.match(rules, /rules_version = '2'/);
  assert.match(rules, /service firebase\.storage/);
  assert.match(rules, /match \/prescriptions\/\{uid\}\/\{orderDraftId\}\/\{fileName\}/);
  assert.match(rules, /request\.auth\.uid == uid/);
  assert.match(rules, /request\.resource\.size <= 10 \* 1024 \* 1024/);
  for (const t of ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']) {
    assert.ok(rules.includes(`'${t}'`), t);
  }
  assert.match(rules, /match \/\{allPaths=\*\*\} \{\s+allow read, write: if false;/);
  assert.doesNotMatch(rules, /allow (read|write|create|get|list)[^;]*:\s*if true/);
  const firestore = fs.readFileSync(
    path.join(REPO_ROOT, 'server', 'firestore.rules'), 'utf8');
  assert.match(firestore, /prescription_files\.size\(\) <= 5/);
});

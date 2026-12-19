// City Pharmacy prescription Firestore relay (2026-12-19): chunked
// base64 upload WITHOUT Firebase Storage / Blaze. Covers metadata
// validation (relay fields, 3 MiB cap, chunk_count), chunk
// reassembly (multi-chunk, hash mismatch, missing/bad chunks,
// oversize), watcher import linking the file to a HELD narcotic
// order + cloud cleanup after local import, hash-mismatch failure
// staying held, stale-upload sweep, and the firestore.rules
// contract. Scratch SQLite only; no Firebase is ever touched
// (CUSTOMER_APP_RELAY=file, mock relay adapter).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-app-rx-relay-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.CUSTOMER_APP_RELAY_DIR = path.join(scratchDir, 'relay');
process.env.CUSTOMER_APP_RELAY = 'file';
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;
delete process.env.CUSTOMER_APP_STORAGE_BUCKET;

let rxSvc; let watcher;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// A >600 KiB JPEG-shaped payload => exactly 2 relay chunks.
const BIG_JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  crypto.randomBytes(700 * 1024),
]);
const PDF = Buffer.from('%PDF-1.4\n%mock prescription\n');

// In-memory Firestore relay: uploadId -> { manifest, chunks: Map }
const uploads = new Map();
function seedUpload({ uploadId, uid, draftId, bytes, fileName = 'rx.jpg',
  contentType = 'image/jpeg', createdAt = new Date().toISOString(),
  manifestOverrides = {}, chunkMutator = null }) {
  const chunkCount = rxSvc.relayChunkCount(bytes.length);
  const manifest = {
    uid, order_draft_id: draftId, file_name: fileName,
    content_type: contentType, size_bytes: bytes.length,
    sha256: sha256(bytes), chunk_count: chunkCount,
    chunk_raw_bytes: rxSvc.RELAY_CHUNK_RAW_BYTES, status: 'complete',
    created_at: createdAt, ...manifestOverrides,
  };
  const chunks = new Map();
  for (let i = 0; i < chunkCount; i += 1) {
    chunks.set(i, {
      uid, index: i,
      data: bytes.subarray(i * rxSvc.RELAY_CHUNK_RAW_BYTES,
        (i + 1) * rxSvc.RELAY_CHUNK_RAW_BYTES).toString('base64'),
      created_at: createdAt,
    });
  }
  if (chunkMutator) chunkMutator(chunks, manifest);
  uploads.set(uploadId, { manifest, chunks });
  return manifest;
}
const mockRelayAdapter = {
  kind: 'mock-firestore-relay',
  async fetchRelayUpload(file, order) {
    const entry = uploads.get(file.upload_id);
    if (!entry) throw new Error('Prescription relay upload manifest is missing (upload not found).');
    return rxSvc.reassembleRelayUpload(entry.manifest,
      [...entry.chunks.values()], {
        uid: order?.relay_uid || null,
        orderDraftId: order?.idempotency_key || null,
        size_bytes: file.size_bytes, sha256: file.sha256,
        chunk_count: file.chunk_count, content_type: file.content_type,
      });
  },
  async deleteRelayUpload(uploadId) { uploads.delete(uploadId); },
  async listStaleRelayUploads(cutoffIso, limit) {
    return [...uploads.entries()]
      .filter(([, e]) => String(e.manifest.created_at) < cutoffIso)
      .slice(0, limit)
      .map(([id, e]) => ({ id, created_at: e.manifest.created_at }));
  },
};

function relayFile(uid, draftId, uploadId, bytes, overrides = {}) {
  return {
    storage_path: `prescriptions/${uid}/${draftId}/${uploadId}-rx.jpg`,
    file_name: 'rx.jpg', content_type: 'image/jpeg',
    size_bytes: bytes.length, uploaded_at: '2026-12-19T07:00:00.000Z',
    relay: 'firestore', upload_id: uploadId, sha256: sha256(bytes),
    chunk_count: rxSvc.relayChunkCount(bytes.length),
    ...overrides,
  };
}
let keySeq = 0; let phoneSeq = 0;
function orderDoc(uid, draftId, files) {
  return {
    doc_id: draftId, v: 1, uid, relay_status: 'pending',
    payload: {
      idempotency_key: draftId,
      customer: {
        name: 'Relay Patient',
        phone: `0322${String(++phoneSeq).padStart(7, '0')}`,
        address: 'House 1', area: null,
      },
      fulfilment: 'delivery', payment_method: 'cod',
      lines: [{ product_id: 2, sell_kind: 'unit', qty: 1, price_seen: 800 }],
      prescription_refs: [], prescription_files: files,
    },
  };
}
function mockOrderRelay() {
  return {
    statusDocs: new Map(), stamps: new Map(),
    async writeOrderStatus(reference, doc) {
      this.statusDocs.set(doc.idempotency_key || reference, structuredClone(doc));
    },
    async updateOrderDoc(docId, patch) {
      this.stamps.set(docId, { ...(this.stamps.get(docId) || {}), ...patch });
    },
    async readOrderQueue() { return []; },
  };
}
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();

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
      (2,'RX-NARC','Narcotic Med',1,50,800,NULL,300,400,'yes','narcotic',1,1,'RXB2');
    UPDATE customer_app_settings SET ordering_enabled = 1 WHERE id = 1;
  `);
  rxSvc = require('../src/services/customerAppPrescriptions.js');
  watcher = require('../src/services/customerAppWatcher.js');
});
after(async () => {
  try { watcher?.stopCustomerAppWatcher(); } catch { /* ignore */ }
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

test('validator: relay metadata accepted, legacy still accepted, bad relay refused', () => {
  const uid = 'uid-relay-1'; const draft = 'draft-relay-1'; const up = 'upload-0001';
  const ok = rxSvc.validatePrescriptionFiles(
    [relayFile(uid, draft, up, BIG_JPEG)], { uid });
  assert.equal(ok[0].relay, 'firestore');
  assert.equal(ok[0].upload_id, up);
  assert.equal(ok[0].chunk_count, 2);
  // Legacy Storage file (no relay fields) unchanged.
  const legacy = rxSvc.validatePrescriptionFiles([{
    storage_path: `prescriptions/${uid}/rx.jpg`, file_name: 'rx.jpg',
    content_type: 'image/jpeg', size_bytes: 100,
    uploaded_at: '2026-12-16T07:00:00.000Z',
  }], { uid });
  assert.equal(legacy[0].relay, null);

  const bad = (file, code) => assert.throws(
    () => rxSvc.validatePrescriptionFiles([file], { uid }),
    (e) => e.status === 422 && e.code === code, code);
  bad(relayFile(uid, draft, up, BIG_JPEG, { relay: 'storage' }),
    'prescription_file_relay_invalid');
  bad(relayFile(uid, draft, 'x', BIG_JPEG), 'prescription_file_upload_id_invalid');
  bad(relayFile(uid, draft, up, BIG_JPEG, { sha256: 'zz' }),
    'prescription_file_hash_invalid');
  bad(relayFile(uid, draft, up, BIG_JPEG, { chunk_count: 1 }),
    'prescription_file_chunk_count_invalid');
  // Oversize relay file: 3 MiB + 1 (chunk_count consistent).
  const over = 3 * 1024 * 1024 + 1;
  bad(relayFile(uid, draft, up, BIG_JPEG, {
    size_bytes: over, chunk_count: rxSvc.relayChunkCount(over),
  }), 'prescription_file_size_invalid');
  // storage_path not naming the upload_id.
  bad(relayFile(uid, draft, up, BIG_JPEG, {
    storage_path: `prescriptions/${uid}/${draft}/other-rx.jpg`,
  }), 'prescription_file_path_invalid');
  // Duplicate upload attached twice.
  assert.throws(() => rxSvc.validatePrescriptionFiles(
    [relayFile(uid, draft, up, BIG_JPEG), relayFile(uid, draft, up, BIG_JPEG)], { uid }),
  (e) => e.code === 'prescription_file_duplicate' || e.code === 'prescription_file_duplicate');
});

test('reassembly: multi-chunk round-trip; hash/missing/bad/oversize rejected', () => {
  const uid = 'uid-relay-2'; const draft = 'draft-relay-2';
  seedUpload({ uploadId: 'up-good', uid, draftId: draft, bytes: BIG_JPEG });
  const good = uploads.get('up-good');
  const out = rxSvc.reassembleRelayUpload(good.manifest,
    [...good.chunks.values()].reverse(), // order must not matter
    { uid, orderDraftId: draft, sha256: sha256(BIG_JPEG) });
  assert.deepEqual(out, BIG_JPEG);

  const expectFail = (mutate, pattern) => {
    seedUpload({ uploadId: 'up-bad', uid, draftId: draft, bytes: BIG_JPEG });
    const entry = uploads.get('up-bad');
    mutate(entry);
    assert.throws(() => rxSvc.reassembleRelayUpload(entry.manifest,
      [...entry.chunks.values()], { uid, orderDraftId: draft }), pattern);
  };
  // Corrupt one chunk's bytes (valid base64, wrong content) => sha fail.
  expectFail((e) => {
    const c = e.chunks.get(0);
    const buf = Buffer.from(c.data, 'base64'); buf[10] ^= 0xff;
    c.data = buf.toString('base64');
  }, /SHA-256/);
  expectFail((e) => { e.chunks.delete(1); }, /1 of 2 chunks/);
  expectFail((e) => { e.chunks.get(0).data = '!!!not-base64!!!'; }, /base64/);
  expectFail((e) => { e.manifest.status = 'uploading'; }, /not complete/);
  expectFail((e) => { e.manifest.uid = 'someone-else'; }, /different customer/);
  expectFail((e) => { e.manifest.order_draft_id = 'other-draft'; }, /different order draft/);
  // Oversize manifest (declared > 3 MiB) rejected before reassembly.
  expectFail((e) => {
    e.manifest.size_bytes = 3 * 1024 * 1024 + 1;
    e.manifest.chunk_count = rxSvc.relayChunkCount(e.manifest.size_bytes);
  }, /invalid size/);
  // Chunk with wrong raw length.
  expectFail((e) => {
    e.chunks.get(1).data = Buffer.alloc(10).toString('base64');
  }, /expected \d+/);
});

test('watcher: relay file imports HELD, bytes local, cloud copy cleaned up', async () => {
  const uid = 'uid-relay-3'; const draft = `draft-relay-${++keySeq}-held`;
  const uploadId = 'upload-held-1';
  seedUpload({ uploadId, uid, draftId: draft, bytes: BIG_JPEG });
  const relay = mockOrderRelay();
  const data = orderDoc(uid, draft, [relayFile(uid, draft, uploadId, BIG_JPEG)]);
  const outcome = await watcher.handleOrderData(data, relay,
    { prescriptionRelay: mockRelayAdapter });
  assert.equal(outcome.outcome, 'imported', JSON.stringify(outcome));
  assert.equal(outcome.prescription_download.downloaded, 1);
  assert.equal(outcome.prescription_download.failed, 0);
  // Narcotic hold unchanged: uploaded != accepted.
  const status = relay.statusDocs.get(draft);
  assert.equal(status.prescription_hold, true);
  assert.equal(status.prescription_status, 'pending_review');
  // Order row links the file; local bytes identical; cloud deleted.
  const row = JSON.parse(dbq(
    `SELECT prescription_files FROM order_requests WHERE idempotency_key='${draft}';`));
  assert.equal(row[0].relay, 'firestore');
  assert.equal(row[0].upload_id, uploadId);
  assert.equal(row[0].download_status, 'downloaded');
  assert.ok(row[0].relay_cleaned_at);
  const local = fs.readFileSync(
    path.join(process.env.KAROBAR_STORAGE_DIR, row[0].local_path));
  assert.deepEqual(local, BIG_JPEG);
  assert.equal(uploads.has(uploadId), false, 'cloud chunks deleted after import');
});

test('watcher: hash mismatch stays held, file unavailable, cloud copy kept for retry', async () => {
  const uid = 'uid-relay-4'; const draft = `draft-relay-${++keySeq}-bad`;
  const uploadId = 'upload-bad-1';
  // Manifest/chunks carry PDF bytes but order metadata claims the JPEG
  // hash/size/type: verification must refuse.
  seedUpload({
    uploadId, uid, draftId: draft, bytes: PDF,
    fileName: 'rx.jpg', contentType: 'image/jpeg',
  });
  const relay = mockOrderRelay();
  const data = orderDoc(uid, draft, [relayFile(uid, draft, uploadId, BIG_JPEG)]);
  const outcome = await watcher.handleOrderData(data, relay,
    { prescriptionRelay: mockRelayAdapter });
  assert.equal(outcome.outcome, 'imported-prescription-pending');
  assert.equal(outcome.prescription_download.failed, 1);
  const status = relay.statusDocs.get(draft);
  assert.equal(status.prescription_hold, true);
  const row = JSON.parse(dbq(
    `SELECT prescription_files FROM order_requests WHERE idempotency_key='${draft}';`));
  assert.equal(row[0].download_status, 'failed');
  assert.match(row[0].download_error, /does not match|SHA-256/);
  assert.equal(row[0].local_path, null);
  assert.equal(uploads.has(uploadId), true, 'failed import must not delete cloud copy');
});

test('stale sweep: only uploads older than 7 days are deleted', async () => {
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  const fresh = new Date().toISOString();
  seedUpload({
    uploadId: 'up-stale', uid: 'uid-x', draftId: 'draft-x',
    bytes: PDF, fileName: 'rx.pdf', contentType: 'application/pdf',
    createdAt: old,
  });
  seedUpload({
    uploadId: 'up-fresh', uid: 'uid-x', draftId: 'draft-y',
    bytes: PDF, fileName: 'rx.pdf', contentType: 'application/pdf',
    createdAt: fresh,
  });
  const swept = await rxSvc.cleanupStalePrescriptionUploads(
    { prescriptionRelay: mockRelayAdapter });
  assert.equal(swept.deleted, 1);
  assert.equal(uploads.has('up-stale'), false);
  assert.equal(uploads.has('up-fresh'), true);
});

test('firestore.rules: relay collection is verified-owner-only, no list', () => {
  const rules = fs.readFileSync(
    path.join(REPO_ROOT, 'server', 'firestore.rules'), 'utf8');
  assert.match(rules, /match \/customer_prescription_uploads\/\{uploadId\}/);
  assert.match(rules, /match \/customer_prescription_uploads\/\{uploadId\}\/chunks\/\{chunkId\}/);
  assert.match(rules, /allow list: if false;/);
  assert.match(rules, /anyPhoneVerified\(\) && validPrescriptionManifest\(\)/);
  assert.match(rules, /size_bytes <= 3145728/);
  assert.match(rules, /data\.size\(\) <= 819200/);
  assert.match(rules, /request\.resource\.size\(\) < 900000/);
});

test('race: concurrent ensure (watcher + View) never downgrades downloaded', async () => {
  const uid = 'uid-race'; const draft = `draft-race-${++keySeq}`;
  const uploadId = 'upload-race-1';
  seedUpload({ uploadId, uid, draftId: draft, bytes: BIG_JPEG });
  const relay = mockOrderRelay();
  // Import with download deferred: simulate pending row, then race.
  const data = orderDoc(uid, draft, [relayFile(uid, draft, uploadId, BIG_JPEG)]);
  const slowAdapter = {
    ...mockRelayAdapter,
    async fetchRelayUpload(file, order) {
      await new Promise((r) => setTimeout(r, 60));
      return mockRelayAdapter.fetchRelayUpload(file, order);
    },
  };
  const outcome = await watcher.handleOrderData(data, relay, {
    prescriptionRelay: slowAdapter,
    downloadPrescriptions: async () => ({ downloaded: 0, failed: 0 }),
  });
  assert.equal(outcome.outcome, 'imported');
  const id = Number(dbq(
    `SELECT id FROM order_requests WHERE idempotency_key='${draft}';`));
  const rowJson = dbq(
    `SELECT prescription_files FROM order_requests WHERE id=${id};`);
  const mkOrder = () => ({ id, relay_uid: uid, idempotency_key: draft,
    prescription_files: rowJson });
  const [a, b] = await Promise.all([
    rxSvc.ensureLocalPrescriptionFiles(mkOrder(), { prescriptionRelay: slowAdapter }),
    rxSvc.ensureLocalPrescriptionFiles(mkOrder(), { prescriptionRelay: slowAdapter }),
  ]);
  assert.equal(a.failed + b.failed, 0);
  const row = JSON.parse(dbq(
    `SELECT prescription_files FROM order_requests WHERE id=${id};`));
  assert.equal(row[0].download_status, 'downloaded');
  assert.ok(row[0].local_path);
  const local = fs.readFileSync(
    path.join(process.env.KAROBAR_STORAGE_DIR, row[0].local_path));
  assert.deepEqual(local, BIG_JPEG);
  assert.equal(uploads.has(uploadId), false, 'chunks deleted once, after persist');
});

test('recovery: orphaned local file re-linked by sha256 (CP-2026-0003 shape)', async () => {
  const uid = 'uid-rec'; const draft = `draft-rec-${++keySeq}`;
  const uploadId = 'upload-rec-1';
  seedUpload({ uploadId, uid, draftId: draft, bytes: BIG_JPEG });
  const relay = mockOrderRelay();
  const data = orderDoc(uid, draft, [relayFile(uid, draft, uploadId, BIG_JPEG)]);
  await watcher.handleOrderData(data, relay, { prescriptionRelay: mockRelayAdapter });
  const id = Number(dbq(
    `SELECT id FROM order_requests WHERE idempotency_key='${draft}';`));
  // Simulate the race overwrite: row failed/local_path null, chunks gone,
  // bytes still on disk at deterministic path.
  const row = JSON.parse(dbq(
    `SELECT prescription_files FROM order_requests WHERE id=${id};`));
  row[0].download_status = 'failed'; row[0].local_path = null;
  row[0].download_error = 'manifest is missing';
  dbq(`UPDATE order_requests SET prescription_files='${JSON.stringify(row).replace(/'/g, "''")}' WHERE id=${id};`);
  assert.equal(uploads.has(uploadId), false);
  const res = await rxSvc.ensureLocalPrescriptionFiles(
    { id, relay_uid: uid, idempotency_key: draft,
      prescription_files: JSON.stringify(row) },
    { prescriptionRelay: mockRelayAdapter });
  assert.equal(res.failed, 0);
  assert.equal(res.files[0].download_status, 'downloaded');
  assert.ok(res.files[0].local_path);
});

test('re-upload after rejection: pending_review again, hold remains', async () => {
  const uid = 'uid-reup'; const draft = `draft-reup-${++keySeq}`;
  const up1 = 'upload-reup-1'; const up2 = 'upload-reup-2';
  seedUpload({ uploadId: up1, uid, draftId: draft, bytes: BIG_JPEG });
  const relay = mockOrderRelay();
  await watcher.handleOrderData(
    orderDoc(uid, draft, [relayFile(uid, draft, up1, BIG_JPEG)]), relay,
    { prescriptionRelay: mockRelayAdapter });
  const id = Number(dbq(
    `SELECT id FROM order_requests WHERE idempotency_key='${draft}';`));
  dbq(`UPDATE order_requests SET prescription_status='rejected',
       prescription_reject_reason='blurry' WHERE id=${id};`);
  const NEW_JPEG = Buffer.concat([BIG_JPEG, Buffer.from([0xff, 0xd9])]);
  seedUpload({ uploadId: up2, uid, draftId: draft, bytes: NEW_JPEG });
  const stamps = new Map();
  const reRelay = {
    ...relay,
    async updatePrescriptionReuploadDoc(docId, patch) { stamps.set(docId, patch); },
  };
  const out = await watcher.handlePrescriptionReuploadData({
    doc_id: 'reup-1', relay_status: 'pending', uid,
    idempotency_key: draft,
    prescription_files: [relayFile(uid, draft, up2, NEW_JPEG)],
  }, reRelay, { prescriptionRelay: mockRelayAdapter });
  assert.equal(out.outcome, 'imported', JSON.stringify(out));
  assert.equal(out.files_added, 1);
  assert.equal(dbq(`SELECT prescription_status FROM order_requests WHERE id=${id};`),
    'pending_review');
  const row = JSON.parse(dbq(
    `SELECT prescription_files FROM order_requests WHERE id=${id};`));
  assert.equal(row.length, 1, 'replaced, old rejected file not viewable');
  assert.equal(row[0].download_status, 'downloaded');
  assert.equal(stamps.get('reup-1').relay_status, 'imported');
  const status = relay.statusDocs.get(draft);
  assert.equal(status.prescription_status, 'pending_review');
  assert.equal(status.prescription_hold, true);
});

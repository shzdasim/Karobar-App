// Partial-stock multi-batch pricing + POS-equivalent pack totals — ENGINE
// tests (final gate, Items 1 + 2).
//
// Item 1 (engine): every quantity total comes from the FEFO breakdown
// (units x unit price, the POS-equivalent line total), never from the
// stored pack price. The headline case is scenario B on a DB whose stored
// unit price is 3.81 (the karobar-real-num.sqlite copy used for the live
// acceptance runs): Panadol 5 packs = Rs 3,810.00, NOT Rs 3,814.60.
// (On the older copy the stored unit is 3.8146, so the same request totals
// Rs 3,814.60 — see whatsapp-pos-pack-pricing.test.mjs. The engine
// computes from the stored unit price either way.)
//
// Item 2 (engine): when the requested quantity exceeds available stock,
// the reply prices the AVAILABLE quantity with an accurate per-batch
// breakdown and states how many were asked for vs how many exist — it
// NEVER implies all available units cost the first FEFO batch's price.
// When the available quantity cannot be priced reliably (an unpriced
// segment), the engine answers "price on request" (staff confirmation)
// instead of quoting a misleading total.
//
// Same scratch-DB pattern as whatsapp-fefo-engine.test.mjs (migrate +
// seed, Phase A DDL + pass2 DDL applied here, stubbed sendFn). TEST data
// only; no real WhatsApp sends.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEST_RUN = `wa-partial-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');

let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(5000000 + phoneSeq)}`;
}

let msgSeq = 0;

async function q(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function setFlag(enabled) {
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = ? WHERE id = 1', [enabled ? 1 : 0]);
}

async function inbound({ phone = freshPhone(), body, ts = 1700000000 }) {
  msgSeq += 1;
  const pid = `PARTIAL-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'inbound', 'text', ?, ?, 'received', 'live')",
    [pid, `${phone}@s.whatsapp.net`, phone, body, ts],
  );
  return { id: res.insertId, providerId: pid };
}

async function claimedJob({ phone = freshPhone(), body }) {
  const msg = await inbound({ phone, body });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'partial-test-worker');
  assert.ok(job, 'job must be claimable');
  return { job, msg };
}

function stubSend() {
  const calls = [];
  const fn = async ({ phone, message }) => {
    calls.push({ phone, message });
    return { ok: true, status: 'sent', recorded_message_id: 424242 + calls.length };
  };
  return { calls, fn };
}

async function logRowsFor(jobId) {
  return q('SELECT * FROM whatsapp_automation_log WHERE queue_job_id = ? ORDER BY id ASC', [jobId]);
}

// Phase A DDL + pass2 DDL (rate attempts + dispatch lock) — the engine's
// pre-send gate calls both, so the scratch DB needs them.
const AUTOMATION_DDL = [
  `CREATE TABLE IF NOT EXISTS whatsapp_automation_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    shop_id INTEGER NOT NULL DEFAULT 1,
    provider_message_id VARCHAR(128) NOT NULL,
    phone VARCHAR(32) NOT NULL,
    message_id INTEGER NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at DATETIME NULL,
    lease_token VARCHAR(64) NULL,
    claimed_at DATETIME NULL,
    worker_id VARCHAR(64) NULL,
    error TEXT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_automation_queue_shop_provider_unique ON whatsapp_automation_queue (shop_id, provider_message_id)',
  `CREATE TABLE IF NOT EXISTS whatsapp_automation_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    shop_id INTEGER NOT NULL DEFAULT 1,
    provider_message_id VARCHAR(128) NULL,
    phone VARCHAR(32) NOT NULL,
    incoming_message_id INTEGER NULL,
    intent VARCHAR(32) NULL,
    normalized_inquiry TEXT NULL,
    matching_method VARCHAR(32) NULL,
    candidate_product_ids TEXT NULL,
    selected_product_id INTEGER NULL,
    match_decision VARCHAR(32) NULL,
    available_units INTEGER NULL,
    available_packs INTEGER NULL,
    requested_quantity INTEGER NULL,
    requested_packs INTEGER NULL,
    pack_size INTEGER NULL,
    retail_unit_price DECIMAL(10,2) NULL,
    retail_pack_price DECIMAL(10,2) NULL,
    price_source VARCHAR(32) NULL,
    automation_enabled INTEGER NOT NULL DEFAULT 0,
    conversation_paused INTEGER NOT NULL DEFAULT 0,
    decision VARCHAR(32) NOT NULL,
    queue_job_id INTEGER NULL,
    outgoing_message_id INTEGER NULL,
    processing_ms INTEGER NULL,
    error_code VARCHAR(64) NULL,
    error_message TEXT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused_at DATETIME NULL',
  'ALTER TABLE settings ADD COLUMN whatsapp_automation_enabled INTEGER NOT NULL DEFAULT 0',
  `CREATE TABLE IF NOT EXISTS whatsapp_automation_rate_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    shop_id INTEGER NOT NULL DEFAULT 1,
    phone VARCHAR(32) NOT NULL,
    attempted_at DATETIME NOT NULL,
    queue_job_id INTEGER NULL,
    provider_message_id VARCHAR(128) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_rate_attempts_phone_at_idx ON whatsapp_automation_rate_attempts ("phone", "attempted_at")',
  `CREATE TABLE IF NOT EXISTS whatsapp_automation_dispatch_lock (
    phone VARCHAR(32) NOT NULL PRIMARY KEY,
    token VARCHAR(64) NOT NULL,
    acquired_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
];

let testCategoryId;
let testBrandId;

async function insertProduct({ name, packSize, quantity, packPrice, unitPrice, barcode }) {
  const [res] = await pool.query(
    'INSERT INTO products (product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, whole_sale_pack_price, category_id, brand_id, barcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [`T-${name.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, name, packSize, quantity, packPrice, unitPrice, null, testCategoryId, testBrandId, barcode],
  );
  return res.insertId;
}

async function insertBatch(productId, batchNumber, expiry, qty, unitPrice, packPrice) {
  await pool.query(
    'INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price) VALUES (?, ?, ?, ?, ?, ?)',
    [productId, batchNumber, expiry, qty, unitPrice, packPrice],
  );
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  for (const stmt of AUTOMATION_DDL) {
    try {
      await pool.query(stmt);
    } catch (e) {
      if (!/duplicate column/i.test(String(e?.message || ''))) throw e;
    }
  }
  await setFlag(1);
  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Partial Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Partial Test Brand')");
  testBrandId = brandRes.insertId;
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// --- Item 1 (engine): scenario B follows the stored unit price ----------

test('Item 1 engine: Panadol 5 packs on a 3.81-unit DB = Rs 3,810.00 (NOT Rs 3,814.60)', async () => {
  // Fixture mirrors the karobar-real-num.sqlite copy used for the live
  // acceptance runs (unit 3.81, stored pack 762.92). The POS charges
  // 1000 x 3.81 = Rs 3,810.00 — proven in whatsapp-pos-pack-pricing.
  await insertProduct({
    name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 6773,
    packPrice: 762.92, unitPrice: 3.81, barcode: 'PD00003116',
  });
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Panadol 500mg ke 5 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /Rs 3,810\.00/);
  assert.doesNotMatch(text, /Rs 3,814\.60/, 'the old stored-pack total must never appear');
  assert.doesNotMatch(text, /Rs 762\.92/, 'the stored pack price must never be quoted');
  assert.match(text, /Rs 3\.81 per unit/);
  const logs = await logRowsFor(job.id);
  assert.equal(Number(logs[0].retail_pack_price), 762.92, 'the stored pack price is still recorded in the audit log');
  assert.equal(Number(logs[0].retail_unit_price), 3.81);
  assert.equal(logs[0].price_source, 'product');
});

test('Item 1 engine: pack-only price (no unit price) -> price on request, no derived total', async () => {
  await insertProduct({
    name: 'WATEST PACKONLY TAB', packSize: 200, quantity: 6773,
    packPrice: 762.92, unitPrice: null, barcode: 'TEST-PARTIAL-PACKONLY',
  });
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Packonly Tab ke 5 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /Price is available on request/i);
  assert.doesNotMatch(text, /total Rs/, 'no total may be quoted without a verified unit price');
  assert.doesNotMatch(text, /Rs 762\.92/, 'the pack price alone never becomes a quote');
});

test('Item 1 engine: 4dp unit price is shown at full precision so unit x qty = total', async () => {
  await insertProduct({
    name: 'WATEST FOURDP 500MG TAB', packSize: 200, quantity: 6773,
    packPrice: 762.92, unitPrice: 3.8146, barcode: 'TEST-PARTIAL-4DP',
  });
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Fourdp 500mg tab ke 1000 units chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  const text = send.calls[0].message;
  assert.match(text, /Rs 3\.8146 per unit/, 'the rate is shown exactly as charged, not rounded to 3.81');
  assert.match(text, /Rs 3,814\.60/);
});

test('Item 1 engine: per-batch pricing dependency throwing fails closed (no send)', async () => {
  const pid = await insertProduct({
    name: 'WATEST FEFO MULTI 10MG TAB', packSize: 10, quantity: 200,
    packPrice: 110.00, unitPrice: 11.00, barcode: 'TEST-PARTIAL-THROW',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, 100.00);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 100, 12.00, 120.00);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Fefo Multi 10mg tab ke 15 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, {
    sendFn: send.fn,
    priceForQuantityFn: async () => { throw new Error('pricing dependency down'); },
  });
  assert.equal(res.decision, 'error');
  assert.equal(send.calls.length, 0, 'a pricing failure must never send');
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].error_code, 'price_error');
});

// --- Item 2 (engine): partial availability -------------------------------

test('Item 2: partial, different batch prices — per-batch breakdown for the available 150, never "all at Rs 10"', async () => {
  const pid = await insertProduct({
    name: 'WATEST PARTIAL SPLIT 10MG TAB', packSize: 10, quantity: 150,
    packPrice: 110.00, unitPrice: 11.00, barcode: 'TEST-PARTIAL-SPLIT',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, 100.00);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 50, 12.00, 120.00);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Partial Split 10mg tab ke 20 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  // Asked vs available, stated plainly.
  assert.match(text, /only 15 pack\(s\) \(150 units\)/i);
  assert.match(text, /20 pack\(s\) \(200 units\)/);
  // The available 150 are priced per batch — both prices stated.
  assert.match(text, /Rs 10\.00 per unit for the first 100 units/);
  assert.match(text, /Rs 12\.00 per unit for the next 50 units/);
  assert.match(text, /total Rs 1,600\.00/);
  // And NOTHING in the reply may imply all 150 cost Rs 10 (Rs 1,500).
  assert.doesNotMatch(text, /Rs 1,500\.00/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].price_source, 'fefo_split');
  assert.equal(Number(logs[0].available_units), 150);
  assert.equal(Number(logs[0].requested_quantity), 200);
});

test('Item 2: partial, same batch prices — single price phrase + total for the available quantity', async () => {
  const pid = await insertProduct({
    name: 'WATEST PARTIAL SAME 10MG TAB', packSize: 10, quantity: 150,
    packPrice: 100.00, unitPrice: 10.00, barcode: 'TEST-PARTIAL-SAME',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, 100.00);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 50, 10.00, 100.00);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Partial Same 10mg tab ke 20 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  const text = send.calls[0].message;
  assert.match(text, /only 15 pack\(s\) \(150 units\)/i);
  assert.match(text, /Rs 10\.00 per unit/);
  assert.match(text, /total Rs 1,500\.00/);
  assert.doesNotMatch(text, /for the first/, 'one price across batches needs no split phrase');
});

test('Item 2: partial, missing price on the second batch — price on request, no misleading total', async () => {
  const pid = await insertProduct({
    name: 'WATEST PARTIAL UNPRICED 10MG TAB', packSize: 10, quantity: 150,
    packPrice: null, unitPrice: null, barcode: 'TEST-PARTIAL-UNPRICED',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, null);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 50, null, null);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Partial Unpriced 10mg tab ke 20 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  const text = send.calls[0].message;
  assert.match(text, /Price is available on request/i);
  assert.doesNotMatch(text, /total Rs/, 'no total may be quoted when part of the available stock is unpriced');
  assert.doesNotMatch(text, /Rs 1,000\.00/, 'the priced 100 units must not stand in for all 150');
  assert.doesNotMatch(text, /Rs 1,500\.00/);
});

test('Item 2: partial quantities in units (not whole packs) — 175 asked, 150 available, split total Rs 1,600.00', async () => {
  const pid = await insertProduct({
    name: 'WATEST PARTIAL UNITS 10MG TAB', packSize: 10, quantity: 150,
    packPrice: 110.00, unitPrice: 11.00, barcode: 'TEST-PARTIAL-UNITS',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, 100.00);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 50, 12.00, 120.00);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Partial Units 10mg tab ke 175 units chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  const text = send.calls[0].message;
  assert.match(text, /only 15 pack\(s\) \(150 units\)/i);
  assert.match(text, /175 units/);
  assert.match(text, /Rs 10\.00 per unit for the first 100 units/);
  assert.match(text, /Rs 12\.00 per unit for the next 50 units/);
  assert.match(text, /total Rs 1,600\.00/);
  assert.doesNotMatch(text, /Rs 1,500\.00/);
});

test('Item 2: partial, unbatched stock only — 150 available at the product unit price (Rs 1,200.00), stored pack ignored', async () => {
  await insertProduct({
    name: 'WATEST PARTIAL LOOSE 10MG TAB', packSize: 10, quantity: 150,
    packPrice: 999.00, unitPrice: 8.00, barcode: 'TEST-PARTIAL-LOOSE',
  });
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Partial Loose 10mg tab ke 20 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  const text = send.calls[0].message;
  assert.match(text, /only 15 pack\(s\) \(150 units\)/i);
  assert.match(text, /Rs 8\.00 per unit/);
  assert.match(text, /total Rs 1,200\.00/);
  assert.doesNotMatch(text, /Rs 999\.00/);
});

test('Item 2: partial, single batch — 150 available at Rs 10.00, total Rs 1,500.00', async () => {
  const pid = await insertProduct({
    name: 'WATEST PARTIAL SINGLE 10MG TAB', packSize: 10, quantity: 150,
    packPrice: 100.00, unitPrice: 10.00, barcode: 'TEST-PARTIAL-SINGLE',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 150, 10.00, 100.00);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Partial Single 10mg tab ke 20 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  const text = send.calls[0].message;
  assert.match(text, /only 15 pack\(s\) \(150 units\)/i);
  assert.match(text, /Rs 10\.00 per unit/);
  assert.match(text, /total Rs 1,500\.00/);
});

test('Item 2 boundary: requested exactly equals available — full-quantity reply, not partial', async () => {
  const pid = await insertProduct({
    name: 'WATEST PARTIAL EXACT 10MG TAB', packSize: 10, quantity: 150,
    packPrice: 110.00, unitPrice: 11.00, barcode: 'TEST-PARTIAL-EXACT',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, 100.00);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 50, 12.00, 120.00);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Partial Exact 10mg tab ke 15 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  const text = send.calls[0].message;
  assert.doesNotMatch(text, /only 15 pack/i, 'exact availability is not a partial reply');
  assert.match(text, /Rs 10\.00 per unit for the first 100 units/);
  assert.match(text, /Rs 12\.00 per unit for the next 50 units/);
  assert.match(text, /total Rs 1,600\.00/);
});

test('Item 2: breakdown that does not fully cover the available quantity fails closed to price on request', async () => {
  const pid = await insertProduct({
    name: 'WATEST PARTIAL STALE 10MG TAB', packSize: 10, quantity: 150,
    packPrice: 110.00, unitPrice: 11.00, barcode: 'TEST-PARTIAL-STALE',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, 100.00);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 50, 12.00, 120.00);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Partial Stale 10mg tab ke 20 packs chahiye.' });
  // Simulate the breakdown losing coverage between the stock read and the
  // price read (e.g. a sale landed in between): the engine must not quote
  // a total for stock it can no longer price.
  const res = await engine.processAutomationJob(pool, job, {
    sendFn: send.fn,
    priceForQuantityFn: async () => ({
      requested_units: 150, allocated_units: 100, uncovered_units: 50,
      fully_covered: false, total: 1000.00,
      breakdown: [{ batch_id: 1, batch_number: 'FEFO-A', batch_expiry: '2027-06-01', units: 100, unit_price: 10.00, line_total: 1000.00, source: 'fefo_batch' }],
    }),
  });
  assert.equal(res.ok, true);
  const text = send.calls[0].message;
  assert.match(text, /Price is available on request/i);
  assert.doesNotMatch(text, /total Rs 1,000\.00/);
});

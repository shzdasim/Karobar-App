// FEFO multi-batch pricing — ENGINE wiring tests (Phase A Corrective
// Pass 2, Item 2).
//
// The pricing adapter (whatsappRetailPricing.getRetailPriceForQuantity,
// proven in whatsapp-fefo-multibatch.test.mjs) prices a requested
// quantity per batch, FEFO, and its total EQUALS the real POS total
// (Rs 1,600 for 150 units across batch A 100u @ Rs 10.00 + batch B 50u @
// Rs 12.00). These tests prove the ENGINE actually uses that per-batch
// total when a quantity request spans batches with different prices —
// instead of the old single-price total (150 x Rs 10.00 = Rs 1,500,
// which underquotes by Rs 100).
//
// Same scratch-DB pattern as whatsapp-automation.test.mjs (migrate +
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
const TEST_RUN = `wa-fefo-engine-${process.pid}`;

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
  return `92310${String(4000000 + phoneSeq)}`;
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
  const pid = `FEFO-ENG-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'inbound', 'text', ?, ?, 'received', 'live')",
    [pid, `${phone}@s.whatsapp.net`, phone, body, ts],
  );
  return { id: res.insertId, providerId: pid };
}

async function claimedJob({ phone = freshPhone(), body }) {
  const msg = await inbound({ phone, body });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'fefo-engine-test-worker');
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
  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('FEFO Engine Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('FEFO Engine Test Brand')");
  testBrandId = brandRes.insertId;
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('engine multi-batch quantity reply EQUALS the POS total (Rs 1,600, not Rs 1,500)', async () => {
  const pid = await insertProduct({
    name: 'WATEST FEFO MULTI 10MG TAB', packSize: 10, quantity: 200,
    packPrice: 110.00, unitPrice: 11.00, barcode: 'TEST-FEFO-ENG-1',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, 100.00);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 100, 12.00, 120.00);

  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Fefo Multi 10mg tab ke 15 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  // POS-proven total (see whatsapp-fefo-multibatch.test.mjs): 100u @ 10.00
  // + 50u @ 12.00 = Rs 1,600. The old single-price total was Rs 1,500.
  assert.match(text, /Rs 1,600\.00/);
  assert.doesNotMatch(text, /Rs 1,500\.00/);
  // The split is stated, not hidden: both batch prices appear.
  assert.match(text, /Rs 10\.00 per unit pehle 100 units ke liye/);
  assert.match(text, /Rs 12\.00 per unit agle 50 units ke liye/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].price_source, 'fefo_split');
  assert.equal(Number(logs[0].selected_product_id), Number(pid));
});

test('engine single-price behaviour unchanged when no split exists (Panadol 5 packs = Rs 3,814.60)', async () => {
  // Final gate, Item 1: the total no longer comes from the stored pack
  // price — it comes from the FEFO breakdown (here one unbatched segment:
  // 1000 units x Rs 3.8146 = Rs 3,814.60), which EQUALS the POS charge for
  // this fixture because 200 x 3.8146 = 762.92 exactly. On a DB whose
  // stored unit price is 3.81 the same request totals Rs 3,810.00 — see
  // whatsapp-pos-pack-pricing.test.mjs. The reply quotes the unit rate
  // only; the stored pack price is never quoted.
  const pid = await insertProduct({
    name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 6773,
    packPrice: 762.92, unitPrice: 3.8146, barcode: 'PD00003116',
  });
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Panadol 500mg ke 5 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /Rs 3,814\.60/);
  assert.doesNotMatch(text, /pehle \d+ units ke liye/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].price_source, 'product');
  assert.equal(Number(logs[0].selected_product_id), Number(pid));
});

test('engine same-price batches use the single-price path (no split)', async () => {
  const pid = await insertProduct({
    name: 'WATEST FEFO SAME 10MG TAB', packSize: 10, quantity: 200,
    packPrice: 100.00, unitPrice: 10.00, barcode: 'TEST-FEFO-ENG-2',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, 100.00);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 100, 10.00, 100.00);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Fefo Same 10mg tab ke 15 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /Rs 1,500\.00/); // 150 units x Rs 10.00 (breakdown total, == 15 x stored pack here only because 10 x 10 = 100)
  assert.doesNotMatch(text, /pehle \d+ units ke liye/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].price_source, 'fefo_batch');
});

test('engine unbatched product uses the single-price path (no split)', async () => {
  const pid = await insertProduct({
    name: 'TEST UNBATCHED TABLET', packSize: 100, quantity: 500,
    packPrice: 800.00, unitPrice: 8.00, barcode: 'TEST-FEFO-ENG-3',
  });
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Test Unbatched Tablet ke 2 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /Rs 1,600\.00/); // 200 units x Rs 8.00 (unbatched breakdown total, == 2 x stored pack here only because 8 x 100 = 800)
  assert.doesNotMatch(text, /pehle \d+ units ke liye/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].price_source, 'product');
});

test('engine split with an unpriced segment refuses to quote a single price (price on request)', async () => {
  // Batch A is priced, batch B has no price and the product has no price
  // either — so no per-batch total exists. Quoting the single price
  // (150 x Rs 10.00 = Rs 1,500) would silently price B's 50 units at A's
  // price. The engine must answer "price on request" instead.
  const pid = await insertProduct({
    name: 'WATEST FEFO UNPRICED 10MG TAB', packSize: 10, quantity: 200,
    packPrice: null, unitPrice: null, barcode: 'TEST-FEFO-ENG-4',
  });
  await insertBatch(pid, 'FEFO-A', '2027-06-01', 100, 10.00, null);
  await insertBatch(pid, 'FEFO-B', '2028-06-01', 100, null, null);
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Watest Fefo Unpriced 10mg tab ke 15 packs chahiye.' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /Qeemat maloom karne ke liye tasdeeq karein/);
  assert.doesNotMatch(text, /Rs 1,500\.00/);
  assert.doesNotMatch(text, /total/);
});

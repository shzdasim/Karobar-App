// WhatsApp Product Inquiry Automation — engine tests (Phase 2.1 Phase A).
//
// Direct-pool tests (no server boot, no real WhatsApp): the engine runs
// against a scratch SQLite DB (migrate + seed, then the Phase A tables are
// created here from the task's DDL — the migration files themselves are
// Worker A's deliverable), with a stubbed sendFn. No real messages are
// ever sent. TEST data only.
//
// Test products mirror the real catalogue values re-measured 2026-12-09
// from the 2026-11-25 test DB copy (14,122 products there):
//   PANADOL TABLET 500MG (id seeded here): pack_size 200, quantity 6773,
//     pack_sale_price 762.92, unit_sale_price 3.8146
//   -> 5 packs = 1000 units, total 1000 x 3.8146 = Rs 3,814.60 (POS-
//     equivalent FEFO breakdown total — final gate, Item 1 — NOT 5 x the
//     stored pack price, though the two coincide here because
//     200 x 3.8146 = 762.92 exactly); 33 full packs.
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
const TEST_RUN = `wa-auto-engine-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');

const A = '923001111111'; // test customer A (used only where a test needs a FIXED phone across two jobs)
const B = '923002222222'; // test customer B

// Pass 2: the reply rate limit allows 10 automated attempts per phone
// per rolling hour, so most tests use a FRESH phone each — a shared
// phone would hit the limit partway through the file. Tests that need a
// fixed phone (pause/staff/own-send) still pass A or B explicitly.
let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(2000000 + phoneSeq)}`;
}

// Phase A DDL — kept identical to Worker A's migration
// (server/migrations-sqlite/2026-12-09-whatsapp-automation.sql), so these
// tests are self-sufficient on a scratch DB even before migrate picks it
// up; CREATE IF NOT EXISTS + duplicate-column tolerance make re-runs safe.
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
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_queue_status_next_idx ON whatsapp_automation_queue (status, next_attempt_at)',
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_queue_phone_idx ON whatsapp_automation_queue (phone)',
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
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_log_phone_idx ON whatsapp_automation_log (phone)',
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_log_provider_idx ON whatsapp_automation_log (provider_message_id)',
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_log_created_idx ON whatsapp_automation_log (created_at)',
  'ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused_at DATETIME NULL',
  'ALTER TABLE settings ADD COLUMN whatsapp_automation_enabled INTEGER NOT NULL DEFAULT 0',
];

let panadolId;
let parleyId;
let outofstockId;
let nopriceId;
let expiredId;
let brufen400Id;
let brufen200Id;
let testCategoryId;
let testBrandId;
let msgSeq = 0;

async function q(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function setFlag(enabled) {
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = ? WHERE id = 1', [enabled ? 1 : 0]);
}

async function setPaused(phone, paused) {
  await pool.query(
    'INSERT IGNORE INTO whatsapp_contacts (shop_id, phone, display_name) VALUES (1, ?, NULL)',
    [phone],
  );
  await pool.query('UPDATE whatsapp_contacts SET automation_paused = ? WHERE phone = ?', [paused ? 1 : 0, phone]);
}

async function insertProduct({ name, packSize, quantity, packPrice, unitPrice, wholesalePack, barcode }) {
  const [res] = await pool.query(
    'INSERT INTO products (product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, whole_sale_pack_price, category_id, brand_id, barcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [`T-${name.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, name, packSize, quantity, packPrice, unitPrice, wholesalePack, testCategoryId, testBrandId, barcode],
  );
  return res.insertId;
}

// Insert a live inbound message row and return its id.
async function inbound({ phone = freshPhone(), body, ts = 1700000000, source = 'live', remoteJid = null, direction = 'inbound', messageType = 'text', providerId = null }) {
  msgSeq += 1;
  const pid = providerId || `ENG-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'received', ?)",
    [pid, remoteJid || `${phone}@s.whatsapp.net`, phone, direction, messageType, body, ts, source],
  );
  return { id: res.insertId, providerId: pid };
}

// Enqueue + claim a job for an inbound message; returns the claimed job.
async function claimedJob({ phone = freshPhone(), body, ts, ...rest }) {
  const msg = await inbound({ phone, body, ts, ...rest });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'engine-test-worker');
  assert.ok(job, 'job must be claimable');
  assert.equal(job.provider_message_id, msg.providerId);
  return { job, msg };
}

function stubSend({ fail = null, throwErr = null } = {}) {
  const calls = [];
  const fn = async ({ phone, message }) => {
    calls.push({ phone, message });
    if (throwErr) throw new Error(throwErr);
    if (fail) return { ok: false, status: fail, message: `stub ${fail}`, recorded_message_id: 424242 };
    return { ok: true, status: 'sent', recorded_message_id: 424242 + calls.length };
  };
  return { calls, fn };
}

async function jobRow(id) {
  const rows = await q('SELECT * FROM whatsapp_automation_queue WHERE id = ?', [id]);
  return rows[0];
}

async function logRowsFor(jobId) {
  return q('SELECT * FROM whatsapp_automation_log WHERE queue_job_id = ? ORDER BY id ASC', [jobId]);
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  for (const stmt of AUTOMATION_DDL) {
    try {
      await pool.query(stmt);
    } catch (e) {
      // ALTER TABLE ADD COLUMN on a re-run: duplicate column is fine.
      if (!/duplicate column/i.test(String(e?.message || ''))) throw e;
    }
  }
  // Fresh DB: the global flag defaults to OFF (schema DEFAULT 0).
  const flagRows = await q('SELECT whatsapp_automation_enabled FROM settings WHERE id = 1');
  assert.equal(Number(flagRows[0].whatsapp_automation_enabled), 0, 'global flag must default to 0 on a fresh DB');
  await setFlag(1);

  // TEST products (values mirror the real catalogue, re-measured 2026-12-09).
  // products.category_id / brand_id are FKs, so seed a test pair first.
  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Automation Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Automation Test Brand')");
  testBrandId = brandRes.insertId;
  panadolId = await insertProduct({ name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 6773, packPrice: 762.92, unitPrice: 3.8146, wholesalePack: 762.92, barcode: 'PD00003116' });
  parleyId = await insertProduct({ name: 'PARLEY GOLD CREAM', packSize: 1, quantity: 1, packPrice: 350, unitPrice: 350, wholesalePack: 300, barcode: 'TEST-PARLEY-1' });
  // PANADOL TABLET CF is IN STOCK here on purpose: bare "Panadol" must be
  // genuinely ambiguous (two in-stock + priced Panadol variants), which is
  // what the ambiguous test asserts. Out-of-stock uses its own product.
  await insertProduct({ name: 'PANADOL TABLET CF', packSize: 100, quantity: 100, packPrice: 1000, unitPrice: 10, wholesalePack: null, barcode: 'PD00003117' });
  outofstockId = await insertProduct({ name: 'TEST OUTOFSTOCK TABLET', packSize: 100, quantity: 0, packPrice: 1000, unitPrice: 10, wholesalePack: null, barcode: 'TEST-OOS-1' });
  nopriceId = await insertProduct({ name: 'TEST NOPRICE TABLET', packSize: 10, quantity: 50, packPrice: null, unitPrice: null, wholesalePack: null, barcode: 'TEST-NOPRICE-1' });
  expiredId = await insertProduct({ name: 'EXPIRED TEST TABLET', packSize: 10, quantity: 100, packPrice: 500, unitPrice: 50, wholesalePack: null, barcode: 'TEST-EXPIRED-1' });
  // All 100 units sit in an expired batch -> sellable stock must be 0.
  await pool.query(
    "INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_sale_price, unit_sale_price) VALUES (?, 'EXP-1', '2020-01-01', 100, 500, 50)",
    [expiredId],
  );
  brufen400Id = await insertProduct({ name: 'BRUFEN 400 TABLET', packSize: 100, quantity: 500, packPrice: 800, unitPrice: 8, wholesalePack: 700, barcode: 'TEST-BRU-400' });
  brufen200Id = await insertProduct({ name: 'BRUFEN 200 TABLET', packSize: 100, quantity: 300, packPrice: 450, unitPrice: 4.5, wholesalePack: 400, barcode: 'TEST-BRU-200' });
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('available product reply: correct retail price + stock (Panadol 500mg)', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /PANADOL TABLET 500MG/);
  // Final gate, Item 1: the rate quoted is the UNIT rate the POS charges
  // (Rs 3.8146 — shown at full precision so the reply stays arithmetically
  // true). The stored pack price (Rs 762.92) is NEVER quoted: the retail
  // POS charges units x unit price, not the stored pack price. The log
  // still records the stored pack price for audit (asserted below).
  assert.match(text, /Rs 3\.8146 per unit/);
  assert.doesNotMatch(text, /Rs 762\.92/);
  assert.match(text, /33 pack/); // floor(6773 / 200)
  assert.match(text, /6,773 units/);
  assert.equal((await jobRow(job.id)).status, 'completed');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1, 'exactly one log row per job');
  assert.equal(logs[0].decision, 'answered');
  assert.equal(Number(logs[0].available_units), 6773);
  assert.equal(Number(logs[0].available_packs), 33);
  assert.equal(Number(logs[0].retail_pack_price), 762.92);
  assert.equal(Number(logs[0].retail_unit_price), 3.81);
  assert.equal(logs[0].price_source, 'product'); // Worker B source enum: product | fefo_batch | none
  assert.equal(Number(logs[0].selected_product_id), Number(panadolId));
  assert.equal(Number(logs[0].automation_enabled), 1);
});

test('out of stock: TEST OUTOFSTOCK TABLET (quantity 0)', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have TEST OUTOFSTOCK TABLET?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  assert.match(send.calls[0].message, /out of stock/i);
  assert.match(send.calls[0].message, /TEST OUTOFSTOCK TABLET/);
  assert.equal((await jobRow(job.id)).status, 'completed');
});

test('expired batches excluded from stock (100 on hand, all expired -> 0)', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have EXPIRED TEST TABLET?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  assert.match(send.calls[0].message, /out of stock/i);
  const logs = await logRowsFor(job.id);
  assert.equal(Number(logs[0].available_units), 0);
});

test('missing price: availability reported, price on request, no invented price', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have TEST NOPRICE TABLET?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  assert.match(send.calls[0].message, /on request/i);
  assert.doesNotMatch(send.calls[0].message, /Rs \d+\.\d{2} per unit/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].retail_pack_price, null);
  assert.equal(logs[0].retail_unit_price, null);
});

test('retail price wins over wholesale (PARLEY: retail 350 vs wholesale 300)', async () => {
  const price = await engine.getRetailPrice(pool, { id: parleyId, pack_sale_price: 350, unit_sale_price: 350, whole_sale_pack_price: 300 });
  assert.equal(price.pack_price, 350);
  assert.equal(price.source, 'product'); // Worker B source enum: product | fefo_batch | none
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PARLEY GOLD CREAM?' });
  await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.match(send.calls[0].message, /Rs 350\.00/);
  assert.doesNotMatch(send.calls[0].message, /Rs 300\.00/);
});

test('quantity request exact math: 5 packs of Panadol 500mg = 1000 units, Rs 3,814.60', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: '5 packs of PANADOL TABLET 500MG mil jayenge?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  const text = send.calls[0].message;
  assert.match(text, /5 pack\(s\) \(1,000 units\)/);
  assert.match(text, /Rs 3,814\.60/);
  const logs = await logRowsFor(job.id);
  assert.equal(Number(logs[0].requested_quantity), 1000);
  assert.equal(Number(logs[0].requested_packs), 5);
  assert.equal(Number(logs[0].pack_size), 200);
});

test('partial availability: 50 packs asked, only 33 in stock', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: '50 packs PANADOL TABLET 500MG chahiye' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  assert.match(send.calls[0].message, /only 33 pack\(s\)/i);
  assert.match(send.calls[0].message, /50 pack\(s\)/);
});

test('ambiguous: bare "Panadol" matches several products -> clarification, nothing selected', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have Panadol?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.equal(send.calls.length, 1);
  assert.match(send.calls[0].message, /more than one product/i);
  assert.match(send.calls[0].message, /PANADOL TABLET 500MG/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].decision, 'clarified');
  assert.equal(logs[0].selected_product_id, null);
  const candidates = JSON.parse(logs[0].candidate_product_ids);
  assert.ok(candidates.length > 1);
});

test('unsafe match: BRUFEN 300MG asked, only 200mg/400mg exist -> clarification listing both', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have BRUFEN 300MG TABLET?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.equal(send.calls.length, 1);
  assert.match(send.calls[0].message, /more than one product/i);
  assert.match(send.calls[0].message, /BRUFEN 200 TABLET/);
  assert.match(send.calls[0].message, /BRUFEN 400 TABLET/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].match_decision, 'unsafe_match');
  assert.equal(logs[0].selected_product_id, null);
});

test('strip request is never converted: "5 strips" answers general availability, no strip math', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: '5 strips PANADOL TABLET 500MG chahiye' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  // No quantity claim is made for strips (no strip_size in the catalogue).
  assert.doesNotMatch(send.calls[0].message, /5 strips/i);
  assert.match(send.calls[0].message, /PANADOL TABLET 500MG is available/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].requested_quantity, null);
});

test('unmatched: unknown product -> clarification, no send of a guess', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have Zzzquill Max Forte?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.match(send.calls[0].message, /could not find/i);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].match_decision, 'unmatched');
  assert.equal(logs[0].selected_product_id, null);
});

test('DB unavailable: no reply is sent, job is parked as failed', async () => {
  const send = stubSend();
  const brokenPool = { query: async () => { throw new Error('ECONNREFUSED fake break'); } };
  const fakeJob = { id: 999001, provider_message_id: 'ENG-BROKEN-1', phone: A, message_id: 1 };
  const res = await engine.processAutomationJob(brokenPool, fakeJob, { sendFn: send.fn });
  assert.equal(res.ok, false);
  assert.equal(send.calls.length, 0, 'no send may happen when the DB is down');
});

test('stock service failure: unable-to-check reply, no stock quoted', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, {
    sendFn: send.fn,
    stockFn: async () => { throw new Error('stock service down'); },
  });
  assert.equal(res.decision, 'error');
  assert.equal(send.calls.length, 1);
  assert.match(send.calls[0].message, /unable to check stock/i);
  assert.doesNotMatch(send.calls[0].message, /6,773/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].error_code, 'stock_error');
  assert.equal(logs[0].available_units, null);
});

test('pricing SERVICE failure fails closed: no reply is sent, job fails (pass 2, item 4)', async () => {
  // A pricing service THROW is a dependency failure, not a missing price:
  // no automated reply at all. (A missing/invalid price VALUE — null
  // prices — still answers "price on request"; see the next test.)
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PARLEY GOLD CREAM?' });
  const res = await engine.processAutomationJob(pool, job, {
    sendFn: send.fn,
    priceFn: async () => { throw new Error('pricing service down'); },
  });
  assert.equal(res.decision, 'error');
  assert.equal(send.calls.length, 0, 'a pricing dependency failure must never send');
  assert.equal((await jobRow(job.id)).status, 'failed');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].decision, 'error');
  assert.equal(logs[0].error_code, 'price_error');
});

test('pricing returns null prices (value missing, not a service failure): price on request IS sent', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PARLEY GOLD CREAM?' });
  const res = await engine.processAutomationJob(pool, job, {
    sendFn: send.fn,
    priceFn: async () => ({ unit_price: null, pack_price: null, source: 'none', batch_id: null, batch_expiry: null }),
  });
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  assert.match(send.calls[0].message, /on request/i);
  assert.doesNotMatch(send.calls[0].message, /Rs 300/); // wholesale must never leak in
  assert.doesNotMatch(send.calls[0].message, /Rs 350/); // price was not verified
});

test('global disable prevents sending (flag 0 -> skipped, job completed, no reply)', async () => {
  await setFlag(0);
  try {
    const send = stubSend();
    const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
    const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
    assert.equal(res.decision, 'skipped');
    assert.equal(send.calls.length, 0);
    assert.equal((await jobRow(job.id)).status, 'completed');
    const logs = await logRowsFor(job.id);
    assert.equal(logs.length, 1);
    assert.equal(Number(logs[0].automation_enabled), 0);
  } finally {
    await setFlag(1);
  }
});

test('paused conversation cancels pending work (no reply, job cancelled)', async () => {
  await setPaused(B, true);
  try {
    const send = stubSend();
    const { job } = await claimedJob({ phone: B, body: 'Do you have PANADOL TABLET 500MG?' });
    const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
    assert.equal(res.decision, 'skipped');
    assert.equal(send.calls.length, 0);
    assert.equal((await jobRow(job.id)).status, 'cancelled');
    const logs = await logRowsFor(job.id);
    assert.equal(Number(logs[0].conversation_paused), 1);
  } finally {
    await setPaused(B, false);
  }
});

test('manual resume required: paused contact stays paused across a re-read (simulated restart)', async () => {
  await setPaused(B, true);
  try {
    // No in-memory cache anywhere: a fresh read after the "restart" still
    // sees the pause, and processing still skips.
    assert.equal(await engine.isConversationPaused(pool, B), true);
    const send = stubSend();
    const { job } = await claimedJob({ phone: B, body: 'Do you have PANADOL TABLET 500MG?' });
    const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
    assert.equal(res.decision, 'skipped');
    assert.equal(send.calls.length, 0);
    assert.equal(await engine.isConversationPaused(pool, B), true);
  } finally {
    await setPaused(B, false);
  }
});

test('staff reply pauses before automated send (no send, contact paused, handed_over)', async () => {
  const ts = 1700001000;
  // Phone B here on purpose: the staff outbound row planted below would
  // trip the takeover gate for every later phone-A test whose inbound is
  // older than it.
  const { job } = await claimedJob({ phone: B, body: 'Do you have PANADOL TABLET 500MG?', ts });
  // Staff replies from the desk AFTER the inbound (outbound row, not an
  // automation send — no log row claims it).
  await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, 'ENG-STAFF-1', ?, ?, 'outbound', 'text', 'Yes, available.', ?, 'sent', 'live')",
    [`${B}@s.whatsapp.net`, B, ts + 60],
  );
  const send = stubSend();
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'handed_over');
  assert.equal(send.calls.length, 0, 'automation must not reply over staff');
  assert.equal((await jobRow(job.id)).status, 'cancelled');
  assert.equal(await engine.isConversationPaused(pool, B), true);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].decision, 'handed_over');
  // Cleanup: resume B for later tests.
  await setPaused(B, false);
});

test('own automation send does NOT count as staff takeover', async () => {
  // An earlier automation send (outbound row claimed by a log row) must not
  // trigger the takeover gate on the next job. Both jobs use the SAME
  // phone A on purpose: the gate is per-conversation.
  const { job: job1 } = await claimedJob({ phone: A, body: 'Do you have PANADOL TABLET 500MG?', ts: 1700002000 });
  const send1 = stubSend();
  await engine.processAutomationJob(pool, job1, { sendFn: send1.fn });
  assert.equal(send1.calls.length, 1);
  const log1 = (await logRowsFor(job1.id))[0];
  assert.ok(log1.outgoing_message_id, 'first send must record its outbound id');
  // The stub's recorded id is fake (424243), so plant a REAL outbound row
  // with that id claimed by the log, then process a second inbound.
  await pool.query(
    "INSERT INTO whatsapp_messages (id, shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (?, 1, 'ENG-AUTO-OUT-1', ?, ?, 'outbound', 'text', 'Yes, PANADOL...', 1700002005, 'sent', 'live')",
    [Number(log1.outgoing_message_id), `${A}@s.whatsapp.net`, A],
  );
  const { job: job2 } = await claimedJob({ phone: A, body: 'Do you have PARLEY GOLD CREAM?', ts: 1700002001 });
  const send2 = stubSend();
  const res2 = await engine.processAutomationJob(pool, job2, { sendFn: send2.fn });
  assert.equal(res2.decision, 'answered', 'own prior automation send must not block the next reply');
  assert.equal(send2.calls.length, 1);
});

test('ambiguous send outcome (throw) is not retried: job uncertain, one call only', async () => {
  const send = stubSend({ throwErr: 'sidecar hung mid-send' });
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'uncertain');
  assert.equal(send.calls.length, 1);
  assert.equal((await jobRow(job.id)).status, 'uncertain');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].decision, 'uncertain');
  assert.equal(logs[0].error_code, 'send_ambiguous');
});

test('ambiguous send outcome (ok:false status failed) is not retried either', async () => {
  const send = stubSend({ fail: 'failed' });
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'uncertain');
  assert.equal(send.calls.length, 1);
  assert.equal((await jobRow(job.id)).status, 'uncertain');
});

test('definitive failure (not_connected) retries once, then fails terminally', async () => {
  const send = stubSend({ fail: 'not_connected' });
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res1 = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res1.decision, 'error');
  assert.equal(send.calls.length, 1);
  const afterFirst = await jobRow(job.id);
  assert.equal(afterFirst.status, 'pending', 'first definitive failure re-queues for one retry');
  assert.ok(afterFirst.next_attempt_at, 'retry must have a next_attempt_at');
  // Make it due now and run the retry: same definitive failure -> terminal.
  await pool.query('UPDATE whatsapp_automation_queue SET next_attempt_at = NULL WHERE id = ?', [job.id]);
  const job2 = await queue.claimNext(pool, 'engine-test-worker');
  assert.ok(job2 && job2.id === job.id);
  const res2 = await engine.processAutomationJob(pool, job2, { sendFn: send.fn });
  assert.equal(res2.decision, 'error');
  assert.equal(send.calls.length, 2, 'exactly two send attempts total, never a third');
  assert.equal((await jobRow(job.id)).status, 'failed');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 2, 'one log row per processing attempt');
  assert.ok(logs.every((l) => l.decision === 'error'));
});

test('safety: history-sync message is ignored (source=history)', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?', source: 'history' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'skipped');
  assert.equal(send.calls.length, 0);
});

test('safety: group message is ignored (@g.us)', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?', remoteJid: '120363123456789@g.us' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'skipped');
  assert.equal(send.calls.length, 0);
});

test('safety: outbound / own message is ignored', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?', direction: 'outbound' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'skipped');
  assert.equal(send.calls.length, 0);
});

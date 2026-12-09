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
// Phase B2.2-variant seeds (declared here, inserted in before()).
let novidatIds = [];
let testselIds = [];
let dupId1;
let dupId2;
let selfefo100Id;
let selfefo200Id;
let narcoticAId;
let narcoticBId;
let deleteTabId;
let deleteSypId;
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

// Phase B2.2-variant helpers.
async function selectionRow(phone) {
  const rows = await q('SELECT * FROM whatsapp_pending_selections WHERE shop_id = 1 AND phone = ?', [phone]);
  return rows[0] || null;
}

function selectionIds(row) {
  if (!row) return null;
  try { return JSON.parse(row.product_ids); } catch { return null; }
}

async function contextRow(phone) {
  const rows = await q('SELECT * FROM whatsapp_conversation_context WHERE shop_id = 1 AND phone = ?', [phone]);
  return rows[0] || null;
}

// Run one inbound message for a phone through the engine and return
// the result, the stub send, the job and its log rows.
async function ask(phone, body, sendOpts = {}) {
  const send = stubSend(sendOpts);
  const { job } = await claimedJob({ phone, body });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  const logs = await logRowsFor(job.id);
  return { res, send, job, logs };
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

  // Phase B2.2-variant seeds — Novidat names mirror the real catalogue
  // (re-measured 2026-12-09, including the real SUSPENTION typo; the
  // seeded names are single-spaced, displayName collapses the real
  // double-spaced rows the same way, so list lines are identical in
  // shape). List order is the matcher's ORDER BY name, NOT the
  // audit's example order: on this seeded DB the injection sorts
  // first ('2' < 'I' < 'S' < 'T').
  const novidatSeed = [
    ['NOVIDAT SUSPENTION 125 5ML60ML', 1, 50, 500, 500],
    ['NOVIDAT SUSPENTION 250 5ML60ML', 1, 50, 900, 900],
    ['NOVIDAT 200MG INJECTION 100ML', 1, 40, 1200, 1200],
    ['NOVIDAT INJECTION DS 400MG', 1, 40, 1500, 1500],
    ['NOVIDAT TABLET 250MG', 10, 300, 250, 25],
    ['NOVIDAT TABLET 500MG', 10, 300, 500, 50],
  ];
  for (const [name, packSize, quantity, packPrice, unitPrice] of novidatSeed) {
    novidatIds.push(await insertProduct({ name, packSize, quantity, packPrice, unitPrice, wholesalePack: null, barcode: `B22-NOV-${novidatIds.length}` }));
  }
  // 12 same-brand variants: the list caps at 10 with an overflow line.
  for (let i = 1; i <= 12; i++) {
    testselIds.push(await insertProduct({ name: `TESTSEL ${i * 100}MG TABLET`, packSize: 10, quantity: 100, packPrice: i * 100, unitPrice: i * 10, wholesalePack: null, barcode: `B22-SEL-${i}` }));
  }
  // Two rows with the exact same name: the list shows both, numbered.
  dupId1 = await insertProduct({ name: 'TEST DUPLICATE TABLET', packSize: 10, quantity: 20, packPrice: 100, unitPrice: 10, wholesalePack: null, barcode: 'B22-DUP-1' });
  dupId2 = await insertProduct({ name: 'TEST DUPLICATE TABLET', packSize: 10, quantity: 20, packPrice: 100, unitPrice: 10, wholesalePack: null, barcode: 'B22-DUP-2' });
  // FEFO pair: the 100MG variant sits in two live batches at different
  // retail unit prices (100u @ 10.00, 100u @ 12.00).
  selfefo100Id = await insertProduct({ name: 'SELFEFO 100MG TABLET', packSize: 100, quantity: 200, packPrice: 1100, unitPrice: 11, wholesalePack: null, barcode: 'B22-FEFO-100' });
  selfefo200Id = await insertProduct({ name: 'SELFEFO 200MG TABLET', packSize: 100, quantity: 200, packPrice: 2200, unitPrice: 22, wholesalePack: null, barcode: 'B22-FEFO-200' });
  await pool.query(
    "INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_sale_price, unit_sale_price) VALUES (?, 'B22-FEFO-A', '2027-06-01', 100, 1000, 10)",
    [selfefo100Id],
  );
  await pool.query(
    "INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_sale_price, unit_sale_price) VALUES (?, 'B22-FEFO-B', '2028-06-01', 100, 1200, 12)",
    [selfefo100Id],
  );
  // Controlled pair: narcotic='yes' behaves like a fresh identification
  // today (no B2.5 gate yet — selection must never bypass it later).
  narcoticAId = await insertProduct({ name: 'TEST NARCOTIC A TABLET', packSize: 10, quantity: 20, packPrice: 100, unitPrice: 10, wholesalePack: null, barcode: 'B22-NAR-A' });
  narcoticBId = await insertProduct({ name: 'TEST NARCOTIC B TABLET', packSize: 10, quantity: 20, packPrice: 100, unitPrice: 10, wholesalePack: null, barcode: 'B22-NAR-B' });
  await pool.query('UPDATE products SET narcotic = ? WHERE id IN (?, ?)', ['yes', narcoticAId, narcoticBId]);
  // Delete pair: one variant is deleted between list and selection.
  deleteTabId = await insertProduct({ name: 'TEST DELETE SEL TABLET', packSize: 10, quantity: 20, packPrice: 100, unitPrice: 10, wholesalePack: null, barcode: 'B22-DEL-TAB' });
  deleteSypId = await insertProduct({ name: 'TEST DELETE SEL SYRUP', packSize: 1, quantity: 20, packPrice: 200, unitPrice: 200, wholesalePack: null, barcode: 'B22-DEL-SYP' });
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
  assert.match(send.calls[0].message, /mojood nahi hai/i);
  assert.match(send.calls[0].message, /TEST OUTOFSTOCK TABLET/);
  assert.equal((await jobRow(job.id)).status, 'completed');
});

test('expired batches excluded from stock (100 on hand, all expired -> 0)', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have EXPIRED TEST TABLET?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  assert.match(send.calls[0].message, /mojood nahi hai/i);
  const logs = await logRowsFor(job.id);
  assert.equal(Number(logs[0].available_units), 0);
});

test('missing price: availability reported, price on request, no invented price', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have TEST NOPRICE TABLET?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  assert.match(send.calls[0].message, /qeemat maloom karne/i);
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
  assert.match(text, /5 pack \(1,000 units\)/);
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
  assert.match(send.calls[0].message, /sirf 33 pack/i);
  assert.match(send.calls[0].message, /50 pack \(10,000 units\)/);
});

test('ambiguous: bare "Panadol" matches several products -> numbered selection list, nothing selected', async () => {
  // B2.2-variant: the comma-separated clarification is replaced by a
  // numbered list the customer answers with a digit. The list is the
  // behaviour now — this test was updated, not weakened.
  const phone = freshPhone();
  const send = stubSend();
  const { job } = await claimedJob({ phone, body: 'Do you have Panadol?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /Aap ko kaunsi PANADOL product chahiye\?/);
  assert.match(text, /1\. PANADOL TABLET 500MG \(Pack of 200\)/);
  assert.match(text, /2\. PANADOL TABLET CF \(Pack of 100\)/);
  assert.match(text, /Barah-e-karam option ka number bhejein\./);
  assert.doesNotMatch(text, /Rs \d/, 'no price is ever shown in a list');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].decision, 'clarified');
  assert.equal(logs[0].intent, 'selection_list');
  assert.equal(logs[0].selected_product_id, null);
  const candidates = JSON.parse(logs[0].candidate_product_ids);
  assert.ok(candidates.length > 1);
  const row = await selectionRow(phone);
  assert.ok(row, 'the list persists a pending selection');
  assert.deepEqual(selectionIds(row), candidates.slice(0, 10));
  assert.equal(row.status, 'pending');
});

test('unsafe match: BRUFEN 300MG asked, only 200mg/400mg exist -> numbered list of both', async () => {
  // B2.2-variant: same replacement as the ambiguous test above.
  const phone = freshPhone();
  const send = stubSend();
  const { job } = await claimedJob({ phone, body: 'Do you have BRUFEN 300MG TABLET?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /Aap ko kaunsi BRUFEN 300MG TABLET product chahiye\?/);
  assert.match(text, /1\. BRUFEN 200 TABLET \(Pack of 100\)/);
  assert.match(text, /2\. BRUFEN 400 TABLET \(Pack of 100\)/);
  assert.match(text, /Barah-e-karam option ka number bhejein\./);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].match_decision, 'unsafe_match');
  assert.equal(logs[0].selected_product_id, null);
  assert.ok(await selectionRow(phone), 'the list persists a pending selection');
});

test('strip request is never converted: "5 strips" answers general availability, no strip math', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: '5 strips PANADOL TABLET 500MG chahiye' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  // No quantity claim is made for strips (no strip_size in the catalogue).
  assert.doesNotMatch(send.calls[0].message, /5 strips/i);
  assert.match(send.calls[0].message, /PANADOL TABLET 500MG dastiyab hai/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].requested_quantity, null);
});

test('unmatched: unknown product -> clarification, no send of a guess', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have Zzzquill Max Forte?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.match(send.calls[0].message, /nahi mila/i);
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
  assert.match(send.calls[0].message, /stock check nahi kar sakte/i);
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
  assert.match(send.calls[0].message, /qeemat maloom karne/i);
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

// ---------------------------------------------------------------------------
// Phase B2.2-variant — numbered product-variant selection
// ---------------------------------------------------------------------------
// The Novidat list order below is the matcher's ORDER BY name on the
// SEEDED names (single-spaced): 'NOVIDAT 200MG...' sorts before
// 'NOVIDAT INJECTION...' ('2' < 'I'), which sorts before the
// suspensions. On the real DB the stored names are double-spaced, so
// the suspensions sort first there — the engine never reorders; the
// list always follows the DB's own ORDER BY name.

test('(B2.2) list content: "Novidat chahiye" sends the exact 6-row numbered list, no IDs/prices/stock', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Novidat chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  const text = r.send.calls[0].message;
  assert.equal(text,
    'Aap ko kaunsi NOVIDAT product chahiye?\n\n' +
    '1. NOVIDAT 200MG INJECTION 100ML\n' +
    '2. NOVIDAT INJECTION DS 400MG\n' +
    '3. NOVIDAT SUSPENTION 125 5ML60ML\n' +
    '4. NOVIDAT SUSPENTION 250 5ML60ML\n' +
    '5. NOVIDAT TABLET 250MG (Pack of 10)\n' +
    '6. NOVIDAT TABLET 500MG (Pack of 10)\n\n' +
    'Barah-e-karam option ka number bhejein.');
  assert.doesNotMatch(text, /Rs \d/, 'no price in a list');
  assert.doesNotMatch(text, /\b\d{5,}\b/, 'no internal IDs in a list');
  assert.equal(r.logs[0].intent, 'selection_list');
  assert.equal(r.logs[0].match_decision, 'ambiguous');
  assert.equal(r.logs[0].selected_product_id, null);
  const row = await selectionRow(phone);
  assert.ok(row, 'the list persists a pending selection');
  assert.equal(row.status, 'pending');
  assert.equal(row.inquiry, 'novidat chahiye');
  assert.equal(row.matched_query, 'novidat');
  assert.equal(row.total_candidates, 6);
  assert.deepEqual(selectionIds(row), JSON.parse(r.logs[0].candidate_product_ids).slice(0, 10));
  assert.ok(Number(row.list_message_id) > 0, 'the sent list message is correlated');
  assert.equal(Number(row.expires_at) - Number(row.listed_at), 900, 'fixed 15-minute TTL');
  // Listing options never sets the B1 context.
  assert.equal(await contextRow(phone), null, 'a list must not establish follow-up context');
});

test('(B2.2) exact selection: "2" resolves to the STORED id, answers, consumes the row, sets context', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const rowBefore = await selectionRow(phone);
  const expectedId = selectionIds(rowBefore)[1];
  const r = await ask(phone, '2');
  assert.equal(r.res.decision, 'answered');
  assert.equal(r.send.calls.length, 1);
  const text = r.send.calls[0].message;
  assert.match(text, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
  assert.match(text, /Rs 1,500\.00 per unit/);
  assert.equal(r.logs[0].intent, 'selection_resolved');
  assert.equal(r.logs[0].matching_method, 'selection');
  assert.equal(r.logs[0].match_decision, 'selection');
  assert.equal(Number(r.logs[0].selected_product_id), Number(expectedId));
  assert.equal(await selectionRow(phone), null, 'the claim DELETES the row (override A)');
  const ctx = await contextRow(phone);
  assert.ok(ctx, 'a successful selection sets the B1 context');
  assert.equal(Number(ctx.product_id), Number(expectedId));
});

test('(B2.2) no fresh search on selection: a throwing matcher still answers "2"', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const send = stubSend();
  const { job } = await claimedJob({ phone, body: '2' });
  const res = await engine.processAutomationJob(pool, job, {
    sendFn: send.fn,
    matchFn: async () => { throw new Error('matcher must never run for a bare number'); },
  });
  assert.equal(res.decision, 'answered');
  assert.match(send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2) invalid number re-shows the SAME list, same expiry, then "2" still resolves', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Novidat chahiye');
  const rowBefore = await selectionRow(phone);
  const r = await ask(phone, '9');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  assert.equal(r.send.calls[0].message, first.send.calls[0].message.replace(
    'Aap ko kaunsi NOVIDAT product chahiye?',
    "Ye option number list mein mojood nahi hai. Barah-e-karam list mein se sahi number bhejein.\n\nAap ko kaunsi NOVIDAT product chahiye?",
  ));
  assert.equal(r.logs[0].intent, 'selection_invalid');
  const rowAfter = await selectionRow(phone);
  assert.ok(rowAfter, 'an invalid number must not consume the selection');
  assert.equal(Number(rowAfter.expires_at), Number(rowBefore.expires_at), 're-show must NOT extend the fixed TTL');
  assert.deepEqual(selectionIds(rowAfter), selectionIds(rowBefore));
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2) fixed TTL: a shortened window is honoured by the re-show, then the number expires', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const short = Math.floor(Date.now() / 1000) + 60;
  await pool.query('UPDATE whatsapp_pending_selections SET expires_at = ? WHERE phone = ?', [short, phone]);
  const r = await ask(phone, '9');
  assert.equal(r.res.decision, 'clarified');
  assert.match(r.send.calls[0].message, /Ye option number list mein mojood nahi hai/);
  const row = await selectionRow(phone);
  assert.equal(Number(row.expires_at), short, 're-show must not move the expiry');
  await pool.query('UPDATE whatsapp_pending_selections SET expires_at = ? WHERE phone = ?', [Math.floor(Date.now() / 1000) - 10, phone]);
  const late = await ask(phone, '2');
  assert.equal(late.res.decision, 'clarified');
  assert.match(late.send.calls[0].message, /Aap ki selection ka waqt khatam ho gaya hai\. Barah-e-karam product ka naam dobara bhejein\./);
  assert.equal(late.logs[0].intent, 'selection_expired');
  assert.equal(late.logs[0].selected_product_id, null);
});

test('(B2.2) new inquiry supersedes: "Panadol 500mg" answers and the old list is gone', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  assert.ok(await selectionRow(phone));
  const r = await ask(phone, 'Panadol 500mg');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send.calls[0].message, /PANADOL TABLET 500MG dastiyab hai/);
  assert.equal(await selectionRow(phone), null, 'the new inquiry supersedes the pending list');
  assert.equal(Number(r.logs[0].selected_product_id), Number(panadolId));
});

test('(B2.2) "Actually Novidat syrup" supersedes the Panadol list with a new Novidat list', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol chahiye');
  const before = await selectionRow(phone);
  assert.equal(before.inquiry, 'panadol chahiye');
  const r = await ask(phone, 'Actually Novidat syrup');
  assert.equal(r.res.decision, 'clarified');
  assert.match(r.send.calls[0].message, /Aap ko kaunsi NOVIDAT SYRUP product chahiye\?/);
  assert.match(r.send.calls[0].message, /1\. NOVIDAT 200MG INJECTION 100ML/);
  assert.match(r.send.calls[0].message, /6\. NOVIDAT TABLET 500MG \(Pack of 10\)/);
  const after = await selectionRow(phone);
  assert.equal(after.inquiry, 'actually novidat syrup');
  assert.equal(after.total_candidates, 6);
  assert.notDeepEqual(selectionIds(after), selectionIds(before));
});

test('(B2.2) new ambiguous inquiry replaces the list: Panadol list supersedes Novidat', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const r = await ask(phone, 'Panadol chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.match(r.send.calls[0].message, /Aap ko kaunsi PANADOL product chahiye\?/);
  assert.match(r.send.calls[0].message, /1\. PANADOL TABLET 500MG \(Pack of 200\)/);
  assert.match(r.send.calls[0].message, /2\. PANADOL TABLET CF \(Pack of 100\)/);
  const row = await selectionRow(phone);
  assert.equal(row.inquiry, 'panadol chahiye');
  assert.equal(row.total_candidates, 2);
});

test('(B2.2) two customers are isolated: each resolves only their own list', async () => {
  const phoneA = freshPhone();
  const phoneB = freshPhone();
  await ask(phoneA, 'Novidat chahiye');
  await ask(phoneB, 'Panadol chahiye');
  const rowA = await selectionRow(phoneA);
  const expectedA = selectionIds(rowA)[1];
  const rowB = await selectionRow(phoneB);
  const expectedB = selectionIds(rowB)[0];
  const a = await ask(phoneA, '2');
  const b = await ask(phoneB, '1');
  assert.equal(a.res.decision, 'answered');
  assert.match(a.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
  assert.equal(b.res.decision, 'answered');
  assert.match(b.send.calls[0].message, /PANADOL TABLET 500MG dastiyab hai/);
  assert.equal(Number(a.logs[0].selected_product_id), Number(expectedA));
  assert.equal(Number(b.logs[0].selected_product_id), Number(expectedB));
  assert.equal(await selectionRow(phoneA), null);
  assert.equal(await selectionRow(phoneB), null);
});

test('(B2.2) follow-ups keep working with a pending selection and never consume it', async () => {
  const phone = freshPhone();
  const identified = await ask(phone, 'Panadol 500mg');
  assert.equal(identified.res.decision, 'answered');
  await ask(phone, 'Novidat chahiye');
  assert.ok(await selectionRow(phone), 'the list is pending');
  // "2 packs" is a follow-up about the CONTEXT product (Panadol), not a selection.
  const follow = await ask(phone, '2 packs');
  assert.equal(follow.res.decision, 'answered');
  assert.match(follow.send.calls[0].message, /PANADOL TABLET 500MG dastiyab hai/);
  assert.match(follow.send.calls[0].message, /2 pack \(400 units\)/);
  assert.match(follow.send.calls[0].message, /Rs 1,525\.84/);
  assert.ok(await selectionRow(phone), 'a follow-up must not consume the pending selection');
  const ctx = await contextRow(phone);
  assert.equal(Number(ctx.product_id), Number(panadolId), 'the context product is unchanged by the list');
  // And the pending selection still resolves afterwards.
  const resolved = await ask(phone, '2');
  assert.equal(resolved.res.decision, 'answered');
  assert.match(resolved.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
  assert.equal(Number((await contextRow(phone)).product_id), Number(resolved.logs[0].selected_product_id));
});

test('(B2.2) original quantity survives selection: "Novidat tablet 2 packs" -> "2" prices 2 packs', async () => {
  const phone = freshPhone();
  const list = await ask(phone, 'Novidat tablet 2 packs');
  assert.equal(list.res.decision, 'clarified');
  assert.match(list.send.calls[0].message, /1\. NOVIDAT TABLET 250MG \(Pack of 10\)/);
  assert.match(list.send.calls[0].message, /2\. NOVIDAT TABLET 500MG \(Pack of 10\)/);
  const row = await selectionRow(phone);
  assert.equal(row.requested_quantity, 2);
  assert.equal(row.requested_unit, 'pack');
  assert.equal(row.requested_unit_word, 'packs');
  const r = await ask(phone, '2');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send.calls[0].message, /NOVIDAT TABLET 500MG dastiyab hai/);
  assert.match(r.send.calls[0].message, /2 pack \(20 units\)/);
  assert.match(r.send.calls[0].message, /Rs 1,000\.00/);
  assert.equal(Number(r.logs[0].requested_quantity), 20);
  assert.equal(Number(r.logs[0].requested_packs), 2);
});

test('(B2.2) FEFO pricing after selection is unchanged: split batches total Rs 2,200.00', async () => {
  const phone = freshPhone();
  const list = await ask(phone, 'selfefo 2 packs');
  assert.equal(list.res.decision, 'clarified');
  assert.match(list.send.calls[0].message, /1\. SELFEFO 100MG TABLET \(Pack of 100\)/);
  assert.match(list.send.calls[0].message, /2\. SELFEFO 200MG TABLET \(Pack of 100\)/);
  const r = await ask(phone, '1');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send.calls[0].message, /SELFEFO 100MG TABLET dastiyab hai/);
  assert.match(r.send.calls[0].message, /Rs 10\.00 per unit pehle 100 units ke liye, Rs 12\.00 per unit agle 100 units ke liye/);
  assert.match(r.send.calls[0].message, /Rs 2,200\.00/);
  assert.equal(r.logs[0].price_source, 'fefo_split');
});

test('(B2.2) stock is revalidated at selection: drained variant answers out of stock', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const row = await selectionRow(phone);
  const targetId = selectionIds(row)[1];
  try {
    await pool.query('UPDATE products SET quantity = 0 WHERE id = ?', [targetId]);
    const r = await ask(phone, '2');
    assert.equal(r.res.decision, 'answered');
    assert.match(r.send.calls[0].message, /NOVIDAT INJECTION DS 400MG filhal mojood nahi hai/);
    assert.equal(await selectionRow(phone), null, 'the selection is consumed even when the answer is out of stock');
  } finally {
    await pool.query('UPDATE products SET quantity = 40 WHERE id = ?', [targetId]);
  }
});

test('(B2.2) price is revalidated at selection: changed unit price is quoted', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const row = await selectionRow(phone);
  const targetId = selectionIds(row)[1];
  try {
    await pool.query('UPDATE products SET unit_sale_price = 999 WHERE id = ?', [targetId]);
    const r = await ask(phone, '2');
    assert.equal(r.res.decision, 'answered');
    assert.match(r.send.calls[0].message, /Rs 999\.00 per unit/);
    assert.doesNotMatch(r.send.calls[0].message, /Rs 1,500\.00/);
  } finally {
    await pool.query('UPDATE products SET unit_sale_price = 1500 WHERE id = ?', [targetId]);
  }
});

test('(B2.2) deleted product between list and selection asks for the name again', async () => {
  const phone = freshPhone();
  const list = await ask(phone, 'test delete sel');
  assert.equal(list.res.decision, 'clarified');
  assert.match(list.send.calls[0].message, /1\. TEST DELETE SEL SYRUP/);
  assert.match(list.send.calls[0].message, /2\. TEST DELETE SEL TABLET \(Pack of 10\)/);
  const row = await selectionRow(phone);
  const targetId = selectionIds(row)[0];
  try {
    await pool.query('DELETE FROM products WHERE id = ?', [targetId]);
    const r = await ask(phone, '1');
    assert.equal(r.res.decision, 'clarified');
    assert.match(r.send.calls[0].message, /kaunsi product chahiye/i);
    assert.equal(r.logs[0].selected_product_id, null);
    assert.equal(await selectionRow(phone), null, 'the deleted-product selection is consumed, never stuck');
  } finally {
    // The deleted row is a test-only product; re-seed it so later tests
    // (none depend on it) and the file's own seeds stay consistent.
    await pool.query(
      'INSERT INTO products (id, product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, whole_sale_pack_price, category_id, brand_id, barcode) VALUES (?, ?, ?, 1, 20, 200, 200, NULL, ?, ?, ?)',
      [targetId, `B22-DEL-SYP`, 'TEST DELETE SEL SYRUP', testCategoryId, testBrandId, 'B22-DEL-SYP'],
    );
  }
});

test('(B2.2) out-of-stock variant stays listed and selectable, answers out of stock', async () => {
  const phone = freshPhone();
  const targetId = novidatIds[5]; // NOVIDAT TABLET 500MG (option 6)
  try {
    await pool.query('UPDATE products SET quantity = 0 WHERE id = ?', [targetId]);
    const list = await ask(phone, 'Novidat chahiye');
    assert.match(list.send.calls[0].message, /6\. NOVIDAT TABLET 500MG \(Pack of 10\)/);
    const r = await ask(phone, '6');
    assert.equal(r.res.decision, 'answered');
    assert.match(r.send.calls[0].message, /NOVIDAT TABLET 500MG filhal mojood nahi hai/);
  } finally {
    await pool.query('UPDATE products SET quantity = 300 WHERE id = ?', [targetId]);
  }
});

test('(B2.2) overflow: 12 candidates show 10 + overflow line; 11 is invalid, 10 resolves', async () => {
  const phone = freshPhone();
  const list = await ask(phone, 'testsel');
  assert.equal(list.res.decision, 'clarified');
  const text = list.send.calls[0].message;
  assert.match(text, /Aap ko kaunsi TESTSEL product chahiye\?/);
  const numbered = text.split('\n').filter((l) => /^\d+\. /.test(l));
  assert.equal(numbered.length, 10, 'exactly 10 options are shown');
  assert.match(text, /12 mein se 10 products dikhaye gaye hain\. Barah-e-karam apni required strength ya form batayein\./);
  const row = await selectionRow(phone);
  assert.equal(selectionIds(row).length, 10, 'only the shown IDs are stored');
  assert.equal(row.total_candidates, 12);
  const invalid = await ask(phone, '11');
  assert.equal(invalid.res.decision, 'clarified');
  assert.match(invalid.send.calls[0].message, /Ye option number list mein mojood nahi hai/);
  assert.ok(await selectionRow(phone), 'an out-of-range number never consumes the selection');
  const tenthId = selectionIds(await selectionRow(phone))[9];
  const ok = await ask(phone, '10');
  assert.equal(ok.res.decision, 'answered');
  assert.equal(Number(ok.logs[0].selected_product_id), Number(tenthId));
});

test('(B2.2) duplicate names stay separate options: "2" resolves to the second stored id', async () => {
  const phone = freshPhone();
  const list = await ask(phone, 'test duplicate');
  assert.equal(list.res.decision, 'clarified');
  assert.match(list.send.calls[0].message, /1\. TEST DUPLICATE TABLET \(Pack of 10\)/);
  assert.match(list.send.calls[0].message, /2\. TEST DUPLICATE TABLET \(Pack of 10\)/);
  const row = await selectionRow(phone);
  const secondId = selectionIds(row)[1];
  assert.notEqual(Number(secondId), Number(selectionIds(row)[0]));
  const r = await ask(phone, '2');
  assert.equal(r.res.decision, 'answered');
  assert.equal(Number(r.logs[0].selected_product_id), Number(secondId));
});

test('(B2.2) definitive list-send failure cancels the selection (nothing was delivered)', async () => {
  const phone = freshPhone();
  const send = stubSend({ fail: 'not_connected' });
  const { job } = await claimedJob({ phone, body: 'Novidat chahiye' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, false);
  assert.equal(res.decision, 'error');
  assert.equal(send.calls.length, 1, 'the send was attempted once');
  assert.equal(await selectionRow(phone), null, 'a list that definitely did not send must not leave a question');
});

test('(B2.2) uncertain list send keeps the bounded selection: a later "2" still resolves', async () => {
  const phone = freshPhone();
  const failing = stubSend({ throwErr: 'sidecar exploded' });
  const { job } = await claimedJob({ phone, body: 'Novidat chahiye' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: failing.fn });
  assert.equal(res.decision, 'uncertain');
  const row = await selectionRow(phone);
  assert.ok(row, 'uncertain delivery never blindly retries — the bounded selection stays');
  assert.equal(row.status, 'pending');
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2) store failure falls back to the plain clarification, never an unanswerable list', async () => {
  const phone = freshPhone();
  const send = stubSend();
  const { job } = await claimedJob({ phone, body: 'Novidat chahiye' });
  const failingPool = {
    ...pool,
    query: async (sql, params) => {
      if (typeof sql === 'string' && sql.includes('INSERT INTO whatsapp_pending_selections')) {
        throw new Error('fake selection-store failure');
      }
      return pool.query(sql, params);
    },
  };
  const res = await engine.processAutomationJob(failingPool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.match(send.calls[0].message, /aik se zyada products/i, 'the old clarification is the fallback');
  assert.doesNotMatch(send.calls[0].message, /Barah-e-karam option ka number bhejein/, 'no list the customer cannot answer');
  assert.equal(await selectionRow(phone), null);
});

test('(B2.2) staff takeover cancels the selection; resume + later "2" is a fresh clarification', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  assert.ok(await selectionRow(phone));
  // The contact row is normally created by the webhook/route layer;
  // the test harness only inserts messages, so create it the same way.
  await pool.query('INSERT IGNORE INTO whatsapp_contacts (shop_id, phone, display_name) VALUES (1, ?, NULL)', [phone]);
  // A manual staff reply lands after the list (same-second timestamp).
  await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, 'ENG-STAFF-B22-1', ?, ?, 'outbound', 'text', 'Yes, available.', ?, 'sent', 'live')",
    [`${phone}@s.whatsapp.net`, phone, 1700000000],
  );
  const taken = await ask(phone, '2');
  assert.equal(taken.res.decision, 'handed_over');
  assert.equal(taken.send.calls.length, 0, 'no automated reply after staff takeover');
  assert.equal(await selectionRow(phone), null, 'the takeover clears the pending selection');
  const pausedRows = await q('SELECT automation_paused FROM whatsapp_contacts WHERE phone = ?', [phone]);
  assert.equal(Number(pausedRows[0].automation_paused), 1, 'the conversation is paused');
  // Explicit resume: the selection is gone for good. The later message
  // carries a later timestamp than the staff reply (as in production);
  // the default test timestamp would re-trigger the takeover check.
  await setPaused(phone, false);
  const laterSend = stubSend();
  const { job: laterJob } = await claimedJob({ phone, body: '2', ts: 1700000001 });
  const laterRes = await engine.processAutomationJob(pool, laterJob, { sendFn: laterSend.fn });
  assert.equal(laterRes.decision, 'clarified');
  assert.match(laterSend.calls[0].message, /kitne packs chahiye/i, 'a bare number with no selection is the old clarification');
  assert.equal(await selectionRow(phone), null);
});

test('(B2.2) second "2" after a resolved selection is NOT another selection (consume-on-claim)', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const first = await ask(phone, '2');
  assert.equal(first.res.decision, 'answered');
  assert.equal(first.logs[0].intent, 'selection_resolved');
  // The customer answers "2" again — e.g. to a quantity question. The
  // selection is consumed, so this falls through to the normal
  // pipeline (ambiguous-quantity clarification), never a second pick.
  const second = await ask(phone, '2');
  assert.equal(second.res.decision, 'clarified');
  assert.equal(second.logs[0].intent, 'follow_up_ambiguous');
  assert.match(second.send.calls[0].message, /kitne packs chahiye/i);
  assert.equal(second.logs[0].selected_product_id, null);
});

test('(B2.2) one selection, two "2" jobs: exactly one answer, the other clarifies', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const first = await claimedJob({ phone, body: '2' });
  const second = await claimedJob({ phone, body: '2' });
  // Sequential processing (the dispatch lock serialises sends; the
  // atomic claim itself is proven under true concurrency in the store
  // tests). Exactly one job may resolve the selection.
  const send1 = stubSend();
  const res1 = await engine.processAutomationJob(pool, first.job, { sendFn: send1.fn });
  const send2 = stubSend();
  const res2 = await engine.processAutomationJob(pool, second.job, { sendFn: send2.fn });
  const decisions = [res1.decision, res2.decision].sort();
  assert.deepEqual(decisions, ['answered', 'clarified']);
  const answered = res1.decision === 'answered' ? { send: send1, job: first.job } : { send: send2, job: second.job };
  assert.match(answered.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
  const resolvedLogs = (await logRowsFor(first.job.id)).concat(await logRowsFor(second.job.id))
    .filter((l) => l.intent === 'selection_resolved');
  assert.equal(resolvedLogs.length, 1, 'exactly one selection resolution');
});

test('(B2.2) duplicate inbound provider id enqueues once, sends one list', async () => {
  const phone = freshPhone();
  const msg = await inbound({ phone, body: 'Novidat chahiye' });
  const first = await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const second = await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true, 'a re-delivered inbound is a duplicate, not a second job');
  const rows = await q('SELECT * FROM whatsapp_automation_queue WHERE provider_message_id = ?', [msg.providerId]);
  assert.equal(rows.length, 1);
  const job = await queue.claimNext(pool, 'b22-dup-worker');
  assert.ok(job);
  const send = stubSend();
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.equal(send.calls.length, 1);
});

test('(B2.2) automation OFF: a pending selection is not consumed by a skipped job', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  assert.ok(await selectionRow(phone));
  try {
    await setFlag(0);
    const r = await ask(phone, '2');
    assert.equal(r.res.decision, 'skipped');
    assert.equal(r.send.calls.length, 0);
    assert.ok(await selectionRow(phone), 'a skipped job must not consume the selection');
  } finally {
    await setFlag(1);
  }
});

// ---------------------------------------------------------------------------
// B2.2-variant Final Corrective Pass (2026-12-09)
// ---------------------------------------------------------------------------

test('(B2.2-corrective) rate-limit rejection releases the selection: it survives and still resolves', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before, 'the list must be stored first');
  // The list send consumed 1 of the 10 hourly attempts; seed 9 more
  // so the "2" job's pre-send gate denies it (total 10).
  const nowTs = queue.formatTs(new Date());
  for (let i = 0; i < 9; i += 1) {
    await pool.query(
      'INSERT INTO whatsapp_automation_rate_attempts (shop_id, phone, attempted_at, queue_job_id, provider_message_id) VALUES (1, ?, ?, NULL, NULL)',
      [phone, nowTs],
    );
  }
  const limited = await ask(phone, '2');
  assert.equal(limited.res.decision, 'skipped');
  assert.equal(limited.logs[0].error_code, 'rate_limited');
  assert.equal(limited.send.calls.length, 0, 'a rate-limited job never sends');
  const after = await selectionRow(phone);
  assert.ok(after, 'a temporary gate rejection must NOT lose the selection');
  assert.equal(after.status, 'pending', 'the reservation is released back to pending');
  assert.equal(after.listed_at, before.listed_at, 'release never moves the origin');
  assert.equal(after.expires_at, before.expires_at, 'release never moves the expiry');
  assert.deepEqual(selectionIds(after), selectionIds(before), 'release keeps the exact product IDs');
  // Clear the seeded attempts (the list's own attempt stays, still
  // under the limit) and the same "2" resolves normally.
  await pool.query('DELETE FROM whatsapp_automation_rate_attempts WHERE phone = ? AND queue_job_id IS NULL', [phone]);
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
  assert.equal(await selectionRow(phone), null, 'the resolved selection is consumed at dispatch');
});

test('(B2.2-corrective) "thank you" and "hello" do NOT supersede the pending list', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before);
  // Both words parse to a non-empty productText ("thank", "hello") —
  // the old pre-match hook deleted the selection for them. The
  // post-match hook must not: they match nothing. B2.2-RU: "hello" is
  // a greeting-only message, so it gets the greeting reply instead
  // of the not-found reply. Phase 2 (§17): "thank you" is now a
  // thanks message, so it gets the thanks reply instead of the
  // not-found reply — the point that survives is the same: the
  // pending selection is untouched either way.
  const thanks = await ask(phone, 'thank you');
  assert.equal(thanks.res.decision, 'clarified');
  assert.equal(thanks.send.calls[0].message, 'Ji, khushi hui madad karke! Agar mazeed kisi cheez ki zaroorat ho to bata dein.');
  assert.equal(thanks.logs[0].intent, 'thanks');
  const kept1 = await selectionRow(phone);
  assert.ok(kept1, '"thank you" must not destroy the pending selection');
  assert.deepEqual(selectionIds(kept1), selectionIds(before));
  assert.equal(kept1.expires_at, before.expires_at, 'an unmatched message never moves the expiry');
  const hello = await ask(phone, 'hello');
  assert.equal(hello.res.decision, 'clarified');
  assert.match(hello.send.calls[0].message, /Wa alaikum assalam! Aap ko kaunsi product chahiye\?/);
  assert.ok(await selectionRow(phone), '"hello" must not destroy the pending selection either');
  // And the selection still resolves afterwards.
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2-corrective) reprocessing the same list job reuses the row: same expiry, no second list', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Novidat chahiye');
  assert.equal(first.res.decision, 'clarified');
  assert.equal(first.send.calls.length, 1, 'the first run sends the list once');
  const before = await selectionRow(phone);
  assert.ok(before);
  // Simulate crash / lease recovery: the same job object is processed
  // again (the job already completed in run 1, but the engine does not
  // check job status — the recovery path re-enters the same code).
  const send2 = stubSend();
  const res2 = await engine.processAutomationJob(pool, first.job, { sendFn: send2.fn });
  assert.equal(res2.decision, 'clarified');
  assert.equal(send2.calls.length, 0, 'reprocessing must never re-send the list');
  const after = await selectionRow(phone);
  assert.ok(after, 'the row survives reprocessing');
  assert.equal(after.listed_at, before.listed_at, 'reprocessing preserves the original origin');
  assert.equal(after.expires_at, before.expires_at, 'reprocessing preserves the original expiry');
  assert.deepEqual(selectionIds(after), selectionIds(before), 'reprocessing preserves the exact product ID order');
  assert.deepEqual(after.display_lines, before.display_lines, 'reprocessing preserves the exact displayed lines');
  assert.equal(after.status, 'pending');
  // The selection still resolves afterwards (the row was reused, not consumed).
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2-corrective) uncertain answer send consumes the selection and never duplicates', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  assert.ok(await selectionRow(phone));
  // The send throws (ambiguous): the message may have gone out, so
  // the selection is consumed at dispatch and the job is uncertain —
  // never retried, never re-sent.
  const failing = await ask(phone, '2', { throwErr: 'sidecar exploded' });
  assert.equal(failing.res.decision, 'uncertain');
  assert.equal(failing.send.calls.length, 1, 'exactly one send attempt, never a second');
  assert.equal(await selectionRow(phone), null, 'an uncertain send still consumes the selection — no stuck row, no re-pick');
  // A repeat "2" is a fresh clarification, never a second answer.
  const again = await ask(phone, '2');
  assert.equal(again.res.decision, 'clarified');
  assert.match(again.send.calls[0].message, /kitne packs chahiye/i);
  assert.equal(again.logs[0].selected_product_id, null);
  assert.doesNotMatch(again.send.calls[0].message, /dastiyab hai/);
});

test('(B2.2-corrective) expiry origin: the 15 minutes begin at row creation, immediately before the send', async () => {
  const phone = freshPhone();
  const beforeMs = Date.now();
  const list = await ask(phone, 'Novidat chahiye');
  const afterMs = Date.now();
  assert.equal(list.res.decision, 'clarified');
  const row = await selectionRow(phone);
  assert.ok(row);
  assert.equal(row.expires_at - row.listed_at, 900, 'fixed 15-minute window');
  // listed_at is the row-creation epoch, taken immediately before the
  // send (createSelection, then sendReply one await later): it must
  // fall inside this ask() call, not at some earlier or later time.
  assert.ok(row.listed_at * 1000 >= beforeMs - 1000, 'listed_at is not before the inquiry');
  assert.ok(row.listed_at * 1000 <= afterMs + 1000, 'listed_at is not after the send finished');
});

test('(B2.2) narcotic variant selection behaves like a fresh identification (no gate yet)', async () => {
  const phone = freshPhone();
  const list = await ask(phone, 'test narcotic');
  assert.equal(list.res.decision, 'clarified');
  assert.match(list.send.calls[0].message, /1\. TEST NARCOTIC A TABLET \(Pack of 10\)/);
  assert.match(list.send.calls[0].message, /2\. TEST NARCOTIC B TABLET \(Pack of 10\)/);
  const r = await ask(phone, '1');
  assert.equal(r.res.decision, 'answered');
  assert.equal(Number(r.logs[0].selected_product_id), Number(narcoticAId));
  assert.match(r.send.calls[0].message, /TEST NARCOTIC A TABLET dastiyab hai/);
});

// WhatsApp B2.2-strength — strength-aware variant resolution tests.
//
// Malik's live Getformin transcript (2026-12-09 ~13:03 PKT): the list
// was offered, but "2/500mg" got a not-found reply and "Getformin
// 2/500mg" re-asked — the matcher did not narrow by the strength
// token, and a strength-only reply was never resolved against the
// pending selection. These tests run the exact transcript end to end
// on real-catalogue-style fixtures and a disposable SQLite DB, with a
// stubbed sendFn. No real messages are ever sent.
//
// Fixture note: GETFORMIN TABLET 1MG/500MG (pack 30, unit Rs 15.00 —
// 1 pack Rs 450.00), GETFORMIN TABLET 2MG/500MG (pack 30, unit
// Rs 23.00 — 1 pack Rs 690.00), verified against the real test DB
// (ids 307/308). The stored pack prices are seeded on purpose — they
// must never be quoted.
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
const TEST_RUN = `wa-strength-${process.pid}`;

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

// Phase A DDL — same as whatsapp-automation.test.mjs (kept identical
// to Worker A's migration), so these tests are self-sufficient on a
// scratch DB; the B1/B2.2 tables come from migrate itself.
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

let getformin1Id;
let getformin2Id;
let brufen400Id;
let brufen200Id;
let panadolId;
let panadolCfId;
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

async function insertProduct({ name, packSize, quantity, packPrice, unitPrice, barcode }) {
  const [res] = await pool.query(
    'INSERT INTO products (product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, whole_sale_pack_price, category_id, brand_id, barcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [`T-${name.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, name, packSize, quantity, packPrice, unitPrice, null, testCategoryId, testBrandId, barcode],
  );
  return res.insertId;
}

async function inbound({ phone = freshPhone(), body, ts = 1700000000, source = 'live', remoteJid = null, direction = 'inbound', messageType = 'text', providerId = null }) {
  msgSeq += 1;
  const pid = providerId || `ST-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'received', ?)",
    [pid, remoteJid || `${phone}@s.whatsapp.net`, phone, direction, messageType, body, ts, source],
  );
  return { id: res.insertId, providerId: pid };
}

async function claimedJob({ phone = freshPhone(), body, ts, ...rest }) {
  const msg = await inbound({ phone, body, ts, ...rest });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'strength-test-worker');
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

async function logRowsFor(jobId) {
  return q('SELECT * FROM whatsapp_automation_log WHERE queue_job_id = ? ORDER BY id ASC', [jobId]);
}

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

async function listFor(phone, body = 'Getformin pari hai?') {
  const first = await ask(phone, body);
  assert.equal(first.res.decision, 'clarified', 'the list must be offered first');
  assert.equal(first.logs[0].intent, 'selection_list');
  const row = await selectionRow(phone);
  assert.ok(row, 'the list must be stored first');
  return { first, row };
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
  const flagRows = await q('SELECT whatsapp_automation_enabled FROM settings WHERE id = 1');
  assert.equal(Number(flagRows[0].whatsapp_automation_enabled), 0, 'global flag must default to 0 on a fresh DB');
  await setFlag(1);

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Strength Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Strength Test Brand')");
  testBrandId = brandRes.insertId;
  // Real-catalogue style names and prices (verified against the live
  // test DB: 307/308, pack 30, units 15.00 / 23.00).
  getformin1Id = await insertProduct({ name: 'GETFORMIN TABLET 1MG/500MG', packSize: 30, quantity: 60, packPrice: 450, unitPrice: 15, barcode: 'ST-GET-1' });
  getformin2Id = await insertProduct({ name: 'GETFORMIN TABLET 2MG/500MG', packSize: 30, quantity: 60, packPrice: 690, unitPrice: 23, barcode: 'ST-GET-2' });
  brufen400Id = await insertProduct({ name: 'BRUFEN 400MG TAB', packSize: 100, quantity: 500, packPrice: 800, unitPrice: 8, barcode: 'ST-BRU-400' });
  brufen200Id = await insertProduct({ name: 'BRUFEN 200MG TAB', packSize: 100, quantity: 300, packPrice: 450, unitPrice: 4.5, barcode: 'ST-BRU-200' });
  panadolId = await insertProduct({ name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 6773, packPrice: 762.92, unitPrice: 3.81, barcode: 'ST-PAN-500' });
  panadolCfId = await insertProduct({ name: 'PANADOL TABLET CF', packSize: 100, quantity: 100, packPrice: 1000, unitPrice: 10, barcode: 'ST-PAN-CF' });
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// 1. Malik's live transcript, end to end
// ---------------------------------------------------------------------------

test('(B2.2-strength) live transcript: list, then "2/500mg" resolves the 2MG/500MG variant', async () => {
  const phone = freshPhone();
  const { first } = await listFor(phone);
  assert.match(
    first.send.calls[0].message,
    /Aap ko kaunsi GETFORMIN product chahiye\?\n\n1\. GETFORMIN TABLET 1MG\/500MG \(Pack of 30\)\n2\. GETFORMIN TABLET 2MG\/500MG \(Pack of 30\)\n\nBarah-e-karam option ka number bhejein\./,
  );
  const ctxBefore = await contextRow(phone);
  assert.equal(ctxBefore, null, 'the list never sets context');

  const second = await ask(phone, '2/500mg');
  assert.equal(second.res.decision, 'answered');
  assert.equal(second.logs[0].intent, 'selection_resolved');
  assert.equal(second.logs[0].matching_method, 'selection');
  assert.equal(second.logs[0].match_decision, 'selection');
  assert.equal(second.logs[0].selected_product_id, getformin2Id);
  assert.match(
    second.send.calls[0].message,
    /Ji, GETFORMIN TABLET 2MG\/500MG dastiyab hai\. Hamare paas 2 pack \(60 units\) mojood hain\. Qeemat: Rs 23\.00 per unit\./,
  );
  assert.equal(await selectionRow(phone), null, 'the resolved selection is consumed at dispatch');
  const ctx = await contextRow(phone);
  assert.ok(ctx, 'context is set after the strength resolution');
  assert.equal(ctx.product_id, getformin2Id);

  // The rest of Malik's transcript, now answered instead of re-asked.
  const third = await ask(phone, 'Getformin 2/500mg');
  assert.equal(third.res.decision, 'answered');
  assert.equal(third.logs[0].selected_product_id, getformin2Id);
  const fourth = await ask(phone, 'Getformin tablet 2/500mg');
  assert.equal(fourth.res.decision, 'answered');
  assert.equal(fourth.logs[0].selected_product_id, getformin2Id);
  // A bare "2" now is a quantity question about the resolved product
  // (override A: the selection is consumed, so it cannot re-pick).
  const fifth = await ask(phone, '2');
  assert.equal(fifth.res.decision, 'clarified');
  assert.equal(fifth.logs[0].intent, 'follow_up_ambiguous');
});

// ---------------------------------------------------------------------------
// 2. Fresh inquiries (Fix 1 — matcher strength narrowing)
// ---------------------------------------------------------------------------

test('(B2.2-strength) fresh "Getformin 2/500mg" answers the 2MG/500MG variant directly', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Getformin 2/500mg');
  assert.equal(r.res.decision, 'answered');
  assert.equal(r.logs[0].match_decision, 'unique_prefix');
  assert.equal(r.logs[0].selected_product_id, getformin2Id);
  assert.match(r.send.calls[0].message, /GETFORMIN TABLET 2MG\/500MG dastiyab hai/);
  assert.match(r.send.calls[0].message, /Rs 23\.00 per unit/);
});

test('(B2.2-strength) fresh "Getformin tablet 2/500mg" and fully-written "2mg/500mg" answer the same variant', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Getformin tablet 2/500mg');
  assert.equal(r.res.decision, 'answered');
  assert.equal(r.logs[0].selected_product_id, getformin2Id);
  const phone2 = freshPhone();
  const r2 = await ask(phone2, 'Getformin 2mg/500mg');
  assert.equal(r2.res.decision, 'answered');
  assert.equal(r2.logs[0].selected_product_id, getformin2Id);
});

test('(B2.2-strength) fresh "Getformin 1/500mg" answers the 1MG/500MG variant', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Getformin 1/500mg');
  assert.equal(r.res.decision, 'answered');
  assert.equal(r.logs[0].selected_product_id, getformin1Id);
  assert.match(r.send.calls[0].message, /GETFORMIN TABLET 1MG\/500MG dastiyab hai/);
  assert.match(r.send.calls[0].message, /Rs 15\.00 per unit/);
});

test('(B2.2-strength) "Getformin 500mg" stays ambiguous — both variants contain 500MG', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Getformin 500mg');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.logs[0].intent, 'selection_list');
  assert.equal(r.logs[0].selected_product_id, null);
  const row = await selectionRow(phone);
  assert.ok(row, 'the shared strength keeps the list');
  assert.deepEqual(selectionIds(row), [getformin1Id, getformin2Id]);
});

// ---------------------------------------------------------------------------
// 3. Strength-only replies against a pending list (Fix 2)
// ---------------------------------------------------------------------------

test('(B2.2-strength) "500mg" with a list pending falls through — the list survives, then "2" still resolves', async () => {
  const phone = freshPhone();
  const { row: before } = await listFor(phone);
  const r = await ask(phone, '500mg');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.logs[0].match_decision, 'unmatched');
  assert.match(r.send.calls[0].message, /humein "500mg" hamare stock mein nahi mila/);
  const after = await selectionRow(phone);
  assert.ok(after, 'a shared strength must not destroy the list');
  assert.deepEqual(selectionIds(after), selectionIds(before));
  assert.equal(after.listed_at, before.listed_at, 'the fall-through never moves the origin');
  assert.equal(after.expires_at, before.expires_at, 'the fall-through never moves the expiry');
  const digit = await ask(phone, '2');
  assert.equal(digit.res.decision, 'answered');
  assert.equal(digit.logs[0].selected_product_id, getformin2Id);
});

test('(B2.2-strength) a non-matching strength ("3/500mg") falls through — the list survives', async () => {
  const phone = freshPhone();
  const { row: before } = await listFor(phone);
  const r = await ask(phone, '3/500mg');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.logs[0].match_decision, 'unmatched');
  const after = await selectionRow(phone);
  assert.ok(after, 'a strength matching no candidate must not destroy the list');
  assert.deepEqual(selectionIds(after), selectionIds(before));
});

test('(B2.2-strength) a strength matching none of a DIFFERENT pending list never guesses', async () => {
  const phone = freshPhone();
  await listFor(phone, 'Panadol chahiye');
  const before = await selectionRow(phone);
  assert.deepEqual(selectionIds(before), [panadolId, panadolCfId]);
  const r = await ask(phone, '2/500mg');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.logs[0].match_decision, 'unmatched');
  const after = await selectionRow(phone);
  assert.ok(after, 'the Panadol list survives a Getformin strength');
  assert.deepEqual(selectionIds(after), selectionIds(before));
  const digit = await ask(phone, '1');
  assert.equal(digit.res.decision, 'answered');
  assert.equal(digit.logs[0].selected_product_id, panadolId);
});

test('(B2.2-strength) a strength reply carries its own quantity: "2/500mg 2 packs" is 2 packs, Rs 1,380.00', async () => {
  const phone = freshPhone();
  await listFor(phone);
  const r = await ask(phone, '2/500mg 2 packs');
  assert.equal(r.res.decision, 'answered');
  assert.equal(r.logs[0].selected_product_id, getformin2Id);
  assert.equal(r.logs[0].requested_quantity, 60, '2 packs x 30 units');
  assert.equal(r.logs[0].requested_packs, 2);
  assert.match(r.send.calls[0].message, /Aap ne 2 pack \(60 units\) manga hai/);
  assert.match(r.send.calls[0].message, /kul Rs 1,380\.00 2 pack ke liye/);
});

test('(B2.2-strength) a strength reply uses the stored quantity when it carries none', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Getformin 2 packs');
  assert.equal(first.res.decision, 'clarified');
  assert.equal(first.logs[0].intent, 'selection_list');
  const stored = await selectionRow(phone);
  assert.equal(stored.requested_quantity, 2, 'the original 2-pack ask is stored on the list');
  const r = await ask(phone, '2/500mg');
  assert.equal(r.res.decision, 'answered');
  assert.equal(r.logs[0].selected_product_id, getformin2Id);
  assert.equal(r.logs[0].requested_quantity, 60, 'the stored 2-pack ask prices the answer');
  assert.match(r.send.calls[0].message, /kul Rs 1,380\.00 2 pack ke liye/);
});

test('(B2.2-strength) a number word never selects: "do" with a list pending clarifies, then "2" resolves', async () => {
  const phone = freshPhone();
  await listFor(phone);
  const r = await ask(phone, 'do');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.logs[0].intent, 'follow_up_ambiguous');
  assert.match(r.send.calls[0].message, /kitne packs chahiye/);
  assert.ok(await selectionRow(phone), 'a number word must not consume the list');
  const digit = await ask(phone, '2');
  assert.equal(digit.res.decision, 'answered');
  assert.equal(digit.logs[0].selected_product_id, getformin2Id);
});

test('(B2.2-strength) a strength reply to an expired list gets the expired reply, not a wrong answer', async () => {
  const phone = freshPhone();
  await listFor(phone);
  await pool.query(
    'UPDATE whatsapp_pending_selections SET expires_at = ? WHERE shop_id = 1 AND phone = ?',
    [Math.floor(Date.now() / 1000) - 10, phone],
  );
  const r = await ask(phone, '2/500mg');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.logs[0].intent, 'selection_expired');
  assert.match(r.send.calls[0].message, /Aap ki selection ka waqt khatam ho gaya hai/);
});

test('(B2.2-strength) rate-limit rejection releases the strength reservation: it survives and still resolves', async () => {
  const phone = freshPhone();
  await listFor(phone);
  const before = await selectionRow(phone);
  assert.ok(before, 'the list must be stored first');
  // The list send consumed 1 of the 10 hourly attempts; seed 9 more
  // so the "2/500mg" job's pre-send gate denies it (total 10).
  const nowTs = queue.formatTs(new Date());
  for (let i = 0; i < 9; i += 1) {
    await pool.query(
      'INSERT INTO whatsapp_automation_rate_attempts (shop_id, phone, attempted_at, queue_job_id, provider_message_id) VALUES (1, ?, ?, NULL, NULL)',
      [phone, nowTs],
    );
  }
  const limited = await ask(phone, '2/500mg');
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
  // under the limit) and the same "2/500mg" resolves normally.
  await pool.query('DELETE FROM whatsapp_automation_rate_attempts WHERE phone = ? AND queue_job_id IS NULL', [phone]);
  const ok = await ask(phone, '2/500mg');
  assert.equal(ok.res.decision, 'answered');
  assert.equal(ok.logs[0].selected_product_id, getformin2Id);
  assert.match(ok.send.calls[0].message, /GETFORMIN TABLET 2MG\/500MG dastiyab hai/);
  assert.equal(await selectionRow(phone), null, 'the resolved selection is consumed at dispatch');
});

test('(B2.2-strength) a fresh strength inquiry supersedes a different pending list', async () => {
  const phone = freshPhone();
  await listFor(phone, 'Panadol chahiye');
  const r = await ask(phone, 'Getformin 2/500mg');
  assert.equal(r.res.decision, 'answered');
  assert.equal(r.logs[0].match_decision, 'unique_prefix');
  assert.equal(r.logs[0].selected_product_id, getformin2Id);
  assert.equal(await selectionRow(phone), null, 'the superseded Panadol list is gone');
});

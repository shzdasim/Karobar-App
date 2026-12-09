// WhatsApp Product Inquiry Automation — corrective pass 2 tests
// (Phase 2.1 Phase A, items 1, 3, 4, 5).
//
// Direct-pool tests (no server boot, no real WhatsApp): the engine runs
// against a scratch SQLite DB (real migrator + seed, so the pass2
// migration files are exercised for real), with a stubbed sendFn. No
// real messages are ever sent. TEST data only.
//
// Determinism note: every concurrency test forces its interleaving via
// injected dependencies that perform the staff/global action
// mid-processing (or via a barrier on the two job promises) — no
// sleeps/timeouts are used to force a race. The one timeout in this
// file is a test-level bound ({ timeout: 15000 }) so a lock failure
// fails the test instead of hanging the suite.
//
// Phones: each test uses a FRESH phone (freshPhone()) so the 10/hour
// rate limit can never leak across tests; only the tests that assert
// on the limit itself share a phone deliberately.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEST_RUN = `wa-auto-pass2-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');
const limits = require('../src/services/whatsappAutomationLimits');
const { formatTs } = queue;
const { parseInquiry, matchProduct } = require('../src/services/whatsappProductMatch');
const { getSellableStock } = require('../src/services/whatsappStock');
const { getRetailPrice } = require('../src/services/whatsappRetailPricing');

let panadolId;
let brufen400TabId;
let brufen400SypId;
let brufen200TabId;
let brufenDoubleSpaceId;
let testCategoryId;
let testBrandId;
let msgSeq = 0;
let phoneSeq = 0;

function freshPhone() {
  phoneSeq += 1;
  return `92310${String(1000000 + phoneSeq)}`;
}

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

async function insertProduct({ name, packSize, quantity, packPrice, unitPrice, barcode }) {
  const [res] = await pool.query(
    'INSERT INTO products (product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, category_id, brand_id, barcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [`P2-${name.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, name, packSize, quantity, packPrice, unitPrice, testCategoryId, testBrandId, barcode],
  );
  return res.insertId;
}

async function inbound({ phone = freshPhone(), body, ts = 1700000000, source = 'live', remoteJid = null, direction = 'inbound', messageType = 'text', providerId = null }) {
  msgSeq += 1;
  const pid = providerId || `P2-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'received', ?)",
    [pid, remoteJid || `${phone}@s.whatsapp.net`, phone, direction, messageType, body, ts, source],
  );
  return { id: res.insertId, providerId: pid, phone };
}

async function claimedJob({ phone = freshPhone(), body, ts, ...rest }) {
  const msg = await inbound({ phone, body, ts, ...rest });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'pass2-test-worker');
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

async function seedAttempts(phone, count, ageMs, now = new Date()) {
  const at = formatTs(new Date(now.getTime() - ageMs));
  for (let i = 0; i < count; i++) {
    await pool.query(
      'INSERT INTO whatsapp_automation_rate_attempts (shop_id, phone, attempted_at) VALUES (1, ?, ?)',
      [phone, at],
    );
  }
}

async function attemptCount(phone) {
  const rows = await q('SELECT COUNT(*) AS n FROM whatsapp_automation_rate_attempts WHERE phone = ?', [phone]);
  return Number(rows[0].n);
}

async function plantStaffRow(phone, inboundTs, providerId) {
  await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'outbound', 'text', 'Yes, available.', ?, 'sent', 'live')",
    [providerId, `${phone}@s.whatsapp.net`, phone, inboundTs + 60],
  );
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  await setFlag(1);

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Pass2 Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Pass2 Test Brand')");
  testBrandId = brandRes.insertId;
  // Values mirror the real catalogue (re-measured 2026-12-09).
  panadolId = await insertProduct({ name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 6773, packPrice: 762.92, unitPrice: 3.8146, barcode: 'P2-PANADOL-500' });
  brufen400TabId = await insertProduct({ name: 'BRUFEN 400 TABLET', packSize: 100, quantity: 500, packPrice: 800, unitPrice: 8, barcode: 'P2-BRU-400-TAB' });
  brufen400SypId = await insertProduct({ name: 'BRUFEN 400MG SYRUP', packSize: 1, quantity: 400, packPrice: 600, unitPrice: 600, barcode: 'P2-BRU-400-SYP' });
  brufen200TabId = await insertProduct({ name: 'BRUFEN 200 TABLET', packSize: 100, quantity: 300, packPrice: 450, unitPrice: 4.5, barcode: 'P2-BRU-200-TAB' });
  // Deliberately double-spaced DB name (the catalogue holds 1,185 such names).
  brufenDoubleSpaceId = await insertProduct({ name: 'BRUFEN  200MG TAB', packSize: 100, quantity: 300, packPrice: 450, unitPrice: 4.5, barcode: 'P2-BRU-200-DS' });
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// Pass2 migration: the real migrator created the two new tables.
// ---------------------------------------------------------------------------

test('pass2 migration: rate-attempts + dispatch-lock tables exist with columns + index', () => {
  const db = new DatabaseSync(SQLITE_PATH);
  try {
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'whatsapp_automation_%'",
    ).all().map((r) => r.name);
    assert.ok(tables.includes('whatsapp_automation_rate_attempts'), 'rate attempts table present');
    assert.ok(tables.includes('whatsapp_automation_dispatch_lock'), 'dispatch lock table present');
    const rateCols = Object.fromEntries(
      db.prepare('SELECT name FROM pragma_table_info(?)').all('whatsapp_automation_rate_attempts').map((c) => [c.name, true]),
    );
    assert.deepEqual(Object.keys(rateCols).sort(), [
      'attempted_at', 'created_at', 'id', 'phone', 'provider_message_id', 'queue_job_id', 'shop_id',
    ]);
    const lockCols = Object.fromEntries(
      db.prepare('SELECT name FROM pragma_table_info(?)').all('whatsapp_automation_dispatch_lock').map((c) => [c.name, true]),
    );
    assert.deepEqual(Object.keys(lockCols).sort(), ['acquired_at', 'created_at', 'phone', 'token']);
    const idx = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'whatsapp_automation_rate_attempts'",
    ).all().map((r) => r.name);
    assert.ok(idx.includes('whatsapp_automation_rate_attempts_phone_at_idx'), 'phone/attempted_at index present');
  } finally {
    db.close();
  }
});

test('pass2 migration: forced re-run is idempotent and preserves rate rows', () => {
  const db = new DatabaseSync(SQLITE_PATH);
  try {
    db.exec("INSERT INTO whatsapp_automation_rate_attempts (phone, attempted_at) VALUES ('923009998888', '2026-12-09 00:00:00')");
  } finally {
    db.close();
  }
  execFileSync('node', ['server/src/migrate.js', '--force'], {
    cwd: REPO_ROOT, env: { ...process.env }, stdio: 'pipe',
  });
  const db2 = new DatabaseSync(SQLITE_PATH);
  try {
    assert.equal(
      db2.prepare('SELECT COUNT(*) AS n FROM whatsapp_automation_rate_attempts WHERE phone = ?').get('923009998888').n,
      1,
      'rate row survives a forced migrate re-run',
    );
    assert.equal(
      db2.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'whatsapp_automation_dispatch_lock'").get().n,
      1,
    );
  } finally {
    db2.close();
  }
});

// ---------------------------------------------------------------------------
// Item 1 — persistent customer reply rate limit (10 / rolling hour).
// ---------------------------------------------------------------------------

test('rate limit: 10 attempts older than the hour are gone -> reserve allowed', async () => {
  const phone = freshPhone();
  const now = new Date();
  await seedAttempts(phone, 10, 61 * 60 * 1000, now);
  const res = await limits.reserveReplyAttempt(pool, phone, null, { now });
  assert.equal(res.allowed, true);
  assert.equal(res.count, 1);
  // The expired rows were deleted by the reserve; only the new one remains.
  assert.equal(await attemptCount(phone), 1);
});

test('rate limit: 10 attempts inside the hour -> reserve denied, nothing inserted', async () => {
  const phone = freshPhone();
  const now = new Date();
  await seedAttempts(phone, 10, 59 * 60 * 1000, now);
  const res = await limits.reserveReplyAttempt(pool, phone, null, { now });
  assert.equal(res.allowed, false);
  assert.equal(res.count, 10);
  assert.equal(await attemptCount(phone), 10, 'a denied reserve inserts nothing');
});

test('rate limit: 5 older-in-window + 5 recent = 10 in the window -> denied', async () => {
  const phone = freshPhone();
  const now = new Date();
  await seedAttempts(phone, 5, 50 * 60 * 1000, now);
  await seedAttempts(phone, 5, 10 * 60 * 1000, now);
  const res = await limits.reserveReplyAttempt(pool, phone, null, { now });
  assert.equal(res.allowed, false);
  assert.equal(await attemptCount(phone), 10);
});

test('rate limit: boundary is inclusive — 10 attempts exactly 60 minutes old still count', async () => {
  const phone = freshPhone();
  const now = new Date('2026-12-09T12:00:00.000Z');
  await seedAttempts(phone, 10, 60 * 60 * 1000, now);
  const res = await limits.reserveReplyAttempt(pool, phone, null, { now });
  assert.equal(res.allowed, false, 'an attempt stamped exactly at the cutoff is still inside the rolling hour');
  assert.equal(await attemptCount(phone), 10);
});

test('rate limit: 10 attempts 60 minutes + 1 second old are outside -> allowed', async () => {
  const phone = freshPhone();
  const now = new Date('2026-12-09T12:00:00.000Z');
  await seedAttempts(phone, 10, 60 * 60 * 1000 + 1000, now);
  const res = await limits.reserveReplyAttempt(pool, phone, null, { now });
  assert.equal(res.allowed, true);
  assert.equal(await attemptCount(phone), 1);
});

test('rate limit: 9 seeded -> 10th allowed, 11th denied (sequential)', async () => {
  const phone = freshPhone();
  const now = new Date();
  await seedAttempts(phone, 9, 10 * 60 * 1000, now);
  const tenth = await limits.reserveReplyAttempt(pool, phone, { id: 7001, provider_message_id: 'P2-RL-10', shop_id: 1 }, { now });
  assert.equal(tenth.allowed, true);
  assert.equal(tenth.count, 10);
  const eleventh = await limits.reserveReplyAttempt(pool, phone, { id: 7002, provider_message_id: 'P2-RL-11', shop_id: 1 }, { now });
  assert.equal(eleventh.allowed, false);
  assert.equal(await attemptCount(phone), 10);
  // The recorded attempt carries its job for the audit trail.
  const rows = await q('SELECT queue_job_id, provider_message_id FROM whatsapp_automation_rate_attempts WHERE phone = ? ORDER BY id DESC LIMIT 1', [phone]);
  assert.equal(Number(rows[0].queue_job_id), 7001);
  assert.equal(rows[0].provider_message_id, 'P2-RL-10');
});

test('rate limit (engine): two concurrent jobs, 9 attempts seeded -> exactly ONE automated reply', async () => {
  const phone = freshPhone();
  await seedAttempts(phone, 9, 10 * 60 * 1000);
  const { job: job1 } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  const { job: job2 } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  const send = stubSend();
  const [r1, r2] = await Promise.all([
    engine.processAutomationJob(pool, job1, { sendFn: send.fn }),
    engine.processAutomationJob(pool, job2, { sendFn: send.fn }),
  ]);
  assert.equal(send.calls.length, 1, 'exactly one automated reply across both workers');
  const decisions = [r1.decision, r2.decision].sort();
  assert.deepEqual(decisions, ['answered', 'skipped']);
  // Both jobs end completed; the skipped one is terminally skipped, not retried.
  assert.equal((await jobRow(job1.id)).status, 'completed');
  assert.equal((await jobRow(job2.id)).status, 'completed');
  const allLogs = [...(await logRowsFor(job1.id)), ...(await logRowsFor(job2.id))];
  const skipped = allLogs.filter((l) => l.decision === 'skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].error_code, 'rate_limited');
  assert.equal(await attemptCount(phone), 10, '9 seeded + the one winning reserve');
});

test('rate limit: a staff reply is never rate-limited', async () => {
  const phone = freshPhone();
  const now = new Date();
  await seedAttempts(phone, 10, 5 * 60 * 1000, now);
  // Automation for this customer is blocked at the limit...
  const send = stubSend();
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'skipped');
  assert.equal(send.calls.length, 0);
  // ...but a manual staff reply (an outbound row written by the desk,
  // which never passes through the automation gate) is unaffected: it
  // stores fine, and the limit does not pause the conversation.
  await plantStaffRow(phone, 1700000000, 'P2-STAFF-RL-1');
  const rows = await q("SELECT * FROM whatsapp_messages WHERE provider_message_id = 'P2-STAFF-RL-1'");
  assert.equal(rows.length, 1, 'staff outbound row recorded despite the automation limit');
  assert.equal(await engine.isConversationPaused(pool, phone), false, 'rate limit never pauses a conversation');
});

test('rate limit: attempts survive a simulated restart (new pool, same DB)', async () => {
  const phone = freshPhone();
  const now = new Date();
  await seedAttempts(phone, 10, 5 * 60 * 1000, now);
  // Simulate a restart: drop the cached db modules and open a brand-new
  // pool against the same SQLite file (same as a fresh worker process).
  const dbPath = require.resolve('../src/db');
  const sqlitePath = require.resolve('../src/db-sqlite');
  delete require.cache[dbPath];
  delete require.cache[sqlitePath];
  const { pool: pool2 } = require('../src/db');
  try {
    assert.equal(await attemptCount(phone), 10, 'attempt rows persisted in the DB file');
    const res = await limits.reserveReplyAttempt(pool2, phone, null, { now });
    assert.equal(res.allowed, false, 'the fresh pool still counts the pre-restart attempts');
  } finally {
    try { await pool2.end(); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// Item 3 — template corrections.
// ---------------------------------------------------------------------------

test('matcher matchedQuery: "Brufen 400 ka rate kya hai?" matches as "brufen 400"', async () => {
  const r = await matchProduct(pool, parseInquiry('Brufen 400 ka rate kya hai?'));
  assert.equal(r.decision, 'ambiguous');
  assert.equal(r.matchedQuery, 'brufen 400');
  assert.deepEqual(r.candidates.map((c) => Number(c.id)).sort((a, b) => a - b), [brufen400SypId, brufen400TabId].sort((a, b) => a - b));
});

test('matcher matchedQuery: first-token fallback reports the most specific attempt tried, unmatched reports null', async () => {
  const r = await matchProduct(pool, parseInquiry('Panadol 500mg ka rate kya hai?'));
  assert.equal(r.decision, 'unique_prefix');
  assert.equal(r.matchedQuery, 'panadol 500mg');
  const u = await matchProduct(pool, parseInquiry('Zzzquill Max Forte'));
  assert.equal(u.decision, 'unmatched');
  assert.equal(u.matchedQuery, null);
});

test('ambiguous reply echoes the matched query, not the whole message', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Brufen 400 ka rate kya hai?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /Aap ko kaunsi BRUFEN 400 product chahiye\?/);
  assert.doesNotMatch(text, /ka rate kya hai/, 'trailing Roman Urdu filler must not be echoed');
  assert.match(text, /1\. BRUFEN 400 TABLET \(Pack of 100\)/);
  assert.match(text, /2\. BRUFEN 400MG SYRUP/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].match_decision, 'ambiguous');
  assert.equal(logs[0].intent, 'selection_list');
});

test('ambiguous reply with a bare brand echoes just the brand', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Brufen ka rate kya hai?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  const text = send.calls[0].message;
  assert.match(text, /Aap ko kaunsi BRUFEN product chahiye\?/);
  assert.doesNotMatch(text, /ka rate kya hai/);
  // The double-spaced DB name is listed single-spaced, never raw.
  assert.match(text, /1\. BRUFEN 200MG TAB \(Pack of 100\)/);
  assert.match(text, /2\. BRUFEN 200 TABLET \(Pack of 100\)/);
  assert.match(text, /3\. BRUFEN 400 TABLET \(Pack of 100\)/);
  assert.match(text, /4\. BRUFEN 400MG SYRUP/);
  assert.doesNotMatch(text, /BRUFEN  200MG TAB/);
  assert.doesNotMatch(text, /  /, 'no double space anywhere in the reply');
});

test('unmatched reply never asks for a photo', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have Zzzquill Max Forte?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  const text = send.calls[0].message;
  assert.match(text, /humein "zzzquill max forte" hamare stock mein nahi mila/i);
  assert.doesNotMatch(text, /photo/i);
  assert.match(text, /spelling check karein — hamari team aap ki madad karegi\./);
});

test('displayName: double-spaced DB name is single-spaced in the reply', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have BRUFEN 200MG TAB?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  const text = send.calls[0].message;
  assert.match(text, /BRUFEN 200MG TAB/);
  assert.doesNotMatch(text, /BRUFEN  200MG TAB/);
  const logs = await logRowsFor(job.id);
  assert.equal(Number(logs[0].selected_product_id), Number(brufenDoubleSpaceId));
});

test('Roman Urdu: "Panadol 500mg ka rate kya hai?" -> correct product + price (English equivalent alongside)', async () => {
  for (const body of ['Panadol 500mg ka rate kya hai?', 'What is the rate of Panadol 500mg?']) {
    const send = stubSend();
    const { job } = await claimedJob({ body });
    const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
    assert.equal(res.decision, 'answered', body);
    assert.equal(send.calls.length, 1, body);
    assert.match(send.calls[0].message, /PANADOL TABLET 500MG/, body);
    // Final gate, Item 1: the rate quoted is the UNIT rate the POS charges
    // (Rs 3.8146 — shown at full precision so the reply stays arithmetically
    // true). The stored pack price (Rs 762.92) is NEVER quoted: the retail
    // POS charges units x unit price, not the stored pack price.
    assert.match(send.calls[0].message, /Rs 3\.8146 per unit/, body);
    assert.doesNotMatch(send.calls[0].message, /Rs 762\.92/, body);
    const logs = await logRowsFor(job.id);
    assert.equal(Number(logs[0].selected_product_id), Number(panadolId), body);
  }
});

test('Roman Urdu: "Brufen 400 ka rate?" -> clarification listing real variants, never a wrong pick', async () => {
  // B2.2-variant: the clarification is now a numbered selection list.
  for (const body of ['Brufen 400 ka rate?', 'What is the rate of Brufen 400?']) {
    const send = stubSend();
    const { job } = await claimedJob({ body });
    const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
    assert.equal(res.decision, 'clarified', body);
    assert.match(send.calls[0].message, /Aap ko kaunsi BRUFEN 400 product chahiye\?/, body);
    assert.match(send.calls[0].message, /1\. BRUFEN 400 TABLET \(Pack of 100\)/, body);
    assert.match(send.calls[0].message, /2\. BRUFEN 400MG SYRUP/, body);
    assert.doesNotMatch(send.calls[0].message, /Rs \d/, body);
    const logs = await logRowsFor(job.id);
    assert.equal(logs[0].selected_product_id, null, body);
  }
});

test('Roman Urdu: "Panadol 500mg ke 5 pack chahiye." (singular pack) -> 5 packs, Rs 3,814.60', async () => {
  for (const body of ['Panadol 500mg ke 5 pack chahiye.', 'I need 5 packs of Panadol 500mg.']) {
    const send = stubSend();
    const { job } = await claimedJob({ body });
    const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
    assert.equal(res.decision, 'answered', body);
    const text = send.calls[0].message;
    assert.match(text, /5 pack \(1,000 units\)/, body);
    assert.match(text, /Rs 3,814\.60/, body);
    const logs = await logRowsFor(job.id);
    assert.equal(Number(logs[0].requested_quantity), 1000, body);
    assert.equal(Number(logs[0].requested_packs), 5, body);
  }
});

// ---------------------------------------------------------------------------
// Item 4 — dependency failures fail closed (no silent fallback, no send).
// ---------------------------------------------------------------------------

test('dependency failure: matching service throws -> no send, log error, job failed (not retried)', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, {
    sendFn: send.fn,
    matchFn: async () => { throw new Error('matcher down'); },
  });
  assert.equal(res.decision, 'error');
  assert.equal(send.calls.length, 0, 'a matching failure must never send');
  assert.equal((await jobRow(job.id)).status, 'failed');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].decision, 'error');
  assert.equal(logs[0].error_code, 'match_error');
});

test('dependency failure: pricing service throws -> no send, log error, job failed', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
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

test('dependency failure vs value missing: pricing returns null prices -> "price on request" IS sent', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, {
    sendFn: send.fn,
    priceFn: async () => ({ unit_price: null, pack_price: null, source: 'none', batch_id: null, batch_expiry: null }),
  });
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  assert.match(send.calls[0].message, /qeemat maloom karne/i);
  assert.doesNotMatch(send.calls[0].message, /Rs 762\.92/);
});

test('engine exports re-export the dedicated services (no fallback copies remain)', async () => {
  assert.equal(engine.matchProduct, matchProduct);
  assert.equal(engine.getRetailPrice, getRetailPrice);
  assert.equal(engine.getSellableStock, getSellableStock);
  assert.equal(engine.parseInquiry, parseInquiry);
  // The dedicated matcher still decides exactly as before.
  const r = await engine.matchProduct(pool, parseInquiry('BRUFEN 300MG TABLET'));
  assert.equal(r.decision, 'unsafe_match');
  assert.equal(r.matchedQuery, 'brufen 300mg tablet');
});

// ---------------------------------------------------------------------------
// Item 5 — dispatch concurrency safety (deterministic interleavings).
// ---------------------------------------------------------------------------

test('5a: staff replies AFTER the eligibility check but BEFORE dispatch -> no send, handed_over, contact paused', async () => {
  const phone = freshPhone();
  await setPaused(phone, false); // contact row must exist for the pause UPDATE
  const ts = 1700001000;
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?', ts });
  // The injected matcher performs the staff action mid-processing, i.e.
  // provably after the engine's initial eligibility check and before
  // dispatch (the pre-send gate runs later, inside sendReply).
  const matchFn = async (poolArg, parsed) => {
    await plantStaffRow(phone, ts, 'P2-STAFF-5A-1');
    return matchProduct(poolArg, parsed);
  };
  const send = stubSend();
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn, matchFn });
  assert.equal(res.decision, 'handed_over');
  assert.equal(send.calls.length, 0, 'automation must not reply over staff');
  assert.equal((await jobRow(job.id)).status, 'cancelled');
  assert.equal(await engine.isConversationPaused(pool, phone), true);
  await setPaused(phone, false);
});

test('5b: staff pauses the conversation WHILE a job is processing -> no send', async () => {
  const phone = freshPhone();
  await setPaused(phone, false); // contact row must exist for the pause UPDATE
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  // The injected stock service pauses mid-processing, after the engine's
  // initial pause check and before dispatch.
  const stockFn = async (poolArg, ids) => {
    await pool.query('UPDATE whatsapp_contacts SET automation_paused = 1, automation_paused_at = NOW() WHERE phone = ?', [phone]);
    return getSellableStock(poolArg, ids);
  };
  const send = stubSend();
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn, stockFn });
  assert.equal(res.decision, 'skipped');
  assert.equal(send.calls.length, 0);
  assert.equal((await jobRow(job.id)).status, 'cancelled');
  assert.equal(await engine.isConversationPaused(pool, phone), true);
  await setPaused(phone, false);
});

test('5c: global automation disabled WHILE a job is processing -> no send', async () => {
  const phone = freshPhone();
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  // The injected pricing service flips the flag mid-processing, after
  // the engine's initial enabled check and before dispatch.
  const priceFn = async (poolArg, product) => {
    await setFlag(0);
    return getRetailPrice(poolArg, product);
  };
  const send = stubSend();
  try {
    const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn, priceFn });
    assert.equal(res.decision, 'skipped');
    assert.equal(send.calls.length, 0);
    assert.equal((await jobRow(job.id)).status, 'completed');
  } finally {
    await setFlag(1);
  }
});

test('5c (queued): enqueued while ON, disabled before processing -> no send', async () => {
  const phone = freshPhone();
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  await setFlag(0);
  try {
    const send = stubSend();
    const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
    assert.equal(res.decision, 'skipped');
    assert.equal(send.calls.length, 0);
    assert.equal((await jobRow(job.id)).status, 'completed');
  } finally {
    await setFlag(1);
  }
});

test('5d: two workers, same phone, both reach dispatch -> exactly ONE send', { timeout: 15000 }, async () => {
  const phone = freshPhone();
  const { job: job1 } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  const { job: job2 } = await claimedJob({ phone, body: 'Do you have BRUFEN 400 TABLET?' });
  const calls = [];
  let p1Done;
  let p2Done;
  // The winning send blocks until the OTHER job has settled — i.e. the
  // loser provably reached dispatch, lost the lock race, and finished
  // without sending. (The winner's own promise cannot settle before its
  // send returns, so the barrier resolves only via the loser.)
  const sendFn = async ({ phone: p, message }) => {
    calls.push({ phone: p, message });
    await Promise.race([p1Done, p2Done]);
    return { ok: true, status: 'sent', recorded_message_id: 424242 + calls.length };
  };
  const p1 = engine.processAutomationJob(pool, job1, { sendFn });
  p1Done = p1.then(() => {}, () => {});
  const p2 = engine.processAutomationJob(pool, job2, { sendFn });
  p2Done = p2.then(() => {}, () => {});
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls.length, 1, 'exactly one send call total across both workers');
  const decisions = [r1.decision, r2.decision].sort();
  assert.deepEqual(decisions, ['answered', 'error']);
  // The loser never sent: it was re-queued exactly once with the lock reason.
  const loserJob = r1.decision === 'error' ? job1 : job2;
  const loserRow = await jobRow(loserJob.id);
  assert.equal(loserRow.status, 'pending', 'loser gets exactly one bounded retry');
  assert.ok(loserRow.next_attempt_at, 'retry has a next_attempt_at');
  const loserLogs = await logRowsFor(loserJob.id);
  assert.equal(loserLogs.length, 1);
  assert.equal(loserLogs[0].decision, 'error');
  assert.equal(loserLogs[0].error_code, 'dispatch_busy');
  // The winner completed; the lock is released afterwards.
  const winnerJob = r1.decision === 'answered' ? job1 : job2;
  assert.equal((await jobRow(winnerJob.id)).status, 'completed');
  const locks = await q('SELECT * FROM whatsapp_automation_dispatch_lock WHERE phone = ?', [phone]);
  assert.equal(locks.length, 0, 'dispatch lock released after send settles');
  // Both jobs reserved an attempt at the gate (the loser reserved, then
  // lost the lock) — the lock failure is a dispatch attempt, not a send.
  assert.equal(await attemptCount(phone), 2);
});

test('5 boundary: staff replies DURING an in-flight send -> send still completes once, conversation ends paused', async () => {
  const phone = freshPhone();
  await setPaused(phone, false); // contact row must exist for the pause UPDATE
  const ts = 1700003000;
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?', ts });
  const calls = [];
  let releaseSend;
  const sendGate = new Promise((r) => { releaseSend = r; });
  let sendStartedResolve;
  const sendStarted = new Promise((r) => { sendStartedResolve = r; });
  const sendFn = async ({ phone: p, message }) => {
    calls.push({ phone: p, message });
    sendStartedResolve();
    await sendGate; // block mid-send until the test releases it
    return { ok: true, status: 'sent', recorded_message_id: 424243 };
  };
  const p = engine.processAutomationJob(pool, job, { sendFn });
  await sendStarted; // the send is provably in flight now
  await plantStaffRow(phone, ts, 'P2-STAFF-5BND-1');
  releaseSend();
  const res = await p;
  // The gate cannot recall a message already being dispatched: the send
  // completes exactly once. But the conversation ends paused, so no
  // SECOND automated reply can follow the staff takeover.
  assert.equal(res.decision, 'answered');
  assert.equal(calls.length, 1);
  assert.equal(await engine.isConversationPaused(pool, phone), true, 'conversation ends paused after a mid-send staff reply');
  await setPaused(phone, false);
});

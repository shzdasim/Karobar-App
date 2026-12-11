// WhatsApp Vocabulary Phase 2 — merged suite §6, engine level.
//
// End-to-end assertions against the automation engine on a disposable
// SQLite DB with a stubbed sendFn. No real messages are ever sent.
// Covers the P-1 context-aware follow-up branch (including its
// guards), the Phase 2 intent handovers, the >100-packs sane limit,
// RESPECTFUL_ADDRESS at engine level, and the NQ-1 shipped behaviour
// (box=pack, pending §7 decision #4).
//
// Fixture note: MONTEKAST 10 MG (pack 14, unit Rs 23.71 — 1 pack
// Rs 331.94) and PANADOL TABLET 500MG (pack 200, unit Rs 3.81 — 1 pack
// Rs 762.00) use the real-catalogue values from the test DB. RISEK
// CAPSULE 20MG / 40MG (pack 14, unit Rs 28.57 — 1 pack Rs 399.98) mirror
// the real catalogue. The stored pack prices are seeded on purpose —
// they must never be quoted.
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
const TEST_RUN = `wa-vocab-p2-${process.pid}`;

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
  return `92311${String(5000000 + phoneSeq)}`;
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

let montekast10Id;
let montekast5Id;
let panadolId;
let risek20Id;
let risek40Id;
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
  const pid = providerId || `VP2-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'received', ?)",
    [pid, remoteJid || `${phone}@s.whatsapp.net`, phone, direction, messageType, body, ts, source],
  );
  return { id: res.insertId, providerId: pid };
}

async function claimedJob({ phone, body, ts, ...rest }) {
  const msg = await inbound({ phone, body, ts, ...rest });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'vocab-p2-test-worker');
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

// Resolve RISEK CAPSULE 20MG directly so the follow-up context is set.
async function risekContextFor(phone) {
  const first = await ask(phone, 'Risek capsule 20mg');
  assert.equal(first.res.decision, 'answered', 'the direct inquiry must resolve');
  assert.equal(first.logs[0].selected_product_id, risek20Id);
  const ctx = await contextRow(phone);
  assert.ok(ctx, 'context must be set');
  assert.equal(ctx.product_id, risek20Id);
  return first;
}

// Resolve PANADOL TABLET 500MG directly so the follow-up context is set.
async function panadolContextFor(phone) {
  const first = await ask(phone, 'Panadol 500mg');
  assert.equal(first.res.decision, 'answered', 'the direct inquiry must resolve');
  assert.equal(first.logs[0].selected_product_id, panadolId);
  const ctx = await contextRow(phone);
  assert.ok(ctx, 'context must be set');
  assert.equal(ctx.product_id, panadolId);
  return first;
}

// Offer the RISEK pending list and return the phone + row.
async function risekListFor(phone) {
  const first = await ask(phone, 'Risek pari hai?');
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

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Vocab P2 Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Vocab P2 Test Brand')");
  testBrandId = brandRes.insertId;
  montekast10Id = await insertProduct({ name: 'MONTEKAST 10 MG', packSize: 14, quantity: 26, packPrice: 331.94, unitPrice: 23.71, barcode: 'VP2-MON-10' });
  montekast5Id = await insertProduct({ name: 'MONTEKAST 5MG TAB', packSize: 14, quantity: 28, packPrice: 240, unitPrice: 17.14, barcode: 'VP2-MON-5' });
  panadolId = await insertProduct({ name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 6773, packPrice: 762.92, unitPrice: 3.81, barcode: 'VP2-PAN-500' });
  risek20Id = await insertProduct({ name: 'RISEK CAPSULE 20MG', packSize: 14, quantity: 50, packPrice: 400, unitPrice: 28.57, barcode: 'VP2-RISEK-20' });
  risek40Id = await insertProduct({ name: 'RISEK CAPSULE 40MG', packSize: 14, quantity: 50, packPrice: 500, unitPrice: 35.71, barcode: 'VP2-RISEK-40' });
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// P-1 guards — the context-aware follow-up branch
// ---------------------------------------------------------------------------

test('§6 P-1G1: "Risek 40mg kitne ka hai?" with a RISEK 20MG context answers about the 40MG variant', async () => {
  // A different strength fails the P-1 guard and falls through to the
  // matcher, which resolves the variant the customer named — never
  // silently prices the context product at the wrong strength.
  const phone = freshPhone();
  await risekContextFor(phone);
  const second = await ask(phone, 'Risek 40mg kitne ka hai?');
  assert.equal(second.res.decision, 'answered');
  assert.equal(second.logs[0].selected_product_id, risek40Id);
  // A fresh inquiry about the 40MG variant answers with the
  // availability reply (the RETAIL UNIT price, Rs 35.71 per unit) —
  // the pack total (14 × 35.71 = Rs 499.94) is quoted only on a
  // follow-up price question about that product, never on a fresh
  // inquiry, and the stored pack_sale_price (500) is never quoted.
  assert.match(second.send.calls[0].message, /Rs 35\.71 per unit/);
  assert.doesNotMatch(second.send.calls[0].message, /499\.94/);
});

test('§6 P-1G2: "Panadol kitne ka hai?" with a RISEK context answers about Panadol — no hijack', async () => {
  // A different product's name fails the P-1 guard (exact token match
  // against the context product's name) and falls through to the
  // matcher, which finds Panadol. The RISEK context must not answer
  // a Panadol question.
  const phone = freshPhone();
  await risekContextFor(phone);
  const second = await ask(phone, 'Panadol kitne ka hai?');
  assert.equal(second.res.decision, 'answered');
  assert.equal(second.logs[0].selected_product_id, panadolId);
  // A fresh inquiry about Panadol answers with the availability reply
  // (the RETAIL UNIT price, Rs 3.81 per unit) — the pack total
  // (200 × 3.81 = Rs 762.00) is quoted only on a follow-up price
  // question about Panadol, and the stored pack_sale_price (762.92)
  // is never quoted.
  assert.match(second.send.calls[0].message, /Rs 3\.81 per unit/);
  assert.doesNotMatch(second.send.calls[0].message, /762\.92/);
});

test('§6 P-1G3: "Risek kitne ka hai?" with a LIVE pending selection re-offers the list (R6 guard)', async () => {
  // The P-1 branch is skipped while a pending selection is live:
  // answering about one variant while a list is pending would violate
  // R6 (never auto-select a variant not clearly identified). The
  // message falls through to the matcher and the list is re-offered
  // (Phase 1 behaviour preserved).
  const phone = freshPhone();
  const { row } = await risekListFor(phone);
  assert.deepEqual(selectionIds(row), [risek20Id, risek40Id]);
  const second = await ask(phone, 'Risek kitne ka hai?');
  assert.equal(second.res.decision, 'clarified');
  assert.equal(second.logs[0].intent, 'selection_list');
  assert.equal(second.logs[0].selected_product_id, null);
  assert.ok(await selectionRow(phone), 'the RISEK list survives, not consumed');
});

test('§6 P-1G4: "Risek capsule 20mg kitne ka hai?" with a RISEK context strips the form tokens too', async () => {
  const phone = freshPhone();
  await risekContextFor(phone);
  const second = await ask(phone, 'Risek capsule 20mg kitne ka hai?');
  assert.equal(second.res.decision, 'answered');
  assert.equal(second.logs[0].intent, 'follow_up_pack_price');
  assert.equal(second.logs[0].requested_packs, 1);
  assert.equal(second.logs[0].selected_product_id, risek20Id);
  assert.match(second.send.calls[0].message, /Rs 399\.98/);
});

test('§6 P-1G5: "Risek kitne ka hai?" with NO context clarifies with the RISEK list', async () => {
  // No context row: the P-1 branch has nothing to strip against, so
  // the message falls through to the matcher, which finds RISEK
  // ambiguous (two variants) and offers the list. No price is
  // invented for a product the customer has not identified.
  const phone = freshPhone();
  const first = await ask(phone, 'Risek kitne ka hai?');
  assert.equal(first.res.decision, 'clarified');
  assert.equal(first.logs[0].intent, 'selection_list');
  assert.ok(await selectionRow(phone), 'the RISEK list is offered');
});

// ---------------------------------------------------------------------------
// Phase 2 intent handovers at engine level
// ---------------------------------------------------------------------------

test('§6 cases 23/24/CF-4 + 25 + farewell: confirmation / thanks / farewell handovers', async () => {
  const phone = freshPhone();
  const yes = await ask(phone, 'yes');
  assert.equal(yes.res.decision, 'clarified');
  assert.equal(yes.logs[0].intent, 'confirmation');
  assert.match(yes.send.calls[0].message, /Ji, theek hai!/);
  const thanku = await ask(phone, 'thanku');
  assert.equal(thanku.res.decision, 'clarified');
  assert.equal(thanku.logs[0].intent, 'thanks');
  assert.match(thanku.send.calls[0].message, /Ji, khushi hui madad karke!/);
  const farewell = await ask(phone, 'khush rahiye');
  assert.equal(farewell.res.decision, 'clarified');
  assert.equal(farewell.logs[0].intent, 'farewell');
  assert.match(farewell.send.calls[0].message, /Allah hafiz!/);
});

test('§6 cases 37/38/D-2/D-3/X-3: delivery / payment handovers', async () => {
  const phone = freshPhone();
  for (const [text, want] of [
    ['home delivery?', 'delivery'],
    ['cash on delivery?', 'payment'],
    ['Do you deliver?', 'delivery'],
    ['Home delivery available hai?', 'delivery'],
    ['Can you deliver ghar par?', 'delivery'],
  ]) {
    const r = await ask(phone, text);
    assert.equal(r.res.decision, 'clarified', text);
    assert.equal(r.logs[0].intent, want, text);
    assert.match(r.send.calls[0].message, /hamari team aap ki madad karegi/, text);
  }
});

test('§6 cases 39/X-4 + 40: human-support handovers', async () => {
  const phone = freshPhone();
  for (const text of ['can I talk to staff?', 'Please staff se baat karwa dein', 'call me please']) {
    const r = await ask(phone, text);
    assert.equal(r.res.decision, 'clarified', text);
    assert.equal(r.logs[0].intent, 'human_support', text);
    assert.match(r.send.calls[0].message, /hamari team aap ki madad karegi/, text);
  }
});

test('§6 cases 27–30 + MD-2/MD-3/MD-5/MD-6/MD-7: medical handovers (never advice)', async () => {
  const phone = freshPhone();
  for (const text of [
    'how do i take this?', 'is it safe?', 'what is this medicine for?',
    'can children take it?', 'How many tablets should I take?',
    'Can I take this with another medicine?', 'Pregnancy mein safe hai?',
    'Bachay ko kitni deni hai?', 'Doctor ne ye likhi hai?',
  ]) {
    const r = await ask(phone, text);
    assert.equal(r.res.decision, 'clarified', text);
    assert.equal(r.logs[0].intent, 'medical_handover', text);
    assert.match(r.send.calls[0].message, /tasdeeq karna zaroori hai/, text);
  }
});

test('§6 case 41: "i want to order" clarifies — no order action exists (awaits B2.4)', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'i want to order');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.logs[0].selected_product_id, null);
});

// ---------------------------------------------------------------------------
// >100-packs sane limit at engine level (§7 decision #3 default)
// ---------------------------------------------------------------------------

test('(P2) >100 packs clarifies at engine level; 100 packs and unit quantities price normally', async () => {
  const phone = freshPhone();
  await panadolContextFor(phone);
  const over = await ask(phone, '150 packs');
  assert.equal(over.res.decision, 'clarified');
  assert.equal(over.logs[0].intent, 'follow_up_ambiguous');
  const atLimit = await ask(phone, '100 packs');
  assert.equal(atLimit.res.decision, 'answered');
  assert.equal(atLimit.logs[0].intent, 'follow_up_pack_price');
  assert.equal(atLimit.logs[0].requested_packs, 100);
  const units = await ask(phone, '200 tablets');
  assert.equal(units.res.decision, 'answered');
  assert.equal(units.logs[0].intent, 'follow_up_unit_price');
});

// ---------------------------------------------------------------------------
// RESPECTFUL_ADDRESS + NQ-1 at engine level
// ---------------------------------------------------------------------------

test('§6 cases 32/33: respectful address is stripped at the engine edge', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'bhai panadol chahiye');
  assert.equal(first.res.decision, 'answered');
  assert.equal(first.logs[0].selected_product_id, panadolId);
  const second = await ask(phone, 'sir price bata dein');
  assert.equal(second.res.decision, 'answered');
  assert.equal(second.logs[0].intent, 'follow_up_pack_price');
  assert.equal(second.logs[0].requested_packs, 1);
  assert.match(second.send.calls[0].message, /Rs 762\.00/);
});

test('§6 NQ-1 (SHIPPED, §7 decision #4 open): "Mujhe aik box chahiye" is pack_price 1 — box=pack', async () => {
  // Box=pack is the shipped behaviour for this shop; the per-shop box
  // configuration is an open §7 decision (#4) and is NOT built here.
  // Until Malik decides, a box request prices as 1 pack.
  const phone = freshPhone();
  await panadolContextFor(phone);
  const r = await ask(phone, 'Mujhe aik box chahiye');
  assert.equal(r.res.decision, 'answered');
  assert.equal(r.logs[0].intent, 'follow_up_pack_price');
  assert.equal(r.logs[0].requested_packs, 1);
  assert.match(r.send.calls[0].message, /Rs 762\.00/);
});

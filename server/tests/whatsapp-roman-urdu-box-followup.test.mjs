// WhatsApp B2.2-RU follow-up — "mjhe" shorthand + "box" follow-up.
//
// Live bug (Malik, 2026-12-09, latest Push 31 build): after selecting
// RISEK CAPSULE 20MG from the numbered list, "Mjhe aik box chahiye"
// got the not-found reply quoting "mjhe chahiye" instead of the
// 1-box price. Root cause: "mjhe" (shorthand for "mujhe") was in no
// closed vocabulary, so parseFollowUp's guard rejected the message and
// it fell through to the matcher as a fresh inquiry. Fix: one spelling
// map entry, mjhe -> mujhe, in whatsappRomanUrdu.js. "box" was already
// a PACK word in parseFollowUp, so no follow-up change was needed.
//
// Harness mirrors whatsapp-roman-urdu.test.mjs (scratch DB, migrate +
// seed, AUTOMATION_DDL, stub send). No real messages are ever sent.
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
const TEST_RUN = `wa-mjhe-box-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');
const romanUrdu = require('../src/services/whatsappRomanUrdu');
const { parseFollowUp } = require('../src/services/whatsappConversationContext');

let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(4000000 + phoneSeq)}`;
}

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

let risek20Id;
let risek40Id;
let testCategoryId;
let testBrandId;
let msgSeq = 0;

async function q(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function insertProduct({ name, packSize, quantity, packPrice, unitPrice, barcode }) {
  const [res] = await pool.query(
    'INSERT INTO products (product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, whole_sale_pack_price, category_id, brand_id, barcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [`T-${name.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, name, packSize, quantity, packPrice, unitPrice, null, testCategoryId, testBrandId, barcode],
  );
  return res.insertId;
}

async function ask(phone, body) {
  msgSeq += 1;
  const pid = `MJHE-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'inbound', 'text', ?, ?, 'received', 'live')",
    [pid, `${phone}@s.whatsapp.net`, phone, body, 1700000000 + msgSeq],
  );
  await queue.enqueue(pool, { providerMessageId: pid, phone, messageId: res.insertId });
  const job = await queue.claimNext(pool, 'mjhe-box-test-worker');
  assert.ok(job, 'job must be claimable');
  const calls = [];
  const sendFn = async ({ message }) => {
    calls.push(message);
    return { ok: true, status: 'sent', recorded_message_id: 424242 + calls.length };
  };
  const result = await engine.processAutomationJob(pool, job, { sendFn });
  return { res: result, send: calls, job };
}

async function contextRow(phone) {
  const rows = await q('SELECT * FROM whatsapp_conversation_context WHERE shop_id = 1 AND phone = ?', [phone]);
  return rows[0] || null;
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
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = 1 WHERE id = 1');
  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Mjhe Box Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Mjhe Box Test Brand')");
  testBrandId = brandRes.insertId;
  // Two variants so "Risek" lists (ORDER BY name: 20MG first, 40MG second).
  risek20Id = await insertProduct({ name: 'RISEK CAPSULE 20MG', packSize: 21, quantity: 150, packPrice: 610.05, unitPrice: 29.05, barcode: 'MJHE-RISEK-20' });
  risek40Id = await insertProduct({ name: 'RISEK CAPSULE 40MG', packSize: 21, quantity: 149, packPrice: 861, unitPrice: 41, barcode: 'MJHE-RISEK-40' });
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// 1. Normalisation: "mjhe" is "mujhe"
// ---------------------------------------------------------------------------

test('(B2.2-RU box) normalisation: "mjhe" maps to "mujhe", product names untouched', () => {
  assert.equal(romanUrdu.normalizeMessage('Mjhe aik box chahiye'), 'mujhe 1 box chahiye');
  assert.equal(romanUrdu.normalizeMessage('Mjhe do box chahiye'), 'mujhe 2 box chahiye');
  assert.equal(romanUrdu.normalizeMessage('Mjhe Risek chahiye'), 'mujhe risek chahiye');
  assert.equal(romanUrdu.normalizeMessage('mjhe'), 'mujhe');
  // Idempotent: normalising twice gives the same result.
  assert.equal(
    romanUrdu.normalizeMessage(romanUrdu.normalizeMessage('Mjhe aik box chahiye')),
    'mujhe 1 box chahiye',
  );
});

test('(B2.2-RU box) parseFollowUp: "mujhe 1 box chahiye" is a 1-pack price follow-up', () => {
  assert.deepEqual(parseFollowUp('mujhe 1 box chahiye'), {
    kind: 'pack_price', packs: 1, normalized: 'mujhe 1 box chahiye',
  });
  assert.deepEqual(parseFollowUp('mujhe 2 box chahiye'), {
    kind: 'pack_price', packs: 2, normalized: 'mujhe 2 box chahiye',
  });
  // The canonical spelling still works exactly as before.
  assert.deepEqual(parseFollowUp('mujhe aik box chahiye'), {
    kind: 'pack_price', packs: 1, normalized: 'mujhe aik box chahiye',
  });
});

// ---------------------------------------------------------------------------
// 2. Engine: Malik's exact Risek transcript, end to end
// ---------------------------------------------------------------------------

test('(B2.2-RU box) engine: "Mjhe aik box chahiye" after selecting RISEK CAPSULE 20MG answers 1 box', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Risek para hai?');
  assert.equal(first.res.decision, 'clarified');
  assert.match(first.send[0], /RISEK CAPSULE 20MG/);
  assert.match(first.send[0], /RISEK CAPSULE 40MG/);

  const second = await ask(phone, '1');
  assert.equal(second.res.decision, 'answered');
  assert.match(second.send[0], /RISEK CAPSULE 20MG/);
  const ctx = await contextRow(phone);
  assert.equal(Number(ctx.product_id), risek20Id);

  // The live bug: this used to get the not-found reply quoting
  // "mjhe chahiye". Now it must answer 1 pack (21 units x 29.05).
  const third = await ask(phone, 'Mjhe aik box chahiye');
  assert.equal(third.res.decision, 'answered');
  assert.match(third.send[0], /RISEK CAPSULE 20MG/);
  assert.match(third.send[0], /610\.05/);
  assert.doesNotMatch(third.send[0], /nahi mila/);
  const ctxAfter = await contextRow(phone);
  assert.equal(Number(ctxAfter.product_id), risek20Id);
});

test('(B2.2-RU box) engine: "Mjhe do box chahiye" answers 2 packs, canonical "Mujhe" still works', async () => {
  const phone = freshPhone();
  await ask(phone, 'Risek para hai?');
  await ask(phone, '1');
  const two = await ask(phone, 'Mjhe do box chahiye');
  assert.equal(two.res.decision, 'answered');
  assert.match(two.send[0], /RISEK CAPSULE 20MG/);
  // 2 packs x 610.05 = 1,220.10 (comma stripped before matching).
  assert.match(two.send[0].replace(/,/g, ''), /1220\.10/);

  const one = await ask(phone, 'Mujhe aik box chahiye');
  assert.equal(one.res.decision, 'answered');
  assert.match(one.send[0], /610\.05/);
});

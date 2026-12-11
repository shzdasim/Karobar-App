// WhatsApp B2.2-RU Phase 2 — conversational intents + templates
// (spec §§15–24).
//
// Pure recogniser tests (no DB) + engine tests on a disposable
// SQLite DB with a stubbed sendFn. No real messages are ever sent.
// Fixtures mirror whatsapp-roman-urdu.test.mjs (Panadol unit 3.81,
// stored pack 762.92 seeded on purpose — it must never be quoted).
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
const TEST_RUN = `wa-intents-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');
const intents = require('../src/services/whatsappRomanUrduIntents');

let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(4000000 + phoneSeq)}`;
}

// Phase A DDL — same as whatsapp-roman-urdu.test.mjs, so these tests
// are self-sufficient on a scratch DB; the B1/B2.2 tables come from
// migrate itself.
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
let panadolCfId;
let calpolId;
let novidatIds = [];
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
  const pid = providerId || `IN-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'received', ?)",
    [pid, remoteJid || `${phone}@s.whatsapp.net`, phone, direction, messageType, body, ts, source],
  );
  return { id: res.insertId, providerId: pid };
}

async function claimedJob({ phone = freshPhone(), body, ts, ...rest }) {
  const msg = await inbound({ phone, body, ts, ...rest });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'intents-test-worker');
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

async function ask(phone, body, sendOpts = {}) {
  const send = stubSend(sendOpts);
  const { job } = await claimedJob({ phone, body });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  const logs = await logRowsFor(job.id);
  return { res, send, job, logs };
}

// Spec §§17–23 exact / suggested replies (the templates under test).
const THANKS_REPLY = 'Ji, khushi hui madad karke! Agar mazeed kisi cheez ki zaroorat ho to bata dein.';
const CONFIRMATION_REPLY = 'Ji, theek hai! Agar mazeed kisi cheez ki zaroorat ho to bata dein.';
const FAREWELL_REPLY = 'Allah hafiz! Dobara kisi madad ki zaroorat ho to humein message kar dein.';
const DELIVERY_REPLY = 'Maazrat, is maloomat ke liye hamari team aap ki madad karegi. Barah-e-karam staff se rabta karein.';
const MEDICAL_REPLY = 'Maazrat, dawa ke istemal ya dose ke bare mein hamari team ya pharmacist se tasdeeq karna zaroori hai. Barah-e-karam un se rabta karein.';
const SMALL_TALK_REPLY = 'Alhamdulillah, sab theek hai! Aap ko kaunsi product chahiye? Barah-e-karam product ka naam aur strength bhejein.';
const STAFF_REPLY = 'Maazrat, is sawal ke liye hamari team aap ki madad karegi. Barah-e-karam staff se rabta karein.';
const NEGATION_RESHOW_PREFIX = 'Koi baat nahi. Barah-e-karam list mein se apni required product ka number bhejein.';
const CORRECTION_REPLY = 'Maazrat. Barah-e-karam sahi product ka naam aur strength bhejein.';
const NEGATION_NO_CONTEXT_REPLY = 'Koi baat nahi. Barah-e-karam batayein ke aap ko kya chahiye?';
const EXPIRED_REPLY = 'Aap ki selection ka waqt khatam ho gaya hai. Barah-e-karam product ka naam dobara bhejein.';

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

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Intents Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Intents Test Brand')");
  testBrandId = brandRes.insertId;
  panadolId = await insertProduct({ name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 6773, packPrice: 762.92, unitPrice: 3.81, barcode: 'IN-PAN-500' });
  panadolCfId = await insertProduct({ name: 'PANADOL TABLET CF', packSize: 100, quantity: 100, packPrice: 1000, unitPrice: 10, barcode: 'IN-PAN-CF' });
  calpolId = await insertProduct({ name: 'CALPOL TABLET 500MG', packSize: 100, quantity: 500, packPrice: 500, unitPrice: 5, barcode: 'IN-CAL-500' });
  const novidatSeed = [
    ['NOVIDAT SUSPENTION 125 5ML60ML', 1, 50, 500, 500],
    ['NOVIDAT SUSPENTION 250 5ML60ML', 1, 50, 900, 900],
    ['NOVIDAT 200MG INJECTION 100ML', 1, 40, 1200, 1200],
    ['NOVIDAT INJECTION DS 400MG', 1, 40, 1500, 1500],
    ['NOVIDAT TABLET 250MG', 10, 300, 250, 25],
    ['NOVIDAT TABLET 500MG', 10, 300, 500, 50],
  ];
  for (const [name, packSize, quantity, packPrice, unitPrice] of novidatSeed) {
    novidatIds.push(await insertProduct({ name, packSize, quantity, packPrice, unitPrice, barcode: `IN-NOV-${novidatIds.length}` }));
  }
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// 1. Pure recogniser — thanks (§17)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) thanks: exact canonical phrase, approved variants, mixed English, case + punctuation', () => {
  const detect = intents.detectConversationalIntent;
  assert.deepEqual(detect('shukriya'), { intent: 'thanks' });
  assert.deepEqual(detect('sukriya'), { intent: 'thanks' });
  assert.deepEqual(detect('shukria'), { intent: 'thanks' });
  assert.deepEqual(detect('bohat shukriya'), { intent: 'thanks' });
  assert.deepEqual(detect('bht shukriya'), { intent: 'thanks' });
  assert.deepEqual(detect('meherbani'), { intent: 'thanks' });
  assert.deepEqual(detect('mehrbani'), { intent: 'thanks' });
  assert.deepEqual(detect('thank you'), { intent: 'thanks' });
  assert.deepEqual(detect('thanks'), { intent: 'thanks' });
  assert.deepEqual(detect('thanks a lot'), { intent: 'thanks' });
  assert.deepEqual(detect('SHUKRIYA!'), { intent: 'thanks' });
  assert.deepEqual(detect('Shukriya.'), { intent: 'thanks' });
  assert.deepEqual(detect('Thank You!!'), { intent: 'thanks' });
  assert.deepEqual(detect('Bohat Shukriya'), { intent: 'thanks' });
});

test('(B2.2-RU-P2) thanks: near-misses are NOT thanks — recognition is the whole pattern, never one word', () => {
  const detect = intents.detectConversationalIntent;
  // 'meherbani karke ...' is a request ("please ..."), not thanks.
  assert.equal(detect('meherbani karke bata dein'), null);
  // A thanks word next to a product token is not a thanks-only message.
  assert.equal(detect('shukriya Panadol'), null);
  // Unapproved spelling stays unrecognised (exact lookup only).
  // ('shukriyaa' was the Phase 1 example here, but Phase 2 approves
  // it — the spec NEW-APPROVES it, superseding the review file's R6
  // rejection — so the near-miss is 'shukrya' now, which is still
  // unapproved.)
  assert.equal(detect('shukrya'), null);
  // Strength / digit content is product content, never conversational.
  assert.equal(detect('shukriya 500mg'), null);
  assert.equal(detect('thanks 2'), null);
});

// ---------------------------------------------------------------------------
// 2. Pure recogniser — confirmation (§18)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) confirmation: exact canonical phrase, approved variants, case + punctuation', () => {
  const detect = intents.detectConversationalIntent;
  assert.deepEqual(detect('haan'), { intent: 'confirmation' });
  assert.deepEqual(detect('ha'), { intent: 'confirmation' });
  assert.deepEqual(detect('han'), { intent: 'confirmation' });
  assert.deepEqual(detect('ji haan'), { intent: 'confirmation' });
  assert.deepEqual(detect('jee haan'), { intent: 'confirmation' });
  assert.deepEqual(detect('bilkul'), { intent: 'confirmation' });
  assert.deepEqual(detect('theek hai'), { intent: 'confirmation' });
  assert.deepEqual(detect('thik hai'), { intent: 'confirmation' });
  assert.deepEqual(detect('theek'), { intent: 'confirmation' });
  assert.deepEqual(detect('acha'), { intent: 'confirmation' });
  assert.deepEqual(detect('achha'), { intent: 'confirmation' });
  assert.deepEqual(detect('ok'), { intent: 'confirmation' });
  assert.deepEqual(detect('okay'), { intent: 'confirmation' });
  assert.deepEqual(detect('sahi'), { intent: 'confirmation' });
  assert.deepEqual(detect('sai'), { intent: 'confirmation' });
  assert.deepEqual(detect('zaroor'), { intent: 'confirmation' });
  assert.deepEqual(detect('ji'), { intent: 'confirmation' });
  assert.deepEqual(detect('HAAN!'), { intent: 'confirmation' });
  assert.deepEqual(detect('Ok.'), { intent: 'confirmation' });
});

test('(B2.2-RU-P2) confirmation: near-misses are NOT confirmation', () => {
  const detect = intents.detectConversationalIntent;
  // Confirmation word + product token = a product inquiry, not a bare yes.
  assert.equal(detect('haan Panadol chahiye'), null);
  assert.equal(detect('theek hai Panadol'), null);
  // 'hai' alone is not a confirmation.
  assert.equal(detect('hai'), null);
  assert.equal(detect('ok 500mg'), null);
});

// ---------------------------------------------------------------------------
// 3. Pure recogniser — negation / correction (§19)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) negation: exact canonical phrase, approved variants, case + punctuation', () => {
  const detect = intents.detectConversationalIntent;
  assert.deepEqual(detect('nahi'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('nahin'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('nai'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('nhi'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('nahi chahiye'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('nai chahiye'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('ye nahi'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('yeh nahi'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('wo wali'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('doosri wali'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('dusri wali'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('galat wali'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('galat product'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('galat product hai'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('badal dein'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('Nahi, doosri wali'), { intent: 'negation', thanks: false });
  assert.deepEqual(detect('NAHI!'), { intent: 'negation', thanks: false });
  // Negation that also thanks carries the flag for the polite close.
  assert.deepEqual(detect('Nahi chahiye, shukriya'), { intent: 'negation', thanks: true });
  assert.deepEqual(detect('nahi chahiye, thanks'), { intent: 'negation', thanks: true });
});

test('(B2.2-RU-P2) negation: near-misses are NOT bare negation', () => {
  const detect = intents.detectConversationalIntent;
  // "No, I want Panadol" is a product inquiry (correction TO a
  // product), not a bare negation — the product token disqualifies it.
  assert.equal(detect('nahi, Panadol chahiye'), null);
  // Bare 'na' alone is ambiguous (particle or 'no') — not a marker.
  assert.equal(detect('na'), null);
  assert.equal(detect('nahi 2'), null);
});

// ---------------------------------------------------------------------------
// 4. Pure recogniser — farewell (§20) + small talk (§21)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) farewell: exact canonical phrase, approved variants, case + punctuation', () => {
  const detect = intents.detectConversationalIntent;
  assert.deepEqual(detect('khuda hafiz'), { intent: 'farewell' });
  assert.deepEqual(detect('khuda hafz'), { intent: 'farewell' });
  assert.deepEqual(detect('allah hafiz'), { intent: 'farewell' });
  assert.deepEqual(detect('allah hafz'), { intent: 'farewell' });
  assert.deepEqual(detect('phir milenge'), { intent: 'farewell' });
  assert.deepEqual(detect('bye'), { intent: 'farewell' });
  assert.deepEqual(detect('goodbye'), { intent: 'farewell' });
  assert.deepEqual(detect('Allah Hafiz'), { intent: 'farewell' });
  assert.deepEqual(detect('BYE!'), { intent: 'farewell' });
  assert.deepEqual(detect('Khuda Hafiz.'), { intent: 'farewell' });
});

test('(B2.2-RU-P2) farewell: near-misses are NOT farewell', () => {
  const detect = intents.detectConversationalIntent;
  // One half of the pair alone can be a name — the pair is required.
  assert.equal(detect('hafiz'), null);
  assert.equal(detect('allah'), null);
  assert.equal(detect('khuda hafiz Panadol'), null);
});

test('(B2.2-RU-P2) small talk: exact canonical phrase, approved variants, case + punctuation', () => {
  const detect = intents.detectConversationalIntent;
  assert.deepEqual(detect('kya haal hai'), { intent: 'small_talk' });
  assert.deepEqual(detect('kia haal hai'), { intent: 'small_talk' });
  assert.deepEqual(detect('kya hal hai'), { intent: 'small_talk' });
  assert.deepEqual(detect('aap kaise hain'), { intent: 'small_talk' });
  assert.deepEqual(detect('ap kaise hain'), { intent: 'small_talk' });
  assert.deepEqual(detect('aap kesy hain'), { intent: 'small_talk' });
  assert.deepEqual(detect('main theek hoon'), { intent: 'small_talk' });
  assert.deepEqual(detect('mein theek hoon'), { intent: 'small_talk' });
  assert.deepEqual(detect('main thik hoon'), { intent: 'small_talk' });
  assert.deepEqual(detect('theek hoon'), { intent: 'small_talk' });
  assert.deepEqual(detect('alhamdulillah'), { intent: 'small_talk' });
  assert.deepEqual(detect('alhumdulillah'), { intent: 'small_talk' });
  assert.deepEqual(detect('kya chal raha hai'), { intent: 'small_talk' });
  assert.deepEqual(detect('kia chal raha hai'), { intent: 'small_talk' });
  assert.deepEqual(detect('sab theek hai'), { intent: 'small_talk' });
  assert.deepEqual(detect('Kya haal hai?'), { intent: 'small_talk' });
  assert.deepEqual(detect('Aap kaise hain?'), { intent: 'small_talk' });
});

test('(B2.2-RU-P2) small talk: near-misses are NOT small talk', () => {
  const detect = intents.detectConversationalIntent;
  assert.equal(detect('kya haal hai Panadol?'), null);
  assert.equal(detect('haal'), null);
  assert.equal(detect('kya haal hai 500mg'), null);
});

// ---------------------------------------------------------------------------
// 5. Pure recogniser — delivery / payment (§22) + human support (§15)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) delivery/payment: every spec example + approved variants', () => {
  const detect = intents.detectConversationalIntent;
  assert.deepEqual(detect('delivery hai?'), { intent: 'delivery' });
  assert.deepEqual(detect('ghar delivery karte hain?'), { intent: 'delivery' });
  assert.deepEqual(detect('ghr delivery karte hain?'), { intent: 'delivery' });
  assert.deepEqual(detect('kitna delivery charge hai?'), { intent: 'delivery' });
  assert.deepEqual(detect('cash on delivery hai?'), { intent: 'payment' });
  assert.deepEqual(detect('online payment hai?'), { intent: 'payment' });
  assert.deepEqual(detect('payment kaise karni hai?'), { intent: 'payment' });
  assert.deepEqual(detect('udhaar mil sakta hai?'), { intent: 'payment' });
  assert.deepEqual(detect('udhar mil sakta hai?'), { intent: 'payment' });
  assert.deepEqual(detect('Delivery hai?'), { intent: 'delivery' });
  assert.deepEqual(detect('Ghar delivery karte hain?'), { intent: 'delivery' });
});

test('(B2.2-RU-P2) delivery/payment: near-misses are NOT delivery/payment', () => {
  const detect = intents.detectConversationalIntent;
  // A product token makes it a product inquiry, not a delivery question.
  assert.equal(detect('Panadol delivery chahiye'), null);
  assert.equal(detect('delivery Panadol'), null);
  // Bare 'delivery' has no question pattern — clarify, do not guess.
  assert.equal(detect('delivery'), null);
  assert.equal(detect('payment'), null);
});

test('(B2.2-RU-P2) human support: request to talk to staff', () => {
  const detect = intents.detectConversationalIntent;
  assert.deepEqual(detect('staff se baat karni hai'), { intent: 'human_support' });
  assert.deepEqual(detect('insaan se baat karni hai'), { intent: 'human_support' });
  assert.deepEqual(detect('agent se baat karni hai'), { intent: 'human_support' });
  assert.deepEqual(detect('call karein'), { intent: 'human_support' });
  assert.deepEqual(detect('staff'), { intent: 'human_support' });
});

test('(B2.2-RU-P2) human support: near-misses are NOT human support', () => {
  const detect = intents.detectConversationalIntent;
  assert.equal(detect('staff Panadol'), null);
  assert.equal(detect('call Panadol'), null);
});

// ---------------------------------------------------------------------------
// 6. Pure recogniser — product names are never conversational
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) product inquiries and strengths are never conversational intents', () => {
  const detect = intents.detectConversationalIntent;
  assert.equal(detect('Panadol chahiye'), null);
  assert.equal(detect('Novidat tablet chahiye'), null);
  assert.equal(detect('Brufen 400mg'), null);
  assert.equal(detect('Calpol chahiye'), null);
  assert.equal(detect('Getformin 2/500mg'), null);
  assert.equal(detect('2'), null);
  assert.equal(detect('Novidat'), null);
  assert.equal(detect('Panadol 500mg'), null);
  assert.equal(detect(''), null);
  assert.equal(detect(null), null);
});

// ---------------------------------------------------------------------------
// 7. Edge strip — pleasantries never enter product matching
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) stripEdgeDiscourseTokens: edges only, middle untouched, never empty', () => {
  const strip = intents.stripEdgeDiscourseTokens;
  assert.equal(strip('Assalam o alaikum, mujhe Panadol chahiye'), 'mujhe panadol chahiye');
  assert.equal(strip('Shukriya, Panadol chahiye'), 'panadol chahiye');
  assert.equal(strip('Panadol chahiye, shukriya'), 'panadol chahiye');
  assert.equal(strip('AOA Panadol chahiye'), 'panadol chahiye');
  assert.equal(strip('Haan, Panadol chahiye'), 'panadol chahiye');
  assert.equal(strip('Thank you, Panadol chahiye'), 'panadol chahiye');
  assert.equal(strip('Ok Panadol 500mg'), 'panadol 500mg');
  assert.equal(strip('Ji, Panadol chahiye'), 'panadol chahiye');
  assert.equal(strip('Assalam o alaikum, one pack price?'), 'one pack price');
  // Leading correction marker in front of a product inquiry.
  assert.equal(strip('Nahi, Panadol chahiye'), 'panadol chahiye');
  assert.equal(strip('Ye nahi, Panadol chahiye'), 'panadol chahiye');
  // Trailing 'nahi' is a refusal, never stripped: "Panadol nahi
  // chahiye" must not become a Panadol inquiry.
  assert.equal(strip('Panadol nahi chahiye'), 'panadol nahi chahiye');
  // No strippable edge: unchanged.
  assert.equal(strip('Panadol chahiye'), 'panadol chahiye');
  assert.equal(strip('Novidat tablet chahiye'), 'novidat tablet chahiye');
  // Everything stripped: '' (caller falls back to the original text).
  assert.equal(strip('shukriya'), '');
  assert.equal(strip('hello'), '');
  assert.equal(strip('Assalam o alaikum'), '');
});

// ---------------------------------------------------------------------------
// 8. Engine — thanks (§17)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) engine thanks-only: exact reply, clarified, no product matching', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Bohat shukriya');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  assert.equal(r.send.calls[0].message, THANKS_REPLY);
  assert.equal(r.logs[0].intent, 'thanks');
  assert.equal(r.logs[0].selected_product_id, null);
  assert.doesNotMatch(r.send.calls[0].message, /stock mein nahi mila/);
  assert.equal(await contextRow(phone), null);
  assert.equal(await selectionRow(phone), null);
});

test('(B2.2-RU-P2) engine thanks after a product answer: thanks reply, B1 context preserved', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Calpol chahiye');
  assert.equal(first.res.decision, 'answered');
  assert.ok(await contextRow(phone), 'product answer establishes context');
  const r = await ask(phone, 'Bohat shukriya');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message, THANKS_REPLY);
  assert.equal(r.logs[0].intent, 'thanks');
  assert.ok(await contextRow(phone), 'thanks must not replace B1 product context');
});

test('(B2.2-RU-P2) engine thanks with a pending selection: thanks reply, list untouched, digit still resolves', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before);
  const r = await ask(phone, 'thank you');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message, THANKS_REPLY);
  assert.doesNotMatch(r.send.calls[0].message, /stock mein nahi mila/);
  const kept = await selectionRow(phone);
  assert.ok(kept, '"thank you" must not destroy the pending selection');
  assert.deepEqual(selectionIds(kept), selectionIds(before));
  assert.equal(kept.expires_at, before.expires_at, 'thanks never moves the expiry');
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

// ---------------------------------------------------------------------------
// 9. Engine — confirmation (§18)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) engine confirmation with no context: polite acknowledgement, no product answer', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'haan');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  assert.equal(r.send.calls[0].message, CONFIRMATION_REPLY);
  assert.equal(r.logs[0].intent, 'confirmation');
  assert.equal(r.logs[0].selected_product_id, null);
});

test('(B2.2-RU-P2) engine confirmation with a pending selection: acknowledged, list untouched, digit still resolves', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before);
  const r = await ask(phone, 'ok');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message, CONFIRMATION_REPLY);
  const kept = await selectionRow(phone);
  assert.ok(kept, '"ok" must never consume a pending selection');
  assert.deepEqual(selectionIds(kept), selectionIds(before));
  assert.equal(kept.expires_at, before.expires_at);
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2-RU-P2) engine confirmation after a partial reply: acknowledged, never an order or approval', async () => {
  const phone = freshPhone();
  // Calpol has 500 units; 10 packs (1,000 units) is a partial reply.
  const first = await ask(phone, 'Calpol 10 packs');
  assert.equal(first.res.decision, 'answered');
  assert.match(first.send.calls[0].message, /sirf 5 pack \(500 units\) mojood hain/);
  const r = await ask(phone, 'haan');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message, CONFIRMATION_REPLY);
  assert.doesNotMatch(r.send.calls[0].message, /dastiyab hai/);
});

// ---------------------------------------------------------------------------
// 10. Engine — negation / correction (§19)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) engine negation after a list: SAME list re-shown, never option 2, digit still resolves', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Novidat chahiye');
  assert.equal(first.res.decision, 'clarified');
  const before = await selectionRow(phone);
  assert.ok(before);
  const r = await ask(phone, 'Nahi');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  assert.equal(r.send.calls[0].message, `${NEGATION_RESHOW_PREFIX}\n\n${first.send.calls[0].message}`);
  assert.equal(r.logs[0].intent, 'negation');
  assert.doesNotMatch(r.send.calls[0].message, /dastiyab hai/);
  const kept = await selectionRow(phone);
  assert.ok(kept, '"Nahi" must not destroy the pending selection');
  assert.deepEqual(selectionIds(kept), selectionIds(before));
  assert.equal(kept.expires_at, before.expires_at, 're-showing never moves the expiry');
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2-RU-P2) engine negation "Nahi, doosri wali": re-show, never silently select option 2', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before);
  const r = await ask(phone, 'Nahi, doosri wali');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message, `${NEGATION_RESHOW_PREFIX}\n\n${first.send.calls[0].message}`);
  assert.doesNotMatch(r.send.calls[0].message, /dastiyab hai/);
  const kept = await selectionRow(phone);
  assert.ok(kept, '"doosri wali" must not select option 2');
  assert.deepEqual(selectionIds(kept), selectionIds(before));
  // The customer can still pick option 2 explicitly with a digit.
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2-RU-P2) engine negation after an expired list: existing expiry behaviour', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  assert.ok(await selectionRow(phone));
  await pool.query(
    'UPDATE whatsapp_pending_selections SET expires_at = ? WHERE shop_id = 1 AND phone = ?',
    [Math.floor(Date.now() / 1000) - 60, phone],
  );
  const r = await ask(phone, 'Nahi');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message, EXPIRED_REPLY);
  assert.equal(r.logs[0].intent, 'selection_expired');
});

test('(B2.2-RU-P2) engine negation after a product identification: ask for the correct product, context cleared', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Calpol chahiye');
  assert.equal(first.res.decision, 'answered');
  assert.ok(await contextRow(phone), 'product answer establishes context');
  const r = await ask(phone, 'Ye nahi chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message, CORRECTION_REPLY);
  assert.equal(r.logs[0].intent, 'negation');
  assert.equal(await contextRow(phone), null, 'a rejected product must not keep answering follow-ups');
  // A follow-up now asks for the product name instead of answering
  // about the rejected product.
  const fu = await ask(phone, 'qeemat kya hai?');
  assert.match(fu.send.calls[0].message, /Barah-e-karam batayein ke aap ko kaunsi product chahiye/);
});

test('(B2.2-RU-P2) engine negation with no context: polite acknowledgement, do not push', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Nahi chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message, NEGATION_NO_CONTEXT_REPLY);
  assert.equal(r.logs[0].intent, 'negation');
  assert.equal(await selectionRow(phone), null);
  assert.equal(await contextRow(phone), null);
});

test('(B2.2-RU-P2) engine negation + thanks with no list: polite close, never a product push', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Nahi chahiye, shukriya');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message, THANKS_REPLY);
  assert.equal(r.logs[0].intent, 'thanks');
  assert.doesNotMatch(r.send.calls[0].message, /stock mein nahi mila/);
});

test('(B2.2-RU-P2) engine "Nahi, Panadol chahiye" after a list: a correction TO a product supersedes', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before);
  const r = await ask(phone, 'Nahi, Panadol chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.match(r.send.calls[0].message, /Aap ko kaunsi PANADOL product chahiye\?/);
  assert.match(r.send.calls[0].message, /1\. PANADOL TABLET 500MG \(Pack of 200\)/);
  const after = await selectionRow(phone);
  assert.ok(after);
  assert.equal(after.inquiry, 'panadol chahiye', 'the new inquiry replaces the old list');
});

// ---------------------------------------------------------------------------
// 11. Engine — farewell (§20) + greeting-with-product (Flow A)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) engine farewell: exact reply, never a product inquiry', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Allah hafiz');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  assert.equal(r.send.calls[0].message, FAREWELL_REPLY);
  assert.equal(r.logs[0].intent, 'farewell');
  assert.equal(r.logs[0].selected_product_id, null);
  assert.doesNotMatch(r.send.calls[0].message, /dastiyab|stock mein nahi mila/);
});

test('(B2.2-RU-P2) engine farewell with a pending selection: farewell reply, list untouched', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before);
  const r = await ask(phone, 'khuda hafiz');
  assert.equal(r.send.calls[0].message, FAREWELL_REPLY);
  const kept = await selectionRow(phone);
  assert.ok(kept, 'farewell must not destroy the pending selection');
  assert.deepEqual(selectionIds(kept), selectionIds(before));
  const ok = await ask(phone, '2');
  assert.equal(ok.res.decision, 'answered');
  assert.match(ok.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2-RU-P2) engine greeting + product (Flow A): greeting stripped, product listed', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Assalam o alaikum, mujhe Panadol chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message,
    'Aap ko kaunsi PANADOL product chahiye?\n\n' +
    '1. PANADOL TABLET 500MG (Pack of 200)\n' +
    '2. PANADOL TABLET CF (Pack of 100)\n\n' +
    'Barah-e-karam option ka number bhejein.');
  const row = await selectionRow(phone);
  assert.ok(row, 'the list persists a pending selection');
  assert.equal(row.inquiry, 'mujhe panadol chahiye');
});

test('(B2.2-RU-P2) engine greeting + follow-up: stripped greeting still reaches the context product', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Calpol chahiye');
  assert.equal(first.res.decision, 'answered');
  const r = await ask(phone, 'Assalam o alaikum, one pack price?');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send.calls[0].message, /CALPOL TABLET 500MG dastiyab hai/);
  assert.match(r.send.calls[0].message, /kul Rs 500\.00 1 pack ke liye/);
});

// ---------------------------------------------------------------------------
// 12. Engine — small talk (§21)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) engine small talk: brief reply, never a product inquiry, never claims to be human', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Kya haal hai?');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  assert.equal(r.send.calls[0].message, SMALL_TALK_REPLY);
  assert.equal(r.logs[0].intent, 'small_talk');
  assert.equal(r.logs[0].selected_product_id, null);
  assert.doesNotMatch(r.send.calls[0].message, /main theek hoon|stock mein nahi mila/);
  const r2 = await ask(phone, 'Aap kaise hain?');
  assert.equal(r2.send.calls[0].message, SMALL_TALK_REPLY);
});

test('(B2.2-RU-P2) engine small talk with a pending selection: reply, list untouched', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before);
  const r = await ask(phone, 'Kya haal hai?');
  assert.equal(r.send.calls[0].message, SMALL_TALK_REPLY);
  const kept = await selectionRow(phone);
  assert.ok(kept, 'small talk must not destroy the pending selection');
  assert.deepEqual(selectionIds(kept), selectionIds(before));
});

// ---------------------------------------------------------------------------
// 13. Engine — delivery / payment handover (§22)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) engine delivery: exact handover, no invented delivery claims', async () => {
  const phone = freshPhone();
  for (const body of ['Ghar delivery karte hain?', 'Delivery hai?', 'Kitna delivery charge hai?']) {
    const r = await ask(phone, body);
    assert.equal(r.res.decision, 'clarified');
    assert.equal(r.send.calls[0].message, DELIVERY_REPLY);
    assert.equal(r.logs[0].intent, 'delivery');
    assert.doesNotMatch(r.send.calls[0].message, /Rs \d|charge .* Rs|free delivery|delivery .* (available|milegi)/i);
    assert.equal(r.logs[0].selected_product_id, null);
  }
});

test('(B2.2-RU-P2) engine payment: exact handover, no invented payment claims', async () => {
  const phone = freshPhone();
  for (const body of ['Cash on delivery hai?', 'Online payment hai?', 'Payment kaise karni hai?', 'Udhaar mil sakta hai?']) {
    const r = await ask(phone, body);
    assert.equal(r.res.decision, 'clarified');
    assert.equal(r.send.calls[0].message, DELIVERY_REPLY);
    assert.equal(r.logs[0].intent, 'payment');
    assert.doesNotMatch(r.send.calls[0].message, /Rs \d|online payment .* (hai|available)|udhaar .* (milega|diya)/i);
    assert.equal(r.logs[0].selected_product_id, null);
  }
});

// ---------------------------------------------------------------------------
// 14. Engine — medical handover, new Roman Urdu sentences (§23)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) engine medical: every spec sentence gets the exact handover, never advice', async () => {
  const phone = freshPhone();
  for (const body of [
    'dawa kisliye hai?',
    'dose kya hai?',
    'kitni khurak leni hai?',
    'kaise istemal karni hai?',
    'side effect kya hain?',
    'kab leni hai?',
  ]) {
    const r = await ask(phone, body);
    assert.equal(r.res.decision, 'clarified', body);
    assert.equal(r.send.calls[0].message, MEDICAL_REPLY, body);
    assert.equal(r.logs[0].intent, 'medical_handover', body);
    assert.equal(r.logs[0].selected_product_id, null, body);
    assert.doesNotMatch(r.send.calls[0].message, /dose .* (tablet|mg)|khurak .* (tablet|mg)|len(a|i) .* (tablet|mg)/i);
  }
});

test('(B2.2-RU-P2) engine medical with a pending selection: handover, list untouched', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before);
  const r = await ask(phone, 'Is ki dose kya hai?');
  assert.equal(r.send.calls[0].message, MEDICAL_REPLY);
  const kept = await selectionRow(phone);
  assert.ok(kept, 'a medical question must not destroy the pending selection');
  assert.deepEqual(selectionIds(kept), selectionIds(before));
});

// ---------------------------------------------------------------------------
// 15. Engine — human support (§15) + unknown (sanity)
// ---------------------------------------------------------------------------

test('(B2.2-RU-P2) engine human support: staff handover reply', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Staff se baat karni hai');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  assert.equal(r.send.calls[0].message, STAFF_REPLY);
  assert.equal(r.logs[0].intent, 'human_support');
  assert.equal(r.logs[0].selected_product_id, null);
});

test('(B2.2-RU-P2) engine human support with a pending selection: handover, list untouched', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const before = await selectionRow(phone);
  assert.ok(before);
  const r = await ask(phone, 'call karein');
  assert.equal(r.send.calls[0].message, STAFF_REPLY);
  const kept = await selectionRow(phone);
  assert.ok(kept, 'a human-support request must not destroy the pending selection');
  assert.deepEqual(selectionIds(kept), selectionIds(before));
});

test('(B2.2-RU-P2) engine unknown message still clarifies (no regression)', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'xyzabc');
  assert.equal(r.res.decision, 'clarified');
  assert.match(r.send.calls[0].message, /humein "xyzabc" hamare stock mein nahi mila/);
});

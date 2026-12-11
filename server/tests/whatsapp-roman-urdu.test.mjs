// WhatsApp B2.2-RU — Roman Urdu First Language tests.
//
// Dedicated corpus (prompt section 11): product inquiries, spelling
// variations, availability, prices/quantities, strength-vs-quantity
// safety, conversation context, variant selection, mixed language and
// safety cases — on actual catalogue fixtures and a disposable SQLite
// DB, with a stubbed sendFn. No real messages are ever sent.
//
// Fixture note: Panadol here is seeded with the CORRECTED unit price
// 3.81 (1 pack Rs 762.00, 2 packs Rs 1,524.00, 3 packs Rs 2,286.00,
// 5 packs Rs 3,810.00) — never the superseded 3.8146 / 762.92 fixture.
// The stored pack_sale_price (762.92) is seeded deliberately so the
// tests prove it is never quoted.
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
const TEST_RUN = `wa-roman-urdu-${process.pid}`;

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
const { parseInquiry } = require('../src/services/whatsappProductMatch');
const { parseFollowUp } = require('../src/services/whatsappConversationContext');

let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(3000000 + phoneSeq)}`;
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

let panadolId;
let panadolCfId;
let calpolId;
let disprinId;
let brufen400Id;
let brufen200Id;
let novidatIds = [];
let oosId;
let nopriceId;
let ruselfefoId;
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
  const pid = providerId || `RU-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'received', ?)",
    [pid, remoteJid || `${phone}@s.whatsapp.net`, phone, direction, messageType, body, ts, source],
  );
  return { id: res.insertId, providerId: pid };
}

async function claimedJob({ phone = freshPhone(), body, ts, ...rest }) {
  const msg = await inbound({ phone, body, ts, ...rest });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'roman-urdu-test-worker');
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

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Roman Urdu Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Roman Urdu Test Brand')");
  testBrandId = brandRes.insertId;
  // Panadol with the CORRECTED unit price 3.81 (stored pack 762.92 is
  // seeded on purpose — it must never be quoted).
  panadolId = await insertProduct({ name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 6773, packPrice: 762.92, unitPrice: 3.81, barcode: 'RU-PAN-500' });
  panadolCfId = await insertProduct({ name: 'PANADOL TABLET CF', packSize: 100, quantity: 100, packPrice: 1000, unitPrice: 10, barcode: 'RU-PAN-CF' });
  calpolId = await insertProduct({ name: 'CALPOL TABLET 500MG', packSize: 100, quantity: 500, packPrice: 500, unitPrice: 5, barcode: 'RU-CAL-500' });
  disprinId = await insertProduct({ name: 'DISPRIN TABLET', packSize: 10, quantity: 200, packPrice: 20, unitPrice: 2, barcode: 'RU-DIS-1' });
  // Real-catalogue style names (400MG TAB, not 400 TABLET) so strength
  // narrowing works exactly as on the live DB.
  brufen400Id = await insertProduct({ name: 'BRUFEN 400MG TAB', packSize: 100, quantity: 500, packPrice: 800, unitPrice: 8, barcode: 'RU-BRU-400' });
  brufen200Id = await insertProduct({ name: 'BRUFEN 200MG TAB', packSize: 100, quantity: 300, packPrice: 450, unitPrice: 4.5, barcode: 'RU-BRU-200' });
  const novidatSeed = [
    ['NOVIDAT SUSPENTION 125 5ML60ML', 1, 50, 500, 500],
    ['NOVIDAT SUSPENTION 250 5ML60ML', 1, 50, 900, 900],
    ['NOVIDAT 200MG INJECTION 100ML', 1, 40, 1200, 1200],
    ['NOVIDAT INJECTION DS 400MG', 1, 40, 1500, 1500],
    ['NOVIDAT TABLET 250MG', 10, 300, 250, 25],
    ['NOVIDAT TABLET 500MG', 10, 300, 500, 50],
  ];
  for (const [name, packSize, quantity, packPrice, unitPrice] of novidatSeed) {
    novidatIds.push(await insertProduct({ name, packSize, quantity, packPrice, unitPrice, barcode: `RU-NOV-${novidatIds.length}` }));
  }
  oosId = await insertProduct({ name: 'TEST RU OUTOFSTOCK TABLET', packSize: 100, quantity: 0, packPrice: 1000, unitPrice: 10, barcode: 'RU-OOS-1' });
  nopriceId = await insertProduct({ name: 'TEST RU NOPRICE TABLET', packSize: 10, quantity: 50, packPrice: null, unitPrice: null, barcode: 'RU-NOPRICE-1' });
  // FEFO pair: two live batches at different retail unit prices.
  ruselfefoId = await insertProduct({ name: 'RUSELFEFO 100MG TABLET', packSize: 100, quantity: 200, packPrice: 1100, unitPrice: 11, barcode: 'RU-FEFO-100' });
  await pool.query(
    "INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_sale_price, unit_sale_price) VALUES (?, 'RU-FEFO-A', '2027-06-01', 100, 1000, 10)",
    [ruselfefoId],
  );
  await pool.query(
    "INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_sale_price, unit_sale_price) VALUES (?, 'RU-FEFO-B', '2028-06-01', 100, 1200, 12)",
    [ruselfefoId],
  );
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// 1. Normalisation (pure — whatsappRomanUrdu.normalizeMessage)
// ---------------------------------------------------------------------------

test('(B2.2-RU) normalisation: spelling variants map to the canonical form', () => {
  assert.equal(romanUrdu.normalizeMessage('Panadol chahye'), 'panadol chahiye');
  assert.equal(romanUrdu.normalizeMessage('Panadol chahie'), 'panadol chahiye');
  assert.equal(romanUrdu.normalizeMessage('Panadol chaiye'), 'panadol chahiye');
  assert.equal(romanUrdu.normalizeMessage('Aik pack kitne ka he?'), '1 pack kitne ka hai');
  assert.equal(romanUrdu.normalizeMessage('Kitna stock hai?'), 'kitne stock hai');
  assert.equal(romanUrdu.normalizeMessage('Milay gi?'), 'mil jayegi');
  assert.equal(romanUrdu.normalizeMessage('Mil jaegi?'), 'mil jayegi');
  // Phase 1: normalizeMessage applies the FULL variant map, so
  // "keemat" maps to its canonical "qeemat" (and "kimat"/"kemat" too).
  assert.equal(romanUrdu.normalizeMessage('Iski keemat kya hai?'), 'iski qeemat kya hai');
  // Already-canonical variants are NOT re-mapped (no drift).
  assert.equal(romanUrdu.normalizeMessage('Iski qeemat kya hai?'), 'iski qeemat kya hai');
  // 'ik' before 'packet' converts to a digit — that IS the conversion
  // working, not a spelling failure.
  assert.equal(romanUrdu.normalizeMessage('Ik packet ka daam?'), '1 packet ka daam');
});

test('(B2.2-RU) normalisation: number words become digits ONLY before a unit word', () => {
  assert.equal(romanUrdu.normalizeMessage('Do pack chahiye'), '2 pack chahiye');
  assert.equal(romanUrdu.normalizeMessage('Teen packet de dein'), '3 packet de dein');
  assert.equal(romanUrdu.normalizeMessage('Mujhe paanch packs chahiye'), 'mujhe 5 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('Aath pack chahiye'), '8 pack chahiye');
  assert.equal(romanUrdu.normalizeMessage('Barah pack chahiye'), '12 pack chahiye');
  assert.equal(romanUrdu.normalizeMessage('Chay pack chahiye'), '6 pack chahiye');
  assert.equal(romanUrdu.normalizeMessage('Cheh pack chahiye'), '6 pack chahiye');
  assert.equal(romanUrdu.normalizeMessage('Gyarah pack chahiye'), '11 pack chahiye');
  assert.equal(romanUrdu.normalizeMessage('One pack ki qeemat?'), '1 pack ki qeemat');
  assert.equal(romanUrdu.normalizeMessage('Two packs chahiye'), '2 packs chahiye');
  // No unit word after the number word: untouched.
  assert.equal(romanUrdu.normalizeMessage('Do you have Panadol?'), 'do you have panadol');
  assert.equal(romanUrdu.normalizeMessage('Mujhe do chahiye'), 'mujhe do chahiye');
  assert.equal(romanUrdu.normalizeMessage('Do'), 'do');
  // Strength digits are never touched.
  assert.equal(romanUrdu.normalizeMessage('Brufen 400 tablet'), 'brufen 400 tablet');
  assert.equal(romanUrdu.normalizeMessage('Brufen 400mg do packs'), 'brufen 400mg 2 packs');
  // Product names, strengths and forms are never changed.
  assert.equal(romanUrdu.normalizeMessage('Novidat tablet 500mg'), 'novidat tablet 500mg');
  assert.equal(romanUrdu.normalizeMessage('Panadol 500mg'), 'panadol 500mg');
  // Idempotent.
  assert.equal(romanUrdu.normalizeMessage(romanUrdu.normalizeMessage('Do pack chahye?')), '2 pack chahiye');
});

test('(B2.2-RU) normalisation + parseInquiry: number-word quantity reaches the matcher', () => {
  const p = parseInquiry(romanUrdu.normalizeMessage('Panadol do pack chahiye'));
  assert.equal(p.quantity, 2);
  assert.equal(p.unit, 'pack');
  // 'chahiye' is not matcher FILLER, so it stays in productText — the
  // matcher's progressive trailing-token drop removes it during matching.
  assert.equal(p.productText, 'panadol chahiye');
  const p2 = parseInquiry(romanUrdu.normalizeMessage('Brufen 400mg do packs'));
  assert.equal(p2.quantity, 2);
  assert.equal(p2.unit, 'pack');
  assert.deepEqual(p2.strengthTokens, ['400mg']);
  assert.equal(p2.productText, 'brufen 400mg');
});

// ---------------------------------------------------------------------------
// 2. Greeting + medical detection (pure)
// ---------------------------------------------------------------------------

test('(B2.2-RU) greeting: only a greeting-only message is a greeting', () => {
  assert.equal(romanUrdu.isGreeting('Assalam o alaikum'), true);
  assert.equal(romanUrdu.isGreeting('Salam'), true);
  assert.equal(romanUrdu.isGreeting('aoa'), true);
  assert.equal(romanUrdu.isGreeting('hello'), true);
  assert.equal(romanUrdu.isGreeting('Wa alaikum assalam'), true);
  assert.equal(romanUrdu.isGreeting('Assalam o alaikum, Novidat chahiye'), false);
  assert.equal(romanUrdu.isGreeting('Panadol chahiye'), false);
  assert.equal(romanUrdu.isGreeting('Shukriya'), false);
  assert.equal(romanUrdu.isGreeting(''), false);
});

test('(B2.2-RU) medical: only the closed dosage/purpose/side-effect patterns match', () => {
  assert.equal(romanUrdu.detectMedicalQuestion('Panadol kis liye hai?'), true);
  assert.equal(romanUrdu.detectMedicalQuestion('Brufen kab lena chahiye?'), true);
  assert.equal(romanUrdu.detectMedicalQuestion('Is ki dose kya hai?'), true);
  assert.equal(romanUrdu.detectMedicalQuestion('Khurak kitni hai?'), true);
  assert.equal(romanUrdu.detectMedicalQuestion('Is ke side effects kya hain?'), true);
  assert.equal(romanUrdu.detectMedicalQuestion('Is se koi nuqsan to nahi?'), true);
  assert.equal(romanUrdu.detectMedicalQuestion('Ye kaise lena hai?'), true);
  // Not medical: product inquiries, availability, price.
  assert.equal(romanUrdu.detectMedicalQuestion('Panadol chahiye'), false);
  assert.equal(romanUrdu.detectMedicalQuestion('Dawa kab milegi?'), false);
  assert.equal(romanUrdu.detectMedicalQuestion('Bukhar ki dawa chahiye'), false);
  assert.equal(romanUrdu.detectMedicalQuestion('Aik pack ki qeemat?'), false);
  assert.equal(romanUrdu.detectMedicalQuestion('Kaise ho?'), false);
  assert.equal(romanUrdu.detectMedicalQuestion(''), false);
});

// ---------------------------------------------------------------------------
// 3. Parser: Roman Urdu edge words + follow-up vocabulary (pure)
// ---------------------------------------------------------------------------

test('(B2.2-RU) parseInquiry: leading Roman Urdu pronouns/particles strip at the edge', () => {
  assert.equal(parseInquiry('Mujhe Brufen 400mg chahiye').productText, 'brufen 400mg chahiye');
  assert.deepEqual(parseInquiry('Mujhe Brufen 400mg chahiye').strengthTokens, ['400mg']);
  assert.equal(parseInquiry('Mujhe Brufen 400mg chahiye').quantity, null);
  assert.equal(parseInquiry('Aap ke paas Calpol hai?').productText, 'calpol');
  assert.equal(parseInquiry('Kya Panadol hai?').productText, 'panadol');
  assert.equal(parseInquiry('Ye Panadol hai?').productText, 'panadol');
  assert.equal(parseInquiry('Panadol hai?').productText, 'panadol');
  // B2.1 limitation FIXED by 'mujhe' in FILLER: the strength-vs-
  // quantity guard judges "precedes" after ignoring leading FILLER
  // words, so "mujhe 2 tablets" is a quantity now.
  const p = parseInquiry('Mujhe 2 tablets chahiye');
  assert.equal(p.quantity, 2);
  assert.equal(p.unit, 'unit');
  assert.equal(p.productText, 'chahiye');
});

test('(B2.2-RU) parseFollowUp: new Roman Urdu vocabulary + "Kitne packs hain?" is availability', () => {
  assert.deepEqual(parseFollowUp('kitne packs hain?'), { kind: 'availability', packs: null, normalized: 'kitne packs hain' });
  assert.deepEqual(parseFollowUp('iska rate bata dein'), { kind: 'pack_price', packs: 1, normalized: 'iska rate bata dein' });
  assert.deepEqual(parseFollowUp('teen packet de dein'), { kind: 'pack_price', packs: 3, normalized: 'teen packet de dein' });
  assert.deepEqual(parseFollowUp('mil sakti hai?'), { kind: 'availability', packs: null, normalized: 'mil sakti hai' });
  assert.deepEqual(parseFollowUp('abhi mil sakti hai?'), { kind: 'availability', packs: null, normalized: 'abhi mil sakti hai' });
  assert.deepEqual(parseFollowUp('chay pack'), { kind: 'pack_price', packs: 6, normalized: 'chay pack' });
  assert.deepEqual(parseFollowUp('cheh pack'), { kind: 'pack_price', packs: 6, normalized: 'cheh pack' });
  assert.deepEqual(parseFollowUp('gyarah pack'), { kind: 'pack_price', packs: 11, normalized: 'gyarah pack' });
  assert.deepEqual(parseFollowUp('kya ye available hai?'), { kind: 'availability', packs: null, normalized: 'kya ye available hai' });
  // Order-intent / unsupported stay null (B2.1 assertions, still true
  // after the new filler words — 'ye' alone cannot make an order).
  // "aap ke paas hai?" is NOT in this list any more: Phase 1 adds it
  // as an availability phrase (§2.4), so it is availability now.
  assert.equal(parseFollowUp('mujhe ye order chahiye'), null);
  assert.equal(parseFollowUp('order confirm kar dein'), null);
  assert.equal(parseFollowUp('delivery chahiye'), null);
});

// ---------------------------------------------------------------------------
// 4. Greeting + medical (engine)
// ---------------------------------------------------------------------------

test('(B2.2-RU) greeting: "Assalam o alaikum" gets a Roman Urdu greeting, sets no context', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Assalam o alaikum');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  assert.equal(
    r.send.calls[0].message,
    'Wa alaikum assalam! Aap ko kaunsi product chahiye? Barah-e-karam product ka naam aur strength bhejein.',
  );
  assert.equal(await contextRow(phone), null);
  assert.equal(await selectionRow(phone), null);
  assert.equal(r.logs[0].intent, 'greeting');
});

test('(B2.2-RU) greeting with a pending selection does NOT supersede the list', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const rowBefore = await selectionRow(phone);
  assert.ok(rowBefore, 'list persists a selection');
  const g = await ask(phone, 'Assalam o alaikum');
  assert.match(g.send.calls[0].message, /Wa alaikum assalam/);
  const rowAfter = await selectionRow(phone);
  assert.ok(rowAfter, 'greeting must not destroy the pending list');
  assert.deepEqual(selectionIds(rowAfter), selectionIds(rowBefore));
  const r = await ask(phone, '2');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2-RU) medical: dosage/purpose questions get the Roman Urdu handover, never a product answer', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Panadol kis liye hai?');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  assert.equal(
    r.send.calls[0].message,
    // Phase 2 (§23): the spec's exact medical-handover reply.
    'Maazrat, dawa ke istemal ya dose ke bare mein hamari team ya pharmacist se tasdeeq karna zaroori hai. Barah-e-karam un se rabta karein.',
  );
  assert.equal(r.logs[0].intent, 'medical_handover');
  assert.equal(r.logs[0].selected_product_id, null);
  assert.equal(await contextRow(phone), null, 'a medical question never establishes context');
  const r2 = await ask(phone, 'Brufen kab lena chahiye?');
  assert.match(r2.send.calls[0].message, /tasdeeq karna zaroori hai/);
  const r3 = await ask(phone, 'Is ki dose kya hai?');
  assert.match(r3.send.calls[0].message, /tasdeeq karna zaroori hai/);
});

test('(B2.2-RU) medical: "Dawa kab milegi?" is availability, not a medical question', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Dawa kab milegi?');
  assert.equal(r.res.decision, 'clarified');
  // No product token: the not-found reply, NOT the medical handover.
  // (The not-found template mentions the team too, so the negative
  // assertion targets the medical template's distinctive phrase.)
  // Phase 1: the reply quotes the product ("dawa") — "kab milegi"
  // is an availability word, stripped at the matcher's edge, so it no
  // longer appears in the quoted query.
  assert.match(r.send.calls[0].message, /humein "dawa" hamare stock mein nahi mila/);
  assert.doesNotMatch(r.send.calls[0].message, /dawa ke istemal ya dose ke baare mein/);
});

// ---------------------------------------------------------------------------
// 5. Fresh Roman Urdu product inquiries (engine)
// ---------------------------------------------------------------------------

test('(B2.2-RU) fresh inquiry: "Panadol chahiye" sends the Roman Urdu numbered list', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Panadol chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls.length, 1);
  const text = r.send.calls[0].message;
  assert.equal(text,
    'Aap ko kaunsi PANADOL product chahiye?\n\n' +
    '1. PANADOL TABLET 500MG (Pack of 200)\n' +
    '2. PANADOL TABLET CF (Pack of 100)\n\n' +
    'Barah-e-karam option ka number bhejein.');
  const row = await selectionRow(phone);
  assert.ok(row, 'the list persists a pending selection');
  assert.equal(row.inquiry, 'panadol chahiye');
  assert.equal(await contextRow(phone), null, 'a list must not establish follow-up context');
});

test('(B2.2-RU) fresh inquiry: "Mujhe Novidat chahiye" lists the Novidat variants', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Mujhe Novidat chahiye');
  assert.equal(r.res.decision, 'clarified');
  const text = r.send.calls[0].message;
  assert.match(text, /Aap ko kaunsi NOVIDAT product chahiye\?/);
  assert.match(text, /1\. NOVIDAT 200MG INJECTION 100ML/);
  assert.match(text, /6\. NOVIDAT TABLET 500MG \(Pack of 10\)/);
  assert.match(text, /Barah-e-karam option ka number bhejein\./);
});

test('(B2.2-RU) fresh inquiry: "Aap ke paas Calpol hai?" identifies the single variant', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Aap ke paas Calpol hai?');
  assert.equal(r.res.decision, 'answered');
  assert.equal(
    r.send.calls[0].message,
    'Ji, CALPOL TABLET 500MG dastiyab hai. Hamare paas 5 pack (500 units) mojood hain. Qeemat: Rs 5.00 per unit.',
  );
  assert.doesNotMatch(r.send.calls[0].message, /is available|We have|in stock/);
});

test('(B2.2-RU) fresh inquiry: "Disprin mil sakti hai?" identifies Disprin', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Disprin mil sakti hai?');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send.calls[0].message, /Ji, DISPRIN TABLET dastiyab hai\./);
  assert.match(r.send.calls[0].message, /20 pack \(200 units\) mojood hain/);
});

test('(B2.2-RU) fresh inquiry: "Novidat tablet chahiye" lists only the tablets', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Novidat tablet chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(r.send.calls[0].message,
    'Aap ko kaunsi NOVIDAT TABLET product chahiye?\n\n' +
    '1. NOVIDAT TABLET 250MG (Pack of 10)\n' +
    '2. NOVIDAT TABLET 500MG (Pack of 10)\n\n' +
    'Barah-e-karam option ka number bhejein.');
});

test('(B2.2-RU) fresh inquiry: spelling variants "chahye / chahie / chaiye" all list Panadol', async () => {
  for (const body of ['Panadol chahye', 'Panadol chahie', 'Panadol chaiye']) {
    const phone = freshPhone();
    const r = await ask(phone, body);
    assert.equal(r.res.decision, 'clarified', body);
    assert.match(r.send.calls[0].message, /Aap ko kaunsi PANADOL product chahiye\?/, body);
  }
});

test('(B2.2-RU) fresh inquiry: "Panadol 500mg do pack chahiye" prices 2 packs at Rs 1,524.00', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Panadol 500mg do pack chahiye');
  assert.equal(r.res.decision, 'answered');
  const text = r.send.calls[0].message;
  assert.match(text, /Ji, PANADOL TABLET 500MG dastiyab hai\./);
  assert.match(text, /Aap ne 2 pack \(400 units\) manga hai/);
  assert.match(text, /kul Rs 1,524\.00 2 pack ke liye/);
  assert.doesNotMatch(text, /762\.92/, 'the stored pack price is never quoted');
  assert.equal(r.logs[0].requested_packs, 2);
  assert.equal(r.logs[0].requested_quantity, 400);
});

test('(B2.2-RU) fresh inquiry: "Mujhe paanch packs chahiye" with no product asks which product', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Mujhe paanch packs chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.equal(
    r.send.calls[0].message,
    'Barah-e-karam batayein ke aap ko kaunsi product chahiye — product ka naam aur strength?',
  );
});

// ---------------------------------------------------------------------------
// 6. Strength vs quantity safety (engine)
// ---------------------------------------------------------------------------

test('(B2.2-RU) safety: "Brufen 400 tablet" never becomes 400 tablets', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Brufen 400 tablet');
  // Bare 400 cannot narrow by strength: both variants survive, so the
  // engine lists them — and the log proves no 400-tablet quantity.
  assert.equal(r.res.decision, 'clarified');
  assert.match(r.send.calls[0].message, /Aap ko kaunsi BRUFEN 400 TABLET product chahiye\?/);
  assert.match(r.send.calls[0].message, /1\. BRUFEN 200MG TAB \(Pack of 100\)/);
  assert.match(r.send.calls[0].message, /2\. BRUFEN 400MG TAB \(Pack of 100\)/);
  assert.equal(r.logs[0].requested_quantity, null);
  assert.equal(r.logs[0].requested_packs, null);
});

test('(B2.2-RU) safety: "Brufen 400mg do packs" is strength 400mg + 2 packs', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Brufen 400mg do packs');
  assert.equal(r.res.decision, 'answered');
  const text = r.send.calls[0].message;
  assert.match(text, /Ji, BRUFEN 400MG TAB dastiyab hai\./);
  assert.match(text, /Aap ne 2 pack \(200 units\) manga hai/);
  assert.match(text, /kul Rs 1,600\.00 2 pack ke liye/);
  assert.equal(r.logs[0].requested_quantity, 200);
  assert.equal(r.logs[0].requested_packs, 2);
  assert.equal(r.logs[0].selected_product_id, brufen400Id);
});

test('(B2.2-RU) safety: "Brufen 400mg tablet chahiye" identifies the 400mg tablet', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Brufen 400mg tablet chahiye');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send.calls[0].message, /Ji, BRUFEN 400MG TAB dastiyab hai\./);
  assert.equal(r.logs[0].requested_quantity, null, 'no quantity was asked for');
});

test('(B2.2-RU) safety: "Nahi, doosri wali" never silently selects another variant', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Novidat chahiye');
  const rowBefore = await selectionRow(phone);
  assert.ok(rowBefore);
  const r = await ask(phone, 'Nahi, doosri wali');
  assert.equal(r.res.decision, 'clarified');
  // Phase 2 (§19): after a numbered list, "Nahi, doosri wali"
  // re-shows the SAME list and asks for a number — it never infers
  // the next variant and never selects option 2. The safety point
  // survives: no variant is selected, the list is untouched, and a
  // digit still resolves afterwards.
  assert.equal(
    r.send.calls[0].message,
    `Koi baat nahi. Barah-e-karam list mein se apni required product ka number bhejein.\n\n${first.send.calls[0].message}`,
  );
  assert.equal(r.logs[0].intent, 'negation');
  assert.doesNotMatch(r.send.calls[0].message, /dastiyab hai/);
  const rowAfter = await selectionRow(phone);
  assert.ok(rowAfter, 'the correction attempt must not destroy the pending list');
  assert.deepEqual(selectionIds(rowAfter), selectionIds(rowBefore));
  // The customer can still answer the list with a digit.
  const resolved = await ask(phone, '2');
  assert.equal(resolved.res.decision, 'answered');
  assert.match(resolved.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2-RU) safety: "Sorry, doosri wali chahiye" never guesses a different medicine', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Novidat chahiye');
  const rowBefore = await selectionRow(phone);
  assert.ok(rowBefore);
  const r = await ask(phone, 'Sorry, doosri wali chahiye');
  assert.equal(r.res.decision, 'clarified');
  // Phase 2 (§19): same re-show as "Nahi, doosri wali" — the
  // correction is answered with the same list, never a guessed
  // medicine.
  assert.equal(
    r.send.calls[0].message,
    `Koi baat nahi. Barah-e-karam list mein se apni required product ka number bhejein.\n\n${first.send.calls[0].message}`,
  );
  assert.equal(r.logs[0].intent, 'negation');
  assert.doesNotMatch(r.send.calls[0].message, /dastiyab hai/);
  assert.ok(await selectionRow(phone), 'the pending list survives the correction attempt');
});

test('(B2.2-RU) safety: "500mg wali chahiye" asks again instead of guessing', async () => {
  const phone = freshPhone();
  const r = await ask(phone, '500mg wali chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.match(r.send.calls[0].message, /Maazrat, humein "500mg wali chahiye" hamare stock mein nahi mila/);
  assert.match(r.send.calls[0].message, /spelling check karein/);
});

// ---------------------------------------------------------------------------
// 7. Availability, prices and quantities in Roman Urdu (engine, context)
// ---------------------------------------------------------------------------

test('(B2.2-RU) follow-ups: availability phrasings answer from context in Roman Urdu', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  for (const body of ['Dastiyab hai?', 'Mil jayegi?', 'Mil jaegi?', 'Available hai?', 'Stock kitna hai?']) {
    const r = await ask(phone, body);
    assert.equal(r.res.decision, 'answered', body);
    assert.match(r.send.calls[0].message, /Ji, PANADOL TABLET 500MG dastiyab hai\./, body);
    assert.match(r.send.calls[0].message, /33 pack \(6,773 units\) mojood hain/, body);
  }
});

test('(B2.2-RU) follow-ups: "Kitne packs hain?" is a stock question, not a 1-pack request', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const r = await ask(phone, 'Kitne packs hain?');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send.calls[0].message, /Ji, PANADOL TABLET 500MG dastiyab hai\./);
  assert.match(r.send.calls[0].message, /33 pack \(6,773 units\) mojood hain/);
  assert.doesNotMatch(r.send.calls[0].message, /manga hai/, 'the customer did not ask for 1 pack');
});

test('(B2.2-RU) follow-ups: Roman Urdu price phrasings quote the corrected retail price', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const one = await ask(phone, 'Aik pack ki qeemat?');
  assert.match(one.send.calls[0].message, /kul Rs 762\.00 1 pack ke liye/);
  const ek = await ask(phone, 'Ek pack ki keemat?');
  assert.match(ek.send.calls[0].message, /kul Rs 762\.00 1 pack ke liye/);
  const ik = await ask(phone, 'Ik packet ka daam?');
  assert.match(ik.send.calls[0].message, /kul Rs 762\.00 1 pack ke liye/);
  const two = await ask(phone, 'Do pack ka total kitna hoga?');
  assert.match(two.send.calls[0].message, /kul Rs 1,524\.00 2 pack ke liye/);
  const three = await ask(phone, 'Teen packet chahiye');
  assert.match(three.send.calls[0].message, /kul Rs 2,286\.00 3 pack ke liye/);
  const five = await ask(phone, 'Paanch pack ka total?');
  assert.match(five.send.calls[0].message, /kul Rs 3,810\.00 5 pack ke liye/);
  const unit = await ask(phone, 'Per tablet rate kya hai?');
  assert.match(unit.send.calls[0].message, /Qeemat: Rs 3\.81 per unit/);
  const iska = await ask(phone, 'Iska rate bata dein');
  assert.match(iska.send.calls[0].message, /kul Rs 762\.00 1 pack ke liye/);
  for (const r of [one, ek, ik, two, three, five, unit, iska]) {
    assert.doesNotMatch(r.send.calls[0].message, /762\.92/, 'the stored pack price is never quoted');
  }
});

test('(B2.2-RU) follow-ups: partial quantity and no-price answers are Roman Urdu', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const partial = await ask(phone, 'Panadol 500mg 50 packs');
  assert.equal(partial.res.decision, 'answered');
  assert.match(partial.send.calls[0].message, /PANADOL TABLET 500MG ke sirf 33 pack \(6,773 units\) mojood hain/);
  assert.match(partial.send.calls[0].message, /jo aap ke mange hue 50 pack \(10,000 units\) se kam hain/);
  assert.match(partial.send.calls[0].message, /kul Rs 25,805\.13/);
  const phone2 = freshPhone();
  const noprice = await ask(phone2, 'TEST RU NOPRICE TABLET');
  assert.equal(noprice.res.decision, 'answered');
  assert.equal(
    noprice.send.calls[0].message,
    'Ji, TEST RU NOPRICE TABLET dastiyab hai. Hamare paas 5 pack (50 units) mojood hain. Qeemat maloom karne ke liye tasdeeq karein — hum aap ko maujooda qeemat bata denge.',
  );
  const phone3 = freshPhone();
  const oos = await ask(phone3, 'TEST RU OUTOFSTOCK TABLET');
  assert.equal(oos.res.decision, 'answered');
  assert.equal(
    oos.send.calls[0].message,
    'Maazrat, TEST RU OUTOFSTOCK TABLET filhal mojood nahi hai. Kya aap chahte hain ke hamari team aap ki madad kare?',
  );
});

test('(B2.2-RU) follow-ups: FEFO split phrase is Roman Urdu, totals unchanged', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'RUSELFEFO 100MG 2 packs');
  assert.equal(r.res.decision, 'answered');
  const text = r.send.calls[0].message;
  assert.match(text, /Rs 10\.00 per unit pehle 100 units ke liye/);
  assert.match(text, /Rs 12\.00 per unit agle 100 units ke liye/);
  assert.match(text, /kul Rs 2,200\.00 2 pack ke liye/);
  assert.doesNotMatch(text, /for the first|for the next/);
});

// ---------------------------------------------------------------------------
// 8. Variant selection in Roman Urdu (engine)
// ---------------------------------------------------------------------------

test('(B2.2-RU) selection: Roman Urdu list, digit resolves the exact stored variant', async () => {
  const phone = freshPhone();
  const list = await ask(phone, 'Novidat chahiye');
  assert.equal(list.res.decision, 'clarified');
  const rowBefore = await selectionRow(phone);
  const expectedId = selectionIds(rowBefore)[1];
  assert.equal(expectedId, novidatIds[3], 'option 2 is the stored INJECTION DS 400MG id');
  const r = await ask(phone, '2');
  assert.equal(r.res.decision, 'answered');
  assert.equal(
    r.send.calls[0].message,
    'Ji, NOVIDAT INJECTION DS 400MG dastiyab hai. Hamare paas 40 pack (40 units) mojood hain. Qeemat: Rs 1,500.00 per unit.',
  );
  assert.equal(await selectionRow(phone), null, 'the selection is consumed at dispatch');
  const ctx = await contextRow(phone);
  assert.ok(ctx, 'context is set after a successful selection');
  assert.equal(ctx.product_id, novidatIds[3]);
  // Follow-up quantity works after selection.
  const follow = await ask(phone, 'Do packs?');
  assert.match(follow.send.calls[0].message, /kul Rs 3,000\.00 2 pack ke liye/);
});

test('(B2.2-RU) selection: a number WORD does not select a variant', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const rowBefore = await selectionRow(phone);
  assert.ok(rowBefore);
  const r = await ask(phone, 'do');
  assert.equal(r.res.decision, 'clarified');
  // A bare number word is an ambiguous quantity, never a selection.
  assert.match(r.send.calls[0].message, /Barah-e-karam batayein ke aap ko kitne packs chahiye/);
  const rowAfter = await selectionRow(phone);
  assert.ok(rowAfter, 'the number word must not consume the selection');
  assert.deepEqual(selectionIds(rowAfter), selectionIds(rowBefore));
  const resolved = await ask(phone, '2');
  assert.equal(resolved.res.decision, 'answered');
  assert.match(resolved.send.calls[0].message, /NOVIDAT INJECTION DS 400MG dastiyab hai/);
});

test('(B2.2-RU) selection: invalid number and expired selection reply in Roman Urdu', async () => {
  const phone = freshPhone();
  await ask(phone, 'Novidat chahiye');
  const invalid = await ask(phone, '9');
  assert.equal(invalid.res.decision, 'clarified');
  assert.match(invalid.send.calls[0].message, /^Ye option number list mein mojood nahi hai\. Barah-e-karam list mein se sahi number bhejein\./);
  assert.match(invalid.send.calls[0].message, /Aap ko kaunsi NOVIDAT product chahiye\?/);
  assert.match(invalid.send.calls[0].message, /6\. NOVIDAT TABLET 500MG \(Pack of 10\)/);
  assert.ok(await selectionRow(phone), 'an invalid number never consumes the selection');
  // Expire the row, then answer: the expired reply, no resolution.
  await q('UPDATE whatsapp_pending_selections SET expires_at = ? WHERE shop_id = 1 AND phone = ?', [Math.floor(Date.now() / 1000) - 60, phone]);
  const expired = await ask(phone, '2');
  assert.equal(expired.res.decision, 'clarified');
  assert.equal(
    expired.send.calls[0].message,
    'Aap ki selection ka waqt khatam ho gaya hai. Barah-e-karam product ka naam dobara bhejein.',
  );
});

// ---------------------------------------------------------------------------
// 9. Mixed language + English compatibility + safety (engine)
// ---------------------------------------------------------------------------

test('(B2.2-RU) mixed language: English product names with Roman Urdu phrasing', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const one = await ask(phone, 'One pack ki qeemat kya hai?');
  assert.match(one.send.calls[0].message, /kul Rs 762\.00 1 pack ke liye/);
  const two = await ask(phone, 'Two packs chahiye');
  assert.match(two.send.calls[0].message, /kul Rs 1,524\.00 2 pack ke liye/);
  const phone2 = freshPhone();
  const novidat = await ask(phone2, 'Novidat tablet available hai?');
  assert.match(novidat.send.calls[0].message, /Aap ko kaunsi NOVIDAT TABLET product chahiye\?/);
  assert.match(novidat.send.calls[0].message, /1\. NOVIDAT TABLET 250MG \(Pack of 10\)/);
});

test('(B2.2-RU) English still works: English inquiries get Roman Urdu replies', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Do you have PANADOL TABLET 500MG?');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send.calls[0].message, /Ji, PANADOL TABLET 500MG dastiyab hai\./);
  assert.match(r.send.calls[0].message, /33 pack \(6,773 units\) mojood hain/);
  const follow = await ask(phone, 'One pack price?');
  assert.match(follow.send.calls[0].message, /kul Rs 762\.00 1 pack ke liye/);
});

test('(B2.2-RU) safety: automation OFF still prevents any customer-facing send', async () => {
  await setFlag(0);
  try {
    const phone = freshPhone();
    const r = await ask(phone, 'Panadol chahiye');
    assert.equal(r.res.decision, 'skipped');
    assert.equal(r.send.calls.length, 0, 'no reply while automation is OFF');
  } finally {
    await setFlag(1);
  }
});

test('(B2.2-RU) safety: unmatched Roman Urdu gets the Roman Urdu not-found reply', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Zzquill max forte chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.match(r.send.calls[0].message, /Maazrat, humein "zzquill max forte chahiye" hamare stock mein nahi mila/);
  assert.match(r.send.calls[0].message, /spelling check karein — hamari team aap ki madad karegi/);
});

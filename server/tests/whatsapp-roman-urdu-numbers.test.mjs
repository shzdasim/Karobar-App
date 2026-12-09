// WhatsApp B2.2-RU Phase 3 — numbers 13-99 + unit safety (spec §§25-29).
//
//   §25 number lexicon: 87 individual entries (13-99), each reviewed
//       against the Urdu-script chart; no tens+units generator.
//   §26 number collision rules: saat 7 vs saath 60, chay 6 vs chai
//       (tea), das/dus both 10; no h-deletion or vowel deletion on
//       number words; one variant maps to exactly one number.
//   §27 quantity grammar: a number becomes a quantity ONLY in a
//       supported grammar (immediately before a unit word). Bare
//       numbers, "saath hai", "bees rupay" and strengths never parse.
//   §28 unit policy: supported units keep existing conversion; dabba
//       and strip/patta are recognised but never converted.
//   §29 quantity safety + pricing: the required cases, against real
//       fixture products (PANADOL pack_size 200 @ 3.81, BRUFEN 400
//       TABLET pack_size 100 @ 8.00 — stored pack prices deliberately
//       differ from unit x pack, so every total proves FEFO pricing).
//
// Pure tests need no DB. Engine tests mirror the box-followup harness
// (scratch DB, migrate + seed, AUTOMATION_DDL, stub send). No real
// messages are ever sent. The DB copy rule from the variants test
// applies here only to the scratch DB the harness builds itself.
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
const TEST_RUN = `wa-numbers-p3-${process.pid}`;

// NOTE — order matters: the scratch-copy + env vars MUST come before any
// service require (the whatsappStock -> bookerOrders -> ../db chain
// loads db-sqlite and pins SQLITE_PATH at require time).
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
const lexicon = require('../src/services/whatsappRomanUrduLexicon');
const { parseFollowUp, NUMBER_WORDS: CTX_NUMBERS } = require('../src/services/whatsappConversationContext');
const { parseInquiry } = require('../src/services/whatsappProductMatch');
const { getRetailPriceForQuantity } = require('../src/services/whatsappRetailPricing');

const { LEXICON, lookupDiscourseToken } = lexicon;
const RU_NUMBERS = romanUrdu.NUMBER_WORDS;

// ---------------------------------------------------------------------------
// 1. Lexicon coverage (§25): all 1-99 reviewed, one variant = one number
// ---------------------------------------------------------------------------

test('(B2.2-RU P3) lexicon: numbers 1-99 are all reviewed entries, each variant resolves to exactly one number', () => {
  for (let n = 1; n <= 99; n += 1) {
    const entry = LEXICON.entries.find((e) => e.id === `num-${n}`);
    assert.ok(entry, `num-${n} must be a lexicon entry`);
    assert.equal(entry.category, 'NUMBER', `num-${n} category`);
    assert.equal(entry.language, 'roman-urdu', `num-${n} language`);
    assert.equal(entry.quantityUsable, true, `num-${n} must be quantity-usable`);
    assert.equal(entry.mapGlobally, true, `num-${n} must be globally mapped`);
    const check = (spelling) => {
      const ref = lookupDiscourseToken(spelling);
      assert.ok(ref, `num-${n}: "${spelling}" must resolve`);
      assert.equal(ref.id, `num-${n}`, `num-${n}: "${spelling}" must resolve to num-${n}`);
      assert.equal(ref.canonical, entry.canonical, `num-${n}: "${spelling}" must resolve to ${entry.canonical}`);
    };
    check(entry.canonical);
    for (const variant of entry.variants) check(variant.spelling);
  }
  // 13-99 are context-dependent per the §9 schema in the task: a number
  // word is a quantity only in a supported grammar, never on its own.
  for (let n = 13; n <= 99; n += 1) {
    const entry = LEXICON.entries.find((e) => e.id === `num-${n}`);
    assert.equal(entry.contextDependent, true, `num-${n} must be context-dependent`);
  }
});

test('(B2.2-RU P3) number maps: normaliser and follow-up parser resolve every number identically', () => {
  const ruKeys = Object.keys(RU_NUMBERS).sort();
  const ctxKeys = Object.keys(CTX_NUMBERS).sort();
  assert.deepEqual(ruKeys, ctxKeys, 'NUMBER_WORDS key sets must be identical in both modules');
  for (const key of ruKeys) {
    assert.equal(RU_NUMBERS[key], CTX_NUMBERS[key], `"${key}" must resolve to the same number in both maps`);
  }
  // Every lexicon NUMBER surface form is in both maps with the same value.
  for (const entry of LEXICON.entries) {
    if (entry.category !== 'NUMBER') continue;
    const n = Number(entry.id.replace('num-', ''));
    for (const spelling of [entry.canonical, ...entry.variants.map((v) => v.spelling)]) {
      assert.equal(RU_NUMBERS[spelling], n, `normaliser: "${spelling}" must be ${n}`);
      assert.equal(CTX_NUMBERS[spelling], n, `follow-up parser: "${spelling}" must be ${n}`);
    }
  }
  // No orphan keys: every map key is a lexicon NUMBER surface form.
  const lexiconSurfaces = new Set();
  for (const entry of LEXICON.entries) {
    if (entry.category !== 'NUMBER') continue;
    lexiconSurfaces.add(entry.canonical);
    for (const variant of entry.variants) lexiconSurfaces.add(variant.spelling);
  }
  for (const key of ruKeys) assert.ok(lexiconSurfaces.has(key), `"${key}" in NUMBER_WORDS but not in the lexicon`);
  // Phase 1 gap closed by Phase 3: 'ath' (lexicon variant of aath/8)
  // was in the lexicon but in neither NUMBER_WORDS map. 'ath' is not
  // a catalogue token, so converting it before a unit word is safe.
  assert.equal(RU_NUMBERS.ath, 8);
  assert.equal(CTX_NUMBERS.ath, 8);
  assert.equal(romanUrdu.normalizeMessage('Ath packs chahiye'), '8 packs chahiye');
});

// ---------------------------------------------------------------------------
// 2. Collision rules (§26)
// ---------------------------------------------------------------------------

test('(B2.2-RU P3) collisions: saat 7 vs saath 60 stay distinct everywhere', () => {
  assert.equal(RU_NUMBERS.saat, 7);
  assert.equal(RU_NUMBERS.saath, 60);
  assert.equal(CTX_NUMBERS.saat, 7);
  assert.equal(CTX_NUMBERS.saath, 60);
  assert.equal(lookupDiscourseToken('saat').id, 'num-7');
  assert.equal(lookupDiscourseToken('saath').id, 'num-60');
  assert.notEqual(lookupDiscourseToken('saat').canonical, lookupDiscourseToken('saath').canonical);
  // The h-dropped merge form stays unrecognised in every map.
  assert.equal(lookupDiscourseToken('sath'), null);
  assert.equal(RU_NUMBERS.sath, undefined);
  assert.equal(CTX_NUMBERS.sath, undefined);
  assert.equal(romanUrdu.normalizeMessage('sath packs chahiye'), 'sath packs chahiye', 'sath is never a number');
  // End to end through the quantity grammar: 7 packs and 60 packs.
  assert.equal(romanUrdu.normalizeMessage('Saat packs chahiye'), '7 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('Saath packs chahiye'), '60 packs chahiye');
  assert.equal(parseFollowUp('saat packs chahiye').packs, 7);
  assert.equal(parseFollowUp('saath packs chahiye').packs, 60);
});

test('(B2.2-RU P3) collisions: chay 6 vs chai (tea) never conflated; das/dus both 10', () => {
  assert.equal(RU_NUMBERS.chay, 6);
  assert.equal(lookupDiscourseToken('chay').id, 'num-6');
  assert.equal(lookupDiscourseToken('chai'), null, 'chai (tea) must not resolve to a number');
  assert.equal(RU_NUMBERS.chai, undefined);
  assert.equal(CTX_NUMBERS.chai, undefined);
  assert.equal(romanUrdu.normalizeMessage('Chai chahiye'), 'chai chahiye', 'chai is never converted');
  assert.equal(romanUrdu.normalizeMessage('Chay tablets'), '6 tablets', 'chay converts before a unit word');
  assert.equal(RU_NUMBERS.das, 10);
  assert.equal(RU_NUMBERS.dus, 10);
  assert.equal(lookupDiscourseToken('das').id, 'num-10');
  assert.equal(lookupDiscourseToken('dus').id, 'num-10');
  assert.equal(romanUrdu.normalizeMessage('Das packs chahiye'), '10 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('Dus packs chahiye'), '10 packs chahiye');
});

test('(B2.2-RU P3) collisions: no h-deletion or vowel deletion on number words; tera stays the pronoun', () => {
  // Attested h-dropped spellings are REJECTED, not approved (§26):
  // accepting them would merge distinct meanings.
  for (const word of ['pandra', 'sola', 'athara', 'sath', 'tera']) {
    assert.equal(RU_NUMBERS[word], undefined, `"${word}" must not be a number word`);
  }
  assert.equal(lookupDiscourseToken('pandra'), null);
  assert.equal(lookupDiscourseToken('sola'), null);
  assert.equal(lookupDiscourseToken('athara'), null);
  assert.equal(romanUrdu.normalizeMessage('Pandra packs chahiye'), 'pandra packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('Terah packs chahiye'), '13 packs chahiye', 'terah (13) converts; tera does not');
  assert.equal(romanUrdu.normalizeMessage('Tera packs chahiye'), 'tera packs chahiye', 'tera is the pronoun "your", never 13');
  assert.equal(lookupDiscourseToken('tera').category, 'REQUEST_PRONOUN');
  assert.equal(lookupDiscourseToken('tera').id, 'tera');
});

test('(B2.2-RU P3) collisions: English words never accidentally become Roman Urdu numbers', () => {
  // Single-token English numbers are approved (thirteen-nineteen,
  // twenty/thirty/.../ninety), exactly like one-twelve in Phase 1.
  for (const [word, n] of [['thirteen', 13], ['fourteen', 14], ['fifteen', 15], ['sixteen', 16], ['seventeen', 17], ['eighteen', 18], ['nineteen', 19], ['twenty', 20], ['thirty', 30], ['forty', 40], ['fifty', 50], ['sixty', 60], ['seventy', 70], ['eighty', 80], ['ninety', 90]]) {
    assert.equal(RU_NUMBERS[word], n, word);
    assert.equal(CTX_NUMBERS[word], n, word);
    assert.equal(lookupDiscourseToken(word).id, `num-${n}`, word);
  }
  assert.equal(romanUrdu.normalizeMessage('Twenty packs chahiye'), '20 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('Ninety packs chahiye'), '90 packs chahiye');
  // English compounds are OUT of Phase 3 scope (two tokens): they stay
  // unconverted and clarify, rather than being guessed.
  assert.equal(RU_NUMBERS['twenty-eight'], undefined);
  assert.equal(romanUrdu.normalizeMessage('Twenty-eight packs chahiye'), 'twenty-eight packs chahiye');
  // Ordinary English words are not numbers.
  for (const word of ['had', 'tin', 'no', 'mill', 'tea', 'pack']) {
    assert.equal(RU_NUMBERS[word], undefined, `"${word}" must not be a number word`);
  }
});

// ---------------------------------------------------------------------------
// 3. Quantity grammar (§27)
// ---------------------------------------------------------------------------

test('(B2.2-RU P3) quantity grammar: number words convert ONLY immediately before a unit word', () => {
  // Spec §27 examples that MUST parse.
  assert.equal(romanUrdu.normalizeMessage('do packs chahiye'), '2 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('teen packet de dein'), '3 packet de dein');
  assert.equal(romanUrdu.normalizeMessage('paanch packs chahiye'), '5 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('bees packs chahiye'), '20 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('saath packs chahiye'), '60 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('terah packs chahiye'), '13 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('nabbe packs chahiye'), '90 packs chahiye');
  assert.equal(romanUrdu.normalizeMessage('unnees tablets chahiye'), '19 tablets chahiye');
  assert.equal(romanUrdu.normalizeMessage('pachaas capsules chahiye'), '50 capsules chahiye');
  // Spec §27 examples that must NEVER parse as quantities.
  assert.equal(romanUrdu.normalizeMessage('do'), 'do');
  assert.equal(romanUrdu.normalizeMessage('saath'), 'saath');
  assert.equal(romanUrdu.normalizeMessage('saath hai'), 'saath hai');
  assert.equal(romanUrdu.normalizeMessage('bees rupay'), 'bees rupay');
  assert.equal(romanUrdu.normalizeMessage('500mg'), '500mg');
  assert.equal(romanUrdu.normalizeMessage('Brufen 400 tablet'), 'brufen 400 tablet');
  assert.equal(romanUrdu.normalizeMessage('Novidat 500mg chahiye'), 'novidat 500mg chahiye');
  // Idempotent: normalising twice changes nothing.
  assert.equal(romanUrdu.normalizeMessage(romanUrdu.normalizeMessage('Saath packs chahiye')), '60 packs chahiye');
});

test('(B2.2-RU P3) quantity grammar: follow-up parser distinguishes quantity, currency, selection and conversation', () => {
  // Quantity — only with a supported unit.
  assert.deepEqual(parseFollowUp('saath packs chahiye'), { kind: 'pack_price', packs: 60, normalized: 'saath packs chahiye' });
  assert.deepEqual(parseFollowUp('bees packs chahiye'), { kind: 'pack_price', packs: 20, normalized: 'bees packs chahiye' });
  assert.deepEqual(parseFollowUp('terah packs chahiye'), { kind: 'pack_price', packs: 13, normalized: 'terah packs chahiye' });
  assert.deepEqual(parseFollowUp('nabbe packs chahiye'), { kind: 'pack_price', packs: 90, normalized: 'nabbe packs chahiye' });
  assert.deepEqual(parseFollowUp('saat packs chahiye'), { kind: 'pack_price', packs: 7, normalized: 'saat packs chahiye' });
  // Never a quantity: bare number, number + copula, currency amount.
  assert.equal(parseFollowUp('do').kind, 'ambiguous_quantity');
  assert.equal(parseFollowUp('saath').kind, 'ambiguous_quantity');
  assert.equal(parseFollowUp('saath hai').kind, 'ambiguous_quantity', 'saath hai must never parse as a quantity (§27)');
  assert.equal(parseFollowUp('do hai').kind, 'ambiguous_quantity', 'do hai must never parse as a quantity (§27)');
  assert.equal(parseFollowUp('2 hai').kind, 'ambiguous_quantity');
  assert.equal(parseFollowUp('bees rupay'), null, 'currency amounts are not follow-ups at all');
  // Real price questions are unchanged.
  assert.deepEqual(parseFollowUp('kitne ka hai?'), { kind: 'pack_price', packs: 1, normalized: 'kitne ka hai' });
  assert.deepEqual(parseFollowUp('qeemat kya hai?'), { kind: 'pack_price', packs: 1, normalized: 'qeemat kya hai' });
  assert.deepEqual(parseFollowUp('price batao'), { kind: 'pack_price', packs: 1, normalized: 'price batao' });
  assert.deepEqual(parseFollowUp('1 pack kitne ka hai?'), { kind: 'pack_price', packs: 1, normalized: '1 pack kitne ka hai' });
});

test('(B2.2-RU P3) quantity grammar: parseInquiry — strength never becomes quantity (§29 cases, pure)', () => {
  // Brufen 400 tablet: 400 is the strength, never a quantity.
  const b400 = parseInquiry('Brufen 400 tablet');
  assert.equal(b400.quantity, null);
  assert.equal(b400.productText, 'brufen 400 tablet');
  // Brufen 400mg 2 tablets: 400mg is the strength, 2 is the quantity.
  const b400mg2 = parseInquiry(romanUrdu.normalizeMessage('Brufen 400mg 2 tablets'));
  assert.equal(b400mg2.quantity, 2);
  assert.equal(b400mg2.unit, 'unit');
  assert.deepEqual(b400mg2.strengthTokens, ['400mg']);
  // Brufen 400mg do packs: number word before the unit is the quantity.
  const b400mgDo = parseInquiry(romanUrdu.normalizeMessage('Brufen 400mg do packs'));
  assert.equal(b400mgDo.quantity, 2);
  assert.equal(b400mgDo.unit, 'pack');
  assert.deepEqual(b400mgDo.strengthTokens, ['400mg']);
  // Novidat 500mg chahiye: strength only, no quantity.
  const nov = parseInquiry('Novidat 500mg chahiye');
  assert.equal(nov.quantity, null);
  assert.deepEqual(nov.strengthTokens, ['500mg']);
  // Panadol do packs: 2 packs.
  const pan = parseInquiry(romanUrdu.normalizeMessage('Panadol do packs'));
  assert.equal(pan.quantity, 2);
  assert.equal(pan.unit, 'pack');
  assert.equal(pan.productText, 'panadol');
  // Bees packs / saath packs through the matcher input.
  assert.equal(parseInquiry(romanUrdu.normalizeMessage('Panadol bees packs chahiye')).quantity, 20);
  assert.equal(parseInquiry(romanUrdu.normalizeMessage('Panadol saath packs chahiye')).quantity, 60);
  // Chay tablets: 6 tablets, no product — a quantity with nothing to buy.
  const chay = parseInquiry(romanUrdu.normalizeMessage('Chay tablets'));
  assert.equal(chay.quantity, 6);
  assert.equal(chay.unitWord, 'tablets');
  assert.equal(chay.productText, '');
  // Chai chahiye: tea is not a number, no quantity at all.
  const chai = parseInquiry(romanUrdu.normalizeMessage('Chai chahiye'));
  assert.equal(chai.quantity, null);
  // Bees rupay: currency, never a quantity.
  assert.equal(parseInquiry(romanUrdu.normalizeMessage('Bees rupay')).quantity, null);
});

// ---------------------------------------------------------------------------
// 4. Unit policy (§28, pure): dabba / strip recognised, never converted
// ---------------------------------------------------------------------------

test('(B2.2-RU P3) unit policy: dabba and strip/patta are recognised but never become packs', () => {
  for (const word of ['dabba', 'dabbi', 'dabbe', 'strip', 'strips', 'patta', 'pattay']) {
    const ref = lookupDiscourseToken(word);
    assert.ok(ref, `${word} must resolve`);
    assert.equal(ref.quantityUsable, false, `${word} must not be quantity-usable`);
    assert.equal(ref.contextDependent, true, `${word} must be context-dependent`);
  }
  // Dabba is not a unit word anywhere in the quantity grammar.
  assert.equal(parseInquiry(romanUrdu.normalizeMessage('Dabba chahiye')).quantity, null);
  assert.equal(parseInquiry(romanUrdu.normalizeMessage('Panadol dabba chahiye')).quantity, null);
  // A strip phrase parses (so the engine can recognise it) but its
  // unit is never 'pack' — the engine answers general availability.
  const strips = parseInquiry(romanUrdu.normalizeMessage('Do strips chahiye'));
  assert.equal(strips.quantity, 2);
  assert.equal(strips.unitWord, 'strips');
  assert.notEqual(strips.unit, 'pack');
  assert.equal(parseFollowUp('do strips chahiye'), null, 'strips are never follow-ups (no known strip size)');
  assert.equal(parseFollowUp('5 strips'), null);
  // Supported units keep their existing conversion.
  for (const [text, qty, unit] of [
    ['Panadol do packs', 2, 'pack'],
    ['Panadol teen packets', 3, 'pack'],
    ['Panadol paanch box', 5, 'pack'],
    ['Panadol bees units', 20, 'unit'],
    ['Panadol saath pieces', 60, 'unit'],
  ]) {
    const p = parseInquiry(romanUrdu.normalizeMessage(text));
    assert.equal(p.quantity, qty, text);
    assert.equal(p.unit, unit, text);
  }
});

// ---------------------------------------------------------------------------
// 5. Engine: §29 cases end to end (scratch DB, stub send, no real messages)
// ---------------------------------------------------------------------------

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

let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(5000000 + phoneSeq)}`;
}

let panadolId;
let brufen400Id;
let novidat250Id;
let novidat500Id;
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
    [`NUM-${name.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, name, packSize, quantity, packPrice, unitPrice, null, testCategoryId, testBrandId, barcode],
  );
  return res.insertId;
}

async function ask(phone, body) {
  msgSeq += 1;
  const pid = `NUM-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'inbound', 'text', ?, ?, 'received', 'live')",
    [pid, `${phone}@s.whatsapp.net`, phone, body, 1700000000 + msgSeq],
  );
  await queue.enqueue(pool, { providerMessageId: pid, phone, messageId: res.insertId });
  const job = await queue.claimNext(pool, 'numbers-p3-test-worker');
  assert.ok(job, 'job must be claimable');
  const calls = [];
  const sendFn = async ({ message }) => {
    calls.push(message);
    return { ok: true, status: 'sent', recorded_message_id: 424242 + calls.length };
  };
  const result = await engine.processAutomationJob(pool, job, { sendFn });
  const logs = await q('SELECT * FROM whatsapp_automation_log WHERE queue_job_id = ? ORDER BY id ASC', [job.id]);
  return { res: result, send: calls, job, logs };
}

async function selectionRow(phone) {
  const rows = await q('SELECT * FROM whatsapp_pending_selections WHERE shop_id = 1 AND phone = ?', [phone]);
  return rows[0] || null;
}

// Same money formatting as the engine (fmtMoney): totals are 2dp.
function stripCommas(s) {
  return String(s).replace(/,/g, '');
}

async function fefoTotal(product, units) {
  const bd = await getRetailPriceForQuantity(pool, product, units);
  assert.equal(bd.fully_covered, true, `FEFO breakdown must cover ${units} units`);
  assert.notEqual(bd.total, null, 'FEFO total must not be null');
  return bd.total;
}

function panadolProduct() {
  return { id: panadolId, pack_size: 200, unit_sale_price: 3.81, pack_sale_price: 762.92, quantity: 5000 };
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
  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Numbers P3 Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Numbers P3 Test Brand')");
  testBrandId = brandRes.insertId;
  // PANADOL: pack_size 200, 5,000 units (25 packs), unit 3.81. Stored
  // pack price 762.92 deliberately differs from 200 x 3.81 = 762.00,
  // so every total below proves FEFO unit pricing, not stored-pack
  // multiplication (20 packs: 15,240.00, not 15,258.40).
  panadolId = await insertProduct({ name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 5000, packPrice: 762.92, unitPrice: 3.81, barcode: 'NUM-PAN-500' });
  // BRUFEN: stored pack 850 deliberately differs from 100 x 8 = 800.
  brufen400Id = await insertProduct({ name: 'BRUFEN 400MG TAB', packSize: 100, quantity: 500, packPrice: 850, unitPrice: 8, barcode: 'NUM-BRU-400' });
  novidat250Id = await insertProduct({ name: 'NOVIDAT TABLET 250MG', packSize: 10, quantity: 300, packPrice: 250, unitPrice: 25, barcode: 'NUM-NOV-250' });
  novidat500Id = await insertProduct({ name: 'NOVIDAT TABLET 500MG', packSize: 10, quantity: 300, packPrice: 500, unitPrice: 50, barcode: 'NUM-NOV-500' });
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('(B2.2-RU P3) engine: "Panadol do packs" answers 2 packs at the FEFO total', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Panadol do packs');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send[0], /PANADOL TABLET 500MG/);
  assert.match(r.send[0], /2 pack \(400 units\)/);
  // 400 units x 3.81 = 1,524.00 (not 2 x stored pack 762.92 = 1,525.84).
  assert.match(stripCommas(r.send[0]), /1524\.00/);
  assert.doesNotMatch(stripCommas(r.send[0]), /1525\.84/);
  assert.equal(Number(r.logs[0].requested_quantity), 400);
  assert.equal(Number(r.logs[0].requested_packs), 2);
  assert.equal(Number(r.logs[0].selected_product_id), panadolId);
});

test('(B2.2-RU P3) engine: "Panadol bees packs chahiye" answers 20 packs at the FEFO total', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Panadol bees packs chahiye');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send[0], /20 pack \(4,000 units\)/);
  // 4,000 x 3.81 = 15,240.00 (not 20 x stored pack 762.92 = 15,258.40).
  assert.match(stripCommas(r.send[0]), /15240\.00/);
  assert.doesNotMatch(stripCommas(r.send[0]), /15258\.40/);
  assert.equal(Number(r.logs[0].requested_quantity), 4000);
  assert.equal(Number(r.logs[0].requested_packs), 20);
  // The FEFO service agrees with the quoted total.
  assert.equal(await fefoTotal(panadolProduct(), 4000), 15240);
});

test('(B2.2-RU P3) engine follow-ups: saat 7 vs saath 60, paanch 5, terah 13 — each priced from units', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Panadol 500mg');
  assert.equal(first.res.decision, 'answered');
  assert.equal(Number(first.logs[0].selected_product_id), panadolId);

  const seven = await ask(phone, 'Saat packs chahiye');
  assert.equal(seven.res.decision, 'answered');
  assert.match(seven.send[0], /7 pack \(1,400 units\)/);
  assert.match(stripCommas(seven.send[0]), /5334\.00/);
  assert.doesNotMatch(seven.send[0], /60 pack/);
  assert.equal(Number(seven.logs[0].requested_packs), 7);

  const five = await ask(phone, 'Paanch packets chahiye');
  assert.equal(five.res.decision, 'answered');
  assert.match(five.send[0], /5 pack \(1,000 units\)/);
  assert.match(stripCommas(five.send[0]), /3810\.00/);
  assert.equal(Number(five.logs[0].requested_packs), 5);

  const thirteen = await ask(phone, 'Terah packs chahiye');
  assert.equal(thirteen.res.decision, 'answered');
  assert.match(thirteen.send[0], /13 pack \(2,600 units\)/);
  assert.match(stripCommas(thirteen.send[0]), /9906\.00/);
  assert.equal(Number(thirteen.logs[0].requested_packs), 13);
});

test('(B2.2-RU P3) engine follow-up: "Saath packs chahiye" is partial stock — 25 of 60, never a 60-pack price', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const r = await ask(phone, 'Saath packs chahiye');
  assert.equal(r.res.decision, 'answered');
  // Partial-stock handling unchanged: only the 25 available packs are
  // priced (5,000 x 3.81 = 19,050.00); the 60-pack price is never quoted.
  assert.match(r.send[0], /25 pack \(5,000 units\)/);
  assert.match(r.send[0], /60 pack \(12,000 units\)/);
  assert.match(stripCommas(r.send[0]), /19050\.00/);
  assert.doesNotMatch(stripCommas(r.send[0]), /45720\.00/);
  assert.equal(Number(r.logs[0].requested_quantity), 12000);
  assert.equal(Number(r.logs[0].requested_packs), 60);
});

test('(B2.2-RU P3) engine: "Brufen 400 tablet" answers availability — 400 stays a strength, never a quantity', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Brufen 400 tablet');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send[0], /BRUFEN 400MG TAB/);
  assert.match(r.send[0], /dastiyab hai/);
  assert.doesNotMatch(r.send[0], /400 tablets/);
  assert.equal(r.logs[0].requested_quantity, null);
  assert.equal(r.logs[0].requested_packs, null);
  assert.equal(Number(r.logs[0].selected_product_id), brufen400Id);
});

test('(B2.2-RU P3) engine: "Brufen 400mg do packs" answers 2 packs — strength kept, quantity 2', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Brufen 400mg do packs');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send[0], /BRUFEN 400MG TAB/);
  assert.match(r.send[0], /2 pack \(200 units\)/);
  // 200 x 8.00 = 1,600.00 (not 2 x stored pack 850 = 1,700.00).
  assert.match(stripCommas(r.send[0]), /1600\.00/);
  assert.doesNotMatch(stripCommas(r.send[0]), /1700\.00/);
  assert.equal(Number(r.logs[0].requested_quantity), 200);
  assert.equal(Number(r.logs[0].requested_packs), 2);
});

test('(B2.2-RU P3) engine: "Novidat 500mg chahiye" answers the 500MG variant — 500mg never becomes a quantity', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Novidat 500mg chahiye');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send[0], /NOVIDAT TABLET 500MG/);
  assert.equal(r.logs[0].requested_quantity, null);
  assert.equal(r.logs[0].requested_packs, null);
  assert.equal(Number(r.logs[0].selected_product_id), novidat500Id);
});

test('(B2.2-RU P3) engine: "Dabba chahiye" clarifies — an unsupported unit never becomes packs', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Dabba chahiye');
  assert.equal(r.res.decision, 'clarified');
  assert.match(r.send[0], /nahi mila/);
  assert.doesNotMatch(r.send[0], /Rs /);
  assert.equal(r.logs[0].selected_product_id, null);
  assert.equal(r.logs[0].requested_quantity, null);
});

test('(B2.2-RU P3) engine: "Do strips chahiye" clarifies; "Panadol do strips chahiye" answers availability with no strip math', async () => {
  const bare = await ask(freshPhone(), 'Do strips chahiye');
  assert.equal(bare.res.decision, 'clarified');
  assert.doesNotMatch(bare.send[0], /Rs /);
  assert.equal(bare.logs[0].selected_product_id, null);

  const phone = freshPhone();
  const r = await ask(phone, 'Panadol do strips chahiye');
  assert.equal(r.res.decision, 'answered');
  assert.match(r.send[0], /PANADOL TABLET 500MG/);
  assert.match(r.send[0], /dastiyab hai/);
  assert.doesNotMatch(r.send[0], /2 strips/i);
  assert.doesNotMatch(r.send[0], /kul Rs/);
  assert.equal(r.logs[0].requested_quantity, null);
  assert.equal(r.logs[0].requested_packs, null);
});

test('(B2.2-RU P3) engine: "Bees rupay" never becomes a quantity — fresh or as a follow-up', async () => {
  const fresh = await ask(freshPhone(), 'Bees rupay');
  assert.equal(fresh.res.decision, 'clarified');
  assert.doesNotMatch(fresh.send[0], /Rs /);
  assert.equal(fresh.logs[0].requested_quantity, null);

  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const follow = await ask(phone, 'Bees rupay');
  assert.equal(follow.res.decision, 'clarified', 'a currency amount is not a follow-up and discloses no price');
  assert.doesNotMatch(follow.send[0], /Rs /);
});

test('(B2.2-RU P3) engine: "Chay tablets" and "Chai chahiye" clarify with no product selected', async () => {
  const chay = await ask(freshPhone(), 'Chay tablets');
  assert.equal(chay.res.decision, 'clarified');
  assert.equal(chay.logs[0].selected_product_id, null);
  assert.doesNotMatch(chay.send[0], /Rs /);

  const chai = await ask(freshPhone(), 'Chai chahiye');
  assert.equal(chai.res.decision, 'clarified');
  assert.equal(chai.logs[0].selected_product_id, null);
  assert.equal(chai.logs[0].requested_quantity, null);
  assert.doesNotMatch(chai.send[0], /Rs /);
});

test('(B2.2-RU P3) engine: a number WORD never selects — "saath" with a list pending clarifies, then "2" resolves', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Novidat tablet chahiye');
  assert.equal(first.res.decision, 'clarified');
  assert.match(first.send[0], /NOVIDAT TABLET 250MG/);
  assert.match(first.send[0], /NOVIDAT TABLET 500MG/);
  assert.ok(await selectionRow(phone), 'the list must be pending');

  const word = await ask(phone, 'saath');
  assert.equal(word.res.decision, 'clarified', 'a bare number word is an ambiguous quantity, never a selection');
  assert.ok(await selectionRow(phone), 'the number word must not consume the selection');

  const digit = await ask(phone, '2');
  assert.equal(digit.res.decision, 'answered');
  assert.match(digit.send[0], /NOVIDAT TABLET 500MG/);
  assert.equal(Number(digit.logs[0].selected_product_id), novidat500Id);
  assert.equal(await selectionRow(phone), null, 'the digit consumes the selection');
});

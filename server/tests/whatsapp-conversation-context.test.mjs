// WhatsApp conversation follow-up context — engine + migration tests
// (Phase 2.1 Phase B1).
//
// Direct-pool tests (no server boot, no real WhatsApp): the engine runs
// against a scratch SQLite DB (migrate + seed, the B1 migration is
// applied by the REAL migrator in before()), with a stubbed sendFn. No
// real messages are ever sent. TEST data only.
//
// Fixture products mirror the real catalogue values re-measured
// 2026-12-09 (Phase A): PANADOL TABLET 500MG, pack_size 200,
// quantity 6773, unit_sale_price 3.81, pack_sale_price 762.92 —
// 1 pack = 200 units, FEFO total 200 x 3.81 = Rs 762.00. The stored
// pack price (762.92) is deliberately NOT the total: the two numbers
// differ by Rs 0.92, which is exactly what makes these tests prove the
// total comes from unit pricing (getRetailPriceForQuantity) and not from
// multiplying the stored pack price. (Parent correction 2026-12-09:
// the fixture originally used 3.8146 = 762.92/200, which made the
// service total numerically identical to the stored pack price and the
// pack tests unable to tell the two apart.) Expected totals in these
// tests are computed through the REAL pricing service against the
// fixture data, never hardcoded invented prices.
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
const TEST_RUN = `wa-ctx-b1-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');
const contextService = require('../src/services/whatsappConversationContext');
const { getRetailPriceForQuantity } = require('../src/services/whatsappRetailPricing');

let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(3000000 + phoneSeq)}`;
}

let panadolId;
let brufen400Id;
let brufen200Id;
let fefoId;
let nopriceId;
let deleteMeId;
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
    [`B1-${name.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, name, packSize, quantity, packPrice, unitPrice, wholesalePack, testCategoryId, testBrandId, barcode],
  );
  return res.insertId;
}

async function inbound({ phone = freshPhone(), body, ts = 1700000000, source = 'live', remoteJid = null, direction = 'inbound', messageType = 'text', providerId = null }) {
  msgSeq += 1;
  const pid = providerId || `B1-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'received', ?)",
    [pid, remoteJid || `${phone}@s.whatsapp.net`, phone, direction, messageType, body, ts, source],
  );
  return { id: res.insertId, providerId: pid };
}

async function claimedJob({ phone = freshPhone(), body, ts, ...rest }) {
  const msg = await inbound({ phone, body, ts, ...rest });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'b1-test-worker');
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

async function contextRow(phone) {
  const rows = await q('SELECT * FROM whatsapp_conversation_context WHERE phone = ?', [phone]);
  return rows[0] || null;
}

// Same money formatting as the engine (fmtMoney): totals are 2dp.
function fmtMoney(n) {
  const r2 = Math.round((Number(n) || 0) * 100) / 100;
  return `Rs ${r2.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function fefoTotal(product, units) {
  const bd = await getRetailPriceForQuantity(pool, product, units);
  assert.equal(bd.fully_covered, true, `FEFO breakdown must cover ${units} units`);
  assert.notEqual(bd.total, null, 'FEFO total must not be null');
  return bd.total;
}

function panadolProduct() {
  return { id: panadolId, pack_size: 200, unit_sale_price: 3.81, pack_sale_price: 762.92, quantity: 6773 };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  // The B1 migration runs through the REAL migrator above (fresh DB, no
  // stamp) — the context table must already exist here.
  const tables = await q("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'whatsapp_conversation_context'");
  assert.equal(tables.length, 1, 'B1 migration must create whatsapp_conversation_context via migrate.js');
  const flagRows = await q('SELECT whatsapp_automation_enabled FROM settings WHERE id = 1');
  assert.equal(Number(flagRows[0].whatsapp_automation_enabled), 0, 'global flag must default to 0 on a fresh DB');
  await setFlag(1);

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('B1 Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('B1 Test Brand')");
  testBrandId = brandRes.insertId;
  panadolId = await insertProduct({ name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 6773, packPrice: 762.92, unitPrice: 3.81, wholesalePack: 762.92, barcode: 'B1-PD-500' });
  await insertProduct({ name: 'PANADOL TABLET CF', packSize: 100, quantity: 100, packPrice: 1000, unitPrice: 10, wholesalePack: null, barcode: 'B1-PD-CF' });
  // Brufen's stored pack price (850) is deliberately NOT unit x pack
  // (8 x 100 = 800): the reply total Rs 800.00 proves the engine
  // prices from the unit price, not from multiplying pack_sale_price.
  brufen400Id = await insertProduct({ name: 'BRUFEN 400 TABLET', packSize: 100, quantity: 500, packPrice: 850, unitPrice: 8, wholesalePack: 700, barcode: 'B1-BRU-400' });
  brufen200Id = await insertProduct({ name: 'BRUFEN 200 TABLET', packSize: 100, quantity: 300, packPrice: 450, unitPrice: 4.5, wholesalePack: 400, barcode: 'B1-BRU-200' });
  // FEFO fixture: 200 units across two live batches at different retail
  // unit prices (A 100u @ 10.00 exp 2027-06-01, B 100u @ 12.00 exp
  // 2028-06-01). 2 packs of pack_size 100 = 200 units -> POS total
  // 100x10 + 100x12 = Rs 2,200.00 (computed by the service, asserted
  // from its own breakdown in the test).
  fefoId = await insertProduct({ name: 'TEST FEFO TABLET', packSize: 100, quantity: 200, packPrice: 1100, unitPrice: 11, wholesalePack: null, barcode: 'B1-FEFO-1' });
  await pool.query(
    "INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_sale_price, unit_sale_price) VALUES (?, 'FEFO-A', '2027-06-01', 100, 1000, 10)",
    [fefoId],
  );
  await pool.query(
    "INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_sale_price, unit_sale_price) VALUES (?, 'FEFO-B', '2028-06-01', 100, 1200, 12)",
    [fefoId],
  );
  nopriceId = await insertProduct({ name: 'TEST NOPRICE TABLET', packSize: 10, quantity: 50, packPrice: null, unitPrice: null, wholesalePack: null, barcode: 'B1-NOPRICE-1' });
  deleteMeId = await insertProduct({ name: 'TEST DELETE ME TABLET', packSize: 10, quantity: 20, packPrice: 100, unitPrice: 10, wholesalePack: null, barcode: 'B1-DEL-1' });
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// Migration (fresh DB, real migrator)
// ---------------------------------------------------------------------------

test('B1 migration: context table + indexes exist on a fresh DB, flag still defaults OFF', async () => {
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), `wa-ctx-b1-mig-${process.pid}-`));
  const migPath = path.join(migDir, 'karobar.sqlite');
  try {
    execFileSync('node', ['server/src/migrate.js'], {
      cwd: REPO_ROOT,
      env: { ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH: migPath },
      stdio: 'pipe',
    });
    const db = new DatabaseSync(migPath);
    try {
      const cols = Object.fromEntries(
        db.prepare('SELECT name, type, "notnull", dflt_value FROM pragma_table_info(?)').all('whatsapp_conversation_context')
          .map((c) => [c.name, c]),
      );
      assert.deepEqual(Object.keys(cols).sort(), [
        'created_at', 'expires_at', 'last_inquiry_at', 'phone', 'product_id',
        'product_name', 'shop_id', 'updated_at',
      ]);
      assert.equal(cols.shop_id.type, 'INTEGER');
      assert.equal(cols.phone.type, 'VARCHAR(32)');
      assert.equal(cols.product_id.type, 'INTEGER');
      assert.equal(cols.product_name.type, 'VARCHAR(255)');
      assert.equal(cols.last_inquiry_at.type, 'INTEGER');
      assert.equal(cols.expires_at.type, 'INTEGER');
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'whatsapp_conversation_context'").all().map((r) => r.name);
      assert.ok(idx.includes('whatsapp_conversation_context_expires_idx'), 'expiry index present');
      assert.ok(idx.includes('whatsapp_conversation_context_product_idx'), 'product index present');
      // Composite PK (shop_id, phone): a second row for the same phone
      // under the same shop must violate the PK.
      db.exec("INSERT INTO whatsapp_conversation_context (phone, product_id, product_name, last_inquiry_at, expires_at) VALUES ('923001234567', 1, 'X', 1700000000, 1700001800)");
      assert.throws(
        () => db.exec("INSERT INTO whatsapp_conversation_context (phone, product_id, product_name, last_inquiry_at, expires_at) VALUES ('923001234567', 2, 'Y', 1700000000, 1700001800)"),
        /UNIQUE constraint failed|PRIMARY KEY/,
      );
      // Flag still defaults OFF on a fresh DB (B1 touched nothing else).
      db.exec('INSERT INTO settings (id) VALUES (1)');
      assert.equal(
        db.prepare('SELECT whatsapp_automation_enabled FROM settings WHERE id = 1').get().whatsapp_automation_enabled,
        0,
      );
      // Forced re-run is idempotent.
      assert.doesNotThrow(() => execFileSync('node', ['server/src/migrate.js', '--force'], {
        cwd: REPO_ROOT,
        env: { ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH: migPath },
        stdio: 'pipe',
      }), 'forced re-run must succeed');
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM whatsapp_conversation_context').get().n,
        1, 'context row preserved across re-run',
      );
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Recogniser unit tests (pure — no DB)
// ---------------------------------------------------------------------------

test('recogniser: all nine brief examples', () => {
  const parse = engine.parseFollowUp;
  assert.deepEqual(parse('One pack price?'), { kind: 'pack_price', packs: 1, normalized: 'one pack price' });
  assert.deepEqual(parse('1 pack kitne ka hai?'), { kind: 'pack_price', packs: 1, normalized: '1 pack kitne ka hai' });
  assert.deepEqual(parse('What about two packs?'), { kind: 'pack_price', packs: 2, normalized: 'what about two packs' });
  assert.deepEqual(parse('2 packs price?'), { kind: 'pack_price', packs: 2, normalized: '2 packs price' });
  assert.deepEqual(parse('Per pack price?'), { kind: 'pack_price', packs: 1, normalized: 'per pack price' });
  assert.deepEqual(parse('Unit price?'), { kind: 'unit_price', packs: null, normalized: 'unit price' });
  assert.deepEqual(parse('Is it available?'), { kind: 'availability', packs: null, normalized: 'is it available' });
  assert.deepEqual(parse('Kitne packs available hain?'), { kind: 'availability', packs: null, normalized: 'kitne packs available hain' });
  assert.deepEqual(parse('Aur 3 pack?'), { kind: 'pack_price', packs: 3, normalized: 'aur 3 pack' });
});

test('recogniser: Roman Urdu numbers + "a pack"', () => {
  const parse = engine.parseFollowUp;
  assert.equal(parse('do packs price?').packs, 2);
  assert.equal(parse('teen pack kitne ka hai?').packs, 3);
  assert.equal(parse('ek pack price?').packs, 1);
  assert.equal(parse('a pack price?').packs, 1);
  assert.equal(parse('chaar pack price?').packs, 4);
  assert.equal(parse('panch packs price?').packs, 5);
});

test('recogniser: B2.1 new Roman Urdu vocabulary', () => {
  const parse = engine.parseFollowUp;
  // Every newly added word, exercised through the brief's follow-ups.
  assert.deepEqual(parse('aik pack ki qeemat?'), { kind: 'pack_price', packs: 1, normalized: 'aik pack ki qeemat' });
  assert.deepEqual(parse('ik packet ka daam?'), { kind: 'pack_price', packs: 1, normalized: 'ik packet ka daam' });
  assert.deepEqual(parse('2 packet chahiye'), { kind: 'pack_price', packs: 2, normalized: '2 packet chahiye' });
  assert.deepEqual(parse('gayarah pack'), { kind: 'pack_price', packs: 11, normalized: 'gayarah pack' });
  assert.deepEqual(parse('barah pack'), { kind: 'pack_price', packs: 12, normalized: 'barah pack' });
  assert.deepEqual(parse('kitne mil jayenge?'), { kind: 'availability', packs: null, normalized: 'kitne mil jayenge' });
  assert.deepEqual(parse('price batao'), { kind: 'pack_price', packs: 1, normalized: 'price batao' });
  // Each new word in isolation/combination: qeemat/keemat/kimat, daam,
  // aik/ik, packet, gayarah/barah, dastiyab.
  assert.deepEqual(parse('qeemat kya hai?'), { kind: 'pack_price', packs: 1, normalized: 'qeemat kya hai' });
  assert.deepEqual(parse('keemat kya hai?'), { kind: 'pack_price', packs: 1, normalized: 'keemat kya hai' });
  assert.deepEqual(parse('kimat kya hai?'), { kind: 'pack_price', packs: 1, normalized: 'kimat kya hai' });
  assert.deepEqual(parse('ek packet ka daam?'), { kind: 'pack_price', packs: 1, normalized: 'ek packet ka daam' });
  assert.deepEqual(parse('do packet chahiye'), { kind: 'pack_price', packs: 2, normalized: 'do packet chahiye' });
  assert.deepEqual(parse('teen packet ki qeemat?'), { kind: 'pack_price', packs: 3, normalized: 'teen packet ki qeemat' });
  assert.deepEqual(parse('dastiyab hai?'), { kind: 'availability', packs: null, normalized: 'dastiyab hai' });
  assert.deepEqual(parse('aik packet ki qeemat?'), { kind: 'pack_price', packs: 1, normalized: 'aik packet ki qeemat' });
  assert.deepEqual(parse('gayarah packet'), { kind: 'pack_price', packs: 11, normalized: 'gayarah packet' });
  assert.deepEqual(parse('barah packets price?'), { kind: 'pack_price', packs: 12, normalized: 'barah packets price' });
  // Existing behaviours still work alongside the new words.
  assert.deepEqual(parse('one pack price?'), { kind: 'pack_price', packs: 1, normalized: 'one pack price' });
  assert.deepEqual(parse('two packs?'), { kind: 'pack_price', packs: 2, normalized: 'two packs' });
  assert.deepEqual(parse('unit price?'), { kind: 'unit_price', packs: null, normalized: 'unit price' });
  assert.deepEqual(parse('is it available?'), { kind: 'availability', packs: null, normalized: 'is it available' });
});

test('recogniser: B2.1 order-intent and unsupported expressions are NOT follow-ups', () => {
  const parse = engine.parseFollowUp;
  // Order-intent words belong to B2.4, not to the follow-up recogniser:
  // these must fall through to the normal pipeline, never be answered
  // as price/availability follow-ups about the context product.
  // "aap ke paas hai?" is NOT in this list any more: Phase 1 adds it
  // as an availability phrase (§2.4), so it is availability now.
  assert.equal(parse('order confirm kar dein'), null);
  assert.equal(parse('book kar dein'), null);
  assert.equal(parse('mujhe ye order chahiye'), null);
  assert.equal(parse('delivery chahiye'), null);
  assert.equal(parse('prescription bhej doon?'), null);
  assert.equal(parse('khud lene aa jaunga'), null);
});

test('recogniser: product mentions and unrelated messages are NOT follow-ups', () => {
  const parse = engine.parseFollowUp;
  assert.equal(parse('Panadol 500mg'), null);
  assert.equal(parse('Brufen 400'), null);
  assert.equal(parse('What time do you open?'), null);
  assert.equal(parse('thanks'), null);
  assert.equal(parse('Do you have Panadol?'), null);
  assert.equal(parse(''), null);
  assert.equal(parse('   '), null);
});

test('recogniser: ambiguous quantities clarify instead of guessing', () => {
  const parse = engine.parseFollowUp;
  assert.equal(parse('2').kind, 'ambiguous_quantity');
  assert.equal(parse('one pack two packs?').kind, 'ambiguous_quantity');
  assert.equal(parse('500').kind, 'ambiguous_quantity');
  assert.equal(parse('999999 packs price?').kind, 'ambiguous_quantity');
});

test('recogniser: strips are never follow-ups (no known strip size)', () => {
  const parse = engine.parseFollowUp;
  assert.equal(parse('5 strips'), null);
  assert.equal(parse('5 strips price?'), null);
});

test('recogniser: TTL constant is 30 minutes', () => {
  assert.equal(contextService.CONTEXT_TTL_SECONDS, 30 * 60);
});

// ---------------------------------------------------------------------------
// Engine scenarios (1)-(15) — one fresh phone per sequence, so the
// 10/hour rate limit never bites.
// ---------------------------------------------------------------------------

async function ask(phone, body, opts = {}) {
  const { job } = await claimedJob({ phone, body, ts: opts.ts });
  const stub = stubSend();
  const result = await engine.processAutomationJob(pool, job, { sendFn: stub.fn });
  return { result, stub, job, logs: await logRowsFor(job.id) };
}

test('(1) product then "One pack price?" — answered from context, POS-equivalent FEFO total', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'Panadol 500mg');
  assert.equal(first.result.decision, 'answered');
  assert.equal(first.logs[0].decision, 'answered');
  assert.equal(Number(first.logs[0].selected_product_id), panadolId);
  const row = await contextRow(phone);
  assert.ok(row, 'context must be established after an unambiguous match');
  assert.equal(Number(row.product_id), panadolId);
  assert.equal(row.product_name, 'PANADOL TABLET 500MG');
  assert.equal(Number(row.expires_at) - Number(row.last_inquiry_at), 30 * 60, 'expiry = last inquiry + 30 minutes');

  const expected = await fefoTotal(panadolProduct(), 200);
  const second = await ask(phone, 'One pack price?');
  assert.equal(second.result.decision, 'answered');
  assert.equal(second.stub.calls.length, 1);
  assert.match(second.stub.calls[0].message, /PANADOL TABLET 500MG/);
  assert.match(second.stub.calls[0].message, new RegExp(fmtMoney(expected).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(second.stub.calls[0].message, /nahi mila/i);
  const log = second.logs[0];
  assert.equal(log.decision, 'answered');
  assert.equal(log.intent, 'follow_up_pack_price');
  assert.equal(log.matching_method, 'context');
  assert.equal(log.match_decision, 'context');
  assert.equal(Number(log.selected_product_id), panadolId);
  assert.equal(Number(log.requested_quantity), 200, '1 pack of pack_size 200 = 200 units');
  assert.equal(Number(log.requested_packs), 1);
  assert.equal(Number(log.pack_size), 200);
  // Stored pack price is NEVER multiplied: the quoted total is the
  // FEFO total of 200 units at the unit price (Rs 762.00) — deliberately
  // different from the stored pack price (Rs 762.92), so this assertion
  // proves the total came from unit pricing, not from the pack price.
  // The reply must not quote the stored pack price as a separate "pack
  // price" — the total IS the FEFO total.
  assert.equal(Number(expected), 762);
});

test('(2) two and three packs', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const expected2 = await fefoTotal(panadolProduct(), 400);
  const two = await ask(phone, 'What about two packs?');
  assert.equal(two.logs[0].intent, 'follow_up_pack_price');
  assert.match(two.stub.calls[0].message, new RegExp(fmtMoney(expected2).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(Number(two.logs[0].requested_quantity), 400);
  assert.equal(Number(two.logs[0].requested_packs), 2);
  const expected3 = await fefoTotal(panadolProduct(), 600);
  const three = await ask(phone, '3 packs price?');
  assert.match(three.stub.calls[0].message, new RegExp(fmtMoney(expected3).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(Number(three.logs[0].requested_quantity), 600);
  assert.equal(Number(three.logs[0].requested_packs), 3);
});

test('(3) Roman Urdu follow-ups', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const one = await ask(phone, '1 pack kitne ka hai?');
  assert.equal(one.logs[0].intent, 'follow_up_pack_price');
  assert.equal(Number(one.logs[0].requested_packs), 1);
  assert.match(one.stub.calls[0].message, /Rs 762\.00/);
  const two = await ask(phone, 'do packs price?');
  assert.equal(Number(two.logs[0].requested_packs), 2);
  assert.match(two.stub.calls[0].message, /Rs 1,524\.00/);
  const three = await ask(phone, 'teen pack kitne ka hai?');
  assert.equal(Number(three.logs[0].requested_packs), 3);
  assert.match(three.stub.calls[0].message, /Rs 2,286\.00/);
});

test('(B2.1) Roman Urdu follow-ups use context + POS totals', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  // 'aik pack ki qeemat?' — one pack of the context product, POS total
  // Rs 762.00 (200 x 3.81), never the stored pack price 762.92.
  const one = await ask(phone, 'aik pack ki qeemat?');
  assert.equal(one.logs[0].intent, 'follow_up_pack_price');
  assert.equal(one.logs[0].matching_method, 'context');
  assert.equal(Number(one.logs[0].requested_packs), 1);
  assert.equal(Number(one.logs[0].requested_quantity), 200);
  assert.match(one.stub.calls[0].message, /Rs 762\.00/);
  // 'ik packet ka daam?' — same pack, different spelling.
  const onePacket = await ask(phone, 'ik packet ka daam?');
  assert.equal(onePacket.logs[0].intent, 'follow_up_pack_price');
  assert.equal(Number(onePacket.logs[0].requested_packs), 1);
  assert.match(onePacket.stub.calls[0].message, /Rs 762\.00/);
  // 'gayarah pack' — eleven packs, service-computed FEFO total.
  const expected11 = await fefoTotal(panadolProduct(), 2200);
  const eleven = await ask(phone, 'gayarah pack');
  assert.equal(eleven.logs[0].intent, 'follow_up_pack_price');
  assert.equal(Number(eleven.logs[0].requested_packs), 11);
  assert.equal(Number(eleven.logs[0].requested_quantity), 2200);
  assert.match(eleven.stub.calls[0].message, new RegExp(fmtMoney(expected11).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // 'barah pack' — twelve packs.
  const expected12 = await fefoTotal(panadolProduct(), 2400);
  const twelve = await ask(phone, 'barah pack');
  assert.equal(Number(twelve.logs[0].requested_packs), 12);
  assert.equal(Number(twelve.logs[0].requested_quantity), 2400);
  assert.match(twelve.stub.calls[0].message, new RegExp(fmtMoney(expected12).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // 'kitne mil jayenge?' — availability follow-up, still from context.
  const avail = await ask(phone, 'kitne mil jayenge?');
  assert.equal(avail.logs[0].intent, 'follow_up_availability');
  assert.match(avail.stub.calls[0].message, /33 pack/);
});

test('(4) unit-price follow-up', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const r = await ask(phone, 'Unit price?');
  assert.equal(r.logs[0].intent, 'follow_up_unit_price');
  assert.match(r.stub.calls[0].message, /Rs 3\.81 per unit/);
  assert.match(r.stub.calls[0].message, /PANADOL TABLET 500MG/);
});

test('(5) availability follow-up', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const r1 = await ask(phone, 'Is it available?');
  assert.equal(r1.logs[0].intent, 'follow_up_availability');
  assert.match(r1.stub.calls[0].message, /33 pack/);
  assert.match(r1.stub.calls[0].message, /6,773 units/);
  const r2 = await ask(phone, 'Kitne packs available hain?');
  assert.equal(r2.logs[0].intent, 'follow_up_availability');
  assert.match(r2.stub.calls[0].message, /33 pack/);
});

// NOTE on the identification phrasing below: the product is asked as
// 'Brufen 400', not 'BRUFEN 400 TABLET'. B2.1 fixed the Phase A parser
// so "400 tablet" is no longer read as a quantity of 400 tablets —
// 'BRUFEN 400 TABLET' now parses to productText 'brufen 400 tablet'
// with quantity null. But the bare '400' still cannot narrow by
// strength ('400' is not the token '400mg'), so both Brufen variants
// survive form narrowing and the inquiry is still correctly ambiguous.
// 'Brufen 400' identifies the product unambiguously ('brufen 400' is a
// string prefix of 'brufen 400mg tab').
test('(6) two contacts keep separate contexts', async () => {
  const a = freshPhone();
  const b = freshPhone();
  await ask(a, 'Panadol 500mg');
  await ask(b, 'Brufen 400');
  const ra = await ask(a, 'One pack price?');
  assert.match(ra.stub.calls[0].message, /PANADOL TABLET 500MG/);
  assert.doesNotMatch(ra.stub.calls[0].message, /BRUFEN/);
  assert.match(ra.stub.calls[0].message, /Rs 762\.00/);
  const rb = await ask(b, 'One pack price?');
  assert.match(rb.stub.calls[0].message, /BRUFEN 400 TABLET/);
  assert.doesNotMatch(rb.stub.calls[0].message, /PANADOL/);
  assert.match(rb.stub.calls[0].message, /Rs 800\.00/);
  assert.equal(Number(rb.logs[0].requested_quantity), 100, 'Brufen pack_size 100 = 100 units');
});

test('(7) a new product replaces the context', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const brufen = await ask(phone, 'Brufen 400');
  assert.equal(brufen.logs[0].decision, 'answered');
  assert.equal(Number(brufen.logs[0].selected_product_id), brufen400Id);
  const row = await contextRow(phone);
  assert.equal(Number(row.product_id), brufen400Id);
  assert.equal(row.product_name, 'BRUFEN 400 TABLET');
  const follow = await ask(phone, 'One pack price?');
  assert.match(follow.stub.calls[0].message, /BRUFEN 400 TABLET/);
  assert.match(follow.stub.calls[0].message, /Rs 800\.00/);
  assert.doesNotMatch(follow.stub.calls[0].message, /PANADOL/);
});

test('(8) ambiguous inquiry establishes NO context', async () => {
  const phone = freshPhone();
  const r = await ask(phone, 'Panadol');
  assert.equal(r.logs[0].decision, 'clarified');
  assert.equal(await contextRow(phone), null, 'ambiguous match must never store context');
  const follow = await ask(phone, 'One pack price?');
  assert.equal(follow.logs[0].decision, 'clarified');
  assert.equal(follow.logs[0].intent, 'follow_up_pack_price');
  assert.match(follow.stub.calls[0].message, /kaunsi product/i);
  assert.doesNotMatch(follow.stub.calls[0].message, /Rs \d/);
});

test('(9) expired context asks for clarification (and the row is cleared)', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  assert.ok(await contextRow(phone));
  const past = Math.floor(Date.now() / 1000) - 60;
  await pool.query('UPDATE whatsapp_conversation_context SET expires_at = ? WHERE phone = ?', [past, phone]);
  const r = await ask(phone, 'One pack price?');
  assert.equal(r.logs[0].decision, 'clarified');
  assert.match(r.stub.calls[0].message, /kaunsi product/i);
  assert.doesNotMatch(r.stub.calls[0].message, /Rs \d/);
  assert.equal(await contextRow(phone), null, 'expired row must be deleted lazily on read');
});

test('(10) staff takeover blocks the automated follow-up', async () => {
  const phone = freshPhone();
  const t0 = 1700000000;
  await ask(phone, 'Panadol 500mg', { ts: t0 });
  // Pre-create the contact row (paused = 0) so the gate's UPDATE-only
  // pause has a row to flip — same pattern as the Phase A staff test,
  // where the row exists from an earlier test on that phone.
  await setPaused(phone, false);
  // Staff replies after the follow-up arrives, while its job is
  // pending — the pre-send gate sees the outbound row (ts >= the
  // follow-up's ts) and hands the conversation over instead of sending.
  await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'outbound', 'text', 'Yes, we have it in stock.', ?, 'sent', 'live')",
    [`B1-STAFF-${phone}`, `${phone}@s.whatsapp.net`, phone, t0 + 180],
  );
  const r = await ask(phone, 'One pack price?', { ts: t0 + 120 });
  assert.equal(r.stub.calls.length, 0, 'no automated send after staff takeover');
  assert.equal(r.logs[0].decision, 'handed_over');
  assert.equal(r.logs[0].error_code, 'staff_takeover');
  assert.equal(await engine.isConversationPaused(pool, phone), true, 'staff reply pauses the contact');
  await setPaused(phone, false);
});

test('(11) global OFF blocks follow-up replies', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  try {
    await setFlag(0);
    const r = await ask(phone, 'One pack price?');
    assert.equal(r.stub.calls.length, 0, 'no reply while automation is OFF');
    assert.equal(r.logs[0].decision, 'skipped');
    assert.equal(r.logs[0].error_code, 'automation_disabled');
  } finally {
    await setFlag(1);
  }
});

test('(12) partial stock + multi-batch FEFO pricing on follow-ups', async () => {
  const phone = freshPhone();
  // FEFO: 2 packs of the two-batch product = 200 units, priced
  // 100 x Rs 10.00 + 100 x Rs 12.00 = Rs 2,200.00 (service-computed).
  await ask(phone, 'TEST FEFO TABLET');
  const bd = await getRetailPriceForQuantity(
    pool,
    { id: fefoId, pack_size: 100, unit_sale_price: 11, pack_sale_price: 1100, quantity: 200 },
    200,
  );
  assert.equal(bd.fully_covered, true);
  assert.equal(Number(bd.total), 2200);
  const r = await ask(phone, '2 packs price?');
  assert.equal(r.logs[0].intent, 'follow_up_pack_price');
  assert.match(r.stub.calls[0].message, /Rs 2,200\.00/);
  assert.match(r.stub.calls[0].message, /Rs 10\.00 per unit pehle 100 units ke liye/);
  assert.match(r.stub.calls[0].message, /Rs 12\.00 per unit agle 100 units ke liye/);
  // Partial stock: 50 packs of Panadol (10,000 units) but only 6,773
  // units are available = 33 packs. The reply must state asked-vs-
  // available and quote only the available total.
  const phone2 = freshPhone();
  await ask(phone2, 'Panadol 500mg');
  const availBd = await getRetailPriceForQuantity(pool, panadolProduct(), 6773);
  assert.equal(availBd.fully_covered, true);
  const partial = await ask(phone2, '50 packs price?');
  assert.match(partial.stub.calls[0].message, /sirf 33 pack/i);
  assert.match(partial.stub.calls[0].message, /10,000 units/);
  assert.match(partial.stub.calls[0].message, /6,773 units/);
  assert.match(
    partial.stub.calls[0].message,
    new RegExp(fmtMoney(availBd.total).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'partial reply quotes only the available quantity total',
  );
});

test('(13) unpriceable pack quantity fails closed to "price on request"', async () => {
  const phone = freshPhone();
  const first = await ask(phone, 'TEST NOPRICE TABLET');
  assert.equal(first.logs[0].decision, 'answered');
  const r = await ask(phone, 'One pack price?');
  assert.equal(r.logs[0].decision, 'answered');
  assert.match(r.stub.calls[0].message, /qeemat maloom karne/i);
  assert.doesNotMatch(r.stub.calls[0].message, /Rs \d/);
});

test('(14) restart preserves a valid context (fresh process, same DB file)', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const script = [
    "const { pool } = require('" + path.join(REPO_ROOT, 'server', 'src', 'db').replace(/\\/g, '\\\\') + "');",
    "const ctx = require('" + path.join(REPO_ROOT, 'server', 'src', 'services', 'whatsappConversationContext').replace(/\\/g, '\\\\') + "');",
    '(async () => { const row = await ctx.getContext(pool, process.argv[1]); console.log(JSON.stringify(row)); process.exit(0); })();',
  ].join('\n');
  const out = execFileSync('node', ['-e', script, phone], {
    cwd: REPO_ROOT,
    env: { ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH },
    encoding: 'utf8',
  });
  const row = JSON.parse(out.trim());
  assert.ok(row, 'context row must survive a fresh process (restart)');
  assert.equal(Number(row.product_id), panadolId);
  assert.equal(row.product_name, 'PANADOL TABLET 500MG');
});

test('(15) unrelated messages are NOT treated as follow-ups', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const r = await ask(phone, 'What time do you open?');
  assert.equal(r.logs[0].decision, 'clarified');
  assert.notEqual(r.logs[0].intent, 'follow_up_pack_price');
  assert.match(r.stub.calls[0].message, /nahi mila/i);
  // The unrelated message must not clobber the context.
  const row = await contextRow(phone);
  assert.ok(row);
  assert.equal(Number(row.product_id), panadolId);
  // A new product name goes through the normal pipeline and replaces it.
  const brufen = await ask(phone, 'Brufen 400');
  assert.equal(Number(brufen.logs[0].selected_product_id), brufen400Id);
  assert.equal(Number((await contextRow(phone)).product_id), brufen400Id);
});

test('follow-up refreshes the expiry window (touchContext)', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const before = await contextRow(phone);
  const short = Math.floor(Date.now() / 1000) + 60;
  await pool.query('UPDATE whatsapp_conversation_context SET expires_at = ? WHERE phone = ?', [short, phone]);
  const r = await ask(phone, 'One pack price?');
  assert.equal(r.logs[0].decision, 'answered');
  const afterRow = await contextRow(phone);
  assert.ok(afterRow);
  assert.ok(Number(afterRow.expires_at) > Number(short) + 1000, 'expiry must be refreshed on follow-up use');
  // last_inquiry_at is the last RELEVANT inquiry about this product —
  // a follow-up counts, so it moves forward on use (never backward).
  assert.ok(Number(afterRow.last_inquiry_at) >= Number(before.last_inquiry_at), 'last_inquiry_at moves forward on follow-up use');
});

test('ambiguous quantity asks for clarification, never guesses', async () => {
  const phone = freshPhone();
  await ask(phone, 'Panadol 500mg');
  const r = await ask(phone, '2');
  assert.equal(r.logs[0].decision, 'clarified');
  assert.equal(r.logs[0].intent, 'follow_up_ambiguous');
  assert.match(r.stub.calls[0].message, /kitne packs chahiye/i);
  assert.doesNotMatch(r.stub.calls[0].message, /Rs \d/);
  const r2 = await ask(phone, 'one pack two packs?');
  assert.equal(r2.logs[0].intent, 'follow_up_ambiguous');
  assert.match(r2.stub.calls[0].message, /kitne packs chahiye/i);
});

test('deleted product invalidates the context', async () => {
  const phone = freshPhone();
  await ask(phone, 'TEST DELETE ME TABLET');
  assert.ok(await contextRow(phone));
  await pool.query('DELETE FROM products WHERE id = ?', [deleteMeId]);
  const r = await ask(phone, 'One pack price?');
  assert.equal(r.logs[0].decision, 'clarified');
  assert.match(r.stub.calls[0].message, /kaunsi product/i);
  assert.doesNotMatch(r.stub.calls[0].message, /Rs \d/);
  assert.equal(await contextRow(phone), null, 'stale context for a deleted product must be cleared');
});

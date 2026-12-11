// WhatsApp B2.2-RU Phase 4 — privacy-safe unknown-token measurement
// tests (spec §§30–35, node:test).
//
// Direct-pool tests (no server boot, no real WhatsApp): the service
// runs against a scratch SQLite DB (real migrate.js + seed.js, so the
// Phase 4 migration itself is under test). No real messages are ever
// sent. ALL message fixtures below are SYNTHETIC — invented tokens
// (zqxwv, blorpt, qqwerty) and invented product names; no actual
// WhatsApp conversation is imported anywhere in this file.
//
// The Phase 1 trap applies here too: the scratch-copy + SQLITE_PATH
// env setup comes BEFORE any service require, because the
// whatsappStock -> bookerOrders -> ../db chain loads db-sqlite (and
// pins SQLITE_PATH) at require time.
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
const TEST_RUN = `wa-ru-measurement-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const measurement = require('../src/services/whatsappRomanUrduMeasurement');
const lexicon = require('../src/services/whatsappRomanUrduLexicon');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');

// Synthetic product names — invented for these tests, cannot collide
// with the seeded catalogue. The engine-isolation product is the only
// MEASURIN product in the DB, so an exact-name inquiry resolves.
let testCategoryId;
let testBrandId;
let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(3000000 + phoneSeq)}`;
}
let msgSeq = 0;

async function q(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function setMeasurement(enabled, minCount = null) {
  await pool.query('UPDATE settings SET whatsapp_ru_measurement_enabled = ? WHERE id = 1', [enabled ? 1 : 0]);
  if (minCount !== null) {
    await pool.query('UPDATE settings SET whatsapp_ru_measurement_min_count = ? WHERE id = 1', [minCount]);
  }
}

async function setAutomation(enabled) {
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = ? WHERE id = 1', [enabled ? 1 : 0]);
}

async function insertProduct({ name, packSize, quantity, packPrice, unitPrice, barcode }) {
  const [res] = await pool.query(
    'INSERT INTO products (product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, whole_sale_pack_price, category_id, brand_id, barcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [`T-${name.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, name, packSize, quantity, packPrice, unitPrice, null, testCategoryId, testBrandId, barcode],
  );
  return res.insertId;
}

async function tokenRows() {
  return q('SELECT * FROM whatsapp_roman_urdu_unknown_tokens ORDER BY token, period_start');
}

async function countFor(token) {
  const rows = await q('SELECT SUM(token_count) AS n FROM whatsapp_roman_urdu_unknown_tokens WHERE token = ?', [token]);
  return Number(rows?.[0]?.n || 0);
}

function runMigrate() {
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env: { ...process.env }, stdio: 'pipe' });
}

// Minimal engine harness (copied pattern from whatsapp-automation.test.mjs).
async function inbound({ phone = freshPhone(), body, ts = 1700000000, source = 'live', remoteJid = null }) {
  msgSeq += 1;
  const pid = `MEAS-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'received', ?)",
    [pid, remoteJid || `${phone}@s.whatsapp.net`, phone, 'inbound', 'text', body, ts, source],
  );
  return { id: res.insertId, providerId: pid };
}

async function claimedJob({ phone = freshPhone(), body, ...rest }) {
  const msg = await inbound({ phone, body, ...rest });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'measurement-test-worker');
  assert.ok(job, 'job must be claimable');
  return { job, msg };
}

function stubSend() {
  const calls = [];
  const fn = async ({ phone, message }) => {
    calls.push({ phone, message });
    return { ok: true, status: 'sent', recorded_message_id: 424242 + calls.length };
  };
  return { calls, fn };
}

async function ask(phone, body) {
  const send = stubSend();
  const { job } = await claimedJob({ phone, body });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  return { res, send, job };
}

before(async () => {
  runMigrate();
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env: { ...process.env }, stdio: 'pipe' });

  // Fresh DB: measurement defaults to OFF (0) with threshold 5.
  const flagRows = await q('SELECT whatsapp_ru_measurement_enabled, whatsapp_ru_measurement_min_count FROM settings WHERE id = 1');
  assert.equal(Number(flagRows[0].whatsapp_ru_measurement_enabled), 0, 'measurement must default to OFF on a fresh DB');
  assert.equal(Number(flagRows[0].whatsapp_ru_measurement_min_count), 5, 'review threshold must default to 5 on a fresh DB');

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Measurement Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Measurement Test Brand')");
  testBrandId = brandRes.insertId;
  await insertProduct({ name: 'RISEK TABLET 20MG', packSize: 14, quantity: 100, packPrice: 280, unitPrice: 20, barcode: 'TEST-MEAS-RISEK' });
  await insertProduct({ name: 'PANADOL TABLET 500MG', packSize: 200, quantity: 1000, packPrice: 762, unitPrice: 3.81, barcode: 'TEST-MEAS-PANADOL' });
  await insertProduct({ name: 'BRUFEN 400 TABLET', packSize: 100, quantity: 500, packPrice: 800, unitPrice: 8, barcode: 'TEST-MEAS-BRUFEN' });
  await insertProduct({ name: 'MEASURIN TABLET 500MG', packSize: 100, quantity: 500, packPrice: 500, unitPrice: 5, barcode: 'TEST-MEAS-MEASURIN' });
});

after(() => {
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// Pure eligibility — extractEligibleUnknownTokens (no DB).
// ---------------------------------------------------------------------------

test('known lexicon words are excluded; unknown tokens survive', () => {
  const { tokens, skippedMessage, excluded } = measurement.extractEligibleUnknownTokens('mujhe chahiye qeemat shukriya zqxwv');
  assert.equal(skippedMessage, null);
  assert.deepEqual(tokens, ['zqxwv']);
  assert.equal(excluded.mujhe, 'known_lexicon');
  assert.equal(excluded.chahiye, 'known_lexicon');
  assert.equal(excluded.qeemat, 'known_lexicon');
  assert.equal(excluded.shukriya, 'known_lexicon');
});

test('para / padi / pari are known context words, never counted', () => {
  const productTokens = new Set(['risek', 'tablet', '20mg']);
  const { tokens, excluded } = measurement.extractEligibleUnknownTokens('Risek pari hai?', { productNameTokens: productTokens });
  assert.deepEqual(tokens, []);
  // Phase 1: "pari hai" is a lexicon phrase now, so "pari" is known
  // via the lexicon (known_lexicon) rather than the context-word
  // branch — it is still never counted.
  assert.equal(excluded.pari, 'known_lexicon');
  assert.equal(excluded.risek, 'product_candidate');
  assert.equal(excluded.hai, 'known_lexicon');
});

test('numeric strings, strengths and number words are excluded', () => {
  const productTokens = new Set(['brufen', 'tablet', '400']);
  const { tokens, excluded } = measurement.extractEligibleUnknownTokens('Brufen 400mg do packs chahiye zqxwv', { productNameTokens: productTokens });
  assert.deepEqual(tokens, ['zqxwv']);
  assert.equal(excluded['400mg'], 'numeric');
  assert.equal(excluded.do, 'known_lexicon'); // number words are lexicon entries; the number_word branch is defence-in-depth
  assert.equal(excluded.packs, 'known_lexicon'); // unit words are lexicon entries too; the unit branch is defence-in-depth
  assert.equal(excluded.brufen, 'product_candidate');
});

test('formulation and bare strength-unit tokens are excluded', () => {
  // Phase 1: 'syrup' IS in the lexicon now (UNIT_FORM) and 'mg' IS in
  // the lexicon now (MEASUREMENT), so both are known_lexicon — the
  // 'formulation' / 'strength_unit' branches are defence-in-depth for
  // form/unit words that have no lexicon entry (none remain for the
  // Phase 1 vocabulary). The tokens are still excluded, never counted.
  const { tokens, excluded } = measurement.extractEligibleUnknownTokens('tablet capsule syrup mg zqxwv');
  assert.deepEqual(tokens, ['zqxwv']);
  assert.equal(excluded.tablet, 'known_lexicon');
  assert.equal(excluded.capsule, 'known_lexicon');
  assert.equal(excluded.syrup, 'known_lexicon');
  assert.equal(excluded.mg, 'known_lexicon');
});

test('medical questions contribute nothing', () => {
  const { tokens, skippedMessage } = measurement.extractEligibleUnknownTokens('Is dawa ki dose kitni hai? zqxwv');
  assert.deepEqual(tokens, []);
  assert.equal(skippedMessage, 'medical');
});

test('messages with a phone number contribute nothing', () => {
  const { tokens, skippedMessage } = measurement.extractEligibleUnknownTokens('mera number 03011234567 hai zqxwv');
  assert.deepEqual(tokens, []);
  assert.equal(skippedMessage, 'sensitive');
});

test('messages with an email or URL contribute nothing', () => {
  for (const body of ['email me at test@example.com zqxwv', 'dekhein www.example.com zqxwv', 'link https://example.com zqxwv']) {
    const { tokens, skippedMessage } = measurement.extractEligibleUnknownTokens(body);
    assert.deepEqual(tokens, [], body);
    assert.equal(skippedMessage, 'sensitive', body);
  }
});

test('messages with address content contribute nothing', () => {
  const { tokens, skippedMessage } = measurement.extractEligibleUnknownTokens('House 3 gali number 5 zqxwv');
  assert.deepEqual(tokens, []);
  assert.equal(skippedMessage, 'sensitive');
});

test('likely names are excluded; a genuine lexicon gap is still counted', () => {
  // 'Ahmed' is capitalised mid-message -> likely_name. 'naam' is NOT
  // in the lexicon, so measurement correctly surfaces it as a gap.
  const { tokens, excluded } = measurement.extractEligibleUnknownTokens('Mera naam Ahmed hai zqxwv');
  assert.ok(tokens.includes('zqxwv'));
  assert.ok(tokens.includes('naam'));
  assert.ok(!tokens.includes('ahmed'));
  assert.equal(excluded.ahmed, 'likely_name');
  const { excluded: excluded2 } = measurement.extractEligibleUnknownTokens('mera dost Bilal kehta hai zqxwv');
  assert.equal(excluded2.bilal, 'likely_name');
});

test('a token repeated in one message counts once (presence, not occurrences)', () => {
  const { tokens } = measurement.extractEligibleUnknownTokens('zqxwv zqxwv zqxwv');
  assert.deepEqual(tokens, ['zqxwv']);
});

test('tokens shorter than 3 or longer than 32 chars are excluded', () => {
  const { tokens, excluded } = measurement.extractEligibleUnknownTokens('ab zqxwv averyveryveryveryveryverylongtokenhere');
  assert.deepEqual(tokens, ['zqxwv']);
  assert.equal(excluded.ab, 'too_short');
  assert.equal(excluded.averyveryveryveryveryverylongtokenhere, 'too_long');
});

test('dabba is lexicon-known and never counted', () => {
  const { tokens, excluded } = measurement.extractEligibleUnknownTokens('dabba chahiye zqxwv');
  assert.deepEqual(tokens, ['zqxwv']);
  assert.equal(excluded.dabba, 'known_lexicon');
});

test('weekStart is the Monday of the week (local dates)', () => {
  assert.equal(measurement.weekStart(new Date('2026-12-09T12:00:00')), '2026-12-07'); // Wednesday
  assert.equal(measurement.weekStart(new Date('2026-12-07T00:00:00')), '2026-12-07'); // Monday
  assert.equal(measurement.weekStart(new Date('2026-12-13T23:59:59')), '2026-12-07'); // Sunday
});

test('resembles flags rejected Phase 1 candidates; unknown tokens have none', () => {
  const tin = measurement.resemblesLexicon('tin');
  const rejected = tin.filter((r) => r.kind === 'rejected_candidate');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].canonical, 'teen');
  assert.ok(rejected[0].reason.length > 0);
  const fresh = measurement.resemblesLexicon('zqxwv');
  assert.deepEqual(fresh.filter((r) => r.kind === 'rejected_candidate'), []);
});

// ---------------------------------------------------------------------------
// Migration / schema (spec §33).
// ---------------------------------------------------------------------------

test('migration: tables exist with aggregate-only columns (no identity columns)', async () => {
  const db = new (await import('node:sqlite')).DatabaseSync(SQLITE_PATH);
  try {
    const cols = (table) => db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((r) => r.name);
    const tokenCols = cols('whatsapp_roman_urdu_unknown_tokens');
    assert.deepEqual([...tokenCols].sort(), ['first_seen', 'last_seen', 'period_start', 'shop_id', 'token', 'token_count']);
    for (const forbidden of ['phone', 'customer_id', 'message_id', 'body', 'message', 'provider_message_id']) {
      assert.ok(!tokenCols.includes(forbidden), `unknown_tokens must not store ${forbidden}`);
    }
    const reviewCols = cols('whatsapp_roman_urdu_token_reviews');
    assert.deepEqual([...reviewCols].sort(), ['review_note', 'review_status', 'reviewed_at', 'suggested_canonical', 'token', 'updated_at']);
    const settingsCols = cols('settings');
    assert.ok(settingsCols.includes('whatsapp_ru_measurement_enabled'));
    assert.ok(settingsCols.includes('whatsapp_ru_measurement_min_count'));
  } finally {
    db.close();
  }
});

test('migration re-run is idempotent and preserves counts', async () => {
  await setMeasurement(1);
  await measurement.recordInboundMeasurement(pool, 'mujhe zqxwv chahiye');
  const before = await countFor('zqxwv');
  assert.ok(before >= 1);
  runMigrate();
  assert.equal(await countFor('zqxwv'), before, 're-migrating must not change aggregate counts');
  const flagRows = await q('SELECT whatsapp_ru_measurement_enabled, whatsapp_ru_measurement_min_count FROM settings WHERE id = 1');
  assert.equal(Number(flagRows[0].whatsapp_ru_measurement_enabled), 1, 're-migrating must not reset the enabled flag');
});

// ---------------------------------------------------------------------------
// Recording (spec §§32–33, 35).
// ---------------------------------------------------------------------------

test('disabled measurement writes nothing', async () => {
  await setMeasurement(0);
  const before = await tokenRows();
  const res = await measurement.recordInboundMeasurement(pool, 'mujhe zqxwv chahiye');
  assert.equal(res.recorded, 0);
  assert.equal(res.enabled, false);
  assert.deepEqual(await tokenRows(), before, 'zero writes while disabled');
});

test('eligible unknown token increments its aggregate count', async () => {
  await setMeasurement(1);
  const before = await countFor('zqxwv');
  const res = await measurement.recordInboundMeasurement(pool, 'mujhe zqxwv chahiye');
  assert.equal(res.recorded, 1);
  assert.equal(res.enabled, true);
  assert.equal(res.productCheckFailed, false);
  assert.equal(res.periodStart, measurement.weekStart(new Date()));
  assert.equal(await countFor('zqxwv'), before + 1);
  const rows = await q('SELECT * FROM whatsapp_roman_urdu_unknown_tokens WHERE token = ?', ['zqxwv']);
  assert.equal(rows.length, 1, 'one aggregate row per (token, week) — never one row per message');
});

test('product names are excluded via the live catalogue', async () => {
  await setMeasurement(1);
  const res = await measurement.recordInboundMeasurement(pool, 'mujhe risek chahiye zqxwv');
  assert.deepEqual(res.tokens, ['zqxwv']);
  assert.equal(await countFor('risek'), 0, 'a catalogue product name must never be stored');
  const res2 = await measurement.recordInboundMeasurement(pool, 'Panadol chahiye zqxwv');
  assert.deepEqual(res2.tokens, ['zqxwv']);
  assert.equal(await countFor('panadol'), 0);
});

test('strengths are excluded', async () => {
  await setMeasurement(1);
  const res = await measurement.recordInboundMeasurement(pool, 'Brufen 400mg chahiye zqxwv');
  assert.deepEqual(res.tokens, ['zqxwv']);
  assert.equal(await countFor('400mg'), 0);
});

test('medical, phone, email and address messages write nothing', async () => {
  await setMeasurement(1);
  const before = await countFor('zqxwv');
  for (const body of [
    'Is dawa ki dose kitni hai? zqxwv',
    'mera number 03011234567 hai zqxwv',
    'email test@example.com zqxwv',
    'House 3 gali number 5 zqxwv',
  ]) {
    const res = await measurement.recordInboundMeasurement(pool, body);
    assert.equal(res.recorded, 0, body);
  }
  assert.equal(await countFor('zqxwv'), before, 'no sensitive message may contribute a token');
});

test('no raw message text is retained anywhere in the measurement tables', async () => {
  await setMeasurement(1);
  await measurement.recordInboundMeasurement(pool, 'mujhe zqxwv chahiye blorpt');
  const rows = await tokenRows();
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.ok(!JSON.stringify(row).includes('mujhe zqxwv chahiye'), 'no row may contain message text');
    assert.ok(!JSON.stringify(row).includes('blorpt chahiye'), 'no row may contain a token sequence');
  }
  // Tokens are stored one per row; the pair never appears together.
  const tokens = rows.map((r) => r.token);
  assert.ok(tokens.includes('zqxwv') || tokens.includes('blorpt'));
});

test('recordInboundMeasurement never throws on garbage input', async () => {
  await setMeasurement(1);
  for (const bad of [null, undefined, '', '   ', '!!!???', 12345]) {
    const res = await measurement.recordInboundMeasurement(pool, bad);
    assert.equal(typeof res.recorded, 'number', String(bad));
    assert.equal(res.error, undefined, String(bad));
  }
});

// ---------------------------------------------------------------------------
// Threshold, retention, review workflow (spec §§32, 34).
// ---------------------------------------------------------------------------

test('minimum review threshold is respected', async () => {
  await setMeasurement(1, 5);
  // 'qqwerty' starts below threshold: record it 4 times.
  for (let i = 0; i < 4; i++) {
    await measurement.recordInboundMeasurement(pool, 'mujhe qqwerty chahiye');
  }
  assert.equal(await countFor('qqwerty'), 4);
  let report = await measurement.listReviewableTokens(pool);
  assert.equal(report.minCount, 5);
  assert.ok(!report.tokens.some((t) => t.token === 'qqwerty'), 'below-threshold tokens must not reach review');
  await measurement.recordInboundMeasurement(pool, 'mujhe qqwerty chahiye');
  report = await measurement.listReviewableTokens(pool);
  const row = report.tokens.find((t) => t.token === 'qqwerty');
  assert.ok(row, 'at-threshold tokens reach review');
  assert.equal(row.totalCount, 5);
  assert.equal(row.reviewStatus, 'new');
  assert.equal(row.suggestedCanonical, null);
  assert.equal(report.retentionDays, 30);
  assert.equal(report.period, 'weekly');
});

test('retention prunes aggregates older than 30 days', async () => {
  await setMeasurement(1);
  const oldPeriod = measurement.weekStart(new Date(Date.now() - 40 * 24 * 60 * 60 * 1000));
  const freshPeriod = measurement.weekStart(new Date());
  await pool.query(
    'INSERT INTO whatsapp_roman_urdu_unknown_tokens (shop_id, token, period_start, token_count) VALUES (1, ?, ?, 9)',
    ['staletok', oldPeriod],
  );
  await pool.query(
    'INSERT INTO whatsapp_roman_urdu_unknown_tokens (shop_id, token, period_start, token_count) VALUES (1, ?, ?, 9)',
    ['freshtok', freshPeriod],
  );
  const pruned = await measurement.pruneOldAggregates(pool);
  assert.equal(pruned.deleted, 1);
  assert.equal(await countFor('staletok'), 0, 'old bucket pruned');
  assert.equal(await countFor('freshtok'), 9, 'fresh bucket kept');
  // The record path prunes too: re-insert a stale row, record a new token, stale must be gone.
  await pool.query(
    'INSERT INTO whatsapp_roman_urdu_unknown_tokens (shop_id, token, period_start, token_count) VALUES (1, ?, ?, 9)',
    ['staletok', oldPeriod],
  );
  await measurement.recordInboundMeasurement(pool, 'mujhe zqxwv chahiye');
  assert.equal(await countFor('staletok'), 0, 'record path prunes stale buckets');
});

test('review workflow: approve / reject persist, lexicon is never modified', async () => {
  await setMeasurement(1, 5);
  // Bring 'blorpt' to threshold (some counts may already exist from earlier tests).
  while ((await countFor('blorpt')) < 5) {
    await measurement.recordInboundMeasurement(pool, 'mujhe blorpt chahiye');
  }
  const variantMapSizeBefore = lexicon.VARIANT_MAP.size;
  assert.equal(lexicon.lookupDiscourseToken('blorpt'), null, 'blorpt is unknown before review');

  const review = await measurement.reviewToken(pool, {
    token: 'blorpt',
    decision: 'approved',
    suggestedCanonical: 'chahiye',
    note: 'synthetic test approval — not a real lexicon change',
  });
  assert.equal(review.reviewStatus, 'approved');
  assert.equal(review.suggestedCanonical, 'chahiye');

  const report = await measurement.listReviewableTokens(pool);
  const row = report.tokens.find((t) => t.token === 'blorpt');
  assert.ok(row);
  assert.equal(row.reviewStatus, 'approved');
  assert.equal(row.suggestedCanonical, 'chahiye');
  assert.ok(row.reviewedAt, 'reviewed_at recorded');

  // Approving must NOT add the token to the production lexicon.
  assert.equal(lexicon.lookupDiscourseToken('blorpt'), null, 'approval must not modify the lexicon');
  assert.equal(lexicon.VARIANT_MAP.size, variantMapSizeBefore, 'variant map size unchanged');

  // Reject path + validation.
  const rejected = await measurement.reviewToken(pool, { token: 'qqwerty', decision: 'rejected', note: 'not Roman Urdu' });
  assert.equal(rejected.reviewStatus, 'rejected');
  const report2 = await measurement.listReviewableTokens(pool);
  assert.equal(report2.tokens.find((t) => t.token === 'qqwerty').reviewStatus, 'rejected');
  await assert.rejects(measurement.reviewToken(pool, { token: 'blorpt', decision: 'maybe' }), TypeError);
  await assert.rejects(measurement.reviewToken(pool, { token: 'two words', decision: 'approved' }), TypeError);
});

// ---------------------------------------------------------------------------
// Engine isolation (spec §35): counting must never change messaging.
// ---------------------------------------------------------------------------

test('engine: measurement on vs off gives identical replies', async () => {
  await setAutomation(1);
  await setMeasurement(0);
  const phoneA = freshPhone();
  const off = await ask(phoneA, 'Measurin Tablet 500MG chahiye');
  await setMeasurement(1);
  const phoneB = freshPhone();
  const on = await ask(phoneB, 'Measurin Tablet 500MG chahiye');
  assert.equal(on.res.decision, off.res.decision, 'decision must not depend on measurement');
  assert.deepEqual(on.send.calls.map((c) => c.message), off.send.calls.map((c) => c.message), 'reply text must not depend on measurement');
  assert.equal(off.send.calls.length, 1, 'engine answers the inquiry');
});

test('engine: same token from different customers increments the SAME aggregate', async () => {
  await setAutomation(1);
  await setMeasurement(1);
  const before = await countFor('blorpt');
  const phoneA = freshPhone();
  await ask(phoneA, 'Measurin Tablet 500MG chahiye blorpt');
  const phoneB = freshPhone();
  await ask(phoneB, 'Measurin Tablet 500MG chahiye blorpt');
  assert.equal(await countFor('blorpt'), before + 2, 'two customers, one aggregate row');
  const rows = await q('SELECT * FROM whatsapp_roman_urdu_unknown_tokens WHERE token = ?', ['blorpt']);
  assert.equal(rows.length, 1, 'still a single (token, week) row');
});

test('engine: automation OFF + measurement ON still measures and sends nothing', async () => {
  await setAutomation(0);
  await setMeasurement(1);
  const before = await countFor('blorpt');
  const phone = freshPhone();
  const { res, send } = await ask(phone, 'Measurin Tablet 500MG chahiye blorpt');
  assert.equal(res.decision, 'skipped', 'automation off means no reply');
  assert.equal(send.calls.length, 0, 'no message sent while automation is off');
  assert.equal(await countFor('blorpt'), before + 1, 'measurement is independent of automated replies');
  await setAutomation(1);
});

test('engine: measurement OFF writes nothing even for live inbound traffic', async () => {
  await setAutomation(1);
  await setMeasurement(0);
  const before = await countFor('qqwerty');
  const phone = freshPhone();
  const { res, send } = await ask(phone, 'Measurin Tablet 500MG chahiye qqwerty');
  assert.equal(send.calls.length, 1, 'engine still answers with measurement off');
  assert.ok(['answered', 'clarified'].includes(res.decision), `engine decision is a reply, got ${res.decision}`);
  assert.equal(await countFor('qqwerty'), before, 'zero measurement writes while disabled');
});

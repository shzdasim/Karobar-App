// WhatsApp matching safety — unique-viable pick REMOVED (R6).
//
// Regression tests for the Final Safety Correction, Item 1: the engine
// must NEVER automatically select a medicine variant the customer has
// not clearly identified, even when exactly one variant remains in stock
// + priced. When the match is not an exact barcode match, not an exact
// name match, and not an unambiguous prefix match identifying ONE product
// the customer named, the matcher returns ambiguous / unsafe_match and
// the engine clarifies (listing the real candidates, asking for the exact
// product, strength, or pack) — never a price/availability answer about
// an unnamed variant.
//
// Direct-pool tests (no server boot, no real WhatsApp): matcher + engine
// run against a scratch SQLite DB (real migrator + seed), with a stubbed
// sendFn. No real messages are ever sent. TEST data only — three seeded
// TESTMED variants, deliberately arranged so exactly ONE is in stock +
// priced:
//   TESTMED 200MG TABLET — qty 0, no price (out of stock, unpriced)
//   TESTMED 400MG TABLET — qty 500, Rs 8.00/unit (the sole viable one)
//   TESTMED 500MG TABLET — qty 0, Rs 9.00/unit (out of stock, priced)
// Under the removed rule, "Testmed Tablet" / "10 tablets Testmed" would
// have answered for the 400mg variant. They must now clarify.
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
const TEST_RUN = `wa-unique-viable-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');
const { parseInquiry, matchProduct } = require('../src/services/whatsappProductMatch');

let testmed200Id;
let testmed400Id;
let testmed500Id;
let testCategoryId;
let testBrandId;
let msgSeq = 0;
let phoneSeq = 0;

function freshPhone() {
  phoneSeq += 1;
  return `92310${String(2000000 + phoneSeq)}`;
}

async function q(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function setFlag(enabled) {
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = ? WHERE id = 1', [enabled ? 1 : 0]);
}

async function insertProduct({ name, packSize, quantity, packPrice, unitPrice, barcode }) {
  const [res] = await pool.query(
    'INSERT INTO products (product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, category_id, brand_id, barcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [`UV-${name.slice(0, 8)}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, name, packSize, quantity, packPrice, unitPrice, testCategoryId, testBrandId, barcode],
  );
  return res.insertId;
}

async function inbound({ phone = freshPhone(), body, ts = 1700000000 }) {
  msgSeq += 1;
  const pid = `UV-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'inbound', 'text', ?, ?, 'received', 'live')",
    [pid, `${phone}@s.whatsapp.net`, phone, body, ts],
  );
  return { id: res.insertId, providerId: pid, phone };
}

async function claimedJob({ phone = freshPhone(), body, ts }) {
  const msg = await inbound({ phone, body, ts });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'unique-viable-test-worker');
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

async function match(text) {
  return matchProduct(pool, parseInquiry(text));
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  await setFlag(1);

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Unique Viable Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Unique Viable Test Brand')");
  testBrandId = brandRes.insertId;
  testmed200Id = await insertProduct({ name: 'TESTMED 200MG TABLET', packSize: 100, quantity: 0, packPrice: null, unitPrice: null, barcode: 'TM200001' });
  testmed400Id = await insertProduct({ name: 'TESTMED 400MG TABLET', packSize: 100, quantity: 500, packPrice: 800, unitPrice: 8, barcode: 'TM400001' });
  testmed500Id = await insertProduct({ name: 'TESTMED 500MG TABLET', packSize: 100, quantity: 0, packPrice: 900, unitPrice: 9, barcode: 'TM500001' });
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// --- (a) several variants, exactly one in-stock + priced survivor --------
test('(a) matcher: one in-stock + priced survivor among several is ambiguous, never picked', async () => {
  const r = await match('Testmed Tablet');
  assert.equal(r.decision, 'ambiguous');
  assert.equal(r.selectedId, null);
  assert.deepEqual(
    r.candidates.map((c) => Number(c.id)).sort((a, b) => a - b),
    [testmed200Id, testmed400Id, testmed500Id].sort((a, b) => a - b),
    'all three variants are listed as candidates',
  );
  // The sole viable variant is present only as a candidate, with its
  // availability annotated — it is NOT the selected product.
  const viable = r.candidates.find((c) => Number(c.id) === testmed400Id);
  assert.equal(viable.available_units, 500);
});

test('(a) engine: the same inquiry clarifies — no price or availability quoted for the survivor', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Testmed Tablet' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  // B2.2-variant: the clarification is now a numbered selection list.
  // The R6 safety point stands: no price or availability is quoted for
  // the in-stock survivor — it is only one numbered option.
  assert.match(text, /Aap ko kaunsi TESTMED TABLET product chahiye\?/);
  assert.match(text, /1\. TESTMED 200MG TABLET \(Pack of 100\)/);
  assert.match(text, /2\. TESTMED 400MG TABLET \(Pack of 100\)/);
  assert.match(text, /3\. TESTMED 500MG TABLET \(Pack of 100\)/);
  assert.match(text, /Barah-e-karam option ka number bhejein\./);
  assert.doesNotMatch(text, /Rs 8/, 'no price quoted for the in-stock survivor');
  assert.doesNotMatch(text, /Rs 9/, 'no price quoted for any variant');
  assert.doesNotMatch(text, /in stock/, 'no availability quoted for the survivor');
  assert.doesNotMatch(text, /500 units/, 'no stock figure quoted for the survivor');
});

// --- (b) named strength differs from the only in-stock variant ------------
test('(b) matcher: a strength that exists for no variant clarifies, never substitutes the in-stock one', async () => {
  // "Testmed 300mg Tablet": no 300mg variant exists, while the 400mg is
  // the only in-stock + priced variant. The old unique-viable logic must
  // not answer about the 400mg — a different strength is a different
  // medicine.
  const r = await match('Testmed 300mg Tablet');
  assert.equal(r.decision, 'unsafe_match');
  assert.equal(r.selectedId, null);
  assert.ok(r.candidates.some((c) => Number(c.id) === testmed400Id), 'in-stock 400mg listed, not picked');
  assert.ok(r.candidates.some((c) => Number(c.id) === testmed200Id));
  assert.ok(r.candidates.some((c) => Number(c.id) === testmed500Id));
});

test('(b) engine: the wrong-strength inquiry clarifies with no price quoted', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Testmed 300mg Tablet' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'clarified');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  // B2.2-variant: numbered selection list; still no price for the
  // in-stock 400mg variant (a different strength is a different medicine).
  assert.match(text, /Aap ko kaunsi TESTMED 300MG TABLET product chahiye\?/);
  assert.match(text, /1\. TESTMED 200MG TABLET \(Pack of 100\)/);
  assert.match(text, /2\. TESTMED 400MG TABLET \(Pack of 100\)/);
  assert.match(text, /3\. TESTMED 500MG TABLET \(Pack of 100\)/);
  assert.doesNotMatch(text, /Rs 8/, 'no price quoted for the in-stock 400mg variant');
  assert.doesNotMatch(text, /in stock/);
});

// --- (c) exact-name match still answers directly (no regression) ----------
test('(c) matcher: exact name still matches directly', async () => {
  const r = await match('Testmed 400mg Tablet');
  assert.equal(r.decision, 'exact_name');
  assert.equal(r.selectedId, testmed400Id);
});

test('(c) engine: exact name still answers directly with price and stock', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Testmed 400mg Tablet' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /TESTMED 400MG TABLET/);
  assert.match(text, /Rs 8\.00/);
  assert.match(text, /500 units/);
});

// --- (d) barcode match still answers directly (no regression) --------------
test('(d) matcher: barcode still matches directly', async () => {
  const r = await match('TM400001');
  assert.equal(r.decision, 'exact_barcode');
  assert.equal(r.selectedId, testmed400Id);
});

test('(d) engine: barcode still answers directly', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'TM400001' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  assert.match(send.calls[0].message, /TESTMED 400MG TABLET/);
});

// --- (e) genuinely unambiguous single candidate still answers -------------
test('(e) matcher: a prefix identifying exactly one named product still picks it', async () => {
  // "Testmed 500mg" narrows by strength to the single 500mg variant —
  // the customer named that one product, so it is selected even though
  // it is out of stock.
  const r = await match('Testmed 500mg');
  assert.equal(r.decision, 'unique_prefix');
  assert.equal(r.selectedId, testmed500Id);
});

test('(e) engine: the single named product is answered (out of stock, no price quoted)', async () => {
  const send = stubSend();
  const { job } = await claimedJob({ body: 'Testmed 500mg' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1);
  const text = send.calls[0].message;
  assert.match(text, /TESTMED 500MG TABLET/);
  assert.match(text, /filhal mojood nahi hai/);
  assert.doesNotMatch(text, /Rs 9/, 'out-of-stock reply quotes no price');
});

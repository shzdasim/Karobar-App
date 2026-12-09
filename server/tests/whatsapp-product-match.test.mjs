// WhatsApp product matching — tests (Phase 2.1 Phase A, Worker B).
// Runs against a SCRATCH COPY of the test-DB file
// (~/workspace/karobar-test-report/sqlite/karobar-real.sqlite, copied to a
// temp dir; the source is never opened for writing and no -wal/-shm is
// copied — the source -wal is 0 bytes). TEST data only; no real WhatsApp
// sends. Real catalogue rows used: PANADOL TABLET 500MG (id 3116,
// pack 200, unit 3.8146, pack 762.92), BRUFEN 200MG TAB (6788, qty 229),
// BRUFEN 400MG TAB (6787, price 0, qty 0), CHOCBAR x2 (8766/8767).
// Re-measured 2026-12-09 from the current test-DB copy: 14,122 products
// (audit's 14,203 is historical), 9 Panadol, 6 Brufen.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SOURCE_DB = path.join(os.homedir(), 'workspace', 'karobar-test-report', 'sqlite', 'karobar-real.sqlite');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-match-'));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
if (!fs.existsSync(SOURCE_DB)) throw new Error(`test DB copy missing: ${SOURCE_DB}`);
fs.copyFileSync(SOURCE_DB, SQLITE_PATH);

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;

let pool;
let normalizeInquiry;
let parseInquiry;
let matchProduct;

before(async () => {
  ({ pool } = (await import('../src/db.js')).default);
  ({ normalizeInquiry, parseInquiry, matchProduct } = (await import('../src/services/whatsappProductMatch.js')).default);
});

after(async () => {
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function match(text) {
  return matchProduct(pool, parseInquiry(text));
}

// --- normalizeInquiry -------------------------------------------------------
test('normalize: lowercase, trim, collapse spaces, keep strength info', () => {
  assert.equal(normalizeInquiry('  Do   You   Have  Panadol   500mg?  '), 'do you have panadol 500mg');
  assert.equal(normalizeInquiry('BRUFEN  400MG TAB'), 'brufen 400mg tab');
  assert.equal(normalizeInquiry('Panadol 150/500, please!'), 'panadol 150/500 please');
  assert.equal(normalizeInquiry(''), '');
  assert.equal(normalizeInquiry(null), '');
});

// --- parseInquiry -----------------------------------------------------------
test('parse: quantity + unit + strength + form are extracted, barcode null', () => {
  const p = parseInquiry('2 packs Panadol Tablet 500mg');
  assert.equal(p.quantity, 2);
  assert.equal(p.unit, 'pack');
  assert.equal(p.unitWord, 'packs');
  assert.deepEqual(p.strengthTokens, ['500mg']);
  assert.deepEqual(p.formTokens, ['tablet']);
  assert.equal(p.productText, 'panadol tablet 500mg');
  assert.equal(p.barcode, null);
});

test('parse: a strength number is NEVER mistaken for the requested quantity', () => {
  const p = parseInquiry('Panadol 500mg');
  assert.equal(p.quantity, null);
  assert.equal(p.unit, null);
  assert.deepEqual(p.strengthTokens, ['500mg']);
  assert.equal(p.productText, 'panadol 500mg');
  const p2 = parseInquiry('Brufen 400mg tab');
  assert.equal(p2.quantity, null);
  assert.deepEqual(p2.strengthTokens, ['400mg']);
});

test('parse: barcode token is extracted and removed from the product text', () => {
  const p = parseInquiry('PD00003116');
  assert.equal(p.barcode, 'pd00003116');
  assert.equal(p.productText, '');
  const p2 = parseInquiry('PRD-03116');
  assert.equal(p2.barcode, 'prd-03116');
  assert.equal(p2.productText, '');
});

test('parse: strips map to unit with the raw word preserved (no strip size exists)', () => {
  const p = parseInquiry('5 strips Brufen 200mg');
  assert.equal(p.quantity, 5);
  assert.equal(p.unit, 'unit');
  assert.equal(p.unitWord, 'strips');
  assert.equal(p.productText, 'brufen 200mg');
});

test('parse: "10 tablets" keeps the form token for narrowing', () => {
  const p = parseInquiry('10 tablets Brufen');
  assert.equal(p.quantity, 10);
  assert.equal(p.unit, 'unit');
  assert.deepEqual(p.formTokens, ['tablets']);
  assert.equal(p.productText, 'brufen');
});

// --- B2.1: strength vs quantity -------------------------------------------
test('parse (B2.1): a bare "<number> tablet" after a brand is a strength mention, never a quantity', () => {
  // Acceptance table, every row.
  const a = parseInquiry('BRUFEN 400 TABLET');
  assert.equal(a.quantity, null, 'BRUFEN 400 TABLET: 400 is the strength, not a quantity');
  assert.equal(a.unit, null);
  assert.equal(a.unitWord, null);
  assert.deepEqual(a.strengthTokens, []);
  assert.deepEqual(a.formTokens, ['tablet']);
  assert.equal(a.productText, 'brufen 400 tablet');

  const b = parseInquiry('BRUFEN 400MG TABLET');
  assert.equal(b.quantity, null);
  assert.deepEqual(b.strengthTokens, ['400mg']);
  assert.equal(b.productText, 'brufen 400mg tablet');

  const c = parseInquiry('BRUFEN 400 TABLET CHAHIYE');
  assert.equal(c.quantity, null);
  assert.equal(c.productText, 'brufen 400 tablet chahiye');

  const d = parseInquiry('2 TABLETS CHAHIYE');
  assert.equal(d.quantity, 2, 'number first = purchase quantity');
  assert.equal(d.unit, 'unit');
  assert.equal(d.unitWord, 'tablets');

  const e = parseInquiry('2 TABLET');
  assert.equal(e.quantity, 2);
  assert.equal(e.unit, 'unit');
  assert.equal(e.unitWord, 'tablet');
  assert.equal(e.productText, '');

  const f = parseInquiry('2 PACKET CHAHIYE');
  assert.equal(f.quantity, 2);
  assert.equal(f.unit, 'pack', 'packet is a pack word');
  assert.equal(f.unitWord, 'packet');

  const g = parseInquiry('BRUFEN 400MG 2 PACKETS');
  assert.equal(g.quantity, 2);
  assert.equal(g.unit, 'pack');
  assert.equal(g.unitWord, 'packets');
  assert.deepEqual(g.strengthTokens, ['400mg']);
  assert.equal(g.productText, 'brufen 400mg');
});

test('parse (B2.1): once a strength is specified, a later "<number> tablets" IS a quantity', () => {
  // "BRUFEN 400MG 2 TABLETS": 400mg is already the strength, so 2 cannot
  // be one — the refinement to the strict first-token rule, documented in
  // the extraction-rules comment. Without the strength token the same
  // phrase would be a strength mention.
  const p = parseInquiry('BRUFEN 400MG 2 TABLETS');
  assert.equal(p.quantity, 2);
  assert.equal(p.unit, 'unit');
  assert.equal(p.unitWord, 'tablets');
  assert.deepEqual(p.strengthTokens, ['400mg']);
  assert.equal(p.productText, 'brufen 400mg');
});

test('parse (B2.1): the guard skips a disqualified phrase and takes a later pack phrase', () => {
  // "BRUFEN 400 TABLET 2 PACKETS": "400 tablet" is a strength mention,
  // "2 packets" is the purchase quantity.
  const p = parseInquiry('BRUFEN 400 TABLET 2 PACKETS');
  assert.equal(p.quantity, 2);
  assert.equal(p.unit, 'pack');
  assert.equal(p.unitWord, 'packets');
  assert.equal(p.productText, 'brufen 400 tablet');
});

test('parse (B2.1): product names containing numbers keep their strengths, never a quantity', () => {
  const p = parseInquiry('PANADOL 500 TABLET');
  assert.equal(p.quantity, null);
  assert.equal(p.productText, 'panadol 500 tablet');
  const q = parseInquiry('BUTAMOL SYRUP 2MG/5ML 60ML');
  assert.equal(q.quantity, null);
  assert.deepEqual(q.strengthTokens, ['2mg/5ml', '60ml']);
  const r = parseInquiry('CEFTRON VIAL IM 250MG');
  assert.equal(r.quantity, null);
  assert.deepEqual(r.strengthTokens, ['250mg']);
  // Leading English filler before the number does not hide a quantity.
  const s = parseInquiry('please 2 tablets');
  assert.equal(s.quantity, 2);
  assert.equal(s.productText, '');
});

test('parse: leading English filler is stripped; Roman Urdu edge words strip too (B2.2-RU)', () => {
  assert.equal(parseInquiry('Do you have Panadol 500mg?').productText, 'panadol 500mg');
  assert.equal(parseInquiry('What is the price of Brufen 400?').productText, 'brufen 400');
  // B2.2-RU: the Roman Urdu question words 'kya' / 'hai' are edge
  // FILLER now (same as English filler), so they strip at the edge —
  // but 'ka' in the middle still stays in the product text, and the
  // matcher handles it by progressive trailing-token drop.
  assert.equal(parseInquiry('Brufen 400 ka rate kya hai').productText, 'brufen 400 ka');
});

// B2.2-variant: ONLY 'actually' was added to FILLER (ChatGPT Research
// Plan (3) decision). "Actually Novidat syrup" is a change-of-mind
// inquiry — the leading 'actually' strips at the edge so the matcher
// can supersede a pending selection. 'sorry' / 'ok' / 'okay' were NOT
// added and stay in the product text.
test('parse (B2.2-variant): leading "actually" strips; sorry/ok do not', () => {
  assert.equal(parseInquiry('Actually Novidat syrup').productText, 'novidat syrup');
  assert.equal(parseInquiry('Actually, do you have Panadol?').productText, 'panadol');
  // 'sorry' / 'ok' are NOT filler: they block edge-stripping entirely,
  // so they stay in the product text (and the matcher clarifies).
  assert.equal(parseInquiry('Sorry, do you have Panadol?').productText, 'sorry do you have panadol');
  assert.equal(parseInquiry('Ok Panadol 500mg').productText, 'ok panadol 500mg');
});

test('parse: empty message parses to empty everything', () => {
  const p = parseInquiry('   ');
  assert.deepEqual(p, {
    normalized: '', barcode: null, quantity: null, unit: null, unitWord: null,
    strengthTokens: [], formTokens: [], productText: '',
  });
});

// --- matchProduct: barcode --------------------------------------------------
test('match: exact barcode finds PANADOL TABLET 500MG', async () => {
  const r = await match('PD00003116');
  assert.equal(r.decision, 'exact_barcode');
  assert.equal(r.method, 'barcode');
  assert.equal(r.selectedId, 3116);
  assert.equal(r.candidates[0].name, 'PANADOL TABLET 500MG');
});

test('match: product code finds the same product (case-insensitive)', async () => {
  const r = await match('PRD-03116');
  assert.equal(r.decision, 'exact_barcode');
  assert.equal(r.selectedId, 3116);
});

test('match: invalid barcode matches nothing (unmatched, never a guess)', async () => {
  const r = await match('PD99999999');
  assert.equal(r.decision, 'unmatched');
  assert.equal(r.selectedId, null);
  assert.deepEqual(r.candidates, []);
});

// --- matchProduct: exact name ----------------------------------------------
test('match: exact unique name', async () => {
  const r = await match('Panadol Tablet 500mg');
  assert.equal(r.decision, 'exact_name');
  assert.equal(r.selectedId, 3116);
});

test('match: exact name still matches when the stored name has double spaces', async () => {
  // Stored as 'BRUFEN  400MG TAB' (double space) — exact-name comparison
  // normalises both sides, so the single-spaced query matches.
  const r = await match('Brufen 400mg Tab');
  assert.equal(r.decision, 'exact_name');
  assert.equal(r.selectedId, 6787);
});

test('match: duplicate exact name is ambiguous, never picks the first row', async () => {
  const r = await match('CHOCBAR');
  assert.equal(r.decision, 'ambiguous');
  assert.equal(r.selectedId, null);
  assert.deepEqual(r.candidates.map((c) => c.id).sort((a, b) => a - b), [8766, 8767]);
});

// --- matchProduct: prefix ---------------------------------------------------
test('match: unique prefix (Panadol Tablet 500)', async () => {
  const r = await match('Panadol Tablet 500');
  assert.equal(r.decision, 'unique_prefix');
  assert.equal(r.selectedId, 3116);
});

test('match: multiple prefix candidates is ambiguous and picks nothing', async () => {
  const r = await match('Panadol');
  assert.equal(r.decision, 'ambiguous');
  assert.equal(r.selectedId, null);
  assert.ok(r.candidates.length >= 2, 'Panadol must have several candidates');
  assert.ok(r.candidates.some((c) => c.id === 3116));
  const r2 = await match('Brufen');
  assert.equal(r2.decision, 'ambiguous');
  assert.equal(r2.selectedId, null);
});

test('match: non-adjacent strength works (Panadol 500mg — "tablet" sits between)', async () => {
  const r = await match('Panadol 500mg');
  assert.equal(r.decision, 'unique_prefix');
  assert.equal(r.selectedId, 3116);
});

test('match: strength mismatch is unsafe, never a silent substitution', async () => {
  const r = await match('Brufen 300mg Tab');
  assert.equal(r.decision, 'unsafe_match');
  assert.equal(r.selectedId, null);
  // The look-alikes are returned unpicked so the engine can clarify.
  assert.ok(r.candidates.some((c) => c.id === 6788), '200mg offered as alternative');
  assert.ok(r.candidates.some((c) => c.id === 6787), '400mg offered as alternative');
});

// B2.2-variant: "Actually Novidat syrup" is a change-of-mind inquiry
// ('actually' strips at the edge). The catalogue names the suspensions
// SUSPENTION, not syrup, so the form narrowing finds no syrup variant —
// unsafe_match with all 6 real Novidat rows, unpicked, in matcher
// order. The engine turns this into a new 6-item selection list.
test('match (B2.2-variant): "Actually Novidat syrup" is unsafe_match with the 6 real Novidat rows', async () => {
  const r = await match('Actually Novidat syrup');
  assert.equal(r.decision, 'unsafe_match');
  assert.equal(r.selectedId, null);
  assert.deepEqual(r.candidates.map((c) => c.id), [11564, 11565, 20184, 11566, 11567, 11568]);
  // The trailing form token 'syrup' is never dropped by the prefix
  // attempts, so no prefix attempt matches and the fallback reports
  // the most specific attempt tried — the customer's own words.
  assert.equal(r.matchedQuery, 'novidat syrup');
});

test('match: formulation/form mismatch is unsafe (200mg cream does not exist)', async () => {
  const r = await match('Brufen 200mg Cream');
  assert.equal(r.decision, 'unsafe_match');
  assert.equal(r.selectedId, null);
});

test('match: missing strength NEVER picks the only in-stock + priced tablet (R6)', async () => {
  // "Brufen Tab": 400MG TAB is qty 0 AND price 0; 200MG TAB is in stock
  // and priced — but the customer never named the strength, so the
  // unique-viable pick is REMOVED: the result is ambiguous and the
  // engine must clarify, never answer about the 200mg variant.
  const r = await match('Brufen Tab');
  assert.equal(r.decision, 'ambiguous');
  assert.equal(r.selectedId, null);
  assert.ok(r.candidates.some((c) => c.id === 6788), '200mg listed as a candidate');
  assert.ok(r.candidates.some((c) => c.id === 6787), '400mg listed as a candidate');
});

test('match: missing strength and pack size is ambiguous, never a unique-viable pick (R6)', async () => {
  // TABLET CF is qty 0; TABLET 500MG is the only in-stock + priced tablet
  // — but the customer never named the strength, so no variant is
  // selected; the engine must clarify instead.
  const r = await match('Panadol Tablet');
  assert.equal(r.decision, 'ambiguous');
  assert.equal(r.selectedId, null);
  assert.ok(r.candidates.some((c) => c.id === 3116), '500mg listed as a candidate');
  assert.ok(r.candidates.length >= 2, 'several Panadol tablets listed');
});

test('match: trailing junk words are dropped progressively (no language mapping)', async () => {
  const r = await match('Brufen 400 ka rate kya hai');
  assert.equal(r.decision, 'unique_prefix');
  assert.equal(r.selectedId, 6787);
});

test('match: quantity phrase does not disturb matching (1 pack Panadol 500mg)', async () => {
  const r = await match('1 pack Panadol Tablet 500mg');
  assert.equal(r.decision, 'exact_name');
  assert.equal(r.selectedId, 3116);
});

test('match: quantity in tablets keeps the form but does not pick a variant (R6)', async () => {
  // "10 tablets Brufen": both 200mg and 400mg tablets survive the form
  // narrowing, and only the 200mg is in stock + priced — that no longer
  // selects it. Ambiguous; the engine must clarify the strength.
  const r = await match('10 tablets Brufen');
  assert.equal(r.decision, 'ambiguous');
  assert.equal(r.selectedId, null);
  assert.ok(r.candidates.some((c) => c.id === 6788), '200mg listed as a candidate');
  assert.ok(r.candidates.some((c) => c.id === 6787), '400mg listed as a candidate');
});

// --- B2.1: strength vs quantity (match level) ------------------------------
test('match (B2.1): "BRUFEN 400 TABLET" is ambiguous, never a 400-tablet quantity', async () => {
  // The parser no longer strips "400 tablet" as a quantity, so the
  // product text stays "brufen 400 tablet" — but the bare 400 cannot
  // narrow by strength, so both tablet variants survive and the engine
  // must clarify. The old behaviour (quantity 400, productText 'brufen')
  // was ambiguous too, but for the wrong reason and with a wrong
  // quantity attached.
  assert.equal(parseInquiry('BRUFEN 400 TABLET').quantity, null);
  const r = await match('BRUFEN 400 TABLET');
  assert.equal(r.decision, 'ambiguous');
  assert.equal(r.selectedId, null);
  assert.ok(r.candidates.some((c) => c.id === 6788), '200mg listed as a candidate');
  assert.ok(r.candidates.some((c) => c.id === 6787), '400mg listed as a candidate');
});

test('match (B2.1): strength + explicit pack quantity still identifies the product', async () => {
  const r = await match('BRUFEN 400MG 2 PACKETS');
  assert.equal(r.decision, 'unique_prefix');
  assert.equal(r.selectedId, 6787);
  assert.equal(parseInquiry('BRUFEN 400MG 2 PACKETS').quantity, 2);
  const r2 = await match('BRUFEN 400MG 2 TABLETS');
  assert.equal(r2.decision, 'unique_prefix');
  assert.equal(r2.selectedId, 6787);
  assert.equal(parseInquiry('BRUFEN 400MG 2 TABLETS').quantity, 2);
});

test('match (B2.1): "BRUFEN 400MG TABLET" still identifies the 400mg tablet', async () => {
  const r = await match('BRUFEN 400MG TABLET');
  assert.equal(r.decision, 'unique_prefix');
  assert.equal(r.selectedId, 6787);
});

test('match: no match at all is unmatched', async () => {
  const r = await match('WATNOTREALXYZ 500mg');
  assert.equal(r.decision, 'unmatched');
  assert.equal(r.selectedId, null);
  assert.deepEqual(r.candidates, []);
});

test('match: empty message is unmatched', async () => {
  const r = await matchProduct(pool, '');
  assert.equal(r.decision, 'unmatched');
  assert.equal(r.selectedId, null);
});

test('match: a conn without .query() throws instead of failing silently', async () => {
  await assert.rejects(() => matchProduct(null, parseInquiry('Panadol')), /conn.*\.query/);
});

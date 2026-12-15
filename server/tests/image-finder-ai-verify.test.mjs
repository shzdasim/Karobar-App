// Image Finder AI verification (2026-12-15): optional Cube-AI second
// opinion on the top 3 candidates per entity. Mock AI only — no network,
// no real key. Covers: Gemini vision inline image correct/wrong rerank
// (wrong forced low-confidence/unticked, never auto-applied), Groq
// text-only model title/source fallback, Groq vision-capable model,
// no-key deterministic fallback, provider-failure fallback, the top-3
// bound in scan and in batch resume, and the ai_* candidate columns.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3513;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `image-finder-ai-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_STORAGE_DIR = STORAGE_DIR;
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let finder;
let aiVerify;
let adminToken;
let brandId;
const products = {};

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(600, 7),
]);

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: resp.status, json, text };
}
const productImage = (id) => dbq(`SELECT COALESCE(image,'') FROM products WHERE id=${id};`);

function setCubeSettings({ geminiKey = null, geminiModel = 'gemini-test-model', groqKey = null, groqModel = 'llama-3.3-70b-versatile', aiEnabled = 1 } = {}) {
  const q = (v) => (v === null ? 'NULL' : `'${v}'`);
  dbq(`UPDATE settings SET cube_ai_enabled=${aiEnabled}, cube_gemini_enabled=1,
       cube_gemini_api_key=${q(geminiKey)}, cube_gemini_model=${q(geminiModel)},
       cube_groq_enabled=1, cube_groq_api_key=${q(groqKey)}, cube_groq_model=${q(groqModel)};`);
}

// Mock AI fetch: records calls, replies with the given per-candidate
// verdicts in whichever provider shape the URL implies.
function mockAi(verdicts, calls) {
  return async (url, opts) => {
    calls.push({ url: String(url), headers: opts.headers || {}, body: JSON.parse(opts.body) });
    const payload = JSON.stringify({ results: verdicts });
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: payload }] } }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: payload } }] }) };
  };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  finder = (await import('../src/services/imageFinder.js')).default
    || await import('../src/services/imageFinder.js');
  aiVerify = finder.aiVerify;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');

  dbq(`INSERT INTO categories (name) VALUES ('TEST AIVERIFY CAT');
       INSERT INTO brands (name) VALUES ('GSK');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST AIVERIFY CAT';"));
  brandId = Number(dbq("SELECT id FROM brands WHERE name='GSK';"));
  const mk = (code, name) => {
    dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
           pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price,
           category_id, brand_id, barcode)
         VALUES ('${code}','${name}','Tablet',100,1000,500,1000,5,10,${catId},${brandId},'${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  products.nokey = mk('AIV-A', 'Panadol 500mg');
  products.gemini = mk('AIV-B', 'Panadol 500mg');
  products.groqText = mk('AIV-C', 'Panadol 500mg');
  products.groqVision = mk('AIV-D', 'Panadol 500mg');
  products.failure = mk('AIV-E', 'Panadol 500mg');
  products.batch = mk('AIV-F', 'Aiverify Batchmed 10mg');

  await finder.saveSettings({ image_finder_enabled: 1, image_finder_provider: 'chain' });
  setCubeSettings({}); // no Cube keys by default
  finder.setDownloaderForTests(async () => PNG);

  const login = await api(null, '/api/login', { method: 'POST', body: { email: 'admin@example.com', password: 'password' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  adminToken = login.json.token;
});

after(async () => {
  try {
    finder?.setSearchProviderForTests(null); finder?.setDownloaderForTests(null);
    finder?.setAiFetchForTests(null); finder?.setFetchForTests(null);
  } catch { /* ignore */ }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('unit: provider plans, Groq vision detection, verdict normalisation, rerank math', () => {
  assert.equal(aiVerify.groqModelSupportsVision('llama-3.3-70b-versatile'), false);
  assert.equal(aiVerify.groqModelSupportsVision('meta-llama/llama-4-scout-17b-16e-instruct'), true);
  assert.equal(aiVerify.groqModelSupportsVision('llama-3.2-11b-vision-preview'), true);

  // Gemini first, Groq second; disabled flags and missing keys drop plans.
  assert.deepEqual(
    aiVerify.aiVerificationPlans({ geminiKey: 'g', groqKey: 'q', groqModel: 'llama-3.3-70b-versatile' })
      .map((p) => `${p.provider}-${p.mode}`),
    ['gemini-vision', 'groq-text']);
  assert.deepEqual(aiVerify.aiVerificationPlans({ geminiKey: 'g', aiEnabled: false }), []);
  assert.deepEqual(aiVerify.aiVerificationPlans({ geminiKey: 'g', geminiEnabled: false }), []);
  assert.deepEqual(aiVerify.aiVerificationPlans({}), []);

  // Inconsistent replies are downgraded, never trusted upward.
  const [downgraded] = aiVerify.parseAiVerdicts(
    '{"results":[{"index":1,"verdict":"correct","score":95,"mismatches":["strength: expected 500mg, pack shows 250mg"]}]}', 1, 'vision');
  assert.equal(downgraded.verdict, 'uncertain');
  const [wrong] = aiVerify.parseAiVerdicts(
    '{"results":[{"index":1,"verdict":"wrong","score":80,"explanation":"250mg pack"}]}', 1, 'vision');
  assert.equal(wrong.ai_score, 35);
  assert.ok(wrong.mismatches.length >= 1);
  assert.equal(aiVerify.parseAiVerdicts('not json at all', 2, 'vision'), null);
  // A skipped candidate gets its own uncertain, not a borrowed verdict.
  const pair = aiVerify.parseAiVerdicts(
    '{"results":[{"index":2,"verdict":"correct","score":90,"mismatches":[]}]}', 2, 'vision');
  assert.equal(pair[0].verdict, 'uncertain');
  assert.equal(pair[1].verdict, 'correct');

  // Rerank: wrong sinks low, correct lifts, unchecked is untouched.
  assert.ok(aiVerify.applyAiToScore(95, [], { verdict: 'wrong', ai_score: 10 }).score <= 25);
  assert.ok(aiVerify.applyAiToScore(60, [], { verdict: 'correct', ai_score: 95 }).score > 60);
  assert.equal(aiVerify.applyAiToScore(60, [], { verdict: 'unchecked', ai_score: null }).score, 60);
  assert.ok(aiVerify.applyAiToScore(95, [], { verdict: 'uncertain', ai_score: 40 }).score <= 74);
  assert.equal(
    aiVerify.applyAiToScore(95, ['barcode_exact_match'], { verdict: 'uncertain', ai_score: 40 }).score, 95);
});

test('schema: ai_* columns exist; migration files present for both drivers', () => {
  const cols = dbq("SELECT GROUP_CONCAT(name) FROM pragma_table_info('image_finder_candidates');");
  for (const col of ['ai_verdict', 'ai_score', 'ai_explanation', 'ai_checked_by', 'ai_mismatches']) {
    assert.ok(cols.split(',').includes(col), `missing column ${col}: ${cols}`);
  }
  for (const f of ['server/migrations/2026-12-15-image-finder-ai-verify.sql',
    'server/migrations-sqlite/2026-12-15-image-finder-ai-verify.sql']) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), f);
  }
});

const FIVE_CANDIDATES = [
  { title: 'Panadol 500mg Tablet pack of 100 GSK', image_url: 'https://www.gsk.com/a.png', source_url: 'https://www.gsk.com/products/panadol' },
  { title: 'Panadol 500mg Tablet GSK', image_url: 'https://dvago.pk/b.jpg', source_url: 'https://dvago.pk/products/panadol' },
  { title: 'Panadol 500mg', image_url: 'https://example.pk/c.jpg', source_url: 'https://example.pk/panadol' },
  { title: 'Panadol tablets', image_url: 'https://example.pk/d.jpg', source_url: 'https://example.pk/panadol-tabs' },
  { title: 'Pain relief tablets', image_url: 'https://example.pk/e.jpg', source_url: 'https://example.pk/pain' },
];

test('no Cube key: deterministic fallback, top-3 marked unchecked, AI never called', async () => {
  setCubeSettings({});
  const calls = [];
  finder.setAiFetchForTests(mockAi([], calls));
  finder.setSearchProviderForTests(async () => FIVE_CANDIDATES);
  const r = await finder.scanEntity('product', products.nokey, {});
  assert.equal(calls.length, 0, 'no key must mean no AI call');
  assert.equal(r.ai_verification.checked, 3);
  assert.equal(r.ai_verification.checked_by, 'deterministic');
  assert.equal(r.candidates.length, 5);
  for (const c of r.candidates.slice(0, 3)) {
    assert.equal(c.ai_verdict, 'unchecked');
    assert.equal(c.ai_checked_by, 'deterministic');
    assert.equal(c.ai_score, null);
    assert.match(c.ai_explanation, /No Cube AI key/);
  }
  // Bound: candidates past the top 3 are not checked at all.
  for (const c of r.candidates.slice(3)) assert.equal(c.ai_verdict, null);
  // Deterministic order preserved, nothing applied.
  const scores = r.candidates.map((c) => c.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
  assert.equal(productImage(products.nokey), '');
});

test('Gemini vision: correct lifts, wrong sinks low/unticked with explanation, never auto-applies', async () => {
  setCubeSettings({ geminiKey: 'test-gemini-key' });
  const calls = [];
  // AI sees the top 3 in deterministic order: #1 pack actually shows
  // 250mg (wrong despite the perfect title), #2 is the right pack,
  // #3 unreadable.
  finder.setAiFetchForTests(mockAi([
    { index: 1, verdict: 'wrong', score: 8, explanation: 'Pack in the image reads Panadol 250mg.', mismatches: ['strength: expected 500mg, pack shows 250mg'] },
    { index: 2, verdict: 'correct', score: 96, explanation: 'Pack reads Panadol 500mg Tablet, GSK.', mismatches: [] },
    { index: 3, verdict: 'uncertain', score: 40, explanation: 'Pack text is cropped out.', mismatches: [] },
  ], calls));
  finder.setSearchProviderForTests(async () => FIVE_CANDIDATES.slice(0, 4));

  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'product', entity_id: products.gemini },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ai_verification.checked, 3);
  assert.equal(r.json.ai_verification.checked_by, 'gemini-vision:gemini-test-model');
  assert.deepEqual(r.json.ai_verification.verdicts, { wrong: 1, correct: 1, uncertain: 1 });

  // Exactly ONE Gemini call, pack images inline, facts in the prompt.
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-test-model:generateContent/);
  // Regression (live test 2026-12-15): the Gemini key must travel in the
  // x-goog-api-key header, never as ?key= in the URL (log leakage).
  assert.equal(calls[0].headers['x-goog-api-key'], 'test-gemini-key');
  assert.ok(!calls[0].url.includes('test-gemini-key'), 'key must not appear in URL');
  assert.ok(!/[?&]key=/.test(calls[0].url), 'no key query param');
  const parts = calls[0].body.contents[0].parts;
  const inline = parts.filter((p) => p.inline_data);
  assert.equal(inline.length, 3);
  assert.equal(inline[0].inline_data.mime_type, 'image/png');
  assert.equal(inline[0].inline_data.data, PNG.toString('base64'));
  assert.match(parts[0].text, /Panadol 500mg/);
  assert.match(parts[0].text, /Brand \/ manufacturer: GSK/);
  assert.match(parts[0].text, /Pack size: 100/);

  const byTitle = Object.fromEntries(r.json.candidates.map((c) => [c.title, c]));
  const wrong = byTitle['Panadol 500mg Tablet pack of 100 GSK'];
  const correct = byTitle['Panadol 500mg Tablet GSK'];
  assert.equal(correct.ai_verdict, 'correct');
  assert.equal(correct.ai_score, 96);
  assert.equal(r.json.candidates[0].id, correct.id, 'correct candidate re-ranked first');
  assert.equal(wrong.ai_verdict, 'wrong');
  assert.ok(wrong.score <= 25, `wrong score ${wrong.score}`);
  assert.equal(wrong.low_confidence, true, 'wrong verdict must be low-confidence (unticked)');
  assert.equal(wrong.confidence, 'low');
  assert.match(wrong.ai_explanation, /250mg/);
  assert.deepEqual(wrong.ai_mismatches, ['strength: expected 500mg, pack shows 250mg']);
  assert.ok(wrong.score_reasons.includes('ai_verdict_wrong'));
  // 4th candidate beyond the bound stays unchecked.
  assert.equal(byTitle['Panadol tablets'].ai_verdict, null);
  // Never auto-applied, and approving the wrong one needs explicit confirm.
  assert.equal(productImage(products.gemini), '');
  await assert.rejects(
    () => finder.approveCandidate(wrong.id, {}),
    (e) => e.code === 'low_confidence_confirmation_required');
});

test('Groq text-only model: title/source fallback, no image parts, score capped', async () => {
  setCubeSettings({ groqKey: 'test-groq-key', groqModel: 'llama-3.3-70b-versatile' });
  const calls = [];
  finder.setAiFetchForTests(mockAi([
    { index: 1, verdict: 'correct', score: 99, explanation: 'Title states the exact product, brand and pack.', mismatches: [] },
    { index: 2, verdict: 'uncertain', score: 50, explanation: 'Title omits pack size.', mismatches: [] },
    { index: 3, verdict: 'uncertain', score: 45, explanation: 'Title too terse.', mismatches: [] },
  ], calls));
  finder.setSearchProviderForTests(async () => FIVE_CANDIDATES.slice(0, 3));
  const r = await finder.scanEntity('product', products.groqText, {});
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.groq\.com\/openai\/v1\/chat\/completions/);
  assert.equal(calls[0].body.model, 'llama-3.3-70b-versatile');
  const content = calls[0].body.messages[0].content;
  assert.ok(content.every((p) => p.type === 'text'), 'text model must not receive image parts');
  assert.match(content[0].text, /You cannot see the images/);
  const top = r.candidates.find((c) => c.ai_verdict === 'correct');
  assert.equal(top.ai_checked_by, 'groq-text:llama-3.3-70b-versatile');
  assert.equal(top.ai_score, 85, 'text-only verdict capped at 85');
  assert.equal(productImage(products.groqText), '');
});

test('Groq vision-capable model: image_url parts sent, wrong verdict sinks', async () => {
  setCubeSettings({ groqKey: 'test-groq-key', groqModel: 'meta-llama/llama-4-scout-17b-16e-instruct' });
  const calls = [];
  finder.setAiFetchForTests(mockAi([
    { index: 1, verdict: 'wrong', score: 12, explanation: 'Pack shows a syrup bottle, not tablets.', mismatches: ['form: expected Tablet, pack shows Syrup'] },
    { index: 2, verdict: 'correct', score: 92, explanation: 'Pack matches.', mismatches: [] },
    { index: 3, verdict: 'uncertain', score: 40, explanation: 'Blurry pack.', mismatches: [] },
  ], calls));
  finder.setSearchProviderForTests(async () => FIVE_CANDIDATES.slice(0, 3));
  const r = await finder.scanEntity('product', products.groqVision, {});
  const content = calls[0].body.messages[0].content;
  const images = content.filter((p) => p.type === 'image_url');
  assert.equal(images.length, 3);
  assert.match(images[0].image_url.url, /^data:image\/png;base64,/);
  const wrong = r.candidates.find((c) => c.ai_verdict === 'wrong');
  assert.equal(wrong.ai_checked_by, 'groq-vision:meta-llama/llama-4-scout-17b-16e-instruct');
  assert.equal(wrong.low_confidence, true);
  assert.equal(r.candidates[0].ai_verdict, 'correct');
  assert.equal(productImage(products.groqVision), '');
});

test('provider failure: scan still succeeds on deterministic ranking, key never leaked', async () => {
  setCubeSettings({ geminiKey: 'test-gemini-key' });
  finder.setAiFetchForTests(async () => ({
    ok: false, status: 500,
    json: async () => ({ error: { message: 'backend exploded' } }),
  }));
  finder.setSearchProviderForTests(async () => FIVE_CANDIDATES.slice(0, 3));
  const r = await finder.scanEntity('product', products.failure, {});
  assert.equal(r.candidates.length, 3);
  for (const c of r.candidates) {
    assert.equal(c.ai_verdict, 'unchecked');
    assert.equal(c.ai_checked_by, 'deterministic');
    assert.match(c.ai_explanation, /AI verification unavailable/);
    assert.ok(!c.ai_explanation.includes('test-gemini-key'));
  }
  assert.equal(r.candidates[0].title, FIVE_CANDIDATES[0].title, 'deterministic winner stays first');
  assert.equal(productImage(products.failure), '');
});

test('batch resume: unchecked top-3 verified once, bound held, no re-verification', async () => {
  setCubeSettings({});
  const calls = [];
  finder.setAiFetchForTests(mockAi([], calls));
  // Pre-existing pending candidates (e.g. scanned before this feature).
  for (const [i, score] of [90, 80, 70, 60].entries()) {
    dbq(`INSERT INTO image_finder_candidates
           (entity_type, entity_id, query, title, image_url, source_url, provider,
            score, confidence, low_confidence, score_reasons, status)
         VALUES ('product', ${products.batch}, 'q', 'Aiverify Batchmed 10mg ${i}',
                 'https://example.pk/batch-${i}.jpg', 'https://example.pk/batch-${i}',
                 'duckduckgo', ${score}, 'high', 0, '[]', 'pending');`);
  }
  const first = await finder.nextBatch({ type: 'product', search: 'Aiverify Batchmed', size: 20 });
  const item = first.items.find((i) => i.entity.id === products.batch);
  assert.ok(item, 'batch card present');
  assert.equal(item.reused_pending, true);
  assert.equal(item.ai_verification.checked, 3);
  assert.equal(item.candidates.filter((c) => c.ai_verdict === 'unchecked').length, 3);
  assert.equal(item.candidates[3].ai_verdict, null, '4th candidate past the bound');
  assert.equal(calls.length, 0, 'no key, no AI call');

  const second = await finder.nextBatch({ type: 'product', search: 'Aiverify Batchmed', size: 20 });
  const again = second.items.find((i) => i.entity.id === products.batch);
  assert.equal(again.ai_verification.checked, 0, 'already-checked candidates are not re-verified');
  assert.equal(productImage(products.batch), '');

  // Adding a Cube key later upgrades the 'unchecked' top-3 to real AI
  // verdicts on the next batch resume — deterministic marks never block it.
  setCubeSettings({ geminiKey: 'test-gemini-key' });
  const upgradeCalls = [];
  finder.setAiFetchForTests(mockAi([
    { index: 1, verdict: 'correct', score: 93, explanation: 'Pack matches.', mismatches: [] },
    { index: 2, verdict: 'correct', score: 90, explanation: 'Pack matches.', mismatches: [] },
    { index: 3, verdict: 'uncertain', score: 40, explanation: 'Blurry.', mismatches: [] },
  ], upgradeCalls));
  const third = await finder.nextBatch({ type: 'product', search: 'Aiverify Batchmed', size: 20 });
  const upgraded = third.items.find((i) => i.entity.id === products.batch);
  assert.equal(upgradeCalls.length, 1);
  assert.equal(upgraded.ai_verification.checked, 3);
  assert.equal(upgraded.ai_verification.checked_by, 'gemini-vision:gemini-test-model');
  assert.equal(upgraded.candidates.filter((c) => c.ai_verdict === 'correct').length, 2);
  assert.equal(upgraded.candidates[3].ai_verdict, null, 'bound still held after upgrade');
  assert.equal(productImage(products.batch), '');
});

test('live-test regressions: 503 retried; fresh batch card carries ai_verification', async () => {
  // 2026-12-15 live batch: Gemini 503 "high demand" downgraded 7/20
  // cards to deterministic with no retry, and nextBatch dropped the
  // fresh scan's ai_verification summary (every card said checked: 0).
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST AIVERIFY CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='GSK';"));
  dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
         pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price,
         category_id, brand_id, barcode)
       VALUES ('AIV-G','Retrymed 10mg','Tablet',100,1000,500,1000,5,10,${catId},${brandId},'AIV-G-BC');`);
  const retryId = Number(dbq("SELECT id FROM products WHERE product_code='AIV-G';"));
  setCubeSettings({ geminiKey: 'test-gemini-key' });
  aiVerify.setAiRetryDelayForTests(1);
  let attempt = 0;
  const calls = [];
  finder.setAiFetchForTests(async (url, opts) => {
    calls.push({ url: String(url), headers: opts.headers || {} });
    attempt += 1;
    if (attempt === 1) {
      return { ok: false, status: 503, json: async () => ({ error: { message: 'high demand' } }) };
    }
    const payload = JSON.stringify({ results: [
      { index: 1, verdict: 'correct', score: 94, explanation: 'Pack matches.', mismatches: [] },
    ] });
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: payload }] } }] }) };
  });
  finder.setSearchProviderForTests(async () => [
    { title: 'Retrymed 10mg Tablet pack of 100 GSK', image_url: 'https://example.pk/retry.jpg', source_url: 'https://example.pk/retry' },
  ]);
  try {
    const batch = await finder.nextBatch({ type: 'product', search: 'Retrymed', size: 20 });
    const item = batch.items.find((i) => i.entity.id === retryId);
    assert.ok(item, 'batch card present');
    assert.equal(calls.length, 2, '503 must be retried once before succeeding');
    assert.equal(item.ai_verification.checked, 1, 'fresh-scan summary must reach the card');
    assert.equal(item.ai_verification.checked_by, 'gemini-vision:gemini-test-model');
    assert.equal(item.candidates[0].ai_verdict, 'correct');
    assert.equal(productImage(retryId), '');
  } finally {
    aiVerify.setAiRetryDelayForTests(null);
  }
});

test('dual source: Gemini writes query, DuckDuckGo fetches both, agreement merges+boosts', async () => {
  // Malik 2026-12-15: fetch from BOTH DuckDuckGo and Gemini. Gemini
  // cannot return image URLs, so it writes queries; DDG fetches base +
  // Gemini query; pharmacy + DDG same image merges with agreement boost.
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST AIVERIFY CAT';"));
  const brandId2 = Number(dbq("SELECT id FROM brands WHERE name='GSK';"));
  dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
         pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price,
         category_id, brand_id, barcode)
       VALUES ('AIV-H','Dualmed 500mg','Tablet',100,1000,500,1000,5,10,${catId},${brandId2},'AIV-H-BC');`);
  const dualId = Number(dbq("SELECT id FROM products WHERE product_code='AIV-H';"));
  setCubeSettings({ geminiKey: 'test-gemini-key' });
  finder.setSearchProviderForTests(null);
  finder.setPacingForTests(0);
  const sharedImg = 'https://chemistdirect.pk/cdn/dualmed-500mg.jpg';
  const fetched = [];
  finder.setFetchForTests(async (url) => {
    const u = String(url);
    fetched.push(u);
    const reply = (body, status = 200, contentType = 'text/html') => ({
      ok: status >= 200 && status < 300, status, url: u,
      headers: { get: () => contentType },
      text: async () => body,
      json: async () => JSON.parse(body),
    });
    if (/robots\.txt$/.test(u)) return reply('', 404, 'text/plain');
    if (u.includes('chemistdirect.pk/search')) {
      return reply('<html><body><a href="/products/dualmed-500mg-tab">Dualmed</a></body></html>');
    }
    if (u.includes('chemistdirect.pk/products/dualmed-500mg-tab')) {
      return reply(`<html><head><script type="application/ld+json">${JSON.stringify({
        '@type': 'Product', name: 'Dualmed 500mg Tab', image: sharedImg,
        url: 'https://chemistdirect.pk/products/dualmed-500mg-tab',
        description: "Product Form: TabletsPack Size: 100'sManufactured By: GSK",
      })}</script></head></html>`);
    }
    if (u.includes('duckduckgo.com/?q=')) return reply('<html>vqd="55-66"</html>');
    if (u.includes('duckduckgo.com/i.js')) {
      const q = new URL(u).searchParams.get('q') || '';
      const isGeminiQuery = q.includes('Dualmed 500mg GSK Pakistan pack');
      return reply(JSON.stringify({ results: [
        // Same image the pharmacy showed: independent agreement.
        { title: 'Dualmed 500mg Tablet pack of 100 GSK', image: sharedImg,
          thumbnail: sharedImg, url: 'https://chemistdirect.pk/products/dualmed-500mg-tab' },
        ...(isGeminiQuery ? [{
          title: 'Dualmed 500mg GSK Pakistan pack of 100 tablets',
          image: 'https://cdn.example.pk/dualmed-gemini-query.jpg',
          thumbnail: 'https://cdn.example.pk/dualmed-gemini-query.jpg',
          url: 'https://example.pk/dualmed',
        }] : []),
      ] }), 200, 'application/json');
    }
    throw new Error(`unexpected URL ${u}`);
  });
  const aiCalls = [];
  finder.setAiFetchForTests(async (url, opts) => {
    const body = JSON.parse(opts.body);
    aiCalls.push({ url: String(url), headers: opts.headers || {}, body });
    const prompt = body.contents[0].parts[0].text;
    const payload = prompt.includes('write image-search queries')
      ? JSON.stringify({ queries: [
          'Dualmed 500mg GSK Pakistan pack of 100 tablets',
          'https://invented.example/dualmed.jpg', // must be discarded
        ] })
      : JSON.stringify({ results: [
          { index: 1, verdict: 'correct', score: 97, explanation: 'Pack reads Dualmed 500mg GSK.', mismatches: [] },
          { index: 2, verdict: 'correct', score: 95, explanation: 'Pack reads Dualmed 500mg GSK.', mismatches: [] },
          { index: 3, verdict: 'uncertain', score: 40, explanation: 'Unreadable.', mismatches: [] },
        ] });
    return { ok: true, status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: payload }] } }] }) };
  });
  try {
    const r = await finder.scanEntity('product', dualId, {});
    // Both engines consulted, in order, after the pharmacy.
    assert.deepEqual(r.providers_tried,
      ['cache', 'chemistdirect', 'gemini', 'duckduckgo', 'gemini_query_duckduckgo']);
    assert.deepEqual(r.gemini_queries, ['Dualmed 500mg GSK Pakistan pack of 100 tablets'],
      'invented URL query discarded');
    assert.ok(fetched.some((u) => u.includes('duckduckgo.com/i.js')
      && decodeURIComponent(u.replace(/\+/g, ' ')).includes('Dualmed 500mg GSK Pakistan pack')),
      'DDG fetched the Gemini query');
    // Gemini query call + vision call, key in header only.
    assert.equal(aiCalls.length, 2);
    assert.ok(aiCalls.every((c) => c.headers['x-goog-api-key'] === 'test-gemini-key'
      && !c.url.includes('test-gemini-key')));
    // Merged agreement candidate: pharmacy + DDG + Gemini-query DDG.
    const merged = r.candidates.find((c) => c.image_url === sharedImg);
    assert.ok(merged, JSON.stringify(r.candidates));
    assert.equal(merged.provider, 'chemistdirect+duckduckgo+gemini_query_duckduckgo');
    assert.equal(merged.agreement_count, 2,
      'Gemini-query DDG is same family as DDG — agreement counts pharmacy+DDG only');
    assert.ok(merged.score_reasons.includes('dual_source_agreement'));
    assert.ok(merged.score_reasons.includes('found_by_gemini_query_duckduckgo'));
    assert.equal(merged.ai_verdict, 'correct');
    assert.ok(merged.score >= 90, `agreement+AI score ${merged.score}`);
    assert.ok(r.candidates.slice(0, 2).some((c) => c.id === merged.id), 'agreement candidate in top 2');
    // Gemini-query-only candidate honestly labelled.
    const gq = r.candidates.find((c) => c.image_url.includes('dualmed-gemini-query'));
    assert.ok(gq);
    assert.equal(gq.provider, 'gemini_query_duckduckgo');
    assert.equal(productImage(dualId), '', 'nothing auto-applied');
  } finally {
    finder.setFetchForTests(null);
    finder.setPacingForTests(null);
  }
});

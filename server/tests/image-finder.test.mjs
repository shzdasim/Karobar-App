// AI image finder (2026-12-14): queue of missing images, mock search
// provider + mock downloader (no network/key), scoring exact vs wrong
// pack/brand/strength, scan NEVER applies, approve-only writes the image
// + provenance, low-confidence needs explicit confirm, invalid magic
// bytes rejected, reject/skip leave the entity untouched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3511;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `image-finder-${process.pid}-`));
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
let adminToken;
let plainToken;
let brandId;
let imagedBrandId;
let productId;
let product2Id;
let exactCandidateId;
let wrongCandidateId;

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
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
const productImage = (id) => dbq(`SELECT COALESCE(image,'') FROM products WHERE id=${id};`);
const brandImage = (id) => dbq(`SELECT COALESCE(image,'') FROM brands WHERE id=${id};`);

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  finder = (await import('../src/services/imageFinder.js')).default
    || await import('../src/services/imageFinder.js');
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');

  dbq(`INSERT INTO categories (name) VALUES ('TEST IMGFIND CAT');
       INSERT INTO brands (name) VALUES ('GSK');
       INSERT INTO brands (name, image) VALUES ('TEST IMAGED BRAND', 'brands/existing.png');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST IMGFIND CAT';"));
  brandId = Number(dbq("SELECT id FROM brands WHERE name='GSK';"));
  imagedBrandId = Number(dbq("SELECT id FROM brands WHERE name='TEST IMAGED BRAND';"));
  const mk = (code, name) => {
    dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
           pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price,
           category_id, brand_id, barcode)
         VALUES ('${code}','${name}','Tablet',100,1000,500,1000,5,10,${catId},${brandId},'${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  productId = mk('IMGF-A', 'Panadol 500mg');
  product2Id = mk('IMGF-B', 'Brufen 400mg');

  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST IMGFIND PLAIN','imgfind-plain@karobar.test','${adminHash}','active');`);
  adminToken = await login('admin@example.com', 'password');
  plainToken = await login('imgfind-plain@karobar.test', 'password');
});

after(async () => {
  try {
    finder?.setSearchProviderForTests(null); finder?.setDownloaderForTests(null);
    finder?.setFetchForTests(null); finder?.setPacingForTests(null);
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

test('scoring: exact pack/brand/strength scores high, wrong ones score low', () => {
  const entity = {
    entity_type: 'product', name: 'Panadol 500mg', brand_name: 'GSK',
    formulation: 'Tablet', pack_size: 100,
  };
  const exact = finder.scoreCandidate(entity, {
    title: 'Panadol 500mg Tablet pack of 100 GSK',
    image_url: 'https://www.gsk.com/panadol.png',
    source_url: 'https://www.gsk.com/products/panadol',
  });
  assert.equal(exact.confidence, 'high');
  assert.equal(exact.low_confidence, false);
  assert.ok(exact.score >= 75, `exact score ${exact.score}`);
  for (const r of ['exact_name_match', 'brand_match', 'strength_match', 'pack_size_match', 'trusted_source']) {
    assert.ok(exact.reasons.includes(r), `missing reason ${r}: ${exact.reasons}`);
  }

  const wrong = finder.scoreCandidate(entity, {
    title: 'Panadol 250mg Syrup pack of 20 SomeOtherBrand',
    image_url: 'https://i.pinimg.com/x.jpg',
    source_url: 'https://www.pinterest.com/pin/1',
  });
  assert.equal(wrong.confidence, 'low');
  assert.equal(wrong.low_confidence, true);
  assert.ok(wrong.score < exact.score);
  for (const r of ['brand_missing_or_different', 'strength_mismatch', 'pack_size_mismatch']) {
    assert.ok(wrong.reasons.includes(r), `missing reason ${r}: ${wrong.reasons}`);
  }
});

test('scoring: trusted local pharmacy exact name floors, mismatches/generic block it', () => {
  // Terse local title, no brand/pack words: previously scored ~50 and
  // DuckDuckGo always won. Exact name at a trusted local pharmacy = 85.
  const risek = finder.scoreCandidate(
    { entity_type: 'product', name: 'Risek 20mg', brand_name: 'Getz Pharma', formulation: 'Capsule', pack_size: 14 },
    { title: 'Risek 20mg Capsule', provider: 'chemistdirect',
      image_url: 'https://chemistdirect.pk/cdn/risek-20mg-capsule.jpg',
      source_url: 'https://chemistdirect.pk/products/risek-20mg-cap' });
  assert.equal(risek.score, 85);
  assert.equal(risek.confidence, 'high');
  assert.ok(risek.reasons.includes('local_pharmacy_exact_match'));
  assert.ok(risek.reasons.includes('brand_not_listed_local_pharmacy'));

  // Pack mismatch stated on the listing blocks the floor (Augmentin
  // 6-pack vs entity pack of 10 must stay medium for the human to catch),
  // while the enriched manufacturer still earns the brand match (GSK alias).
  const augmentin = finder.scoreCandidate(
    { entity_type: 'product', name: 'Augmentin 625mg', brand_name: 'GSK', formulation: 'Tablet', pack_size: 10 },
    { title: 'Augmentin 625mg Tablet — Glaxosmithkline Pakistan Limited, pack of 6',
      provider: 'chemistdirect',
      image_url: 'https://chemistdirect.pk/cdn/augmentin-625mg.jpg',
      source_url: 'https://chemistdirect.pk/products/augmentin-625mg-tab' });
  assert.ok(augmentin.score < 85, `pack mismatch not floored: ${augmentin.score}`);
  assert.ok(augmentin.reasons.includes('brand_match'));
  assert.ok(augmentin.reasons.includes('pack_size_mismatch'));
  assert.ok(!augmentin.reasons.includes('local_pharmacy_exact_match'));

  // Wrong strength at a local pharmacy scores low, never floored.
  const wrongStrength = finder.scoreCandidate(
    { entity_type: 'product', name: 'Augmentin 625mg', brand_name: 'GSK', formulation: 'Tablet', pack_size: 10 },
    { title: 'Augmentin 375mg Tablet', provider: 'chemistdirect',
      image_url: 'https://chemistdirect.pk/cdn/augmentin-375mg.jpg',
      source_url: 'https://chemistdirect.pk/products/augmentin-375mg-tab' });
  assert.equal(wrongStrength.low_confidence, true);
  assert.ok(wrongStrength.reasons.includes('strength_mismatch'));

  // Combination strength + Haleon alias: Panadol Extra Healthwire title
  // previously scored ~20 (65mg read as the strength, brand penalised).
  const panadol = finder.scoreCandidate(
    { entity_type: 'product', name: 'Panadol Extra 500mg', brand_name: 'GSK', formulation: 'Tablet', pack_size: 100 },
    { title: 'Panadol Extra (500/65 Mg) 100 Tablets — Haleon', provider: 'healthwire',
      image_url: 'https://cdn.example.pk/panadol-extra.webp',
      source_url: 'https://healthwire.pk/pharmacy/medicine/panadol-extra-tab' });
  assert.ok(panadol.score >= 85, `panadol score ${panadol.score}`);
  assert.ok(panadol.reasons.includes('strength_match'));
  assert.ok(panadol.reasons.includes('brand_match'));
  assert.ok(panadol.reasons.includes('pack_size_match'));

  // Generic reused upload is capped even with an exact local title.
  const generic = finder.scoreCandidate(
    { entity_type: 'product', name: 'Brufen 400mg', brand_name: 'Abbott', formulation: 'Tablet', pack_size: 30 },
    { title: 'Brufen 400mg Tab', provider: 'chemistdirect', generic_image_filename: true,
      image_url: 'https://chemistdirect.pk/cdn/WhatsApp_Image_2021.jpg',
      source_url: 'https://chemistdirect.pk/products/brufen-400mg-tab' });
  assert.equal(generic.score, 60);
  assert.ok(generic.reasons.includes('generic_image_filename'));

  // Exact gtin stated on the product page is identity.
  const gtin = finder.scoreCandidate(
    { entity_type: 'product', name: 'Augmentin 625mg', brand_name: 'GSK', formulation: 'Tablet', pack_size: 10, barcode: '7425729535559' },
    { title: 'Augmentin 625mg Tablet', provider: 'chemistdirect', barcode: '7425729535559',
      image_url: 'https://chemistdirect.pk/cdn/augmentin.jpg',
      source_url: 'https://chemistdirect.pk/products/augmentin-625mg-tab' });
  assert.ok(gtin.score >= 95);
  assert.ok(gtin.reasons.includes('barcode_exact_match'));

  // Strip notation "10x10" is a pack of 100, not 10 (Arinac live).
  const arinac = finder.scoreCandidate(
    { entity_type: 'product', name: 'Arinac Forte', brand_name: 'Abbott', formulation: 'Tablet', pack_size: 100 },
    { title: 'Arinac Forte Tablet — ABBOTT LABORATORIES, Tablets, pack of 10x10',
      provider: 'chemistdirect',
      image_url: 'https://chemistdirect.pk/cdn/arinac.jpg',
      source_url: 'https://chemistdirect.pk/products/arinac-forte-tab' });
  assert.ok(arinac.reasons.includes('pack_size_match'));
  assert.ok(arinac.score >= 85, `arinac score ${arinac.score}`);

  // Concentration vs bottle volume is not a strength mismatch (Calpol).
  const calpol = finder.scoreCandidate(
    { entity_type: 'product', name: 'Calpol 120mg', brand_name: 'GSK', formulation: 'Suspension', pack_size: 1 },
    { title: 'Calpol Pead Suspension 100ML — Glaxo Smith Kline Pakistan Ltd, pack of 1',
      provider: 'servaid',
      image_url: 'https://www.servaid.com.pk/api/products/1/image',
      source_url: 'https://www.servaid.com.pk/product/calpol-pead-suspension-100ml-1' });
  assert.ok(!calpol.reasons.includes('strength_mismatch'));
  assert.ok(calpol.score >= 85, `calpol score ${calpol.score}`);
});

test('queue lists missing product/brand images only; plain user forbidden', async () => {
  const r = await api(adminToken, '/api/image-finder/queue?type=all&per_page=200');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  const mine = r.json.data.filter((i) => [productId, product2Id].includes(i.id) && i.entity_type === 'product');
  assert.equal(mine.length, 2);
  assert.ok(r.json.data.some((i) => i.entity_type === 'brand' && i.id === brandId));
  assert.ok(!r.json.data.some((i) => i.entity_type === 'brand' && i.id === imagedBrandId));
  const p = mine.find((i) => i.id === productId);
  assert.equal(p.brand_name, 'GSK');
  assert.equal(p.pack_size, 100);
  assert.equal(p.pending_candidates, 0);

  const forbidden = await api(plainToken, '/api/image-finder/queue');
  assert.equal(forbidden.status, 403);
});

test('scan with no provider configured is a clear setup error, applies nothing', async () => {
  const settings = await api(adminToken, '/api/image-finder/settings');
  assert.equal(settings.status, 200);
  assert.equal(settings.json.image_finder_enabled, 0);
  assert.equal(settings.json.image_finder_provider, 'chain'); // no-API default, no key needed
  assert.equal(settings.json.configured, false);
  assert.equal(settings.json.has_api_key, false);
  assert.ok(!('image_finder_api_key' in settings.json));

  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'product', entity_id: productId },
  });
  assert.equal(r.status, 422, r.text.slice(0, 300));
  assert.equal(r.json.code, 'image_finder_not_configured');
  assert.match(r.json.message, /disabled|provider/i);
  assert.equal(productImage(productId), '');
});

test('settings save: key is write-only, provider validated', async () => {
  for (const p of ['nope', 'duckduckgo', 'bing', 'generic_http', 'none']) {
    const bad = await api(adminToken, '/api/image-finder/settings', {
      method: 'PUT', body: { image_finder_provider: p },
    });
    assert.equal(bad.status, 422, `${p} must be refused — chain/google only`);
  }

  const saved = await api(adminToken, '/api/image-finder/settings', {
    method: 'PUT',
    body: {
      image_finder_enabled: 1, image_finder_provider: 'google',
      image_finder_google_cx: 'test-cx-123',
      image_finder_api_key: 'test-secret-key',
    },
  });
  assert.equal(saved.status, 200, saved.text.slice(0, 300));
  assert.equal(saved.json.configured, true);
  assert.equal(saved.json.has_api_key, true);
  assert.ok(!JSON.stringify(saved.json).includes('test-secret-key'));
});

test('test-connection: guide check uses typed or saved key/cx, never echoes key', async () => {
  // Plain user cannot test (setting.update required).
  const forbidden = await api(plainToken, '/api/image-finder/test-connection', {
    method: 'POST', body: {},
  });
  assert.equal(forbidden.status, 403);

  // Unsaved values from the form are what gets tested.
  let seen = null;
  finder.setSearchProviderForTests(async (query, settings) => {
    seen = { query, key: settings.image_finder_api_key, cx: settings.image_finder_google_cx };
    return [{ title: 'Panadol Extra pack', image_url: 'https://www.gsk.com/p.png',
      source_url: 'https://www.gsk.com/panadol' }];
  });
  const typed = await api(adminToken, '/api/image-finder/test-connection', {
    method: 'POST',
    body: { image_finder_api_key: 'typed-key-xyz', image_finder_google_cx: 'typed-cx-9' },
  });
  assert.equal(typed.status, 200, typed.text.slice(0, 300));
  assert.equal(typed.json.ok, true);
  assert.equal(typed.json.results, 1);
  assert.equal(typed.json.sample_title, 'Panadol Extra pack');
  assert.match(typed.json.message, /100 free searches\/day/);
  assert.ok(!JSON.stringify(typed.json).includes('typed-key-xyz'), 'key never echoed');
  assert.equal(seen.key, 'typed-key-xyz');
  assert.equal(seen.cx, 'typed-cx-9');

  // Blank fields fall back to the saved key/cx from the previous test.
  const saved = await api(adminToken, '/api/image-finder/test-connection', {
    method: 'POST', body: { image_finder_api_key: '', image_finder_google_cx: '' },
  });
  assert.equal(saved.json.ok, true);
  assert.equal(seen.key, 'test-secret-key');
  assert.equal(seen.cx, 'test-cx-123');

  // Provider failure is a clear ok:false, not a 500.
  finder.setSearchProviderForTests(async () => {
    const e = new Error('Google Images search failed (HTTP 400): API key not valid.');
    e.code = 'google_search_failed'; throw e;
  });
  const failed = await api(adminToken, '/api/image-finder/test-connection', {
    method: 'POST', body: {},
  });
  assert.equal(failed.status, 200);
  assert.equal(failed.json.ok, false);
  assert.match(failed.json.message, /API key not valid/);
  finder.setSearchProviderForTests(null);
});

test('mock scan inserts pending candidates only — image untouched, even for high confidence', async () => {
  finder.setSearchProviderForTests(async (query) => {
    assert.match(query, /Panadol/);
    return [
      {
        title: 'Panadol 500mg Tablet pack of 100 GSK',
        image_url: 'https://www.gsk.com/panadol-exact.png',
        thumbnail_url: 'https://www.gsk.com/panadol-thumb.png',
        source_url: 'https://www.gsk.com/products/panadol',
      },
      {
        title: 'Panadol 250mg Syrup pack of 20 SomeOtherBrand',
        image_url: 'https://i.pinimg.com/wrong.jpg',
        source_url: 'https://www.pinterest.com/pin/1',
      },
    ];
  });
  finder.setDownloaderForTests(async () => PNG);

  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'product', entity_id: productId },
  });
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.equal(r.json.candidates.length, 2);
  const [best, worst] = r.json.candidates; // ordered by score desc
  assert.equal(best.confidence, 'high');
  assert.equal(best.status, 'pending');
  assert.equal(best.requires_approval, true);
  assert.equal(worst.low_confidence, true);
  assert.equal(worst.status, 'pending');
  exactCandidateId = best.id;
  wrongCandidateId = worst.id;

  // The whole point: a scan never applies, however confident.
  assert.equal(productImage(productId), '');
  assert.equal(dbq('SELECT COUNT(*) FROM image_finder_provenance;'), '0');
});

test('low-confidence approve without explicit confirm is refused', async () => {
  const r = await api(adminToken, `/api/image-finder/candidates/${wrongCandidateId}/approve`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 422, r.text.slice(0, 300));
  assert.equal(r.json.code, 'low_confidence_confirmation_required');
  assert.equal(productImage(productId), '');
});

test('approve applies image, stores file under products/, writes provenance', async () => {
  const r = await api(adminToken, `/api/image-finder/candidates/${exactCandidateId}/approve`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.match(r.json.stored_path, /^products\/\d+-\d+-[0-9a-f]+\.png$/);
  assert.equal(productImage(productId), r.json.stored_path);
  assert.ok(fs.existsSync(path.join(STORAGE_DIR, r.json.stored_path)));
  assert.equal(r.json.candidate.status, 'approved');

  const prov = await api(adminToken,
    `/api/image-finder/provenance?entity_type=product&entity_id=${productId}`);
  assert.equal(prov.status, 200);
  assert.equal(prov.json.data.length, 1);
  assert.equal(prov.json.data[0].source_url, 'https://www.gsk.com/products/panadol');
  assert.ok(prov.json.data[0].score >= 75);
  assert.ok(prov.json.data[0].approved_by > 0);
  assert.equal(prov.json.data[0].stored_path, r.json.stored_path);

  const again = await api(adminToken, `/api/image-finder/candidates/${exactCandidateId}/approve`, {
    method: 'POST', body: {},
  });
  assert.equal(again.status, 409);
});

test('reject and skip leave the entity image untouched', async () => {
  const before = productImage(productId);
  const rej = await api(adminToken, `/api/image-finder/candidates/${wrongCandidateId}/reject`, {
    method: 'POST', body: {},
  });
  assert.equal(rej.status, 200, rej.text.slice(0, 300));
  assert.equal(rej.json.candidate.status, 'rejected');
  assert.equal(productImage(productId), before);

  // Fresh scan for product2, then skip its only candidate.
  finder.setSearchProviderForTests(async () => [{
    title: 'Brufen 400mg Tablet pack of 100 GSK',
    image_url: 'https://www.gsk.com/brufen.png',
    source_url: 'https://www.gsk.com/products/brufen',
  }]);
  const scan = await api(adminToken, '/api/image-finder/search', {
    method: 'POST', body: { entity_type: 'product', entity_id: product2Id },
  });
  assert.equal(scan.status, 200, scan.text.slice(0, 300));
  assert.equal(scan.json.candidates.length, 1);
  const skip = await api(adminToken,
    `/api/image-finder/candidates/${scan.json.candidates[0].id}/skip`,
    { method: 'POST', body: {} });
  assert.equal(skip.status, 200);
  assert.equal(skip.json.candidate.status, 'skipped');
  assert.equal(productImage(product2Id), '');
});

test('invalid image bytes are refused on approve; candidate stays pending', async () => {
  finder.setSearchProviderForTests(async () => [{
    title: 'Brufen 400mg Tablet pack of 100 GSK',
    image_url: 'https://www.gsk.com/not-really.png',
    source_url: 'https://www.gsk.com/products/brufen',
  }]);
  finder.setDownloaderForTests(async () => Buffer.from('<html>not an image</html>'.repeat(40)));
  const scan = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'product', entity_id: product2Id },
  });
  assert.equal(scan.status, 200, scan.text.slice(0, 300));
  const candId = scan.json.candidates[0].id;
  const r = await api(adminToken, `/api/image-finder/candidates/${candId}/approve`, {
    method: 'POST', body: { confirm_low_confidence: true },
  });
  assert.equal(r.status, 422, r.text.slice(0, 300));
  assert.equal(r.json.code, 'invalid_image');
  assert.equal(productImage(product2Id), '');
  assert.equal(dbq(`SELECT status FROM image_finder_candidates WHERE id=${candId};`), 'pending');
});

test('brand scan + approve stores under brands/', async () => {
  finder.setSearchProviderForTests(async () => [{
    title: 'GSK logo',
    image_url: 'https://www.gsk.com/logo.png',
    source_url: 'https://www.gsk.com',
  }]);
  finder.setDownloaderForTests(async () => PNG);
  const scan = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'brand', entity_id: brandId },
  });
  assert.equal(scan.status, 200, scan.text.slice(0, 300));
  assert.equal(scan.json.candidates.length, 1);
  assert.equal(brandImage(brandId), ''); // still not applied
  const r = await api(adminToken,
    `/api/image-finder/candidates/${scan.json.candidates[0].id}/approve`,
    { method: 'POST', body: { confirm_low_confidence: true } });
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.match(r.json.stored_path, /^brands\/\d+-\d+-[0-9a-f]+\.png$/);
  assert.equal(brandImage(brandId), r.json.stored_path);
  assert.ok(fs.existsSync(path.join(STORAGE_DIR, r.json.stored_path)));
});

test('batch mode: 20 grid, resume reuses pending, partial accept, low not auto, next batch', async () => {
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST IMGFIND CAT';"));
  for (let i = 1; i <= 25; i++) {
    const n = String(i).padStart(2, '0');
    dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
           pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
         VALUES ('BATCH-${n}','BatchMed ${n} 500mg','Tablet',100,100,500,1000,5,10,${catId},${brandId},'BATCH-${n}-BC');`);
  }
  let providerCalls = 0;
  let activeScans = 0;
  let maxActiveScans = 0;
  finder.setSearchProviderForTests(async (query) => {
    providerCalls++;
    activeScans++;
    maxActiveScans = Math.max(maxActiveScans, activeScans);
    await new Promise((r) => setTimeout(r, 30));
    activeScans--;
    if (query.includes('BatchMed 03')) {
      return [{ title: 'Totally Different Syrup pack of 20 OtherBrand',
        image_url: 'https://i.pinimg.com/low.jpg', source_url: 'https://www.pinterest.com/pin/9' }];
    }
    return [{ title: `${query} GSK`, image_url: 'https://www.gsk.com/batch.png',
      source_url: 'https://www.gsk.com/products/batch' }];
  });
  finder.setDownloaderForTests(async () => PNG);

  const b1 = await api(adminToken, '/api/image-finder/batch/next', {
    method: 'POST', body: { type: 'product', search: 'BatchMed', size: 20, exclude: [] },
  });
  assert.equal(b1.status, 200, b1.text.slice(0, 400));
  assert.equal(b1.json.items.length, 20);
  assert.equal(b1.json.progress.in_batch, 20);
  assert.equal(b1.json.progress.total_missing, 25);
  assert.equal(b1.json.progress.remaining_after_batch, 5);
  assert.ok(b1.json.items.every((i) => i.candidates.length === 1));
  assert.ok(maxActiveScans > 1, `batch scans run in parallel (max active ${maxActiveScans})`);
  assert.ok(maxActiveScans <= finder.BATCH_CONCURRENCY,
    `parallelism is capped (max active ${maxActiveScans})`);
  assert.deepEqual(b1.json.items.map((i) => i.entity.name),
    [...b1.json.items.map((i) => i.entity.name)].sort(),
    'parallel batch preserves queue order');
  const lowItem = b1.json.items.find((i) => i.entity.name.includes('BatchMed 03'));
  assert.equal(lowItem.candidates[0].low_confidence, true);
  assert.equal(b1.json.progress.low_confidence_best, 1);
  // Nothing applied by fetching a batch.
  assert.equal(dbq("SELECT COUNT(*) FROM products WHERE product_code LIKE 'BATCH-%' AND COALESCE(image,'')<>'';"), '0');

  // Resume: same batch again reuses pending candidates, no rescan.
  const callsAfterFirst = providerCalls;
  const resume = await api(adminToken, '/api/image-finder/batch/next', {
    method: 'POST', body: { type: 'product', search: 'BatchMed', size: 20, exclude: [] },
  });
  assert.equal(providerCalls, callsAfterFirst);
  assert.deepEqual(resume.json.items.map((i) => i.candidates[0].id),
    b1.json.items.map((i) => i.candidates[0].id));
  assert.ok(resume.json.items.every((i) => i.reused_pending));

  // Partial accept: approve 5 good + low WITHOUT confirm (must fail, not auto).
  const good = b1.json.items.filter((i) => i !== lowItem).slice(0, 5);
  const apply = await api(adminToken, '/api/image-finder/batch/apply', {
    method: 'POST',
    body: { approve: [...good.map((i) => ({ candidate_id: i.candidates[0].id })),
                       { candidate_id: lowItem.candidates[0].id }] },
  });
  assert.equal(apply.status, 200, apply.text.slice(0, 400));
  assert.equal(apply.json.counts.approved, 5);
  assert.equal(apply.json.counts.failed, 1);
  assert.equal(apply.json.results.find((r) => !r.ok).code, 'low_confidence_confirmation_required');
  assert.equal(dbq("SELECT COUNT(*) FROM products WHERE product_code LIKE 'BATCH-%' AND COALESCE(image,'')<>'';"), '5');
  assert.equal(productImage(lowItem.entity.id), '');

  // Next batch: exclude the rest of batch 1 -> remaining 5 load.
  const exclude = b1.json.items
    .filter((i) => !good.includes(i))
    .map((i) => ({ entity_type: 'product', entity_id: i.entity.id }));
  const b2 = await api(adminToken, '/api/image-finder/batch/next', {
    method: 'POST', body: { type: 'product', search: 'BatchMed', size: 20, exclude },
  });
  assert.equal(b2.status, 200, b2.text.slice(0, 400));
  assert.equal(b2.json.items.length, 5);
  assert.ok(b2.json.items.every((i) => i.entity.name >= 'BatchMed 21'));
});

// Google Custom Search image item shape:
// { title, link: <image>, image: { contextLink, thumbnailLink } }.
test('normalizeResults maps the Google Custom Search shape correctly', () => {
  const out = finder.normalizeResults({
    items: [{
      title: 'Panadol Extra 500mg GSK',
      link: 'https://cdn.example.pk/panadol-extra.jpg',
      image: {
        contextLink: 'https://www.naheed.pk/gsk-panadol-extra',
        thumbnailLink: 'https://encrypted-tbn0.gstatic.com/images?q=tbn:abc',
        width: 800, height: 800,
      },
    }],
  }, 12);
  assert.equal(out.length, 1);
  assert.equal(out[0].image_url, 'https://cdn.example.pk/panadol-extra.jpg');
  assert.equal(out[0].source_url, 'https://www.naheed.pk/gsk-panadol-extra');
  assert.equal(out[0].thumbnail_url, 'https://encrypted-tbn0.gstatic.com/images?q=tbn:abc');
  assert.deepEqual(finder.PROVIDERS, ['chain', 'google']);
});

test('placeholder: black bg white name PNG, batch no-image applies it', async () => {
  const svg = finder.placeholderSvg('Abbott');
  assert.match(svg, /fill="#000000"/);
  assert.match(svg, /fill="#ffffff"/);
  assert.match(svg, />Abbott</);
  const gen = await finder.generatePlaceholderImage('Abbott');
  assert.equal(gen.ext, 'png');
  assert.equal(gen.buf[0], 0x89); // PNG magic

  // Brand with no search results -> no_image_found + placeholder in batch.
  dbq("INSERT INTO brands (name) VALUES ('NoImageBrandXYZ');");
  const nbId = Number(dbq("SELECT id FROM brands WHERE name='NoImageBrandXYZ';"));
  finder.setSearchProviderForTests(async () => []);
  const batch = await api(adminToken, '/api/image-finder/batch/next', {
    method: 'POST', body: { type: 'brand', search: 'NoImageBrandXYZ', size: 20, exclude: [] },
  });
  assert.equal(batch.status, 200, batch.text.slice(0, 300));
  assert.equal(batch.json.items.length, 1);
  assert.equal(batch.json.items[0].no_image_found, true);
  assert.deepEqual(batch.json.items[0].placeholder,
    { name: 'NoImageBrandXYZ', background: '#000000', text_color: '#ffffff' });
  assert.equal(brandImage(nbId), '', 'not applied before batch accept');

  const apply = await api(adminToken, '/api/image-finder/batch/apply', {
    method: 'POST',
    body: { placeholders: [{ entity_type: 'brand', entity_id: nbId }] },
  });
  assert.equal(apply.status, 200, apply.text.slice(0, 300));
  assert.equal(apply.json.counts.placeholders, 1);
  assert.match(brandImage(nbId), new RegExp(`^brands/${nbId}-placeholder-[0-9a-f]+\\.png$`));
  assert.ok(fs.existsSync(path.join(STORAGE_DIR, brandImage(nbId))));
  const prov = dbq(`SELECT provider FROM image_finder_provenance WHERE entity_type='brand' AND entity_id=${nbId} ORDER BY id DESC LIMIT 1;`);
  assert.equal(prov, 'placeholder');
  // Second placeholder on imaged brand is refused.
  const again = await api(adminToken, '/api/image-finder/placeholder', {
    method: 'POST', body: { entity_type: 'brand', entity_id: nbId },
  });
  assert.equal(again.status, 409);
});

// ---------------------------------------------------------- no-API chain
// Mock fetch at the network seam: the REAL adapters/chain/parsers run,
// no network, no API key. Pacing zeroed for tests only.
let mockUrls = [];
function mockFetch(routes) {
  finder.setPacingForTests(0);
  finder.resetProviderStateForTests();
  finder.setSearchProviderForTests(null);
  mockUrls = [];
  finder.setFetchForTests(async (url) => {
    const u = String(url);
    mockUrls.push(u);
    for (const [match, respond] of routes) {
      if (typeof match === 'string' ? u.includes(match) : match.test(u)) {
        const r = typeof respond === 'function' ? respond(u) : respond;
        return new Response(r.body ?? '', {
          status: r.status ?? 200,
          headers: { 'Content-Type': r.contentType || 'text/html' },
        });
      }
    }
    throw new Error(`mockFetch: unexpected URL ${u}`);
  });
}
const json = (obj) => ({ body: JSON.stringify(obj), contentType: 'application/json' });

test('chain settings: configured with NO key; pending non-Google candidates not retired', async () => {
  const saved = await api(adminToken, '/api/image-finder/settings', {
    method: 'PUT',
    body: {
      image_finder_enabled: 1, image_finder_provider: 'chain',
      image_finder_api_key: '', image_finder_google_cx: '',
    },
  });
  assert.equal(saved.status, 200, saved.text.slice(0, 300));
  assert.equal(saved.json.image_finder_provider, 'chain');
  assert.equal(saved.json.has_api_key, false);
  assert.equal(saved.json.google_configured, false);
  assert.equal(saved.json.configured, true, 'chain needs no key');

  // A pending candidate from a non-Google provider survives (the old
  // google-only build retired these at schema-ensure / migration time).
  dbq(`INSERT INTO image_finder_candidates
         (entity_type, entity_id, query, title, image_url, source_url, provider,
          score, confidence, low_confidence, score_reasons, status)
       VALUES ('product', ${product2Id}, 'Brufen', 'Brufen old DDG candidate',
               'https://cdn.example.pk/old-ddg.jpg', 'https://example.pk/brufen',
               'duckduckgo', 80, 'high', 0, '[]', 'pending');`);
  const list = await api(adminToken,
    `/api/image-finder/candidates?entity_type=product&entity_id=${product2Id}&status=pending`);
  assert.equal(list.status, 200);
  assert.ok(list.json.data.some((c) => c.provider === 'duckduckgo'
    && c.image_url === 'https://cdn.example.pk/old-ddg.jpg'));
});

test('chain: adapter title enriched from product page, site query simplified', async () => {
  const chemistImg = 'https://chemistdirect.pk/cdn/shop/files/brufen-400mg-tablet-medicine-1.jpg';
  mockFetch([
    [/robots\.txt$/, { status: 404, body: '' }],
    ['chemistdirect.pk/search', { body: '<html><body><a href="/products/brufen-400mg-tab">Brufen</a></body></html>' }],
    ['chemistdirect.pk/products/brufen-400mg-tab', { body: `<html><head>
      <script type="application/ld+json">${JSON.stringify({
        '@type': 'Product', name: 'Brufen 400mg Tab', image: chemistImg,
        url: 'https://chemistdirect.pk/products/brufen-400mg-tab',
        description: "Product Name: BRUFEN Tab 400mg 30'sProduct Form: TabletsPack Size: 30'sManufactured By: Abbott Laboratories Pakistan LimitedGeneric Category: NSAID",
        brand: { '@type': 'Brand', name: 'ChemistDirect.pk' },
      })}</script></head></html>` }],
  ]);
  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'product', entity_id: product2Id },
  });
  assert.equal(r.status, 200, r.text.slice(0, 500));
  assert.equal(r.json.provider, 'chain');
  // Listing pack 30 vs entity pack 100: enrichment must surface the
  // mismatch (no confident floor), and the chain degrades past the
  // unmocked later providers without failing the scan.
  assert.ok(mockUrls.some((u) => u.includes('chemistdirect.pk/search?q=Brufen&type=product')),
    `site search uses distinctive words only: ${mockUrls.join(' | ')}`);
  const cand = r.json.candidates.find((c) => c.provider === 'chemistdirect');
  assert.ok(cand, JSON.stringify(r.json.candidates));
  assert.match(cand.title, /Abbott Laboratories/, 'manufacturer enriched from description');
  assert.match(cand.title, /pack of 30/, 'pack size enriched from description');
  assert.ok(cand.score_reasons.includes('pack_size_mismatch'));
  assert.equal(productImage(product2Id), '', 'scan still applies nothing');
});

test('chain: exact local pack floors at 85, stops other adapters, DDG still runs (dual source)', async () => {
  // Same product, listing pack now matches the entity (100): confident.
  mockFetch([
    [/robots\.txt$/, { status: 404, body: '' }],
    ['chemistdirect.pk/search', { body: '<html><body><a href="/products/brufen-400mg-tab">Brufen</a></body></html>' }],
    ['chemistdirect.pk/products/brufen-400mg-tab', { body: `<html><head>
      <script type="application/ld+json">${JSON.stringify({
        '@type': 'Product', name: 'Brufen 400mg Tab',
        image: 'https://chemistdirect.pk/cdn/shop/files/brufen-400mg-tablet-medicine-1.jpg',
        url: 'https://chemistdirect.pk/products/brufen-400mg-tab',
        description: "Product Form: TabletsPack Size: 100'sManufactured By: Abbott Laboratories Pakistan Limited",
      })}</script></head></html>` }],
  ]);
  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'product', entity_id: product2Id },
  });
  assert.equal(r.status, 200, r.text.slice(0, 500));
  assert.deepEqual(r.json.providers_tried, ['cache', 'chemistdirect', 'duckduckgo'],
    'confident local pack stops other adapters, but DuckDuckGo always runs (dual source)');
  assert.equal(r.json.candidates.length, 1);
  assert.equal(r.json.candidates[0].provider, 'chemistdirect');
  assert.ok(r.json.candidates[0].score >= 85, `score ${r.json.candidates[0].score}`);
  assert.equal(productImage(product2Id), '');
});

test('chain: weak local candidates walk every adapter then DDG, robots degrade, dedupe', async () => {
  const genericImg = 'https://www.dvago.pk/images/WhatsApp_Image_2021-07-15_brufen.jpg';
  mockFetch([
    ['naheed.pk/robots.txt', { body: 'User-agent: *\nDisallow: /catalogsearch/\n', contentType: 'text/plain' }],
    [/robots\.txt$/, { status: 404, body: '' }],
    ['chemistdirect.pk/search', { body: '<html><body><a href="/products/brufen-400mg-tablet">Brufen</a></body></html>' }],
    ['chemistdirect.pk/products/brufen-400mg-tablet', { body: `<html><head>
      <meta property="og:title" content="Brufen 400mg Tablet">
      <meta property="og:image" content="${genericImg}"></head></html>` }],
    ['servaid.com.pk/api/products', json({ total: 2, products: [
      { id: 111, name: 'Brufen Tab 400 MG 30s', image_key: 'prod-brufen',
        maker: 'Glaxo Smith Kline Pakistan Ltd', pack_size: 30,
        image_url: '/api/products/001111/image?v=abc' },
      { id: 112, name: 'Brufen Generic Icon', image_key: 'gen-tablets',
        image_url: '/api/products/001112/image?v=def' },
    ] })],
    ['healthwire.pk/pharmacy/search', { body: `<html><head><script type="application/ld+json">${JSON.stringify({
      '@type': 'ItemList',
      itemListElement: [
        { '@type': 'Product', name: 'Brufen 600mg Tablets',
          image: 'https://healthwire.pk/images/brufen-600.jpg',
          url: 'https://healthwire.pk/pharmacy/medicine/brufen-600mg-tablet' },
        { '@type': 'Product', name: 'Evion 400mg Capsules',
          image: 'https://healthwire.pk/images/evion.jpg',
          url: 'https://healthwire.pk/pharmacy/medicine/evion-400mg-cap' },
      ],
    })}</script></head></html>` }],
    ['dvago.pk/search', { body: `<html><head><script type="application/ld+json">${JSON.stringify({
      '@type': 'ItemList',
      itemListElement: [{ '@type': 'Product', name: 'Brufen 400mg Tablets pack of 30',
        image: genericImg, url: 'https://www.dvago.pk/p/brufen-400mg-tablets' }],
    })}</script></head><body>
      <a href="/p/brufen-400mg-tablets">Brufen</a></body></html>` }],
    ['duckduckgo.com/?q=', { body: '<html>vqd="123-456"</html>' }],
    ['duckduckgo.com/i.js', json({ results: [{
      title: 'Brufen 400mg Tablet pack of 100 GSK',
      image: 'https://cdn.example.pk/brufen-ddg.jpg',
      thumbnail: 'https://cdn.example.pk/brufen-thumb.jpg',
      url: 'https://example.pk/brufen',
    }] })],
  ]);

  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'product', entity_id: product2Id },
  });
  assert.equal(r.status, 200, r.text.slice(0, 500));
  assert.equal(r.json.provider, 'chain');
  assert.ok(!r.json.providers_tried.includes('google'), 'Google not tried without key+cx');
  assert.deepEqual(r.json.providers_tried,
    ['cache', 'chemistdirect', 'servaid', 'healthwire', 'dvago', 'naheed', 'duckduckgo']);
  const errProviders = r.json.provider_errors.map((e) => e.provider);
  assert.ok(errProviders.includes('naheed'), `robots: ${JSON.stringify(r.json.provider_errors)}`);
  assert.equal(r.json.provider_errors.find((e) => e.provider === 'naheed').code, 'robots_disallowed');

  const byProvider = Object.fromEntries(r.json.candidates.map((c) => [c.provider, c]));
  // Same generic image from ChemistDirect + DVago merges into ONE
  // candidate carrying both provenances (dual-source agreement), still
  // capped for the generic filename.
  const merged = r.json.candidates.find((c) => c.image_url === genericImg);
  assert.ok(merged);
  assert.equal(merged.provider, 'chemistdirect+dvago');
  assert.deepEqual(merged.source_providers, ['chemistdirect', 'dvago']);
  assert.equal(merged.agreement_count, 2);
  assert.ok(merged.score <= 60, 'generic WhatsApp upload capped despite agreement');
  assert.ok(merged.score_reasons.includes('generic_image_filename'));
  assert.ok(merged.score_reasons.includes('dual_source_agreement'));
  assert.ok(byProvider.servaid, 'Servaid prod-* image offered');
  assert.match(byProvider.servaid.title, /Glaxo Smith Kline/, 'Servaid maker enriched');
  assert.match(byProvider.servaid.title, /pack of 30/, 'Servaid pack enriched');
  assert.ok(!r.json.candidates.some((c) => c.title === 'Brufen Generic Icon'),
    'Servaid gen-* generic icon never offered');
  assert.ok(byProvider.healthwire);
  assert.ok(!r.json.candidates.some((c) => /Evion/.test(c.title || '')),
    'unrelated search-page recommendations filtered out');
  assert.ok(byProvider.duckduckgo);
  assert.equal(r.json.candidates.filter((c) => c.image_url === genericImg).length, 1,
    'merged duplicate appears once');
  assert.equal(r.json.candidates[0].provider, 'duckduckgo', 'best score first when local is weak');
  assert.equal(productImage(product2Id), '', 'scan still applies nothing');
});

test('chain: barcode OpenFacts exact match stops the chain, no key', async () => {
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST IMGFIND CAT';"));
  dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
         pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price,
         category_id, brand_id, barcode)
       VALUES ('CHAIN-BC','ChainBarcodeMed 500mg','Tablet',10,100,500,1000,5,10,
               ${catId},${brandId},'3017620422003');`);
  const id = Number(dbq("SELECT id FROM products WHERE product_code='CHAIN-BC';"));
  mockFetch([
    ['world.openfoodfacts.org', json({
      status: 1,
      product: { product_name: 'ChainBarcodeMed 500mg', brands: 'GSK',
        image_front_url: 'https://images.openfoodfacts.org/chain.jpg' },
    })],
  ]);
  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'product', entity_id: id },
  });
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.deepEqual(r.json.providers_tried, ['cache', 'openfacts'],
    'confident barcode hit stops before UPCitemdb/adapters/DDG');
  assert.equal(r.json.candidates.length, 1);
  assert.equal(r.json.candidates[0].provider, 'openfoodfacts');
  assert.ok(r.json.candidates[0].score >= 90);
  assert.ok(r.json.candidates[0].score_reasons.includes('barcode_exact_match'));
  assert.equal(finder.providers.isBarcodeLike('3017620422003'), true);
  assert.equal(finder.providers.isBarcodeLike('IMGF-A-BC'), false);
});

test('chain: brand logo from Wikimedia, then DDG fallback', async () => {
  dbq("INSERT INTO brands (name) VALUES ('WikimediaBrandXYZ');");
  const id = Number(dbq("SELECT id FROM brands WHERE name='WikimediaBrandXYZ';"));
  mockFetch([
    ['en.wikipedia.org/w/api.php', json({ query: { pages: { 1: {
      pageid: 1, title: 'WikimediaBrandXYZ',
      original: { source: 'https://upload.wikimedia.org/wikibrand-logo.png' },
      thumbnail: { source: 'https://upload.wikimedia.org/thumb-wikibrand.png' },
    } } } })],
    ['commons.wikimedia.org/w/api.php', json({ query: { pages: { 2: {
      title: 'File:WikimediaBrandXYZ logo.svg',
      imageinfo: [{ url: 'https://upload.wikimedia.org/wikibrand.svg',
        thumburl: 'https://upload.wikimedia.org/thumb-wikibrand.svg.png',
        descriptionurl: 'https://commons.wikimedia.org/wiki/File:WikimediaBrandXYZ_logo.svg',
        mime: 'image/svg+xml' }],
    } } } })],
    ['duckduckgo.com/?q=', { body: '<html>vqd="9-9"</html>' }],
    ['duckduckgo.com/i.js', json({ results: [] })],
  ]);
  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'brand', entity_id: id },
  });
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.ok(r.json.providers_tried.includes('wikimedia'));
  assert.ok(!r.json.providers_tried.includes('dvago'), 'pharmacy adapters are product-only');
  assert.equal(r.json.candidates.length, 2);
  assert.ok(r.json.candidates.every((c) => c.provider === 'wikimedia'));
  assert.equal(brandImage(id), '');
});

test('chain: approved cache reuses same name+brand+strength, approve copies local file', async () => {
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST IMGFIND CAT';"));
  dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
         pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price,
         category_id, brand_id, barcode)
       VALUES ('CHAIN-CACHE','Panadol 500mg','Tablet',100,100,500,1000,5,10,
               ${catId},${brandId},'CHAIN-CACHE-BC');`);
  const id = Number(dbq("SELECT id FROM products WHERE product_code='CHAIN-CACHE';"));
  // Any network call fails the test: cache must answer alone and stop.
  mockFetch([]);
  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'product', entity_id: id },
  });
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.deepEqual(r.json.providers_tried, ['cache']);
  assert.equal(r.json.candidates.length, 1);
  assert.equal(r.json.candidates[0].provider, 'cache');
  assert.equal(r.json.candidates[0].image_url, productImage(productId));
  assert.ok(r.json.candidates[0].score >= 90);
  assert.ok(r.json.candidates[0].score_reasons.includes('cache_same_name_brand_strength'));

  finder.setDownloaderForTests(null); // real local-file copy path
  const approve = await api(adminToken,
    `/api/image-finder/candidates/${r.json.candidates[0].id}/approve`,
    { method: 'POST', body: {} });
  assert.equal(approve.status, 200, approve.text.slice(0, 400));
  assert.ok(fs.existsSync(path.join(STORAGE_DIR, approve.json.stored_path)));
  assert.equal(dbq(`SELECT provider FROM image_finder_provenance
                     WHERE entity_type='product' AND entity_id=${id}
                     ORDER BY id DESC LIMIT 1;`), 'cache');
});

test('manual Google assist: URL handed over, pasted image URL becomes pending candidate', async () => {
  const assist = await api(adminToken,
    `/api/image-finder/google-assist?entity_type=product&entity_id=${product2Id}`);
  assert.equal(assist.status, 200, assist.text.slice(0, 300));
  assert.match(assist.json.url, /^https:\/\/www\.google\.com\/search\?tbm=isch&q=/);
  assert.match(decodeURIComponent(assist.json.url), /Brufen/);
  const forbidden = await api(plainToken,
    `/api/image-finder/google-assist?entity_type=product&entity_id=${product2Id}`);
  assert.equal(forbidden.status, 403);

  const added = await api(adminToken, '/api/image-finder/manual-candidate', {
    method: 'POST',
    body: { entity_type: 'product', entity_id: product2Id,
      image_url: 'https://cdn.example.pk/manual-brufen.jpg',
      source_url: 'https://example.pk/brufen-page' },
  });
  assert.equal(added.status, 200, added.text.slice(0, 400));
  assert.equal(added.json.candidate.provider, 'manual_google');
  assert.equal(added.json.candidate.status, 'pending');
  assert.equal(added.json.candidate.low_confidence, false);
  assert.ok(added.json.candidate.score >= 60);
  assert.equal(productImage(product2Id), '', 'manual candidate applies nothing');

  const again = await api(adminToken, '/api/image-finder/manual-candidate', {
    method: 'POST',
    body: { entity_type: 'product', entity_id: product2Id,
      image_url: 'https://cdn.example.pk/manual-brufen.jpg' },
  });
  assert.equal(again.json.existing, true);
  assert.equal(again.json.candidate.id, added.json.candidate.id);

  for (const bad of ['http://127.0.0.1/evil.jpg', 'https://example.pk/page.html',
                     'javascript:alert(1)', '']) {
    const r = await api(adminToken, '/api/image-finder/manual-candidate', {
      method: 'POST',
      body: { entity_type: 'product', entity_id: product2Id, image_url: bad },
    });
    assert.equal(r.status, 422, `${bad || '(empty)'} must be refused`);
  }
});

test('chain: Google runs inside the chain only when key+cx configured', async () => {
  dbq("INSERT INTO brands (name) VALUES ('GoogleChainBrand');");
  const id = Number(dbq("SELECT id FROM brands WHERE name='GoogleChainBrand';"));
  const saved = await api(adminToken, '/api/image-finder/settings', {
    method: 'PUT',
    body: { image_finder_provider: 'chain',
      image_finder_api_key: 'chain-test-key', image_finder_google_cx: 'chain-test-cx' },
  });
  assert.equal(saved.json.google_configured, true);
  mockFetch([
    ['en.wikipedia.org/w/api.php', json({ query: { pages: { '-1': { title: 'GoogleChainBrand' } } } })],
    ['commons.wikimedia.org/w/api.php', json({ query: { pages: {} } })],
    ['customsearch.googleapis.com', json({ items: [{
      title: 'GoogleChainBrand logo',
      link: 'https://www.gsk.com/google-chain-logo.png',
      image: { contextLink: 'https://www.gsk.com', thumbnailLink: 'https://www.gsk.com/t.png' },
    }] })],
    ['duckduckgo.com/?q=', { body: '<html>vqd="7-7"</html>' }],
    ['duckduckgo.com/i.js', json({ results: [] })],
  ]);
  const r = await api(adminToken, '/api/image-finder/scan', {
    method: 'POST', body: { entity_type: 'brand', entity_id: id },
  });
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.ok(r.json.providers_tried.includes('google'));
  assert.equal(r.json.candidates.length, 1);
  assert.equal(r.json.candidates[0].provider, 'google');
  // Leave no key behind for later runs.
  await api(adminToken, '/api/image-finder/settings', {
    method: 'PUT', body: { image_finder_api_key: '', image_finder_google_cx: '' },
  });
  finder.setFetchForTests(null);
  finder.setPacingForTests(null);
});

test('provider parsers: robots, JSON-LD/OG, link ranking, dedupe, stop logic', () => {
  const P = finder.providers;
  const rules = P.parseRobots('User-agent: *\nDisallow: /search\nAllow: /search/public\n');
  assert.equal(P.robotsAllows(rules, '/search?q=x'), false);
  assert.equal(P.robotsAllows(rules, '/search/public/page'), true);
  assert.equal(P.robotsAllows(rules, '/p/panadol'), true);
  const ours = P.parseRobots('User-agent: *\nDisallow: /\n\nUser-agent: KarobarApp\nDisallow: /private\n');
  assert.equal(P.robotsAllows(ours, '/p/panadol'), true, 'our UA group wins over *');
  assert.equal(P.robotsAllows(ours, '/private/x'), false);

  const ld = P.pageCandidates(`<script type="application/ld+json">${JSON.stringify({
    '@type': 'Product', name: 'Panadol 500mg',
    image: ['https://cdn.example.pk/p.jpg'], url: 'https://dvago.pk/p/panadol',
  })}</script>`, 'https://dvago.pk/p/panadol');
  assert.equal(ld.length, 1);
  assert.equal(ld[0].image_url, 'https://cdn.example.pk/p.jpg');

  const og = P.pageCandidates(
    '<meta content="https://cdn.example.pk/og.jpg" property="og:image">'
    + '<meta property="og:title" content="Panadol OG">',
    'https://chemistdirect.pk/products/panadol');
  assert.equal(og[0].title, 'Panadol OG');
  assert.equal(og[0].image_url, 'https://cdn.example.pk/og.jpg');

  const links = P.extractProductLinks(
    '<a href="/p/other-med">x</a><a href="/p/panadol-500mg-tablets">y</a>'
    + '<a href="https://other.pk/p/panadol">z</a>',
    'https://www.dvago.pk/search?search=Panadol', [/^\/p\//], 'Panadol 500mg Tablet');
  assert.deepEqual(links, ['https://www.dvago.pk/p/panadol-500mg-tablets']);

  assert.equal(P.dedupeCandidates([
    { image_url: 'https://CDN.example.pk/a.jpg?x=1', provider: 'dvago' },
    { image_url: 'https://cdn.example.pk/a.jpg?x=2', provider: 'duckduckgo' },
  ]).length, 1);
  assert.equal(P.chainSatisfied([{ _score: 95 }]), true);
  assert.equal(P.chainSatisfied([{ _score: 85 }]), true, 'single confident local pack stops');
  assert.equal(P.chainSatisfied([{ _score: 84 }]), false);
  assert.equal(P.chainSatisfied([{ _score: 80 }, { _score: 70 }, { _score: 60 }]), true);
  assert.equal(P.chainSatisfied([{ _score: 80 }]), false);
  assert.equal(P.chainSatisfied([]), false);
  assert.deepEqual(P.PHARMACY_ADAPTERS.map((a) => a.name),
    ['chemistdirect', 'servaid', 'healthwire', 'dvago', 'naheed'],
    'fastest/highest-yield local adapters first');

  // Simplified site-search query + distinctive tokens.
  assert.equal(P.adapterSearchQuery('Panadol Extra 500mg'), 'Panadol Extra');
  assert.equal(P.adapterSearchQuery('Augmentin 625mg'), 'Augmentin');
  assert.equal(P.adapterSearchQuery('Ventolin Inhaler 100mcg'), 'Ventolin Inhaler');
  assert.deepEqual(P.distinctiveNameTokens('Panadol Extra 500mg'), ['panadol', 'extra']);

  // Wrong-variant links (no "extra" in slug) are not fetched.
  const variantLinks = P.extractProductLinks(
    '<a href="/products/panadol-forte-syp-90ml">a</a>'
    + '<a href="/products/panadol-extra-tab">b</a>'
    + '<a href="/products/panadol-drop-20ml">c</a>',
    'https://chemistdirect.pk/search?q=Panadol+Extra', [/^\/products\//],
    'Panadol Extra 500mg');
  assert.deepEqual(variantLinks, ['https://chemistdirect.pk/products/panadol-extra-tab']);

  // Enrichment: JSON-LD brand/description facts + gtin + slug facts.
  const enriched = P.pageCandidates(`<script type="application/ld+json">${JSON.stringify({
    '@type': 'Product', name: 'Augmentin 625mg Tablet',
    image: 'https://chemistdirect.pk/cdn/augmentin.jpg',
    url: 'https://chemistdirect.pk/products/augmentin-625mg-tab',
    description: "Product Name: AUGMENTIN Tab 625mg 6'sProduct Form: TabletsPack Size: 6'sManufactured By: Glaxosmithkline Pakistan LimitedGeneric Category: Amino-Penicillin",
    brand: { '@type': 'Brand', name: 'ChemistDirect.pk' },
    offers: [{ '@type': 'Offer', gtin13: 7425729535559 }],
  })}</script>`, 'https://chemistdirect.pk/products/augmentin-625mg-tab');
  assert.equal(enriched.length, 1);
  assert.match(enriched[0].title, /Glaxosmithkline Pakistan Limited/);
  assert.match(enriched[0].title, /pack of 6/);
  assert.ok(!/ChemistDirect\.pk/.test(enriched[0].title), 'retailer is not the brand');
  assert.equal(enriched[0].barcode, '7425729535559');
  assert.equal(P.slugFacts('https://chemistdirect.pk/products/brufen-400mg-tab'), '400mg tab');
  assert.deepEqual(P.descriptionFacts("Pack Size: 100'sManufactured By: Haleon"),
    ['Haleon', 'pack of 100']);
  assert.deepEqual(P.descriptionFacts('Pack Size: 40mg Vial'), [],
    'strength stated as pack size is not a unit count');
  assert.equal(P.enrichTitle('Risek 20mg Capsule',
    'https://chemistdirect.pk/products/risek-20mg-cap', []),
    'Risek 20mg Capsule', 'slug facts already in title are not duplicated');

  // Suspect images: generic filename + same image across listings.
  const suspect = P.markSuspectImages([
    { title: 'Brufen 400mg', image_url: 'https://x.pk/WhatsApp_Image_1.jpg', source_url: 'https://x.pk/p/brufen-400' },
    { title: 'Brufen 600mg', image_url: 'https://x.pk/WhatsApp_Image_1.jpg', source_url: 'https://x.pk/p/brufen-600' },
    { title: 'Risek 20mg', image_url: 'https://x.pk/risek-20mg.jpg', source_url: 'https://x.pk/p/risek' },
  ]);
  assert.equal(suspect[0].generic_image_filename, true);
  assert.equal(suspect[0].image_reused, true);
  assert.equal(suspect[1].image_reused, true);
  assert.equal(suspect[2].image_reused, undefined);
});

test('parallel safety: one robots fetch per host, per-host pacing queue holds', async () => {
  const P = finder.providers;
  finder.resetProviderStateForTests();
  finder.setPacingForTests(60);
  const starts = [];
  let robotsFetches = 0;
  finder.setFetchForTests(async (url) => {
    starts.push({ url: String(url), at: Date.now() });
    if (String(url).endsWith('/robots.txt')) robotsFetches++;
    return new Response('User-agent: *\nAllow: /\n', { status: 200 });
  });
  try {
    // Five parallel workers asking about the same host share ONE
    // robots.txt fetch instead of queueing five on the pacing slots.
    const allows = await Promise.all(Array.from({ length: 5 },
      () => P.siteAllows('https://chemistdirect.pk/search?q=Brufen')));
    assert.ok(allows.every(Boolean));
    assert.equal(robotsFetches, 1);
    // Parallel requests to one host still start >= pace apart (global
    // host queue), while a different host is not blocked by it.
    starts.length = 0;
    await Promise.all([
      P.pacedFetch('https://chemistdirect.pk/products/a'),
      P.pacedFetch('https://chemistdirect.pk/products/b'),
      P.pacedFetch('https://chemistdirect.pk/products/c'),
      P.pacedFetch('https://healthwire.pk/pharmacy/medicine/x'),
    ]);
    const chemist = starts.filter((s) => s.url.includes('chemistdirect')).map((s) => s.at);
    assert.equal(chemist.length, 3);
    for (let i = 1; i < chemist.length; i++) {
      assert.ok(chemist[i] - chemist[i - 1] >= 50,
        `same-host starts paced: ${chemist[i] - chemist[i - 1]}ms`);
    }
  } finally {
    finder.setFetchForTests(null);
    finder.setPacingForTests(null);
    finder.resetProviderStateForTests();
  }
});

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
  try { finder?.setSearchProviderForTests(null); finder?.setDownloaderForTests(null); } catch { /* ignore */ }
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
  assert.equal(settings.json.image_finder_provider, 'google');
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
    assert.equal(bad.status, 422, `${p} must be refused — Google only`);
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
  finder.setSearchProviderForTests(async (query) => {
    providerCalls++;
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
  assert.deepEqual(finder.PROVIDERS, ['google']);
});

test('placeholder: black bg white name PNG, batch no-image applies it', async () => {
  const svg = finder.placeholderSvg('Abbott');
  assert.match(svg, /fill="#000000"/);
  assert.match(svg, /fill="#ffffff"/);
  assert.match(svg, />Abbott</);
  const gen = await finder.generatePlaceholderImage('Abbott');
  assert.equal(gen.ext, 'png');
  assert.equal(gen.buf[0], 0x89); // PNG magic

  // Brand with no Google results -> no_image_found + placeholder in batch.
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

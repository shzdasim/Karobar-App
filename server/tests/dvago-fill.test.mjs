// Two-source single-go fill (Malik, 2026-12-26): DVago + Dawaai are
// both checked for every product missing an image; only proven-exact
// matches auto-fill (Tier A both sources agree, Tier B one exact —
// never claimed 100%); wrong strength / variant / disagreement /
// ambiguous / not-found go to ONE review list and never auto-apply;
// existing images never overwritten; duplicate start joins the same
// run; cancel + resume work. Both sites are mocked via
// setFetchForTests (DVago search-page JSON-LD, Dawaai search cards),
// images via mock downloader — no live network. Gate regression
// cases are Malik's live batch-20 (2026-12-26): DVago exact 11,
// wrong strength 3, variant 3, none 3.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `dvago-fill-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.no_proxy = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(600, 7),
]);

let finder;
const ids = {};
function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
const productImage = (id) => dbq(`SELECT COALESCE(image,'') FROM products WHERE id=${id};`);

// Mock DVago: robots allows; search page carries JSON-LD ItemList.
const DVAGO_RESULTS = {
  panadol: [{ name: 'Panadol Tablets 500mg (1 Strip = 10 Tablets)', slug: 'panadol-500mg-tablets' }],
  brufen: [{ name: 'Brufen Tablets 200mg (1 Strip = 10 Tablets)', slug: 'brufen-200-mg-tablets' }],
  glucophage: [{ name: 'Glucophage-XR Tablets 500mg (1 Box = 3 Strips) (1 Strip = 10 Tablets)', slug: 'glucophage-xr-500mg' }],
  ventolin: [],
  augmentin: [{ name: 'Augmentin Tablet 625mg (1 Strip = 6 Tablets)', slug: 'augmentin-tab-625mg-12s' }],
};
// Mock Dawaai: search cards like the live server-rendered page.
// Panadol exact (Tier A with DVago), Brufen only 200mg (conflict),
// Glucophage only XR (variant), Augmentin bare name (strength not
// stated — never exact), Ventolin none.
const DAWAAI_RESULTS = {
  panadol: [{ name: 'Panadol 500 mg', form: 'Tablet', pack: "20 x 10's", maker: 'GSK Consumer Healthcare', price: 32, slug: 'panadol-5-24329', img: 'gskpan24329_4' }],
  brufen: [{ name: 'Brufen 200mg', form: 'Tablet', pack: "10 x 10's", maker: 'Abbott Laboratories', price: 90, slug: 'brufen-200-111', img: 'abbbru111_1' }],
  glucophage: [{ name: 'Glucophage XR 500mg', form: 'Tablet', pack: "3 x 10's", maker: 'Martin Dow', price: 210, slug: 'glucophage-xr-222', img: 'mdglu222_1' }],
  augmentin: [{ name: 'Augmentin', form: 'Tablet', pack: "1 x 6's", maker: 'GlaxoSmithKline', price: 235, slug: 'augmentin-20-17188', img: 'gskaug17188_1' }],
  ventolin: [],
};
function dawaaiCard(r) {
  return `<div class="ui link card column col-3">
    <div class="card-image"><a href="https://dawaai.pk/${r.slug}.html?source=Search">
      <picture><source type='image/webp' srcset='https://product.dawaai.pk/400/${r.img}.webp'>
      <img class='img-responsive' src="https://product.dawaai.pk/400/${r.img}.webp" alt="${r.name}" /></picture></a></div>
    <div class="content card-body">
      <h2 class="header text-overflow--hidden mb-0"><a href="https://dawaai.pk/${r.slug}.html?source=Search">${r.name}</a></h2>
      <div class="meta"><p style="height:16px">${r.form}</p>
        <div class="pack-size-control"><p class="pack-size-size">Pack Size: ${r.pack}</p></div></div>
      <div class="meta"><a href="https://dawaai.pk/brands/${r.maker.replace(/\s+/g, '-')}-1">${r.maker}</a></div>
      <div class="description" style="display:flex;"><h4 style="color:#0a900a;">Rs ${r.price}</h4></div>
    </div></div>`;
}
let fetchCalls = [];
function mockFetch(url) {
  const u = new URL(String(url));
  fetchCalls.push(u.toString());
  const reply = (text, finalUrl = u.toString()) => Promise.resolve({
    ok: true, status: 200, url: finalUrl,
    headers: { get: () => null },
    text: async () => text,
    json: async () => JSON.parse(text),
  });
  if (u.pathname === '/robots.txt') return reply('User-agent: *\nAllow: /\n');
  if (u.hostname.endsWith('dawaai.pk') && u.pathname === '/search') {
    const q = (u.searchParams.get('search') || '').toLowerCase();
    const key = Object.keys(DAWAAI_RESULTS).find((k) => q.includes(k));
    const cards = (key ? DAWAAI_RESULTS[key] : []).map(dawaaiCard).join('');
    return reply(`<html><body>${cards}</body></html>`);
  }
  if (u.pathname === '/search') {
    const q = (u.searchParams.get('search') || '').toLowerCase();
    const key = Object.keys(DVAGO_RESULTS).find((k) => q.includes(k));
    const items = (key ? DVAGO_RESULTS[key] : []).map((r) => ({
      '@type': 'Product', name: r.name,
      image: `https://dvago-assets.example.pk/${r.slug}.jpg`,
      url: `https://www.dvago.pk/p/${r.slug}`,
    }));
    const html = `<html><head><script type="application/ld+json">${
      JSON.stringify({ '@type': 'ItemList', itemListElement: items.map((item) => ({ item })) })
    }</script></head><body>search</body></html>`;
    return reply(html);
  }
  return Promise.resolve({
    ok: false, status: 404, url: u.toString(),
    headers: { get: () => null }, text: async () => 'not found',
    json: async () => ({}),
  });
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  finder = (await import('../src/services/imageFinder.js')).default
    || await import('../src/services/imageFinder.js');
  finder.setFetchForTests(mockFetch);
  finder.setPacingForTests(0);
  finder.setDownloaderForTests(async () => PNG);
  await finder.ensureImageFinderSchema();
  await finder.saveSettings({ image_finder_enabled: 1 });

  dbq(`INSERT INTO categories (name) VALUES ('TEST DVAGO CAT');
       INSERT INTO brands (name) VALUES ('GSK');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST DVAGO CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='GSK';"));
  const mk = (code, name, formulation, image = null) => {
    dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
           pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price,
           category_id, brand_id, barcode, image)
         VALUES ('${code}','${name}','${formulation}',10,100,50,100,5,10,${catId},${brandId},'${code}-BC',
           ${image ? `'${image}'` : 'NULL'});`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  // Seed data may carry its own missing-image products; the run covers
  // ALL of them (that is the feature), assertions target our products.
  ids.panadol = mk('DVF-PAN', 'Panadol 500mg Tablet', 'Tablet');
  ids.brufen = mk('DVF-BRU', 'Brufen 400mg Tablet', 'Tablet');
  ids.glucophage = mk('DVF-GLU', 'Glucophage 500mg Tablet', 'Tablet');
  ids.ventolin = mk('DVF-VEN', 'Ventolin Inhaler', 'Inhaler');
  ids.imaged = mk('DVF-IMG', 'Augmentin 625mg Tablet', 'Tablet', 'products/existing-augmentin.png');
});

after(() => {
  try {
    finder?.setFetchForTests(null); finder?.setDownloaderForTests(null);
    finder?.setPacingForTests(null);
  } catch { /* ignore */ }
});

test('gate: live batch-20 regression — 11 exact pass, wrong strength/variant refused', () => {
  const cand = (title, slug) => ({
    title, provider: 'dvago',
    image_url: 'https://dvago-assets.example.pk/x.jpg',
    source_url: `https://www.dvago.pk/p/${slug}`,
  });
  // [product, DVago top title, expected exact]
  const cases = [
    ['Panadol 500mg Tablet', 'Panadol Tablets 500mg (1 Strip = 10 Tablets) — HALEON', true],
    ['Panadol Extra Tablet', 'Panadol Extra Tablets (1 Strip = 10 Tablets) — HALEON, 100s', true],
    ['Brufen 400mg Tablet', 'Brufen Tablets 200mg (1 Strip = 10 Tablets) — ABBOTT', false],
    ['Augmentin 625mg Tablet', 'Augmentin Tablet 625mg (1 Strip = 6 Tablets) — GSK, 12s', true],
    ['Flagyl 400mg Tablet', 'Flagyl Tablets 400mg (1 Strip = 10 Tablets) — SANOFI', true],
    ['Risek 20mg Capsule', 'Risek Capsules 20mg (1 Strip = 7 Capsules) — GETZ, cap 21s', true],
    ['Disprin Tablet', 'Disprin Tablets 300mg (1 Strip = 10 Tablets) — RECKITT, 100s', true],
    ['Arinac Tablet', 'Arinac Tablets 200mg/30mg (1 Strip = 10 Tablets) — ABBOTT', true],
    ['Calpol Syrup', 'Calpol 6 Plus 90ml Suspension 250mg/5ml — GSK', false],
    ['Norvasc 5mg Tablet', 'Norvasc Tablets 5mg (1 Box = 3 Strips) (1 Strip = 10 Tablets) — OBS-AGP, 30s', true],
    ['Glucophage 500mg Tablet', 'Glucophage-XR Tablets 500mg (1 Box = 3 Strips) — Martin Dow, tab 30s', false],
    ['Concor 5mg Tablet', 'Concor Tablets 10mg (1 Box = 1 Strip)(1 Strip = 14 Tablets) — Martin Dow, 14s', false],
    ['Lipitor 20mg Tablet', 'Lipitor Tablets 10mg (1 Box = 1 Strip)(1 Strip = 10 Tablets) — OBS-AGP, 10s', false],
    ['Losec 20mg Capsule', 'Losec Capsules 20mg (1 Bottle = 14 Capsules) — BARRETT HODGSON, 14s', true],
    ['Zyrtec 10mg Tablet', 'Zyrtec Tablets 10mg (1 Strip = 15 Tablets) — GSK, tablet 30s', true],
    ['Ponstan 500mg Tablet', 'Ponstan Forte Tablets 500mg (1 Strip = 10 Tablets) — LCI, 200s', false],
    ['Hydryllin Syrup', 'Hydryllin Syrup 120ml — SEARLE', true],
    // Not found on DVago live (Ventolin Inhaler, Singulair 10mg, Cataflam
    // 50mg): no candidate can never be exact.
    ['Ventolin Inhaler', null, false],
    ['Singulair 10mg Tablet', null, false],
    ['Cataflam 50mg Tablet', null, false],
  ];
  assert.equal(cases.length, 20);
  let exactCount = 0;
  for (const [product, title, expected] of cases) {
    const entity = { entity_type: 'product', name: product, formulation: '' };
    const gate = finder.dvagoExactMatch(entity, title ? cand(title, 'x') : null);
    assert.equal(gate.exact, expected, `${product} vs ${title}: ${gate.reason} ${gate.message}`);
    if (gate.exact) exactCount++;
  }
  assert.equal(exactCount, 11);
  // Reasons are the plain review reasons the UI shows.
  const brufen = finder.dvagoExactMatch(
    { name: 'Brufen 400mg Tablet' }, cand('Brufen Tablets 200mg — ABBOTT', 'brufen-200'));
  assert.equal(brufen.reason, 'wrong_strength');
  const gluco = finder.dvagoExactMatch(
    { name: 'Glucophage 500mg Tablet' }, cand('Glucophage-XR Tablets 500mg — Martin Dow', 'glucophage-xr'));
  assert.equal(gluco.reason, 'variant');
  // Suspect / reused / non-DVago images never auto-fill.
  assert.equal(finder.dvagoExactMatch({ name: 'Panadol 500mg Tablet' },
    { ...cand('Panadol Tablets 500mg', 'panadol'), generic_image_filename: true }).exact, false);
  assert.equal(finder.dvagoExactMatch({ name: 'Panadol 500mg Tablet' },
    { ...cand('Panadol Tablets 500mg', 'panadol'), provider: 'duckduckgo',
      source_url: 'https://example.com/panadol' }).exact, false);
});

test('single-go run: exact fills, wrong/variant review, none not-found, existing untouched', async () => {
  fetchCalls = [];
  const result = await finder.startDvagoFill({ userId: 1, wait: true });
  assert.equal(result.run.status, 'done', JSON.stringify(result.counts));
  assert.ok(result.counts.filled >= 1, 'at least Panadol filled');
  // Exact on BOTH sources (Tier A) filled + saved + provenance
  // records both sources.
  assert.match(productImage(ids.panadol), /^products\//);
  const prov = dbq(`SELECT provider FROM image_finder_provenance WHERE entity_type='product' AND entity_id=${ids.panadol} ORDER BY id DESC LIMIT 1;`);
  assert.equal(prov, 'dvago+dawaai');
  assert.equal(dbq(`SELECT tier FROM image_finder_dvago_items WHERE product_id=${ids.panadol} ORDER BY id DESC LIMIT 1;`), 'A');
  // Wrong strength + variant NOT applied, waiting in the one review list.
  assert.equal(productImage(ids.brufen), '');
  assert.equal(productImage(ids.glucophage), '');
  assert.equal(productImage(ids.ventolin), '');
  const byProduct = Object.fromEntries(result.review.map((r) => [r.product_id, r]));
  assert.equal(byProduct[ids.brufen]?.reason, 'wrong_strength');
  assert.ok(byProduct[ids.brufen]?.candidate?.image_url, 'review candidate shown');
  // Both sources' closest candidates side by side in review.
  assert.deepEqual(byProduct[ids.brufen].candidates.map((c) => c.provider), ['dvago', 'dawaai']);
  assert.equal(byProduct[ids.brufen].source_detail.dawaai.state, 'conflict');
  assert.equal(byProduct[ids.glucophage]?.reason, 'variant');
  assert.equal(byProduct[ids.ventolin]?.status, 'not_found');
  assert.equal(byProduct[ids.ventolin]?.candidate, null);
  // Existing image never overwritten, product not even in the run.
  assert.equal(productImage(ids.imaged), 'products/existing-augmentin.png');
  assert.ok(!result.review.some((r) => r.product_id === ids.imaged));
  // Two sources only: every fetch was dvago.pk or dawaai.pk (robots +
  // search), and the exact Panadol stopped at the search page (no
  // /p/ page fetch).
  assert.ok(fetchCalls.every((u) => {
    const h = new URL(u).hostname;
    return h.endsWith('dvago.pk') || h.endsWith('dawaai.pk');
  }), fetchCalls.join(','));
  assert.ok(fetchCalls.some((u) => u.includes('dawaai.pk/search')), 'Dawaai was searched');
  assert.ok(!fetchCalls.some((u) => u.includes('/p/panadol')),
    'exact search-page match must not fetch the product page');
});

test('review apply: ticked saves, skipped stays blank, unticked stays in list', async () => {
  const status = await finder.dvagoFillStatus();
  const brufen = status.review.find((r) => r.product_id === ids.brufen);
  const gluco = status.review.find((r) => r.product_id === ids.glucophage);
  assert.ok(brufen?.candidate && gluco?.candidate);
  const brufenDawaai = brufen.candidates.find((c) => c.provider === 'dawaai');
  assert.ok(brufenDawaai, 'dawaai candidate in review pair');
  const applied = await finder.applyDvagoReview({
    approve: [brufenDawaai.id], skip: [gluco.item_id], userId: 1,
  });
  assert.equal(applied.counts.applied, 1);
  assert.equal(applied.counts.skipped, 1);
  assert.match(productImage(ids.brufen), /^products\//, 'human tick applied + saved');
  assert.equal(productImage(ids.glucophage), '', 'skipped stays blank');
  const afterStatus = await finder.dvagoFillStatus();
  assert.ok(!afterStatus.review.some((r) => r.product_id === ids.brufen));
  assert.ok(!afterStatus.review.some((r) => r.product_id === ids.glucophage));
  assert.ok(afterStatus.review.some((r) => r.product_id === ids.ventolin),
    'untouched not-found row remains listed');
});

test('duplicate start joins one run; cancel stops; restart resumes pending', async () => {
  // New missing product so a fresh run has work; slow DVago down so the
  // run is still going when the second start + cancel arrive.
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST DVAGO CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='GSK';"));
  dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
         pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price,
         category_id, brand_id, barcode)
       VALUES ('DVF-AUG','Augmentin 625mg Tablet','Tablet',10,100,50,100,5,10,${catId},${brandId},'DVF-AUG-BC');`);
  const augmentinId = Number(dbq("SELECT id FROM products WHERE product_code='DVF-AUG';"));

  let releaseFetch;
  const gate = new Promise((r) => { releaseFetch = r; });
  finder.setFetchForTests(async (url) => { await gate; return mockFetch(url); });
  const first = await finder.startDvagoFill({ userId: 1 });
  assert.equal(first.run.status, 'running');
  const second = await finder.startDvagoFill({ userId: 1 });
  assert.equal(second.run.id, first.run.id, 'second click must not duplicate the run');
  assert.equal(second.already_running, true);
  const cancelled = await finder.cancelDvagoFill();
  assert.equal(cancelled.run.cancel_requested, true);
  releaseFetch();
  finder.setFetchForTests(mockFetch);
  // Let the background loop observe the cancel flag.
  for (let i = 0; i < 50; i++) {
    const s = await finder.dvagoFillStatus();
    if (s.run.status === 'cancelled') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const afterCancel = await finder.dvagoFillStatus();
  assert.equal(afterCancel.run.status, 'cancelled');

  // Starting again creates a fresh run over what is still missing and
  // fills the exact Augmentin (Tier B: DVago exact, Dawaai bare name
  // cannot prove the strength).
  const resumed = await finder.startDvagoFill({ userId: 1, wait: true });
  assert.equal(resumed.run.status, 'done');
  assert.match(productImage(augmentinId), /^products\//);
  assert.equal(dbq(`SELECT tier FROM image_finder_dvago_items WHERE product_id=${augmentinId} ORDER BY id DESC LIMIT 1;`), 'B');
  assert.equal(dbq(`SELECT provider FROM image_finder_provenance WHERE entity_type='product' AND entity_id=${augmentinId} ORDER BY id DESC LIMIT 1;`), 'dvago');
  assert.equal(productImage(ids.imaged), 'products/existing-augmentin.png');
});

test('dvago search payload parser: Slug/Title/ProductImage/Brand from Next.js RSC data', () => {
  const html = 'x'.repeat(50)
    + '{\\"Slug\\":\\"panadol-500mg-tablets\\",\\"Title\\":\\"Panadol Tablets 500Mg (1 Strip = 10 Tablets)\\",'
    + '\\"Price\\":\\"36.35\\",\\"ProductImage\\":\\"https://dvago-assets.example.pk/Panadol%20Regular.jpg\\",'
    + '\\"Category\\":\\"Medicine\\",\\"Brand\\":\\"HALEON\\"}';
  const out = finder.providers.dvagoSearchCandidates(html, 'https://www.dvago.pk/search?search=Panadol');
  assert.equal(out.length, 1);
  assert.match(out[0].title, /Panadol Tablets 500Mg/);
  assert.match(out[0].title, /HALEON/);
  assert.equal(out[0].image_url, 'https://dvago-assets.example.pk/Panadol%20Regular.jpg');
  assert.equal(out[0].source_url, 'https://www.dvago.pk/p/panadol-500mg-tablets');
  // Structured fields carried for the identity gate.
  assert.equal(out[0].manufacturer, 'HALEON');
  assert.equal(out[0].price, 36.35);
  assert.equal(out[0].category, 'Medicine');
  assert.match(out[0].listing_name, /Panadol Tablets 500Mg/);
  assert.deepEqual(finder.providers.dvagoSearchCandidates('<html>no data</html>', 'https://www.dvago.pk/'), []);
});

test('two-source decision: Tier A agree, Tier B single, disagreement, conflicts review', () => {
  const dv = (title, slug, extra = {}) => ({
    title, listing_name: title.split(' — ')[0], provider: 'dvago',
    image_url: `https://dvago-assets.example.pk/${slug}.jpg`,
    source_url: `https://www.dvago.pk/p/${slug}`, ...extra,
  });
  const dw = (name, form, extra = {}) => ({
    title: name, listing_name: name, form, provider: 'dawaai',
    image_url: `https://product.dawaai.pk/400/${name.replace(/[^a-z0-9]+/gi, '')}.webp`,
    source_url: 'https://dawaai.pk/x-1.html', ...extra,
  });
  const panadol = { entity_type: 'product', name: 'Panadol 500mg Tablet', formulation: 'Tablet' };

  // Tier A: both exact, same identity -> auto, DVago image, both provenance.
  let d = finder.decideTwoSourceFill(panadol,
    [dv('Panadol Tablets 500mg (1 Strip = 10 Tablets) — HALEON', 'panadol-500mg')],
    [dw('Panadol 500 mg', 'Tablet', { manufacturer: 'GSK Consumer Healthcare' })]);
  assert.equal(d.action, 'auto'); assert.equal(d.tier, 'A');
  assert.equal(d.provenance, 'dvago+dawaai');
  assert.match(d.chosen.candidate.image_url, /dvago-assets/);

  // Tier B: DVago exact, Dawaai not found -> auto from DVago.
  d = finder.decideTwoSourceFill(panadol,
    [dv('Panadol Tablets 500mg — HALEON', 'panadol-500mg')], []);
  assert.equal(d.action, 'auto'); assert.equal(d.tier, 'B'); assert.equal(d.provenance, 'dvago');

  // Tier B: Dawaai exact, DVago only wrong strength -> auto from Dawaai.
  const brufen = { entity_type: 'product', name: 'Brufen 400mg Tablet', formulation: 'Tablet' };
  d = finder.decideTwoSourceFill(brufen,
    [dv('Brufen Tablets 200mg — ABBOTT', 'brufen-200')],
    [dw('Brufen 400mg', 'Tablet', { manufacturer: 'Abbott Laboratories' })]);
  assert.equal(d.action, 'auto'); assert.equal(d.tier, 'B'); assert.equal(d.provenance, 'dawaai');

  // Wrong strength on BOTH -> review, both candidates shown.
  d = finder.decideTwoSourceFill(brufen,
    [dv('Brufen Tablets 200mg — ABBOTT', 'brufen-200')],
    [dw('Brufen 600mg', 'Tablet')]);
  assert.equal(d.action, 'review'); assert.equal(d.reason, 'wrong_strength');
  assert.equal(d.review.length, 2);

  // Variant on both (Glucophage XR) -> review variant.
  const gluco = { entity_type: 'product', name: 'Glucophage 500mg Tablet', formulation: 'Tablet' };
  d = finder.decideTwoSourceFill(gluco,
    [dv('Glucophage-XR Tablets 500mg — Martin Dow', 'glucophage-xr')],
    [dw('Glucophage XR 500mg', 'Tablet')]);
  assert.equal(d.action, 'review'); assert.equal(d.reason, 'variant');

  // Not found on either -> not_found, no candidates.
  d = finder.decideTwoSourceFill(
    { entity_type: 'product', name: 'Ventolin Inhaler', formulation: 'Inhaler' }, [], []);
  assert.equal(d.action, 'not_found'); assert.equal(d.review.length, 0);

  // Disagreement: product states no strength, both "exact" but
  // different strengths -> review, never auto.
  const disprin = { entity_type: 'product', name: 'Disprin Tablet', formulation: 'Tablet' };
  d = finder.decideTwoSourceFill(disprin,
    [dv('Disprin Tablets 300mg — RECKITT', 'disprin-300')],
    [dw('Disprin 75mg', 'Tablet', { manufacturer: 'Reckitt Benckiser' })]);
  assert.equal(d.action, 'review'); assert.equal(d.reason, 'disagreement');
  assert.equal(d.review.length, 2);

  // Disagreement on manufacturer between the two exact listings.
  d = finder.decideTwoSourceFill(panadol,
    [dv('Panadol Tablets 500mg — HALEON', 'panadol-500mg', { manufacturer: 'HALEON' })],
    [dw('Panadol 500 mg', 'Tablet', { manufacturer: 'Some Other Pharma' })]);
  assert.equal(d.action, 'review'); assert.equal(d.reason, 'disagreement');

  // Manufacturer mismatch vs the product's known brand -> that
  // source is not exact; the other exact source still fills (Tier B).
  const branded = { ...panadol, brand_name: 'GSK' };
  d = finder.decideTwoSourceFill(branded,
    [dv('Panadol Tablets 500mg — ACME', 'panadol-acme', { manufacturer: 'ACME' })],
    [dw('Panadol 500 mg', 'Tablet', { manufacturer: 'GSK Consumer Healthcare' })]);
  assert.equal(d.action, 'auto'); assert.equal(d.tier, 'B'); assert.equal(d.provenance, 'dawaai');
  assert.equal(d.perSource.dvago.reason, 'manufacturer_mismatch');

  // Ambiguous exacts on the only exact source -> review.
  d = finder.decideTwoSourceFill(panadol,
    [dv('Panadol Tablets 500mg — HALEON', 'panadol-a'),
     dv('Panadol Tablets 500mg — HALEON', 'panadol-b')], []);
  assert.equal(d.action, 'review'); assert.equal(d.reason, 'ambiguous');

  // Dawaai bare name cannot prove strength -> not exact (review
  // candidate only); DVago exact fills Tier B.
  const augmentin = { entity_type: 'product', name: 'Augmentin 625mg Tablet', formulation: 'Tablet' };
  const bare = dw('Augmentin', 'Tablet', { manufacturer: 'GlaxoSmithKline', pack_size: "1 x 6's" });
  assert.equal(finder.sourceExactMatch(augmentin, bare, 'dawaai').reason, 'strength_not_stated');
  d = finder.decideTwoSourceFill(augmentin,
    [dv('Augmentin Tablet 625mg — GSK', 'augmentin-625')], [bare]);
  assert.equal(d.action, 'auto'); assert.equal(d.tier, 'B');

  // Combination strengths: 500/150 and 500mg+25mg compare as sets;
  // 1gm == 1000mg.
  const combo = { entity_type: 'product', name: 'Brufen Duo 500mg+150mg Tablet', formulation: 'Tablet' };
  assert.equal(finder.sourceExactMatch(combo,
    dv('Brufen Duo Tablets 500/150mg — ABBOTT', 'brufen-duo'), 'dvago').exact, true);
  const gram = { entity_type: 'product', name: 'Augmentin 1g Tablet', formulation: 'Tablet' };
  assert.equal(finder.sourceExactMatch(gram,
    dw('Augmentin BD 1000mg 1gm', 'Tablet'), 'dawaai').exact, false, 'BD variant refused');
  assert.equal(finder.sourceExactMatch(gram,
    dw('Augmentin 1000mg', 'Tablet'), 'dawaai').exact, true);

  // Suspect/reused images never exact on either source.
  assert.equal(finder.sourceExactMatch(panadol,
    { ...dw('Panadol 500 mg', 'Tablet'), image_reused: true }, 'dawaai').exact, false);
  assert.equal(finder.sourceExactMatch(panadol,
    { ...dw('Panadol 500 mg', 'Tablet'),
      image_url: 'https://static-media.dawaai.pk/img/no-image.svg' }, 'dawaai').exact, false);
  // DVago's own logo placeholder (live Ponstan) is never exact.
  assert.equal(finder.sourceExactMatch(panadol,
    { ...dv('Panadol Tablets 500mg — HALEON', 'panadol-500mg'),
      image_url: 'https://www.dvago.pk/assets/dvago-logo.svg' }, 'dvago').exact, false);
});

test('dawaai search-card parser: fields carried, placeholder filtered', () => {
  const html = dawaaiCard(DAWAAI_RESULTS.panadol[0])
    + dawaaiCard({ name: 'Augmentin 457mg', form: 'Bd suspension', pack: '35ml',
      maker: 'GlaxoSmithKline', price: 100, slug: 'augmentin-6-16184', img: 'x' })
      .replaceAll('https://product.dawaai.pk/400/x.webp', 'https://static-media.dawaai.pk/img/no-image.svg');
  const out = finder.providers.dawaaiSearchCandidates(html, 'https://dawaai.pk/search?search=Panadol');
  assert.equal(out.length, 1, 'no-image.svg placeholder filtered');
  assert.equal(out[0].listing_name, 'Panadol 500 mg');
  assert.equal(out[0].form, 'Tablet');
  assert.equal(out[0].pack_size, "20 x 10's");
  assert.equal(out[0].manufacturer, 'GSK Consumer Healthcare');
  assert.equal(out[0].price, 32);
  assert.equal(out[0].source_url, 'https://dawaai.pk/panadol-5-24329.html');
  assert.equal(out[0].provider, 'dawaai');
});

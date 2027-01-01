// Purchase-invoice OCR Phase 1 backend (2026-12-23): matcher
// (Panadol vs Panadol Extra, supplier alias overrides pack blockers,
// never auto-creates), parser on saved Phase 0 OCR (Premier 73841
// page1+page2, CH 600596), duplicate/sale-flag logic, setting default
// OFF everywhere. Unit-level: no server, no live DB, no model files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const { matchLine, normalizeName, learnAlias } =
  require('../src/services/purchaseOcr/productMatch');
const { matchSupplier: matchSupplierTop } = require('../src/services/purchaseOcr/review');
const { parseInvoicePages, repairPremierRow } =
  require('../src/services/purchaseOcr/tableParse');

const loadLines = (f) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'purchase-ocr', f), 'utf8')).lines;

const PRODUCTS = [
  { id: 1, name: 'PANADOL 500MG TABLET', brand: 'GSK', pack_size: 100, pack_purchase_price: 250 },
  { id: 2, name: 'PANADOL EXTRA TABLET', brand: 'GSK', pack_size: 100, pack_purchase_price: 400 },
  { id: 5342, name: 'ENSURE POWDER VANILLA 180GRM', brand: 'ABBOTT', pack_size: 1, pack_purchase_price: 1417 },
  { id: 71, name: 'NILSTAT ORAL DROP 30ML', brand: 'LCI', pack_size: 1, pack_purchase_price: 174.25 },
];

test('matcher: Panadol Regular auto-matches Panadol, never Panadol Extra', () => {
  const m = matchLine({ name: 'Panadol Regular 500mg Tablet', rate: 250 }, PRODUCTS, new Map(), 41);
  assert.equal(m.status, 'auto');
  assert.equal(m.product.id, 1);
});

test('matcher: Panadol Extra does not auto-match plain Panadol', () => {
  const m = matchLine({ name: 'PANADOL EXTRA 500MG TABLETS', rate: 400 }, PRODUCTS, new Map(), 41);
  assert.notEqual(m.product && m.product.id, 1);
  if (m.status === 'auto') assert.equal(m.product.id, 2);
  const plain = m.candidates.find((c) => c.product.id === 1);
  assert.ok(plain.blockers.some((b) => /variant/.test(b)), 'variant blocker on plain Panadol');
});

test('matcher: supplier alias is exact and overrides pack-size blockers', () => {
  const aliases = new Map();
  learnAlias(aliases, 41, 'ENSURE POWDER VANILLA 200GM', 5342);
  const m = matchLine({ name: 'ENSURE POWDER VANILLA 200GM', rate: 1185.09 }, PRODUCTS, aliases, 41);
  assert.equal(m.status, 'alias');
  assert.equal(m.confidence, 1);
  assert.equal(m.product.id, 5342);
  // Same name under another supplier must NOT hit the alias.
  const other = matchLine({ name: 'ENSURE POWDER VANILLA 200GM' }, PRODUCTS, aliases, 999);
  assert.notEqual(other.status, 'alias');
});

test('matcher: unknown product is review/none, never created', () => {
  const m = matchLine({ name: 'ZZQQ UNKNOWN THING 999MG' }, PRODUCTS, new Map(), 41);
  assert.ok(['review', 'none'].includes(m.status));
  assert.equal(m.product, undefined);
});

test('parser: Premier 73841 saved OCR -> 13 rows, header, brand groups excluded', () => {
  const parsed = parseInvoicePages([
    loadLines('premier-73841-page1.ocr.json'),
    loadLines('premier-73841-page2.ocr.json'),
  ]);
  assert.equal(parsed.format, 'premier');
  assert.equal(parsed.invoice.number, '73841');
  assert.equal(parsed.invoice.date, '2026-12-22');
  assert.match(parsed.supplier_name, /Premier Sales/);
  assert.equal(parsed.rows.length, 13);
  const names = parsed.rows.map((r) => r.invoice_name);
  assert.ok(names.some((n) => n.includes('ENSURE POWDER VANILLA 200GM')));
  assert.ok(names.some((n) => n.includes('SKILAX TAB')));
  assert.ok(!names.some((n) => /ABBOTT|PHARMEVO|Advance Tax|LIMITED/.test(n)),
    'brand-group / advance-tax rows are not items');
  const ensure = parsed.rows[0];
  assert.equal(ensure.tp, 1185.09);
  assert.equal(ensure.batch, '1267818');
  // Current-engine fixture: qty/amount/net cells read; clipped cells
  // (Lysovit expiry) stay flagged, never guessed.
  assert.ok(parsed.rows.every((r) => r.qty != null && r.amount != null));
  assert.ok(parsed.rows.some((r) => r.flags.some((f) => /clipped|missing/.test(f))));
  assert.equal(parsed.invoice.total, 11541);
  assert.equal(parsed.totals.gst, 375.79);
  assert.equal(parsed.totals.add_gst, 31.98);
});

test('parser: CH 600596 saved OCR -> 31 rows exact, total 42970', () => {
  const parsed = parseInvoicePages([loadLines('ch-600596.ocr.json')]);
  assert.equal(parsed.format, 'ch');
  assert.equal(parsed.invoice.number, '600596');
  assert.equal(parsed.invoice.date, '2025-10-06');
  assert.equal(parsed.rows.length, 31);
  assert.equal(parsed.totals.amount, 42971);
  assert.equal(parsed.invoice.total, 42970);
  assert.ok(parsed.rows.every((r) => Math.abs(r.qty * r.tp - r.amount) <= 0.51));
  assert.equal(parsed.rows[0].invoice_name, 'CHIP STICK CARD KUKE');
});

test('parser: arithmetic repair flags clipped amount, derives qty', () => {
  const row = {
    invoice_name: 'X', tp: 225.25, qty: 14, bonus: 1, amount: 34,
    dist_disc: 0, comp_disc: 0, gst: 0, add_gst: 0, net: 349, flags: [],
  };
  repairPremierRow(row);
  assert.equal(row.amount, 3153.5);
  assert.ok(row.flags.some((f) => /amount (repaired|derived|cell clipped)/.test(f)));
  assert.equal(row.net, 3153.5);
});

test('review logic: sale-price flag and purchase-price change (unit)', () => {
  // review.js requires the DB pool module; stub env so requiring it is
  // inert (no query runs in these pure helpers).
  process.env.DB_DRIVER = process.env.DB_DRIVER || 'sqlite';
  const { salePriceFlag, purchasePriceChanged, matchSupplier, formExpiry } =
    require('../src/services/purchaseOcr/review');
  const product = { pack_sale_price: 1200, unit_sale_price: 1200, pack_size: 1, pack_purchase_price: 1417 };
  assert.deepEqual(salePriceFlag({ mrp: 1288.14 }, product),
    { mrp: 1288.14, existing_pack_sale_price: 1200, diff_pct: 7.35 });
  assert.equal(salePriceFlag({ mrp: 1200 }, product), null);
  assert.equal(salePriceFlag({ mrp: null }, product), null);
  // DB price = GST-inclusive net (Ensure): TP differs, net/qty matches.
  assert.equal(purchasePriceChanged({ tp: 1185.09, net: 1417, qty: 1 }, product), null);
  assert.ok(purchasePriceChanged({ tp: 900, net: 900, qty: 1 }, product));
  const sup = matchSupplier('Premier Sales (Private) Limited',
    [{ id: 41, name: 'PREMIER AGENCY' }, { id: 9, name: 'OTHER TRADERS' }]);
  assert.equal(sup.id, 41);
  assert.ok(sup.confidence < 1, 'Premier Sales vs PREMIER AGENCY is evidence, not proof');
  assert.equal(formExpiry('8-28'), '2028-08-01');
  assert.equal(formExpiry('8-2'), '8-2', 'clipped expiry year stays raw for human fix');
});

test('setting purchase_ocr_enabled defaults OFF everywhere', () => {
  const settings = fs.readFileSync(path.join(REPO, 'server/src/routes/settings.js'), 'utf8');
  assert.match(settings, /purchase_ocr_enabled: 0,/);
  assert.match(settings, /\['purchase_ocr_enabled','TINYINT\(1\) NOT NULL DEFAULT 0'\]/);
  assert.ok((settings.match(/'purchase_ocr_enabled'/g) || []).length >= 2,
    'allowed + bool lists carry purchase_ocr_enabled');
  assert.match(settings, /purchase_ocr_enabled: Number\(s\.purchase_ocr_enabled \?\? 0\)===1/);
  const schema = fs.readFileSync(path.join(REPO, 'server/schema.sql'), 'utf8');
  const schemaSqlite = fs.readFileSync(path.join(REPO, 'server/schema.sqlite.sql'), 'utf8');
  assert.match(schema, /purchase_ocr_enabled TINYINT\(1\) NOT NULL DEFAULT 0/);
  assert.match(schemaSqlite, /purchase_ocr_enabled INTEGER NOT NULL DEFAULT 0/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS ocr_product_aliases/);
  assert.match(schemaSqlite, /CREATE TABLE IF NOT EXISTS ocr_product_aliases/);
  const mig = fs.readFileSync(path.join(REPO, 'server/migrations/2026-12-23-purchase-ocr.sql'), 'utf8');
  const migSqlite = fs.readFileSync(path.join(REPO, 'server/migrations-sqlite/2026-12-23-purchase-ocr.sql'), 'utf8');
  assert.match(mig, /purchase_ocr_enabled TINYINT\(1\) NOT NULL DEFAULT 0/);
  assert.match(migSqlite, /purchase_ocr_enabled INTEGER NOT NULL DEFAULT 0/);
  const route = fs.readFileSync(path.join(REPO, 'server/src/routes/purchaseOcr.js'), 'utf8');
  assert.match(route, /status\(403\)/, 'OFF = OCR endpoints 403');
  assert.match(route, /requirePerm\('purchase-invoice\.create'\)/);
  const index = fs.readFileSync(path.join(REPO, 'server/src/index.js'), 'utf8');
  assert.ok(index.indexOf("'/api/purchase-ocr'") < index.indexOf("app.use('/api', require('./routes/settings'))"),
    'mounted before /api-wide routers');
  const gitignore = fs.readFileSync(path.join(REPO, 'server/ocr-models/.gitignore'), 'utf8');
  assert.match(gitignore, /\*\.onnx/);
  assert.equal(normalizeName('ENSURE POWDER VANILLA 200GM').raw, 'ENSURE POWDER VANILLA 200G'); // GM normalized to G
});

// ---- Speed / scanned PDF / batch-expiry clipping (2026-12-23) ----
const ocrEngine = require('../src/services/purchaseOcr/ocrEngine');

test('chooseDetMax: page-like dense table 2048, tall strip 1600', () => {
  assert.equal(ocrEngine.chooseDetMax(1284, 1712), 2048); // Premier photo
  assert.equal(ocrEngine.chooseDetMax(1284, 2283), 1600); // CH tall photo
  assert.equal(ocrEngine.chooseDetMax(2480, 3508), 2048); // A4 scan
  assert.equal(ocrEngine.chooseDetMax(1000, 3000), 1600); // receipt strip
  assert.equal(ocrEngine.chooseDetMax(0, 0), 1600);
});

test('modelsSource: dev checkout vs installed shell vs packaged (Mac pull guidance)', () => {
  // Fresh git pull, plain node server: models gitignored, guidance
  // must be `npm run ocr:models`, never "install the full update".
  assert.equal(ocrEngine.modelsSource({}), 'dev');
  // electron:dev on a pulled repo (main.cjs sets KAROBAR_DEV=1).
  assert.equal(ocrEngine.modelsSource({ KAROBAR_DEV: '1', KAROBAR_STORAGE_DIR: '/tmp/x' }), 'dev');
  // Packaged app, pre-OCR shell patch-updated: full update is right.
  assert.equal(ocrEngine.modelsSource({ KAROBAR_STORAGE_DIR: '/tmp/x' }), 'installed');
  // Full installer: main.cjs passes the bundled models dir.
  assert.equal(ocrEngine.modelsSource({ KAROBAR_OCR_MODELS_DIR: '/res/ocr-models', KAROBAR_STORAGE_DIR: '/tmp/x' }), 'packaged');
  // Panel + package script carry the dev command.
  const panel = fs.readFileSync(path.join(REPO, 'resources/js/components/PurchaseOcrPanel.jsx'), 'utf8');
  assert.match(panel, /models_source === "dev"/);
  assert.match(panel, /npm run ocr:models/);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['ocr:models'], 'node scripts/fetch-ocr-models.mjs');
});

test('arabic dual-read skips numeric/short/high-conf lines', () => {
  assert.equal(ocrEngine.isArabicCandidate('209.12', 0.5), false);
  assert.equal(ocrEngine.isArabicCandidate('0', 0.5), false);
  assert.equal(ocrEngine.isArabicCandidate('6J135/7-28', 0.5), false);
  assert.equal(ocrEngine.isArabicCandidate('SOME TEXT LINE', 0.9), false);
  assert.equal(ocrEngine.isArabicCandidate('garbled urdu line', 0.5), true);
});

test('bilinear crop tensor + CTC decode (unit)', () => {
  const { bilinearCropToTensor, ctcDecode, REC_H } = ocrEngine._internals;
  // 2x2 image: black, white / white, black (RGB)
  const data = Buffer.from([0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 0]);
  const input = new Float32Array(3 * REC_H * 64);
  bilinearCropToTensor(data, 2, 3, { x: 0, y: 0, x1: 2, y1: 2 }, 48, 64, input, 0);
  assert.ok(Math.abs(input[0] - -1) < 0.2, 'top-left near black');
  assert.ok(Math.abs(input[47] - 1) < 0.2, 'top-right near white');
  assert.equal(input[63], 0, 'padding stays mid-grey 0');
  // CTC: steps [blank, A, A, blank, B] over classes [blank, A, B]
  const probs = new Float32Array([
    0.9, 0.1, 0, 0.1, 0.9, 0, 0.1, 0.8, 0, 0.9, 0.1, 0, 0.1, 0, 0.95,
  ]);
  const dec = ctcDecode(probs, 0, 5, 3, ['A', 'B']);
  assert.equal(dec.text, 'AB');
  assert.ok(dec.conf > 0.9);
});

test('parser: batch slash-as-7 repair + clipped expiry flagged', () => {
  const p1 = loadLines('premier-73841-page1.ocr.json').map((l) => ({ ...l }));
  const zibes = p1.find((l) => /6J135/.test(l.text));
  zibes.text = '6J135 77-28'; // slash misread as 7 (real 2048 OCR)
  const lyso = p1.find((l) => /261Q258/.test(l.text));
  lyso.text = '261Q258-/10-2'; // tight second-read: faint year digit
  const parsed = parseInvoicePages([p1, loadLines('premier-73841-page2.ocr.json')]);
  assert.equal(parsed.rows.length, 13);
  const z = parsed.rows.find((r) => /ZIBES/.test(r.invoice_name));
  assert.equal(z.batch, '6J135');
  assert.equal(z.expiry, '7-28');
  assert.ok(z.flags.some((f) => /slash misread/.test(f)));
  const l = parsed.rows.find((r) => /LYSOVIT/.test(r.invoice_name));
  assert.equal(l.batch, '261Q258');
  assert.equal(l.expiry, '10-2');
  assert.ok(l.flags.some((f) => /expiry year clipped/.test(f)),
    'clipped expiry flagged, never a wrong clean year');
});

function buildPdf(objects) {
  let out = Buffer.from('%PDF-1.4\n');
  const offsets = [0];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
  });
  const xrefPos = out.length;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.concat([out, Buffer.from(xref)]);
}
function imagePdf(dict, data) {
  const stream = Buffer.concat([
    Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`), data,
    Buffer.from('\nendstream')]);
  return buildPdf([
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ' +
      '/Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>'),
    stream,
    Buffer.from('<< /Length 30 >>\nstream\nq 595 0 0 842 0 0 cm /Im1 Do Q\nendstream'),
  ]);
}

test('scanned PDF: DCTDecode + FlateDecode extraction, CCITT plain error', async (t) => {
  let sharp;
  try { sharp = require('sharp'); } catch (_) { t.skip('sharp not installed'); return; }
  const zlib = require('node:zlib');
  const jpg = await sharp({
    create: { width: 800, height: 500, channels: 3, background: { r: 255, g: 255, b: 255 } },
  }).jpeg().toBuffer();
  const pdf = imagePdf('/Type /XObject /Subtype /Image /Width 800 /Height 500 ' +
    '/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', jpg);
  assert.equal(ocrEngine.extractPdfText(pdf), '', 'image stream is not a text layer');
  const ex = await ocrEngine.extractPdfImages(pdf);
  assert.equal(ex.images.length, 1);
  assert.equal(ex.images[0].filter, 'DCTDecode');
  assert.deepEqual([ex.images[0].width, ex.images[0].height], [800, 500]);
  assert.equal(ex.images[0].buffer[0], 0xff);
  assert.equal(ex.images[0].buffer[1], 0xd8);

  // FlateDecode raw RGB with PNG predictor rows.
  const W = 800; const H = 500;
  const rows = [];
  for (let y = 0; y < H; y++) {
    rows.push(Buffer.concat([Buffer.from([0]), Buffer.alloc(W * 3, 255)]));
  }
  const pdf2 = imagePdf('/Type /XObject /Subtype /Image /Width 800 /Height 500 ' +
    '/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode ' +
    '/DecodeParms << /Predictor 15 /Columns 800 /Colors 3 /BitsPerComponent 8 >>',
    zlib.deflateSync(Buffer.concat(rows)));
  const ex2 = await ocrEngine.extractPdfImages(pdf2);
  assert.equal(ex2.images[0].filter, 'FlateDecode');
  const meta2 = await sharp(ex2.images[0].buffer).metadata();
  assert.deepEqual([meta2.width, meta2.height], [800, 500]);

  // CCITTFax / JPX: plain 422, never silent empty rows.
  for (const filter of ['CCITTFaxDecode', 'JPXDecode']) {
    const bad = imagePdf(`/Type /XObject /Subtype /Image /Width 1700 /Height 2200 ` +
      `/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /${filter}`,
      Buffer.alloc(1000, 7));
    await assert.rejects(ocrEngine.extractPdfImages(bad),
      (e) => e.status === 422 && e.message.includes(filter) &&
        /send a photo/.test(e.message));
  }
  const route = fs.readFileSync(path.join(REPO, 'server/src/routes/purchaseOcr.js'), 'utf8');
  assert.match(route, /extractPdfImages/, 'route OCRs scanned PDF page images');
  assert.doesNotMatch(route, /Scanned PDF not supported yet/);
  assert.doesNotMatch(route, /detMax: 1600[\s\S]*detMax: 2048/,
    'route no longer double-OCRs Premier pages');
});

// ---- Phase 3: templates, correction learning, match index speed ----
const { buildProductIndex } = require('../src/services/purchaseOcr/productMatch');
const learning = require('../src/services/purchaseOcr/learning');

test('match index: same decisions as full scan, fuzzy misread included', () => {
  const words = ['PANADOL', 'BRUFEN', 'MUCAINE', 'NILSTAT', 'SKILAX', 'ZENITH',
    'PROFLOX', 'LYSOVIT', 'ENSURE', 'FERFER', 'COLGATE', 'CREAM'];
  const prods = Array.from({ length: 5000 }, (_, i) => ({
    id: i + 1, name: `${words[i % words.length]} ${100 + (i % 900)}MG TABLET`,
    brand: 'B' + (i % 50), pack_size: 10, pack_purchase_price: 100 + (i % 500),
  }));
  prods.push({ id: 99999, name: 'PANADOL 500MG TAB', brand: 'GSK', pack_size: 100, pack_purchase_price: 250 });
  prods.push({ id: 99998, name: 'ZENITH TABLET 0.5MG', brand: 'FEROZSONS', pack_size: 30, pack_purchase_price: 178.5 });
  const idx = buildProductIndex(prods);
  for (const name of ['PANADOL REGULAR 500MG TABLET', 'ZENTH 0.50MG TABLETS 30S',
    'MUCAINE SUSP 150ML', 'ZZQQ UNKNOWN 999MG']) {
    const slow = matchLine({ name, rate: 250 }, prods, new Map(), 41);
    const fast = matchLine({ name, rate: 250 }, idx, new Map(), 41);
    assert.equal(fast.status, slow.status, name);
    assert.equal(fast.product && fast.product.id, slow.product && slow.product.id, name);
    if (slow.status !== 'none') {
      assert.ok(Math.abs(fast.confidence - slow.confidence) < 0.001, name);
    }
  }
  // Alias through the index still exact + supplier-isolated.
  const aliases = new Map();
  learnAlias(aliases, 41, 'PANADOL REGULAR 500MG TABLET', 99999);
  assert.equal(matchLine({ name: 'PANADOL REGULAR 500MG TABLET' }, idx, aliases, 41).status, 'alias');
  assert.notEqual(matchLine({ name: 'PANADOL REGULAR 500MG TABLET' }, idx, aliases, 7).status, 'alias');
});

test('learning: template profile from confirmed Premier-style review', () => {
  const rows = [
    { invoice_name: 'A', mrp: 100, tp: 90, qty: 1, bonus: 0, batch: 'B1', expiry: '1-28', amount: 90, gst: 10, add_gst: 0, adv: 0.5, net: 100 },
    { invoice_name: 'B', mrp: 0, tp: 50, qty: 2, bonus: 1, batch: 'B2', expiry: '2-28', amount: 100, gst: 0, add_gst: 4, adv: 0.52, net: 104 },
  ];
  const p = learning.templateProfile({ format: 'premier', invoice: { advance_tax: 1.02 }, rows });
  assert.equal(p.format, 'premier');
  assert.equal(p.has_gst, true);
  assert.equal(p.has_add_gst, true);
  assert.equal(p.has_advance_tax, true);
  assert.equal(p.advance_tax_rate, 0.005); // 1.02 / 204 net
  assert.ok(p.columns.includes('batch') && p.columns.includes('adv'));
  const ch = learning.templateProfile({
    format: 'ch', invoice: {},
    rows: [{ invoice_name: 'X', tp: 10, qty: 1, amount: 10, net: 10 }],
  });
  assert.equal(ch.has_advance_tax, false);
  assert.equal(ch.advance_tax_rate, null);
  assert.equal(learning.supplierNameKey('Premier Sales (Private) Limited'), 'PREMIER SALES');
});

test('learning: corrections diff, stable name applies, money only hints', () => {
  const diffs = learning.diffCorrections(
    { invoice_name: 'ZENTH 0.50MG TABLETS 30S', qty: 1, tp: 178.5, product_id: 5 },
    { invoice_name: 'ZENITH 0.50MG TABLETS 30S', qty: 4, tp: 178.5, product_id: 5 });
  assert.deepEqual(diffs.map((d) => d.field).sort(), ['invoice_name', 'qty']);
  const corrections = [
    { normalized: normalizeName('ZENTH 0.50MG TABLETS 30S').raw, field: 'invoice_name',
      scanned_value: 'ZENTH 0.50MG TABLETS 30S', corrected_value: 'ZENITH 0.50MG TABLETS 30S', times_seen: 2 },
    { normalized: normalizeName('ZENTH 0.50MG TABLETS 30S').raw, field: 'qty',
      scanned_value: '1', corrected_value: '4', times_seen: 1 },
  ];
  const out = learning.applyCorrections(
    [{ invoice_name: 'ZENTH 0.50MG TABLETS 30S', qty: 1, flags: [] }], corrections);
  assert.equal(out.applied, 1);
  assert.equal(out.hints, 1);
  assert.equal(out.rows[0].invoice_name, 'ZENITH 0.50MG TABLETS 30S');
  assert.equal(out.rows[0].qty, 1, 'money/qty correction NEVER auto-applied');
  assert.ok(out.rows[0].flags.some((f) => /learned correction/.test(f)));
  assert.ok(out.rows[0].flags.some((f) => /corrected qty .* before/.test(f)));
});

test('phase3 wiring: learn/warmup routes, duplicate exists+severity, schema', () => {
  const route = fs.readFileSync(path.join(REPO, 'server/src/routes/purchaseOcr.js'), 'utf8');
  assert.match(route, /router\.post\('\/learn'/);
  assert.match(route, /router\.post\('\/warmup'/);
  assert.match(route, /Sequential pages/, 'pages OCR sequentially, no thread thrash');
  const review = fs.readFileSync(path.join(REPO, 'server/src/services/purchaseOcr/review.js'), 'utf8');
  assert.match(review, /exists: true/);
  assert.match(review, /severity/);
  assert.match(review, /preselected/);
  assert.match(review, /buildProductIndex\(products\)/);
  assert.match(review, /learnFromReview/);
  for (const f of ['server/schema.sql', 'server/schema.sqlite.sql',
    'server/migrations/2026-12-23-purchase-ocr-learning.sql',
    'server/migrations-sqlite/2026-12-23-purchase-ocr-learning.sql']) {
    const sql = fs.readFileSync(path.join(REPO, f), 'utf8');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS ocr_supplier_templates/, f);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS ocr_corrections/, f);
  }
});

const capture = require('../src/services/purchaseOcr/captureSessions');
const { capturePageHtml } = require('../src/services/purchaseOcr/capturePage');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

test('capture: LAN IP picks private 192.168 first, never public', () => {
  const ifaces = {
    eth0: [{ family: 'IPv4', internal: false, address: '203.0.113.9' }],
    wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.20' }],
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
  };
  assert.equal(capture.pickLanIp(ifaces), '192.168.1.20');
  assert.deepEqual(capture.lanAddresses(ifaces).map((a) => a.ip), ['192.168.1.20']);
});

test('capture: token+code, approval gate, multi-page, one phone', () => {
  const { session, token, url } = capture.createSession({ userId: 1, port: 3001 });
  assert.match(token, /^[a-f0-9]{32}$/);
  assert.match(session.code, /^\d{6}$/);
  if (url) assert.match(url, /\/api\/purchase-ocr\/capture\/[a-f0-9]{32}$/);
  assert.equal(capture.getByToken(token).id, session.id);
  assert.equal(capture.getByToken('deadbeef'.repeat(4)), null);
  // Upload before connect/approve is refused.
  assert.equal(capture.addPage(session, 'phone1', { buffer: JPEG }).ok, false);
  assert.equal(capture.phoneConnect(session, 'phone1').ok, true);
  assert.equal(session.status, 'phone_connected');
  assert.equal(capture.phoneConnect(session, 'phone2').ok, false, 'second phone refused');
  assert.equal(capture.addPage(session, 'phone1', { buffer: JPEG }).ok, false, 'not approved yet');
  assert.equal(capture.approve(session).ok, true);
  assert.equal(capture.addPage(session, 'phone2', { buffer: JPEG }).ok, false, 'wrong phone');
  assert.equal(capture.addPage(session, 'phone1', { name: 'p1.jpg', buffer: JPEG }).pages_received, 1);
  assert.equal(capture.addPage(session, 'phone1', { name: 'p2.jpg', buffer: JPEG }).pages_received, 2);
  assert.equal(capture.addPage(session, 'phone1', { buffer: Buffer.from('not an image') }).ok, false);
  capture.cancel(session);
  assert.equal(capture.getByToken(token), null, 'cancel kills token');
});

test('capture: expiry kills token and pages', () => {
  const t0 = Date.now();
  const { session, token } = capture.createSession({ now: t0 });
  capture.phoneConnect(session, 'p');
  capture.approve(session);
  capture.addPage(session, 'p', { buffer: JPEG });
  assert.equal(capture.getByToken(token, t0 + capture.SESSION_TTL_MS + 1000), null);
  assert.equal(session.status, 'expired');
  assert.equal(session.pages.length, 0);
});

test('capture: phone page uses native camera input, shows code', () => {
  const html = capturePageHtml({ code: '123456' });
  assert.match(html, /capture="environment"/);
  assert.match(html, /accept="image\/\*"/);
  assert.match(html, /123456/);
  assert.doesNotMatch(html, /https?:\/\//, 'no external assets');
  assert.match(html, /Send Invoice Photo/);
  assert.doesNotMatch(html, /bhejein|chunein|karein|ho gaya|mil gaya|intezar|dabayein|Photo lein|Bhej dein/);
});

test('capture wiring: public token routes before auth, desktop session routes', () => {
  const route = fs.readFileSync(path.join(REPO, 'server/src/routes/purchaseOcr.js'), 'utf8');
  const pub = route.indexOf("router.get('/capture/:token'");
  const auth = route.indexOf('router.use(authMiddleware)');
  assert.ok(pub > 0 && auth > pub, 'phone routes token-gated before login auth');
  assert.match(route, /router\.post\('\/capture-session'/);
  assert.match(route, /capture-session\/:id\/approve/);
  assert.match(route, /scanFiles\(pages/, 'phone pages reuse scan core');
  const panel = fs.readFileSync(path.join(REPO, 'resources/js/components/PurchaseOcrPanel.jsx'), 'utf8');
  assert.match(panel, /Scan with Phone/);
  assert.match(panel, /qr_data_url/);
  // Phone Upload hub (2026-12-27) superseded the one-time capture QR
  // in this panel: pages land in Upload Inbox for approval there, and
  // pairing is QR + 6-digit code + desktop "Approve phone" (one time).
  // The old "Codes Match — Approve" button is gone by design; assert
  // the real approve steps instead (pairing approve itself is proven
  // end-to-end in phone-upload.test.mjs).
  assert.match(panel, /Connected phone sends invoice pages to Upload Inbox\. Approve there/);
  const phoneUpload = fs.readFileSync(
    path.join(REPO, 'resources/js/pages/PhoneUpload/PhoneUpload.jsx'), 'utf8');
  assert.match(phoneUpload, /Type the 6-digit code on the phone/);
  assert.match(phoneUpload, /Approve the phone here\. One time only\./);
  assert.match(phoneUpload, /Approve phone/);
  assert.match(phoneUpload, /\/api\/phone-upload\/pairing\/\$\{p\.id\}\/approve/);
  const inbox = fs.readFileSync(
    path.join(REPO, 'resources/js/pages/PhoneUpload/UploadInbox.jsx'), 'utf8');
  assert.match(inbox, /Approve & read/);
});

// iPhone Safari HTTPS-Only refuses plain http://<LAN-IP> QR codes, so
// capture is HTTPS with a local CA + leaf (Apple rules: IP SAN,
// serverAuth EKU, SHA-256, <=825 days). CA stable across DHCP IP
// changes; only the leaf is reissued.
test('capture HTTPS: local CA + leaf follow Apple rules, CA stable on IP change', async () => {
  const os = await import('node:os');
  const crypto = await import('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karobar-capture-ca-'));
  const prev = process.env.KAROBAR_IDENTITY_DIR;
  process.env.KAROBAR_IDENTITY_DIR = dir;
  try {
    const identity = require('../src/services/serverIdentity');
    identity._resetCaptureCertCache();
    const certs = identity.ensureCaptureCertificates(['192.168.0.100']);
    const leaf = new crypto.X509Certificate(certs.leafCertPem);
    const ca = new crypto.X509Certificate(certs.caCertPem);
    assert.equal(ca.ca, true);
    assert.match(leaf.subjectAltName, /IP Address:192\.168\.0\.100/);
    assert.match(leaf.subjectAltName, /DNS:karobar\.local/);
    assert.equal(leaf.checkIssued(ca), true);
    assert.equal(leaf.verify(ca.publicKey), true);
    const days = (new Date(leaf.validTo) - new Date(leaf.validFrom)) / 86400000;
    assert.ok(days <= 825, `leaf validity ${days} days`);
    // IP change: same CA (trusted phone stays trusted), new leaf.
    identity._resetCaptureCertCache();
    const certs2 = identity.ensureCaptureCertificates(['192.168.0.101']);
    assert.equal(certs2.caFingerprint, certs.caFingerprint);
    assert.notEqual(certs2.leafFingerprint, certs.leafFingerprint);
    assert.match(new crypto.X509Certificate(certs2.leafCertPem).subjectAltName,
      /IP Address:192\.168\.0\.101/);
    // QR URL is HTTPS by default.
    const { url } = capture.createSession({ port: 3444 });
    if (url) assert.match(url, /^https:\/\//);
  } finally {
    if (prev === undefined) delete process.env.KAROBAR_IDENTITY_DIR;
    else process.env.KAROBAR_IDENTITY_DIR = prev;
    require('../src/services/serverIdentity')._resetCaptureCertCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('capture HTTPS: listener serves with CA-verified TLS, setup routes wired', async () => {
  const os = await import('node:os');
  const https = await import('node:https');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karobar-capture-https-'));
  const prev = process.env.KAROBAR_IDENTITY_DIR;
  process.env.KAROBAR_IDENTITY_DIR = dir;
  const captureHttps = require('../src/services/purchaseOcr/captureHttps');
  try {
    require('../src/services/serverIdentity')._resetCaptureCertCache();
    const out = await captureHttps.ensureCaptureHttps(
      (req, res) => { res.end('capture-ok'); }, ['127.0.0.1'], { port: 0 });
    assert.equal(out.listening, true);
    const body = await new Promise((resolve, reject) => {
      https.get({
        host: '127.0.0.1', port: out.port, path: '/',
        ca: out.certs.caCertPem, servername: '127.0.0.1',
      }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve(data));
      }).on('error', reject);
    });
    assert.equal(body, 'capture-ok');
  } finally {
    await captureHttps.stopCaptureHttps();
    if (prev === undefined) delete process.env.KAROBAR_IDENTITY_DIR;
    else process.env.KAROBAR_IDENTITY_DIR = prev;
    require('../src/services/serverIdentity')._resetCaptureCertCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const route = fs.readFileSync(path.join(REPO, 'server/src/routes/purchaseOcr.js'), 'utf8');
  assert.match(route, /ensureCaptureListener/);
  assert.match(route, /capture-setup-info/);
  assert.match(route, /capture-ca\.mobileconfig/);
  assert.match(route, /com\.apple\.security\.root/);
  assert.match(route, /capturePhoneApp/, 'HTTPS listener serves capture routes only');
  const panel = fs.readFileSync(path.join(REPO, 'resources/js/components/PurchaseOcrPanel.jsx'), 'utf8');
  assert.match(panel, /This Connection Is Not Private/);
  assert.match(panel, /Phone Setup \(One Time\)/);
  const { captureSetupHtml } = require('../src/services/purchaseOcr/capturePage');
  const setup = captureSetupHtml({ caName: 'Karobar Capture CA', caFingerprint: 'AA:BB' });
  assert.match(setup, /Certificate Trust Settings/);
  assert.match(setup, /Profile Downloaded/);
  assert.doesNotMatch(setup, /bhejein|chunein|karein|Photo lein|Bhej dein/);
});

test('onnxruntime pinned to last darwin/x64 release (Intel Mac OCR)', () => {
  // onnxruntime-node >=1.24 ships NO darwin/x64 binding: Intel Macs
  // (Malik's Mac, 2026-12-23) fail with "Cannot find module
  // '../bin/napi-v6/darwin/x64/onnxruntime_binding.node'". 1.23.2 is
  // the last release with darwin/x64 and runs the PP-OCR models with
  // identical output. Exact pin — a caret would resolve past it.
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['onnxruntime-node'], '1.23.2');
  const lock = JSON.parse(fs.readFileSync(path.join(REPO, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['node_modules/onnxruntime-node'].version, '1.23.2');
  assert.equal(lock.packages['node_modules/onnxruntime-common'].version, '1.23.2');
  // Prune must keep BOTH mac archs (electron-builder packs arm64+x64
  // from one node_modules) and must not delete the only dylib
  // 1.23.2 ships (libonnxruntime.1.23.2.dylib, no .1 duplicate).
  const prune = fs.readFileSync(path.join(REPO, 'scripts/prune-onnxruntime.mjs'), 'utf8');
  assert.match(prune, /\['arm64', 'x64'\]/);
  assert.match(prune, /files\.includes\('libonnxruntime\.1\.dylib'\)/);
  assert.match(prune, /libonnxruntime_providers_cuda\.so/);
});

// Al Aziz invoice 0631312 (2026-12-24): phone-sent photo arrived
// sideways (canvas conversion stripped EXIF orientation), OCR
// parsed 0 rows "page layout not recognised" although the photo
// was readable. Upright the same photo parses 12 rows. Both ends
// fixed: phone asks for orientation-corrected bitmap; server
// retries quarter-turns on a 0-row page.
test('orientation: phone conversion keeps EXIF, server retries rotations', async () => {
  const html = capturePageHtml({ code: '123456' });
  assert.match(html, /createImageBitmap\(file, \{imageOrientation:'from-image'\}\)/);
  assert.match(html, /3200 \/ Math\.max\(w, h\)/);
  const route = fs.readFileSync(path.join(REPO, 'server/src/routes/purchaseOcr.js'), 'utf8');
  assert.match(route, /ocrPageWithOrientation/);
  assert.match(route, /\[90, -90, 180\]/);
  assert.match(route, /rotated automatically/);
  // rotateImage really quarter-turns (and applies EXIF first).
  const sharp = require('sharp');
  const png = await sharp({
    create: { width: 40, height: 20, channels: 3, background: { r: 255, g: 255, b: 255 } },
  }).png().toBuffer();
  const { rotateImage } = require('../src/services/purchaseOcr/ocrEngine');
  const meta = await sharp(await rotateImage(png, 90)).metadata();
  assert.equal(meta.width, 20);
  assert.equal(meta.height, 40);
});

// Al Aziz 0631312 rigorous check (Malik, 2026-12-24): first live run
// missed batches/expiries and read Extor 5/80 qty 4 as 1, Gravinate
// qty 3 as 4. Root causes: qty cells centre nearer Bonus header
// centre than Quantity (right-edge assignment fixes), duplicate/
// merged name boxes stealing cells (Total Items row-count selection),
// expiry 2028 glyph reading 202E/2025/2026, tick fragments as qty.
test('parser: Al Aziz 0631312 qty/batch/expiry rigorous', () => {
  const lines = JSON.parse(fs.readFileSync(
    path.join(__dirname, 'fixtures', 'purchase-ocr', 'al-aziz-0631312.ocr.json'), 'utf8')).lines;
  const parsed = parseInvoicePages([lines]);
  assert.equal(parsed.invoice.number, '0631312');
  assert.equal(parsed.invoice.total, 7895);
  assert.equal(parsed.rows.length, 11);
  assert.equal(parsed.rows.reduce((s, r) => s + r.qty, 0), 20);
  const byName = Object.fromEntries(parsed.rows.map((r) => [r.invoice_name, r]));
  assert.equal(byName['EXTOR 5/80 TABLETS 14S'].qty, 4);
  assert.equal(byName["GRAVINATE 12.5MG LIQUID 60ml''s (PAK)"].qty, 3);
  assert.ok(parsed.rows.every((r) => r.batch && r.expiry), 'every batch+expiry present');
  assert.ok(parsed.rows.every((r) => r.bonus === 0), 'bonus dash never qty leak');
  assert.ok(parsed.rows.every((r) =>
    Math.abs(r.qty * r.tp - r.amount) <= 1.5), 'qty*tp=amount every row');
  assert.equal(parsed.totals.amount, 7855.68);
  // Second-pass crop merge is wired in the scan route.
  const route = fs.readFileSync(path.join(REPO, 'server/src/routes/purchaseOcr.js'), 'utf8');
  assert.match(route, /cropTableRegion/);
  assert.match(route, /Enlarged second read/);
});

// Sameel Sulaiman 0118866 (Malik live scan 2026-12-24): two-line
// header "Batch No. / Expiry Date" leaked the word "Date" as row 1's
// batch and zip-order assignment shifted every batch/expiry one row
// down (Gaviscon AAH80 9-28 landed on Colofac). Row anchoring is by
// y-position only now; header words are never cells.
test('parser: Sameel 0118866 batch/expiry never shift rows', () => {
  const lines = JSON.parse(fs.readFileSync(
    path.join(__dirname, 'fixtures', 'purchase-ocr', 'sameel-0118866.ocr.json'), 'utf8')).lines;
  const expected = [
    ['AAH80', '9-28', 6], ['262621', '8-29', 1], ['922365XV', '9-28', 1],
    ['922249XV', '8-28', 1], ['016P107', '10-28', 2], ['006P008', '10-28', 1],
    ['013P013', '8-28', 2], ['031P024', '9-28', 1], ['281P146', '8-28', 2],
    ['037P066', '8-29', 1], ['038P022', '7-28', 1], ['085P010', '6-28', 1],
    ['108P008', '7-28', 1], ['110P002', '1-28', 2], ['121P011', '8-28', 1],
    ['125P001', '5-28', 1], ['292P024', '9-28', 2], ['175P117', '8-28', 1],
    ['202P006', '8-28', 1], ['244P149', '10-27', 1],
  ];
  for (const variant of [lines, [...lines,
    { x: 427, y: 470, x1: 472, y1: 490, text: 'Date', conf: 1 },
    { x: 361, y: 462, x1: 408, y1: 480, text: 'ZZZ999', conf: 1 }]]) {
    const parsed = parseInvoicePages([variant]);
    assert.equal(parsed.rows.length, 20);
    assert.equal(parsed.rows.reduce((s, r) => s + r.qty, 0), 30);
    assert.equal(parsed.totals.amount, 10218.09);
    parsed.rows.forEach((r, i) => {
      assert.equal(r.batch, expected[i][0], `row ${i + 1} batch`);
      assert.equal(r.expiry, expected[i][1], `row ${i + 1} expiry`);
      assert.equal(r.qty, expected[i][2], `row ${i + 1} qty`);
    });
    assert.match(parsed.rows[0].invoice_name, /Gaviscon/);
    assert.match(parsed.rows[4].invoice_name, /2Sum/);
  }
});

// 2026-12-24: 2 phone photos, OCR took ~5 min, desktop said
// "Phone capture ended" while phone said Done. Session must never
// expire once Send is pressed; result kept for poll; activity
// extends the join/upload window.
test('capture: OCR session never expires mid-read, result retained', () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
  const t0 = Date.now();
  const { session, token } = capture.createSession({ userId: 1, port: 3444, now: t0 });
  capture.phoneConnect(session, 'phone1');
  capture.approve(session);
  capture.addPage(session, 'phone1', { name: 'p1.jpg', buffer: JPEG });
  capture.addPage(session, 'phone1', { name: 'p2.jpg', buffer: JPEG });
  capture.beginOcr(session, t0 + 4 * 60 * 1000);
  // 20 minutes later (well past 5-min TTL) still reading, not expired:
  const later = t0 + 20 * 60 * 1000;
  assert.equal(capture.getById(session.id, later).status, 'ocr');
  assert.equal(capture.getByToken(token, later).id, session.id);
  assert.equal(capture.publicStatus(session).pages_total, 2);
  capture.finishOcr(session, { result: { rows: [] } }, later);
  assert.equal(capture.getById(session.id, later + 10 * 60 * 1000).status, 'done');
  assert.equal(capture.getById(session.id, later + 31 * 60 * 1000), null);
});

// Two separate Health Linkers invoices uploaded together must not
// merge: A88253 total 2206 (6 items) + A71053 total 1482 (3 items).
test('parser: separate invoices together are split with warning, never merged', () => {
  const page = (num, total, names) => [
    { x: 10, y: 10, x1: 300, y1: 30, text: 'HEALTH LINKERS', conf: 1 },
    { x: 10, y: 40, x1: 300, y1: 60, text: `Invoice No: ${num}`, conf: 1 },
    ...names.map((n, i) => ({ x: 10, y: 100 + i * 30, x1: 600, y1: 120 + i * 30,
      text: `${i + 1} ${n} B${i} 01/01/2028 1 100 100`, conf: 1 })),
    { x: 10, y: 500, x1: 300, y1: 520, text: `Net Payable ${total}`, conf: 1 },
  ];
  const a = page('A88253', 2206, ['PANADOL TAB', 'BRUFEN TAB', 'FLAGYL TAB', 'AUGMENTIN TAB', 'CALPOL SYP', 'ARINAC TAB']);
  const b = page('A71053', 1482, ['DISPRIN TAB', 'GAVISCON SYP', 'COLOFAC TAB']);
  const parsed = parseInvoicePages([a, b]);
  assert.deepEqual(parsed.separate_invoices, ['A88253', 'A71053']);
  assert.match(parsed.warnings[0], /separate invoices.*A88253.*A71053.*only invoice A88253/);
  assert.equal(parsed.invoice.number, 'A88253');
  assert.ok(!parsed.rows.some((r) => /DISPRIN|GAVISCON|COLOFAC/.test(r.invoice_name)),
    'second invoice rows must not merge into first');
});

// Noor Enterprises 0208794: manufacturer group headings + subtotal
// rows between items; software picked only first group (2 of 6).
test('parser: Noor 0208794 grouped manufacturer rows all 6 exact', () => {
  const lines = JSON.parse(fs.readFileSync(
    path.join(__dirname, 'fixtures', 'purchase-ocr', 'noor-0208794.ocr.json'), 'utf8')).lines;
  const p = parseInvoicePages([lines]);
  assert.equal(p.rows.length, 6);
  assert.deepEqual(p.rows.map((r) => [r.batch, r.expiry, r.qty, r.tp, r.net]), [
    ['F7605', '10-29', 6, 85, 512.55], ['F7264', '9-28', 1, 323.02, 324.64],
    ['TA4785', '7-28', 1, 1020, 1025.1], ['2329', '8-29', 2, 465.96, 936.58],
    ['627', '7-28', 1, 229.5, 230.65], ['26K102', '9-29', 1, 977.5, 982.39],
  ]);
  assert.equal(p.totals.net, 4011.91);
  assert.equal(p.invoice.number, '0208794');
  assert.equal(p.invoice.total, 4012);
});

// Health Linkers A88253/A71053: lone "Product" header, Qty first,
// two-line Net Amount / S.Tax / Net Value headers, no expiry column.
// Layout was not recognised at all (0 rows) before 2026-12-24.
test('parser: Health Linkers A88253 all 6 exact, GST/Add split', () => {
  const lines = JSON.parse(fs.readFileSync(
    path.join(__dirname, 'fixtures', 'purchase-ocr', 'health-linkers-a88253.ocr.json'), 'utf8')).lines;
  const p = parseInvoicePages([lines]);
  assert.equal(p.supplier_name, 'HEALTH LINKERS');
  assert.equal(p.invoice.number, 'A88253');
  assert.equal(p.invoice.date, '2026-12-23');
  assert.equal(p.rows.length, 6);
  assert.deepEqual(p.rows.map((r) => [r.qty, r.tp, r.amount, r.batch, r.gst, r.add_gst, r.net]), [
    [2, 255, 510, '24006', 0, 0, 510],
    [1, 522.75, 522.75, '5068', 94.1, 20.91, 637.76],
    [1, 306, 306, '461', 0, 0, 306],
    [2, 113.65, 227.3, '551', 0, 0, 227.3],
    [1, 382.5, 382.5, 'LD-2603090', 0, 0, 382.5],
    [1, 131.75, 131.75, '274', 0, 0, 131.75],
  ]);
  assert.equal(p.totals.amount, 2080.3);
  assert.equal(p.invoice.total, 2206);
  assert.equal(p.invoice.advance_tax, 10.98);
  assert.ok(p.rows.every((r) => r.flags.some((f) => /expiry not printed/.test(f))));
});

test('parser: Health Linkers A71053 all 3 exact, short batch kept', () => {
  const lines = JSON.parse(fs.readFileSync(
    path.join(__dirname, 'fixtures', 'purchase-ocr', 'health-linkers-a71053.ocr.json'), 'utf8')).lines;
  const p = parseInvoicePages([lines]);
  assert.equal(p.invoice.number, 'A71053');
  assert.equal(p.rows.length, 3);
  assert.deepEqual(p.rows.map((r) => [r.qty, r.tp, r.amount, r.batch, r.net]), [
    [1, 553.35, 553.35, '1439', 553.35],
    [1, 309.4, 309.4, '88', 309.4],
    [2, 306, 612, 'B0596', 612],
  ]);
  assert.equal(p.totals.amount, 1474.75);
  assert.equal(p.invoice.total, 1482);
  assert.equal(p.invoice.advance_tax, 7.37);
});

// Multi-page capacity (2026-12-24): 30-50 page invoices must fit.
// Desktop uses async scan-jobs (per-page upload + progress), phone
// capture and PDF extraction share the same 60-page ceiling.
test('multi-page: 60-page ceiling everywhere, scan-jobs present', () => {
  const capture = require('../src/services/purchaseOcr/captureSessions.js');
  assert.equal(capture.MAX_PAGES, 60);
  const route = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'routes', 'purchaseOcr.js'), 'utf8');
  assert.match(route, /Maximum 60 pages per scan/);
  assert.match(route, /maxImages: 60/);
  assert.match(route, /\/scan-jobs\/:id\/pages/);
  assert.match(route, /200 \* 1024 \* 1024/);
  assert.doesNotMatch(route, /Maximum 6 pages/);
});

// Hafiz Medicine 339974 (2026-12-24): E/Date header with ISO
// YYYY-MM-DD expiries were not picked at all; SHINE-D printed twice
// (qty 10 + 20, same batch 26J029) was dropped as a duplicate.
// Same product + same batch = one row, quantities added; a different
// batch would stay separate. 9 printed rows -> 8, total 4428
// (gross 8726.36 - printed Adjustment 4320 + advance tax 22.04).
test('parser: Hafiz 339974 ISO E/Date expiry, same-batch merge, total 4428', () => {
  const lines = JSON.parse(fs.readFileSync(
    path.join(__dirname, 'fixtures', 'purchase-ocr', 'hafiz-339974.ocr.json'), 'utf8')).lines;
  const p = parseInvoicePages([lines]);
  assert.equal(p.supplier_name, 'Hafiz Medicine Company');
  assert.equal(p.invoice.number, '339974');
  assert.equal(p.invoice.date, '2026-12-23');
  assert.equal(p.invoice.total, 4428);
  assert.equal(p.invoice.advance_tax, 22.04);
  assert.equal(p.rows.length, 8);
  assert.deepEqual(p.rows.map((r) => [r.qty, r.batch, r.expiry, r.tp, r.amount]), [
    [1, '3855', '5-29', 707.62, 707.62],
    [30, '26J029', '8-28', 170, 5100],
    [1, '054139', '7-28', 391, 391],
    [3, 'PD0126', '2-28', 340, 1020],
    [2, '061525', '10-28', 257.13, 514.26],
    [2, '951', '11-27', 177.99, 355.98],
    [1, '154', '3-29', 106.25, 106.25],
    [5, '730', '10-31', 106.25, 531.25],
  ]);
  assert.equal(p.totals.amount, 8726.36);
  assert.ok(p.rows[1].flags.some((f) => /same batch printed twice/.test(f)));
});

// Special deal prices (Malik 2026-12-24, Hafiz 339974): unnamed deal
// column prints SHINE-D 51.00 (Rate 170.00), PD-CRAN 90.00 (340.00),
// CESTONIL bonus "1" (2+1). Pick = closest to saved price (SHINE D3
// saved 50, CRAN PD saved 90) and/or printed Adjustment 4320 exact:
// 30x(170-51) + 3x(340-90) = 4320. Gross 8726.36 -> 4406.36.
test('special prices: Hafiz 51/90 picked, Cestonil bonus 1, Adjustment reconciles', () => {
  const { applySpecialPrices } = require('../src/services/purchaseOcr/specialPrices');
  const lines = loadLines('hafiz-339974.ocr.json');
  const p = parseInvoicePages([lines]);
  assert.equal(p.invoice.adjustment, 4320);
  assert.deepEqual(p.rows[1].special_prices, [51]);
  assert.deepEqual(p.rows[3].special_prices, [90]);
  assert.deepEqual(p.rows[4].bonus_candidates, [1]);
  const saved = {
    'SHINE-D INJ': { pack_size: 1, pack_purchase_price: 50, avg_price: 50 },
    'PD-CRAN SACHET': { pack_size: 10, pack_purchase_price: 90, avg_price: 9 },
    'CESTONIL PLUS 120ML SYP': { pack_size: 1, pack_purchase_price: 257, avg_price: 171.33 },
  };
  const entries = p.rows.map((row) => ({ row: { ...row, flags: [...row.flags] },
    product: saved[row.invoice_name] || null }));
  const res = applySpecialPrices(entries, p.invoice.adjustment);
  assert.equal(res.appliedSaving, 4320);
  const shine = entries[1].row; const pd = entries[3].row; const cest = entries[4].row;
  assert.equal(shine.tp, 51); assert.equal(shine.amount, 1530); assert.equal(shine.net, 1530);
  assert.equal(shine.printed_tp, 170);
  assert.equal(pd.tp, 90); assert.equal(pd.amount, 270);
  assert.equal(cest.bonus, 1); assert.equal(cest.qty, 2);
  assert.ok(shine.flags.some((f) => /special price 51\.00 picked/.test(f)));
  assert.ok(cest.flags.some((f) => /bonus 1 picked/.test(f)));
  const gross = entries.reduce((s, e) => s + e.row.amount, 0);
  assert.equal(Math.round(gross * 100) / 100, 4406.36);
});

test('special prices: closest-to-saved picks without Adjustment; far candidate not picked', () => {
  const { applySpecialPrices } = require('../src/services/purchaseOcr/specialPrices');
  const mk = (special, savedPrice) => ({ row: { qty: 10, tp: 170, amount: 1700, net: 1700,
    bonus: 0, special_prices: special, flags: [] },
    product: { pack_size: 1, pack_purchase_price: savedPrice } });
  const a = mk([51], 50);
  applySpecialPrices([a], null);
  assert.equal(a.row.tp, 51); // closest to saved 50, printed 170 far
  const b = mk([51], 165);
  applySpecialPrices([b], null);
  assert.equal(b.row.tp, 170); // saved near printed rate: 51 not picked
  assert.ok(b.row.flags.some((f) => /not picked/.test(f)));
  const c = { row: { qty: 2, tp: 257.13, amount: 514.26, net: 514.26, bonus: 0,
    special_prices: [], bonus_deal: { buy: 2, free: 1 }, flags: [] }, product: null };
  applySpecialPrices([c], null);
  assert.equal(c.row.bonus, 1); // literal 2+1 anywhere on the row
});

// Total intelligence (Malik 2026-12-24): the invoice total itself
// says which prices are correct. Printed rates do not add up to the
// printed total; the special prices do. The combination that makes
// the invoice add up wins — even with no Adjustment line and even
// when the saved product price points at the printed rate.
test('special prices: invoice total alone picks Hafiz 51/90, saved price wrong', () => {
  const { applySpecialPrices } = require('../src/services/purchaseOcr/specialPrices');
  const p = parseInvoicePages([loadLines('hafiz-339974.ocr.json')]);
  // Saved prices deliberately wrong (equal to printed rates): only
  // the printed total 4428 can tell 51/90 are the correct prices.
  const entries = p.rows.map((row) => ({ row: { ...row, flags: [...row.flags] },
    product: { pack_size: 1, pack_purchase_price: row.tp } }));
  const res = applySpecialPrices(entries, {
    invoiceTotal: 4428, advanceTax: 22.04, advInNet: true });
  assert.equal(res.totalMatched, true);
  assert.equal(res.appliedSaving, 4320);
  assert.equal(entries[1].row.tp, 51);
  assert.equal(entries[3].row.tp, 90);
  assert.equal(entries[4].row.bonus, 1);
  const gross = entries.reduce((s, e) => s + e.row.amount, 0);
  assert.equal(Math.round((gross + 22.04) * 100) / 100, 4428.4); // printed total rounds to 4428
  assert.ok(entries[1].row.flags.some((f) =>
    /makes the invoice match printed invoice total 4428/.test(f)));
});

test('special prices: total already matches printed rates — candidate not picked', () => {
  const { applySpecialPrices } = require('../src/services/purchaseOcr/specialPrices');
  const p = parseInvoicePages([loadLines('hafiz-339974.ocr.json')]);
  const saved = { 'SHINE-D INJ': 50, 'PD-CRAN SACHET': 90 };
  const entries = p.rows.map((row) => ({ row: { ...row, flags: [...row.flags] },
    product: { pack_size: 1, pack_purchase_price: saved[row.invoice_name] || row.tp } }));
  // Same invoice but the printed total equals the printed rates:
  // 8726.36 + 22.04. Saved price is close to 51, yet the total says
  // the printed rate is correct, so nothing is picked.
  const res = applySpecialPrices(entries, {
    invoiceTotal: 8748.4, advanceTax: 22.04 });
  assert.equal(res.totalAlreadyMatches, true);
  assert.equal(res.appliedSaving, 0);
  assert.equal(entries[1].row.tp, 170);
  assert.equal(entries[3].row.tp, 340);
  assert.ok(entries[1].row.flags.some((f) => /already matches/.test(f)));
});

test('special prices: combination search — multiple candidates, partial subset, ambiguity', () => {
  const { applySpecialPrices } = require('../src/services/purchaseOcr/specialPrices');
  const mk = (qty, tp, special, savedPrice) => ({
    row: { qty, tp, amount: qty * tp, net: qty * tp, bonus: 0,
      special_prices: special, flags: [] },
    product: savedPrice ? { pack_size: 1, pack_purchase_price: savedPrice } : null });
  // Two candidates per row: only 51 + 90 make the total
  // (30x170 + 3x340 = 6120; total 1800 = 30x51 + 3x90).
  const a = [mk(30, 170, [51, 60]), mk(3, 340, [90, 100])];
  let res = applySpecialPrices(a, { invoiceTotal: 1800 });
  assert.equal(res.totalMatched, true);
  assert.equal(a[0].row.tp, 51); assert.equal(a[1].row.tp, 90);
  // Partial: only the first special is real, second is a decoy
  // (total 30x51 + 3x340 = 2550).
  const b = [mk(30, 170, [51]), mk(3, 340, [90])];
  res = applySpecialPrices(b, { invoiceTotal: 2550 });
  assert.equal(b[0].row.tp, 51); assert.equal(b[1].row.tp, 340);
  // Ambiguous: either row alone saves the required 100 and no saved
  // price breaks the tie — neither is guessed.
  const c = [mk(10, 100, [90]), mk(10, 100, [90])];
  res = applySpecialPrices(c, { invoiceTotal: 1900 });
  assert.equal(res.ambiguous, true);
  assert.equal(c[0].row.tp, 100); assert.equal(c[1].row.tp, 100);
  // Same ambiguity, saved price breaks the tie toward row 1.
  const d = [mk(10, 100, [90], 91), mk(10, 100, [90], 100)];
  res = applySpecialPrices(d, { invoiceTotal: 1900 });
  assert.equal(res.totalMatched, true);
  assert.equal(d[0].row.tp, 90); assert.equal(d[1].row.tp, 100);
  // Printed gross target (no grand total): rows 6120, gross 1800.
  const e = [mk(30, 170, [51]), mk(3, 340, [90])];
  res = applySpecialPrices(e, { printedAmount: 1800 });
  assert.equal(res.totalMatched, true);
  assert.equal(e[0].row.tp, 51); assert.equal(e[1].row.tp, 90);
});

test('special prices: taxed row — GST shrinks with special price to match total', () => {
  const { applySpecialPrices } = require('../src/services/purchaseOcr/specialPrices');
  // Qty 10, printed rate 100, GST 18% = 180, net 1180. Special 80:
  // amount 800, GST 144, net 944 = printed total.
  const entry = { row: { qty: 10, tp: 100, amount: 1000, gst: 180,
    net: 1180, bonus: 0, special_prices: [80], flags: [] }, product: null };
  const res = applySpecialPrices([entry], { invoiceTotal: 944 });
  assert.equal(res.totalMatched, true);
  assert.equal(entry.row.tp, 80);
  assert.equal(entry.row.amount, 800);
  assert.equal(entry.row.net, 944);
});

// Malik 2026-12-24 (10-scenario training set): expiry MM/YY, MM/YYYY
// and Sep-28 were missed, GST% read as rate, plain Amount column not
// captured, plain Bonus column missed, and bare-integer special
// prices at row start/middle/end were not candidates. All are
// general layout classes, proven here on synthetic OCR lines.
test('parser: expiry formats, GST%, plain Amount/Bonus, bare specials start/mid/end', () => {
  const L = (x, y, text, w = 90) => ({ x, y, x1: x + w, y1: y + 30, text, conf: 0.99 });
  const lines = [
    L(700, 40, 'TEST DISTRIBUTOR', 400),
    L(50, 100, 'Invoice No: 9001 Date: 24/12/2026', 600),
    L(185, 175, 'Item Name', 160), L(730, 175, 'Batch', 95),
    L(880, 175, 'Expiry', 105), L(1200, 175, 'Qty', 55),
    L(1290, 175, 'Bonus', 85), L(1420, 175, 'Rate', 70),
    L(1560, 175, 'GST%', 75), L(1680, 175, 'Amount', 120),
    // row 1: special at start (serial glued), expiry MM/YYYY
    L(44, 247, '1 87', 107), L(185, 247, 'ASCARD TABLET 75MG', 330),
    L(730, 247, 'G552', 80), L(880, 247, '09/2028', 115),
    L(1200, 247, '8', 28), L(1420, 247, '150.00', 100),
    L(1560, 247, '18', 33), L(1680, 247, '1,200.00', 125),
    // row 2: special in expiry gap (middle), expiry Sep-28, bonus 1
    L(185, 313, 'CANESTEN VAGINAL TAB', 380), L(730, 313, 'H209', 80),
    L(880, 313, 'Sep-28', 95), L(1075, 313, '100', 60),
    L(1200, 313, '3', 28), L(1290, 313, '1', 28),
    L(1420, 313, '159.00', 100), L(1560, 313, '1', 20),
    L(1680, 313, '477.00', 110),
    // row 3: special at end, expiry MM/YY
    L(185, 379, 'ULCENIL SYRUP 60ML', 340), L(730, 379, 'J731', 80),
    L(880, 379, '03/29', 80), L(1200, 379, '5', 28),
    L(1420, 379, '230.00', 100), L(1680, 379, '1,150.00', 125),
    L(1900, 379, '136', 60),
    L(50, 470, 'Total Items: 3', 300),
    L(1200, 470, 'Net Payable: 2,540', 330),
  ];
  const p = parseInvoicePages([lines]);
  assert.equal(p.rows.length, 3);
  assert.deepEqual(p.rows.map((r) => r.expiry), ['9-28', '9-28', '3-29']);
  assert.deepEqual(p.rows.map((r) => r.special_prices), [[87], [100], [136]]);
  assert.equal(p.rows[0].amount, 1200); // plain Amount captured
  assert.equal(p.rows[0].gst, 216); // GST 18% of amount, not rate 18
  assert.equal(p.rows[0].tp, 150);
  assert.equal(p.rows[1].bonus, 1); // plain Bonus column
  assert.equal(p.rows[1].gst, 4.77);
  assert.equal(p.invoice.total, 2540); // printed total kept as evidence
});


// UDL Distribution cash memo 982523 (2026-12-25): PRODUCTS header,
// bare TP + TP VALUE/MRP VALUE merged header, A.I.TAX column,
// manufacturer subtotal rows, no expiry column. Layout was not
// recognised at all (0 rows) before this.
test('parser: UDL 982523 all 4 exact, A.I. tax, subtotals skipped', () => {
  const lines = JSON.parse(fs.readFileSync(
    path.join(__dirname, 'fixtures', 'purchase-ocr', 'udl-982523.ocr.json'), 'utf8')).lines;
  const p = parseInvoicePages([lines]);
  assert.equal(p.supplier_name, 'UDL DISTRIBUTION (PVT) LTD');
  assert.equal(p.invoice.number, '982523');
  assert.equal(p.invoice.date, '2026-12-24');
  assert.equal(p.rows.length, 4);
  assert.deepEqual(p.rows.map((r) => [r.invoice_name, r.qty, r.batch, r.tp, r.amount, r.adv, r.net]), [
    ['INDERAL TAB 10MG 50S', 2, '268D101', 147.74, 295, 1, 296.96],
    ['TENORMIN TAB 50 MG 21S', 2, '264D023', 389.3, 779, 4, 782.49],
    ['ZESTRIL TAB 10MG 28S', 1, '262E011', 1113.5, 1114, 6, 1119.07],
    ['DEXATOB EAR DROPS 5ML 1S', 2, 'AS-215', 204.37, 409, 2, 410.78],
  ]);
  assert.equal(p.totals.amount, 2597);
  assert.equal(p.totals.net, 2609.3);
  assert.equal(p.invoice.advance_tax, 13);
  assert.equal(p.invoice.adv_in_net, true);
  assert.equal(p.invoice.total, 2609);
  assert.equal(p.totals.printed.rounding, 0.3);
  assert.ok(p.rows.every((r) => r.expiry === null &&
    r.flags.some((f) => /expiry not printed/.test(f))));
});

test('supplier: UDL DISTRIBUTION matches UDL DISTRIBUTORS, not generic distributor', () => {
  const m = matchSupplierTop('UDL DISTRIBUTION (PVT) LTD', [
    { id: 97, name: 'AT PHARMA DISTRIBUTOR' },
    { id: 54, name: 'UDL DISTRIBUTORS' },
  ]);
  assert.equal(m.id, 54);
  assert.equal(m.confidence, 1);
});

// Layout-agnostic fallback (2026-12-25): every shop/supplier format
// differs, so unseen headers, fuzzy OCR header misspellings, column
// reordering and even a missing header must still yield review rows
// from synonym ontology + geometry + qty*rate=amount arithmetic.
test('parser: unseen supplier layouts inferred, never zero rows', () => {
  const L = (x, y, text) => ({ x, y, x1: x + Math.max(30, text.length * 9), y1: y + 18, text, conf: 0.95 });
  const build = (headers, rows, total) => {
    const lines = [L(40, 40, 'ABC TRADING COMPANY'), L(700, 40, 'Bill No: 778899'), L(700, 70, 'Date: 24-12-2026')];
    headers.forEach((h, i) => lines.push(L(40 + i * 150, 140, h)));
    rows.forEach((r, ri) => r.forEach((c, i) => lines.push(L(40 + i * 150, 180 + ri * 36, String(c)))));
    lines.push(L(700, 180 + rows.length * 36 + 30, `Net Payable: ${total}`));
    return parseInvoicePages([lines]);
  };
  // Synonym headers: Medicine/Lot/Exp Date/Units/Trade Price/Retail/VAT
  let p = build(['Medicine', 'Lot', 'Exp Date', 'Units', 'Trade Price', 'Retail', 'Line Total', 'VAT'], [
    ['PANADOL 500MG TAB', 'B123', '09/28', 10, '100.00', '150.00', '1000.00', '170.00'],
    ['BRUFEN 400MG TAB', 'C456', '10/28', 5, '200.00', '260.00', '1000.00', '170.00'],
  ], 2340);
  assert.equal(p.format, 'inferred');
  assert.deepEqual(p.rows.map((r) => [r.qty, r.tp, r.amount, r.batch, r.expiry, r.gst]),
    [[10, 100, 1000, 'B123', '9-28', 170], [5, 200, 1000, 'C456', '10-28', 170]]);
  assert.equal(p.invoice.number, '778899');
  assert.equal(p.invoice.total, 2340);
  // Fuzzy OCR-misspelled headers
  p = build(['Particulars', 'Batcb', 'Expriy', 'Quantty', 'Rete', 'Amuont'], [
    ['PANADOL 500MG TAB', 'B123', '09/28', 10, '100.00', '1000.00'],
    ['BRUFEN 400MG TAB', 'C456', '10/28', 5, '200.00', '1000.00'],
  ], 2000);
  assert.deepEqual(p.rows.map((r) => [r.qty, r.tp, r.amount, r.batch, r.expiry]),
    [[10, 100, 1000, 'B123', '9-28'], [5, 200, 1000, 'C456', '10-28']]);
  // Reordered columns: money first, product in the middle
  p = build(['Amount', 'Rate', 'Qty', 'Item', 'Batch', 'Expiry'], [
    ['1000.00', '100.00', 10, 'PANADOL 500MG TAB', 'B123', '09/28'],
    ['1000.00', '200.00', 5, 'BRUFEN 400MG TAB', 'C456', '10/28'],
  ], 2000);
  assert.deepEqual(p.rows.map((r) => [r.invoice_name, r.qty, r.tp, r.amount]),
    [['PANADOL 500MG TAB', 10, 100, 1000], ['BRUFEN 400MG TAB', 5, 200, 1000]]);
  // No header at all: arithmetic identifies qty/rate/amount columns
  const lines = [L(40, 40, 'XYZ AGENCIES'), L(700, 40, 'Voucher No 445566')];
  [['PANADOL 500MG', 10, '100.00', '1000.00'],
   ['BRUFEN 400MG', 5, '200.00', '1000.00'],
   ['AUGMENTIN 625MG', 2, '500.00', '1000.00']]
    .forEach((r, ri) => r.forEach((c, i) => lines.push(L(40 + i * 220, 180 + ri * 36, String(c)))));
  p = parseInvoicePages([lines]);
  assert.equal(p.rows.length, 3);
  assert.deepEqual(p.rows.map((r) => [r.qty, r.tp, r.amount]),
    [[10, 100, 1000], [5, 200, 1000], [2, 500, 1000]]);
  assert.ok(p.rows.every((r) => r.flags.some((f) => /layout inferred/.test(f))));
});


test('parser: row discount versatile — %/amount/both/scheme/allowance/special/bill', () => {
  const L = (x, y, text) => ({ x, y, x1: x + Math.max(30, text.length * 9), y1: y + 18, text, conf: 0.95 });
  const build = (headers, rows, footer = []) => {
    const lines = [L(40, 40, 'ABC TRADING COMPANY'), L(900, 40, 'Bill No: 778899'), L(900, 70, 'Date: 24-12-2026')];
    headers.forEach((h, i) => lines.push(L(40 + i * 150, 140, h)));
    rows.forEach((r, ri) => r.forEach((c, i) => lines.push(L(40 + i * 150, 180 + ri * 36, String(c)))));
    footer.forEach((f, i) => lines.push(L(700, 200 + rows.length * 36 + i * 30, f)));
    return parseInvoicePages([lines]);
  };
  // Disc% before Amount, zero on second row
  let p = build(['Product Description', 'Qty', 'Batch', 'Expiry', 'TP', 'Disc%', 'Gross Amount', 'Net Amount'], [
    ['PANADOL 500MG TAB', 10, 'B123', '09/28', '100.00', '5', '1000.00', '950.00'],
    ['BRUFEN 400MG TAB', 5, 'C456', '10/28', '200.00', '0', '1000.00', '1000.00'],
  ], ['Net Payable: 1950']);
  assert.deepEqual(p.rows.map((r) => [r.disc_pct, r.disc_amt, r.net]), [[5, 50, 950], [0, 0, 1000]]);
  assert.equal(p.totals.discount, 50); assert.equal(p.invoice.bill_discount, null);
  // Scheme Amount after Amount + Allowance Amount wording
  p = build(['Product Description', 'Qty', 'Batch', 'Expiry', 'TP', 'Gross Amount', 'Scheme Amount', 'Net Amount'], [
    ['PANADOL 500MG TAB', 10, 'B123', '09/28', '100.00', '1000.00', '75.00', '925.00'],
    ['BRUFEN 400MG TAB', 5, 'C456', '10/28', '200.00', '1000.00', '0.00', '1000.00'],
  ], ['Net Payable: 1925']);
  assert.deepEqual(p.rows.map((r) => [r.disc_amt, r.net]), [[75, 925], [0, 1000]]);
  assert.equal(p.rows[0].disc_pct, 7.5);
  // Both % and amount, disagreeing: amount wins on row, flagged
  p = build(['Product Description', 'Qty', 'Batch', 'Expiry', 'TP', 'Discount %', 'Discount Amount', 'Gross Amount', 'Net Amount'], [
    ['PANADOL 500MG TAB', 10, 'B123', '09/28', '100.00', '5', '80.00', '1000.00', '920.00'],
    ['BRUFEN 400MG TAB', 5, 'C456', '10/28', '200.00', '10', '100.00', '1000.00', '900.00'],
  ], ['Net Payable: 1820']);
  assert.deepEqual(p.rows.map((r) => r.disc_amt), [80, 100]);
  assert.ok(p.rows[0].flags.some((f) => /disagree/.test(f)));
  assert.equal(p.totals.discount, 180);
  // Bare Scheme = % by arithmetic; bare Allowance = amount by arithmetic
  p = build(['Product Description', 'Qty', 'Batch', 'Expiry', 'TP', 'Gross Amount', 'Scheme', 'Net Amount'], [
    ['PANADOL 500MG TAB', 10, 'B123', '09/28', '100.00', '1000.00', '5', '950.00'],
    ['BRUFEN 400MG TAB', 5, 'C456', '10/28', '200.00', '1000.00', '10', '900.00'],
  ], ['Net Payable: 1850']);
  assert.deepEqual(p.rows.map((r) => [r.disc_pct, r.disc_amt]), [[5, 50], [10, 100]]);
  p = build(['Product Description', 'Qty', 'Batch', 'Expiry', 'TP', 'Gross Amount', 'Allowance', 'Net Amount'], [
    ['PANADOL 500MG TAB', 10, 'B123', '09/28', '100.00', '1000.00', '125.00', '875.00'],
    ['BRUFEN 400MG TAB', 5, 'C456', '10/28', '200.00', '1000.00', '50.00', '950.00'],
  ], ['Net Payable: 1825']);
  assert.deepEqual(p.rows.map((r) => r.disc_amt), [125, 50]);
  // Scheme Qty is bonus/free, not discount
  p = build(['Product Description', 'Qty', 'Scheme Qty', 'Batch', 'Expiry', 'TP', 'Gross Amount', 'Net Amount'], [
    ['PANADOL 500MG TAB', 10, '2', 'B123', '09/28', '100.00', '1000.00', '1000.00'],
    ['BRUFEN 400MG TAB', 5, '1', 'C456', '10/28', '200.00', '1000.00', '1000.00'],
  ], ['Net Payable: 2000']);
  assert.deepEqual(p.rows.map((r) => [r.bonus, r.disc_amt]), [[2, 0], [1, 0]]);
  // Special Price column is a deal-rate candidate, discount stays row amount
  p = build(['Product Description', 'Qty', 'Batch', 'Expiry', 'TP', 'Special Price', 'Gross Amount', 'Discount Amount', 'Net Amount'], [
    ['PANADOL 500MG TAB', 10, 'B123', '09/28', '100.00', '80.00', '1000.00', '50.00', '950.00'],
    ['BRUFEN 400MG TAB', 5, 'C456', '10/28', '200.00', '170.00', '1000.00', '100.00', '900.00'],
  ], ['Net Payable: 1850']);
  assert.deepEqual(p.rows.map((r) => [r.tp, r.special_prices, r.disc_amt]), [[100, [80], 50], [200, [170], 100]]);
  // Row discount + separate invoice-level bill discount in footer
  p = build(['Product Description', 'Qty', 'Batch', 'Expiry', 'TP', 'Gross Amount', 'Discount Amount', 'Net Amount'], [
    ['PANADOL 500MG TAB', 10, 'B123', '09/28', '100.00', '1000.00', '50.00', '950.00'],
    ['BRUFEN 400MG TAB', 5, 'C456', '10/28', '200.00', '1000.00', '0.00', '1000.00'],
  ], ['Bill Discount: 30', 'Net Payable: 1920']);
  assert.equal(p.totals.discount, 50);
  assert.equal(p.invoice.bill_discount, 30);
});

// Muller & Phipps 5-page main-supplier cash memo (2026-12-25, exact
// Malik photos): 47 rows, qty 78, gross 29455.97, discount 7.85,
// advance 147.29, net 29595.41, payable 29596. Regression for:
// advance-tax money stolen as expiry, TP anchor stolen by "TP 3X10"
// continuation, supplier-code slash row folded, footer Town Code junk
// row, glued batch/expiry/TP, clipped amount, dot-thousands total.
test('parser: Muller 5-page saved OCR -> 47 rows, totals exact', () => {
  const pages = [1, 2, 3, 4, 5].map((i) => loadLines(`muller-5page-page${i}.ocr.json`));
  const p = parseInvoicePages(pages);
  assert.equal(p.rows.length, 47);
  assert.equal(p.rows.reduce((s, r) => s + (r.qty || 0), 0), 78);
  assert.equal(Math.round(p.rows.reduce((s, r) => s + (r.amount || 0), 0) * 100) / 100, 29455.97);
  assert.equal(Math.round(p.rows.reduce((s, r) => s + (r.adv || 0), 0) * 100) / 100, 147.29);
  assert.equal(Math.round(p.rows.reduce((s, r) => s + (r.net || 0), 0) * 100) / 100, 29595.41);
  assert.equal(p.invoice.total, 29596);
  // Discount 7.85 is on the E C P product row, never bill-level below.
  const ecp = p.rows.find((r) => /^E\s?C\s?P$/i.test(r.invoice_name.trim()));
  assert.ok(ecp, 'ECP row present');
  assert.deepEqual([ecp.qty, ecp.tp, ecp.amount, ecp.disc_amt, ecp.adv, ecp.net],
    [10, 26.17, 261.70, 7.85, 1.27, 255.12]);
  assert.ok(Math.abs(ecp.qty * ecp.tp - ecp.disc_amt + ecp.adv - ecp.net) <= 0.01);
  assert.ok(Math.abs(ecp.disc_pct - (7.85 / 261.70) * 100) < 1e-9, 'full-precision Disc% from amount');
  assert.equal(p.totals.discount, 7.85);
  assert.equal(p.totals.amount, 29455.97);
  assert.equal(p.totals.net, 29595.41);
  assert.equal(Math.round((p.totals.net - p.invoice.total) * 100) / 100, -0.59);
  assert.equal(p.invoice.bill_discount, null);
  assert.equal(p.invoice.date, '2026-12-23');
  assert.ok(p.warnings.some((w) => /multiple invoices/.test(w)));
  const rigix = p.rows.find((r) => /RIGIX TABLETS/.test(r.invoice_name));
  assert.ok(rigix && rigix.qty === 2 && rigix.amount === 765, 'Rigix own row, not folded into Osnate');
  const diampa = p.rows.filter((r) => /DIAMPA|OIAMPA/.test(r.invoice_name));
  assert.equal(diampa.length, 3);
  assert.ok(diampa.some((r) => /12\.5\+500/.test(r.invoice_name) && r.qty === 2 && r.tp === 499.8));
  const nebcin = p.rows.find((r) => /NEBCIN/.test(r.invoice_name));
  assert.equal(nebcin.qty, 3);
  assert.equal(nebcin.amount, 736.32);
  assert.ok(!p.rows.some((r) => /Town Code/.test(r.invoice_name)), 'footer is not a product');
});

test('matcher: OCR confusables + plus-strength identity', () => {
  const prods = [
    { id: 1, name: 'SALBO INHALER 100MCG', pack_purchase_price: 351.1 },
    { id: 2, name: 'DIAMPA M 12.5/500MG TAB', pack_purchase_price: 499.8 },
    { id: 3, name: 'DIAMPA M 12.5/1000MG TAB', pack_purchase_price: 501.5 },
    { id: 4, name: 'VELOSEF CAP 250MG', pack_purchase_price: 307.06 },
    { id: 5, name: 'VELOSEF INJECTION 500MG', pack_purchase_price: 300 },
    { id: 6, name: 'RISEK INJECTION 40MG', pack_purchase_price: 495.55 },
    { id: 7, name: 'INFUSION SET', pack_purchase_price: 50 },
  ];
  assert.equal(matchLine({ name: 'SAL80 HFA 100 MOI', tp: 351.1 }, prods).candidates[0].product.id, 1);
  assert.equal(matchLine({ name: 'DIAMPA M 12.5+500MG', tp: 499.8 }, prods).candidates[0].product.id, 2);
  assert.equal(matchLine({ name: 'OIAMPA M 12.5+1000MG', tp: 501.5 }, prods).candidates[0].product.id, 3);
  assert.equal(matchLine({ name: 'VELOSEF CAPULES 250MG', tp: 307.06 }, prods).candidates[0].product.id, 4);
  assert.equal(matchLine({ name: 'RISEK INFUSION INJ 40MG', tp: 495.55 }, prods).candidates[0].product.id, 6);
});

// Full-test general misses (2026-12-25): difficult unseen layouts +
// real regressions. Synthetic OCR lines, exact arithmetic.
test('parser: QtyBonus merged header, Sr serial, dot date, slash invoice no, Medicine Mart supplier', () => {
  const L = (x, y, text) => ({ x, y, x1: x + Math.max(30, String(text).length * 9), y1: y + 18, text: String(text), conf: 0.95 });
  const build = (headers, rows, footer = []) => {
    const lines = [L(40, 20, 'Chaudhry Medicine Mart'), L(900, 20, 'Invoice No: CLT/5517'), L(900, 50, 'Date: 21.12.2026')];
    headers.forEach((h, i) => lines.push(L(40 + i * 150, 140, h)));
    rows.forEach((r, ri) => r.forEach((c, i) => {
      if (c !== null && c !== undefined) lines.push(L(40 + i * 150, 180 + ri * 36, c));
    }));
    footer.forEach((f, i) => lines.push(L(700, 220 + rows.length * 36 + i * 30, f)));
    return parseInvoicePages([lines]);
  };
  let p = build(['Sr', 'Product', 'QtyBonus', 'Batch', 'Expiry', 'TP', 'Amount', 'Net'], [
    [1, 'PANADOL 500MG TAB', '10', 'B123', '09/28', '100.00', '1000.00', '1000.00'],
    [2, 'BRUFEN 400MG TAB', '5', 'C456', '10/28', '200.00', '1000.00', '1000.00'],
  ], ['Net Payable: 2000']);
  assert.equal(p.supplier_name, 'Chaudhry Medicine Mart');
  assert.equal(p.invoice.number, 'CLT/5517');
  assert.equal(p.invoice.date, '2026-12-21');
  // Qty cell is qty (qty*rate=amount), serial is never bonus.
  assert.deepEqual(p.rows.map((r) => [r.qty, r.bonus, r.batch, r.amount, r.net]),
    [[10, 0, 'B123', 1000, 1000], [5, 0, 'C456', 1000, 1000]]);

  // Mixed Discount column: 5% is percent, 145.00 is rupees (never 145%).
  p = build(['Product', 'Qty', 'Batch', 'Expiry', 'TP', 'Discount', 'Amount', 'Net'], [
    ['PANADOL 500MG TAB', 10, 'B123', '09/28', '100.00', '5%', '1000.00', '950.00'],
    ['BRUFEN 400MG TAB', 5, 'C456', '10/28', '200.00', '145.00', '1000.00', '855.00'],
  ], ['Net Payable: 1805']);
  assert.deepEqual(p.rows.map((r) => [r.disc_amt, r.net]), [[50, 950], [145, 855]]);
  assert.ok(p.rows.every((r) => r.disc_pct <= 100));

  // GST/Further/Adv/WHT printed amounts win; WHT subtracted in net
  // and exposed on row + totals + invoice.
  p = build(['Product', 'Qty', 'Batch', 'Expiry', 'TP', 'Amount', 'GST', 'Further', 'Adv Tax', 'WHT', 'Net'], [
    ['METHOTREXATE TAB', 2, 'B123', '09/28', '954.00', '1908.00', '343.44', '0.00', '9.54', '19.08', '2241.90'],
    ['HYDREA CAP', 4, 'C456', '10/28', '930.00', '3720.00', '669.60', '148.80', '18.60', '0.00', '4557.00'],
  ], ['Net Payable: 6798.90']);
  assert.deepEqual(p.rows.map((r) => [r.gst, r.further, r.adv, r.wht, r.net]),
    [[343.44, 0, 9.54, 19.08, 2241.9], [669.6, 148.8, 18.6, 0, 4557]]);
  assert.equal(p.totals.wht, 19.08);
  assert.equal(p.invoice.wht, 19.08);

  // Product code is never batch; dot-thousands amounts; bill
  // discount + adjustment + signed rounding footer.
  p = build(['Code', 'Product', 'Qty', 'Batch', 'Expiry', 'TP', 'Amount', 'Net'], [
    ['MD4100', 'PANADOL 500MG TAB', 10, 'B123', '09/28', '386.40', '3.864.00', '3.864.00'],
    ['MD4101', 'BRUFEN 400MG TAB', 5, 'C456', '10/28', '200.00', '1000.00', '1000.00'],
  ], ['Bill Discount: 100', 'Adjustment: 50', 'Rounding Off: +0.28', 'Net Payable: 4714.28']);
  assert.deepEqual(p.rows.map((r) => [r.batch, r.amount, r.net]),
    [['B123', 3864, 3864], ['C456', 1000, 1000]]);
  assert.equal(p.invoice.bill_discount, 100);
  assert.equal(p.invoice.adjustment, 50);
  assert.equal(p.invoice.rounding, 0.28);
  assert.equal(p.invoice.total, 4714.28);

  // SAMULIN 70+30 is strength, not a bonus deal; Neo Antial amount
  // is gross (net includes Adv — never repair amount up to net);
  // 2Sum missing net cell derives Adv+net at invoice Adv rate.
  p = build(['Product', 'Qty', 'Batch', 'Expiry', 'TP', 'Amount', 'Net'], [
    ['SAMULIN 70+30 100 IU INJ', 1, 'B123', '09/28', '789.59', '789.59', '793.54'],
    ['NEO ANTIAL 5MG TAB', 1, 'C456', '10/28', '246.50', '246.50', '247.73'],
    ['2SUM 2G INJECTION', 3, 'D789', '11/28', '527.00', '1581.00', null],
    ['PANADOL 500MG TAB', 10, 'E111', '12/28', '100.00', '1000.00', '1005.00'],
  ], ['Net Payable: 3635.18']);
  assert.match(p.rows[0].invoice_name, /70\+30/);
  assert.equal(p.rows[0].bonus, 0);
  assert.deepEqual([p.rows[1].amount, p.rows[1].adv, p.rows[1].net], [246.5, 1.23, 247.73]);
  assert.deepEqual([p.rows[2].amount, p.rows[2].adv, p.rows[2].net], [1581, 7.91, 1588.91]);
});

test('special prices: already-applied rate does not double-reduce amount/net', () => {
  const { applySpecialPrices } = require('../src/services/purchaseOcr/specialPrices');
  const rows = [
    { row: { invoice_name: 'X TAB', qty: 2, tp: 100, amount: 160, net: 160, disc_amt: 0, disc_pct: 0, gst: 0, further: 0, add_gst: 0, adv: 0, special_prices: [80], flags: [] }, product: null },
    { row: { invoice_name: 'Y TAB', qty: 1, tp: 100, amount: 100, net: 100, disc_amt: 0, disc_pct: 0, gst: 0, further: 0, add_gst: 0, adv: 0, special_prices: [], flags: [] }, product: null },
  ];
  const sp = applySpecialPrices(rows, { adjustment: 40, invoiceTotal: 260, printedAmount: 300, advInNet: false });
  assert.equal(sp.totalMatched, true);
  assert.deepEqual(rows.map((x) => [x.row.tp, x.row.amount, x.row.net]), [[80, 160, 160], [100, 100, 100]]);
});

test('parser: Premier header-box mutations never shift qty/price columns', () => {
  const base = parseInvoicePages([
    loadLines('premier-73841-page1.ocr.json'),
    loadLines('premier-73841-page2.ocr.json'),
  ]);
  const sig = (p) => p.rows.map((r) => [r.invoice_name, r.tp, r.qty, r.bonus, r.batch, Math.round(r.amount)]);
  const mutate = (fn) => {
    const pages = [loadLines('premier-73841-page1.ocr.json'),
      loadLines('premier-73841-page2.ocr.json')].map((lines) =>
      lines.map((l) => ({ ...l })));
    pages.forEach(fn);
    return parseInvoicePages(pages);
  };
  const cases = {
    'desc merged left': (lines) => lines.forEach((l) => {
      if (/description/i.test(l.text)) { l.x -= 86; l.text = 'S. No. Description'; }
    }),
    'desc clipped right': (lines) => lines.forEach((l) => {
      if (/description/i.test(l.text)) l.x += 64;
    }),
    'mrp header right': (lines) => lines.forEach((l) => {
      if (/m\.?r\.?p/i.test(l.text)) { l.x += 48; l.x1 += 48; }
    }),
    'mrp header left': (lines) => lines.forEach((l) => {
      if (/m\.?r\.?p/i.test(l.text)) { l.x -= 62; l.x1 -= 62; }
    }),
    'mrp garbled': (lines) => lines.forEach((l) => {
      if (/m\.?r\.?p/i.test(l.text)) l.text = 'M.P.P';
    }),
    'slope drift': (lines) => lines.forEach((l) => {
      const dx = Math.max(0, l.y - 360) * 0.06; l.x += dx; l.x1 += dx;
    }),
  };
  for (const [name, fn] of Object.entries(cases)) {
    const p = mutate(fn);
    assert.equal(p.format, 'premier', `${name}: stays premier`);
    assert.deepEqual(sig(p), sig(base), `${name}: identical tp/qty/bonus/batch/amount`);
    assert.ok(Math.abs(p.totals.amount - 11076.94) <= 1, `${name}: amount total exact`);
    assert.ok(p.rows.every((r) => r.qty > 0 && r.tp > 0), `${name}: no zero qty/tp`);
  }
});

test('repair: qty zero, price-in-qty swap, printed amount kept', () => {
  const zero = { tp: 225.25, qty: 0, bonus: 1, amount: 3153.5,
    dist_disc: 0, comp_disc: 0, gst: 0, add_gst: 0, net: 3153.5, flags: [] };
  repairPremierRow(zero);
  assert.equal(zero.qty, 14);
  assert.ok(zero.flags.some((f) => /qty repaired/.test(f)));

  const swapped = { tp: null, qty: 340, bonus: 0, amount: 340,
    dist_disc: 0, comp_disc: 0, gst: 0, add_gst: 0, net: 340, flags: [] };
  repairPremierRow(swapped);
  assert.equal(swapped.tp, 340);
  assert.equal(swapped.qty, 1);

  const kept = { tp: 225.25, qty: 1, bonus: 0, amount: 260,
    dist_disc: 0, comp_disc: 0, gst: 0, add_gst: 0, net: 260, flags: [] };
  repairPremierRow(kept);
  assert.equal(kept.amount, 260, 'plausible printed amount never overwritten');
  assert.ok(kept.flags.some((f) => /amount mismatch/.test(f)));

  const stuck = { tp: null, qty: 0, bonus: 0, amount: null,
    dist_disc: 0, comp_disc: 0, gst: 0, add_gst: 0, net: null, flags: [] };
  repairPremierRow(stuck);
  assert.ok(stuck.flags.some((f) => /qty is 0/.test(f)));
});

test('expiry second-read: full 2-digit year beats tight-crop clip (D4)', () => {
  const prefer = ocrEngine._internals.preferFullYearRead;
  // Premier case: left crop read 10-27, tight crop clipped to 10-2.
  assert.equal(prefer('261Q258~/10-27', '261Q258~/10-2'), true);
  // Different batch/month or a different year digit: no preference —
  // the tight crop still wins and the parser flags the clip.
  assert.equal(prefer('261Q258~/10-27', '999X111~/10-2'), false);
  assert.equal(prefer('261Q258~/10-27', '261Q258~/11-2'), false);
  assert.equal(prefer('261Q258~/10-27', '261Q258~/10-3'), false);
  assert.equal(prefer('261Q258~/10-2', '261Q258~/10-2'), false);
});

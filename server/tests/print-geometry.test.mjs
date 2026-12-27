// Print geometry contract v2 + resolution service (2026-12-13 port).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { resolvePrintGeometry, printMetaContent, mmToMicrons, mmToCssPx } =
  require('../src/services/printGeometry.js');
const { resolvePrintRequest, PrintResolutionError } =
  require('../src/services/printResolution.js');
const { renderInvoiceHtml } = require('../src/routes/printPreviews.js');

const doc = {
  title: 'SALE INVOICE', docNo: 'SI-055523', date: '2026-12-13',
  partyLabel: 'Customer', partyName: 'WALK-IN-CUSTOMER', modeValue: 'cash',
  gross: 123456.78, itemDiscount: 0, billDiscount: 0, tax: 0,
  total: 123456.78, received: 123456.78, paidLabel: 'Received', balanceLabel: 'Remaining',
  items: [{ name: 'NEUROBION INJ VERY LONG PRODUCT NAME THAT MUST WRAP', code: 'SKU-9999',
    barcode: '8961102409999', qty: 2, price: 61728.39, sub: 123456.78, batch: 'B1', expiry: '01/2028' }],
};
const setting = { store_name: 'City Pharmacy', currency_symbol: 'Rs.', printer_type: 'thermal', thermal_template: 'detailed' };

test('geometry: auto 80 -> 68 content at 2mm left (left-origin head), @page physical margin 0', () => {
  const g = resolvePrintGeometry({}, { paper: 'thermal', template: 'detailed' });
  assert.equal(g.schemaVersion, 2);
  assert.deepEqual(g.effective, { paperWidthMm: 80, paperHeightMm: null, printableWidthMm: 68, contentWidthMm: 68, leftOffsetMm: 2 });
  assert.equal(g.requested.printableWidthMm, null);
  assert.match(g.pageCss, /@page\{size:80mm auto;margin:0;\}/);
});

test('geometry: legacy migration reinterpretation', () => {
  // 72 preset: content 72 on 80 paper (not a 72 page), zero-slack warning.
  let g = resolvePrintGeometry({ print_paper_width_mm: 72 }, { paper: 'thermal', template: 'standard' });
  assert.equal(g.effective.paperWidthMm, 80);
  assert.equal(g.effective.contentWidthMm, 70);
  assert.equal(g.effective.leftOffsetMm, 2);
  assert.ok(g.warnings.some((w) => /zero slack/.test(w)));
  // 48 preset: 58 paper.
  g = resolvePrintGeometry({ print_paper_width_mm: 48 }, { paper: 'thermal', template: 'standard' });
  assert.equal(g.effective.paperWidthMm, 58);
  assert.equal(g.effective.contentWidthMm, 48);
  // Explicit paper size wins over template inference.
  g = resolvePrintGeometry({ print_paper_size_mm: 80 }, { paper: 'thermal', template: 'compact' });
  assert.equal(g.effective.paperWidthMm, 80);
  assert.equal(g.effective.contentWidthMm, 68);
  // A4 legacy 190.
  g = resolvePrintGeometry({ print_paper_width_mm: 190 }, { paper: 'a4', template: 'standard' });
  assert.equal(g.effective.paperWidthMm, 210);
  assert.equal(g.effective.contentWidthMm, 190);
});

test('geometry: offset + margins + clamp, content never exceeds paper', () => {
  const g = resolvePrintGeometry(
    { print_paper_width_mm: 120, print_left_offset_mm: 10, print_margin_left_mm: 2 },
    { paper: 'thermal', template: 'standard' });
  assert.ok(g.effective.contentWidthMm <= 78);
  assert.ok(g.effective.leftOffsetMm + g.effective.contentWidthMm <= 80);
  assert.ok(g.warnings.length >= 1);
});

test('geometry: per-printer calibration overrides global', () => {
  const s = { print_printer_device: 'EPSON TM-T88',
    print_calibration_json: JSON.stringify({ 'EPSON TM-T88': { printableWidthMm: 70, leftOffsetMm: 1 } }) };
  const g = resolvePrintGeometry(s, { paper: 'thermal', template: 'standard' });
  assert.equal(g.effective.printableWidthMm, 69);
  assert.equal(g.effective.leftOffsetMm, 3);
  assert.equal(g.requested.device, 'EPSON TM-T88');
  const other = resolvePrintGeometry(s, { paper: 'thermal', template: 'standard', deviceName: 'Other' });
  assert.equal(other.effective.printableWidthMm, 68); // unknown device: global Auto, no borrowed calibration
});

test('geometry: Option A per-printer entry (paper/gap/font) + unsaved overrides win', () => {
  const s = { print_printer_device: 'POS-80', print_paper_size_mm: 80,
    print_calibration_json: JSON.stringify({ 'POS-80': {
      printableWidthMm: 72, leftOffsetMm: -3, paperSizeMm: 80, rightGapMm: 4, fontScale: 96 } }) };
  const g = resolvePrintGeometry(s, { paper: 'thermal', template: 'standard' });
  // Legacy one-tap entry still safe: 68 content, left 0, right edge 68.
  assert.deepEqual(g.effective, { paperWidthMm: 80, paperHeightMm: null,
    printableWidthMm: 72, contentWidthMm: 68, leftOffsetMm: 0 });
  assert.equal(g.fontScale, 96);
  assert.equal(g.marginRightMm, 4);
  assert.deepEqual(g.warnings, [], '68mm content must not zero-slack warn');
  // Settings live preview: unsaved overrides beat the saved entry.
  const preview = resolvePrintGeometry(s, { paper: 'thermal', template: 'standard',
    overrides: { print_paper_size_mm: 80, print_paper_width_mm: 64,
      print_left_offset_mm: 0, print_margin_right_mm: 0, print_font_scale: 100 } });
  assert.equal(preview.effective.contentWidthMm, 64);
  assert.equal(preview.fontScale, 100);
  assert.equal(preview.marginRightMm, 0);
});

test('units: mm conversions', () => {
  assert.equal(mmToMicrons(80), 80000);
  assert.ok(Math.abs(mmToCssPx(25.4) - 96) < 0.001);
});

test('resolution: invalid template/paper is loud, no silent fallback', () => {
  assert.throws(() => resolvePrintRequest(setting, { paper: 'thermal', template: 'fancy' }),
    PrintResolutionError);
  assert.throws(() => resolvePrintRequest(setting, { paper: 'legal' }), PrintResolutionError);
  assert.throws(() => renderInvoiceHtml({ doc, setting, template: 'fancy', paper: 'thermal' }),
    /Invalid print template/);
  const r = resolvePrintRequest(setting, {});
  assert.equal(r.template, 'detailed'); // from Settings at render time
});

test('renderer: detailed thermal = 5 columns incl Disc %, code nested, fixed layout', () => {
  const html = renderInvoiceHtml({ doc, setting, template: 'detailed', paper: 'thermal', isSample: false });
  assert.doesNotMatch(html, /<th>Code<\/th>/);
  assert.match(html, /Code: SKU-9999/);
  assert.match(html, /table-layout:fixed/);
  assert.match(html, /<colgroup><col style="width:34%"><col style="width:9%"><col style="width:18%"><col style="width:16%"><col style="width:23%">/);
  assert.match(html, /Disc %/);
  assert.match(html, /width:68mm/);
  assert.match(html, /margin:0 0 0 2mm/);
  assert.match(html, /karobarOverflowPx/);
  const meta = JSON.parse(html.match(/karobar-print-config" content="([^"]+)"/)[1]
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  assert.equal(meta.schemaVersion, 2);
  assert.equal(meta.effective.contentWidthMm, 68);
  assert.equal(meta.template, 'detailed');
});

test('renderer: all 6 templates x 80/58 fit geometry, amounts present', () => {
  for (const tpl of ['standard', 'minimal', 'detailed', 'compact', 'bold', 'barcode']) {
    for (const size of [80, 58]) {
      const html = renderInvoiceHtml({ doc, setting, template: tpl, paper: 'thermal',
        isSample: false, overrides: { print_paper_size_mm: size } });
      const meta = JSON.parse(html.match(/karobar-print-config" content="([^"]+)"/)[1]
        .replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
      assert.equal(meta.effective.paperWidthMm, size, `${tpl}/${size}`);
      assert.ok(meta.effective.leftOffsetMm + meta.effective.contentWidthMm <= size, `${tpl}/${size} fits`);
      assert.match(html, /123,456\.78/, `${tpl}/${size} amount`);
      assert.doesNotMatch(html, /<th>Code<\/th>|<th style="text-align:right">Barcode<\/th>/);
    }
  }
});

test('entry-point coverage: routes resolve via service, electron one authority', () => {
  const root = new URL('../../', import.meta.url).pathname;
  for (const f of ['server/src/routes/saleInvoices.js', 'server/src/routes/purchaseInvoices.js',
    'server/src/routes/purchaseOrders.js', 'server/src/routes/misc.js']) {
    const src = fs.readFileSync(root + f, 'utf8');
    assert.match(src, /printResolution/, f);
    assert.doesNotMatch(src, /VALID_TPLS\.includes\(rawTpl\) \? rawTpl : 'standard'/, f);
  }
  const electron = fs.readFileSync(root + 'electron/main.cjs', 'utf8');
  assert.doesNotMatch(electron, /preferCSSPageSize: true/);
  assert.match(electron, /preferCSSPageSize: false/);
  assert.match(electron, /marginType: 'none'/);
  assert.match(electron, /\[print\] job/);
  assert.match(electron, /OVERFLOW/);
  const previews = fs.readFileSync(root + 'server/src/routes/printPreviews.js', 'utf8');
  assert.match(previews, /ruler-slip/);
  assert.match(previews, /overridesFromQuery/);
});

test('geometry: scale 70 + slider min/max exact margins (Malik 2026-12-27)', () => {
  // Malik printed at scale 70: font scale must not change geometry.
  // Before fix: 80mm left 6 / right 74, 58mm left 5 / right 53 (cut).
  for (const scale of [70, 100, 130]) {
    const g = resolvePrintGeometry({ print_font_scale: scale }, { paper: 'thermal', template: 'standard' });
    assert.equal(g.fontScale, scale);
    assert.deepEqual([g.effective.leftOffsetMm, g.effective.contentWidthMm,
      g.effective.leftOffsetMm + g.effective.contentWidthMm], [2, 68, 70], `80mm scale ${scale}`);
    const g58 = resolvePrintGeometry({ print_font_scale: scale, print_paper_size_mm: 58 },
      { paper: 'thermal', template: 'standard' });
    assert.deepEqual([g58.effective.leftOffsetMm, g58.effective.contentWidthMm,
      g58.effective.leftOffsetMm + g58.effective.contentWidthMm], [2, 46, 48], `58mm scale ${scale}`);
  }
  // Width slider min/max: left edge never moves with width.
  const narrow = resolvePrintGeometry({ print_paper_width_mm: 32 }, { paper: 'thermal', template: 'standard' });
  assert.deepEqual([narrow.effective.leftOffsetMm, narrow.effective.contentWidthMm], [2, 32]);
  const wide = resolvePrintGeometry({ print_paper_width_mm: 78 }, { paper: 'thermal', template: 'standard' });
  assert.deepEqual([wide.effective.leftOffsetMm, wide.effective.contentWidthMm,
    wide.effective.leftOffsetMm + wide.effective.contentWidthMm], [2, 70, 72]);
  const wide58 = resolvePrintGeometry({ print_paper_size_mm: 58, print_paper_width_mm: 56 },
    { paper: 'thermal', template: 'standard' });
  assert.deepEqual([wide58.effective.leftOffsetMm, wide58.effective.contentWidthMm,
    wide58.effective.leftOffsetMm + wide58.effective.contentWidthMm], [2, 48, 50]);
  // Move/margins: right edge still clamped inside the head.
  const moved = resolvePrintGeometry({ print_left_offset_mm: 10 }, { paper: 'thermal', template: 'standard' });
  assert.ok(moved.effective.leftOffsetMm + moved.effective.contentWidthMm <= 72);
  const sym = resolvePrintGeometry({ print_margin_left_mm: 3, print_margin_right_mm: 3 },
    { paper: 'thermal', template: 'standard' });
  assert.deepEqual([sym.effective.leftOffsetMm, sym.effective.contentWidthMm], [5, 62]);
});

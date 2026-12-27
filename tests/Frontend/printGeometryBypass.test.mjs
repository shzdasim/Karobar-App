// Print entry-point bypass audit (2026-12-13 print-system port): client
// geometry mirror matches server contract defaults, and bypass documents
// carry @page + karobar-print-config meta instead of hardcoded widths.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolvePrintGeometry, resolveLabelGeometry, printMetaTag } from '../../resources/js/utils/printGeometry.js';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('thermal Auto: 68mm content on 80 paper, 46 on 58, @page margin 0', () => {
  const g80 = resolvePrintGeometry({}, { paper: 'thermal', template: 'standard' });
  assert.equal(g80.paperWidthMm, 80);
  assert.equal(g80.contentWidthMm, 68);
  assert.equal(g80.leftOffsetMm, 2); // left-origin head, right edge 70 inside 72mm head
  assert.equal(g80.pageCss, '@page{size:80mm auto;margin:0;}');
  const g58 = resolvePrintGeometry({}, { paper: 'thermal', template: 'compact' });
  assert.equal(g58.paperWidthMm, 58);
  assert.equal(g58.contentWidthMm, 46);
  assert.equal(g58.pageCss, '@page{size:58mm auto;margin:0;}');
});

test('legacy custom content width honoured, paper stays physical', () => {
  const g = resolvePrintGeometry({ print_paper_width_mm: 72 }, { paper: 'thermal', template: 'standard' });
  assert.equal(g.paperWidthMm, 80);
  assert.equal(g.contentWidthMm, 70); // clamped inside 72mm head
  assert.equal(g.leftOffsetMm, 2);
});

test('label geometry is exact die-cut, meta is parseable JSON', () => {
  const g = resolveLabelGeometry({ paperWidthMm: 50, paperHeightMm: 25, marginLeftMm: 2, marginRightMm: 2 });
  assert.equal(g.pageCss, '@page{size:50mm 25mm;margin:0;}');
  assert.equal(g.contentWidthMm, 46);
  const m = printMetaTag(g).match(/content="([^"]+)"/);
  const cfg = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  assert.equal(cfg.isThermal, true);
  assert.equal(cfg.effective.paperWidthMm, 50);
});

test('bypass documents use geometry/meta, no hardcoded 72/80 receipt', () => {
  const po = readSrc('resources/js/pages/PurchaseOrder.jsx');
  assert.match(po, /resolvePrintGeometry\(printSetting/);
  assert.match(po, /printMetaTag\(geometry\)/);
  assert.doesNotMatch(po, /width:72mm/);
  assert.doesNotMatch(po, /size: 80mm auto/);
  for (const f of [
    'resources/js/pages/Barcodes/Index.jsx',
    'resources/js/components/settings/PharmacyClinicalSetting.jsx',
    'resources/js/components/CashDrawerModal.jsx',
  ]) {
    assert.match(readSrc(f), /printMetaTag\(/, f);
  }
  const sticker = readSrc('server/src/routes/pharmacyClinical.js');
  assert.match(sticker, /resolvePrintGeometry/);
  assert.match(sticker, /karobar-print-config/);
});

test('payment/disposal modals route via signed share print-url', () => {
  assert.match(readSrc('resources/js/components/PaymentReceiptModal.jsx'), /share\/print-url.*type: "payment"/s);
  assert.match(readSrc('resources/js/components/DisposalCertificateModal.jsx'), /share\/print-url.*type: "stock_disposal"/s);
});

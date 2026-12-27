// Printer Option A pure logic: detection, one-tap fix, geometry summary.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectPrinterPaper, pickDetectedPrinter, oneTapFix, resetAuto,
  effectiveGeometrySummary, validateCalibration,
  calibrationEntryFromForm, formFieldsFromCalibrationEntry,
  fallbackPrintableMm, safeContentMm, headPrintableMm,
} from '../../resources/js/utils/printerCalibration.js';

test('detect: name patterns POS-80 / POS-58 / 80mm', () => {
  assert.deepEqual(detectPrinterPaper({ name: 'POS-80 Thermal Printer' }),
    { rollMm: 80, printableMm: 72, safeContentMm: 68, source: 'name', isThermal: true });
  assert.equal(detectPrinterPaper({ name: 'POS58 Printer' }).rollMm, 58);
  assert.equal(detectPrinterPaper({ name: 'XP-58C' }).printableMm, 48);
  assert.equal(detectPrinterPaper({ name: 'Receipt 80mm' }).rollMm, 80);
  assert.equal(detectPrinterPaper({ name: 'EPSON TM-T88V' }).rollMm, 80);
});

test('detect: paperSizes / media / options widths win over name', () => {
  const a = detectPrinterPaper({ name: 'Generic', paperSizes: [{ name: '80 x 297 mm', widthMm: 80 }] });
  assert.equal(a.rollMm, 80); assert.equal(a.source, 'paperSizes');
  const b = detectPrinterPaper({ name: 'Generic', options: { media: 'Custom.58x297mm' } });
  assert.equal(b.rollMm, 58); assert.equal(b.printableMm, 48);
  const c = detectPrinterPaper({ name: 'Generic', paperSizes: [{ widthMicrons: 80000 }] });
  assert.equal(c.rollMm, 80);
  // A4-only printer: no thermal claim.
  const d = detectPrinterPaper({ name: 'HP LaserJet', paperSizes: [{ name: 'A4 210 x 297 mm', widthMm: 210 }] });
  assert.equal(d.rollMm, null); assert.equal(d.isThermal, false);
  assert.equal(detectPrinterPaper({ name: 'Mystery' }).rollMm, null);
  // Stated printable width is honoured when plausible.
  assert.equal(detectPrinterPaper({ name: 'POS-80', printableWidthMm: 70 }).printableMm, 70);
});

test('fallback widths: 80->72 printable/68 safe, 58->48/46', () => {
  assert.equal(fallbackPrintableMm(80), 72);
  assert.equal(fallbackPrintableMm(58), 48);
  assert.equal(safeContentMm(80), 68);
  assert.equal(safeContentMm(58), 46);
  assert.equal(headPrintableMm(80), 72);
});

test('one-tap fix 80: content 68, Amount inside the 72mm head', () => {
  const fix = oneTapFix(80);
  assert.deepEqual(fix, {
    print_paper_size_mm: 80, print_paper_width_mm: 68,
    print_left_offset_mm: 0, print_margin_left_mm: 0,
    print_margin_right_mm: 0, print_font_scale: 96,
  });
  const s = effectiveGeometrySummary(fix);
  assert.equal(s.contentMm, 68);
  assert.ok(s.contentMm <= 68);
  assert.equal(s.leftMm, 2);
  assert.equal(s.rightEdgeMm, 70);
  assert.ok(s.rightEdgeMm <= s.headPrintableMm);
  assert.equal(s.amountInside, true);
  assert.deepEqual(s.warnings, []);
});

test('one-tap fix 58: content 46, Amount inside', () => {
  const fix = oneTapFix(58);
  assert.equal(fix.print_paper_width_mm, 46);
  assert.equal(fix.print_font_scale, 96);
  const s = effectiveGeometrySummary(fix);
  assert.equal(s.contentMm, 46);
  assert.ok(s.contentMm <= 46);
  assert.equal(s.rightEdgeMm, 48);
  assert.equal(s.leftMm, 2);
  assert.equal(s.amountInside, true);
});

test('summary: old cut-off width is clamped inside head, auto left 2mm', () => {
  const cut = effectiveGeometrySummary({
    print_paper_size_mm: 80, print_paper_width_mm: 72,
    print_left_offset_mm: 0, print_margin_right_mm: 0,
  });
  assert.equal(cut.contentMm, 70);
  assert.equal(cut.rightEdgeMm, 72);
  assert.equal(cut.amountInside, false);
  assert.ok(cut.warnings.length >= 1);
  const auto = effectiveGeometrySummary(resetAuto());
  assert.equal(auto.paperMm, 80);
  assert.equal(auto.contentMm, 68);
  assert.equal(auto.leftMm, 2); // left-origin head: 2mm base margin, no forced blank
  assert.equal(auto.amountInside, true);
});

test('validate: clamps out-of-range, reports errors', () => {
  const v = validateCalibration({
    print_paper_size_mm: 80, print_paper_width_mm: 999,
    print_left_offset_mm: -99, print_margin_right_mm: 99, print_font_scale: 500,
  });
  assert.equal(v.ok, false);
  assert.ok(v.errors.length >= 3);
  assert.equal(v.value.print_paper_width_mm, 70);
  assert.equal(v.value.print_left_offset_mm, -10);
  assert.equal(v.value.print_margin_right_mm, 12);
  assert.equal(v.value.print_font_scale, 130);
  assert.equal(validateCalibration(oneTapFix(80)).ok, true);
});

test('per-printer entry: new fields round-trip, old entries still readable', () => {
  const entry = calibrationEntryFromForm(oneTapFix(80));
  assert.deepEqual(entry, {
    leftOffsetMm: 0, printableWidthMm: 68, paperSizeMm: 80, rightGapMm: 0, fontScale: 96,
  });
  assert.deepEqual(formFieldsFromCalibrationEntry(entry), {
    print_paper_width_mm: 68, print_left_offset_mm: 0,
    print_paper_size_mm: 80, print_margin_right_mm: 0, print_font_scale: 96,
  });
  // Legacy entry from before Option A.
  assert.deepEqual(
    formFieldsFromCalibrationEntry({ printableWidthMm: 70, leftOffsetMm: 1 }),
    { print_paper_width_mm: 70, print_left_offset_mm: 1 },
  );
});

test('pickDetectedPrinter: preferred, then default, then first', () => {
  const list = [{ name: 'HP', isDefault: true }, { name: 'POS-80', isDefault: false }];
  assert.equal(pickDetectedPrinter(list, 'POS-80').name, 'POS-80');
  assert.equal(pickDetectedPrinter(list, '').name, 'HP');
  assert.equal(pickDetectedPrinter([{ name: 'POS-58' }]).name, 'POS-58');
  assert.equal(pickDetectedPrinter([]), null);
});

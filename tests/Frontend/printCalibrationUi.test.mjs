// Print Calibration Studio UI (2026-12-13 print-system port).
//
// Source-contract tests (plain node:test, no DOM/React mount — same split
// as pdfViewer.test.mjs): print_paper_width_mm is CONTENT width (68 safe
// on 80mm paper, 72 ruler-only), paper size / left offset / device /
// per-printer map are first-class fields, and test print / preview /
// ruler slip carry the unsaved form values as query overrides.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

const src = readSrc('resources/js/components/settings/PrinterSetting.jsx');

// --- Preset semantics: 68 safe default, 72 ruler-only, A4 labelled -------
test('presets: 68mm content on 80mm paper is the safe default', () => {
  assert.ok(src.includes('thermal_80_safe_68'), 'safe preset id must name 68');
  assert.ok(src.includes('80mm Roll — Safe Default (68mm content)'));
  assert.ok(
    src.includes('print_paper_size_mm: 80, print_paper_width_mm: 68'),
    'safe preset sets physical paper 80 and content width 68',
  );
  assert.ok(!src.includes('72mm Safe'), '72 must never be sold as safe');
  assert.ok(!src.includes('thermal_80_safe_72'), 'old 72-safe preset is gone');
});

test('presets: 70 wider and 72 maximum are ruler-gated, 48 on 58 roll', () => {
  assert.ok(src.includes('print_paper_size_mm: 80, print_paper_width_mm: 70'));
  assert.ok(src.includes('72mm content, ruler-verified only'));
  assert.ok(src.includes('print_paper_size_mm: 58, print_paper_width_mm: 48'));
  assert.ok(src.includes('58mm Roll — Safe Default (48mm content)'));
});

test('presets: A4 preset is labelled A4 content width, not a thermal width', () => {
  assert.ok(src.includes('A4 Page — Safe Content Width (190mm)'));
  assert.ok(src.includes('not a thermal roll width'));
  assert.ok(
    src.includes('print_paper_size_mm: 0, print_paper_width_mm: 190'),
    'A4 preset leaves thermal paper size on Auto',
  );
});

// --- Pills: content width + physical paper size --------------------------
test('pills: thermal content widths Auto/44/48/52/58/64/68/70/72/76, no 80', () => {
  for (const v of [0, 44, 48, 52, 58, 64, 68, 70, 72, 76]) {
    assert.ok(src.includes(`value: ${v} }`), `content pill ${v} missing`);
  }
  assert.ok(src.includes('Auto (68 safe)'));
  assert.ok(src.includes('68mm (safe default)'));
  assert.ok(src.includes('72mm (ruler only)'));
  assert.ok(!src.includes('{ label: "80mm", value: 80 }'), 'no 80mm content pill');
});

test('pills: physical paper size Auto/58/80 is a separate control', () => {
  assert.ok(src.includes('PAPER_SIZE_PILLS'));
  assert.ok(src.includes('{ label: "58mm roll", value: 58 }'));
  assert.ok(src.includes('{ label: "80mm roll", value: 80 }'));
  assert.ok(src.includes('setField("print_paper_size_mm", pill.value)'));
  assert.ok(src.includes('Physical Paper Size (roll in the printer)'));
});

// --- New fields: left offset, device, per-printer map --------------------
test('fields: left offset input is -10..+10 with ruler guidance', () => {
  assert.ok(src.includes('print_left_offset_mm'));
  assert.ok(src.includes('min={-10}'));
  assert.ok(src.includes('max={10}'));
  assert.ok(src.includes('clampLeftOffset'));
  assert.ok(src.includes('Measure with the ruler slip'));
});

test('fields: preferred printer device is optional text, map never raw-edited', () => {
  assert.ok(src.includes('id="setting-print-printer-device"'));
  assert.ok(src.includes('setField("print_printer_device", e.target.value)'));
  assert.ok(src.includes('parseCalibrationMap(form.print_calibration_json)'));
  assert.ok(!/textarea[^>]*print_calibration_json/.test(src), 'no raw JSON editing');
  assert.ok(src.includes('Saved printers:'), 'known printers are pickable chips');
  assert.ok(src.includes('applyKnownPrinter'));
});

// --- Unsaved overrides on test print / preview / ruler -------------------
test('overrides: builder emits every contract query param from the form', () => {
  for (const k of [
    'print_paper_width_mm', 'print_paper_size_mm', 'print_left_offset_mm',
    'print_margin_top_mm', 'print_margin_bottom_mm', 'print_margin_left_mm',
    'print_margin_right_mm', 'print_font_scale', 'print_contrast_mode',
    'print_scale_mode', 'print_show_logo', 'note',
  ]) {
    assert.ok(src.includes(`${k}:`), `override param ${k} missing`);
  }
  assert.ok(
    src.includes('print_show_logo: form.print_show_logo !== false ? "1" : "0"'),
    'logo override is numeric 1/0 (server parses Number(v) !== 0)',
  );
  assert.ok(src.includes('note: form.note ?? ""'), 'unsaved footer note rides along');
});

test('overrides: test print and modal preview mint with unsaved values', () => {
  assert.ok(src.includes('withCalibrationOverrides(`/print/${type}-preview/${tpl}`, form)'));
  assert.ok(src.includes('fetchSignedPrintUrl(previewPath(isThermal ? "thermal" : "a4", activeTemplate))'));
  assert.ok(src.includes('path={previewPath(previewingType, previewingTemplate.id)}'));
  assert.ok(src.includes('fetchSignedPrintUrl(previewPath(previewingType, previewingTemplate.id))'));
});

test('ruler slip: signed mint first, print-popup fallback, same overrides', () => {
  assert.ok(src.includes('withCalibrationOverrides("/print/ruler-slip", form, { template: activeTemplate })'));
  assert.ok(src.includes('await fetchSignedPrintUrl(path)'));
  assert.ok(src.includes('printUrlViaIframe(path, { title: "Ruler slip", allowTemplate: false })'));
  assert.ok(src.includes('Ruler Slip'));
});

// --- Save: new fields included, geometry v2, response verified -----------
test('save: posts calibration subset incl. new fields and geometry v2', () => {
  assert.ok(src.includes('axios.post("/api/settings", payload)'));
  assert.ok(src.includes('print_geometry_version: 2'));
  assert.ok(src.includes('payload.print_paper_size_mm'));
  assert.ok(src.includes('payload.print_left_offset_mm = clampLeftOffset'));
  assert.ok(src.includes('payload.print_printer_device = device'));
  assert.ok(src.includes('payload.print_calibration_json = JSON.stringify(map)'));
  assert.ok(src.includes('Save Calibration'));
});

test('save: unknown fields are omitted, never clobbered with defaults', () => {
  assert.ok(src.includes('if (form.print_paper_size_mm !== undefined)'));
  assert.ok(src.includes('if (form.print_left_offset_mm !== undefined)'));
  assert.ok(src.includes('if (form.print_calibration_json !== undefined)'));
  assert.ok(
    src.includes('const map = { ...parseCalibrationMap(form.print_calibration_json) }'),
    'existing per-printer entries round-trip',
  );
  assert.ok(src.includes('entry.printableWidthMm = payload.print_paper_width_mm'));
  assert.ok(src.includes('leftOffsetMm: clampLeftOffset'));
});

test('save: response is merged back and unconfirmed fields are reported', () => {
  assert.ok(src.includes('const unconfirmed = []'));
  assert.ok(src.includes('did not confirm'));
  assert.ok(src.includes('setFieldRaw(k, Number(data[k]))'));
  assert.ok(src.includes('window.dispatchEvent(new CustomEvent("settingsChanged"))'));
});

test('edits stamp geometry v2 into the form for the page-level save', () => {
  assert.ok(src.includes('setFieldRaw("print_geometry_version", 2)'));
});

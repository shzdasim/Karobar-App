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

// --- Clean page: toggle, gallery, tucked calibration, no sprawl --------
test('page: one clean structure for thermal and A4', () => {
  assert.ok(src.includes('data-testid="print-layouts-page"'));
  assert.ok(src.includes('Printer Type'));
  assert.ok(src.includes('Thermal Printer') && src.includes('A4 Printer'));
  assert.ok(src.includes('PrintTemplateGallery'));
  assert.ok(src.includes('Printer Calibration'));
  assert.ok(src.includes('<details>'), 'calibration tucked in collapsed section');
  for (const gone of ['CALIBRATION_PRESETS', 'Quick Calibration Presets',
    'Margin Top (mm)', 'Font Scale (%)', 'Scale Mode', 'thermalTemplates =']) {
    assert.ok(!src.includes(gone), `sprawl removed: ${gone}`);
  }
});

test('pills: every thermal roll width + safe content widths', () => {
  for (const v of [58, 72, 76, 80, 82.5, 110]) {
    assert.ok(src.includes(`value: ${v} }`), `paper pill ${v} missing`);
  }
  assert.ok(src.includes('68mm (safe default)'));
  assert.ok(src.includes('72mm (ruler only)'));
  assert.ok(src.includes('PAPER_SIZE_PILLS'));
  assert.ok(src.includes('setField("print_paper_size_mm", p.value)'));
  assert.ok(src.includes('Physical Paper Size (roll in the printer)'));
  assert.ok(src.includes('Type any roll width'));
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

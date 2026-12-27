'use strict';
// Print geometry contract (schema v2, 2026-12-13 print-system port).
//
// One authoritative model for every print path. Four distinct widths,
// never conflated (the old bug: custom width was BOTH @page size and
// content width, so "72mm safe" printed a 72mm page edge-to-edge and
// still clipped ~2-3mm on Malik's detailed-template receipt):
//   paperWidthMm     physical roll/sheet (80/58 thermal, 210 A4)
//   printableWidthMm what the printhead can actually ink (<= paper)
//   contentWidthMm   what the receipt layout occupies (<= printable)
//   leftOffsetMm     content origin from the PAPER left edge
//                    (centred by default + calibration offset)
//
// Setting semantics (native-windows parity): print_paper_width_mm is the
// PRINTABLE/CONTENT width, 0 = Auto. Auto = 68mm content on 80mm paper
// (48mm on 58mm) — deliberately inside the nominal 72mm head span until
// a ruler slip on the shop printer proves the true printable width.
// print_paper_size_mm = physical paper (0 Auto, 58, 80).
// Legacy values are reinterpreted, never discarded: 72 -> 72mm content
// centred on 80mm paper; 48 -> 48mm content on 58mm paper; A4 190 ->
// 190mm content on A4. print_geometry_version records the schema.

const { findCustomTemplate } = require('./printTemplates');

const GEOMETRY_SCHEMA_VERSION = 2;
const INVOICE_TEMPLATES = ['standard', 'minimal', 'detailed', 'compact', 'bold', 'barcode', 'classic', 'advanced', 'pharmacy-pro', 'professional-pharmacy', 'bold-counter', 'minimal-eco', 'fbr-framed', 'modern-colour', 'pharmacy-a4', 'spreadsheet-dense', 'letterhead', 'classic-ledger'];
const MM_PER_INCH = 25.4;
const CSS_PX_PER_INCH = 96;

const mmToMicrons = (mm) => Math.round((Number(mm) || 0) * 1000);
const mmToCssPx = (mm) => ((Number(mm) || 0) / MM_PER_INCH) * CSS_PX_PER_INCH;
const mmToInches = (mm) => (Number(mm) || 0) / MM_PER_INCH;

function clampNum(val, fallback, min, max) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
const clampInt = (v, f, min, max) => Math.round(clampNum(v, f, min, max));

function parseCalibrationJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { const p = JSON.parse(String(raw)); return p && typeof p === 'object' ? p : {}; }
  catch (_) { return {}; }
}

// Per-printer calibration: print_calibration_json maps device name ->
// {printableWidthMm, leftOffsetMm, paperSizeMm?, rightGapMm?,
// fontScale?} (the last three added by Option A; old entries without
// them stay readable). Calibration belongs to a printer, not the app;
// unknown device falls back to the global settings. Explicit unsaved
// overrides (Settings live preview / test print) always win over the
// saved per-printer entry, so the preview shows what is on screen.
function perPrinterCalibration(setting, deviceName) {
  const map = parseCalibrationJson(setting && setting.print_calibration_json);
  const key = String(deviceName !== undefined && deviceName !== null && deviceName !== ''
    ? deviceName : ((setting && setting.print_printer_device) || '')).trim();
  if (key && map[key] && typeof map[key] === 'object') return { device: key, ...map[key] };
  return null;
}

function resolvePrintGeometry(setting, opts = {}) {
  const s = { ...(setting || {}), ...(opts.overrides || {}) };
  const paper = String(opts.paper || s.printer_type || 'a4').toLowerCase() === 'thermal' ? 'thermal' : 'a4';
  const isThermal = paper === 'thermal';
  const rawTemplate = String(opts.template || (isThermal ? s.thermal_template : s.a4_template) || 'standard').toLowerCase();
  // Custom template: paper inference follows its base design.
  const customDef = findCustomTemplate(s, rawTemplate);
  const template = customDef ? customDef.base : rawTemplate;
  // Builder dimensions on a custom template override global calibration
  // (preset/custom width+height typed by the user). 0 = auto/global.
  const dims = (customDef && customDef.options && customDef.options.dimensions) || {};
  const dimPaperMm = Number(dims.paperWidthMm) > 0 ? Number(dims.paperWidthMm) : 0;
  const dimHeightMm = Number(dims.paperHeightMm) > 0 ? Number(dims.paperHeightMm) : 0;
  const dimContentMm = Number(dims.contentWidthMm) > 0 ? Number(dims.contentWidthMm) : 0;
  const hasDimOffset = dims.leftOffsetMm !== undefined && dims.leftOffsetMm !== null
    && (dimPaperMm > 0 || dimContentMm > 0);
  const warnings = [];

  const requestedWidthMm = clampInt(s.print_paper_width_mm, 0, 0, 300);
  const requestedPaperMm = clampInt(s.print_paper_size_mm, 0, 0, 300);
  const marginTopMm = clampInt(s.print_margin_top_mm, 0, 0, 40);
  let marginRightMm = clampInt(s.print_margin_right_mm, 0, 0, 40);
  const marginBottomMm = clampInt(s.print_margin_bottom_mm, isThermal ? 6 : 10, 0, 50);
  const marginLeftMm = clampInt(s.print_margin_left_mm, 0, 0, 40);
  const calibrationOffsetMm = clampNum(s.print_left_offset_mm, 0, -10, 10);
  let fontScale = clampInt(s.print_font_scale, 100, 70, 150);
  const scaleMode = String(s.print_scale_mode || 'noscale').toLowerCase();
  const contrastMode = String(s.print_contrast_mode || 'normal').toLowerCase();
  const showLogo = s.print_show_logo === undefined ? true
    : Number(s.print_show_logo) !== 0 && s.print_show_logo !== false;

  let paperWidthMm; let printableWidthMm; let contentWidthMm; let leftOffsetMm;
  const perPrinter = isThermal ? perPrinterCalibration(s, opts.deviceName) : null;
  const overrides = opts.overrides || {};
  const hasOverride = (k) => overrides[k] !== undefined && overrides[k] !== null && overrides[k] !== '';
  if (perPrinter && !hasOverride('print_margin_right_mm')
      && Number.isFinite(Number(perPrinter.rightGapMm))) {
    marginRightMm = clampInt(perPrinter.rightGapMm, marginRightMm, 0, 40);
  }
  if (perPrinter && !hasOverride('print_font_scale')
      && Number(perPrinter.fontScale) > 0) {
    fontScale = clampInt(perPrinter.fontScale, fontScale, 70, 150);
  }

  if (isThermal) {
    // Physical paper: explicit size wins; else infer from template
    // (minimal/compact are 58mm designs) or a small legacy content
    // width (48mm preset meant a 58mm roll).
    if (dimPaperMm > 0) paperWidthMm = dimPaperMm;
    else if (!hasOverride('print_paper_size_mm') && perPrinter
        && Number(perPrinter.paperSizeMm) >= 36 && Number(perPrinter.paperSizeMm) <= 130) {
      paperWidthMm = Number(perPrinter.paperSizeMm);
    } else if (requestedPaperMm >= 36 && requestedPaperMm <= 130) paperWidthMm = requestedPaperMm;
    else if (['minimal', 'compact'].includes(template)) paperWidthMm = 58;
    else if (requestedWidthMm > 0 && requestedWidthMm <= 52) paperWidthMm = 58;
    else paperWidthMm = 80;

    // Auto content: roll minus 12mm (80->68, 58->46), placed at a
    // 2mm left margin inside the left-origin head span below.
    const autoPrintableMm = Math.max(32, Math.round((paperWidthMm - 12) * 10) / 10);
    const headSpanMm = paperWidthMm - 8; // nominal head
    let wanted = dimContentMm > 0 ? dimContentMm
      : requestedWidthMm > 0 ? requestedWidthMm : autoPrintableMm;
    if (!hasOverride('print_paper_width_mm') && perPrinter
        && Number(perPrinter.printableWidthMm) > 0) {
      wanted = clampNum(perPrinter.printableWidthMm, wanted, 32, paperWidthMm - 2);
    }
    printableWidthMm = Math.max(32, Math.min(wanted, paperWidthMm - 2));
    if (wanted > paperWidthMm - 2) warnings.push(`printable width ${wanted}mm exceeds ${paperWidthMm}mm paper; clamped to ${printableWidthMm}mm`);
    const offset = hasDimOffset ? Number(dims.leftOffsetMm)
      : !hasOverride('print_left_offset_mm') && perPrinter
          && Number.isFinite(Number(perPrinter.leftOffsetMm))
        ? Number(perPrinter.leftOffsetMm) : calibrationOffsetMm;
    // Left-origin head model (Malik 2026-12-27, scale 70 still cut):
    // POS heads ink from near the paper's left edge (80mm roll:
    // ~0-72mm, 58mm: ~0-50mm), NOT centred on the roll. Centring
    // forced a 6mm/5mm blank left margin and pushed the right edge
    // to 74/53mm, past the head, cutting Amount. Now: fixed 2mm
    // base left margin + left-margin setting + move; widening the
    // print width NEVER moves the left edge; content is clamped so
    // the right edge can never pass the head span at any scale.
    // Auto: 80mm left 2 / content 68 / right 70; 58mm left 2 /
    // content 46 / right 48 (2mm spare both sides of the head).
    // Custom-template explicit offset keeps its absolute meaning.
    leftOffsetMm = hasDimOffset
      ? Math.max(0, Math.min(paperWidthMm - 30, offset))
      : Math.max(0, 2 + marginLeftMm + offset);
    const maxContentMm = Math.max(30, (hasDimOffset ? paperWidthMm : headSpanMm) - leftOffsetMm);
    contentWidthMm = Math.max(30, Math.min(
      printableWidthMm - marginLeftMm - marginRightMm, maxContentMm));
    printableWidthMm = contentWidthMm + marginLeftMm + marginRightMm;
    if (leftOffsetMm + contentWidthMm >= headSpanMm) {
      warnings.push(`right edge ${Math.round((leftOffsetMm + contentWidthMm) * 10) / 10}mm is at the nominal ${headSpanMm}mm head span (zero slack); verify with a ruler slip`);
    }
  } else {
    paperWidthMm = dimPaperMm > 0 ? dimPaperMm : 210;
    printableWidthMm = dimContentMm > 0 ? Math.min(dimContentMm, paperWidthMm - 4)
      : requestedWidthMm >= 120
        ? Math.min(requestedWidthMm, paperWidthMm - 10) : paperWidthMm - 20;
    contentWidthMm = Math.max(120, printableWidthMm - marginLeftMm - marginRightMm);
    leftOffsetMm = Math.max(0, (paperWidthMm - printableWidthMm) / 2 + marginLeftMm + calibrationOffsetMm);
  }

  const round2 = (n) => Math.round(n * 100) / 100;
  const effective = {
    paperWidthMm,
    paperHeightMm: dimHeightMm || null, // null = roll/auto height
    printableWidthMm: round2(printableWidthMm),
    contentWidthMm: round2(contentWidthMm),
    leftOffsetMm: round2(leftOffsetMm),
  };
  const requested = {
    paperWidthMm: requestedPaperMm || null,
    printableWidthMm: requestedWidthMm || null, // 0/null = Auto
    leftOffsetMm: calibrationOffsetMm,
    device: (perPrinter && perPrinter.device) || String(s.print_printer_device || '') || null,
  };

  // CSS @page declares the PHYSICAL paper only, margin 0 — Electron
  // pageSize is the single authority and must agree with this; content
  // width/offset live on body, margins are body padding. No double
  // margins, no competing authorities.
  const pageCss = dimHeightMm > 0
    ? `@page{size:${paperWidthMm}mm ${dimHeightMm}mm;margin:0;}`
    : isThermal
      ? `@page{size:${paperWidthMm}mm auto;margin:0;}`
      : `@page{size:A4 portrait;margin:0;}`;
  // Dim fix (2026-12-13): receipt text is pure #000 at weight >=600 by
  // default (renderer CSS); the contrast setting only pushes further.
  // White-on-band header text (.print-band) must stay white — forcing
  // it black on the accent band made bold/detailed headers unreadable.
  const bandKeep = '.print-band,.print-band *{color:#fff!important;-webkit-print-color-adjust:exact;print-color-adjust:exact;}';
  const contrastCss =
    contrastMode === 'extra_bold'
      ? `body,body *:not(.print-band):not(.print-band *){color:#000!important;font-weight:800!important;border-color:#000!important;}${bandKeep}`
      : contrastMode === 'high_contrast'
        ? `body,body *:not(.print-band):not(.print-band *){color:#000!important;font-weight:700!important;border-color:#000!important;}${bandKeep}`
        : '';

  return {
    schemaVersion: GEOMETRY_SCHEMA_VERSION,
    paper, template, isThermal,
    requested, effective, warnings,
    // Flat aliases (existing callers / printCalibration wrapper).
    paperWidthMm, paperHeightMm: effective.paperHeightMm, printableWidthMm: effective.printableWidthMm,
    contentWidthMm: effective.contentWidthMm, leftOffsetMm: effective.leftOffsetMm,
    widthMm: paperWidthMm,
    widthCss: `${effective.contentWidthMm}mm`,
    marginTopMm, marginRightMm, marginBottomMm, marginLeftMm,
    margins: { top: marginTopMm, right: marginRightMm, bottom: marginBottomMm, left: marginLeftMm },
    fontScale, scaleMode, contrastMode, showLogo,
    pageCss, contrastCss,
  };
}

// Meta payload Electron reads: requested AND effective geometry, so the
// shell never re-derives width from settings (the old custom-width trap
// lived in both places).
function printMetaContent(geometry, extra = {}) {
  return JSON.stringify({
    schemaVersion: geometry.schemaVersion,
    isThermal: geometry.isThermal,
    paper: geometry.paper,
    template: geometry.template,
    paperWidthMm: geometry.effective.paperWidthMm,
    requested: geometry.requested,
    effective: geometry.effective,
    scaleMode: geometry.scaleMode,
    warnings: geometry.warnings,
    ...extra,
  });
}

// Overflow check script embedded in print pages: no silent clipping.
// Flags documentElement dataset + console; Electron logs it per job.
const OVERFLOW_CHECK_SCRIPT = `<script>(function(){function check(){try{var de=document.documentElement;var overflow=Math.max(de.scrollWidth,document.body?document.body.scrollWidth:0)-de.clientWidth;de.dataset.karobarOverflowPx=String(Math.max(0,overflow));if(overflow>1&&window.console)console.warn('[print] content overflow '+overflow+'px beyond page width');}catch(_){}}if(document.readyState==='complete')check();else window.addEventListener('load',check);})();</script>`;

module.exports = {
  GEOMETRY_SCHEMA_VERSION, INVOICE_TEMPLATES,
  mmToMicrons, mmToCssPx, mmToInches,
  resolvePrintGeometry, printMetaContent, perPrinterCalibration,
  OVERFLOW_CHECK_SCRIPT,
};

// Client mirror of server/src/services/printGeometry.js (schema v2) for
// print documents built in the browser (PO forecast, barcode labels,
// dosage-sticker sample, cash-drawer report). Same contract: physical
// paper in @page (margin 0), content width + left offset on body, and a
// karobar-print-config meta Electron reads instead of re-deriving width.
// print_paper_width_mm is the printable/content width (0 = Auto:
// 68mm on 80mm paper, 48mm on 58mm); print_paper_size_mm is physical.
const clampInt = (v, f, min, max) => {
  if (v === undefined || v === null || v === "") return f;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : f;
};
const round2 = (n) => Math.round(n * 100) / 100;

export function resolvePrintGeometry(setting, opts = {}) {
  const s = { ...(setting || {}), ...(opts.overrides || {}) };
  const paper = String(opts.paper || s.printer_type || "a4").toLowerCase() === "thermal" ? "thermal" : "a4";
  const isThermal = paper === "thermal";
  const template = String(opts.template || (isThermal ? s.thermal_template : s.a4_template) || "standard").toLowerCase();
  const warnings = [];
  const requestedWidthMm = clampInt(s.print_paper_width_mm, 0, 0, 300);
  const requestedPaperMm = clampInt(s.print_paper_size_mm, 0, 0, 300);
  const margins = {
    top: clampInt(s.print_margin_top_mm, 0, 0, 40),
    right: clampInt(s.print_margin_right_mm, 0, 0, 40),
    bottom: clampInt(s.print_margin_bottom_mm, isThermal ? 6 : 10, 0, 50),
    left: clampInt(s.print_margin_left_mm, 0, 0, 40),
  };
  const offsetMm = Math.max(-10, Math.min(10, Number(s.print_left_offset_mm) || 0));
  let paperWidthMm, printableWidthMm, contentWidthMm, leftOffsetMm;
  if (isThermal) {
    if (requestedPaperMm === 58 || requestedPaperMm === 80) paperWidthMm = requestedPaperMm;
    else if (["minimal", "compact"].includes(template)) paperWidthMm = 58;
    else if (requestedWidthMm > 0 && requestedWidthMm <= 52) paperWidthMm = 58;
    else paperWidthMm = 80;
    const wanted = requestedWidthMm > 0 ? requestedWidthMm : paperWidthMm - 12;
    printableWidthMm = Math.max(32, Math.min(wanted, paperWidthMm - 2));
    if (wanted > paperWidthMm - 2) warnings.push(`printable width ${wanted}mm exceeds ${paperWidthMm}mm paper; clamped to ${printableWidthMm}mm`);
    // Left-origin head mirror of server: fixed 2mm base left margin,
    // width never moves left edge, right edge clamped inside head.
    leftOffsetMm = Math.max(0, 2 + margins.left + offsetMm);
    contentWidthMm = Math.max(30, Math.min(
      printableWidthMm - margins.left - margins.right,
      (paperWidthMm - 8) - leftOffsetMm));
    printableWidthMm = contentWidthMm + margins.left + margins.right;
  } else {
    paperWidthMm = 210;
    printableWidthMm = requestedWidthMm >= 120 ? Math.min(requestedWidthMm, 200) : 190;
    contentWidthMm = Math.max(120, printableWidthMm - margins.left - margins.right);
    leftOffsetMm = Math.max(0, (paperWidthMm - printableWidthMm) / 2 + margins.left + offsetMm);
  }
  const effective = {
    paperWidthMm, printableWidthMm: round2(printableWidthMm),
    contentWidthMm: round2(contentWidthMm), leftOffsetMm: round2(leftOffsetMm),
  };
  return {
    schemaVersion: 2, paper, template, isThermal, warnings, effective,
    requested: { paperWidthMm: requestedPaperMm || null, printableWidthMm: requestedWidthMm || null, leftOffsetMm: offsetMm, device: s.print_printer_device || null },
    paperWidthMm, printableWidthMm: effective.printableWidthMm,
    contentWidthMm: effective.contentWidthMm, leftOffsetMm: effective.leftOffsetMm,
    widthCss: `${effective.contentWidthMm}mm`,
    pageCss: isThermal ? `@page{size:${paperWidthMm}mm auto;margin:0;}` : `@page{size:A4 portrait;margin:0;}`,
    margins, fontScale: clampInt(s.print_font_scale, 100, 70, 150),
    scaleMode: String(s.print_scale_mode || "noscale").toLowerCase(),
    contrastCss: "", showLogo: s.print_show_logo === undefined ? true : Number(s.print_show_logo) !== 0,
  };
}

// Exact die-cut label/sticker geometry: paper IS the label, content is
// the label minus its own margins. Not a receipt roll — no 68/48 default.
export function resolveLabelGeometry({ paperWidthMm, paperHeightMm = null, marginLeftMm = 0, marginRightMm = 0, template = "label" } = {}) {
  const w = Math.max(15, Number(paperWidthMm) || 50);
  const content = Math.max(10, w - (Number(marginLeftMm) || 0) - (Number(marginRightMm) || 0));
  const effective = { paperWidthMm: w, printableWidthMm: round2(content), contentWidthMm: round2(content), leftOffsetMm: round2(Number(marginLeftMm) || 0) };
  return {
    schemaVersion: 2, paper: "thermal", template, isThermal: true, warnings: [], effective,
    requested: { paperWidthMm: w, printableWidthMm: round2(content), leftOffsetMm: effective.leftOffsetMm, device: null },
    paperWidthMm: w, printableWidthMm: effective.printableWidthMm,
    contentWidthMm: effective.contentWidthMm, leftOffsetMm: effective.leftOffsetMm,
    widthCss: `${effective.contentWidthMm}mm`,
    pageCss: `@page{size:${w}mm ${paperHeightMm ? `${Number(paperHeightMm)}mm` : "auto"};margin:0;}`,
    margins: { top: 0, right: Number(marginRightMm) || 0, bottom: 0, left: Number(marginLeftMm) || 0 },
    fontScale: 100, scaleMode: "noscale", contrastCss: "", showLogo: true,
  };
}

export function printMetaContent(geometry, extra = {}) {
  return JSON.stringify({
    schemaVersion: geometry.schemaVersion, isThermal: geometry.isThermal,
    paper: geometry.paper, template: geometry.template,
    paperWidthMm: geometry.effective.paperWidthMm,
    requested: geometry.requested, effective: geometry.effective,
    scaleMode: geometry.scaleMode, warnings: geometry.warnings, ...extra,
  });
}

export function printMetaTag(geometry, extra = {}) {
  const content = printMetaContent(geometry, extra).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<meta name="karobar-print-config" content="${content}">`;
}

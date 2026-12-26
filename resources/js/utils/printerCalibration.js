// Printer calibration — Option A (step-by-step) pure logic.
//
// One layman model, reconciled with the server geometry contract
// (server/src/services/printGeometry.js, schema v2):
//   paper roll        print_paper_size_mm   physical roll (80 / 58 / …)
//   print width       print_paper_width_mm  printable width the layout
//                                           is centred in (0 = Auto)
//   move left/right   print_left_offset_mm  calibration shift (- = left)
//   right safety gap  print_margin_right_mm taken OFF the print width
//   print size        print_font_scale      percent
//   content width  =  print width − left margin − right safety gap
//   left edge      =  (paper − print width) / 2 + left margin + move
//   right edge     =  left edge + content width
//
// The cut-off-Amount bug: an 80mm roll's printhead only inks ~72mm,
// and content wider than ~68mm (or shifted right) pushes the Amount
// column past the head. The one-tap fix therefore sets print width
// 72mm with a 4mm right safety gap (content 68mm), moves −3mm left
// and scales to 96% — right edge lands at 69mm, inside the 72mm head.
// (Design mock showed a 2mm gap; with content = width − gap that left
// 70mm of content, so the gap is 4mm here to keep content ≤ 68mm.)
// 58mm roll: print width 48mm, gap 2mm (content 46mm), move −2mm,
// 96% — right edge 49mm, inside the ~50mm head.

const num = (v, fallback = NaN) => {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const round1 = (n) => Math.round(n * 10) / 10;
const clamp = (v, fallback, min, max) => {
  const n = num(v, fallback);
  return Math.max(min, Math.min(max, n));
};

export const KNOWN_ROLLS_MM = [58, 72, 76, 80, 82.5, 110];

export const clampPaperSizeMm = (v) => {
  const n = num(v, 0);
  if (n === 0) return 0; // Auto
  return clamp(n, 80, 36, 130);
};
export const clampPrintWidthMm = (v, paperMm = 80) => {
  const n = num(v, 0);
  if (n === 0) return 0; // Auto
  return round1(clamp(n, 68, 32, Math.max(34, (num(paperMm, 80) || 80) - 2)));
};
export const clampMoveMm = (v) => round1(clamp(v, 0, -10, 10));
export const clampRightGapMm = (v) => round1(clamp(v, 0, 0, 12));
export const clampFontScale = (v) => Math.round(clamp(v, 100, 70, 130));

/** Nominal printhead span for a roll: 80→72, 58→50, else roll−8. */
export function headPrintableMm(rollMm) {
  const roll = num(rollMm, 80) || 80;
  return Math.max(32, round1(roll - 8));
}

/** Printable width we start from for a roll: 80→72, 58→48. */
export function fallbackPrintableMm(rollMm) {
  const roll = num(rollMm, 80) || 80;
  if (roll === 58) return 48;
  return headPrintableMm(roll);
}

/** Content width that is safe on a roll: 80→68, 58→46 (roll−12). */
export function safeContentMm(rollMm) {
  const roll = num(rollMm, 80) || 80;
  return Math.max(30, round1(roll - 12));
}

// --- Detection -------------------------------------------------------

function widthsFromText(text) {
  const out = [];
  const s = String(text || "");
  // "80 x 297 mm", "80x297mm", "Custom.80x297mm", "80 mm", "80mm roll"
  // Width of "80 x 297 mm" only — strip the pair so the 297mm height
  // is not also read as a width.
  const rest = s.replace(/(\d+(?:\.\d+)?)\s*(?:x|×)\s*\d+(?:\.\d+)?\s*mm/gi,
    (_m, w) => { out.push(Number(w)); return " "; });
  for (const m of rest.matchAll(/(\d+(?:\.\d+)?)\s*mm\b/gi)) out.push(Number(m[1]));
  return out.filter((n) => Number.isFinite(n) && n > 0);
}

function candidateWidthsMm(printer) {
  const widths = [];
  const push = (v) => { const n = num(v); if (Number.isFinite(n) && n > 0) widths.push(n); };
  const lists = [
    printer?.paperSizes, printer?.options?.paperSizes,
    printer?.media, printer?.options?.media,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list.slice(0, 24)) {
      if (entry === null || entry === undefined) continue;
      if (typeof entry === "number" || typeof entry === "string") {
        if (typeof entry === "number") push(entry > 300 ? entry / 1000 : entry);
        else widthsFromText(entry).forEach(push);
        continue;
      }
      // Microns (Chromium mediaSize), hundredths of an inch, or mm.
      if (num(entry.widthMicrons) > 0) push(num(entry.widthMicrons) / 1000);
      else if (num(entry.widthMm) > 0) push(entry.widthMm);
      else if (num(entry.width) > 0) push(num(entry.width) > 300 ? num(entry.width) / 1000 : entry.width);
      widthsFromText(entry.name || entry.label || "").forEach(push);
    }
  }
  // Chromium PrinterInfo.options is a flat string map (CUPS keys such
  // as PageSize / media). Only paper-ish keys are read.
  const options = printer?.options;
  if (options && typeof options === "object" && !Array.isArray(options)) {
    for (const [key, value] of Object.entries(options)) {
      if (!/paper|media|page.?size/i.test(key)) continue;
      if (typeof value === "string") widthsFromText(value).forEach(push);
    }
  }
  return widths;
}

function rollFromName(name) {
  const s = String(name || "");
  // POS-80, POS80, XP-58, RP80, ZJ-80, GP-58 …
  let m = s.match(/\b(?:pos|xp|rp|zj|gp|hop|bc)[-_ ]?(58|80)(?![0-9])/i);
  if (m) return Number(m[1]);
  m = s.match(/\b(58|80)\s*mm\b/i);
  if (m) return Number(m[1]);
  // Epson TM-T88 / TM-T20 / TM-T82 are 80mm; TM-P20 is 58mm.
  if (/\btm[- ]?t(?:88|20|82|70|60)(?![0-9])/i.test(s)) return 80;
  if (/\btm[- ]?p20(?![0-9])/i.test(s)) return 58;
  return null;
}

function nearestKnownRoll(widthMm) {
  let best = null;
  for (const roll of KNOWN_ROLLS_MM) {
    if (Math.abs(roll - widthMm) <= 2.5 && (best === null || Math.abs(roll - widthMm) < Math.abs(best - widthMm))) {
      best = roll;
    }
  }
  return best;
}

/**
 * Detect roll + printable width from printer info.
 * Returns { rollMm, printableMm, safeContentMm, source, isThermal }
 * with rollMm null when nothing thermal can be told (e.g. A4 printer
 * with no paper info) — the caller then asks the user / uses Auto.
 */
export function detectPrinterPaper(printer) {
  const name = `${printer?.name || ""} ${printer?.displayName || ""}`;
  const widths = candidateWidthsMm(printer || {});
  // Thermal candidates only: a 210mm A4 width is not a roll.
  const thermal = widths.filter((w) => w >= 40 && w <= 120);
  let rollMm = null;
  let source = null;
  if (thermal.length) {
    // Prefer an exact known roll; otherwise the widest thermal width
    // the driver advertises (drivers list the loaded roll size).
    const exact = thermal.map(nearestKnownRoll).filter(Boolean);
    rollMm = exact.length ? Math.max(...exact) : round1(Math.max(...thermal));
    source = "paperSizes";
  }
  if (!rollMm) {
    rollMm = rollFromName(name);
    if (rollMm) source = "name";
  }
  if (!rollMm) {
    return { rollMm: null, printableMm: null, safeContentMm: null, source: null, isThermal: false };
  }
  let printableMm = fallbackPrintableMm(rollMm);
  const stated = num(printer?.printableWidthMm ?? printer?.printableMm);
  // Trust a stated printable width only when plausible and never
  // wider than the fallback head span (a driver claiming ~80mm
  // printable on an 80mm roll is exactly the cut-off trap).
  if (Number.isFinite(stated) && stated >= rollMm - 16 && stated <= printableMm) {
    printableMm = round1(stated);
    source = `${source}+printable`;
  }
  return {
    rollMm,
    printableMm,
    safeContentMm: safeContentMm(rollMm),
    source,
    isThermal: true,
  };
}

/** Pick the printer to show first: preferred name, else default, else first. */
export function pickDetectedPrinter(printers, preferredName = "") {
  const list = Array.isArray(printers) ? printers.filter((p) => p && p.name) : [];
  if (!list.length) return null;
  const preferred = String(preferredName || "").trim().toLowerCase();
  return (
    list.find((p) => preferred && String(p.name).trim().toLowerCase() === preferred) ||
    list.find((p) => p.isDefault) ||
    list[0]
  );
}

// --- One-tap fix / reset ----------------------------------------------

/**
 * "Fix my cut-off print": settings fields that put the Amount column
 * back inside the printhead for the given roll (default 80mm).
 * Content ends ≤68mm on 80mm and ≤46mm on 58mm.
 */
export function oneTapFix(rollMm = 80) {
  const roll = clampPaperSizeMm(rollMm) || 80;
  const printWidthMm = fallbackPrintableMm(roll);
  const rightGapMm = round1(Math.max(0, printWidthMm - safeContentMm(roll)));
  return {
    print_paper_size_mm: roll,
    print_paper_width_mm: printWidthMm,
    print_left_offset_mm: roll >= 72 ? -3 : -2,
    print_margin_left_mm: 0,
    print_margin_right_mm: rightGapMm,
    print_font_scale: 96,
  };
}

/** Back to Auto: server safe defaults (68mm content on 80mm roll). */
export function resetAuto() {
  return {
    print_paper_size_mm: 0,
    print_paper_width_mm: 0,
    print_left_offset_mm: 0,
    print_margin_left_mm: 0,
    print_margin_right_mm: 0,
    print_font_scale: 100,
  };
}

// --- Effective geometry summary ----------------------------------------

function readFields(input = {}) {
  // Accept form field names or short names.
  return {
    paperSizeMm: num(input.print_paper_size_mm ?? input.paperSizeMm, 0),
    printWidthMm: num(input.print_paper_width_mm ?? input.printWidthMm ?? input.printableWidthMm, 0),
    moveMm: num(input.print_left_offset_mm ?? input.moveMm ?? input.leftOffsetMm, 0),
    marginLeftMm: num(input.print_margin_left_mm ?? input.marginLeftMm, 0),
    rightGapMm: num(input.print_margin_right_mm ?? input.rightGapMm, 0),
    fontScale: num(input.print_font_scale ?? input.fontScale, 100),
  };
}

/**
 * Mirror of the server geometry maths for the on-screen summary.
 * amountInside is true only when the content's right edge is inside
 * the (nominally centred) printhead span AND the content is no wider
 * than the safe width. The one-tap fix is stricter still: its right
 * edge (69mm on 80mm, 49mm on 58mm) is inside the head width itself.
 */
export function effectiveGeometrySummary(input = {}) {
  const f = readFields(input);
  let paperMm;
  if (f.paperSizeMm >= 36 && f.paperSizeMm <= 130) paperMm = f.paperSizeMm;
  else if (f.printWidthMm > 0 && f.printWidthMm <= 52) paperMm = 58;
  else paperMm = 80;

  const wanted = f.printWidthMm > 0 ? f.printWidthMm : safeContentMm(paperMm);
  const printWidthMm = round1(Math.max(32, Math.min(wanted, paperMm - 2)));
  const marginLeftMm = clamp(f.marginLeftMm, 0, 0, 40);
  const rightGapMm = clamp(f.rightGapMm, 0, 0, 40);
  const contentMm = round1(Math.max(30, printWidthMm - marginLeftMm - rightGapMm));
  const moveMm = clampMoveMm(f.moveMm);
  const leftMm = round1(Math.max(0, Math.min(
    paperMm - contentMm,
    (paperMm - printWidthMm) / 2 + marginLeftMm + moveMm,
  )));
  const rightEdgeMm = round1(leftMm + contentMm);
  const headMm = headPrintableMm(paperMm);
  // The head span is nominally centred on the roll (80mm roll: inks
  // roughly 4–76mm). The move-left/right calibration exists because a
  // real driver/head is often shifted from that nominal centre.
  const headRightMm = round1((paperMm + headMm) / 2);
  const safeMm = safeContentMm(paperMm);
  const warnings = [];
  if (contentMm > safeMm) {
    warnings.push(`Content ${contentMm}mm is wider than the safe ${safeMm}mm for a ${paperMm}mm roll — Amount may cut off.`);
  }
  if (rightEdgeMm > headRightMm) {
    warnings.push(`Right edge at ${rightEdgeMm}mm is past the printhead (ends ~${headRightMm}mm) — Amount will cut off.`);
  }
  if (leftMm >= 5) {
    warnings.push(`Empty space on the left (${leftMm}mm) — move the print left.`);
  }
  return {
    paperMm,
    printWidthMm,
    contentMm,
    leftMm,
    rightGapMm: round1(rightGapMm),
    moveMm,
    fontScale: clampFontScale(f.fontScale),
    rightEdgeMm,
    headPrintableMm: headMm,
    headRightMm,
    safeContentMm: safeMm,
    amountInside: rightEdgeMm <= headRightMm && contentMm <= safeMm,
    warnings,
  };
}

/** Clamp/validate a calibration field set; returns { ok, errors, value }. */
export function validateCalibration(input = {}) {
  const f = readFields(input);
  const errors = [];
  if (!(f.paperSizeMm === 0 || (f.paperSizeMm >= 36 && f.paperSizeMm <= 130))) {
    errors.push("Paper roll must be Auto or 36–130mm.");
  }
  if (f.printWidthMm < 0 || f.printWidthMm > 130) errors.push("Print width must be Auto (0) or up to 130mm.");
  if (f.moveMm < -10 || f.moveMm > 10) errors.push("Move left/right must be between −10 and +10mm.");
  if (f.rightGapMm < 0 || f.rightGapMm > 12) errors.push("Right safety gap must be 0–12mm.");
  if (f.fontScale < 70 || f.fontScale > 130) errors.push("Print size must be 70–130%.");
  const paperMm = f.paperSizeMm || 80;
  const value = {
    print_paper_size_mm: clampPaperSizeMm(f.paperSizeMm),
    print_paper_width_mm: clampPrintWidthMm(f.printWidthMm, paperMm),
    print_left_offset_mm: clampMoveMm(f.moveMm),
    print_margin_left_mm: round1(clamp(f.marginLeftMm, 0, 0, 40)),
    print_margin_right_mm: clampRightGapMm(f.rightGapMm),
    print_font_scale: clampFontScale(f.fontScale),
  };
  return { ok: errors.length === 0, errors, value };
}

// --- Per-printer profile (print_calibration_json entry) -----------------
// Old entries { printableWidthMm, leftOffsetMm } stay readable; new
// entries also carry paperSizeMm, rightGapMm and fontScale.

export function calibrationEntryFromForm(form = {}) {
  const { value } = validateCalibration(form);
  const entry = { leftOffsetMm: value.print_left_offset_mm };
  if (value.print_paper_width_mm > 0) entry.printableWidthMm = value.print_paper_width_mm;
  if (value.print_paper_size_mm > 0) entry.paperSizeMm = value.print_paper_size_mm;
  entry.rightGapMm = value.print_margin_right_mm;
  entry.fontScale = value.print_font_scale;
  return entry;
}

export function formFieldsFromCalibrationEntry(entry = {}) {
  const fields = {};
  if (num(entry.printableWidthMm) > 0) fields.print_paper_width_mm = clampPrintWidthMm(entry.printableWidthMm, entry.paperSizeMm || 80);
  if (Number.isFinite(num(entry.leftOffsetMm))) fields.print_left_offset_mm = clampMoveMm(entry.leftOffsetMm);
  if (num(entry.paperSizeMm) > 0) fields.print_paper_size_mm = clampPaperSizeMm(entry.paperSizeMm);
  if (Number.isFinite(num(entry.rightGapMm))) fields.print_margin_right_mm = clampRightGapMm(entry.rightGapMm);
  if (Number.isFinite(num(entry.fontScale))) fields.print_font_scale = clampFontScale(entry.fontScale);
  return fields;
}

'use strict';
// Purchase-invoice OCR learning (Phase 3, 2026-12-23): supplier layout
// templates + correction learning. Pure helpers (DB lives in review.js).
//
// Safety rules:
// - A template is learned ONLY from a human-confirmed review (Apply),
//   never from a raw scan. It remembers layout facts (format, which tax
//   columns this supplier prints, advance-tax rate, printed supplier
//   name) — never prices/quantities.
// - Corrections: only STABLE corrections auto-apply next time (the OCR
//   misread of a product name for this supplier, e.g. ZENTH -> ZENITH).
//   Money/qty/batch corrections are invoice-specific: they are recorded
//   for accuracy stats and surfaced as a "corrected before — check" hint,
//   never silently applied to a new invoice's money.
const { normalizeName } = require('./productMatch');

const CORRECTION_FIELDS = [
  'invoice_name', 'mrp', 'tp', 'qty', 'bonus', 'batch', 'expiry',
  'amount', 'disc_pct', 'disc_amt', 'gst', 'add_gst', 'adv', 'net', 'product_id',
];
// Fields whose correction is a property of the supplier's print/OCR,
// not of one invoice's amounts.
const STABLE_FIELDS = new Set(['invoice_name']);

function supplierNameKey(name) {
  return String(name || '').toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, ' ')
    .replace(/\b(PRIVATE|PVT|LIMITED|LTD|THE|AND)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Layout profile from a human-confirmed review. rows = final reviewed
 * rows, invoice = final header. Advance-tax rate is derived from the
 * confirmed invoice advance tax over row net sum (Premier: 0.5% of net).
 */
function templateProfile({ format = null, invoice = {}, rows = [] } = {}) {
  const netSum = rows.reduce((s, r) => s + (Number(r.net) || 0), 0);
  const advTotal = invoice.advance_tax != null
    ? Number(invoice.advance_tax)
    : rows.reduce((s, r) => s + (Number(r.adv) || 0), 0);
  const has = (k) => rows.some((r) => Number(r[k]) > 0);
  return {
    format,
    columns: [
      'invoice_name',
      ...(rows.some((r) => r.mrp != null) ? ['mrp'] : []),
      'tp', 'qty',
      ...(rows.some((r) => Number(r.bonus) > 0) ? ['bonus'] : []),
      ...(rows.some((r) => r.batch) ? ['batch', 'expiry'] : []),
      'amount',
      ...(has('disc_pct') ? ['disc_pct'] : []),
      ...(has('gst') ? ['gst'] : []),
      ...(has('further') ? ['further'] : []),
      ...(has('add_gst') ? ['add_gst'] : []),
      ...(advTotal > 0 ? ['adv'] : []),
      'net',
    ],
    has_gst: has('gst'),
    has_further: has('further'),
    has_add_gst: has('add_gst'),
    has_advance_tax: advTotal > 0,
    // Rate as a fraction of net (0.005 = 0.5%); null when not printed.
    advance_tax_rate: advTotal > 0 && netSum > 0
      ? Math.round((advTotal / netSum) * 100000) / 100000 : null,
    typical_rows: rows.length,
  };
}

function valuesEqual(a, b) {
  if (a == null && b == null) return true;
  if (a == null || b == null) return String(a ?? '') === String(b ?? '');
  const na = Number(a); const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) &&
      String(a).trim() !== '' && String(b).trim() !== '') {
    return Math.abs(na - nb) <= 0.005;
  }
  return String(a).trim().toUpperCase() === String(b).trim().toUpperCase();
}

/** Field-level diffs between scanned row and human-corrected row. */
function diffCorrections(scanned = {}, corrected = {}) {
  const out = [];
  for (const field of CORRECTION_FIELDS) {
    if (!valuesEqual(scanned[field], corrected[field])) {
      out.push({
        field,
        scanned_value: scanned[field] == null ? null : String(scanned[field]),
        corrected_value: corrected[field] == null ? null : String(corrected[field]),
      });
    }
  }
  return out;
}

/**
 * Apply learned corrections to freshly parsed rows (before matching).
 * corrections: [{normalized, field, scanned_value, corrected_value,
 * times_seen}] for this supplier. Stable name corrections rewrite the
 * invoice name (flagged); other fields become check-hints only.
 * Returns {rows, applied, hints} — rows are copies, input untouched.
 */
function applyCorrections(rows, corrections = []) {
  const byKey = new Map();
  for (const c of corrections) {
    byKey.set(`${c.normalized}|${c.field}|${String(c.scanned_value ?? '').toUpperCase()}`, c);
  }
  let applied = 0;
  let hints = 0;
  const out = rows.map((row) => {
    const normalized = normalizeName(row.invoice_name).raw;
    const flags = [...(row.flags || [])];
    let invoiceName = row.invoice_name;
    for (const c of corrections) {
      if (c.normalized !== normalized) continue;
      if (STABLE_FIELDS.has(c.field) &&
          valuesEqual(row[c.field], c.scanned_value) && c.corrected_value) {
        invoiceName = c.corrected_value;
        applied += 1;
        flags.push(
          `learned correction: name "${c.scanned_value}" -> "${c.corrected_value}" ` +
          `(confirmed ${c.times_seen}x for this supplier)`);
      } else if (!STABLE_FIELDS.has(c.field) && c.field !== 'product_id') {
        // Same product + field corrected before: warn, never auto-apply
        // another invoice's money/qty/batch.
        hints += 1;
        flags.push(
          `you corrected ${c.field} for this product before ` +
          `(${c.scanned_value ?? 'blank'} -> ${c.corrected_value ?? 'blank'}, ${c.times_seen}x) — check it`);
      }
    }
    return { ...row, invoice_name: invoiceName, flags };
  });
  return { rows: out, applied, hints };
}

module.exports = {
  CORRECTION_FIELDS, STABLE_FIELDS, supplierNameKey,
  templateProfile, diffCorrections, applyCorrections, valuesEqual, r2,
};

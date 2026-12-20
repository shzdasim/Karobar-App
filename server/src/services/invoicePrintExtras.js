// Permanent invoice print extras (Malik, 2026-12-20):
//  - every invoice template (A4 + thermal, print + share PDF) carries a
//    per-item Discount % column: Item | Qty | Price | Disc % | Amount
//  - every invoice carries the software credit footer at the bottom.
// Neither is a template option: custom templates, section reordering or
// the Discount toggle must never remove them.
const SOFTWARE_FOOTER = 'Software created by Malik Asim Shahzad, Software Engineer | 03047674787';

// Per-item discount percent for display. Items carry discPct from the
// document builders; fall back to deriving it from qty/price/sub so a
// builder that forgets the field still prints the true percentage
// instead of a blank column. Totals are never recomputed from this.
function itemDiscPct(it) {
  const direct = Number(it?.discPct ?? it?.item_discount_percentage);
  if (Number.isFinite(direct) && direct !== 0) return direct;
  const qty = Number(it?.qty ?? it?.packQty ?? 0);
  const price = Number(it?.price ?? it?.packPrice ?? 0);
  const sub = Number(it?.sub ?? it?.sub_total ?? NaN);
  const gross = qty * price;
  if (gross > 0 && Number.isFinite(sub) && sub < gross - 0.004) {
    return Math.round(((gross - sub) / gross) * 10000) / 100;
  }
  return Number.isFinite(direct) ? direct : 0;
}

// "13", "8.83", "0" — no trailing zeros, never blank.
function formatDiscPct(it) {
  const pct = itemDiscPct(it);
  const rounded = Math.round(pct * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(2).replace(/0$/, '')}%`;
}

// Arabic-script (Urdu) detection: Helvetica has no Urdu glyphs and
// pdfkit renders it as mojibake, so Urdu text must use Tahoma.
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const hasArabic = (v) => ARABIC_RE.test(String(v ?? ''));

module.exports = { SOFTWARE_FOOTER, itemDiscPct, formatDiscPct, hasArabic };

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
  // An explicitly carried percentage wins — including an explicit 0.
  // The old `direct !== 0` check let an explicit 0% fall through to
  // the qty/price/sub derivation, printing a discount the document
  // builder had deliberately zeroed (full-page test). A negative
  // percentage is a markup, not a discount: the Disc % column shows
  // 0% (the higher amount already shows in the line total).
  const raw = it?.discPct ?? it?.item_discount_percentage;
  if (raw !== undefined && raw !== null && raw !== '') {
    const direct = Number(raw);
    if (Number.isFinite(direct)) return Math.min(100, Math.max(0, direct));
  }
  const qty = Number(it?.qty ?? it?.packQty ?? 0);
  const price = Number(it?.price ?? it?.packPrice ?? 0);
  const sub = Number(it?.sub ?? it?.sub_total ?? NaN);
  const gross = qty * price;
  if (gross > 0 && Number.isFinite(sub) && sub < gross - 0.004) {
    return Math.min(100, Math.max(0, Math.round(((gross - sub) / gross) * 10000) / 100));
  }
  return 0;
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



// --- Urdu / Arabic-script print rendering ---------------------------
// PDFKit/fontkit shapes Arabic glyphs but its paragraph wrapper is
// LTR: on thermal paper it orphaned the last word of a sentence
// ("ہے۔" / "ہوگی۔" alone on a line, Malik's SI-057034), glued the
// number to the previous word ("تبدیلی7") and collapsed spaces
// around punctuation ("شکریہ۔کا"), so the footer read as nonsense.
// The PDF renderer therefore wraps logical-order tokens itself and
// places each token explicitly right-to-left (see pdfGenerator.js).
// These pure helpers own the text rules so they are unit-testable.

// Normalize only print-hostile spacing/controls; wording is never
// changed. Bidi controls and zero-width joiners from pasted text can
// render as boxes in Tahoma; Urdu punctuation glued to the next word
// or a digit glued to an Urdu word gets its missing space back.
function normalizeArabicText(value) {
  return String(value ?? '')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\u200c/g, '')
    .replace(/([۔،؛؟!])(?=[\u0600-\u06ff])/g, '$1 ')
    .replace(/([\u0600-\u06ff])(?=[0-9])/g, '$1 ')
    .replace(/([0-9])(?=[\u0600-\u06ff])/g, '$1 ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

const isArabicToken = (token) => hasArabic(token);

// Wrap one logical-order paragraph into lines that fit `width`.
// `measure(token)` returns the token's printed width; `spaceWidth`
// is the explicit gap placed between tokens. A final line holding a
// single short token pulls one token down from the previous line
// when it fits, so a sentence never ends with an orphan word.
function wrapArabicParagraph(text, width, measure, spaceWidth) {
  const lines = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const tokens = normalizeArabicText(rawLine).split(' ').filter(Boolean);
    if (!tokens.length) continue;
    const wrapped = [];
    let line = [];
    let lineWidth = 0;
    for (const token of tokens) {
      const tokenWidth = measure(token);
      const added = line.length ? spaceWidth + tokenWidth : tokenWidth;
      if (line.length && lineWidth + added > width) {
        wrapped.push(line);
        line = [token];
        lineWidth = tokenWidth;
      } else {
        line.push(token);
        lineWidth += added;
      }
    }
    if (line.length) wrapped.push(line);
    // Orphan control: last line = one token, previous line can spare
    // its last token and the pair still fits.
    if (wrapped.length > 1) {
      const last = wrapped[wrapped.length - 1];
      const prev = wrapped[wrapped.length - 2];
      if (last.length === 1 && prev.length > 2) {
        const moved = prev[prev.length - 1];
        const pairWidth = measure(moved) + spaceWidth + measure(last[0]);
        if (pairWidth <= width) {
          prev.pop();
          last.unshift(moved);
        }
      }
    }
    lines.push(...wrapped);
  }
  return lines;
}

// Group a wrapped line's logical tokens into direction runs. Arabic
// tokens are individual RTL runs; consecutive Latin/digit tokens form
// one LTR run so "7 days" or an English phrase keeps its order while
// the runs themselves are placed right-to-left.
function arabicLineRuns(tokens) {
  const runs = [];
  for (const token of tokens) {
    const rtl = isArabicToken(token);
    const last = runs[runs.length - 1];
    if (!rtl && last && !last.rtl) last.tokens.push(token);
    else runs.push({ rtl, tokens: [token] });
  }
  return runs;
}

module.exports = { SOFTWARE_FOOTER, itemDiscPct, formatDiscPct, hasArabic, normalizeArabicText, wrapArabicParagraph, arabicLineRuns };

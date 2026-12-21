// Zero/empty totals-row omission (Malik, 2026-12-14): print templates
// must only print bottom/totals fields that have a value. A row whose
// value is zero, empty or null is omitted entirely — no blank labels.
// The grand total (and other document-defining bold totals such as a
// payment Amount or a ledger Closing balance) always prints, even at
// zero. Shared by the HTML renderer (printPreviews.js), the share PDF
// (pdfGenerator.js) and the share HTML (routes/misc.js) so every
// thermal/A4/custom/share output follows the same rule.
//
// Bottom discount is amount-only (Malik, 2026-12-21): a totals label
// such as "Bill discount (8.16%)" prints as "Bill discount" beside
// "-Rs. 80.00". Per-item Disc % in invoice rows is separate and stays.
function normalizeTotalsLabel(label) {
  const text = String(label ?? '');
  if (!/discount/i.test(text)) return text;
  return text
    .replace(/\s*\(\s*-?\d+(?:\.\d+)?\s*%\s*\)/g, '')
    .replace(/\s*@\s*-?\d+(?:\.\d+)?\s*%/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const KEEP_ZERO_LABEL = /^(grand\s+)?total$|^amount$|closing balance|variance|difference|retail value/i;
// Identifier rows are not money: a member/claim number prints as-is.
const IDENTIFIER_LABEL = /member no|pre-auth|claim no/i;

function parseRowValue(v) {
  const text = String(v ?? '').replace(/<[^>]*>/g, '').trim();
  if (!text || !/\d/.test(text)) return null;
  const m = text.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

// rows: [label, value, bold?] (extra elements preserved).
function filterZeroTotalsRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const totalRow = list.find(([k]) => /^(grand\s+)?total$/i
    .test(String(k ?? '').replace(/<[^>]*>/g, '').trim()));
  const totalValue = totalRow ? parseRowValue(totalRow[1]) : null;
  const remainingRow = list.find(([k]) => /remaining|balance payable/i.test(String(k ?? '')));
  const remainingValue = remainingRow ? parseRowValue(remainingRow[1]) : null;
  return list.map((row) => [normalizeTotalsLabel(row[0]), ...row.slice(1)]).filter(([k, v, bold]) => {
    const label = String(k ?? '').replace(/<[^>]*>/g, '').trim();
    const valueText = String(v ?? '').replace(/<[^>]*>/g, '').trim();
    if (!label || !valueText) return false;
    if (IDENTIFIER_LABEL.test(label)) return true;
    const n = parseRowValue(v);
    if (n === null) return true; // non-numeric value with content
    if (Math.abs(n) < 0.005) {
      return Boolean(bold) || KEEP_ZERO_LABEL.test(label);
    }
    // Gross identical to Total is a duplicate line when nothing was
    // adjusted; it only earns its place when discount/tax/charges
    // make it differ from the total.
    if (/^gross$/i.test(label) && totalValue !== null
      && Math.abs(n - totalValue) < 0.005) return false;
    // Outstanding/total-due identical to this bill's remaining is the
    // same figure twice (previous balance is zero).
    if (/outstanding|total due/i.test(label) && remainingValue !== null
      && Math.abs(n - remainingValue) < 0.005) return false;
    return true;
  });
}

module.exports = { filterZeroTotalsRows, parseRowValue, normalizeTotalsLabel };

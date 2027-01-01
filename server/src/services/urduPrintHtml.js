// Server-side Urdu sale-invoice print (fix E-B1, 2026-12-27): the real
// signed print route (GET /api/sale-invoices/:id/print?lang=urdu|both)
// renders this HTML from the SAME invoicePrintPayload the Urdu
// Printing page previews, so totals are identical to the English
// document by construction. Mirrors resources/js/utils/urduPrint.js
// urduInvoiceHtml (RTL, Nastaliq body / Naskh headings, English
// digits always, product names English exactly as on the pack).
'use strict';

const URDU_FONT_BODY =
  '"Jameel Noori Nastaleeq", "Noto Nastaliq Urdu", "Noto Naskh Arabic", Tahoma, sans-serif';
const URDU_FONT_HEADING =
  '"Noto Naskh Arabic", "Jameel Noori Nastaleeq", Tahoma, sans-serif';

const esc = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');
const money = (v) => Number(v || 0).toLocaleString('en-US', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const qtyFmt = (v) => {
  const n = Number(v || 0);
  return Number.isInteger(n) ? String(n)
    : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
};
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// lang query values (english|urdu|both, also en|ur) -> 'en'|'ur'|'both'|null
function normalizePrintLang(value) {
  const s = String(value || '').trim().toLowerCase();
  if (['ur', 'urdu'].includes(s)) return 'ur';
  if (['both', 'en_ur', 'ur_en', 'english_urdu'].includes(s)) return 'both';
  if (['en', 'english'].includes(s)) return 'en';
  return null;
}

function heading(ur, en, language) {
  if (language === 'both') return `${esc(ur)}<br><span class="en">${esc(en)}</span>`;
  if (language === 'en') return esc(en);
  return esc(ur);
}

// payload = distributionModule4.invoicePrintPayload() output.
// paper: 'a4' | 'thermal' (58mm setting arrives as thermal + large font).
function urduInvoicePrintHtml(payload = {}, { language = 'ur', paper = 'a4', fontScale = 100 } = {}) {
  const lang = language === 'both' ? 'both' : 'ur';
  const thermal = paper === 'thermal';
  const widthMm = 80;
  // Content inside the printable head span (68mm on 80mm roll, 190mm
  // A4) — same geometry as printGeometry.js; the old 76mm sheet
  // clipped both edges on the shop thermal printer.
  const contentMm = thermal ? 68 : 190;
  const base = (thermal ? 11 : 14) * (Number(fontScale) || 100) / 100;
  const cellPad = thermal ? '3px 2px' : '5px 6px';
  const inv = payload.invoice || {};
  const shop = payload.shop || {};
  const cust = payload.customer || {};
  const totals = payload.totals || {};
  const items = Array.isArray(payload.items) ? payload.items : [];
  const schemeNote = (payload.scheme_tags || [])
    .map((t) => (typeof t === 'string' ? t : (t?.label || t?.scheme_name || t?.name || '')))
    .filter(Boolean).join(' · ');

  const rows = items.map((it, i) => {
    const lineDiscount = r2(Number(it.quantity || 0) * Number(it.price || 0)
      - Number(it.sub_total || 0));
    return `<tr>
    <td class="num">${i + 1}</td>
    <td class="prod">${esc(it.product_name || '')}
      ${it.batch_number ? `<br><span class="en">Batch ${esc(it.batch_number)}${it.expiry ? ` · Exp ${esc(it.expiry)}` : ''}</span>` : ''}</td>
    <td class="num">${qtyFmt(it.quantity)}</td>
    <td class="num">${qtyFmt(it.bonus ?? 0)}</td>
    <td class="num">${money(it.price)}</td>
    <td class="num">${money(lineDiscount)}</td>
    <td class="num">${money(it.sub_total)}</td>
  </tr>`;
  }).join('');

  const body = `<div style="text-align:center">
    <h1>${esc(shop.name || '')}</h1>
    ${shop.address ? `<div>${esc(shop.address)}</div>` : ''}
    ${shop.phone ? `<div class="num">${esc(shop.phone)}</div>` : ''}
    ${shop.drug_licence_no ? `<div>${heading('لائسنس نمبر', 'Licence No.', lang)}: <span class="num">${esc(shop.drug_licence_no)}</span></div>` : ''}
    ${shop.ntn_no ? `<div>NTN: <span class="num">${esc(shop.ntn_no)}</span></div>` : ''}
  </div>
  <h2 style="text-align:center">${heading('فروخت کا بل', 'Sale Invoice', lang)}</h2>
  <div class="meta">
    <div>${heading('بل نمبر', 'Invoice No.', lang)}: <span class="num">${esc(inv.posted_number || inv.id || '')}</span></div>
    <div>${heading('تاریخ', 'Date', lang)}: <span class="num">${esc(inv.date || '')}</span></div>
  </div>
  <div>
    <div>${heading('گاہک', 'Customer', lang)}: ${esc(cust.display_name_urdu || cust.urdu_name || cust.name || '')}</div>
    ${(cust.display_address_urdu || cust.urdu_address || cust.address) ? `<div>${esc(cust.display_address_urdu || cust.urdu_address || cust.address)}</div>` : ''}
    ${cust.licence_no ? `<div>${heading('لائسنس نمبر', 'Licence No.', lang)}: <span class="num">${esc(cust.licence_no)}</span></div>` : ''}
    ${cust.ntn ? `<div>NTN: <span class="num">${esc(cust.ntn)}</span></div>` : ''}
    ${cust.town_name ? `<div>${heading('شہر / علاقہ', 'Town / Area', lang)}: ${esc(cust.town_name)}</div>` : ''}
    ${cust.salesman_name ? `<div>${heading('سیلز مین', 'Salesman', lang)}: ${esc(cust.salesman_name)}</div>` : ''}
  </div>
  <table class="items"><colgroup><col style="width:6%"><col style="width:33%"><col style="width:10%"><col style="width:10%"><col style="width:13%"><col style="width:12%"><col style="width:16%"></colgroup><thead><tr>
    <th>${heading('نمبر', 'No.', lang)}</th>
    <th>${heading('دوائی کا نام', 'Product', lang)}</th>
    <th>${heading('مقدار', 'Qty', lang)}</th>
    <th>${heading('بونس', 'Bonus', lang)}</th>
    <th>${heading('ریٹ', 'Rate', lang)}</th>
    <th>${heading('رعایت', 'Discount', lang)}</th>
    <th>${heading('رقم', 'Amount', lang)}</th>
  </tr></thead><tbody>${rows}</tbody></table>
  ${schemeNote ? `<div class="scheme-note">${esc(schemeNote)}</div>` : ''}
  <table class="totals"><tbody>
    <tr><td>${heading('کل رقم', 'Subtotal', lang)}</td><td class="num">${money(totals.gross_amount ?? inv.gross_amount ?? totals.total)}</td></tr>
    <tr><td>${heading('رعایت', 'Discount', lang)}</td><td class="num">${money(totals.discount ?? 0)}</td></tr>
    ${Number(totals.tax_amount || 0) > 0 ? `<tr><td>${heading('ٹیکس', 'Tax', lang)}</td><td class="num">${money(totals.tax_amount)}</td></tr>` : ''}
    <tr class="grand"><td>${heading('مجموعی رقم', 'Grand Total', lang)}</td><td class="num">Rs ${money(totals.total ?? inv.total)}</td></tr>
    ${totals.show_previous_balance ? `<tr><td>${heading('پچھلا بقایا', 'Previous Balance', lang)}</td><td class="num">${money(totals.previous_balance ?? 0)}</td></tr>` : ''}
    <tr><td>${heading('ادا شدہ', 'Paid', lang)}</td><td class="num">${money(totals.received ?? inv.total_receive ?? 0)}</td></tr>
    <tr class="collect"><td>وصول کرنا ہے${lang === 'both' ? ' <span class="en">To Collect</span>' : ''}</td>
      <td class="num">Rs ${money(totals.to_collect ?? totals.total ?? inv.total)}</td></tr>
  </tbody></table>
  <div class="sign">
    <div>${heading('گاہک کے دستخط', 'Customer Signature', lang)}</div>
    <div>${heading('سپلائی مین کے دستخط', 'Supply Man Signature', lang)}</div>
  </div>`;

  return `<!DOCTYPE html>
<html lang="ur" dir="rtl"><head><meta charset="utf-8">
<title>Urdu Invoice ${esc(inv.posted_number || '')}</title>
<style>
  @page { size: ${thermal ? `${widthMm}mm auto` : 'A4'}; margin: ${thermal ? '0' : '10mm'}; }
  * { box-sizing: border-box; }
  body { font-family: ${URDU_FONT_BODY}; direction: rtl; text-align: right;
    color: #111; background: #fff; margin: 0; font-size: ${base}px; line-height: 2.05; }
  .sheet { width: ${contentMm}mm; max-width: 100%; margin: 0 auto;
    padding: ${thermal ? '2mm 0 4mm' : '0'}; overflow: visible; }
  h1 { font-size: ${base * 1.5}px; margin: 0; line-height: 2; overflow-wrap: anywhere; }
  h2 { font-size: ${base * 1.15}px; margin: 4px 0; line-height: 1.95; }
  table { width: 100%; max-width: 100%; border-collapse: collapse; margin-top: 8px;
    table-layout: fixed; }
  th { font-family: ${URDU_FONT_HEADING}; font-weight: 700; text-align: right;
    border-bottom: 2px solid #111; padding: ${cellPad}; line-height: 1.9;
    overflow-wrap: anywhere; }
  td { padding: ${cellPad}; border-bottom: 1px solid #ddd; vertical-align: top;
    line-height: 1.95; overflow-wrap: anywhere; }
  th .en, td .en { font-family: Arial, sans-serif; font-size: 0.78em; color: #444; }
  .num { direction: ltr; unicode-bidi: embed; text-align: left;
    font-family: Arial, sans-serif; white-space: nowrap; font-size: 0.94em; }
  .prod { direction: ltr; text-align: left; font-family: Arial, sans-serif;
    overflow-wrap: anywhere; word-break: break-word; }
  .totals { margin-top: 10px; margin-right: auto; width: ${thermal ? '100%' : '55%'}; }
  .totals td { border-bottom: none; padding: ${thermal ? '2px' : '3px 6px'}; }
  .grand { font-weight: 700; border-top: 2px solid #111; font-size: 1.12em; }
  .collect { font-weight: 700; font-size: 1.15em; }
  .meta { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .sign { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 36px; }
  .sign div { border-top: 1px solid #111; padding-top: 4px; min-width: 32%; text-align: center; }
  .scheme-note { margin-top: 6px; }
</style></head><body><div class="sheet" dir="rtl">${body}</div></body></html>`;
}

module.exports = { normalizePrintLang, urduInvoicePrintHtml };

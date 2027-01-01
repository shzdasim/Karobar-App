// Full Urdu print templates (Module 4, Malik-approved design):
// distribution invoice A4 + thermal 80mm, recovery sheet, customer
// ledger, stock report — proper RTL, Nastaliq body / Naskh table
// headings (Nastaliq ascenders clip in small table headers), English
// digits always, product names English exactly as on the pack.
// Template-only: every amount comes from the caller unchanged, so
// Urdu totals are identical to the English document by construction.
// "both" prints Urdu + English headings together.

export const URDU_FONT_BODY =
  '"Jameel Noori Nastaleeq", "Noto Nastaliq Urdu", "Noto Naskh Arabic", Tahoma, sans-serif';
export const URDU_FONT_HEADING =
  '"Noto Naskh Arabic", "Jameel Noori Nastaleeq", Tahoma, sans-serif';

const esc = (v) => String(v ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");

// English digits always (Rs 9,500) — never Urdu numerals, so totals
// can never be misread against pack/licence numbers.
export function fmtEnglishDigits(value, decimals = 2) {
  const n = Number(value || 0);
  return n.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}
const money = (v) => fmtEnglishDigits(v, 2);
const qty = (v) => {
  const n = Number(v || 0);
  return Number.isInteger(n) ? String(n) : fmtEnglishDigits(n, 2).replace(/0+$/, "").replace(/\.$/, "");
};

function heading(ur, en, language) {
  if (language === "both") return `${esc(ur)}<br><span class="en">${esc(en)}</span>`;
  if (language === "en") return esc(en);
  return esc(ur);
}

function shell({ title, paper, language, fontScale = 100, body }) {
  const thermal = paper === "thermal80" || paper === "thermal58";
  const widthMm = paper === "thermal58" ? 58 : thermal ? 80 : 210;
  // Content sits INSIDE the printable head span, same geometry as the
  // English print contract (printGeometry.js): 68mm on an 80mm roll,
  // 48mm on 58mm, 190mm on A4. The old widthMm-4 sheet (76/54mm)
  // printed past the head and clipped both edges on the shop printer.
  const contentMm = paper === "thermal58" ? 48 : thermal ? 68 : 190;
  const base = (thermal ? 11 : 14) * (Number(fontScale) || 100) / 100;
  const cellPad = thermal ? "3px 2px" : "5px 6px";
  return `<!DOCTYPE html>
<html lang="ur" dir="rtl"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<style>
  @page { size: ${thermal ? `${widthMm}mm auto` : "A4"}; margin: ${thermal ? "0" : "10mm"}; }
  * { box-sizing: border-box; }
  body { font-family: ${URDU_FONT_BODY}; direction: rtl; text-align: right;
    color: #111; background: #fff; margin: 0; font-size: ${base}px; line-height: 2.05; }
  .sheet { width: ${contentMm}mm; max-width: 100%; margin: 0 auto;
    padding: ${thermal ? "2mm 0 4mm" : "0"}; overflow: visible; }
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
  .totals { margin-top: 10px; margin-right: auto; width: ${thermal ? "100%" : "55%"}; }
  .totals td { border-bottom: none; padding: ${thermal ? "2px" : "3px 6px"}; }
  .grand { font-weight: 700; border-top: 2px solid #111; font-size: 1.12em; }
  .collect { font-weight: 700; font-size: 1.15em; }
  .meta { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .sign { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 36px; }
  .sign div { border-top: 1px solid #111; padding-top: 4px; min-width: 32%; text-align: center; }
  .scheme-note { margin-top: 6px; }
  .muted { color: #555; font-size: 0.9em; }
</style></head><body><div class="sheet" dir="rtl">${body}</div></body></html>`;
}

function shopHeader(data, language) {
  const shop = data.shop || {};
  return `<div style="text-align:center">
    <h1>${esc(shop.urdu_name || shop.name || "")}</h1>
    ${shop.address ? `<div>${esc(shop.urdu_address || shop.address)}</div>` : ""}
    ${shop.phone ? `<div class="num">${esc(shop.phone)}</div>` : ""}
    ${shop.licence_no ? `<div>${heading("لائسنس نمبر", "Licence No.", language)}: <span class="num">${esc(shop.licence_no)}</span></div>` : ""}
    ${shop.ntn ? `<div>NTN: <span class="num">${esc(shop.ntn)}</span></div>` : ""}
  </div>`;
}

// Invoice A4 / thermal 80mm (58mm = large font setting upstream).
// data: {shop, customer:{name,urdu_name,address,urdu_address,
// licence_no,ntn,town,salesman}, invoice:{number,date,items:[{name,
// batch,expiry,qty,bonus,rate,discount,amount,scheme_note}], subtotal,
// discount,total,previous_balance,paid,to_collect}, language,
// fontScale, paper}
export function urduInvoiceHtml(data = {}) {
  const language = data.language || "ur";
  const inv = data.invoice || {};
  const cust = data.customer || {};
  const items = Array.isArray(inv.items) ? inv.items : [];
  const rows = items.map((it, i) => `<tr>
    <td class="num">${i + 1}</td>
    <td class="prod">${esc(it.name || it.product_name || "")}
      ${it.batch ? `<br><span class="en">Batch ${esc(it.batch)}${it.expiry ? ` · Exp ${esc(it.expiry)}` : ""}</span>` : ""}
      ${it.scheme_note ? `<br><span dir="rtl">${esc(it.scheme_note)}</span>` : ""}</td>
    <td class="num">${qty(it.qty ?? it.quantity)}</td>
    <td class="num">${qty(it.bonus ?? 0)}</td>
    <td class="num">${money(it.rate ?? it.price)}</td>
    <td class="num">${money(it.discount ?? 0)}</td>
    <td class="num">${money(it.amount ?? it.total)}</td>
  </tr>`).join("");
  const body = `${shopHeader(data, language)}
  <h2 style="text-align:center">${heading("فروخت کا بل", "Sale Invoice", language)}</h2>
  <div class="meta">
    <div>${heading("بل نمبر", "Invoice No.", language)}: <span class="num">${esc(inv.number || inv.posted_number || "")}</span></div>
    <div>${heading("تاریخ", "Date", language)}: <span class="num">${esc(inv.date || "")}</span></div>
  </div>
  <div>
    <div>${heading("گاہک", "Customer", language)}: ${esc(cust.urdu_name || cust.name || "")}</div>
    ${(cust.urdu_address || cust.address) ? `<div>${esc(cust.urdu_address || cust.address)}</div>` : ""}
    ${cust.licence_no ? `<div>${heading("لائسنس نمبر", "Licence No.", language)}: <span class="num">${esc(cust.licence_no)}</span></div>` : ""}
    ${cust.ntn ? `<div>NTN: <span class="num">${esc(cust.ntn)}</span></div>` : ""}
    ${cust.town ? `<div>${heading("شہر / علاقہ", "Town / Area", language)}: ${esc(cust.town)}</div>` : ""}
    ${cust.salesman ? `<div>${heading("سیلز مین", "Salesman", language)}: ${esc(cust.salesman)}</div>` : ""}
  </div>
  <table class="items"><colgroup><col style="width:6%"><col style="width:33%"><col style="width:10%"><col style="width:10%"><col style="width:13%"><col style="width:12%"><col style="width:16%"></colgroup><thead><tr>
    <th>${heading("نمبر", "No.", language)}</th>
    <th>${heading("دوائی کا نام", "Product", language)}</th>
    <th>${heading("مقدار", "Qty", language)}</th>
    <th>${heading("بونس", "Bonus", language)}</th>
    <th>${heading("ریٹ", "Rate", language)}</th>
    <th>${heading("رعایت", "Discount", language)}</th>
    <th>${heading("رقم", "Amount", language)}</th>
  </tr></thead><tbody>${rows}</tbody></table>
  ${inv.scheme_note ? `<div class="scheme-note">${esc(inv.scheme_note)}</div>` : ""}
  <table class="totals"><tbody>
    <tr><td>${heading("کل رقم", "Subtotal", language)}</td><td class="num">${money(inv.subtotal ?? inv.total)}</td></tr>
    <tr><td>${heading("رعایت", "Discount", language)}</td><td class="num">${money(inv.discount ?? 0)}</td></tr>
    <tr class="grand"><td>${heading("مجموعی رقم", "Grand Total", language)}</td><td class="num">Rs ${money(inv.total)}</td></tr>
    ${inv.previous_balance !== undefined ? `<tr><td>${heading("پچھلا بقایا", "Previous Balance", language)}</td><td class="num">${money(inv.previous_balance)}</td></tr>` : ""}
    ${inv.paid !== undefined ? `<tr><td>${heading("ادا شدہ", "Paid", language)}</td><td class="num">${money(inv.paid)}</td></tr>` : ""}
    <tr class="collect"><td>وصول کرنا ہے${language === "both" ? ' <span class="en">To Collect</span>' : ""}</td>
      <td class="num">Rs ${money(inv.to_collect ?? inv.total)}</td></tr>
  </tbody></table>
  <div class="sign">
    <div>${heading("گاہک کے دستخط", "Customer Signature", language)}</div>
    <div>${heading("سپلائی مین کے دستخط", "Supply Man Signature", language)}</div>
  </div>`;
  return shell({
    title: `Urdu Invoice ${inv.number || ""}`,
    paper: data.paper || "a4", language, fontScale: data.fontScale, body,
  });
}

// Recovery sheet (route print): who owes what, town/salesman wise.
export function urduRecoveryHtml(data = {}) {
  const language = data.language || "ur";
  const rows = (data.rows || []).map((r, i) => `<tr>
    <td class="num">${i + 1}</td>
    <td>${esc(r.urdu_name || r.customer_name || r.name || "")}
      ${r.town ? `<br><span class="muted">${esc(r.town)}</span>` : ""}</td>
    <td class="num">${esc(r.phone || "")}</td>
    <td class="num">${money(r.balance ?? r.due ?? r.total_due)}</td>
    <td class="num">${money(r.collected ?? 0)}</td>
    <td></td>
  </tr>`).join("");
  const total = data.total_due ?? (data.rows || [])
    .reduce((s, r) => s + Number(r.balance ?? r.due ?? r.total_due ?? 0), 0);
  const body = `${shopHeader(data, language)}
  <h2 style="text-align:center">${heading("وصولی شیٹ", "Recovery Sheet", language)}</h2>
  <div class="meta">
    ${data.town ? `<div>${heading("شہر / علاقہ", "Town / Area", language)}: ${esc(data.town)}</div>` : ""}
    ${data.salesman ? `<div>${heading("سیلز مین", "Salesman", language)}: ${esc(data.salesman)}</div>` : ""}
    ${data.date ? `<div>${heading("تاریخ", "Date", language)}: <span class="num">${esc(data.date)}</span></div>` : ""}
  </div>
  <table><thead><tr>
    <th>${heading("نمبر", "No.", language)}</th>
    <th>${heading("گاہک", "Customer", language)}</th>
    <th>${heading("فون", "Phone", language)}</th>
    <th>${heading("بقایا رقم", "Balance Due", language)}</th>
    <th>${heading("وصول شدہ", "Collected", language)}</th>
    <th>${heading("دستخط", "Signature", language)}</th>
  </tr></thead><tbody>${rows}</tbody></table>
  <table class="totals"><tbody>
    <tr class="collect"><td>وصول کرنا ہے${language === "both" ? ' <span class="en">Total to Collect</span>' : ""}</td>
      <td class="num">Rs ${money(total)}</td></tr>
  </tbody></table>`;
  return shell({ title: "Urdu Recovery Sheet", paper: data.paper || "a4", language, fontScale: data.fontScale, body });
}

// Customer ledger (khata) in Urdu.
export function urduLedgerHtml(data = {}) {
  const language = data.language || "ur";
  const cust = data.customer || {};
  const rows = (data.rows || []).map((r) => `<tr>
    <td class="num">${esc(r.date || r.entry_date || "")}</td>
    <td>${esc(r.description || r.detail || r.entry_type || "")}
      ${r.number ? ` <span class="num">${esc(r.number)}</span>` : ""}</td>
    <td class="num">${money(r.debit ?? 0)}</td>
    <td class="num">${money(r.credit ?? 0)}</td>
    <td class="num">${money(r.balance ?? r.running_balance ?? 0)}</td>
  </tr>`).join("");
  const body = `${shopHeader(data, language)}
  <h2 style="text-align:center">${heading("گاہک کھاتہ", "Customer Ledger", language)}</h2>
  <div>${heading("گاہک", "Customer", language)}: ${esc(cust.urdu_name || cust.name || "")}</div>
  ${(cust.urdu_address || cust.address) ? `<div>${esc(cust.urdu_address || cust.address)}</div>` : ""}
  <table><thead><tr>
    <th>${heading("تاریخ", "Date", language)}</th>
    <th>${heading("تفصیل", "Detail", language)}</th>
    <th>${heading("ادھار (ڈیبٹ)", "Debit", language)}</th>
    <th>${heading("وصولی (کریڈٹ)", "Credit", language)}</th>
    <th>${heading("بقایا", "Balance", language)}</th>
  </tr></thead><tbody>${rows}</tbody></table>
  ${data.closing_balance !== undefined ? `<table class="totals"><tbody>
    <tr class="collect"><td>وصول کرنا ہے${language === "both" ? ' <span class="en">Closing Balance</span>' : ""}</td>
      <td class="num">Rs ${money(data.closing_balance)}</td></tr>
  </tbody></table>` : ""}`;
  return shell({ title: "Urdu Customer Ledger", paper: data.paper || "a4", language, fontScale: data.fontScale, body });
}

// Stock report with Urdu headings (product names stay English).
export function urduStockHtml(data = {}) {
  const language = data.language || "ur";
  const rows = (data.rows || []).map((r, i) => `<tr>
    <td class="num">${i + 1}</td>
    <td class="prod">${esc(r.name || r.product_name || "")}</td>
    <td class="prod">${esc(r.company || "")}</td>
    <td class="num">${qty(r.qty ?? r.quantity ?? r.stock)}</td>
    <td class="num">${esc(r.expiry || r.nearest_expiry || "")}</td>
    <td class="num">${money(r.value ?? r.value_at_cost ?? 0)}</td>
  </tr>`).join("");
  const body = `${shopHeader(data, language)}
  <h2 style="text-align:center">${heading("اسٹاک رپورٹ", "Stock Report", language)}</h2>
  ${data.date ? `<div>${heading("تاریخ", "Date", language)}: <span class="num">${esc(data.date)}</span></div>` : ""}
  <table class="items"><colgroup><col style="width:6%"><col style="width:32%"><col style="width:20%"><col style="width:12%"><col style="width:12%"><col style="width:18%"></colgroup><thead><tr>
    <th>${heading("نمبر", "No.", language)}</th>
    <th>${heading("دوائی کا نام", "Product", language)}</th>
    <th>${heading("کمپنی", "Company", language)}</th>
    <th>${heading("موجود مقدار", "Qty in Hand", language)}</th>
    <th>${heading("میعاد ختم", "Expiry", language)}</th>
    <th>${heading("قیمت (لاگت)", "Value at Cost", language)}</th>
  </tr></thead><tbody>${rows}</tbody></table>
  ${data.total_value !== undefined ? `<table class="totals"><tbody>
    <tr class="grand"><td>${heading("کل اسٹاک قیمت", "Total Stock Value", language)}</td>
      <td class="num">Rs ${money(data.total_value)}</td></tr>
  </tbody></table>` : ""}`;
  return shell({ title: "Urdu Stock Report", paper: data.paper || "a4", language, fontScale: data.fontScale, body });
}

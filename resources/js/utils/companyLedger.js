// Company Ledger (Distribution Module 1, proposal row 1) — pure
// logic: API-shape normalising, paisa-exact allocation maths,
// COMPANYS opening-paste parsing, and the A4 ledger print sheet
// (English / Urdu headings). Money truth lives on the server; this
// file never invents a balance — it only displays what the API sent
// and checks that a split adds up before it is posted.
//
// API contract assumed (integrator: see page header comment):
//   GET  /api/distribution/company-ledger/summary
//   GET  /api/distribution/company-ledger/:companyId?from&to
//   GET  /api/distribution/company-ledger/purchases/unallocated
//   POST /api/distribution/company-ledger/purchases/:id/allocations
//        { allocations: [{ company_id, amount }] }
//   POST /api/distribution/company-ledger/opening/preview { rows, park: true }
//        (preview alone is pure/read-only; park:true — or
//        POST .../opening/import — parks the batch for review)
//   GET  /api/distribution/company-ledger/opening
//   POST /api/distribution/company-ledger/opening/:id/approve|reject
//   POST /api/distribution/company-ledger/entries
//   POST /api/distribution/company-ledger/entries/:id/reverse
//   GET  /api/distribution/company-ledger/export (xlsx)

export const COMPANY_LEDGER_PERM = "distribution.company_ledger";
export const COMPANY_ON_PURCHASE_SETTING =
  "distribution_require_company_on_purchase";
export const COMPANY_LEDGER_SETTINGS_FIELDS = [COMPANY_ON_PURCHASE_SETTING];

export function normalizeCompanyOnPurchaseMode(value) {
  const s = String(value || "").trim().toLowerCase();
  return ["off", "warn", "enforce"].includes(s) ? s : "warn";
}
export const COMPANY_ON_PURCHASE_LABELS = {
  off: "Off — company is optional",
  warn: "Warn — remind, but saving is allowed",
  enforce: "Enforce — full company split required before saving",
};

// ---- paisa-exact money -------------------------------------------
export const toPaisa = (v) => Math.round(Number(v || 0) * 100);
export const fromPaisa = (p) => Number(p || 0) / 100;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const pick = (obj, keys, fallback = undefined) => {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== "") {
      return obj[k];
    }
  }
  return fallback;
};
export const asList = (data, key) => {
  if (Array.isArray(data)) return data;
  if (key && Array.isArray(data?.[key])) return data[key];
  if (Array.isArray(data?.data)) return data.data;
  return [];
};

// ---- summary ------------------------------------------------------
// Row: payable (we owe company), claims receivable (company owes us
// for approved claims), net = payable - claims, unallocated purchase
// money not yet split to this company, parked opening (COMPANYS
// balance waiting review — NOT posted, never inside net).
export function normalizeSummaryRow(row) {
  const r = row || {};
  const payable = num(pick(r, ["payable", "payable_amount", "amount_payable", "balance_payable"]));
  const claims = num(pick(r, ["claims_receivable", "claim_receivable", "claims", "receivable"]));
  const netRaw = pick(r, ["net", "net_balance", "net_payable"]);
  return {
    companyId: pick(r, ["company_id", "id"]),
    name: String(pick(r, ["company_name", "name"], "Company")),
    code: String(pick(r, ["company_code", "code"], "")),
    payable,
    claimsReceivable: claims,
    net: netRaw === undefined ? fromPaisa(toPaisa(payable) - toPaisa(claims)) : num(netRaw),
    unallocated: num(pick(r, ["unallocated", "unallocated_amount", "unallocated_purchases"])),
    parkedOpening: num(pick(r, ["parked_opening", "parked_opening_amount", "opening_parked"])),
  };
}

export function normalizeSummary(data) {
  const companies = asList(data, "companies").map(normalizeSummaryRow);
  const t = data?.totals || {};
  const sum = (key) => companies.reduce((a, c) => a + toPaisa(c[key]), 0);
  const total = (keys, key) => {
    const v = pick(t, keys) ?? pick(data || {}, keys);
    return v === undefined ? fromPaisa(sum(key)) : num(v);
  };
  return {
    companies,
    totals: {
      payable: total(["payable", "payable_amount"], "payable"),
      claimsReceivable: total(["claims_receivable", "claims"], "claimsReceivable"),
      net: total(["net", "net_balance"], "net"),
      unallocated: total(["unallocated", "unallocated_amount", "unallocated_total"], "unallocated"),
      parkedOpening: total(["parked_opening", "parked_opening_amount", "parked_opening_total"], "parkedOpening"),
    },
  };
}

// ---- ledger -------------------------------------------------------
export const ENTRY_TYPE_LABELS = {
  purchase: "Purchase",
  purchase_allocation: "Purchase",
  claim: "Claim approved",
  claim_settlement: "Claim settled",
  payment: "Payment to company",
  receipt: "Money received from company",
  adjustment: "Adjustment",
  opening: "Opening balance",
  reversal: "Reversal",
};
export const entryTypeLabel = (type) =>
  ENTRY_TYPE_LABELS[String(type || "").toLowerCase()] ||
  String(type || "Entry").replace(/_/g, " ");

export function normalizeLedgerEntry(row) {
  const r = row || {};
  const debit = num(pick(r, ["debit", "debit_amount"]));
  const credit = num(pick(r, ["credit", "credit_amount"]));
  const amountRaw = pick(r, ["amount", "signed_amount"]);
  // Sign convention on screen: + increases what we owe the company.
  const amount = amountRaw !== undefined
    ? num(amountRaw)
    : fromPaisa(toPaisa(credit) - toPaisa(debit));
  const runningRaw = pick(r, ["running_balance", "balance", "balance_after"]);
  return {
    id: pick(r, ["id", "entry_id"]),
    date: String(pick(r, ["date", "entry_date", "posted_date", "created_at"], "")).slice(0, 10),
    type: String(pick(r, ["type", "entry_type", "kind"], "entry")).toLowerCase(),
    description: String(pick(r, ["description", "note", "remarks", "detail"], "")),
    reference: String(pick(r, ["reference", "reference_no", "invoice_number", "document_no", "approval_no"], "")),
    debit,
    credit,
    amount,
    runningBalance: runningRaw === undefined ? null : num(runningRaw),
    reversed: Boolean(r.reversed || r.is_reversed || r.reversed_at),
    reversalOf: pick(r, ["reversal_of", "reversal_of_id", "reverses_id"], null),
    canReverse: r.can_reverse !== false,
  };
}

// Fill running balance only when the server did not send it: start
// from the server opening balance and add each signed amount.
export function withRunningBalance(entries, openingBalance) {
  let running = toPaisa(openingBalance);
  return (entries || []).map((e) => {
    running += toPaisa(e.amount);
    return {
      ...e,
      runningBalance: e.runningBalance === null
        ? fromPaisa(running)
        : e.runningBalance,
    };
  });
}

export function normalizeLedger(data) {
  const company = data?.company || {};
  const opening = num(pick(data || {}, ["opening_balance", "opening", "balance_brought_forward"]));
  const entries = withRunningBalance(
    asList(data, "entries").map(normalizeLedgerEntry),
    opening,
  );
  const closingRaw = pick(data || {}, ["closing_balance", "closing", "balance"]);
  return {
    companyId: pick(company, ["id", "company_id"]) ?? pick(data || {}, ["company_id"]),
    companyName: String(pick(company, ["name", "company_name"], pick(data || {}, ["company_name"], ""))),
    openingBalance: opening,
    entries,
    closingBalance: closingRaw === undefined
      ? (entries.length ? entries[entries.length - 1].runningBalance : opening)
      : num(closingRaw),
  };
}

// ---- purchase allocation ------------------------------------------
// Exact-total rule: a split is complete only when its paisa sum is
// exactly the invoice total. Partial splits are allowed to be saved
// from the Allocation tab only as "still unallocated" remainder —
// the page shows the remainder, it never silently rounds it away.
export function allocationState(totalAmount, allocations) {
  const total = toPaisa(totalAmount);
  const rows = (allocations || []).filter(
    (a) => a && a.company_id !== "" && a.company_id != null && toPaisa(a.amount) > 0,
  );
  const allocated = rows.reduce((a, r) => a + toPaisa(r.amount), 0);
  const seen = new Set();
  let duplicate = false;
  for (const r of rows) {
    const k = String(r.company_id);
    if (seen.has(k)) duplicate = true;
    seen.add(k);
  }
  return {
    rows: rows.map((r) => ({
      company_id: Number.isFinite(Number(r.company_id)) ? Number(r.company_id) : r.company_id,
      amount: fromPaisa(toPaisa(r.amount)),
    })),
    allocated: fromPaisa(allocated),
    remaining: fromPaisa(total - allocated),
    exact: total > 0 && allocated === total,
    over: allocated > total,
    duplicate,
    empty: rows.length === 0,
  };
}

// Purchase-form gate. Retail / no add-on: never blocks, ever.
// Enforce (distribution only): full exact split required.
// Warn: caller shows a reminder and lets the save continue.
// Off: no requirement (a partial/over split is still wrong data).
export function companyAllocationGate({ hasDistribution, mode, totalAmount, allocations }) {
  const state = allocationState(totalAmount, allocations);
  if (!hasDistribution) return { block: false, warn: false, state, message: "" };
  const m = normalizeCompanyOnPurchaseMode(mode);
  if (state.over) {
    return {
      block: true, warn: false, state,
      message: `Company split is more than the invoice total. Reduce it by ${Math.abs(state.remaining).toLocaleString()}.`,
    };
  }
  if (state.duplicate) {
    return {
      block: true, warn: false, state,
      message: "Same company is selected twice in the company split. Keep one row per company.",
    };
  }
  if (m === "enforce" && !state.exact) {
    return {
      block: true, warn: false, state,
      message: state.empty
        ? "Select the Company (Principal) for this purchase. Settings require a full company split."
        : `Company split is not complete: ${state.remaining.toLocaleString()} is still not given to any company.`,
    };
  }
  if (m === "warn" && !state.exact && toPaisa(totalAmount) > 0) {
    return {
      block: false, warn: true, state,
      message: state.empty
        ? "No Company (Principal) selected for this purchase. It will stay in Unallocated until you split it."
        : `${state.remaining.toLocaleString()} of this purchase is still not given to any company.`,
    };
  }
  return { block: false, warn: false, state, message: "" };
}

export function normalizeUnallocatedPurchase(row) {
  const r = row || {};
  const total = num(pick(r, ["total_amount", "total", "amount", "grand_total"]));
  const allocated = num(pick(r, ["allocated_amount", "allocated"], 0));
  const unallocRaw = pick(r, ["unallocated_amount", "unallocated", "remaining_amount"]);
  return {
    id: pick(r, ["id", "purchase_invoice_id"]),
    number: String(pick(r, ["posted_number", "invoice_number", "number", "reference"], "")),
    supplierName: String(pick(r, ["supplier_name", "supplier"], "")),
    date: String(pick(r, ["posted_date", "date", "invoice_date"], "")).slice(0, 10),
    total,
    allocated,
    unallocated: unallocRaw === undefined
      ? fromPaisa(toPaisa(total) - toPaisa(allocated))
      : num(unallocRaw),
    allocations: asList(r, "allocations").map((a) => ({
      company_id: pick(a, ["company_id", "id"], ""),
      amount: num(a?.amount),
    })),
  };
}

// ---- COMPANYS opening paste ---------------------------------------
// Accepts Excel paste (tab separated) or comma lines:
//   Company Name <tab> 1,250,000
//   Company Name, 1250000, 2023-02-01, old balance
// Header rows and blank lines are skipped; bad lines are reported,
// never silently dropped. Positive amount = payable (we owe the
// company); negative = receivable (company owes us), sent signed
// with direction so the server never has to guess the sign.
export function parseOpeningPaste(text) {
  const rows = [];
  const errors = [];
  const lines = String(text || "").split(/\r?\n/);
  lines.forEach((line, i) => {
    const raw = line.trim();
    if (!raw) return;
    const parts = raw.includes("\t")
      ? raw.split("\t").map((p) => p.trim())
      : raw.split(",").map((p) => p.trim());
    // Re-join a comma-formatted amount split by commas: "GSK, 1,250,000"
    let name = parts[0] || "";
    let rest = parts.slice(1);
    if (!raw.includes("\t") && rest.length > 1 && /^[\d.]+$/.test(rest[0]) &&
        rest.slice(1).every((p) => /^\d{3}(\.\d+)?$/.test(p) || p === "")) {
      rest = [rest.join("")];
    }
    if (/^(company|name|principal|companys?)$/i.test(name) &&
        /amount|balance/i.test(rest.join(" "))) return; // header
    const amountText = String(rest[0] || "").replace(/[,\s]/g, "").replace(/^rs\.?/i, "");
    const amount = Number(amountText);
    if (!name || !Number.isFinite(amount) || amount === 0) {
      errors.push(`Line ${i + 1}: could not read company and amount — “${raw.slice(0, 60)}”`);
      return;
    }
    const maybeDate = rest.find((p) => /^\d{4}-\d{2}-\d{2}$/.test(p));
    const note = rest.filter((p) => p !== rest[0] && p !== maybeDate).join(", ");
    rows.push({
      company_name: name,
      // Signed amount + explicit direction: positive = we owe the
      // company (payable), negative = company owes us (receivable).
      amount: fromPaisa(toPaisa(amount)),
      direction: amount < 0 ? "receivable" : "payable",
      ...(maybeDate ? { opening_date: maybeDate } : {}),
      ...(note ? { note } : {}),
    });
  });
  return { rows, errors, total: fromPaisa(rows.reduce((a, r) => a + toPaisa(r.amount), 0)) };
}

export function normalizeOpeningBatch(row) {
  const r = row || {};
  const rows = asList(r, "rows").map((x) => ({
    companyId: pick(x, ["company_id"], null),
    companyName: String(pick(x, ["company_name", "name"], "")),
    amount: num(x?.amount),
    direction: ["payable", "receivable"].includes(String(x?.direction || "").toLowerCase())
      ? String(x.direction).toLowerCase()
      : num(x?.amount) < 0 ? "receivable" : "payable",
    openingDate: String(pick(x, ["opening_date", "date"], "")).slice(0, 10),
    note: String(pick(x, ["note", "remarks"], "")),
    matched: x?.matched !== false && pick(x, ["company_id"], null) !== null
      ? true
      : x?.matched === true,
  }));
  const totalRaw = pick(r, ["total", "total_amount"]);
  return {
    id: pick(r, ["id", "batch_id"]),
    status: String(pick(r, ["status"], "parked")).toLowerCase(),
    createdAt: String(pick(r, ["created_at", "date"], "")).slice(0, 10),
    reason: String(pick(r, ["reason", "decision_reason", "reject_reason"], "")),
    rows,
    total: totalRaw === undefined
      ? fromPaisa(rows.reduce((a, x) => a + toPaisa(x.amount), 0))
      : num(totalRaw),
  };
}

// ---- A4 print sheet (exact preview = printed sheet) ---------------
const esc = (v) => String(v ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");
const money2 = (v) => num(v).toLocaleString("en-US", {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
});

export const LEDGER_HEADINGS = {
  en: {
    title: "Company Ledger", company: "Company (Principal)", date: "Date",
    detail: "Detail", reference: "Reference", more: "We owe more (+)",
    less: "We owe less (−)", balance: "Balance we owe",
    opening: "Opening balance", closing: "Closing balance",
    from: "From", to: "To",
  },
  ur: {
    title: "کمپنی لیجر", company: "کمپنی (پرنسپل)", date: "تاریخ",
    detail: "تفصیل", reference: "حوالہ", more: "قابلِ ادا بڑھا (+)",
    less: "قابلِ ادا کم ہوا (−)", balance: "بقیہ قابلِ ادا",
    opening: "ابتدائی بیلنس", closing: "آخری بیلنس",
    from: "سے", to: "تک",
  },
};

export function companyLedgerPrintHtml({
  shopName = "", companyName = "", from = "", to = "",
  openingBalance = 0, closingBalance = 0, entries = [], urdu = false,
} = {}) {
  const h = urdu ? LEDGER_HEADINGS.ur : LEDGER_HEADINGS.en;
  const dir = urdu ? "rtl" : "ltr";
  const align = urdu ? "right" : "left";
  const rows = (entries || []).map((e) => `
    <tr${e.reversed ? ' class="reversed"' : ""}>
      <td>${esc(e.date)}</td>
      <td>${esc(entryTypeLabel(e.type))}${e.description ? ` — ${esc(e.description)}` : ""}${e.reversed ? " (reversed)" : ""}</td>
      <td>${esc(e.reference)}</td>
      <td class="n">${e.amount > 0 ? money2(e.amount) : ""}</td>
      <td class="n">${e.amount < 0 ? money2(Math.abs(e.amount)) : ""}</td>
      <td class="n"><b>${money2(e.runningBalance)}</b></td>
    </tr>`).join("");
  return `<!DOCTYPE html>
<html lang="${urdu ? "ur" : "en"}" dir="${dir}"><head><meta charset="utf-8">
<title>${esc(h.title)} — ${esc(companyName)}</title>
<style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: ${urdu ? '"Noto Nastaliq Urdu","Noto Naskh Arabic",Tahoma,sans-serif' : 'Inter,Arial,sans-serif'};
    color:#111; margin:0; font-size:12px; line-height:${urdu ? "2" : "1.45"}; }
  h1 { font-size:19px; margin:0; } .shop { font-size:13px; font-weight:700; }
  .meta { display:flex; justify-content:space-between; gap:12px; margin:6px 0 10px; flex-wrap:wrap; }
  table { width:100%; border-collapse:collapse; }
  th { background:#263238; color:#fff; text-align:${align}; padding:6px 7px; font-size:11px; }
  td { border-bottom:1px solid #ddd; padding:5px 7px; vertical-align:top; }
  td.n, th.n { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
  tr.reversed td { color:#888; text-decoration:line-through; }
  .foot { margin-top:10px; display:flex; justify-content:space-between; font-weight:700; }
</style></head><body>
  ${shopName ? `<div class="shop">${esc(shopName)}</div>` : ""}
  <h1>${esc(h.title)}</h1>
  <div class="meta">
    <span>${esc(h.company)}: <b>${esc(companyName)}</b></span>
    <span>${esc(h.from)} ${esc(from)} ${esc(h.to)} ${esc(to)}</span>
    <span>${esc(h.opening)}: <b>${money2(openingBalance)}</b></span>
  </div>
  <table><thead><tr>
    <th>${esc(h.date)}</th><th>${esc(h.detail)}</th><th>${esc(h.reference)}</th>
    <th class="n">${esc(h.more)}</th><th class="n">${esc(h.less)}</th>
    <th class="n">${esc(h.balance)}</th>
  </tr></thead><tbody>${rows}</tbody></table>
  <div class="foot"><span>${esc(h.closing)}</span><span>${money2(closingBalance)}</span></div>
</body></html>`;
}

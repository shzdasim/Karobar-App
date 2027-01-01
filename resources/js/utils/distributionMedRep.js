// Med Rep / Doctor / SPO (Missing-features Module 3) — pure helpers.
// Masters/visits/SPO orders move no stock or money; conversion to a
// sale invoice is the one stock/money moment. Sample lines on a visit
// are a placeholder (pending_link) — no stock deducted until the
// Samples module links them.

export const MEDREP_SETTINGS_FIELDS = [
  "distribution_medrep_commission_percent",
  "distribution_require_medrep_mode",
];

export const MEDREP_PERM = "distribution.medrep.view";
export const MEDREP_MANAGE_PERM = "distribution.medrep.manage";
export const MEDREP_CONVERT_PERM = "distribution.medrep.convert";

export const REQUIRE_MEDREP_LABELS = {
  off: "Off — med rep / doctor optional (old behaviour)",
  warn: "Warn — remind me, but save the bill",
  enforce: "Enforce — distribution bill needs med rep + doctor",
};

export function normalizeRequireMedrepMode(value) {
  const v = String(value || "").trim().toLowerCase();
  return ["off", "warn", "enforce"].includes(v) ? v : "off";
}

export function normalizeCommissionPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) return 0;
  return Math.round(n * 100) / 100;
}

export const SPO_STATUS_LABELS = {
  draft: "Draft",
  confirmed: "Confirmed",
  cancelled: "Cancelled",
  converted: "Converted to invoice",
};

export const SPO_STATUS_TONES = {
  draft: "gray",
  confirmed: "cyan",
  cancelled: "red",
  converted: "green",
};

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// Same maths as the server snapshot: paid packs x rate, less line
// discount %; bonus packs are free.
export function spoLineTotals(line) {
  const gross = r2(Math.max(0, Number(line?.qty_packs) || 0)
    * Math.max(0, Number(line?.rate_pack) || 0));
  const discount = r2((gross * Math.min(100, Math.max(0, Number(line?.discount_percent) || 0))) / 100);
  return { gross, discount, net: r2(gross - discount) };
}

export function spoTotals(lines) {
  let subtotal = 0; let discountTotal = 0; let total = 0;
  for (const line of lines || []) {
    const t = spoLineTotals(line);
    subtotal = r2(subtotal + t.gross);
    discountTotal = r2(discountTotal + t.discount);
    total = r2(total + t.net);
  }
  return { subtotal, discount_total: discountTotal, total };
}

export function commissionEstimate(salesTotal, percent) {
  return r2(((Number(salesTotal) || 0) * Math.max(0, Number(percent) || 0)) / 100);
}

export const asList = (data) =>
  Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];

// Migration paste: one row per line, comma or tab separated:
// kind,name,code/clinic,phone,pmdc/territory,company,town
// kind is "rep" or "doctor". A header line starting with "kind" is
// skipped. Returns rows for POST /distribution/medrep-migration/preview.
export function parseMedrepMigrationPaste(text) {
  const rows = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/[,\t]/).map((p) => p.trim());
    if (parts[0].toLowerCase() === "kind") continue;
    const [kind, name, third, phone, fifth, company, town] = parts;
    const row = { kind: String(kind || "").toLowerCase(), name: name || "" };
    if (row.kind === "doctor" || row.kind === "dr") {
      row.kind = "doctor";
      if (third) row.clinic = third;
      if (fifth) row.pmdc_no = fifth;
    } else {
      row.kind = "rep";
      if (third) row.code = third;
      if (fifth) row.territory = fifth;
    }
    if (phone) row.phone = phone;
    if (company) row.company = company;
    if (town) row.town = town;
    rows.push(row);
  }
  return rows;
}

// Missing-features Modules 4-7 (Sales Matrix, Bonus & Hidden
// Discount, Period Comparison, Retail vs Wholesale) — pure helpers
// shared by the report screens and frontend tests. Money truth
// lives on the server; these only shape labels/periods.

export const REPORTS47_TABS = [
  { key: "matrix", name: "Sales Matrix", path: "/distribution/reports/matrix", perm: "reports.matrix" },
  { key: "scheme-cost", name: "Bonus & Hidden Discount", path: "/distribution/reports/scheme-cost", perm: "reports.scheme_cost" },
  { key: "compare", name: "Period Comparison", path: "/distribution/reports/compare", perm: "reports.compare" },
  { key: "mode-picture", name: "Retail vs Wholesale", path: "/distribution/reports/mode-picture", perm: "reports.mode_picture" },
];

// Urdu headings toggle (headings only, digits stay English) —
// mirrors server/src/services/distributionReports47.js.
export const URDU_HEADINGS = {
  product: "پروڈکٹ", customer: "کسٹمر", company: "کمپنی", qty: "مقدار",
  value: "قیمت", bonus: "بونس", last_date: "آخری تاریخ", total: "کل",
  scheme: "اسکیم", discount: "رعایت", hidden_discount: "اضافی رعایت",
  late_discount: "لیٹ رعایت", net_rate: "اصل ریٹ", margin: "مارجن ٪",
  metric: "تفصیل", current: "اس دور میں", previous: "پچھلے دور میں",
  change: "فرق", mode: "قسم", bills: "بل", returns: "واپسی",
  due: "بقایا", credit_bills: "ادھار بل", period: "دورانیہ",
  rest_due: "باقی بونس", cost: "لاگت", retail_value: "ریٹیل قیمت",
  true_cost: "اصل لاگت", profit: "منافع", sales: "فروخت",
  purchase: "خریداری", recovery: "وصولی",
};
export const heading = (key, label, urdu) =>
  (urdu && URDU_HEADINGS[key] ? URDU_HEADINGS[key] : label);

const addDays = (dateStr, days) => {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

// Mirror of the server period presets for instant labels:
// week = Mon..Sun, month/quarter = calendar, custom vs previous
// equal length.
export function periodRanges({ preset = "month", anchor, from, to } = {}) {
  const a = anchor || new Date().toISOString().slice(0, 10);
  if (preset === "custom") {
    if (!from || !to) return null;
    const len = Math.round((Date.parse(`${to}T00:00:00Z`)
      - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
    return {
      current: { from, to },
      previous: { from: addDays(from, -len), to: addDays(from, -1) },
    };
  }
  const [y, m] = a.split("-").map(Number);
  const fmt = (yy, mm, dd) =>
    `${yy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  const monthEnd = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  if (preset === "week") {
    const dow = new Date(`${a}T00:00:00Z`).getUTCDay();
    const monday = addDays(a, -((dow + 6) % 7));
    return {
      current: { from: monday, to: addDays(monday, 6) },
      previous: { from: addDays(monday, -7), to: addDays(monday, -1) },
    };
  }
  if (preset === "quarter") {
    const qm = Math.floor((m - 1) / 3) * 3 + 1;
    const pm = qm - 3;
    const py = pm < 1 ? y - 1 : y;
    const pmm = pm < 1 ? pm + 12 : pm;
    return {
      current: { from: fmt(y, qm, 1), to: fmt(y, qm + 2, monthEnd(y, qm + 2)) },
      previous: { from: fmt(py, pmm, 1), to: fmt(py, pmm + 2, monthEnd(py, pmm + 2)) },
    };
  }
  const pm = m === 1 ? 12 : m - 1;
  const py = m === 1 ? y - 1 : y;
  return {
    current: { from: fmt(y, m, 1), to: fmt(y, m, monthEnd(y, m)) },
    previous: { from: fmt(py, pm, 1), to: fmt(py, pm, monthEnd(py, pm)) },
  };
}

export function varianceLabel(changePercent) {
  if (changePercent === null || changePercent === undefined) return "—";
  const v = Number(changePercent);
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
}

export const matrixCellKey = (rowKey, colKey) => `${rowKey}|${colKey}`;

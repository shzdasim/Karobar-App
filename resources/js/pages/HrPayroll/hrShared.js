// Shared HR constants/helpers (moved verbatim from HrPayrollCenter,
// Perf Batch 5) so the lazy tab chunks and the shell use one copy.
export const DEPARTMENTS = [
  "Sales & Counter",
  "Pharmacy",
  "Wholesale Distribution",
  "Warehouse & Godown",
  "Accounts & Admin",
  "Delivery & Logistics",
];

export const COMMISSION_TYPES = [
  { value: "none", label: "No commission" },
  { value: "net_sales_percent", label: "% of total sale" },
  { value: "gross_profit_percent", label: "% of profit on sale" },
  { value: "fixed_per_invoice", label: "Fixed money on every bill" },
];

export const ATTENDANCE_STATUSES = [
  { value: "present", label: "Present", badge: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30" },
  { value: "late", label: "Late", badge: "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30" },
  { value: "half_day", label: "Half Day", badge: "bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/30" },
  { value: "absent", label: "Absent", badge: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30" },
  { value: "paid_leave", label: "Paid Leave", badge: "bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30" },
  { value: "holiday", label: "Holiday / Off", badge: "bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30" },
];

// HR payment methods normalize 'wallet' -> 'mobile_wallet' (the treasury
// account type). The default account for a method is the active matching
// account flagged is_default (cash = canonical Cash in Hand), else the
// first active matching account — never the first treasury account, which is
// typically a bank and preselected itself for cash salary/advances.
export const normalizeHrMethod = (m) => (m === "wallet" ? "mobile_wallet" : m || "cash");
export const HR_METHOD_ACCOUNT_TYPE = {
  cash: "cash",
  bank_transfer: "bank",
  mobile_wallet: "mobile_wallet",
  cheque: "bank",
};
export function matchingTreasuryAccounts(accounts, method) {
  const type = HR_METHOD_ACCOUNT_TYPE[normalizeHrMethod(method)];
  if (!type) return [];
  return (accounts || [])
    .filter((a) => a.type === type && a.is_active)
    .sort((a, b) => Number(!!b.is_default) - Number(!!a.is_default) || Number(a.id) - Number(b.id));
}
export function defaultTreasuryAccountId(accounts, method) {
  const match = matchingTreasuryAccounts(accounts, method)[0];
  return match ? String(match.id) : "";
}

// Where advance money comes from / goes back to. Cash Drawer and
// Cash in Hand are the SAME physical cash (one account), so they are one
// choice here — never two separate balances.
export const PAYMENT_SOURCES = [
  { value: "cash_drawer", label: "Cash Drawer / Cash in Hand", method: "cash", accountType: "cash" },
  { value: "bank", label: "Bank Account", method: "bank_transfer", accountType: "bank" },
  { value: "mobile_wallet", label: "Mobile Wallet", method: "mobile_wallet", accountType: "mobile_wallet" },
  { value: "cheque", label: "Cheque", method: "cheque", accountType: "bank" },
];
export const sourceForMethod = (method) =>
  PAYMENT_SOURCES.find((x) => x.method === normalizeHrMethod(method)) || PAYMENT_SOURCES[0];
export function sourceFromAdvance(adv) {
  const raw = String(adv?.payment_source || "").toLowerCase();
  const bySource = PAYMENT_SOURCES.find(
    (x) => x.value === raw || (x.value === "cash_drawer" && ["cash", "cash_in_hand", "drawer"].includes(raw)) || (x.value === "bank" && raw === "bank_transfer")
  );
  if (bySource) return bySource;
  if (adv?.account?.type) {
    const byType = PAYMENT_SOURCES.find(
      (x) => x.accountType === adv.account.type && x.method === normalizeHrMethod(adv.payment_method)
    );
    if (byType) return byType;
  }
  return sourceForMethod(adv?.payment_method);
}
export const paymentSourceLabel = (adv) => sourceFromAdvance(adv).label;
// Plain words for a common man: never show computer words like
// active / inactive / unpaid / payroll_deduction on screen.
export const workingLabel = (s) => (s === "active" ? "Working" : s === "on_leave" ? "On Leave" : "Not Working");
export const paidLabel = (s) => (s === "paid" ? "Paid" : "Not Paid Yet");
export const attendanceLabel = (s) =>
  ({ present: "Present", late: "Late", half_day: "Half Day", absent: "Absent", paid_leave: "Paid Leave", holiday: "Holiday / Off" }[s] ||
   String(s || "").replace(/_/g, " "));
export const historyKindLabel = (k) =>
  ({ attendance: "Attendance", advance: "Advance Money", payroll: "Salary", commission: "Sales Commission" }[k] ||
   String(k || "Entry").replace(/_/g, " "));

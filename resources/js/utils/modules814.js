// Missing-features Modules 8-14: Urdu Reports, Company Excel
// Formats, Warranty Splitting, Cheque Register, Samples Register,
// Shift Sales, Invoice Book Serials. Pure helpers + tab map; money
// truth is the server's.
export const MODULES814_TABS = [
  { key: "urdu", name: "Urdu Reports", path: "/distribution/urdu-reports",
    perm: "printing.urdu_reports",
    aliases: ["urdu report", "urdu reports", "اردو رپورٹ", "rtl report"] },
  { key: "excel", name: "Company Excel Formats", path: "/distribution/excel-formats",
    perm: "distribution.excel_formats",
    aliases: ["excel format", "company excel", "principal format", "format builder"] },
  { key: "warranty", name: "Warranty Splitting", path: "/distribution/warranty",
    perm: "sales.warranty",
    aliases: ["warranty", "warranty split", "warranty card", "guarantee"] },
  { key: "cheques", name: "Cheque Register", path: "/distribution/cheques",
    perm: "money.cheques",
    aliases: ["cheque", "cheques", "check register", "bounce", "deposit slip"] },
  { key: "samples", name: "Samples Register", path: "/distribution/samples",
    perm: "distribution.samples",
    aliases: ["samples", "sample stock", "doctor samples", "free samples"] },
  { key: "shifts", name: "Shift Sales", path: "/distribution/shifts",
    perm: "money.shifts",
    aliases: ["shift", "shift sales", "z report", "counter shift", "float"] },
  { key: "books", name: "Invoice Book Serials", path: "/distribution/invoice-books",
    perm: "sales.invoice_books",
    aliases: ["invoice book", "book serial", "serial audit", "missing serial"] },
];

export const SHIFT_MODES = ["off", "warn", "enforce"];
export const BOOK_MODES = ["off", "optional", "required"];
export const normalizeShiftMode = (v) =>
  (SHIFT_MODES.includes(String(v || "").toLowerCase()) ? String(v).toLowerCase() : "off");
export const normalizeBookMode = (v) =>
  (BOOK_MODES.includes(String(v || "").toLowerCase()) ? String(v).toLowerCase() : "off");

export const SHIFT_MODE_LABELS = {
  off: "Off — old behaviour, bills never blocked",
  warn: "Warn — remind when no shift is open, bill still saves",
  enforce: "Enforce — bill needs an open shift",
};
export const BOOK_MODE_LABELS = {
  off: "Off — invoice books not used",
  optional: "Optional — serial can be entered, duplicate blocked",
  required: "Required — every bill needs a book serial",
};

export const PAPERS = [
  { key: "a4", label: "A4 (printable 190mm)" },
  { key: "thermal80", label: "Thermal 80mm (printable 68mm)" },
  { key: "thermal58", label: "Thermal 58mm (printable 46mm)" },
];

// Move a chosen Excel column up/down (format builder order).
export function moveColumn(columns, index, delta) {
  const next = [...columns];
  const target = index + delta;
  if (target < 0 || target >= next.length) return next;
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export function chequeStatusLabel(status) {
  return {
    received: "Received", deposited: "Deposited",
    cleared: "Cleared", bounced: "Bounced",
  }[status] || status;
}
export function shiftStatusLabel(status) {
  return {
    open: "Open", closed: "Closed",
    closed_pending_approval: "Closed — variance approval pending",
    approved: "Approved",
  }[status] || status;
}

// Print template catalogue shared by the print popup and the Settings
// template gallery. Built-ins are rendered by the server; customs come
// from GET /api/print-templates as
//   { id: 'custom:<slug>', name, base, options: { headerStyle, showLogo,
//     showStoreInfo, detailLevel, fontSize, density, footerNote, showCode,
//     showBatch, showExpiry, showDiscount, showTax, showCustomer,
//     showAmountInWords, showYouSaved, showBankDetails, showSignature,
//     showPreviousBalance, showPaymentStatus, showLicence, showPaymentQr,
//     documentTitle, urduHeaderLine, themeColor, copyLabel, feedLines } }
// and may be stored in thermal_template / passed as template=<custom id>.
//
// Vyapar-inspired catalogue (shared contract with the backend):
// 8 thermal + 6 A4 built-ins. Legacy ids standard/minimal/detailed/bold
// still resolve if selected (shown as a legacy/alias card, never crash).

export const THERMAL_BUILTIN_TEMPLATES = [
  { id: "classic", name: "Classic", description: "Everyday receipt with logo, savings and due" },
  { id: "compact", name: "Compact", description: "Space-saving 58mm receipt" },
  { id: "advanced", name: "Advanced", description: "Full detail — codes, batch, expiry, dosage" },
  { id: "pharmacy-pro", name: "Pharmacy Pro", description: "Licence line, batch/expiry and dosage first" },
  { id: "professional-pharmacy", name: "Professional Pharmacy", description: "Formal pharmacy bill with balance and status" },
  { id: "bold-counter", name: "Bold Counter", description: "High-contrast, big totals for the counter" },
  { id: "barcode", name: "Barcode", description: "Product barcodes + verification QR" },
  { id: "minimal-eco", name: "Minimal Eco", description: "Shortest paper — essentials only, no extras" },
];

export const A4_BUILTIN_TEMPLATES = [
  { id: "fbr-framed", name: "FBR Framed", description: "Framed tax invoice with NTN/STRN and signature" },
  { id: "modern-colour", name: "Modern Colour", description: "Colour header band, bank details and QR" },
  { id: "pharmacy-a4", name: "Pharmacy A4", description: "Licence, batch/expiry columns, amount in words" },
  { id: "spreadsheet-dense", name: "Spreadsheet Dense", description: "Dense grid — many items on one sheet" },
  { id: "letterhead", name: "Letterhead", description: "Shop letterhead with bank and signature block" },
  { id: "classic-ledger", name: "Classic Ledger", description: "Ledger style with previous balance carried" },
];

// Pre-Vyapar ids. compact/barcode carried over into the thermal list;
// these four only appear when already selected (or as a custom's base).
export const LEGACY_TEMPLATES = [
  { id: "standard", name: "Standard", description: "Legacy layout — still prints, clone to modernise" },
  { id: "minimal", name: "Minimal", description: "Legacy clean 58mm receipt — still prints" },
  { id: "detailed", name: "Detailed", description: "Legacy roomy 80mm receipt — still prints" },
  { id: "bold", name: "Bold", description: "Legacy high-contrast 80mm receipt — still prints" },
];

export const ALL_BUILTIN_TEMPLATES = [
  ...THERMAL_BUILTIN_TEMPLATES, ...A4_BUILTIN_TEMPLATES,
];

// Default export kept for existing consumers (print popup picker):
// the thermal catalogue.
export const BUILTIN_TEMPLATES = THERMAL_BUILTIN_TEMPLATES;

export const DEFAULT_THERMAL_TEMPLATE = "classic";
export const DEFAULT_A4_TEMPLATE = "fbr-framed";

// Keyboard cycling in the print popup picker (Malik 2026-12-13,
// keyboard-only counter flow): ArrowDown/ArrowUp move through the
// template list and WRAP at both ends, so holding/repeating Down
// cycles forever without a mouse. Unknown current (legacy id not in
// the picker) enters at the first (Down) / last (Up) template.
export function cycleTemplateId(templates, currentId, delta) {
  const ids = (templates || []).map((t) => t?.id).filter(Boolean);
  if (!ids.length) return currentId || null;
  const idx = ids.indexOf(currentId);
  if (idx === -1) return delta < 0 ? ids[ids.length - 1] : ids[0];
  return ids[(idx + delta + ids.length) % ids.length];
}

export const builtinTemplatesForType = (type) =>
  type === "a4" ? A4_BUILTIN_TEMPLATES : THERMAL_BUILTIN_TEMPLATES;

export const defaultTemplateForType = (type) =>
  type === "a4" ? DEFAULT_A4_TEMPLATE : DEFAULT_THERMAL_TEMPLATE;

export const isLegacyTemplateId = (id) =>
  LEGACY_TEMPLATES.some((t) => t.id === id);

// Resolve any builtin/legacy id to its catalogue entry (null for
// customs/unknown) so a stored legacy selection can be shown, not lost.
export function templateById(id) {
  return ALL_BUILTIN_TEMPLATES.find((t) => t.id === id)
    || LEGACY_TEMPLATES.find((t) => t.id === id)
    || null;
}

// Which gallery a custom belongs in, from its base. Legacy-base customs
// predate the split and show in both galleries (old behaviour).
export function templateKindForBase(base) {
  if (A4_BUILTIN_TEMPLATES.some((t) => t.id === base)) return "a4";
  if (THERMAL_BUILTIN_TEMPLATES.some((t) => t.id === base)) return "thermal";
  return "legacy";
}

// Business/print identity settings (Settings > Printer). The backend
// stores these; templates opt in via showLicence/showBankDetails/
// showPaymentQr. name = settings field, exactly as the API knows it.
export const BUSINESS_PRINT_FIELDS = [
  { name: "drug_licence_no", label: "Drug licence no.", placeholder: "e.g. 05-352-0067-12345P", hint: "Printed when a template shows the licence line." },
  { name: "ntn_no", label: "NTN", placeholder: "e.g. 1234567-8", hint: "Printed on tax/A4 layouts that show business identity." },
  { name: "strn_no", label: "STRN", placeholder: "e.g. 32-77-8765-123-45", hint: "Sales tax registration, shown beside the NTN." },
  { name: "bank_details", label: "Bank details", placeholder: "Bank name, account title, IBAN / account no.", hint: "Printed when a template shows bank details.", multiline: true },
  { name: "payment_qr_text", label: "Payment QR text", placeholder: "JazzCash / Easypaisa / Raast number or QR payload", hint: "Encoded into the payment QR when a template shows it." },
];

// Canonical option enums — these values MUST match the backend
// (server/src/services/printTemplates.js OPTION_ENUMS) exactly; the API
// 422s anything else. The gallery renders its dropdowns from this list
// (never a local copy), and the API round-trip test imports it to prove
// every value saves. Shape: [key, label, [[value, friendlyLabel], ...]]
export const TEMPLATE_OPTION_SELECTS = [
  ["headerStyle", "Header style", [
    ["band", "Dark band"],
    ["plain", "Plain"],
    ["none", "No header"],
  ]],
  ["detailLevel", "Detail level", [
    ["full", "Full detail"],
    ["basic", "Basic"],
  ]],
  ["fontSize", "Font size", [
    ["small", "Small"],
    ["medium", "Medium"],
    ["large", "Large"],
  ]],
  ["density", "Density", [
    ["normal", "Normal"],
    ["bold", "Bold"],
  ]],
  ["alignment", "Alignment", [
    ["left", "Left"], ["center", "Center"], ["right", "Right"],
  ]],
  ["dividerStyle", "Divider style", [
    ["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"], ["none", "None"],
  ]],
  ["sectionSpacing", "Section spacing", [
    ["compact", "Compact"], ["normal", "Normal"], ["roomy", "Roomy"],
  ]],
  ["themeColor", "Theme colour", [
    ["black", "Black"], ["emerald", "Emerald"], ["navy", "Navy"],
    ["maroon", "Maroon"], ["teal", "Teal"], ["amber", "Amber"],
  ]],
  ["copyLabel", "Copy label", [
    ["none", "None"], ["original", "Original"],
    ["duplicate", "Duplicate"], ["triplicate", "Triplicate"],
  ]],
];

// Swatch hexes for the builder's theme-colour picker (A4 / colour
// printers; thermal always prints black). Ids = themeColor enum above.
export const THEME_COLORS = [
  { id: "black", label: "Black", hex: "#111827" },
  { id: "emerald", label: "Emerald", hex: "#047857" },
  { id: "navy", label: "Navy", hex: "#1e3a8a" },
  { id: "maroon", label: "Maroon", hex: "#7f1d1d" },
  { id: "teal", label: "Teal", hex: "#0f766e" },
  { id: "amber", label: "Amber", hex: "#b45309" },
];

// Builder catalogue: core sections (drag to reorder) + custom blocks.
export const CORE_SECTIONS = [
  ["header", "Header"], ["customer", "Customer"], ["meta", "Invoice details"],
  ["items", "Items"], ["totals", "Totals"], ["footer", "Footer"],
];
export const defaultSections = () => CORE_SECTIONS.map(([id]) => ({ id, type: "section" }));
export const defaultDimensions = () => ({
  paperPreset: "auto", paperWidthMm: 0, paperHeightMm: 0,
  contentWidthMm: 0, leftOffsetMm: 0,
});
// Every common thermal width + A4 + fully custom typed dimensions.
export const PAPER_PRESETS = [
  ["auto", "Auto (shop calibration)", 0],
  ["58", "58mm roll", 58], ["72", "72mm roll", 72], ["76", "76mm roll", 76],
  ["80", "80mm roll", 80], ["82.5", "82.5mm roll", 82.5],
  ["110", "110mm roll", 110], ["a4", "A4 sheet", 210],
  ["custom", "Custom size…", 0],
];
export function moveSection(sections, fromId, toId) {
  const list = [...(sections || [])];
  const from = list.findIndex((x) => x.id === fromId);
  const to = list.findIndex((x) => x.id === toId);
  if (from < 0 || to < 0 || from === to) return list;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item);
  return list;
}
export function sanitizeSections(raw) {
  if (!Array.isArray(raw) || !raw.length) return defaultSections();
  const core = new Set(CORE_SECTIONS.map(([id]) => id));
  const seen = new Set(); const out = [];
  for (const item of raw.slice(0, 30)) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "").trim().toLowerCase();
    const type = String(item.type || "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(id) || seen.has(id)) continue;
    if (type === "section" && core.has(id)) { seen.add(id); out.push({ id, type }); }
    else if (type === "text" && typeof item.text === "string" && item.text.trim()) {
      seen.add(id);
      out.push({ id, type, text: item.text.trim().slice(0, 300),
        align: ["left", "center", "right"].includes(item.align) ? item.align : "center" });
    } else if (type === "divider" || type === "spacer") { seen.add(id); out.push({ id, type }); }
  }
  if (!out.some((x) => x.id === "items")) out.push({ id: "items", type: "section" });
  return out;
}
export function sanitizeDimensions(raw) {
  const out = defaultDimensions();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  if (PAPER_PRESETS.some(([v]) => v === raw.paperPreset)) out.paperPreset = raw.paperPreset;
  const ranges = { paperWidthMm: [0, 250], paperHeightMm: [0, 500], contentWidthMm: [0, 240], leftOffsetMm: [-10, 40] };
  for (const [k, [min, max]] of Object.entries(ranges)) {
    const n = Number(raw[k]);
    if (Number.isFinite(n)) out[k] = Math.min(max, Math.max(min, Math.round(n * 10) / 10));
  }
  return out;
}


// ---- Layout designer (Malik 2026-12-26): every receipt element can be
// shown/hidden, reordered, resized, aligned, font-scaled and bolded.
// options.layout = { preset:'full'|'simple'|'custom',
//   elements:{ <id>:{show,order,width,align,fontScale,bold} } }.
// layout === null (every template saved before this, and built-ins)
// means the legacy toggles govern EXACTLY as before; once a layout is
// saved from the builder it governs. 'simple' = product column +
// grand total only, nothing else (statutory FBR block excepted).
// Mirror: server/src/services/printTemplates.js — keep identical.
// [id, label, group, defaultWidth%, defaultAlign, defaultBold]
export const LAYOUT_ELEMENTS = [
  ["logo", "Logo", "Header", 100, "center", false],
  ["shopName", "Shop name", "Header", 100, "center", true],
  ["shopAddress", "Shop address", "Header", 100, "center", false],
  ["shopPhone", "Shop phone", "Header", 100, "center", false],
  ["ntn", "NTN / STRN", "Header", 100, "center", false],
  ["invoiceNo", "Invoice no.", "Invoice details", 100, "left", false],
  ["date", "Date", "Invoice details", 100, "left", false],
  ["customer", "Customer", "Invoice details", 100, "left", false],
  ["cashier", "Cashier", "Invoice details", 100, "left", false],
  ["terminal", "Terminal", "Invoice details", 100, "left", false],
  ["colProduct", "Product column", "Product columns", 34, "left", false],
  ["colQty", "Qty column", "Product columns", 9, "right", false],
  ["colRate", "Rate / price column", "Product columns", 18, "right", false],
  ["colDiscount", "Discount column", "Product columns", 16, "right", false],
  ["colTax", "Tax column", "Product columns", 10, "right", false],
  ["colAmount", "Amount column", "Product columns", 23, "right", false],
  ["subtotal", "Subtotal", "Totals", 60, "right", false],
  ["totalDiscount", "Discount (total)", "Totals", 60, "right", false],
  ["totalTax", "Tax (total)", "Totals", 60, "right", false],
  ["grandTotal", "Grand total", "Totals", 60, "right", true],
  ["paid", "Paid / received", "Totals", 60, "right", false],
  ["balance", "Balance / udhar", "Totals", 60, "right", false],
  ["paymentMethod", "Payment method", "Totals", 60, "right", false],
  ["footer", "Footer note", "Footer", 100, "center", false],
  ["thankYou", "Thank you", "Footer", 100, "center", false],
  ["softwareCredit", "Software credit", "Footer", 100, "center", false],
  ["qr", "QR code", "Footer", 100, "center", false],
  ["barcode", "Barcode", "Footer", 100, "center", false],
];
export const LAYOUT_GROUPS = ["Header", "Invoice details", "Product columns", "Totals", "Footer"];
export const LAYOUT_PRESETS = ["full", "simple", "custom"];

// What each element's show defaults to from the legacy toggles, so the
// first layout edit never flips unrelated pieces on or off.
export function layoutLegacyShow(opts = {}, base = "") {
  const o = opts || {};
  return {
    logo: o.showLogo !== false, shopName: o.showStoreName !== false,
    shopAddress: o.showStoreAddress !== false, shopPhone: o.showStorePhone !== false,
    ntn: Boolean(o.showLicence), invoiceNo: true, date: true,
    customer: o.showCustomer !== false, cashier: o.showStaff !== false,
    terminal: false, colProduct: true, colQty: true, colRate: true,
    colDiscount: o.showDiscount !== false, colTax: o.showTax !== false,
    colAmount: true, subtotal: true, totalDiscount: o.showDiscount !== false,
    totalTax: o.showTax !== false, grandTotal: true, paid: true,
    balance: o.showDue !== false, paymentMethod: false, footer: true,
    thankYou: Boolean(o.showThankYou), softwareCredit: true,
    qr: Boolean(o.showPaymentQr), barcode: base === "barcode",
  };
}

export function defaultLayout(preset = "full", legacyShow = null) {
  const elements = {};
  LAYOUT_ELEMENTS.forEach(([id, , , width, align, bold], i) => {
    const show = preset === "simple"
      ? (id === "colProduct" || id === "grandTotal")
      : preset === "full" ? true
        : legacyShow && id in legacyShow ? Boolean(legacyShow[id]) : true;
    elements[id] = { show, order: i, width, align, fontScale: 100, bold };
  });
  return { preset: LAYOUT_PRESETS.includes(preset) ? preset : "custom", elements };
}

// Effective layout for the builder when none is saved yet: legacy
// toggles mapped onto elements, preset 'custom' once touched.
export function layoutFromOptions(opts = {}, base = "") {
  if (opts && opts.layout) return sanitizeLayout(opts.layout, layoutLegacyShow(opts, base));
  return defaultLayout("custom", layoutLegacyShow(opts, base));
}

const clampNum = (v, min, max, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};
// Tolerant sanitize (both sides identical): unknown element ids and
// fields dropped, width 5-100, fontScale 70-160, align enum, order
// integer 0-999. Missing elements fill from the preset / legacy show.
export function sanitizeLayout(raw, legacyShow = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const preset = LAYOUT_PRESETS.includes(String(raw.preset || "").trim().toLowerCase())
    ? String(raw.preset).trim().toLowerCase() : "custom";
  const out = defaultLayout(preset, legacyShow);
  const els = (raw.elements && typeof raw.elements === "object" && !Array.isArray(raw.elements))
    ? raw.elements : {};
  for (const [id] of LAYOUT_ELEMENTS) {
    const e = els[id];
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const d = out.elements[id];
    out.elements[id] = {
      show: typeof e.show === "boolean" ? e.show : d.show,
      order: clampNum(e.order, 0, 999, d.order),
      width: clampNum(e.width, 5, 100, d.width),
      align: ["left", "center", "right"].includes(String(e.align || "").trim().toLowerCase())
        ? String(e.align).trim().toLowerCase() : d.align,
      fontScale: clampNum(e.fontScale, 70, 160, d.fontScale),
      bold: typeof e.bold === "boolean" ? e.bold : d.bold,
    };
  }
  return out;
}

const OPTION_ENUM_VALUES = Object.fromEntries(
  TEMPLATE_OPTION_SELECTS.map(([key, , values]) => [key, values.map(([v]) => v)])
);
const OPTION_BOOL_KEYS = [
  "showLogo", "showStoreInfo", "showStoreName", "showStoreAddress",
  "showStorePhone", "showCode", "showBatch", "showExpiry", "showDosage",
  "showDiscount", "showTax", "showCustomer", "showDue", "showStaff",
  "showThankYou",
  // Vyapar extras
  "showAmountInWords", "showYouSaved", "showBankDetails", "showSignature",
  "showPreviousBalance", "showPaymentStatus", "showLicence", "showPaymentQr",
];

export const isValidTemplateBase = (base) =>
  ALL_BUILTIN_TEMPLATES.some((b) => b.id === base) || isLegacyTemplateId(base);

const validBase = (base) =>
  isValidTemplateBase(base) ? base : DEFAULT_THERMAL_TEMPLATE;

// Per-base overrides on top of the classic defaults below. Mirror of
// backend defaultOptions(base): a fresh custom template with no options
// touched looks like its base design. Legacy bases keep their old
// behaviour exactly; A4 bases turn on the formal extras (words,
// signature, payment status), pharmacy bases the licence line.
const BASE_OPTION_OVERRIDES = {
  classic: {},
  compact: { fontSize: "small", sectionSpacing: "compact", feedLines: 1 },
  advanced: {
    headerStyle: "band", detailLevel: "full", showCode: true, showDosage: true,
    showAmountInWords: true, showPreviousBalance: true, showPaymentStatus: true,
  },
  "pharmacy-pro": {
    detailLevel: "full", showCode: true, showDosage: true, showLicence: true,
    themeColor: "emerald",
  },
  "professional-pharmacy": {
    headerStyle: "band", detailLevel: "full", showCode: true, showDosage: true,
    showLicence: true, showAmountInWords: true, showPreviousBalance: true,
    showPaymentStatus: true, showSignature: true, themeColor: "teal",
  },
  "bold-counter": { headerStyle: "band", density: "bold", fontSize: "large" },
  barcode: { detailLevel: "full", showCode: true, showDosage: true },
  "minimal-eco": {
    fontSize: "small", sectionSpacing: "compact", dividerStyle: "dashed",
    showLogo: false, showBatch: false, showExpiry: false, showStaff: false,
    showYouSaved: false, feedLines: 0,
  },
  // A4
  "fbr-framed": {
    headerStyle: "band", detailLevel: "full", showCode: true,
    showAmountInWords: true, showPaymentStatus: true, showSignature: true,
    showBankDetails: true, copyLabel: "original", themeColor: "navy",
    feedLines: 0,
  },
  "modern-colour": {
    headerStyle: "band", detailLevel: "full", showCode: true,
    showAmountInWords: true, showPaymentStatus: true, showSignature: true,
    showBankDetails: true, showPaymentQr: true, themeColor: "emerald",
    feedLines: 0,
  },
  "pharmacy-a4": {
    detailLevel: "full", showCode: true, showDosage: true, showLicence: true,
    showAmountInWords: true, showPaymentStatus: true, showSignature: true,
    themeColor: "teal", feedLines: 0,
  },
  "spreadsheet-dense": {
    detailLevel: "full", showCode: true, fontSize: "small",
    sectionSpacing: "compact", showPreviousBalance: true,
    showPaymentStatus: true, feedLines: 0,
  },
  letterhead: {
    showAmountInWords: true, showPaymentStatus: true, showSignature: true,
    showBankDetails: true, themeColor: "navy", feedLines: 0,
  },
  "classic-ledger": {
    detailLevel: "full", showCode: true, showAmountInWords: true,
    showPreviousBalance: true, showPaymentStatus: true, showSignature: true,
    feedLines: 0,
  },
  // Legacy (unchanged from the pre-Vyapar defaults)
  standard: { showYouSaved: false, feedLines: 0 },
  minimal: { showYouSaved: false, feedLines: 0 },
  detailed: {
    headerStyle: "band", detailLevel: "full", showCode: true, showDosage: true,
    showYouSaved: false, feedLines: 0,
  },
  bold: { headerStyle: "band", density: "bold", showYouSaved: false, feedLines: 0 },
};

export function defaultOptionsForBase(base) {
  const b = validBase(base);
  return {
    headerStyle: "plain",
    showLogo: true,
    showStoreInfo: true,
    detailLevel: "basic",
    fontSize: "medium",
    density: "normal",
    footerNote: "",
    showCode: false,
    showBatch: true,
    showExpiry: true,
    showDiscount: true,
    showTax: true,
    showCustomer: true,
    showStoreName: true, showStoreAddress: true, showStorePhone: true,
    showDosage: false,
    showDue: true, showStaff: true, showThankYou: false,
    thankYouText: "", returnPolicy: "",
    alignment: "center", dividerStyle: "solid", sectionSpacing: "normal",
    // Vyapar extras — classic/legacy defaults; bases override above.
    showAmountInWords: false, showYouSaved: true, showBankDetails: false,
    showSignature: false, showPreviousBalance: false,
    showPaymentStatus: false, showLicence: false, showPaymentQr: false,
    documentTitle: "", urduHeaderLine: "",
    themeColor: "black", copyLabel: "none", feedLines: 2,
    sections: defaultSections(), dimensions: defaultDimensions(),
    layout: null, printerDevice: "",
    ...(BASE_OPTION_OVERRIDES[b] || {}),
  };
}

// Classic-base defaults (the old "standard" defaults, renamed).
export const CUSTOM_OPTION_DEFAULTS = defaultOptionsForBase(DEFAULT_THERMAL_TEMPLATE);

// Validate options against the canonical enums/types, filling anything
// missing or invalid from the base defaults and dropping unknown keys.
// Used on load (normalizeCustomTemplates) and by the gallery for
// create/clone/edit/duplicate, so the editor can never hold — or send —
// a value the API would reject.
export function sanitizeTemplateOptions(base, options) {
  const out = defaultOptionsForBase(base);
  if (!options || typeof options !== "object" || Array.isArray(options)) return out;
  for (const [key, values] of Object.entries(OPTION_ENUM_VALUES)) {
    const v = typeof options[key] === "string" ? options[key].trim().toLowerCase() : null;
    if (v !== null && values.includes(v)) out[key] = v;
  }
  if (typeof options.showDosage !== "boolean" && typeof options.detailLevel === "string") {
    out.showDosage = out.detailLevel === "full";
  }
  for (const key of OPTION_BOOL_KEYS) {
    if (typeof options[key] === "boolean") out[key] = options[key];
  }
  for (const [key, max] of [
    ["footerNote", 200], ["thankYouText", 200], ["returnPolicy", 300],
    ["documentTitle", 60], ["urduHeaderLine", 120],
  ]) {
    if (typeof options[key] === "string" && options[key].trim().length <= max) {
      out[key] = options[key].trim();
    }
  }
  // Blank lines fed after a thermal print so the tear-off clears the
  // head. Integer 0–10; anything else keeps the base default.
  if (options.feedLines !== undefined && options.feedLines !== null
      && options.feedLines !== "" && Number.isFinite(Number(options.feedLines))) {
    out.feedLines = Math.min(10, Math.max(0, Math.round(Number(options.feedLines))));
  }
  out.sections = sanitizeSections(options.sections);
  out.dimensions = sanitizeDimensions(options.dimensions);
  // Layout designer: absent/null keeps legacy behaviour exactly.
  out.layout = options.layout
    ? sanitizeLayout(options.layout, layoutLegacyShow(out, base)) : null;
  // Saved per template: which printer this layout was designed for
  // (informational; calibration still owns the actual device).
  out.printerDevice = typeof options.printerDevice === "string"
    ? options.printerDevice.trim().slice(0, 120) : "";
  return out;
}

export const isCustomTemplateId = (id) => String(id || "").startsWith("custom:");

export function normalizeCustomTemplates(payload) {
  const list = Array.isArray(payload)
    ? payload
    : payload?.templates || payload?.data || payload?.items || [];
  if (!Array.isArray(list)) return [];
  return list
    .filter((t) => t && typeof t === "object" && !Array.isArray(t) && t.id)
    .map((t) => {
      const base = validBase(t.base);
      return {
        id: String(t.id),
        name: typeof t.name === "string" && t.name.trim() ? t.name : String(t.id),
        base,
        custom: true,
        description: `Custom · based on ${templateById(base)?.name || base}`,
        options: sanitizeTemplateOptions(base, t.options),
      };
    });
}

// Append/replace ?template= on a document URL. The untouched signed URL
// is always used for the initial preview; this is only for switching.
export function urlWithTemplate(url, template) {
  if (!url || !template) return url;
  try {
    const absolute = /^https?:\/\//i.test(String(url));
    const u = new URL(String(url), "http://karobar.local");
    u.searchParams.set("template", template);
    return absolute ? u.href : u.pathname + u.search + u.hash;
  } catch {
    const sep = String(url).includes("?") ? "&" : "?";
    return `${url}${sep}template=${encodeURIComponent(template)}`;
  }
}

export function templateFromUrl(url) {
  try {
    return new URL(String(url), "http://karobar.local").searchParams.get("template") || null;
  } catch {
    return null;
  }
}

// Ctrl+P / Cmd+P only. Alt+P is ALWAYS the global product lookup
// (shortcutRegistry.js) — it never prints, even when a document print
// context is published (audit 2026-12-17: timing-dependent Alt+P).
export function isPrintShortcut(e) {
  if (!e || e.shiftKey) return false;
  const key = String(e.key || "").toLowerCase();
  if (key !== "p" && e.code !== "KeyP") return false;
  return Boolean((e.ctrlKey || e.metaKey) && !e.altKey);
}

// HTML documents built client-side used to auto-print on load
// (window.onload = () => window.print()). Malik's rule: nothing prints
// until the user presses Print in the popup — strip those scripts.
export function stripAutoPrintScripts(html) {
  return String(html || "").replace(
    /<script\b[^>]*>[\s\S]*?<\/script>/gi,
    (block) => (/window\.print\s*\(/.test(block) ? "" : block)
  );
}

// "Auto-print" repurposed: after a POS sale, auto-OPEN the print preview
// popup (never auto-print). Shop-PC local preference, default on.
const AUTO_OPEN_KEY = "karobar.printAutoOpenPopup";
export function getAutoOpenPrintPopup() {
  try {
    return window.localStorage.getItem(AUTO_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}
export function setAutoOpenPrintPopup(on) {
  try {
    window.localStorage.setItem(AUTO_OPEN_KEY, on ? "1" : "0");
  } catch { /* private mode */ }
}

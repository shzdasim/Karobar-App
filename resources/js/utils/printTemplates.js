// Print template catalogue shared by the print popup and the Settings
// template gallery. Built-ins are rendered by the server; customs come
// from GET /api/print-templates as
//   { id: 'custom:<slug>', name, base, options: { headerStyle, showLogo,
//     showStoreInfo, detailLevel, fontSize, density, footerNote, showCode,
//     showBatch, showExpiry, showDiscount, showTax, showCustomer } }
// and may be stored in thermal_template / passed as template=<custom id>.

export const BUILTIN_TEMPLATES = [
  { id: "standard", name: "Standard", description: "Classic layout with logo support" },
  { id: "minimal", name: "Minimal", description: "Clean 58mm receipt, essential details" },
  { id: "detailed", name: "Detailed", description: "Roomy 80mm receipt, complete header" },
  { id: "compact", name: "Compact", description: "Space-saving 58mm receipt" },
  { id: "bold", name: "Bold", description: "High-contrast 80mm receipt" },
  { id: "barcode", name: "Barcode", description: "Product barcodes + verification QR" },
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
];

const OPTION_ENUM_VALUES = Object.fromEntries(
  TEMPLATE_OPTION_SELECTS.map(([key, , values]) => [key, values.map(([v]) => v)])
);
const OPTION_BOOL_KEYS = [
  "showLogo", "showStoreInfo", "showCode", "showBatch", "showExpiry",
  "showDiscount", "showTax", "showCustomer",
];

const validBase = (base) =>
  BUILTIN_TEMPLATES.some((b) => b.id === base) ? base : "standard";

// Mirror of backend defaultOptions(base): a fresh custom template with
// no options touched looks like its base design.
export function defaultOptionsForBase(base) {
  const b = validBase(base);
  return {
    headerStyle: (b === "bold" || b === "detailed") ? "band" : "plain",
    showLogo: true,
    showStoreInfo: true,
    detailLevel: (b === "detailed" || b === "barcode") ? "full" : "basic",
    fontSize: "medium",
    density: b === "bold" ? "bold" : "normal",
    footerNote: "",
    showCode: b === "detailed" || b === "barcode",
    showBatch: true,
    showExpiry: true,
    showDiscount: true,
    showTax: true,
    showCustomer: true,
  };
}

// Backend standard-base defaults.
export const CUSTOM_OPTION_DEFAULTS = defaultOptionsForBase("standard");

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
  for (const key of OPTION_BOOL_KEYS) {
    if (typeof options[key] === "boolean") out[key] = options[key];
  }
  if (typeof options.footerNote === "string" && options.footerNote.trim().length <= 200) {
    out.footerNote = options.footerNote.trim();
  }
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
        description: `Custom · based on ${base}`,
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

// Ctrl+P / Cmd+P always; Alt+P only when a document context is published
// (else Alt+P stays the global product lookup).
export function isPrintShortcut(e, { hasDocument = false } = {}) {
  if (!e || e.shiftKey) return false;
  const key = String(e.key || "").toLowerCase();
  if (key !== "p" && e.code !== "KeyP") return false;
  if ((e.ctrlKey || e.metaKey) && !e.altKey) return true;
  if (e.altKey && !e.ctrlKey && !e.metaKey && hasDocument) return true;
  return false;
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

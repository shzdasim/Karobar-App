// Focus Panel sidebar logic (Malik approved 2026-12-28): Daily pins
// + 7 departments + Alt+K search bloom + evening halo. Pure logic
// only — ClassicSidebar renders it. The menu itself still comes from
// utils/navigation.js reshaped by distributionNavSections(); this
// file only regroups those exact items into departments. No page is
// renamed or lost: every item lands in exactly one department, and
// an unknown future item falls back by its old section.

export const FOCUS_DEPARTMENTS = [
  { key: "sell", name: "Sell & Counter", icon: "cart" },
  { key: "stock", name: "Stock & Purchase", icon: "cube" },
  { key: "distribution", name: "Distribution", icon: "truck" },
  { key: "money", name: "Money & Ledgers", icon: "banknotes" },
  { key: "people", name: "People & HR", icon: "users" },
  { key: "reports", name: "Reports", icon: "chart" },
  { key: "tools", name: "Tools & System", icon: "cog" },
];

// Explicit assignment + familiar order inside each department.
// Keyed "sectionKey:path" because Customers lives in the Customers
// section in Retail and in the Distribution section when the paid
// add-on reshapes the menu — same path, different department.
const DEPT_ORDER = {
  sell: [
    "sales:/sale-invoices/pos",
    "sales:/sale-invoices",
    "sales:/sale-invoices?tab=wholesale",
    "sales:/online-orders",
    "sales:/live-billing",
    "sales:/sale-returns",
    "customers:/whatsapp",
    "finance:/finance?tab=cash-drawer",
    "purchases:/purchasing?tab=user-demands",
    "field:/trade-schemes",
  ],
  stock: [
    "inventory:/products",
    "inventory:/batches",
    "purchases:/purchase-invoices",
    "purchases:/purchasing?tab=purchase-orders",
    "purchases:/purchase-orders/forecast",
    "purchases:/purchase-returns",
    "inventory:/catalog-masters?tab=suppliers",
    "inventory:/distribution/companies",
    "inventory:/catalog-masters",
    "inventory:/barcode-labels",
    "inventory:/stock-operations?tab=stock-adjustments",
    "inventory:/stock-operations?tab=stocktake-sessions",
    "inventory:/stock-operations?tab=stock-disposals",
    "inventory:/home-use",
  ],
  distribution: [
    "distribution:/parties?tab=customers",
    "distribution:/distribution/towns",
    "distribution:/distribution/salesmen",
    "distribution:/distribution/supply",
    "distribution:/distribution/schemes",
    "distribution:/distribution/recovery",
    "distribution:/distribution/claims",
    "distribution:/distribution/company-ledger",
    "distribution:/distribution/med-reps",
    "distribution:/distribution/med-reps?tab=spo",
    "distribution:/distribution/reports",
    "distribution:/distribution/reports/matrix",
    "distribution:/distribution/reports/scheme-cost",
    "distribution:/distribution/reports/compare",
    "distribution:/distribution/reports/mode-picture",
    "distribution:/distribution/urdu-reports",
    "distribution:/distribution/excel-formats",
    "distribution:/distribution/warranty",
    "distribution:/distribution/cheques",
    "distribution:/distribution/samples",
    "distribution:/distribution/shifts",
    "distribution:/distribution/invoice-books",
    "distribution:/distribution/start-empty",
  ],
  money: [
    "finance:/customer-ledger",
    "finance:/supplier-ledger",
    "finance:/finance?tab=accounts",
    "finance:/distribution/books",
    "finance:/finance?tab=payments",
    "finance:/finance?tab=expenses",
    "finance:/party-credits",
    "finance:/insurance",
    "finance:/finance?tab=accounting",
    "finance:/distribution/period-close",
    "finance:/distribution/excel-pack",
  ],
  people: [
    "customers:/parties?tab=customers",
    "customers:/parties?tab=doctors",
    "customers:/refills",
    "field:/bookers",
    "hr:/hr-payroll",
  ],
  reports: [
    "reports:/reports/financial",
    "reports:/reports/sales-purchases",
    "reports:/reports/inventory",
    "inventory:/distribution/dead-stock",
    "finance:/distribution/urdu-printing",
  ],
  tools: [
    "tools:/phone-upload",
    "tools:/phone-upload/inbox",
    "system:/data-management",
    "system:/access-control",
    "system:/ai-assistant",
    "system:/settings",
    "system:/distribution/help",
  ],
};

const SECTION_FALLBACK_DEPT = {
  sales: "sell",
  purchases: "stock",
  inventory: "stock",
  distribution: "distribution",
  customers: "people",
  field: "people",
  finance: "money",
  hr: "people",
  reports: "reports",
  tools: "tools",
  system: "tools",
};

const itemKey = (sectionKey, item) => `${sectionKey}:${item.path}`;

const ASSIGNMENT = new Map();
for (const [dept, keys] of Object.entries(DEPT_ORDER)) {
  keys.forEach((k, i) => ASSIGNMENT.set(k, { dept, order: i }));
}

export function departmentKeyFor(sectionKey, item) {
  return (
    ASSIGNMENT.get(itemKey(sectionKey, item))?.dept ||
    SECTION_FALLBACK_DEPT[sectionKey] ||
    "tools"
  );
}

// Regroup permission-filtered sections into departments. Items keep
// every field (perm, badge, quick-create, aliases, activeTabs);
// deptName/deptKey ride along for the bloom results. Empty
// departments are dropped — retail-only shops never see a
// Distribution department or teaser.
export function assignDepartments(sections) {
  const buckets = new Map(FOCUS_DEPARTMENTS.map((d) => [d.key, []]));
  for (const section of sections || []) {
    for (const item of section.items || []) {
      const dept = departmentKeyFor(section.key, item);
      const order =
        ASSIGNMENT.get(itemKey(section.key, item))?.order ?? 999;
      buckets.get(dept).push({ ...item, deptKey: dept, _order: order });
    }
  }
  return FOCUS_DEPARTMENTS.map((d) => ({
    ...d,
    items: buckets
      .get(d.key)
      .sort((a, b) => a._order - b._order)
      .map(({ _order, ...item }) => ({ ...item, deptName: d.name })),
  })).filter((d) => d.items.length > 0);
}

// ---- Daily pins -------------------------------------------------
// Dashboard is the fixed Daily anchor (never moves, not a pin);
// the user owns up to 5 starred pins under it = Daily 6 rows.
// Pins are shortcuts: every pinned page also lives in its
// department. Stored pins are never auto-moved or backfilled —
// defaults apply only until the user stars/un-stars something
// (or legacy Starred favourites are migrated).
export const DAILY_PIN_LIMIT = 5;
export const DASHBOARD_PIN = {
  name: "Dashboard",
  path: "/dashboard",
  icon: "home",
  deptName: "Daily",
  isDashboardAnchor: true,
};

export function defaultDailyPinPaths({
  businessMode = "retail",
  hasDistribution = false,
  hasWholesale = true,
  focus = "retail",
} = {}) {
  const customers = "/parties?tab=customers";
  if (hasDistribution && (businessMode === "distribution" || focus === "distribution")) {
    return [
      "/sale-invoices?tab=wholesale",
      "/distribution/recovery",
      "/products",
      customers,
      "/purchase-invoices",
    ];
  }
  if (hasDistribution && businessMode === "both") {
    return [
      "/sale-invoices",
      "/sale-invoices?tab=wholesale",
      "/products",
      customers,
      "/purchase-invoices",
    ];
  }
  // Retail: wholesale invoice when the wholesale system is on,
  // otherwise Barcode POS takes that Daily slot.
  return [
    "/sale-invoices",
    hasWholesale ? "/sale-invoices?tab=wholesale" : "/sale-invoices/pos",
    "/products",
    customers,
    "/purchase-invoices",
  ];
}

// Resolve what Daily shows. `storedPaths` null = user never
// customised -> mode defaults (permission-filtered, backfilled
// from sensible fallbacks so Daily stays 6 for permitted users).
// An array (even empty) is the user's own list: shown exactly,
// permission-filtered, never reordered or topped up.
const PIN_FALLBACKS = [
  "/sale-invoices",
  "/sale-invoices/pos",
  "/products",
  "/parties?tab=customers",
  "/purchase-invoices",
  "/customer-ledger",
  "/finance?tab=cash-drawer",
  "/batches",
  "/whatsapp",
];

export function resolveDailyPins(storedPaths, availableItems, defaults) {
  const byPath = new Map((availableItems || []).map((i) => [i.path, i]));
  const pick = (paths) => {
    const seen = new Set();
    const out = [];
    for (const p of paths || []) {
      if (seen.has(p) || !byPath.has(p)) continue;
      seen.add(p);
      out.push(byPath.get(p));
    }
    return out;
  };
  if (Array.isArray(storedPaths)) return pick(storedPaths);
  const pins = pick(defaults);
  for (const p of PIN_FALLBACKS) {
    if (pins.length >= DAILY_PIN_LIMIT) break;
    if (!pins.some((i) => i.path === p) && byPath.has(p)) pins.push(byPath.get(p));
  }
  return pins.slice(0, DAILY_PIN_LIMIT);
}

export function dailyPinsStorageKey(userId) {
  return `karobar_sidebar_daily_pins_v1:${userId ?? "anon"}`;
}
export function sidebarFocusStorageKey(userId) {
  return `karobar_sidebar_focus_v1:${userId ?? "anon"}`;
}

// ---- Search bloom ----------------------------------------------
// Layman aliases on top of each item's own aliases. Ranked:
// exact alias/name start first (tankhwah -> Salary page on top),
// then word-start, then contains. Department rides on every hit.
export const BLOOM_EXTRA_ALIASES = {
  "/hr-payroll": ["tankhwah", "tankha", "tankhwa", "salary", "payroll", "mulazim"],
  "/customer-ledger": ["udhar", "udhaar", "khata", "wasooli", "baqaya"],
  "/distribution/recovery": ["wasooli", "udhar", "udhaar", "collection", "khata"],
  "/distribution/reports/matrix": ["matrix", "who buys what", "stopped buying", "zero buyer"],
  "/distribution/reports/scheme-cost": ["bonus cost", "hidden discount", "scheme cost", "net rate"],
  "/distribution/reports/compare": ["period comparison", "growth", "variance"],
  "/distribution/reports/mode-picture": ["retail vs wholesale", "mode picture"],
  "/distribution/urdu-reports": ["urdu report", "اردو رپورٹ", "urdu print"],
  "/distribution/excel-formats": ["excel format", "company excel", "principal format"],
  "/distribution/warranty": ["warranty", "warranty split", "guarantee"],
  "/distribution/cheques": ["cheque", "cheques", "bounce", "deposit slip"],
  "/distribution/samples": ["samples", "sample stock", "doctor samples"],
  "/distribution/shifts": ["shift", "z report", "counter shift", "float"],
  "/distribution/invoice-books": ["invoice book", "book serial", "missing serial"],
  "/distribution/supply": ["challan", "gatepass", "builty", "supply"],
  "/batches": ["expiry", "expire", "expired", "batch"],
  "/distribution/dead-stock": ["maal khatam", "khatam maal", "dead stock", "slow maal"],
  "/products": ["maal", "dawai", "medicine", "items", "stock"],
  "/reports/inventory": ["maal khatam", "stock report", "maal"],
  "/finance?tab=expenses": ["kharcha", "expense"],
  "/distribution/books": ["roz namcha", "day close", "din band"],
  "/finance?tab=cash-drawer": ["galla", "drawer", "till"],
  "/sale-invoices": ["bill", "bills", "retail bill"],
  "/purchase-invoices": ["kharid", "purchase bill", "maal aya"],
  "/distribution/company-ledger": ["company ledger", "principal", "companys", "company balance"],
};

export function bloomAliasesFor(item) {
  return [...(BLOOM_EXTRA_ALIASES[item.path] || []), ...(item.aliases || [])];
}

export function searchBloom(items, query, limit = 8) {
  const q = String(query || "").trim().toLowerCase();
  const pool = items || [];
  if (!q) return pool.slice(0, limit);
  const scored = [];
  pool.forEach((item, poolIndex) => {
    const name = item.name.toLowerCase();
    const aliases = bloomAliasesFor(item).map((a) => a.toLowerCase());
    const dept = (item.deptName || "").toLowerCase();
    let score = -1;
    if (name === q) {
      // Exact page name always wins ("recovery" -> Recovery page,
      // never Salesmen & Routes which merely aliases recovery).
      score = 120;
    } else if (aliases.includes(q)) {
      // Exact alias: earlier alias = more primary (wasooli ->
      // Recovery before Customer Ledger in Both mode).
      score = 100 + Math.max(0, 10 - aliases.indexOf(q));
    }
    // Department name itself ("distribution") ranks its pages just
    // under an exact page/alias hit, in familiar department order —
    // Recovery/Supply must not fall out of the list behind every
    // Modules 8-14 page alphabetically (full-test A-03).
    else if (dept === q) score = 95;
    else if (name.startsWith(q) || aliases.some((a) => a.startsWith(q))) score = 80;
    else if (name.split(/\s+/).some((w) => w.startsWith(q))) score = 60;
    else if (name.includes(q) || aliases.some((a) => a.includes(q))) score = 40;
    else if (dept.includes(q)) score = 20;
    if (score >= 0) scored.push({ item, score, poolIndex });
  });
  return scored
    // Tie-break by pool (department/familiar) order, never A-Z:
    // "sale" keeps Sale Invoices above Distribution Reports.
    .sort((a, b) => b.score - a.score || a.poolIndex - b.poolIndex)
    .slice(0, limit)
    .map((s) => s.item);
}

// ---- Evening halo ----------------------------------------------
// Subtle, Settings-switchable (default ON). Evening = 17:00-22:59
// local. Anchors never move: the halo sits at the foot and only
// surfaces wasooli + day-close links that already exist.
export const HALO_START_HOUR = 17;
export const HALO_END_HOUR = 23; // exclusive

export function haloVisible({ enabled = true, hour } = {}) {
  if (!enabled) return false;
  const h = Number(hour);
  if (!Number.isFinite(h)) return false;
  return h >= HALO_START_HOUR && h < HALO_END_HOUR;
}

// Screenshot/test override: localStorage hour (0-23) wins over the
// clock so the evening state can be captured on demand.
export const HALO_HOUR_OVERRIDE_KEY = "karobar_sidebar_halo_hour_override";
export function haloHour(now = new Date(), storage) {
  try {
    const raw = storage?.getItem?.(HALO_HOUR_OVERRIDE_KEY);
    if (raw !== null && raw !== undefined && raw !== "") {
      const h = Number(raw);
      if (Number.isInteger(h) && h >= 0 && h <= 23) return h;
    }
  } catch {
    /* ignore */
  }
  return now.getHours();
}

// ---- Mode focus -------------------------------------------------
// The Retail/Distribution switch exists only in Both mode with the
// paid add-on entitled. It is a sidebar *focus* (which department
// set + Daily defaults show), never a business-mode change and
// never a licence bypass: Business Mode itself stays in Settings.
export function modeSwitchState({ businessMode, distributionEntitled, focus } = {}) {
  const show = businessMode === "both" && Boolean(distributionEntitled);
  const effectiveFocus = show
    ? focus === "retail"
      ? "retail"
      : "distribution"
    : businessMode === "distribution" && distributionEntitled
      ? "distribution"
      : "retail";
  return {
    show,
    focus: effectiveFocus,
    // Retail focus in Both mode tucks the Distribution department
    // away; every other state shows all permitted departments.
    hideDistributionDept: show && effectiveFocus === "retail",
  };
}

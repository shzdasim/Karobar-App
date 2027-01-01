// Distribution Module 1 — business mode + entitlement helpers.
//
// One pure-logic home for: parsing the distribution fields that ride
// on GET /api/sale-system (and GET /api/distribution/context), and
// reshaping the shared sidebar menu (utils/navigation.js) for the
// current business mode. Retail mode — or a licence without the paid
// Distribution add-on — returns the menu exactly as it was: no
// distribution screens, no locked teasers, zero disruption.

export const BUSINESS_MODES = ["retail", "distribution", "both"];

export const BUSINESS_MODE_LABELS = {
  retail: "Retail",
  distribution: "Distribution",
  both: "Retail + Distribution",
};

export const DEFAULT_CUSTOMER_TYPES = [
  "Retail Pharmacy",
  "Wholesale",
  "Doctor",
  "Institute / Hospital",
  "Distributor",
  "Stockist",
];

export const DEFAULT_DOCTOR_LABEL = "PMDC Registration No.";
export const DEFAULT_LICENCE_MODE = "warn";
export const DEFAULT_LICENCE_WARN_DAYS = 30;

// Settings keys owned by this module (settingsForm.js group
// "distribution"; catalogued exactly once in settingsCatalog.js).
// Company Ledger (proposal row 1): require-company-on-purchase rule.
export const DISTRIBUTION_COMPANY_LEDGER_SETTINGS_FIELDS = [
  "distribution_require_company_on_purchase",
];

// Block & Zone Routes (proposal row 2): require block/zone rule.
export const DISTRIBUTION_ROUTES_SETTINGS_FIELDS = [
  "distribution_require_route_mode",
];

// Med Rep / Doctor / SPO (proposal row 3): commission default +
// require rep/doctor rule (Off default, wholesale only).
export const DISTRIBUTION_MEDREP_SETTINGS_FIELDS = [
  "distribution_medrep_commission_percent",
  "distribution_require_medrep_mode",
];

export const DISTRIBUTION_MODULE2_SETTINGS_FIELDS = [
  "distribution_claims_enabled",
  "distribution_claim_approval_required",
  "distribution_claim_types",
  "distribution_claim_expiry_window_days",
  "distribution_claim_settlement_default",
  "distribution_recovery_print_default",
  "distribution_recovery_urdu_headings",
  "distribution_recovery_show_zero_balance",
  "distribution_collection_allocation_default",
  "distribution_dead_stock_days",
  "distribution_report_compare_default",
];

export const DISTRIBUTION_MODULE3_SETTINGS_FIELDS = [
  "distribution_gatepass_enabled",
  "distribution_gatepass_cartons_mode",
  "distribution_gatepass_freight_mode",
  "distribution_gatepass_number_prefix",
  "distribution_gatepass_number_next",
  "distribution_gatepass_print_a4_copies",
  "distribution_gatepass_print_thermal_copies",
  "distribution_schemes_enabled",
  "distribution_scheme_auto_apply",
  "distribution_scheme_approval_required",
  "distribution_scheme_manual_override_permission",
  "distribution_scheme_rest_end_rule",
  "distribution_late_discount_approval_required",
];

// Module 4 (period close/lock default OFF, Urdu printing, principal
// Excel pack auto-send OFF + recovery sheet OFF by default). Urdu
// fields live in the sale group so they sit in Settings → Printing &
// PDF; close/excel fields in the distribution group.
export const DISTRIBUTION_MODULE4_SETTINGS_FIELDS = [
  "distribution_period_lock_policy",
  "distribution_period_stock_count_required",
  "distribution_period_close_reminder",
  "distribution_period_backup_max_age_days",
  "distribution_excel_reminder_enabled",
  "distribution_excel_auto_send_enabled",
  "distribution_excel_recovery_sheet_default",
  "distribution_print_language",
  "distribution_urdu_font_size",
  "distribution_print_previous_balance",
];

export const DISTRIBUTION_MODULE5_SETTINGS_FIELDS = [
  "distribution_request_whatsapp_number",
  "distribution_request_whatsapp_message",
  "distribution_help_language",
];

export const DEFAULT_CLAIM_TYPES = [
  "Expiry", "Damage", "Rate Difference", "Scheme", "Shortage",
];

export function parseClaimTypes(value) {
  let list = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [...DEFAULT_CLAIM_TYPES];
    try { list = JSON.parse(trimmed); } catch { list = trimmed.split(","); }
  }
  if (!Array.isArray(list)) return [...DEFAULT_CLAIM_TYPES];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const label = String(item ?? "").trim();
    if (!label || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    out.push(label);
  }
  return out.length ? out : [...DEFAULT_CLAIM_TYPES];
}

export const DISTRIBUTION_SETTINGS_FIELDS = [
  "business_mode",
  "distribution_licence_mode",
  "distribution_licence_warn_days",
  "distribution_customer_types",
  "distribution_doctor_label",
  "distribution_print_licence_ntn",
];

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

export function normalizeBusinessMode(value) {
  const s = String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["distribution", "wholesale_distribution", "distributor"].includes(s)) {
    return "distribution";
  }
  if (["both", "retail_distribution", "retail_and_distribution", "retail+distribution"].includes(s)) {
    return "both";
  }
  return "retail";
}

export function normalizeLicenceMode(value) {
  const s = String(value || "").trim().toLowerCase();
  return ["off", "warn", "enforce"].includes(s) ? s : DEFAULT_LICENCE_MODE;
}

// Customer types may arrive as an array, a JSON string (settings
// storage), or a comma list. Always returns a clean, de-duplicated
// list of labels; empty input falls back to the defaults so pickers
// are never empty.
export function parseCustomerTypes(value) {
  let list = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [...DEFAULT_CUSTOMER_TYPES];
    try {
      list = JSON.parse(trimmed);
    } catch {
      list = trimmed.split(",");
    }
  }
  if (!Array.isArray(list)) return [...DEFAULT_CUSTOMER_TYPES];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const label = String(
      item && typeof item === "object" ? item.label ?? item.name ?? item.value ?? "" : item ?? ""
    ).trim();
    if (!label || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    out.push(label);
  }
  return out.length ? out : [...DEFAULT_CUSTOMER_TYPES];
}

// Parse the distribution slice of /api/sale-system or
// /api/distribution/context. Both spellings are accepted
// (distribution_entitled / entitled, distribution_licence_mode /
// licence_mode, ...) so the shell works whichever the backend sends.
// Absent fields = plain retail, not entitled: an old backend changes
// nothing on screen.
export function parseDistributionContext(data) {
  const d = data && typeof data === "object" ? data : {};
  const businessMode = normalizeBusinessMode(d.business_mode);
  const distributionEntitled = parseBool(
    d.distribution_entitled ?? d.entitled ?? d.distribution_addon_active,
    false
  );
  const distributionGrandfathered = parseBool(
    d.distribution_grandfathered ?? d.grandfathered,
    false
  );
  const warnDays = Number(
    d.distribution_licence_warn_days ?? d.licence_warn_days ?? d.warn_days
  );
  return {
    businessMode,
    businessModeLabel: BUSINESS_MODE_LABELS[businessMode],
    distributionEntitled,
    distributionGrandfathered,
    // Distribution screens exist only when the paid add-on is on the
    // licence AND the owner picked a distribution mode.
    hasDistribution: distributionEntitled && businessMode !== "retail",
    isDistributionOnly: distributionEntitled && businessMode === "distribution",
    isBothModes: distributionEntitled && businessMode === "both",
    licenceMode: normalizeLicenceMode(
      d.distribution_licence_mode ?? d.licence_mode
    ),
    licenceWarnDays:
      Number.isFinite(warnDays) && warnDays >= 0
        ? Math.round(warnDays)
        : DEFAULT_LICENCE_WARN_DAYS,
    customerTypes: parseCustomerTypes(
      d.distribution_customer_types ?? d.customer_types
    ),
    doctorLabel:
      String(d.distribution_doctor_label ?? d.doctor_label ?? "").trim() ||
      DEFAULT_DOCTOR_LABEL,
    // Backend default: print licence No. + NTN (CNIC never printed).
    printLicenceNtn: parseBool(
      d.distribution_print_licence_ntn ?? d.print_licence_ntn,
      true
    ),
    // Module 5 add-on state (trial/grace/read-only keep menus).
    addonStatus: String(d.distribution_addon_status ?? d.addon_status ?? "not_included"),
    canWriteDistribution: parseBool(
      d.distribution_can_write ?? d.can_write_distribution, distributionEntitled),
    distributionReadOnly: parseBool(
      d.distribution_read_only ?? d.read_only, false),
    addonExpiresAt: d.distribution_addon_expires_at ?? d.addon_expires_at ?? null,
    addonDaysLeft: d.distribution_addon_days_left ?? d.addon_days_left ?? null,
    addonWarningLevel: d.distribution_addon_warning_level ?? d.addon_warning_level ?? null,
    addonMessage: d.distribution_addon_message ?? d.addon_message ?? null,
    trial: d.distribution_trial ?? d.trial ?? null,
    bookersIncluded: Number(d.distribution_bookers_included ?? d.bookers_included ?? 0) || 0,
  };
}

export const RETAIL_DISTRIBUTION_CONTEXT = parseDistributionContext(null);

const DISTRIBUTION_SECTION = {
  key: "distribution",
  name: "Distribution",
  icon: "truck",
  items: [
    {
      name: "Customers",
      path: "/parties?tab=customers",
      icon: "users",
      perm: "customer.view",
      activeTabs: [null, "customers"],
      match: ["/customers"],
      aliases: ["customer", "pharmacy", "doctor", "institute", "distributor"],
    },
    {
      name: "Towns, Blocks & Zones",
      path: "/distribution/towns",
      icon: "mapPin",
      perm: "distribution.view",
      match: ["/distribution/towns"],
      aliases: ["town", "area", "route", "city", "block", "zone", "blocks", "zones", "route tree"],
      quickCreatePath: "/distribution/towns?new=1",
      quickCreatePerm: "distribution.manage",
      quickCreateLabel: "Add Town",
    },
    {
      name: "Salesmen & Routes",
      path: "/distribution/salesmen",
      icon: "route",
      perm: "distribution.view",
      match: ["/distribution/salesmen"],
      aliases: ["salesman", "salesmen", "supply man", "route", "recovery"],
      quickCreatePath: "/distribution/salesmen?new=1",
      quickCreatePerm: "distribution.manage",
      quickCreateLabel: "Add Salesman",
    },
    {
      // Module 3: gatepass / supply board; badge = waiting count.
      name: "Supply / Gatepass",
      path: "/distribution/supply",
      icon: "truck",
      perm: "gatepass.view",
      badge: "gatepass",
      match: ["/distribution/supply"],
      aliases: ["gatepass", "supply", "challan", "delivery", "builty", "freight", "packing", "load sheet"],
      quickCreatePath: "/distribution/supply?new=1",
      quickCreatePerm: "gatepass.create",
      quickCreateLabel: "New Gatepass",
    },
    {
      // Module 3: scheme / rate declarations, price list, rest-bonus.
      name: "Schemes & Rates",
      path: "/distribution/schemes",
      icon: "tag",
      perm: "schemes.view",
      match: ["/distribution/schemes"],
      aliases: ["scheme", "bonus", "rate declaration", "price list", "rest bonus", "late discount", "buy get free"],
      quickCreatePath: "/distribution/schemes?new=1",
      quickCreatePerm: "schemes.declare",
      quickCreateLabel: "New Scheme",
    },
    {
      // Module 2: town-wise udhar collection (Distribution/Both only).
      name: "Recovery",
      path: "/distribution/recovery",
      icon: "cash",
      perm: "recovery.view",
      match: ["/distribution/recovery"],
      aliases: ["recovery", "udhar", "udhaar", "collection", "wasooli"],
    },
    {
      // Module 2: company claims; badge = draft + approved-not-settled.
      name: "Company Claims",
      path: "/distribution/claims",
      icon: "fileInvoice",
      perm: "claims.view",
      badge: "claims",
      match: ["/distribution/claims"],
      aliases: ["claim", "expiry claim", "company claim", "damage claim", "scheme claim"],
      quickCreatePath: "/distribution/claims?new=1",
      quickCreatePerm: "claims.create",
      quickCreateLabel: "New Claim",
    },
    {
      // Company Ledger (proposal row 1): principal payable, claims
      // receivable, purchase split, parked COMPANYS opening.
      name: "Company Ledger",
      path: "/distribution/company-ledger",
      icon: "building",
      perm: "distribution.company_ledger",
      match: ["/distribution/company-ledger"],
      aliases: ["company ledger", "principal", "companys", "company balance", "principal ledger"],
      quickCreatePath: "/distribution/company-ledger?tab=entries",
      quickCreatePerm: "distribution.company_ledger",
      quickCreateLabel: "Record Company Payment / Receipt",
    },
    {
      // Med Rep / Doctor / SPO (proposal row 3): reps, doctors,
      // visits, SPO orders, commission report.
      name: "Med Reps & Doctors",
      path: "/distribution/med-reps",
      icon: "users",
      perm: "distribution.medrep.view",
      match: ["/distribution/med-reps"],
      aliases: ["med rep", "medical rep", "doctor", "clinic", "visit", "spo", "commission", "pmdc"],
      quickCreatePath: "/distribution/med-reps?tab=reps&new=1",
      quickCreatePerm: "distribution.medrep.manage",
      quickCreateLabel: "Add Med Rep",
    },
    {
      name: "SPO Orders",
      path: "/distribution/med-reps?tab=spo",
      icon: "clipboardList",
      perm: "distribution.medrep.view",
      match: ["/distribution/med-reps"],
      aliases: ["spo", "spo order", "special order", "promotion order"],
      quickCreatePath: "/distribution/med-reps?tab=spo&new=1",
      quickCreatePerm: "distribution.medrep.manage",
      quickCreateLabel: "New SPO Order",
    },
    {
      // Module 2: group-by report builder incl. Profit.
      name: "Group Reports",
      path: "/distribution/reports",
      icon: "chart",
      perm: "distribution.reports.view",
      match: ["/distribution/reports"],
      aliases: ["group report", "sales by town", "sales by zone", "sales by block", "sales by salesman", "profit by company", "report builder"],
    },
    {
      // Missing-features Module 4: who buys what / stopped buying.
      name: "Sales Matrix",
      path: "/distribution/reports/matrix",
      icon: "chart",
      perm: "reports.matrix",
      match: ["/distribution/reports/matrix"],
      aliases: ["sales matrix", "matrix", "who buys what", "stopped buying", "zero buyer", "product customer"],
    },
    {
      // Missing-features Module 5: scheme true cost + hidden discount.
      name: "Bonus & Hidden Discount",
      path: "/distribution/reports/scheme-cost",
      icon: "tag",
      perm: "reports.scheme_cost",
      match: ["/distribution/reports/scheme-cost"],
      aliases: ["bonus cost", "hidden discount", "scheme cost", "true cost", "net rate", "margin truth", "rest bonus due"],
    },
    {
      // Missing-features Module 6: week/month/quarter comparison.
      name: "Period Comparison",
      path: "/distribution/reports/compare",
      icon: "chart",
      perm: "reports.compare",
      match: ["/distribution/reports/compare"],
      aliases: ["period comparison", "compare", "growth", "last month", "this month vs last", "variance"],
    },
    {
      // Missing-features Module 7: retail vs wholesale split.
      name: "Retail vs Wholesale",
      path: "/distribution/reports/mode-picture",
      icon: "chart",
      perm: "reports.mode_picture",
      match: ["/distribution/reports/mode-picture"],
      aliases: ["retail vs wholesale", "mode picture", "retail wholesale split", "two businesses"],
    },

    {
      // Missing-features Module 8: full Urdu report centre.
      name: "Urdu Reports",
      path: "/distribution/urdu-reports",
      icon: "chart",
      perm: "printing.urdu_reports",
      match: ["/distribution/urdu-reports"],
      aliases: ["urdu report", "urdu reports", "اردو رپورٹ", "rtl", "urdu print"],
    },
    {
      // Missing-features Module 9: per-company Excel format builder.
      name: "Company Excel Formats",
      path: "/distribution/excel-formats",
      icon: "chart",
      perm: "distribution.excel_formats",
      match: ["/distribution/excel-formats"],
      aliases: ["excel format", "company excel", "principal format", "format builder"],
    },
    {
      // Missing-features Module 10: warranty split print.
      name: "Warranty Splitting",
      path: "/distribution/warranty",
      icon: "tag",
      perm: "sales.warranty",
      match: ["/distribution/warranty"],
      aliases: ["warranty", "warranty split", "warranty card", "guarantee"],
    },
    {
      // Missing-features Module 11: cheque register.
      name: "Cheque Register",
      path: "/distribution/cheques",
      icon: "chart",
      perm: "money.cheques",
      match: ["/distribution/cheques"],
      aliases: ["cheque", "cheques", "bounce", "deposit slip", "cheque due"],
    },
    {
      // Missing-features Module 12: samples register.
      name: "Samples Register",
      path: "/distribution/samples",
      icon: "tag",
      perm: "distribution.samples",
      match: ["/distribution/samples"],
      aliases: ["samples", "sample stock", "doctor samples", "free samples"],
    },
    {
      // Missing-features Module 13: shift sales + Z-report.
      name: "Shift Sales",
      path: "/distribution/shifts",
      icon: "chart",
      perm: "money.shifts",
      match: ["/distribution/shifts"],
      aliases: ["shift", "shift sales", "z report", "counter shift", "float"],
    },
    {
      // Missing-features Module 14: invoice book serial audit.
      name: "Invoice Book Serials",
      path: "/distribution/invoice-books",
      icon: "chart",
      perm: "sales.invoice_books",
      match: ["/distribution/invoice-books"],
      aliases: ["invoice book", "book serial", "serial audit", "missing serial"],
    },
    {
      // Module 5: start-empty trial home + setup wizard.
      name: "Start Empty",
      path: "/distribution/start-empty",
      icon: "checklist",
      perm: "distribution.view",
      match: ["/distribution/start-empty", "/distribution/setup", "/distribution/go-live"],
      aliases: ["start empty", "trial", "setup wizard", "go live", "checklist", "your data"],
    },
  ],
};

const COMPANIES_ITEM = {
  name: "Companies (Principals)",
  path: "/distribution/companies",
  icon: "building",
  perm: "distribution.view",
  match: ["/distribution/companies"],
  aliases: ["company", "principal", "manufacturer", "claim"],
  quickCreatePath: "/distribution/companies?new=1",
  quickCreatePerm: "distribution.manage",
  quickCreateLabel: "Add Company",
};

// Reshape NAV_SECTIONS for the business mode. Pure: the input menu is
// never mutated, and retail / no-add-on returns it untouched (same
// reference), which is the retail zero-change proof.
export function distributionNavSections(sections, context) {
  const ctx = context?.businessMode
    ? context
    : parseDistributionContext(context);
  if (!ctx.hasDistribution || !Array.isArray(sections)) return sections;

  const both = ctx.businessMode === "both";
  const out = [];
  for (const section of sections) {
    let items = section.items;

    if (section.key === "sales") {
      items = items
        .filter((item) => {
          if (both) return true;
          // Distribution-only: counter retail screens hide (design
          // shot 03); distribution invoices + returns stay. Fix A-03:
          // Online Orders (city customer-app desk) ALWAYS stays —
          // hiding the desk in Distribution-only mode lost orders.
          return ["Wholesale Invoices", "Sale Returns", "Online Orders"].includes(item.name);
        })
        .map((item) => {
          if (item.name === "Wholesale Invoices") {
            return {
              ...item,
              name: "Distribution Invoices",
              requiresWholesale: false,
              aliases: ["distribution", "wholesale", "b2b", "supply"],
              quickCreateLabel: "Create Distribution Invoice",
            };
          }
          if (item.name === "Sale Invoices" && both) {
            return { ...item, name: "Sale Invoices (Retail)" };
          }
          return item;
        });
    }

    if (section.key === "inventory") {
      items = [...items];
      const at = items.findIndex((item) => item.name === "Suppliers");
      items.splice(at >= 0 ? at + 1 : items.length, 0, { ...COMPANIES_ITEM });
    }

    if (section.key === "finance") {
      // Module 4: Principal Excel Pack is Distribution/Both only
      // (Period Close + Urdu Printing are both-modes, in base nav).
      items = [...items, {
        name: "Principal Excel Pack",
        path: "/distribution/excel-pack",
        icon: "fileSpreadsheet",
        perm: "excel_pack.view",
        match: ["/distribution/excel-pack"],
        aliases: ["excel pack", "principal", "company report", "xlsx", "monthly pack"],
      }];
    }

    if (section.key === "customers") {
      // Customers now lives in the DISTRIBUTION section — never twice.
      items = items.filter((item) => {
        if (item.name === "Customers") return false;
        if (!both && ["Doctors", "Refill Reminders"].includes(item.name)) {
          return false;
        }
        return true;
      });
    }

    if (items.length) out.push({ ...section, items });

    // Retail first in Both mode: the DISTRIBUTION section sits after
    // Inventory, below the retail Sales/Purchases/Inventory sections.
    if (section.key === "inventory") {
      out.push({
        ...DISTRIBUTION_SECTION,
        items: DISTRIBUTION_SECTION.items.map((item) => ({ ...item })),
      });
    }
  }
  return out;
}

// ---- Master-record field helpers (towns / salesmen / companies) ----

export const SUPPLY_DAYS = [
  "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
];

export const SALESMAN_ROLES = [
  { value: "salesman", label: "Salesman (orders + recovery)" },
  { value: "supply_man", label: "Supply Man (delivery + collection only)" },
  { value: "both", label: "Both (salesman + supply)" },
];

export function salesmanRoleLabel(role) {
  const found = SALESMAN_ROLES.find((r) => r.value === role);
  if (found) return found.label.split(" (")[0];
  return role ? String(role) : "Salesman";
}

// Areas arrive as ["Main Bazaar", ...], [{ name }, ...] or one comma
// string; the form edits them as one comma list (design shot 07).
export function areasToText(areas) {
  if (typeof areas === "string") return areas;
  if (!Array.isArray(areas)) return "";
  return areas
    .map((a) => String(a && typeof a === "object" ? a.name ?? "" : a ?? "").trim())
    .filter(Boolean)
    .join(", ");
}

export function parseAreasText(text) {
  const seen = new Set();
  const out = [];
  for (const part of String(text || "").split(",")) {
    const name = part.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

export function parseSupplyDays(value) {
  let list = value;
  if (typeof value === "string") {
    try {
      list = JSON.parse(value);
    } catch {
      list = value.split(",");
    }
  }
  if (!Array.isArray(list)) return [];
  const wanted = new Set(list.map((d) => String(d).trim().toLowerCase()));
  return SUPPLY_DAYS.filter((d) => wanted.has(d.toLowerCase()));
}

export function idList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (v && typeof v === "object" ? v.id : v))
    .filter((v) => v !== null && v !== undefined && v !== "")
    .map((v) => (Number.isFinite(Number(v)) ? Number(v) : v));
}

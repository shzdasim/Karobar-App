// navigation.js — the ONE menu definition for Karobar.
//
// ClassicSidebar (pinned / auto-hide dock) and the Glass bottom dock's
// More menu both render from NAV_SECTIONS, so grouping can never drift
// between them again. Icons are named here (`icon: "cube"`) and mapped
// to components by each renderer, which uses different sizes/classes.
//
// Prototype 1 — cleaned familiar sidebar (Malik approved 2026-12-17):
// familiar names only, no subtitles. Sections:
//   Sales · Purchases · Inventory · Customers & Pharmacy ·
//   Field & Bookers · Finance & Ledgers · HR · Reports · System
// Daily hub pages get their OWN entry via the hub's existing ?tab=
// deep link (Wholesale Invoices, Purchase Orders, Suppliers,
// Customers, Doctors, Cash & Bank, Cash Drawer, Payments, Expenses,
// Stock Adjustments …) instead of hiding inside a merged hub entry.
// The remaining hub tabs stay reachable the same way (User Demands,
// Stocktake Sessions, Quarantine & Disposal, Accounting), so no page
// that was reachable before is lost.
// Online Orders lives in Sales and is ALWAYS visible to users with
// its permission — ordering OFF only stops new orders/badge/alerts,
// it must not hide the desk (Malik could not find the page).
// Insurance/TPA sits with Finance (claims receivable), Refill
// Reminders with Customers & Pharmacy, Home/Personal Use with
// Inventory (stock out at cost), Trade Schemes with Field & Bookers.
//
// Item fields beyond name/path/icon/perm:
//   aliases       — extra words the sidebar filter matches
//                   (udhar/khata → Customer Ledger, tankhwah → HR …)
//   activeTabs    — when the current pathname is this item's hub
//                   path, the item is active only for these ?tab=
//                   values (null = no tab, i.e. the hub default), so
//                   split entries on one hub don't all light up.
//   match         — extra pathname prefixes that activate the item
//                   (legacy routes, create/detail pages).
//   exactExclude  — pathname prefixes that never activate it.
//   requiresWholesale — hidden unless the wholesale sale system is on
//                   (the Sales hub only renders that tab then).
//   badge         — badge key the renderers resolve to a count.

export const NAV_SECTIONS = [
  {
    key: "sales",
    name: "Sales",
    icon: "cart",
    items: [
      {
        name: "Barcode POS",
        path: "/sale-invoices/pos",
        icon: "qr",
        permAny: ["barcode-pos.view", "barcode-pos.create"],
        match: ["/sale-invoices/pos", "/sale-invoices/barcode-pos"],
        aliases: ["pos", "counter", "billing"],
      },
      {
        name: "Sale Invoices",
        path: "/sale-invoices",
        icon: "docCurrency",
        perm: "sale-invoice.view",
        activeTabs: [null, "retail"],
        match: ["/sale-invoices"],
        exactExclude: [
          "/sale-invoices/pos",
          "/sale-invoices/barcode-pos",
          "/sale-invoices/create/wholesale",
          "/sale-invoices/create-wholesale",
        ],
        aliases: ["retail", "sale bill", "bills"],
        quickCreatePath: "/sale-invoices/create/retail",
        quickCreatePerm: "sale-invoice.create",
        quickCreateLabel: "Create Retail Sale Invoice",
      },
      {
        name: "Wholesale Invoices",
        path: "/sale-invoices?tab=wholesale",
        icon: "storefront",
        perm: "sale-invoice.view",
        requiresWholesale: true,
        activeTabs: ["wholesale"],
        match: [
          "/wholesale-invoices",
          "/sale-invoices/create/wholesale",
          "/sale-invoices/create-wholesale",
        ],
        aliases: ["wholesale", "b2b"],
        quickCreatePath: "/sale-invoices/create/wholesale",
        quickCreatePerm: "sale-invoice.create",
        quickCreateLabel: "Create Wholesale Invoice",
      },
      {
        // Customer App desk. Always shown with permission; the badge
        // count is 0 while ordering is OFF (useCustomerAppOrders).
        name: "Online Orders",
        path: "/online-orders",
        icon: "bag",
        permAny: ["customer_app.orders.view", "customer_app.orders.manage"],
        badge: "onlineOrders",
        aliases: ["online", "customer app"],
      },
      {
        // Live Billing — real-time bills per terminal (Phase 1E).
        name: "Live Billing",
        path: "/live-billing",
        icon: "bolt",
        permAny: ["live-billing.view", "sale-invoice.view"],
        aliases: ["live", "terminal"],
      },
      {
        name: "Sale Returns",
        path: "/sale-returns",
        icon: "returnLeft",
        permAny: ["sale-return.view", "sale-return.create"],
        aliases: ["return", "refund"],
        quickCreatePath: "/sale-returns/create",
        quickCreatePerm: "sale-return.create",
        quickCreateLabel: "Create Sale Return",
      },
    ],
  },
  {
    key: "purchases",
    name: "Purchases",
    icon: "truck",
    items: [
      {
        name: "Purchase Invoices",
        path: "/purchase-invoices",
        icon: "clipboardList",
        permAny: ["purchase-invoice.view", "purchase-invoice.create"],
        aliases: ["purchase bill", "grn", "buying"],
        quickCreatePath: "/purchase-invoices/create",
        quickCreatePerm: "purchase-invoice.create",
        quickCreateLabel: "Create Purchase Invoice",
      },
      {
        name: "Purchase Orders",
        path: "/purchasing?tab=purchase-orders",
        icon: "clipboardCheck",
        perm: "purchase-order.view",
        activeTabs: ["purchase-orders"],
        match: ["/purchase-orders"],
        exactExclude: ["/purchase-orders/forecast"],
        aliases: ["purchase order", "po"],
      },
      {
        name: "Smart Order Forecast",
        path: "/purchase-orders/forecast",
        icon: "chart",
        perm: "purchase-order.view",
        aliases: ["forecast", "smart order", "reorder"],
      },
      {
        name: "User Demands",
        path: "/purchasing?tab=user-demands",
        icon: "clipboardList",
        permAny: ["user-demands.view"],
        activeTabs: [null, "user-demands"],
        match: ["/user-demands"],
        aliases: ["demand", "demands"],
      },
      {
        name: "Purchase Returns",
        path: "/purchase-returns",
        icon: "returnDown",
        permAny: ["purchase-return.view", "purchase-return.create"],
        aliases: ["return", "debit note"],
        quickCreatePath: "/purchase-returns/create",
        quickCreatePerm: "purchase-return.create",
        quickCreateLabel: "Create Purchase Return",
      },
    ],
  },
  {
    key: "inventory",
    name: "Inventory",
    icon: "cube",
    items: [
      {
        name: "Products",
        path: "/products",
        icon: "cube",
        perm: "product.view",
        aliases: ["items", "medicine", "stock", "maal", "dawai"],
        quickCreatePath: "/products/create",
        quickCreatePerm: "product.create",
        quickCreateLabel: "Add Product",
      },
      {
        name: "Batches & Expiry",
        path: "/batches",
        icon: "bolt",
        permAny: ["product.view", "product.update", "batch-expiry.view"],
        badge: "expiry",
        match: ["/batches", "/batch-expiry", "/product-batches"],
        aliases: ["expiry", "expire", "expired", "batch"],
      },
      {
        // Distribution Module 2: dead stock helps retail too — both modes.
        name: "Dead Stock",
        path: "/distribution/dead-stock",
        icon: "packageOff",
        perm: "dead-stock.view",
        match: ["/distribution/dead-stock"],
        aliases: ["dead stock", "slow stock", "not selling", "sleeping stock", "maal khatam", "khatam maal"],
      },
      {
        name: "Suppliers",
        path: "/catalog-masters?tab=suppliers",
        icon: "truck",
        perm: "supplier.view",
        activeTabs: ["suppliers"],
        match: ["/suppliers"],
        aliases: ["supplier", "vendor", "distributor"],
      },
      {
        name: "Brands & Categories",
        path: "/catalog-masters",
        icon: "squares",
        permAny: ["category.view", "brand.view"],
        activeTabs: [null, "categories", "brands"],
        match: ["/catalog-masters", "/categories", "/brands"],
        aliases: ["brand", "category", "categories", "catalog"],
      },
      {
        name: "Barcode Labels",
        path: "/barcode-labels",
        icon: "qr",
        permAny: ["barcode.view", "barcode.print"],
        aliases: ["barcode", "labels", "stickers", "studio"],
      },
      {
        name: "Stock Adjustments",
        path: "/stock-operations?tab=stock-adjustments",
        icon: "swap",
        perm: "stock-adjustment.view",
        activeTabs: [null, "stock-adjustments"],
        match: ["/stock-adjustments"],
        aliases: ["adjustment", "stock correction"],
      },
      {
        name: "Stocktake Sessions",
        path: "/stock-operations?tab=stocktake-sessions",
        icon: "clipboardCheck",
        perm: "stocktake.view",
        activeTabs: ["stocktake-sessions"],
        match: ["/stocktake-sessions"],
        aliases: ["stocktake", "physical count"],
      },
      {
        name: "Quarantine & Disposal",
        path: "/stock-operations?tab=stock-disposals",
        icon: "shield",
        perm: "stock-disposal.view",
        activeTabs: ["stock-disposals"],
        match: ["/stock-disposals"],
        aliases: ["disposal", "quarantine", "damaged"],
      },
      {
        // Goods taken home: stock out at cost, never a sale — an
        // inventory movement, so it lives with Inventory.
        name: "Home / Personal Use",
        path: "/home-use",
        icon: "home",
        permAny: ["home-issue.view", "home-issue.create", "home-issue.manage"],
        aliases: ["home use", "personal"],
      },
    ],
  },
  {
    key: "customers",
    name: "Customers & Pharmacy",
    icon: "users",
    items: [
      {
        name: "Customers",
        path: "/parties?tab=customers",
        icon: "userPlus",
        perm: "customer.view",
        activeTabs: [null, "customers"],
        match: ["/customers"],
        aliases: ["customer", "patient"],
      },
      {
        name: "Doctors",
        path: "/parties?tab=doctors",
        icon: "userPlus",
        perm: "doctor.view",
        activeTabs: ["doctors"],
        match: ["/doctors"],
        aliases: ["doctor"],
      },
      {
        name: "Refill Reminders",
        path: "/refills",
        icon: "refresh",
        permAny: ["refill.view", "refill.manage", "customer.view"],
        aliases: ["refill"],
      },
      {
        // WhatsApp — full page; the quick inbox is the Topbar popup.
        name: "WhatsApp",
        path: "/whatsapp",
        icon: "chat",
        perm: "whatsapp.view",
        badge: "whatsapp",
        aliases: ["whatsapp", "chat", "messages"],
      },
    ],
  },
  {
    key: "field",
    name: "Field & Bookers",
    icon: "storefront",
    items: [
      {
        name: "Bookers",
        path: "/bookers",
        icon: "storefront",
        permAny: ["booker.view", "booker.orders.view", "booker.orders.manage", "booker.routes.view", "field_force.view", "field_force.tracking.view", "booker.manage"],
        match: ["/bookers", "/field-force"],
        aliases: ["booker", "field force", "order booker"],
      },
      {
        name: "Trade Schemes",
        path: "/trade-schemes",
        icon: "tag",
        perm: "trade-scheme.view",
        aliases: ["scheme", "discount scheme"],
        quickCreatePath: "/trade-schemes/create",
        quickCreatePerm: "trade-scheme.create",
        quickCreateLabel: "Add Scheme",
      },
    ],
  },
  {
    key: "finance",
    name: "Finance & Ledgers",
    icon: "banknotes",
    items: [
      {
        name: "Customer Ledger",
        path: "/customer-ledger",
        icon: "users",
        permAny: ["customer-ledger.view", "customer.view"],
        aliases: ["udhar", "udhaar", "khata", "receivables", "wasooli", "baqaya"],
      },
      {
        name: "Supplier Ledger",
        path: "/supplier-ledger",
        icon: "storefront",
        permAny: ["supplier-ledger.view", "supplier.view"],
        aliases: ["supplier ledger", "payables"],
      },
      {
        name: "Cash & Bank",
        path: "/finance?tab=accounts",
        icon: "library",
        perm: "account.view",
        activeTabs: ["accounts"],
        match: ["/accounts"],
        aliases: ["cash", "bank", "accounts", "cash in hand"],
      },
      {
        name: "Cash Drawer",
        path: "/finance?tab=cash-drawer",
        icon: "banknotes",
        perm: "cash-drawer.view",
        activeTabs: ["cash-drawer"],
        match: ["/cash-drawer"],
        aliases: ["drawer", "till", "shift", "galla"],
      },
      {
        // Distribution Module 2: Day Book / Cash Book in both modes.
        name: "Day Book & Cash Book",
        path: "/distribution/books",
        icon: "book",
        perm: "books.view",
        match: ["/distribution/books"],
        aliases: ["day book", "cash book", "roz namcha", "daily book", "day close"],
      },
      {
        name: "Payments",
        path: "/finance?tab=payments",
        icon: "currency",
        perm: "payment.view",
        activeTabs: [null, "payments"],
        match: ["/payments"],
        aliases: ["payment", "receipt", "voucher"],
      },
      {
        name: "Expenses",
        path: "/finance?tab=expenses",
        icon: "clipboardList",
        perm: "expense.view",
        activeTabs: ["expenses"],
        match: ["/expenses"],
        aliases: ["expense", "kharcha"],
      },
      {
        name: "Party Credits",
        path: "/party-credits",
        icon: "currency",
        permAny: ["payment.view", "customer.view"],
        aliases: ["party credit", "advance"],
      },
      {
        // Claims, payer receivable and aging — a finance desk.
        name: "Insurance / TPA",
        path: "/insurance",
        icon: "shield",
        permAny: ["insurance.view", "insurance.manage", "customer.view"],
        aliases: ["insurance", "tpa", "claims"],
      },
      {
        name: "Accounting",
        path: "/finance?tab=accounting",
        icon: "calculator",
        permAny: ["account.view", "report.net-profit.view"],
        activeTabs: ["accounting"],
        match: ["/accounting"],
        aliases: ["accounting", "gl", "journal", "trial balance"],
      },
      {
        // Module 4: month/year close + period lock — both modes
        // (Retail benefits too); lock policy default OFF in Settings.
        name: "Period Close",
        path: "/distribution/period-close",
        icon: "lock",
        permAny: ["period.view", "account.view"],
        match: ["/distribution/period-close"],
        aliases: ["period close", "month close", "year close", "lock", "opening balance", "closing"],
      },
      {
        // Module 4: Urdu invoice/report printing — both modes.
        name: "Urdu Printing",
        path: "/distribution/urdu-printing",
        icon: "language",
        permAny: ["urdu_print.view", "setting.view"],
        match: ["/distribution/urdu-printing"],
        aliases: ["urdu", "urdu invoice", "urdu bill", "print language", "nastaliq"],
      },
    ],
  },
  {
    key: "hr",
    name: "HR",
    icon: "userGroup",
    items: [
      {
        name: "Employees, Salary & Advance Money",
        path: "/hr-payroll",
        icon: "userGroup",
        permAny: ["expense.view", "account.view", "user.view", "hr.view", "hr.manage"],
        aliases: ["tankhwah", "tankha", "tankhwa", "salary", "payroll", "employees", "attendance", "mulazim"],
      },
    ],
  },
  {
    key: "reports",
    name: "Reports",
    icon: "chart",
    items: [
      {
        name: "Financial & Tax",
        path: "/reports/financial",
        icon: "calculator",
        permAny: [
          "report.net-profit.view",
          "report.sale-detail.view",
          "account.view",
          "report.outstanding-aging.view",
        ],
        aliases: ["profit", "tax", "financial report"],
      },
      {
        name: "Sales, Purchases & Returns",
        path: "/reports/sales-purchases",
        icon: "docCurrency",
        permAny: [
          "report.sale-detail.view",
          "report.purchase-detail.view",
          "report.purchase-summary.view",
          "report.sale-returns.view",
          "report.purchase-returns.view",
          "report.cost-of-sale.view",
          "report.cost-of-sale-detail.view",
        ],
        aliases: ["sale report", "purchase report"],
      },
      {
        name: "Inventory & Stock",
        path: "/reports/inventory",
        icon: "cube",
        permAny: [
          "report.current-stock.view",
          "report.reorder.view",
          "report.product-comprehensive.view",
          "report.near-expiry-product.view",
          "report.stock-adjustment.view",
          "report.narcotics.view",
        ],
        aliases: ["stock report", "current stock"],
      },
    ],
  },
  {
    // Phone Upload hub (Malik-approved design 2026-12-27): daily-use
    // tool, not buried in Settings; Upload Inbox carries the
    // waiting-count badge.
    key: "tools",
    name: "Tools",
    icon: "deviceMobile",
    items: [
      {
        name: "Phone Upload",
        path: "/phone-upload",
        icon: "deviceMobile",
        permAny: ["phone_upload.view", "phone_upload.manage", "purchase-invoice.create", "distribution.documents.view", "distribution.documents.manage"],
        exactExclude: ["/phone-upload/inbox"],
        aliases: ["phone", "upload", "qr", "mobile", "document", "licence", "ntn"],
      },
      {
        name: "Upload Inbox",
        path: "/phone-upload/inbox",
        icon: "inbox",
        permAny: ["phone_upload.view", "phone_upload.manage", "purchase-invoice.create", "distribution.documents.view", "distribution.documents.manage"],
        badge: "phoneUpload",
        aliases: ["inbox", "waiting", "approve", "phone documents"],
      },
    ],
  },
  {
    key: "system",
    name: "System",
    icon: "cog",
    items: [
      {
        name: "Settings",
        path: "/settings",
        icon: "cog",
        permAny: ["setting.view"],
        aliases: ["settings", "configuration"],
      },
      {
        name: "Users & Roles",
        path: "/access-control",
        icon: "userGroup",
        permAny: ["user.view", "user.manage", "role.view"],
        match: ["/access-control", "/users", "/roles"],
        aliases: ["users", "roles", "permissions"],
      },
      {
        name: "Backups & Data",
        path: "/data-management",
        icon: "server",
        permAny: ["backup.view", "sqlite-import.manage", "setting.view"],
        match: ["/data-management", "/backups"],
        aliases: ["backup", "restore", "data", "server", "diagnostics", "sessions"],
      },
      {
        name: "Help & Training",
        path: "/distribution/help",
        icon: "help",
        permAny: ["sale-invoice.view", "distribution.view", "setting.view"],
        aliases: ["help", "training", "manual", "urdu help", "guide", "about", "version", "update", "check for updates"],
      },
      {
        name: "AI Assistant",
        path: "/ai-assistant",
        icon: "sparkles",
        permAny: ["setting.view"],
        aliases: ["ai", "cube", "assistant", "copilot", "groq", "gemini"],
      },
    ],
  },
];

// Sections expanded on first run (before the user collapses anything):
// the counter's daily work open, the rest one click away. Search and
// the active route always expand their section regardless.
export const NAV_DEFAULT_EXPANDED = {
  sales: true,
  purchases: true,
  inventory: true,
  customers: true,
  field: false,
  finance: false,
  hr: false,
  reports: false,
  tools: true,
  system: false,
};

export const NAV_ALL_ITEMS = NAV_SECTIONS.flatMap((s) =>
  s.items.map((item) => ({ ...item, sectionKey: s.key, sectionName: s.name })),
);

// Pathname part of a nav path ("/finance?tab=accounts" → "/finance").
export function navBasePath(path) {
  return String(path || "").split("?")[0];
}

// Is this nav item the current page? Split hub entries share one
// pathname, so on the hub path itself the ?tab= decides (activeTabs);
// anywhere else the match prefixes (legacy/create/detail routes)
// decide. exactExclude/exclude always wins.
export function isNavItemActive(item, pathname, search = "") {
  if (!item || !pathname) return false;
  const excluded = item.exactExclude || item.exclude;
  if (Array.isArray(excluded) && excluded.some((ex) => pathname === ex || pathname.startsWith(`${ex}/`))) {
    return false;
  }
  const base = navBasePath(item.path);
  if (pathname === base && Array.isArray(item.activeTabs)) {
    const tab = new URLSearchParams(search || "").get("tab");
    return item.activeTabs.includes(tab);
  }
  const prefixes = Array.isArray(item.match) && item.match.length > 0 ? item.match : [base];
  return prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

// Sidebar filter match: name, section name, or any alias
// (udhar/khata/expiry/tankhwah/supplier/wholesale/forecast …).
export function navItemMatchesSearch(item, sectionName, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return true;
  if (item.name.toLowerCase().includes(q)) return true;
  if (sectionName && sectionName.toLowerCase().includes(q)) return true;
  return (item.aliases || []).some((a) => a.toLowerCase().includes(q));
}

// Starred/dock paths saved before the Prototype 1 split pointed at
// merged hub entries; map them to the split entry that now owns the
// hub's default tab so favourites and dock layouts survive.
export const NAV_LEGACY_PATH_ALIASES = {
  "/catalog-masters": "/catalog-masters",
  "/parties": "/parties?tab=customers",
  "/purchasing": "/purchasing?tab=user-demands",
  "/stock-operations": "/stock-operations?tab=stock-adjustments",
  "/finance": "/finance?tab=payments",
};

export function resolveNavPath(path) {
  return NAV_LEGACY_PATH_ALIASES[path] || path;
}

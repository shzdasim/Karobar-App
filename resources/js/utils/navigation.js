// navigation.js — the ONE menu definition for Karobar.
//
// ClassicSidebar (pinned / auto-hide dock) and the Glass bottom dock's
// More menu both render from NAV_SECTIONS, so grouping can never drift
// between them again. Icons are named here (`icon: "cube"`) and mapped
// to components by each renderer, which uses different sizes/classes.
//
// Grouping (Malik, 2026-12-16 — scattered pages merged into their home):
//   Dashboard (standalone, rendered by each shell)
//   Sales & POS · Inventory · Purchases · Customers & Pharmacy ·
//   Field & Bookers · Finance & Ledgers · HR & Payroll · Reports · System
// Online Orders lives in Sales & POS and is ALWAYS visible to users
// with its permission — ordering OFF only stops new orders/badge/alerts,
// it must not hide the desk (Malik could not find the page).
// Insurance/TPA sits with Finance (claims receivable), Refill Reminders
// with Customers & Pharmacy, Home/Personal Use with Inventory (stock
// out at cost), Trade Schemes with Field & Bookers.

export const NAV_SECTIONS = [
  {
    key: "sales",
    name: "Sales & POS",
    icon: "cart",
    items: [
      {
        name: "Barcode POS",
        path: "/sale-invoices/pos",
        icon: "qr",
        permAny: ["barcode-pos.view", "barcode-pos.create"],
        match: ["/sale-invoices/pos", "/sale-invoices/barcode-pos"],
      },
      {
        name: "Sale Invoices",
        path: "/sale-invoices",
        icon: "docCurrency",
        perm: "sale-invoice.view",
        exactExclude: [
          "/sale-invoices/pos",
          "/sale-invoices/barcode-pos",
          "/sale-invoices/create/wholesale",
          "/sale-invoices/create-wholesale",
        ],
        quickCreatePath: "/sale-invoices/create/retail",
        quickCreatePerm: "sale-invoice.create",
        quickCreateLabel: "Create Retail Sale Invoice",
      },
      {
        // Customer App desk. Always shown with permission; the badge
        // count is 0 while ordering is OFF (useCustomerAppOrders).
        name: "Online Orders",
        path: "/online-orders",
        icon: "bag",
        permAny: ["customer_app.orders.view", "customer_app.orders.manage"],
        badge: "onlineOrders",
      },
      {
        // Live Billing — real-time bills per terminal (Phase 1E).
        name: "Live Billing",
        path: "/live-billing",
        icon: "bolt",
        permAny: ["live-billing.view", "sale-invoice.view"],
      },
      {
        name: "Sale Returns",
        path: "/sale-returns",
        icon: "returnLeft",
        permAny: ["sale-return.view", "sale-return.create"],
        quickCreatePath: "/sale-returns/create",
        quickCreatePerm: "sale-return.create",
        quickCreateLabel: "Create Sale Return",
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
      },
      {
        name: "Catalog & Suppliers",
        path: "/catalog-masters",
        icon: "squares",
        permAny: ["category.view", "brand.view", "supplier.view"],
        match: ["/catalog-masters", "/categories", "/brands", "/suppliers"],
      },
      {
        name: "Barcode Studio",
        path: "/barcode-labels",
        icon: "qr",
        permAny: ["barcode.view", "barcode.print"],
      },
      {
        name: "Stock Operations",
        path: "/stock-operations",
        icon: "swap",
        permAny: ["stock-adjustment.view", "stocktake.view", "stock-disposal.view", "product.view"],
        match: ["/stock-operations", "/stock-adjustments", "/stocktake-sessions", "/stock-disposals"],
      },
      {
        // Goods taken home: stock out at cost, never a sale — an
        // inventory movement, so it lives with Inventory.
        name: "Home / Personal Use",
        path: "/home-use",
        icon: "home",
        permAny: ["home-issue.view", "home-issue.create", "home-issue.manage"],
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
        quickCreatePath: "/purchase-invoices/create",
        quickCreatePerm: "purchase-invoice.create",
        quickCreateLabel: "Create Purchase Invoice",
      },
      {
        name: "Purchasing & Demands",
        path: "/purchasing",
        icon: "clipboardCheck",
        permAny: ["user-demands.view", "user-demand.view", "purchase-order.view", "purchase-invoice.view"],
        match: ["/purchasing", "/purchase-orders", "/user-demands"],
      },
      {
        name: "Purchase Returns",
        path: "/purchase-returns",
        icon: "returnDown",
        permAny: ["purchase-return.view", "purchase-return.create"],
        quickCreatePath: "/purchase-returns/create",
        quickCreatePerm: "purchase-return.create",
        quickCreateLabel: "Create Purchase Return",
      },
    ],
  },
  {
    key: "customers",
    name: "Customers & Pharmacy",
    icon: "users",
    items: [
      {
        name: "Customers & Doctors",
        path: "/parties",
        icon: "userPlus",
        permAny: ["customer.view", "doctor.view"],
        match: ["/parties", "/customers", "/doctors"],
      },
      {
        name: "Refill Reminders",
        path: "/refills",
        icon: "refresh",
        permAny: ["refill.view", "refill.manage", "customer.view"],
      },
      {
        // WhatsApp — full page; the quick inbox is the Topbar popup.
        name: "WhatsApp Inbox",
        path: "/whatsapp",
        icon: "chat",
        perm: "whatsapp.view",
        badge: "whatsapp",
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
      },
      {
        name: "Trade Schemes",
        path: "/trade-schemes",
        icon: "tag",
        perm: "trade-scheme.view",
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
      },
      {
        name: "Supplier Ledger",
        path: "/supplier-ledger",
        icon: "storefront",
        permAny: ["supplier-ledger.view", "supplier.view"],
      },
      {
        name: "Finance & Accounting",
        path: "/finance",
        icon: "library",
        permAny: ["payment.view", "cash-drawer.view", "account.view", "expense.view", "report.net-profit.view", "accounting.view", "finance.view"],
        match: ["/finance", "/accounting", "/accounts", "/payments", "/cash-drawer", "/expenses"],
      },
      {
        name: "Party Credits",
        path: "/party-credits",
        icon: "currency",
        permAny: ["payment.view", "party-credit.view", "customer.view"],
      },
      {
        // Claims, payer receivable and aging — a finance desk.
        name: "Insurance / TPA",
        path: "/insurance",
        icon: "shield",
        permAny: ["insurance.view", "insurance.manage", "customer.view"],
      },
    ],
  },
  {
    key: "hr",
    name: "HR & Payroll",
    icon: "userGroup",
    items: [
      {
        name: "HR, Payroll & Commissions",
        path: "/hr-payroll",
        icon: "userGroup",
        permAny: ["expense.view", "account.view", "user.view", "hr.view", "payroll.view", "employee.view"],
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
        permAny: ["settings.view", "setting.view"],
      },
      {
        name: "Users & Roles",
        path: "/access-control",
        icon: "userGroup",
        permAny: ["user.view", "user.manage", "role.view"],
        match: ["/access-control", "/users", "/roles"],
      },
      {
        name: "Backups & Data",
        path: "/data-management",
        icon: "server",
        permAny: ["backup.view", "sqlite-import.manage", "data-management.view"],
        match: ["/data-management", "/backups"],
      },
    ],
  },
];

// Sections expanded on first run (before the user collapses anything):
// the counter's daily work open, the rest one click away. Search and
// the active route always expand their section regardless.
export const NAV_DEFAULT_EXPANDED = {
  sales: true,
  inventory: true,
  purchases: false,
  customers: true,
  field: false,
  finance: false,
  hr: false,
  reports: false,
  system: false,
};

export const NAV_ALL_ITEMS = NAV_SECTIONS.flatMap((s) =>
  s.items.map((item) => ({ ...item, sectionKey: s.key, sectionName: s.name })),
);

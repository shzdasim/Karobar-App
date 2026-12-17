// resources/js/components/sidebar-templates/ClassicSidebar.jsx
import React, { useState, useRef, useEffect, useMemo, useCallback } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  HomeIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronDownIcon,
  BuildingStorefrontIcon,
  UsersIcon,
  Squares2X2Icon,
  TagIcon,
  ShieldCheckIcon,
  ArrowPathIcon,
  CubeIcon,
  ClipboardDocumentListIcon,
  ArrowUturnLeftIcon,
  DocumentCurrencyDollarIcon,
  ArrowUturnDownIcon,
  ClipboardDocumentCheckIcon,
  ArrowsRightLeftIcon,
  BanknotesIcon,
  BeakerIcon,
  ChartBarIcon,
  Cog6ToothIcon,
  UserGroupIcon,
  KeyIcon,
  ShoppingCartIcon,
  UserPlusIcon,
  TruckIcon,
  CurrencyDollarIcon,
  ClipboardDocumentIcon,
  DocumentTextIcon,
  CalculatorIcon,
  ClipboardDocumentListIcon as ReportIcon,
  ClockIcon,
  HandRaisedIcon,
  ServerIcon,
  QrCodeIcon,
  ChatBubbleLeftRightIcon,
  BuildingLibraryIcon,
  ShieldExclamationIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
  PlusIcon,
  StarIcon as StarOutlineIcon,
  BoltIcon,
  MapPinIcon,
  ArrowsPointingOutIcon,
  ArrowsPointingInIcon,
  LockClosedIcon,
  LockOpenIcon,
  BookOpenIcon,
  PrinterIcon,
  ArrowUpTrayIcon,
} from "@heroicons/react/24/outline";
import { StarIcon as StarSolidIcon } from "@heroicons/react/24/solid";
import { usePermissions } from "@/api/usePermissions";
import { useTheme } from "@/context/ThemeContext";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { preloadRoute } from "@/routes/index.jsx";
import { SidebarNavSkeleton } from "@/components/PageSkeleton.jsx";
import { focusElement, rovingNextIndex } from "@/utils/keyboardNav.js";
import {
  isNavItemActive,
  navItemMatchesSearch,
  resolveNavPath,
} from "@/utils/navigation.js";

const FAVORITES_STORAGE_KEY = "karobar_sidebar_favorites";
// v3: Prototype 1 familiar sections 2026-12-17 — old keys
// (items/bookers/invoices/returns) no longer exist, start fresh.
const EXPANDED_SECTIONS_STORAGE_KEY = "karobar_sidebar_expanded_sections_v3";

// Section color mapping
const SECTION_CONFIG = {
  favorites: { key: "primary" },
  sales: { key: "secondary" },
  purchases: { key: "tertiary" },
  inventory: { key: "primary" },
  customers: { key: "secondary" },
  field: { key: "tertiary" },
  finance: { key: "secondary" },
  hr: { key: "tertiary" },
  reports: { key: "tertiary" },
  system: { key: "primary" },
};

const getThemeColor = (theme, colorKey, variant = "color") => {
  if (!theme) return "#3b82f6";
  const key = `${colorKey}_${variant}`;
  return theme[key] || "#3b82f6";
};

export default function ClassicSidebar({
  appName,
  logoUrl,
  isPinned = false,
  onTogglePin,
  isDockOpen = false,
  onRequestCloseDock,
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef(null);

  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const { theme } = useTheme();
  const { hasWholesale } = useSaleSystem();
  const { loading: permsLoading, has } = usePermissions();
  const [expiryAlertCount, setExpiryAlertCount] = useState(
    () => Number(window.__karobarExpiryAlertCount || 0)
  );

  // Favorites state persisted in localStorage
  const [favorites, setFavorites] = useState(() => {
    try {
      const saved = localStorage.getItem(FAVORITES_STORAGE_KEY);
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  // Expanded accordion sections state
  const [expandedSections, setExpandedSections] = useState(() => {
    try {
      const saved = localStorage.getItem(EXPANDED_SECTIONS_STORAGE_KEY);
      if (saved) return JSON.parse(saved);
    } catch {
      /* ignore */
    }
    return {
      favorites: true,
      sales: true,
      purchases: true,
      inventory: true,
      customers: true,
      field: false,
      finance: false,
      hr: false,
      reports: false,
      system: false,
    };
  });

  // Track which collapsed panels have finished their exit transition so we can set `hidden`
  const [hiddenPanels, setHiddenPanels] = useState(() =>
    Object.fromEntries(
      Object.entries(expandedSections).map(([k, v]) => [k, !v])
    )
  );

  // When in floating dock mode, always show full expanded width (never icon-only rail)
  const effectiveCollapsed = isPinned ? collapsed : false;

  useEffect(() => {
    const onExpiryCount = (e) => {
      setExpiryAlertCount(Number(e?.detail || 0));
    };
    window.addEventListener("expiry-alert-count", onExpiryCount);
    return () => {
      window.removeEventListener("expiry-alert-count", onExpiryCount);
    };
  }, []);

  // WhatsApp unread badge: deliberately NOT counted here. The Topbar
  // owns the one inbound-total poll and the badge (see useWhatsAppUnread)
  // — a second poll in the sidebar would double the traffic and could
  // drift. The sidebar entry below is just the link to the full page.
  const brandName = appName && appName !== "ERP" ? appName : "Karobar App";
  const logoCandidates = [
    ...new Set([logoUrl, "/logo.png"].filter(Boolean)),
  ];

  // Prototype 1 — cleaned familiar sidebar (Malik approved
  // 2026-12-17): familiar names only, no subtitles. Daily hub pages
  // get their OWN entry via the hub's existing ?tab= deep link
  // (Wholesale Invoices, Purchase Orders, Suppliers, Customers,
  // Doctors, Cash & Bank, Cash Drawer, Payments, Expenses, Stock
  // Adjustments …); the remaining hub tabs stay reachable the same
  // way (User Demands, Stocktake Sessions, Quarantine & Disposal,
  // Accounting), so no page reachable before is lost. Matching rules
  // (aliases, tab-aware active) live in utils/navigation.js.
  const rawSections = useMemo(
    () => [
      {
        key: "sales",
        name: "Sales",
        icon: <ShoppingCartIcon className="w-4 h-4" />,
        items: [
          {
            name: "Barcode POS",
            path: "/sale-invoices/pos",
            icon: <QrCodeIcon className="w-5 h-5" />,
            permAny: ["barcode-pos.view", "barcode-pos.create"],
            match: ["/sale-invoices/pos", "/sale-invoices/barcode-pos"],
            aliases: ["pos", "counter", "billing"],
          },
          {
            name: "Sale Invoices",
            path: "/sale-invoices",
            icon: <DocumentCurrencyDollarIcon className="w-5 h-5" />,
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
          ...(hasWholesale
            ? [
                {
                  name: "Wholesale Invoices",
                  path: "/sale-invoices?tab=wholesale",
                  icon: <BuildingStorefrontIcon className="w-5 h-5" />,
                  perm: "sale-invoice.view",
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
              ]
            : []),
          {
            // Live Billing — real-time bills per terminal on the
            // server/main PC (Phase 1E). Admin permission only.
            name: "Live Billing",
            path: "/live-billing",
            icon: <BoltIcon className="w-5 h-5" />,
            perm: "live-billing.view",
            aliases: ["live", "terminal"],
          },
          {
            name: "Sale Returns",
            path: "/sale-returns",
            icon: <ArrowUturnLeftIcon className="w-5 h-5" />,
            perm: "sale-return.view",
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
        icon: <TruckIcon className="w-4 h-4" />,
        items: [
          {
            name: "Purchase Invoices",
            path: "/purchase-invoices",
            icon: <ClipboardDocumentListIcon className="w-5 h-5" />,
            perm: "purchase-invoice.view",
            aliases: ["purchase bill", "grn", "buying"],
            quickCreatePath: "/purchase-invoices/create",
            quickCreatePerm: "purchase-invoice.create",
            quickCreateLabel: "Create Purchase Invoice",
          },
          {
            name: "Purchase Orders",
            path: "/purchasing?tab=purchase-orders",
            icon: <ClipboardDocumentCheckIcon className="w-5 h-5" />,
            perm: "purchase-order.view",
            activeTabs: ["purchase-orders"],
            match: ["/purchase-orders"],
            exactExclude: ["/purchase-orders/forecast"],
            aliases: ["purchase order", "po"],
          },
          {
            name: "Smart Order Forecast",
            path: "/purchase-orders/forecast",
            icon: <ChartBarIcon className="w-5 h-5" />,
            perm: "purchase-order.view",
            aliases: ["forecast", "smart order", "reorder"],
          },
          {
            name: "User Demands",
            path: "/purchasing?tab=user-demands",
            icon: <HandRaisedIcon className="w-5 h-5" />,
            perm: "user-demands.view",
            activeTabs: [null, "user-demands"],
            match: ["/user-demands"],
            aliases: ["demand", "demands"],
          },
          {
            name: "Purchase Returns",
            path: "/purchase-returns",
            icon: <ArrowUturnDownIcon className="w-5 h-5" />,
            perm: "purchase-return.view",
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
        icon: <CubeIcon className="w-4 h-4" />,
        items: [
          {
            name: "Products",
            path: "/products",
            icon: <CubeIcon className="w-5 h-5" />,
            perm: "product.view",
            aliases: ["items", "medicine", "stock"],
            quickCreatePath: "/products/create",
            quickCreatePerm: "product.create",
            quickCreateLabel: "Add Product",
          },
          {
            name: "Batches & Expiry",
            path: "/batches",
            icon: <BoltIcon className="w-5 h-5" />,
            permAny: ["product.view", "product.update", "batch-expiry.view"],
            match: ["/batches", "/batch-expiry", "/product-batches"],
            aliases: ["expiry", "expire", "expired", "batch"],
          },
          {
            name: "Suppliers",
            path: "/catalog-masters?tab=suppliers",
            icon: <TruckIcon className="w-5 h-5" />,
            perm: "supplier.view",
            activeTabs: ["suppliers"],
            match: ["/suppliers"],
            aliases: ["supplier", "vendor", "distributor"],
          },
          {
            name: "Brands & Categories",
            path: "/catalog-masters",
            icon: <Squares2X2Icon className="w-5 h-5" />,
            permAny: ["category.view", "brand.view"],
            activeTabs: [null, "categories", "brands"],
            match: ["/catalog-masters", "/categories", "/brands"],
            aliases: ["brand", "category", "categories", "catalog"],
          },
          {
            name: "Barcode Labels",
            path: "/barcode-labels",
            icon: <QrCodeIcon className="w-5 h-5" />,
            permAny: ["barcode.view", "barcode.print"],
            aliases: ["barcode", "labels", "stickers", "studio"],
          },
          {
            name: "Stock Adjustments",
            path: "/stock-operations?tab=stock-adjustments",
            icon: <ArrowsRightLeftIcon className="w-5 h-5" />,
            perm: "stock-adjustment.view",
            activeTabs: [null, "stock-adjustments"],
            match: ["/stock-adjustments"],
            aliases: ["adjustment", "stock correction"],
          },
          {
            name: "Stocktake Sessions",
            path: "/stock-operations?tab=stocktake-sessions",
            icon: <ClipboardDocumentCheckIcon className="w-5 h-5" />,
            perm: "stocktake.view",
            activeTabs: ["stocktake-sessions"],
            match: ["/stocktake-sessions"],
            aliases: ["stocktake", "physical count"],
          },
          {
            name: "Quarantine & Disposal",
            path: "/stock-operations?tab=stock-disposals",
            icon: <ShieldExclamationIcon className="w-5 h-5" />,
            perm: "stock-disposal.view",
            activeTabs: ["stock-disposals"],
            match: ["/stock-disposals"],
            aliases: ["disposal", "quarantine", "damaged"],
          },
          {
            name: "Home / Personal Use",
            path: "/home-use",
            icon: <HomeIcon className="w-5 h-5" />,
            permAny: ["home-issue.view", "home-issue.create", "home-issue.manage"],
            aliases: ["home use", "personal"],
          },
        ],
      },
      {
        key: "customers",
        name: "Customers & Pharmacy",
        icon: <UsersIcon className="w-4 h-4" />,
        items: [
          {
            name: "Customers",
            path: "/parties?tab=customers",
            icon: <UserPlusIcon className="w-5 h-5" />,
            perm: "customer.view",
            activeTabs: [null, "customers"],
            match: ["/customers"],
            aliases: ["customer", "patient"],
          },
          {
            name: "Doctors",
            path: "/parties?tab=doctors",
            icon: <UserPlusIcon className="w-5 h-5" />,
            perm: "doctor.view",
            activeTabs: ["doctors"],
            match: ["/doctors"],
            aliases: ["doctor"],
          },
          {
            name: "Refill Reminders",
            path: "/refills",
            icon: <ArrowPathIcon className="w-5 h-5" />,
            permAny: ["refill.view", "refill.manage", "customer.view"],
            aliases: ["refill"],
          },
          {
            // WhatsApp — full page; the quick inbox is the Topbar popup.
            name: "WhatsApp Inbox",
            path: "/whatsapp",
            icon: <ChatBubbleLeftRightIcon className="w-5 h-5" />,
            perm: "whatsapp.view",
            aliases: ["whatsapp", "chat", "messages"],
          },
        ],
      },
      {
        key: "field",
        name: "Field & Bookers",
        icon: <BuildingStorefrontIcon className="w-4 h-4" />,
        items: [
          {
            name: "Bookers",
            path: "/bookers",
            icon: <BuildingStorefrontIcon className="w-5 h-5" />,
            permAny: ["booker.view", "booker.orders.view", "booker.orders.manage", "booker.routes.view", "field_force.view", "field_force.tracking.view", "booker.manage"],
            match: ["/bookers", "/field-force"],
            aliases: ["booker", "field force", "order booker"],
          },
          {
            name: "Trade Schemes",
            path: "/trade-schemes",
            icon: <TagIcon className="w-5 h-5" />,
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
        icon: <BanknotesIcon className="w-4 h-4" />,
        items: [
          {
            name: "Customer Ledger",
            path: "/customer-ledger",
            icon: <UsersIcon className="w-5 h-5" />,
            perm: "customer-ledger.view",
            aliases: ["udhar", "udhaar", "khata", "receivables"],
          },
          {
            name: "Supplier Ledger",
            path: "/supplier-ledger",
            icon: <BuildingStorefrontIcon className="w-5 h-5" />,
            perm: "supplier-ledger.view",
            aliases: ["supplier ledger", "payables"],
          },
          {
            name: "Cash & Bank",
            path: "/finance?tab=accounts",
            icon: <BuildingLibraryIcon className="w-5 h-5" />,
            perm: "account.view",
            activeTabs: ["accounts"],
            match: ["/accounts"],
            aliases: ["cash", "bank", "accounts", "cash in hand"],
          },
          {
            name: "Cash Drawer",
            path: "/finance?tab=cash-drawer",
            icon: <BanknotesIcon className="w-5 h-5" />,
            perm: "cash-drawer.view",
            activeTabs: ["cash-drawer"],
            match: ["/cash-drawer"],
            aliases: ["drawer", "till", "shift"],
          },
          {
            name: "Payments",
            path: "/finance?tab=payments",
            icon: <CurrencyDollarIcon className="w-5 h-5" />,
            perm: "payment.view",
            activeTabs: [null, "payments"],
            match: ["/payments"],
            aliases: ["payment", "receipt", "voucher"],
          },
          {
            name: "Expenses",
            path: "/finance?tab=expenses",
            icon: <ClipboardDocumentListIcon className="w-5 h-5" />,
            perm: "expense.view",
            activeTabs: ["expenses"],
            match: ["/expenses"],
            aliases: ["expense", "kharcha"],
          },
          {
            name: "Party Credits",
            path: "/party-credits",
            icon: <BanknotesIcon className="w-5 h-5" />,
            perm: "payment.view",
            aliases: ["party credit", "advance"],
          },
          {
            name: "Insurance / TPA",
            path: "/insurance",
            icon: <ShieldCheckIcon className="w-5 h-5" />,
            permAny: ["insurance.view", "insurance.manage", "customer.view"],
            aliases: ["insurance", "tpa", "claims"],
          },
          {
            name: "Accounting",
            path: "/finance?tab=accounting",
            icon: <CalculatorIcon className="w-5 h-5" />,
            permAny: ["account.view", "report.net-profit.view"],
            activeTabs: ["accounting"],
            match: ["/accounting"],
            aliases: ["accounting", "gl", "journal", "trial balance"],
          },
        ],
      },
      {
        key: "hr",
        name: "HR",
        icon: <UserGroupIcon className="w-4 h-4" />,
        items: [
          {
            name: "HR, Payroll & Commissions",
            path: "/hr-payroll",
            icon: <UserGroupIcon className="w-5 h-5" />,
            permAny: ["expense.view", "account.view", "user.view"],
            aliases: ["tankhwah", "tankha", "salary", "payroll", "employees", "attendance"],
          },
        ],
      },
      {
        key: "reports",
        name: "Reports",
        icon: <ChartBarIcon className="w-4 h-4" />,
        items: [
          {
            name: "Financial & Tax",
            path: "/reports/financial",
            icon: <CalculatorIcon className="w-5 h-5" />,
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
            icon: <DocumentCurrencyDollarIcon className="w-5 h-5" />,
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
            icon: <CubeIcon className="w-5 h-5" />,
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
        key: "system",
        name: "System",
        icon: <Cog6ToothIcon className="w-4 h-4" />,
        items: [
          {
            name: "Settings",
            path: "/settings",
            icon: <Cog6ToothIcon className="w-5 h-5" />,
            perm: "settings.view",
            aliases: ["settings", "configuration"],
          },
          {
            name: "Users & Roles",
            path: "/access-control",
            icon: <UserGroupIcon className="w-5 h-5" />,
            permAny: ["user.view", "user.manage", "role.view"],
            match: ["/access-control", "/users", "/roles"],
            aliases: ["users", "roles", "permissions"],
          },
          {
            name: "Backups & Data",
            path: "/data-management",
            icon: <ServerIcon className="w-5 h-5" />,
            permAny: ["backup.view", "sqlite-import.manage"],
            match: ["/data-management", "/backups"],
            aliases: ["backup", "restore", "data"],
          },
        ],
      },
    ],
    [hasWholesale]
  );

  // Tab-aware: split hub entries (e.g. Customers vs Doctors on
  // /parties) light up only for their own ?tab= — see navigation.js.
  const isItemActive = useCallback(
    (item) => isNavItemActive(item, pathname, search),
    [pathname, search]
  );

  // Filter sections by user permissions and search query
  const visibleSections = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const allowedSections = rawSections
      .map((section) => {
        const permittedItems = section.items
          .filter((it) => {
            if (it.permAny) {
              return !permsLoading && it.permAny.some((p) => has(p));
            }
            if (it.perm) {
              return !permsLoading && has(it.perm);
            }
            return true;
          })
          .map((it) => ({
            ...it,
            parent: section.key,
            canQuickCreate:
              Boolean(it.quickCreatePath) &&
              (!it.quickCreatePerm || (!permsLoading && has(it.quickCreatePerm))),
          }));

        const matchingItems = q
          ? permittedItems.filter((it) => navItemMatchesSearch(it, section.name, q))
          : permittedItems;

        return {
          ...section,
          items: matchingItems,
          allPermittedItems: permittedItems,
        };
      })
      .filter((sec) => sec.items.length > 0);

    // Build Starred / Favorites section at the top if user has starred items
    const allPermittedFlat = allowedSections.flatMap((s) => s.allPermittedItems);
    const favItems = favorites
      .map((favPath) =>
        allPermittedFlat.find((it) => it.path === resolveNavPath(favPath))
      )
      .filter(Boolean)
      .filter((it) => navItemMatchesSearch(it, "", q));

    if (favItems.length > 0) {
      return [
        {
          key: "favorites",
          name: "Starred",
          icon: <StarSolidIcon className="w-4 h-4 text-amber-400" />,
          items: favItems.map((it) => ({ ...it, isFavoriteSection: true })),
        },
        ...allowedSections,
      ];
    }

    return allowedSections;
  }, [rawSections, permsLoading, has, searchQuery, favorites]);

  // Automatically expand whichever section owns the currently active route
  useEffect(() => {
    const activeSec = visibleSections.find(
      (sec) => sec.key !== "favorites" && sec.items.some((item) => isItemActive(item))
    );
    if (activeSec && !expandedSections[activeSec.key]) {
      setHiddenPanels((prev) => ({ ...prev, [activeSec.key]: false }));
      setExpandedSections((prev) => {
        const next = { ...prev, [activeSec.key]: true };
        try {
          localStorage.setItem(EXPANDED_SECTIONS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          /* ignore */
        }
        return next;
      });
    }
  }, [pathname, search, visibleSections, isItemActive]);

  const toggleFavorite = useCallback((e, path) => {
    e.preventDefault();
    e.stopPropagation();
    setFavorites((prev) => {
      const exists = prev.includes(path);
      const next = exists ? prev.filter((p) => p !== path) : [...prev, path];
      try {
        localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const toggleSection = useCallback((sectionKey) => {
    setExpandedSections((prev) => {
      const willExpand = !prev[sectionKey];
      if (willExpand) {
        // Unhide before expanding so CSS block-size transition runs smoothly
        setHiddenPanels((hp) => ({ ...hp, [sectionKey]: false }));
      }
      const next = { ...prev, [sectionKey]: willExpand };
      try {
        localStorage.setItem(EXPANDED_SECTIONS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const allExpanded = useMemo(() => {
    return visibleSections.every((s) => expandedSections[s.key]);
  }, [visibleSections, expandedSections]);

  const toggleAllSections = useCallback(() => {
    const target = !allExpanded;
    const next = {};
    visibleSections.forEach((s) => {
      next[s.key] = target;
    });
    if (target) {
      setHiddenPanels({});
    }
    setExpandedSections((prev) => {
      const merged = { ...prev, ...next };
      try {
        localStorage.setItem(EXPANDED_SECTIONS_STORAGE_KEY, JSON.stringify(merged));
      } catch {
        /* ignore */
      }
      return merged;
    });
  }, [allExpanded, visibleSections]);

  const getSectionTheme = (sectionKey) => {
    const config = SECTION_CONFIG[sectionKey] || SECTION_CONFIG.sales;
    const colorKey = config.key || "primary";
    return {
      key: colorKey,
      baseColor: getThemeColor(theme, colorKey, "color"),
      hoverColor: getThemeColor(theme, colorKey, "hover"),
      lightColor: getThemeColor(theme, colorKey, "light"),
    };
  };

  // Keyboard navigation: the nav is ONE Tab stop (roving tabindex).
  // ↑/↓/Home/End move through Dashboard, section headers and page
  // links in visual order; → reaches a row's quick-create/star
  // actions, ← returns. Focus scrolls the nav scrollbar along.
  const isSearching = searchQuery.trim().length > 0;
  const showDashboardLink =
    !searchQuery.trim() || "dashboard".includes(searchQuery.trim().toLowerCase());
  const mainNavKeys = useMemo(() => {
    const keys = [];
    if (showDashboardLink) keys.push("dashboard");
    visibleSections.forEach((sec) => {
      if (!effectiveCollapsed) keys.push(`sec:${sec.key}`);
      const isOpen = effectiveCollapsed || isSearching || expandedSections[sec.key];
      if (isOpen) sec.items.forEach((it) => keys.push(`${sec.key}:${it.path}`));
    });
    return keys;
  }, [visibleSections, effectiveCollapsed, isSearching, expandedSections, showDashboardLink]);

  const itemRefs = useRef({});
  const [focusedKey, setFocusedKey] = useState(null);
  const activeItemKey = useMemo(() => {
    for (const sec of visibleSections) {
      const hit = sec.items.find((it) => isItemActive(it));
      if (hit) return `${sec.key}:${hit.path}`;
    }
    return null;
  }, [visibleSections, isItemActive]);
  const rovingKey =
    focusedKey && mainNavKeys.includes(focusedKey)
      ? focusedKey
      : activeItemKey && mainNavKeys.includes(activeItemKey)
        ? activeItemKey
        : mainNavKeys[0];
  const navTabIndex = (key) => (key === rovingKey ? 0 : -1);
  const registerNavRef = (key) => (el) => {
    itemRefs.current[key] = el;
  };
  const focusNavKey = (key) => {
    if (!key) return;
    setFocusedKey(key.replace(/:(plus|star)$/, ""));
    focusElement(itemRefs.current[key]);
  };

  function handleKeyDown(e) {
    const key = e.target?.dataset?.navKey;
    if (!key) return; // headers/filter no longer teleport into the list
    const mainKey = key.replace(/:(plus|star)$/, "");
    const idx = mainNavKeys.indexOf(mainKey);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      const next = rovingNextIndex(e.key, idx, mainNavKeys.length, "vertical");
      if (next === -1) return;
      e.preventDefault();
      focusNavKey(mainNavKeys[next]);
    } else if (e.key === "ArrowRight") {
      if (key.endsWith(":plus")) {
        e.preventDefault();
        focusNavKey(`${mainKey}:star`);
      } else if (!key.endsWith(":star") && !key.startsWith("sec:") && key !== "dashboard") {
        const action = itemRefs.current[`${mainKey}:plus`] ? "plus" : "star";
        if (itemRefs.current[`${mainKey}:${action}`]) {
          e.preventDefault();
          focusNavKey(`${mainKey}:${action}`);
        }
      } else if (key.startsWith("sec:") && !expandedSections[key.slice(4)] && !isSearching) {
        e.preventDefault();
        toggleSection(key.slice(4));
      }
    } else if (e.key === "ArrowLeft") {
      if (key.endsWith(":star") && itemRefs.current[`${mainKey}:plus`]) {
        e.preventDefault();
        focusNavKey(`${mainKey}:plus`);
      } else if (key.endsWith(":plus") || key.endsWith(":star")) {
        e.preventDefault();
        focusNavKey(mainKey);
      } else if (key.startsWith("sec:") && expandedSections[key.slice(4)] && !isSearching) {
        e.preventDefault();
        toggleSection(key.slice(4));
      }
    }
  }

  const widthCls = effectiveCollapsed
    ? "workspace-sidebar-collapsed"
    : "workspace-sidebar-expanded";

  return (
    <aside className="workspace-sidebar">
      <div className={`workspace-sidebar-inner ${widthCls}`}>
        {/* Brand & Dock Mode Header */}
        <div className="workspace-sidebar-brand">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <picture className="workspace-brand-mark">
                <span aria-hidden="true">{brandName.slice(0, 1).toUpperCase()}</span>
                {logoCandidates.map((src) => (
                  <img
                    key={src}
                    src={src}
                    alt={brandName}
                    className="absolute inset-0 h-full w-full object-contain rounded-xl hidden"
                    onLoad={(e) => {
                      const imgs = e.currentTarget.parentElement.querySelectorAll("img");
                      imgs.forEach((im) => (im.style.display = "none"));
                      e.currentTarget.style.display = "block";
                    }}
                  />
                ))}
              </picture>
              {!effectiveCollapsed && (
                <div className="flex flex-col min-w-0">
                  <span className="workspace-brand-name leading-tight">{brandName}</span>
                  <span className="text-xs font-bold text-slate-500 dark:text-slate-400 hidden lg:flex items-center gap-1">
                    <span
                      className={`inline-block w-1.5 h-1.5 rounded-full ${
                        isPinned ? "bg-blue-500" : "bg-emerald-500"
                      }`}
                    />
                    {isPinned ? "Pinned Sidebar" : "Auto-Hide Dock"}
                  </span>
                </div>
              )}
            </div>

            {/* Pin / Unpin Dock Button on Desktop */}
            {!effectiveCollapsed && onTogglePin && (
              <button
                type="button"
                onClick={onTogglePin}
                title={
                  isPinned
                    ? "Switch to macOS Auto-Hide Dock (opens on left-edge hover)"
                    : "Pin sidebar open permanently"
                }
                aria-label={isPinned ? "Switch to auto-hide dock" : "Pin sidebar"}
                className={`hidden lg:inline-flex p-1.5 rounded-xl border text-xs font-medium transition-all cursor-pointer shrink-0 ${
                  isPinned
                    ? "bg-blue-500/10 border-blue-500/30 text-blue-600 dark:text-blue-400 hover:bg-blue-500/20"
                    : "bg-slate-500/8 border-slate-200/80 dark:border-slate-700/80 text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-500/15"
                }`}
              >
                {isPinned ? (
                  <LockClosedIcon className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <LockOpenIcon className="w-4 h-4" aria-hidden="true" />
                )}
              </button>
            )}

            {/* Mobile Drawer Close Button */}
            {!effectiveCollapsed && onRequestCloseDock && (
              <button
                type="button"
                onClick={onRequestCloseDock}
                title="Close navigation menu"
                aria-label="Close navigation menu"
                className="lg:hidden w-11 h-11 inline-flex items-center justify-center rounded-xl border border-slate-200/80 dark:border-slate-700/80 bg-slate-500/8 text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-all cursor-pointer shrink-0"
              >
                <XMarkIcon className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
          </div>

          {/* Quick Filter Input & Expand/Collapse All */}
          {!effectiveCollapsed && (
            <div className="mt-2.5 flex items-center gap-1.5">
              <div className="relative flex-1 min-w-0">
                <MagnifyingGlassIcon
                  className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  ref={searchInputRef}
                  data-sidebar-filter
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      focusNavKey(mainNavKeys[0]);
                    }
                  }}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter menu... udhar, expiry, tankhwah (/)"
                  aria-label="Filter navigation menu"
                  className="w-full h-8.5 pl-8 pr-7 text-base sm:text-sm font-semibold rounded-xl bg-slate-500/8 dark:bg-slate-800/70 border border-slate-200/70 dark:border-slate-700/70 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40 transition-all"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label="Clear menu filter"
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                  >
                    <XMarkIcon className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={toggleAllSections}
                title={allExpanded ? "Collapse all sections" : "Expand all sections"}
                aria-label={allExpanded ? "Collapse all sections" : "Expand all sections"}
                className="h-8 w-8 inline-flex items-center justify-center rounded-xl bg-slate-500/8 dark:bg-slate-800/70 border border-slate-200/70 dark:border-slate-700/70 text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors cursor-pointer shrink-0"
              >
                {allExpanded ? (
                  <ArrowsPointingInIcon className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <ArrowsPointingOutIcon className="w-3.5 h-3.5" aria-hidden="true" />
                )}
              </button>
            </div>
          )}
        </div>

        {/* Navigation Sections */}
        <nav
          className="workspace-navigation"
          role="navigation"
          aria-label="Main navigation"
          onKeyDown={handleKeyDown}
        >
          {/* Standalone Pinned Dashboard Link */}
          {showDashboardLink && (
            <div className="mb-1.5 pb-1.5 border-b border-gray-200/60 dark:border-slate-700/60">
              <div
                className="workspace-nav-row group/navitem relative flex items-center"
                style={{ "--nav-accent": getThemeColor(theme, "primary", "color") }}
              >
                <Link
                  to="/dashboard"
                  ref={registerNavRef("dashboard")}
                  data-nav-key="dashboard"
                  tabIndex={navTabIndex("dashboard")}
                  onMouseEnter={() => preloadRoute("/dashboard")}
                  onFocus={() => {
                    setFocusedKey("dashboard");
                    preloadRoute("/dashboard");
                  }}
                  onClick={() => {
                    if (!isPinned && onRequestCloseDock) {
                      onRequestCloseDock();
                    }
                  }}
                  className={`workspace-nav-item flex-1 min-w-0 ${
                    pathname === "/dashboard" || pathname.startsWith("/dashboard/")
                      ? "workspace-nav-item-active"
                      : ""
                  }`}
                  style={{ "--nav-accent": getThemeColor(theme, "primary", "color") }}
                  aria-current={pathname === "/dashboard" ? "page" : undefined}
                  title={effectiveCollapsed ? "Dashboard" : undefined}
                >
                  <span
                    className={[
                      "workspace-nav-icon shrink-0 relative",
                      pathname === "/dashboard" ? "" : "text-gray-500 dark:text-gray-400",
                    ].join(" ")}
                    style={{
                      color:
                        pathname === "/dashboard"
                          ? getThemeColor(theme, "primary", "color")
                          : undefined,
                    }}
                  >
                    <HomeIcon className="w-4.5 h-4.5" aria-hidden="true" />
                  </span>
                  {!effectiveCollapsed && (
                    <span className="workspace-nav-title truncate font-bold">
                      Dashboard
                    </span>
                  )}
                </Link>
              </div>
            </div>
          )}

          {permsLoading ? (
            <SidebarNavSkeleton collapsed={effectiveCollapsed} includeDashboard={false} />
          ) : visibleSections.length === 0 ? (
            <div className="py-8 px-4 text-center text-sm font-semibold text-slate-400 dark:text-slate-500">
              No menu items match &ldquo;{searchQuery}&rdquo;
            </div>
          ) : (
            visibleSections.map((section) => {
              const sectionConfig = getSectionTheme(section.key);
              const isOpen =
                effectiveCollapsed || isSearching || Boolean(expandedSections[section.key]);
              const hasActiveChild = section.items.some((it) => isItemActive(it));
              const sectionAlertCount =
                section.key === "inventory" ? expiryAlertCount : 0;
              const hasSectionAlert = sectionAlertCount > 0;

              let lastSubGroup = null;

              return (
                <div key={section.key} className="mb-1">
                  {/* Section Header / Accordion Trigger */}
                  {effectiveCollapsed ? (
                    <div
                      className="flex items-center justify-center py-2.5 mx-2 mt-1.5 border-b border-gray-200/70 dark:border-slate-700/70"
                      title={section.name}
                    >
                      <span style={{ color: sectionConfig.baseColor }}>
                        {React.cloneElement(section.icon, {
                          className: "w-4 h-4",
                          "aria-hidden": "true",
                        })}
                      </span>
                    </div>
                  ) : (
                    <button
                      type="button"
                      ref={registerNavRef(`sec:${section.key}`)}
                      data-nav-key={`sec:${section.key}`}
                      tabIndex={navTabIndex(`sec:${section.key}`)}
                      onFocus={() => setFocusedKey(`sec:${section.key}`)}
                      onClick={() => toggleSection(section.key)}
                      aria-expanded={isOpen}
                      aria-controls={`sidebar-sec-${section.key}`}
                      className="workspace-nav-section"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="shrink-0"
                          style={{ color: sectionConfig.baseColor }}
                        >
                          {React.cloneElement(section.icon, {
                            className: "w-4 h-4",
                            "aria-hidden": "true",
                          })}
                        </span>
                        <span
                          className={`workspace-nav-section-label truncate ${
                            hasActiveChild ? "text-slate-900 dark:text-slate-100" : ""
                          }`}
                        >
                          {section.name}
                        </span>
                        {hasActiveChild && !isOpen && (
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: sectionConfig.baseColor }}
                          />
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {hasSectionAlert && !isOpen && (
                          <span
                            className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold text-white ${
                              section.key === "system"
                                ? "bg-emerald-500"
                                : "bg-amber-500"
                            }`}
                          >
                            {sectionAlertCount}
                          </span>
                        )}
                        <span className="text-xs font-bold px-1.5 py-0.5 rounded-md bg-slate-500/10 text-slate-600 dark:text-slate-300">
                          {section.items.length}
                        </span>
                        <ChevronDownIcon
                          className={`w-3.5 h-3.5 transition-transform duration-200 ${
                            isOpen ? "rotate-0" : "-rotate-90"
                          }`}
                          aria-hidden="true"
                        />
                      </div>
                    </button>
                  )}

                  {/* Collapsible Accordion Panel */}
                  <div
                    id={`sidebar-sec-${section.key}`}
                    inert={!isOpen}
                    hidden={!isOpen && Boolean(hiddenPanels[section.key])}
                    onTransitionEnd={(e) => {
                      if (
                        e.target === e.currentTarget &&
                        e.propertyName === "block-size" &&
                        !isOpen
                      ) {
                        setHiddenPanels((hp) => ({ ...hp, [section.key]: true }));
                      }
                    }}
                    className={`workspace-accordion-panel ${isOpen ? "is-expanded" : ""}`}
                  >
                    {section.items.map((item) => {
                      const uniqueKey = `${section.key}:${item.path}`;
                      const active = isItemActive(item);
                      const isFav = favorites.some((f) => resolveNavPath(f) === item.path);
                      const showSubGroupHeader =
                        !effectiveCollapsed &&
                        item.subGroup &&
                        item.subGroup !== lastSubGroup;
                      if (item.subGroup) {
                        lastSubGroup = item.subGroup;
                      }

                      return (
                        <React.Fragment key={uniqueKey}>
                          {showSubGroupHeader && (
                            <div className="workspace-nav-subgroup px-3 pt-2.5 pb-1 text-xs font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              {item.subGroup}
                            </div>
                          )}

                          <div
                            className="workspace-nav-row group/navitem relative flex items-center"
                            style={{ "--nav-accent": sectionConfig.baseColor }}
                          >
                            <Link
                              to={item.path}
                              ref={registerNavRef(uniqueKey)}
                              data-nav-key={uniqueKey}
                              tabIndex={navTabIndex(uniqueKey)}
                              onMouseEnter={() => preloadRoute(item.path)}
                              onClick={() => {
                                if (!isPinned && onRequestCloseDock) {
                                  onRequestCloseDock();
                                }
                              }}
                              className={`workspace-nav-item flex-1 min-w-0 ${
                                active ? "workspace-nav-item-active" : ""
                              } ${
                                !effectiveCollapsed
                                  ? item.canQuickCreate
                                    ? "pr-16"
                                    : "pr-10"
                                  : ""
                              }`}
                              style={{ "--nav-accent": sectionConfig.baseColor }}
                              onFocus={() => {
                                setFocusedKey(uniqueKey);
                                preloadRoute(item.path);
                              }}
                              aria-current={active ? "page" : undefined}
                              title={effectiveCollapsed ? item.name : undefined}
                            >
                              <span
                                className={[
                                  "workspace-nav-icon shrink-0 relative",
                                  active ? "" : "text-gray-500 dark:text-gray-400",
                                ].join(" ")}
                                style={{
                                  color: active ? sectionConfig.baseColor : undefined,
                                }}
                              >
                                {React.cloneElement(item.icon, {
                                  className: "w-4.5 h-4.5",
                                  "aria-hidden": "true",
                                })}
                                {effectiveCollapsed &&
                                  item.path === "/batch-expiry" &&
                                  expiryAlertCount > 0 && (
                                    <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-500 ring-2 ring-white dark:ring-slate-800" />
                                  )}
                              </span>

                              {!effectiveCollapsed && (
                                <span className="flex items-center justify-between flex-1 min-w-0">
                                  <span className="workspace-nav-title truncate font-bold">
                                    {item.name}
                                  </span>
                                  {item.path === "/batch-expiry" &&
                                    expiryAlertCount > 0 && (
                                      <span className="ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white shadow-xs shrink-0">
                                        {expiryAlertCount}
                                      </span>
                                    )}
                                </span>
                              )}
                            </Link>

                            {/* Pop-up Action Buttons: Quick-Create (+) and Favorite Star (★) */}
                            {!effectiveCollapsed && (
                              <div
                                className={`workspace-nav-actions absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-0.5 z-20 ${
                                  isFav ? "has-fav" : ""
                                }`}
                              >
                                {item.canQuickCreate && (
                                  <button
                                    type="button"
                                    ref={registerNavRef(`${uniqueKey}:plus`)}
                                    data-nav-key={`${uniqueKey}:plus`}
                                    tabIndex={-1}
                                    onMouseEnter={() => preloadRoute(item.quickCreatePath)}
                                    onFocus={() => preloadRoute(item.quickCreatePath)}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      if (!isPinned && onRequestCloseDock) {
                                        onRequestCloseDock();
                                      }
                                      navigate(item.quickCreatePath);
                                    }}
                                    title={item.quickCreateLabel || `Quick create ${item.name}`}
                                    aria-label={
                                      item.quickCreateLabel || `Quick create ${item.name}`
                                    }
                                    className="workspace-nav-action-btn p-1 rounded-lg text-slate-500 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-blue-500/15 transition-all cursor-pointer"
                                  >
                                    <PlusIcon className="w-3.5 h-3.5" aria-hidden="true" />
                                  </button>
                                )}

                                <button
                                  type="button"
                                  ref={registerNavRef(`${uniqueKey}:star`)}
                                  data-nav-key={`${uniqueKey}:star`}
                                  tabIndex={-1}
                                  onClick={(e) => toggleFavorite(e, item.path)}
                                  title={
                                    isFav ? "Remove from Starred" : "Pin to Starred at top"
                                  }
                                  aria-label={
                                    isFav ? "Remove from Starred" : "Pin to Starred at top"
                                  }
                                  className={`workspace-nav-action-btn p-1 rounded-lg transition-all cursor-pointer ${
                                    isFav
                                      ? "text-amber-400 hover:text-amber-500 bg-amber-500/10"
                                      : "text-slate-500 dark:text-slate-300 hover:text-amber-400 hover:bg-amber-500/15"
                                  }`}
                                >
                                  {isFav ? (
                                    <StarSolidIcon
                                      className="w-3.5 h-3.5"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <StarOutlineIcon
                                      className="w-3.5 h-3.5"
                                      aria-hidden="true"
                                    />
                                  )}
                                </button>
                              </div>
                            )}
                          </div>
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </nav>

        {/* Footer */}
        <div className="workspace-sidebar-footer hidden lg:block">
          {isPinned ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setCollapsed((v) => !v)}
                className="workspace-collapse flex-1 cursor-pointer"
                aria-label={effectiveCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                title={effectiveCollapsed ? "Expand sidebar" : "Collapse to icon rail"}
              >
                {effectiveCollapsed ? (
                  <ChevronRightIcon className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <ChevronLeftIcon className="w-4 h-4" aria-hidden="true" />
                )}
                {!effectiveCollapsed && <span>Compact Rail</span>}
              </button>
            </div>
          ) : (
            onTogglePin && (
              <button
                type="button"
                onClick={onTogglePin}
                className="workspace-collapse cursor-pointer"
                aria-label="Pin sidebar open permanently"
              >
                <LockClosedIcon className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Pin Sidebar to Page</span>
              </button>
            )
          )}
        </div>
      </div>
    </aside>
  );
}

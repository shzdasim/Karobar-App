// resources/js/components/sidebar-templates/ClassicSidebar.jsx
import React, { useState, useRef, useEffect, useMemo, useCallback } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { IconHome as HomeIcon, IconChevronLeft as ChevronLeftIcon, IconChevronRight as ChevronRightIcon, IconChevronDown as ChevronDownIcon, IconBuildingStore as BuildingStorefrontIcon, IconUsers as UsersIcon, IconLayoutGrid as Squares2X2Icon, IconTag as TagIcon, IconShieldCheck as ShieldCheckIcon, IconRefresh as ArrowPathIcon, IconBox as CubeIcon, IconClipboardList as ClipboardDocumentListIcon, IconArrowBackUp as ArrowUturnLeftIcon, IconFileInvoice as DocumentCurrencyDollarIcon, IconArrowBackUp as ArrowUturnDownIcon, IconClipboardCheck as ClipboardDocumentCheckIcon, IconArrowsExchange as ArrowsRightLeftIcon, IconCash as BanknotesIcon, IconFlask as BeakerIcon, IconChartBar as ChartBarIcon, IconSettings as Cog6ToothIcon, IconUsersGroup as UserGroupIcon, IconKey as KeyIcon, IconShoppingCart as ShoppingCartIcon, IconUserPlus as UserPlusIcon, IconTruck as TruckIcon, IconCoin as CurrencyDollarIcon, IconClipboard as ClipboardDocumentIcon, IconFileText as DocumentTextIcon, IconCalculator as CalculatorIcon, IconClipboardList as ReportIcon, IconClock as ClockIcon, IconHandStop as HandRaisedIcon, IconServer as ServerIcon, IconQrcode as QrCodeIcon, IconMessages as ChatBubbleLeftRightIcon, IconBuildingBank as BuildingLibraryIcon, IconShieldExclamation as ShieldExclamationIcon, IconSearch as MagnifyingGlassIcon, IconX as XMarkIcon, IconPlus as PlusIcon, IconStar as StarOutlineIcon, IconBolt as BoltIcon, IconMapPin as MapPinIcon, IconArrowsMaximize as ArrowsPointingOutIcon, IconArrowsMinimize as ArrowsPointingInIcon, IconLock as LockClosedIcon, IconLockOpen as LockOpenIcon, IconBook as BookOpenIcon, IconPrinter as PrinterIcon, IconUpload as ArrowUpTrayIcon, IconShoppingBag as ShoppingBagIcon, IconStar as StarSolidIcon, IconSparkles as SparklesIcon, IconRoute as RouteIcon, IconBuilding as BuildingIcon, IconDeviceMobile as DeviceMobileIcon, IconInbox as InboxIcon, IconTools as ToolsIcon, IconPackageOff as PackageOffIcon, IconFileInvoice as FileInvoiceIcon, IconFileSpreadsheet as FileSpreadsheetIcon, IconLanguage as LanguageIcon } from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions";
import { useCustomerAppOrders } from "@/hooks/useCustomerAppOrders.js";
import { useTheme } from "@/context/ThemeContext";
import { preloadRoute } from "@/utils/routePreload.js";
import {
  NAV_SECTIONS,
  NAV_DEFAULT_EXPANDED,
  isNavItemActive,
  navItemMatchesSearch,
  resolveNavPath,
} from "@/utils/navigation.js";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { distributionNavSections } from "@/utils/distribution.js";
import { SidebarNavSkeleton } from "@/components/PageSkeleton.jsx";
import { focusElement, rovingNextIndex } from "@/utils/keyboardNav.js";

const FAVORITES_STORAGE_KEY = "karobar_sidebar_favorites";
// v4: Prototype 1 familiar sections 2026-12-17 (utils/navigation.js).
const EXPANDED_SECTIONS_STORAGE_KEY = "karobar_sidebar_expanded_sections_v4";

// Section color mapping
const SECTION_CONFIG = {
  favorites: { key: "primary" },
  sales: { key: "secondary" },
  purchases: { key: "tertiary" },
  inventory: { key: "primary" },
  distribution: { key: "secondary" },
  tools: { key: "tertiary" },
  customers: { key: "secondary" },
  field: { key: "tertiary" },
  finance: { key: "secondary" },
  hr: { key: "tertiary" },
  reports: { key: "tertiary" },
  system: { key: "primary" },
};

// Icon names from utils/navigation.js -> components (sidebar sizing is
// applied at render via cloneElement).
const NAV_ICONS = {
  home: HomeIcon,
  cart: ShoppingCartIcon,
  qr: QrCodeIcon,
  docCurrency: DocumentCurrencyDollarIcon,
  bag: ShoppingBagIcon,
  bolt: BoltIcon,
  returnLeft: ArrowUturnLeftIcon,
  returnDown: ArrowUturnDownIcon,
  cube: CubeIcon,
  squares: Squares2X2Icon,
  swap: ArrowsRightLeftIcon,
  truck: TruckIcon,
  clipboardList: ClipboardDocumentListIcon,
  clipboardCheck: ClipboardDocumentCheckIcon,
  users: UsersIcon,
  userPlus: UserPlusIcon,
  refresh: ArrowPathIcon,
  chat: ChatBubbleLeftRightIcon,
  storefront: BuildingStorefrontIcon,
  tag: TagIcon,
  banknotes: BanknotesIcon,
  library: BuildingLibraryIcon,
  currency: CurrencyDollarIcon,
  shield: ShieldCheckIcon,
  userGroup: UserGroupIcon,
  chart: ChartBarIcon,
  calculator: CalculatorIcon,
  cog: Cog6ToothIcon,
  server: ServerIcon,
  sparkles: SparklesIcon,
  mapPin: MapPinIcon,
  route: RouteIcon,
  building: BuildingIcon,
  deviceMobile: DeviceMobileIcon,
  inbox: InboxIcon,
  tools: ToolsIcon,
  book: BookOpenIcon,
  packageOff: PackageOffIcon,
  fileInvoice: FileInvoiceIcon,
  cash: BanknotesIcon,
  lock: LockClosedIcon,
  language: LanguageIcon,
  fileSpreadsheet: FileSpreadsheetIcon,
  checklist: ClipboardDocumentCheckIcon,
  help: BookOpenIcon,
};
const navIcon = (name, cls = "w-5 h-5") => {
  const Icon = NAV_ICONS[name] || CubeIcon;
  return <Icon className={cls} />;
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
  const { loading: permsLoading, has } = usePermissions();
  // Customer App desk: open-order badge + new-order alert. The nav
  // entry itself is always visible with permission (Sales);
  // ordering OFF only zeroes the badge/alerts. The hook owns the one
  // 30s poll, like Topbar owns the WhatsApp poll.
  const { openCount: onlineOrdersOpen } = useCustomerAppOrders();
  const saleSystemCtx = useSaleSystem();
  const { hasWholesale, hasDistribution, businessModeLabel, addonStatus, trial } = saleSystemCtx;
  const [expiryAlertCount, setExpiryAlertCount] = useState(
    () => Number(window.__karobarExpiryAlertCount || 0)
  );
  // Phone Upload waiting badge: one light poll, only for users who
  // can see the inbox (server returns 0 for everyone else).
  const [phoneUploadWaiting, setPhoneUploadWaiting] = useState(0);
  // Module 2 claims badge: draft + approved-not-settled waiting count.
  // Server returns 403 in Retail / without permission -> badge stays 0.
  const [claimsWaiting, setClaimsWaiting] = useState(0);
  // Module 3 gatepass badge: booked/packed/issued/out waiting count.
  // Server returns 403 in Retail / without permission -> badge stays 0.
  const [gatepassWaiting, setGatepassWaiting] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => {
      import("axios").then(({ default: axios }) =>
        axios.get("/api/distribution/gatepasses/pending-count")
          .then(({ data }) => {
            if (alive) setGatepassWaiting(Number(data?.pending_count || 0));
          })
          .catch(() => { if (alive) setGatepassWaiting(0); }));
    };
    load();
    const id = setInterval(load, 60000);
    return () => { alive = false; clearInterval(id); };
  }, []);
  useEffect(() => {
    let alive = true;
    const load = () => {
      import("axios").then(({ default: axios }) =>
        axios.get("/api/distribution/claims/summary")
          .then(({ data }) => {
            if (alive) setClaimsWaiting(
              Number(data?.totals?.draft_count || 0) +
              Number(data?.totals?.approved_not_settled_count || 0));
          })
          .catch(() => { if (alive) setClaimsWaiting(0); }));
    };
    load();
    const id = setInterval(load, 60000);
    return () => { alive = false; clearInterval(id); };
  }, []);
  useEffect(() => {
    let alive = true;
    const load = () => {
      import("axios").then(({ default: axios }) =>
        axios.get("/api/phone-upload/waiting-count")
          .then(({ data }) => { if (alive) setPhoneUploadWaiting(Number(data?.waiting_count || 0)); })
          .catch(() => {}));
    };
    load();
    const id = setInterval(load, 30000);
    return () => { alive = false; clearInterval(id); };
  }, []);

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
      if (saved) { const parsed = JSON.parse(saved); return { distribution: true, ...parsed }; }
    } catch {
      /* ignore */
    }
    return { favorites: true, distribution: true, ...NAV_DEFAULT_EXPANDED };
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

  // Menu definition lives in utils/navigation.js — shared with the
  // Glass dock More menu so grouping never drifts. Here we only
  // attach this shell's icon elements.
  // Distribution Module 1: retail / no add-on returns NAV_SECTIONS
  // untouched; Distribution or Both (add-on entitled only) reshapes
  // labels and adds the DISTRIBUTION section (utils/distribution.js).
  const rawSections = useMemo(
    () =>
      distributionNavSections(NAV_SECTIONS, saleSystemCtx).map((section) => ({
        key: section.key,
        name: section.name,
        icon: navIcon(section.icon, "w-4 h-4"),
        items: section.items.map((item) => ({
          ...item,
          icon: navIcon(item.icon),
        })),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [saleSystemCtx.businessMode, saleSystemCtx.distributionEntitled]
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
            if (it.requiresWholesale && !hasWholesale) return false;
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
  }, [rawSections, permsLoading, has, hasWholesale, searchQuery, favorites]);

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

          {!effectiveCollapsed && hasDistribution && (
            <Link
              to="/settings?tab=business-mode"
              data-business-mode-chip
              title="Business Mode — change in Settings (Ctrl+Alt+M)"
              className="mt-2.5 block rounded-xl border border-slate-200/80 dark:border-slate-700/80 bg-slate-500/8 dark:bg-slate-800/70 px-2.5 py-2 text-xs leading-snug text-slate-600 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-600"
            >
              <span className="block font-semibold">Business Mode</span>
              <span className="font-bold text-[#0e7490] dark:text-cyan-300">{businessModeLabel}</span>
              <span> · {addonStatus === "trial"
                ? `Free trial${trial?.day ? ` (day ${trial.day} of ${trial.of_days || 30})` : ""}`
                : addonStatus === "grace" ? "Add-on grace period"
                : addonStatus === "read_only" ? "Add-on read-only"
                : addonStatus === "grandfathered" ? "Included for your shop"
                : "Add-on active"}</span>
            </Link>
          )}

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
                              } ${!effectiveCollapsed ? "workspace-nav-item--actions" : ""}`}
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
                                  item.path === "/batches" &&
                                  expiryAlertCount > 0 && (
                                    <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-500 ring-2 ring-white dark:ring-slate-800" />
                                  )}
                                {effectiveCollapsed &&
                                  item.path === "/online-orders" &&
                                  onlineOrdersOpen > 0 && (
                                    <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full ring-2 ring-white dark:ring-slate-800" style={{ backgroundColor: "#B45309" }} />
                                  )}
                              </span>

                              {!effectiveCollapsed && (
                                <span className="flex items-center justify-between flex-1 min-w-0">
                                  <span className="workspace-nav-title truncate font-bold min-w-0">
                                    {item.name}
                                  </span>
                                  {item.path === "/batches" &&
                                    expiryAlertCount > 0 && (
                                      <span className="workspace-nav-badge ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white shrink-0">
                                        {expiryAlertCount}
                                      </span>
                                    )}
                                  {item.path === "/online-orders" &&
                                    onlineOrdersOpen > 0 && (
                                      <span
                                        className="workspace-nav-badge ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold text-white shrink-0"
                                        style={{ backgroundColor: "#064E3B" }}
                                        title={`${onlineOrdersOpen} customer order(s) awaiting action`}
                                      >
                                        {onlineOrdersOpen > 99 ? "99+" : onlineOrdersOpen}
                                      </span>
                                    )}
                                  {item.badge === "gatepass" &&
                                    gatepassWaiting > 0 && (
                                      <span data-gatepass-badge className="workspace-nav-badge ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white shrink-0">
                                        {gatepassWaiting}
                                      </span>
                                    )}
                                  {item.badge === "claims" &&
                                    claimsWaiting > 0 && (
                                      <span data-claims-badge className="workspace-nav-badge ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white shrink-0">
                                        {claimsWaiting}
                                      </span>
                                    )}
                                  {item.badge === "phoneUpload" &&
                                    phoneUploadWaiting > 0 && (
                                      <span data-phone-upload-badge className="workspace-nav-badge ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white shrink-0">
                                        {phoneUploadWaiting}
                                      </span>
                                    )}
                                </span>
                              )}
                            </Link>

                            {/* Pop-up Action Buttons: Quick-Create (+) and Favorite Star (★) */}
                            {!effectiveCollapsed && (
                              <div
                                className={`workspace-nav-actions absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5 z-20 ${
                                  isFav ? "has-fav" : ""
                                }`}
                              >
                                {!item.canQuickCreate && (
                                  <span className="w-5 h-5 shrink-0" aria-hidden="true" />
                                )}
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
                                    className="workspace-nav-action-btn w-5 h-5 inline-flex items-center justify-center shrink-0 rounded-md text-slate-500 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-blue-500/15 transition-all cursor-pointer"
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
                                  className={`workspace-nav-action-btn w-5 h-5 inline-flex items-center justify-center shrink-0 rounded-md transition-colors cursor-pointer ${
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

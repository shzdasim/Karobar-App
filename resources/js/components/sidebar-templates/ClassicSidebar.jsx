// resources/js/components/sidebar-templates/ClassicSidebar.jsx
// Focus Panel (Malik approved 2026-12-28): one calm panel, icons
// inline beside labels, NO side icon spine. Brand -> Retail/
// Distribution focus switch (Both + add-on only) -> Alt+K search
// bloom -> Daily (Dashboard anchor + 5 user pins) -> 7 departments
// (one open at a time) -> evening halo (Settings option) -> footer.
// Menu definition still comes from utils/navigation.js reshaped by
// distributionNavSections(); utils/focusPanel.js only regroups
// those exact items. Permissions, business-mode/licence filtering,
// badges (real queues only) and quick-create are preserved.
import React, { useState, useRef, useEffect, useMemo, useCallback } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { IconHome as HomeIcon, IconChevronLeft as ChevronLeftIcon, IconChevronRight as ChevronRightIcon, IconChevronDown as ChevronDownIcon, IconBuildingStore as BuildingStorefrontIcon, IconUsers as UsersIcon, IconLayoutGrid as Squares2X2Icon, IconTag as TagIcon, IconShieldCheck as ShieldCheckIcon, IconRefresh as ArrowPathIcon, IconBox as CubeIcon, IconClipboardList as ClipboardDocumentListIcon, IconArrowBackUp as ArrowUturnLeftIcon, IconFileInvoice as DocumentCurrencyDollarIcon, IconArrowBackUp as ArrowUturnDownIcon, IconClipboardCheck as ClipboardDocumentCheckIcon, IconArrowsExchange as ArrowsRightLeftIcon, IconCash as BanknotesIcon, IconChartBar as ChartBarIcon, IconSettings as Cog6ToothIcon, IconUsersGroup as UserGroupIcon, IconShoppingCart as ShoppingCartIcon, IconUserPlus as UserPlusIcon, IconTruck as TruckIcon, IconCoin as CurrencyDollarIcon, IconCalculator as CalculatorIcon, IconLock as LockClosedIcon, IconLockOpen as LockOpenIcon, IconBook as BookOpenIcon, IconSearch as MagnifyingGlassIcon, IconX as XMarkIcon, IconPlus as PlusIcon, IconStar as StarOutlineIcon, IconBolt as BoltIcon, IconMapPin as MapPinIcon, IconStar as StarSolidIcon, IconSparkles as SparklesIcon, IconRoute as RouteIcon, IconBuilding as BuildingIcon, IconDeviceMobile as DeviceMobileIcon, IconInbox as InboxIcon, IconTools as ToolsIcon, IconPackageOff as PackageOffIcon, IconFileInvoice as FileInvoiceIcon, IconFileSpreadsheet as FileSpreadsheetIcon, IconLanguage as LanguageIcon, IconQrcode as QrCodeIcon, IconMessages as ChatBubbleLeftRightIcon, IconBuildingBank as BuildingLibraryIcon, IconServer as ServerIcon, IconShoppingBag as ShoppingBagIcon } from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions";
import { useCustomerAppOrders } from "@/hooks/useCustomerAppOrders.js";
import { useAuth } from "@/context/AuthContext.jsx";
import { preloadRoute } from "@/utils/routePreload.js";
import {
  NAV_SECTIONS,
  isNavItemActive,
  resolveNavPath,
} from "@/utils/navigation.js";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { distributionNavSections } from "@/utils/distribution.js";
import {
  assignDepartments,
  DASHBOARD_PIN,
  DAILY_PIN_LIMIT,
  dailyPinsStorageKey,
  sidebarFocusStorageKey,
  defaultDailyPinPaths,
  resolveDailyPins,
  searchBloom,
  haloVisible,
  haloHour,
  modeSwitchState,
} from "@/utils/focusPanel.js";
import { SidebarNavSkeleton } from "@/components/PageSkeleton.jsx";
import { focusElement, rovingNextIndex } from "@/utils/keyboardNav.js";
import { schedulePageFocus } from "@/utils/pageFocus.js";

const LEGACY_FAVORITES_STORAGE_KEY = "karobar_sidebar_favorites";
const OPEN_DEPT_STORAGE_PREFIX = "karobar_sidebar_open_dept_v1:";

// Icon names from utils/navigation.js -> components.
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

const navIcon = (name, cls = "w-[17px] h-[17px]") => {
  const Icon = NAV_ICONS[name] || CubeIcon;
  return <Icon className={cls} aria-hidden="true" />;
};

function readJson(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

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
  const [bloomOpen, setBloomOpen] = useState(false);
  const [bloomIndex, setBloomIndex] = useState(0);
  const [pinHint, setPinHint] = useState("");
  const searchInputRef = useRef(null);
  const asideRef = useRef(null);
  const returnFocusRef = useRef(null);
  const bloomOpenRef = useRef(false);
  bloomOpenRef.current = bloomOpen;
  const cancelPageFocusRef = useRef(null);

  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth() || {};
  const userId = user?.id ?? user?.email ?? "anon";
  const { loading: permsLoading, has } = usePermissions();
  // Customer App desk: open-order badge + new-order alert. The nav
  // entry itself is always visible with permission (Sell & Counter);
  // ordering OFF only zeroes the badge/alerts. The hook owns the one
  // 30s poll, like Topbar owns the WhatsApp poll.
  const { openCount: onlineOrdersOpen } = useCustomerAppOrders();
  const saleSystemCtx = useSaleSystem();
  const {
    hasWholesale,
    hasDistribution,
    businessMode,
    businessModeLabel,
    distributionEntitled,
    addonStatus,
    trial,
    sidebarEveningHaloEnabled,
  } = saleSystemCtx;

  // Real waiting queues only (existing badge sources, unchanged
  // polls): expiry, gatepass, claims, phone-upload waiting.
  // WhatsApp unread stays Topbar-owned (one poll, no drift) and
  // there is no existing licence/recovery queue count, so no
  // badge is invented for those.
  const [expiryAlertCount, setExpiryAlertCount] = useState(
    () => Number(window.__karobarExpiryAlertCount || 0)
  );
  const [phoneUploadWaiting, setPhoneUploadWaiting] = useState(0);
  const [claimsWaiting, setClaimsWaiting] = useState(0);
  const [gatepassWaiting, setGatepassWaiting] = useState(0);
  // Badge polls only when the add-on is on this licence: in Retail /
  // non-buyer these endpoints are licence-gated 403s forever
  // (full-test A-08). Phone-upload below is mode-neutral, stays.
  useEffect(() => {
    if (!hasDistribution) { setGatepassWaiting(0); return undefined; }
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
  }, [hasDistribution]);
  useEffect(() => {
    if (!hasDistribution) { setClaimsWaiting(0); return undefined; }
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
  }, [hasDistribution]);
  useEffect(() => {
    let alive = true;
    const load = () => {
      import("axios").then(({ default: axios }) =>
        axios.get("/api/phone-upload/waiting-count")
          .then(({ data }) => { if (alive) setPhoneUploadWaiting(Number(data?.waiting_count || 0) + Number(data?.pending_count || 0)); })
          .catch(() => {}));
    };
    load();
    const id = setInterval(load, 30000);
    return () => { alive = false; clearInterval(id); };
  }, []);
  useEffect(() => {
    const onExpiryCount = (e) => setExpiryAlertCount(Number(e?.detail || 0));
    window.addEventListener("expiry-alert-count", onExpiryCount);
    return () => window.removeEventListener("expiry-alert-count", onExpiryCount);
  }, []);

  const badgeCountFor = useCallback(
    (item) => {
      if (item.path === "/batches" || item.badge === "expiry") return expiryAlertCount;
      if (item.badge === "gatepass") return gatepassWaiting;
      if (item.badge === "claims") return claimsWaiting;
      if (item.badge === "phoneUpload") return phoneUploadWaiting;
      if (item.badge === "onlineOrders") return onlineOrdersOpen;
      return 0;
    },
    [expiryAlertCount, gatepassWaiting, claimsWaiting, phoneUploadWaiting, onlineOrdersOpen]
  );

  const brandName = appName && appName !== "ERP" ? appName : "Karobar App";
  const logoCandidates = [...new Set([logoUrl, "/logo.png"].filter(Boolean))];
  const effectiveCollapsed = isPinned ? collapsed : false;

  // Retail/Distribution focus switch (Both + entitled only).
  const [storedFocus, setStoredFocus] = useState(() => {
    try {
      return localStorage.getItem(sidebarFocusStorageKey(userId));
    } catch {
      return null;
    }
  });
  useEffect(() => {
    try {
      setStoredFocus(localStorage.getItem(sidebarFocusStorageKey(userId)));
    } catch {
      /* ignore */
    }
  }, [userId]);
  const modeSwitch = modeSwitchState({
    businessMode,
    distributionEntitled,
    focus: storedFocus,
  });
  const setFocus = (next) => {
    setStoredFocus(next);
    try {
      localStorage.setItem(sidebarFocusStorageKey(userId), next);
    } catch {
      /* ignore */
    }
  };

  // Menu: navigation.js reshaped for business mode/licence, then
  // permission-filtered, then regrouped into 7 departments.
  const rawSections = useMemo(
    () => distributionNavSections(NAV_SECTIONS, saleSystemCtx),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [saleSystemCtx.businessMode, saleSystemCtx.distributionEntitled]
  );

  const permittedSections = useMemo(
    () =>
      rawSections
        .map((section) => ({
          ...section,
          items: section.items
            .filter((it) => {
              if (it.requiresWholesale && !hasWholesale) return false;
              if (it.permAny) return !permsLoading && it.permAny.some((p) => has(p));
              if (it.perm) return !permsLoading && has(it.perm);
              return true;
            })
            .map((it) => ({
              ...it,
              canQuickCreate:
                Boolean(it.quickCreatePath) &&
                (!it.quickCreatePerm || (!permsLoading && has(it.quickCreatePerm))),
            })),
        }))
        .filter((sec) => sec.items.length > 0),
    [rawSections, permsLoading, has, hasWholesale]
  );

  const departments = useMemo(() => {
    const all = assignDepartments(permittedSections);
    return modeSwitch.hideDistributionDept
      ? all.filter((d) => d.key !== "distribution")
      : all;
  }, [permittedSections, modeSwitch.hideDistributionDept]);

  const allItems = useMemo(
    () => assignDepartments(permittedSections).flatMap((d) => d.items),
    [permittedSections]
  );

  const isItemActive = useCallback(
    (item) => isNavItemActive(item, pathname, search),
    [pathname, search]
  );
  const activeDeptKey = useMemo(() => {
    const hit = departments.find((d) => d.items.some((it) => isItemActive(it)));
    return hit?.key || null;
  }, [departments, isItemActive]);

  // One department open at a time; the active page's department
  // auto-opens on navigation. Manual opens are left alone until
  // the next navigation.
  const [openDept, setOpenDept] = useState(() => {
    try {
      return localStorage.getItem(`${OPEN_DEPT_STORAGE_PREFIX}${userId}`) || "sell";
    } catch {
      return "sell";
    }
  });
  const lastPathRef = useRef(null);
  useEffect(() => {
    if (lastPathRef.current === pathname) return;
    lastPathRef.current = pathname;
    if (activeDeptKey) setOpenDept(activeDeptKey);
  }, [pathname, activeDeptKey]);
  const chooseDept = useCallback(
    (key) => {
      setOpenDept((prev) => {
        const next = prev === key ? null : key;
        try {
          if (next) localStorage.setItem(`${OPEN_DEPT_STORAGE_PREFIX}${userId}`, next);
        } catch {
          /* ignore */
        }
        return next;
      });
    },
    [userId]
  );

  // Daily pins: per-user stored list; legacy Starred favourites
  // migrate on first run. Null = never customised -> defaults.
  const [storedPins, setStoredPins] = useState(() => {
    const mine = readJson(dailyPinsStorageKey(userId));
    if (Array.isArray(mine)) return mine;
    const legacy = readJson(LEGACY_FAVORITES_STORAGE_KEY);
    return Array.isArray(legacy) && legacy.length
      ? legacy.map(resolveNavPath)
      : null;
  });
  useEffect(() => {
    const mine = readJson(dailyPinsStorageKey(userId));
    if (Array.isArray(mine)) {
      setStoredPins(mine);
      return;
    }
    const legacy = readJson(LEGACY_FAVORITES_STORAGE_KEY);
    setStoredPins(
      Array.isArray(legacy) && legacy.length ? legacy.map(resolveNavPath) : null
    );
  }, [userId]);

  const dailyPins = useMemo(
    () =>
      resolveDailyPins(
        storedPins,
        allItems,
        defaultDailyPinPaths({
          businessMode,
          hasDistribution,
          hasWholesale,
          focus: modeSwitch.focus,
        })
      ),
    [storedPins, allItems, businessMode, hasDistribution, hasWholesale, modeSwitch.focus]
  );
  const pinnedPaths = useMemo(
    () => new Set(dailyPins.map((i) => i.path)),
    [dailyPins]
  );

  const togglePin = useCallback(
    (e, item) => {
      e.preventDefault();
      e.stopPropagation();
      const current = dailyPins.map((i) => i.path);
      let next;
      if (current.includes(item.path)) {
        next = current.filter((p) => p !== item.path);
      } else if (current.length >= DAILY_PIN_LIMIT) {
        setPinHint(`Daily is full (${DAILY_PIN_LIMIT} pins) — un-star one first.`);
        window.setTimeout(() => setPinHint(""), 3500);
        return;
      } else {
        next = [...current, item.path];
      }
      setStoredPins(next);
      writeJson(dailyPinsStorageKey(userId), next);
      // Keep the legacy Starred key in step for any other reader.
      writeJson(LEGACY_FAVORITES_STORAGE_KEY, next);
    },
    [dailyPins, userId]
  );

  // ---- Search bloom (Alt+K / "/" / clicking search) ----
  const bloomResults = useMemo(() => {
    const pool = [DASHBOARD_PIN, ...allItems];
    if (!searchQuery.trim()) {
      // Empty bloom: Daily first, like the design's suggestions.
      const daily = [DASHBOARD_PIN, ...dailyPins];
      const rest = pool.filter((i) => !daily.some((d) => d.path === i.path));
      return [...daily, ...rest].slice(0, 8);
    }
    return searchBloom(pool, searchQuery, 8);
  }, [allItems, dailyPins, searchQuery]);

  const closeBloom = useCallback((restoreFocus = false) => {
    setBloomOpen(false);
    setSearchQuery("");
    setBloomIndex(0);
    if (restoreFocus) {
      const el = returnFocusRef.current;
      returnFocusRef.current = null;
      window.dispatchEvent(new CustomEvent("close-sidebar-bloom"));
      if (el && el !== searchInputRef.current && document.contains(el)) {
        el.focus();
      }
    }
  }, []);

  // DashboardLayout opens the dock/drawer first, then asks the
  // visible sidebar instance to bloom. Esc returns exact focus.
  useEffect(() => {
    const onBloomOpen = (e) => {
      const el = asideRef.current;
      if (!el || el.closest("[inert]")) return;
      const rect = el.getBoundingClientRect();
      // Width only: during the dock slide-in (360ms) rect.right is
      // still < 0 at dispatch time (+90ms) — rejecting on that ate
      // the whole Alt+K bloom (full-test A-02). A hidden instance
      // (mobile drawer on desktop / dock on mobile) has width 0.
      if (!rect.width) return;
      if (bloomOpenRef.current) {
        closeBloom(true);
        return;
      }
      cancelPageFocusRef.current?.();
      cancelPageFocusRef.current = null;
      if (e.detail?.returnFocus) returnFocusRef.current = e.detail.returnFocus;
      setCollapsed(false);
      setBloomOpen(true);
      setBloomIndex(0);
      // Focus now and retry while the dock finishes sliding in /
      // React un-inerts it; stop as soon as focus lands (or the user
      // deliberately moved focus to a real control elsewhere).
      const tryFocus = () => {
        const input = searchInputRef.current;
        if (!input || document.activeElement === input) return;
        const active = document.activeElement;
        if (active && active !== document.body && !el.contains(active)) return;
        input.focus();
        input.select?.();
      };
      window.setTimeout(tryFocus, 30);
      window.setTimeout(tryFocus, 200);
      window.setTimeout(tryFocus, 450);
    };
    window.addEventListener("sidebar-bloom-open", onBloomOpen);
    return () => window.removeEventListener("sidebar-bloom-open", onBloomOpen);
  }, [closeBloom]);

  const openBloomResult = (item) => {
    if (!item) return;
    closeBloom(false);
    returnFocusRef.current = null;
    if (!isPinned && onRequestCloseDock) onRequestCloseDock();
    navigate(item.path);
    // Malik 2026-12-28: after selecting a page, focus must shift
    // to the page so its keyboard shortcuts work — it must not
    // stay in the search box. Applies to Enter and mouse click.
    cancelPageFocusRef.current?.();
    cancelPageFocusRef.current = schedulePageFocus({
      searchInput: searchInputRef.current,
    });
  };

  const onSearchKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeBloom(true);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setBloomOpen(true);
      setBloomIndex((i) => Math.min(i + 1, Math.max(bloomResults.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setBloomIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      openBloomResult(bloomResults[bloomIndex] || bloomResults[0]);
    }
  };

  // ---- Keyboard: one roving Tab stop over visible rows ----
  const mainNavKeys = useMemo(() => {
    const keys = ["daily:/dashboard"];
    dailyPins.forEach((it) => keys.push(`daily:${it.path}`));
    departments.forEach((d) => {
      keys.push(`dept:${d.key}`);
      if (openDept === d.key && !effectiveCollapsed) {
        d.items.forEach((it) => keys.push(`${d.key}:${it.path}`));
      }
    });
    return keys;
  }, [dailyPins, departments, openDept, effectiveCollapsed]);

  const itemRefs = useRef({});
  const [focusedKey, setFocusedKey] = useState(null);
  const activeItemKey = useMemo(() => {
    if (pathname === "/dashboard") return "daily:/dashboard";
    for (const d of departments) {
      const hit = d.items.find((it) => isItemActive(it));
      if (hit && openDept === d.key) return `${d.key}:${hit.path}`;
      if (hit) return `dept:${d.key}`;
    }
    const pin = dailyPins.find((it) => isItemActive(it));
    return pin ? `daily:${pin.path}` : null;
  }, [departments, dailyPins, isItemActive, openDept, pathname]);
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
    if (!key) return;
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
      } else if (key.startsWith("dept:")) {
        const deptKey = key.slice(5);
        if (openDept !== deptKey) {
          e.preventDefault();
          setOpenDept(deptKey);
        }
      } else if (!key.endsWith(":star")) {
        const action = itemRefs.current[`${mainKey}:plus`] ? "plus" : "star";
        if (itemRefs.current[`${mainKey}:${action}`]) {
          e.preventDefault();
          focusNavKey(`${mainKey}:${action}`);
        }
      }
    } else if (e.key === "ArrowLeft") {
      if (key.endsWith(":star") && itemRefs.current[`${mainKey}:plus`]) {
        e.preventDefault();
        focusNavKey(`${mainKey}:plus`);
      } else if (key.endsWith(":plus") || key.endsWith(":star")) {
        e.preventDefault();
        focusNavKey(mainKey);
      } else if (key.startsWith("dept:")) {
        if (openDept === key.slice(5)) {
          e.preventDefault();
          setOpenDept(null);
        }
      } else if (key.includes(":") && !key.startsWith("daily:")) {
        // Child row: close its department, focus the header.
        const deptKey = key.split(":")[0];
        e.preventDefault();
        setOpenDept(null);
        window.setTimeout(() => focusNavKey(`dept:${deptKey}`), 0);
      }
    }
  }

  // ---- Evening halo ----
  const [nowHour, setNowHour] = useState(() => haloHour(new Date(), window.localStorage));
  useEffect(() => {
    const id = setInterval(
      () => setNowHour(haloHour(new Date(), window.localStorage)),
      60000
    );
    return () => clearInterval(id);
  }, []);
  const haloLinks = useMemo(() => {
    const find = (path) => allItems.find((i) => i.path === path);
    const recovery = find("/distribution/recovery") || find("/customer-ledger");
    const dayClose =
      find("/distribution/books") || find("/finance?tab=cash-drawer");
    return [recovery, dayClose].filter(Boolean);
  }, [allItems]);
  const showHalo =
    !effectiveCollapsed &&
    haloLinks.length > 0 &&
    haloVisible({ enabled: sidebarEveningHaloEnabled !== false, hour: nowHour });

  const addonLabel =
    addonStatus === "trial"
      ? `Free trial${trial?.day ? ` (day ${trial.day} of ${trial.of_days || 30})` : ""}`
      : addonStatus === "grace"
        ? "Add-on grace period"
        : addonStatus === "read_only"
          ? "Add-on read-only"
          : addonStatus === "grandfathered"
            ? "Included for your shop"
            : "Add-on active";

  const renderBadge = (item) => {
    const count = badgeCountFor(item);
    if (!count) return null;
    const attr =
      item.badge === "gatepass"
        ? { "data-gatepass-badge": true }
        : item.badge === "claims"
          ? { "data-claims-badge": true }
          : item.badge === "phoneUpload"
            ? { "data-phone-upload-badge": true }
            : {};
    return (
      <span
        {...attr}
        className="focus-badge"
        style={
          item.badge === "onlineOrders"
            ? { backgroundColor: "#064E3B", color: "#fff" }
            : undefined
        }
        title={
          item.badge === "onlineOrders"
            ? `${count} customer order(s) awaiting action`
            : `${count} waiting`
        }
      >
        {count > 99 ? "99+" : count}
      </span>
    );
  };

  const renderItemRow = (item, navKey, { child = false, anchor = false } = {}) => {
    const active = anchor
      ? pathname === "/dashboard"
      : isItemActive(item);
    const isPinnedItem = pinnedPaths.has(item.path);
    return (
      <div key={navKey} className="focus-row group/navitem">
        <Link
          to={item.path}
          ref={registerNavRef(navKey)}
          data-nav-key={navKey}
          tabIndex={navTabIndex(navKey)}
          onMouseEnter={() => preloadRoute(item.path)}
          onFocus={() => {
            setFocusedKey(navKey);
            preloadRoute(item.path);
          }}
          onClick={() => {
            if (!isPinned && onRequestCloseDock) onRequestCloseDock();
          }}
          className={`focus-item ${child ? "focus-item-child" : ""} ${active ? "focus-item-active" : ""}`}
          aria-current={active ? "page" : undefined}
          title={item.name}
        >
          <span className="focus-item-icon">
            {navIcon(item.icon)}
            {effectiveCollapsed && badgeCountFor(item) > 0 && (
              <span className="focus-dot focus-dot-corner" aria-hidden="true" />
            )}
          </span>
          {!effectiveCollapsed && (
            <>
              <span className="focus-item-label">{item.name}</span>
              {renderBadge(item)}
            </>
          )}
        </Link>
        {!effectiveCollapsed && !anchor && (
          <div className={`focus-actions ${isPinnedItem ? "has-pin" : ""}`}>
            {item.canQuickCreate ? (
              <button
                type="button"
                ref={registerNavRef(`${navKey}:plus`)}
                data-nav-key={`${navKey}:plus`}
                tabIndex={-1}
                onMouseEnter={() => preloadRoute(item.quickCreatePath)}
                onFocus={() => preloadRoute(item.quickCreatePath)}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!isPinned && onRequestCloseDock) onRequestCloseDock();
                  navigate(item.quickCreatePath);
                }}
                title={item.quickCreateLabel || `Quick create ${item.name}`}
                aria-label={item.quickCreateLabel || `Quick create ${item.name}`}
                className="focus-action-btn"
              >
                <PlusIcon className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            ) : (
              <span className="w-5 h-5 shrink-0" aria-hidden="true" />
            )}
            <button
              type="button"
              ref={registerNavRef(`${navKey}:star`)}
              data-nav-key={`${navKey}:star`}
              tabIndex={-1}
              onClick={(e) => togglePin(e, item)}
              title={isPinnedItem ? "Remove from Daily" : "Pin to Daily"}
              aria-label={
                isPinnedItem
                  ? `Remove ${item.name} from Daily`
                  : `Pin ${item.name} to Daily`
              }
              aria-pressed={isPinnedItem}
              className={`focus-action-btn ${isPinnedItem ? "is-pinned" : ""}`}
            >
              {isPinnedItem ? (
                <StarSolidIcon className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <StarOutlineIcon className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>
          </div>
        )}
      </div>
    );
  };

  const widthCls = effectiveCollapsed
    ? "workspace-sidebar-collapsed"
    : "workspace-sidebar-expanded";
  const userName = user?.name || "Admin";
  const canSettings = !permsLoading && has("setting.view");

  return (
    <aside className="workspace-sidebar focus-panel" ref={asideRef}>
      <div className={`workspace-sidebar-inner ${widthCls}`}>
        {/* Brand */}
        <div className="workspace-sidebar-brand focus-brand">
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
                  <span className="focus-brand-sub">
                    {hasDistribution ? businessModeLabel : "Retail"}
                  </span>
                </div>
              )}
            </div>
            {!effectiveCollapsed && onTogglePin && (
              <button
                type="button"
                onClick={onTogglePin}
                title={
                  isPinned
                    ? "Switch to auto-hide dock (opens on left-edge hover)"
                    : "Pin sidebar open permanently"
                }
                aria-label={isPinned ? "Switch to auto-hide dock" : "Pin sidebar"}
                className="focus-icon-btn hidden lg:inline-flex"
              >
                {isPinned ? (
                  <LockClosedIcon className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <LockOpenIcon className="w-4 h-4" aria-hidden="true" />
                )}
              </button>
            )}
            {!effectiveCollapsed && onRequestCloseDock && (
              <button
                type="button"
                onClick={onRequestCloseDock}
                title="Close navigation menu"
                aria-label="Close navigation menu"
                className="focus-icon-btn lg:hidden"
              >
                <XMarkIcon className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
          </div>

          {/* Retail / Distribution focus switch — Both mode with
              the paid add-on only. Focus only: Business Mode
              itself stays in Settings (Ctrl+Alt+M), licence gate
              is never bypassed. */}
          {!effectiveCollapsed && modeSwitch.show && (
            <div
              className="focus-mode-switch"
              role="group"
              aria-label="Sidebar focus: Retail or Distribution"
              data-focus-mode-switch
            >
              {[
                ["retail", "Retail"],
                ["distribution", "Distribution"],
              ].map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={modeSwitch.focus === value}
                  className={modeSwitch.focus === value ? "on" : ""}
                  title={`${label} focus — Business Mode stays ${businessModeLabel} (Settings, Ctrl+Alt+M)`}
                  onClick={() => setFocus(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {!effectiveCollapsed && hasDistribution && !modeSwitch.show && (
            <Link
              to="/settings?tab=business-mode"
              data-business-mode-chip
              title="Business Mode — change in Settings (Ctrl+Alt+M)"
              className="focus-mode-status"
            >
              {businessModeLabel} · {addonLabel}
            </Link>
          )}

          {/* Search bloom trigger */}
          {!effectiveCollapsed && (
            <div className="focus-search-wrap">
              <MagnifyingGlassIcon
                className="focus-search-icon"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                data-sidebar-filter
                data-focus-search
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setBloomOpen(true);
                  setBloomIndex(0);
                }}
                onFocus={() => {
                    cancelPageFocusRef.current?.();
                    cancelPageFocusRef.current = null;
                    setBloomOpen(true);
                  }}
                onBlur={() => window.setTimeout(() => setBloomOpen(false), 120)}
                onKeyDown={onSearchKeyDown}
                placeholder="Search · udhar, recovery…"
                aria-label="Search pages (Alt+K)"
                aria-expanded={bloomOpen}
                role="combobox"
                aria-controls="focus-bloom-results"
                autoComplete="off"
                className="focus-search-input"
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Clear search"
                  className="focus-search-clear"
                >
                  <XMarkIcon className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              ) : (
                <kbd className="focus-kbd" aria-hidden="true">Alt K</kbd>
              )}
              {bloomOpen && (
                <div
                  id="focus-bloom-results"
                  className="focus-bloom"
                  role="listbox"
                  aria-label="Page search results"
                  data-focus-bloom
                >
                  {bloomResults.length === 0 ? (
                    <div className="focus-bloom-empty">
                      No page matches “{searchQuery}”
                    </div>
                  ) : (
                    bloomResults.map((item, i) => (
                      <button
                        key={`${item.deptName}:${item.path}`}
                        type="button"
                        role="option"
                        aria-selected={i === bloomIndex}
                        className={`focus-bloom-item ${i === bloomIndex ? "sel" : ""}`}
                        onMouseEnter={() => setBloomIndex(i)}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => openBloomResult(item)}
                      >
                        {navIcon(item.icon, "w-4 h-4")}
                        <span className="focus-bloom-name">{item.name}</span>
                        {badgeCountFor(item) > 0 && renderBadge(item)}
                        <span className="focus-bloom-dept">
                          {item.deptName}
                          {i === bloomIndex ? " · ↵" : ""}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Daily + Departments */}
        <nav
          className="workspace-navigation focus-nav"
          role="navigation"
          aria-label="Main navigation"
          onKeyDown={handleKeyDown}
        >
          {permsLoading ? (
            <SidebarNavSkeleton collapsed={effectiveCollapsed} includeDashboard={false} />
          ) : (
            <>
              {!effectiveCollapsed && (
                <div className="focus-sec">
                  Daily <span>★ pinned by you</span>
                </div>
              )}
              {renderItemRow(DASHBOARD_PIN, "daily:/dashboard", { anchor: true })}
              {dailyPins.map((item) => renderItemRow(item, `daily:${item.path}`))}
              {pinHint && !effectiveCollapsed && (
                <div className="focus-pin-hint" role="status">{pinHint}</div>
              )}

              {!effectiveCollapsed && (
                <div className="focus-sec">
                  Departments{" "}
                  <span>
                    {departments.reduce((n, d) => n + d.items.length, 0)} pages
                  </span>
                </div>
              )}
              {departments.map((dept) => {
                const isOpen = !effectiveCollapsed && openDept === dept.key;
                const waiting = dept.items.reduce(
                  (n, it) => n + badgeCountFor(it),
                  0
                );
                const hasActiveChild = dept.items.some((it) => isItemActive(it));
                if (effectiveCollapsed) {
                  return (
                    <div key={dept.key} className="focus-row">
                      <button
                        type="button"
                        ref={registerNavRef(`dept:${dept.key}`)}
                        data-nav-key={`dept:${dept.key}`}
                        tabIndex={navTabIndex(`dept:${dept.key}`)}
                        onFocus={() => setFocusedKey(`dept:${dept.key}`)}
                        onClick={() => {
                          setCollapsed(false);
                          setOpenDept(dept.key);
                        }}
                        className={`focus-item focus-dept-collapsed ${hasActiveChild ? "focus-item-active" : ""}`}
                        title={`${dept.name} (${dept.items.length} pages)`}
                        aria-label={`${dept.name}, ${dept.items.length} pages`}
                      >
                        <span className="focus-item-icon">
                          {navIcon(dept.icon)}
                          {waiting > 0 && (
                            <span className="focus-dot focus-dot-corner" aria-hidden="true" />
                          )}
                        </span>
                      </button>
                    </div>
                  );
                }
                return (
                  <div key={dept.key}>
                    <button
                      type="button"
                      ref={registerNavRef(`dept:${dept.key}`)}
                      data-nav-key={`dept:${dept.key}`}
                      data-focus-dept={dept.key}
                      tabIndex={navTabIndex(`dept:${dept.key}`)}
                      onFocus={() => setFocusedKey(`dept:${dept.key}`)}
                      onClick={() => chooseDept(dept.key)}
                      aria-expanded={isOpen}
                      aria-controls={`sidebar-sec-${dept.key}`}
                      className={`focus-dept ${isOpen ? "open" : ""} ${hasActiveChild ? "has-active" : ""}`}
                    >
                      <span className="focus-item-icon">{navIcon(dept.icon)}</span>
                      <span className="focus-dept-name">{dept.name}</span>
                      {!isOpen && waiting > 0 && (
                        <span
                          className="focus-dot"
                          title={`${waiting} waiting`}
                          aria-label={`${waiting} waiting`}
                        />
                      )}
                      <span className="focus-count">{dept.items.length}</span>
                      <ChevronDownIcon
                        className={`focus-chev ${isOpen ? "open" : ""}`}
                        aria-hidden="true"
                      />
                    </button>
                    <div
                      id={`sidebar-sec-${dept.key}`}
                      inert={!isOpen}
                      hidden={!isOpen}
                      className="focus-kids"
                    >
                      {isOpen &&
                        dept.items.map((item) =>
                          renderItemRow(item, `${dept.key}:${item.path}`, {
                            child: true,
                          })
                        )}
                    </div>
                  </div>
                );
              })}
            </>
          )}
        </nav>

        {/* Evening halo */}
        {showHalo && (
          <div className="focus-halo" data-evening-halo>
            <div className="focus-halo-sun" aria-hidden="true" />
            <div className="focus-halo-body">
              <b>Evening · Recovery time</b>
              <span>Recovery &amp; day-close surfaced</span>
              <div className="focus-halo-links">
                {haloLinks.map((item) => (
                  <Link
                    key={item.path}
                    to={item.path}
                    onClick={() => {
                      if (!isPinned && onRequestCloseDock) onRequestCloseDock();
                    }}
                  >
                    {item.name}
                    {badgeCountFor(item) > 0 ? ` (${badgeCountFor(item)})` : ""}
                  </Link>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="workspace-sidebar-footer focus-footer">
          {!effectiveCollapsed && (
            <div className="focus-user">
              <span className="focus-ava" aria-hidden="true">
                {String(userName).slice(0, 1).toUpperCase()}
              </span>
              <span className="focus-user-meta">
                <b>{userName}</b>
                <span>{hasDistribution ? addonLabel : "Counter"}</span>
              </span>
            </div>
          )}
          {canSettings && (
            <Link
              to="/settings"
              className="focus-icon-btn"
              title="Settings (Alt+F search)"
              aria-label="Settings"
              onClick={() => {
                if (!isPinned && onRequestCloseDock) onRequestCloseDock();
              }}
            >
              <Cog6ToothIcon className="w-4.5 h-4.5" aria-hidden="true" />
            </Link>
          )}
          {isPinned && (
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              className="focus-icon-btn"
              aria-label={effectiveCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              title={effectiveCollapsed ? "Expand sidebar" : "Collapse for invoice width"}
            >
              {effectiveCollapsed ? (
                <ChevronRightIcon className="w-4 h-4" aria-hidden="true" />
              ) : (
                <ChevronLeftIcon className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          )}
          {!isPinned && onTogglePin && !effectiveCollapsed && (
            <button
              type="button"
              onClick={onTogglePin}
              className="focus-icon-btn hidden lg:inline-flex"
              aria-label="Pin sidebar open permanently"
              title="Pin sidebar open permanently"
            >
              <LockClosedIcon className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}

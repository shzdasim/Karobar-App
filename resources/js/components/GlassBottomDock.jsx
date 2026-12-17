// GlassBottomDock — TwoFactory-demo-style bottom-center floating dock for
// the Glass theme (Settings → Appearance → Glass → Navigation: Floating
// dock). Frosted pill, icon-only items, the active item expands into a
// labeled accent pill. Customizable per user: drag sections between the
// More menu and the pill, drag to reorder, pin items so they can never
// be auto-removed by overflow (cap 10, overflow returns to More).
// Permission filtering mirrors ClassicSidebar; badges reuse the Topbar's
// single polls via window events (no second WhatsApp/expiry poll).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { createPortal } from "react-dom";
import {
  HomeIcon,
  ShoppingCartIcon,
  CubeIcon,
  DocumentTextIcon,
  ChatBubbleLeftRightIcon,
  UsersIcon,
  ChartBarIcon,
  Cog6ToothIcon,
  EllipsisHorizontalIcon,
  BoltIcon,
  Squares2X2Icon,
  QrCodeIcon,
  TagIcon,
  ShieldCheckIcon,
  ArrowPathIcon,
  BuildingStorefrontIcon,
  ClipboardDocumentListIcon,
  TruckIcon,
  ArrowUturnLeftIcon,
  ArrowUturnDownIcon,
  ArrowsRightLeftIcon,
  BanknotesIcon,
  BuildingLibraryIcon,
  CurrencyDollarIcon,
  UserGroupIcon,
  KeyIcon,
  ServerIcon,
  PlusIcon,
  ArrowPathIcon as ResetIcon,
} from "@heroicons/react/24/outline";
import { MapPinIcon as MapPinSolidIcon } from "@heroicons/react/24/solid";
import { MapPinIcon as MapPinOutlineIcon } from "@heroicons/react/24/outline";
import { usePermissions } from "@/api/usePermissions";
import { isNavItemActive, resolveNavPath } from "@/utils/navigation.js";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { useAuth } from "@/context/AuthContext.jsx";
import { preloadRoute } from "@/routes/index.jsx";
import {
  MAX_DOCK_ITEMS,
  addToDock,
  dockStorageKey,
  moveDockItem,
  removeFromDock,
  sanitizeDockConfig,
  toggleDockPin,
} from "@/utils/glassDockCustomization.js";

const icon = (Icon) => <Icon className="glass-dock-icon" aria-hidden="true" />;

// Pill items — the counter's main sections (demo order: home first).
export const DOCK_MAIN_ITEMS = [
  { name: "Dashboard", path: "/dashboard", icon: icon(HomeIcon) },
  {
    name: "POS",
    path: "/sale-invoices/pos",
    icon: icon(ShoppingCartIcon),
    permAny: ["sale-invoice.view", "sale-invoice.create"],
    match: ["/sale-invoices/pos", "/sale-invoices/barcode-pos"],
  },
  { name: "Products", path: "/products", icon: icon(CubeIcon), perm: "product.view" },
  {
    name: "Invoices",
    path: "/sale-invoices",
    icon: icon(DocumentTextIcon),
    permAny: ["sale-invoice.view", "sale-invoice.create"],
    activeTabs: [null, "retail"],
    match: ["/sale-invoices"],
    exclude: [
      "/sale-invoices/pos",
      "/sale-invoices/barcode-pos",
      "/sale-invoices/create/wholesale",
      "/sale-invoices/create-wholesale",
    ],
  },
  {
    name: "WhatsApp",
    path: "/whatsapp",
    icon: icon(ChatBubbleLeftRightIcon),
    perm: "whatsapp.view",
    badge: "whatsapp",
  },
  {
    name: "Customers",
    path: "/parties?tab=customers",
    icon: icon(UsersIcon),
    permAny: ["customer.view", "doctor.view"],
    activeTabs: [null, "customers"],
    match: ["/customers"],
  },
  {
    name: "Reports",
    path: "/reports",
    icon: icon(ChartBarIcon),
    permAny: ["report.view", "reports.view", "sale-invoice.view"],
    match: ["/reports"],
  },
  { name: "Settings", path: "/settings", icon: icon(Cog6ToothIcon), permAny: ["settings.view", "setting.view"] },
];

// Everything else, grouped like the Prototype 1 sidebar sections
// (Malik approved 2026-12-17). Items already in the default pill
// (Dashboard, POS, Products, Sale Invoices, WhatsApp, Customers,
// Reports, Settings) are excluded here; if the user drags one out
// it reappears under "Main sections" in More.
export const DOCK_MORE_GROUPS = [
  {
    name: "Sales",
    items: [
      { name: "Wholesale Invoices", path: "/sale-invoices?tab=wholesale", icon: icon(BuildingStorefrontIcon), perm: "sale-invoice.view", requiresWholesale: true, activeTabs: ["wholesale"], match: ["/wholesale-invoices", "/sale-invoices/create/wholesale", "/sale-invoices/create-wholesale"] },
      { name: "Live Billing", path: "/live-billing", icon: icon(ClipboardDocumentListIcon), permAny: ["live-billing.view", "sale-invoice.view"] },
      { name: "Sale Returns", path: "/sale-returns", icon: icon(ArrowUturnLeftIcon), permAny: ["sale-return.view", "sale-return.create"] },
    ],
  },
  {
    name: "Purchases",
    items: [
      { name: "Purchase Invoices", path: "/purchase-invoices", icon: icon(TruckIcon), permAny: ["purchase-invoice.view", "purchase-invoice.create"] },
      { name: "Purchase Orders", path: "/purchasing?tab=purchase-orders", icon: icon(ClipboardDocumentListIcon), perm: "purchase-order.view", activeTabs: ["purchase-orders"], match: ["/purchase-orders"], exactExclude: ["/purchase-orders/forecast"] },
      { name: "Smart Order Forecast", path: "/purchase-orders/forecast", icon: icon(ChartBarIcon), perm: "purchase-order.view" },
      { name: "User Demands", path: "/purchasing?tab=user-demands", icon: icon(ClipboardDocumentListIcon), perm: "user-demands.view", activeTabs: [null, "user-demands"], match: ["/user-demands"] },
      { name: "Purchase Returns", path: "/purchase-returns", icon: icon(ArrowUturnDownIcon), permAny: ["purchase-return.view", "purchase-return.create"] },
    ],
  },
  {
    name: "Inventory",
    items: [
      { name: "Batches & Expiry", path: "/batches", icon: icon(BoltIcon), permAny: ["product.view", "product.update", "batch-expiry.view"], badge: "expiry", match: ["/batches", "/batch-expiry", "/product-batches"] },
      { name: "Suppliers", path: "/catalog-masters?tab=suppliers", icon: icon(TruckIcon), perm: "supplier.view", activeTabs: ["suppliers"], match: ["/suppliers"] },
      { name: "Brands & Categories", path: "/catalog-masters", icon: icon(Squares2X2Icon), permAny: ["category.view", "brand.view"], activeTabs: [null, "categories", "brands"], match: ["/catalog-masters", "/categories", "/brands"] },
      { name: "Barcode Labels", path: "/barcode-labels", icon: icon(QrCodeIcon), permAny: ["barcode.view", "barcode.print"] },
      { name: "Stock Adjustments", path: "/stock-operations?tab=stock-adjustments", icon: icon(ArrowsRightLeftIcon), perm: "stock-adjustment.view", activeTabs: [null, "stock-adjustments"], match: ["/stock-adjustments"] },
      { name: "Stocktake Sessions", path: "/stock-operations?tab=stocktake-sessions", icon: icon(ClipboardDocumentListIcon), perm: "stocktake.view", activeTabs: ["stocktake-sessions"], match: ["/stocktake-sessions"] },
      { name: "Quarantine & Disposal", path: "/stock-operations?tab=stock-disposals", icon: icon(ShieldCheckIcon), perm: "stock-disposal.view", activeTabs: ["stock-disposals"], match: ["/stock-disposals"] },
      { name: "Home / Personal Use", path: "/home-use", icon: icon(HomeIcon), permAny: ["home-issue.view", "home-issue.create", "home-issue.manage"] },
    ],
  },
  {
    name: "Customers & Pharmacy",
    items: [
      { name: "Doctors", path: "/parties?tab=doctors", icon: icon(UsersIcon), perm: "doctor.view", activeTabs: ["doctors"], match: ["/doctors"] },
      { name: "Refill Reminders", path: "/refills", icon: icon(ArrowPathIcon), permAny: ["refill.view", "refill.manage", "customer.view"] },
    ],
  },
  {
    name: "Field & Bookers",
    items: [
      { name: "Bookers", path: "/bookers", icon: icon(BuildingStorefrontIcon), permAny: ["booker.view", "booker.orders.view", "booker.orders.manage", "booker.routes.view", "field_force.view", "field_force.tracking.view", "booker.manage"], match: ["/bookers", "/field-force"] },
      { name: "Trade Schemes", path: "/trade-schemes", icon: icon(TagIcon), perm: "trade-scheme.view" },
    ],
  },
  {
    name: "Finance & Ledgers",
    items: [
      { name: "Customer Ledger", path: "/customer-ledger", icon: icon(BanknotesIcon), permAny: ["customer-ledger.view", "customer.view"] },
      { name: "Supplier Ledger", path: "/supplier-ledger", icon: icon(BanknotesIcon), permAny: ["supplier-ledger.view", "supplier.view"] },
      { name: "Cash & Bank", path: "/finance?tab=accounts", icon: icon(BuildingLibraryIcon), perm: "account.view", activeTabs: ["accounts"], match: ["/accounts"] },
      { name: "Cash Drawer", path: "/finance?tab=cash-drawer", icon: icon(BanknotesIcon), perm: "cash-drawer.view", activeTabs: ["cash-drawer"], match: ["/cash-drawer"] },
      { name: "Payments", path: "/finance?tab=payments", icon: icon(CurrencyDollarIcon), perm: "payment.view", activeTabs: [null, "payments"], match: ["/payments"] },
      { name: "Expenses", path: "/finance?tab=expenses", icon: icon(ClipboardDocumentListIcon), perm: "expense.view", activeTabs: ["expenses"], match: ["/expenses"] },
      { name: "Party Credits", path: "/party-credits", icon: icon(CurrencyDollarIcon), permAny: ["party-credit.view", "customer.view"] },
      { name: "Insurance / TPA", path: "/insurance", icon: icon(ShieldCheckIcon), permAny: ["insurance.view", "insurance.manage", "customer.view"] },
      { name: "Accounting", path: "/finance?tab=accounting", icon: icon(BuildingLibraryIcon), permAny: ["account.view", "report.net-profit.view"], activeTabs: ["accounting"], match: ["/accounting"] },
    ],
  },
  {
    name: "HR",
    items: [
      { name: "HR, Payroll & Commissions", path: "/hr-payroll", icon: icon(UserGroupIcon), permAny: ["hr.view", "payroll.view", "employee.view"] },
    ],
  },
  {
    name: "Reports",
    items: [
      { name: "Financial & Tax", path: "/reports/financial", icon: icon(BanknotesIcon), permAny: ["report.net-profit.view", "report.sale-detail.view", "account.view", "report.outstanding-aging.view"] },
      { name: "Sales, Purchases & Returns", path: "/reports/sales-purchases", icon: icon(DocumentTextIcon), permAny: ["report.sale-detail.view", "report.purchase-detail.view", "report.purchase-summary.view", "report.sale-returns.view", "report.purchase-returns.view", "report.cost-of-sale.view", "report.cost-of-sale-detail.view"] },
      { name: "Inventory & Stock", path: "/reports/inventory", icon: icon(CubeIcon), permAny: ["report.current-stock.view", "report.reorder.view", "report.product-comprehensive.view", "report.near-expiry-product.view", "report.stock-adjustment.view", "report.narcotics.view"] },
    ],
  },
  {
    name: "System",
    items: [
      { name: "Users & Roles", path: "/access-control", icon: icon(KeyIcon), permAny: ["user.view", "role.view"], match: ["/access-control", "/users", "/roles"] },
      { name: "Backups & Data", path: "/data-management", icon: icon(ServerIcon), permAny: ["backup.view", "data-management.view"], match: ["/data-management", "/backups"] },
    ],
  },
];

// Tab-aware (Prototype 1 split entries): on a hub pathname the ?tab=
// decides, so e.g. Cash & Bank and Payments don't both light up.
export function dockItemMatches(item, pathname, search = "") {
  return isNavItemActive(item, pathname, search);
}

function Badge({ count, label }) {
  if (!count) return null;
  return (
    <span className="glass-dock-badge" aria-hidden="true" title={`${count} ${label}`}>
      {count > 99 ? "99+" : count}
    </span>
  );
}

const ALL_DOCK_ITEMS = [
  ...DOCK_MAIN_ITEMS,
  ...DOCK_MORE_GROUPS.flatMap((g) => g.items),
];
const DEFAULT_DOCK_PATHS = DOCK_MAIN_ITEMS.map((i) => i.path);
const ALL_DOCK_PATHS = ALL_DOCK_ITEMS.map((i) => i.path);
const ITEM_BY_PATH = new Map(ALL_DOCK_ITEMS.map((i) => [i.path, i]));

function loadDockConfig(storageKey) {
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed = raw ? JSON.parse(raw) : null;
    // Migrate pre-split hub paths (e.g. /parties, /finance) saved in
    // older dock layouts to the split entry owning the default tab.
    if (parsed && Array.isArray(parsed.order)) {
      parsed.order = parsed.order.map((path) => resolveNavPath(path));
      if (Array.isArray(parsed.pinned)) {
        parsed.pinned = parsed.pinned.map((path) => resolveNavPath(path));
      }
    }
    return sanitizeDockConfig(parsed, ALL_DOCK_PATHS, DEFAULT_DOCK_PATHS);
  } catch {
    return sanitizeDockConfig(null, ALL_DOCK_PATHS, DEFAULT_DOCK_PATHS);
  }
}

export default function GlassBottomDock() {
  const { pathname, search } = useLocation();
  const { user } = useAuth();
  const { loading: permsLoading, has } = usePermissions();
  const { hasWholesale } = useSaleSystem();
  const storageKey = dockStorageKey(user);
  const [config, setConfig] = useState(() => loadDockConfig(storageKey));
  const [moreOpen, setMoreOpen] = useState(false);
  const [rovingPath, setRovingPath] = useState(null); // one Tab stop for the pill
  const [drag, setDrag] = useState(null);
  const [notice, setNotice] = useState("");
  const [whatsappCount, setWhatsappCount] = useState(
    () => Number(window.__karobarWhatsappUnreadCount || 0)
  );
  const [expiryCount, setExpiryCount] = useState(
    () => Number(window.__karobarExpiryAlertCount || 0)
  );
  const dockRef = useRef(null);
  const navRef = useRef(null);
  const moreButtonRef = useRef(null);
  const menuRef = useRef(null);
  const configRef = useRef(config);
  configRef.current = config;
  const loadedKeyRef = useRef(storageKey);
  const pendingDragRef = useRef(null);
  const dragRef = useRef(null);
  const suppressClickUntilRef = useRef(0);
  const noticeTimerRef = useRef(null);

  const announce = useCallback((message) => {
    setNotice(message);
    window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(""), 3600);
  }, []);

  // Per-user persistence: reload when the signed-in user changes, and
  // never write one user's layout under another user's key.
  useEffect(() => {
    if (loadedKeyRef.current === storageKey) return;
    loadedKeyRef.current = storageKey;
    setConfig(loadDockConfig(storageKey));
  }, [storageKey]);

  useEffect(() => {
    if (loadedKeyRef.current !== storageKey) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(config));
    } catch { /* storage full/blocked: dock still works for the session */ }
  }, [config, storageKey]);

  // Badges ride the Topbar's existing polls (single source of truth).
  useEffect(() => {
    const onWhatsapp = (e) => setWhatsappCount(Number(e?.detail || 0));
    const onExpiry = (e) => setExpiryCount(Number(e?.detail || 0));
    window.addEventListener("whatsapp-unread-count", onWhatsapp);
    window.addEventListener("expiry-alert-count", onExpiry);
    return () => {
      window.removeEventListener("whatsapp-unread-count", onWhatsapp);
      window.removeEventListener("expiry-alert-count", onExpiry);
    };
  }, []);

  useEffect(() => setMoreOpen(false), [pathname, search]);

  // Close More on outside click / Escape, returning focus to the button.
  // While dragging, Escape cancels the drag instead.
  useEffect(() => {
    if (!moreOpen) return undefined;
    const onPointerDown = (e) => {
      if (dragRef.current?.active) return;
      if (!dockRef.current?.contains(e.target)) setMoreOpen(false);
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !dragRef.current?.active) {
        setMoreOpen(false);
        moreButtonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  const allowed = useCallback(
    (item) => {
      if (item.requiresWholesale && !hasWholesale) return false;
      if (permsLoading) return true;
      if (item.perm) return has(item.perm);
      if (item.permAny) return item.permAny.some((p) => has(p));
      return true;
    },
    [permsLoading, has, hasWholesale]
  );

  const dockItems = useMemo(
    () => config.order.map((path) => ITEM_BY_PATH.get(path)).filter((i) => i && allowed(i)),
    [config.order, allowed]
  );
  const inDock = useMemo(() => new Set(config.order), [config.order]);
  const effectiveRovingPath =
    rovingPath === "__more" || dockItems.some((i) => i.path === rovingPath) ? rovingPath : null;
  const moreGroups = useMemo(
    () =>
      DOCK_MORE_GROUPS.map((g) => ({
        ...g,
        items: g.items.filter((i) => allowed(i) && !inDock.has(i.path)),
      })).filter((g) => g.items.length > 0),
    [allowed, inDock]
  );
  // Default main sections the user dragged out live under More too.
  const removedDefaults = useMemo(
    () => DOCK_MAIN_ITEMS.filter((i) => allowed(i) && !inDock.has(i.path)),
    [allowed, inDock]
  );
  const allMoreGroups = useMemo(
    () => [
      ...(removedDefaults.length ? [{ name: "Main sections", items: removedDefaults }] : []),
      ...moreGroups,
    ],
    [removedDefaults, moreGroups]
  );
  const moreActive = allMoreGroups.some((g) => g.items.some((i) => dockItemMatches(i, pathname, search)));
  const expiryInMore = allMoreGroups.some((g) => g.items.some((i) => i.badge === "expiry"));
  const moreBadge = expiryCount > 0 && expiryInMore ? expiryCount : 0;

  const badgeFor = (item) =>
    item.badge === "whatsapp" ? whatsappCount : item.badge === "expiry" ? expiryCount : 0;

  /* ---------------- customization actions ---------------- */

  const applyAdd = useCallback((item, index) => {
    const result = addToDock(configRef.current, item.path, index);
    if (!result.ok) {
      announce(`Dock is full and everything is pinned — unpin something before adding ${item.name}.`);
      return false;
    }
    setConfig(result.config);
    announce(
      result.overflowed
        ? `${item.name} added to dock. ${ITEM_BY_PATH.get(result.overflowed)?.name || "Last item"} moved back to More (dock holds ${MAX_DOCK_ITEMS}).`
        : `${item.name} added to dock.`
    );
    return true;
  }, [announce]);

  const applyRemove = useCallback((item) => {
    const result = removeFromDock(configRef.current, item.path);
    if (!result.ok) {
      announce(`${item.name} is pinned — unpin it before moving it to More.`);
      return false;
    }
    setConfig(result.config);
    announce(`${item.name} moved to More.`);
    return true;
  }, [announce]);

  const applyMove = useCallback((item, index) => {
    const result = moveDockItem(configRef.current, item.path, index);
    if (result.ok) {
      setConfig(result.config);
      announce(`${item.name} moved in the dock.`);
    }
    return result.ok;
  }, [announce]);

  const applyTogglePin = useCallback((item) => {
    const result = toggleDockPin(configRef.current, item.path);
    if (!result.ok) return false;
    setConfig(result.config);
    announce(result.pinned
      ? `${item.name} pinned — it will stay in the dock.`
      : `${item.name} unpinned.`);
    return true;
  }, [announce]);

  const resetDock = useCallback(() => {
    setConfig({ order: [...DEFAULT_DOCK_PATHS], pinned: [] });
    announce("Dock reset to the default sections.");
  }, [announce]);

  /* ---------------- pointer drag (mouse + touch + pen) ---------------- */

  const insertIndexAt = useCallback((clientX) => {
    const wrappers = [...(navRef.current?.querySelectorAll("[data-dock-path]") || [])];
    for (let i = 0; i < wrappers.length; i += 1) {
      const rect = wrappers[i].getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) {
        // Index in config order (wrappers render in config order, minus
        // any permission-hidden items — map back through the path).
        return configRef.current.order.indexOf(wrappers[i].dataset.dockPath);
      }
    }
    return configRef.current.order.length;
  }, []);

  const finishDrag = useCallback((current, cancelled) => {
    if (current?.longPressTimer) window.clearTimeout(current.longPressTimer);
    pendingDragRef.current = null;
    dragRef.current = null;
    setDrag(null);
    if (!current?.active) return;
    // A real drag must never fall through to link navigation.
    suppressClickUntilRef.current = Date.now() + 350;
    if (cancelled) return;
    const item = ITEM_BY_PATH.get(current.path);
    if (!item) return;
    if (current.source === "more" && current.over === "dock") {
      applyAdd(item, current.insertIndex);
    } else if (current.source === "dock" && current.over === "more") {
      applyRemove(item);
    } else if (current.source === "dock" && current.over === "dock") {
      applyMove(item, current.insertIndex);
    }
  }, [applyAdd, applyMove, applyRemove]);

  useEffect(() => {
    const onMove = (e) => {
      const pending = pendingDragRef.current;
      if (!pending) return;
      const dx = e.clientX - pending.startX;
      const dy = e.clientY - pending.startY;
      if (!pending.active && Math.hypot(dx, dy) < 7) return;
      if (pending.longPressTimer) window.clearTimeout(pending.longPressTimer);
      e.preventDefault();
      const under = document.elementFromPoint(e.clientX, e.clientY);
      const dropEl = under?.closest?.("[data-dock-drop]");
      const over = dropEl?.dataset.dockDrop || null;
      const next = {
        ...pending,
        active: true,
        x: e.clientX,
        y: e.clientY,
        over,
        insertIndex: over === "dock" ? insertIndexAt(e.clientX) : pending.insertIndex,
      };
      pendingDragRef.current = next;
      dragRef.current = next;
      setDrag(next);
    };
    const onUp = () => {
      if (pendingDragRef.current) finishDrag(pendingDragRef.current, false);
    };
    const onKey = (e) => {
      if (e.key === "Escape" && pendingDragRef.current?.active) {
        finishDrag(pendingDragRef.current, true);
      }
    };
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("keydown", onKey);
    };
  }, [finishDrag, insertIndexAt]);

  const startDrag = (e, item, source) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (e.target.closest("[data-dock-action]")) return;
    // Touch: menu rows scroll the menu, so touch drag starts from the
    // grip handle; dock items are small enough to drag directly.
    if (e.pointerType === "touch" && source === "more" && !e.target.closest("[data-drag-handle]")) return;
    const pending = {
      path: item.path,
      name: item.name,
      source,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      active: false,
      over: null,
      insertIndex: configRef.current.order.length,
      longPressTimer: null,
    };
    if (source === "dock") {
      pending.longPressTimer = window.setTimeout(() => {
        if (pendingDragRef.current === pending && !pending.active) {
          pendingDragRef.current = null;
          suppressClickUntilRef.current = Date.now() + 350;
          applyTogglePin(item);
        }
      }, 550);
    }
    pendingDragRef.current = pending;
  };

  const onWrapClickCapture = (e) => {
    if (Date.now() < suppressClickUntilRef.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  /* ---------------- keyboard ---------------- */

  // Roving focus across the pill: ←/→/Home/End; the pill is one Tab stop.
  const onDockKeyDown = (e) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return; // Alt/Ctrl+←/→ reorders the focused item (below).
    const focusables = [...dockRef.current.querySelectorAll(".glass-dock-item")];
    const index = focusables.indexOf(document.activeElement);
    if (index === -1) return;
    e.preventDefault();
    const next =
      e.key === "Home" ? 0
      : e.key === "End" ? focusables.length - 1
      : (index + (e.key === "ArrowRight" ? 1 : -1) + focusables.length) % focusables.length;
    focusables[next]?.focus();
  };

  const onDockItemKeyDown = (e, item) => {
    const order = configRef.current.order;
    const index = order.indexOf(item.path);
    if ((e.altKey || e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      const target = e.key === "ArrowLeft" ? index - 1 : index + 2;
      if (target >= 0 && target <= order.length) applyMove(item, target);
    } else if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "p" || e.key === "P")) {
      e.preventDefault();
      applyTogglePin(item);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      if (applyRemove(item)) moreButtonRef.current?.focus();
    }
  };

  const onMoreItemKeyDown = (e, item) => {
    if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "a" || e.key === "A")) {
      e.preventDefault();
      applyAdd(item, configRef.current.order.length);
    }
  };

  // ↓/↑ on the More button itself: open the menu (if closed) and move
  // focus into it — first item for ↓, last for ↑ (menu-button pattern).
  const onMoreButtonKeyDown = (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const focusEdge = () => {
      const items = menuRef.current?.querySelectorAll(".glass-dock-menu-item");
      if (!items?.length) return;
      items[e.key === "ArrowDown" ? 0 : items.length - 1]?.focus();
    };
    if (moreOpen) {
      focusEdge();
    } else {
      setMoreOpen(true);
      requestAnimationFrame(focusEdge);
    }
  };

  // ↑/↓ inside the More menu.
  const onMenuKeyDown = (e) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const items = [...menuRef.current.querySelectorAll(".glass-dock-menu-item")];
    const index = items.indexOf(document.activeElement);
    e.preventDefault();
    const next =
      e.key === "Home" ? 0
      : e.key === "End" ? items.length - 1
      : index === -1 ? 0
      : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };

  /* ---------------- render ---------------- */

  const dragItem = drag ? ITEM_BY_PATH.get(drag.path) : null;
  const dragBlocked =
    !!drag?.active &&
    ((drag.source === "dock" && drag.over === "more" && config.pinned.includes(drag.path)) ||
      (drag.source === "more" && drag.over === "dock" &&
        config.order.length >= MAX_DOCK_ITEMS &&
        config.order.every((p) => config.pinned.includes(p))));

  const renderDockItem = (item) => {
    const active = dockItemMatches(item, pathname, search);
    const badge = badgeFor(item);
    const pinned = config.pinned.includes(item.path);
    const isDragging = drag?.active && drag.path === item.path;
    const showMarkerBefore =
      drag?.active && drag.over === "dock" &&
      config.order[drag.insertIndex] === item.path &&
      !(drag.source === "dock" && drag.path === item.path);
    return (
      <span key={item.path} className="glass-dock-item-wrap" data-dock-path={item.path}>
        {showMarkerBefore && <span className="glass-dock-insert-marker" aria-hidden="true" />}
        <Link
          to={item.path}
          draggable={false}
          tabIndex={effectiveRovingPath ? (effectiveRovingPath === item.path ? 0 : -1) : active || dockItems[0]?.path === item.path ? 0 : -1}
          className={`glass-dock-item${active ? " is-active" : ""}${isDragging ? " is-dragging" : ""}`}
          aria-current={active ? "page" : undefined}
          aria-label={`${item.name}${pinned ? ", pinned" : ""}${badge ? `, ${badge} unread` : ""}. Drag to reorder or move to More. Press P to ${pinned ? "unpin" : "pin"}, Alt and arrow keys to reorder, Delete to move to More.`}
          data-label={pinned ? `${item.name} (pinned)` : item.name}
          data-pinned={pinned || undefined}
          onPointerDown={(e) => startDrag(e, item, "dock")}
          onKeyDown={(e) => onDockItemKeyDown(e, item)}
          onMouseEnter={() => preloadRoute?.(item.path)}
          onFocus={() => { setRovingPath(item.path); preloadRoute?.(item.path); }}
        >
          <span className="glass-dock-item-icon">
            {item.icon}
            <Badge count={badge} label={item.badge === "expiry" ? "expiry alerts" : "unread"} />
          </span>
          <span className="glass-dock-item-label" aria-hidden="true">{item.name}</span>
        </Link>
        <button
          type="button"
          data-dock-action="pin"
          tabIndex={-1}
          className={`glass-dock-pin${pinned ? " is-pinned" : ""}`}
          aria-label={pinned ? `Unpin ${item.name} from dock` : `Pin ${item.name} in dock`}
          aria-pressed={pinned}
          title={pinned ? `Unpin ${item.name}` : `Pin ${item.name} so it stays in the dock`}
          onClick={() => applyTogglePin(item)}
        >
          {pinned
            ? <MapPinSolidIcon className="glass-dock-pin-icon" aria-hidden="true" />
            : <MapPinOutlineIcon className="glass-dock-pin-icon" aria-hidden="true" />}
        </button>
      </span>
    );
  };

  return (
    <div className="glass-bottom-dock-wrap" ref={dockRef} onClickCapture={onWrapClickCapture}>
      <div className="glass-dock-live" role="status" aria-live="polite">{notice}</div>
      {notice && <div className="glass-dock-notice" aria-hidden="true">{notice}</div>}
      {moreOpen && (
        <div
          className={`glass-dock-menu${drag?.active && drag.source === "dock" && drag.over === "more" ? " is-drop-target" : ""}${dragBlocked && drag?.over === "more" ? " is-drop-blocked" : ""}`}
          role="menu"
          aria-label="More sections"
          ref={menuRef}
          data-dock-drop="more"
          onKeyDown={onMenuKeyDown}
        >
          <div className="glass-dock-menu-tools">
            <span>
              Dock {config.order.length}/{MAX_DOCK_ITEMS} — drag sections into the dock,
              drag dock items here to remove them, use the pin to keep one.
            </span>
            <button type="button" className="glass-dock-reset" onClick={resetDock}>
              <ResetIcon className="glass-dock-reset-icon" aria-hidden="true" />
              Reset dock
            </button>
          </div>
          {allMoreGroups.map((group) => (
            <div key={group.name} className="glass-dock-menu-group">
              <div className="glass-dock-menu-heading" aria-hidden="true">{group.name}</div>
              {group.items.map((item) => {
                const active = dockItemMatches(item, pathname, search);
                const badge = badgeFor(item);
                const isDragging = drag?.active && drag.path === item.path;
                return (
                  <span key={item.path} className="glass-dock-menu-row" data-more-path={item.path}>
                    <Link
                      to={item.path}
                      role="menuitem"
                      draggable={false}
                      className={`glass-dock-menu-item${active ? " is-active" : ""}${isDragging ? " is-dragging" : ""}`}
                      aria-current={active ? "page" : undefined}
                      aria-label={`${item.name}. Drag into the dock, or press A to add it to the dock.`}
                      onPointerDown={(e) => startDrag(e, item, "more")}
                      onKeyDown={(e) => onMoreItemKeyDown(e, item)}
                      onMouseEnter={() => preloadRoute?.(item.path)}
                      onFocus={() => preloadRoute?.(item.path)}
                    >
                      <span className="glass-dock-grip" data-drag-handle aria-hidden="true">⠿</span>
                      <span className="glass-dock-item-icon">
                        {item.icon}
                        <Badge count={badge} label="expiry alerts" />
                      </span>
                      <span>{item.name}</span>
                    </Link>
                    <button
                      type="button"
                      data-dock-action="add"
                      tabIndex={-1}
                      className="glass-dock-add"
                      aria-label={`Add ${item.name} to dock`}
                      title={`Add ${item.name} to dock`}
                      onClick={() => applyAdd(item, configRef.current.order.length)}
                    >
                      <PlusIcon className="glass-dock-add-icon" aria-hidden="true" />
                    </button>
                  </span>
                );
              })}
            </div>
          ))}
          {allMoreGroups.length === 0 && (
            <div className="glass-dock-menu-empty">Everything is in the dock.</div>
          )}
        </div>
      )}
      <nav
        className={`glass-bottom-dock${drag?.active && drag.over === "dock" ? " is-drop-target" : ""}${dragBlocked && drag?.over === "dock" ? " is-drop-blocked" : ""}`}
        aria-label="Main navigation"
        ref={navRef}
        data-dock-drop="dock"
        onKeyDown={onDockKeyDown}
      >
        {dockItems.map(renderDockItem)}
        {drag?.active && drag.over === "dock" && drag.insertIndex >= config.order.length && (
          <span className="glass-dock-insert-marker" aria-hidden="true" />
        )}
        <button
          type="button"
          ref={moreButtonRef}
          tabIndex={effectiveRovingPath === "__more" ? 0 : -1}
          onFocus={() => setRovingPath("__more")}
          className={`glass-dock-item${moreActive || moreOpen ? " is-active" : ""}${drag?.active && drag.source === "dock" && drag.over === "more" ? " is-drop-target" : ""}`}
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          aria-label={moreBadge ? `More sections, ${moreBadge} expiry alerts` : "More sections"}
          data-label="More"
          data-dock-drop="more"
          onClick={() => setMoreOpen((v) => !v)}
          onKeyDown={onMoreButtonKeyDown}
        >
          <span className="glass-dock-item-icon">
            <EllipsisHorizontalIcon className="glass-dock-icon" aria-hidden="true" />
            <Badge count={moreBadge} label="expiry alerts" />
          </span>
          <span className="glass-dock-item-label" aria-hidden="true">More</span>
        </button>
      </nav>
      {drag?.active && dragItem && createPortal(
        <div
          className={`glass-dock-ghost${dragBlocked ? " is-blocked" : ""}`}
          style={{ left: drag.x, top: drag.y }}
          aria-hidden="true"
        >
          <span className="glass-dock-item-icon">{dragItem.icon}</span>
          <span>{dragItem.name}</span>
          {config.pinned.includes(drag.path) && (
            <MapPinSolidIcon className="glass-dock-pin-icon" aria-hidden="true" />
          )}
        </div>,
        document.body
      )}
    </div>
  );
}

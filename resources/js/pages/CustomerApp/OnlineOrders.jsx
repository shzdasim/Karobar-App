// Online Orders desk (Phase 1 Slice D): channel-separated order queue.
//
// Why a separate page instead of extending Bookers/OrderRequests.jsx:
// that page is wholesale-shaped end to end (booker endpoint, shop/booker
// columns, "Send to Wholesale Invoice" navigation). Mixing retail
// customer orders into it risks a customer order reaching the wholesale
// form. This page uses the unified desk API
// (GET /api/customer-app/orders?channel=…) with an All / Customer App /
// Booker filter and unmistakable channel badges; customer rows open the
// retail detail modal, booker rows link to the existing Bookers desk —
// neither channel can convert through the other's path here.
//
// The list polls every 30s while the Orders tab is open (same order of
// magnitude as the WhatsApp 10s poll; orders are less chatty than
// messages). The nav badge + new-order alert live in
// hooks/useCustomerAppOrders.js.
//
// Top tabs: Orders | Deals | Coupons | App Content | Customer App
// (Customer App settings moved here from global Settings, Malik
// 2026-12-25 — same CustomerAppSetting component and gate).
// Deals/Coupons/App Content moved here from Settings -> Customer App
// (AppManagement.jsx); they keep their exact APIs and their exact gate
// (customer_app.settings — every one of those endpoints requires it),
// so the tabs only render with that permission and access is not
// widened. A settings-only user (no orders permission) still reaches
// the management tabs here, exactly as they reached them in Settings;
// an orders-only user sees just the Orders tab, as before.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { ViewIcon } from "@/components/ActionIcons.jsx";
import { IconShoppingBag as ShoppingBagIcon, IconRefresh as ArrowPathIcon, IconSearch as MagnifyingGlassIcon, IconCircleX as XCircleIcon, IconAlertTriangle as ExclamationTriangleIcon } from "@tabler/icons-react";
import { GlassCard, GlassInput, GlassBtn } from "@/components/Glass.jsx";
import { usePermissions } from "@/api/usePermissions.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import {
  apiErrorMessages, flagLabel, fulfilmentLabel, paymentLabel,
  CUSTOMER_APP_GREEN, orderTotals,
} from "@/utils/customerApp.js";
import { StatusBadge, ChannelBadge } from "./badges.jsx";
import { usePageTitle } from "@/utils/usePageTitle.js";
import useRovingTabs from "@/hooks/useRovingTabs.js";
import { startVisibilityPoll } from "@/utils/visibilityPoll.js";
import {
  DealsSection, CouponsSection, AppContentSection,
} from "./AppManagement.jsx";
import CustomerAppSetting from "@/components/settings/CustomerAppSetting.jsx";

export const ONLINE_ORDERS_POLL_MS = 30000;

const STATUS_FILTERS = [
  { id: "", label: "All" },
  { id: "received,under_review", label: "Awaiting Action" },
  { id: "accepted", label: "Accepted" },
  { id: "packing", label: "Packing" },
  { id: "invoiced", label: "Invoice Generated / Packed" },
  { id: "dispatched", label: "Dispatched" },
  { id: "delivered", label: "Delivered" },
  { id: "rejected", label: "Rejected" },
  { id: "cancelled", label: "Cancelled" },
];

function formatDateTime(v) {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
}


// Customer feedback / complaints (Phase 4): app feedback arrives via
// the customer_feedback relay collection and the watcher imports it;
// this section lists it under the order queue. Marking read/resolved
// is a desk-only state — nothing is sent back to the phone (reply on
// WhatsApp/call using the number shown).
function FeedbackSection({ canManage }) {
  const [items, setItems] = useState([]);
  const [newCount, setNewCount] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/customer-app/feedback");
      setItems(Array.isArray(data?.data) ? data.data : []);
      setNewCount(Number(data?.new_count) || 0);
    } catch {
      // Best-effort section: no toast spam on the order desk.
      setItems([]);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    load();
    // Perf Batch 2: pause while hidden, refresh at once on return.
    return startVisibilityPoll(load, ONLINE_ORDERS_POLL_MS);
  }, [load]);

  const mark = async (item, status) => {
    setBusyId(item.id);
    try {
      await axios.patch(`/api/customer-app/feedback/${item.id}`, { status });
      toast.success(status === "resolved"
        ? "Feedback marked resolved." : "Feedback marked read.");
      load();
    } catch (err) {
      apiErrorMessages(err, "Could not update feedback.")
        .forEach((m) => toast.error(m));
    } finally {
      setBusyId(null);
    }
  };

  if (!loaded) return null;
  return (
    <GlassCard className="p-4 sm:p-5 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-extrabold text-gray-900 dark:text-white">
          Customer feedback &amp; complaints
        </h2>
        {newCount > 0 && (
          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30">
            {newCount} new
          </span>
        )}
      </div>
      <p className="text-sm text-gray-600 dark:text-slate-400">
        Feedback sent from the customer app appears here. Reply to the
        customer on WhatsApp or by phone — marking read/resolved only
        tidies this list.
      </p>
      {items.length === 0 ? (
        <p className="text-sm text-gray-600 dark:text-slate-400">
          No feedback yet.
        </p>
      ) : (
        <ul className="divide-y divide-gray-100 dark:divide-slate-800 rounded-xl border border-gray-200/80 dark:border-slate-700/80">
          {items.map((f) => (
            <li key={f.id} className="px-4 py-3 flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-bold border ${f.category === "complaint"
                    ? "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/30"
                    : "bg-slate-500/10 text-slate-700 dark:text-slate-300 border-slate-500/30"}`}>
                    {f.category}
                  </span>
                  {f.rating && (
                    <span className="text-sm font-bold text-amber-700 dark:text-amber-300"
                      aria-label={`${f.rating} of 5 stars`}>
                      {"★".repeat(f.rating)}{"☆".repeat(5 - f.rating)}
                    </span>
                  )}
                  <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-bold border ${f.status === "new"
                    ? "bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30"
                    : f.status === "resolved"
                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                      : "bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/30"}`}>
                    {f.status}
                  </span>
                  <span className="text-xs text-gray-600 dark:text-slate-400">
                    {formatDateTime(f.created_at)}
                  </span>
                </div>
                <p className="text-sm text-gray-900 dark:text-slate-100 mt-1 whitespace-pre-wrap">
                  {f.message}
                </p>
                <p className="text-xs text-gray-600 dark:text-slate-400 mt-1">
                  {[f.customer_name, f.customer_phone,
                    f.order_reference ? `Order ${f.order_reference}` : null,
                    f.source === "desk" ? "entered at desk" : "from app"]
                    .filter(Boolean).join(" · ")}
                </p>
              </div>
              {canManage && f.status !== "resolved" && (
                <div className="flex gap-1.5 shrink-0">
                  {f.status === "new" && (
                    <GlassBtn disabled={busyId === f.id}
                      onClick={() => mark(f, "read")}>
                      Mark read
                    </GlassBtn>
                  )}
                  <GlassBtn disabled={busyId === f.id}
                    onClick={() => mark(f, "resolved")}>
                    Resolve
                  </GlassBtn>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </GlassCard>
  );
}

export default function OnlineOrders() {
  const { loading: permsLoading, has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const canCustomer = !permsLoading
    && (has("customer_app.orders.view") || has("customer_app.orders.manage"));
  const canManage = !permsLoading && has("customer_app.orders.manage");
  const canBooker = !permsLoading
    && (has("booker.orders.view") || has("booker.orders.manage"));
  const canView = canCustomer || canBooker;
  // Management tabs keep the Settings gate: customer_app.settings.
  const canManageApp = !permsLoading && has("customer_app.settings");
  const pageTabs = [
    ...(canView ? [{ id: "orders", label: "Orders" }] : []),
    ...(canManageApp ? [
      { id: "deals", label: "Deals" },
      { id: "coupons", label: "Coupons" },
      { id: "app-content", label: "App Content" },
      { id: "customer-app", label: "Customer App" },
    ] : []),
  ];
  const [activeTab, setActiveTab] = useState(null); // null until perms known
  const requestedTab = typeof window !== "undefined"
    ? new URLSearchParams(window.location.search).get("tab")
    : null;

  const [channel, setChannel] = useState(null); // set once perms known
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [orders, setOrders] = useState([]);
  const [total, setTotal] = useState(0);
  const [lastPage, setLastPage] = useState(1);
  const [counts, setCounts] = useState(null);
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const navigate = useNavigate();
  const openOrder = (id) => navigate(`/online-orders/${id}`);
  // Ordering switch state for the OFF banner (null = unknown / no
  // settings permission — then no banner, desk works as before).
  const [orderingEnabled, setOrderingEnabled] = useState(null);
  // Relay health from the desk list response (no settings permission
  // needed): why app orders may not be arriving.
  const [relayHealth, setRelayHealth] = useState(null);
  const firstLoadRef = useRef(true);

  // usePageTitle (not a bare document.title effect): DashboardLayout's
  // title effect runs after the page's and would restore "Dashboard"
  // for this unmapped route.
  usePageTitle("Online Orders - Karobar App");
  const { tabListProps, tabProps } = useRovingTabs();
  const { tabListProps: pageTabListProps, tabProps: pageTabProps } = useRovingTabs();

  useEffect(() => {
    if (permsLoading || activeTab !== null) return;
    const allowed = [
      ...(canView ? ["orders"] : []),
      ...(canManageApp ? ["deals", "coupons", "app-content", "customer-app"] : []),
    ];
    setActiveTab(
      requestedTab && allowed.includes(requestedTab)
        ? requestedTab
        : canView ? "orders" : canManageApp ? "deals" : "none"
    );
  }, [permsLoading, canView, canManageApp, activeTab, requestedTab]);

  useEffect(() => {
    if (permsLoading || !has("customer_app.settings")) return undefined;
    let alive = true;
    const load = () => axios.get("/api/customer-app/settings")
      .then(({ data }) => { if (alive) setOrderingEnabled(Boolean(Number(data?.ordering_enabled))); })
      .catch(() => { /* banner is best-effort */ });
    load();
    window.addEventListener("customer-app-settings-changed", load);
    return () => { alive = false; window.removeEventListener("customer-app-settings-changed", load); };
  }, [permsLoading, has]);

  useEffect(() => {
    if (permsLoading || channel !== null) return;
    setChannel(canCustomer && canBooker ? "all" : canCustomer ? "customer_app" : "booker");
  }, [permsLoading, canCustomer, canBooker, channel]);

  const fetchOrders = useCallback(async ({ silent = false } = {}) => {
    if (!channel) return;
    if (!silent) setLoading(true);
    try {
      const { data } = await axios.get("/api/customer-app/orders", {
        params: {
          channel, per_page: 25, page,
          ...(statusFilter ? { status: statusFilter } : {}),
        },
      });
      setOrders(Array.isArray(data?.data) ? data.data : []);
      setTotal(Number(data?.total || 0));
      setLastPage(Math.max(1, Number(data?.last_page || 1)));
      setCounts(data?.counts || null);
      if (data?.relay_health) setRelayHealth(data.relay_health);
      setHasLoaded(true);
    } catch (err) {
      if (!silent) {
        apiErrorMessages(err, "Failed to load online orders")
          .forEach((m) => toast.error(m));
      }
    } finally {
      setLoading(false);
      firstLoadRef.current = false;
    }
  }, [channel, page, statusFilter]);

  useEffect(() => {
    if (canView && channel && activeTab === "orders") fetchOrders();
  }, [canView, channel, activeTab, fetchOrders]);

  // 30s silent poll while the desk is open; new orders also arrive via
  // the nav badge/alert hook, this keeps the queue itself fresh.
  useEffect(() => {
    if (!canView || !channel || activeTab !== "orders") return undefined;
    const stopPoll = startVisibilityPoll(
      () => fetchOrders({ silent: true }), ONLINE_ORDERS_POLL_MS);
    const onChanged = () => fetchOrders({ silent: true });
    window.addEventListener("customer-app-settings-changed", onChanged);
    return () => {
      stopPoll();
      window.removeEventListener("customer-app-settings-changed", onChanged);
    };
  }, [canView, channel, activeTab, fetchOrders]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return orders;
    return orders.filter((o) =>
      String(o.reference || "").toLowerCase().includes(q)
      || String(o.customer?.name || "").toLowerCase().includes(q)
      || String(o.customer?.phone || "").toLowerCase().includes(q));
  }, [orders, search]);

  if (permsLoading || activeTab === null || (canView && channel === null)) {
    return <div className="p-6 text-sm text-gray-600 dark:text-slate-400">Loading online orders…</div>;
  }
  if (!pageTabs.length) {
    return (
      <GlassCard className="p-8 text-center">
        <XCircleIcon className="w-10 h-10 mx-auto text-rose-600 dark:text-rose-400 mb-2" />
        <h2 className="text-base font-bold text-gray-900 dark:text-white">Access Restricted</h2>
        <p className="text-sm text-gray-600 dark:text-slate-400 mt-1">
          You don&apos;t have permission to view online orders.
        </p>
      </GlassCard>
    );
  }

  const channelTabs = [
    ...(canCustomer && canBooker ? [{ id: "all", label: "All Channels" }] : []),
    ...(canCustomer ? [{ id: "customer_app", label: "Customer App · Retail" }] : []),
    ...(canBooker ? [{ id: "booker", label: "Booker · Wholesale" }] : []),
  ];
  const openFor = (ch) => counts?.[ch]?.open;

  return (
    <div className="w-full max-w-none space-y-5">
      <GlassCard className="p-4 sm:p-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3.5 min-w-0">
            <div
              className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 text-white"
              style={{ backgroundColor: CUSTOMER_APP_GREEN }}
            >
              <ShoppingBagIcon className="w-6 h-6" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl font-extrabold tracking-tight text-gray-900 dark:text-white">
                Online Orders
              </h1>
              <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
                {activeTab === "deals"
                  ? "Offers customers see in the app — build them here, then publish."
                  : activeTab === "coupons"
                    ? "Voucher codes you share yourself — never shown in the app."
                    : activeTab === "app-content"
                      ? "What customers see first in the app: promise line, banners and category order."
                      : activeTab === "customer-app"
                        ? "Online ordering, catalogue, delivery & pickup settings for the customer app."
                      : "Customer App orders are retail — confirm lines, call the customer, then move it to a sale invoice. Booker orders are wholesale and stay on the Bookers desk."}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {/* Approved flat green/gold City Pharmacy wordmark; white
                chip so it stays readable in dark/glass themes. */}
            <img
              src="/city-pharmacy-logo.png"
              alt="City Pharmacy"
              className="hidden sm:block h-10 w-auto bg-white rounded-lg border border-gray-200 px-2 py-1 object-contain"
            />
            {activeTab === "orders" && (
              <GlassBtn onClick={() => fetchOrders()} disabled={loading}>
                <ArrowPathIcon className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
                Refresh
              </GlassBtn>
            )}
          </div>
        </div>
      </GlassCard>

      {pageTabs.length > 1 && (
        <div
          className="flex flex-wrap items-center gap-1.5" role="tablist"
          aria-label="Online Orders sections" {...pageTabListProps}
        >
          {pageTabs.map((tab) => (
            <button
              key={tab.id} type="button" role="tab"
              id={`online-orders-tab-${tab.id}`}
              aria-selected={activeTab === tab.id}
              aria-controls={`online-orders-panel-${tab.id}`}
              {...pageTabProps(activeTab === tab.id)}
              onClick={() => setActiveTab(tab.id)}
              className={`karobar-tab px-4 py-2.5 rounded-lg text-sm font-bold transition border ${
                activeTab === tab.id
                  ? "is-active border-transparent"
                  : "bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700 border-gray-300 dark:border-slate-600"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}

      {activeTab === "orders" && (
        <div
          role="tabpanel" id="online-orders-panel-orders"
          aria-labelledby="online-orders-tab-orders" className="space-y-5"
        >
        {(orderingEnabled === false || relayHealth?.ordering_enabled === false) && (
          <GlassCard className="p-4 border-l-4" style={{ borderLeftColor: "#B45309" }}>
            <p className="text-sm font-bold text-gray-900 dark:text-white">
              Customer ordering is OFF — app orders are held, not imported
            </p>
            <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
              Orders placed in the app wait safely and import automatically
              once ordering is turned on in{" "}
              <Link to="/settings" className="font-bold underline">Settings → Customer App</Link>.
              {relayHealth?.held_count > 0 && (
                <> {relayHealth.held_count} order(s) are waiting right now.</>
              )}
            </p>
          </GlassCard>
        )}

        {relayHealth && relayHealth.ordering_enabled !== false
          && (relayHealth.relay_mode !== "firebase" || !relayHealth.started
            || relayHealth.firebase_state === "auth_failed"
            || relayHealth.otp?.started === false
            || relayHealth.listener_error || relayHealth.held_count > 0) && (
          <GlassCard className="p-4 border-l-4" style={{ borderLeftColor: "#e11d48" }}>
            <p className="text-sm font-bold text-gray-900 dark:text-white">
              App orders are not reaching this desk
            </p>
            <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
              {relayHealth.relay_mode !== "firebase"
                ? "Firebase is not configured on this computer (Bookers page), so the order watcher is not running. "
                : relayHealth.firebase_state === "auth_failed"
                  ? "Firebase login was rejected — orders and OTP are paused while the shop system reconnects automatically. If this stays, check the PC clock, then Bookers page → Test connection. "
                  : !relayHealth.started
                  ? "The Firebase order watcher is not running on this computer. "
                  : relayHealth.listener_error
                    ? `The Firebase order listener hit an error and is restarting: ${relayHealth.listener_error}. `
                    : ""}
              {relayHealth.held_count > 0 && (
                <>{relayHealth.held_count} order(s) are waiting to import. </>
              )}
              {relayHealth.last_error && (
                <>Last error: {relayHealth.last_error}
                  {relayHealth.last_error_at
                    ? ` (${new Date(relayHealth.last_error_at).toLocaleString()})` : ""}. </>
              )}
              Check <Link to="/settings" className="font-bold underline">Settings → Customer App</Link>
              {" "}for the connection status.
            </p>
          </GlassCard>
        )}

        {/* Per-channel open counts (from the desk API) */}
        <div className="grid grid-cols-2 gap-3 sm:gap-4 max-w-2xl">
          {canCustomer && (
            <GlassCard
              className={`p-4 cursor-pointer transition ${channel === "customer_app" ? "ring-2 ring-emerald-600/50" : ""}`}
              role="button"
              tabIndex={0}
              aria-pressed={channel === "customer_app"}
              aria-label="Show Customer App orders awaiting action"
              onClick={() => { setChannel("customer_app"); setPage(1); }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setChannel("customer_app"); setPage(1);
                }
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <ChannelBadge channel="customer_app" />
              </div>
              <div className="mt-2 text-2xl font-extrabold text-gray-900 dark:text-white">
                {openFor("customer_app") ?? "—"}
              </div>
              <div className="text-sm text-gray-600 dark:text-slate-400">awaiting action</div>
            </GlassCard>
          )}
          {canBooker && (
            <GlassCard
              className={`p-4 cursor-pointer transition ${channel === "booker" ? "ring-2 ring-blue-500/50" : ""}`}
              role="button"
              tabIndex={0}
              aria-pressed={channel === "booker"}
              aria-label="Show Booker orders awaiting action"
              onClick={() => { setChannel("booker"); setPage(1); }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setChannel("booker"); setPage(1);
                }
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <ChannelBadge channel="booker" />
              </div>
              <div className="mt-2 text-2xl font-extrabold text-gray-900 dark:text-white">
                {openFor("booker") ?? "—"}
              </div>
              <div className="text-sm text-gray-600 dark:text-slate-400">awaiting action</div>
            </GlassCard>
          )}
        </div>

        <GlassCard className="p-4 sm:p-5 space-y-4">
          <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Order channel" {...tabListProps}>
              {channelTabs.map((t) => (
                <button
                  key={t.id} type="button" role="tab" aria-selected={channel === t.id} {...tabProps(channel === t.id)}
                  onClick={() => { setChannel(t.id); setPage(1); }}
                  className={`karobar-tab px-3.5 py-2 rounded-lg text-sm font-bold transition border ${
                    channel === t.id
                      ? "is-active border-transparent"
                      : "bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700 border-gray-300 dark:border-slate-600"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <div className="relative w-full max-w-md">
              <MagnifyingGlassIcon className="w-4 h-4 text-gray-500 dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <GlassInput
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Search orders on this page by reference, customer name or phone"
                placeholder="Search this page: reference, customer name or phone…"
                className="w-full pl-9 text-sm"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {STATUS_FILTERS.map((f) => (
              <button
                key={f.id || "all"} type="button" aria-pressed={statusFilter === f.id}
                onClick={() => { setStatusFilter(f.id); setPage(1); }}
                className={`px-3 py-1.5 rounded-lg text-sm font-semibold transition ${
                  statusFilter === f.id
                    ? "bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30"
                    : "text-gray-700 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800 border border-transparent"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="overflow-x-auto rounded-xl border border-gray-200/80 dark:border-slate-700/80">
            <table className="index-table w-full text-sm">
              <thead>
                <tr className="bg-gray-50/80 dark:bg-slate-800/70 border-b border-gray-200/80 dark:border-slate-700 text-left text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-slate-400">
                  <th className="px-4 py-3">Reference</th>
                  <th className="px-4 py-3">Channel</th>
                  <th className="px-4 py-3">Customer / Shop</th>
                  <th className="px-4 py-3">Fulfilment</th>
                  <th className="px-4 py-3 text-right">Lines</th>
                  <th className="px-4 py-3 text-right">Total</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Received</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                {filtered.map((o) => {
                  const isCustomer = o.channel === "customer_app";
                  return (
                    <tr
                      key={`${o.channel}-${o.id}`}
                      {...(isCustomer ? {
                        tabIndex: 0,
                        "data-order-row": o.id,
                        "aria-label": `Open order ${o.reference}`,
                        onKeyDown: (e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openOrder(o.id);
                          } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                            e.preventDefault();
                            const rows = [...e.currentTarget.closest("tbody").querySelectorAll("[data-order-row]")];
                            const idx = rows.indexOf(e.currentTarget);
                            const next = rows[idx + (e.key === "ArrowDown" ? 1 : -1)];
                            if (next) next.focus();
                          }
                        },
                      } : {})}
                      className={`hover:bg-gray-50/60 dark:hover:bg-slate-800/40 transition-colors ${isCustomer ? "cursor-pointer focus:outline-none focus:bg-emerald-500/10" : ""}`}
                      onClick={() => isCustomer && openOrder(o.id)}
                    >
                      <td className="px-4 py-3 font-mono text-sm font-semibold text-gray-900 dark:text-white">
                        {o.reference}
                        {isCustomer && (o.flags || []).length > 0 && (
                          <span className="ml-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                            <ExclamationTriangleIcon className="w-3 h-3" />
                            {o.flags.map(flagLabel).join(" · ")}
                          </span>
                        )}
                        {!isCustomer && o.over_stock && (
                          <span className="ml-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                            Needs stock confirmation
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3"><ChannelBadge channel={o.channel} /></td>
                      <td className="px-4 py-3">
                        {isCustomer ? (
                          <>
                            <div className="font-semibold text-gray-900 dark:text-white">{o.customer?.name || "—"}</div>
                            {o.customer?.phone && (
                              <div className="text-xs text-gray-600 dark:text-slate-400">{o.customer.phone}</div>
                            )}
                          </>
                        ) : (
                          <span className="text-gray-600 dark:text-slate-400">Wholesale shop order</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-gray-700 dark:text-slate-300">
                        {isCustomer ? `${fulfilmentLabel(o)} · ${paymentLabel(o)}` : "—"}
                      </td>
                      <td className="px-4 py-3 text-right text-gray-700 dark:text-slate-300">
                        {(o.lines || []).length}
                        {isCustomer && (o.prescription_refs || []).length > 0
                          ? ` + ${o.prescription_refs.length} Rx photo${o.prescription_refs.length === 1 ? "" : "s"}` : ""}
                      </td>
                      <td className="px-4 py-3 text-right font-semibold text-gray-900 dark:text-white">
                        {formatCurrency(isCustomer ? orderTotals(o).displayTotal : o.estimated_total)}
                      </td>
                      <td className="px-4 py-3"><StatusBadge status={o.status} /></td>
                      <td className="px-4 py-3 text-xs text-gray-600 dark:text-slate-400 whitespace-nowrap">
                        {formatDateTime(o.received_at || o.created_at)}
                      </td>
                      <td className="px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                        {isCustomer ? (
                          <GlassBtn onClick={() => openOrder(o.id)}>
                            <ViewIcon className="w-4 h-4" />
                            View
                          </GlassBtn>
                        ) : (
                          <Link
                            to="/bookers?tab=order-requests"
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold text-blue-700 dark:text-blue-300 hover:bg-blue-500/10"
                          >
                            Open on Bookers desk
                          </Link>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {!filtered.length && !loading && (
                  <tr>
                    <td colSpan={9} className="px-4 py-10 text-center">
                      <ShoppingBagIcon className="w-9 h-9 mx-auto text-gray-500 dark:text-slate-400 mb-2" aria-hidden="true" />
                      <div className="text-sm font-semibold text-gray-700 dark:text-slate-300">
                        {!hasLoaded ? "Loading orders…" : total === 0 ? "No orders here yet" : "No matching orders"}
                      </div>
                      <p className="text-sm text-gray-600 dark:text-slate-400 mt-1">
                        {!hasLoaded
                          ? "Fetching the order queue…"
                          : total === 0
                            ? "Customer orders will appear here as soon as they are placed."
                            : search.trim()
                              ? "Search filters this page only — try clearing it or checking another page."
                              : "Try clearing your filters."}
                      </p>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between text-sm">
            <span className="text-slate-600 dark:text-slate-400">
              {!hasLoaded
                ? "Loading orders…"
                : search.trim()
                  ? `Showing ${filtered.length} of ${orders.length} orders on this page (search filters this page only) — ${total} total · Page ${page} of ${lastPage}`
                  : `Page ${page} of ${lastPage} — ${total} order${total === 1 ? "" : "s"}`}
            </span>
            <div className="flex items-center gap-1">
              <GlassBtn disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                Previous
              </GlassBtn>
              <span className="mx-1 px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-700 font-semibold text-gray-900 dark:text-white">{page}</span>
              <GlassBtn disabled={page >= lastPage} onClick={() => setPage((p) => Math.min(lastPage, p + 1))}>
                Next
              </GlassBtn>
            </div>
          </div>
        </GlassCard>

        {canCustomer && <FeedbackSection canManage={canManage} />}
        </div>
      )}

      {activeTab === "deals" && canManageApp && (
        <div
          role="tabpanel" id="online-orders-panel-deals"
          aria-labelledby="online-orders-tab-deals"
        >
          <GlassCard className="p-4 sm:p-5">
            <DealsSection />
          </GlassCard>
        </div>
      )}
      {activeTab === "coupons" && canManageApp && (
        <div
          role="tabpanel" id="online-orders-panel-coupons"
          aria-labelledby="online-orders-tab-coupons"
        >
          <GlassCard className="p-4 sm:p-5">
            <CouponsSection />
          </GlassCard>
        </div>
      )}
      {activeTab === "app-content" && canManageApp && (
        <div
          role="tabpanel" id="online-orders-panel-app-content"
          aria-labelledby="online-orders-tab-app-content"
        >
          <GlassCard className="p-4 sm:p-5">
            <AppContentSection />
          </GlassCard>
        </div>
      )}
      {activeTab === "customer-app" && canManageApp && (
        <div
          role="tabpanel" id="online-orders-panel-customer-app"
          aria-labelledby="online-orders-tab-customer-app"
        >
          <CustomerAppSetting />
        </div>
      )}
    </div>
  );
}

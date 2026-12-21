// useCustomerAppOrders — nav badge + new-order alert for the Customer
// App desk (Phase 1 Slice D), following the useWhatsAppUnread pattern:
// one poll, owned by the sidebar (the nav entry lives there), baseline
// first so pre-existing orders never alert.
//
// Poll: every 30s (orders are far less chatty than WhatsApp messages;
// the desk page itself also polls at 30s). Each cycle is one cheap
// list call (per_page=1) for the API's per-channel counts, plus — only
// for users with customer_app.settings — the settings read that tells
// us whether ordering is enabled. When ordering is known OFF the
// badge reads 0 and no alert fires. A desk-only user (orders
// permission, no settings permission) cannot read the toggle; their
// badge counts open orders.
//
// Visibility (Malik, 2026-12-16): the Online Orders nav entry is
// ALWAYS shown to permitted users (Sales & POS) — hiding it while
// ordering was OFF made the desk impossible to find. OFF only zeroes
// the badge and silences alerts; the desk page explains the state.
//
// Alert: when the "received" count grows after baseline, a toast fires
// (unless already on /online-orders, where the queue updates itself)
// and the existing notification chime plays — respecting the same
// per-device sound toggle as WhatsApp (utils/whatsappNotificationSound
// currentWhatsAppSoundEnabled). No new sound setting is invented.
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import axios from "axios";
import { usePermissions } from "@/api/usePermissions.js";
import {
  currentWhatsAppSoundEnabled, playWhatsAppNotificationSound,
} from "@/utils/whatsappNotificationSound.js";
import { startLeaderPoll } from "@/utils/pollerLeader.js";

export const CUSTOMER_APP_POLL_MS = 30000;
// Perf Batch 2: hidden tabs/windows heartbeat at 60s (new-order
// alert still arrives, ~60s worst case minimized, instead of every
// background tab polling at full rate); visible refresh is instant.
export const CUSTOMER_APP_POLL_HIDDEN_MS = 60000;
// Ordering on/off changes rarely and broadcasts an event when it
// does — re-reading settings every 30s poll was pure duplication.
export const CUSTOMER_APP_SETTINGS_CACHE_MS = 5 * 60 * 1000;

export function useCustomerAppOrders() {
  const { loading: permsLoading, has } = usePermissions();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const canView = has("customer_app.orders.view") || has("customer_app.orders.manage");
  const canSettings = has("customer_app.settings");

  // enabled: true | false | null (unknown — no settings permission)
  const [enabled, setEnabled] = useState(null);
  const [openCount, setOpenCount] = useState(0);
  const receivedRef = useRef(null); // baseline null = never alert
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const settingsCacheRef = useRef({ at: 0, value: null });
  const inFlightRef = useRef(false);
  const pollerRef = useRef(null);

  // Perf Batch 5: only the leader tab runs poll(); the result is
  // broadcast and applied by every tab (applyResult below), so the
  // badge + new-order alert per tab is unchanged while N tabs make
  // one request per cycle instead of N. The Batch 2 desk dedupe
  // (skip while on /online-orders) moves to applyResult's alert
  // suppression: the leader may be the desk tab, and skipping the
  // fetch there would starve every other tab's badge/alert.
  const poll = useCallback(async (request) => {
    const forceSettings = Boolean(request?.forceSettings);
    if (inFlightRef.current) return null;
    inFlightRef.current = true;
    try {
    let orderingEnabled = settingsCacheRef.current.value;
    if (canSettings
        && (forceSettings
          || Date.now() - settingsCacheRef.current.at
            >= CUSTOMER_APP_SETTINGS_CACHE_MS)) {
      try {
        const { data } = await axios.get("/api/customer-app/settings");
        orderingEnabled = Boolean(Number(data?.ordering_enabled));
        settingsCacheRef.current = { at: Date.now(), value: orderingEnabled };
      } catch {
        /* keep last known value; badge poll below still runs */
      }
    }
    if (orderingEnabled === false) {
      receivedRef.current = null; // re-baseline when switched back on
      return { enabled: false, openCount: 0, received: null, alert: null };
    }
    try {
      const { data } = await axios.get("/api/customer-app/orders", {
        params: { channel: "customer_app", per_page: 5, status: "received" },
      });
      const counts = data?.counts?.customer_app || {};
      const received = Number(counts.by_status?.received || 0);
      let alert = null;
      if (receivedRef.current !== null && received > receivedRef.current) {
        const newest = (data?.data || [])[0] || null;
        alert = {
          fresh: received - receivedRef.current,
          orderId: newest?.id || null,
          reference: newest?.reference || "",
          customerName: newest?.customer?.name || newest?.customer_name || "",
        };
      }
      receivedRef.current = received;
      return {
        enabled: orderingEnabled,
        openCount: Number(counts.open || 0),
        received,
        alert,
      };
    } catch {
      /* badge is best-effort; a failed poll keeps the last value */
      return null;
    }
    } finally {
      inFlightRef.current = false;
    }
  }, [canSettings]);

  // Applied in EVERY tab (leader included): badge, alert (suppressed
  // on the desk itself, as before), and the baseline a takeover
  // leader needs so it never re-alerts pre-existing orders.
  const applyResult = useCallback((result) => {
    if (!result) return;
    if (result.enabled !== null && result.enabled !== undefined) {
      setEnabled(result.enabled);
    }
    setOpenCount(result.openCount || 0);
    receivedRef.current = result.received;
    const alert = result.alert;
    if (!alert || pathnameRef.current.startsWith("/online-orders")) return;
    // Clickable notification (Malik 2026-12-19): in-app card +
    // OS notification both open THIS order directly.
    const target = alert.orderId
      ? `/online-orders/${alert.orderId}` : "/online-orders";
    const title = alert.fresh === 1
      ? `New customer order${alert.reference ? ` ${alert.reference}` : ""} received`
      : `${alert.fresh} new customer orders received`;
    const openOrder = () => {
      try { window.focus(); } catch { /* ignore */ }
      navigate(target);
    };
    window.dispatchEvent(new CustomEvent("live-notification", {
      detail: {
        id: `live-online-order-${alert.orderId || Date.now()}`,
        category: "whatsapp",
        badge: "Online Order",
        title,
        subtitle: "Click to open the order and confirm it.",
        meta: alert.customerName || "",
        primaryLabel: "Open order",
        onPrimary: openOrder,
      },
    }));
    try {
      if (typeof Notification !== "undefined") {
        const fire = () => {
          const n = new Notification(title, {
            body: "Click to open the order in Karobar.",
            silent: true,
          });
          n.onclick = () => { n.close(); openOrder(); };
        };
        if (Notification.permission === "granted") fire();
        else if (Notification.permission === "default") {
          Notification.requestPermission()
            .then((perm) => { if (perm === "granted") fire(); })
            .catch(() => {});
        }
      }
    } catch { /* desktop notifications unavailable; card shows */ }
    if (currentWhatsAppSoundEnabled()) playWhatsAppNotificationSound();
  }, [navigate]);

  useEffect(() => {
    if (permsLoading || !canView) {
      setOpenCount(0);
      return undefined;
    }
    // Perf Batch 5: single poller leader across tabs (per-tab
    // fallback where Web Locks/BroadcastChannel are absent).
    // Cadence unchanged: 30s while any tab is visible, 60s
    // heartbeat when every tab is hidden.
    const poller = startLeaderPoll(poll, CUSTOMER_APP_POLL_MS, {
      hiddenIntervalMs: CUSTOMER_APP_POLL_HIDDEN_MS,
      key: "customer-app-orders",
      apply: applyResult,
    });
    pollerRef.current = poller;
    const onChanged = () => {
      settingsCacheRef.current.at = 0;
      poller.requestPoll({ forceSettings: true });
    };
    window.addEventListener("customer-app-settings-changed", onChanged);
    return () => {
      poller.stop();
      if (pollerRef.current === poller) pollerRef.current = null;
      window.removeEventListener("customer-app-settings-changed", onChanged);
    };
  }, [permsLoading, canView, poll, applyResult]);

  // Leaving the desk: refresh the badge at once (it was deduped
  // while the desk page owned polling).
  const wasOnDeskRef = useRef(false);
  useEffect(() => {
    const onDesk = pathname.startsWith("/online-orders");
    if (wasOnDeskRef.current && !onDesk && canView && !permsLoading) {
      pollerRef.current?.requestPoll();
    }
    wasOnDeskRef.current = onDesk;
  }, [pathname, canView, permsLoading, poll]);

  return {
    // Nav entry visible with permission, ordering ON or OFF.
    showNav: !permsLoading && canView,
    openCount: enabled === false ? 0 : openCount,
    orderingEnabled: enabled,
    openDesk: () => navigate("/online-orders"),
  };
}

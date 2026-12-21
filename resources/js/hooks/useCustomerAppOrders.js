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
import { startVisibilityPoll } from "@/utils/visibilityPoll.js";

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

  const poll = useCallback(async ({ forceSettings = false } = {}) => {
    // Perf Batch 2 dedupe: while the Online Orders desk itself is
    // open it polls the queue every 30s — the badge hook fetching
    // the same orders + settings beside it was 2 duplicate requests
    // per cycle. Badge refreshes the moment staff leave the desk
    // (pathname effect below); alerts were already suppressed there.
    if (pathnameRef.current.startsWith("/online-orders")) return;
    if (inFlightRef.current) return;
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
        setEnabled(orderingEnabled);
      } catch {
        /* keep last known value; badge poll below still runs */
      }
    }
    if (orderingEnabled === false) {
      setOpenCount(0);
      receivedRef.current = null; // re-baseline when switched back on
      return;
    }
    try {
      const { data } = await axios.get("/api/customer-app/orders", {
        params: { channel: "customer_app", per_page: 5, status: "received" },
      });
      const counts = data?.counts?.customer_app || {};
      setOpenCount(Number(counts.open || 0));
      const received = Number(counts.by_status?.received || 0);
      if (receivedRef.current !== null && received > receivedRef.current) {
        const fresh = received - receivedRef.current;
        if (!pathnameRef.current.startsWith("/online-orders")) {
          // Clickable notification (Malik 2026-12-19): in-app card +
          // OS notification both open THIS order directly.
          const newest = (data?.data || [])[0] || null;
          const target = newest?.id
            ? `/online-orders/${newest.id}` : "/online-orders";
          const title = fresh === 1
            ? `New customer order${newest?.reference ? ` ${newest.reference}` : ""} received`
            : `${fresh} new customer orders received`;
          const openOrder = () => {
            try { window.focus(); } catch { /* ignore */ }
            navigate(target);
          };
          window.dispatchEvent(new CustomEvent("live-notification", {
            detail: {
              id: `live-online-order-${newest?.id || Date.now()}`,
              category: "whatsapp",
              badge: "Online Order",
              title,
              subtitle: "Click to open the order and confirm it.",
              meta: newest?.customer?.name || newest?.customer_name || "",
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
        }
      }
      receivedRef.current = received;
    } catch {
      /* badge is best-effort; a failed poll keeps the last value */
    }
    } finally {
      inFlightRef.current = false;
    }
  }, [canSettings, navigate]);

  useEffect(() => {
    if (permsLoading || !canView) {
      setOpenCount(0);
      return undefined;
    }
    poll();
    const stopPoll = startVisibilityPoll(() => poll(), CUSTOMER_APP_POLL_MS, {
      hiddenIntervalMs: CUSTOMER_APP_POLL_HIDDEN_MS,
    });
    const onChanged = () => {
      settingsCacheRef.current.at = 0; // stale even if desk dedupe skips this poll
      poll({ forceSettings: true });
    };
    window.addEventListener("customer-app-settings-changed", onChanged);
    return () => {
      stopPoll();
      window.removeEventListener("customer-app-settings-changed", onChanged);
    };
  }, [permsLoading, canView, poll]);

  // Leaving the desk: refresh the badge at once (it was deduped
  // while the desk page owned polling).
  const wasOnDeskRef = useRef(false);
  useEffect(() => {
    const onDesk = pathname.startsWith("/online-orders");
    if (wasOnDeskRef.current && !onDesk && canView && !permsLoading) poll();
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

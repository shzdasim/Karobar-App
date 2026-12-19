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

export const CUSTOMER_APP_POLL_MS = 30000;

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

  const poll = useCallback(async () => {
    let orderingEnabled = null;
    if (canSettings) {
      try {
        const { data } = await axios.get("/api/customer-app/settings");
        orderingEnabled = Boolean(Number(data?.ordering_enabled));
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
  }, [canSettings, navigate]);

  useEffect(() => {
    if (permsLoading || !canView) {
      setOpenCount(0);
      return undefined;
    }
    poll();
    const t = setInterval(poll, CUSTOMER_APP_POLL_MS);
    const onChanged = () => poll();
    window.addEventListener("customer-app-settings-changed", onChanged);
    return () => {
      clearInterval(t);
      window.removeEventListener("customer-app-settings-changed", onChanged);
    };
  }, [permsLoading, canView, poll]);

  return {
    // Nav entry visible with permission, ordering ON or OFF.
    showNav: !permsLoading && canView,
    openCount: enabled === false ? 0 : openCount,
    orderingEnabled: enabled,
    openDesk: () => navigate("/online-orders"),
  };
}

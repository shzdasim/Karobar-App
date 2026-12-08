// useWhatsAppUnread — the ONE source of truth for the WhatsApp unread count
// and for detecting fresh inbound arrivals.
//
// The sidebar entry is gone (WhatsApp now lives in the Topbar), so the
// Topbar owns this poll: every 60s it reads the cheap inbound total from
// GET /api/whatsapp/messages?direction=inbound&per_page=1 and subtracts the
// seen total the inbox maintains in localStorage
// ("karobar_whatsapp_inbox_seen_total"). Opening the inbox marks everything
// seen and dispatches "whatsapp-unread-changed", which re-runs the poll
// immediately so the badge clears at once.
//
// New-arrival detection (for the Topbar toast + desktop notification):
// the first poll baselines the total and seeds the known message ids, so
// pre-existing messages never notify (e.g. after a refresh). A later poll
// whose total grew fetches the conversations once to identify the fresh
// inbound message(s) — that fetch only happens on growth, it is not a
// second polling loop. Only inbound messages whose id was never seen
// notify, and only while the total is still above the seen watermark, so
// a message never notifies twice, never notifies once seen, and the
// user's own sent (outbound) messages never notify.
import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { usePermissions } from "@/api/usePermissions.js";

export const WHATSAPP_SEEN_TOTAL_KEY = "karobar_whatsapp_inbox_seen_total";
const POLL_MS = 60000;

function readSeenTotal() {
  try {
    return Number(localStorage.getItem(WHATSAPP_SEEN_TOTAL_KEY) || 0);
  } catch {
    return 0;
  }
}

export function displayNameForConversation(conv) {
  if (!conv) return "WhatsApp";
  return (conv.display_name || "").trim() || (conv.phone ? `+${conv.phone}` : "WhatsApp");
}

export function useWhatsAppUnread({ onNewInbound } = {}) {
  const { loading: permsLoading, has } = usePermissions();
  const canView = has("whatsapp.view");
  const [unreadCount, setUnreadCount] = useState(0);

  // null = not baselined yet (first poll seeds, never notifies).
  const prevTotalRef = useRef(null);
  const knownIdsRef = useRef(new Set());
  const onNewInboundRef = useRef(onNewInbound);
  onNewInboundRef.current = onNewInbound;

  const fetchUnread = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/whatsapp/messages", {
        params: { direction: "inbound", per_page: 1 },
      });
      const total = Number(data?.total || 0);
      const seen = readSeenTotal();
      setUnreadCount(Math.max(0, total - seen));

      if (prevTotalRef.current === null) {
        // Baseline: seed known ids so pre-existing messages never notify.
        prevTotalRef.current = total;
        try {
          const convRes = await axios.get("/api/whatsapp/conversations");
          for (const c of convRes?.data?.data || []) {
            if (c.last_message_id) knownIdsRef.current.add(c.last_message_id);
          }
        } catch {
          /* best-effort seeding — the badge above already updated */
        }
        return;
      }

      if (total > prevTotalRef.current) {
        prevTotalRef.current = total;
        // The inbox may already have marked these seen (it polls every
        // 10s while open) — in that case there is nothing to notify.
        if (total <= seen) return;
        try {
          const convRes = await axios.get("/api/whatsapp/conversations");
          const fresh = [];
          for (const c of convRes?.data?.data || []) {
            if (c.last_direction === "inbound" && c.last_message_id) {
              if (!knownIdsRef.current.has(c.last_message_id)) {
                fresh.push(c);
              }
              knownIdsRef.current.add(c.last_message_id);
            }
          }
          if (fresh.length && onNewInboundRef.current) {
            onNewInboundRef.current(fresh);
          }
        } catch {
          /* badge already updated; the toast is best-effort */
        }
      } else if (total < prevTotalRef.current) {
        // Total only drops if rows were deleted / retention-swept.
        prevTotalRef.current = total;
      }
    } catch {
      /* unread badge is best-effort; a failed poll keeps the last value */
    }
  }, []);

  useEffect(() => {
    if (permsLoading || !canView) {
      setUnreadCount(0);
      return;
    }
    let cancelled = false;
    const run = () => {
      if (!cancelled) fetchUnread();
    };
    run();
    const timer = setInterval(run, POLL_MS);
    const onChanged = () => run();
    window.addEventListener("whatsapp-unread-changed", onChanged);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("whatsapp-unread-changed", onChanged);
    };
  }, [permsLoading, canView, fetchUnread]);

  return { unreadCount };
}

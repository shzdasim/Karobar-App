// useWhatsAppUnread — the ONE source of truth for the WhatsApp unread count
// and for detecting fresh inbound arrivals.
//
// The sidebar entry is gone (WhatsApp now lives in the Topbar), so the
// Topbar owns this poll: every 10s it reads the cheap inbound total from
// GET /api/whatsapp/messages?direction=inbound&per_page=1 and subtracts the
// seen total the inbox maintains in localStorage
// ("karobar_whatsapp_inbox_seen_total"). Opening the inbox marks everything
// seen and dispatches "whatsapp-unread-changed", which re-runs the poll
// immediately so the badge clears at once.
//
// Why 10s, not 60s: the inbox page already polls every 10s, so the Topbar
// was the laggard — a message could sit un-notified for up to a minute
// while the inbox would have shown it in 10s. The per-cycle cost is one
// cheap inbound-total query (a COUNT over the local SQLite instance; the
// extra conversations fetch happens only on growth, exactly as before),
// so 10s costs ~6 tiny queries a minute and nothing else changes — same
// id-cursor detection, same dedupe, same caps.
//
// New-arrival detection (for the Topbar toast + desktop notification) uses
// a stable id cursor, NOT per-conversation last_message_id: the old
// detection read only each conversation's latest message, so three messages
// from one contact between polls produced ONE notification, and an inbound
// followed by an outbound before the poll was skipped entirely (the
// conversation's last_direction flips to "outbound"). On total growth this
// hook now fetches the fresh inbound rows themselves —
// GET /api/whatsapp/messages?direction=inbound&after_id=<watermark> — and
// hands EVERY unseen row to onNewInbound individually (see
// resources/js/utils/whatsappFresh.js). The watermark advances only after a
// successful read: a failed fetch must not swallow the messages (the old
// code advanced its total before fetching and lost them on error). The
// first poll baselines the watermark from the newest inbound rows, so
// pre-existing messages never notify (e.g. after a refresh).
import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { usePermissions } from "@/api/usePermissions.js";
import {
  MAX_FRESH_MESSAGES,
  selectFreshMessages,
  unreadCountFor,
} from "@/utils/whatsappFresh.js";

export const WHATSAPP_SEEN_TOTAL_KEY = "karobar_whatsapp_inbox_seen_total";
// 10s: matches the inbox page's own poll, so a new inbound message
// notifies within ~10s (plus one poll cycle of network time) anywhere in
// the app instead of up to 60s. One cheap inbound-total query per cycle;
// the conversations fetch runs only on growth, as before.
export const WHATSAPP_POLL_MS = 10000;
const POLL_MS = WHATSAPP_POLL_MS;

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

  // Watermark: highest inbound message id processed so far.
  // null = not baselined yet (first poll seeds it, never notifies).
  const watermarkRef = useRef(null);
  const prevTotalRef = useRef(null);
  const knownIdsRef = useRef(new Set());
  const onNewInboundRef = useRef(onNewInbound);
  onNewInboundRef.current = onNewInbound;
  // The 10s interval and the read-watermark event can fire together; a
  // second fetch while one is in flight is queued once instead of running
  // concurrently (two overlapping runs could notify the same batch twice).
  const inFlightRef = useRef(false);
  const pendingRef = useRef(false);

  const fetchUnread = useCallback(async () => {
    if (inFlightRef.current) {
      pendingRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      // The first poll fetches the total (unfiltered — the badge counts
      // ALL inbound, so synced unread correctly raises it) plus, on
      // baseline only, the newest LIVE rows to seed the watermark.
      // Seeding from live rows only (source=live) means synced history
      // rows can never enter the watermark; the growth fetch below is
      // source=live too, so a history-sync batch landing mid-poll can
      // never toast or desktop-notify.
      const isBaseline = watermarkRef.current === null;
      const { data } = await axios.get("/api/whatsapp/messages", {
        params: { direction: "inbound", per_page: 1 },
      });
      const total = Number(data?.total || 0);
      const seen = readSeenTotal();
      setUnreadCount(unreadCountFor(total, seen));

      // Baseline: the newest LIVE inbound rows seed the watermark —
      // everything at or below it is history, never notified. (A message
      // inserted after the page's newest-timestamp row but before this
      // poll is a benign one-toast edge — it arrived moments before the
      // app opened, not history.) History rows (source='history') never
      // notify: every row fetch feeding the watermark or a growth batch
      // passes source=live, while the badge total stays unfiltered so
      // synced unread still raises it.
      if (isBaseline) {
        prevTotalRef.current = total;
        try {
          const seed = await axios.get("/api/whatsapp/messages", {
            params: { direction: "inbound", source: "live", per_page: MAX_FRESH_MESSAGES },
          });
          let maxId = 0;
          for (const row of seed?.data?.data || []) {
            const id = Number(row?.id || 0);
            if (id > maxId) maxId = id;
          }
          watermarkRef.current = maxId;
        } catch {
          watermarkRef.current = 0;
        }
        return;
      }

      if (total > prevTotalRef.current) {
        // The inbox may already have marked these seen (it polls every
        // 10s while open) — in that case there is nothing to notify.
        if (total <= seen) {
          prevTotalRef.current = total;
          return;
        }
        const growth = total - prevTotalRef.current;
        try {
          // One extra request, only on growth, to resolve display names
          // for the toast (message rows carry no display_name).
          const [msgRes, convRes] = await Promise.all([
            axios.get("/api/whatsapp/messages", {
              params: {
                direction: "inbound",
                // source=live: synced history rows landing between polls
                // must never notify — they are history, not arrivals.
                source: "live",
                after_id: watermarkRef.current,
                per_page: Math.min(growth, MAX_FRESH_MESSAGES),
              },
            }),
            axios.get("/api/whatsapp/conversations"),
          ]);
          const names = new Map();
          for (const c of convRes?.data?.data || []) {
            if (c?.phone) names.set(String(c.phone), (c.display_name || "").trim());
          }
          const rows = msgRes?.data?.data || [];
          const { fresh, knownIds, maxId } = selectFreshMessages(rows, knownIdsRef.current);
          knownIdsRef.current = knownIds;
          // Advance the watermarks ONLY after a successful read.
          if (maxId > watermarkRef.current) watermarkRef.current = maxId;
          prevTotalRef.current = total;
          if (fresh.length && onNewInboundRef.current) {
            try {
              onNewInboundRef.current(
                fresh.map((m) => ({
                  id: m.id,
                  phone: m.phone,
                  display_name: names.get(String(m.phone)) || "",
                  body: m.body,
                  message_type: m.message_type,
                }))
              );
            } catch {
              /* a failing toast must not lose the watermark */
            }
          }
        } catch {
          /* badge already updated; the toast is best-effort — the
             watermarks did NOT advance, so the next poll retries. */
        }
      } else if (total < prevTotalRef.current) {
        // Total only drops if rows were deleted / retention-swept.
        prevTotalRef.current = total;
      }
    } catch {
      /* unread badge is best-effort; a failed poll keeps the last value */
    } finally {
      inFlightRef.current = false;
      if (pendingRef.current) {
        pendingRef.current = false;
        fetchUnread();
      }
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

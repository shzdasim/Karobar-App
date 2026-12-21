// useWhatsAppUnread — the ONE source of truth for the WhatsApp unread count
// and for detecting fresh inbound arrivals.
//
// The sidebar entry is gone (WhatsApp now lives in the Topbar), so the
// Topbar owns this poll: every 10s (30s while hidden, Perf Batch 2)
// it reads the SERVER-TRUTH badge from GET /api/whatsapp/unread
// (unread_total = SUM of per-chat unread_count, the same numbers the
// inbox pills show) plus inbound_total from the same response for
// new-arrival (toast) detection only — one request per cycle.
//
// Badge history (2026-12-12 fix): the badge used to be inbound-total
// minus a localStorage seen-total summed over the LIMIT-500
// conversations list. Any inbound row not represented in that list
// (orphan phone with no contact, >500 conversations, null phone) made
// the totals permanently disagree — badge stuck at 99+. The seen-total
// key ("karobar_whatsapp_inbox_seen_total") is RETIRED for the badge;
// the inbox still writes it (harmless) and this hook still reads it
// ONLY to suppress a duplicate toast for arrivals the open inbox
// already toasted. Opening the inbox / a thread dispatches
// "whatsapp-unread-changed", which re-runs the poll immediately so the
// badge reflects the server count at once.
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
  unreadTotalFromResponse,
} from "@/utils/whatsappFresh.js";
import { startLeaderPoll } from "@/utils/pollerLeader.js";

export const WHATSAPP_SEEN_TOTAL_KEY = "karobar_whatsapp_inbox_seen_total";
// 10s: matches the inbox page's own poll, so a new inbound message
// notifies within ~10s (plus one poll cycle of network time) anywhere in
// the app instead of up to 60s. One cheap inbound-total query per cycle;
// the conversations fetch runs only on growth, as before.
export const WHATSAPP_POLL_MS = 10000;
// Perf Batch 2: while the tab/window is hidden the poll slows to a
// 30s heartbeat instead of stopping — a new-message toast/desktop
// notification still arrives (within ~30s) with Karobar minimized,
// but background tabs no longer each poll at full rate. Becoming
// visible refreshes at once.
export const WHATSAPP_POLL_HIDDEN_MS = 30000;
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
  // Overlapping runs are queued by pollerLeader (a second fetch
  // while one is in flight runs once after, never concurrently —
  // two overlapping runs could notify the same batch twice).

  // Perf Batch 5: only the leader tab runs fetchUnread; its result
  // is broadcast and applied by every tab (applyResult below), so
  // badge + toast behaviour per tab is unchanged while N tabs make
  // one request per cycle instead of N. The result carries the
  // watermark/total so a follower that takes over leadership
  // continues detection without re-baselining (no missed toast).
  const fetchUnread = useCallback(async () => {
    let unreadCount = null;
    try {
      // The first poll fetches the inbound total (toast growth
      // detection) plus, on baseline only, the newest LIVE rows to seed
      // the watermark. Seeding from live rows only (source=live) means
      // synced history rows can never enter the watermark; the growth
      // fetch below is source=live too, so a history-sync batch landing
      // mid-poll can never toast or desktop-notify.
      // The BADGE comes from GET /unread (server truth) fetched in
      // parallel; each request fails independently — a failed /unread
      // keeps the last badge, a failed total skips toast detection for
      // this cycle, neither swallows the other.
      const isBaseline = watermarkRef.current === null;
      // Perf Batch 2: ONE request per cycle. GET /unread now also
      // carries inbound_total (the growth-detection total), so the
      // parallel /messages?per_page=1 probe is gone. An older server
      // (counter terminal against a not-yet-updated server PC) does
      // not send inbound_total — fall back to the old probe then.
      const unreadRes = await axios.get("/api/whatsapp/unread").catch(() => null);
      if (unreadRes) {
        unreadCount = unreadTotalFromResponse(unreadRes.data);
      }
      let total = unreadRes?.data?.inbound_total;
      if (total === undefined || total === null) {
        const totalRes = await axios
          .get("/api/whatsapp/messages", {
            params: { direction: "inbound", per_page: 1 },
          })
          .catch(() => null);
        if (!totalRes) {
          return {
            unreadCount, fresh: [],
            watermark: watermarkRef.current, total: prevTotalRef.current,
          };
        }
        total = totalRes.data?.total;
      }
      total = Number(total || 0);
      // Seen-total: toast suppression only (see header) — never badge.
      const seen = readSeenTotal();

      // Baseline: the newest LIVE inbound rows seed the watermark —
      // everything at or below it is history, never notified. (A message
      // inserted after the page's newest-timestamp row but before this
      // poll is a benign one-toast edge — it arrived moments before the
      // app opened, not history.) History rows (source='history') never
      // notify: every row fetch feeding the watermark or a growth batch
      // passes source=live; synced unread still raises the badge via
      // the server's per-chat unread_count (/unread above).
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
        return {
          unreadCount, fresh: [],
          watermark: watermarkRef.current, total: prevTotalRef.current,
        };
      }

      if (total > prevTotalRef.current) {
        // The inbox may already have marked these seen (it polls every
        // 10s while open) — in that case there is nothing to notify.
        if (total <= seen) {
          prevTotalRef.current = total;
          return {
            unreadCount, fresh: [],
            watermark: watermarkRef.current, total: prevTotalRef.current,
          };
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
          return {
            unreadCount,
            fresh: fresh.map((m) => ({
              id: m.id,
              phone: m.phone,
              display_name: names.get(String(m.phone)) || "",
              body: m.body,
              message_type: m.message_type,
            })),
            watermark: watermarkRef.current, total: prevTotalRef.current,
          };
        } catch {
          /* badge already updated; the toast is best-effort — the
             watermarks did NOT advance, so the next poll retries. */
        }
      } else if (total < prevTotalRef.current) {
        // Total only drops if rows were deleted / retention-swept.
        prevTotalRef.current = total;
      }
      return {
        unreadCount, fresh: [],
        watermark: watermarkRef.current, total: prevTotalRef.current,
      };
    } catch {
      /* unread badge is best-effort; a failed poll keeps the last value */
      return null;
    }
  }, []);

  // Applied in EVERY tab (leader included): badge, toast, and the
  // detection state a takeover leader needs.
  const applyResult = useCallback((result) => {
    if (!result) return;
    if (result.unreadCount !== null && result.unreadCount !== undefined) {
      setUnreadCount(result.unreadCount);
    }
    if (result.watermark !== null && result.watermark !== undefined) {
      watermarkRef.current = result.watermark;
    }
    if (result.total !== null && result.total !== undefined) {
      prevTotalRef.current = result.total;
    }
    for (const m of result.fresh || []) {
      if (m?.id) knownIdsRef.current.add(m.id);
    }
    if (result.fresh?.length && onNewInboundRef.current) {
      try {
        onNewInboundRef.current(result.fresh);
      } catch {
        /* a failing toast must not lose the watermark */
      }
    }
  }, []);

  useEffect(() => {
    if (permsLoading || !canView) {
      setUnreadCount(0);
      return;
    }
    // Perf Batch 5: single poller leader across tabs (fallback to
    // per-tab polling where Web Locks/BroadcastChannel are absent).
    // Cadence is unchanged: 10s while any tab is visible, 30s
    // heartbeat when every tab is hidden.
    const poller = startLeaderPoll(fetchUnread, POLL_MS, {
      hiddenIntervalMs: WHATSAPP_POLL_HIDDEN_MS,
      key: "whatsapp-unread",
      apply: applyResult,
    });
    const onChanged = () => poller.requestPoll();
    window.addEventListener("whatsapp-unread-changed", onChanged);
    return () => {
      poller.stop();
      window.removeEventListener("whatsapp-unread-changed", onChanged);
    };
  }, [permsLoading, canView, fetchUnread, applyResult]);

  return { unreadCount };
}

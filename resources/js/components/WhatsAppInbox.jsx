// WhatsAppInbox — the ONE inbox implementation, shared by the full
// /whatsapp page and the Topbar popup card.
//
// It owns everything inbox-shaped: conversations (GET
// /api/whatsapp/conversations), each thread (GET /api/whatsapp/messages
// ?phone=<digits>), replies (POST /api/whatsapp/send), the 10s poll, the
// per-message id-cursor arrival toasts (same approach as the Topbar hook —
// see resources/js/utils/whatsappFresh.js), and marking everything seen
// on open (localStorage seen-total → the Topbar badge clears). The page
// adds the connection panel above it; the popup renders it alone.
//
// Props:
//   initialPhone — digits of the conversation to open on load (the ?phone=
//     deep-link on the page, the notification's phone in the popup); falls
//     back to the first conversation when it matches nothing.
//   compact — popup mode: tighter heights + a Back button on narrow
//     widths (the list and the thread stack instead of sitting side by
//     side), so the card never breaks the layout on small screens.
//   toastOnArrival — toast new inbound arrivals while open (true in both
//     usages; toasts carry a stable per-message id, so two mounted inbox
//     instances can never double-toast the same message). Still gated by
//     the Phase 1D toast rule: default OFF on a counter terminal.
//   onSelectPhone — optional, told whenever the selected conversation
//     changes (the popup uses it to keep its header in sync; the page
//     ignores it).
//   historySync — optional, the sidecar's history-sync state from
//     GET /api/whatsapp/status (agent.history_sync), passed down by the
//     page / popup, which own the status poll. Renders the "Syncing
//     chats…" banner while a link-time sync runs and a brief "Synced …"
//     line when it finishes; null when no sync has run.
// No AI, no assignment, no labels, no CRM features — Phase 2, not approved.
// Media messages render in the thread (WhatsAppMedia.jsx): images, GIFs
// (looping muted video), videos, voice notes, stickers and document
// downloads. The bytes come from the authed /api/whatsapp/media/:id route
// via an axios blob fetch — a plain media tag cannot carry the Bearer
// token. History-sync rows never carry media (body + type only, by
// design), so they still render their type label.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import {
  ChatBubbleLeftRightIcon,
  PaperAirplaneIcon,
  ArrowPathIcon,
  ArrowLeftIcon,
} from "@heroicons/react/24/outline";
import { usePermissions } from "@/api/usePermissions";
import WhatsAppAvatar from "./WhatsAppAvatar.jsx";
import WhatsAppMedia from "./WhatsAppMedia.jsx";
import {
  MAX_FRESH_MESSAGES,
  displayNameForMessage,
  formatListTime,
  formatMessageTime,
  messageStatusLabel,
} from "@/utils/whatsappFresh.js";
import {
  isKarobarDocumentDrag,
  isValidDocumentDragPayload,
  parseDocumentDragPayload,
} from "@/utils/karobarDocumentDrag.js";
import {
  ALREADY_SENDING_MESSAGE,
  PERMISSION_DENIED_MESSAGE,
  UNSUPPORTED_DOCUMENT_MESSAGE,
} from "@/utils/whatsappDocumentSend.js";
import { currentWhatsAppToastEnabled } from "@/utils/whatsappToastRule.js";
import { notifyWhatsAppArrivalSound } from "@/utils/whatsappNotificationSound.js";
import WhatsAppDocumentSendConfirm from "./WhatsAppDocumentSendConfirm.jsx";
import WhatsAppContactPicker from "./WhatsAppContactPicker.jsx";

// RETIRED for the badge (2026-12-12): the Topbar badge is server truth
// (GET /api/whatsapp/unread). markSeen still writes this key — harmless,
// and the hook reads it only to suppress a duplicate toast for arrivals
// this open inbox already toasted. Do not revive it as a badge input:
// total-minus-seen is the stuck-99+ bug.
export const WHATSAPP_SEEN_TOTAL_KEY = "karobar_whatsapp_inbox_seen_total";

function snippetFor(conv) {
  if (conv.last_body) return conv.last_body;
  const t = String(conv.last_message_type || "");
  if (t === "image") return "[Image]";
  if (t === "video") return "[Video]";
  if (t === "gif") return "[GIF]";
  if (t === "audio") return "[Voice message]";
  if (t === "document") return "[Document]";
  if (t === "sticker") return "[Sticker]";
  if (t === "location" || t === "liveLocation") return "[Location]";
  if (t) return `[${t}]`;
  return "";
}

function displayName(conv) {
  return (conv.display_name || "").trim() || `+${conv.phone}`;
}

// Delivery-state colour inside an outbound (emerald) bubble. Read is the
// only one that stands out — blue ticks, as in WhatsApp itself; failed is
// red and bold so a failed reply is impossible to miss.
function statusToneClass(tone) {
  switch (tone) {
    case "read":
      return "text-[#53BDEB] font-bold";
    case "failed":
      return "text-rose-500 dark:text-rose-400 font-bold";
    case "delivered":
      return "text-[#667781] dark:text-[#8696A0]";
    default:
      return "text-[#667781] dark:text-[#8696A0]";
  }
}

export default function WhatsAppInbox({
  initialPhone = "",
  compact = false,
  toastOnArrival = true,
  onSelectPhone,
  historySync = null,
  pendingDocument = null,
  onPendingDocumentConsumed,
  className = "",
}) {
  const { loading: permsLoading, has } = usePermissions();
  const canView = has("whatsapp.view");
  const canReply = has("whatsapp.manage");

  const [conversations, setConversations] = useState([]);
  const [selectedPhone, setSelectedPhone] = useState(null);
  // The chat the USER explicitly opened (tapped a conversation/contact,
  // picked a recipient, or arrived via a notification/deep link). The
  // initial auto-select of the first conversation is NOT explicit:
  // document drops must never hijack to that first chat (Malik,
  // 2026-12-11 — icon drops "always ask to send to first number").
  const [explicitPhone, setExplicitPhone] = useState(null);
  const [thread, setThread] = useState([]);
  // Thread pagination (2026-12-11): the thread used to hard-cap at the
  // latest 50 stored messages, hiding synced history. threadLimit grows
  // via "Show older messages"; once everything stored is shown, the
  // same button asks the PHONE for the page before our oldest message
  // (fetch-older) and the poll picks the answer up.
  const [threadLimit, setThreadLimit] = useState(50);
  const [threadTotal, setThreadTotal] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderNote, setOlderNote] = useState("");
  const [loading, setLoading] = useState(true);
  const [threadLoading, setThreadLoading] = useState(false);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  // Drag-and-drop document sharing (2026-12-11, DROP side): a Karobar
  // document dragged from an invoice/ledger/payment view can be dropped
  // on the thread to send it as a PDF on WhatsApp. dragOverDoc drives
  // the overlay; confirmTarget is the doc + recipient awaiting the
  // mandatory confirmation modal; pickerOpen + dropDoc cover the
  // no-chat-open case (pick a recipient first). documentSending is the
  // double-send guard: drops while a send is in flight are refused.
  const [dragOverDoc, setDragOverDoc] = useState(false);
  const [confirmTarget, setConfirmTarget] = useState(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dropDoc, setDropDoc] = useState(null);
  const [documentSending, setDocumentSending] = useState(false);
  // dragenter/dragleave fire per child element, so a bare boolean
  // flickers as the pointer crosses bubbles: count enters/leaves and
  // only clear the overlay when the count returns to zero.
  const dragCounterRef = useRef(0);
  const pendingDocumentHandledRef = useRef(null);
  const selectedConv =
    conversations.find((c) => c.phone === selectedPhone) || null;
  // Latest selection/conversations for callbacks that must not re-fire
  // on every render (re-tap read marking in selectConversation).
  const selectedPhoneRef = useRef(null);
  selectedPhoneRef.current = selectedPhone;
  const conversationsRef = useRef([]);
  conversationsRef.current = conversations;
  // Compact (popup) narrow widths: the list and the thread stack — show
  // the list until a conversation is picked, then the thread with a Back
  // button. Desktop widths always show both side by side.
  const [mobileThread, setMobileThread] = useState(false);

  // Conversation-level "NEW" highlighting: the latest message id of each
  // conversation (opening a thread clears it).
  const knownIdsRef = useRef(new Set());
  // Message-level fresh detection (same id-cursor approach as the Topbar
  // hook): the watermark is the highest inbound message id processed so
  // far; null = not seeded yet (first load seeds it, never toasts).
  const watermarkRef = useRef(null);
  const prevInboundTotalRef = useRef(null);
  const [newIds, setNewIds] = useState([]);
  // Thread scroll: the scrollable thread container, whether the user is
  // near the bottom, whether the just-opened thread still needs its
  // instant jump, and the previous thread length (to tell a new arrival
  // from a poll refetch of the same messages).
  const threadScrollRef = useRef(null);
  const nearBottomRef = useRef(true);
  const justOpenedRef = useRef(false);
  const prevThreadLengthRef = useRef(0);
  // Load-older anchor: geometry captured when "Show older messages" is
  // tapped, applied by the layout effect below once the prepended rows
  // have actually rendered. Compensating in a rAF after awaiting the
  // fetch raced React's render (and the 10s poll superseding the fetch
  // via the sequence guard): the delta measured 0, scrollTop stayed 0,
  // and the anchor message was pushed a full page down (parent re-run
  // 2026-12-11, scenario 5: anchor 58px -> 1900px).
  const pendingOlderAnchorRef = useRef(null);
  // Latest fetchThread request wins: a slow fetch for a chat the user
  // already left (or an older poll) must never replace the thread on
  // screen or consume the open-scroll jump.
  const threadFetchSeqRef = useRef(0);
  const onSelectPhoneRef = useRef(onSelectPhone);
  onSelectPhoneRef.current = onSelectPhone;

  // Per-row "New": EITHER the server's per-chat unread_count (set by a
  // history sync, raised by live inbound) OR the session-only known-ids
  // rule below. One pill, two sources — never two competing pills.
  // Opening the thread zeroes unread_count (server) and drops the id from
  // newIds, so both sources clear together.
  const isConversationNew = useCallback(
    (c) => {
      if (!c) return false;
      if (Number(c.unread_count || 0) > 0) return true;
      return (
        c.last_direction === "inbound" &&
        Boolean(c.last_message_id) &&
        newIds.includes(c.last_message_id)
      );
    },
    [newIds]
  );

  // "Synced N chats, M messages" shows briefly after a sync finishes,
  // then clears on its own (10s). Keyed on completed_at so a second sync
  // re-shows it.
  const [syncDoneAt, setSyncDoneAt] = useState(null);
  const [syncDoneVisible, setSyncDoneVisible] = useState(false);
  useEffect(() => {
    if (
      historySync?.state === "done" &&
      historySync?.completed_at &&
      historySync.completed_at !== syncDoneAt
    ) {
      setSyncDoneAt(historySync.completed_at);
      setSyncDoneVisible(true);
      const t = setTimeout(() => setSyncDoneVisible(false), 10000);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [historySync, syncDoneAt]);

  const markSeen = useCallback((convs) => {
    const total = (convs || []).reduce(
      (n, c) => n + Number(c.inbound_count || 0),
      0
    );
    try {
      const prev = Number(localStorage.getItem(WHATSAPP_SEEN_TOTAL_KEY) || 0);
      if (total !== prev) {
        localStorage.setItem(WHATSAPP_SEEN_TOTAL_KEY, String(total));
        window.dispatchEvent(
          new CustomEvent("whatsapp-unread-changed", { detail: total })
        );
      }
    } catch {
      /* storage unavailable — badge just stays as-is */
    }
  }, []);

  const fetchConversations = useCallback(
    async ({ silent = false } = {}) => {
      try {
        const { data } = await axios.get("/api/whatsapp/conversations", { cache: false });
        const convs = data?.data || [];
        const inboundTotal = (convs || []).reduce(
          (n, c) => n + Number(c.inbound_count || 0),
          0
        );
        // New inbound arrivals while this inbox is open: toast EACH message
        // individually, by stable id. The old code toasted only each
        // conversation's latest message, so three messages from one contact
        // produced one toast, and an inbound followed by an outbound
        // before the poll was skipped entirely (last_direction flips to
        // "outbound"). On total growth this fetches the fresh inbound rows
        // themselves (?after_id=<watermark>) instead.
        const names = new Map();
        for (const c of convs) {
          if (c?.phone) names.set(String(c.phone), (c.display_name || "").trim());
        }
        if (watermarkRef.current === null) {
          // First load: seed the watermark from the newest LIVE inbound
          // rows — history never toasts. source=live keeps synced rows
          // (source='history') out of the watermark entirely.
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
          prevInboundTotalRef.current = inboundTotal;
        } else if (inboundTotal > prevInboundTotalRef.current) {
          const growth = inboundTotal - prevInboundTotalRef.current;
          try {
            const res = await axios.get("/api/whatsapp/messages", {
              params: {
                direction: "inbound",
                // source=live: a history-sync batch landing mid-poll must
                // never toast — synced rows are history, not arrivals.
                source: "live",
                after_id: watermarkRef.current,
                per_page: Math.min(growth, MAX_FRESH_MESSAGES),
              },
            });
            const rows = res?.data?.data || [];
            const fresh = [];
            let maxId = watermarkRef.current;
            for (const row of rows) {
              const id = Number(row?.id || 0);
              if (!Number.isInteger(id) || id <= 0) continue;
              if (id > maxId) maxId = id;
              fresh.push(row);
            }
            // Advance the watermarks ONLY after a successful read — a
            // failed fetch must not swallow the messages.
            watermarkRef.current = maxId;
            prevInboundTotalRef.current = inboundTotal;
            // Oldest first, so toasts read in arrival order. Stable
            // per-message toast id: two mounted inbox instances (page +
            // popup) toasting the same arrival produce ONE toast.
            fresh.sort((a, b) => Number(a.id) - Number(b.id));
            // Phase 1D toast rule (same gate as Topbar): badge/NEW
            // highlighting unconditional, but the arrival toast defaults
            // OFF on a paired counter terminal; per-device toggle wins.
            // Watermarks above already advanced either way.
            if (toastOnArrival && currentWhatsAppToastEnabled()) {
              // One chime per arrival batch; deduped by message id
              // against the Topbar path and any second mounted inbox,
              // so the same arrival never sounds twice. Sound toggle
              // + autoplay policy handled inside.
              notifyWhatsAppArrivalSound(fresh);
              for (const m of fresh) {
                toast.success(
                  `New WhatsApp message from ${displayNameForMessage({
                    phone: m.phone,
                    display_name: names.get(String(m.phone)) || "",
                  })}`,
                  { duration: 6000, id: `wa-inbox-${m.id}` }
                );
              }
            }
          } catch {
            /* toast is best-effort — the watermarks did NOT advance, so
               the next poll retries. */
          }
        } else if (inboundTotal < prevInboundTotalRef.current) {
          // Total only drops if rows were deleted / retention-swept.
          prevInboundTotalRef.current = inboundTotal;
        }
        // Conversation-level "NEW" highlighting (unchanged): the latest
        // message of a conversation the user hasn't opened yet.
        const freshConv = [];
        for (const c of convs) {
          if (
            c.last_direction === "inbound" &&
            c.last_message_id &&
            !knownIdsRef.current.has(c.last_message_id)
          ) {
            if (knownIdsRef.current.size > 0) {
              freshConv.push(c);
            }
            knownIdsRef.current.add(c.last_message_id);
          }
        }
        if (freshConv.length) {
          setNewIds((prev) => [
            ...prev,
            ...freshConv.map((c) => c.last_message_id),
          ]);
        }
        setConversations(convs);
        markSeen(convs);
        if (!silent) setLoading(false);
        return convs;
      } catch (err) {
        if (err?.response?.status === 403) setForbidden(true);
        if (!silent) setLoading(false);
        return null;
      }
    },
    [markSeen, toastOnArrival]
  );

  const fetchThread = useCallback(
    async (phone, limit = threadLimit) => {
      if (!phone) return;
      const seq = ++threadFetchSeqRef.current;
      setThreadLoading(true);
      try {
        const { data } = await axios.get("/api/whatsapp/messages", {
          params: { phone, per_page: Math.min(limit, 500) },
        });
        if (seq !== threadFetchSeqRef.current) return; // superseded
        const rows = (data?.data || []).slice().reverse(); // oldest first
        for (const m of rows) knownIdsRef.current.add(m.id);
        setThread(rows);
        setThreadTotal(Number(data?.total ?? data?.meta?.total ?? rows.length) || rows.length);
      } catch (err) {
        if (seq !== threadFetchSeqRef.current) return; // superseded
        if (err?.response?.status === 403) setForbidden(true);
      } finally {
        if (seq === threadFetchSeqRef.current) setThreadLoading(false);
      }
    },
    [threadLimit]
  );
  // Latest fetchThread for effects that must NOT re-run when its
  // identity changes (threadLimit is in its deps): the open-thread
  // effect below re-arming on a limit change is what yanked
  // load-older back to the bottom (Malik, 2026-12-11).
  const fetchThreadRef = useRef(fetchThread);
  fetchThreadRef.current = fetchThread;

  // Reset pagination when switching chats.
  useEffect(() => {
    setThreadLimit(50);
    setOlderNote("");
  }, [selectedPhone]);

  const hasOlderStored = thread.length < threadTotal;
  const handleLoadOlder = useCallback(async () => {
    if (!selectedPhone || loadingOlder) return;
    if (hasOlderStored) {
      const next = Math.min(threadLimit + 100, 500);
      // Prepending older messages must keep the reading position: note
      // the geometry + current first message now; the layout effect
      // below shifts scrollTop by the prepended height once those rows
      // are in the DOM. (A rAF after the awaited fetch raced the
      // render — and a poll fetch superseding this one — and measured
      // a zero delta, leaving scrollTop at 0 under the prepend.)
      const el = threadScrollRef.current;
      if (el && el.scrollHeight > 0 && thread.length > 0) {
        pendingOlderAnchorRef.current = {
          phone: selectedPhone,
          prevScrollHeight: el.scrollHeight,
          prevScrollTop: el.scrollTop,
          prevFirstId: thread[0].id,
          at: Date.now(),
        };
      }
      setThreadLimit(next);
      await fetchThread(selectedPhone, next);
      return;
    }
    // Everything stored is shown — ask the phone for older messages.
    setLoadingOlder(true);
    setOlderNote("");
    try {
      const { data } = await axios.post(
        `/api/whatsapp/conversations/${encodeURIComponent(selectedPhone)}/fetch-older`
      );
      setOlderNote(
        data?.message ||
          "Asked the phone for older messages — they appear here in a few seconds if the phone is online."
      );
      const next = Math.min(threadLimit + 100, 500);
      setThreadLimit(next);
      // Give the phone a moment to answer, then refresh twice.
      setTimeout(() => fetchThread(selectedPhone, next), 4000);
      setTimeout(() => fetchThread(selectedPhone, next), 10000);
    } catch (err) {
      setOlderNote(
        err?.response?.data?.message ||
          "Could not request older messages from the phone."
      );
    } finally {
      setLoadingOlder(false);
    }
  }, [selectedPhone, loadingOlder, hasOlderStored, threadLimit, fetchThread, thread]);

  // Apply the load-older anchor compensation in a layout effect: this
  // runs synchronously after the prepended rows commit to the DOM and
  // before paint, so scrollHeight already includes them and the reader
  // never sees a jump. A true prepend is recognised by the previous
  // first message now sitting below index 0 — an append (new arrival)
  // leaves it at index 0 and must not trigger compensation, and a
  // superseded fetch simply leaves the anchor pending until whichever
  // fetch (poll included) delivers the prepend.
  useLayoutEffect(() => {
    const pending = pendingOlderAnchorRef.current;
    if (!pending) return;
    if (pending.phone !== selectedPhone || Date.now() - pending.at > 15000) {
      pendingOlderAnchorRef.current = null;
      return;
    }
    if (thread.length === 0) return;
    const anchorIndex = thread.findIndex((m) => m.id === pending.prevFirstId);
    if (anchorIndex === 0) return; // prepend not rendered yet
    pendingOlderAnchorRef.current = null;
    if (anchorIndex < 0) return; // old first message gone — give up
    const el = threadScrollRef.current;
    if (!el || pending.prevScrollHeight <= 0) return;
    el.scrollTop =
      pending.prevScrollTop + (el.scrollHeight - pending.prevScrollHeight);
    nearBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }, [thread, selectedPhone]);

  const selectConversation = useCallback(
    (phone, { openThread = true, explicit = true } = {}) => {
      // Re-tap of the ALREADY-selected chat (2026-12-12, Malik still-New
      // on 3.0.63): selectedPhone does not change, so the open-thread
      // effect below never re-fires and no POST /read is sent — open a
      // chat, Back to the list, tap the same chat again and its New
      // pill could never clear. An explicit re-tap that opens the
      // thread marks it read here, same as the effect does on change.
      if (openThread && explicit && phone && phone === selectedPhoneRef.current) {
        axios
          .post(`/api/whatsapp/conversations/${encodeURIComponent(phone)}/read`)
          .then(() => {
            window.dispatchEvent(new CustomEvent("whatsapp-unread-changed"));
          })
          .catch(() => {
            // Never silently lie (Malik still-New on 3.0.64): if the
            // server did not stamp the read watermark, say so and
            // refetch server truth instead of leaving a fake clear.
            toast.error("Could not mark this chat read — it may show New again.");
            fetchConversations({ silent: true });
          });
        setConversations((prev) =>
          prev.map((c) => (c.phone === phone ? { ...c, unread_count: 0 } : c))
        );
        setNewIds((prev) =>
          prev.filter(
            (id) =>
              !conversationsRef.current.some(
                (c) => c.phone === phone && c.last_message_id === id
              )
          )
        );
      }
      setSelectedPhone(phone);
      setExplicitPhone(explicit ? phone : null);
      // A user tap opens the thread; the initial auto-select does NOT —
      // the dropdown opens on the LIST (all conversations + photos), and
      // only a tap (or a notification click, which passes a phone)
      // flips to the thread.
      if (compact && openThread) setMobileThread(true);
      // Opening a chat ALWAYS lands on the last message — arm the jump
      // here, on the tap itself. Arming only on selectedPhone change
      // missed the common case: the auto-selected first conversation
      // (which is exactly the chat a just-shared document went to) is
      // already selected, so tapping it changed nothing and the thread
      // showed at the top (Malik, 2026-12-11: share a document, open
      // the chat, it goes to top).
      if (openThread) justOpenedRef.current = true;
      onSelectPhoneRef.current?.(phone);
    },
    [compact]
  );

  // Initial load. The requested conversation (deep-link / notification
  // phone) wins when it matches a real conversation; otherwise fall back
  // to the first conversation. Auto-select does NOT flip to the thread —
  // the panel opens on the list (see selectConversation).
  const requestedPhone = (initialPhone || "").replace(/\D/g, "");
  useEffect(() => {
    if (permsLoading || !canView) return;
    let cancelled = false;
    (async () => {
      const convs = await fetchConversations();
      if (!cancelled && convs && convs.length > 0) {
        const match =
          requestedPhone && convs.find((c) => c.phone === requestedPhone);
        if (match) appliedRequestedPhoneRef.current = requestedPhone;
        selectConversation(match ? match.phone : convs[0].phone, {
          openThread: Boolean(match),
          // A notification/deep-link match is a chat the user asked for;
          // the first-conversation fallback is only an auto-select.
          explicit: Boolean(match),
        });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading, canView, fetchConversations]);

  // A new requested phone while already open (e.g. a second notification
  // click while the popup is up) selects that conversation too — but ONLY
  // when the requested phone CHANGES. The old version re-selected on
  // every poll (conversations is a new array each fetch), which yanked
  // the user back to the notification's conversation ~10s after they had
  // tapped a different one (proven live 2026-12-08: a reply typed in A's
  // thread was recorded in D's thread instead).
  const appliedRequestedPhoneRef = useRef("");
  useEffect(() => {
    if (!requestedPhone || conversations.length === 0) return;
    if (appliedRequestedPhoneRef.current === requestedPhone) return;
    const match = conversations.find((c) => c.phone === requestedPhone);
    if (!match) return; // not loaded yet — retry when conversations arrive
    appliedRequestedPhoneRef.current = requestedPhone;
    if (match.phone !== selectedPhone) {
      selectConversation(match.phone);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedPhone, conversations]);

  // Open the selected thread. Depends ONLY on selectedPhone: depending
  // on fetchThread (whose identity changes with threadLimit) re-ran
  // this on every load-older, re-arming the open jump and yanking the
  // reader back to the bottom (Malik, 2026-12-11).
  useEffect(() => {
    if (selectedPhone) {
      // A newly opened thread jumps straight to the latest message (see
      // the scroll effect below) — set the flag BEFORE the async fetch,
      // so it is armed when the messages land.
      justOpenedRef.current = true;
      // Fresh chat, fresh page size (pagination reset runs alongside):
      // fetch the latest 50 explicitly so a raised limit from the
      // previous chat can never leak into this one.
      fetchThreadRef.current(selectedPhone, 50);
      // Opening a thread zeroes its per-chat unread on the server
      // (POST /conversations/:phone/read) and clears the local "New"
      // state at once; the next conversations poll confirms it from the
      // server. Best-effort — a failed call just leaves the pill until
      // the next poll.
      axios
        .post(
          `/api/whatsapp/conversations/${encodeURIComponent(selectedPhone)}/read`
        )
        .then(() => {
          // Server unread changed — Topbar badge repolls at once
          // instead of waiting for its 10s cycle.
          window.dispatchEvent(new CustomEvent("whatsapp-unread-changed"));
        })
        .catch(() => {
          toast.error("Could not mark this chat read — it may show New again.");
          fetchConversations({ silent: true });
        });
      setConversations((prev) =>
        prev.map((c) =>
          c.phone === selectedPhone ? { ...c, unread_count: 0 } : c
        )
      );
      setNewIds((prev) =>
        prev.filter(
          (id) =>
            !conversations.some(
              (c) => c.phone === selectedPhone && c.last_message_id === id
            )
        )
      );
    } else {
      setThread([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPhone]);

  // Poll while open: new arrivals appear within ~10s, no refresh needed.
  // The full page's Refresh button also re-runs a fetch at once via the
  // "whatsapp-inbox-refresh" event (dispatched by WhatsApp.jsx).
  useEffect(() => {
    if (permsLoading || !canView) return;
    const timer = setInterval(() => {
      fetchConversations({ silent: true });
      if (selectedPhone) fetchThread(selectedPhone);
    }, 10000);
    const onRefresh = () => {
      fetchConversations({ silent: true });
      if (selectedPhone) fetchThread(selectedPhone);
    };
    window.addEventListener("whatsapp-inbox-refresh", onRefresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("whatsapp-inbox-refresh", onRefresh);
    };
  }, [permsLoading, canView, selectedPhone, fetchConversations, fetchThread]);

  // On-demand profile-photo refresh (2026-12-08): contacts that already
  // existed before photos shipped have no photo until they message again,
  // so once per mount — 800ms after the list first loads — ask the server
  // to re-fetch the picture for up to 8 visible contacts that lack one.
  // Debounced, once per phone per mount, fully silent: a hidden photo, a
  // non-existent number or a down sidecar just keeps the initials avatar
  // (the server answers { ok:false } for those, never an error toast).
  // Contacts that message later get their photo from the inbound event
  // itself, so this never needs to run again for them.
  const photoRefreshAttemptedRef = useRef(new Set());
  const photoRefreshScheduledRef = useRef(false);
  useEffect(() => {
    if (permsLoading || !canView || conversations.length === 0) return;
    if (photoRefreshScheduledRef.current) return;
    photoRefreshScheduledRef.current = true;
    const timer = setTimeout(async () => {
      const missing = conversations
        .filter((c) => c?.phone && !c.photo_url && !photoRefreshAttemptedRef.current.has(c.phone))
        .slice(0, 8);
      if (missing.length === 0) return;
      let refreshed = false;
      for (const c of missing) {
        photoRefreshAttemptedRef.current.add(c.phone);
        try {
          const { data } = await axios.post(
            `/api/whatsapp/contacts/${encodeURIComponent(c.phone)}/refresh-photo`
          );
          if (data?.ok) refreshed = true;
        } catch {
          /* silent — initials stay */
        }
      }
      if (refreshed) fetchConversations({ silent: true });
    }, 800);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading, canView, conversations.length]);

  // Keep the thread scrolled to the latest message.
  //
  // Opening a chat jumps INSTANTLY to the latest message — the old code
  // scrolled smoothly only when thread.length changed, which failed in
  // two ways (proven live 2026-12-11): switching between two chats with
  // the same message count never scrolled at all (the new thread opened
  // wherever the old one's scroll position happened to be), and even when
  // it fired, the smooth animation landed a few pixels short of the
  // bottom. New arrivals while the chat is already open still scroll
  // smoothly — but only when the user is already near the bottom, so
  // reading older messages is never yanked away by the 10s poll.
  const scrollThreadToBottom = useCallback((behavior) => {
    const el = threadScrollRef.current;
    if (!el) return;
    if (behavior === "smooth") {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);
  const handleThreadScroll = useCallback(() => {
    const el = threadScrollRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }, []);
  // A media element finishing loading grows the thread (images get their
  // real height): re-stick to the bottom if the user was already there.
  const handleMediaLoad = useCallback(() => {
    if (nearBottomRef.current) scrollThreadToBottom("auto");
  }, [scrollThreadToBottom]);
  useEffect(() => {
    if (threadLoading) return; // wait until the fetched rows are rendered
    if (thread.length === 0) {
      prevThreadLengthRef.current = 0;
      return;
    }
    if (justOpenedRef.current) {
      // Never consume the jump while the thread pane is hidden
      // (compact popup showing the list: the pane is display:none, so
      // scrollHeight is 0 and the "jump" lands nowhere — the chat then
      // opens at the top when tapped, Malik 2026-12-11). Stay armed;
      // the mobileThread dep re-runs this the moment the pane shows.
      const el = threadScrollRef.current;
      if (!el || el.offsetParent === null || el.clientHeight === 0) return;
      // Instant jump (no slow smooth scroll from the top). Re-assert
      // after layout settles: fonts and late media change the height.
      justOpenedRef.current = false;
      nearBottomRef.current = true;
      scrollThreadToBottom("auto");
      const raf = requestAnimationFrame(() => scrollThreadToBottom("auto"));
      const timer = setTimeout(() => scrollThreadToBottom("auto"), 350);
      prevThreadLengthRef.current = thread.length;
      return () => {
        cancelAnimationFrame(raf);
        clearTimeout(timer);
      };
    }
    if (thread.length > prevThreadLengthRef.current && nearBottomRef.current) {
      scrollThreadToBottom("smooth");
    }
    prevThreadLengthRef.current = thread.length;
  }, [thread.length, threadLoading, selectedPhone, mobileThread, scrollThreadToBottom]);

  // Drag-and-drop document sharing — the WHOLE visible inbox is the
  // drop zone. This matters in the compact popup: hover-opening it shows
  // the conversation list while the thread pane is display:none, so a
  // thread-only handler left the user looking at a popup with nowhere
  // usable to drop (Malik's Topbar-icon failure). List, thread, contact
  // strip, and composer all route through the same guarded handler.
  // Only Karobar document drags are accepted (isKarobarDocumentDrag
  // inspects dataTransfer.types — getData is unreadable until the drop,
  // so the payload is parsed exactly once, in handleInboxDrop). Any
  // other drag (files, text, links) is ignored: no preventDefault, no
  // overlay, no toast — a plain no-op. The effect is a copy: the
  // document is sent, never moved.
  const routeDocumentDrop = useCallback(
    (doc, { forcePicker = false } = {}) => {
      if (!doc || !isValidDocumentDragPayload(doc)) {
        toast.error(UNSUPPORTED_DOCUMENT_MESSAGE);
        return;
      }
      // Sending needs whatsapp.manage — a drop without it is refused,
      // never sent.
      if (!canReply) {
        toast.error(PERMISSION_DENIED_MESSAGE);
        return;
      }
      // A send already in flight — refuse, never double-send.
      if (documentSending) {
        toast.error(ALREADY_SENDING_MESSAGE);
        return;
      }
      // Confirm straight away ONLY for a chat the user explicitly
      // opened. An auto-selected first conversation (popup hover-open,
      // fresh page load) must not hijack routing, and a Topbar-icon
      // drop (forcePicker) always asks who — even with a chat open.
      if (!forcePicker && selectedConv && explicitPhone === selectedConv.phone) {
        setConfirmTarget({
          doc,
          recipient: { phone: selectedConv.phone, name: displayName(selectedConv) },
        });
      } else {
        // Pick the recipient first (existing chat or a typed number),
        // then confirm. Nothing sends from the picker itself.
        setDropDoc(doc);
        setPickerOpen(true);
      }
    },
    [canReply, documentSending, selectedConv, explicitPhone]
  );

  // A document released directly on the Topbar icon is parsed there and
  // handed through the popup as pendingDocument, because this inbox may
  // not have been mounted at drop time. Consume it exactly once, after
  // permissions/conversations have loaded enough to know whether a chat
  // is selected; route it through the same guards as an inbox drop.
  useEffect(() => {
    if (!pendingDocument) {
      pendingDocumentHandledRef.current = null;
      return;
    }
    if (permsLoading || loading) return;
    if (pendingDocumentHandledRef.current === pendingDocument) return;
    pendingDocumentHandledRef.current = pendingDocument;
    // Released on the Topbar icon: always ask who, never auto-confirm
    // to whatever chat happens to be selected/auto-selected.
    routeDocumentDrop(pendingDocument, { forcePicker: true });
    onPendingDocumentConsumed?.();
  }, [
    pendingDocument,
    permsLoading,
    loading,
    routeDocumentDrop,
    onPendingDocumentConsumed,
  ]);

  const handleInboxDragEnter = (e) => {
    if (!isKarobarDocumentDrag(e)) return;
    e.preventDefault();
    dragCounterRef.current += 1;
    setDragOverDoc(true);
  };
  const handleInboxDragLeave = (e) => {
    if (!isKarobarDocumentDrag(e)) return;
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) setDragOverDoc(false);
  };
  const handleInboxDragOver = (e) => {
    if (!isKarobarDocumentDrag(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  };
  const handleInboxDrop = (e) => {
    if (!isKarobarDocumentDrag(e)) return;
    e.preventDefault();
    dragCounterRef.current = 0;
    setDragOverDoc(false);
    routeDocumentDrop(parseDocumentDragPayload(e));
  };
  // A drag that ends anywhere (dropped outside, cancelled with Escape)
  // must clear a stale overlay even if no dragleave fired.
  useEffect(() => {
    const onDragEnd = () => {
      dragCounterRef.current = 0;
      setDragOverDoc(false);
    };
    window.addEventListener("karobar:document-drag-end", onDragEnd);
    return () => window.removeEventListener("karobar:document-drag-end", onDragEnd);
  }, []);

  const handleSend = async () => {
    const text = reply.trim();
    if (!text || !selectedPhone || sending) return;
    setSending(true);
    try {
      const { data } = await axios.post("/api/whatsapp/send", {
        phone: selectedPhone,
        message: text,
      });
      if (data?.ok) {
        toast.success("Reply sent on WhatsApp.");
        setReply("");
      } else {
        toast.error(data?.message || "Reply could not be sent.");
      }
    } catch (err) {
      toast.error(
        err?.response?.data?.message || err?.message || "Reply could not be sent."
      );
    } finally {
      setSending(false);
      // Own message sent: land on it (last message), like WhatsApp —
      // the length-growth rule alone misses it when the user had
      // scrolled up to read older messages before replying.
      await fetchThread(selectedPhone);
      nearBottomRef.current = true;
      scrollThreadToBottom("auto");
      requestAnimationFrame(() => scrollThreadToBottom("auto"));
      fetchConversations({ silent: true });
    }
  };

  if (!permsLoading && !canView) {
    return (
      <div className="p-6 text-center">
        <ChatBubbleLeftRightIcon className="w-10 h-10 mx-auto text-gray-400" />
        <p className="mt-2 text-sm text-gray-600 dark:text-slate-300">
          You do not have permission to view WhatsApp messages
          (whatsapp.view). Ask an admin to grant it.
        </p>
      </div>
    );
  }

  if (forbidden) {
    return (
      <div className="p-6 text-center">
        <p className="text-sm text-gray-600 dark:text-slate-300">
          The server refused access (403). Your role needs the whatsapp.view
          permission.
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid="whatsapp-drop-zone"
      onDragEnter={handleInboxDragEnter}
      onDragLeave={handleInboxDragLeave}
      onDragOver={handleInboxDragOver}
      onDrop={handleInboxDrop}
      className={`relative bg-white dark:bg-[#111B21] border border-[#E9EDEF] dark:border-[#222E35] rounded-xl overflow-hidden flex flex-col ${
        compact ? "min-h-[420px]" : "min-h-[480px]"
      } ${className}`}
    >
      {/* Drop overlay covers the whole visible inbox, including the
          compact conversation list. pointer-events-none so the drop
          itself still lands on the inbox underneath. */}
      {dragOverDoc && (
        <div
          data-testid="whatsapp-drop-overlay"
          className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-[#00A884]/15 dark:bg-[#00A884]/25 backdrop-blur-[1px]"
        >
          <div className="rounded-2xl border-2 border-dashed border-[#00A884] bg-white dark:bg-[#111B21] px-5 py-4 text-center shadow-xl">
            <p className="text-sm font-bold text-[#008069] dark:text-[#25D366]">
              {selectedConv && explicitPhone === selectedConv.phone
                ? `Drop to send to ${displayName(selectedConv)}`
                : "Drop to choose who to send to"}
            </p>
            <p className="mt-1 text-xs text-[#667781] dark:text-[#8696A0]">
              The document will be sent as a PDF after you confirm.
            </p>
          </div>
        </div>
      )}
      {/* History-sync progress (2026-12-09): while a link-time sync runs,
          "Syncing chats…" with live counts; when it finishes, a brief
          "Synced N chats, M messages" (10s, then it clears itself). A
          paused sync says so honestly instead of spinning forever. The
          state comes from the page / popup's /status poll via the
          historySync prop — the inbox adds no polling loop of its own. */}
      {historySync?.state === "syncing" && (
        <div
          data-testid="whatsapp-sync-banner"
          className="px-4 py-2 text-xs font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-b border-amber-200 dark:border-amber-800/70 shrink-0"
        >
          Syncing chats… {Number(historySync.chats || 0)} chats ·{" "}
          {Number(historySync.messages || 0)} messages
          {typeof historySync.progress === "number"
            ? ` · ${historySync.progress}%`
            : ""}
        </div>
      )}
      {historySync?.state === "paused" && (
        <div
          data-testid="whatsapp-sync-banner"
          className="px-4 py-2 text-xs font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-b border-amber-200 dark:border-amber-800/70 shrink-0"
        >
          Chat sync paused — {Number(historySync.chats || 0)} chats ·{" "}
          {Number(historySync.messages || 0)} messages synced so far.
          Re-link WhatsApp to sync again.
        </div>
      )}
      {historySync?.state === "done" && syncDoneVisible && (
        <div
          data-testid="whatsapp-sync-banner"
          className="px-4 py-2 text-xs font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border-b border-emerald-200 dark:border-emerald-800/70 shrink-0"
        >
          Synced {Number(historySync.chats || 0)} chats,{" "}
          {Number(historySync.messages || 0)} messages
        </div>
      )}
      {/* Top Circular Contacts / Numbers Strip (latest WhatsApp mobile style) */}
      {conversations.length > 0 && (
        <div className="px-3 py-2.5 bg-[#F0F2F5] dark:bg-[#111B21] border-b border-[#E9EDEF] dark:border-[#222E35] shrink-0">
          <div className="flex items-center gap-3 overflow-x-auto pb-0.5 no-scrollbar">
            {conversations.map((c) => {
              const active = c.phone === selectedPhone;
              const isNew = isConversationNew(c);
              const shortLabel = (c.display_name || "").trim()
                ? c.display_name.trim().split(/\s+/)[0]
                : `+${c.phone.slice(-6)}`;
              return (
                <button
                  key={`circle-${c.phone}`}
                  type="button"
                  onClick={() => selectConversation(c.phone)}
                  title={`${displayName(c)} (+${c.phone})`}
                  className="group shrink-0 flex flex-col items-center gap-1 cursor-pointer focus:outline-none"
                >
                  <span className="relative inline-flex items-center justify-center">
                    <WhatsAppAvatar
                      photoUrl={c.photo_url || null}
                      name={c.display_name || ""}
                      phone={c.phone}
                      title={`${displayName(c)} (+${c.phone})`}
                      className={`h-12 w-12 transition-transform group-hover:scale-105 ${
                        active
                          ? "ring-2 ring-[#25D366] ring-offset-2 ring-offset-[#F0F2F5] dark:ring-offset-[#111B21]"
                          : isNew
                          ? "ring-2 ring-[#25D366] ring-offset-2 ring-offset-[#F0F2F5] dark:ring-offset-[#111B21]"
                          : "ring-1 ring-[#D1D7DB] dark:ring-[#374248]"
                      }`}
                      fallbackClassName={
                        active
                          ? "bg-[#008069] text-white"
                          : isNew
                          ? "bg-[#25D366] text-white"
                          : "bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]"
                      }
                    />
                    {isNew && (
                      <span
                        className="absolute -top-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-[#25D366] border-2 border-[#F0F2F5] dark:border-[#111B21]"
                        aria-label="New message"
                      />
                    )}
                  </span>
                  <span
                    className={`text-[11px] leading-tight max-w-[64px] truncate ${
                      active || isNew
                        ? "font-bold text-[#008069] dark:text-[#25D366]"
                        : "font-medium text-[#54656F] dark:text-[#8696A0]"
                    }`}
                  >
                    {shortLabel}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* In compact mode (the 380px dropdown) the panes ALWAYS stack —
          list until a conversation is picked, then thread with Back — at
          every viewport width. The old `md:` escapes showed both panes
          side by side on a wide viewport, which crushes the thread to a
          ~40px sliver inside a 380px panel. Page mode keeps the two-pane
          layout exactly as it was. */}
      <div className={`flex-1 min-h-0 flex ${compact ? "flex-col" : "flex-col md:flex-row"}`}>
      {/* Conversations — in compact mode (the 380px dropdown) this pane
          MUST fill the panel height (flex-1 min-h-0) so the chat list
          scrolls inside it. It used to be shrink-0 with no height cap
          on desktop (md:max-h-none), so the list grew to fit every chat
          (~2,300px for 30 chats), never overflowed, and the mouse wheel
          scrolled the page behind the popup instead. */}
      <div
        className={`${compact ? "w-full flex-1 min-h-0" : "w-full md:w-76 shrink-0"} ${compact ? "" : "border-b md:border-b-0 md:border-r"} border-[#E9EDEF] dark:border-[#222E35] flex flex-col bg-white dark:bg-[#111B21] ${
          compact ? (mobileThread ? "hidden" : "flex") : "flex"
        }`}
      >
        <div className="px-4 py-2.5 bg-[#F0F2F5] dark:bg-[#202C33] border-b border-[#E9EDEF] dark:border-[#222E35] flex items-center justify-between gap-2 shrink-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-[#54656F] dark:text-[#AEBAC1]">
            Chats
          </span>
          <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-bold bg-[#25D366]/15 text-[#008069] dark:text-[#25D366]">
            {conversations.length}
          </span>
        </div>
        <div
          className={`overflow-y-auto flex-1 min-h-0 overscroll-contain ${
            compact ? "max-h-none" : "max-h-72 md:max-h-[560px]"
          }`}
        >
          {loading ? (
            <div className="p-4 text-sm text-[#667781] dark:text-[#8696A0]">
              Loading conversations…
            </div>
          ) : conversations.length === 0 ? (
            <div className="p-4 text-sm text-[#54656F] dark:text-[#AEBAC1]">
              <p className="font-semibold text-[#111B21] dark:text-[#E9EDEF]">
                No WhatsApp messages yet.
              </p>
              <p className="mt-1">
                When a customer messages the linked shop number, their chat
                appears here. If you already sent a test message and nothing
                shows, the agent may have been down when it was sent — send
                another message now that the agent is connected.
              </p>
            </div>
          ) : (
            conversations.map((c) => {
              const active = c.phone === selectedPhone;
              const isNew = isConversationNew(c);
              return (
                <button
                  key={c.phone}
                  type="button"
                  onClick={() => selectConversation(c.phone)}
                  className={`w-full text-left px-3 py-3 border-b border-[#F0F2F5] dark:border-[#222E35] hover:bg-[#F5F6F6] dark:hover:bg-[#202C33] flex items-start gap-3 transition-colors ${
                    active
                      ? "bg-[#F0F2F5] dark:bg-[#2A3942] border-l-4 border-l-[#25D366]"
                      : "border-l-4 border-l-transparent"
                  }`}
                >
                  <WhatsAppAvatar
                    photoUrl={c.photo_url || null}
                    name={c.display_name || ""}
                    phone={c.phone}
                    className="h-11 w-11"
                    fallbackClassName={
                      isNew || active
                        ? "bg-[#00A884] text-white"
                        : "bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]"
                    }
                  />
                  <span className="flex-1 min-w-0">
                    <span className="flex items-center justify-between gap-2">
                      <span
                        className={`text-sm truncate ${
                          isNew
                            ? "font-extrabold text-[#111B21] dark:text-[#E9EDEF]"
                            : "font-semibold text-[#111B21] dark:text-[#E9EDEF]"
                        }`}
                      >
                        {displayName(c)}
                      </span>
                      <span
                        className={`text-[11px] shrink-0 ${
                          isNew
                            ? "font-semibold text-[#00A884] dark:text-[#25D366]"
                            : "text-[#667781] dark:text-[#8696A0]"
                        }`}
                      >
                        {formatListTime(c.last_message_timestamp)}
                      </span>
                    </span>
                    <span className="flex items-center justify-between gap-2 mt-0.5">
                      <span
                        className={`text-xs truncate ${
                          isNew
                            ? "font-semibold text-[#111B21] dark:text-[#E9EDEF]"
                            : "text-[#667781] dark:text-[#8696A0]"
                        }`}
                      >
                        {c.last_direction === "outbound" ? "You: " : ""}
                        {snippetFor(c)}
                      </span>
                      {isNew && (
                        <span className="shrink-0 w-2 h-2 rounded-full bg-[#25D366]" aria-label="Unread" />
                      )}
                      {isNew && (
                        <span className="shrink-0 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-[#25D366] text-[#111B21]">
                          New
                        </span>
                      )}
                      {/* List-level delivery flag: a conversation whose
                          latest message is a failed outbound must not
                          look like a normal sent chat in the list. The
                          thread shows "✕ Failed" per bubble; this is the
                          list equivalent, driven by last_status from
                          GET /conversations. Inbound rows never carry
                          status "failed", so the outbound gate is enough. */}
                      {c.last_direction === "outbound" &&
                        c.last_status === "failed" && (
                          <span className="shrink-0 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-200">
                            ✕ Failed
                          </span>
                        )}
                    </span>
                    <span className="block text-[11px] text-[#8696A0] mt-0.5">
                      +{c.phone} · {c.message_count} message
                      {c.message_count === 1 ? "" : "s"}
                      {c.pinned_at ? " · 📌 Pinned" : ""}
                      {Number(c.archived) === 1 ? " · Archived" : ""}
                      {c.mute_end_time && Number(c.mute_end_time) * 1000 > Date.now()
                        ? " · 🔇 Muted"
                        : ""}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Thread — min-h-0 is load-bearing: without it the pane's automatic
          minimum height is its content height, so a long thread grew the
          pane to ~2,000px (measured live) and the message list never
          scrolled; the wheel scrolled the page behind the popup instead —
          the same bug the chat list had. */}
      <div
        className={`relative flex-1 min-h-0 flex flex-col min-w-0 bg-[#EFEAE2] dark:bg-[#0B141A] ${
          compact ? (mobileThread ? "flex" : "hidden") : "flex"
        }`}
      >
        {!selectedConv ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-sm text-[#54656F] dark:text-[#8696A0]">
            <div className="w-12 h-12 rounded-full bg-[#25D366]/15 flex items-center justify-center mb-3">
              <ChatBubbleLeftRightIcon className="w-6 h-6 text-[#008069] dark:text-[#25D366]" />
            </div>
            Select a conversation or tap a contact circle above to read &amp; reply.
          </div>
        ) : (
          <>
            <div className="px-4 py-2.5 bg-[#F0F2F5] dark:bg-[#202C33] border-b border-[#E9EDEF] dark:border-[#222E35] flex items-center gap-3 shrink-0">
              {compact && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileThread(false);
                    setExplicitPhone(null);
                  }}
                  aria-label="Back to conversations"
                  className="shrink-0 p-1.5 rounded-full text-[#54656F] dark:text-[#AEBAC1] hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
                >
                  <ArrowLeftIcon className="w-5 h-5" />
                </button>
              )}
              <WhatsAppAvatar
                photoUrl={selectedConv.photo_url || null}
                name={selectedConv.display_name || ""}
                phone={selectedConv.phone}
                className="h-9 w-9"
                fallbackClassName="bg-[#00A884] text-white"
              />
              <div className="min-w-0 flex-1">
                <div className="font-bold text-sm text-[#111B21] dark:text-[#E9EDEF] truncate">
                  {displayName(selectedConv)}
                </div>
                <div className="text-xs text-[#667781] dark:text-[#8696A0] truncate">
                  +{selectedConv.phone} · linked shop WhatsApp
                </div>
              </div>
              <span className="text-xs text-[#667781] dark:text-[#8696A0] shrink-0">
                {selectedConv.message_count} message
                {selectedConv.message_count === 1 ? "" : "s"}
              </span>
            </div>

            <div
              ref={threadScrollRef}
              data-testid="whatsapp-thread-scroll"
              onScroll={handleThreadScroll}
              className={`flex-1 overflow-y-auto min-h-0 overscroll-contain p-4 space-y-2 ${
                compact ? "max-h-none" : "max-h-[420px] md:max-h-[460px]"
              }`}
              style={{
                backgroundImage:
                  "radial-gradient(rgba(11, 20, 26, 0.045) 1px, transparent 0)",
                backgroundSize: "18px 18px",
                // Load-older position keeping is done manually in
                // handleLoadOlder; browser scroll anchoring would
                // double-adjust the prepend shift.
                overflowAnchor: "none",
              }}
            >
              {thread.length > 0 && (
                <div className="flex flex-col items-center gap-1 pb-1">
                  <button
                    type="button"
                    onClick={handleLoadOlder}
                    disabled={loadingOlder}
                    className="px-3 py-1.5 rounded-full text-xs font-semibold bg-white dark:bg-[#202C33] text-[#008069] dark:text-[#25D366] shadow-xs hover:bg-[#F0F2F5] dark:hover:bg-[#2A3942] disabled:opacity-50 cursor-pointer"
                  >
                    {loadingOlder
                      ? "Asking phone…"
                      : hasOlderStored
                        ? `Show older messages (${thread.length} of ${threadTotal} shown)`
                        : "Load older messages from phone"}
                  </button>
                  {olderNote && (
                    <span className="text-[11px] text-[#667781] dark:text-[#8696A0] text-center">
                      {olderNote}
                    </span>
                  )}
                </div>
              )}
              {threadLoading && thread.length === 0 ? (
                <div className="text-sm text-[#667781] dark:text-[#8696A0]">
                  Loading messages…
                </div>
              ) : thread.length === 0 ? (
                <div className="text-sm text-[#667781] dark:text-[#8696A0]">
                  No messages in this conversation.
                </div>
              ) : (
                thread.map((m) => {
                  const inbound = m.direction === "inbound";
                  const status = inbound ? null : messageStatusLabel(m.status);
                  return (
                    <div
                      key={m.id}
                      className={`flex ${inbound ? "justify-start" : "justify-end"}`}
                    >
                      <div
                        className={`max-w-[78%] rounded-xl px-3.5 py-2 text-sm shadow-xs ${
                          inbound
                            ? "bg-white dark:bg-[#202C33] text-[#111B21] dark:text-[#E9EDEF] rounded-tl-none"
                            : "bg-[#D9FDD3] dark:bg-[#005C4B] text-[#111B21] dark:text-[#E9EDEF] rounded-tr-none"
                        }`}
                      >
                        {m.deleted_at ? (
                          <div className="italic text-[#667781] dark:text-[#8696A0]">
                            🚫 This message was deleted
                          </div>
                        ) : m.media_path ? (
                          <WhatsAppMedia message={m} onMediaLoad={handleMediaLoad} />
                        ) : (
                          <>
                            {m.message_type && m.message_type !== "text" && (
                              <div
                                className={`text-[11px] font-bold uppercase tracking-wide mb-1 ${
                                  inbound
                                    ? "text-[#008069] dark:text-[#25D366]"
                                    : "text-[#008069] dark:text-[#A6F4C5]"
                                }`}
                              >
                                {m.message_type}
                              </div>
                            )}
                            <div className="whitespace-pre-wrap break-words leading-relaxed">
                              {m.body || snippetFor({ last_body: null, last_message_type: m.message_type })}
                            </div>
                          </>
                        )}
                        {!m.deleted_at && m.media_path && m.body ? (
                          <div className="whitespace-pre-wrap break-words leading-relaxed mt-1">
                            {m.body}
                          </div>
                        ) : null}
                        {m.reaction ? (
                          <div className="mt-1 text-sm" aria-label="Reaction">
                            {m.reaction}
                          </div>
                        ) : null}
                        <div
                          className={`text-[11px] mt-1 flex items-center gap-1.5 ${
                            inbound ? "justify-start" : "justify-end"
                          } text-[#667781] dark:text-[#8696A0]`}
                        >
                          <span>{formatMessageTime(m.message_timestamp)}</span>
                          {m.edited_at && !m.deleted_at ? <span>· edited</span> : null}
                          {status?.label && (
                            <span className={statusToneClass(status.tone)}>
                              {status.label}
                            </span>
                          )}
                        </div>
                        {!inbound && m.status === "failed" && m.error && (
                          <div className="mt-1 text-[11px] text-rose-600 dark:text-rose-300 break-words">
                            {m.error}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="px-3 py-2.5 border-t border-[#E9EDEF] dark:border-[#222E35] bg-[#F0F2F5] dark:bg-[#202C33] shrink-0">
              {canReply ? (
                <div className="flex items-end gap-2">
                  <textarea
                    value={reply}
                    onChange={(e) => setReply(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        handleSend();
                      }
                    }}
                    rows={1}
                    placeholder={`Message +${selectedConv.phone}…`}
                    disabled={sending}
                    className="flex-1 resize-none rounded-2xl border border-[#D1D7DB] dark:border-[#2A3942] bg-white dark:bg-[#2A3942] px-4 py-2.5 text-sm text-[#111B21] dark:text-[#E9EDEF] placeholder-[#667781] dark:placeholder-[#8696A0] focus:outline-none focus:ring-2 focus:ring-[#25D366]"
                  />
                  <button
                    type="button"
                    onClick={handleSend}
                    disabled={sending || !reply.trim()}
                    className="h-10 px-4 rounded-full text-sm font-semibold flex items-center gap-1.5 bg-[#00A884] text-white hover:bg-[#008069] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer shadow-xs transition-colors"
                  >
                    <PaperAirplaneIcon className="w-4 h-4" />
                    <span>{sending ? "Sending…" : "Send"}</span>
                  </button>
                </div>
              ) : (
                <p className="text-xs text-[#667781] dark:text-[#8696A0]">
                  You can read messages but not reply — replying needs the
                  whatsapp.manage permission.
                </p>
              )}
            </div>
          </>
        )}
      </div>
      </div>
      {/* Drag-and-drop document sharing modals — portalled to
          document.body at z-[120] by the components themselves, so they
          are never clipped by the thread's overflow containers. The
          confirmation modal is mandatory: a drop never sends silently. */}
      {pickerOpen && dropDoc && (
        <WhatsAppContactPicker
          onSelect={(contact) => {
            setPickerOpen(false);
            setDropDoc(null);
            // Open the picked contact's thread so the sent document
            // appears there once the send succeeds.
            selectConversation(contact.phone);
            setConfirmTarget({ doc: dropDoc, recipient: contact });
          }}
          onClose={() => {
            setPickerOpen(false);
            setDropDoc(null);
          }}
        />
      )}
      {confirmTarget && (
        <WhatsAppDocumentSendConfirm
          document={confirmTarget.doc}
          recipient={confirmTarget.recipient}
          sending={documentSending}
          onSendingChange={setDocumentSending}
          onClose={() => setConfirmTarget(null)}
          onSent={() => {
            // Success: refresh the list + thread so the sent document
            // appears in the thread at once (the modal itself stays open
            // on its success state until Done is tapped). List first: a
            // manually entered number only becomes a conversation once
            // the server records the sent message + contact. Then land
            // on the sent document: it is the last message, and the
            // length-growth rule alone misses it when the thread was
            // sitting at the top (nearBottom false) — share a document,
            // open the chat, it must show the document (Malik,
            // 2026-12-11).
            (async () => {
              await fetchConversations({ silent: true });
              await fetchThread(confirmTarget.recipient.phone);
              const el = threadScrollRef.current;
              if (el && el.offsetParent !== null && el.clientHeight > 0) {
                nearBottomRef.current = true;
                scrollThreadToBottom("auto");
                requestAnimationFrame(() => scrollThreadToBottom("auto"));
                setTimeout(() => scrollThreadToBottom("auto"), 350);
              } else {
                // Thread not on screen yet — arm the jump for when it
                // is opened.
                justOpenedRef.current = true;
              }
            })();
          }}
        />
      )}
    </div>
  );
}

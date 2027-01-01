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
import { IconMessages as ChatBubbleLeftRightIcon, IconSend as PaperAirplaneIcon, IconRefresh as ArrowPathIcon, IconArrowLeft as ArrowLeftIcon, IconX as XMarkIcon } from "@tabler/icons-react";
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
import { startVisibilityPoll } from "@/utils/visibilityPoll.js";
import WhatsAppDocumentSendConfirm from "./WhatsAppDocumentSendConfirm.jsx";
import {
  AttachMenu, ChatHeaderMenu, ChatRowMenu, ComposeMenu, ConfirmModal,
  ContactChecklist, ContactModal, DISAPPEARING_OPTIONS, EmojiRow,
  LocationModal, MessageMenu, PollModal, WaModal, fileToBase64,
  isFromMe, providerIdOf, waAction, waErrorMessage, waInputCls,
  waLabelCls, waPrimaryBtnCls,
} from "./WhatsAppActionMenus.jsx";
import WhatsAppContactPicker from "./WhatsAppContactPicker.jsx";
import { WaGroupedRow, WaIcon, WaMenuDivider, WaMenuItem, WaNavScreen, WaPullIndicator, WaSwitch, useWaPullRefresh, waMenuCls } from "./WhatsAppIos.jsx";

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

// iOS ticks: one grey check sent, two grey delivered, two blue read.
function WaTicks({ status, className = "w-[18px] h-[11px]" }) {
  const s = String(status || "");
  if (s === "failed") return <WaIcon name="close" className="w-3.5 h-3.5 text-rose-500" />;
  const color = s === "read" ? "#53BDEB" : "#8696A0";
  const double = s === "read" || s === "delivered";
  return (
    <svg viewBox="0 0 18 11" className={className} aria-hidden="true" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1 6.5 4.2 9.5 10 1.5" />
      {double && <path d="M7 6.5 10.2 9.5 16 1.5" />}
    </svg>
  );
}
function dayLabel(ts) {
  const d = new Date(Number(ts) * 1000); const now = new Date();
  const same = (a,b) => a.getFullYear()===b.getFullYear() && a.getMonth()===b.getMonth() && a.getDate()===b.getDate();
  if (same(d, now)) return "Today";
  const y = new Date(now); y.setDate(now.getDate()-1);
  if (same(d, y)) return "Yesterday";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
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
  const [automationPausing, setAutomationPausing] = useState(false);
  const isAutomationPaused = (conv) => Number(conv?.automation_paused || 0) === 1;
  const handleToggleAutomationPause = async () => {
    if (!selectedPhone || automationPausing) return;
    const current = conversations.find((c) => c.phone === selectedPhone);
    const nextPaused = !isAutomationPaused(current);
    setAutomationPausing(true);
    try {
      const { data } = await axios.post(`/api/whatsapp/conversations/${encodeURIComponent(selectedPhone)}/automation-pause`, { paused: nextPaused });
      const paused = data?.automation_paused ?? nextPaused;
      setConversations((rows) => rows.map((c) =>
        c.phone === selectedPhone ? { ...c, automation_paused: paused ? 1 : 0 } : c));
      toast.success(paused
        ? "Automation paused — staff replies only for this chat."
        : "Automation resumed for this chat.");
    } catch {
      toast.error("Could not change the automation pause.");
    } finally {
      setAutomationPausing(false);
    }
  };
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
  // Mobile navigation stack feel: list -> thread pushes in, Back /
  // edge swipe pops; contact info pushes over the thread.
  const [navDirection, setNavDirection] = useState("push");
  const composerRef = useRef(null);
  const fetchConversationsRef = useRef(null);
  const pullRefresh = useWaPullRefresh(async () => {
    await fetchConversationsRef.current?.({ silent: true });
  });
  const popToList = () => {
    setNavDirection("pop");
    setMobileThread(false);
    setExplicitPhone(null);
  };
  // Contact details (Malik 2026-12-18, WhatsApp-mobile style): tapping a
  // user in the top strip, or the avatar/name in the chat header, opens
  // that contact's details panel over the inbox.
  const [contactDetailPhone, setContactDetailPhone] = useState(null);
  const [chatSearch, setChatSearch] = useState("");
  const [chatFilter, setChatFilter] = useState("all");
  // Full-features state (2026-12-18): message menu / reply-quote / edit /
  // forward, attach + emoji + voice note, header + row + compose menus,
  // feature modals, in-chat search, global search, group info.
  const [msgMenuId, setMsgMenuId] = useState(null);
  const [replyTo, setReplyTo] = useState(null);
  const [editing, setEditing] = useState(null); // {id, text}
  const [forwardMsg, setForwardMsg] = useState(null);
  const [forwardTo, setForwardTo] = useState([]);
  const [attachOpen, setAttachOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [viewOnce, setViewOnce] = useState(false);
  const [featureModal, setFeatureModal] = useState(null); // poll|location|contact|new-chat|new-group|join-group|broadcast|status|starred
  const [modalBusy, setModalBusy] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  // iPhone Chats header: "…" menu (archived/starred/refresh), filter-row
  // "+" compose menu, and the camera = photo/video status upload.
  const [chatsMenuOpen, setChatsMenuOpen] = useState(false);
  const [filterComposeOpen, setFilterComposeOpen] = useState(false);
  const [filterComposePos, setFilterComposePos] = useState(null); // fixed anchor (chip row scrolls/clips)
  const [statusMediaFile, setStatusMediaFile] = useState(null);
  const [statusMediaCaption, setStatusMediaCaption] = useState("");
  const statusCameraRef = useRef(null);
  const [rowMenuPhone, setRowMenuPhone] = useState(null);
  const [confirmAction, setConfirmAction] = useState(null); // {title,body,label,run}
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearch, setThreadSearch] = useState("");
  const [globalResults, setGlobalResults] = useState(null);
  const [starredMessages, setStarredMessages] = useState(null);
  const [groupMeta, setGroupMeta] = useState(null);
  const [groupMetaError, setGroupMetaError] = useState("");
  const [recording, setRecording] = useState(false);
  const [composeForm, setComposeForm] = useState({ phone: "", subject: "", participants: [], text: "", code: "", recipients: [] });
  const [infoForm, setInfoForm] = useState({ subject: "", addPhone: "" });
  const recorderRef = useRef(null);
  const recordChunksRef = useRef([]);
  const fileInputRef = useRef(null);
  const fileKindRef = useRef("document");
  const presenceAtRef = useRef(0);
  const longPressRef = useRef(null);
  const rowLongPressRef = useRef(null);
  // iOS swipe actions: chat row swipes left (Archive/Mute/Pin), bubble
  // swipes right to reply. Pointer events cover touch + mouse drag.
  const [swipeRow, setSwipeRow] = useState(null); // {phone, dx}
  const [swipeMsg, setSwipeMsg] = useState(null); // {id, dx}
  const swipeStartRef = useRef(null);
  const canRecordVoice =
    typeof window !== "undefined" &&
    typeof window.MediaRecorder !== "undefined" &&
    Boolean(navigator?.mediaDevices?.getUserMedia);

  // Global message search (GET /api/whatsapp/search?q=), debounced.
  useEffect(() => {
    const q = chatSearch.trim();
    if (q.length < 2) { setGlobalResults(null); return undefined; }
    const t = setTimeout(async () => {
      try {
        const { data } = await axios.get("/api/whatsapp/search", { params: { q } });
        setGlobalResults(data?.data || data?.results || []);
      } catch { setGlobalResults([]); }
    }, 350);
    return () => clearTimeout(t);
  }, [chatSearch]);

  // Calls tab's black + / Call circle: "whatsapp-open-chats-compose"
  // opens this compose menu, "whatsapp-open-chats" just shows the list.
  // On the full page the inbox is unmounted while Calls shows, so the
  // Calls tab also leaves a pending timestamp we honour on mount (the
  // parent page/popup switches to the Chats tab on the same event).
  useEffect(() => {
    const showList = () => { setMobileThread(false); setChatFilter("all"); };
    const openCompose = () => { showList(); if (canReply) setComposeOpen(true); };
    try {
      const pendingAt = Number(window.__karobarWhatsAppComposeAt || 0);
      if (pendingAt && Date.now() - pendingAt < 10000 && (canReply || !permsLoading)) {
        window.__karobarWhatsAppComposeAt = 0;
        openCompose();
      }
    } catch { /* no window flag */ }
    window.addEventListener("whatsapp-open-chats-compose", openCompose);
    window.addEventListener("whatsapp-open-chats", showList);
    return () => {
      window.removeEventListener("whatsapp-open-chats-compose", openCompose);
      window.removeEventListener("whatsapp-open-chats", showList);
    };
  }, [canReply, permsLoading]);

  // Group participants/metadata for the info sheet.
  useEffect(() => {
    setGroupMeta(null); setGroupMetaError("");
    const conv = conversationsRef.current.find((c) => c.phone === contactDetailPhone);
    if (!contactDetailPhone || !conv?.is_group) return undefined;
    let cancelled = false;
    waAction("group-metadata", { phone: conv.phone, ...(conv.remote_jid ? { jid: conv.remote_jid } : {}) })
      .then((data) => { if (!cancelled) setGroupMeta(data?.data || data || {}); })
      .catch((err) => { if (!cancelled) setGroupMetaError(waErrorMessage(err, "Could not load group info.")); });
    return () => { cancelled = true; };
  }, [contactDetailPhone]);
  const contactDetail =
    conversations.find((c) => c.phone === contactDetailPhone) || null;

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

  // Per-row "New": the server's per-chat unread_count ONLY (2026-12-12
  // resurrects-again audit). The old second source — session newIds,
  // seeded from last_message_id changes — re-badged read chats after a
  // reload whenever delivery changed a chat's latest message id (e.g.
  // revived stuck events landing), even with unread_count 0 and the
  // read watermark stamped. One pill, one source: server truth, same
  // rows as the Topbar badge. newIds still drives toasts/sound only.
  const isConversationNew = useCallback((c) => {
    if (!c) return false;
    return Number(c.unread_count || 0) > 0;
  }, []);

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

  // NOTE: doAction/runAction/chatActionFor live BELOW fetchConversations
  // and fetchThreadRef on purpose. Their useCallback dependency arrays
  // are evaluated during render, so referencing fetchConversations
  // before its const declaration threw "Cannot access
  // 'fetchConversations' before initialization" and blanked the whole
  // WhatsApp page/popup (Malik, 2026-12-18). Keep them here.
  // Every full-feature control goes through POST /api/whatsapp/action
  // with the open chat's phone/jid unless the payload says otherwise.
  const doAction = useCallback(async (action, payload = {}, { conv = null, success = "", refreshThread = true } = {}) => {
    const target = conv || conversationsRef.current.find((c) => c.phone === selectedPhoneRef.current) || null;
    const data = await waAction(action, {
      ...(target ? { phone: target.phone, ...(target.remote_jid ? { jid: target.remote_jid } : {}) } : {}),
      ...payload,
    });
    if (success) toast.success(success);
    if (refreshThread && selectedPhoneRef.current) fetchThreadRef.current(selectedPhoneRef.current);
    fetchConversations({ silent: true });
    return data;
  }, [fetchConversations]);

  const runAction = useCallback(async (action, payload, opts = {}) => {
    try {
      return await doAction(action, payload, opts);
    } catch (err) {
      toast.error(waErrorMessage(err, opts.error || "WhatsApp action failed."));
      return null;
    }
  }, [doAction]);

  const lastMessagesPayload = useCallback((conv) => {
    if (conv && conv.phone === selectedPhoneRef.current && thread.length) {
      return thread.slice(-5).map((m) => ({
        provider_id: providerIdOf(m), from_me: isFromMe(m),
        timestamp: Number(m.message_timestamp || 0),
      }));
    }
    return conv?.last_message_id
      ? [{ provider_id: conv.last_message_id, from_me: conv.last_direction === "outbound", timestamp: Number(conv.last_message_timestamp || 0) }]
      : [];
  }, [thread]);

  const chatActionFor = useCallback((conv, action, payload, success) =>
    runAction(action, payload, { conv, success, refreshThread: false }), [runAction]);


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

  fetchConversationsRef.current = fetchConversations;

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
      if (openThread) setNavDirection("push");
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
    // Perf Batch 2: pause while hidden (background tab / minimized);
    // refresh at once on return. New-message alerts still arrive via
    // the Topbar hook's hidden heartbeat.
    const stopPoll = startVisibilityPoll(() => {
      fetchConversations({ silent: true });
      if (selectedPhone) fetchThread(selectedPhone);
    }, 10000);
    const onRefresh = () => {
      fetchConversations({ silent: true });
      if (selectedPhone) fetchThread(selectedPhone);
    };
    window.addEventListener("whatsapp-inbox-refresh", onRefresh);
    return () => {
      stopPoll();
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
      await doAction("send-text", {
        text,
        ...(replyTo ? { reply_to: { provider_id: providerIdOf(replyTo), body: replyTo.body || "", from_me: isFromMe(replyTo) } } : {}),
      }, { refreshThread: false });
      toast.success("Reply sent on WhatsApp.");
      setReply("");
      setReplyTo(null);
      setEmojiOpen(false);
      if (composerRef.current) {
        composerRef.current.style.height = "auto";
        composerRef.current.focus();
      }
    } catch (err) {
      toast.error(waErrorMessage(err, "Reply could not be sent."));
    } finally {
      setSending(false);
      await fetchThread(selectedPhone);
      nearBottomRef.current = true;
      scrollThreadToBottom("auto");
      requestAnimationFrame(() => scrollThreadToBottom("auto"));
      fetchConversations({ silent: true });
    }
  };

  // Typing presence, throttled to one composing ping per 3s.
  const handleReplyChange = (value) => {
    setReply(value);
    const now = Date.now();
    if (value && selectedPhone && now - presenceAtRef.current > 3000) {
      presenceAtRef.current = now;
      waAction("presence", { phone: selectedPhone, type: "composing" }).catch(() => {});
    }
  };

  // Attach-menu file picks -> send-media (base64). Kind comes from the
  // menu entry; photo/video splits on the file's mime type.
  const pickFile = (kind) => {
    fileKindRef.current = kind;
    setAttachOpen(false);
    const input = fileInputRef.current;
    if (!input) return;
    input.accept =
      kind === "photo-video" ? "image/*,video/*" :
      kind === "audio" ? "audio/*" :
      kind === "sticker" ? "image/*" :
      kind === "gif" ? "video/*,image/gif" : "*/*";
    input.value = "";
    input.click();
  };
  const handleFilePicked = async (e) => {
    const file = e.target.files?.[0];
    if (!file || !selectedPhone) return;
    const picked = fileKindRef.current;
    const kind =
      picked === "photo-video" ? (file.type.startsWith("video/") ? "video" : "image") :
      picked === "gif" ? "gif" : picked;
    setModalBusy(true);
    try {
      const base64 = await fileToBase64(file);
      await doAction("send-media", {
        kind, base64, mime: file.type || "application/octet-stream",
        filename: file.name, caption: reply.trim(),
        ...((kind === "image" || kind === "video") && viewOnce ? { view_once: true } : {}),
      }, { success: "Sent on WhatsApp." });
      setReply("");
      setViewOnce(false);
    } catch (err) {
      toast.error(waErrorMessage(err, "Could not send that file."));
    } finally { setModalBusy(false); }
  };

  // Voice note: MediaRecorder -> send-media ptt (hidden when unsupported).
  const toggleRecording = async () => {
    if (recording) { recorderRef.current?.stop(); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new window.MediaRecorder(stream);
      recordChunksRef.current = [];
      recorder.ondataavailable = (ev) => { if (ev.data?.size) recordChunksRef.current.push(ev.data); };
      recorder.onstop = async () => {
        setRecording(false);
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(recordChunksRef.current, { type: recorder.mimeType || "audio/webm" });
        if (!blob.size) return;
        try {
          const base64 = await fileToBase64(blob);
          await doAction("send-media", {
            kind: "ptt", base64, mime: blob.type, filename: "voice-note.ogg",
          }, { success: "Voice note sent." });
        } catch (err) {
          toast.error(waErrorMessage(err, "Could not send the voice note."));
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch {
      toast.error("Microphone is not available on this device.");
    }
  };

  const downloadMedia = async (m) => {
    try {
      const { data } = await axios.get(`/api/whatsapp/media/${m.id}`, { responseType: "blob" });
      const url = URL.createObjectURL(data);
      const a = document.createElement("a");
      a.href = url;
      a.download = m.media_filename || m.filename || `whatsapp-media-${m.id}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(waErrorMessage(err, "Could not download that media."));
    }
  };

  const loadStarred = async () => {
    setStarredMessages(null);
    try {
      const { data } = await axios.get("/api/whatsapp/messages", { params: { starred: 1, per_page: 100 } });
      const rows = (data?.data || []).filter((m) => m.starred);
      setStarredMessages(rows.length || data?.data?.length ? rows : thread.filter((m) => m.starred));
    } catch {
      setStarredMessages(thread.filter((m) => m.starred));
    }
  };

  // iPhone filter row: All / Unread / Favorites (pinned chats — the
  // real favorite source) / Groups (is_group); Archived lives in the
  // "…" menu. Search text applies on top of every filter.
  const visibleConversations = conversations.filter((c) => {
    if (chatFilter === "archived" ? Number(c.archived) !== 1 : Number(c.archived) === 1) return false;
    if (chatFilter === "unread" && !isConversationNew(c)) return false;
    if (chatFilter === "favorites" && !c.pinned_at) return false;
    if (chatFilter === "groups" && !(Number(c.is_group) === 1 || c.is_group === true)) return false;
    const q = chatSearch.trim().toLowerCase(); if (!q) return true;
    return displayName(c).toLowerCase().includes(q) || c.phone.includes(q) || snippetFor(c).toLowerCase().includes(q);
  });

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
      className={`wa-ios relative bg-white dark:bg-black overflow-hidden flex flex-col ${
        "min-h-0 h-full"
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
        data-testid="whatsapp-chat-list-pane"
        className={`${compact ? "w-full flex-1 min-h-0" : "w-full md:w-[340px] shrink-0"} ${compact ? "" : "border-b md:border-b-0 md:border-r"} border-[rgba(60,60,67,.12)] dark:border-[rgba(84,84,88,.35)] flex flex-col bg-white dark:bg-black ${
          compact ? (mobileThread ? "hidden" : `flex ${navDirection === "pop" ? "wa-nav-pop" : ""}`) : "flex"
        }`}
      >
        <div className="px-4 pt-2 pb-2 shrink-0 bg-white dark:bg-black">
          {/* iPhone nav row above the large title: grey "…" and camera
              circles, black "+" compose circle. All real: "…" =
              archived/starred/refresh, camera = photo/video status,
              "+" = new chat/group/broadcast/status menu. */}
          <div className="relative flex items-center justify-end gap-2">
            <span className="relative">
              <button type="button" aria-label="Chats options" title="Chats options" aria-haspopup="menu" aria-expanded={chatsMenuOpen}
                onClick={() => { setChatsMenuOpen((v) => !v); setComposeOpen(false); setFilterComposeOpen(false); }}
                className="h-[34px] w-[34px] rounded-full bg-[rgba(120,120,128,.12)] dark:bg-[rgba(120,120,128,.24)] text-[#111B21] dark:text-white inline-flex items-center justify-center cursor-pointer"><WaIcon name="more" className="w-[20px] h-[20px]" /></button>
              {chatsMenuOpen && (
                <>
                  <button type="button" aria-label="Close Chats options" onClick={() => setChatsMenuOpen(false)}
                    className="fixed inset-0 z-40 cursor-default" />
                  <div role="menu" aria-label="Chats options" className={`${waMenuCls} right-0 top-full z-50 mt-1`}>
                    <WaMenuItem label="Archived chats" icon="archive" hint={chatFilter === "archived" ? "✓" : undefined}
                      onClick={() => { setChatsMenuOpen(false); setChatFilter("archived"); }} />
                    <WaMenuItem label="Starred messages" icon="star"
                      onClick={() => { setChatsMenuOpen(false); setFeatureModal("starred"); loadStarred(); }} />
                    <WaMenuDivider />
                    <WaMenuItem label="Refresh chats" icon="disappearing"
                      onClick={() => { setChatsMenuOpen(false); fetchConversations({ silent: true }); }} />
                  </div>
                </>
              )}
            </span>
            {canReply && (
              <button type="button" aria-label="Post photo or video status" title="Photo or video status"
                onClick={() => statusCameraRef.current?.click()}
                className="h-[34px] w-[34px] rounded-full bg-[rgba(120,120,128,.12)] dark:bg-[rgba(120,120,128,.24)] text-[#111B21] dark:text-white inline-flex items-center justify-center cursor-pointer"><WaIcon name="camera" className="w-[20px] h-[20px]" /></button>
            )}
            {canReply && (
              <span className="relative">
                <button type="button" aria-label="New chat, group, broadcast or status" title="New" aria-haspopup="menu" aria-expanded={composeOpen}
                  onClick={() => { setComposeOpen((v) => !v); setChatsMenuOpen(false); setFilterComposeOpen(false); }}
                  className="h-[34px] w-[34px] rounded-full bg-black dark:bg-white text-white dark:text-black inline-flex items-center justify-center cursor-pointer"><WaIcon name="plus" className="w-[20px] h-[20px]" /></button>
                {composeOpen && (
                  <ComposeMenu onClose={() => setComposeOpen(false)}
                    onPick={(kind) => { setComposeOpen(false); setFeatureModal(kind); if (kind === "starred") loadStarred(); }} />
                )}
              </span>
            )}
            <input ref={statusCameraRef} type="file" accept="image/*,video/*" className="hidden" aria-hidden="true" tabIndex={-1}
              onChange={(e) => { const f = e.target.files?.[0]; if (f) { setStatusMediaFile(f); setStatusMediaCaption(""); setFeatureModal("status-media"); } e.target.value = ""; }} />
          </div>
          <h2 className="mt-1 text-[34px] leading-10 font-bold tracking-tight text-[#111B21] dark:text-white">Chats</h2>
          <div className="relative mt-1.5">
            <WaIcon name="search" className="absolute left-3.5 top-1/2 -translate-y-1/2 w-[17px] h-[17px] text-[#8E8E93] pointer-events-none" />
            <input value={chatSearch} onChange={(e)=>setChatSearch(e.target.value)} placeholder="Search" aria-label="Search chats"
              className="wa-search w-full h-[38px] rounded-full pl-10 pr-4 text-[16px] outline-none" />
          </div>
          <div className="mt-2.5 flex items-center gap-2 wa-no-scrollbar overflow-x-auto pb-0.5">
            {[["all","All"],["unread","Unread"],["favorites","Favorites"],["groups","Groups"]].map(([id,label])=>(
              <button key={id} type="button" onClick={()=>setChatFilter(id)} aria-pressed={chatFilter===id}
                className={`wa-chip h-8 shrink-0 px-3.5 rounded-full text-[15px] font-medium cursor-pointer ${chatFilter===id?"wa-chip-active":""}`}>{label}</button>
            ))}
            {canReply && (
              <span className="shrink-0">
                <button type="button" aria-label="Create new chat, group, broadcast or status" title="Create" aria-haspopup="menu" aria-expanded={filterComposeOpen}
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setFilterComposePos({ left: r.right, top: r.bottom });
                    setFilterComposeOpen((v) => !v); setComposeOpen(false); setChatsMenuOpen(false);
                  }}
                  className="wa-chip h-8 w-8 rounded-full inline-flex items-center justify-center cursor-pointer"><WaIcon name="plus" className="w-[17px] h-[17px]" /></button>
                {filterComposeOpen && filterComposePos && (
                  <span className="fixed z-50" style={{ left: filterComposePos.left, top: filterComposePos.top }}>
                    <ComposeMenu onClose={() => setFilterComposeOpen(false)}
                      onPick={(kind) => { setFilterComposeOpen(false); setFeatureModal(kind); if (kind === "starred") loadStarred(); }} />
                  </span>
                )}
              </span>
            )}
            {chatFilter === "archived" && (
              <button type="button" onClick={()=>setChatFilter("all")} aria-pressed="true" title="Back to all chats"
                className="wa-chip wa-chip-active h-8 shrink-0 px-3.5 rounded-full text-[15px] font-medium cursor-pointer">Archived ×</button>
            )}
          </div>
          {globalResults && (
            <div data-testid="whatsapp-global-search" className="mt-2 max-h-56 overflow-y-auto rounded-[10px] bg-[#F2F2F7] dark:bg-[#1C1C1E]">
              <p className="px-3 pt-2 text-[12px] font-semibold uppercase tracking-wide text-[#8E8E93]">Messages</p>
              {globalResults.length === 0 ? (
                <p className="px-3 pb-2.5 text-[14px] text-[#8E8E93]">No messages match “{chatSearch.trim()}”.</p>
              ) : globalResults.map((r, i) => (
                <button key={r.id ?? i} type="button"
                  onClick={() => { if (r.phone) selectConversation(String(r.phone)); setChatSearch(""); }}
                  className="w-full text-left px-3 py-2 hover:bg-[rgba(120,120,128,.12)] cursor-pointer">
                  <span className="block truncate text-[14px] font-medium text-[#111B21] dark:text-white">{r.display_name || (r.phone ? `+${r.phone}` : "Chat")}</span>
                  <span className="block truncate text-[13px] text-[#667781] dark:text-[#8696A0]">{r.body || r.snippet || ""}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div
          data-testid="whatsapp-chat-list-scroll"
          {...pullRefresh.handlers}
          className={`overflow-y-auto flex-1 min-h-0 overscroll-contain ${
            compact ? "max-h-none" : "max-h-72 md:max-h-[560px]"
          }`}
        >
          <WaPullIndicator pull={pullRefresh.pull} refreshing={pullRefresh.refreshing} />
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
          ) : visibleConversations.length === 0 ? (
            <div className="p-4 text-sm text-[#54656F] dark:text-[#AEBAC1]">
              <p className="font-semibold text-[#111B21] dark:text-[#E9EDEF]">
                {chatSearch.trim() ? "No chats match your search."
                  : chatFilter === "unread" ? "No unread chats."
                  : chatFilter === "favorites" ? "No favorite chats yet."
                  : chatFilter === "groups" ? "No group chats yet."
                  : chatFilter === "archived" ? "No archived chats."
                  : "No chats here."}
              </p>
              {chatFilter === "favorites" && !chatSearch.trim() ? (
                <p className="mt-1">Pin a chat (swipe it left, or right-click it) and it will show under Favorites.</p>
              ) : null}
            </div>
          ) : (
            visibleConversations.map((c) => {
              const active = c.phone === selectedPhone;
              const isNew = isConversationNew(c);
              return (
                <div key={c.phone} data-testid="whatsapp-chat-row" className="relative overflow-hidden">
                  {canReply && (
                    <div className="absolute inset-y-0 right-0 flex items-stretch" aria-hidden={swipeRow?.phone !== c.phone}>
                      {[["pin", c.pinned_at ? "Unpin" : "Pin", "#FF9500", () => chatActionFor(c, "chat-pin", { pin: !c.pinned_at }, c.pinned_at ? "Chat unpinned." : "Chat pinned.")],
                        ["mute", "Mute", "#8E8E93", () => chatActionFor(c, "chat-mute", { mute_until_ms: Date.now() + 8 * 3600 * 1000 }, "Muted for 8 hours.")],
                        ["archive", Number(c.archived) === 1 ? "Unarchive" : "Archive", "#25D366", () => chatActionFor(c, "chat-archive", { archive: Number(c.archived) !== 1, last_messages: lastMessagesPayload(c) }, Number(c.archived) === 1 ? "Chat unarchived." : "Chat archived.")]].map(([icon, label, color, run]) => (
                        <button key={label} type="button" aria-label={`${label} ${displayName(c)}`} tabIndex={swipeRow?.phone === c.phone ? 0 : -1}
                          onClick={() => { setSwipeRow(null); run(); }}
                          className="w-[74px] flex flex-col items-center justify-center gap-1 text-white cursor-pointer" style={{ background: color }}>
                          <WaIcon name={icon} className="w-[22px] h-[22px]" />
                          <span className="text-[12px] leading-4">{label}</span>
                        </button>
                      ))}
                    </div>
                  )}
                <div className={`group/row relative flex items-center gap-3 pl-4 pr-3 bg-white dark:bg-black hover:bg-[#F2F2F7] dark:hover:bg-[#1C1C1E] ${active ? "bg-[#F2F2F7] dark:bg-[#1C1C1E]" : ""}`}
                  style={{ transform: swipeRow?.phone === c.phone ? `translateX(${swipeRow.dx}px)` : undefined, transition: swipeStartRef.current ? "none" : "transform .22s ease", touchAction: "pan-y" }}
                  onPointerDown={(e) => { if (canReply) { swipeStartRef.current = { kind: "row", phone: c.phone, x: e.clientX, dx: swipeRow?.phone === c.phone ? swipeRow.dx : 0 }; clearTimeout(rowLongPressRef.current); rowLongPressRef.current = setTimeout(() => setRowMenuPhone(c.phone), 500); } }}
                  onPointerMove={(e) => { const st = swipeStartRef.current; if (st?.kind === "row" && st.phone === c.phone) { if (Math.abs(e.clientX - st.x) > 10) clearTimeout(rowLongPressRef.current); setSwipeRow({ phone: c.phone, dx: Math.max(-222, Math.min(0, st.dx + e.clientX - st.x)) }); } }}
                  onPointerUp={() => { clearTimeout(rowLongPressRef.current); const st = swipeStartRef.current; swipeStartRef.current = null; if (st?.kind === "row") setSwipeRow((v) => (v && v.dx < -60 ? { phone: c.phone, dx: -222 } : null)); }}
                  onPointerCancel={() => { clearTimeout(rowLongPressRef.current); swipeStartRef.current = null; setSwipeRow(null); }}
                  onContextMenu={(e) => { if (canReply) { e.preventDefault(); setRowMenuPhone(c.phone); } }}>
                  <button type="button" onClick={()=>setContactDetailPhone(c.phone)} title={`View contact details for ${displayName(c)}`} aria-label={`View contact details for ${displayName(c)}`} className="shrink-0 cursor-pointer rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-[#25D366]">
                    <WhatsAppAvatar photoUrl={c.photo_url || null} name={c.display_name || ""} phone={c.phone} className="h-[49px] w-[49px] text-[17px]" fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
                  </button>
                  <button type="button" onClick={() => selectConversation(c.phone)} className="flex-1 min-w-0 text-left py-2.5 border-b border-[rgba(60,60,67,.12)] dark:border-[rgba(84,84,88,.35)] cursor-pointer">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="text-[17px] leading-[22px] font-semibold tracking-[-0.2px] truncate text-[#111B21] dark:text-white">{displayName(c)}</span>
                      <span className={`text-[12px] shrink-0 ${isNew ? "text-[#25D366] font-medium" : "text-[#8E8E93]"}`}>{formatListTime(c.last_message_timestamp)}</span>
                    </span>
                    <span className="flex items-center justify-between gap-2 mt-0.5">
                      <span className={`flex items-center gap-1 text-[15px] leading-5 truncate ${isNew ? "text-[#111B21] dark:text-white" : "text-[#667781] dark:text-[#8696A0]"}`}>
                        {c.last_direction === "outbound" && <WaTicks status={c.last_status} className="w-[18px] h-[11px] shrink-0" />}
                        {!c.last_body && c.last_message_type ? <WaIcon name={{image:"photo",video:"camera",gif:"gif",audio:"mic",document:"document",sticker:"emoji",location:"location",liveLocation:"location"}[c.last_message_type] || "chat"} className="w-[18px] h-[18px] shrink-0" /> : null}
                        <span className="truncate">{c.last_body || snippetFor(c).replace(/^\[|\]$/g, "")}</span>
                      </span>
                      <span className="flex items-center gap-1.5 shrink-0">
                        {c.is_group ? <WaIcon name="group" className="w-4 h-4 text-[#8E8E93]" /> : null}
                        {c.blocked ? <WaIcon name="block" className="w-4 h-4 text-[#FF3B30]" /> : null}
                        {c.pinned_at ? <span aria-label="Pinned" title="Pinned"><WaIcon name="pin" className="w-4 h-4 text-[#8E8E93]" /></span> : null}
                        {c.mute_end_time && Number(c.mute_end_time) * 1000 > Date.now() ? <span aria-label="Muted" title="Muted"><WaIcon name="mute" className="w-4 h-4 text-[#8E8E93]" /></span> : null}
                        {c.last_direction === "outbound" &&
                          c.last_status === "failed" && (
                          Number(c.last_automation_uncertain || 0) === 1
                            ? <span className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-amber-600 dark:text-amber-300">Delivery uncertain</span>
                            : <span className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-rose-500">✕ Failed</span>
                        )}
                        {isNew && <span data-testid="whatsapp-unread-badge" className="min-w-[20px] h-5 px-1.5 rounded-full bg-[#25D366] text-white text-[12px] font-semibold inline-flex items-center justify-center">{Number(c.unread_count||0)}</span>}
                      </span>
                    </span>
                  </button>
                  {rowMenuPhone === c.phone && (
                    <ChatRowMenu conv={c} onClose={() => setRowMenuPhone(null)}
                      onArchive={(archive) => { setRowMenuPhone(null); chatActionFor(c, "chat-archive", { archive, last_messages: lastMessagesPayload(c) }, archive ? "Chat archived." : "Chat unarchived."); }}
                      onMute={(mute) => { setRowMenuPhone(null); chatActionFor(c, "chat-mute", { mute_until_ms: mute ? Date.now() + 8 * 3600 * 1000 : 0 }, mute ? "Muted for 8 hours." : "Unmuted."); }}
                      onPin={(pin) => { setRowMenuPhone(null); chatActionFor(c, "chat-pin", { pin }, pin ? "Chat pinned." : "Chat unpinned."); }}
                      onBlock={(block) => { setRowMenuPhone(null); chatActionFor(c, block ? "block" : "unblock", {}, block ? "Contact blocked." : "Contact unblocked."); }} />
                  )}
                </div>
                </div>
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
      <WaNavScreen
        testId="whatsapp-thread-pane"
        direction={navDirection}
        onSwipeBack={compact && mobileThread ? popToList : undefined}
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
            <div className="whatsapp-chat-header px-3 py-1.5 border-b flex items-center gap-1.5 shrink-0">
              {compact && (
                <button
                  type="button"
                  onClick={popToList}
                  aria-label="Back to conversations"
                  className="shrink-0 p-1.5 rounded-full text-[#54656F] dark:text-[#AEBAC1] hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
                >
                  <WaIcon name="back" className="w-[26px] h-[26px] text-[#008069] dark:text-[#25D366]" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setContactDetailPhone(selectedConv.phone)}
                title="View contact details"
                aria-label={`View contact details for ${displayName(selectedConv)}`}
                className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-[#25D366]"
              >
                <WhatsAppAvatar
                  photoUrl={selectedConv.photo_url || null}
                  name={selectedConv.display_name || ""}
                  phone={selectedConv.phone}
                  className="h-9 w-9 text-[15px]"
                  fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]"
                />
                <span className="min-w-0">
                  <span className="block font-semibold text-[16px] leading-5 tracking-[-0.2px] whatsapp-header-name truncate">
                    {displayName(selectedConv)}
                  </span>
                  <span className="block text-[12px] leading-4 whatsapp-header-sub truncate">
                    {selectedConv.is_group ? "Group" : `+${selectedConv.phone}`}
                    {Number(selectedConv.disappearing_seconds || 0) > 0 ? " · Disappearing on" : ""}
                  </span>
                </span>
              </button>
              {canReply && (
                <button type="button" data-testid="whatsapp-automation-pause-toggle"
                  onClick={handleToggleAutomationPause}
                  disabled={automationPausing}
                  className="shrink-0 px-2.5 py-1.5 rounded-full text-[12px] font-semibold text-[#008069] dark:text-[#25D366] hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-50 cursor-pointer">
                  {isAutomationPaused(selectedConv) ? "Resume automation" : "Pause automation"}
                </button>
              )}
              {canReply && (
                <span className="relative shrink-0">
                  <button type="button" aria-label="Chat actions" title="Chat actions"
                    onClick={() => setHeaderMenuOpen((v) => !v)}
                    className="h-[34px] w-[34px] rounded-full text-[#008069] dark:text-[#25D366] hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center justify-center cursor-pointer"><WaIcon name="more" className="w-[22px] h-[22px]" /></button>
                  {headerMenuOpen && (
                    <ChatHeaderMenu conv={selectedConv} onClose={() => setHeaderMenuOpen(false)}
                      onInfo={() => { setHeaderMenuOpen(false); setContactDetailPhone(selectedConv.phone); }}
                      onSearch={() => { setHeaderMenuOpen(false); setThreadSearchOpen(true); }}
                      onMute={(mute) => { setHeaderMenuOpen(false); chatActionFor(selectedConv, "chat-mute", { mute_until_ms: mute ? Date.now() + 8 * 3600 * 1000 : 0 }, mute ? "Muted for 8 hours." : "Unmuted."); }}
                      onArchive={(archive) => { setHeaderMenuOpen(false); chatActionFor(selectedConv, "chat-archive", { archive, last_messages: lastMessagesPayload(selectedConv) }, archive ? "Chat archived." : "Chat unarchived."); }}
                      onPin={(pin) => { setHeaderMenuOpen(false); chatActionFor(selectedConv, "chat-pin", { pin }, pin ? "Chat pinned." : "Chat unpinned."); }}
                      onDisappearing={(seconds) => { setHeaderMenuOpen(false); chatActionFor(selectedConv, "disappearing", { duration_seconds: seconds }, seconds ? "Disappearing messages on." : "Disappearing messages off."); }}
                      onBlock={(block) => { setHeaderMenuOpen(false); chatActionFor(selectedConv, block ? "block" : "unblock", {}, block ? "Contact blocked." : "Contact unblocked."); }}
                      onClear={() => { setHeaderMenuOpen(false); setConfirmAction({ title: "Clear chat?", body: "All messages in this chat will be cleared on WhatsApp.", label: "Clear chat", run: () => runAction("chat-clear", { last_messages: lastMessagesPayload(selectedConv) }, { success: "Chat cleared." }) }); }}
                      onDelete={() => { setHeaderMenuOpen(false); setConfirmAction({ title: "Delete chat?", body: "This chat will be deleted on WhatsApp.", label: "Delete chat", run: () => runAction("chat-delete", {}, { success: "Chat deleted.", refreshThread: false }) }); }} />
                  )}
                </span>
              )}
            </div>
            {threadSearchOpen && (
              <div data-testid="whatsapp-thread-search" className="whatsapp-chat-header px-3 py-2 border-b flex items-center gap-2 shrink-0">
                <input autoFocus value={threadSearch} onChange={(e) => setThreadSearch(e.target.value)}
                  placeholder="Search in chat" aria-label="Search in chat"
                  className="wa-search flex-1 h-9 rounded-[10px] px-3 text-[15px] outline-none" />
                <span className="text-[13px] whatsapp-header-sub shrink-0">
                  {threadSearch.trim() ? `${thread.filter((m) => (m.body || "").toLowerCase().includes(threadSearch.trim().toLowerCase())).length} found` : ""}
                </span>
                <button type="button" onClick={() => { setThreadSearchOpen(false); setThreadSearch(""); }}
                  className="text-[15px] font-medium text-[#008069] dark:text-[#25D366] cursor-pointer shrink-0">Done</button>
              </div>
            )}
            {isAutomationPaused(selectedConv) && (
              <div data-testid="whatsapp-automation-paused-banner" className="px-4 py-2.5 text-center text-[13px] bg-[#FFF3CD] dark:bg-[#3A2E12] text-[#664D03] dark:text-[#FFD97A] shrink-0">
                Automation paused — staff replies only
              </div>
            )}
            {selectedConv.blocked && (
              <div data-testid="whatsapp-blocked-banner" className="px-4 py-2.5 text-center text-[13px] bg-[#FFF3CD] dark:bg-[#3A2E12] text-[#664D03] dark:text-[#FFD97A] shrink-0">
                You blocked this contact.{" "}
                {canReply && (
                  <button type="button" className="font-semibold underline cursor-pointer"
                    onClick={() => chatActionFor(selectedConv, "unblock", {}, "Contact unblocked.")}>Unblock</button>
                )}
              </div>
            )}

            <div
              ref={threadScrollRef}
              data-testid="whatsapp-thread-scroll"
              onScroll={handleThreadScroll}
              className={`wa-wallpaper flex-1 overflow-y-auto min-h-0 overscroll-contain px-4 md:px-[7%] py-3 ${
                "max-h-none"
              }`}
              style={{ overflowAnchor: "none" }}
            >
              {thread.length > 0 && (
                <div className="flex flex-col items-center gap-1 pb-1">
                  <button
                    type="button"
                    onClick={handleLoadOlder}
                    disabled={loadingOlder}
                    className="px-3 py-1.5 rounded-full text-xs font-semibold bg-white dark:bg-[#202C33] text-[#008069] dark:text-[#25D366] shadow-xs hover:bg-[#F0F2F5] dark:hover:bg-[#2A3942] disabled:opacity-50 cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1"><WaIcon name="back" className="w-3.5 h-3.5 rotate-90" />{loadingOlder ? "Asking phone…" : "Older messages"}</span>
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
                thread.map((m, idx) => {
                  const inbound = m.direction === "inbound";
                  const status = inbound ? null : messageStatusLabel(m.status);
                  const prev = thread[idx-1];
                  const firstInRun = !prev || prev.direction !== m.direction || dayLabel(prev.message_timestamp) !== dayLabel(m.message_timestamp);
                  const showDay = !prev || dayLabel(prev.message_timestamp) !== dayLabel(m.message_timestamp);
                  const searchHit = threadSearch.trim() && (m.body || "").toLowerCase().includes(threadSearch.trim().toLowerCase());
                  const searchDim = threadSearch.trim() && !searchHit;
                  return (
                    <React.Fragment key={m.id}>
                    {showDay && <div className="flex justify-center my-2.5"><span className="px-2.5 py-1 rounded-lg bg-white dark:bg-[#202C33] text-[12px] font-medium text-[#54656F] dark:text-[#8696A0] shadow-[0_1px_.5px_rgba(11,20,26,.13)]">{dayLabel(m.message_timestamp)}</span></div>}
                    <div className={`flex ${inbound ? "justify-start" : "justify-end"} ${firstInRun ? "mt-2.5" : "mt-[2px]"} px-2`}>
                      <div
                        onContextMenu={(e) => { e.preventDefault(); setMsgMenuId(m.id); }}
                        onPointerDown={(e) => { swipeStartRef.current = { kind: "msg", id: m.id, x: e.clientX }; longPressRef.current = setTimeout(() => setMsgMenuId(m.id), 550); }}
                        onPointerMove={(e) => { const st = swipeStartRef.current; if (st?.kind === "msg" && st.id === m.id) { const dx = Math.max(0, Math.min(64, e.clientX - st.x)); if (dx > 8) clearTimeout(longPressRef.current); setSwipeMsg(dx ? { id: m.id, dx } : null); } }}
                        onPointerUp={() => { clearTimeout(longPressRef.current); const st = swipeStartRef.current; swipeStartRef.current = null; if (st?.kind === "msg" && swipeMsg?.id === m.id && swipeMsg.dx > 44 && canReply) { setReplyTo(m); setTimeout(() => composerRef.current?.focus(), 50); } setSwipeMsg(null); }}
                        onPointerCancel={() => { clearTimeout(longPressRef.current); swipeStartRef.current = null; setSwipeMsg(null); }}
                        style={{ transform: swipeMsg?.id === m.id ? `translateX(${swipeMsg.dx}px)` : undefined, transition: swipeMsg?.id === m.id ? "none" : "transform .2s ease", touchAction: "pan-y" }}
                        className={`wa-bubble group/bubble ${inbound ? "" : "wa-bubble-out"} ${firstInRun ? (inbound ? "wa-bubble-tail-in" : "wa-bubble-tail-out") : ""} relative max-w-[75%] md:max-w-[560px] px-[9px] pt-[6px] pb-[7px] text-[15px] leading-5 text-[#111B21] dark:text-[#E9EDEF] ${m.reaction ? "mb-3" : ""} ${searchHit ? "wa-search-hit" : ""} ${searchDim ? "opacity-45" : ""}`}
                      >
                        {swipeMsg?.id === m.id && swipeMsg.dx > 8 ? (
                          <span className="absolute top-1/2 -left-9 -translate-y-1/2 h-7 w-7 rounded-full bg-[rgba(120,120,128,.25)] text-white inline-flex items-center justify-center" aria-hidden="true">
                            <WaIcon name="reply" className="w-4 h-4" />
                          </span>
                        ) : null}
                        {msgMenuId === m.id && (
                          <MessageMenu message={m} canReply={canReply} onClose={() => setMsgMenuId(null)}
                            onReact={(emoji) => { setMsgMenuId(null); runAction("react", { target_id: providerIdOf(m), emoji, from_me: isFromMe(m) }); }}
                            onReply={() => { setMsgMenuId(null); setReplyTo(m); }}
                            onEdit={() => { setMsgMenuId(null); setEditing({ id: m.id, text: m.body || "" }); }}
                            onForward={() => { setMsgMenuId(null); setForwardTo([]); setForwardMsg(m); }}
                            onPin={() => { setMsgMenuId(null); runAction("pin-message", { target_id: providerIdOf(m), from_me: isFromMe(m), duration_seconds: 604800 }, { success: "Message pinned for 7 days." }); }}
                            onStar={() => { setMsgMenuId(null); runAction("star", { target_id: providerIdOf(m), from_me: isFromMe(m), star: !m.starred }, { success: m.starred ? "Unstarred." : "Starred." }); }}
                            onCopy={async () => { setMsgMenuId(null); try { await navigator.clipboard.writeText(m.body || ""); toast.success("Copied."); } catch { toast.error("Copy is not available here."); } }}
                            onDownload={() => { setMsgMenuId(null); downloadMedia(m); }}
                            onDeleteEveryone={() => { setMsgMenuId(null); setConfirmAction({ title: "Delete for everyone?", body: "This message will be deleted for everyone in the chat.", label: "Delete for everyone", run: () => runAction("delete-everyone", { target_id: providerIdOf(m), from_me: isFromMe(m) }, { success: "Message deleted." }) }); }}
                            onDeleteForMe={() => { setMsgMenuId(null); runAction("delete-for-me", { target_id: providerIdOf(m), from_me: isFromMe(m), timestamp: Number(m.message_timestamp || 0) }, { success: "Deleted for you." }); }} />
                        )}
                        {m.forwarded ? <div className="flex items-center gap-1 text-[12px] italic text-[#667781] dark:text-[#8696A0] mb-0.5"><WaIcon name="forward" className="w-3.5 h-3.5" />Forwarded</div> : null}
                        {m.quoted_body ? (
                          <div className="wa-quoted mb-1.5 rounded-[6px] px-2 py-1.5 text-[13px] leading-[18px]">
                            <span className="block font-semibold text-[#008069] dark:text-[#25D366] text-[12px]">Quoted message</span>
                            <span className="block truncate">{m.quoted_body}</span>
                          </div>
                        ) : null}
                        {editing?.id === m.id ? (
                          <span className="block min-w-[220px]">
                            <textarea autoFocus value={editing.text} rows={3} aria-label="Edit message"
                              onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                              className="w-full resize-none rounded-[8px] bg-white dark:bg-[#2A3942] px-2 py-1.5 text-[15px] outline-none" />
                            <span className="mt-1 flex justify-end gap-2">
                              <button type="button" onClick={() => setEditing(null)} className="px-2.5 py-1 rounded-full text-[13px] font-medium cursor-pointer">Cancel</button>
                              <button type="button" disabled={!editing.text.trim()}
                                onClick={async () => { const text = editing.text.trim(); setEditing(null); await runAction("edit", { target_id: providerIdOf(m), text }, { success: "Message edited." }); }}
                                className="px-3 py-1 rounded-full bg-[#25D366] text-white text-[13px] font-semibold disabled:opacity-50 cursor-pointer">Save</button>
                            </span>
                          </span>
                        ) : null}
                        {editing?.id === m.id ? null : m.deleted_at ? (
                          <div className="italic text-[#667781] dark:text-[#8696A0]">
                            <span className="inline-flex items-center gap-1.5"><WaIcon name="block" className="w-4 h-4" />This message was deleted</span>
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
                          <span
                            data-testid="whatsapp-reaction-badge"
                            aria-label={`Reaction ${m.reaction}`}
                            title={`Reaction ${m.reaction}`}
                            className="absolute -bottom-2.5 right-2 inline-flex items-center justify-center min-w-6 h-6 px-1 rounded-full bg-white dark:bg-[#2A3942] shadow-md border border-[#E9EDEF] dark:border-[#374248] text-sm leading-none"
                          >
                            {m.reaction}
                          </span>
                        ) : null}
                        <span className="float-right ml-2 mt-1.5 inline-flex items-center gap-1 text-[11px] leading-none text-[#667781] dark:text-[#8696A0] select-none">
                          {m.starred ? <span aria-label="Starred" title="Starred"><WaIcon name="star" className="w-3.5 h-3.5" /></span> : null}
                          {m.view_once ? <span aria-label="View once" title="View once"><WaIcon name="viewOnce" className="w-3.5 h-3.5" /></span> : null}
                          {m.edited_at && !m.deleted_at ? <span>edited</span> : null}
                          <span>{formatMessageTime(m.message_timestamp)}</span>
                          {status?.label && (m.status === "failed"
                            ? <span className={statusToneClass(status.tone)}>{status.label}</span>
                            : <span aria-label={status.label}><WaTicks status={m.status} /></span>)}
                        </span>
                        {!inbound && Number(m.automated || 0) === 1 && (
                          <div className="mt-1 text-[11px] font-semibold text-[#008069] dark:text-[#A6F4C5]">Automated</div>
                        )}
                        {Number(m.automation_uncertain || 0) === 1 && (
                          <div className="mt-1 text-[11px] font-semibold text-amber-600 dark:text-amber-300">Delivery uncertain — please check</div>
                        )}
                        {!inbound && m.status === "failed" && m.error && (
                          <div className="mt-1 text-[11px] text-rose-600 dark:text-rose-300 break-words">
                            {m.error}
                          </div>
                        )}
                      </div>
                    </div>
                    </React.Fragment>
                  );
                })
              )}
            </div>

            <div className="whatsapp-chat-header px-3 py-2 border-t shrink-0">
              {canReply ? (
                <>
                  {replyTo && (
                    <div data-testid="whatsapp-reply-quote" className="mb-2 flex items-start gap-2 rounded-[10px] bg-white dark:bg-[#202C33] px-3 py-2">
                      <span className="w-1 self-stretch rounded bg-[#25D366]" />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[12px] font-semibold text-[#008069] dark:text-[#25D366]">Replying to {isFromMe(replyTo) ? "yourself" : displayName(selectedConv)}</span>
                        <span className="block truncate text-[13px] whatsapp-header-sub">{replyTo.body || snippetFor({ last_body: null, last_message_type: replyTo.message_type })}</span>
                      </span>
                      <button type="button" aria-label="Cancel reply" onClick={() => setReplyTo(null)} className="p-1 rounded-full whatsapp-header-sub cursor-pointer"><XMarkIcon className="w-4 h-4" /></button>
                    </div>
                  )}
                  {emojiOpen && <EmojiRow onPick={(emoji) => handleReplyChange(reply + emoji)} />}
                  <div className="flex items-end gap-2">
                    <span className="relative shrink-0">
                      <button type="button" aria-label="Attach" title="Attach" disabled={modalBusy}
                        onClick={() => setAttachOpen((v) => !v)}
                        className="h-[34px] w-[34px] rounded-full text-[#008069] dark:text-[#25D366] hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-50 inline-flex items-center justify-center cursor-pointer"><WaIcon name="plus" className="w-[26px] h-[26px]" /></button>
                      {attachOpen && (
                        <AttachMenu viewOnce={viewOnce} onViewOnceChange={setViewOnce}
                          onPick={pickFile}
                          onModal={(kind) => { setAttachOpen(false); setFeatureModal(kind); }}
                          onClose={() => setAttachOpen(false)} />
                      )}
                    </span>
                    <input ref={fileInputRef} type="file" className="hidden" aria-hidden="true" tabIndex={-1} onChange={handleFilePicked} />
                    <div className="relative flex-1 min-w-0">
                    <textarea
                      ref={composerRef}
                      data-testid="whatsapp-composer"
                      value={reply}
                      onChange={(e) => {
                        handleReplyChange(e.target.value);
                        const el = e.target;
                        el.style.height = "auto";
                        el.style.height = `${Math.min(120, el.scrollHeight)}px`;
                      }}
                      onFocus={(e) => {
                        // Keep the composer visible above the keyboard.
                        setTimeout(() => e.target.scrollIntoView({ block: "nearest", behavior: "smooth" }), 60);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          if (replyTo) setReplyTo(null);
                          else if (emojiOpen) setEmojiOpen(false);
                          else if (attachOpen) setAttachOpen(false);
                          else e.target.blur();
                          return;
                        }
                        // Settings > Chats > Enter to send (device pref);
                        // Cmd/Ctrl+Enter always sends.
                        if (e.key === "Enter" && !e.shiftKey &&
                            (e.metaKey || e.ctrlKey ||
                             localStorage.getItem("karobar_whatsapp_enter_send") !== "off")) {
                          e.preventDefault();
                          handleSend();
                        }
                      }}
                      rows={1}
                      placeholder="Message"
                      disabled={sending}
                      className="w-full resize-none rounded-[20px] border border-[rgba(60,60,67,.18)] dark:border-[rgba(84,84,88,.4)] bg-white dark:bg-[#2A3942] pl-3.5 pr-10 py-2 text-[16px] leading-5 text-[#111B21] dark:text-[#E9EDEF] placeholder-[#8E8E93] focus:outline-none"
                    />
                    <button type="button" aria-label="Insert emoji" title="Emoji"
                      onClick={() => setEmojiOpen((v) => !v)}
                      className="absolute right-1.5 bottom-1 h-8 w-8 rounded-full text-[#8E8E93] hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center justify-center cursor-pointer"><WaIcon name="emoji" className="w-[24px] h-[24px]" /></button>
                    </div>
                    {!reply.trim() && canReply ? (
                      <button type="button" aria-label="Camera — send photo or video" title="Camera"
                        onClick={() => pickFile("photo-video")}
                        className="h-[34px] w-[34px] shrink-0 rounded-full text-[#008069] dark:text-[#25D366] hover:bg-black/5 dark:hover:bg-white/10 inline-flex items-center justify-center cursor-pointer"><WaIcon name="camera" className="w-[26px] h-[26px]" /></button>
                    ) : null}
                    {reply.trim() || !canRecordVoice ? (
                      <button
                        type="button"
                        onClick={handleSend}
                        disabled={sending || !reply.trim()}
                        aria-label="Send message" className="h-9 w-9 shrink-0 rounded-full flex items-center justify-center bg-[#25D366] text-white disabled:bg-[#C7C7CC] dark:disabled:bg-[#48484A] disabled:cursor-not-allowed cursor-pointer transition-colors"
                      >
                        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
                      </button>
                    ) : (
                      <button type="button" onClick={toggleRecording}
                        aria-label={recording ? "Stop and send voice note" : "Record voice note"}
                        title={recording ? "Tap to send voice note" : "Voice note"}
                        className={`h-9 w-9 shrink-0 rounded-full flex items-center justify-center text-white cursor-pointer ${recording ? "bg-[#FF3B30] animate-pulse" : "bg-[#25D366]"}`}>
                        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="currentColor" aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v5a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" /></svg>
                      </button>
                    )}
                  </div>
                  {recording && <p className="mt-1.5 text-center text-[13px] font-medium text-[#FF3B30]">Recording voice note… tap the red button to send.</p>}
                </>
              ) : (
                <p className="text-xs text-[#667781] dark:text-[#8696A0]">
                  You can read messages but not reply — replying needs the
                  whatsapp.manage permission.
                </p>
              )}
            </div>
          </>
        )}
      </WaNavScreen>
      </div>

      {/* Contact details — WhatsApp-mobile style profile panel. */}
      {contactDetail && (
        <WaNavScreen
          testId="whatsapp-contact-details"
          direction="push"
          onSwipeBack={() => setContactDetailPhone(null)}
          className="whatsapp-contact-details absolute inset-y-0 right-0 z-40 w-full sm:w-[340px] overflow-y-auto shadow-2xl border-l"
        >
        <div
          role="dialog"
          aria-label={`Contact details for ${displayName(contactDetail)}`}
          onKeyDown={(e) => { if (e.key === "Escape") setContactDetailPhone(null); }}
        >
          <div className="flex items-center gap-2 px-3 py-2">
            <button type="button" onClick={() => setContactDetailPhone(null)} aria-label="Back" className="p-1 rounded-full cursor-pointer text-[#008069] dark:text-[#25D366]">
              <WaIcon name="back" className="w-[26px] h-[26px]" />
            </button>
            <span className="text-[17px] font-semibold whatsapp-header-name">{contactDetail.is_group ? "Group info" : "Contact info"}</span>
          </div>
          <div className="flex flex-col items-center px-4 pb-4 text-center">
            <WhatsAppAvatar photoUrl={contactDetail.photo_url || null} name={contactDetail.display_name || ""} phone={contactDetail.phone} className="h-24 w-24 text-3xl" fallbackClassName="bg-[#00A884] text-white" />
            <div className="mt-3 text-[22px] leading-7 font-bold tracking-tight whatsapp-header-name break-words">{displayName(contactDetail)}</div>
            <div className="text-sm whatsapp-header-sub">+{contactDetail.phone}</div>
            <div className="mt-4 flex items-start gap-3">
              <button type="button" onClick={() => { selectConversation(contactDetail.phone); setContactDetailPhone(null); }} className="w-[74px] py-2.5 rounded-[12px] wa-group flex flex-col items-center gap-1 text-[13px] font-medium text-[#008069] dark:text-[#25D366] cursor-pointer">
                <WaIcon name="chat" className="w-[24px] h-[24px]" />Message
              </button>
              <button type="button" onClick={() => { selectConversation(contactDetail.phone); setContactDetailPhone(null); setThreadSearchOpen(true); }} className="w-[74px] py-2.5 rounded-[12px] wa-group flex flex-col items-center gap-1 text-[13px] font-medium text-[#008069] dark:text-[#25D366] cursor-pointer">
                <WaIcon name="search" className="w-[24px] h-[24px]" />Search
              </button>
              {canReply ? (
                <button type="button" onClick={() => chatActionFor(contactDetail, "chat-mute", { mute_until_ms: Date.now() + 8 * 3600 * 1000 }, "Muted for 8 hours.")} className="w-[74px] py-2.5 rounded-[12px] wa-group flex flex-col items-center gap-1 text-[13px] font-medium text-[#008069] dark:text-[#25D366] cursor-pointer">
                  <WaIcon name="mute" className="w-[24px] h-[24px]" />Mute
                </button>
              ) : null}
            </div>
          </div>
          <div className="wa-group mx-4 mb-4 rounded-[12px] overflow-hidden divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)] whatsapp-header-name">
            <WaGroupedRow icon="contact" tile="#34C759" label="Phone" value={`+${contactDetail.phone}`} />
            <WaGroupedRow icon="chats" tile="#25D366" label="Messages" value={`${contactDetail.message_count} · ${contactDetail.inbound_count ?? 0} received`} />
            {contactDetail.last_message_timestamp ? (
              <WaGroupedRow icon="disappearing" tile="#8E8E93" label="Last message" value={new Date(Number(contactDetail.last_message_timestamp) * 1000).toLocaleDateString()} />
            ) : null}
            <WaGroupedRow icon="pin" tile="#FF9500" label="Chat" value={[contactDetail.pinned_at ? "Pinned" : null, Number(contactDetail.archived) === 1 ? "Archived" : null, contactDetail.mute_end_time && Number(contactDetail.mute_end_time) * 1000 > Date.now() ? "Muted" : null].filter(Boolean).join(" · ") || "Normal"} />
          </div>
          {canReply && !contactDetail.is_group && (
            <div className="wa-group mx-4 mb-4 rounded-[12px] overflow-hidden divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)] whatsapp-header-name">
              <WaGroupedRow icon="disappearing" tile="#FF9500" label="Disappearing messages" value={DISAPPEARING_OPTIONS.find((o) => o.seconds === Number(contactDetail.disappearing_seconds || 0))?.label || "Off"} />
              <WaGroupedRow icon="star" tile="#FFCC00" label="Starred messages" value={contactDetail.phone === selectedPhone ? String(thread.filter((m) => m.starred).length) : "—"} />
              <WaGroupedRow icon="block" tile="#FF3B30" danger={!contactDetail.blocked} label={contactDetail.blocked ? "Unblock contact" : "Block contact"}
                onClick={() => chatActionFor(contactDetail, contactDetail.blocked ? "unblock" : "block", {}, contactDetail.blocked ? "Contact unblocked." : "Contact blocked.")} />
            </div>
          )}
          {canReply && contactDetail.is_group && (
            <div className="wa-group mx-4 mb-4 px-4 py-3 rounded-[10px] space-y-3 text-[15px]">
              <div>
                <label className={waLabelCls} htmlFor="wa-group-subject">Group subject</label>
                <div className="flex gap-2">
                  <input id="wa-group-subject" className={waInputCls} value={infoForm.subject}
                    placeholder={groupMeta?.subject || displayName(contactDetail)}
                    onChange={(e) => setInfoForm({ ...infoForm, subject: e.target.value })} />
                  <button type="button" disabled={!infoForm.subject.trim()}
                    onClick={async () => { await chatActionFor(contactDetail, "group-subject", { subject: infoForm.subject.trim() }, "Group subject updated."); setInfoForm({ ...infoForm, subject: "" }); }}
                    className="shrink-0 px-3 rounded-[10px] bg-[#25D366] text-white font-semibold disabled:opacity-50 cursor-pointer">Save</button>
                </div>
              </div>
              <div>
                <p className="text-[13px] font-medium whatsapp-header-sub mb-1">
                  Participants{groupMeta?.participants ? ` (${groupMeta.participants.length})` : ""}
                </p>
                {groupMetaError ? <p className="text-[13px] text-[#FF3B30]">{groupMetaError}</p>
                  : !groupMeta ? <p className="text-[13px] whatsapp-header-sub">Loading participants…</p>
                  : (groupMeta.participants || []).map((part, i) => {
                      const pid = String(part.phone || part.id || part.jid || "").replace(/@.*$/, "");
                      const isAdmin = part.admin === "admin" || part.admin === "superadmin" || part.is_admin;
                      return (
                        <div key={pid || i} className="flex items-center gap-2 py-1.5">
                          <span className="min-w-0 flex-1 truncate whatsapp-header-name">{part.name || `+${pid}`}{isAdmin ? <span className="ml-1.5 text-[11px] font-semibold text-[#008069] dark:text-[#25D366]">Admin</span> : null}</span>
                          <button type="button" className="text-[13px] font-medium text-[#008069] dark:text-[#25D366] cursor-pointer"
                            onClick={() => chatActionFor(contactDetail, "group-participants", { participants: [pid], op: isAdmin ? "demote" : "promote" }, isAdmin ? "Admin removed." : "Made admin.")}>
                            {isAdmin ? "Demote" : "Make admin"}
                          </button>
                          <button type="button" className="text-[13px] font-medium text-[#FF3B30] cursor-pointer"
                            onClick={() => setConfirmAction({ title: "Remove participant?", body: `+${pid} will be removed from this group.`, label: "Remove", run: () => chatActionFor(contactDetail, "group-participants", { participants: [pid], op: "remove" }, "Participant removed.") })}>
                            Remove
                          </button>
                        </div>
                      );
                    })}
                <div className="flex gap-2 mt-2">
                  <input className={waInputCls} inputMode="tel" placeholder="Add phone (country code)" aria-label="Add participant phone"
                    value={infoForm.addPhone} onChange={(e) => setInfoForm({ ...infoForm, addPhone: e.target.value })} />
                  <button type="button" disabled={infoForm.addPhone.replace(/\D/g, "").length < 7}
                    onClick={async () => { await chatActionFor(contactDetail, "group-participants", { participants: [infoForm.addPhone.replace(/\D/g, "")], op: "add" }, "Participant added."); setInfoForm({ ...infoForm, addPhone: "" }); }}
                    className="shrink-0 px-3 rounded-[10px] bg-[#25D366] text-white font-semibold disabled:opacity-50 cursor-pointer">Add</button>
                </div>
              </div>
              <button type="button" className="w-full text-left font-medium text-[#008069] dark:text-[#25D366] cursor-pointer"
                onClick={async () => {
                  const data = await runAction("group-invite-code", {}, { conv: contactDetail, refreshThread: false });
                  const code = data?.data?.code || data?.code || data?.data?.invite_code || "";
                  if (!code) { if (data) toast.error("No invite code returned."); return; }
                  try { await navigator.clipboard.writeText(`https://chat.whatsapp.com/${code}`); toast.success("Invite link copied."); }
                  catch { toast.success(`Invite code: ${code}`); }
                }}>
                <span className="inline-flex items-center gap-2"><WaIcon name="link" className="w-5 h-5" />Group invite link</span>
              </button>
              <div className="flex items-center justify-between gap-3">
                <span className="whatsapp-header-name">Only admins can send messages</span>
                <WaSwitch label="Only admins can send messages" checked={Boolean(groupMeta?.announce ?? groupMeta?.announcement)}
                  onChange={(v) => chatActionFor(contactDetail, "group-setting", { setting: v ? "announcement" : "not_announcement" }, "Group setting updated.")} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="whatsapp-header-name">Only admins can edit group info</span>
                <WaSwitch label="Only admins can edit group info" checked={Boolean(groupMeta?.restrict ?? groupMeta?.locked)}
                  onChange={(v) => chatActionFor(contactDetail, "group-setting", { setting: v ? "locked" : "unlocked" }, "Group setting updated.")} />
              </div>
              <button type="button" className="w-full text-left font-medium text-[#FF3B30] cursor-pointer"
                onClick={() => setConfirmAction({ title: "Leave group?", body: "You will leave this group on WhatsApp.", label: "Leave group", run: () => chatActionFor(contactDetail, "group-leave", {}, "Left the group.") })}>
                <span className="inline-flex items-center gap-2"><WaIcon name="block" className="w-5 h-5" />Leave group</span>
              </button>
            </div>
          )}
        </div>
        </WaNavScreen>
      )}
      {/* Drag-and-drop document sharing modals — portalled to
          document.body at z-[120] by the components themselves, so they
          are never clipped by the thread's overflow containers. The
          confirmation modal is mandatory: a drop never sends silently. */}
      {featureModal === "poll" && (
        <PollModal busy={modalBusy} onClose={() => setFeatureModal(null)}
          onSubmit={async (payload) => { setModalBusy(true); const ok = await runAction("send-poll", payload, { success: "Poll sent." }); setModalBusy(false); if (ok) setFeatureModal(null); }} />
      )}
      {featureModal === "location" && (
        <LocationModal busy={modalBusy} onClose={() => setFeatureModal(null)}
          onSubmit={async (payload) => { setModalBusy(true); const ok = await runAction("send-location", payload, { success: "Location sent." }); setModalBusy(false); if (ok) setFeatureModal(null); }} />
      )}
      {featureModal === "contact" && (
        <ContactModal busy={modalBusy} onClose={() => setFeatureModal(null)}
          onSubmit={async (payload) => { setModalBusy(true); const ok = await runAction("send-contact", payload, { success: "Contact sent." }); setModalBusy(false); if (ok) setFeatureModal(null); }} />
      )}
      {featureModal === "new-chat" && (
        <WaModal title="New chat" onClose={() => setFeatureModal(null)}>
          <label className={waLabelCls} htmlFor="wa-new-phone">Phone (with country code)</label>
          <input id="wa-new-phone" inputMode="tel" autoFocus className={waInputCls} placeholder="923001234567"
            value={composeForm.phone} onChange={(e) => setComposeForm({ ...composeForm, phone: e.target.value })} />
          <label className={waLabelCls} htmlFor="wa-new-text">First message</label>
          <textarea id="wa-new-text" rows={3} className={waInputCls} placeholder="Message"
            value={composeForm.text} onChange={(e) => setComposeForm({ ...composeForm, text: e.target.value })} />
          <button type="button" className={`${waPrimaryBtnCls} mt-5`}
            disabled={modalBusy || composeForm.phone.replace(/\D/g, "").length < 7 || !composeForm.text.trim()}
            onClick={async () => {
              const phone = composeForm.phone.replace(/\D/g, "");
              setModalBusy(true);
              const ok = await runAction("send-text", { phone, text: composeForm.text.trim() }, { conv: { phone }, success: "Message sent.", refreshThread: false });
              setModalBusy(false);
              if (ok) { setFeatureModal(null); setComposeForm({ ...composeForm, phone: "", text: "" }); await fetchConversations({ silent: true }); selectConversation(phone); }
            }}>
            {modalBusy ? "Sending…" : "Send message"}
          </button>
        </WaModal>
      )}
      {featureModal === "new-group" && (
        <WaModal title="New group" onClose={() => setFeatureModal(null)}>
          <label className={waLabelCls} htmlFor="wa-group-name">Group subject</label>
          <input id="wa-group-name" autoFocus className={waInputCls} placeholder="Group name"
            value={composeForm.subject} onChange={(e) => setComposeForm({ ...composeForm, subject: e.target.value })} />
          <p className={waLabelCls}>Participants</p>
          <ContactChecklist conversations={conversations.filter((c) => !c.is_group)} selected={composeForm.participants} displayName={displayName}
            onToggle={(phone) => setComposeForm({ ...composeForm, participants: composeForm.participants.includes(phone) ? composeForm.participants.filter((x) => x !== phone) : [...composeForm.participants, phone] })} />
          <button type="button" className={`${waPrimaryBtnCls} mt-5`}
            disabled={modalBusy || !composeForm.subject.trim() || composeForm.participants.length === 0}
            onClick={async () => {
              setModalBusy(true);
              const ok = await runAction("group-create", { subject: composeForm.subject.trim(), participants: composeForm.participants }, { success: "Group created.", refreshThread: false });
              setModalBusy(false);
              if (ok) { setFeatureModal(null); setComposeForm({ ...composeForm, subject: "", participants: [] }); fetchConversations({ silent: true }); }
            }}>
            {modalBusy ? "Creating…" : "Create group"}
          </button>
        </WaModal>
      )}
      {featureModal === "join-group" && (
        <WaModal title="Join group" onClose={() => setFeatureModal(null)}>
          <label className={waLabelCls} htmlFor="wa-join-code">Invite link or code</label>
          <input id="wa-join-code" autoFocus className={waInputCls} placeholder="https://chat.whatsapp.com/…"
            value={composeForm.code} onChange={(e) => setComposeForm({ ...composeForm, code: e.target.value })} />
          <button type="button" className={`${waPrimaryBtnCls} mt-5`} disabled={modalBusy || !composeForm.code.trim()}
            onClick={async () => {
              const code = composeForm.code.trim().replace(/^.*chat\.whatsapp\.com\//, "").split(/[/?#]/)[0];
              setModalBusy(true);
              const ok = await runAction("group-join", { code }, { success: "Joined the group.", refreshThread: false });
              setModalBusy(false);
              if (ok) { setFeatureModal(null); setComposeForm({ ...composeForm, code: "" }); fetchConversations({ silent: true }); }
            }}>
            {modalBusy ? "Joining…" : "Join group"}
          </button>
        </WaModal>
      )}
      {featureModal === "broadcast" && (
        <WaModal title="Broadcast message" onClose={() => setFeatureModal(null)}>
          <p className={waLabelCls}>Recipients</p>
          <ContactChecklist conversations={conversations.filter((c) => !c.is_group)} selected={composeForm.recipients} displayName={displayName}
            onToggle={(phone) => setComposeForm({ ...composeForm, recipients: composeForm.recipients.includes(phone) ? composeForm.recipients.filter((x) => x !== phone) : [...composeForm.recipients, phone] })} />
          <label className={waLabelCls} htmlFor="wa-broadcast-text">Message</label>
          <textarea id="wa-broadcast-text" rows={3} className={waInputCls} placeholder="Broadcast message"
            value={composeForm.text} onChange={(e) => setComposeForm({ ...composeForm, text: e.target.value })} />
          <button type="button" className={`${waPrimaryBtnCls} mt-5`}
            disabled={modalBusy || composeForm.recipients.length === 0 || !composeForm.text.trim()}
            onClick={async () => {
              setModalBusy(true);
              const ok = await runAction("broadcast-send", { recipients: composeForm.recipients, text: composeForm.text.trim() }, { success: "Broadcast sent.", refreshThread: false });
              setModalBusy(false);
              if (ok) { setFeatureModal(null); setComposeForm({ ...composeForm, recipients: [], text: "" }); }
            }}>
            {modalBusy ? "Sending…" : `Send to ${composeForm.recipients.length || ""} recipient${composeForm.recipients.length === 1 ? "" : "s"}`}
          </button>
        </WaModal>
      )}
      {featureModal === "status" && (
        <WaModal title="Post status" onClose={() => setFeatureModal(null)}>
          <label className={waLabelCls} htmlFor="wa-status-text">Status text</label>
          <textarea id="wa-status-text" rows={3} autoFocus className={waInputCls} placeholder="What's happening at the shop?"
            value={composeForm.text} onChange={(e) => setComposeForm({ ...composeForm, text: e.target.value })} />
          <p className={waLabelCls}>Visible to (leave empty for all contacts)</p>
          <ContactChecklist conversations={conversations.filter((c) => !c.is_group)} selected={composeForm.recipients} displayName={displayName}
            onToggle={(phone) => setComposeForm({ ...composeForm, recipients: composeForm.recipients.includes(phone) ? composeForm.recipients.filter((x) => x !== phone) : [...composeForm.recipients, phone] })} />
          <button type="button" className={`${waPrimaryBtnCls} mt-5`} disabled={modalBusy || !composeForm.text.trim()}
            onClick={async () => {
              setModalBusy(true);
              const statusEntry = (c) => (/^\d+@(s\.whatsapp\.net|lid)$/.test(String(c?.remote_jid || ""))
                ? String(c.remote_jid)
                : /^[1-9]\d{9,14}$/.test(String(c?.phone || "")) ? String(c.phone) : null);
              const audience = (composeForm.recipients.length
                ? conversations.filter((c) => composeForm.recipients.includes(c.phone))
                : conversations.filter((c) => !c.is_group && !c.is_status && !c.blocked))
                .map(statusEntry).filter(Boolean);
              const ok = await runAction("status-post", { text: composeForm.text.trim(), recipients: [...new Set(audience)] }, { success: "Status posted.", refreshThread: false });
              setModalBusy(false);
              if (ok) { setFeatureModal(null); setComposeForm({ ...composeForm, recipients: [], text: "" }); }
            }}>
            {modalBusy ? "Posting…" : "Post status"}
          </button>
        </WaModal>
      )}
      {featureModal === "status-media" && (
        <WaModal title="Photo / video status" onClose={() => { if (!modalBusy) { setFeatureModal(null); setStatusMediaFile(null); } }}>
          <p className="flex items-center gap-2 text-[15px] text-[#111B21] dark:text-[#E9EDEF]">
            <WaIcon name={statusMediaFile?.type.startsWith("video/") ? "video" : "photo"} className="h-5 w-5 shrink-0 text-[#008069] dark:text-[#25D366]" />
            <span className="truncate">{statusMediaFile?.name || "Choose a photo or video"}</span>
          </p>
          <label className={waLabelCls} htmlFor="wa-status-media-caption">Caption (optional)</label>
          <input id="wa-status-media-caption" className={waInputCls} placeholder="Add a caption…"
            value={statusMediaCaption} onChange={(e) => setStatusMediaCaption(e.target.value)} />
          <button type="button" className={`${waPrimaryBtnCls} mt-5`} disabled={modalBusy || !statusMediaFile}
            onClick={async () => {
              setModalBusy(true);
              const statusEntry = (c) => (/^\d+@(s\.whatsapp\.net|lid)$/.test(String(c?.remote_jid || ""))
                ? String(c.remote_jid)
                : /^[1-9]\d{9,14}$/.test(String(c?.phone || "")) ? String(c.phone) : null);
              const audience = conversations
                .filter((c) => !c.is_group && !c.is_status && !c.blocked)
                .map(statusEntry).filter(Boolean);
              const ok = audience.length
                ? await runAction("status-post", {
                    kind: statusMediaFile.type.startsWith("video/") ? "video" : "image",
                    media_base64: await fileToBase64(statusMediaFile),
                    mime: statusMediaFile.type,
                    caption: statusMediaCaption.trim() || undefined,
                    recipients: [...new Set(audience)],
                  }, { success: "Status posted.", refreshThread: false })
                : (toast.error("No contacts to show status to yet — message a customer first."), false);
              setModalBusy(false);
              if (ok) { setFeatureModal(null); setStatusMediaFile(null); setStatusMediaCaption(""); }
            }}>
            {modalBusy ? "Posting…" : "Post status"}
          </button>
          <p className="mt-2.5 text-center text-[13px] text-[#8E8E93]">Visible to your WhatsApp contacts for 24 hours.</p>
        </WaModal>
      )}
      {featureModal === "starred" && (
        <WaModal title="Starred messages" onClose={() => setFeatureModal(null)}>
          {starredMessages === null ? (
            <p className="text-[15px] text-[#8E8E93]">Loading starred messages…</p>
          ) : starredMessages.length === 0 ? (
            <p className="text-[15px] text-[#8E8E93]">No starred messages yet. Star a message from its menu and it will show here.</p>
          ) : starredMessages.map((m) => (
            <button key={m.id} type="button"
              onClick={() => { setFeatureModal(null); if (m.phone) selectConversation(String(m.phone)); }}
              className="w-full text-left rounded-[10px] bg-white dark:bg-[#2C2C2E] px-3 py-2.5 mb-2 cursor-pointer">
              <span className="flex items-center gap-1 text-[13px] font-semibold text-[#008069] dark:text-[#25D366]"><WaIcon name="star" className="w-3.5 h-3.5" />{m.display_name || (m.phone ? `+${m.phone}` : "Chat")}</span>
              <span className="block truncate text-[15px]">{m.body || snippetFor({ last_body: null, last_message_type: m.message_type })}</span>
            </button>
          ))}
        </WaModal>
      )}
      {forwardMsg && (
        <WaModal title="Forward message" onClose={() => setForwardMsg(null)}>
          <p className="mb-3 rounded-[10px] bg-white dark:bg-[#2C2C2E] px-3 py-2.5 text-[14px] truncate">
            <span className="inline-flex items-center gap-1.5"><WaIcon name="forward" className="w-4 h-4" />{forwardMsg.body || snippetFor({ last_body: null, last_message_type: forwardMsg.message_type })}</span>
          </p>
          <ContactChecklist conversations={conversations} selected={forwardTo} displayName={displayName}
            onToggle={(phone) => setForwardTo(forwardTo.includes(phone) ? forwardTo.filter((x) => x !== phone) : [...forwardTo, phone])} />
          <button type="button" className={`${waPrimaryBtnCls} mt-5`} disabled={modalBusy || forwardTo.length === 0}
            onClick={async () => {
              setModalBusy(true);
              let allOk = true;
              for (const to_phone of forwardTo) {
                const ok = await runAction("forward", {
                  to_phone, text: forwardMsg.body || "",
                  ...(forwardMsg.media_path ? { media_id: forwardMsg.id, media_type: forwardMsg.message_type } : {}),
                }, { refreshThread: false });
                if (!ok) allOk = false;
              }
              setModalBusy(false);
              if (allOk) { toast.success("Message forwarded."); setForwardMsg(null); fetchConversations({ silent: true }); }
            }}>
            {modalBusy ? "Forwarding…" : "Forward"}
          </button>
        </WaModal>
      )}
      {confirmAction && (
        <ConfirmModal title={confirmAction.title} body={confirmAction.body} confirmLabel={confirmAction.label}
          busy={modalBusy} onClose={() => setConfirmAction(null)}
          onConfirm={async () => { setModalBusy(true); await confirmAction.run(); setModalBusy(false); setConfirmAction(null); }} />
      )}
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

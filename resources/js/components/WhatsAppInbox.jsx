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
//     instances can never double-toast the same message).
//   onSelectPhone — optional, told whenever the selected conversation
//     changes (the popup uses it to keep its header in sync; the page
//     ignores it).
// No AI, no assignment, no labels, no CRM features — Phase 2, not approved.
// Text only for now: media messages show their type (the media endpoint
// needs auth, so no direct link).
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import {
  ChatBubbleLeftRightIcon,
  PaperAirplaneIcon,
  ArrowPathIcon,
  ArrowLeftIcon,
} from "@heroicons/react/24/outline";
import { usePermissions } from "@/api/usePermissions";
import {
  MAX_FRESH_MESSAGES,
  displayNameForMessage,
  formatListTime,
  formatMessageTime,
  messageStatusLabel,
} from "@/utils/whatsappFresh.js";

export const WHATSAPP_SEEN_TOTAL_KEY = "karobar_whatsapp_inbox_seen_total";

function snippetFor(conv) {
  if (conv.last_body) return conv.last_body;
  const t = String(conv.last_message_type || "");
  if (t === "image") return "[Image]";
  if (t === "video") return "[Video]";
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

function initialFor(conv) {
  const name = displayName(conv || {});
  const ch = (name.replace(/^\+/, "") || "W").trim().charAt(0).toUpperCase();
  return ch || "W";
}

// Delivery-state colour inside an outbound (emerald) bubble. Read is the
// only one that stands out — blue ticks, as in WhatsApp itself; failed is
// red and bold so a failed reply is impossible to miss.
function statusToneClass(tone) {
  switch (tone) {
    case "read":
      return "text-sky-200 font-bold";
    case "failed":
      return "text-rose-200 font-bold";
    case "delivered":
      return "text-emerald-100";
    default:
      return "text-emerald-200/80";
  }
}

export default function WhatsAppInbox({
  initialPhone = "",
  compact = false,
  toastOnArrival = true,
  onSelectPhone,
  className = "",
}) {
  const { loading: permsLoading, has } = usePermissions();
  const canView = has("whatsapp.view");
  const canReply = has("whatsapp.manage");

  const [conversations, setConversations] = useState([]);
  const [selectedPhone, setSelectedPhone] = useState(null);
  const [thread, setThread] = useState([]);
  const [loading, setLoading] = useState(true);
  const [threadLoading, setThreadLoading] = useState(false);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const [forbidden, setForbidden] = useState(false);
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
  const messagesEndRef = useRef(null);
  const onSelectPhoneRef = useRef(onSelectPhone);
  onSelectPhoneRef.current = onSelectPhone;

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
        const { data } = await axios.get("/api/whatsapp/conversations");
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
          // First load: seed the watermark from the newest inbound rows —
          // history never toasts.
          try {
            const seed = await axios.get("/api/whatsapp/messages", {
              params: { direction: "inbound", per_page: MAX_FRESH_MESSAGES },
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
            if (toastOnArrival) {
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

  const fetchThread = useCallback(async (phone) => {
    if (!phone) return;
    setThreadLoading(true);
    try {
      const { data } = await axios.get("/api/whatsapp/messages", {
        params: { phone, per_page: 50 },
      });
      const rows = (data?.data || []).slice().reverse(); // oldest first
      for (const m of rows) knownIdsRef.current.add(m.id);
      setThread(rows);
    } catch (err) {
      if (err?.response?.status === 403) setForbidden(true);
    } finally {
      setThreadLoading(false);
    }
  }, []);

  const selectConversation = useCallback(
    (phone) => {
      setSelectedPhone(phone);
      if (compact) setMobileThread(true);
      onSelectPhoneRef.current?.(phone);
    },
    [compact]
  );

  // Initial load. The requested conversation (deep-link / notification
  // phone) wins when it matches a real conversation; otherwise fall back
  // to the first conversation.
  const requestedPhone = (initialPhone || "").replace(/\D/g, "");
  useEffect(() => {
    if (permsLoading || !canView) return;
    let cancelled = false;
    (async () => {
      const convs = await fetchConversations();
      if (!cancelled && convs && convs.length > 0) {
        const match =
          requestedPhone && convs.find((c) => c.phone === requestedPhone);
        selectConversation(match ? match.phone : convs[0].phone);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading, canView, fetchConversations]);

  // A new requested phone while already open (e.g. a second notification
  // click while the popup is up) selects that conversation too.
  useEffect(() => {
    if (!requestedPhone || conversations.length === 0) return;
    const match = conversations.find((c) => c.phone === requestedPhone);
    if (match && match.phone !== selectedPhone) {
      selectConversation(match.phone);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedPhone, conversations]);

  // Open the selected thread.
  useEffect(() => {
    if (selectedPhone) {
      fetchThread(selectedPhone);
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
  }, [selectedPhone, fetchThread]);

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

  // Keep the thread scrolled to the latest message.
  useEffect(() => {
    if (messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [thread.length]);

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
      fetchThread(selectedPhone);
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

  const selectedConv =
    conversations.find((c) => c.phone === selectedPhone) || null;

  return (
    <div
      className={`bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl overflow-hidden flex flex-col md:flex-row ${
        compact ? "min-h-[420px]" : "min-h-[480px]"
      } ${className}`}
    >
      {/* Conversations */}
      <div
        className={`w-full md:w-80 shrink-0 border-b md:border-b-0 md:border-r border-gray-200 dark:border-slate-700 flex flex-col bg-slate-50/60 dark:bg-slate-900/30 ${
          compact && mobileThread ? "hidden md:flex" : "flex"
        }`}
      >
        <div className="px-4 py-3 border-b border-gray-200 dark:border-slate-700 flex items-center justify-between gap-2">
          <span className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400">
            Conversations
          </span>
          <span className="text-xs font-semibold text-gray-400 dark:text-slate-500">
            {conversations.length}
          </span>
        </div>
        <div
          className={`overflow-y-auto flex-1 ${
            compact ? "max-h-[380px] md:max-h-[520px]" : "max-h-72 md:max-h-[560px]"
          }`}
        >
          {loading ? (
            <div className="p-4 text-sm text-gray-500 dark:text-slate-400">
              Loading conversations…
            </div>
          ) : conversations.length === 0 ? (
            <div className="p-4 text-sm text-gray-600 dark:text-slate-300">
              <p className="font-semibold text-gray-900 dark:text-slate-100">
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
              const isNew =
                c.last_direction === "inbound" &&
                c.last_message_id &&
                newIds.includes(c.last_message_id);
              return (
                <button
                  key={c.phone}
                  type="button"
                  onClick={() => selectConversation(c.phone)}
                  className={`w-full text-left px-3 py-3 border-b border-gray-100 dark:border-slate-700/60 hover:bg-white dark:hover:bg-slate-700/50 flex items-start gap-3 ${
                    active
                      ? "bg-emerald-50 dark:bg-emerald-900/25 border-l-4 border-l-emerald-500"
                      : "border-l-4 border-l-transparent"
                  }`}
                >
                  <span
                    className={`shrink-0 inline-grid h-10 w-10 place-items-center rounded-full text-sm font-bold ${
                      isNew
                        ? "bg-emerald-600 text-white"
                        : "bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-200"
                    }`}
                    aria-hidden="true"
                  >
                    {initialFor(c)}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="flex items-center justify-between gap-2">
                      <span
                        className={`text-sm truncate ${
                          isNew
                            ? "font-extrabold text-gray-900 dark:text-slate-100"
                            : "font-semibold text-gray-900 dark:text-slate-100"
                        }`}
                      >
                        {displayName(c)}
                      </span>
                      <span className="text-[11px] text-gray-400 dark:text-slate-500 shrink-0">
                        {formatListTime(c.last_message_timestamp)}
                      </span>
                    </span>
                    <span className="flex items-center justify-between gap-2 mt-0.5">
                      <span
                        className={`text-xs truncate ${
                          isNew
                            ? "font-semibold text-gray-700 dark:text-slate-200"
                            : "text-gray-500 dark:text-slate-400"
                        }`}
                      >
                        {c.last_direction === "outbound" ? "You: " : ""}
                        {snippetFor(c)}
                      </span>
                      {isNew && (
                        <span className="shrink-0 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500 text-white">
                          New
                        </span>
                      )}
                    </span>
                    <span className="block text-[11px] text-gray-400 dark:text-slate-500 mt-0.5">
                      +{c.phone} · {c.message_count} message
                      {c.message_count === 1 ? "" : "s"}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Thread */}
      <div
        className={`flex-1 flex flex-col min-w-0 ${
          compact && !mobileThread ? "hidden md:flex" : "flex"
        }`}
      >
        {!selectedConv ? (
          <div className="flex-1 flex items-center justify-center p-8 text-center text-sm text-gray-500 dark:text-slate-400">
            Select a conversation to read it and reply.
          </div>
        ) : (
          <>
            <div className="px-4 py-3 border-b border-gray-200 dark:border-slate-700 flex items-center gap-3">
              {compact && (
                <button
                  type="button"
                  onClick={() => setMobileThread(false)}
                  aria-label="Back to conversations"
                  className="md:hidden shrink-0 p-1.5 rounded-lg text-gray-500 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-700 cursor-pointer"
                >
                  <ArrowLeftIcon className="w-5 h-5" />
                </button>
              )}
              <span
                className="shrink-0 inline-grid h-9 w-9 place-items-center rounded-full bg-emerald-600 text-white text-sm font-bold"
                aria-hidden="true"
              >
                {initialFor(selectedConv)}
              </span>
              <div className="min-w-0 flex-1">
                <div className="font-bold text-sm text-gray-900 dark:text-slate-100 truncate">
                  {displayName(selectedConv)}
                </div>
                <div className="text-xs text-gray-500 dark:text-slate-400 truncate">
                  +{selectedConv.phone} · replies send from the linked shop
                  number
                </div>
              </div>
              <span className="text-xs text-gray-400 dark:text-slate-500 shrink-0">
                {selectedConv.message_count} message
                {selectedConv.message_count === 1 ? "" : "s"}
              </span>
            </div>

            <div
              className={`flex-1 overflow-y-auto p-4 space-y-2.5 bg-slate-50 dark:bg-slate-900/40 ${
                compact ? "max-h-[380px] md:max-h-[420px]" : "max-h-[420px] md:max-h-[460px]"
              }`}
            >
              {threadLoading && thread.length === 0 ? (
                <div className="text-sm text-gray-500 dark:text-slate-400">
                  Loading messages…
                </div>
              ) : thread.length === 0 ? (
                <div className="text-sm text-gray-500 dark:text-slate-400">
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
                        className={`max-w-[75%] rounded-2xl px-3.5 py-2.5 text-sm shadow-sm ${
                          inbound
                            ? "bg-white dark:bg-slate-700 text-gray-900 dark:text-slate-100 rounded-bl-md border border-gray-200 dark:border-slate-600"
                            : "bg-emerald-600 text-white rounded-br-md"
                        }`}
                      >
                        {m.message_type && m.message_type !== "text" && (
                          <div
                            className={`text-[11px] font-bold uppercase tracking-wide mb-1 ${
                              inbound
                                ? "text-gray-400 dark:text-slate-400"
                                : "text-emerald-100"
                            }`}
                          >
                            {m.message_type}
                          </div>
                        )}
                        <div className="whitespace-pre-wrap break-words leading-relaxed">
                          {m.body || snippetFor({ last_body: null, last_message_type: m.message_type })}
                        </div>
                        <div
                          className={`text-[11px] mt-1.5 flex items-center gap-1.5 ${
                            inbound ? "justify-start" : "justify-end"
                          } ${
                            inbound
                              ? "text-gray-400 dark:text-slate-400"
                              : "text-emerald-100"
                          }`}
                        >
                          <span>{formatMessageTime(m.message_timestamp)}</span>
                          {status?.label && (
                            <span className={statusToneClass(status.tone)}>
                              {status.label}
                            </span>
                          )}
                        </div>
                        {!inbound && m.status === "failed" && m.error && (
                          <div className="mt-1 text-[11px] text-rose-100 break-words">
                            {m.error}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            <div className="p-3 border-t border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800">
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
                    rows={2}
                    placeholder={`Reply to +${selectedConv.phone}… (Enter to send)`}
                    disabled={sending}
                    className="flex-1 resize-none rounded-xl border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm text-gray-900 dark:text-slate-100 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={handleSend}
                    disabled={sending || !reply.trim()}
                    className="h-10 px-4 rounded-xl text-sm font-semibold flex items-center gap-1.5 bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <PaperAirplaneIcon className="w-4 h-4" />
                    <span>{sending ? "Sending…" : "Send"}</span>
                  </button>
                </div>
              ) : (
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  You can read messages but not reply — replying needs the
                  whatsapp.manage permission.
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

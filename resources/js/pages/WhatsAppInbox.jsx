// WhatsApp Inbox — minimal visibility for Phase 1 received messages.
//
// Conversations come from GET /api/whatsapp/conversations, each thread from
// GET /api/whatsapp/messages?phone=<digits>, replies go through the existing
// POST /api/whatsapp/send. No AI, no assignment, no labels, no CRM features
// — those are Phase 2 and not approved. Text only for now: media messages
// show their type (the media endpoint needs auth, so no direct link).
//
// New-message indicator: while this page is open it polls every 10s and
// toasts new inbound arrivals. The sidebar badge counts inbound messages
// since this inbox was last opened (localStorage seen-total, see
// ClassicSidebar) — opening this page marks everything seen.
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { useNavigate } from "react-router-dom";
import { IconMessages as ChatBubbleLeftRightIcon, IconSend as PaperAirplaneIcon, IconRefresh as ArrowPathIcon, IconSettings as Cog6ToothIcon } from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions";
import { currentWhatsAppToastEnabled } from "@/utils/whatsappToastRule.js";
import { isWhatsAppLive } from "@/utils/whatsappLive.js";

const SEEN_TOTAL_KEY = "karobar_whatsapp_inbox_seen_total";

function formatTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  try {
    return new Date(n * 1000).toLocaleString();
  } catch {
    return "";
  }
}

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

export default function WhatsAppInbox() {
  const navigate = useNavigate();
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
  const [agentStatus, setAgentStatus] = useState(null);
  const [forbidden, setForbidden] = useState(false);

  const knownIdsRef = useRef(new Set());
  const toastedIdsRef = useRef(new Set());
  const [newIds, setNewIds] = useState([]);
  const messagesEndRef = useRef(null);

  const markSeen = useCallback((convs) => {
    const total = (convs || []).reduce(
      (n, c) => n + Number(c.inbound_count || 0),
      0
    );
    try {
      const prev = Number(localStorage.getItem(SEEN_TOTAL_KEY) || 0);
      if (total !== prev) {
        localStorage.setItem(SEEN_TOTAL_KEY, String(total));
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
        // New inbound arrivals while this page is open: toast once per
        // message id (the first load seeds the known set, it never toasts).
        const fresh = [];
        for (const c of convs) {
          if (
            c.last_direction === "inbound" &&
            c.last_message_id &&
            !knownIdsRef.current.has(c.last_message_id)
          ) {
            if (knownIdsRef.current.size > 0 && !toastedIdsRef.current.has(c.last_message_id)) {
              toastedIdsRef.current.add(c.last_message_id);
              fresh.push(c);
            }
            knownIdsRef.current.add(c.last_message_id);
          }
        }
        if (fresh.length) {
          // Phase 1D toast rule: default OFF on a counter terminal.
          for (const c of currentWhatsAppToastEnabled() ? fresh : []) {
            toast.success(
              `New WhatsApp message from ${displayName(c)}`,
              { duration: 6000 }
            );
          }
          setNewIds((prev) => [
            ...prev,
            ...fresh.map((c) => c.last_message_id),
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
    [markSeen]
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

  const fetchAgentStatus = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/whatsapp/status");
      setAgentStatus(data?.agent || null);
    } catch {
      setAgentStatus(null);
    }
  }, []);

  // Initial load.
  useEffect(() => {
    if (permsLoading || !canView) return;
    let cancelled = false;
    (async () => {
      const convs = await fetchConversations();
      if (!cancelled && convs && convs.length > 0) {
        setSelectedPhone(convs[0].phone);
      }
      fetchAgentStatus();
    })();
    return () => {
      cancelled = true;
    };
  }, [permsLoading, canView, fetchConversations, fetchAgentStatus]);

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
  useEffect(() => {
    if (permsLoading || !canView) return;
    const timer = setInterval(() => {
      fetchConversations({ silent: true });
      if (selectedPhone) fetchThread(selectedPhone);
    }, 10000);
    return () => clearInterval(timer);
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
      <div className="p-6">
        <div className="max-w-xl mx-auto bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl p-6 text-center">
          <ChatBubbleLeftRightIcon className="w-10 h-10 mx-auto text-gray-400" />
          <h1 className="mt-3 text-lg font-bold text-gray-900 dark:text-slate-100">
            WhatsApp Inbox
          </h1>
          <p className="mt-2 text-sm text-gray-600 dark:text-slate-300">
            You do not have permission to view WhatsApp messages
            (whatsapp.view). Ask an admin to grant it.
          </p>
        </div>
      </div>
    );
  }

  if (forbidden) {
    return (
      <div className="p-6">
        <div className="max-w-xl mx-auto bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl p-6 text-center">
          <h1 className="text-lg font-bold text-gray-900 dark:text-slate-100">
            WhatsApp Inbox
          </h1>
          <p className="mt-2 text-sm text-gray-600 dark:text-slate-300">
            The server refused access (403). Your role needs the whatsapp.view
            permission.
          </p>
        </div>
      </div>
    );
  }

  const selectedConv =
    conversations.find((c) => c.phone === selectedPhone) || null;
  // Single truth: Live = agent running AND session connected.
  const agentConnected = isWhatsAppLive(agentStatus);

  return (
    <div className="p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-slate-100 flex items-center gap-2">
            <ChatBubbleLeftRightIcon className="w-6 h-6 text-emerald-600" />
            WhatsApp Inbox
          </h1>
          <p className="text-sm text-gray-600 dark:text-slate-400">
            Messages received on the linked shop number, and replies sent from
            Karobar. New messages appear here automatically.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold ${
              agentConnected
                ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300"
                : "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300"
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                agentConnected ? "bg-emerald-500" : "bg-amber-500"
              }`}
            />
            {agentConnected
              ? `Connected${agentStatus?.user?.phone ? ` (+${agentStatus.user.phone})` : ""}`
              : "Agent not connected"}
          </span>
          <button
            type="button"
            onClick={() => {
              fetchConversations();
              if (selectedPhone) fetchThread(selectedPhone);
              fetchAgentStatus();
            }}
            className="h-9 px-3 text-xs font-semibold flex items-center gap-1 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
            title="Refresh now"
          >
            <ArrowPathIcon className="w-4 h-4" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => navigate("/settings")}
            className="h-9 px-3 text-xs font-semibold flex items-center gap-1 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
            title="Open WhatsApp Settings"
          >
            <Cog6ToothIcon className="w-4 h-4" />
            <span>WhatsApp Settings</span>
          </button>
        </div>
      </div>

      {!agentConnected && !loading && (
        <div className="mb-4 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-800 dark:text-amber-300">
          The WhatsApp agent is not connected right now — new customer
          messages will only arrive once it reconnects. Messages already
          received are still shown below. Check the WhatsApp Settings tab to
          reconnect.
        </div>
      )}

      <div className="bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl overflow-hidden flex flex-col md:flex-row min-h-[480px]">
        {/* Conversations */}
        <div className="w-full md:w-80 shrink-0 border-b md:border-b-0 md:border-r border-gray-200 dark:border-slate-700 flex flex-col">
          <div className="px-4 py-3 border-b border-gray-200 dark:border-slate-700 text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400">
            Conversations ({conversations.length})
          </div>
          <div className="overflow-y-auto flex-1 max-h-72 md:max-h-[560px]">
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
                    onClick={() => setSelectedPhone(c.phone)}
                    className={`w-full text-left px-4 py-3 border-b border-gray-100 dark:border-slate-700/60 hover:bg-gray-50 dark:hover:bg-slate-700/50 ${
                      active ? "bg-emerald-50 dark:bg-emerald-900/20" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-gray-900 dark:text-slate-100 truncate">
                        {displayName(c)}
                      </span>
                      <span className="text-[11px] text-gray-400 dark:text-slate-500 shrink-0">
                        {formatTime(c.last_message_timestamp)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <span className="text-xs text-gray-500 dark:text-slate-400 truncate">
                        {c.last_direction === "outbound" ? "You: " : ""}
                        {snippetFor(c)}
                      </span>
                      {isNew && (
                        <span className="shrink-0 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500 text-white">
                          New
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-gray-400 dark:text-slate-500 mt-0.5">
                      +{c.phone} · {c.message_count} message
                      {c.message_count === 1 ? "" : "s"}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Thread */}
        <div className="flex-1 flex flex-col min-w-0">
          {!selectedConv ? (
            <div className="flex-1 flex items-center justify-center p-8 text-center text-sm text-gray-500 dark:text-slate-400">
              Select a conversation to read it and reply.
            </div>
          ) : (
            <>
              <div className="px-4 py-3 border-b border-gray-200 dark:border-slate-700 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-bold text-sm text-gray-900 dark:text-slate-100 truncate">
                    {displayName(selectedConv)}
                  </div>
                  <div className="text-xs text-gray-500 dark:text-slate-400">
                    +{selectedConv.phone} · replies send from the linked shop
                    number
                  </div>
                </div>
                <span className="text-xs text-gray-400 dark:text-slate-500 shrink-0">
                  {selectedConv.message_count} message
                  {selectedConv.message_count === 1 ? "" : "s"}
                </span>
              </div>

              <div className="flex-1 overflow-y-auto p-4 space-y-3 max-h-[420px] md:max-h-[460px] bg-gray-50 dark:bg-slate-900/40">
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
                    return (
                      <div
                        key={m.id}
                        className={`flex ${inbound ? "justify-start" : "justify-end"}`}
                      >
                        <div
                          className={`max-w-[80%] rounded-2xl px-3.5 py-2.5 text-sm shadow-sm ${
                            inbound
                              ? "bg-white dark:bg-slate-700 text-gray-900 dark:text-slate-100 rounded-bl-sm border border-gray-200 dark:border-slate-600"
                              : "bg-emerald-600 text-white rounded-br-sm"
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
                          <div className="whitespace-pre-wrap break-words">
                            {m.body || snippetFor({ last_body: null, last_message_type: m.message_type })}
                          </div>
                          <div
                            className={`text-[11px] mt-1 text-right ${
                              inbound
                                ? "text-gray-400 dark:text-slate-400"
                                : "text-emerald-100"
                            }`}
                          >
                            {formatTime(m.message_timestamp)}
                            {!inbound && m.status && (
                              <span className="ml-1.5">
                                {m.status === "read"
                                  ? "✓✓ read"
                                  : m.status === "delivered"
                                  ? "✓✓"
                                  : m.status === "failed"
                                  ? "failed"
                                  : "✓ sent"}
                              </span>
                            )}
                            {m.status === "failed" && m.error && (
                              <span className="block text-left text-rose-200">
                                {m.error}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={messagesEndRef} />
              </div>

              <div className="p-3 border-t border-gray-200 dark:border-slate-700">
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
                      className="flex-1 resize-none rounded-xl border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-gray-900 dark:text-slate-100 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                    <button
                      type="button"
                      onClick={handleSend}
                      disabled={sending || !reply.trim()}
                      className="h-10 px-4 rounded-xl text-sm font-semibold flex items-center gap-1.5 bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed"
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
                {!agentConnected && canReply && (
                  <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                    The agent is not connected, so a reply will fail until it
                    reconnects — it is still recorded, and you can retry from
                    here.
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

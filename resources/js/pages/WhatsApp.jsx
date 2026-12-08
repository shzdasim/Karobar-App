// WhatsApp — ONE page for the shop WhatsApp number: connection + inbox.
//
// Top: the connection panel — the same WhatsAppSetting Control Center
// that used to live under Settings → Document Sharing → WhatsApp
// Integration (live status, QR / 8-digit pairing code, provider, country
// code, retention, risk disclosure, Start / Restart / Stop / Refresh QR).
// It is one component, rendered here only; the Settings tab now just links
// here. The panel is open while unlinked (the QR is the job) and collapsed
// once connected (the inbox is the primary content), and can always be
// expanded again. Its fields save through POST /api/settings, which only
// updates the keys sent — so the page posts the whatsapp_* fields only.
//
// Below: the inbox — conversations list, thread, reply box. Conversations
// come from GET /api/whatsapp/conversations, each thread from
// GET /api/whatsapp/messages?phone=<digits>, replies go through the existing
// POST /api/whatsapp/send. No AI, no assignment, no labels, no CRM features
// — those are Phase 2 and not approved. Text only for now: media messages
// show their type (the media endpoint needs auth, so no direct link).
//
// New-message indicator: while this page is open it polls every 10s and
// toasts new inbound arrivals. The Topbar badge counts inbound messages
// since this inbox was last opened (localStorage seen-total, see
// useWhatsAppUnread) — opening this page marks everything seen. The
// Topbar also toasts + desktop-notifies for arrivals while the user is on
// any OTHER page; it stays silent here so nothing notifies twice.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  ChatBubbleLeftRightIcon,
  PaperAirplaneIcon,
  ArrowPathIcon,
  QrCodeIcon,
  ChevronDownIcon,
} from "@heroicons/react/24/outline";
import { usePermissions } from "@/api/usePermissions";
import WhatsAppSetting from "@/components/settings/WhatsAppSetting.jsx";
import {
  MAX_FRESH_MESSAGES,
  displayNameForMessage,
} from "@/utils/whatsappFresh.js";

const SEEN_TOTAL_KEY = "karobar_whatsapp_inbox_seen_total";

// The WhatsApp fields WhatsAppSetting edits. The page loads them from
// GET /api/settings and saves ONLY these keys back (POST /api/settings
// updates just the keys present in the body).
const WHATSAPP_FORM_DEFAULTS = {
  whatsapp_enabled: false,
  whatsapp_provider: "local_agent",
  whatsapp_access_token: "",
  whatsapp_phone_number_id: "",
  whatsapp_business_account_id: "",
  whatsapp_api_version: "v21.0",
  whatsapp_api_url: "",
  whatsapp_default_country_code: "92",
  whatsapp_template_name: "",
  whatsapp_template_language: "en_US",
  whatsapp_auto_fallback: true,
  whatsapp_media_retention_days: 90,
};
const WHATSAPP_FORM_FIELDS = Object.keys(WHATSAPP_FORM_DEFAULTS);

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

export default function WhatsApp() {
  const { loading: permsLoading, has } = usePermissions();
  const canView = has("whatsapp.view");
  const canReply = has("whatsapp.manage");
  const canViewSettings = has("setting.view");
  const canManageSettings = has("setting.update");

  const [conversations, setConversations] = useState([]);
  const [selectedPhone, setSelectedPhone] = useState(null);
  const [searchParams] = useSearchParams();
  // Deep-link: a notification click lands on /whatsapp?phone=<digits> and
  // must open that conversation (digits only; anything else is ignored).
  const requestedPhone = (searchParams.get("phone") || "").replace(/\D/g, "");
  const [thread, setThread] = useState([]);
  const [loading, setLoading] = useState(true);
  const [threadLoading, setThreadLoading] = useState(false);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const [agentStatus, setAgentStatus] = useState(null);
  const [forbidden, setForbidden] = useState(false);

  // Connection panel (the WhatsAppSetting Control Center, rendered here
  // only). Form state for the whatsapp_* settings fields; loaded from
  // GET /api/settings and saved back with only those keys.
  const [waForm, setWaForm] = useState(WHATSAPP_FORM_DEFAULTS);
  const [waSettingsLoaded, setWaSettingsLoaded] = useState(false);
  const [waSaving, setWaSaving] = useState(false);
  const [connectionOpen, setConnectionOpen] = useState(true);
  const [connectionAutoSet, setConnectionAutoSet] = useState(false);
  const connectionPanelRef = useRef(null);
  const inboxRef = useRef(null);

  useEffect(() => {
    if (permsLoading || !canViewSettings) return;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await axios.get("/api/settings");
        if (cancelled) return;
        setWaForm((prev) => {
          const next = { ...prev };
          for (const k of WHATSAPP_FORM_FIELDS) {
            if (data?.[k] !== undefined && data?.[k] !== null) {
              if (k === "whatsapp_enabled" || k === "whatsapp_auto_fallback") {
                next[k] = Boolean(data[k]);
              } else if (k === "whatsapp_media_retention_days") {
                next[k] = Number(data[k]);
              } else {
                next[k] = data[k];
              }
            }
          }
          return next;
        });
        setWaSettingsLoaded(true);
      } catch {
        /* panel keeps defaults; the agent status pill still shows */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [permsLoading, canViewSettings]);

  // Once the agent status is known, collapse the panel when connected
  // (the inbox is the primary content) and keep it open while unlinked
  // (the QR is the job). Manual expand/collapse always wins afterwards.
  useEffect(() => {
    if (connectionAutoSet || agentStatus === null) return;
    setConnectionOpen(agentStatus?.status !== "connected");
    setConnectionAutoSet(true);
  }, [agentStatus, connectionAutoSet]);

  const handleSaveConnectionSettings = async () => {
    if (!canManageSettings || !waSettingsLoaded || waSaving) return;
    setWaSaving(true);
    try {
      const fd = new FormData();
      fd.append("whatsapp_enabled", waForm.whatsapp_enabled ? "1" : "0");
      fd.append("whatsapp_provider", waForm.whatsapp_provider || "local_agent");
      fd.append("whatsapp_access_token", waForm.whatsapp_access_token || "");
      fd.append("whatsapp_phone_number_id", waForm.whatsapp_phone_number_id || "");
      fd.append("whatsapp_business_account_id", waForm.whatsapp_business_account_id || "");
      fd.append("whatsapp_api_version", waForm.whatsapp_api_version || "v21.0");
      fd.append("whatsapp_api_url", waForm.whatsapp_api_url || "");
      fd.append("whatsapp_default_country_code", waForm.whatsapp_default_country_code || "92");
      fd.append("whatsapp_template_name", waForm.whatsapp_template_name || "");
      fd.append("whatsapp_template_language", waForm.whatsapp_template_language || "en_US");
      fd.append("whatsapp_auto_fallback", waForm.whatsapp_auto_fallback !== false ? "1" : "0");
      fd.append("whatsapp_media_retention_days", String(waForm.whatsapp_media_retention_days ?? 90));
      await axios.post("/api/settings", fd, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      toast.success("WhatsApp connection settings saved.");
    } catch (err) {
      toast.error(
        err?.response?.data?.message || "Could not save WhatsApp settings."
      );
    } finally {
      setWaSaving(false);
    }
  };

  const showConnectionPanel = () => {
    setConnectionOpen(true);
    if (connectionPanelRef.current) {
      connectionPanelRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  // Conversation-level "NEW" highlighting: the latest message id of each
  // conversation (unchanged behaviour — opening a thread clears it).
  const knownIdsRef = useRef(new Set());
  // Message-level fresh detection (same id-cursor approach as the Topbar
  // hook): the watermark is the highest inbound message id processed so
  // far; null = not seeded yet (first load seeds it, never toasts).
  const watermarkRef = useRef(null);
  const prevInboundTotalRef = useRef(null);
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
        const inboundTotal = (convs || []).reduce(
          (n, c) => n + Number(c.inbound_count || 0),
          0
        );
        // New inbound arrivals while this page is open: toast EACH message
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
            // Oldest first, so toasts read in arrival order.
            fresh.sort((a, b) => Number(a.id) - Number(b.id));
            for (const m of fresh) {
              toast.success(
                `New WhatsApp message from ${displayNameForMessage({
                  phone: m.phone,
                  display_name: names.get(String(m.phone)) || "",
                })}`,
                { duration: 6000 }
              );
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
        // Deep-link wins when it matches a real conversation; otherwise
        // fall back to the first conversation (previous behaviour).
        const match =
          requestedPhone && convs.find((c) => c.phone === requestedPhone);
        setSelectedPhone(match ? match.phone : convs[0].phone);
      }
      fetchAgentStatus();
    })();
    return () => {
      cancelled = true;
    };
  }, [permsLoading, canView, fetchConversations, fetchAgentStatus, requestedPhone]);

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
            WhatsApp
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
            WhatsApp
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
  const agentConnected = agentStatus?.status === "connected";

  return (
    <div className="p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-slate-100 flex items-center gap-2">
            <ChatBubbleLeftRightIcon className="w-6 h-6 text-emerald-600" />
            WhatsApp
          </h1>
          <p className="text-sm text-gray-600 dark:text-slate-400">
            Connection, QR linking and messages for the shop WhatsApp number
            — all in one place. New messages appear here automatically.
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
          {canViewSettings && (
            <button
              type="button"
              onClick={showConnectionPanel}
              className="h-9 px-3 text-xs font-semibold flex items-center gap-1 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
              title="Show the connection panel (QR code, link status, provider)"
            >
              <QrCodeIcon className="w-4 h-4" />
              <span>Connection</span>
            </button>
          )}
        </div>
      </div>

      {/* Connection panel — the WhatsAppSetting Control Center (same
          component Settings used to render; it lives here only now).
          Open while unlinked so the QR is prominent; collapsed once
          connected so the inbox is the primary content. */}
      {canViewSettings && (
        <div ref={connectionPanelRef} className="mb-4 scroll-mt-4">
          <button
            type="button"
            onClick={() => setConnectionOpen((v) => !v)}
            aria-expanded={connectionOpen}
            className="w-full flex items-center justify-between gap-2 px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm font-semibold text-gray-900 dark:text-slate-100 hover:bg-gray-50 dark:hover:bg-slate-700/60 text-left"
          >
            <span className="flex items-center gap-2 min-w-0">
              <QrCodeIcon className="w-5 h-5 text-emerald-600 shrink-0" />
              <span className="truncate">Connection &amp; linking</span>
              <span
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-semibold shrink-0 ${
                  agentConnected
                    ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300"
                    : "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300"
                }`}
              >
                {agentConnected
                  ? `Connected${agentStatus?.user?.phone ? ` (+${agentStatus.user.phone})` : ""}`
                  : "Not connected"}
              </span>
            </span>
            <span className="flex items-center gap-2 shrink-0 text-xs text-gray-500 dark:text-slate-400">
              <span>{connectionOpen ? "Hide" : "Show QR & settings"}</span>
              <ChevronDownIcon
                className={`w-4 h-4 transition-transform ${connectionOpen ? "rotate-180" : ""}`}
              />
            </span>
          </button>
          {connectionOpen && (
            <div className="mt-3">
              <WhatsAppSetting
                form={waForm}
                setForm={setWaForm}
                canUpdate={canManageSettings}
                disableInputs={!canManageSettings}
              />
              {canManageSettings && (
                <div className="mt-3 flex items-center justify-end gap-3">
                  <span className="text-xs text-gray-500 dark:text-slate-400">
                    Saves the provider, country code, retention and fallback
                    settings above.
                  </span>
                  <button
                    type="button"
                    onClick={handleSaveConnectionSettings}
                    disabled={!waSettingsLoaded || waSaving}
                    className="h-9 px-4 rounded-xl text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {waSaving ? "Saving…" : "Save connection settings"}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!agentConnected && !loading && (
        <div className="mb-4 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-800 dark:text-amber-300">
          The WhatsApp agent is not connected right now — new customer
          messages will only arrive once it reconnects. Messages already
          received are still shown below. Use the connection panel at the
          top of this page to scan the QR code and reconnect.
        </div>
      )}

      <div ref={inboxRef} className="bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl overflow-hidden flex flex-col md:flex-row min-h-[480px]">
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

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
// Below: the inbox — the shared WhatsAppInbox component (conversations
// list, thread, reply box), the same component the Topbar popup card
// renders. The ?phone= deep-link still works here: a notification click
// used to land on /whatsapp?phone=<digits> and must open that
// conversation (digits only; anything else is ignored). Direct navigation
// and bookmarks keep working — the popup is the quick path, this page is
// the full one.
//
// The inbox owns the 10s poll, the per-message arrival toasts and marking
// everything seen (see WhatsAppInbox.jsx). The Topbar badge counts inbound
// messages since this inbox was last opened (localStorage seen-total, see
// useWhatsAppUnread) — opening this page marks everything seen. The
// Topbar also toasts + desktop-notifies for arrivals while the user is on
// any OTHER page; it stays silent here so nothing notifies twice.
import React, { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  ChatBubbleLeftRightIcon,
  ArrowPathIcon,
  QrCodeIcon,
  ChevronDownIcon,
} from "@heroicons/react/24/outline";
import { usePermissions } from "@/api/usePermissions";
import WhatsAppSetting from "@/components/settings/WhatsAppSetting.jsx";
import WhatsAppInbox from "@/components/WhatsAppInbox.jsx";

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

export default function WhatsApp() {
  const { loading: permsLoading, has } = usePermissions();
  const canView = has("whatsapp.view");
  const canViewSettings = has("setting.view");
  const canManageSettings = has("setting.update");

  const [searchParams] = useSearchParams();
  // Deep-link: a notification click used to land on /whatsapp?phone=
  // <digits> and must open that conversation (digits only; anything else
  // is ignored). Notification clicks now open the Topbar popup instead,
  // but direct navigation / bookmarks keep this working.
  const requestedPhone = (searchParams.get("phone") || "").replace(/\D/g, "");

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

  const fetchAgentStatus = async () => {
    try {
      const { data } = await axios.get("/api/whatsapp/status");
      setAgentStatus(data?.agent || null);
    } catch {
      setAgentStatus(null);
    }
  };

  // Initial load: agent status only — the inbox loads itself.
  useEffect(() => {
    if (permsLoading || !canView) return;
    fetchAgentStatus().catch((err) => {
      if (err?.response?.status === 403) setForbidden(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading, canView]);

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
              fetchAgentStatus();
              window.dispatchEvent(new CustomEvent("whatsapp-inbox-refresh"));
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

      {agentStatus !== null && !agentConnected && (
        <div className="mb-4 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-800 dark:text-amber-300">
          The WhatsApp agent is not connected right now — new customer
          messages will only arrive once it reconnects. Messages already
          received are still shown below. Use the connection panel at the
          top of this page to scan the QR code and reconnect.
        </div>
      )}

      {/* Inbox — the shared component (also rendered by the Topbar popup
          card). The ?phone= deep-link above selects the conversation. */}
      <WhatsAppInbox initialPhone={requestedPhone} />
    </div>
  );
}

// WhatsApp page — two tabs (2026-12-12, Malik: "bring whatsapp
// connection setting to our sidebar whatsapp with two tabs one inbox
// other settings").
//
// Inbox tab: the full WhatsApp inbox, full-screen — the shared
// WhatsAppInbox component (conversations list, thread, reply box), the
// same component the Topbar popup card renders. Behaviour unchanged.
//
// Settings tab (?tab=settings): the existing connection settings
// component (link/QR/pair code, agent start/stop/restart, Phone sync
// + old-messages sync), hosted standalone by WhatsAppSettingsTab. The
// same component still renders in Settings → Document Sharing →
// WhatsApp Integration — both places edit the same settings, neither
// duplicates the other's logic.
//
// The ?phone= deep-link still works: a notification click used to land
// on /whatsapp?phone=<digits> and must open that conversation (digits
// only; anything else is ignored) — it implies the Inbox tab. Direct
// navigation and bookmarks keep working — the popup is the quick path,
// this page is the full one.
//
// The inbox owns the 10s poll, the per-message arrival toasts and marking
// everything seen (see WhatsAppInbox.jsx). The Topbar badge counts inbound
// messages since this inbox was last opened (localStorage seen-total, see
// useWhatsAppUnread) — opening this page marks everything seen. The
// Topbar also toasts + desktop-notifies for arrivals while the user is on
// any OTHER page; it stays silent here so nothing notifies twice.
//
// The header still shows the agent's connection state (from
// GET /api/whatsapp/status) — a read-only pill, not a connection panel:
// when it is not connected, the banner points at the Settings tab,
// where the linking UI lives.
import React, { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import axios from "axios";
import {
  ChatBubbleLeftRightIcon,
  ArrowPathIcon,
  Cog6ToothIcon,
  InboxIcon,
} from "@heroicons/react/24/outline";
import { usePermissions } from "@/api/usePermissions";
import WhatsAppInbox from "@/components/WhatsAppInbox.jsx";
import WhatsAppSettingsTab from "@/components/WhatsAppSettingsTab.jsx";

export default function WhatsApp() {
  const { loading: permsLoading, has } = usePermissions();
  const canView = has("whatsapp.view");

  const [searchParams, setSearchParams] = useSearchParams();
  // Deep-link: a notification click used to land on /whatsapp?phone=
  // <digits> and must open that conversation (digits only; anything else
  // is ignored). Notification clicks now open the Topbar popup instead,
  // but direct navigation / bookmarks keep this working.
  const requestedPhone = (searchParams.get("phone") || "").replace(/\D/g, "");
  // Tab state lives in the URL (?tab=settings) so deep links and the
  // browser back button work. A ?phone= deep-link always means Inbox.
  const activeTab =
    searchParams.get("tab") === "settings" && !requestedPhone
      ? "settings"
      : "inbox";
  const selectTab = (tab) => {
    const next = new URLSearchParams(searchParams);
    if (tab === "settings") {
      next.set("tab", "settings");
      next.delete("phone");
    } else {
      next.delete("tab");
    }
    setSearchParams(next);
  };

  const [agentStatus, setAgentStatus] = useState(null);
  const [forbidden, setForbidden] = useState(false);

  const fetchAgentStatus = async () => {
    try {
      const { data } = await axios.get("/api/whatsapp/status");
      setAgentStatus(data?.agent || null);
    } catch {
      setAgentStatus(null);
    }
  };

  // Initial load: agent status only — the inbox loads itself.
  // Re-polled every 10s while the page is open (same cadence as the
  // popup's own status poll and the inbox poll): the history-sync banner
  // needs live state to move from "Syncing chats…" to "Synced …", and the
  // connected pill stays honest without a manual Refresh.
  useEffect(() => {
    if (permsLoading || !canView) return;
    fetchAgentStatus().catch((err) => {
      if (err?.response?.status === 403) setForbidden(true);
    });
    const timer = setInterval(fetchAgentStatus, 10000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading, canView]);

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
            Messages for the shop WhatsApp number — new messages appear
            here automatically. Connection &amp; linking are in the
            Settings tab.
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
          <button
            type="button"
            onClick={() => selectTab("settings")}
            className="h-9 px-3 text-xs font-semibold flex items-center gap-1 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
            title="Connection, QR linking, phone sync and provider settings"
          >
            <Cog6ToothIcon className="w-4 h-4" />
            <span>Connection settings</span>
          </button>
        </div>
      </div>

      {/* Inbox / Settings tabs — WhatsApp green active underline, like
          WhatsApp Web's own navigation. Tab state is in the URL. */}
      <div
        role="tablist"
        aria-label="WhatsApp"
        className="flex items-center gap-1 mb-4 border-b border-[#D1D7DB] dark:border-[#222E35]"
      >
        {[
          { id: "inbox", label: "Inbox", Icon: InboxIcon },
          { id: "settings", label: "Settings", Icon: Cog6ToothIcon },
        ].map(({ id, label, Icon }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => selectTab(id)}
              className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-semibold border-b-[3px] -mb-px transition-colors ${
                active
                  ? "border-[#25D366] text-[#008069] dark:text-[#25D366]"
                  : "border-transparent text-gray-500 dark:text-slate-400 hover:text-gray-800 dark:hover:text-slate-200"
              }`}
            >
              <Icon className="w-[18px] h-[18px]" />
              {label}
            </button>
          );
        })}
      </div>

      {agentStatus !== null && !agentConnected && activeTab === "inbox" && (
        <div className="mb-4 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-800 dark:text-amber-300">
          The WhatsApp agent is not connected right now — new customer
          messages will only arrive once it reconnects. Messages already
          received are still shown below. To link the shop number, open the{" "}
          <button
            type="button"
            onClick={() => selectTab("settings")}
            className="font-semibold underline underline-offset-2 hover:text-amber-900 dark:hover:text-amber-200"
          >
            Settings tab
          </button>{" "}
          and scan the QR code there.
        </div>
      )}

      {activeTab === "settings" ? (
        <WhatsAppSettingsTab />
      ) : (
        /* Inbox — the shared component (also rendered by the Topbar popup
           card). The ?phone= deep-link above selects the conversation.
           historySync comes from this page's own /status poll (above) so
           the inbox can show the link-time sync banner without adding a
           polling loop of its own. */
        <WhatsAppInbox
          initialPhone={requestedPhone}
          historySync={agentStatus?.history_sync ?? null}
        />
      )}
    </div>
  );
}

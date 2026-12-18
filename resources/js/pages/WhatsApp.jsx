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
import { WhatsAppCallsTab, WhatsAppStatusTab } from "@/components/WhatsAppCallsStatus.jsx";
import { WaNavButton, WaTabBar } from "@/components/WhatsAppIos.jsx";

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
  // iPhone tab bar (2026-12-18, Malik): Chats / Calls / Status /
  // Settings. ?tab=calls|status|settings deep-links; ?phone= = Chats.
  const requestedTab = searchParams.get("tab");
  const activeTab = !requestedPhone && ["calls", "status", "settings"].includes(requestedTab)
    ? requestedTab
    : "inbox";
  const selectTab = (tab) => {
    const next = new URLSearchParams(searchParams);
    if (tab === "inbox") next.delete("tab");
    else { next.set("tab", tab); next.delete("phone"); }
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
    <div className="wa-ios p-3 md:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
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
          <button type="button" aria-label="Refresh chats" title="Refresh chats" onClick={() => { fetchAgentStatus(); window.dispatchEvent(new CustomEvent("whatsapp-inbox-refresh")); }} className="h-[34px] w-[34px] rounded-full bg-[rgba(120,120,128,.12)] dark:bg-[rgba(120,120,128,.24)] text-[#008069] dark:text-[#25D366] inline-flex items-center justify-center cursor-pointer"><ArrowPathIcon className="w-[19px] h-[19px]" /></button>
          <WaNavButton icon="settings" label="Connection settings" onClick={() => selectTab("settings")} />
        </div>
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
        <>
          <h2 className="px-1 pb-2 text-[34px] leading-10 font-bold tracking-tight text-[#111B21] dark:text-white">Settings</h2>
          <WhatsAppSettingsTab />
        </>
      ) : activeTab === "calls" ? (
        <WhatsAppCallsTab />
      ) : activeTab === "status" ? (
        <WhatsAppStatusTab />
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
      <WaTabBar active={activeTab} onSelect={selectTab} tabs={[
        { id: "inbox", label: "Chats", icon: "chats" },
        { id: "calls", label: "Calls", icon: "calls" },
        { id: "status", label: "Status", icon: "status" },
        { id: "settings", label: "Settings", icon: "settings" },
      ]} />
    </div>
  );
}

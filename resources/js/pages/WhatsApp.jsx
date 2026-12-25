// WhatsApp page — WhatsApp Business iPhone tabs (2026-12-18, Malik's
// screenshots): Updates / Calls / Tools / Chats / Settings in the
// floating pill tab bar, Chats by default, on the grouped #F2F2F7
// background with large titles and rounded cards.
//
// Chats: the full WhatsApp inbox — the shared WhatsAppInbox component
// (conversations list, thread, reply box), the same component the
// Topbar popup card renders. Behaviour unchanged. Updates hosts the
// existing Status component; Tools hosts WhatsAppToolsTab; Settings
// (?tab=settings) hosts the connection settings component (link/QR/
// pair code, agent start/stop/restart, Phone sync + old-messages
// sync) via WhatsAppSettingsTab — the same component still renders in
// Settings → Document Sharing → WhatsApp Integration, neither place
// duplicates the other's logic.
//
// Legacy deep-links keep working: ?tab=status lands on Updates and
// ?tab=inbox on Chats. The ?phone= deep-link still works too: a
// notification click used to land on /whatsapp?phone=<digits> and must
// open that conversation (digits only; anything else is ignored) — it
// implies Chats. The popup is the quick path, this page is the full one.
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
import React, { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import axios from "axios";
import { IconMessages as ChatBubbleLeftRightIcon, IconRefresh as ArrowPathIcon } from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions";
import WhatsAppInbox from "@/components/WhatsAppInbox.jsx";
import { startVisibilityPoll } from "@/utils/visibilityPoll.js";
import WhatsAppSettingsTab from "@/components/WhatsAppSettingsTab.jsx";
import WhatsAppBotDrafts from "@/components/WhatsAppBotDrafts.jsx";
// Email (SMTP) settings live in global Settings (Malik, 2026-12-25).
// Outer module tabs: WhatsApp | Settings. The WhatsApp tab keeps the
// iPhone Updates/Calls/Tools/Chats bar; Settings is WhatsApp-only.
const PAGE_TABS = WA_TABS.filter((t) => t.id !== "settings");
import WhatsAppToolsTab from "@/components/WhatsAppToolsTab.jsx";
import { WhatsAppCallsTab, WhatsAppStatusTab } from "@/components/WhatsAppCallsStatus.jsx";
import { WA_TABS, WaLargeTitle, WaNavButton, WaTabBar, WaTabPanel } from "@/components/WhatsAppIos.jsx";

export default function WhatsApp() {
  const { loading: permsLoading, has } = usePermissions();
  const canView = has("whatsapp.view");

  const [searchParams, setSearchParams] = useSearchParams();
  // Deep-link: a notification click used to land on /whatsapp?phone=
  // <digits> and must open that conversation (digits only; anything else
  // is ignored). Notification clicks now open the Topbar popup instead,
  // but direct navigation / bookmarks keep this working.
  const requestedPhone = (searchParams.get("phone") || "").replace(/\D/g, "");
  // Tab state lives in the URL (?tab=tools) so deep links and the
  // browser back button work. WhatsApp Business iPhone order:
  // Updates / Calls / Tools / Chats / Settings, Chats by default.
  // Legacy links map across: ?tab=status -> Updates, ?tab=inbox ->
  // Chats. A ?phone= deep-link always means Chats.
  const requestedTab = searchParams.get("tab");
  const legacyTab = { status: "updates", inbox: "chats" }[requestedTab] || requestedTab;
  const activeTab = !requestedPhone && WA_TABS.some((t) => t.id === legacyTab)
    ? legacyTab
    : "chats";
  // Mobile tab behaviour: visited tabs stay mounted (scroll + state
  // survive switching, like iPhone), and the enter direction follows
  // tab order (forward = push, backward = pop).
  const [visitedTabs, setVisitedTabs] = useState(() => new Set([activeTab]));
  const [tabDirection, setTabDirection] = useState("tab");
  const prevTabRef = useRef(activeTab);
  useEffect(() => {
    setVisitedTabs((prev) => (prev.has(activeTab) ? prev : new Set(prev).add(activeTab)));
    const from = WA_TABS.findIndex((t) => t.id === prevTabRef.current);
    const to = WA_TABS.findIndex((t) => t.id === activeTab);
    if (prevTabRef.current !== activeTab) setTabDirection(to > from ? "push" : "pop");
    prevTabRef.current = activeTab;
  }, [activeTab]);
  const selectTab = (tab) => {
    const next = new URLSearchParams(searchParams);
    if (tab === "chats") next.delete("tab");
    else { next.set("tab", tab); next.delete("phone"); }
    setSearchParams(next);
  };

  useEffect(() => {
    const openChats = () => selectTab("chats");
    const openTools = () => selectTab("tools");
    window.addEventListener("whatsapp-open-chats", openChats);
    window.addEventListener("whatsapp-open-chats-compose", openChats);
    window.addEventListener("whatsapp-open-tools", openTools);
    return () => { window.removeEventListener("whatsapp-open-chats", openChats); window.removeEventListener("whatsapp-open-chats-compose", openChats); window.removeEventListener("whatsapp-open-tools", openTools); };
  }, [searchParams]);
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
    const stopPoll = startVisibilityPoll(fetchAgentStatus, 10000);
    return () => stopPoll();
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
    <div className="wa-ios wa-page-shell bg-[#F2F2F7] dark:bg-black">
      {/* Slim monochrome status row: honest connection pill (semantic
          dot only), refresh, and the Settings shortcut. */}
      <div className="flex shrink-0 items-center gap-2 px-4 pt-3" role="tablist" aria-label="WhatsApp">
        {[["whatsapp", "WhatsApp"], ["settings", "Settings"]].map(([id, label]) => {
          const isActive = id === "settings" ? activeTab === "settings" : activeTab !== "settings";
          return (
            <button key={id} type="button" role="tab" aria-selected={isActive}
              onClick={() => selectTab(id === "settings" ? "settings" : "chats")}
              className={`px-4 py-2 rounded-full text-sm font-semibold cursor-pointer ${isActive ? "bg-black text-white dark:bg-white dark:text-black" : "bg-white/85 dark:bg-[#1C1C1E]/85 text-black dark:text-white shadow-sm"}`}>
              {label}
            </button>
          );
        })}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-2">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-white/85 dark:bg-[#1C1C1E]/85 text-black dark:text-white shadow-sm backdrop-blur-xl">
            <span
              className={`w-2 h-2 rounded-full ${
                agentConnected ? "bg-[#25D366]" : "bg-amber-500"
              }`}
            />
            {agentConnected
              ? `Connected${agentStatus?.user?.phone ? ` (+${agentStatus.user.phone})` : ""}`
              : "Agent not connected"}
          </span>
          <button type="button" aria-label="Refresh chats" title="Refresh chats" onClick={() => { fetchAgentStatus(); window.dispatchEvent(new CustomEvent("whatsapp-inbox-refresh")); }} className="h-[34px] w-[34px] rounded-full bg-[rgba(120,120,128,.12)] dark:bg-[rgba(120,120,128,.24)] text-black dark:text-white inline-flex items-center justify-center cursor-pointer"><ArrowPathIcon className="w-[19px] h-[19px]" /></button>
          <WaNavButton icon="settings" label="Connection settings" onClick={() => selectTab("settings")} />
        </div>
      </div>

      {agentStatus !== null && !agentConnected && activeTab === "chats" && (
        <div className="mx-4 mb-3 shrink-0 p-4 rounded-[20px] bg-white dark:bg-[#1C1C1E] text-[14px] leading-5 text-black dark:text-white">
          The WhatsApp agent is not connected right now — new customer
          messages will only arrive once it reconnects. Messages already
          received are still shown below. To link the shop number, open the{" "}
          <button
            type="button"
            onClick={() => selectTab("settings")}
            className="font-semibold underline underline-offset-2 cursor-pointer"
          >
            Settings tab
          </button>{" "}
          and scan the QR code there.
        </div>
      )}

      {visitedTabs.has("updates") && (
        <WaTabPanel active={activeTab === "updates"} direction={tabDirection}
          testId="whatsapp-page-updates" className="wa-page-panel bg-white dark:bg-black">
          <div className="wa-page-column"><WhatsAppStatusTab /></div>
        </WaTabPanel>
      )}
      {visitedTabs.has("calls") && (
        <WaTabPanel active={activeTab === "calls"} direction={tabDirection}
          testId="whatsapp-page-calls" className="wa-page-panel bg-white dark:bg-black">
          <div className="wa-page-column"><WhatsAppCallsTab /></div>
        </WaTabPanel>
      )}
      {visitedTabs.has("tools") && (
        <WaTabPanel active={activeTab === "tools"} direction={tabDirection}
          testId="whatsapp-page-tools" className="wa-page-panel bg-[#F2F2F7] dark:bg-black">
          <div className="wa-page-column"><WhatsAppToolsTab onNavigateTab={selectTab} /></div>
        </WaTabPanel>
      )}
      <WaTabPanel active={activeTab === "chats"} direction={tabDirection} testId="whatsapp-page-chats" className="wa-page-panel overflow-hidden flex flex-col bg-white dark:bg-black">
        <WhatsAppBotDrafts />
        <WhatsAppInbox className="min-h-0 flex-1"
          initialPhone={requestedPhone}
          historySync={agentStatus?.history_sync ?? null}
        />
      </WaTabPanel>
      {visitedTabs.has("settings") && (
        <WaTabPanel active={activeTab === "settings"} direction={tabDirection}
          testId="whatsapp-page-settings" className="wa-page-panel bg-[#F2F2F7] dark:bg-black">
          <div className="wa-page-column"><WaLargeTitle title="Settings" />
          <WhatsAppSettingsTab onNavigateTab={selectTab} /></div>
        </WaTabPanel>
      )}
      {activeTab !== "settings" && (<WaTabBar active={activeTab} onSelect={selectTab} tabs={PAGE_TABS} className={activeTab === "chats" || activeTab === "calls" || activeTab === "updates" ? "bg-white dark:bg-black" : "bg-[#F2F2F7] dark:bg-black"} />)}
    </div>
  );
}

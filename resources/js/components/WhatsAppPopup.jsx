// WhatsAppPopup — notification dropdown anchored below the Topbar
// WhatsApp icon (2026-12-08, popup-notification-panel).
//
// Modern web apps (GitHub, Slack, LinkedIn, Facebook) open notification
// centres as a dropdown popover under the trigger — NOT as a full-height
// side drawer. Malik asked for exactly that: ~380px wide (his 360–400px
// range, centre of the 320–420px consensus), 8px below the icon, right
// edges aligned, scale .96 + translateY(−4px) + fade ~200ms from the
// top-right corner, internal scroll, no backdrop/scrim and NO body scroll
// lock (a dropdown never blocks the rest of the app).
//
// Position is measured from the anchor button's rect (Topbar passes
// anchorRef={whatsappBtnRef}); re-measured on open and on resize/scroll
// while open, clamped so it never goes off-screen. Narrow widths
// (≤600px): pinned under the bar, 8px from both screen edges, full
// available width. The old anchored-dropdown version (commit f323e89,
// 920px wide) was read for the clamp approach — NOT restored: the width,
// palette and container are Malik's current design, not that one.
//
// Inside, the panel keeps the single-column flow (list → tap → thread
// with Back, composer pinned) and Malik's WhatsApp Business iPhone
// design (2026-12-18 screenshots): slim monochrome header, grouped
// #F2F2F7 scrolling panels with large titles/rounded cards, and the
// floating white-blur pill tab bar — Updates / Calls / Tools / Chats /
// Settings, Chats by default, same tabs as the full page. Escape /
// X / click-outside / toggle close it; focus returns to the icon.
//
// The header pill is LIVE state, not a label: "Live" only when the agent
// is running AND a session is connected (GET /api/whatsapp/status —
// agent.running + agent.connected; see utils/whatsappLive.js). Anything
// else shows the honest state ("Not linked" when the agent is up but no
// session, "Agent stopped" when it is down, "Offline" when the status
// fetch itself failed). It is fetched on open and re-fetched every 10s
// while open, matching the inbox poll — the popup owns this one poll loop.
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import { IconX as XMarkIcon, IconExternalLink as ArrowTopRightOnSquareIcon } from "@tabler/icons-react";
import WhatsAppInbox from "./WhatsAppInbox.jsx";
import WhatsAppToolsTab from "./WhatsAppToolsTab.jsx";
import { WhatsAppCallsTab, WhatsAppStatusTab } from "./WhatsAppCallsStatus.jsx";
import { WA_TABS, WaLargeTitle, WaTabBar, WaTabPanel } from "./WhatsAppIos.jsx";
import { resolveWhatsAppLivePill } from "@/utils/whatsappLive.js";

// Malik asked for 360–400px; 380px is the centre of that range and of the
// 320–420px consensus in the research (NOTES.md §0).
const PANEL_WIDTH = 380;
const PANEL_GAP = 8;
const PANEL_MAX_HEIGHT = 640;
const NARROW_BREAKPOINT = 600;

export default function WhatsAppPopup({
  open,
  initialPhone = "",
  anchorRef,
  onClose,
  onOpenFullPage,
  pendingDocument = null,
  onPendingDocumentConsumed,
}) {
  const navigate = useNavigate();
  const panelRef = useRef(null);
  const wasOpenRef = useRef(false);
  const [pos, setPos] = useState({
    top: 64,
    right: 8,
    left: null,
    width: PANEL_WIDTH,
    height: PANEL_MAX_HEIGHT,
  });

  // Same WhatsApp Business iPhone sections as the full page
  // (2026-12-18, Malik's screenshots): Updates / Calls / Tools /
  // Chats / Settings, Chats by default (Updates hosts the existing
  // Status component). A phone deep-link or a pending document always
  // means Chats. Visited panels stay mounted (hidden) so scroll/thread
  // state survives tab switches, like iPhone; the inbox stays mounted
  // for its poll/toasts/badge.
  const [activeTab, setActiveTab] = useState("chats");
  const [visitedTabs, setVisitedTabs] = useState(() => new Set(["chats"]));
  const [tabDirection, setTabDirection] = useState("tab");
  const selectTab = (tab) => {
    setActiveTab((prev) => {
      const from = WA_TABS.findIndex((t) => t.id === prev);
      const to = WA_TABS.findIndex((t) => t.id === tab);
      if (prev !== tab) setTabDirection(to > from ? "push" : "pop");
      return tab;
    });
    setVisitedTabs((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
  };
  useEffect(() => {
    if (open && (initialPhone || pendingDocument)) selectTab("chats");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPhone, pendingDocument]);

  useEffect(() => {
    if (!open) return;
    const openChats = () => selectTab("chats");
    const openTools = () => selectTab("tools");
    window.addEventListener("whatsapp-open-chats", openChats);
    window.addEventListener("whatsapp-open-chats-compose", openChats);
    window.addEventListener("whatsapp-open-tools", openTools);
    return () => { window.removeEventListener("whatsapp-open-chats", openChats); window.removeEventListener("whatsapp-open-chats-compose", openChats); window.removeEventListener("whatsapp-open-tools", openTools); };
  }, [open]);

  // Measure the anchor button and place the dropdown under it,
  // right-aligned. Re-measure on open, on resize, and on scroll (the
  // Topbar is sticky, so a scroll can move the anchor). Clamped so the
  // panel never goes off-screen: right edge ≥ 8px from the viewport edge,
  // bottom edge ≥ 16px above the viewport bottom.
  // NOTE: clientWidth/clientHeight, NOT window.innerWidth/innerHeight —
  // innerWidth includes the 15px vertical scrollbar, which put the panel
  // 15px left of the icon (measured live 2026-12-08).
  useEffect(() => {
    if (!open) return;
    const measure = () => {
      const rect = anchorRef?.current?.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const top = rect ? rect.bottom + PANEL_GAP : 64;
      const height = Math.max(
        440,
        Math.min(PANEL_MAX_HEIGHT, vh - top - 16, vh - 16)
      );
      if (vw <= NARROW_BREAKPOINT) {
        // Narrow: pinned under the bar, 8px from both screen edges.
        setPos({ top, right: null, left: 8, width: vw - 16, height });
        return;
      }
      const width = Math.min(PANEL_WIDTH, vw - 16);
      const right = rect ? Math.max(8, vw - rect.right) : 8;
      setPos({ top, right, left: null, width, height });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, anchorRef]);

  // Live-pill state (GET /api/whatsapp/status, agent.running +
  // agent.connected — see utils/whatsappLive.js). Fetched when the panel
  // opens and every 10s while it stays open; a failed fetch leaves the
  // agent null, which the helper renders as "Offline", never "Live".
  const [agentStatus, setAgentStatus] = useState(null);
  const [agentStatusLoaded, setAgentStatusLoaded] = useState(false);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const fetchStatus = async () => {
      try {
        const { data } = await axios.get("/api/whatsapp/status");
        if (!cancelled) {
          setAgentStatus(data?.agent ?? null);
          setAgentStatusLoaded(true);
        }
      } catch {
        if (!cancelled) {
          setAgentStatus(null);
          setAgentStatusLoaded(true);
        }
      }
    };
    fetchStatus();
    const timer = setInterval(fetchStatus, 10000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open]);

  // Close on Escape (focus returns to the trigger, per the dropdown
  // pattern — a dropdown must never trap the user). While a
  // drag-and-drop send modal (contact picker / send confirmation) is
  // open above the popup, Escape belongs to THAT modal: the popup must
  // not close underneath it, or the thread the document was just sent
  // to would vanish on the very keypress that dismisses the modal.
  useEffect(() => {
    if (!open) return;
    const onEsc = (e) => {
      if (e.key === "Escape") {
        if (document.querySelector(
          '[data-testid="document-send-confirm"], [data-testid="document-contact-picker"], [data-testid="whatsapp-action-modal"], [data-testid="whatsapp-status-viewer"], [data-testid="whatsapp-status-compose"], [data-testid="whatsapp-sheet"], [data-testid="whatsapp-action-sheet"]'
        )) {
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [open, onClose]);

  // Close on click-outside (excluding the Topbar WhatsApp toggle button).
  // No backdrop/scrim and no body scroll lock — a dropdown does not have
  // them; the rest of the app stays usable while the panel is open.
  // The same carve-out as Escape: a mousedown on a drag-and-drop send
  // modal (portalled to document.body, above this panel) must not close
  // the popup — Cancel / backdrop clicks in the confirmation modal would
  // otherwise close the popup underneath it too. A drop itself ends with
  // mouseup, never mousedown, so it can never close the popup mid-drop.
  useEffect(() => {
    if (!open) return undefined;
    let cancelPendingClose = null;
    const onDown = (e) => {
      const target = e.target;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      if (
        target?.closest?.(
          '[data-testid="document-send-confirm"], [data-testid="document-contact-picker"], [data-testid="whatsapp-action-modal"], [data-testid="whatsapp-status-viewer"], [data-testid="whatsapp-status-compose"], [data-testid="whatsapp-sheet"], [data-testid="whatsapp-action-sheet"]'
        )
      ) {
        return;
      }

      // Grabbing a document starts with a mousedown OUTSIDE this popup,
      // before HTML5 dragstart. Closing here was Malik's bug: the popup
      // vanished before the drag began, leaving nowhere to drop. Defer
      // the outside-close decision for a possible document grab: a real
      // Karobar drag cancels it and the popup stays open as the drop
      // zone; mouseup with no drag is an ordinary outside click and
      // closes exactly as before.
      if (
        target?.closest?.(
          '[data-testid="draggable-document"], [data-document-drag-surface="true"]'
        )
      ) {
        cancelPendingClose?.();
        const cleanup = () => {
          window.removeEventListener(
            "karobar:document-drag-start",
            onDocumentDragStart
          );
          window.removeEventListener("mouseup", onMouseUp);
          if (cancelPendingClose === cleanup) cancelPendingClose = null;
        };
        const onDocumentDragStart = () => cleanup();
        const onMouseUp = () => {
          cleanup();
          onClose();
        };
        cancelPendingClose = cleanup;
        window.addEventListener(
          "karobar:document-drag-start",
          onDocumentDragStart
        );
        window.addEventListener("mouseup", onMouseUp);
        return;
      }

      onClose();
    };
    window.addEventListener("mousedown", onDown);
    return () => {
      cancelPendingClose?.();
      window.removeEventListener("mousedown", onDown);
    };
  }, [open, onClose, anchorRef]);

  // Focus returns to the Topbar icon when the panel closes.
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      anchorRef?.current?.focus?.();
    }
  }, [open, anchorRef]);

  if (!open) return null;

  // The header pill: "Live" ONLY when linked + agent running (the helper
  // maps the fetched agent state). Before the first status fetch lands
  // the pill honestly says "Checking…" instead of flashing a state we
  // have not confirmed yet. The pill itself is monochrome (grey fill,
  // black/white label); only the dot carries the semantic tone: green
  // pulse for Live, amber for Not linked, grey for stopped/offline.
  const livePill = agentStatusLoaded
    ? resolveWhatsAppLivePill(agentStatus)
    : { label: "Checking…", tone: "muted", live: false };
  const livePillClasses =
    "bg-[rgba(120,120,128,.14)] dark:bg-[rgba(120,120,128,.28)] text-black dark:text-white";
  const liveDotClasses =
    livePill.tone === "live"
      ? "bg-[#25D366] animate-pulse"
      : livePill.tone === "warn"
        ? "bg-amber-400"
        : "bg-[#8E8E93]";

  const openFullPage = () => {
    // Land on the same section the popup is showing (Chats is the
    // page default, so it needs no ?tab=).
    if (onOpenFullPage) onOpenFullPage(activeTab);
    else {
      onClose();
      navigate(activeTab === "chats" ? "/whatsapp" : `/whatsapp?tab=${activeTab}`);
    }
  };

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label="WhatsApp"
      className="wa-ios fixed z-[100] flex flex-col overflow-hidden rounded-[24px] border border-black/10 dark:border-white/10 bg-[#F2F2F7] dark:bg-black shadow-2xl"
      style={{
        top: pos.top,
        right: pos.right ?? undefined,
        left: pos.left ?? undefined,
        width: pos.width,
        height: pos.height,
        maxWidth: "calc(100vw - 16px)",
        transformOrigin: "top right",
        animation: "karobarWaDropIn 0.2s ease-out",
      }}
    >
      <style>{`
        @keyframes karobarWaDropIn {
          from { opacity: 0; transform: scale(0.96) translateY(-4px); }
          to { opacity: 1; transform: scale(1) translateY(0); }
        }
      `}</style>

      {/* Slim monochrome header: title + Live pill, open-full-page and
          close as black outline glyphs on grey circles. */}
      <div className="whatsapp-popup-header flex h-11 items-center gap-2 px-3 shrink-0">
        <div className="min-w-0 flex-1 flex items-center gap-2">
          <span className="truncate text-[15px] font-semibold tracking-tight text-black dark:text-white">
            {agentStatus?.account_type === "business" ? "WhatsApp Business" : "WhatsApp"}
          </span>
          <span
            data-testid="whatsapp-live-pill"
            className={`inline-flex shrink-0 items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${livePillClasses}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${liveDotClasses}`} />
            {livePill.label}
          </span>
        </div>

        <button
          type="button"
          onClick={openFullPage}
          aria-label="Open full page"
          title="Open full page"
          className="shrink-0 inline-flex items-center justify-center h-[30px] w-[30px] rounded-full text-xs font-semibold bg-[rgba(120,120,128,.12)] dark:bg-[rgba(120,120,128,.24)] hover:bg-[rgba(120,120,128,.2)] text-black dark:text-white transition-colors cursor-pointer"
        >
          <ArrowTopRightOnSquareIcon className="w-3.5 h-3.5" />
          
        </button>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close WhatsApp notifications"
          title="Close (Esc)"
          className="shrink-0 h-[30px] w-[30px] rounded-full bg-[rgba(120,120,128,.12)] dark:bg-[rgba(120,120,128,.24)] text-black dark:text-white inline-flex items-center justify-center transition-colors cursor-pointer"
        >
          <XMarkIcon className="w-4 h-4" />
        </button>
      </div>

      {/* Same WhatsApp Business iPhone sections as the full page, in
          tab order. Non-Chats panels scroll on the grouped #F2F2F7
          background; Chats is the shared inbox (list → thread + Back,
          composer pinned) on its own white surface. Updates hosts the
          existing Status component. */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {visitedTabs.has("updates") && (
          <WaTabPanel active={activeTab === "updates"} direction={tabDirection} testId="whatsapp-popup-updates" className="h-full overflow-y-auto overscroll-contain bg-[#F2F2F7] dark:bg-black px-4 pt-2 pb-5">
            <WhatsAppStatusTab />
          </WaTabPanel>
        )}
        {visitedTabs.has("calls") && (
          <WaTabPanel active={activeTab === "calls"} direction={tabDirection} testId="whatsapp-popup-calls" className="h-full overflow-y-auto overscroll-contain bg-[#F2F2F7] dark:bg-black px-4 pt-2 pb-5">
            <WhatsAppCallsTab />
          </WaTabPanel>
        )}
        {visitedTabs.has("tools") && (
          <WaTabPanel active={activeTab === "tools"} direction={tabDirection} testId="whatsapp-popup-tools" className="h-full overflow-y-auto overscroll-contain bg-[#F2F2F7] dark:bg-black px-4 pt-2 pb-5">
            <WhatsAppToolsTab onNavigateTab={selectTab} />
          </WaTabPanel>
        )}
        <WaTabPanel active={activeTab === "chats"} direction={tabDirection} testId="whatsapp-popup-chats" className="h-full">
          <WhatsAppInbox
            compact
            initialPhone={initialPhone}
            historySync={agentStatus?.history_sync ?? null}
            pendingDocument={pendingDocument}
            onPendingDocumentConsumed={onPendingDocumentConsumed}
            className="h-full min-h-0 rounded-none border-0"
          />
        </WaTabPanel>
        {visitedTabs.has("settings") && (
          <WaTabPanel active={activeTab === "settings"} direction={tabDirection} testId="whatsapp-popup-settings" className="h-full overflow-y-auto overscroll-contain bg-[#F2F2F7] dark:bg-black px-4 pt-2 pb-5">
            <WaLargeTitle title="Settings" />
            <div className="rounded-[16px] bg-white dark:bg-[#1C1C1E] p-4 text-[15px] leading-6 text-black dark:text-white">
              <p>WhatsApp connection, business profile and the AI reply
              assistant now live in <strong>Settings → WhatsApp</strong>,
              with every other setting.</p>
              <button type="button" data-whatsapp-popup-settings-link
                onClick={() => { onClose?.(); navigate("/settings?tab=whatsapp"); }}
                className="mt-3 h-11 w-full rounded-[12px] bg-[#25D366] text-[16px] font-semibold text-white cursor-pointer">
                Open WhatsApp Settings
              </button>
            </div>
          </WaTabPanel>
        )}
      </div>

      {/* Floating pill tab bar — same tabs/order as the full page. The
          strip behind the pill matches the panel above it (white for
          Chats, grouped grey for the rest) so the pill reads as
          floating over the surface, and it stays in flow so it never
          covers the Chats composer. */}
      <WaTabBar compact active={activeTab} onSelect={selectTab} tabs={WA_TABS}
        className={activeTab === "chats" ? "bg-white dark:bg-black" : "bg-[#F2F2F7] dark:bg-black"} />
    </div>,
    document.body
  );
}

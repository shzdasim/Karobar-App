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
// with Back, composer pinned) and Malik's WhatsApp palette
// (#EFEAE2 / #0B141A, header #008069 / dark #202C33, logo icon). Escape /
// X / click-outside / toggle close it; focus returns to the icon. The
// full /whatsapp page is untouched.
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
import {
  XMarkIcon,
  ArrowTopRightOnSquareIcon,
} from "@heroicons/react/24/outline";
import WhatsAppInbox from "./WhatsAppInbox.jsx";
import WhatsAppSettingsTab from "./WhatsAppSettingsTab.jsx";
import { WhatsAppCallsTab, WhatsAppStatusTab } from "./WhatsAppCallsStatus.jsx";
import { WaTabBar } from "./WhatsAppIos.jsx";
import WhatsAppLogoIcon from "./WhatsAppLogoIcon.jsx";
import { resolveWhatsAppLivePill } from "@/utils/whatsappLive.js";

// Malik asked for 360–400px; 380px is the centre of that range and of the
// 320–420px consensus in the research (NOTES.md §0).
const PANEL_WIDTH = 380;
const PANEL_GAP = 8;
const PANEL_MAX_HEIGHT = 600;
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

  // Same iPhone sections as the full page (2026-12-18, Malik: top-bar
  // popup same design + same options): Chats / Calls / Status /
  // Settings (WhatsApp Business settings live in Settings). A phone
  // deep-link or a pending document always means Chats. Visited panels
  // stay mounted (hidden) so scroll/thread state survives tab switches,
  // like iPhone; the inbox stays mounted for its poll/toasts/badge.
  const [activeTab, setActiveTab] = useState("inbox");
  const [visitedTabs, setVisitedTabs] = useState(() => new Set(["inbox"]));
  const selectTab = (tab) => {
    setActiveTab(tab);
    setVisitedTabs((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
  };
  useEffect(() => {
    if (open && (initialPhone || pendingDocument)) selectTab("inbox");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPhone, pendingDocument]);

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
  // have not confirmed yet. Tones stay in Malik's palette: green pulse
  // for Live, amber for Not linked, muted white for stopped/offline.
  const livePill = agentStatusLoaded
    ? resolveWhatsAppLivePill(agentStatus)
    : { label: "Checking…", tone: "muted", live: false };
  const livePillClasses =
    livePill.tone === "live"
      ? "bg-[#25D366]/20 text-[#008069] dark:text-[#25D366]"
      : livePill.tone === "warn"
        ? "bg-amber-400/25 text-amber-100"
        : "bg-[rgba(120,120,128,.14)] text-[#667781] dark:text-[#AEBAC1]";
  const liveDotClasses =
    livePill.tone === "live"
      ? "bg-[#25D366] animate-pulse"
      : livePill.tone === "warn"
        ? "bg-amber-400"
        : "bg-[#8E8E93]";

  const openFullPage = () => {
    // Land on the same section the popup is showing.
    if (onOpenFullPage) onOpenFullPage(activeTab);
    else {
      onClose();
      navigate(activeTab === "inbox" ? "/whatsapp" : `/whatsapp?tab=${activeTab}`);
    }
  };

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label="WhatsApp"
      className="wa-ios fixed z-[100] flex flex-col overflow-hidden rounded-2xl border border-[#D1D7DB] dark:border-[#222E35] bg-[#EFEAE2] dark:bg-[#0B141A] shadow-2xl"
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

      {/* Official WhatsApp Header Bar */}
      <div className="whatsapp-popup-header flex items-center gap-2 px-3 py-2 shrink-0 shadow-xs">
        <div className="w-9 h-9 rounded-full bg-[#25D366]/15 flex items-center justify-center shrink-0">
          <WhatsAppLogoIcon className="w-6 h-6" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-bold tracking-tight leading-tight flex items-center gap-2">
            <span>WhatsApp</span>
            <span
              data-testid="whatsapp-live-pill"
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${livePillClasses}`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${liveDotClasses}`} />
              {livePill.label}
            </span>
          </div>
          <div className="text-[11px] text-[#667781] dark:text-[#8696A0] leading-tight mt-0.5">
            {agentStatus?.account_type === "business"
              ? "WhatsApp Business"
              : "Chats, calls, status & settings"}
          </div>
        </div>

        <button
          type="button"
          onClick={openFullPage}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-[rgba(120,120,128,.12)] hover:bg-[rgba(120,120,128,.2)] text-[#008069] dark:text-[#25D366] transition-colors cursor-pointer"
        >
          <ArrowTopRightOnSquareIcon className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Open full page</span>
        </button>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close WhatsApp notifications"
          title="Close (Esc)"
          className="shrink-0 p-1.5 rounded-full text-[#667781] dark:text-[#AEBAC1] hover:bg-[rgba(120,120,128,.12)] transition-colors cursor-pointer"
        >
          <XMarkIcon className="w-5 h-5" />
        </button>
      </div>

      {/* Same iPhone sections as the full /whatsapp page, compact:
          Chats (shared inbox, list → thread + Back), Calls, Status,
          Settings (WhatsApp Business settings at its top). */}
      <div className="flex-1 min-h-0 overflow-hidden">
        <div className={activeTab === "inbox" ? "h-full" : "hidden"}>
          <WhatsAppInbox
            compact
            initialPhone={initialPhone}
            historySync={agentStatus?.history_sync ?? null}
            pendingDocument={pendingDocument}
            onPendingDocumentConsumed={onPendingDocumentConsumed}
            className="h-full min-h-0 rounded-none border-0"
          />
        </div>
        {visitedTabs.has("calls") && (
          <div data-testid="whatsapp-popup-calls" className={`h-full overflow-y-auto bg-[#F2F2F7] dark:bg-black px-3 pt-3 pb-4 ${activeTab === "calls" ? "" : "hidden"}`}>
            <WhatsAppCallsTab />
          </div>
        )}
        {visitedTabs.has("status") && (
          <div data-testid="whatsapp-popup-status" className={`h-full overflow-y-auto bg-[#F2F2F7] dark:bg-black px-3 pt-3 pb-4 ${activeTab === "status" ? "" : "hidden"}`}>
            <WhatsAppStatusTab />
          </div>
        )}
        {visitedTabs.has("settings") && (
          <div data-testid="whatsapp-popup-settings" className={`h-full overflow-y-auto bg-[#F2F2F7] dark:bg-black px-3 pt-3 pb-4 ${activeTab === "settings" ? "" : "hidden"}`}>
            <h2 className="px-1 pb-2 text-[34px] leading-10 font-bold tracking-tight text-[#111B21] dark:text-white">Settings</h2>
            <WhatsAppSettingsTab />
          </div>
        )}
      </div>

      {/* iPhone tab bar — same options as the full page. */}
      <WaTabBar compact active={activeTab} onSelect={selectTab} tabs={[
        { id: "inbox", label: "Chats", icon: "chats" },
        { id: "calls", label: "Calls", icon: "calls" },
        { id: "status", label: "Status", icon: "status" },
        { id: "settings", label: "Settings", icon: "settings" },
      ]} />
    </div>,
    document.body
  );
}

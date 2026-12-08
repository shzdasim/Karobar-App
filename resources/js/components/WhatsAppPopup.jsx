// WhatsAppPopup — sleek right-side WhatsApp sidecar drawer.
//
// Clicking the Topbar WhatsApp icon slides out this official WhatsApp-branded
// side panel on the right edge of the viewport, rendering the shared
// WhatsAppInbox component (with circular top contacts strip, live messages,
// and unread/notification clearing) without altering any underlying logic.
import React, { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import {
  XMarkIcon,
  ArrowTopRightOnSquareIcon,
} from "@heroicons/react/24/outline";
import WhatsAppInbox from "./WhatsAppInbox.jsx";
import WhatsAppLogoIcon from "./WhatsAppLogoIcon.jsx";

export default function WhatsAppPopup({
  open,
  initialPhone = "",
  anchorRef,
  onClose,
  onOpenFullPage,
}) {
  const navigate = useNavigate();
  const panelRef = useRef(null);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onEsc = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [open, onClose]);

  // Close on click-outside (excluding the Topbar WhatsApp toggle button)
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      const target = e.target;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open, onClose, anchorRef]);

  if (!open) return null;

  const openFullPage = () => {
    if (onOpenFullPage) onOpenFullPage();
    else {
      onClose();
      navigate("/whatsapp");
    }
  };

  return createPortal(
    <>
      {/* Subtle dim backdrop behind the right-side sidecar */}
      <div
        className="fixed inset-0 z-[99] bg-black/25 backdrop-blur-[1px] transition-opacity"
        aria-hidden="true"
      />

      {/* Sleek Right-Side WhatsApp Sidecar Panel */}
      <aside
        ref={panelRef}
        role="dialog"
        aria-label="WhatsApp sidecar"
        className="fixed inset-y-0 right-0 z-[100] flex flex-col w-full sm:w-[500px] md:w-[680px] lg:w-[780px] max-w-[100vw] bg-[#EFEAE2] dark:bg-[#0B141A] shadow-2xl border-l border-[#D1D7DB] dark:border-[#222E35] overflow-hidden"
        style={{
          animation: "karobarWaSlideIn 0.22s cubic-bezier(0.16, 1, 0.3, 1)",
        }}
      >
        <style>{`
          @keyframes karobarWaSlideIn {
            from { transform: translateX(100%); opacity: 0.7; }
            to { transform: translateX(0); opacity: 1; }
          }
        `}</style>

        {/* Official WhatsApp Header Bar */}
        <div className="flex items-center gap-3 px-4 py-3 bg-[#008069] dark:bg-[#202C33] text-white shrink-0 shadow-xs">
          <div className="w-9 h-9 rounded-full bg-white/15 flex items-center justify-center shrink-0">
            <WhatsAppLogoIcon className="w-6 h-6" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-bold tracking-tight leading-tight flex items-center gap-2">
              <span>WhatsApp</span>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#25D366]/25 text-[#D9FDD3]">
                <span className="w-1.5 h-1.5 rounded-full bg-[#25D366] animate-pulse" />
                Live
              </span>
            </div>
            <div className="text-[11px] text-white/80 dark:text-[#8696A0] leading-tight mt-0.5">
              Messages &amp; notifications
            </div>
          </div>

          <button
            type="button"
            onClick={openFullPage}
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-white/15 hover:bg-white/25 text-white transition-colors cursor-pointer"
          >
            <ArrowTopRightOnSquareIcon className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Open full page</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close WhatsApp sidecar"
            title="Close (Esc)"
            className="shrink-0 p-1.5 rounded-full text-white/85 hover:text-white hover:bg-white/15 transition-colors cursor-pointer"
          >
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>

        {/* Shared WhatsApp Inbox */}
        <div className="flex-1 min-h-0 overflow-hidden">
          <WhatsAppInbox
            compact
            initialPhone={initialPhone}
            className="h-full min-h-0 rounded-none border-0"
          />
        </div>
      </aside>
    </>,
    document.body
  );
}

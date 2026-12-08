// WhatsAppPopup — the Topbar's quick-inbox card.
//
// Clicking the green Topbar WhatsApp icon toggles this card, anchored
// under the icon (position measured from the button, like the
// NotificationCenter dropdown pattern: click-outside + Escape close it).
// It renders the SAME WhatsAppInbox component the full /whatsapp page
// uses — no duplicated pairing/message logic, no second implementation to
// drift — in compact mode (list and thread stack on narrow widths).
//
// Opening the popup mounts the inbox, and mounting the inbox marks
// everything seen (the inbox's markSeen runs on load), so the Topbar
// badge clears exactly as if the full page had been opened.
//
// Props:
//   open — whether the card is shown.
//   initialPhone — digits of the conversation to open with (a notification
//     click passes its phone; a plain icon click passes "" → first
//     conversation). A new phone while already open re-selects, via the
//     inbox's own requested-phone effect.
//   anchorRef — ref of the Topbar WhatsApp button; the card is positioned
//     under it (right-aligned).
//   onClose — close the card (click-outside, Escape, X, toggle).
//   onOpenFullPage — "Open full page" link: closes the card and navigates
//     to /whatsapp (connection panel, settings, everything).
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import {
  ChatBubbleLeftRightIcon,
  XMarkIcon,
  ArrowTopRightOnSquareIcon,
} from "@heroicons/react/24/outline";
import WhatsAppInbox from "./WhatsAppInbox.jsx";

export default function WhatsAppPopup({
  open,
  initialPhone = "",
  anchorRef,
  onClose,
  onOpenFullPage,
}) {
  const navigate = useNavigate();
  const panelRef = useRef(null);
  const [pos, setPos] = useState({ top: 64, right: 8, width: 920, height: 640 });
  // Viewport width, kept current by a ResizeObserver (resize events alone
  // proved unreliable here: after Emulation.setDeviceMetricsOverride the
  // resize fired while the width was still settling, and the measured
  // right offset stuck 7px off-screen). The render clamps the card inside
  // this width, so containment never depends on measurement timing.
  // NOTE: this is documentElement.clientWidth, NOT window.innerWidth —
  // innerWidth includes the 15px vertical scrollbar, so a card sized and
  // placed from innerWidth (480px -> 464px wide, right 8px) still sat 7px
  // off the left edge of the 465px usable area. clientWidth is the width
  // the card can actually occupy.
  const [vw, setVw] = useState(() =>
    typeof window === "undefined" ? 1440 : document.documentElement.clientWidth
  );
  useEffect(() => {
    if (!open) return;
    const update = () => setVw(document.documentElement.clientWidth);
    update();
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(update)
        : null;
    if (ro) ro.observe(document.documentElement);
    window.addEventListener("resize", update);
    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [open ]);

  // Measure the anchor button and place the card under it, right-aligned.
  // Re-measure on open, on resize, and on scroll (the Topbar is sticky,
  // so a scroll can move the anchor). The resize handler measures twice —
  // at once and 150ms later — because a viewport change can report a
  // transient width on the first resize event (seen live: measuring
  // mid-transition left the card 7px off the left edge at 480px wide);
  // the trailing pass measures the settled viewport.
  useEffect(() => {
    if (!open) return;
    const measure = () => {
      const rect = anchorRef?.current?.getBoundingClientRect();
      // Usable width/height: documentElement.clientWidth/Height, NOT
      // window.innerWidth/innerHeight — the latter include the scrollbar
      // (15px here), which is exactly the 7px the card used to stick out
      // on narrow screens. getBoundingClientRect coordinates are in the
      // same usable space, so anchor and card finally agree.
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const width = Math.min(920, vw - 16);
      let right = rect ? Math.max(8, vw - rect.right) : 8;
      // Keep the whole card on screen: on a narrow viewport the icon can
      // sit mid-row, and anchoring the (up to 464px) card to it would push
      // its left edge off-screen. Slide it right so it stays inside the
      // viewport instead (verified: at 480px wide the unclamped card sat
      // 129px off the left edge).
      if (vw - right - width < 8) right = Math.max(8, vw - width - 8);
      const top = rect ? rect.bottom + 8 : 64;
      const height = Math.min(660, Math.max(420, vh - top - 16));
      setPos({ top, right, width, height });
    };
    measure();
    let trailing = 0;
    const onResize = () => {
      measure();
      window.clearTimeout(trailing);
      trailing = window.setTimeout(measure, 150);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", measure, true);
      window.clearTimeout(trailing);
    };
  }, [open, anchorRef]);

  // Close on Escape (NotificationCenter pattern).
  useEffect(() => {
    if (!open) return;
    const onEsc = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [open, onClose]);

  // Close on click-outside (NotificationCenter pattern): a mousedown
  // outside both the card and the anchor button closes it. The toggle
  // itself is the anchor, so clicking it is NOT an outside click.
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
    <div
      ref={panelRef}
      role="dialog"
      aria-label="WhatsApp quick inbox"
      className="fixed z-[100] flex flex-col overflow-hidden rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-2xl"
      style={{
        top: pos.top,
        // Render-time clamp: the measured right offset is right-aligned to
        // the icon, but it can never push the card off the left edge — the
        // card's left edge stays >= 8px inside the CURRENT viewport width,
        // whatever the measurement saw when it ran.
        right: Math.max(8, Math.min(pos.right, vw - pos.width - 8)),
        width: pos.width,
        height: pos.height,
        maxWidth: "calc(100vw - 16px)",
      }}
    >
      <div className="flex items-center gap-2 px-4 py-2.5 border-b border-gray-200 dark:border-slate-700 shrink-0">
        <ChatBubbleLeftRightIcon className="w-5 h-5 text-emerald-600 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold text-gray-900 dark:text-slate-100 leading-tight">
            WhatsApp
          </div>
          <div className="text-[11px] text-gray-500 dark:text-slate-400 leading-tight">
            Quick inbox — full page, QR &amp; settings live in the sidebar
          </div>
        </div>
        <button
          type="button"
          onClick={openFullPage}
          className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-900/30 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 cursor-pointer"
        >
          <ArrowTopRightOnSquareIcon className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Open full page</span>
          <span className="sm:hidden">Full page</span>
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close WhatsApp quick inbox"
          title="Close (Esc)"
          className="shrink-0 p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700 cursor-pointer"
        >
          <XMarkIcon className="w-5 h-5" />
        </button>
      </div>
      <div className="flex-1 min-h-0 p-2 sm:p-3 overflow-hidden">
        <WhatsAppInbox
          compact
          initialPhone={initialPhone}
          className="h-full min-h-0"
        />
      </div>
    </div>,
    document.body
  );
}

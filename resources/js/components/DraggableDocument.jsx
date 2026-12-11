// DraggableDocument — the drag SOURCE wrapper for drag-and-drop document
// sharing to WhatsApp (2026-12-11, drag-source side).
//
// Wraps a document's card/header (the natural grab point) and makes it
// draggable with the shared contract payload from
// @/utils/karobarDocumentDrag.js: MIME "application/x-karobar-document",
// { documentType, documentId, title, queryParams? }, copy effect, start/end window
// events so the drop side (Topbar icon / inbox) can highlight itself.
// queryParams is the optional plain object of string/number scalars the
// Share button's modal passes for the same document (ledger party id +
// date range) — the drag contract validates it, the drop side spreads
// only its allowlisted keys into the share POST.
//
// The grip + hint are deliberately subtle: a six-dot grip and a small
// "Drag to WhatsApp to send" label (the label hides in dense table rows
// via showHint={false}, where the title tooltip carries the hint).
// Dragging never selects text (selection is cleared and user-select is
// suppressed for the drag only) and never navigates: links/buttons inside
// keep working on click, and a drag does not fire a click.
//
// NOTE on the grip icon: the task asked for GripVerticalIcon from
// @heroicons/react/24/outline, but that export does not exist in the
// installed @heroicons/react 2.2.0 (grip-vertical is a Lucide icon, not a
// Heroicons one — verified against node_modules). The affordance is the
// same 2×3-dot glyph drawn as a tiny inline SVG instead, so no new
// dependency is needed. If heroicons ever ships GripVertical, swap the
// inline <svg> for the import.
//
// When there is no concrete document yet (documentId null and the doc
// cannot be dragged — e.g. a ledger with no party selected, a purchase
// order in create/edit mode), the children render plain with no grip and
// no drag behaviour, so call sites can wrap unconditionally.
import React, { useRef } from "react";
import {
  setDocumentDragPayload,
  notifyDocumentDragStart,
  notifyDocumentDragEnd,
  isValidDocumentDragPayload,
} from "@/utils/karobarDocumentDrag.js";

// Six-dot grip — the GripVertical glyph (see note above).
function GripDots({ className }) {
  return (
    <svg
      className={className}
      width="10"
      height="16"
      viewBox="0 0 10 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="2.5" cy="2.5" r="1.5" />
      <circle cx="7.5" cy="2.5" r="1.5" />
      <circle cx="2.5" cy="8" r="1.5" />
      <circle cx="7.5" cy="8" r="1.5" />
      <circle cx="2.5" cy="13.5" r="1.5" />
      <circle cx="7.5" cy="13.5" r="1.5" />
    </svg>
  );
}

export default function DraggableDocument({
  documentType,
  documentId,
  title,
  queryParams,
  children,
  className = "",
  showHint = true,
  // enabled=false renders the children plain (no grip, no drag) — for
  // headers that exist before a document does (ledger with no party
  // selected, purchase-order list/create mode).
  enabled = true,
}) {
  const wrapperRef = useRef(null);
  const doc = {
    documentType,
    documentId: documentId ?? null,
    title,
    ...(queryParams !== undefined ? { queryParams } : {}),
  };

  if (!enabled || !isValidDocumentDragPayload(doc)) {
    // No draggable document: render the children untouched (layout-neutral)
    // so the same JSX works before a document exists.
    return (
      <div className={className} style={{ display: "contents" }}>
        {children}
      </div>
    );
  }

  const handleDragStart = (event) => {
    event.dataTransfer.effectAllowed = "copy";
    if (!setDocumentDragPayload(event, doc)) return;
    // Dragging must not leave a text selection behind.
    if (typeof window !== "undefined" && window.getSelection) {
      try {
        window.getSelection()?.removeAllRanges?.();
      } catch {
        /* selection clearing is best-effort */
      }
    }
    if (wrapperRef.current) wrapperRef.current.style.userSelect = "none";
    notifyDocumentDragStart(doc);
  };

  const handleDragEnd = () => {
    if (wrapperRef.current) wrapperRef.current.style.userSelect = "";
    notifyDocumentDragEnd();
  };

  return (
    <div
      ref={wrapperRef}
      draggable
      data-testid="draggable-document"
      data-document-type={documentType}
      className={`inline-flex items-center gap-1.5 cursor-grab active:cursor-grabbing ${className}`}
      title="Drag to WhatsApp to send"
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
    >
      <span
        className="drag-grip inline-flex shrink-0 opacity-50 hover:opacity-90"
        aria-hidden="true"
      >
        <GripDots className="h-4 w-4" />
      </span>
      {children}
      {showHint && (
        <span className="drag-hint text-[10px] font-medium opacity-60 whitespace-nowrap">
          Drag to WhatsApp to send
        </span>
      )}
    </div>
  );
}

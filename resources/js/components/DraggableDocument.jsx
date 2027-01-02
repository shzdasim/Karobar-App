// DraggableDocument — drag SOURCE for sharing a document to WhatsApp.
//
// LOCKED (Malik, 2027-01-02): ONLY this header handle is draggable —
// the invoice/document header (grip + title/number). The page body,
// product grid, table rows and cards are NEVER draggable, so text
// selection, scrolling and form entry behave normally everywhere
// else. There is deliberately no surfaceSelector/full-page mode:
// a call site cannot widen the drag area.
//
// Keyboard/accessible: the handle is focusable; Enter or Space on
// the handle opens the same WhatsApp share flow a drop on the
// WhatsApp icon would (karobar:document-share-request -> Topbar),
// so sharing never requires a mouse drag. A no-movement click on
// children (e.g. the delivery-challan button) keeps its own action.
//
// No concrete document yet -> children render plain, no grip/drag.
import React, { useRef } from "react";
import { IconGripVertical } from "@tabler/icons-react";
import {
  setDocumentDragPayload,
  notifyDocumentDragStart,
  notifyDocumentDragEnd,
  notifyDocumentShareRequest,
  isValidDocumentDragPayload,
} from "@/utils/karobarDocumentDrag.js";

function clearSelection() {
  if (typeof window !== "undefined" && window.getSelection) {
    try { window.getSelection()?.removeAllRanges?.(); } catch { /* best-effort */ }
  }
}

export default function DraggableDocument({
  documentType,
  documentId,
  title,
  queryParams,
  children,
  className = "",
  showHint = true,
  enabled = true,
  // Accepted for call-site compatibility but IGNORED by design:
  // header-only dragging is locked, surfaces cannot be widened.
  surfaceSelector: _ignoredSurfaceSelector = null,
  surfaceEnabled: _ignoredSurfaceEnabled = true,
}) {
  const wrapperRef = useRef(null);
  const doc = {
    documentType,
    documentId: documentId ?? null,
    title,
    ...(queryParams !== undefined ? { queryParams } : {}),
  };
  const valid = isValidDocumentDragPayload(doc);

  if (!enabled || !valid) {
    return (
      <div className={className} style={{ display: "contents" }}>
        {children}
      </div>
    );
  }

  const handleDragStart = (event) => {
    // Only a drag that starts on THIS header handle reaches here:
    // the wrapper is the sole draggable element.
    event.dataTransfer.effectAllowed = "copy";
    if (!setDocumentDragPayload(event, doc)) {
      event.preventDefault();
      return;
    }
    event.__karobarDocumentDragHandled = true;
    if (event.nativeEvent) event.nativeEvent.__karobarDocumentDragHandled = true;
    clearSelection();
    if (wrapperRef.current) wrapperRef.current.style.userSelect = "none";
    notifyDocumentDragStart(doc);
  };

  const handleDragEnd = () => {
    if (wrapperRef.current) wrapperRef.current.style.userSelect = "";
    notifyDocumentDragEnd();
  };

  const handleKeyDown = (event) => {
    // Enter/Space on the handle itself (not on a nested button/link,
    // which keeps its own keyboard action) opens WhatsApp sharing.
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    notifyDocumentShareRequest(doc);
  };

  return (
    <div
      ref={wrapperRef}
      draggable
      tabIndex={0}
      role="button"
      aria-label={`Drag ${title} to WhatsApp to send, or press Enter to share on WhatsApp`}
      data-testid="draggable-document"
      data-document-drag-handle="header"
      data-document-type={documentType}
      className={`inline-flex items-center gap-1.5 cursor-grab active:cursor-grabbing rounded-[6px] focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-600 ${className}`}
      title="Drag to WhatsApp to send (header only) — or focus and press Enter"
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onKeyDown={handleKeyDown}
    >
      <span
        className="drag-grip inline-flex shrink-0 opacity-50 hover:opacity-90"
        aria-hidden="true"
      >
        <IconGripVertical className="h-4 w-4" />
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

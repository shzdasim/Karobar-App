// DraggableDocument — the drag SOURCE for drag-and-drop document sharing
// to WhatsApp (2026-12-11).
//
// The visible wrapper remains the document's title/header/number and its
// grip + hint. When a call site passes surfaceSelector, the WHOLE surface
// that contains that wrapper — invoice row, card, modal panel, or document
// body — becomes the native HTML5 drag source as well (Malik, 2026-12-11:
// "the invoice shoulde be full drageable not on icon only full invoice
// grabe able from anywhere even from show page").
//
// A native draggable surface is deliberately used instead of a custom
// pointer drag: it preserves the shared dataTransfer contract, browser /
// Electron drag image, Escape cancellation, and every existing drop
// target. The trade-off is text selection: a plain drag on document text
// starts the document drag instead of selecting that text — the direct
// consequence of Malik's grab-from-anywhere requirement. Form fields and
// areas outside the document surface keep normal selection. Interactive
// descendants
// (buttons, links, inputs, selects, textareas, labels, summaries, ARIA
// controls, and nested dialogs) never start the surface drag, so clicks
// and form entry keep working. A no-movement click also remains a click.
//
// The drag ghost is the small title wrapper, not a screenshot of the whole
// row/page, so a full-surface grab stays readable while moving.
//
// When there is no concrete document yet, children render plain with no
// grip and no drag behaviour, so call sites can wrap unconditionally.
import React, { useEffect, useRef } from "react";
import {
  DOCUMENT_DRAG_MIME,
  setDocumentDragPayload,
  notifyDocumentDragStart,
  notifyDocumentDragEnd,
  isValidDocumentDragPayload,
} from "@/utils/karobarDocumentDrag.js";

const INTERACTIVE_SELECTOR = [
  "button",
  "a[href]",
  "input",
  "select",
  "textarea",
  "label",
  "summary",
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
  "[data-document-drag-ignore]",
].join(",");

function isInteractiveDragTarget(target, surface) {
  const interactive = target?.closest?.(INTERACTIVE_SELECTOR);
  if (interactive && surface.contains(interactive)) return true;

  // A dialog opened above a document page (Share, payment, drafts, …) is
  // not part of the underlying document surface. The dialog panel itself
  // may be the surface for its own document; that case is allowed.
  const dialog = target?.closest?.('[role="dialog"]');
  return Boolean(dialog && dialog !== surface && surface.contains(dialog));
}

function clearSelection() {
  if (typeof window !== "undefined" && window.getSelection) {
    try {
      window.getSelection()?.removeAllRanges?.();
    } catch {
      /* selection clearing is best-effort */
    }
  }
}

// Six-dot grip — the GripVertical glyph. GripVertical does not exist in
// the installed @heroicons/react 2.2.0 (it is a Lucide icon), so the same
// 2×3-dot glyph is drawn as a tiny inline SVG; no new dependency needed.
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
  // Full-surface dragging: closest() selector for the row/card/modal/page
  // body that should be grab-able from anywhere. surfaceEnabled can keep
  // the title draggable while disabling the body (purchase-order edit).
  surfaceSelector = null,
  surfaceEnabled = true,
}) {
  const wrapperRef = useRef(null);
  const doc = {
    documentType,
    documentId: documentId ?? null,
    title,
    ...(queryParams !== undefined ? { queryParams } : {}),
  };
  const valid = isValidDocumentDragPayload(doc);
  const queryParamsKey =
    queryParams === undefined ? "" : JSON.stringify(queryParams);

  useEffect(() => {
    if (!enabled || !valid || !surfaceEnabled || !surfaceSelector) {
      return undefined;
    }
    const wrapper = wrapperRef.current;
    const surface = wrapper?.closest?.(surfaceSelector);
    if (!wrapper || !surface || surface === wrapper) return undefined;

    const previousDraggable = surface.getAttribute("draggable");
    const previousSurface = surface.getAttribute("data-document-drag-surface");
    const previousType = surface.getAttribute("data-document-type");
    const previousUserSelect = surface.style.userSelect;

    surface.draggable = true;
    surface.setAttribute("data-document-drag-surface", "true");
    surface.setAttribute("data-document-type", documentType);

    const onDragStart = (event) => {
      if (event.defaultPrevented || event.__karobarDocumentDragHandled) return;
      // A nested explicit draggable (for example a quotation card inside
      // an invoice page, or the delivery-challan button) has already set
      // the payload by the time the event bubbles to this surface. Never
      // overwrite it with the underlying document.
      const types = event.dataTransfer?.types;
      const alreadyDocumentDrag =
        typeof types?.includes === "function"
          ? types.includes(DOCUMENT_DRAG_MIME)
          : typeof types?.contains === "function"
            ? types.contains(DOCUMENT_DRAG_MIME)
            : false;
      if (alreadyDocumentDrag) return;

      if (isInteractiveDragTarget(event.target, surface)) {
        event.preventDefault();
        return;
      }

      event.dataTransfer.effectAllowed = "copy";
      if (!setDocumentDragPayload(event, doc)) {
        event.preventDefault();
        return;
      }
      event.__karobarDocumentDragHandled = true;
      clearSelection();
      surface.style.userSelect = "none";
      try {
        const rect = wrapper.getBoundingClientRect();
        event.dataTransfer.setDragImage(
          wrapper,
          Math.min(24, Math.max(0, rect.width / 2)),
          Math.min(18, Math.max(0, rect.height / 2))
        );
      } catch {
        /* drag image is cosmetic; the payload is already set */
      }
      notifyDocumentDragStart(doc);
    };

    const onDragEnd = () => {
      surface.style.userSelect = previousUserSelect;
      notifyDocumentDragEnd();
    };

    surface.addEventListener("dragstart", onDragStart);
    surface.addEventListener("dragend", onDragEnd);

    return () => {
      surface.removeEventListener("dragstart", onDragStart);
      surface.removeEventListener("dragend", onDragEnd);
      surface.style.userSelect = previousUserSelect;
      if (previousDraggable === null) surface.removeAttribute("draggable");
      else surface.setAttribute("draggable", previousDraggable);
      if (previousSurface === null) {
        surface.removeAttribute("data-document-drag-surface");
      } else {
        surface.setAttribute("data-document-drag-surface", previousSurface);
      }
      if (previousType === null) surface.removeAttribute("data-document-type");
      else surface.setAttribute("data-document-type", previousType);
    };
    // doc is rebuilt every render; its scalar identity is in the deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    valid,
    surfaceEnabled,
    surfaceSelector,
    documentType,
    documentId,
    title,
    queryParamsKey,
  ]);

  if (!enabled || !valid) {
    // No draggable document: render the children untouched (layout-neutral)
    // so the same JSX works before a document exists.
    return (
      <div className={className} style={{ display: "contents" }}>
        {children}
      </div>
    );
  }

  const handleDragStart = (event) => {
    if (event.nativeEvent?.__karobarDocumentDragHandled) return;
    // On a full surface, a button/link inside the title keeps its own
    // behaviour and does not start the document drag. Without a surface,
    // the wrapper is the explicit drag handle (delivery challan button).
    if (
      surfaceSelector &&
      surfaceEnabled &&
      wrapperRef.current &&
      isInteractiveDragTarget(event.target, wrapperRef.current)
    ) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "copy";
    if (!setDocumentDragPayload(event, doc)) return;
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

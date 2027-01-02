// karobarDocumentDrag — the SHARED drag contract for dragging a Karobar
// document (invoice, ledger, payment, …) onto WhatsApp to send it as a PDF.
//
// Built 2026-12-11 (DROP + SEND side) to the contract in the task: the drag
// SOURCES (invoice/ledger/payment/purchase views) set the payload with
// setDocumentDragPayload on dragstart and notify start/end; the DROP side
// (WhatsAppInbox + Topbar icon) reads it with isKarobarDocumentDrag /
// parseDocumentDragPayload. Both sides import THIS module — do not invent
// different MIME names or event names elsewhere.
//
// Why types-only detection on dragenter/dragover: browsers do not let a
// drop target read dataTransfer data (getData) until the actual drop, so
// isKarobarDocumentDrag inspects dataTransfer.types only, and the payload
// is parsed exactly once, in the drop handler. The drag effect is a copy:
// the document is sent, never moved or deleted from its source view.
export const DOCUMENT_DRAG_MIME = "application/x-karobar-document";

// Must match server/src/routes/misc.js SUPPORTED_TYPES exactly — the send
// route (POST /api/share/whatsapp) validates the same list and 404s/422s
// anything outside it.
export const SUPPORTED_DOCUMENT_TYPES = [
  "sale_invoice",
  "delivery_challan",
  "quotation",
  "customer_ledger",
  "supplier_ledger",
  "payment",
  "purchase_order",
  "purchase_invoice",
  "sale_return",
  "purchase_return",
  "stock_disposal",
  "cash_drawer_session",
  "stocktake_session",
  "regular_refill_reminder",
];

export const DOCUMENT_TYPE_LABELS = {
  sale_invoice: "Sale Invoice",
  delivery_challan: "Delivery Challan",
  quotation: "Quotation",
  customer_ledger: "Customer Ledger",
  supplier_ledger: "Supplier Ledger",
  payment: "Payment",
  purchase_order: "Purchase Order",
  purchase_invoice: "Purchase Invoice",
  sale_return: "Sale Return",
  purchase_return: "Purchase Return",
  stock_disposal: "Stock Disposal",
  cash_drawer_session: "Cash Drawer Session",
  stocktake_session: "Stocktake Session",
  regular_refill_reminder: "Refill Reminder",
};

export function documentTypeLabel(documentType) {
  return DOCUMENT_TYPE_LABELS[documentType] || String(documentType || "Document");
}

// The drag payload: { documentType, documentId, title, queryParams? }.
// documentId is null for documents that have no single id — the ledgers:
// the source views share them by party (customer_id / supplier_id query
// params), and queryParams carries exactly what the Share button's modal
// passes for that document (see ShareDocumentModal.buildRequestParams:
// { type, ...(id ? {id} : {}), ...queryParams, size, template }). For a
// ledger that is { customer_id, from, to } / { supplier_id, from, to } —
// the party line in the PDF comes from the party id, and from/to ride
// along so the drop sends the same range the Share button would.
// queryParams is optional, a plain object of string/number scalars only;
// anything else (nested object, array, boolean, null) rejects the whole
// payload. Undefined-valued keys are dropped (a view's unset from/to).
function normalizeQueryParams(queryParams) {
  if (queryParams === undefined) return undefined;
  if (!queryParams || typeof queryParams !== "object" || Array.isArray(queryParams)) return null;
  const out = {};
  for (const [key, value] of Object.entries(queryParams)) {
    if (value === undefined) continue;
    if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) return null;
    out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeDragDoc(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  if (!SUPPORTED_DOCUMENT_TYPES.includes(doc.documentType)) return null;
  const documentId = doc.documentId === undefined ? null : doc.documentId;
  if (documentId !== null && !(Number.isInteger(documentId) && documentId > 0)) return null;
  if (typeof doc.title !== "string" || doc.title.trim() === "") return null;
  const queryParams = normalizeQueryParams(doc.queryParams);
  if (queryParams === null) return null;
  return {
    documentType: doc.documentType,
    documentId,
    title: doc.title.trim(),
    ...(queryParams !== undefined ? { queryParams } : {}),
  };
}

export function isValidDocumentDragPayload(doc) {
  return normalizeDragDoc(doc) !== null;
}

export function setDocumentDragPayload(event, doc) {
  const valid = normalizeDragDoc(doc);
  if (!event?.dataTransfer || !valid) return false;
  try {
    event.dataTransfer.setData(DOCUMENT_DRAG_MIME, JSON.stringify(valid));
  } catch {
    return false;
  }
  try {
    // Fallback: a plain-text drop target pastes the title instead of nothing.
    event.dataTransfer.setData("text/plain", valid.title);
  } catch {
    /* the Karobar payload above is already set — the fallback is best-effort */
  }
  try {
    event.dataTransfer.effectAllowed = "copy";
  } catch {
    /* effectAllowed is advisory — a failure here must not break the drag */
  }
  return true;
}

// Parse the payload at drop time. Returns the doc or null: null covers a
// non-Karobar drag, a malformed payload, a missing/unknown documentType,
// a documentId that is neither null nor a positive integer, an empty
// title, and a queryParams that is not a plain object of string/number
// scalars — the drop side rejects all of those with a toast and never sends.
// Tries the Karobar MIME first, then a JSON payload on text/plain.
export function parseDocumentDragPayload(event) {
  const getData = event?.dataTransfer?.getData;
  if (typeof getData !== "function") return null;
  for (const mime of [DOCUMENT_DRAG_MIME, "text/plain"]) {
    let raw = "";
    try {
      raw = getData.call(event.dataTransfer, mime) || "";
    } catch {
      raw = "";
    }
    if (!raw) continue;
    try {
      const valid = normalizeDragDoc(JSON.parse(raw));
      if (valid) return valid;
    } catch {
      // text/plain normally carries just the title (not JSON) — that is the
      // fallback for plain text targets, not a parseable document.
    }
  }
  return null;
}

// Types-only check, safe on dragenter/dragover/drop. Handles both an
// Array of type strings and a DOMStringList (which has .contains).
export function isKarobarDocumentDrag(event) {
  const types = event?.dataTransfer?.types;
  if (!types) return false;
  try {
    if (typeof types.includes === "function") return types.includes(DOCUMENT_DRAG_MIME);
    if (typeof types.contains === "function") return types.contains(DOCUMENT_DRAG_MIME);
  } catch {
    return false;
  }
  return false;
}

// Module-level drag-active flag, driven by the notify functions below.
// The Topbar icon listens to the CustomEvents instead (it needs a React
// re-render); this flag is for plain-JS callers that poll.
let documentDragActive = false;

export function isDocumentDragActive() {
  return documentDragActive;
}

export function notifyDocumentDragStart(doc) {
  documentDragActive = true;
  try {
    window.dispatchEvent(
      new CustomEvent("karobar:document-drag-start", { detail: doc || null })
    );
  } catch {
    /* no window (tests) — the flag above is still set */
  }
}

export function notifyDocumentDragEnd(doc) {
  documentDragActive = false;
  try {
    window.dispatchEvent(
      new CustomEvent("karobar:document-drag-end", { detail: doc || null })
    );
  } catch {
    /* no window (tests) — the flag above is still cleared */
  }
}

// Keyboard/accessible share: Enter/Space on the header handle asks
// the Topbar to open the WhatsApp popup with this document pending —
// exactly the state a drop on the WhatsApp icon produces, including
// its permission/picker/confirmation guards in the inbox.
export function notifyDocumentShareRequest(doc) {
  const valid = normalizeDragDoc(doc);
  if (!valid) return false;
  try {
    window.dispatchEvent(
      new CustomEvent("karobar:document-share-request", { detail: valid })
    );
  } catch {
    return false;
  }
  return true;
}

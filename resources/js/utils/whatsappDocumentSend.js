// whatsappDocumentSend — pure helpers for the DROP + SEND side of
// drag-and-drop document sharing to WhatsApp (2026-12-11). No DOM, no
// React, no axios: unit-tested in tests/Frontend/whatsappDocumentDrop.test.mjs.
//
// The send path reuses the EXISTING route POST /api/share/whatsapp — no
// new endpoint, no server change. That route validates `type` against
// misc.js SUPPORTED_TYPES, 404s when the document does not exist, builds
// the PDF server-side and sends it via sendWhatsAppMessage → sidecar
// /send-document.
import { SUPPORTED_DOCUMENT_TYPES } from "./karobarDocumentDrag.js";

// Exact user-facing guard copy, shared by the inbox drop handler and the
// confirmation modal so the same refusal always reads the same way.
export const PERMISSION_DENIED_MESSAGE =
  "You don't have permission to send on WhatsApp";
export const NOT_LINKED_MESSAGE =
  "WhatsApp is not linked — link it in Settings → Document Sharing → WhatsApp Integration";
export const AGENT_NOT_RUNNING_MESSAGE = "WhatsApp agent is not running";
export const AGENT_STATUS_UNKNOWN_MESSAGE =
  "Could not check WhatsApp agent status — please try again";
export const ALREADY_SENDING_MESSAGE =
  "A document is already sending — please wait";
export const UNSUPPORTED_DOCUMENT_MESSAGE =
  "This document can't be sent on WhatsApp";

// Build the exact POST /api/share/whatsapp payload. `id` is included only
// when the dragged document has one (ledgers / reminders carry none).
// queryParams, when the drag carries them, are spread after type/id — the
// same position ShareDocumentModal.buildRequestParams uses — but ONLY the
// allowlisted keys the server reads for a share (customer_id, supplier_id,
// from, to); any other key is dropped silently, so a stray key can never
// smuggle an extra server param into the share. The caption falls back to
// the document title when blank: the route requires a non-empty `message`.
export const SHARE_QUERY_PARAMS_ALLOWLIST = [
  "customer_id",
  "supplier_id",
  "from",
  "to",
];

export function buildShareWhatsAppPayload(doc, phone, caption) {
  if (!doc || !SUPPORTED_DOCUMENT_TYPES.includes(doc.documentType)) return null;
  const message = String(caption ?? "").trim() || String(doc.title ?? "").trim() || doc.documentType;
  const queryParams = {};
  if (doc.queryParams && typeof doc.queryParams === "object" && !Array.isArray(doc.queryParams)) {
    for (const key of SHARE_QUERY_PARAMS_ALLOWLIST) {
      if (doc.queryParams[key] !== undefined) queryParams[key] = doc.queryParams[key];
    }
  }
  return {
    type: doc.documentType,
    ...(doc.documentId !== null && doc.documentId !== undefined
      ? { id: doc.documentId }
      : {}),
    ...queryParams,
    size: "a4",
    template: "standard",
    phone: String(phone ?? "").trim(),
    message,
  };
}

// WhatsApp phones in this app are digit strings (GET /api/whatsapp/
// conversations returns `phone` as digits, e.g. 923001234567). A picker
// contact is sendable only when its phone survives digit-stripping with
// 7–15 digits — the E.164 range. Anything else (empty, letters, a bare
// "0") is filtered out of the picker, never offered as a recipient.
export function normalizeWhatsAppPhone(rawPhone) {
  return String(rawPhone ?? "").replace(/\D/g, "");
}

export function isSendablePhone(rawPhone) {
  const digits = normalizeWhatsAppPhone(rawPhone);
  return digits.length >= 7 && digits.length <= 15;
}

export function displayNameForContact(contact) {
  const name = String(contact?.display_name || "").trim();
  if (name) return name;
  const digits = normalizeWhatsAppPhone(contact?.phone);
  return digits ? `+${digits}` : "Unknown contact";
}

// Picker filtering: drop contacts with no/invalid phone, then match the
// query (case-insensitive) against name AND phone digits. Phone matching
// also tries the local form: a stored 923001234567 is searchable as
// "03001234567" too, since users type the number as they dial it.
export function filterPickerContacts(conversations, query) {
  const q = String(query ?? "").trim().toLowerCase();
  const qDigits = q.replace(/\D/g, "");
  return (conversations || [])
    .filter((c) => c && isSendablePhone(c.phone))
    .filter((c) => {
      if (!q) return true;
      const name = String(c.display_name || "").toLowerCase();
      const phone = normalizeWhatsAppPhone(c.phone);
      if (name.includes(q)) return true;
      if (!qDigits) return false;
      const variants = [phone];
      if (phone.length === 12 && phone.startsWith("92")) {
        variants.push(`0${phone.slice(2)}`);
      }
      return variants.some((v) => v.includes(qDigits));
    });
}

// Interpret GET /api/settings/whatsapp-agent/status
// (server/src/services/whatsappAgent.js getStatus) for the pre-send guard.
//
// The route returns three independent facts — do NOT collapse them:
//   linked — a Baileys session exists at all: status === 'connected' OR
//     persisted auth creds on disk (creds.json registered === true). A
//     linked shop whose sidecar is down is STILL linked.
//   running / agent_running — the sidecar process answers. Unreachable
//     sidecar → { running: false, agent_running: false, status:
//     'stopped' }; a stale zombie sidecar (401, key from an earlier boot)
//     → { running: false, status: 'stale' }.
//   connected / status === 'connected' — the socket is live right now.
//
// Guard order matters: check linked FIRST (a down agent on an unlinked
// shop must say "not linked", not "agent not running"), then running.
// Only linked + running may send. A missing/garbage payload means the
// status check itself failed — block with the unknown-status message and
// Retry, never send blind.
export function interpretAgentStatus(status) {
  if (!status || typeof status !== "object") {
    return { ok: false, reason: "unknown", message: AGENT_STATUS_UNKNOWN_MESSAGE };
  }
  const linked =
    status.linked === true || status.status === "connected" || status.connected === true;
  if (!linked) {
    return { ok: false, reason: "not-linked", message: NOT_LINKED_MESSAGE };
  }
  const running = status.running ?? status.agent_running;
  if (running !== true) {
    return { ok: false, reason: "agent-stopped", message: AGENT_NOT_RUNNING_MESSAGE };
  }
  return { ok: true, reason: null, message: null };
}

// Pull a readable message out of a failed POST /api/share/whatsapp
// response (validation 422, missing-document 404, sidecar 5xx) for the
// confirmation modal's error state. Never surfaces a raw stack.
export function shareErrorMessage(err) {
  const fromServer =
    err?.response?.data?.message ||
    err?.response?.data?.errors?.type?.[0] ||
    err?.response?.data?.errors?.message?.[0];
  if (fromServer) return String(fromServer);
  if (err?.response?.status === 404) return "Document not found";
  if (err?.message) return String(err.message);
  return "Failed to send document on WhatsApp";
}

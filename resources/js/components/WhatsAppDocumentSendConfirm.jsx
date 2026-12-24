// WhatsAppDocumentSendConfirm — confirmation modal for drag-and-drop
// document sharing to WhatsApp (2026-12-11). A drop NEVER sends silently:
// this modal always stands between the drop and the send.
//
// Shows the document title + type, the recipient name + phone, and an
// optional caption prefilled with the document title. Send checks the
// agent guard first (GET /api/settings/whatsapp-agent/status — see
// interpretAgentStatus in utils/whatsappDocumentSend.js), then POSTs the
// exact payload to the EXISTING route /api/share/whatsapp (no new
// endpoint). Success toasts and calls onSent so the inbox refreshes the
// thread; any failure shows the server's error message in the modal with
// a Retry button and leaves the thread untouched.
//
// Rendered through a portal to document.body at z-[120] (above the
// WhatsApp popup's z-[100]), same approach as PdfViewerModal.jsx.
// Escape / backdrop click / Cancel close it (never while a send is in
// flight — the buttons disable instead, so a stray Escape cannot lose a
// send that already started).
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { IconX as XMarkIcon, IconRefresh as ArrowPathIcon, IconCircleCheck as CheckCircleIcon, IconSend as PaperAirplaneIcon } from "@tabler/icons-react";
import { documentTypeLabel } from "@/utils/karobarDocumentDrag.js";
import {
  buildShareWhatsAppPayload,
  interpretAgentStatus,
  shareErrorMessage,
} from "@/utils/whatsappDocumentSend.js";

export default function WhatsAppDocumentSendConfirm({
  document: doc,
  recipient,
  onClose,
  onSent,
  sending,
  onSendingChange,
}) {
  const [caption, setCaption] = useState(doc?.title || "");
  const [checkingAgent, setCheckingAgent] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !sending) onClose?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, sending]);

  if (!doc || !recipient) return null;

  const handleSend = async () => {
    if (sending) return; // double-send guard: the inbox also refuses drops while sending
    setError("");
    setCheckingAgent(true);
    try {
      // Guard (b): linked + running, checked fresh at send time — the
      // agent may have stopped since the drop. Linked is checked before
      // running (see interpretAgentStatus): a down agent on an unlinked
      // shop must say "not linked".
      // { cache: false } is REQUIRED: axiosSetup.js wraps axios.get with
      // an in-memory cache (60s TTL for /api/settings/*) and would
      // otherwise serve the previous attempt's status here — a recovered
      // agent still reads "not running", an unlinked shop still reads
      // "linked". This is a live status check, not static config.
      let agentStatus = null;
      try {
        const { data } = await axios.get("/api/settings/whatsapp-agent/status", { cache: false });
        agentStatus = data;
      } catch {
        agentStatus = null; // fetch failure → unknown, never send blind
      }
      const guard = interpretAgentStatus(agentStatus);
      if (!guard.ok) {
        setError(guard.message);
        return;
      }
      const payload = buildShareWhatsAppPayload(doc, recipient.phone, caption);
      if (!payload) {
        setError("This document can't be sent on WhatsApp");
        return;
      }
      setCheckingAgent(false);
      onSendingChange?.(true);
      try {
        const { data } = await axios.post("/api/share/whatsapp", payload);
        // The route answers HTTP 200 with { ok:false } when the sidecar
        // send fails — a 2xx is NOT a success here. Treat ok:false as the
        // failure it is so the modal shows the error with Retry instead
        // of a false "Sent" (proven 2026-12-11: stub 500 → modal said
        // Sent while the thread recorded a failed row).
        if (data?.ok === false) {
          throw new Error(data?.message || "Failed to send document on WhatsApp");
        }
        setSent(true);
        toast.success(`Document sent to ${recipient.name} on WhatsApp.`);
        onSent?.();
      } catch (err) {
        // Guard (c): any non-2xx shows the server's message with Retry;
        // the thread is left untouched (no refresh on failure).
        setError(shareErrorMessage(err));
      } finally {
        onSendingChange?.(false);
      }
    } finally {
      setCheckingAgent(false);
    }
  };

  const busy = sending || checkingAgent;

  return createPortal(
    <div
      data-testid="document-send-confirm"
      role="dialog"
      aria-modal="true"
      aria-label="Confirm sending document on WhatsApp"
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4"
      onClick={() => {
        if (!busy) onClose?.();
      }}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-gray-200 dark:border-slate-700">
          <h2 className="text-base font-bold truncate">Send on WhatsApp</h2>
          <button
            type="button"
            onClick={() => {
              if (!busy) onClose?.();
            }}
            disabled={busy}
            aria-label="Close send confirmation"
            className="shrink-0 p-1.5 rounded-lg text-gray-500 hover:text-gray-800 hover:bg-gray-200 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer"
          >
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>

        <div className="px-4 py-4 space-y-3">
          {sent ? (
            <div className="flex items-start gap-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 px-3 py-3">
              <CheckCircleIcon className="w-5 h-5 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
              <p className="text-sm text-emerald-800 dark:text-emerald-200">
                Sent to {recipient.name} (+{recipient.phone}). The document
                now appears in the chat thread.
              </p>
            </div>
          ) : (
            <>
              <div className="rounded-xl bg-gray-50 dark:bg-slate-900/60 border border-gray-200 dark:border-slate-700 px-3 py-2.5">
                <div className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                  {documentTypeLabel(doc.documentType)}
                </div>
                <div className="text-sm font-semibold truncate mt-0.5">
                  {doc.title || documentTypeLabel(doc.documentType)}
                </div>
              </div>

              <div className="text-sm">
                <span className="text-gray-500 dark:text-slate-400">To: </span>
                <span className="font-semibold">{recipient.name}</span>{" "}
                <span className="text-gray-500 dark:text-slate-400">
                  (+{recipient.phone})
                </span>
              </div>

              <div>
                <label
                  htmlFor="document-send-caption"
                  className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-1"
                >
                  Message (caption)
                </label>
                <input
                  id="document-send-caption"
                  type="text"
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  disabled={busy}
                  placeholder={doc.title || documentTypeLabel(doc.documentType)}
                  className="w-full rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2 text-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#25D366] disabled:opacity-60"
                />
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/70 px-3 py-2.5 text-sm text-rose-700 dark:text-rose-300"
                >
                  {error}
                </div>
              )}
            </>
          )}
        </div>

        <div className="px-4 py-3 border-t border-gray-200 dark:border-slate-700 flex items-center justify-end gap-2">
          {sent ? (
            <button
              type="button"
              onClick={onClose}
              data-testid="document-send-cancel"
              className="px-4 py-2 text-sm font-semibold rounded-lg bg-[#00A884] hover:bg-[#008069] text-white cursor-pointer"
            >
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  if (!busy) onClose?.();
                }}
                disabled={busy}
                data-testid="document-send-cancel"
                className="px-4 py-2 text-sm font-semibold rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-800 dark:bg-slate-700 dark:hover:bg-slate-600 dark:text-slate-100 disabled:opacity-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSend}
                disabled={busy}
                data-testid="document-send-button"
                className="px-4 py-2 text-sm font-semibold rounded-lg bg-[#00A884] hover:bg-[#008069] text-white disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
              >
                {busy ? (
                  <>
                    <ArrowPathIcon className="w-4 h-4 animate-spin" />
                    <span>{checkingAgent ? "Checking WhatsApp…" : "Sending…"}</span>
                  </>
                ) : (
                  <>
                    <PaperAirplaneIcon className="w-4 h-4" />
                    <span>{error ? "Retry" : "Send"}</span>
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

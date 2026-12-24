// Shared confirmation before any staff-triggered WhatsApp send that
// used to fire on a single click (Customers bulk reminders, Refills
// queue). Shows exactly who receives what, previews the message text
// the server will send, and checks the WhatsApp agent first — when
// the agent is not linked/running (or its status cannot be verified)
// the send is blocked with the reason and a Retry, never sent blind.
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { IconAlertTriangle as ExclamationTriangleIcon, IconSend as PaperAirplaneIcon, IconX as XMarkIcon } from "@tabler/icons-react";
import { interpretAgentStatus } from "@/utils/whatsappDocumentSend.js";
import {
  canConfirmSend,
  summarizeRecipients,
} from "@/utils/whatsappSendConfirm.js";

export default function WhatsAppSendConfirm({
  open,
  title,
  recipients = [],
  previewMessage = null,
  previewNote = null,
  previewLoading = false,
  sending = false,
  confirmLabel = "Send on WhatsApp",
  onCancel,
  onConfirm,
}) {
  const [agentCheck, setAgentCheck] = useState(null);
  const [checking, setChecking] = useState(false);
  const cancelRef = useRef(null);
  // Latest callbacks in refs: inline onCancel props change identity on
  // every parent render and must not re-run the agent check / refocus.
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const sendingRef = useRef(sending);
  sendingRef.current = sending;

  const checkAgent = useCallback(async () => {
    setChecking(true);
    try {
      const { data } = await axios.get("/api/settings/whatsapp-agent/status", {
        cache: false,
      });
      setAgentCheck(interpretAgentStatus(data));
    } catch {
      setAgentCheck(interpretAgentStatus(null));
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setAgentCheck(null);
    checkAgent();
    // Safe default focus: Cancel, so Enter/Space cannot send by accident.
    cancelRef.current?.focus();
    const onKey = (e) => {
      if (e.key === "Escape" && !sendingRef.current) onCancelRef.current?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, checkAgent]);

  if (!open) return null;

  const summary = summarizeRecipients(recipients);
  const canSend = canConfirmSend({
    agentCheck,
    recipients,
    sending,
    checking,
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={() => !sending && onCancel?.()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-lg rounded-2xl border border-gray-200 bg-white p-5 shadow-xl dark:border-slate-700 dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-base font-extrabold text-gray-900 dark:text-slate-100">
            {title}
          </h2>
          <button
            type="button"
            aria-label="Close without sending"
            title="Close without sending"
            disabled={sending}
            onClick={onCancel}
            className="rounded-lg p-1.5 text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <XMarkIcon className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <p className="mt-1 text-sm text-gray-700 dark:text-slate-300">
          {summary.withPhone} of {summary.total}{" "}
          {summary.total === 1 ? "person" : "people"} will receive this
          WhatsApp message.
          {summary.withoutPhone > 0 &&
            ` ${summary.withoutPhone} without a phone number cannot receive it and will be skipped.`}
        </p>

        <ul className="mt-3 max-h-40 space-y-1 overflow-y-auto rounded-xl border border-gray-200 p-3 text-sm dark:border-slate-700">
          {recipients.map((r, i) => (
            <li
              key={`${r.phone || r.name}-${i}`}
              className="flex flex-wrap items-baseline justify-between gap-2"
            >
              <span className="font-semibold text-gray-900 dark:text-slate-100">
                {r.name}
                {r.detail ? (
                  <span className="font-normal text-gray-600 dark:text-slate-400">
                    {" "}
                    — {r.detail}
                  </span>
                ) : null}
              </span>
              <span
                className={
                  r.phone
                    ? "text-gray-600 dark:text-slate-400"
                    : "font-semibold text-red-700 dark:text-red-300"
                }
              >
                {r.phone || "No phone"}
              </span>
            </li>
          ))}
        </ul>

        <div className="mt-3">
          <p className="text-xs font-bold uppercase tracking-wide text-gray-600 dark:text-slate-400">
            Message preview
          </p>
          {previewLoading ? (
            <p className="mt-1 text-sm text-gray-600 dark:text-slate-400">
              Loading preview…
            </p>
          ) : previewMessage ? (
            <blockquote className="mt-1 whitespace-pre-wrap rounded-xl bg-emerald-50 p-3 text-sm text-gray-900 dark:bg-emerald-950/40 dark:text-slate-100">
              {previewMessage}
            </blockquote>
          ) : (
            <p className="mt-1 text-sm text-gray-600 dark:text-slate-400">
              Preview could not be loaded — check the recipients above
              before sending.
            </p>
          )}
          {previewNote && (
            <p className="mt-1 text-xs text-gray-600 dark:text-slate-400">
              {previewNote}
            </p>
          )}
        </div>

        {checking && (
          <p className="mt-3 text-sm text-gray-600 dark:text-slate-400">
            Checking WhatsApp connection…
          </p>
        )}
        {!checking && agentCheck && !agentCheck.ok && (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100"
          >
            <ExclamationTriangleIcon
              className="mt-0.5 h-5 w-5 shrink-0"
              aria-hidden="true"
            />
            <span>
              {agentCheck.message} Nothing will be sent until WhatsApp is
              connected.
            </span>
          </div>
        )}

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          {!checking && agentCheck && !agentCheck.ok && (
            <button
              type="button"
              onClick={checkAgent}
              className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-bold text-gray-800 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100"
            >
              Retry connection check
            </button>
          )}
          <button
            ref={cancelRef}
            type="button"
            disabled={sending}
            onClick={onCancel}
            className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-bold text-gray-800 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100"
          >
            Cancel — do not send
          </button>
          <button
            type="button"
            disabled={!canSend}
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-2 text-sm font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
          >
            <PaperAirplaneIcon className="h-4 w-4" aria-hidden="true" />
            {sending ? "Sending…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

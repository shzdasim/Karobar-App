import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconSend as PaperAirplaneIcon, IconX as XMarkIcon } from "@tabler/icons-react";

// ShareDocumentModal — small send popup (Malik, 2026-12-17: "only number
// popup + Send"). Opening it fetches document METADATA only (recipient
// phone/email + title) to prefill the one input; it never pre-builds or
// downloads the PDF, never opens wa.me / a browser chat, and offers no
// template, paper, message, preview or download controls. Send posts
// straight to /api/share/whatsapp (or /api/share/email for the legacy
// initialTab="email" callers); the server renders the PDF with the
// Settings template/paper and builds the message from the Settings
// whatsapp_message_en template. If WhatsApp is not linked the popup says
// so plainly and links to the WhatsApp Settings tab — no fallback send.
export default function ShareDocumentModal({
  isOpen,
  onClose,
  documentType,
  documentId = null,
  queryParams = {},
  initialTab = "whatsapp", // 'whatsapp' | 'email' (email = small email popup)
}) {
  const isEmail = initialTab === "email";
  const [meta, setMeta] = useState(null);
  const [value, setValue] = useState("");
  const [loadingMeta, setLoadingMeta] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null); // { message, settingsLink }
  const inputRef = useRef(null);
  const queryKey = JSON.stringify(queryParams || {});

  // Prefill from metadata only — deliberately NO /api/share/pdf call here,
  // so opening the popup never renders a PDF the user may not send.
  useEffect(() => {
    if (!isOpen || !documentType) return undefined;
    let cancelled = false;
    setMeta(null);
    setValue("");
    setError(null);
    setLoadingMeta(true);
    axios
      .get("/api/share/metadata", {
        params: {
          type: documentType,
          ...(documentId ? { id: documentId } : {}),
          ...JSON.parse(queryKey),
        },
      })
      .then(({ data }) => {
        if (cancelled) return;
        setMeta(data);
        setValue(
          isEmail
            ? data.recipient_email || ""
            : data.recipient_phone || data.normalized_phone || ""
        );
      })
      .catch((err) => {
        if (cancelled) return;
        setError({
          message:
            err?.response?.data?.message ||
            "Could not load this document's recipient details.",
          settingsLink: false,
        });
      })
      .finally(() => {
        if (!cancelled) setLoadingMeta(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, documentType, documentId, queryKey, isEmail]);

  // Autofocus (and select the prefilled value) once metadata has landed,
  // so Enter-to-send works without touching the mouse.
  useEffect(() => {
    if (isOpen && !loadingMeta) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [isOpen, loadingMeta]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !sending) onClose?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, sending, onClose]);

  if (!isOpen) return null;

  const handleSend = async (e) => {
    e.preventDefault();
    if (sending) return;
    const target = value.trim();
    if (!target) {
      setError({
        message: isEmail
          ? "Please enter a recipient email address."
          : "Please enter a WhatsApp number.",
        settingsLink: false,
      });
      inputRef.current?.focus();
      return;
    }
    setSending(true);
    setError(null);
    // No message/subject/size/template: the server uses the Settings
    // PDF template + paper and the Settings message template.
    const payload = {
      type: documentType,
      ...(documentId ? { id: documentId } : {}),
      ...JSON.parse(queryKey),
      ...(isEmail ? { email: target } : { phone: target }),
    };
    try {
      const { data } = await axios.post(
        isEmail ? "/api/share/email" : "/api/share/whatsapp",
        payload
      );
      // The WhatsApp route answers HTTP 200 with { ok:false } when the
      // agent could not send — a 2xx alone is not a success.
      if (data?.ok === false) {
        const notLinked =
          data.status === "not_connected" || data.status === "qr_required";
        const agentStopped = data.status === "agent_stopped";
        setError({
          message: notLinked
            ? "WhatsApp is not linked, so nothing was sent. Link it in WhatsApp Settings, then try again."
            : data.message || "Could not send on WhatsApp. Nothing was sent.",
          settingsLink: notLinked || agentStopped,
        });
        return;
      }
      toast.success(
        data?.message ||
          (isEmail ? "Email sent with PDF attachment." : "PDF sent on WhatsApp.")
      );
      onClose?.();
    } catch (err) {
      setError({
        message:
          err?.response?.data?.message ||
          (isEmail
            ? "Failed to send email. Please verify your SMTP configuration."
            : "Failed to send on WhatsApp. Nothing was sent."),
        settingsLink: false,
      });
    } finally {
      setSending(false);
    }
  };

  const title = meta?.document_title || "Share Document";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-3"
      onClick={() => {
        if (!sending) onClose?.();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isEmail ? "Send document by email" : "Send document on WhatsApp"}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 shadow-2xl"
      >
        <form onSubmit={handleSend} className="p-4 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-base font-bold truncate">{title}</h2>
              {meta?.recipient_name ? (
                <p className="text-xs truncate text-gray-500 dark:text-slate-400">
                  {meta.recipient_name}
                </p>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={sending}
              aria-label="Close"
              className="p-1.5 rounded-lg text-gray-500 hover:text-gray-800 hover:bg-gray-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-slate-700 disabled:opacity-50"
            >
              <XMarkIcon className="w-5 h-5" />
            </button>
          </div>

          <div>
            <label
              htmlFor="share-recipient"
              className="block text-xs font-semibold uppercase tracking-wider mb-1"
            >
              {isEmail ? "Email Address" : "WhatsApp Number"}
            </label>
            <input
              id="share-recipient"
              ref={inputRef}
              type={isEmail ? "email" : "tel"}
              autoFocus
              autoComplete={isEmail ? "email" : "tel"}
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={
                loadingMeta
                  ? "Loading…"
                  : isEmail
                    ? "customer@example.com"
                    : "e.g. 0300-1234567"
              }
              className="w-full rounded-lg border px-3.5 py-2 text-sm bg-white dark:bg-slate-900 border-gray-300 dark:border-slate-700 text-gray-900 dark:text-slate-100 placeholder-gray-400 dark:placeholder-slate-500 focus:outline-none focus:ring-2 focus:border-emerald-500 focus:ring-emerald-500/20"
            />
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-200"
            >
              <p>{error.message}</p>
              {error.settingsLink ? (
                <a
                  href="/whatsapp?tab=settings"
                  className="mt-1 inline-block font-semibold text-emerald-700 underline hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200"
                >
                  Open WhatsApp Settings
                </a>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={sending}
              className="px-3.5 py-2 text-xs font-semibold rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={sending || loadingMeta}
              className="px-4 py-2 text-xs font-semibold rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 flex items-center gap-1.5"
            >
              <PaperAirplaneIcon className="w-4 h-4" />
              <span>{sending ? "Sending…" : "Send"}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

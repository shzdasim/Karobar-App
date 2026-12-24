// PdfViewerModal — opens a PDF in the chat, WhatsApp document-viewer style.
//
// A PDF message opens this modal instead of downloading: the PDF itself is
// shown in an <iframe> fed by the same blob object URL WhatsAppMedia already
// fetched (authed /api/whatsapp/media/:id, cached per message id). Chromium's
// built-in PDF viewer gives scroll/zoom for free — no extra PDF library,
// no new dependency. The download stays available as a secondary action in the
// header (same blob URL + download attribute as the old card).
//
// Rendered through a portal to document.body with a z-index above the
// WhatsApp popup (z-[100]) so it is never clipped by the thread's overflow
// containers, on either surface (dropdown popup or full /whatsapp page).
// Close: X button, Escape key, or clicking the backdrop around the panel.
import React, { useEffect } from "react";
import { createPortal } from "react-dom";
import { IconX as XMarkIcon, IconDownload as ArrowDownTrayIcon } from "@tabler/icons-react";

export default function PdfViewerModal({ src, name, size, onClose }) {
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape" && typeof onClose === "function") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`PDF: ${name}`}
      className="fixed inset-0 z-[110] flex flex-col bg-black/70 p-3 sm:p-6"
      onClick={onClose}
    >
      {/* The panel stops propagation: only the backdrop around it, the X
          button, or Escape close the viewer — clicks inside the panel or
          on the PDF frame never do. */}
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header: filename + size, download, close. */}
        <div className="flex items-center gap-2 bg-[#111B21] px-3 py-2.5 text-white">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] font-medium">
              {name}
            </span>
            {size ? (
              <span className="block text-[11px] text-white/60">{size}</span>
            ) : null}
          </span>
          <a
            href={src}
            download={name}
            aria-label={`Download ${name}`}
            title="Download"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-white/10"
          >
            <ArrowDownTrayIcon className="h-5 w-5" aria-hidden="true" />
          </a>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close PDF viewer"
            title="Close"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-white/10"
          >
            <XMarkIcon className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <div className="min-h-0 flex-1 bg-white">
          <iframe
            src={src}
            title={`PDF: ${name}`}
            className="h-full w-full border-0 bg-white"
          />
        </div>
      </div>
    </div>,
    document.body
  );
}

// WhatsAppMedia — renders one stored WhatsApp media message in the thread.
//
// Fetches the bytes from the authed /api/whatsapp/media/:id route with axios
// (Bearer token) and renders a blob object URL — a plain <img>/<video> tag
// pointed straight at the route CANNOT work: auth is Bearer-token only
// (localStorage "token", no cookies) and a media tag sends no Authorization
// header, so the route answers 401 (same reason as WhatsAppAvatar). The
// blob is cached per message id per session, so the 10s thread poll never
// re-downloads a file. Any failure — file retention-swept (410), no media,
// network error — falls back to the type label, never a broken element.
//
// Rendering by type (message_type from the server; mime as a second opinion):
//   image   -> <img>
//   gif     -> looping muted autoplay <video> (WhatsApp GIFs are video/mp4
//              with gifPlayback; they play silently on a loop, no controls)
//   video   -> <video controls>
//   audio   -> WhatsApp-style voice-note player (VoiceNotePlayer.jsx):
//              round green play button + waveform + duration; the <audio>
//              element stays hidden and carries the sound/metadata only.
//   sticker -> <img>, small
//   document -> card with the sender's filename + size. PDFs open in the
//              in-chat viewer (PdfViewerModal.jsx) on tap; other documents
//              open WhatsAppMediaViewer (text inline, others download).
// Clicking an image/GIF/sticker/video opens WhatsAppMediaViewer full
// screen (zoom/download/close) — WhatsApp-mobile behaviour.
import React, { useEffect, useState } from "react";
import axios from "axios";
import { IconFile as DocumentIcon, IconArrowsMaximize as ArrowsPointingOutIcon } from "@tabler/icons-react";
import VoiceNotePlayer from "./VoiceNotePlayer.jsx";
import PdfViewerModal from "./PdfViewerModal.jsx";
import WhatsAppMediaViewer from "./WhatsAppMediaViewer.jsx";

// One network fetch per message id per session, shared by every mount of
// the same message (thread re-renders, popup + page both mounted).
const blobCache = new Map();
function fetchMediaBlob(id) {
  if (!blobCache.has(id)) {
    const p = axios
      .get(`/api/whatsapp/media/${id}`, { responseType: "blob" })
      .then((r) => r.data)
      .catch((err) => {
        blobCache.delete(id);
        throw err;
      });
    blobCache.set(id, p);
  }
  return blobCache.get(id);
}

function formatBytes(n) {
  const size = Number(n || 0);
  if (!Number.isFinite(size) || size <= 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function fallbackName(m) {
  const ext = String(m.media_mime || "").split("/")[1] || "bin";
  return `media-${m.id}.${ext.replace(/[^a-z0-9]/gi, "") || "bin"}`;
}

// Prescription drag source (2026-12-13): image/PDF media can be grabbed
// from the chat and dropped onto a sale invoice's PrescriptionUploader.
// The custom data type carries the message id; the drop target fetches
// the bytes through the authed media route and uploads them.
export const WHATSAPP_MEDIA_DRAG_TYPE = "application/x-karobar-whatsapp-media";
function mediaDragProps(m, name) {
  return {
    draggable: true,
    title: "Drag onto a sale invoice to attach as prescription",
    onDragStart: (e) => {
      try {
        e.dataTransfer.effectAllowed = "copy";
        e.dataTransfer.setData(WHATSAPP_MEDIA_DRAG_TYPE, JSON.stringify({
          message_id: m.id,
          name: name || m.media_name || `prescription-${m.id}`,
          mime: m.media_mime || "",
        }));
        e.dataTransfer.setData("text/plain", name || m.media_name || "prescription");
      } catch (_) {}
    },
  };
}

export default function WhatsAppMedia({ message, onMediaLoad }) {
  const m = message || {};
  const [src, setSrc] = useState(null);
  const [failed, setFailed] = useState(false);
  const [pdfOpen, setPdfOpen] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let objectUrl = null;
    setFailed(false);
    setSrc(null);
    if (!m.id || !m.media_path) return undefined;
    fetchMediaBlob(m.id)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m.id, m.media_path]);

  const type = String(m.message_type || "");
  const mime = String(m.media_mime || "");
  const label = type ? type.toUpperCase() : "MEDIA";

  if (failed) {
    return (
      <div className="text-[12px] text-[#667781] dark:text-[#8696A0]">
        [{label}] — media unavailable
      </div>
    );
  }
  if (!src) {
    return (
      <div className="text-[12px] text-[#667781] dark:text-[#8696A0]">
        Loading {label.toLowerCase()}…
      </div>
    );
  }

  const notifyLoaded = () => {
    if (typeof onMediaLoad === "function") onMediaLoad();
  };
  const openViewer = () => setViewerOpen(true);
  const viewer = (kind, name) =>
    viewerOpen ? (
      <WhatsAppMediaViewer
        src={src}
        kind={kind}
        name={name}
        size={formatBytes(m.media_size)}
        caption={m.body || ""}
        mime={mime}
        onClose={() => setViewerOpen(false)}
      />
    ) : null;

  if (type === "gif") {
    return (
      <>
        <button type="button" onClick={openViewer} aria-label="Open GIF full screen" title="Click to open" className="block w-full cursor-zoom-in">
          <video src={src} loop muted autoPlay playsInline preload="metadata" onLoadedMetadata={notifyLoaded} className="pointer-events-none max-h-64 w-full rounded-lg object-contain bg-black/10 dark:bg-white/10" />
        </button>
        {viewer("gif", m.media_name || fallbackName(m))}
      </>
    );
  }
  if (type === "video" || mime.startsWith("video/")) {
    return (
      <>
        <span className="relative block">
          <video src={src} controls playsInline preload="metadata" onLoadedMetadata={notifyLoaded} onDoubleClick={openViewer} title="Double-click to open full screen" className="max-h-64 w-full rounded-lg object-contain bg-black" />
          <button type="button" onClick={openViewer} aria-label="Open video full screen" title="Open full screen" className="absolute right-1.5 top-1.5 flex h-8 w-8 items-center justify-center rounded-full bg-black/55 text-white hover:bg-black/75">
            <ArrowsPointingOutIcon className="h-[18px] w-[18px]" aria-hidden="true" />
          </button>
        </span>
        {viewer("video", m.media_name || fallbackName(m))}
      </>
    );
  }
  if (type === "audio" || mime.startsWith("audio/")) {
    return (
      <VoiceNotePlayer
        src={src}
        messageId={m.id}
        onLoadedMetadata={notifyLoaded}
      />
    );
  }
  if (type === "sticker") {
    return (
      <>
        <button type="button" onClick={openViewer} aria-label="Open sticker full screen" title="Click to open" className="cursor-zoom-in">
          <img src={src} alt="Sticker" onLoad={notifyLoaded} className="h-28 w-28 object-contain" />
        </button>
        {viewer("sticker", m.media_name || fallbackName(m))}
      </>
    );
  }
  if (type === "document" || mime === "application/pdf" || mime.startsWith("application/") || mime.startsWith("text/")) {
    const name = (m.media_name || "").trim() || fallbackName(m);
    const size = formatBytes(m.media_size);
    // PDFs open in the chat (viewer modal); every other document still
    // downloads on tap. The mime is the authority — the server allow-list
    // only ever stores PDFs as application/pdf.
    if (mime === "application/pdf") {
      return (
        <>
          <button
            type="button"
            onClick={() => setPdfOpen(true)}
            {...mediaDragProps(m, name)}
            className="flex w-full cursor-grab items-center gap-2.5 rounded-lg bg-black/5 dark:bg-white/10 px-3 py-2.5 text-left hover:bg-black/10 dark:hover:bg-white/15"
          >
            <DocumentIcon className="h-6 w-6 shrink-0 text-[#008069] dark:text-[#25D366]" aria-hidden="true" />
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-medium">
                {name}
              </span>
              <span className="block text-[11px] text-[#667781] dark:text-[#8696A0]">
                {size ? `${size} · ` : ""}Tap to view
              </span>
            </span>
          </button>
          {pdfOpen && (
            <PdfViewerModal
              src={src}
              name={name}
              size={size}
              onClose={() => setPdfOpen(false)}
            />
          )}
        </>
      );
    }
    return (
      <>
        <button type="button" onClick={openViewer} className="flex w-full items-center gap-2.5 rounded-lg bg-black/5 dark:bg-white/10 px-3 py-2.5 text-left hover:bg-black/10 dark:hover:bg-white/15">
          <DocumentIcon className="h-6 w-6 shrink-0 text-[#008069] dark:text-[#25D366]" aria-hidden="true" />
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-medium">{name}</span>
            <span className="block text-[11px] text-[#667781] dark:text-[#8696A0]">
              {size ? `${size} · ` : ""}Tap to open
            </span>
          </span>
        </button>
        {viewer("document", name)}
      </>
    );
  }
  // image (and anything else with an image mime): click opens the full
  // viewer; drag still attaches it as a prescription on a sale invoice.
  const imageName = m.media_name || fallbackName(m);
  return (
    <>
      <button type="button" onClick={openViewer} aria-label="Open image full screen" title="Click to open · drag onto a sale invoice to attach as prescription" className="block w-full cursor-zoom-in">
        <img
          src={src}
          alt={m.body || label}
          onLoad={notifyLoaded}
          {...mediaDragProps(m, m.media_name || `prescription-${m.id}.${String(mime).split("/")[1] || "jpg"}`)}
          className="max-h-64 w-full rounded-lg object-contain bg-black/5 dark:bg-white/5"
        />
      </button>
      {viewer("image", imageName)}
    </>
  );
}

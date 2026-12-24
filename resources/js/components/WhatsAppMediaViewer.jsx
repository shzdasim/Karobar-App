// WhatsAppMediaViewer — full-screen viewer for chat media (2026-12-18).
// Clicking an image/GIF/sticker/video/document in the thread opens this,
// WhatsApp-mobile style: dark backdrop, header with name + download +
// close, caption at the bottom. Images zoom (buttons, mouse wheel,
// double-click, +/-/0 keys) and pan by dragging while zoomed; videos
// play with controls; PDFs/text documents render in an iframe; other
// documents offer download. Escape or backdrop click closes. Portalled
// to document.body above the WhatsApp popup (z-[100]).
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconX as XMarkIcon, IconDownload as ArrowDownTrayIcon, IconZoomIn as MagnifyingGlassPlusIcon, IconZoomOut as MagnifyingGlassMinusIcon, IconArrowsMaximize as ArrowsPointingOutIcon, IconFile as DocumentIcon } from "@tabler/icons-react";

const MIN_ZOOM = 1;
const MAX_ZOOM = 5;
const clampZoom = (z) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

export default function WhatsAppMediaViewer({ src, kind, name, size, caption, mime, onClose }) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef(null);
  const panelRef = useRef(null);
  const isImage = kind === "image" || kind === "sticker";
  const isVideo = kind === "video" || kind === "gif";
  const isFrameDoc = kind === "document" && (mime === "application/pdf" || String(mime || "").startsWith("text/"));

  const resetZoom = useCallback(() => { setZoom(1); setPan({ x: 0, y: 0 }); }, []);
  const zoomBy = useCallback((factor) => {
    setZoom((z) => {
      const next = clampZoom(z * factor);
      if (next === 1) setPan({ x: 0, y: 0 });
      return next;
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape") onClose?.();
      else if (isImage && (e.key === "+" || e.key === "=")) zoomBy(1.25);
      else if (isImage && e.key === "-") zoomBy(0.8);
      else if (isImage && e.key === "0") resetZoom();
      else if (e.key === "f" || e.key === "F") {
        if (document.fullscreenElement) document.exitFullscreen?.();
        else panelRef.current?.requestFullscreen?.();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = prev;
    };
  }, [onClose, isImage, zoomBy, resetZoom]);

  const onWheel = (e) => {
    if (!isImage) return;
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.15 : 0.87);
  };
  const onPointerDown = (e) => {
    if (!isImage || zoom <= 1) return;
    dragRef.current = { x: e.clientX - pan.x, y: e.clientY - pan.y };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e) => {
    if (!dragRef.current) return;
    setPan({ x: e.clientX - dragRef.current.x, y: e.clientY - dragRef.current.y });
  };
  const endDrag = () => { dragRef.current = null; };

  const headerBtn = "flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white hover:bg-white/10 focus:outline-none focus:ring-2 focus:ring-white/60";

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Media viewer: ${name || kind}`}
      data-testid="whatsapp-media-viewer"
      className="fixed inset-0 z-[110] flex flex-col bg-black/95"
      onClick={onClose}
    >
      <div ref={panelRef} className="flex min-h-0 flex-1 flex-col bg-black" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-1.5 bg-[#111B21] px-3 py-2.5 text-white">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] font-medium">{name || "Media"}</span>
            {size ? <span className="block text-[11px] text-white/60">{size}</span> : null}
          </span>
          {isImage && (
            <>
              <button type="button" aria-label="Zoom out" title="Zoom out (−)" onClick={() => zoomBy(0.8)} className={headerBtn}>
                <MagnifyingGlassMinusIcon className="h-5 w-5" aria-hidden="true" />
              </button>
              <button type="button" aria-label="Reset zoom" title="Reset zoom (0)" onClick={resetZoom} className="min-w-[52px] shrink-0 rounded-full px-1 py-1.5 text-[12px] text-white hover:bg-white/10">
                {Math.round(zoom * 100)}%
              </button>
              <button type="button" aria-label="Zoom in" title="Zoom in (+)" onClick={() => zoomBy(1.25)} className={headerBtn}>
                <MagnifyingGlassPlusIcon className="h-5 w-5" aria-hidden="true" />
              </button>
            </>
          )}
          <button
            type="button"
            aria-label="Full screen"
            title="Full screen (F)"
            onClick={() => (document.fullscreenElement ? document.exitFullscreen?.() : panelRef.current?.requestFullscreen?.())}
            className={headerBtn}
          >
            <ArrowsPointingOutIcon className="h-5 w-5" aria-hidden="true" />
          </button>
          <a href={src} download={name || "media"} aria-label={`Download ${name || "media"}`} title="Download" className={headerBtn}>
            <ArrowDownTrayIcon className="h-5 w-5" aria-hidden="true" />
          </a>
          <button type="button" autoFocus onClick={onClose} aria-label="Close media viewer" title="Close (Esc)" className={headerBtn}>
            <XMarkIcon className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div
          className="flex min-h-0 flex-1 items-center justify-center overflow-hidden"
          onWheel={onWheel}
          onClick={(e) => { if (e.target === e.currentTarget) onClose?.(); }}
        >
          {isImage && (
            <img
              src={src}
              alt={caption || name || "Image"}
              draggable={false}
              onDoubleClick={() => (zoom > 1 ? resetZoom() : setZoom(2))}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
              className={`max-h-full max-w-full object-contain transition-transform duration-100 ${zoom > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"}`}
            />
          )}
          {isVideo && (
            <video
              src={src}
              controls={kind !== "gif"}
              loop={kind === "gif"}
              muted={kind === "gif"}
              autoPlay
              playsInline
              className="max-h-full max-w-full bg-black"
            />
          )}
          {isFrameDoc && (
            <iframe src={src} title={`Document: ${name}`} className="h-full w-full border-0 bg-white" />
          )}
          {kind === "document" && !isFrameDoc && (
            <div className="flex flex-col items-center gap-3 px-6 text-center text-white">
              <DocumentIcon className="h-16 w-16 text-[#25D366]" aria-hidden="true" />
              <div className="max-w-md break-words text-[15px] font-medium">{name}</div>
              {size ? <div className="text-[12px] text-white/60">{size}</div> : null}
              <a href={src} download={name} className="rounded-full bg-[#25D366] px-5 py-2 text-[14px] font-semibold text-[#111B21] hover:bg-[#1eb85a]">
                Download
              </a>
            </div>
          )}
        </div>

        {caption ? (
          <div className="max-h-24 overflow-y-auto bg-[#111B21] px-4 py-2.5 text-center text-[13px] text-white/90">
            {caption}
          </div>
        ) : null}
      </div>
    </div>,
    document.body
  );
}

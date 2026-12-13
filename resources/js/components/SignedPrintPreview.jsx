// Phase 0.4: print previews are no longer public — an iframe/new tab
// cannot send the Bearer header, so the app first mints a short-lived
// signed preview URL from the authenticated /print/preview-url endpoint,
// then loads that. useSignedPrintUrl(path) resolves the signed URL for a
// /print/*-preview path (null while minting / on failure).
import { useEffect, useRef, useState } from "react";
import { A4_HEIGHT_PX, A4_WIDTH_PX, fitPageScale } from "@/utils/printPreviewScale.js";
import axios from "axios";

const cache = new Map(); // path -> { url, mintedAt }
const CACHE_MS = 4 * 60 * 1000; // signed URLs live 5 minutes

export async function fetchSignedPrintUrl(path) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.mintedAt < CACHE_MS) return hit.url;
  const { data } = await axios.get("/print/preview-url", { params: { path } });
  const url = data?.url || null;
  if (url) cache.set(path, { url, mintedAt: Date.now() });
  return url;
}

export function useSignedPrintUrl(path) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    let alive = true;
    setUrl(null);
    if (!path) return undefined;
    fetchSignedPrintUrl(path)
      .then((u) => { if (alive) setUrl(u); })
      .catch(() => { if (alive) setUrl(null); });
    return () => { alive = false; };
  }, [path]);
  return url;
}

// Drop-in <iframe> for a preview path; renders nothing until minted.
export function SignedPrintPreviewFrame({ path, ...props }) {
  const url = useSignedPrintUrl(path);
  if (!url) return null;
  return <iframe src={url} {...props} />;
}

// Full-page scaled preview: renders the signed preview iframe at
// true page size (default A4 210x297mm) and transform-scales it to
// fit the measured container width (and height when maxHeight is
// given), so the WHOLE page is visible — used for A4 gallery and
// picker thumbnails. Thermal thumbnails keep their old slice look.

export function ScaledPagePreviewFrame({ path, title, pageWidthPx = A4_WIDTH_PX, pageHeightPx = A4_HEIGHT_PX, maxHeight = null }) {
  const boxRef = useRef(null);
  const [boxW, setBoxW] = useState(0);
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => setBoxW(el.clientWidth || 0));
    ro.observe(el);
    setBoxW(el.clientWidth || 0);
    return () => ro.disconnect();
  }, []);
  const scale = fitPageScale(boxW, maxHeight || 0, pageWidthPx, pageHeightPx);
  return (
    <span ref={boxRef} data-testid="scaled-page-preview" style={{
      display: "block", position: "relative", width: "100%",
      height: Math.round(pageHeightPx * scale), overflow: "hidden",
      background: "#fff", pointerEvents: "none",
    }}>
      <span style={{
        display: "block", position: "absolute", top: 0, left: 0,
        width: pageWidthPx, height: pageHeightPx,
        transform: `scale(${scale})`, transformOrigin: "top left",
      }}>
        <SignedPrintPreviewFrame path={path} sandbox="allow-same-origin allow-scripts"
          scrolling="no" title={title}
          style={{ width: "100%", height: "100%", border: 0, overflow: "hidden" }} />
      </span>
    </span>
  );
}

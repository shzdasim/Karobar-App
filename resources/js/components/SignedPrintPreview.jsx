// Phase 0.4: print previews are no longer public — an iframe/new tab
// cannot send the Bearer header, so the app first mints a short-lived
// signed preview URL from the authenticated /print/preview-url endpoint,
// then loads that. useSignedPrintUrl(path) resolves the signed URL for a
// /print/*-preview path (null while minting / on failure).
import { useEffect, useState } from "react";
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

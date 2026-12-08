// WhatsAppAvatar — one avatar for all three spots in the inbox (top
// circular contacts strip, conversation list rows, thread header).
//
// Renders the contact's real WhatsApp profile photo when the server has
// one (photoUrl is the app's own authenticated route
// /api/whatsapp/contacts/:phone/photo — never a WhatsApp CDN URL, which
// would expire/rotate). A plain img tag pointed straight at photoUrl
// CANNOT work here:
// auth is Bearer-token only (localStorage "token", no cookies), and an
// <img> tag sends no Authorization header — the route answers 401 and
// every photo falls back to initials (proven live 2026-12-08). So the
// avatar fetches the bytes with axios (Bearer attached) and renders a
// blob object URL instead. Any failure — no photo yet, file gone from
// disk, network error — falls back to the initials tile, never a broken
// image.
import React, { useEffect, useState } from "react";
import axios from "axios";

// One network fetch per photo URL per session, shared by the three
// avatar spots that show the same contact (strip + row + header).
const blobCache = new Map();
function fetchPhotoBlob(url) {
  if (!blobCache.has(url)) {
    const p = axios
      .get(url, { responseType: "blob" })
      .then((r) => r.data)
      .catch((err) => {
        blobCache.delete(url);
        throw err;
      });
    blobCache.set(url, p);
  }
  return blobCache.get(url);
}

export function initialForName(name, phone) {
  const label = (name || "").trim() || (phone ? `+${phone}` : "W");
  const ch = (label.replace(/^\+/, "") || "W").trim().charAt(0).toUpperCase();
  return ch || "W";
}

export default function WhatsAppAvatar({
  photoUrl = null,
  name = "",
  phone = "",
  // Size + shape come from the caller (h-12 w-12 in the strip, h-11 w-11
  // in list rows, h-9 w-9 in the thread header).
  className = "h-11 w-11",
  // Fallback tile colours come from the caller (active/new = green, idle
  // = neutral) so the avatar matches the row/strip state around it.
  fallbackClassName = "bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]",
  title = "",
}) {
  const [failed, setFailed] = useState(false);
  const [src, setSrc] = useState(null);
  // Fetch the photo bytes (Bearer-authed) and render a blob URL. A new
  // photo URL (e.g. after an on-demand refresh) retries the fetch; the
  // object URL is revoked when it is replaced or unmounted.
  useEffect(() => {
    setFailed(false);
    setSrc(null);
    if (!photoUrl) return undefined;
    let cancelled = false;
    let objectUrl = null;
    fetchPhotoBlob(photoUrl)
      .then((blob) => {
        if (cancelled) return;
        // A non-image body (e.g. a JSON 401/410 that slipped through)
        // must not render as a broken image.
        if (!blob || typeof blob.type !== "string" || !blob.type.startsWith("image/")) {
          setFailed(true);
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        if (!cancelled) setSrc(objectUrl);
        else URL.revokeObjectURL(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [photoUrl]);
  const initials = initialForName(name, phone);
  return (
    <span
      className={`relative shrink-0 inline-grid place-items-center overflow-hidden rounded-full text-sm font-bold ${className} ${fallbackClassName}`}
      aria-hidden="true"
      title={title || undefined}
    >
      {src && !failed ? (
        <img
          src={src}
          alt=""
          className="h-full w-full object-cover"
          loading="lazy"
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="leading-none">{initials}</span>
      )}
    </span>
  );
}

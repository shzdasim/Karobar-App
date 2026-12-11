// WhatsAppContactPicker — recipient picker for drag-and-drop document
// sharing (2026-12-11). Opened by WhatsAppInbox when a Karobar document is
// dropped with NO chat open. Picking a contact opens the send-confirmation
// modal for that contact; it never sends anything itself.
//
// List source: GET /api/whatsapp/conversations (name + phone). Contacts
// with no/invalid phone are filtered out (see filterPickerContacts in
// utils/whatsappDocumentSend.js). Search filters name and phone digits.
// Empty states: no conversations at all → "No WhatsApp conversations
// yet"; a search with no matches → "No contacts match …".
//
// Rendered through a portal to document.body at z-[120] (above the
// WhatsApp popup's z-[100]) so it is never clipped by the thread's
// overflow containers. Escape / backdrop click / Cancel close it.
import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import axios from "axios";
import { XMarkIcon, MagnifyingGlassIcon } from "@heroicons/react/24/outline";
import WhatsAppAvatar from "./WhatsAppAvatar.jsx";
import {
  filterPickerContacts,
  displayNameForContact,
} from "@/utils/whatsappDocumentSend.js";

export default function WhatsAppContactPicker({ onSelect, onClose }) {
  const [conversations, setConversations] = useState([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data } = await axios.get("/api/whatsapp/conversations");
        if (!cancelled) setConversations(data?.data || []);
      } catch {
        if (!cancelled) setLoadError("Could not load WhatsApp conversations");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape") onClose?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const filtered = useMemo(
    () => filterPickerContacts(conversations, query),
    [conversations, query]
  );
  const hasAnySendable = useMemo(
    () => filterPickerContacts(conversations, "").length > 0,
    [conversations]
  );

  return createPortal(
    <div
      data-testid="document-contact-picker"
      role="dialog"
      aria-modal="true"
      aria-label="Choose who to send to on WhatsApp"
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md max-h-[85dvh] flex flex-col rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-gray-200 dark:border-slate-700 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-bold truncate">Send on WhatsApp</h2>
            <p className="text-xs text-gray-500 dark:text-slate-400 truncate">
              Choose who to send this document to
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close contact picker"
            className="shrink-0 p-1.5 rounded-lg text-gray-500 hover:text-gray-800 hover:bg-gray-200 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-700 cursor-pointer"
          >
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>

        <div className="px-4 pt-3 pb-2 shrink-0">
          <div className="relative">
            <MagnifyingGlassIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search name or phone…"
              aria-label="Search WhatsApp contacts"
              className="w-full rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 pl-9 pr-3 py-2 text-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#25D366]"
            />
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-2">
          {loading ? (
            <p className="p-4 text-sm text-gray-500 dark:text-slate-400">
              Loading conversations…
            </p>
          ) : loadError ? (
            <p className="p-4 text-sm text-rose-600 dark:text-rose-400">{loadError}</p>
          ) : !hasAnySendable ? (
            <div className="p-4 text-sm text-gray-600 dark:text-slate-300">
              <p className="font-semibold text-gray-900 dark:text-slate-100">
                No WhatsApp conversations yet
              </p>
              <p className="mt-1">
                When a customer messages the linked shop number, their chat
                appears here. Open a chat first, or wait for a message, then
                drop the document again.
              </p>
            </div>
          ) : filtered.length === 0 ? (
            <p className="p-4 text-sm text-gray-500 dark:text-slate-400">
              No contacts match “{query}”.
            </p>
          ) : (
            filtered.map((c) => (
              <button
                key={c.phone}
                type="button"
                onClick={() => onSelect?.({ phone: c.phone, name: displayNameForContact(c) })}
                className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-gray-100 dark:hover:bg-slate-700/60 flex items-center gap-3 transition-colors cursor-pointer"
              >
                <WhatsAppAvatar
                  photoUrl={c.photo_url || null}
                  name={c.display_name || ""}
                  phone={c.phone}
                  className="h-10 w-10"
                  fallbackClassName="bg-[#00A884] text-white"
                />
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-semibold truncate">
                    {displayNameForContact(c)}
                  </span>
                  <span className="block text-xs text-gray-500 dark:text-slate-400 truncate">
                    +{c.phone}
                  </span>
                </span>
              </button>
            ))
          )}
        </div>

        <div className="px-4 py-3 border-t border-gray-200 dark:border-slate-700 shrink-0 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            data-testid="document-picker-cancel"
            className="px-4 py-2 text-sm font-semibold rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-800 dark:bg-slate-700 dark:hover:bg-slate-600 dark:text-slate-100 cursor-pointer"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

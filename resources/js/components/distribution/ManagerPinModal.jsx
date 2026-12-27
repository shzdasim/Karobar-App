import React, { useEffect, useRef, useState } from "react";
import { IconAlertTriangle, IconLock } from "@tabler/icons-react";

/**
 * Manager PIN prompt for the licence/NTN Enforce block on a distribution
 * invoice. Confirming retries the exact same save with manager_pin;
 * cancelling leaves the invoice unsaved and untouched.
 */
export default function ManagerPinModal({ isOpen, message, onClose, onConfirm }) {
  const [pin, setPin] = useState("");
  const inputRef = useRef(null);

  useEffect(() => {
    if (isOpen) {
      setPin("");
      setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const submit = (e) => {
    e?.preventDefault();
    if (!pin.trim()) return;
    onConfirm?.({ manager_pin: pin.trim(), licence_override: true });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <form
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        aria-label="Manager PIN required"
        className="bg-white dark:bg-slate-800 rounded-[5px] shadow-2xl border border-amber-400 dark:border-amber-700 max-w-md w-full p-5 space-y-4"
      >
        <div className="flex items-start gap-3">
          <div className="p-2 rounded-full bg-amber-100 dark:bg-amber-900/60 text-amber-600 dark:text-amber-300 shrink-0">
            <IconAlertTriangle className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-base font-bold text-slate-900 dark:text-white">
              Licence / NTN check — manager PIN needed
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">
              {message ||
                "Settings → Sales is set to Enforce for distribution customer licence & NTN, so this invoice cannot save yet. A manager can allow this one invoice with the manager PIN."}
            </p>
          </div>
        </div>

        <div className="space-y-1">
          <label
            htmlFor="distribution-manager-pin"
            className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
          >
            Manager PIN
          </label>
          <div className="relative">
            <IconLock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              id="distribution-manager-pin"
              ref={inputRef}
              type="password"
              inputMode="numeric"
              autoComplete="off"
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              placeholder="Enter manager PIN"
              className="w-full h-[38px] pl-9 pr-3 text-sm rounded-[5px] border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#0E7490]"
            />
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            The PIN allows this invoice only. Update the customer licence/NTN
            details so the next invoice saves without it.
          </p>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-2 text-xs font-semibold rounded-[5px] border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            Cancel (Esc)
          </button>
          <button
            type="submit"
            disabled={!pin.trim()}
            className="px-4 py-2 text-xs font-bold rounded-[5px] bg-[#0E7490] hover:bg-[#155E75] disabled:opacity-50 text-white shadow-sm cursor-pointer"
          >
            Allow &amp; Save Invoice
          </button>
        </div>
      </form>
    </div>
  );
}

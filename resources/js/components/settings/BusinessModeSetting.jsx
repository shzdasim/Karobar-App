// Settings -> Business Mode (Distribution Module 1, design shots
// 01/02/15). Three plain-word cards: Retail / Distribution /
// Retail + Distribution. Distribution is a PAID ADD-ON: without it
// on the licence the two distribution cards cannot be picked and
// this tab explains plainly where to upgrade — no locked teasers in
// billing. Switching mode never deletes data; the other mode's
// screens hide and come back. Setting.jsx owns load/save; this
// component only edits form.business_mode (confirm first, then the
// page Save posts it).
import React, { useState } from "react";
import { Link } from "react-router-dom";
import {
  IconBuildingStore as StoreIcon,
  IconTruckDelivery as TruckIcon,
  IconArrowsExchange as ExchangeIcon,
  IconCheck as CheckIcon,
} from "@tabler/icons-react";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { BUSINESS_MODE_LABELS } from "@/utils/distribution.js";

const MODES = [
  {
    value: "retail",
    title: "Retail",
    icon: StoreIcon,
    blurb: "For a pharmacy / shop counter. Walk-in customers, quick bills, prescription and refill work.",
    points: ["Retail bill & Barcode POS", "Prescription, refills, loyalty", "WhatsApp customer replies"],
  },
  {
    value: "distribution",
    title: "Distribution",
    icon: TruckIcon,
    paid: true,
    blurb: "For a distribution house. You supply pharmacies and shops town by town through salesmen.",
    points: ["Distribution invoices & recovery", "Towns, areas, salesmen & routes", "Companies, claims & gatepass"],
  },
  {
    value: "both",
    title: "Retail + Distribution",
    icon: ExchangeIcon,
    paid: true,
    blurb: "Both together in one software. Counter retail and town supply — one stock, one ledger.",
    points: ["Everything in Retail", "Everything in Distribution", "No double entry, ever"],
  },
];

export default function BusinessModeSetting({ form, setForm, disableInputs, adminOnly = false }) {
  const { distributionEntitled, distributionGrandfathered, businessMode } =
    useSaleSystem();
  const selected = form.business_mode || "retail";
  // Picking a different mode asks first (never deletes data).
  const [pendingMode, setPendingMode] = useState(null);

  const pick = (value) => {
    if (disableInputs || value === selected) return;
    if (value !== "retail" && !distributionEntitled) return;
    setPendingMode(value);
  };

  const confirmPick = () => {
    if (!pendingMode) return;
    setForm((s) => ({ ...s, business_mode: pendingMode }));
    setPendingMode(null);
  };

  return (
    <div
      data-business-mode-setting
      className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 sm:p-5 space-y-4"
    >
      <div>
        <h3 className="text-base font-bold text-gray-900 dark:text-slate-100">
          How does your business sell?
        </h3>
        <p className="text-sm text-gray-600 dark:text-slate-300">
          Pick one. This only changes which screens you see — your products,
          stock, customers and balances stay the same. You can change it later.
        </p>
        {adminOnly && (
          <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">
            Only an Admin can change the Business Mode. You can view it here —
            ask the shop owner/Admin to switch.
          </p>
        )}
      </div>

      <div
        role="radiogroup"
        aria-label="Business Mode"
        className="grid grid-cols-1 md:grid-cols-3 gap-3"
      >
        {MODES.map((mode) => {
          const Icon = mode.icon;
          const isSelected = selected === mode.value;
          const locked = mode.paid && !distributionEntitled;
          return (
            <label
              key={mode.value}
              className={`relative block rounded-xl border-2 p-4 space-y-2 ${
                isSelected
                  ? "border-[#0e7490] bg-cyan-50/60 dark:bg-cyan-950/30"
                  : "border-gray-200 dark:border-slate-700"
              } ${locked || disableInputs ? "opacity-70" : "cursor-pointer"}`}
            >
              <input
                type="radio"
                name="business_mode"
                value={mode.value}
                checked={isSelected}
                disabled={disableInputs || locked}
                onChange={() => pick(mode.value)}
                className="absolute right-3 top-3 h-4 w-4 accent-[#0e7490]"
              />
              <span className="inline-flex p-2 rounded-lg bg-cyan-700/10 text-[#0e7490] dark:text-cyan-300">
                <Icon className="w-5 h-5" />
              </span>
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-bold text-gray-900 dark:text-slate-100">
                  {mode.title}
                </span>
                {mode.paid && (
                  <span className="rounded-full bg-amber-100 dark:bg-amber-900/50 px-2 py-0.5 text-[10px] font-bold tracking-wide text-amber-800 dark:text-amber-200">
                    PAID ADD-ON
                  </span>
                )}
              </span>
              <span className="block text-xs leading-snug text-gray-600 dark:text-slate-300">
                {mode.blurb}
              </span>
              <span className="block space-y-1">
                {mode.points.map((point) => (
                  <span
                    key={point}
                    className="flex items-center gap-1.5 text-xs text-gray-700 dark:text-slate-200"
                  >
                    <CheckIcon className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    {point}
                  </span>
                ))}
              </span>
            </label>
          );
        })}
      </div>

      {pendingMode && (
        <div
          role="alertdialog"
          aria-label="Confirm business mode change"
          className="rounded-xl border-2 border-[#0e7490] bg-cyan-50/70 dark:bg-cyan-950/30 p-4 space-y-3"
        >
          <p className="text-sm text-gray-800 dark:text-slate-100">
            Switch to <strong>{BUSINESS_MODE_LABELS[pendingMode]}</strong>?
            Switching mode <strong>never deletes data</strong> — screens for
            the other mode are hidden, and everything comes back if you switch
            again. The change applies when you press Save Settings.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={confirmPick}
              className="products-action products-action-primary theme-btn-primary"
              autoFocus
            >
              Yes, switch to {BUSINESS_MODE_LABELS[pendingMode]}
            </button>
            <button
              type="button"
              onClick={() => setPendingMode(null)}
              className="products-action theme-btn-secondary"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {distributionEntitled ? (
        <p className="rounded-xl border-l-4 border-[#0e7490] bg-gray-50 dark:bg-slate-800/70 px-4 py-3 text-sm text-gray-700 dark:text-slate-200">
          <strong>Distribution add-on: active on your licence</strong>
          {distributionGrandfathered ? " (included with your current plan)" : ""}.
          Switching mode never deletes data. Screens for the other mode are
          hidden, and everything comes back if you switch again.{" "}
          <span className="people-shortcut">Ctrl+Alt+M</span> opens this page
          from anywhere.
          {selected !== businessMode && (
            <>
              {" "}You picked <strong>{BUSINESS_MODE_LABELS[selected]}</strong> —
              press <strong>Save Settings</strong> to apply it.
            </>
          )}
        </p>
      ) : (
        <p className="rounded-xl border-l-4 border-amber-500 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 text-sm text-gray-700 dark:text-slate-200">
          <strong>Distribution is a paid add-on and is not on your licence yet.</strong>{" "}
          Retail keeps working exactly as it is now — nothing is locked or
          hidden in your daily billing. To add town supply, salesmen &amp;
          routes and distribution invoices, upgrade your licence in{" "}
          <Link
            to="/settings?tab=license"
            className="font-bold text-[#0e7490] dark:text-cyan-300 underline"
          >
            Settings → License
          </Link>
          , then come back here and pick Distribution or Retail + Distribution.
        </p>
      )}

      <p className="text-xs text-gray-500 dark:text-slate-400">
        Keyboard: <span className="people-shortcut">Tab</span> to a card,{" "}
        <span className="people-shortcut">←</span>{" "}
        <span className="people-shortcut">→</span> pick mode,{" "}
        <span className="people-shortcut">Enter</span> confirm,{" "}
        <span className="people-shortcut">Alt+S</span> save.
      </p>
    </div>
  );
}

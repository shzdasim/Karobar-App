// Settings -> Sales -> Distribution customer licence & NTN
// (Distribution Module 1, design shot 22). Off / Warn (default) /
// Enforce — same pattern as prescription rules: a busy counter or
// supply desk is never forced; enforcement is the owner's choice.
// Also: warn-days, the editable Customer Types list, the doctor
// registration label, and print licence/NTN on the distribution
// invoice. Setting.jsx owns load/save (Sales tab fields).
import React, { useState } from "react";
import { IconX as XIcon, IconPlus as PlusIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";
import { parseCustomerTypes } from "@/utils/distribution.js";

const LICENCE_MODES = [
  {
    value: "off",
    title: "Off",
    blurb: "No licence/NTN checks anywhere. Fields still exist on the customer form for record.",
  },
  {
    value: "warn",
    title: "Warn",
    badge: "Recommended",
    blurb: "Badge on customer list, warning on invoice when licence is expired, expiring or missing. Billing always allowed.",
  },
  {
    value: "enforce",
    title: "Enforce",
    blurb: "Distribution invoice cannot save for a customer with expired/missing licence or missing NTN. Manager override with PIN.",
  },
];

export default function DistributionLicenceSetting({ form, setForm, disableInputs }) {
  const mode = form.distribution_licence_mode || "warn";
  const customerTypes = parseCustomerTypes(form.distribution_customer_types);
  const [newType, setNewType] = useState("");
  const [typeError, setTypeError] = useState("");

  const set = (patch) => setForm((s) => ({ ...s, ...patch }));

  const addType = () => {
    const label = newType.trim();
    if (!label) {
      setTypeError("Type a customer type name first, then press Add.");
      return;
    }
    if (customerTypes.some((t) => t.toLowerCase() === label.toLowerCase())) {
      setTypeError(`"${label}" is already in the list.`);
      return;
    }
    set({ distribution_customer_types: [...customerTypes, label] });
    setNewType("");
    setTypeError("");
  };

  const removeType = (label) => {
    if (customerTypes.length <= 1) {
      setTypeError("Keep at least one customer type in the list.");
      return;
    }
    set({
      distribution_customer_types: customerTypes.filter((t) => t !== label),
    });
    setTypeError("");
  };

  return (
    <div
      data-distribution-licence-setting
      className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 sm:p-5 space-y-4"
    >
      <div>
        <h3 className="text-base font-bold text-gray-900 dark:text-slate-100">
          Distribution customer licence &amp; NTN
        </h3>
        <p className="text-sm text-gray-600 dark:text-slate-300">
          Applies to distribution customers only (pharmacy, wholesale, doctor,
          institute, distributor, stockist). Retail counter is never affected.
        </p>
      </div>

      <div
        role="radiogroup"
        aria-label="Distribution customer licence and NTN rule"
        className="grid grid-cols-1 md:grid-cols-3 gap-3"
      >
        {LICENCE_MODES.map((option) => {
          const isSelected = mode === option.value;
          return (
            <label
              key={option.value}
              className={`relative block rounded-xl border-2 p-4 space-y-1.5 ${
                isSelected
                  ? "border-[#0e7490] bg-cyan-50/60 dark:bg-cyan-950/30"
                  : "border-gray-200 dark:border-slate-700"
              } ${disableInputs ? "opacity-70" : "cursor-pointer"}`}
            >
              <input
                type="radio"
                name="distribution_licence_mode"
                value={option.value}
                checked={isSelected}
                disabled={disableInputs}
                onChange={() => set({ distribution_licence_mode: option.value })}
                className="absolute right-3 top-3 h-4 w-4 accent-[#0e7490]"
              />
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-bold text-gray-900 dark:text-slate-100">
                  {option.title}
                </span>
                {option.badge && (
                  <span className="rounded-full bg-cyan-100 dark:bg-cyan-900/60 px-2 py-0.5 text-[10px] font-bold text-[#0e7490] dark:text-cyan-200">
                    {option.badge}
                  </span>
                )}
              </span>
              <span className="block text-xs leading-snug text-gray-600 dark:text-slate-300">
                {option.blurb}
              </span>
            </label>
          );
        })}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <label className="block space-y-1.5">
          <span className="text-sm font-semibold text-gray-800 dark:text-slate-100">
            Warn when licence expires within
          </span>
          <span className="flex items-center gap-2">
            <input
              type="number"
              name="distribution_licence_warn_days"
              min="0"
              max="365"
              step="1"
              value={form.distribution_licence_warn_days ?? 30}
              disabled={disableInputs || mode === "off"}
              onChange={(e) =>
                set({
                  distribution_licence_warn_days: Math.max(
                    0,
                    Math.min(365, Number(e.target.value) || 0)
                  ),
                })
              }
              className="g-input w-28"
            />
            <span className="text-sm text-gray-600 dark:text-slate-300">days</span>
          </span>
          <span className="block text-xs text-gray-500 dark:text-slate-400">
            Default 30 days. The customer list badge and invoice warning use
            this window.
          </span>
        </label>

        <label className="block space-y-1.5">
          <span className="text-sm font-semibold text-gray-800 dark:text-slate-100">
            Doctor registration label
          </span>
          <input
            type="text"
            name="distribution_doctor_label"
            value={form.distribution_doctor_label || ""}
            disabled={disableInputs}
            onChange={(e) => set({ distribution_doctor_label: e.target.value })}
            placeholder="PMDC Registration No."
            className="g-input w-full"
          />
          <span className="block text-xs text-gray-500 dark:text-slate-400">
            Shown on doctor customers instead of drug licence. Change it if
            your area uses another council name.
          </span>
        </label>
      </div>

      <div className="space-y-2">
        <span className="text-sm font-semibold text-gray-800 dark:text-slate-100">
          Customer Types
        </span>
        <div className="flex flex-wrap gap-2" data-customer-types-list>
          {customerTypes.map((label) => (
            <span
              key={label}
              className="inline-flex items-center gap-1.5 rounded-full border border-gray-300 dark:border-slate-600 bg-gray-50 dark:bg-slate-800 px-3 py-1 text-sm text-gray-800 dark:text-slate-100"
            >
              {label}
              <button
                type="button"
                disabled={disableInputs}
                onClick={() => removeType(label)}
                aria-label={`Remove customer type ${label}`}
                title={`Remove ${label}`}
                className="text-gray-500 hover:text-red-600 disabled:opacity-50 cursor-pointer"
              >
                <XIcon className="w-3.5 h-3.5" />
              </button>
            </span>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            name="distribution_customer_types"
            value={newType}
            disabled={disableInputs}
            onChange={(e) => setNewType(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addType();
              }
            }}
            placeholder="Add your own type, e.g. Chain Pharmacy"
            aria-label="New customer type"
            className="g-input w-72 max-w-full"
          />
          <button
            type="button"
            disabled={disableInputs}
            onClick={addType}
            className="products-action theme-btn-secondary"
          >
            <PlusIcon className="w-4 h-4" /> Add type
          </button>
        </div>
        {typeError && (
          <p role="alert" className="text-xs font-semibold text-red-600 dark:text-red-400">
            {typeError}
          </p>
        )}
        <p className="text-xs text-gray-500 dark:text-slate-400">
          Editable list — add your own types here. Removing a type never
          changes customers already saved with it.
        </p>
      </div>

      <div className="flex items-start justify-between gap-3 rounded-xl border border-gray-200 dark:border-slate-700 px-4 py-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-gray-800 dark:text-slate-100">
            Print customer licence No. + NTN on distribution invoice
          </p>
          <p className="text-xs text-gray-500 dark:text-slate-400">
            On by default. CNIC is never printed.
          </p>
          {/* Search/highlight anchor for this setting key. */}
          <input
            type="hidden"
            name="distribution_print_licence_ntn"
            value={form.distribution_print_licence_ntn ? "1" : "0"}
            readOnly
          />
        </div>
        <ClinicalToggle
          checked={Boolean(form.distribution_print_licence_ntn)}
          disabled={disableInputs}
          label="Print customer licence No. and NTN on distribution invoice"
          onChange={(v) => set({ distribution_print_licence_ntn: v })}
        />
      </div>

      <p className="rounded-xl border-l-4 border-[#0e7490] bg-gray-50 dark:bg-slate-800/70 px-4 py-3 text-sm text-gray-700 dark:text-slate-200">
        Default is <strong>Warn</strong>. A busy counter or supply desk is
        never forced — enforcement is the owner&apos;s Settings choice,
        exactly like prescription rules.
      </p>
    </div>
  );
}

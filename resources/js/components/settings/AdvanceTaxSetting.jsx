// resources/js/components/settings/AdvanceTaxSetting.jsx
// Advance income tax u/s 236H settings — lives in the Tax & FBR tab
// (Setting.jsx owns load/save; this component only edits `form`).
// Off by default. Plain-language contract for the shop:
// - Distributor charges 236H on our purchases -> receivable from FBR.
// - We collect 236H on WHOLESALE sales only -> payable to FBR.
// - Retail/POS sales to end consumers never carry it.
// - It is not profit margin: charged tax is held for FBR, paid tax is
//   adjustable in the annual return.
import React from "react";
import { Link } from "react-router-dom";
import { IconReceiptTax as ReceiptPercentIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";

const inputClass =
  "w-full h-9 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100 disabled:opacity-50";
const labelClass =
  "block text-xs font-bold text-gray-700 dark:text-slate-300 mb-1";
const hintClass = "mt-1 text-[11px] leading-snug text-gray-500 dark:text-slate-400";

function ToggleRow({ label, hint, checked, disabled, onChange }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="text-sm font-bold text-gray-900 dark:text-slate-100">{label}</p>
        {hint && <p className={hintClass}>{hint}</p>}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-xs font-bold text-gray-700 dark:text-slate-300">
          {checked ? "Yes" : "No"}
        </span>
        <ClinicalToggle checked={checked} disabled={disabled} label={label} onChange={onChange} />
      </div>
    </div>
  );
}

export default function AdvanceTaxSetting({ form, setForm, disableInputs }) {
  const set = (name, value) => setForm((s) => ({ ...s, [name]: value }));
  const enabled = Boolean(form.advance_tax_enabled);
  const mode = form.advance_tax_wholesale_mode === "absorb" ? "absorb" : "charge";

  return (
    <div
      data-advance-tax-setting
      className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span className="p-2 rounded-xl bg-emerald-700 text-white shrink-0">
            <ReceiptPercentIcon className="w-5 h-5" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
              Advance tax u/s 236H
            </h3>
            <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
              Distributors charge advance tax on your purchases (a receivable
              from FBR, adjustable in your annual return). On wholesale sales
              you collect it from the retailer and deposit it with FBR.
              Retail sales to end consumers never carry it. It is not part
              of your profit margin.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-xs font-bold text-gray-700 dark:text-slate-300">
            {enabled ? "On" : "Off"}
          </span>
          <ClinicalToggle
            checked={enabled}
            disabled={disableInputs}
            label="Enable advance tax 236H"
            onChange={(v) => set("advance_tax_enabled", v)}
          />
        </div>
      </div>

      {!enabled && (
        <p className="text-xs leading-snug text-gray-500 dark:text-slate-400">
          Off: no advance-tax fields appear on purchase or wholesale
          invoices, and nothing is recorded — exactly as before. Configure
          the rates below first, then switch it on.
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={labelClass} htmlFor="advance-tax-atl-rate">
            ATL rate (%)
          </label>
          <input
            id="advance-tax-atl-rate"
            type="number"
            inputMode="decimal"
            min="0"
            max="100"
            step="0.01"
            disabled={disableInputs}
            value={form.advance_tax_atl_rate ?? 0.5}
            onChange={(e) => set("advance_tax_atl_rate", e.target.value)}
            className={inputClass}
          />
          <p className={hintClass}>For buyers on the Active Taxpayer List (filer). Law: 0.5%.</p>
        </div>
        <div>
          <label className={labelClass} htmlFor="advance-tax-non-atl-rate">
            Non-ATL rate (%)
          </label>
          <input
            id="advance-tax-non-atl-rate"
            type="number"
            inputMode="decimal"
            min="0"
            max="100"
            step="0.01"
            disabled={disableInputs}
            value={form.advance_tax_non_atl_rate ?? 2.5}
            onChange={(e) => set("advance_tax_non_atl_rate", e.target.value)}
            className={inputClass}
          />
          <p className={hintClass}>
            For buyers not on ATL — and for customers whose ATL status is
            still unknown. Law: 2.5%.
          </p>
        </div>
      </div>

      <ToggleRow
        label="Our shop is on ATL (filer)"
        hint="Decides the rate distributors charge us on purchases: ATL rate when on, non-ATL rate when off. The exact amount on the supplier bill always wins."
        checked={Boolean(form.advance_tax_shop_atl)}
        disabled={disableInputs}
        onChange={(v) => set("advance_tax_shop_atl", v)}
      />

      <ToggleRow
        label="Record advance tax on purchase invoices"
        hint="Adds the 236H amount to what we pay the supplier and tracks it as a receivable with its CPR number."
        checked={form.advance_tax_purchase_record !== false}
        disabled={disableInputs}
        onChange={(v) => set("advance_tax_purchase_record", v)}
      />

      <div>
        <span className={labelClass}>On wholesale sales, who bears the tax?</span>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {[
            {
              value: "charge",
              title: "Charge the customer (recommended)",
              body: "Added to the wholesale bill total. The customer claims it in their return; you deposit it with FBR.",
            },
            {
              value: "absorb",
              title: "Absorb it ourselves",
              body: "Bill total unchanged; the tax comes out of our margin. The customer still gets the credit — you still deposit it.",
            },
          ].map((opt) => (
            <button
              key={opt.value}
              type="button"
              disabled={disableInputs}
              aria-pressed={mode === opt.value}
              onClick={() => set("advance_tax_wholesale_mode", opt.value)}
              className={`text-left rounded-xl border p-3 disabled:opacity-50 ${
                mode === opt.value
                  ? "border-emerald-700 bg-emerald-50 dark:bg-emerald-950/40"
                  : "border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800"
              }`}
            >
              <span className="block text-sm font-bold text-gray-900 dark:text-slate-100">
                {opt.title}
              </span>
              <span className="block text-xs leading-snug text-gray-600 dark:text-slate-300 mt-0.5">
                {opt.body}
              </span>
            </button>
          ))}
        </div>
        <p className={hintClass}>
          Set each customer&apos;s and supplier&apos;s ATL status on their
          page. Track CPRs, deposits and certificates in the{" "}
          <Link
            to="/reports?tab=advance-tax"
            className="font-bold text-emerald-800 dark:text-emerald-300 underline"
          >
            Advance Tax 236H report
          </Link>
          .
        </p>
      </div>
    </div>
  );
}

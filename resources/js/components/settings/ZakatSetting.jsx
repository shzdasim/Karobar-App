// resources/js/components/settings/ZakatSetting.jsx
// Zakat snapshot settings — lives in the Tax & FBR tab (Setting.jsx owns
// load/save; this component only edits `form`). Off by default.
// Plain-language contract: zakat on stock/cash/udhaar is self-assessed;
// the app is a calculator, not a fatwa — every method choice is here
// with a label, and the snapshot freezes the choices used that year.
import React from "react";
import { Link } from "react-router-dom";
import { IconScale as ScaleIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";
import {
  VALUATION_BASES, NISAB_BASES, LIABILITIES_MODES, ANNIVERSARY_TYPES,
  nisabAmount, parseZakatSettings,
} from "@/utils/zakat.js";

const inputClass =
  "w-full h-9 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100 disabled:opacity-50";
const labelClass = "block text-xs font-bold text-gray-700 dark:text-slate-300 mb-1";
const hintClass = "mt-1 text-[11px] leading-snug text-gray-500 dark:text-slate-400";
const fmtRs = (v) => `Rs. ${Number(v || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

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

function Select({ id, label, hint, value, options, disabled, onChange }) {
  return (
    <div>
      <label className={labelClass} htmlFor={id}>{label}</label>
      <select id={id} disabled={disabled} value={value}
        onChange={(e) => onChange(e.target.value)} className={inputClass}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

export default function ZakatSetting({ form, setForm, disableInputs }) {
  const set = (name, value) => setForm((s) => ({ ...s, [name]: value }));
  const enabled = Boolean(form.zakat_enabled);
  const parsed = parseZakatSettings(form);
  const nisab = nisabAmount(parsed);

  return (
    <div data-zakat-setting
      className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span className="p-2 rounded-xl bg-emerald-700 text-white shrink-0">
            <ScaleIcon className="w-5 h-5" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
              Zakat snapshot
            </h3>
            <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
              Zakat on shop stock, cash, bank balances and customer udhaar is
              self-assessed — bank deduction on savings does not cover it.
              On your zakat date, capture a snapshot: stock (expired
              excluded), cash/bank, receivables and debts are frozen into a
              statement you finalise and track payments against. This is a
              calculator, not a fatwa — confirm the method with a scholar.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-xs font-bold text-gray-700 dark:text-slate-300">
            {enabled ? "On" : "Off"}
          </span>
          <ClinicalToggle checked={enabled} disabled={disableInputs}
            label="Enable zakat snapshot"
            onChange={(v) => set("zakat_enabled", v)} />
        </div>
      </div>

      {!enabled && (
        <p className="text-xs leading-snug text-gray-500 dark:text-slate-400">
          Off: no snapshot can be captured — exactly as before. Past
          snapshots stay readable under Reports → Zakat. Configure the method below first,
          then switch it on.
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Select id="zakat-valuation-basis" label="Stock valuation"
          hint="How stock-in-trade is valued on the zakat date. All three figures are shown on the snapshot."
          value={parsed.valuationBasis} options={VALUATION_BASES} disabled={disableInputs}
          onChange={(v) => set("zakat_valuation_basis", v)} />
        <Select id="zakat-nisab-basis" label="Nisab basis"
          hint="Silver nisab is the usual basis for cash and trade goods in Pakistan."
          value={parsed.nisabBasis} options={NISAB_BASES} disabled={disableInputs}
          onChange={(v) => set("zakat_nisab_basis", v)} />
        <div>
          <label className={labelClass} htmlFor="zakat-silver-price">
            Silver price per tola (Rs.)
          </label>
          <input id="zakat-silver-price" type="number" inputMode="decimal" min="0" step="0.01"
            disabled={disableInputs} value={form.zakat_silver_price_per_tola ?? 0}
            onChange={(e) => set("zakat_silver_price_per_tola", e.target.value)}
            className={inputClass} />
          <p className={hintClass}>Enter the current market rate yourself — there is no live feed.</p>
        </div>
        <div>
          <label className={labelClass} htmlFor="zakat-gold-price">
            Gold price per tola (Rs.)
          </label>
          <input id="zakat-gold-price" type="number" inputMode="decimal" min="0" step="0.01"
            disabled={disableInputs} value={form.zakat_gold_price_per_tola ?? 0}
            onChange={(e) => set("zakat_gold_price_per_tola", e.target.value)}
            className={inputClass} />
          <p className={hintClass}>
            {nisab > 0
              ? `Nisab on the ${parsed.nisabBasis} basis works out to ${fmtRs(nisab)}.`
              : "Nisab cannot be worked out until the metal price is entered."}
          </p>
        </div>
        <div>
          <label className={labelClass} htmlFor="zakat-metal-price-date">
            Metal price date
          </label>
          <input id="zakat-metal-price-date" type="date" disabled={disableInputs}
            value={form.zakat_metal_price_date || ""}
            onChange={(e) => set("zakat_metal_price_date", e.target.value)}
            className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor="zakat-metal-price-source">
            Metal price source
          </label>
          <input id="zakat-metal-price-source" type="text" disabled={disableInputs}
            placeholder="e.g. Sarafa market rate"
            value={form.zakat_metal_price_source || ""}
            onChange={(e) => set("zakat_metal_price_source", e.target.value)}
            className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor="zakat-doubtful-percent">
            Doubtful receivables (%)
          </label>
          <input id="zakat-doubtful-percent" type="number" inputMode="decimal"
            min="0" max="100" step="0.01" disabled={disableInputs}
            value={form.zakat_doubtful_percent ?? 0}
            onChange={(e) => set("zakat_doubtful_percent", e.target.value)}
            className={inputClass} />
          <p className={hintClass}>
            Share of customer udhaar you do not expect to collect — excluded
            from the zakatable base.
          </p>
        </div>
        <Select id="zakat-liabilities-mode" label="Liabilities"
          hint="Supplier payables and manual loans (added on the snapshot) are deducted on this basis."
          value={parsed.liabilitiesMode} options={LIABILITIES_MODES} disabled={disableInputs}
          onChange={(v) => set("zakat_liabilities_mode", v)} />
        <Select id="zakat-anniversary-type" label="Zakat anniversary"
          hint="Lunar year is 2.5%; a Gregorian (solar) year uses 2.577%."
          value={parsed.anniversaryType} options={ANNIVERSARY_TYPES} disabled={disableInputs}
          onChange={(v) => set("zakat_anniversary_type", v)} />
        <div>
          <label className={labelClass} htmlFor="zakat-anniversary-date">
            Anniversary date
          </label>
          <input id="zakat-anniversary-date" type="date" disabled={disableInputs}
            value={form.zakat_anniversary_date || ""}
            onChange={(e) => set("zakat_anniversary_date", e.target.value)}
            className={inputClass} />
          <p className={hintClass}>Your hawl anniversary — capture the snapshot on this date.</p>
        </div>
      </div>

      <ToggleRow
        label="Include advance tax receivable"
        hint="Count the refundable advance tax u/s 236H paid on purchases as a receivable in the base. Leave off unless your scholar advises including it."
        checked={Boolean(form.zakat_include_advance_tax)}
        disabled={disableInputs}
        onChange={(v) => set("zakat_include_advance_tax", v)} />

      {enabled && (
        <p className="text-xs leading-snug text-gray-500 dark:text-slate-400">
          Capture and finalise snapshots under{" "}
          <Link to="/reports/financial?tab=zakat"
            className="font-bold text-emerald-700 dark:text-emerald-400 underline">
            Reports → Zakat
          </Link>.
        </p>
      )}
    </div>
  );
}

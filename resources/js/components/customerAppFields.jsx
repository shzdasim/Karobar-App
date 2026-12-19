// Shared form fields for the City Pharmacy customer app screens:
// Settings -> Customer App (true settings) and the Online Orders
// management tabs (Deals / Coupons / App Content). One definition so
// both homes look and behave identically — no duplicate copies.
import React from "react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";

export const inputClass =
  "w-full h-10 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-400 dark:border-slate-500 text-gray-900 dark:text-slate-100 disabled:opacity-50";
export const labelClass = "block text-sm font-bold text-gray-800 dark:text-slate-200 mb-1";
export const hintClass = "mt-1 text-[13px] leading-snug text-gray-600 dark:text-slate-400";
// Solid surface (never transparent over a glass/coloured page) with a
// border strong enough to read as a control in both themes.
export const smallButtonClass =
  "inline-flex items-center gap-1.5 rounded-lg border border-gray-400 dark:border-slate-500 bg-white dark:bg-slate-800 px-3 py-1.5 text-sm font-semibold text-gray-800 dark:text-slate-100 hover:bg-gray-100 dark:hover:bg-slate-700 disabled:opacity-40";

export function ToggleField({ label, hint, checked, onChange, disabled }) {
  return (
    <div>
      <span className={labelClass}>{label}</span>
      <div className="flex items-center gap-2.5 h-10">
        <ClinicalToggle checked={checked} disabled={disabled} label={label} onChange={onChange} />
        <span className="text-sm font-semibold text-gray-800 dark:text-slate-200">
          {checked ? "On" : "Off"}
        </span>
      </div>
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

export function NumberField({ label, hint, value, onChange, disabled, min, max, step = "1" }) {
  const id = `customer-app-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  return (
    <div>
      <label className={labelClass} htmlFor={id}>{label}</label>
      <input
        id={id} type="number" inputMode="decimal" value={value ?? ""}
        min={min} max={max} step={step} disabled={disabled}
        onChange={(e) => onChange(e.target.value)} className={inputClass}
      />
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

export function TextField({ label, hint, value, onChange, disabled, placeholder, type = "text" }) {
  const id = `customer-app-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  return (
    <div>
      <label className={labelClass} htmlFor={id}>{label}</label>
      <input
        id={id} type={type} value={value ?? ""} disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)} className={inputClass}
      />
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

export function Section({ title, note, children }) {
  return (
    <section className="space-y-4">
      <div>
        <h3 className="text-base font-bold text-gray-900 dark:text-slate-100">{title}</h3>
        {note && <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">{note}</p>}
      </div>
      {children}
    </section>
  );
}

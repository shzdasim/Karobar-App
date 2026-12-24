// Refill automation settings — Pharmacy & Compliance tab (Setting.jsx
// owns load/save). Off by default; reminders are staff-triggered only.
import React from "react";
import { Link } from "react-router-dom";
import { IconRefresh as ArrowPathIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";

const inputClass =
  "h-9 w-full border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100";
const labelClass = "block text-xs font-bold text-gray-700 dark:text-slate-300 mb-1";

export default function RefillSetting({ form, setForm, disableInputs }) {
  const enabled = Boolean(form.refill_enabled);
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));
  return (
    <div data-refill-setting className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span className="p-2 rounded-xl bg-teal-600 text-white shrink-0">
            <ArrowPathIcon className="w-5 h-5" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
              Refill reminders
            </h3>
            <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
              The system detects when a regular patient&apos;s medicine runs
              out and queues it for staff. WhatsApp reminders are sent by
              staff, one patient at a time — nothing is sent automatically.
            </p>
          </div>
        </div>
        <ClinicalToggle checked={enabled} disabled={disableInputs}
          label="Enable refill reminders"
          onChange={(v) => set("refill_enabled", v)} />
      </div>
      {enabled ? (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div>
              <label className={labelClass}>Default cycle (days)</label>
              <input type="number" min="3" max="180" className={inputClass}
                disabled={disableInputs} value={form.refill_default_cycle_days ?? 30}
                onChange={(e) => set("refill_default_cycle_days", e.target.value)} />
            </div>
            <div>
              <label className={labelClass}>Remind days before due</label>
              <input type="number" min="0" max="30" className={inputClass}
                disabled={disableInputs} value={form.refill_reminder_lead_days ?? 3}
                onChange={(e) => set("refill_reminder_lead_days", e.target.value)} />
            </div>
            <label className="flex items-center gap-2 text-xs font-bold text-gray-700 dark:text-slate-300 pt-5">
              <input type="checkbox" disabled={disableInputs}
                checked={Boolean(form.refill_exclude_controlled)}
                onChange={(e) => set("refill_exclude_controlled", e.target.checked)} />
              Exclude controlled
            </label>
            <label className="flex items-center gap-2 text-xs font-bold text-gray-700 dark:text-slate-300 pt-5">
              <input type="checkbox" disabled={disableInputs}
                checked={Boolean(form.refill_exclude_antibiotics)}
                onChange={(e) => set("refill_exclude_antibiotics", e.target.checked)} />
              Exclude antibiotics
            </label>
          </div>
          <div>
            <label className={labelClass}>WhatsApp reminder template</label>
            <textarea rows="2" className={`${inputClass} h-auto py-2`} disabled={disableInputs}
              value={form.refill_whatsapp_template || ""}
              onChange={(e) => set("refill_whatsapp_template", e.target.value)} />
            <p className="text-[11px] text-gray-500 dark:text-slate-400 mt-1">
              Placeholders: {"{customer_name} {product_name} {due_date} {store_name}"}
            </p>
          </div>
          <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
            Work the queue under{" "}
            <Link to="/refills" className="font-bold text-teal-700 dark:text-teal-300 underline">
              Refill Reminders
            </Link>.
          </p>
        </>
      ) : (
        <p className="text-xs leading-snug text-gray-500 dark:text-slate-400">
          Off: no refill queue, no reminders — the shop works exactly as before.
        </p>
      )}
    </div>
  );
}

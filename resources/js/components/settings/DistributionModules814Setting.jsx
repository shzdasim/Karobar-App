import React from "react";
import { IconSettings as SettingsIcon } from "@tabler/icons-react";
import {
  SHIFT_MODE_LABELS, BOOK_MODE_LABELS,
  normalizeShiftMode, normalizeBookMode,
} from "@/utils/modules814.js";

// Settings → Distribution → Modules 8-14: Urdu Reports, Company
// Excel Formats, Warranty, Cheques, Samples, Shifts, Invoice Books.
// Defaults keep old behaviour: require-shift Off (retail never
// blocked), invoice books Off, Excel auto-send OFF (reminder only).
export default function DistributionModules814Setting({ form, setForm, disableInputs }) {
  const inputCls = "g-input w-full py-2 text-sm";
  const labelCls = "block text-sm font-medium mb-1";
  const hintCls = "text-xs text-gray-500 dark:text-slate-400 mt-1";
  const set = (key) => (e) => setForm((s) => ({ ...s, [key]: e.target.value }));
  const setBool = (key) => (e) => setForm((s) => ({ ...s, [key]: e.target.checked }));
  const boolVal = (key, dflt = true) =>
    (form[key] === undefined || form[key] === null ? dflt : Boolean(Number(form[key] ?? (dflt ? 1 : 0))));
  return (
    <div data-distribution-modules814-setting className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-4">
      <div className="flex gap-2.5">
        <span className="p-2 rounded-[5px] bg-[#0e7490] text-white h-fit">
          <SettingsIcon className="w-5 h-5" aria-hidden="true" />
        </span>
        <div>
          <h4 className="text-sm font-bold">
            Urdu Reports, Excel Formats, Warranty, Cheques, Samples, Shifts &amp; Invoice Books
          </h4>
          <p className="text-xs text-gray-600 dark:text-slate-300">
            Urdu reports print right-to-left with English digits. Company Excel
            formats are reminder-only — nothing is ever auto-sent. Cheque bounce
            charge and shift/invoice-book rules are below.
          </p>
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={labelCls} htmlFor="store-urdu-name">Shop name in Urdu (optional)</label>
          <input id="store-urdu-name" className={inputCls} disabled={disableInputs}
            value={form.store_urdu_name ?? ""} onChange={set("store_urdu_name")} />
          <p className={hintCls}>Shown on Urdu reports. Blank uses the English shop name.</p>
        </div>
        <div>
          <label className={labelCls} htmlFor="store-urdu-address">Shop address in Urdu (optional)</label>
          <input id="store-urdu-address" className={inputCls} disabled={disableInputs}
            value={form.store_urdu_address ?? ""} onChange={set("store_urdu_address")} />
        </div>
        <div>
          <label className={labelCls} htmlFor="urdu-reports-paper">Urdu reports default paper</label>
          <select id="urdu-reports-paper" className={inputCls} disabled={disableInputs}
            value={form.urdu_reports_paper_default || "a4"}
            onChange={set("urdu_reports_paper_default")}>
            <option value="a4">A4</option>
            <option value="thermal80">Thermal 80mm</option>
            <option value="thermal58">Thermal 58mm</option>
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="excel-reminder-day">
            Company Excel reminder day of month
          </label>
          <input id="excel-reminder-day" type="number" min="1" max="28" className={inputCls}
            disabled={disableInputs} value={form.excel_formats_reminder_day ?? 1}
            onChange={set("excel_formats_reminder_day")} />
          <label className="flex items-center gap-2 text-sm mt-2">
            <input type="checkbox" disabled={disableInputs}
              checked={boolVal("excel_formats_reminder_enabled")}
              onChange={setBool("excel_formats_reminder_enabled")} />
            Remind me to download company Excel formats (never auto-send)
          </label>
        </div>
        <div>
          <label className={labelCls} htmlFor="warranty-terms">Warranty terms text (default)</label>
          <input id="warranty-terms" className={inputCls} disabled={disableInputs}
            value={form.warranty_terms_text ?? ""} onChange={set("warranty_terms_text")} />
          <label className="flex items-center gap-2 text-sm mt-2">
            <input type="checkbox" disabled={disableInputs}
              checked={boolVal("warranty_split_enabled")}
              onChange={setBool("warranty_split_enabled")} />
            Warranty split printing enabled
          </label>
        </div>
        <div>
          <label className={labelCls} htmlFor="cheque-bounce-charge">
            Cheque bounce charge (Rs, 0 = no charge)
          </label>
          <input id="cheque-bounce-charge" type="number" min="0" className={inputCls}
            disabled={disableInputs} value={form.cheque_bounce_charge ?? 0}
            onChange={set("cheque_bounce_charge")} />
          <p className={hintCls}>Added to the customer ledger when their cheque bounces.</p>
        </div>
        <div>
          <label className={labelCls} htmlFor="cheque-alert-days">Cheque due alert days</label>
          <input id="cheque-alert-days" type="number" min="0" max="90" className={inputCls}
            disabled={disableInputs} value={form.cheque_due_alert_days ?? 3}
            onChange={set("cheque_due_alert_days")} />
        </div>
        <div>
          <label className={labelCls} htmlFor="samples-alert-days">Samples expiry alert days</label>
          <input id="samples-alert-days" type="number" min="0" max="365" className={inputCls}
            disabled={disableInputs} value={form.samples_expiry_alert_days ?? 30}
            onChange={set("samples_expiry_alert_days")} />
        </div>
        <div>
          <label className={labelCls} htmlFor="shift-require-mode">Require shift on bill</label>
          <select id="shift-require-mode" className={inputCls} disabled={disableInputs}
            value={normalizeShiftMode(form.shift_require_mode)}
            onChange={set("shift_require_mode")}>
            {Object.entries(SHIFT_MODE_LABELS).map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-sm mt-2">
            <input type="checkbox" disabled={disableInputs}
              checked={boolVal("shift_variance_approval_required")}
              onChange={setBool("shift_variance_approval_required")} />
            Shift variance needs approval before journal posts
          </label>
        </div>
        <div>
          <label className={labelCls} htmlFor="invoice-book-mode">Invoice book serials</label>
          <select id="invoice-book-mode" className={inputCls} disabled={disableInputs}
            value={normalizeBookMode(form.invoice_book_mode)}
            onChange={set("invoice_book_mode")}>
            {Object.entries(BOOK_MODE_LABELS).map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}

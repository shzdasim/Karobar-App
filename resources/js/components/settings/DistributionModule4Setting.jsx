import React from "react";
import { Link } from "react-router-dom";
import {
  IconLock as LockIcon,
  IconLanguage as LanguageIcon,
  IconFileSpreadsheet as SpreadsheetIcon,
} from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";

// Settings (Module 4, Malik-approved design 2026-12-27):
// Close & Lock + Excel Pack live in Settings → Distribution; Urdu
// Printing in Settings → Printing & PDF. Defaults are the approved
// recommendations: period lock OFF (never forced on a busy shop),
// stock count optional, unlock = manager PIN + reason, Excel
// auto-send OFF, recovery sheet OFF, print language English,
// English digits + English product names always.

function useSettingBits(form, setForm, disableInputs) {
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));
  const inputCls = "g-input w-full py-2 text-sm";
  const labelCls = "block text-sm font-medium mb-1";
  const hintCls = "text-xs text-gray-500 dark:text-slate-400 mt-1";

  const ToggleRow = ({ field, title, hint }) => (
    <div className="flex items-start justify-between gap-3">
      <div>
        <p className="text-sm font-medium">{title}</p>
        <p className={hintCls}>{hint}</p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-xs font-bold">{form[field] ? "On" : "Off"}</span>
        <ClinicalToggle
          checked={Boolean(form[field])}
          disabled={disableInputs}
          label={title}
          onChange={(v) => set(field, v)}
        />
      </div>
    </div>
  );

  const SelectRow = ({ field, title, hint, options }) => (
    <div>
      <label className={labelCls} htmlFor={field.replaceAll("_", "-")}>{title}</label>
      <select
        id={field.replaceAll("_", "-")}
        className={inputCls}
        disabled={disableInputs}
        value={form[field] ?? options[0].value}
        onChange={(e) => set(field, e.target.value)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      <p className={hintCls}>{hint}</p>
    </div>
  );

  const DayRow = ({ field, title, hint }) => (
    <div>
      <label className={labelCls} htmlFor={field.replaceAll("_", "-")}>{title}</label>
      <input
        id={field.replaceAll("_", "-")}
        type="number" min="0" max="365"
        className={inputCls}
        disabled={disableInputs}
        value={form[field] ?? 7}
        onChange={(e) => set(field, e.target.value)}
      />
      <p className={hintCls}>{hint}</p>
    </div>
  );

  return { ToggleRow, SelectRow, DayRow, hintCls };
}

function Card({ icon: Icon, title, intro, children, dataAttr }) {
  return (
    <div {...{ [dataAttr]: true }} className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-5">
      <div className="flex gap-2.5">
        <span className="p-2 rounded-[5px] bg-[#0e7490] text-white h-fit">
          <Icon className="w-5 h-5" aria-hidden="true" />
        </span>
        <div>
          <h4 className="text-sm font-bold">{title}</h4>
          <p className="text-xs text-gray-600 dark:text-slate-300">{intro}</p>
        </div>
      </div>
      {children}
    </div>
  );
}

export function PeriodCloseSetting({ form, setForm, disableInputs }) {
  const { ToggleRow, SelectRow, DayRow } = useSettingBits(form, setForm, disableInputs);
  return (
    <Card
      icon={LockIcon}
      dataAttr="data-period-close-setting"
      title="Close & Lock — Period Close"
      intro="Closing a month locks its bills from changes. Viewing, printing and collecting payment in the new month stay allowed. Close itself posts nothing — it only snapshots opening balances."
    >
      <div className="grid md:grid-cols-2 gap-3">
        <SelectRow
          field="distribution_period_lock_policy"
          title="Period lock after month close"
          hint="Off is the default — a busy shop is never forced. Enforce blocks backdated changes; Warn asks first and records it."
          options={[
            { value: "off", label: "Off — do not lock (default)" },
            { value: "warn", label: "Warn — ask before changing a closed month" },
            { value: "enforce", label: "Enforce — block changes in a closed month" },
          ]}
        />
        <DayRow
          field="distribution_period_backup_max_age_days"
          title="Backup must be newer than (days)"
          hint="Close checklist needs a completed backup this fresh. Unlock is manager PIN + reason only — counter staff never unlock."
        />
      </div>
      <div className="grid md:grid-cols-2 gap-3">
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="period-lock-policy-pin">
            Manager PIN (only to turn the lock down)
          </label>
          <input id="period-lock-policy-pin" type="password" inputMode="numeric"
            autoComplete="off" maxLength={4} className="g-input w-full py-2 text-sm"
            disabled={disableInputs} value={form.period_lock_policy_pin || ""}
            onChange={(e) => setForm((s) => ({ ...s, period_lock_policy_pin: e.target.value }))} />
          <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
            Turning Enforce/Warn down to a weaker lock needs a manager PIN + reason and is recorded. Turning it up needs neither.
          </p>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="period-lock-policy-reason">
            Reason (only to turn the lock down)
          </label>
          <input id="period-lock-policy-reason" type="text" maxLength={500}
            className="g-input w-full py-2 text-sm"
            disabled={disableInputs} value={form.period_lock_policy_reason || ""}
            onChange={(e) => setForm((s) => ({ ...s, period_lock_policy_reason: e.target.value }))} />
        </div>
      </div>
      <ToggleRow
        field="distribution_period_stock_count_required"
        title="Stock count required before close"
        hint="Off: stock count is optional at close. On: the checklist will not pass without it."
      />
      <ToggleRow
        field="distribution_period_close_reminder"
        title="Month-close reminder"
        hint="Shows on the dashboard and Period Close page. It never blocks billing."
      />
      <p className="text-xs text-gray-600 dark:text-slate-300">
        Open <Link to="/distribution/period-close" className="underline font-semibold">Period Close</Link> from the sidebar.
      </p>
    </Card>
  );
}

export function UrduPrintingSetting({ form, setForm, disableInputs }) {
  const { SelectRow, ToggleRow } = useSettingBits(form, setForm, disableInputs);
  return (
    <Card
      icon={LanguageIcon}
      dataAttr="data-urdu-printing-setting"
      title="Urdu Printing"
      intro="Full Urdu invoice and reports, right-to-left. Numbers stay English digits and product names stay English exactly as on the pack, so totals are never misread. A customer's own choice and the per-print choice in the print popup override this shop default."
    >
      <div className="grid md:grid-cols-2 gap-3">
        <SelectRow
          field="distribution_print_language"
          title="Default print language (whole shop)"
          hint="Per-customer language is set on the customer form; per-print override is in the print popup."
          options={[
            { value: "english", label: "English" },
            { value: "urdu", label: "اردو (Urdu)" },
            { value: "both", label: "Both — Urdu + English headings" },
          ]}
        />
        <SelectRow
          field="distribution_urdu_font_size"
          title="Urdu font size"
          hint="Large helps on 58mm thermal rolls."
          options={[
            { value: 100, label: "Normal (100%)" },
            { value: 118, label: "Large (118%, for 58mm thermal)" },
          ]}
        />
      </div>
      <ToggleRow
        field="distribution_print_previous_balance"
        title="Print previous balance + وصول کرنا ہے (to collect)"
        hint="Shows previous udhar and the total to collect on the bill."
      />
      <p className="text-xs text-gray-600 dark:text-slate-300">
        Preview Urdu invoice, recovery sheet, ledger and stock report on the{" "}
        <Link to="/distribution/urdu-printing" className="underline font-semibold">Urdu Printing</Link> page.
      </p>
    </Card>
  );
}

export function ExcelPackSetting({ form, setForm, disableInputs }) {
  const { ToggleRow } = useSettingBits(form, setForm, disableInputs);
  return (
    <Card
      icon={SpreadsheetIcon}
      dataAttr="data-excel-pack-setting"
      title="Principal Excel Pack"
      intro="One Excel file per company for the month: summary, sales, stock, expiry, claims and schemes. You preview first, then download, email or WhatsApp it yourself — a wrong pack to a principal is a relationship problem."
    >
      <ToggleRow
        field="distribution_excel_reminder_enabled"
        title="Monthly Excel Pack reminder"
        hint="Reminder only — nothing is sent by itself."
      />
      <ToggleRow
        field="distribution_excel_auto_send_enabled"
        title="Auto-send Excel Pack to companies"
        hint="Recommended Off. On would email each company its pack without your preview."
      />
      <ToggleRow
        field="distribution_excel_recovery_sheet_default"
        title="Include Recovery sheet by default"
        hint="Recovery is customer-wise money detail. Off means you tick it deliberately each time."
      />
      <p className="text-xs text-gray-600 dark:text-slate-300">
        Open <Link to="/distribution/excel-pack" className="underline font-semibold">Principal Excel Pack</Link> from the sidebar.
      </p>
    </Card>
  );
}

export default function DistributionModule4Setting(props) {
  return (
    <div className="space-y-4">
      <PeriodCloseSetting {...props} />
      <ExcelPackSetting {...props} />
    </div>
  );
}

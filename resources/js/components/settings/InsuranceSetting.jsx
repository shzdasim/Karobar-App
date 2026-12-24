// resources/js/components/settings/InsuranceSetting.jsx
// Insurance / TPA settings — lives in the Sales & POS tab (Setting.jsx
// owns load/save; this component only edits `form.insurance_enabled`).
// Off by default: when off, no insurance UI appears on the POS, sale
// forms or customer page, and the server rejects an insurance split.
import React from "react";
import { Link } from "react-router-dom";
import { IconShieldCheck as ShieldCheckIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";

export default function InsuranceSetting({ form, setForm, disableInputs }) {
  const enabled = Boolean(form.insurance_enabled);
  return (
    <div
      data-insurance-setting
      className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span className="p-2 rounded-xl bg-sky-600 text-white shrink-0">
            <ShieldCheckIcon className="w-5 h-5" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
              Insurance / TPA claims
            </h3>
            <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
              Bill part of a sale to an insurer, TPA or corporate payer.
              The patient pays only their co-pay at the counter; the
              insurer share becomes a claim receivable you track until
              the payer pays.
            </p>
          </div>
        </div>
        <ClinicalToggle
          checked={enabled}
          disabled={disableInputs}
          label="Enable insurance / TPA"
          onChange={(v) => setForm((s) => ({ ...s, insurance_enabled: v }))}
        />
      </div>
      {enabled ? (
        <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
          Add payers and track claims under{" "}
          <Link to="/insurance" className="font-bold text-sky-700 dark:text-sky-300 underline">
            Insurance / TPA
          </Link>
          , add each customer&apos;s policy on their customer page, then
          select the policy on the POS or sale form — the co-pay split
          previews before you save.
        </p>
      ) : (
        <p className="text-xs leading-snug text-gray-500 dark:text-slate-400">
          Off: insurance fields stay hidden everywhere and sales bill the
          patient in full, exactly as before.
        </p>
      )}
    </div>
  );
}

import React from "react";
import { Link } from "react-router-dom";
import { IconStethoscope as StethoscopeIcon } from "@tabler/icons-react";
import {
  REQUIRE_MEDREP_LABELS, normalizeRequireMedrepMode,
} from "@/utils/distributionMedRep.js";

// Settings → Distribution → Med Rep / Doctor / SPO (proposal row 3).
// Commission % here is only the default estimate rate — a rep with
// their own % uses that. Require mode Off (default) = old behaviour;
// Warn reminds; Enforce needs med rep + doctor on a wholesale bill.
// The retail counter is never blocked.
export default function DistributionMedRepSetting({ form, setForm, disableInputs }) {
  const mode = normalizeRequireMedrepMode(form.distribution_require_medrep_mode);
  const inputCls = "g-input w-full py-2 text-sm";
  const labelCls = "block text-sm font-medium mb-1";
  const hintCls = "text-xs text-gray-500 dark:text-slate-400 mt-1";
  return (
    <div data-distribution-medrep-setting className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-4">
      <div className="flex gap-2.5">
        <span className="p-2 rounded-[5px] bg-[#0e7490] text-white h-fit">
          <StethoscopeIcon className="w-5 h-5" aria-hidden="true" />
        </span>
        <div>
          <h4 className="text-sm font-bold">Distribution — Med Reps, Doctors &amp; SPO</h4>
          <p className="text-xs text-gray-600 dark:text-slate-300">
            Field reps, doctors/clinics, visits and SPO orders. An SPO
            moves no stock or money until it converts to an invoice.
          </p>
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={labelCls} htmlFor="distribution-medrep-commission">
            Default med rep commission %
          </label>
          <input
            id="distribution-medrep-commission"
            type="number"
            min="0"
            max="100"
            step="0.25"
            className={inputCls}
            disabled={disableInputs}
            value={form.distribution_medrep_commission_percent ?? 0}
            onChange={(e) => setForm((s) => ({
              ...s, distribution_medrep_commission_percent: e.target.value,
            }))}
          />
          <p className={hintCls}>
            Used for the commission estimate report when a rep has no
            own %. It posts no payable — pay commission as a normal expense.
          </p>
        </div>
        <div>
          <label className={labelCls} htmlFor="distribution-require-medrep-mode">
            Med Rep / Doctor on distribution invoice
          </label>
          <select
            id="distribution-require-medrep-mode"
            className={inputCls}
            disabled={disableInputs}
            value={mode}
            onChange={(e) => setForm((s) => ({
              ...s, distribution_require_medrep_mode: e.target.value,
            }))}
          >
            <option value="off">{REQUIRE_MEDREP_LABELS.off}</option>
            <option value="warn">{REQUIRE_MEDREP_LABELS.warn}</option>
            <option value="enforce">{REQUIRE_MEDREP_LABELS.enforce}</option>
          </select>
          <p className={hintCls}>
            Applies only to wholesale (distribution) invoices. A retail
            bill is never blocked or warned.
          </p>
        </div>
      </div>
      <p className="text-xs text-gray-600 dark:text-slate-300">
        Open{" "}
        <Link to="/distribution/med-reps" className="underline font-semibold">
          Med Reps &amp; Doctors
        </Link>{" "}
        for reps, doctors, visits, SPO orders and the commission report.
      </p>
    </div>
  );
}

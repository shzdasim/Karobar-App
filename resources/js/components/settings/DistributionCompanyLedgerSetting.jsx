import React from "react";
import { Link } from "react-router-dom";
import { IconScale as ScaleIcon } from "@tabler/icons-react";
import {
  COMPANY_ON_PURCHASE_LABELS,
  normalizeCompanyOnPurchaseMode,
} from "@/utils/companyLedger.js";

// Settings → Distribution → Company Ledger (proposal row 1).
// Require-company-on-purchase follows the shop rule pattern
// (Off / Warn / Enforce, like licence and prescription rules):
// Off = old behaviour, Warn = remind but never block, Enforce =
// full exact company split before a distribution purchase saves.
// Retail mode never sees the section and is never blocked.
export default function DistributionCompanyLedgerSetting({ form, setForm, disableInputs }) {
  const mode = normalizeCompanyOnPurchaseMode(
    form.distribution_require_company_on_purchase,
  );
  const inputCls = "g-input w-full py-2 text-sm";
  const labelCls = "block text-sm font-medium mb-1";
  const hintCls = "text-xs text-gray-500 dark:text-slate-400 mt-1";

  return (
    <div data-distribution-company-ledger-setting className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-4">
      <div className="flex gap-2.5">
        <span className="p-2 rounded-[5px] bg-[#0e7490] text-white h-fit">
          <ScaleIcon className="w-5 h-5" aria-hidden="true" />
        </span>
        <div>
          <h4 className="text-sm font-bold">Distribution — Company Ledger</h4>
          <p className="text-xs text-gray-600 dark:text-slate-300">
            Principal money in one place: what we owe each company,
            claims the company owes us, and purchases not split to a
            company yet. Old COMPANYS opening balances stay parked
            until approved — they never post by themselves.
          </p>
        </div>
      </div>

      <div>
        <label className={labelCls} htmlFor="distribution-require-company-on-purchase">
          Company (Principal) on purchase invoice
        </label>
        <select
          id="distribution-require-company-on-purchase"
          className={inputCls}
          disabled={disableInputs}
          value={mode}
          onChange={(e) => setForm((s) => ({
            ...s,
            distribution_require_company_on_purchase: e.target.value,
          }))}
        >
          <option value="off">{COMPANY_ON_PURCHASE_LABELS.off}</option>
          <option value="warn">{COMPANY_ON_PURCHASE_LABELS.warn}</option>
          <option value="enforce">{COMPANY_ON_PURCHASE_LABELS.enforce}</option>
        </select>
        <p className={hintCls}>
          Applies only in Distribution / Retail + Distribution mode.
          A retail purchase is never blocked. Enforce needs the split
          to add up to the invoice total exactly; anything left over
          stays in Purchase Allocation as unallocated.
        </p>
      </div>

      <p className="text-xs text-gray-600 dark:text-slate-300">
        Open{" "}
        <Link to="/distribution/company-ledger" className="underline font-semibold">
          Company Ledger
        </Link>{" "}
        from the sidebar — Companies, Ledger, Purchase Allocation,
        Opening Review and Payment / Receipt / Adjustment.
      </p>
    </div>
  );
}

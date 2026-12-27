import React, { useState } from "react";
import { Link } from "react-router-dom";
import { IconTruck as TruckIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";
import { parseClaimTypes } from "@/utils/distribution.js";

// Settings → Distribution (Module 2, Malik decisions 2026-12-27):
// company claims, recovery sheet, collection adjustment, dead stock
// and group-report compare. Defaults: approval-before-send OFF,
// settlement Credit Note, recovery print A4, oldest-bill-first,
// dead stock 90 days.
export default function DistributionModule2Setting({ form, setForm, disableInputs }) {
  const [claimTypeText, setClaimTypeText] = useState(null);
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));
  const claimTypes = parseClaimTypes(form.distribution_claim_types);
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

  return (
    <div data-distribution-module2-setting className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-5">
      <div className="flex gap-2.5">
        <span className="p-2 rounded-[5px] bg-[#0e7490] text-white h-fit">
          <TruckIcon className="w-5 h-5" aria-hidden="true" />
        </span>
        <div>
          <h4 className="text-sm font-bold">Distribution — Claims, Recovery & Reports</h4>
          <p className="text-xs text-gray-600 dark:text-slate-300">
            Company claims never remove stock or post money by themselves —
            only settlement does. Recovery totals match Outstanding Aging.
            Day Book & Cash Book and Dead Stock also work in Retail mode.
          </p>
        </div>
      </div>

      <section className="space-y-3" aria-label="Company claims settings">
        <h5 className="text-sm font-bold">Company Claims</h5>
        <ToggleRow
          field="distribution_claims_enabled"
          title="Company claims"
          hint="Expiry, damage, rate difference and scheme claims to companies."
        />
        <ToggleRow
          field="distribution_claim_approval_required"
          title="Manager approval before sending a claim"
          hint="Off: staff with claim permission can send directly. On: a manager must approve inside shop first."
        />
        <div>
          <label className={labelCls} htmlFor="distribution-claim-types">
            Claim types (one per line)
          </label>
          <textarea
            id="distribution-claim-types"
            className={inputCls}
            rows={5}
            disabled={disableInputs}
            value={claimTypeText ?? claimTypes.join("\n")}
            onChange={(e) => {
              setClaimTypeText(e.target.value);
              set("distribution_claim_types", parseClaimTypes(e.target.value.split("\n")));
            }}
            onBlur={() => setClaimTypeText(null)}
          />
          <p className={hintCls}>Defaults: Expiry, Damage, Rate Difference, Scheme, Shortage. Edit freely.</p>
        </div>
        <div className="grid md:grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="distribution-claim-expiry-window">
              Expiry claim window (days)
            </label>
            <input
              id="distribution-claim-expiry-window"
              type="number" min="0" max="3650"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_claim_expiry_window_days ?? 90}
              onChange={(e) => set("distribution_claim_expiry_window_days", e.target.value)}
            />
            <p className={hintCls}>Batches expiring within this many days can be claimed.</p>
          </div>
          <div>
            <label className={labelCls} htmlFor="distribution-claim-settlement-default">
              Default claim settlement
            </label>
            <select
              id="distribution-claim-settlement-default"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_claim_settlement_default || "credit_note"}
              onChange={(e) => set("distribution_claim_settlement_default", e.target.value)}
            >
              <option value="credit_note">Credit Note (less to pay supplier)</option>
              <option value="cash_received">Cash Received</option>
              <option value="bank_received">Bank Received</option>
              <option value="adjust_next_purchase">Adjust in Next Purchase</option>
            </select>
            <p className={hintCls}>Pre-selected when settling; can change per claim.</p>
          </div>
        </div>
      </section>

      <section className="space-y-3" aria-label="Recovery settings">
        <h5 className="text-sm font-bold">Recovery (Udhar Collection)</h5>
        <div className="grid md:grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="distribution-recovery-print-default">
              Recovery sheet print
            </label>
            <select
              id="distribution-recovery-print-default"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_recovery_print_default || "a4"}
              onChange={(e) => set("distribution_recovery_print_default", e.target.value)}
            >
              <option value="a4">A4 sheet</option>
              <option value="thermal">Thermal roll</option>
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="distribution-collection-allocation-default">
              Collection adjustment
            </label>
            <select
              id="distribution-collection-allocation-default"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_collection_allocation_default || "oldest_first"}
              onChange={(e) => set("distribution_collection_allocation_default", e.target.value)}
            >
              <option value="oldest_first">Oldest bill first</option>
              <option value="manual">I will pick bills</option>
            </select>
            <p className={hintCls}>Extra collection always stays as customer advance.</p>
          </div>
        </div>
        <ToggleRow
          field="distribution_recovery_urdu_headings"
          title="Urdu headings on recovery sheet"
          hint="Print town sheet headings in Urdu for supply men."
        />
        <ToggleRow
          field="distribution_recovery_show_zero_balance"
          title="Show zero-balance customers in recovery"
          hint="Off: only customers who owe money. On: everyone on route."
        />
      </section>

      <section className="space-y-3" aria-label="Dead stock and report settings">
        <h5 className="text-sm font-bold">Dead Stock & Group Reports</h5>
        <div className="grid md:grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="distribution-dead-stock-days">
              Dead stock after (days not sold)
            </label>
            <input
              id="distribution-dead-stock-days"
              type="number" min="0" max="3650"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_dead_stock_days ?? 90}
              onChange={(e) => set("distribution_dead_stock_days", e.target.value)}
            />
            <p className={hintCls}>Exactly this many days counts as dead. Never-sold products included.</p>
          </div>
          <div>
            <label className={labelCls} htmlFor="distribution-report-compare-default">
              Group report compare default
            </label>
            <select
              id="distribution-report-compare-default"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_report_compare_default || "previous_month"}
              onChange={(e) => set("distribution_report_compare_default", e.target.value)}
            >
              <option value="previous_month">Previous month</option>
              <option value="previous_period">Previous period</option>
              <option value="same_month_last_year">Same month last year</option>
              <option value="none">No compare</option>
            </select>
          </div>
        </div>
      </section>

      <p className="text-xs text-gray-600 dark:text-slate-300">
        Open{" "}
        <Link to="/distribution/claims" className="underline font-semibold">Company Claims</Link>,{" "}
        <Link to="/distribution/recovery" className="underline font-semibold">Recovery</Link>,{" "}
        <Link to="/distribution/reports" className="underline font-semibold">Group Reports</Link>,{" "}
        <Link to="/distribution/books" className="underline font-semibold">Day Book & Cash Book</Link>{" "}
        or <Link to="/distribution/dead-stock" className="underline font-semibold">Dead Stock</Link>{" "}
        from the sidebar.
      </p>
    </div>
  );
}

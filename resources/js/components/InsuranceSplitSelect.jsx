// resources/js/components/InsuranceSplitSelect.jsx
// Shared insurance policy picker + co-pay split preview for the Barcode
// POS and the retail/wholesale sale forms. Renders nothing unless
// insurance is enabled in Settings.
//
// The parent owns the selection value:
//   { policy_id, policy, pre_auth_no, claim_no }
// and the money maths (utils/insurance.js insuranceSplit mirrors the
// server). total_receive sent to the server stays the patient's money
// only — the insurer share is a claim receivable, never counter cash.
// Selecting a policy is always explicit (default: no insurance), so a
// cash sale is never billed to a payer by accident.
import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import { IconShieldCheck as ShieldCheckIcon } from "@tabler/icons-react";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { fmtRs, insuranceSplit, isPolicyValidOn } from "@/utils/insurance.js";
import { isWalkInCustomerName } from "@/utils/loyalty.js";

export const EMPTY_INSURANCE_SELECTION = {
  policy_id: null,
  policy: null,
  pre_auth_no: "",
  claim_no: "",
};

export default function InsuranceSplitSelect({
  customerId,
  customerName,
  billTotal = 0,
  value,
  onChange,
  compact = false,
}) {
  const { insuranceEnabled } = useSaleSystem();
  const [policies, setPolicies] = useState(null); // null = not loaded
  const [loadError, setLoadError] = useState(false);
  const prevCustomerRef = useRef(customerId);
  const selection = value || EMPTY_INSURANCE_SELECTION;
  const isWalkIn = !customerId || isWalkInCustomerName(customerName);

  // New customer -> previous customer's policy must never carry over,
  // unless the parent already set a policy for this customer (edit).
  useEffect(() => {
    if (String(prevCustomerRef.current ?? "") !== String(customerId ?? "")) {
      prevCustomerRef.current = customerId;
      if (selection.policy_id && Number(selection.policy?.customer_id) !== Number(customerId)) {
        onChange?.(EMPTY_INSURANCE_SELECTION);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId]);

  useEffect(() => {
    if (!insuranceEnabled || isWalkIn) {
      setPolicies(null);
      setLoadError(false);
      return;
    }
    let cancelled = false;
    setPolicies(null);
    setLoadError(false);
    axios
      .get(`/api/insurance/customers/${customerId}/policies`)
      .then(({ data }) => {
        if (cancelled) return;
        const list = Array.isArray(data?.data) ? data.data : [];
        setPolicies(list);
        // Edit mode: parent set policy_id before policies loaded —
        // attach the full policy object so the split preview is exact.
        if (selection.policy_id && !selection.policy) {
          const found = list.find((p) => Number(p.id) === Number(selection.policy_id));
          if (found) onChange?.({ ...selection, policy: found });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPolicies([]);
          setLoadError(true);
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insuranceEnabled, isWalkIn, customerId]);

  if (!insuranceEnabled) return null;

  const boxClass = compact
    ? "rounded-lg border border-sky-300/70 dark:border-sky-700/60 bg-sky-50/80 dark:bg-sky-950/30 px-2 py-1.5"
    : "rounded-xl border border-sky-300/70 dark:border-sky-700/60 bg-sky-50/80 dark:bg-sky-950/30 px-3 py-2.5";
  const inputClass =
    "h-7 border border-sky-300 dark:border-sky-700 rounded-md px-2 text-xs font-semibold bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 disabled:opacity-50";

  if (isWalkIn) {
    return (
      <div className={boxClass} data-insurance-select>
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-sky-800 dark:text-sky-200">
          <ShieldCheckIcon className="w-3.5 h-3.5 shrink-0" />
          <span>Insurance: select a named customer to bill a policy.</span>
        </div>
      </div>
    );
  }

  const validPolicies = (policies || []).filter((p) => isPolicyValidOn(p));
  const selected = selection.policy
    || (policies || []).find((p) => Number(p.id) === Number(selection.policy_id))
    || null;
  const split = selected ? insuranceSplit(billTotal, selected) : null;

  const choose = (policyId) => {
    if (!policyId) {
      onChange?.(EMPTY_INSURANCE_SELECTION);
      return;
    }
    const policy = (policies || []).find((p) => Number(p.id) === Number(policyId)) || null;
    onChange?.({
      policy_id: Number(policyId),
      policy,
      pre_auth_no: selection.pre_auth_no || "",
      claim_no: selection.claim_no || "",
    });
  };

  return (
    <div className={boxClass} data-insurance-select>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-sky-800 dark:text-sky-200">
          <ShieldCheckIcon className="w-3.5 h-3.5 shrink-0" />
          Insurance / TPA
        </span>
        <span className="text-[11px] font-semibold text-sky-900 dark:text-sky-100">
          {loadError
            ? "Policies unavailable"
            : policies === null
              ? "Loading policies…"
              : validPolicies.length
                ? `${validPolicies.length} valid ${validPolicies.length === 1 ? "policy" : "policies"}`
                : "No valid policy"}
        </span>
      </div>

      <select
        aria-label="Insurance policy"
        value={selection.policy_id || ""}
        disabled={policies === null || validPolicies.length === 0}
        onChange={(e) => choose(e.target.value)}
        className={`${inputClass} mt-1.5 w-full`}
      >
        <option value="">No insurance — patient pays full</option>
        {validPolicies.map((p) => (
          <option key={p.id} value={p.id}>
            {p.payer_name} · {p.member_no}
            {p.plan_name ? ` · ${p.plan_name}` : ""} · co-pay {Number(p.copay_percent)}%
            {p.is_primary ? " · primary" : ""}
          </option>
        ))}
        {selected && !validPolicies.some((p) => Number(p.id) === Number(selected.id)) && (
          <option value={selected.id}>
            {selected.payer_name} · {selected.member_no} (on this invoice)
          </option>
        )}
      </select>

      {selected && split && (
        <>
          <div className="mt-1.5 grid grid-cols-2 gap-1.5 text-[11px] font-semibold">
            <div className="rounded-md bg-white/70 dark:bg-slate-800/70 px-2 py-1">
              <span className="block text-sky-700 dark:text-sky-300">
                Patient co-pay ({split.copay_percent}%)
              </span>
              <span className="text-sm font-extrabold text-slate-900 dark:text-slate-50">
                {fmtRs(split.patient_amount)}
              </span>
            </div>
            <div className="rounded-md bg-white/70 dark:bg-slate-800/70 px-2 py-1">
              <span className="block text-sky-700 dark:text-sky-300">
                {selected.payer_name} share (claim)
              </span>
              <span className="text-sm font-extrabold text-slate-900 dark:text-slate-50">
                {fmtRs(split.insurer_amount)}
              </span>
            </div>
          </div>
          {split.capped_by && (
            <p className="mt-1 text-[10px] font-semibold leading-snug text-amber-700 dark:text-amber-300">
              {split.capped_by === "per_claim_cap"
                ? `Per-claim cap ${fmtRs(selected.per_claim_cap)} applied — the excess is added to the patient co-pay.`
                : `Annual cap reached (${fmtRs(selected.annual_remaining)} left) — the excess is added to the patient co-pay.`}
            </p>
          )}
          <div className="mt-1.5 grid grid-cols-2 gap-1.5">
            <input
              aria-label="Pre-authorisation number"
              placeholder="Pre-auth No (optional)"
              value={selection.pre_auth_no || ""}
              onChange={(e) => onChange?.({ ...selection, policy: selected, pre_auth_no: e.target.value })}
              className={inputClass}
            />
            <input
              aria-label="Claim number"
              placeholder="Claim No (optional)"
              value={selection.claim_no || ""}
              onChange={(e) => onChange?.({ ...selection, policy: selected, claim_no: e.target.value })}
              className={inputClass}
            />
          </div>
          <p className="mt-1 text-[10px] leading-snug text-sky-800/90 dark:text-sky-200/90">
            Patient pays the co-pay only at the counter. The insurer share
            is recorded as a claim receivable.
          </p>
        </>
      )}
      {!selected && policies !== null && validPolicies.length === 0 && !loadError && (
        <p className="mt-1 text-[10px] leading-snug text-sky-800/90 dark:text-sky-200/90">
          Add a policy on the customer page to bill insurance for this customer.
        </p>
      )}
    </div>
  );
}

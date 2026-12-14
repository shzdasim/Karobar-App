// resources/js/utils/insurance.js
// Insurance / TPA (gap #7): pure helpers shared by Settings, POS, the
// sale forms, customer policies and the claims page. The split maths
// mirrors server/src/services/insurance.js exactly (integer cents,
// round-half-up co-pay, insurer = total - patient, caps move the excess
// to the patient) so the preview at the counter matches the claim.

export const PAYER_TYPES = [
  { value: "insurer", label: "Insurer" },
  { value: "tpa", label: "TPA" },
  { value: "corporate", label: "Corporate" },
];

export const CLAIM_STATUSES = [
  "draft", "pending", "submitted", "approved",
  "partially_paid", "paid", "rejected", "cancelled",
];

export const CLAIM_STATUS_LABELS = {
  draft: "Draft",
  pending: "Pending",
  submitted: "Submitted",
  approved: "Approved",
  partially_paid: "Partially paid",
  paid: "Paid",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

const toBool = (v, fallback = false) => {
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return ["1", "true", "yes", "on"].includes(String(v).trim().toLowerCase());
};

export function parseInsuranceSettings(source) {
  const s = source && typeof source === "object" ? source : {};
  return {
    enabled: toBool(s.insurance_enabled ?? s.enabled, false),
  };
}

/**
 * Exact split preview. policy: {copay_percent, per_claim_cap,
 * annual_remaining}. Returns {total, patient_amount, insurer_amount,
 * copay_percent, capped_by} with patient + insurer === total.
 */
export function insuranceSplit(total, policy) {
  const totalCents = Math.max(0, Math.round((Number(total) || 0) * 100));
  if (!policy) {
    return {
      total: totalCents / 100,
      patient_amount: totalCents / 100,
      insurer_amount: 0,
      copay_percent: 0,
      capped_by: null,
    };
  }
  const copayBp = Math.min(
    10000,
    Math.max(0, Math.round((Number(policy.copay_percent) || 0) * 100))
  );
  let patientCents = Math.floor((totalCents * copayBp + 5000) / 10000);
  let insurerCents = totalCents - patientCents;
  let cappedBy = null;
  const cap = (value, name) => {
    if (value === null || value === undefined || value === "") return;
    const capCents = Math.max(0, Math.round(Number(value) * 100));
    if (insurerCents > capCents) {
      insurerCents = capCents;
      cappedBy = name;
    }
  };
  cap(policy.per_claim_cap, "per_claim_cap");
  cap(policy.annual_remaining, "annual_cap");
  patientCents = totalCents - insurerCents;
  return {
    total: totalCents / 100,
    patient_amount: patientCents / 100,
    insurer_amount: insurerCents / 100,
    copay_percent: copayBp / 100,
    capped_by: cappedBy,
  };
}

export function isPolicyValidOn(policy, dateStr) {
  if (!policy || !toBool(policy.is_active, true)) return false;
  if (policy.payer_is_active !== undefined && !toBool(policy.payer_is_active, true)) {
    return false;
  }
  const d = String(dateStr || new Date().toISOString().slice(0, 10)).slice(0, 10);
  if (policy.valid_from && d < String(policy.valid_from).slice(0, 10)) return false;
  if (policy.valid_to && d > String(policy.valid_to).slice(0, 10)) return false;
  return true;
}

export function agingBucket(claimDate, asOf = new Date()) {
  const d = String(claimDate || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return "90+";
  const days = Math.floor(
    (Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()) -
      Date.parse(`${d}T00:00:00Z`)) / 86400000
  );
  if (days <= 30) return "0-30";
  if (days <= 60) return "31-60";
  if (days <= 90) return "61-90";
  return "90+";
}

export const fmtRs = (v) =>
  `Rs. ${Number(v || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

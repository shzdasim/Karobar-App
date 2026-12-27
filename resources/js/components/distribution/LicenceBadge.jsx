import React from "react";
import { licenceStatus } from "./licenceStatus.js";

const BADGE_CLASSES = {
  valid:
    "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800",
  expiring:
    "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 border-amber-200 dark:border-amber-800",
  expired:
    "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300 border-rose-200 dark:border-rose-800",
  missing:
    "bg-slate-100 text-slate-500 dark:bg-slate-700/60 dark:text-slate-300 border-slate-200 dark:border-slate-600 border-dashed",
};

/** Licence / registration status pill (valid · expiring · expired · missing). */
export default function LicenceBadge({ customer, warnDays, doctorLabel, className = "" }) {
  const s = licenceStatus(customer, { warnDays, doctorLabel });
  const title = s.number
    ? `${s.label} No. ${s.number}${s.expiry ? ` · expiry ${s.expiry}` : ""}`
    : `${s.label} number not on file`;
  return (
    <span
      title={title}
      className={`inline-block px-2 py-0.5 text-[10px] font-semibold rounded-full border whitespace-nowrap ${BADGE_CLASSES[s.status]} ${className}`}
    >
      {s.badgeLabel}
    </span>
  );
}

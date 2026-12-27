import React from "react";
import { isPeriodLocked, periodLockedBadgeText } from "@/utils/module4.js";

// Module 4 locked-period badge: "🔒 Period Locked · Dec 2026".
// Renders nothing unless the API marks the record period_locked
// (older backend = no badge, zero change). Viewing/printing/sharing
// stay allowed; only changes are locked.
export default function PeriodLockedBadge({ record, className = "" }) {
  if (!isPeriodLocked(record)) return null;
  return (
    <span
      data-period-locked-badge
      title="This period is closed. Viewing and printing are allowed; changes need a manager unlock."
      className={`inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:bg-amber-950/50 dark:text-amber-300 whitespace-nowrap ${className}`}
    >
      {periodLockedBadgeText(record)}
    </span>
  );
}

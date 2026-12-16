// Shared channel/status badges for the Online Orders desk (Slice D).
// Channel badge is deliberately unmistakable: Customer App = retail
// (City Pharmacy green), Booker = wholesale (blue).
import React from "react";
import { channelMeta } from "@/utils/customerApp.js";

const STATUS_BADGE = {
  received: "bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30",
  under_review: "bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/30",
  accepted: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  packing: "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/30",
  invoiced: "bg-violet-500/10 text-violet-700 dark:text-violet-300 border-violet-500/30",
  dispatched: "bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border-cyan-500/30",
  delivered: "bg-emerald-600/10 text-emerald-800 dark:text-emerald-200 border-emerald-600/30",
  rejected: "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/30",
  cancelled: "bg-slate-500/10 text-slate-700 dark:text-slate-300 border-slate-500/30",
};

export function StatusBadge({ status }) {
  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border whitespace-nowrap ${STATUS_BADGE[status] || STATUS_BADGE.cancelled}`}>
      {String(status || "").replace(/_/g, " ")}
    </span>
  );
}

export function ChannelBadge({ channel }) {
  const meta = channelMeta(channel);
  return (
    <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold border whitespace-nowrap ${meta.badgeClass}`}>
      {meta.label} · {meta.kind}
    </span>
  );
}

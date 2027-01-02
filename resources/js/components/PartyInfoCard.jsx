import { useEffect, useState } from "react";
import axios from "axios";
import {
  IconBuildingStore,
  IconChevronDown,
  IconChevronRight,
  IconRefresh,
  IconUser,
} from "@tabler/icons-react";
import {
  formatPartyMoney,
  isWalkInPartyName,
  partyInfoDetails,
  partyInfoLine,
} from "@/utils/partyInfo.js";

// Compact expandable party strip for invoice forms (Malik): when a
// supplier/customer is selected, ONE line —
//   Name • phone • Balance Rs X due/advance • NTN … • Licence …
// — expandable to address, old/remaining bills, credit/debit
// leftover, credit limit and terms. No space waste: collapsed it is
// a single 28px row replacing the old credit strips.
//
// Balance is ledger-exact from GET /api/party-info/:type/:id
// (never cached, see axiosSetup NEVER_CACHE_PATTERNS). The selected
// party object is only a name/phone fallback while loading; a stale
// party field is never shown as the balance, and switching party
// clears the old balance immediately.
//
// Props:
//   type          "customer" | "supplier"
//   partyId       selected party id (card hides when empty / Walk-In)
//   party         selected party object (fallback name/phone only)
//   channel       "retail" | "wholesale" (customer limit/terms)
//   symbol        currency symbol text, default "Rs"
//   projectedExtra  this bill's remaining amount (new bills only);
//                   shows "after this bill" + over-limit warning
//   rightSlot     node pinned at the line's right end (due-date picker)
//   className     wrapper classes from the host form
const TONE_CLS = {
  due: "text-rose-700 dark:text-rose-300",
  advance: "text-emerald-700 dark:text-emerald-300",
  settled: "text-emerald-700 dark:text-emerald-300",
  ok: "text-emerald-700 dark:text-emerald-300",
  warn: "text-amber-700 dark:text-amber-300",
  bad: "text-rose-700 dark:text-rose-300",
  muted: "text-gray-400 dark:text-slate-400",
};

export default function PartyInfoCard({
  type = "customer",
  partyId,
  party = null,
  channel = "retail",
  symbol = "Rs",
  projectedExtra = 0,
  balanceWord = "Balance",
  rightSlot = null,
  className = "",
}) {
  const [info, setInfo] = useState(null);
  const [state, setState] = useState("loading");
  const [expanded, setExpanded] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const id = partyId || party?.id || "";
  const walkIn = type === "customer" && isWalkInPartyName(party?.name);

  useEffect(() => {
    setExpanded(false);
    if (!id || walkIn) {
      setInfo(null);
      setState("loading");
      return undefined;
    }
    let cancelled = false;
    setInfo(null);
    setState("loading");
    axios
      .get(`/api/party-info/${type}/${id}`, {
        params: type === "customer" ? { channel } : undefined,
      })
      .then((res) => {
        if (cancelled) return;
        setInfo(res.data || null);
        setState(res.data ? "ready" : "error");
      })
      .catch(() => {
        if (cancelled) return;
        setInfo(null);
        setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [type, id, channel, walkIn, reloadTick]);

  if (!id || walkIn) return null;

  const segments = partyInfoLine({ type, info, party, symbol, state, balanceWord });
  const details = partyInfoDetails({ type, info, party, symbol });
  const projected = Number(projectedExtra || 0);
  const projectedNet = info ? Number(info.net_balance || 0) + projected : null;
  const projectedOverLimit = Boolean(
    info && projected > 0 && Number(info.credit_limit) > 0
    && projectedNet > Number(info.credit_limit)
  );
  const Icon = type === "supplier" ? IconBuildingStore : IconUser;
  const title = segments.map((s) => s.text).join(" • ");

  return (
    <div
      data-testid="party-info-card"
      data-party-type={type}
      data-expanded={expanded}
      className={`@container rounded-[5px] border border-gray-200 dark:border-slate-600 bg-white dark:bg-slate-800/60 border-l-2 border-l-[#0E7490] text-[11px] leading-tight ${className}`}
    >
      <div className="flex items-center gap-1.5 min-h-7 px-2 py-0.5">
        <Icon className="w-3.5 h-3.5 shrink-0 text-[#0E7490]" aria-hidden="true" />
        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0 min-w-0 flex-1 @3xl:flex-nowrap @3xl:overflow-hidden" title={title}>
          {segments.map((seg, i) => {
            return (
              <span key={seg.key} className="flex items-center gap-1.5 min-w-0 shrink-0 max-w-full">
                {i > 0 && <span className="text-gray-300 dark:text-slate-600 shrink-0" aria-hidden="true">•</span>}
                <span
                  data-party-segment={seg.key}
                  className={`whitespace-nowrap ${seg.key === "name" ? "truncate font-semibold text-gray-900 dark:text-slate-100" : ""} ${seg.strong && seg.key !== "name" ? "font-semibold" : ""} ${TONE_CLS[seg.tone] || "text-gray-600 dark:text-slate-300"}`}
                >
                  {seg.text}
                </span>
              </span>
            );
          })}
          {projectedOverLimit && (
            <span className="shrink-0 px-1.5 py-px rounded bg-rose-100 dark:bg-rose-900/50 text-rose-700 dark:text-rose-300 font-bold">
              After this bill {formatPartyMoney(projectedNet, symbol)} — over limit
            </span>
          )}
        </p>
        {state === "error" && (
          <button
            type="button"
            onClick={() => setReloadTick((t) => t + 1)}
            className="shrink-0 inline-flex items-center gap-0.5 font-semibold text-[#0E7490] hover:underline"
            aria-label="Retry loading party balance"
          >
            <IconRefresh className="w-3 h-3" aria-hidden="true" /> Retry
          </button>
        )}
        {rightSlot}
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={expanded ? "Hide party details" : "Show party details"}
          title={expanded ? "Hide details" : "Address, old bills, credit/debit, limit & terms"}
          className="shrink-0 inline-flex items-center gap-0.5 h-6 px-1 rounded font-semibold text-[#0E7490] hover:bg-cyan-50 dark:hover:bg-cyan-950/40 focus:outline-none focus:ring-2 focus:ring-[#0E7490]"
        >
          <span className="hidden sm:inline">{expanded ? "Less" : "Details"}</span>
          {expanded
            ? <IconChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            : <IconChevronRight className="w-3.5 h-3.5" aria-hidden="true" />}
        </button>
      </div>
      {expanded && (
        <div className="border-t border-gray-100 dark:border-slate-700 px-2 py-1.5">
          {state === "loading" && (
            <p className="text-gray-400 dark:text-slate-400">Loading party details…</p>
          )}
          {state === "error" && (
            <p className="text-amber-700 dark:text-amber-300">
              Party balance could not be loaded. Check the connection and tap Retry — do not rely on an old balance.
            </p>
          )}
          {state === "ready" && (
            <dl className="grid grid-cols-1 @sm:grid-cols-2 @3xl:grid-cols-3 gap-x-4 gap-y-1">
              {details.map(([label, value]) => (
                <div key={label} className="flex items-baseline justify-between gap-2 min-w-0">
                  <dt className="truncate text-[9.5px] font-semibold uppercase tracking-wide text-gray-400 dark:text-slate-400" title={label}>
                    {label}
                  </dt>
                  <dd className="truncate text-right font-medium text-gray-800 dark:text-slate-200 shrink-0 max-w-[62%]" title={value}>
                    {value}
                  </dd>
                </div>
              ))}
              {projected > 0 && (
                <div className="flex items-baseline justify-between gap-2 min-w-0">
                  <dt className="truncate text-[9.5px] font-semibold uppercase tracking-wide text-gray-400 dark:text-slate-400" title={label}>
                    After this bill
                  </dt>
                  <dd className={`truncate text-right font-semibold ${projectedOverLimit ? "text-rose-700 dark:text-rose-300" : "text-gray-800 dark:text-slate-200"}`}>
                    {formatPartyMoney(projectedNet, symbol)} due
                  </dd>
                </div>
              )}
            </dl>
          )}
        </div>
      )}
    </div>
  );
}

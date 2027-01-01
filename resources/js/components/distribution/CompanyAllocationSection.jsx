// Company (Principal) allocation on the purchase invoice form —
// Distribution / Both mode only; retail never sees it and is never
// blocked. One supplier bill can hold many companies' goods, so the
// invoice total is split across companies. The split must add up
// exactly; any leftover stays "unallocated" in Company Ledger →
// Purchase Allocation. Setting (Settings → Distribution → Company
// Ledger): Off / Warn / Enforce. Product search modal untouched —
// this is a compact strip under the header, collapsed until used.
import React, { useEffect, useMemo, useState } from "react";
import axios from "axios";
import {
  IconBuilding as BuildingIcon,
  IconChevronDown as ChevronIcon,
  IconPlus as PlusIcon,
  IconTrash as TrashIcon,
  IconAlertTriangle as AlertIcon,
  IconCircleCheck as CheckIcon,
} from "@tabler/icons-react";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import {
  COMPANY_ON_PURCHASE_SETTING,
  allocationState,
  asList,
  normalizeCompanyOnPurchaseMode,
} from "@/utils/companyLedger.js";

let settingsCache = null;
let companiesCache = null;

// Require-company mode for the submit gate in both purchase forms
// (Tax + Legacy). Defaults to Warn until Settings load; a failed
// fetch keeps Warn, which never blocks saving.
export function useCompanyOnPurchaseMode() {
  const { hasDistribution } = useSaleSystem();
  const [mode, setMode] = useState(
    normalizeCompanyOnPurchaseMode(settingsCache?.[COMPANY_ON_PURCHASE_SETTING]),
  );
  useEffect(() => {
    if (!hasDistribution) return;
    let alive = true;
    const apply = (data) => {
      if (alive) setMode(normalizeCompanyOnPurchaseMode(data?.[COMPANY_ON_PURCHASE_SETTING]));
    };
    if (settingsCache) { apply(settingsCache); return; }
    axios.get("/api/settings")
      .then((r) => { settingsCache = r.data || {}; apply(settingsCache); })
      .catch(() => {});
    const onChanged = () => { settingsCache = null; };
    window.addEventListener("settingsChanged", onChanged);
    return () => { alive = false; window.removeEventListener("settingsChanged", onChanged); };
  }, [hasDistribution]);
  return mode;
}

export default function CompanyAllocationSection({
  allocations,
  onChange,
  totalAmount,
  mode,
}) {
  const { hasDistribution } = useSaleSystem();
  const { formatCurrency } = useCurrency();
  const money = (v) => formatCurrency(Number(v || 0));
  const [companies, setCompanies] = useState(companiesCache || []);
  const [open, setOpen] = useState(false);
  const rows = Array.isArray(allocations) ? allocations : [];
  const state = allocationState(totalAmount, rows);
  const m = normalizeCompanyOnPurchaseMode(mode);

  useEffect(() => {
    if (!hasDistribution || companiesCache) return;
    let alive = true;
    axios.get("/api/distribution/companies")
      .then((r) => {
        companiesCache = asList(r.data, "companies");
        if (alive) setCompanies(companiesCache);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [hasDistribution]);

  // Enforce + incomplete: open by itself so the blocker is visible,
  // never a surprise at Save. Otherwise stay out of the counter's way.
  useEffect(() => {
    if (m === "enforce" && !state.exact && Number(totalAmount || 0) > 0) setOpen(true);
  }, [m, state.exact, totalAmount]);

  const summary = useMemo(() => {
    if (state.empty) return "No company selected";
    const names = state.rows.map((r) =>
      companies.find((c) => String(c.id) === String(r.company_id))?.name ||
      `Company #${r.company_id}`);
    return names.join(", ");
  }, [state, companies]);

  if (!hasDistribution) return null;

  const update = (i, patch) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const shownRows = rows.length ? rows : [{ company_id: "", amount: "" }];

  return (
    <section
      data-company-allocation
      aria-label="Company (Principal) allocation"
      className="shrink-0 border-b border-gray-200 dark:border-slate-600 bg-cyan-50/60 dark:bg-cyan-950/30 px-3 py-1.5 text-[11px]"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1.5 font-bold uppercase tracking-wide text-gray-700 dark:text-slate-200">
          <BuildingIcon className="w-4 h-4 text-[#0e7490]" aria-hidden="true" />
          Company (Principal)
        </span>
        <span className="font-medium">{summary}</span>
        {Number(totalAmount || 0) > 0 && (
          state.exact ? (
            <span className="inline-flex items-center gap-1 font-semibold text-green-700 dark:text-green-300">
              <CheckIcon className="w-3.5 h-3.5" aria-hidden="true" />
              Full {money(totalAmount)} split
            </span>
          ) : state.over ? (
            <span className="inline-flex items-center gap-1 font-semibold text-red-600 dark:text-red-400">
              <AlertIcon className="w-3.5 h-3.5" aria-hidden="true" />
              {money(Math.abs(state.remaining))} more than invoice total
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 font-semibold text-amber-700 dark:text-amber-300">
              <AlertIcon className="w-3.5 h-3.5" aria-hidden="true" />
              {money(state.remaining)} not given to any company yet
            </span>
          )
        )}
        <span className="text-gray-500 dark:text-slate-400">
          Setting: {m === "enforce" ? "Enforce — full split required"
            : m === "warn" ? "Warn — remind only, saving allowed"
            : "Off — optional"}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-md border border-[#0e7490] px-2.5 py-1 font-bold text-[#0e7490] dark:text-cyan-300 hover:bg-cyan-100/60 dark:hover:bg-cyan-900/40"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {state.empty ? "Give to company" : "Edit split"}
          <ChevronIcon className={`w-3.5 h-3.5 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
        </button>
      </div>

      {open && (
        <div className="mt-2 grid gap-1.5 max-w-2xl">
          {shownRows.map((r, i) => (
            <div key={i} className="grid grid-cols-[1fr_150px_auto] gap-2 items-center">
              <select
                className="g-input w-full py-1.5 text-xs"
                aria-label={`Company ${i + 1}`}
                value={r.company_id ?? ""}
                onChange={(e) => {
                  const next = rows.length ? rows : shownRows;
                  onChange(next.map((x, j) => (j === i ? { ...x, company_id: e.target.value } : x)));
                }}
              >
                <option value="">Select company…</option>
                {companies.map((c) => (
                  <option key={String(c.id)} value={c.id}>{c.name}</option>
                ))}
              </select>
              <input
                className="g-input w-full py-1.5 text-xs text-right tabular-nums"
                aria-label={`Amount for company ${i + 1}`}
                inputMode="decimal"
                placeholder="0.00"
                value={r.amount ?? ""}
                onChange={(e) => {
                  const next = rows.length ? rows : shownRows;
                  onChange(next.map((x, j) => (j === i
                    ? { ...x, amount: e.target.value.replace(/[^0-9.]/g, "") }
                    : x)));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onChange([...shownRows, { company_id: "", amount: "" }]);
                  }
                }}
              />
              <button
                type="button"
                className="p-1.5 rounded-md border border-gray-300 dark:border-slate-600"
                aria-label={`Remove company split row ${i + 1}`}
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                <TrashIcon className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md border border-gray-300 dark:border-slate-600 px-2 py-1 font-semibold"
              onClick={() => onChange([...shownRows, { company_id: "", amount: "" }])}
            >
              <PlusIcon className="w-3.5 h-3.5" aria-hidden="true" /> Add company
            </button>
            {!state.exact && Number(totalAmount || 0) > 0 && (
              <button
                type="button"
                className="rounded-md border border-gray-300 dark:border-slate-600 px-2 py-1 font-semibold"
                onClick={() => {
                  // One click: leftover to the first chosen company.
                  const base = shownRows.filter((r) => r.company_id);
                  if (!base.length) return;
                  const next = base.map((r, j) => j === 0
                    ? { ...r, amount: String(Number(r.amount || 0) + state.remaining) }
                    : r);
                  onChange(next);
                }}
              >
                Give leftover {money(state.remaining)} to first company
              </button>
            )}
            <span className="text-gray-500 dark:text-slate-400">
              Split must add up to invoice total {money(totalAmount)} exactly.
              Supplier payable and stock do not change.
            </span>
          </div>
          {state.duplicate && (
            <p className="font-semibold text-red-600 dark:text-red-400" role="alert">
              Same company selected twice — keep one row per company.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

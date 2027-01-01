// Company Ledger — Distribution Module 1 (proposal row 1, 1 Jan
// 2027): principal money in one place. Supplier ≠ principal, so
// purchases are split to companies, approved claims reduce what we
// owe, and payments/receipts/adjustments post against the company.
// COMPANYS opening balances stay PARKED (not posted) until a person
// approves them in Opening Review. Graphite Signal, Tabler icons,
// layman words, keyboard first (arrows + Enter, Ctrl+Alt+N new
// entry, Ctrl+P print ledger, Esc closes dialogs).
//
// API contract coded to (backend built separately):
//   GET  /api/distribution/company-ledger/summary
//   GET  /api/distribution/company-ledger/:companyId?from&to
//   GET  /api/distribution/company-ledger/purchases/unallocated
//   POST /api/distribution/company-ledger/purchases/:id/allocations
//        { allocations: [{ company_id, amount }] }
//   POST /api/distribution/company-ledger/opening/preview { rows, park: true }
//        (preview alone is pure/read-only; park:true — or
//        POST .../opening/import — parks the batch for review)
//   GET  /api/distribution/company-ledger/opening
//   POST /api/distribution/company-ledger/opening/:id/approve|reject
//   POST /api/distribution/company-ledger/entries
//   POST /api/distribution/company-ledger/entries/:id/reverse
//   GET  /api/distribution/company-ledger/export (xlsx download)
// If the API is absent (404/501/no server) the page says so plainly
// and shows empty states — it never invents balances or sample data.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconBuilding as BuildingIcon,
  IconBook as BookIcon,
  IconScale as ScaleIcon,
  IconClipboardList as AllocationIcon,
  IconAlertTriangle as AlertIcon,
  IconCash as CashIcon,
  IconPrinter as PrintIcon,
  IconDownload as DownloadIcon,
  IconPlus as PlusIcon,
  IconTrash as TrashIcon,
  IconArrowBackUp as ReverseIcon,
  IconCircleCheck as CheckIcon,
  IconRefresh as RefreshIcon,
} from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import {
  COMPANY_LEDGER_PERM,
  allocationState,
  asList,
  companyLedgerPrintHtml,
  entryTypeLabel,
  normalizeLedger,
  normalizeOpeningBatch,
  normalizeSummary,
  normalizeUnallocatedPurchase,
  parseOpeningPaste,
} from "@/utils/companyLedger.js";

const BASE = "/api/distribution/company-ledger";
const todayStr = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${todayStr().slice(0, 8)}01`;
const errMsg = (err, fallback) =>
  err?.response?.data?.message || err?.message || fallback;
// Backend not built yet / not reachable: say so, show nothing fake.
const isApiAbsent = (err) =>
  !err?.response || [404, 501].includes(err.response.status);

const btn = "products-action";
const btnPrimary =
  "products-action !bg-[#0e7490] !text-white !border-[#0e7490] font-semibold";
const inputCls = "g-input w-full py-2 text-sm";
const labelCls = "block text-sm font-medium mb-1";
const cardCls =
  "rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 p-4";
const muted = "text-xs text-gray-500 dark:text-slate-400";
const thCls =
  "bg-[#263238] text-white text-left px-3 py-2 text-xs font-semibold whitespace-nowrap";
const tdCls = "px-3 py-2 text-sm border-b border-gray-100 dark:border-slate-700";
const tdNum = `${tdCls} text-right tabular-nums whitespace-nowrap`;

function Badge({ children, tone = "gray" }) {
  const tones = {
    gray: "bg-gray-100 text-gray-700 dark:bg-slate-700 dark:text-slate-200",
    cyan: "bg-cyan-50 text-[#0e7490] dark:bg-cyan-950/50 dark:text-cyan-300",
    green: "bg-green-50 text-green-700 dark:bg-green-950/50 dark:text-green-300",
    amber: "bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300",
    red: "bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300",
  };
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${tones[tone] || tones.gray}`}>
      {children}
    </span>
  );
}

function StatCard({ label, value, hint, tone }) {
  return (
    <div className={cardCls}>
      <p className={muted}>{label}</p>
      <p className={`text-2xl font-semibold mt-1 tabular-nums ${tone === "warn" ? "text-amber-600 dark:text-amber-400" : ""}`}>
        {value}
      </p>
      {hint && <p className={`${muted} mt-1`}>{hint}</p>}
    </div>
  );
}

function ApiAbsentBanner({ onRetry }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-[5px] border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 px-4 py-3">
      <AlertIcon className="w-5 h-5 text-amber-600 shrink-0" aria-hidden="true" />
      <p className="text-sm flex-1 min-w-[220px]">
        <b>Company Ledger is not available on this server yet.</b>{" "}
        The screen is ready, but the server side has not been switched
        on. Nothing below is real money — balances will appear here
        once the server is updated. Nothing you type will be saved
        until then.
      </p>
      <button type="button" className={btn} onClick={onRetry}>
        <RefreshIcon className="w-4 h-4" aria-hidden="true" /> Try again
      </button>
    </div>
  );
}

function EmptyState({ title, hint }) {
  return (
    <div className="py-10 text-center">
      <p className="text-sm font-semibold">{title}</p>
      {hint && <p className={`${muted} mt-1`}>{hint}</p>}
    </div>
  );
}

const TABS = [
  { id: "companies", label: "Companies", icon: BuildingIcon },
  { id: "ledger", label: "Ledger", icon: BookIcon },
  { id: "allocation", label: "Purchase Allocation", icon: AllocationIcon },
  { id: "opening", label: "Opening Review", icon: AlertIcon },
  { id: "entries", label: "Payment / Receipt / Adjustment", icon: CashIcon },
];

export default function CompanyLedgerPage() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const money = useCallback((v) => formatCurrency(Number(v || 0)), [formatCurrency]);
  const canManage = has(COMPANY_LEDGER_PERM) || has(`${COMPANY_LEDGER_PERM}.manage`);
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const [tab, setTab] = useState(TABS.some((t) => t.id === tabParam) ? tabParam : "companies");
  const [apiAbsent, setApiAbsent] = useState(false);
  const [summary, setSummary] = useState(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [companies, setCompanies] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [ledgerCompanyId, setLedgerCompanyId] = useState(searchParams.get("company") || "");
  const tabRefs = useRef({});

  const goTab = useCallback((id, extra = {}) => {
    setTab(id);
    const next = new URLSearchParams(searchParams);
    next.set("tab", id);
    Object.entries(extra).forEach(([k, v]) => (v ? next.set(k, v) : next.delete(k)));
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const loadSummary = useCallback(async () => {
    setSummaryLoading(true);
    try {
      const { data } = await axios.get(`${BASE}/summary`);
      setSummary(normalizeSummary(data));
      setApiAbsent(false);
    } catch (err) {
      if (isApiAbsent(err)) {
        setApiAbsent(true);
        setSummary(normalizeSummary(null));
      } else {
        toast.error(errMsg(err, "Could not load company balances."));
      }
    } finally {
      setSummaryLoading(false);
    }
  }, []);

  useEffect(() => { loadSummary(); }, [loadSummary]);

  // Company picker source: summary rows first, master list as backup
  // (a company with no money yet still needs a ledger/entry).
  useEffect(() => {
    let alive = true;
    axios.get("/api/distribution/companies")
      .then((r) => { if (alive) setCompanies(asList(r.data, "companies")); })
      .catch(() => {});
    axios.get("/api/accounts")
      .then((r) => { if (alive) setAccounts(asList(r.data, "accounts")); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const pickerCompanies = useMemo(() => {
    const byId = new Map();
    for (const c of companies) {
      if (c?.id != null) byId.set(String(c.id), { id: c.id, name: c.name || `Company #${c.id}` });
    }
    for (const c of summary?.companies || []) {
      if (c.companyId != null && !byId.has(String(c.companyId))) {
        byId.set(String(c.companyId), { id: c.companyId, name: c.name });
      }
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [companies, summary]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.ctrlKey && e.altKey && e.key?.toLowerCase() === "n") {
        e.preventDefault();
        goTab("entries");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goTab]);

  const onTabKeyDown = (e, index) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const next = (index + (e.key === "ArrowRight" ? 1 : -1) + TABS.length) % TABS.length;
    goTab(TABS[next].id);
    tabRefs.current[TABS[next].id]?.focus();
  };

  const openLedger = (companyId) => {
    setLedgerCompanyId(String(companyId));
    goTab("ledger", { company: String(companyId) });
  };

  return (
    <div className="products-page">
      <div className="products-panel">
        <div className="products-heading">
          <div className="flex items-center gap-4 min-w-0">
            <div className="products-identity-icon">
              <ScaleIcon className="w-6 h-6" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h1 className="products-title">Company Ledger</h1>
              <p className="products-subtitle">
                Principal money in one place — purchase, claim, payment
                and balance for every company. Supplier is who you buy
                from; company is whose goods they are.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className={muted}>
              <kbd className="rounded border px-1">Ctrl+Alt+N</kbd> new entry
            </span>
            <button type="button" className={btnPrimary} onClick={() => goTab("entries")}>
              <PlusIcon className="w-4 h-4" aria-hidden="true" /> Record Payment / Receipt
            </button>
          </div>
        </div>

        <div className="px-6 pb-6 grid gap-4">
          {apiAbsent && <ApiAbsentBanner onRetry={loadSummary} />}

          <div role="tablist" aria-label="Company Ledger screens"
            className="flex flex-wrap gap-1 border-b border-gray-200 dark:border-slate-700">
            {TABS.map((t, i) => (
              <button
                key={t.id}
                ref={(el) => { tabRefs.current[t.id] = el; }}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                tabIndex={tab === t.id ? 0 : -1}
                onClick={() => goTab(t.id)}
                onKeyDown={(e) => onTabKeyDown(e, i)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 -mb-px ${
                  tab === t.id
                    ? "border-[#0e7490] text-[#0e7490] dark:text-cyan-300"
                    : "border-transparent text-gray-500 hover:text-gray-800 dark:text-slate-400 dark:hover:text-slate-100"
                }`}
              >
                <t.icon className="w-4 h-4" aria-hidden="true" />
                {t.label}
                {t.id === "opening" && Number(summary?.totals?.parkedOpening || 0) !== 0 && (
                  <Badge tone="amber">parked</Badge>
                )}
                {t.id === "allocation" && Number(summary?.totals?.unallocated || 0) > 0 && (
                  <Badge tone="amber">{money(summary.totals.unallocated)}</Badge>
                )}
              </button>
            ))}
          </div>

          {tab === "companies" && (
            <CompaniesTab
              summary={summary}
              loading={summaryLoading}
              money={money}
              onOpenLedger={openLedger}
              onAllocate={() => goTab("allocation")}
              onOpening={() => goTab("opening")}
            />
          )}
          {tab === "ledger" && (
            <LedgerTab
              companies={pickerCompanies}
              companyId={ledgerCompanyId}
              setCompanyId={(id) => { setLedgerCompanyId(id); }}
              money={money}
              canManage={canManage}
              onChanged={loadSummary}
              setApiAbsent={setApiAbsent}
            />
          )}
          {tab === "allocation" && (
            <AllocationTab
              companies={pickerCompanies}
              money={money}
              canManage={canManage}
              onChanged={loadSummary}
              setApiAbsent={setApiAbsent}
            />
          )}
          {tab === "opening" && (
            <OpeningTab
              money={money}
              canManage={canManage}
              onChanged={loadSummary}
              setApiAbsent={setApiAbsent}
            />
          )}
          {tab === "entries" && (
            <EntriesTab
              companies={pickerCompanies}
              accounts={accounts}
              money={money}
              canManage={canManage}
              initialCompanyId={ledgerCompanyId}
              onChanged={loadSummary}
              setApiAbsent={setApiAbsent}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/* ============================ COMPANIES ============================ */

function CompaniesTab({ summary, loading, money, onOpenLedger, onAllocate, onOpening }) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (summary?.companies || []).filter(
      (c) => !q || c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q),
    );
  }, [summary, query]);
  const totals = summary?.totals || {
    payable: 0, claimsReceivable: 0, net: 0, unallocated: 0, parkedOpening: 0,
  };

  const onKeyDown = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setSelected((s) => Math.min(s + 1, rows.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSelected((s) => Math.max(s - 1, 0)); }
    else if (e.key === "Enter" && rows[selected]) { e.preventDefault(); onOpenLedger(rows[selected].companyId); }
  };

  return (
    <div className="grid gap-4">
      <div className="grid sm:grid-cols-2 xl:grid-cols-5 gap-3">
        <StatCard label="We owe companies (payable)" value={money(totals.payable)}
          hint="Purchases given to companies, less payments" />
        <StatCard label="Claims company owes us" value={money(totals.claimsReceivable)}
          hint="Approved claims not settled yet" />
        <StatCard label="Net we owe" value={money(totals.net)}
          hint="Payable less claims receivable" />
        <StatCard label="Purchases not split yet" value={money(totals.unallocated)}
          hint="No company given — split them in Purchase Allocation"
          tone={totals.unallocated > 0 ? "warn" : undefined} />
        <StatCard label="Opening parked (not posted)" value={money(totals.parkedOpening)}
          hint="Old COMPANYS balances waiting your approval"
          tone={totals.parkedOpening !== 0 ? "warn" : undefined} />
      </div>

      {(totals.unallocated > 0 || totals.parkedOpening !== 0) && (
        <div className="flex flex-wrap gap-2">
          {totals.unallocated > 0 && (
            <button type="button" className={btn} onClick={onAllocate}>
              Split {money(totals.unallocated)} of purchases to companies
            </button>
          )}
          {totals.parkedOpening !== 0 && (
            <button type="button" className={btn} onClick={onOpening}>
              Review parked opening {money(totals.parkedOpening)}
            </button>
          )}
        </div>
      )}

      <div className={cardCls}>
        <div className="flex flex-wrap items-center gap-3 mb-3">
          <h2 className="text-base font-semibold flex-1">Companies</h2>
          <input
            className={`${inputCls} max-w-xs`}
            placeholder="Search company… (↑ ↓ then Enter opens ledger)"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setSelected(0); }}
            onKeyDown={onKeyDown}
            aria-label="Search company"
          />
        </div>
        {loading ? (
          <EmptyState title="Loading company balances…" />
        ) : rows.length === 0 ? (
          <EmptyState
            title="No company balances yet"
            hint="Companies appear here after a purchase is split to them, a claim is approved, or an opening balance is approved."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className={thCls}>Company (Principal)</th>
                  <th className={`${thCls} text-right`}>We owe (payable)</th>
                  <th className={`${thCls} text-right`}>Claims company owes us</th>
                  <th className={`${thCls} text-right`}>Net we owe</th>
                  <th className={`${thCls} text-right`}>Not split yet</th>
                  <th className={`${thCls} text-right`}>Opening parked</th>
                  <th className={thCls}><span className="sr-only">Open</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c, i) => (
                  <tr key={String(c.companyId)}
                    className={i === selected ? "bg-cyan-50 dark:bg-cyan-950/40" : ""}
                    onMouseEnter={() => setSelected(i)}>
                    <td className={`${tdCls} font-medium`}>
                      {c.name}
                      {c.code && <span className={`${muted} ml-2`}>{c.code}</span>}
                    </td>
                    <td className={tdNum}>{money(c.payable)}</td>
                    <td className={tdNum}>{money(c.claimsReceivable)}</td>
                    <td className={`${tdNum} font-semibold`}>{money(c.net)}</td>
                    <td className={tdNum}>
                      {c.unallocated > 0 ? <Badge tone="amber">{money(c.unallocated)}</Badge> : "—"}
                    </td>
                    <td className={tdNum}>
                      {c.parkedOpening !== 0 ? <Badge tone="amber">{money(c.parkedOpening)} parked</Badge> : "—"}
                    </td>
                    <td className={tdCls}>
                      <button type="button" className={btn} onClick={() => onOpenLedger(c.companyId)}>
                        Ledger
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="font-semibold">
                  <td className={tdCls}>Total</td>
                  <td className={tdNum}>{money(totals.payable)}</td>
                  <td className={tdNum}>{money(totals.claimsReceivable)}</td>
                  <td className={tdNum}>{money(totals.net)}</td>
                  <td className={tdNum}>{money(totals.unallocated)}</td>
                  <td className={tdNum}>{money(totals.parkedOpening)}</td>
                  <td className={tdCls} />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        <p className={`${muted} mt-3`}>
          Parked opening is <b>not</b> included in Net we owe. It joins
          the ledger only after approval in Opening Review.
        </p>
      </div>
    </div>
  );
}

/* ============================ LEDGER ============================ */

function ReverseDialog({ entry, money, onClose, onDone, setApiAbsent }) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const reasonRef = useRef(null);
  useEffect(() => { reasonRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async () => {
    if (!reason.trim()) { toast.error("Write the reason for reversing this entry."); return; }
    setSaving(true);
    try {
      await axios.post(`${BASE}/entries/${entry.id}/reverse`, { reason: reason.trim() });
      toast.success("Entry reversed. The original stays visible, marked reversed.");
      onDone();
    } catch (err) {
      if (isApiAbsent(err)) setApiAbsent(true);
      toast.error(errMsg(err, "Could not reverse this entry. Nothing was changed."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog" aria-modal="true" aria-label="Reverse entry">
      <div className="w-full max-w-md rounded-[5px] bg-white dark:bg-slate-800 shadow-xl p-5 grid gap-3">
        <h3 className="text-base font-bold">Reverse this entry?</h3>
        <p className="text-sm">
          {entryTypeLabel(entry.type)} · {entry.date} · {money(Math.abs(entry.amount))}
          {entry.reference ? ` · ${entry.reference}` : ""}
        </p>
        <p className={muted}>
          Reversing does not delete anything. A matching opposite entry
          is posted and this one is marked reversed, so the full
          history stays visible.
        </p>
        <div>
          <label className={labelCls} htmlFor="reverse-reason">Reason (required)</label>
          <input id="reverse-reason" ref={reasonRef} className={inputCls}
            value={reason} onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
            placeholder="For example: paid twice by mistake" />
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className={btn} onClick={onClose}>Cancel (Esc)</button>
          <button type="button" className={btnPrimary} disabled={saving} onClick={submit}>
            {saving ? "Reversing…" : "Reverse entry"}
          </button>
        </div>
      </div>
    </div>
  );
}

function LedgerTab({ companies, companyId, setCompanyId, money, canManage, onChanged, setApiAbsent }) {
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayStr());
  const [urdu, setUrdu] = useState(false);
  const [ledger, setLedger] = useState(null);
  const [loading, setLoading] = useState(false);
  const [reversing, setReversing] = useState(null);
  const [shopName, setShopName] = useState("");

  useEffect(() => {
    axios.get("/api/settings")
      .then((r) => setShopName(r.data?.store_name || ""))
      .catch(() => {});
  }, []);

  const load = useCallback(async () => {
    if (!companyId) { setLedger(null); return; }
    setLoading(true);
    try {
      const { data } = await axios.get(`${BASE}/${companyId}`, { params: { from, to } });
      setLedger(normalizeLedger(data));
    } catch (err) {
      if (isApiAbsent(err)) { setApiAbsent(true); setLedger(normalizeLedger(null)); }
      else toast.error(errMsg(err, "Could not load this company ledger."));
    } finally {
      setLoading(false);
    }
  }, [companyId, from, to, setApiAbsent]);

  useEffect(() => { load(); }, [load]);

  const companyName = ledger?.companyName ||
    companies.find((c) => String(c.id) === String(companyId))?.name || "";

  const print = useCallback(() => {
    if (!ledger || !companyId) { toast.error("Pick a company first."); return; }
    const html = companyLedgerPrintHtml({
      shopName, companyName, from, to, urdu,
      openingBalance: ledger.openingBalance,
      closingBalance: ledger.closingBalance,
      entries: ledger.entries,
    });
    const w = window.open("", "_blank", "noopener,width=900,height=700");
    if (!w) { toast.error("Allow pop-ups to print the ledger."); return; }
    w.document.write(html);
    w.document.close();
    w.focus();
    w.print();
  }, [ledger, companyId, shopName, companyName, from, to, urdu]);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key?.toLowerCase() === "p") {
        e.preventDefault();
        print();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [print]);

  const downloadExcel = async () => {
    try {
      const res = await axios.get(`${BASE}/export`, {
        params: { company_id: companyId || undefined, from, to, format: "xlsx" },
        responseType: "blob",
      });
      const href = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = href;
      a.download = `company-ledger-${companyName || "all"}-${from}-to-${to}.xlsx`;
      a.click();
      URL.revokeObjectURL(href);
    } catch (err) {
      if (isApiAbsent(err)) setApiAbsent(true);
      toast.error("Excel download is not available yet on this server.");
    }
  };

  return (
    <div className="grid gap-4">
      <div className={cardCls}>
        <div className="grid md:grid-cols-[1fr_auto_auto_auto] gap-3 items-end">
          <div>
            <label className={labelCls} htmlFor="ledger-company">Company (Principal)</label>
            <select id="ledger-company" className={inputCls} value={companyId}
              onChange={(e) => setCompanyId(e.target.value)}>
              <option value="">Select company…</option>
              {companies.map((c) => (
                <option key={String(c.id)} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="ledger-from">From</label>
            <input id="ledger-from" type="date" className={inputCls} value={from}
              onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="ledger-to">To</label>
            <input id="ledger-to" type="date" className={inputCls} value={to}
              onChange={(e) => setTo(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-2">
            <label className="inline-flex items-center gap-2 text-sm px-2">
              <input type="checkbox" checked={urdu} onChange={(e) => setUrdu(e.target.checked)} />
              Urdu headings
            </label>
            <button type="button" className={btn} onClick={print} disabled={!companyId}>
              <PrintIcon className="w-4 h-4" aria-hidden="true" /> Print A4 (Ctrl+P)
            </button>
            <button type="button" className={btn} onClick={downloadExcel}>
              <DownloadIcon className="w-4 h-4" aria-hidden="true" /> Excel
            </button>
          </div>
        </div>
      </div>

      <div className={cardCls}>
        {!companyId ? (
          <EmptyState title="Pick a company to see its ledger"
            hint="Every purchase split, approved claim, payment, receipt and adjustment for that company, with running balance." />
        ) : loading ? (
          <EmptyState title="Loading ledger…" />
        ) : !ledger || ledger.entries.length === 0 ? (
          <EmptyState title={`No entries for ${companyName || "this company"} in these dates`}
            hint={`Opening balance ${money(ledger?.openingBalance || 0)}. Try a wider date range.`} />
        ) : (
          <>
            <div className="flex flex-wrap gap-4 mb-3 text-sm">
              <span>Opening balance <b className="tabular-nums">{money(ledger.openingBalance)}</b></span>
              <span>Closing balance we owe <b className="tabular-nums">{money(ledger.closingBalance)}</b></span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse">
                <thead>
                  <tr>
                    <th className={thCls}>Date</th>
                    <th className={thCls}>Detail</th>
                    <th className={thCls}>Reference</th>
                    <th className={`${thCls} text-right`}>We owe more (+)</th>
                    <th className={`${thCls} text-right`}>We owe less (−)</th>
                    <th className={`${thCls} text-right`}>Balance we owe</th>
                    <th className={thCls}><span className="sr-only">Action</span></th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.entries.map((e) => (
                    <tr key={String(e.id)} className={e.reversed ? "opacity-60" : ""}>
                      <td className={`${tdCls} whitespace-nowrap`}>{e.date || "—"}</td>
                      <td className={tdCls}>
                        <span className="font-medium">{entryTypeLabel(e.type)}</span>
                        {e.description && <span className="text-gray-500 dark:text-slate-400"> — {e.description}</span>}
                        {e.reversed && <> <Badge tone="red">reversed</Badge></>}
                        {e.reversalOf != null && <> <Badge tone="gray">reversal</Badge></>}
                      </td>
                      <td className={tdCls}>{e.reference || "—"}</td>
                      <td className={tdNum}>{e.amount > 0 ? money(e.amount) : "—"}</td>
                      <td className={tdNum}>{e.amount < 0 ? money(Math.abs(e.amount)) : "—"}</td>
                      <td className={`${tdNum} font-semibold`}>{money(e.runningBalance)}</td>
                      <td className={tdCls}>
                        {canManage && !e.reversed && e.canReverse && e.id != null && (
                          <button type="button" className={btn} onClick={() => setReversing(e)}
                            title="Reverse this entry (nothing is deleted)">
                            <ReverseIcon className="w-4 h-4" aria-hidden="true" /> Reverse
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {reversing && (
        <ReverseDialog
          entry={reversing}
          money={money}
          setApiAbsent={setApiAbsent}
          onClose={() => setReversing(null)}
          onDone={() => { setReversing(null); load(); onChanged(); }}
        />
      )}
    </div>
  );
}

/* ====================== PURCHASE ALLOCATION ====================== */

export function SplitRows({ companies, rows, setRows, money, idPrefix }) {
  const update = (i, patch) =>
    setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="grid gap-2">
      {rows.map((r, i) => (
        <div key={i} className="grid grid-cols-[1fr_160px_auto] gap-2 items-center">
          <select
            className={inputCls}
            aria-label={`Company ${i + 1}`}
            value={r.company_id}
            onChange={(e) => update(i, { company_id: e.target.value })}
          >
            <option value="">Select company…</option>
            {companies.map((c) => (
              <option key={String(c.id)} value={c.id}>{c.name}</option>
            ))}
          </select>
          <input
            className={`${inputCls} text-right tabular-nums`}
            aria-label={`Amount for company ${i + 1}`}
            inputMode="decimal"
            placeholder="0.00"
            value={r.amount}
            onChange={(e) => update(i, { amount: e.target.value.replace(/[^0-9.]/g, "") })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                setRows([...rows, { company_id: "", amount: "" }]);
              }
            }}
          />
          <button type="button" className={btn} aria-label={`Remove split row ${i + 1}`}
            onClick={() => setRows(rows.length > 1 ? rows.filter((_, j) => j !== i) : [{ company_id: "", amount: "" }])}>
            <TrashIcon className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      ))}
      <div>
        <button type="button" className={btn}
          onClick={() => setRows([...rows, { company_id: "", amount: "" }])}>
          <PlusIcon className="w-4 h-4" aria-hidden="true" /> Add company (Enter in amount also adds)
        </button>
      </div>
      <span className="sr-only" id={`${idPrefix}-hint`}>
        Split rows must add up to the invoice total exactly. Amounts in {money(0)} currency.
      </span>
    </div>
  );
}

function AllocationTab({ companies, money, canManage, onChanged, setApiAbsent }) {
  const [purchases, setPurchases] = useState([]);
  const [loading, setLoading] = useState(true);
  const [pickedId, setPickedId] = useState("");
  const [rows, setRows] = useState([{ company_id: "", amount: "" }]);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get(`${BASE}/purchases/unallocated`);
      setPurchases(asList(data, "purchases").map(normalizeUnallocatedPurchase));
    } catch (err) {
      if (isApiAbsent(err)) { setApiAbsent(true); setPurchases([]); }
      else toast.error(errMsg(err, "Could not load purchases waiting for a company split."));
    } finally {
      setLoading(false);
    }
  }, [setApiAbsent]);

  useEffect(() => { load(); }, [load]);

  const picked = purchases.find((p) => String(p.id) === String(pickedId)) || null;
  const state = allocationState(picked?.total || 0, rows);
  const totalUnallocated = purchases.reduce((a, p) => a + p.unallocated, 0);

  const pick = (p) => {
    setPickedId(String(p.id));
    setRows(p.allocations.length
      ? p.allocations.map((a) => ({ company_id: String(a.company_id), amount: String(a.amount) }))
      : [{ company_id: "", amount: String(p.unallocated || p.total || "") }]);
  };

  const save = async () => {
    if (!picked) return;
    if (state.over) { toast.error(`Split is ${money(Math.abs(state.remaining))} more than the invoice total.`); return; }
    if (state.duplicate) { toast.error("Same company selected twice. Keep one row per company."); return; }
    if (state.empty) { toast.error("Select at least one company and amount."); return; }
    setSaving(true);
    try {
      await axios.post(`${BASE}/purchases/${picked.id}/allocations`, {
        allocations: state.rows,
      });
      toast.success(state.exact
        ? "Purchase fully split to companies."
        : `Saved. ${money(state.remaining)} is still not split to any company.`);
      setPickedId("");
      setRows([{ company_id: "", amount: "" }]);
      load();
      onChanged();
    } catch (err) {
      if (isApiAbsent(err)) setApiAbsent(true);
      toast.error(errMsg(err, "Could not save the split. Nothing was changed."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="grid gap-4">
      <div className={cardCls}>
        <div className="flex flex-wrap items-center gap-3 mb-1">
          <h2 className="text-base font-semibold flex-1">Purchases waiting for a company split</h2>
          <Badge tone={totalUnallocated > 0 ? "amber" : "green"}>
            {money(totalUnallocated)} not split
          </Badge>
        </div>
        <p className={`${muted} mb-3`}>
          One supplier bill can hold goods of many companies. Split the
          bill total across companies — the split must add up to the
          invoice total exactly, or the leftover stays here as
          unallocated. Stock and supplier payable do not change.
        </p>
        {loading ? (
          <EmptyState title="Loading purchases…" />
        ) : purchases.length === 0 ? (
          <EmptyState title="Nothing waiting — every purchase is split to companies" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className={thCls}>Purchase invoice</th>
                  <th className={thCls}>Date</th>
                  <th className={thCls}>Supplier</th>
                  <th className={`${thCls} text-right`}>Invoice total</th>
                  <th className={`${thCls} text-right`}>Already split</th>
                  <th className={`${thCls} text-right`}>Still unallocated</th>
                  <th className={thCls}><span className="sr-only">Split</span></th>
                </tr>
              </thead>
              <tbody>
                {purchases.map((p) => (
                  <tr key={String(p.id)}
                    className={String(p.id) === String(pickedId) ? "bg-cyan-50 dark:bg-cyan-950/40" : ""}>
                    <td className={`${tdCls} font-medium`}>{p.number || `#${p.id}`}</td>
                    <td className={tdCls}>{p.date || "—"}</td>
                    <td className={tdCls}>{p.supplierName || "—"}</td>
                    <td className={tdNum}>{money(p.total)}</td>
                    <td className={tdNum}>{money(p.allocated)}</td>
                    <td className={`${tdNum} font-semibold`}>{money(p.unallocated)}</td>
                    <td className={tdCls}>
                      <button type="button" className={btn} onClick={() => pick(p)}>
                        Split to companies
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {picked && (
        <div className={cardCls}>
          <h3 className="text-base font-semibold mb-1">
            Split purchase {picked.number || `#${picked.id}`}
            {picked.supplierName ? ` — ${picked.supplierName}` : ""}
          </h3>
          <p className={`${muted} mb-3`}>
            Invoice total <b>{money(picked.total)}</b>. Give each
            company its share of this bill.
          </p>
          <SplitRows companies={companies} rows={rows} setRows={setRows}
            money={money} idPrefix="allocation" />
          <div className="flex flex-wrap items-center gap-3 mt-4 text-sm" aria-live="polite">
            <span>Split so far <b className="tabular-nums">{money(state.allocated)}</b></span>
            {state.exact ? (
              <Badge tone="green"><CheckIcon className="w-3.5 h-3.5" aria-hidden="true" /> Exact — full invoice split</Badge>
            ) : state.over ? (
              <Badge tone="red">{money(Math.abs(state.remaining))} too much — reduce the split</Badge>
            ) : (
              <Badge tone="amber">{money(state.remaining)} still unallocated</Badge>
            )}
            {state.duplicate && <Badge tone="red">Same company twice</Badge>}
            <span className="flex-1" />
            <button type="button" className={btn} onClick={() => setPickedId("")}>Cancel</button>
            <button type="button" className={btnPrimary}
              disabled={!canManage || saving || state.over || state.duplicate || state.empty}
              onClick={save}>
              {saving ? "Saving…" : state.exact ? "Save full split" : "Save partial split"}
            </button>
          </div>
          {!canManage && (
            <p className={`${muted} mt-2`}>You can see this screen but do not have permission to save splits.</p>
          )}
        </div>
      )}
    </div>
  );
}

/* ======================= OPENING REVIEW ======================= */

function OpeningTab({ money, canManage, onChanged, setApiAbsent }) {
  const [paste, setPaste] = useState("");
  const [preview, setPreview] = useState(null); // {rows, errors, total, batchId}
  const [batches, setBatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState(null); // {batch, action}
  const [reason, setReason] = useState("");
  const fileRef = useRef(null);

  const loadBatches = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get(`${BASE}/opening`);
      setBatches(asList(data, "batches").map(normalizeOpeningBatch));
    } catch (err) {
      if (isApiAbsent(err)) { setApiAbsent(true); setBatches([]); }
      else toast.error(errMsg(err, "Could not load opening balance batches."));
    } finally {
      setLoading(false);
    }
  }, [setApiAbsent]);

  useEffect(() => { loadBatches(); }, [loadBatches]);

  const parsed = useMemo(() => parseOpeningPaste(paste), [paste]);

  const onFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const text = await file.text();
    setPaste(text);
    toast.success("File loaded below. Check the preview before sending it for review.");
  };

  const sendPreview = async () => {
    if (parsed.rows.length === 0) {
      toast.error("Paste at least one company and amount first.");
      return;
    }
    setBusy(true);
    try {
      // Preview alone is pure; park:true is what parks the batch.
      const { data } = await axios.post(`${BASE}/opening/preview`, { rows: parsed.rows, park: true });
      const batch = normalizeOpeningBatch(data?.batch || data);
      setPreview({
        batchId: batch.id,
        rows: batch.rows.length ? batch.rows : parsed.rows.map((r) => ({
          companyName: r.company_name, amount: r.amount, direction: r.direction,
          openingDate: r.opening_date || "", note: r.note || "", matched: false,
        })),
        total: batch.total || parsed.total,
      });
      toast.success("Opening balances parked for review. Nothing is posted yet.");
      loadBatches();
      onChanged();
    } catch (err) {
      if (isApiAbsent(err)) {
        setApiAbsent(true);
        // Local preview only — clearly labelled, nothing saved.
        setPreview({
          batchId: null,
          rows: parsed.rows.map((r) => ({
            companyName: r.company_name, amount: r.amount, direction: r.direction,
            openingDate: r.opening_date || "", note: r.note || "", matched: false,
          })),
          total: parsed.total,
          localOnly: true,
        });
      }
      toast.error(errMsg(err, "Could not park these opening balances. Nothing was posted."));
    } finally {
      setBusy(false);
    }
  };

  const decide = async () => {
    if (!decision) return;
    if (decision.action === "reject" && !reason.trim()) {
      toast.error("Write why these opening balances are rejected.");
      return;
    }
    setBusy(true);
    try {
      await axios.post(`${BASE}/opening/${decision.batch.id}/${decision.action}`, {
        reason: reason.trim() || undefined,
      });
      toast.success(decision.action === "approve"
        ? "Opening balances approved and posted to company ledgers."
        : "Opening balances rejected. Nothing was posted.");
      setDecision(null);
      setReason("");
      loadBatches();
      onChanged();
    } catch (err) {
      if (isApiAbsent(err)) setApiAbsent(true);
      toast.error(errMsg(err, "Could not save this decision. Nothing was changed."));
    } finally {
      setBusy(false);
    }
  };

  const statusBadge = (s) =>
    s === "approved" || s === "posted" ? <Badge tone="green">approved — posted</Badge>
    : s === "rejected" ? <Badge tone="red">rejected</Badge>
    : <Badge tone="amber">parked — NOT posted</Badge>;

  return (
    <div className="grid gap-4">
      <div role="alert" className="flex gap-3 rounded-[5px] border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 px-4 py-3">
        <AlertIcon className="w-5 h-5 text-amber-600 shrink-0" aria-hidden="true" />
        <p className="text-sm">
          <b>Parked opening balances are NOT posted.</b> Old COMPANYS
          balances pasted here do not change any company balance, do
          not appear in Net we owe, and cannot be paid against — until
          a person reviews and approves them below. Approving posts
          them once; rejecting posts nothing.
        </p>
      </div>

      <div className={cardCls}>
        <h2 className="text-base font-semibold mb-1">Paste old COMPANYS balances</h2>
        <p className={`${muted} mb-3`}>
          Copy from Excel and paste: one company per line — company
          name, then amount. Positive = we owe the company;
          negative (for example -5,000) = company owes us. Date and
          note are optional. Or load a
          CSV/text file. Check the preview, then park it for review.
        </p>
        <label className={labelCls} htmlFor="opening-paste">Company balances (one per line)</label>
        <textarea id="opening-paste" className={`${inputCls} font-mono`} rows={6} style={{ minHeight: 140 }}
          placeholder={"GSK\t1,250,000\nPremier\t840,500"}
          value={paste} onChange={(e) => { setPaste(e.target.value); setPreview(null); }} />
        <div className="flex flex-wrap items-center gap-2 mt-3">
          <input ref={fileRef} type="file" accept=".csv,.txt,.tsv" className="hidden"
            onChange={onFile} aria-label="Import opening balances file" />
          <button type="button" className={btn} onClick={() => fileRef.current?.click()}>
            Import file (CSV / text)
          </button>
          <span className="text-sm" aria-live="polite">
            {parsed.rows.length} compan{parsed.rows.length === 1 ? "y" : "ies"} · total{" "}
            <b className="tabular-nums">{money(parsed.total)}</b>
          </span>
          <span className="flex-1" />
          <button type="button" className={btnPrimary}
            disabled={!canManage || busy || parsed.rows.length === 0}
            onClick={sendPreview}>
            {busy ? "Parking…" : "Park for review (does not post)"}
          </button>
        </div>
        {parsed.errors.length > 0 && (
          <ul className="mt-3 grid gap-1 text-sm text-red-600 dark:text-red-400" aria-live="polite">
            {parsed.errors.map((e) => <li key={e}>{e}</li>)}
          </ul>
        )}
        {parsed.rows.length > 0 && !preview && (
          <div className="overflow-x-auto mt-3">
            <table className="w-full border-collapse">
              <thead><tr>
                <th className={thCls}>Company</th>
                <th className={`${thCls} text-right`}>Opening amount</th>
                <th className={thCls}>Direction</th>
                <th className={thCls}>Date</th>
                <th className={thCls}>Note</th>
              </tr></thead>
              <tbody>
                {parsed.rows.map((r, i) => (
                  <tr key={i}>
                    <td className={tdCls}>{r.company_name}</td>
                    <td className={tdNum}>{money(r.amount)}</td>
                    <td className={tdCls}>{r.direction === "receivable"
                      ? <Badge tone="cyan">company owes us</Badge>
                      : <Badge tone="gray">we owe company</Badge>}</td>
                    <td className={tdCls}>{r.opening_date || "—"}</td>
                    <td className={tdCls}>{r.note || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {preview && (
          <div className="mt-3 rounded-[5px] border border-amber-300 dark:border-amber-800 p-3">
            <p className="text-sm font-semibold">
              {preview.localOnly
                ? "Preview only — server not available, nothing was parked or posted."
                : "Parked for review — NOT posted."}{" "}
              Total {money(preview.total)}
            </p>
            <ul className="mt-2 grid gap-1 text-sm">
              {preview.rows.map((r, i) => (
                <li key={i} className="flex flex-wrap gap-2">
                  <span className="font-medium">{r.companyName}</span>
                  <span className="tabular-nums">{money(r.amount)}</span>
                  <Badge tone={r.direction === "receivable" ? "cyan" : "gray"}>
                    {r.direction === "receivable" ? "company owes us" : "we owe company"}
                  </Badge>
                  {r.matched
                    ? <Badge tone="green">company matched</Badge>
                    : <Badge tone="amber">check company name</Badge>}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className={cardCls}>
        <h2 className="text-base font-semibold mb-3">Opening batches waiting / decided</h2>
        {loading ? (
          <EmptyState title="Loading opening batches…" />
        ) : batches.length === 0 ? (
          <EmptyState title="No opening batches yet"
            hint="Parked COMPANYS balances will wait here for approval." />
        ) : (
          <div className="grid gap-3">
            {batches.map((b) => (
              <div key={String(b.id)} className="rounded-[5px] border border-gray-200 dark:border-slate-700 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-sm">
                    Batch {b.id != null ? `#${b.id}` : ""} {b.createdAt && `· ${b.createdAt}`}
                  </span>
                  {statusBadge(b.status)}
                  <span className="text-sm tabular-nums">{money(b.total)}</span>
                  <span className="flex-1" />
                  {canManage && !["approved", "posted", "rejected"].includes(b.status) && (
                    <>
                      <button type="button" className={btnPrimary}
                        onClick={() => { setDecision({ batch: b, action: "approve" }); setReason(""); }}>
                        Approve & post
                      </button>
                      <button type="button" className={btn}
                        onClick={() => { setDecision({ batch: b, action: "reject" }); setReason(""); }}>
                        Reject
                      </button>
                    </>
                  )}
                </div>
                {b.reason && <p className={`${muted} mt-1`}>Reason: {b.reason}</p>}
                <ul className="mt-2 grid gap-1 text-sm">
                  {b.rows.map((r, i) => (
                    <li key={i} className="flex flex-wrap gap-2">
                      <span>{r.companyName}</span>
                      <span className="tabular-nums">{money(r.amount)}</span>
                      <Badge tone={r.direction === "receivable" ? "cyan" : "gray"}>
                        {r.direction === "receivable" ? "company owes us" : "we owe company"}
                      </Badge>
                      {!r.matched && <Badge tone="amber">company not matched</Badge>}
                      {r.note && <span className={muted}>{r.note}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>

      {decision && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog" aria-modal="true"
          aria-label={decision.action === "approve" ? "Approve opening balances" : "Reject opening balances"}>
          <div className="w-full max-w-md rounded-[5px] bg-white dark:bg-slate-800 shadow-xl p-5 grid gap-3">
            <h3 className="text-base font-bold">
              {decision.action === "approve"
                ? "Approve and post these opening balances?"
                : "Reject these opening balances?"}
            </h3>
            <p className="text-sm">
              Total {money(decision.batch.total)} across{" "}
              {decision.batch.rows.length} compan
              {decision.batch.rows.length === 1 ? "y" : "ies"}.
              {decision.action === "approve"
                ? " This posts once to each company ledger and cannot be approved again."
                : " Nothing will be posted. The batch stays visible as rejected."}
            </p>
            <div>
              <label className={labelCls} htmlFor="opening-reason">
                Reason {decision.action === "reject" ? "(required)" : "(optional)"}
              </label>
              <input id="opening-reason" className={inputCls} autoFocus
                value={reason} onChange={(e) => setReason(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") decide(); if (e.key === "Escape") setDecision(null); }}
                placeholder={decision.action === "reject"
                  ? "For example: amounts do not match old register"
                  : "For example: checked with old register"} />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className={btn} onClick={() => setDecision(null)}>Cancel (Esc)</button>
              <button type="button" className={btnPrimary} disabled={busy} onClick={decide}>
                {busy ? "Saving…" : decision.action === "approve" ? "Approve & post" : "Reject — post nothing"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ================= PAYMENT / RECEIPT / ADJUSTMENT ================= */

const ENTRY_KINDS = [
  { id: "payment", label: "Payment to company", hint: "We paid the company — balance we owe goes down." },
  { id: "receipt", label: "Money received from company", hint: "Company paid us (claim or refund) — claims company owes us go down, so net we owe goes up, same as a claim settlement. Payable itself does not change." },
  { id: "adjustment", label: "Adjustment", hint: "Correction without cash/bank movement. Reason is required." },
];

function EntriesTab({ companies, accounts, money, canManage, initialCompanyId, onChanged, setApiAbsent }) {
  const [kind, setKind] = useState("payment");
  const [companyId, setCompanyId] = useState(initialCompanyId || "");
  const [date, setDate] = useState(todayStr());
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("bank");
  const [accountId, setAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [direction, setDirection] = useState("decrease");
  const [saving, setSaving] = useState(false);
  const [recent, setRecent] = useState(null);
  const [reversing, setReversing] = useState(null);
  const companyRef = useRef(null);

  useEffect(() => { companyRef.current?.focus(); }, []);

  const loadRecent = useCallback(async () => {
    if (!companyId) { setRecent(null); return; }
    try {
      const { data } = await axios.get(`${BASE}/${companyId}`, {
        params: { from: monthStart(), to: todayStr() },
      });
      setRecent(normalizeLedger(data));
    } catch (err) {
      if (isApiAbsent(err)) setApiAbsent(true);
      setRecent(null);
    }
  }, [companyId, setApiAbsent]);

  useEffect(() => { loadRecent(); }, [loadRecent]);

  const submit = async (e) => {
    e.preventDefault();
    if (!companyId) { toast.error("Select the company."); return; }
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) { toast.error("Enter an amount more than zero."); return; }
    if (kind === "adjustment" && !note.trim()) {
      toast.error("Write the reason for this adjustment.");
      return;
    }
    setSaving(true);
    try {
      await axios.post(`${BASE}/entries`, {
        company_id: Number.isFinite(Number(companyId)) ? Number(companyId) : companyId,
        type: kind,
        entry_type: kind,
        date,
        entry_date: date,
        amount: amt,
        ...(kind !== "adjustment"
          ? { payment_method: method, account_id: accountId || undefined }
          : { direction }),
        reference: reference.trim() || undefined,
        note: note.trim() || undefined,
      });
      toast.success(`${ENTRY_KINDS.find((k) => k.id === kind).label} saved.`);
      setAmount("");
      setReference("");
      setNote("");
      loadRecent();
      onChanged();
    } catch (err) {
      if (isApiAbsent(err)) setApiAbsent(true);
      toast.error(errMsg(err, "Could not save this entry. Nothing was posted."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="grid gap-4">
      <form className={cardCls} onSubmit={submit}>
        <h2 className="text-base font-semibold mb-3">New entry</h2>
        <div className="flex flex-wrap gap-2 mb-4" role="radiogroup" aria-label="Entry type">
          {ENTRY_KINDS.map((k) => (
            <button key={k.id} type="button" role="radio" aria-checked={kind === k.id}
              onClick={() => setKind(k.id)}
              className={`px-3 py-2 rounded-[5px] border text-sm font-medium ${
                kind === k.id
                  ? "bg-[#0e7490] text-white border-[#0e7490]"
                  : "border-gray-300 dark:border-slate-600"
              }`}>
              {k.label}
            </button>
          ))}
        </div>
        <p className={`${muted} mb-4`}>{ENTRY_KINDS.find((k) => k.id === kind).hint}</p>

        <div className="grid md:grid-cols-3 gap-3">
          <div>
            <label className={labelCls} htmlFor="entry-company">Company (Principal)</label>
            <select id="entry-company" ref={companyRef} className={inputCls}
              value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
              <option value="">Select company…</option>
              {companies.map((c) => (
                <option key={String(c.id)} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="entry-date">Date</label>
            <input id="entry-date" type="date" className={inputCls} value={date}
              onChange={(e) => setDate(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="entry-amount">Amount</label>
            <input id="entry-amount" className={`${inputCls} text-right tabular-nums`}
              inputMode="decimal" placeholder="0.00" value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} />
          </div>
          {kind !== "adjustment" ? (
            <>
              <div>
                <label className={labelCls} htmlFor="entry-method">Cash or bank</label>
                <select id="entry-method" className={inputCls} value={method}
                  onChange={(e) => setMethod(e.target.value)}>
                  <option value="cash">Cash</option>
                  <option value="bank">Bank</option>
                </select>
              </div>
              <div>
                <label className={labelCls} htmlFor="entry-account">Account (optional)</label>
                <select id="entry-account" className={inputCls} value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}>
                  <option value="">Default cash / bank account</option>
                  {accounts.map((a) => (
                    <option key={String(a.id)} value={a.id}>{a.name || a.title || `Account #${a.id}`}</option>
                  ))}
                </select>
              </div>
            </>
          ) : (
            <div>
              <label className={labelCls} htmlFor="entry-direction">Effect on balance we owe</label>
              <select id="entry-direction" className={inputCls} value={direction}
                onChange={(e) => setDirection(e.target.value)}>
                <option value="decrease">We owe less (−)</option>
                <option value="increase">We owe more (+)</option>
              </select>
            </div>
          )}
          <div>
            <label className={labelCls} htmlFor="entry-reference">Reference (cheque / approval no.)</label>
            <input id="entry-reference" className={inputCls} value={reference}
              onChange={(e) => setReference(e.target.value)} placeholder="Optional" />
          </div>
          <div className="md:col-span-3">
            <label className={labelCls} htmlFor="entry-note">
              Note {kind === "adjustment" ? "(reason — required)" : "(optional)"}
            </label>
            <input id="entry-note" className={inputCls} value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={kind === "adjustment" ? "Why is this correction needed?" : "Any detail worth remembering"} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 mt-4">
          <span className={muted}>
            Saving posts once to the company ledger. A mistake is fixed
            with Reverse below — entries are never deleted.
          </span>
          <span className="flex-1" />
          <button type="submit" className={btnPrimary} disabled={!canManage || saving}>
            {saving ? "Saving…" : `Save ${ENTRY_KINDS.find((k) => k.id === kind).label.toLowerCase()}`}
          </button>
        </div>
        {!canManage && (
          <p className={`${muted} mt-2`}>You can see this screen but do not have permission to post entries.</p>
        )}
      </form>

      <div className={cardCls}>
        <h3 className="text-base font-semibold mb-1">
          This month{recent?.companyName ? ` — ${recent.companyName}` : ""}
        </h3>
        <p className={`${muted} mb-3`}>
          Pick a company above to see recent entries and reverse a
          mistake. Reversal posts an opposite entry; nothing is deleted.
        </p>
        {!companyId ? (
          <EmptyState title="No company selected" />
        ) : !recent || recent.entries.length === 0 ? (
          <EmptyState title="No entries this month for this company" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead><tr>
                <th className={thCls}>Date</th>
                <th className={thCls}>Detail</th>
                <th className={`${thCls} text-right`}>Amount</th>
                <th className={`${thCls} text-right`}>Balance we owe</th>
                <th className={thCls}><span className="sr-only">Action</span></th>
              </tr></thead>
              <tbody>
                {recent.entries.map((e) => (
                  <tr key={String(e.id)} className={e.reversed ? "opacity-60" : ""}>
                    <td className={tdCls}>{e.date || "—"}</td>
                    <td className={tdCls}>
                      {entryTypeLabel(e.type)}
                      {e.description && <span className="text-gray-500 dark:text-slate-400"> — {e.description}</span>}
                      {e.reversed && <> <Badge tone="red">reversed</Badge></>}
                    </td>
                    <td className={tdNum}>{e.amount >= 0 ? "+" : "−"}{money(Math.abs(e.amount))}</td>
                    <td className={`${tdNum} font-semibold`}>{money(e.runningBalance)}</td>
                    <td className={tdCls}>
                      {canManage && !e.reversed && e.canReverse && e.id != null && (
                        <button type="button" className={btn} onClick={() => setReversing(e)}>
                          <ReverseIcon className="w-4 h-4" aria-hidden="true" /> Reverse
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {reversing && (
        <ReverseDialog
          entry={reversing}
          money={money}
          setApiAbsent={setApiAbsent}
          onClose={() => setReversing(null)}
          onDone={() => { setReversing(null); loadRecent(); onChanged(); }}
        />
      )}
    </div>
  );
}

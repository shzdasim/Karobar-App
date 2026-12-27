// Distribution Module 4 (2026-12-27, Malik-approved design +
// recommendations): Period Close/Lock (both modes, lock default
// OFF), Principal Excel Pack (Distribution/Both only, recovery sheet
// off by default, auto-send off, manual share after preview) and
// Urdu Printing (both modes, RTL, English digits, English product
// names). Graphite Signal, Tabler icons, layman words, Ctrl+Alt
// keyboard. Money truth lives on the server: close posts nothing,
// Urdu is template-only, pack totals come from the server preview.
//
// API contract (backend sibling, aligned 2026-12-27):
//   GET  /api/distribution/periods | periods/reminders | periods/events
//   GET  /api/distribution/periods/:period/checklist|opening-balances
//   POST /api/distribution/periods/:period/close {confirm_text:"CLOSE",
//        password, expected_opening} · /unlock {manager_pin, reason}
//   GET  /api/distribution/years/:year · POST years/:year/close
//   POST /api/distribution/excel-pack/preview|download (blob)
//   POST /api/distribution/excel-pack/share/email|share/whatsapp
//   GET  /api/distribution/excel-pack/reminder
//   GET  /api/distribution/print/invoice/:id?language=urdu|english|both
// Perms: period.view/close/unlock, excel_pack.view/generate/share,
// urdu_print.view. Settings: distribution_period_lock_policy etc.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconLock as LockIcon,
  IconLockOpen as UnlockIcon,
  IconFileSpreadsheet as SpreadsheetIcon,
  IconLanguage as LanguageIcon,
  IconPrinter as PrintIcon,
  IconDownload as DownloadIcon,
  IconMail as MailIcon,
  IconBrandWhatsapp as WhatsAppIcon,
  IconCircleCheck as CheckIcon,
  IconAlertTriangle as AlertIcon,
  IconClock as ClockIcon,
  IconRefresh as RefreshIcon,
  IconX as XIcon,
} from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import { openPrintPopup } from "@/utils/printHelper.js";
import {
  PRINT_LANGUAGES, normalizePrintLanguage, periodLabel,
  normalizeChecklist, checklistCanClose, openingBalancesMatch,
  EXCEL_PACK_SHEETS, defaultExcelSheets,
} from "@/utils/module4.js";
import {
  urduInvoiceHtml, urduRecoveryHtml, urduLedgerHtml, urduStockHtml,
} from "@/utils/urduPrint.js";
import {
  mapSettingsResponse, buildSettingsFormData,
} from "@/components/settings/settingsForm.js";

const API = "/api/distribution";
const asList = (data) =>
  Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
const errMsg = (err, fallback) =>
  err?.response?.data?.message
  || Object.values(err?.response?.data?.errors || {}).flat()[0]
  || err?.message || fallback;
const num = (v) => Number(v || 0);
const todayStr = () => new Date().toISOString().slice(0, 10);
const thisPeriod = () => todayStr().slice(0, 7);
const prevPeriod = () => {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return d.toISOString().slice(0, 7);
};
const monthRange = (period) => {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(y, m, 0).getDate();
  return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, "0")}` };
};

const btn = "products-action";
const btnPrimary = "products-action !bg-[#0e7490] !text-white !border-[#0e7490] font-semibold";
const inputCls = "g-input w-full py-2 text-sm";
const labelCls = "block text-sm font-medium mb-1";
const cardCls = "rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 p-4";
const muted = "text-xs text-gray-500 dark:text-slate-400";
const tableWrap = "overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700";
const thCls = "px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide bg-slate-800 text-white dark:bg-slate-900 whitespace-nowrap";
const tdCls = "px-3 py-2 text-sm align-top";

function PageShell({ icon: Icon, title, subtitle, actions, children }) {
  return (
    <div className="products-page">
      <div className="products-panel">
        <div className="products-heading">
          <div className="flex items-center gap-4 min-w-0">
            <div className="products-identity-icon"><Icon className="w-6 h-6" /></div>
            <div className="min-w-0">
              <h1 className="products-title">{title}</h1>
              <p className="products-subtitle">{subtitle}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        </div>
        <div className="px-6 pb-6 grid gap-4">{children}</div>
      </div>
    </div>
  );
}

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

function useCtrlAlt(handlers) {
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const onKey = (e) => {
      if (e.ctrlKey && e.altKey) {
        const fn = ref.current[e.key?.toLowerCase()];
        if (fn) { e.preventDefault(); fn(); }
      } else if (e.key === "Escape" && ref.current.escape) {
        ref.current.escape();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

function Tabs({ tabs, value, onChange }) {
  return (
    <div className="flex flex-wrap gap-1" role="tablist">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          className={value === t.id ? btnPrimary : btn}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------
// Period Close / Lock
// ------------------------------------------------------------------
export function PeriodClosePage() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const [searchParams, setSearchParams] = useSearchParams();
  const [period, setPeriod] = useState(searchParams.get("period") || prevPeriod());
  const [tab, setTab] = useState(searchParams.get("tab") || "close");
  const [status, setStatus] = useState(null);
  const [checklist, setChecklist] = useState([]);
  const [balances, setBalances] = useState([]);
  const [history, setHistory] = useState([]);
  const [year, setYear] = useState(String(new Date().getFullYear()));
  const [yearSummary, setYearSummary] = useState(null);
  const [confirmText, setConfirmText] = useState("");
  const [password, setPassword] = useState("");
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockPin, setUnlockPin] = useState("");
  const [unlockReason, setUnlockReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");

  const locked = Boolean(status?.locked)
    || ["locked", "closed"].includes(String(status?.status || "").toLowerCase());
  const lockMode = status?.policy || "off";
  const canClose = has("period.close");
  const canUnlock = has("period.unlock");

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const [list, cl, ob, hist] = await Promise.all([
        axios.get(`${API}/periods`),
        axios.get(`${API}/periods/${period}/checklist`),
        axios.get(`${API}/periods/${period}/opening-balances`),
        axios.get(`${API}/periods/events`).catch(() => ({ data: { events: [] } })),
      ]);
      const periods = list.data?.periods || [];
      const row = periods.find((p) => p.period === period) || null;
      setStatus({
        ...(row || {}),
        locked: Boolean(row?.locked) || Boolean(cl.data?.locked),
        status: row?.status || cl.data?.status || "open",
        policy: list.data?.policy || cl.data?.policy || "off",
      });
      setChecklist(normalizeChecklist(cl.data?.items || []));
      setBalances(ob.data?.rows || []);
      setHistory(hist.data?.events || []);
    } catch (err) {
      setLoadError(errMsg(err, "Could not load period close. The server may not have Module 4 yet."));
    }
  }, [period]);

  useEffect(() => { load(); }, [load]);

  const loadYear = useCallback(async () => {
    try {
      const { data } = await axios.get(`${API}/years/${year}`);
      setYearSummary(data?.data || data);
    } catch (err) {
      toast.error(errMsg(err, "Could not load year summary."));
    }
  }, [year]);

  useEffect(() => { if (tab === "year") loadYear(); }, [tab, loadYear]);

  const checklistOk = checklistCanClose(checklist);
  const balancesOk = openingBalancesMatch(balances);
  const readyToClose = !locked && checklistOk && balancesOk
    && confirmText.trim().toUpperCase() === "CLOSE" && password.length > 0 && canClose;

  const doClose = async () => {
    if (!readyToClose || busy) return;
    setBusy(true);
    try {
      await axios.post(`${API}/periods/${period}/close`, {
        confirm_text: "CLOSE", password,
        expected_opening: Object.fromEntries(
          balances.map((r) => [r.key, num(r.opening ?? r.opening_balance)])),
      });
      toast.success(`${periodLabel(period, { long: true })} closed and locked. Opening balances carried forward.`);
      setConfirmText(""); setPassword("");
      await load();
    } catch (err) {
      toast.error(errMsg(err, "Close failed. Nothing was locked."));
    } finally { setBusy(false); }
  };

  const doUnlock = async () => {
    if (!unlockPin || !unlockReason.trim() || busy) return;
    setBusy(true);
    try {
      await axios.post(`${API}/periods/${period}/unlock`, {
        manager_pin: unlockPin, reason: unlockReason.trim(),
      });
      toast.success(`${periodLabel(period, { long: true })} unlocked. Every change will be recorded; re-close when done.`);
      setUnlockOpen(false); setUnlockPin(""); setUnlockReason("");
      await load();
    } catch (err) {
      toast.error(errMsg(err, "Unlock failed. The period stays locked."));
    } finally { setBusy(false); }
  };

  const doYearClose = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await axios.post(`${API}/years/${year}/close`, {
        confirm_text: "CLOSE", password,
      });
      toast.success(`Year ${year} closed. Old year stays reportable, read-only.`);
      setPassword(""); setConfirmText("");
      await loadYear();
    } catch (err) {
      toast.error(errMsg(err, "Year close failed."));
    } finally { setBusy(false); }
  };

  useCtrlAlt({
    r: load,
    u: () => { if (locked && canUnlock) setUnlockOpen(true); },
    escape: () => setUnlockOpen(false),
  });

  const statusIcon = (s) => (s === "done"
    ? <CheckIcon className="w-5 h-5 text-green-600" />
    : s === "blocked"
      ? <AlertIcon className="w-5 h-5 text-red-600" />
      : <ClockIcon className="w-5 h-5 text-amber-600" />);

  const months = yearSummary?.months || [];
  const allMonthsClosed = months.length === 12
    && months.every((m) => m.locked || ["locked", "closed"].includes(String(m.status || "").toLowerCase()));

  return (
    <PageShell
      icon={LockIcon}
      title="Period Close"
      subtitle="Close the month, lock its bills, carry opening balances forward. Viewing and printing stay allowed."
      actions={(
        <>
          <Badge tone={locked ? "amber" : "green"}>
            {locked ? `🔒 ${periodLabel(period)} Locked` : `${periodLabel(period)} Open`}
          </Badge>
          <Badge tone={lockMode === "off" ? "gray" : "cyan"}>
            Lock policy: {lockMode === "off" ? "Off" : lockMode === "warn" ? "Warn" : "Enforce"}
          </Badge>
          <button type="button" className={btn} onClick={load} title="Refresh (Ctrl+Alt+R)">
            <RefreshIcon className="w-4 h-4" /> Refresh
          </button>
        </>
      )}
    >
      <Tabs
        tabs={[
          { id: "close", label: "Close a Month" },
          { id: "year", label: "Year Summary" },
          { id: "history", label: "Lock History" },
        ]}
        value={tab}
        onChange={(id) => { setTab(id); setSearchParams({ tab: id, period }); }}
      />
      {loadError && (
        <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-900 p-3 text-sm">
          {loadError}
        </div>
      )}
      {lockMode === "off" && (
        <p className={muted}>
          Period lock is <strong>Off</strong> in Settings — closing still snapshots opening
          balances, but backdated changes are not blocked. Turn on Warn or Enforce in{" "}
          <Link className="underline font-semibold" to="/settings?tab=distribution">Settings → Distribution</Link>{" "}
          when the shop is ready. A busy shop is never forced.
        </p>
      )}

      {tab === "close" && (
        <>
          <div className={cardCls}>
            <div className="grid md:grid-cols-3 gap-3 items-end">
              <div>
                <label className={labelCls} htmlFor="period-close-month">Month to close</label>
                <input
                  id="period-close-month" type="month" className={inputCls}
                  value={period}
                  onChange={(e) => { setPeriod(e.target.value); setSearchParams({ tab, period: e.target.value }); }}
                />
              </div>
              <p className={muted}>
                {locked
                  ? `Closed${status?.closed_by ? ` by ${status.closed_by}` : ""}${status?.closed_at ? ` on ${String(status.closed_at).slice(0, 10)}` : ""}. Corrections go in a new-period return or credit note — history is never rewritten.`
                  : "Step 1 checklist, step 2 opening balances must match, step 3 type CLOSE with your password. Close posts nothing: no journal, no balance change."}
              </p>
              {locked && canUnlock && (
                <button type="button" className={btn} onClick={() => setUnlockOpen(true)} title="Unlock (Ctrl+Alt+U)">
                  <UnlockIcon className="w-4 h-4" /> Manager Unlock
                </button>
              )}
            </div>
          </div>

          <section className={cardCls} aria-label="Close checklist">
            <h2 className="font-semibold mb-2">1 · Checklist — {periodLabel(period, { long: true })}</h2>
            {checklist.length === 0 && <p className={muted}>No checklist returned by the server yet.</p>}
            <ul className="grid gap-2">
              {checklist.map((item) => (
                <li key={item.key || item.label} className="flex items-start gap-2 text-sm">
                  {statusIcon(item.status)}
                  <span>
                    <strong>{item.label}</strong>
                    {item.status === "carry" && <Badge tone="amber"> carries forward</Badge>}
                    {item.status === "blocked" && <Badge tone="red"> must fix first</Badge>}
                    {item.detail && <span className={`block ${muted}`}>{item.detail}</span>}
                  </span>
                </li>
              ))}
            </ul>
            <p className={`${muted} mt-2`}>
              Backup is required. Claims and recovery carry forward unchanged — closing cancels nothing.
              A stock-count difference posts as an adjustment in the new period, never backdated.
            </p>
          </section>

          <section className={cardCls} aria-label="Opening balances">
            <h2 className="font-semibold mb-2">2 · Opening balances must match closing</h2>
            <div className={tableWrap}>
              <table className="w-full">
                <thead><tr>
                  <th className={thCls}>Balance</th>
                  <th className={thCls}>Closing ({periodLabel(period)})</th>
                  <th className={thCls}>Opening (next month)</th>
                  <th className={thCls}>Match</th>
                </tr></thead>
                <tbody>
                  {balances.map((r) => {
                    const match = Math.round(num(r.closing ?? r.closing_balance) * 100)
                      === Math.round(num(r.opening ?? r.opening_balance) * 100);
                    return (
                      <tr key={r.key || r.label}>
                        <td className={tdCls}>{r.label || r.key}</td>
                        <td className={tdCls}>{formatCurrency(r.closing ?? r.closing_balance)}</td>
                        <td className={tdCls}>{formatCurrency(r.opening ?? r.opening_balance)}</td>
                        <td className={tdCls}>{match
                          ? <Badge tone="green">✓ match</Badge>
                          : <Badge tone="red">✗ mismatch</Badge>}</td>
                      </tr>
                    );
                  })}
                  {balances.length === 0 && (
                    <tr><td className={tdCls} colSpan={4}>No opening balances returned yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
            {!balancesOk && balances.length > 0 && (
              <p className="text-sm text-red-600 mt-2">
                Opening does not equal closing — close cannot finish. This is a bug to fix, not a number to adjust.
              </p>
            )}
          </section>

          {!locked && (
            <section className={cardCls} aria-label="Confirm and lock">
              <h2 className="font-semibold mb-2">3 · Confirm &amp; Lock</h2>
              <div className="grid md:grid-cols-3 gap-3 items-end">
                <div>
                  <label className={labelCls} htmlFor="period-close-confirm">Type CLOSE to confirm</label>
                  <input
                    id="period-close-confirm" className={inputCls} autoComplete="off"
                    value={confirmText} onChange={(e) => setConfirmText(e.target.value)}
                    placeholder="CLOSE"
                  />
                </div>
                <div>
                  <label className={labelCls} htmlFor="period-close-password">Your password</label>
                  <input
                    id="period-close-password" type="password" className={inputCls}
                    autoComplete="current-password"
                    value={password} onChange={(e) => setPassword(e.target.value)}
                  />
                </div>
                <button
                  type="button" className={btnPrimary} disabled={!readyToClose || busy}
                  onClick={doClose}
                >
                  <LockIcon className="w-4 h-4" /> Close &amp; Lock {periodLabel(period)}
                </button>
              </div>
              {!checklistOk && <p className="text-sm text-red-600 mt-2">Fix the red checklist items first.</p>}
              {!canClose && <p className="text-sm text-red-600 mt-2">You do not have permission to close a period.</p>}
            </section>
          )}
        </>
      )}

      {tab === "year" && (
        <section className={cardCls} aria-label="Year summary">
          <div className="grid md:grid-cols-3 gap-3 items-end mb-3">
            <div>
              <label className={labelCls} htmlFor="period-close-year">Year</label>
              <input
                id="period-close-year" type="number" className={inputCls}
                value={year} onChange={(e) => setYear(e.target.value)}
              />
            </div>
            <button type="button" className={btn} onClick={loadYear}>Load Year</button>
            <p className={muted}>
              Year close needs all 12 months closed. Data is never deleted — the old year
              stays reportable, read-only.
            </p>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            {months.map((m) => {
              const isLocked = Boolean(m.locked) || ["locked", "closed"].includes(String(m.status || "").toLowerCase());
              return (
                <button
                  key={m.period} type="button" className={`${cardCls} text-left`}
                  onClick={() => { setPeriod(m.period); setTab("close"); }}
                >
                  <p className="font-semibold">{periodLabel(m.period, { long: true })}</p>
                  <Badge tone={isLocked ? "amber" : "green"}>{isLocked ? "🔒 Locked" : "Open"}</Badge>
                  {m.closed_by && <p className={`${muted} mt-1`}>by {m.closed_by}</p>}
                </button>
              );
            })}
            {months.length === 0 && <p className={muted}>No year summary returned yet.</p>}
          </div>
          {allMonthsClosed && (
            <div className="grid md:grid-cols-3 gap-3 items-end mt-4">
              <div>
                <label className={labelCls} htmlFor="year-close-confirm">Type CLOSE to confirm year close</label>
                <input id="year-close-confirm" className={inputCls} autoComplete="off"
                  value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder="CLOSE" />
              </div>
              <div>
                <label className={labelCls} htmlFor="year-close-password">Your password</label>
                <input id="year-close-password" type="password" className={inputCls}
                  autoComplete="current-password"
                  value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
              <button
                type="button" className={btnPrimary}
                disabled={busy || confirmText.trim().toUpperCase() !== "CLOSE" || !password}
                onClick={doYearClose}
              >
                <LockIcon className="w-4 h-4" /> Close Year {year}
              </button>
            </div>
          )}
        </section>
      )}

      {tab === "history" && (
        <section className={cardCls} aria-label="Lock history">
          <h2 className="font-semibold mb-2">Close / Unlock History</h2>
          <div className={tableWrap}>
            <table className="w-full">
              <thead><tr>
                <th className={thCls}>Period</th><th className={thCls}>Action</th>
                <th className={thCls}>By</th><th className={thCls}>When</th>
                <th className={thCls}>Reason</th>
              </tr></thead>
              <tbody>
                {history.map((h, i) => (
                  <tr key={h.id || i}>
                    <td className={tdCls}>{periodLabel(h.period) || h.period}</td>
                    <td className={tdCls}>
                      <Badge tone={String(h.event || h.action).includes("unlock") ? "amber" : "cyan"}>
                        {h.event || h.action}
                      </Badge>
                    </td>
                    <td className={tdCls}>{h.by || h.user_name || "—"}</td>
                    <td className={tdCls}>{String(h.at || h.created_at || "").slice(0, 16).replace("T", " ")}</td>
                    <td className={tdCls}>{h.reason || "—"}</td>
                  </tr>
                ))}
                {history.length === 0 && (
                  <tr><td className={tdCls} colSpan={5}>No close/unlock history yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {unlockOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Manager unlock">
          <div className={`${cardCls} w-full max-w-md grid gap-3`}>
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">Unlock {periodLabel(period, { long: true })}</h2>
              <button type="button" className={btn} onClick={() => setUnlockOpen(false)} aria-label="Close unlock dialog">
                <XIcon className="w-4 h-4" />
              </button>
            </div>
            <p className={muted}>
              Manager PIN + reason required — counter staff cannot unlock. Every change
              while unlocked is recorded with before/after. Re-close runs the same checklist.
            </p>
            <div>
              <label className={labelCls} htmlFor="period-unlock-pin">Manager PIN</label>
              <input id="period-unlock-pin" type="password" inputMode="numeric" className={inputCls}
                autoComplete="off" value={unlockPin} onChange={(e) => setUnlockPin(e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="period-unlock-reason">Reason (required)</label>
              <input id="period-unlock-reason" className={inputCls}
                value={unlockReason} onChange={(e) => setUnlockReason(e.target.value)}
                placeholder="e.g. Supplier bill dated December arrived late" />
            </div>
            <div className="flex gap-2 justify-end">
              <button type="button" className={btn} onClick={() => setUnlockOpen(false)}>Cancel</button>
              <button type="button" className={btnPrimary}
                disabled={busy || !unlockPin || !unlockReason.trim()} onClick={doUnlock}>
                <UnlockIcon className="w-4 h-4" /> Unlock Period
              </button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}

// ------------------------------------------------------------------
// Principal Excel Pack
// ------------------------------------------------------------------
export function ExcelPackPage() {
  const { has } = usePermissions();
  const [companies, setCompanies] = useState([]);
  const [companyId, setCompanyId] = useState("");
  const range = monthRange(prevPeriod());
  const [from, setFrom] = useState(range.from);
  const [to, setTo] = useState(range.to);
  const [sheets, setSheets] = useState(() => defaultExcelSheets(false));
  const [preview, setPreview] = useState(null);
  const [activeSheet, setActiveSheet] = useState("summary");
  const [busy, setBusy] = useState(false);
  const [reminder, setReminder] = useState(null);

  useEffect(() => {
    let alive = true;
    axios.get("/api/distribution/companies")
      .then((r) => { if (alive) setCompanies(asList(r.data)); })
      .catch(() => {});
    axios.get("/api/settings")
      .then((r) => {
        if (!alive) return;
        // Recovery tick follows the shop default; still deliberate.
        setSheets(defaultExcelSheets(Boolean(Number(r.data?.distribution_excel_recovery_sheet_default ?? 0))));
      })
      .catch(() => {});
    axios.get(`${API}/excel-pack/reminder`)
      .then((r) => { if (alive) setReminder(r.data?.excel_reminder || null); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const toggleSheet = (key) => setSheets((s) =>
    s.includes(key) ? s.filter((x) => x !== key) : [...s, key]);

  const payload = () => ({
    company_id: companyId ? Number(companyId) : null, from, to, sheets,
  });
  const ready = Boolean(companyId) && from && to && from <= to && sheets.length > 0;

  const doPreview = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      const { data } = await axios.post(`${API}/excel-pack/preview`, payload());
      // Pack itself carries .data (per-sheet rows); never unwrap into it.
      const pack = data?.sheets ? data : (data?.data || data);
      setPreview(pack);
      const keys = Array.isArray(pack?.sheets) ? pack.sheets : Object.keys(pack?.data || {});
      if (keys.length) setActiveSheet(keys.includes("summary") ? "summary" : keys[0]);
      toast.success("Preview ready — check the totals, then download or send.");
    } catch (err) {
      toast.error(errMsg(err, "Could not build the Excel pack preview."));
    } finally { setBusy(false); }
  };

  const doDownload = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      const res = await axios.post(`${API}/excel-pack/download`, payload(),
        { responseType: "blob" });
      const href = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      const company = companies.find((c) => String(c.id) === String(companyId));
      a.href = href;
      a.download = `excel-pack-${(company?.name || "company").replace(/\s+/g, "-")}-${from}-to-${to}.xlsx`;
      a.click();
      URL.revokeObjectURL(href);
    } catch (err) {
      toast.error(errMsg(err, "Download failed."));
    } finally { setBusy(false); }
  };

  const doShare = async (channel) => {
    if (!ready || busy || !preview) return;
    setBusy(true);
    try {
      await axios.post(`${API}/excel-pack/share/${channel}`, payload());
      toast.success(channel === "email"
        ? "Excel pack emailed to the company."
        : "Excel pack sent on WhatsApp.");
    } catch (err) {
      toast.error(errMsg(err, `Could not send by ${channel}.`));
    } finally { setBusy(false); }
  };

  useCtrlAlt({ p: doPreview, d: doDownload });

  // Backend preview: {sheets:[keys], summary:{...}, data:{key:{rows,totals}}}
  const sheetData = activeSheet === "summary"
    ? {
        rows: Object.entries(preview?.summary || {})
          .filter(([k]) => k !== "definitions")
          .map(([k, v]) => ({ item: k.replace(/_/g, " "), value: v ?? "" })),
        totals: null,
      }
    : preview?.data?.[activeSheet];
  const rows = sheetData?.rows || [];
  const columns = rows.length
    ? Object.keys(rows[0]).map((key) => ({ key, label: key.replace(/_/g, " ") }))
    : [];

  return (
    <PageShell
      icon={SpreadsheetIcon}
      title="Principal Excel Pack"
      subtitle="One Excel file per company: summary, sales, stock, expiry, claims, schemes. Preview first, then send it yourself."
      actions={<Badge tone="gray">Auto-send: Off</Badge>}
    >
      {reminder?.due && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-900 p-3 text-sm" role="status">
          Monthly reminder: {reminder.message || "last month's Excel packs are due"}
        </div>
      )}
      <section className={cardCls} aria-label="Excel pack picker">
        <div className="grid md:grid-cols-3 gap-3">
          <div>
            <label className={labelCls} htmlFor="excel-pack-company">Company (principal)</label>
            <select id="excel-pack-company" className={inputCls} value={companyId}
              onChange={(e) => { setCompanyId(e.target.value); setPreview(null); }}>
              <option value="">Select company…</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="excel-pack-from">From date</label>
            <input id="excel-pack-from" type="date" className={inputCls} value={from}
              onChange={(e) => { setFrom(e.target.value); setPreview(null); }} />
          </div>
          <div>
            <label className={labelCls} htmlFor="excel-pack-to">To date</label>
            <input id="excel-pack-to" type="date" className={inputCls} value={to}
              onChange={(e) => { setTo(e.target.value); setPreview(null); }} />
          </div>
        </div>
        <fieldset className="mt-4">
          <legend className="text-sm font-medium mb-2">Sheets in this pack</legend>
          <div className="flex flex-wrap gap-3">
            {EXCEL_PACK_SHEETS.map((s) => (
              <label key={s.key} className="flex items-center gap-2 text-sm cursor-pointer">
                <input
                  type="checkbox" checked={sheets.includes(s.key)}
                  onChange={() => { toggleSheet(s.key); setPreview(null); }}
                />
                {s.label}
                {s.key === "recovery" && <Badge tone="amber">off by default</Badge>}
              </label>
            ))}
          </div>
          <p className={`${muted} mt-2`}>
            Recovery is customer-wise money detail — tick it only when you mean to share it
            with this principal. Definitions match Group Reports: Net Sale = Gross − Discount
            − Returns, bonus separate, stock value at cost.
          </p>
        </fieldset>
        <div className="flex flex-wrap gap-2 mt-4">
          <button type="button" className={btnPrimary} disabled={!ready || busy} onClick={doPreview}
            title="Preview (Ctrl+Alt+P)">
            Preview Pack
          </button>
          <button type="button" className={btn} disabled={!ready || busy} onClick={doDownload}
            title="Download .xlsx (Ctrl+Alt+D)">
            <DownloadIcon className="w-4 h-4" /> Download Excel (.xlsx)
          </button>
          <button type="button" className={btn} disabled={!preview || busy || !has("excel_pack.share")}
            onClick={() => doShare("email")} title={preview ? "Email to saved company email" : "Preview first"}>
            <MailIcon className="w-4 h-4" /> Email to Company
          </button>
          <button type="button" className={btn} disabled={!preview || busy || !has("excel_pack.share")}
            onClick={() => doShare("whatsapp")} title={preview ? "Send on WhatsApp" : "Preview first"}>
            <WhatsAppIcon className="w-4 h-4" /> WhatsApp
          </button>
        </div>
        <p className={`${muted} mt-2`}>
          Sending is manual after preview — nothing auto-sends. Every pack is recorded
          (who, company, period).
        </p>
      </section>

      {preview && (
        <section className={cardCls} aria-label="Excel pack preview">
          <h2 className="font-semibold mb-2">
            Preview — {preview.company?.name || preview.company_name || "Company"} · {from} to {to}
          </h2>
          <Tabs
            tabs={(Array.isArray(preview.sheets) ? preview.sheets : []).map((key) => ({
              id: key,
              label: EXCEL_PACK_SHEETS.find((s) => s.key === key)?.label || key,
            }))}
            value={activeSheet}
            onChange={setActiveSheet}
          />
          <div className={`${tableWrap} mt-3`}>
            <table className="w-full">
              <thead><tr>
                {columns.map((c) => (
                  <th key={c.key || c} className={thCls}>{c.label || c}</th>
                ))}
              </tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    {columns.map((c) => (
                      <td key={c.key || c} className={tdCls}>
                        {String(r[c.key || c] ?? "")}
                      </td>
                    ))}
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr><td className={tdCls} colSpan={Math.max(columns.length, 1)}>
                    No rows in this sheet for the selected period.
                  </td></tr>
                )}
                {sheetData?.totals && (
                  <tr className="font-semibold">
                    {columns.map((c, i) => (
                      <td key={c.key || c} className={tdCls}>
                        {i === 0 ? "Total" : String(sheetData.totals[c.key || c] ?? "")}
                      </td>
                    ))}
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </PageShell>
  );
}

// ------------------------------------------------------------------
// Urdu Printing
// ------------------------------------------------------------------
// Fix E-B7 (no-sample rule): the preview uses THIS shop's own
// settings (name/address/phone/licence/NTN) with blank customer and
// zero amounts — no hardcoded shop, person or product ships in the
// product. Real bills print from the normal print popup.
function urduPreviewBase(form) {
  return {
    shop: {
      name: form?.store_name || "",
      address: form?.address || "",
      phone: form?.phone_number || "",
      licence_no: form?.drug_licence_no || form?.retail_license_number || "",
      ntn: form?.ntn_no || "",
    },
    customer: { name: "", urdu_name: "", urdu_address: "", licence_no: "", ntn: "", town: "", salesman: "" },
    invoice: {
      number: "", date: todayStr(),
      items: [{ name: "", batch: "", expiry: "", qty: 0, bonus: 0, rate: 0, discount: 0, amount: 0 }],
      subtotal: 0, discount: 0, total: 0,
      previous_balance: 0, paid: 0, to_collect: 0,
    },
  };
}

export function UrduPrintingPage() {
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [previewLang, setPreviewLang] = useState("ur");

  useEffect(() => {
    let alive = true;
    axios.get("/api/settings")
      .then((r) => { if (alive) setForm(mapSettingsResponse(r.data || {})); })
      .catch(() => { if (alive) setForm(mapSettingsResponse({})); });
    return () => { alive = false; };
  }, []);

  const language = normalizePrintLanguage(form?.distribution_print_language);
  const fontScale = Number(form?.distribution_urdu_font_size) || 100;

  const save = async () => {
    if (!form || busy) return;
    setBusy(true);
    try {
      const fd = buildSettingsFormData(form, ["distribution_print_language", "distribution_urdu_font_size", "distribution_print_previous_balance"]);
      await axios.post("/api/settings", fd, { headers: { "Content-Type": "multipart/form-data" } });
      toast.success("Urdu printing settings saved.");
    } catch (err) {
      toast.error(errMsg(err, "Could not save Urdu printing settings."));
    } finally { setBusy(false); }
  };

  const preview = (kind) => {
    const base = { ...urduPreviewBase(form), language: previewLang, fontScale };
    const builders = {
      invoiceA4: () => urduInvoiceHtml({ ...base, paper: "a4" }),
      invoiceThermal: () => urduInvoiceHtml({ ...base, paper: "thermal80" }),
      recovery: () => urduRecoveryHtml({
        ...base, town: "", salesman: "", date: todayStr(),
        rows: [{ customer_name: "", town: "", phone: "", balance: 0 }],
        total_due: 0,
      }),
      ledger: () => urduLedgerHtml({
        ...base,
        rows: [{ date: todayStr(), description: "بل", number: "", debit: 0, credit: 0, balance: 0 }],
        closing_balance: 0,
      }),
      stock: () => urduStockHtml({
        ...base, date: todayStr(),
        rows: [{ name: "", company: "", qty: 0, expiry: "", value: 0 }],
        total_value: 0,
      }),
    };
    openPrintPopup({
      html: builders[kind](),
      title: `Urdu preview (your shop details, blank amounts) — ${kind}`,
      allowTemplate: false, allowLanguage: false,
    });
  };

  useCtrlAlt({ s: save });

  return (
    <PageShell
      icon={LanguageIcon}
      title="Urdu Printing"
      subtitle="Full Urdu invoice and reports, right-to-left. English digits, English product names, same totals as English."
      actions={<Badge tone="cyan">Shop default: {PRINT_LANGUAGES.find((l) => l.value === language)?.label}</Badge>}
    >
      <section className={cardCls} aria-label="Print language choice">
        <h2 className="font-semibold mb-2">Print language — three levels</h2>
        <ol className="grid gap-1 text-sm list-decimal pl-5">
          <li><strong>Shop default</strong> below (also in Settings → Printing &amp; PDF).</li>
          <li><strong>Per customer</strong> — Urdu name, Urdu address and print language on the customer form. Empty Urdu name = English name inside the Urdu bill; the bill never breaks.</li>
          <li><strong>Per print</strong> — English / اردو / Both one-tap override in the print popup, every time you print.</li>
        </ol>
        <div className="grid md:grid-cols-3 gap-3 items-end mt-4">
          <div>
            <label className={labelCls} htmlFor="urdu-shop-language">Shop default language</label>
            <select id="urdu-shop-language" className={inputCls}
              value={form?.distribution_print_language || "english"}
              disabled={!form}
              onChange={(e) => setForm((f) => ({ ...f, distribution_print_language: e.target.value }))}>
              {PRINT_LANGUAGES.map((l) => (
                <option key={l.value}
                  value={l.value === "en" ? "english" : l.value === "ur" ? "urdu" : "both"}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="urdu-font-size">Urdu font size</label>
            <select id="urdu-font-size" className={inputCls}
              value={Number(form?.distribution_urdu_font_size) || 100} disabled={!form}
              onChange={(e) => setForm((f) => ({ ...f, distribution_urdu_font_size: Number(e.target.value) }))}>
              <option value={100}>Normal (100%)</option>
              <option value={118}>Large (118%, 58mm thermal)</option>
            </select>
          </div>
          <button type="button" className={btnPrimary} disabled={!form || busy} onClick={save}
            title="Save (Ctrl+Alt+S)">
            Save Language Settings
          </button>
        </div>
        <p className={`${muted} mt-2`}>
          Numbers stay English digits (Rs 9,500) and product names stay English exactly as
          on the pack. Licence No. + NTN print per the Distribution setting; CNIC never prints.
        </p>
      </section>

      <section className={cardCls} aria-label="Urdu previews">
        <h2 className="font-semibold mb-2">Preview Urdu documents (your shop details, blank amounts)</h2>
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <span className="text-sm font-medium">Preview language:</span>
          {PRINT_LANGUAGES.map((l) => (
            <button key={l.value} type="button"
              className={previewLang === l.value ? btnPrimary : btn}
              aria-pressed={previewLang === l.value}
              onClick={() => setPreviewLang(l.value)}>
              {l.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} onClick={() => preview("invoiceA4")}>
            <PrintIcon className="w-4 h-4" /> Urdu Invoice A4
          </button>
          <button type="button" className={btn} onClick={() => preview("invoiceThermal")}>
            <PrintIcon className="w-4 h-4" /> Urdu Invoice Thermal 80mm
          </button>
          <button type="button" className={btn} onClick={() => preview("recovery")}>
            <PrintIcon className="w-4 h-4" /> Urdu Recovery Sheet
          </button>
          <button type="button" className={btn} onClick={() => preview("ledger")}>
            <PrintIcon className="w-4 h-4" /> Urdu Customer Ledger
          </button>
          <button type="button" className={btn} onClick={() => preview("stock")}>
            <PrintIcon className="w-4 h-4" /> Urdu Stock Report
          </button>
        </div>
        <p className={`${muted} mt-2`}>
          Real bills print in the chosen language from the normal print popup — totals are
          identical to English, only the template changes. Check Nastaliq on your real
          thermal printer once before relying on it at the counter.
        </p>
      </section>
    </PageShell>
  );
}

// ------------------------------------------------------------------
// Dashboard reminders (never block billing; hidden when nothing due
// or the backend has no Module 4 yet)
// ------------------------------------------------------------------
export function Module4Reminders() {
  const [data, setData] = useState(null);
  useEffect(() => {
    let alive = true;
    Promise.all([
      axios.get(`${API}/periods/reminders`).catch(() => null),
      axios.get(`${API}/periods`).catch(() => null),
    ]).then(([rem, list]) => {
      if (!alive || !rem) return;
      setData({
        ...(rem.data || {}),
        locked_periods: (list?.data?.periods || []).filter((p) => p.locked),
      });
    });
    return () => { alive = false; };
  }, []);
  if (!data) return null;
  const close = data.close_reminder;
  const pack = data.excel_reminder;
  const lockedPeriods = data.locked_periods || [];
  if (!close?.due && !pack?.due && !lockedPeriods.length) return null;
  return (
    <section aria-label="Month close and Excel pack reminders" className="grid gap-3">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        {close?.due && (
          <Link to={`/distribution/period-close?period=${close.period || prevPeriod()}`} className={cardCls}>
            <p className={muted}>Month close due</p>
            <p className="text-2xl font-semibold mt-1">{periodLabel(close.period || prevPeriod())}</p>
            <p className={`${muted} mt-1`}>
              {close.message || "Close last month and lock it"}
            </p>
          </Link>
        )}
        {pack?.due && (
          <Link to="/distribution/excel-pack" className={cardCls}>
            <p className={muted}>Principal Excel Packs due</p>
            <p className="text-2xl font-semibold mt-1">{periodLabel(pack.period || prevPeriod())}</p>
            <p className={`${muted} mt-1`}>{pack.message || "Send last month's company packs"}</p>
          </Link>
        )}
        {lockedPeriods.length > 0 && (
          <Link to="/distribution/period-close?tab=history" className={cardCls}>
            <p className={muted}>Locked periods</p>
            <p className="text-2xl font-semibold mt-1">🔒 {lockedPeriods.length}</p>
            <p className={`${muted} mt-1`}>
              {lockedPeriods.map((p) => periodLabel(p.period || p)).filter(Boolean).join(" · ")}
              {" "}· view unlock history
            </p>
          </Link>
        )}
      </div>
    </section>
  );
}

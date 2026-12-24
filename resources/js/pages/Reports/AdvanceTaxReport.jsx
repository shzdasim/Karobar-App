// resources/js/pages/Reports/AdvanceTaxReport.jsx
// Advance income tax u/s 236H report (2026-12-14):
// - Receivable: tax distributors charged us on purchases (adjustable).
// - Payable: tax we collected on wholesale sales, owed to FBR until
//   deposited. Absorbed tax is our own cost, still owed to FBR.
// - Entries ledger with CPR recording, FBR deposit (FIFO), printable
//   certificate per entry, quarterly withholding + annual paid CSV.
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconReceiptTax as ReceiptPercentIcon } from "@tabler/icons-react";
import { ATL_LABELS, normalizeAtlStatus } from "@/utils/advanceTax.js";

const fmtRs = (v) =>
  `Rs. ${Number(v || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
const fmtDate = (v) => {
  if (!v) return "—";
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v);
};
const today = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${today().slice(0, 8)}01`;

const inputClass =
  "h-9 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100";
const labelClass = "block text-xs font-bold text-gray-700 dark:text-slate-300 mb-1";

function SummaryCard({ title, value, hint, tone }) {
  // No summary yet (loading/failed) is unavailable, not Rs 0.
  const display = value === null || value === undefined ? "—" : fmtRs(value);
  const tones = {
    emerald: "bg-emerald-700 text-white",
    amber: "bg-amber-500 text-gray-900",
    slate: "bg-slate-700 text-white",
    rose: "bg-rose-700 text-white",
  };
  return (
    <div className="rounded-2xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
      <span className={`inline-block px-2 py-0.5 rounded-md text-[11px] font-bold ${tones[tone] || tones.slate}`}>
        {title}
      </span>
      <p className="mt-2 text-xl font-black font-mono text-gray-900 dark:text-slate-100">
        {display}
      </p>
      <p className="mt-1 text-[11px] leading-snug text-gray-500 dark:text-slate-400">{hint}</p>
    </div>
  );
}

export default function AdvanceTaxReport() {
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [summary, setSummary] = useState(null);
  const [entries, setEntries] = useState([]);
  const [deposits, setDeposits] = useState([]);
  const [loading, setLoading] = useState(true);
  const [cprDraft, setCprDraft] = useState({});
  const [depositForm, setDepositForm] = useState({
    amount: "", date: today(), challan_no: "", cpr_no: "", notes: "",
  });
  const [saving, setSaving] = useState(false);
  const [year, setYear] = useState(new Date().getFullYear());
  const [annual, setAnnual] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [s, e, d, a] = await Promise.all([
        axios.get("/api/advance-tax/summary", { params: { from, to } }),
        axios.get("/api/advance-tax/entries", { params: { from, to } }),
        axios.get("/api/advance-tax/deposits"),
        axios.get("/api/advance-tax/annual", { params: { year } }),
      ]);
      setAnnual(a.data || null);
      setSummary(s.data || null);
      setEntries(Array.isArray(e.data?.data) ? e.data.data : []);
      setDeposits(Array.isArray(d.data?.data) ? d.data.data : []);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to load advance tax report");
    } finally {
      setLoading(false);
    }
  }, [from, to, year]);

  useEffect(() => { load(); }, [load]);

  const saveCpr = async (entry) => {
    const cpr = (cprDraft[entry.id] ?? entry.cpr_no ?? "").trim();
    try {
      await axios.put(`/api/advance-tax/entries/${entry.id}/cpr`, { cpr_no: cpr || null });
      toast.success("CPR saved");
      load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to save CPR");
    }
  };

  const submitDeposit = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await axios.post("/api/advance-tax/deposits", {
        amount: Number(depositForm.amount),
        date: depositForm.date,
        challan_no: depositForm.challan_no || null,
        cpr_no: depositForm.cpr_no || null,
        notes: depositForm.notes || null,
      });
      toast.success("FBR deposit recorded");
      setDepositForm({ amount: "", date: today(), challan_no: "", cpr_no: "", notes: "" });
      load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to record deposit");
    } finally {
      setSaving(false);
    }
  };

  const downloadCsv = async (kind) => {
    try {
      const res = await axios.get("/api/advance-tax/export", {
        params: { kind, from, to, year },
        responseType: "blob",
      });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = kind === "quarterly"
        ? `advance-tax-236h-quarterly-${from}-${to}.csv`
        : kind === "annual"
          ? `advance-tax-236h-annual-${year}.csv`
          : kind === "annual-pdf"
            ? `advance-tax-236h-annual-${year}.pdf`
            : `advance-tax-236h-annual-paid-${from}-${to}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Export failed");
    }
  };

  const openCertificate = async (entry) => {
    try {
      const res = await axios.get(`/api/advance-tax/certificate/${entry.id}`, {
        responseType: "text",
      });
      const url = URL.createObjectURL(new Blob([res.data], { type: "text/html" }));
      window.open(url, "_blank");
    } catch (err) {
      toast.error(err?.response?.data?.message || "Certificate failed");
    }
  };

  const totals = summary?.totals || summary || {};

  return (
    <div className="space-y-4" data-advance-tax-report>
      <div className="rounded-2xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
        <div className="flex items-start gap-2.5">
          <span className="p-2 rounded-xl bg-emerald-700 text-white shrink-0">
            <ReceiptPercentIcon className="w-5 h-5" />
          </span>
          <div>
            <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
              Advance tax u/s 236H
            </h3>
            <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
              Tax charged to us on purchases is a receivable (adjustable in
              the annual return). Tax collected on wholesale sales is owed
              to FBR until deposited — it is not our income. Retail sales
              never carry it.
            </p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div>
            <label className={labelClass} htmlFor="adv-from">From</label>
            <input id="adv-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="adv-to">To</label>
            <input id="adv-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} className={inputClass} />
          </div>
          <button type="button" onClick={load} disabled={loading}
            className="h-9 px-4 rounded-lg bg-emerald-700 text-white text-sm font-bold disabled:opacity-50">
            {loading ? "Loading…" : "Load"}
          </button>
          <button type="button" onClick={() => downloadCsv("quarterly")}
            className="h-9 px-4 rounded-lg border border-gray-300 dark:border-slate-600 text-sm font-bold text-gray-800 dark:text-slate-100">
            Quarterly withholding CSV
          </button>
          <button type="button" onClick={() => downloadCsv("annual-paid")}
            className="h-9 px-4 rounded-lg border border-gray-300 dark:border-slate-600 text-sm font-bold text-gray-800 dark:text-slate-100">
            Annual tax-paid CSV
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <SummaryCard title="Receivable (paid on purchases)" tone="emerald"
          value={totals.receivable_balance ?? totals.paid_total}
          hint="Charged by distributors; claim adjustment/refund in the annual return with CPRs." />
        <SummaryCard title="Payable to FBR (collected)" tone="amber"
          value={totals.payable_balance}
          hint="Collected on wholesale sales and not yet deposited. Deposit with challan, then record it below." />
        <SummaryCard title="Deposited with FBR" tone="slate"
          value={totals.deposited_total}
          hint="Collected tax already deposited in this period." />
        <SummaryCard title="Absorbed by us" tone="rose"
          value={totals.absorbed_total}
          hint="Wholesale tax we bore ourselves — a margin cost; customer still gets the credit." />
      </div>

      <div className="rounded-2xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4" data-advance-tax-annual>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
              Year-end tax report
            </h3>
            <p className="text-[11px] leading-snug text-gray-500 dark:text-slate-400">
              Whole calendar year: paid (receivable), collected, absorbed,
              deposited, closing balances — by month, supplier and customer.
            </p>
          </div>
          <div>
            <label className={labelClass} htmlFor="adv-year">Year</label>
            <input id="adv-year" type="number" min="2000" max="2100" value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              className={`${inputClass} w-28`} />
          </div>
          <button type="button" onClick={() => downloadCsv("annual")}
            className="h-9 px-4 rounded-lg bg-emerald-700 text-white text-sm font-bold">
            Annual CSV
          </button>
          <button type="button" onClick={() => downloadCsv("annual-pdf")}
            className="h-9 px-4 rounded-lg border border-emerald-700 text-emerald-800 dark:text-emerald-300 text-sm font-bold">
            Annual PDF
          </button>
        </div>
        {annual && (
          <>
            <div className="mt-3 grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              {[
                ["Paid on purchases", annual.paid_total],
                ["Collected on wholesale", annual.collected_total],
                ["Absorbed by us", annual.absorbed_total],
                ["Deposited in year", annual.deposits_made_total],
                ["Closing receivable", annual.receivable_balance],
                ["Closing payable to FBR", annual.payable_balance],
              ].map(([label, value]) => (
                <div key={label} className="rounded-xl bg-gray-50 dark:bg-slate-800 p-3">
                  <p className="font-bold text-gray-600 dark:text-slate-300">{label}</p>
                  <p className="mt-1 font-mono font-black text-gray-900 dark:text-slate-100">{fmtRs(value)}</p>
                </div>
              ))}
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="index-table w-full text-xs">
                <thead>
                  <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-800">
                    <th className="py-1.5 pr-3 font-semibold">Month</th>
                    <th className="py-1.5 pr-3 font-semibold text-right">Paid</th>
                    <th className="py-1.5 pr-3 font-semibold text-right">Collected</th>
                    <th className="py-1.5 pr-3 font-semibold text-right">Absorbed</th>
                    <th className="py-1.5 font-semibold text-right">Deposited</th>
                  </tr>
                </thead>
                <tbody>
                  {(annual.by_month || []).map((m) => (
                    <tr key={m.month} className="border-b border-gray-100 dark:border-slate-800 text-gray-700 dark:text-slate-300">
                      <td className="py-1.5 pr-3 font-semibold">{m.month}</td>
                      <td className="py-1.5 pr-3 text-right font-mono">{fmtRs(m.paid)}</td>
                      <td className="py-1.5 pr-3 text-right font-mono">{fmtRs(m.collected)}</td>
                      <td className="py-1.5 pr-3 text-right font-mono">{fmtRs(m.absorbed)}</td>
                      <td className="py-1.5 text-right font-mono">{fmtRs(m.deposited)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3 grid grid-cols-1 lg:grid-cols-2 gap-4">
              {[["By supplier (paid)", annual.by_supplier], ["By customer (collected)", annual.by_customer]].map(([title, rows]) => (
                <div key={title} className="overflow-x-auto">
                  <h4 className="text-xs font-bold text-gray-900 dark:text-slate-100 mb-1">{title}</h4>
                  <table className="index-table w-full text-xs">
                    <tbody>
                      {(rows || []).map((p) => (
                        <tr key={`${p.party_id}-${p.party_name}`} className="border-b border-gray-100 dark:border-slate-800 text-gray-700 dark:text-slate-300">
                          <td className="py-1.5 pr-3 font-semibold">{p.party_name || "—"}</td>
                          <td className="py-1.5 pr-3 text-right font-mono">{fmtRs(p.base_total)}</td>
                          <td className="py-1.5 text-right font-mono font-bold">{fmtRs(p.amount_total)}</td>
                        </tr>
                      ))}
                      {(!rows || rows.length === 0) && (
                        <tr><td className="py-1.5 text-gray-500 dark:text-slate-400">No entries this year.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      <div className="rounded-2xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
        <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100 mb-2">
          Record FBR deposit
        </h3>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className={labelClass} htmlFor="dep-amount">Amount (Rs.)</label>
            <input id="dep-amount" type="number" inputMode="decimal" min="0" step="0.01"
              value={depositForm.amount}
              onChange={(e) => setDepositForm((s) => ({ ...s, amount: e.target.value }))}
              className={`${inputClass} w-36`} />
          </div>
          <div>
            <label className={labelClass} htmlFor="dep-date">Deposit date</label>
            <input id="dep-date" type="date" value={depositForm.date}
              onChange={(e) => setDepositForm((s) => ({ ...s, date: e.target.value }))}
              className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="dep-challan">Challan No</label>
            <input id="dep-challan" type="text" value={depositForm.challan_no}
              onChange={(e) => setDepositForm((s) => ({ ...s, challan_no: e.target.value }))}
              className={`${inputClass} w-40`} />
          </div>
          <div>
            <label className={labelClass} htmlFor="dep-cpr">CPR No</label>
            <input id="dep-cpr" type="text" value={depositForm.cpr_no}
              onChange={(e) => setDepositForm((s) => ({ ...s, cpr_no: e.target.value }))}
              className={`${inputClass} w-40`} />
          </div>
          <button type="button" onClick={submitDeposit} disabled={saving}
            className="h-9 px-4 rounded-lg bg-emerald-700 text-white text-sm font-bold disabled:opacity-50">
            {saving ? "Saving…" : "Record deposit"}
          </button>
        </div>
        <p className="mt-2 text-[11px] leading-snug text-gray-500 dark:text-slate-400">
          Deposit is allocated oldest-first across collected entries and
          paid out of Cash in Hand. Over-depositing beyond the payable
          balance is refused.
        </p>
        {deposits.length > 0 && (
          <div className="mt-3 overflow-x-auto">
            <table className="index-table w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-800">
                  <th className="py-1.5 pr-3 font-semibold">Date</th>
                  <th className="py-1.5 pr-3 font-semibold text-right">Amount</th>
                  <th className="py-1.5 pr-3 font-semibold">Challan</th>
                  <th className="py-1.5 font-semibold">CPR</th>
                </tr>
              </thead>
              <tbody>
                {deposits.map((d) => (
                  <tr key={d.id} className="border-b border-gray-100 dark:border-slate-800 text-gray-700 dark:text-slate-300">
                    <td className="py-1.5 pr-3 whitespace-nowrap">{fmtDate(d.date || d.deposit_date)}</td>
                    <td className="py-1.5 pr-3 text-right font-mono font-bold">{fmtRs(d.amount)}</td>
                    <td className="py-1.5 pr-3">{d.challan_no || "—"}</td>
                    <td className="py-1.5">{d.cpr_no || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
        <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100 mb-2">
          Advance tax ledger
        </h3>
        {entries.length === 0 ? (
          <p className="text-xs text-gray-500 dark:text-slate-400">
            No advance-tax entries in this period. Enable it in Settings →
            Tax &amp; FBR, then wholesale sales and purchases will appear here.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="index-table w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-800">
                  <th className="py-1.5 pr-3 font-semibold">Date</th>
                  <th className="py-1.5 pr-3 font-semibold">Direction</th>
                  <th className="py-1.5 pr-3 font-semibold">Party</th>
                  <th className="py-1.5 pr-3 font-semibold">Invoice</th>
                  <th className="py-1.5 pr-3 font-semibold text-right">Base</th>
                  <th className="py-1.5 pr-3 font-semibold text-right">Rate</th>
                  <th className="py-1.5 pr-3 font-semibold text-right">Amount</th>
                  <th className="py-1.5 pr-3 font-semibold">Status</th>
                  <th className="py-1.5 pr-3 font-semibold">CPR No</th>
                  <th className="py-1.5 font-semibold">Certificate</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id} className="border-b border-gray-100 dark:border-slate-800 text-gray-700 dark:text-slate-300">
                    <td className="py-1.5 pr-3 whitespace-nowrap">{fmtDate(e.entry_date)}</td>
                    <td className="py-1.5 pr-3">
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        e.direction === "paid"
                          ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
                          : "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
                      }`}>
                        {e.direction === "paid" ? "Paid (receivable)" : `Collected${e.mode === "absorb" ? " (absorbed)" : ""}`}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3 font-semibold">
                      {e.party_name || "—"}
                      {e.atl_status ? (
                        <span className="block text-[10px] font-semibold text-gray-500 dark:text-slate-400">
                          {ATL_LABELS[normalizeAtlStatus(e.atl_status)]}
                          {e.party_tax_number ? ` · ${e.party_tax_number}` : ""}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">{e.invoice_number || "—"}</td>
                    <td className="py-1.5 pr-3 text-right font-mono">{fmtRs(e.base_amount)}</td>
                    <td className="py-1.5 pr-3 text-right font-mono">{e.rate ?? "—"}%</td>
                    <td className="py-1.5 pr-3 text-right font-mono font-bold">{fmtRs(e.amount)}</td>
                    <td className="py-1.5 pr-3 capitalize">{String(e.status || "pending").replace(/_/g, " ")}</td>
                    <td className="py-1.5 pr-3">
                      <span className="flex items-center gap-1">
                        <input
                          type="text"
                          aria-label={`CPR number for entry ${e.id}`}
                          value={cprDraft[e.id] ?? e.cpr_no ?? ""}
                          onChange={(ev) => setCprDraft((s) => ({ ...s, [e.id]: ev.target.value }))}
                          className="h-7 w-28 border rounded-md px-1.5 text-xs bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100"
                        />
                        <button type="button" onClick={() => saveCpr(e)}
                          className="h-7 px-2 rounded-md bg-slate-700 text-white text-[11px] font-bold">
                          Save
                        </button>
                      </span>
                    </td>
                    <td className="py-1.5">
                      <button type="button" onClick={() => openCertificate(e)}
                        className="h-7 px-2 rounded-md border border-emerald-700 text-emerald-800 dark:text-emerald-300 text-[11px] font-bold">
                        Certificate
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// resources/js/pages/Reports/ZakatReport.jsx
// Zakat snapshot (2026-12-14): capture live figures on the zakat date
// (stock by basis with expired excluded, cash/bank per account,
// receivables, supplier payables, manual loans, advance-tax receivable
// on toggle), review the draft, finalise it immutable, track payments
// against it, print/PDF the statement and compare years. Method choices
// come from Settings -> Tax & FBR and are frozen into each snapshot.
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconScale as ScaleIcon } from "@tabler/icons-react";
import {
  VALUATION_BASES, NISAB_BASES, LIABILITIES_MODES, ANNIVERSARY_TYPES,
} from "@/utils/zakat.js";

const fmtRs = (v) => `Rs. ${Number(v || 0).toLocaleString(undefined, {
  minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtDate = (v) => {
  if (!v) return "—";
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v);
};
const today = () => new Date().toISOString().slice(0, 10);
const inputClass = "h-9 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100";
const labelClass = "block text-xs font-bold text-gray-700 dark:text-slate-300 mb-1";
const btnPrimary = "px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-50";
const btnGhost = "px-3 py-2 rounded-xl text-xs font-bold border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 disabled:opacity-50";
const cardClass = "rounded-2xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4";

function SummaryCard({ title, value, hint, tone }) {
  const tones = {
    emerald: "bg-emerald-700 text-white", amber: "bg-amber-500 text-gray-900",
    slate: "bg-slate-700 text-white", rose: "bg-rose-700 text-white",
  };
  return (
    <div className={cardClass}>
      <span className={`inline-block px-2 py-0.5 rounded-md text-[11px] font-bold ${tones[tone] || tones.slate}`}>
        {title}
      </span>
      <p className="mt-2 text-xl font-black font-mono text-gray-900 dark:text-slate-100">{value}</p>
      <p className="mt-1 text-[11px] leading-snug text-gray-500 dark:text-slate-400">{hint}</p>
    </div>
  );
}

function LinesTable({ title, lines, countedLabel }) {
  if (!lines.length) return null;
  return (
    <div>
      <h4 className="text-sm font-bold text-gray-900 dark:text-slate-100 mb-2">{title}</h4>
      <div className="overflow-x-auto">
        <table className="index-table w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
              <th className="py-1.5 pr-2">Item</th>
              <th className="py-1.5 pr-2 text-right">Amount</th>
              <th className="py-1.5 text-right">{countedLabel}</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id ?? `${l.line_type}-${l.label}`}
                className="border-b border-gray-100 dark:border-slate-800 text-gray-800 dark:text-slate-200">
                <td className="py-1.5 pr-2">{l.label}{l.due_date ? ` (due ${fmtDate(l.due_date)})` : ""}</td>
                <td className="py-1.5 pr-2 text-right font-mono">{fmtRs(l.amount)}</td>
                <td className="py-1.5 text-right font-mono font-bold">{fmtRs(l.included_amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function ZakatReport() {
  const [enabled, setEnabled] = useState(false);
  const [snapshots, setSnapshots] = useState([]);
  const [history, setHistory] = useState([]);
  const [selected, setSelected] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [captureDate, setCaptureDate] = useState(today());
  const [manual, setManual] = useState([]);
  const [draftForm, setDraftForm] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [payForm, setPayForm] = useState({
    amount: "", payment_date: today(), recipient: "", method: "cash",
    reference: "", account_id: "",
  });

  const load = useCallback(async (selectId) => {
    setLoading(true);
    try {
      const [list, hist, accs] = await Promise.all([
        axios.get("/api/zakat/snapshots"),
        axios.get("/api/zakat/history"),
        // Account picker for bank/bank_deducted/other payments; a
        // failure here must not block the snapshot itself.
        axios.get("/api/accounts?active_only=1").catch(() => null),
      ]);
      setAccounts(Array.isArray(accs?.data?.accounts) ? accs.data.accounts : []);
      setEnabled(Boolean(list.data?.enabled));
      const rows = Array.isArray(list.data?.data) ? list.data.data : [];
      setSnapshots(rows);
      setHistory(Array.isArray(hist.data?.data) ? hist.data.data : []);
      const target = selectId || rows[0]?.id;
      if (target) {
        const { data } = await axios.get(`/api/zakat/snapshots/${target}`);
        setSelected(data.data);
      } else {
        setSelected(null);
      }
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to load zakat snapshots");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!selected) { setManual([]); setDraftForm(null); return; }
    setManual(selected.lines
      .filter((l) => l.line_type === "manual_liability")
      .map((l) => ({ label: l.label, amount: l.amount, due_date: l.due_date || "" })));
    setDraftForm({
      valuation_basis: selected.valuation_basis,
      nisab_basis: selected.nisab_basis,
      silver_price_per_tola: selected.silver_price_per_tola,
      gold_price_per_tola: selected.gold_price_per_tola,
      doubtful_percent: selected.doubtful_percent,
      liabilities_mode: selected.liabilities_mode,
      include_advance_tax: selected.include_advance_tax,
      anniversary_type: selected.anniversary_type,
    });
  }, [selected]);

  const act = async (fn, success) => {
    setSaving(true);
    try {
      const out = await fn();
      if (success) toast.success(success);
      return out;
    } catch (err) {
      toast.error(err?.response?.data?.message || "Something went wrong");
      return null;
    } finally {
      setSaving(false);
    }
  };

  const capture = () => act(async () => {
    const { data } = await axios.post("/api/zakat/snapshots", { snapshot_date: captureDate });
    await load(data.data.id);
  }, "Snapshot draft captured from live figures");

  const saveDraft = () => act(async () => {
    const { data } = await axios.put(`/api/zakat/snapshots/${selected.id}`, {
      ...draftForm,
      manual_liabilities: manual
        .filter((m) => String(m.label).trim())
        .map((m) => ({ label: m.label, amount: Number(m.amount) || 0, due_date: m.due_date || null })),
    });
    await load(data.data.id);
  }, "Draft updated");

  const finalise = () => act(async () => {
    const { data } = await axios.post(`/api/zakat/snapshots/${selected.id}/finalise`);
    await load(data.data.id);
  }, "Snapshot finalised — it is now immutable");

  const revision = () => act(async () => {
    const { data } = await axios.post(`/api/zakat/snapshots/${selected.id}/revision`);
    await load(data.data.id);
  }, "Revision draft created");

  const deleteDraft = () => act(async () => {
    await axios.delete(`/api/zakat/snapshots/${selected.id}`);
    await load();
  }, "Draft deleted");

  // bank / bank_deducted must name the bank account they move (the
  // server 422s unnamed); other may name any account or record only.
  // Cash always moves Cash in Hand and advance moves nothing, so a
  // stale account_id is never sent for those.
  const needsAccount = ["bank", "bank_deducted", "other"].includes(payForm.method);
  const accountOptions = accounts
    .filter((a) => a.is_active
      && (payForm.method === "other" || a.type === "bank"))
    .sort((a, b) => Number(!!b.is_default) - Number(!!a.is_default)
      || String(a.name).localeCompare(String(b.name)));
  const accountName = (id) => accounts.find((a) => Number(a.id) === Number(id))?.name || null;
  const changePayMethod = (method) => {
    // Pre-select the default (else first) bank so the account that
    // will be charged is visible before recording; other starts
    // unselected (record-only) unless the user picks an account.
    let accountId = "";
    if (method === "bank" || method === "bank_deducted") {
      const banks = accounts
        .filter((a) => a.is_active && a.type === "bank")
        .sort((a, b) => Number(!!b.is_default) - Number(!!a.is_default)
          || String(a.name).localeCompare(String(b.name)));
      accountId = banks[0] ? String(banks[0].id) : "";
    }
    setPayForm({ ...payForm, method, account_id: accountId });
  };

  const addPayment = () => {
    if ((payForm.method === "bank" || payForm.method === "bank_deducted")
      && !payForm.account_id) {
      toast.error("Select the bank account this zakat payment is paid from");
      return;
    }
    return act(async () => {
      await axios.post(`/api/zakat/snapshots/${selected.id}/payments`, {
        amount: Number(payForm.amount) || 0,
        payment_date: payForm.payment_date,
        recipient: payForm.recipient || null,
        method: payForm.method,
        reference: payForm.reference || null,
        account_id: needsAccount && payForm.account_id
          ? Number(payForm.account_id) : null,
      });
      setPayForm({
        amount: "", payment_date: today(), recipient: "", method: "cash",
        reference: "", account_id: "",
      });
      await load(selected.id);
    }, "Zakat payment recorded");
  };

  const deletePayment = (pid) => act(async () => {
    await axios.delete(`/api/zakat/snapshots/${selected.id}/payments/${pid}`);
    await load(selected.id);
  }, "Payment deleted");

  const openStatement = async (pdf) => {
    try {
      const resp = await axios.get(
        `/api/zakat/snapshots/${selected.id}/statement${pdf ? ".pdf" : ""}`,
        { responseType: "blob" });
      const url = URL.createObjectURL(resp.data);
      window.open(url, "_blank");
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err) {
      toast.error("Could not open the statement");
    }
  };

  if (loading && !snapshots.length) {
    return <div className="p-6 text-sm text-slate-500">Loading zakat…</div>;
  }

  const s = selected;
  const isDraft = s?.status === "draft";

  return (
    <div className="space-y-4" data-zakat-report>
      <div className={`${cardClass} flex flex-wrap items-end gap-3`}>
        <div className="flex items-start gap-2.5 min-w-0 flex-1">
          <span className="p-2 rounded-xl bg-emerald-700 text-white shrink-0">
            <ScaleIcon className="w-5 h-5" />
          </span>
          <div>
            <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">Zakat snapshot</h3>
            <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
              Capture the shop&apos;s zakatable wealth on your zakat date, finalise
              it as the frozen record for the year, then track payments against it.
              Method choices live in Settings → Tax &amp; FBR.
            </p>
            {!enabled && (
              <p className="mt-1 text-xs font-bold text-amber-600 dark:text-amber-400">
                Zakat is switched off in Settings → Tax &amp; FBR — past snapshots
                stay readable, new captures need it on.
              </p>
            )}
          </div>
        </div>
        <div>
          <label className={labelClass} htmlFor="zakat-capture-date">Snapshot date</label>
          <input id="zakat-capture-date" type="date" value={captureDate}
            onChange={(e) => setCaptureDate(e.target.value)} className={inputClass} />
        </div>
        <button type="button" className={btnPrimary} disabled={saving || !enabled} onClick={capture}>
          Capture snapshot
        </button>
      </div>

      {snapshots.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {snapshots.map((row) => (
            <button key={row.id} type="button" onClick={() => load(row.id)}
              className={s?.id === row.id ? btnPrimary : btnGhost}>
              {fmtDate(row.snapshot_date)} · {row.status}
              {row.revision_number > 1 ? ` · rev ${row.revision_number}` : ""}
              {" · "}{fmtRs(row.zakat_due)}
            </button>
          ))}
        </div>
      )}

      {s && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <SummaryCard title="Zakatable base" tone="slate" value={fmtRs(s.zakatable_base)}
              hint={`Assets counted ${fmtRs(s.assets_total)} minus liabilities deducted ${fmtRs(s.liabilities_deducted)}`} />
            <SummaryCard title={`Nisab (${s.nisab_basis})`} tone={s.nisab_met ? "emerald" : "amber"}
              value={fmtRs(s.nisab_amount)}
              hint={s.nisab_met ? "Nisab reached — zakat is due" : "Below nisab — no zakat due"} />
            <SummaryCard title={`Zakat due @ ${s.rate_percent}%`} tone="emerald"
              value={fmtRs(s.zakat_due)}
              hint={`${s.status}${s.finalised_at ? ` · finalised ${fmtDate(s.finalised_at)}` : ""}`} />
            <SummaryCard title="Remaining to pay" tone={s.remaining > 0 ? "rose" : "emerald"}
              value={fmtRs(s.remaining)}
              hint={`Paid ${fmtRs(s.paid_total)} in ${s.payment_count} payment(s)${s.overpaid > 0 ? ` · overpaid ${fmtRs(s.overpaid)}` : ""}`} />
          </div>

          <div className={`${cardClass} space-y-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-bold text-gray-900 dark:text-slate-100">
                {s.title} — {fmtDate(s.snapshot_date)} ({s.status})
              </h4>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={btnGhost} onClick={() => openStatement(false)}>
                  Print statement
                </button>
                <button type="button" className={btnGhost} onClick={() => openStatement(true)}>
                  PDF statement
                </button>
                {isDraft && (
                  <>
                    <button type="button" className={btnGhost} disabled={saving} onClick={deleteDraft}>
                      Delete draft
                    </button>
                    <button type="button" className={btnPrimary} disabled={saving} onClick={finalise}>
                      Finalise (immutable)
                    </button>
                  </>
                )}
                {!isDraft && (
                  <button type="button" className={btnGhost} disabled={saving} onClick={revision}>
                    Create revision
                  </button>
                )}
              </div>
            </div>
            <p className="text-xs leading-snug text-gray-500 dark:text-slate-400">
              Stock at {s.valuation_basis} value {fmtRs(s.stock_value)} (retail {fmtRs(s.stock_retail_value)},
              wholesale {fmtRs(s.stock_wholesale_value)}, cost {fmtRs(s.stock_cost_value)};
              expired excluded {fmtRs(s.expired_stock_value)}). Receivables {fmtRs(s.receivables_total)}
              {" "}with {s.doubtful_percent}% doubtful → counted {fmtRs(s.receivables_included)}.
              Advance tax receivable {fmtRs(s.advance_tax_receivable)}
              {s.include_advance_tax ? " (included)" : " (not included)"}.
            </p>
            <LinesTable title="Assets" countedLabel="Counted"
              lines={s.lines.filter((l) => ["stock", "cash_bank", "receivable", "advance_tax"].includes(l.line_type))} />
            <LinesTable title="Liabilities" countedLabel="Deducted"
              lines={s.lines.filter((l) => ["supplier_payable", "manual_liability"].includes(l.line_type))} />
          </div>

          {isDraft && draftForm && (
            <div className={`${cardClass} space-y-4`}>
              <h4 className="text-sm font-bold text-gray-900 dark:text-slate-100">
                Draft method &amp; manual liabilities
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className={labelClass} htmlFor="zakat-draft-valuation">Stock valuation</label>
                  <select id="zakat-draft-valuation" className={`${inputClass} w-full`}
                    value={draftForm.valuation_basis}
                    onChange={(e) => setDraftForm({ ...draftForm, valuation_basis: e.target.value })}>
                    {VALUATION_BASES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
                <div>
                  <label className={labelClass} htmlFor="zakat-draft-nisab">Nisab basis</label>
                  <select id="zakat-draft-nisab" className={`${inputClass} w-full`}
                    value={draftForm.nisab_basis}
                    onChange={(e) => setDraftForm({ ...draftForm, nisab_basis: e.target.value })}>
                    {NISAB_BASES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
                <div>
                  <label className={labelClass} htmlFor="zakat-draft-liabilities">Liabilities</label>
                  <select id="zakat-draft-liabilities" className={`${inputClass} w-full`}
                    value={draftForm.liabilities_mode}
                    onChange={(e) => setDraftForm({ ...draftForm, liabilities_mode: e.target.value })}>
                    {LIABILITIES_MODES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
                <div>
                  <label className={labelClass} htmlFor="zakat-draft-silver">Silver Rs./tola</label>
                  <input id="zakat-draft-silver" type="number" min="0" step="0.01"
                    className={`${inputClass} w-full`} value={draftForm.silver_price_per_tola}
                    onChange={(e) => setDraftForm({ ...draftForm, silver_price_per_tola: e.target.value })} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="zakat-draft-gold">Gold Rs./tola</label>
                  <input id="zakat-draft-gold" type="number" min="0" step="0.01"
                    className={`${inputClass} w-full`} value={draftForm.gold_price_per_tola}
                    onChange={(e) => setDraftForm({ ...draftForm, gold_price_per_tola: e.target.value })} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="zakat-draft-doubtful">Doubtful receivables %</label>
                  <input id="zakat-draft-doubtful" type="number" min="0" max="100" step="0.01"
                    className={`${inputClass} w-full`} value={draftForm.doubtful_percent}
                    onChange={(e) => setDraftForm({ ...draftForm, doubtful_percent: e.target.value })} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="zakat-draft-anniversary">Anniversary</label>
                  <select id="zakat-draft-anniversary" className={`${inputClass} w-full`}
                    value={draftForm.anniversary_type}
                    onChange={(e) => setDraftForm({ ...draftForm, anniversary_type: e.target.value })}>
                    {ANNIVERSARY_TYPES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
                <label className="flex items-center gap-2 text-sm font-semibold text-gray-700 dark:text-slate-200 pt-6">
                  <input type="checkbox" checked={Boolean(draftForm.include_advance_tax)}
                    onChange={(e) => setDraftForm({ ...draftForm, include_advance_tax: e.target.checked })} />
                  Include advance tax receivable
                </label>
              </div>

              <div>
                <h5 className="text-xs font-bold text-gray-700 dark:text-slate-300 mb-2">
                  Loans / manual liabilities
                </h5>
                <div className="space-y-2">
                  {manual.map((m, i) => (
                    <div key={i} className="flex flex-wrap gap-2">
                      <input aria-label="Liability label" placeholder="e.g. Bank loan"
                        className={`${inputClass} flex-1 min-w-[160px]`} value={m.label}
                        onChange={(e) => setManual(manual.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
                      <input aria-label="Liability amount" type="number" min="0" step="0.01"
                        placeholder="Amount" className={`${inputClass} w-36`} value={m.amount}
                        onChange={(e) => setManual(manual.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} />
                      <input aria-label="Liability due date" type="date"
                        className={inputClass} value={m.due_date || ""}
                        onChange={(e) => setManual(manual.map((x, j) => (j === i ? { ...x, due_date: e.target.value } : x)))} />
                      <button type="button" className={btnGhost}
                        onClick={() => setManual(manual.filter((_, j) => j !== i))}>
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
                <button type="button" className={`${btnGhost} mt-2`}
                  onClick={() => setManual([...manual, { label: "", amount: "", due_date: "" }])}>
                  Add liability
                </button>
              </div>
              <button type="button" className={btnPrimary} disabled={saving} onClick={saveDraft}>
                Save draft &amp; recalculate
              </button>
            </div>
          )}

          {!isDraft && (
            <div className={`${cardClass} space-y-4`}>
              <h4 className="text-sm font-bold text-gray-900 dark:text-slate-100">Payments</h4>
              {s.payments.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="index-table w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                        <th className="py-1.5 pr-2">Date</th><th className="py-1.5 pr-2">Recipient</th>
                        <th className="py-1.5 pr-2">Method</th><th className="py-1.5 pr-2 text-right">Amount</th>
                        <th className="py-1.5" />
                      </tr>
                    </thead>
                    <tbody>
                      {s.payments.map((p) => (
                        <tr key={p.id} className="border-b border-gray-100 dark:border-slate-800 text-gray-800 dark:text-slate-200">
                          <td className="py-1.5 pr-2">{fmtDate(p.payment_date)}</td>
                          <td className="py-1.5 pr-2">{p.recipient || "—"}</td>
                          <td className="py-1.5 pr-2">{p.method}
                            {p.account_id && accountName(p.account_id)
                              ? <span className="block text-[11px] text-gray-500 dark:text-slate-400">{accountName(p.account_id)}</span>
                              : null}
                          </td>
                          <td className="py-1.5 pr-2 text-right font-mono">{fmtRs(p.amount)}</td>
                          <td className="py-1.5 text-right">
                            <button type="button" className={btnGhost} disabled={saving}
                              onClick={() => deletePayment(p.id)}>Delete</button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="flex flex-wrap items-end gap-2">
                <div>
                  <label className={labelClass} htmlFor="zakat-pay-amount">Amount</label>
                  <input id="zakat-pay-amount" type="number" min="0" step="0.01" max={s.remaining}
                    className={`${inputClass} w-36`} value={payForm.amount}
                    onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="zakat-pay-date">Date</label>
                  <input id="zakat-pay-date" type="date" className={inputClass}
                    value={payForm.payment_date}
                    onChange={(e) => setPayForm({ ...payForm, payment_date: e.target.value })} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="zakat-pay-recipient">Recipient</label>
                  <input id="zakat-pay-recipient" type="text" className={`${inputClass} w-48`}
                    value={payForm.recipient}
                    onChange={(e) => setPayForm({ ...payForm, recipient: e.target.value })} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="zakat-pay-method">Method</label>
                  <select id="zakat-pay-method" className={inputClass} value={payForm.method}
                    onChange={(e) => changePayMethod(e.target.value)}>
                    <option value="cash">Cash</option>
                    <option value="bank">Bank transfer</option>
                    <option value="bank_deducted">Bank-deducted credit</option>
                    <option value="advance">Advance payment</option>
                    <option value="other">Other</option>
                  </select>
                </div>
                {needsAccount && (
                  <div>
                    <label className={labelClass} htmlFor="zakat-pay-account">
                      {payForm.method === "other" ? "Account (optional)" : "Bank account"}
                    </label>
                    <select id="zakat-pay-account" className={`${inputClass} w-56`}
                      value={payForm.account_id}
                      onChange={(e) => setPayForm({ ...payForm, account_id: e.target.value })}>
                      <option value="">
                        {payForm.method === "other"
                          ? "No account (record only)"
                          : "Select bank account"}
                      </option>
                      {accountOptions.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.type}) — {fmtRs(a.current_balance)}
                        </option>
                      ))}
                    </select>
                    {payForm.method !== "other" && accountOptions.length === 0 && (
                      <p className="mt-1 text-[11px] font-bold text-amber-600 dark:text-amber-400">
                        No active bank account — create one in Accounts first.
                      </p>
                    )}
                  </div>
                )}
                <button type="button" className={btnPrimary} disabled={saving} onClick={addPayment}>
                  Record payment
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {history.length > 0 && (
        <div className={cardClass}>
          <h4 className="text-sm font-bold text-gray-900 dark:text-slate-100 mb-2">
            Year comparison (finalised)
          </h4>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                  <th className="py-1.5 pr-2">Date</th>
                  <th className="py-1.5 pr-2 text-right">Base</th>
                  <th className="py-1.5 pr-2 text-right">Base change</th>
                  <th className="py-1.5 pr-2 text-right">Nisab</th>
                  <th className="py-1.5 pr-2 text-right">Zakat due</th>
                  <th className="py-1.5 pr-2 text-right">Due change</th>
                  <th className="py-1.5 pr-2 text-right">Paid</th>
                  <th className="py-1.5 text-right">Remaining</th>
                </tr>
              </thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.id} className="border-b border-gray-100 dark:border-slate-800 text-gray-800 dark:text-slate-200">
                    <td className="py-1.5 pr-2">{fmtDate(h.snapshot_date)}</td>
                    <td className="py-1.5 pr-2 text-right font-mono">{fmtRs(h.zakatable_base)}</td>
                    <td className="py-1.5 pr-2 text-right font-mono">
                      {h.base_change === null ? "—" : fmtRs(h.base_change)}
                    </td>
                    <td className="py-1.5 pr-2 text-right font-mono">{fmtRs(h.nisab_amount)}</td>
                    <td className="py-1.5 pr-2 text-right font-mono font-bold">{fmtRs(h.zakat_due)}</td>
                    <td className="py-1.5 pr-2 text-right font-mono">
                      {h.due_change === null ? "—" : fmtRs(h.due_change)}
                    </td>
                    <td className="py-1.5 pr-2 text-right font-mono">{fmtRs(h.paid_total)}</td>
                    <td className="py-1.5 text-right font-mono">{fmtRs(h.remaining)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

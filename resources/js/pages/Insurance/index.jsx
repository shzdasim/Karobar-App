import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import { DeleteIcon, EditIcon } from "@/components/ActionIcons.jsx";
// resources/js/pages/Insurance/index.jsx
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
import useRovingTabs from "@/hooks/useRovingTabs.js";
// Insurance / TPA hub (gap #7): payers master, claims lifecycle,
// insurer payments, receivable ledger and the aging report.
// Data: /api/insurance/* (see server/src/routes/insurance.js).
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link } from "react-router-dom";
import { IconShieldCheck as ShieldCheckIcon, IconPlus as PlusIcon, IconCash as BanknotesIcon, IconClipboardList as ClipboardDocumentListIcon, IconChartBar as ChartBarIcon } from "@tabler/icons-react";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import useDebouncedValue from "@/hooks/useDebouncedValue.js";
import {
  CLAIM_STATUSES, CLAIM_STATUS_LABELS, PAYER_TYPES, fmtRs,
} from "@/utils/insurance.js";

const inputClass =
  "h-9 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100";
const labelClass = "block text-xs font-bold text-gray-700 dark:text-slate-300 mb-1";
const cardClass =
  "rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4";
const btnPrimary =
  "inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-50";
const btnGhost =
  "inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100 disabled:opacity-50";

const STATUS_BADGE = {
  draft: "bg-gray-200 text-gray-800 dark:bg-slate-700 dark:text-slate-100",
  pending: "bg-amber-100 text-amber-900 dark:bg-amber-900/50 dark:text-amber-100",
  submitted: "bg-sky-100 text-sky-900 dark:bg-sky-900/50 dark:text-sky-100",
  approved: "bg-sky-100 text-sky-900 dark:bg-sky-900/50 dark:text-sky-100",
  partially_paid: "bg-teal-100 text-teal-900 dark:bg-teal-900/50 dark:text-teal-100",
  paid: "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/50 dark:text-emerald-100",
  rejected: "bg-red-100 text-red-900 dark:bg-red-900/50 dark:text-red-100",
  cancelled: "bg-gray-300 text-gray-700 dark:bg-slate-800 dark:text-slate-300",
};

function StatusBadge({ status }) {
  return (
    <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${STATUS_BADGE[status] || STATUS_BADGE.draft}`}>
      {CLAIM_STATUS_LABELS[status] || status}
    </span>
  );
}

const EMPTY_PAYER = {
  name: "", type: "insurer", contact_person: "", phone: "", email: "",
  address: "", claim_submission_info: "", is_active: true,
};

export default function InsurancePage() {
  const { tabListProps, tabProps } = useRovingTabs();
  const formArrowRef = useFormArrowNavigation();
  const { insuranceEnabled } = useSaleSystem();
  const [tab, setTab] = useState("claims");
  const [payers, setPayers] = useState([]);
  const [claims, setClaims] = useState([]);
  const [report, setReport] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState({ payer_id: "", status: "", from: "", to: "", search: "" });
  const [payerForm, setPayerForm] = useState(null);
  const [editingPayerId, setEditingPayerId] = useState(null);
  const [selectedClaim, setSelectedClaim] = useState(null);
  const [claimDetail, setClaimDetail] = useState(null);
  const [ledgerPayer, setLedgerPayer] = useState(null);
  const [action, setAction] = useState(null); // {kind:'approve'|'reject'|'pay'|'submit', claim}
  const [actionForm, setActionForm] = useState({});
  useDirtyFormGuard({ id: editingPayerId ? `insurance-payer-edit-${editingPayerId}` : "insurance-payer-create", label: "Insurance Payer", value: payerForm, setValue: setPayerForm, enabled: Boolean(payerForm), ready: Boolean(payerForm), baselineKey: String(editingPayerId || "create") });
  useDirtyFormGuard({ id: "insurance-claim-action", label: "Insurance Claim Action", value: actionForm, setValue: setActionForm, enabled: Boolean(action), ready: Boolean(action), baselineKey: String(action?.claim?.id || "none") });
  const [saving, setSaving] = useState(false);
  const [claimsTotal, setClaimsTotal] = useState(null);
  const [claimsPerPage, setClaimsPerPage] = useState(100);
  // Search refetch storm guard: fetch on the debounced value only,
  // and drop stale responses that land out of order.
  const debouncedSearch = useDebouncedValue(filters.search, 300);
  const loadSeq = useRef(0);

  const filterParams = useMemo(() => {
    const p = {};
    for (const [k, v] of Object.entries(filters)) {
      if (k === "search") continue; // debounced below
      if (v) p[k] = v;
    }
    if (debouncedSearch) p.search = debouncedSearch;
    return p;
  }, [filters, debouncedSearch]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [payerRes, claimRes, reportRes, accountRes] = await Promise.all([
        axios.get("/api/insurance/payers"),
        axios.get("/api/insurance/claims", { params: { ...filterParams, per_page: claimsPerPage } }),
        axios.get("/api/insurance/report", { params: filterParams }),
        axios.get("/api/accounts", { params: { active_only: 1 } }).catch(() => ({ data: { accounts: [] } })),
      ]);
      if (seq !== loadSeq.current) return; // stale response
      setPayers(payerRes.data?.data || []);
      setClaims(claimRes.data?.data || []);
      setClaimsTotal(typeof claimRes.data?.total === "number" ? claimRes.data.total : null);
      setReport(reportRes.data || null);
      setAccounts(accountRes.data?.accounts || []);
    } catch (err) {
      if (seq === loadSeq.current) {
        toast.error(err?.response?.data?.message || "Could not load insurance data");
      }
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [filterParams, claimsPerPage]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { document.title = "Insurance / TPA - Karobar App"; }, []);

  const openClaim = async (claim) => {
    setSelectedClaim(claim);
    setClaimDetail(null);
    try {
      const { data } = await axios.get(`/api/insurance/claims/${claim.id}`);
      setClaimDetail(data);
      setSelectedClaim(data.data);
    } catch {
      toast.error("Could not load the claim");
    }
  };

  const savePayer = async () => {
    try {
      setSaving(true);
      const payload = { ...payerForm, name: payerForm.name.trim() };
      if (editingPayerId) await axios.put(`/api/insurance/payers/${editingPayerId}`, payload);
      else await axios.post("/api/insurance/payers", payload);
      toast.success(editingPayerId ? "Payer updated" : "Payer added");
      setPayerForm(null);
      setEditingPayerId(null);
      await load();
    } catch (err) {
      const errors = err?.response?.data?.errors || {};
      toast.error(Object.values(errors)[0]?.[0] || err?.response?.data?.message || "Could not save payer");
    } finally { setSaving(false); }
  };

  const deletePayer = async (payer) => {
    if (!window.confirm(`Delete payer ${payer.name}?`)) return;
    try {
      await axios.delete(`/api/insurance/payers/${payer.id}`);
      toast.success("Payer deleted");
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not delete payer");
    }
  };

  const openLedger = async (payer) => {
    try {
      const { data } = await axios.get(`/api/insurance/payers/${payer.id}/ledger`);
      setLedgerPayer(data);
    } catch {
      toast.error("Could not load the payer ledger");
    }
  };

  const runAction = async () => {
    const claim = action.claim;
    try {
      setSaving(true);
      if (action.kind === "pay") {
        const { data } = await axios.post(`/api/insurance/claims/${claim.id}/payments`, {
          amount: Number(actionForm.amount),
          payment_method: actionForm.payment_method || "bank_transfer",
          account_id: actionForm.account_id ? Number(actionForm.account_id) : undefined,
          payment_date: actionForm.payment_date || undefined,
          reference: actionForm.reference || undefined,
          // managed Idempotency-Key attached by the axios interceptor
        });
        toast.success(data.message || "Insurer payment recorded");
      } else {
        const to = { submit: "submitted", approve: "approved", reject: "rejected",
          pending: "pending", cancel: "cancelled", draft: "draft" }[action.kind];
        const { data } = await axios.post(`/api/insurance/claims/${claim.id}/transition`, {
          to,
          approved_amount: action.kind === "approve" && actionForm.approved_amount !== ""
            ? Number(actionForm.approved_amount) : undefined,
          rejection_reason: actionForm.rejection_reason || undefined,
          claim_no: actionForm.claim_no || undefined,
        });
        toast.success(data.message || "Claim updated");
      }
      setAction(null);
      setActionForm({});
      await load();
      if (selectedClaim?.id === claim.id) await openClaim(claim);
    } catch (err) {
      const errors = err?.response?.data?.errors || {};
      toast.error(Object.values(errors)[0]?.[0] || err?.response?.data?.message || "Action failed");
    } finally { setSaving(false); }
  };

  const startAction = (kind, claim) => {
    setAction({ kind, claim });
    setActionForm({
      amount: claim.outstanding > 0 ? String(claim.outstanding) : "",
      approved_amount: String(claim.claim_amount ?? ""),
      payment_method: "bank_transfer",
      account_id: accounts.find((a) => a.type === "bank" && a.is_default)?.id
        || accounts.find((a) => a.type === "bank")?.id || "",
      payment_date: new Date().toISOString().slice(0, 10),
      reference: "", rejection_reason: "", claim_no: claim.claim_no || "",
    });
  };

  const totals = report?.totals || {};
  const aging = report?.aging || {};

  return (
    <div ref={formArrowRef} className="space-y-4 p-1" data-insurance-page>
      <div className={cardClass}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="p-2.5 rounded-xl bg-sky-600 text-white">
              <ShieldCheckIcon className="w-6 h-6" />
            </span>
            <div>
              <h1 className="text-lg font-extrabold text-gray-900 dark:text-slate-50">
                Insurance / TPA
              </h1>
              <p className="text-xs text-gray-600 dark:text-slate-300">
                Payers, customer policies, claims and insurer receivables.
                The patient pays the co-pay; the payer share is tracked here until paid.
              </p>
            </div>
          </div>
          {!insuranceEnabled && (
            <span className="px-3 py-1.5 rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-900 dark:text-amber-100 text-xs font-bold">
              Insurance is OFF in Settings — turn it on in Settings → Sales &amp; POS to bill policies.
            </span>
          )}
        </div>
        <div className="mt-4 grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            ["Outstanding receivable", fmtRs(totals.outstanding)],
            ["Claims", String(totals.claims ?? 0)],
            ["Approved", fmtRs(totals.approved_amount)],
            ["Paid by payers", fmtRs(totals.paid_amount)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-xl bg-sky-50 dark:bg-sky-950/30 px-3 py-2">
              <span className="block text-[11px] font-bold uppercase tracking-wide text-sky-700 dark:text-sky-300">{label}</span>
              <span className="text-base font-extrabold text-gray-900 dark:text-slate-50">{value}</span>
            </div>
          ))}
        </div>
        <div className="mt-4 flex flex-nowrap gap-2 overflow-x-auto" role="tablist" aria-label="Insurance sections" {...tabListProps}>
          {[
            ["claims", "Claims", ClipboardDocumentListIcon],
            ["payers", "Payers", ShieldCheckIcon],
            ["report", "Aging report", ChartBarIcon],
          ].map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              {...tabProps(tab === id)}
              onClick={() => setTab(id)}
              className={`karobar-tab ${tab === id ? "is-active" : ""} ${btnGhost}`}
            >
              <Icon className="w-3.5 h-3.5" /> {label}
            </button>
          ))}
        </div>
      </div>

      {(tab === "claims" || tab === "report") && (
        <div className={cardClass}>
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <label className={labelClass} htmlFor="ins-filter-payer">Payer</label>
              <select id="ins-filter-payer" className={inputClass} value={filters.payer_id}
                onChange={(e) => setFilters((f) => ({ ...f, payer_id: e.target.value }))}>
                <option value="">All payers</option>
                {payers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-filter-status">Status</label>
              <select id="ins-filter-status" className={inputClass} value={filters.status}
                onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}>
                <option value="">All statuses</option>
                {CLAIM_STATUSES.map((s) => (
                  <option key={s} value={s}>{CLAIM_STATUS_LABELS[s]}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-filter-from">From</label>
              <input id="ins-filter-from" type="date" className={inputClass} value={filters.from}
                onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-filter-to">To</label>
              <input id="ins-filter-to" type="date" className={inputClass} value={filters.to}
                onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
            </div>
            <div className="grow min-w-40">
              <label className={labelClass} htmlFor="ins-filter-search">Search</label>
              <input id="ins-filter-search" className={`${inputClass} w-full`} value={filters.search}
                placeholder="Claim / member / invoice / customer"
                onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))} />
            </div>
          </div>
        </div>
      )}

      {tab === "report" && (
        <div className={cardClass} data-insurance-aging>
          <h2 className="text-sm font-bold text-gray-900 dark:text-slate-100 mb-3">
            Receivable aging (outstanding claims by age)
          </h2>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {["0-30", "31-60", "61-90", "90+"].map((bucket) => (
              <div key={bucket} className="rounded-xl border border-gray-200 dark:border-slate-700 px-3 py-2">
                <span className="block text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400">
                  {bucket} days
                </span>
                <span className="text-base font-extrabold text-gray-900 dark:text-slate-50">
                  {fmtRs(aging[bucket]?.amount)}
                </span>
                <span className="block text-[11px] font-semibold text-gray-500 dark:text-slate-400">
                  {aging[bucket]?.count ?? 0} claims
                </span>
              </div>
            ))}
          </div>
          {(report?.by_payer || []).length > 0 && (
            <table className="index-table mt-4 w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500 dark:text-slate-400">
                  <th className="py-1 pr-2">Payer</th><th className="py-1 pr-2">Claims</th>
                  <th className="py-1 pr-2 text-right">Claimed</th>
                  <th className="py-1 pr-2 text-right">Paid</th>
                  <th className="py-1 text-right">Outstanding</th>
                </tr>
              </thead>
              <tbody>
                {report.by_payer.map((p) => (
                  <tr key={p.payer_id} className="border-t border-gray-100 dark:border-slate-800 font-semibold text-gray-800 dark:text-slate-200">
                    <td className="py-1.5 pr-2">{p.payer_name}</td>
                    <td className="py-1.5 pr-2">{p.claims}</td>
                    <td className="py-1.5 pr-2 text-right">{fmtRs(p.claim_amount)}</td>
                    <td className="py-1.5 pr-2 text-right">{fmtRs(p.paid_amount)}</td>
                    <td className="py-1.5 text-right font-extrabold">{fmtRs(p.outstanding)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === "claims" && (
        <div className={cardClass}>
          {loading ? (
            <p className="text-sm text-gray-500 dark:text-slate-400">Loading claims…</p>
          ) : claims.length === 0 ? (
            <p className="text-sm leading-snug text-gray-600 dark:text-slate-300">
              No claims yet. Claims are created automatically when a sale
              bills a customer insurance policy on the POS or sale form.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <p className="mb-2 flex flex-wrap items-center gap-2 text-xs font-semibold text-gray-700 dark:text-slate-300">
                {claimsTotal !== null && claimsTotal > claims.length
                  ? `Showing ${claims.length} of ${claimsTotal} claims — list is capped; search or filter to narrow it.`
                  : `Showing ${claims.length}${claimsTotal !== null ? ` of ${claimsTotal}` : ""} claims.`}
                {claimsTotal !== null && claimsTotal > claims.length && claimsPerPage < 200 && (
                  <button type="button" className={btnGhost}
                    onClick={() => setClaimsPerPage(200)}>
                    Show up to 200
                  </button>
                )}
              </p>
              <table className="index-table w-full text-xs min-w-[760px]">
                <thead>
                  <tr className="text-left text-gray-500 dark:text-slate-400">
                    <th className="py-1 pr-2">Claim</th><th className="py-1 pr-2">Customer</th>
                    <th className="py-1 pr-2">Payer / Member</th><th className="py-1 pr-2">Status</th>
                    <th className="py-1 pr-2 text-right">Bill</th>
                    <th className="py-1 pr-2 text-right">Patient</th>
                    <th className="py-1 pr-2 text-right">Claim</th>
                    <th className="py-1 pr-2 text-right">Paid</th>
                    <th className="py-1 text-right">Outstanding</th>
                  </tr>
                </thead>
                <tbody>
                  {claims.map((c) => (
                    <tr
                      key={c.id}
                      onClick={() => openClaim(c)}
                      className="border-t border-gray-100 dark:border-slate-800 cursor-pointer hover:bg-sky-50/60 dark:hover:bg-sky-950/20 font-semibold text-gray-800 dark:text-slate-200"
                    >
                      <td className="py-2 pr-2">
                        #{c.id} · {c.claim_date || ""}
                        <span className="block text-[11px] text-gray-500 dark:text-slate-400">
                          {c.sale_posted_number || ""}{c.claim_no ? ` · Claim ${c.claim_no}` : ""}
                          {c.pre_auth_no ? ` · Pre-auth ${c.pre_auth_no}` : ""}
                        </span>
                      </td>
                      <td className="py-2 pr-2">{c.customer_name || "—"}</td>
                      <td className="py-2 pr-2">{c.payer_name}<span className="block text-[11px] text-gray-500 dark:text-slate-400">{c.member_no || ""}</span></td>
                      <td className="py-2 pr-2"><StatusBadge status={c.status} />
                        {c.aging_bucket && <span className="block mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">{c.aging_bucket} days</span>}
                      </td>
                      <td className="py-2 pr-2 text-right">{fmtRs(c.bill_total)}</td>
                      <td className="py-2 pr-2 text-right">{fmtRs(c.patient_amount)}</td>
                      <td className="py-2 pr-2 text-right">{fmtRs(c.claim_amount)}</td>
                      <td className="py-2 pr-2 text-right">{fmtRs(c.paid_amount)}</td>
                      <td className="py-2 text-right font-extrabold">{fmtRs(c.outstanding)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {selectedClaim && (
            <div className="mt-4 rounded-xl border border-sky-200 dark:border-sky-800 bg-sky-50/60 dark:bg-sky-950/20 p-3 space-y-3" data-insurance-claim-detail>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
                  Claim #{selectedClaim.id} — {selectedClaim.customer_name || "Customer"} · {selectedClaim.payer_name}
                </h3>
                <StatusBadge status={selectedClaim.status} />
              </div>
              <p className="text-xs leading-snug text-gray-700 dark:text-slate-300">
                Bill {fmtRs(selectedClaim.bill_total)} · Patient co-pay {fmtRs(selectedClaim.patient_amount)} ·
                Claim {fmtRs(selectedClaim.claim_amount)}
                {selectedClaim.approved_amount !== null && selectedClaim.approved_amount !== undefined
                  ? ` · Approved ${fmtRs(selectedClaim.approved_amount)}` : ""}
                {" "}· Paid {fmtRs(selectedClaim.paid_amount)} · Outstanding {fmtRs(selectedClaim.outstanding)}
                {selectedClaim.sale_invoice_id && (
                  <> · <Link className="font-bold text-sky-700 dark:text-sky-300 underline"
                    to={`/sale-invoices/${selectedClaim.sale_invoice_id}`}>Open sale invoice</Link></>
                )}
                {selectedClaim.rejection_reason
                  ? <span className="block mt-1 font-semibold text-red-700 dark:text-red-300">
                      Rejected: {selectedClaim.rejection_reason}</span> : null}
              </p>
              <div className="flex flex-wrap gap-2">
                {["draft", "pending"].includes(selectedClaim.status) && (
                  <button type="button" className={btnPrimary} onClick={() => startAction("submit", selectedClaim)}>
                    Mark submitted
                  </button>
                )}
                {selectedClaim.status === "submitted" && (
                  <>
                    <button type="button" className={btnPrimary} onClick={() => startAction("approve", selectedClaim)}>
                      Approve
                    </button>
                    <button type="button" className={btnGhost} onClick={() => startAction("reject", selectedClaim)}>
                      Reject
                    </button>
                  </>
                )}
                {["approved", "partially_paid"].includes(selectedClaim.status) && (
                  <button type="button" className={btnPrimary} onClick={() => startAction("pay", selectedClaim)}>
                    <BanknotesIcon className="w-3.5 h-3.5" /> Record insurer payment
                  </button>
                )}
                {selectedClaim.status === "rejected" && (
                  <button type="button" className={btnGhost} onClick={() => startAction("pending", selectedClaim)}>
                    Re-open as pending
                  </button>
                )}
                {["draft", "pending"].includes(selectedClaim.status) && (
                  <button type="button" className={btnGhost} onClick={() => startAction("cancel", selectedClaim)}>
                    Cancel claim
                  </button>
                )}
              </div>
              {claimDetail?.payments?.length > 0 && (
                <div className="text-xs text-gray-700 dark:text-slate-300">
                  <span className="font-bold">Payments: </span>
                  {claimDetail.payments.map((p) => (
                    <span key={p.id} className="mr-3">
                      {fmtRs(p.amount)} ({p.payment_method}, {p.payment_date || ""}{p.reference ? `, ${p.reference}` : ""})
                    </span>
                  ))}
                </div>
              )}
              {claimDetail?.ledger?.length > 0 && (
                <div className="text-xs text-gray-600 dark:text-slate-400">
                  <span className="font-bold">Ledger: </span>
                  {claimDetail.ledger.map((e) => (
                    <span key={e.id} className="mr-3">
                      {e.entry_type} {Number(e.amount) >= 0 ? "+" : ""}{fmtRs(e.amount)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === "payers" && (
        <div className={cardClass}>
          <div className="flex items-center justify-between gap-3 mb-3">
            <h2 className="text-sm font-bold text-gray-900 dark:text-slate-100">Payers (insurer / TPA / corporate)</h2>
            {!payerForm && (
              <button type="button" className={btnPrimary}
                onClick={() => { setEditingPayerId(null); setPayerForm({ ...EMPTY_PAYER }); }}>
                <PlusIcon className="w-3.5 h-3.5" /> Add payer
              </button>
            )}
          </div>
          {payerForm && (
            <div className="mb-4 rounded-xl border border-sky-200 dark:border-sky-800 bg-sky-50/60 dark:bg-sky-950/20 p-3 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                <div>
                  <label className={labelClass} htmlFor="ins-payer-name">Name</label>
                  <input id="ins-payer-name" className={`${inputClass} w-full`} value={payerForm.name}
                    onChange={(e) => setPayerForm((s) => ({ ...s, name: e.target.value }))} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="ins-payer-type">Type</label>
                  <select id="ins-payer-type" className={`${inputClass} w-full`} value={payerForm.type}
                    onChange={(e) => setPayerForm((s) => ({ ...s, type: e.target.value }))}>
                    {PAYER_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                  </select>
                </div>
                <div>
                  <label className={labelClass} htmlFor="ins-payer-contact">Contact person</label>
                  <input id="ins-payer-contact" className={`${inputClass} w-full`} value={payerForm.contact_person || ""}
                    onChange={(e) => setPayerForm((s) => ({ ...s, contact_person: e.target.value }))} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="ins-payer-phone">Phone</label>
                  <input id="ins-payer-phone" className={`${inputClass} w-full`} value={payerForm.phone || ""}
                    onChange={(e) => setPayerForm((s) => ({ ...s, phone: e.target.value }))} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="ins-payer-email">Email</label>
                  <input id="ins-payer-email" className={`${inputClass} w-full`} value={payerForm.email || ""}
                    onChange={(e) => setPayerForm((s) => ({ ...s, email: e.target.value }))} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="ins-payer-address">Address</label>
                  <input id="ins-payer-address" className={`${inputClass} w-full`} value={payerForm.address || ""}
                    onChange={(e) => setPayerForm((s) => ({ ...s, address: e.target.value }))} />
                </div>
                <div className="sm:col-span-2">
                  <label className={labelClass} htmlFor="ins-payer-claim-info">Claim submission info</label>
                  <input id="ins-payer-claim-info" className={`${inputClass} w-full`}
                    placeholder="Portal / email / documents required"
                    value={payerForm.claim_submission_info || ""}
                    onChange={(e) => setPayerForm((s) => ({ ...s, claim_submission_info: e.target.value }))} />
                </div>
                <label className="flex items-end gap-1.5 pb-1 text-xs font-bold text-gray-700 dark:text-slate-300">
                  <input type="checkbox" checked={Boolean(payerForm.is_active)}
                    onChange={(e) => setPayerForm((s) => ({ ...s, is_active: e.target.checked }))} />
                  Active
                </label>
              </div>
              <div className="flex gap-2">
                <button type="button" className={btnPrimary} onClick={savePayer} disabled={saving}>
                  {saving ? "Saving…" : editingPayerId ? "Update payer" : "Add payer"}
                </button>
                <button type="button" className={btnGhost}
                  onClick={() => { setPayerForm(null); setEditingPayerId(null); }}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {payers.length === 0 ? (
            <p className="text-sm text-gray-600 dark:text-slate-300">
              No payers yet. Add the insurer / TPA, then add each customer&apos;s policy on their customer page.
            </p>
          ) : (
            <ul className="divide-y divide-gray-100 dark:divide-slate-800">
              {payers.map((p) => (
                <li key={p.id} className="py-3 flex items-start justify-between gap-3">
                  <div className="min-w-0 text-xs leading-snug text-gray-700 dark:text-slate-300">
                    <span className="text-sm font-bold text-gray-900 dark:text-slate-100">{p.name}</span>
                    <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-200 text-[10px] font-bold uppercase">
                      {p.type}
                    </span>
                    {!p.is_active && (
                      <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-gray-200 dark:bg-slate-700 text-[10px] font-bold">
                        INACTIVE
                      </span>
                    )}
                    <span className="block mt-0.5">
                      Receivable {fmtRs(p.receivable_balance)} · {p.open_claims} open claims · {p.policies_count} policies
                      {p.contact_person ? ` · ${p.contact_person}` : ""}
                      {p.phone ? ` · ${p.phone}` : ""}
                      {p.email ? ` · ${p.email}` : ""}
                    </span>
                    {p.claim_submission_info && (
                      <span className="block text-gray-500 dark:text-slate-400">
                        Claims: {p.claim_submission_info}
                      </span>
                    )}
                  </div>
                  <span className="flex gap-1 shrink-0">
                    <button type="button" className={btnGhost} onClick={() => openLedger(p)}>Ledger</button>
                    <button type="button" aria-label={`Edit payer ${p.name}`}
                      className="p-1.5 rounded-lg text-sky-700 dark:text-sky-300 hover:bg-sky-50 dark:hover:bg-sky-950/40"
                      onClick={() => { setEditingPayerId(p.id); setPayerForm({ ...EMPTY_PAYER, ...p }); }}>
                      <EditIcon className="w-4 h-4" />
                    </button>
                    <button type="button" aria-label={`Delete payer ${p.name}`}
                      className="p-1.5 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
                      onClick={() => deletePayer(p)}>
                      <DeleteIcon className="w-4 h-4" />
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {ledgerPayer && (
            <div className="mt-4 rounded-xl border border-gray-200 dark:border-slate-700 p-3" data-insurance-ledger>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
                  {ledgerPayer.payer?.name} — receivable ledger
                </h3>
                <span className="text-sm font-extrabold text-gray-900 dark:text-slate-50">
                  Balance {fmtRs(ledgerPayer.balance)}
                </span>
              </div>
              <table className="index-table mt-2 w-full text-xs">
                <tbody>
                  {(ledgerPayer.entries || []).map((e) => (
                    <tr key={e.id} className="border-t border-gray-100 dark:border-slate-800 font-semibold text-gray-700 dark:text-slate-300">
                      <td className="py-1.5 pr-2">{String(e.created_at || "").slice(0, 10)}</td>
                      <td className="py-1.5 pr-2">{e.entry_type}{e.sale_posted_number ? ` · ${e.sale_posted_number}` : ""}{e.customer_name ? ` · ${e.customer_name}` : ""}</td>
                      <td className="py-1.5 pr-2 text-right">{Number(e.amount) >= 0 ? "+" : ""}{fmtRs(e.amount)}</td>
                      <td className="py-1.5 text-right font-extrabold">{fmtRs(e.balance_after)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {action && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 p-5 space-y-3 shadow-xl">
            <h3 className="text-base font-extrabold text-gray-900 dark:text-slate-50">
              {{
                submit: "Submit claim", approve: "Approve claim", reject: "Reject claim",
                pay: "Record insurer payment", pending: "Re-open claim", cancel: "Cancel claim",
              }[action.kind]} #{action.claim.id}
            </h3>
            <p className="text-xs text-gray-600 dark:text-slate-300">
              {action.claim.customer_name} · {action.claim.payer_name} · Claim {fmtRs(action.claim.claim_amount)}
              {" "}· Outstanding {fmtRs(action.claim.outstanding)}
            </p>
            {action.kind === "submit" && (
              <div>
                <label className={labelClass} htmlFor="ins-action-claim-no">Claim No (payer reference)</label>
                <input id="ins-action-claim-no" className={`${inputClass} w-full`}
                  value={actionForm.claim_no || ""}
                  onChange={(e) => setActionForm((s) => ({ ...s, claim_no: e.target.value }))} />
              </div>
            )}
            {action.kind === "approve" && (
              <div>
                <label className={labelClass} htmlFor="ins-action-approved">Approved amount (Rs.)</label>
                <input id="ins-action-approved" type="number" min="0" step="0.01"
                  className={`${inputClass} w-full`} value={actionForm.approved_amount ?? ""}
                  onChange={(e) => setActionForm((s) => ({ ...s, approved_amount: e.target.value }))} />
                <p className="mt-1 text-[11px] text-gray-500 dark:text-slate-400">
                  Approving less than the claim writes the difference off the receivable.
                </p>
              </div>
            )}
            {action.kind === "reject" && (
              <div>
                <label className={labelClass} htmlFor="ins-action-reason">Rejection reason</label>
                <input id="ins-action-reason" className={`${inputClass} w-full`}
                  value={actionForm.rejection_reason || ""}
                  onChange={(e) => setActionForm((s) => ({ ...s, rejection_reason: e.target.value }))} />
              </div>
            )}
            {action.kind === "pay" && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelClass} htmlFor="ins-action-amount">Amount (Rs.)</label>
                  <input id="ins-action-amount" type="number" min="0" step="0.01"
                    className={`${inputClass} w-full`} value={actionForm.amount ?? ""}
                    onChange={(e) => setActionForm((s) => ({ ...s, amount: e.target.value }))} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="ins-action-method">Method</label>
                  <select id="ins-action-method" className={`${inputClass} w-full`}
                    value={actionForm.payment_method || "bank_transfer"}
                    onChange={(e) => setActionForm((s) => ({ ...s, payment_method: e.target.value }))}>
                    <option value="bank_transfer">Bank transfer</option>
                    <option value="cash">Cash</option>
                    <option value="card">Card</option>
                    <option value="mobile_wallet">Mobile wallet</option>
                    <option value="cheque">Cheque</option>
                    <option value="other">Other</option>
                  </select>
                </div>
                <div>
                  <label className={labelClass} htmlFor="ins-action-account">Received into account</label>
                  <select id="ins-action-account" className={`${inputClass} w-full`}
                    value={actionForm.account_id || ""}
                    onChange={(e) => setActionForm((s) => ({ ...s, account_id: e.target.value }))}>
                    <option value="">Select account…</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>{a.name} ({a.type})</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelClass} htmlFor="ins-action-date">Payment date</label>
                  <input id="ins-action-date" type="date" className={`${inputClass} w-full`}
                    value={actionForm.payment_date || ""}
                    onChange={(e) => setActionForm((s) => ({ ...s, payment_date: e.target.value }))} />
                </div>
                <div className="col-span-2">
                  <label className={labelClass} htmlFor="ins-action-reference">Reference</label>
                  <input id="ins-action-reference" className={`${inputClass} w-full`}
                    value={actionForm.reference || ""}
                    onChange={(e) => setActionForm((s) => ({ ...s, reference: e.target.value }))} />
                </div>
              </div>
            )}
            <div className="flex gap-2 pt-1">
              <button type="button" className={btnPrimary} onClick={runAction} disabled={saving}>
                {saving ? "Saving…" : "Confirm"}
              </button>
              <button type="button" className={btnGhost} onClick={() => setAction(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

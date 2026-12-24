// resources/js/components/InsurancePoliciesCard.jsx
// Customer insurance policies on the customer Show/Edit pages (gap #7).
// Renders nothing when insurance is off in Settings. Policies are
// managed through /api/insurance/customers/:id/policies; payers come
// from the Insurance / TPA page master.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link } from "react-router-dom";
import { IconShieldCheck as ShieldCheckIcon, IconPlus as PlusIcon, IconPencil as PencilSquareIcon, IconTrash as TrashIcon } from "@tabler/icons-react";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { fmtRs } from "@/utils/insurance.js";

const inputClass =
  "w-full h-9 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100";
const labelClass = "block text-xs font-bold text-gray-700 dark:text-slate-300 mb-1";

const EMPTY_FORM = {
  payer_id: "", member_no: "", plan_name: "", copay_percent: "0",
  per_claim_cap: "", annual_cap: "", valid_from: "", valid_to: "",
  is_primary: false, is_active: true,
};

export default function InsurancePoliciesCard({ customer }) {
  const { insuranceEnabled } = useSaleSystem();
  const customerId = customer?.id;
  const [policies, setPolicies] = useState(null);
  const [payers, setPayers] = useState([]);
  const [form, setForm] = useState(null); // null = form closed
  const [editingId, setEditingId] = useState(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!customerId) return;
    try {
      const [{ data }, payerRes] = await Promise.all([
        axios.get(`/api/insurance/customers/${customerId}/policies`),
        axios.get("/api/insurance/payers", { params: { active: 1 } }).catch(() => ({ data: { data: [] } })),
      ]);
      setPolicies(Array.isArray(data?.data) ? data.data : []);
      setPayers(Array.isArray(payerRes.data?.data) ? payerRes.data.data : []);
    } catch {
      setPolicies([]);
    }
  }, [customerId]);

  useEffect(() => {
    if (insuranceEnabled) load();
  }, [insuranceEnabled, load]);

  if (!insuranceEnabled || !customerId) return null;

  const set = (k, v) => setForm((s) => ({ ...s, [k]: v }));
  const startAdd = () => {
    setEditingId(null);
    setForm({ ...EMPTY_FORM, payer_id: payers[0]?.id || "" });
  };
  const startEdit = (p) => {
    setEditingId(p.id);
    setForm({
      payer_id: p.payer_id, member_no: p.member_no || "", plan_name: p.plan_name || "",
      copay_percent: String(p.copay_percent ?? 0),
      per_claim_cap: p.per_claim_cap ?? "", annual_cap: p.annual_cap ?? "",
      valid_from: p.valid_from || "", valid_to: p.valid_to || "",
      is_primary: Boolean(p.is_primary), is_active: Boolean(p.is_active),
    });
  };
  const save = async () => {
    const payload = {
      payer_id: Number(form.payer_id) || null,
      member_no: form.member_no.trim(),
      plan_name: form.plan_name.trim() || null,
      copay_percent: Number(form.copay_percent),
      per_claim_cap: form.per_claim_cap === "" ? null : Number(form.per_claim_cap),
      annual_cap: form.annual_cap === "" ? null : Number(form.annual_cap),
      valid_from: form.valid_from || null,
      valid_to: form.valid_to || null,
      is_primary: form.is_primary,
      is_active: form.is_active,
    };
    try {
      setSaving(true);
      if (editingId) await axios.put(`/api/insurance/policies/${editingId}`, payload);
      else await axios.post(`/api/insurance/customers/${customerId}/policies`, payload);
      toast.success(editingId ? "Insurance policy updated" : "Insurance policy added");
      setForm(null);
      setEditingId(null);
      await load();
    } catch (err) {
      const errors = err?.response?.data?.errors || {};
      toast.error(
        Object.values(errors)[0]?.[0]
        || err?.response?.data?.message
        || "Could not save the insurance policy"
      );
    } finally {
      setSaving(false);
    }
  };
  const remove = async (p) => {
    if (!window.confirm(`Delete policy ${p.member_no} (${p.payer_name})?`)) return;
    try {
      await axios.delete(`/api/insurance/policies/${p.id}`);
      toast.success("Insurance policy deleted");
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not delete the policy");
    }
  };

  return (
    <section
      data-insurance-policies
      className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 space-y-3"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-bold text-gray-900 dark:text-slate-100">
          <span className="p-2 rounded-xl bg-sky-600 text-white">
            <ShieldCheckIcon className="w-4 h-4" />
          </span>
          Insurance Policies
        </h2>
        {!form && (
          <button
            type="button"
            onClick={startAdd}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-sky-600 text-white hover:bg-sky-700"
          >
            <PlusIcon className="w-3.5 h-3.5" /> Add policy
          </button>
        )}
      </div>

      {policies === null ? (
        <p className="text-xs text-gray-500 dark:text-slate-400">Loading policies…</p>
      ) : policies.length === 0 && !form ? (
        <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
          No insurance policy for this customer yet. Add one to bill an
          insurer / TPA for part of their sales — the patient then pays
          only their co-pay at the counter.
        </p>
      ) : (
        <ul className="divide-y divide-gray-100 dark:divide-slate-800">
          {policies.map((p) => (
            <li key={p.id} className="py-2.5 flex items-start justify-between gap-3">
              <div className="min-w-0 text-xs leading-snug text-gray-700 dark:text-slate-300">
                <span className="text-sm font-bold text-gray-900 dark:text-slate-100">
                  {p.payer_name}
                </span>{" "}
                · Member {p.member_no}
                {p.plan_name ? ` · ${p.plan_name}` : ""}
                {p.is_primary && (
                  <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-200 text-[10px] font-bold">
                    PRIMARY
                  </span>
                )}
                {!p.is_active && (
                  <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-slate-200 text-[10px] font-bold">
                    INACTIVE
                  </span>
                )}
                {p.is_active && !p.is_valid_today && (
                  <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 text-[10px] font-bold">
                    NOT VALID TODAY
                  </span>
                )}
                <span className="block mt-0.5">
                  Co-pay {Number(p.copay_percent)}%
                  {p.per_claim_cap !== null && p.per_claim_cap !== undefined
                    ? ` · per-claim cap ${fmtRs(p.per_claim_cap)}` : ""}
                  {p.annual_cap !== null && p.annual_cap !== undefined
                    ? ` · annual cap ${fmtRs(p.annual_cap)} (${fmtRs(p.annual_remaining)} left this year)` : ""}
                  {p.valid_from || p.valid_to
                    ? ` · valid ${p.valid_from || "…"} to ${p.valid_to || "…"}` : ""}
                </span>
              </div>
              <span className="flex gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => startEdit(p)}
                  aria-label={`Edit policy ${p.member_no}`}
                  className="p-1.5 rounded-lg text-sky-700 dark:text-sky-300 hover:bg-sky-50 dark:hover:bg-sky-950/40"
                >
                  <PencilSquareIcon className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => remove(p)}
                  aria-label={`Delete policy ${p.member_no}`}
                  className="p-1.5 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
                >
                  <TrashIcon className="w-4 h-4" />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      {form && (
        <div className="rounded-xl border border-sky-200 dark:border-sky-800 bg-sky-50/60 dark:bg-sky-950/20 p-3 space-y-3">
          {payers.length === 0 && (
            <p className="text-xs font-semibold text-amber-700 dark:text-amber-300">
              No active payer yet — add an insurer / TPA first on the{" "}
              <Link to="/insurance" className="underline">Insurance / TPA page</Link>.
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label className={labelClass} htmlFor="ins-policy-payer">Payer (insurer / TPA)</label>
              <select
                id="ins-policy-payer"
                value={form.payer_id}
                onChange={(e) => set("payer_id", e.target.value)}
                className={inputClass}
              >
                <option value="">Select payer…</option>
                {payers.map((p) => (
                  <option key={p.id} value={p.id}>{p.name} ({p.type})</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-policy-member">Member No</label>
              <input id="ins-policy-member" value={form.member_no}
                onChange={(e) => set("member_no", e.target.value)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-policy-plan">Plan name</label>
              <input id="ins-policy-plan" value={form.plan_name}
                onChange={(e) => set("plan_name", e.target.value)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-policy-copay">Patient co-pay %</label>
              <input id="ins-policy-copay" type="number" min="0" max="100" step="0.01"
                value={form.copay_percent}
                onChange={(e) => set("copay_percent", e.target.value)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-policy-perclaim">Per-claim cap (Rs., blank = none)</label>
              <input id="ins-policy-perclaim" type="number" min="0" step="0.01"
                value={form.per_claim_cap}
                onChange={(e) => set("per_claim_cap", e.target.value)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-policy-annual">Annual cap (Rs., blank = none)</label>
              <input id="ins-policy-annual" type="number" min="0" step="0.01"
                value={form.annual_cap}
                onChange={(e) => set("annual_cap", e.target.value)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-policy-from">Valid from</label>
              <input id="ins-policy-from" type="date" value={form.valid_from}
                onChange={(e) => set("valid_from", e.target.value)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass} htmlFor="ins-policy-to">Valid to</label>
              <input id="ins-policy-to" type="date" value={form.valid_to}
                onChange={(e) => set("valid_to", e.target.value)} className={inputClass} />
            </div>
            <div className="flex items-end gap-4 pb-1">
              <label className="flex items-center gap-1.5 text-xs font-bold text-gray-700 dark:text-slate-300">
                <input type="checkbox" checked={form.is_primary}
                  onChange={(e) => set("is_primary", e.target.checked)} />
                Primary
              </label>
              <label className="flex items-center gap-1.5 text-xs font-bold text-gray-700 dark:text-slate-300">
                <input type="checkbox" checked={form.is_active}
                  onChange={(e) => set("is_active", e.target.checked)} />
                Active
              </label>
            </div>
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={save} disabled={saving}
              className="px-4 py-2 rounded-lg text-xs font-bold bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-50">
              {saving ? "Saving…" : editingId ? "Update policy" : "Add policy"}
            </button>
            <button type="button" onClick={() => { setForm(null); setEditingId(null); }}
              className="px-4 py-2 rounded-lg text-xs font-bold bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100">
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

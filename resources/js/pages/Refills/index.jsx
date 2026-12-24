import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import { HistoryIcon } from "@/components/ActionIcons.jsx";
// Refill reminders hub (gap #10): due/overdue queue with staff actions
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
// (WhatsApp one-tap, call, snooze, refilled elsewhere, one-tap reorder
// draft), patient plans, and the due/reminded/converted/lapsed report.
// Nothing auto-sends: every WhatsApp message is a staff tap.
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link, useNavigate } from "react-router-dom";
import { IconRefresh as ArrowPathIcon, IconMessages as ChatBubbleLeftRightIcon, IconPhone as PhoneIcon, IconCircleCheck as CheckCircleIcon, IconShoppingCart as ShoppingCartIcon, IconChartBar as ChartBarIcon, IconPlus as PlusIcon } from "@tabler/icons-react";
import { dueLabel, BUCKET_LABELS } from "@/utils/refill.js";
import useDebouncedValue from "@/hooks/useDebouncedValue.js";
import WhatsAppSendConfirm from "@/components/WhatsAppSendConfirm.jsx";

const inputClass =
  "h-9 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100";
const cardClass = "rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4";
const btn = "inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold disabled:opacity-50";
const btnGhost = `${btn} bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100`;

export default function RefillsPage() {
  const formArrowRef = useFormArrowNavigation();
  const navigate = useNavigate();
  const [tab, setTab] = useState("queue");
  const [bucket, setBucket] = useState("worklist");
  const [search, setSearch] = useState("");
  const [queue, setQueue] = useState([]);
  const [counts, setCounts] = useState({ due: 0, overdue: 0, upcoming: 0 });
  const [enabled, setEnabled] = useState(true);
  const [report, setReport] = useState(null);
  const [plans, setPlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState(null);
  const [planForm, setPlanForm] = useState(null);
  useDirtyFormGuard({ id: planForm?.id ? `refill-plan-edit-${planForm.id}` : "refill-plan-create", label: "Refill Plan", value: planForm, setValue: setPlanForm, enabled: Boolean(planForm), ready: Boolean(planForm), baselineKey: String(planForm?.id || "create") });
  const [customers, setCustomers] = useState([]);
  const [products, setProducts] = useState([]);
  const [customersTotal, setCustomersTotal] = useState(null);
  const [productsTotal, setProductsTotal] = useState(null);
  const [patientSearch, setPatientSearch] = useState("");
  const [productSearch, setProductSearch] = useState("");
  // WhatsApp confirm+preview (never one-click send).
  const [waPlan, setWaPlan] = useState(null);
  const [waPreview, setWaPreview] = useState(null);
  const [waPreviewLoading, setWaPreviewLoading] = useState(false);
  // Search refetch storm guard: fetch on the debounced value only,
  // and drop stale responses that land out of order.
  const debouncedSearch = useDebouncedValue(search, 300);
  const debouncedPatientSearch = useDebouncedValue(patientSearch, 300);
  const debouncedProductSearch = useDebouncedValue(productSearch, 300);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [q, r, p] = await Promise.all([
        axios.get("/api/refills/queue", { params: { bucket, search: debouncedSearch || undefined } }),
        axios.get("/api/refills/report"),
        axios.get("/api/refills/plans"),
      ]);
      if (seq !== loadSeq.current) return; // stale response
      setQueue(q.data?.data || []);
      setCounts(q.data?.counts || { due: 0, overdue: 0, upcoming: 0 });
      setEnabled(Boolean(q.data?.refill_enabled));
      setReport(r.data || null);
      setPlans(p.data?.data || []);
    } catch (err) {
      if (seq === loadSeq.current) {
        toast.error(err?.response?.data?.message || "Could not load refills");
      }
    } finally { if (seq === loadSeq.current) setLoading(false); }
  }, [bucket, debouncedSearch]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { document.title = "Refill Reminders - Karobar App"; }, []);

  const act = async (plan, action, extra = {}) => {
    try {
      setBusyId(plan.id);
      const { data } = await axios.post(`/api/refills/plans/${plan.id}/action`, { action, ...extra });
      toast.success(data.message || "Done");
      if (action === "call" && plan.customer_phone) {
        window.location.href = `tel:${plan.customer_phone}`;
      }
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Action failed");
    } finally { setBusyId(null); }
  };

  const reorder = async (plan) => {
    try {
      setBusyId(plan.id);
      const { data } = await axios.post(`/api/refills/plans/${plan.id}/reorder`);
      toast.success(`Refill draft ready — Rs. ${Number(data.total).toLocaleString()} (${data.items.length} items)`);
      (data.warnings || []).forEach((w) => toast.error(w, { duration: 6000 }));
      navigate("/sale-invoices/create/retail");
    } catch (err) {
      toast.error(err?.response?.data?.message || "Reorder failed");
    } finally { setBusyId(null); }
  };

  // Patient/medicine pickers are capped server-side (200 patients,
  // 100 medicines) — search runs on the server so anyone past the cap
  // is still findable, and the label below states the cap plainly.
  const fetchPatients = useCallback(async (q) => {
    try {
      const { data } = await axios.get("/api/customers", {
        params: { per_page: 200, search: q || undefined },
      });
      setCustomers(data?.data || data?.customers || []);
      setCustomersTotal(typeof data?.total === "number" ? data.total : null);
    } catch { /* select stays as-is; staff can retry */ }
  }, []);
  const fetchMedicines = useCallback(async (q) => {
    try {
      const { data } = await axios.get("/api/products", {
        params: { per_page: 100, search: q || undefined },
      });
      setProducts(data?.data || data?.products || []);
      setProductsTotal(typeof data?.total === "number" ? data.total : null);
    } catch { /* select stays as-is; staff can retry */ }
  }, []);

  const openPlanForm = () => {
    setPlanForm({ customer_id: "", product_id: "", cycle_days: 30, reminder_lead_days: 3 });
    setPatientSearch("");
    setProductSearch("");
    fetchPatients("");
    fetchMedicines("");
  };

  useEffect(() => {
    if (planForm) fetchPatients(debouncedPatientSearch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedPatientSearch]);
  useEffect(() => {
    if (planForm) fetchMedicines(debouncedProductSearch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedProductSearch]);

  const openWaConfirm = async (plan) => {
    setWaPlan(plan);
    setWaPreview(null);
    setWaPreviewLoading(true);
    try {
      const { data } = await axios.get(
        `/api/refills/plans/${plan.id}/whatsapp-preview`
      );
      setWaPreview(data.message || null);
    } catch {
      setWaPreview(null);
    } finally {
      setWaPreviewLoading(false);
    }
  };

  const savePlan = async () => {
    try {
      await axios.post("/api/refills/plans", {
        customer_id: Number(planForm.customer_id),
        product_id: Number(planForm.product_id),
        cycle_days: Number(planForm.cycle_days),
        reminder_lead_days: Number(planForm.reminder_lead_days),
      });
      toast.success("Refill plan saved");
      setPlanForm(null);
      await load();
    } catch (err) {
      const errs = err?.response?.data?.errors;
      toast.error(errs ? Object.values(errs).flat()[0] : err?.response?.data?.message || "Could not save plan");
    }
  };

  if (!loading && !enabled) {
    return (
      <div className={`${cardClass} max-w-xl mx-auto mt-10 text-center space-y-2`}>
        <ArrowPathIcon className="w-10 h-10 mx-auto text-teal-600" />
        <h2 className="text-base font-bold text-gray-900 dark:text-slate-100">Refill reminders are off</h2>
        <p className="text-sm text-gray-600 dark:text-slate-300">
          Enable them in Settings → Pharmacy &amp; Compliance to detect due
          refills and work the queue. Nothing is ever sent automatically.
        </p>
        <Link to="/settings#pharmacy_clinical" className={`${btn} bg-teal-600 text-white`}>Open Settings</Link>
      </div>
    );
  }

  const stat = (label, value, sub) => (
    <div className={cardClass}>
      <p className="text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400">{label}</p>
      <p className="text-2xl font-extrabold text-gray-900 dark:text-slate-100">{value}</p>
      {sub ? <p className="text-xs text-gray-500 dark:text-slate-400">{sub}</p> : null}
    </div>
  );

  return (
    <div ref={formArrowRef} className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-extrabold text-gray-900 dark:text-slate-100">Refill Reminders</h1>
          <p className="text-sm text-gray-600 dark:text-slate-300">
            {counts.overdue} overdue · {counts.due} due soon · {counts.upcoming} upcoming.
            Staff-triggered only — nothing auto-sends.
          </p>
        </div>
        <div className="flex gap-2">
          {["queue", "plans", "report"].map((t) => (
            <button key={t} onClick={() => setTab(t)}
              className={`karobar-tab ${btn} ${tab === t ? "is-active" : "bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100"}`}>
              {t === "queue" ? "Queue" : t === "plans" ? "Patient plans" : "Report"}
            </button>
          ))}
          <button onClick={openPlanForm} className={`${btn} bg-teal-600 text-white`}>
            <PlusIcon className="w-4 h-4" /> Add plan
          </button>
        </div>
      </div>

      {planForm && (
        <div className={cardClass}>
          <h3 className="text-sm font-bold mb-3 text-gray-900 dark:text-slate-100">Patient refill plan (opt-in)</h3>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div>
              <input className={`${inputClass} w-full mb-1.5`} placeholder="Search patient…"
                aria-label="Search patient" value={patientSearch}
                onChange={(e) => setPatientSearch(e.target.value)} />
              <select className={`${inputClass} w-full`} value={planForm.customer_id} aria-label="Patient"
                onChange={(e) => setPlanForm({ ...planForm, customer_id: e.target.value,
                  customer_name: customers.find((c) => String(c.id) === e.target.value)?.name || "" })}>
                <option value="">Select patient…</option>
                {planForm.customer_id && !customers.some((c) => String(c.id) === String(planForm.customer_id)) && (
                  <option value={planForm.customer_id}>{planForm.customer_name || "Selected patient"}</option>
                )}
                {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <p className="text-xs text-gray-600 dark:text-slate-400 mt-1">
                {customersTotal !== null && customersTotal > customers.length
                  ? `Showing ${customers.length} of ${customersTotal} patients — type above to search all.`
                  : `${customers.length} patients`}
              </p>
            </div>
            <div>
              <input className={`${inputClass} w-full mb-1.5`} placeholder="Search medicine…"
                aria-label="Search medicine" value={productSearch}
                onChange={(e) => setProductSearch(e.target.value)} />
              <select className={`${inputClass} w-full`} value={planForm.product_id} aria-label="Medicine"
                onChange={(e) => setPlanForm({ ...planForm, product_id: e.target.value,
                  product_name: products.find((p) => String(p.id) === e.target.value)?.name || "" })}>
                <option value="">Select medicine…</option>
                {planForm.product_id && !products.some((p) => String(p.id) === String(planForm.product_id)) && (
                  <option value={planForm.product_id}>{planForm.product_name || "Selected medicine"}</option>
                )}
                {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <p className="text-xs text-gray-600 dark:text-slate-400 mt-1">
                {productsTotal !== null && productsTotal > products.length
                  ? `Showing ${products.length} of ${productsTotal} medicines — type above to search all.`
                  : `${products.length} medicines`}
              </p>
            </div>
            <input type="number" min="3" max="180" className={inputClass} value={planForm.cycle_days}
              onChange={(e) => setPlanForm({ ...planForm, cycle_days: e.target.value })} aria-label="Cycle days" />
            <input type="number" min="0" max="30" className={inputClass} value={planForm.reminder_lead_days}
              onChange={(e) => setPlanForm({ ...planForm, reminder_lead_days: e.target.value })} aria-label="Reminder lead days" />
            <div className="flex gap-2">
              <button onClick={savePlan} className={`${btn} bg-teal-600 text-white`}>Save plan</button>
              <button onClick={() => setPlanForm(null)} className={btnGhost}>Cancel</button>
            </div>
          </div>
          <p className="text-[11px] text-gray-500 dark:text-slate-400 mt-2">Cycle days · remind days before due</p>
        </div>
      )}

      {tab === "queue" && (
        <>
          <div className="flex flex-wrap gap-2 items-center">
            {Object.entries(BUCKET_LABELS).map(([key, label]) => (
              <button key={key} onClick={() => setBucket(key)}
                className={`${btn} ${bucket === key ? "bg-gray-900 text-white dark:bg-slate-100 dark:text-slate-900" : "bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100"}`}>
                {label}
              </button>
            ))}
            <input className={`${inputClass} ml-auto w-56`} placeholder="Search patient, phone, medicine…"
              value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div className={cardClass}>
            {loading ? <p className="text-sm text-gray-500">Loading…</p>
              : queue.length === 0 ? (
                <p className="text-sm text-gray-600 dark:text-slate-300">
                  Queue clear — no refills due. Detection runs from sale history
                  (days-supply from dosage, else repeat-purchase cycle).
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="index-table w-full text-sm">
                    <thead>
                      <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-slate-400">
                        <th className="py-2 pr-3">Patient</th><th className="py-2 pr-3">Medicine</th>
                        <th className="py-2 pr-3">Last bought</th><th className="py-2 pr-3">Due</th>
                        <th className="py-2">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {queue.map((plan) => (
                        <tr key={plan.id} className="border-t border-gray-100 dark:border-slate-800">
                          <td className="py-2.5 pr-3">
                            <Link to={`/customers/${plan.customer_id}`} className="font-bold text-teal-700 dark:text-teal-300">
                              {plan.customer_name}
                            </Link>
                            <div className="text-xs text-gray-500">{plan.customer_phone || "No phone"}</div>
                          </td>
                          <td className="py-2.5 pr-3">
                            <span className="font-semibold text-gray-900 dark:text-slate-100">{plan.product_name}</span>
                            <div className="text-xs text-gray-500">
                              every {plan.cycle_days} days · stock {plan.stock_quantity ?? "—"}
                              {plan.last_reminded_at ? " · reminded" : ""}
                            </div>
                          </td>
                          <td className="py-2.5 pr-3 text-gray-700 dark:text-slate-300">
                            {plan.last_purchase_date || "—"}
                            {plan.last_posted_number ? <div className="text-xs text-gray-500">{plan.last_posted_number}</div> : null}
                          </td>
                          <td className="py-2.5 pr-3">
                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                              plan.bucket === "overdue"
                                ? "bg-red-100 text-red-900 dark:bg-red-900/50 dark:text-red-100"
                                : plan.bucket === "due"
                                  ? "bg-amber-100 text-amber-900 dark:bg-amber-900/50 dark:text-amber-100"
                                  : "bg-gray-100 text-gray-800 dark:bg-slate-800 dark:text-slate-200"}`}>
                              {dueLabel(plan)}
                            </span>
                            <div className="text-xs text-gray-500 mt-0.5">{plan.next_due_date}</div>
                          </td>
                          <td className="py-2.5">
                            <div className="flex flex-wrap gap-1.5">
                              <button disabled={busyId === plan.id || !plan.customer_phone}
                                onClick={() => openWaConfirm(plan)}
                                className={`${btn} bg-emerald-600 text-white`}>
                                <ChatBubbleLeftRightIcon className="w-4 h-4" /> WhatsApp
                              </button>
                              <button disabled={busyId === plan.id} onClick={() => reorder(plan)}
                                className={`${btn} bg-teal-600 text-white`}>
                                <ShoppingCartIcon className="w-4 h-4" /> Reorder
                              </button>
                              <button disabled={busyId === plan.id} onClick={() => act(plan, "call")} className={btnGhost}>
                                <PhoneIcon className="w-4 h-4" /> Call
                              </button>
                              <button disabled={busyId === plan.id} onClick={() => act(plan, "snooze", { days: 7 })} className={btnGhost}>
                                <HistoryIcon className="w-4 h-4" /> Snooze 7d
                              </button>
                              <button disabled={busyId === plan.id} onClick={() => act(plan, "refilled_elsewhere")} className={btnGhost}>
                                <CheckCircleIcon className="w-4 h-4" /> Refilled elsewhere
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
          </div>
        </>
      )}

      {tab === "plans" && (
        <div className={cardClass}>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-slate-400">
                  <th className="py-2 pr-3">Patient</th><th className="py-2 pr-3">Medicine</th>
                  <th className="py-2 pr-3">Cycle</th><th className="py-2 pr-3">Next due</th>
                  <th className="py-2 pr-3">Status</th><th className="py-2">Actions</th>
                </tr>
              </thead>
              <tbody>
                {plans.map((plan) => (
                  <tr key={plan.id} className="border-t border-gray-100 dark:border-slate-800">
                    <td className="py-2.5 pr-3 font-semibold text-gray-900 dark:text-slate-100">{plan.customer_name}</td>
                    <td className="py-2.5 pr-3 text-gray-700 dark:text-slate-300">{plan.product_name}</td>
                    <td className="py-2.5 pr-3">{plan.cycle_days}d ({plan.source})</td>
                    <td className="py-2.5 pr-3">{plan.next_due_date || "—"}</td>
                    <td className="py-2.5 pr-3 capitalize">{plan.status.replace("_", " ")}</td>
                    <td className="py-2.5">
                      <div className="flex gap-1.5">
                        {plan.status === "active"
                          ? <button className={btnGhost} onClick={() => act(plan, "pause")}>Pause</button>
                          : <button className={btnGhost} onClick={() => act(plan, "resume")}>Resume</button>}
                        {plan.status !== "opted_out"
                          && <button className={btnGhost} onClick={() => act(plan, "opt_out")}>Opt out</button>}
                      </div>
                    </td>
                  </tr>
                ))}
                {plans.length === 0 && (
                  <tr><td colSpan="6" className="py-4 text-gray-500">No refill plans yet — detection creates them from repeat sales, or add one above.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "report" && report && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {stat("Due soon", report.due, `${report.overdue} overdue · ${report.upcoming} upcoming`)}
            {stat("Reminded (30d)", report.reminded, `${report.called} calls logged`)}
            {stat("Converted", report.converted, `${report.conversion_percent}% of reminded`)}
            {stat("Revenue recovered", `Rs. ${Number(report.revenue_recovered).toLocaleString()}`, `${report.reordered} reorder drafts`)}
          </div>
          <div className="grid md:grid-cols-2 gap-3">
            <div className={cardClass}>
              <h3 className="text-sm font-bold mb-2 text-gray-900 dark:text-slate-100">
                <ChartBarIcon className="w-4 h-4 inline mr-1" /> Top due medicines
              </h3>
              {(report.top_due_products || []).map((r) => (
                <div key={r.product_name} className="flex justify-between text-sm py-1 border-t border-gray-100 dark:border-slate-800">
                  <span>{r.product_name}</span><span className="font-bold">{r.due_count}</span>
                </div>
              ))}
              {!(report.top_due_products || []).length && <p className="text-sm text-gray-500">Nothing due.</p>}
            </div>
            <div className={cardClass}>
              <h3 className="text-sm font-bold mb-2 text-gray-900 dark:text-slate-100">
                Lapsed patients ({report.lapsed})
              </h3>
              {(report.lapsed_patients || []).map((p) => (
                <div key={p.plan_id} className="flex justify-between text-sm py-1 border-t border-gray-100 dark:border-slate-800">
                  <span>{p.customer_name} — {p.product_name}</span>
                  <span className="font-bold text-red-700 dark:text-red-300">{p.days_overdue}d</span>
                </div>
              ))}
              {!(report.lapsed_patients || []).length && <p className="text-sm text-gray-500">No lapsed patients.</p>}
            </div>
          </div>
        </div>
      )}

      <WhatsAppSendConfirm
        open={Boolean(waPlan)}
        title="Send WhatsApp refill reminder?"
        recipients={waPlan ? [{
          name: waPlan.customer_name,
          phone: waPlan.customer_phone || "",
          detail: waPlan.product_name,
        }] : []}
        previewMessage={waPreview}
        previewLoading={waPreviewLoading}
        sending={Boolean(waPlan && busyId === waPlan.id)}
        confirmLabel="Send reminder"
        onCancel={() => setWaPlan(null)}
        onConfirm={async () => {
          const plan = waPlan;
          setWaPlan(null);
          await act(plan, "whatsapp");
        }}
      />
    </div>
  );
}

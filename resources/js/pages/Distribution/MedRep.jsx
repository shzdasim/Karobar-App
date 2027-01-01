// Med Reps & Doctors / SPO Orders — Distribution Module 3 (proposal
// row 3): med rep + doctor masters with customer/company/rep links,
// field visits (sample lines are a placeholder only — no stock is
// deducted until the Samples module links them), SPO orders that move
// no stock/money until converted to a sale invoice exactly once, and
// rep/doctor/company/SPO reports with commission estimate + Excel/CSV.
// Graphite Signal, Tabler icons, layman words, keyboard first
// (Ctrl+Alt+N new, Esc closes dialogs). No sample data — empty
// states until the shop adds its own reps/doctors.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconStethoscope as StethoscopeIcon,
  IconUsers as UsersIcon,
  IconCalendarEvent as VisitIcon,
  IconClipboardList as SpoIcon,
  IconChartBar as ReportIcon,
  IconPlus as PlusIcon,
  IconPencil as EditIcon,
  IconTrash as TrashIcon,
  IconX as CloseIcon,
  IconDownload as DownloadIcon,
  IconRefresh as RefreshIcon,
  IconAlertTriangle as AlertIcon,
  IconArrowsExchange as ConvertIcon,
  IconBan as CancelIcon,
} from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import {
  SPO_STATUS_LABELS, SPO_STATUS_TONES, asList,
  parseMedrepMigrationPaste, spoLineTotals, spoTotals,
} from "@/utils/distributionMedRep.js";

const todayStr = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${todayStr().slice(0, 8)}01`;
const errMsg = (err, fallback) =>
  err?.response?.data?.message || err?.message || fallback;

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

function EmptyState({ title, hint }) {
  return (
    <div className="py-10 text-center">
      <p className="text-sm font-semibold">{title}</p>
      {hint && <p className={`${muted} mt-1`}>{hint}</p>}
    </div>
  );
}

function Modal({ title, onClose, children, wide = false }) {
  const ref = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    ref.current?.querySelector("input, select, textarea")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-4 overflow-y-auto"
      role="dialog" aria-modal="true" aria-label={title}>
      <div ref={ref} className={`w-full ${wide ? "max-w-3xl" : "max-w-xl"} rounded-[5px] bg-white dark:bg-slate-800 shadow-xl my-8`}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 dark:border-slate-700">
          <h3 className="text-base font-bold">{title}</h3>
          <button type="button" className={btn} onClick={onClose} aria-label="Close (Esc)">
            <CloseIcon className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  );
}

function Field({ label, children, hint }) {
  return (
    <div>
      <label className={labelCls}>{label}</label>
      {children}
      {hint && <p className={`${muted} mt-1`}>{hint}</p>}
    </div>
  );
}

function Select({ value, onChange, options, placeholder }) {
  return (
    <select className={inputCls} value={value ?? ""} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {(options || []).map((o) => (
        <option key={o.id} value={o.id}>{o.label || o.name}</option>
      ))}
    </select>
  );
}

// Product search picker for SPO/sample lines. This is a plain list
// picker for orders — the invoice product search modal is untouched.
function ProductPicker({ onPick }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState([]);
  const timer = useRef(null);
  const search = (value) => {
    setQ(value);
    clearTimeout(timer.current);
    if (!value.trim()) { setResults([]); return; }
    timer.current = setTimeout(() => {
      axios.get(`/api/products/search?q=${encodeURIComponent(value.trim())}&limit=20`)
        .then(({ data }) => setResults(asList(data)))
        .catch(() => setResults([]));
    }, 250);
  };
  return (
    <div className="relative">
      <input className={inputCls} value={q} placeholder="Type product name to add…"
        onChange={(e) => search(e.target.value)} aria-label="Search product" />
      {results.length > 0 && (
        <ul className="absolute z-10 mt-1 w-full max-h-56 overflow-y-auto rounded-[5px] border border-gray-200 dark:border-slate-600 bg-white dark:bg-slate-800 shadow-lg">
          {results.map((p) => (
            <li key={p.id}>
              <button type="button"
                className="w-full text-left px-3 py-2 text-sm hover:bg-cyan-50 dark:hover:bg-slate-700"
                onClick={() => { onPick(p); setQ(""); setResults([]); }}>
                {p.name}
                <span className={`${muted} ml-2`}>
                  pack {p.pack_size || 1} · stock {p.quantity ?? 0}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const TABS = [
  { id: "reps", label: "Med Reps", icon: UsersIcon },
  { id: "doctors", label: "Doctors", icon: StethoscopeIcon },
  { id: "visits", label: "Visits", icon: VisitIcon },
  { id: "spo", label: "SPO Orders", icon: SpoIcon },
  { id: "reports", label: "Reports", icon: ReportIcon },
];

export default function MedRepPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = TABS.some((t) => t.id === searchParams.get("tab"))
    ? searchParams.get("tab") : "reps";
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const money = useCallback((v) => formatCurrency(Number(v || 0)), [formatCurrency]);
  const canManage = has("distribution.medrep") || has("distribution.medrep.manage")
    || has("distribution.manage");
  const canConvert = has("distribution.medrep") || has("distribution.medrep.convert")
    || has("distribution.medrep.manage") || has("distribution.manage");

  const [loading, setLoading] = useState(true);
  const [apiAbsent, setApiAbsent] = useState(false);
  const [reps, setReps] = useState([]);
  const [doctors, setDoctors] = useState([]);
  const [visits, setVisits] = useState([]);
  const [spos, setSpos] = useState([]);
  const [lookups, setLookups] = useState({
    companies: [], towns: [], zones: [], blocks: [], customers: [],
  });
  const [search, setSearch] = useState("");
  const [spoStatus, setSpoStatus] = useState("");
  const [dialog, setDialog] = useState(null); // {kind, row?}
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [repsRes, doctorsRes, visitsRes, sposRes] = await Promise.all([
        axios.get("/api/distribution/med-reps"),
        axios.get("/api/distribution/doctors"),
        axios.get("/api/distribution/visits"),
        axios.get("/api/distribution/spo-orders"),
      ]);
      setReps(asList(repsRes.data));
      setDoctors(asList(doctorsRes.data));
      setVisits(asList(visitsRes.data));
      setSpos(asList(sposRes.data));
      setApiAbsent(false);
    } catch (err) {
      if (!err?.response || [404, 501].includes(err.response.status)) {
        setApiAbsent(true);
      } else {
        toast.error(errMsg(err, "Could not load med reps / doctors."));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    let alive = true;
    Promise.allSettled([
      axios.get("/api/distribution/companies"),
      axios.get("/api/distribution/towns"),
      axios.get("/api/distribution/zones"),
      axios.get("/api/distribution/blocks"),
      axios.get("/api/customers?per_page=1000"),
    ]).then(([companies, towns, zones, blocks, customers]) => {
      if (!alive) return;
      setLookups({
        companies: companies.status === "fulfilled" ? asList(companies.value.data) : [],
        towns: towns.status === "fulfilled" ? asList(towns.value.data) : [],
        zones: zones.status === "fulfilled" ? asList(zones.value.data) : [],
        blocks: blocks.status === "fulfilled" ? asList(blocks.value.data) : [],
        customers: customers.status === "fulfilled" ? asList(customers.value.data) : [],
      });
    });
    return () => { alive = false; };
  }, []);

  // Quick-create deep links from the sidebar / Alt+K (?new=1).
  useEffect(() => {
    if (searchParams.get("new") === "1" && canManage) {
      const kind = { reps: "rep", doctors: "doctor", visits: "visit", spo: "spo" }[tab];
      if (kind) setDialog({ kind });
      const next = new URLSearchParams(searchParams);
      next.delete("new");
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.ctrlKey && e.altKey && e.key.toLowerCase() === "n" && canManage) {
        e.preventDefault();
        const kind = { reps: "rep", doctors: "doctor", visits: "visit", spo: "spo" }[tab];
        if (kind) setDialog({ kind });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab, canManage]);

  const setTab = (id) => {
    const next = new URLSearchParams(searchParams);
    next.set("tab", id);
    setSearchParams(next);
  };

  const save = async (fn, successMsg) => {
    setSaving(true);
    try {
      await fn();
      toast.success(successMsg);
      setDialog(null);
      await load();
    } catch (err) {
      toast.error(errMsg(err, "Could not save. Check the form and try again."));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (path, label) => {
    if (!window.confirm(`Delete ${label}? This cannot be undone.`)) return;
    try {
      await axios.delete(path);
      toast.success("Deleted.");
      await load();
    } catch (err) {
      toast.error(errMsg(err, "Could not delete."));
    }
  };

  const filteredReps = useMemo(() => reps.filter((r) =>
    !search || `${r.name} ${r.code || ""} ${r.phone || ""}`.toLowerCase()
      .includes(search.toLowerCase())), [reps, search]);
  const filteredDoctors = useMemo(() => doctors.filter((d) =>
    !search || `${d.name} ${d.clinic || ""} ${d.pmdc_no || ""}`.toLowerCase()
      .includes(search.toLowerCase())), [doctors, search]);
  const filteredSpos = useMemo(() => spos.filter((s) =>
    (!spoStatus || s.status === spoStatus)
    && (!search || `${s.spo_number || ""} ${s.customer_name || ""}`.toLowerCase()
      .includes(search.toLowerCase()))), [spos, spoStatus, search]);

  const newLabel = {
    reps: "Add Med Rep", doctors: "Add Doctor",
    visits: "Record Visit", spo: "New SPO Order",
  }[tab];

  return (
    <div className="p-4 space-y-4" data-medrep-page>
      <div className="flex flex-wrap items-center gap-3">
        <span className="p-2 rounded-[5px] bg-[#0e7490] text-white">
          <StethoscopeIcon className="w-6 h-6" aria-hidden="true" />
        </span>
        <div className="flex-1 min-w-[220px]">
          <h2 className="text-xl font-bold">Med Reps &amp; Doctors</h2>
          <p className={muted}>
            Field reps, doctors/clinics, visits and SPO orders. An SPO
            moves no stock or money until it converts to an invoice.
          </p>
        </div>
        <button type="button" className={btn} onClick={load}>
          <RefreshIcon className="w-4 h-4" aria-hidden="true" /> Refresh
        </button>
        {canManage && newLabel && (
          <button type="button" className={btnPrimary}
            onClick={() => setDialog({ kind: { reps: "rep", doctors: "doctor", visits: "visit", spo: "spo" }[tab] })}>
            <PlusIcon className="w-4 h-4" aria-hidden="true" /> {newLabel}
          </button>
        )}
      </div>

      {apiAbsent && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-[5px] border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 px-4 py-3">
          <AlertIcon className="w-5 h-5 text-amber-600 shrink-0" aria-hidden="true" />
          <p className="text-sm flex-1 min-w-[220px]">
            <b>Med Reps &amp; Doctors is not available on this server yet.</b>{" "}
            Nothing below is real data — it will appear once the server is updated.
          </p>
          <button type="button" className={btn} onClick={load}>Try again</button>
        </div>
      )}

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Med rep sections">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id}
            className={tab === t.id ? btnPrimary : btn} onClick={() => setTab(t.id)}>
            <t.icon className="w-4 h-4" aria-hidden="true" /> {t.label}
          </button>
        ))}
        {tab !== "reports" && (
          <input className={`${inputCls} !w-56 ml-auto`} placeholder="Search…"
            value={search} onChange={(e) => setSearch(e.target.value)}
            aria-label="Search this list" />
        )}
      </div>

      {loading ? (
        <div className={cardCls}><EmptyState title="Loading…" /></div>
      ) : (
        <>
          {tab === "reps" && (
            <div className={`${cardCls} !p-0 overflow-x-auto`}>
              {filteredReps.length === 0 ? (
                <EmptyState title="No med reps yet"
                  hint="Add your own field reps — nothing is pre-loaded." />
              ) : (
                <table className="w-full">
                  <thead><tr>
                    <th className={thCls}>Med Rep</th><th className={thCls}>Company</th>
                    <th className={thCls}>Territory / Town</th>
                    <th className={thCls}>Commission %</th>
                    <th className={thCls}>Doctors</th><th className={thCls}>Visits</th>
                    <th className={thCls}>SPOs</th><th className={thCls}>Status</th>
                    <th className={thCls}>Actions</th>
                  </tr></thead>
                  <tbody>
                    {filteredReps.map((r) => (
                      <tr key={r.id}>
                        <td className={tdCls}>
                          <b>{r.name}</b>
                          <div className={muted}>{[r.code, r.phone].filter(Boolean).join(" · ")}</div>
                        </td>
                        <td className={tdCls}>{r.company_name || "—"}</td>
                        <td className={tdCls}>
                          {[r.territory, r.town_name, r.block_name, r.zone_name]
                            .filter(Boolean).join(" › ") || "—"}
                        </td>
                        <td className={tdNum}>
                          {r.commission_percent === null || r.commission_percent === undefined
                            ? "Settings default" : `${r.commission_percent}%`}
                        </td>
                        <td className={tdNum}>{r.doctors_count}</td>
                        <td className={tdNum}>{r.visits_count}</td>
                        <td className={tdNum}>{r.spo_count}</td>
                        <td className={tdCls}>
                          <Badge tone={r.is_active ? "green" : "gray"}>
                            {r.is_active ? "Active" : "Inactive"}
                          </Badge>
                        </td>
                        <td className={`${tdCls} whitespace-nowrap`}>
                          {canManage && (
                            <>
                              <button type="button" className={btn} aria-label={`Edit ${r.name}`}
                                onClick={() => setDialog({ kind: "rep", row: r })}>
                                <EditIcon className="w-4 h-4" aria-hidden="true" />
                              </button>{" "}
                              <button type="button" className={btn} aria-label={`Delete ${r.name}`}
                                onClick={() => remove(`/api/distribution/med-reps/${r.id}`, r.name)}>
                                <TrashIcon className="w-4 h-4" aria-hidden="true" />
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === "doctors" && (
            <div className={`${cardCls} !p-0 overflow-x-auto`}>
              {filteredDoctors.length === 0 ? (
                <EmptyState title="No doctors yet"
                  hint="Add doctors/clinics and link their pharmacies, companies and reps." />
              ) : (
                <table className="w-full">
                  <thead><tr>
                    <th className={thCls}>Doctor</th><th className={thCls}>Clinic</th>
                    <th className={thCls}>Town</th><th className={thCls}>Linked</th>
                    <th className={thCls}>Visits</th><th className={thCls}>SPOs</th>
                    <th className={thCls}>Status</th><th className={thCls}>Actions</th>
                  </tr></thead>
                  <tbody>
                    {filteredDoctors.map((d) => (
                      <tr key={d.id}>
                        <td className={tdCls}>
                          <b>{d.name}</b>
                          <div className={muted}>
                            {[d.pmdc_no ? `PMDC ${d.pmdc_no}` : null, d.phone]
                              .filter(Boolean).join(" · ")}
                          </div>
                        </td>
                        <td className={tdCls}>{d.clinic || "—"}</td>
                        <td className={tdCls}>
                          {[d.town_name, d.block_name, d.zone_name]
                            .filter(Boolean).join(" › ") || "—"}
                        </td>
                        <td className={tdCls}>
                          <div className={muted}>
                            {(d.customers || []).map((c) => c.name).join(", ") || "No pharmacy"}
                          </div>
                          <div className={muted}>
                            {[(d.companies || []).map((c) => c.name).join(", "),
                              (d.med_reps || []).map((r) => r.name).join(", ")]
                              .filter(Boolean).join(" · ") || "—"}
                          </div>
                        </td>
                        <td className={tdNum}>{d.visits_count}</td>
                        <td className={tdNum}>{d.spo_count}</td>
                        <td className={tdCls}>
                          <Badge tone={d.is_active ? "green" : "gray"}>
                            {d.is_active ? "Active" : "Inactive"}
                          </Badge>
                        </td>
                        <td className={`${tdCls} whitespace-nowrap`}>
                          {canManage && (
                            <>
                              <button type="button" className={btn} aria-label={`Edit ${d.name}`}
                                onClick={() => setDialog({ kind: "doctor", row: d })}>
                                <EditIcon className="w-4 h-4" aria-hidden="true" />
                              </button>{" "}
                              <button type="button" className={btn} aria-label={`Delete ${d.name}`}
                                onClick={() => remove(`/api/distribution/doctors/${d.id}`, d.name)}>
                                <TrashIcon className="w-4 h-4" aria-hidden="true" />
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === "visits" && (
            <div className={`${cardCls} !p-0 overflow-x-auto`}>
              {visits.length === 0 ? (
                <EmptyState title="No visits recorded yet"
                  hint="Record a rep visit to a doctor or pharmacy. Sample lines are recorded only — no stock is deducted." />
              ) : (
                <table className="w-full">
                  <thead><tr>
                    <th className={thCls}>Date</th><th className={thCls}>Med Rep</th>
                    <th className={thCls}>Doctor / Customer</th>
                    <th className={thCls}>Purpose</th><th className={thCls}>Outcome</th>
                    <th className={thCls}>Samples</th><th className={thCls}>Next visit</th>
                    <th className={thCls}>Actions</th>
                  </tr></thead>
                  <tbody>
                    {visits.map((v) => (
                      <tr key={v.id}>
                        <td className={tdCls}>{v.visit_date}</td>
                        <td className={tdCls}>{v.med_rep_name || "—"}</td>
                        <td className={tdCls}>
                          {v.doctor_name
                            ? `${v.doctor_name}${v.doctor_clinic ? ` (${v.doctor_clinic})` : ""}`
                            : v.customer_name || "—"}
                        </td>
                        <td className={tdCls}>{v.purpose || "—"}</td>
                        <td className={tdCls}>{v.outcome || "—"}</td>
                        <td className={tdCls}>
                          {(v.samples || []).length === 0 ? "—" : (
                            <>
                              {(v.samples || []).map((s) => (
                                <div key={s.id} className={muted}>
                                  {s.product_name} × {s.qty}
                                  {s.batch_number ? ` (${s.batch_number})` : ""}
                                </div>
                              ))}
                              <Badge tone="amber">Recorded only — no stock deducted</Badge>
                            </>
                          )}
                        </td>
                        <td className={tdCls}>{v.next_visit_date || "—"}</td>
                        <td className={`${tdCls} whitespace-nowrap`}>
                          {canManage && (
                            <>
                              <button type="button" className={btn} aria-label="Edit visit"
                                onClick={() => setDialog({ kind: "visit", row: v })}>
                                <EditIcon className="w-4 h-4" aria-hidden="true" />
                              </button>{" "}
                              <button type="button" className={btn} aria-label="Delete visit"
                                onClick={() => remove(`/api/distribution/visits/${v.id}`, "this visit")}>
                                <TrashIcon className="w-4 h-4" aria-hidden="true" />
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === "spo" && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                {["", "draft", "confirmed", "converted", "cancelled"].map((s) => (
                  <button key={s || "all"} type="button"
                    className={spoStatus === s ? btnPrimary : btn}
                    onClick={() => setSpoStatus(s)}>
                    {s ? SPO_STATUS_LABELS[s] : "All"}
                  </button>
                ))}
              </div>
              <div className={`${cardCls} !p-0 overflow-x-auto`}>
                {filteredSpos.length === 0 ? (
                  <EmptyState title="No SPO orders yet"
                    hint="An SPO is an order from a rep/doctor — stock and money move only when it converts to an invoice." />
                ) : (
                  <table className="w-full">
                    <thead><tr>
                      <th className={thCls}>SPO</th><th className={thCls}>Customer</th>
                      <th className={thCls}>Doctor / Rep</th><th className={thCls}>Company</th>
                      <th className={thCls}>Lines</th><th className={thCls}>Total</th>
                      <th className={thCls}>Status</th><th className={thCls}>Actions</th>
                    </tr></thead>
                    <tbody>
                      {filteredSpos.map((s) => (
                        <tr key={s.id}>
                          <td className={tdCls}>
                            <b>{s.spo_number}</b>
                            <div className={muted}>{s.order_date}</div>
                          </td>
                          <td className={tdCls}>{s.customer_name}</td>
                          <td className={tdCls}>
                            {[s.doctor_name, s.med_rep_name].filter(Boolean).join(" · ") || "—"}
                          </td>
                          <td className={tdCls}>{s.company_name || "—"}</td>
                          <td className={tdNum}>{(s.lines || []).length}</td>
                          <td className={tdNum}>{money(s.total)}</td>
                          <td className={tdCls}>
                            <Badge tone={SPO_STATUS_TONES[s.status]}>
                              {SPO_STATUS_LABELS[s.status] || s.status}
                            </Badge>
                            {s.sale_invoice_number && (
                              <div className={muted}>Invoice {s.sale_invoice_number}</div>
                            )}
                          </td>
                          <td className={`${tdCls} whitespace-nowrap`}>
                            {canManage && ["draft", "confirmed"].includes(s.status) && (
                              <>
                                <button type="button" className={btn} aria-label={`Edit ${s.spo_number}`}
                                  onClick={() => setDialog({ kind: "spo", row: s })}>
                                  <EditIcon className="w-4 h-4" aria-hidden="true" />
                                </button>{" "}
                                <button type="button" className={btn} aria-label={`Cancel ${s.spo_number}`}
                                  onClick={() => {
                                    if (window.confirm(`Cancel ${s.spo_number}?`)) {
                                      save(() => axios.post(`/api/distribution/spo-orders/${s.id}/cancel`, {}),
                                        "SPO cancelled.");
                                    }
                                  }}>
                                  <CancelIcon className="w-4 h-4" aria-hidden="true" />
                                </button>{" "}
                              </>
                            )}
                            {canConvert && ["draft", "confirmed"].includes(s.status) && (
                              <button type="button" className={btnPrimary}
                                onClick={() => {
                                  if (window.confirm(
                                    `Convert ${s.spo_number} (${money(s.total)}) to a sale invoice? Stock will deduct and ${s.customer_name} will owe this amount.`)) {
                                    save(() => axios.post(`/api/distribution/spo-orders/${s.id}/convert`, {}),
                                      "SPO converted to invoice.");
                                  }
                                }}>
                                <ConvertIcon className="w-4 h-4" aria-hidden="true" /> Convert
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {tab === "reports" && (
            <ReportsTab money={money} canManage={canManage} onImported={load} />
          )}
        </>
      )}

      {dialog?.kind === "rep" && (
        <RepDialog row={dialog.row} lookups={lookups} saving={saving}
          onClose={() => setDialog(null)}
          onSave={(body) => save(
            () => (dialog.row
              ? axios.put(`/api/distribution/med-reps/${dialog.row.id}`, body)
              : axios.post("/api/distribution/med-reps", body)),
            dialog.row ? "Med rep updated." : "Med rep added.")} />
      )}
      {dialog?.kind === "doctor" && (
        <DoctorDialog row={dialog.row} lookups={lookups} reps={reps} saving={saving}
          onClose={() => setDialog(null)}
          onSave={(body) => save(
            () => (dialog.row
              ? axios.put(`/api/distribution/doctors/${dialog.row.id}`, body)
              : axios.post("/api/distribution/doctors", body)),
            dialog.row ? "Doctor updated." : "Doctor added.")} />
      )}
      {dialog?.kind === "visit" && (
        <VisitDialog row={dialog.row} lookups={lookups} reps={reps} doctors={doctors}
          saving={saving} onClose={() => setDialog(null)}
          onSave={(body) => save(
            () => (dialog.row
              ? axios.put(`/api/distribution/visits/${dialog.row.id}`, body)
              : axios.post("/api/distribution/visits", body)),
            dialog.row ? "Visit updated." : "Visit recorded.")} />
      )}
      {dialog?.kind === "spo" && (
        <SpoDialog row={dialog.row} lookups={lookups} reps={reps} doctors={doctors}
          money={money} saving={saving} onClose={() => setDialog(null)}
          onSave={(body) => save(
            () => (dialog.row
              ? axios.put(`/api/distribution/spo-orders/${dialog.row.id}`, body)
              : axios.post("/api/distribution/spo-orders", body)),
            dialog.row ? "SPO updated." : "SPO order created — no stock moved yet.")} />
      )}
    </div>
  );
}

function DialogActions({ saving, onClose, submitLabel }) {
  return (
    <div className="flex justify-end gap-2 pt-2">
      <button type="button" className={btn} onClick={onClose}>Cancel (Esc)</button>
      <button type="submit" className={btnPrimary} disabled={saving}>
        {saving ? "Saving…" : submitLabel}
      </button>
    </div>
  );
}

function RepDialog({ row, lookups, saving, onClose, onSave }) {
  const [form, setForm] = useState({
    name: row?.name || "", code: row?.code || "", phone: row?.phone || "",
    company_id: row?.company_id || "", territory: row?.territory || "",
    zone_id: row?.zone_id || "", block_id: row?.block_id || "",
    town_id: row?.town_id || "",
    commission_percent: row?.commission_percent ?? "",
    is_active: row ? Boolean(row.is_active) : true,
    notes: row?.notes || "",
  });
  const set = (k) => (v) => setForm((s) => ({ ...s, [k]: v }));
  return (
    <Modal title={row ? "Edit Med Rep" : "Add Med Rep"} onClose={onClose}>
      <form className="grid grid-cols-1 sm:grid-cols-2 gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            ...form,
            company_id: form.company_id || null, zone_id: form.zone_id || null,
            block_id: form.block_id || null, town_id: form.town_id || null,
            commission_percent: form.commission_percent === ""
              ? null : Number(form.commission_percent),
          });
        }}>
        <Field label="Name *">
          <input className={inputCls} required value={form.name}
            onChange={(e) => set("name")(e.target.value)} />
        </Field>
        <Field label="Code">
          <input className={inputCls} value={form.code}
            onChange={(e) => set("code")(e.target.value)} />
        </Field>
        <Field label="Phone">
          <input className={inputCls} value={form.phone}
            onChange={(e) => set("phone")(e.target.value)} />
        </Field>
        <Field label="Company">
          <Select value={form.company_id} onChange={set("company_id")}
            options={lookups.companies} placeholder="Select company (optional)" />
        </Field>
        <Field label="Territory">
          <input className={inputCls} value={form.territory}
            placeholder="e.g. North side bazaars"
            onChange={(e) => set("territory")(e.target.value)} />
        </Field>
        <Field label="Commission % (own)"
          hint="Empty = use the Settings default for the estimate report.">
          <input className={inputCls} type="number" min="0" max="100" step="0.25"
            value={form.commission_percent}
            onChange={(e) => set("commission_percent")(e.target.value)} />
        </Field>
        <Field label="Zone">
          <Select value={form.zone_id} onChange={set("zone_id")}
            options={lookups.zones} placeholder="Select zone (optional)" />
        </Field>
        <Field label="Block">
          <Select value={form.block_id} onChange={set("block_id")}
            options={lookups.blocks} placeholder="Select block (optional)" />
        </Field>
        <Field label="Town">
          <Select value={form.town_id} onChange={set("town_id")}
            options={lookups.towns} placeholder="Select town (optional)" />
        </Field>
        <Field label="Active">
          <label className="flex items-center gap-2 text-sm py-2">
            <input type="checkbox" checked={form.is_active}
              onChange={(e) => set("is_active")(e.target.checked)} />
            Active rep
          </label>
        </Field>
        <div className="sm:col-span-2">
          <DialogActions saving={saving} onClose={onClose}
            submitLabel={row ? "Save Changes" : "Add Med Rep"} />
        </div>
      </form>
    </Modal>
  );
}

function MultiPick({ options, value, onChange }) {
  const toggle = (id) => {
    const set = new Set(value.map(String));
    if (set.has(String(id))) set.delete(String(id)); else set.add(String(id));
    onChange([...set].map(Number));
  };
  if (!options.length) return <p className={muted}>None available yet.</p>;
  return (
    <div className="max-h-28 overflow-y-auto rounded-[5px] border border-gray-200 dark:border-slate-600 p-2 space-y-1">
      {options.map((o) => (
        <label key={o.id} className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={value.map(String).includes(String(o.id))}
            onChange={() => toggle(o.id)} />
          {o.name}
        </label>
      ))}
    </div>
  );
}

function DoctorDialog({ row, lookups, reps, saving, onClose, onSave }) {
  const [form, setForm] = useState({
    name: row?.name || "", clinic: row?.clinic || "", phone: row?.phone || "",
    pmdc_no: row?.pmdc_no || "", town_id: row?.town_id || "",
    zone_id: row?.zone_id || "", block_id: row?.block_id || "",
    is_active: row ? Boolean(row.is_active) : true,
    customer_ids: row?.customer_ids || [],
    company_ids: row?.company_ids || [],
    med_rep_ids: row?.med_rep_ids || [],
  });
  const set = (k) => (v) => setForm((s) => ({ ...s, [k]: v }));
  return (
    <Modal title={row ? "Edit Doctor" : "Add Doctor"} onClose={onClose} wide>
      <form className="grid grid-cols-1 sm:grid-cols-2 gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            ...form,
            town_id: form.town_id || null, zone_id: form.zone_id || null,
            block_id: form.block_id || null,
          });
        }}>
        <Field label="Doctor name *">
          <input className={inputCls} required value={form.name}
            onChange={(e) => set("name")(e.target.value)} />
        </Field>
        <Field label="Clinic / Hospital">
          <input className={inputCls} value={form.clinic}
            onChange={(e) => set("clinic")(e.target.value)} />
        </Field>
        <Field label="Phone">
          <input className={inputCls} value={form.phone}
            onChange={(e) => set("phone")(e.target.value)} />
        </Field>
        <Field label="PMDC No. (optional)">
          <input className={inputCls} value={form.pmdc_no}
            onChange={(e) => set("pmdc_no")(e.target.value)} />
        </Field>
        <Field label="Town">
          <Select value={form.town_id} onChange={set("town_id")}
            options={lookups.towns} placeholder="Select town (optional)" />
        </Field>
        <Field label="Zone / Block">
          <div className="grid grid-cols-2 gap-2">
            <Select value={form.zone_id} onChange={set("zone_id")}
              options={lookups.zones} placeholder="Zone" />
            <Select value={form.block_id} onChange={set("block_id")}
              options={lookups.blocks} placeholder="Block" />
          </div>
        </Field>
        <Field label="Linked pharmacies (customers)">
          <MultiPick options={lookups.customers} value={form.customer_ids}
            onChange={set("customer_ids")} />
        </Field>
        <Field label="Linked companies">
          <MultiPick options={lookups.companies} value={form.company_ids}
            onChange={set("company_ids")} />
        </Field>
        <Field label="Linked med reps">
          <MultiPick options={reps} value={form.med_rep_ids}
            onChange={set("med_rep_ids")} />
        </Field>
        <Field label="Active">
          <label className="flex items-center gap-2 text-sm py-2">
            <input type="checkbox" checked={form.is_active}
              onChange={(e) => set("is_active")(e.target.checked)} />
            Active doctor
          </label>
        </Field>
        <div className="sm:col-span-2">
          <DialogActions saving={saving} onClose={onClose}
            submitLabel={row ? "Save Changes" : "Add Doctor"} />
        </div>
      </form>
    </Modal>
  );
}

function VisitDialog({ row, lookups, reps, doctors, saving, onClose, onSave }) {
  const [form, setForm] = useState({
    visit_date: row?.visit_date || todayStr(),
    med_rep_id: row?.med_rep_id || "", doctor_id: row?.doctor_id || "",
    customer_id: row?.customer_id || "", purpose: row?.purpose || "",
    outcome: row?.outcome || "", next_visit_date: row?.next_visit_date || "",
    notes: row?.notes || "",
    samples: (row?.samples || []).map((s) => ({
      product_id: s.product_id, product_name: s.product_name, qty: s.qty,
      batch_number: s.batch_number || "", expiry_date: s.expiry_date || "",
    })),
  });
  const set = (k) => (v) => setForm((s) => ({ ...s, [k]: v }));
  const setSample = (i, patch) => setForm((s) => ({
    ...s, samples: s.samples.map((x, j) => (j === i ? { ...x, ...patch } : x)),
  }));
  return (
    <Modal title={row ? "Edit Visit" : "Record Visit"} onClose={onClose} wide>
      <form className="grid grid-cols-1 sm:grid-cols-2 gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            ...form,
            med_rep_id: form.med_rep_id || null,
            doctor_id: form.doctor_id || null,
            customer_id: form.customer_id || null,
            next_visit_date: form.next_visit_date || null,
          });
        }}>
        <Field label="Visit date">
          <input className={inputCls} type="date" value={form.visit_date}
            onChange={(e) => set("visit_date")(e.target.value)} />
        </Field>
        <Field label="Med Rep">
          <Select value={form.med_rep_id} onChange={set("med_rep_id")}
            options={reps} placeholder="Select med rep" />
        </Field>
        <Field label="Doctor visited">
          <Select value={form.doctor_id} onChange={set("doctor_id")}
            options={doctors.map((d) => ({
              id: d.id, name: d.clinic ? `${d.name} — ${d.clinic}` : d.name,
            }))}
            placeholder="Select doctor (optional)" />
        </Field>
        <Field label="Customer visited">
          <Select value={form.customer_id} onChange={set("customer_id")}
            options={lookups.customers} placeholder="Select customer (optional)" />
        </Field>
        <Field label="Purpose">
          <input className={inputCls} value={form.purpose}
            placeholder="e.g. Product detailing"
            onChange={(e) => set("purpose")(e.target.value)} />
        </Field>
        <Field label="Next visit date">
          <input className={inputCls} type="date" value={form.next_visit_date}
            onChange={(e) => set("next_visit_date")(e.target.value)} />
        </Field>
        <div className="sm:col-span-2">
          <Field label="Outcome">
            <textarea className={inputCls} rows={2} value={form.outcome}
              onChange={(e) => set("outcome")(e.target.value)} />
          </Field>
        </div>
        <div className="sm:col-span-2 space-y-2">
          <p className="text-sm font-medium">Samples given</p>
          <p className={muted}>
            Recorded for the visit only — <b>no stock is deducted</b> until
            the Samples module links them.
          </p>
          {form.samples.map((s, i) => (
            <div key={i} className="grid grid-cols-12 gap-2 items-center">
              <input className={`${inputCls} col-span-5`} value={s.product_name}
                aria-label="Sample product"
                onChange={(e) => setSample(i, { product_name: e.target.value })} />
              <input className={`${inputCls} col-span-2`} type="number" min="0" step="any"
                value={s.qty} aria-label="Sample quantity"
                onChange={(e) => setSample(i, { qty: e.target.value })} />
              <input className={`${inputCls} col-span-2`} value={s.batch_number}
                placeholder="Batch" aria-label="Sample batch"
                onChange={(e) => setSample(i, { batch_number: e.target.value })} />
              <input className={`${inputCls} col-span-2`} type="date" value={s.expiry_date}
                aria-label="Sample expiry"
                onChange={(e) => setSample(i, { expiry_date: e.target.value })} />
              <button type="button" className={`${btn} col-span-1`} aria-label="Remove sample"
                onClick={() => setForm((st) => ({
                  ...st, samples: st.samples.filter((_, j) => j !== i),
                }))}>
                <TrashIcon className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          ))}
          <ProductPicker onPick={(p) => setForm((s) => ({
            ...s,
            samples: [...s.samples, {
              product_id: p.id, product_name: p.name, qty: 1,
              batch_number: "", expiry_date: "",
            }],
          }))} />
        </div>
        <div className="sm:col-span-2">
          <DialogActions saving={saving} onClose={onClose}
            submitLabel={row ? "Save Changes" : "Record Visit"} />
        </div>
      </form>
    </Modal>
  );
}

function SpoDialog({ row, lookups, reps, doctors, money, saving, onClose, onSave }) {
  const [form, setForm] = useState({
    order_date: row?.order_date || todayStr(),
    customer_id: row?.customer_id || "", doctor_id: row?.doctor_id || "",
    med_rep_id: row?.med_rep_id || "", company_id: row?.company_id || "",
    status: row?.status === "confirmed" ? "confirmed" : "draft",
    notes: row?.notes || "",
    lines: (row?.lines || []).map((l) => ({
      product_id: l.product_id, product_name: l.product_name,
      pack_size: l.pack_size, qty_packs: l.qty_packs,
      bonus_packs: l.bonus_packs, rate_pack: l.rate_pack,
      discount_percent: l.discount_percent,
      batch_number: l.batch_number || "", expiry_date: l.expiry_date || "",
    })),
  });
  const set = (k) => (v) => setForm((s) => ({ ...s, [k]: v }));
  const setLine = (i, patch) => setForm((s) => ({
    ...s, lines: s.lines.map((x, j) => (j === i ? { ...x, ...patch } : x)),
  }));
  const totals = spoTotals(form.lines);
  return (
    <Modal title={row ? `Edit ${row.spo_number}` : "New SPO Order"} onClose={onClose} wide>
      <form className="grid grid-cols-1 sm:grid-cols-2 gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!form.lines.length) {
            toast.error("Add at least one product line.");
            return;
          }
          onSave({
            ...form,
            doctor_id: form.doctor_id || null,
            med_rep_id: form.med_rep_id || null,
            company_id: form.company_id || null,
          });
        }}>
        <Field label="Customer (pharmacy) *">
          <Select value={form.customer_id} onChange={set("customer_id")}
            options={lookups.customers} placeholder="Select customer" />
        </Field>
        <Field label="Order date">
          <input className={inputCls} type="date" value={form.order_date}
            onChange={(e) => set("order_date")(e.target.value)} />
        </Field>
        <Field label="Doctor">
          <Select value={form.doctor_id} onChange={set("doctor_id")}
            options={doctors.map((d) => ({
              id: d.id, name: d.clinic ? `${d.name} — ${d.clinic}` : d.name,
            }))}
            placeholder="Select doctor (optional)" />
        </Field>
        <Field label="Med Rep">
          <Select value={form.med_rep_id} onChange={set("med_rep_id")}
            options={reps} placeholder="Select med rep (optional)" />
        </Field>
        <Field label="Company">
          <Select value={form.company_id} onChange={set("company_id")}
            options={lookups.companies} placeholder="Select company (optional)" />
        </Field>
        <Field label="Status">
          <select className={inputCls} value={form.status}
            onChange={(e) => set("status")(e.target.value)}>
            <option value="draft">Draft</option>
            <option value="confirmed">Confirmed</option>
          </select>
        </Field>
        <div className="sm:col-span-2 space-y-2">
          <p className="text-sm font-medium">Products</p>
          <p className={muted}>
            Quantity and bonus are in packs. Rate is per pack. Bonus
            packs are free. No stock moves until this SPO converts.
          </p>
          {form.lines.map((l, i) => (
            <div key={i} className="grid grid-cols-12 gap-2 items-center">
              <div className="col-span-4 text-sm">
                <b>{l.product_name}</b>
                <div className={muted}>pack {l.pack_size}</div>
              </div>
              <input className={`${inputCls} col-span-1`} type="number" min="0" step="any"
                value={l.qty_packs} aria-label="Quantity packs" title="Quantity (packs)"
                onChange={(e) => setLine(i, { qty_packs: e.target.value })} />
              <input className={`${inputCls} col-span-1`} type="number" min="0" step="any"
                value={l.bonus_packs} aria-label="Bonus packs" title="Bonus (packs, free)"
                onChange={(e) => setLine(i, { bonus_packs: e.target.value })} />
              <input className={`${inputCls} col-span-2`} type="number" min="0" step="any"
                value={l.rate_pack} aria-label="Rate per pack" title="Rate (per pack)"
                onChange={(e) => setLine(i, { rate_pack: e.target.value })} />
              <input className={`${inputCls} col-span-1`} type="number" min="0" max="100" step="any"
                value={l.discount_percent} aria-label="Discount percent" title="Discount %"
                onChange={(e) => setLine(i, { discount_percent: e.target.value })} />
              <div className="col-span-2 text-right text-sm tabular-nums">
                {money(spoLineTotals(l).net)}
              </div>
              <button type="button" className={`${btn} col-span-1`} aria-label="Remove line"
                onClick={() => setForm((st) => ({
                  ...st, lines: st.lines.filter((_, j) => j !== i),
                }))}>
                <TrashIcon className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          ))}
          {form.lines.length > 0 && (
            <div className="grid grid-cols-12 gap-2 text-xs text-gray-500 dark:text-slate-400">
              <span className="col-span-4">Product</span>
              <span className="col-span-1">Qty pk</span>
              <span className="col-span-1">Bonus</span>
              <span className="col-span-2">Rate/pack</span>
              <span className="col-span-1">Disc %</span>
              <span className="col-span-2 text-right">Line total</span>
              <span className="col-span-1" />
            </div>
          )}
          <ProductPicker onPick={(p) => {
            if (form.lines.some((l) => String(l.product_id) === String(p.id))) {
              toast.error("This product is already on the SPO. Change its quantity above.");
              return;
            }
            setForm((s) => ({
              ...s,
              lines: [...s.lines, {
                product_id: p.id, product_name: p.name,
                pack_size: p.pack_size || 1, qty_packs: 1, bonus_packs: 0,
                rate_pack: p.whole_sale_pack_price || p.pack_sale_price || 0,
                discount_percent: 0, batch_number: "", expiry_date: "",
              }],
            }));
          }} />
          <div className="text-right text-sm space-y-0.5">
            <div>Subtotal: <b className="tabular-nums">{money(totals.subtotal)}</b></div>
            <div>Discount: <b className="tabular-nums">{money(totals.discount_total)}</b></div>
            <div className="text-base">SPO total: <b className="tabular-nums">{money(totals.total)}</b></div>
          </div>
        </div>
        <div className="sm:col-span-2">
          <DialogActions saving={saving} onClose={onClose}
            submitLabel={row ? "Save Changes" : "Create SPO Order"} />
        </div>
      </form>
    </Modal>
  );
}

function ReportsTab({ money, canManage, onImported }) {
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayStr());
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [paste, setPaste] = useState("");
  const [preview, setPreview] = useState(null);

  const loadReport = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get(
        `/api/distribution/medrep-reports?from=${from}&to=${to}`);
      setReport(data);
    } catch (err) {
      toast.error(errMsg(err, "Could not load the report."));
    } finally {
      setLoading(false);
    }
  }, [from, to]);
  useEffect(() => { loadReport(); }, [loadReport]);

  const download = async (format) => {
    try {
      const res = await axios.get(
        `/api/distribution/medrep-reports/export?format=${format}&from=${from}&to=${to}`,
        { responseType: "blob" });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = `med-rep-doctor-spo-${from}-to-${to}.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(errMsg(err, "Export failed."));
    }
  };

  const salesTable = (title, rows, extra) => (
    <div className={`${cardCls} !p-0 overflow-x-auto`}>
      <h3 className="px-4 pt-3 pb-1 text-sm font-bold">{title}</h3>
      {rows.length === 0 ? (
        <EmptyState title="No tagged sales in this period"
          hint="Convert an SPO, or pick med rep/doctor on a distribution invoice." />
      ) : (
        <table className="w-full">
          <thead><tr>
            <th className={thCls}>Name</th><th className={thCls}>Invoices</th>
            <th className={thCls}>Sales</th><th className={thCls}>Received</th>
            <th className={thCls}>Due</th>
            {extra && <th className={thCls}>Commission est.</th>}
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id ?? "unassigned"}>
                <td className={tdCls}>
                  {r.name}
                  {extra && r.commission_percent !== undefined && (
                    <div className={muted}>
                      {r.commission_percent}% ({r.commission_source === "rep"
                        ? "rep's own %" : "Settings default"})
                    </div>
                  )}
                </td>
                <td className={tdNum}>{r.invoices}</td>
                <td className={tdNum}>{money(r.sales_total)}</td>
                <td className={tdNum}>{money(r.received)}</td>
                <td className={tdNum}>{money(r.due)}</td>
                {extra && <td className={tdNum}>{money(r.commission_estimate)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className={`${cardCls} flex flex-wrap items-end gap-3`}>
        <Field label="From">
          <input className={inputCls} type="date" value={from}
            onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To">
          <input className={inputCls} type="date" value={to}
            onChange={(e) => setTo(e.target.value)} />
        </Field>
        <button type="button" className={btn} onClick={loadReport} disabled={loading}>
          <RefreshIcon className="w-4 h-4" aria-hidden="true" /> {loading ? "Loading…" : "Refresh"}
        </button>
        <button type="button" className={btnPrimary} onClick={() => download("xlsx")}>
          <DownloadIcon className="w-4 h-4" aria-hidden="true" /> Excel
        </button>
        <button type="button" className={btn} onClick={() => download("csv")}>
          <DownloadIcon className="w-4 h-4" aria-hidden="true" /> CSV
        </button>
        {report && (
          <p className={`${muted} w-full`}>
            Tagged sales {money(report.totals.tagged_sales)} · Commission
            estimate {money(report.totals.commission_estimate)} · Visits{" "}
            {report.totals.visits} · SPO orders {report.totals.spo_orders}
            {report.totals.reconciles ? " · Totals reconcile" : ""}
          </p>
        )}
      </div>

      {report && (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {salesTable("Sales by Med Rep", report.by_rep, true)}
            {salesTable("Sales by Doctor", report.by_doctor, false)}
            {salesTable("Sales by Company", report.by_company, false)}
            <div className={`${cardCls} !p-0 overflow-x-auto`}>
              <h3 className="px-4 pt-3 pb-1 text-sm font-bold">SPO Orders by Status</h3>
              <table className="w-full">
                <thead><tr>
                  <th className={thCls}>Status</th><th className={thCls}>Orders</th>
                  <th className={thCls}>Order total</th>
                </tr></thead>
                <tbody>
                  {report.spo_by_status.map((r) => (
                    <tr key={r.status}>
                      <td className={tdCls}>
                        <Badge tone={SPO_STATUS_TONES[r.status]}>
                          {SPO_STATUS_LABELS[r.status]}
                        </Badge>
                      </td>
                      <td className={tdNum}>{r.orders}</td>
                      <td className={tdNum}>{money(r.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className={`${muted} px-4 py-2`}>
                Order totals are not added to sales — a converted SPO is
                counted once, as its invoice.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className={`${cardCls} !p-0 overflow-x-auto`}>
              <h3 className="px-4 pt-3 pb-1 text-sm font-bold">Visits by Med Rep</h3>
              {report.visits_by_rep.length === 0 ? (
                <EmptyState title="No visits in this period" />
              ) : (
                <table className="w-full">
                  <thead><tr>
                    <th className={thCls}>Med Rep</th><th className={thCls}>Visits</th>
                    <th className={thCls}>Upcoming</th>
                  </tr></thead>
                  <tbody>
                    {report.visits_by_rep.map((r) => (
                      <tr key={r.id ?? "unassigned"}>
                        <td className={tdCls}>{r.name}</td>
                        <td className={tdNum}>{r.visits}</td>
                        <td className={tdNum}>{r.upcoming}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className={`${muted} px-4 py-2`}>
                Samples pending link: {report.samples_pending.lines} lines,{" "}
                {report.samples_pending.qty} qty — recorded only, no stock deducted.
              </p>
            </div>
            <div className={`${cardCls} !p-0 overflow-x-auto`}>
              <h3 className="px-4 pt-3 pb-1 text-sm font-bold">Converted SPOs = Invoice Check</h3>
              {report.converted.length === 0 ? (
                <EmptyState title="No converted SPOs in this period" />
              ) : (
                <table className="w-full">
                  <thead><tr>
                    <th className={thCls}>SPO</th><th className={thCls}>SPO total</th>
                    <th className={thCls}>Invoice</th><th className={thCls}>Invoice total</th>
                    <th className={thCls}>Match</th>
                  </tr></thead>
                  <tbody>
                    {report.converted.map((r) => (
                      <tr key={r.spo_id}>
                        <td className={tdCls}>{r.spo_number}</td>
                        <td className={tdNum}>{money(r.spo_total)}</td>
                        <td className={tdCls}>{r.posted_number}</td>
                        <td className={tdNum}>{money(r.invoice_total)}</td>
                        <td className={tdCls}>
                          <Badge tone={r.matches ? "green" : "red"}>
                            {r.matches ? "Yes" : "Check"}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </>
      )}

      {canManage && (
        <div className={cardCls}>
          <h3 className="text-sm font-bold">Import Doctors / Med Reps (preview first)</h3>
          <p className={`${muted} mt-1`}>
            One row per line: <code>kind,name,code-or-clinic,phone,pmdc-or-territory,company,town</code>{" "}
            — kind is <code>rep</code> or <code>doctor</code>. Preview writes
            nothing; applying twice creates nothing twice. No money or stock moves.
          </p>
          <textarea className={`${inputCls} mt-2 font-mono`} rows={5} value={paste}
            placeholder={"rep,Ali Raza,R1,03000000001,North side,MR Pharma,MR Town\ndoctor,Dr Sara,City Clinic,03000000002,PMDC-123,MR Pharma,MR Town"}
            onChange={(e) => { setPaste(e.target.value); setPreview(null); }}
            aria-label="Paste doctor and med rep rows" />
          <div className="flex flex-wrap gap-2 mt-2">
            <button type="button" className={btn}
              onClick={async () => {
                try {
                  const { data } = await axios.post(
                    "/api/distribution/medrep-migration/preview",
                    { rows: parseMedrepMigrationPaste(paste) });
                  setPreview(data);
                } catch (err) {
                  toast.error(errMsg(err, "Preview failed."));
                }
              }}>
              Preview
            </button>
            {preview && (
              <button type="button" className={btnPrimary}
                onClick={async () => {
                  try {
                    const { data } = await axios.post(
                      "/api/distribution/medrep-migration/apply",
                      { rows: parseMedrepMigrationPaste(paste), confirm: true });
                    toast.success(`Import done: ${data.created} created, ${data.skipped} already present/skipped.`);
                    setPreview(null);
                    onImported();
                    loadReport();
                  } catch (err) {
                    toast.error(errMsg(err, "Import failed."));
                  }
                }}>
                Apply import
              </button>
            )}
          </div>
          {preview && (
            <div className="mt-3 text-sm space-y-1">
              <p>
                <b>{preview.summary.create}</b> new ·{" "}
                <b>{preview.summary.exists}</b> already exist ·{" "}
                <b>{preview.summary.errors}</b> errors ·{" "}
                <b>{preview.summary.warnings}</b> warnings
              </p>
              {preview.rows.map((r) => (
                <p key={r.index} className={muted}>
                  {r.kind || "?"} — {r.name || "(no name)"}: {r.action}
                  {r.errors?.length ? ` (${r.errors.join(" ")})` : ""}
                  {r.warnings?.length ? ` — ${r.warnings.join(" ")}` : ""}
                </p>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

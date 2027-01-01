// Distribution Module 2 (2026-12-27, Malik-approved design + decisions):
// Company Claims, Recovery (town/day-wise + collection), Group-by
// Reports, Day Book / Cash Book, Dead Stock, dashboard widgets.
// Graphite Signal, Tabler icons, layman words, Ctrl+Alt keyboard.
// Money truth lives on the server: a claim never removes stock or
// posts money by itself — settlement is the only posting moment.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconFileInvoice as ClaimIcon,
  IconRoute as RouteIcon,
  IconChartBar as ChartIcon,
  IconBook as BookIcon,
  IconPackageOff as DeadIcon,
  IconPlus as PlusIcon,
  IconEye as EyeIcon,
  IconPencil as PencilIcon,
  IconDotsVertical as DotsIcon,
  IconPrinter as PrintIcon,
  IconDownload as DownloadIcon,
  IconCash as CashIcon,
  IconBuildingBank as BankIcon,
  IconCircleCheck as CheckIcon,
  IconAlertTriangle as AlertIcon,
  IconPaperclip as ClipIcon,
  IconTrash as TrashIcon,
  IconArrowLeft as BackIcon,
  IconSend as SendIcon,
  IconX as XIcon,
} from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";

const asList = (data) =>
  Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
const todayStr = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${todayStr().slice(0, 8)}01`;
const errMsg = (err, fallback) =>
  err?.response?.data?.message || err?.message || fallback;
const num = (v) => Number(v || 0);
const fmtQty = (v) => {
  const n = num(v);
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
};
const dateLabel = (v) => (v ? String(v).slice(0, 10) : "—");
const timeLabel = (v) => {
  if (!v) return "—";
  const m = String(v).match(/T(\d{2}:\d{2})/) || String(v).match(/(\d{2}:\d{2})/);
  return m ? m[1] : String(v);
};

function useLookups() {
  const [lookups, setLookups] = useState({
    companies: [], suppliers: [], towns: [], zones: [], blocks: [], salesmen: [],
    products: [], accounts: [], settings: null, customers: [],
  });
  useEffect(() => {
    let alive = true;
    const get = (url) => axios.get(url).then((r) => asList(r.data)).catch(() => []);
    Promise.all([
      get("/api/distribution/companies"),
      get("/api/suppliers?per_page=1000"),
      get("/api/distribution/towns"),
      get("/api/distribution/zones"),
      get("/api/distribution/blocks"),
      get("/api/distribution/salesmen"),
      get("/api/products?per_page=1000"),
      get("/api/accounts"),
      axios.get("/api/settings").then((r) => r.data).catch(() => null),
      get("/api/customers?per_page=1000"),
    ]).then(([companies, suppliers, towns, zones, blocks, salesmen, products, accounts, settings, customers]) => {
      if (alive) setLookups({ companies, suppliers, towns, zones, blocks, salesmen, products, accounts, settings, customers });
    });
    return () => { alive = false; };
  }, []);
  return lookups;
}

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

const btn = "products-action";
const btnPrimary = "products-action !bg-[#0e7490] !text-white !border-[#0e7490] font-semibold";
const inputCls = "g-input w-full py-2 text-sm";
const labelCls = "block text-sm font-medium mb-1";
const cardCls = "rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 p-4";
const muted = "text-xs text-gray-500 dark:text-slate-400";

function StatCard({ label, value, hint, tone }) {
  return (
    <div className={cardCls}>
      <p className={muted}>{label}</p>
      <p className={`text-2xl font-semibold mt-1 ${tone === "warn" ? "text-amber-600 dark:text-amber-400" : tone === "bad" ? "text-red-600 dark:text-red-400" : ""}`}>{value}</p>
      {hint && <p className={`${muted} mt-1`}>{hint}</p>}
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

const CLAIM_STATUS = {
  draft: { label: "Draft", tone: "gray" },
  sent: { label: "Sent — waiting company", tone: "cyan" },
  approved: { label: "Approved", tone: "amber" },
  settled: { label: "Settled", tone: "green" },
  rejected: { label: "Rejected", tone: "red" },
};
const SETTLEMENT_LABELS = {
  credit_note: "Credit Note (less to pay supplier)",
  cash_received: "Cash Received",
  bank_received: "Bank Received",
  adjust_next_purchase: "Adjust in Next Purchase",
};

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

function openPrint(url) {
  window.open(url, "_blank", "noopener");
}

async function downloadBlob(url, filename) {
  const res = await axios.get(url, { responseType: "blob" });
  const href = URL.createObjectURL(res.data);
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(href);
}

/* ============================ COMPANY CLAIMS ============================ */

export function ClaimsPage() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState(searchParams.get("tab") || "claims");
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [companyId, setCompanyId] = useState("");
  const [type, setType] = useState("");
  const [editing, setEditing] = useState(null); // 'new' | claim
  const [detailId, setDetailId] = useState(null);
  const [selected, setSelected] = useState(0);
  const [moreId, setMoreId] = useState(null);
  const searchRef = useRef(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [list, sum] = await Promise.all([
        axios.get("/api/distribution/claims", {
          params: {
            q: query || undefined,
            status: status === "all" ? undefined : status,
            company_id: companyId || undefined,
            claim_type: type || undefined,
          },
        }),
        axios.get("/api/distribution/claims/summary").catch(() => ({ data: null })),
      ]);
      setRows(Array.isArray(list.data?.claims) ? list.data.claims : asList(list.data));
      setSummary(sum.data);
    } catch (err) {
      toast.error(errMsg(err, "Could not load claims."));
    } finally {
      setLoading(false);
    }
  }, [query, status, companyId, type]);

  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  useEffect(() => { setSelected(0); }, [rows.length]);

  useCtrlAlt({
    n: () => { if (has("claims.create") && !editing && !detailId) setEditing("new"); },
    escape: () => { setMoreId(null); setEditing(null); setDetailId(null); },
  });

  const claimTypes = useMemo(() => {
    const t = lookups.settings?.distribution_claim_types;
    return Array.isArray(t) && t.length ? t : ["Expiry", "Damage", "Rate Difference", "Scheme", "Shortage"];
  }, [lookups.settings]);

  const totals = summary?.totals || {};
  const waiting = num(totals.draft_count) + num(totals.approved_not_settled_count);

  if (detailId) {
    return (
      <ClaimDetail
        id={detailId}
        lookups={lookups}
        onBack={() => { setDetailId(null); load(); }}
        onEdit={(claim) => { setDetailId(null); setEditing(claim); }}
      />
    );
  }
  if (editing) {
    return (
      <ClaimForm
        claim={editing === "new" ? null : editing}
        lookups={lookups}
        claimTypes={claimTypes}
        onBack={() => setEditing(null)}
        onSaved={(claim) => { setEditing(null); load(); if (claim?.id) setDetailId(claim.id); }}
      />
    );
  }

  const onListKeyDown = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setSelected((s) => Math.min(s + 1, rows.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSelected((s) => Math.max(s - 1, 0)); }
    else if (e.key === "Enter" && rows[selected] && e.target === searchRef.current) {
      e.preventDefault(); setDetailId(rows[selected].id);
    }
  };

  return (
    <PageShell
      icon={ClaimIcon}
      title="Company Claims"
      subtitle="Expiry, damage, rate difference and scheme claims to companies. A claim never removes stock or posts money — settlement does."
      actions={(
        <>
          <button type="button" className={btn} onClick={() => setTab(tab === "expiry" ? "claims" : "expiry")}>
            Expiry Claims
          </button>
          <button type="button" className={btn} onClick={() => setTab(tab === "summary" ? "claims" : "summary")}>
            Summary by Company
          </button>
          {has("claims.create") && (
            <button type="button" className={btnPrimary} onClick={() => setEditing("new")} title="New Claim (Ctrl+Alt+N)">
              <PlusIcon className="w-4 h-4" /> New Claim
            </button>
          )}
        </>
      )}
    >
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard label="Waiting action" value={waiting}
          hint={`${num(totals.draft_count)} draft · ${num(totals.approved_not_settled_count)} approved not settled`}
          tone={waiting ? "warn" : undefined} />
        <StatCard label="Sent — waiting company" value={formatCurrency(totals.sent_amount)}
          hint={`${num(totals.sent_count)} claim(s)`} />
        <StatCard label="Approved — money still to come" value={formatCurrency(totals.approved_not_settled_amount)}
          hint="Settle by credit note, cash, bank or next purchase" />
        <StatCard label="Waiting over 30 days" value={num(totals.over_30_count)}
          hint={totals.oldest_waiting_days != null ? `Oldest waiting ${totals.oldest_waiting_days} days` : "Nothing waiting"}
          tone={num(totals.over_30_count) ? "bad" : undefined} />
      </div>

      {tab === "expiry" && (
        <ExpiryClaims lookups={lookups} onGenerated={() => { setTab("claims"); load(); }} />
      )}
      {tab === "summary" && summary && (
        <div className="overflow-x-auto">
          <table className="index-table w-full text-sm">
            <thead><tr>
              <th>Company</th><th>Draft</th><th>Sent</th><th>Approved</th>
              <th>Settled</th><th>Rejected</th><th>Waiting amount</th><th>Oldest waiting</th>
            </tr></thead>
            <tbody>
              {(summary.companies || []).map((c) => (
                <tr key={c.company_id}>
                  <td className="font-semibold">{c.company_name}</td>
                  <td>{c.draft_count} · {formatCurrency(c.draft_amount)}</td>
                  <td>{c.sent_count} · {formatCurrency(c.sent_amount)}</td>
                  <td>{c.approved_count} · {formatCurrency(c.approved_amount)}</td>
                  <td>{c.settled_count} · {formatCurrency(c.settled_amount)}</td>
                  <td>{c.rejected_count}</td>
                  <td className="font-semibold">{formatCurrency(c.waiting_amount)}</td>
                  <td>{c.oldest_waiting_days != null ? `${c.oldest_waiting_days} days` : "—"}</td>
                </tr>
              ))}
              {!(summary.companies || []).length && (
                <tr><td colSpan={8} className="px-3 py-10 text-center text-gray-500">No claims yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === "claims" && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onListKeyDown}
              placeholder="Search claim no, company, reference…"
              aria-label="Search claims"
              className="g-input py-2 text-sm w-72"
            />
            <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status filter" className="g-input w-auto py-2 text-sm">
              <option value="all">Status: All</option>
              {Object.entries(CLAIM_STATUS).map(([v, s]) => <option key={v} value={v}>{s.label}</option>)}
            </select>
            <select value={companyId} onChange={(e) => setCompanyId(e.target.value)} aria-label="Company filter" className="g-input w-auto py-2 text-sm">
              <option value="">Company: All</option>
              {lookups.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Claim type filter" className="g-input w-auto py-2 text-sm">
              <option value="">Type: All</option>
              {claimTypes.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <p className={`${muted} ml-auto`}>
              {rows.length} shown · <span className="people-shortcut">Ctrl+Alt+N</span> new ·{" "}
              <span className="people-shortcut">↑</span><span className="people-shortcut">↓</span> move ·{" "}
              <span className="people-shortcut">Enter</span> open
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead><tr>
                <th>Claim No</th><th>Company</th><th>Type</th><th>Date</th><th>Age</th>
                <th>Claim amount</th><th>Expected</th><th>Approved</th><th>Settled</th>
                <th>Still to come</th><th>Status</th><th className="text-center w-32">Actions</th>
              </tr></thead>
              <tbody>
                {loading && <tr><td colSpan={12} className="px-3 py-10 text-center text-gray-500">Loading…</td></tr>}
                {!loading && rows.length === 0 && (
                  <tr><td colSpan={12} className="px-3 py-10 text-center text-gray-500">
                    No claims yet. Press Ctrl+Alt+N or New Claim — or make expiry claims from near-expiry batches.
                  </td></tr>
                )}
                {!loading && rows.map((row, i) => {
                  const st = CLAIM_STATUS[row.status] || { label: row.status, tone: "gray" };
                  const remaining = Math.max(0, num(row.approved_amount ?? row.expected_amount) - num(row.settled_amount));
                  return (
                    <tr key={row.id} aria-selected={i === selected} className={i === selected ? "is-selected" : ""}
                      onClick={() => setSelected(i)} onDoubleClick={() => setDetailId(row.id)}>
                      <td className="font-semibold">{row.claim_number}{row.revision > 1 ? ` (rev ${row.revision})` : ""}{row.is_opening ? " · Opening" : ""}</td>
                      <td>{row.company_name}</td>
                      <td>{row.claim_type}</td>
                      <td>{dateLabel(row.claim_date)}</td>
                      <td>{row.age_days} days</td>
                      <td>{formatCurrency(row.claim_amount)}</td>
                      <td>{formatCurrency(row.expected_amount)}</td>
                      <td>{row.approved_amount != null ? formatCurrency(row.approved_amount) : "—"}</td>
                      <td>{formatCurrency(row.settled_amount)}</td>
                      <td className="font-semibold">{row.status === "approved" ? formatCurrency(remaining) : "—"}</td>
                      <td><Badge tone={st.tone}>{st.label}</Badge></td>
                      <td>
                        <div className="relative flex items-center justify-center gap-1.5">
                          <button type="button" title="View claim" aria-label={`View ${row.claim_number}`}
                            onClick={() => setDetailId(row.id)}
                            className="rounded-lg border border-gray-300 dark:border-slate-600 p-1.5 hover:border-[#0e7490] cursor-pointer">
                            <EyeIcon className="w-4 h-4" />
                          </button>
                          {has("claims.create") && ["draft", "rejected"].includes(row.status) && (
                            <button type="button" title="Edit claim" aria-label={`Edit ${row.claim_number}`}
                              onClick={async () => {
                                const r = await axios.get(`/api/distribution/claims/${row.id}`);
                                setEditing(r.data);
                              }}
                              className="rounded-lg border border-gray-300 dark:border-slate-600 p-1.5 hover:border-[#0e7490] cursor-pointer">
                              <PencilIcon className="w-4 h-4" />
                            </button>
                          )}
                          <button type="button" title="More actions" aria-label="More actions"
                            aria-expanded={moreId === row.id}
                            onClick={() => setMoreId(moreId === row.id ? null : row.id)}
                            className="rounded-lg border border-gray-300 dark:border-slate-600 p-1.5 hover:border-[#0e7490] cursor-pointer">
                            <DotsIcon className="w-4 h-4" />
                          </button>
                          {moreId === row.id && (
                            <div className="absolute right-0 top-full z-30 mt-1 w-52 overflow-hidden rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg">
                              <button type="button" className="block w-full px-3 py-2 text-left text-sm hover:bg-gray-100 dark:hover:bg-slate-700 cursor-pointer"
                                onClick={() => { setMoreId(null); setDetailId(row.id); }}>
                                Open — send / approve / settle
                              </button>
                              <Link className="block w-full px-3 py-2 text-left text-sm hover:bg-gray-100 dark:hover:bg-slate-700"
                                to={`/distribution/companies?company=${row.company_id}`}>
                                Company page
                              </Link>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className={muted}>
            Draft → Sent → Approved → Settled. Sending and approving change no money and no stock;
            only settlement posts — credit note, cash, bank, or adjust in next purchase.
          </p>
        </>
      )}
    </PageShell>
  );
}

function ClaimForm({ claim, lookups, claimTypes, onBack, onSaved }) {
  const { formatCurrency } = useCurrency();
  const [form, setForm] = useState(() => ({
    company_id: claim?.company_id || "",
    claim_type: claim?.claim_type || claimTypes[0] || "Expiry",
    claim_date: dateLabel(claim?.claim_date) === "—" ? todayStr() : dateLabel(claim?.claim_date),
    reference_no: claim?.reference_no || "",
    supplier_id: claim?.supplier_id || "",
    purchase_invoice_id: claim?.purchase_invoice_id || "",
    notes: claim?.notes || "",
    is_opening: Boolean(claim?.is_opening),
    approved_amount: claim?.approved_amount ?? "",
    items: (claim?.items || []).map((it) => ({
      product_id: it.product_id || "", product_name: it.product_name || "",
      batch_no: it.batch_no || "", expiry_date: dateLabel(it.expiry_date) === "—" ? "" : dateLabel(it.expiry_date),
      quantity: it.quantity, rate: it.rate, claim_percent: it.claim_percent,
    })),
  }));
  const [saving, setSaving] = useState(false);
  const [productQuery, setProductQuery] = useState("");
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const setItem = (i, k, v) => setForm((f) => ({
    ...f, items: f.items.map((it, j) => (j === i ? { ...it, [k]: v } : it)),
  }));

  const totals = useMemo(() => {
    let amount = 0; let expected = 0;
    for (const it of form.items) {
      const line = num(it.quantity) * num(it.rate);
      amount += line;
      expected += (line * (it.claim_percent === "" || it.claim_percent == null ? 100 : num(it.claim_percent))) / 100;
    }
    return { amount, expected };
  }, [form.items]);

  const productMatches = useMemo(() => {
    const q = productQuery.trim().toLowerCase();
    if (!q) return [];
    return lookups.products.filter((p) => String(p.name || "").toLowerCase().includes(q)).slice(0, 8);
  }, [productQuery, lookups.products]);

  const save = useCallback(async () => {
    if (!form.company_id) { toast.error("Pick the company this claim is against."); return; }
    if (!form.items.length) { toast.error("Add at least one product line."); return; }
    setSaving(true);
    try {
      const payload = {
        company_id: Number(form.company_id),
        claim_type: form.claim_type,
        claim_date: form.claim_date,
        company_reference: form.reference_no || null,
        supplier_id: form.supplier_id ? Number(form.supplier_id) : null,
        purchase_invoice_id: form.purchase_invoice_id ? Number(form.purchase_invoice_id) : null,
        notes: form.notes || null,
        is_opening: form.is_opening,
        approved_amount: form.is_opening && form.approved_amount !== "" ? Number(form.approved_amount) : undefined,
        items: form.items.map((it) => ({
          product_id: it.product_id ? Number(it.product_id) : null,
          product_name: it.product_name,
          batch_number: it.batch_no || null,
          expiry_date: it.expiry_date || null,
          quantity: Number(it.quantity),
          rate: Number(it.rate),
          claim_percent: it.claim_percent === "" ? 100 : Number(it.claim_percent),
        })),
      };
      const res = claim?.id
        ? await axios.put(`/api/distribution/claims/${claim.id}`, payload)
        : await axios.post("/api/distribution/claims", payload);
      toast.success(claim?.id ? "Claim saved." : `Claim ${res.data.claim_number} created as draft.`);
      onSaved(res.data);
    } catch (err) {
      toast.error(errMsg(err, "Could not save claim."));
    } finally { setSaving(false); }
  }, [form, claim, onSaved]);

  useCtrlAlt({ s: () => { if (!saving) save(); }, escape: onBack });

  const onFormKeyDown = (e) => {
    if (e.key !== "Enter") return;
    const tag = e.target?.tagName;
    if (tag === "TEXTAREA" || tag === "BUTTON") return;
    e.preventDefault();
    const fields = [...e.currentTarget.querySelectorAll("input:not([type=hidden]):not([type=checkbox]), select, textarea")]
      .filter((el) => !el.disabled && el.offsetParent !== null);
    const at = fields.indexOf(e.target);
    if (at >= 0 && at < fields.length - 1) fields[at + 1].focus();
    else if (!saving) save();
  };

  return (
    <PageShell
      icon={ClaimIcon}
      title={claim?.id ? `Edit Claim ${claim.claim_number}` : "New Company Claim"}
      subtitle="Draft first — nothing is sent, no stock moves, no money posts until you send and later settle."
      actions={(
        <>
          <button type="button" className={btn} onClick={onBack}><BackIcon className="w-4 h-4" /> Back</button>
          <button type="button" className={btnPrimary} disabled={saving} onClick={save} title="Save (Ctrl+Alt+S)">
            {saving ? "Saving…" : "Save Claim"}
          </button>
        </>
      )}
    >
      <form onSubmit={(e) => e.preventDefault()} onKeyDown={onFormKeyDown} className="grid gap-4">
        <div className="grid md:grid-cols-3 gap-3">
          <div>
            <label className={labelCls} htmlFor="claim-company">Company *</label>
            <select id="claim-company" className={inputCls} value={form.company_id}
              onChange={(e) => {
                const company = lookups.companies.find((c) => String(c.id) === e.target.value);
                setForm((f) => ({
                  ...f, company_id: e.target.value,
                  supplier_id: f.supplier_id || company?.default_supplier_id || "",
                }));
              }}>
              <option value="">Pick company…</option>
              {lookups.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="claim-type">Claim type *</label>
            <select id="claim-type" className={inputCls} value={form.claim_type} onChange={(e) => set("claim_type", e.target.value)}>
              {claimTypes.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="claim-date">Claim date *</label>
            <input id="claim-date" type="date" className={inputCls} value={form.claim_date} onChange={(e) => set("claim_date", e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="claim-supplier">Supplier (for credit note)</label>
            <select id="claim-supplier" className={inputCls} value={form.supplier_id} onChange={(e) => set("supplier_id", e.target.value)}>
              <option value="">Company default supplier</option>
              {lookups.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="claim-ref">Company reference / claim form no</label>
            <input id="claim-ref" className={inputCls} value={form.reference_no} onChange={(e) => set("reference_no", e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="claim-purchase">Linked purchase invoice ID</label>
            <input id="claim-purchase" type="number" min="1" className={inputCls} value={form.purchase_invoice_id}
              onChange={(e) => set("purchase_invoice_id", e.target.value)} placeholder="Optional" />
          </div>
        </div>

        <div className={cardCls}>
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <h2 className="font-semibold">Products in this claim</h2>
            <div className="relative ml-auto w-72">
              <input className={inputCls} value={productQuery} onChange={(e) => setProductQuery(e.target.value)}
                placeholder="Type product name to add…" aria-label="Add product by name" />
              {productMatches.length > 0 && (
                <div className="absolute z-30 mt-1 w-full overflow-hidden rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg">
                  {productMatches.map((p) => (
                    <button key={p.id} type="button"
                      className="block w-full px-3 py-2 text-left text-sm hover:bg-gray-100 dark:hover:bg-slate-700 cursor-pointer"
                      onClick={() => {
                        setForm((f) => ({ ...f, items: [...f.items, {
                          product_id: p.id, product_name: p.name, batch_no: "", expiry_date: "",
                          quantity: 1,
                          rate: num(p.unit_purchase_price) || (num(p.pack_size) ? num(p.pack_purchase_price) / num(p.pack_size) : 0),
                          claim_percent: 100,
                        }] }));
                        setProductQuery("");
                      }}>
                      {p.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button type="button" className={btn}
              onClick={() => setForm((f) => ({ ...f, items: [...f.items, {
                product_id: "", product_name: "", batch_no: "", expiry_date: "",
                quantity: 1, rate: 0, claim_percent: 100,
              }] }))}>
              <PlusIcon className="w-4 h-4" /> Blank line
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead><tr>
                <th>Product</th><th>Batch</th><th>Expiry</th><th>Qty</th><th>Rate</th>
                <th>Claim %</th><th>Amount</th><th>Expected</th><th className="w-12" />
              </tr></thead>
              <tbody>
                {form.items.length === 0 && (
                  <tr><td colSpan={9} className="px-3 py-8 text-center text-gray-500">No lines yet — add products above.</td></tr>
                )}
                {form.items.map((it, i) => {
                  const line = num(it.quantity) * num(it.rate);
                  const expected = (line * (it.claim_percent === "" ? 100 : num(it.claim_percent))) / 100;
                  return (
                    <tr key={i}>
                      <td><input className={inputCls} value={it.product_name} aria-label="Product name"
                        onChange={(e) => setItem(i, "product_name", e.target.value)} /></td>
                      <td><input className={inputCls} value={it.batch_no} aria-label="Batch no"
                        onChange={(e) => setItem(i, "batch_no", e.target.value)} /></td>
                      <td><input type="date" className={inputCls} value={it.expiry_date} aria-label="Expiry date"
                        onChange={(e) => setItem(i, "expiry_date", e.target.value)} /></td>
                      <td><input type="number" min="0" step="any" className={inputCls} value={it.quantity} aria-label="Quantity"
                        onChange={(e) => setItem(i, "quantity", e.target.value)} /></td>
                      <td><input type="number" min="0" step="any" className={inputCls} value={it.rate} aria-label="Rate"
                        onChange={(e) => setItem(i, "rate", e.target.value)} /></td>
                      <td><input type="number" min="0" max="100" step="any" className={inputCls} value={it.claim_percent} aria-label="Claim percent"
                        onChange={(e) => setItem(i, "claim_percent", e.target.value)} /></td>
                      <td>{formatCurrency(line)}</td>
                      <td className="font-semibold">{formatCurrency(expected)}</td>
                      <td>
                        <button type="button" title="Remove line" aria-label="Remove line"
                          className="rounded-lg border border-gray-300 dark:border-slate-600 p-1.5 hover:border-red-500 cursor-pointer"
                          onClick={() => setForm((f) => ({ ...f, items: f.items.filter((_, j) => j !== i) }))}>
                          <TrashIcon className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot><tr>
                <td colSpan={6} className="text-right font-semibold">Totals</td>
                <td className="font-semibold">{formatCurrency(totals.amount)}</td>
                <td className="font-semibold">{formatCurrency(totals.expected)}</td><td />
              </tr></tfoot>
            </table>
          </div>
          <p className={`${muted} mt-2`}>
            Claim % is what the company normally gives back (expiry often 100%, rate difference less).
            Expected = amount × claim %. Stock stays exactly as it is.
          </p>
        </div>

        <div className="grid md:grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="claim-notes">Notes</label>
            <textarea id="claim-notes" className={inputCls} rows={3} value={form.notes}
              onChange={(e) => set("notes", e.target.value)} placeholder="What happened, who you talked to…" />
          </div>
          {!claim?.id && (
            <div className={cardCls}>
              <label className="flex items-start gap-2 text-sm cursor-pointer">
                <input type="checkbox" className="mt-1" checked={form.is_opening}
                  onChange={(e) => set("is_opening", e.target.checked)} />
                <span>
                  <strong>Opening claim</strong> — already approved before Karobar.
                  It starts as Approved (flagged Opening) so you can settle it; no money posts now.
                </span>
              </label>
              {form.is_opening && (
                <div className="mt-3">
                  <label className={labelCls} htmlFor="claim-approved">Approved amount</label>
                  <input id="claim-approved" type="number" min="0" step="any" className={inputCls}
                    value={form.approved_amount} onChange={(e) => set("approved_amount", e.target.value)}
                    placeholder="Leave blank = expected amount" />
                </div>
              )}
            </div>
          )}
        </div>
        <p className={muted}><span className="people-shortcut">Ctrl+Alt+S</span> save · <span className="people-shortcut">Enter</span> next field · <span className="people-shortcut">Esc</span> back</p>
      </form>
    </PageShell>
  );
}

function ClaimDetail({ id, lookups, onBack, onEdit }) {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const [claim, setClaim] = useState(null);
  const [busy, setBusy] = useState(false);
  const [approveAmount, setApproveAmount] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const [settle, setSettle] = useState({ type: "", amount: "", supplier_id: "", account_id: "", date: todayStr(), reference: "", note: "" });
  const [inbox, setInbox] = useState([]);
  const [inboxId, setInboxId] = useState("");
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const [detail, inboxRes] = await Promise.all([
        axios.get(`/api/distribution/claims/${id}`),
        axios.get("/api/distribution/claims-documents/inbox").catch(() => ({ data: [] })),
      ]);
      setClaim(detail.data);
      setInbox(asList(inboxRes.data));
      setApproveAmount(detail.data.approved_amount ?? detail.data.expected_amount ?? "");
      setSettle((s) => ({
        ...s,
        type: s.type || lookups.settings?.distribution_claim_settlement_default || "credit_note",
        amount: detail.data.remaining_amount ?? "",
        supplier_id: detail.data.supplier_id || "",
      }));
    } catch (err) {
      toast.error(errMsg(err, "Could not load claim."));
    }
  }, [id, lookups.settings]);

  useEffect(() => { load(); }, [load]);
  useCtrlAlt({ escape: onBack });

  const act = async (fn, success) => {
    setBusy(true);
    try {
      const res = await fn();
      toast.success(success);
      await load();
      return res;
    } catch (err) {
      toast.error(errMsg(err, "Something went wrong."));
      return null;
    } finally { setBusy(false); }
  };

  if (!claim) {
    return (
      <PageShell icon={ClaimIcon} title="Company Claim" subtitle="Loading…"
        actions={<button type="button" className={btn} onClick={onBack}><BackIcon className="w-4 h-4" /> Back</button>}>
        <p className={muted}>Loading claim…</p>
      </PageShell>
    );
  }

  const st = CLAIM_STATUS[claim.status] || { label: claim.status, tone: "gray" };
  const remaining = num(claim.remaining_amount);
  const steps = ["draft", "sent", "approved", "settled"];
  const stepAt = claim.status === "rejected" ? 1 : steps.indexOf(claim.status);

  return (
    <PageShell
      icon={ClaimIcon}
      title={`${claim.claim_number} — ${claim.company_name}`}
      subtitle={`${claim.claim_type} · ${dateLabel(claim.claim_date)} · ${claim.age_days} days old${claim.revision > 1 ? ` · revision ${claim.revision}` : ""}${claim.is_opening ? " · Opening claim" : ""}`}
      actions={(
        <>
          <Badge tone={st.tone}>{st.label}</Badge>
          {has("claims.create") && ["draft", "rejected"].includes(claim.status) && (
            <button type="button" className={btn} onClick={() => onEdit(claim)}><PencilIcon className="w-4 h-4" /> Edit</button>
          )}
          <button type="button" className={btn} onClick={onBack}><BackIcon className="w-4 h-4" /> Claims</button>
        </>
      )}
    >
      <ol className="flex flex-wrap items-center gap-2" aria-label="Claim progress">
        {["Draft", "Sent", "Approved", "Settled"].map((label, i) => (
          <React.Fragment key={label}>
            <li className={`rounded-full px-3 py-1 text-sm font-medium ${
              claim.status === "rejected" && i === 2
                ? "bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300"
                : i <= stepAt
                  ? "bg-[#0e7490] text-white"
                  : "bg-gray-100 text-gray-500 dark:bg-slate-700 dark:text-slate-300"}`}>
              {claim.status === "rejected" && i === 2 ? "Rejected" : label}
            </li>
            {i < 3 && <li aria-hidden="true" className="text-gray-400">→</li>}
          </React.Fragment>
        ))}
      </ol>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <StatCard label="Claim amount" value={formatCurrency(claim.claim_amount)} />
        <StatCard label="Expected" value={formatCurrency(claim.expected_amount)} />
        <StatCard label="Approved" value={claim.approved_amount != null ? formatCurrency(claim.approved_amount) : "—"} />
        <StatCard label="Settled" value={formatCurrency(claim.settled_amount)} />
        <StatCard label="Still to come" value={claim.status === "approved" ? formatCurrency(remaining) : "—"}
          tone={claim.status === "approved" && remaining > 0 ? "warn" : undefined} />
      </div>

      <div className="overflow-x-auto">
        <table className="index-table w-full text-sm">
          <thead><tr><th>Product</th><th>Batch</th><th>Expiry</th><th>Qty</th><th>Rate</th><th>Claim %</th><th>Amount</th><th>Expected</th></tr></thead>
          <tbody>
            {(claim.items || []).map((it) => (
              <tr key={it.id}>
                <td className="font-semibold">{it.product_name}</td>
                <td>{it.batch_number || it.batch_no || "—"}</td>
                <td>{dateLabel(it.expiry_date)}</td>
                <td>{fmtQty(it.quantity)}</td>
                <td>{formatCurrency(it.rate)}</td>
                <td>{fmtQty(it.claim_percent)}%</td>
                <td>{formatCurrency(it.amount)}</td>
                <td>{formatCurrency(it.expected_amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {claim.notes && <p className="text-sm"><strong>Notes:</strong> {claim.notes}</p>}
      {claim.reject_reason && (
        <p className="text-sm text-red-700 dark:text-red-300"><strong>Company rejected:</strong> {claim.reject_reason}</p>
      )}

      <div className="grid lg:grid-cols-2 gap-4">
        <section className={cardCls} aria-label="Claim actions">
          <h2 className="font-semibold mb-3">What next?</h2>
          <div className="grid gap-3">
            {claim.status === "draft" && has("claims.create") && (
              <>
                {Boolean(lookups.settings?.distribution_claim_approval_required) ? (
                  <p className={muted}>
                    {claim.internally_approved
                      ? "Manager approved inside shop — ready to send."
                      : "Settings ask for manager approval before sending."}
                  </p>
                ) : null}
                {Boolean(lookups.settings?.distribution_claim_approval_required) && !claim.internally_approved && has("claims.approve") && (
                  <button type="button" className={btn} disabled={busy}
                    onClick={() => act(() => axios.post(`/api/distribution/claims/${id}/internal-approve`), "Approved inside shop.")}>
                    <CheckIcon className="w-4 h-4" /> Approve inside shop
                  </button>
                )}
                <button type="button" className={btnPrimary} disabled={busy}
                  onClick={() => act(() => axios.post(`/api/distribution/claims/${id}/send`), "Claim marked sent to company.")}>
                  <SendIcon className="w-4 h-4" /> Send to Company
                </button>
              </>
            )}
            {claim.status === "rejected" && has("claims.create") && (
              <button type="button" className={btnPrimary} disabled={busy}
                onClick={() => act(() => axios.post(`/api/distribution/claims/${id}/send`), `Claim resent — same number ${claim.claim_number}.`)}>
                <SendIcon className="w-4 h-4" /> Resend (same claim number)
              </button>
            )}
            {["sent", "approved"].includes(claim.status) && has("claims.approve") && (
              <div className="grid gap-2">
                <label className={labelCls} htmlFor="approve-amount">
                  {claim.status === "sent" ? "Company approved amount (part-approve is fine)" : "Change approved amount"}
                </label>
                <div className="flex gap-2">
                  <input id="approve-amount" type="number" min="0" step="any" className={inputCls}
                    value={approveAmount} onChange={(e) => setApproveAmount(e.target.value)} />
                  <button type="button" className={btnPrimary} disabled={busy}
                    onClick={() => act(
                      () => axios.post(`/api/distribution/claims/${id}/approve`, { approved_amount: Number(approveAmount) }),
                      "Claim approved.")}>
                    <CheckIcon className="w-4 h-4" /> Approve
                  </button>
                </div>
              </div>
            )}
            {["sent", "approved"].includes(claim.status) && has("claims.approve") && num(claim.settled_amount) === 0 && (
              <div className="grid gap-2">
                <label className={labelCls} htmlFor="reject-reason">Company rejected? Write why</label>
                <div className="flex gap-2">
                  <input id="reject-reason" className={inputCls} value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)} placeholder="e.g. Batch not from us" />
                  <button type="button" className={btn} disabled={busy}
                    onClick={() => act(
                      () => axios.post(`/api/distribution/claims/${id}/reject`, { reason: rejectReason }),
                      "Claim marked rejected — edit and resend when ready.")}>
                    <XIcon className="w-4 h-4" /> Rejected
                  </button>
                </div>
              </div>
            )}
            {claim.status === "settled" && (
              <p className="text-sm text-green-700 dark:text-green-300 flex items-center gap-2">
                <CheckIcon className="w-5 h-5" /> Fully settled. Nothing more to come on this claim.
              </p>
            )}
            {!has("claims.create") && !has("claims.approve") && !has("claims.settle") && (
              <p className={muted}>You can view this claim. Ask admin for claim permissions to act on it.</p>
            )}
          </div>

          {claim.status === "approved" && has("claims.settle") && (
            <div className="mt-5 border-t border-gray-200 dark:border-slate-700 pt-4 grid gap-3">
              <h3 className="font-semibold">Settle — money comes now</h3>
              <p className={muted}>
                This is the only step that posts money. Settling more than {formatCurrency(remaining)} is blocked.
              </p>
              <div>
                <label className={labelCls} htmlFor="settle-type">How did company settle?</label>
                <select id="settle-type" className={inputCls} value={settle.type}
                  onChange={(e) => setSettle((s) => ({ ...s, type: e.target.value }))}>
                  {Object.entries(SETTLEMENT_LABELS).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className={labelCls} htmlFor="settle-amount">Amount</label>
                  <input id="settle-amount" type="number" min="0" step="any" className={inputCls}
                    value={settle.amount} onChange={(e) => setSettle((s) => ({ ...s, amount: e.target.value }))} />
                </div>
                <div>
                  <label className={labelCls} htmlFor="settle-date">Date</label>
                  <input id="settle-date" type="date" className={inputCls}
                    value={settle.date} onChange={(e) => setSettle((s) => ({ ...s, date: e.target.value }))} />
                </div>
              </div>
              {(settle.type === "credit_note" || settle.type === "adjust_next_purchase") && (
                <div>
                  <label className={labelCls} htmlFor="settle-supplier">Supplier whose payable falls</label>
                  <select id="settle-supplier" className={inputCls} value={settle.supplier_id}
                    onChange={(e) => setSettle((s) => ({ ...s, supplier_id: e.target.value }))}>
                    <option value="">Company default supplier</option>
                    {lookups.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
              )}
              {(settle.type === "cash_received" || settle.type === "bank_received") && (
                <div>
                  <label className={labelCls} htmlFor="settle-account">
                    {settle.type === "cash_received" ? "Cash account" : "Bank account"}
                  </label>
                  <select id="settle-account" className={inputCls} value={settle.account_id}
                    onChange={(e) => setSettle((s) => ({ ...s, account_id: e.target.value }))}>
                    <option value="">{settle.type === "cash_received" ? "Cash in Hand (default)" : "Pick bank account…"}</option>
                    {lookups.accounts
                      .filter((a) => settle.type === "bank_received" ? a.type !== "cash" : a.type === "cash")
                      .map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className={labelCls} htmlFor="settle-ref">Reference (credit note no / slip)</label>
                  <input id="settle-ref" className={inputCls} value={settle.reference}
                    onChange={(e) => setSettle((s) => ({ ...s, reference: e.target.value }))} />
                </div>
                <div>
                  <label className={labelCls} htmlFor="settle-note">Note</label>
                  <input id="settle-note" className={inputCls} value={settle.note}
                    onChange={(e) => setSettle((s) => ({ ...s, note: e.target.value }))} />
                </div>
              </div>
              <button type="button" className={btnPrimary} disabled={busy}
                onClick={() => act(() => axios.post(`/api/distribution/claims/${id}/settle`, {
                  settlement_type: settle.type,
                  amount: settle.amount === "" ? undefined : Number(settle.amount),
                  supplier_id: settle.supplier_id ? Number(settle.supplier_id) : undefined,
                  account_id: settle.account_id ? Number(settle.account_id) : undefined,
                  settlement_date: settle.date,
                  reference: settle.reference || null,
                  note: settle.note || null,
                }), settle.type === "adjust_next_purchase"
                  ? "Held for next purchase — nothing posted yet."
                  : "Settlement posted.")}>
                <CashIcon className="w-4 h-4" /> Post Settlement
              </button>
            </div>
          )}
        </section>

        <section className={cardCls} aria-label="Settlements and documents">
          <h2 className="font-semibold mb-3">Settlements</h2>
          {(claim.settlements || []).length === 0 && <p className={muted}>No settlement yet.</p>}
          <div className="grid gap-2">
            {(claim.settlements || []).map((s) => (
              <div key={s.id} className="rounded-lg border border-gray-200 dark:border-slate-700 p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{formatCurrency(s.amount)}</strong>
                  <span>{SETTLEMENT_LABELS[s.settlement_type] || s.settlement_type}</span>
                  <Badge tone={s.status === "posted" || s.status === "applied" ? "green" : s.status === "held" ? "amber" : "gray"}>
                    {s.status === "held" ? "Held for next purchase" : s.status}
                  </Badge>
                  <span className={muted}>{dateLabel(s.settlement_date)}</span>
                </div>
                <p className={`${muted} mt-1`}>
                  {s.supplier_name ? `Supplier: ${s.supplier_name} · ` : ""}
                  {s.account_name ? `Account: ${s.account_name} · ` : ""}
                  {s.payment_id ? `Payment #${s.payment_id} · ` : ""}
                  {s.purchase_invoice_id ? `Purchase invoice #${s.purchase_invoice_id} · ` : ""}
                  {s.reference ? `Ref: ${s.reference}` : ""}
                </p>
                {has("claims.settle") && s.status === "held" && (
                  <HeldApply settlement={s} busy={busy}
                    onApply={(purchaseId) => act(
                      () => axios.post(`/api/distribution/claims/settlements/${s.id}/apply`, { purchase_invoice_id: purchaseId }),
                      "Held claim adjusted in purchase — payable reduced.")} />
                )}
                {has("claims.settle") && ["posted", "held", "applied"].includes(s.status) && (
                  <button type="button" className={`${btn} mt-2`} disabled={busy}
                    onClick={() => {
                      if (window.confirm("Cancel this settlement? Money posting will be reversed.")) {
                        act(() => axios.post(`/api/distribution/claims/settlements/${s.id}/cancel`, {}),
                          "Settlement cancelled and reversed.");
                      }
                    }}>
                    Cancel settlement
                  </button>
                )}
              </div>
            ))}
          </div>

          <h2 className="font-semibold mt-5 mb-3">Documents</h2>
          {(claim.documents || []).length === 0 && (
            <p className={muted}>No documents. Attach claim form, company letter or photos.</p>
          )}
          <div className="grid gap-2">
            {(claim.documents || []).map((doc) => (
              <div key={doc.id} className="flex items-center gap-2 text-sm">
                <ClipIcon className="w-4 h-4 shrink-0" />
                <span className="min-w-0 truncate">{doc.original_name}</span>
                <span className={muted}>{doc.source === "phone_upload" ? "from phone" : "uploaded"}</span>
                <button type="button" className={`${btn} ml-auto`}
                  onClick={() => downloadBlob(
                    `/api/distribution/claims/${id}/documents/${doc.id}/download`,
                    doc.original_name).catch((e) => toast.error(errMsg(e, "Download failed.")))}>
                  <DownloadIcon className="w-4 h-4" /> Download
                </button>
                {has("claims.create") && (
                  <button type="button" className={btn} aria-label={`Remove ${doc.original_name}`}
                    onClick={() => act(
                      () => axios.delete(`/api/distribution/claims/${id}/documents/${doc.id}`),
                      "Document removed from claim.")}>
                    <TrashIcon className="w-4 h-4" />
                  </button>
                )}
              </div>
            ))}
          </div>
          {has("claims.create") && (
            <div className="mt-3 grid gap-2">
              <input ref={fileRef} type="file" accept=".jpg,.jpeg,.png,.pdf" className="hidden"
                aria-label="Upload claim document"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  const fd = new FormData();
                  fd.append("file", file);
                  await act(() => axios.post(`/api/distribution/claims/${id}/documents`, fd),
                    "Document attached.");
                }} />
              <button type="button" className={btn} disabled={busy} onClick={() => fileRef.current?.click()}>
                <ClipIcon className="w-4 h-4" /> Upload document (JPG/PNG/PDF)
              </button>
              {inbox.length > 0 && (
                <div className="flex gap-2">
                  <select className={inputCls} value={inboxId} onChange={(e) => setInboxId(e.target.value)}
                    aria-label="Phone upload document">
                    <option value="">Pick from Phone Upload inbox…</option>
                    {inbox.map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.target_label || row.note || `Upload #${row.id}`} · {dateLabel(row.created_at)}
                      </option>
                    ))}
                  </select>
                  <button type="button" className={btn} disabled={busy || !inboxId}
                    onClick={() => act(
                      () => axios.post(`/api/distribution/claims/${id}/documents`, { phone_upload_inbox_id: Number(inboxId) }),
                      "Phone document linked to claim.")}>
                    Link
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      <section className={cardCls} aria-label="Claim history">
        <h2 className="font-semibold mb-3">History</h2>
        <ol className="grid gap-2 text-sm">
          {(claim.events || []).map((ev) => (
            <li key={ev.id} className="flex flex-wrap gap-x-3 gap-y-1">
              <span className={muted}>{String(ev.created_at || "").slice(0, 16).replace("T", " ")}</span>
              <strong className="capitalize">{String(ev.event).replace(/_/g, " ")}</strong>
              {ev.from_status && ev.to_status && ev.from_status !== ev.to_status && (
                <span>{ev.from_status} → {ev.to_status}</span>
              )}
              {ev.amount != null && <span>{formatCurrency(ev.amount)}</span>}
              {ev.note && <span className={muted}>{ev.note}</span>}
              {ev.user_name && <span className={muted}>by {ev.user_name}</span>}
            </li>
          ))}
        </ol>
      </section>
    </PageShell>
  );
}

function HeldApply({ settlement, busy, onApply }) {
  const [purchaseId, setPurchaseId] = useState("");
  return (
    <div className="flex gap-2 mt-2">
      <input type="number" min="1" className={inputCls} value={purchaseId}
        onChange={(e) => setPurchaseId(e.target.value)}
        placeholder="Next purchase invoice ID" aria-label="Purchase invoice ID to adjust in" />
      <button type="button" className={btnPrimary} disabled={busy || !purchaseId}
        onClick={() => onApply(Number(purchaseId))}>
        Adjust in this purchase
      </button>
    </div>
  );
}

function ExpiryClaims({ lookups, onGenerated }) {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const [windowDays, setWindowDays] = useState(
    lookups.settings?.distribution_claim_expiry_window_days ?? 90);
  const [claimPercent, setClaimPercent] = useState(100);
  const [data, setData] = useState(null);
  const [picked, setPicked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await axios.get("/api/distribution/claims/expiry-candidates", {
        params: { window_days: windowDays },
      });
      setData(res.data);
      const all = new Set();
      for (const g of res.data.groups || []) {
        if (g.company_id) for (const b of g.lines) all.add(b.batch_id);
      }
      setPicked(all);
    } catch (err) {
      toast.error(errMsg(err, "Could not load expiry batches."));
    }
  }, [windowDays]);

  useEffect(() => { load(); }, [load]);

  const toggle = (batchId) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(batchId)) next.delete(batchId); else next.add(batchId);
    return next;
  });

  const pickedValue = useMemo(() => {
    let v = 0;
    for (const g of data?.groups || []) {
      for (const b of g.lines) if (picked.has(b.batch_id)) v += num(b.amount);
    }
    return v;
  }, [data, picked]);

  return (
    <section className={cardCls} aria-label="Expiry claims">
      <div className="flex flex-wrap items-end gap-3 mb-3">
        <div>
          <h2 className="font-semibold">Make expiry claims from batches</h2>
          <p className={muted}>
            Expired and near-expiry batches, grouped by company. Making claims changes no stock —
            batches stay on shelf until company settles.
          </p>
        </div>
        <div className="ml-auto flex items-end gap-2">
          <div>
            <label className={labelCls} htmlFor="expiry-window">Expiry within days</label>
            <input id="expiry-window" type="number" min="0" className="g-input py-2 text-sm w-28"
              value={windowDays} onChange={(e) => setWindowDays(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="expiry-percent">Claim %</label>
            <input id="expiry-percent" type="number" min="0" max="100" className="g-input py-2 text-sm w-24"
              value={claimPercent} onChange={(e) => setClaimPercent(e.target.value)} />
          </div>
          <button type="button" className={btn} onClick={load}>Refresh</button>
          {has("claims.create") && (
            <button type="button" className={btnPrimary} disabled={busy || picked.size === 0}
              onClick={async () => {
                setBusy(true);
                try {
                  const res = await axios.post("/api/distribution/claims/expiry-generate", {
                    batch_ids: [...picked],
                    claim_percent: Number(claimPercent),
                    window_days: Number(windowDays),
                  });
                  toast.success(`${res.data.claims.length} draft claim(s) made — one per company. Stock unchanged.`);
                  onGenerated();
                } catch (err) {
                  toast.error(errMsg(err, "Could not make expiry claims."));
                } finally { setBusy(false); }
              }}>
              Make Draft Claims ({picked.size} batches · {formatCurrency(pickedValue)})
            </button>
          )}
        </div>
      </div>
      {(data?.groups || []).map((group) => (
        <div key={group.company_id || "not-set"} className="mb-4">
          <h3 className="font-semibold text-sm mb-1">
            {group.company_name} · {group.lines.length} batch(es) · {formatCurrency(group.total_amount)} at cost
            {!group.company_id && (
              <span className="text-amber-600 dark:text-amber-400 font-normal">
                {" "}— link this brand to a company first (Companies page), then claim.
              </span>
            )}
          </h3>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead><tr>
                <th className="w-10">Pick</th><th>Product</th><th>Brand</th><th>Batch</th>
                <th>Expiry</th><th>Days left</th><th>Qty</th><th>Cost rate</th><th>Value at cost</th>
              </tr></thead>
              <tbody>
                {group.lines.map((b) => (
                  <tr key={b.batch_id}>
                    <td>
                      <input type="checkbox" checked={picked.has(b.batch_id)}
                        disabled={!group.company_id}
                        onChange={() => toggle(b.batch_id)}
                        aria-label={`Pick ${b.product_name} batch ${b.batch_number || ""}`} />
                    </td>
                    <td className="font-semibold">{b.product_name}</td>
                    <td>{b.brand_name || "—"}</td>
                    <td>{b.batch_number || "—"}</td>
                    <td>{dateLabel(b.expiry_date)}</td>
                    <td>{b.days_to_expiry < 0
                      ? <Badge tone="red">Expired {Math.abs(b.days_to_expiry)}d ago</Badge>
                      : `${b.days_to_expiry} days`}</td>
                    <td>{fmtQty(b.quantity)}</td>
                    <td>{formatCurrency(b.rate)}</td>
                    <td>{formatCurrency(b.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      {data && (data.groups || []).length === 0 && (
        <p className={muted}>No expired or near-expiry batches in this window. Good shelf.</p>
      )}
    </section>
  );
}

/* ============================ RECOVERY ============================ */

export function RecoveryPage() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const [tab, setTab] = useState("town");
  const [sheet, setSheet] = useState(null);
  const [daywise, setDaywise] = useState(null);
  const [loading, setLoading] = useState(true);
  const [townId, setTownId] = useState("");
  const [zoneId, setZoneId] = useState("");
  const [blockId, setBlockId] = useState("");
  const [salesmanId, setSalesmanId] = useState("");
  const [query, setQuery] = useState("");
  const [collectFor, setCollectFor] = useState(null);
  const [printFormat, setPrintFormat] = useState("");
  const [urdu, setUrdu] = useState(null);
  const [dayFrom, setDayFrom] = useState(monthStart());
  const [dayTo, setDayTo] = useState(todayStr());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [sheetRes, dayRes] = await Promise.all([
        axios.get("/api/distribution/recovery", {
          params: {
            town_id: townId || undefined,
            zone_id: zoneId || undefined,
            block_id: blockId || undefined,
            salesman_id: salesmanId || undefined,
            q: query || undefined,
          },
        }),
        axios.get("/api/distribution/recovery/daywise", {
          params: { from: dayFrom, to: dayTo },
        }).catch(() => ({ data: null })),
      ]);
      setSheet(sheetRes.data);
      setDaywise(dayRes.data);
    } catch (err) {
      toast.error(errMsg(err, "Could not load recovery."));
    } finally { setLoading(false); }
  }, [townId, zoneId, blockId, salesmanId, query, dayFrom, dayTo]);

  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  useEffect(() => {
    if (lookups.settings) {
      setPrintFormat((f) => f || lookups.settings.distribution_recovery_print_default || "a4");
      setUrdu((u) => (u === null ? Boolean(lookups.settings.distribution_recovery_urdu_headings) : u));
    }
  }, [lookups.settings]);

  const printUrl = (format) => {
    const params = new URLSearchParams({ format, urdu: urdu ? "1" : "0" });
    if (townId) params.set("town_id", townId);
    if (zoneId) params.set("zone_id", zoneId);
    if (blockId) params.set("block_id", blockId);
    if (salesmanId) params.set("salesman_id", salesmanId);
    return `/api/distribution/recovery/print?${params.toString()}`;
  };

  useCtrlAlt({
    p: () => openPrint(printUrl(printFormat || "a4")),
    escape: () => setCollectFor(null),
  });

  const totals = sheet?.totals || {};

  if (collectFor) {
    return (
      <CollectPayment
        customer={collectFor}
        lookups={lookups}
        onBack={() => setCollectFor(null)}
        onSaved={() => { setCollectFor(null); load(); }}
      />
    );
  }

  return (
    <PageShell
      icon={RouteIcon}
      title="Recovery — Udhar Collection"
      subtitle="Zone / block / town-wise who owes what. Totals match Outstanding Aging exactly; unassigned is never dropped."
      actions={(
        <>
          <select value={printFormat || "a4"} onChange={(e) => setPrintFormat(e.target.value)}
            aria-label="Recovery sheet print size" className="g-input w-auto py-2 text-sm">
            <option value="a4">A4 sheet</option>
            <option value="thermal">Thermal roll</option>
          </select>
          <label className="flex items-center gap-1.5 text-sm cursor-pointer">
            <input type="checkbox" checked={Boolean(urdu)} onChange={(e) => setUrdu(e.target.checked)} />
            Urdu headings
          </label>
          <button type="button" className={btnPrimary} title="Print recovery sheet (Ctrl+Alt+P)"
            onClick={() => openPrint(printUrl(printFormat || "a4"))}>
            <PrintIcon className="w-4 h-4" /> Print Sheet
          </button>
        </>
      )}
    >
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard label="Total due (udhar)" value={formatCurrency(totals.total_due)}
          hint={`${num(totals.customer_count)} customer(s) with balance`} />
        <StatCard label="Overdue" value={formatCurrency(totals.total_overdue)}
          hint="Past credit days" tone={num(totals.total_overdue) ? "bad" : undefined} />
        <StatCard label="Collected today" value={formatCurrency(totals.collected_today)}
          hint="Cash, cheque, bank — all receipts today" />
        <StatCard label="Aging check" value={formatCurrency(totals.aging_total_due)}
          hint={num(totals.unassigned_due) > 0
            ? `Includes ${formatCurrency(totals.unassigned_due)} with no town — assign town to place it in a zone/block`
            : num(totals.total_due) === num(totals.aging_total_due)
              ? "Matches Outstanding Aging exactly ✓"
              : "Filtered view — clear filters to match Aging"} />
      </div>

      <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Recovery views">
        {[["town", "Town-wise Sheet"], ["daywise", "Day-wise Recovery"]].map(([v, label]) => (
          <button key={v} type="button" role="tab" aria-selected={tab === v}
            className={tab === v ? btnPrimary : btn} onClick={() => setTab(v)}>
            {label}
          </button>
        ))}
        {tab === "town" && (
          <>
            <select value={townId} onChange={(e) => setTownId(e.target.value)} aria-label="Town filter" className="g-input w-auto py-2 text-sm">
              <option value="">Town: All</option>
              {lookups.towns.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <select value={zoneId} onChange={(e) => setZoneId(e.target.value)} aria-label="Zone filter" className="g-input w-auto py-2 text-sm">
              <option value="">Zone: All</option>
              {(lookups.zones || []).map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
            </select>
            <select value={blockId} onChange={(e) => setBlockId(e.target.value)} aria-label="Block filter" className="g-input w-auto py-2 text-sm">
              <option value="">Block: All</option>
              {(lookups.blocks || []).filter((b) => !zoneId || String(b.zone_id) === String(zoneId))
                .map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            <select value={salesmanId} onChange={(e) => setSalesmanId(e.target.value)} aria-label="Salesman filter" className="g-input w-auto py-2 text-sm">
              <option value="">Salesman: All</option>
              {lookups.salesmen.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <input value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder="Search customer…" aria-label="Search customer"
              className="g-input py-2 text-sm w-56" />
          </>
        )}
        {tab === "daywise" && (
          <>
            <label className="text-sm">From <input type="date" className="g-input py-2 text-sm w-auto"
              value={dayFrom} onChange={(e) => setDayFrom(e.target.value)} /></label>
            <label className="text-sm">To <input type="date" className="g-input py-2 text-sm w-auto"
              value={dayTo} onChange={(e) => setDayTo(e.target.value)} /></label>
          </>
        )}
        <p className={`${muted} ml-auto`}><span className="people-shortcut">Ctrl+Alt+P</span> print sheet</p>
      </div>

      {sheet?.route_reconcile && (
        <p className="text-sm" data-route-reconcile>
          <strong>Route totals:</strong>{" "}
          {(sheet.route_reconcile.zones || []).map((z) => `${z.name} ${formatCurrency(z.total_due)}`).join(" · ")}
          {" "}· Unassigned {formatCurrency(sheet.route_reconcile.unassigned?.total_due)}
          {" "}· Total {formatCurrency(sheet.route_reconcile.total_due)}
          {sheet.route_reconcile.reconciles ? " ✓ zone = blocks + unassigned = total" : ""}
        </p>
      )}

      {loading && <p className={muted}>Loading recovery…</p>}

      {!loading && tab === "town" && (sheet?.towns || []).map((town) => (
        <section key={town.town_id || "not-set"} aria-label={`Recovery ${town.town_name}`}>
          <h2 className="font-semibold mb-2">
            {[town.zone_name, town.block_name, town.town_name].filter(Boolean).join(" › ")}
            {" "}· {town.customers.length} customer(s) · Due {formatCurrency(town.total_due)}
            {num(town.total_overdue) > 0 && (
              <span className="text-red-600 dark:text-red-400"> · Overdue {formatCurrency(town.total_overdue)}</span>
            )}
          </h2>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead><tr>
                <th>Customer</th><th>Type</th><th>Salesman</th><th>Phone</th>
                <th>Credit limit</th><th>Days</th><th>Oldest bill</th><th>Last payment</th>
                <th>Collected today</th><th>Total due</th><th>Overdue</th><th className="text-center w-36">Actions</th>
              </tr></thead>
              <tbody>
                {town.customers.map((c) => (
                  <tr key={c.customer_id}>
                    <td className="font-semibold">
                      {c.customer_name}
                      {c.area_name ? <span className={muted}> · {c.area_name}</span> : null}
                      {c.over_limit && <> <Badge tone="red">Over limit</Badge></>}
                    </td>
                    <td>{c.customer_type || "—"}</td>
                    <td>{c.salesman_name || "Not Set"}</td>
                    <td>{c.phone || "—"}</td>
                    <td>{num(c.credit_limit) ? formatCurrency(c.credit_limit) : "—"}</td>
                    <td>{c.credit_days ?? "—"}</td>
                    <td>{c.oldest_due_date ? `${dateLabel(c.oldest_due_date)} (${c.oldest_age_days}d)` : "—"}</td>
                    <td>{c.last_payment_date ? `${dateLabel(c.last_payment_date)} · ${formatCurrency(c.last_payment_amount)}` : "—"}</td>
                    <td>{num(c.collected_today) ? formatCurrency(c.collected_today) : "—"}</td>
                    <td className="font-semibold">{formatCurrency(c.total_due)}</td>
                    <td>{num(c.overdue) ? <span className="text-red-600 dark:text-red-400 font-semibold">{formatCurrency(c.overdue)}</span> : "—"}</td>
                    <td>
                      <div className="flex items-center justify-center gap-1.5">
                        {has("recovery.collect") && (
                          <button type="button" className={btnPrimary} onClick={() => setCollectFor(c)}>
                            <CashIcon className="w-4 h-4" /> Collect
                          </button>
                        )}
                        <Link className={btn} to={`/customer-ledger?customer_id=${c.customer_id}`}>Ledger</Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      {!loading && tab === "town" && (sheet?.towns || []).length === 0 && (
        <p className={muted}>No customer owes anything here. Recovery clear.</p>
      )}

      {!loading && tab === "daywise" && daywise && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <StatCard label="Collected in period" value={formatCurrency(daywise.totals.total)}
              hint={`${num(daywise.totals.count)} receipt(s)`} />
            <StatCard label="Cash" value={formatCurrency(daywise.totals.cash)} />
            <StatCard label="Cheque" value={formatCurrency(daywise.totals.cheque)}
              hint={num(daywise.totals.cheques_waiting_count)
                ? `${daywise.totals.cheques_waiting_count} cheque(s) waiting to clear · ${formatCurrency(daywise.totals.cheques_waiting_amount)}`
                : "No cheques waiting"} />
            <StatCard label="Bank / wallet / card" value={formatCurrency(num(daywise.totals.bank) + num(daywise.totals.other))} />
          </div>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead><tr>
                <th>Date</th><th>Receipts</th>
                <th>Cash</th><th>Cheque</th><th>Bank</th><th>Other</th><th>Total</th>
              </tr></thead>
              <tbody>
                {(daywise.days || []).map((d) => (
                  <tr key={d.date}>
                    <td className="font-semibold">{d.date}</td>
                    <td>{d.count}</td>
                    <td>{formatCurrency(d.cash)}</td>
                    <td>{formatCurrency(d.cheque)}</td>
                    <td>{formatCurrency(d.bank)}</td>
                    <td>{formatCurrency(d.other)}</td>
                    <td className="font-semibold">{formatCurrency(d.total)}</td>
                  </tr>
                ))}
                {(daywise.days || []).length === 0 && (
                  <tr><td colSpan={7} className="px-3 py-10 text-center text-gray-500">No collections in this period.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          {(daywise.salesmen || []).length > 0 && (
            <div className="overflow-x-auto">
              <table className="index-table w-full text-sm">
                <thead><tr>
                  <th>Collected by</th><th>Receipts</th><th>Cash</th><th>Cheque</th>
                  <th>Bank</th><th>Other</th><th>Total</th>
                </tr></thead>
                <tbody>
                  {daywise.salesmen.map((d) => (
                    <tr key={d.salesman_id || "not-set"}>
                      <td className="font-semibold">{d.salesman_name}</td>
                      <td>{d.count}</td>
                      <td>{formatCurrency(d.cash)}</td>
                      <td>{formatCurrency(d.cheque)}</td>
                      <td>{formatCurrency(d.bank)}</td>
                      <td>{formatCurrency(d.other)}</td>
                      <td className="font-semibold">{formatCurrency(d.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className={muted}>
            Cheques count on the day received and stay flagged “waiting” until they clear;
            a bounced cheque reverses its receipt everywhere.
          </p>
        </>
      )}
    </PageShell>
  );
}

function CollectPayment({ customer, lookups, onBack, onSaved }) {
  const { formatCurrency } = useCurrency();
  const [bills, setBills] = useState(null);
  const [form, setForm] = useState({
    amount: "", date: todayStr(), method: "cash",
    salesman_id: customer.salesman_id || "",
    cheque_no: "", cheque_date: "", bank_name: "", account_id: "", note: "",
    allocation_mode: lookups.settings?.distribution_collection_allocation_default || "oldest_first",
  });
  const [manual, setManual] = useState({});
  const [saving, setSaving] = useState(false);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  useEffect(() => {
    axios.get(`/api/distribution/recovery/customer/${customer.customer_id}/bills`)
      .then((r) => setBills(r.data))
      .catch((err) => toast.error(errMsg(err, "Could not load open bills.")));
  }, [customer.customer_id]);

  const plan = useMemo(() => {
    const amount = num(form.amount);
    const open = bills?.bills || [];
    if (form.allocation_mode === "manual") {
      const allocations = open
        .map((b) => ({ invoice_id: b.invoice_id, amount: num(manual[b.invoice_id]) }))
        .filter((a) => a.amount > 0);
      const allocated = allocations.reduce((s, a) => s + a.amount, 0);
      return { allocations, allocated, advance: Math.max(0, amount - allocated) };
    }
    let left = amount;
    const allocations = [];
    for (const b of open) {
      if (left <= 0) break;
      const take = Math.min(left, num(b.allocatable_due));
      if (take > 0) allocations.push({ invoice_id: b.invoice_id, amount: take });
      left -= take;
    }
    return { allocations, allocated: amount - Math.max(0, left), advance: Math.max(0, left) };
  }, [form.amount, form.allocation_mode, bills, manual]);

  const save = useCallback(async () => {
    if (!(num(form.amount) > 0)) { toast.error("Enter collection amount."); return; }
    setSaving(true);
    try {
      const res = await axios.post("/api/distribution/recovery/collect", {
        customer_id: customer.customer_id,
        amount: Number(form.amount),
        date: form.date,
        method: form.method,
        salesman_id: form.salesman_id ? Number(form.salesman_id) : null,
        cheque_no: form.cheque_no || null,
        cheque_date: form.cheque_date || null,
        bank_name: form.bank_name || null,
        account_id: form.account_id ? Number(form.account_id) : undefined,
        note: form.note || null,
        allocation_mode: form.allocation_mode,
        allocations: form.allocation_mode === "manual" ? plan.allocations : undefined,
      });
      toast.success(
        `Collected ${formatCurrency(res.data.payment.amount)} from ${customer.customer_name}` +
        (num(res.data.advance) > 0 ? ` — ${formatCurrency(res.data.advance)} kept as advance.` : "."));
      onSaved(res.data);
    } catch (err) {
      toast.error(errMsg(err, "Could not save collection."));
    } finally { setSaving(false); }
  }, [form, plan, customer, formatCurrency, onSaved]);

  useCtrlAlt({ s: () => { if (!saving) save(); }, escape: onBack });

  const allocationFor = (billId) =>
    plan.allocations.find((a) => a.invoice_id === billId)?.amount || 0;

  return (
    <PageShell
      icon={CashIcon}
      title={`Collect — ${customer.customer_name}`}
      subtitle={`Total due ${formatCurrency(customer.total_due)}${num(customer.overdue) ? ` · overdue ${formatCurrency(customer.overdue)}` : ""} · ${customer.town_name || ""}`}
      actions={(
        <>
          <button type="button" className={btn} onClick={onBack}><BackIcon className="w-4 h-4" /> Recovery</button>
          <button type="button" className={btnPrimary} disabled={saving} onClick={save} title="Save collection (Ctrl+Alt+S)">
            {saving ? "Saving…" : "Save Collection"}
          </button>
        </>
      )}
    >
      <div className="grid lg:grid-cols-[22rem_1fr] gap-4 items-start">
        <section className={cardCls} aria-label="Collection details">
          <div className="grid gap-3">
            <div>
              <label className={labelCls} htmlFor="collect-amount">Amount received *</label>
              <input id="collect-amount" type="number" min="0" step="any" autoFocus
                className={`${inputCls} text-lg font-semibold`} value={form.amount}
                onChange={(e) => set("amount", e.target.value)} placeholder="0" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className={labelCls} htmlFor="collect-date">Date</label>
                <input id="collect-date" type="date" className={inputCls} value={form.date}
                  onChange={(e) => set("date", e.target.value)} />
              </div>
              <div>
                <label className={labelCls} htmlFor="collect-method">How paid?</label>
                <select id="collect-method" className={inputCls} value={form.method}
                  onChange={(e) => set("method", e.target.value)}>
                  <option value="cash">Cash</option>
                  <option value="cheque">Cheque</option>
                  <option value="bank_transfer">Bank transfer</option>
                  <option value="wallet">Wallet (JazzCash/EasyPaisa)</option>
                  <option value="card">Card</option>
                </select>
              </div>
            </div>
            <div>
              <label className={labelCls} htmlFor="collect-salesman">Collected by</label>
              <select id="collect-salesman" className={inputCls} value={form.salesman_id}
                onChange={(e) => set("salesman_id", e.target.value)}>
                <option value="">Counter / not set</option>
                {lookups.salesmen.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
            {form.method === "cheque" && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className={labelCls} htmlFor="collect-cheque-no">Cheque no</label>
                    <input id="collect-cheque-no" className={inputCls} value={form.cheque_no}
                      onChange={(e) => set("cheque_no", e.target.value)} />
                  </div>
                  <div>
                    <label className={labelCls} htmlFor="collect-cheque-date">Cheque date</label>
                    <input id="collect-cheque-date" type="date" className={inputCls} value={form.cheque_date}
                      onChange={(e) => set("cheque_date", e.target.value)} />
                  </div>
                </div>
                <div>
                  <label className={labelCls} htmlFor="collect-bank-name">Bank name</label>
                  <input id="collect-bank-name" className={inputCls} value={form.bank_name}
                    onChange={(e) => set("bank_name", e.target.value)} />
                </div>
                <p className={muted}>Cheque counts today, cash moves when it clears. Bounce reverses it.</p>
              </>
            )}
            {form.method !== "cash" && form.method !== "cheque" && (
              <div>
                <label className={labelCls} htmlFor="collect-account">Received in account</label>
                <select id="collect-account" className={inputCls} value={form.account_id}
                  onChange={(e) => set("account_id", e.target.value)}>
                  <option value="">Default bank account</option>
                  {lookups.accounts.filter((a) => a.type !== "cash")
                    .map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </div>
            )}
            <div>
              <label className={labelCls} htmlFor="collect-note">Note</label>
              <input id="collect-note" className={inputCls} value={form.note}
                onChange={(e) => set("note", e.target.value)} placeholder="Optional" />
            </div>
            <div className="rounded-lg bg-gray-50 dark:bg-slate-900/40 p-3 text-sm grid gap-1">
              <p>Adjusts bills: <strong>{formatCurrency(plan.allocated)}</strong></p>
              <p>Kept as advance: <strong>{formatCurrency(plan.advance)}</strong></p>
              {num(bills?.unapplied_credit) > 0 && (
                <p className={muted}>Customer already has {formatCurrency(bills.unapplied_credit)} advance credit.</p>
              )}
            </div>
          </div>
        </section>

        <section className={cardCls} aria-label="Bill adjustment">
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <h2 className="font-semibold">Which bills does this clear?</h2>
            <div className="ml-auto flex gap-2" role="group" aria-label="Allocation mode">
              <button type="button" className={form.allocation_mode === "oldest_first" ? btnPrimary : btn}
                onClick={() => set("allocation_mode", "oldest_first")}>
                Oldest bill first
              </button>
              <button type="button" className={form.allocation_mode === "manual" ? btnPrimary : btn}
                onClick={() => set("allocation_mode", "manual")}>
                I will pick bills
              </button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead><tr>
                <th>Bill</th><th>Date</th><th>Bill total</th><th>Already paid</th>
                <th>Still due</th><th>This collection clears</th>
              </tr></thead>
              <tbody>
                {!bills && <tr><td colSpan={6} className="px-3 py-8 text-center text-gray-500">Loading bills…</td></tr>}
                {(bills?.bills || []).map((b) => (
                  <tr key={b.invoice_id}>
                    <td className="font-semibold">{b.posted_number || `#${b.invoice_id}`}</td>
                    <td>{dateLabel(b.date)}</td>
                    <td>{formatCurrency(b.total)}</td>
                    <td>{formatCurrency(b.received)}</td>
                    <td className="font-semibold">{formatCurrency(b.allocatable_due)}</td>
                    <td>
                      {form.allocation_mode === "manual" ? (
                        <input type="number" min="0" max={b.allocatable_due} step="any"
                          className="g-input py-1.5 text-sm w-32"
                          value={manual[b.invoice_id] ?? ""} placeholder="0"
                          aria-label={`Amount against ${b.posted_number || b.invoice_id}`}
                          onChange={(e) => setManual((m) => ({ ...m, [b.invoice_id]: e.target.value }))} />
                      ) : (
                        <strong>{allocationFor(b.invoice_id) ? formatCurrency(allocationFor(b.invoice_id)) : "—"}</strong>
                      )}
                    </td>
                  </tr>
                ))}
                {bills && (bills.bills || []).length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-8 text-center text-gray-500">
                    No open bills — whole amount becomes customer advance.
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
          <p className={`${muted} mt-2`}>
            More than total due? Extra stays as customer advance and clears next bills automatically.
            <span className="people-shortcut ml-2">Ctrl+Alt+S</span> save
          </p>
        </section>
      </div>
    </PageShell>
  );
}

/* ============================ GROUP REPORTS ============================ */

const REPORT_TYPES = [
  ["sales", "Sales"], ["purchase", "Purchase"], ["stock", "Stock"],
  ["profit", "Profit"], ["aging", "Aging (Udhar)"],
];
const GROUP_BYS = [
  ["customer", "Customer"], ["company", "Company"], ["salesman", "Salesman"],
  ["town", "Town"], ["zone", "Zone"], ["block", "Block"], ["customer_type", "Customer Type"], ["product", "Product"],
  ["group", "Group / Category"],
];
const COMPARE_OPTIONS = [
  ["none", "No compare"], ["previous_period", "Previous period"],
  ["previous_month", "Previous month"], ["same_month_last_year", "Same month last year"],
];
const REPORT_COLUMNS = {
  sales: [
    ["gross", "Gross sale"], ["discount", "Discount"], ["returns", "Sale returns"],
    ["net_sale", "Net sale"], ["tax", "Tax"], ["invoices", "Bills"],
  ],
  purchase: [
    ["gross", "Gross purchase"], ["discount", "Discount"], ["returns", "Purchase returns"],
    ["net_purchase", "Net purchase"], ["tax", "Tax"], ["claim_adjustment", "Claim adjustment"],
    ["invoices", "Bills"],
  ],
  stock: [
    ["products", "Products"], ["quantity", "Quantity"], ["stock_value", "Stock value at cost"],
    ["claims_waiting", "Claims waiting"],
  ],
  profit: [
    ["net_sale", "Net sale"], ["cogs", "Cost of goods"], ["profit", "Profit"],
    ["margin_percent", "Margin %"], ["invoices", "Bills"],
  ],
  aging: [
    ["customers", "Customers"], ["current", "Not due"], ["d1_30", "1–30 days"],
    ["d31_60", "31–60"], ["d61_90", "61–90"], ["over_90", "Over 90"],
    ["overdue", "Overdue"], ["total_due", "Total due"],
  ],
};
const COUNT_COLUMNS = new Set(["invoices", "products", "customers"]);

export function GroupReportsPage() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const [report, setReport] = useState("sales");
  const [groupBy, setGroupBy] = useState("town");
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayStr());
  const [compare, setCompare] = useState("");
  const [search, setSearch] = useState("");
  const [data, setData] = useState(null);
  const [saved, setSaved] = useState([]);
  const [loading, setLoading] = useState(true);
  const [drill, setDrill] = useState(null);
  const [saveName, setSaveName] = useState("");

  useEffect(() => {
    if (lookups.settings && compare === "") {
      setCompare(lookups.settings.distribution_report_compare_default || "previous_month");
    }
  }, [lookups.settings, compare]);

  const loadSaved = useCallback(() => {
    axios.get("/api/distribution/reports/saved")
      .then((r) => setSaved(r.data.reports || [...(r.data.defaults || []), ...(r.data.saved || [])]))
      .catch(() => setSaved([]));
  }, []);
  useEffect(() => { loadSaved(); }, [loadSaved]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get("/api/distribution/reports/group", {
        params: { report_type: report, group_by: groupBy, from, to, compare: compare || "none" },
      });
      setData(res.data);
    } catch (err) {
      toast.error(errMsg(err, "Could not load report."));
    } finally { setLoading(false); }
  }, [report, groupBy, from, to, compare]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);

  const exportParams = () => new URLSearchParams({
    report, group_by: groupBy, from, to, compare: compare || "none",
  }).toString();

  useCtrlAlt({
    p: () => openPrint(`/api/distribution/reports/group/export?${exportParams()}&format=print`),
    escape: () => setDrill(null),
  });

  const columns = REPORT_COLUMNS[report] || [];
  const primary = data?.primary_metric;
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.rows || []).filter((r) => !q || String(r.label).toLowerCase().includes(q));
  }, [data, search]);

  const cell = (row, key) => {
    const v = row[key];
    if (v == null) return "—";
    if (key === "margin_percent") return `${num(v).toFixed(1)}%`;
    if (COUNT_COLUMNS.has(key)) return fmtQty(v);
    return formatCurrency(v);
  };

  const openDrill = async (row) => {
    try {
      const res = await axios.get("/api/distribution/reports/group/drilldown", {
        params: { report_type: report, group_by: groupBy, from, to, group_key: row.key },
      });
      setDrill({ row, ...res.data });
    } catch (err) {
      toast.error(errMsg(err, "Could not open details."));
    }
  };

  const applySaved = (s) => {
    setReport(s.report_type || s.report);
    setGroupBy(s.group_by);
    if (s.compare_mode || s.compare) setCompare(s.compare_mode || s.compare);
    if (s.date_mode === "this_month") { setFrom(monthStart()); setTo(todayStr()); }
    toast.success(`Report: ${s.name}`);
  };

  return (
    <PageShell
      icon={ChartIcon}
      title="Group Reports"
      subtitle="Sales, purchase, stock, profit and udhar — grouped your way, compared with last period."
      actions={(
        <>
          {has("distribution.reports.export") && (
            <>
              <button type="button" className={btn}
                onClick={() => downloadBlob(
                  `/api/distribution/reports/group/export?${exportParams()}&format=csv`,
                  `${report}-by-${groupBy}.csv`).catch((e) => toast.error(errMsg(e, "Export failed.")))}>
                <DownloadIcon className="w-4 h-4" /> Excel / CSV
              </button>
              <button type="button" className={btn}
                onClick={() => downloadBlob(
                  `/api/distribution/reports/group/export?${exportParams()}&format=pdf`,
                  `${report}-by-${groupBy}.pdf`).catch((e) => toast.error(errMsg(e, "Export failed.")))}>
                <DownloadIcon className="w-4 h-4" /> PDF
              </button>
            </>
          )}
          <button type="button" className={btnPrimary} title="Print report (Ctrl+Alt+P)"
            onClick={() => openPrint(`/api/distribution/reports/group/export?${exportParams()}&format=print`)}>
            <PrintIcon className="w-4 h-4" /> Print
          </button>
        </>
      )}
    >
      <div className="flex flex-wrap gap-2" aria-label="Saved reports">
        {saved.map((s) => (
          <span key={s.id} className="inline-flex items-center gap-1">
            <button type="button" className={btn} onClick={() => applySaved(s)}>
              {s.name}{s.is_default ? "" : " ★"}
            </button>
            {!s.is_default && (
              <button type="button" className={btn} aria-label={`Delete saved report ${s.name}`}
                onClick={async () => {
                  await axios.delete(`/api/distribution/reports/saved/${s.id}`).catch(() => {});
                  loadSaved();
                }}>
                <TrashIcon className="w-4 h-4" />
              </button>
            )}
          </span>
        ))}
      </div>

      <div className="grid gap-3">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Report type">
          <span className="text-sm font-medium w-20">Report</span>
          {REPORT_TYPES.map(([v, label]) => (
            <button key={v} type="button" aria-pressed={report === v}
              className={report === v ? btnPrimary : btn} onClick={() => setReport(v)}>
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Group by">
          <span className="text-sm font-medium w-20">Group by</span>
          {GROUP_BYS.map(([v, label]) => (
            <button key={v} type="button" aria-pressed={groupBy === v}
              className={groupBy === v ? btnPrimary : btn} onClick={() => setGroupBy(v)}>
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className={labelCls} htmlFor="report-from">From</label>
            <input id="report-from" type="date" className="g-input py-2 text-sm w-auto"
              value={from} onChange={(e) => setFrom(e.target.value)} disabled={report === "stock" || report === "aging"} />
          </div>
          <div>
            <label className={labelCls} htmlFor="report-to">To</label>
            <input id="report-to" type="date" className="g-input py-2 text-sm w-auto"
              value={to} onChange={(e) => setTo(e.target.value)} disabled={report === "stock" || report === "aging"} />
          </div>
          <div>
            <label className={labelCls} htmlFor="report-compare">Compare with</label>
            <select id="report-compare" className="g-input py-2 text-sm w-auto"
              value={compare || "none"} onChange={(e) => setCompare(e.target.value)}
              disabled={report === "stock" || report === "aging"}>
              {COMPARE_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </div>
          <input value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search in report…" aria-label="Search in report"
            className="g-input py-2 text-sm w-52" />
          <div className="flex gap-2 ml-auto">
            <input value={saveName} onChange={(e) => setSaveName(e.target.value)}
              placeholder="Name to save this report" aria-label="Saved report name"
              className="g-input py-2 text-sm w-52" />
            <button type="button" className={btn} disabled={!saveName.trim()}
              onClick={async () => {
                try {
                  await axios.post("/api/distribution/reports/saved", {
                    name: saveName.trim(), report_type: report, group_by: groupBy,
                    compare_mode: compare || "none",
                  });
                  setSaveName("");
                  loadSaved();
                  toast.success("Report saved.");
                } catch (err) { toast.error(errMsg(err, "Could not save report.")); }
              }}>
              Save Report
            </button>
          </div>
        </div>
        {(report === "stock" || report === "aging") && (
          <p className={muted}>
            {report === "stock"
              ? "Stock is today’s shelf — dates and compare do not apply."
              : "Aging is today’s udhar — dates and compare do not apply."}
          </p>
        )}
      </div>

      {data?.definition && (
        <p className="rounded-lg bg-cyan-50 dark:bg-cyan-950/40 text-[#0e7490] dark:text-cyan-200 px-3 py-2 text-sm">
          {data.definition}
          {data.partial && " Some old bills have no saved cost — profit for those is estimated (marked partial)."}
        </p>
      )}

      <div className="overflow-x-auto">
        <table className="index-table w-full text-sm">
          <thead><tr>
            <th>{GROUP_BYS.find(([v]) => v === groupBy)?.[1] || "Group"}</th>
            {columns.map(([key, label]) => <th key={key}>{label}</th>)}
            <th>Share %</th>
            {data?.compare_range && <><th>Compare</th><th>Change</th><th>Change %</th></>}
          </tr></thead>
          <tbody>
            {loading && <tr><td colSpan={columns.length + 5} className="px-3 py-10 text-center text-gray-500">Loading report…</td></tr>}
            {!loading && rows.length === 0 && (
              <tr><td colSpan={columns.length + 5} className="px-3 py-10 text-center text-gray-500">
                Nothing in this period.
              </td></tr>
            )}
            {!loading && rows.map((row) => (
              <tr key={row.key} onDoubleClick={() => openDrill(row)}>
                <td>
                  <button type="button" className="font-semibold text-left hover:text-[#0e7490] cursor-pointer"
                    onClick={() => openDrill(row)} title="See bills behind this row">
                    {row.label}
                  </button>
                  {row.partial && <> <Badge tone="amber">estimated cost</Badge></>}
                </td>
                {columns.map(([key]) => (
                  <td key={key} className={key === primary ? "font-semibold" : ""}>{cell(row, key)}</td>
                ))}
                <td>{row.share_percent == null ? "—" : `${num(row.share_percent).toFixed(1)}%`}</td>
                {data?.compare_range && (
                  <>
                    <td>{row.compare_value == null ? "—" : formatCurrency(row.compare_value)}</td>
                    <td className={num(row.change) > 0 ? "text-green-700 dark:text-green-400" : num(row.change) < 0 ? "text-red-600 dark:text-red-400" : ""}>
                      {row.change == null ? "—" : formatCurrency(row.change)}
                    </td>
                    <td>{row.change_percent == null ? "—" : `${num(row.change_percent).toFixed(1)}%`}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
          {data?.totals && (
            <tfoot><tr>
              <td className="font-semibold">Total{search ? " (all rows)" : ""}</td>
              {columns.map(([key]) => (
                <td key={key} className="font-semibold">{cell(data.totals, key)}</td>
              ))}
              <td className="font-semibold">100%</td>
              {data?.compare_range && (
                <>
                  <td className="font-semibold">{data.totals.compare_value == null ? "—" : formatCurrency(data.totals.compare_value)}</td>
                  <td className="font-semibold">{data.totals.change == null ? "—" : formatCurrency(data.totals.change)}</td>
                  <td className="font-semibold">{data.totals.change_percent == null ? "—" : `${num(data.totals.change_percent).toFixed(1)}%`}</td>
                </>
              )}
            </tr></tfoot>
          )}
        </table>
      </div>
      <p className={muted}>
        Click a row to see bills behind it. Old bills without zone/block/town/salesman/type sit under “Not Set” (unassigned) — never dropped,
        so totals always match. Town, salesman and customer type are as written on the bill that day.
      </p>

      {drill && (
        <section className={cardCls} aria-label="Report details">
          <div className="flex items-center gap-2 mb-3">
            <h2 className="font-semibold">{drill.row.label} — details</h2>
            <button type="button" className={`${btn} ml-auto`} onClick={() => setDrill(null)}>
              <XIcon className="w-4 h-4" /> Close
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead><tr>
                <th>{drill.kind === "products" ? "Product" : drill.kind === "customers" ? "Customer" : "Bill"}</th>
                <th>Date / Town</th><th>Party</th><th>Amount</th><th>Due / Value</th>
              </tr></thead>
              <tbody>
                {(drill.rows || []).map((r) => (
                  <tr key={r.id}>
                    <td className="font-semibold">{r.invoice_number || r.name || `#${r.id}`}</td>
                    <td>{r.date ? dateLabel(r.date) : r.town_name || "—"}</td>
                    <td>{r.party_name || r.salesman_name || "—"}</td>
                    <td>{r.amount != null ? formatCurrency(r.amount) : r.total_due != null ? formatCurrency(r.total_due) : "—"}</td>
                    <td>{r.due != null ? formatCurrency(r.due)
                      : r.stock_value != null ? formatCurrency(r.stock_value)
                        : r.overdue != null ? formatCurrency(r.overdue) : "—"}</td>
                  </tr>
                ))}
                {(drill.rows || []).length === 0 && (
                  <tr><td colSpan={5} className="px-3 py-8 text-center text-gray-500">No detail rows.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </PageShell>
  );
}

/* ============================ DAY / CASH BOOK ============================ */

export function DayCashBookPage() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState(searchParams.get("tab") === "cash" ? "cash" : "day");
  const [date, setDate] = useState(todayStr());
  const [type, setType] = useState("all");
  const [accountId, setAccountId] = useState("");
  const [day, setDay] = useState(null);
  const [cash, setCash] = useState(null);
  const [loading, setLoading] = useState(true);
  const [counted, setCounted] = useState("");
  const [closeNote, setCloseNote] = useState("");
  const [postDifference, setPostDifference] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [dayRes, cashRes] = await Promise.all([
        axios.get("/api/distribution/books/day", { params: { date } }),
        axios.get("/api/distribution/books/cash", {
          params: { date, account_id: accountId || undefined },
        }),
      ]);
      setDay(dayRes.data);
      setCash(cashRes.data);
      if (!accountId && cashRes.data.account?.id) setAccountId(String(cashRes.data.account.id));
      setCounted(cashRes.data.day_close?.counted_amount ?? "");
      setCloseNote(cashRes.data.day_close?.note || "");
    } catch (err) {
      toast.error(errMsg(err, "Could not load books."));
    } finally { setLoading(false); }
  }, [date, accountId]);
  useEffect(() => { load(); }, [load]);

  useCtrlAlt({ p: () => window.print() });

  const dayRows = useMemo(() => (day?.entries || []).filter((e) => {
    if (type === "all") return true;
    if (type === "memo") return e.is_memo;
    if (type === "cash") return !e.is_memo;
    return e.type === type;
  }), [day, type]);

  const difference = counted === "" || !cash ? null : num(counted) - num(cash.closing);

  return (
    <PageShell
      icon={BookIcon}
      title="Day Book & Cash Book"
      subtitle="Every entry of the day in time order. Memo entries move no cash and stay out of cash totals."
      actions={(
        <button type="button" className={btn} title="Print (Ctrl+Alt+P)" onClick={() => window.print()}>
          <PrintIcon className="w-4 h-4" /> Print
        </button>
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-2" role="tablist" aria-label="Book views">
          {[["day", "Day Book"], ["cash", "Cash Book"]].map(([v, label]) => (
            <button key={v} type="button" role="tab" aria-selected={tab === v}
              className={tab === v ? btnPrimary : btn} onClick={() => setTab(v)}>
              {label}
            </button>
          ))}
        </div>
        <label className="text-sm">Date{" "}
          <input type="date" className="g-input py-2 text-sm w-auto" value={date}
            onChange={(e) => setDate(e.target.value)} />
        </label>
        {tab === "day" && (
          <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Entry type filter"
            className="g-input w-auto py-2 text-sm">
            <option value="all">All entries</option>
            <option value="cash">Cash entries only</option>
            <option value="memo">Memo (no cash) only</option>
            <option value="sale">Sales</option>
            <option value="purchase">Purchases</option>
            <option value="receipt">Receipts</option>
            <option value="payment">Payments</option>
            <option value="expense">Expenses</option>
            <option value="claim">Claims (memo)</option>
          </select>
        )}
        {tab === "cash" && (
          <select value={accountId} onChange={(e) => setAccountId(e.target.value)} aria-label="Account"
            className="g-input w-auto py-2 text-sm">
            {lookups.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        )}
      </div>

      {loading && <p className={muted}>Loading book…</p>}

      {!loading && tab === "day" && day && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <StatCard label="Cash in" value={formatCurrency(day.totals.cash_in)} />
            <StatCard label="Cash out" value={formatCurrency(day.totals.cash_out)} />
            <StatCard label="Net cash" value={formatCurrency(day.totals.net_cash)}
              tone={num(day.totals.net_cash) < 0 ? "bad" : undefined} />
            <StatCard label="Memo entries" value={num(day.totals.memo_count)}
              hint="No cash moved — claims, credit notes, udhar bills" />
          </div>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead><tr>
                <th>Time</th><th>Entry</th><th>Party</th><th>Cash in</th><th>Cash out</th><th>Note</th>
              </tr></thead>
              <tbody>
                {dayRows.map((e, i) => (
                  <tr key={`${e.type}-${e.id}-${i}`} className={e.is_memo ? "opacity-70" : ""}>
                    <td>{timeLabel(e.time)}</td>
                    <td>
                      {e.link ? (
                        <Link className="font-semibold hover:text-[#0e7490]" to={e.link}>{e.label}</Link>
                      ) : <span className="font-semibold">{e.label}</span>}
                      {e.is_memo && <> <Badge tone="amber">Memo — no cash</Badge></>}
                    </td>
                    <td>{e.party_name || "—"}</td>
                    <td>{num(e.cash_in) ? formatCurrency(e.cash_in) : "—"}</td>
                    <td>{num(e.cash_out) ? formatCurrency(e.cash_out) : "—"}</td>
                    <td className={muted}>{e.note || ""}</td>
                  </tr>
                ))}
                {dayRows.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-10 text-center text-gray-500">No entries this day.</td></tr>
                )}
              </tbody>
              <tfoot><tr>
                <td colSpan={3} className="font-semibold">Cash totals (memo excluded)</td>
                <td className="font-semibold">{formatCurrency(day.totals.cash_in)}</td>
                <td className="font-semibold">{formatCurrency(day.totals.cash_out)}</td>
                <td className="font-semibold">Net {formatCurrency(day.totals.net_cash)}</td>
              </tr></tfoot>
            </table>
          </div>
        </>
      )}

      {!loading && tab === "cash" && cash && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <StatCard label={`Opening — ${cash.account?.name || "account"}`} value={formatCurrency(cash.opening)} />
            <StatCard label="Received" value={formatCurrency(cash.received)} />
            <StatCard label="Paid" value={formatCurrency(cash.paid)} />
            <StatCard label="Closing (book)" value={formatCurrency(cash.closing)}
              hint={cash.day_close ? `Day closed · counted ${formatCurrency(cash.day_close.counted_amount)}` : "Not closed yet"} />
          </div>
          <div className="overflow-x-auto">
            <table className="index-table w-full text-sm">
              <thead><tr>
                <th>Time</th><th>Entry</th><th>Received</th><th>Paid</th><th>Balance</th>
              </tr></thead>
              <tbody>
                <tr>
                  <td>—</td><td className="font-semibold">Opening balance</td>
                  <td>—</td><td>—</td><td className="font-semibold">{formatCurrency(cash.opening)}</td>
                </tr>
                {(cash.entries || []).map((e) => (
                  <tr key={e.id}>
                    <td>{timeLabel(e.time)}</td>
                    <td>{e.description || e.type}</td>
                    <td>{num(e.received) ? formatCurrency(e.received) : "—"}</td>
                    <td>{num(e.paid) ? formatCurrency(e.paid) : "—"}</td>
                    <td className="font-semibold">{formatCurrency(e.running_balance)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr>
                <td colSpan={2} className="font-semibold">Closing balance</td>
                <td className="font-semibold">{formatCurrency(cash.received)}</td>
                <td className="font-semibold">{formatCurrency(cash.paid)}</td>
                <td className="font-semibold">{formatCurrency(cash.closing)}</td>
              </tr></tfoot>
            </table>
          </div>

          <section className={cardCls} aria-label="Day close">
            <h2 className="font-semibold mb-1">Close the day — count physical cash</h2>
            <p className={muted}>
              Book says {formatCurrency(cash.closing)}. Count the drawer and write it here.
              Difference is shown plainly and never adjusted silently.
            </p>
            <div className="flex flex-wrap items-end gap-3 mt-3">
              <div>
                <label className={labelCls} htmlFor="counted-cash">Counted cash</label>
                <input id="counted-cash" type="number" min="0" step="any"
                  className="g-input py-2 text-sm w-44" value={counted}
                  onChange={(e) => setCounted(e.target.value)} placeholder="0" />
              </div>
              <div className="text-sm">
                Difference:{" "}
                <strong className={difference === 0 ? "text-green-700 dark:text-green-400" : difference != null ? "text-red-600 dark:text-red-400" : ""}>
                  {difference == null ? "—" : difference === 0 ? "Exact ✓" : `${difference > 0 ? "Extra " : "Short "}${formatCurrency(Math.abs(difference))}`}
                </strong>
              </div>
              <div className="flex-1 min-w-52">
                <label className={labelCls} htmlFor="close-note">Note</label>
                <input id="close-note" className={inputCls} value={closeNote}
                  onChange={(e) => setCloseNote(e.target.value)}
                  placeholder="Needed if you post the difference" />
              </div>
            </div>
            {difference != null && difference !== 0 && (
              <label className="flex items-start gap-2 text-sm mt-3 cursor-pointer">
                <input type="checkbox" className="mt-1" checked={postDifference}
                  onChange={(e) => setPostDifference(e.target.checked)} />
                <span>
                  Post this difference to {cash.account?.name || "the account"} so book matches drawer.
                  Leave unticked to only record the count.
                </span>
              </label>
            )}
            {has("books.close") ? (
              <button type="button" className={`${btnPrimary} mt-3`}
                disabled={busy || counted === "" || !(Number(counted) >= 0)}
                onClick={async () => {
                  // Fix D-1: counted cash can never be negative.
                  if (!(Number(counted) >= 0)) {
                    toast.error("Counted cash cannot be less than 0. Count the drawer again.");
                    return;
                  }
                  setBusy(true);
                  try {
                    const res = await axios.post("/api/distribution/books/close", {
                      date,
                      account_id: cash.account?.id,
                      counted_amount: Number(counted),
                      note: closeNote || null,
                      post_difference: postDifference,
                    });
                    toast.success(num(res.data.difference) === 0
                      ? "Day closed — cash exact."
                      : `Day closed — difference ${formatCurrency(res.data.difference)}${res.data.posted ? " posted." : " recorded only."}`);
                    setPostDifference(false);
                    load();
                  } catch (err) {
                    toast.error(errMsg(err, "Could not close day."));
                  } finally { setBusy(false); }
                }}>
                <CheckIcon className="w-4 h-4" /> Close Day
              </button>
            ) : (
              <p className={`${muted} mt-3`}>You can view the book. Day close needs “books.close” permission.</p>
            )}
          </section>
        </>
      )}
    </PageShell>
  );
}

/* ============================ DEAD STOCK ============================ */

export function DeadStockPage() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const navigate = useNavigate();
  const [days, setDays] = useState("");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [picked, setPicked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");

  useEffect(() => {
    if (lookups.settings && days === "") {
      setDays(String(lookups.settings.distribution_dead_stock_days ?? 90));
    }
  }, [lookups.settings, days]);

  const load = useCallback(async () => {
    if (days === "") return;
    setLoading(true);
    try {
      const res = await axios.get("/api/distribution/dead-stock", { params: { days } });
      setData(res.data);
      setPicked(new Set());
    } catch (err) {
      toast.error(errMsg(err, "Could not load dead stock."));
    } finally { setLoading(false); }
  }, [days]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.rows || []).filter((p) =>
      !q || `${p.product_name} ${p.brand_name || ""} ${p.company_name || ""}`.toLowerCase().includes(q));
  }, [data, search]);

  const toggle = (id) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const runAction = async (action) => {
    if (!picked.size && action !== "export") { toast.error("Tick products first."); return; }
    setBusy(true);
    try {
      if (action === "export") {
        const res = await axios.post("/api/distribution/dead-stock/action", {
          action, product_ids: [...picked], days: Number(days),
        }, { responseType: "blob" });
        const href = URL.createObjectURL(res.data);
        const a = document.createElement("a");
        a.href = href;
        a.download = "dead-stock.csv";
        a.click();
        URL.revokeObjectURL(href);
        toast.success("Dead stock list downloaded.");
        return;
      }
      const res = await axios.post("/api/distribution/dead-stock/action", {
        action, product_ids: [...picked], days: Number(days),
      });
      if (action === "create_claim") {
        toast.success(`${res.data.claims.length} draft claim(s) made. Stock and money unchanged.`);
        navigate("/distribution/claims");
      } else if (action === "discount_scheme") {
        toast.success(`${res.data.schemes.length} discount scheme draft(s) made — inactive until you switch them on.`);
      } else if (action === "return_to_supplier") {
        toast.success("Return draft saved. Open Purchase Return to complete it — nothing returned yet.");
        navigate(res.data.link || "/purchase-returns/create");
      }
    } catch (err) {
      toast.error(errMsg(err, "Action failed."));
    } finally { setBusy(false); }
  };

  const totals = data?.totals || {};
  return (
    <PageShell
      icon={DeadIcon}
      title="Dead Stock"
      subtitle={`Products not sold in ${days || 90} days or more — money sleeping on shelf. This screen changes no stock and no money.`}
      actions={(
        <>
          <label className="text-sm">Not sold in{" "}
            <select value={days || "90"} onChange={(e) => setDays(e.target.value)}
              aria-label="Dead stock days" className="g-input w-auto py-2 text-sm">
              {[60, 90, 120, 180].map((d) => <option key={d} value={d}>{d} days</option>)}
              {days && ![60, 90, 120, 180].includes(Number(days)) && (
                <option value={days}>{days} days (setting)</option>
              )}
            </select>
          </label>
          <button type="button" className={btn} disabled={busy} onClick={() => runAction("export")}>
            <DownloadIcon className="w-4 h-4" /> Export List
          </button>
        </>
      )}
    >
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard label="Dead stock value at cost" value={formatCurrency(totals.value_at_cost)}
          hint={`${num(totals.product_count)} product(s)`} tone={num(totals.value_at_cost) ? "warn" : undefined} />
        <StatCard label="Expiry risk inside it" value={formatCurrency(totals.expiry_risk_value)}
          hint="Expiring soon — claim before it dies" tone={num(totals.expiry_risk_value) ? "bad" : undefined} />
        <StatCard label="Never sold" value={num(totals.never_sold_count)}
          hint="Bought, never sold once" />
        <StatCard label="Ticked" value={picked.size} hint="Pick products, then choose an action" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input value={search} onChange={(e) => setSearch(e.target.value)}
          placeholder="Search product, brand, company…" aria-label="Search dead stock"
          className="g-input py-2 text-sm w-72" />
        {has("dead-stock.action") && (
          <>
            <button type="button" className={btnPrimary} disabled={busy || !picked.size}
              onClick={() => runAction("create_claim")}>
              <ClaimIcon className="w-4 h-4" /> Create Claim
            </button>
            <button type="button" className={btn} disabled={busy || !picked.size}
              onClick={() => runAction("discount_scheme")}>
              Discount Scheme Draft
            </button>
            <button type="button" className={btn} disabled={busy || !picked.size}
              onClick={() => runAction("return_to_supplier")}>
              Return to Supplier Draft
            </button>
          </>
        )}
        <p className={`${muted} ml-auto`}>Actions make drafts only — you approve before anything moves.</p>
      </div>

      <div className="overflow-x-auto">
        <table className="index-table w-full text-sm">
          <thead><tr>
            <th className="w-10">Pick</th><th>Product</th><th>Company / Brand</th><th>Supplier</th>
            <th>Qty</th><th>Cost rate</th><th>Value at cost</th><th>Last sold</th>
            <th>Days dead</th><th>Nearest expiry</th>
          </tr></thead>
          <tbody>
            {loading && <tr><td colSpan={10} className="px-3 py-10 text-center text-gray-500">Loading dead stock…</td></tr>}
            {!loading && rows.length === 0 && (
              <tr><td colSpan={10} className="px-3 py-10 text-center text-gray-500">
                Nothing dead at {days} days. Shelf is moving.
              </td></tr>
            )}
            {!loading && rows.map((p) => (
              <tr key={p.product_id}>
                <td>
                  <input type="checkbox" checked={picked.has(p.product_id)}
                    onChange={() => toggle(p.product_id)}
                    aria-label={`Pick ${p.product_name}`} />
                </td>
                <td className="font-semibold">
                  {p.product_name}
                  {p.never_sold && <> <Badge tone="amber">Never sold</Badge></>}
                </td>
                <td>{p.company_name || "Not Set"}{p.brand_name ? ` · ${p.brand_name}` : ""}</td>
                <td>{p.supplier_name || "—"}</td>
                <td>{fmtQty(p.quantity)}</td>
                <td>{formatCurrency(p.unit_cost)}</td>
                <td className="font-semibold">{formatCurrency(p.value_at_cost)}</td>
                <td>{p.never_sold ? "Never" : dateLabel(p.last_sale_date)}</td>
                <td>{p.days_dead} days</td>
                <td>
                  {p.nearest_expiry ? dateLabel(p.nearest_expiry) : "—"}
                  {num(p.expiry_risk_value) > 0 && <> <Badge tone="red">{formatCurrency(p.expiry_risk_value)} at risk</Badge></>}
                </td>
              </tr>
            ))}
          </tbody>
          {data && (
            <tfoot><tr>
              <td colSpan={6} className="font-semibold">Total dead stock at cost</td>
              <td className="font-semibold">{formatCurrency(totals.value_at_cost)}</td>
              <td colSpan={3} className={muted}>Expiry risk {formatCurrency(totals.expiry_risk_value)}</td>
            </tr></tfoot>
          )}
        </table>
      </div>
    </PageShell>
  );
}

/* ============================ DASHBOARD WIDGETS ============================ */

export function DistributionWidgets() {
  const { formatCurrency } = useCurrency();
  const [data, setData] = useState(null);

  useEffect(() => {
    let alive = true;
    axios.get("/api/distribution/widgets")
      .then((r) => { if (alive) setData(r.data); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  if (!data) return null;
  const attention = data.needs_attention || [];
  const showDead = num(data.dead_stock?.value_at_cost) > 0;
  if (!data.has_distribution && !showDead && !attention.length) return null;

  return (
    <section aria-label="Distribution overview" className="grid gap-3">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Link to="/dashboard" className={cardCls}>
          <p className={muted}>Today sale</p>
          <p className="text-2xl font-semibold mt-1">{formatCurrency(data.today_sale)}</p>
        </Link>
        {data.has_distribution && data.recovery && (
          <Link to="/distribution/recovery" className={cardCls}>
            <p className={muted}>Recovery due</p>
            <p className="text-2xl font-semibold mt-1">{formatCurrency(data.recovery.total_due)}</p>
            <p className={`${muted} mt-1`}>
              Overdue {formatCurrency(data.recovery.total_overdue)} · collected today {formatCurrency(data.recovery.collected_today)}
            </p>
          </Link>
        )}
        {data.has_distribution && data.claims && (
          <Link to="/distribution/claims" className={cardCls}>
            <p className={muted}>Claims waiting</p>
            <p className="text-2xl font-semibold mt-1">{formatCurrency(data.claims.waiting_amount)}</p>
            <p className={`${muted} mt-1`}>
              {num(data.claims.over_30_count)} over 30 days · approved not settled {formatCurrency(data.claims.approved_not_settled_amount)}
            </p>
          </Link>
        )}
        {data.has_distribution && data.supply && (
          <Link to="/distribution/supply" className={cardCls}>
            <p className={muted}>Supplies today</p>
            <p className="text-2xl font-semibold mt-1">{num(data.supply.supplies_today)}</p>
            <p className={`${muted} mt-1`}>
              Gatepass pending {num(data.supply.pending)} · to collect {formatCurrency(data.supply.to_collect)}
            </p>
          </Link>
        )}
        {data.has_distribution && data.rest_bonus && (
          <Link to="/distribution/schemes?tab=rest" className={cardCls}>
            <p className={muted}>Rest-bonus owed</p>
            <p className="text-2xl font-semibold mt-1">{fmtQty(data.rest_bonus.owed_units)} units</p>
            <p className={`${muted} mt-1`}>
              Liability {formatCurrency(data.rest_bonus.liability_value)} · {num(data.rest_bonus.customers)} customer(s)
            </p>
          </Link>
        )}
        <Link to="/distribution/dead-stock" className={cardCls}>
          <p className={muted}>Dead stock at cost</p>
          <p className="text-2xl font-semibold mt-1">{formatCurrency(data.dead_stock?.value_at_cost)}</p>
          <p className={`${muted} mt-1`}>
            {num(data.dead_stock?.product_count)} product(s) · {num(data.dead_stock?.days)}+ days not sold
          </p>
        </Link>
      </div>
      {attention.length > 0 && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 p-4">
          <h2 className="font-semibold flex items-center gap-2">
            <AlertIcon className="w-5 h-5 text-amber-600 dark:text-amber-400" /> Needs attention
          </h2>
          <ul className="mt-2 grid gap-1 text-sm">
            {attention.map((item, i) => (
              <li key={i}>
                <Link className="hover:text-[#0e7490] font-medium" to={item.link || "/dashboard"}>
                  {item.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

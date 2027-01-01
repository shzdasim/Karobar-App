// Missing-features Modules 4-7: Sales Matrix, Bonus & Hidden
// Discount true cost, Period Comparison, Retail vs Wholesale.
// Read-only reports, Graphite Signal + Tabler, layman words,
// Ctrl+Alt+P print, Esc closes drill-down. Money truth is the
// server's; definitions are shown on every screen.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconGridDots as MatrixIcon,
  IconGift as BonusIcon,
  IconScale as CompareIcon,
  IconArrowsSplit as ModeIcon,
  IconPrinter as PrintIcon,
  IconDownload as DownloadIcon,
  IconX as XIcon,
} from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import { REPORTS47_TABS, heading, varianceLabel } from "@/utils/reports47.js";

const asList = (data) =>
  Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
const todayStr = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${todayStr().slice(0, 8)}01`;
const errMsg = (err, fallback) =>
  err?.response?.data?.message || err?.message || fallback;
const num = (v) => Number(v || 0);
const fmtQty = (v) => {
  const x = num(v);
  return Number.isInteger(x) ? String(x) : x.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
};
const btn = "products-action";
const btnPrimary = "products-action !bg-[#0e7490] !text-white !border-[#0e7490] font-semibold";
const labelCls = "block text-sm font-medium mb-1";
const cardCls = "rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 p-4";
const muted = "text-xs text-gray-500 dark:text-slate-400";

function useLookups() {
  const [lookups, setLookups] = useState({
    companies: [], towns: [], zones: [], blocks: [], salesmen: [],
    products: [], customers: [],
  });
  useEffect(() => {
    let alive = true;
    const get = (url) => axios.get(url).then((r) => asList(r.data)).catch(() => []);
    Promise.all([
      get("/api/distribution/companies"), get("/api/distribution/towns"),
      get("/api/distribution/zones"), get("/api/distribution/blocks"),
      get("/api/distribution/salesmen"), get("/api/products?per_page=1000"),
      get("/api/customers?per_page=1000"),
    ]).then(([companies, towns, zones, blocks, salesmen, products, customers]) => {
      if (alive) setLookups({ companies, towns, zones, blocks, salesmen, products, customers });
    });
    return () => { alive = false; };
  }, []);
  return lookups;
}

function useCtrlAlt(handlers) {
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const onKey = (e) => {
      if (e.ctrlKey && e.altKey) {
        const fn = ref.current[e.key?.toLowerCase()];
        if (fn) { e.preventDefault(); fn(); }
      } else if (e.key === "Escape" && ref.current.escape) ref.current.escape();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

async function downloadBlob(url, filename) {
  const res = await axios.get(url, { responseType: "blob" });
  const href = URL.createObjectURL(res.data);
  const a = document.createElement("a");
  a.href = href; a.download = filename; a.click();
  URL.revokeObjectURL(href);
}

function Shell({ icon: Icon, title, subtitle, active, actions, children }) {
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
        <div className="px-6 pb-6 grid gap-4">
          <nav className="flex flex-wrap gap-2" aria-label="More reports">
            {REPORTS47_TABS.map((t) => (
              <Link key={t.key} to={t.path}
                className={t.key === active ? btnPrimary : btn}
                aria-current={t.key === active ? "page" : undefined}>
                {t.name}
              </Link>
            ))}
            <Link to="/distribution/reports" className={btn}>Group Reports</Link>
          </nav>
          {children}
        </div>
      </div>
    </div>
  );
}

function ExportButtons({ slug, params, urdu, file }) {
  const { has } = usePermissions();
  const tab = REPORTS47_TABS.find((t) => t.path.endsWith(slug));
  const qs = new URLSearchParams({ ...params, urdu: urdu ? "1" : "0" }).toString();
  const print = () => window.open(
    `/api/distribution/reports/${slug}/export?${qs}&format=print`, "_blank", "noopener");
  useCtrlAlt({ p: print });
  return (
    <>
      {(has(tab?.perm) || has("distribution.reports.export")) && (
        <>
          <button type="button" className={btn}
            onClick={() => downloadBlob(
              `/api/distribution/reports/${slug}/export?${qs}&format=xlsx`,
              `${file}.xlsx`).catch((e) => toast.error(errMsg(e, "Export failed.")))}>
            <DownloadIcon className="w-4 h-4" /> Excel
          </button>
          <button type="button" className={btn}
            onClick={() => downloadBlob(
              `/api/distribution/reports/${slug}/export?${qs}&format=csv`,
              `${file}.csv`).catch((e) => toast.error(errMsg(e, "Export failed.")))}>
            <DownloadIcon className="w-4 h-4" /> CSV
          </button>
        </>
      )}
      <button type="button" className={btnPrimary} title="Print landscape (Ctrl+Alt+P)"
        onClick={print}>
        <PrintIcon className="w-4 h-4" /> Print
      </button>
    </>
  );
}

function DateRange({ from, to, setFrom, setTo, urdu, setUrdu }) {
  return (
    <>
      <div>
        <label className={labelCls} htmlFor="r47-from">From</label>
        <input id="r47-from" type="date" className="g-input py-2 text-sm w-auto"
          value={from} onChange={(e) => setFrom(e.target.value)} />
      </div>
      <div>
        <label className={labelCls} htmlFor="r47-to">To</label>
        <input id="r47-to" type="date" className="g-input py-2 text-sm w-auto"
          value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      <label className="flex items-center gap-2 text-sm pb-2 cursor-pointer">
        <input type="checkbox" checked={urdu}
          onChange={(e) => setUrdu(e.target.checked)} />
        Urdu headings (اردو سرخیاں)
      </label>
    </>
  );
}

function Definition({ text, estimated }) {
  if (!text) return null;
  return (
    <p className="rounded-lg bg-cyan-50 dark:bg-cyan-950/40 text-[#0e7490] dark:text-cyan-200 px-3 py-2 text-sm">
      {text}
      {estimated && " Some old bills have no saved cost — cost/profit for those is estimated."}
    </p>
  );
}

function DrillPanel({ title, rows, onClose, formatCurrency }) {
  return (
    <section className={cardCls} aria-label="Bill details">
      <div className="flex items-center gap-2 mb-3">
        <h2 className="font-semibold">{title}</h2>
        <button type="button" className={`${btn} ml-auto`} onClick={onClose}>
          <XIcon className="w-4 h-4" /> Close (Esc)
        </button>
      </div>
      <div className="overflow-x-auto max-h-96 overflow-y-auto">
        <table className="index-table w-full text-sm">
          <thead><tr>
            <th>Bill</th><th>Date</th><th>Party</th><th>Qty</th>
            <th>Bonus</th><th>Value</th><th>Due</th>
          </tr></thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={7} className="px-3 py-8 text-center text-gray-500">No bills.</td></tr>
            )}
            {rows.map((r, i) => (
              <tr key={`${r.kind || ""}-${r.id}-${i}`}>
                <td className="font-semibold">
                  {r.number}{r.kind === "return" ? " (return)" : ""}
                </td>
                <td>{r.date || "—"}</td>
                <td>{r.customer_name || r.party_name || "—"}</td>
                <td>{r.qty === undefined ? "—" : fmtQty(r.qty)}</td>
                <td>{r.bonus_qty === undefined ? "—" : fmtQty(r.bonus_qty)}</td>
                <td>{formatCurrency(r.value ?? r.amount ?? 0)}</td>
                <td>{r.due === null || r.due === undefined ? "—" : formatCurrency(r.due)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/* ================= MODULE 4: SALES MATRIX ================= */
export function SalesMatrixPage() {
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const [view, setView] = useState("product_customer");
  const [metric, setMetric] = useState("net_value");
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayStr());
  const [urdu, setUrdu] = useState(false);
  const [filters, setFilters] = useState({
    zone: "", block: "", town: "", salesman: "", customer_type: "",
    company_id: "", product_id: "", customer_id: "", sale_type: "wholesale",
  });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [drill, setDrill] = useState(null);
  const setF = (k, v) => setFilters((f) => ({ ...f, [k]: v }));
  const params = useMemo(() => {
    const p = { view, from, to };
    for (const [k, v] of Object.entries(filters)) if (v) p[k] = v;
    return p;
  }, [view, from, to, filters]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get("/api/distribution/reports/matrix", { params });
      setData(res.data);
    } catch (err) { toast.error(errMsg(err, "Could not load matrix.")); }
    finally { setLoading(false); }
  }, [params]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  useCtrlAlt({ escape: () => setDrill(null) });

  const cellByKey = useMemo(() => new Map(
    (data?.cells || []).map((c) => [`${c.a_key}|${c.b_key}`, c])), [data]);
  const cellText = (cell) => {
    if (!cell) return "—";
    if (metric === "net_qty") return fmtQty(cell.net_qty);
    if (metric === "bonus_qty") return fmtQty(cell.bonus_qty);
    if (metric === "last_date") return cell.last_date || "—";
    return formatCurrency(cell.net_value);
  };
  const openDrill = async (row, col) => {
    try {
      const res = await axios.get("/api/distribution/reports/matrix/drill", {
        params: { ...params, row_key: row.key, col_key: col.key },
      });
      setDrill({ title: `${row.label} × ${col.label} — bills`, rows: res.data.rows });
    } catch (err) { toast.error(errMsg(err, "Could not open bills.")); }
  };
  const nameSelect = (key, label, options) => (
    <div>
      <label className={labelCls} htmlFor={`mx-${key}`}>{label}</label>
      <select id={`mx-${key}`} className="g-input py-2 text-sm w-auto"
        value={filters[key]} onChange={(e) => setF(key, e.target.value)}>
        <option value="">All</option>
        <option value="Not Set">Not Set</option>
        {options.map((o) => <option key={o.id} value={o.name}>{o.name}</option>)}
      </select>
    </div>
  );

  return (
    <Shell icon={MatrixIcon} active="matrix" title="Sales Matrix"
      subtitle="Who buys what, how much, and who stopped buying."
      actions={<ExportButtons slug="matrix" params={params} urdu={urdu} file="sales-matrix" />}>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex gap-2" role="group" aria-label="Matrix view">
          {[["product_customer", "Product × Customer"], ["company_product", "Company × Product"]]
            .map(([v, label]) => (
              <button key={v} type="button" aria-pressed={view === v}
                className={view === v ? btnPrimary : btn} onClick={() => setView(v)}>
                {label}
              </button>
            ))}
        </div>
        <div className="flex gap-2" role="group" aria-label="Cell shows">
          {[["net_value", "Value"], ["net_qty", "Qty"], ["bonus_qty", "Bonus"], ["last_date", "Last Date"]]
            .map(([v, label]) => (
              <button key={v} type="button" aria-pressed={metric === v}
                className={metric === v ? btnPrimary : btn} onClick={() => setMetric(v)}>
                {label}
              </button>
            ))}
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <DateRange from={from} to={to} setFrom={setFrom} setTo={setTo}
          urdu={urdu} setUrdu={setUrdu} />
        {nameSelect("zone", "Zone", lookups.zones)}
        {nameSelect("block", "Block", lookups.blocks)}
        {nameSelect("town", "Town", lookups.towns)}
        {nameSelect("salesman", "Salesman", lookups.salesmen)}
        <div>
          <label className={labelCls} htmlFor="mx-type">Customer Type</label>
          <input id="mx-type" className="g-input py-2 text-sm w-36"
            placeholder="All types" value={filters.customer_type}
            onChange={(e) => setF("customer_type", e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="mx-company">Company</label>
          <select id="mx-company" className="g-input py-2 text-sm w-auto"
            value={filters.company_id} onChange={(e) => setF("company_id", e.target.value)}>
            <option value="">All</option>
            {lookups.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="mx-sale-type">Sale Type</label>
          <select id="mx-sale-type" className="g-input py-2 text-sm w-auto"
            value={filters.sale_type} onChange={(e) => setF("sale_type", e.target.value)}>
            <option value="wholesale">Wholesale</option>
            <option value="retail">Retail</option>
            <option value="all">All</option>
          </select>
        </div>
      </div>
      <Definition text={data?.definition} estimated={data?.estimated} />
      {data?.truncated && (
        <p className={muted}>
          Showing top {data.rows.length} of {data.row_count} rows and top {data.cols.length} of{" "}
          {data.col_count} columns by value. Totals below are for everything; use filters to narrow.
        </p>
      )}
      <div className="overflow-x-auto">
        <table className="index-table w-full text-sm">
          <thead><tr>
            <th>{heading(view === "company_product" ? "company" : "product", data?.row_label || "Row", urdu)}</th>
            {(data?.cols || []).map((c) => <th key={c.key}>{c.label}</th>)}
            <th>{heading("total", "Total", urdu)}</th>
            <th>{heading("qty", "Net Qty", urdu)}</th>
            <th>{heading("bonus", "Bonus", urdu)}</th>
            <th>{heading("last_date", "Last Date", urdu)}</th>
          </tr></thead>
          <tbody>
            {loading && <tr><td colSpan={20} className="px-3 py-10 text-center text-gray-500">Loading matrix…</td></tr>}
            {!loading && (data?.rows || []).length === 0 && (
              <tr><td colSpan={20} className="px-3 py-10 text-center text-gray-500">Nothing sold in this period.</td></tr>
            )}
            {!loading && (data?.rows || []).map((row) => (
              <tr key={row.key}>
                <td className="font-semibold">{row.label}</td>
                {data.cols.map((col) => {
                  const cell = cellByKey.get(`${row.key}|${col.key}`);
                  return (
                    <td key={col.key}>
                      {cell ? (
                        <button type="button" className="hover:text-[#0e7490] cursor-pointer"
                          title={`${row.label} × ${col.label}: qty ${fmtQty(cell.net_qty)}, value ${formatCurrency(cell.net_value)}, bonus ${fmtQty(cell.bonus_qty)}, last ${cell.last_date || "—"} — click for bills`}
                          onClick={() => openDrill(row, col)}>
                          {cellText(cell)}
                        </button>
                      ) : "—"}
                    </td>
                  );
                })}
                <td className="font-semibold">{formatCurrency(row.net_value)}</td>
                <td>{fmtQty(row.net_qty)}</td>
                <td>{fmtQty(row.bonus_qty)}</td>
                <td>{row.last_date || "—"}</td>
              </tr>
            ))}
          </tbody>
          {data?.totals && (
            <tfoot><tr>
              <td className="font-semibold">Total (all)</td>
              {data.cols.map((c) => (
                <td key={c.key} className="font-semibold">
                  {metric === "net_qty" ? fmtQty(c.net_qty)
                    : metric === "bonus_qty" ? fmtQty(c.bonus_qty)
                      : metric === "last_date" ? (c.last_date || "—")
                        : formatCurrency(c.net_value)}
                </td>
              ))}
              <td className="font-semibold">{formatCurrency(data.totals.net_value)}</td>
              <td className="font-semibold">{fmtQty(data.totals.net_qty)}</td>
              <td className="font-semibold">{fmtQty(data.totals.bonus_qty)}</td>
              <td />
            </tr></tfoot>
          )}
        </table>
      </div>
      {drill && <DrillPanel {...drill} formatCurrency={formatCurrency}
        onClose={() => setDrill(null)} />}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className={cardCls} aria-label="Stopped buyers">
          <h2 className="font-semibold mb-1">
            Stopped Buying ({data?.stopped_count ?? 0})
          </h2>
          <p className={`${muted} mb-3`}>
            Bought in the previous equal period ({data?.previous_period?.from} to{" "}
            {data?.previous_period?.to}), nothing in this period. Call list.
          </p>
          <div className="overflow-x-auto max-h-80 overflow-y-auto">
            <table className="index-table w-full text-sm">
              <thead><tr><th>Customer</th><th>Town</th><th>Last Bought</th><th>Previous Qty</th><th>Previous Value</th></tr></thead>
              <tbody>
                {(data?.stopped || []).map((s) => (
                  <tr key={s.customer_id}>
                    <td className="font-semibold">{s.customer_name}</td>
                    <td>{s.town_name}</td><td>{s.last_date || "—"}</td>
                    <td>{fmtQty(s.previous_qty)}</td>
                    <td>{formatCurrency(s.previous_value)}</td>
                  </tr>
                ))}
                {(data?.stopped || []).length === 0 && (
                  <tr><td colSpan={5} className="px-3 py-6 text-center text-gray-500">Nobody stopped.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
        <section className={cardCls} aria-label="Zero buyers">
          <h2 className="font-semibold mb-1">Zero Buyers ({data?.zero_buyer_count ?? 0})</h2>
          <p className={`${muted} mb-3`}>No purchase at all in this period (for the chosen filters).</p>
          <div className="overflow-x-auto max-h-80 overflow-y-auto">
            <table className="index-table w-full text-sm">
              <thead><tr><th>Customer</th><th>Town</th><th>Salesman</th><th>Type</th></tr></thead>
              <tbody>
                {(data?.zero_buyers || []).map((s) => (
                  <tr key={s.customer_id}>
                    <td className="font-semibold">{s.customer_name}</td>
                    <td>{s.town_name}</td><td>{s.salesman_name}</td>
                    <td>{s.customer_type}</td>
                  </tr>
                ))}
                {(data?.zero_buyers || []).length === 0 && (
                  <tr><td colSpan={4} className="px-3 py-6 text-center text-gray-500">Everyone bought.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </Shell>
  );
}

/* ================= MODULE 5: BONUS & HIDDEN DISCOUNT ================= */
export function SchemeCostPage() {
  const { formatCurrency } = useCurrency();
  const [groupBy, setGroupBy] = useState("scheme");
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayStr());
  const [urdu, setUrdu] = useState(false);
  const [showNetRate, setShowNetRate] = useState(true);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const params = useMemo(() => ({ group_by: groupBy, from, to }), [groupBy, from, to]);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get("/api/distribution/reports/scheme-cost", { params });
      setData(res.data);
    } catch (err) { toast.error(errMsg(err, "Could not load scheme cost.")); }
    finally { setLoading(false); }
  }, [params]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  const money = (v) => (v === null || v === undefined ? "—" : formatCurrency(v));
  const rowCells = (r) => (
    <>
      <td>{fmtQty(r.net_paid_qty)}</td>
      <td>{fmtQty(r.bonus_qty)}</td>
      <td>{money(r.bonus_at_cost)}</td>
      <td>{money(r.bonus_at_retail)}</td>
      <td>{money(r.scheme_discount)}</td>
      <td className={num(r.hidden_discount) > 0 ? "font-semibold text-amber-700 dark:text-amber-400" : ""}>
        {money(r.hidden_discount)}
      </td>
      <td>{money(r.late_discount)}</td>
      <td className="font-semibold">{money(r.true_cost)}</td>
      <td>{money(r.net_sale)}</td>
      {showNetRate && <td>{money(r.net_rate)}</td>}
      <td className={num(r.profit) < 0 ? "text-red-600 dark:text-red-400 font-semibold" : ""}>
        {money(r.profit)}
      </td>
      <td>{r.margin_percent === null || r.margin_percent === undefined
        ? "—" : `${num(r.margin_percent).toFixed(1)}%`}</td>
      <td>{fmtQty(num(r.rest_owed_units) + num(r.rest_expected_units))}</td>
    </>
  );
  return (
    <Shell icon={BonusIcon} active="scheme-cost" title="Bonus & Hidden Discount"
      subtitle="What schemes really cost — bonus, extra discount and margin truth."
      actions={<ExportButtons slug="scheme-cost" params={params} urdu={urdu} file="bonus-hidden-discount" />}>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex gap-2" role="group" aria-label="Group by">
          {[["scheme", "Scheme"], ["company", "Company"], ["customer", "Customer"], ["product", "Product"]]
            .map(([v, label]) => (
              <button key={v} type="button" aria-pressed={groupBy === v}
                className={groupBy === v ? btnPrimary : btn} onClick={() => setGroupBy(v)}>
                {label}
              </button>
            ))}
        </div>
        <DateRange from={from} to={to} setFrom={setFrom} setTo={setTo}
          urdu={urdu} setUrdu={setUrdu} />
        <label className="flex items-center gap-2 text-sm pb-2 cursor-pointer">
          <input type="checkbox" checked={showNetRate}
            onChange={(e) => setShowNetRate(e.target.checked)} />
          Show net rate
        </label>
      </div>
      <Definition text={data?.definition} estimated={data?.estimated} />
      <div className="overflow-x-auto">
        <table className="index-table w-full min-w-[1180px] text-xs whitespace-nowrap [&_td]:!px-2 [&_th]:!px-2">
          <thead><tr>
            <th>{heading("scheme", groupBy === "scheme" ? "Scheme" : groupBy, urdu)}</th>
            <th>{heading("qty", "Net Paid Qty", urdu)}</th>
            <th>{heading("bonus", "Bonus Qty", urdu)}</th>
            <th>{heading("cost", "Bonus at Cost", urdu)}</th>
            <th>{heading("retail_value", "Bonus at Retail", urdu)}</th>
            <th>{heading("discount", "Scheme Discount", urdu)}</th>
            <th>{heading("hidden_discount", "Extra (Hidden) Discount", urdu)}</th>
            <th>{heading("late_discount", "Late Discount", urdu)}</th>
            <th>{heading("true_cost", "True Cost", urdu)}</th>
            <th>{heading("sales", "Net Sale", urdu)}</th>
            {showNetRate && <th>{heading("net_rate", "Net Rate / Unit", urdu)}</th>}
            <th>{heading("profit", "Profit", urdu)}</th>
            <th>{heading("margin", "Margin %", urdu)}</th>
            <th>{heading("rest_due", "Rest Due Qty", urdu)}</th>
          </tr></thead>
          <tbody>
            {loading && <tr><td colSpan={15} className="px-3 py-10 text-center text-gray-500">Loading…</td></tr>}
            {!loading && (data?.rows || []).length === 0 && (
              <tr><td colSpan={15} className="px-3 py-10 text-center text-gray-500">
                No scheme given in this period.
              </td></tr>
            )}
            {!loading && (data?.rows || []).map((r) => (
              <tr key={r.key}>
                <td className="font-semibold">{r.label}</td>{rowCells(r)}
              </tr>
            ))}
          </tbody>
          {data?.totals && (
            <tfoot><tr>
              <td className="font-semibold">Total</td>{rowCells(data.totals)}
            </tr></tfoot>
          )}
        </table>
      </div>
      <section className={cardCls} aria-label="Rest bonus due">
        <h2 className="font-semibold mb-1">
          Rest Bonus Due — {fmtQty(data?.rest_totals?.due_units)} units
          ({money(data?.rest_totals?.value_at_cost)} at cost)
        </h2>
        <p className={`${muted} mb-3`}>
          Free units customers have earned towards the next bonus. Due today, not yet given.
        </p>
        <div className="overflow-x-auto max-h-80 overflow-y-auto">
          <table className="index-table w-full text-sm">
            <thead><tr>
              <th>Customer</th><th>Product</th><th>Scheme</th><th>Progress</th>
              <th>More to Buy</th><th>Due Units</th><th>At Cost</th><th>At Trade</th>
            </tr></thead>
            <tbody>
              {(data?.rest_due || []).map((r, i) => (
                <tr key={`${r.customer_id}-${r.product_id}-${r.scheme_id}-${i}`}>
                  <td className="font-semibold">{r.customer_name}</td>
                  <td>{r.product_name}</td>
                  <td>{r.scheme_number} — {r.scheme_name}</td>
                  <td>{fmtQty(r.progress_qty)} / {fmtQty(r.buy_qty)}</td>
                  <td>{fmtQty(r.packs_to_go)}</td>
                  <td>{fmtQty(r.due_units)}</td>
                  <td>{money(r.value_at_cost)}</td>
                  <td>{money(r.value_at_trade)}</td>
                </tr>
              ))}
              {(data?.rest_due || []).length === 0 && (
                <tr><td colSpan={8} className="px-3 py-6 text-center text-gray-500">No rest bonus due.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </Shell>
  );
}

/* ================= MODULE 6: PERIOD COMPARISON ================= */
export function PeriodComparePage() {
  const { formatCurrency } = useCurrency();
  const [preset, setPreset] = useState("month");
  const [anchor, setAnchor] = useState(todayStr());
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayStr());
  const [urdu, setUrdu] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [drill, setDrill] = useState(null);
  const params = useMemo(() => (preset === "custom"
    ? { preset, from, to } : { preset, anchor }), [preset, anchor, from, to]);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get("/api/distribution/reports/compare", { params });
      setData(res.data);
    } catch (err) { toast.error(errMsg(err, "Could not load comparison.")); }
    finally { setLoading(false); }
  }, [params]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  useCtrlAlt({ escape: () => setDrill(null) });
  const openDrill = async (row, which) => {
    try {
      const res = await axios.get("/api/distribution/reports/compare/drill", {
        params: { ...params, metric: row.key, which },
      });
      setDrill({
        title: `${row.label} — ${which === "previous" ? "previous" : "this"} period bills`,
        rows: res.data.rows,
      });
    } catch (err) { toast.error(errMsg(err, "Could not open bills.")); }
  };
  const cell = (row, v) => (row.format === "money" ? formatCurrency(v) : fmtQty(v));
  return (
    <Shell icon={CompareIcon} active="compare" title="Period Comparison"
      subtitle="This week / month / quarter against the one before it."
      actions={<ExportButtons slug="compare" params={params} urdu={urdu} file="period-comparison" />}>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex gap-2" role="group" aria-label="Period">
          {[["week", "Week"], ["month", "Month"], ["quarter", "Quarter"], ["custom", "Custom"]]
            .map(([v, label]) => (
              <button key={v} type="button" aria-pressed={preset === v}
                className={preset === v ? btnPrimary : btn} onClick={() => setPreset(v)}>
                {label}
              </button>
            ))}
        </div>
        {preset === "custom" ? (
          <DateRange from={from} to={to} setFrom={setFrom} setTo={setTo}
            urdu={urdu} setUrdu={setUrdu} />
        ) : (
          <>
            <div>
              <label className={labelCls} htmlFor="cmp-anchor">Period containing</label>
              <input id="cmp-anchor" type="date" className="g-input py-2 text-sm w-auto"
                value={anchor} onChange={(e) => setAnchor(e.target.value)} />
            </div>
            <label className="flex items-center gap-2 text-sm pb-2 cursor-pointer">
              <input type="checkbox" checked={urdu}
                onChange={(e) => setUrdu(e.target.checked)} />
              Urdu headings (اردو سرخیاں)
            </label>
          </>
        )}
      </div>
      {data && (
        <p className="text-sm">
          <strong>{data.label}</strong> vs previous{" "}
          {data.previous_range.from} to {data.previous_range.to}
        </p>
      )}
      <Definition text={data?.definition} estimated={data?.estimated} />
      <div className="overflow-x-auto">
        <table className="index-table w-full text-sm">
          <thead><tr>
            <th>{heading("metric", "Detail", urdu)}</th>
            <th>{heading("current", "This Period", urdu)}</th>
            <th>{heading("previous", "Previous Period", urdu)}</th>
            <th>{heading("change", "Change", urdu)}</th>
            <th>Change %</th>
          </tr></thead>
          <tbody>
            {loading && <tr><td colSpan={5} className="px-3 py-10 text-center text-gray-500">Loading…</td></tr>}
            {!loading && (data?.rows || []).map((row) => (
              <tr key={row.key}>
                <td>
                  <button type="button" className="font-semibold text-left hover:text-[#0e7490] cursor-pointer"
                    title="See bills behind this number"
                    onClick={() => openDrill(row, "current")}>
                    {row.label}
                  </button>
                </td>
                <td className="font-semibold">{cell(row, row.current)}</td>
                <td>
                  <button type="button" className="hover:text-[#0e7490] cursor-pointer"
                    title="See previous period bills"
                    onClick={() => openDrill(row, "previous")}>
                    {cell(row, row.previous)}
                  </button>
                </td>
                <td className={num(row.change) > 0
                  ? "text-green-700 dark:text-green-400"
                  : num(row.change) < 0 ? "text-red-600 dark:text-red-400" : ""}>
                  {cell(row, row.change)}
                </td>
                <td>{varianceLabel(row.change_percent)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {drill && <DrillPanel {...drill} formatCurrency={formatCurrency}
        onClose={() => setDrill(null)} />}
    </Shell>
  );
}

/* ================= MODULE 7: RETAIL vs WHOLESALE ================= */
export function ModePicturePage() {
  const { formatCurrency } = useCurrency();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayStr());
  const [grain, setGrain] = useState("daily");
  const [urdu, setUrdu] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const params = useMemo(() => ({ from, to, grain }), [from, to, grain]);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get("/api/distribution/reports/mode-picture", { params });
      setData(res.data);
    } catch (err) { toast.error(errMsg(err, "Could not load picture.")); }
    finally { setLoading(false); }
  }, [params]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  const money = (v) => formatCurrency(v || 0);
  const rowCells = (m) => (
    <>
      <td>{fmtQty(m.bills)}</td>
      <td>{money(m.gross)}</td>
      <td>{money(m.discount)}</td>
      <td>{money(m.returns)}</td>
      <td className="font-semibold">{money(m.net_sale)}</td>
      <td>{m.share_percent === undefined ? "100%" : `${num(m.share_percent).toFixed(1)}%`}</td>
      <td>{fmtQty(m.qty)}</td>
      <td>{fmtQty(m.bonus_qty)}</td>
      <td>{money(m.cogs)}</td>
      <td className={num(m.profit) < 0 ? "text-red-600 dark:text-red-400 font-semibold" : ""}>
        {money(m.profit)}
      </td>
      <td>{m.margin_percent === null || m.margin_percent === undefined
        ? "—" : `${num(m.margin_percent).toFixed(1)}%`}</td>
      <td>{money(m.due)}</td>
      <td>{fmtQty(m.credit_bills)}</td>
    </>
  );
  return (
    <Shell icon={ModeIcon} active="mode-picture" title="Retail vs Wholesale"
      subtitle="Two businesses, one picture — bills, margin, due and returns split."
      actions={<ExportButtons slug="mode-picture" params={params} urdu={urdu} file="retail-vs-wholesale" />}>
      <div className="flex flex-wrap items-end gap-2">
        <DateRange from={from} to={to} setFrom={setFrom} setTo={setTo}
          urdu={urdu} setUrdu={setUrdu} />
        <div className="flex gap-2" role="group" aria-label="Series grain">
          {[["daily", "Daily"], ["monthly", "Monthly"]].map(([v, label]) => (
            <button key={v} type="button" aria-pressed={grain === v}
              className={grain === v ? btnPrimary : btn} onClick={() => setGrain(v)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <Definition text={data?.definition} estimated={data?.estimated} />
      <div className="overflow-x-auto">
        <table className="index-table w-full text-xs whitespace-nowrap [&_td]:!px-2 [&_th]:!px-2">
          <thead><tr>
            <th>{heading("mode", "Mode", urdu)}</th>
            <th>{heading("bills", "Bills", urdu)}</th>
            <th>{heading("sales", "Gross", urdu)}</th>
            <th>{heading("discount", "Discount", urdu)}</th>
            <th>{heading("returns", "Returns", urdu)}</th>
            <th>{heading("value", "Net Sale", urdu)}</th>
            <th>Share %</th>
            <th>{heading("qty", "Net Qty", urdu)}</th>
            <th>{heading("bonus", "Bonus Qty", urdu)}</th>
            <th>{heading("cost", "COGS", urdu)}</th>
            <th>{heading("profit", "Profit", urdu)}</th>
            <th>{heading("margin", "Margin %", urdu)}</th>
            <th>{heading("due", "Due", urdu)}</th>
            <th>{heading("credit_bills", "Credit Bills", urdu)}</th>
          </tr></thead>
          <tbody>
            {loading && <tr><td colSpan={14} className="px-3 py-10 text-center text-gray-500">Loading…</td></tr>}
            {!loading && (data?.modes || []).map((m) => (
              <tr key={m.mode}>
                <td className="font-semibold">{m.label}</td>{rowCells(m)}
              </tr>
            ))}
          </tbody>
          {data?.totals && (
            <tfoot><tr>
              <td className="font-semibold">Total</td>{rowCells(data.totals)}
            </tr></tfoot>
          )}
        </table>
      </div>
      <section className={cardCls} aria-label="Daily monthly split">
        <h2 className="font-semibold mb-3">{grain === "monthly" ? "Monthly" : "Daily"} split</h2>
        <div className="overflow-x-auto max-h-96 overflow-y-auto">
          <table className="index-table w-full text-sm">
            <thead><tr>
              <th>{heading("period", grain === "monthly" ? "Month" : "Date", urdu)}</th>
              <th>Retail Bills</th><th>Retail Net</th>
              <th>Wholesale Bills</th><th>Wholesale Net</th>
              <th>Total Bills</th><th>Total Net</th>
            </tr></thead>
            <tbody>
              {(data?.series || []).map((r) => (
                <tr key={r.bucket}>
                  <td className="font-semibold">{r.bucket}</td>
                  <td>{fmtQty(r.retail_bills)}</td><td>{money(r.retail_net)}</td>
                  <td>{fmtQty(r.wholesale_bills)}</td><td>{money(r.wholesale_net)}</td>
                  <td>{fmtQty(r.total_bills)}</td>
                  <td className="font-semibold">{money(r.total_net)}</td>
                </tr>
              ))}
              {(data?.series || []).length === 0 && (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-gray-500">Nothing in this period.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </Shell>
  );
}

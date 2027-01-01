// Missing-features Modules 8-14 pages: Urdu Reports, Company Excel
// Formats, Warranty Splitting, Cheque Register, Samples Register,
// Shift Sales, Invoice Book Serials. Graphite Signal + Tabler,
// layman words, Ctrl+Alt+P print, Alt+N focuses the first form
// field. Money/stock truth is the server's; product search modal
// function is untouched (plain selects here).
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconLanguage as UrduIcon,
  IconFileSpreadsheet as ExcelIcon,
  IconShieldCheck as WarrantyIcon,
  IconReceipt as ChequeIcon,
  IconGift as SampleIcon,
  IconClockHour4 as ShiftIcon,
  IconBook as BookIcon,
  IconPrinter as PrintIcon,
  IconDownload as DownloadIcon,
} from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import { openPrintPopup } from "@/utils/printHelper.js";
import { asListFromApi, dedupeColumns, dedupeStrings } from "@/utils/invoiceGuards.js";
import {
  MODULES814_TABS, PAPERS, moveColumn,
  chequeStatusLabel, shiftStatusLabel,
} from "@/utils/modules814.js";

// Dropdown APIs answer as array / {data:[…]} / {accounts:[…]} etc.
const asList = (data, keys) => asListFromApi(data, keys);
const todayStr = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${todayStr().slice(0, 8)}01`;
const errMsg = (err, fallback) =>
  err?.response?.data?.message || err?.message || fallback;
const num = (v) => Number(v || 0);
const fmt = (v) => num(v).toLocaleString("en-PK",
  { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtQty = (v) => {
  const x = num(v);
  return Number.isInteger(x) ? String(x) : String(Math.round(x * 1000) / 1000);
};
const btn = "products-action";
const btnPrimary = "products-action !bg-[#0e7490] !text-white !border-[#0e7490] font-semibold";
const labelCls = "block text-sm font-medium mb-1";
const inputCls = "g-input w-full py-2 text-sm";
const cardCls = "rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 p-4";
const muted = "text-xs text-gray-500 dark:text-slate-400";
const thCls = "px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide";
const tdCls = "px-3 py-2 text-sm";

function useLookups() {
  const [lookups, setLookups] = useState({
    companies: [], customers: [], suppliers: [], products: [],
    accounts: [], users: [], doctors: [], reps: [],
  });
  useEffect(() => {
    let alive = true;
    const get = (url, keys) => axios.get(url).then((r) => asList(r.data, keys)).catch(() => []);
    Promise.all([
      get("/api/distribution/companies", ["companies"]),
      get("/api/customers?per_page=1000", ["customers"]),
      get("/api/suppliers?per_page=1000", ["suppliers"]),
      get("/api/products?per_page=1000", ["products"]),
      get("/api/accounts", ["accounts"]),
      get("/api/users?per_page=200", ["users"]),
      get("/api/distribution/doctors", ["doctors"]),
      get("/api/distribution/med-reps", ["med_reps", "reps"]),
    ]).then(([companies, customers, suppliers, products, accounts, users, doctors, reps]) => {
      if (alive) {
        setLookups({ companies, customers, suppliers, products, accounts, users, doctors, reps });
      }
    });
    return () => { alive = false; };
  }, []);
  return lookups;
}

function useKeys(printFn) {
  const ref = useRef(printFn);
  ref.current = printFn;
  useEffect(() => {
    const onKey = (e) => {
      if (e.ctrlKey && e.altKey && e.key?.toLowerCase() === "p" && ref.current) {
        e.preventDefault(); ref.current();
      }
      if (e.altKey && !e.ctrlKey && e.key?.toLowerCase() === "n") {
        const el = document.querySelector("[data-m814-first]");
        if (el) { e.preventDefault(); el.focus(); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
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
          <nav className="flex flex-wrap gap-2" aria-label="Modules 8 to 14">
            {MODULES814_TABS.map((t) => (
              <Link key={t.key} to={t.path}
                className={t.key === active ? btnPrimary : btn}
                aria-current={t.key === active ? "page" : undefined}>
                {t.name}
              </Link>
            ))}
          </nav>
          {children}
        </div>
      </div>
    </div>
  );
}

function Table({ head, children }) {
  return (
    <div className="overflow-x-auto rounded-[5px] border border-gray-200 dark:border-slate-700">
      <table className="min-w-full">
        <thead className="bg-[#164e63] text-white">
          <tr>{head.map((h) => <th key={h} className={thCls}>{h}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-slate-700">{children}</tbody>
      </table>
    </div>
  );
}
const Empty = ({ cols, text }) => (
  <tr><td colSpan={cols} className={`${tdCls} text-center ${muted}`}>{text}</td></tr>
);
// Popup preview first, Enter prints (Electron silent path inside
// PrintPopup) — never window.open + native dialog (full-test C-3).
// preview=1: the server omits its auto-print script; preview HTML
// is byte-identical to print HTML otherwise.
async function openPrint(url, title) {
  const sep = url.includes("?") ? "&" : "?";
  const res = await axios.get(`${url}${sep}preview=1`, { responseType: "text" });
  openPrintPopup({ html: res.data, title: title || "Print", allowTemplate: false });
}
async function downloadBlob(url, filename) {
  const res = await axios.get(url, { responseType: "blob" });
  const href = URL.createObjectURL(res.data);
  const a = document.createElement("a");
  a.href = href; a.download = filename; a.click();
  URL.revokeObjectURL(href);
}

// ---- Module 8: Urdu Reports ----
export function UrduReportsPage() {
  const [catalog, setCatalog] = useState([]);
  const [report, setReport] = useState("sales");
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayStr());
  const [paper, setPaper] = useState("a4");
  const [data, setData] = useState(null);
  const [preview, setPreview] = useState("");
  const load = useCallback(async () => {
    try {
      const [cat, rep, prev] = await Promise.all([
        axios.get("/api/distribution/urdu-reports/catalog"),
        axios.get("/api/distribution/urdu-reports", { params: { report, from, to } }),
        axios.get("/api/distribution/urdu-reports/print", {
          params: { report, from, to, paper, preview: 1 }, responseType: "text",
        }),
      ]);
      setCatalog(cat.data.reports || []);
      setData(rep.data);
      setPreview(prev.data);
    } catch (e) { toast.error(errMsg(e, "Urdu report could not load.")); }
  }, [report, from, to, paper]);
  useEffect(() => { load(); }, [load]);
  const print = () => openPrint(
    `/api/distribution/urdu-reports/print?report=${report}&from=${from}&to=${to}&paper=${paper}`,
    "Urdu Report");
  useKeys(print);
  return (
    <Shell icon={UrduIcon} title="Urdu Reports" active="urdu"
      subtitle="Full Urdu report centre — right-to-left, English digits, A4 / thermal. Preview is exactly what prints."
      actions={(
        <button type="button" className={btnPrimary} onClick={print}>
          <PrintIcon className="w-4 h-4 inline" /> Print (Ctrl+Alt+P)
        </button>
      )}>
      <div className={`${cardCls} grid grid-cols-1 sm:grid-cols-4 gap-3`}>
        <div>
          <label className={labelCls} htmlFor="urdu-report">Report</label>
          <select id="urdu-report" data-m814-first className={inputCls} value={report}
            onChange={(e) => setReport(e.target.value)}>
            {catalog.map((r) => (
              <option key={r.key} value={r.key}>{r.urdu} — {r.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="urdu-from">From</label>
          <input id="urdu-from" type="date" className={inputCls} value={from}
            onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="urdu-to">To</label>
          <input id="urdu-to" type="date" className={inputCls} value={to}
            onChange={(e) => setTo(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="urdu-paper">Paper</label>
          <select id="urdu-paper" className={inputCls} value={paper}
            onChange={(e) => setPaper(e.target.value)}>
            {PAPERS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
          </select>
        </div>
      </div>
      {data && (
        <div className={cardCls} dir="rtl">
          <h2 className="text-lg font-bold text-center">{data.title_urdu}</h2>
          <p className={`${muted} text-center`} dir="ltr">
            {data.shop?.name} · {data.from} to {data.to}
          </p>
          <Table head={dedupeColumns(data.columns).map((c) => (c.urdu === c.label ? c.urdu : `${c.urdu} (${c.label})`))}>
            {data.rows.length === 0
              ? <Empty cols={data.columns.length} text="No rows in this period." />
              : data.rows.map((row, i) => (
                <tr key={i}>
                  {dedupeColumns(data.columns).map((c) => (
                    <td key={c.key} className={tdCls} dir={c.format === "text" ? "auto" : "ltr"}>
                      {c.format === "money" ? fmt(row[c.key])
                        : c.format === "qty" ? fmtQty(row[c.key]) : String(row[c.key] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            <tr className="font-bold bg-cyan-50 dark:bg-slate-700">
              {dedupeColumns(data.columns).map((c) => (
                <td key={c.key} className={tdCls} dir={c.format === "text" ? "auto" : "ltr"}>
                  {c.format === "money" ? fmt(data.totals[c.key])
                    : c.format === "qty" ? fmtQty(data.totals[c.key])
                      : String(data.totals[c.key] ?? "")}
                </td>
              ))}
            </tr>
          </Table>
          {data.note && <p className={`${muted} mt-2`} dir="ltr">{data.note}</p>}
        </div>
      )}
      <div className={cardCls}>
        <h3 className="font-semibold mb-2">Print preview (exact print)</h3>
        <iframe title="Urdu print preview" srcDoc={preview}
          className="w-full h-[480px] border border-gray-200 dark:border-slate-700 bg-white" />
      </div>
    </Shell>
  );
}

// ---- Module 9: Company Excel Formats ----
export function ExcelFormatsPage() {
  const lookups = useLookups();
  const [allColumns, setAllColumns] = useState([]);
  const [formats, setFormats] = useState([]);
  const [reminders, setReminders] = useState([]);
  const [companyId, setCompanyId] = useState("");
  const [month, setMonth] = useState(todayStr().slice(0, 7));
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState([]);
  const [preview, setPreview] = useState(null);
  const [errors, setErrors] = useState([]);
  const load = useCallback(async () => {
    try {
      const [cols, fmts, rem] = await Promise.all([
        axios.get("/api/distribution/excel-formats/columns"),
        axios.get("/api/distribution/excel-formats"),
        axios.get("/api/distribution/excel-formats/reminders"),
      ]);
      setAllColumns(dedupeColumns(cols.data.columns || []));
      setFormats(fmts.data.formats || []);
      setReminders(rem.data.reminders || []);
    } catch (e) { toast.error(errMsg(e, "Excel formats could not load.")); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const toggle = (col) => {
    setChosen((cur) => (cur.some((c) => c.key === col.key)
      ? cur.filter((c) => c.key !== col.key)
      : [...cur, { key: col.key, heading: col.label, format: col.format }]));
  };
  const validate = async () => {
    try {
      const [v, p] = await Promise.all([
        axios.post("/api/distribution/excel-formats/validate",
          { company_id: companyId || undefined, month, columns: chosen }),
        companyId
          ? axios.get("/api/distribution/excel-formats/preview",
            { params: { company_id: companyId, month } })
          : Promise.resolve(null),
      ]);
      setErrors(dedupeStrings(v.data.errors || []));
      setPreview(p?.data || null);
      if (v.data.ok) toast.success("Format is correct. Totals match the group report definition.");
    } catch (e) { toast.error(errMsg(e, "Validation failed.")); }
  };
  const save = async () => {
    try {
      await axios.post("/api/distribution/excel-formats", {
        company_id: Number(companyId), name, columns: chosen, is_default: true,
      });
      toast.success("Format saved for this company.");
      setName("");
      load();
    } catch (e) { toast.error(errMsg(e, "Format could not save.")); }
  };
  const download = async (formatRow, format) => {
    try {
      await downloadBlob(
        `/api/distribution/excel-formats/download?format_id=${formatRow.id}&month=${month}&format=${format}`,
        `${formatRow.company_name}-${month}.${format}`);
      load();
    } catch (e) { toast.error(errMsg(e, "Download failed.")); }
  };
  return (
    <Shell icon={ExcelIcon} title="Company Excel Formats" active="excel"
      subtitle="Each company gets its own columns, order and headings. Auto-send is OFF — reminder only, you download and send.">
      {reminders.length > 0 && (
        <div className={`${cardCls} !border-amber-400`}>
          <h3 className="font-semibold">Reminder (nothing is sent automatically)</h3>
          {reminders.map((r) => <p key={r.format_id} className="text-sm">{r.message}</p>)}
        </div>
      )}
      <div className={`${cardCls} grid gap-3`}>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className={labelCls} htmlFor="excel-company">Company</label>
            <select id="excel-company" data-m814-first className={inputCls} value={companyId}
              onChange={(e) => setCompanyId(e.target.value)}>
              <option value="">Choose company</option>
              {lookups.companies.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="excel-month">Month</label>
            <input id="excel-month" type="month" className={inputCls} value={month}
              onChange={(e) => setMonth(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="excel-name">Format name</label>
            <input id="excel-name" className={inputCls} value={name}
              placeholder="e.g. Alpha Monthly"
              onChange={(e) => setName(e.target.value)} />
          </div>
        </div>
        <div>
          <p className={labelCls}>Columns (tick to add, arrows change order, heading is editable)</p>
          <div className="flex flex-wrap gap-2">
            {allColumns.map((col) => (
              <button key={col.key} type="button"
                className={chosen.some((c) => c.key === col.key) ? btnPrimary : btn}
                onClick={() => toggle(col)}>
                {col.label}
              </button>
            ))}
          </div>
          <div className="grid gap-2 mt-3">
            {chosen.map((col, i) => (
              <div key={col.key} className="flex items-center gap-2">
                <span className="text-sm w-40">{col.key}</span>
                <input className={`${inputCls} !w-56`} value={col.heading}
                  aria-label={`Heading for ${col.key}`}
                  onChange={(e) => setChosen((cur) => cur.map((c, j) =>
                    (j === i ? { ...c, heading: e.target.value } : c)))} />
                <button type="button" className={btn}
                  onClick={() => setChosen((cur) => moveColumn(cur, i, -1))}>↑</button>
                <button type="button" className={btn}
                  onClick={() => setChosen((cur) => moveColumn(cur, i, 1))}>↓</button>
              </div>
            ))}
          </div>
        </div>
        {errors.length > 0 && (
          <div className="text-sm text-red-600 dark:text-red-400">
            {dedupeStrings(errors).map((e) => <p key={e}>{e}</p>)}
          </div>
        )}
        <div className="flex gap-2">
          <button type="button" className={btn} onClick={validate}>Validate + Preview Totals</button>
          <button type="button" className={btnPrimary} onClick={save}>Save Format</button>
        </div>
        {preview && (
          <p className="text-sm">
            {preview.company.name} {preview.month}: purchase {fmtQty(preview.totals.purchase_qty)}
            {" "}qty / Rs {fmt(preview.totals.purchase_value)} · sale {fmtQty(preview.totals.sale_qty)}
            {" "}qty · net sale Rs {fmt(preview.totals.net_sale_value)}
          </p>
        )}
      </div>
      <div className={cardCls}>
        <h3 className="font-semibold mb-2">Saved formats</h3>
        <Table head={["Company", "Format", "Columns", "Last Downloaded", "Download"]}>
          {formats.length === 0
            ? <Empty cols={5} text="No formats yet. Build the first one above." />
            : formats.map((f) => (
              <tr key={f.id}>
                <td className={tdCls}>{f.company_name}</td>
                <td className={tdCls}>{f.name}{f.is_default ? " (default)" : ""}</td>
                <td className={tdCls}>{(f.columns || []).map((c) => c.heading).join(" · ")}</td>
                <td className={tdCls}>{f.last_downloaded_month || "—"}</td>
                <td className={tdCls}>
                  <button type="button" className={btn} onClick={() => download(f, "xlsx")}>
                    <DownloadIcon className="w-4 h-4 inline" /> Excel
                  </button>{" "}
                  <button type="button" className={btn} onClick={() => download(f, "csv")}>CSV</button>
                </td>
              </tr>
            ))}
        </Table>
      </div>
    </Shell>
  );
}

// ---- Module 10: Warranty Splitting ----
export function WarrantyPage() {
  const lookups = useLookups();
  const [groups, setGroups] = useState([]);
  const [groupForm, setGroupForm] = useState({ name: "", months: 12, terms: "" });
  const [assign, setAssign] = useState({ product_id: "", warranty_group: "" });
  const [invoiceId, setInvoiceId] = useState("");
  const [split, setSplit] = useState(null);
  const [paper, setPaper] = useState("a4");
  const load = useCallback(async () => {
    try {
      const r = await axios.get("/api/distribution/warranty/groups");
      setGroups(r.data.groups || []);
    } catch (e) { toast.error(errMsg(e, "Warranty groups could not load.")); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const saveGroup = async () => {
    try {
      await axios.post("/api/distribution/warranty/groups",
        { ...groupForm, months: Number(groupForm.months) });
      toast.success("Warranty group saved.");
      setGroupForm({ name: "", months: 12, terms: "" });
      load();
    } catch (e) { toast.error(errMsg(e, "Group could not save.")); }
  };
  const assignProduct = async () => {
    try {
      await axios.post("/api/distribution/warranty/assign-product",
        { product_id: Number(assign.product_id), warranty_group: assign.warranty_group });
      toast.success("Product warranty saved.");
    } catch (e) { toast.error(errMsg(e, "Assign failed.")); }
  };
  const loadSplit = async () => {
    try {
      const r = await axios.get(`/api/distribution/warranty/invoice/${invoiceId}`);
      setSplit(r.data);
    } catch (e) { toast.error(errMsg(e, "Invoice split could not load.")); }
  };
  const print = () => invoiceId && openPrint(
    `/api/distribution/warranty/invoice/${invoiceId}/print?paper=${paper}`,
    "Warranty Split");
  useKeys(print);
  return (
    <Shell icon={WarrantyIcon} title="Warranty Splitting" active="warranty"
      subtitle="Tag products by warranty group. A mixed invoice prints one copy per group — split sum always equals the invoice total."
      actions={(
        <button type="button" className={btnPrimary} onClick={print}>
          <PrintIcon className="w-4 h-4 inline" /> Print Split (Ctrl+Alt+P)
        </button>
      )}>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className={`${cardCls} grid gap-3`}>
          <h3 className="font-semibold">Warranty groups</h3>
          <Table head={["Group", "Months", "Terms"]}>
            {groups.length === 0
              ? <Empty cols={3} text="No warranty groups yet." />
              : groups.map((g) => (
                <tr key={g.id}>
                  <td className={tdCls}>{g.name}</td>
                  <td className={tdCls}>{g.months}</td>
                  <td className={tdCls}>{g.terms || "—"}</td>
                </tr>
              ))}
          </Table>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls} htmlFor="wg-name">Group name</label>
              <input id="wg-name" data-m814-first className={inputCls} value={groupForm.name}
                placeholder="e.g. 12 Months"
                onChange={(e) => setGroupForm({ ...groupForm, name: e.target.value })} />
            </div>
            <div>
              <label className={labelCls} htmlFor="wg-months">Months</label>
              <input id="wg-months" type="number" min="0" className={inputCls}
                value={groupForm.months}
                onChange={(e) => setGroupForm({ ...groupForm, months: e.target.value })} />
            </div>
          </div>
          <div>
            <label className={labelCls} htmlFor="wg-terms">Terms text</label>
            <input id="wg-terms" className={inputCls} value={groupForm.terms}
              onChange={(e) => setGroupForm({ ...groupForm, terms: e.target.value })} />
          </div>
          <button type="button" className={btnPrimary} onClick={saveGroup}>Save Group</button>
        </div>
        <div className={`${cardCls} grid gap-3 content-start`}>
          <h3 className="font-semibold">Tag a product</h3>
          <div>
            <label className={labelCls} htmlFor="wg-product">Product</label>
            <select id="wg-product" className={inputCls} value={assign.product_id}
              onChange={(e) => setAssign({ ...assign, product_id: e.target.value })}>
              <option value="">Choose product</option>
              {lookups.products.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="wg-group">Warranty group</label>
            <select id="wg-group" className={inputCls} value={assign.warranty_group}
              onChange={(e) => setAssign({ ...assign, warranty_group: e.target.value })}>
              <option value="">No warranty</option>
              {groups.map((g) => <option key={g.id} value={g.name}>{g.name}</option>)}
            </select>
          </div>
          <button type="button" className={btn} onClick={assignProduct}>Save Product Warranty</button>
          <h3 className="font-semibold mt-2">Invoice split preview</h3>
          <div className="flex gap-2">
            <input className={inputCls} placeholder="Invoice ID" value={invoiceId}
              aria-label="Invoice ID"
              onChange={(e) => setInvoiceId(e.target.value)} />
            <select className={inputCls} value={paper} aria-label="Paper"
              onChange={(e) => setPaper(e.target.value)}>
              {PAPERS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
            </select>
            <button type="button" className={btnPrimary} onClick={loadSplit}>Show Split</button>
          </div>
          {split && (
            <div className="text-sm grid gap-1">
              {split.groups.map((g) => (
                <p key={g.group}>
                  {g.group}{g.months ? ` (${g.months} months)` : ""}: Rs {fmt(g.group_total)}
                  {" "}· {g.items.length} item(s)
                </p>
              ))}
              <p className="font-bold">
                Invoice Total Rs {fmt(split.invoice_total)} · Split Sum Rs {fmt(split.split_sum)}
              </p>
            </div>
          )}
        </div>
      </div>
    </Shell>
  );
}

// ---- Module 11: Cheque Register ----
export function ChequesPage() {
  const lookups = useLookups();
  const [data, setData] = useState(null);
  const [form, setForm] = useState({
    direction: "received", party_id: "", cheque_number: "", bank_name: "",
    cheque_date: todayStr(), amount: "",
  });
  const [accountId, setAccountId] = useState("");
  const load = useCallback(async () => {
    try {
      const r = await axios.get("/api/distribution/cheques");
      setData(r.data);
    } catch (e) { toast.error(errMsg(e, "Cheque register could not load.")); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const create = async () => {
    try {
      await axios.post("/api/distribution/cheques",
        { ...form, party_id: Number(form.party_id), amount: Number(form.amount) });
      toast.success(form.direction === "issued"
        ? "Issued cheque saved. Supplier due settles when it clears."
        : "Cheque received. Bank money posts only when it clears.");
      setForm({ ...form, cheque_number: "", amount: "" });
      load();
    } catch (e) { toast.error(errMsg(e, "Cheque could not save.")); }
  };
  const act = async (cheque, action) => {
    try {
      const body = action === "deposit" || action === "clear"
        ? { account_id: Number(accountId) || undefined }
        : action === "bounce" ? { reason: "Cheque bounced / dishonoured" } : {};
      await axios.post(`/api/distribution/cheques/${cheque.id}/${action}`, body);
      toast.success(`Cheque ${cheque.cheque_number} ${action} done.`);
      load();
    } catch (e) { toast.error(errMsg(e, "Cheque action failed.")); }
  };
  const parties = form.direction === "issued" ? lookups.suppliers : lookups.customers;
  const printSlip = () => openPrint(
    `/api/distribution/cheques/deposit-slip${accountId ? `?account_id=${accountId}` : ""}`,
    "Bank Deposit Slip");
  useKeys(printSlip);
  return (
    <Shell icon={ChequeIcon} title="Cheque Register" active="cheques"
      subtitle="Received / deposited / cleared / bounced. Clear posts the bank once; bounce reverses and the due comes back."
      actions={(
        <button type="button" className={btnPrimary} onClick={printSlip}>
          <PrintIcon className="w-4 h-4 inline" /> Deposit Slip (Ctrl+Alt+P)
        </button>
      )}>
      {data?.alerts?.length > 0 && (
        <div className={`${cardCls} !border-amber-400`}>
          <h3 className="font-semibold">Due soon / overdue ({data.alerts.length})</h3>
          {data.alerts.map((c) => (
            <p key={c.id} className="text-sm">
              {c.cheque_number} · {c.party_name} · Rs {fmt(c.amount)} · {c.cheque_date}
              {c.due_in_days < 0 ? ` · ${Math.abs(c.due_in_days)} day(s) overdue`
                : ` · due in ${c.due_in_days} day(s)`}
            </p>
          ))}
        </div>
      )}
      <div className={`${cardCls} grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-3 items-end`}>
        <div>
          <label className={labelCls} htmlFor="chq-direction">Direction</label>
          <select id="chq-direction" data-m814-first className={inputCls} value={form.direction}
            onChange={(e) => setForm({ ...form, direction: e.target.value, party_id: "" })}>
            <option value="received">Received (customer)</option>
            <option value="issued">Issued (supplier)</option>
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="chq-party">
            {form.direction === "issued" ? "Supplier" : "Customer"}
          </label>
          <select id="chq-party" className={inputCls} value={form.party_id}
            onChange={(e) => setForm({ ...form, party_id: e.target.value })}>
            <option value="">Choose party</option>
            {parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="chq-number">Cheque number</label>
          <input id="chq-number" className={inputCls} value={form.cheque_number}
            onChange={(e) => setForm({ ...form, cheque_number: e.target.value })} />
        </div>
        <div>
          <label className={labelCls} htmlFor="chq-bank">Bank</label>
          <input id="chq-bank" className={inputCls} value={form.bank_name}
            onChange={(e) => setForm({ ...form, bank_name: e.target.value })} />
        </div>
        <div>
          <label className={labelCls} htmlFor="chq-date">Cheque date</label>
          <input id="chq-date" type="date" className={inputCls} value={form.cheque_date}
            onChange={(e) => setForm({ ...form, cheque_date: e.target.value })} />
        </div>
        <div>
          <label className={labelCls} htmlFor="chq-amount">Amount (Rs)</label>
          <input id="chq-amount" type="number" min="0" className={inputCls} value={form.amount}
            onChange={(e) => setForm({ ...form, amount: e.target.value })} />
        </div>
        <button type="button" className={btnPrimary} onClick={create}>Save Cheque</button>
        <div>
          <label className={labelCls} htmlFor="chq-account">Deposit bank account</label>
          <select id="chq-account" className={inputCls} value={accountId}
            onChange={(e) => setAccountId(e.target.value)}>
            <option value="">Choose bank account</option>
            {lookups.accounts.map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
        </div>
      </div>
      {data && (
        <p className="text-sm">
          Received {data.totals.received.count} (Rs {fmt(data.totals.received.amount)}) ·
          Deposited {data.totals.deposited.count} (Rs {fmt(data.totals.deposited.amount)}) ·
          Cleared {data.totals.cleared.count} (Rs {fmt(data.totals.cleared.amount)}) ·
          Bounced {data.totals.bounced.count} (Rs {fmt(data.totals.bounced.amount)}) ·
          Open aging: overdue {data.aging.overdue}, 0–7d {data.aging.due_0_7},
          8–30d {data.aging.due_8_30}, 30d+ {data.aging.due_over_30}
        </p>
      )}
      <div className={cardCls}>
        <Table head={["Cheque", "Party", "Bank", "Date", "Amount", "Status", "Action"]}>
          {!data || data.cheques.length === 0
            ? <Empty cols={7} text="No cheques yet." />
            : data.cheques.map((c) => (
              <tr key={c.id}>
                <td className={tdCls}>{c.cheque_number} ({c.direction})</td>
                <td className={tdCls}>{c.party_name}</td>
                <td className={tdCls}>{c.bank_name || "—"}</td>
                <td className={tdCls}>{c.cheque_date}</td>
                <td className={tdCls}>Rs {fmt(c.amount)}</td>
                <td className={tdCls}>{chequeStatusLabel(c.status)}
                  {c.status === "bounced" && num(c.bounce_charge) > 0
                    ? ` · charge Rs ${fmt(c.bounce_charge)}` : ""}</td>
                <td className={tdCls}>
                  {c.status === "received" && (
                    <button type="button" className={btn} onClick={() => act(c, "deposit")}>Deposit</button>
                  )}{" "}
                  {(c.status === "received" || c.status === "deposited") && (
                    <>
                      <button type="button" className={btn} onClick={() => act(c, "clear")}>Clear</button>{" "}
                      <button type="button" className={btn} onClick={() => act(c, "bounce")}>Bounce</button>
                    </>
                  )}
                  {c.status === "cleared" && (
                    <button type="button" className={btn} onClick={() => act(c, "bounce")}>Bounce</button>
                  )}
                </td>
              </tr>
            ))}
        </Table>
      </div>
    </Shell>
  );
}

// ---- Module 12: Samples Register ----
export function SamplesPage() {
  const lookups = useLookups();
  const [data, setData] = useState(null);
  const [receive, setReceive] = useState({
    product_id: "", batch_number: "", expiry_date: "", qty: "",
  });
  const [issue, setIssue] = useState({
    product_id: "", qty: "", doctor_id: "", med_rep_id: "",
  });
  const [visitId, setVisitId] = useState("");
  const load = useCallback(async () => {
    try {
      const r = await axios.get("/api/distribution/samples");
      setData(r.data);
    } catch (e) { toast.error(errMsg(e, "Samples could not load.")); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const doReceive = async () => {
    try {
      await axios.post("/api/distribution/samples/receive",
        { ...receive, product_id: Number(receive.product_id), qty: Number(receive.qty) });
      toast.success("Sample stock received (separate from sale stock).");
      setReceive({ product_id: "", batch_number: "", expiry_date: "", qty: "" });
      load();
    } catch (e) { toast.error(errMsg(e, "Sample receive failed.")); }
  };
  const doIssue = async () => {
    try {
      const r = await axios.post("/api/distribution/samples/issue", {
        product_id: Number(issue.product_id), qty: Number(issue.qty),
        doctor_id: Number(issue.doctor_id) || undefined,
        med_rep_id: Number(issue.med_rep_id) || undefined,
      });
      toast.success(`Issued ${fmtQty(r.data.qty_issued)} sample units (FEFO).`);
      load();
    } catch (e) { toast.error(errMsg(e, "Sample issue failed.")); }
  };
  const doVisit = async () => {
    try {
      const r = await axios.post("/api/distribution/samples/issue-visit",
        { visit_id: Number(visitId) });
      toast.success(`Visit samples: ${r.data.results.map((x) => x.status).join(", ")}`);
      load();
    } catch (e) { toast.error(errMsg(e, "Visit sample issue failed.")); }
  };
  const productOptions = lookups.products.map((p) => (
    <option key={p.id} value={p.id}>{p.name}</option>
  ));
  return (
    <Shell icon={SampleIcon} title="Samples Register" active="samples"
      subtitle="Sample stock is separate — never sale stock, never stock value. Issue is FEFO; visit samples deduct once.">
      {data?.expiry_alerts?.length > 0 && (
        <div className={`${cardCls} !border-amber-400`}>
          <h3 className="font-semibold">Expiry alerts ({data.expiry_alerts.length})</h3>
          {data.expiry_alerts.map((s) => (
            <p key={s.id} className="text-sm">
              {s.product_name} · batch {s.batch_number || "—"} · {fmtQty(s.qty_on_hand)} units ·
              expiry {s.expiry_date} ({s.days_to_expiry} day(s))
            </p>
          ))}
        </div>
      )}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className={`${cardCls} grid gap-3 content-start`}>
          <h3 className="font-semibold">Receive samples</h3>
          <div>
            <label className={labelCls} htmlFor="smp-product">Product</label>
            <select id="smp-product" data-m814-first className={inputCls} value={receive.product_id}
              onChange={(e) => setReceive({ ...receive, product_id: e.target.value })}>
              <option value="">Choose product</option>{productOptions}
            </select>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className={labelCls} htmlFor="smp-batch">Batch</label>
              <input id="smp-batch" className={inputCls} value={receive.batch_number}
                onChange={(e) => setReceive({ ...receive, batch_number: e.target.value })} />
            </div>
            <div>
              <label className={labelCls} htmlFor="smp-expiry">Expiry</label>
              <input id="smp-expiry" type="date" className={inputCls} value={receive.expiry_date}
                onChange={(e) => setReceive({ ...receive, expiry_date: e.target.value })} />
            </div>
            <div>
              <label className={labelCls} htmlFor="smp-qty">Qty</label>
              <input id="smp-qty" type="number" min="0" className={inputCls} value={receive.qty}
                onChange={(e) => setReceive({ ...receive, qty: e.target.value })} />
            </div>
          </div>
          <button type="button" className={btnPrimary} onClick={doReceive}>Receive Samples</button>
          <h3 className="font-semibold mt-2">Issue visit samples (Module 3 visit)</h3>
          <div className="flex gap-2">
            <input className={inputCls} placeholder="Visit ID" value={visitId}
              aria-label="Visit ID" onChange={(e) => setVisitId(e.target.value)} />
            <button type="button" className={btn} onClick={doVisit}>Deduct Visit Samples</button>
          </div>
        </div>
        <div className={`${cardCls} grid gap-3 content-start`}>
          <h3 className="font-semibold">Give samples to doctor / rep</h3>
          <div>
            <label className={labelCls} htmlFor="iss-product">Product</label>
            <select id="iss-product" className={inputCls} value={issue.product_id}
              onChange={(e) => setIssue({ ...issue, product_id: e.target.value })}>
              <option value="">Choose product</option>{productOptions}
            </select>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className={labelCls} htmlFor="iss-qty">Qty</label>
              <input id="iss-qty" type="number" min="0" className={inputCls} value={issue.qty}
                onChange={(e) => setIssue({ ...issue, qty: e.target.value })} />
            </div>
            <div>
              <label className={labelCls} htmlFor="iss-doctor">Doctor</label>
              <select id="iss-doctor" className={inputCls} value={issue.doctor_id}
                onChange={(e) => setIssue({ ...issue, doctor_id: e.target.value })}>
                <option value="">Choose doctor</option>
                {lookups.doctors.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="iss-rep">Med rep</label>
              <select id="iss-rep" className={inputCls} value={issue.med_rep_id}
                onChange={(e) => setIssue({ ...issue, med_rep_id: e.target.value })}>
                <option value="">Choose rep</option>
                {lookups.reps.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </div>
          </div>
          <button type="button" className={btnPrimary} onClick={doIssue}>Give Samples (FEFO)</button>
          {data && (
            <p className="text-sm">
              On hand {fmtQty(data.on_hand_total)} units. {data.note}
            </p>
          )}
        </div>
      </div>
      <div className={cardCls}>
        <h3 className="font-semibold mb-2">Sample stock</h3>
        <Table head={["Product", "Company", "Batch", "Expiry", "Received", "On Hand"]}>
          {!data || data.stock.length === 0
            ? <Empty cols={6} text="No sample stock yet." />
            : data.stock.map((s) => (
              <tr key={s.id}>
                <td className={tdCls}>{s.product_name}</td>
                <td className={tdCls}>{s.company_name || "—"}</td>
                <td className={tdCls}>{s.batch_number || "—"}</td>
                <td className={tdCls}>{s.expiry_date || "—"}</td>
                <td className={tdCls}>{fmtQty(s.qty_received)}</td>
                <td className={tdCls}>{fmtQty(s.qty_on_hand)}</td>
              </tr>
            ))}
        </Table>
      </div>
      {data && (
        <div className={cardCls}>
          <h3 className="font-semibold mb-2">Given by doctor / rep / company</h3>
          <Table head={["Group", "Name", "Qty Given", "Issues"]}>
            {[...data.reports.by_doctor, ...data.reports.by_rep,
              ...data.reports.by_company].map((r, i) => (
              <tr key={i}>
                <td className={tdCls}>{r.group}</td>
                <td className={tdCls}>{r.name}</td>
                <td className={tdCls}>{fmtQty(r.qty)}</td>
                <td className={tdCls}>{r.issues}</td>
              </tr>
            ))}
          </Table>
        </div>
      )}
    </Shell>
  );
}

// ---- Module 13: Shift Sales ----
export function ShiftsPage() {
  const { has } = usePermissions();
  const [data, setData] = useState(null);
  const [float, setFloat] = useState("");
  const [shiftName, setShiftName] = useState("Counter Shift");
  const [counted, setCounted] = useState({});
  const load = useCallback(async () => {
    try {
      const r = await axios.get("/api/distribution/shifts");
      setData(r.data);
    } catch (e) { toast.error(errMsg(e, "Shifts could not load.")); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const open = async () => {
    try {
      await axios.post("/api/distribution/shifts/open",
        { shift_name: shiftName, opening_float: Number(float) || 0 });
      toast.success("Shift opened. Your bills now tag to this shift.");
      setFloat("");
      load();
    } catch (e) { toast.error(errMsg(e, "Shift could not open.")); }
  };
  const close = async (shift) => {
    try {
      const r = await axios.post(`/api/distribution/shifts/${shift.id}/close`,
        { counted_cash: Number(counted[shift.id]) });
      toast.success(`Shift closed. Expected Rs ${fmt(r.data.expected_cash)}, variance Rs ${fmt(r.data.variance)}.`);
      load();
    } catch (e) { toast.error(errMsg(e, "Shift could not close.")); }
  };
  const approve = async (shift) => {
    try {
      await axios.post(`/api/distribution/shifts/${shift.id}/approve`, {});
      toast.success("Variance approved. Journal posted once.");
      load();
    } catch (e) { toast.error(errMsg(e, "Approval failed.")); }
  };
  const zReport = (shift) => openPrint(`/api/distribution/shifts/${shift.id}/z-report`,
    `Shift Z-Report #${shift.id}`);
  return (
    <Shell icon={ShiftIcon} title="Shift Sales" active="shifts"
      subtitle="Open with float, sell, close with counted cash. Credit is excluded from the cash equation; variance journal only after approval.">
      <div className={`${cardCls} grid grid-cols-1 sm:grid-cols-3 gap-3 items-end`}>
        <div>
          <label className={labelCls} htmlFor="shift-name">Shift name</label>
          <input id="shift-name" data-m814-first className={inputCls} value={shiftName}
            onChange={(e) => setShiftName(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="shift-float">Opening float (Rs)</label>
          <input id="shift-float" type="number" min="0" className={inputCls} value={float}
            onChange={(e) => setFloat(e.target.value)} />
        </div>
        <button type="button" className={btnPrimary} onClick={open}>Open My Shift</button>
        {data && <p className={`${muted} sm:col-span-3`}>
          Require shift: {data.require_mode}. {data.equation}
        </p>}
      </div>
      <div className={cardCls}>
        <Table head={["Shift", "User", "Bills", "Sales", "Cash Received", "Credit (excluded)",
          "Expected Cash", "Counted", "Variance", "Status", "Action"]}>
          {!data || data.shifts.length === 0
            ? <Empty cols={11} text="No shifts yet." />
            : data.shifts.map((s) => (
              <tr key={s.id}>
                <td className={tdCls}>#{s.id} {s.shift_name}</td>
                <td className={tdCls}>{s.user_name || s.user_id}</td>
                <td className={tdCls}>{s.figures.bills}</td>
                <td className={tdCls}>Rs {fmt(s.figures.sales_total)}</td>
                <td className={tdCls}>Rs {fmt(s.figures.cash_received)}</td>
                <td className={tdCls}>Rs {fmt(s.figures.credit_due)}</td>
                <td className={tdCls}>Rs {fmt(s.expected_cash ?? s.figures.expected_cash)}</td>
                <td className={tdCls}>
                  {s.status === "open" ? (
                    <input className={`${inputCls} !w-28`} type="number" min="0"
                      placeholder="Counted" aria-label={`Counted cash shift ${s.id}`}
                      value={counted[s.id] || ""}
                      onChange={(e) => setCounted({ ...counted, [s.id]: e.target.value })} />
                  ) : `Rs ${fmt(s.counted_cash)}`}
                </td>
                <td className={tdCls}>{s.variance === null ? "—" : `Rs ${fmt(s.variance)}`}</td>
                <td className={tdCls}>{shiftStatusLabel(s.status)}</td>
                <td className={tdCls}>
                  {s.status === "open" && (
                    <button type="button" className={btn} onClick={() => close(s)}>Close</button>
                  )}{" "}
                  {s.status === "closed_pending_approval"
                    && has("money.shifts.approve", "money.shifts") && (
                    <button type="button" className={btn} onClick={() => approve(s)}>
                      Approve Variance
                    </button>
                  )}{" "}
                  <button type="button" className={btn} onClick={() => zReport(s)}>
                    <PrintIcon className="w-4 h-4 inline" /> Z-Report
                  </button>
                </td>
              </tr>
            ))}
        </Table>
      </div>
      {data?.by_user?.length > 0 && (
        <div className={cardCls}>
          <h3 className="font-semibold mb-2">Sales and cash by user</h3>
          <Table head={["User", "Shifts", "Bills", "Sales", "Cash Received", "Credit", "Variance"]}>
            {data.by_user.map((u) => (
              <tr key={u.user}>
                <td className={tdCls}>{u.user}</td>
                <td className={tdCls}>{u.shifts}</td>
                <td className={tdCls}>{u.bills}</td>
                <td className={tdCls}>Rs {fmt(u.sales_total)}</td>
                <td className={tdCls}>Rs {fmt(u.cash_received)}</td>
                <td className={tdCls}>Rs {fmt(u.credit_due)}</td>
                <td className={tdCls}>Rs {fmt(u.variance)}</td>
              </tr>
            ))}
          </Table>
        </div>
      )}
    </Shell>
  );
}

// ---- Module 14: Invoice Book Serials ----
export function InvoiceBooksPage() {
  const lookups = useLookups();
  const [data, setData] = useState(null);
  const [form, setForm] = useState({
    book_name: "", prefix: "", serial_from: "", serial_to: "",
    issued_to_user_id: "",
  });
  const [serial, setSerial] = useState("");
  const load = useCallback(async () => {
    try {
      const r = await axios.get("/api/distribution/invoice-books");
      setData(r.data);
    } catch (e) { toast.error(errMsg(e, "Invoice books could not load.")); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const create = async () => {
    try {
      await axios.post("/api/distribution/invoice-books", {
        ...form, serial_from: Number(form.serial_from),
        serial_to: Number(form.serial_to),
        issued_to_user_id: Number(form.issued_to_user_id) || undefined,
      });
      toast.success("Invoice book created with its serial range.");
      setForm({ book_name: "", prefix: "", serial_from: "", serial_to: "", issued_to_user_id: "" });
      load();
    } catch (e) { toast.error(errMsg(e, "Book could not save.")); }
  };
  const serialAction = async (action) => {
    try {
      await axios.post(`/api/distribution/invoice-books/${action}`,
        { serial_label: serial, reason: "Cancelled from register" });
      toast.success(action === "use-serial"
        ? `Serial ${serial} marked used.` : `Serial ${serial} cancelled (retained).`);
      setSerial("");
      load();
    } catch (e) { toast.error(errMsg(e, "Serial action failed.")); }
  };
  return (
    <Shell icon={BookIcon} title="Invoice Book Serials" active="books"
      subtitle="Paper books issued to a user. Duplicate serials are blocked, cancelled serials are retained, missing serials audit exact.">
      <div className={`${cardCls} grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-3 items-end`}>
        <div>
          <label className={labelCls} htmlFor="book-name">Book name</label>
          <input id="book-name" data-m814-first className={inputCls} value={form.book_name}
            placeholder="e.g. Book One"
            onChange={(e) => setForm({ ...form, book_name: e.target.value })} />
        </div>
        <div>
          <label className={labelCls} htmlFor="book-prefix">Prefix</label>
          <input id="book-prefix" className={inputCls} value={form.prefix}
            placeholder="A-"
            onChange={(e) => setForm({ ...form, prefix: e.target.value })} />
        </div>
        <div>
          <label className={labelCls} htmlFor="book-from">Serial from</label>
          <input id="book-from" type="number" className={inputCls} value={form.serial_from}
            onChange={(e) => setForm({ ...form, serial_from: e.target.value })} />
        </div>
        <div>
          <label className={labelCls} htmlFor="book-to">Serial to</label>
          <input id="book-to" type="number" className={inputCls} value={form.serial_to}
            onChange={(e) => setForm({ ...form, serial_to: e.target.value })} />
        </div>
        <div>
          <label className={labelCls} htmlFor="book-user">Issued to user</label>
          <select id="book-user" className={inputCls} value={form.issued_to_user_id}
            onChange={(e) => setForm({ ...form, issued_to_user_id: e.target.value })}>
            <option value="">Choose user</option>
            {lookups.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>
        <button type="button" className={btnPrimary} onClick={create}>Create Book</button>
        {data && <p className={`${muted} sm:col-span-3 lg:col-span-6`}>
          Invoice book mode: {data.mode} (Settings → Distribution). Optional/Required
          bills carry the serial; duplicate is always blocked.
        </p>}
      </div>
      <div className={`${cardCls} flex flex-wrap gap-2 items-end`}>
        <div>
          <label className={labelCls} htmlFor="serial-label">Serial</label>
          <input id="serial-label" className={inputCls} value={serial}
            placeholder="A-102" onChange={(e) => setSerial(e.target.value)} />
        </div>
        <button type="button" className={btn} onClick={() => serialAction("use-serial")}>
          Mark Used
        </button>
        <button type="button" className={btn} onClick={() => serialAction("cancel-serial")}>
          Cancel Serial
        </button>
      </div>
      <div className={cardCls}>
        <Table head={["Book", "Range", "Issued To", "Used", "Cancelled", "Missing (gap)",
          "Next Serial", "Missing Serials"]}>
          {!data || data.books.length === 0
            ? <Empty cols={8} text="No invoice books yet." />
            : data.books.map((b) => (
              <tr key={b.id}>
                <td className={tdCls}>{b.book_name}</td>
                <td className={tdCls}>{b.prefix || ""}{b.serial_from}–{b.prefix || ""}{b.serial_to}</td>
                <td className={tdCls}>{b.issued_to_name || "—"}</td>
                <td className={tdCls}>{b.audit?.used ?? 0}</td>
                <td className={tdCls}>{b.audit?.cancelled ?? 0}</td>
                <td className={tdCls}>{b.audit?.missing ?? 0}</td>
                <td className={tdCls}>{b.audit?.next_serial || "—"}</td>
                <td className={tdCls}>{(b.audit?.missing_serials || []).join(", ") || "—"}</td>
              </tr>
            ))}
        </Table>
      </div>
    </Shell>
  );
}

// Distribution Module 3 (2026-12-27, Malik-approved design + decisions):
// Supply / Gatepass (board, packing, issue, out, close delivery,
// freight/builty, backorders, challan + load sheet print) and
// Schemes & Rates (declarations, price list by customer type,
// rest-bonus owed, late discount, scheme report). Graphite Signal,
// Tabler icons, layman words, Ctrl+Alt keyboard. Money/stock truth
// lives on the server: stock deducts on the invoice, a gatepass
// never re-deducts; scheme applies on invoice save only.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconTruck as TruckIcon,
  IconTag as TagIcon,
  IconPlus as PlusIcon,
  IconEye as EyeIcon,
  IconPencil as PencilIcon,
  IconPrinter as PrintIcon,
  IconDownload as DownloadIcon,
  IconCash as CashIcon,
  IconCircleCheck as CheckIcon,
  IconAlertTriangle as AlertIcon,
  IconArrowLeft as BackIcon,
  IconX as XIcon,
  IconPackage as PackageIcon,
  IconClipboardList as ListIcon,
  IconFileInvoice as InvoiceIcon,
} from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import ProductSearchInput from "@/components/ProductSearchInput.jsx";

const asList = (data) =>
  Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
const todayStr = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${todayStr().slice(0, 8)}01`;
const errMsg = (err, fallback) =>
  err?.response?.data?.message
  || Object.values(err?.response?.data?.errors || {}).flat()[0]
  || err?.message || fallback;
const num = (v) => Number(v || 0);
const fmtQty = (v) => {
  const n = num(v);
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
};
const dateLabel = (v) => (v ? String(v).slice(0, 10) : "—");

function useLookups() {
  const [lookups, setLookups] = useState({
    companies: [], towns: [], zones: [], blocks: [], salesmen: [], accounts: [],
    settings: null, customers: [], categories: [], brands: [],
  });
  useEffect(() => {
    let alive = true;
    const get = (url) => axios.get(url).then((r) => asList(r.data)).catch(() => []);
    // No products lookup: /api/products caps per_page at 100, so a
    // preloaded list truncated the scheme product picker. The scheme
    // form reuses the shared ProductSearchInput modal, which searches
    // the server by typed text (function unchanged).
    Promise.all([
      get("/api/distribution/companies"),
      get("/api/distribution/towns"),
      get("/api/distribution/zones"),
      get("/api/distribution/blocks"),
      get("/api/distribution/salesmen"),
      get("/api/accounts"),
      axios.get("/api/settings").then((r) => r.data).catch(() => null),
      get("/api/customers?per_page=1000"),
      get("/api/categories?per_page=1000"),
      get("/api/brands/search?limit=250"),
    ]).then(([companies, towns, zones, blocks, salesmen, accounts, settings, customers, categories, brands]) => {
      if (alive) setLookups({ companies, towns, zones, blocks, salesmen, accounts, settings, customers, categories, brands });
    });
    return () => { alive = false; };
  }, []);
  return lookups;
}

function customerTypesOf(settings) {
  const raw = settings?.distribution_customer_types;
  if (Array.isArray(raw) && raw.length) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch { /* fall through */ }
  }
  return ["Retail Pharmacy", "Wholesale", "Doctor", "Institute", "Distributor"];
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
const tableWrap = "overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700";
const thCls = "px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide bg-slate-800 text-white dark:bg-slate-900 whitespace-nowrap";
const tdCls = "px-3 py-2 text-sm align-top";

function StatCard({ label, value, hint, tone }) {
  return (
    <div className={cardCls}>
      <p className={muted}>{label}</p>
      <p className={`text-2xl font-semibold mt-1 ${tone === "warn" ? "text-amber-600 dark:text-amber-400" : ""}`}>{value}</p>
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

const GATEPASS_STATUS = {
  booked: { label: "Booked", tone: "gray" },
  packed: { label: "Packed", tone: "cyan" },
  issued: { label: "Issued", tone: "cyan" },
  out: { label: "Out for Delivery", tone: "amber" },
  delivered: { label: "Delivered", tone: "green" },
  partial: { label: "Partial Delivery", tone: "amber" },
  returned: { label: "Returned", tone: "red" },
  cancelled: { label: "Cancelled", tone: "red" },
};
const FREIGHT_BEARERS = [
  { value: "we", label: "We Pay" },
  { value: "customer", label: "Customer Pays" },
  { value: "invoice", label: "Added in Invoice" },
];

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

// Authenticated print: fetch HTML with the login token, then open it.
// (A plain window.open to the API would arrive without auth.)
async function openPrint(url) {
  const win = window.open("", "_blank");
  try {
    const res = await axios.get(url, { responseType: "blob" });
    const href = URL.createObjectURL(res.data);
    if (win) win.location.href = href;
    else window.open(href, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  } catch (err) {
    if (win) win.close();
    toast.error(errMsg(err, "Could not open print view."));
  }
}

async function downloadBlob(url, filename) {
  try {
    const res = await axios.get(url, { responseType: "blob" });
    const href = URL.createObjectURL(res.data);
    const a = document.createElement("a");
    a.href = href;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(href);
  } catch (err) {
    toast.error(errMsg(err, "Download failed."));
  }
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
          {t.count > 0 && (
            <span className="ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white">
              {t.count}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/* ============================ SUPPLY / GATEPASS ============================ */

export function SupplyPage() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState("board");
  const [board, setBoard] = useState(null);
  const [boardDate, setBoardDate] = useState(todayStr());
  const [groupBy, setGroupBy] = useState("town");
  const [zoneId, setZoneId] = useState("");
  const [blockId, setBlockId] = useState("");
  const [rows, setRows] = useState([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [listDate, setListDate] = useState("");
  const [backorders, setBackorders] = useState([]);
  const [detailId, setDetailId] = useState(null);
  const [creating, setCreating] = useState(searchParams.get("new") === "1");
  const [loading, setLoading] = useState(true);

  const loadBoard = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/distribution/supply/board", {
        params: { date: boardDate, zone_id: zoneId || undefined, block_id: blockId || undefined },
      });
      setBoard(data);
    } catch (err) {
      toast.error(errMsg(err, "Could not load supply board."));
    }
  }, [boardDate, zoneId, blockId]);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get("/api/distribution/gatepasses", {
        params: {
          q: query || undefined,
          status: status === "all" ? undefined : status,
          date: listDate || undefined,
          zone_id: zoneId || undefined,
          block_id: blockId || undefined,
        },
      });
      setRows(asList(data?.gatepasses));
      setPendingCount(num(data?.pending_count));
    } catch (err) {
      toast.error(errMsg(err, "Could not load gatepasses."));
    } finally {
      setLoading(false);
    }
  }, [query, status, listDate, zoneId, blockId]);

  const loadBackorders = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/distribution/backorders");
      setBackorders(asList(data?.backorders));
    } catch (err) {
      toast.error(errMsg(err, "Could not load backorders."));
    }
  }, []);

  useEffect(() => { loadBoard(); }, [loadBoard]);
  useEffect(() => {
    const t = setTimeout(loadList, 200);
    return () => clearTimeout(t);
  }, [loadList]);
  useEffect(() => { if (tab === "backorders") loadBackorders(); }, [tab, loadBackorders]);

  const refreshAll = useCallback(() => {
    loadBoard();
    loadList();
    if (tab === "backorders") loadBackorders();
  }, [loadBoard, loadList, loadBackorders, tab]);

  useCtrlAlt({
    n: () => { if (has("gatepass.create") && !creating && !detailId) setCreating(true); },
    b: () => setTab("board"),
    g: () => setTab("gatepasses"),
    p: () => openPrint(`/api/distribution/supply/load-sheet?date=${boardDate}`),
    escape: () => { setCreating(false); setDetailId(null); },
  });

  if (detailId) {
    return (
      <GatepassDetail
        id={detailId}
        lookups={lookups}
        onBack={() => { setDetailId(null); refreshAll(); }}
      />
    );
  }
  if (creating) {
    return (
      <GatepassNew
        lookups={lookups}
        onBack={() => setCreating(false)}
        onCreated={(gp) => { setCreating(false); refreshAll(); setDetailId(gp.id); }}
      />
    );
  }

  const totals = board?.totals || {};
  const groups = groupBy === "vehicle" ? board?.by_vehicle
    : groupBy === "supply_man" ? board?.by_supply_man
      : groupBy === "zone" ? board?.by_zone
        : groupBy === "block" ? board?.by_block : board?.by_town;

  return (
    <PageShell
      icon={TruckIcon}
      title="Supply / Gatepass"
      subtitle="One gatepass = one customer, one trip. Stock deducts on invoice — gatepass never deducts again."
      actions={(
        <>
          <button type="button" className={btn} onClick={() => openPrint(`/api/distribution/supply/load-sheet?date=${boardDate}`)}>
            <PrintIcon className="w-4 h-4" /> Load Sheet (Ctrl+Alt+P)
          </button>
          {has("gatepass.create") && (
            <button type="button" className={btnPrimary} onClick={() => setCreating(true)}>
              <PlusIcon className="w-4 h-4" /> New Gatepass (Ctrl+Alt+N)
            </button>
          )}
        </>
      )}
    >
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <StatCard label="Supplies today" value={num(totals.supplies_today)} />
        <StatCard label="Gatepass pending" value={num(totals.pending)} tone={num(totals.pending) > 0 ? "warn" : undefined} hint={`${num(totals.packing)} packing · ${num(totals.out)} out`} />
        <StatCard label="Delivered today" value={num(totals.delivered_today)} />
        <StatCard label="Cartons (open)" value={num(totals.cartons)} />
        <StatCard label="To collect" value={formatCurrency(totals.to_collect)} hint={`Goods value ${formatCurrency(totals.goods_value)}`} />
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "board", label: "Supply Board (Ctrl+Alt+B)" },
          { id: "gatepasses", label: "Gatepasses (Ctrl+Alt+G)", count: pendingCount },
          { id: "backorders", label: "Backorders", count: backorders.length },
        ]}
      />

      {tab === "board" && (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className={labelCls} htmlFor="board-date">Supply date</label>
              <input id="board-date" type="date" className={inputCls} value={boardDate} onChange={(e) => setBoardDate(e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="board-group">Group by</label>
              <select id="board-group" className={inputCls} value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
                <option value="town">Town</option>
                <option value="zone">Zone</option>
                <option value="block">Block</option>
                <option value="vehicle">Vehicle</option>
                <option value="supply_man">Supply man</option>
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="board-zone">Zone filter</label>
              <select id="board-zone" className={inputCls} value={zoneId} onChange={(e) => setZoneId(e.target.value)}>
                <option value="">Zone: All</option>
                {(lookups.zones || []).map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="board-block">Block filter</label>
              <select id="board-block" className={inputCls} value={blockId} onChange={(e) => setBlockId(e.target.value)}>
                <option value="">Block: All</option>
                {(lookups.blocks || []).filter((b) => !zoneId || String(b.zone_id) === String(zoneId))
                  .map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </div>
          </div>
          {!groups?.length && <p className={muted}>No supplies for this date. Book a gatepass from a distribution invoice.</p>}
          {(groups || []).map((group) => (
            <div key={group.label} className={cardCls}>
              <div className="flex flex-wrap justify-between gap-2">
                <h3 className="font-semibold">{group.label}</h3>
                <p className={muted}>
                  {group.gatepasses.length} gatepass(es) · {num(group.cartons)} carton(s) ·
                  goods {formatCurrency(group.goods_value)} · to collect {formatCurrency(group.to_collect)}
                </p>
              </div>
              <div className={tableWrap + " mt-3"}>
                <table className="w-full">
                  <thead><tr>
                    <th className={thCls}>Gatepass</th><th className={thCls}>Customer</th>
                    <th className={thCls}>Zone › Block › Town</th><th className={thCls}>Supply man</th>
                    <th className={thCls}>Vehicle</th><th className={thCls}>Cartons</th>
                    <th className={thCls}>Goods value</th><th className={thCls}>To collect</th>
                    <th className={thCls}>Status</th><th className={thCls}>Open</th>
                  </tr></thead>
                  <tbody>
                    {group.gatepasses.map((g) => (
                      <tr key={g.id} className="border-t border-gray-100 dark:border-slate-700">
                        <td className={tdCls + " font-semibold"}>{g.gatepass_number}</td>
                        <td className={tdCls}>{g.customer_name}</td>
                        <td className={tdCls}>{[g.zone_name, g.block_name, g.town_name].filter(Boolean).join(" › ") || "Unassigned"}</td>
                        <td className={tdCls}>{g.salesman_name || "—"}</td>
                        <td className={tdCls}>{g.vehicle_no || "—"}</td>
                        <td className={tdCls}>{num(g.cartons)}</td>
                        <td className={tdCls}>{formatCurrency(g.goods_value)}</td>
                        <td className={tdCls}>{formatCurrency(g.to_collect)}</td>
                        <td className={tdCls}><Badge tone={GATEPASS_STATUS[g.status]?.tone}>{g.status_label || GATEPASS_STATUS[g.status]?.label || g.status}</Badge></td>
                        <td className={tdCls}>
                          <button type="button" className={btn} onClick={() => setDetailId(g.id)} aria-label={`Open ${g.gatepass_number}`}>
                            <EyeIcon className="w-4 h-4" /> View
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === "gatepasses" && (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[220px] flex-1">
              <label className={labelCls} htmlFor="gp-search">Search gatepass / customer / vehicle / builty</label>
              <input id="gp-search" className={inputCls} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="GP-2026-00001" />
            </div>
            <div>
              <label className={labelCls} htmlFor="gp-status">Status</label>
              <select id="gp-status" className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="all">All statuses</option>
                {Object.entries(GATEPASS_STATUS).map(([value, meta]) => (
                  <option key={value} value={value}>{meta.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="gp-date">Supply date</label>
              <input id="gp-date" type="date" className={inputCls} value={listDate} onChange={(e) => setListDate(e.target.value)} />
            </div>
          </div>
          <div className={tableWrap}>
            <table className="w-full">
              <thead><tr>
                <th className={thCls}>Gatepass</th><th className={thCls}>Date</th>
                <th className={thCls}>Customer</th><th className={thCls}>Zone › Block › Town</th>
                <th className={thCls}>Supply man</th><th className={thCls}>Items</th>
                <th className={thCls}>Cartons</th><th className={thCls}>Goods value</th>
                <th className={thCls}>To collect</th><th className={thCls}>Freight</th>
                <th className={thCls}>Status</th><th className={thCls}>Open</th>
              </tr></thead>
              <tbody>
                {rows.map((g) => (
                  <tr key={g.id} className="border-t border-gray-100 dark:border-slate-700">
                    <td className={tdCls + " font-semibold"}>{g.gatepass_number}</td>
                    <td className={tdCls}>{dateLabel(g.supply_date)}</td>
                    <td className={tdCls}>{g.customer_name}</td>
                    <td className={tdCls}>{[g.zone_name, g.block_name, g.town_name].filter(Boolean).join(" › ") || "Unassigned"}</td>
                    <td className={tdCls}>{g.salesman_name || "—"}</td>
                    <td className={tdCls}>{num(g.item_count)}</td>
                    <td className={tdCls}>{num(g.cartons)}</td>
                    <td className={tdCls}>{formatCurrency(g.goods_value)}</td>
                    <td className={tdCls}>{formatCurrency(g.to_collect)}</td>
                    <td className={tdCls}>{num(g.freight_amount) > 0 ? `${formatCurrency(g.freight_amount)} · ${g.freight_bearer_label}` : "—"}</td>
                    <td className={tdCls}><Badge tone={GATEPASS_STATUS[g.status]?.tone}>{g.status_label || GATEPASS_STATUS[g.status]?.label || g.status}</Badge></td>
                    <td className={tdCls}>
                      <button type="button" className={btn} onClick={() => setDetailId(g.id)} aria-label={`Open ${g.gatepass_number}`}>
                        <EyeIcon className="w-4 h-4" /> View
                      </button>
                    </td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr><td className={tdCls} colSpan={12}>{loading ? "Loading…" : "No gatepasses found."}</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "backorders" && (
        <div className={tableWrap}>
          <table className="w-full">
            <thead><tr>
              <th className={thCls}>Customer</th><th className={thCls}>Product</th>
              <th className={thCls}>Batch</th><th className={thCls}>Qty owed</th>
              <th className={thCls}>Reason</th><th className={thCls}>Gatepass</th>
              <th className={thCls}>Status</th><th className={thCls}>Action</th>
            </tr></thead>
            <tbody>
              {backorders.map((b) => (
                <tr key={b.id} className="border-t border-gray-100 dark:border-slate-700">
                  <td className={tdCls}>{b.customer_name}</td>
                  <td className={tdCls}>{b.product_name}</td>
                  <td className={tdCls}>{b.batch_number || "—"}</td>
                  <td className={tdCls}>{fmtQty(b.qty)}</td>
                  <td className={tdCls}>{b.reason || "—"}</td>
                  <td className={tdCls}>{b.gatepass_number || "—"}</td>
                  <td className={tdCls}><Badge tone="amber">{b.status}</Badge></td>
                  <td className={tdCls}>
                    {has("gatepass.cancel") && (
                      <button
                        type="button" className={btn}
                        onClick={async () => {
                          try {
                            await axios.post(`/api/distribution/backorders/${b.id}/cancel`, {});
                            toast.success("Backorder cancelled.");
                            loadBackorders();
                          } catch (err) { toast.error(errMsg(err, "Could not cancel backorder.")); }
                        }}
                      >
                        <XIcon className="w-4 h-4" /> Cancel
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {!backorders.length && (
                <tr><td className={tdCls} colSpan={8}>No open backorders. Short-packed or short-delivered lines appear here.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </PageShell>
  );
}

function FreightFields({ form, setForm }) {
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));
  return (
    <div className="grid md:grid-cols-3 gap-3">
      <div>
        <label className={labelCls} htmlFor="freight-transporter">Transporter</label>
        <input id="freight-transporter" className={inputCls} value={form.transporter || ""} onChange={(e) => set("transporter", e.target.value)} />
      </div>
      <div>
        <label className={labelCls} htmlFor="freight-builty">Builty number</label>
        <input id="freight-builty" className={inputCls} value={form.builty_no || ""} onChange={(e) => set("builty_no", e.target.value)} />
      </div>
      <div>
        <label className={labelCls} htmlFor="freight-amount">Freight amount (Rs)</label>
        <input id="freight-amount" type="number" min="0" step="0.01" className={inputCls} value={form.freight_amount ?? ""} onChange={(e) => set("freight_amount", e.target.value)} />
      </div>
      <div>
        <label className={labelCls} htmlFor="freight-bearer">Freight paid by</label>
        <select id="freight-bearer" className={inputCls} value={form.freight_bearer || "customer"} onChange={(e) => set("freight_bearer", e.target.value)}>
          {FREIGHT_BEARERS.map((b) => <option key={b.value} value={b.value}>{b.label}</option>)}
        </select>
        <p className={muted + " mt-1"}>
          We Pay + paid posts one transport expense. Customer Pays is a note only.
          Added in Invoice is shown, never charged again.
        </p>
      </div>
      <div className="flex items-end pb-2">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={Boolean(form.freight_paid)}
            onChange={(e) => set("freight_paid", e.target.checked)}
          />
          Freight paid
        </label>
      </div>
      <div>
        <label className={labelCls} htmlFor="freight-builty-doc">Builty photo (Phone Upload document ID)</label>
        <input id="freight-builty-doc" type="number" min="1" className={inputCls} value={form.builty_document_id ?? ""} onChange={(e) => set("builty_document_id", e.target.value)} placeholder="Optional" />
        <p className={muted + " mt-1"}>
          Upload the builty photo from Phone Upload, then write its document ID here.{" "}
          <Link to="/phone-upload" className="underline font-semibold">Open Phone Upload</Link>
        </p>
      </div>
    </div>
  );
}

function GatepassNew({ lookups, onBack, onCreated }) {
  const { formatCurrency } = useCurrency();
  const [customerId, setCustomerId] = useState("");
  const [candidates, setCandidates] = useState([]);
  const [picked, setPicked] = useState({}); // invoice_item_id -> qty string
  const [form, setForm] = useState({
    supply_date: todayStr(), town_id: "", salesman_id: "",
    vehicle_no: "", driver_name: "", cartons: "",
    transporter: "", builty_no: "", freight_amount: "",
    freight_bearer: "customer", freight_paid: false, builty_document_id: "",
    notes: "",
  });
  const [saving, setSaving] = useState(false);
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));

  useEffect(() => {
    if (!customerId) { setCandidates([]); setPicked({}); return; }
    let alive = true;
    axios.get("/api/distribution/gatepasses/candidates", { params: { customer_id: customerId } })
      .then(({ data }) => {
        if (!alive) return;
        const list = asList(data?.candidates);
        setCandidates(list);
        const next = {};
        list.forEach((inv) => inv.lines.forEach((line) => {
          next[line.invoice_item_id] = String(line.remaining_qty);
        }));
        setPicked(next);
      })
      .catch((err) => toast.error(errMsg(err, "Could not load invoices for this customer.")));
    return () => { alive = false; };
  }, [customerId]);

  const pickedInvoices = useMemo(() => candidates
    .map((inv) => ({
      invoice_id: inv.invoice_id,
      items: inv.lines
        .map((line) => ({ invoice_item_id: line.invoice_item_id, qty: num(picked[line.invoice_item_id]) }))
        .filter((line) => line.qty > 0),
    }))
    .filter((inv) => inv.items.length), [candidates, picked]);

  const save = async () => {
    if (!customerId) { toast.error("Choose the customer first."); return; }
    if (!pickedInvoices.length) { toast.error("Pick at least one invoice line to send."); return; }
    setSaving(true);
    try {
      const { data } = await axios.post("/api/distribution/gatepasses", {
        customer_id: Number(customerId),
        invoices: pickedInvoices,
        supply_date: form.supply_date,
        town_id: form.town_id ? Number(form.town_id) : undefined,
        salesman_id: form.salesman_id ? Number(form.salesman_id) : undefined,
        vehicle_no: form.vehicle_no || undefined,
        driver_name: form.driver_name || undefined,
        cartons: form.cartons === "" ? undefined : Number(form.cartons),
        transporter: form.transporter || undefined,
        builty_no: form.builty_no || undefined,
        freight_amount: form.freight_amount === "" ? 0 : Number(form.freight_amount),
        freight_bearer: form.freight_bearer,
        freight_paid: form.freight_paid,
        builty_document_id: form.builty_document_id ? Number(form.builty_document_id) : undefined,
        notes: form.notes || undefined,
      });
      toast.success(`Gatepass ${data.gatepass_number} booked.`);
      onCreated(data);
    } catch (err) {
      toast.error(errMsg(err, "Could not book gatepass."));
    } finally {
      setSaving(false);
    }
  };

  useCtrlAlt({ s: save, escape: onBack });

  return (
    <PageShell
      icon={TruckIcon}
      title="New Gatepass"
      subtitle="One customer, one trip. Split a line across trips if needed — quantities must add up to the invoice."
      actions={(
        <>
          <button type="button" className={btn} onClick={onBack}><BackIcon className="w-4 h-4" /> Back (Esc)</button>
          <button type="button" className={btnPrimary} disabled={saving} onClick={save}>
            <CheckIcon className="w-4 h-4" /> Book Gatepass (Ctrl+Alt+S)
          </button>
        </>
      )}
    >
      <div className="grid md:grid-cols-3 gap-3">
        <div>
          <label className={labelCls} htmlFor="gp-customer">Customer</label>
          <select id="gp-customer" className={inputCls} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">Choose customer…</option>
            {lookups.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="gp-supply-date">Supply date</label>
          <input id="gp-supply-date" type="date" className={inputCls} value={form.supply_date} onChange={(e) => set("supply_date", e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="gp-town">Town (blank = customer town)</label>
          <select id="gp-town" className={inputCls} value={form.town_id} onChange={(e) => set("town_id", e.target.value)}>
            <option value="">Customer town</option>
            {lookups.towns.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="gp-salesman">Supply man (blank = customer supply man)</label>
          <select id="gp-salesman" className={inputCls} value={form.salesman_id} onChange={(e) => set("salesman_id", e.target.value)}>
            <option value="">Customer supply man</option>
            {lookups.salesmen.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="gp-vehicle">Vehicle number</label>
          <input id="gp-vehicle" className={inputCls} value={form.vehicle_no} onChange={(e) => set("vehicle_no", e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="gp-driver">Driver name</label>
          <input id="gp-driver" className={inputCls} value={form.driver_name} onChange={(e) => set("driver_name", e.target.value)} />
        </div>
      </div>

      {!customerId && <p className={muted}>Choose a customer to see distribution invoices still to send.</p>}
      {customerId && !candidates.length && (
        <p className={muted}>No distribution invoice quantity left to send for this customer.</p>
      )}
      {candidates.map((inv) => (
        <div key={inv.invoice_id} className={cardCls}>
          <div className="flex flex-wrap justify-between gap-2">
            <h3 className="font-semibold flex items-center gap-2">
              <InvoiceIcon className="w-5 h-5" /> {inv.posted_number} · {dateLabel(inv.date)}
            </h3>
            <p className={muted}>Total {formatCurrency(inv.total)} · due {formatCurrency(inv.due)}</p>
          </div>
          <div className={tableWrap + " mt-3"}>
            <table className="w-full">
              <thead><tr>
                <th className={thCls}>Product</th><th className={thCls}>Batch</th>
                <th className={thCls}>Expiry</th><th className={thCls}>Invoice qty</th>
                <th className={thCls}>Bonus</th><th className={thCls}>Already sent</th>
                <th className={thCls}>Left to send</th><th className={thCls}>Send now</th>
              </tr></thead>
              <tbody>
                {inv.lines.map((line) => (
                  <tr key={line.invoice_item_id} className="border-t border-gray-100 dark:border-slate-700">
                    <td className={tdCls}>{line.product_name}</td>
                    <td className={tdCls}>{line.batch_number || "—"}</td>
                    <td className={tdCls}>{dateLabel(line.expiry)}</td>
                    <td className={tdCls}>{fmtQty(line.quantity)}</td>
                    <td className={tdCls}>{fmtQty(line.bonus)}</td>
                    <td className={tdCls}>{fmtQty(line.assigned_qty)}</td>
                    <td className={tdCls}>{fmtQty(line.remaining_qty)}</td>
                    <td className={tdCls}>
                      <input
                        type="number" min="0" step="any"
                        aria-label={`Send now ${line.product_name}`}
                        className={inputCls + " max-w-[110px]"}
                        value={picked[line.invoice_item_id] ?? ""}
                        onChange={(e) => setPicked((s) => ({ ...s, [line.invoice_item_id]: e.target.value }))}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}

      <div className={cardCls}>
        <h3 className="font-semibold mb-3">Freight / Builty</h3>
        <FreightFields form={form} setForm={setForm} />
      </div>
    </PageShell>
  );
}

function GatepassDetail({ id, lookups, onBack }) {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const [gp, setGp] = useState(null);
  const [mode, setMode] = useState("view"); // view | pack | close | freight
  const [packRows, setPackRows] = useState({});
  const [closeRows, setCloseRows] = useState({});
  const [collection, setCollection] = useState({
    amount: "", method: "cash", account_id: "", cheque_number: "",
    bank_name: "", cheque_date: "",
  });
  const [freightForm, setFreightForm] = useState({});
  const [busy, setBusy] = useState(false);
  const [closeResult, setCloseResult] = useState(null);

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get(`/api/distribution/gatepasses/${id}`);
      setGp(data);
      const pack = {};
      const close = {};
      (data.items || []).forEach((item) => {
        pack[item.id] = {
          packed_qty: String(item.packed_qty > 0 || item.short_qty > 0 ? item.packed_qty : item.qty),
          carton_no: item.carton_no || "1",
          batch_number: item.batch_number || "",
          short_reason: item.short_reason || "",
        };
        close[item.id] = {
          delivered_qty: String(item.packed_qty),
          returned_good_qty: "0",
          returned_damaged_qty: "0",
          short_reason: "",
        };
      });
      setPackRows(pack);
      setCloseRows(close);
      setFreightForm({
        transporter: data.transporter || "", builty_no: data.builty_no || "",
        freight_amount: data.freight_amount ?? "", freight_bearer: data.freight_bearer || "customer",
        freight_paid: Boolean(data.freight_paid),
        builty_document_id: data.builty_document_id ?? "",
        vehicle_no: data.vehicle_no || "", driver_name: data.driver_name || "",
        cartons: data.cartons ?? "",
      });
    } catch (err) {
      toast.error(errMsg(err, "Could not load gatepass."));
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  const act = async (path, body, successMsg) => {
    setBusy(true);
    try {
      const { data } = await axios.post(path, body || {});
      (data.warnings || []).forEach((w) => toast(w, { icon: "⚠️" }));
      toast.success(successMsg);
      setGp(data);
      setMode("view");
      await load();
      return data;
    } catch (err) {
      toast.error(errMsg(err, "Action failed."));
      return null;
    } finally {
      setBusy(false);
    }
  };

  useCtrlAlt({
    p: () => { if (gp) openPrint(`/api/distribution/gatepasses/${gp.id}/print?format=a4`); },
    escape: () => { if (mode !== "view") setMode("view"); else onBack(); },
  });

  if (!gp) {
    return (
      <PageShell icon={TruckIcon} title="Gatepass" subtitle="Loading…">
        <button type="button" className={btn} onClick={onBack}><BackIcon className="w-4 h-4" /> Back</button>
      </PageShell>
    );
  }

  const statusMeta = GATEPASS_STATUS[gp.status] || { label: gp.status, tone: "gray" };
  const canPack = ["booked", "packed"].includes(gp.status) && (has("gatepass.pack") || has("gatepass.create"));
  const canIssue = gp.status === "packed" && (has("gatepass.issue") || has("gatepass.create"));
  const canOut = gp.status === "issued" && (has("gatepass.issue") || has("gatepass.create"));
  const canClose = gp.status === "out" && has("gatepass.close");
  const canCancel = ["booked", "packed", "issued"].includes(gp.status) && has("gatepass.cancel");
  const canFreight = !["delivered", "partial", "returned", "cancelled"].includes(gp.status) && has("gatepass.create");

  return (
    <PageShell
      icon={TruckIcon}
      title={`Gatepass ${gp.gatepass_number}`}
      subtitle={`${gp.customer_name}${gp.town_name ? ` · ${gp.town_name}` : ""} · ${dateLabel(gp.supply_date)} · stock deducted on invoice, never again here`}
      actions={(
        <>
          <button type="button" className={btn} onClick={onBack}><BackIcon className="w-4 h-4" /> Back (Esc)</button>
          <button type="button" className={btn} onClick={() => openPrint(`/api/distribution/gatepasses/${gp.id}/print?format=a4`)}>
            <PrintIcon className="w-4 h-4" /> Challan A4 x{num(gp.print_copies?.a4)} (Ctrl+Alt+P)
          </button>
          <button type="button" className={btn} onClick={() => openPrint(`/api/distribution/gatepasses/${gp.id}/print?format=thermal`)}>
            <PrintIcon className="w-4 h-4" /> Thermal x{num(gp.print_copies?.thermal)}
          </button>
        </>
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={statusMeta.tone}>{gp.status_label || statusMeta.label}</Badge>
        {gp.customer_licence_no && <span className={muted}>Drug Licence {gp.customer_licence_no}</span>}
        {gp.customer_ntn && <span className={muted}>NTN {gp.customer_ntn}</span>}
        <span className={muted}>Supply man {gp.salesman_name || "—"} · Vehicle {gp.vehicle_no || "—"} · Driver {gp.driver_name || "—"}</span>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <StatCard label="Cartons" value={num(gp.totals?.cartons)} />
        <StatCard label="Goods value" value={formatCurrency(gp.totals?.goods_value)} hint={`${fmtQty(gp.totals?.units)} units · ${num(gp.totals?.items)} lines`} />
        <StatCard label="To collect" value={formatCurrency(gp.totals?.to_collect)} />
        <StatCard label="Collected" value={formatCurrency(gp.totals?.collected)} hint={num(gp.totals?.advance) > 0 ? `Advance ${formatCurrency(gp.totals.advance)}` : undefined} />
        <StatCard label="Short (stays in ledger)" value={formatCurrency(gp.totals?.short)} tone={num(gp.totals?.short) > 0 ? "warn" : undefined} />
      </div>

      <div className="flex flex-wrap gap-2">
        {canPack && mode !== "pack" && (
          <button type="button" className={btnPrimary} onClick={() => setMode("pack")}>
            <PackageIcon className="w-4 h-4" /> Packing
          </button>
        )}
        {canIssue && (
          <button type="button" className={btnPrimary} disabled={busy} onClick={() => act(`/api/distribution/gatepasses/${gp.id}/issue`, {}, "Gatepass issued. Print the challan.")}>
            <CheckIcon className="w-4 h-4" /> Issue Gatepass
          </button>
        )}
        {canOut && (
          <button type="button" className={btnPrimary} disabled={busy} onClick={() => act(`/api/distribution/gatepasses/${gp.id}/out`, {}, "Marked Out for Delivery.")}>
            <TruckIcon className="w-4 h-4" /> Out for Delivery
          </button>
        )}
        {canClose && mode !== "close" && (
          <button type="button" className={btnPrimary} onClick={() => setMode("close")}>
            <CashIcon className="w-4 h-4" /> Close Delivery
          </button>
        )}
        {canFreight && mode !== "freight" && (
          <button type="button" className={btn} onClick={() => setMode("freight")}>
            <PencilIcon className="w-4 h-4" /> Freight / Builty
          </button>
        )}
        {canCancel && (
          <button
            type="button" className={btn} disabled={busy}
            onClick={() => {
              const reason = window.prompt("Cancel reason (invoices become free for a new gatepass; no stock moves):", "");
              if (reason !== null) act(`/api/distribution/gatepasses/${gp.id}/cancel`, { reason }, "Gatepass cancelled.");
            }}
          >
            <XIcon className="w-4 h-4" /> Cancel Gatepass
          </button>
        )}
      </div>

      {gp.status === "out" && (
        <p className="text-sm flex items-center gap-2 text-amber-700 dark:text-amber-300">
          <AlertIcon className="w-4 h-4" /> Vehicle is out — cancel is blocked. Close with returns if goods come back.
        </p>
      )}

      {mode === "freight" && (
        <div className={cardCls}>
          <h3 className="font-semibold mb-3">Freight / Builty</h3>
          <FreightFields form={freightForm} setForm={setFreightForm} />
          <div className="grid md:grid-cols-3 gap-3 mt-3">
            <div>
              <label className={labelCls} htmlFor="freight-vehicle">Vehicle number</label>
              <input id="freight-vehicle" className={inputCls} value={freightForm.vehicle_no || ""} onChange={(e) => setFreightForm((s) => ({ ...s, vehicle_no: e.target.value }))} />
            </div>
            <div>
              <label className={labelCls} htmlFor="freight-driver">Driver name</label>
              <input id="freight-driver" className={inputCls} value={freightForm.driver_name || ""} onChange={(e) => setFreightForm((s) => ({ ...s, driver_name: e.target.value }))} />
            </div>
            <div>
              <label className={labelCls} htmlFor="freight-cartons">Cartons</label>
              <input id="freight-cartons" type="number" min="0" className={inputCls} value={freightForm.cartons ?? ""} onChange={(e) => setFreightForm((s) => ({ ...s, cartons: e.target.value }))} />
            </div>
          </div>
          {gp.freight_expense_id && (
            <p className={muted + " mt-2"}>Freight expense already posted (#{gp.freight_expense_id}). Posted freight cannot be edited silently.</p>
          )}
          <div className="flex gap-2 mt-3">
            <button
              type="button" className={btnPrimary} disabled={busy}
              onClick={() => act(`/api/distribution/gatepasses/${gp.id}/freight`, {
                ...freightForm,
                freight_amount: freightForm.freight_amount === "" ? 0 : Number(freightForm.freight_amount),
                builty_document_id: freightForm.builty_document_id ? Number(freightForm.builty_document_id) : null,
                cartons: freightForm.cartons === "" ? undefined : Number(freightForm.cartons),
              }, "Freight saved.")}
            >
              <CheckIcon className="w-4 h-4" /> Save Freight
            </button>
            <button type="button" className={btn} onClick={() => setMode("view")}>Back</button>
          </div>
        </div>
      )}

      {mode === "pack" && (
        <div className={cardCls}>
          <h3 className="font-semibold">Packing</h3>
          <p className={muted + " mb-3"}>
            Tick each line, write carton number, pack the same batch that was billed.
            Short quantity needs a reason and becomes a backorder. Invoice never changes.
          </p>
          <div className={tableWrap}>
            <table className="w-full">
              <thead><tr>
                <th className={thCls}>Product</th><th className={thCls}>Invoice</th>
                <th className={thCls}>Batch (must match)</th><th className={thCls}>Qty to pack</th>
                <th className={thCls}>Packed qty</th><th className={thCls}>Carton No.</th>
                <th className={thCls}>Short reason</th>
              </tr></thead>
              <tbody>
                {(gp.items || []).map((item) => {
                  const row = packRows[item.id] || {};
                  const setRow = (patch) => setPackRows((s) => ({ ...s, [item.id]: { ...s[item.id], ...patch } }));
                  return (
                    <tr key={item.id} className="border-t border-gray-100 dark:border-slate-700">
                      <td className={tdCls}>{item.product_name}</td>
                      <td className={tdCls}>{item.invoice_number || "—"}</td>
                      <td className={tdCls}>
                        <input aria-label={`Batch ${item.product_name}`} className={inputCls + " max-w-[130px]"} value={row.batch_number ?? ""} onChange={(e) => setRow({ batch_number: e.target.value })} />
                        <span className={muted}>Billed: {item.batch_number || "—"}</span>
                      </td>
                      <td className={tdCls}>{fmtQty(item.qty)}</td>
                      <td className={tdCls}>
                        <input aria-label={`Packed qty ${item.product_name}`} type="number" min="0" step="any" className={inputCls + " max-w-[110px]"} value={row.packed_qty ?? ""} onChange={(e) => setRow({ packed_qty: e.target.value })} />
                      </td>
                      <td className={tdCls}>
                        <input aria-label={`Carton ${item.product_name}`} className={inputCls + " max-w-[90px]"} value={row.carton_no ?? ""} onChange={(e) => setRow({ carton_no: e.target.value })} />
                      </td>
                      <td className={tdCls}>
                        <input aria-label={`Short reason ${item.product_name}`} className={inputCls} value={row.short_reason ?? ""} onChange={(e) => setRow({ short_reason: e.target.value })} placeholder="Only if short" />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex gap-2 mt-3">
            <button
              type="button" className={btnPrimary} disabled={busy}
              onClick={() => act(`/api/distribution/gatepasses/${gp.id}/pack`, {
                items: (gp.items || []).map((item) => ({
                  id: item.id,
                  packed_qty: num(packRows[item.id]?.packed_qty),
                  carton_no: packRows[item.id]?.carton_no || undefined,
                  batch_number: packRows[item.id]?.batch_number || undefined,
                  short_reason: packRows[item.id]?.short_reason || undefined,
                })),
              }, "Packing saved.")}
            >
              <PackageIcon className="w-4 h-4" /> Save Packing
            </button>
            <button type="button" className={btn} onClick={() => setMode("view")}>Back</button>
          </div>
        </div>
      )}

      {mode === "close" && (
        <div className={cardCls}>
          <h3 className="font-semibold">Close Delivery</h3>
          <p className={muted + " mb-3"}>
            Returned good goods restock the same batch with an automatic sale return.
            Damaged goods are credited but quarantined — never saleable.
            Collection adjusts oldest bill first; extra stays as advance, short stays in ledger / Recovery.
          </p>
          <div className={tableWrap}>
            <table className="w-full">
              <thead><tr>
                <th className={thCls}>Product</th><th className={thCls}>Batch</th>
                <th className={thCls}>Packed</th><th className={thCls}>Delivered</th>
                <th className={thCls}>Returned good</th><th className={thCls}>Returned damaged</th>
                <th className={thCls}>Short / refused reason</th>
              </tr></thead>
              <tbody>
                {(gp.items || []).map((item) => {
                  const row = closeRows[item.id] || {};
                  const setRow = (patch) => setCloseRows((s) => ({ ...s, [item.id]: { ...s[item.id], ...patch } }));
                  return (
                    <tr key={item.id} className="border-t border-gray-100 dark:border-slate-700">
                      <td className={tdCls}>{item.product_name}</td>
                      <td className={tdCls}>{item.batch_number || "—"}</td>
                      <td className={tdCls}>{fmtQty(item.packed_qty)}</td>
                      <td className={tdCls}><input aria-label={`Delivered ${item.product_name}`} type="number" min="0" step="any" className={inputCls + " max-w-[110px]"} value={row.delivered_qty ?? ""} onChange={(e) => setRow({ delivered_qty: e.target.value })} /></td>
                      <td className={tdCls}><input aria-label={`Returned good ${item.product_name}`} type="number" min="0" step="any" className={inputCls + " max-w-[110px]"} value={row.returned_good_qty ?? ""} onChange={(e) => setRow({ returned_good_qty: e.target.value })} /></td>
                      <td className={tdCls}><input aria-label={`Returned damaged ${item.product_name}`} type="number" min="0" step="any" className={inputCls + " max-w-[110px]"} value={row.returned_damaged_qty ?? ""} onChange={(e) => setRow({ returned_damaged_qty: e.target.value })} /></td>
                      <td className={tdCls}><input aria-label={`Short reason ${item.product_name}`} className={inputCls} value={row.short_reason ?? ""} onChange={(e) => setRow({ short_reason: e.target.value })} placeholder="Only if short" /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="grid md:grid-cols-3 gap-3 mt-4">
            <div>
              <label className={labelCls} htmlFor="close-collect-amount">Collection amount (Rs)</label>
              <input id="close-collect-amount" type="number" min="0" step="0.01" className={inputCls} value={collection.amount} onChange={(e) => setCollection((s) => ({ ...s, amount: e.target.value }))} placeholder={`To collect ${formatCurrency(gp.to_collect)}`} />
            </div>
            <div>
              <label className={labelCls} htmlFor="close-collect-method">Collection method</label>
              <select id="close-collect-method" className={inputCls} value={collection.method} onChange={(e) => setCollection((s) => ({ ...s, method: e.target.value }))}>
                <option value="cash">Cash</option>
                <option value="cheque">Cheque</option>
                <option value="bank">Bank</option>
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="close-collect-account">Account (bank / cheque)</label>
              <select id="close-collect-account" className={inputCls} value={collection.account_id} onChange={(e) => setCollection((s) => ({ ...s, account_id: e.target.value }))}>
                <option value="">Default account</option>
                {lookups.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </div>
            {collection.method === "cheque" && (
              <>
                <div>
                  <label className={labelCls} htmlFor="close-cheque-no">Cheque number</label>
                  <input id="close-cheque-no" className={inputCls} value={collection.cheque_number} onChange={(e) => setCollection((s) => ({ ...s, cheque_number: e.target.value }))} />
                </div>
                <div>
                  <label className={labelCls} htmlFor="close-cheque-bank">Bank name</label>
                  <input id="close-cheque-bank" className={inputCls} value={collection.bank_name} onChange={(e) => setCollection((s) => ({ ...s, bank_name: e.target.value }))} />
                </div>
                <div>
                  <label className={labelCls} htmlFor="close-cheque-date">Cheque date</label>
                  <input id="close-cheque-date" type="date" className={inputCls} value={collection.cheque_date} onChange={(e) => setCollection((s) => ({ ...s, cheque_date: e.target.value }))} />
                </div>
              </>
            )}
          </div>
          <div className="flex gap-2 mt-3">
            <button
              type="button" className={btnPrimary} disabled={busy}
              onClick={async () => {
                const data = await act(`/api/distribution/gatepasses/${gp.id}/close`, {
                  items: (gp.items || []).map((item) => ({
                    id: item.id,
                    delivered_qty: num(closeRows[item.id]?.delivered_qty),
                    returned_good_qty: num(closeRows[item.id]?.returned_good_qty),
                    returned_damaged_qty: num(closeRows[item.id]?.returned_damaged_qty),
                    short_reason: closeRows[item.id]?.short_reason || undefined,
                  })),
                  collected_amount: collection.amount === "" ? 0 : Number(collection.amount),
                  collection: {
                    amount: collection.amount === "" ? 0 : Number(collection.amount),
                    method: collection.method,
                    account_id: collection.account_id ? Number(collection.account_id) : undefined,
                    cheque_number: collection.cheque_number || undefined,
                    bank_name: collection.bank_name || undefined,
                    cheque_date: collection.cheque_date || undefined,
                  },
                }, "Delivery closed.");
                if (data) setCloseResult(data);
              }}
            >
              <CashIcon className="w-4 h-4" /> Close Delivery
            </button>
            <button type="button" className={btn} onClick={() => setMode("view")}>Back</button>
          </div>
        </div>
      )}

      {closeResult?.sale_returns?.length > 0 && (
        <div className={cardCls}>
          <h3 className="font-semibold">Sale return created</h3>
          {closeResult.sale_returns.map((sr) => (
            <p key={sr.id} className="text-sm mt-1">
              {sr.posted_number} · credit {formatCurrency(sr.total)} — good goods restocked same batch,
              damaged goods quarantined (not saleable).
            </p>
          ))}
        </div>
      )}

      <div className={tableWrap}>
        <table className="w-full">
          <thead><tr>
            <th className={thCls}>Product</th><th className={thCls}>Invoice</th>
            <th className={thCls}>Batch</th><th className={thCls}>Expiry</th>
            <th className={thCls}>Carton</th><th className={thCls}>Qty</th>
            <th className={thCls}>Packed</th><th className={thCls}>Delivered</th>
            <th className={thCls}>Returned good</th><th className={thCls}>Damaged</th>
            <th className={thCls}>Backorder</th><th className={thCls}>Value</th>
          </tr></thead>
          <tbody>
            {(gp.items || []).map((item) => (
              <tr key={item.id} className="border-t border-gray-100 dark:border-slate-700">
                <td className={tdCls}>{item.product_name}</td>
                <td className={tdCls}>{item.invoice_number || "—"}</td>
                <td className={tdCls}>{item.batch_number || "—"}</td>
                <td className={tdCls}>{dateLabel(item.expiry)}</td>
                <td className={tdCls}>{item.carton_no || "—"}</td>
                <td className={tdCls}>{fmtQty(item.qty)}</td>
                <td className={tdCls}>{fmtQty(item.packed_qty)}</td>
                <td className={tdCls}>{fmtQty(item.delivered_qty)}</td>
                <td className={tdCls}>{fmtQty(item.returned_good_qty)}</td>
                <td className={tdCls}>{fmtQty(item.returned_damaged_qty)}</td>
                <td className={tdCls}>{fmtQty(item.backorder_qty)}</td>
                <td className={tdCls}>{formatCurrency(item.line_value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid md:grid-cols-2 gap-3">
        <div className={cardCls}>
          <h3 className="font-semibold mb-2">Freight / Builty</h3>
          <p className="text-sm">Transporter {gp.transporter || "—"} · Builty {gp.builty_no || "—"}</p>
          <p className="text-sm mt-1">
            Freight {formatCurrency(gp.freight_amount)} · {gp.freight_bearer_label}
            {gp.freight_bearer === "we" ? (gp.freight_paid ? " (paid)" : " (payable — no cash moved)") : ""}
            {gp.freight_bearer === "invoice" ? " (already in invoice, not charged again)" : ""}
            {gp.freight_bearer === "customer" ? " (note only, no accounts change)" : ""}
          </p>
          {gp.builty_document_id && <p className={muted + " mt-1"}>Builty photo linked: Phone Upload document #{gp.builty_document_id}</p>}
          {(gp.invoices || []).map((inv) => (
            <p key={inv.id} className="text-sm mt-1">
              Invoice {inv.posted_number} · {dateLabel(inv.date)} · total {formatCurrency(inv.total)} · due {formatCurrency(inv.due)}
            </p>
          ))}
        </div>
        <div className={cardCls}>
          <h3 className="font-semibold mb-2 flex items-center gap-2"><ListIcon className="w-5 h-5" /> History</h3>
          {(gp.events || []).map((event) => (
            <p key={event.id} className="text-sm mt-1">
              <span className="font-medium">{event.event}</span>
              {event.note ? ` — ${event.note}` : ""}
            </p>
          ))}
          {(gp.backorders || []).filter((b) => b.status === "open").map((b) => (
            <p key={b.id} className="text-sm mt-1 text-amber-700 dark:text-amber-300">
              Backorder: {b.product_name} x{fmtQty(b.qty)} — {b.reason || "short"}
            </p>
          ))}
        </div>
      </div>
    </PageShell>
  );
}

/* ============================ SCHEMES & RATES ============================ */

const SCHEME_KINDS = [
  { value: "bonus", label: "Bonus Buy-X-Get-Y" },
  { value: "percent", label: "Percent Discount" },
  { value: "rs_off", label: "Rs Off per Pack" },
  { value: "special_rate", label: "Special Rate" },
];
const SCHEME_SCOPES = [
  { value: "product", label: "Product" },
  { value: "group", label: "Group" },
  { value: "brand", label: "Brand" },
  { value: "company", label: "Company" },
  { value: "all", label: "All Products" },
];
const REST_END_LABELS = {
  carry_forward: "Carry forward",
  expire: "Expire",
  give_discount: "Give as discount",
};

export function SchemesPage() {
  const { has } = usePermissions();
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState(searchParams.get("tab") || "schemes");
  const [editing, setEditing] = useState(searchParams.get("new") === "1" ? "new" : null);

  useCtrlAlt({
    n: () => { if ((has("schemes.declare") || has("rates.declare")) && !editing) { setTab("schemes"); setEditing("new"); } },
    escape: () => setEditing(null),
  });

  return (
    <PageShell
      icon={TagIcon}
      title="Schemes & Rates"
      subtitle="Rate order: customer, then customer type, then company, then default. One scheme per line unless combinable. Scheme applies when the invoice is saved."
      actions={has("schemes.declare") || has("rates.declare") ? (
        <button type="button" className={btnPrimary} onClick={() => { setTab("schemes"); setEditing("new"); }}>
          <PlusIcon className="w-4 h-4" /> New Scheme (Ctrl+Alt+N)
        </button>
      ) : null}
    >
      <Tabs
        value={tab}
        onChange={(next) => { setTab(next); setEditing(null); }}
        tabs={[
          { id: "schemes", label: "Scheme Declarations" },
          { id: "price", label: "Price List by Customer Type" },
          { id: "rest", label: "Rest-Bonus Owed" },
          { id: "late", label: "Late Discount" },
          { id: "report", label: "Scheme Report" },
        ]}
      />
      {tab === "schemes" && <SchemesTab editing={editing} setEditing={setEditing} />}
      {tab === "price" && <PriceListTab />}
      {tab === "rest" && <RestBonusTab />}
      {tab === "late" && <LateDiscountTab />}
      {tab === "report" && <SchemeReportTab />}
    </PageShell>
  );
}

function SchemesTab({ editing, setEditing }) {
  const { has } = usePermissions();
  const lookups = useLookups();
  const [rows, setRows] = useState([]);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get("/api/distribution/schemes", {
        params: { q: query || undefined, status: status === "all" ? undefined : status },
      });
      setRows(asList(data?.schemes));
    } catch (err) {
      toast.error(errMsg(err, "Could not load schemes."));
    } finally {
      setLoading(false);
    }
  }, [query, status]);

  useEffect(() => {
    const t = setTimeout(load, 200);
    return () => clearTimeout(t);
  }, [load]);

  if (editing) {
    return (
      <SchemeForm
        lookups={lookups}
        scheme={editing === "new" ? null : editing}
        onBack={() => setEditing(null)}
        onSaved={() => { setEditing(null); load(); }}
      />
    );
  }

  const transition = async (scheme, action) => {
    try {
      await axios.post(`/api/distribution/schemes/${scheme.id}/${action}`, {});
      toast.success(action === "approve" ? "Scheme approved — now live." : "Scheme rejected.");
      load();
    } catch (err) {
      toast.error(errMsg(err, "Could not update scheme."));
    }
  };

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[220px] flex-1">
          <label className={labelCls} htmlFor="scheme-search">Search scheme</label>
          <input id="scheme-search" className={inputCls} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="SCH-0001 or name" />
        </div>
        <div>
          <label className={labelCls} htmlFor="scheme-status">Approval</label>
          <select id="scheme-status" className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="all">All</option>
            <option value="draft">Draft — waiting approval</option>
            <option value="approved">Approved — live</option>
            <option value="rejected">Rejected</option>
          </select>
        </div>
      </div>
      <div className={tableWrap}>
        <table className="w-full">
          <thead><tr>
            <th className={thCls}>Scheme</th><th className={thCls}>Offer</th>
            <th className={thCls}>Applies to</th><th className={thCls}>For</th>
            <th className={thCls}>Company</th><th className={thCls}>Valid</th>
            <th className={thCls}>Combinable</th><th className={thCls}>Rest end</th>
            <th className={thCls}>Status</th><th className={thCls}>Actions</th>
          </tr></thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id} className="border-t border-gray-100 dark:border-slate-700">
                <td className={tdCls}><span className="font-semibold">{s.scheme_number}</span><br />{s.name}</td>
                <td className={tdCls}>{s.offer_label}<br /><span className={muted}>{s.kind_label}</span></td>
                <td className={tdCls}>{SCHEME_SCOPES.find((x) => x.value === s.applies_scope)?.label}: {s.applies_name || "—"}</td>
                <td className={tdCls}>{s.customer_name || s.customer_type || "Everyone"}</td>
                <td className={tdCls}>{s.company_name || "—"}</td>
                <td className={tdCls}>{dateLabel(s.valid_from)} → {dateLabel(s.valid_to)}</td>
                <td className={tdCls}>{s.combinable ? "Yes" : "No"}</td>
                <td className={tdCls}>{REST_END_LABELS[s.rest_end_rule] || s.rest_end_rule}</td>
                <td className={tdCls}>
                  <Badge tone={s.approval_status === "approved" ? "green" : s.approval_status === "draft" ? "amber" : "red"}>
                    {s.approval_status === "approved" ? "Approved — live" : s.approval_status === "draft" ? "Draft" : "Rejected"}
                  </Badge>
                  {!s.is_active && <span className="ml-1"><Badge tone="gray">Off</Badge></span>}
                </td>
                <td className={tdCls}>
                  <div className="flex flex-wrap gap-1">
                    {(has("schemes.declare") || has("rates.declare")) && (
                      <button type="button" className={btn} onClick={() => setEditing(s)}>
                        <PencilIcon className="w-4 h-4" /> Edit
                      </button>
                    )}
                    {has("schemes.approve") && s.approval_status === "draft" && (
                      <>
                        <button type="button" className={btn} onClick={() => transition(s, "approve")}>
                          <CheckIcon className="w-4 h-4" /> Approve
                        </button>
                        <button type="button" className={btn} onClick={() => transition(s, "reject")}>
                          <XIcon className="w-4 h-4" /> Reject
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {!rows.length && (
              <tr><td className={tdCls} colSpan={10}>{loading ? "Loading…" : "No schemes yet. Declare the first scheme."}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SchemeForm({ lookups, scheme, onBack, onSaved }) {
  const types = customerTypesOf(lookups.settings);
  const [form, setForm] = useState({
    name: scheme?.name || "",
    kind: scheme?.kind || "bonus",
    applies_scope: scheme?.applies_scope || "product",
    applies_id: scheme?.applies_id ? String(scheme.applies_id) : "",
    company_id: scheme?.company_id ? String(scheme.company_id) : "",
    customer_type: scheme?.customer_type || "",
    customer_id: scheme?.customer_id ? String(scheme.customer_id) : "",
    buy_qty: scheme?.buy_qty ?? "",
    get_qty: scheme?.get_qty ?? "",
    percent: scheme?.percent ?? "",
    rs_off: scheme?.rs_off ?? "",
    special_rate: scheme?.special_rate ?? "",
    valid_from: scheme?.valid_from || todayStr(),
    valid_to: scheme?.valid_to || "",
    combinable: Boolean(scheme?.combinable),
    rest_end_rule: scheme?.rest_end_rule || "carry_forward",
    is_active: scheme ? Boolean(scheme.is_active) : true,
    notes: scheme?.notes || "",
  });
  const [saving, setSaving] = useState(false);
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));
  // Product scope uses the shared product search modal (server search
  // by typed text), never a preloaded list truncated at 100.
  const [selectedProduct, setSelectedProduct] = useState(
    scheme?.applies_scope === "product" && scheme?.applies_id
      ? { id: scheme.applies_id, name: scheme.applies_name || `Product #${scheme.applies_id}` }
      : null
  );

  const scopeOptions = {
    group: lookups.categories,
    brand: lookups.brands,
    company: lookups.companies,
    all: [],
  }[form.applies_scope] || [];

  const save = async () => {
    setSaving(true);
    try {
      const payload = {
        name: form.name,
        kind: form.kind,
        applies_scope: form.applies_scope,
        applies_id: form.applies_scope === "all" ? undefined : Number(form.applies_id) || undefined,
        company_id: form.company_id ? Number(form.company_id) : undefined,
        customer_type: form.customer_type || undefined,
        customer_id: form.customer_id ? Number(form.customer_id) : undefined,
        buy_qty: form.buy_qty === "" ? undefined : Number(form.buy_qty),
        get_qty: form.get_qty === "" ? undefined : Number(form.get_qty),
        percent: form.percent === "" ? undefined : Number(form.percent),
        rs_off: form.rs_off === "" ? undefined : Number(form.rs_off),
        special_rate: form.special_rate === "" ? undefined : Number(form.special_rate),
        valid_from: form.valid_from || undefined,
        valid_to: form.valid_to || undefined,
        combinable: form.combinable,
        rest_end_rule: form.rest_end_rule,
        is_active: form.is_active,
        notes: form.notes || undefined,
      };
      if (scheme) await axios.put(`/api/distribution/schemes/${scheme.id}`, payload);
      else await axios.post("/api/distribution/schemes", payload);
      toast.success(scheme ? "Scheme updated." : "Scheme declared.");
      onSaved();
    } catch (err) {
      toast.error(errMsg(err, "Could not save scheme."));
    } finally {
      setSaving(false);
    }
  };

  useCtrlAlt({ s: save, escape: onBack });

  return (
    <div className={cardCls}>
      <div className="flex flex-wrap justify-between gap-2 mb-3">
        <h3 className="font-semibold">{scheme ? `Edit Scheme ${scheme.scheme_number}` : "Add Scheme"}</h3>
        <div className="flex gap-2">
          <button type="button" className={btn} onClick={onBack}><BackIcon className="w-4 h-4" /> Back (Esc)</button>
          <button type="button" className={btnPrimary} disabled={saving} onClick={save}>
            <CheckIcon className="w-4 h-4" /> Save Scheme (Ctrl+Alt+S)
          </button>
        </div>
      </div>
      <div className="grid md:grid-cols-3 gap-3">
        <div className="md:col-span-2">
          <label className={labelCls} htmlFor="scheme-name">Scheme name</label>
          <input id="scheme-name" className={inputCls} value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Buy 10 Get 2 — Retail Pharmacy" />
        </div>
        <div>
          <label className={labelCls} htmlFor="scheme-kind">Offer kind</label>
          <select id="scheme-kind" className={inputCls} value={form.kind} onChange={(e) => set("kind", e.target.value)}>
            {SCHEME_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="scheme-scope">Applies to</label>
          <select id="scheme-scope" className={inputCls} value={form.applies_scope} onChange={(e) => { set("applies_scope", e.target.value); set("applies_id", ""); setSelectedProduct(null); }}>
            {SCHEME_SCOPES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        </div>
        {form.applies_scope === "product" && (
          <div>
            <label className={labelCls} htmlFor="scheme-applies">
              {SCHEME_SCOPES.find((s) => s.value === form.applies_scope)?.label}
            </label>
            <ProductSearchInput
              value={selectedProduct}
              onChange={(prod) => {
                setSelectedProduct(prod || null);
                set("applies_id", prod?.id ? String(prod.id) : "");
              }}
            />
            <p className={muted + " mt-1"}>Type to search all products.</p>
          </div>
        )}
        {form.applies_scope !== "all" && form.applies_scope !== "product" && (
          <div>
            <label className={labelCls} htmlFor="scheme-applies">
              {SCHEME_SCOPES.find((s) => s.value === form.applies_scope)?.label}
            </label>
            <select id="scheme-applies" className={inputCls} value={form.applies_id} onChange={(e) => set("applies_id", e.target.value)}>
              <option value="">Choose…</option>
              {scopeOptions.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </div>
        )}
        <div>
          <label className={labelCls} htmlFor="scheme-company">Company (for claim)</label>
          <select id="scheme-company" className={inputCls} value={form.company_id} onChange={(e) => set("company_id", e.target.value)}>
            <option value="">No company</option>
            {lookups.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="scheme-customer-type">Customer type (blank = everyone)</label>
          <select id="scheme-customer-type" className={inputCls} value={form.customer_type} onChange={(e) => set("customer_type", e.target.value)}>
            <option value="">Everyone</option>
            {types.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="scheme-customer">Specific customer (wins over type)</label>
          <select id="scheme-customer" className={inputCls} value={form.customer_id} onChange={(e) => set("customer_id", e.target.value)}>
            <option value="">No specific customer</option>
            {lookups.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        {form.kind === "bonus" && (
          <>
            <div>
              <label className={labelCls} htmlFor="scheme-buy">Buy quantity</label>
              <input id="scheme-buy" type="number" min="0" step="any" className={inputCls} value={form.buy_qty} onChange={(e) => set("buy_qty", e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="scheme-get">Get free quantity</label>
              <input id="scheme-get" type="number" min="0" step="any" className={inputCls} value={form.get_qty} onChange={(e) => set("get_qty", e.target.value)} />
              <p className={muted + " mt-1"}>Leftover progress carries as rest-bonus (5 of 10 stays saved).</p>
            </div>
          </>
        )}
        {form.kind === "percent" && (
          <div>
            <label className={labelCls} htmlFor="scheme-percent">Percent off</label>
            <input id="scheme-percent" type="number" min="0" max="100" step="0.01" className={inputCls} value={form.percent} onChange={(e) => set("percent", e.target.value)} />
          </div>
        )}
        {form.kind === "rs_off" && (
          <div>
            <label className={labelCls} htmlFor="scheme-rs-off">Rs off per pack</label>
            <input id="scheme-rs-off" type="number" min="0" step="0.01" className={inputCls} value={form.rs_off} onChange={(e) => set("rs_off", e.target.value)} />
          </div>
        )}
        {form.kind === "special_rate" && (
          <div>
            <label className={labelCls} htmlFor="scheme-special-rate">Special rate per pack (Rs)</label>
            <input id="scheme-special-rate" type="number" min="0" step="0.01" className={inputCls} value={form.special_rate} onChange={(e) => set("special_rate", e.target.value)} />
          </div>
        )}
        <div>
          <label className={labelCls} htmlFor="scheme-valid-from">Valid from</label>
          <input id="scheme-valid-from" type="date" className={inputCls} value={form.valid_from} onChange={(e) => set("valid_from", e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="scheme-valid-to">Valid to (blank = open)</label>
          <input id="scheme-valid-to" type="date" className={inputCls} value={form.valid_to} onChange={(e) => set("valid_to", e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="scheme-rest-end">Rest-bonus at scheme end</label>
          <select id="scheme-rest-end" className={inputCls} value={form.rest_end_rule} onChange={(e) => set("rest_end_rule", e.target.value)}>
            <option value="carry_forward">Carry forward to next scheme</option>
            <option value="expire">Expire</option>
            <option value="give_discount">Give as discount credit</option>
          </select>
        </div>
        <div className="flex items-end gap-4 pb-2">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.combinable} onChange={(e) => set("combinable", e.target.checked)} />
            Combinable (bonus + rate can stack)
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.is_active} onChange={(e) => set("is_active", e.target.checked)} />
            Active
          </label>
        </div>
      </div>
      <p className={muted + " mt-3"}>
        Manual rate typed on an invoice is never silently overridden — it needs the
        manual-override permission and is recorded. If two schemes match at the same
        level, the newest applies and the invoice shows a warning tag.
      </p>
    </div>
  );
}

function PriceListTab() {
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const types = customerTypesOf(lookups.settings);
  const [customerType, setCustomerType] = useState("");
  const [query, setQuery] = useState("");
  const [list, setList] = useState({ customer_types: [], rows: [] });
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get("/api/distribution/price-list", {
        params: { customer_type: customerType || undefined, q: query || undefined },
      });
      setList({ customer_types: data?.customer_types || [], rows: asList(data?.rows) });
    } catch (err) {
      toast.error(errMsg(err, "Could not load price list."));
    } finally {
      setLoading(false);
    }
  }, [customerType, query]);

  useEffect(() => {
    const t = setTimeout(load, 200);
    return () => clearTimeout(t);
  }, [load]);

  const csvUrl = `/api/distribution/price-list?format=csv${customerType ? `&customer_type=${encodeURIComponent(customerType)}` : ""}${query ? `&q=${encodeURIComponent(query)}` : ""}`;

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className={labelCls} htmlFor="price-type">Customer type</label>
          <select id="price-type" className={inputCls} value={customerType} onChange={(e) => setCustomerType(e.target.value)}>
            <option value="">All customer types</option>
            {types.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        <div className="min-w-[220px] flex-1">
          <label className={labelCls} htmlFor="price-search">Search product</label>
          <input id="price-search" className={inputCls} value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <button type="button" className={btn} onClick={() => downloadBlob(csvUrl, "price-list-by-customer-type.csv")}>
          <DownloadIcon className="w-4 h-4" /> CSV
        </button>
        <button type="button" className={btn} onClick={() => window.print()}>
          <PrintIcon className="w-4 h-4" /> Print
        </button>
      </div>
      <p className={muted}>Declared scheme rate shows with its scheme tag; blank scheme means default trade rate.</p>
      <div className={tableWrap}>
        <table className="w-full">
          <thead><tr>
            <th className={thCls}>Product</th><th className={thCls}>Brand</th>
            <th className={thCls}>Pack</th><th className={thCls}>Default pack rate</th>
            {list.customer_types.map((t) => <th key={t} className={thCls}>{t}</th>)}
          </tr></thead>
          <tbody>
            {list.rows.map((row) => (
              <tr key={row.product_id} className="border-t border-gray-100 dark:border-slate-700">
                <td className={tdCls}>{row.product_name}<br /><span className={muted}>{row.product_code || ""}</span></td>
                <td className={tdCls}>{row.brand_name || "—"}</td>
                <td className={tdCls}>{fmtQty(row.pack_size)}</td>
                <td className={tdCls}>{formatCurrency(row.default_pack_rate)}</td>
                {list.customer_types.map((t) => {
                  const cell = row.cells?.[t] || {};
                  return (
                    <td key={t} className={tdCls}>
                      <span className={cell.is_declared ? "font-semibold text-[#0e7490] dark:text-cyan-300" : ""}>
                        {formatCurrency(cell.pack_rate)}
                      </span>
                      {cell.scheme_label && <><br /><span className={muted}>{cell.scheme_label}</span></>}
                    </td>
                  );
                })}
              </tr>
            ))}
            {!list.rows.length && (
              <tr><td className={tdCls} colSpan={4 + list.customer_types.length}>{loading ? "Loading…" : "No products found."}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RestBonusTab() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const [data, setData] = useState({ rows: [], totals: {} });
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data: res } = await axios.get("/api/distribution/rest-bonus");
      setData({ rows: asList(res?.rows), totals: res?.totals || {} });
    } catch (err) {
      toast.error(errMsg(err, "Could not load rest-bonus."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const settle = async (row) => {
    try {
      const { data: res } = await axios.post(`/api/distribution/rest-bonus/${row.id}/settle-end`, {});
      toast.success(res.note || "Rest-bonus settled.");
      load();
    } catch (err) {
      toast.error(errMsg(err, "Could not settle rest-bonus."));
    }
  };

  return (
    <div className="grid gap-3">
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
        <StatCard label="Customers with rest-bonus" value={num(data.totals.customers)} />
        <StatCard label="Rest-bonus owed (units)" value={fmtQty(data.totals.owed_units)} tone={num(data.totals.owed_units) > 0 ? "warn" : undefined} />
        <StatCard label="Rest-bonus liability" value={formatCurrency(data.totals.liability_value)} hint="Free units still to give x trade rate" />
      </div>
      <div className={tableWrap}>
        <table className="w-full">
          <thead><tr>
            <th className={thCls}>Customer</th><th className={thCls}>Product</th>
            <th className={thCls}>Scheme</th><th className={thCls}>Progress</th>
            <th className={thCls}>Packs to go</th><th className={thCls}>Expected free</th>
            <th className={thCls}>Owed units</th><th className={thCls}>Liability</th>
            <th className={thCls}>Valid to</th><th className={thCls}>At scheme end</th>
            <th className={thCls}>Action</th>
          </tr></thead>
          <tbody>
            {data.rows.map((row) => (
              <tr key={row.id} className="border-t border-gray-100 dark:border-slate-700">
                <td className={tdCls}>{row.customer_name}<br /><span className={muted}>{row.customer_type || ""}</span></td>
                <td className={tdCls}>{row.product_name}</td>
                <td className={tdCls}>{row.scheme_number}<br /><span className={muted}>{row.scheme_name}</span></td>
                <td className={tdCls}>{fmtQty(row.progress_qty)} / {fmtQty(row.buy_qty)}{row.hint ? <><br /><span className={muted}>{row.hint}</span></> : null}</td>
                <td className={tdCls}>{fmtQty(row.packs_to_go)}</td>
                <td className={tdCls}>{fmtQty(row.expected_free_units)}</td>
                <td className={tdCls}>{fmtQty(row.owed_units)}</td>
                <td className={tdCls}>{formatCurrency(row.liability_value)}</td>
                <td className={tdCls}>{dateLabel(row.valid_to)}</td>
                <td className={tdCls}>{REST_END_LABELS[row.rest_end_rule] || row.rest_end_rule}</td>
                <td className={tdCls}>
                  {has("schemes.approve") && (
                    <button type="button" className={btn} onClick={() => settle(row)}>
                      <CheckIcon className="w-4 h-4" /> Settle End
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!data.rows.length && (
              <tr><td className={tdCls} colSpan={11}>{loading ? "Loading…" : "No rest-bonus owed. Leftover bonus progress appears here."}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function LateDiscountTab() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const [rows, setRows] = useState([]);
  const [status, setStatus] = useState("all");
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get("/api/distribution/late-discounts", {
        params: { status: status === "all" ? undefined : status },
      });
      setRows(asList(data?.late_discounts));
    } catch (err) {
      toast.error(errMsg(err, "Could not load late discounts."));
    } finally {
      setLoading(false);
    }
  }, [status]);

  useEffect(() => { load(); }, [load]);

  const act = async (row, action) => {
    try {
      if (action === "raise-claim") {
        const companyId = row.company_id || window.prompt("Company ID to claim from (see Companies page):", "");
        if (!companyId) return;
        await axios.post(`/api/distribution/late-discounts/${row.id}/raise-claim`, { company_id: Number(companyId) });
        toast.success("Scheme claim raised. Customer credit already posted once — no double money.");
      } else {
        await axios.post(`/api/distribution/late-discounts/${row.id}/${action}`, {});
        toast.success(action === "approve" ? "Late discount approved — customer credit posted." : "Late discount rejected.");
      }
      load();
    } catch (err) {
      toast.error(errMsg(err, "Action failed."));
    }
  };

  if (creating) {
    return (
      <LateDiscountForm
        lookups={lookups}
        onBack={() => setCreating(false)}
        onSaved={() => { setCreating(false); load(); }}
      />
    );
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className={labelCls} htmlFor="late-status">Status</label>
          <select id="late-status" className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="all">All</option>
            <option value="draft">Draft — waiting approval</option>
            <option value="posted">Posted — credit given</option>
            <option value="rejected">Rejected</option>
          </select>
        </div>
        {has("late_discount.create") && (
          <button type="button" className={btnPrimary} onClick={() => setCreating(true)}>
            <PlusIcon className="w-4 h-4" /> New Late Discount
          </button>
        )}
        <p className={muted}>Credit posts once; the old invoice never changes.</p>
      </div>
      <div className={tableWrap}>
        <table className="w-full">
          <thead><tr>
            <th className={thCls}>Document</th><th className={thCls}>Date</th>
            <th className={thCls}>Customer</th><th className={thCls}>Kind</th>
            <th className={thCls}>Amount</th><th className={thCls}>Company</th>
            <th className={thCls}>Scheme</th><th className={thCls}>Claim</th>
            <th className={thCls}>Status</th><th className={thCls}>Actions</th>
          </tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-t border-gray-100 dark:border-slate-700">
                <td className={tdCls + " font-semibold"}>{row.document_number}</td>
                <td className={tdCls}>{dateLabel(row.discount_date)}</td>
                <td className={tdCls}>{row.customer_name}</td>
                <td className={tdCls}>
                  {row.kind === "percent" ? `${fmtQty(row.percent)}%` : row.kind === "bonus" ? `${fmtQty(row.bonus_units)} bonus units` : "Fixed Rs"}
                </td>
                <td className={tdCls}>{formatCurrency(row.amount)}</td>
                <td className={tdCls}>{row.company_name || "—"}</td>
                <td className={tdCls}>{row.scheme_number || "—"}</td>
                <td className={tdCls}>{row.claim_number || "—"}</td>
                <td className={tdCls}>
                  <Badge tone={row.status === "posted" ? "green" : row.status === "draft" ? "amber" : "red"}>
                    {row.status === "posted" ? "Posted" : row.status === "draft" ? "Draft" : "Rejected"}
                  </Badge>
                </td>
                <td className={tdCls}>
                  <div className="flex flex-wrap gap-1">
                    {has("late_discount.approve") && row.status === "draft" && (
                      <>
                        <button type="button" className={btn} onClick={() => act(row, "approve")}>
                          <CheckIcon className="w-4 h-4" /> Approve
                        </button>
                        <button type="button" className={btn} onClick={() => act(row, "reject")}>
                          <XIcon className="w-4 h-4" /> Reject
                        </button>
                      </>
                    )}
                    {has("late_discount.create") && !row.claim_id && row.status !== "rejected" && (
                      <button type="button" className={btn} onClick={() => act(row, "raise-claim")}>
                        <InvoiceIcon className="w-4 h-4" /> Raise Scheme Claim
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {!rows.length && (
              <tr><td className={tdCls} colSpan={10}>{loading ? "Loading…" : "No late discounts yet."}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function LateDiscountForm({ lookups, onBack, onSaved }) {
  const { formatCurrency } = useCurrency();
  const [customerId, setCustomerId] = useState("");
  const [invoices, setInvoices] = useState([]);
  const [picked, setPicked] = useState({});
  const [form, setForm] = useState({
    kind: "percent", percent: "", amount: "", bonus_units: "", rate: "",
    company_id: "", scheme_id: "", discount_date: todayStr(), notes: "",
  });
  const [schemes, setSchemes] = useState([]);
  const [saving, setSaving] = useState(false);
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));

  useEffect(() => {
    axios.get("/api/distribution/schemes")
      .then(({ data }) => setSchemes(asList(data?.schemes)))
      .catch(() => setSchemes([]));
  }, []);

  useEffect(() => {
    if (!customerId) { setInvoices([]); setPicked({}); return; }
    let alive = true;
    // Reuse gatepass candidates as the customer's distribution invoices.
    axios.get("/api/distribution/gatepasses/candidates", { params: { customer_id: customerId } })
      .then(({ data }) => { if (alive) setInvoices(asList(data?.candidates)); })
      .catch(() => { if (alive) setInvoices([]); });
    return () => { alive = false; };
  }, [customerId]);

  const save = async () => {
    const invoiceIds = Object.entries(picked).filter(([, v]) => v).map(([k]) => Number(k));
    if (!customerId) { toast.error("Choose the customer."); return; }
    if (!invoiceIds.length) { toast.error("Pick the invoice(s) this late discount belongs to."); return; }
    setSaving(true);
    try {
      await axios.post("/api/distribution/late-discounts", {
        customer_id: Number(customerId),
        invoice_ids: invoiceIds,
        kind: form.kind,
        percent: form.percent === "" ? undefined : Number(form.percent),
        amount: form.amount === "" ? undefined : Number(form.amount),
        bonus_units: form.bonus_units === "" ? undefined : Number(form.bonus_units),
        rate: form.rate === "" ? undefined : Number(form.rate),
        company_id: form.company_id ? Number(form.company_id) : undefined,
        scheme_id: form.scheme_id ? Number(form.scheme_id) : undefined,
        discount_date: form.discount_date,
        notes: form.notes || undefined,
      });
      toast.success("Late discount saved.");
      onSaved();
    } catch (err) {
      toast.error(errMsg(err, "Could not save late discount."));
    } finally {
      setSaving(false);
    }
  };

  useCtrlAlt({ s: save, escape: onBack });

  return (
    <div className={cardCls}>
      <div className="flex flex-wrap justify-between gap-2 mb-3">
        <h3 className="font-semibold">New Late Discount</h3>
        <div className="flex gap-2">
          <button type="button" className={btn} onClick={onBack}><BackIcon className="w-4 h-4" /> Back (Esc)</button>
          <button type="button" className={btnPrimary} disabled={saving} onClick={save}>
            <CheckIcon className="w-4 h-4" /> Save (Ctrl+Alt+S)
          </button>
        </div>
      </div>
      <div className="grid md:grid-cols-3 gap-3">
        <div>
          <label className={labelCls} htmlFor="late-customer">Customer</label>
          <select id="late-customer" className={inputCls} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">Choose customer…</option>
            {lookups.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="late-kind">Kind</label>
          <select id="late-kind" className={inputCls} value={form.kind} onChange={(e) => set("kind", e.target.value)}>
            <option value="percent">Percent of invoice total</option>
            <option value="fixed">Fixed Rs</option>
            <option value="bonus">Bonus units</option>
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="late-date">Discount date</label>
          <input id="late-date" type="date" className={inputCls} value={form.discount_date} onChange={(e) => set("discount_date", e.target.value)} />
        </div>
        {form.kind === "percent" && (
          <div>
            <label className={labelCls} htmlFor="late-percent">Percent</label>
            <input id="late-percent" type="number" min="0" max="100" step="0.01" className={inputCls} value={form.percent} onChange={(e) => set("percent", e.target.value)} />
          </div>
        )}
        {form.kind === "fixed" && (
          <div>
            <label className={labelCls} htmlFor="late-amount">Amount (Rs)</label>
            <input id="late-amount" type="number" min="0" step="0.01" className={inputCls} value={form.amount} onChange={(e) => set("amount", e.target.value)} />
          </div>
        )}
        {form.kind === "bonus" && (
          <>
            <div>
              <label className={labelCls} htmlFor="late-bonus-units">Bonus units</label>
              <input id="late-bonus-units" type="number" min="0" step="any" className={inputCls} value={form.bonus_units} onChange={(e) => set("bonus_units", e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="late-rate">Trade rate per unit (Rs)</label>
              <input id="late-rate" type="number" min="0" step="0.01" className={inputCls} value={form.rate} onChange={(e) => set("rate", e.target.value)} />
            </div>
          </>
        )}
        <div>
          <label className={labelCls} htmlFor="late-company">Company (for claim)</label>
          <select id="late-company" className={inputCls} value={form.company_id} onChange={(e) => set("company_id", e.target.value)}>
            <option value="">No company</option>
            {lookups.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="late-scheme">Scheme</label>
          <select id="late-scheme" className={inputCls} value={form.scheme_id} onChange={(e) => set("scheme_id", e.target.value)}>
            <option value="">No scheme</option>
            {schemes.map((s) => <option key={s.id} value={s.id}>{s.scheme_number} — {s.name}</option>)}
          </select>
        </div>
      </div>
      <div className="mt-4">
        <p className="text-sm font-medium mb-2">Invoices this discount belongs to</p>
        {!customerId && <p className={muted}>Choose a customer first.</p>}
        {customerId && !invoices.length && <p className={muted}>No distribution invoices found for this customer.</p>}
        <div className="grid gap-1">
          {invoices.map((inv) => (
            <label key={inv.invoice_id} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={Boolean(picked[inv.invoice_id])}
                onChange={(e) => setPicked((s) => ({ ...s, [inv.invoice_id]: e.target.checked }))}
              />
              {inv.posted_number} · {dateLabel(inv.date)} · total {formatCurrency(inv.total)} · due {formatCurrency(inv.due)}
            </label>
          ))}
        </div>
      </div>
      <p className={muted + " mt-3"}>
        Manager approval is ON by default: the document waits as draft, then customer
        credit posts once. The old invoice total and history never change. Raising a
        Scheme claim afterwards only tracks company recovery — no double money.
      </p>
    </div>
  );
}

function SchemeReportTab() {
  const { has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const lookups = useLookups();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayStr());
  const [groupBy, setGroupBy] = useState("scheme");
  const [report, setReport] = useState({ rows: [], totals: {} });
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get("/api/distribution/schemes/report", {
        params: { from, to, group_by: groupBy },
      });
      setReport({ rows: asList(data?.rows), totals: data?.totals || {}, definitions: data?.definitions });
    } catch (err) {
      toast.error(errMsg(err, "Could not load scheme report."));
    } finally {
      setLoading(false);
    }
  }, [from, to, groupBy]);

  useEffect(() => { load(); }, [load]);

  const raiseClaim = async (row) => {
    const companyId = row.company_id
      || window.prompt("Company ID to claim from (see Companies page):", "");
    if (!companyId) return;
    try {
      await axios.post("/api/distribution/schemes/report/raise-claim", {
        company_id: Number(companyId),
        amount: num(row.unclaimed) > 0 ? num(row.unclaimed) : num(row.scheme_cost),
        reference_no: row.label,
        notes: `Scheme amount given to customers (${row.label}), claimed from company.`,
      });
      toast.success("Scheme claim raised with amount prefilled.");
      load();
    } catch (err) {
      toast.error(errMsg(err, "Could not raise claim."));
    }
  };

  const csvUrl = `/api/distribution/schemes/report?format=csv&from=${from}&to=${to}&group_by=${groupBy}`;

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className={labelCls} htmlFor="report-from">From</label>
          <input id="report-from" type="date" className={inputCls} value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="report-to">To</label>
          <input id="report-to" type="date" className={inputCls} value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="report-group">Group by</label>
          <select id="report-group" className={inputCls} value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
            <option value="scheme">Scheme</option>
            <option value="company">Company</option>
            <option value="customer_type">Customer type</option>
          </select>
        </div>
        <button type="button" className={btn} onClick={() => downloadBlob(csvUrl, "scheme-report.csv")}>
          <DownloadIcon className="w-4 h-4" /> CSV
        </button>
        <button type="button" className={btn} onClick={() => window.print()}>
          <PrintIcon className="w-4 h-4" /> Print
        </button>
      </div>
      {report.definitions && <p className={muted}>{report.definitions}</p>}
      <div className={tableWrap}>
        <table className="w-full">
          <thead><tr>
            <th className={thCls}>{groupBy === "company" ? "Company" : groupBy === "customer_type" ? "Customer type" : "Scheme"}</th>
            <th className={thCls}>Bonus units given</th><th className={thCls}>Bonus value</th>
            <th className={thCls}>Discount given</th><th className={thCls}>Late discount</th>
            <th className={thCls}>Scheme cost</th><th className={thCls}>Claimed</th>
            <th className={thCls}>Settled</th><th className={thCls}>Unclaimed</th>
            <th className={thCls}>Rest units</th><th className={thCls}>Rest liability</th>
            <th className={thCls}>Action</th>
          </tr></thead>
          <tbody>
            {report.rows.map((row) => (
              <tr key={row.key} className="border-t border-gray-100 dark:border-slate-700">
                <td className={tdCls}>{row.label}</td>
                <td className={tdCls}>{fmtQty(row.bonus_units)}</td>
                <td className={tdCls}>{formatCurrency(row.bonus_value)}</td>
                <td className={tdCls}>{formatCurrency(row.discount_given)}</td>
                <td className={tdCls}>{formatCurrency(row.late_discount)}</td>
                <td className={tdCls + " font-semibold"}>{formatCurrency(row.scheme_cost)}</td>
                <td className={tdCls}>{formatCurrency(row.claimed)}</td>
                <td className={tdCls}>{formatCurrency(row.settled)}</td>
                <td className={tdCls}>{formatCurrency(row.unclaimed)}</td>
                <td className={tdCls}>{fmtQty(row.rest_units)}</td>
                <td className={tdCls}>{formatCurrency(row.rest_value)}</td>
                <td className={tdCls}>
                  {(has("schemes.declare") || has("rates.declare")) && num(row.scheme_cost) > 0 && (
                    <button type="button" className={btn} onClick={() => raiseClaim(row)}>
                      <InvoiceIcon className="w-4 h-4" /> Raise Claim
                    </button>
                  )}
                </td>
              </tr>
            ))}
            <tr className="border-t-2 border-gray-200 dark:border-slate-600 font-semibold">
              <td className={tdCls}>TOTAL</td>
              <td className={tdCls}>{fmtQty(report.totals.bonus_units)}</td>
              <td className={tdCls}>{formatCurrency(report.totals.bonus_value)}</td>
              <td className={tdCls}>{formatCurrency(report.totals.discount_given)}</td>
              <td className={tdCls}>{formatCurrency(report.totals.late_discount)}</td>
              <td className={tdCls}>{formatCurrency(report.totals.scheme_cost)}</td>
              <td className={tdCls}>{formatCurrency(report.totals.claimed)}</td>
              <td className={tdCls}>{formatCurrency(report.totals.settled)}</td>
              <td className={tdCls}>{formatCurrency(report.totals.unclaimed)}</td>
              <td className={tdCls}>{fmtQty(report.totals.rest_units)}</td>
              <td className={tdCls}>{formatCurrency(report.totals.rest_value)}</td>
              <td className={tdCls} />
            </tr>
            {!report.rows.length && (
              <tr><td className={tdCls} colSpan={12}>{loading ? "Loading…" : "No scheme activity in this period."}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <p className={muted}>
        Companies: {lookups.companies.map((c) => `${c.id}=${c.name}`).join(" · ") || "—"}
      </p>
    </div>
  );
}

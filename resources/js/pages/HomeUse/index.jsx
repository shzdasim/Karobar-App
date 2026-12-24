import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import { DeleteIcon, EditIcon, HomeIssueIcon } from "@/components/ActionIcons.jsx";
// Home / Personal Use hub (HU- series): quick issue, issue list with
// reverse, monthly report, user-configurable categories, and the
// one-time migration of old "home" customer credit bills.
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconPlus as PlusIcon, IconRefresh as ArrowPathIcon, IconChartBar as ChartBarIcon, IconTag as TagIcon, IconArrowsExchange as ArrowsRightLeftIcon } from "@tabler/icons-react";
import HomeUseQuickIssue from "@/components/HomeUseQuickIssue.jsx";
import { TREATMENT_LABELS, formatRs } from "@/utils/homeUse.js";
import { usePageTitle } from "@/utils/usePageTitle.js";

const inputClass =
  "h-10 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 text-sm font-semibold text-gray-900 dark:text-slate-100";
const cardClass = "rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4";
const btn = "inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold disabled:opacity-50";
const btnGhost = `${btn} bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100`;
const thClass = "px-3 py-2 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-slate-400";
const tdClass = "px-3 py-2 text-sm text-gray-800 dark:text-slate-100";

const TABS = [
  { key: "issues", label: "Issues", icon: HomeIssueIcon },
  { key: "report", label: "Monthly Report", icon: ChartBarIcon },
  { key: "categories", label: "Categories", icon: TagIcon },
  { key: "migration", label: "Home Customer Migration", icon: ArrowsRightLeftIcon },
];

const EMPTY_TAB = { loading: false, error: "", loaded: false };

function tabErrorMessage(err, what) {
  if (err?.code === "ECONNABORTED") {
    return "This is taking too long. The shop computer may be busy — please tap Retry.";
  }
  return err?.response?.data?.message || `Could not load ${what}. Please tap Retry.`;
}

// Loading / error+Retry for one tab. Returns null when the tab's own
// content should show (loaded, or refreshing with data already on screen).
function TabLoadState({ state, what, onRetry, plain = false }) {
  if (state.loading && !state.loaded) {
    return (
      <div className={plain ? "" : cardClass} role="status">
        <p className="py-8 text-center text-sm font-semibold text-gray-500 dark:text-slate-400">
          Loading {what}…
        </p>
      </div>
    );
  }
  if (state.error && !state.loaded) {
    return (
      <div className={plain ? "" : cardClass}>
        <div className="py-6 text-center">
          <p className="text-sm font-bold text-red-700 dark:text-red-300">{state.error}</p>
          <button type="button" onClick={onRetry}
            className="mt-3 inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 text-sm font-black text-white">
            <ArrowPathIcon className="w-4 h-4" /> Retry
          </button>
        </div>
      </div>
    );
  }
  return null;
}

function TabErrorBanner({ state, onRetry }) {
  if (!state.error || !state.loaded) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/40 px-3 py-2">
      <p className="text-sm font-bold text-red-700 dark:text-red-300">
        {state.error} Showing the last loaded data.
      </p>
      <button type="button" onClick={onRetry} className={btnGhost}>
        <ArrowPathIcon className="w-4 h-4" /> Retry
      </button>
    </div>
  );
}

export default function HomeUsePage() {
  const [tab, setTab] = useState("issues");
  const [issues, setIssues] = useState([]);
  const [search, setSearch] = useState("");
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [report, setReport] = useState(null);
  const [categories, setCategories] = useState([]);
  const [catForm, setCatForm] = useState(null);
  useDirtyFormGuard({ id: catForm?.id ? `home-use-category-edit-${catForm.id}` : "home-use-category-create", label: "Home Use Category", value: catForm, setValue: setCatForm, enabled: Boolean(catForm), ready: Boolean(catForm), baselineKey: String(catForm?.id || "create") });
  const [migration, setMigration] = useState(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tabState, setTabState] = useState({
    issues: EMPTY_TAB, report: EMPTY_TAB, categories: EMPTY_TAB, migration: EMPTY_TAB,
  });
  const requestSeq = useRef({});

  // One loader per tab: 20s timeout, honest loading/error, Retry re-runs
  // the same loader. A failed refresh keeps the data already on screen.
  const loadTab = useCallback(async (key, what, request, apply) => {
    const seq = (requestSeq.current[key] || 0) + 1;
    requestSeq.current[key] = seq;
    setTabState((prev) => ({ ...prev, [key]: { ...prev[key], loading: true, error: "" } }));
    try {
      const r = await request();
      if (requestSeq.current[key] !== seq) return;
      apply(r);
      setTabState((prev) => ({ ...prev, [key]: { loading: false, error: "", loaded: true } }));
    } catch (err) {
      if (requestSeq.current[key] !== seq) return;
      setTabState((prev) => ({
        ...prev,
        [key]: { loading: false, error: tabErrorMessage(err, what), loaded: prev[key].loaded },
      }));
    }
  }, []);

  const loadIssues = useCallback(() => loadTab("issues", "home issues",
    () => axios.get("/api/home-issues", {
      params: { search: search || undefined, per_page: 100 }, cache: false, timeout: 20000,
    }),
    (r) => setIssues(r.data?.data || [])), [loadTab, search]);

  const loadReport = useCallback(() => loadTab("report", "the monthly report",
    () => axios.get("/api/home-issues/report", { params: { month }, cache: false, timeout: 20000 }),
    (r) => setReport(r.data)), [loadTab, month]);

  const loadCategories = useCallback(() => loadTab("categories", "categories",
    () => axios.get("/api/home-issues/categories", {
      params: { include_inactive: 1 }, cache: false, timeout: 20000,
    }),
    (r) => setCategories(r.data?.data || [])), [loadTab]);

  const loadMigration = useCallback(() => loadTab("migration", "the migration preview",
    () => axios.get("/api/home-issues/migration/preview", { cache: false, timeout: 20000 }),
    (r) => setMigration(r.data?.customers || [])), [loadTab]);

  usePageTitle("Home / Personal Use - Karobar App");
  useEffect(() => { if (tab === "issues") loadIssues(); }, [tab, loadIssues]);
  useEffect(() => { if (tab === "report") loadReport(); }, [tab, loadReport]);
  useEffect(() => { if (tab === "categories") loadCategories(); }, [tab, loadCategories]);
  useEffect(() => { if (tab === "migration") loadMigration(); }, [tab, loadMigration]);

  const reverse = async (issue) => {
    if (!window.confirm(`Reverse ${issue.posted_number}? Stock and journal will be restored.`)) return;
    setBusy(true);
    try {
      await axios.post(`/api/home-issues/${issue.id}/reverse`, {});
      toast.success(`${issue.posted_number} reversed`);
      loadIssues();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not reverse");
    } finally { setBusy(false); }
  };

  const saveCategory = async () => {
    if (!catForm?.name?.trim()) { toast.error("Category name is required."); return; }
    setBusy(true);
    try {
      if (catForm.id) await axios.put(`/api/home-issues/categories/${catForm.id}`, catForm);
      else await axios.post("/api/home-issues/categories", catForm);
      toast.success("Category saved");
      setCatForm(null);
      loadCategories();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not save category");
    } finally { setBusy(false); }
  };

  const deleteCategory = async (cat) => {
    if (!window.confirm(`Delete category “${cat.name}”?`)) return;
    try {
      const r = await axios.delete(`/api/home-issues/categories/${cat.id}`);
      toast.success(r.data?.message || "Category deleted");
      loadCategories();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not delete category");
    }
  };

  const convertMigration = async (customerId) => {
    if (!window.confirm("Convert these home-customer bills to Home Use issues and archive the customer? Sales/profit/receivable will be corrected.")) return;
    setBusy(true);
    try {
      const r = await axios.post("/api/home-issues/migration/convert", { customer_id: customerId });
      toast.success(r.data?.message || "Migration complete");
      loadMigration();
      loadIssues();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Migration failed");
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-4 p-3 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="p-2.5 rounded-2xl bg-emerald-600 text-white"><HomeIssueIcon className="w-6 h-6" /></span>
          <div>
            <h1 className="text-xl font-black text-gray-900 dark:text-slate-100">Home / Personal Use</h1>
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Goods taken home, staff, samples, shop use — stock out at cost, never a fake sale.
            </p>
          </div>
        </div>
        <button type="button" onClick={() => setQuickOpen(true)}
          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-emerald-600 text-sm font-black text-white">
          <PlusIcon className="w-4 h-4" /> Quick Issue
        </button>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {TABS.map(({ key, label, icon: Icon }) => (
          <button key={key} type="button" onClick={() => setTab(key)}
            className={`karobar-tab inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-sm font-bold border ${
              tab === key
                ? "is-active"
                : "bg-white dark:bg-slate-900 border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100"
            }`}>
            <Icon className="w-4 h-4" /> {label}
          </button>
        ))}
      </div>

      {tab === "issues" && (
        <div className={cardClass}>
          <div className="mb-3 flex flex-wrap gap-2">
            <input className={`${inputClass} min-w-56`} value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search HU number, person, category…" />
            <button type="button" className={btnGhost} onClick={loadIssues} disabled={tabState.issues.loading}>
              <ArrowPathIcon className="w-4 h-4" /> {tabState.issues.loading ? "Loading…" : "Refresh"}
            </button>
          </div>
          <TabLoadState plain state={tabState.issues} what="home issues" onRetry={loadIssues} />
          <TabErrorBanner state={tabState.issues} onRetry={loadIssues} />
          {tabState.issues.loaded && (
          <div className="overflow-x-auto">
            <table className="index-table w-full">
              <thead><tr className="border-b border-gray-200 dark:border-slate-700">
                <th className={thClass}>Number</th><th className={thClass}>Date</th>
                <th className={thClass}>Category</th><th className={thClass}>Person</th>
                <th className={thClass}>Items</th>
                <th className={`${thClass} text-right`}>Cost</th>
                <th className={`${thClass} text-right`}>Retail worth</th>
                <th className={thClass}>Status</th><th className={thClass} />
              </tr></thead>
              <tbody>
                {issues.map((issue) => (
                  <tr key={issue.id} className="border-b border-gray-100 dark:border-slate-800">
                    <td className={`${tdClass} font-black`}>{issue.posted_number}</td>
                    <td className={tdClass}>{String(issue.issue_date).slice(0, 10)}</td>
                    <td className={tdClass}>{issue.category_name}</td>
                    <td className={tdClass}>{issue.person_name}</td>
                    <td className={tdClass}>{issue.items_count}</td>
                    <td className={`${tdClass} text-right font-bold`}>{formatRs(issue.total_cost)}</td>
                    <td className={`${tdClass} text-right`}>{formatRs(issue.total_retail)}</td>
                    <td className={tdClass}>
                      <span className={`px-2 py-0.5 rounded-full text-[11px] font-black ${
                        issue.status === "reversed"
                          ? "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300"
                          : "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                      }`}>{issue.status}</span>
                    </td>
                    <td className={tdClass}>
                      {issue.status !== "reversed" && (
                        <button type="button" disabled={busy} onClick={() => reverse(issue)} className={btnGhost}>
                          Reverse
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {!issues.length && (
                  <tr><td colSpan={9} className="px-3 py-8 text-center text-sm text-gray-500 dark:text-slate-400">
                    {search
                      ? `No home issues match “${search}”.`
                      : "No home issues yet. Use Quick Issue when items go home."}
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
          )}
        </div>
      )}

      {tab === "report" && (
        <div className="space-y-4">
          <div className={`${cardClass} flex flex-wrap items-end gap-3`}>
            <label className="block">
              <span className="text-xs font-bold text-gray-700 dark:text-slate-200">Month</span>
              <input type="month" className={`${inputClass} mt-1 block`} value={month}
                onChange={(e) => setMonth(e.target.value)} />
            </label>
            <button type="button" className={btnGhost} onClick={loadReport} disabled={tabState.report.loading}>
              <ArrowPathIcon className="w-4 h-4" /> {tabState.report.loading ? "Loading…" : "Refresh"}
            </button>
            {tabState.report.loaded && report && (
              <div className="flex flex-wrap gap-4 text-sm">
                <p>Issues: <b>{report.summary.issues}</b></p>
                <p>At cost: <b>{formatRs(report.summary.total_cost)}</b></p>
                <p>Retail worth: <b>{formatRs(report.summary.total_retail)}</b></p>
                <p className="text-gray-500 dark:text-slate-400">
                  Last month ({report.previous_month.month}): {formatRs(report.previous_month.total_cost)}
                </p>
              </div>
            )}
          </div>
          <TabLoadState state={tabState.report} what="the monthly report" onRetry={loadReport} />
          <TabErrorBanner state={tabState.report} onRetry={loadReport} />
          {tabState.report.loaded && !report && (
            <div className={cardClass}>
              <p className="text-sm text-gray-600 dark:text-slate-300">No report data for this month.</p>
            </div>
          )}
          {tabState.report.loaded && report && [
            ["By category", report.by_category, (r) => `${r.category_name} (${TREATMENT_LABELS[r.accounting_treatment] || r.accounting_treatment})`],
            ["By person", report.by_person, (r) => r.person_name],
            ["By product", report.by_product, (r) => `${r.product_name || `#${r.product_id}`} · ${r.quantity_units} units`],
          ].map(([title, rows, label]) => (
            <div key={title} className={cardClass}>
              <h3 className="mb-2 text-sm font-black text-gray-900 dark:text-slate-100">{title}</h3>
              <table className="index-table w-full">
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i} className="border-b border-gray-100 dark:border-slate-800">
                      <td className={tdClass}>{label(r)}</td>
                      <td className={`${tdClass} text-right font-bold`}>{formatRs(r.total_cost)}</td>
                      <td className={`${tdClass} text-right text-gray-500 dark:text-slate-400`}>{formatRs(r.total_retail)}</td>
                    </tr>
                  ))}
                  {!rows.length && (
                    <tr><td className="px-3 py-4 text-sm text-gray-500 dark:text-slate-400">Nothing this month.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}

      {tab === "categories" && (
        <div className="space-y-4">
          <div className={cardClass}>
            <div className="mb-3 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-black text-gray-900 dark:text-slate-100">Your categories</h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Make categories as you want — each one maps to an accounting treatment.
                </p>
              </div>
              <button type="button" className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-emerald-600 text-xs font-black text-white"
                onClick={() => setCatForm({ name: "", accounting_treatment: "drawings", description: "", is_active: true, sort_order: categories.length + 1 })}>
                <PlusIcon className="w-4 h-4" /> Add Category
              </button>
            </div>
            <TabLoadState plain state={tabState.categories} what="categories" onRetry={loadCategories} />
            <TabErrorBanner state={tabState.categories} onRetry={loadCategories} />
            {tabState.categories.loaded && (
            <table className="index-table w-full">
              <thead><tr className="border-b border-gray-200 dark:border-slate-700">
                <th className={thClass}>Name</th><th className={thClass}>Accounting</th>
                <th className={thClass}>Issues</th><th className={thClass}>Active</th><th className={thClass} />
              </tr></thead>
              <tbody>
                {categories.map((cat) => (
                  <tr key={cat.id} className="border-b border-gray-100 dark:border-slate-800">
                    <td className={`${tdClass} font-bold`}>
                      {cat.name}
                      {cat.description && <span className="block text-[11px] font-normal text-gray-500 dark:text-slate-400">{cat.description}</span>}
                    </td>
                    <td className={tdClass}>{cat.treatment_label}</td>
                    <td className={tdClass}>{cat.issues_count}</td>
                    <td className={tdClass}>{cat.is_active ? "Yes" : "No"}</td>
                    <td className={tdClass}>
                      <div className="flex justify-end gap-1">
                        <button type="button" className={btnGhost} aria-label={`Edit ${cat.name}`}
                          onClick={() => setCatForm({ ...cat })}>
                          <EditIcon className="w-4 h-4" />
                        </button>
                        <button type="button" className={btnGhost} aria-label={`Delete ${cat.name}`}
                          onClick={() => deleteCategory(cat)}>
                          <DeleteIcon className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {tabState.categories.loaded && !categories.length && (
                  <tr><td colSpan={5} className="px-3 py-8 text-center text-sm text-gray-500 dark:text-slate-400">
                    No categories yet. Use Add Category to make your first one.
                  </td></tr>
                )}
              </tbody>
            </table>
            )}
          </div>

          {catForm && (
            <div className={cardClass}>
              <h3 className="mb-3 text-sm font-black text-gray-900 dark:text-slate-100">
                {catForm.id ? "Edit category" : "New category"}
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-xs font-bold text-gray-700 dark:text-slate-200">Name *</span>
                  <input className={`${inputClass} mt-1 w-full`} value={catForm.name}
                    onChange={(e) => setCatForm((s) => ({ ...s, name: e.target.value }))}
                    placeholder="e.g. Brother Home, Zakat Goods, Staff Tea" />
                </label>
                <label className="block">
                  <span className="text-xs font-bold text-gray-700 dark:text-slate-200">Accounting treatment</span>
                  <select className={`${inputClass} mt-1 w-full`} value={catForm.accounting_treatment}
                    onChange={(e) => setCatForm((s) => ({ ...s, accounting_treatment: e.target.value }))}>
                    {Object.entries(TREATMENT_LABELS).map(([key, label]) => (
                      <option key={key} value={key}>{label}</option>
                    ))}
                  </select>
                </label>
                <label className="block sm:col-span-2">
                  <span className="text-xs font-bold text-gray-700 dark:text-slate-200">Description</span>
                  <input className={`${inputClass} mt-1 w-full`} value={catForm.description || ""}
                    onChange={(e) => setCatForm((s) => ({ ...s, description: e.target.value }))} />
                </label>
                <label className="flex items-center gap-2 text-sm font-bold text-gray-800 dark:text-slate-100">
                  <input type="checkbox" checked={Boolean(catForm.is_active)}
                    onChange={(e) => setCatForm((s) => ({ ...s, is_active: e.target.checked }))} />
                  Active
                </label>
              </div>
              <div className="mt-4 flex gap-2">
                <button type="button" disabled={busy} onClick={saveCategory}
                  className="px-4 py-2 rounded-xl bg-emerald-600 text-sm font-black text-white disabled:opacity-50">
                  Save Category
                </button>
                <button type="button" onClick={() => setCatForm(null)} className={btnGhost}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "migration" && (
        <div className="space-y-4">
          <div className={cardClass}>
            <h3 className="text-sm font-black text-gray-900 dark:text-slate-100">Old “home” customer bills</h3>
            <p className="mt-1 text-xs leading-snug text-gray-600 dark:text-slate-300">
              Preview first. Convert turns each fake credit sale into a Home Use
              issue at cost, reverses the sale (sales, profit and receivable
              corrected), and archives the home customer so no new bills go there.
              Stock does not move — it already left the shelf.
            </p>
            <button type="button" className={`${btnGhost} mt-3`} onClick={loadMigration} disabled={tabState.migration.loading}>
              <ArrowPathIcon className="w-4 h-4" /> {tabState.migration.loading ? "Loading…" : "Refresh"}
            </button>
          </div>
          <TabLoadState state={tabState.migration} what="the migration preview" onRetry={loadMigration} />
          <TabErrorBanner state={tabState.migration} onRetry={loadMigration} />
          {tabState.migration.loaded && (migration || []).map((entry) => (
            <div key={entry.customer.id} className={cardClass}>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="font-black text-gray-900 dark:text-slate-100">{entry.customer.name}</p>
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    {entry.invoice_count} bill(s) · billed {formatRs(entry.total_billed)} ·
                    outstanding {formatRs(entry.total_outstanding)} · at cost {formatRs(entry.total_cost)}
                  </p>
                </div>
                <button type="button" disabled={busy || !entry.invoice_count}
                  onClick={() => convertMigration(entry.customer.id)}
                  className="px-4 py-2 rounded-xl bg-emerald-600 text-sm font-black text-white disabled:opacity-50">
                  Convert to Home Use
                </button>
              </div>
              <table className="index-table w-full">
                <tbody>
                  {entry.invoices.map((inv) => (
                    <tr key={inv.id} className="border-b border-gray-100 dark:border-slate-800">
                      <td className={`${tdClass} font-bold`}>{inv.posted_number}</td>
                      <td className={tdClass}>{inv.date}</td>
                      <td className={tdClass}>{inv.items_count} item(s)</td>
                      <td className={`${tdClass} text-right`}>{formatRs(inv.total)}</td>
                      <td className={`${tdClass} text-right font-bold`}>cost {formatRs(inv.cost_total)}</td>
                    </tr>
                  ))}
                  {!entry.invoices.length && (
                    <tr><td className="px-3 py-4 text-sm text-gray-500 dark:text-slate-400">
                      Nothing left to convert for this customer.
                    </td></tr>
                  )}
                </tbody>
              </table>
            </div>
          ))}
          {tabState.migration.loaded && migration && !migration.length && (
            <div className={cardClass}>
              <p className="text-sm text-gray-600 dark:text-slate-300">
                No customer named “home” (or similar) found. Nothing to migrate.
              </p>
            </div>
          )}
        </div>
      )}

      <HomeUseQuickIssue
        open={quickOpen}
        onClose={() => setQuickOpen(false)}
        onSaved={() => { loadIssues(); }}
      />
    </div>
  );
}

// Distribution Module 5 (2026-12-27, Malik-approved design):
// licence add-on card (Settings → License), expiry warnings,
// 30-day start-empty trial (customer's OWN data only — never ship
// sample data), setup wizard (skip / save-later / resume), Start
// Empty screen, Help & Training EN/Urdu (RTL), go-live checklist.
// Graphite Signal, Tabler icons, layman words. No price is ever
// shown or hardcoded; WhatsApp request number/message are blank
// configurable settings.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconKey as KeyIcon,
  IconBrandWhatsapp as WhatsAppIcon,
  IconCircleCheck as CheckIcon,
  IconAlertTriangle as AlertIcon,
  IconClock as ClockIcon,
  IconDownload as DownloadIcon,
  IconUpload as UploadIcon,
  IconPlus as PlusIcon,
  IconSearch as SearchIcon,
  IconLanguage as LanguageIcon,
  IconBook as BookIcon,
  IconListCheck as ChecklistIcon,
  IconPlayerPlay as PlayIcon,
  IconArrowRight as ArrowRightIcon,
  IconArrowLeft as ArrowLeftIcon,
  IconDeviceFloppy as SaveIcon,
  IconTruck as TruckIcon,
} from "@tabler/icons-react";
import {
  ADDON_STATUS_LABELS, normalizeAddonStatus, expiryWarningText,
  trialDayText, filterHelpTopics, isUrdu, nextWizardStep,
} from "@/utils/module5.js";

const API = "/api/distribution/module5";
const btn = "products-action";
const btnPrimary = "products-action !bg-[#0e7490] !text-white !border-[#0e7490] font-semibold";
const card = "rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4";
const errMsg = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

function useModule5Status() {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    try {
      const { data } = await axios.get(`${API}/status`);
      setStatus(data);
    } catch { /* card simply stays quiet */ }
    setLoading(false);
  }, []);
  useEffect(() => { reload(); }, [reload]);
  return { status, loading, reload };
}

function StatusChip({ status }) {
  const s = normalizeAddonStatus(status);
  const good = ["active", "grandfathered", "trial"].includes(s);
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ${
      good ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200"
        : s === "not_included" ? "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
          : "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200"}`}>
      {ADDON_STATUS_LABELS[s]}
    </span>
  );
}

// ---- Add-on card for Settings → License ----
export function DistributionAddonCard({ onChanged } = {}) {
  const { status, loading, reload } = useModule5Status();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  if (loading) return <div className={card}><p className="text-sm">Loading Distribution add-on…</p></div>;
  if (!status) return null;
  const s = normalizeAddonStatus(status.status);
  // Design: 30-day warning is dashboard-only quiet; License page
  // warns clearly at 7 and 1 days (grace/read-only always).
  const warning = (status.warning_level && status.warning_level > 7
    && !['grace', 'read_only'].includes(s)) ? null
    : expiryWarningText({
      status: s, daysLeft: status.days_left, warningLevel: status.warning_level,
    });
  const expiry = status.expires_at
    ? new Date(status.expires_at).toLocaleDateString("en-GB",
      { day: "numeric", month: "short", year: "numeric" }) : null;

  const startTrial = async () => {
    setBusy(true);
    try {
      await axios.post(`${API}/trial/start`, { business_mode: "both" });
      toast.success("Trial started — no sample data, your own data only.");
      await reload(); onChanged?.();
      window.dispatchEvent(new Event("settingsChanged"));
    } catch (e) { toast.error(errMsg(e, "Could not start trial")); }
    setBusy(false);
  };
  const activate = async () => {
    if (!key.trim()) { toast.error("Paste your licence key first."); return; }
    setBusy(true);
    try {
      await axios.post("/api/license/activate", { license_key: key.trim() });
      toast.success("Licence key accepted — same install, same data.");
      setKey("");
      await reload(); onChanged?.();
      window.dispatchEvent(new Event("settingsChanged"));
    } catch (e) {
      toast.error(errMsg(e, "This key was not accepted. Your current licence is unchanged."));
    }
    setBusy(false);
  };

  return (
    <div className={`${card} mt-4`} data-testid="distribution-addon-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-base font-bold">
            <TruckIcon className="w-5 h-5" /> Distribution Add-on
          </h3>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Towns &amp; salesmen · Company claims · Recovery · Gatepass / supply ·
            Schemes &amp; rates · Group-by reports · Principal Excel pack
          </p>
        </div>
        <StatusChip status={s} />
      </div>

      {warning && (
        <p className="mt-3 flex items-center gap-2 rounded-md bg-amber-50 dark:bg-amber-950 px-3 py-2 text-sm font-medium text-amber-900 dark:text-amber-200">
          <AlertIcon className="w-4 h-4 shrink-0" /> {warning}
        </p>
      )}
      <p className="mt-3 text-sm">{status.message}</p>
      {s === "trial" && (
        <p className="mt-1 flex items-center gap-2 text-sm font-semibold">
          <ClockIcon className="w-4 h-4" /> {trialDayText(status.trial)}
          {expiry ? ` · ends ${expiry}` : ""} · Buying keeps this same data.
        </p>
      )}

      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-slate-900 text-white dark:bg-slate-800 text-left">
              <th className="px-3 py-2">Included with add-on</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Detail</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-slate-100 dark:border-slate-800">
              <td className="px-3 py-2 font-medium">Business Mode: Distribution / Retail + Distribution</td>
              <td className="px-3 py-2">{status.entitled ? "On" : "Off"}</td>
              <td className="px-3 py-2">Retail counter already in base Karobar — never blocked</td>
            </tr>
            <tr className="border-b border-slate-100 dark:border-slate-800">
              <td className="px-3 py-2 font-medium">Booker app logins</td>
              <td className="px-3 py-2">{status.bookers_included || 0} included</td>
              <td className="px-3 py-2">Extra bookers by licence key</td>
            </tr>
            <tr className="border-b border-slate-100 dark:border-slate-800">
              <td className="px-3 py-2 font-medium">Terminals (seats)</td>
              <td className="px-3 py-2">{status.seats ? `${status.seats} seats` : "Shared seats"}</td>
              <td className="px-3 py-2">Uses your licence seats — no separate distribution seats</td>
            </tr>
            <tr>
              <td className="px-3 py-2 font-medium">Add-on expiry</td>
              <td className="px-3 py-2">{expiry || "—"}</td>
              <td className="px-3 py-2">Same date as base licence — one renewal, one date to remember</td>
            </tr>
          </tbody>
        </table>
      </div>

      <p className="mt-3 rounded-md border-l-4 border-[#0e7490] bg-slate-50 dark:bg-slate-800 px-3 py-2 text-sm">
        One Karobar, one installer, one licence. Upgrading never moves your data
        and never reinstalls the software. Keep a fresh backup before entering a new key.
      </p>

      <div className="mt-4 flex flex-wrap items-end gap-2">
        <div className="min-w-64 flex-1">
          <label className="mb-1 block text-sm font-medium" htmlFor="addon-licence-key">
            Enter licence key (upgrade / renew on this same shop)
          </label>
          <input id="addon-licence-key" className="g-input w-full py-2 text-sm"
            value={key} onChange={(e) => setKey(e.target.value)}
            placeholder="KRBL.…" autoComplete="off" />
        </div>
        <button type="button" className={btnPrimary} disabled={busy} onClick={activate}>
          <KeyIcon className="w-4 h-4" /> Activate key
        </button>
        {s === "not_included" && !status.trial?.used && (
          <button type="button" className={btn} disabled={busy} onClick={startTrial}>
            <PlayIcon className="w-4 h-4" /> Start 30-day free trial — your own data
          </button>
        )}
        {status.whatsapp_request_link && (
          <a className={btn} href={status.whatsapp_request_link} target="_blank" rel="noreferrer">
            <WhatsAppIcon className="w-4 h-4" /> Request on WhatsApp
          </a>
        )}
        <Link className={btn} to="/distribution/help">Help &amp; Training</Link>
      </div>
      {s === "not_included" && (
        <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
          Trial starts with no sample data — only the Walk-In counter
          default exists. You enter or import your own towns, salesmen,
          companies, customers, products and opening balances.
          Nothing fake to delete. Price is confirmed on WhatsApp, never charged here.
        </p>
      )}
    </div>
  );
}

// ---- Dashboard expiry / trial banner (quiet, never blocks billing) ----
export function DistributionAddonBanner() {
  const { status } = useModule5Status();
  if (!status) return null;
  const s = normalizeAddonStatus(status.status);
  const warning = expiryWarningText({
    status: s, daysLeft: status.days_left, warningLevel: status.warning_level,
  });
  if (s === "trial") {
    return (
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#0e7490] px-4 py-2 text-sm font-semibold text-white">
        <span>TRIAL — YOUR OWN DATA ONLY · No sample data pre-loaded · {trialDayText(status.trial)} · Buying keeps this same data</span>
        <Link className="underline" to="/distribution/start-empty">Start Empty checklist</Link>
      </div>
    );
  }
  if (!warning || s === "not_included") return null;
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950 px-4 py-2 text-sm font-medium text-amber-900 dark:text-amber-200">
      <span className="flex items-center gap-2"><AlertIcon className="w-4 h-4" /> {warning}</span>
      <Link className="font-semibold underline" to="/settings?tab=license">Settings → License</Link>
    </div>
  );
}

// ---- Start Empty ----
export function StartEmptyPage() {
  const { status, loading } = useModule5Status();
  const [setup, setSetup] = useState(null);
  useEffect(() => {
    axios.get(`${API}/setup`).then(({ data }) => setSetup(data)).catch(() => {});
  }, []);
  if (loading) return <p className="p-4 text-sm">Loading…</p>;
  const counts = status?.counts || setup?.counts || {};
  const progress = setup?.progress || status?.setup_progress || { done: 0, of: 6 };
  const emptyCards = [
    { title: "Products", count: counts.products, add: "/products", label: "Add Product",
      text: (counts.products ?? 0) > 0
        ? `${counts.products} product(s) entered by you. Add more, or import your own list.`
        : "No products yet. Nothing was pre-loaded for you to delete. Add your first product, or import your own list." },
    { title: "Companies", count: counts.companies, add: "/distribution/companies?new=1", label: "Add Company",
      text: (counts.companies ?? 0) > 0
        ? `${counts.companies} compan${counts.companies === 1 ? "y" : "ies"} entered by you. Claims and schemes attach to them.`
        : "No companies yet. Add the principals you actually buy from; claims and schemes attach to them." },
    { title: "Claims", count: counts.claims, add: "/distribution/help?topic=claims", label: "How Claims Work",
      text: (counts.claims ?? 0) > 0
        ? `${counts.claims} claim(s) from your own stock. Nothing was invented for you.`
        : "No claims yet — and no invented ones. Your first claim starts from your own near-expiry stock." },
  ];
  return (
    <div className="mx-auto max-w-6xl p-4">
      {status?.status === "trial" && (
        <div className="mb-4 rounded-lg bg-[#0e7490] px-4 py-2 text-center text-sm font-bold text-white">
          TRIAL — YOUR OWN DATA ONLY · No sample data pre-loaded · {trialDayText(status.trial)} · Buying keeps this same data
        </div>
      )}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Start Empty — Your Data Only</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Your real shop. Everything here is data you entered or imported — Karobar
            loaded no sample data for you (only the Walk-In counter default exists).
          </p>
        </div>
        <div className="flex gap-2">
          <Link className={btn} to="/settings?tab=backup"><UploadIcon className="w-4 h-4" /> Import My Data (Excel / Old Software)</Link>
          <Link className={btnPrimary} to="/distribution/setup"><ChecklistIcon className="w-4 h-4" /> Setup Checklist</Link>
        </div>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className={card}><p className="text-xs text-slate-500">Setup progress</p>
          <p className="text-2xl font-bold">{progress.done} of {progress.of}</p></div>
        <div className={card}><p className="text-xs text-slate-500">Your towns</p>
          <p className="text-2xl font-bold">{counts.towns ?? 0}</p>
          <p className="text-xs text-emerald-700 dark:text-emerald-300">Entered by you</p></div>
        <div className={card}><p className="text-xs text-slate-500">Your customers</p>
          <p className="text-2xl font-bold">{counts.customers ?? 0}</p>
          <p className="text-xs text-emerald-700 dark:text-emerald-300">Entered / imported by you</p></div>
        <div className={card}><p className="text-xs text-slate-500">Pre-loaded sample data</p>
          <p className="text-2xl font-bold">None</p>
          <p className="text-xs text-emerald-700 dark:text-emerald-300">Never shipped — by design</p></div>
      </div>

      <div className={`${card} mt-4`}>
        <h2 className="font-bold">Setup checklist</h2>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          The wizard guides entry of your own data. Skip a step, finish it later — entries save as you go.
        </p>
        <ul className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">
          {(setup?.steps || []).map((step) => (
            <li key={step.id} className="flex items-center justify-between gap-3 py-3">
              <span className="flex items-center gap-3">
                {step.status === "done"
                  ? <CheckIcon className="w-5 h-5 text-emerald-600" />
                  : <span className="inline-block h-5 w-5 rounded border border-slate-300 dark:border-slate-600" />}
                <span><span className="font-medium">{step.title}</span>
                  <span className="block text-xs text-slate-500 dark:text-slate-400">{step.help}</span></span>
              </span>
              <span className="text-xs font-semibold uppercase">{step.status}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="mt-4 grid gap-3 md:grid-cols-3">
        {emptyCards.map((c) => (
          <div key={c.title} className={card}>
            <h3 className="font-bold">{c.title} — {(c.count ?? 0) === 0 ? "empty" : c.count}</h3>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{c.text}</p>
            <Link className={`${btnPrimary} mt-3`} to={c.add}><PlusIcon className="w-4 h-4" /> {c.label}</Link>
          </div>
        ))}
      </div>

      <div className={`${card} mt-4`}>
        <h2 className="font-bold">Trial rules — your data</h2>
        <table className="mt-2 w-full text-sm">
          <tbody>
            {[
              ["No sample data pre-loaded, ever", "No sample data in the product, installer or trial — only the necessary Walk-In counter default. Empty lists, Add buttons, wizard guidance, import of your own data."],
              ["Trial expiry = read-only + export", "After day 30 you can still view, print and export everything you entered. Nothing is deleted or held hostage."],
              ["Buying keeps the same data", "Licence key switches the same shop to paid. No reset, no copying, no re-entry."],
              ["No reset button", "There is no sample data to reset to — your entries are real working data from day one."],
            ].map(([rule, meaning]) => (
              <tr key={rule} className="border-b border-slate-100 dark:border-slate-800">
                <td className="py-2 pr-4 font-medium">{rule}</td><td className="py-2">{meaning}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <a className={`${btn} mt-3`} href={`${API}/export`}>
          <DownloadIcon className="w-4 h-4" /> Export my data
        </a>
      </div>
    </div>
  );
}

// ---- Setup wizard (6 steps, skip / save-later / resume) ----
const STEP_LINKS = {
  business_mode: ["/settings?tab=business-mode", "Choose Business Mode"],
  towns_salesmen: ["/distribution/towns?new=1", "Add Town / Salesman"],
  companies: ["/distribution/companies?new=1", "Add Company"],
  customer_types: ["/customers", "Add / Import Customers"],
  opening_balances: ["/customers", "Enter Opening Balances"],
  done: ["/distribution/go-live", "Go-Live Checklist"],
};

export function SetupWizardPage() {
  const [data, setData] = useState(null);
  const [stepId, setStepId] = useState(null);
  const load = useCallback(async () => {
    const { data: d } = await axios.get(`${API}/setup`);
    setData(d);
    setStepId((cur) => cur || d.setup.step);
  }, []);
  useEffect(() => { load().catch(() => toast.error("Could not load setup")); }, [load]);
  if (!data) return <p className="p-4 text-sm">Loading setup…</p>;
  const steps = data.steps;
  const step = steps.find((s) => s.id === stepId) || steps[0];
  const idx = steps.findIndex((s) => s.id === step.id);

  const save = async (patch, message) => {
    const setup = {
      step: patch.step ?? step.id,
      completed: patch.completed ?? data.setup.completed,
      skipped: patch.skipped ?? data.setup.skipped,
    };
    const { data: d } = await axios.post(`${API}/setup`, setup);
    setData(d);
    if (patch.step) setStepId(patch.step);
    if (message) toast.success(message);
  };
  const mark = async (kind) => {
    const completed = kind === "done"
      ? [...new Set([...data.setup.completed, step.id])]
      : data.setup.completed.filter((x) => x !== step.id);
    const skipped = kind === "skip"
      ? [...new Set([...data.setup.skipped, step.id])]
      : data.setup.skipped.filter((x) => x !== step.id);
    await save({ completed, skipped, step: nextWizardStep(step.id, 1) },
      kind === "done" ? "Step saved." : "Skipped — finish it later any time.");
  };

  return (
    <div className="mx-auto max-w-4xl p-4">
      <h1 className="text-2xl font-bold">Distribution Setup Wizard</h1>
      <p className="text-sm text-slate-500 dark:text-slate-400">
        6 steps, about 20 minutes. Every step can be skipped and finished later.
        You enter your own data — nothing is pre-loaded. Progress: {data.progress.done} of {data.progress.of} done.
      </p>
      <ol className="mt-4 flex flex-wrap gap-2">
        {steps.map((s, i) => (
          <li key={s.id}>
            <button type="button" onClick={() => setStepId(s.id)}
              className={`${btn} ${s.id === step.id ? "!bg-[#0e7490] !text-white !border-[#0e7490]" : ""}`}>
              {i + 1}. {s.title}{s.status === "done" ? " ✓" : s.status === "skipped" ? " (skipped)" : ""}
            </button>
          </li>
        ))}
      </ol>
      <div className={`${card} mt-4`}>
        <p className="text-xs font-semibold uppercase text-slate-500">Step {idx + 1} of {steps.length}</p>
        <h2 className="mt-1 text-xl font-bold">{step.title}</h2>
        <p className="mt-2 text-sm">{step.help}</p>
        <p className="mt-2 text-sm" dir="rtl" lang="ur">{step.help_ur}</p>
        <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
          Your data so far: {data.counts.towns} towns · {data.counts.salesmen} salesmen ·{" "}
          {data.counts.companies} companies · {data.counts.customers} customers ·{" "}
          {data.counts.products} products. Pre-loaded sample data: none (Walk-In counter default only).
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Link className={btnPrimary} to={STEP_LINKS[step.id][0]}>{STEP_LINKS[step.id][1]}</Link>
          <button type="button" className={btn} onClick={() => mark("done")}>
            <CheckIcon className="w-4 h-4" /> Done — next step
          </button>
          <button type="button" className={btn} onClick={() => mark("skip")}>Skip this step</button>
          <button type="button" className={btn}
            onClick={() => save({ step: step.id }, "Saved. Resume here any time.")}>
            <SaveIcon className="w-4 h-4" /> Save &amp; finish later
          </button>
          {idx > 0 && (
            <button type="button" className={btn} onClick={() => setStepId(nextWizardStep(step.id, -1))}>
              <ArrowLeftIcon className="w-4 h-4" /> Back
            </button>
          )}
          {idx < steps.length - 1 && (
            <button type="button" className={btn} onClick={() => setStepId(nextWizardStep(step.id, 1))}>
              Next <ArrowRightIcon className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---- Help & Training (EN / Urdu RTL) ----
export function HelpTrainingPage() {
  const [params] = useSearchParams();
  const [lang, setLang] = useState("english");
  const [query, setQuery] = useState("");
  const [topics, setTopics] = useState([]);
  const [openId, setOpenId] = useState(params.get("topic") || null);
  useEffect(() => {
    axios.get(`${API}/help`).then(({ data }) => {
      setTopics(data.topics || []);
      if (data.help_language) setLang(data.help_language);
    }).catch(() => toast.error("Could not load help"));
  }, []);
  const shown = useMemo(() => filterHelpTopics(topics, query), [topics, query]);
  const urdu = isUrdu(lang);
  const open = topics.find((t) => t.id === openId);

  return (
    <div className="mx-auto max-w-6xl p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold">
            <BookIcon className="w-6 h-6" /> Help &amp; Training
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Layman English and Urdu. Every topic: short steps, one common mistake.
          </p>
        </div>
        <div className="flex gap-2" role="group" aria-label="Help language">
          <button type="button" className={!urdu ? btnPrimary : btn} onClick={() => setLang("english")}>
            <LanguageIcon className="w-4 h-4" /> English
          </button>
          <button type="button" className={urdu ? btnPrimary : btn} onClick={() => setLang("urdu")} lang="ur">
            اردو
          </button>
          <Link className={btn} to="/distribution/go-live">
            <ChecklistIcon className="w-4 h-4" /> Go-Live Checklist
          </Link>
        </div>
      </div>

      <p className="mt-4 rounded-md border-l-4 border-[#0e7490] bg-slate-50 dark:bg-slate-800 px-3 py-2 text-sm">
        Support first question: <strong>“Is the Distribution add-on on your licence?”</strong>{" "}
        — Settings → License shows it in one line.
      </p>

      <div className="relative mt-4">
        <SearchIcon className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
        <input className="g-input w-full py-2 pl-9 text-sm" value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder='Search help… e.g. "claim", "recovery sheet", "گیٹ پاس"'
          aria-label="Search help in English or Urdu" />
      </div>

      {open ? (
        <article className={`${card} mt-4`} dir={urdu ? "rtl" : "ltr"} lang={urdu ? "ur" : "en"}>
          <button type="button" className={btn} onClick={() => setOpenId(null)}>
            {urdu ? "تمام موضوعات" : "All topics"}
          </button>
          <h2 className="mt-3 text-xl font-bold">{urdu ? open.title_ur : open.title}</h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {urdu ? open.summary_ur : open.summary}
          </p>
          <ol className="mt-3 list-decimal space-y-2 ps-6 text-sm">
            {(urdu ? open.steps_ur : open.steps).map((step) => <li key={step}>{step}</li>)}
          </ol>
          <p className="mt-4 rounded-md bg-amber-50 dark:bg-amber-950 px-3 py-2 text-sm">
            <strong>{urdu ? "عام غلطی: " : "Common mistake: "}</strong>
            {urdu ? open.mistake_ur : open.mistake}
          </p>
          <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
            {open.video
              ? <a className="underline" href={open.video}>Watch video</a>
              : (urdu ? "ویڈیو جلد آ رہی ہے — اپنے اصل ڈیٹا کے ساتھ ساتھ چلیں۔"
                : "Video coming soon — follow along entering your own data.")}
          </p>
        </article>
      ) : (
        <div className="mt-4 grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {shown.map((topic) => (
            <button key={topic.id} type="button" onClick={() => setOpenId(topic.id)}
              className={`${card} text-left hover:border-[#0e7490]`}
              dir={urdu ? "rtl" : "ltr"} lang={urdu ? "ur" : "en"}>
              <h2 className="font-bold">{urdu ? topic.title_ur : topic.title}</h2>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                {urdu ? topic.summary_ur : topic.summary}
              </p>
              <p className="mt-3 flex flex-wrap gap-2 text-xs">
                <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">{topic.category}</span>
                <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">EN + اردو</span>
                <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">{topic.minutes} min read</span>
              </p>
            </button>
          ))}
          {shown.length === 0 && (
            <p className="text-sm">No help topic matches. Try “claim” or “کلیم”.</p>
          )}
        </div>
      )}
    </div>
  );
}

// ---- Go-live checklist ----
export function GoLivePage() {
  const [data, setData] = useState(null);
  useEffect(() => {
    axios.get(`${API}/go-live`).then(({ data: d }) => setData(d))
      .catch(() => toast.error("Could not load checklist"));
  }, []);
  if (!data) return <p className="p-4 text-sm">Loading checklist…</p>;
  return (
    <div className="mx-auto max-w-4xl p-4">
      <h1 className="flex items-center gap-2 text-2xl font-bold">
        <ChecklistIcon className="w-6 h-6" /> Go-Live Checklist
      </h1>
      <p className="text-sm text-slate-500 dark:text-slate-400">
        {data.done} of {data.of} done from your own data. Opening balances must
        match your old software prints before cutover.
      </p>
      <div className={`${card} mt-4`}>
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {data.items.map((item) => (
            <li key={item.id} className="flex items-center justify-between gap-3 py-3">
              <span className="flex items-center gap-3">
                {item.status === "done"
                  ? <CheckIcon className="w-5 h-5 text-emerald-600" />
                  : item.status === "todo"
                    ? <AlertIcon className="w-5 h-5 text-red-500" />
                    : <ClockIcon className="w-5 h-5 text-amber-500" />}
                <span>
                  <span className="font-medium">{item.label}</span>
                  <span className="block text-xs text-slate-500 dark:text-slate-400" dir="rtl" lang="ur">
                    {item.label_ur}
                  </span>
                </span>
              </span>
              <span className="text-xs font-semibold uppercase">{item.status}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="mt-4 flex gap-2">
        <Link className={btnPrimary} to="/distribution/setup">Setup Wizard</Link>
        <Link className={btn} to="/distribution/start-empty">Start Empty</Link>
        <Link className={btn} to="/distribution/help">Help &amp; Training</Link>
      </div>
    </div>
  );
}

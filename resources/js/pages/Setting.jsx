import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import DraftRecoveryBanner from "@/components/DraftRecoveryBanner.jsx";
import { useEffect, useRef, useState, useMemo, lazy, Suspense } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { isAltOrCtrlKey } from "@/utils/shortcutRegistry.js";
import { usePermissions } from "@/api/usePermissions.js";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { useTheme } from "@/context/ThemeContext.jsx";
import PageSkeleton from "@/components/PageSkeleton.jsx";
import useRovingTabs from "@/hooks/useRovingTabs.js";
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
import {
  defaultSettingsForm,
  mapSettingsResponse,
  buildSettingsFormData,
} from "@/components/settings/settingsForm.js";
import {
  settingsTabs,
  buildSettingsSearchIndex,
  searchSettings,
  OLD_SETTINGS_HASHES,
} from "@/components/settings/settingsCatalog.js";
import {
  IconDownload as ArrowDownOnSquareIcon, IconSettings as CogIcon,
  IconPrinter as PrinterIcon, IconFileText as DocumentTextIcon,
  IconMenu2 as Bars3Icon, IconShoppingCart as ShoppingCartIcon,
  IconKey as KeyIcon, IconBook as BookOpenIcon,
  IconSearch as MagnifyingGlassIcon, IconBuildingStore as StoreIcon,
  IconTruckDelivery as TruckIcon, IconPill as PillIcon,
  IconBrandWhatsapp as WhatsAppIcon, IconMapPin as MapPinIcon,
  IconCalculator as CalculatorIcon, IconMail as MailIcon, IconArrowsExchange as ExchangeIcon,
  IconSparkles as SparklesIcon, IconServer as ServerIcon, IconDeviceMobile as DeviceMobileIcon,
} from "@tabler/icons-react";

// One comprehensive Settings page (Malik, 2026-12-27): every module
// setting is back here, in top tabs as before, with a search bar that
// finds any setting. Module pages keep operations + a gear button
// deep-linking to their tab (/settings?tab=whatsapp). Old #hash links
// and old module-tab URLs land on the right tab. Zero behaviour
// change: same components, keys, defaults, save APIs and permissions
// — each tab's Save posts only that tab's fields (settingsCatalog.js
// is the field-by-field map; components with their own save, like
// WhatsApp and Backup schedule, keep it and are excluded from the
// page Save so nothing stale can clobber them).
// Distribution Module 1 (paid add-on): Business Mode tab beside
// Business Profile; distribution licence/customer-type settings in
// Sales. Without the add-on only the Business Mode tab explains it
// plainly — no locked teasers anywhere else.
const INCLUDE_CITY_CUSTOMER_APP = true; // city-pharmacy branch only

const GeneralSetting = lazy(() => import("@/components/settings/GeneralSetting.jsx"));
const SaleSystemSetting = lazy(() => import("@/components/settings/SaleSystemSetting.jsx"));
const BusinessModeSetting = lazy(() => import("@/components/settings/BusinessModeSetting.jsx"));
const DistributionLicenceSetting = lazy(() => import("@/components/settings/DistributionLicenceSetting.jsx"));
const LoyaltySetting = lazy(() => import("@/components/settings/LoyaltySetting.jsx"));
const InsuranceSetting = lazy(() => import("@/components/settings/InsuranceSetting.jsx"));
const HomeUseSetting = lazy(() => import("@/components/settings/HomeUseSetting.jsx"));
const PrinterSetting = lazy(() => import("@/components/settings/PrinterSetting.jsx"));
const DocumentSharingSetting = lazy(() => import("@/components/settings/DocumentSharingSetting.jsx"));
const PurchaseTaxFieldsSetting = lazy(() => import("@/components/settings/PurchaseTaxFieldsSetting.jsx"));
const PurchaseOcrSetting = lazy(() => import("@/components/settings/PurchaseOcrSetting.jsx"));
const PhoneUploadSetting = lazy(() => import("@/components/settings/PhoneUploadSetting.jsx"));
const DistributionModule2Setting = lazy(() => import("@/components/settings/DistributionModule2Setting.jsx"));
const DistributionCompanyLedgerSetting = lazy(() => import("@/components/settings/DistributionCompanyLedgerSetting.jsx"));
const DistributionRoutesSetting = lazy(() => import("@/components/settings/DistributionRoutesSetting.jsx"));
const DistributionMedRepSetting = lazy(() => import("@/components/settings/DistributionMedRepSetting.jsx"));
const DistributionModules814Setting = lazy(() => import("@/components/settings/DistributionModules814Setting.jsx"));
const DistributionModule3Setting = lazy(() => import("@/components/settings/DistributionModule3Setting.jsx"));
const DistributionModule4Setting = lazy(() => import("@/components/settings/DistributionModule4Setting.jsx"));
const DistributionModule5Setting = lazy(() => import("@/components/settings/DistributionModule5Setting.jsx"));
const UrduPrintingSetting = lazy(() =>
  import("@/components/settings/DistributionModule4Setting.jsx").then((m) => ({ default: m.UrduPrintingSetting })));
const PharmacyClinicalSetting = lazy(() => import("@/components/settings/PharmacyClinicalSetting.jsx"));
const RefillSetting = lazy(() => import("@/components/settings/RefillSetting.jsx"));
const ImageFinderSetting = lazy(() => import("@/components/settings/ImageFinderSetting.jsx"));
const ExpiryWarningSetting = lazy(() => import("@/components/settings/ExpiryWarningSetting.jsx"));
const WhatsAppSettingsTab = lazy(() => import("@/components/WhatsAppSettingsTab.jsx"));
const TrackingSettings = lazy(() => import("@/pages/FieldForce/TrackingSettings.jsx"));
const AdvanceTaxSetting = lazy(() => import("@/components/settings/AdvanceTaxSetting.jsx"));
const ZakatSetting = lazy(() => import("@/components/settings/ZakatSetting.jsx"));
const FbrSetting = lazy(() => import("@/components/settings/FbrSetting.jsx"));
const SmtpSetting = lazy(() => import("@/components/settings/SmtpSetting.jsx"));
const CubeAiSetting = lazy(() => import("@/components/settings/CubeAiSetting.jsx"));
const OperatorPinSetting = lazy(() => import("@/components/settings/OperatorPinSetting.jsx"));
const ServerDashboard = lazy(() => import("@/pages/ServerDashboard.jsx"));
const BackupScheduleSetting = lazy(() => import("@/components/settings/BackupScheduleSetting.jsx"));
const SqliteImportPage = lazy(() => import("@/pages/SqliteImportPage.jsx"));
const ThemeSetting = lazy(() => import("@/components/settings/ThemeSetting.jsx"));
const LicenseSetting = lazy(() => import("@/components/settings/LicenseSetting.jsx"));
const UserManual = lazy(() => import("@/pages/UserManual.jsx"));
const CustomerAppSetting = lazy(() => import("@/components/settings/CustomerAppSetting.jsx"));
const AboutSetting = lazy(() => import("@/components/settings/AboutSetting.jsx"));

const TAB_ICONS = {
  general: StoreIcon, "business-mode": ExchangeIcon, sales: ShoppingCartIcon, purchases: TruckIcon,
  products: PillIcon, printing: PrinterIcon, whatsapp: WhatsAppIcon, "phone-upload": DeviceMobileIcon, distribution: TruckIcon,
  "customer-app": ShoppingCartIcon, bookers: MapPinIcon, tax: CalculatorIcon,
  smtp: MailIcon, ai: SparklesIcon, security: KeyIcon, backup: ServerIcon,
  navigation: Bars3Icon, license: DocumentTextIcon, "user-manual": BookOpenIcon,
};

// Tabs whose fields the page Save posts. WhatsApp / Backup / Bookers /
// Customer App / License / Help save through their own components.
const PAGE_SAVE_TABS = new Set([
  "general", "business-mode", "distribution", "sales", "purchases", "phone-upload", "products", "printing",
  "tax", "smtp", "ai", "security", "navigation",
]);

const getContrastText = (hexColor) => {
  const hex = String(hexColor || "#2563eb").replace("#", "");
  const lin = (i) => {
    const v = (parseInt(hex.substring(i, i + 2), 16) || 0) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const luminance = 0.2126 * lin(0) + 0.7152 * lin(2) + 0.0722 * lin(4);
  const onWhite = 1.05 / (luminance + 0.05);
  const onDark = (luminance + 0.05) / 0.0559;
  return onWhite >= onDark ? "#ffffff" : "#111827";
};

function resolveRequestedTab(searchParams) {
  const fromQuery = (searchParams.get("tab") || "").toLowerCase();
  if (fromQuery) return OLD_SETTINGS_HASHES[fromQuery] || fromQuery;
  if (typeof window !== "undefined" && window.location.hash) {
    const hash = window.location.hash.replace("#", "").trim().toLowerCase();
    if (hash) return OLD_SETTINGS_HASHES[hash] || hash;
  }
  return "general";
}

export default function Setting() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { tabListProps, tabProps } = useRovingTabs();
  const formArrowRef = useFormArrowNavigation();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const { isDark, theme } = useTheme();
  const { loading: permsLoading, canFor, has, roles } = usePermissions();
  // Business Mode change is Admin-only on the server (setting.update
  // alone is denied); mirror it here so non-admins see it locked.
  const isAdminUser = ["Admin", "admin", "super-admin"].some((r) => roles?.has(r));

  const allTabs = useMemo(
    () => settingsTabs({ includeCity: INCLUDE_CITY_CUSTOMER_APP }), []);
  // Fix A-04: the Distribution settings tab exists only with the
  // add-on (trial / grace / read-only / grandfathered / active all
  // count as entitled). Without it there is no locked teaser — the
  // Business Mode tab explains the add-on plainly. While the sale
  // system context is still loading, keep the tab hidden rather
  // than flashing it at a retail-only shop.
  const saleSystemCtx = useSaleSystem();
  const distributionEntitled = Boolean(saleSystemCtx?.distributionEntitled);
  const visibleTabs = useMemo(() => {
    const entitledTabs = allTabs.filter(
      (t) => t.id !== "distribution" || distributionEntitled);
    if (permsLoading) return entitledTabs;
    return entitledTabs.filter((t) => t.perms.some((p) => has(p)));
  }, [allTabs, permsLoading, has, distributionEntitled]);

  const [activeTab, setActiveTab] = useState(() => resolveRequestedTab(searchParams));
  const [settingsSearch, setSettingsSearch] = useState("");
  const [searchCursor, setSearchCursor] = useState(0);
  const [pendingHighlight, setPendingHighlight] = useState(null);
  const searchInputRef = useRef(null);

  const can = useMemo(
    () => (typeof canFor === "function" ? canFor("setting") : { view: false, update: false }),
    [canFor]
  );

  const selectSettingsTab = (id, el) => {
    setActiveTab(id);
    navigate(`/settings?tab=${id}`, { replace: true });
    el?.scrollIntoView?.({ behavior: "smooth", inline: "center", block: "nearest" });
  };

  // Deep-link / old-hash changes while the page is open.
  useEffect(() => {
    const requested = resolveRequestedTab(searchParams);
    if (requested && requested !== activeTab && allTabs.some((t) => t.id === requested)) {
      setActiveTab(requested);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Old hash on first load: rewrite to the clean ?tab= URL.
  useEffect(() => {
    const hash = window.location.hash.replace("#", "").trim().toLowerCase();
    const tab = OLD_SETTINGS_HASHES[hash];
    if (tab && allTabs.some((t) => t.id === tab)) {
      navigate(`/settings?tab=${tab}`, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const syncFromHash = () => {
      const hash = window.location.hash.replace("#", "").trim().toLowerCase();
      const tab = OLD_SETTINGS_HASHES[hash];
      if (tab && allTabs.some((t) => t.id === tab)) selectSettingsTab(tab);
    };
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTabs]);

  // Permission fallback: a tab the user cannot see never renders.
  useEffect(() => {
    if (permsLoading || !visibleTabs.length) return;
    if (!visibleTabs.some((t) => t.id === activeTab)) {
      setActiveTab(visibleTabs[0].id);
    }
  }, [permsLoading, visibleTabs, activeTab]);

  // ---- Search: every setting, permission-filtered ----
  const searchIndex = useMemo(() => {
    const index = buildSettingsSearchIndex({ includeCity: INCLUDE_CITY_CUSTOMER_APP })
      .filter((e) => e.tab !== "distribution" || distributionEntitled);
    if (permsLoading) return index;
    return index.filter((e) => e.perms.some((p) => has(p)));
  }, [permsLoading, has, distributionEntitled]);
  const searchResults = useMemo(
    () => searchSettings(settingsSearch, searchIndex), [settingsSearch, searchIndex]);
  const shownResults = searchResults.slice(0, 12);

  const openSearchResult = (entry) => {
    if (!entry) return;
    setSettingsSearch("");
    setSearchCursor(0);
    setPendingHighlight(entry);
    selectSettingsTab(entry.tab);
  };

  // Jump to the field: scroll it into view, outline it, focus it.
  useEffect(() => {
    if (!pendingHighlight || pendingHighlight.tab !== activeTab) return;
    let cancelled = false;
    const timers = [150, 500, 1100, 2000].map((ms) => setTimeout(() => {
      if (cancelled) return;
      const root = document.getElementById(`settings-panel-${activeTab}`);
      if (!root) return;
      let el = root.querySelector(`[name="${pendingHighlight.key}"]`)
        || root.querySelector(`#setting-${pendingHighlight.key.replace(/_/g, "-")}`);
      if (!el) {
        const words = pendingHighlight.label.toLowerCase()
          .replace(/\(.*?\)/g, "").split(/[^a-z0-9]+/).filter((w) => w.length > 2);
        const candidates = root.querySelectorAll("label, h2, h3, .settings-block-title");
        el = [...candidates].find((c) => {
          const text = c.textContent.toLowerCase();
          return words.length && words.every((w) => text.includes(w));
        }) || null;
        if (el && el.tagName === "LABEL") {
          el = el.querySelector("input, select, textarea") || el;
        }
      }
      if (!el) return;
      cancelled = true;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      const prevOutline = el.style.outline;
      const prevOffset = el.style.outlineOffset;
      el.style.outline = "3px solid var(--color-brand-primary, #0e7490)";
      el.style.outlineOffset = "3px";
      setTimeout(() => { el.style.outline = prevOutline; el.style.outlineOffset = prevOffset; }, 2600);
      if (["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(el.tagName)) {
        el.focus({ preventScroll: true });
      }
      setPendingHighlight(null);
    }, ms));
    return () => { cancelled = true; timers.forEach(clearTimeout); };
  }, [pendingHighlight, activeTab]);

  const [form, setForm] = useState(defaultSettingsForm);
  const [files, setFiles] = useState([]);
  const [cubeUsageSummary, setCubeUsageSummary] = useState(null);
  const [licenseStatus, setLicenseStatus] = useState(null);
  const [licenseLoading, setLicenseLoading] = useState(false);
  const storeNameRef = useRef(null);
  const phoneRef = useRef(null);
  const addressRef = useRef(null);
  const saveBtnRef = useRef(null);

  const themeColors = useMemo(() => ({
    primary: theme?.primary_color || "#3b82f6",
    primaryHover: theme?.primary_hover || "#2563eb",
    primaryLight: theme?.primary_light || "#dbeafe",
    secondary: theme?.secondary_color || "#8b5cf6",
    secondaryHover: theme?.secondary_hover || "#7c3aed",
    secondaryLight: theme?.secondary_light || "#ede9fe",
    emerald: theme?.success_color || "#10b981",
    emeraldHover: "#059669",
    emeraldLight: "#d1fae5",
  }), [theme]);
  const primaryTextColor = useMemo(
    () => getContrastText(themeColors.primaryHover || themeColors.primary),
    [themeColors.primary, themeColors.primaryHover]);

  const fetchSettings = async () => {
    try {
      setLoading(true);
      const { data } = await axios.get("/api/settings");
      setForm(mapSettingsResponse(data));
      if (data.cube_usage_summary) setCubeUsageSummary(data.cube_usage_summary);
      setFiles(data.logo_url ? [{ source: data.logo_url, options: { type: "remote" } }] : []);
    } catch (err) {
      toast.error(err?.response?.status === 403
        ? "You do not have permission to view settings."
        : "Failed to load settings");
    } finally {
      setLoading(false);
    }
  };

  const fetchLicenseStatus = async () => {
    try {
      setLicenseLoading(true);
      const { data } = await axios.get("/api/license/status");
      setLicenseStatus(data);
    } catch {
      toast.error("Failed to load license status");
      setLicenseStatus({ valid: false, reason: "Unable to fetch status" });
    } finally {
      setLicenseLoading(false);
    }
  };

  useEffect(() => {
    if (permsLoading) return;
    if (!can.view) { setLoading(false); return; }
    fetchSettings();
    fetchLicenseStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading, can.view]);

  const handleChange = (e) => {
    const { name, value } = e.target;
    setForm((s) => ({ ...s, [name]: value }));
  };

  const activeTabMeta = visibleTabs.find((t) => t.id === activeTab) || visibleTabs[0] || allTabs[0];
  const pageSaveFields = PAGE_SAVE_TABS.has(activeTabMeta.id) ? activeTabMeta.fields : null;

  const handleSave = async () => {
    if (!pageSaveFields) return;
    if (!can.update) {
      toast.error("You do not have permission to update settings.");
      return;
    }
    try {
      setSaving(true);
      const fd = buildSettingsFormData(form, pageSaveFields);
      if (activeTabMeta.id === "general") {
        if (files.length > 0 && files[0].file) fd.append("logo", files[0].file);
        else if (form.remove_logo) fd.append("remove_logo", "1");
      }
      const { data } = await axios.post("/api/settings", fd, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      setForm((prev) => ({
        ...prev,
        share_paper_size: data?.share_paper_size || prev.share_paper_size || "a4",
        share_show_logo: data?.share_show_logo !== undefined && data?.share_show_logo !== null
          ? Boolean(data.share_show_logo) : prev.share_show_logo,
        logo_url: data?.logo_url || prev.logo_url || null,
        remove_logo: false,
        note: data?.note ?? prev.note,
        note_en: data?.note_en ?? prev.note_en,
        note_ur: data?.note_ur ?? prev.note_ur,
        whatsapp_message_en: data?.whatsapp_message_en ?? prev.whatsapp_message_en,
        whatsapp_message_ur: data?.whatsapp_message_ur ?? prev.whatsapp_message_ur,
        fbr_bearer_token: "",
        clear_fbr_bearer_token: false,
      }));
      if (data?.cube_usage_summary) setCubeUsageSummary(data.cube_usage_summary);
      toast.success(`${activeTabMeta.label} settings saved successfully`);
      guard.markClean();
      window.dispatchEvent(new CustomEvent("settingsChanged"));
      if (activeTabMeta.id === "general") {
        setFiles(data.logo_url ? [{ source: data.logo_url, options: { type: "remote" } }] : []);
      }
    } catch (error) {
      if (error.response?.status === 422 && error.response.data?.errors) {
        Object.values(error.response.data.errors).forEach((messages) =>
          messages.forEach((msg) => toast.error(msg)));
      } else {
        toast.error(error?.response?.data?.message
          || error?.response?.data?.error || "Failed to save settings");
      }
    } finally {
      setSaving(false);
    }
  };
  const saveRef = useRef(null);
  saveRef.current = handleSave;

  // Alt+S/Ctrl+S saves the tab; Alt+F and Ctrl+F both focus settings
  // search (Malik 2026-12-27; Settings page only, never Ctrl+Alt).
  useEffect(() => {
    const onKey = (e) => {
      if (isAltOrCtrlKey(e, "f")) {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (isAltOrCtrlKey(e, "s")) {
        e.preventDefault();
        saveRef.current?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const guard = useDirtyFormGuard({
    id: "settings",
    label: "Settings",
    value: form,
    setValue: (snap) => { if (snap) setForm((prev) => ({ ...prev, ...snap })); },
    ready: !loading && can.view,
    snapshotFilter: (snap) => {
      const { smtp_password, whatsapp_access_token, cube_groq_api_key, cube_gemini_api_key, ...rest } = snap || {};
      return rest;
    },
  });

  if (permsLoading || (can.view && loading)) return <PageSkeleton />;
  if (!visibleTabs.length) {
    return (
      <div className="settings-page">
        <p className="settings-hint">You do not have permission to view settings.</p>
      </div>
    );
  }

  const disableInputs = !can.update || saving;
  const saveDisabled = !can.update || saving;
  const ActiveSectionIcon = TAB_ICONS[activeTabMeta.id] || CogIcon;
  const groups = [];
  for (const tab of visibleTabs) {
    let g = groups.find((x) => x.groupLabel === tab.group);
    if (!g) { g = { groupLabel: tab.group, items: [] }; groups.push(g); }
    g.items.push(tab);
  }
  const searchQuery = settingsSearch.trim();

  const saveButton = pageSaveFields ? (
    <button
      ref={saveBtnRef}
      type="button"
      onClick={handleSave}
      disabled={saveDisabled}
      className="products-action products-action-primary theme-btn-primary"
      title={can.update ? "Save (Alt+S)" : "You lack update permission"}
      data-settings-save={activeTabMeta.id}
    >
      <ArrowDownOnSquareIcon className="w-4 h-4" />
      <span>{saving ? "Saving…" : can.update ? "Save Settings" : "Save Disabled"}</span>
    </button>
  ) : null;

  return (
    <div className="settings-page">
      <DraftRecoveryBanner guard={guard} />
      <div className="settings-panel">
        <div className="settings-heading">
          <div className="flex items-center gap-3.5 sm:gap-4 min-w-0">
            <div className="settings-identity-icon">
              <CogIcon className="w-6 h-6" />
            </div>
            <div className="min-w-0">
              <h1 className="settings-title">Settings</h1>
              <p className="settings-subtitle">
                <CogIcon className="w-3.5 h-3.5 shrink-0" />
                <span>Every setting in one place. Pick a tab, or search below (Alt+F or Ctrl+F).</span>
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">{saveButton}</div>
        </div>
      </div>

      {/* Search any setting + top tabs (one horizontal bar, as before) */}
      <div className="settings-panel relative z-40" data-settings-top-tabs>
        <div className="relative px-3 pt-3 sm:px-4">
          <label className="relative block max-w-xl">
            <MagnifyingGlassIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="search"
              value={settingsSearch}
              onChange={(e) => { setSettingsSearch(e.target.value); setSearchCursor(0); }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSearchCursor((c) => Math.min(c + 1, shownResults.length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSearchCursor((c) => Math.max(c - 1, 0));
                } else if (e.key === "Enter" && shownResults[searchCursor]) {
                  e.preventDefault();
                  openSearchResult(shownResults[searchCursor]);
                } else if (e.key === "Escape") {
                  setSettingsSearch("");
                  setSearchCursor(0);
                }
              }}
              placeholder="Search any setting… (e.g. printer, tax, WhatsApp, backup, discount)"
              aria-label="Search settings"
              aria-expanded={Boolean(searchQuery)}
              role="combobox"
              aria-controls="settings-search-results"
              data-settings-search
              className="g-input w-full pr-3 py-2 rounded-xl text-sm"
              style={{ paddingLeft: 36 }}
            />
          </label>
          {searchQuery && (
            <div
              id="settings-search-results"
              role="listbox"
              aria-label="Matching settings"
              data-settings-search-results
              className="absolute left-3 sm:left-4 right-3 sm:right-auto z-50 mt-1 w-full max-w-xl overflow-hidden rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg"
            >
              {shownResults.length === 0 ? (
                <p className="px-3 py-2.5 text-sm text-gray-500 dark:text-slate-400" role="status">
                  No settings match “{searchQuery}”
                </p>
              ) : (
                <>
                  {shownResults.map((entry, i) => (
                    <button
                      key={`${entry.tab}:${entry.key}`}
                      type="button"
                      role="option"
                      aria-selected={i === searchCursor}
                      data-settings-search-result={entry.key}
                      onMouseEnter={() => setSearchCursor(i)}
                      onClick={() => openSearchResult(entry)}
                      className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm cursor-pointer ${
                        i === searchCursor
                          ? "bg-[var(--color-brand-primary-soft,#e0f2fe)] text-gray-900 dark:text-slate-100"
                          : "text-gray-700 dark:text-slate-200"
                      }`}
                    >
                      <span className="min-w-0 truncate">{entry.label}</span>
                      <span className="shrink-0 text-xs text-gray-500 dark:text-slate-400">
                        {entry.tabLabel}
                      </span>
                    </button>
                  ))}
                  <p className="px-3 py-1.5 text-[11px] text-gray-500 dark:text-slate-400 border-t border-gray-100 dark:border-slate-700" role="status">
                    {searchResults.length} matching setting{searchResults.length === 1 ? "" : "s"}
                    {searchResults.length > shownResults.length ? ` — showing first ${shownResults.length}, keep typing to narrow` : ""}
                    {" · ↑↓ + Enter to open · Esc to clear"}
                  </p>
                </>
              )}
            </div>
          )}
        </div>
        <div
          className="settings-tabs items-end"
          style={{ flexWrap: "nowrap", overflowX: "auto" }}
          role="tablist"
          aria-orientation="horizontal"
          aria-label="Settings categories"
          {...tabListProps}
        >
          {groups.map((group, groupIndex) => (
            <div
              key={group.groupLabel}
              className={`flex flex-col gap-1 shrink-0 ${
                groupIndex > 0 ? "border-l border-gray-200 dark:border-slate-700/80 pl-3 ml-1" : ""
              }`}
            >
              <div className="px-2 text-[10px] font-bold uppercase tracking-wider text-gray-400 dark:text-slate-500 whitespace-nowrap">
                {group.groupLabel}
              </div>
              <div className="flex flex-nowrap gap-1.5">
                {group.items.map((item) => {
                  const Icon = TAB_ICONS[item.id] || CogIcon;
                  const isActive = activeTabMeta.id === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      id={`settings-tab-${item.id}`}
                      data-settings-tab={item.id}
                      aria-selected={isActive}
                      aria-controls={`settings-panel-${item.id}`}
                      {...tabProps(isActive)}
                      title={item.subtitle}
                      onClick={(e) => selectSettingsTab(item.id, e.currentTarget)}
                      className={`karobar-tab settings-tab cursor-pointer ${isActive ? "is-active" : ""}`}
                      style={{ padding: "8px 10px", gap: 6, fontSize: 13, ...(isActive ? { boxShadow: "none" } : {}) }}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div
        ref={formArrowRef}
        id={`settings-panel-${activeTabMeta.id}`}
        role="tabpanel"
        aria-labelledby={`settings-tab-${activeTabMeta.id}`}
        className="settings-main-col space-y-5 w-full min-w-0"
      >
        <div
          className={`px-4 sm:px-5 py-3.5 rounded-2xl border flex items-center justify-between gap-3 sm:gap-4 min-w-0 ${
            isDark
              ? "bg-slate-800/70 border-slate-700/80 text-slate-100"
              : "bg-white/90 border-gray-200/80 text-gray-900"
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="p-2 rounded-xl shrink-0"
              style={{
                backgroundColor: isDark ? "rgba(59,130,246,0.16)" : themeColors.primaryLight,
                color: themeColors.primary,
              }}
            >
              <ActiveSectionIcon className="w-5 h-5 shrink-0" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold leading-tight truncate">
                {activeTabMeta.label}
              </h2>
              <p className="text-xs text-gray-500 dark:text-slate-400 line-clamp-2 sm:truncate">
                {activeTabMeta.subtitle}
              </p>
            </div>
          </div>
        </div>

        <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading…</div>}>
          {activeTabMeta.id === "general" && (
            <GeneralSetting
              form={form} setForm={setForm} handleChange={handleChange}
              disableInputs={disableInputs} files={files} setFiles={setFiles}
              storeNameRef={storeNameRef} phoneRef={phoneRef} addressRef={addressRef}
              themeColors={themeColors} primaryTextColor={primaryTextColor}
            />
          )}
          {activeTabMeta.id === "business-mode" && (
            <BusinessModeSetting form={form} setForm={setForm} disableInputs={disableInputs || !isAdminUser} adminOnly={!isAdminUser} />
          )}
          {activeTabMeta.id === "sales" && (
            <div className="space-y-4">
              <SaleSystemSetting
                form={form}
                handleSaleSystemChange={(e) => setForm((s) => ({ ...s, sale_system: e.target.value }))}
                handleShopTypeChange={(e) => setForm((s) => ({ ...s, shop_type: e.target.value }))}
                handleChange={handleChange}
                disableInputs={disableInputs}
                themeColors={themeColors}
              />
              <LoyaltySetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <InsuranceSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <HomeUseSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <DistributionLicenceSetting form={form} setForm={setForm} disableInputs={disableInputs} />
            </div>
          )}
          {activeTabMeta.id === "purchases" && (
            <div className="space-y-4">
              <PurchaseTaxFieldsSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <PurchaseOcrSetting form={form} setForm={setForm} disableInputs={disableInputs} />
            </div>
          )}
          {activeTabMeta.id === "distribution" && (
            <div className="space-y-4">
              <DistributionRoutesSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <DistributionMedRepSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <DistributionModules814Setting form={form} setForm={setForm} disableInputs={disableInputs} />
              <DistributionCompanyLedgerSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <DistributionModule5Setting form={form} setForm={setForm} disableInputs={disableInputs} />
              <DistributionModule4Setting form={form} setForm={setForm} disableInputs={disableInputs} />
              <DistributionModule3Setting form={form} setForm={setForm} disableInputs={disableInputs} />
              <DistributionModule2Setting form={form} setForm={setForm} disableInputs={disableInputs} />
            </div>
          )}
          {activeTabMeta.id === "phone-upload" && (
            <PhoneUploadSetting form={form} setForm={setForm} disableInputs={disableInputs} />
          )}
          {activeTabMeta.id === "products" && (
            <div className="space-y-4">
              <PharmacyClinicalSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <RefillSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <ExpiryWarningSetting disableInputs={disableInputs} />
              <ImageFinderSetting disableInputs={disableInputs} />
            </div>
          )}
          {activeTabMeta.id === "printing" && (
            <div className="space-y-4">
              <UrduPrintingSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <PrinterSetting
                form={form} handleChange={handleChange}
                disableInputs={disableInputs} saving={saving}
                handleSave={handleSave} themeColors={themeColors}
                emeraldTextColor="#ffffff"
              />
              <DocumentSharingSetting
                form={form} setForm={setForm} handleChange={handleChange}
                handleSave={handleSave} saving={saving}
                disableInputs={disableInputs}
                initialSubTab="pdf_design" onlySubTabs={["pdf_design"]}
                files={files} setFiles={setFiles}
              />
            </div>
          )}
          {activeTabMeta.id === "whatsapp" && (
            <div className="mx-auto w-full max-w-xl">
              <WhatsAppSettingsTab
                onNavigateTab={(tab) => navigate(tab === "tools" ? "/whatsapp?tab=tools" : "/whatsapp")}
              />
            </div>
          )}
          {activeTabMeta.id === "customer-app" && <CustomerAppSetting />}
          {activeTabMeta.id === "bookers" && <TrackingSettings />}
          {activeTabMeta.id === "tax" && (
            <div className="space-y-4">
              <AdvanceTaxSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <ZakatSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <FbrSetting form={form} setForm={setForm} handleChange={handleChange} disableInputs={disableInputs} />
            </div>
          )}
          {activeTabMeta.id === "smtp" && (
            <SmtpSetting form={form} setForm={setForm} handleChange={handleChange} disableInputs={disableInputs} />
          )}
          {activeTabMeta.id === "ai" && (
            <CubeAiSetting
              form={form} setForm={setForm} handleChange={handleChange}
              disableInputs={disableInputs} usageSummary={cubeUsageSummary}
            />
          )}
          {activeTabMeta.id === "security" && (
            <OperatorPinSetting form={form} setForm={setForm} disableInputs={disableInputs} />
          )}
          {activeTabMeta.id === "backup" && (
            <div className="space-y-6">
              {has("backup.view") && <BackupScheduleSetting />}
              {has("setting.view") && <ServerDashboard />}
              {has("sqlite-import.manage") && <SqliteImportPage />}
            </div>
          )}
          {activeTabMeta.id === "navigation" && (
            <ThemeSetting form={form} setForm={setForm} disableInputs={disableInputs} />
          )}
          {activeTabMeta.id === "license" && (
            <LicenseSetting
              licenseStatus={licenseStatus} licenseLoading={licenseLoading}
              fetchLicenseStatus={fetchLicenseStatus}
              themeColors={themeColors} primaryTextColor={primaryTextColor}
            />
          )}
          {activeTabMeta.id === "user-manual" && (
            <div className="space-y-4">
              <AboutSetting />
              <UserManual />
            </div>
          )}
        </Suspense>

        {pageSaveFields && (
          <div className="settings-panel">
            <div className="settings-body">
              <div className="settings-actions settings-actions-between">
                <span className="settings-hint">
                  Keyboard shortcut: <span className="people-shortcut">Alt+S</span> to save settings
                </span>
                {saveButton}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

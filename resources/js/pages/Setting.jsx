import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import DraftRecoveryBanner from "@/components/DraftRecoveryBanner.jsx";
import { useEffect, useRef, useState, useMemo, lazy, Suspense } from "react";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { isAltOrCtrlKey } from "@/utils/shortcutRegistry.js";

// Perf Batch 5: no FilePond import in the shell — GeneralSetting (the
// only tab rendering it) registers the same plugins itself.

import { usePermissions } from "@/api/usePermissions.js";
import { useTheme } from "@/context/ThemeContext.jsx";
import PageSkeleton from "@/components/PageSkeleton.jsx";
import useRovingTabs from "@/hooks/useRovingTabs.js";
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
import { GlassCard } from "@/components/Glass.jsx";
import {
  SETTINGS_FIELD_GROUPS,
  defaultSettingsForm,
  mapSettingsResponse,
  buildSettingsFormData,
} from "@/components/settings/settingsForm.js";

import { IconDownload as ArrowDownOnSquareIcon, IconSettings as CogIcon, IconPrinter as PrinterIcon, IconFileText as DocumentTextIcon, IconMenu2 as Bars3Icon, IconShoppingCart as ShoppingCartIcon, IconSparkles as SparklesIcon, IconKey as KeyIcon, IconFlask as BeakerIcon, IconServer2 as ServerStackIcon, IconBook as BookOpenIcon, IconSearch as MagnifyingGlassIcon, IconDeviceMobile as DevicePhoneMobileIcon } from "@tabler/icons-react";

// Setting tab components — lazy (Perf Batch 5): opening Settings parses
// only the shell + the active tab, not all eleven tabs. Tab ids, hash
// routing, search and roving-tab keyboard behaviour are unchanged.
const GeneralSetting = lazy(() => import("@/components/settings/GeneralSetting.jsx"));
const ThemeSetting = lazy(() => import("@/components/settings/ThemeSetting.jsx"));
const ServerDashboard = lazy(() => import("@/pages/ServerDashboard.jsx"));
const UserManual = lazy(() => import("@/pages/UserManual.jsx"));
const CubeAiSetting = lazy(() => import("@/components/settings/CubeAiSetting.jsx"));
const LicenseSetting = lazy(() => import("@/components/settings/LicenseSetting.jsx"));
const SmtpSetting = lazy(() => import("@/components/settings/SmtpSetting.jsx"));
const CustomerAppSetting = lazy(() => import("@/components/settings/CustomerAppSetting.jsx"));

// Helper to determine text color based on background brightness
const getContrastText = (hexColor) => {
  // WCAG 2.1 relative-luminance ink choice (shared contract: saturated
  // fill + ink are one pair). The old YIQ 0.5 threshold put white text on
  // saturated blue/green fills below AA (e.g. #5B7CFA, #F43F5E).
  const hex = String(hexColor || "#2563eb").replace("#", "");
  const lin = (i) => {
    const v = (parseInt(hex.substring(i, i + 2), 16) || 0) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const luminance = 0.2126 * lin(0) + 0.7152 * lin(2) + 0.0722 * lin(4);
  const onWhite = 1.05 / (luminance + 0.05);
  const onDark = (luminance + 0.05) / 0.0559; // #111827 luminance + 0.05
  return onWhite >= onDark ? "#ffffff" : "#111827";
};

// Settings tabs live in ONE horizontal bar on top (all screen sizes — no
// sidebar). Order is deliberate: everyday shop setup first, then documents,
// compliance/access, then system. Ids are the URL hashes and must never
// change (old links like #printer, #license keep working via
// resolveHashDestination below; #whatsapp redirects to the WhatsApp
// page's Settings tab, where connection setup now lives alone).
// `keywords` power the settings search.
// Global Settings keeps ONLY shop-wide settings (Malik, 2026-12-24).
// Module settings live in a Settings tab beside their module:
//   Sale Invoices -> Settings (sale mode, loyalty, insurance, Home Use,
//     printing & PDF sharing)
//   Purchase Invoices -> Settings (purchase tax fields, invoice scanning)
//   Products -> Settings (pharmacy/Rx, stickers, refills, image finder)
//   Finance -> Tax & FBR (FBR, Advance Tax 236H, Zakat)
//   Users -> Security (operator PIN)
//   WhatsApp -> Settings (connection, business profile, email SMTP)
// Old hashes (#sale, #printer, #fbr, ...) redirect to the module tab,
// and settings search below still finds every moved setting.
const SETTING_GROUPS = [
  {
    groupLabel: "Shop",
    items: [
      { id: "general", label: "Business Profile", subtitle: "Business identity, contact & logo", icon: CogIcon,
        keywords: "store shop name logo address phone contact drug licence license ntn strn bank qr profile identity" },
      { id: "smtp", label: "Email (SMTP)", subtitle: "Send invoice PDFs by email", icon: DocumentTextIcon,
        keywords: "email smtp mail send pdf invoice host port username password" },
      { id: "customer-app", label: "Customer App", subtitle: "Online ordering, catalogue, delivery & pickup", icon: DevicePhoneMobileIcon,
        keywords: "customer app online order ordering catalogue catalog publish delivery pickup cod cash on delivery retail shop profile branding blocklist anti abuse banner banners offer offers deals home screen merchandising promise category order tiles" },
    ],
  },
  {
    groupLabel: "System",
    items: [
      { id: "navigation", label: "Appearance", subtitle: "Navigation layout, colors & mode", icon: Bars3Icon,
        keywords: "appearance theme dark light mode colour color navigation sidebar layout display" },
      { id: "server-dashboard", label: "Backup & System", subtitle: "Diagnostics, sessions, backup & restore", icon: ServerStackIcon,
        keywords: "backup restore database system server sessions diagnostics terminals storage import export" },
      { id: "license", label: "License", subtitle: "Activation & machine binding", icon: DocumentTextIcon,
        keywords: "license licence activation key machine binding plan expiry" },
      { id: "cube", label: "AI Assistant", subtitle: "Cube AI Co-Pilot & provider configuration", icon: SparklesIcon,
        keywords: "ai assistant cube groq gemini provider model api key copilot" },
      { id: "user-manual", label: "Help", subtitle: "In-app documentation & guides", icon: BookOpenIcon,
        keywords: "help manual guide training documentation how to tutorial" },
    ],
  },
];

// Settings that moved beside their module — search finds them here and
// jumps to the module's Settings tab; old #hash links redirect there.
const MOVED_SETTINGS = [
  { id: "sale", label: "Sales & POS", where: "Sale Invoices → Settings", to: "/sale-invoices?tab=settings",
    keywords: "sales pos retail wholesale currency rupee shop type industry billing counter loyalty points rewards redeem earn customer insurance tpa claim copay payer policy home personal use drawings family staff sample hu" },
  { id: "printer", label: "Printing & PDF Sharing", where: "Sale Invoices → Settings", to: "/sale-invoices?tab=settings",
    keywords: "print printer thermal receipt a4 template paper width margin calibration label pdf sharing share document send closing note" },
  { id: "purchase", label: "Purchase Tax Fields & Invoice Scanning", where: "Purchase Invoices → Settings", to: "/purchase-invoices?tab=settings",
    keywords: "purchase tax fields gst further fed wht ocr scan photo invoice scanning" },
  { id: "pharmacy_clinical", label: "Pharmacy & Compliance", where: "Products → Settings", to: "/products?tab=settings",
    keywords: "pharmacy rx prescription enforcement controlled doctor patient sticker dosage cold chain fridge interaction clinical compliance allergy allergies pregnancy refill reminder chronic repeat medicine image finder photo picture brand logo missing" },
  { id: "fbr", label: "Tax & FBR", where: "Finance → Tax & FBR", to: "/finance?tab=tax-fbr",
    keywords: "tax fbr fiscal fiscalization digital invoicing pos ntn strn hs code scenario sync 236h advance tax atl filer cpr withholding zakat" },
  { id: "operator-pin", label: "Users & Security", where: "Users → Security", to: "/access-control?tab=security",
    keywords: "users security operator pin staff password code discount void drawer permission" },
  { id: "whatsapp", label: "WhatsApp", where: "WhatsApp → Settings", to: "/whatsapp?tab=settings",
    keywords: "whatsapp connection qr business profile message" },
];

const ALL_TABS = SETTING_GROUPS.flatMap((g) => g.items);

function resolveHashDestination(rawHash) {
  const hash = String(rawHash || "")
    .replace("#", "")
    .trim()
    .toLowerCase();
  // Moved module settings: old links land on the module's Settings tab.
  const moved = MOVED_SETTINGS.find((m) => m.id === hash);
  if (moved) return { redirect: moved.to };
  if (hash === "email") {
    return { tab: "smtp" };
  }
  if (hash === "sharing" || hash === "pdf" || hash === "print-previews") {
    return { redirect: "/sale-invoices?tab=settings" };
  }
  if (ALL_TABS.some((t) => t.id === hash)) {
    return { tab: hash };
  }
  return null;
}

export default function Setting() {
  const navigate = useNavigate();
  const { tabListProps, tabProps } = useRovingTabs();
  const formArrowRef = useFormArrowNavigation();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const { isDark, theme } = useTheme();
  const { has: hasPerm } = usePermissions();

  const resolvedDest = resolveHashDestination(
    typeof window !== "undefined" ? window.location.hash : ""
  );
  const initialDest =
    resolvedDest && !resolvedDest.redirect
      ? resolvedDest
      : { tab: "general" };

  const [activeTab, setActiveTab] = useState(initialDest.tab);
  
  const [settingsSearch, setSettingsSearch] = useState("");

  const selectSettingsTab = (id, el) => {
    setActiveTab(id);
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `#${id}`);
    }
    el?.scrollIntoView?.({ behavior: "smooth", inline: "center", block: "nearest" });
  };

  // Search filters the top tab bar by label, subtitle, group and keywords.
  const searchQuery = settingsSearch.trim().toLowerCase();
  const visibleSettingGroups = SETTING_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter(
      (item) =>
        // Customer App tab needs its own permission on top of settings.view.
        (item.id !== "customer-app" || hasPerm("customer_app.settings")) &&
        (!searchQuery ||
          `${item.label} ${item.subtitle} ${group.groupLabel} ${item.keywords || ""}`
            .toLowerCase()
            .includes(searchQuery))
    ),
  })).filter((group) => group.items.length > 0);
  const firstSearchMatch = visibleSettingGroups[0]?.items[0] || null;
  // Moved module settings also match search and jump to their module tab.
  const movedSearchMatches = searchQuery
    ? MOVED_SETTINGS.filter((m) =>
        `${m.label} ${m.where} ${m.keywords}`.toLowerCase().includes(searchQuery)
      )
    : [];

  const [form, setForm] = useState(defaultSettingsForm);

  const [cubeUsageSummary, setCubeUsageSummary] = useState(null);
  const [files, setFiles] = useState([]);

  // Check for hash changes in URL
  useEffect(() => {
    const syncFromHash = () => {
      const dest = resolveHashDestination(window.location.hash);
      if (dest?.redirect) {
        window.location.replace(dest.redirect);
        return;
      }
      if (dest) {
        setActiveTab(dest.tab);
      }
    };
    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, []);

  // License management state
  const [licenseStatus, setLicenseStatus] = useState(null);
  const [licenseLoading, setLicenseLoading] = useState(false);

  // Refs for focus & enter navigation
  const storeNameRef = useRef(null);
  const phoneRef = useRef(null);
  const addressRef = useRef(null);
  const saveBtnRef = useRef(null);

  const { loading: permsLoading, canFor } = usePermissions();
  const can = useMemo(
    () =>
      typeof canFor === "function"
        ? canFor("setting")
        : {
            view: false,
            create: false,
            update: false,
            delete: false,
            import: false,
            export: false,
          },
    [canFor]
  );

  const themeColors = useMemo(() => {
    if (!theme) {
      return {
        primary: "#3b82f6",
        primaryHover: "#2563eb",
        primaryLight: "#dbeafe",
        secondary: "#8b5cf6",
        secondaryHover: "#7c3aed",
        secondaryLight: "#ede9fe",
        emerald: "#10b981",
        emeraldHover: "#059669",
        emeraldLight: "#d1fae5",
      };
    }
    return {
      primary: theme.primary_color || "#3b82f6",
      primaryHover: theme.primary_hover || "#2563eb",
      primaryLight: theme.primary_light || "#dbeafe",
      secondary: theme.secondary_color || "#8b5cf6",
      secondaryHover: theme.secondary_hover || "#7c3aed",
      secondaryLight: theme.secondary_light || "#ede9fe",
      emerald: theme.success_color || "#10b981",
      emeraldHover: "#059669",
      emeraldLight: "#d1fae5",
    };
  }, [theme]);

  const primaryTextColor = useMemo(
    () => getContrastText(themeColors.primaryHover || themeColors.primary),
    [themeColors.primary, themeColors.primaryHover]
  );

  const emeraldTextColor = useMemo(
    () => getContrastText(themeColors.emeraldHover || themeColors.emerald),
    [themeColors.emerald, themeColors.emeraldHover]
  );

  useEffect(() => {
    if (permsLoading) return;
    if (!can.view) {
      setLoading(false);
      return;
    }
    fetchSettings();
    fetchLicenseStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading, can.view]);

  useEffect(() => {
    if (!loading && can.view && activeTab === "general") {
      // General tab is a lazy chunk now — retry briefly until it mounts.
      const timers = [120, 400, 1000].map((ms) =>
        setTimeout(() => { if (!document.activeElement || document.activeElement === document.body) storeNameRef.current?.focus(); }, ms)
      );
      return () => timers.forEach(clearTimeout);
    }
  }, [loading, can.view, activeTab]);

  // Alt+S to save
  useEffect(() => {
    const handleShortcut = (e) => {
      if (isAltOrCtrlKey(e, "s")) {
        e.preventDefault();
        if (can.update) handleSave();
        else toast.error("You do not have permission to update settings.");
      }
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [form, files, can.update]);

  const fetchSettings = async () => {
    try {
      setLoading(true);
      const { data } = await axios.get("/api/settings");
      setForm(mapSettingsResponse(data));

      if (data.cube_usage_summary) {
        setCubeUsageSummary(data.cube_usage_summary);
      }

      if (data.logo_url) {
        setFiles([{ source: data.logo_url, options: { type: "remote" } }]);
      } else {
        setFiles([]);
      }
    } catch (err) {
      const status = err?.response?.status;
      if (status === 403)
        toast.error("You do not have permission to view settings.");
      else toast.error("Failed to load settings");
    } finally {
      setLoading(false);
    }
  };

  const handleChange = (e) => {
    const { name, value } = e.target;
    setForm((s) => ({ ...s, [name]: value }));
  };

  const handleSave = async () => {
    if (!can.update) {
      toast.error("You do not have permission to update settings.");
      return;
    }
    try {
      setSaving(true);
      const fd = buildSettingsFormData(form, SETTINGS_FIELD_GROUPS.global);
      if (files.length > 0 && files[0].file) {
        fd.append("logo", files[0].file);
      } else if (form.remove_logo) {
        fd.append("remove_logo", "1");
      }

      const { data } = await axios.post("/api/settings", fd, {
        headers: { "Content-Type": "multipart/form-data" },
      });

      setForm((prev) => ({
        ...prev,
        share_paper_size: data?.share_paper_size || prev.share_paper_size || "a4",
        share_show_logo:
          data?.share_show_logo !== undefined && data?.share_show_logo !== null
            ? Boolean(data.share_show_logo)
            : prev.share_show_logo,
        logo_url: data?.logo_url || null,
        remove_logo: false,
        note: data?.note ?? prev.note,
        note_en:
          data?.note_en !== null && data?.note_en !== undefined
            ? data.note_en
            : prev.note_en,
        note_ur:
          data?.note_ur !== null && data?.note_ur !== undefined
            ? data.note_ur
            : prev.note_ur,
        whatsapp_message_en:
          data?.whatsapp_message_en !== null &&
          data?.whatsapp_message_en !== undefined
            ? data.whatsapp_message_en
            : prev.whatsapp_message_en,
        whatsapp_message_ur:
          data?.whatsapp_message_ur !== null &&
          data?.whatsapp_message_ur !== undefined
            ? data.whatsapp_message_ur
            : prev.whatsapp_message_ur,
      }));

      if (data?.cube_usage_summary) {
        setCubeUsageSummary(data.cube_usage_summary);
      }

      toast.success("Settings saved successfully");
      guard.markClean();

      window.dispatchEvent(new CustomEvent("settingsChanged"));

      if (data.logo_url) {
        setFiles([{ source: data.logo_url, options: { type: "remote" } }]);
      } else {
        setFiles([]);
      }
    } catch (error) {
      if (error.response?.status === 422) {
        const errors = error.response.data.errors;
        Object.values(errors).forEach((messages) =>
          messages.forEach((msg) => toast.error(msg))
        );
      } else {
        const msg =
          error?.response?.data?.message ||
          error?.response?.data?.error ||
          "Failed to save settings";
        toast.error(msg);
      }
    } finally {
      setSaving(false);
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

  const guard = useDirtyFormGuard({
    id: "settings",
    label: "Settings",
    value: form,
    setValue: (snap) => { if (snap) setForm((prev) => ({ ...prev, ...snap })); },
    ready: !loading,
    snapshotFilter: (snap) => {
      const { smtp_password, whatsapp_access_token, ...rest } = snap || {};
      return rest;
    },
  });

  const saveDisabled = !can.update || saving;

  if (permsLoading || loading) {
    return <PageSkeleton />;
  }
  if (!can.view) {
    return (
      <div className="settings-page">
        <p className="settings-hint">You do not have permission to view settings.</p>
      </div>
    );
  }

  const disableInputs = !can.update || saving;
  const activeTabMeta =
    ALL_TABS.find((t) => t.id === activeTab) || ALL_TABS[0];
  const ActiveSectionIcon = activeTabMeta.icon;

  return (
    <div className="settings-page">
      <DraftRecoveryBanner guard={guard} />
      {/* ===== Top Workspace Header ===== */}
      <div className="settings-panel">
        <div className="settings-heading">
          <div className="flex items-center gap-3.5 sm:gap-4 min-w-0">
            <div className="settings-identity-icon">
              <CogIcon className="w-6 h-6" />
            </div>
            <div className="min-w-0">
              <h1 className="settings-title">System Settings &amp; Preferences</h1>
              <p className="settings-subtitle">
                <CogIcon className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Shop-wide settings only. Module settings live in the Settings tab beside each module — Sale, Purchase, Products, Finance, Users and WhatsApp.
                </span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              ref={saveBtnRef}
              type="button"
              onClick={handleSave}
              disabled={saveDisabled}
              className="products-action products-action-primary theme-btn-primary"
              title={can.update ? "Save (Alt+S)" : "You lack update permission"}
            >
              <ArrowDownOnSquareIcon className="w-4 h-4" />
              <span>
                {saving ? "Saving…" : can.update ? "Save Settings" : "Save Disabled"}
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* ===== Settings tabs: ONE horizontal bar on top, all screen sizes.
              No sidebar. Groups are labelled above their tabs and separated
              by dividers; the bar scrolls sideways when it overflows. ===== */}
      <div className="settings-panel" data-settings-top-tabs>
        <div className="flex flex-wrap items-center gap-3 px-3 pt-3 sm:px-4">
          <label className="relative flex-1 min-w-[220px] max-w-md">
            <MagnifyingGlassIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
            <input
              type="search"
              value={settingsSearch}
              onChange={(e) => setSettingsSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && firstSearchMatch) {
                  e.preventDefault();
                  selectSettingsTab(firstSearchMatch.id);
                  setSettingsSearch("");
                } else if (e.key === "Enter" && movedSearchMatches[0]) {
                  e.preventDefault();
                  navigate(movedSearchMatches[0].to);
                } else if (e.key === "Escape") {
                  setSettingsSearch("");
                }
              }}
              placeholder="Search settings… (e.g. Rx, PDF, backup, printer)"
              aria-label="Search settings"
              data-settings-search
              className="g-input w-full pr-3 py-2 rounded-xl text-sm"
              style={{ paddingLeft: 36 }}
            />
          </label>
          {searchQuery && (
            <span className="text-xs text-gray-500 dark:text-slate-400" role="status">
              {firstSearchMatch || movedSearchMatches[0]
                ? "Press Enter to open the first match"
                : `No settings match "${settingsSearch.trim()}"`}
            </span>
          )}
        </div>
        {movedSearchMatches.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 px-3 pt-3 sm:px-4" data-moved-settings-search>
            {movedSearchMatches.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => navigate(m.to)}
                className="karobar-tab cursor-pointer"
                style={{ padding: "6px 10px", fontSize: 12.5 }}
                title={`Open ${m.label} in ${m.where}`}
              >
                <span>{m.label}</span>
                <span className="text-gray-500 dark:text-slate-400">→ {m.where}</span>
              </button>
            ))}
          </div>
        )}
        <div
          className="settings-tabs items-end"
          style={{ flexWrap: "nowrap", overflowX: "auto" }}
          role="tablist"
          aria-orientation="horizontal"
          aria-label="Settings categories"
          {...tabListProps}
        >
          {visibleSettingGroups.map((group, groupIndex) => (
            <div
              key={group.groupLabel}
              className={`flex flex-col gap-1 shrink-0 ${
                groupIndex > 0
                  ? "border-l border-gray-200 dark:border-slate-700/80 pl-3 ml-1"
                  : ""
              }`}
            >
              <div className="px-2 text-[10px] font-bold uppercase tracking-wider text-gray-400 dark:text-slate-500 whitespace-nowrap">
                {group.groupLabel}
              </div>
              <div className="flex flex-nowrap gap-1.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeTab === item.id;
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
                      onClick={(e) => {
                        selectSettingsTab(item.id, e.currentTarget);
                        setSettingsSearch("");
                      }}
                      className={`karobar-tab settings-tab cursor-pointer ${isActive ? "is-active" : ""}`}
                      style={{
                        padding: "8px 10px",
                        gap: 6,
                        fontSize: 13,
                        ...(isActive ? { boxShadow: "none" } : {}),
                      }}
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

      {/* ===== Full-width settings content ===== */}
      <div
        ref={formArrowRef}
        id={`settings-panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`settings-tab-${activeTab}`}
        className="settings-main-col space-y-5 w-full min-w-0"
      >
          {/* Active Section Header Bar */}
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
                  backgroundColor: isDark
                    ? "rgba(59,130,246,0.16)"
                    : themeColors.primaryLight,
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
          {activeTab === "general" && (
            <GeneralSetting
              form={form}
              setForm={setForm}
              handleChange={handleChange}
              disableInputs={disableInputs}
              files={files}
              setFiles={setFiles}
              storeNameRef={storeNameRef}
              phoneRef={phoneRef}
              addressRef={addressRef}
              themeColors={themeColors}
              primaryTextColor={primaryTextColor}
            />
          )}

          {activeTab === "smtp" && (
            <SmtpSetting
              form={form}
              setForm={setForm}
              handleChange={handleChange}
              disableInputs={disableInputs}
            />
          )}

          {activeTab === "navigation" && (
            <ThemeSetting
              form={form}
              setForm={setForm}
              disableInputs={disableInputs}
            />
          )}

          {activeTab === "cube" && (
            <>
            <CubeAiSetting
              form={form}
              setForm={setForm}
              handleChange={handleChange}
              disableInputs={disableInputs}
              usageSummary={cubeUsageSummary}
            />
            </>
          )}

          {activeTab === "license" && (
            <LicenseSetting
              licenseStatus={licenseStatus}
              licenseLoading={licenseLoading}
              fetchLicenseStatus={fetchLicenseStatus}
              themeColors={themeColors}
              primaryTextColor={primaryTextColor}
            />
          )}

          {activeTab === "customer-app" && (
            hasPerm("customer_app.settings") ? (
              <CustomerAppSetting />
            ) : (
              <div className="settings-panel"><div className="settings-body">
                <p className="settings-hint">You do not have permission to manage Customer App settings.</p>
              </div></div>
            )
          )}

          {activeTab === "server-dashboard" && <ServerDashboard />}

          {activeTab === "user-manual" && <UserManual />}
          </Suspense>

          {/* Bottom Save Bar */}
          {!["license", "server-dashboard", "user-manual", "customer-app"].includes(activeTab) && (
            <div className="settings-panel">
              <div className="settings-body">
                <div className="settings-actions settings-actions-between">
                  <span className="settings-hint">
                    Keyboard shortcut: <span className="people-shortcut">Alt+S</span> to save settings
                  </span>
                  <button
                    type="button"
                    onClick={handleSave}
                    disabled={saveDisabled}
                    className="products-action products-action-primary theme-btn-primary"
                    title={can.update ? "Save (Alt+S)" : "You lack update permission"}
                  >
                    <ArrowDownOnSquareIcon className="w-4 h-4" />
                    <span>{saving ? "Saving…" : "Save Settings"}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
      </div>
    </div>
  );
}

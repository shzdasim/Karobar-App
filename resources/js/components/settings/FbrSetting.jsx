// resources/js/components/settings/FbrSetting.jsx
// FBR fiscalization settings — mirrors the .NET Windows app component of the
// same name (Digital Invoicing / Tier-1 Retail POS / Local IMS mode, bearer
// token, POS ID, seller NTN/STRN/province, sandbox/production, auto-sync).
// Settings live in the generic settings row (GET/POST /api/settings);
// this component only edits `form` — Setting.jsx owns load/save.
//
// Node adaptations vs .NET:
// - No guide modal, receipt stamp preview, or sandbox demo-credentials
//   button: the .NET demo button ships a hard-coded FBR sandbox token, which
//   is not carried over. Copy here must stay honest about what the backend
//   actually does: an invoice only gets an FBR number (and the printed
//   1-inch QR) after FBR accepts it; queued/failed invoices print without
//   one. The test-connection check reports live_call_made from the backend
//   (sandbox checks stay local; a production check may contact FBR).
// - The bearer-token "saved" indicator comes from GET /api/fbr/status-summary
//   (has_fbr_bearer_token), fetched on mount — the token value itself is
//   never rendered. Leave the token field blank to keep the saved token;
//   tick "Clear saved token" to remove it on save (Setting.jsx / settings.js
//   must honour clear_fbr_bearer_token — see the coordinator notes).
// - Status panel + retry-queue button call the new /api/fbr endpoints.
import React, { useState, useEffect, useCallback, useMemo } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import Select from "react-select";
import { IconShieldCheck as ShieldCheckIcon, IconKey as KeyIcon, IconCircleCheck as CheckCircleIcon, IconAlertTriangle as ExclamationTriangleIcon, IconRefresh as ArrowPathIcon, IconEye as EyeIcon, IconEyeOff as EyeSlashIcon, IconExternalLink as ArrowTopRightOnSquareIcon } from "@tabler/icons-react";
import { GlassInput } from "@/components/Glass.jsx";
import { useTheme } from "@/context/ThemeContext.jsx";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";
import {
  FBR_DEFAULT_SALE_TYPE,
  FBR_DEFAULT_RATE,
  FBR_DEFAULT_UOM,
  FBR_SALE_TYPE_OPTIONS,
  FBR_RATE_OPTIONS,
  FBR_UOM_SUGGESTIONS,
  fbrOptionsWithCurrent,
} from "@/utils/fbrOptions.js";

const FBR_MODE_OPTIONS = [
  { value: "digital_invoicing", label: "FBR Digital Invoicing Cloud API (gw.fbr.gov.pk)" },
  { value: "tier1_pos_cloud", label: "FBR Tier-1 Retail POS Cloud API (esp.fbr.gov.pk)" },
  { value: "tier1_pos_ims", label: "FBR Local IMS Desktop Service (localhost:8524)" },
];

const FBR_ENVIRONMENT_OPTIONS = [
  { value: "sandbox", label: "Sandbox (Testing & PRAL Verification)" },
  { value: "production", label: "Production (Live FBR Fiscalization)" },
];

const FBR_SYNC_BEHAVIOR_OPTIONS = [
  { value: "auto", label: "Auto-Sync in Real Time When Saving Sale" },
  { value: "manual", label: "Queue as Pending & Sync Manually" },
];

const PROVINCE_OPTIONS = [
  { value: "Punjab", label: "Punjab" },
  { value: "Sindh", label: "Sindh" },
  { value: "Khyber Pakhtunkhwa", label: "Khyber Pakhtunkhwa" },
  { value: "Balochistan", label: "Balochistan" },
  { value: "Islamabad Capital Territory", label: "Islamabad Capital Territory" },
  { value: "Gilgit-Baltistan", label: "Gilgit-Baltistan" },
  { value: "Azad Jammu & Kashmir", label: "Azad Jammu & Kashmir" },
];

const OFFICIAL_FBR_LINKS = [
  { title: "FBR IRIS 2.0 Portal (Get Token & POSID)", url: "https://iris.fbr.gov.pk", desc: "Log in with NTN/CNIC to register POS or Digital Invoicing & generate your Bearer Security Token." },
  { title: "FBR Digital Invoicing & POS Technical Portal", url: "https://www.fbr.gov.pk", desc: "Official FBR documentation, SRO notifications, and PRAL integration guidelines." },
  { title: "FBR e-Portal (NTN / STRN / ATL Verification)", url: "https://e.fbr.gov.pk", desc: "Verify Seller/Buyer NTN, STRN, and Active Taxpayer List (Filer/Non-Filer) status." },
  { title: "FBR Tax Asaan Verification", url: "https://taxasaan.fbr.gov.pk", desc: "Verify fiscalized FBR Invoice Numbers and receipt QR codes online." },
];

export default function FbrSetting({ form, setForm, handleChange, disableInputs }) {
  const { isDark, theme } = useTheme();
  const [showToken, setShowToken] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [status, setStatus] = useState(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [retryingQueue, setRetryingQueue] = useState(false);

  const selectStyles = useMemo(
    () => ({
      control: (base, state) => ({
        ...base,
        minHeight: "38px",
        borderRadius: 12,
        backgroundColor: isDark ? "rgba(30, 41, 59, 0.85)" : "#ffffff",
        borderColor: state.isFocused
          ? "var(--btn-primary-bg)"
          : isDark
          ? "rgba(71, 85, 105, 0.7)"
          : "rgba(209, 213, 219, 0.8)",
        boxShadow: state.isFocused ? `0 0 0 2px ${theme?.primary_color || "#3b82f6"}33` : "none",
        fontSize: "13px",
        color: isDark ? "#f8fafc" : "#1e293b",
        "&:hover": { borderColor: theme?.primary_color || "#3b82f6" },
      }),
      valueContainer: (base) => ({ ...base, padding: "2px 10px" }),
      input: (base) => ({ ...base, color: isDark ? "#f8fafc" : "#1e293b", margin: 0, padding: 0 }),
      singleValue: (base) => ({ ...base, color: isDark ? "#f8fafc" : "#1e293b", fontSize: "13px" }),
      placeholder: (base) => ({ ...base, color: isDark ? "#94a3b8" : "#64748b", fontSize: "13px" }),
      menuPortal: (base) => ({ ...base, zIndex: 9999 }),
      menu: (base) => ({
        ...base,
        backgroundColor: isDark ? "#1e293b" : "#ffffff",
        borderRadius: 12,
        border: isDark ? "1px solid rgba(71, 85, 105, 0.7)" : "1px solid rgba(229, 231, 235, 1)",
        boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.25), 0 8px 10px -6px rgba(0, 0, 0, 0.25)",
        overflow: "hidden",
        zIndex: 9999,
      }),
      option: (base, state) => ({
        ...base,
        minHeight: 36,
        backgroundColor: state.isSelected
          ? "var(--btn-primary-bg)"
          : state.isFocused
          ? isDark
            ? "rgba(51, 65, 85, 0.8)"
            : "rgba(239, 246, 255, 1)"
          : "transparent",
        color: state.isSelected ? "var(--btn-primary-ink)" : isDark ? "#f8fafc" : "#1e293b",
        fontSize: "13px",
        cursor: "pointer",
      }),
    }),
    [isDark, theme]
  );

  const fetchStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const { data } = await axios.get("/api/fbr/status-summary");
      setStatus(data);
    } catch {
      /* FBR routes / permissions not wired yet — status panel stays empty */
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const { data } = await axios.post("/api/fbr/test-connection", {
        fbr_environment: form.fbr_environment,
        fbr_mode: form.fbr_mode,
        fbr_bearer_token: form.fbr_bearer_token || undefined,
        fbr_pos_id: form.fbr_pos_id,
        fbr_seller_ntn: form.fbr_seller_ntn,
        fbr_seller_strn: form.fbr_seller_strn,
        fbr_seller_province: form.fbr_seller_province,
        fbr_sandbox_url: form.fbr_sandbox_url,
        fbr_production_url: form.fbr_production_url,
        fbr_default_hs_code: form.fbr_default_hs_code,
        fbr_default_sale_type: form.fbr_default_sale_type,
        fbr_default_rate: form.fbr_default_rate,
        fbr_default_uom: form.fbr_default_uom,
        fbr_scenario_id: form.fbr_scenario_id,
      });
      setTestResult(data);
      toast.success(data.message || "FBR configuration is valid.");
    } catch (err) {
      const errData = err?.response?.data || {
        ok: false,
        status: "failed",
        message: err?.message || "Failed to test FBR configuration.",
      };
      setTestResult(errData);
      toast.error(errData.message || "FBR connection test failed.");
    } finally {
      setTesting(false);
    }
  };

  const handleRetryQueue = async () => {
    setRetryingQueue(true);
    try {
      const { data } = await axios.post("/api/fbr/retry-queue");
      toast.success(data?.message || "Processed FBR queue");
      fetchStatus();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to retry FBR queue");
    } finally {
      setRetryingQueue(false);
    }
  };

  const selectedModeOption =
    FBR_MODE_OPTIONS.find((o) => o.value === (form.fbr_mode || "digital_invoicing")) || FBR_MODE_OPTIONS[0];
  const selectedEnvOption =
    FBR_ENVIRONMENT_OPTIONS.find((o) => o.value === (form.fbr_environment || "sandbox")) ||
    FBR_ENVIRONMENT_OPTIONS[0];
  const selectedSyncOption =
    FBR_SYNC_BEHAVIOR_OPTIONS.find(
      (o) => o.value === (form.fbr_auto_sync !== false && form.fbr_auto_sync !== 0 ? "auto" : "manual")
    ) || FBR_SYNC_BEHAVIOR_OPTIONS[0];
  const selectedProvinceOption =
    PROVINCE_OPTIONS.find((o) => o.value === (form.fbr_seller_province || "Punjab")) ||
    PROVINCE_OPTIONS[0];

  const counts = status?.counts || { queued: 0, pending: 0, failed: 0, synced: 0 };
  const pendingTotal = (counts.queued || 0) + (counts.pending || 0) + (counts.failed || 0);

  return (
    <div className="space-y-5">
      {/* Intro banner + official FBR links */}
      <div
        className={`p-4 sm:p-5 rounded-2xl border ${
          isDark
            ? "bg-emerald-950/30 border-emerald-800/60 text-emerald-100"
            : "bg-emerald-50/80 border-emerald-200 text-emerald-950"
        }`}
      >
        <div className="flex items-start gap-3">
          <div className="p-2.5 rounded-xl bg-emerald-500/20 text-emerald-600 dark:text-emerald-300 shrink-0">
            <ShieldCheckIcon className="w-6 h-6" />
          </div>
          <div className="space-y-1 text-xs">
            <h3 className="text-sm font-bold">
              Attach Your Store to Pakistan FBR (Bring-Your-Own FBR Key)
            </h3>
            <p className="opacity-90 leading-relaxed">
              Connect directly to FBR PRAL Digital Invoicing (<code>gw.fbr.gov.pk</code>) or Tier-1
              Retail POS (<code>esp.fbr.gov.pk</code> / Local IMS) using your own FBR IRIS Bearer
              Token and POS ID.
            </p>
            <p className="opacity-90 leading-relaxed font-semibold">
              How it works: when FBR is enabled and configured, sale invoices are sent to FBR
              (automatically or from the queue, per the sync setting below). Only after FBR
              accepts an invoice does it get an official FBR Invoice Number, which then prints
              with a 1-inch QR code on the receipt. If FBR is off, not configured, or rejects /
              has not yet accepted an invoice, the receipt prints without an FBR number or QR —
              check the queue and the invoice page for its FBR status.
            </p>
            <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">
              {OFFICIAL_FBR_LINKS.map((l) => (
                <a
                  key={l.url}
                  href={l.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={l.desc}
                  className="inline-flex items-center gap-1 font-bold underline text-emerald-700 dark:text-emerald-300 hover:opacity-80"
                >
                  <span>{l.title}</span>
                  <ArrowTopRightOnSquareIcon className="w-3.5 h-3.5" />
                </a>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* 1. Master switch & mode */}
      <div className="settings-panel">
        <div className="settings-body space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-gray-200 dark:border-slate-700">
            <div>
              <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
                1. FBR Fiscalization Master Switch &amp; Mode
              </h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                When enabled and configured, sale invoices are reported to FBR; once FBR accepts
                one, its official FBR Invoice Number and QR code print on the receipt.
              </p>
            </div>
            <label className="inline-flex items-center gap-2.5 select-none shrink-0 cursor-pointer">
              <ClinicalToggle
                label="FBR Integration Enabled"
                checked={Boolean(form.fbr_enabled)}
                disabled={disableInputs}
                onChange={(checked) => setForm((s) => ({ ...s, fbr_enabled: checked }))}
              />
              <span className="text-xs font-bold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                {form.fbr_enabled ? "FBR Integration Enabled" : "FBR Disabled"}
              </span>
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Integration Protocol Mode
              </label>
              <Select
                options={FBR_MODE_OPTIONS}
                value={selectedModeOption}
                isDisabled={disableInputs}
                onChange={(opt) => setForm((s) => ({ ...s, fbr_mode: opt?.value || "digital_invoicing" }))}
                styles={selectStyles}
                isSearchable={false}
                classNamePrefix="rs"
                menuPortalTarget={typeof document !== "undefined" ? document.body : null}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                FBR Environment
              </label>
              <Select
                options={FBR_ENVIRONMENT_OPTIONS}
                value={selectedEnvOption}
                isDisabled={disableInputs}
                onChange={(opt) => setForm((s) => ({ ...s, fbr_environment: opt?.value || "sandbox" }))}
                styles={selectStyles}
                isSearchable={false}
                classNamePrefix="rs"
                menuPortalTarget={typeof document !== "undefined" ? document.body : null}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Invoice Sync Behavior
              </label>
              <Select
                options={FBR_SYNC_BEHAVIOR_OPTIONS}
                value={selectedSyncOption}
                isDisabled={disableInputs}
                onChange={(opt) => setForm((s) => ({ ...s, fbr_auto_sync: (opt?.value || "auto") === "auto" }))}
                styles={selectStyles}
                isSearchable={false}
                classNamePrefix="rs"
                menuPortalTarget={typeof document !== "undefined" ? document.body : null}
              />
            </div>
          </div>
        </div>
      </div>

      {/* 2. Bearer token & tax profile */}
      <div className="settings-panel">
        <div className="settings-body space-y-4">
          <div className="flex items-center gap-2 pb-3 border-b border-gray-200 dark:border-slate-700">
            <KeyIcon className="w-5 h-5 text-blue-500" />
            <div>
              <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
                2. Your FBR Security Key (Bearer Token) &amp; Tax Profile
              </h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Your token is stored on your server and sent in the{" "}
                <code>Authorization: Bearer</code> header to FBR. It is never shown back or logged.
              </p>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-semibold text-gray-700 dark:text-slate-300">
                FBR Security / Bearer Token *
              </label>
              {status?.has_fbr_bearer_token && (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                  <CheckCircleIcon className="w-4 h-4" />
                  Saved Token Active
                </span>
              )}
            </div>
            <div className="relative">
              <GlassInput
                type={showToken ? "text" : "password"}
                name="fbr_bearer_token"
                value={form.fbr_bearer_token || ""}
                onChange={handleChange}
                disabled={disableInputs}
                placeholder={
                  status?.has_fbr_bearer_token
                    ? "Leave blank to keep existing saved FBR token, or paste a new token to replace"
                    : "e.g. 07eabd29-fb34-3a2a-ab73-1ff4eb282aef"
                }
                className="w-full pr-10 font-mono text-xs h-10"
                autoComplete="off"
              />
              <button
                type="button"
                onClick={() => setShowToken((v) => !v)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 cursor-pointer"
                title={showToken ? "Hide token" : "Show token"}
              >
                {showToken ? <EyeSlashIcon className="w-4 h-4" /> : <EyeIcon className="w-4 h-4" />}
              </button>
            </div>
            {status?.has_fbr_bearer_token && (
              <label className="inline-flex items-center gap-2 text-xs text-rose-600 dark:text-rose-400 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={Boolean(form.clear_fbr_bearer_token)}
                  onChange={(e) => setForm((s) => ({ ...s, clear_fbr_bearer_token: e.target.checked }))}
                  className="rounded text-rose-600"
                />
                <span>Clear saved FBR Bearer Token on next save</span>
              </label>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Seller NTN / CNIC *
              </label>
              <GlassInput
                type="text"
                name="fbr_seller_ntn"
                value={form.fbr_seller_ntn || ""}
                onChange={handleChange}
                disabled={disableInputs}
                placeholder="e.g. 1234567-8"
                className="w-full font-mono text-xs h-10"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Seller STRN (Sales Tax Reg #)
              </label>
              <GlassInput
                type="text"
                name="fbr_seller_strn"
                value={form.fbr_seller_strn || ""}
                onChange={handleChange}
                disabled={disableInputs}
                placeholder="e.g. 32-77-8761-001-45"
                className="w-full font-mono text-xs h-10"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Seller Province
              </label>
              <Select
                options={PROVINCE_OPTIONS}
                value={selectedProvinceOption}
                isDisabled={disableInputs}
                onChange={(opt) => setForm((s) => ({ ...s, fbr_seller_province: opt?.value || "Punjab" }))}
                styles={selectStyles}
                isSearchable
                classNamePrefix="rs"
                menuPortalTarget={typeof document !== "undefined" ? document.body : null}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                FBR POS Registration ID (POSID)
              </label>
              <GlassInput
                type="text"
                name="fbr_pos_id"
                value={form.fbr_pos_id || ""}
                onChange={handleChange}
                disabled={disableInputs}
                placeholder="e.g. 110014 (Tier-1 POS)"
                className="w-full font-mono text-xs h-10"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Default HS / PCT Code
              </label>
              <GlassInput
                type="text"
                name="fbr_default_hs_code"
                value={form.fbr_default_hs_code || "3004.9099"}
                onChange={handleChange}
                disabled={disableInputs}
                placeholder="3004.9099 (Medicaments)"
                className="w-full font-mono text-xs h-10"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                FBR Scenario ID
              </label>
              <GlassInput
                type="text"
                name="fbr_scenario_id"
                value={form.fbr_scenario_id || "SN001"}
                onChange={handleChange}
                disabled={disableInputs}
                placeholder="SN001"
                className="w-full font-mono text-xs h-10"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Default Sale Type
              </label>
              <Select
                options={fbrOptionsWithCurrent(FBR_SALE_TYPE_OPTIONS, form.fbr_default_sale_type || FBR_DEFAULT_SALE_TYPE)}
                value={{ value: form.fbr_default_sale_type || FBR_DEFAULT_SALE_TYPE, label: form.fbr_default_sale_type || FBR_DEFAULT_SALE_TYPE }}
                isDisabled={disableInputs}
                onChange={(opt) => setForm((s) => ({ ...s, fbr_default_sale_type: opt?.value || FBR_DEFAULT_SALE_TYPE }))}
                styles={selectStyles}
                isSearchable
                classNamePrefix="rs"
                menuPortalTarget={typeof document !== "undefined" ? document.body : null}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Default Tax Rate
              </label>
              <Select
                options={fbrOptionsWithCurrent(FBR_RATE_OPTIONS, form.fbr_default_rate || FBR_DEFAULT_RATE)}
                value={{ value: form.fbr_default_rate || FBR_DEFAULT_RATE, label: form.fbr_default_rate || FBR_DEFAULT_RATE }}
                isDisabled={disableInputs}
                onChange={(opt) => setForm((s) => ({ ...s, fbr_default_rate: opt?.value || FBR_DEFAULT_RATE }))}
                styles={selectStyles}
                isSearchable
                classNamePrefix="rs"
                menuPortalTarget={typeof document !== "undefined" ? document.body : null}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Default Unit of Measure (UoM)
              </label>
              <GlassInput
                type="text"
                name="fbr_default_uom"
                value={form.fbr_default_uom || FBR_DEFAULT_UOM}
                onChange={handleChange}
                disabled={disableInputs}
                placeholder={FBR_DEFAULT_UOM}
                list="fbr-default-uom-suggestions"
                autoComplete="off"
                className="w-full text-xs h-10"
              />
              <datalist id="fbr-default-uom-suggestions">
                {FBR_UOM_SUGGESTIONS.map((u) => (
                  <option key={u} value={u} />
                ))}
              </datalist>
            </div>
            <div className="sm:col-span-2 lg:col-span-4">
              <p className="text-[11px] text-gray-500 dark:text-slate-400">
                Default HS code, sale type, rate and UoM apply to every product that does not set
                its own FBR values on the product form.
              </p>
            </div>
            <div className="sm:col-span-2">
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300">
                  FBR POS Service Fee (Rs.)
                </label>
                <ClinicalToggle
                  label="FBR POS Service Fee"
                  checked={Boolean(form.fbr_pos_fee_enabled)}
                  disabled={disableInputs}
                  onChange={(checked) => setForm((s) => ({ ...s, fbr_pos_fee_enabled: checked }))}
                />
              </div>
              <GlassInput
                type="number"
                step="0.01"
                min="0"
                name="fbr_pos_fee_amount"
                value={form.fbr_pos_fee_amount ?? 1}
                onChange={handleChange}
                disabled={disableInputs || !form.fbr_pos_fee_enabled}
                className="w-full font-mono text-xs h-10"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Custom Sandbox Endpoint URL (Optional Override)
              </label>
              <GlassInput
                type="text"
                name="fbr_sandbox_url"
                value={form.fbr_sandbox_url || ""}
                onChange={handleChange}
                disabled={disableInputs}
                placeholder={
                  form.fbr_mode === "tier1_pos_cloud"
                    ? "https://esp.fbr.gov.pk:8244/FBR/v1/api/Sandbox/PostData"
                    : form.fbr_mode === "tier1_pos_ims"
                    ? "http://127.0.0.1:8524/api/IMSFiscal/GetInvoiceNumberByModel"
                    : "https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata_sb"
                }
                className="w-full font-mono text-xs h-10"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 text-gray-700 dark:text-slate-300">
                Custom Production Endpoint URL (Optional Override)
              </label>
              <GlassInput
                type="text"
                name="fbr_production_url"
                value={form.fbr_production_url || ""}
                onChange={handleChange}
                disabled={disableInputs}
                placeholder={
                  form.fbr_mode === "tier1_pos_cloud"
                    ? "https://esp.fbr.gov.pk:8244/FBR/v1/api/Live/PostData"
                    : form.fbr_mode === "tier1_pos_ims"
                    ? "http://127.0.0.1:8524/api/IMSFiscal/GetInvoiceNumberByModel"
                    : "https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata"
                }
                className="w-full font-mono text-xs h-10"
              />
            </div>
          </div>

          <div className="pt-3 border-t border-gray-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-gray-500 dark:text-slate-400">
              Verify your FBR configuration. A sandbox check stays local; a production check may
              contact the FBR gateway. The result below says whether a live call was made.
            </div>
            <button
              type="button"
              onClick={handleTestConnection}
              disabled={testing || disableInputs}
              className="px-4 py-2 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white flex items-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
            >
              {testing ? <ArrowPathIcon className="w-4 h-4 animate-spin" /> : <ShieldCheckIcon className="w-4 h-4" />}
              <span>{testing ? "Testing FBR Configuration…" : "Test FBR Connection & Verify Key"}</span>
            </button>
          </div>

          {testResult && (
            <div
              className={`p-3.5 rounded-xl border text-xs space-y-1 ${
                testResult.ok
                  ? isDark
                    ? "bg-emerald-950/40 border-emerald-700 text-emerald-200"
                    : "bg-emerald-50 border-emerald-300 text-emerald-900"
                  : isDark
                  ? "bg-rose-950/40 border-rose-700 text-rose-200"
                  : "bg-rose-50 border-rose-300 text-rose-900"
              }`}
            >
              <div className="font-bold flex items-center gap-1.5">
                {testResult.ok ? (
                  <CheckCircleIcon className="w-4 h-4 text-emerald-500 shrink-0" />
                ) : (
                  <ExclamationTriangleIcon className="w-4 h-4 text-rose-500 shrink-0" />
                )}
                <span>{testResult.message}</span>
              </div>
              {testResult.endpoint && (
                <div className="font-mono text-[11px] opacity-80">Endpoint: {testResult.endpoint}</div>
              )}
              {testResult.live_call_made === false && (
                <div className="text-[11px] opacity-80">No live FBR call was made by this check.</div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 3. Sync queue status */}
      <div className="settings-panel">
        <div className="settings-body space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-gray-200 dark:border-slate-700">
            <div>
              <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
                3. FBR Sync Queue
              </h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Invoices waiting to be reported to FBR, or that FBR rejected. Fix the error shown,
                then retry — an invoice only prints its FBR number and QR after FBR accepts it.
              </p>
            </div>
            <button
              type="button"
              onClick={handleRetryQueue}
              disabled={retryingQueue || disableInputs}
              className="px-4 py-2 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white flex items-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
            >
              {retryingQueue ? <ArrowPathIcon className="w-4 h-4 animate-spin" /> : <ArrowPathIcon className="w-4 h-4" />}
              <span>{retryingQueue ? "Retrying Queue…" : "Retry FBR Queue"}</span>
            </button>
          </div>

          {loadingStatus && !status ? (
            <p className="text-xs text-gray-500 dark:text-slate-400">Loading FBR status…</p>
          ) : status ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
                {[
                  { label: "Queued", value: counts.queued },
                  { label: "Pending", value: counts.pending },
                  { label: "Failed", value: counts.failed },
                  { label: "Synced", value: counts.synced },
                ].map((c) => (
                  <div
                    key={c.label}
                    className="p-3 rounded-xl border border-gray-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/40"
                  >
                    <div className="text-lg font-black text-gray-900 dark:text-slate-100">{c.value}</div>
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                      {c.label}
                    </div>
                  </div>
                ))}
              </div>
              <div className="text-xs text-gray-500 dark:text-slate-400">
                Mode: <span className="font-mono font-bold text-gray-700 dark:text-slate-200">{status.fbr_mode}</span>
                {" • "}Environment:{" "}
                <span className="font-mono font-bold text-gray-700 dark:text-slate-200">{status.fbr_environment}</span>
                {" • "}Endpoint: <span className="font-mono break-all">{status.endpoint}</span>
                {status.configured === false && status.missing?.length > 0 && (
                  <div className="pt-1 text-amber-600 dark:text-amber-400 font-semibold">
                    Not configured: {status.missing.join("; ")}
                  </div>
                )}
              </div>
              {status.queue?.length > 0 && (
                <div className="space-y-1.5">
                  {status.queue.slice(0, 10).map((q) => (
                    <div
                      key={q.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 text-xs"
                    >
                      <span className="font-mono font-bold">
                        {q.document_type === "sale_invoice" ? "Sale Invoice" : "Sale Return"} #{q.document_id}
                        {q.posted_number ? ` (${q.posted_number})` : ""}
                      </span>
                      <span className="font-semibold uppercase tracking-wide">{q.status}</span>
                      <span className="text-gray-500 dark:text-slate-400 truncate max-w-full">
                        {q.last_error || ""}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {pendingTotal === 0 && (
                <p className="text-xs text-gray-500 dark:text-slate-400">Queue is empty — nothing waiting for FBR.</p>
              )}
            </div>
          ) : (
            <p className="text-xs text-gray-500 dark:text-slate-400">
              FBR status is unavailable — the /api/fbr routes may not be mounted yet.
            </p>
          )}
        </div>
      </div>

      {/* 4. Cancelling / correcting an invoice already reported to FBR */}
      <div className="settings-panel">
        <div className="settings-body space-y-2">
          <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
            4. Cancelling or Correcting an FBR Invoice
          </h3>
          <p className="text-xs text-gray-500 dark:text-slate-400 leading-relaxed">
            Voiding or deleting an invoice in Karobar does <strong>not</strong> cancel it at FBR.
            A Digital Invoicing invoice reported to FBR can be cancelled in the FBR IRIS portal
            within <strong>72 hours</strong> of it being reported — log in at{" "}
            <a
              href="https://iris.fbr.gov.pk"
              target="_blank"
              rel="noopener noreferrer"
              className="font-bold underline text-emerald-700 dark:text-emerald-300"
            >
              iris.fbr.gov.pk
            </a>{" "}
            with your NTN/CNIC, open the reported invoice by its FBR Invoice Number, and cancel it
            there before the 72 hours run out. After 72 hours it can no longer be cancelled in
            IRIS; correct it with a credit/debit note (sale return) referencing the original FBR
            invoice instead. Keep the FBR Invoice Number from the invoice page or receipt handy —
            you will need it in IRIS either way.
          </p>
        </div>
      </div>
    </div>
  );
}

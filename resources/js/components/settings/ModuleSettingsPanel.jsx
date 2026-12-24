// Module Settings tab (Malik, 2026-12-24): each module's settings live
// in a Settings tab beside that module — Sale Invoices, Purchase
// Invoices, Products, Finance (Tax & FBR), Users (Security) and
// WhatsApp (email sharing). AI Assistant is its own sidebar page
// (Malik, 2026-12-25) reusing this panel; Backup & Server lives in
// Backups & Data, Customer App in Online Orders (City). Global
// Settings keeps only Business Profile, Email, Appearance, License
// and Help. This panel loads the same GET /api/settings form and saves
// ONLY its module's fields (settingsForm.js groups); the server updates
// only posted fields, so no panel can clobber another module's settings.
import { useEffect, useMemo, useRef, useState, lazy, Suspense } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { usePermissions } from "@/api/usePermissions.js";
import { useTheme } from "@/context/ThemeContext.jsx";
import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import DraftRecoveryBanner from "@/components/DraftRecoveryBanner.jsx";
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
import { isAltOrCtrlKey } from "@/utils/shortcutRegistry.js";
import {
  SETTINGS_FIELD_GROUPS,
  defaultSettingsForm,
  mapSettingsResponse,
  buildSettingsFormData,
} from "./settingsForm.js";
import { IconDownload as ArrowDownOnSquareIcon } from "@tabler/icons-react";

const SaleSystemSetting = lazy(() => import("./SaleSystemSetting.jsx"));
const LoyaltySetting = lazy(() => import("./LoyaltySetting.jsx"));
const InsuranceSetting = lazy(() => import("./InsuranceSetting.jsx"));
const HomeUseSetting = lazy(() => import("./HomeUseSetting.jsx"));
const PrinterSetting = lazy(() => import("./PrinterSetting.jsx"));
const DocumentSharingSetting = lazy(() => import("./DocumentSharingSetting.jsx"));
const PurchaseTaxFieldsSetting = lazy(() => import("./PurchaseTaxFieldsSetting.jsx"));
const PurchaseOcrSetting = lazy(() => import("./PurchaseOcrSetting.jsx"));
const PharmacyClinicalSetting = lazy(() => import("./PharmacyClinicalSetting.jsx"));
const RefillSetting = lazy(() => import("./RefillSetting.jsx"));
const ImageFinderSetting = lazy(() => import("./ImageFinderSetting.jsx"));
const AdvanceTaxSetting = lazy(() => import("./AdvanceTaxSetting.jsx"));
const ZakatSetting = lazy(() => import("./ZakatSetting.jsx"));
const FbrSetting = lazy(() => import("./FbrSetting.jsx"));
const OperatorPinSetting = lazy(() => import("./OperatorPinSetting.jsx"));
const CubeAiSetting = lazy(() => import("./CubeAiSetting.jsx"));

export const MODULE_SETTINGS_META = {
  sale: {
    title: "Sale Settings",
    subtitle: "Sale mode, currency, loyalty, insurance, Home Use, printing & PDF sharing",
  },
  purchase: {
    title: "Purchase Settings",
    subtitle: "Purchase invoice tax fields & invoice scanning (OCR)",
  },
  products: {
    title: "Product Settings",
    subtitle: "Pharmacy & Rx rules, stickers, refill reminders & Product Images finder",
  },
  finance: {
    title: "Tax & FBR Settings",
    subtitle: "FBR Digital Invoicing, Advance Tax 236H & Zakat",
  },
  ai: {
    title: "AI Assistant",
    subtitle: "Cube AI Co-Pilot & provider configuration",
  },
  security: {
    title: "Security Settings",
    subtitle: "Operator PIN for sensitive actions",
  },
};

export default function ModuleSettingsPanel({ module }) {
  const meta = MODULE_SETTINGS_META[module] || MODULE_SETTINGS_META.sale;
  const fields = SETTINGS_FIELD_GROUPS[module] || [];
  const formArrowRef = useFormArrowNavigation();
  const { theme } = useTheme();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(defaultSettingsForm);
  const [files, setFiles] = useState([]);
  const [cubeUsageSummary, setCubeUsageSummary] = useState(null);
  const saveRef = useRef(null);

  const { loading: permsLoading, canFor } = usePermissions();
  const can = useMemo(
    () =>
      typeof canFor === "function"
        ? canFor("setting")
        : { view: false, update: false },
    [canFor]
  );

  const themeColors = useMemo(
    () => ({
      primary: theme?.primary_color || "#3b82f6",
      primaryHover: theme?.primary_hover || "#2563eb",
      primaryLight: theme?.primary_light || "#dbeafe",
      secondary: theme?.secondary_color || "#8b5cf6",
      secondaryHover: theme?.secondary_hover || "#7c3aed",
      secondaryLight: theme?.secondary_light || "#ede9fe",
      emerald: theme?.success_color || "#10b981",
      emeraldHover: "#059669",
      emeraldLight: "#d1fae5",
    }),
    [theme]
  );

  useEffect(() => {
    if (permsLoading) return;
    if (!can.view) {
      setLoading(false);
      return;
    }
    (async () => {
      try {
        setLoading(true);
        const { data } = await axios.get("/api/settings");
        setForm(mapSettingsResponse(data));
        if (data.cube_usage_summary) setCubeUsageSummary(data.cube_usage_summary);
        setFiles(
          data.logo_url
            ? [{ source: data.logo_url, options: { type: "remote" } }]
            : []
        );
      } catch (err) {
        toast.error(
          err?.response?.status === 403
            ? "You do not have permission to view settings."
            : "Failed to load settings"
        );
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading, can.view]);

  const guard = useDirtyFormGuard({
    id: `settings-${module}`,
    label: meta.title,
    value: form,
    setValue: (snap) => {
      if (snap) setForm((prev) => ({ ...prev, ...snap }));
    },
    ready: !loading,
    snapshotFilter: (snap) => {
      const { smtp_password, whatsapp_access_token, cube_groq_api_key, cube_gemini_api_key, ...rest } = snap || {};
      return rest;
    },
  });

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
      const fd = buildSettingsFormData(form, fields);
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
        logo_url: data?.logo_url || prev.logo_url || null,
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
        fbr_bearer_token: "",
        clear_fbr_bearer_token: false,
      }));
      if (data?.cube_usage_summary) setCubeUsageSummary(data.cube_usage_summary);
      toast.success(`${meta.title} saved successfully`);
      guard.markClean();
      window.dispatchEvent(new CustomEvent("settingsChanged"));
    } catch (error) {
      if (error.response?.status === 422 && error.response.data?.errors) {
        Object.values(error.response.data.errors).forEach((messages) =>
          messages.forEach((msg) => toast.error(msg))
        );
      } else {
        toast.error(
          error?.response?.data?.message ||
            error?.response?.data?.error ||
            "Failed to save settings"
        );
      }
    } finally {
      setSaving(false);
    }
  };
  saveRef.current = handleSave;

  // Alt+S saves this module's settings (same shortcut as global Settings).
  useEffect(() => {
    const onKey = (e) => {
      if (isAltOrCtrlKey(e, "s")) {
        e.preventDefault();
        saveRef.current?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (permsLoading || loading) {
    return <div className="p-6 text-sm text-slate-500">Loading {meta.title}…</div>;
  }
  if (!can.view) {
    return (
      <div className="settings-page">
        <p className="settings-hint">You do not have permission to view settings.</p>
      </div>
    );
  }

  const disableInputs = !can.update || saving;
  const saveButton = (
    <button
      type="button"
      onClick={handleSave}
      disabled={!can.update || saving}
      className="products-action products-action-primary theme-btn-primary"
      title={can.update ? "Save (Alt+S)" : "You lack update permission"}
      data-module-settings-save={module}
    >
      <ArrowDownOnSquareIcon className="w-4 h-4" />
      <span>{saving ? "Saving…" : can.update ? "Save Settings" : "Save Disabled"}</span>
    </button>
  );

  return (
    <div className="settings-page" data-module-settings={module}>
      <DraftRecoveryBanner guard={guard} />
      <div className="settings-panel">
        <div className="settings-heading">
          <div className="min-w-0">
            <h2 className="settings-title">{meta.title}</h2>
            <p className="settings-subtitle">{meta.subtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">{saveButton}</div>
        </div>
      </div>

      <div ref={formArrowRef} className="settings-main-col space-y-5 w-full min-w-0">
        <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading…</div>}>
          {module === "sale" && (
            <div className="space-y-4">
              <SaleSystemSetting
                form={form}
                handleSaleSystemChange={(e) =>
                  setForm((s) => ({ ...s, sale_system: e.target.value }))
                }
                handleShopTypeChange={(e) =>
                  setForm((s) => ({ ...s, shop_type: e.target.value }))
                }
                handleChange={handleChange}
                disableInputs={disableInputs}
                themeColors={themeColors}
              />
              <LoyaltySetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <InsuranceSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <HomeUseSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <PrinterSetting
                form={form}
                handleChange={handleChange}
                disableInputs={disableInputs}
                saving={saving}
                handleSave={handleSave}
                themeColors={themeColors}
                emeraldTextColor="#ffffff"
              />
              <DocumentSharingSetting
                form={form}
                setForm={setForm}
                handleChange={handleChange}
                handleSave={handleSave}
                saving={saving}
                disableInputs={disableInputs}
                initialSubTab="pdf_design"
                onlySubTabs={["pdf_design"]}
                files={files}
                setFiles={setFiles}
              />
            </div>
          )}

          {module === "purchase" && (
            <div className="space-y-4">
              <PurchaseTaxFieldsSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <PurchaseOcrSetting form={form} setForm={setForm} disableInputs={disableInputs} />
            </div>
          )}

          {module === "products" && (
            <div className="space-y-4">
              <PharmacyClinicalSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <RefillSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <ImageFinderSetting disableInputs={disableInputs} />
            </div>
          )}

          {module === "finance" && (
            <div className="space-y-4">
              <AdvanceTaxSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <ZakatSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <FbrSetting form={form} setForm={setForm} handleChange={handleChange} disableInputs={disableInputs} />
            </div>
          )}

          {module === "ai" && (
            <CubeAiSetting
              form={form}
              setForm={setForm}
              handleChange={handleChange}
              disableInputs={disableInputs}
              usageSummary={cubeUsageSummary}
            />
          )}

          {module === "security" && (
            <OperatorPinSetting form={form} setForm={setForm} disableInputs={disableInputs} />
          )}

        </Suspense>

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
      </div>
    </div>
  );
}

import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import DraftRecoveryBanner from "@/components/DraftRecoveryBanner.jsx";
import { useEffect, useRef, useState, useMemo, lazy, Suspense } from "react";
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

import { IconDownload as ArrowDownOnSquareIcon, IconSettings as CogIcon, IconPrinter as PrinterIcon, IconFileText as DocumentTextIcon, IconMenu2 as Bars3Icon, IconShoppingCart as ShoppingCartIcon, IconSparkles as SparklesIcon, IconKey as KeyIcon, IconFlask as BeakerIcon, IconServer2 as ServerStackIcon, IconBook as BookOpenIcon, IconSearch as MagnifyingGlassIcon, IconDeviceMobile as DevicePhoneMobileIcon } from "@tabler/icons-react";

// Setting tab components — lazy (Perf Batch 5): opening Settings parses
// only the shell + the active tab, not all eleven tabs. Tab ids, hash
// routing, search and roving-tab keyboard behaviour are unchanged.
const GeneralSetting = lazy(() => import("@/components/settings/GeneralSetting.jsx"));
const SaleSystemSetting = lazy(() => import("@/components/settings/SaleSystemSetting.jsx"));
const ThemeSetting = lazy(() => import("@/components/settings/ThemeSetting.jsx"));
const PrinterSetting = lazy(() => import("@/components/settings/PrinterSetting.jsx"));
const ServerDashboard = lazy(() => import("@/pages/ServerDashboard.jsx"));
const UserManual = lazy(() => import("@/pages/UserManual.jsx"));
const DocumentSharingSetting = lazy(() => import("@/components/settings/DocumentSharingSetting.jsx"));
const CubeAiSetting = lazy(() => import("@/components/settings/CubeAiSetting.jsx"));
const ImageFinderSetting = lazy(() => import("@/components/settings/ImageFinderSetting.jsx"));
const LicenseSetting = lazy(() => import("@/components/settings/LicenseSetting.jsx"));
const OperatorPinSetting = lazy(() => import("@/components/settings/OperatorPinSetting.jsx"));
const PharmacyClinicalSetting = lazy(() => import("@/components/settings/PharmacyClinicalSetting.jsx"));
const FbrSetting = lazy(() => import("@/components/settings/FbrSetting.jsx"));
const LoyaltySetting = lazy(() => import("@/components/settings/LoyaltySetting.jsx"));
const InsuranceSetting = lazy(() => import("@/components/settings/InsuranceSetting.jsx"));
const HomeUseSetting = lazy(() => import("@/components/settings/HomeUseSetting.jsx"));
const PurchaseTaxFieldsSetting = lazy(() => import("@/components/settings/PurchaseTaxFieldsSetting.jsx"));
const PurchaseOcrSetting = lazy(() => import("@/components/settings/PurchaseOcrSetting.jsx"));
const AdvanceTaxSetting = lazy(() => import("@/components/settings/AdvanceTaxSetting.jsx"));
const ZakatSetting = lazy(() => import("@/components/settings/ZakatSetting.jsx"));
const RefillSetting = lazy(() => import("@/components/settings/RefillSetting.jsx"));
const CustomerAppSetting = lazy(() => import("@/components/settings/CustomerAppSetting.jsx"));
import {
  DEFAULT_CLOSING_NOTE_EN,
  DEFAULT_CLOSING_NOTE_UR,
  DEFAULT_WHATSAPP_MESSAGE_EN,
  DEFAULT_WHATSAPP_MESSAGE_UR,
  DEFAULT_STICKER_CONFIG,
} from "@/utils/settingsDefaults.js";
import { parseZakatSettings } from "@/utils/zakat.js";
import { parseAdvanceTaxSettings } from "@/utils/advanceTax.js";
import { DEFAULT_REFILL_TEMPLATE, parseRefillSettings } from "@/utils/refill.js";
import { DEFAULT_LOYALTY_WHATSAPP_TEMPLATE, parseExcludedCategoryIds, parseLoyaltySettings } from "@/utils/loyalty.js";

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
const SETTING_GROUPS = [
  {
    groupLabel: "Shop",
    items: [
      { id: "general", label: "Business Profile", subtitle: "Business identity, contact & logo", icon: CogIcon,
        keywords: "store shop name logo address phone contact drug licence license ntn strn bank qr profile identity" },
      { id: "sale", label: "Sales & POS", subtitle: "Sale mode, industry, currency & loyalty points", icon: ShoppingCartIcon,
        keywords: "sales pos retail wholesale currency rupee shop type industry billing counter loyalty points rewards redeem earn customer insurance tpa claim copay payer policy home personal use drawings family staff sample hu" },
      { id: "pharmacy_clinical", label: "Pharmacy & Compliance", subtitle: "Rx enforcement, prescriptions, stickers & cold chain", icon: BeakerIcon,
        keywords: "pharmacy rx prescription enforcement controlled doctor patient sticker dosage cold chain fridge interaction clinical compliance allergy allergies pregnancy refill reminder chronic repeat medicine" },
      { id: "customer-app", label: "Customer App", subtitle: "Online ordering, catalogue, delivery & pickup", icon: DevicePhoneMobileIcon,
        keywords: "customer app online order ordering catalogue catalog publish delivery pickup cod cash on delivery retail shop profile branding blocklist anti abuse banner banners offer offers deals home screen merchandising promise category order tiles" },
    ],
  },
  {
    groupLabel: "Documents",
    items: [
      { id: "printer", label: "Printing & PDF Sharing", subtitle: "Receipts, A4 templates & shared PDF design", icon: PrinterIcon,
        keywords: "print printer thermal receipt a4 template paper width margin calibration label pdf sharing share email smtp whatsapp message closing note document send" },
    ],
  },
  {
    groupLabel: "Compliance & Access",
    items: [
      { id: "fbr", label: "Tax & FBR", subtitle: "FBR Digital Invoicing / POS sync & retry queue", icon: DocumentTextIcon,
        keywords: "tax fbr fiscal fiscalization digital invoicing pos ntn strn hs code scenario sync 236h advance tax atl filer cpr withholding ocr scan photo purchase invoice" },
      { id: "operator-pin", label: "Users & Security", subtitle: "4-digit staff codes for sensitive actions", icon: KeyIcon,
        keywords: "users security operator pin staff password code discount void drawer permission" },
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
      { id: "cube", label: "AI Assistant", subtitle: "Cube AI Co-Pilot, Image Finder & provider configuration", icon: SparklesIcon,
        keywords: "ai assistant cube groq gemini provider model api key copilot image finder photo picture product brand logo missing" },
      { id: "user-manual", label: "Help", subtitle: "In-app documentation & guides", icon: BookOpenIcon,
        keywords: "help manual guide training documentation how to tutorial" },
    ],
  },
];


const ALL_TABS = SETTING_GROUPS.flatMap((g) => g.items);

function resolveHashDestination(rawHash) {
  const hash = String(rawHash || "")
    .replace("#", "")
    .trim()
    .toLowerCase();
  if (hash === "whatsapp") {
    // Connection setup lives on the WhatsApp page now — old links land there.
    return { redirect: "/whatsapp?tab=settings" };
  }
  if (hash === "smtp" || hash === "email") {
    return { tab: "printer", subTab: "smtp" };
  }
  if (hash === "sharing" || hash === "pdf") {
    return { tab: "printer", subTab: "pdf_design" };
  }
  if (hash === "print-previews") {
    return { tab: "printer", subTab: "pdf_design" };
  }
  if (ALL_TABS.some((t) => t.id === hash)) {
    return { tab: hash, subTab: "pdf_design" };
  }
  return null;
}

export default function Setting() {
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
      : { tab: "general", subTab: "pdf_design" };

  const [activeTab, setActiveTab] = useState(initialDest.tab);
  const [sharingSubTab, setSharingSubTab] = useState(initialDest.subTab);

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

  const [form, setForm] = useState({
    store_name: "",
    phone_number: "",
    address: "",
    license_number: "",
    retail_license_number: "",
    wholesale_license_number: "",
    note: "",
    note_en: DEFAULT_CLOSING_NOTE_EN,
    note_ur: DEFAULT_CLOSING_NOTE_UR,
    whatsapp_message_en: DEFAULT_WHATSAPP_MESSAGE_EN,
    whatsapp_message_ur: DEFAULT_WHATSAPP_MESSAGE_UR,
    printer_type: "thermal",
    thermal_template: "standard",
    a4_template: "standard",
    drug_licence_no: "",
    ntn_no: "",
    strn_no: "",
    bank_details: "",
    payment_qr_text: "",
    print_paper_width_mm: 0,
    print_margin_left_mm: 0,
    print_margin_right_mm: 0,
    print_margin_top_mm: 0,
    print_margin_bottom_mm: 6,
    print_font_scale: 100,
    print_scale_mode: "noscale",
    print_contrast_mode: "normal",
    print_show_logo: true,
    print_paper_size_mm: 0,
    print_left_offset_mm: 0,
    print_geometry_version: 2,
    print_printer_device: "",
    print_calibration_json: null,
    share_paper_size: "a4",
    share_show_logo: true,
    logo_url: null,
    remove_logo: false,
    navigation_style: "sidebar",
    sale_system: "retail_wholesale",
    shop_type: "pharmacy",
    currency_code: "PKR",
    currency_symbol: "Rs.",
    currency_position: "before",
    currency_decimal_places: 2,
    smtp_enabled: false,
    smtp_host: "",
    smtp_port: 587,
    smtp_username: "",
    smtp_password: "",
    smtp_encryption: "tls",
    smtp_from_address: "",
    smtp_from_name: "",
    whatsapp_enabled: false,
    whatsapp_provider: "local_agent",
    whatsapp_access_token: "",
    whatsapp_phone_number_id: "",
    whatsapp_business_account_id: "",
    whatsapp_api_version: "v21.0",
    whatsapp_api_url: "",
    whatsapp_default_country_code: "92",
    whatsapp_template_name: "",
    whatsapp_template_language: "en_US",
    whatsapp_auto_fallback: true,
    whatsapp_media_retention_days: 90,
    cube_ai_enabled: true,
    cube_groq_enabled: true,
    cube_groq_api_key: "",
    cube_groq_model: "llama-3.3-70b-versatile",
    cube_groq_daily_limit: 250,
    cube_gemini_enabled: true,
    cube_gemini_api_key: "",
    cube_gemini_model: "gemini-3.8-flash",
    cube_gemini_daily_limit: 250,
    enable_dosage_stickers: true,
    enable_prescription_attachments: true,
    enable_drug_interaction_warnings: true,
    enable_cold_chain_log: true,
    rx_enforcement_mode: "off",
    clinical_check_mode: "off",
    dosage_sticker_config: DEFAULT_STICKER_CONFIG,
    require_operator_pin: false,
    operator_pin_auto_submit: true,
    operator_pin_modules: [
      "sale_invoice", "purchase_invoice", "sale_return", "purchase_return",
      "discount", "credit", "void", "drawer",
    ],
    fbr_enabled: false,
    fbr_environment: "sandbox",
    fbr_mode: "digital_invoicing",
    fbr_bearer_token: "",
    clear_fbr_bearer_token: false,
    fbr_pos_id: "",
    fbr_seller_ntn: "",
    fbr_seller_strn: "",
    fbr_seller_province: "Punjab",
    fbr_sandbox_url: "",
    fbr_production_url: "",
    fbr_default_hs_code: "3004.9099",
    fbr_default_sale_type: "Goods at standard rate (default)",
    fbr_default_rate: "18%",
    fbr_default_uom: "Numbers, pieces, units",
    fbr_scenario_id: "SN001",
    fbr_pos_fee_enabled: false,
    fbr_pos_fee_amount: 1,
    fbr_auto_sync: true,
    loyalty_enabled: false,
    loyalty_earn_rs_per_point: 100,
    loyalty_point_value: 1,
    loyalty_expiry_months: 12,
    loyalty_min_redeem_points: 100,
    loyalty_max_redeem_percent: 50,
    loyalty_exclude_controlled: true,
    loyalty_excluded_category_ids: [],
    loyalty_whatsapp_template: DEFAULT_LOYALTY_WHATSAPP_TEMPLATE,
    insurance_enabled: false,
    home_issue_pin_threshold: 2000,
    advance_tax_enabled: false,
    purchase_ocr_enabled: false,
    purchase_tax_fields_enabled: true, purchase_tax_gst_default:true,purchase_tax_further_default:true,purchase_tax_adv_default:true,purchase_tax_fed_default:true,purchase_tax_wht_default:true,
    advance_tax_shop_atl: false,
    advance_tax_atl_rate: 0.5,
    advance_tax_non_atl_rate: 2.5,
    advance_tax_wholesale_mode: "charge",
    advance_tax_purchase_record: true,
    zakat_enabled: false,
    zakat_valuation_basis: "retail",
    zakat_nisab_basis: "silver",
    zakat_silver_price_per_tola: 0,
    zakat_gold_price_per_tola: 0,
    zakat_metal_price_date: "",
    zakat_metal_price_source: "",
    zakat_doubtful_percent: 0,
    zakat_liabilities_mode: "due_12m",
    zakat_include_advance_tax: false,
    zakat_anniversary_type: "hijri",
    zakat_anniversary_date: "",
    refill_enabled: false,
    refill_exclude_controlled: true,
    refill_exclude_antibiotics: true,
    refill_default_cycle_days: 30,
    refill_reminder_lead_days: 3,
    refill_whatsapp_template: DEFAULT_REFILL_TEMPLATE,
  });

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
        setSharingSubTab(dest.subTab);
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
      const rawNote = data.note ?? "";
      const hasUrduInSavedNote = /[\u0600-\u06FF]/.test(rawNote);
      const resolvedNoteEn =
        data.note_en !== null && data.note_en !== undefined
          ? data.note_en
          : !hasUrduInSavedNote && rawNote !== ""
          ? rawNote
          : DEFAULT_CLOSING_NOTE_EN;
      const resolvedNoteUr =
        data.note_ur !== null && data.note_ur !== undefined
          ? data.note_ur
          : hasUrduInSavedNote && rawNote !== ""
          ? rawNote
          : DEFAULT_CLOSING_NOTE_UR;

      setForm({
        store_name: data.store_name || "",
        phone_number: data.phone_number || "",
        address: data.address || "",
        license_number: data.license_number || "",
        retail_license_number: data.retail_license_number || data.license_number || "",
        wholesale_license_number: data.wholesale_license_number || "",
        note: rawNote,
        note_en: resolvedNoteEn,
        note_ur: resolvedNoteUr,
        whatsapp_message_en:
          data.whatsapp_message_en !== null && data.whatsapp_message_en !== undefined
            ? data.whatsapp_message_en
            : DEFAULT_WHATSAPP_MESSAGE_EN,
        whatsapp_message_ur:
          data.whatsapp_message_ur !== null && data.whatsapp_message_ur !== undefined
            ? data.whatsapp_message_ur
            : DEFAULT_WHATSAPP_MESSAGE_UR,
        printer_type: data.printer_type || "thermal",
        thermal_template: data.thermal_template || "standard",
        a4_template: data.a4_template || "standard",
        drug_licence_no: data.drug_licence_no || "",
        ntn_no: data.ntn_no || "",
        strn_no: data.strn_no || "",
        bank_details: data.bank_details || "",
        payment_qr_text: data.payment_qr_text || "",
        print_paper_width_mm: Number(data.print_paper_width_mm ?? 0),
        print_margin_left_mm: Number(data.print_margin_left_mm ?? 0),
        print_margin_right_mm: Number(data.print_margin_right_mm ?? 0),
        print_margin_top_mm: Number(data.print_margin_top_mm ?? 0),
        print_margin_bottom_mm: Number(data.print_margin_bottom_mm ?? 6),
        print_font_scale: Number(data.print_font_scale ?? 100),
        print_scale_mode: data.print_scale_mode || "noscale",
        print_contrast_mode: data.print_contrast_mode || "normal",
        print_show_logo:
          data.print_show_logo !== undefined && data.print_show_logo !== null
            ? Boolean(Number(data.print_show_logo))
            : true,
        print_paper_size_mm: Number(data.print_paper_size_mm ?? 0),
        print_left_offset_mm: Number(data.print_left_offset_mm ?? 0),
        print_geometry_version: Number(data.print_geometry_version ?? 2),
        print_printer_device: data.print_printer_device || "",
        print_calibration_json: data.print_calibration_json ?? null,
        share_paper_size: data.share_paper_size || "a4",
        share_show_logo:
          data.share_show_logo !== undefined && data.share_show_logo !== null
            ? Boolean(data.share_show_logo)
            : true,
        logo_url: data.logo_url || null,
        remove_logo: false,
        navigation_style: data.navigation_style || "sidebar",
        sale_system: data.sale_system || "retail_wholesale",
        shop_type: data.shop_type || "pharmacy",
        currency_code: data.currency_code || "PKR",
        currency_symbol: data.currency_symbol || "Rs.",
        currency_position: data.currency_position || "before",
        currency_decimal_places:
          data.currency_decimal_places !== undefined
            ? Number(data.currency_decimal_places)
            : 2,
        smtp_enabled: Boolean(data.smtp_enabled),
        smtp_host: data.smtp_host || "",
        smtp_port:
          data.smtp_port !== undefined && data.smtp_port !== null
            ? Number(data.smtp_port)
            : 587,
        smtp_username: data.smtp_username || "",
        smtp_password: data.smtp_password || "",
        smtp_encryption: data.smtp_encryption || "tls",
        smtp_from_address: data.smtp_from_address || "",
        smtp_from_name: data.smtp_from_name || "",
        whatsapp_enabled: Boolean(data.whatsapp_enabled),
        whatsapp_provider: data.whatsapp_provider || "local_agent",
        whatsapp_access_token: data.whatsapp_access_token || "",
        whatsapp_phone_number_id: data.whatsapp_phone_number_id || "",
        whatsapp_business_account_id: data.whatsapp_business_account_id || "",
        whatsapp_api_version: data.whatsapp_api_version || "v21.0",
        whatsapp_api_url: data.whatsapp_api_url || "",
        whatsapp_default_country_code: data.whatsapp_default_country_code || "92",
        whatsapp_template_name: data.whatsapp_template_name || "",
        whatsapp_template_language: data.whatsapp_template_language || "en_US",
        whatsapp_auto_fallback:
          data.whatsapp_auto_fallback !== undefined
            ? Boolean(data.whatsapp_auto_fallback)
            : true,
        whatsapp_media_retention_days:
          data.whatsapp_media_retention_days !== undefined &&
          data.whatsapp_media_retention_days !== null
            ? Number(data.whatsapp_media_retention_days)
            : 90,
        cube_ai_enabled:
          data.cube_ai_enabled !== undefined ? Boolean(data.cube_ai_enabled) : true,
        cube_groq_enabled:
          data.cube_groq_enabled !== undefined ? Boolean(data.cube_groq_enabled) : true,
        cube_groq_api_key: data.cube_groq_api_key || "",
        cube_groq_model: data.cube_groq_model || "llama-3.3-70b-versatile",
        cube_groq_daily_limit:
          data.cube_groq_daily_limit !== undefined && data.cube_groq_daily_limit !== null
            ? Number(data.cube_groq_daily_limit)
            : 250,
        cube_gemini_enabled:
          data.cube_gemini_enabled !== undefined
            ? Boolean(data.cube_gemini_enabled)
            : true,
        cube_gemini_api_key: data.cube_gemini_api_key || "",
        cube_gemini_model: data.cube_gemini_model || "gemini-3.8-flash",
        cube_gemini_daily_limit:
          data.cube_gemini_daily_limit !== undefined &&
          data.cube_gemini_daily_limit !== null
            ? Number(data.cube_gemini_daily_limit)
            : 250,
        enable_dosage_stickers: data.enable_dosage_stickers !== undefined && data.enable_dosage_stickers !== null ? Boolean(data.enable_dosage_stickers) : true,
        enable_prescription_attachments: data.enable_prescription_attachments !== undefined && data.enable_prescription_attachments !== null ? Boolean(data.enable_prescription_attachments) : true,
        enable_drug_interaction_warnings: data.enable_drug_interaction_warnings !== undefined && data.enable_drug_interaction_warnings !== null ? Boolean(data.enable_drug_interaction_warnings) : true,
        enable_cold_chain_log: data.enable_cold_chain_log !== undefined && data.enable_cold_chain_log !== null ? Boolean(data.enable_cold_chain_log) : true,
        rx_enforcement_mode: ["off", "warn", "enforce"].includes(data.rx_enforcement_mode) ? data.rx_enforcement_mode : "off",
        clinical_check_mode: ["off", "warn", "enforce"].includes(data.clinical_check_mode) ? data.clinical_check_mode : "off",
        dosage_sticker_config: (() => {
          if (!data.dosage_sticker_config) return DEFAULT_STICKER_CONFIG;
          try {
            const parsed = typeof data.dosage_sticker_config === "string"
              ? JSON.parse(data.dosage_sticker_config)
              : data.dosage_sticker_config;
            return { ...DEFAULT_STICKER_CONFIG, ...(parsed || {}) };
          } catch {
            return DEFAULT_STICKER_CONFIG;
          }
        })(),
        require_operator_pin: Boolean(Number(data.require_operator_pin ?? 0)),
        operator_pin_auto_submit: data.operator_pin_auto_submit === undefined
          ? true
          : Boolean(Number(data.operator_pin_auto_submit)),
        operator_pin_modules: Array.isArray(data.operator_pin_modules)
          ? data.operator_pin_modules
          : ["sale_invoice", "purchase_invoice", "sale_return", "purchase_return",
             "discount", "credit", "void", "drawer"],
        fbr_enabled: Boolean(Number(data.fbr_enabled ?? 0)),
        fbr_environment: data.fbr_environment || "sandbox",
        fbr_mode: data.fbr_mode || "digital_invoicing",
        fbr_bearer_token: "",
        clear_fbr_bearer_token: false,
        fbr_pos_id: data.fbr_pos_id || "",
        fbr_seller_ntn: data.fbr_seller_ntn || "",
        fbr_seller_strn: data.fbr_seller_strn || "",
        fbr_seller_province: data.fbr_seller_province || "Punjab",
        fbr_sandbox_url: data.fbr_sandbox_url || "",
        fbr_production_url: data.fbr_production_url || "",
        fbr_default_hs_code: data.fbr_default_hs_code || "3004.9099",
        fbr_default_sale_type: data.fbr_default_sale_type || "Goods at standard rate (default)",
        fbr_default_rate: data.fbr_default_rate || "18%",
        fbr_default_uom: data.fbr_default_uom || "Numbers, pieces, units",
        fbr_scenario_id: data.fbr_scenario_id || "SN001",
        fbr_pos_fee_enabled: Boolean(Number(data.fbr_pos_fee_enabled ?? 0)),
        fbr_pos_fee_amount: Number(data.fbr_pos_fee_amount ?? 1),
        fbr_auto_sync: data.fbr_auto_sync === undefined ? true : Boolean(Number(data.fbr_auto_sync)),
        ...(() => {
          const l = parseLoyaltySettings(data);
          return {
            loyalty_enabled: l.enabled,
            loyalty_earn_rs_per_point: l.earnRsPerPoint,
            loyalty_point_value: l.pointValue,
            loyalty_expiry_months: l.expiryMonths,
            loyalty_min_redeem_points: l.minRedeemPoints,
            loyalty_max_redeem_percent: l.maxRedeemPercent,
            loyalty_exclude_controlled: l.excludeControlled,
            loyalty_excluded_category_ids: l.excludedCategoryIds,
            loyalty_whatsapp_template: l.whatsappTemplate,
            insurance_enabled: data.insurance_enabled === true || data.insurance_enabled === 1 || data.insurance_enabled === "1",
            home_issue_pin_threshold: Number(data.home_issue_pin_threshold ?? 2000),
            ...(() => { const a = parseAdvanceTaxSettings(data); return {
              advance_tax_enabled: a.enabled,
              purchase_ocr_enabled: data.purchase_ocr_enabled===undefined?false:Boolean(Number(data.purchase_ocr_enabled)),
              purchase_tax_fields_enabled: data.purchase_tax_fields_enabled===undefined?true:Boolean(Number(data.purchase_tax_fields_enabled)),
              purchase_tax_gst_default: data.purchase_tax_gst_default===undefined?true:Boolean(Number(data.purchase_tax_gst_default)),
              purchase_tax_further_default: data.purchase_tax_further_default===undefined?true:Boolean(Number(data.purchase_tax_further_default)),
              purchase_tax_adv_default: data.purchase_tax_adv_default===undefined?true:Boolean(Number(data.purchase_tax_adv_default)),
              purchase_tax_fed_default: data.purchase_tax_fed_default===undefined?true:Boolean(Number(data.purchase_tax_fed_default)),
              purchase_tax_wht_default: data.purchase_tax_wht_default===undefined?true:Boolean(Number(data.purchase_tax_wht_default)),
              advance_tax_shop_atl: a.shopAtl,
              advance_tax_atl_rate: a.atlRate,
              advance_tax_non_atl_rate: a.nonAtlRate,
              advance_tax_wholesale_mode: a.wholesaleMode,
              advance_tax_purchase_record: a.purchaseRecord,
            }; })(),
            ...(() => { const z = parseZakatSettings(data); return {
              zakat_enabled: z.enabled,
              zakat_valuation_basis: z.valuationBasis,
              zakat_nisab_basis: z.nisabBasis,
              zakat_silver_price_per_tola: z.silverPricePerTola,
              zakat_gold_price_per_tola: z.goldPricePerTola,
              zakat_metal_price_date: z.metalPriceDate || "",
              zakat_metal_price_source: z.metalPriceSource || "",
              zakat_doubtful_percent: z.doubtfulPercent,
              zakat_liabilities_mode: z.liabilitiesMode,
              zakat_include_advance_tax: z.includeAdvanceTax,
              zakat_anniversary_type: z.anniversaryType,
              zakat_anniversary_date: z.anniversaryDate || "",
            }; })(),
            ...(() => { const r = parseRefillSettings(data); return {
              refill_enabled: r.enabled,
              refill_exclude_controlled: r.excludeControlled,
              refill_exclude_antibiotics: r.excludeAntibiotics,
              refill_default_cycle_days: r.defaultCycleDays,
              refill_reminder_lead_days: r.reminderLeadDays,
              refill_whatsapp_template: r.whatsappTemplate,
            }; })(),
          };
        })(),
      });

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

  const handleSaleSystemChange = (e) => {
    const { value } = e.target;
    setForm((s) => ({ ...s, sale_system: value }));
  };

  const handleShopTypeChange = (e) => {
    const { value } = e.target;
    setForm((s) => ({ ...s, shop_type: value }));
  };

  const handleSave = async () => {
    if (!can.update) {
      toast.error("You do not have permission to update settings.");
      return;
    }
    try {
      setSaving(true);
      const fd = new FormData();
      fd.append("store_name", form.store_name || "");
      fd.append("phone_number", form.phone_number || "");
      fd.append("address", form.address || "");
      fd.append("license_number", form.license_number || "");
      fd.append("retail_license_number", form.retail_license_number || "");
      fd.append("wholesale_license_number", form.wholesale_license_number || "");
      fd.append("note", form.note ?? "");
      fd.append("note_en", form.note_en ?? "");
      fd.append("note_ur", form.note_ur ?? "");
      fd.append("whatsapp_message_en", form.whatsapp_message_en ?? "");
      fd.append("whatsapp_message_ur", form.whatsapp_message_ur ?? "");
      fd.append("printer_type", form.printer_type || "a4");
      fd.append("thermal_template", form.thermal_template || "standard");
      fd.append("a4_template", form.a4_template || "standard");
      fd.append("drug_licence_no", form.drug_licence_no ?? "");
      fd.append("ntn_no", form.ntn_no ?? "");
      fd.append("strn_no", form.strn_no ?? "");
      fd.append("bank_details", form.bank_details ?? "");
      fd.append("payment_qr_text", form.payment_qr_text ?? "");
      fd.append("print_paper_width_mm", String(form.print_paper_width_mm ?? 0));
      fd.append("print_margin_left_mm", String(form.print_margin_left_mm ?? 0));
      fd.append("print_margin_right_mm", String(form.print_margin_right_mm ?? 0));
      fd.append("print_margin_top_mm", String(form.print_margin_top_mm ?? 0));
      fd.append("print_margin_bottom_mm", String(form.print_margin_bottom_mm ?? 6));
      fd.append("print_font_scale", String(form.print_font_scale ?? 100));
      fd.append("print_scale_mode", form.print_scale_mode || "noscale");
      fd.append("print_contrast_mode", form.print_contrast_mode || "normal");
      fd.append("print_show_logo", form.print_show_logo !== false ? "1" : "0");
      fd.append("print_paper_size_mm", String(form.print_paper_size_mm ?? 0));
      fd.append("print_left_offset_mm", String(form.print_left_offset_mm ?? 0));
      fd.append("print_geometry_version", "2");
      fd.append("print_printer_device", form.print_printer_device || "");
      if (form.print_calibration_json !== undefined && form.print_calibration_json !== null) {
        fd.append("print_calibration_json",
          typeof form.print_calibration_json === "string"
            ? form.print_calibration_json : JSON.stringify(form.print_calibration_json));
      }
      fd.append("share_paper_size", form.share_paper_size || "a4");
      fd.append("share_show_logo", form.share_show_logo !== false ? "1" : "0");
      fd.append("navigation_style", form.navigation_style || "sidebar");
      fd.append("sale_system", form.sale_system || "retail_wholesale");
      fd.append("shop_type", form.shop_type || "pharmacy");
      fd.append("currency_code", form.currency_code || "PKR");
      fd.append("currency_symbol", form.currency_symbol || "Rs.");
      fd.append("currency_position", form.currency_position || "before");
      fd.append("currency_decimal_places", String(form.currency_decimal_places ?? 2));
      fd.append("smtp_enabled", form.smtp_enabled ? "1" : "0");
      fd.append("smtp_host", form.smtp_host || "");
      fd.append("smtp_port", String(form.smtp_port || 587));
      fd.append("smtp_username", form.smtp_username || "");
      fd.append("smtp_password", form.smtp_password || "");
      fd.append("smtp_encryption", form.smtp_encryption || "tls");
      fd.append("smtp_from_address", form.smtp_from_address || "");
      fd.append("smtp_from_name", form.smtp_from_name || "");
      // WhatsApp connection fields are NOT posted from Settings — they are
      // edited on the WhatsApp page's Settings tab (posting the copies
      // loaded here could clobber newer values saved there).
      fd.append("cube_ai_enabled", form.cube_ai_enabled ? "1" : "0");
      fd.append("cube_groq_enabled", form.cube_groq_enabled ? "1" : "0");
      fd.append("cube_groq_api_key", form.cube_groq_api_key || "");
      fd.append("cube_groq_model", form.cube_groq_model || "llama-3.3-70b-versatile");
      fd.append("cube_groq_daily_limit", String(form.cube_groq_daily_limit ?? 250));
      fd.append("cube_gemini_enabled", form.cube_gemini_enabled ? "1" : "0");
      fd.append("cube_gemini_api_key", form.cube_gemini_api_key || "");
      fd.append("cube_gemini_model", form.cube_gemini_model || "gemini-3.8-flash");
      fd.append("cube_gemini_daily_limit", String(form.cube_gemini_daily_limit ?? 250));
      fd.append("enable_dosage_stickers", form.enable_dosage_stickers !== false ? "1" : "0");
      fd.append("enable_prescription_attachments", form.enable_prescription_attachments !== false ? "1" : "0");
      fd.append("enable_drug_interaction_warnings", form.enable_drug_interaction_warnings !== false ? "1" : "0");
      fd.append("enable_cold_chain_log", form.enable_cold_chain_log !== false ? "1" : "0");
      fd.append("rx_enforcement_mode", ["off", "warn", "enforce"].includes(form.rx_enforcement_mode) ? form.rx_enforcement_mode : "off");
      fd.append("clinical_check_mode", ["off", "warn", "enforce"].includes(form.clinical_check_mode) ? form.clinical_check_mode : "off");
      fd.append("dosage_sticker_config", JSON.stringify(form.dosage_sticker_config || DEFAULT_STICKER_CONFIG));
      fd.append("require_operator_pin", form.require_operator_pin ? "1" : "0");
      fd.append("operator_pin_auto_submit", form.operator_pin_auto_submit !== false ? "1" : "0");
      fd.append("operator_pin_modules", JSON.stringify(form.operator_pin_modules || []));
      fd.append("fbr_enabled", form.fbr_enabled ? "1" : "0");
      fd.append("fbr_environment", form.fbr_environment || "sandbox");
      fd.append("fbr_mode", form.fbr_mode || "digital_invoicing");
      if (form.fbr_bearer_token) fd.append("fbr_bearer_token", form.fbr_bearer_token);
      if (form.clear_fbr_bearer_token) fd.append("clear_fbr_bearer_token", "1");
      fd.append("fbr_pos_id", form.fbr_pos_id || "");
      fd.append("fbr_seller_ntn", form.fbr_seller_ntn || "");
      fd.append("fbr_seller_strn", form.fbr_seller_strn || "");
      fd.append("fbr_seller_province", form.fbr_seller_province || "Punjab");
      fd.append("fbr_sandbox_url", form.fbr_sandbox_url || "");
      fd.append("fbr_production_url", form.fbr_production_url || "");
      fd.append("fbr_default_hs_code", form.fbr_default_hs_code || "3004.9099");
      fd.append("fbr_default_sale_type", form.fbr_default_sale_type || "Goods at standard rate (default)");
      fd.append("fbr_default_rate", form.fbr_default_rate || "18%");
      fd.append("fbr_default_uom", form.fbr_default_uom || "Numbers, pieces, units");
      fd.append("fbr_scenario_id", form.fbr_scenario_id || "SN001");
      fd.append("fbr_pos_fee_enabled", form.fbr_pos_fee_enabled ? "1" : "0");
      fd.append("fbr_pos_fee_amount", String(form.fbr_pos_fee_amount ?? 1));
      fd.append("fbr_auto_sync", form.fbr_auto_sync !== false ? "1" : "0");
      fd.append("loyalty_enabled", form.loyalty_enabled ? "1" : "0");
      fd.append("loyalty_earn_rs_per_point", String(form.loyalty_earn_rs_per_point ?? 100));
      fd.append("loyalty_point_value", String(form.loyalty_point_value ?? 1));
      fd.append("loyalty_expiry_months", String(form.loyalty_expiry_months ?? 12));
      fd.append("loyalty_min_redeem_points", String(form.loyalty_min_redeem_points ?? 100));
      fd.append("loyalty_max_redeem_percent", String(form.loyalty_max_redeem_percent ?? 50));
      fd.append("loyalty_exclude_controlled", form.loyalty_exclude_controlled ? "1" : "0");
      fd.append("loyalty_excluded_category_ids", JSON.stringify(parseExcludedCategoryIds(form.loyalty_excluded_category_ids)));
      fd.append("loyalty_whatsapp_template", form.loyalty_whatsapp_template ?? "");
      fd.append("insurance_enabled", form.insurance_enabled ? "1" : "0");
      fd.append("home_issue_pin_threshold", String(form.home_issue_pin_threshold ?? 2000));
      fd.append("purchase_ocr_enabled", form.purchase_ocr_enabled ? "1" : "0");
      fd.append("purchase_tax_fields_enabled", form.purchase_tax_fields_enabled ? "1" : "0");
      fd.append("purchase_tax_gst_default", form.purchase_tax_gst_default ? "1" : "0");
      fd.append("purchase_tax_further_default", form.purchase_tax_further_default ? "1" : "0");
      fd.append("purchase_tax_adv_default", form.purchase_tax_adv_default ? "1" : "0");
      fd.append("purchase_tax_fed_default", form.purchase_tax_fed_default ? "1" : "0");
      fd.append("purchase_tax_wht_default", form.purchase_tax_wht_default ? "1" : "0");
      fd.append("advance_tax_enabled", form.advance_tax_enabled ? "1" : "0");
      fd.append("advance_tax_shop_atl", form.advance_tax_shop_atl ? "1" : "0");
      fd.append("advance_tax_atl_rate", String(form.advance_tax_atl_rate ?? 0.5));
      fd.append("advance_tax_non_atl_rate", String(form.advance_tax_non_atl_rate ?? 2.5));
      fd.append("advance_tax_wholesale_mode", form.advance_tax_wholesale_mode === "absorb" ? "absorb" : "charge");
      fd.append("advance_tax_purchase_record", form.advance_tax_purchase_record !== false ? "1" : "0");
      fd.append("zakat_enabled", form.zakat_enabled ? "1" : "0");
      fd.append("zakat_valuation_basis", form.zakat_valuation_basis || "retail");
      fd.append("zakat_nisab_basis", form.zakat_nisab_basis || "silver");
      fd.append("zakat_silver_price_per_tola", String(form.zakat_silver_price_per_tola ?? 0));
      fd.append("zakat_gold_price_per_tola", String(form.zakat_gold_price_per_tola ?? 0));
      fd.append("zakat_metal_price_date", form.zakat_metal_price_date || "");
      fd.append("zakat_metal_price_source", form.zakat_metal_price_source || "");
      fd.append("zakat_doubtful_percent", String(form.zakat_doubtful_percent ?? 0));
      fd.append("zakat_liabilities_mode", form.zakat_liabilities_mode || "due_12m");
      fd.append("zakat_include_advance_tax", form.zakat_include_advance_tax ? "1" : "0");
      fd.append("zakat_anniversary_type", form.zakat_anniversary_type || "hijri");
      fd.append("zakat_anniversary_date", form.zakat_anniversary_date || "");
      fd.append("refill_enabled", form.refill_enabled ? "1" : "0");
      fd.append("refill_exclude_controlled", form.refill_exclude_controlled ? "1" : "0");
      fd.append("refill_exclude_antibiotics", form.refill_exclude_antibiotics ? "1" : "0");
      fd.append("refill_default_cycle_days", String(form.refill_default_cycle_days ?? 30));
      fd.append("refill_reminder_lead_days", String(form.refill_reminder_lead_days ?? 3));
      fd.append("refill_whatsapp_template", form.refill_whatsapp_template ?? "");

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
                  Manage store identity, sales operations, shared PDF designs, WhatsApp &amp; Email delivery, printing, and licensing.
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
              {firstSearchMatch
                ? "Press Enter to open the first match"
                : `No settings match "${settingsSearch.trim()}"`}
            </span>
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

          {activeTab === "sale" && (
            <div className="space-y-4">
            <SaleSystemSetting
              form={form}
              handleSaleSystemChange={handleSaleSystemChange}
              handleShopTypeChange={handleShopTypeChange}
              handleChange={handleChange}
              disableInputs={disableInputs}
              themeColors={themeColors}
            />
            <LoyaltySetting form={form} setForm={setForm} disableInputs={disableInputs} />
            <InsuranceSetting form={form} setForm={setForm} disableInputs={disableInputs} />
            <HomeUseSetting form={form} setForm={setForm} disableInputs={disableInputs} />
            </div>
          )}

          {activeTab === "navigation" && (
            <ThemeSetting
              form={form}
              setForm={setForm}
              disableInputs={disableInputs}
            />
          )}

          {activeTab === "printer" && (
            <div className="space-y-4">
              <PrinterSetting
                form={form}
                handleChange={handleChange}
                disableInputs={disableInputs}
                saving={saving}
                handleSave={handleSave}
                themeColors={themeColors}
                emeraldTextColor={emeraldTextColor}
              />
              {/* Shared PDF document design + email delivery live alongside
                  printing (Malik, 2026-12-14). WhatsApp connection setup is
                  NOT here — it lives on the WhatsApp page's Settings tab. */}
              <DocumentSharingSetting
                key={sharingSubTab}
                form={form}
                setForm={setForm}
                handleChange={handleChange}
                handleSave={handleSave}
                saving={saving}
                disableInputs={disableInputs}
                initialSubTab={sharingSubTab}
                files={files}
                setFiles={setFiles}
              />
            </div>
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
            <ImageFinderSetting disableInputs={disableInputs} />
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

          {activeTab === "pharmacy_clinical" && (
            <div className="space-y-4">
              <PharmacyClinicalSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <RefillSetting form={form} setForm={setForm} disableInputs={disableInputs} />
            </div>
          )}

          {activeTab === "operator-pin" && (
            <OperatorPinSetting
              form={form}
              setForm={setForm}
              disableInputs={disableInputs}
            />
          )}

          {activeTab === "fbr" && (
            <div className="space-y-4">
              <PurchaseTaxFieldsSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <PurchaseOcrSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <AdvanceTaxSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <ZakatSetting form={form} setForm={setForm} disableInputs={disableInputs} />
              <FbrSetting form={form} setForm={setForm} handleChange={handleChange} disableInputs={disableInputs} />
            </div>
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

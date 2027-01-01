// Shared settings form: defaults, GET /api/settings mapping, and
// POST /api/settings encoding. One source for the global Settings page
// and every module Settings tab (Sale/Purchase/Products/Finance/Users/
// WhatsApp), so a setting moved beside its module loads and saves
// exactly as it did in Settings. The server only updates fields that
// are posted, so each module panel posts ONLY its own fields and can
// never clobber another module's settings with a stale copy.
import {
  DEFAULT_CLOSING_NOTE_EN,
  DEFAULT_CLOSING_NOTE_UR,
  DEFAULT_WHATSAPP_MESSAGE_EN,
  DEFAULT_WHATSAPP_MESSAGE_UR,
  DEFAULT_STICKER_CONFIG,
} from "../../utils/settingsDefaults.js";
import { parseZakatSettings } from "../../utils/zakat.js";
import { normalizeCompanyOnPurchaseMode } from "../../utils/companyLedger.js";
import { normalizeRouteMode } from "../../utils/distributionRoutes.js";
import {
  normalizeRequireMedrepMode, normalizeCommissionPercent,
} from "../../utils/distributionMedRep.js";
import { parseAdvanceTaxSettings } from "../../utils/advanceTax.js";
import { normalizeShiftMode, normalizeBookMode } from "../../utils/modules814.js";
import { DEFAULT_REFILL_TEMPLATE, parseRefillSettings } from "../../utils/refill.js";
import { DEFAULT_LOYALTY_WHATSAPP_TEMPLATE, parseExcludedCategoryIds, parseLoyaltySettings } from "../../utils/loyalty.js";
import {
  normalizeBusinessMode, normalizeLicenceMode, parseCustomerTypes,
  parseClaimTypes,
  DEFAULT_LICENCE_WARN_DAYS, DEFAULT_DOCTOR_LABEL,
} from "../../utils/distribution.js";

// Which posted fields each home owns. Every field has exactly ONE home.
export const SETTINGS_FIELD_GROUPS = {
  global: [
    "store_name", "phone_number", "address", "license_number",
    "retail_license_number", "wholesale_license_number", "drug_licence_no",
    "ntn_no", "strn_no", "bank_details", "payment_qr_text",
    "navigation_style", "sidebar_evening_halo_enabled",
    // Email (SMTP) is shop-wide — global Settings (Malik, 2026-12-25).
    "smtp_enabled", "smtp_host", "smtp_port", "smtp_username",
    "smtp_password", "smtp_encryption", "smtp_from_address", "smtp_from_name",
  ],
  // AI Assistant has its own sidebar page (Malik, 2026-12-25); it
  // saves only these Cube AI fields.
  ai: [
    "cube_ai_enabled", "cube_groq_enabled", "cube_groq_api_key",
    "cube_groq_model", "cube_groq_daily_limit", "cube_gemini_enabled",
    "cube_gemini_api_key", "cube_gemini_model", "cube_gemini_daily_limit",
  ],
  sale: [
    "sale_system", "shop_type", "currency_code", "currency_symbol",
    "currency_position", "currency_decimal_places",
    "loyalty_enabled", "loyalty_earn_rs_per_point", "loyalty_point_value",
    "loyalty_expiry_months", "loyalty_min_redeem_points",
    "loyalty_max_redeem_percent", "loyalty_exclude_controlled",
    "loyalty_excluded_category_ids", "loyalty_whatsapp_template",
    "insurance_enabled", "home_issue_pin_threshold",
    "printer_type", "thermal_template", "a4_template",
    "print_paper_width_mm", "print_margin_left_mm", "print_margin_right_mm",
    "print_margin_top_mm", "print_margin_bottom_mm", "print_font_scale",
    "print_scale_mode", "print_contrast_mode", "print_show_logo",
    "print_paper_size_mm", "print_left_offset_mm", "print_geometry_version",
    "print_printer_device", "print_calibration_json",
    "share_paper_size", "share_show_logo",
    "note", "note_en", "note_ur", "whatsapp_message_en", "whatsapp_message_ur",
    // Module 4 Urdu printing (Settings > Printing & PDF tab).
    "distribution_print_language", "distribution_urdu_font_size",
    "distribution_print_previous_balance",
  ],
  purchase: [
    "purchase_tax_fields_enabled", "purchase_tax_gst_default",
    "purchase_tax_further_default", "purchase_tax_adv_default",
    "purchase_tax_fed_default", "purchase_tax_wht_default",
    "purchase_ocr_enabled", "smart_ocr_enabled",
  ],
  products: [
    "enable_dosage_stickers", "enable_prescription_attachments",
    "enable_drug_interaction_warnings", "enable_cold_chain_log",
    "rx_enforcement_mode", "clinical_check_mode", "dosage_sticker_config",
    "refill_enabled", "refill_exclude_controlled",
    "refill_exclude_antibiotics", "refill_default_cycle_days",
    "refill_reminder_lead_days", "refill_whatsapp_template",
  ],
  finance: [
    "fbr_enabled", "fbr_environment", "fbr_mode", "fbr_bearer_token",
    "clear_fbr_bearer_token", "fbr_pos_id", "fbr_seller_ntn",
    "fbr_seller_strn", "fbr_seller_province", "fbr_sandbox_url",
    "fbr_production_url", "fbr_default_hs_code", "fbr_default_sale_type",
    "fbr_default_rate", "fbr_default_uom", "fbr_scenario_id",
    "fbr_pos_fee_enabled", "fbr_pos_fee_amount", "fbr_auto_sync",
    "advance_tax_enabled", "advance_tax_shop_atl", "advance_tax_atl_rate",
    "advance_tax_non_atl_rate", "advance_tax_wholesale_mode",
    "advance_tax_purchase_record",
    "zakat_enabled", "zakat_valuation_basis", "zakat_nisab_basis",
    "zakat_silver_price_per_tola", "zakat_gold_price_per_tola",
    "zakat_metal_price_date", "zakat_metal_price_source",
    "zakat_doubtful_percent", "zakat_liabilities_mode",
    "zakat_include_advance_tax", "zakat_anniversary_type",
    "zakat_anniversary_date",
  ],
  security: [
    "require_operator_pin", "operator_pin_auto_submit", "operator_pin_modules",
  ],
  // WhatsApp AI reply assistant: edited only on the WhatsApp page
  // Settings tab (its own save posts exactly these fields).
  // Distribution Module 1 (paid add-on): Business Mode tab owns
  // business_mode; the licence/customer-type fields live in Sales.
  distribution: [
    "business_mode", "distribution_licence_mode",
    "distribution_licence_warn_days", "distribution_customer_types",
    "distribution_doctor_label", "distribution_print_licence_ntn",
    // Module 2 (Settings > Distribution tab).
    "distribution_claims_enabled", "distribution_claim_approval_required",
    "distribution_claim_types", "distribution_claim_expiry_window_days",
    "distribution_claim_settlement_default", "distribution_recovery_print_default",
    "distribution_recovery_urdu_headings", "distribution_recovery_show_zero_balance",
    "distribution_collection_allocation_default", "distribution_dead_stock_days",
    "distribution_report_compare_default",
    // Module 3 (Settings > Distribution tab).
    "distribution_gatepass_enabled",
    "distribution_gatepass_cartons_mode",
    "distribution_gatepass_freight_mode",
    "distribution_gatepass_number_prefix",
    "distribution_gatepass_number_next",
    "distribution_gatepass_print_a4_copies",
    "distribution_gatepass_print_thermal_copies",
    "distribution_schemes_enabled",
    "distribution_scheme_auto_apply",
    "distribution_scheme_approval_required",
    "distribution_scheme_manual_override_permission",
    "distribution_scheme_rest_end_rule",
    "distribution_late_discount_approval_required",
    // Module 4 (Settings > Distribution tab): period close/lock
    // (default OFF) + principal Excel pack (auto-send OFF).
    "distribution_period_lock_policy",
    "distribution_period_stock_count_required", "distribution_period_close_reminder",
    "distribution_period_backup_max_age_days",
    "distribution_excel_reminder_enabled",
    "distribution_excel_auto_send_enabled", "distribution_excel_recovery_sheet_default",
    // Company Ledger (proposal row 1): require company on purchase.
    "distribution_require_company_on_purchase",
    // Block & Zone Routes (proposal row 2): require block/zone, Off default.
    "distribution_require_route_mode",
    // Med Rep / Doctor / SPO (proposal row 3).
    "distribution_medrep_commission_percent",
    "distribution_require_medrep_mode",
    // Modules 8-14 settings.
    "store_urdu_name", "store_urdu_address", "urdu_reports_paper_default", "excel_formats_reminder_enabled", "excel_formats_reminder_day", "warranty_split_enabled", "warranty_terms_text", "cheque_bounce_charge", "cheque_due_alert_days", "samples_expiry_alert_days", "shift_require_mode", "shift_variance_approval_required", "invoice_book_mode",
    // Module 5: blank/configurable WhatsApp request + help language.
    "distribution_request_whatsapp_number",
    "distribution_request_whatsapp_message",
    "distribution_help_language",
  ],
  // Phone Upload hub: its own Settings tab owns these two fields.
  phone_upload: [
    "phone_upload_enabled", "phone_upload_document_approval",
  ],
  whatsapp: [
    "whatsapp_automation_enabled",
    "wa_bot_enabled", "wa_bot_kill_switch", "wa_bot_mode",
    "wa_bot_model_enabled", "wa_bot_auto_shop_info", "wa_bot_auto_app_offer",
    "wa_bot_auto_product", "wa_bot_auto_order_status", "wa_bot_auto_delivery",
    "wa_bot_prescription_enabled", "wa_bot_auto_prescription",
    "wa_bot_voice_enabled", "wa_bot_auto_voice",
    "wa_bot_disclosure_enabled", "wa_bot_disclosure_text",
    "wa_bot_handoff_behavior", "wa_bot_rate_per_contact_hour",
    "wa_bot_rate_global_hour", "wa_bot_shop_hours",
    "wa_bot_app_download_url", "wa_bot_app_offer_text",
    "wa_bot_delivery_info",
  ],
};

export function defaultSettingsForm() {
  return {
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
    sidebar_evening_halo_enabled: true,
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
    purchase_ocr_enabled: false, smart_ocr_enabled: false,
    phone_upload_enabled: true, phone_upload_document_approval: "approval",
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
    whatsapp_automation_enabled: false, // fail-safe OFF
    wa_bot_enabled: false, wa_bot_kill_switch: false, wa_bot_mode: "draft",
    wa_bot_model_enabled: false, wa_bot_auto_shop_info: false,
    wa_bot_auto_app_offer: false, wa_bot_auto_product: false,
    wa_bot_auto_order_status: false, wa_bot_auto_delivery: false,
    wa_bot_prescription_enabled: false, wa_bot_auto_prescription: false,
    wa_bot_voice_enabled: false, wa_bot_auto_voice: false,
    wa_bot_disclosure_enabled: true, wa_bot_disclosure_text: "",
    wa_bot_handoff_behavior: "draft_notice",
    wa_bot_rate_per_contact_hour: 10, wa_bot_rate_global_hour: 60,
    wa_bot_shop_hours: "", wa_bot_app_download_url: "",
    wa_bot_app_offer_text: "", wa_bot_delivery_info: "",
    business_mode: "retail",
    distribution_licence_mode: "warn",
    distribution_licence_warn_days: DEFAULT_LICENCE_WARN_DAYS,
    distribution_customer_types: parseCustomerTypes(null),
    distribution_doctor_label: DEFAULT_DOCTOR_LABEL,
    distribution_print_licence_ntn: true,
    // Company Ledger: Warn by default — remind, never block the counter.
    distribution_require_company_on_purchase: "warn",
    distribution_require_route_mode: "off",
    distribution_medrep_commission_percent: 0,
    distribution_require_medrep_mode: "off",
    // Modules 8-14 defaults: old behaviour (shift/book Off).
    store_urdu_name: "", store_urdu_address: "",
    urdu_reports_paper_default: "a4",
    excel_formats_reminder_enabled: true, excel_formats_reminder_day: 1,
    warranty_split_enabled: true, warranty_terms_text: "",
    cheque_bounce_charge: 0, cheque_due_alert_days: 3,
    samples_expiry_alert_days: 30, shift_require_mode: "off",
    shift_variance_approval_required: true, invoice_book_mode: "off",
    // Module 2 defaults (Malik decisions 2026-12-27).
    distribution_claims_enabled: true,
    distribution_claim_approval_required: false,
    distribution_claim_types: parseClaimTypes(null),
    distribution_claim_expiry_window_days: 90,
    distribution_claim_settlement_default: "credit_note",
    distribution_recovery_print_default: "a4",
    distribution_recovery_urdu_headings: false,
    distribution_recovery_show_zero_balance: false,
    distribution_collection_allocation_default: "oldest_first",
    distribution_dead_stock_days: 90,
    distribution_report_compare_default: "previous_month",
    // Module 3 defaults (Malik decisions 2026-12-27).
    distribution_gatepass_enabled: true,
    distribution_gatepass_cartons_mode: "warn",
    distribution_gatepass_freight_mode: "warn",
    distribution_gatepass_number_prefix: "GP",
    distribution_gatepass_number_next: 1,
    distribution_gatepass_print_a4_copies: 2,
    distribution_gatepass_print_thermal_copies: 1,
    distribution_schemes_enabled: true,
    distribution_scheme_auto_apply: true,
    distribution_scheme_approval_required: false,
    distribution_scheme_manual_override_permission: "schemes.manual-override",
    distribution_scheme_rest_end_rule: "carry_forward",
    distribution_late_discount_approval_required: true,
    // Module 4 defaults (Malik-approved recommendations): lock OFF,
    // stock count optional, unlock by manager PIN + reason, Excel
    // auto-send OFF, recovery sheet OFF, print language English.
    distribution_period_lock_policy: "off",
    distribution_period_stock_count_required: false,
    distribution_period_close_reminder: true,
    distribution_period_backup_max_age_days: 7,
    distribution_excel_reminder_enabled: true,
    distribution_excel_auto_send_enabled: false,
    distribution_excel_recovery_sheet_default: false,
    distribution_print_language: "english",
    distribution_urdu_font_size: 100,
    distribution_print_previous_balance: true,
    // Module 5 defaults: blank request contact (no hardcoded
    // price/number), help in English until owner picks Urdu.
    distribution_request_whatsapp_number: "",
    distribution_request_whatsapp_message: "",
    distribution_help_language: "english",
  };
}

export function mapSettingsResponse(data) {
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
  return {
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
  sidebar_evening_halo_enabled:
    data.sidebar_evening_halo_enabled !== undefined && data.sidebar_evening_halo_enabled !== null
      ? Boolean(Number(data.sidebar_evening_halo_enabled))
      : true,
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
        purchase_ocr_enabled: data.purchase_ocr_enabled===undefined?false:Boolean(Number(data.purchase_ocr_enabled)), smart_ocr_enabled: data.smart_ocr_enabled===undefined?false:Boolean(Number(data.smart_ocr_enabled)),
        phone_upload_enabled: data.phone_upload_enabled===undefined||data.phone_upload_enabled===null?true:Boolean(Number(data.phone_upload_enabled)),
        phone_upload_document_approval: data.phone_upload_document_approval==="direct"?"direct":"approval",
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
      whatsapp_automation_enabled: Boolean(Number(data.whatsapp_automation_enabled ?? 0)),
      wa_bot_enabled: Boolean(Number(data.wa_bot_enabled ?? 0)),
      wa_bot_kill_switch: Boolean(Number(data.wa_bot_kill_switch ?? 0)),
      wa_bot_mode: data.wa_bot_mode === "auto" ? "auto" : "draft",
      wa_bot_model_enabled: Boolean(Number(data.wa_bot_model_enabled ?? 0)),
      wa_bot_auto_shop_info: Boolean(Number(data.wa_bot_auto_shop_info ?? 0)),
      wa_bot_auto_app_offer: Boolean(Number(data.wa_bot_auto_app_offer ?? 0)),
      wa_bot_auto_product: Boolean(Number(data.wa_bot_auto_product ?? 0)),
      wa_bot_auto_order_status: Boolean(Number(data.wa_bot_auto_order_status ?? 0)),
      wa_bot_auto_delivery: Boolean(Number(data.wa_bot_auto_delivery ?? 0)),
      wa_bot_prescription_enabled: Boolean(Number(data.wa_bot_prescription_enabled ?? 0)),
      wa_bot_auto_prescription: Boolean(Number(data.wa_bot_auto_prescription ?? 0)),
      wa_bot_voice_enabled: Boolean(Number(data.wa_bot_voice_enabled ?? 0)),
      wa_bot_auto_voice: Boolean(Number(data.wa_bot_auto_voice ?? 0)),
      wa_bot_disclosure_enabled: data.wa_bot_disclosure_enabled === undefined
        ? true : Boolean(Number(data.wa_bot_disclosure_enabled)),
      wa_bot_disclosure_text: data.wa_bot_disclosure_text || "",
      wa_bot_handoff_behavior: data.wa_bot_handoff_behavior === "silent"
        ? "silent" : "draft_notice",
      wa_bot_rate_per_contact_hour: Number(data.wa_bot_rate_per_contact_hour ?? 10),
      wa_bot_rate_global_hour: Number(data.wa_bot_rate_global_hour ?? 60),
      wa_bot_shop_hours: data.wa_bot_shop_hours || "",
      wa_bot_app_download_url: data.wa_bot_app_download_url || "",
      wa_bot_app_offer_text: data.wa_bot_app_offer_text || "",
      wa_bot_delivery_info: data.wa_bot_delivery_info || "",
      business_mode: normalizeBusinessMode(data.business_mode),
      distribution_licence_mode: normalizeLicenceMode(data.distribution_licence_mode),
      distribution_licence_warn_days: Number.isFinite(Number(data.distribution_licence_warn_days))
        && data.distribution_licence_warn_days !== undefined
        && data.distribution_licence_warn_days !== null
        ? Number(data.distribution_licence_warn_days) : DEFAULT_LICENCE_WARN_DAYS,
      distribution_customer_types: parseCustomerTypes(data.distribution_customer_types),
      distribution_doctor_label: String(data.distribution_doctor_label || "").trim() || DEFAULT_DOCTOR_LABEL,
      distribution_print_licence_ntn: data.distribution_print_licence_ntn === undefined
        || data.distribution_print_licence_ntn === null
        ? true
        : data.distribution_print_licence_ntn === true
          || data.distribution_print_licence_ntn === 1
          || data.distribution_print_licence_ntn === "1",
      distribution_require_company_on_purchase:
        normalizeCompanyOnPurchaseMode(data.distribution_require_company_on_purchase),
      distribution_require_route_mode:
        normalizeRouteMode(data.distribution_require_route_mode),
      distribution_medrep_commission_percent:
        normalizeCommissionPercent(data.distribution_medrep_commission_percent),
      distribution_require_medrep_mode:
        normalizeRequireMedrepMode(data.distribution_require_medrep_mode),
      store_urdu_name: data.store_urdu_name ?? "",
      store_urdu_address: data.store_urdu_address ?? "",
      urdu_reports_paper_default: ["a4", "thermal80", "thermal58"]
        .includes(data.urdu_reports_paper_default) ? data.urdu_reports_paper_default : "a4",
      excel_formats_reminder_enabled: data.excel_formats_reminder_enabled === undefined
        || data.excel_formats_reminder_enabled === null
        ? true : Boolean(Number(data.excel_formats_reminder_enabled)),
      excel_formats_reminder_day: Number(data.excel_formats_reminder_day ?? 1) || 1,
      warranty_split_enabled: data.warranty_split_enabled === undefined
        || data.warranty_split_enabled === null
        ? true : Boolean(Number(data.warranty_split_enabled)),
      warranty_terms_text: data.warranty_terms_text ?? "",
      cheque_bounce_charge: Number(data.cheque_bounce_charge ?? 0) || 0,
      cheque_due_alert_days: Number(data.cheque_due_alert_days ?? 3),
      samples_expiry_alert_days: Number(data.samples_expiry_alert_days ?? 30),
      shift_require_mode: normalizeShiftMode(data.shift_require_mode),
      shift_variance_approval_required: data.shift_variance_approval_required === undefined
        || data.shift_variance_approval_required === null
        ? true : Boolean(Number(data.shift_variance_approval_required)),
      invoice_book_mode: normalizeBookMode(data.invoice_book_mode),
      distribution_claims_enabled: data.distribution_claims_enabled === undefined
        || data.distribution_claims_enabled === null
        ? true : Boolean(Number(data.distribution_claims_enabled)),
      distribution_claim_approval_required: Boolean(Number(data.distribution_claim_approval_required ?? 0)),
      distribution_claim_types: parseClaimTypes(data.distribution_claim_types),
      distribution_claim_expiry_window_days: Number.isFinite(Number(data.distribution_claim_expiry_window_days))
        && data.distribution_claim_expiry_window_days !== undefined
        && data.distribution_claim_expiry_window_days !== null
        ? Number(data.distribution_claim_expiry_window_days) : 90,
      distribution_claim_settlement_default: ["credit_note", "cash_received", "bank_received", "adjust_next_purchase"]
        .includes(data.distribution_claim_settlement_default)
        ? data.distribution_claim_settlement_default : "credit_note",
      distribution_recovery_print_default: data.distribution_recovery_print_default === "thermal" ? "thermal" : "a4",
      distribution_recovery_urdu_headings: Boolean(Number(data.distribution_recovery_urdu_headings ?? 0)),
      distribution_recovery_show_zero_balance: Boolean(Number(data.distribution_recovery_show_zero_balance ?? 0)),
      distribution_collection_allocation_default: data.distribution_collection_allocation_default === "manual"
        ? "manual" : "oldest_first",
      distribution_dead_stock_days: Number.isFinite(Number(data.distribution_dead_stock_days))
        && data.distribution_dead_stock_days !== undefined
        && data.distribution_dead_stock_days !== null
        ? Number(data.distribution_dead_stock_days) : 90,
      distribution_report_compare_default: ["none", "previous_period", "previous_month", "same_month_last_year"]
        .includes(data.distribution_report_compare_default)
        ? data.distribution_report_compare_default : "previous_month",
      distribution_gatepass_enabled: data.distribution_gatepass_enabled === undefined
        || data.distribution_gatepass_enabled === null
        ? true : Boolean(Number(data.distribution_gatepass_enabled)),
      distribution_gatepass_cartons_mode: ["off", "warn", "enforce"]
        .includes(data.distribution_gatepass_cartons_mode)
        ? data.distribution_gatepass_cartons_mode : "warn",
      distribution_gatepass_freight_mode: ["off", "warn", "enforce"]
        .includes(data.distribution_gatepass_freight_mode)
        ? data.distribution_gatepass_freight_mode : "warn",
      distribution_gatepass_number_prefix: String(data.distribution_gatepass_number_prefix || "GP"),
      distribution_gatepass_number_next: Number.isFinite(Number(data.distribution_gatepass_number_next))
        && data.distribution_gatepass_number_next !== undefined
        && data.distribution_gatepass_number_next !== null
        ? Number(data.distribution_gatepass_number_next) : 1,
      distribution_gatepass_print_a4_copies: Number.isFinite(Number(data.distribution_gatepass_print_a4_copies))
        && data.distribution_gatepass_print_a4_copies !== undefined
        && data.distribution_gatepass_print_a4_copies !== null
        ? Number(data.distribution_gatepass_print_a4_copies) : 2,
      distribution_gatepass_print_thermal_copies: Number.isFinite(Number(data.distribution_gatepass_print_thermal_copies))
        && data.distribution_gatepass_print_thermal_copies !== undefined
        && data.distribution_gatepass_print_thermal_copies !== null
        ? Number(data.distribution_gatepass_print_thermal_copies) : 1,
      distribution_schemes_enabled: data.distribution_schemes_enabled === undefined
        || data.distribution_schemes_enabled === null
        ? true : Boolean(Number(data.distribution_schemes_enabled)),
      distribution_scheme_auto_apply: data.distribution_scheme_auto_apply === undefined
        || data.distribution_scheme_auto_apply === null
        ? true : Boolean(Number(data.distribution_scheme_auto_apply)),
      distribution_scheme_approval_required: Boolean(Number(data.distribution_scheme_approval_required ?? 0)),
      distribution_scheme_manual_override_permission:
        String(data.distribution_scheme_manual_override_permission || "schemes.manual-override"),
      distribution_scheme_rest_end_rule: ["carry_forward", "expire", "give_discount"]
        .includes(data.distribution_scheme_rest_end_rule)
        ? data.distribution_scheme_rest_end_rule : "carry_forward",
      distribution_late_discount_approval_required:
        data.distribution_late_discount_approval_required === undefined
        || data.distribution_late_discount_approval_required === null
        ? true : Boolean(Number(data.distribution_late_discount_approval_required)),
      distribution_period_lock_policy: ["off", "warn", "enforce"]
        .includes(data.distribution_period_lock_policy) ? data.distribution_period_lock_policy : "off",
      distribution_period_stock_count_required: Boolean(Number(data.distribution_period_stock_count_required ?? 0)),
      distribution_period_close_reminder: data.distribution_period_close_reminder === undefined
        || data.distribution_period_close_reminder === null
        ? true : Boolean(Number(data.distribution_period_close_reminder)),
      distribution_period_backup_max_age_days: Math.min(365, Math.max(0,
        Number(data.distribution_period_backup_max_age_days ?? 7) || 0)),
      distribution_excel_reminder_enabled: data.distribution_excel_reminder_enabled === undefined
        || data.distribution_excel_reminder_enabled === null
        ? true : Boolean(Number(data.distribution_excel_reminder_enabled)),
      distribution_excel_auto_send_enabled: Boolean(Number(data.distribution_excel_auto_send_enabled ?? 0)),
      distribution_excel_recovery_sheet_default: Boolean(Number(data.distribution_excel_recovery_sheet_default ?? 0)),
      distribution_print_language: ["english", "urdu", "both"].includes(data.distribution_print_language)
        ? data.distribution_print_language : "english",
      distribution_urdu_font_size: Math.min(200, Math.max(50,
        Number(data.distribution_urdu_font_size) || 100)),
      distribution_print_previous_balance: data.distribution_print_previous_balance === undefined
        || data.distribution_print_previous_balance === null
        ? true : Boolean(Number(data.distribution_print_previous_balance)),
      distribution_request_whatsapp_number: data.distribution_request_whatsapp_number || "",
      distribution_request_whatsapp_message: data.distribution_request_whatsapp_message || "",
      distribution_help_language: data.distribution_help_language === "urdu" ? "urdu" : "english",

    };
  })(),
};
}

function appendField(fd, fields, key, value) {
  if (!fields || fields.includes(key)) fd.append(key, value);
}

// Encode form into FormData. fields=null posts everything (legacy full
// save); a module panel passes its group so only its fields are posted.
// WhatsApp connection fields are never posted here — they are edited on
// the WhatsApp page's Settings tab.
export function buildSettingsFormData(form, fields = null) {
  const fd = new FormData();
  appendField(fd, fields, "store_name", form.store_name || "");
  appendField(fd, fields, "phone_number", form.phone_number || "");
  appendField(fd, fields, "address", form.address || "");
  appendField(fd, fields, "license_number", form.license_number || "");
  appendField(fd, fields, "retail_license_number", form.retail_license_number || "");
  appendField(fd, fields, "wholesale_license_number", form.wholesale_license_number || "");
  appendField(fd, fields, "note", form.note ?? "");
  appendField(fd, fields, "note_en", form.note_en ?? "");
  appendField(fd, fields, "note_ur", form.note_ur ?? "");
  appendField(fd, fields, "whatsapp_message_en", form.whatsapp_message_en ?? "");
  appendField(fd, fields, "whatsapp_message_ur", form.whatsapp_message_ur ?? "");
  appendField(fd, fields, "printer_type", form.printer_type || "a4");
  appendField(fd, fields, "thermal_template", form.thermal_template || "standard");
  appendField(fd, fields, "a4_template", form.a4_template || "standard");
  appendField(fd, fields, "drug_licence_no", form.drug_licence_no ?? "");
  appendField(fd, fields, "ntn_no", form.ntn_no ?? "");
  appendField(fd, fields, "strn_no", form.strn_no ?? "");
  appendField(fd, fields, "bank_details", form.bank_details ?? "");
  appendField(fd, fields, "payment_qr_text", form.payment_qr_text ?? "");
  appendField(fd, fields, "print_paper_width_mm", String(form.print_paper_width_mm ?? 0));
  appendField(fd, fields, "print_margin_left_mm", String(form.print_margin_left_mm ?? 0));
  appendField(fd, fields, "print_margin_right_mm", String(form.print_margin_right_mm ?? 0));
  appendField(fd, fields, "print_margin_top_mm", String(form.print_margin_top_mm ?? 0));
  appendField(fd, fields, "print_margin_bottom_mm", String(form.print_margin_bottom_mm ?? 6));
  appendField(fd, fields, "print_font_scale", String(form.print_font_scale ?? 100));
  appendField(fd, fields, "print_scale_mode", form.print_scale_mode || "noscale");
  appendField(fd, fields, "print_contrast_mode", form.print_contrast_mode || "normal");
  appendField(fd, fields, "print_show_logo", form.print_show_logo !== false ? "1" : "0");
  appendField(fd, fields, "print_paper_size_mm", String(form.print_paper_size_mm ?? 0));
  appendField(fd, fields, "print_left_offset_mm", String(form.print_left_offset_mm ?? 0));
  appendField(fd, fields, "print_geometry_version", "2");
  appendField(fd, fields, "print_printer_device", form.print_printer_device || "");
  if (form.print_calibration_json !== undefined && form.print_calibration_json !== null) {
    appendField(fd, fields, "print_calibration_json",
      typeof form.print_calibration_json === "string"
        ? form.print_calibration_json : JSON.stringify(form.print_calibration_json));
  }
  appendField(fd, fields, "share_paper_size", form.share_paper_size || "a4");
  appendField(fd, fields, "share_show_logo", form.share_show_logo !== false ? "1" : "0");
  appendField(fd, fields, "navigation_style", form.navigation_style || "sidebar");
  appendField(fd, fields, "sidebar_evening_halo_enabled", form.sidebar_evening_halo_enabled !== false ? "1" : "0");
  appendField(fd, fields, "sale_system", form.sale_system || "retail_wholesale");
  appendField(fd, fields, "shop_type", form.shop_type || "pharmacy");
  appendField(fd, fields, "currency_code", form.currency_code || "PKR");
  appendField(fd, fields, "currency_symbol", form.currency_symbol || "Rs.");
  appendField(fd, fields, "currency_position", form.currency_position || "before");
  appendField(fd, fields, "currency_decimal_places", String(form.currency_decimal_places ?? 2));
  appendField(fd, fields, "smtp_enabled", form.smtp_enabled ? "1" : "0");
  appendField(fd, fields, "smtp_host", form.smtp_host || "");
  appendField(fd, fields, "smtp_port", String(form.smtp_port || 587));
  appendField(fd, fields, "smtp_username", form.smtp_username || "");
  appendField(fd, fields, "smtp_password", form.smtp_password || "");
  appendField(fd, fields, "smtp_encryption", form.smtp_encryption || "tls");
  appendField(fd, fields, "smtp_from_address", form.smtp_from_address || "");
  appendField(fd, fields, "smtp_from_name", form.smtp_from_name || "");
  // WhatsApp connection fields are NOT posted from Settings — they are
  // edited on the WhatsApp page's Settings tab (posting the copies
  // loaded here could clobber newer values saved there).
  appendField(fd, fields, "cube_ai_enabled", form.cube_ai_enabled ? "1" : "0");
  appendField(fd, fields, "cube_groq_enabled", form.cube_groq_enabled ? "1" : "0");
  appendField(fd, fields, "cube_groq_api_key", form.cube_groq_api_key || "");
  appendField(fd, fields, "cube_groq_model", form.cube_groq_model || "llama-3.3-70b-versatile");
  appendField(fd, fields, "cube_groq_daily_limit", String(form.cube_groq_daily_limit ?? 250));
  appendField(fd, fields, "cube_gemini_enabled", form.cube_gemini_enabled ? "1" : "0");
  appendField(fd, fields, "cube_gemini_api_key", form.cube_gemini_api_key || "");
  appendField(fd, fields, "cube_gemini_model", form.cube_gemini_model || "gemini-3.8-flash");
  appendField(fd, fields, "cube_gemini_daily_limit", String(form.cube_gemini_daily_limit ?? 250));
  appendField(fd, fields, "enable_dosage_stickers", form.enable_dosage_stickers !== false ? "1" : "0");
  appendField(fd, fields, "enable_prescription_attachments", form.enable_prescription_attachments !== false ? "1" : "0");
  appendField(fd, fields, "enable_drug_interaction_warnings", form.enable_drug_interaction_warnings !== false ? "1" : "0");
  appendField(fd, fields, "enable_cold_chain_log", form.enable_cold_chain_log !== false ? "1" : "0");
  appendField(fd, fields, "rx_enforcement_mode", ["off", "warn", "enforce"].includes(form.rx_enforcement_mode) ? form.rx_enforcement_mode : "off");
  appendField(fd, fields, "clinical_check_mode", ["off", "warn", "enforce"].includes(form.clinical_check_mode) ? form.clinical_check_mode : "off");
  appendField(fd, fields, "dosage_sticker_config", JSON.stringify(form.dosage_sticker_config || DEFAULT_STICKER_CONFIG));
  appendField(fd, fields, "require_operator_pin", form.require_operator_pin ? "1" : "0");
  appendField(fd, fields, "operator_pin_auto_submit", form.operator_pin_auto_submit !== false ? "1" : "0");
  appendField(fd, fields, "operator_pin_modules", JSON.stringify(form.operator_pin_modules || []));
  appendField(fd, fields, "fbr_enabled", form.fbr_enabled ? "1" : "0");
  appendField(fd, fields, "fbr_environment", form.fbr_environment || "sandbox");
  appendField(fd, fields, "fbr_mode", form.fbr_mode || "digital_invoicing");
  if (form.fbr_bearer_token) appendField(fd, fields, "fbr_bearer_token", form.fbr_bearer_token);
  if (form.clear_fbr_bearer_token) appendField(fd, fields, "clear_fbr_bearer_token", "1");
  appendField(fd, fields, "fbr_pos_id", form.fbr_pos_id || "");
  appendField(fd, fields, "fbr_seller_ntn", form.fbr_seller_ntn || "");
  appendField(fd, fields, "fbr_seller_strn", form.fbr_seller_strn || "");
  appendField(fd, fields, "fbr_seller_province", form.fbr_seller_province || "Punjab");
  appendField(fd, fields, "fbr_sandbox_url", form.fbr_sandbox_url || "");
  appendField(fd, fields, "fbr_production_url", form.fbr_production_url || "");
  appendField(fd, fields, "fbr_default_hs_code", form.fbr_default_hs_code || "3004.9099");
  appendField(fd, fields, "fbr_default_sale_type", form.fbr_default_sale_type || "Goods at standard rate (default)");
  appendField(fd, fields, "fbr_default_rate", form.fbr_default_rate || "18%");
  appendField(fd, fields, "fbr_default_uom", form.fbr_default_uom || "Numbers, pieces, units");
  appendField(fd, fields, "fbr_scenario_id", form.fbr_scenario_id || "SN001");
  appendField(fd, fields, "fbr_pos_fee_enabled", form.fbr_pos_fee_enabled ? "1" : "0");
  appendField(fd, fields, "fbr_pos_fee_amount", String(form.fbr_pos_fee_amount ?? 1));
  appendField(fd, fields, "fbr_auto_sync", form.fbr_auto_sync !== false ? "1" : "0");
  appendField(fd, fields, "loyalty_enabled", form.loyalty_enabled ? "1" : "0");
  appendField(fd, fields, "loyalty_earn_rs_per_point", String(form.loyalty_earn_rs_per_point ?? 100));
  appendField(fd, fields, "loyalty_point_value", String(form.loyalty_point_value ?? 1));
  appendField(fd, fields, "loyalty_expiry_months", String(form.loyalty_expiry_months ?? 12));
  appendField(fd, fields, "loyalty_min_redeem_points", String(form.loyalty_min_redeem_points ?? 100));
  appendField(fd, fields, "loyalty_max_redeem_percent", String(form.loyalty_max_redeem_percent ?? 50));
  appendField(fd, fields, "loyalty_exclude_controlled", form.loyalty_exclude_controlled ? "1" : "0");
  appendField(fd, fields, "loyalty_excluded_category_ids", JSON.stringify(parseExcludedCategoryIds(form.loyalty_excluded_category_ids)));
  appendField(fd, fields, "loyalty_whatsapp_template", form.loyalty_whatsapp_template ?? "");
  appendField(fd, fields, "insurance_enabled", form.insurance_enabled ? "1" : "0");
  appendField(fd, fields, "home_issue_pin_threshold", String(form.home_issue_pin_threshold ?? 2000));
  appendField(fd, fields, "purchase_ocr_enabled", form.purchase_ocr_enabled ? "1" : "0");
  appendField(fd, fields, "smart_ocr_enabled", form.smart_ocr_enabled ? "1" : "0");
  appendField(fd, fields, "purchase_tax_fields_enabled", form.purchase_tax_fields_enabled ? "1" : "0");
  appendField(fd, fields, "purchase_tax_gst_default", form.purchase_tax_gst_default ? "1" : "0");
  appendField(fd, fields, "purchase_tax_further_default", form.purchase_tax_further_default ? "1" : "0");
  appendField(fd, fields, "purchase_tax_adv_default", form.purchase_tax_adv_default ? "1" : "0");
  appendField(fd, fields, "purchase_tax_fed_default", form.purchase_tax_fed_default ? "1" : "0");
  appendField(fd, fields, "purchase_tax_wht_default", form.purchase_tax_wht_default ? "1" : "0");
  appendField(fd, fields, "advance_tax_enabled", form.advance_tax_enabled ? "1" : "0");
  appendField(fd, fields, "advance_tax_shop_atl", form.advance_tax_shop_atl ? "1" : "0");
  appendField(fd, fields, "advance_tax_atl_rate", String(form.advance_tax_atl_rate ?? 0.5));
  appendField(fd, fields, "advance_tax_non_atl_rate", String(form.advance_tax_non_atl_rate ?? 2.5));
  appendField(fd, fields, "advance_tax_wholesale_mode", form.advance_tax_wholesale_mode === "absorb" ? "absorb" : "charge");
  appendField(fd, fields, "advance_tax_purchase_record", form.advance_tax_purchase_record !== false ? "1" : "0");
  appendField(fd, fields, "zakat_enabled", form.zakat_enabled ? "1" : "0");
  appendField(fd, fields, "zakat_valuation_basis", form.zakat_valuation_basis || "retail");
  appendField(fd, fields, "zakat_nisab_basis", form.zakat_nisab_basis || "silver");
  appendField(fd, fields, "zakat_silver_price_per_tola", String(form.zakat_silver_price_per_tola ?? 0));
  appendField(fd, fields, "zakat_gold_price_per_tola", String(form.zakat_gold_price_per_tola ?? 0));
  appendField(fd, fields, "zakat_metal_price_date", form.zakat_metal_price_date || "");
  appendField(fd, fields, "zakat_metal_price_source", form.zakat_metal_price_source || "");
  appendField(fd, fields, "zakat_doubtful_percent", String(form.zakat_doubtful_percent ?? 0));
  appendField(fd, fields, "zakat_liabilities_mode", form.zakat_liabilities_mode || "due_12m");
  appendField(fd, fields, "zakat_include_advance_tax", form.zakat_include_advance_tax ? "1" : "0");
  appendField(fd, fields, "zakat_anniversary_type", form.zakat_anniversary_type || "hijri");
  appendField(fd, fields, "zakat_anniversary_date", form.zakat_anniversary_date || "");
  appendField(fd, fields, "refill_enabled", form.refill_enabled ? "1" : "0");
  appendField(fd, fields, "refill_exclude_controlled", form.refill_exclude_controlled ? "1" : "0");
  appendField(fd, fields, "refill_exclude_antibiotics", form.refill_exclude_antibiotics ? "1" : "0");
  appendField(fd, fields, "refill_default_cycle_days", String(form.refill_default_cycle_days ?? 30));
  appendField(fd, fields, "refill_reminder_lead_days", String(form.refill_reminder_lead_days ?? 3));
  appendField(fd, fields, "refill_whatsapp_template", form.refill_whatsapp_template ?? "");
  appendField(fd, fields, "whatsapp_automation_enabled", form.whatsapp_automation_enabled ? "1" : "0");
  appendField(fd, fields, "wa_bot_enabled", form.wa_bot_enabled ? "1" : "0");
  appendField(fd, fields, "wa_bot_kill_switch", form.wa_bot_kill_switch ? "1" : "0");
  appendField(fd, fields, "wa_bot_mode", form.wa_bot_mode === "auto" ? "auto" : "draft");
  appendField(fd, fields, "wa_bot_model_enabled", form.wa_bot_model_enabled ? "1" : "0");
  appendField(fd, fields, "wa_bot_auto_shop_info", form.wa_bot_auto_shop_info ? "1" : "0");
  appendField(fd, fields, "wa_bot_auto_app_offer", form.wa_bot_auto_app_offer ? "1" : "0");
  appendField(fd, fields, "wa_bot_auto_product", form.wa_bot_auto_product ? "1" : "0");
  appendField(fd, fields, "wa_bot_auto_order_status", form.wa_bot_auto_order_status ? "1" : "0");
  appendField(fd, fields, "wa_bot_auto_delivery", form.wa_bot_auto_delivery ? "1" : "0");
  appendField(fd, fields, "wa_bot_prescription_enabled", form.wa_bot_prescription_enabled ? "1" : "0");
  appendField(fd, fields, "wa_bot_auto_prescription", form.wa_bot_auto_prescription ? "1" : "0");
  appendField(fd, fields, "wa_bot_voice_enabled", form.wa_bot_voice_enabled ? "1" : "0");
  appendField(fd, fields, "wa_bot_auto_voice", form.wa_bot_auto_voice ? "1" : "0");
  appendField(fd, fields, "wa_bot_disclosure_enabled", form.wa_bot_disclosure_enabled ? "1" : "0");
  appendField(fd, fields, "wa_bot_disclosure_text", form.wa_bot_disclosure_text ?? "");
  appendField(fd, fields, "wa_bot_handoff_behavior", form.wa_bot_handoff_behavior === "silent" ? "silent" : "draft_notice");
  appendField(fd, fields, "wa_bot_rate_per_contact_hour", String(form.wa_bot_rate_per_contact_hour ?? 10));
  appendField(fd, fields, "wa_bot_rate_global_hour", String(form.wa_bot_rate_global_hour ?? 60));
  appendField(fd, fields, "wa_bot_shop_hours", form.wa_bot_shop_hours ?? "");
  appendField(fd, fields, "wa_bot_app_download_url", form.wa_bot_app_download_url ?? "");
  appendField(fd, fields, "wa_bot_app_offer_text", form.wa_bot_app_offer_text ?? "");
  appendField(fd, fields, "wa_bot_delivery_info", form.wa_bot_delivery_info ?? "");
  appendField(fd, fields, "business_mode", normalizeBusinessMode(form.business_mode));
  appendField(fd, fields, "distribution_licence_mode", normalizeLicenceMode(form.distribution_licence_mode));
  appendField(fd, fields, "distribution_licence_warn_days", String(form.distribution_licence_warn_days ?? DEFAULT_LICENCE_WARN_DAYS));
  appendField(fd, fields, "distribution_customer_types", JSON.stringify(parseCustomerTypes(form.distribution_customer_types)));
  appendField(fd, fields, "distribution_doctor_label", String(form.distribution_doctor_label || "").trim() || DEFAULT_DOCTOR_LABEL);
  appendField(fd, fields, "distribution_print_licence_ntn", form.distribution_print_licence_ntn ? "1" : "0");
  appendField(fd, fields, "distribution_require_company_on_purchase", normalizeCompanyOnPurchaseMode(form.distribution_require_company_on_purchase));
  appendField(fd, fields, "distribution_require_route_mode", normalizeRouteMode(form.distribution_require_route_mode));
  appendField(fd, fields, "distribution_medrep_commission_percent", String(normalizeCommissionPercent(form.distribution_medrep_commission_percent)));
  appendField(fd, fields, "distribution_require_medrep_mode", normalizeRequireMedrepMode(form.distribution_require_medrep_mode));
  appendField(fd, fields, "store_urdu_name", form.store_urdu_name ?? "");
  appendField(fd, fields, "store_urdu_address", form.store_urdu_address ?? "");
  appendField(fd, fields, "urdu_reports_paper_default", form.urdu_reports_paper_default || "a4");
  appendField(fd, fields, "excel_formats_reminder_enabled", form.excel_formats_reminder_enabled ? "1" : "0");
  appendField(fd, fields, "excel_formats_reminder_day", String(form.excel_formats_reminder_day ?? 1));
  appendField(fd, fields, "warranty_split_enabled", form.warranty_split_enabled ? "1" : "0");
  appendField(fd, fields, "warranty_terms_text", form.warranty_terms_text ?? "");
  appendField(fd, fields, "cheque_bounce_charge", String(form.cheque_bounce_charge ?? 0));
  appendField(fd, fields, "cheque_due_alert_days", String(form.cheque_due_alert_days ?? 3));
  appendField(fd, fields, "samples_expiry_alert_days", String(form.samples_expiry_alert_days ?? 30));
  appendField(fd, fields, "shift_require_mode", normalizeShiftMode(form.shift_require_mode));
  appendField(fd, fields, "shift_variance_approval_required", form.shift_variance_approval_required ? "1" : "0");
  appendField(fd, fields, "invoice_book_mode", normalizeBookMode(form.invoice_book_mode));
  appendField(fd, fields, "distribution_claims_enabled", form.distribution_claims_enabled ? "1" : "0");
  appendField(fd, fields, "distribution_claim_approval_required", form.distribution_claim_approval_required ? "1" : "0");
  appendField(fd, fields, "distribution_claim_types", JSON.stringify(parseClaimTypes(form.distribution_claim_types)));
  appendField(fd, fields, "distribution_claim_expiry_window_days", String(form.distribution_claim_expiry_window_days ?? 90));
  appendField(fd, fields, "distribution_claim_settlement_default", form.distribution_claim_settlement_default || "credit_note");
  appendField(fd, fields, "distribution_recovery_print_default", form.distribution_recovery_print_default === "thermal" ? "thermal" : "a4");
  appendField(fd, fields, "distribution_recovery_urdu_headings", form.distribution_recovery_urdu_headings ? "1" : "0");
  appendField(fd, fields, "distribution_recovery_show_zero_balance", form.distribution_recovery_show_zero_balance ? "1" : "0");
  appendField(fd, fields, "distribution_collection_allocation_default", form.distribution_collection_allocation_default === "manual" ? "manual" : "oldest_first");
  appendField(fd, fields, "distribution_dead_stock_days", String(form.distribution_dead_stock_days ?? 90));
  appendField(fd, fields, "distribution_report_compare_default", form.distribution_report_compare_default || "previous_month");
  appendField(fd, fields, "distribution_gatepass_enabled", form.distribution_gatepass_enabled ? "1" : "0");
  appendField(fd, fields, "distribution_gatepass_cartons_mode", form.distribution_gatepass_cartons_mode || "warn");
  appendField(fd, fields, "distribution_gatepass_freight_mode", form.distribution_gatepass_freight_mode || "warn");
  appendField(fd, fields, "distribution_gatepass_number_prefix", String(form.distribution_gatepass_number_prefix || "GP"));
  appendField(fd, fields, "distribution_gatepass_number_next", String(form.distribution_gatepass_number_next ?? 1));
  appendField(fd, fields, "distribution_gatepass_print_a4_copies", String(form.distribution_gatepass_print_a4_copies ?? 2));
  appendField(fd, fields, "distribution_gatepass_print_thermal_copies", String(form.distribution_gatepass_print_thermal_copies ?? 1));
  appendField(fd, fields, "distribution_schemes_enabled", form.distribution_schemes_enabled ? "1" : "0");
  appendField(fd, fields, "distribution_scheme_auto_apply", form.distribution_scheme_auto_apply ? "1" : "0");
  appendField(fd, fields, "distribution_scheme_approval_required", form.distribution_scheme_approval_required ? "1" : "0");
  appendField(fd, fields, "distribution_scheme_manual_override_permission", String(form.distribution_scheme_manual_override_permission || "schemes.manual-override"));
  appendField(fd, fields, "distribution_scheme_rest_end_rule", form.distribution_scheme_rest_end_rule || "carry_forward");
  appendField(fd, fields, "distribution_late_discount_approval_required", form.distribution_late_discount_approval_required ? "1" : "0");
  appendField(fd, fields, "distribution_period_lock_policy", ["off", "warn", "enforce"].includes(form.distribution_period_lock_policy) ? form.distribution_period_lock_policy : "off");
  // Manager PIN + reason ride along only when entered (server needs
  // them solely to weaken the lock; they are not settings fields).
  if (form.period_lock_policy_pin) fd.append("period_lock_policy_pin", String(form.period_lock_policy_pin));
  if (form.period_lock_policy_reason) fd.append("period_lock_policy_reason", String(form.period_lock_policy_reason));
  appendField(fd, fields, "distribution_period_stock_count_required", form.distribution_period_stock_count_required ? "1" : "0");
  appendField(fd, fields, "distribution_period_close_reminder", form.distribution_period_close_reminder ? "1" : "0");
  appendField(fd, fields, "distribution_period_backup_max_age_days", String(form.distribution_period_backup_max_age_days ?? 7));
  appendField(fd, fields, "distribution_excel_reminder_enabled", form.distribution_excel_reminder_enabled ? "1" : "0");
  appendField(fd, fields, "distribution_excel_auto_send_enabled", form.distribution_excel_auto_send_enabled ? "1" : "0");
  appendField(fd, fields, "distribution_excel_recovery_sheet_default", form.distribution_excel_recovery_sheet_default ? "1" : "0");
  appendField(fd, fields, "distribution_print_language", ["english", "urdu", "both"].includes(form.distribution_print_language) ? form.distribution_print_language : "english");
  appendField(fd, fields, "distribution_urdu_font_size", String(form.distribution_urdu_font_size ?? 100));
  appendField(fd, fields, "distribution_print_previous_balance", form.distribution_print_previous_balance ? "1" : "0");
  appendField(fd, fields, "distribution_request_whatsapp_number", form.distribution_request_whatsapp_number || "");
  appendField(fd, fields, "distribution_request_whatsapp_message", form.distribution_request_whatsapp_message || "");
  appendField(fd, fields, "distribution_help_language", form.distribution_help_language === "urdu" ? "urdu" : "english");
  appendField(fd, fields, "phone_upload_enabled", form.phone_upload_enabled ? "1" : "0");
  appendField(fd, fields, "phone_upload_document_approval", form.phone_upload_document_approval === "direct" ? "direct" : "approval");
  return fd;
}

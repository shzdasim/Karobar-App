// Comprehensive Settings catalog (Malik, 2026-12-27): every setting
// lives on ONE Settings page with top tabs + search. This file is the
// single map old home -> new tab. The 153 grouped fields
// (SETTINGS_FIELD_GROUPS in settingsForm.js) are partitioned across
// tabs below — each field exactly once, same key/default/save API as
// before; a tab's Save posts only that tab's fields. Settings that
// live outside that form (WhatsApp connection, tracking, backup
// schedule, ...) are listed in EXTRA_SETTINGS with their own APIs
// unchanged. Distribution Module 1 (paid add-on): Business Mode is
// its own tab beside Business Profile; the distribution licence /
// customer-type fields live in Sales (design shot 22).
import { SETTINGS_FIELD_GROUPS } from "./settingsForm.js";

const S = ["setting.view"];

export const SETTINGS_TABS = [
  { id: "general", label: "Business Profile", group: "Shop", subtitle: "Shop name, logo, address, phone & currency", perms: S,
    fields: ["store_name", "phone_number", "address", "license_number",
      "currency_code", "currency_symbol", "currency_position", "currency_decimal_places"],
    keywords: "shop store name logo address phone contact currency rupee rs profile identity" },
  { id: "business-mode", label: "Business Mode", group: "Shop", subtitle: "Retail, Distribution, or both together (paid add-on)", perms: S,
    fields: ["business_mode"],
    keywords: "business mode retail distribution both add-on addon paid supply towns salesmen how does your business sell" },
  { id: "distribution", label: "Distribution", group: "Shop", subtitle: "Gatepass, schemes & rates, claims, recovery & group reports", perms: S,
    fields: ["distribution_require_company_on_purchase", "distribution_require_route_mode",
      "distribution_medrep_commission_percent", "distribution_require_medrep_mode",
      "store_urdu_name", "store_urdu_address", "urdu_reports_paper_default", "excel_formats_reminder_enabled", "excel_formats_reminder_day", "warranty_split_enabled", "warranty_terms_text", "cheque_bounce_charge", "cheque_due_alert_days", "samples_expiry_alert_days", "shift_require_mode", "shift_variance_approval_required", "invoice_book_mode",
      "distribution_claims_enabled", "distribution_claim_approval_required",
      "distribution_claim_types", "distribution_claim_expiry_window_days",
      "distribution_claim_settlement_default", "distribution_recovery_print_default",
      "distribution_recovery_urdu_headings", "distribution_recovery_show_zero_balance",
      "distribution_collection_allocation_default", "distribution_dead_stock_days",
      "distribution_report_compare_default",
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
      "distribution_period_lock_policy",
      "distribution_period_stock_count_required", "distribution_period_close_reminder",
      "distribution_period_backup_max_age_days",
      "distribution_excel_reminder_enabled",
      "distribution_excel_auto_send_enabled", "distribution_excel_recovery_sheet_default",
      "distribution_request_whatsapp_number",
      "distribution_request_whatsapp_message",
      "distribution_help_language",
    ],
    keywords: "distribution trial licence license addon add-on renewal expiry whatsapp request help urdu training setup wizard start empty gatepass supply challan builty freight carton packing scheme bonus rate price list rest bonus late discount claim claims expiry claim recovery udhar collection dead stock day book cash book settlement credit note group report compare period close lock month close year close opening balance unlock excel pack principal xlsx monthly pack company ledger companys require company on purchase allocation parked opening block zone route towns areas pd2010 mapping require block zone urdu reports excel formats warranty cheque bounce samples shift invoice book serial" },
  { id: "sales", label: "Sales", group: "Shop", subtitle: "Retail / wholesale, shop type, loyalty, insurance & Home Use", perms: S,
    fields: ["sale_system", "shop_type", "retail_license_number", "wholesale_license_number",
      "distribution_licence_mode", "distribution_licence_warn_days",
      "distribution_customer_types", "distribution_doctor_label",
      "distribution_print_licence_ntn",
      ...SETTINGS_FIELD_GROUPS.sale.filter((f) => f.startsWith("loyalty_")),
      "insurance_enabled", "home_issue_pin_threshold"],
    keywords: "sale retail wholesale distribution counter billing loyalty points rewards insurance tpa home personal use discount udhar credit licence ntn customer types doctor pmdc warn enforce expiry" },
  { id: "purchases", label: "Purchases", group: "Shop", subtitle: "Purchase tax fields & invoice scanning (OCR)", perms: S,
    fields: [...SETTINGS_FIELD_GROUPS.purchase],
    keywords: "purchase buy supplier tax gst further fed wht ocr scan photo invoice scanning smart" },
  { id: "phone-upload", label: "Phone Upload", group: "Shop", subtitle: "Connect a phone once, approve documents in Upload Inbox", perms: S,
    fields: [...SETTINGS_FIELD_GROUPS.phone_upload],
    keywords: "phone upload qr connect mobile camera document licence ntn invoice inbox approval direct save retry" },
  { id: "products", label: "Products & Pharmacy", group: "Shop", subtitle: "Prescription rules, stickers, refills, expiry warning & product images", perms: S,
    fields: [...SETTINGS_FIELD_GROUPS.products],
    keywords: "product medicine pharmacy rx prescription controlled sticker dosage refill expiry warning cold chain fridge interaction image photo picture" },
  { id: "printing", label: "Printing & PDF", group: "Shop", subtitle: "Printer, paper size, templates, PDF sharing & print identity", perms: S,
    fields: [...SETTINGS_FIELD_GROUPS.sale.filter((f) =>
      !["sale_system", "shop_type"].includes(f) && !f.startsWith("currency_") &&
      !f.startsWith("loyalty_") && f !== "insurance_enabled" && f !== "home_issue_pin_threshold"),
      "drug_licence_no", "ntn_no", "strn_no", "bank_details", "payment_qr_text"],
    keywords: "print printer receipt thermal a4 paper roll scale calibration template pdf share document bank qr ntn strn licence note urdu print language nastaliq bill" },
  { id: "whatsapp", label: "WhatsApp", group: "Customers", subtitle: "Link shop number, business profile & AI reply assistant", perms: S,
    fields: [...SETTINGS_FIELD_GROUPS.whatsapp],
    keywords: "whatsapp message chat qr link connection bot auto reply voice prescription customer" },
  { id: "bookers", label: "Bookers & Field Force", group: "Customers", subtitle: "GPS tracking, map & geofence settings", perms: ["field_force.settings.manage", "field_force.manage", "booker.manage"],
    fields: [],
    keywords: "booker field force tracking gps map location salesman route geofence visit" },
  { id: "tax", label: "Tax & FBR", group: "Money", subtitle: "FBR digital invoicing, Advance Tax 236H & Zakat", perms: S,
    fields: [...SETTINGS_FIELD_GROUPS.finance],
    keywords: "tax fbr fiscal digital invoicing pos ntn strn hs code scenario 236h advance atl filer zakat withholding" },
  { id: "smtp", label: "Email", group: "Money", subtitle: "Send invoice PDFs by email (SMTP)", perms: S,
    fields: SETTINGS_FIELD_GROUPS.global.filter((f) => f.startsWith("smtp_")),
    keywords: "email smtp mail send pdf invoice host port password" },
  { id: "ai", label: "AI Assistant", group: "System", subtitle: "Cube AI providers, models & daily limits", perms: S,
    fields: [...SETTINGS_FIELD_GROUPS.ai],
    keywords: "ai assistant cube groq gemini provider model api key copilot guide" },
  { id: "security", label: "Users & Security", group: "System", subtitle: "Operator PIN for discount, void, drawer & sensitive actions", perms: S,
    fields: [...SETTINGS_FIELD_GROUPS.security],
    keywords: "users security operator pin passcode staff discount void drawer permission code" },
  { id: "backup", label: "Backup & Server", group: "System", subtitle: "Backup schedule, encryption, server mode & terminals", perms: ["setting.view", "backup.view", "sqlite-import.manage"],
    fields: [],
    keywords: "backup restore database server terminals pairing sessions diagnostics storage schedule encryption import export" },
  { id: "navigation", label: "Appearance", group: "System", subtitle: "Light / dark mode & screen layout", perms: S,
    fields: ["navigation_style", "sidebar_evening_halo_enabled"],
    keywords: "appearance theme dark light mode colour color navigation sidebar layout display mascot evening halo wasooli" },
  { id: "license", label: "License", group: "System", subtitle: "Activation, plan & expiry", perms: S,
    fields: [],
    keywords: "license licence activation key plan expiry modules seats" },
  { id: "user-manual", label: "Help", group: "System", subtitle: "About, version, updates, manual & keyboard shortcuts", perms: S,
    fields: [],
    keywords: "help manual guide training documentation how to tutorial shortcuts about version update updates check for updates app version" },
];

// City Pharmacy branch only: Customer App configuration. Deals,
// Coupons, App Content and delivery charges are day-to-day
// operations and stay in Online Orders; only configuration moves.
export const CITY_SETTINGS_TAB = {
  id: "customer-app", label: "Customer App", group: "Customers",
  subtitle: "Online ordering, delivery, pickup & app profile",
  perms: ["customer_app.settings"], fields: [],
  keywords: "customer app online order ordering catalogue catalog publish delivery pickup cod cash profile blocklist otp watcher",
};

const extra = (tab, key, label, synonyms = "", perms = null) =>
  ({ tab, key, label, synonyms, ...(perms ? { perms } : {}) });

// Settings outside SETTINGS_FIELD_GROUPS — same components/APIs,
// re-homed into the tab shown. Counted in the search index proof.
export const EXTRA_SETTINGS = [
  extra("general", "logo", "Shop logo", "picture image brand"),
  // WhatsApp connection (WhatsAppSettingsTab / WhatsAppSetting)
  extra("whatsapp", "whatsapp_enabled", "WhatsApp connection on/off", "link qr connect"),
  extra("whatsapp", "whatsapp_provider", "WhatsApp provider", "local agent connection"),
  extra("whatsapp", "whatsapp_access_token", "WhatsApp access token", "api token key"),
  extra("whatsapp", "whatsapp_phone_number_id", "WhatsApp phone number ID", "api number"),
  extra("whatsapp", "whatsapp_business_account_id", "WhatsApp business account ID", "api account"),
  extra("whatsapp", "whatsapp_api_version", "WhatsApp API version", "api"),
  extra("whatsapp", "whatsapp_api_url", "WhatsApp API URL", "api link"),
  extra("whatsapp", "whatsapp_default_country_code", "WhatsApp default country code", "92 pakistan dialling"),
  extra("whatsapp", "whatsapp_template_name", "WhatsApp template name", "message template"),
  extra("whatsapp", "whatsapp_template_language", "WhatsApp template language", "message template urdu english"),
  extra("whatsapp", "whatsapp_auto_fallback", "WhatsApp automatic fallback", "connection fallback"),
  extra("whatsapp", "whatsapp_media_retention_days", "WhatsApp media keep days", "photos videos storage delete retention"),
  extra("whatsapp", "wa_business_profile", "WhatsApp business profile", "name photo about category catalogue"),
  extra("whatsapp", "wa_privacy", "WhatsApp privacy", "last seen photo read receipts"),
  extra("whatsapp", "wa_linked_devices", "WhatsApp linked devices (QR link)", "qr scan pair phone sync agent"),
  // Products & Pharmacy outside the form
  extra("products", "expiry_warning_days", "Expiry warning days (all products)", "near expiry alert notification days batch"),
  extra("products", "image_finder_enabled", "Product Images finder on/off", "photo picture missing image dvago"),
  extra("products", "image_finder_provider", "Product Images source", "photo picture provider dvago dawai google"),
  extra("products", "image_finder_max_results", "Product Images results per search", "photo picture"),
  extra("products", "image_finder_google_key", "Product Images Google API key", "photo picture google key"),
  extra("products", "image_finder_google_cx", "Product Images Google search engine ID", "photo picture google cx"),
  // Bookers & Field Force tracking (own API, own permission)
  ...[
    ["live_threshold_sec", "Live tracking threshold (seconds)"],
    ["delayed_threshold_sec", "Delayed tracking threshold (seconds)"],
    ["offline_threshold_sec", "Offline threshold (seconds)"],
    ["accuracy_warning_m", "GPS accuracy warning (meters)"],
    ["geofence_distance_m", "Geofence distance (meters)"],
    ["update_frequency_sec", "Mobile location update frequency (seconds)"],
    ["retention_days", "Location history keep days"],
    ["map_provider", "Map provider"],
    ["map_style_key", "Map style"],
    ["map_style_url", "Map style URL"],
    ["default_zoom", "Map default zoom"],
    ["default_center_lat", "Shop map latitude"],
    ["default_center_lng", "Shop map longitude"],
  ].map(([k, l]) => extra("bookers", k, l, "gps tracking map booker salesman location",
    ["field_force.settings.manage", "field_force.manage", "booker.manage"])),
  // Backup schedule + storage + encryption (backup.* permissions)
  ...[
    ["backup_is_automated", "Automatic backups on/off"],
    ["backup_frequency", "Backup frequency (daily / weekly / monthly)"],
    ["backup_time_of_day", "Backup time of day"],
    ["backup_day_of_week", "Backup day of week"],
    ["backup_day_of_month", "Backup day of month"],
    ["backup_type", "Automatic backup type"],
    ["backup_max_backups_keep", "Backups to keep (count)"],
    ["backup_retention_days", "Backup keep days (retention)"],
    ["backup_notify_on_failure", "Email me if backup fails"],
    ["backup_notification_email", "Backup failure email address"],
    ["backup_storage_destination", "Backup storage destination"],
    ["backup_custom_backup_path", "Backup custom folder path"],
    ["backup_offsite_path", "Backup offsite copy folder"],
    ["backup_encryption", "Backup encryption password"],
  ].map(([k, l]) => extra("backup", k, l, "backup restore schedule storage folder encryption password",
    ["backup.view"])),
  // Backup & Server dashboard (setting.view, as before)
  extra("backup", "server_mode", "Server mode (shop server / standalone)", "multi terminal counter pc"),
  extra("backup", "terminals", "Terminals & pairing", "counter pc pairing code authorize"),
  extra("backup", "server_sessions", "Connected sessions", "logged in users revoke"),
  extra("backup", "server_diagnostics", "Server diagnostics", "health check storage database"),
  extra("backup", "export_database", "Export database", "download database copy"),
  extra("backup", "import_database", "Import database / SQLite", "upload database restore"),
  extra("backup", "sqlite_import", "SQLite data import", "import old data migration", ["sqlite-import.manage"]),
  // Appearance / License / Help / Security / Printing extras
  extra("navigation", "theme_mode", "Light / dark mode", "theme appearance night day"),
  extra("navigation", "bottom_mascot", "Bottom roaming Cube mascot", "cube character animation"),
  extra("license", "license_activation", "License activation & plan", "key activation expiry plan modules"),
  extra("user-manual", "user_manual", "User manual & guides", "help how to training shortcuts"),
  extra("user-manual", "about_version", "About Karobar-App — version", "about app version build which version"),
  extra("user-manual", "check_for_updates", "Check for updates", "update updates new version upgrade download latest"),
  extra("security", "operator_pin_codes", "Employee operator PIN codes", "staff passcode 4 digit assign"),
  extra("printing", "print_layout_designer", "Print layout designer", "template design elements receipt layout"),
];

export const CITY_EXTRA_SETTINGS = [
  ...[
    ["customer_app_enabled", "Customer ordering on/off"],
    ["customer_app_show_unavailable", "Show Not Available items in app"],
    ["customer_app_hide_no_price", "Hide items with no price in app"],
    ["customer_app_safety_buffer", "App safety buffer (units)"],
    ["customer_app_stale_pause_hours", "Pause ordering if catalogue is stale (hours)"],
    ["customer_app_publish", "Publish catalogue to app"],
    ["customer_app_watcher", "Order watcher & OTP service"],
    ["customer_app_keep_pc_on", "Keep shop PC on 24/7"],
    ["customer_app_whatsapp_alert", "WhatsApp alert on new app order"],
    ["customer_app_alert_number", "App order alert WhatsApp number"],
    ["customer_app_pickup", "Pickup from shop"],
    ["customer_app_home_delivery", "Home delivery"],
    ["customer_app_shop_open_time", "Shop opens (app)"],
    ["customer_app_shop_close_time", "Shop closes (app)"],
    ["customer_app_accept_24_7", "Accept app orders 24/7"],
    ["customer_app_delivery_areas", "Delivery areas note"],
    ["customer_app_display_name", "App display name"],
    ["customer_app_tagline", "App tagline"],
    ["customer_app_display_phone", "App phone number"],
    ["customer_app_display_whatsapp", "App WhatsApp number"],
    ["customer_app_display_address", "App address"],
    ["customer_app_show_licence", "Show licence number in app"],
    ["customer_app_max_orders_per_day", "Max app orders per phone per day"],
    ["customer_app_confirm_call_threshold", "Confirm-call threshold (Rs.)"],
    ["customer_app_prescription_keep_days", "Keep prescription photos (days)"],
    ["customer_app_blocklist", "Block a phone number from ordering"],
  ].map(([k, l]) => extra("customer-app", k, l,
    "customer app online order delivery pickup catalogue otp", ["customer_app.settings"])),
];

// Layman labels for grouped fields (humanized key is the fallback).
export const FIELD_LABELS = {
  store_name: "Shop name", phone_number: "Shop phone number", address: "Shop address",
  license_number: "Licence number", retail_license_number: "Retail licence number",
  wholesale_license_number: "Wholesale licence number", drug_licence_no: "Drug licence number (print)",
  ntn_no: "NTN number (print)", strn_no: "STRN number (print)",
  bank_details: "Bank details (print)", payment_qr_text: "Payment QR text (print)",
  navigation_style: "Navigation style",
  sidebar_evening_halo_enabled: "Sidebar evening halo (Recovery & day-close in the evening)",
  sale_system: "Sale system (Retail / Wholesale / Both)", shop_type: "Shop type",
  business_mode: "Business Mode (Retail / Distribution / Both)",
  distribution_licence_mode: "Distribution customer licence & NTN rule (Off / Warn / Enforce)",
  distribution_licence_warn_days: "Warn when customer licence expires within (days)",
  distribution_customer_types: "Distribution customer types (editable list)",
  distribution_doctor_label: "Doctor registration label (PMDC)",
  distribution_print_licence_ntn: "Print customer licence No. + NTN on distribution invoice",
  distribution_require_company_on_purchase: "Company (Principal) on purchase invoice (Off / Warn / Enforce)",
  distribution_require_route_mode: "Block / Zone on distribution invoice (Off / Warn / Enforce)",
  distribution_medrep_commission_percent: "Med rep commission % (default, when a rep has no own %)",
  distribution_require_medrep_mode: "Med Rep / Doctor on distribution invoice (Off / Warn / Enforce)",
  store_urdu_name: "Shop name in Urdu (Urdu reports)",
  store_urdu_address: "Shop address in Urdu (Urdu reports)",
  urdu_reports_paper_default: "Urdu reports default paper (A4 / thermal)",
  excel_formats_reminder_enabled: "Company Excel format reminder (never auto-send)",
  excel_formats_reminder_day: "Company Excel reminder day of month",
  warranty_split_enabled: "Warranty split printing on/off",
  warranty_terms_text: "Warranty terms text (default)",
  cheque_bounce_charge: "Cheque bounce charge (Rs)",
  cheque_due_alert_days: "Cheque due alert days",
  samples_expiry_alert_days: "Samples expiry alert days",
  shift_require_mode: "Require shift on bill (Off / Warn / Enforce)",
  shift_variance_approval_required: "Shift variance approval before journal",
  invoice_book_mode: "Invoice book serials (Off / Optional / Required)",
  distribution_claims_enabled: "Company claims on/off",
  distribution_claim_approval_required: "Manager approval before sending a claim",
  distribution_claim_types: "Claim types (editable list)",
  distribution_claim_expiry_window_days: "Expiry claim window (days before expiry)",
  distribution_claim_settlement_default: "Default claim settlement (credit note / cash / bank / next purchase)",
  distribution_recovery_print_default: "Recovery sheet print (A4 / thermal)",
  distribution_recovery_urdu_headings: "Urdu headings on recovery sheet",
  distribution_recovery_show_zero_balance: "Show zero-balance customers in recovery",
  distribution_collection_allocation_default: "Collection adjustment (oldest bill first / manual)",
  distribution_dead_stock_days: "Dead stock after (days not sold)",
  distribution_report_compare_default: "Group report compare default",
  distribution_gatepass_enabled: "Supply / Gatepass on/off",
  distribution_gatepass_cartons_mode: "Carton count required before gatepass issue (Off / Warn / Enforce)",
  distribution_gatepass_freight_mode: "Transporter + builty required before gatepass issue (Off / Warn / Enforce)",
  distribution_gatepass_number_prefix: "Gatepass number prefix (for example GP)",
  distribution_gatepass_number_next: "Gatepass next number",
  distribution_gatepass_print_a4_copies: "Gatepass challan A4 print copies",
  distribution_gatepass_print_thermal_copies: "Gatepass challan thermal print copies",
  distribution_schemes_enabled: "Schemes & Rates on/off",
  distribution_scheme_auto_apply: "Apply scheme automatically on distribution invoice",
  distribution_scheme_approval_required: "Manager approval before a scheme goes live",
  distribution_scheme_manual_override_permission: "Manual rate override permission name",
  distribution_scheme_rest_end_rule: "Rest-bonus at scheme end (carry forward / expire / give as discount)",
  distribution_late_discount_approval_required: "Manager approval before late discount posts",
  distribution_period_lock_policy: "Period lock after month close (Off / Warn / Enforce)",
  distribution_period_stock_count_required: "Stock count required before period close",
  distribution_period_close_reminder: "Month-close reminder on dashboard",
  distribution_period_backup_max_age_days: "Backup must be newer than (days) to close a month",
  distribution_excel_reminder_enabled: "Principal Excel Pack monthly reminder",
  distribution_excel_auto_send_enabled: "Excel Pack auto-send to companies (keep Off)",
  distribution_excel_recovery_sheet_default: "Include Recovery sheet in Excel Pack by default",
  distribution_request_whatsapp_number: "WhatsApp number for Distribution add-on requests (blank = hide button)",
  distribution_request_whatsapp_message: "WhatsApp message for Distribution add-on requests (blank = standard message, no price)",
  distribution_help_language: "Help & Training language (English / Urdu)",
  distribution_print_language: "Default print language (English / Urdu / Both)",
  distribution_urdu_font_size: "Urdu print font size (percent)",
  distribution_print_previous_balance: "Print previous balance + to-collect on bill",
  currency_code: "Currency code", currency_symbol: "Currency symbol (Rs.)",
  currency_position: "Currency position (before / after amount)",
  currency_decimal_places: "Currency decimal places",
  loyalty_enabled: "Loyalty points on/off", loyalty_earn_rs_per_point: "Loyalty: rupees spent per point",
  loyalty_point_value: "Loyalty: value of one point", loyalty_expiry_months: "Loyalty points expiry (months)",
  loyalty_min_redeem_points: "Loyalty: minimum points to redeem",
  loyalty_max_redeem_percent: "Loyalty: maximum redeem percent of bill",
  loyalty_exclude_controlled: "Loyalty: no points on controlled medicines",
  loyalty_excluded_category_ids: "Loyalty: excluded categories",
  loyalty_whatsapp_template: "Loyalty WhatsApp message",
  insurance_enabled: "Insurance / TPA billing on/off",
  home_issue_pin_threshold: "Home Use manager PIN above amount",
  printer_type: "Printer type (thermal / A4)", thermal_template: "Thermal receipt template",
  a4_template: "A4 invoice template", print_paper_width_mm: "Print paper width (mm)",
  print_margin_left_mm: "Print left margin (mm)", print_margin_right_mm: "Print right margin (mm)",
  print_margin_top_mm: "Print top margin (mm)", print_margin_bottom_mm: "Print bottom margin (mm)",
  print_font_scale: "Print font size scale", print_scale_mode: "Print scale mode",
  print_contrast_mode: "Print darkness / contrast", print_show_logo: "Show logo on print",
  print_paper_size_mm: "Printer paper roll size (mm)", print_left_offset_mm: "Move print left / right (mm)",
  print_geometry_version: "Print geometry version", print_printer_device: "Printer device",
  print_calibration_json: "Printer calibration (per printer)",
  share_paper_size: "PDF share paper size", share_show_logo: "Show logo on shared PDF",
  note: "Invoice closing note", note_en: "Invoice closing note (English)",
  note_ur: "Invoice closing note (Urdu)", whatsapp_message_en: "WhatsApp share message (English)",
  whatsapp_message_ur: "WhatsApp share message (Urdu)",
  purchase_tax_fields_enabled: "Purchase invoice tax fields on/off",
  purchase_tax_gst_default: "Purchase tax: GST column default",
  purchase_tax_further_default: "Purchase tax: Further Tax column default",
  purchase_tax_adv_default: "Purchase tax: Advance Tax column default",
  purchase_tax_fed_default: "Purchase tax: FED column default",
  purchase_tax_wht_default: "Purchase tax: WHT column default",
  purchase_ocr_enabled: "Invoice scanning (OCR) on/off",
  smart_ocr_enabled: "Smart OCR help on/off",
  phone_upload_enabled: "Phone Upload on/off",
  phone_upload_document_approval: "Phone documents: ask first or save directly",
  enable_dosage_stickers: "Dosage stickers on/off",
  enable_prescription_attachments: "Prescription attachments on/off",
  enable_drug_interaction_warnings: "Drug interaction warnings on/off",
  enable_cold_chain_log: "Cold chain (fridge) log on/off",
  rx_enforcement_mode: "Prescription rule (Off / Warn / Enforce)",
  clinical_check_mode: "Clinical checks (Off / Warn / Enforce)",
  dosage_sticker_config: "Dosage sticker design",
  refill_enabled: "Refill reminders on/off",
  refill_exclude_controlled: "Refills: exclude controlled medicines",
  refill_exclude_antibiotics: "Refills: exclude antibiotics",
  refill_default_cycle_days: "Refill cycle (days)", refill_reminder_lead_days: "Refill reminder days before",
  refill_whatsapp_template: "Refill WhatsApp message",
  smtp_enabled: "Email sending on/off", smtp_host: "Email server (SMTP host)",
  smtp_port: "Email server port", smtp_username: "Email username",
  smtp_password: "Email password", smtp_encryption: "Email encryption (TLS / SSL)",
  smtp_from_address: "Email from address", smtp_from_name: "Email from name",
  cube_ai_enabled: "Cube AI assistant on/off", cube_groq_enabled: "Cube AI Groq on/off",
  cube_groq_api_key: "Cube AI Groq API key", cube_groq_model: "Cube AI Groq model",
  cube_groq_daily_limit: "Cube AI Groq daily limit", cube_gemini_enabled: "Cube AI Gemini on/off",
  cube_gemini_api_key: "Cube AI Gemini API key", cube_gemini_model: "Cube AI Gemini model",
  cube_gemini_daily_limit: "Cube AI Gemini daily limit",
  require_operator_pin: "Require operator PIN", operator_pin_auto_submit: "Operator PIN auto-submit",
  operator_pin_modules: "Operator PIN required for (discount, void, drawer…)",
  fbr_enabled: "FBR digital invoicing on/off", fbr_environment: "FBR environment (sandbox / live)",
  fbr_mode: "FBR mode", fbr_bearer_token: "FBR bearer token",
  clear_fbr_bearer_token: "Clear FBR bearer token", fbr_pos_id: "FBR POS ID",
  fbr_seller_ntn: "FBR seller NTN", fbr_seller_strn: "FBR seller STRN",
  fbr_seller_province: "FBR seller province", fbr_sandbox_url: "FBR sandbox URL",
  fbr_production_url: "FBR production URL", fbr_default_hs_code: "FBR default HS code",
  fbr_default_sale_type: "FBR default sale type", fbr_default_rate: "FBR default tax rate",
  fbr_default_uom: "FBR default unit (UOM)", fbr_scenario_id: "FBR scenario ID",
  fbr_pos_fee_enabled: "FBR POS fee on/off", fbr_pos_fee_amount: "FBR POS fee amount",
  fbr_auto_sync: "FBR automatic sync",
  advance_tax_enabled: "Advance Tax 236H on/off", advance_tax_shop_atl: "Shop is on ATL (filer list)",
  advance_tax_atl_rate: "Advance Tax rate (ATL)", advance_tax_non_atl_rate: "Advance Tax rate (non-ATL)",
  advance_tax_wholesale_mode: "Advance Tax on wholesale (charge / absorb)",
  advance_tax_purchase_record: "Advance Tax purchase record",
  zakat_enabled: "Zakat calculation on/off", zakat_valuation_basis: "Zakat stock valuation basis",
  zakat_nisab_basis: "Zakat nisab basis (silver / gold)",
  zakat_silver_price_per_tola: "Silver price per tola", zakat_gold_price_per_tola: "Gold price per tola",
  zakat_metal_price_date: "Metal price date", zakat_metal_price_source: "Metal price source",
  zakat_doubtful_percent: "Zakat doubtful debts percent", zakat_liabilities_mode: "Zakat liabilities mode",
  zakat_include_advance_tax: "Zakat includes advance tax",
  zakat_anniversary_type: "Zakat anniversary type", zakat_anniversary_date: "Zakat anniversary date",
  whatsapp_automation_enabled: "Automatic product replies on WhatsApp",
  wa_bot_enabled: "WhatsApp AI reply assistant on/off",
  wa_bot_kill_switch: "WhatsApp bot kill switch (stop now)",
  wa_bot_mode: "WhatsApp bot mode (draft / auto-send)",
  wa_bot_model_enabled: "WhatsApp bot smart wording model",
  wa_bot_auto_shop_info: "Bot auto-reply: shop hours & address",
  wa_bot_auto_app_offer: "Bot auto-reply: app download & offer",
  wa_bot_auto_product: "Bot auto-reply: medicine available & price",
  wa_bot_auto_order_status: "Bot auto-reply: order status",
  wa_bot_auto_delivery: "Bot auto-reply: delivery information",
  wa_bot_prescription_enabled: "Bot reads prescription photos",
  wa_bot_auto_prescription: "Bot auto-reply to prescription photos",
  wa_bot_voice_enabled: "Bot listens to voice notes",
  wa_bot_auto_voice: "Bot auto-reply to voice notes",
  wa_bot_disclosure_enabled: "Bot tells customer it is automatic",
  wa_bot_disclosure_text: "Bot disclosure message",
  wa_bot_handoff_behavior: "Bot handoff to a person behaviour",
  wa_bot_rate_per_contact_hour: "Bot replies per customer per hour",
  wa_bot_rate_global_hour: "Bot replies per hour (all customers)",
  wa_bot_shop_hours: "Shop hours (for bot replies)",
  wa_bot_app_download_url: "App download link (for bot)",
  wa_bot_app_offer_text: "App offer text (for bot)",
  wa_bot_delivery_info: "Delivery information (for bot)",
};

export const FIELD_SYNONYMS = {
  sale_system: "retail wholesale distribution business mode both channels",
  business_mode: "retail distribution both add-on addon paid supply how does your business sell",
  distribution_licence_mode: "licence license ntn expiry expired warn enforce distribution customer",
  distribution_licence_warn_days: "licence license expiry warn days distribution",
  distribution_customer_types: "customer type pharmacy wholesale doctor institute distributor stockist",
  distribution_doctor_label: "doctor pmdc registration label council",
  distribution_print_licence_ntn: "print licence license ntn invoice distribution",
  distribution_claims_enabled: "claim claims company expiry damage scheme",
  distribution_claim_approval_required: "claim approval manager before send",
  distribution_claim_types: "claim type expiry damage rate difference scheme shortage",
  distribution_claim_expiry_window_days: "expiry claim window days near expiry batch",
  distribution_claim_settlement_default: "settlement credit note cash bank adjust next purchase claim",
  distribution_recovery_print_default: "recovery sheet print a4 thermal udhar",
  distribution_recovery_urdu_headings: "urdu headings recovery sheet print",
  distribution_recovery_show_zero_balance: "zero balance customer recovery udhar",
  distribution_collection_allocation_default: "collection allocation oldest bill first manual fifo recovery",
  invoice_book_mode: "day book cash book invoice book serials",
  cheque_bounce_charge: "cheque bounce charge bank",
  warranty_split_enabled: "warranty split invoice",
  shift_require_mode: "shift sales counter shift z report",
  samples_expiry_alert_days: "samples expiry alert doctor samples",
  excel_formats_reminder_enabled: "excel formats company excel reminder",
  distribution_gatepass_enabled: "gatepass supply gate pass",
  distribution_dead_stock_days: "dead stock days not sold slow sleeping",
  distribution_report_compare_default: "group report compare previous month period last year",
  distribution_gatepass_enabled: "gatepass supply challan delivery builty freight packing",
  distribution_gatepass_cartons_mode: "carton cartons packing gatepass warn enforce",
  distribution_gatepass_freight_mode: "freight builty transporter gatepass warn enforce",
  distribution_gatepass_number_prefix: "gatepass number prefix series challan",
  distribution_gatepass_number_next: "gatepass next number series challan",
  distribution_gatepass_print_a4_copies: "gatepass challan print a4 copies",
  distribution_gatepass_print_thermal_copies: "gatepass challan print thermal copies roll",
  distribution_schemes_enabled: "scheme bonus rate declaration price list",
  distribution_scheme_auto_apply: "scheme auto apply invoice bonus discount rate",
  distribution_scheme_approval_required: "scheme approval manager declaration",
  distribution_scheme_manual_override_permission: "manual rate override permission scheme price",
  distribution_scheme_rest_end_rule: "rest bonus scheme end carry forward expire discount",
  distribution_late_discount_approval_required: "late discount approval manager credit scheme",
  distribution_period_lock_policy: "period close lock month close year close locked enforce warn off",
  distribution_period_stock_count_required: "stock count period close month close required",
  distribution_period_close_reminder: "month close reminder dashboard period close",
  distribution_period_backup_max_age_days: "backup days period close month close required",
  distribution_excel_reminder_enabled: "excel pack principal monthly reminder company xlsx",
  distribution_excel_auto_send_enabled: "excel pack auto send email whatsapp principal company",
  distribution_excel_recovery_sheet_default: "excel pack recovery sheet customer wise principal",
  distribution_request_whatsapp_number: "whatsapp request distribution addon add-on licence license trial renewal number",
  distribution_request_whatsapp_message: "whatsapp message request distribution addon trial licence renewal",
  distribution_help_language: "help training urdu english language guide manual",
  distribution_print_language: "urdu print language english both bill invoice nastaliq",
  distribution_urdu_font_size: "urdu font size large thermal print nastaliq",
  distribution_print_previous_balance: "previous balance to collect print bill urdu",
  loyalty_max_redeem_percent: "discount redeem points",
  operator_pin_modules: "discount void drawer credit",
  home_issue_pin_threshold: "discount pin manager home personal",
  printer_type: "receipt print thermal",
  thermal_template: "receipt print design",
  share_paper_size: "pdf share send document",
  note_en: "receipt footer thank you closing",
  note_ur: "receipt footer urdu closing",
  whatsapp_message_en: "share pdf message send",
  fbr_enabled: "tax fiscal invoice",
  advance_tax_enabled: "236h tax filer withholding",
  purchase_tax_fields_enabled: "gst tax purchase invoice columns",
  purchase_ocr_enabled: "scan photo camera invoice read",
  phone_upload_enabled: "phone upload qr connect mobile camera document licence ntn inbox",
  phone_upload_document_approval: "phone document approval direct save licence ntn inbox",
  rx_enforcement_mode: "prescription narcotic controlled doctor",
  refill_enabled: "reminder repeat medicine chronic",
  smtp_enabled: "email mail send",
  whatsapp_automation_enabled: "whatsapp automatic product replies price available automation",
  wa_bot_enabled: "whatsapp bot auto reply automatic",
  cube_ai_enabled: "ai assistant guide cube",
  currency_symbol: "rupee rs money price",
  store_name: "shop business name",
  sidebar_evening_halo_enabled: "evening halo sidebar wasooli recovery day close sunset glow",
};

// Old Settings #hash -> new tab (old links keep working).
export const OLD_SETTINGS_HASHES = {
  general: "general", email: "smtp", smtp: "smtp", navigation: "navigation",
  appearance: "navigation", license: "license", "user-manual": "user-manual", help: "user-manual",
  sale: "sales", sales: "sales", printer: "printing", printing: "printing",
  sharing: "printing", pdf: "printing", "print-previews": "printing",
  purchase: "purchases", purchases: "purchases",
  pharmacy_clinical: "products", pharmacy: "products", products: "products",
  fbr: "tax", tax: "tax", "operator-pin": "security", security: "security",
  whatsapp: "whatsapp", "server-dashboard": "backup", backup: "backup", server: "backup",
  cube: "ai", ai: "ai", bookers: "bookers", "field-force": "bookers", tracking: "bookers",
  "customer-app": "customer-app",
  "business-mode": "business-mode", business_mode: "business-mode",
  distribution: "distribution",
  "phone-upload": "phone-upload", phone_upload: "phone-upload",
};

// Old module Settings-tab URLs -> new Settings tab (redirect proof list).
export const OLD_MODULE_SETTINGS_ROUTES = [
  ["/sale-invoices?tab=settings", "/settings?tab=sales"],
  ["/purchase-invoices?tab=settings", "/settings?tab=purchases"],
  ["/products?tab=settings", "/settings?tab=products"],
  ["/finance?tab=tax-fbr", "/settings?tab=tax"],
  ["/access-control?tab=security", "/settings?tab=security"],
  ["/whatsapp?tab=settings", "/settings?tab=whatsapp"],
  ["/data-management?tab=server", "/settings?tab=backup"],
  ["/bookers?tab=field-force&ff_tab=settings", "/settings?tab=bookers"],
  ["/field-force/settings", "/settings?tab=bookers"],
  ["/online-orders?tab=customer-app", "/settings?tab=customer-app"],
  ["/print-previews", "/settings?tab=printing"],
  ["/server-dashboard", "/settings?tab=backup"],
];

function humanize(key) {
  return key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function settingsTabs({ includeCity = false } = {}) {
  if (!includeCity) return SETTINGS_TABS;
  const tabs = [...SETTINGS_TABS];
  const at = tabs.findIndex((t) => t.id === "bookers");
  tabs.splice(at, 0, CITY_SETTINGS_TAB);
  return tabs;
}

// One search entry per setting: 153 grouped fields + extras.
export function buildSettingsSearchIndex({ includeCity = false } = {}) {
  const tabs = settingsTabs({ includeCity });
  const byId = Object.fromEntries(tabs.map((t) => [t.id, t]));
  const oldHome = {};
  for (const [group, fields] of Object.entries(SETTINGS_FIELD_GROUPS)) {
    for (const f of fields) oldHome[f] = group;
  }
  const entries = [];
  for (const tab of tabs) {
    for (const key of tab.fields) {
      entries.push({
        key, tab: tab.id, tabLabel: tab.label, perms: tab.perms,
        label: FIELD_LABELS[key] || humanize(key),
        oldHome: oldHome[key] || null,
        searchText: `${FIELD_LABELS[key] || humanize(key)} ${key.replace(/_/g, " ")} ${FIELD_SYNONYMS[key] || ""}`.toLowerCase(),
        tabText: `${tab.label} ${tab.keywords}`.toLowerCase(),
      });
    }
  }
  const extras = includeCity ? [...EXTRA_SETTINGS, ...CITY_EXTRA_SETTINGS] : EXTRA_SETTINGS;
  for (const e of extras) {
    const tab = byId[e.tab];
    if (!tab) continue;
    entries.push({
      key: e.key, tab: e.tab, tabLabel: tab.label,
      perms: e.perms || tab.perms, label: e.label, oldHome: null,
      searchText: `${e.label} ${e.key.replace(/_/g, " ")} ${e.synonyms}`.toLowerCase(),
      tabText: `${tab.label} ${tab.keywords}`.toLowerCase(),
    });
  }
  return entries;
}

// Every word must match the field's OWN label/key/synonyms. Tab
// keywords are only a fallback when no field matches on its own —
// otherwise "cheque" returned all 51 Distribution fields and
// "licence" 108 rows (full-test A-07); the relevant fields still
// rank first either way.
export function searchSettings(query, index) {
  const words = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const rank = (entries) => entries
    .map((e) => {
      const label = e.label.toLowerCase();
      const score = words.reduce((s, w) =>
        s + (label.startsWith(w) ? 3 : label.includes(w) ? 2 : 1), 0);
      return { ...e, score };
    })
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const own = index.filter((e) => words.every((w) => e.searchText.includes(w)));
  if (own.length) return rank(own);
  return rank(index.filter((e) =>
    words.every((w) => `${e.searchText} ${e.tabText || ""}`.includes(w))));
}

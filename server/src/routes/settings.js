// Settings / license / theme / setup routes — mirrors Laravel SettingController,
// LicenseController, ThemeSettingController.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { checkStringLengths } = require('../crud');
const { testSmtp } = require('../services/mailer');
const { testCubeAi } = require('../services/cubeAi');
const whatsappAgent = require('../services/whatsappAgent');
const whatsappBot = require('../services/whatsappBot');
const whatsappBotModel = require('../services/whatsappBotModel');
const { signedStorageUrl } = require('../services/signedUrls');
const { invalidateSettingsCache } = require('../services/settingsCache');
const {
  isCustomTemplateId, parseCustomTemplates, normalizeTemplateList,
  PrintTemplateValidationError, templatesForPaper,
} = require('../services/printTemplates');

const router = express.Router();
router.use(authMiddleware);

// SWEEP2-A1-BUG-03: GET/POST /api/settings returned every secret in
// plaintext. Secrets are never returned — the response carries the value as
// null plus a has_<field> boolean (the codebase's own convention: /api/sale-system
// returns has_fbr_bearer_token). The Settings UI loads an empty field and
// posts it back empty, so POST treats an empty secret as "leave unchanged"
// (same as fbr_bearer_token already did) — typing a value replaces it.
const SECRET_FIELDS = [
  'smtp_password',
  'cube_groq_api_key',
  'cube_gemini_api_key',
  'whatsapp_access_token',
  'fbr_bearer_token',
];

// Loyalty fields always leave the API in one shape: numbers as numbers,
// excluded categories as a JSON array (MySQL JSON returns an object,
// SQLite TEXT returns a string), template defaulted when unset.
function normalizeLoyaltyFields(out) {
  const { normalizeSettings } = require('../services/loyalty');
  Object.assign(out, normalizeSettings(out));
  // Insurance / TPA (gap #7): off by default, one boolean shape.
  const { normalizeSettings: normalizeInsurance } = require('../services/insurance');
  Object.assign(out, normalizeInsurance(out));
  // Advance tax 236H: off by default, rates/mode one shape.
  const { normalizeSettings: normalizeAdvanceTax } = require('../services/advanceTax');
  Object.assign(out, normalizeAdvanceTax(out));
  // Zakat snapshot: off by default, method choices one shape.
  const { normalizeSettings: normalizeZakat } = require('../services/zakat');
  Object.assign(out, normalizeZakat(out));
  return out;
}

function maskSecrets(row) {
  const out = normalizeLoyaltyFields(serialize(row));
  // Settings UI renders the saved logo from logo_url; without it the
  // upload appeared to vanish on save/reload (logo_path was stored).
  out.logo_url = out.logo_path ? signedStorageUrl(String(out.logo_path).replace(/^\/+/, '')) : null;
  for (const f of SECRET_FIELDS) {
    out[`has_${f}`] = !!out[f];
    out[f] = null;
  }
  return out;
}

const SETTING_DEFAULTS = {
  printer_type: 'thermal', thermal_template: 'standard', a4_template: 'standard',
  share_paper_size: 'a4', share_show_logo: 1, navigation_style: 'sidebar',
  sale_system: 'retail_wholesale', shop_type: 'pharmacy', currency_code: 'PKR',
  currency_symbol: 'Rs.', currency_position: 'before', currency_decimal_places: 2,
  expiry_warning_days: 90, cube_ai_enabled: 1, cube_groq_enabled: 1,
  whatsapp_media_retention_days: 90,
  cube_groq_model: 'llama-3.3-70b-versatile', cube_groq_daily_limit: 250,
  cube_gemini_enabled: 1, cube_gemini_model: 'gemini-3.8-flash', cube_gemini_daily_limit: 250,
  enable_dosage_stickers: 1, enable_prescription_attachments: 1,
  enable_drug_interaction_warnings: 1, enable_cold_chain_log: 1,
  rx_enforcement_mode: 'off',
  clinical_check_mode: 'off',
  require_operator_pin: 0, operator_pin_auto_submit: 1,
  fbr_enabled: 0, fbr_environment: 'sandbox', fbr_mode: 'digital_invoicing',
  fbr_seller_province: 'Punjab', fbr_default_hs_code: '3004.9099',
  fbr_default_sale_type: 'Goods at standard rate (default)',
  fbr_default_rate: '18%', fbr_default_uom: 'Numbers, pieces, units',
  fbr_scenario_id: 'SN001', fbr_pos_fee_enabled: 0, fbr_pos_fee_amount: 1,
  fbr_auto_sync: 1,
  // FBR DI buyer defaults (null = unset, builder falls back further).
  fbr_default_buyer_province: null, fbr_default_buyer_registration_type: null,
  // Multi-terminal Phase 1A: server mode default off. Toggled ONLY via
  // POST /api/server-mode (licence + driver gated) — deliberately not
  // in the POST /api/settings allowed list below.
  server_mode: 0,
  print_paper_width_mm: 0,
  print_margin_left_mm: 0,
  print_margin_right_mm: 0,
  print_margin_top_mm: 0,
  print_margin_bottom_mm: 6,
  print_font_scale: 100,
  print_scale_mode: 'noscale',
  print_contrast_mode: 'normal',
  print_show_logo: 1,
  // Print geometry schema v2 (2026-12-13 port): physical paper size,
  // calibration offset, preferred device, per-printer calibration map.
  print_paper_size_mm: 0,
  print_left_offset_mm: 0,
  print_geometry_version: 2,
  print_printer_device: '',
  print_calibration_json: null,
  // Custom print templates (2026-12-13): JSON array of
  // {id:'custom:<slug>',name,base,options}; CRUD via /api/print-templates.
  print_custom_templates_json: null,
  // Business identity printed by Vyapar templates (licence/NTN/STRN
  // header, bank details block, payment QR payload). Empty = not printed.
  drug_licence_no: '', retail_license_number: '', wholesale_license_number: '', ntn_no: '', strn_no: '',
  bank_details: '', payment_qr_text: '',
  // Loyalty points (2026-12-14): off by default; see services/loyalty.js.
  loyalty_enabled: 0, loyalty_earn_rs_per_point: 100, loyalty_point_value: 1,
  loyalty_expiry_months: 12, loyalty_min_redeem_points: 100,
  loyalty_max_redeem_percent: 50, loyalty_exclude_controlled: 1,
  loyalty_excluded_category_ids: '[]',
  loyalty_whatsapp_template: 'Assalam-o-Alaikum {customer_name}, you earned {points_earned} loyalty points at {store_name}. Your balance is {points_balance} points.',
  // Insurance / TPA (gap #7, 2026-12-14): off by default.
  insurance_enabled: 0,
  // Refill automation (gap #10, 2026-12-14): off by default, staff-triggered.
  refill_enabled: 0, refill_exclude_controlled: 1, refill_exclude_antibiotics: 1,
  refill_default_cycle_days: 30, refill_reminder_lead_days: 3,
  refill_whatsapp_template: 'Assalam-o-Alaikum {customer_name}, your {product_name} refill is due on {due_date} at {store_name}. Reply to this message and we will keep it ready for you.',
  // Advance income tax u/s 236H (2026-12-14): off by default.
  advance_tax_enabled: 0, advance_tax_shop_atl: 0,
  purchase_ocr_enabled: 0, smart_ocr_enabled: 0,
  purchase_tax_fields_enabled: 1, purchase_tax_gst_default: 1, purchase_tax_further_default: 1, purchase_tax_adv_default: 1, purchase_tax_fed_default: 1, purchase_tax_wht_default: 1,
  advance_tax_atl_rate: 0.5, advance_tax_non_atl_rate: 2.5,
  advance_tax_wholesale_mode: 'charge', advance_tax_purchase_record: 1,
  // Zakat snapshot (2026-12-14): off by default; see services/zakat.js.
  zakat_enabled: 0, zakat_valuation_basis: 'retail', zakat_nisab_basis: 'silver',
  zakat_silver_price_per_tola: 0, zakat_gold_price_per_tola: 0,
  zakat_metal_price_date: null, zakat_metal_price_source: null,
  zakat_doubtful_percent: 0, zakat_liabilities_mode: 'due_12m',
  zakat_include_advance_tax: 0, zakat_anniversary_type: 'hijri',
  zakat_anniversary_date: null,
  // Home use HU-: manager PIN above this cost (owner exempt).
  home_issue_pin_threshold: 2000,
  // WhatsApp AI reply assistant Phase 1 (2026-12-25): default OFF,
  // draft-approve mode, every per-intent auto-send OFF.
  ...whatsappBot.BOT_DEFAULTS,
};


const EXTRA_SETTINGS_COLUMNS = [
  ['is_setup_completed', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['setup_completed_at', 'DATETIME NULL'],
  ['terms_accepted_at', 'DATETIME NULL'],
  ['privacy_accepted_at', 'DATETIME NULL'],
  ['legal_accepted_version', 'VARCHAR(255) NULL'],
  ['enable_dosage_stickers', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['enable_prescription_attachments', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['enable_drug_interaction_warnings', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['enable_cold_chain_log', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['rx_enforcement_mode', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
  ['retail_license_number', 'VARCHAR(255) NULL'],
  ['wholesale_license_number', 'VARCHAR(255) NULL'],
  ['clinical_check_mode', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
  ['dosage_sticker_config', 'JSON NULL'],
  ['require_operator_pin', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['operator_pin_auto_submit', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['operator_pin_modules', 'JSON NULL'],
  ['fbr_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['fbr_environment', "VARCHAR(255) NOT NULL DEFAULT 'sandbox'"],
  ['fbr_mode', "VARCHAR(255) NOT NULL DEFAULT 'digital_invoicing'"],
  ['fbr_bearer_token', 'TEXT NULL'],
  ['fbr_pos_id', 'VARCHAR(255) NULL'],
  ['fbr_seller_ntn', 'VARCHAR(255) NULL'],
  ['fbr_seller_strn', 'VARCHAR(255) NULL'],
  ['fbr_seller_province', "VARCHAR(255) NOT NULL DEFAULT 'Punjab'"],
  ['fbr_sandbox_url', 'VARCHAR(255) NULL'],
  ['fbr_production_url', 'VARCHAR(255) NULL'],
  ['fbr_default_hs_code', "VARCHAR(255) NOT NULL DEFAULT '3004.9099'"],
  ['fbr_default_sale_type', "VARCHAR(255) NOT NULL DEFAULT 'Goods at standard rate (default)'"],
  ['fbr_default_rate', "VARCHAR(255) NOT NULL DEFAULT '18%'"],
  ['fbr_default_uom', "VARCHAR(255) NOT NULL DEFAULT 'Numbers, pieces, units'"],
  ['fbr_scenario_id', "VARCHAR(255) NOT NULL DEFAULT 'SN001'"],
  ['fbr_pos_fee_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['fbr_pos_fee_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 1'],
  ['fbr_auto_sync', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['fbr_default_buyer_province', 'VARCHAR(255) NULL'],
  ['fbr_default_buyer_registration_type', 'VARCHAR(50) NULL'],
  // Multi-terminal Phase 1A server-mode flag (see SETTING_DEFAULTS).
  ['server_mode', 'TINYINT(1) NOT NULL DEFAULT 0'],
  // WhatsApp CRM Phase 1: media retention (days) for customer media on the
  // shop PC. 0 = keep forever. Also added by the Phase 1 migration; this is
  // the runtime backstop for DBs the migrator has not touched yet.
  ['whatsapp_media_retention_days', 'INT NOT NULL DEFAULT 90'],
  ['print_paper_width_mm', 'INT NOT NULL DEFAULT 0'],
  ['print_margin_left_mm', 'INT NOT NULL DEFAULT 0'],
  ['print_margin_right_mm', 'INT NOT NULL DEFAULT 0'],
  ['print_margin_top_mm', 'INT NOT NULL DEFAULT 0'],
  ['print_margin_bottom_mm', 'INT NOT NULL DEFAULT 6'],
  ['print_font_scale', 'INT NOT NULL DEFAULT 100'],
  ['print_scale_mode', "VARCHAR(32) NOT NULL DEFAULT 'noscale'"],
  ['print_contrast_mode', "VARCHAR(32) NOT NULL DEFAULT 'normal'"],
  ['print_show_logo', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['print_paper_size_mm', 'INT NOT NULL DEFAULT 0'],
  ['print_left_offset_mm', 'DECIMAL(5,2) NOT NULL DEFAULT 0'],
  ['print_geometry_version', 'INT NOT NULL DEFAULT 2'],
  ['print_printer_device', "VARCHAR(255) NOT NULL DEFAULT ''"],
  ['print_calibration_json', 'JSON NULL'],
  ['print_custom_templates_json', 'JSON NULL'],
  // Vyapar business settings (migration 2026-12-13-print-business-settings).
  ['drug_licence_no', 'VARCHAR(255) NULL'],
  ['ntn_no', 'VARCHAR(255) NULL'],
  ['strn_no', 'VARCHAR(255) NULL'],
  ['bank_details', 'TEXT NULL'],
  ['payment_qr_text', 'TEXT NULL'],
  // Loyalty points (migration 2026-12-14-loyalty-points).
  ['loyalty_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['loyalty_earn_rs_per_point', 'DECIMAL(15,2) NOT NULL DEFAULT 100'],
  ['loyalty_point_value', 'DECIMAL(15,2) NOT NULL DEFAULT 1'],
  ['loyalty_expiry_months', 'INT NOT NULL DEFAULT 12'],
  ['loyalty_min_redeem_points', 'INT NOT NULL DEFAULT 100'],
  ['loyalty_max_redeem_percent', 'DECIMAL(5,2) NOT NULL DEFAULT 50'],
  ['loyalty_exclude_controlled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['loyalty_excluded_category_ids', 'JSON NULL'],
  ['loyalty_whatsapp_template', 'TEXT NULL'],
  // Insurance / TPA (migration 2026-12-14-insurance-tpa).
  ['insurance_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  // Refill automation (migration 2026-12-14-refill-automation).
  ['refill_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['refill_exclude_controlled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['refill_exclude_antibiotics', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['refill_default_cycle_days', 'INT NOT NULL DEFAULT 30'],
  ['refill_reminder_lead_days', 'INT NOT NULL DEFAULT 3'],
  ['refill_whatsapp_template', 'TEXT NULL'],
  // Advance income tax u/s 236H (migration 2026-12-14-advance-tax-236h).
  ['advance_tax_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['purchase_ocr_enabled','TINYINT(1) NOT NULL DEFAULT 0'],['smart_ocr_enabled','TINYINT(1) NOT NULL DEFAULT 0'],
  ['purchase_tax_fields_enabled','TINYINT(1) NOT NULL DEFAULT 1'],['purchase_tax_gst_default','TINYINT(1) NOT NULL DEFAULT 1'],['purchase_tax_further_default','TINYINT(1) NOT NULL DEFAULT 1'],['purchase_tax_adv_default','TINYINT(1) NOT NULL DEFAULT 1'],['purchase_tax_fed_default','TINYINT(1) NOT NULL DEFAULT 1'],['purchase_tax_wht_default','TINYINT(1) NOT NULL DEFAULT 1'],
  ['advance_tax_shop_atl', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['advance_tax_atl_rate', 'DECIMAL(5,2) NOT NULL DEFAULT 0.5'],
  ['advance_tax_non_atl_rate', 'DECIMAL(5,2) NOT NULL DEFAULT 2.5'],
  ['advance_tax_wholesale_mode', "VARCHAR(16) NOT NULL DEFAULT 'charge'"],
  ['advance_tax_purchase_record', 'TINYINT(1) NOT NULL DEFAULT 1'],
  // Zakat snapshot (migration 2026-12-14-zakat-snapshot).
  ['zakat_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['zakat_valuation_basis', "VARCHAR(16) NOT NULL DEFAULT 'retail'"],
  ['zakat_nisab_basis', "VARCHAR(16) NOT NULL DEFAULT 'silver'"],
  ['zakat_silver_price_per_tola', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['zakat_gold_price_per_tola', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['zakat_metal_price_date', 'TEXT NULL'],
  ['zakat_metal_price_source', 'VARCHAR(255) NULL'],
  ['zakat_doubtful_percent', 'DECIMAL(5,2) NOT NULL DEFAULT 0'],
  ['zakat_liabilities_mode', "VARCHAR(16) NOT NULL DEFAULT 'due_12m'"],
  ['zakat_include_advance_tax', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['zakat_anniversary_type', "VARCHAR(16) NOT NULL DEFAULT 'hijri'"],
  ['zakat_anniversary_date', 'TEXT NULL'],
  // Home use HU- (migration 2026-12-14-home-use).
  ['home_issue_pin_threshold', 'DECIMAL(15,2) NOT NULL DEFAULT 2000'],
  // WhatsApp AI reply assistant (migration 2026-12-25-whatsapp-ai-bot).
  ...whatsappBot.BOT_SETTING_COLUMNS,
];

let cachedSettingsCols = null;
async function ensureSettingsColumns() {
  if (cachedSettingsCols) return cachedSettingsCols;
  const [cols] = await pool.query('SHOW COLUMNS FROM settings');
  const existing = new Set(cols.map((c) => c.Field));
  for (const [col, def] of EXTRA_SETTINGS_COLUMNS) {
    if (!existing.has(col)) {
      try {
        await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${def}`);
        existing.add(col);
      } catch {
        // Ignore if ALTER permission is restricted
      }
    }
  }
  cachedSettingsCols = existing;
  return existing;
}

// GET /api/settings
router.get('/settings', requirePerm('setting.view'), async (req, res, next) => {
  try {
    const existingCols = await ensureSettingsColumns();
    let s = (await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1'))[0][0];
    if (!s) {
      const cols = Object.keys(SETTING_DEFAULTS).filter((c) => existingCols.has(c));
      await pool.query(`INSERT INTO settings (id, ${cols.join(', ')}) VALUES (1, ${cols.map(() => '?').join(', ')})`, cols.map((c) => SETTING_DEFAULTS[c]));
      s = (await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1'))[0][0];
    }
    res.json(maskSecrets(s));
  } catch (e) { next(e); }
});

// POST /api/settings (update)
router.post('/settings', requirePerm('setting.update'), async (req, res, next) => {
  try {
    const existingCols = await ensureSettingsColumns();
    const b = req.body || {};
    const allowed = ['store_name', 'logo_path', 'phone_number', 'address', 'license_number', 'note',
      'printer_type', 'thermal_template', 'navigation_style', 'sale_system', 'a4_template', 'shop_type',
      'currency_code', 'currency_symbol', 'currency_position', 'currency_decimal_places',
      'expiry_warning_days', 'smtp_enabled', 'smtp_host', 'smtp_port', 'smtp_username', 'smtp_password',
      'smtp_encryption', 'smtp_from_address', 'smtp_from_name', 'cube_ai_enabled', 'cube_groq_enabled',
      'cube_groq_api_key', 'cube_groq_model', 'cube_groq_daily_limit', 'cube_gemini_enabled',
      'cube_gemini_api_key', 'cube_gemini_model', 'cube_gemini_daily_limit', 'whatsapp_enabled',
      'whatsapp_provider', 'whatsapp_access_token', 'whatsapp_phone_number_id', 'whatsapp_business_account_id',
      'whatsapp_api_version', 'whatsapp_api_url', 'whatsapp_default_country_code', 'whatsapp_template_name',
      'whatsapp_template_language', 'whatsapp_auto_fallback', 'whatsapp_media_retention_days', 'note_en', 'note_ur', 'whatsapp_message_en',
      'whatsapp_message_ur', 'share_paper_size', 'share_show_logo', 'is_setup_completed',
      'setup_completed_at', 'terms_accepted_at', 'privacy_accepted_at', 'legal_accepted_version',
      'enable_dosage_stickers', 'enable_prescription_attachments',
      'enable_drug_interaction_warnings', 'enable_cold_chain_log', 'rx_enforcement_mode', 'clinical_check_mode',
      'require_operator_pin', 'operator_pin_auto_submit', 'operator_pin_modules',
      'fbr_enabled', 'fbr_environment', 'fbr_mode', 'fbr_pos_id', 'fbr_seller_ntn',
      'fbr_seller_strn', 'fbr_seller_province', 'fbr_sandbox_url', 'fbr_production_url',
      'fbr_default_hs_code', 'fbr_default_sale_type', 'fbr_default_rate',
      'fbr_default_uom', 'fbr_scenario_id', 'fbr_pos_fee_enabled',
      'fbr_pos_fee_amount', 'fbr_auto_sync',
      'fbr_default_buyer_province', 'fbr_default_buyer_registration_type',
      'print_paper_width_mm', 'print_margin_left_mm', 'print_margin_right_mm',
      'print_margin_top_mm', 'print_margin_bottom_mm', 'print_font_scale',
      'print_scale_mode', 'print_contrast_mode', 'print_show_logo',
      'print_paper_size_mm', 'print_left_offset_mm', 'print_geometry_version',
      'print_printer_device', 'print_custom_templates_json',
      'drug_licence_no', 'retail_license_number', 'wholesale_license_number', 'ntn_no', 'strn_no', 'bank_details', 'payment_qr_text',
      'loyalty_enabled', 'loyalty_earn_rs_per_point', 'loyalty_point_value',
      'loyalty_expiry_months', 'loyalty_min_redeem_points',
      'loyalty_max_redeem_percent', 'loyalty_exclude_controlled',
      'loyalty_excluded_category_ids', 'loyalty_whatsapp_template',
      'insurance_enabled',
      'refill_enabled', 'refill_exclude_controlled', 'refill_exclude_antibiotics',
      'refill_default_cycle_days', 'refill_reminder_lead_days',
      'refill_whatsapp_template',
      'advance_tax_enabled', 'advance_tax_shop_atl', 'advance_tax_atl_rate', 'purchase_ocr_enabled','smart_ocr_enabled','purchase_tax_fields_enabled','purchase_tax_gst_default','purchase_tax_further_default','purchase_tax_adv_default','purchase_tax_fed_default','purchase_tax_wht_default',
      'advance_tax_non_atl_rate', 'advance_tax_wholesale_mode',
      'advance_tax_purchase_record',
      'zakat_enabled', 'zakat_valuation_basis', 'zakat_nisab_basis',
      'zakat_silver_price_per_tola', 'zakat_gold_price_per_tola',
      'zakat_metal_price_date', 'zakat_metal_price_source',
      'zakat_doubtful_percent', 'zakat_liabilities_mode',
      'zakat_include_advance_tax', 'zakat_anniversary_type',
      'zakat_anniversary_date', 'home_issue_pin_threshold',
      // WhatsApp AI reply assistant (WhatsApp page Settings tab only).
      ...Object.keys(whatsappBot.BOT_DEFAULTS)];
    const updates = {};
    for (const k of allowed) {
      if (b[k] !== undefined) updates[k] = b[k];
    }
    const shortStringFields = [
      'store_name', 'logo_path', 'phone_number', 'address', 'license_number',
      'printer_type', 'thermal_template', 'navigation_style', 'sale_system', 'a4_template', 'shop_type',
      'currency_code', 'currency_symbol', 'currency_position',
      'smtp_host', 'smtp_port', 'smtp_username', 'smtp_password', 'smtp_encryption', 'smtp_from_address', 'smtp_from_name',
      'cube_groq_api_key', 'cube_groq_model', 'cube_gemini_api_key', 'cube_gemini_model',
      'whatsapp_provider', 'whatsapp_access_token', 'whatsapp_phone_number_id', 'whatsapp_business_account_id',
      'whatsapp_api_version', 'whatsapp_api_url', 'whatsapp_default_country_code', 'whatsapp_template_name', 'whatsapp_template_language',
      'share_paper_size', 'legal_accepted_version',
      'fbr_environment', 'fbr_mode', 'fbr_pos_id', 'fbr_seller_ntn',
      'fbr_seller_strn', 'fbr_seller_province', 'fbr_sandbox_url', 'fbr_production_url',
      'fbr_default_hs_code', 'fbr_default_sale_type', 'fbr_default_rate',
      'fbr_default_uom', 'fbr_scenario_id',
      'fbr_default_buyer_province', 'fbr_default_buyer_registration_type',
      'print_scale_mode', 'print_contrast_mode',
      'drug_licence_no', 'ntn_no', 'strn_no',
    ];
    for (const f of shortStringFields) {
      if (updates[f] !== undefined && updates[f] !== null && String(updates[f]).length > 255) {
        return res.status(422).json({
          message: `The ${f} field must not be greater than 255 characters.`,
          errors: { [f]: [`The ${f} field must not be greater than 255 characters.`] },
        });
      }
    }
    for (const f of ['bank_details', 'payment_qr_text']) {
      if (updates[f] !== undefined && updates[f] !== null) {
        if (typeof updates[f] !== 'string') {
          return res.status(422).json({
            message: `The ${f} must be a string.`,
            errors: { [f]: [`The ${f} must be a string.`] },
          });
        }
        if (updates[f].length > 2000) {
          return res.status(422).json({
            message: `The ${f} field must not be greater than 2000 characters.`,
            errors: { [f]: [`The ${f} field must not be greater than 2000 characters.`] },
          });
        }
      }
    }
    if (updates.sale_system !== undefined) {
      const mode = String(updates.sale_system || '').toLowerCase();
      if (!['retail', 'wholesale', 'retail_wholesale'].includes(mode)) {
        return res.status(422).json({
          message: 'The sale_system must be retail, wholesale or retail_wholesale.',
          errors: { sale_system: ['The sale_system must be retail, wholesale or retail_wholesale.'] },
        });
      }
      updates.sale_system = mode;
    }
    for (const modeField of ['rx_enforcement_mode', 'clinical_check_mode']) {
      if (updates[modeField] !== undefined) {
        const mode = String(updates[modeField] || '').toLowerCase();
        if (!['off', 'warn', 'enforce'].includes(mode)) {
          return res.status(422).json({
            message: `The ${modeField} must be off, warn or enforce.`,
            errors: { [modeField]: [`The ${modeField} must be off, warn or enforce.`] },
          });
        }
        updates[modeField] = mode;
      }
    }
    if (updates.currency_decimal_places !== undefined && updates.currency_decimal_places !== null && updates.currency_decimal_places !== '') {
      const dec = Number(updates.currency_decimal_places);
      if (!Number.isInteger(dec) || dec < 0 || dec > 6) {
        return res.status(422).json({
          message: 'The currency_decimal_places must be an integer between 0 and 6.',
          errors: { currency_decimal_places: ['The currency_decimal_places must be an integer between 0 and 6.'] },
        });
      }
      updates.currency_decimal_places = dec;
    }
    for (const intField of ['expiry_warning_days', 'cube_groq_daily_limit', 'cube_gemini_daily_limit']) {
      if (updates[intField] !== undefined && updates[intField] !== null && updates[intField] !== '') {
        const val = Number(updates[intField]);
        if (!Number.isInteger(val) || val < 0) {
          return res.status(422).json({
            message: `The ${intField} must be a non-negative integer.`,
            errors: { [intField]: [`The ${intField} must be a non-negative integer.`] },
          });
        }
        updates[intField] = val;
      }
    }
    // WhatsApp CRM Phase 1: media retention days, 0 = keep forever, max 10 years.
    if (updates.whatsapp_media_retention_days !== undefined && updates.whatsapp_media_retention_days !== null && updates.whatsapp_media_retention_days !== '') {
      const val = Number(updates.whatsapp_media_retention_days);
      if (!Number.isInteger(val) || val < 0 || val > 3650) {
        return res.status(422).json({
          message: 'The whatsapp_media_retention_days must be an integer between 0 and 3650.',
          errors: { whatsapp_media_retention_days: ['The whatsapp_media_retention_days must be an integer between 0 and 3650.'] },
        });
      }
      updates.whatsapp_media_retention_days = val;
    }
    if (updates.fbr_pos_fee_amount !== undefined && updates.fbr_pos_fee_amount !== null && updates.fbr_pos_fee_amount !== '') {
      const fee = Number(updates.fbr_pos_fee_amount);
      if (!Number.isFinite(fee) || fee < 0) {
        return res.status(422).json({
          message: 'The fbr_pos_fee_amount must be a non-negative number.',
          errors: { fbr_pos_fee_amount: ['The fbr_pos_fee_amount must be a non-negative number.'] },
        });
      }
      updates.fbr_pos_fee_amount = Math.round(fee * 100) / 100;
    }
    // FBR DI defaults: buyer defaults clear to NULL when emptied; the
    // sale-type/rate/UoM defaults are NOT NULL columns, so an empty save
    // restores the built-in default instead of writing NULL. Buyer
    // registration type + rate are validated loud (typo never reaches FBR).
    for (const f of ['fbr_default_buyer_province', 'fbr_default_buyer_registration_type']) {
      if (updates[f] !== undefined) {
        const v = updates[f] === null ? '' : String(updates[f]).trim();
        updates[f] = v === '' ? null : v;
      }
    }
    const fbrDiDefaults = {
      fbr_default_sale_type: 'Goods at standard rate (default)',
      fbr_default_rate: '18%',
      fbr_default_uom: 'Numbers, pieces, units',
    };
    for (const [f, dflt] of Object.entries(fbrDiDefaults)) {
      if (updates[f] !== undefined) {
        const v = updates[f] === null ? '' : String(updates[f]).trim();
        updates[f] = v === '' ? dflt : v;
      }
    }
    if (updates.fbr_default_buyer_registration_type) {
      const v = updates.fbr_default_buyer_registration_type;
      if (!/^(registered|unregistered)$/i.test(v)) {
        return res.status(422).json({
          message: 'The fbr_default_buyer_registration_type must be Registered or Unregistered.',
          errors: { fbr_default_buyer_registration_type: ['Must be Registered or Unregistered.'] },
        });
      }
      updates.fbr_default_buyer_registration_type = /^registered$/i.test(v) ? 'Registered' : 'Unregistered';
    }
    if (updates.fbr_default_rate && !/^\d+(\.\d+)?\s*%?$/.test(updates.fbr_default_rate)) {
      return res.status(422).json({
        message: 'The fbr_default_rate must be a percentage like 18 or 18%.',
        errors: { fbr_default_rate: ['Must be a percentage like 18 or 18%.'] },
      });
    }
    if (updates.smtp_port !== undefined && updates.smtp_port !== null && updates.smtp_port !== '') {
      const port = Number(updates.smtp_port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return res.status(422).json({
          message: 'The smtp_port must be an integer between 1 and 65535.',
          errors: { smtp_port: ['The smtp_port must be an integer between 1 and 65535.'] },
        });
      }
      updates.smtp_port = port;
    }
    // R13-BUG-08: an invalid From address is only discovered at send time —
    // validate the format here, next to smtp_port. Empty means "unset".
    if (updates.smtp_from_address !== undefined && updates.smtp_from_address !== null && String(updates.smtp_from_address).trim() !== '') {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(updates.smtp_from_address).trim())) {
        return res.status(422).json({
          message: 'The smtp_from_address must be a valid email address.',
          errors: { smtp_from_address: ['The smtp_from_address must be a valid email address.'] },
        });
      }
    }
    // dosage_sticker_config + operator_pin_modules arrive via FormData as JSON strings.
    if (b.dosage_sticker_config !== undefined) {
      try { updates.dosage_sticker_config = JSON.stringify(JSON.parse(b.dosage_sticker_config)); }
      catch (_) { /* ignore malformed config, keep existing */ }
    }
    if (b.operator_pin_modules !== undefined) {
      try { updates.operator_pin_modules = JSON.stringify(JSON.parse(b.operator_pin_modules)); }
      catch (_) { /* ignore malformed modules, keep existing */ }
    }
    // FBR bearer token: never blank it by accident. clear_fbr_bearer_token=1
    // clears it; a non-empty token replaces it; empty/missing leaves it alone.
    if (b.clear_fbr_bearer_token) {
      updates.fbr_bearer_token = null;
    } else if (b.fbr_bearer_token !== undefined && String(b.fbr_bearer_token).trim() !== '') {
      updates.fbr_bearer_token = b.fbr_bearer_token;
    }
    // SWEEP2-A1-BUG-03: the Settings UI loads masked (empty) secret fields
    // and posts them back empty on every save — an empty secret must mean
    // "leave the stored value unchanged", never "blank it". Only a
    // non-empty value replaces the stored secret.
    for (const f of ['smtp_password', 'cube_groq_api_key', 'cube_gemini_api_key', 'whatsapp_access_token']) {
      if (updates[f] !== undefined && (updates[f] === null || String(updates[f]).trim() === '')) {
        delete updates[f];
      }
    }
    // Loyalty points validation: loud 422, never a silent clamp — a bad
    // earn rate or point value mis-prices every future sale.
    const loyaltyNumRanges = {
      loyalty_earn_rs_per_point: [0.01, 1000000],
      loyalty_point_value: [0.01, 10000],
      loyalty_max_redeem_percent: [0, 100],
    };
    for (const [f, [min, max]] of Object.entries(loyaltyNumRanges)) {
      if (updates[f] !== undefined && updates[f] !== null && updates[f] !== '') {
        const v = Number(updates[f]);
        if (!Number.isFinite(v) || v < min || v > max) {
          return res.status(422).json({
            message: `The ${f} must be a number between ${min} and ${max}.`,
            errors: { [f]: ['Out of range.'] },
          });
        }
        updates[f] = Math.round(v * 100) / 100;
      }
    }
    const loyaltyIntRanges = {
      loyalty_expiry_months: [0, 120], // 0 = points never expire
      loyalty_min_redeem_points: [0, 1000000],
    };
    for (const [f, [min, max]] of Object.entries(loyaltyIntRanges)) {
      if (updates[f] !== undefined && updates[f] !== null && updates[f] !== '') {
        const v = Number(updates[f]);
        if (!Number.isInteger(v) || v < min || v > max) {
          return res.status(422).json({
            message: `The ${f} must be an integer between ${min} and ${max}.`,
            errors: { [f]: ['Out of range.'] },
          });
        }
        updates[f] = v;
      }
    }
    if (updates.loyalty_excluded_category_ids !== undefined) {
      let cats = updates.loyalty_excluded_category_ids;
      if (typeof cats === 'string') {
        try { cats = JSON.parse(cats); } catch (_) { cats = null; }
      }
      if (!Array.isArray(cats) || cats.length > 500
        || cats.some((c) => !Number.isInteger(Number(c)) || Number(c) <= 0)) {
        return res.status(422).json({
          message: 'The loyalty_excluded_category_ids must be an array of category ids.',
          errors: { loyalty_excluded_category_ids: ['Must be an array of category ids.'] },
        });
      }
      updates.loyalty_excluded_category_ids = JSON.stringify(
        [...new Set(cats.map(Number))]);
    }
    if (updates.loyalty_whatsapp_template !== undefined
      && updates.loyalty_whatsapp_template !== null) {
      if (typeof updates.loyalty_whatsapp_template !== 'string'
        || updates.loyalty_whatsapp_template.length > 2000) {
        return res.status(422).json({
          message: 'The loyalty_whatsapp_template must be a string of at most 2000 characters.',
          errors: { loyalty_whatsapp_template: ['Must be a string of at most 2000 characters.'] },
        });
      }
    }
    for (const [f, min, max] of [['refill_default_cycle_days', 3, 180], ['refill_reminder_lead_days', 0, 30]]) {
      if (updates[f] !== undefined && updates[f] !== null && updates[f] !== '') {
        const v = Number(updates[f]);
        if (!Number.isInteger(v) || v < min || v > max) {
          return res.status(422).json({
            message: `The ${f} must be an integer between ${min} and ${max}.`,
            errors: { [f]: ['Out of range.'] },
          });
        }
        updates[f] = v;
      }
    }
    if (updates.refill_whatsapp_template !== undefined && updates.refill_whatsapp_template !== null
      && (typeof updates.refill_whatsapp_template !== 'string' || updates.refill_whatsapp_template.length > 2000)) {
      return res.status(422).json({
        message: 'The refill_whatsapp_template must be a string of at most 2000 characters.',
        errors: { refill_whatsapp_template: ['Must be a string of at most 2000 characters.'] },
      });
    }
    // Advance tax 236H validation: rates loud 422, mode charge/absorb.
    for (const f of ['advance_tax_atl_rate', 'advance_tax_non_atl_rate']) {
      if (updates[f] !== undefined && updates[f] !== null && updates[f] !== '') {
        const v = Number(updates[f]);
        if (!Number.isFinite(v) || v < 0 || v > 100) {
          return res.status(422).json({
            message: `The ${f} must be a number between 0 and 100.`,
            errors: { [f]: ['Out of range.'] },
          });
        }
        updates[f] = Math.round(v * 100) / 100;
      }
    }
    if (updates.advance_tax_wholesale_mode !== undefined) {
      const mode = String(updates.advance_tax_wholesale_mode || '').toLowerCase();
      if (!['charge', 'absorb'].includes(mode)) {
        return res.status(422).json({
          message: 'The advance_tax_wholesale_mode must be charge or absorb.',
          errors: { advance_tax_wholesale_mode: ['Must be charge or absorb.'] },
        });
      }
      updates.advance_tax_wholesale_mode = mode;
    }
    // Zakat validation: method choices loud 422, prices/doubtful bounded.
    for (const [f, allowed] of [
      ['zakat_valuation_basis', ['retail', 'wholesale', 'cost']],
      ['zakat_nisab_basis', ['silver', 'gold']],
      ['zakat_liabilities_mode', ['due_12m', 'due_now', 'none']],
      ['zakat_anniversary_type', ['hijri', 'ramadan', 'gregorian']],
    ]) {
      if (updates[f] !== undefined) {
        const v = String(updates[f] || '').trim().toLowerCase();
        if (!allowed.includes(v)) {
          return res.status(422).json({
            message: `The ${f} must be one of: ${allowed.join(', ')}.`,
            errors: { [f]: ['Invalid choice.'] },
          });
        }
        updates[f] = v;
      }
    }
    for (const [f, max] of [['zakat_silver_price_per_tola', null],
      ['zakat_gold_price_per_tola', null], ['zakat_doubtful_percent', 100]]) {
      if (updates[f] !== undefined) {
        const v = updates[f] === null || updates[f] === '' ? NaN : Number(updates[f]);
        if (!Number.isFinite(v) || v < 0 || (max !== null && v > max)) {
          return res.status(422).json({
            message: `The ${f} must be a number ${max !== null ? `between 0 and ${max}` : 'of 0 or more'}.`,
            errors: { [f]: ['Out of range.'] },
          });
        }
        updates[f] = Math.round(v * 100) / 100;
      }
    }
    for (const f of ['zakat_metal_price_date', 'zakat_anniversary_date']) {
      if (updates[f] !== undefined && updates[f] !== null && updates[f] !== '') {
        const v = String(updates[f]).slice(0, 10);
        if (!isCalendarDate(v)) {
          return res.status(422).json({
            message: `The ${f} must be a valid date (YYYY-MM-DD).`,
            errors: { [f]: ['Invalid date.'] },
          });
        }
        updates[f] = v;
      } else if (updates[f] === '') {
        updates[f] = null;
      }
    }
    if (updates.zakat_metal_price_source !== undefined) {
      updates.zakat_metal_price_source = updates.zakat_metal_price_source
        ? String(updates.zakat_metal_price_source).slice(0, 255) : null;
    }
    const boolFields = new Set([
      'smtp_enabled', 'cube_ai_enabled', 'cube_groq_enabled', 'cube_gemini_enabled',
      'whatsapp_enabled', 'whatsapp_auto_fallback', 'share_show_logo', 'is_setup_completed',
      'enable_dosage_stickers', 'enable_prescription_attachments',
      'enable_drug_interaction_warnings', 'enable_cold_chain_log',
      'require_operator_pin', 'operator_pin_auto_submit',
      'fbr_enabled', 'fbr_pos_fee_enabled', 'fbr_auto_sync',
      'loyalty_enabled', 'loyalty_exclude_controlled', 'insurance_enabled',
      'refill_enabled', 'refill_exclude_controlled', 'refill_exclude_antibiotics',
      'advance_tax_enabled', 'advance_tax_shop_atl', 'advance_tax_purchase_record','purchase_ocr_enabled','smart_ocr_enabled','purchase_tax_fields_enabled','purchase_tax_gst_default','purchase_tax_further_default','purchase_tax_adv_default','purchase_tax_fed_default','purchase_tax_wht_default',
      'zakat_enabled', 'zakat_include_advance_tax',
      'wa_bot_enabled', 'wa_bot_kill_switch', 'wa_bot_model_enabled',
      'wa_bot_auto_shop_info', 'wa_bot_auto_app_offer', 'wa_bot_auto_product',
      'wa_bot_auto_order_status', 'wa_bot_auto_delivery',
      'wa_bot_prescription_enabled', 'wa_bot_auto_prescription',
      'wa_bot_voice_enabled', 'wa_bot_auto_voice',
      'wa_bot_disclosure_enabled',
    ]);
    for (const bf of boolFields) {
      if (updates[bf] !== undefined) {
        const v = updates[bf];
        updates[bf] = (v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true') ? 1 : 0;
      }
    }
    // Custom print templates list (primary writer is /api/print-templates;
    // accepted here too so a Settings save can carry it). Validated loud:
    // a malformed list must never save and silently drop templates.
    let customTemplates = null;
    if (updates.print_custom_templates_json !== undefined) {
      try {
        customTemplates = normalizeTemplateList(updates.print_custom_templates_json);
        updates.print_custom_templates_json = JSON.stringify(customTemplates);
      } catch (e) {
        if (e instanceof PrintTemplateValidationError) {
          return res.status(422).json({ message: e.message, errors: e.errors });
        }
        throw e;
      }
    }
    // Template/printer values must be real ids — an invalid value used
    // to save silently and every print fell back to 'standard', which
    // looked like Settings being ignored. A custom:<slug> id is valid
    // only while that template exists (in this same save, or stored).
    for (const f of ['thermal_template', 'a4_template']) {
      const VALID_TEMPLATES = templatesForPaper(f === 'thermal_template' ? 'thermal' : 'a4');
      if (updates[f] !== undefined && updates[f] !== null && String(updates[f]).trim() !== '') {
        const v = String(updates[f]).trim().toLowerCase();
        if (VALID_TEMPLATES.includes(v)) {
          updates[f] = v;
        } else if (isCustomTemplateId(v)) {
          if (customTemplates === null) {
            const cur = (await pool.query(
              'SELECT print_custom_templates_json FROM settings WHERE id = 1 LIMIT 1'))[0][0] || {};
            customTemplates = parseCustomTemplates(cur.print_custom_templates_json);
          }
          if (!customTemplates.some((t) => t.id === v)) {
            return res.status(422).json({
              message: `The ${f} custom template "${v}" does not exist. Save the template first.`,
              errors: { [f]: ['Custom template not found.'] },
            });
          }
          updates[f] = v;
        } else {
          return res.status(422).json({ message: `The ${f} must be one of: ${VALID_TEMPLATES.join(', ')}, or a saved custom template.`, errors: { [f]: ['Invalid template.'] } });
        }
      }
    }
    if (updates.printer_type !== undefined && updates.printer_type !== null && String(updates.printer_type).trim() !== '') {
      const v = String(updates.printer_type).trim().toLowerCase();
      if (!['thermal', 'a4'].includes(v)) {
        return res.status(422).json({ message: 'The printer_type must be thermal or a4.', errors: { printer_type: ['Invalid printer type.'] } });
      }
      updates.printer_type = v;
    }
    // Print geometry v2 validation: loud 422, never silent clamp-and-save
    // a width the printer cannot ink.
    const printIntRanges = {
      print_paper_width_mm: [0, 300], print_paper_size_mm: [0, 300],
      print_margin_left_mm: [0, 40], print_margin_right_mm: [0, 40],
      print_margin_top_mm: [0, 40], print_margin_bottom_mm: [0, 50],
      print_font_scale: [70, 150],
    };
    for (const [f, [min, max]] of Object.entries(printIntRanges)) {
      if (updates[f] !== undefined && updates[f] !== null && updates[f] !== '') {
        const v = Number(updates[f]);
        if (!Number.isInteger(v) || v < min || v > max) {
          return res.status(422).json({ message: `The ${f} must be an integer between ${min} and ${max}.`, errors: { [f]: ['Out of range.'] } });
        }
        updates[f] = v;
      }
    }
    if (updates.print_paper_size_mm !== undefined
      && !(updates.print_paper_size_mm === 0
        || (updates.print_paper_size_mm >= 36 && updates.print_paper_size_mm <= 130))) {
      return res.status(422).json({ message: 'The print_paper_size_mm must be 0 (Auto) or 36-130mm.', errors: { print_paper_size_mm: ['Invalid paper size.'] } });
    }
    if (updates.print_left_offset_mm !== undefined && updates.print_left_offset_mm !== null && updates.print_left_offset_mm !== '') {
      const v = Number(updates.print_left_offset_mm);
      if (!Number.isFinite(v) || v < -10 || v > 10) {
        return res.status(422).json({ message: 'The print_left_offset_mm must be between -10 and 10.', errors: { print_left_offset_mm: ['Out of range.'] } });
      }
      updates.print_left_offset_mm = Math.round(v * 100) / 100;
    }
    if (b.print_calibration_json !== undefined) {
      try {
        const parsed = typeof b.print_calibration_json === 'string'
          ? JSON.parse(b.print_calibration_json) : b.print_calibration_json;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          updates.print_calibration_json = JSON.stringify(parsed);
        }
      } catch (_) { /* malformed: keep existing calibration */ }
    }
    // Any print-field save stamps the geometry schema version, so legacy
    // width values are known-reinterpreted from here on.
    if (Object.keys(updates).some((k) => k.startsWith('print_'))) {
      updates.print_geometry_version = 2;
    }
    // Logo upload: multipart mirrors the file to req.body.logo
    // ('uploads/<name>'); the column is logo_path. Map it, honour
    // remove_logo, and never let a stray text logo_path from the
    // client point outside uploads/.
    if (typeof b.logo === 'string' && b.logo.startsWith('uploads/')) {
      updates.logo_path = b.logo;
    } else if (b.remove_logo === '1' || b.remove_logo === 1 || b.remove_logo === true) {
      updates.logo_path = null;
    } else if (updates.logo_path !== undefined
      && !(typeof updates.logo_path === 'string' && updates.logo_path.startsWith('uploads/'))) {
      delete updates.logo_path;
    }
    if (updates.home_issue_pin_threshold !== undefined
      && updates.home_issue_pin_threshold !== null && updates.home_issue_pin_threshold !== '') {
      const v = Number(updates.home_issue_pin_threshold);
      if (!Number.isFinite(v) || v < 0 || v > 100000000) {
        return res.status(422).json({ message: 'The home_issue_pin_threshold must be a number between 0 and 100000000.', errors: { home_issue_pin_threshold: ['Invalid amount.'] } });
      }
      updates.home_issue_pin_threshold = Math.round(v * 100) / 100;
    }
    // WhatsApp AI reply assistant validation: loud 422, plain words.
    if (updates.wa_bot_mode !== undefined) {
      const mode = String(updates.wa_bot_mode || '').toLowerCase();
      if (!['draft', 'auto'].includes(mode)) {
        return res.status(422).json({ message: 'The bot mode must be draft (staff approve every reply) or auto (only the ticked safe replies send themselves).', errors: { wa_bot_mode: ['Must be draft or auto.'] } });
      }
      updates.wa_bot_mode = mode;
    }
    if (updates.wa_bot_handoff_behavior !== undefined) {
      const v = String(updates.wa_bot_handoff_behavior || '').toLowerCase();
      if (!['draft_notice', 'silent'].includes(v)) {
        return res.status(422).json({ message: 'The handoff behaviour must be draft_notice or silent.', errors: { wa_bot_handoff_behavior: ['Invalid choice.'] } });
      }
      updates.wa_bot_handoff_behavior = v;
    }
    for (const [f, min, max] of [['wa_bot_rate_per_contact_hour', 1, 100],
      ['wa_bot_rate_global_hour', 1, 1000]]) {
      if (updates[f] !== undefined && updates[f] !== null && updates[f] !== '') {
        const v = Number(updates[f]);
        if (!Number.isInteger(v) || v < min || v > max) {
          return res.status(422).json({ message: `The ${f} must be a whole number between ${min} and ${max}.`, errors: { [f]: ['Out of range.'] } });
        }
        updates[f] = v;
      }
    }
    for (const f of ['wa_bot_disclosure_text', 'wa_bot_shop_hours',
      'wa_bot_app_offer_text', 'wa_bot_delivery_info']) {
      if (updates[f] !== undefined && updates[f] !== null) {
        if (typeof updates[f] !== 'string' || updates[f].length > 1000) {
          return res.status(422).json({ message: `The ${f} must be text of at most 1000 characters.`, errors: { [f]: ['Too long.'] } });
        }
        updates[f] = updates[f].trim() || null;
      }
    }
    if (updates.wa_bot_app_download_url !== undefined
      && updates.wa_bot_app_download_url !== null) {
      const v = String(updates.wa_bot_app_download_url).trim();
      if (v && !/^https:\/\/[^\s]+$/i.test(v)) {
        return res.status(422).json({ message: 'The app download link must start with https://', errors: { wa_bot_app_download_url: ['Must be an https link.'] } });
      }
      updates.wa_bot_app_download_url = v || null;
    }
    // Business-only gate: the bot cannot be enabled (or switched to
    // auto-send) unless the linked WhatsApp account is confirmed
    // Business. Unknown/personal = plain refusal, nothing saved.
    {
      // Only a NEW switch-on is gated: re-saving other settings while
      // the bot is already on must never be blocked by this check
      // (the bot itself re-checks Business before every reply).
      const cur = (await pool.query(
        'SELECT * FROM settings WHERE id = 1 LIMIT 1').catch(() => [[]]))[0][0] || {};
      const turningOn = updates.wa_bot_enabled === 1
        && Number(cur.wa_bot_enabled ?? 0) !== 1;
      const autoOn = (updates.wa_bot_mode === 'auto' && cur.wa_bot_mode !== 'auto')
        || ['wa_bot_auto_shop_info', 'wa_bot_auto_app_offer', 'wa_bot_auto_product',
          'wa_bot_auto_order_status', 'wa_bot_auto_delivery']
          .some((f) => updates[f] === 1 && Number(cur[f] ?? 0) !== 1);
      if (turningOn || autoOn) {
        let accountType = 'unknown';
        try {
          const st = await whatsappAgent.getStatus();
          accountType = st?.account_type || 'unknown';
        } catch (_) { accountType = 'unknown'; }
        if (accountType !== 'business') {
          return res.status(422).json({
            message: 'The AI reply assistant works only with a WhatsApp Business account. The linked number is not confirmed as Business, so the bot stays off. Link the shop number with the WhatsApp Business app first.',
            errors: { wa_bot_enabled: ['WhatsApp Business account required.'] },
            account_type: accountType,
          });
        }
      }
    }
    // POST must not 500 on a DB whose settings row is missing (GET
    // creates it, seed normally does): create defaults first.
    {
      const existing = (await pool.query('SELECT id FROM settings WHERE id = 1 LIMIT 1'))[0][0];
      if (!existing) {
        const cols = Object.keys(SETTING_DEFAULTS).filter((c) => existingCols.has(c));
        await pool.query(`INSERT INTO settings (id, ${cols.join(', ')}) VALUES (1, ${cols.map(() => '?').join(', ')})`, cols.map((c) => SETTING_DEFAULTS[c]));
      }
    }
    const filteredEntries = Object.entries(updates).filter(([k]) => existingCols.has(k));
    if (filteredEntries.length) {
      const sets = filteredEntries.map(([k]) => `\`${k}\` = ?`).join(', ');
      await pool.query(`UPDATE settings SET ${sets} WHERE id = 1`, filteredEntries.map(([, v]) => v));
      // Share/print read settings through a short-TTL cache: a save
      // must apply to the very next document.
      invalidateSettingsCache();
    }
    // Kill switch / bot off / model off: stop the local AI sidecar
    // immediately so its RAM returns to the shop PC at once.
    if (updates.wa_bot_kill_switch === 1 || updates.wa_bot_enabled === 0
      || updates.wa_bot_model_enabled === 0) {
      try { whatsappBotModel.stopServer(); } catch (_) {}
    }
    const s = (await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1'))[0][0];
    res.json(maskSecrets(s));
  } catch (e) { next(e); }
});

// GET /api/sale-system
router.get('/sale-system', async (req, res, next) => {
  try {
    const s = (await pool.query('SELECT * FROM settings LIMIT 1'))[0][0] || {};
    const isSetupCompleted = s.is_setup_completed !== null && s.is_setup_completed !== undefined
      ? !!Number(s.is_setup_completed)
      : !!(s.store_name && s.store_name !== 'Karobar App');
    res.json({
      store_name: s.store_name || 'Karobar App',
      logo_url: s.logo_path ? signedStorageUrl(s.logo_path) : null,
      sale_system: s.sale_system || 'retail_wholesale',
      shop_type: s.shop_type || 'pharmacy',
      currency_code: s.currency_code || 'PKR',
      currency_symbol: s.currency_symbol || 'Rs.',
      currency_position: s.currency_position || 'before',
      currency_decimal_places: Number(s.currency_decimal_places ?? 2),
      is_setup_completed: isSetupCompleted,
      setup_completed_at: s.setup_completed_at || null,
      enable_dosage_stickers: Number(s.enable_dosage_stickers ?? 1) === 1,
      enable_prescription_attachments: Number(s.enable_prescription_attachments ?? 1) === 1,
      enable_drug_interaction_warnings: Number(s.enable_drug_interaction_warnings ?? 1) === 1,
      enable_cold_chain_log: Number(s.enable_cold_chain_log ?? 1) === 1,
      rx_enforcement_mode: ['off', 'warn', 'enforce'].includes(String(s.rx_enforcement_mode || 'off').toLowerCase()) ? String(s.rx_enforcement_mode).toLowerCase() : 'off',
      clinical_check_mode: ['off', 'warn', 'enforce'].includes(String(s.clinical_check_mode || 'off').toLowerCase()) ? String(s.clinical_check_mode).toLowerCase() : 'off',
      dosage_sticker_config: (() => { try { return typeof s.dosage_sticker_config === 'string' ? JSON.parse(s.dosage_sticker_config) : (s.dosage_sticker_config || null); } catch (_) { return null; } })(),
      require_operator_pin: Number(s.require_operator_pin ?? 0) === 1,
      operator_pin_auto_submit: Number(s.operator_pin_auto_submit ?? 1) === 1,
      operator_pin_modules: (() => { try { return typeof s.operator_pin_modules === 'string' ? JSON.parse(s.operator_pin_modules) : (s.operator_pin_modules || null); } catch (_) { return null; } })(),
      ...(() => {
        const { normalizeSettings } = require('../services/loyalty');
        const l = normalizeSettings(s);
        return {
          loyalty_enabled: l.loyalty_enabled === 1,
          loyalty_earn_rs_per_point: l.loyalty_earn_rs_per_point,
          loyalty_point_value: l.loyalty_point_value,
          loyalty_expiry_months: l.loyalty_expiry_months,
          loyalty_min_redeem_points: l.loyalty_min_redeem_points,
          loyalty_max_redeem_percent: l.loyalty_max_redeem_percent,
          loyalty_exclude_controlled: l.loyalty_exclude_controlled === 1,
          loyalty_excluded_category_ids: l.loyalty_excluded_category_ids,
          loyalty_whatsapp_template: l.loyalty_whatsapp_template,
          insurance_enabled: Number(s.insurance_enabled ?? 0) === 1,
          refill_enabled: Number(s.refill_enabled ?? 0) === 1,
          ...(() => {
            const { normalizeSettings: normAdv } = require('../services/advanceTax');
            const a = normAdv(s);
            return {
              advance_tax_enabled: a.advance_tax_enabled === 1,
              purchase_ocr_enabled: Number(s.purchase_ocr_enabled ?? 0)===1, smart_ocr_enabled: Number(s.smart_ocr_enabled ?? 0)===1,
              purchase_tax_fields_enabled: Number(s.purchase_tax_fields_enabled ?? 1)===1,
              purchase_tax_gst_default: Number(s.purchase_tax_gst_default ?? 1)===1,
              purchase_tax_further_default: Number(s.purchase_tax_further_default ?? 1)===1,
              purchase_tax_adv_default: Number(s.purchase_tax_adv_default ?? 1)===1,
              purchase_tax_fed_default: Number(s.purchase_tax_fed_default ?? 1)===1,
              purchase_tax_wht_default: Number(s.purchase_tax_wht_default ?? 1)===1,
              advance_tax_shop_atl: a.advance_tax_shop_atl === 1,
              advance_tax_atl_rate: a.advance_tax_atl_rate,
              advance_tax_non_atl_rate: a.advance_tax_non_atl_rate,
              advance_tax_wholesale_mode: a.advance_tax_wholesale_mode,
              advance_tax_purchase_record: a.advance_tax_purchase_record === 1,
              ...(() => {
                const { normalizeSettings: normZakat } = require('../services/zakat');
                const z = normZakat(s);
                return { ...z, zakat_enabled: z.zakat_enabled === 1,
                  zakat_include_advance_tax: z.zakat_include_advance_tax === 1 };
              })(),
            };
          })(),
        };
      })(),
      fbr_enabled: Number(s.fbr_enabled ?? 0) === 1,
      fbr_environment: s.fbr_environment || 'sandbox',
      fbr_mode: s.fbr_mode || 'digital_invoicing',
      has_fbr_bearer_token: !!s.fbr_bearer_token,
      fbr_auto_sync: Number(s.fbr_auto_sync ?? 1) === 1,
    });
  } catch (e) { next(e); }
});

// GET /api/currency
router.get('/currency', async (req, res, next) => {
  try {
    const s = (await pool.query('SELECT * FROM settings LIMIT 1'))[0][0] || {};
    res.json({
      currency_code: s.currency_code || 'PKR',
      currency_symbol: s.currency_symbol || 'Rs.',
      currency_position: s.currency_position || 'before',
      currency_decimal_places: Number(s.currency_decimal_places ?? 2),
    });
  } catch (e) { next(e); }
});

// GET /api/setup/state
router.get('/setup/state', async (req, res, next) => {
  try {
    const s = (await pool.query('SELECT * FROM settings LIMIT 1'))[0][0] || {};
    const done = s.is_setup_completed !== null && s.is_setup_completed !== undefined
      ? !!Number(s.is_setup_completed)
      : !!(s.store_name && s.store_name !== 'Karobar App');
    const safeSetting = { ...s };
    delete safeSetting.smtp_password;
    delete safeSetting.cube_groq_api_key;
    delete safeSetting.cube_gemini_api_key;
    delete safeSetting.whatsapp_access_token;
    delete safeSetting.fbr_bearer_token;
    res.json({
      is_setup_completed: done,
      setup_completed_at: s.setup_completed_at || null,
      store_name: s.store_name || null,
      setting: serialize(safeSetting),
    });
  } catch (e) { next(e); }
});

// POST /api/setup/complete
router.post('/setup/complete', requirePerm('setting.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const updates = { is_setup_completed: 1, setup_completed_at: new Date() };
    if (b.store_name) updates.store_name = b.store_name;
    if (b.terms_accepted_at) updates.terms_accepted_at = b.terms_accepted_at;
    if (b.privacy_accepted_at) updates.privacy_accepted_at = b.privacy_accepted_at;
    if (b.legal_accepted_version) updates.legal_accepted_version = b.legal_accepted_version;
    const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    await pool.query(`UPDATE settings SET ${sets} WHERE id = 1`, Object.values(updates));
    invalidateSettingsCache();
    res.json({ ok: true, is_setup_completed: true });
  } catch (e) { next(e); }
});

// --- License ---
// Real license endpoints live in routes/license.js (mounted before this
// router); the old dev-mode stubs that always reported valid were removed
// in Phase C — a license is only valid when actually verified.

// --- Theme settings ---
let themeKeyColumnReady = false;
async function ensureThemeKeyColumn() {
  if (themeKeyColumnReady) return;
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM theme_settings LIKE 'theme_key'");
    if (!cols.length) {
      await pool.query("ALTER TABLE theme_settings ADD COLUMN theme_key VARCHAR(64) NOT NULL DEFAULT 'apothecary-slate' AFTER name");
    }
    themeKeyColumnReady = true;
  } catch {
    // Ignore if table does not exist or lacks ALTER permission
  }
}

// GET /api/theme-settings/active
router.get('/theme-settings/active', async (req, res, next) => {
  try {
    await ensureThemeKeyColumn();
    let t = (await pool.query('SELECT * FROM theme_settings WHERE is_active = 1 LIMIT 1'))[0][0];
    if (!t) {
      await pool.query("INSERT INTO theme_settings (name, is_active) VALUES ('Default Theme', 1)");
      t = (await pool.query('SELECT * FROM theme_settings WHERE is_active = 1 LIMIT 1'))[0][0];
    }
    res.json(serialize(t));
  } catch (e) { next(e); }
});
router.put('/theme-settings/active', requirePerm('setting.update'), async (req, res, next) => {
  try {
    await ensureThemeKeyColumn();
    const b = req.body || {};
    const allowed = ['name', 'theme_key', 'primary_color', 'primary_hover', 'primary_light', 'secondary_color', 'secondary_hover',
      'secondary_light', 'tertiary_color', 'tertiary_hover', 'tertiary_light', 'background_color', 'surface_color',
      'text_primary', 'text_secondary', 'success_color', 'warning_color', 'danger_color', 'border_color',
      'shadow_color', 'button_style', 'sidebar_template', 'topbar_template'];
    const updates = {};
    for (const k of allowed) if (b[k] !== undefined) updates[k] = b[k];
    if (updates.theme_key !== undefined) {
      const tk = String(updates.theme_key);
      if (tk.length > 64 || !['graphite-signal', 'apothecary-slate', 'neumorphism', 'windows', 'glass'].includes(tk)) {
        return res.status(422).json({
          message: 'The selected theme_key is invalid.',
          errors: { theme_key: ['The selected theme_key is invalid.'] },
        });
      }
    }
    let t = (await pool.query('SELECT * FROM theme_settings WHERE is_active = 1 LIMIT 1'))[0][0];
    if (!t) {
      await pool.query("INSERT INTO theme_settings (name, is_active) VALUES ('Default Theme', 1)");
      t = (await pool.query('SELECT * FROM theme_settings WHERE is_active = 1 LIMIT 1'))[0][0];
    }
    if (Object.keys(updates).length) {
      const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
      await pool.query(`UPDATE theme_settings SET ${sets} WHERE id = ?`, [...Object.values(updates), t.id]);
    }
    const fresh = (await pool.query('SELECT * FROM theme_settings WHERE id = ? LIMIT 1', [t.id]))[0][0];
    res.json(serialize(fresh));
  } catch (e) { next(e); }
});
router.get('/theme-settings', async (req, res, next) => {
  try {
    await ensureThemeKeyColumn();
    const [rows] = await pool.query('SELECT * FROM theme_settings ORDER BY id');
    res.json(serialize(rows));
  } catch (e) { next(e); }
});
router.get('/theme-settings/:id', async (req, res, next) => {
  try {
    await ensureThemeKeyColumn();
    const [rows] = await pool.query('SELECT * FROM theme_settings WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});
router.post('/theme-settings', requirePerm('setting.update'), async (req, res, next) => {
  try {
    await ensureThemeKeyColumn();
    const b = req.body || {};
    const name = b.name || 'Theme';
    if (await checkStringLengths(res, 'theme_settings', { name })) return;
    const [ins] = await pool.query('INSERT INTO theme_settings (name, is_active) VALUES (?, 0)', [name]);
    const [rows] = await pool.query('SELECT * FROM theme_settings WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});
router.put('/theme-settings/:id', requirePerm('setting.update'), async (req, res, next) => {
  try {
    await ensureThemeKeyColumn();
    const b = req.body || {};
    const allowed = ['name', 'theme_key', 'primary_color', 'primary_hover', 'primary_light', 'secondary_color', 'secondary_hover',
      'secondary_light', 'tertiary_color', 'tertiary_hover', 'tertiary_light', 'background_color', 'surface_color',
      'text_primary', 'text_secondary', 'success_color', 'warning_color', 'danger_color', 'border_color',
      'shadow_color', 'button_style', 'sidebar_template', 'topbar_template'];
    const updates = {};
    for (const k of allowed) if (b[k] !== undefined) updates[k] = b[k];
    if (updates.theme_key !== undefined) {
      const tk = String(updates.theme_key);
      if (tk.length > 64 || !['graphite-signal', 'apothecary-slate', 'neumorphism', 'windows', 'glass'].includes(tk)) {
        return res.status(422).json({
          message: 'The selected theme_key is invalid.',
          errors: { theme_key: ['The selected theme_key is invalid.'] },
        });
      }
    }
    if (Object.keys(updates).length) {
      if (await checkStringLengths(res, 'theme_settings', updates)) return;
      const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
      await pool.query(`UPDATE theme_settings SET ${sets} WHERE id = ?`, [...Object.values(updates), req.params.id]);
    }
    const [rows] = await pool.query('SELECT * FROM theme_settings WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});
router.put('/theme-settings/:id/activate', requirePerm('setting.update'), async (req, res, next) => {
  try {
    await ensureThemeKeyColumn();
    // SWEEP2-A1-BUG-08: the deactivation ran BEFORE the existence check, so
    // activating a nonexistent theme 404'd AND left zero themes active.
    // Check existence first — a 404 now changes nothing.
    const [rows] = await pool.query('SELECT * FROM theme_settings WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    await pool.query('UPDATE theme_settings SET is_active = 0');
    await pool.query('UPDATE theme_settings SET is_active = 1 WHERE id = ?', [req.params.id]);
    const [fresh] = await pool.query('SELECT * FROM theme_settings WHERE id = ? LIMIT 1', [req.params.id]);
    res.json(serialize(fresh[0]));
  } catch (e) { next(e); }
});
router.delete('/theme-settings/:id', requirePerm('setting.update'), async (req, res, next) => {
  try {
    const [del] = await pool.query('DELETE FROM theme_settings WHERE id = ?', [req.params.id]);
    if (!del.affectedRows) return res.status(404).json({ message: 'Not found' });
    res.status(204).send();
  } catch (e) { next(e); }
});

// --- SMTP / WhatsApp / Cube tests & agent ---
router.post('/settings/test-smtp', requirePerm('setting.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const result = await testSmtp(b, b.test_email || b.to || null);
    res.json(result);
  } catch (e) {
    if (e.status === 422 || e.code) return res.status(422).json({ ok: false, message: e.message });
    next(e);
  }
});
router.post('/settings/test-whatsapp', requirePerm('setting.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (b.phone) {
      const r = await whatsappAgent.sendWhatsAppMessage({
        phone: b.phone,
        message: b.message || 'Karobar App WhatsApp test message.',
      });
      return res.json(r);
    }
    const status = await whatsappAgent.getStatus();
    res.json({ ok: status.running && !!status.connected, ...status });
  } catch (e) {
    if (e.status === 422) return res.status(422).json({ ok: false, message: e.message });
    next(e);
  }
});
router.get('/settings/whatsapp-agent/status', requirePerm('setting.view'), async (req, res, next) => {
  try { res.json(await whatsappAgent.getStatus()); } catch (e) { next(e); }
});
router.post('/settings/whatsapp-agent/start', requirePerm('setting.update'), async (req, res, next) => {
  try { res.json(await whatsappAgent.startAgent()); } catch (e) { next(e); }
});
router.post('/settings/whatsapp-agent/restart', requirePerm('setting.update'), async (req, res, next) => {
  try { res.json(await whatsappAgent.restartAgent()); } catch (e) { next(e); }
});
// Pairing-code linking fallback (2026-12-12): whatsapp.manage (the WhatsApp
// Settings tab) or setting.update (Document Sharing settings) may link.
router.post('/settings/whatsapp-agent/pair-code', requirePerm('whatsapp.manage', 'setting.update'), async (req, res, next) => {
  try { res.json(await whatsappAgent.requestPairCode(req.body?.phone)); } catch (e) {
    if (e.status === 422 || e.status === 429) {
      return res.status(e.status).json({
        ok: false,
        code: e.code || 'pairing_failed',
        message: e.message,
        ...(e.retryAfterSeconds ? { retry_after_seconds: e.retryAfterSeconds } : {}),
      });
    }
    next(e);
  }
});
router.post('/settings/whatsapp-agent/logout', requirePerm('setting.update'), async (req, res, next) => {
  try { res.json(await whatsappAgent.logoutAgent()); } catch (e) { next(e); }
});
router.post('/settings/whatsapp-agent/stop', requirePerm('setting.update'), async (req, res, next) => {
  try {
    const stopped = await whatsappAgent.stopAgent();
    // Stop must stick: persist whatsapp_enabled=0 so the supervisor does
    // not resurrect the agent on its next 30s pass (or the next boot).
    // Stop is process control, not an unlink — the linked session stays,
    // and one Start press re-enables auto-start permanently.
    await whatsappAgent.setWhatsappEnabled(false);
    res.json(stopped);
  } catch (e) { next(e); }
});
router.post('/settings/test-cube-ai', requirePerm('setting.update'), async (req, res, next) => {
  try {
    res.json(await testCubeAi(req.body || {}));
  } catch (e) {
    if (e.status) return res.status(e.status).json({ ok: false, message: e.message });
    next(e);
  }
});

module.exports = router;

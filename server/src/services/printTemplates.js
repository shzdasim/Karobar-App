'use strict';
// Custom print templates (2026-12-13 print popup redesign).
//
// A custom template is a named variant of one built-in base design:
//   { id: 'custom:<slug>', name, base: <any built-in id below>,
//     options: { headerStyle, showLogo,
//     showStoreInfo, detailLevel, fontSize, density, footerNote,
//     showCode, showBatch, showExpiry, showDiscount, showTax,
//     showCustomer } }
// The whole list persists as one JSON array in
// settings.print_custom_templates_json (migration
// 2026-12-13-print-custom-templates, both dialects). Selecting a custom
// template stores its id in thermal_template / a4_template exactly like
// a built-in id; resolution (printResolution.js) accepts it only when
// the id exists in that JSON — otherwise a loud 422, never a silent
// fallback to 'standard'.
//
// This module is pure (no DB): parse / validate / normalize / find.
// Routes (routes/printTemplates.js, routes/settings.js) own storage.

// Vyapar-inspired catalogue (2026-12-13). Thermal and A4 have their own
// built-in designs; the legacy ids stay accepted on BOTH papers forever
// (stored selections / custom bases keep working) and render as their
// nearest new relative: standard~classic, minimal~minimal-eco,
// detailed~advanced, bold~bold-counter (compact/barcode keep their ids
// in the thermal list). A custom template may use any built-in as base
// and be selected for either paper; the renderer adapts the base layout
// to the paper.
const LEGACY_TEMPLATES = ['standard', 'minimal', 'detailed', 'compact', 'bold', 'barcode'];
const THERMAL_TEMPLATES = ['classic', 'compact', 'advanced', 'pharmacy-pro',
  'professional-pharmacy', 'bold-counter', 'barcode', 'minimal-eco'];
const A4_TEMPLATES = ['fbr-framed', 'modern-colour', 'pharmacy-a4',
  'spreadsheet-dense', 'letterhead', 'classic-ledger'];
const BUILTIN_TEMPLATES = [...new Set([...THERMAL_TEMPLATES, ...A4_TEMPLATES, ...LEGACY_TEMPLATES])];
const TEMPLATE_ALIASES = {
  standard: 'classic', minimal: 'minimal-eco',
  detailed: 'advanced', bold: 'bold-counter',
};
// Built-in ids valid for a paper (custom ids are valid on either paper
// while their definition exists — resolution checks that separately).
function templatesForPaper(paper) {
  return paper === 'thermal'
    ? [...new Set([...THERMAL_TEMPLATES, ...LEGACY_TEMPLATES])]
    : [...new Set([...A4_TEMPLATES, ...LEGACY_TEMPLATES])];
}
const isBuiltinTemplateId = (v) => BUILTIN_TEMPLATES.includes(String(v || '').trim().toLowerCase());

const OPTION_ENUMS = {
  headerStyle: ['band', 'plain', 'none'],
  detailLevel: ['full', 'basic'],
  fontSize: ['small', 'medium', 'large'],
  density: ['normal', 'bold'],
  alignment: ['left', 'center', 'right'],
  dividerStyle: ['solid', 'dashed', 'dotted', 'none'],
  sectionSpacing: ['compact', 'normal', 'roomy'],
  // Vyapar options: theme colour applies on A4 only (thermal is pure
  // black); copy label stamps ORIGINAL/DUPLICATE/TRIPLICATE.
  themeColor: ['black', 'emerald', 'navy', 'maroon', 'teal', 'amber'],
  copyLabel: ['none', 'original', 'duplicate', 'triplicate'],
};
const OPTION_BOOLS = [
  'showLogo', 'showStoreInfo', 'showStoreName', 'showStoreAddress',
  'showStorePhone', 'showCode', 'showBatch', 'showExpiry', 'showDosage',
  'showDiscount', 'showTax', 'showCustomer', 'showDue', 'showStaff',
  'showThankYou',
  // Vyapar universal features.
  'showAmountInWords', 'showYouSaved', 'showBankDetails', 'showSignature',
  'showPreviousBalance', 'showPaymentStatus', 'showLicence', 'showPaymentQr',
];
const OPTION_TEXTS = { footerNote: 200, thankYouText: 200, returnPolicy: 300, documentTitle: 60, urduHeaderLine: 120 };
// Builder sections: core receipt sections in user order + custom blocks.
const CORE_SECTIONS = ['header', 'customer', 'meta', 'items', 'totals', 'footer'];
const BLOCK_TYPES = ['text', 'divider', 'spacer'];
const MAX_SECTIONS = 30;
const PAPER_PRESETS = ['auto', '58', '72', '76', '80', '82.5', '110', 'a4', 'custom'];
const defaultSections = () => CORE_SECTIONS.map((id) => ({ id, type: 'section' }));
const defaultDimensions = () => ({
  paperPreset: 'auto', paperWidthMm: 0, paperHeightMm: 0,
  contentWidthMm: 0, leftOffsetMm: 0,
});

// ---- Layout designer (Malik 2026-12-26) — mirror of
// resources/js/utils/printTemplates.js, keep identical. layout null =
// legacy toggles govern exactly as before; a saved layout governs.
// 'simple' = product column + grand total only (FBR block excepted).
// [id, label, group, defaultWidth%, defaultAlign, defaultBold]
const LAYOUT_ELEMENTS = [
  ['logo', 'Logo', 'Header', 100, 'center', false],
  ['shopName', 'Shop name', 'Header', 100, 'center', true],
  ['shopAddress', 'Shop address', 'Header', 100, 'center', false],
  ['shopPhone', 'Shop phone', 'Header', 100, 'center', false],
  ['ntn', 'NTN / STRN', 'Header', 100, 'center', false],
  ['invoiceNo', 'Invoice no.', 'Invoice details', 100, 'left', false],
  ['date', 'Date', 'Invoice details', 100, 'left', false],
  ['customer', 'Customer', 'Invoice details', 100, 'left', false],
  ['cashier', 'Cashier', 'Invoice details', 100, 'left', false],
  ['terminal', 'Terminal', 'Invoice details', 100, 'left', false],
  ['colProduct', 'Product column', 'Product columns', 34, 'left', false],
  ['colQty', 'Qty column', 'Product columns', 9, 'right', false],
  ['colRate', 'Rate / price column', 'Product columns', 18, 'right', false],
  ['colDiscount', 'Discount column', 'Product columns', 16, 'right', false],
  ['colTax', 'Tax column', 'Product columns', 10, 'right', false],
  ['colAmount', 'Amount column', 'Product columns', 23, 'right', false],
  ['subtotal', 'Subtotal', 'Totals', 60, 'right', false],
  ['totalDiscount', 'Discount (total)', 'Totals', 60, 'right', false],
  ['totalTax', 'Tax (total)', 'Totals', 60, 'right', false],
  ['grandTotal', 'Grand total', 'Totals', 60, 'right', true],
  ['paid', 'Paid / received', 'Totals', 60, 'right', false],
  ['balance', 'Balance / udhar', 'Totals', 60, 'right', false],
  ['paymentMethod', 'Payment method', 'Totals', 60, 'right', false],
  ['footer', 'Footer note', 'Footer', 100, 'center', false],
  ['thankYou', 'Thank you', 'Footer', 100, 'center', false],
  ['softwareCredit', 'Software credit', 'Footer', 100, 'center', false],
  ['qr', 'QR code', 'Footer', 100, 'center', false],
  ['barcode', 'Barcode', 'Footer', 100, 'center', false],
];
const LAYOUT_GROUPS = ['Header', 'Invoice details', 'Product columns', 'Totals', 'Footer'];
const LAYOUT_PRESETS = ['full', 'simple', 'custom'];
function layoutLegacyShow(opts = {}, base = '') {
  const o = opts || {};
  return {
    logo: o.showLogo !== false, shopName: o.showStoreName !== false,
    shopAddress: o.showStoreAddress !== false, shopPhone: o.showStorePhone !== false,
    ntn: Boolean(o.showLicence), invoiceNo: true, date: true,
    customer: o.showCustomer !== false, cashier: o.showStaff !== false,
    terminal: false, colProduct: true, colQty: true, colRate: true,
    colDiscount: o.showDiscount !== false, colTax: o.showTax !== false,
    colAmount: true, subtotal: true, totalDiscount: o.showDiscount !== false,
    totalTax: o.showTax !== false, grandTotal: true, paid: true,
    balance: o.showDue !== false, paymentMethod: false, footer: true,
    thankYou: Boolean(o.showThankYou), softwareCredit: true,
    qr: Boolean(o.showPaymentQr), barcode: base === 'barcode',
  };
}
function defaultLayout(preset = 'full', legacyShow = null) {
  const elements = {};
  LAYOUT_ELEMENTS.forEach(([id, , , width, align, bold], i) => {
    const show = preset === 'simple'
      ? (id === 'colProduct' || id === 'grandTotal')
      : preset === 'full' ? true
        : legacyShow && id in legacyShow ? Boolean(legacyShow[id]) : true;
    elements[id] = { show, order: i, width, align, fontScale: 100, bold };
  });
  return { preset: LAYOUT_PRESETS.includes(preset) ? preset : 'custom', elements };
}
const clampLayoutNum = (v, min, max, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};
// Tolerant sanitize (both sides identical): unknown ids/fields
// dropped, width 5-100, fontScale 70-160, align enum, order 0-999.
function sanitizeLayout(raw, legacyShow = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const preset = LAYOUT_PRESETS.includes(String(raw.preset || '').trim().toLowerCase())
    ? String(raw.preset).trim().toLowerCase() : 'custom';
  const out = defaultLayout(preset, legacyShow);
  const els = (raw.elements && typeof raw.elements === 'object' && !Array.isArray(raw.elements))
    ? raw.elements : {};
  for (const [id] of LAYOUT_ELEMENTS) {
    const e = els[id];
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const d = out.elements[id];
    out.elements[id] = {
      show: typeof e.show === 'boolean' ? e.show : d.show,
      order: clampLayoutNum(e.order, 0, 999, d.order),
      width: clampLayoutNum(e.width, 5, 100, d.width),
      align: ['left', 'center', 'right'].includes(String(e.align || '').trim().toLowerCase())
        ? String(e.align).trim().toLowerCase() : d.align,
      fontScale: clampLayoutNum(e.fontScale, 70, 160, d.fontScale),
      bold: typeof e.bold === 'boolean' ? e.bold : d.bold,
    };
  }
  return out;
}

const MAX_CUSTOM_TEMPLATES = 50;
// Route-level request-body cap for create/update (a valid def is <1KB;
// 32KB leaves generous headroom while refusing abuse/corruption).
const MAX_TEMPLATE_PAYLOAD_BYTES = 32 * 1024;
const TEMPLATE_FIELDS = ['id', 'name', 'base', 'options'];
const CUSTOM_ID_RE = /^custom:[a-z0-9][a-z0-9-]{0,58}$/;

class PrintTemplateValidationError extends Error {
  constructor(errors) {
    const first = Object.values(errors)[0]?.[0] || 'Invalid print template.';
    super(first);
    this.name = 'PrintTemplateValidationError';
    this.status = 422;
    this.errors = errors;
  }
}

const isCustomTemplateId = (v) => CUSTOM_ID_RE.test(String(v || '').trim().toLowerCase());

function slugify(name) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || 'template';
}

// Defaults mirror how the base design renders today, so a fresh custom
// template with no options touched looks like its base.
function defaultOptions(base) {
  const b = BUILTIN_TEMPLATES.includes(base) ? base : 'standard';
  // Per-base overrides on the classic defaults below. The frontend
  // mirror (resources/js/utils/printTemplates.js BASE_OPTION_OVERRIDES)
  // must match these exactly — the parity test enforces it. Legacy
  // bases (standard/minimal/detailed/bold) keep every Vyapar feature
  // OFF and feedLines 0, preserving their current look; new designs
  // turn on only their defining features. Features needing shop data
  // (licence/bank/QR) render nothing until that data is set.
  const overrides = {
    classic: {},
    compact: { fontSize: 'small', sectionSpacing: 'compact', feedLines: 1 },
    advanced: {
      headerStyle: 'band', detailLevel: 'full', showCode: true, showDosage: true,
      showAmountInWords: true, showPreviousBalance: true, showPaymentStatus: true,
    },
    'pharmacy-pro': {
      detailLevel: 'full', showCode: true, showDosage: true, showLicence: true,
      themeColor: 'emerald',
    },
    'professional-pharmacy': {
      headerStyle: 'band', detailLevel: 'full', showCode: true, showDosage: true,
      showLicence: true, showAmountInWords: true, showPreviousBalance: true,
      showPaymentStatus: true, showSignature: true, themeColor: 'teal',
    },
    'bold-counter': { headerStyle: 'band', density: 'bold', fontSize: 'large' },
    barcode: { detailLevel: 'full', showCode: true, showDosage: true },
    'minimal-eco': {
      fontSize: 'small', sectionSpacing: 'compact', dividerStyle: 'dashed',
      showLogo: false, showBatch: false, showExpiry: false, showStaff: false,
      showYouSaved: false, feedLines: 0,
    },
    'fbr-framed': {
      headerStyle: 'band', detailLevel: 'full', showCode: true,
      showAmountInWords: true, showPaymentStatus: true, showSignature: true,
      showBankDetails: true, copyLabel: 'original', themeColor: 'navy',
      feedLines: 0,
    },
    'modern-colour': {
      headerStyle: 'band', detailLevel: 'full', showCode: true,
      showAmountInWords: true, showPaymentStatus: true, showSignature: true,
      showBankDetails: true, showPaymentQr: true, themeColor: 'emerald',
      feedLines: 0,
    },
    'pharmacy-a4': {
      detailLevel: 'full', showCode: true, showDosage: true, showLicence: true,
      showAmountInWords: true, showPaymentStatus: true, showSignature: true,
      themeColor: 'teal', feedLines: 0,
    },
    'spreadsheet-dense': {
      detailLevel: 'full', showCode: true, fontSize: 'small',
      sectionSpacing: 'compact', showPreviousBalance: true,
      showPaymentStatus: true, feedLines: 0,
    },
    letterhead: {
      showAmountInWords: true, showPaymentStatus: true, showSignature: true,
      showBankDetails: true, themeColor: 'navy', feedLines: 0,
    },
    'classic-ledger': {
      detailLevel: 'full', showCode: true, showAmountInWords: true,
      showPreviousBalance: true, showPaymentStatus: true, showSignature: true,
      feedLines: 0,
    },
    // Legacy: pre-Vyapar look preserved exactly.
    standard: { showYouSaved: false, feedLines: 0 },
    minimal: { showYouSaved: false, feedLines: 0 },
    detailed: {
      headerStyle: 'band', detailLevel: 'full', showCode: true, showDosage: true,
      showYouSaved: false, feedLines: 0,
    },
    bold: { headerStyle: 'band', density: 'bold', showYouSaved: false, feedLines: 0 },
  }[b] || {};
  return {
    headerStyle: 'plain',
    showLogo: true,
    showStoreInfo: true,
    detailLevel: 'basic',
    fontSize: 'medium',
    density: 'normal',
    footerNote: '',
    showCode: false,
    showBatch: true,
    showExpiry: true,
    showDiscount: true,
    showTax: true,
    showCustomer: true,
    showStoreName: true,
    showStoreAddress: true,
    showStorePhone: true,
    showDosage: false,
    showDue: true,
    showStaff: true,
    showThankYou: false,
    thankYouText: '',
    returnPolicy: '',
    alignment: 'center',
    dividerStyle: 'solid',
    sectionSpacing: 'normal',
    sections: defaultSections(),
    dimensions: defaultDimensions(),
    layout: null,
    printerDevice: '',
    // Vyapar extras — classic defaults; bases override above.
    showAmountInWords: false,
    showYouSaved: true,
    showBankDetails: false,
    showSignature: false,
    showPreviousBalance: false,
    showPaymentStatus: false,
    showLicence: false,
    showPaymentQr: false,
    documentTitle: '',
    urduHeaderLine: '',
    themeColor: 'black',
    copyLabel: 'none',
    feedLines: 2,
    ...overrides,
  };
}

function normalizeSections(raw, errors) {
  if (!Array.isArray(raw)) { errors['options.sections'] = ['The sections must be an array.']; return defaultSections(); }
  if (raw.length > MAX_SECTIONS) errors['options.sections'] = [`At most ${MAX_SECTIONS} sections/blocks are allowed.`];
  const out = []; const seenCore = new Set(); const seenIds = new Set();
  raw.forEach((item, i) => {
    const at = `options.sections.${i}`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) { errors[at] = ['Each section must be an object.']; return; }
    for (const k of Object.keys(item)) {
      if (!['id', 'type', 'text', 'align'].includes(k)) errors[`${at}.${k}`] = [`Unknown section field "${k}".`];
    }
    const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
    const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : '';
    if (!id || id.length > 60 || !/^[a-z0-9][a-z0-9-]*$/.test(id)) { errors[`${at}.id`] = ['Section id must be a slug.']; return; }
    if (seenIds.has(id)) { errors[`${at}.id`] = [`Duplicate section id "${id}".`]; return; }
    seenIds.add(id);
    if (type === 'section') {
      if (!CORE_SECTIONS.includes(id)) { errors[`${at}.id`] = [`Unknown receipt section "${id}".`]; return; }
      seenCore.add(id); out.push({ id, type });
    } else if (BLOCK_TYPES.includes(type)) {
      const block = { id, type };
      if (type === 'text') {
        if (typeof item.text !== 'string' || !item.text.trim()) { errors[`${at}.text`] = ['Text blocks need text.']; return; }
        if (item.text.trim().length > 300) { errors[`${at}.text`] = ['Text blocks are limited to 300 characters.']; return; }
        block.text = item.text.trim();
        const align = item.align === undefined ? 'center' : String(item.align).trim().toLowerCase();
        if (!['left', 'center', 'right'].includes(align)) { errors[`${at}.align`] = ['Align must be left, center or right.']; return; }
        block.align = align;
      }
      out.push(block);
    } else errors[`${at}.type`] = ['Section type must be section, text, divider or spacer.'];
  });
  if (!seenCore.has('items')) errors['options.sections'] = ['The items section is required and cannot be removed.'];
  return out.length ? out : defaultSections();
}

function normalizeDimensions(raw, errors) {
  const out = defaultDimensions();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors['options.dimensions'] = ['The dimensions must be an object.']; return out;
  }
  for (const k of Object.keys(raw)) {
    if (!Object.prototype.hasOwnProperty.call(out, k)) errors[`options.dimensions.${k}`] = [`Unknown dimension "${k}".`];
  }
  if (raw.paperPreset !== undefined) {
    const v = typeof raw.paperPreset === 'string' ? raw.paperPreset.trim().toLowerCase() : '';
    if (!PAPER_PRESETS.includes(v)) errors['options.dimensions.paperPreset'] = [`Paper preset must be one of: ${PAPER_PRESETS.join(', ')}.`];
    else out.paperPreset = v;
  }
  const ranges = { paperWidthMm: [0, 250], paperHeightMm: [0, 500], contentWidthMm: [0, 240], leftOffsetMm: [-10, 40] };
  for (const [k, [min, max]] of Object.entries(ranges)) {
    if (raw[k] !== undefined) {
      const n = typeof raw[k] === 'number' ? raw[k] : NaN;
      if (!Number.isFinite(n) || n < min || n > max) {
        errors[`options.dimensions.${k}`] = [`The ${k} must be a number between ${min} and ${max}.`];
      } else out[k] = Math.round(n * 10) / 10;
    }
  }
  if (out.paperWidthMm > 0 && out.paperWidthMm < 36) {
    errors['options.dimensions.paperWidthMm'] = ['Paper width must be 0 (auto) or at least 36mm.'];
  }
  if (out.contentWidthMm > 0 && out.contentWidthMm < 28) {
    errors['options.dimensions.contentWidthMm'] = ['Content width must be 0 (auto) or at least 28mm.'];
  }
  if (out.paperWidthMm > 0 && out.contentWidthMm > out.paperWidthMm) {
    errors['options.dimensions.contentWidthMm'] = ['Content width cannot exceed paper width.'];
  }
  return out;
}

// Validate + normalize one template definition. `existing` is the stored
// list (for id de-duplication on create). Throws
// PrintTemplateValidationError with Laravel-style {field:[msg]} errors.
// Options are always returned complete (defaults filled), so renderers
// never guess.
function normalizeTemplateDef(input, { existing = [], keepId = null } = {}) {
  const errors = {};
  // Strict schema: the body must be a plain object carrying only
  // id/name/base/options, each correctly typed. Anything else is a
  // loud 422 — never silently coerced or dropped on write. (The
  // tolerant path is parseCustomTemplates below, for stored data.)
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PrintTemplateValidationError({
      body: ['The template must be an object with name, base and options.'],
    });
  }
  const b = input;
  for (const key of Object.keys(b)) {
    if (!TEMPLATE_FIELDS.includes(key)) {
      errors[key] = [`Unknown template field "${key}".`];
    }
  }

  let name = '';
  if (b.name !== undefined && typeof b.name !== 'string') {
    errors.name = ['The name must be a string.'];
  } else {
    name = String(b.name ?? '').trim();
    if (!name) errors.name = ['The name field is required.'];
    else if (name.length > 60) errors.name = ['The name must not be greater than 60 characters.'];
  }

  let base = 'standard';
  if (b.base !== undefined && typeof b.base !== 'string') {
    errors.base = ['The base must be a string.'];
  } else {
    base = String(b.base ?? 'standard').trim().toLowerCase();
    if (!BUILTIN_TEMPLATES.includes(base)) {
      errors.base = [`The base must be one of: ${BUILTIN_TEMPLATES.join(', ')}.`];
    }
  }

  const rawOptions = (b.options && typeof b.options === 'object' && !Array.isArray(b.options))
    ? b.options : {};
  if (b.options !== undefined && (typeof b.options !== 'object' || b.options === null || Array.isArray(b.options))) {
    errors.options = ['The options must be an object.'];
  }
  const options = defaultOptions(BUILTIN_TEMPLATES.includes(base) ? base : 'standard');
  for (const key of Object.keys(rawOptions)) {
    if (!Object.prototype.hasOwnProperty.call(options, key)) {
      errors[`options.${key}`] = [`Unknown template option "${key}".`];
    }
  }
  for (const [key, values] of Object.entries(OPTION_ENUMS)) {
    if (rawOptions[key] !== undefined) {
      const v = typeof rawOptions[key] === 'string'
        ? rawOptions[key].trim().toLowerCase() : null;
      if (v === null || !values.includes(v)) {
        errors[`options.${key}`] = [`The ${key} must be one of: ${values.join(', ')}.`];
      } else options[key] = v;
    }
  }
  // Backward compat: pre-builder templates gated dosage by detailLevel.
  if (rawOptions.showDosage === undefined && rawOptions.detailLevel !== undefined) {
    options.showDosage = options.detailLevel === 'full';
  }
  for (const key of OPTION_BOOLS) {
    if (rawOptions[key] !== undefined) {
      if (typeof rawOptions[key] !== 'boolean') {
        errors[`options.${key}`] = [`The ${key} must be true or false.`];
      } else options[key] = rawOptions[key];
    }
  }
  for (const [key, max] of Object.entries(OPTION_TEXTS)) {
    if (rawOptions[key] !== undefined) {
      if (typeof rawOptions[key] !== 'string') {
        errors[`options.${key}`] = [`The ${key} must be a string.`];
      } else {
        const note = rawOptions[key].trim();
        if (note.length > max) errors[`options.${key}`] = [`The ${key} must not be greater than ${max} characters.`];
        else options[key] = note;
      }
    }
  }
  if (rawOptions.feedLines !== undefined) {
    const n = rawOptions.feedLines;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 10) {
      errors['options.feedLines'] = ['The feedLines must be an integer between 0 and 10.'];
    } else options.feedLines = n;
  }
  if (rawOptions.sections !== undefined) options.sections = normalizeSections(rawOptions.sections, errors);
  if (rawOptions.dimensions !== undefined) options.dimensions = normalizeDimensions(rawOptions.dimensions, errors);
  // Layout designer: absent/null = legacy toggles govern exactly.
  // A present layout is sanitized tolerantly (clamp/drop), mirroring
  // the frontend, so a builder save can never 422 on element values.
  if (rawOptions.layout !== undefined && rawOptions.layout !== null) {
    if (typeof rawOptions.layout !== 'object' || Array.isArray(rawOptions.layout)) {
      errors['options.layout'] = ['The layout must be an object or null.'];
    } else {
      options.layout = sanitizeLayout(rawOptions.layout, layoutLegacyShow(options, base));
    }
  }
  // Which printer this layout was designed for (saved per template;
  // calibration still owns the actual device — renderer ignores it).
  if (rawOptions.printerDevice !== undefined) {
    if (typeof rawOptions.printerDevice !== 'string') {
      errors['options.printerDevice'] = ['The printerDevice must be a string.'];
    } else if (rawOptions.printerDevice.trim().length > 120) {
      errors['options.printerDevice'] = ['The printerDevice must not be greater than 120 characters.'];
    } else options.printerDevice = rawOptions.printerDevice.trim();
  }

  // Id: keepId (PUT) wins; a supplied valid custom id is honoured when
  // free; otherwise derive custom:<slug(name)>. Collisions suffix -2,
  // -3... so "duplicate" (POST a copy of an existing def, id included)
  // always creates a fresh template instead of failing. A built-in id
  // is never a valid custom id — built-ins cannot be overwritten.
  let id = null;
  if (keepId) {
    id = String(keepId).trim().toLowerCase();
    if (!isCustomTemplateId(id)) errors.id = ['The id must look like custom:<slug>.'];
    if (b.id !== undefined && b.id !== null
      && (typeof b.id !== 'string' || b.id.trim().toLowerCase() !== id)) {
      errors.id = ['The id in the body must match the template being updated.'];
    }
  } else if (b.id !== undefined && b.id !== null && b.id !== '') {
    if (typeof b.id !== 'string') {
      errors.id = ['The id must be a string.'];
    } else {
      const wanted = b.id.trim().toLowerCase();
      if (BUILTIN_TEMPLATES.includes(wanted)) {
        errors.id = [`Built-in template "${wanted}" cannot be overwritten; clone it instead.`];
      } else if (!isCustomTemplateId(wanted)) {
        errors.id = ['The id must look like custom:<slug>.'];
      } else id = wanted;
    }
  }
  if (Object.keys(errors).length) throw new PrintTemplateValidationError(errors);

  if (!id) id = `custom:${slugify(name)}`;
  if (!keepId) {
    const taken = new Set(existing.map((t) => t.id));
    if (taken.has(id)) {
      let n = 2;
      while (taken.has(`${id}-${n}`)) n += 1;
      id = `${id}-${n}`;
    }
  }
  return { id, name, base, options };
}

// Tolerant read of the stored JSON (string | array | null). Malformed
// rows are dropped, never thrown — a corrupt settings value must not
// take printing down; resolution still 422s loudly for a selected id
// that is not in the parsed list.
function parseCustomTemplates(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return [];
    try { list = JSON.parse(raw); } catch (_) { return []; }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= MAX_CUSTOM_TEMPLATES) break;
    try {
      const def = normalizeTemplateDef(item, { keepId: item && item.id });
      if (seen.has(def.id)) continue;
      seen.add(def.id);
      out.push(def);
    } catch (_) { /* drop malformed stored row */ }
  }
  return out;
}

function findCustomTemplate(settingOrRaw, id) {
  const raw = settingOrRaw && typeof settingOrRaw === 'object' && !Array.isArray(settingOrRaw)
    ? settingOrRaw.print_custom_templates_json
    : settingOrRaw;
  const wanted = String(id || '').trim().toLowerCase();
  return parseCustomTemplates(raw).find((t) => t.id === wanted) || null;
}

// Validate a whole replacement list (settings POST allowlist path).
// Returns the normalized list; throws on the first invalid def or a
// duplicate id.
function normalizeTemplateList(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return [];
    try { list = JSON.parse(raw); } catch (_) {
      throw new PrintTemplateValidationError({
        print_custom_templates_json: ['The print_custom_templates_json must be valid JSON.'],
      });
    }
  }
  if (!Array.isArray(list)) {
    throw new PrintTemplateValidationError({
      print_custom_templates_json: ['The print_custom_templates_json must be an array of templates.'],
    });
  }
  if (list.length > MAX_CUSTOM_TEMPLATES) {
    throw new PrintTemplateValidationError({
      print_custom_templates_json: [`At most ${MAX_CUSTOM_TEMPLATES} custom templates are allowed.`],
    });
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    // A stored list keeps its ids exactly (thermal_template may point at
    // one) — duplicates are a loud error here, not a silent rename.
    const def = normalizeTemplateDef(item, {
      existing: out, keepId: item && item.id ? item.id : null,
    });
    if (seen.has(def.id)) {
      throw new PrintTemplateValidationError({ id: [`Duplicate template id "${def.id}".`] });
    }
    seen.add(def.id);
    out.push(def);
  }
  return out;
}

module.exports = {
  BUILTIN_TEMPLATES, LEGACY_TEMPLATES, THERMAL_TEMPLATES, A4_TEMPLATES,
  TEMPLATE_ALIASES, templatesForPaper, isBuiltinTemplateId,
  CORE_SECTIONS, BLOCK_TYPES, PAPER_PRESETS,
  LAYOUT_ELEMENTS, LAYOUT_GROUPS, LAYOUT_PRESETS,
  layoutLegacyShow, defaultLayout, sanitizeLayout,
  defaultSections, defaultDimensions,
  OPTION_ENUMS,
  OPTION_BOOLS,
  MAX_CUSTOM_TEMPLATES,
  MAX_TEMPLATE_PAYLOAD_BYTES,
  PrintTemplateValidationError,
  isCustomTemplateId,
  slugify,
  defaultOptions,
  normalizeTemplateDef,
  normalizeTemplateList,
  parseCustomTemplates,
  findCustomTemplate,
};

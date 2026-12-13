'use strict';
// Custom print templates (2026-12-13 print popup redesign).
//
// A custom template is a named variant of one built-in base design:
//   { id: 'custom:<slug>', name, base: 'standard|detailed|minimal|
//     compact|bold|barcode', options: { headerStyle, showLogo,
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

const BUILTIN_TEMPLATES = ['standard', 'minimal', 'detailed', 'compact', 'bold', 'barcode'];

const OPTION_ENUMS = {
  headerStyle: ['band', 'plain', 'none'],
  detailLevel: ['full', 'basic'],
  fontSize: ['small', 'medium', 'large'],
  density: ['normal', 'bold'],
};
const OPTION_BOOLS = [
  'showLogo', 'showStoreInfo', 'showCode', 'showBatch', 'showExpiry',
  'showDiscount', 'showTax', 'showCustomer',
];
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
  return {
    headerStyle: (base === 'bold' || base === 'detailed') ? 'band' : 'plain',
    showLogo: true,
    showStoreInfo: true,
    detailLevel: (base === 'detailed' || base === 'barcode') ? 'full' : 'basic',
    fontSize: 'medium',
    density: base === 'bold' ? 'bold' : 'normal',
    footerNote: '',
    showCode: base === 'detailed' || base === 'barcode',
    showBatch: true,
    showExpiry: true,
    showDiscount: true,
    showTax: true,
    showCustomer: true,
  };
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
  for (const key of OPTION_BOOLS) {
    if (rawOptions[key] !== undefined) {
      if (typeof rawOptions[key] !== 'boolean') {
        errors[`options.${key}`] = [`The ${key} must be true or false.`];
      } else options[key] = rawOptions[key];
    }
  }
  if (rawOptions.footerNote !== undefined) {
    if (typeof rawOptions.footerNote !== 'string') {
      errors['options.footerNote'] = ['The footerNote must be a string.'];
    } else {
      const note = rawOptions.footerNote.trim();
      if (note.length > 200) errors['options.footerNote'] = ['The footerNote must not be greater than 200 characters.'];
      else options.footerNote = note;
    }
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
  BUILTIN_TEMPLATES,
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

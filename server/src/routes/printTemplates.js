// Custom print templates CRUD (2026-12-13 print popup redesign).
//
//   GET    /api/print-templates        -> { templates: [custom...], builtins: [...] }
//   POST   /api/print-templates        -> create (201, the template).
//          Duplicate = POST a copy of an existing def (id included or
//          copy_of: '<id>' / copyOf); a fresh custom:<slug> id is
//          always minted, never a collision error.
//   PUT    /api/print-templates/:id    -> replace name/base/options (id kept)
//   DELETE /api/print-templates/:id    -> { ok, deleted, reset_defaults }
//          Deleting the template selected as thermal/a4 default resets
//          that default to the template's base design (reported in
//          reset_defaults) instead of leaving a dangling id that would
//          422 every print.
//
// Storage: one JSON array in settings.print_custom_templates_json.
// Auth mirrors Settings: setting.view to read, setting.update to write.
const express = require('express');
const { pool } = require('../db');
const { invalidateSettingsCache } = require('../services/settingsCache');
const { authMiddleware, requirePerm } = require('../auth');
const {
  BUILTIN_TEMPLATES, MAX_CUSTOM_TEMPLATES, MAX_TEMPLATE_PAYLOAD_BYTES,
  PrintTemplateValidationError, normalizeTemplateDef, parseCustomTemplates,
} = require('../services/printTemplates');

const router = express.Router();
router.use(authMiddleware);

// Runtime backstop for DBs the migrator has not touched yet (same
// pattern as settings.js ensureSettingsColumns).
let columnReady = false;
async function ensureColumn() {
  if (columnReady) return;
  const [cols] = await pool.query('SHOW COLUMNS FROM settings');
  if (!cols.some((c) => c.Field === 'print_custom_templates_json')) {
    try {
      await pool.query('ALTER TABLE settings ADD COLUMN `print_custom_templates_json` JSON NULL');
    } catch (_) { /* migration owns it; reads below tolerate absence */ }
  }
  columnReady = true;
}

async function loadTemplates() {
  await ensureColumn();
  const [rows] = await pool.query(
    'SELECT print_custom_templates_json, thermal_template, a4_template FROM settings WHERE id = 1 LIMIT 1');
  const row = rows[0] || {};
  return { row, templates: parseCustomTemplates(row.print_custom_templates_json) };
}

async function saveTemplates(templates) {
  await pool.query(
    'UPDATE settings SET print_custom_templates_json = ? WHERE id = 1',
    [JSON.stringify(templates)]);
  invalidateSettingsCache();
}

function sendValidation(res, e) {
  return res.status(422).json({ message: e.message, errors: e.errors });
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// Body-size cap (~32KB): the global JSON parser allows 50MB for
// imports, so enforce the template budget here — Content-Length when
// present, plus the re-serialized body (chunked / lying headers).
function checkPayloadSize(req, res, next) {
  const declared = Number(req.headers['content-length']);
  let bytes = Number.isFinite(declared) ? declared : 0;
  if (req.body !== undefined) {
    try { bytes = Math.max(bytes, Buffer.byteLength(JSON.stringify(req.body))); } catch (_) { /* unserializable: schema check below rejects */ }
  }
  if (bytes > MAX_TEMPLATE_PAYLOAD_BYTES) {
    return res.status(413).json({
      message: `Template payload too large (max ${MAX_TEMPLATE_PAYLOAD_BYTES} bytes).`,
      errors: { body: [`The payload must not exceed ${MAX_TEMPLATE_PAYLOAD_BYTES} bytes.`] },
    });
  }
  return next();
}

// Built-in templates are system designs: never editable/deletable,
// and a create may not claim a built-in id. Clone via copy_of instead.
function rejectBuiltinId(res, id, action) {
  return res.status(403).json({
    message: `Built-in template "${id}" cannot be ${action}; clone it to make a custom copy.`,
    errors: { id: [`Built-in templates are protected and cannot be ${action}.`] },
  });
}

router.get('/print-templates', requirePerm('setting.view'), async (req, res, next) => {
  try {
    const { templates } = await loadTemplates();
    res.json({ templates, builtins: BUILTIN_TEMPLATES });
  } catch (e) { next(e); }
});

router.post('/print-templates', requirePerm('setting.update'), checkPayloadSize, async (req, res, next) => {
  try {
    if (!isPlainObject(req.body)) {
      return res.status(422).json({
        message: 'The template must be an object with name, base and options.',
        errors: { body: ['The template must be an object with name, base and options.'] },
      });
    }
    if (typeof req.body.id === 'string'
      && BUILTIN_TEMPLATES.includes(req.body.id.trim().toLowerCase())) {
      return rejectBuiltinId(res, req.body.id.trim().toLowerCase(), 'overwritten');
    }
    const { templates } = await loadTemplates();
    if (templates.length >= MAX_CUSTOM_TEMPLATES) {
      return res.status(422).json({
        message: `At most ${MAX_CUSTOM_TEMPLATES} custom templates are allowed.`,
        errors: { templates: [`At most ${MAX_CUSTOM_TEMPLATES} custom templates are allowed.`] },
      });
    }
    const b = { ...(req.body || {}) };
    // Duplicate flow: copy_of a built-in or an existing custom template;
    // explicit fields in the body override the copied ones.
    const copyOf = b.copy_of ?? b.copyOf;
    delete b.copy_of; delete b.copyOf;
    if (copyOf !== undefined && copyOf !== null && typeof copyOf !== 'string') {
      return res.status(422).json({
        message: 'The copy_of must be a template id string.',
        errors: { copy_of: ['The copy_of must be a template id string.'] },
      });
    }
    if (copyOf) {
      const srcId = String(copyOf).trim().toLowerCase();
      const src = templates.find((t) => t.id === srcId);
      if (src) {
        if (b.name === undefined) b.name = `${src.name} copy`;
        if (b.base === undefined) b.base = src.base;
        if (b.options === undefined) b.options = { ...src.options };
      } else if (BUILTIN_TEMPLATES.includes(srcId)) {
        if (b.name === undefined) b.name = `${srcId[0].toUpperCase()}${srcId.slice(1)} copy`;
        if (b.base === undefined) b.base = srcId;
      } else {
        return res.status(422).json({
          message: `Template "${copyOf}" to copy was not found.`,
          errors: { copy_of: ['The template to copy was not found.'] },
        });
      }
    }
    let def;
    try {
      def = normalizeTemplateDef(b, { existing: templates });
    } catch (e) {
      if (e instanceof PrintTemplateValidationError) return sendValidation(res, e);
      throw e;
    }
    templates.push(def);
    await saveTemplates(templates);
    res.status(201).json(def);
  } catch (e) { next(e); }
});

router.put('/print-templates/:id', requirePerm('setting.update'), checkPayloadSize, async (req, res, next) => {
  try {
    const id = String(req.params.id || '').trim().toLowerCase();
    if (BUILTIN_TEMPLATES.includes(id)) return rejectBuiltinId(res, id, 'edited');
    if (!isPlainObject(req.body)) {
      return res.status(422).json({
        message: 'The template must be an object with name, base and options.',
        errors: { body: ['The template must be an object with name, base and options.'] },
      });
    }
    const { templates } = await loadTemplates();
    const idx = templates.findIndex((t) => t.id === id);
    if (idx === -1) return res.status(404).json({ message: 'Print template not found' });
    let def;
    try {
      def = normalizeTemplateDef(req.body, { existing: templates, keepId: id });
    } catch (e) {
      if (e instanceof PrintTemplateValidationError) return sendValidation(res, e);
      throw e;
    }
    templates[idx] = def;
    await saveTemplates(templates);
    res.json(def);
  } catch (e) { next(e); }
});

router.delete('/print-templates/:id', requirePerm('setting.update'), async (req, res, next) => {
  try {
    const id = String(req.params.id || '').trim().toLowerCase();
    if (BUILTIN_TEMPLATES.includes(id)) return rejectBuiltinId(res, id, 'deleted');
    const { row, templates } = await loadTemplates();
    const idx = templates.findIndex((t) => t.id === id);
    if (idx === -1) return res.status(404).json({ message: 'Print template not found' });
    const [removed] = templates.splice(idx, 1);
    await saveTemplates(templates);
    // Never leave a dangling default: reset to the base design.
    const reset = [];
    for (const field of ['thermal_template', 'a4_template']) {
      if (String(row[field] || '').trim().toLowerCase() === id) {
        await pool.query(`UPDATE settings SET \`${field}\` = ? WHERE id = 1`, [removed.base]);
        invalidateSettingsCache();
        reset.push(field);
      }
    }
    res.json({ ok: true, deleted: removed.id, reset_defaults: reset });
  } catch (e) { next(e); }
});

module.exports = router;

'use strict';
// Single print-resolution service: every entry point resolves paper +
// template + geometry here. Invalid template/paper is a LOUD error
// (thrown, logged, 422 at the route) — never a silent fallback to
// 'standard', which is how a selected detailed template could print as
// something else without anyone knowing.
const { resolvePrintGeometry, INVOICE_TEMPLATES } = require('./printGeometry');
const { findCustomTemplate, isCustomTemplateId } = require('./printTemplates');

class PrintResolutionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PrintResolutionError';
    this.status = 422;
    this.code = 'PRINT_RESOLUTION';
  }
}

function resolvePrintRequest(setting, opts = {}) {
  const s = setting || {};
  const rawPaper = opts.paper !== undefined && opts.paper !== null && opts.paper !== ''
    ? String(opts.paper).toLowerCase()
    : String(s.printer_type || 'a4').toLowerCase();
  if (!['thermal', 'a4'].includes(rawPaper)) {
    console.error(`[print] invalid paper "${rawPaper}" requested`);
    throw new PrintResolutionError(`Invalid print paper "${rawPaper}". Use "thermal" or "a4".`);
  }
  const rawTemplate = opts.template !== undefined && opts.template !== null && opts.template !== ''
    ? String(opts.template).trim().toLowerCase()
    : String((rawPaper === 'thermal' ? s.thermal_template : s.a4_template) || 'standard').trim().toLowerCase();
  // Custom template: the id is valid only while its definition exists
  // in settings.print_custom_templates_json. Geometry/paper inference
  // follows the custom template's BASE design (a compact-based custom
  // is still a 58mm design); the renderer applies base + options.
  let customTemplate = null;
  if (isCustomTemplateId(rawTemplate)) {
    customTemplate = findCustomTemplate(s, rawTemplate);
    if (!customTemplate) {
      console.error(`[print] custom template "${rawTemplate}" not found in settings (paper=${rawPaper}); refusing silent fallback`);
      throw new PrintResolutionError(
        `Print template "${rawTemplate}" no longer exists. Pick a template in Settings > Printer.`);
    }
  } else if (!INVOICE_TEMPLATES.includes(rawTemplate)) {
    console.error(`[print] invalid template "${rawTemplate}" (paper=${rawPaper}); refusing silent fallback`);
    throw new PrintResolutionError(
      `Invalid print template "${rawTemplate}". Valid templates: ${INVOICE_TEMPLATES.join(', ')}, or a saved custom template. Fix it in Settings > Printer.`);
  }
  const geometry = resolvePrintGeometry(s, {
    paper: rawPaper, template: customTemplate ? customTemplate.base : rawTemplate,
    overrides: opts.overrides, deviceName: opts.deviceName,
  });
  for (const w of geometry.warnings) console.warn(`[print] geometry: ${w}`);
  return { paper: rawPaper, template: rawTemplate, customTemplate, geometry };
}

// Route helper: resolve or send the loud error. Returns null if sent.
function resolveOrSend(res, setting, opts) {
  try {
    return resolvePrintRequest(setting, opts);
  } catch (e) {
    if (e instanceof PrintResolutionError) {
      res.status(422).type('text').send(e.message);
      return null;
    }
    throw e;
  }
}

module.exports = { resolvePrintRequest, resolveOrSend, PrintResolutionError, INVOICE_TEMPLATES };

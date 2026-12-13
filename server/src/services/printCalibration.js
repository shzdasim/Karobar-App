'use strict';
// Backward-compatible wrapper over the geometry contract
// (printGeometry.js, schema v2). Existing callers keep working; the
// semantics are fixed: widthMm/paperWidthMm = PHYSICAL paper,
// contentWidthMm = layout width, @page = physical paper margin 0.
const { resolvePrintGeometry } = require('./printGeometry');

function getPrintCalibration(setting, paper = 'a4', template = 'standard', overrides) {
  const g = resolvePrintGeometry(setting, { paper, template, overrides });
  return { ...g, geometry: g };
}

module.exports = { getPrintCalibration };

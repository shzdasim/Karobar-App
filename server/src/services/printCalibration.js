'use strict';

function clampInt(val, fallback, min, max) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function getPrintCalibration(setting, paper = 'a4', template = 'standard') {
  const s = setting || {};
  const isThermal = paper === 'thermal';
  const tpl = String(template || 'standard').toLowerCase();
  const defaultThermalMm = ['minimal', 'compact'].includes(tpl) ? 58 : 80;
  const customWidthMm = clampInt(s.print_paper_width_mm, 0, 0, 300);

  const widthMm = isThermal
    ? (customWidthMm > 0 ? Math.max(36, Math.min(120, customWidthMm)) : defaultThermalMm)
    : (customWidthMm > 0 ? Math.max(120, Math.min(297, customWidthMm)) : 0);

  const marginTopMm = clampInt(s.print_margin_top_mm, 0, 0, 40);
  const marginRightMm = clampInt(s.print_margin_right_mm, 0, 0, 40);
  const marginBottomMm = clampInt(s.print_margin_bottom_mm, isThermal ? 6 : 10, 0, 50);
  const marginLeftMm = clampInt(s.print_margin_left_mm, 0, 0, 40);
  const fontScale = clampInt(s.print_font_scale, 100, 70, 150);
  const scaleMode = String(s.print_scale_mode || 'noscale').toLowerCase();
  const contrastMode = String(s.print_contrast_mode || 'normal').toLowerCase();
  const showLogo = s.print_show_logo === undefined ? true : Number(s.print_show_logo) !== 0 && s.print_show_logo !== false;

  const pageCss = isThermal
    ? `@page{size:${widthMm}mm auto;margin:${marginTopMm}mm ${marginRightMm}mm ${marginBottomMm}mm ${marginLeftMm}mm;}`
    : `@page{size:A4 portrait;margin:${marginTopMm}mm ${marginRightMm}mm ${marginBottomMm}mm ${marginLeftMm}mm;}`;

  const contrastCss =
    contrastMode === 'extra_bold'
      ? `body,body *{color:#000!important;font-weight:700!important;border-color:#000!important;}`
      : contrastMode === 'high_contrast'
      ? `body,body *{color:#000!important;border-color:#111!important;}`
      : '';

  return {
    isThermal,
    widthMm,
    widthCss: isThermal ? `${widthMm}mm` : (widthMm > 0 ? `${widthMm}mm` : (tpl === 'compact' ? '680px' : '760px')),
    marginTopMm,
    marginRightMm,
    marginBottomMm,
    marginLeftMm,
    fontScale,
    scaleMode,
    contrastMode,
    showLogo,
    pageCss,
    contrastCss,
  };
}

module.exports = { getPrintCalibration };

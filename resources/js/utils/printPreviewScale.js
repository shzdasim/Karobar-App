// Fit-page preview scaling: A4 previews must show the FULL
// 210x297mm page scaled to fit their container (never a clipped
// top slice, never true-size with scrollbars as the default).
// Thermal previews keep true width and are not scaled here.
export const PX_PER_MM = 96 / 25.4;
export const A4_WIDTH_MM = 210;
export const A4_HEIGHT_MM = 297;
export const A4_WIDTH_PX = A4_WIDTH_MM * PX_PER_MM;
export const A4_HEIGHT_PX = A4_HEIGHT_MM * PX_PER_MM;

// Scale factor that fits a pageW x pageH (px) page inside a
// containerW x containerH (px) box. Height may be omitted for
// width-only fitting (thumbnails). Never upscales past 1 unless
// allowUpscale. Falls back to a sane small scale before the
// container has been measured (0 size).
export function fitPageScale(containerW, containerH, pageW = A4_WIDTH_PX, pageH = A4_HEIGHT_PX, allowUpscale = false) {
  if (!pageW || !pageH) return 1;
  const w = Number(containerW) || 0;
  const h = Number(containerH) || 0;
  if (w <= 0 && h <= 0) return Math.min(1, 320 / pageW);
  let scale = Infinity;
  if (w > 0) scale = Math.min(scale, w / pageW);
  if (h > 0) scale = Math.min(scale, h / pageH);
  if (!Number.isFinite(scale) || scale <= 0) scale = Math.min(1, 320 / pageW);
  return allowUpscale ? scale : Math.min(1, scale);
}

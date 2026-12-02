// resources/js/utils/buttonStyles.js

export const BUTTON_RADIUS_MAP = {
  modern: 'rounded-[10px]',
  rounded: 'rounded-[6px]',
  'rounded-sm': 'rounded-[4px]',
  soft: 'rounded-[10px]',
  pill: 'rounded-full',
  outlined: 'rounded-[6px]',
};

function parseHex(color) {
  const raw = String(color || '').trim().replace('#', '');
  const hex = raw.length === 3
    ? raw.split('').map((c) => c + c).join('')
    : raw;
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  return [
    parseInt(hex.substring(0, 2), 16),
    parseInt(hex.substring(2, 4), 16),
    parseInt(hex.substring(4, 6), 16),
  ];
}

function toHex(r, g, b) {
  const clampByte = (n) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    '#' +
    [clampByte(r), clampByte(g), clampByte(b)]
      .map((n) => n.toString(16).padStart(2, '0').toUpperCase())
      .join('')
  );
}

function relativeLuminance(rgb) {
  const toLin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(rgb[0]) + 0.7152 * toLin(rgb[1]) + 0.0722 * toLin(rgb[2]);
}

export function contrastRatio(hexA, hexB) {
  const rgbA = parseHex(hexA);
  const rgbB = parseHex(hexB);
  if (!rgbA || !rgbB) return 1;
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
    }
    h /= 6;
  }
  return [h * 360, s * 100, l * 100];
}

function hslToRgb(h, s, l) {
  const hn = ((h % 360) + 360) % 360 / 360;
  const sn = Math.max(0, Math.min(100, s)) / 100;
  const ln = Math.max(0, Math.min(100, l)) / 100;
  if (sn === 0) {
    const v = ln * 255;
    return [v, v, v];
  }
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  return [
    hue2rgb(p, q, hn + 1 / 3) * 255,
    hue2rgb(p, q, hn) * 255,
    hue2rgb(p, q, hn - 1 / 3) * 255,
  ];
}

function mixHex(hexA, hexB, weightA) {
  const a = parseHex(hexA);
  const b = parseHex(hexB);
  if (!a || !b) return hexA;
  const wB = 1 - weightA;
  return toHex(a[0] * weightA + b[0] * wB, a[1] * weightA + b[1] * wB, a[2] * weightA + b[2] * wB);
}

/**
 * WCAG 2.1 relative-luminance contrast ink selector (replaces legacy YIQ).
 * Selects #FFFFFF or #111827 whichever yields higher contrast against `color`.
 */
export const getButtonTextColor = (color) => {
  const rgb = parseHex(color);
  if (!rgb) return '#FFFFFF';
  const hex = toHex(rgb[0], rgb[1], rgb[2]);
  return contrastRatio(hex, '#FFFFFF') >= contrastRatio(hex, '#111827')
    ? '#FFFFFF'
    : '#111827';
};

/**
 * Deterministic derivation of Theme 1 brand/button tokens (Section 7.2 & 36).
 */
export function deriveBrandVariants(primaryHex, isDark = false) {
  const rgb = parseHex(primaryHex) || [15, 118, 110];
  const base = toHex(rgb[0], rgb[1], rgb[2]);

  // Curated exact Apothecary Slate defaults
  if (base === '#0F766E') {
    return isDark
      ? {
          base: '#0F766E',
          hover: '#115E59',
          active: '#0D4B47',
          ink: '#FFFFFF',
          soft: '#112D2B',
          surfaceInk: '#2DD4BF',
          borderSelected: '#14B8A6',
          focusRing: 'rgba(45, 212, 191, 0.20)',
        }
      : {
          base: '#0F766E',
          hover: '#0D645D',
          active: '#0A504A',
          ink: '#FFFFFF',
          soft: '#E6F4F2',
          surfaceInk: '#0F766E',
          borderSelected: '#0F766E',
          focusRing: 'rgba(15, 118, 110, 0.16)',
        };
  }

  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  const ink = getButtonTextColor(base);
  const clampL = (val, min, max) => Math.max(min, Math.min(max, val));

  const hoverL = ink === '#FFFFFF'
    ? (l < 16 ? clampL(l + 5, 8, 92) : clampL(l - 4, 8, 92))
    : clampL(l - 6, 8, 92);
  const activeL = ink === '#FFFFFF'
    ? clampL(l - 9, 6, 90)
    : clampL(l - 12, 6, 90);

  const hover = toHex(...hslToRgb(h, s, hoverL));
  const active = toHex(...hslToRgb(h, s, activeL));
  const surfaceBg = isDark ? '#131B24' : '#FFFFFF';
  const soft = mixHex(base, surfaceBg, isDark ? 0.18 : 0.12);

  let surfaceInk = base;
  if (contrastRatio(surfaceInk, surfaceBg) < 4.5) {
    const targetL = isDark ? Math.max(l, 68) : Math.min(l, 32);
    surfaceInk = toHex(...hslToRgb(h, Math.max(s, 55), targetL));
  }
  const focusRgb = parseHex(surfaceInk) || rgb;
  const focusRing = `rgba(${focusRgb[0]}, ${focusRgb[1]}, ${focusRgb[2]}, ${isDark ? '0.20' : '0.16'})`;

  return {
    base,
    hover,
    active,
    ink,
    soft,
    surfaceInk,
    borderSelected: isDark ? surfaceInk : base,
    focusRing,
  };
}

/**
 * Full-matrix WCAG 2.1 validation for user-customized primary color (Section 7.2).
 */
export function validateThemeContrast(primaryHex) {
  const failures = [];
  for (const mode of [false, true]) {
    const label = mode ? 'Dark' : 'Light';
    const surface = mode ? '#131B24' : '#FFFFFF';
    const v = deriveBrandVariants(primaryHex, mode);
    if (contrastRatio(v.ink, v.base) < 4.5) {
      failures.push(`${label} default button text (${contrastRatio(v.ink, v.base).toFixed(2)}:1 < 4.5:1)`);
    }
    if (contrastRatio(v.ink, v.hover) < 4.5) {
      failures.push(`${label} hover button text (${contrastRatio(v.ink, v.hover).toFixed(2)}:1 < 4.5:1)`);
    }
    if (contrastRatio(v.ink, v.active) < 4.5) {
      failures.push(`${label} pressed button text (${contrastRatio(v.ink, v.active).toFixed(2)}:1 < 4.5:1)`);
    }
    if (contrastRatio(v.surfaceInk, surface) < 4.5) {
      failures.push(`${label} link/icon ink (${contrastRatio(v.surfaceInk, surface).toFixed(2)}:1 < 4.5:1)`);
    }
    if (contrastRatio(v.surfaceInk, v.soft) < 4.5) {
      failures.push(`${label} selected nav text (${contrastRatio(v.surfaceInk, v.soft).toFixed(2)}:1 < 4.5:1)`);
    }
    if (contrastRatio(v.borderSelected, surface) < 3.0) {
      failures.push(`${label} focus/selected border (${contrastRatio(v.borderSelected, surface).toFixed(2)}:1 < 3.0:1)`);
    }
  }
  return { valid: failures.length === 0, failures };
}

export function getThemeButtonClasses(buttonStyle = 'modern', themeColors = {}, isDark = false) {
  const style = buttonStyle || 'modern';
  const radiusClass = BUTTON_RADIUS_MAP[style] || 'rounded-[6px]';

  const primary = themeColors.primary || '#0F766E';
  const primaryHover = themeColors.primaryHover || (isDark ? '#115E59' : '#0D645D');
  const primaryText = getButtonTextColor(primary);

  const secondary = themeColors.secondary || (isDark ? '#64748B' : '#334155');
  const secondaryHover = themeColors.secondaryHover || (isDark ? '#94A3B8' : '#1E293B');
  const secondaryText = getButtonTextColor(secondary);

  const tertiary = themeColors.tertiary || (isDark ? '#38BDF8' : '#0369A1');
  const tertiaryHover = themeColors.tertiaryHover || (isDark ? '#0284C7' : '#075985');
  const tertiaryText = getButtonTextColor(tertiary);

  const danger = themeColors.danger || '#B91C1C';
  const dangerHover = themeColors.dangerHover || '#991B1B';
  const dangerText = getButtonTextColor(danger);

  const success = themeColors.success || themeColors.emerald || '#15803D';
  const successHover = themeColors.successHover || themeColors.emeraldHover || '#166534';
  const successText = getButtonTextColor(success);

  const isNeumorphism =
    typeof document !== 'undefined' &&
    document.documentElement?.getAttribute('data-theme') === 'neumorphism';

  const styleClassMap = {
    modern: 'btn-glass font-semibold',
    rounded: 'btn-neu font-medium',
    'rounded-sm': 'btn-neu font-medium',
    soft: 'btn-slide font-semibold',
    pill: 'btn-cascade font-bold',
    outlined: 'btn-lift font-medium',
  };
  const activeStyleClass = isNeumorphism
    ? 'font-semibold'
    : (styleClassMap[style] || 'btn-glass font-semibold');

  const makeRoleVariant = (roleClass, color, hoverColor, inkColor) => ({
    className: `${radiusClass} ${roleClass} ${activeStyleClass}`,
    style: color
      ? {
          '--btn-accent': color,
          '--btn-accent-hover': hoverColor || color,
          '--btn-accent-ink': inkColor,
        }
      : {},
  });

  const successVariant = makeRoleVariant(
    'theme-btn-success',
    (themeColors.success || themeColors.emerald) ? success : null,
    successHover,
    successText
  );
  const glassVariant = makeRoleVariant(
    'theme-btn-secondary',
    themeColors.secondary ? secondary : null,
    secondaryHover,
    secondaryText
  );

  return {
    primary: makeRoleVariant('theme-btn-primary', themeColors.primary ? primary : null, primaryHover, primaryText),
    secondary: makeRoleVariant('theme-btn-secondary', themeColors.secondary ? secondary : null, secondaryHover, secondaryText),
    tertiary: makeRoleVariant('theme-btn-tertiary', themeColors.tertiary ? tertiary : null, tertiaryHover, tertiaryText),
    danger: makeRoleVariant('theme-btn-danger', themeColors.danger ? danger : null, dangerHover, dangerText),
    success: successVariant,
    emerald: successVariant,
    glass: glassVariant,
    outlined: glassVariant,
  };
}

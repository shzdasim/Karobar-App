// Glass (Theme 4) gem workspaces — pure palette data + helpers.
//
// Ten gem workspaces, each with a Light and a Dark token set. This module
// is deliberately dependency-free so the frontend tests can import it
// directly and verify the readable-text iron rule from the data itself:
// every text / text2 / muted / faint / link token clears WCAG AA 4.5:1 on
// the effective glass surface (light: white glass at 0.66 over the pastel
// canvas; dark: tinted glass at 0.58 over bg2 and over the brightest orb
// blend), and white ink clears AA on both gradient stops
// (accentBase -> accentDeep) in both modes.
//
// Sapphire is the original royal-navy Glass palette, kept exact.
// Selection lives in localStorage only (karobar_glass_workspace); it is a
// per-device preference and is never sent to the server.

export const GLASS_WORKSPACE_STORAGE_KEY = 'karobar_glass_workspace';
export const DEFAULT_GLASS_WORKSPACE_ID = 'sapphire';

// Token shape (light + dark):
//   bg, bg2          canvas gradient stops (light = pastel, dark = tinted)
//   accentBase       gradient stop 1 — deep enough for white ink (AA)
//   accentDeep       gradient stop 2 / light-mode link & ink accent
//   accentLight      neon accent (dark link family, glow, focus)
//   text, text2      primary / secondary ink
//   muted, faint     de-emphasised ink (still AA on glass)
//   link             link ink (deep in light, neon tint in dark)
//   surfaceRgb       "r, g, b" of the frosted glass surface colour
//   overlay          near-opaque overlay surface (menus, modals)
//   orb1..orb3       backdrop glow colours (rgba, radial-gradient stops)
//   border           preset border colour
//   shadowTint       rgba tint used for the large soft shadow
export const GLASS_WORKSPACES = [
  {
    id: 'sapphire',
    name: 'Sapphire',
    tagline: 'Royal navy glass — the original',
    swatch: ['#2447D6', '#3D63FF', '#5B7CFF'],
    swatchBg: { light: '#DCE6FB', dark: '#050A24' },
    light: {
      bg: '#DCE6FB', bg2: '#C9D8F8',
      accentBase: '#3D63FF', accentDeep: '#2447D6', accentLight: '#5B7CFF',
      text: '#101736', text2: '#2C3763', muted: '#3F4C80', faint: '#4A5890',
      link: '#2447D6',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(244, 248, 255, 0.97)',
      orb1: 'rgba(91, 124, 255, 0.38)',
      orb2: 'rgba(61, 99, 255, 0.30)',
      orb3: 'rgba(124, 92, 255, 0.26)',
      border: '#B9C8F2',
      shadowTint: 'rgba(36, 71, 214, 0.18)',
      gradientHover: ['#3355E8', '#1F3FC4'],
    },
    dark: {
      bg: '#050A24', bg2: '#0A1233',
      accentBase: '#3D63FF', accentDeep: '#2447D6', accentLight: '#5B7CFF',
      text: '#F4F6FF', text2: '#D6DBEE', muted: '#A7B0C8', faint: '#98A3C4',
      link: '#8FA8FF',
      surfaceRgb: '13, 20, 48',
      overlay: 'rgba(11, 17, 42, 0.97)',
      orb1: 'rgba(43, 74, 220, 0.72)',
      orb2: 'rgba(30, 52, 170, 0.50)',
      orb3: 'rgba(43, 74, 220, 0.55)',
      border: '#2A3770',
      shadowTint: 'rgba(2, 4, 18, 0.45)',
      gradientHover: ['#3355E8', '#1F3FC4'],
    },
  },
  {
    id: 'emerald',
    name: 'Emerald',
    tagline: 'Deep green glass, mint glow',
    swatch: ['#065F46', '#047857', '#34D399'],
    swatchBg: { light: '#D9F2E4', dark: '#04150E' },
    light: {
      bg: '#D9F2E4', bg2: '#BFE8D2',
      accentBase: '#047857', accentDeep: '#065F46', accentLight: '#10B981',
      text: '#0B2E22', text2: '#1E4D3A', muted: '#2F5D4A', faint: '#38634F',
      link: '#065F46',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(240, 253, 246, 0.97)',
      orb1: 'rgba(16, 185, 129, 0.35)',
      orb2: 'rgba(4, 120, 87, 0.28)',
      orb3: 'rgba(52, 211, 153, 0.26)',
      border: '#A7D8C2',
      shadowTint: 'rgba(6, 95, 70, 0.18)',
    },
    dark: {
      bg: '#04150E', bg2: '#07231A',
      accentBase: '#047857', accentDeep: '#065F46', accentLight: '#34D399',
      text: '#ECFDF5', text2: '#CFF5E2', muted: '#A7D8C2', faint: '#93C7AE',
      link: '#6EE7B7',
      surfaceRgb: '7, 35, 26',
      overlay: 'rgba(4, 26, 18, 0.97)',
      orb1: 'rgba(5, 150, 105, 0.50)',
      orb2: 'rgba(4, 120, 87, 0.45)',
      orb3: 'rgba(16, 185, 129, 0.32)',
      border: '#14532D',
      shadowTint: 'rgba(1, 12, 7, 0.45)',
    },
  },
  {
    id: 'rubellite',
    name: 'Rubellite',
    tagline: 'Raspberry pink glass, rose glow',
    swatch: ['#9D174D', '#BE185D', '#F472B6'],
    swatchBg: { light: '#FDE3EE', dark: '#1E0512' },
    light: {
      bg: '#FDE3EE', bg2: '#FBCFE0',
      accentBase: '#BE185D', accentDeep: '#9D174D', accentLight: '#EC4899',
      text: '#38101F', text2: '#5C2438', muted: '#714052', faint: '#7F4A5E',
      link: '#9D174D',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(255, 241, 246, 0.97)',
      orb1: 'rgba(236, 72, 153, 0.32)',
      orb2: 'rgba(190, 24, 93, 0.26)',
      orb3: 'rgba(244, 114, 182, 0.26)',
      border: '#F3B8D2',
      shadowTint: 'rgba(157, 23, 77, 0.18)',
    },
    dark: {
      bg: '#1E0512', bg2: '#2E0A1C',
      accentBase: '#BE185D', accentDeep: '#9D174D', accentLight: '#F472B6',
      text: '#FFF1F6', text2: '#FBDCE9', muted: '#E3AEC4', faint: '#D69AB4',
      link: '#F9A8D4',
      surfaceRgb: '46, 10, 28',
      overlay: 'rgba(36, 6, 21, 0.97)',
      orb1: 'rgba(190, 24, 93, 0.50)',
      orb2: 'rgba(157, 23, 77, 0.45)',
      orb3: 'rgba(236, 72, 153, 0.30)',
      border: '#5C1536',
      shadowTint: 'rgba(14, 2, 8, 0.45)',
    },
  },
  {
    id: 'topaz',
    name: 'Topaz',
    tagline: 'Amber orange glass, warm glow',
    swatch: ['#92400E', '#B45309', '#FBBF24'],
    swatchBg: { light: '#FDEBD3', dark: '#1C0E02' },
    light: {
      bg: '#FDEBD3', bg2: '#FAD9AE',
      accentBase: '#B45309', accentDeep: '#92400E', accentLight: '#F59E0B',
      text: '#331D05', text2: '#54340F', muted: '#6B4A24', faint: '#7A5730',
      link: '#92400E',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(255, 247, 232, 0.97)',
      orb1: 'rgba(245, 158, 11, 0.34)',
      orb2: 'rgba(217, 119, 6, 0.27)',
      orb3: 'rgba(251, 191, 36, 0.26)',
      border: '#EBCB9C',
      shadowTint: 'rgba(146, 64, 14, 0.18)',
    },
    dark: {
      bg: '#1C0E02', bg2: '#2A1706',
      accentBase: '#B45309', accentDeep: '#92400E', accentLight: '#FBBF24',
      text: '#FFF7E8', text2: '#FBE3C2', muted: '#E0BE93', faint: '#CFA978',
      link: '#FCD34D',
      surfaceRgb: '42, 23, 6',
      overlay: 'rgba(34, 18, 3, 0.97)',
      orb1: 'rgba(180, 83, 9, 0.52)',
      orb2: 'rgba(146, 64, 14, 0.48)',
      orb3: 'rgba(217, 119, 6, 0.34)',
      border: '#5C3408',
      shadowTint: 'rgba(12, 6, 0, 0.45)',
    },
  },
  {
    id: 'amethyst',
    name: 'Amethyst',
    tagline: 'Violet glass, ultraviolet glow',
    swatch: ['#5B21B6', '#6D28D9', '#A78BFA'],
    swatchBg: { light: '#E9E2FB', dark: '#120826' },
    light: {
      bg: '#E9E2FB', bg2: '#D8CBF7',
      accentBase: '#6D28D9', accentDeep: '#5B21B6', accentLight: '#8B5CF6',
      text: '#221040', text2: '#3D2A66', muted: '#4F3E7A', faint: '#5D4C8A',
      link: '#5B21B6',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(245, 240, 255, 0.97)',
      orb1: 'rgba(139, 92, 246, 0.34)',
      orb2: 'rgba(109, 40, 217, 0.27)',
      orb3: 'rgba(167, 139, 250, 0.26)',
      border: '#C9B8F2',
      shadowTint: 'rgba(91, 33, 182, 0.18)',
    },
    dark: {
      bg: '#120826', bg2: '#1D0F3D',
      accentBase: '#7C3AED', accentDeep: '#6D28D9', accentLight: '#A78BFA',
      text: '#F5F0FF', text2: '#E2D9FB', muted: '#BFAEE6', faint: '#AC99D6',
      link: '#C4B5FD',
      surfaceRgb: '29, 15, 61',
      overlay: 'rgba(22, 10, 46, 0.97)',
      orb1: 'rgba(124, 58, 237, 0.50)',
      orb2: 'rgba(91, 33, 182, 0.48)',
      orb3: 'rgba(139, 92, 246, 0.34)',
      border: '#3B2170',
      shadowTint: 'rgba(7, 3, 18, 0.45)',
    },
  },
  {
    id: 'aquamarine',
    name: 'Aquamarine',
    tagline: 'Sky blue glass, lagoon glow',
    swatch: ['#075985', '#0369A1', '#38BDF8'],
    swatchBg: { light: '#D9F2FB', dark: '#031824' },
    light: {
      bg: '#D9F2FB', bg2: '#BDE6F7',
      accentBase: '#0369A1', accentDeep: '#075985', accentLight: '#38BDF8',
      text: '#0A2A3D', text2: '#1E4763', muted: '#315A74', faint: '#38607A',
      link: '#075985',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(239, 249, 255, 0.97)',
      orb1: 'rgba(56, 189, 248, 0.34)',
      orb2: 'rgba(3, 105, 161, 0.26)',
      orb3: 'rgba(125, 211, 252, 0.26)',
      border: '#A9CFE6',
      shadowTint: 'rgba(7, 89, 133, 0.18)',
    },
    dark: {
      bg: '#031824', bg2: '#06293D',
      accentBase: '#0369A1', accentDeep: '#075985', accentLight: '#38BDF8',
      text: '#EFF9FF', text2: '#D3EDFB', muted: '#A9CFE6', faint: '#92BAD3',
      link: '#7DD3FC',
      surfaceRgb: '6, 41, 61',
      overlay: 'rgba(4, 31, 46, 0.97)',
      orb1: 'rgba(2, 132, 199, 0.52)',
      orb2: 'rgba(3, 105, 161, 0.48)',
      orb3: 'rgba(56, 189, 248, 0.30)',
      border: '#0C4A6E',
      shadowTint: 'rgba(1, 10, 16, 0.45)',
    },
  },
  {
    id: 'peridot',
    name: 'Peridot',
    tagline: 'Lime glass, spring glow',
    swatch: ['#3F6212', '#4D7C0F', '#A3E635'],
    swatchBg: { light: '#EDF7D3', dark: '#141F03' },
    light: {
      bg: '#EDF7D3', bg2: '#DDEEB4',
      accentBase: '#4D7C0F', accentDeep: '#3F6212', accentLight: '#84CC16',
      text: '#243106', text2: '#3D5218', muted: '#4E632C', faint: '#556832',
      link: '#3F6212',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(247, 254, 231, 0.97)',
      orb1: 'rgba(132, 204, 22, 0.32)',
      orb2: 'rgba(101, 163, 13, 0.26)',
      orb3: 'rgba(163, 230, 53, 0.24)',
      border: '#C6DE9A',
      shadowTint: 'rgba(63, 98, 18, 0.18)',
    },
    dark: {
      bg: '#141F03', bg2: '#1F3006',
      accentBase: '#4D7C0F', accentDeep: '#3F6212', accentLight: '#A3E635',
      text: '#F7FEE7', text2: '#E4F5C8', muted: '#C2D99A', faint: '#ABC484',
      link: '#BEF264',
      surfaceRgb: '31, 48, 6',
      overlay: 'rgba(24, 37, 4, 0.97)',
      orb1: 'rgba(77, 124, 15, 0.52)',
      orb2: 'rgba(63, 98, 18, 0.48)',
      orb3: 'rgba(101, 163, 13, 0.34)',
      border: '#365314',
      shadowTint: 'rgba(8, 13, 1, 0.45)',
    },
  },
  {
    id: 'tourmaline',
    name: 'Tourmaline',
    tagline: 'Teal glass on warm sand',
    swatch: ['#115E59', '#0F766E', '#2DD4BF'],
    swatchBg: { light: '#F3E9D7', dark: '#03211E' },
    light: {
      bg: '#F3E9D7', bg2: '#EADCC2',
      accentBase: '#0F766E', accentDeep: '#115E59', accentLight: '#14B8A6',
      text: '#1E332E', text2: '#37544D', muted: '#4A655C', faint: '#4A6359',
      link: '#115E59',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(250, 246, 238, 0.97)',
      orb1: 'rgba(20, 184, 166, 0.30)',
      orb2: 'rgba(217, 164, 65, 0.26)',
      orb3: 'rgba(45, 212, 191, 0.22)',
      border: '#D8C8A8',
      shadowTint: 'rgba(17, 94, 89, 0.18)',
    },
    dark: {
      bg: '#03211E', bg2: '#06332E',
      accentBase: '#0F766E', accentDeep: '#115E59', accentLight: '#2DD4BF',
      text: '#ECFDF9', text2: '#C8F2E9', muted: '#9ED3C8', faint: '#8FC4B8',
      link: '#5EEAD4',
      surfaceRgb: '6, 51, 46',
      overlay: 'rgba(4, 38, 34, 0.97)',
      orb1: 'rgba(13, 148, 136, 0.50)',
      orb2: 'rgba(17, 94, 89, 0.48)',
      orb3: 'rgba(20, 184, 166, 0.32)',
      border: '#134E4A',
      shadowTint: 'rgba(1, 13, 11, 0.45)',
    },
  },
  {
    id: 'onyx',
    name: 'Onyx',
    tagline: 'Black glass, ivory light',
    swatch: ['#0A0A0A', '#262626', '#A3A3A3'],
    swatchBg: { light: '#F4F1E8', dark: '#050505' },
    light: {
      bg: '#F4F1E8', bg2: '#E9E3D3',
      accentBase: '#262626', accentDeep: '#0A0A0A', accentLight: '#737373',
      text: '#171512', text2: '#3A362E', muted: '#524C40', faint: '#625B4D',
      link: '#262626',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(250, 248, 243, 0.97)',
      orb1: 'rgba(120, 113, 96, 0.30)',
      orb2: 'rgba(87, 83, 78, 0.22)',
      orb3: 'rgba(214, 205, 184, 0.34)',
      border: '#D6CDB8',
      shadowTint: 'rgba(23, 21, 18, 0.18)',
    },
    dark: {
      bg: '#050505', bg2: '#111110',
      accentBase: '#404040', accentDeep: '#171717', accentLight: '#A3A3A3',
      text: '#FAFAF9', text2: '#E7E5E4', muted: '#C9C5BC', faint: '#B0ABA0',
      link: '#E7E5E4',
      surfaceRgb: '23, 23, 22',
      overlay: 'rgba(12, 12, 11, 0.97)',
      orb1: 'rgba(120, 113, 96, 0.38)',
      orb2: 'rgba(87, 83, 78, 0.34)',
      orb3: 'rgba(168, 162, 158, 0.24)',
      border: '#33322E',
      shadowTint: 'rgba(0, 0, 0, 0.50)',
    },
  },
  {
    id: 'diamond',
    name: 'Diamond',
    tagline: 'White glass, icy sparkle',
    swatch: ['#334155', '#475569', '#CBD5E1'],
    swatchBg: { light: '#F2F6FC', dark: '#0B1220' },
    light: {
      bg: '#F2F6FC', bg2: '#E2EBF7',
      accentBase: '#475569', accentDeep: '#334155', accentLight: '#94A3B8',
      text: '#16202E', text2: '#334155', muted: '#475569', faint: '#55677C',
      link: '#334155',
      surfaceRgb: '255, 255, 255',
      overlay: 'rgba(248, 250, 252, 0.97)',
      orb1: 'rgba(148, 163, 184, 0.35)',
      orb2: 'rgba(125, 211, 252, 0.28)',
      orb3: 'rgba(196, 181, 253, 0.26)',
      border: '#CBD5E1',
      shadowTint: 'rgba(51, 65, 85, 0.16)',
    },
    dark: {
      bg: '#0B1220', bg2: '#14203A',
      accentBase: '#475569', accentDeep: '#334155', accentLight: '#CBD5E1',
      text: '#F8FAFC', text2: '#E2E8F0', muted: '#BCC9DA', faint: '#A3B4C8',
      link: '#E2E8F0',
      surfaceRgb: '20, 32, 52',
      overlay: 'rgba(15, 23, 38, 0.97)',
      orb1: 'rgba(100, 116, 139, 0.50)',
      orb2: 'rgba(71, 85, 105, 0.48)',
      orb3: 'rgba(125, 211, 252, 0.26)',
      border: '#2C3E5A',
      shadowTint: 'rgba(2, 6, 14, 0.45)',
    },
  },
];

export function isGlassWorkspaceId(id) {
  return GLASS_WORKSPACES.some((w) => w.id === id);
}

export function getGlassWorkspace(id) {
  return (
    GLASS_WORKSPACES.find((w) => w.id === id) ||
    GLASS_WORKSPACES.find((w) => w.id === DEFAULT_GLASS_WORKSPACE_ID)
  );
}

export function glassWorkspaceTokens(id, isDark) {
  const workspace = getGlassWorkspace(id);
  return isDark ? workspace.dark : workspace.light;
}

// Read the stored selection without assuming a browser environment.
export function readStoredGlassWorkspaceId() {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_GLASS_WORKSPACE_ID;
    const stored = localStorage.getItem(GLASS_WORKSPACE_STORAGE_KEY);
    return isGlassWorkspaceId(stored) ? stored : DEFAULT_GLASS_WORKSPACE_ID;
  } catch {
    return DEFAULT_GLASS_WORKSPACE_ID;
  }
}

export function hexToRgb(hex) {
  const clean = String(hex || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return [0, 0, 0];
  return [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16));
}

function parseRgbString(rgb) {
  return String(rgb || '0, 0, 0').split(',').map((n) => Number(n.trim()) || 0);
}

function rgba(rgb, alpha) {
  const [r, g, b] = Array.isArray(rgb) ? rgb : parseRgbString(rgb);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function rgbToHex([r, g, b]) {
  return '#' + [r, g, b]
    .map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

// Build the theme-preset colour fields for a workspace + mode, so every
// component reading theme.primary_color / background_color / text_primary
// follows the selected gem. Status colours are passed in by ThemeContext
// (they stay the locked Glass status family for every workspace).
export function buildGlassWorkspacePreset(id, isDark, statusColors = {}) {
  const workspace = getGlassWorkspace(id);
  const t = isDark ? workspace.dark : workspace.light;
  const surfaceHex = rgbToHex(parseRgbString(t.surfaceRgb));
  return {
    theme_key: 'glass',
    name: 'Glass',
    glass_workspace: workspace.id,
    primary_color: t.accentBase,
    primary_hover: t.accentDeep,
    primary_light: isDark ? surfaceHex : t.bg,
    secondary_color: t.text2,
    secondary_hover: t.text,
    secondary_light: isDark ? surfaceHex : t.bg2,
    tertiary_color: t.accentLight,
    tertiary_hover: isDark ? t.link : t.accentBase,
    tertiary_light: isDark ? surfaceHex : t.bg2,
    background_color: t.bg,
    surface_color: isDark ? surfaceHex : '#FFFFFF',
    text_primary: t.text,
    text_secondary: t.text2,
    success_color: statusColors.success_color || (isDark ? '#3DD68C' : '#0E7A4D'),
    warning_color: statusColors.warning_color || (isDark ? '#FFC24D' : '#8A5A00'),
    danger_color: statusColors.danger_color || (isDark ? '#FF8FA3' : '#C81E3A'),
    border_color: t.border,
    shadow_color: isDark ? t.bg : t.accentDeep,
    button_style: 'modern',
    sidebar_template: 'classic',
    topbar_template: 'classic',
  };
}

// Every --gws-* custom property this module owns (used to clear them when
// the active theme is not Glass).
export const GLASS_WORKSPACE_CSS_VARS = [
  '--gws-bg', '--gws-bg-2',
  '--gws-accent-base', '--gws-accent-deep', '--gws-accent-light',
  '--gws-gradient', '--gws-gradient-hover', '--gws-glow',
  '--gws-orb-1', '--gws-orb-2', '--gws-orb-3',
  '--gws-orb1', '--gws-orb2', '--gws-orb3',
  '--gws-text', '--gws-text-2', '--gws-text2',
  '--gws-muted', '--gws-faint', '--gws-link',
  '--gws-surface', '--gws-surface-strong', '--gws-surface-soft',
  '--gws-overlay', '--gws-input', '--gws-bar',
  '--gws-edge-subtle', '--gws-edge-strong',
  '--gws-row-hover', '--gws-nav-hover',
  '--gws-shadow', '--gws-shadow-tint', '--gws-border',
  '--gws-btn-bg', '--gws-btn-hover', '--gws-btn-ink',
];

// Paint a workspace onto <html>: data-glass-workspace + inline --gws-*
// variables. glass.css consumes these with Sapphire fallbacks, so the
// palette crossfades through the existing background/color transitions.
export function applyGlassWorkspaceVariables(root, id, isDark) {
  const workspace = getGlassWorkspace(id);
  const t = isDark ? workspace.dark : workspace.light;
  const surface = parseRgbString(t.surfaceRgb);
  // Strong surface: surface nudged 5% toward the neon accent in dark mode
  // (Sapphire lands on the reference rgba(16, 25, 58, 0.78)); white glass
  // stays white in light mode.
  const strongRgb = isDark
    ? surface.map((n, i) => Math.round(n * 0.95 + hexToRgb(t.accentLight)[i] * 0.05))
    : surface;
  const hoverStops = t.gradientHover || [
    `color-mix(in srgb, ${t.accentBase} 90%, #000000)`,
    `color-mix(in srgb, ${t.accentDeep} 90%, #000000)`,
  ];

  root.dataset.glassWorkspace = workspace.id;
  const set = (name, value) => root.style.setProperty(name, value);
  set('--gws-bg', t.bg);
  set('--gws-bg-2', t.bg2);
  set('--gws-accent-base', t.accentBase);
  set('--gws-accent-deep', t.accentDeep);
  set('--gws-accent-light', t.accentLight);
  set('--gws-gradient', `linear-gradient(145deg, ${t.accentBase} 0%, ${t.accentDeep} 100%)`);
  set('--gws-gradient-hover', `linear-gradient(145deg, ${hoverStops[0]} 0%, ${hoverStops[1]} 100%)`);
  set('--gws-glow', `0 10px 30px ${rgba(hexToRgb(t.accentBase), isDark ? 0.45 : 0.35)}`);
  set('--gws-orb-1', t.orb1);
  set('--gws-orb-2', t.orb2);
  set('--gws-orb-3', t.orb3);
  set('--gws-orb1', t.orb1);
  set('--gws-orb2', t.orb2);
  set('--gws-orb3', t.orb3);
  set('--gws-text', t.text);
  set('--gws-text-2', t.text2);
  set('--gws-text2', t.text2);
  set('--gws-muted', t.muted);
  set('--gws-faint', t.faint);
  set('--gws-link', t.link);
  set('--gws-surface', rgba(surface, isDark ? 0.58 : 0.66));
  set('--gws-surface-strong', rgba(strongRgb, isDark ? 0.78 : 0.82));
  set('--gws-surface-soft', rgba(surface, isDark ? 0.42 : 0.45));
  set('--gws-overlay', t.overlay);
  set('--gws-input', isDark ? rgba(hexToRgb(t.bg), 0.55) : 'rgba(255, 255, 255, 0.72)');
  set('--gws-bar', isDark ? rgba(hexToRgb(t.bg2), 0.55) : 'rgba(255, 255, 255, 0.55)');
  set('--gws-edge-subtle', isDark ? 'rgba(255, 255, 255, 0.09)' : rgba(hexToRgb(t.accentDeep), 0.14));
  set('--gws-edge-strong', isDark ? 'rgba(255, 255, 255, 0.22)' : rgba(hexToRgb(t.accentDeep), 0.34));
  set('--gws-row-hover', rgba(hexToRgb(isDark ? t.accentLight : t.accentBase), isDark ? 0.10 : 0.07));
  set('--gws-nav-hover', isDark ? 'rgba(255, 255, 255, 0.07)' : rgba(hexToRgb(t.accentBase), 0.10));
  set('--gws-shadow', `0 18px 44px ${t.shadowTint}`);
  set('--gws-shadow-tint', t.shadowTint);
  set('--gws-border', t.border);
  set('--gws-btn-bg', t.accentBase);
  set('--gws-btn-hover', t.accentDeep);
  set('--gws-btn-ink', '#FFFFFF');
  return workspace;
}

export function clearGlassWorkspaceVariables(root) {
  delete root.dataset.glassWorkspace;
  for (const name of GLASS_WORKSPACE_CSS_VARS) {
    root.style.removeProperty(name);
  }
}

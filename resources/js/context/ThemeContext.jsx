import { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense } from 'react';
import { flushSync } from 'react-dom';
import axios from 'axios';
import { getButtonTextColor, deriveBrandVariants } from '@/utils/buttonStyles';
import { loadThemeCss } from '@/utils/themeCss.js';
import {
  GLASS_WORKSPACES,
  GLASS_WORKSPACE_STORAGE_KEY,
  getGlassWorkspace,
  isGlassWorkspaceId,
  readStoredGlassWorkspaceId,
  glassWorkspaceTokens,
  buildGlassWorkspacePreset,
  applyGlassWorkspaceVariables,
  clearGlassWorkspaceVariables,
} from '@/utils/glassWorkspaces';

export {
  GLASS_WORKSPACES,
  GLASS_WORKSPACE_STORAGE_KEY,
  getGlassWorkspace,
} from '@/utils/glassWorkspaces';

const ThemeCurtainStage = lazy(() =>
  import('@/mascot').then((m) => ({ default: m.ThemeCurtainStage }))
);

const ThemeContext = createContext(null);

const RADIUS_MAP = {
  modern: '10px',
  rounded: '6px',
  'rounded-sm': '4px',
  outlined: '6px',
  soft: '10px',
  pill: '9999px',
};

// Theme 1: Apothecary Slate — Dark mode presets (docs/design.md v1.1.2) [LOCKED]
const DARK_THEME = {
  theme_key: 'apothecary-slate',
  primary_color: '#0F766E',
  primary_hover: '#115E59',
  primary_light: '#112D2B',
  secondary_color: '#64748B',
  secondary_hover: '#94A3B8',
  secondary_light: '#1E293B',
  tertiary_color: '#38BDF8',
  tertiary_hover: '#0284C7',
  tertiary_light: '#0C2D42',
  background_color: '#0F161E',
  surface_color: '#131B24',
  text_primary: '#F1F5F9',
  text_secondary: '#CBD5E1',
  success_color: '#4ADE80',
  warning_color: '#FBBF24',
  danger_color: '#F87171',
  border_color: '#5E7083',
  shadow_color: '#000000',
  button_style: 'rounded',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};

// Theme 1: Apothecary Slate — Light mode defaults (docs/design.md v1.1.2) [LOCKED]
const LIGHT_THEME = {
  theme_key: 'apothecary-slate',
  primary_color: '#0F766E',
  primary_hover: '#0D645D',
  primary_light: '#E6F4F2',
  secondary_color: '#334155',
  secondary_hover: '#1E293B',
  secondary_light: '#EEF2F6',
  tertiary_color: '#0369A1',
  tertiary_hover: '#075985',
  tertiary_light: '#E0F2FE',
  background_color: '#F6F8F9',
  surface_color: '#FFFFFF',
  text_primary: '#111827',
  text_secondary: '#475569',
  success_color: '#15803D',
  warning_color: '#92400E',
  danger_color: '#B91C1C',
  border_color: '#8291A0',
  shadow_color: '#0F172A',
  button_style: 'rounded',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};

// Theme 2: Neumorphism UI (Themesberg) — Light mode defaults
export const NEUMORPHISM_LIGHT = {
  theme_key: 'neumorphism',
  name: 'Neumorphism UI',
  primary_color: '#2D4CC8',
  primary_hover: '#233CA0',
  primary_light: '#E0E5F7',
  secondary_color: '#31344B',
  secondary_hover: '#222436',
  secondary_light: '#DFE1EA',
  tertiary_color: '#0948B3',
  tertiary_hover: '#07388C',
  tertiary_light: '#DCE7F9',
  background_color: '#E6E7EE',
  surface_color: '#E6E7EE',
  text_primary: '#31344B',
  text_secondary: '#4A5073',
  success_color: '#18634B',
  warning_color: '#9A6B00',
  danger_color: '#A91E2C',
  border_color: '#D1D9E6',
  shadow_color: '#B8B9BE',
  button_style: 'rounded',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};

// Theme 2: Neumorphism UI (Themesberg) — Dark mode defaults
export const NEUMORPHISM_DARK = {
  theme_key: 'neumorphism',
  name: 'Neumorphism UI',
  primary_color: '#5B7CFA',
  primary_hover: '#4A6CF7',
  primary_light: '#1E294A',
  secondary_color: '#94A3B8',
  secondary_hover: '#CBD5E1',
  secondary_light: '#2A303E',
  tertiary_color: '#38BDF8',
  tertiary_hover: '#0284C7',
  tertiary_light: '#162C3D',
  background_color: '#1E222B',
  surface_color: '#232833',
  text_primary: '#E6E9F0',
  text_secondary: '#A6B0C3',
  success_color: '#34D399',
  warning_color: '#FBBF24',
  danger_color: '#F87171',
  border_color: '#2F3646',
  shadow_color: '#14171E',
  button_style: 'rounded',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};

// Theme 3: Windows (Microsoft Fluent 2) — Light mode defaults.
// Accent #0067C0 with white ink (5.67:1); Mica base #F3F3F3, layer
// surfaces near-white. IRON RULE: text readable everywhere — button ink
// shifts by bg (see --win-on-* in windows.css).
export const WINDOWS_LIGHT = {
  theme_key: 'windows',
  name: 'Windows',
  primary_color: '#0067C0',
  primary_hover: '#005A9E',
  primary_light: '#DEECF9',
  secondary_color: '#605E5C',
  secondary_hover: '#44413F',
  secondary_light: '#F3F2F1',
  tertiary_color: '#038387',
  tertiary_hover: '#02686B',
  tertiary_light: '#E0F2F2',
  background_color: '#F3F3F3',
  surface_color: '#FBFBFB',
  text_primary: '#1B1B1B',
  text_secondary: '#605E5C',
  success_color: '#107C10',
  warning_color: '#8A6100',
  danger_color: '#C42B1C',
  border_color: '#E1DFDD',
  shadow_color: '#000000',
  button_style: 'rounded-sm',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};

// Theme 3: Windows (Microsoft Fluent 2) — Dark mode defaults.
// Accent #4CC2FF with BLACK ink (10.47:1) — ink shifts by bg.
export const WINDOWS_DARK = {
  theme_key: 'windows',
  name: 'Windows',
  primary_color: '#4CC2FF',
  primary_hover: '#60CDFF',
  primary_light: '#0A2E4A',
  secondary_color: '#D2D2D2',
  secondary_hover: '#FFFFFF',
  secondary_light: '#333333',
  tertiary_color: '#4FD8E0',
  tertiary_hover: '#7FE3EA',
  tertiary_light: '#0B3236',
  background_color: '#202020',
  surface_color: '#2C2C2C',
  text_primary: '#FFFFFF',
  text_secondary: '#D2D2D2',
  success_color: '#6CCB5F',
  warning_color: '#FFC83D',
  danger_color: '#FF99A4',
  border_color: '#3B3B3B',
  shadow_color: '#000000',
  button_style: 'rounded-sm',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};


// Theme 4: Glass (royal navy glassmorphism) — Light mode defaults.
// Canvas #DCE6FB, white glass, ink #101736; accent family #3D63FF/#5B7CFF/
// #2447D6 with white button ink. IRON RULE: readable text everywhere.
export const GLASS_LIGHT = {
  theme_key: 'glass',
  name: 'Glass',
  primary_color: '#3D63FF',
  primary_hover: '#2447D6',
  primary_light: '#DCE6FB',
  secondary_color: '#2C3763',
  secondary_hover: '#101736',
  secondary_light: '#E4EBFC',
  tertiary_color: '#5B7CFF',
  tertiary_hover: '#3D63FF',
  tertiary_light: '#E4EBFC',
  background_color: '#DCE6FB',
  surface_color: '#FFFFFF',
  text_primary: '#101736',
  text_secondary: '#2C3763',
  success_color: '#0E7A4D',
  warning_color: '#8A5A00',
  danger_color: '#C81E3A',
  border_color: '#B9C8F2',
  shadow_color: '#2447D6',
  button_style: 'modern',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};

// Theme 4: Glass — Dark mode defaults (the reference Glass Dashboard).
// Canvas #050A24/#0A1233, glass rgba(13,20,48,.58), text #F4F6FF/#D6DBEE,
// muted #A7B0C8. White ink on the #3D63FF -> #2447D6 gradient clears AA.
export const GLASS_DARK = {
  theme_key: 'glass',
  name: 'Glass',
  primary_color: '#3D63FF',
  primary_hover: '#2B50E0',
  primary_light: '#16225C',
  secondary_color: '#D6DBEE',
  secondary_hover: '#F4F6FF',
  secondary_light: '#141E47',
  tertiary_color: '#5B7CFF',
  tertiary_hover: '#8FA8FF',
  tertiary_light: '#16225C',
  background_color: '#050A24',
  surface_color: '#0D1430',
  text_primary: '#F4F6FF',
  text_secondary: '#D6DBEE',
  success_color: '#3DD68C',
  warning_color: '#FFC24D',
  danger_color: '#FF8FA3',
  border_color: '#2A3770',
  shadow_color: '#020412',
  button_style: 'modern',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};

export const APOTHECARY_LIGHT = LIGHT_THEME;
export const APOTHECARY_DARK = DARK_THEME;

// Windows owns its colours outright: the Fluent palette always wins over
// any stored brand colour (e.g. a DB primary_color saved under another
// theme must never tint Windows). Non-colour choices are preserved.
const WINDOWS_PALETTE_FIELDS = [
  'primary_color', 'primary_hover', 'primary_light',
  'secondary_color', 'secondary_hover', 'secondary_light',
  'tertiary_color', 'tertiary_hover', 'tertiary_light',
  'background_color', 'surface_color', 'text_primary', 'text_secondary',
  'success_color', 'warning_color', 'danger_color',
  'border_color', 'shadow_color',
];

export function withWindowsPalette(theme, isDark) {
  if (!theme || theme.theme_key !== 'windows') return theme;
  const preset = isDark ? WINDOWS_DARK : WINDOWS_LIGHT;
  const forced = { ...theme, theme_key: 'windows' };
  for (const field of WINDOWS_PALETTE_FIELDS) forced[field] = preset[field];
  return forced;
}

// Glass owns its colours outright too: the selected gem workspace palette
// always wins over any stored brand colour from another theme. Sapphire
// (the default) is the original royal navy palette, kept exact. The
// workspace id resolves explicit arg > theme.glass_workspace > stored
// selection (localStorage karobar_glass_workspace) > sapphire, and is
// preserved on the returned theme object.
export function resolveGlassWorkspaceId(theme, workspaceId) {
  if (isGlassWorkspaceId(workspaceId)) return workspaceId;
  if (isGlassWorkspaceId(theme?.glass_workspace)) return theme.glass_workspace;
  return readStoredGlassWorkspaceId();
}

export function glassPresetFor(workspaceId, isDark) {
  const id = getGlassWorkspace(workspaceId).id;
  if (id === 'sapphire') {
    return { ...(isDark ? GLASS_DARK : GLASS_LIGHT), glass_workspace: 'sapphire' };
  }
  return buildGlassWorkspacePreset(id, isDark, isDark ? GLASS_DARK : GLASS_LIGHT);
}

export function withGlassPalette(theme, isDark, workspaceId) {
  if (!theme || theme.theme_key !== 'glass') return theme;
  const id = resolveGlassWorkspaceId(theme, workspaceId);
  const preset = glassPresetFor(id, isDark);
  const forced = { ...theme, theme_key: 'glass', glass_workspace: id };
  for (const field of WINDOWS_PALETTE_FIELDS) forced[field] = preset[field];
  return forced;
}

// Apply whichever locked palette (Windows / Glass) the theme carries.
export function withThemePalette(theme, isDark, workspaceId) {
  return withGlassPalette(withWindowsPalette(theme, isDark), isDark, workspaceId);
}

export function getThemePresetDefaults(themeKey, isDark, workspaceId) {
  if (themeKey === 'windows') {
    return isDark ? WINDOWS_DARK : WINDOWS_LIGHT;
  }
  if (themeKey === 'glass') {
    return glassPresetFor(resolveGlassWorkspaceId(null, workspaceId), isDark);
  }
  if (themeKey === 'neumorphism') {
    return isDark ? NEUMORPHISM_DARK : NEUMORPHISM_LIGHT;
  }
  return isDark ? DARK_THEME : LIGHT_THEME;
}

// Standalone workspace switch (outside React): persist the selection and,
// when Glass is the active theme, repaint the --gws-* variables at once.
// The provider's setGlassWorkspace is the primary path — it also updates
// theme state so components reading theme colours follow.
export function applyGlassWorkspace(id, isDark) {
  const workspace = getGlassWorkspace(id);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(GLASS_WORKSPACE_STORAGE_KEY, workspace.id);
    }
  } catch { /* ignore */ }
  if (typeof document !== 'undefined' &&
      document.documentElement.getAttribute('data-theme') === 'glass') {
    const dark = typeof isDark === 'boolean'
      ? isDark
      : document.documentElement.classList.contains('dark');
    applyGlassWorkspaceVariables(document.documentElement, workspace.id, dark);
  }
  return workspace;
}

const DEFAULT_THEME = LIGHT_THEME;
const CURTAIN_DURATION_MS = 2800;

// True when Windows should render its lite variant (solid surfaces, no
// Acrylic blur): under 4 GB RAM, or no backdrop-filter support.
export function isWindowsLite() {
  if (typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory < 4) {
    return true;
  }
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
    return !(
      CSS.supports('backdrop-filter', 'blur(1px)') ||
      CSS.supports('-webkit-backdrop-filter', 'blur(1px)')
    );
  }
  return false;
}

function applyThemeCssVariables(targetTheme, darkFlag) {
  const root = document.documentElement;
  const isDark = typeof darkFlag === 'boolean' ? darkFlag : root.classList.contains('dark');
  if (typeof darkFlag === 'boolean') {
    root.classList.toggle('dark', darkFlag);
  }
  const themeKey = targetTheme.theme_key || 'apothecary-slate';
  targetTheme = withThemePalette({ ...targetTheme, theme_key: themeKey }, isDark);
  loadThemeCss(themeKey);
  root.setAttribute('data-theme', themeKey);
  // Windows lite mode: Acrylic blur is expensive on low-memory devices
  // and pointless where backdrop-filter is unsupported — flag it on <html>
  // (data-win-lite) so windows.css can swap blur for opaque surfaces.
  if (themeKey === 'windows' && isWindowsLite()) {
    root.dataset.winLite = 'true';
  } else {
    delete root.dataset.winLite;
  }
  // Glass lite mode: same low-memory / no-backdrop-filter guard — flag it
  // on <html> (data-glass-lite) so glass.css swaps blur for solid surfaces.
  if (themeKey === 'glass' && isWindowsLite()) {
    root.dataset.glassLite = 'true';
  } else {
    delete root.dataset.glassLite;
  }
  // Gem workspace: paint data-glass-workspace + inline --gws-* variables
  // (glass.css consumes them with Sapphire fallbacks); clear both when
  // another theme is active so nothing leaks across themes.
  const glassWorkspaceId = themeKey === 'glass'
    ? resolveGlassWorkspaceId(targetTheme)
    : null;
  const glassTokens = glassWorkspaceId
    ? glassWorkspaceTokens(glassWorkspaceId, isDark)
    : null;
  if (glassWorkspaceId) {
    applyGlassWorkspaceVariables(root, glassWorkspaceId, isDark);
  } else {
    clearGlassWorkspaceVariables(root);
  }
  const primaryFallback =
    themeKey === 'windows'
      ? (isDark ? '#4CC2FF' : '#0067C0')
      : themeKey === 'glass'
        ? (glassTokens?.accentBase || '#3D63FF')
        : themeKey === 'neumorphism'
          ? '#2D4CC8'
          : '#0F766E';
  const brand = deriveBrandVariants(targetTheme.primary_color || primaryFallback, isDark);

  // Legacy-compatible CSS variables
  root.style.setProperty('--color-primary', brand.base);
  root.style.setProperty('--color-primary-hover', brand.hover);
  root.style.setProperty('--color-primary-light', brand.soft);
  root.style.setProperty('--color-secondary', targetTheme.secondary_color);
  root.style.setProperty('--color-secondary-hover', targetTheme.secondary_hover);
  root.style.setProperty('--color-secondary-light', targetTheme.secondary_light);
  root.style.setProperty('--color-tertiary', targetTheme.tertiary_color);
  root.style.setProperty('--color-tertiary-hover', targetTheme.tertiary_hover);
  root.style.setProperty('--color-tertiary-light', targetTheme.tertiary_light);
  root.style.setProperty('--color-background', targetTheme.background_color);
  root.style.setProperty('--color-surface', targetTheme.surface_color);
  root.style.setProperty('--color-text-primary', targetTheme.text_primary);
  root.style.setProperty('--color-text-secondary', targetTheme.text_secondary);
  root.style.setProperty('--color-success', targetTheme.success_color);
  root.style.setProperty('--color-warning', targetTheme.warning_color);
  root.style.setProperty('--color-danger', targetTheme.danger_color);
  root.style.setProperty('--color-border', targetTheme.border_color);
  root.style.setProperty('--color-shadow', targetTheme.shadow_color);

  // Canonical Theme 1 tokens (docs/design.md Section 36)
  root.style.setProperty('--color-brand-primary', brand.base);
  root.style.setProperty('--color-brand-primary-hover', brand.hover);
  root.style.setProperty('--color-brand-primary-active', brand.active);
  root.style.setProperty('--color-brand-primary-soft', brand.soft);
  root.style.setProperty('--color-brand-primary-ink', brand.surfaceInk);
  root.style.setProperty('--color-surface-selected', brand.soft);
  root.style.setProperty('--color-text-link', brand.surfaceInk);
  root.style.setProperty('--color-border-focus', brand.surfaceInk);
  root.style.setProperty('--color-border-selected', brand.borderSelected);
  root.style.setProperty('--btn-primary-bg', brand.base);
  root.style.setProperty('--btn-primary-hover', brand.hover);
  root.style.setProperty('--btn-primary-active', brand.active);
  root.style.setProperty('--btn-primary-ink', brand.ink);
  // Saturated-fill ink pair: ALWAYS (re)set the on-*/button-text inks from
  // this theme's own colours. Windows dark / Glass set black/white inline
  // below; without this, switching to Apothecary/Neumorphism kept the stale
  // black ink on saturated blue/teal fills (Malik photo, 2026-12-17).
  root.style.setProperty('--color-button-text', brand.ink);
  root.style.setProperty('--color-on-primary', brand.ink);
  root.style.setProperty('--color-on-accent', brand.ink);
  root.style.setProperty('--color-on-secondary', getButtonTextColor(targetTheme.secondary_color));
  root.style.setProperty('--color-on-tertiary', getButtonTextColor(targetTheme.tertiary_color));
  root.style.setProperty('--color-on-success', getButtonTextColor(targetTheme.success_color));
  root.style.setProperty('--color-on-warning', getButtonTextColor(targetTheme.warning_color));
  root.style.setProperty('--color-on-error', getButtonTextColor(targetTheme.danger_color));
  root.style.setProperty('--color-on-info', getButtonTextColor(targetTheme.tertiary_color));
  if (themeKey === 'windows') {
    // Malik's button-text rule: ink shifts by bg — accent #0067C0 ->
    // white ink (light); accent #4CC2FF -> black ink (dark). Inline vars
    // match the --win-on-* tokens in windows.css exactly.
    root.style.setProperty('--btn-primary-bg', isDark ? '#4CC2FF' : '#0067C0');
    root.style.setProperty('--btn-primary-hover', isDark ? '#60CDFF' : '#005A9E');
    root.style.setProperty('--btn-primary-active', isDark ? '#0091F8' : '#004E8C');
    root.style.setProperty('--btn-primary-ink', isDark ? '#000000' : '#FFFFFF');
    root.style.setProperty('--color-on-primary', isDark ? '#000000' : '#FFFFFF');
    root.style.setProperty('--color-on-accent', isDark ? '#000000' : '#FFFFFF');
    root.style.setProperty('--color-on-success', isDark ? '#000000' : '#FFFFFF');
    root.style.setProperty('--color-on-warning', isDark ? '#000000' : '#FFFFFF');
    root.style.setProperty('--color-on-error', isDark ? '#000000' : '#FFFFFF');
    root.style.setProperty('--color-on-info', isDark ? '#000000' : '#FFFFFF');
    root.style.setProperty('--color-button-text', isDark ? '#000000' : '#FFFFFF');
    // Readable-text iron rule: inline text vars must not be weaker than CSS.
    root.style.setProperty('--color-text-tertiary', isDark ? '#D2D2D2' : '#605E5C');
    root.style.setProperty('--color-text-muted', isDark ? '#D2D2D2' : '#605E5C');
    root.style.setProperty('--color-text-placeholder', isDark ? '#D2D2D2' : '#605E5C');
    root.style.setProperty('--color-text-disabled', isDark ? '#D2D2D2' : '#605E5C');
    root.style.setProperty('--color-brand-primary-ink', isDark ? '#4CC2FF' : '#005A9E');
    root.style.setProperty('--color-text-link', isDark ? '#4CC2FF' : '#005A9E');
  }
  if (themeKey === 'glass' && glassTokens) {
    // Gem gradient primary with white ink (AA on both stops); inline
    // text vars must not be weaker than glass.css (iron rule).
    root.style.setProperty('--btn-primary-bg', glassTokens.accentBase);
    root.style.setProperty('--btn-primary-hover', glassTokens.accentDeep);
    root.style.setProperty('--btn-primary-active', glassTokens.accentDeep);
    root.style.setProperty('--btn-primary-ink', '#FFFFFF');
    root.style.setProperty('--color-on-primary', '#FFFFFF');
    root.style.setProperty('--color-on-accent', '#FFFFFF');
    root.style.setProperty('--color-on-success', isDark ? '#04150B' : '#FFFFFF');
    root.style.setProperty('--color-on-warning', isDark ? '#1A1000' : '#FFFFFF');
    root.style.setProperty('--color-on-error', '#FFFFFF');
    root.style.setProperty('--color-on-info', '#FFFFFF');
    root.style.setProperty('--color-button-text', '#FFFFFF');
    root.style.setProperty('--color-text-tertiary', glassTokens.muted);
    root.style.setProperty('--color-text-muted', glassTokens.muted);
    root.style.setProperty('--color-text-placeholder', glassTokens.faint);
    root.style.setProperty('--color-text-disabled', glassTokens.faint);
    root.style.setProperty('--color-brand-primary-ink', glassTokens.link);
    root.style.setProperty('--color-text-link', glassTokens.link);
    root.style.setProperty('--btn-radius', '12px');
  }
  root.style.setProperty('--input-focus-ring', brand.focusRing);
  root.style.setProperty('--btn-radius',
    themeKey === 'glass' ? '12px' : (RADIUS_MAP[targetTheme.button_style] || '6px'));
}

const THEME_CACHE_KEY = 'karobar_active_theme_v1';

// Perf Batch 5: start fetching the cached theme's stylesheet chunk as
// soon as this module loads (parallel with first render) so a
// glass/windows/neumorphism shop doesn't flash the base theme.
try {
  const cachedTheme = JSON.parse(localStorage.getItem(THEME_CACHE_KEY) || 'null');
  if (cachedTheme?.theme_key) loadThemeCss(cachedTheme.theme_key);
} catch { /* no cache yet — applyThemeCssVariables loads it */ }

// Every cache write carries the gem workspace (and glass_nav) alongside
// the theme fields, so a reload restores the exact selection. Both are
// per-device preferences: cached locally, never sent to the server.
function writeThemeCache(themeObj) {
  try {
    localStorage.setItem(THEME_CACHE_KEY, JSON.stringify({
      theme_key: themeObj.theme_key,
      name: themeObj.name,
      primary_color: themeObj.primary_color,
      primary_hover: themeObj.primary_hover,
      secondary_color: themeObj.secondary_color,
      secondary_hover: themeObj.secondary_hover,
      tertiary_color: themeObj.tertiary_color,
      tertiary_hover: themeObj.tertiary_hover,
      button_style: themeObj.button_style,
      sidebar_template: themeObj.sidebar_template,
      topbar_template: themeObj.topbar_template,
      glass_workspace: resolveGlassWorkspaceId(themeObj),
      ...(themeObj.glass_nav !== undefined ? { glass_nav: themeObj.glass_nav } : {}),
    }));
  } catch {
    /* ignore */
  }
}

export function ThemeProvider({ children }) {
  const [theme, setTheme] = useState(() => {
    if (typeof window !== 'undefined') {
      try {
        const cached = localStorage.getItem(THEME_CACHE_KEY);
        if (cached) {
          const parsed = JSON.parse(cached);
          const isDarkSaved = localStorage.getItem('theme_mode') === 'dark';
          const workspaceId = resolveGlassWorkspaceId(parsed);
          const base = getThemePresetDefaults(parsed.theme_key || 'apothecary-slate', isDarkSaved, workspaceId);
          return withThemePalette({ ...base, ...parsed, glass_workspace: workspaceId }, isDarkSaved, workspaceId);
        }
      } catch {
        /* ignore */
      }
      if (localStorage.getItem('theme_mode') === 'dark') {
        return { ...DARK_THEME, glass_workspace: readStoredGlassWorkspaceId() };
      }
    }
    return { ...DEFAULT_THEME, glass_workspace: readStoredGlassWorkspaceId() };
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [isDark, setIsDark] = useState(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('theme_mode') === 'dark';
    }
    return false;
  });
  const [glassWorkspace, setGlassWorkspaceState] = useState(() =>
    readStoredGlassWorkspaceId()
  );
  const [curtainTransition, setCurtainTransition] = useState(null);
  const transitionTimersRef = useRef([]);

  const clearTransitionTimers = useCallback(() => {
    transitionTimersRef.current.forEach((id) => clearTimeout(id));
    transitionTimersRef.current = [];
  }, []);

  useEffect(() => {
    return () => clearTransitionTimers();
  }, [clearTransitionTimers]);

  // Check if current theme is dark
  const checkIsDark = useCallback((currentTheme) => {
    const bg = currentTheme.background_color || '';
    // Check for dark background colors (starts with #1, #0, or dark slates)
    return bg.startsWith('#1') || bg.startsWith('#0') || 
           bg.includes('slate-800') || bg.includes('slate-900') ||
           bg.includes('gray-800') || bg.includes('gray-900');
  }, []);

  // Toggle between light and dark mode with the Mascot & Curtain Cord choreography
  const toggleTheme = useCallback((triggerElement = null) => {
    if (curtainTransition?.active) {
      return theme;
    }

    clearTransitionTimers();

    const newIsDark = !isDark;
    const direction = newIsDark ? 'to-dark' : 'to-light';
    const themeKey = theme.theme_key || 'apothecary-slate';
    const workspaceId = resolveGlassWorkspaceId(theme, glassWorkspace);
    const basePreset = getThemePresetDefaults(themeKey, newIsDark, workspaceId);
    const newTheme = withThemePalette({
      ...basePreset,
      theme_key: themeKey,
      glass_workspace: workspaceId,
      ...(theme.glass_nav !== undefined ? { glass_nav: theme.glass_nav } : {}),
      primary_color: theme.primary_color || basePreset.primary_color,
      primary_hover: theme.primary_hover || basePreset.primary_hover,
      secondary_color: theme.secondary_color || basePreset.secondary_color,
      secondary_hover: theme.secondary_hover || basePreset.secondary_hover,
      tertiary_color: theme.tertiary_color || basePreset.tertiary_color,
      tertiary_hover: theme.tertiary_hover || basePreset.tertiary_hover,
      button_style: theme.button_style || basePreset.button_style,
      sidebar_template: theme.sidebar_template || basePreset.sidebar_template,
      topbar_template: theme.topbar_template || basePreset.topbar_template,
    }, newIsDark, workspaceId);

    const btnEl =
      (triggerElement instanceof Element ? triggerElement : null) ||
      (typeof document !== 'undefined' ? document.querySelector('[data-theme-toggle-btn]') : null);
    const rect = btnEl ? btnEl.getBoundingClientRect() : null;
    const rawX = rect
      ? rect.left + rect.width / 2
      : typeof window !== 'undefined'
        ? window.innerWidth - 260
        : 900;
    const cordX =
      typeof window !== 'undefined'
        ? Math.min(Math.max(rawX, 140), window.innerWidth - 120)
        : rawX;

    const commitThemeDomAndState = () => {
      setIsDark(newIsDark);
      setTheme(newTheme);
      applyThemeCssVariables(newTheme, newIsDark);
      localStorage.setItem('theme_mode', newIsDark ? 'dark' : 'light');
      writeThemeCache(newTheme);
      window.dispatchEvent(
        new CustomEvent('themeChanged', { detail: { theme: newTheme, isDark: newIsDark } })
      );
    };

    const transitionId = Date.now();
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

    if (prefersReducedMotion) {
      commitThemeDomAndState();
      btnEl?.focus?.({ preventScroll: true });
      return newTheme;
    }

    if (typeof document !== 'undefined' && typeof document.startViewTransition === 'function') {
      const root = document.documentElement;
      root.dataset.curtainTransition = direction;

      const updateCallback = () => {
        flushSync(() => {
          commitThemeDomAndState();
          setCurtainTransition({
            active: true,
            direction,
            cordX,
            fallback: false,
            id: transitionId,
          });
        });
      };

      let vt;
      try {
        vt = document.startViewTransition({
          update: updateCallback,
          types: [direction],
        });
      } catch {
        vt = document.startViewTransition(updateCallback);
      }

      const cleanup = () => {
        delete root.dataset.curtainTransition;
        setCurtainTransition((prev) => (prev?.id === transitionId ? null : prev));
        // Route focus back to the toggle control after view transition finishes
        btnEl?.focus?.({ preventScroll: true });
      };

      if (vt && vt.finished) {
        vt.finished.finally(cleanup);
      }
      const safetyTimer = setTimeout(cleanup, CURTAIN_DURATION_MS + 120);
      transitionTimersRef.current.push(safetyTimer);
    } else {
      // Progressive enhancement fallback when View Transitions API is unavailable
      setCurtainTransition({
        active: true,
        direction,
        cordX,
        fallback: true,
        id: transitionId,
      });

      const midTimer = setTimeout(() => {
        commitThemeDomAndState();
      }, Math.round(CURTAIN_DURATION_MS * 0.52));

      const endTimer = setTimeout(() => {
        setCurtainTransition(null);
        btnEl?.focus?.({ preventScroll: true });
      }, CURTAIN_DURATION_MS);

      transitionTimersRef.current.push(midTimer, endTimer);
    }

    return newTheme;
  }, [isDark, theme, glassWorkspace, curtainTransition, clearTransitionTimers]);

  // Set dark mode directly
  const setDarkMode = useCallback((dark) => {
    if (isDark !== Boolean(dark)) {
      toggleTheme();
    }
  }, [isDark, toggleTheme]);

  // Switch gem workspace: state + localStorage + CSS variables at once
  // (glass.css transitions crossfade the palette). Works before Glass is
  // active too — the selection is stored and applied on switch to Glass.
  const setGlassWorkspace = useCallback((id) => {
    const workspace = getGlassWorkspace(id);
    try {
      localStorage.setItem(GLASS_WORKSPACE_STORAGE_KEY, workspace.id);
    } catch { /* ignore */ }
    setGlassWorkspaceState(workspace.id);
    const nextTheme = withThemePalette(
      { ...theme, glass_workspace: workspace.id }, isDark, workspace.id
    );
    setTheme(nextTheme);
    applyThemeCssVariables(nextTheme, isDark);
    writeThemeCache(nextTheme);
    window.dispatchEvent(
      new CustomEvent('themeChanged', {
        detail: { theme: nextTheme, isDark, glassWorkspace: workspace.id },
      })
    );
    window.dispatchEvent(
      new CustomEvent('glassWorkspaceChanged', {
        detail: { id: workspace.id, workspace: workspace.id },
      })
    );
    return workspace;
  }, [theme, isDark]);

  // Load saved theme mode from localStorage on mount
  useEffect(() => {
    const savedMode = localStorage.getItem('theme_mode');
    const initialDark = savedMode === 'dark';
    setIsDark(initialDark);
    const initialWorkspace = resolveGlassWorkspaceId(theme, glassWorkspace);
    const initialTheme = withThemePalette({
      ...getThemePresetDefaults(theme.theme_key || 'apothecary-slate', initialDark, initialWorkspace),
      ...theme,
      glass_workspace: initialWorkspace,
    }, initialDark, initialWorkspace);
    setTheme(initialTheme);
    applyThemeCssVariables(initialTheme, initialDark);
  }, []);

  // Sync dark class with Tailwind when isDark changes
  useEffect(() => {
    if (isDark) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [isDark]);

function resolveThemeKey(data, fallbackKey = 'apothecary-slate') {
  if (
    data?.theme_key === 'neumorphism' ||
    data?.theme_key === 'windows' ||
    data?.theme_key === 'glass' ||
    data?.theme_key === 'apothecary-slate'
  ) {
    return data.theme_key;
  }
  if (typeof data?.name === 'string' && data.name.toLowerCase().includes('windows')) {
    return 'windows';
  }
  if (typeof data?.name === 'string' && data.name.toLowerCase().includes('glass')) {
    return 'glass';
  }
  if (typeof data?.name === 'string' && data.name.toLowerCase().includes('neumorphism')) {
    return 'neumorphism';
  }
  return fallbackKey;
}

// Fetch active theme from server
  const fetchTheme = useCallback(async () => {
    try {
      if (typeof window !== 'undefined' && !localStorage.getItem('token')) {
        return;
      }
      const { data } = await axios.get('/api/theme-settings/active');
      
      if (data) {
        const savedDark = localStorage.getItem('theme_mode') === 'dark';
        let cachedKey = 'apothecary-slate';
        let cachedTheme = null;
        try {
          const cachedRaw = localStorage.getItem(THEME_CACHE_KEY);
          if (cachedRaw) {
            cachedTheme = JSON.parse(cachedRaw);
            cachedKey = cachedTheme?.theme_key || cachedKey;
          }
        } catch { /* ignore */ }
        const themeKey = resolveThemeKey(data, cachedKey);
        // Gem workspace is a per-device preference: the local selection
        // always wins over anything the server returns.
        const workspaceId = resolveGlassWorkspaceId(cachedTheme);
        const modeBase = getThemePresetDefaults(themeKey, savedDark, workspaceId);
        const resolvedTheme = withThemePalette({
          theme_key: themeKey,
          name: data.name || modeBase.name || 'Apothecary Slate',
          primary_color: data.primary_color || modeBase.primary_color,
          primary_hover: data.primary_hover || modeBase.primary_hover,
          primary_light: savedDark ? modeBase.primary_light : (data.primary_light || modeBase.primary_light),
          secondary_color: data.secondary_color || modeBase.secondary_color,
          secondary_hover: data.secondary_hover || modeBase.secondary_hover,
          secondary_light: savedDark ? modeBase.secondary_light : (data.secondary_light || modeBase.secondary_light),
          tertiary_color: data.tertiary_color || modeBase.tertiary_color,
          tertiary_hover: data.tertiary_hover || modeBase.tertiary_hover,
          tertiary_light: savedDark ? modeBase.tertiary_light : (data.tertiary_light || modeBase.tertiary_light),
          background_color: modeBase.background_color,
          surface_color: modeBase.surface_color,
          text_primary: modeBase.text_primary,
          text_secondary: modeBase.text_secondary,
          success_color: data.success_color || modeBase.success_color,
          warning_color: data.warning_color || modeBase.warning_color,
          danger_color: data.danger_color || modeBase.danger_color,
          border_color: modeBase.border_color,
          shadow_color: modeBase.shadow_color,
          button_style: data.button_style || modeBase.button_style,
          sidebar_template: data.sidebar_template || modeBase.sidebar_template,
          topbar_template: data.topbar_template || modeBase.topbar_template,
          glass_workspace: workspaceId,
          ...(cachedTheme?.glass_nav !== undefined
            ? { glass_nav: cachedTheme.glass_nav } : {}),
        }, savedDark, workspaceId);
        setGlassWorkspaceState(workspaceId);
        setTheme(resolvedTheme);
        applyThemeCssVariables(resolvedTheme, savedDark);
        writeThemeCache(resolvedTheme);
      }
    } catch (err) {
      console.error('Failed to fetch theme:', err);
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  // Fetch theme on mount
  useEffect(() => {
    fetchTheme();
    
    // Listen for theme changes from other tabs/windows
    const handleThemeChange = (e) => {
      if (e.detail && e.detail.theme) {
        const workspaceId = resolveGlassWorkspaceId(e.detail.theme, e.detail.glassWorkspace);
        setGlassWorkspaceState(workspaceId);
        setTheme(withThemePalette(
          { ...e.detail.theme, glass_workspace: workspaceId },
          localStorage.getItem('theme_mode') === 'dark',
          workspaceId
        ));
      }
    };
    // Cross-tab workspace switches arrive via the storage event.
    const handleStorage = (e) => {
      if (e.key === GLASS_WORKSPACE_STORAGE_KEY && isGlassWorkspaceId(e.newValue)) {
        setGlassWorkspaceState(e.newValue);
        setTheme((prev) => {
          const next = withThemePalette(
            { ...prev, glass_workspace: e.newValue },
            localStorage.getItem('theme_mode') === 'dark',
            e.newValue
          );
          applyThemeCssVariables(next, localStorage.getItem('theme_mode') === 'dark');
          return next;
        });
      }
    };

    const handleGlassWorkspaceChanged = (e) => {
      const id = e.detail?.id || e.detail?.workspace;
      if (!isGlassWorkspaceId(id)) return;
      setGlassWorkspaceState(id);
      setTheme((prev) => {
        if (prev.glass_workspace === id && prev.theme_key === 'glass') return prev;
        const dark = localStorage.getItem('theme_mode') === 'dark';
        const next = withThemePalette({ ...prev, glass_workspace: id }, dark, id);
        applyThemeCssVariables(next, dark);
        return next;
      });
    };

    window.addEventListener('themeChanged', handleThemeChange);
    window.addEventListener('storage', handleStorage);
    window.addEventListener('glassWorkspaceChanged', handleGlassWorkspaceChanged);
    return () => {
      window.removeEventListener('themeChanged', handleThemeChange);
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('glassWorkspaceChanged', handleGlassWorkspaceChanged);
    };
  }, [fetchTheme]);

  // Apply CSS variables to document
  useEffect(() => {
    const root = document.documentElement;
    const effectiveTheme = withThemePalette(theme, isDark);

    // Primary colors
    root.style.setProperty('--color-primary', effectiveTheme.primary_color);
    root.style.setProperty('--color-primary-hover', effectiveTheme.primary_hover);
    root.style.setProperty('--color-primary-light', effectiveTheme.primary_light);
    
    // Secondary colors
    root.style.setProperty('--color-secondary', effectiveTheme.secondary_color);
    root.style.setProperty('--color-secondary-hover', effectiveTheme.secondary_hover);
    root.style.setProperty('--color-secondary-light', effectiveTheme.secondary_light);
    
    // Tertiary colors
    root.style.setProperty('--color-tertiary', effectiveTheme.tertiary_color);
    root.style.setProperty('--color-tertiary-hover', effectiveTheme.tertiary_hover);
    root.style.setProperty('--color-tertiary-light', effectiveTheme.tertiary_light);
    
    // Background & Surface
    root.style.setProperty('--color-background', effectiveTheme.background_color);
    root.style.setProperty('--color-surface', effectiveTheme.surface_color);
    
    // Text colors
    root.style.setProperty('--color-text-primary', effectiveTheme.text_primary);
    root.style.setProperty('--color-text-secondary', effectiveTheme.text_secondary);
    
    // Status colors
    root.style.setProperty('--color-success', effectiveTheme.success_color);
    root.style.setProperty('--color-warning', effectiveTheme.warning_color);
    root.style.setProperty('--color-danger', effectiveTheme.danger_color);
    
    // UI elements
    root.style.setProperty('--color-border', effectiveTheme.border_color);
    root.style.setProperty('--color-shadow', effectiveTheme.shadow_color);
    
    root.style.setProperty('--btn-radius',
      effectiveTheme.theme_key === 'glass'
        ? '12px'
        : (RADIUS_MAP[effectiveTheme.button_style] || '6px'));

    // Sidebar template
    root.style.setProperty('--sidebar-template', effectiveTheme.sidebar_template || 'classic');
    
    // Topbar template
    root.style.setProperty('--topbar-template', effectiveTheme.topbar_template || 'classic');
    
    // Also set Tailwind-compatible CSS variables for dynamic styling
    root.style.setProperty('--tw-color-primary-500', effectiveTheme.primary_color);
    root.style.setProperty('--tw-color-primary-600', effectiveTheme.primary_hover);
    root.style.setProperty('--tw-color-primary-100', effectiveTheme.primary_light);
    
  }, [theme, isDark]);

  // Button style: <html data-btn-style> + --color-button-text drive the
  // app-wide THEME BUTTON SYSTEM in app.css, so every button in the app follows
  // the style picked in Settings → Theme.
  useEffect(() => {
    const root = document.documentElement;
    loadThemeCss(theme.theme_key || 'apothecary-slate');
    root.setAttribute('data-theme', theme.theme_key || 'apothecary-slate');
    root.setAttribute('data-btn-style', theme.button_style || 'modern');
    root.style.setProperty(
      '--color-button-text',
      // Windows: accent #0067C0 -> white ink; #4CC2FF (dark) -> black ink.
      theme.theme_key === 'windows'
        ? (isDark ? '#000000' : '#FFFFFF')
        : theme.theme_key === 'glass'
          ? '#FFFFFF'
          : getButtonTextColor(withThemePalette(theme, isDark).primary_color || '#0067C0')
    );
  }, [theme, isDark]);

  // Update theme
  const updateTheme = useCallback(async (updates) => {
    try {
      const workspaceId = resolveGlassWorkspaceId({ ...theme, ...updates }, updates?.glass_workspace);
      if (isGlassWorkspaceId(updates?.glass_workspace)) {
        setGlassWorkspaceState(workspaceId);
        try {
          localStorage.setItem(GLASS_WORKSPACE_STORAGE_KEY, workspaceId);
        } catch { /* ignore */ }
      }
      const newTheme = withThemePalette(
        { ...theme, ...updates, glass_workspace: workspaceId }, isDark, workspaceId
      );
      setTheme(newTheme);

      // Apply CSS variables immediately for responsive feel (full apply
      // so gem workspace variables follow too).
      applyThemeCssVariables(newTheme, isDark);

      return newTheme;
    } catch (err) {
      console.error('Failed to update theme locally:', err);
      throw err;
    }
  }, [theme, isDark]);

  // Save theme to server - updates the active theme
  const saveTheme = useCallback(async (themeData) => {
    try {
      // Immediately update local state & cache for instant feedback
      const nextKey = resolveThemeKey(themeData, theme.theme_key || 'apothecary-slate');
      const workspaceId = resolveGlassWorkspaceId(
        { ...theme, ...themeData }, themeData?.glass_workspace
      );
      if (isGlassWorkspaceId(themeData?.glass_workspace)) {
        setGlassWorkspaceState(workspaceId);
        try {
          localStorage.setItem(GLASS_WORKSPACE_STORAGE_KEY, workspaceId);
        } catch { /* ignore */ }
      }
      const glassNav = themeData?.glass_nav !== undefined
        ? themeData.glass_nav : theme.glass_nav;
      const updatedTheme = withThemePalette({
        ...theme,
        ...themeData,
        theme_key: nextKey,
        glass_workspace: workspaceId,
        ...(glassNav !== undefined ? { glass_nav: glassNav } : {}),
      }, isDark, workspaceId);
      setTheme(updatedTheme);
      
      // Apply CSS variables immediately
      const root = document.documentElement;
      root.setAttribute('data-theme', nextKey);
      applyThemeCssVariables(updatedTheme, isDark);
      writeThemeCache(updatedTheme);
      
      // Save to server and use the response directly (no refetch to avoid
      // race conditions). glass_workspace / glass_nav are per-device
      // preferences — strip them from the server payload entirely.
      const {
        glass_workspace: _omitWorkspace,
        glass_nav: _omitNav,
        ...serverThemeData
      } = themeData || {};
      let data;
      try {
        ({ data } = await axios.put('/api/theme-settings/active', { ...serverThemeData, theme_key: nextKey }));
      } catch (firstErr) {
        // Fallback if an older backend rejects theme_key before migration
        const { theme_key: _omit, ...legacyPayload } = serverThemeData;
        ({ data } = await axios.put('/api/theme-settings/active', legacyPayload));
      }
      
      const savedKey = resolveThemeKey(data, nextKey);
      const modeBase = getThemePresetDefaults(savedKey, isDark, workspaceId);
      const merged = withThemePalette({
        ...modeBase,
        ...data,
        theme_key: savedKey,
        glass_workspace: workspaceId,
        ...(glassNav !== undefined ? { glass_nav: glassNav } : {}),
        background_color: modeBase.background_color,
        surface_color: modeBase.surface_color,
        text_primary: modeBase.text_primary,
        text_secondary: modeBase.text_secondary,
        border_color: modeBase.border_color,
        shadow_color: modeBase.shadow_color,
      }, isDark, workspaceId);
      setTheme(merged);
      applyThemeCssVariables(merged, isDark);
      writeThemeCache(merged);
      
      // Apply sidebar & topbar templates and button style
      root.style.setProperty('--sidebar-template', merged.sidebar_template || 'classic');
      root.style.setProperty('--topbar-template', merged.topbar_template || 'classic');
      root.setAttribute('data-btn-style', merged.button_style || 'rounded');
      root.setAttribute('data-theme', merged.theme_key || 'apothecary-slate');
      
      // Dispatch event with merged theme (preserving resolved theme_key)
      window.dispatchEvent(new CustomEvent('themeChanged', {
        detail: { theme: merged, glassWorkspace: workspaceId },
      }));
      
      return merged;
    } catch (err) {
      console.error('Failed to save theme:', err.response || err);
      // Revert to saved theme on error - fetch fresh data
      fetchTheme();
      throw err;
    }
  }, [fetchTheme, theme, isDark]);

  // Activate a specific theme
  const activateTheme = useCallback(async (id) => {
    try {
      const { data: rawData } = await axios.put(`/api/theme-settings/${id}/activate`);
      const workspaceId = resolveGlassWorkspaceId(theme, glassWorkspace);
      const data = withThemePalette(
        {
          ...rawData,
          theme_key: resolveThemeKey(rawData, theme.theme_key || 'apothecary-slate'),
          glass_workspace: workspaceId,
          ...(theme.glass_nav !== undefined ? { glass_nav: theme.glass_nav } : {}),
        },
        isDark,
        workspaceId
      );

      // Immediately update local state for instant feedback
      setTheme(data);
      applyThemeCssVariables(data, isDark);
      writeThemeCache(data);
      
      // Apply CSS variables immediately
      const root = document.documentElement;
      root.style.setProperty('--color-primary', data.primary_color);
      root.style.setProperty('--color-primary-hover', data.primary_hover);
      root.style.setProperty('--color-primary-light', data.primary_light);
      root.style.setProperty('--color-secondary', data.secondary_color);
      root.style.setProperty('--color-secondary-hover', data.secondary_hover);
      root.style.setProperty('--color-secondary-light', data.secondary_light);
      root.style.setProperty('--color-tertiary', data.tertiary_color);
      root.style.setProperty('--color-tertiary-hover', data.tertiary_hover);
      root.style.setProperty('--color-tertiary-light', data.tertiary_light);
      root.style.setProperty('--sidebar-template', data.sidebar_template || 'classic');
      root.style.setProperty('--topbar-template', data.topbar_template || 'classic');
      
      // Apply button style radius
      const activateRadiusMap = {
        'modern':     '0.75rem',
        'rounded':    '0.5rem',
        'rounded-sm': '0.375rem',
        'outlined':   '0.5rem',
        'soft':       '1rem',
        'pill':       '9999px',
      };
      root.style.setProperty('--btn-radius', activateRadiusMap[data.button_style] || '0.75rem');
      
      // Dispatch event for other components
      window.dispatchEvent(new CustomEvent('themeChanged', {
        detail: { theme: data, glassWorkspace: workspaceId },
      }));

      return data;
    } catch (err) {
      console.error('Failed to activate theme:', err);
      throw err;
    }
  }, [isDark, theme, glassWorkspace]);

  const isTransitioning = Boolean(curtainTransition?.active);

  const value = useMemo(
    () => ({
      theme: withThemePalette(theme, isDark, glassWorkspace),
      glassWorkspace,
      glassWorkspaces: GLASS_WORKSPACES,
      setGlassWorkspace,
      loading,
      error,
      fetchTheme,
      updateTheme,
      saveTheme,
      activateTheme,
      toggleTheme,
      setDarkMode,
      isDark,
      isTransitioning,
    }),
    [
      theme,
      glassWorkspace,
      setGlassWorkspace,
      loading,
      error,
      fetchTheme,
      updateTheme,
      saveTheme,
      activateTheme,
      toggleTheme,
      setDarkMode,
      isDark,
      isTransitioning,
    ]
  );

  return (
    <ThemeContext.Provider value={value}>
      {children}
      {curtainTransition ? (
        <Suspense fallback={null}>
          <ThemeCurtainStage transition={curtainTransition} />
        </Suspense>
      ) : null}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
}

// Helper hook for primary color variants
export function usePrimaryColor() {
  const { theme } = useTheme();
  return {
    DEFAULT: theme.primary_color,
    hover: theme.primary_hover,
    light: theme.primary_light,
  };
}

// Helper hook for secondary color variants
export function useSecondaryColor() {
  const { theme } = useTheme();
  return {
    DEFAULT: theme.secondary_color,
    hover: theme.secondary_hover,
    light: theme.secondary_light,
  };
}

// Helper hook for tertiary color variants
export function useTertiaryColor() {
  const { theme } = useTheme();
  return {
    DEFAULT: theme.tertiary_color,
    hover: theme.tertiary_hover,
    light: theme.tertiary_light,
  };
}

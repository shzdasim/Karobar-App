import { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import axios from 'axios';

// Graphite Signal — Karobar's ONE theme (Malik, 2026-12-24).
// Light + dark are values of the same token set in app.css.
// Old stored themes (apothecary-slate / neumorphism / windows / glass)
// migrate safely: only the light/dark choice is honoured, colours always
// come from the Graphite presets below.

export const GRAPHITE_LIGHT = {
  theme_key: 'graphite-signal',
  name: 'Graphite Signal',
  primary_color: '#0E7490',
  primary_hover: '#0B5F75',
  primary_light: '#E0F0F5',
  secondary_color: '#37434B',
  secondary_hover: '#262E34',
  secondary_light: '#E8EDEF',
  tertiary_color: '#0E7490',
  tertiary_hover: '#0B5F75',
  tertiary_light: '#E0F0F5',
  background_color: '#EEF1F3',
  surface_color: '#FFFFFF',
  text_primary: '#161D21',
  text_secondary: '#4B585F',
  success_color: '#067647',
  warning_color: '#B54708',
  danger_color: '#B42318',
  border_color: '#AEBBC1',
  shadow_color: '#0A141E',
  button_style: 'rounded',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};

export const GRAPHITE_DARK = {
  theme_key: 'graphite-signal',
  name: 'Graphite Signal',
  primary_color: '#12809F',
  primary_hover: '#0E7490',
  primary_light: '#0E3A4A',
  secondary_color: '#A7B6BE',
  secondary_hover: '#E9EFF2',
  secondary_light: '#1E272E',
  tertiary_color: '#2BB3D6',
  tertiary_hover: '#12809F',
  tertiary_light: '#0E3A4A',
  background_color: '#0E1316',
  surface_color: '#171E23',
  text_primary: '#E9EFF2',
  text_secondary: '#A7B6BE',
  success_color: '#6FD598',
  warning_color: '#F5B26B',
  danger_color: '#F28B82',
  border_color: '#42525C',
  shadow_color: '#000000',
  button_style: 'rounded',
  sidebar_template: 'classic',
  topbar_template: 'classic',
};

export function getThemePresetDefaults(_themeKey, isDark) {
  return isDark ? GRAPHITE_DARK : GRAPHITE_LIGHT;
}

const ThemeContext = createContext(null);
const THEME_CACHE_KEY = 'karobar_active_theme_v1';
const MODE_KEY = 'theme_mode';

function readStoredMode() {
  try {
    const saved = localStorage.getItem(MODE_KEY);
    if (saved === 'dark' || saved === 'light' || saved === 'system') return saved;
  } catch { /* ignore */ }
  return 'system';
}

function systemPrefersDark() {
  return typeof window !== 'undefined'
    && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
}

function resolveDark(mode) {
  return mode === 'dark' || (mode === 'system' && systemPrefersDark());
}

function applyGraphite(isDark) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const t = isDark ? GRAPHITE_DARK : GRAPHITE_LIGHT;
  root.classList.toggle('dark', isDark);
  root.setAttribute('data-theme', 'graphite-signal');
  root.setAttribute('data-btn-style', 'rounded');
  delete root.dataset.winLite;
  delete root.dataset.glassLite;
  delete root.dataset.glassWorkspace;
  delete root.dataset.glassBottomDock;
  const vars = {
    '--color-primary': t.primary_color,
    '--color-primary-hover': t.primary_hover,
    '--color-primary-light': t.primary_light,
    '--color-secondary': t.secondary_color,
    '--color-secondary-hover': t.secondary_hover,
    '--color-secondary-light': t.secondary_light,
    '--color-tertiary': t.tertiary_color,
    '--color-tertiary-hover': t.tertiary_hover,
    '--color-tertiary-light': t.tertiary_light,
    '--color-background': t.background_color,
    '--color-surface': t.surface_color,
    '--color-text-primary': t.text_primary,
    '--color-text-secondary': t.text_secondary,
    '--color-success': t.success_color,
    '--color-warning': t.warning_color,
    '--color-danger': t.danger_color,
    '--color-border': t.border_color,
    '--color-shadow': t.shadow_color,
    '--color-brand-primary': t.primary_color,
    '--color-brand-primary-hover': t.primary_hover,
    '--color-brand-primary-soft': t.primary_light,
    '--color-brand-primary-ink': isDark ? '#8FD4EA' : '#0B556E',
    '--color-surface-selected': t.primary_light,
    '--color-text-link': isDark ? '#8FD4EA' : '#0B556E',
    '--color-border-focus': isDark ? '#2BB3D6' : '#0E7490',
    '--color-border-selected': isDark ? '#2BB3D6' : '#0E7490',
    '--btn-primary-bg': t.primary_color,
    '--btn-primary-hover': t.primary_hover,
    '--btn-primary-active': isDark ? '#0B5F75' : '#094E61',
    '--btn-primary-ink': '#FFFFFF',
    '--color-button-text': '#FFFFFF',
    '--color-on-primary': '#FFFFFF',
    '--color-on-secondary': '#FFFFFF',
    '--color-on-tertiary': '#FFFFFF',
    '--color-on-success': '#FFFFFF',
    '--color-on-warning': '#FFFFFF',
    '--color-on-error': '#FFFFFF',
    '--color-on-accent': '#FFFFFF',
    '--btn-radius': '5px',
    '--sidebar-template': 'classic',
    '--topbar-template': 'classic',
  };
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  const brand = { ink: '#FFFFFF' };
  root.style.setProperty('--color-button-text', brand.ink);
  root.style.setProperty('--color-on-primary', brand.ink);
  root.style.setProperty('--color-on-secondary', brand.ink);
  root.style.setProperty('--color-on-tertiary', brand.ink);
  root.style.setProperty('--color-on-success', brand.ink);
  root.style.setProperty('--color-on-warning', brand.ink);
  root.style.setProperty('--color-on-error', brand.ink);
}

function writeCache(isDark) {
  try {
    const t = isDark ? GRAPHITE_DARK : GRAPHITE_LIGHT;
    localStorage.setItem(THEME_CACHE_KEY, JSON.stringify({
      theme_key: 'graphite-signal', name: t.name,
      primary_color: t.primary_color, primary_hover: t.primary_hover,
      secondary_color: t.secondary_color, secondary_hover: t.secondary_hover,
      tertiary_color: t.tertiary_color, tertiary_hover: t.tertiary_hover,
      button_style: 'rounded', sidebar_template: 'classic', topbar_template: 'classic',
    }));
    // Drop per-device glass preferences from the old themes.
    localStorage.removeItem('karobar_glass_workspace');
    localStorage.removeItem('karobar_glass_nav');
  } catch { /* ignore */ }
}

export function ThemeProvider({ children }) {
  const [mode, setModeState] = useState(readStoredMode);
  const [isDark, setIsDark] = useState(() => resolveDark(readStoredMode()));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const theme = isDark ? GRAPHITE_DARK : GRAPHITE_LIGHT;

  const commit = useCallback((nextMode) => {
    const dark = resolveDark(nextMode);
    setModeState(nextMode);
    setIsDark(dark);
    try { localStorage.setItem(MODE_KEY, nextMode); } catch { /* ignore */ }
    applyGraphite(dark);
    writeCache(dark);
    window.dispatchEvent(new CustomEvent('themeChanged', {
      detail: { theme: dark ? GRAPHITE_DARK : GRAPHITE_LIGHT, isDark: dark, mode: nextMode },
    }));
    return dark ? GRAPHITE_DARK : GRAPHITE_LIGHT;
  }, []);

  const setMode = useCallback((nextMode) => {
    if (nextMode !== 'light' && nextMode !== 'dark' && nextMode !== 'system') return theme;
    return commit(nextMode);
  }, [commit, theme]);

  const toggleTheme = useCallback((triggerElement = null) => {
    const next = commit(isDark ? 'light' : 'dark');
    const btnEl = triggerElement instanceof Element
      ? triggerElement
      : document.querySelector('[data-theme-toggle-btn]');
    btnEl?.focus?.({ preventScroll: true });
    return next;
  }, [commit, isDark]);

  const setDarkMode = useCallback((dark) => {
    if (isDark !== Boolean(dark)) commit(dark ? 'dark' : 'light');
  }, [commit, isDark]);

  // Old theme APIs kept so existing callers never break; every path
  // resolves to Graphite Signal regardless of stored/legacy values.
  const fetchTheme = useCallback(async () => {
    try {
      if (typeof window !== 'undefined' && localStorage.getItem('token')) {
        await axios.get('/api/theme-settings/active');
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
      // Respect the manual choice: re-sync state + DOM from the
      // stored mode, never from the server/system.
      const storedMode = readStoredMode();
      const dark = resolveDark(storedMode);
      setModeState(storedMode);
      setIsDark(dark);
      applyGraphite(dark);
    }
  }, []);

  const updateTheme = useCallback(async () => theme, [theme]);

  const saveTheme = useCallback(async () => {
    applyGraphite(isDark);
    writeCache(isDark);
    try {
      await axios.put('/api/theme-settings/active', { ...theme });
    } catch {
      // Server may still hold a legacy theme row; local Graphite stands.
    }
    return theme;
  }, [isDark, theme]);

  const activateTheme = useCallback(async () => theme, [theme]);

  useEffect(() => { applyGraphite(isDark); writeCache(isDark); }, [isDark]);
  useEffect(() => { fetchTheme(); }, [fetchTheme]);

  useEffect(() => {
    if (mode !== 'system' || typeof window === 'undefined') return undefined;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      // Manual light/dark wins over the computer setting.
      if (readStoredMode() !== 'system') return;
      const dark = mq.matches; setIsDark(dark); applyGraphite(dark);
    };
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [mode]);

  useEffect(() => {
    const onThemeChanged = (e) => {
      const dark = typeof e.detail?.isDark === 'boolean'
        ? e.detail.isDark
        : resolveDark(readStoredMode());
      setModeState(readStoredMode());
      setIsDark(dark);
      applyGraphite(dark);
    };
    window.addEventListener('themeChanged', onThemeChanged);
    return () => window.removeEventListener('themeChanged', onThemeChanged);
  }, []);

  const value = useMemo(() => ({
    theme, mode, setMode, isDark, buttonStyle: 'rounded', loading, error, isTransitioning: false,
    fetchTheme, updateTheme, saveTheme, activateTheme, toggleTheme, setDarkMode,
  }), [theme, mode, setMode, isDark, loading, error, fetchTheme, updateTheme, saveTheme, activateTheme, toggleTheme, setDarkMode]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('useTheme must be used within a ThemeProvider');
  return context;
}

export function usePrimaryColor() {
  const { theme } = useTheme();
  return { DEFAULT: theme.primary_color, hover: theme.primary_hover, light: theme.primary_light };
}

export function useSecondaryColor() {
  const { theme } = useTheme();
  return { DEFAULT: theme.secondary_color, hover: theme.secondary_hover, light: theme.secondary_light };
}

export function useTertiaryColor() {
  const { theme } = useTheme();
  return { DEFAULT: theme.tertiary_color, hover: theme.tertiary_hover, light: theme.tertiary_light };
}

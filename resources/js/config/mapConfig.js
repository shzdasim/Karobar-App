// Centralized MapLibre + OpenFreeMap configuration.
// Provider URLs are never hardcoded in page components.
// OpenFreeMap provides vector tiles & styles only (no geocoding, routing, or GPS storage).
import { setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';

let workerInitialized = false;

export function ensureMapLibreWorker() {
  if (workerInitialized) return workerUrl;
  setWorkerUrl(workerUrl);
  workerInitialized = true;
  return workerUrl;
}

ensureMapLibreWorker();

export const MAP_STYLES = {
  liberty: {
    key: 'liberty',
    label: 'OpenFreeMap Liberty (Default)',
    url: 'https://tiles.openfreemap.org/styles/liberty',
    theme: 'light',
  },
  positron: {
    key: 'positron',
    label: 'OpenFreeMap Positron (Light)',
    url: 'https://tiles.openfreemap.org/styles/positron',
    theme: 'light',
  },
  dark: {
    key: 'dark',
    label: 'OpenFreeMap Dark',
    url: 'https://tiles.openfreemap.org/styles/dark',
    theme: 'dark',
  },
};

export const DEFAULT_MAP_CONFIG = {
  providerName: 'OpenFreeMap',
  defaultStyleKey: 'liberty',
  styleUrl: MAP_STYLES.liberty.url,
  attribution: '© OpenFreeMap · © OpenStreetMap contributors',
  defaultCenter: [74.3587, 31.5204], // [lng, lat]
  defaultZoom: 12,
  minZoom: 2,
  maxZoom: 19,
};

export function resolveMapStyleUrl(settings, isDark = false) {
  if (settings && settings.map_style_url) {
    // If the user explicitly selected Liberty (default) and app is in dark mode,
    // allow dark mode to switch cleanly when styleKey === 'auto' or keep configured style.
    if (settings.map_style_key === 'dark' || (isDark && settings.map_style_key === 'auto')) {
      return MAP_STYLES.dark.url;
    }
    return settings.map_style_url;
  }
  return isDark ? MAP_STYLES.dark.url : MAP_STYLES.liberty.url;
}

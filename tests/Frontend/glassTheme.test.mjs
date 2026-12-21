// Glass (Theme 4, royal navy glassmorphism) wiring — presets, picker,
// server allowlist, CSS scoping, reference tokens, animations, and the
// readable-text iron rule (every text token clears WCAG AA 4.5:1).
// Source-level tests in the existing tests/Frontend pattern.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const themeContext = read('resources/js/context/ThemeContext.jsx');
const themeSetting = read('resources/js/components/settings/ThemeSetting.jsx');
const settingsRoute = read('server/src/routes/settings.js');
const appCss = read('resources/css/app.css');
const glassCss = read('resources/css/themes/glass.css');
const dashboard = read('resources/js/pages/Dashboard.jsx');
const glassWorkspacesSource = read('resources/js/utils/glassWorkspaces.js');

function presetFields(source, name) {
  const match = source.match(new RegExp(`export const ${name} = \\{([\\s\\S]*?)\\n\\};`));
  assert.ok(match, `${name} preset is exported from ThemeContext.jsx`);
  const fields = {};
  for (const [, key, value] of match[1].matchAll(/(\w+):\s*'([^']*)'/g)) {
    fields[key] = value;
  }
  return fields;
}

function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
// Effective colour of a translucent glass surface over a backdrop.
function blend(fg, alpha, bg) {
  const f = [1, 3, 5].map((i) => parseInt(fg.slice(i, i + 2), 16));
  const b = [1, 3, 5].map((i) => parseInt(bg.slice(i, i + 2), 16));
  return '#' + f.map((x, i) => Math.round(alpha * x + (1 - alpha) * b[i])
    .toString(16).padStart(2, '0')).join('').toUpperCase();
}

test('GLASS_DARK preset: reference navy, royal accent, readable text', () => {
  const dark = presetFields(themeContext, 'GLASS_DARK');
  assert.equal(dark.theme_key, 'glass');
  assert.equal(dark.name, 'Glass');
  assert.equal(dark.primary_color, '#3D63FF');
  assert.equal(dark.primary_hover, '#2B50E0'); // hover deepens so white ink stays AA
  assert.equal(dark.background_color, '#050A24');
  assert.equal(dark.text_primary, '#F4F6FF');
  assert.equal(dark.text_secondary, '#D6DBEE');
  // Glass surface rgba(13,20,48,.58) over the navy canvas and over the
  // brightest royal glow spot — text tokens clear AA on both.
  for (const backdrop of ['#0A1233', '#1B2E7A']) {
    const surface = blend('#0D1430', 0.58, backdrop);
    for (const fg of [dark.text_primary, dark.text_secondary, '#A7B0C8', '#98A3C4', '#8FA8FF']) {
      assert.ok(contrast(fg, surface) >= 4.5, `${fg} on glass over ${backdrop}`);
    }
  }
  // White ink on both gradient stops (#3D63FF -> #2447D6) clears AA;
  // the light accent #5B7CFF is never placed under white text.
  assert.ok(contrast('#FFFFFF', '#3D63FF') >= 4.5);
  assert.ok(contrast('#FFFFFF', '#2447D6') >= 4.5);
});

test('GLASS_LIGHT preset: pale canvas, white glass, dark ink', () => {
  const light = presetFields(themeContext, 'GLASS_LIGHT');
  assert.equal(light.theme_key, 'glass');
  assert.equal(light.name, 'Glass');
  assert.equal(light.primary_color, '#3D63FF');
  assert.equal(light.primary_hover, '#2447D6');
  assert.equal(light.background_color, '#DCE6FB');
  assert.equal(light.text_primary, '#101736');
  const surface = blend('#FFFFFF', 0.66, '#DCE6FB');
  for (const fg of [light.text_primary, light.text_secondary, '#3F4C80', '#4A5890', '#2447D6']) {
    assert.ok(contrast(fg, surface) >= 4.5, `${fg} on light glass`);
    assert.ok(contrast(fg, light.background_color) >= 4.5, `${fg} on light canvas`);
  }
});

test('getThemePresetDefaults + resolveThemeKey route glass', () => {
  assert.match(
    themeContext,
    /export function getThemePresetDefaults\(themeKey, isDark, workspaceId\)/
  );
  assert.match(
    themeContext,
    /themeKey === 'glass'\) \{\s*return glassPresetFor\(resolveGlassWorkspaceId\(null, workspaceId\), isDark\);/
  );
  // Sapphire preset stays the exact GLASS_LIGHT / GLASS_DARK constants.
  assert.match(themeContext, /\.\.\.\(isDark \? GLASS_DARK : GLASS_LIGHT\), glass_workspace: 'sapphire'/);
  assert.match(themeContext, /data\?\.theme_key === 'glass'/);
  assert.match(themeContext, /includes\('glass'\)/);
  assert.match(themeContext, /export function withGlassPalette/);
  assert.match(themeContext, /root\.dataset\.glassLite = 'true'/);
  assert.match(themeContext, /delete root\.dataset\.glassLite/);
});

test('picker lists Glass with gem-workspace preview', () => {
  assert.match(themeSetting, /handleSelectAppTheme\('glass'\)/);
  assert.match(themeSetting, /Theme 4: Glass/);
  assert.match(themeSetting, /Frosted glass in 10 gem workspaces — Sapphire to Diamond/);
  assert.match(themeSetting, /linear-gradient\(145deg, #3D63FF, #2447D6\)/);
  assert.match(themeSetting, /themeSettings\.theme_key === 'glass'/);
  assert.match(themeSetting, /Switched to Theme 4: Glass/);
});

test('server allows theme_key glass wherever windows is validated', () => {
  const allowlists = settingsRoute.match(
    /\['apothecary-slate', 'neumorphism', 'windows', 'glass'\]/g
  );
  assert.ok(allowlists, 'glass present in a theme_key allowlist');
  assert.equal(allowlists.length, 2);
});

test('theme CSS lazy-loads per active theme (Batch 5), excludes glass from button styles', () => {
  // Theme sheets are no longer bundled into app.css for every startup;
  // utils/themeCss.js lazy-loads only the active theme's sheet.
  assert.equal(appCss.indexOf("@import './themes/windows.css';"), -1);
  assert.equal(appCss.indexOf("@import './themes/glass.css';"), -1);
  assert.equal(appCss.indexOf("@import './themes/neumorphism.css';"), -1);
  const themeCss = read('resources/js/utils/themeCss.js');
  assert.match(themeCss, /glass: \(\) => import\("\.\.\/\.\.\/css\/themes\/glass\.css"\)/);
  assert.match(themeCss, /windows: \(\) => import\("\.\.\/\.\.\/css\/themes\/windows\.css"\)/);
  assert.match(themeCss, /neumorphism: \(\) => import\("\.\.\/\.\.\/css\/themes\/neumorphism\.css"\)/);
  const ctx = read('resources/js/context/ThemeContext.jsx');
  assert.match(ctx, /loadThemeCss\(themeKey\)/);
  const bare = appCss.match(
    /html:not\(\[data-theme="neumorphism"\]\):not\(\[data-theme="windows"\]\)(?!:not\(\[data-theme="glass"\]\))/g
  );
  assert.equal(bare, null, 'every windows exclusion also excludes glass');
});

test('glass.css: reference tokens, glow, frosted surfaces, controls', () => {
  assert.match(glassCss, /html\[data-theme="glass"\]/);
  assert.match(glassCss, /html\.dark\[data-theme="glass"\]/);
  // Canvas + orb glow read workspace vars (Sapphire fallbacks keep the
  // exact reference geometry and colours).
  assert.match(glassCss, /linear-gradient\(160deg, var\(--glass-bg\) 0%, var\(--glass-bg-2\) 100%\)/);
  assert.match(glassCss, /radial-gradient\(1150px 720px at 14% -16%, var\(--gws-orb-1, rgba\(43, 74, 220, 0\.72\)\)/);
  assert.match(glassCss, /radial-gradient\(900px 620px at 60% -22%, var\(--gws-orb-2, rgba\(30, 52, 170, 0\.50\)\)/);
  assert.match(glassCss, /radial-gradient\(820px 620px at 96% 108%, var\(--gws-orb-3,/);
  // Accent family + 145deg gradient, glass surface, overlay, radius, shadow
  assert.match(glassCss, /--glass-accent-base: var\(--gws-accent-base, #3D63FF\);/);
  assert.match(glassCss, /--glass-accent-light: var\(--gws-accent-light, #5B7CFF\);/);
  assert.match(glassCss, /--glass-accent-deep: var\(--gws-accent-deep, #2447D6\);/);
  assert.match(glassCss, /--glass-gradient: var\(--gws-gradient, linear-gradient\(145deg, #3D63FF 0%, #2447D6 100%\)\);/);
  assert.match(glassCss, /--glass-surface: var\(--gws-surface, rgba\(13, 20, 48, 0\.58\)\);/);
  assert.match(glassCss, /--glass-overlay: var\(--gws-overlay, rgba\(11, 17, 42, 0\.97\)\);/);
  assert.match(glassCss, /--glass-blur: blur\(18px\) saturate\(1\.4\);/);
  assert.match(glassCss, /--glass-edge: rgba\(255, 255, 255, 0\.10\);/);
  assert.match(glassCss, /--glass-radius: 18px;/);
  assert.match(glassCss, /--glass-shadow: var\(--gws-shadow, 0 18px 44px rgba\(2, 4, 18, 0\.45\)\);/);
  // Text tokens (faint bumped for AA) + light variant tokens
  assert.match(glassCss, /--glass-text: var\(--gws-text, #F4F6FF\);/);
  assert.match(glassCss, /--glass-text-2: var\(--gws-text-2, #D6DBEE\);/);
  assert.match(glassCss, /--glass-muted: var\(--gws-muted, #A7B0C8\);/);
  assert.match(glassCss, /--glass-bg: var\(--gws-bg, #DCE6FB\);/);
  assert.match(glassCss, /--glass-surface: var\(--gws-surface, rgba\(255, 255, 255, 0\.66\)\);/);
  assert.match(glassCss, /--glass-text: var\(--gws-text, #101736\);/);
  // No hardcoded royal left outside Sapphire var() fallbacks.
  const withoutFallbacks = glassCss.replace(/var\(--gws-[a-z0-9-]+, [^)]*\)/g, 'var(--gws-x)');
  assert.doesNotMatch(withoutFallbacks, /rgba\(61, 99, 255/);
  assert.doesNotMatch(withoutFallbacks, /rgba\(91, 124, 255/);
  assert.doesNotMatch(withoutFallbacks, /rgba\(36, 71, 214/);
  assert.doesNotMatch(withoutFallbacks, /#3D63FF|#2447D6|#5B7CFF/);
  assert.match(glassCss, /color-mix\(in srgb, var\(--glass-accent-base\) \d+%, transparent\)/);
  assert.match(glassCss, /Inter, system-ui/);
  // Sidebar grouped labels, nav radius, toolbar radius, control height/radius
  assert.match(glassCss, /font-size: 10\.5px;/);
  assert.match(glassCss, /letter-spacing: 0\.13em;/);
  assert.match(glassCss, /--glass-radius-nav: 11px;/);
  assert.match(glassCss, /--glass-radius-toolbar: 16px;/);
  assert.match(glassCss, /--glass-radius-control: 12px;/);
  assert.match(glassCss, /min-height: 40px;/);
  assert.match(glassCss, /\[role="switch"\]\[aria-checked="true"\]/);
  assert.match(glassCss, /\[role="tab"\]\[aria-selected="true"\]/);
  // No leakage: every rule prelude scoped to the glass theme
  // (multi-line selector lists included; @media/@keyframes preludes skipped).
  const noComments = glassCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const unscoped = [...noComments.matchAll(/([^{}]+)\{/g)]
    .map((m) => m[1].split(';').pop().trim())
    .filter((prelude) => prelude && !prelude.startsWith('@') &&
      !/^(from|to|\d+%)$/.test(prelude) && !prelude.includes('data-theme="glass"'));
  assert.deepEqual(unscoped, []);
});

test('glass.css animations: page fade, popIn, bars, drawer/toast, reduced motion', () => {
  assert.match(glassCss, /animation: glass-page-in 0\.3s/);
  assert.match(glassCss, /translateY\(6px\)/);
  assert.match(glassCss, /glass-pop-in 0\.16s/);
  assert.match(glassCss, /glass-bar-grow 0\.7s cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
  assert.match(glassCss, /glass-drawer-in 0\.3s/);
  assert.match(glassCss, /glass-toast-in 0\.3s/);
  assert.match(glassCss, /transition: background-color 0\.45s ease, color 0\.45s ease;/);
  // Orb drift, Diamond/Onyx sheen, chart draw, dock expand, tab underline.
  assert.match(glassCss, /animation: glass-orb-drift 22s ease-in-out infinite alternate;/);
  assert.match(glassCss, /@keyframes glass-orb-drift/);
  assert.match(glassCss, /\[data-glass-workspace="diamond"\]/);
  assert.match(glassCss, /\[data-glass-workspace="onyx"\]/);
  assert.match(glassCss, /animation: glass-sheen 7s ease-in-out infinite alternate;/);
  assert.match(glassCss, /\.recharts-line-curve, \.recharts-area-curve/);
  assert.match(glassCss, /animation: glass-chart-draw 1\.1s/);
  assert.match(glassCss, /\.workspace-dock-floating \{\s*transition: transform 0\.38s var\(--glass-ease\), opacity 0\.28s ease;/);
  assert.match(glassCss, /\.workspace-dock-pill \{/);
  assert.match(glassCss, /\[role="tab"\]:not\(\.activity-tab\)::after/);
  assert.match(glassCss, /transform: scaleX\(0\);/);
  assert.match(glassCss, /\[aria-selected="true"\]:not\(\.activity-tab\)::after \{\s*transform: scaleX\(1\);/);
  assert.match(glassCss, /@media \(prefers-reduced-motion: reduce\)/);
});

test('dashboard KPI count-up: glass-only, 1000ms cubic ease-out, reduced-motion safe', () => {
  assert.match(dashboard, /function useGlassCountUp\(value, enabled\)/);
  assert.match(dashboard, /theme\?\.theme_key === "glass" && booted/);
  assert.match(dashboard, /\(now - start\) \/ 1000/);
  assert.match(dashboard, /1 - Math\.pow\(1 - t, 3\)/);
  assert.match(dashboard, /prefers-reduced-motion: reduce/);
  assert.match(dashboard, /fmtCurrency\(netSalesShown\)/);
  assert.match(dashboard, /fmtCurrency\(purchasesShown\)/);
  assert.match(dashboard, /fmtCurrency\(grossMarginShown\)/);
});

// ---------- Gem workspaces (10 gems x Dark/Light) ----------
import {
  GLASS_WORKSPACES,
  GLASS_WORKSPACE_STORAGE_KEY,
  DEFAULT_GLASS_WORKSPACE_ID,
  getGlassWorkspace,
  isGlassWorkspaceId,
  buildGlassWorkspacePreset,
  applyGlassWorkspaceVariables,
  clearGlassWorkspaceVariables,
} from '../../resources/js/utils/glassWorkspaces.js';

const GEMS = [
  ['sapphire', 'Sapphire'], ['emerald', 'Emerald'], ['rubellite', 'Rubellite'],
  ['topaz', 'Topaz'], ['amethyst', 'Amethyst'], ['aquamarine', 'Aquamarine'],
  ['peridot', 'Peridot'], ['tourmaline', 'Tourmaline'], ['onyx', 'Onyx'],
  ['diamond', 'Diamond'],
];
const TOKEN_KEYS = [
  'bg', 'bg2', 'accentBase', 'accentDeep', 'accentLight',
  'text', 'text2', 'muted', 'faint', 'link',
  'surfaceRgb', 'overlay', 'orb1', 'orb2', 'orb3',
];

test('GLASS_WORKSPACES: 10 gems with names, taglines, swatches, full tokens', () => {
  assert.equal(GLASS_WORKSPACES.length, 10);
  assert.deepEqual(GLASS_WORKSPACES.map((w) => [w.id, w.name]), GEMS);
  assert.equal(GLASS_WORKSPACE_STORAGE_KEY, 'karobar_glass_workspace');
  assert.equal(DEFAULT_GLASS_WORKSPACE_ID, 'sapphire');
  for (const w of GLASS_WORKSPACES) {
    assert.ok(w.tagline.length > 3, `${w.id} tagline`);
    assert.ok(Array.isArray(w.swatch) && w.swatch.length >= 3, `${w.id} swatch`);
    for (const c of w.swatch) assert.match(c, /^#[0-9A-F]{6}$/);
    for (const mode of ['light', 'dark']) {
      for (const key of TOKEN_KEYS) {
        assert.ok(w[mode][key], `${w.id}.${mode}.${key} present`);
      }
      for (const key of ['bg', 'bg2', 'accentBase', 'accentDeep', 'accentLight',
        'text', 'text2', 'muted', 'faint', 'link']) {
        assert.match(w[mode][key], /^#[0-9A-F]{6}$/, `${w.id}.${mode}.${key} hex`);
      }
      assert.match(w[mode].surfaceRgb, /^\d+, \d+, \d+$/);
      for (const orb of ['orb1', 'orb2', 'orb3']) {
        assert.match(w[mode][orb], /^rgba\(\d+, \d+, \d+, 0\.\d+\)$/);
      }
    }
    // Light = pastel canvas + white glass; dark = tinted canvas.
    assert.equal(w.light.surfaceRgb, '255, 255, 255', `${w.id} light white glass`);
    assert.ok(luminance(w.light.bg) > 0.5, `${w.id} light pastel bg`);
    assert.ok(luminance(w.dark.bg) < 0.05, `${w.id} dark tinted bg`);
  }
  assert.equal(getGlassWorkspace('emerald').name, 'Emerald');
  assert.equal(getGlassWorkspace('nope').id, 'sapphire');
  assert.equal(getGlassWorkspace(undefined).id, 'sapphire');
  assert.ok(isGlassWorkspaceId('diamond'));
  assert.ok(!isGlassWorkspaceId('glass'));
});

test('Sapphire workspace keeps the original royal palette exact', () => {
  const sapphire = getGlassWorkspace('sapphire');
  assert.equal(sapphire.light.bg, '#DCE6FB');
  assert.equal(sapphire.light.accentBase, '#3D63FF');
  assert.equal(sapphire.light.accentDeep, '#2447D6');
  assert.equal(sapphire.light.accentLight, '#5B7CFF');
  assert.equal(sapphire.light.text, '#101736');
  assert.equal(sapphire.dark.bg, '#050A24');
  assert.equal(sapphire.dark.bg2, '#0A1233');
  assert.equal(sapphire.dark.surfaceRgb, '13, 20, 48');
  assert.equal(sapphire.dark.overlay, 'rgba(11, 17, 42, 0.97)');
  assert.equal(sapphire.dark.orb1, 'rgba(43, 74, 220, 0.72)');
  assert.equal(sapphire.dark.text, '#F4F6FF');
  assert.equal(sapphire.dark.muted, '#A7B0C8');
  assert.equal(sapphire.dark.link, '#8FA8FF');
});

function blendRgb(fgRgb, alpha, bgHex) {
  const b = [1, 3, 5].map((i) => parseInt(bgHex.slice(i, i + 2), 16));
  return '#' + fgRgb.map((x, i) => Math.round(alpha * x + (1 - alpha) * b[i])
    .toString(16).padStart(2, '0')).join('').toUpperCase();
}
function parseRgba(value) {
  const parts = value.slice(value.indexOf('(') + 1, -1).split(',').map((x) => x.trim());
  return { rgb: [Number(parts[0]), Number(parts[1]), Number(parts[2])], alpha: Number(parts[3]) };
}

test('all 20 gem x mode combos: text tokens + white gradient ink clear AA', () => {
  for (const w of GLASS_WORKSPACES) {
    for (const mode of ['light', 'dark']) {
      const t = w[mode];
      const surface = t.surfaceRgb.split(',').map((n) => Number(n.trim()));
      let surfaces;
      if (mode === 'light') {
        // White glass 0.66 over pastel bg and bg2, plus the bare canvas.
        surfaces = [blendRgb(surface, 0.66, t.bg), blendRgb(surface, 0.66, t.bg2), t.bg];
      } else {
        // Tinted glass 0.58 over bg2 and over each orb's brightest blend.
        surfaces = [blendRgb(surface, 0.58, t.bg2)];
        for (const orb of [t.orb1, t.orb2, t.orb3]) {
          const { rgb, alpha } = parseRgba(orb);
          surfaces.push(blendRgb(surface, 0.58, blendRgb(rgb, alpha, t.bg2)));
        }
      }
      for (const key of ['text', 'text2', 'muted', 'faint', 'link']) {
        for (const bg of surfaces) {
          assert.ok(
            contrast(t[key], bg) >= 4.5,
            `${w.id} ${mode} ${key} ${t[key]} on ${bg} = ${contrast(t[key], bg).toFixed(2)}`
          );
        }
      }
      // White ink on both gradient stops.
      assert.ok(contrast('#FFFFFF', t.accentBase) >= 4.5, `${w.id} ${mode} white on accentBase`);
      assert.ok(contrast('#FFFFFF', t.accentDeep) >= 4.5, `${w.id} ${mode} white on accentDeep`);
      // White ink on both hover-gradient stops (explicit, or 90%-black mix).
      const hoverStops = t.gradientHover || [t.accentBase, t.accentDeep].map((h) =>
        '#' + [1, 3, 5].map((i) => Math.round(parseInt(h.slice(i, i + 2), 16) * 0.9)
          .toString(16).padStart(2, '0')).join('').toUpperCase());
      for (const stop of hoverStops) {
        assert.ok(contrast('#FFFFFF', stop) >= 4.5, `${w.id} ${mode} white on hover ${stop}`);
      }
    }
  }
});

test('workspace preset fields follow the gem (primary/background/text)', () => {
  const emeraldDark = buildGlassWorkspacePreset('emerald', true);
  assert.equal(emeraldDark.theme_key, 'glass');
  assert.equal(emeraldDark.glass_workspace, 'emerald');
  assert.equal(emeraldDark.primary_color, '#047857');
  assert.equal(emeraldDark.primary_hover, '#065F46');
  assert.equal(emeraldDark.background_color, '#04150E');
  assert.equal(emeraldDark.text_primary, '#ECFDF5');
  assert.equal(emeraldDark.text_secondary, '#CFF5E2');
  const onyxLight = buildGlassWorkspacePreset('onyx', false);
  assert.equal(onyxLight.background_color, '#F4F1E8'); // ivory
  assert.equal(onyxLight.surface_color, '#FFFFFF');
  const tourmalineLight = buildGlassWorkspacePreset('tourmaline', false);
  assert.equal(tourmalineLight.background_color, '#F3E9D7'); // warm sand
});

test('applyGlassWorkspaceVariables paints dataset + --gws-* vars; clear removes', () => {
  const vars = new Map();
  const root = {
    dataset: {},
    style: {
      setProperty: (k, v) => vars.set(k, v),
      removeProperty: (k) => vars.delete(k),
    },
  };
  applyGlassWorkspaceVariables(root, 'amethyst', true);
  assert.equal(root.dataset.glassWorkspace, 'amethyst');
  assert.equal(vars.get('--gws-bg'), '#120826');
  assert.equal(vars.get('--gws-accent-base'), '#7C3AED');
  assert.equal(vars.get('--gws-gradient'), 'linear-gradient(145deg, #7C3AED 0%, #6D28D9 100%)');
  assert.equal(vars.get('--gws-surface'), 'rgba(29, 15, 61, 0.58)');
  assert.equal(vars.get('--gws-link'), '#C4B5FD');
  assert.equal(vars.get('--gws-btn-ink'), '#FFFFFF');
  for (const name of ['--gws-bg-2', '--gws-accent-deep', '--gws-accent-light',
    '--gws-gradient-hover', '--gws-glow', '--gws-orb-1', '--gws-orb-2', '--gws-orb-3',
    '--gws-text', '--gws-text-2', '--gws-muted', '--gws-faint', '--gws-overlay',
    '--gws-input', '--gws-bar', '--gws-edge-subtle', '--gws-edge-strong',
    '--gws-row-hover', '--gws-nav-hover', '--gws-shadow', '--gws-shadow-tint']) {
    assert.ok(vars.has(name), `${name} set`);
  }
  applyGlassWorkspaceVariables(root, 'sapphire', false);
  assert.equal(vars.get('--gws-surface'), 'rgba(255, 255, 255, 0.66)');
  assert.equal(vars.get('--gws-gradient-hover'),
    'linear-gradient(145deg, #3355E8 0%, #1F3FC4 100%)'); // hover deepens: white ink AA
  clearGlassWorkspaceVariables(root);
  assert.equal(root.dataset.glassWorkspace, undefined);
  assert.equal(vars.size, 0);
});

test('ThemeContext wiring: re-exports, storage, setter, cache, payload strip', () => {
  assert.match(themeContext, /export \{\s*GLASS_WORKSPACES,\s*GLASS_WORKSPACE_STORAGE_KEY,\s*getGlassWorkspace,\s*\} from '@\/utils\/glassWorkspaces';/);
  assert.match(themeContext, /export function withGlassPalette\(theme, isDark, workspaceId\)/);
  assert.match(themeContext, /glass_workspace: id/);
  assert.match(themeContext, /const \[glassWorkspace, setGlassWorkspaceState\] = useState/);
  assert.match(themeContext, /const setGlassWorkspace = useCallback/);
  assert.match(themeContext, /localStorage\.setItem\(GLASS_WORKSPACE_STORAGE_KEY, workspace\.id\)/);
  assert.match(themeContext, /applyThemeCssVariables\(nextTheme, isDark\)/);
  assert.match(themeContext, /glassWorkspace,\s*glassWorkspaces: GLASS_WORKSPACES,\s*setGlassWorkspace,/);
  assert.match(themeContext, /export function applyGlassWorkspace\(id, isDark\)/);
  // Dataset painted for Glass, cleared for other themes.
  assert.match(themeContext, /applyGlassWorkspaceVariables\(root, glassWorkspaceId, isDark\)/);
  assert.match(themeContext, /clearGlassWorkspaceVariables\(root\)/);
  assert.match(glassWorkspacesSource, /root\.dataset\.glassWorkspace = workspace\.id;/);
  // Cache writes all go through the helper that includes glass_workspace.
  assert.match(themeContext, /glass_workspace: resolveGlassWorkspaceId\(themeObj\)/);
  const rawCacheWrites = themeContext.match(/localStorage\.setItem\(THEME_CACHE_KEY/g) || [];
  assert.equal(rawCacheWrites.length, 1, 'only writeThemeCache writes the theme cache');
  // Server payload strips per-device fields.
  assert.match(themeContext, /glass_workspace: _omitWorkspace,\s*glass_nav: _omitNav,/);
  assert.match(themeContext, /axios\.put\('\/api\/theme-settings\/active', \{ \.\.\.serverThemeData, theme_key: nextKey \}\)/);
  // Fetch/save merges preserve the local workspace.
  assert.match(themeContext, /const workspaceId = resolveGlassWorkspaceId\(cachedTheme\);/);
});

test('glass.css components: forms, toggles, segmented, badges, tables, modal, search, toast', () => {
  // Custom checkbox/radio glass check + focus ring + disabled.
  assert.match(glassCss, /input\[type="checkbox"\][\s\S]*?appearance: none;/);
  assert.match(glassCss, /input\[type="checkbox"\]:checked \{[\s\S]*?background-color: var\(--glass-accent-base\);/);
  assert.match(glassCss, /data:image\/svg\+xml/);
  assert.match(glassCss, /input\[type="radio"\]:checked \{/);
  assert.match(glassCss, /:is\(input\[type="checkbox"\], input\[type="radio"\]\):focus-visible/);
  // Toggle track + sliding knob.
  assert.match(glassCss, /\[role="switch"\]\[aria-checked="true"\] \{\s*background: var\(--glass-gradient\);/);
  assert.match(glassCss, /\[role="switch"\] > span \{[\s\S]*?transition: transform 0\.25s var\(--glass-ease\);/);
  // Segmented pill container + gradient active.
  assert.match(glassCss, /\.activity-tabs, \.segmented, \.segmented-control, \.glass-segmented/);
  assert.match(glassCss, /\[aria-pressed="true"\], \[aria-selected="true"\], \.is-active/);
  // Badges pill tinted with workspace accent.
  assert.match(glassCss, /:is\(\.badge, \.ledger-type-badge, \.report-badge, \.settings-template-badge\)/);
  assert.match(glassCss, /\.badge-active \{ background: var\(--color-success-bg\);/);
  // Table hairlines, hover, selected row.
  assert.match(glassCss, /tbody td \{[\s\S]*?border-bottom: 1px solid var\(--glass-edge-subtle\);/);
  assert.match(glassCss, /tbody tr:hover \{ background: var\(--glass-row-hover\); \}/);
  assert.match(glassCss, /tbody tr:is\(\[aria-selected="true"\], \.is-selected\)/);
  // Modal overlay blur + pop.
  assert.match(glassCss, /dialog::backdrop \{[\s\S]*?backdrop-filter: blur\(8px\) saturate\(1\.4\);/);
  assert.match(glassCss, /:is\(\.g-modal, \.modal-content, \.ledger-modal\) \{[\s\S]*?animation: glass-pop-in 0\.16s/);
  // Search inset + focus ring, select chevron.
  assert.match(glassCss, /input\[type="search"\] \{[\s\S]*?box-shadow: inset 0 2px 6px/);
  assert.match(glassCss, /\.workspace-search:focus-within/);
  assert.match(glassCss, /select \{[\s\S]*?appearance: none;[\s\S]*?linear-gradient\(45deg, transparent 50%, var\(--glass-muted\) 50%\)/);
  // Toast/notification glass with accent bar.
  assert.match(glassCss, /\.hot-toast,[\s\S]*?box-shadow: inset 3px 0 0 var\(--glass-accent-base\), var\(--glass-shadow\);/);
  // Focus rings accent + disabled readable (muted ink, full opacity).
  assert.match(glassCss, /:focus-visible \{\s*outline: 2px solid var\(--glass-accent-light\);/);
  assert.match(glassCss, /:is\(input, select, textarea\):disabled \{\s*color: var\(--glass-muted\);/);
  // Inputs/selects/buttons follow workspace vars.
  assert.match(glassCss, /--glass-input: var\(--gws-input,/);
  assert.match(glassCss, /--btn-primary-bg: var\(--glass-accent-base\);/);
  assert.match(glassCss, /--input-focus-ring: color-mix\(in srgb, var\(--glass-accent-base\) 35%, transparent\);/);
  // Lite: orbs dim, no drift/sheen. Reduced motion kills new animations.
  assert.match(glassCss, /\[data-glass-lite\]\[data-theme="glass"\] body::before \{\s*opacity: 0\.35;\s*animation: none;/);
  const reduced = glassCss.slice(glassCss.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /body::before/);
  assert.match(reduced, /glass-sheen|data-glass-workspace="diamond"/);
  assert.match(reduced, /recharts-line-curve/);
  // Print strip kept.
  assert.match(glassCss, /@media print \{[\s\S]*?body::before \{ display: none; \}/);
});

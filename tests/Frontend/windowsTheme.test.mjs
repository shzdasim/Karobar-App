// Windows (Theme 3, Microsoft Fluent) wiring — presets, picker, server
// allowlist, CSS scoping, and proof the previous theme is fully removed.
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
const windowsCss = read('resources/css/themes/windows.css');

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

test('WINDOWS_LIGHT preset: Fluent light, accent #0067C0, Mica base', () => {
  const light = presetFields(themeContext, 'WINDOWS_LIGHT');
  assert.equal(light.theme_key, 'windows');
  assert.equal(light.name, 'Windows');
  assert.equal(light.primary_color, '#0067C0');
  assert.equal(light.background_color, '#F3F3F3');
  assert.equal(light.surface_color, '#FBFBFB');
  assert.equal(light.text_primary, '#1B1B1B');
  assert.equal(light.text_secondary, '#605E5C');
  assert.equal(light.success_color, '#107C10');
  assert.equal(light.warning_color, '#8A6100');
  assert.equal(light.danger_color, '#C42B1C');
  assert.equal(light.button_style, 'rounded-sm');
  // White ink on accent clears AA; secondary text on Mica clears AA.
  assert.ok(contrast('#FFFFFF', light.primary_color) >= 4.5);
  assert.ok(contrast(light.text_secondary, light.background_color) >= 4.5);
  assert.ok(contrast(light.text_primary, light.surface_color) >= 4.5);
});

test('WINDOWS_DARK preset: Fluent dark, accent #4CC2FF with black ink', () => {
  const dark = presetFields(themeContext, 'WINDOWS_DARK');
  assert.equal(dark.theme_key, 'windows');
  assert.equal(dark.name, 'Windows');
  assert.equal(dark.primary_color, '#4CC2FF');
  assert.equal(dark.background_color, '#202020');
  assert.equal(dark.surface_color, '#2C2C2C');
  assert.equal(dark.text_primary, '#FFFFFF');
  assert.equal(dark.text_secondary, '#D2D2D2');
  assert.equal(dark.success_color, '#6CCB5F');
  assert.equal(dark.warning_color, '#FFC83D');
  assert.equal(dark.danger_color, '#FF99A4');
  assert.equal(dark.button_style, 'rounded-sm');
  // Button ink shifts by bg: black on the light dark-mode accent/status.
  for (const bg of [dark.primary_color, dark.success_color, dark.warning_color, dark.danger_color]) {
    assert.ok(contrast('#000000', bg) >= 4.5, `black ink on ${bg}`);
  }
  assert.ok(contrast(dark.text_secondary, dark.surface_color) >= 4.5);
});

test('getThemePresetDefaults routes windows to the Fluent presets', () => {
  assert.match(
    themeContext,
    /themeKey === 'windows'\) \{\s*return isDark \? WINDOWS_DARK : WINDOWS_LIGHT;/
  );
});

test('resolveThemeKey accepts windows; stored previous theme falls back', () => {
  assert.match(themeContext, /data\?\.theme_key === 'windows'/);
  assert.match(themeContext, /includes\('windows'\)/);
  assert.doesNotMatch(themeContext, /liquid/i);
});

test('palette override + lite detection wired', () => {
  assert.match(themeContext, /export function withWindowsPalette/);
  assert.match(themeContext, /navigator\.deviceMemory < 4/);
  assert.match(themeContext, /root\.dataset\.winLite = 'true'/);
  assert.match(themeContext, /delete root\.dataset\.winLite/);
});

test('picker lists Windows with Fluent preview', () => {
  assert.match(themeSetting, /handleSelectAppTheme\('windows'\)/);
  assert.match(themeSetting, /Theme 3: Windows/);
  assert.match(themeSetting, /Microsoft Fluent — Mica, Acrylic flyouts, Windows controls/);
  assert.match(themeSetting, /backgroundColor: '#0067C0'/);
  assert.match(themeSetting, /borderBottom: '2px solid #0067C0'/);
  assert.match(themeSetting, /themeSettings\.theme_key === 'windows'/);
  assert.doesNotMatch(themeSetting, /themeSettings\.theme_key !== 'neumorphism'/);
  assert.doesNotMatch(themeSetting, /liquid/i);
});

test('server allows theme_key windows wherever neumorphism is validated', () => {
  const allowlists = settingsRoute.match(
    /\['apothecary-slate', 'neumorphism', 'windows', 'glass'\]/g
  );
  assert.ok(allowlists, 'windows present in a theme_key allowlist');
  assert.equal(allowlists.length, 2);
  assert.doesNotMatch(settingsRoute, /liquid/i);
});

test('theme CSS lazy-loads per active theme (Batch 5), excludes windows from button styles', () => {
  assert.equal(appCss.indexOf("@import './themes/neumorphism.css';"), -1);
  assert.equal(appCss.indexOf("@import './themes/windows.css';"), -1);
  const themeCss = read('resources/js/utils/themeCss.js');
  assert.match(themeCss, /windows: \(\) => import\("\.\.\/\.\.\/css\/themes\/windows\.css"\)/);
  assert.match(themeCss, /neumorphism: \(\) => import\("\.\.\/\.\.\/css\/themes\/neumorphism\.css"\)/);
  assert.doesNotMatch(appCss, new RegExp('liquid' + '-glass'));
  const bare = appCss.match(
    /html:not\(\[data-theme="neumorphism"\]\)(?!:not\(\[data-theme="windows"\]\))/g
  );
  assert.equal(bare, null, 'every neumorphism exclusion also excludes windows');
});

test('windows.css: Fluent tokens, Mica, Acrylic, underline inputs, Settings nav', () => {
  assert.match(windowsCss, /html\[data-theme="windows"\]/);
  assert.match(windowsCss, /html\.dark\[data-theme="windows"\]/);
  assert.match(windowsCss, /--win-primary: #0067C0;/);
  assert.match(windowsCss, /--win-primary: #4CC2FF;/);
  assert.match(windowsCss, /Segoe UI Variable Text/);
  assert.match(windowsCss, /--win-mica-base:/);
  assert.match(windowsCss, /backdrop-filter: blur\(30px\) saturate\(1\.25\)/); // Acrylic flyouts
  assert.match(windowsCss, /border-bottom: 2px solid var\(--win-primary\)/); // input underline focus
  assert.match(windowsCss, /\.workspace-nav-item-active::before/); // accent bar
  assert.match(windowsCss, /input\[type="checkbox"\]:checked/);
  assert.match(windowsCss, /\[role="switch"\]\[aria-checked="true"\]/);
  assert.match(windowsCss, /--win-on-primary: #FFFFFF;/);
  assert.match(windowsCss, /--win-on-primary: #000000;/);
  // No leakage: every rule scoped to the windows theme.
  const unscoped = windowsCss.split('\n').filter(
    (l) => /^\s*(html|body|\.|#|\[|:)/.test(l) && l.includes('{') && !l.includes('data-theme="windows"') && !l.trim().startsWith('@')
  );
  assert.deepEqual(unscoped, []);
  assert.doesNotMatch(windowsCss, /liquid/i);
});

test('previous theme files are deleted', () => {
  assert.equal(fs.existsSync(path.join(root, 'resources/css/themes/' + 'liquid' + '-glass.css')), false);
  assert.equal(fs.existsSync(path.join(root, 'tests/Frontend/' + 'liquid' + 'GlassTheme.test.mjs')), false);
});

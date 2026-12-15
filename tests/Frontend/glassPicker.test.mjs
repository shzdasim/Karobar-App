// Glass picker UI + navigation choice — gem grid, Appearance and
// Navigation segmented controls in ThemeSetting, and the DashboardLayout
// listener that applies Sidebar vs Floating dock live.
// Source-level tests in the existing tests/Frontend pattern.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const themeSetting = read('resources/js/components/settings/ThemeSetting.jsx');
const layout = read('resources/js/layouts/DashboardLayout.jsx');
const glassWorkspaces = read('resources/js/utils/glassWorkspaces.js');

const GEMS = [
  'sapphire', 'emerald', 'rubellite', 'topaz', 'amethyst',
  'aquamarine', 'peridot', 'tourmaline', 'onyx', 'diamond',
];

test('Glass card tagline mentions the 10 gem workspaces', () => {
  assert.match(themeSetting, /10 gem workspaces/);
});

test('picker panel only shows when the Glass theme is active', () => {
  assert.match(
    themeSetting,
    /themeSettings\.theme_key === 'glass' && \(\s*<div\s+className="glass-workspace-picker"/
  );
  assert.match(themeSetting, />Glass workspace</);
});

test('gem grid lists all 10 gems with name, tagline and swatch gradient', () => {
  assert.match(
    themeSetting,
    /import \{ GLASS_WORKSPACES, GLASS_WORKSPACE_STORAGE_KEY \} from "@\/utils\/glassWorkspaces";/
  );
  for (const id of GEMS) {
    assert.match(glassWorkspaces, new RegExp(`id: '${id}'`), `gem ${id} is listed`);
  }
  // Grid renders from the workspace list, one pressed-state button per gem.
  assert.match(themeSetting, /GLASS_WORKSPACES\.map\(\(gem\) =>/);
  assert.match(themeSetting, /aria-pressed=\{isActive\}/);
  assert.match(themeSetting, /aria-label=\{`Glass workspace: \$\{gem\.name\}`\}/);
  assert.match(themeSetting, /linear-gradient\(145deg, \$\{colors\.join\(', '\)\}\)/);
  assert.match(themeSetting, /\{gem\.name\}/);
  assert.match(themeSetting, /\{gem\.tagline\}/);
  // Active gem gets a ring (box-shadow in its own colour) and a check.
  assert.match(themeSetting, /boxShadow: `0 0 0 2px \$\{colors\[0\]\}/);
  assert.match(themeSetting, /isActive && \([\s\S]*?<CheckIcon/);
});

test('selecting a gem uses setGlassWorkspace, with a storage/event fallback', () => {
  assert.match(themeSetting, /glassWorkspace,\s*\n\s*setGlassWorkspace,/);
  assert.match(themeSetting, /typeof setGlassWorkspace === 'function'/);
  assert.match(themeSetting, /setGlassWorkspace\(gem\.id\)/);
  assert.match(themeSetting, /localStorage\.setItem\(GLASS_WORKSPACE_STORAGE_KEY, gem\.id\)/);
  assert.match(glassWorkspaces, /GLASS_WORKSPACE_STORAGE_KEY = 'karobar_glass_workspace'/);
  assert.match(themeSetting, /new CustomEvent\('glassWorkspaceChanged'/);
  assert.match(themeSetting, /toast\.success\(`Glass workspace: \$\{gem\.name\}`\)/);
});

test('Appearance segmented control is wired to isDark/setDarkMode', () => {
  assert.match(themeSetting, /label="Appearance"/);
  assert.match(themeSetting, /\{ id: 'dark', label: 'Dark' \}/);
  assert.match(themeSetting, /\{ id: 'light', label: 'Light' \}/);
  assert.match(themeSetting, /value=\{isDark \? 'dark' : 'light'\}/);
  assert.match(themeSetting, /setDarkMode\(mode === 'dark'\)/);
});

test('Navigation segmented control persists and broadcasts the choice', () => {
  assert.match(themeSetting, /label="Navigation"/);
  assert.match(themeSetting, /\{ id: 'sidebar', label: 'Sidebar' \}/);
  assert.match(themeSetting, /\{ id: 'dock', label: 'Floating dock' \}/);
  assert.match(themeSetting, /'karobar_glass_nav'/);
  assert.match(themeSetting, /localStorage\.setItem\(GLASS_NAV_STORAGE_KEY, nav\)/);
  assert.match(
    themeSetting,
    /window\.dispatchEvent\(new CustomEvent\('glassNavChanged', \{ detail: \{ nav \} \}\)\)/
  );
  // Default: explicit Glass choice wins, else pinned sidebar, else dock.
  assert.match(themeSetting, /localStorage\.getItem\('karobar_sidebar_pinned'\) === 'true' \? 'sidebar' : 'dock'/);
});

test('picker respects disableInputs on every control', () => {
  // Gem buttons + both segmented controls are disabled, and handlers guard.
  assert.match(themeSetting, /onClick=\{\(\) => handleSelectGlassWorkspace\(gem\)\}\s*\n\s*disabled=\{disableInputs\}/);
  assert.equal((themeSetting.match(/disabled=\{disableInputs\}/g) || []).length >= 3, true);
  for (const handler of ['handleSelectGlassWorkspace', 'handleGlassAppearance', 'handleGlassNav']) {
    assert.match(
      themeSetting,
      new RegExp(`const ${handler} = [\\s\\S]{0,200}?if \\(disableInputs\\)`),
      `${handler} guards on disableInputs`
    );
  }
});

test('DashboardLayout applies glassNavChanged live and persists the pin', () => {
  assert.match(layout, /window\.addEventListener\("glassNavChanged", onGlassNavChanged\)/);
  assert.match(layout, /window\.removeEventListener\("glassNavChanged", onGlassNavChanged\)/);
  assert.match(layout, /const pinned = nav === "sidebar";/);
  assert.match(layout, /setSidebarPinned\(pinned\)/);
  assert.match(layout, /localStorage\.setItem\(SIDEBAR_PIN_STORAGE_KEY, String\(pinned\)\)/);
  assert.match(layout, /localStorage\.setItem\(GLASS_NAV_STORAGE_KEY, nav\)/);
});

test('DashboardLayout only overrides the pin when a Glass nav choice exists', () => {
  assert.match(layout, /const GLASS_NAV_STORAGE_KEY = "karobar_glass_nav";/);
  assert.match(layout, /if \(glassNav === "sidebar"\) return true;/);
  assert.match(layout, /if \(glassNav === "dock"\) return false;/);
  assert.match(
    layout,
    /return localStorage\.getItem\(SIDEBAR_PIN_STORAGE_KEY\) === "true";/
  );
  // Existing dock behaviour is untouched.
  assert.match(layout, /workspace-dock-trigger/);
  assert.match(layout, /workspace-dock-floating/);
});

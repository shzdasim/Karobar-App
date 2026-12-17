// Glass bottom floating dock (TwoFactory demo style) — component, layout
// wiring, CSS, badges, keyboard access, POS fullscreen exclusion.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const dock = read('resources/js/components/GlassBottomDock.jsx');
const layout = read('resources/js/layouts/DashboardLayout.jsx');
const topbar = read('resources/js/components/Topbar.jsx');
const glassCss = read('resources/css/themes/glass.css');
const themeSetting = read('resources/js/components/settings/ThemeSetting.jsx');
const routes = read('resources/js/routes/index.jsx');

test('dock pill: main sections, active expands with label, More menu for rest', () => {
  for (const name of ['Dashboard', 'POS', 'Products', 'Invoices', 'WhatsApp', 'Customers', 'Reports', 'Settings']) {
    assert.ok(dock.includes(`name: "${name}"`), `main item ${name}`);
  }
  // More groups come from the shared navigation definition.
  const nav = read('resources/js/utils/navigation.js');
  for (const group of ['Sales', 'Purchases', 'Inventory', 'Customers & Pharmacy', 'Field & Bookers', 'Finance & Ledgers', 'HR', 'Reports', 'System']) {
    assert.ok(nav.includes(`name: "${group}"`), `more group ${group}`);
  }
  assert.match(dock, /NAV_SECTIONS\.map/);
  for (const name of ['Batches & Expiry', 'Bookers', 'Purchase Invoices', 'Sale Returns', 'Wholesale Invoices', 'Suppliers', 'Cash & Bank', 'Users & Roles', 'Backups & Data', 'Online Orders']) {
    assert.ok(nav.includes(`name: "${name}"`), `more item ${name}`);
  }
  assert.match(dock, /aria-haspopup="menu"/);
  assert.match(dock, /aria-expanded=\{moreOpen\}/);
  assert.match(dock, /role="menu"/);
  assert.match(dock, /role="menuitem"/);
  assert.match(dock, /aria-current=\{active \? "page" : undefined\}/);
  // Permission filtering mirrors the sidebar.
  assert.match(dock, /usePermissions/);
  assert.match(dock, /permAny/);
});

test('dock keyboard: arrows rove the pill, menu arrows, Escape closes More', () => {
  assert.match(dock, /ArrowLeft/);
  assert.match(dock, /ArrowRight/);
  assert.match(dock, /ArrowDown/);
  assert.match(dock, /ArrowUp/);
  assert.match(dock, /e\.key === "Escape"/);
  assert.match(dock, /moreButtonRef\.current\?\.focus\(\)/);
  assert.match(dock, /aria-label="Main navigation"/);
  // ↓/↑ on the More button opens the menu and focuses first/last item —
  // otherwise Enter-opened menus strand keyboard focus on the button.
  assert.match(dock, /onMoreButtonKeyDown/);
  assert.match(dock, /onKeyDown=\{onMoreButtonKeyDown\}/);
});

test('badges ride existing Topbar polls, no second poll in dock', () => {
  assert.match(dock, /whatsapp-unread-count/);
  assert.match(dock, /expiry-alert-count/);
  assert.ok(!dock.includes('axios'), 'dock must not fetch/poll itself');
  assert.match(topbar, /new CustomEvent\("whatsapp-unread-count"/);
  assert.match(topbar, /window\.__karobarWhatsappUnreadCount/);
});

test('layout: Glass + dock choice shows bottom pill instead of left panel', () => {
  assert.match(layout, /import GlassBottomDock/);
  assert.match(layout, /const showGlassBottomDock = isGlassTheme && glassNav === "dock"/);
  assert.match(layout, /\{showGlassBottomDock && <GlassBottomDock \/>\}/);
  assert.match(layout, /workspace-shell--glass-bottom-dock/);
  // Non-Glass themes keep the existing left auto-hide dock untouched.
  assert.match(layout, /workspace-dock-trigger/);
  assert.match(layout, /workspace-dock-floating/);
});

test('CSS: bottom-center frosted pill, gem tokens, expand, tooltip, lite/reduced/print', () => {
  assert.match(glassCss, /\.glass-bottom-dock-wrap \{[^}]*position: fixed;[^}]*left: 50%;[^}]*bottom:/s);
  assert.match(glassCss, /\.glass-bottom-dock \{[^}]*border-radius: 999px;[^}]*backdrop-filter: var\(--glass-blur\)/s);
  assert.match(glassCss, /\.glass-dock-item\.is-active \{[^}]*background: var\(--glass-gradient\);[^}]*color: var\(--glass-on-accent\)/s);
  assert.match(glassCss, /\.glass-dock-item\.is-active \.glass-dock-item-label \{[^}]*max-width: 140px/s);
  assert.match(glassCss, /content: attr\(data-label\)/);
  // Tooltip rises above the pill: dock must not clip it with overflow
  // auto on desktop (scrolling returns only on tiny screens).
  assert.match(glassCss, /\.glass-bottom-dock \{[^}]*overflow: visible;/s);
  assert.match(glassCss, /@media \(max-width: 640px\) \{[^}]*\.glass-bottom-dock \{ overflow-x: auto; \}/s);
  assert.match(glassCss, /data-glass-lite.*\.glass-bottom-dock/s);
  assert.match(glassCss, /prefers-reduced-motion[\s\S]*\.glass-bottom-dock/);
  assert.match(glassCss, /@media print \{[^}]*\.glass-bottom-dock-wrap \{ display: none; \}/s);
  // Content clearance so the pill never covers page buttons.
  assert.match(glassCss, /workspace-shell--glass-bottom-dock \.workspace-page \{[^}]*padding-bottom: 112px/s);
  // No hardcoded royal-blue in dock rules — gem variables only.
  const dockCss = glassCss.slice(glassCss.indexOf('15. Bottom floating dock'));
  assert.ok(!/#3D63FF|#2447D6|#050A24/i.test(dockCss), 'dock CSS must use gem tokens');
});

test('settings copy describes the bottom pill, not left-edge hover', () => {
  assert.match(themeSetting, /Floating dock is a bottom-center pill/);
  assert.ok(!themeSetting.includes('hover the left edge'));
});

test('POS stays fullscreen outside the shell — no dock at the counter', () => {
  const posRoute = routes.slice(routes.indexOf('path="/sale-invoices/pos"'));
  assert.match(posRoute.slice(0, 300), /ProtectedRoute fullScreen/);
  assert.ok(!posRoute.slice(0, 300).includes('DashboardLayout'));
});

import {
  MAX_DOCK_ITEMS,
  addToDock,
  dockStorageKey,
  moveDockItem,
  removeFromDock,
  sanitizeDockConfig,
  toggleDockPin,
} from '../../resources/js/utils/glassDockCustomization.js';

const ALL = Array.from({ length: 16 }, (_, i) => `/s${i}`);
const DEFAULTS = ALL.slice(0, 8);

test('dock customization: sanitize, per-user key, defaults', () => {
  assert.equal(dockStorageKey({ id: 7 }), 'karobar_glass_dock_custom_v1_7');
  assert.notEqual(dockStorageKey({ id: 7 }), dockStorageKey({ id: 8 }));
  assert.deepEqual(sanitizeDockConfig(null, ALL, DEFAULTS), { order: DEFAULTS, pinned: [] });
  assert.deepEqual(
    sanitizeDockConfig({ order: ['/s9', '/s9', '/nope', '/s1'], pinned: ['/s9', '/s2'] }, ALL, DEFAULTS),
    { order: ['/s9', '/s1'], pinned: ['/s9'] },
  );
});

test('dock customization: add at position, overflow returns last unpinned to More', () => {
  const full = { order: ALL.slice(0, MAX_DOCK_ITEMS), pinned: ['/s9'] };
  const added = addToDock(full, '/s12', 2);
  assert.equal(added.ok, true);
  assert.equal(added.config.order[2], '/s12');
  assert.equal(added.config.order.length, MAX_DOCK_ITEMS);
  assert.equal(added.overflowed, '/s8', 'last unpinned overflows, pinned /s9 stays');
  assert.ok(added.config.order.includes('/s9'));
  const allPinned = { order: ALL.slice(0, MAX_DOCK_ITEMS), pinned: ALL.slice(0, MAX_DOCK_ITEMS) };
  assert.equal(addToDock(allPinned, '/s12').ok, false, 'all pinned: nothing auto-removed');
});

test('dock customization: pinned cannot be removed until unpinned', () => {
  let config = { order: [...DEFAULTS], pinned: [] };
  config = toggleDockPin(config, '/s1').config;
  assert.deepEqual(config.pinned, ['/s1']);
  assert.equal(removeFromDock(config, '/s1').ok, false);
  config = toggleDockPin(config, '/s1').config;
  const removed = removeFromDock(config, '/s1');
  assert.equal(removed.ok, true);
  assert.ok(!removed.config.order.includes('/s1'));
});

test('dock customization: reorder both directions', () => {
  const config = { order: ['/s0', '/s1', '/s2', '/s3'], pinned: [] };
  assert.deepEqual(moveDockItem(config, '/s0', 3).config.order, ['/s1', '/s2', '/s0', '/s3']);
  assert.deepEqual(moveDockItem(config, '/s3', 0).config.order, ['/s3', '/s0', '/s1', '/s2']);
  assert.deepEqual(moveDockItem(config, '/s1', 4).config.order, ['/s0', '/s2', '/s3', '/s1']);
});

test('dock customization wiring: drag, pin, reset, keyboard, persistence', () => {
  for (const marker of [
    'data-dock-drop="dock"', 'data-dock-drop="more"', 'data-dock-path', 'data-more-path',
    'data-drag-handle', 'glass-dock-ghost', 'glass-dock-insert-marker',
    'glass-dock-pin', 'Reset dock', 'aria-live="polite"',
    'dockStorageKey(user)', 'localStorage.setItem(storageKey',
    'e.altKey', 'applyTogglePin', 'applyRemove', 'applyAdd',
    'suppressClickUntilRef', 'pointermove', 'touch',
  ]) {
    assert.ok(dock.includes(marker), `dock wiring ${marker}`);
  }
  assert.match(glassCss, /\.glass-dock-ghost \{[^}]*position: fixed;[^}]*pointer-events: none;/s);
  assert.match(glassCss, /\.glass-dock-pin\.is-pinned \{[^}]*background: var\(--glass-gradient\)/s);
  assert.match(glassCss, /@media \(hover: none\)[\s\S]*\.glass-dock-add/);
  assert.match(dock, /longPressTimer/);
  assert.match(dock, /createPortal/);
});

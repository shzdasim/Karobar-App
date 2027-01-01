// Behavioural keyboard tests (audit 2026-12-17). No jsdom in this
// harness, so drive the pure primitives with fake element-likes and
// dispatch real key-event shapes through them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SHORTCUTS,
  guideCategories,
  resolveGlobalShortcut,
  findShortcutCollisions,
  matchesShortcut,
} from '../../resources/js/utils/shortcutRegistry.js';
import {
  handleFormArrowKey,
  handleRovingKey,
  handleModalKey,
  rovingNextIndex,
} from '../../resources/js/utils/keyboardNav.js';
import { getPrimaryModifierLabel, isPrimaryShortcut } from '../../resources/js/utils/shortcutModifier.js';
import { isPrintShortcut } from '../../resources/js/utils/printTemplates.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readSrc = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ---- fake DOM ---------------------------------------------------------
let focused = null;
function el(tagName, opts = {}) {
  const node = {
    tagName: tagName.toUpperCase(),
    type: opts.type || (tagName === 'input' ? 'text' : undefined),
    hidden: false,
    isContentEditable: Boolean(opts.contentEditable),
    attrs: opts.attrs || {},
    parent: opts.parent || null,
    children: [],
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    closest(sel) {
      let n = this;
      while (n) {
        if (sel.includes('[inert]') && n.attrs && 'inert' in n.attrs) return n;
        if (sel.includes('dialog') && n.attrs && n.attrs.role === 'dialog') return n;
        if (sel.includes('react-select') && n.attrs && n.attrs.class === 'react-select__control') return n;
        if (sel.includes('data-picker') && n.attrs && 'data-picker' in n.attrs) return n;
        n = n.parent;
      }
      return null;
    },
    contains(other) {
      let n = other;
      while (n) { if (n === this) return true; n = n.parent; }
      return false;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } };
      walk(this);
      return out.filter((n) => {
        if (sel.includes('[role="tab"]')) return n.attrs.role === 'tab';
        // FOCUSABLE_SELECTOR approximation
        const tag = n.tagName.toLowerCase();
        if (n.attrs.tabindex === '-1' && !['input', 'select', 'textarea', 'button', 'a'].includes(tag)) return false;
        return ['input', 'select', 'textarea', 'button', 'a'].includes(tag) && n.type !== 'hidden';
      });
    },
    querySelector() { return null; },
    getBoundingClientRect() { return { width: 100, height: 20 }; },
    focus() { focused = this; this.focusCount = (this.focusCount || 0) + 1; },
    select() { this.selected = true; },
    click() { this.clicked = (this.clicked || 0) + 1; },
    scrollIntoView(opts) { this.scrolled = opts; },
  };
  if (opts.parent) opts.parent.children.push(node);
  return node;
}
function containerWith(children) {
  const box = el('div');
  for (const c of children) { c.parent = box; box.children.push(c); }
  return box;
}
const key = (k, target, extra = {}) => ({
  key: k, target, defaultPrevented: false,
  preventDefault() { this.defaultPrevented = true; },
  stopPropagation() { this.stopped = true; },
  ...extra,
});

// ---- registry / guide truthfulness ------------------------------------
test('registry has one owner per combo per scope', () => {
  assert.deepEqual(findShortcutCollisions(), []);
});

test('guide is generated from the registry and never relabels Alt as Ctrl', () => {
  const guide = guideCategories().flatMap((c) => c.shortcuts);
  assert.equal(guide.length, SHORTCUTS.length);
  const labels = guide.map((g) => g.label).join(' | ');
  assert.doesNotMatch(labels, /Focus (Customer|Supplier) Search|Add Product Line Row|Toggle Retail|Payment Method/);
  const altS = guide.find((g) => g.keys.join('+') === 'Alt+S' && /Save/.test(g.label));
  assert.ok(altS, 'Alt+S is documented as Save');
  const altD = guide.filter((g) => g.keys.join('+') === 'Alt+D');
  assert.equal(altD.length, 1);
  assert.match(altD[0].label, /Cash Drawer/);
  const altP = guide.filter((g) => g.keys.join('+') === 'Alt+P');
  assert.equal(altP.length, 1);
  assert.match(altP[0].label, /Product/);
  assert.ok(!guide.some((g) => g.keys.includes('F9')), 'no phantom F9');
  assert.equal(getPrimaryModifierLabel(), 'Alt');
});

test('global resolution: Alt everywhere, Ctrl never hijacked, plain keys not while typing', () => {
  const input = el('input');
  const body = el('div');
  assert.equal(resolveGlobalShortcut(key('p', input, { altKey: true, code: 'KeyP' }))?.id, 'product-search');
  assert.equal(resolveGlobalShortcut(key('d', input, { altKey: true, code: 'KeyD' }))?.id, 'cash-drawer');
  assert.equal(resolveGlobalShortcut(key('1', input, { altKey: true, code: 'Digit1' }))?.id, 'new-purchase');
  assert.equal(resolveGlobalShortcut(key('2', input, { altKey: true, code: 'Digit2' }))?.id, 'new-retail-sale');
  assert.equal(resolveGlobalShortcut(key('w', input, { altKey: true, code: 'KeyW' }))?.id, 'new-wholesale-sale');
  assert.equal(resolveGlobalShortcut(key('k', input, { altKey: true }))?.id, 'page-search');
  assert.equal(resolveGlobalShortcut(key('g', input, { altKey: true }))?.id, 'guide-bot');
  assert.equal(resolveGlobalShortcut(key('a', input, { altKey: true }))?.id, 'accounts');
  // Dangerous Ctrl combos keep native meaning.
  assert.equal(resolveGlobalShortcut(key('w', body, { ctrlKey: true })), null);
  assert.equal(resolveGlobalShortcut(key('1', body, { ctrlKey: true, code: 'Digit1' })), null);
  assert.equal(resolveGlobalShortcut(key('p', body, { ctrlKey: true })), null); // print popup owns it
  assert.equal(isPrimaryShortcut({ altKey: true }), true);
  assert.equal(isPrimaryShortcut({ ctrlKey: true }), false);
  assert.equal(isPrimaryShortcut({ metaKey: true }), false);
  // ? and / only when not typing.
  assert.equal(resolveGlobalShortcut(key('?', body))?.id, 'shortcuts-guide');
  assert.equal(resolveGlobalShortcut(key('?', input)), null);
  assert.equal(resolveGlobalShortcut(key('/', body, { code: 'Slash' }))?.id, 'sidebar-filter');
  assert.equal(resolveGlobalShortcut(key('/', input, { code: 'Slash' })), null);
  // Alt+P never prints.
  assert.equal(isPrintShortcut({ key: 'p', altKey: true }), false);
  assert.equal(isPrintShortcut({ key: 'p', ctrlKey: true }), true);
  assert.equal(matchesShortcut({ key: 's', altKey: true }, 'save-invoice'), true);
});

test('collision owners removed from page handlers', () => {
  const draft = readSrc('resources/js/hooks/useInvoiceDraft.js');
  assert.doesNotMatch(draft, /key === "d"|key === "n"/);
  for (const f of ['resources/js/pages/SaleInvoice/Show.jsx', 'resources/js/pages/PurchaseInvoice/Show.jsx']) {
    const src = readSrc(f);
    assert.doesNotMatch(src, /k === "p"[^}]*handlePrint/);
    assert.doesNotMatch(src, /k === "d"[^}]*openDeleteModal/);
  }
  for (const f of ['resources/js/pages/Ledger/CustomerLedgerPage.jsx', 'resources/js/pages/Ledger/SupplierLedgerPage.jsx']) {
    assert.doesNotMatch(readSrc(f), /altKey && k === "p"/);
  }
  assert.doesNotMatch(readSrc('resources/js/pages/PurchaseInvoice/PurchaseInvoiceForm.jsx'), /altKey && e\.key\.toLowerCase\(\) === "d"/);
  assert.doesNotMatch(readSrc('resources/js/pages/Products/ProductForm.jsx'), /"s" \|\| e\.key\.toLowerCase\(\) === "n"/);
  assert.doesNotMatch(readSrc('resources/js/utils/shortcutModifier.js'), /new KeyboardEvent/);
});

// ---- form arrows --------------------------------------------------------
test('form arrows move field-to-field and skip buttons', () => {
  const a = el('input'); const b = el('input'); const btn = el('button'); const c = el('input');
  const box = containerWith([a, b, btn, c]);
  assert.equal(handleFormArrowKey(key('ArrowDown', a), box), true);
  assert.equal(focused, b);
  assert.equal(b.selected, true);
  assert.equal(handleFormArrowKey(key('ArrowDown', b), box), true);
  assert.equal(focused, c); // button skipped
  assert.equal(handleFormArrowKey(key('ArrowUp', c), box), true);
  assert.equal(focused, b);
  assert.equal(handleFormArrowKey(key('ArrowUp', a), box), false); // edge: native
});

test('form arrows never hijack textarea/select/picker/radio or handled keys', () => {
  const ta = el('textarea'); const sel = el('select'); const radio = el('input', { type: 'radio' });
  const pickerWrap = el('div', { attrs: { class: 'react-select__control' } });
  const pickerInput = el('input', { parent: pickerWrap });
  const combo = el('input', { attrs: { role: 'combobox', 'aria-expanded': 'true' } });
  const plain = el('input');
  const box = containerWith([ta, sel, radio, pickerWrap, combo, plain]);
  for (const target of [ta, sel, radio, pickerInput, combo]) {
    assert.equal(handleFormArrowKey(key('ArrowDown', target), box), false, target.tagName);
  }
  const handled = key('ArrowDown', plain); handled.defaultPrevented = true;
  assert.equal(handleFormArrowKey(handled, box), false); // grid already handled
  assert.equal(handleFormArrowKey(key('ArrowDown', plain, { altKey: true }), box), false);
});

test('form arrows stay inside an open modal', () => {
  const pageField = el('input');
  const dialog = el('div', { attrs: { role: 'dialog' } });
  const m1 = el('input', { parent: dialog }); const m2 = el('input', { parent: dialog });
  const box = containerWith([pageField, dialog]);
  assert.equal(handleFormArrowKey(key('ArrowDown', m1), box), true);
  assert.equal(focused, m2);
  assert.equal(handleFormArrowKey(key('ArrowDown', m2), box), false); // not out to page
});

// ---- roving tabs / sidebar ---------------------------------------------
test('roving tabs: arrows wrap, Home/End, selection follows focus, scroll follows', () => {
  const tabs = [0, 1, 2].map(() => el('button', { attrs: { role: 'tab' } }));
  assert.equal(handleRovingKey(key('ArrowRight', tabs[0]), tabs, { activate: true }), true);
  assert.equal(focused, tabs[1]);
  assert.equal(tabs[1].clicked, 1);
  assert.equal(tabs[1].scrolled.block, 'nearest');
  handleRovingKey(key('ArrowRight', tabs[2]), tabs, { activate: true });
  assert.equal(focused, tabs[0]); // wraps
  handleRovingKey(key('End', tabs[0]), tabs, {});
  assert.equal(focused, tabs[2]);
  handleRovingKey(key('Home', tabs[2]), tabs, {});
  assert.equal(focused, tabs[0]);
  assert.equal(handleRovingKey(key('ArrowDown', tabs[0]), tabs, {}), false); // horizontal list
  assert.equal(rovingNextIndex('ArrowDown', 0, 3, 'vertical'), 1);
  assert.equal(rovingNextIndex('ArrowUp', 0, 3, 'vertical'), 2);
});

// ---- modal trap ----------------------------------------------------------
test('modal trap cycles Tab, Esc closes, picker Esc is left alone', () => {
  const first = el('input'); const mid = el('button'); const last = el('button');
  const box = containerWith([first, mid, last]);
  let closed = 0;
  const onClose = () => { closed += 1; };
  assert.equal(handleModalKey(key('Tab', last), box, { onClose }), true);
  assert.equal(focused, first);
  assert.equal(handleModalKey(key('Tab', first, { shiftKey: true }), box, { onClose }), true);
  assert.equal(focused, last);
  assert.equal(handleModalKey(key('Tab', mid), box, { onClose }), false); // natural inside
  const outside = el('button');
  assert.equal(handleModalKey(key('Tab', outside), box, { onClose }), true);
  assert.equal(focused, first);
  assert.equal(handleModalKey(key('Escape', mid), box, { onClose }), true);
  assert.equal(closed, 1);
  const picker = el('input', { attrs: { 'aria-expanded': 'true' } });
  assert.equal(handleModalKey(key('Escape', picker), box, { onClose }), false);
  assert.equal(closed, 1);
});

// ---- wiring (source-level, complements behaviour above) ------------------
test('global host mounted at root; POS and Topbar dispatch instead of owning modals', () => {
  assert.match(readSrc('resources/js/app.jsx'), /<GlobalShortcuts \/>/);
  const topbar = readSrc('resources/js/components/Topbar.jsx');
  assert.doesNotMatch(topbar, /setProductSearchModalOpen|setDrawerModalOpen/);
  assert.match(topbar, /dispatchGlobalShortcut/);
  const pos = readSrc('resources/js/pages/SaleInvoice/BarcodePos.jsx');
  assert.doesNotMatch(pos, /<FeatureGuideBot/);
  assert.match(pos, /GLOBAL_SHORTCUT_EVENTS\.guideBot/);
});

test('closed dock is inert, sidebar nav is one roving stop, / filter is global', () => {
  const layout = readSrc('resources/js/layouts/DashboardLayout.jsx');
  assert.match(layout, /inert=\{!dockOpen\}/);
  assert.match(layout, /focus-sidebar-filter/);
  const sidebar = readSrc('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /data-sidebar-filter/);
  assert.match(sidebar, /navTabIndex/);
  assert.match(sidebar, /inert=\{!isOpen\}/);
  assert.doesNotMatch(sidebar, /e\.key === "\/"/); // single global owner
});

test('shared tabs and form-arrow rollout are wired to named surfaces', () => {
  assert.match(readSrc('resources/js/components/TabbedHub.jsx'), /role="tablist"[\s\S]*useRovingTabs|useRovingTabs/);
  for (const f of [
    'resources/js/pages/Setting.jsx',
    'resources/js/pages/Products/ProductForm.jsx',
    'resources/js/pages/Customers/CustomerForm.jsx',
    'resources/js/pages/HrPayroll/HrPayrollCenter.jsx',
    'resources/js/pages/Expenses/index.jsx',
    'resources/js/pages/TradeSchemes/TradeSchemeForm.jsx',
    'resources/js/pages/Insurance/index.jsx',
    'resources/js/pages/Refills/index.jsx',
    'resources/js/pages/Bookers/index.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx',
    // PurchaseInvoiceForm.jsx is now a wrapper; both real forms
    // (Tax + Legacy) carry the arrow navigation (full-test A-10).
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx',
  ]) {
    assert.match(readSrc(f), /useFormArrowNavigation/, f);
  }
  for (const f of [
    'resources/js/components/KeyboardShortcutsModal.jsx',
    'resources/js/components/PageSearchModal.jsx',
    'resources/js/components/ProductSearchModal.jsx',
    'resources/js/components/CashDrawerModal.jsx',
    'resources/js/components/AccountsModal.jsx',
    'resources/js/components/DeleteConfirmationModal.jsx',
    'resources/js/components/InvoiceDraftsModal.jsx',
    'resources/js/components/PrintPopup.jsx',
    'resources/js/pages/Bookers/index.jsx',
    'resources/js/pages/HrPayroll/HrPayrollCenter.jsx',
    'resources/js/pages/Expenses/index.jsx',
  ]) {
    assert.match(readSrc(f), /useModalFocusTrap/, f);
  }
  // Print popup: Enter on Cancel must not print.
  assert.match(readSrc('resources/js/components/PrintPopup.jsx'), /closest\?\.\("button, a\[href\]/);
});

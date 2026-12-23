// Unsaved-changes guard + Alt/Ctrl dual shortcuts (2026-12-17).
// Pure-logic tests for dirtyFormGuardCore and the shortcut registry,
// plus source-wiring assertions that every audited form registers
// with the guard and no Alt-only save/new handler remains.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  stableStringify,
  valuesEqual,
  isLeavingNavigation,
  shouldGuardAnchorClick,
  isNewWindowCombo,
  saveDraftToStorage,
  loadDraftFromStorage,
  clearDraftFromStorage,
  createDirtyRegistry,
  invoiceFormDirty,
  invoiceBaseline,
} from '../../resources/js/utils/dirtyFormGuardCore.js';
import {
  SHORTCUTS,
  guideCategories,
  resolveGlobalShortcut,
  matchesShortcut,
  isAltOrCtrlKey,
  hasShortcutModifier,
} from '../../resources/js/utils/shortcutRegistry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readSrc = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}
const input = { tagName: 'INPUT' };
const body = { tagName: 'BODY' };
const key = (k, target, mods = {}) => ({ key: k, target, ...mods });

// ---- dirty comparison --------------------------------------------------

test('stableStringify ignores key order, detects real changes', () => {
  assert.equal(valuesEqual({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 }), true);
  assert.equal(valuesEqual({ a: 1 }, { a: 2 }), false);
  assert.equal(stableStringify({ a: undefined, b: 1 }), '{"b":1}');
});

test('invoice dirty: empty row is clean, product/remarks is dirty', () => {
  assert.equal(invoiceFormDirty({ items: [{ product_id: '' }], remarks: '' }, null), false);
  assert.equal(invoiceFormDirty({ items: [{ product_id: 5 }] }, null), true);
  assert.equal(invoiceFormDirty({ items: [], remarks: 'note' }, null), true);
});

test('invoice edit dirty ignores derived recalculation fields', () => {
  const loaded = { customer_id: 1, total: '100', items: [{ product_id: 5, quantity: '2', sub_total: '100', current_quantity: '9' }] };
  const baseline = invoiceBaseline(loaded);
  const recalced = { ...loaded, total: '100.00', items: [{ ...loaded.items[0], sub_total: '100.00', current_quantity: '7' }] };
  assert.equal(invoiceFormDirty(recalced, baseline), false);
  const edited = { ...loaded, items: [{ ...loaded.items[0], quantity: '3' }] };
  assert.equal(invoiceFormDirty(edited, baseline), true);
});

// ---- navigation classification ----------------------------------------

test('isLeavingNavigation: path/query leave, hash does not', () => {
  assert.equal(isLeavingNavigation('http://x/sale-invoices/create/retail', '/products'), true);
  assert.equal(isLeavingNavigation('http://x/settings', '/settings#general'), false);
  assert.equal(isLeavingNavigation('http://x/settings', '/settings?tab=print'), true);
  assert.equal(isLeavingNavigation('http://x/a', '/a'), false);
});

test('anchor guard: plain internal click only', () => {
  const a = (href, attrs = {}) => ({
    getAttribute: (n) => (n === 'href' ? href : attrs[n] ?? null),
    hasAttribute: (n) => n in attrs,
  });
  const cur = 'http://127.0.0.1:3001/sale-invoices/create/retail';
  assert.equal(shouldGuardAnchorClick({ button: 0 }, a('/products'), cur), true);
  assert.equal(shouldGuardAnchorClick({ button: 0, ctrlKey: true }, a('/products'), cur), false);
  assert.equal(shouldGuardAnchorClick({ button: 1 }, a('/products'), cur), false);
  assert.equal(shouldGuardAnchorClick({ button: 0 }, a('/products', { target: '_blank' }), cur), false);
  assert.equal(shouldGuardAnchorClick({ button: 0 }, a('https://example.com/'), cur), false);
  assert.equal(shouldGuardAnchorClick({ button: 0 }, a('#top'), cur), false);
  assert.equal(shouldGuardAnchorClick({ button: 0 }, a('/sale-invoices/create/retail'), cur), false);
});

test('Ctrl+N combo detection', () => {
  assert.equal(isNewWindowCombo({ key: 'n', ctrlKey: true }), true);
  assert.equal(isNewWindowCombo({ key: 'n', metaKey: true }), true);
  assert.equal(isNewWindowCombo({ key: 'n', altKey: true }), false);
  assert.equal(isNewWindowCombo({ key: 'n', ctrlKey: true, shiftKey: true }), false);
});

// ---- draft store --------------------------------------------------------

test('draft save/load/clear round-trip and expiry', () => {
  const storage = fakeStorage();
  assert.equal(saveDraftToStorage(storage, 'sale-retail-create', { label: 'Retail', snapshot: { items: [1] } }), true);
  const draft = loadDraftFromStorage(storage, 'sale-retail-create');
  assert.equal(draft.label, 'Retail');
  assert.deepEqual(draft.snapshot, { items: [1] });
  clearDraftFromStorage(storage, 'sale-retail-create');
  assert.equal(loadDraftFromStorage(storage, 'sale-retail-create'), null);
  saveDraftToStorage(storage, 'old', { snapshot: {}, savedAt: Date.now() - 8 * 24 * 3600 * 1000 });
  assert.equal(loadDraftFromStorage(storage, 'old'), null);
});

// ---- registry -----------------------------------------------------------

test('registry blocking reflects enabled+dirty only', () => {
  const reg = createDirtyRegistry();
  let dirty = false;
  reg.register('a', { id: 'a', enabled: true, isDirty: () => dirty });
  reg.register('b', { id: 'b', enabled: false, isDirty: () => true });
  assert.equal(reg.hasBlocking(), false);
  dirty = true;
  assert.deepEqual(reg.blocking().map((e) => e.id), ['a']);
  reg.unregister('a');
  assert.equal(reg.hasBlocking(), false);
});

// ---- Alt + Ctrl dual shortcuts ------------------------------------------

test('global shortcuts resolve with Alt AND Ctrl', () => {
  for (const [k, id] of [['k', 'page-search'], ['g', 'guide-bot'], ['d', 'cash-drawer']]) {
    assert.equal(resolveGlobalShortcut(key(k, input, { altKey: true }))?.id, id, `Alt+${k}`);
    assert.equal(resolveGlobalShortcut(key(k, input, { ctrlKey: true }))?.id, id, `Ctrl+${k}`);
    assert.equal(resolveGlobalShortcut(key(k, input, { metaKey: true }))?.id, id, `Cmd+${k}`);
  }
  // Ctrl+A accounts only when not typing (select-all preserved)
  assert.equal(resolveGlobalShortcut(key('a', body, { ctrlKey: true }))?.id, 'accounts');
  assert.equal(resolveGlobalShortcut(key('a', input, { ctrlKey: true })), null);
  assert.equal(resolveGlobalShortcut(key('a', input, { altKey: true }))?.id, 'accounts');
});

test('reserved Ctrl combos keep native meaning', () => {
  // Ctrl+W close, Ctrl+1/2 tab switch, Ctrl+P print: never hijacked.
  assert.equal(resolveGlobalShortcut(key('w', body, { ctrlKey: true })), null);
  assert.equal(resolveGlobalShortcut(key('1', body, { ctrlKey: true, code: 'Digit1' })), null);
  assert.equal(resolveGlobalShortcut(key('2', body, { ctrlKey: true, code: 'Digit2' })), null);
  assert.equal(resolveGlobalShortcut(key('p', body, { ctrlKey: true })), null);
  // Alt twins still work.
  assert.equal(resolveGlobalShortcut(key('w', body, { altKey: true }))?.id, 'new-wholesale-sale');
  assert.equal(resolveGlobalShortcut(key('p', body, { altKey: true }))?.id, 'product-search');
  // Ctrl+T is new-tab: purchase toggle is Alt+T only.
  assert.equal(matchesShortcut(key('t', body, { ctrlKey: true }), 'invoice-type-toggle'), false);
  assert.equal(matchesShortcut(key('t', body, { altKey: true }), 'invoice-type-toggle'), true);
});

test('contextual save/new/hold accept Alt and Ctrl', () => {
  for (const id of ['save-invoice', 'save-form']) {
    assert.equal(matchesShortcut(key('s', input, { altKey: true }), id), true);
    assert.equal(matchesShortcut(key('s', input, { ctrlKey: true }), id), true);
  }
  for (const id of ['new-record', 'drafts-new-blank']) {
    assert.equal(matchesShortcut(key('n', body, { altKey: true }), id), true);
    assert.equal(matchesShortcut(key('n', body, { ctrlKey: true }), id), true);
  }
  assert.equal(matchesShortcut(key('h', input, { ctrlKey: true }), 'hold-invoice'), true);
  // Ctrl+C credit/exact-cash only when not typing.
  assert.equal(matchesShortcut(key('c', input, { ctrlKey: true }), 'invoice-credit'), false);
  assert.equal(matchesShortcut(key('c', body, { ctrlKey: true }), 'invoice-credit'), true);
  assert.equal(matchesShortcut(key('c', input, { altKey: true }), 'invoice-credit'), true);
});

test('isAltOrCtrlKey / hasShortcutModifier primitives', () => {
  assert.equal(isAltOrCtrlKey(key('s', input, { altKey: true }), 's'), true);
  assert.equal(isAltOrCtrlKey(key('s', input, { ctrlKey: true }), 's'), true);
  assert.equal(isAltOrCtrlKey(key('s', input, { ctrlKey: true, altKey: true }), 's'), false);
  assert.equal(isAltOrCtrlKey(key('s', input, { ctrlKey: true, shiftKey: true }), 's'), false);
  assert.equal(isAltOrCtrlKey(key('c', input, { ctrlKey: true }), 'c', { notTyping: true }), false);
  assert.equal(hasShortcutModifier(key('n', body, { metaKey: true })), true);
});

test('guide shows both Alt and Ctrl, reserved combos carry a note', () => {
  const all = guideCategories().flatMap((c) => c.shortcuts);
  const byId = Object.fromEntries(all.map((s) => [s.id, s]));
  assert.deepEqual(byId['page-search'].keys, ['Alt', 'K']);
  assert.deepEqual(byId['page-search'].altKeys, ['Ctrl', 'K']);
  assert.deepEqual(byId['save-invoice'].altKeys, ['Ctrl', 'S']);
  assert.deepEqual(byId['new-record'].altKeys, ['Ctrl', 'N']);
  assert.match(byId['new-record'].description, /browsers reserve/);
  assert.equal(byId['product-search'].altKeys, undefined);
  assert.match(byId['product-search'].description, /Ctrl\+P prints/);
  assert.match(byId['new-wholesale-sale'].description, /Ctrl\+W closes/);
  assert.match(byId['print'].description, /Alt\+P is product search/);
  // Every Alt entry either has a Ctrl twin in the guide or a note.
  for (const entry of SHORTCUTS.filter((s) => s.combo.alt)) {
    const g = byId[entry.id];
    assert.ok(g.altKeys || /Ctrl/.test(g.description), `${entry.id} guide twin/note`);
  }
});

// ---- wiring audit --------------------------------------------------------

const GUARDED_FORMS = [
  'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
  'resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx',
  'resources/js/pages/SaleInvoice/BarcodePos.jsx',
  'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx',
  'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx',
  'resources/js/pages/PurchaseOrders.jsx',
  'resources/js/pages/PurchaseOrder.jsx',
  'resources/js/pages/SaleReturn/SaleReturnForm.jsx',
  'resources/js/pages/PurchaseReturn/PurchaseReturnForm.jsx',
  'resources/js/pages/Products/ProductForm.jsx',
  'resources/js/pages/Customers/CustomerForm.jsx',
  'resources/js/pages/Suppliers/SupplierForm.jsx',
  'resources/js/pages/Brands/BrandForm.jsx',
  'resources/js/pages/Doctors/DoctorForm.jsx',
  'resources/js/pages/TradeSchemes/TradeSchemeForm.jsx',
  'resources/js/pages/roles/RoleForm.jsx',
  'resources/js/pages/users/UserForm.jsx',
  'resources/js/pages/stock-adjustments/StockAdjustmentForm.jsx',
  'resources/js/pages/StockDisposals/Create.jsx',
  'resources/js/pages/UserDemand/Create.jsx',
  'resources/js/pages/stocktake/Create.jsx',
  'resources/js/pages/stocktake/Session.jsx',
  'resources/js/pages/Setting.jsx',
  'resources/js/pages/Profile.jsx',
  'resources/js/pages/Categories.jsx',
  'resources/js/pages/Expenses/index.jsx',
  'resources/js/pages/Ledger/CustomerLedgerPage.jsx',
  'resources/js/pages/Ledger/SupplierLedgerPage.jsx',
  'resources/js/pages/Insurance/index.jsx',
  'resources/js/pages/Refills/index.jsx',
  'resources/js/pages/HomeUse/index.jsx',
  'resources/js/pages/Accounts/index.jsx',
  'resources/js/pages/HrPayroll/HrPayrollCenter.jsx',
  'resources/js/pages/Batches/ProductBatchWorkbench.jsx',
  'resources/js/pages/Payments/index.jsx',
  'resources/js/components/settings/PrintTemplateBuilder.jsx',
];

test('every audited form registers with the dirty guard', () => {
  for (const rel of GUARDED_FORMS) {
    assert.match(readSrc(rel), /useDirtyFormGuard\(/, rel);
  }
});

test('provider intercepts click/pushState/popstate/beforeunload/Ctrl+N', () => {
  const src = readSrc('resources/js/context/DirtyFormGuardContext.jsx');
  for (const needle of [
    'addEventListener("click", onClick, true)',
    'window.history.pushState =',
    'addEventListener("popstate"',
    'addEventListener("beforeunload"',
    'isNewWindowCombo',
    'Save draft & leave',
    '__karobarDirtyGuard',
    '__dirtyGuardSentinel',
  ]) assert.ok(src.includes(needle), needle);
  assert.match(readSrc('resources/js/app.jsx'), /DirtyFormGuardProvider/);
});

test('electron main guards close/reload/navigate/window-close', () => {
  const src = readSrc('electron/main.cjs');
  for (const needle of [
    'askTabCanLeave',
    "askTabCanLeave(target, 'close-tab')",
    "askTabCanLeave(active, 'reload')",
    "askTabCanLeave(tab, 'close-window')",
    'will-prevent-unload',
  ]) assert.ok(src.includes(needle), needle);
});

test('no Alt-only save/new/hold handler remains (reserved T/R excepted)', () => {
  const files = [
    'resources/js/hooks/useInvoiceDraft.js',
    'resources/js/components/InvoiceDraftsModal.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx',
    'resources/js/pages/Products/index.jsx',
    'resources/js/pages/Customers/index.jsx',
  ];
  for (const rel of files) {
    const src = readSrc(rel);
    assert.doesNotMatch(src, /\.altKey &&[^\n]*=== "(s|n|h)"/, rel);
    assert.match(src, /isAltOrCtrlKey|hasShortcutModifier/, rel);
  }
});

test('settings/profile/user drafts strip secrets', () => {
  assert.match(readSrc('resources/js/pages/Setting.jsx'), /smtp_password, whatsapp_access_token/);
  assert.match(readSrc('resources/js/pages/Profile.jsx'), /current_password, password, password_confirmation/);
  assert.match(readSrc('resources/js/pages/users/UserForm.jsx'), /snapshotFilter/);
});

test('markClean captures baseline after setForm flush, clean immediately', () => {
  // Regression (2026-12-23): Settings/Product/Categories do
  // setForm(serverValues/reset) then guard.markClean() in one tick.
  // Synchronous capture baselined the pre-save form, so the flushed
  // values read as unsaved edits and leaving popped the dialog.
  const src = readSrc('resources/js/hooks/useDirtyFormGuard.js');
  assert.match(src, /cleanPending/);
  assert.match(src, /const isDirty = !enabled \|\| cleanPending/);
  assert.match(src, /setCleanPending\(true\);\s*\n\s*cleanTimerRef\.current = setTimeout\(\(\) => \{\s*\n\s*cleanTimerRef\.current = null;\s*\n\s*setBaseline\(stableStringify\(latestRef\.current\.value\)\);/);
  // Explicit saved value baselines immediately.
  assert.match(src, /if \(nextValue !== undefined\)/);
});

test('baseline settle window absorbs auto-default writes, not typing', () => {
  const src = readSrc('resources/js/hooks/useDirtyFormGuard.js');
  assert.match(src, /settleUntilRef\.current = Date\.now\(\) \+ 600/);
  assert.match(src, /addEventListener\("input", markInteracted, true\)/);
  assert.match(src, /addEventListener\("change", markInteracted, true\)/);
  assert.match(src, /if \(interactedRef\.current \|\| Date\.now\(\) > settleUntilRef\.current\) return;/);
});

test('stay-on-page saves call markClean (Settings/Profile/Categories/Product/Expenses)', () => {
  for (const rel of [
    'resources/js/pages/Setting.jsx',
    'resources/js/pages/Profile.jsx',
    'resources/js/pages/Categories.jsx',
    'resources/js/pages/Products/ProductForm.jsx',
    'resources/js/pages/Expenses/index.jsx',
  ]) assert.match(readSrc(rel), /guard\.markClean\(\)/, rel);
});

// Regression tests for the 2027-01-01 frontend bug batch:
// below-cost warn-not-block, purchase sale-price checkbox, sticky
// Walk-In + distribution memory, credit label, remove-item dead,
// return customer/original price, purchase qty/GST/discount summary,
// cheque/samples API shapes, Excel Unknown dedupe, truncation,
// Alt+K focus / Ctrl+L, theme manual, backup timezone, licence
// banner in trial, drawer-closed warn, Urdu profit header,
// WhatsApp single truth.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  belowCostRows, nonPositiveMarginRows, effectivePaymentMethod,
  paymentMethodLabel, withStickyWalkIn, rememberWalkIn,
  rememberDistributionSelection, rememberedDistributionSelection,
  asListFromApi, dedupeStrings, dedupeColumns, formatQtyDisplay,
  shouldWarnDrawerClosed, salePriceChanges,
} from '../../resources/js/utils/invoiceGuards.js';
import { hasShortcutModifier, matchesCombo } from '../../resources/js/utils/shortcutRegistry.js';

const src = (rel) => readFileSync(new URL(`../../resources/js/${rel}`, import.meta.url), 'utf8');
const fakeStorage = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
};

test('below cost: discount counts, unknown cost never warns', () => {
  const rows = belowCostRows([
    { product_id: 1, unit_sale_price: 100, item_discount_percentage: 20, product_name: 'A' },
    { product_id: 2, unit_sale_price: 10, product_name: 'B' },
    { product_id: '', unit_sale_price: 1 },
  ], (it) => (it.product_id === 1 ? 90 : null));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'A'); // 80 effective < 90 cost
});

test('purchase margin <= 0 rows are warning data, not a block', () => {
  const rows = nonPositiveMarginRows([
    { product_id: 1, margin: 0 }, { product_id: 2, margin: -5 },
    { product_id: 3, margin: 10 }, { product_id: '', margin: -1 },
  ]);
  assert.deepEqual(rows.map((r) => r.index), [0, 1]);
});

test('credit method label: pure credit, paid, debit', () => {
  assert.equal(effectivePaymentMethod({ invoiceType: 'credit', totalReceive: 0, method: 'cash' }), 'credit');
  assert.equal(effectivePaymentMethod({ invoiceType: 'credit', totalReceive: 500, method: 'bank' }), 'bank');
  assert.equal(effectivePaymentMethod({ invoiceType: 'debit', totalReceive: 0, method: 'credit' }), 'cash');
  assert.equal(paymentMethodLabel('credit'), 'Credit (Udhar)');
});

test('sticky walk-in + distribution memory', () => {
  const st = fakeStorage();
  rememberWalkIn({ id: 7, name: 'Walk-In Customer' }, st);
  const list = withStickyWalkIn([{ id: 1, name: 'Ali' }], st);
  assert.equal(list[0].name, 'Walk-In Customer');
  assert.equal(withStickyWalkIn([{ id: 7, name: 'Walk In' }], st).length, 1);
  rememberDistributionSelection(
    { customer_id: 3, customer_name: 'Shop', distribution_town_id: 11,
      distribution_area_id: 12, distribution_salesman_id: 13 }, st);
  assert.deepEqual(rememberedDistributionSelection(st),
    { customer_id: 3, customer_name: 'Shop', distribution_town_id: 11,
      distribution_area_id: 12, distribution_salesman_id: 13 });
});

test('dropdown API shapes: accounts object, paginator, bare array', () => {
  assert.equal(asListFromApi({ accounts: [{ id: 1 }] }, ['accounts']).length, 1);
  assert.equal(asListFromApi({ data: [{ id: 1 }, { id: 2 }] }).length, 2);
  assert.equal(asListFromApi([{ id: 1 }]).length, 1);
  assert.deepEqual(asListFromApi(null), []);
});

test('Excel Unknown duplicates dedupe', () => {
  assert.deepEqual(dedupeStrings(['Unknown column x', 'Unknown column x', 'Bad']),
    ['Unknown column x', 'Bad']);
  const cols = dedupeColumns([
    { key: 'unknown', label: 'Unknown' }, { key: 'unknown', label: 'Unknown' },
    { key: 'name', label: 'Name' }, { key: 'name2', label: 'Name' },
  ]);
  assert.deepEqual(cols.map((c) => c.label), ['Unknown', 'Name']);
});

test('qty float display trims tails, keeps raw typing', () => {
  assert.equal(formatQtyDisplay(3.3333333333), '3.333');
  assert.equal(formatQtyDisplay(0), '');
  assert.equal(formatQtyDisplay('1.'), '1.');
  assert.equal(formatQtyDisplay(2.5), '2.5');
});

test('drawer closed warns only for cash moving', () => {
  assert.equal(shouldWarnDrawerClosed({ isOpen: false, method: 'cash', amount: 100 }), true);
  assert.equal(shouldWarnDrawerClosed({ isOpen: true, method: 'cash', amount: 100 }), false);
  assert.equal(shouldWarnDrawerClosed({ isOpen: false, method: 'bank', amount: 100 }), false);
  assert.equal(shouldWarnDrawerClosed({ isOpen: false, method: 'cash', amount: 0 }), false);
});

test('sale price changes detected vs product', () => {
  const changes = salePriceChanges(
    [{ product_id: 1, unit_sale_price: 120, unit_wholesale_price: 100, product_name: 'A' },
     { product_id: 2, unit_sale_price: 50, product_name: 'B' }],
    (it) => (it.product_id === 1
      ? { unit_sale_price: 100, unit_wholesale_price: 100 }
      : { unit_sale_price: 50 }));
  assert.equal(changes.length, 1);
  assert.equal(changes[0].name, 'A');
});

test('Ctrl+L is never captured; Alt+L still a shortcut', () => {
  const ctrlL = { key: 'l', code: 'KeyL', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false };
  assert.equal(hasShortcutModifier(ctrlL), false);
  assert.equal(matchesCombo(ctrlL, { alt: false, ctrl: true, key: 'l' }), false);
  const altL = { key: 'l', code: 'KeyL', ctrlKey: false, altKey: true, metaKey: false, shiftKey: false };
  assert.equal(hasShortcutModifier(altL), true);
});

test('source guards: warn-not-block, checkbox, return, whatsapp, trial banner', () => {
  const retail = src('pages/SaleInvoice/SaleInvoiceRetailForm.jsx');
  const wholesale = src('pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  const tax = src('pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  const legacy = src('pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx');
  assert.match(retail, /belowCostWarningText/);
  for (const s of [wholesale, tax, legacy]) assert.match(s, /Save anyway\?/);
  for (const s of [retail, wholesale, tax, legacy]) {
    assert.doesNotMatch(s, /Margin must be greater than 0/);
  }
  for (const s of [tax, legacy]) {
    // Malik 2027-01-02: prices auto-update on save — ticked by
    // default, visible toggle, NO popup asking to tick it.
    assert.match(s, /Update product sale prices \(auto\)/);
    assert.match(s, /useState\(true\).*updateProductSalePrices|updateProductSalePrices.*useState\(true\)/s);
    assert.match(s, /const \[updateProductSalePrices, setUpdateProductSalePrices\] = useState\(true\);/);
    assert.match(s, /update_product_sale_prices: updateProductSalePrices/);
    assert.doesNotMatch(s, /WITHOUT updating product sale prices/);
    assert.doesNotMatch(s, /Tick "Update product sale prices"/);
  }
  assert.match(tax, /GST exempt \(0%\)/);
  assert.match(tax, /Item Disc/);
  const ret = src('pages/SaleReturn/SaleReturnForm.jsx');
  assert.doesNotMatch(ret, /lowest ID/);
  assert.match(ret, /Blank or Walk-In only/);
  assert.match(ret, /Original Price/);
  for (const f of ['pages/WhatsApp.jsx', 'pages/WhatsAppInbox.jsx', 'components/WhatsAppBusinessSettings.jsx']) {
    assert.match(src(f), /isWhatsAppLive/);
  }
  assert.match(src('pages/Distribution/Module5.jsx'), /if \(s === "trial"\) return null;/);
  assert.match(src('utils/reports47.js'), /margin: "مارجن ٪"/);
  assert.match(src('components/settings/BackupScheduleSetting.jsx'), /localTimeZone/);
  assert.match(src('context/ThemeContext.jsx'), /Manual light\/dark wins/);
  assert.match(src('components/sidebar-templates/ClassicSidebar.jsx'), /returnFocusRef\.current\) return;/);
  assert.match(src('pages/Distribution/Modules814.jsx'), /asListFromApi/);
  assert.match(src('pages/Distribution/Modules814.jsx'), /dedupeStrings\(errors\)/);
  // remove sole row clears, never dead
  assert.match(retail, /form\.items\.length <= 1\) \{ resetRow\(i\);/);
});

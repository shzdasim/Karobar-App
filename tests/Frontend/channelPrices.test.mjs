// Retail/wholesale separation (frontend): sale-system flags, wholesale-only
// per-customer price memory, customer type + channel credit, channel
// licences, and the All/Retail/Wholesale invoice filter.
// Price memory is WHOLESALE ONLY — the retail form must not fetch/apply it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  saleSystemFlags,
  normalizeChannelPrices,
  resolveChannelPrice,
  hasWholesaleCatalogPrice,
  channelWarningMessages,
} from '../../resources/js/utils/channelPrices.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('sale system flags: wholesale-only has no retail', () => {
  assert.deepEqual(saleSystemFlags('wholesale'), {
    hasRetail: false, hasWholesale: true, isRetailOnly: false, isWholesaleOnly: true,
  });
  assert.deepEqual(saleSystemFlags('retail'), {
    hasRetail: true, hasWholesale: false, isRetailOnly: true, isWholesaleOnly: false,
  });
  assert.deepEqual(saleSystemFlags('retail_wholesale'), {
    hasRetail: true, hasWholesale: true, isRetailOnly: false, isWholesaleOnly: false,
  });
});

test('channel prices normalize: map by product, skip unusable rows', () => {
  const map = normalizeChannelPrices([
    { product_id: 7, price: '12.50', pack_price: 125, discount_percentage: 5, source: 'memory', updated_at: '2026-12-14' },
    { product_id: 8, price: null, pack_price: 90, discount_percentage: null },
    { product_id: 9, price: 0, pack_price: 0 },
    { price: 10 },
  ]);
  assert.equal(map['7'].discount_percentage, 5);
  assert.equal(map['8'].price, null);
  assert.equal(map['9'], undefined);
  assert.deepEqual(normalizeChannelPrices(null), {});
  assert.equal(normalizeChannelPrices({ data: [{ product_id: 1, pack_price: 50 }] })['1'].pack_price, 50);
});

test('resolve channel price: pack wins, unit-only expands, empty is null', () => {
  assert.deepEqual(resolveChannelPrice({ pack_price: 125, price: 12.5 }, 10), { pack_price: 125, price: 12.5 });
  assert.deepEqual(resolveChannelPrice({ pack_price: 125 }, 10), { pack_price: 125, price: 12.5 });
  assert.deepEqual(resolveChannelPrice({ price: 12.5 }, 10), { pack_price: 125, price: 12.5 });
  assert.equal(resolveChannelPrice(null, 10), null);
  assert.equal(resolveChannelPrice({ pack_price: 0, price: 0 }, 10), null);
});

test('missing wholesale price detection ignores retail prices', () => {
  assert.equal(hasWholesaleCatalogPrice({ whole_sale_pack_price: 100 }), true);
  assert.equal(hasWholesaleCatalogPrice({ whole_sale_unit_price: 10 }), true);
  assert.equal(hasWholesaleCatalogPrice({ pack_sale_price: 150, unit_sale_price: 15 }), false);
  assert.equal(hasWholesaleCatalogPrice(null), false);
});

test('channel warnings flatten to messages', () => {
  assert.deepEqual(
    channelWarningMessages({ channel_warnings: [{ product_id: 1, product_name: 'Panadol', message: 'No wholesale price' }, { product_name: 'Brufen' }, null] }),
    ['No wholesale price', 'Brufen: check the wholesale price.']
  );
  assert.deepEqual(channelWarningMessages({}), []);
});

test('wholesale form: channel-prices wholesale only, badge, no retail fallback, warnings toast', () => {
  const src = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  assert.match(src, /channel-prices/);
  assert.match(src, /channel: "wholesale"/);
  assert.match(src, /Customer price/);
  assert.match(src, /price_source: "customer"/);
  assert.match(src, /showChannelPriceToasts\(res\?\.data\)/);
  assert.match(src, /channel_warnings|channelWarningMessages/);
  assert.match(src, /No wholesale price set for/);
  assert.match(src, /window\.confirm/);
  // The old silent retail-price fallback branches are gone.
  assert.doesNotMatch(src, /catalogRetailPack|catalogRetailUnit/);
  // Manual price edit marks the row custom.
  assert.match(src, /currentRow\.is_custom_price = true/);
});

test('retail form untouched by price memory', () => {
  const src = read('resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx');
  assert.doesNotMatch(src, /channel-prices/);
  assert.doesNotMatch(src, /price_source/);
});

test('customer form: type + channel credit fields in payload', () => {
  const src = read('resources/js/pages/Customers/CustomerForm.jsx');
  for (const f of ['customer_type', 'retail_credit_limit', 'retail_credit_days', 'wholesale_credit_limit', 'wholesale_credit_days']) {
    assert.match(src, new RegExp(f), f);
  }
  assert.match(src, /Wholesale Only/);
});

test('settings: wholesale-only option + channel licences load/save', () => {
  const setting = read('resources/js/components/settings/SaleSystemSetting.jsx');
  assert.match(setting, /wholesale: \{/);
  assert.match(setting, /Wholesale Only/);
  assert.match(setting, /retail_license_number/);
  assert.match(setting, /wholesale_license_number/);
  const page = read('resources/js/components/settings/settingsForm.js');
  assert.match(page, /retail_license_number: data\.retail_license_number/);
  assert.match(page, /appendField\(fd, fields, "wholesale_license_number"/);
});

test('invoice list: All/Retail/Wholesale filter + wholesale-only create', () => {
  const src = read('resources/js/pages/SaleInvoice/Index.jsx');
  assert.match(src, /\{ value: "", label: "All" \}/);
  assert.match(src, /\{ value: "retail", label: "Retail" \}/);
  assert.match(src, /\{ value: "wholesale", label: "Wholesale" \}/);
  assert.match(src, /hasRetail/);
});

test('wholesale form: no walk-in auto-default, named customer required + focus', () => {
  const src = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  assert.doesNotMatch(src, /getDefaultCustomerId/);
  assert.match(src, /WHOLESALE_CUSTOMER_REQUIRED/);
  assert.match(src, /cannot be saved for Walk-In, the default customer, or with no customer/);
  assert.match(src, /isWalkInOrDefaultCustomer/);
  // Focus goes through focusSoon (perf batch: no 40ms setTimeout tax),
  // targeting the customer selector wrapper.
  assert.match(src, /focusSoon\(\(\) => customerSelectRef\.current\)/);
  assert.match(src, /data-testid="wholesale-customer-select"/);
  assert.match(src, /Select named wholesale customer/);
  // Submit validates before saving, cash and credit alike.
  assert.match(src, /return showCustomerRequired\(\);/);
});

test('wholesale form redesign: sections + obvious editable pack/unit price fields', () => {
  const src = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  assert.match(src, /wholesale-invoice-redesign/);
  // Design D (Three Quiet Cards) superseded the old section-1 heading.
  assert.match(src, /data-testid="dist-card-customer"/);
  assert.match(src, /2 · Line items/);
  assert.match(src, /3 · Totals &amp; payment/);
  assert.match(src, /Pack Price ✎ \*/);
  assert.match(src, /Unit Price ✎ \*/);
  assert.match(src, /data-testid="wholesale-pack-price"/);
  assert.match(src, /data-testid="wholesale-unit-price"/);
  assert.match(src, /name="pack_price"/);
  assert.match(src, /name="price"/);
  assert.match(src, /handleItemChange\(i, "pack_price", e\.target\.value\)/);
  assert.match(src, /handleItemChange\(i, "price", e\.target\.value\)/);
  assert.match(src, /saved for this customer/);
  assert.match(src, /Your price — saved for this customer/);
  // Price inputs are not read-only.
  const priceInputs = src.match(/wholesale-price-input/g) || [];
  assert.equal(priceInputs.length, 2);
  const css = read('resources/css/app.css');
  assert.match(css, /\.wholesale-invoice-redesign \.sale-entry-items \.wholesale-price-input/);
});

test('wholesale below-purchase guard in form: batch cost, bill discount, bonus, clear message', () => {
  const src = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  assert.match(src, /Below-purchase guard \(Malik\)/);
  assert.match(src, /batchRow\.unit_purchase_price/);
  assert.match(src, /billShare/);
  assert.match(src, /billedUnits \+ bonusUnits\) \* unitCost/);
  assert.match(src, /Wholesale price below purchase price for/);
  assert.match(src, /entered Rs\./);
  assert.match(src, /purchase price Rs\./);
  assert.match(src, /invoice not saved/);
  // Equal allowed: block only strictly below (1-paisa rounding tolerance).
  assert.match(src, /lineNet < lineCost - 0\.01/);
});

test('settings sale channels: independent on/off switches, never both off', () => {
  const src = read('resources/js/components/settings/SaleSystemSetting.jsx');
  assert.match(src, /Turn each sale channel on or off/);
  assert.match(src, /data-testid=\{`sale-channel-\$\{channel\}-switch`\}/);
  assert.match(src, /role="switch"/);
  assert.match(src, /At least one channel must stay ON/);
  assert.match(src, /if \(!nextRetail && !nextWholesale\) return; \/\/ cannot both be off/);
  assert.match(src, /locked=\{retailOn && !wholesaleOn\}/);
  assert.match(src, /locked=\{wholesaleOn && !retailOn\}/);
  assert.match(src, /Nothing is deleted when you turn a channel off/);
  assert.match(src, /After saving:/);
  assert.match(src, /press Save Settings to apply/);
});

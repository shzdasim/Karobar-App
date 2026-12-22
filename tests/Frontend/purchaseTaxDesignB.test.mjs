import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recalcItem, recalcFooter } from '../../resources/js/Formula/PurchaseInvoice.js';
import {
  taxProfileFromProduct, taxProfileDiff, isCustomTaxRow, taxedChipLabel, blankItemTax,
} from '../../resources/js/utils/purchaseTax.js';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

// The five mock rows: goods, taxes and TOTAL must match.
const mockRows = [
  { pack_size: 100, pack_quantity: 20, unit_quantity: 2000, pack_purchase_price: 850, unit_purchase_price: 8.5, item_discount_percentage: 5, pack_bonus: 1, unit_bonus: 100, pack_sale_price: 1000, unit_sale_price: 10, whole_sale_pack_price: 920, whole_sale_unit_price: 9.2, gst_rate: 1, further_rate: 4, adv_tax_rate: 0.5, fed_rate: 0, wht_rate: 0 },
  { pack_size: 12, pack_quantity: 10, unit_quantity: 120, pack_purchase_price: 540, unit_purchase_price: 45, item_discount_percentage: 8, pack_bonus: 0, unit_bonus: 0, pack_sale_price: 650, unit_sale_price: 54.17, whole_sale_pack_price: 600, whole_sale_unit_price: 50, gst_rate: 1, further_rate: 4, adv_tax_rate: 0.5, fed_rate: 0, wht_rate: 0 },
  { pack_size: 12, pack_quantity: 5, unit_quantity: 60, pack_purchase_price: 2400, unit_purchase_price: 200, item_discount_percentage: 10, pack_bonus: 0, unit_bonus: 0, pack_sale_price: 3000, unit_sale_price: 250, whole_sale_pack_price: 2750, whole_sale_unit_price: 229.17, gst_rate: 18, further_rate: 0, adv_tax_rate: 0.5, fed_rate: 0, wht_rate: 0 },
  { pack_size: 12, pack_quantity: 15, unit_quantity: 180, pack_purchase_price: 1080, unit_purchase_price: 90, item_discount_percentage: 3, pack_bonus: 1, unit_bonus: 12, pack_sale_price: 1600, unit_sale_price: 133.33, whole_sale_pack_price: 1450, whole_sale_unit_price: 120.83, gst_rate: 18, further_rate: 0, adv_tax_rate: 0.5, fed_rate: 20, wht_rate: 0 },
  { pack_size: 1, pack_quantity: 4, unit_quantity: 4, pack_purchase_price: 8500, unit_purchase_price: 8500, item_discount_percentage: 0, pack_bonus: 0, unit_bonus: 0, pack_sale_price: 9500, unit_sale_price: 9500, whole_sale_pack_price: 9200, whole_sale_unit_price: 9200, gst_rate: 0, further_rate: 0, adv_tax_rate: 0, fed_rate: 0, wht_rate: 0 },
];

test('mock rows: goods/tax split and TOTAL match the mock', () => {
  const items = mockRows.map((row) => recalcItem({ ...blankItemTax(), ...row }));
  assert.equal(items[0].goods_net, 16150);
  assert.equal(items[0].gst_amount, 161.5);
  assert.equal(items[0].further_amount, 646);
  assert.equal(items[0].adv_tax_amount, 80.75);
  assert.equal(items[0].sub_total, 17038.25);
  assert.equal(items[0].avg_price, 8.07);

  const footer = recalcFooter({ items, discount_percentage: 0 });
  assert.equal(footer.goods_total, 81632);
  assert.equal(footer.gst_total, 4983.7);
  assert.equal(footer.further_total, 844.72);
  assert.equal(footer.adv_tax_total, 238.16);
  assert.equal(footer.advance_tax_amount, 238.16);
  assert.equal(footer.fed_total, 3142.8);
  assert.equal(footer.wht_total, 0);
  assert.equal(footer.total_amount, 90841.38);
});

test('claimable GST/WHT stay out of avg+margin; Adv out of avg, deducted in margin', () => {
  const base = {
    pack_size: 10, pack_quantity: 10, unit_quantity: 100,
    pack_purchase_price: 1000, unit_purchase_price: 100,
    pack_sale_price: 2000, unit_sale_price: 200,
    whole_sale_pack_price: 1800, whole_sale_unit_price: 180,
    gst_rate: 18, further_rate: 4, adv_tax_rate: 0.5, fed_rate: 10, wht_rate: 2,
  };
  const notClaimable = recalcItem({ ...base, gst_claimable: 0 });
  // landed = 10000 + 1800 + 400 + 1000 = 13200 over 100 units
  assert.equal(notClaimable.avg_price, 132);
  // Margin cost = Avg 132 + Adv 50/100 units = 132.50.
  assert.equal(notClaimable.margin, 33.75);
  // payable = 10000 + 1800 + 400 + 50 + 1000 - 200
  assert.equal(notClaimable.sub_total, 13050);
  assert.equal(notClaimable.wht_amount, 200);

  const claimable = recalcItem({ ...base, gst_claimable: 1 });
  // claimable GST leaves cost: landed = 10000 + 400 + 1000
  assert.equal(claimable.avg_price, 114);
  assert.equal(claimable.margin, 42.75);
  assert.equal(claimable.sub_total, 13050); // payable unchanged
});

test('margin audit: cost taxes + Adv reduce retail+WS margin; WHT/claimable GST do not', () => {
  const base = {
    product_id: 1, pack_size: 1, pack_quantity: 10, unit_quantity: 10,
    pack_purchase_price: 100, unit_purchase_price: 100,
    pack_sale_price: 200, unit_sale_price: 200,
    whole_sale_pack_price: 160, whole_sale_unit_price: 160,
    ...blankItemTax(),
  };
  const cases = [
    // [patch, avg, retail margin, WS margin, row payable]
    [{}, 100, 50, 37.5, 1000],
    [{ gst_rate: 18 }, 118, 41, 26.25, 1180],
    [{ gst_rate: 18, gst_claimable: 1 }, 100, 50, 37.5, 1180],
    [{ further_rate: 4 }, 104, 48, 35, 1040],
    [{ fed_rate: 20 }, 120, 40, 25, 1200],
    // Adv 0.5% of 100 = 0.50/unit deducted from margin once; Avg stays 100.
    [{ adv_tax_rate: 0.5 }, 100, 49.75, 37.19, 1005],
    [{ wht_rate: 2 }, 100, 50, 37.5, 980],
    // All together: landed Avg 100+18+4+20=142 (Adv not in Avg);
    // margin cost 142.50; payable 1000+180+40+5+200-20=1405 once.
    [{ gst_rate: 18, further_rate: 4, fed_rate: 20, adv_tax_rate: 0.5, wht_rate: 2 },
      142, 28.75, 10.94, 1405],
  ];
  for (const [patch, avg, margin, wsMargin, payable] of cases) {
    const footer = recalcFooter({ items: [recalcItem({ ...base, ...patch })] });
    assert.equal(footer.items[0].avg_price, avg, JSON.stringify(patch));
    assert.equal(footer.items[0].margin, margin, JSON.stringify(patch));
    assert.equal(footer.items[0].whole_sale_margin, wsMargin, JSON.stringify(patch));
    assert.equal(footer.items[0].sub_total, payable, JSON.stringify(patch));
    assert.equal(footer.total_amount, payable, JSON.stringify(patch));
  }

  // No quantity yet: margin previews from discounted unit cost + cost
  // taxes and never keeps a stale saved margin.
  const preview = recalcFooter({
    items: [{
      ...base, pack_quantity: 0, unit_quantity: 0, quantity: 0,
      item_discount_percentage: 10, gst_rate: 18,
      margin: 99, whole_sale_margin: 99, avg_price: 1,
    }],
    discount_percentage: 10,
  });
  // 100 less 10% item disc less 10% bill disc = 81; +18% GST = 95.58.
  assert.equal(preview.items[0].avg_price, 95.58);
  assert.equal(preview.items[0].margin, 52.21);
  assert.equal(preview.items[0].whole_sale_margin, 40.26);

  // Preview Adv: Avg unchanged, margin deducts Adv on discounted base
  // (81 x 0.5% = 0.405/unit): (200-95.985)/200, (160-95.985)/160.
  const advPreview = recalcFooter({
    items: [{ ...preview.items[0], adv_tax_rate: 0.5 }],
    discount_percentage: 10,
  });
  assert.equal(advPreview.items[0].avg_price, 95.58);
  assert.equal(advPreview.items[0].margin, 52.01);
  assert.equal(advPreview.items[0].whole_sale_margin, 40.01);
});

test('legacy invoice tax still totals when no per-item tax, never double-counts', () => {
  const plain = recalcItem({
    pack_size: 1, pack_quantity: 1, unit_quantity: 1,
    pack_purchase_price: 1000, unit_purchase_price: 1000,
    pack_sale_price: 1200, unit_sale_price: 1200, ...blankItemTax(),
  });
  const legacy = recalcFooter({ items: [plain], tax_percentage: 10, advance_tax_amount: 25 });
  assert.equal(legacy.tax_amount, 100);
  assert.equal(legacy.total_amount, 1125);

  const taxed = recalcItem({ ...plain, gst_rate: 18 });
  const footer = recalcFooter({ items: [taxed], tax_percentage: 10, tax_amount: 100 });
  assert.equal(footer.tax_amount, 0);
  assert.equal(footer.gst_total, 180);
  assert.equal(footer.total_amount, 1180);
});

test('bill discount comes off goods before TOTAL; row Adv sum wins over invoice 236H', () => {
  const item = recalcItem({
    pack_size: 1, pack_quantity: 1, unit_quantity: 1,
    pack_purchase_price: 10000, unit_purchase_price: 10000,
    pack_sale_price: 12000, unit_sale_price: 12000,
    ...blankItemTax(), gst_rate: 10, adv_tax_rate: 1, wht_rate: 1,
  });
  const footer = recalcFooter({ items: [item], discount_percentage: 10, advance_tax_amount: 999 });
  assert.equal(footer.discount_amount, 1000);
  assert.equal(footer.advance_tax_amount, 90); // row sum on discounted base, not 999
  // Tax base = 10000 - 1000 bill discount = 9000 (server contract):
  // GST 900 + Adv 90 - WHT 90 on top of 9000 goods-after-discount.
  assert.equal(footer.gst_total, 900);
  assert.equal(footer.items[0].tax_base, 9000);
  assert.equal(footer.items[0].sub_total, 9900);
  assert.equal(footer.total_amount, 9900);
});

test('product profile auto-fill, Custom diff and sale chip', () => {
  const product = {
    id: 7, name: 'Sunsilk',
    tax_gst_rate: 18, tax_further_rate: 0, tax_adv_rate: 0.5,
    tax_fed_rate: 0, tax_wht_rate: 0, tax_gst_claimable: 1,
  };
  const profile = taxProfileFromProduct(product);
  assert.deepEqual(profile, {
    gst_rate: 18, further_rate: 0, adv_tax_rate: 0.5,
    fed_rate: 0, wht_rate: 0, gst_claimable: 1,
  });
  assert.deepEqual(taxProfileFromProduct(null), {
    gst_rate: 0, further_rate: 0, adv_tax_rate: 0,
    fed_rate: 0, wht_rate: 0, gst_claimable: 0,
  });

  const row = { product_id: 7, ...profile, _tax_profile: profile };
  assert.equal(isCustomTaxRow(row, product), false);
  const edited = { ...row, gst_rate: 5, gst_claimable: 0 };
  assert.equal(isCustomTaxRow(edited, product), true);
  assert.deepEqual(
    taxProfileDiff(edited, product).map((d) => [d.label, d.from, d.to]),
    [['GST %', 18, 5], ['GST claimable', 'Yes', 'No']],
  );

  assert.equal(taxedChipLabel(product), 'GST 18%');
  assert.equal(taxedChipLabel({ tax_gst_rate: 1, tax_further_rate: 4, tax_fed_rate: 20 }), 'GST 1% · Further 4% · FED 20%');
  assert.equal(taxedChipLabel({ tax_gst_rate: 0, tax_adv_rate: 0.5, tax_wht_rate: 2 }), '');
  assert.equal(taxedChipLabel(null), '');
});

const parseFieldList = (form, name) => {
  const match = form.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`));
  assert.ok(match, `${name} list present`);
  return [...match[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
};

test('Design B Enter path: pack -> taxes -> Sale/Wholesale -> next Product', () => {
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  const before = parseFieldList(form, 'ENTER_BEFORE_TAX');
  assert.deepEqual(before, [
    'product', 'batch', 'expiry', 'pack_quantity', 'pack_purchase_price',
    'item_discount', 'pack_bonus',
  ]);
  const after = parseFieldList(form, 'ENTER_AFTER_TAX');
  assert.deepEqual(after, ['pack_sale_price', 'whole_sale_pack_price']);
  const units = parseFieldList(form, 'UNIT_FIELDS');
  assert.deepEqual(units, [
    'unit_quantity', 'unit_purchase_price', 'unit_bonus',
    'unit_sale_price', 'whole_sale_unit_price',
  ]);
  // Enter path = before + visible tax % + after (wholesale dropped
  // when the sale system has none: Sale -> next row Product).
  assert.match(form, /\.\.\.ENTER_BEFORE_TAX,\s*\.\.\.visibleTaxFields\(\),\s*\.\.\.\(hasWholesale \? ENTER_AFTER_TAX : \["pack_sale_price"\]\)/);
  // No unit field and no tax amount on the Enter path.
  assert.equal([...before, ...after].some((f) => units.includes(f)), false);
  // Dynamic header stops: taxes 8..(7+visible), Sale/Wholesale after.
  assert.match(form, /const saleStop = 8 \+ visibleTaxDefs\.length;/);
  assert.match(form, /⏎ \{8 \+ taxIdx\}/);
  assert.match(form, /⏎ \{saleStop\} pack/);
  assert.match(form, /⏎ \{wholesaleStop\} pack/);
  for (let n = 1; n <= 7; n++) assert.match(form, new RegExp(`⏎ ${n}`));
  assert.match(form, /Enter = pack → taxes → sale/);
});

test('Design B Tab path: pack -> unit inside each block, Disc% single', () => {
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  // Tab follows DOM order, so the data-field order in the row markup IS
  // the Tab path (Shift+Tab is its exact reverse).
  const domOrder = [...form.matchAll(/data-field="([a-z_]+)"/g)].map((m) => m[1]);
  // Tax %/amount cells (data-field={def.rateField/amountField}) sit
  // between Bonus unit and Sale pack in the DOM, so Tab walks
  // bonus unit -> tax % -> tax amount -> next tax -> sale pack ->
  // sale unit -> wholesale pack/unit.
  assert.deepEqual(domOrder.slice(0, 12), [
    'expiry',
    'pack_quantity', 'unit_quantity',
    'pack_purchase_price', 'unit_purchase_price',
    'item_discount',
    'pack_bonus', 'unit_bonus',
    'pack_sale_price', 'unit_sale_price',
    'whole_sale_pack_price', 'whole_sale_unit_price',
  ]);
  const bonusUnitAt = form.indexOf('data-field="unit_bonus"');
  const taxRateAt = form.indexOf('data-field={def.rateField}');
  const taxAmountAt = form.indexOf('data-field={def.amountField}');
  const salePackAt = form.indexOf('data-field="pack_sale_price"');
  assert.ok(bonusUnitAt < taxRateAt && taxRateAt < taxAmountAt && taxAmountAt < salePackAt,
    'tax cells between Bonus and Sale in DOM (Tab) order');
  // Product then Batch precede Expiry in the row.
  assert.ok(form.indexOf('<ProductSearchInput') < form.indexOf('<BatchSearchInput'));
  assert.ok(form.indexOf('<BatchSearchInput') < form.indexOf('data-field="expiry"'));
  // Read-only results stay out of the Tab path; row buttons too.
  assert.match(form, /data-field="margin"[\s\S]{0,200}purchase-margin-input/);
  assert.match(form, /tabIndex=\{-1\}[\s\S]{0,300}Remove item/);
  // Native date segments must not eat Tab stops.
  assert.match(form, /e\.key === "Tab" && field === "expiry"/);
  assert.match(form, /Tab = pack → unit/);
});

test('Design B Alt+U unit mode, Esc exit, F6/Alt+1-5 tax zone', () => {
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  assert.match(form, /const \[unitModeRow, setUnitModeRow\] = useState\(null\)/);
  assert.match(form, /e\.altKey && \(e\.key\.toLowerCase\(\) === "u" \|\| e\.code === "KeyU"\)/);
  assert.match(form, /setUnitModeRow\(rowIndex\)/);
  assert.match(form, /purchase-unit-mode-row/);
  assert.match(form, /UNIT MODE row/);
  // Esc leaves unit mode back to the pack partner; unit edits back-calc
  // through the existing handleItemChange/recalcItem path.
  assert.match(form, /e\.key === "Escape" && unitModeRow === rowIndex/);
  assert.match(form, /unit_quantity: "pack_quantity"/);
  assert.match(form, /whole_sale_unit_price: "whole_sale_pack_price"/);
  assert.match(form, /priceChange\(i, "unit_purchase_price", e\.target\.value\)/);
  assert.match(form, /e\.key === "F6"/);
  assert.match(form, /\["1", "2", "3", "4", "5"\]/);
});

test('Design B pack+unit cells, product meta, no row-end +', () => {
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  const css = read('resources/css/app.css');
  assert.match(form, /purchase-entry-items purchase-design-b/);
  for (const label of ['Qty P/U', 'Purchase P/U', 'Bonus P/U', 'Sale P/U', 'Wholesale P/U']) {
    assert.ok(form.includes(`data-label="${label}"`), `${label} cell present`);
  }
  assert.equal([...form.matchAll(/purchase-pack-unit-cell/g)].length, 5);
  assert.match(form, /purchase-pack-input/);
  assert.match(form, /purchase-unit-line/);
  assert.match(form, /purchase-unit-input/);
  // Pack size lives in the product meta line, not its own column.
  assert.doesNotMatch(form, /data-label="Pack Size"/);
  assert.match(form, /purchase-product-meta/);
  assert.match(form, /`Pack \$\{packSizeNum\}`/);
  assert.match(form, /"Single"/);
  assert.match(form, /CUSTOM tax/);
  // Margin with W.S. margin under it in the same cell.
  assert.ok(form.indexOf('data-field="margin"') < form.indexOf('data-field="whole_sale_margin"'));
  assert.ok(form.indexOf('data-field="whole_sale_margin"') < form.indexOf('data-field="avg_price"'));
  // Header Add Row [Insert]; no + at row end; delete in the # column.
  assert.match(form, /＋ Add Row/);
  assert.match(form, /addRowAndFocusProduct/);
  assert.match(form, /e\.key === "Insert"/);
  assert.doesNotMatch(form, /invoice-cell-add/);
  assert.match(form, /purchase-row-number/);
  // Flat cells, wrapping headers, grey italic unit line — scoped CSS.
  assert.match(css, /\.purchase-design-b thead th \{[\s\S]{0,200}white-space: normal/);
  assert.match(css, /\.purchase-design-b \.purchase-unit-input \{[\s\S]{0,200}font-style: italic/);
  assert.match(css, /\.purchase-design-b tbody td input \{[\s\S]{0,300}border: 0 !important/);
});

test('purchase form keeps tax zone, footer split, remember', () => {
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  assert.match(form, /Tax % — this product/);
  assert.match(form, /purchase-tax-custom-row/);
  assert.match(form, /karobar_purchase_tax_columns/);
  assert.match(form, /remember_tax_profile: rememberChoiceRef\.current === true/);
  assert.match(form, /Save \+ remember/);
  assert.match(form, /Save only/);
  assert.match(form, /Goods <b/);
  assert.match(form, /− WHT <b/);
  assert.doesNotMatch(form, /name="tax_percentage"/);
});

test('product form profile fields and sale chip are present', () => {
  const productForm = read('resources/js/pages/Products/ProductForm.jsx');
  for (const field of ['tax_gst_rate', 'tax_further_rate', 'tax_adv_rate', 'tax_fed_rate', 'tax_wht_rate', 'tax_gst_claimable']) {
    assert.match(productForm, new RegExp(field));
  }
  assert.match(productForm, /Purchase Taxes \(this product\)/);
  const modal = read('resources/js/components/ProductFormModal.jsx');
  assert.match(modal, /tax_gst_rate/);
  const retail = read('resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx');
  const wholesale = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  assert.match(retail, /TaxedItemChip/);
  assert.match(wholesale, /TaxedItemChip/);
});

test('bottom Adv % all applies to every row once, exceptions editable', async () => {
  const { applyAdvRateToRows, commonAdvRate } = await import('../../resources/js/utils/purchaseTax.js');
  const rows = [
    { product_id: 1, pack_size: 1, pack_quantity: 1, unit_quantity: 1, pack_purchase_price: 10000, unit_purchase_price: 10000, pack_sale_price: 12000, unit_sale_price: 12000, ...blankItemTax(), _tax_profile: { ...blankItemTax(), adv_tax_rate: 0 } },
    { product_id: 2, pack_size: 1, pack_quantity: 2, unit_quantity: 2, pack_purchase_price: 5000, unit_purchase_price: 5000, pack_sale_price: 6000, unit_sale_price: 6000, ...blankItemTax(), gst_rate: 18, _tax_profile: { ...blankItemTax(), gst_rate: 18 } },
    { product_id: '', ...blankItemTax() },
  ];
  // One bottom entry: 0.5% on all product rows, blank row untouched.
  const applied = applyAdvRateToRows(rows, 0.5);
  assert.deepEqual(applied.map((r) => r.adv_tax_rate), [0.5, 0.5, 0]);
  assert.equal(commonAdvRate(applied), 0.5);
  // Invoice rate is the baseline — not a Custom edit on every row.
  assert.equal(isCustomTaxRow(applied[0], null), false);
  assert.equal(isCustomTaxRow(applied[1], null), false);

  const items = applied.filter((r) => r.product_id).map((r) => recalcItem(r));
  const footer = recalcFooter({ items, discount_percentage: 0, advance_tax_amount: 999 });
  // Goods 20000, GST 1800, Adv = 0.5% x 20000 = 100 exactly once
  // (the stale invoice-level 999 is never added on top).
  assert.equal(footer.adv_tax_total, 100);
  assert.equal(footer.advance_tax_amount, 100);
  assert.equal(footer.total_amount, 21900);

  // Exception row edited to 0 afterwards: only that row changes,
  // footer total follows, common rate no longer single.
  const exception = applyAdvRateToRows(rows, 0.5);
  exception[1] = { ...exception[1], adv_tax_rate: 0 };
  assert.equal(commonAdvRate(exception), null);
  assert.equal(isCustomTaxRow(exception[1], null), true);
  const exFooter = recalcFooter({
    items: exception.filter((r) => r.product_id).map((r) => recalcItem(r)),
    discount_percentage: 0,
  });
  assert.equal(exFooter.advance_tax_amount, 50);
  assert.equal(exFooter.total_amount, 21850);

  // Clearing with 0 removes Adv from all rows.
  assert.equal(commonAdvRate(applyAdvRateToRows(applied, 0)), 0);
  // Exact shop bug: Adv % all 0 + Apply left Adv 236H 15.39 @0%
  // (stale invoice-level amount resurrecting after rows hit 0).
  const stale = applied.map((r) => ({ ...r, adv_tax_amount: 7.695,
    _tax_amount_edited: { adv: true } }));
  const clearedRows = applyAdvRateToRows(stale, 0);
  assert.deepEqual(clearedRows.filter((r) => r.product_id)
    .map((r) => [r.adv_tax_rate, r.adv_tax_amount, r._tax_amount_edited.adv]),
    [[0, 0, undefined], [0, 0, undefined]]);
  const clearedFooter = recalcFooter({
    items: clearedRows.filter((r) => r.product_id).map((r) => recalcItem(r)),
    discount_percentage: 0, advance_tax_amount: 15.39,
    advance_tax_rows_authoritative: true,
  });
  assert.equal(clearedFooter.advance_tax_amount, 0);
  assert.equal(clearedFooter.adv_tax_total, 0);
  assert.equal(clearedFooter.total_amount, 21800); // goods 20000 + GST 1800, no Adv
  assert.equal(clearedFooter.items[0].margin, 16.67);

  // Form wiring: bottom field, Enter/Apply, new rows inherit, no
  // re-apply over exceptions on blur.
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  assert.match(form, /Adv % all/);
  assert.match(form, /name="adv_all_rate"/);
  assert.match(form, /applyAdvAll\(advAllRate\)/);
  assert.match(form, /Apply\n/);
  assert.match(form, /taxProfile\.adv_tax_rate = advAllAppliedRef\.current/);
  assert.match(form, /Number\(advAllRate\) !== advAllAppliedRef\.current/);
  assert.match(form, /charged once/);
});

test('tax column ticks are big visible custom checkboxes in both themes', () => {
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  const css = read('resources/css/app.css');
  assert.match(form, /className="purchase-tax-toggle"/);
  assert.doesNotMatch(form, /h-3 w-3 accent-amber-600/);
  assert.match(css, /input\.purchase-tax-toggle \{[\s\S]*?width: 16px; height: 16px/);
  assert.match(css, /input\.purchase-tax-toggle:checked \{ background: #b45309 !important/);
  assert.match(css, /input\.purchase-tax-toggle:checked::before \{ transform: scale\(1\)/);
  assert.match(css, /\.dark .*input\.purchase-tax-toggle:checked/);
});

test('Down key: same field below, last row new row + product search', () => {
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  const start = form.indexOf('Last row: Down creates a new row'); const down = form.slice(start - 200, form.indexOf('e.key === "ArrowUp"', start));
  assert.match(down, /adjacentRow\(rowIndex, 1\)/);
  assert.match(down, /focusOnField\(field, next\)/);
  assert.match(down, /addRowAndFocusProduct\(\)/);
  assert.doesNotMatch(down, /focusOnField\(field, newIndex\)/);
});


test('Settings Adv rate = row Adv% = bottom Adv % all, interchangeable + exceptions', async () => {
  const {
    settingsPurchaseAdvRate, syncAdvAfterRowEdit, markAdvExceptions,
    applyAdvRateToRows: applyAll,
  } = await import('../../resources/js/utils/purchaseTax.js');
  const settings = { enabled: true, purchaseRecord: true, shopAtl: true, atlRate: 0.5, nonAtlRate: 2.5 };
  assert.equal(settingsPurchaseAdvRate(settings, { atl_status: 'unknown' }), 0.5);
  assert.equal(settingsPurchaseAdvRate({ ...settings, shopAtl: false }, null), 2.5);
  assert.equal(settingsPurchaseAdvRate(settings, { atl_status: 'exempt' }), 0);
  assert.equal(settingsPurchaseAdvRate({ ...settings, enabled: false }, null), null);
  assert.equal(settingsPurchaseAdvRate({ ...settings, purchaseRecord: false }, null), null);

  const rows = [
    { product_id: 1, ...blankItemTax(), _tax_profile: blankItemTax() },
    { product_id: 2, ...blankItemTax(), _tax_profile: blankItemTax() },
  ];
  // Settings populates every row (bottom shows the same 0.5).
  const auto = applyAll(rows, settingsPurchaseAdvRate(settings, null), { preserveExceptions: true });
  assert.deepEqual(auto.map((r) => r.adv_tax_rate), [0.5, 0.5]);

  // Editing one of several rows = exception; bottom baseline stays 0.5,
  // and a later Settings/supplier auto-sync preserves the exception.
  const edited = auto.map((r, i) => (i === 1 ? { ...r, adv_tax_rate: 0 } : r));
  const synced = syncAdvAfterRowEdit(edited, 1, 0.5);
  assert.equal(synced.baselineRate, 0.5);
  assert.deepEqual(synced.items.map((r) => [r.adv_tax_rate, r._adv_exception]),
    [[0.5, false], [0, true]]);
  const resynced = applyAll(synced.items, 2.5, { preserveExceptions: true });
  assert.deepEqual(resynced.map((r) => r.adv_tax_rate), [2.5, 0]);
  // Explicit bottom apply-to-all clears the exception.
  assert.deepEqual(applyAll(synced.items, 0.5).map((r) => [r.adv_tax_rate, r._adv_exception]),
    [[0.5, false], [0.5, false]]);

  // Only row edited: bottom syncs to the row rate (interchangeable).
  const single = syncAdvAfterRowEdit([{ ...auto[0], adv_tax_rate: 1.5 }], 0, 0.5);
  assert.equal(single.baselineRate, 1.5);
  assert.equal(single.items[0]._adv_exception, false);
  // Edit making all rows share a rate: bottom syncs too.
  const allSame = syncAdvAfterRowEdit(
    synced.items.map((r, i) => (i === 0 ? { ...r, adv_tax_rate: 0 } : r)), 0, 0.5);
  assert.equal(allSame.baselineRate, 0);
  // Loaded differing rows: saved baseline marks the exception.
  assert.deepEqual(markAdvExceptions(edited, 0.5).map((r) => r._adv_exception), [false, true]);

  // Form wiring: Settings effect, row-edit sync, product precedence.
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  assert.match(form, /settingsPurchaseAdvRate\(advanceTaxSettings, selectedSupplier\)/);
  assert.match(form, /applyAdvAll\(settingsAdvRate, \{ source: "settings", preserveExceptions: true \}\)/);
  assert.match(form, /syncAdvAfterRowEdit\(newForm\.items, index, advAllAppliedRef\.current\)/);
  assert.match(form, /initializeAdvFromRows/);
  assert.doesNotMatch(form, /previewPurchaseAdvanceTax/);
});

test('prices display max 2 decimals, exact value kept until edited, bigger bold text', async () => {
  const { formatPriceDisplay } = await import('../../resources/js/utils/purchaseTax.js');
  assert.equal(formatPriceDisplay(24.69047619047619), '24.69');
  assert.equal(formatPriceDisplay(395.0000000006), '395.00');
  assert.equal(formatPriceDisplay(609.9999999999), '610.00');
  assert.equal(formatPriceDisplay(518.5), '518.50');
  assert.equal(formatPriceDisplay(''), '');
  assert.equal(formatPriceDisplay(0, { blankZero: true }), '');
  assert.equal(formatPriceDisplay(0), '0.00');

  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  const css = read('resources/css/app.css');
  // All six pack/unit price fields go through the 2dp display + draft.
  for (const f of ['pack_purchase_price','unit_purchase_price','pack_sale_price',
    'unit_sale_price','whole_sale_pack_price','whole_sale_unit_price']) {
    assert.ok(form.includes(`priceValue(i, "${f}"`), f);
    assert.ok(form.includes(`priceChange(i, "${f}"`), f);
    assert.ok(form.includes(`priceBlur(i, "${f}")`), f);
  }
  assert.doesNotMatch(form, /value=\{item\.(pack|unit|whole_sale)_[a-z_]*price/);
  // Draft keeps typing sane ("12."), blur returns to 2dp display.
  assert.match(form, /const \[priceDraft, setPriceDraft\] = useState\(null\)/);
  assert.match(form, /draft\?\.key === `\$\{index\}:\$\{field\}`/);
  // Avg/subtotal/margin already 2dp via formatResult.
  assert.match(form, /value=\{formatResult\(item\.avg_price\)\}/);
  assert.match(form, /value=\{formatResult\(item\.sub_total\)\}/);
  // Product column wider than the old 212 (214 after tax Rs columns),
  // total colgroup still fits 1280.
  assert.match(form, /<col style=\{\{ width: 214 \}\} \/>/);
  // Bigger, bolder, readable.
  assert.match(css, /\.purchase-entry, \.purchase-entry \* \{ font-weight: 400 !important; \}/);
  assert.match(css, /\.product-search-trigger input \{ font-size: 13\.5px !important; font-weight: 700 !important;/);
  assert.match(css, /input\[data-field="pack_purchase_price"\][\s\S]*?input\[data-field="pack_sale_price"\][\s\S]*?input\[data-field="whole_sale_pack_price"\] \{ font-size: 14px !important; font-weight: 700 !important; \}/);
  assert.match(css, /\.purchase-unit-input \{ font-size: 11px !important;/);
  assert.match(css, /\.purchase-subtotal-input \{ font-size: 13px !important;/);
});

test('tax cell % top Rs bottom interchangeable, totals/margin paisa-exact', async () => {
  const { taxRateFromAmount, formatTaxRateDisplay } =
    await import('../../resources/js/utils/purchaseTax.js');
  assert.equal(formatTaxRateDisplay(0.5), '0.5');
  assert.equal(formatTaxRateDisplay(18), '18');
  assert.equal(formatTaxRateDisplay(taxRateFromAmount(100, 7777.5)), '1.2858');
  assert.equal(taxRateFromAmount(50, 0), 0);

  // Edit Rs amount -> % derives -> recalc reproduces amount exactly.
  const base = {
    product_id: 1, pack_size: 1, pack_quantity: 15, unit_quantity: 15,
    pack_purchase_price: 518.5, unit_purchase_price: 518.5,
    pack_sale_price: 610, unit_sale_price: 610,
    whole_sale_pack_price: 610, whole_sale_unit_price: 610,
    ...blankItemTax(),
  }; // goods net = 7777.50
  const gstRate = taxRateFromAmount(100, 7777.5);
  const advRate = taxRateFromAmount(38.89, 7777.5);
  const footer = recalcFooter({
    items: [recalcItem({ ...base, gst_rate: gstRate, adv_tax_rate: advRate })],
    discount_percentage: 0,
  });
  assert.equal(footer.items[0].gst_amount, 100);
  assert.equal(footer.items[0].adv_tax_amount, 38.89);
  assert.equal(footer.gst_total, 100);
  assert.equal(footer.advance_tax_amount, 38.89);
  assert.equal(footer.total_amount, 7916.39); // 7777.50+100+38.89 once
  // Avg = (7777.50+100)/15 = 525.166.. -> 525.17; margin deducts
  // Adv/unit 38.89/15: (610-(525.1667+2.5927))/610 = 13.48%.
  assert.equal(footer.items[0].avg_price, 525.17);
  assert.equal(footer.items[0].margin, 13.48);

  // Edit % -> Rs calculates (existing path, amount bottom follows).
  const pct = recalcFooter({
    items: [recalcItem({ ...base, gst_rate: 18 })], discount_percentage: 0,
  });
  assert.equal(pct.items[0].gst_amount, 1399.95);

  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  const css = read('resources/css/app.css');
  // % top, Rs bottom in every tax cell; both editable drafts.
  assert.match(form, /purchase-tax-amount-line/);
  assert.match(form, /curBefore && curSym && <span aria-hidden="true">\{curSym\}<\/span>/);
  assert.match(form, /value=\{taxAmountValue\(i, def\.amountField/);
  assert.match(form, /value=\{taxRateValue\(i, def\.rateField/);
  // Amount edit converts via tax base and flags amount-authoritative;
  // save omits the rate so the server keeps the Rs amount exact.
  assert.match(form, /taxRateFromAmount\(value, base\)/);
  assert.match(form, /_tax_amount_edited/);
  assert.match(form, /delete item\[def\.rateField\]/);
  // Keyboard: Enter % -> next % (amount skipped), Enter Rs -> next %,
  // Shift+Enter Rs -> own %; Tab DOM order % -> Rs -> next %.
  assert.match(form, /TAX_AMOUNT_FIELDS\.includes\(field\)/);
  assert.match(form, /Enter on a tax amount resumes the % path/);
  const dom = [...form.matchAll(/data-field=(?:"([a-z_]+)"|\{def\.(rateField|amountField)\})/g)]
    .map((m) => m[1] || `def.${m[2]}`);
  const taxDom = dom.filter((f) => f.startsWith('def.'));
  assert.deepEqual(taxDom, ['def.rateField', 'def.amountField']);
  assert.match(css, /\.purchase-tax-amount-input \{/);
});

test('Enter Bonus -> tax % chain -> Sale -> Wholesale -> next row product', () => {
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  // One Enter path array drives both directions: Bonus -> first
  // visible tax % -> ... -> last tax -> Sale -> Wholesale -> next
  // row; Shift+Enter exact reverse (Sale -> last tax, first tax ->
  // Bonus). Hidden tax columns are simply absent from the path.
  assert.match(form, /Bonus -> first visible tax % -> \.\.\. -> last tax -> Sale ->/);
  assert.match(form, /if \(pos < path\.length - 1\) focusOnField\(path\[pos \+ 1\], rowIndex\);\s*else goToNextRowProduct\(rowIndex\);/);
  assert.match(form, /Exact reverse: Sale -> last tax, first tax -> Bonus/);
  assert.match(form, /focusOnField\(path\[pos - 1\], rowIndex\);/);
  // Tax amount Enter -> next tax % or Sale; Shift+Enter -> own %.
  assert.match(form, /Enter on a tax amount resumes the % path at the next tax, or/);
  assert.match(form, /else focusOnField\("pack_sale_price", rowIndex\);/);
  // Unit fields outside unit mode resume after their block:
  // unit bonus -> first tax/Sale, unit sale -> Wholesale/next row.
  assert.match(form, /unit bonus -> first tax \/ Sale,/);
  // Unit mode: qty -> purchase -> bonus -> exit to tax/Sale;
  // sale unit -> wholesale unit -> next row.
  assert.match(form, /else if \(field === "unit_bonus"\) \{\s*setUnitModeRow\(null\);/);
  assert.match(form, /field === "unit_sale_price" && hasWholesale/);
  // Tab tax % -> amount -> next tax % is DOM order in the cell, and
  // the whole tax zone precedes Sale in the row markup.
  const cell = form.slice(form.indexOf('purchase-tax-cell'), form.indexOf('Margin % with W.S. Margin'));
  assert.ok(cell.indexOf('def.rateField') < cell.indexOf('def.amountField'));
  assert.ok(form.indexOf('purchase-tax-cell') < form.indexOf('data-label="Sale P/U"'));
  // Colgroup + thead also put tax columns before Sale/Wholesale.
  const colgroup = form.slice(form.indexOf('<colgroup>'), form.indexOf('</colgroup>'));
  assert.ok(colgroup.indexOf('visibleTaxDefs.map') < colgroup.indexOf('hasWholesale ? 76'));
  const thead = form.slice(form.indexOf('<thead'), form.indexOf('</thead>'));
  assert.ok(thead.indexOf('visibleTaxDefs.map') < thead.indexOf('Sale P/U'));
  assert.ok(thead.indexOf('Bonus P/U') < thead.indexOf('visibleTaxDefs.map'));
});

test('speed: identity-preserving recalc, memoized rows, sync focus', () => {
  // Unchanged rows keep object identity through recalcFooter; only
  // the edited row is a new object (memoized rows skip re-render).
  const items = mockRows.map((row) => recalcItem({ ...blankItemTax(), ...row }));
  const first = recalcFooter({ items, discount_percentage: 0 });
  const second = recalcFooter({ items: first.items, discount_percentage: 0 });
  second.items.forEach((it, idx) => assert.equal(it, first.items[idx]));
  const edited = first.items.map((it, idx) => (idx === 1
    ? recalcItem({ ...it, pack_quantity: 11 }, 'pack_quantity') : it));
  const third = recalcFooter({ items: edited, discount_percentage: 0 });
  assert.notEqual(third.items[1], first.items[1]);
  [0, 2, 3, 4].forEach((idx) => assert.equal(third.items[idx], first.items[idx]));

  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  const css = read('resources/css/app.css');
  assert.match(form, /const PurchaseInvoiceRow = memo\(function PurchaseInvoiceRow/);
  assert.match(form, /purchaseRowPropsEqual/);
  assert.match(form, /apiRef\.current = \{/);
  assert.match(form, /const handleProductSelect = async \(index, val\)/);
  // Focus tracking is refs, not state (no grid re-render on focus).
  assert.match(form, /const currentFieldRef = useRef\("supplier"\)/);
  assert.doesNotMatch(form, /setCurrentField|setCurrentRowIndex/);
  // Synchronous focus+select; rAF only when target not yet in DOM.
  const focusFn = form.slice(form.indexOf('const focusOnField'), form.indexOf('const focusTaxField'));
  assert.doesNotMatch(focusFn, /setTimeout/);
  assert.match(focusFn, /requestAnimationFrame/);
  assert.match(form, /el\.focus\(\{ preventScroll: true \}\);\s*if \(typeof el\.select === "function"\) el\.select\(\);/);
  assert.doesNotMatch(form, /behavior: "smooth"/);
  // Off-screen rows skip layout/paint.
  assert.match(css, /tr\.invoice-repeater-row \{\s*content-visibility: auto;\s*contain-intrinsic-size: auto 48px;/);
});


test('tax amount prefix comes from Settings currency, never hardcoded Rs', () => {
  const form = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  assert.match(form, /import \{ useCurrency \} from "@\/context\/CurrencyContext\.jsx";/);
  assert.match(form, /const \{ currencySymbol, currencyPosition \} = useCurrency\(\);/);
  // No visible hardcoded Rs/Rs. left in the form (comments aside).
  const visible = form.split('\n').filter((l) => !/^\s*(\/\/|\{\/\*|\*)/.test(l)).join('\n');
  assert.doesNotMatch(visible, />Rs<|Rs\. \{|Rs ↓|% \/ Rs/);
  // Prefix before amount, suffix when Settings placement is "after".
  assert.match(form, /curBefore && curSym && <span aria-hidden="true">\{curSym\}<\/span>/);
  assert.match(form, /!curBefore && curSym && <span aria-hidden="true">\{curSym\}<\/span>/);
  // Header chip, titles and footer TOTAL follow the same symbol.
  assert.match(form, /\{curSym \|\| "Amt"\} ↓/);
  assert.match(form, /TOTAL \{curBefore && curSym/);
});

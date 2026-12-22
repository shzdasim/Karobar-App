import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const show = read('resources/js/pages/PurchaseInvoice/ShowTax.jsx');

// Column order must follow the form workflow: ... Disc Bonus Taxes
// Sale Wholesale Margin Avg SubTotal — taxes BEFORE Sale/Wholesale.
test('Show: tax columns come before Sale/Wholesale, after Bonus', () => {
  const table = show.slice(show.indexOf('invoice-repeater-table'));
  const thead = table.slice(table.indexOf('<thead'), table.indexOf('</thead>'));
  const order = [
    '>Product<', '>Batch<', '>Expiry<', 'Qty P/U', 'Purchase P/U', '>Disc%<',
    'Bonus P/U', 'PURCHASE_TAX_DEFS.map', 'Sale P/U', 'Wholesale P/U',
    'Margin/W.S.', 'Avg Cost', 'Sub Total',
  ];
  let last = -1;
  for (const label of order) {
    const idx = thead.indexOf(label);
    assert.ok(idx > last, `${label} out of order in Show thead`);
    last = idx;
  }
  // Body cells follow the same order.
  const tbody = table.slice(table.indexOf('<tbody>'), table.indexOf('</tbody>'));
  const bodyOrder = [
    'data-label="Bonus (Pack / Unit)"',
    'data-label={`${def.label} % / Amount`}',
    'data-label="Sale Price (Pack / Unit)"',
    'data-label="Wholesale Price (Pack / Unit)"',
    'data-label="Margin % / W.S. Margin %"',
    'data-label="Avg Cost"',
    'data-label="Sub Total"',
  ];
  last = -1;
  for (const label of bodyOrder) {
    const idx = tbody.indexOf(label);
    assert.ok(idx > last, `${label} out of order in Show tbody`);
    last = idx;
  }
});

test('Show: per-item tax cell shows % on top and exact amount under it', () => {
  assert.match(show, /className=\{`ps-tax-rate/);
  assert.match(show, /formatTaxRateDisplay\(cell\.rate\)/);
  assert.match(show, /className=\{`ps-tax-amount[\s\S]*?\}>\{cell\.amount\.toFixed\(2\)\}/);
  // Amount-edited rows: exact amount kept, % derived from the line net.
  assert.match(show, /rate = base > 0 \? \(amount \/ base\) \* 100 : 0/);
  // Legacy rows without snapshot fields show a dash, not invented zeros.
  assert.match(show, /cell\.legacy \? \(/);
  assert.match(show, /no per-item tax saved on this \(legacy\) invoice/);
});

test('Show: split totals footer Goods -Disc +GST +Further +Adv +FED -WHT = TOTAL', () => {
  const footer = show.slice(show.indexOf('aria-label="Invoice totals"'));
  const labels = [
    'Goods <b', '− Disc', '+ GST <b', '+ Further <b', '+ Adv <b',
    '+ FED <b', '− WHT <b', 'TOTAL {fmtCur(totalAmount)}',
  ];
  let last = -1;
  for (const label of labels) {
    const idx = footer.indexOf(label);
    assert.ok(idx > last, `${label} missing/out of order in Show totals footer`);
    last = idx;
  }
  // Invoice snapshot fields drive the split; Adv counted once via
  // advance_tax_amount; legacy tax only when no per-item tax exists.
  assert.match(show, /pick\("gst_amount", "gst_amount"\)/);
  assert.match(show, /pick\("further_amount", "further_amount"\)/);
  assert.match(show, /pick\("fed_amount", "fed_amount"\)/);
  assert.match(show, /pick\("wht_amount", "wht_amount"\)/);
  assert.match(show, /inv\?\.advance_tax_amount/);
  assert.match(show, /const legacyTax = hasItemTax \? 0 : to2\(inv\?\.tax_amount\)/);
});

test('Show: currency comes from Settings, never hardcoded', () => {
  assert.match(show, /import \{ useCurrency \} from "@\/context\/CurrencyContext\.jsx"/);
  assert.match(show, /const \{ currencySymbol, currencyPosition \} = useCurrency\(\)/);
  assert.doesNotMatch(show, /TOTAL Rs|Rs\. \{|PKR/);
});

test('Show: fits 1280 — fixed layout, no min-width forcing horizontal scroll', () => {
  assert.match(show, /invoice-repeater-table w-full lg:table-fixed/);
  assert.doesNotMatch(show, /lg:min-w-\[1(160|000)px\]/);
  assert.match(show, /\.purchase-show \.purchase-show-items \{ padding-inline: 6px; overflow-x: hidden; \}/);
  // Readable bigger/bold numbers.
  assert.match(show, /\.purchase-show \.ps-pack \{[^}]*font-size: 13\.5px !important; font-weight: 400 !important/);
  assert.match(show, /\.purchase-show \.ps-pack-price \{ font-size: 14px !important; font-weight: 700 !important; \}/);
  assert.match(show, /\.purchase-show \.ps-product-name \{[^}]*font-weight: 700 !important/);
  assert.match(show, /\.purchase-show \.ps-total-final \{ font-size: 14px !important; font-weight: 400 !important; \}/);
});

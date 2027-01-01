// Advance tax u/s 236H frontend (2026-12-14): pure preview maths
// (utils/advanceTax.js mirrors server), Formula charge/absorb totals,
// static wiring of Settings, wholesale/purchase forms, ATL fields,
// report tab. Retail/POS must carry no advance-tax UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseAdvanceTaxSettings,
  previewSaleAdvanceTax,
  previewPurchaseAdvanceTax,
  rateForAtl,
} from '../../resources/js/utils/advanceTax.js';
import { recalcFooter as saleFooter } from '../../resources/js/Formula/SaleInvoice.js';
import { recalcFooter as purchaseFooter } from '../../resources/js/Formula/PurchaseInvoice.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const settings = parseAdvanceTaxSettings({
  advance_tax_enabled: 1, advance_tax_shop_atl: 1,
  advance_tax_atl_rate: 0.5, advance_tax_non_atl_rate: 2.5,
  advance_tax_wholesale_mode: 'charge', advance_tax_purchase_record: 1,
});

test('settings parse defaults OFF, rates 0.5/2.5, charge default', () => {
  const d = parseAdvanceTaxSettings({});
  assert.equal(d.enabled, false);
  assert.equal(d.atlRate, 0.5);
  assert.equal(d.nonAtlRate, 2.5);
  assert.equal(d.wholesaleMode, 'charge');
  assert.equal(d.purchaseRecord, true);
});

test('ATL rates: atl 0.5, non_atl/unknown 2.5, exempt 0', () => {
  assert.equal(rateForAtl(settings, 'atl'), 0.5);
  assert.equal(rateForAtl(settings, 'non_atl'), 2.5);
  assert.equal(rateForAtl(settings, 'unknown'), 2.5);
  assert.equal(rateForAtl(settings, 'exempt'), 0);
});

test('sale preview charge/absorb/none/exempt/disabled exact', () => {
  const atl = previewSaleAdvanceTax({ settings, customer: { atl_status: 'atl' }, baseAmount: 8000 });
  assert.deepEqual([atl.amount, atl.rate, atl.mode], [40, 0.5, 'charge']);
  const nonAtl = previewSaleAdvanceTax({ settings, customer: { atl_status: 'non_atl' }, baseAmount: 8000 });
  assert.equal(nonAtl.amount, 200);
  const unknown = previewSaleAdvanceTax({ settings, customer: {}, baseAmount: 8000 });
  assert.equal(unknown.amount, 200);
  assert.equal(unknown.unknownAtl, true);
  const absorb = previewSaleAdvanceTax({ settings, customer: { atl_status: 'atl' }, baseAmount: 8000, requestedMode: 'absorb' });
  assert.equal(absorb.mode, 'absorb');
  assert.equal(absorb.amount, 40);
  assert.equal(previewSaleAdvanceTax({ settings, customer: { atl_status: 'exempt' }, baseAmount: 8000 }), null);
  assert.equal(previewSaleAdvanceTax({ settings: { ...settings, enabled: false }, customer: { atl_status: 'atl' }, baseAmount: 8000 }), null);
  const none = previewSaleAdvanceTax({ settings, customer: { atl_status: 'atl' }, baseAmount: 8000, requestedMode: 'none' });
  assert.equal(none.amount, 0);
});

test('purchase preview: shop ATL rate, explicit wins, exempt none', () => {
  assert.equal(previewPurchaseAdvanceTax({ settings, supplier: {}, baseAmount: 5000 }).amount, 25);
  assert.equal(previewPurchaseAdvanceTax({
    settings: { ...settings, shopAtl: false }, supplier: {}, baseAmount: 5000,
  }).amount, 125);
  const explicit = previewPurchaseAdvanceTax({ settings, supplier: {}, baseAmount: 5000, clientAmount: 31.5 });
  assert.equal(explicit.amount, 31.5);
  assert.equal(explicit.explicit, true);
  assert.equal(previewPurchaseAdvanceTax({ settings, supplier: { atl_status: 'exempt' }, baseAmount: 5000 }), null);
});

test('sale Formula: charge adds to total, absorb does not, retail inert', () => {
  const base = {
    items: [{ quantity: 100, price: 80, item_discount_percentage: 0 }],
    discount_percentage: '', discount_amount: '', tax_percentage: '', tax_amount: '',
    invoice_type: 'debit',
  };
  const charge = saleFooter({ ...base, advance_tax_rate: 0.5, advance_tax_mode: 'charge' });
  assert.equal(charge.advance_tax_amount, 40);
  assert.equal(charge.total, '8040');
  const absorb = saleFooter({ ...base, advance_tax_rate: 0.5, advance_tax_mode: 'absorb' });
  assert.equal(absorb.advance_tax_amount, 40);
  assert.equal(absorb.total, '8000');
  const retail = saleFooter({ ...base });
  assert.equal(retail.advance_tax_amount, 0);
  assert.equal(retail.total, '8000');
});

test('purchase Formula: advance tax in payable total', () => {
  const out = purchaseFooter({
    items: [{ sub_total: 5000 }], discount_percentage: 0, discount_amount: 0,
    tax_percentage: 0, tax_amount: 0, advance_tax_amount: 25,
  });
  assert.equal(out.total_amount, 5025);
  assert.equal(out.advance_tax_amount, 25);
});

test('wiring: settings card, wholesale line, purchase field, ATL fields, report', () => {
  assert.match(read('resources/js/pages/Setting.jsx'), /AdvanceTaxSetting/);
  assert.match(read('resources/js/components/settings/AdvanceTaxSetting.jsx'), /data-advance-tax-setting/);
  assert.match(read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx'), /Adv tax 236H/);
  assert.match(read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx'), /Adv Tax 236H/);
  assert.match(read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx'), /Adv Tax 236H/);
  assert.match(read('resources/js/pages/Customers/CustomerForm.jsx'), /atl_status/);
  assert.match(read('resources/js/pages/Suppliers/SupplierForm.jsx'), /atl_status/);
  assert.match(read('resources/js/pages/Reports/index.jsx'), /advance-tax/);
  assert.match(read('resources/js/pages/Reports/AdvanceTaxReport.jsx'), /data-advance-tax-report/);
  // Retail + POS carry no advance-tax UI.
  assert.doesNotMatch(read('resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx'), /advance_tax/);
  assert.doesNotMatch(read('resources/js/pages/SaleInvoice/BarcodePos.jsx'), /advance_tax/);
});

// Loyalty points frontend: pure maths (utils/loyalty.js) + static wiring
// of Settings, POS, retail/wholesale forms, customer page and reports.
// Contract: loyalty_* settings (also on sale-system), sale payload
// loyalty_redeem_points with total_receive = money only (redeem value
// reduces due, never counts as received), response loyalty
// {earned,redeemed,redeem_amount,balance}, GET /api/loyalty/customers/:id,
// GET /api/loyalty/report. Loyalty UI only shows when enabled.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseLoyaltySettings,
  parseExcludedCategoryIds,
  loyaltyMaxRedeemPoints,
  effectiveLoyaltyRedeemPoints,
  loyaltyRedeemValue,
  estimatedLoyaltyEarn,
  fillLoyaltyTemplate,
  loyaltyWhatsAppLink,
  normalizeWhatsAppPhone,
} from '../../resources/js/utils/loyalty.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const ON = parseLoyaltySettings({
  loyalty_enabled: 1,
  loyalty_earn_rs_per_point: 100,
  loyalty_point_value: 1,
  loyalty_expiry_months: 12,
  loyalty_min_redeem_points: 100,
  loyalty_max_redeem_percent: 50,
  loyalty_exclude_controlled: 1,
  loyalty_excluded_category_ids: '[3, 5]',
  loyalty_whatsapp_template: 'Hi {name}, {balance} pts = Rs. {value} at {shop}',
});

test('settings parse: flat loyalty_* fields, JSON category ids, booleans', () => {
  assert.equal(ON.enabled, true);
  assert.equal(ON.earnRsPerPoint, 100);
  assert.equal(ON.pointValue, 1);
  assert.equal(ON.minRedeemPoints, 100);
  assert.equal(ON.maxRedeemPercent, 50);
  assert.equal(ON.excludeControlled, true);
  assert.deepEqual(ON.excludedCategoryIds, [3, 5]);
  assert.deepEqual(parseExcludedCategoryIds('not json'), []);
  assert.deepEqual(parseExcludedCategoryIds([2, '2', 0, -1, 'x']), [2]);
  const off = parseLoyaltySettings({});
  assert.equal(off.enabled, false);
  assert.equal(parseLoyaltySettings({ loyalty: { enabled: true } }).enabled, true);
  assert.equal(parseLoyaltySettings({ loyalty_enabled: '0' }).enabled, false);
});

test('max redeem: balance, max-percent-of-bill and minimum all cap it', () => {
  // Bill 1000, 50% cap -> 500 pts max even with a huge balance.
  assert.equal(loyaltyMaxRedeemPoints({ balance: 5000, billTotal: 1000, settings: ON }), 500);
  // Balance caps below the percent cap.
  assert.equal(loyaltyMaxRedeemPoints({ balance: 250, billTotal: 1000, settings: ON }), 250);
  // Cap below the 100-pt minimum -> nothing redeemable.
  assert.equal(loyaltyMaxRedeemPoints({ balance: 5000, billTotal: 150, settings: ON }), 0);
  assert.equal(loyaltyMaxRedeemPoints({ balance: 90, billTotal: 1000, settings: ON }), 0);
  // Disabled / zero bill -> 0.
  assert.equal(loyaltyMaxRedeemPoints({ balance: 500, billTotal: 1000, settings: parseLoyaltySettings({}) }), 0);
  assert.equal(loyaltyMaxRedeemPoints({ balance: 500, billTotal: 0, settings: ON }), 0);
  // Point value Rs.2: 50% of Rs.1000 = Rs.500 = 250 pts.
  const two = { ...ON, pointValue: 2 };
  assert.equal(loyaltyMaxRedeemPoints({ balance: 5000, billTotal: 1000, settings: two }), 250);
  assert.equal(loyaltyRedeemValue(250, two), 500);
});

test('effective redeem: below minimum sends 0, above max clamps', () => {
  assert.equal(effectiveLoyaltyRedeemPoints(50, { balance: 5000, billTotal: 1000, settings: ON }), 0);
  assert.equal(effectiveLoyaltyRedeemPoints(9999, { balance: 5000, billTotal: 1000, settings: ON }), 500);
  assert.equal(effectiveLoyaltyRedeemPoints(300, { balance: 5000, billTotal: 1000, settings: ON }), 300);
  assert.equal(effectiveLoyaltyRedeemPoints(300, { billTotal: 1000, settings: parseLoyaltySettings({}) }), 0);
  assert.equal(estimatedLoyaltyEarn(1050, ON), 10);
  assert.equal(estimatedLoyaltyEarn(1050, parseLoyaltySettings({})), 0);
});

test('whatsapp template + staff-send link', () => {
  assert.equal(
    fillLoyaltyTemplate(ON.whatsappTemplate, { name: 'Ahmed', balance: 250, value: 250, shop: 'City Pharmacy' }),
    'Hi Ahmed, 250 pts = Rs. 250 at City Pharmacy'
  );
  assert.equal(normalizeWhatsAppPhone('0300-1234567'), '923001234567');
  assert.equal(normalizeWhatsAppPhone('+92 300 1234567'), '923001234567');
  const link = loyaltyWhatsAppLink('03001234567', 'Hi Ahmed');
  assert.equal(link, 'https://wa.me/923001234567?text=Hi%20Ahmed');
  assert.equal(loyaltyWhatsAppLink('', 'x'), null);
});

test('sale-system context exposes loyalty settings, disabled by default', () => {
  const ctx = read('resources/js/context/SaleSystemContext.jsx');
  assert.match(ctx, /parseLoyaltySettings\(data\)/);
  assert.match(ctx, /loyaltyEnabled: loyalty\.enabled/);
  assert.match(ctx, /loyalty: LOYALTY_DEFAULTS/);
});

test('settings: loyalty section in Settings Sales tab, all fields load + save', () => {
  const setting = read('resources/js/components/settings/settingsForm.js');
  const panel = read('resources/js/pages/Setting.jsx');
  const comp = read('resources/js/components/settings/LoyaltySetting.jsx');
  assert.match(panel, /<LoyaltySetting form=\{form\}/);
  // Inside the Settings Sales tab (one comprehensive Settings page).
  const saleBlock = panel.slice(panel.indexOf('activeTabMeta.id === "sales"'), panel.indexOf('activeTabMeta.id === "purchases"'));
  assert.match(saleBlock, /LoyaltySetting/);
  for (const f of [
    'loyalty_enabled', 'loyalty_earn_rs_per_point', 'loyalty_point_value',
    'loyalty_expiry_months', 'loyalty_min_redeem_points',
    'loyalty_max_redeem_percent', 'loyalty_exclude_controlled',
    'loyalty_excluded_category_ids', 'loyalty_whatsapp_template',
  ]) {
    assert.match(setting, new RegExp(`appendField\\(fd, fields, "${f}"`), `save ${f}`);
    assert.match(comp + setting, new RegExp(f), `field ${f}`);
  }
  assert.match(setting, /JSON\.stringify\(parseExcludedCategoryIds\(form\.loyalty_excluded_category_ids\)\)/);
  assert.match(comp, /\/api\/categories/);
  assert.match(comp, /\{name\}/);
});

test('shared LoyaltyRedeem: balance fetch, max button, hidden when disabled', () => {
  const comp = read('resources/js/components/LoyaltyRedeem.jsx');
  assert.match(comp, /if \(!settings\.enabled\) return null/);
  assert.match(comp, /\/api\/loyalty\/customers\/\$\{customerId\}/);
  assert.match(comp, /loyaltyMaxRedeemPoints/);
  assert.match(comp, />\s*Max/);
  assert.match(comp, /isWalkInCustomerName/);
  assert.match(comp, /Minimum redemption is/);
});

test('barcode POS: redeem reduces payable, total_receive stays money', () => {
  const pos = read('resources/js/pages/SaleInvoice/BarcodePos.jsx');
  assert.match(pos, /<LoyaltyRedeem/);
  assert.match(pos, /loyalty_redeem_points: totals\.loyaltyPoints > 0 \? totals\.loyaltyPoints : undefined/);
  // Insurance split: loyalty/credit pay the patient share only
  // (patientAmount == grandTotal when no policy is selected).
  assert.match(pos, /patient_amount: grandTotal/);
  assert.match(pos, /billTotal: patientAmount/);
  assert.match(pos, /netPayableAfterCredit = Math\.max\(0, patientAmount - creditApplied - loyaltyRedeemAmount\)/);
  assert.match(pos, /total_receive: totalReceive/);
  assert.match(pos, /data\?\.loyalty/);
  // Split / walk-in due checks count the redeem value toward the bill.
  assert.match(pos, /totalSplitPaid \+ creditToApply \+ totals\.loyaltyRedeemAmount/);
});

for (const [file, label] of [
  ['resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx', 'retail'],
  ['resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx', 'wholesale'],
]) {
  test(`${label} form: redeem box, due reduced, money-only total_receive`, () => {
    const src = read(file);
    assert.match(src, /<LoyaltyRedeem/);
    // Insurance split: loyalty pays the patient share only
    // (patientAmount == billTotal when no policy is selected), and
    // every total_receive recalc goes through moneyDueForTotal so the
    // insurer share can never leak back into money received.
    assert.match(src, /patient_amount: billTotal/);
    assert.match(src, /billTotal: patientAmount/);
    assert.match(src, /payableAfterLoyalty = Math\.max\(0, patientAmount - loyaltyRedeemAmount\)/);
    assert.match(src, /const moneyDueForTotal = \(totalNum, loyaltyAmt = loyaltyRedeemAmount\) =>/);
    assert.doesNotMatch(src, /total_receive[^\n]*Math\.round\(Number\((?:next|updated|afterFooter)\.total/);
    assert.match(src, /remainingDue = Math\.max\(0, payableAfterLoyalty - Math\.round\(Number\(form\.total_receive/);
    assert.match(src, /loyalty_redeem_points: loyaltySubmitPoints > 0 \? loyaltySubmitPoints : undefined/);
    // Debit total_receive sent is bill minus redeem value (money only).
    assert.match(src, /total_receive: form\.invoice_type !== "credit" \? String\(recvNum\) : form\.total_receive/);
    assert.match(src, /Math\.max\(0, submitSplit\.patient_amount - loyaltySubmitAmount\)/);
    // No redemption when editing an existing invoice.
    assert.match(src, /saleId \|\| isWalkInCustomerName/);
    assert.match(src, /\{!saleId && \(/);
    assert.match(src, /res\.data\.loyalty/);
  });
}

test('customer page: balance/history card + whatsapp staff-send, enabled only', () => {
  const show = read('resources/js/pages/Customers/Show.jsx');
  const card = read('resources/js/components/LoyaltyCustomerCard.jsx');
  assert.match(show, /<LoyaltyCustomerCard customer=\{customer\} \/>/);
  assert.match(card, /if \(!loyalty\.enabled \|\| !customer\) return null/);
  assert.match(card, /\/api\/loyalty\/customers\/\$\{customerId\}/);
  assert.match(card, /data\?\.ledger/);
  assert.match(card, /loyaltyWhatsAppLink\(phone, message\)/);
  assert.match(card, /fillLoyaltyTemplate\(settings\.whatsappTemplate/);
});

test('reports: loyalty liability tab only when enabled', () => {
  const idx = read('resources/js/pages/Reports/index.jsx');
  const rep = read('resources/js/pages/Reports/LoyaltyReport.jsx');
  assert.match(idx, /key: 'loyalty'.*loyaltyOnly: true/);
  assert.match(idx, /!r\.loyaltyOnly \|\| loyaltyEnabled/);
  assert.match(idx, /activeKey === 'loyalty' && loyaltyEnabled/);
  assert.match(rep, /\/api\/loyalty\/report/);
  assert.match(rep, /liability_points/);
  assert.match(rep, /liability_value/);
  assert.match(rep, /top_customers/);
  assert.match(rep, /expiring_soon/);
});

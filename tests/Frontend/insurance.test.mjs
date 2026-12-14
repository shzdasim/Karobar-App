// Insurance / TPA frontend (gap #7): pure split maths
// (utils/insurance.js, mirrors the server exactly) + static wiring of
// Settings, POS, retail/wholesale forms, customer pages and the
// Insurance page/route/nav. Contract: insurance_enabled setting (also
// on sale-system), sale payload insurance_policy_id / pre_auth_no /
// claim_no with total_receive = patient money only, claim lifecycle
// endpoints under /api/insurance. UI hidden when disabled.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  insuranceSplit,
  isPolicyValidOn,
  agingBucket,
  parseInsuranceSettings,
  CLAIM_STATUSES,
  CLAIM_STATUS_LABELS,
} from '../../resources/js/utils/insurance.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('split exact: patient + insurer = total on odd amounts', () => {
  for (const [total, copay] of [[100, 33], [15, 50], [999, 20], [1, 50], [333, 33.33], [7, 15]]) {
    const s = insuranceSplit(total, { copay_percent: copay });
    assert.equal(Math.round((s.patient_amount + s.insurer_amount) * 100), total * 100,
      `${total} @ ${copay}%`);
  }
  const s100 = insuranceSplit(100, { copay_percent: 33 });
  assert.equal(s100.patient_amount, 33);
  assert.equal(s100.insurer_amount, 67);
  assert.equal(s100.capped_by, null);
  assert.equal(insuranceSplit(15, { copay_percent: 50 }).patient_amount, 7.5);
});

test('split caps: per-claim then annual, excess moves to patient', () => {
  const capped = insuranceSplit(1000, { copay_percent: 20, per_claim_cap: 500 });
  assert.equal(capped.insurer_amount, 500);
  assert.equal(capped.patient_amount, 500);
  assert.equal(capped.capped_by, 'per_claim_cap');
  const annual = insuranceSplit(1000, { copay_percent: 20, annual_remaining: 200 });
  assert.equal(annual.insurer_amount, 200);
  assert.equal(annual.patient_amount, 800);
  assert.equal(annual.capped_by, 'annual_cap');
});

test('split 0% and 100% co-pay', () => {
  assert.equal(insuranceSplit(200, { copay_percent: 0 }).patient_amount, 0);
  assert.equal(insuranceSplit(200, { copay_percent: 0 }).insurer_amount, 200);
  assert.equal(insuranceSplit(200, { copay_percent: 100 }).patient_amount, 200);
  assert.equal(insuranceSplit(200, { copay_percent: 100 }).insurer_amount, 0);
  assert.equal(insuranceSplit(200, null).patient_amount, 200);
  assert.equal(insuranceSplit(200, null).insurer_amount, 0);
});

test('policy validity window + active flags', () => {
  const policy = { is_active: true, payer_is_active: true, valid_from: '2026-01-01', valid_to: '2026-12-31' };
  assert.equal(isPolicyValidOn(policy, '2026-06-15'), true);
  assert.equal(isPolicyValidOn(policy, '2025-12-31'), false);
  assert.equal(isPolicyValidOn(policy, '2027-01-01'), false);
  assert.equal(isPolicyValidOn({ ...policy, is_active: false }, '2026-06-15'), false);
  assert.equal(isPolicyValidOn({ ...policy, payer_is_active: false }, '2026-06-15'), false);
});

test('aging buckets + settings parse', () => {
  const today = new Date().toISOString().slice(0, 10);
  const daysAgo = (n) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - n);
    return d.toISOString().slice(0, 10);
  };
  assert.equal(agingBucket(today), '0-30');
  assert.equal(agingBucket(daysAgo(45)), '31-60');
  assert.equal(agingBucket(daysAgo(75)), '61-90');
  assert.equal(agingBucket(daysAgo(120)), '90+');
  assert.equal(parseInsuranceSettings({ insurance_enabled: 1 }).enabled, true);
  assert.equal(parseInsuranceSettings({}).enabled, false);
});

test('lifecycle labels cover every status', () => {
  assert.deepEqual(CLAIM_STATUSES, ['draft', 'pending', 'submitted', 'approved',
    'partially_paid', 'paid', 'rejected', 'cancelled']);
  for (const status of CLAIM_STATUSES) {
    assert.ok(CLAIM_STATUS_LABELS[status], status);
  }
  const page = read('resources/js/pages/Insurance/index.jsx');
  assert.ok(!page.includes("to: 'paid'"), 'paid reached via payment only');
});

test('wiring: settings toggle default-off surface + sale-system flag', () => {
  const setting = read('resources/js/components/settings/InsuranceSetting.jsx');
  assert.match(setting, /insurance_enabled/);
  assert.match(setting, /\/insurance/);
  const settingPage = read('resources/js/pages/Setting.jsx');
  assert.match(settingPage, /<InsuranceSetting/);
  const ctx = read('resources/js/context/SaleSystemContext.jsx');
  assert.match(ctx, /insuranceEnabled/);
  assert.match(ctx, /parseInsuranceSettings/);
});

test('wiring: POS + retail + wholesale send policy, patient money only', () => {
  for (const file of [
    'resources/js/pages/SaleInvoice/BarcodePos.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx',
  ]) {
    const src = read(file);
    assert.match(src, /InsuranceSplitSelect/, file);
    assert.match(src, /insurance_policy_id/, file);
    assert.match(src, /insurance_pre_auth_no/, file);
    assert.match(src, /insurance_claim_no/, file);
  }
  const selector = read('resources/js/components/InsuranceSplitSelect.jsx');
  assert.match(selector, /insuranceEnabled/);
  assert.match(selector, /No insurance — patient pays full/);
  assert.match(selector, /Patient co-pay/);
  assert.match(selector, /share \(claim\)/);
});

test('wiring: insurance page, route, nav, customer policies', () => {
  const page = read('resources/js/pages/Insurance/index.jsx');
  for (const needle of ['/api/insurance/claims', '/api/insurance/payers',
    '/api/insurance/report', '/payments', 'Aging report', 'Record insurer payment']) {
    assert.ok(page.includes(needle), needle);
  }
  const routes = read('resources/js/routes/index.jsx');
  assert.match(routes, /path="\/insurance"/);
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /\/insurance/);
  assert.match(sidebar, /Insurance \/ TPA/);
  for (const file of [
    'resources/js/pages/Customers/Show.jsx',
    'resources/js/pages/Customers/Edit.jsx',
  ]) {
    assert.match(read(file), /InsurancePoliciesCard/, file);
  }
  const card = read('resources/js/components/InsurancePoliciesCard.jsx');
  assert.match(card, /insuranceEnabled/);
  assert.match(card, /\/api\/insurance\/customers\//);
});

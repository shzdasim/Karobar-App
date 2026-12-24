import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const smart = require('../src/services/purchaseOcr/smartOcr.js');

const GB = 1024 ** 3;
test('RAM gate: <8GB unavailable, low free skipped, enough free ok', () => {
  assert.equal(smart.ramGate(4 * GB, 3 * GB).ok, false);
  assert.equal(smart.ramGate(16 * GB, 2 * GB).ok, false);
  assert.equal(smart.ramGate(16 * GB, 8 * GB).ok, true);
});

test('exception only: exact total never triggers, mismatch does', () => {
  const base = { rows: [{ invoice_name: 'X' }], invoice: { total: 4428 },
    totals: { net: 4406.36, adv: 22.04, adv_in_net: false, special_total_matched: false },
    warnings: [] };
  assert.equal(smart.needsSmartHelp(base), false);
  assert.equal(smart.needsSmartHelp({ ...base, totals: { ...base.totals, net: 8726.36 } }), true);
  assert.equal(smart.needsSmartHelp({ ...base, rows: [] }), true);
  assert.equal(smart.needsSmartHelp({ ...base, invoice: { total: null },
    totals: { net: 1, adv: 0 } }), false);
});

test('Hafiz OTSL candidates attach as special prices only', () => {
  const text = [
    'Sr<fcel>Description<fcel>Pack<fcel>Rate<fcel>Net Value<nl>',
    '4<fcel>SHINE-D INJ<fcel>51.00<fcel>1*S<fcel>170.00<fcel>1700.00<nl>',
    '6<fcel>PD-CRAN SACHET<fcel>90.00<fcel>1*S<fcel>340.00<fcel>1020.00<nl>',
  ].join('\n');
  const smartRows = smart.parseSmartCandidates(text);
  assert.equal(smartRows.length, 2);
  const parsed = [
    { invoice_name: 'SHINE-D INJ', tp: 170, qty: 10, bonus: 0, amount: 1700, net: 1700, flags: [] },
    { invoice_name: 'PD-CRAN SACHET', tp: 340, qty: 3, bonus: 0, amount: 1020, net: 1020, flags: [] },
  ];
  assert.equal(smart.attachCandidates(parsed, smartRows), 2);
  assert.ok(parsed[0].special_prices.includes(51));
  assert.ok(parsed[1].special_prices.includes(90));
  assert.equal(parsed[0].tp, 170); // printed rate untouched; solver decides
});

test('manifest sizes and download total', () => {
  assert.equal(smart.MODEL_FILES.length, 2);
  assert.equal(smart.DOWNLOAD_BYTES, 529106816 + 901017536);
  for (const f of smart.MODEL_FILES) assert.match(f.sha256, /^[a-f0-9]{64}$/);
});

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
  assert.ok(parsed[0].smart_prices.includes(51));
  assert.ok(parsed[1].smart_prices.includes(90));
  assert.equal(parsed[0].tp, 170); // printed rate untouched; solver decides
});

test('manifest sizes and download total', () => {
  assert.equal(smart.MODEL_FILES.length, 2);
  assert.equal(smart.DOWNLOAD_BYTES, 529106816 + 901017536);
  for (const f of smart.MODEL_FILES) assert.match(f.sha256, /^[a-f0-9]{64}$/);
});

test('candidate filter: serial/batch/expiry/qty/pack/strength numbers never attach', () => {
  // Sameel 0118253 Caricef: batch 283P059 must not become price 283.
  const parsed = [
    { invoice_name: '2Sum 2g Injection 2G', tp: 527, qty: 3, bonus: 0, pack: null,
      batch: '016P107', expiry: '10-28', amount: 1581, net: 1581, special_prices: [], flags: [] },
    { invoice_name: 'Caricef DS Suspension', tp: 344.25, qty: 1, bonus: 0, pack: null,
      batch: '283P059', expiry: '7-28', amount: 344.25, net: 345.97, special_prices: [36], flags: [] },
  ];
  const smartRows = [
    { name: '170/2Sum 2g Injection 2G', numbers: [1, 16, 107, 1, 10, 2028, 3, 527, 1581, 1588.91] },
    { name: '023/Caricef DS Suspension', numbers: [2, 283, 59, 1, 7, 2028, 1, 344.25, 345.97] },
  ];
  assert.equal(smart.attachCandidates(parsed, smartRows), 0);
  assert.deepEqual(parsed[1].smart_prices || [], []);
});

test('candidate filter: Hafiz structural numbers dropped, real deal kept', () => {
  const parsed = [
    { invoice_name: 'SHINE-D INJ', tp: 170, qty: 30, bonus: 0, batch: '26J029',
      expiry: '8-28', amount: 5100, net: 5100, special_prices: [51], flags: [] },
    { invoice_name: 'NEOPRAD 50MG TAB', tp: 391, qty: 1, bonus: 0, batch: '054139',
      expiry: '7-28', amount: 391, net: 391, special_prices: [], flags: [] },
    { invoice_name: 'CESTONIL PLUS 120ML SYP', tp: 257.13, qty: 2, bonus: 0,
      batch: '061525', expiry: '10-28', amount: 514.26, net: 514.26,
      special_prices: [], bonus_candidates: [1], flags: [] },
  ];
  const smartRows = [
    { name: 'SHINE-D INJ', numbers: [10, 51, 1, 26, 29, 2028, 8, 30, 170, 1700] },
    { name: 'NEOPRAD 50MG TAB', numbers: [3, 20, 54139, 2028, 7, 30, 391] },
    { name: 'CESTONIL PLUS 120ML SYP', numbers: [2, 1, 120, 61525, 2028, 10, 30, 257.13] },
  ];
  assert.equal(smart.attachCandidates(parsed, smartRows), 0);
  // A genuine unexplained deal amount still attaches (decimal money
  // rescues a structural integer; bare plausible integer attaches).
  const p2 = [{ invoice_name: 'XYZ TAB', tp: 170, qty: 10, bonus: 0, batch: 'A1',
    expiry: '8-28', amount: 1700, net: 1700, special_prices: [], flags: [] }];
  assert.equal(smart.attachCandidates(p2,
    smart.parseSmartCandidates('1<fcel>XYZ TAB<fcel>51.00<fcel>170.00<nl>')), 1);
  assert.deepEqual(p2[0].smart_prices, [51]);
  const p3 = [{ invoice_name: 'XYZ TAB', tp: 170, qty: 10, bonus: 0, batch: 'A1',
    expiry: '8-28', amount: 1700, net: 1700, special_prices: [], flags: [] }];
  assert.equal(smart.attachCandidates(p3,
    smart.parseSmartCandidates('1<fcel>XYZ TAB<fcel>20.00<fcel>170.00<nl>')), 1);
  assert.deepEqual(p3[0].smart_prices, [20]);
});

test('solver: Smart candidate picked only on exact total or very close saved', () => {
  const { applySpecialPrices } = require('../src/services/purchaseOcr/specialPrices.js');
  const mk = (smartPrices, savedPrice) => ({ row: { qty: 10, tp: 170, amount: 1700,
    net: 1700, bonus: 0, special_prices: [], smart_prices: smartPrices, flags: [] },
    product: savedPrice ? { pack_size: 1, pack_purchase_price: savedPrice } : null });
  // Exact total proves Smart 51.
  const a = mk([51], null);
  const ra = applySpecialPrices([a], { invoiceTotal: 510 });
  assert.equal(a.row.tp, 51); assert.equal(ra.totalMatched, true); assert.equal(ra.partial, false);
  // Partial match with Smart candidate: never picked.
  const b = mk([51, 2, 7], null);
  applySpecialPrices([b], { invoiceTotal: 900 });
  assert.equal(b.row.tp, 170);
  // Saved-price fallback: 51 vs saved 50 (2%) picks; vs saved 65 (22%) does not.
  const c = mk([51], 50); applySpecialPrices([c], {}); assert.equal(c.row.tp, 51);
  const d = mk([51], 65); applySpecialPrices([d], {}); assert.equal(d.row.tp, 170);
  // Lone Smart candidate with no saved/total proof: not guessed.
  const e = mk([51], null); applySpecialPrices([e], {}); assert.equal(e.row.tp, 170);
});

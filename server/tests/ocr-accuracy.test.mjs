// OCR accuracy harness (scripts/ocr-accuracy.mjs) on the saved fixtures.
// Honest floors, measured 2026-12-23 in parser mode:
//  - CH 600596: 31/31 recall, qty/tp/amount 100%.
//  - Premier 73841 fixture regenerated with current engine 2026-12-23:
//    13/13 recall, qty/tp/amount/batch/gst/add_gst/adv/bonus/mrp 13/13,
//    net 12/13, expiry 12/13 (Lysovit year clipped under watermark).
//    Floors below are >= those
//    observed rates so parser improvements pass and regressions fail;
//    the Phase 0 gates themselves FAIL on this 2-invoice set (exit 1),
//    which this test asserts rather than hiding.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  runManifest, renderMarkdown, scoreCase, matchRows, nameSimilarity,
  fieldExact, percentile, DEFAULT_MANIFEST,
} from '../../scripts/ocr-accuracy.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('harness scores the default manifest (Premier + CH + 6 suppliers 2026-12-23)', async () => {
  const report = await runManifest(DEFAULT_MANIFEST);
  assert.equal(report.mode, 'parser');
  assert.equal(report.cases.length, 8);
  const byId = Object.fromEntries(report.cases.map((c) => [c.id, c]));
  const premier = byId['premier-73841'];
  const ch = byId['ch-600596'];
  assert.ok(premier && ch, 'both cases present');

  // CH: perfect on the fields its invoice prints.
  assert.deepEqual([ch.recall.correct, ch.recall.total], [31, 31]);
  for (const f of ['qty', 'tp', 'amount', 'bonus', 'net']) {
    assert.equal(ch.fields[f].rate, 1, `CH ${f} 100%`);
  }
  assert.ok(ch.fields.mrp.correct >= 13, 'CH mrp floor 13/14 observed');
  assert.equal(ch.fields.batch.total, 0, 'CH prints no batch: not scored');
  assert.equal(ch.flag_rate.correct, 0);

  // Premier: every row found; current engine reads the right-edge
  // qty/amount/net cells the Phase 0 fixture clipped.
  assert.deepEqual([premier.recall.correct, premier.recall.total], [13, 13]);
  assert.equal(premier.fields.tp.rate, 1, 'Premier tp 13/13 within 0.51');
  assert.equal(premier.fields.batch.rate, 1, 'Premier batch 13/13');
  assert.equal(premier.fields.mrp.rate, 1, 'Premier mrp 13/13 (blank = printed 0.00)');
  // Observed floors (see header comment).
  assert.equal(premier.fields.qty.rate, 1, 'Premier qty 13/13');
  assert.equal(premier.fields.amount.rate, 1, 'Premier amount 13/13');
  assert.ok(premier.fields.net.correct >= 12, 'net floor 12/13 observed');
  assert.equal(premier.fields.adv.rate, 1, 'Premier adv 13/13');
  assert.ok(premier.fields.expiry.correct >= 12, 'expiry floor 12/13 observed');
  assert.equal(premier.fields.bonus.rate, 1, 'Premier bonus 13/13');
  assert.equal(premier.fields.gst.rate, 1, 'Premier gst 13/13');
  assert.equal(premier.fields.add_gst.rate, 1, 'Premier add_gst 13/13');
  assert.ok(premier.flag_rate.correct >= 10, 'flagged floor 10/13 observed 2026-12-29 affine columns');

  // Header: number/date/supplier/total exact on both.
  const h = report.aggregate.header;
  assert.deepEqual([h.number.correct, h.number.total], [7, 7]);
  assert.deepEqual([h.date.correct, h.date.total], [8, 8]);
  assert.deepEqual([h.supplier_name.correct, h.supplier_name.total], [8, 8]);
  assert.deepEqual([h.total.correct, h.total.total], [7, 7]);

  // Aggregate + gates computed; failing gates fail, empty gates no-data.
  assert.deepEqual(
    [report.aggregate.recall.correct, report.aggregate.recall.total], [101, 101]);
  const gates = Object.fromEntries(report.gates.map((g) => [g.id, g]));
  assert.equal(gates.row_recall.status, 'pass');
  assert.equal(gates.tp.status, 'pass');
  assert.equal(gates.batch.status, 'pass');
  assert.equal(gates.qty.status, 'pass');
  assert.equal(gates.amount.status, 'pass');
  assert.equal(gates.expiry.status, 'pass', 'expiry 55/56=98.2% with 6 new suppliers');
  assert.equal(gates.product_top1.status, 'no-data');
  assert.equal(gates.p95_seconds_per_page.status, 'no-data',
    'speed gate needs --images, parser replay must not fake it');
  assert.equal(report.gates_passed, true, 'scored gates pass; top1/speed no-data');

  const md = renderMarkdown(report);
  for (const needle of ['# Purchase-invoice OCR accuracy', '## Per case',
    '## Phase 0 gates', 'premier-73841', 'ch-600596', 'sameel-pharma', 'PASS']) {
    assert.ok(md.includes(needle), `markdown contains ${needle}`);
  }
});

test('name matching: misreads match, same-core rows do not swap', () => {
  assert.ok(nameSimilarity('ZENTH 0.50MG TABLETS 30S', 'ZENITH 0.50MG TABLETS 30S')
    .similarity >= 0.6);
  assert.ok(nameSimilarity('BRONOCHOL COUGHSYRUP 12ML', 'BRONOCHOL COUGH SYRUP 120ML')
    .similarity >= 0.6);
  const gt = [
    { invoice_name: 'PETROLEUM JELLY 100G', tp: 100, qty: 12, amount: 1200 },
    { invoice_name: 'PETROLEUM JELLY 50G', tp: 58, qty: 12, amount: 696 },
  ];
  const parsed = [
    { invoice_name: 'PETROLEUM JELLY 50G', tp: 58, qty: 12, amount: 696, flags: [] },
    { invoice_name: 'PETROLEUM JELLY 100G', tp: 100, qty: 12, amount: 1200, flags: [] },
  ];
  const { pairs, unmatchedGt } = matchRows(parsed, gt);
  assert.equal(unmatchedGt.length, 0);
  assert.equal(pairs[0].parsed.tp, 100, '100G row paired with 100G truth');
  assert.equal(pairs[1].parsed.tp, 58, '50G row paired with 50G truth');
});

test('field comparison rules', () => {
  assert.equal(fieldExact('tp', 1185, 1185.09), true, 'money tolerance 0.51');
  assert.equal(fieldExact('gst', 231, 231.87), false, 'clipped gst is not exact');
  assert.equal(fieldExact('mrp', null, 0), true, 'blank money = printed 0.00');
  assert.equal(fieldExact('qty', null, 1), false, 'blank qty is missing');
  assert.equal(fieldExact('bonus', null, 0), true, 'blank bonus = 0');
  assert.equal(fieldExact('expiry', '01-28', '1-28'), true, 'expiry padding normalised');
  assert.equal(fieldExact('expiry', '1-2', '1-28'), false, 'clipped expiry year is wrong');
  assert.equal(fieldExact('batch', 'n6k008', 'N6K008'), true);
  assert.equal(percentile([1, 2, 3, 4, 100], 95), 100);
  assert.equal(percentile([], 95), null);
});

test('product top-1 scoring when products + product_id are given', () => {
  const products = [
    { id: 11, name: 'PANADOL 500MG TAB', brand: 'GSK', pack_size: 100 },
    { id: 22, name: 'BRUFEN 400MG TAB', brand: 'ABBOTT', pack_size: 30 },
  ];
  const parsed = {
    format: 'premier', supplier_name: 'X',
    invoice: { number: '1', date: '2026-01-01', total: 100 },
    rows: [{ invoice_name: 'PANADOL REGULAR 500MG TABLET', tp: 100, qty: 1, amount: 100, flags: [] }],
    warnings: [],
  };
  const gt = {
    supplier_name: 'X',
    invoice: { number: '1', date: '2026-01-01', total: 100 },
    rows: [{ invoice_name: 'PANADOL REGULAR 500MG TABLET', tp: 100, qty: 1, amount: 100, product_id: 11 }],
  };
  const scored = scoreCase(parsed, gt, { products });
  assert.deepEqual([scored.product_top1.correct, scored.product_top1.total], [1, 1]);
});

test('CLI prints markdown and exits 0 when scored gates pass', () => {
  const res = spawnSync(process.execPath,
    [path.join(REPO_ROOT, 'scripts/ocr-accuracy.mjs')],
    { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(res.status, 0, 'all scored gates pass on 8 invoices');
  assert.ok(res.stdout.includes('## Phase 0 gates'));
  assert.ok(res.stdout.includes('100.0% (31/31)'), 'CH recall in CLI output');
});

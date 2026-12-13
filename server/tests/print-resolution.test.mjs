// Central template resolution (corrective pass item 4): every print
// entry point resolves paper+template through printResolution; unknown
// template is a loud 422, never silent fallback; no embedded
// auto window.print() scripts in server-rendered print pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolvePrintRequest, PrintResolutionError } = require('../src/services/printResolution.js');
const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

const customSetting = {
  printer_type: 'thermal',
  thermal_template: 'custom:city',
  a4_template: 'detailed',
  print_custom_templates_json: JSON.stringify([
    { id: 'custom:city', name: 'City', base: 'compact', options: { headerStyle: 'band' } },
  ]),
};

test('Settings default (incl. custom) resolves centrally', () => {
  const r = resolvePrintRequest(customSetting, {});
  assert.equal(r.paper, 'thermal');
  assert.equal(r.template, 'custom:city');
  assert.equal(r.customTemplate.base, 'compact');
  const a4 = resolvePrintRequest(customSetting, { paper: 'a4' });
  assert.equal(a4.template, 'detailed');
});

test('explicit template override + unknown template loud 422', () => {
  assert.equal(resolvePrintRequest(customSetting, { template: 'bold' }).template, 'bold');
  assert.throws(() => resolvePrintRequest(customSetting, { template: 'nope' }), PrintResolutionError);
  assert.throws(() => resolvePrintRequest(customSetting, { template: 'custom:gone' }), /no longer exists/);
  assert.throws(() => resolvePrintRequest(customSetting, { paper: 'legal' }), PrintResolutionError);
});

test('all document entry points use the resolution service', () => {
  for (const f of [
    'server/src/routes/printPreviews.js',
    'server/src/routes/saleInvoices.js',
    'server/src/routes/purchaseInvoices.js',
    'server/src/routes/purchaseOrders.js',
    'server/src/routes/misc.js',
    'server/src/routes/customerLedger.js',
    'server/src/routes/supplierLedger.js',
  ]) {
    assert.match(readSrc(f), /printResolution/, f);
    assert.match(readSrc(f), /resolveOrSend|resolvePrintRequest/, f);
  }
});

test('no server print page auto-prints itself', () => {
  for (const f of [
    'server/src/routes/customerLedger.js',
    'server/src/routes/supplierLedger.js',
    'server/src/routes/pharmacyClinical.js',
  ]) {
    assert.doesNotMatch(readSrc(f), /window\.print\s*\(/, f);
  }
});

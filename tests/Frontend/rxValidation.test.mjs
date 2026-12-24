// Server-side Rx validation frontend wiring (gap #3): shared modal on
// retail, wholesale and Barcode POS; 422 requires_rx_override retries
// with doctor/patient/prescription or audited manager override.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('RxValidationModal collects details or override with reason', () => {
  const modal = read('resources/js/components/RxValidationModal.jsx');
  assert.match(modal, /Prescription Details Required/);
  assert.match(modal, /doctor_name/);
  assert.match(modal, /patient_name/);
  assert.match(modal, /prescription_no/);
  assert.match(modal, /rx_override: true/);
  assert.match(modal, /rx_override_reason/);
  assert.match(modal, /rx_override_pin/);
  assert.match(modal, /CONTROLLED/);
});

for (const page of [
  'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
  'resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx',
  'resources/js/pages/SaleInvoice/BarcodePos.jsx',
]) {
  test(`${path.basename(page)} surfaces server Rx block`, () => {
    const src = read(page);
    assert.match(src, /RxValidationModal/);
    assert.match(src, /requires_rx_override/);
    assert.match(src, /setRxPrompt/);
  });
}

test('Rx enforcement setting: off default, warn, enforce in pharmacy settings', () => {
  const setting = read('resources/js/components/settings/PharmacyClinicalSetting.jsx');
  assert.match(setting, /Prescription \(Rx\) Enforcement/);
  assert.match(setting, /Off \(default\)/);
  assert.match(setting, /rx_enforcement_mode/);
  const page = read('resources/js/components/settings/settingsForm.js');
  assert.match(page, /rx_enforcement_mode: "off"/);
  const ctx = read('resources/js/context/SaleSystemContext.jsx');
  assert.match(ctx, /rxEnforcementMode/);
  for (const f of ['SaleInvoiceRetailForm.jsx','SaleInvoiceWholesaleForm.jsx','BarcodePos.jsx']) {
    assert.match(read(`resources/js/pages/SaleInvoice/${f}`), /rx_warning/);
  }
});

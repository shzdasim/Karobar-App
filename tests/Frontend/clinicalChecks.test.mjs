// Clinical checks frontend (gap #6): settings mode + interaction rules,
// customer allergy profile, product clinical fields, and the sale-time
// warn/enforce wiring on retail, wholesale and Barcode POS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildClinicalOverrideFields,
  buildInteractionRulePayload,
  cleanAllergyRows,
  clinicalSeverityMeta,
  clinicalWarningText,
  interactionRulesFromResponse,
  isClinicalOverrideBlock,
  normalizeClinicalCheckMode,
  normalizeClinicalFindings,
} from '../../resources/js/utils/clinicalChecks.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('clinical check mode defaults to off and only accepts off/warn/enforce', () => {
  assert.equal(normalizeClinicalCheckMode(undefined), 'off');
  assert.equal(normalizeClinicalCheckMode(''), 'off');
  assert.equal(normalizeClinicalCheckMode('bogus'), 'off');
  assert.equal(normalizeClinicalCheckMode('warn'), 'warn');
  assert.equal(normalizeClinicalCheckMode('enforce'), 'enforce');
});

test('severity meta is label-clear, not colour alone', () => {
  assert.equal(clinicalSeverityMeta('contraindicated').label, 'CONTRAINDICATED');
  assert.equal(clinicalSeverityMeta('major').label, 'MAJOR');
  assert.equal(clinicalSeverityMeta('moderate').label, 'MODERATE');
  assert.equal(clinicalSeverityMeta('minor').label, 'MINOR');
  assert.equal(clinicalSeverityMeta('severe').label, 'SEVERE');
  assert.equal(clinicalSeverityMeta('').label, 'CHECK');
});

test('findings normalize from enforce and warn payloads', () => {
  const enforce = normalizeClinicalFindings({
    requires_clinical_override: true,
    clinical_findings: [
      { severity: 'major', message: 'Warfarin + Ibuprofen interaction', description: 'Bleeding risk' },
      'Allergy: Penicillin',
    ],
  });
  assert.equal(enforce.length, 2);
  assert.equal(enforce[0].severity, 'major');
  assert.match(enforce[0].detail, /Bleeding risk/);
  assert.equal(enforce[1].title, 'Allergy: Penicillin');

  const warn = normalizeClinicalFindings({
    clinical_warning: { message: 'Check', findings: [{ severity: 'minor', title: 'Drowsiness' }] },
  });
  assert.equal(warn[0].title, 'Drowsiness');
});

test('warn text carries message + severities; empty when no warning', () => {
  assert.equal(clinicalWarningText({}), '');
  assert.equal(clinicalWarningText(null), '');
  const text = clinicalWarningText({
    clinical_warning: {
      message: 'Clinical warning.',
      findings: [{ severity: 'contraindicated', message: 'Do not combine' }],
    },
  });
  assert.match(text, /Clinical warning\./);
  assert.match(text, /\[CONTRAINDICATED\] Do not combine/);
});

test('override fields use the contract names and omit empty credentials', () => {
  assert.deepEqual(
    buildClinicalOverrideFields({ reason: ' Prescriber confirmed ', pin: '12ab34' }),
    {
      clinical_override: true,
      clinical_override_reason: 'Prescriber confirmed',
      clinical_override_pin: '1234',
    }
  );
  const withPassword = buildClinicalOverrideFields({
    reason: 'Manager reviewed',
    supervisorPassword: 'secret',
  });
  assert.equal(withPassword.supervisor_password, 'secret');
  assert.equal('clinical_override_pin' in withPassword, false);
});

test('only a 422 requires_clinical_override is a clinical block', () => {
  assert.equal(
    isClinicalOverrideBlock({ response: { status: 422, data: { requires_clinical_override: true } } }),
    true
  );
  assert.equal(
    isClinicalOverrideBlock({ response: { status: 422, data: { requires_rx_override: true } } }),
    false
  );
  assert.equal(isClinicalOverrideBlock(new Error('offline')), false);
});

test('allergy rows clean, keep contract fields, flag incomplete rows', () => {
  const { allergies, incomplete } = cleanAllergyRows([
    { allergen: ' Penicillin ', allergen_type: 'drug', severity: 'severe', reaction: 'Rash', notes: '' },
    { allergen: '', allergen_type: 'drug', severity: 'mild', reaction: '', notes: '' },
  ]);
  assert.equal(incomplete, false);
  assert.deepEqual(allergies, [
    { allergen: 'Penicillin', allergen_type: 'drug', severity: 'severe', reaction: 'Rash', notes: '' },
  ]);
  assert.equal(
    cleanAllergyRows([{ allergen: '', reaction: 'Rash' }]).incomplete,
    true
  );
});

test('interaction rules tolerate response shapes and build contract payloads', () => {
  const rules = interactionRulesFromResponse({
    data: [{ id: 7, drug_a: 'Warfarin', drug_b: 'NSAID', severity: 'major', description: 'Bleeding', is_active: 0 }],
  });
  assert.equal(rules[0].is_active, false);
  const payload = buildInteractionRulePayload({ ...rules[0], is_active: true });
  assert.equal(payload.drug_a, 'Warfarin');
  assert.equal(payload.drug_b, 'NSAID');
  assert.equal(payload.severity, 'major');
  assert.equal(payload.is_active, 1);
});

test('Settings: Clinical Checks Off/Warn/Enforce cards, default Off, rules editor, honest note', () => {
  const pharmacy = read('resources/js/components/settings/PharmacyClinicalSetting.jsx');
  assert.match(pharmacy, /data-settings-section="clinical-checks"/);
  assert.match(pharmacy, /Clinical Checks/);
  assert.match(pharmacy, /clinical_check_mode: opt\.value/);
  assert.match(pharmacy, /normalizeClinicalCheckMode\(form\?\.clinical_check_mode\)/);
  assert.match(pharmacy, /<ClinicalInteractionRules/);
  // Old standalone toggle is gone (legacy flag only kept in step).
  assert.doesNotMatch(pharmacy, /"Drug Interaction Warnings"/);

  const page = read('resources/js/components/settings/settingsForm.js');
  assert.match(page, /clinical_check_mode: "off"/);
  assert.match(page, /appendField\(fd, fields, "clinical_check_mode"/);

  const rules = read('resources/js/components/settings/ClinicalInteractionRules.jsx');
  assert.match(rules, /axios\.get\("\/api\/clinical\/interaction-rules"\)/);
  assert.match(rules, /axios\.post\("\/api\/clinical\/interaction-rules"/);
  assert.match(rules, /axios\.put\(`\/api\/clinical\/interaction-rules\/\$\{rule\.id\}`/);
  assert.match(rules, /axios\.delete\(`\/api\/clinical\/interaction-rules\/\$\{rule\.id\}`\)/);
  assert.match(rules, /Limited coverage/);
  assert.match(rules, /not<\/strong> a complete/);
  assert.match(rules, /INTERACTION_SEVERITIES/);
});

test('Customer form: allergy editor rows + DOB + pregnancy, allergies API load/save', () => {
  const form = read('resources/js/pages/Customers/CustomerForm.jsx');
  assert.match(form, /data-customer-section="clinical-profile"/);
  assert.match(form, /date_of_birth/);
  assert.match(form, /pregnancy_status/);
  assert.match(form, /PREGNANCY_STATUSES/);
  assert.match(form, /allergen_type/);
  assert.match(form, /Add Allergy/);
  assert.match(form, /axios\.get\(`\/api\/customers\/\$\{customerId\}\/allergies`\)/);
  assert.match(form, /allergies,/);

  const create = read('resources/js/pages/Customers/Create.jsx');
  assert.match(create, /axios\.put\(`\/api\/customers\/\$\{newId\}\/allergies`, \{ allergies \}\)/);
  const edit = read('resources/js/pages/Customers/Edit.jsx');
  assert.match(edit, /axios\.put\(`\/api\/customers\/\$\{id\}\/allergies`, \{ allergies \}\)/);
});

test('Product form: drug class, pregnancy warning, min/max age', () => {
  const form = read('resources/js/pages/Products/ProductForm.jsx');
  for (const field of ['drug_class', 'pregnancy_warning', 'min_age_years', 'max_age_years']) {
    assert.ok(form.includes(field), `missing ${field}`);
    assert.ok(form.includes(`name="${field}"`) || form.includes(`name: "${field}"`), `no input for ${field}`);
  }
  assert.match(form, /Min age cannot be greater than max age/);
  assert.match(form, /initialData\?\.drug_class/);
});

test('ClinicalCheckModal: severity findings + manager override reason/PIN/password', () => {
  const modal = read('resources/js/components/ClinicalCheckModal.jsx');
  assert.match(modal, /Clinical Check — Sale Blocked/);
  assert.match(modal, /clinicalSeverityMeta/);
  assert.match(modal, /buildClinicalOverrideFields/);
  assert.match(modal, /Manager PIN/);
  assert.match(modal, /Supervisor password/);
  assert.match(modal, /Nothing has been sold yet/);
  assert.match(modal, /Limited coverage/);
  assert.match(modal, /warningOnly/);
});

for (const page of [
  'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
  'resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx',
  'resources/js/pages/SaleInvoice/BarcodePos.jsx',
]) {
  test(`${path.basename(page)} wires clinical warn + enforce retry`, () => {
    const src = read(page);
    assert.match(src, /ClinicalCheckModal/);
    assert.match(src, /isClinicalOverrideBlock\(err\)/);
    assert.match(src, /setClinicalPrompt/);
    assert.match(src, /clinical_warning/);
    assert.match(src, /clinicalWarningText/);
  });
}

test('retail/wholesale retry the same payload with override fields', () => {
  for (const page of [
    'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx',
  ]) {
    const src = read(page);
    assert.match(
      src,
      /execute: \(clinicalFields = \{\}\) =>\s*\n?\s*executeSave\(\{ \.\.\.dataPayload, \.\.\.\(clinicalFields \|\| \{\}\) \}, updateDrawer\)/
    );
  }
  const barcode = read('resources/js/pages/SaleInvoice/BarcodePos.jsx');
  assert.match(barcode, /handleCompleteSale\(clinicalFields\)/);
  assert.match(barcode, /warningOnly/);
});

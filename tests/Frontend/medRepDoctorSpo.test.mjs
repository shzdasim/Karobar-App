// Med Rep / Doctor / SPO (proposal row 3) — frontend: nav/Alt+K
// aliases (med rep/doctor/spo), settings round-trip (commission
// default + require mode Off), SPO totals maths, migration paste
// parsing, and the page/invoice-header wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections,
  DISTRIBUTION_MEDREP_SETTINGS_FIELDS,
} from '../../resources/js/utils/distribution.js';
import { NAV_SECTIONS } from '../../resources/js/utils/navigation.js';
import { assignDepartments, searchBloom } from '../../resources/js/utils/focusPanel.js';
import {
  normalizeRequireMedrepMode, normalizeCommissionPercent,
  spoLineTotals, spoTotals, commissionEstimate, parseMedrepMigrationPaste,
  MEDREP_SETTINGS_FIELDS,
} from '../../resources/js/utils/distributionMedRep.js';
import { SETTINGS_TABS, buildSettingsSearchIndex, searchSettings }
  from '../../resources/js/components/settings/settingsCatalog.js';
import {
  SETTINGS_FIELD_GROUPS, defaultSettingsForm, mapSettingsResponse,
  buildSettingsFormData,
} from '../../resources/js/components/settings/settingsForm.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const retail = parseDistributionContext(null);
const both = parseDistributionContext({ business_mode: 'both', distribution_entitled: 1 });

test('nav: Med Reps & Doctors + SPO Orders distribution-only with aliases', () => {
  const retailItems = distributionNavSections(NAV_SECTIONS, retail)
    .flatMap((s) => s.items);
  assert.ok(!retailItems.some((i) => i.name === 'Med Reps & Doctors'));
  assert.ok(!retailItems.some((i) => i.name === 'SPO Orders'));
  const sections = distributionNavSections(NAV_SECTIONS, both);
  const items = sections.flatMap((s) => s.items);
  const reps = items.find((i) => i.name === 'Med Reps & Doctors');
  assert.ok(reps, 'nav item present');
  assert.equal(reps.path, '/distribution/med-reps');
  assert.equal(reps.perm, 'distribution.medrep.view');
  for (const a of ['med rep', 'doctor', 'clinic', 'visit', 'spo', 'commission']) {
    assert.ok(reps.aliases.includes(a), `alias ${a}`);
  }
  const spo = items.find((i) => i.name === 'SPO Orders');
  assert.ok(spo, 'SPO nav item present');
  assert.equal(spo.path, '/distribution/med-reps?tab=spo');
  const bloom = assignDepartments(sections).flatMap((d) => d.items);
  for (const q of ['med rep', 'doctor', 'spo']) {
    const hits = searchBloom(bloom, q);
    assert.ok(hits.some((i) => i.path.startsWith('/distribution/med-reps')),
      `"${q}" -> ${hits.map((h) => h.name).join(', ')}`);
  }
});

test('pure: require mode Off default, SPO totals, commission, paste', () => {
  assert.equal(normalizeRequireMedrepMode(undefined), 'off');
  assert.equal(normalizeRequireMedrepMode('ENFORCE'), 'enforce');
  assert.equal(normalizeRequireMedrepMode('junk'), 'off');
  assert.equal(normalizeCommissionPercent('2.5'), 2.5);
  assert.equal(normalizeCommissionPercent('150'), 0);
  assert.deepEqual(spoLineTotals({ qty_packs: 10, rate_pack: 800, discount_percent: 5 }),
    { gross: 8000, discount: 400, net: 7600 });
  assert.deepEqual(spoTotals([
    { qty_packs: 10, rate_pack: 800, discount_percent: 5 },
    { qty_packs: 2, rate_pack: 500, discount_percent: 0 },
  ]), { subtotal: 9000, discount_total: 400, total: 8600 });
  assert.equal(commissionEstimate(8600, 2.5), 215);
  const rows = parseMedrepMigrationPaste(
    'kind,name,code,phone,territory,company,town\n'
    + 'rep,Ali Raza,R1,03000000001,North,MR Pharma,MR Town\n'
    + 'doctor,Dr Sara,City Clinic,03000000002,PMDC-123,MR Pharma,MR Town\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, 'rep');
  assert.equal(rows[0].code, 'R1');
  assert.equal(rows[1].kind, 'doctor');
  assert.equal(rows[1].clinic, 'City Clinic');
  assert.equal(rows[1].pmdc_no, 'PMDC-123');
});

test('settings: fields catalogued once, Off/0 defaults, round-trip', () => {
  assert.deepEqual(DISTRIBUTION_MEDREP_SETTINGS_FIELDS, MEDREP_SETTINGS_FIELDS);
  const tab = SETTINGS_TABS.find((t) => t.id === 'distribution');
  for (const f of MEDREP_SETTINGS_FIELDS) {
    assert.ok(tab.fields.includes(f), `${f} in distribution tab`);
    const homes = Object.entries(SETTINGS_FIELD_GROUPS)
      .filter(([, fields]) => fields.includes(f));
    assert.equal(homes.length, 1, `${f} exactly one field group`);
  }
  const defaults = defaultSettingsForm();
  assert.equal(defaults.distribution_require_medrep_mode, 'off');
  assert.equal(defaults.distribution_medrep_commission_percent, 0);
  const mapped = mapSettingsResponse({
    distribution_require_medrep_mode: 'enforce',
    distribution_medrep_commission_percent: '2.5',
  });
  assert.equal(mapped.distribution_require_medrep_mode, 'enforce');
  assert.equal(mapped.distribution_medrep_commission_percent, 2.5);
  const fd = buildSettingsFormData(
    { ...defaults, distribution_require_medrep_mode: 'warn',
      distribution_medrep_commission_percent: 3 },
    MEDREP_SETTINGS_FIELDS);
  assert.equal(fd.get('distribution_require_medrep_mode'), 'warn');
  assert.equal(fd.get('distribution_medrep_commission_percent'), '3');
  const index = buildSettingsSearchIndex();
  const hits = searchSettings('med rep commission', index);
  assert.ok(hits.some((h) => h.key === 'distribution_medrep_commission_percent'));
});

test('page + route + search + invoice header wiring', () => {
  const page = read('resources/js/pages/Distribution/MedRep.jsx');
  for (const needle of [
    'data-medrep-page', 'Med Reps', 'Doctors', 'Visits', 'SPO Orders',
    'Reports', '/api/distribution/med-reps', '/api/distribution/doctors',
    '/api/distribution/visits', '/api/distribution/spo-orders',
    '/convert', '/api/distribution/medrep-reports/export',
    '/api/distribution/medrep-migration/preview',
    'no stock is deducted', 'Escape', 'ctrlKey',
  ]) {
    assert.ok(page.includes(needle), `page contains ${needle}`);
  }
  const routes = read('resources/js/routes/index.jsx');
  assert.ok(routes.includes('"/distribution/med-reps"'));
  assert.ok(routes.includes('perm="distribution.medrep.view"'));
  const search = read('resources/js/components/PageSearchModal.jsx');
  assert.ok(search.includes('name: "Med Reps & Doctors"'));
  assert.ok(search.includes('name: "SPO Orders"'));
  const header = read('resources/js/components/distribution/DistributionInvoiceHeader.jsx');
  assert.ok(header.includes('distribution_med_rep_id'));
  assert.ok(header.includes('distribution_doctor_id'));
  const form = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  assert.ok(form.includes('distribution_med_rep_id'));
  assert.ok(form.includes('medReps={distributionMedReps}'));
  const setting = read('resources/js/components/settings/DistributionMedRepSetting.jsx');
  assert.ok(setting.includes('data-distribution-medrep-setting'));
  assert.ok(setting.includes('retail'));
});

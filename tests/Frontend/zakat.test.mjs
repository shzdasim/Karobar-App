// Zakat snapshot frontend (2026-12-14): pure preview maths mirrors the
// server (nisab 52.5/7.5 tola, boundary, solar rate), settings parse
// defaults OFF, static wiring of Settings card, report tab and page.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseZakatSettings, nisabAmount, previewZakatDue, rateForAnniversary,
} from '../../resources/js/utils/zakat.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('settings parse defaults OFF with mainstream method choices', () => {
  const d = parseZakatSettings({});
  assert.equal(d.enabled, false);
  assert.equal(d.valuationBasis, 'retail');
  assert.equal(d.nisabBasis, 'silver');
  assert.equal(d.liabilitiesMode, 'due_12m');
  assert.equal(d.includeAdvanceTax, false);
  assert.equal(d.anniversaryType, 'hijri');
  const on = parseZakatSettings({
    zakat_enabled: 1, zakat_valuation_basis: 'wholesale',
    zakat_silver_price_per_tola: '4000', zakat_doubtful_percent: 150,
  });
  assert.equal(on.enabled, true);
  assert.equal(on.valuationBasis, 'wholesale');
  assert.equal(on.silverPricePerTola, 4000);
  assert.equal(on.doubtfulPercent, 100);
});

test('nisab + due preview: boundary exact, below zero, gold, solar', () => {
  const silver = parseZakatSettings({
    zakat_enabled: 1, zakat_silver_price_per_tola: 4000,
    zakat_gold_price_per_tola: 300000,
  });
  assert.equal(nisabAmount(silver), 210000);
  assert.deepEqual(previewZakatDue({ base: 210000, settings: silver }),
    { nisab: 210000, rate: 2.5, nisabMet: true, due: 5250 });
  assert.equal(previewZakatDue({ base: 209999.99, settings: silver }).due, 0);
  const gold = { ...silver, nisabBasis: 'gold' };
  assert.equal(nisabAmount(gold), 2250000);
  assert.equal(rateForAnniversary('gregorian'), 2.577);
  assert.equal(rateForAnniversary('ramadan'), 2.5);
  const solar = { ...silver, anniversaryType: 'gregorian' };
  assert.equal(previewZakatDue({ base: 210000, settings: solar }).due, 5411.7);
});

test('wiring: settings card, report tab, page actions', () => {
  const setting = read('resources/js/components/settings/ModuleSettingsPanel.jsx');
  assert.match(setting, /ZakatSetting/);
  assert.match(read('resources/js/components/settings/settingsForm.js'), /zakat_enabled/);
  const card = read('resources/js/components/settings/ZakatSetting.jsx');
  assert.match(card, /data-zakat-setting/);
  assert.match(card, /calculator, not a fatwa/);
  const reports = read('resources/js/pages/Reports/index.jsx');
  assert.match(reports, /key: 'zakat'/);
  assert.match(reports, /zakat\.view/);
  const page = read('resources/js/pages/Reports/ZakatReport.jsx');
  assert.match(page, /data-zakat-report/);
  assert.match(page, /\/api\/zakat\/snapshots/);
  assert.match(page, /Finalise \(immutable\)/);
  assert.match(page, /Year comparison/);
  const ctx = read('resources/js/context/SaleSystemContext.jsx');
  assert.match(ctx, /zakatEnabled/);
});

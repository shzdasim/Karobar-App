// Block & Zone Routes (proposal row 2) — frontend: nav/Alt+K
// aliases (block/zone/route), route-mode setting round-trip,
// PD2010 paste parsing, reconcile check, and the screens carrying
// zone/block filters (recovery, gatepass, group reports, tree).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections,
  DISTRIBUTION_ROUTES_SETTINGS_FIELDS,
} from '../../resources/js/utils/distribution.js';
import { NAV_SECTIONS } from '../../resources/js/utils/navigation.js';
import { assignDepartments, searchBloom } from '../../resources/js/utils/focusPanel.js';
import {
  normalizeRouteMode, parsePd2010Paste, reconcileOk, routeLabel,
} from '../../resources/js/utils/distributionRoutes.js';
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

test('nav: Towns, Blocks & Zones distribution-only with block/zone/route aliases', () => {
  assert.ok(!distributionNavSections(NAV_SECTIONS, retail)
    .flatMap((s) => s.items).some((i) => i.name === 'Towns, Blocks & Zones'));
  const sections = distributionNavSections(NAV_SECTIONS, both);
  const item = sections.flatMap((s) => s.items)
    .find((i) => i.name === 'Towns, Blocks & Zones');
  assert.ok(item, 'nav item present');
  assert.equal(item.path, '/distribution/towns');
  for (const a of ['block', 'zone', 'route', 'town']) {
    assert.ok(item.aliases.includes(a), `alias ${a}`);
  }
  const items = assignDepartments(sections).flatMap((d) => d.items);
  for (const q of ['block', 'zone', 'route']) {
    const hits = searchBloom(items, q);
    assert.ok(hits.some((i) => i.path === '/distribution/towns'),
      `"${q}" -> ${hits.map((h) => h.name).join(', ')}`);
  }
});

test('pure: mode default Off, PD2010 paste, reconcile, label', () => {
  assert.equal(normalizeRouteMode(undefined), 'off');
  assert.equal(normalizeRouteMode('ENFORCE'), 'enforce');
  assert.equal(normalizeRouteMode('junk'), 'off');
  const rows = parsePd2010Paste(
    'area,town,block,zone,customer_id\nMain Bazaar,Sillanwali,Block A,North Zone,5\nStation Road,Sargodha,Block B,North Zone\n,Only Town,,');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    area: 'Main Bazaar', town: 'Sillanwali', block: 'Block A',
    zone: 'North Zone', customer_id: 5,
  });
  assert.equal(rows[2].block, null);
  assert.equal(reconcileOk({
    total_due: 2400,
    zones: [{ total_due: 1500 }, { total_due: 400 }, { total_due: 500 }],
    blocks: [{ total_due: 1000 }, { total_due: 500 }, { total_due: 900 }],
    towns: [{ total_due: 2400 }],
  }), true);
  assert.equal(reconcileOk({
    total_due: 2400, zones: [{ total_due: 1 }], blocks: [], towns: [],
  }), false);
  assert.equal(routeLabel({ zone_name: 'North', block_name: 'A', town_name: 'T' }),
    'North › A › T');
  assert.equal(routeLabel({}), 'Unassigned');
});

test('settings: require-route field catalogued once, Off default, round-trips', () => {
  assert.deepEqual(DISTRIBUTION_ROUTES_SETTINGS_FIELDS,
    ['distribution_require_route_mode']);
  const tab = SETTINGS_TABS.find((t) => t.id === 'distribution');
  assert.ok(tab.fields.includes('distribution_require_route_mode'));
  const all = SETTINGS_TABS.flatMap((t) => t.fields);
  assert.equal(all.filter((f) => f === 'distribution_require_route_mode').length, 1);
  assert.ok(SETTINGS_FIELD_GROUPS.distribution
    .includes('distribution_require_route_mode'));
  assert.equal(defaultSettingsForm().distribution_require_route_mode, 'off');
  assert.equal(mapSettingsResponse({ distribution_require_route_mode: 'enforce' })
    .distribution_require_route_mode, 'enforce');
  assert.equal(mapSettingsResponse({}).distribution_require_route_mode, 'off');
  const fd = buildSettingsFormData(
    { ...defaultSettingsForm(), distribution_require_route_mode: 'warn' },
    ['distribution_require_route_mode']);
  assert.equal(fd.get('distribution_require_route_mode'), 'warn');
  const index = buildSettingsSearchIndex();
  assert.ok(searchSettings('block zone', index)
    .some((h) => h.key === 'distribution_require_route_mode'));
});

test('screens: tree, recovery/gatepass/group filters, customer derived route', () => {
  const master = read('resources/js/pages/Distribution/DistributionMaster.jsx');
  assert.match(master, /Towns, Blocks & Zones/);
  assert.match(master, /RouteTreePanel/);
  assert.match(master, /block_ids/);
  assert.match(master, /zone_ids/);
  const tree = read('resources/js/components/distribution/RouteTreePanel.jsx');
  assert.match(tree, /Zone › Block › Town › Area/);
  assert.match(tree, /pd2010-preview/);
  assert.match(tree, /pd2010-apply/);
  assert.match(tree, /Unassigned towns/);
  const m2 = read('resources/js/pages/Distribution/Module2.jsx');
  assert.match(m2, /aria-label="Zone filter"/);
  assert.match(m2, /aria-label="Block filter"/);
  assert.match(m2, /\["zone", "Zone"\]/);
  assert.match(m2, /\["block", "Block"\]/);
  assert.match(m2, /route_reconcile/);
  const m3 = read('resources/js/pages/Distribution/Module3.jsx');
  assert.match(m3, /board-zone/);
  assert.match(m3, /board-block/);
  assert.match(m3, /by_zone/);
  assert.match(m3, /by_block/);
  const cust = read('resources/js/components/distribution/DistributionCustomerSection.jsx');
  assert.match(cust, /Block \/ Zone \(from town\)/);
  assert.match(cust, /route_sequence/);
  assert.match(cust, /route_day/);
  const search = read('resources/js/components/PageSearchModal.jsx');
  assert.match(search, /Towns, Blocks & Zones/);
  assert.match(search, /block zone/);
});

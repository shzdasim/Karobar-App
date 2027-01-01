// Block & Zone Routes (Missing-features Module 2): Zone > Block >
// Town > Area > Customer, every level optional, invoice snapshot,
// recovery/gatepass filters, group-by Zone/Block, money reconcile
// (zone = sum blocks + unassigned = total), require-route
// Off/Warn/Enforce (retail never blocked), PD2010 AREA>TOWN>BLOCK
// preview/apply idempotent + no money, permissions, audit.
// Seeded exact-money scenario on scratch SQLite; no real data.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3499;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `bzroutes-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_BACKUP_DIR = path.join(scratchDir, 'backups');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const routes = require('../src/services/distributionRoutes.js');
const TODAY = new Date().toISOString().slice(0, 10);

test('pure: hierarchy, effective zone, gate, days, reconcile, pd2010 row', () => {
  assert.equal(routes.hierarchyError({ townZoneId: 1, block: { zone_id: 2 } })
    .includes('different zone'), true);
  assert.equal(routes.hierarchyError({ townZoneId: null, block: { zone_id: 2 } }), null);
  assert.equal(routes.hierarchyError({ townZoneId: 1, block: { zone_id: null } }), null);
  assert.equal(routes.effectiveZoneId({ townZoneId: null, block: { zone_id: 7 } }), 7);
  assert.equal(routes.effectiveZoneId({}), null);
  // Retail never blocked/warned, even Enforce + unassigned.
  assert.deepEqual(routes.routeGateDecision({
    businessMode: 'both', saleType: 'retail', mode: 'enforce',
  }).blocked, false);
  assert.equal(routes.routeGateDecision({
    businessMode: 'retail', saleType: 'wholesale', mode: 'enforce',
  }).blocked, false);
  assert.equal(routes.routeGateDecision({
    businessMode: 'both', saleType: 'wholesale', mode: 'enforce',
  }).blocked, true);
  assert.equal(routes.routeGateDecision({
    businessMode: 'both', saleType: 'wholesale', mode: 'warn',
  }).warned, true);
  assert.equal(routes.routeGateDecision({
    businessMode: 'both', saleType: 'wholesale', mode: 'off',
  }).warned, false);
  assert.equal(routes.routeGateDecision({
    businessMode: 'both', saleType: 'wholesale', mode: 'enforce', zoneId: 1, blockId: 2,
  }).blocked, false);
  assert.equal(routes.normalizeRequireRouteMode('nonsense'), 'off');
  assert.equal(routes.normalizeRouteDays(['mon', 'Friday', 'junk']), 'Monday, Friday');
  assert.equal(routes.normalizeRouteDays(''), null);
  const rec = routes.routeReconcile([
    { zone_id: 1, zone_name: 'N', block_id: 1, block_name: 'A', town_id: 1, town_name: 'T1', total_due: 100.10 },
    { zone_id: 1, zone_name: 'N', block_id: null, town_id: 2, town_name: 'T2', total_due: 50 },
    { zone_id: null, block_id: null, town_id: null, total_due: 25.05 },
  ]);
  assert.equal(rec.total_due, 175.15);
  assert.equal(rec.unassigned.total_due, 25.05);
  assert.equal(rec.reconciles, true);
  const row = routes.normalizePd2010Row(
    { AREA: 'Main', TOWN: 'Sillanwali', BLOCK: 'A', ZONE: 'North', customer_id: '5' }, 0);
  assert.equal(row.town, 'Sillanwali');
  assert.equal(row.customer_id, 5);
  assert.deepEqual(row.errors, []);
});

let server; let agent; let adminToken; let productId; let salesmanId;
let zoneNorth; let zoneSouth; let blockA; let blockB;
let town1; let town2; let town3; let town4;
let cust1; let cust2; let cust3; let cust4; let cust5;
let sale1;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
function dbNum(sql) { return Number(dbq(sql) || 0); }
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: resp.status, json, text };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
async function sale(customerId, total, saleType = 'wholesale') {
  const qty = total / 100;
  return api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: saleType, wholesale_type: 'unit',
      customer_id: customerId, date: TODAY, payment_method: 'cash',
      gross_amount: total, total, total_receive: 0,
      items: [{ product_id: productId, pack_size: 10, quantity: qty, price: 100,
        item_discount_percentage: 0, sub_total: total }],
    },
  });
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  adminToken = await login('admin@example.com', 'password');
  dbq(`UPDATE settings SET business_mode='both', sale_system='retail_wholesale',
       distribution_grandfathered=1, is_setup_completed=1 WHERE id=1;`);
  dbq(`INSERT INTO categories (name) VALUES ('BZ CAT');
       INSERT INTO brands (name) VALUES ('BZ BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='BZ CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='BZ BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price,
       pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price,
       whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('BZ-P','BZ PRODUCT',10,100000,500,1000,50,100,800,100,${catId},${brandId},'BZ-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='BZ-P';"));
  const open = await api(adminToken, '/api/cash-drawer/open',
    { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, open.text);
  let r = await api(adminToken, '/api/distribution/salesmen',
    { method: 'POST', body: { name: 'BZ Salesman', mobile: '03001110001' } });
  assert.equal(r.status, 201, r.text); salesmanId = r.json.id;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('masters: zones/blocks CRUD, duplicate + bad zone refused, audit', async () => {
  let r = await api(adminToken, '/api/distribution/zones',
    { method: 'POST', body: { name: 'North Zone', code: 'NZ', route_days: ['Monday'] } });
  assert.equal(r.status, 201, r.text); zoneNorth = r.json.id;
  assert.equal(r.json.route_days, 'Monday');
  r = await api(adminToken, '/api/distribution/zones',
    { method: 'POST', body: { name: 'South Zone' } });
  assert.equal(r.status, 201, r.text); zoneSouth = r.json.id;
  r = await api(adminToken, '/api/distribution/zones',
    { method: 'POST', body: { name: 'north zone' } });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/distribution/blocks',
    { method: 'POST', body: { name: 'Block A', zone_id: zoneNorth, route_days: 'Monday', route_sequence: 1 } });
  assert.equal(r.status, 201, r.text); blockA = r.json.id;
  assert.equal(r.json.zone_name, 'North Zone');
  r = await api(adminToken, '/api/distribution/blocks',
    { method: 'POST', body: { name: 'Block B', zone_id: zoneNorth } });
  assert.equal(r.status, 201, r.text); blockB = r.json.id;
  r = await api(adminToken, '/api/distribution/blocks',
    { method: 'POST', body: { name: 'Block Orphan' } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.zone_id, null); // block without zone is valid
  r = await api(adminToken, '/api/distribution/blocks',
    { method: 'POST', body: { name: 'Block Bad', zone_id: 999999 } });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `/api/distribution/blocks?zone_id=${zoneNorth}`);
  assert.equal(r.json.length, 2);
  r = await api(adminToken, '/api/distribution/routes/audit');
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.audit.some((a) => a.entity_type === 'zone' && a.action === 'created'));
});

test('towns/customers/salesman assign: hierarchy validated, derived zone/block', async () => {
  let r = await api(adminToken, '/api/distribution/towns', {
    method: 'POST',
    body: { name: 'BZ Town One', block_id: blockA, areas: ['Main Bazaar'], route_sequence: 1 },
  });
  assert.equal(r.status, 201, r.text); town1 = r.json.id;
  assert.equal(r.json.zone_id, zoneNorth); // zone derived from block, stored once
  assert.equal(r.json.block_name, 'Block A');
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'BZ Town Two', block_id: blockB } });
  assert.equal(r.status, 201, r.text); town2 = r.json.id;
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'BZ Town Three' } });
  assert.equal(r.status, 201, r.text); town3 = r.json.id;
  assert.equal(r.json.zone_id, null);
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'BZ Town Four', zone_id: zoneSouth } });
  assert.equal(r.status, 201, r.text); town4 = r.json.id;
  // Block A is in North; pinning its town to South must refuse.
  r = await api(adminToken, '/api/distribution/towns',
    { method: 'POST', body: { name: 'BZ Town Bad', block_id: blockA, zone_id: zoneSouth } });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `/api/distribution/towns?zone_id=${zoneNorth}`);
  assert.equal(r.json.length, 2);
  r = await api(adminToken, '/api/distribution/routes/tree');
  assert.equal(r.status, 200, r.text);
  const north = r.json.zones.find((z) => z.id === zoneNorth);
  assert.equal(north.blocks.length, 2);
  assert.equal(north.blocks[0].towns[0].areas[0].name, 'Main Bazaar');
  assert.equal(r.json.towns_unassigned.length, 1);
  assert.equal(r.json.blocks_without_zone.length, 1);

  const mk = async (body) => {
    const res = await api(adminToken, '/api/customers', { method: 'POST', body });
    assert.equal(res.status, 201, res.text);
    return res.json.id;
  };
  cust1 = await mk({ name: 'BZ Pharmacy One', phone: '03002220001', town_id: town1,
    distribution_salesman_id: salesmanId, route_sequence: 2, route_day: 'Monday',
    drug_licence_no: 'LIC-BZ-1', drug_licence_expiry: '2030-01-01', tax_number: 'NTN-BZ-1' });
  cust2 = await mk({ name: 'BZ Pharmacy Two', phone: '03002220002', town_id: town2,
    drug_licence_no: 'LIC-BZ-2', drug_licence_expiry: '2030-01-01', tax_number: 'NTN-BZ-2' });
  cust3 = await mk({ name: 'BZ Pharmacy Three', phone: '03002220003', town_id: town3,
    drug_licence_no: 'LIC-BZ-3', drug_licence_expiry: '2030-01-01', tax_number: 'NTN-BZ-3' });
  cust4 = await mk({ name: 'BZ Pharmacy Four', phone: '03002220004',
    drug_licence_no: 'LIC-BZ-4', drug_licence_expiry: '2030-01-01', tax_number: 'NTN-BZ-4' });
  cust5 = await mk({ name: 'BZ Pharmacy Five', phone: '03002220005', town_id: town4,
    drug_licence_no: 'LIC-BZ-5', drug_licence_expiry: '2030-01-01', tax_number: 'NTN-BZ-5' });
  r = await api(adminToken, `/api/customers/${cust1}`);
  assert.equal(r.json.zone_name, 'North Zone');
  assert.equal(r.json.block_name, 'Block A');
  assert.equal(Number(r.json.route_sequence), 2);
  r = await api(adminToken, '/api/customers', {
    method: 'POST', body: { name: 'BZ Bad Day', phone: '03002220009', route_day: 'Funday' },
  });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, `/api/customers?block_id=${blockA}`);
  const list = Array.isArray(r.json) ? r.json : (r.json.data?.data || r.json.data || []);
  assert.ok(list.some((c) => Number(c.id) === cust1), JSON.stringify(r.json).slice(0, 500));
  assert.ok(!list.some((c) => Number(c.id) === cust2));

  r = await api(adminToken, `/api/distribution/salesmen/${salesmanId}`, {
    method: 'PUT', body: { zone_ids: [zoneNorth], block_ids: [blockA, blockB], town_ids: [town1] },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.zone_ids, [zoneNorth]);
  assert.deepEqual(r.json.block_ids, [blockA, blockB]);
  r = await api(adminToken, `/api/distribution/salesmen/${salesmanId}`,
    { method: 'PUT', body: { block_ids: [999999] } });
  assert.equal(r.status, 422, r.text);
});

test('invoice snapshot + recovery/group reconcile exact, filters', async () => {
  let r = await sale(cust1, 1000); assert.equal(r.status, 201, r.text); sale1 = r.json;
  r = await sale(cust2, 500); assert.equal(r.status, 201, r.text);
  r = await sale(cust3, 300); assert.equal(r.status, 201, r.text);
  r = await sale(cust4, 200); assert.equal(r.status, 201, r.text);
  r = await sale(cust5, 400); assert.equal(r.status, 201, r.text);
  const snap = dbq(`SELECT distribution_zone_name || '/' || distribution_block_name
    FROM sale_invoices WHERE id=${sale1.id};`);
  assert.equal(snap, 'North Zone/Block A');
  assert.equal(dbNum(`SELECT COUNT(*) FROM sale_invoices
    WHERE distribution_zone_name IS NULL AND customer_id IN (${cust3}, ${cust4});`), 2);

  r = await api(adminToken, '/api/distribution/recovery');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.totals.total_due, 2400);
  const rec = r.json.route_reconcile;
  assert.equal(rec.total_due, 2400);
  assert.equal(rec.reconciles, true);
  const zoneDue = Object.fromEntries(rec.zones.map((z) => [z.name, z.total_due]));
  assert.deepEqual(zoneDue, { 'North Zone': 1500, 'South Zone': 400, Unassigned: 500 });
  const blockDue = Object.fromEntries(rec.blocks.map((b) => [b.name, b.total_due]));
  assert.deepEqual(blockDue, { 'Block A': 1000, 'Block B': 500, Unassigned: 900 });
  assert.equal(rec.unassigned.total_due, 500);

  r = await api(adminToken, `/api/distribution/recovery?zone_id=${zoneNorth}`);
  // A filtered Recovery sheet must never hide no-town dues, but
  // unassigned is separate: total_due is the filtered zone only,
  // grand_total_due = filtered + unassigned (1500 + 500).
  assert.equal(r.json.totals.filtered_due, 1500);
  assert.equal(r.json.totals.unassigned_due, 500);
  assert.equal(r.json.totals.total_due, 1500);
  assert.equal(r.json.totals.grand_total_due, 2000);
  assert.ok(!r.json.rows.some((row) => row.unassigned), 'unassigned not in filtered rows');
  assert.ok(r.json.unassigned_rows.some((row) => row.unassigned), 'no-town row visible as unassigned');
  assert.equal(r.json.route_reconcile.total_due, 2400); // reconcile stays whole-shop
  r = await api(adminToken, `/api/distribution/recovery?block_id=${blockA}`);
  assert.equal(r.json.totals.filtered_due, 1000);
  assert.equal(r.json.totals.total_due, 1000);
  assert.equal(r.json.totals.grand_total_due, 1000 + r.json.totals.unassigned_due);
  assert.ok(r.json.rows.some((row) => row.block_name === 'Block A'), 'Block A rows shown');

  for (const groupBy of ['zone', 'block']) {
    // eslint-disable-next-line no-await-in-loop
    r = await api(adminToken,
      `/api/distribution/reports/group?report_type=sales&group_by=${groupBy}&from=${TODAY}&to=${TODAY}`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.totals.net_sale, 2400, groupBy);
    assert.ok(r.json.rows.some((g) => g.group_label === 'Not Set'), `${groupBy} unassigned visible`);
  }
  r = await api(adminToken,
    `/api/distribution/reports/group?report_type=sales&group_by=zone&from=${TODAY}&to=${TODAY}`);
  const byZone = Object.fromEntries(r.json.rows.map((g) => [g.group_label, g.net_sale]));
  assert.deepEqual(byZone, { 'North Zone': 1500, 'South Zone': 400, 'Not Set': 500 });
  r = await api(adminToken,
    `/api/distribution/reports/group?report_type=aging&group_by=block&from=${TODAY}&to=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.totals.total_due, 2400);
  r = await api(adminToken,
    `/api/distribution/reports/group/drilldown?report_type=aging&group_by=block&group_key=${encodeURIComponent('Block A')}&from=${TODAY}&to=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  assert.ok(JSON.stringify(r.json).includes('BZ Pharmacy One'));
});

test('gatepass snapshot + zone/block filter and board groups', async () => {
  let r = await api(adminToken,
    `/api/distribution/gatepasses/candidates?customer_id=${cust1}`);
  assert.equal(r.status, 200, r.text);
  const cand = (r.json.candidates || []).find((c) => Number(c.invoice_id) === Number(sale1.id));
  assert.ok(cand, 'candidate invoice');
  r = await api(adminToken, '/api/distribution/gatepasses', {
    method: 'POST',
    body: {
      customer_id: cust1, supply_date: TODAY,
      invoices: [{ invoice_id: sale1.id,
        items: [{ invoice_item_id: cand.lines[0].invoice_item_id, qty: 5 }] }],
    },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.zone_name, 'North Zone');
  assert.equal(r.json.block_name, 'Block A');
  r = await api(adminToken, `/api/distribution/gatepasses?block_id=${blockA}`);
  assert.equal(r.json.gatepasses.length, 1);
  r = await api(adminToken, `/api/distribution/gatepasses?zone_id=${zoneSouth}`);
  assert.equal(r.json.gatepasses.length, 0);
  r = await api(adminToken, `/api/distribution/supply/board?date=${TODAY}`);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.by_zone.some((g) => g.label === 'North Zone'), JSON.stringify(r.json).slice(0,600));
  assert.ok(r.json.by_block.some((g) => g.label === 'Block A'));
  r = await api(adminToken, `/api/distribution/supply/board?date=${TODAY}&zone_id=${zoneSouth}`);
  assert.equal(r.json.gatepasses.length, 0);
});

test('require-route Off/Warn/Enforce: wholesale only, retail never blocked', async () => {
  let r = await api(adminToken, '/api/settings');
  assert.equal(r.json.distribution_require_route_mode, 'off');
  r = await api(adminToken, '/api/settings',
    { method: 'POST', body: { distribution_require_route_mode: 'nonsense' } });
  assert.equal(r.status, 422, r.text);
  r = await api(adminToken, '/api/settings',
    { method: 'POST', body: { distribution_require_route_mode: 'enforce' } });
  assert.equal(r.status, 200, r.text);
  r = await sale(cust3, 100); // unassigned town
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.requires_route, true);
  r = await sale(cust3, 100, 'retail');
  assert.equal(r.status, 201, r.text);
  r = await sale(cust1, 100); // assigned
  assert.equal(r.status, 201, r.text);
  r = await api(adminToken, '/api/settings',
    { method: 'POST', body: { distribution_require_route_mode: 'warn' } });
  assert.equal(r.status, 200, r.text);
  r = await sale(cust3, 100);
  assert.equal(r.status, 201, r.text); // warn never blocks
  r = await api(adminToken, '/api/settings',
    { method: 'POST', body: { distribution_require_route_mode: 'off' } });
  assert.equal(r.status, 200, r.text);
});

test('PD2010 preview writes nothing; apply confirmed, idempotent, no money', async () => {
  const rows = [
    { area: 'Station Road', town: 'BZ PD Town', block: 'Block PD', zone: 'North Zone', customer_id: cust4 },
    { area: 'Main Bazaar', town: 'BZ Town One', block: 'Block A', zone: 'North Zone' },
    { town: 'BZ Lonely Town' },
    { area: 'Nowhere' },
  ];
  const moneyBefore = dbNum('SELECT COALESCE(SUM(total),0) FROM sale_invoices;');
  let r = await api(adminToken, '/api/distribution/routes/pd2010-preview',
    { method: 'POST', body: { rows } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.counts.rows, 4);
  assert.equal(r.json.counts.blocks_to_create, 1);
  assert.equal(r.json.counts.towns_to_create, 2);
  assert.equal(r.json.counts.unassigned, 2);
  assert.equal(dbNum("SELECT COUNT(*) FROM distribution_blocks WHERE name='Block PD';"), 0);
  r = await api(adminToken, '/api/distribution/routes/pd2010-apply',
    { method: 'POST', body: { rows } });
  assert.equal(r.status, 422, r.text); // confirm required
  r = await api(adminToken, '/api/distribution/routes/pd2010-apply',
    { method: 'POST', body: { rows, confirm: true } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.created.blocks, 1);
  assert.equal(r.json.created.towns, 2);
  assert.equal(r.json.posted, false);
  const custTown = dbq(`SELECT t.name FROM customers c
    JOIN distribution_towns t ON t.id=c.town_id WHERE c.id=${cust4};`);
  assert.equal(custTown, 'BZ PD Town');
  assert.equal(dbNum('SELECT COALESCE(SUM(total),0) FROM sale_invoices;'), moneyBefore);
  // Idempotent re-apply: nothing new created.
  r = await api(adminToken, '/api/distribution/routes/pd2010-apply',
    { method: 'POST', body: { rows, confirm: true } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.created, { zones: 0, blocks: 0, towns: 0, areas: 0 });
  assert.equal(dbNum("SELECT COUNT(*) FROM distribution_blocks WHERE name='Block PD';"), 1);
  // No rows + no audit table: honest instructions, available=false.
  r = await api(adminToken, '/api/distribution/routes/pd2010-preview',
    { method: 'POST', body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.available, false);
  assert.ok(r.json.note.includes('Preview writes nothing'));
});

test('delete guards + permissions: no-perm 403, view read-only', async () => {
  let r = await api(adminToken, `/api/distribution/blocks/${blockA}`, { method: 'DELETE' });
  assert.equal(r.status, 422, r.text); // towns/invoices use it
  r = await api(adminToken, `/api/distribution/zones/${zoneNorth}`, { method: 'DELETE' });
  assert.equal(r.status, 422, r.text);
  const hash = dbq("SELECT password FROM users WHERE email='admin@example.com';");
  const mkUser = (name, email, perms) => {
    dbq(`INSERT INTO users (name, email, password, status) VALUES ('${name}', '${email}', '${hash}', 'active');`);
    const uid = Number(dbq(`SELECT id FROM users WHERE email='${email}';`));
    for (const perm of perms) {
      const pid = Number(dbq(`SELECT id FROM permissions WHERE name='${perm}';`));
      assert.ok(pid > 0, `permission ${perm} seeded`);
      dbq(`INSERT INTO model_has_permissions (permission_id, model_type, model_id)
           VALUES (${pid}, 'App\\Models\\User', ${uid});`);
    }
  };
  mkUser('BZ NoPerm', 'bz-noperm@example.com', []);
  mkUser('BZ View', 'bz-view@example.com', ['distribution.routes.view']);
  const noPerm = await login('bz-noperm@example.com', 'password');
  const viewOnly = await login('bz-view@example.com', 'password');
  r = await api(noPerm, '/api/distribution/zones');
  assert.equal(r.status, 403, r.text);
  r = await api(viewOnly, '/api/distribution/zones');
  assert.equal(r.status, 200, r.text);
  r = await api(viewOnly, '/api/distribution/zones',
    { method: 'POST', body: { name: 'BZ Sneaky Zone' } });
  assert.equal(r.status, 403, r.text);
  r = await api(viewOnly, '/api/distribution/routes/pd2010-apply',
    { method: 'POST', body: { rows: [{ town: 'BZ X' }], confirm: true } });
  assert.equal(r.status, 403, r.text);
});

test('licence gate: Retail non-buyer cannot read/write zones, blocks or routes (A-01)', async () => {
  // Same add-on gate as towns: before the fix these three prefixes
  // were missing and a Retail admin could POST a zone (201).
  dbq(`UPDATE settings SET business_mode='retail', distribution_grandfathered=0 WHERE id=1;`);
  try {
    for (const [method, path, body] of [
      ['GET', '/api/distribution/zones', undefined],
      ['POST', '/api/distribution/zones', { name: 'BZ Retail Zone' }],
      ['POST', '/api/distribution/blocks', { name: 'BZ Retail Block' }],
      ['POST', '/api/distribution/routes/pd2010-apply', { rows: [{ town: 'BZ X' }], confirm: true }],
    ]) {
      const r = await api(adminToken, path, { method, body });
      assert.equal(r.status, 403, `${method} ${path}: ${r.text}`);
      assert.equal(r.json.code, 'distribution_addon_required', `${method} ${path} code`);
    }
    assert.equal(Number(dbq("SELECT COUNT(*) FROM distribution_zones WHERE name='BZ Retail Zone';")), 0,
      'no zone row written');
  } finally {
    dbq(`UPDATE settings SET business_mode='both', distribution_grandfathered=1 WHERE id=1;`);
  }
});

// Modules 4-7 reports (proposal rows 4-7): Sales Matrix, Bonus &
// Hidden Discount true cost, Period Comparison, Retail vs
// Wholesale. Exact scratch scenario: retail + wholesale + returns +
// bonus (10+1 on qty 100) + percent scheme + hidden discount + late
// discount + credit + recovery, across Dec 2026 / Jan 2027, two
// zones/blocks/towns/salesmen/companies + Not Set company.
// Every total is asserted against hand-computed numbers AND against
// invoice/return headers + Group Reports. Scratch SQLite only.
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
const SERVER_PORT = 3995;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `reports47-${process.pid}-`));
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
const svc = require('../src/services/distributionReports47.js');

test('pure: period presets week/month/quarter/custom + leap February', () => {
  assert.deepEqual(svc.periodRanges({ preset: 'week', anchor: '2027-01-01' }).current,
    { from: '2026-12-28', to: '2027-01-03' }); // Friday -> Mon..Sun
  assert.deepEqual(svc.periodRanges({ preset: 'week', anchor: '2027-01-01' }).previous,
    { from: '2026-12-21', to: '2026-12-27' });
  assert.deepEqual(svc.periodRanges({ preset: 'month', anchor: '2027-01-15' }).previous,
    { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(svc.periodRanges({ preset: 'quarter', anchor: '2027-02-15' }).current,
    { from: '2027-01-01', to: '2027-03-31' });
  assert.deepEqual(svc.periodRanges({ preset: 'quarter', anchor: '2027-02-15' }).previous,
    { from: '2026-10-01', to: '2026-12-31' });
  // Leap February custom: 29 days vs the 29 days before it.
  assert.deepEqual(
    svc.periodRanges({ preset: 'custom', from: '2024-02-01', to: '2024-02-29' }).previous,
    { from: '2024-01-03', to: '2024-01-31' });
  assert.throws(() => svc.periodRanges({ preset: 'custom', from: '2027-02-01', to: '2027-01-01' }));
  assert.deepEqual(svc.variance(150, 100), {
    current: 150, previous: 100, change: 50, change_percent: 50,
  });
  assert.equal(svc.variance(2000, 0).change_percent, null);
  assert.equal(svc.heading('qty', 'Qty', true), 'مقدار');
  assert.equal(svc.heading('qty', 'Qty', false), 'Qty');
});

let server; let agent; let adminToken; let matrixToken; let groupToken; let noPermToken;
let productA; let productB; let productC;
let companyA; let companyB; let cust1; let cust2; let cust3; let walkIn;
let invBonus; let invCust2A; let invC;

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
  try { json = JSON.parse(text); } catch { /* binary/html */ }
  return { status: resp.status, json, text, headers: resp.headers };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
async function sale(customerId, items, extra = {}) {
  const total = items.reduce((sum, i) => sum + i.quantity * i.price
    * (1 - (i.item_discount_percentage || 0) / 100), 0);
  const res = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: extra.total_receive >= total && total > 0 ? 'debit' : 'credit',
      sale_type: 'wholesale', wholesale_type: 'unit',
      customer_id: customerId, date: '2027-01-05', payment_method: 'cash',
      gross_amount: items.reduce((s, i) => s + i.quantity * i.price, 0),
      total, total_receive: 0,
      items: items.map((i) => ({
        pack_size: 10, item_discount_percentage: 0,
        sub_total: i.quantity * i.price * (1 - (i.item_discount_percentage || 0) / 100),
        ...i,
      })),
      ...extra,
    },
  });
  assert.equal(res.status, 201, res.text);
  res.json.total = dbNum(`SELECT total FROM sale_invoices WHERE id=${res.json.id};`);
  return res.json;
}
const JAN = 'from=2027-01-01&to=2027-01-31';

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  adminToken = await login('admin@example.com', 'password');
  dbq(`UPDATE settings SET business_mode='both', sale_system='retail_wholesale',
       distribution_grandfathered=1, is_setup_completed=1 WHERE id=1;`);
  dbq(`INSERT INTO categories (name) VALUES ('R47 CAT');
       INSERT INTO brands (name) VALUES ('R47 BRAND A'), ('R47 BRAND B'), ('R47 BRAND FREE');
       INSERT INTO suppliers (name) VALUES ('R47 SUPPLIER');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='R47 CAT';"));
  const brandA = Number(dbq("SELECT id FROM brands WHERE name='R47 BRAND A';"));
  const brandB = Number(dbq("SELECT id FROM brands WHERE name='R47 BRAND B';"));
  const brandFree = Number(dbq("SELECT id FROM brands WHERE name='R47 BRAND FREE';"));
  const supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='R47 SUPPLIER';"));
  walkIn = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  // A: cost 50 retail 100 wholesale 80. B: 20/40/32. C: 10/20/16 (no company).
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price,
       pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price,
       whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('R47-A','R47 PRODUCT A',10,100000,500,1000,50,100,800,80,${catId},${brandA},'R47-BCA'),
              ('R47-B','R47 PRODUCT B',10,100000,200,400,20,40,320,32,${catId},${brandB},'R47-BCB'),
              ('R47-C','R47 PRODUCT C',10,100000,100,200,10,20,160,16,${catId},${brandFree},'R47-BCC');`);
  productA = Number(dbq("SELECT id FROM products WHERE product_code='R47-A';"));
  productB = Number(dbq("SELECT id FROM products WHERE product_code='R47-B';"));
  productC = Number(dbq("SELECT id FROM products WHERE product_code='R47-C';"));
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_purchase_price)
       VALUES (${productA},'R47-BA','2099-01-01',100000,50),
              (${productB},'R47-BB','2099-01-01',100000,20),
              (${productC},'R47-BC','2099-01-01',100000,10);`);
  const open = await api(adminToken, '/api/cash-drawer/open',
    { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, open.text);

  const mk = async (pathName, body) => {
    const r = await api(adminToken, pathName, { method: 'POST', body });
    assert.equal(r.status, 201, `${pathName} ${r.text}`);
    return r.json;
  };
  companyA = (await mk('/api/distribution/companies',
    { name: 'Alpha Pharma', code: 'ALP', brand_ids: [brandA] })).id;
  companyB = (await mk('/api/distribution/companies',
    { name: 'Beta Pharma', code: 'BET', brand_ids: [brandB] })).id;
  const zoneN = (await mk('/api/distribution/zones', { name: 'North Zone' })).id;
  const zoneS = (await mk('/api/distribution/zones', { name: 'South Zone' })).id;
  const blockA = (await mk('/api/distribution/blocks', { name: 'Block A', zone_id: zoneN })).id;
  const blockB = (await mk('/api/distribution/blocks', { name: 'Block B', zone_id: zoneS })).id;
  const townA = (await mk('/api/distribution/towns',
    { name: 'Town Alpha', zone_id: zoneN, block_id: blockA })).id;
  const townB = (await mk('/api/distribution/towns',
    { name: 'Town Beta', zone_id: zoneS, block_id: blockB })).id;
  const salesmanA = (await mk('/api/distribution/salesmen',
    { name: 'Ali Salesman', mobile: '03001110001', role: 'both' })).id;
  const salesmanB = (await mk('/api/distribution/salesmen',
    { name: 'Bilal Salesman', mobile: '03001110002', role: 'both' })).id;
  cust1 = (await mk('/api/customers', {
    name: 'Pharmacy One', phone: '03002220001', town_id: townA,
    distribution_salesman_id: salesmanA, distribution_customer_type: 'Retail Pharmacy',
    credit_limit: 500000, credit_days: 30,
  })).id;
  cust2 = (await mk('/api/customers', {
    name: 'Pharmacy Two', phone: '03002220002', town_id: townB,
    distribution_salesman_id: salesmanB, distribution_customer_type: 'Wholesale',
    credit_limit: 500000, credit_days: 30,
  })).id;
  cust3 = (await mk('/api/customers', {
    name: 'Zero Pharmacy', phone: '03002220003', town_id: townA,
    distribution_salesman_id: salesmanA, distribution_customer_type: 'Retail Pharmacy',
  })).id;

  // Schemes: A Buy 10 Get 1 (Alpha), B 10% off (Beta).
  await mk('/api/distribution/schemes', {
    name: 'R47 Buy 10 Get 1 A', kind: 'bonus', applies_scope: 'product',
    applies_id: productA, company_id: companyA, buy_qty: 10, get_qty: 1,
    valid_from: '2026-01-01', valid_to: '2027-12-31',
  });
  await mk('/api/distribution/schemes', {
    name: 'R47 10 Percent B', kind: 'percent', applies_scope: 'product',
    applies_id: productB, company_id: companyB, percent: 10,
    valid_from: '2026-01-01', valid_to: '2027-12-31',
  });

  // Purchases: Dec 100x50=5,000; Jan 200x50=10,000.
  const purchase = async (qty, date) => {
    const total = qty * 50;
    const r = await api(adminToken, '/api/purchase-invoices', {
      method: 'POST',
      body: {
        supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
        posted_date: date, invoice_number: `R47-PI-${date}`,
        invoice_amount: total, total_amount: total, total_paid: 0,
        items: [{
          product_id: productA, pack_size: 10, pack_quantity: qty / 10,
          unit_quantity: qty, pack_purchase_price: 500, unit_purchase_price: 50,
          sub_total: total, pack_sale_price: 1000, unit_sale_price: 100,
          margin: 50, avg_price: 50, quantity: qty,
        }],
      },
    });
    assert.equal(r.status, 201, r.text);
  };
  await purchase(100, '2026-12-03');
  await purchase(200, '2027-01-03');

  // Previous period (Dec 2026): Cust2 B 50x32=1,600; Cust1 A 20x80=1,600 (+2 bonus).
  await sale(cust2, [{ product_id: productB, quantity: 50, price: 32, batch_number: 'R47-BB' }],
    { date: '2026-12-10' });
  // Percent scheme applies to that Dec B bill too: total 1,440.
  // (asserted in compare numbers below)
  await sale(cust1, [{ product_id: productA, quantity: 20, price: 80, batch_number: 'R47-BA' }],
    { date: '2026-12-15' });

  // Jan: 10+1 proof — qty 100 of A, extra 5% counter discount.
  invBonus = await sale(cust1, [{
    product_id: productA, quantity: 100, price: 80,
    item_discount_percentage: 5, batch_number: 'R47-BA',
  }], { date: '2027-01-05', total_receive: 5000 });
  assert.equal(invBonus.total, 7600);
  assert.equal(dbNum(`SELECT bonus FROM sale_invoice_items WHERE sale_invoice_id=${invBonus.id};`),
    10, '10+1 on qty 100 gives bonus 10');
  invCust2A = await sale(cust2, [{ product_id: productA, quantity: 30, price: 80, batch_number: 'R47-BA' }],
    { date: '2027-01-06' }); // 2,400 + 3 bonus, full credit
  await sale(walkIn, [{ product_id: productB, quantity: 10, price: 40, batch_number: 'R47-BB' }],
    { date: '2027-01-07', sale_type: 'retail', total_receive: 400 });
  await sale(cust1, [{ product_id: productB, quantity: 40, price: 32, batch_number: 'R47-BB' }],
    { date: '2027-01-08', total_receive: 1152 }); // 1,280 - 10% scheme = 1,152
  invC = await sale(cust2, [{ product_id: productC, quantity: 20, price: 16, batch_number: 'R47-BC' }],
    { date: '2027-01-09' }); // 320, Not Set company, credit
  // Return 10 paid A from the bonus bill: unit 76 with the bill's 5%
  // line discount inherited = 722 document total.
  const ret = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: cust1, sale_invoice_id: invBonus.id, date: '2027-01-10',
      settlement_mode: 'credit_note',
      items: [{ product_id: productA, unit_return_quantity: 10, unit_sale_price: 76, batch_number: 'R47-BA' }],
    },
  });
  assert.equal(ret.status, 201, ret.text);
  // Late discount Rs 100 fixed for Cust2 (Alpha), posted.
  const late = await mk('/api/distribution/late-discounts', {
    customer_id: cust2, invoice_ids: [invC.id], kind: 'fixed', amount: 100,
    company_id: companyA, discount_date: '2027-01-12',
  });
  if (late.status !== 'posted') {
    const ap = await api(adminToken, `/api/distribution/late-discounts/${late.id}/approve`,
      { method: 'POST', body: {} });
    assert.equal(ap.status, 200, ap.text);
  }
  // Rest-bonus progress: Cust2 buys 5 more A (no bonus yet, rest 5).
  await sale(cust2, [{ product_id: productA, quantity: 5, price: 80, batch_number: 'R47-BA' }],
    { date: '2027-01-15' }); // 400 credit
  // Recovery: Cust1 pays 2,000 on 20 Jan.
  const rec = await api(adminToken, '/api/distribution/recovery/collect', {
    method: 'POST',
    body: {
      customer_id: cust1, amount: 2000, date: '2027-01-20', method: 'cash',
      salesman_id: salesmanA, allocation_mode: 'oldest_first',
    },
  });
  assert.equal(rec.status, 201, rec.text);

  // Permission users: matrix-only, group-reports-view, none.
  const mkUser = async (name, email, perms) => {
    dbq(`INSERT INTO roles (name, guard_name) VALUES ('${name} Role', 'sanctum');`);
    const roleId = Number(dbq(`SELECT id FROM roles WHERE name='${name} Role';`));
    for (const perm of perms) {
      const pid = Number(dbq(`SELECT id FROM permissions WHERE name='${perm}';`));
      assert.ok(pid > 0, `${perm} seeded`);
      dbq(`INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id) VALUES (${pid}, ${roleId});`);
    }
    const r = await api(adminToken, '/api/users', {
      method: 'POST',
      body: { name, email, password: 'password123', role_id: roleId },
    });
    assert.ok([200, 201].includes(r.status), r.text);
    return login(email, 'password123');
  };
  matrixToken = await mkUser('Matrix Only', 'matrix-only@example.com', ['reports.matrix']);
  groupToken = await mkUser('Group Viewer', 'group-viewer@example.com', ['distribution.reports.view']);
  noPermToken = await mkUser('No Perms', 'no-perms@example.com', []);
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('matrix product x customer: cells, totals = headers + group report', async () => {
  const r = await api(adminToken,
    `/api/distribution/reports/matrix?${JAN}&sale_type=wholesale`);
  assert.equal(r.status, 200, r.text);
  const d = r.json;
  const rowA = d.rows.find((x) => x.label === 'R47 PRODUCT A');
  const rowB = d.rows.find((x) => x.label === 'R47 PRODUCT B');
  const rowC = d.rows.find((x) => x.label === 'R47 PRODUCT C');
  assert.equal(rowA.net_value, 9678); assert.equal(rowA.net_qty, 125);
  assert.equal(rowA.bonus_qty, 13); assert.equal(rowA.last_date, '2027-01-15');
  assert.equal(rowB.net_value, 1152); assert.equal(rowB.net_qty, 40);
  assert.equal(rowC.net_value, 320);
  assert.equal(d.totals.net_value, 11150);
  assert.equal(d.totals.net_qty, 185);
  assert.equal(d.totals.bonus_qty, 13);
  assert.equal(d.totals.return_value, 722);
  const cell = d.cells.find((c) => c.a_label === 'R47 PRODUCT A' && c.b_label === 'Pharmacy One');
  assert.equal(cell.net_value, 6878); assert.equal(cell.net_qty, 90);
  assert.equal(cell.bonus_qty, 10); assert.equal(cell.last_date, '2027-01-05');
  // Header truth: wholesale gross - discount - returns.
  const hdr = dbNum(`SELECT COALESCE(SUM(gross_amount - COALESCE(item_discount,0)
    - COALESCE(discount_amount,0)),0) FROM sale_invoices
    WHERE sale_type='wholesale' AND date>='2027-01-01' AND date<'2027-02-01'
      AND (status IS NULL OR status!='reversed');`);
  const retHdr = dbNum(`SELECT COALESCE(SUM(total),0) FROM sale_returns
    WHERE date>='2027-01-01' AND date<'2027-02-01';`);
  assert.equal(d.totals.net_value, hdr - retHdr);
  // All sale types = Group Reports net sale by product.
  const all = await api(adminToken, `/api/distribution/reports/matrix?${JAN}&sale_type=all`);
  assert.equal(all.json.totals.net_value, 11550);
  const group = await api(adminToken,
    `/api/distribution/reports/group?report_type=sales&group_by=product&${JAN}&compare=none`);
  assert.equal(group.status, 200, group.text);
  assert.equal(group.json.totals.net_sale, 11550);
  // Zero buyers (wholesale scope): Zero Pharmacy + Walk-In.
  const zeroNames = d.zero_buyers.map((z) => z.customer_name);
  assert.ok(zeroNames.includes('Zero Pharmacy'));
  assert.ok(zeroNames.includes('Walk-In Customer'));
  assert.ok(!zeroNames.includes('Pharmacy One'));
});

test('matrix company x product, filters, Not Set, stopped, drill', async () => {
  let r = await api(adminToken,
    `/api/distribution/reports/matrix?${JAN}&sale_type=wholesale&view=company_product`);
  assert.equal(r.status, 200, r.text);
  const alpha = r.json.rows.find((x) => x.label === 'Alpha Pharma');
  const beta = r.json.rows.find((x) => x.label === 'Beta Pharma');
  const notSet = r.json.rows.find((x) => x.label === 'Not Set');
  assert.equal(alpha.net_value, 9678);
  assert.equal(beta.net_value, 1152);
  assert.equal(notSet.net_value, 320, 'unlinked company stays visible');
  assert.equal(r.json.totals.net_value, 11150);
  // Zone / salesman / customer-type filters (invoice snapshot).
  r = await api(adminToken,
    `/api/distribution/reports/matrix?${JAN}&sale_type=wholesale&zone=${encodeURIComponent('North Zone')}`);
  assert.equal(r.json.totals.net_value, 8030); // Cust1 A 6,878 + B 1,152
  r = await api(adminToken,
    `/api/distribution/reports/matrix?${JAN}&sale_type=wholesale&salesman=${encodeURIComponent('Bilal Salesman')}`);
  assert.equal(r.json.totals.net_value, 3120); // Cust2 A 2,800 + C 320
  r = await api(adminToken,
    `/api/distribution/reports/matrix?${JAN}&sale_type=wholesale&customer_type=Wholesale`);
  assert.equal(r.json.totals.net_value, 3120);
  r = await api(adminToken,
    `/api/distribution/reports/matrix?${JAN}&sale_type=wholesale&block=${encodeURIComponent('Block B')}&town=${encodeURIComponent('Town Beta')}`);
  assert.equal(r.json.totals.net_value, 3120);
  // Stopped: product B scope — Pharmacy Two bought B in Dec, not Jan.
  r = await api(adminToken,
    `/api/distribution/reports/matrix?${JAN}&sale_type=wholesale&product_id=${productB}`);
  const stopped = r.json.stopped.find((s) => s.customer_name === 'Pharmacy Two');
  assert.ok(stopped, JSON.stringify(r.json.stopped));
  assert.equal(stopped.previous_qty, 50);
  assert.equal(stopped.previous_value, 1440); // 1,600 - 10% scheme
  assert.equal(stopped.last_date, '2026-12-10');
  // Drill A x Pharmacy One = bill 7,600 - return 722.
  r = await api(adminToken,
    `/api/distribution/reports/matrix/drill?${JAN}&sale_type=wholesale&row_key=${productA}&col_key=${cust1}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.totals.value, 6878);
  assert.equal(r.json.totals.qty, 90);
  assert.equal(r.json.totals.bonus_qty, 10);
  assert.equal(r.json.rows.filter((x) => x.kind === 'return').length, 1);
});

test('scheme cost: 10+1, hidden discount, late, rest due, net rate, margin', async () => {
  let r = await api(adminToken, `/api/distribution/reports/scheme-cost?${JAN}&group_by=scheme`);
  assert.equal(r.status, 200, r.text);
  const bonus = r.json.rows.find((x) => x.label.includes('Buy 10 Get 1'));
  const percent = r.json.rows.find((x) => x.label.includes('10 Percent'));
  // Bonus scheme Jan: paid 135, returned 10, net 125, bonus net 12
  // (10+3 given, 1 clawed), hidden 360, late 100 (company Alpha doc
  // has no scheme, so it sits in Manual — checked below).
  assert.equal(bonus.paid_qty, 135);
  assert.equal(bonus.returned_qty, 10);
  assert.equal(bonus.net_paid_qty, 125);
  assert.equal(bonus.bonus_qty, 12);
  assert.equal(bonus.bonus_clawed, 1);
  assert.equal(bonus.bonus_at_cost, 600);
  assert.equal(bonus.bonus_at_trade, 960);
  assert.equal(bonus.bonus_at_retail, 1200);
  assert.equal(bonus.hidden_discount, 360);
  assert.equal(bonus.true_cost, 960);
  assert.equal(bonus.net_sale, 9640);
  assert.equal(bonus.net_rate, 70.36); // 9,640 / (125+12)
  assert.equal(bonus.cogs, 6850);
  assert.equal(bonus.profit, 2790);
  assert.equal(percent.scheme_discount, 128);
  assert.equal(percent.hidden_discount, 0);
  assert.equal(percent.true_cost, 128);
  assert.equal(percent.net_sale, 1152);
  assert.equal(percent.profit, 352);
  const manual = r.json.rows.find((x) => x.label === 'Manual / No Scheme');
  assert.equal(manual.late_discount, 100);
  assert.equal(r.json.totals.true_cost, 1188);
  assert.equal(r.json.totals.net_sale, 10792);
  assert.equal(r.json.totals.profit, 3042); // - late 100 once
  // Rest due: Pharmacy Two progress 5/10 -> expected 0.5 units.
  const rest = r.json.rest_due.find((x) => x.customer_name === 'Pharmacy Two');
  assert.ok(rest, JSON.stringify(r.json.rest_due));
  assert.equal(rest.progress_qty, 5);
  assert.equal(rest.due_units, 0.5);
  assert.equal(rest.value_at_cost, 25);
  assert.equal(rest.value_at_trade, 40);
  assert.equal(rest.value_at_retail, 50);
  // By company / customer / product reconcile to the same totals.
  r = await api(adminToken, `/api/distribution/reports/scheme-cost?${JAN}&group_by=company`);
  assert.equal(r.json.rows.find((x) => x.label === 'Alpha Pharma').true_cost, 1060);
  assert.equal(r.json.rows.find((x) => x.label === 'Beta Pharma').true_cost, 128);
  assert.equal(r.json.totals.true_cost, 1188);
  r = await api(adminToken, `/api/distribution/reports/scheme-cost?${JAN}&group_by=customer`);
  assert.equal(r.json.rows.find((x) => x.label === 'Pharmacy One').true_cost, 938);
  assert.equal(r.json.rows.find((x) => x.label === 'Pharmacy Two').true_cost, 250);
  const one = r.json.rows.find((x) => x.label === 'Pharmacy One');
  assert.equal(one.bonus_qty, 9, 'bonus 10 given, 1 clawed on return');
  assert.equal(one.hidden_discount, 360);
  r = await api(adminToken, `/api/distribution/reports/scheme-cost?${JAN}&group_by=product`);
  assert.equal(r.json.rows.find((x) => x.label === 'R47 PRODUCT A').true_cost, 960);
  assert.equal(r.json.totals.true_cost, 1188);
});

test('period comparison month vs previous + drill + presets', async () => {
  const r = await api(adminToken,
    '/api/distribution/reports/compare?preset=month&anchor=2027-01-15');
  assert.equal(r.status, 200, r.text);
  const row = (k) => r.json.rows.find((x) => x.key === k);
  assert.deepEqual(r.json.current_range, { from: '2027-01-01', to: '2027-01-31' });
  assert.deepEqual(r.json.previous_range, { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(row('net_sale').current, 11550);
  assert.equal(row('net_sale').previous, 3040); // Dec 1,440 + 1,600
  assert.equal(row('net_sale').change, 8510);
  assert.equal(row('sales_bills').current, 6);
  assert.equal(row('sales_bills').previous, 2);
  assert.equal(row('sales_returns').current, 722);
  assert.equal(row('sales_returns').previous, 0);
  assert.equal(row('bonus_qty').current, 13);
  assert.equal(row('bonus_qty').previous, 2);
  assert.equal(row('net_purchase').current, 10000);
  assert.equal(row('net_purchase').previous, 5000);
  assert.equal(row('net_purchase').change_percent, 100);
  assert.equal(row('recovery').current, 2000);
  assert.equal(row('recovery').previous, 0);
  assert.equal(row('recovery').change_percent, null);
  assert.equal(row('profit').current, 3450);
  assert.equal(row('profit').previous, 940); // 3,040 - (1,100+1,000)
  // Drill recovery + sales.
  let d = await api(adminToken,
    '/api/distribution/reports/compare/drill?preset=month&anchor=2027-01-15&metric=recovery&which=current');
  assert.equal(d.json.total, 2000);
  assert.equal(d.json.rows.length, 1);
  d = await api(adminToken,
    '/api/distribution/reports/compare/drill?preset=month&anchor=2027-01-15&metric=net_sale&which=previous');
  assert.equal(d.json.rows.length, 2);
  // Week / quarter / custom resolve through the API too.
  const q = await api(adminToken,
    '/api/distribution/reports/compare?preset=quarter&anchor=2027-02-15');
  assert.deepEqual(q.json.current_range, { from: '2027-01-01', to: '2027-03-31' });
  const w = await api(adminToken,
    '/api/distribution/reports/compare?preset=week&anchor=2027-01-06');
  assert.deepEqual(w.json.current_range, { from: '2027-01-04', to: '2027-01-10' });
  const c = await api(adminToken,
    '/api/distribution/reports/compare?preset=custom&from=2027-01-01&to=2027-01-31');
  assert.deepEqual(c.json.previous_range, { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(c.json.rows.find((x) => x.key === 'net_sale').current, 11550);
});

test('retail vs wholesale: split sums to total, series sums to totals', async () => {
  const r = await api(adminToken, `/api/distribution/reports/mode-picture?${JAN}`);
  assert.equal(r.status, 200, r.text);
  const retail = r.json.modes.find((m) => m.mode === 'retail');
  const wholesale = r.json.modes.find((m) => m.mode === 'wholesale');
  assert.equal(retail.bills, 1); assert.equal(retail.net_sale, 400);
  assert.equal(retail.profit, 200); assert.equal(retail.margin_percent, 50);
  assert.equal(retail.due, 0); assert.equal(retail.credit_bills, 0);
  assert.equal(wholesale.bills, 5); assert.equal(wholesale.gross, 12400);
  assert.equal(wholesale.discount, 528); assert.equal(wholesale.returns, 722);
  assert.equal(wholesale.net_sale, 11150); assert.equal(wholesale.qty, 185);
  assert.equal(wholesale.bonus_qty, 13); assert.equal(wholesale.cogs, 7900);
  assert.equal(wholesale.profit, 3250);
  assert.equal(r.json.totals.bills, 6);
  assert.equal(r.json.totals.net_sale, retail.net_sale + wholesale.net_sale);
  assert.equal(r.json.totals.net_sale, 11550);
  // Due / credit reconcile to invoice headers exactly.
  const dueDb = dbNum(`SELECT COALESCE(SUM(CASE WHEN total>total_receive
    THEN total-total_receive ELSE 0 END),0) FROM sale_invoices
    WHERE sale_type='wholesale' AND date>='2027-01-01' AND date<'2027-02-01'
      AND (status IS NULL OR status!='reversed');`);
  assert.equal(wholesale.due, dueDb);
  const creditDb = dbNum(`SELECT COUNT(*) FROM sale_invoices
    WHERE sale_type='wholesale' AND total>total_receive
      AND date>='2027-01-01' AND date<'2027-02-01'
      AND (status IS NULL OR status!='reversed');`);
  assert.equal(wholesale.credit_bills, creditDb);
  // Daily series sums to totals; monthly bucket matches too.
  const seriesNet = r.json.series.reduce((s, x) => s + x.total_net, 0);
  assert.equal(Math.round(seriesNet * 100) / 100, 11550);
  const m = await api(adminToken, `/api/distribution/reports/mode-picture?${JAN}&grain=monthly`);
  assert.equal(m.json.series.length, 1);
  assert.equal(m.json.series[0].bucket, '2027-01');
  assert.equal(m.json.series[0].retail_net, 400);
  assert.equal(m.json.series[0].wholesale_net, 11150);
});

test('exports: real XLSX + CSV + landscape print + Urdu headings', async () => {
  for (const slug of ['matrix', 'scheme-cost', 'compare', 'mode-picture']) {
    const qs = slug === 'compare' ? 'preset=month&anchor=2027-01-15' : JAN;
    const x = await fetch(
      `http://127.0.0.1:${SERVER_PORT}/api/distribution/reports/${slug}/export?${qs}&format=xlsx`,
      { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(x.status, 200, slug);
    assert.match(x.headers.get('content-type'), /spreadsheetml/);
    const buf = Buffer.from(await x.arrayBuffer());
    assert.equal(buf.subarray(0, 2).toString(), 'PK', `${slug} xlsx is a real zip`);
    assert.ok(buf.length > 1000);
    const csv = await api(adminToken,
      `/api/distribution/reports/${slug}/export?${qs}&format=csv`);
    assert.equal(csv.status, 200, slug);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    const print = await api(adminToken,
      `/api/distribution/reports/${slug}/export?${qs}&format=print&urdu=1`);
    assert.equal(print.status, 200, slug);
    assert.match(print.text, /A4 landscape/);
    assert.match(print.text, /[\u0600-\u06FF]/, `${slug} Urdu headings`);
  }
  const csv = await api(adminToken,
    `/api/distribution/reports/matrix/export?${JAN}&sale_type=wholesale&format=csv`);
  assert.match(csv.text, /11150/);
  assert.match(csv.text, /Stopped Buying|Zero and Stopped/);
});

test('permissions + licence/mode gate; retail counter never blocked', async () => {
  let r = await api(matrixToken, `/api/distribution/reports/matrix?${JAN}`);
  assert.equal(r.status, 200, r.text);
  r = await api(matrixToken, `/api/distribution/reports/scheme-cost?${JAN}`);
  assert.equal(r.status, 403);
  r = await api(matrixToken, `/api/distribution/reports/matrix/export?${JAN}&format=csv`);
  assert.equal(r.status, 200, 'own report permission may export');
  r = await api(groupToken, `/api/distribution/reports/compare?preset=month&anchor=2027-01-15`);
  assert.equal(r.status, 200, 'existing distribution.reports.view still opens');
  r = await api(noPermToken, `/api/distribution/reports/matrix?${JAN}`);
  assert.equal(r.status, 403);
  r = await api(null, `/api/distribution/reports/matrix?${JAN}`);
  assert.equal(r.status, 401);
  // Retail-only mode: distribution reports close, counter still sells.
  dbq("UPDATE settings SET business_mode='retail' WHERE id=1;");
  r = await api(adminToken, `/api/distribution/reports/matrix?${JAN}`);
  assert.equal(r.status, 403);
  const retailSale = await sale(walkIn,
    [{ product_id: productB, quantity: 1, price: 40, batch_number: 'R47-BB' }],
    { date: '2027-02-01', sale_type: 'retail', total_receive: 40 });
  assert.equal(retailSale.total, 40);
  dbq("UPDATE settings SET business_mode='both' WHERE id=1;");
  r = await api(adminToken, `/api/distribution/reports/matrix?${JAN}`);
  assert.equal(r.status, 200);
});

test('scheme cost: wholesale Trade Scheme / counter bonus is visible, not zero (B1)', async () => {
  // Product C has NO distribution scheme: bonus 10 on qty 100 is a
  // trade/counter bonus. Before the fix scheme-cost read only
  // distribution_scheme_applications and reported zero for it.
  const inv = await sale(cust1,
    [{ product_id: productC, quantity: 100, price: 16, bonus: 10, batch_number: 'R47-BC' }],
    { date: '2027-02-05' });
  assert.equal(dbNum(`SELECT bonus FROM sale_invoice_items WHERE sale_invoice_id=${inv.id};`), 10);
  assert.equal(dbNum(`SELECT COUNT(*) FROM distribution_scheme_applications WHERE invoice_id=${inv.id};`), 0,
    'no distribution application — trade bonus only');
  const FEB = 'from=2027-02-01&to=2027-02-28';
  let r = await api(adminToken, `/api/distribution/reports/scheme-cost?${FEB}&group_by=scheme`);
  assert.equal(r.status, 200, r.text);
  const trade = r.json.rows.find((x) => x.label === 'Trade Scheme / Counter Bonus');
  assert.ok(trade, JSON.stringify(r.json.rows));
  assert.equal(trade.paid_qty, 100);
  assert.equal(trade.bonus_qty, 10);
  assert.equal(trade.bonus_at_cost, 100); // 10 x cost 10
  assert.equal(trade.bonus_at_trade, 160); // 10 x wholesale 16
  assert.equal(trade.bonus_at_retail, 200); // 10 x retail 20
  assert.equal(trade.net_sale, 1600);
  assert.equal(trade.cogs, 1100); // (100 paid + 10 bonus) x 10, once
  assert.equal(trade.true_cost, 100);
  assert.equal(trade.profit, 500);
  assert.equal(r.json.totals.bonus_qty, 10);
  // Same money by product/customer; January distribution totals
  // unchanged (no double count of application bonus lines).
  r = await api(adminToken, `/api/distribution/reports/scheme-cost?${FEB}&group_by=product`);
  assert.equal(r.json.rows.find((x) => x.label === 'R47 PRODUCT C').bonus_qty, 10);
  r = await api(adminToken, `/api/distribution/reports/scheme-cost?${JAN}&group_by=scheme`);
  assert.equal(r.json.totals.true_cost, 1188, 'Jan distribution scheme cost unchanged');
  assert.ok(!r.json.rows.some((x) => x.label === 'Trade Scheme / Counter Bonus'),
    'application bonus lines are not re-counted as trade bonus');
});

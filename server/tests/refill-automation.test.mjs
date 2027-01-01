// Refill automation gap #10 (2026-12-14): days-supply + repeat-interval
// detection, controlled/antibiotic exclusion, queue actions, manual
// opt-in plans, reorder draft totals at current prices, conversion +
// report. WhatsApp is staff-triggered only (unlinked send fails loud).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3459; // unique: insurance-stress owns 3454
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `refill-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
const SQLITE_PATH = process.env.SQLITE_PATH;
const refill = require('../src/services/refill.js');
let agent;

let server; let adminToken;
let chronicId; let secondId; let antibioticId; let controlledId;
let seq = 0;
const iso = (offsetDays) => {
  const d = new Date(); d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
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
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {}; try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: resp.status, json, text };
}
function makeCustomer(label, phone = '03001110000') {
  seq += 1;
  const name = `TEST REFILL ${label} ${seq}`;
  dbq(`INSERT INTO customers (name, phone) VALUES ('${name}', ${phone ? `'${phone}'` : 'NULL'});`);
  return Number(dbq(`SELECT id FROM customers WHERE name='${name}';`));
}
// Direct posted sale rows: full control of date/qty/dosage for detection.
function makeSale(customerId, date, items) {
  seq += 1;
  const total = items.reduce((s, i) => s + i.qty * i.price, 0);
  dbq(`INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total, total_receive, invoice_type, sale_type, status)
       VALUES (${customerId}, 'SI-9${String(seq).padStart(5, '0')}', '${date}', ${total}, ${total}, ${total}, 'debit', 'retail', 'posted');`);
  const invId = Number(dbq('SELECT MAX(id) FROM sale_invoices;'));
  for (const i of items) {
    dbq(`INSERT INTO sale_invoice_items (sale_invoice_id, product_id, pack_size, dosage_instruction, quantity, unit_quantity, price, item_discount_percentage, sub_total, sale_type)
         VALUES (${invId}, ${i.product_id}, 10, ${i.dosage ? `'${i.dosage}'` : 'NULL'}, ${i.qty}, ${i.qty}, ${i.price}, ${i.discount || 0}, ${i.qty * i.price * (1 - (i.discount || 0) / 100)}, 'retail');`);
  }
  return invId;
}
const planOf = (customerId, productId) => {
  const row = dbq(`SELECT id||'|'||cycle_days||'|'||next_due_date||'|'||status||'|'||source FROM refill_plans WHERE customer_id=${customerId} AND product_id=${productId};`);
  if (!row) return null;
  const [id, cycle, due, status, source] = row.split('|');
  return { id: Number(id), cycle_days: Number(cycle), next_due_date: due, status, source };
};

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST REFILL CAT'), ('Antibiotics');
       INSERT INTO brands (name) VALUES ('TEST REFILL BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST REFILL CAT';"));
  const abCatId = Number(dbq("SELECT id FROM categories WHERE name='Antibiotics';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST REFILL BRAND';"));
  const mk = (code, name, cat, extra = '') => {
    dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode ${extra ? ', narcotic, drug_schedule' : ''})
         VALUES ('${code}','${name}','${name}',10,100000,500,1000,50,100,${cat},${brandId},'${code}-BC' ${extra});`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  chronicId = mk('REF-BP', 'Amlodipine 5mg', catId);
  secondId = mk('REF-DM', 'Metformin 500mg', catId);
  antibioticId = mk('REF-AB', 'Amoxicillin 500mg', abCatId);
  controlledId = mk('REF-CT', 'Alprazolam 0.5mg', catId, ", 'yes', 'schedule_h'");
  const login = await api(null, '/api/login', { method: 'POST', body: { email: 'admin@example.com', password: 'password' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  adminToken = login.json.token;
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

test('dosage parsing: patterns, words, abbreviations', () => {
  assert.equal(refill.parseDailyDosage('1-0-1'), 2);
  assert.equal(refill.parseDailyDosage('1-1-1'), 3);
  assert.equal(refill.parseDailyDosage('2 tablets twice daily'), 4);
  assert.equal(refill.parseDailyDosage('1 cap BD'), 2);
  assert.equal(refill.parseDailyDosage('TDS after food'), 3);
  assert.equal(refill.parseDailyDosage('once daily at bedtime'), 1);
  assert.equal(refill.parseDailyDosage('as directed'), null);
  assert.equal(refill.parseDailyDosage(''), null);
});

test('disabled by default: queue empty-flagged, plan/action rejected', async () => {
  const cust = makeCustomer('OFF');
  makeSale(cust, iso(-40), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  const q = await api(adminToken, '/api/refills/queue');
  assert.equal(q.status, 200);
  assert.equal(q.json.refill_enabled, false);
  const plan = await api(adminToken, '/api/refills/plans', {
    method: 'POST', body: { customer_id: cust, product_id: chronicId, cycle_days: 30 },
  });
  assert.equal(plan.status, 422);
  const on = await api(adminToken, '/api/settings', {
    method: 'POST', body: { refill_enabled: 1, refill_reminder_lead_days: 3 },
  });
  assert.equal(on.status, 200, JSON.stringify(on.json).slice(0, 300));
});

test('detection: days-supply from qty/dosage, overdue in queue', async () => {
  const cust = makeCustomer('SUPPLY');
  makeSale(cust, iso(-31), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  const q = await api(adminToken, '/api/refills/queue');
  const row = q.json.data.find((p) => p.customer_id === cust);
  assert.ok(row, 'queue row exists');
  assert.equal(row.cycle_days, 30); // 60 units / 2 per day
  assert.equal(row.next_due_date, iso(-1));
  assert.equal(row.bucket, 'overdue');
});

test('detection: repeat-purchase interval when no dosage', async () => {
  const cust = makeCustomer('INTERVAL');
  for (const offset of [-90, -60, -30]) {
    makeSale(cust, iso(offset), [{ product_id: secondId, qty: 30, price: 50 }]);
  }
  const q = await api(adminToken, '/api/refills/queue');
  const row = q.json.data.find((p) => p.customer_id === cust);
  assert.ok(row);
  assert.equal(row.cycle_days, 30);
  assert.equal(row.next_due_date, iso(0));
  assert.equal(row.bucket, 'due');
});

test('exclusions: antibiotic + controlled never queued; single non-regular no-dosage skipped', async () => {
  const cust = makeCustomer('EXCLUDED');
  makeSale(cust, iso(-40), [
    { product_id: antibioticId, qty: 21, price: 80, dosage: '1-1-1' },
    { product_id: controlledId, qty: 30, price: 60, dosage: '0-0-1' },
    { product_id: chronicId, qty: 10, price: 100 },
  ]);
  await api(adminToken, '/api/refills/sync', { method: 'POST', body: {} });
  assert.equal(planOf(cust, antibioticId), null);
  assert.equal(planOf(cust, controlledId), null);
  assert.equal(planOf(cust, chronicId), null);
  // Manual plan for excluded product is rejected loud.
  const bad = await api(adminToken, '/api/refills/plans', {
    method: 'POST', body: { customer_id: cust, product_id: antibioticId, cycle_days: 7 },
  });
  assert.equal(bad.status, 422);
});

test('queue actions: call, snooze hides, refilled elsewhere advances', async () => {
  const cust = makeCustomer('ACTIONS');
  makeSale(cust, iso(-31), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  await api(adminToken, '/api/refills/sync', { method: 'POST', body: {} });
  const plan = planOf(cust, chronicId);
  const call = await api(adminToken, `/api/refills/plans/${plan.id}/action`, {
    method: 'POST', body: { action: 'call' },
  });
  assert.equal(call.status, 200);
  const snooze = await api(adminToken, `/api/refills/plans/${plan.id}/action`, {
    method: 'POST', body: { action: 'snooze', days: 7 },
  });
  assert.equal(snooze.json.snoozed_until, iso(7));
  let q = await api(adminToken, '/api/refills/queue?bucket=all');
  assert.ok(!q.json.data.some((p) => p.id === plan.id), 'snoozed hidden');
  const elsewhere = await api(adminToken, `/api/refills/plans/${plan.id}/action`, {
    method: 'POST', body: { action: 'refilled_elsewhere' },
  });
  assert.equal(elsewhere.json.next_due_date, iso(30));
  q = await api(adminToken, '/api/refills/queue?bucket=upcoming');
  assert.ok(q.json.data.some((p) => p.id === plan.id));
  const events = dbq(`SELECT GROUP_CONCAT(action) FROM refill_events WHERE plan_id=${plan.id};`);
  assert.match(events, /called/); assert.match(events, /snoozed/); assert.match(events, /refilled_elsewhere/);
});

test('whatsapp: no phone 422; unlinked send fails loud, recorded, not reminded', async () => {
  const noPhone = makeCustomer('NOPHONE', null);
  makeSale(noPhone, iso(-31), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  const withPhone = makeCustomer('PHONE');
  makeSale(withPhone, iso(-31), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  await api(adminToken, '/api/refills/sync', { method: 'POST', body: {} });
  const p1 = planOf(noPhone, chronicId);
  const r1 = await api(adminToken, `/api/refills/plans/${p1.id}/action`, {
    method: 'POST', body: { action: 'whatsapp' },
  });
  assert.equal(r1.status, 422); assert.equal(r1.json.sent, false);
  const p2 = planOf(withPhone, chronicId);
  const r2 = await api(adminToken, `/api/refills/plans/${p2.id}/action`, {
    method: 'POST', body: { action: 'whatsapp' },
  });
  assert.equal(r2.status, 422, JSON.stringify(r2.json));
  assert.equal(r2.json.sent, false);
  assert.equal(dbq(`SELECT COUNT(*) FROM refill_events WHERE plan_id=${p2.id} AND action='whatsapp_failed';`), '1');
  assert.equal(dbq(`SELECT COUNT(*) FROM refill_events WHERE plan_id=${p2.id} AND action='reminded';`), '0');
});

test('manual opt-in plan: cycle respected by sync, pause/opt-out stick', async () => {
  const cust = makeCustomer('MANUAL');
  makeSale(cust, iso(-10), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  const created = await api(adminToken, '/api/refills/plans', {
    method: 'POST', body: { customer_id: cust, product_id: chronicId, cycle_days: 14, reminder_lead_days: 2 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.data.next_due_date, iso(4)); // last buy + manual 14
  await api(adminToken, '/api/refills/sync', { method: 'POST', body: {} });
  assert.equal(planOf(cust, chronicId).cycle_days, 14, 'sync keeps manual cycle');
  const plan = planOf(cust, chronicId);
  await api(adminToken, `/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'opt_out' } });
  await api(adminToken, '/api/refills/sync', { method: 'POST', body: {} });
  assert.equal(planOf(cust, chronicId).status, 'opted_out');
});

test('reorder: repeat last invoice as draft at current prices, exact total', async () => {
  const cust = makeCustomer('REORDER');
  makeSale(cust, iso(-31), [
    { product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' },
    { product_id: secondId, qty: 30, price: 50, discount: 10 },
  ]);
  await api(adminToken, '/api/refills/sync', { method: 'POST', body: {} });
  const plan = planOf(cust, chronicId);
  dbq(`UPDATE products SET unit_sale_price = 120 WHERE id = ${chronicId};`);
  const r = await api(adminToken, `/api/refills/plans/${plan.id}/reorder`, { method: 'POST', body: {} });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  // Current prices: 60 x 120 + 30 x 100 x 0.9 = 7200 + 2700
  assert.equal(r.json.total, 9900);
  assert.equal(r.json.items.length, 2);
  const draftTotal = dbq(`SELECT total_amount FROM invoice_drafts WHERE id=${r.json.draft_id};`);
  assert.equal(Number(draftTotal), 9900);
  dbq(`UPDATE products SET unit_sale_price = 100 WHERE id = ${chronicId};`);
});

test('conversion + report: reminded then bought = converted with revenue, lapsed listed', async () => {
  const cust = makeCustomer('CONVERT');
  makeSale(cust, iso(-31), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  await api(adminToken, '/api/refills/sync', { method: 'POST', body: {} });
  const plan = planOf(cust, chronicId);
  // Simulate a successful staff reminder yesterday, purchase today.
  dbq(`UPDATE refill_plans SET last_reminded_at = '${iso(-1)} 10:00:00' WHERE id = ${plan.id};
       INSERT INTO refill_events (plan_id, customer_id, product_id, action, channel, created_at)
       VALUES (${plan.id}, ${cust}, ${chronicId}, 'reminded', 'whatsapp', '${iso(-1)} 10:00:00');`);
  makeSale(cust, iso(0), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  const lapsedCust = makeCustomer('LAPSED');
  makeSale(lapsedCust, iso(-120), [{ product_id: secondId, qty: 60, price: 50, dosage: '1-0-1' }]);
  const report = await api(adminToken, '/api/refills/report');
  assert.equal(report.status, 200, JSON.stringify(report.json).slice(0, 300));
  assert.ok(report.json.reminded >= 1);
  assert.ok(report.json.converted >= 1);
  assert.ok(report.json.revenue_recovered >= 6000);
  assert.ok(report.json.lapsed >= 1);
  assert.ok(report.json.lapsed_patients.some((p) => p.customer_name.includes('LAPSED')));
  // Conversion recorded once even after another sync.
  await api(adminToken, '/api/refills/sync', { method: 'POST', body: {} });
  assert.equal(dbq(`SELECT COUNT(*) FROM refill_events WHERE plan_id=${plan.id} AND action='converted';`), '1');
});

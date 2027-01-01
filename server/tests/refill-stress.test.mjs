// Refill stress (2026-12-14): dosage matrix, due boundaries, exclusion
// toggles, pause/opt-out action guards, WhatsApp mock success/failure,
// reorder price/stock, conversion double-count, report reconcile,
// queue performance on large history.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3455;
const AGENT_PORT = 3456;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `refill-stress-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(AGENT_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
const SQLITE_PATH = process.env.SQLITE_PATH;
const refill = require('../src/services/refill.js');
let server; let agent; let adminToken; let fakeAgent;
let chronicId; let secondId; let antibioticId; let controlledId; let catId; let brandId;
let seq = 0;
let waMode = 'ok';
const waSent = [];

const iso = (offsetDays) => {
  const d = new Date(); d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(pathname, { method = 'GET', body = null } = {}) {
  const h = { Authorization: `Bearer ${adminToken}` };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {}; try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: resp.status, json, text };
}
function makeCustomer(label, phone = '03001110000') {
  seq += 1;
  const name = `TEST STRESS ${label} ${seq}`;
  dbq(`INSERT INTO customers (name, phone) VALUES ('${name}', ${phone ? `'${phone}'` : 'NULL'});`);
  return Number(dbq(`SELECT id FROM customers WHERE name='${name}';`));
}
function makeSale(customerId, date, items, createdAt = null) {
  seq += 1;
  const total = items.reduce((s, i) => s + i.qty * i.price, 0);
  dbq(`INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total, total_receive, invoice_type, sale_type, status ${createdAt ? ', created_at' : ''})
       VALUES (${customerId}, 'SI-8${String(seq).padStart(5, '0')}', '${date}', ${total}, ${total}, ${total}, 'debit', 'retail', 'posted' ${createdAt ? `, '${createdAt}'` : ''});`);
  const invId = Number(dbq('SELECT MAX(id) FROM sale_invoices;'));
  for (const i of items) {
    dbq(`INSERT INTO sale_invoice_items (sale_invoice_id, product_id, pack_size, dosage_instruction, quantity, unit_quantity, pack_quantity, price, item_discount_percentage, sub_total, sale_type)
         VALUES (${invId}, ${i.product_id}, ${i.pack_size || 10}, ${i.dosage ? `'${i.dosage}'` : 'NULL'}, ${i.qty}, ${i.unit_qty ?? i.qty}, ${i.pack_qty || 0}, ${i.price}, ${i.discount || 0}, ${i.qty * i.price * (1 - (i.discount || 0) / 100)}, 'retail');`);
  }
  return invId;
}
const planOf = (customerId, productId) => {
  const row = dbq(`SELECT id||'|'||cycle_days||'|'||next_due_date||'|'||status FROM refill_plans WHERE customer_id=${customerId} AND product_id=${productId};`);
  if (!row) return null;
  const [id, cycle, due, status] = row.split('|');
  return { id: Number(id), cycle_days: Number(cycle), next_due_date: due, status };
};
const setSettings = (body) => api('/api/settings', { method: 'POST', body });

before(async () => {
  // Fake WhatsApp sidecar: /status connected, /send-text ok or 500.
  fakeAgent = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/status') return res.end(JSON.stringify({ running: true, connected: true, status: 'connected' }));
      if (req.url === '/send-text') {
        if (waMode !== 'ok') { res.statusCode = 500; return res.end(JSON.stringify({ message: 'mock send failure' })); }
        waSent.push(JSON.parse(body || '{}'));
        return res.end(JSON.stringify({ message_id: `mock-${waSent.length}`, recipient: '923001110000@s.whatsapp.net' }));
      }
      res.statusCode = 404; return res.end('{}');
    });
  });
  await new Promise((r) => fakeAgent.listen(AGENT_PORT, '127.0.0.1', r));

  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST STRESS CAT'), ('Antibiotics');
       INSERT INTO brands (name) VALUES ('TEST STRESS BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  catId = Number(dbq("SELECT id FROM categories WHERE name='TEST STRESS CAT';"));
  const abCatId = Number(dbq("SELECT id FROM categories WHERE name='Antibiotics';"));
  brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST STRESS BRAND';"));
  const mk = (code, name, cat, extra = '') => {
    dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode ${extra ? ', narcotic, drug_schedule' : ''})
         VALUES ('${code}','${name}','${name}',10,100000,500,1000,50,100,${cat},${brandId},'${code}-BC' ${extra});`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  chronicId = mk('STR-BP', 'Amlodipine 5mg', catId);
  secondId = mk('STR-DM', 'Metformin 500mg', catId);
  antibioticId = mk('STR-AB', 'Amoxicillin 500mg', abCatId);
  controlledId = mk('STR-CT', 'Alprazolam 0.5mg', catId, ", 'yes', 'schedule_h'");
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  adminToken = (await login.json()).token;
  assert.ok(adminToken);
  const on = await setSettings({ refill_enabled: 1, refill_reminder_lead_days: 3 });
  assert.equal(on.status, 200, JSON.stringify(on.json).slice(0, 300));
});
after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { (await import('../src/services/bookerWatcher.js')).stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { await new Promise((r) => fakeAgent.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('dosage matrix: per-dose counts, hourly, alternate-day, fractions', () => {
  const p = refill.parseDailyDosage;
  assert.equal(p('1-0-1'), 2);
  assert.equal(p('1-1-1-1'), 4);
  assert.equal(p('0.5-0-0.5'), 1);
  assert.equal(p('2 tablets BD'), 4, '2 per dose x BD');
  assert.equal(p('2 puffs TDS'), 6);
  assert.equal(p('1 cap QID'), 4);
  assert.equal(p('1 tablet every 8 hours'), 3);
  assert.equal(p('1 tablet every 6 hours'), 4);
  assert.equal(p('1 tablet every 12 hours'), 2);
  assert.equal(p('1 tablet alternate day'), 0.5);
  assert.equal(p('1 tablet weekly'), 1 / 7);
  assert.equal(p('half tablet twice daily'), 1);
  assert.equal(p('SOS when needed'), null);
  assert.equal(p('as directed by physician'), null);
});

test('due boundaries: overdue/due/upcoming at lead edge, counts reconcile', async () => {
  // cycle 30 from 60 units @1-0-1; sale dates chosen so due = -1,0,+3,+4
  const cases = [[-31, 'overdue'], [-30, 'due'], [-27, 'due'], [-26, 'upcoming']];
  const ids = [];
  for (const [offset] of cases) {
    const cust = makeCustomer(`BOUND${offset}`);
    makeSale(cust, iso(offset), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
    ids.push(cust);
  }
  const q = await api('/api/refills/queue?bucket=all');
  cases.forEach(([, bucket], i) => {
    const row = q.json.data.find((r) => r.customer_id === ids[i]);
    assert.ok(row, `row ${i}`);
    assert.equal(row.bucket, bucket, `due offset case ${i}`);
  });
  // Counts equal bucket tallies over the full active unsnoozed set.
  const tally = { due: 0, overdue: 0, upcoming: 0 };
  for (const r of q.json.data) tally[r.bucket] += 1;
  assert.deepEqual(q.json.counts, tally);
});

test('exclusion toggles: turning exclusion ON removes existing plans from queue', async () => {
  await setSettings({ refill_exclude_controlled: 0, refill_exclude_antibiotics: 0 });
  const cust = makeCustomer('TOGGLE');
  makeSale(cust, iso(-31), [
    { product_id: antibioticId, qty: 90, price: 80, dosage: '1-1-1' },
    { product_id: controlledId, qty: 30, price: 60, dosage: '0-0-1' },
  ]);
  await api('/api/refills/sync', { method: 'POST', body: {} });
  assert.ok(planOf(cust, antibioticId), 'antibiotic plan while exclusion off');
  assert.ok(planOf(cust, controlledId), 'controlled plan while exclusion off');
  await setSettings({ refill_exclude_controlled: 1, refill_exclude_antibiotics: 1 });
  const q = await api('/api/refills/queue?bucket=all');
  assert.ok(!q.json.data.some((r) => r.customer_id === cust),
    'excluded plans must leave the queue when exclusion turned on');
});

test('pause/opt-out: staff actions blocked, resume restores', async () => {
  const cust = makeCustomer('GUARD');
  makeSale(cust, iso(-31), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  await api('/api/refills/sync', { method: 'POST', body: {} });
  const plan = planOf(cust, chronicId);
  await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'opt_out' } });
  for (const action of ['whatsapp', 'call', 'snooze', 'refilled_elsewhere']) {
    const r = await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action } });
    assert.equal(r.status, 422, `${action} on opted-out plan must be blocked`);
  }
  const reorder = await api(`/api/refills/plans/${plan.id}/reorder`, { method: 'POST', body: {} });
  assert.equal(reorder.status, 422, 'reorder on opted-out plan blocked');
  assert.equal(waSent.length, 0, 'nothing sent to opted-out patient');
  await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'resume' } });
  const call = await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'call' } });
  assert.equal(call.status, 200, 'resume restores actions');
  // Paused: whatsapp blocked too.
  await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'pause' } });
  const wa = await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'whatsapp' } });
  assert.equal(wa.status, 422, 'whatsapp on paused plan blocked');
  await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'resume' } });
});

test('snooze boundary: hidden until snooze date, visible on it', async () => {
  const cust = makeCustomer('SNOOZE');
  makeSale(cust, iso(-31), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  await api('/api/refills/sync', { method: 'POST', body: {} });
  const plan = planOf(cust, chronicId);
  await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'snooze', days: 7 } });
  let q = await api('/api/refills/queue?bucket=all');
  assert.ok(!q.json.data.some((r) => r.id === plan.id), 'hidden while snoozed');
  dbq(`UPDATE refill_plans SET snoozed_until='${iso(0)}' WHERE id=${plan.id};`);
  q = await api('/api/refills/queue?bucket=all');
  assert.ok(q.json.data.some((r) => r.id === plan.id), 'visible on snooze expiry date');
});

test('whatsapp mock: success records reminded + template; failure recorded, not reminded', async () => {
  const cust = makeCustomer('WAMOCK');
  makeSale(cust, iso(-31), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  await api('/api/refills/sync', { method: 'POST', body: {} });
  const plan = planOf(cust, chronicId);
  waMode = 'ok';
  const ok = await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'whatsapp' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.sent, true);
  assert.equal(waSent.length, 1);
  assert.match(waSent[0].message, /Amlodipine 5mg/);
  assert.ok(!/\{\w+\}/.test(waSent[0].message), 'template placeholders rendered');
  assert.equal(dbq(`SELECT COUNT(*) FROM refill_events WHERE plan_id=${plan.id} AND action='reminded';`), '1');
  assert.ok(dbq(`SELECT last_reminded_at FROM refill_plans WHERE id=${plan.id};`));
  waMode = 'fail';
  const bad = await api(`/api/refills/plans/${plan.id}/action`, { method: 'POST', body: { action: 'whatsapp' } });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.sent, false);
  assert.equal(dbq(`SELECT COUNT(*) FROM refill_events WHERE plan_id=${plan.id} AND action='whatsapp_failed';`), '1');
  assert.equal(dbq(`SELECT COUNT(*) FROM refill_events WHERE plan_id=${plan.id} AND action='reminded';`), '1',
    'failed send does not add reminded');
  waMode = 'ok';
});

test('reorder: current prices, stock warning surfaced, draft exact', async () => {
  const cust = makeCustomer('REORDER2');
  makeSale(cust, iso(-31), [
    { product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' },
    { product_id: secondId, qty: 30, price: 50, discount: 10 },
  ]);
  await api('/api/refills/sync', { method: 'POST', body: {} });
  const plan = planOf(cust, chronicId);
  dbq(`UPDATE products SET unit_sale_price=130, quantity=0 WHERE id=${chronicId};
       UPDATE products SET unit_sale_price=55 WHERE id=${secondId};`);
  const r = await api(`/api/refills/plans/${plan.id}/reorder`, { method: 'POST', body: {} });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 300));
  assert.equal(r.json.total, 60 * 130 + 30 * 55 * 0.9);
  const line = r.json.items.find((i) => i.product_id === chronicId);
  assert.equal(line.stock_quantity, 0);
  assert.ok((r.json.warnings || []).some((w) => /stock/i.test(w)),
    'out-of-stock line produces a warning for staff');
  dbq(`UPDATE products SET unit_sale_price=100, quantity=100000 WHERE id=${chronicId};
       UPDATE products SET unit_sale_price=100 WHERE id=${secondId};`);
});

test('conversion: once per purchase, pre-reminder purchase not counted, second cycle counts again', async () => {
  const cust = makeCustomer('CONVERT2');
  makeSale(cust, iso(-31), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }]);
  await api('/api/refills/sync', { method: 'POST', body: {} });
  const plan = planOf(cust, chronicId);
  // Purchase created BEFORE the reminder (same day) must not convert.
  makeSale(cust, iso(0), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }],
    `${iso(0)} 08:00:00`);
  dbq(`UPDATE refill_plans SET last_reminded_at='${iso(0)} 12:00:00' WHERE id=${plan.id};`);
  await api('/api/refills/sync', { method: 'POST', body: {} });
  assert.equal(dbq(`SELECT COUNT(*) FROM refill_events WHERE plan_id=${plan.id} AND action='converted';`), '0',
    'purchase before reminder is not a conversion');
  // Remind, then buy after: converts exactly once across repeated syncs.
  dbq(`UPDATE refill_plans SET last_reminded_at='${iso(0)} 12:00:00' WHERE id=${plan.id};`);
  makeSale(cust, iso(0), [{ product_id: chronicId, qty: 60, price: 100, dosage: '1-0-1' }],
    `${iso(0)} 13:00:00`);
  await api('/api/refills/sync', { method: 'POST', body: {} });
  await api('/api/refills/sync', { method: 'POST', body: {} });
  assert.equal(dbq(`SELECT COUNT(*) FROM refill_events WHERE plan_id=${plan.id} AND action='converted';`), '1');
  assert.equal(dbq(`SELECT revenue FROM refill_events WHERE plan_id=${plan.id} AND action='converted';`), '6000');
});

test('report reconcile: API totals equal event ledger for range', async () => {
  const report = await api(`/api/refills/report?from=${iso(-30)}&to=${iso(0)}`);
  assert.equal(report.status, 200);
  const ledger = (action) => Number(dbq(
    `SELECT COUNT(*) FROM refill_events WHERE action='${action}' AND DATE(created_at) >= '${iso(-30)}' AND DATE(created_at) <= '${iso(0)}';`));
  assert.equal(report.json.reminded, ledger('reminded'));
  assert.equal(report.json.converted, ledger('converted'));
  assert.equal(report.json.called, ledger('called'));
  const revenue = Number(dbq(
    `SELECT COALESCE(SUM(revenue),0) FROM refill_events WHERE action='converted' AND DATE(created_at) >= '${iso(-30)}' AND DATE(created_at) <= '${iso(0)}';`));
  assert.equal(report.json.revenue_recovered, revenue);
  assert.ok(report.json.conversion_percent <= 100 || report.json.reminded === 0);
  assert.equal(report.json.due + report.json.overdue + report.json.upcoming, report.json.active_plans);
});

test('queue perf: 18k-sale history sync + queue stays fast', async () => {
  const lines = ['BEGIN TRANSACTION;'];
  for (let c = 0; c < 1500; c++) {
    lines.push(`INSERT INTO customers (name, phone) VALUES ('PERF CUST ${c}', '03002220000');`);
  }
  lines.push('COMMIT;');
  fs.writeFileSync(path.join(scratchDir, 'bulk.sql'), lines.join('\n'));
  execFileSync('sqlite3', [SQLITE_PATH], { input: fs.readFileSync(path.join(scratchDir, 'bulk.sql')) });
  const firstPerf = Number(dbq("SELECT MIN(id) FROM customers WHERE name LIKE 'PERF CUST %';"));
  const sales = ['BEGIN TRANSACTION;'];
  let n = 0;
  for (let c = 0; c < 1500; c++) {
    for (let m = 0; m < 12; m++) {
      n += 1;
      const date = iso(-360 + m * 30);
      sales.push(`INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total, total_receive, invoice_type, sale_type, status)
        VALUES (${firstPerf + c}, 'SI-P${String(n).padStart(6, '0')}', '${date}', 6000, 6000, 6000, 'debit', 'retail', 'posted');`);
      sales.push(`INSERT INTO sale_invoice_items (sale_invoice_id, product_id, pack_size, dosage_instruction, quantity, unit_quantity, price, sub_total, sale_type)
        VALUES ((SELECT MAX(id) FROM sale_invoices), ${chronicId}, 10, '1-0-1', 60, 60, 100, 6000, 'retail');`);
    }
  }
  sales.push('COMMIT;');
  execFileSync('sqlite3', [SQLITE_PATH], { input: sales.join('\n'), maxBuffer: 64 * 1024 * 1024 });
  const t0 = Date.now();
  const q = await api('/api/refills/queue?bucket=all');
  const firstMs = Date.now() - t0;
  assert.equal(q.status, 200);
  assert.ok(q.json.data.length >= 1500, `queue rows ${q.json.data.length}`);
  const t1 = Date.now();
  await api('/api/refills/queue?bucket=all');
  const secondMs = Date.now() - t1;
  console.log(`refill queue perf: first ${firstMs}ms, repeat ${secondMs}ms, rows ${q.json.data.length}`);
  assert.ok(secondMs < 3000, `repeat queue load ${secondMs}ms must stay under 3s`);
});

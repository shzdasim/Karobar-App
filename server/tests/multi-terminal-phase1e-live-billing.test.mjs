// Multi-terminal Phase 1E (2026-12-12): live billing window backend.
//   - transactional outbox: sale/return/void/cancel events commit in
//     the same tx as the money action; a failed outbox insert rolls
//     the sale back; a rejected sale leaves no event
//   - publisher crash recovery: stop publisher, sell (event stays
//     unpublished, subscriber sees nothing), restart publisher ->
//     delivered exactly once, in order; re-drain does not duplicate
//   - WS catch-up: disconnect, sell twice, reconnect ?since= replays
//     exactly the missed events in order, no duplicates
//   - permission: live-billing.view gates API + WS (cashier 403)
//   - standalone ticker: terminal NULL labelled This PC; totals from
//     invoice rows; discount flag; Booker-converted label
//   - server mode: counter sale attributed terminal+cashier, per-
//     terminal day totals sum to shop and match DB
//   - latency: sales with a live subscriber attached stay fast
// Disposable scratch DB only; TEST parties only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3927;
const TLS_PORT = 3928;
const DISCOVERY_PORT = 15367;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `phase1e-live-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_IDENTITY_DIR = path.join(scratchDir, 'identity');
process.env.KAROBAR_TLS_PORT = String(TLS_PORT);
process.env.KAROBAR_DISCOVERY_PORT = String(DISCOVERY_PORT);
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let liveBilling;
let adminToken;
let adminId;
let customerId;
let productId;
const TODAY = new Date();
const todayStr = `${TODAY.getFullYear()}-${String(TODAY.getMonth() + 1).padStart(2, '0')}-${String(TODAY.getDate()).padStart(2, '0')}`;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
async function waitFor(fn, label, timeoutMs = 20000) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
async function api(token, pathname, { method = 'GET', body = null, headers = {}, key = false } = {}) {
  const h = { Authorization: `Bearer ${token}`, ...headers };
  if (key) h['Idempotency-Key'] = crypto.randomUUID();
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
async function login(email, password, cred, deviceLabel) {
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cred ? { 'X-Terminal-Credential': cred } : {}) },
    body: JSON.stringify({ email, password, device_label: deviceLabel }),
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json, token: json.token };
}
function saleBody(amount, extra = {}) {
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: todayStr, payment_method: 'cash',
    gross_amount: amount, total: amount, total_receive: amount,
    items: [{ product_id: productId, pack_size: 10, quantity: amount / 10, price: 10, sub_total: amount }],
    idempotency_key: crypto.randomUUID(),
    ...extra,
  };
}
async function sell(token, amount, extra = {}, headers = {}) {
  const r = await api(token, '/api/sale-invoices', { method: 'POST', headers, body: saleBody(amount, extra) });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}
function connectWs(token, since) {
  const q = since === undefined ? '' : `&since=${since}`;
  const ws = new WebSocket(`ws://127.0.0.1:${SERVER_PORT}/ws/live-billing?token=${encodeURIComponent(token)}${q}`);
  const frames = [];
  const billing = [];
  ws.on('message', (raw) => {
    const frame = JSON.parse(String(raw));
    frames.push(frame);
    if (frame.event === 'billing') billing.push(frame.payload);
  });
  return { ws, frames, billing };
}
const eventCount = () => Number(dbq('SELECT COUNT(*) FROM live_billing_events;'));
const FUTURE_EXP = Math.floor(new Date('2027-12-01T00:00:00Z').getTime() / 1000);

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  liveBilling = (await import('../src/services/liveBilling.js')).default
    || await import('../src/services/liveBilling.js');
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const first = await login('admin@example.com', 'password', null, 'TEST PHASE1E SETUP');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  adminToken = first.token;
  adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  dbq(`INSERT INTO categories (name) VALUES ('TEST PHASE1E CAT');
       INSERT INTO brands (name) VALUES ('TEST PHASE1E BRAND');
       INSERT INTO customers (name, phone) VALUES ('TEST PHASE1E CUSTOMER','03007777777');`);
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST PHASE1E CUSTOMER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PHASE1E CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PHASE1E BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('PHASE1E-A','TEST PHASE1E PRODUCT',10,1000000,100,150,10,15,${catId},${brandId},'994');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='PHASE1E-A';"));
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
});

after(async () => {
  try { liveBilling?.stopLiveBillingPublisher(); } catch { /* ignore */ }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('standalone ticker: sale emits outbox event, recent + totals correct, discount flagged', async () => {
  const sale = await sell(adminToken, 100, {
    discount_percentage: 10, total: 90, total_receive: 90,
  });
  const r = await api(adminToken, '/api/live-billing/recent');
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  assert.equal(r.json.server_mode, false);
  assert.equal(r.json.events.length, 1);
  const ev = r.json.events[0];
  assert.equal(ev.type, 'sale_created');
  assert.equal(ev.entity_id, sale.id);
  assert.equal(ev.posted_number, sale.posted_number);
  assert.equal(ev.amount, 90);
  assert.equal(ev.discount_flag, true, `discount flagged: ${JSON.stringify(ev)}`);
  assert.equal(ev.terminal_id, null);
  assert.equal(ev.source, 'standalone');
  assert.equal(ev.terminal_name, 'This PC');
  assert.equal(ev.user_id, adminId);
  assert.ok(ev.cashier_name, 'cashier name resolved');
  assert.equal(r.json.latest_seq, ev.seq);

  const totals = await api(adminToken, '/api/live-billing/totals');
  assert.equal(totals.status, 200);
  assert.equal(totals.json.date, todayStr);
  assert.equal(totals.json.shop.bills, 1);
  assert.equal(totals.json.shop.gross, 90);
  assert.equal(totals.json.shop.collected, 90);
  assert.equal(totals.json.shop.net, 90);
  assert.equal(totals.json.terminals.length, 1);
  assert.equal(totals.json.terminals[0].terminal_id, null);
});

test('permission: cashier without live-billing.view gets 403 on API and WS', async () => {
  const hash = dbq("SELECT password FROM users WHERE email='admin@example.com';");
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST PHASE1E CASHIER','phase1e-cashier@example.com','${hash}','active');`);
  const cashier = await login('phase1e-cashier@example.com', 'password', null, 'TEST PHASE1E CASHIER');
  assert.equal(cashier.status, 200, JSON.stringify(cashier.json).slice(0, 300));
  assert.equal((await api(cashier.token, '/api/live-billing/recent')).status, 403);
  assert.equal((await api(cashier.token, '/api/live-billing/totals')).status, 403);
  const wsResult = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${SERVER_PORT}/ws/live-billing?token=${encodeURIComponent(cashier.token)}`);
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (req, resp) => resolve(resp.statusCode));
    ws.on('error', () => resolve('error'));
    setTimeout(() => resolve('timeout'), 5000);
  });
  assert.equal(wsResult, 403, `WS refused for cashier: ${wsResult}`);
});

test('atomicity: rejected sale leaves no event; outbox failure rolls the sale back', async () => {
  const beforeCount = eventCount();
  // Rejected sale (quantity far beyond stock) -> 422, no event.
  const bad = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(100, {
      items: [{ product_id: productId, pack_size: 10, quantity: 99999999, price: 10, sub_total: 100 }],
    }),
  });
  assert.ok(bad.status >= 400, `oversell rejected: ${bad.status}`);
  assert.equal(eventCount(), beforeCount, 'no event for rejected sale');

  // Force the outbox insert to fail for one amount: the whole sale
  // transaction must roll back — no invoice, no event, no stock move.
  const invoicesBefore = Number(dbq('SELECT COUNT(*) FROM sale_invoices;'));
  const stockBefore = Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`));
  dbq(`CREATE TRIGGER phase1e_fail_outbox BEFORE INSERT ON live_billing_events
       WHEN NEW.amount > 700 BEGIN SELECT RAISE(ABORT, 'forced outbox failure'); END;`);
  try {
    const doomed = await api(adminToken, '/api/sale-invoices', {
      method: 'POST', body: saleBody(770, {
        gross_amount: 777, total: 777, total_receive: 777,
        items: [{ product_id: productId, pack_size: 10, quantity: 77.7, price: 10, sub_total: 777 }],
      }),
    });
    assert.ok(doomed.status >= 400, `sale with failing outbox rejected: ${doomed.status} ${JSON.stringify(doomed.json).slice(0, 200)}`);
  } finally {
    dbq('DROP TRIGGER phase1e_fail_outbox;');
  }
  assert.equal(Number(dbq('SELECT COUNT(*) FROM sale_invoices;')), invoicesBefore,
    'invoice rolled back with the outbox failure');
  assert.equal(eventCount(), beforeCount, 'no orphan event');
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${productId};`)), stockBefore,
    'stock untouched by rolled-back sale');
});

test('WS replay + live delivery, deduped by seq', async () => {
  const { ws, frames, billing } = connectWs(adminToken, 0);
  try {
    await waitFor(() => frames.some((f) => f.event === 'connected'), 'ws connected');
    assert.ok(billing.length >= 1, 'replayed existing events');
    const seqs = billing.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'replay in seq order');
    assert.equal(new Set(seqs).size, seqs.length, 'no duplicate seqs');

    const sale = await sell(adminToken, 100);
    await waitFor(() => billing.some((e) => e.entity_id === sale.id && e.type === 'sale_created'),
      'live event delivered');
    const all = billing.map((e) => e.seq);
    assert.equal(new Set(all).size, all.length, 'still no duplicates after live event');
  } finally {
    ws.close();
  }
});

test('publisher crash recovery: unpublished event delivered once after restart, in order', async () => {
  const { ws, frames, billing } = connectWs(adminToken);
  try {
    await waitFor(() => frames.some((f) => f.event === 'connected'), 'ws connected');
    liveBilling.stopLiveBillingPublisher();
    const saleA = await sell(adminToken, 100);
    const saleB = await sell(adminToken, 200);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(billing.some((e) => e.entity_id === saleA.id), false,
      'nothing delivered while publisher down');
    assert.equal(Number(dbq('SELECT COUNT(*) FROM live_billing_events WHERE published_at IS NULL;')), 2,
      'both events durably unpublished (crash window)');

    liveBilling.startLiveBillingPublisher();
    await waitFor(() => billing.some((e) => e.entity_id === saleB.id), 'recovery delivery');
    const got = billing.filter((e) => [saleA.id, saleB.id].includes(e.entity_id));
    assert.deepEqual(got.map((e) => e.entity_id), [saleA.id, saleB.id], 'delivered in order');
    assert.equal(Number(dbq('SELECT COUNT(*) FROM live_billing_events WHERE published_at IS NULL;')), 0,
      'outbox drained');

    // Re-drain (redelivery attempt) must not duplicate to the client:
    // published rows are not re-sent, and seq dedupe covers the rest.
    await liveBilling.drainOutbox();
    await new Promise((r) => setTimeout(r, 400));
    const seqs = billing.map((e) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length, 'no duplicates after re-drain');
  } finally {
    liveBilling.startLiveBillingPublisher();
    ws.close();
  }
});

test('catch-up: reconnect with since replays exactly the missed events', async () => {
  const first = connectWs(adminToken);
  await waitFor(() => first.frames.some((f) => f.event === 'connected'), 'first ws');
  const lastSeq = first.frames.find((f) => f.event === 'connected').payload.latest_seq;
  first.ws.close();
  await new Promise((r) => setTimeout(r, 300));

  const saleA = await sell(adminToken, 100);
  const saleB = await sell(adminToken, 100);

  const second = connectWs(adminToken, lastSeq);
  try {
    await waitFor(() => second.frames.some((f) => f.event === 'connected'), 'second ws');
    assert.deepEqual(second.billing.map((e) => e.entity_id), [saleA.id, saleB.id],
      'exactly the missed events, in order');
    // HTTP backfill agrees.
    const r = await api(adminToken, `/api/live-billing/recent?since=${lastSeq}`);
    assert.deepEqual(r.json.events.map((e) => e.entity_id), [saleA.id, saleB.id]);
  } finally {
    second.ws.close();
  }
});

test('return, void, cancel events; totals net correctly; Booker label', async () => {
  const sale = await sell(adminToken, 150, {
    items: [{ product_id: productId, pack_size: 10, quantity: 10, price: 15, sub_total: 150 }],
  });
  const ret = await api(adminToken, '/api/sale-returns', {
    method: 'POST', key: true,
    body: {
      customer_id: customerId, sale_invoice_id: sale.id, date: todayStr,
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 10, unit_sale_price: 15 }],
    },
  });
  assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 300));

  const voidSale = await sell(adminToken, 100);
  const rev = await api(adminToken, `/api/sale-invoices/${voidSale.id}/reverse`, {
    method: 'POST', key: true, body: { reason: 'TEST PHASE1E void' },
  });
  assert.equal(rev.status, 200, JSON.stringify(rev.json).slice(0, 300));

  const cancelSale = await sell(adminToken, 100);
  const del = await api(adminToken, `/api/sale-invoices/${cancelSale.id}`, {
    method: 'DELETE', key: true,
  });
  assert.equal(del.status, 200, JSON.stringify(del.json).slice(0, 300));

  const r = await api(adminToken, '/api/live-billing/recent?limit=100');
  const types = r.json.events.map((e) => e.type);
  assert.ok(types.includes('sale_return_created'), `return event: ${types}`);
  const voidEv = r.json.events.find((e) => e.type === 'sale_void');
  assert.ok(voidEv && voidEv.entity_id === voidSale.id && voidEv.detail.reason === 'TEST PHASE1E void');
  const cancelEv = r.json.events.find((e) => e.type === 'sale_cancelled');
  assert.ok(cancelEv && cancelEv.entity_id === cancelSale.id
    && cancelEv.posted_number === cancelSale.posted_number,
    'cancel event survives invoice hard-delete with its number');

  // Booker-converted label: link an invoice to an order request.
  dbq(`UPDATE sale_invoices SET order_request_id = 999999 WHERE id = ${sale.id};`);
  const r2res = await api(adminToken, '/api/live-billing/recent?limit=100');
  const bookerEv = r2res.json.events.find((e) => e.type === 'sale_created' && e.entity_id === sale.id);
  assert.equal(bookerEv.source, 'booker', 'booker-converted sale labelled');
  dbq(`UPDATE sale_invoices SET order_request_id = NULL WHERE id = ${sale.id};`);

  // Totals vs DB ground truth.
  const totals = await api(adminToken, '/api/live-billing/totals');
  const dbGross = Number(dbq(
    `SELECT COALESCE(SUM(total),0) FROM sale_invoices WHERE date='${todayStr}' AND COALESCE(status,'posted') <> 'reversed';`));
  const dbReturns = Number(dbq(
    `SELECT COALESCE(SUM(total),0) FROM sale_returns WHERE date='${todayStr}';`));
  assert.equal(totals.json.shop.gross, dbGross, 'gross matches DB');
  assert.equal(totals.json.shop.returns, dbReturns, 'returns match DB');
  assert.equal(totals.json.shop.net, Math.round((dbGross - dbReturns) * 100) / 100);
});

test('server mode: counter attribution + per-terminal totals sum to shop', async () => {
  const payload = JSON.stringify({ tier: 'platinum', seats: 3, exp: FUTURE_EXP }).replace(/'/g, "''");
  dbq(`DELETE FROM licenses;
       INSERT INTO licenses (license_key, payload, valid, status, expires_at)
       VALUES ('KRBL.testkey', '${payload}', 1, 'valid', '2027-12-01 00:00:00');`);
  const enable = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: true } });
  assert.equal(enable.status, 200, JSON.stringify(enable.json).slice(0, 300));

  const created = await api(adminToken, '/api/terminals', {
    method: 'POST', body: { name: 'TEST PHASE1E Counter', uuid: 'phase1e-device-a' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 300));
  const auth = await api(adminToken, `/api/terminals/${created.json.terminal.id}/authorize`, { method: 'POST' });
  assert.equal(auth.status, 200, JSON.stringify(auth.json).slice(0, 300));
  const counter = auth.json.terminal;
  const cred = auth.json.credential;

  const counterLogin = await login('admin@example.com', 'password', cred, 'TEST PHASE1E COUNTER');
  assert.equal(counterLogin.status, 200);
  const sale = await sell(counterLogin.token, 300, {}, { 'X-Terminal-Credential': cred });

  const r = await api(adminToken, '/api/live-billing/recent?limit=100');
  assert.equal(r.json.server_mode, true);
  const ev = r.json.events.find((e) => e.entity_id === sale.id);
  assert.ok(ev, 'counter sale event present');
  assert.equal(ev.terminal_id, counter.id);
  assert.equal(ev.terminal_name, 'TEST PHASE1E Counter');
  assert.equal(ev.source, 'counter');
  assert.equal(ev.user_id, adminId);

  const totals = await api(adminToken, '/api/live-billing/totals');
  const counterBucket = totals.json.terminals.find((t) => t.terminal_id === counter.id);
  assert.ok(counterBucket, 'counter bucket present');
  assert.equal(counterBucket.bills, 1);
  assert.equal(counterBucket.gross, 300);
  const sumGross = totals.json.terminals.reduce((a, t) => a + t.gross, 0);
  assert.equal(Math.round(sumGross * 100) / 100, totals.json.shop.gross,
    'per-terminal gross sums to shop gross');
});

test('latency: sales with live subscriber attached stay fast', async () => {
  // Counter credential needed in server mode; reuse admin via server
  // terminal credential issued through the registry API.
  const list = await api(adminToken, '/api/terminals');
  const serverTerminal = list.json.terminals.find((t) => t.is_server || t.kind === 'server');
  assert.ok(serverTerminal, 'server terminal listed');
  const issued = await api(adminToken, `/api/terminals/${serverTerminal.id}/rotate-credential`, { method: 'POST' });
  assert.equal(issued.status, 200, JSON.stringify(issued.json).slice(0, 300));
  const serverCred = issued.json.credential;
  assert.ok(serverCred, 'server credential issued');

  const { ws, frames, billing } = connectWs(adminToken);
  try {
    await waitFor(() => frames.some((f) => f.event === 'connected'), 'ws connected');
    const times = [];
    for (let i = 0; i < 20; i++) {
      const start = Date.now();
      await sell(adminToken, 100, {}, { 'X-Terminal-Credential': serverCred });
      times.push(Date.now() - start);
    }
    await waitFor(() => billing.filter((e) => e.type === 'sale_created').length >= 20,
      'all 20 events delivered');
    times.sort((a, b) => a - b);
    const p50 = times[Math.floor(times.length * 0.5)];
    const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
    console.log(`[phase1e] sale latency with subscriber: p50=${p50}ms p95=${p95}ms max=${times[times.length - 1]}ms`);
    assert.ok(p95 < 750, `sale p95 ${p95}ms under Phase 0 criterion 750ms`);
    const seqs = billing.map((e) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length, 'no duplicate deliveries under load');
  } finally {
    ws.close();
  }
});

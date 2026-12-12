// Multi-terminal Phase 1D sub-task C (2026-12-12): counter operations
// under server mode + diagnostics surface.
//   - Platinum 3 seats incl. server; two authorized counters; the SAME
//     user logged in on both counters at once (neither kicked)
//   - concurrent sales from both terminals: unique contiguous invoice
//     numbers, per-sale terminal attribution correct
//   - concurrent sale of the last pack (FEFO earliest-expiry batch):
//     exactly one wins, loser 422, no oversell, later batch untouched
//   - concurrent returns of the same invoice line: exactly one posts
//   - concurrent drawer payout + cash sale: one shop-wide drawer
//     session, drawer expected == Cash in Hand exactly
//   - browser POS block: server mode + no terminal credential sale is
//     401 terminal_identity_missing; back-office GETs still 200
//   - blocked terminal sale is 403
//   - GET /api/server/diagnostics carries multi_terminal (terminals,
//     seats, pairing, TLS, discovery, fingerprint, idempotency counts,
//     writer inventory summary)
// Disposable scratch DB only; TEST parties only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3917;
const TLS_PORT = 3918;
const DISCOVERY_PORT = 15357;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `phase1d-ops-${process.pid}-`));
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
let adminToken;
let adminId;
let customerId;
let productId;
let probeProductId;
let serverTerminal;
let counterA; let credA; let tokenA;
let counterB; let credB; let tokenB;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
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
async function login(cred, deviceLabel) {
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cred ? { 'X-Terminal-Credential': cred } : {}) },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password', device_label: deviceLabel }),
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json, token: json.token };
}
function saleBody(amount, extra = {}) {
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
    gross_amount: amount, total: amount, total_receive: amount,
    items: [{ product_id: productId, pack_size: 10, quantity: amount / 10, price: 10, sub_total: amount }],
    idempotency_key: crypto.randomUUID(),
    ...extra,
  };
}
const cashBalance = () => Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
const FUTURE_EXP = Math.floor(new Date('2027-12-01T00:00:00Z').getTime() / 1000);

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const first = await login(null, 'TEST PHASE1D SETUP');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  adminToken = first.token;
  adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  dbq(`INSERT INTO categories (name) VALUES ('TEST PHASE1D CAT');
       INSERT INTO brands (name) VALUES ('TEST PHASE1D BRAND');
       INSERT INTO customers (name, phone) VALUES ('TEST PHASE1D CUSTOMER','03006666666');`);
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST PHASE1D CUSTOMER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PHASE1D CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PHASE1D BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('PHASE1D-A','TEST PHASE1D PRODUCT',10,100000,100,150,10,15,${catId},${brandId},'996');
       INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('PHASE1D-PROBE','TEST PHASE1D PROBE',10,110,100,150,10,15,${catId},${brandId},'995');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='PHASE1D-A';"));
  probeProductId = Number(dbq("SELECT id FROM products WHERE product_code='PHASE1D-PROBE';"));
  // FEFO probe stock: one last pack (10u) in the earliest-expiry batch,
  // deep stock in a later batch that must stay untouched by the race.
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_purchase_price, unit_purchase_price, pack_sale_price, unit_sale_price)
       VALUES (${probeProductId}, 'PHASE1D-EARLY', '2027-01-01', 10, 100, 10, 150, 15);
       INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_purchase_price, unit_purchase_price, pack_sale_price, unit_sale_price)
       VALUES (${probeProductId}, 'PHASE1D-LATE', '2028-01-01', 100, 100, 10, 150, 15);`);
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  // Open the one shop-wide drawer before server mode (standalone path).
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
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

test('setup: Platinum server mode, server + two authorized counters fill 3 seats; same user on both', async () => {
  const payload = JSON.stringify({ tier: 'platinum', seats: 3, exp: FUTURE_EXP }).replace(/'/g, "''");
  dbq(`DELETE FROM licenses;
       INSERT INTO licenses (license_key, payload, valid, status, expires_at)
       VALUES ('KRBL.testkey', '${payload}', 1, 'valid', '2027-12-01 00:00:00');`);
  let r = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.server_mode, true);
  serverTerminal = r.json.server_terminal;
  assert.equal(serverTerminal.kind, 'server');

  for (const [name, uuid] of [['TEST Counter A', 'phase1d-device-a'], ['TEST Counter B', 'phase1d-device-b']]) {
    const created = await api(adminToken, '/api/terminals', { method: 'POST', body: { name, uuid } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const auth = await api(adminToken, `/api/terminals/${created.json.terminal.id}/authorize`, { method: 'POST' });
    assert.equal(auth.status, 200, JSON.stringify(auth.json));
    assert.ok(auth.json.credential, 'authorize issues credential once');
    if (!counterA) { counterA = auth.json.terminal; credA = auth.json.credential; }
    else { counterB = auth.json.terminal; credB = auth.json.credential; }
  }
  const list = await api(adminToken, '/api/terminals');
  assert.deepEqual([list.json.seats.used, list.json.seats.allowed, list.json.seats.unlimited], [3, 3, false],
    'server + 2 counters = 3 Platinum seats');

  // Same login on both counters simultaneously — neither is kicked,
  // each token records its own terminal.
  const a = await login(credA, 'TEST PHASE1D COUNTER A');
  const b = await login(credB, 'TEST PHASE1D COUNTER B');
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(b.status, 200, JSON.stringify(b.json));
  tokenA = a.token; tokenB = b.token;
  assert.notEqual(tokenA, tokenB);
  assert.equal((await api(tokenA, '/api/user')).status, 200, 'counter A session alive after B login');
  assert.equal((await api(tokenB, '/api/user')).status, 200, 'counter B session alive');
  assert.equal(dbq("SELECT terminal_id FROM personal_access_tokens WHERE device_label='TEST PHASE1D COUNTER A' ORDER BY id DESC LIMIT 1;"),
    String(counterA.id));
  assert.equal(dbq("SELECT terminal_id FROM personal_access_tokens WHERE device_label='TEST PHASE1D COUNTER B' ORDER BY id DESC LIMIT 1;"),
    String(counterB.id));
});

test('diagnostics: multi_terminal carries terminals, seats, pairing, TLS, discovery, fingerprint, idempotency, writer inventory', async () => {
  const r = await api(adminToken, '/api/server/diagnostics');
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 400));
  const mt = r.json.multi_terminal;
  assert.ok(mt, 'multi_terminal present');
  assert.equal(mt.server_mode, true);
  assert.equal(mt.terminals.length, 3);
  const serverRow = mt.terminals.find((t) => t.is_server);
  assert.ok(serverRow && serverRow.id === serverTerminal.id && serverRow.online === true, 'server row online');
  for (const c of [counterA, counterB]) {
    const row = mt.terminals.find((t) => t.id === c.id);
    assert.ok(row, `terminal ${c.id} listed`);
    assert.equal(row.status, 'authorized');
    assert.equal(row.is_server, false);
    assert.ok('last_seen_at' in row && 'online' in row);
  }
  assert.deepEqual([mt.seats.used, mt.seats.allowed, mt.seats.unlimited], [3, 3, false]);
  assert.equal(mt.pairing.code_open, false);
  assert.equal(mt.pairing.pending_requests, 0);
  assert.equal(mt.tls.listening, true, `TLS listening: ${JSON.stringify(mt.tls)}`);
  assert.equal(mt.tls.port, TLS_PORT);
  assert.equal(mt.discovery.advertising, true, `discovery advertising: ${JSON.stringify(mt.discovery)}`);
  assert.ok(mt.server_fingerprint && mt.server_fingerprint.length >= 32, 'fingerprint present');
  assert.equal(typeof mt.idempotency.total, 'number');
  assert.equal(typeof mt.idempotency.tombstones, 'number');
  assert.equal(typeof mt.idempotency.bodies_retained, 'number');
  assert.ok(mt.writer_inventory, 'writer inventory summary present');
  assert.equal(mt.writer_inventory.unclassified, 0, 'every mutating route classified');
  assert.equal(mt.writer_inventory.double, 0);
  assert.ok(mt.writer_inventory.covered > 0 && mt.writer_inventory.total >= mt.writer_inventory.covered);
  assert.ok(r.json.checks.some((c) => c.id === 'multi_terminal'), 'multi_terminal check card');
});

test('concurrent sales from both terminals: unique contiguous numbers, attribution per terminal', async () => {
  const lanes = [
    { token: tokenA, cred: credA, terminalId: counterA.id },
    { token: tokenB, cred: credB, terminalId: counterB.id },
  ];
  const jobs = [];
  for (let i = 0; i < 6; i++) {
    const lane = lanes[i % 2];
    jobs.push(api(lane.token, '/api/sale-invoices', {
      method: 'POST',
      headers: { 'X-Terminal-Credential': lane.cred },
      body: saleBody(100),
    }).then((r) => ({ ...r, terminalId: lane.terminalId })));
  }
  const results = await Promise.all(jobs);
  for (const r of results) assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 300));
  const numbers = results.map((r) => (r.json.invoice || r.json).posted_number);
  assert.equal(new Set(numbers).size, 6, `unique invoice numbers: ${numbers}`);
  const suffixes = numbers.map((n) => Number(String(n).replace(/^SI-/, ''))).sort((x, y) => x - y);
  assert.deepEqual(suffixes, suffixes.map((_, i) => suffixes[0] + i),
    `contiguous invoice numbers: ${numbers}`);
  for (const r of results) {
    const id = (r.json.invoice || r.json).id;
    assert.equal(dbq(`SELECT terminal_id || '|' || user_id FROM sale_invoices WHERE id=${id};`),
      `${r.terminalId}|${adminId}`, `sale ${id} attributed to its terminal + same user`);
  }
});

test('concurrent last-pack FEFO sale: one wins, one 422, no oversell, later batch untouched', async () => {
  const body = () => ({
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
    gross_amount: 150, total: 150, total_receive: 150,
    items: [{
      product_id: probeProductId, pack_size: 10, quantity: 10, price: 15, sub_total: 150,
      batch_number: 'PHASE1D-EARLY', expiry: '2027-01-01',
    }],
    idempotency_key: crypto.randomUUID(),
  });
  const [a, b] = await Promise.all([
    api(tokenA, '/api/sale-invoices', { method: 'POST', headers: { 'X-Terminal-Credential': credA }, body: body() }),
    api(tokenB, '/api/sale-invoices', { method: 'POST', headers: { 'X-Terminal-Credential': credB }, body: body() }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 422],
    `exactly one last-pack sale wins: ${a.status}/${b.status} ${JSON.stringify([a.json, b.json]).slice(0, 400)}`);
  assert.equal(dbq(`SELECT quantity FROM batches WHERE product_id=${probeProductId} AND batch_number='PHASE1D-EARLY';`), '0',
    'earliest-expiry batch drained to exactly zero, never negative');
  assert.equal(dbq(`SELECT quantity FROM batches WHERE product_id=${probeProductId} AND batch_number='PHASE1D-LATE';`), '100',
    'later batch untouched');
  assert.equal(dbq(`SELECT quantity FROM products WHERE id=${probeProductId};`), '100',
    'product stock decremented once only');
});

test('concurrent returns of the same invoice line: exactly one posts', async () => {
  const sale = await api(tokenA, '/api/sale-invoices', {
    method: 'POST',
    headers: { 'X-Terminal-Credential': credA },
    body: saleBody(150, {
      items: [{ product_id: productId, pack_size: 10, quantity: 10, price: 15, sub_total: 150 }],
    }),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  const invoiceId = (sale.json.invoice || sale.json).id;
  const returnBody = () => ({
    customer_id: customerId, sale_invoice_id: invoiceId, date: '2026-12-12',
    settlement_mode: 'cash_refund', payment_method: 'cash',
    items: [{ product_id: productId, unit_return_quantity: 10, unit_sale_price: 15 }],
  });
  const [a, b] = await Promise.all([
    api(tokenA, '/api/sale-returns', { method: 'POST', key: true, headers: { 'X-Terminal-Credential': credA }, body: returnBody() }),
    api(tokenB, '/api/sale-returns', { method: 'POST', key: true, headers: { 'X-Terminal-Credential': credB }, body: returnBody() }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 422],
    `exactly one return posts: ${a.status}/${b.status} ${JSON.stringify([a.json, b.json]).slice(0, 400)}`);
  assert.equal(dbq(`SELECT COUNT(*) FROM sale_returns WHERE sale_invoice_id=${invoiceId};`), '1',
    'one return row only');
});

test('concurrent drawer payout + cash sale: one shop-wide session, mirror exact', async () => {
  const before = await api(tokenA, '/api/cash-drawer/current?summary_only=true');
  assert.equal(before.status, 200, JSON.stringify(before.json).slice(0, 300));
  assert.equal(before.json.is_open, true);
  const expectedBefore = Number(before.json.summary.expected_balance);
  const cashBefore = cashBalance();
  assert.equal(expectedBefore, cashBefore, 'drawer and Cash in Hand agree before');
  assert.equal(dbq("SELECT COUNT(*) FROM cash_drawer_sessions WHERE status='open';"), '1', 'one open session');

  const [payout, sale] = await Promise.all([
    api(tokenA, '/api/cash-drawer/transaction', {
      method: 'POST', key: true, headers: { 'X-Terminal-Credential': credA },
      body: { type: 'cash_out', amount: 40, notes: 'TEST PHASE1D payout' },
    }),
    api(tokenB, '/api/sale-invoices', {
      method: 'POST', headers: { 'X-Terminal-Credential': credB }, body: saleBody(200),
    }),
  ]);
  assert.equal(payout.status, 200, JSON.stringify(payout.json).slice(0, 300));
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));

  const after = await api(tokenB, '/api/cash-drawer/current?summary_only=true');
  assert.equal(after.json.is_open, true);
  assert.equal(Number(after.json.summary.expected_balance), expectedBefore + 160,
    'drawer expected moved by sale 200 - payout 40 exactly');
  assert.equal(cashBalance(), cashBefore + 160, 'Cash in Hand moved identically');
  assert.equal(Number(after.json.summary.expected_balance), cashBalance(), 'mirror exact after race');
  assert.equal(dbq("SELECT COUNT(*) FROM cash_drawer_sessions WHERE status='open';"), '1',
    'still one shop-wide session');

  // A second counter opening the drawer gets the SAME session back.
  const reopen = await api(tokenB, '/api/cash-drawer/open', {
    method: 'POST', key: true, headers: { 'X-Terminal-Credential': credB },
    body: { opening_balance: 999999 },
  });
  assert.equal(reopen.status, 200, JSON.stringify(reopen.json).slice(0, 300));
  assert.equal(reopen.json.already_open, true);
  assert.equal(dbq("SELECT COUNT(*) FROM cash_drawer_sessions WHERE status='open';"), '1');
  assert.equal(cashBalance(), cashBefore + 160, 're-open did not re-align Cash in Hand');
});

test('browser POS block: no-credential sale 401 terminal_identity_missing; back-office reads 200', async () => {
  const sale = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(100) });
  assert.equal(sale.status, 401, JSON.stringify(sale.json).slice(0, 300));
  assert.equal(sale.json.code, 'terminal_identity_missing');
  for (const pathname of ['/api/products', '/api/reports/current-stock', '/api/dashboard/overview']) {
    const r = await api(adminToken, pathname);
    assert.equal(r.status, 200, `${pathname} back-office read still works: ${JSON.stringify(r.json).slice(0, 200)}`);
  }
});

test('blocked terminal cannot sell (403); unblock restores; diagnostics reflect activity', async () => {
  let r = await api(adminToken, `/api/terminals/${counterB.id}/block`, { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const refused = await api(tokenB, '/api/sale-invoices', {
    method: 'POST', headers: { 'X-Terminal-Credential': credB }, body: saleBody(100),
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.json).slice(0, 300));
  assert.equal(refused.json.terminal_status, 'blocked');
  r = await api(adminToken, `/api/terminals/${counterB.id}/unblock`, { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.json));

  const diag = await api(adminToken, '/api/server/diagnostics');
  assert.equal(diag.status, 200);
  const mt = diag.json.multi_terminal;
  assert.ok(mt.idempotency.total > 0, 'idempotency records counted after counter ops');
  assert.ok(mt.idempotency.bodies_retained > 0, 'retained bodies counted');
  assert.equal(mt.seats.used, 3, 'blocked-then-unblocked kept its seat throughout');
  const rowB = mt.terminals.find((t) => t.id === counterB.id);
  assert.equal(rowB.status, 'authorized');
  assert.equal(rowB.online, true, 'counter B seen recently (last_seen_at updated on credential use)');
});

// Multi-terminal Phase 0.2 + 0.3 (2026-12-12):
// 0.2 login no longer kicks other sessions — each login mints a per-device
//     token (device_label/last_ip recorded); explicit log-out-everywhere
//     (self + admin) replaces the implicit kick; deactivation and
//     password-change revocation keep their existing semantics.
// 0.3 user+terminal attribution: terminal_id is stamped ONLY from a
//     validated X-Terminal-Credential header (Phase 1 issues credentials;
//     this test creates the Phase-1 registry table shape in the disposable
//     DB to prove the plumbing). A forged terminal_id in body/header or a
//     bad credential stamps NULL — no terminal impersonation. Actor events
//     are written for void/discount-override/drawer actions.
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
const SERVER_PORT = 3416;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `phase0-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const TERMINAL_ID = 7;
const TERMINAL_SECRET = 'test-terminal-secret';
const CRED = { 'X-Terminal-Credential': `${TERMINAL_ID}|${TERMINAL_SECRET}` };

let server;
let agent;
let adminId;
let customerId;
let supplierId;
let productId;
let adminPassword = 'password';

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
async function login(email, password, extra = {}) {
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(extra.headers || {}) },
    body: JSON.stringify({ email, password, ...(extra.body || {}) }),
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json, token: json.token };
}
async function api(token, pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const h = { Authorization: `Bearer ${token}`, ...headers };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
function saleBody(amount, extra = {}) {
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
    gross_amount: amount, total: amount, total_receive: amount,
    items: [{ product_id: productId, pack_size: 10, quantity: amount / 10, price: 10, sub_total: amount }],
    ...extra,
  };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  dbq(`INSERT INTO categories (name) VALUES ('TEST PHASE0 CAT');
       INSERT INTO brands (name) VALUES ('TEST PHASE0 BRAND');
       INSERT INTO suppliers (name, phone) VALUES ('TEST PHASE0 SUPPLIER','03003333333');
       INSERT INTO customers (name, phone) VALUES ('TEST PHASE0 CUSTOMER','03004444444');`);
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST PHASE0 SUPPLIER';"));
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST PHASE0 CUSTOMER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PHASE0 CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PHASE0 BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('PHASE0-A','TEST PHASE0 PRODUCT',10,100000,100,150,10,15,${catId},${brandId},'998');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='PHASE0-A';"));
  dbq("UPDATE accounts SET current_balance = 1000, opening_balance = 1000 WHERE type='cash' AND is_default=1;");
  // Registry rows in the real Phase 1A terminals table (created by
  // migrate.js): terminal 7 authorized, terminal 8 blocked. The
  // resolver must validate sha256(secret) against credential_hash and
  // stamp only for status='authorized'.
  const hash = crypto.createHash('sha256').update(TERMINAL_SECRET).digest('hex');
  dbq(`INSERT INTO terminals (id, uuid, name, kind, credential_hash, status) VALUES (${TERMINAL_ID}, 'phase0-counter-1', 'TEST Counter 1', 'counter', '${hash}', 'authorized');
       INSERT INTO terminals (id, uuid, name, kind, credential_hash, status) VALUES (8, 'phase0-counter-2', 'TEST Counter 2', 'counter', '${hash}', 'blocked');`);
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

test('0.2: same user logged in twice simultaneously — neither session is kicked', async () => {
  const a = await login('admin@example.com', adminPassword, { body: { device_label: 'TEST Counter A' } });
  const b = await login('admin@example.com', adminPassword, { body: { device_label: 'TEST Counter B' } });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(b.status, 200, JSON.stringify(b.json));
  assert.notEqual(a.token, b.token);
  assert.equal((await api(a.token, '/api/user')).status, 200, 'first session still works after second login');
  assert.equal((await api(b.token, '/api/user')).status, 200, 'second session works');
  const sessions = await api(b.token, '/api/sessions');
  assert.equal(sessions.status, 200, JSON.stringify(sessions.json));
  const labels = sessions.json.sessions.map((s) => s.device_label);
  assert.ok(labels.includes('TEST Counter A') && labels.includes('TEST Counter B'), `sessions list shows both devices: ${labels}`);
  assert.equal(sessions.json.sessions.filter((s) => s.is_current).length, 1, 'exactly one current session');
  const row = dbq("SELECT device_label || '|' || COALESCE(last_ip,'') FROM personal_access_tokens WHERE device_label='TEST Counter A' ORDER BY id DESC LIMIT 1;");
  assert.ok(row.startsWith('TEST Counter A|') && row.length > 'TEST Counter A|'.length, `device_label + last_ip recorded: ${row}`);
});

test('0.3: without a credential, user is stamped and terminal is NULL; forged terminal_id is ignored', async () => {
  const { token } = await login('admin@example.com', adminPassword);
  const open = await api(token, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  assert.equal(dbq('SELECT COALESCE(terminal_id,\'NULL\') || \'|\' || user_id FROM cash_drawer_sessions ORDER BY id DESC LIMIT 1;'),
    `NULL|${adminId}`, 'drawer session: terminal NULL, user stamped');
  assert.equal(dbq("SELECT COUNT(*) FROM actor_events WHERE action='drawer_open';"), '1', 'drawer_open actor event');

  // Forged terminal claims in body AND a made-up header must be ignored.
  const sale = await api(token, '/api/sale-invoices', {
    method: 'POST',
    headers: { 'X-Terminal-Id': String(TERMINAL_ID) },
    body: saleBody(100, { terminal_id: TERMINAL_ID }),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  assert.equal(dbq(`SELECT COALESCE(terminal_id,'NULL') || '|' || user_id FROM sale_invoices WHERE id=${sale.json.id};`),
    `NULL|${adminId}`, 'forged terminal_id ignored on sale');
  assert.equal(dbq("SELECT COALESCE(terminal_id,'NULL') FROM cash_drawer_transactions ORDER BY id DESC LIMIT 1;"),
    'NULL', 'drawer mirror row terminal NULL');
  assert.equal(dbq("SELECT COALESCE(terminal_id,'NULL') FROM account_transactions ORDER BY id DESC LIMIT 1;"),
    'NULL', 'account transaction terminal NULL');

  const pay = await api(token, '/api/payments', {
    method: 'POST',
    body: { party_type: 'customer', party_id: customerId, amount: 50, payment_date: '2026-12-12', payment_method: 'cash', terminal_id: TERMINAL_ID },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json).slice(0, 400));
  assert.equal(dbq(`SELECT COALESCE(terminal_id,'NULL') || '|' || created_by_id FROM payments WHERE id=${pay.json.payment?.id || pay.json.id};`),
    `NULL|${adminId}`, 'forged terminal_id ignored on payment');

  const payout = await api(token, '/api/cash-drawer/transaction', {
    method: 'POST', body: { type: 'cash_out', amount: 20, notes: 'TEST payout' },
  });
  assert.equal(payout.status, 200, JSON.stringify(payout.json));
  assert.equal(dbq("SELECT COUNT(*) FROM actor_events WHERE action='drawer_payout' AND terminal_id IS NULL;"), '1',
    'drawer_payout actor event, terminal NULL');
});

test('0.3: a valid terminal credential stamps sale, payment, purchase, return and actor events', async () => {
  const { token } = await login('admin@example.com', adminPassword, { headers: CRED, body: { device_label: 'TEST Counter 1' } });
  assert.equal(dbq("SELECT COALESCE(terminal_id,'NULL') FROM personal_access_tokens WHERE device_label='TEST Counter 1' ORDER BY id DESC LIMIT 1;"),
    String(TERMINAL_ID), 'login with credential records terminal on the token');

  const sale = await api(token, '/api/sale-invoices', { method: 'POST', headers: CRED, body: saleBody(200) });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  assert.equal(dbq(`SELECT terminal_id || '|' || user_id FROM sale_invoices WHERE id=${sale.json.id};`),
    `${TERMINAL_ID}|${adminId}`, 'sale stamped user+terminal');
  assert.equal(dbq("SELECT terminal_id FROM cash_drawer_transactions ORDER BY id DESC LIMIT 1;"),
    String(TERMINAL_ID), 'drawer mirror stamped terminal');

  const pay = await api(token, '/api/payments', {
    method: 'POST', headers: CRED,
    body: { party_type: 'customer', party_id: customerId, amount: 30, payment_date: '2026-12-12', payment_method: 'cash' },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json).slice(0, 400));
  const payId = pay.json.payment?.id || pay.json.id;
  assert.equal(dbq(`SELECT terminal_id FROM payments WHERE id=${payId};`), String(TERMINAL_ID), 'payment stamped terminal');

  const pi = await api(token, '/api/purchase-invoices', {
    method: 'POST', headers: CRED,
    body: {
      supplier_id: supplierId, invoice_number: `SUP-PHASE0-${Date.now()}`,
      posted_date: '2026-12-12', invoice_amount: 100, total_amount: 100, total_paid: 100,
      invoice_type: 'debit', payment_method: 'cash',
      items: [{
        product_id: productId, batch: 'B-PHASE0', expiry: '2027-01-01',
        pack_quantity: 1, pack_size: 10, unit_quantity: 10,
        pack_purchase_price: 100, unit_purchase_price: 10, pack_sale_price: 150, unit_sale_price: 15,
        margin: 50, sub_total: 100, avg_price: 10, quantity: 10,
      }],
    },
  });
  assert.equal(pi.status, 201, JSON.stringify(pi.json).slice(0, 400));
  assert.equal(dbq(`SELECT terminal_id || '|' || user_id FROM purchase_invoices WHERE id=${pi.json.id};`),
    `${TERMINAL_ID}|${adminId}`, 'purchase invoice stamped user+terminal');

  const ret = await api(token, '/api/sale-returns', {
    method: 'POST', headers: CRED,
    body: {
      customer_id: customerId, sale_invoice_id: sale.json.id, date: '2026-12-12',
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 1, unit_sale_price: 10 }],
    },
  });
  assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 400));
  assert.equal(dbq(`SELECT terminal_id || '|' || user_id FROM sale_returns WHERE id=${ret.json.id};`),
    `${TERMINAL_ID}|${adminId}`, 'sale return stamped user+terminal');
});

test('0.3/1A: bad and malformed credentials stamp NULL; a blocked terminal credential is refused for money', async () => {
  const { token } = await login('admin@example.com', adminPassword);
  for (const [label, header] of [
    ['wrong secret', `${TERMINAL_ID}|wrong-secret`],
    ['unknown terminal', `999|${TERMINAL_SECRET}`],
    ['malformed', 'not-a-credential'],
    ['bare id', String(TERMINAL_ID)],
  ]) {
    const pay = await api(token, '/api/payments', {
      method: 'POST', headers: { 'X-Terminal-Credential': header },
      body: { party_type: 'customer', party_id: customerId, amount: 5, payment_date: '2026-12-12', payment_method: 'cash' },
    });
    assert.equal(pay.status, 201, `${label}: request still succeeds`);
    const payId = pay.json.payment?.id || pay.json.id;
    assert.equal(dbq(`SELECT COALESCE(terminal_id,'NULL') FROM payments WHERE id=${payId};`), 'NULL',
      `${label}: terminal NULL`);
  }
  // Phase 1A: a credential matching a BLOCKED terminal is refused for
  // financial mutations (403), never silently downgraded to NULL.
  const blocked = await api(token, '/api/payments', {
    method: 'POST', headers: { 'X-Terminal-Credential': `8|${TERMINAL_SECRET}` },
    body: { party_type: 'customer', party_id: customerId, amount: 5, payment_date: '2026-12-12', payment_method: 'cash' },
  });
  assert.equal(blocked.status, 403, `blocked terminal refused: ${JSON.stringify(blocked.json)}`);
  assert.equal(blocked.json.terminal_status, 'blocked');
});

test('0.3: actor events for discount override, void and drawer close carry user+terminal', async () => {
  const { token } = await login('admin@example.com', adminPassword);
  const sale = await api(token, '/api/sale-invoices', {
    method: 'POST', headers: CRED,
    body: saleBody(90, { gross_amount: 100, discount_percentage: 10, discount_amount: 10, discount_override: true }),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 400));
  assert.equal(dbq(`SELECT COUNT(*) FROM actor_events WHERE action='discount_override' AND entity_type='sale_invoice' AND entity_id=${sale.json.id} AND user_id=${adminId} AND terminal_id=${TERMINAL_ID};`),
    '1', 'discount_override actor event with user+terminal');

  const rev = await api(token, `/api/sale-invoices/${sale.json.id}/reverse`, {
    method: 'POST', headers: CRED, body: { reason: 'TEST void for phase0' },
  });
  assert.equal(rev.status, 200, JSON.stringify(rev.json).slice(0, 400));
  assert.equal(dbq(`SELECT COUNT(*) FROM actor_events WHERE action='void' AND entity_type='sale_invoice' AND entity_id=${sale.json.id} AND user_id=${adminId} AND terminal_id=${TERMINAL_ID};`),
    '1', 'void actor event with user+terminal');

  const current = await api(token, '/api/cash-drawer/current');
  const expected = Number(current.json.summary.expected_balance);
  const close = await api(token, '/api/cash-drawer/close', {
    method: 'POST', headers: CRED, body: { closing_balance_actual: expected },
  });
  assert.equal(close.status, 200, JSON.stringify(close.json).slice(0, 400));
  assert.equal(dbq(`SELECT COUNT(*) FROM actor_events WHERE action='drawer_close' AND user_id=${adminId} AND terminal_id=${TERMINAL_ID};`),
    '1', 'drawer_close actor event with closer user+terminal');
  // Money exactness: counted == expected, Cash in Hand agrees.
  assert.equal(Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;")), expected);
});

test('0.2: password change revokes other sessions but keeps the current one', async () => {
  const c = await login('admin@example.com', adminPassword);
  const d = await login('admin@example.com', adminPassword);
  const me = await api(c.token, '/api/user');
  const put = await api(c.token, '/api/profile', {
    method: 'PUT',
    body: {
      name: me.json.name, email: me.json.email,
      current_password: adminPassword, password: 'phase0-new-pass', password_confirmation: 'phase0-new-pass',
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 300));
  adminPassword = 'phase0-new-pass';
  assert.equal((await api(c.token, '/api/user')).status, 200, 'current session survives password change');
  assert.equal((await api(d.token, '/api/user')).status, 401, 'other session revoked by password change');
});

test('0.2: log out everywhere (self) kills every session', async () => {
  const e = await login('admin@example.com', adminPassword);
  const f = await login('admin@example.com', adminPassword);
  const out = await api(e.token, '/api/logout-everywhere', { method: 'POST' });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  assert.equal((await api(e.token, '/api/user')).status, 401, 'current session dead');
  assert.equal((await api(f.token, '/api/user')).status, 401, 'other session dead');
});

test('0.2: admin can log another user out everywhere; non-admin cannot; deactivated user is refused', async () => {
  const admin = await login('admin@example.com', adminPassword);
  const created = await api(admin.token, '/api/users', {
    method: 'POST',
    body: { name: 'TEST PHASE0 CASHIER', email: 'phase0-cashier@karobar.test', password: 'cashier-pass-1' },
  });
  assert.ok([200, 201].includes(created.status), JSON.stringify(created.json).slice(0, 300));
  const cashierId = Number(dbq("SELECT id FROM users WHERE email='phase0-cashier@karobar.test';"));
  const c1 = await login('phase0-cashier@karobar.test', 'cashier-pass-1');
  const c2 = await login('phase0-cashier@karobar.test', 'cashier-pass-1');
  assert.equal(c1.status, 200);
  assert.equal((await api(c1.token, '/api/user')).status, 200, 'cashier session 1 alive alongside session 2');
  assert.equal((await api(c2.token, '/api/user')).status, 200, 'cashier session 2 alive');

  const forbidden = await api(c1.token, `/api/users/${adminId}/logout-everywhere`, { method: 'POST' });
  assert.equal(forbidden.status, 403, 'non-admin cannot log another user out everywhere');

  const killed = await api(admin.token, `/api/server/users/${cashierId}/logout-everywhere`, { method: 'POST' });
  assert.equal(killed.status, 200, JSON.stringify(killed.json));
  assert.equal((await api(c1.token, '/api/user')).status, 401, 'cashier session 1 killed by admin');
  assert.equal((await api(c2.token, '/api/user')).status, 401, 'cashier session 2 killed by admin');
  assert.equal((await api(admin.token, '/api/user')).status, 200, 'admin session untouched');

  dbq(`UPDATE users SET status='inactive' WHERE id=${cashierId};`);
  const refused = await login('phase0-cashier@karobar.test', 'cashier-pass-1');
  assert.equal(refused.status, 403, 'deactivated user refused at login');
});

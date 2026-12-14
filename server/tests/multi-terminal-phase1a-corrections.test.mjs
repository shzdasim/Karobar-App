// Multi-terminal Phase 1A corrections (ChatGPT review, 2026-12-12):
//   1. Server-mode identity enforcement: covered financial mutations
//      require an AUTHORIZED terminal identity when server_mode is on.
//      Missing -> 401 terminal_identity_missing; malformed/unknown/
//      wrong secret -> 401 terminal_identity_invalid; known blocked/
//      revoked -> 403 terminal_identity_refused. Standalone unchanged.
//      Back-office/read endpoints are not terminal-gated. Server row
//      credential issue/rotation. Draft-post internal loopback and
//      Booker convert forwarding.
//   2. Reversal never releases the original idempotency identity:
//      sale/payment retry after reversal returns the reversed original,
//      different payload 409 forever, reversal retry never
//      double-reverses, hard-deleted sale tombstone, corrected
//      re-create with a NEW key succeeds.
//   3. Pending terminals hold no credential; authorization issues it;
//      rotation kills the old secret; revoked refused; pre-fix pending
//      credential hash nulled by ensure/migration.
// Disposable DB only, seeded TEST data, HASNAT untouched.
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
const SERVER_PORT = 3427;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `phase1ac-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.KAROBAR_TLS_PORT = '3428'; // unique: default 3443 is loyalty test's server port
process.env.KAROBAR_DISCOVERY_PORT = '15355';
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let adminToken;
let adminId;
let customerId;
let productId;
let serverTerminal;
let counter; let counterCred;
let counterB; let counterBCred;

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
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (key) h['Idempotency-Key'] = key === true ? crypto.randomUUID() : key;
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
function expenseBody(amount, description, extra = {}) {
  return {
    expense_category_id: 1, amount, date: '2026-12-12',
    payment_method: 'cash', description, ...extra,
  };
}
const paymentBody = (amount, extra = {}) => ({
  party_type: 'customer', party_id: customerId, amount,
  payment_date: '2026-12-12', payment_method: 'cash', ...extra,
});
const credHeader = (cred) => ({ 'X-Terminal-Credential': cred });
const FUTURE_EXP = Math.floor(new Date('2027-12-01T00:00:00Z').getTime() / 1000);
function setLicense(payload) {
  const json = JSON.stringify(payload).replace(/'/g, "''");
  dbq(`DELETE FROM licenses;
       INSERT INTO licenses (license_key, payload, valid, status, expires_at)
       VALUES ('KRBL.testkey', '${json}', 1, 'valid', '2027-12-01 00:00:00');`);
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  adminToken = (await login.json()).token;
  adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  dbq(`INSERT INTO categories (name) VALUES ('TEST 1AC CAT');
       INSERT INTO brands (name) VALUES ('TEST 1AC BRAND');
       INSERT INTO customers (name, phone) VALUES ('TEST 1AC CUSTOMER','03006666666');`);
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST 1AC CUSTOMER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST 1AC CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST 1AC BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('PHASE1AC-A','TEST 1AC PRODUCT',10,100000,100,150,10,15,${catId},${brandId},'998');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='PHASE1AC-A';"));
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  setLicense({ tier: 'platinum', seats: 5, exp: FUTURE_EXP });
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

// ── Correction 2, standalone: sale reversal keeps identity ───────────
test('sale create -> reverse -> retry original key returns reversed original, never recreates', async () => {
  const key = crypto.randomUUID();
  let r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(100, { idempotency_key: key }),
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  const saleId = r.json.id;
  const stockAfter = dbq(`SELECT quantity FROM products WHERE id=${productId};`);

  const reversalKey = crypto.randomUUID();
  r = await api(adminToken, `/api/sale-invoices/${saleId}/reverse`, {
    method: 'POST', key: reversalKey, body: { reason: 'TEST 1AC correction' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(dbq(`SELECT idempotency_key FROM sale_invoices WHERE id=${saleId};`), key,
    'reversal keeps the original key on the row');
  const stockAfterReverse = dbq(`SELECT quantity FROM products WHERE id=${productId};`);
  assert.notEqual(stockAfterReverse, stockAfter, 'reversal restored stock');

  // Delayed retry, same key + same payload: reversed original, no new row.
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(100, { idempotency_key: key }),
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.id, saleId, 'original returned');
  assert.equal(r.json.already_posted, true);
  assert.equal(r.json.status, 'reversed', 'reversed status visible on replay');
  assert.equal(r.json.reversed, true);
  assert.equal(dbq(`SELECT COUNT(*) FROM sale_invoices WHERE idempotency_key='${key}';`), '1', 'no new row');
  assert.equal(dbq(`SELECT quantity FROM products WHERE id=${productId};`), stockAfterReverse,
    'stock not re-moved by retry');

  // Same key + different payload: 409 forever.
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(200, { idempotency_key: key }),
  });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(dbq(`SELECT COUNT(*) FROM sale_invoices WHERE idempotency_key='${key}';`), '1');

  // Reversal retry with same reversal key: replay, never double-reverse.
  r = await api(adminToken, `/api/sale-invoices/${saleId}/reverse`, {
    method: 'POST', key: reversalKey, body: { reason: 'TEST 1AC correction' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(dbq(`SELECT quantity FROM products WHERE id=${productId};`), stockAfterReverse,
    'reversal retry did not double-reverse');
  // No-key second reverse: 422 already reversed.
  r = await api(adminToken, `/api/sale-invoices/${saleId}/reverse`, {
    method: 'POST', body: { reason: 'again' },
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));

  // Corrected sale with a NEW key succeeds (standalone UX preserved).
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(200, { idempotency_key: crypto.randomUUID() }),
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  assert.notEqual(r.json.id, saleId);
});

test('payment create -> reverse -> retry original key returns reversed original', async () => {
  const key = crypto.randomUUID();
  let r = await api(adminToken, '/api/payments', {
    method: 'POST', body: paymentBody(50, { idempotency_key: key }),
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  const paymentId = r.json.payment?.id || r.json.id;

  const reversalKey = crypto.randomUUID();
  r = await api(adminToken, `/api/payments/${paymentId}/reverse`, {
    method: 'POST', key: reversalKey, body: { reason: 'TEST 1AC correction' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(dbq(`SELECT idempotency_key FROM payments WHERE id=${paymentId};`), key,
    'reversal keeps the original key');

  r = await api(adminToken, '/api/payments', {
    method: 'POST', body: paymentBody(50, { idempotency_key: key }),
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  const replayed = r.json.payment || r.json;
  assert.equal(replayed.id, paymentId, 'original payment returned');
  assert.equal(replayed.status, 'reversed', 'reversed status visible');
  assert.equal(dbq(`SELECT COUNT(*) FROM payments WHERE idempotency_key='${key}';`), '1', 'no new payment');

  r = await api(adminToken, '/api/payments', {
    method: 'POST', body: paymentBody(60, { idempotency_key: key }),
  });
  assert.equal(r.status, 409, 'same key different payload 409 forever');

  // Reversal retry idempotent; no-key repeat 422.
  r = await api(adminToken, `/api/payments/${paymentId}/reverse`, {
    method: 'POST', key: reversalKey, body: { reason: 'TEST 1AC correction' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await api(adminToken, `/api/payments/${paymentId}/reverse`, {
    method: 'POST', body: { reason: 'again' },
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));

  // Corrected payment, new key.
  r = await api(adminToken, '/api/payments', {
    method: 'POST', body: paymentBody(60, { idempotency_key: crypto.randomUUID() }),
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
});

test('hard-deleted sale leaves permanent tombstone; retry never recreates', async () => {
  const key = crypto.randomUUID();
  let r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(100, { idempotency_key: key }),
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  const saleId = r.json.id;
  const posted = r.json.posted_number;
  r = await api(adminToken, `/api/sale-invoices/${saleId}`, { method: 'DELETE', key: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(dbq(`SELECT COUNT(*) FROM sale_invoices WHERE id=${saleId};`), '0', 'row deleted');
  assert.equal(
    dbq(`SELECT COUNT(*) FROM idempotency_records WHERE idempotency_key='${key}' AND tombstoned_at IS NOT NULL;`),
    '1', 'tombstone written in delete transaction');

  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(100, { idempotency_key: key }),
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.id, saleId, 'tombstone replays original id');
  assert.equal(r.json.posted_number, posted);
  assert.equal(r.json.status, 'deleted');
  assert.equal(r.json.already_posted, true);
  assert.equal(dbq(`SELECT COUNT(*) FROM sale_invoices WHERE idempotency_key='${key}';`), '0',
    'deleted sale not recreated');

  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(300, { idempotency_key: key }),
  });
  assert.equal(r.status, 409, 'tombstone key + different payload 409');
});

// ── Correction 3 + server mode on ────────────────────────────────────
test('pending terminal holds no credential; authorize issues it; server credential issued explicitly', async () => {
  let r = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.server_mode, true);
  serverTerminal = r.json.server_terminal;
  assert.ok(serverTerminal, 'server row exists');
  assert.equal(serverTerminal.has_credential, false, 'server credential not auto-issued');

  r = await api(adminToken, '/api/terminals', {
    method: 'POST', body: { name: 'TEST 1AC Counter', uuid: 'test-1ac-device-1' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  counter = r.json.terminal;
  assert.equal(r.json.credential, undefined, 'pending: no credential in response');
  assert.equal(counter.has_credential, false);
  assert.equal(dbq(`SELECT credential_hash IS NULL FROM terminals WHERE id=${counter.id};`), '1');

  // Pending cannot authenticate: forged secret is invalid identity.
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true,
    headers: credHeader(`${counter.id}|${'a'.repeat(64)}`),
    body: expenseBody(10, 'TEST 1AC PENDING EXPENSE'),
  });
  assert.equal(r.status, 401, JSON.stringify(r.json));
  assert.equal(r.json.code, 'terminal_identity_invalid');

  r = await api(adminToken, `/api/terminals/${counter.id}/authorize`, { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  counterCred = r.json.credential;
  assert.ok(counterCred && counterCred.startsWith(`${counter.id}|`), 'authorize issues credential once');
  assert.equal(r.json.terminal.has_credential, true);

  // Server credential: issue via rotate endpoint, shown once.
  r = await api(adminToken, `/api/terminals/${serverTerminal.id}/rotate-credential`, { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const serverCred = r.json.credential;
  assert.ok(serverCred && serverCred.startsWith(`${serverTerminal.id}|`));
  // Server PC can move money presenting its own credential, stamped.
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', headers: credHeader(serverCred),
    body: saleBody(100, { idempotency_key: crypto.randomUUID() }),
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  assert.equal(dbq(`SELECT terminal_id FROM sale_invoices WHERE id=${r.json.id};`),
    String(serverTerminal.id), 'server sale stamped with server terminal id');
  // Rotate server credential: old dies immediately.
  r = await api(adminToken, `/api/terminals/${serverTerminal.id}/rotate-credential`, { method: 'POST' });
  assert.equal(r.status, 200);
  const serverCred2 = r.json.credential;
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, headers: credHeader(serverCred),
    body: expenseBody(10, 'TEST 1AC OLD SERVER CRED'),
  });
  assert.equal(r.status, 401, 'old server credential invalid after rotation');
  assert.equal(r.json.code, 'terminal_identity_invalid');
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, headers: credHeader(serverCred2),
    body: expenseBody(10, 'TEST 1AC NEW SERVER CRED'),
  });
  assert.equal(r.status, 201, 'new server credential works');
});

// ── Correction 1: identity gate matrix ───────────────────────────────
test('server mode: missing/malformed/unknown/wrong identity rejected, nothing posted', async () => {
  const beforeCount = dbq("SELECT COUNT(*) FROM expenses WHERE description LIKE 'TEST 1AC GATE%';");
  let r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, body: expenseBody(10, 'TEST 1AC GATE MISSING'),
  });
  assert.equal(r.status, 401, JSON.stringify(r.json));
  assert.equal(r.json.code, 'terminal_identity_missing');

  for (const bad of ['garbage', '99999|' + 'b'.repeat(64), `${counter.id}|${'c'.repeat(64)}`, '|', 'x|y']) {
    r = await api(adminToken, '/api/expenses', {
      method: 'POST', key: true, headers: credHeader(bad),
      body: expenseBody(10, 'TEST 1AC GATE INVALID'),
    });
    assert.equal(r.status, 401, `bad credential ${bad.slice(0, 12)}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, 'terminal_identity_invalid');
  }
  // Sale + payment covered too.
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(100, { idempotency_key: crypto.randomUUID() }),
  });
  assert.equal(r.status, 401);
  assert.equal(r.json.code, 'terminal_identity_missing');
  r = await api(adminToken, '/api/payments', {
    method: 'POST', body: paymentBody(10, { idempotency_key: crypto.randomUUID() }),
  });
  assert.equal(r.status, 401);
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description LIKE 'TEST 1AC GATE%';"),
    beforeCount, 'nothing posted without identity');

  // Authorized counter works and stamps.
  r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', headers: credHeader(counterCred),
    body: saleBody(100, { idempotency_key: crypto.randomUUID() }),
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  assert.equal(dbq(`SELECT terminal_id FROM sale_invoices WHERE id=${r.json.id};`), String(counter.id));
});

test('server mode: back-office/read endpoints are not terminal-gated', async () => {
  let r = await api(adminToken, '/api/customers');
  assert.equal(r.status, 200, 'read works without terminal identity');
  r = await api(adminToken, '/api/terminals');
  assert.equal(r.status, 200, 'registry read works');
  assert.equal(r.json.server_mode, true, 'registry read reports server mode');
});

test('rotation kills old counter credential; blocked/revoked known credential 403 refused', async () => {
  let r = await api(adminToken, `/api/terminals/${counter.id}/rotate-credential`, { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const newCred = r.json.credential;
  assert.ok(newCred && newCred !== counterCred);
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, headers: credHeader(counterCred),
    body: expenseBody(10, 'TEST 1AC ROTATED OLD'),
  });
  assert.equal(r.status, 401, 'old credential dead after rotation');
  assert.equal(r.json.code, 'terminal_identity_invalid');
  counterCred = newCred;
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, headers: credHeader(counterCred),
    body: expenseBody(10, 'TEST 1AC ROTATED NEW'),
  });
  assert.equal(r.status, 201, 'new credential works');

  // Block: known credential -> 403 refused (distinct from invalid).
  r = await api(adminToken, `/api/terminals/${counter.id}/block`, { method: 'POST' });
  assert.equal(r.status, 200);
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, headers: credHeader(counterCred),
    body: expenseBody(10, 'TEST 1AC BLOCKED'),
  });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.equal(r.json.code, 'terminal_identity_refused');
  assert.equal(r.json.terminal_status, 'blocked');
  // Rotate while blocked refused.
  r = await api(adminToken, `/api/terminals/${counter.id}/rotate-credential`, { method: 'POST' });
  assert.equal(r.status, 422, 'rotation while blocked refused');
  r = await api(adminToken, `/api/terminals/${counter.id}/unblock`, { method: 'POST' });
  assert.equal(r.status, 200);
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, headers: credHeader(counterCred),
    body: expenseBody(10, 'TEST 1AC UNBLOCKED'),
  });
  assert.equal(r.status, 201, 'blocked keeps credential; unblock restores it');

  // Second counter for revoke path.
  r = await api(adminToken, '/api/terminals', {
    method: 'POST', body: { name: 'TEST 1AC Counter B', uuid: 'test-1ac-device-2' },
  });
  counterB = r.json.terminal;
  // Rotate pending refused.
  r = await api(adminToken, `/api/terminals/${counterB.id}/rotate-credential`, { method: 'POST' });
  assert.equal(r.status, 422, 'pending has no credential to rotate');
  r = await api(adminToken, `/api/terminals/${counterB.id}/authorize`, { method: 'POST' });
  assert.equal(r.status, 200);
  counterBCred = r.json.credential;
  r = await api(adminToken, `/api/terminals/${counterB.id}/revoke`, { method: 'POST' });
  assert.equal(r.status, 200);
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, headers: credHeader(counterBCred),
    body: expenseBody(10, 'TEST 1AC REVOKED'),
  });
  assert.equal(r.status, 403, 'revoked credential refused');
  assert.equal(r.json.code, 'terminal_identity_refused');
  assert.equal(r.json.terminal_status, 'revoked');
  r = await api(adminToken, `/api/terminals/${counterB.id}/authorize`, { method: 'POST' });
  assert.equal(r.status, 422, 're-authorize after revoke refused');
  r = await api(adminToken, `/api/terminals/${counterB.id}/rotate-credential`, { method: 'POST' });
  assert.equal(r.status, 422, 'revoked credential cannot rotate back to life');
});

test('draft-post internal loopback works with authorized identity, rejected without', async () => {
  const mkDraft = async () => {
    const r = await api(adminToken, '/api/invoice-drafts', {
      method: 'POST',
      body: {
        type: 'sale_retail',
        payload: saleBody(100),
      },
    });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
    return r.json.id;
  };
  // Without identity: outer draft-post is a covered mutation -> 401.
  let draftId = await mkDraft();
  let r = await api(adminToken, `/api/invoice-drafts/${draftId}/post`, { method: 'POST', key: true, body: {} });
  assert.equal(r.status, 401, JSON.stringify(r.json));
  assert.equal(r.json.code, 'terminal_identity_missing');
  // With authorized identity: posts, inner create stamps the counter.
  r = await api(adminToken, `/api/invoice-drafts/${draftId}/post`, {
    method: 'POST', key: true, headers: credHeader(counterCred), body: {},
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  const invoiceId = r.json.sale_invoice_id || r.json.invoice_id || r.json.id;
  assert.ok(invoiceId, JSON.stringify(r.json));
  assert.equal(dbq(`SELECT terminal_id FROM sale_invoices WHERE id=${invoiceId};`), String(counter.id),
    'draft-posted invoice stamps the counter terminal');
});

test('Booker convert requires authorized desk identity in server mode, forwards it', async () => {
  // Seed an accepted order directly (disposable DB).
  dbq(`INSERT INTO order_requests (reference, booker_user_id, customer_id, status, estimated_total, idempotency_key)
       VALUES ('TEST-1AC-ORD-1', ${adminId}, ${customerId}, 'accepted', 100, 'test-1ac-order-1');`);
  const seededOrderId = dbq("SELECT id FROM order_requests WHERE reference='TEST-1AC-ORD-1';");
  dbq(`INSERT INTO order_request_items (order_request_id, product_id, pack_size, pack_quantity, unit_quantity, pack_price)
       VALUES (${seededOrderId}, ${productId}, 10, 1, 0, 100);`);
  const orderId = dbq("SELECT id FROM order_requests WHERE reference='TEST-1AC-ORD-1';");

  // No desk identity: inner sale create rejects -> convert fails, no invoice.
  let r = await api(adminToken, `/api/booker/desk/order-requests/${orderId}/convert-to-invoice`, {
    method: 'POST', key: true, body: {},
  });
  assert.ok(r.status >= 400, `convert without identity refused: ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(dbq(`SELECT sale_invoice_id IS NULL FROM order_requests WHERE id=${orderId};`), '1',
    'no invoice created without desk identity');

  // With authorized desk identity: converts, invoice stamps counter.
  r = await api(adminToken, `/api/booker/desk/order-requests/${orderId}/convert-to-invoice`, {
    method: 'POST', key: true, headers: credHeader(counterCred), body: {},
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  const invoiceId = dbq(`SELECT sale_invoice_id FROM order_requests WHERE id=${orderId};`);
  assert.ok(invoiceId && invoiceId !== '', 'order invoiced');
  assert.equal(dbq(`SELECT terminal_id FROM sale_invoices WHERE id=${invoiceId};`), String(counter.id),
    'converted invoice stamps desk terminal');

  // Already converted: same invoice, no duplicate (even without identity —
  // the early return posts nothing).
  r = await api(adminToken, `/api/booker/desk/order-requests/${orderId}/convert-to-invoice`, {
    method: 'POST', key: true, body: {},
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  assert.equal(dbq(`SELECT sale_invoice_id FROM order_requests WHERE id=${orderId};`), invoiceId);
});

test('pre-fix pending credential hash is nulled by ensure; old secret dead', async () => {
  // Simulate a pre-correction pending row that was issued a credential.
  const secret = 'd'.repeat(64);
  const hash = crypto.createHash('sha256').update(secret).digest('hex');
  dbq(`INSERT INTO terminals (uuid, name, kind, status, credential_hash, credential_version, created_at, updated_at)
       VALUES ('test-1ac-legacy-pending', 'TEST 1AC Legacy Pending', 'counter', 'pending', '${hash}', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`);
  const legacyId = dbq("SELECT id FROM terminals WHERE uuid='test-1ac-legacy-pending';");
  // Any registry read runs ensureTerminalsTable, which nulls it.
  const r0 = await api(adminToken, '/api/terminals');
  assert.equal(r0.status, 200);
  assert.equal(dbq(`SELECT credential_hash IS NULL FROM terminals WHERE id=${legacyId};`), '1',
    'pre-fix pending credential nulled');
  const r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, headers: credHeader(`${legacyId}|${secret}`),
    body: expenseBody(10, 'TEST 1AC LEGACY PENDING'),
  });
  assert.equal(r.status, 401, 'old pending secret no longer works');
  assert.equal(r.json.code, 'terminal_identity_invalid');
});

// ── Standalone regression: server mode off, behaviour unchanged ──────
test('standalone: sale/expense without credential or key still work; invalid credential ignored', async () => {
  let r = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: false } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(100) });
  assert.ok([200, 201].includes(r.status), `standalone sale no credential no key: ${JSON.stringify(r.json)}`);
  assert.equal(dbq(`SELECT terminal_id IS NULL FROM sale_invoices WHERE id=${r.json.id};`), '1',
    'standalone sale unattributed as before');
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', body: expenseBody(10, 'TEST 1AC STANDALONE EXPENSE'),
  });
  assert.equal(r.status, 201, 'standalone expense no key');
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', headers: credHeader('garbage'),
    body: expenseBody(10, 'TEST 1AC STANDALONE GARBAGE CRED'),
  });
  assert.equal(r.status, 201, 'standalone invalid credential proceeds unattributed');
  // Known blocked/revoked credential still refused standalone (Phase 1A rule).
  r = await api(adminToken, '/api/expenses', {
    method: 'POST', key: true, headers: credHeader(counterBCred),
    body: expenseBody(10, 'TEST 1AC STANDALONE REVOKED'),
  });
  assert.equal(r.status, 403, 'known revoked credential refused in both modes');
});

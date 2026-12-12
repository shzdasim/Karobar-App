// Lane A (2026-12-12) money/reports bugs, disposable DB only:
// 1) Duplicate default Cash in Hand accounts (Malik live: -31,272.50 /
//    +2,994.64, both Default + Auto-synced) must heal by merging into
//    the oldest default without losing money, and must not recur
//    (preset re-add refused, PUT cannot promote, unique DB guard).
// 2) /reports/financial blank body: API side pinned here (net-profit
//    200 + kpis); the frontend auto-load/error states are pinned in
//    tests/Frontend/laneAMoneyReports.test.mjs.
// 3) Dashboard Sales vs Purchases: series dates must be ISO
//    YYYY-MM-DD and carry the purchase value (totals already did).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3429;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `lane-a-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let bearer;
let canonicalId;
const today = new Date().toISOString().slice(0, 10);

async function api(pathname, { method = 'GET', body = null } = {}) {
  const headers = { Authorization: `Bearer ${bearer}` };
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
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
  const loginJson = await login.json();
  assert.equal(login.status, 200, JSON.stringify(loginJson));
  bearer = loginJson.token;
  canonicalId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 ORDER BY id ASC LIMIT 1;"));
  assert.ok(canonicalId > 0, 'seeded default Cash in Hand exists');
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

test('unique guard: a second default cash account cannot be inserted', () => {
  assert.throws(
    () => dbq("INSERT INTO accounts (name, type, code, is_active, is_default) VALUES ('Dup Cash','cash','cash_drawer',1,1);"),
    /UNIQUE constraint failed/i
  );
});

test('duplicate defaults heal by merging without losing money', async () => {
  // Recreate Malik's live shape: drop the guard (pre-fix DB), canonical
  // at -31,272.50, duplicate default at +2,994.64 with ledger + a
  // purchase invoice pointing at the duplicate.
  dbq('DROP INDEX IF EXISTS accounts_default_cash_unique;');
  dbq(`UPDATE accounts SET current_balance = -31272.50 WHERE id = ${canonicalId};
       INSERT INTO accounts (name, type, code, icon, color, opening_balance, current_balance, is_active, is_default, notes)
       VALUES ('Cash in Hand (Drawer)','cash','cash_drawer','drawer','#10b981',0,2994.64,1,1,'preset re-add');
       INSERT INTO suppliers (name, phone) VALUES ('TEST LANE A SUPPLIER','03001111111');`);
  const dupId = Number(dbq("SELECT MAX(id) FROM accounts WHERE type='cash' AND is_default=1;"));
  assert.notEqual(dupId, canonicalId);
  const supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST LANE A SUPPLIER';"));
  dbq(`INSERT INTO account_transactions (account_id, type, amount, balance_after, reference_type, description, transaction_date)
       VALUES (${dupId}, 'deposit', 2994.64, 2994.64, 'sale_invoice', 'TEST dup ledger row', datetime('now'));
       INSERT INTO purchase_invoices (supplier_id, posted_number, posted_date, invoice_number, invoice_amount, total_amount, total_paid, invoice_type, status, payment_method, account_id)
       VALUES (${supplierId}, 'LANEA-P1', '${today}', 'LANEA-INV-1', 5000, 5000, 5000, 'debit', 'posted', 'cash', ${dupId});`);
  const piId = Number(dbq("SELECT id FROM purchase_invoices WHERE invoice_number='LANEA-INV-1';"));

  const r = await api('/api/accounts');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const defaults = r.json.accounts.filter((a) => a.type === 'cash' && a.is_default);
  assert.equal(defaults.length, 1, 'exactly one default cash account after heal');
  assert.equal(Number(defaults[0].id), canonicalId, 'oldest default is canonical');
  assert.equal(Number(defaults[0].current_balance), -28277.86, 'balances summed, no money lost');

  const dup = r.json.accounts.find((a) => Number(a.id) === dupId);
  assert.ok(dup, 'duplicate row retained, not deleted');
  assert.equal(dup.is_default, false);
  assert.equal(dup.is_active, false);
  assert.equal(Number(dup.current_balance), 0);
  assert.equal(dup.code, `cash_drawer_merged_${dupId}`);

  assert.equal(Number(dbq(`SELECT account_id FROM purchase_invoices WHERE id=${piId};`)), canonicalId,
    'document references repointed to canonical');
  assert.equal(Number(dbq(`SELECT COUNT(*) FROM account_transactions WHERE account_id=${dupId};`)), 0,
    'ledger rows repointed to canonical');
  assert.equal(Number(dbq(`SELECT COUNT(*) FROM account_transactions WHERE account_id=${canonicalId} AND reference_type='cash_account_merge' AND reference_id=${dupId};`)), 1,
    'audited merge row recorded');

  // Idempotent: a second read changes nothing.
  const r2 = await api('/api/accounts');
  const defaults2 = r2.json.accounts.filter((a) => a.type === 'cash' && a.is_default);
  assert.equal(defaults2.length, 1);
  assert.equal(Number(defaults2[0].current_balance), -28277.86);
});

test('preset re-add of Cash in Hand is refused; PUT cannot promote a cash account', async () => {
  const post = await api('/api/accounts', {
    method: 'POST',
    body: { name: 'Cash in Hand (Drawer)', type: 'cash', code: 'cash_drawer', is_default: true },
  });
  assert.equal(post.status, 422, JSON.stringify(post.json));

  const petty = await api('/api/accounts', {
    method: 'POST',
    body: { name: 'TEST Petty Cash', type: 'cash', code: 'petty', is_default: true },
  });
  assert.equal(petty.status, 201, JSON.stringify(petty.json));
  assert.equal(petty.json.account.is_default, false, 'second cash account is never default');

  const put = await api(`/api/accounts/${petty.json.account.id}`, {
    method: 'PUT',
    body: { name: 'TEST Petty Cash', type: 'cash', code: 'cash_drawer', is_default: true },
  });
  assert.equal(put.status, 422, JSON.stringify(put.json));
  assert.equal(Number(dbq("SELECT COUNT(*) FROM accounts WHERE type='cash' AND is_default=1;")), 1);
});

test('migration SQL merges duplicates then recreates the unique guard', () => {
  dbq(`INSERT INTO accounts (name, type, code, opening_balance, current_balance, is_active, is_default)
       VALUES ('Cash in Hand (Drawer)','cash','cash_drawer',0,1000,1,1);`);
  const beforeBal = Number(dbq(`SELECT current_balance FROM accounts WHERE id=${canonicalId};`));
  const mig = fs.readFileSync(
    path.join(REPO_ROOT, 'server/migrations-sqlite/2026-12-12-duplicate-cash-in-hand-merge.sql'), 'utf8');
  execFileSync('sqlite3', [SQLITE_PATH], { input: mig, encoding: 'utf8' });
  assert.equal(Number(dbq("SELECT COUNT(*) FROM accounts WHERE type='cash' AND is_default=1;")), 1);
  assert.equal(Number(dbq(`SELECT current_balance FROM accounts WHERE id=${canonicalId};`)), beforeBal + 1000);
  assert.throws(
    () => dbq("INSERT INTO accounts (name, type, code, is_active, is_default) VALUES ('Dup2','cash','x',1,1);"),
    /UNIQUE constraint failed/i
  );
  // Rerun is a no-op.
  execFileSync('sqlite3', [SQLITE_PATH], { input: mig, encoding: 'utf8' });
  assert.equal(Number(dbq(`SELECT current_balance FROM accounts WHERE id=${canonicalId};`)), beforeBal + 1000);
});

test('dashboard overview series carries purchases on an ISO date; net-profit API healthy', async () => {
  const ov = await api(`/api/dashboard/overview?date_from=${today}&date_to=${today}`);
  assert.equal(ov.status, 200, JSON.stringify(ov.json).slice(0, 400));
  assert.equal(Number(ov.json.summary.totals.purchases), 5000);
  const points = ov.json.summary.series.purchases;
  assert.equal(points.length, 1);
  assert.match(points[0].date, /^\d{4}-\d{2}-\d{2}$/, 'series date is ISO, not a JS Date string');
  assert.equal(points[0].date, today);
  assert.equal(Number(points[0].value), 5000, 'purchases plot, not just totals');

  const from = `${today.slice(0, 7)}-01`;
  const np = await api(`/api/reports/net-profit?from=${from}&to=${today}`);
  assert.equal(np.status, 200, JSON.stringify(np.json).slice(0, 400));
  assert.ok(np.json.kpis, 'net-profit returns kpis (blank body was frontend, not API)');
});

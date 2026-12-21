// Perf Batch 3 (2026-12-20 audit Q8/Q10/Q11/M7): HR list/history/
// payroll-runs batching (was ~2-4 queries per row), dashboard
// short-TTL cache with mutation invalidation, search/fetch caps,
// HR indexes. Behaviour/output must be identical — only query
// counts and payload bounds change. Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3983;
const scratchDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `perf-batch3-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token; let pool;
let queryCount = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();

async function api(pathname, { method = 'GET', body = null } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

// Run fn with the query counter reset; returns { result, queries }.
async function counted(fn) {
  queryCount = 0;
  const result = await fn();
  return { result, queries: queryCount };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  ({ pool } = require('../src/db.js'));
  const orig = pool.query.bind(pool);
  pool.query = (...a) => { queryCount++; return orig(...a); };
  const mod = await import('../src/index.js');
  server = mod.server || mod.default?.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
      if (r.ok) break;
    } catch { /* retry */ }
    await sleep(200);
  }
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  token = (await login.json()).token;
  assert.ok(token, 'admin login');

  // Seed: 5 employees, 200 advances (list cap), payroll runs+items,
  // 300 customers (search cap), one reversed + one cheque advance.
  const cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1;"));
  let sql = '';
  for (let e = 1; e <= 5; e++) {
    sql += `INSERT INTO employees (employee_code, name, basic_salary, status, advance_balance)
            VALUES ('EMP-T${e}', 'TEST EMP ${e}', 10000, 'active', 0);\n`;
  }
  dbq(sql);
  const empIds = dbq("SELECT GROUP_CONCAT(id) FROM employees WHERE employee_code LIKE 'EMP-T%';")
    .split(',').map(Number);
  sql = '';
  let n = 0;
  for (const empId of empIds) {
    for (let i = 0; i < 40; i++) {
      n++;
      const num = `ADV-TEST-${String(n).padStart(4, '0')}`;
      sql += `INSERT INTO employee_advances
        (advance_number, employee_id, type, amount, date, payment_method, payment_source, account_id, balance_after)
        VALUES ('${num}', ${empId}, 'advance', 100, '2026-12-10', 'cash', 'cash_drawer', ${cashId}, 100);\n`;
    }
  }
  // One cheque advance with a posted movement (cleared) + one reversal pair.
  sql += `INSERT INTO employee_advances
    (advance_number, employee_id, type, amount, date, payment_method, payment_source, account_id, balance_after)
    VALUES ('ADV-TEST-CHEQUE', ${empIds[0]}, 'advance', 500, '2026-12-11', 'cheque', 'cheque', ${cashId}, 500);\n`;
  sql += `INSERT INTO employee_advances
    (advance_number, employee_id, type, amount, date, payment_method, reference_number, balance_after)
    VALUES ('ADV-TEST-REV', ${empIds[0]}, 'reversal', 100, '2026-12-12', 'cash', 'REVERSAL:ADV-TEST-0001', 0);\n`;
  dbq(sql);
  const chequeId = Number(dbq("SELECT id FROM employee_advances WHERE advance_number='ADV-TEST-CHEQUE';"));
  dbq(`INSERT INTO account_transactions
         (account_id, type, amount, reference_type, reference_id, description, transaction_date)
       VALUES (${cashId}, 'withdrawal', 500, 'employee_advance', ${chequeId}, 'test cheque', '2026-12-11');`);
  // Payroll: 6 runs x 5 items.
  sql = '';
  for (let r = 1; r <= 6; r++) {
    sql += `INSERT INTO payroll_runs (run_number, period_month, start_date, end_date, status)
            VALUES ('PR-TEST-${r}', '2026-0${r}', '2026-0${r}-01', '2026-0${r}-28', 'draft');\n`;
  }
  dbq(sql);
  const runIds = dbq("SELECT GROUP_CONCAT(id) FROM payroll_runs WHERE run_number LIKE 'PR-TEST-%';")
    .split(',').map(Number);
  sql = '';
  for (const runId of runIds) {
    for (const empId of empIds) {
      sql += `INSERT INTO payroll_items
        (payroll_run_id, employee_id, basic_salary, net_payable, payment_status, account_id)
        VALUES (${runId}, ${empId}, 10000, 9000, 'unpaid', ${cashId});\n`;
    }
  }
  dbq(sql);
  sql = '';
  for (let c = 1; c <= 300; c++) {
    sql += `INSERT INTO customers (name, phone) VALUES ('TEST CUSTOMER ${c}', '0300${c}');\n`;
  }
  dbq(sql);
  globalThis.__empIds = empIds;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('HR advances list: 200 rows in a handful of queries (was ~400+)', async () => {
  const { result, queries } = await counted(() => api('/api/hr/advances'));
  assert.equal(result.status, 200);
  assert.equal(result.json.length, 200, 'list cap unchanged');
  console.log(`advances list queries=${queries}`);
  assert.ok(queries < 20, `expected batched queries, got ${queries}`);
  const cheque = result.json.find((r) => r.advance_number === 'ADV-TEST-CHEQUE');
  assert.equal(cheque.cheque_status, 'cleared', 'posted movement still detected');
  assert.equal(cheque.employee.name, 'TEST EMP 1');
  assert.ok(cheque.account?.name, 'account still attached');
  const reversed = result.json.find((r) => r.advance_number === 'ADV-TEST-0001');
  if (reversed) assert.equal(reversed.is_reversed, true, 'reversal still detected');
});

test('HR employee history: batched, output intact', async () => {
  const empId = globalThis.__empIds[0];
  const { result, queries } = await counted(
    () => api(`/api/hr/employees/${empId}/history?month=2026-12`));
  assert.equal(result.status, 200, JSON.stringify(result.json).slice(0, 200));
  console.log(`history queries=${queries}`);
  assert.ok(queries < 40, `expected batched queries, got ${queries}`);
  assert.ok(result.json.advances.length >= 40);
  assert.ok(result.json.summary, 'summary present');
  assert.ok(Array.isArray(result.json.timeline), 'timeline present');
});

test('HR payroll-runs: batched, items/employees/accounts intact', async () => {
  const { result, queries } = await counted(() => api('/api/hr/payroll-runs'));
  assert.equal(result.status, 200);
  console.log(`payroll-runs queries=${queries}`);
  assert.ok(queries < 15, `expected batched queries, got ${queries}`);
  const run = result.json.find((r) => r.run_number === 'PR-TEST-1');
  assert.equal(run.items.length, 5);
  assert.ok(run.items[0].employee?.name, 'employee attached');
  assert.ok(run.items[0].account?.name, 'account attached');
});

test('HR indexes exist (employee/date, reference, payroll employee, salesman/date)', () => {
  const names = dbq(
    "SELECT GROUP_CONCAT(name) FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%';");
  for (const idx of [
    'idx_employee_advances_employee_date',
    'idx_employee_advances_reference_number',
    'idx_payroll_items_employee_id',
    'idx_sale_invoices_salesman_date',
  ]) assert.ok(names.includes(idx), `${idx} missing`);
});

test('dashboard overview: second load served from cache, identical payload', async () => {
  const first = await counted(() => api('/api/dashboard/overview'));
  assert.equal(first.result.status, 200);
  const second = await counted(() => api('/api/dashboard/overview'));
  assert.equal(second.result.status, 200);
  assert.deepEqual(second.result.json, first.result.json, 'cached payload identical');
  assert.ok(second.queries < first.queries,
    `cache must cut queries (${first.queries} -> ${second.queries})`);
  console.log(`dashboard overview queries first=${first.queries} second=${second.queries}`);
  assert.ok(second.queries <= 6,
    `second load should be auth-only, got ${second.queries} queries`);
});

test('dashboard cache: invalidation forces recompute; mutation middleware drops it', async () => {
  const { getOrBuildDashboard, invalidateDashboardCache,
    invalidateDashboardOnMutation } = require('../src/services/dashboardCache.js');
  let builds = 0;
  const build = async () => ({ n: ++builds });
  invalidateDashboardCache();
  assert.equal((await getOrBuildDashboard('t', build)).n, 1);
  assert.equal((await getOrBuildDashboard('t', build)).n, 1, 'cached');
  invalidateDashboardCache();
  assert.equal((await getOrBuildDashboard('t', build)).n, 2, 'recomputed after invalidate');
  // Successful mutation through the middleware invalidates.
  const listeners = {};
  const req = { method: 'POST' };
  const res = { statusCode: 201, on: (ev, fn) => { listeners[ev] = fn; } };
  invalidateDashboardOnMutation(req, res, () => {});
  listeners.finish();
  assert.equal((await getOrBuildDashboard('t', build)).n, 3,
    'successful sale/purchase/return write drops dashboard cache');
  // Failed mutation does not.
  const listeners2 = {};
  const res2 = { statusCode: 422, on: (ev, fn) => { listeners2[ev] = fn; } };
  invalidateDashboardOnMutation({ method: 'POST' }, res2, () => {});
  listeners2.finish();
  assert.equal((await getOrBuildDashboard('t', build)).n, 3,
    'failed write keeps cache');
  invalidateDashboardCache();
});

test('search caps: customers search limit=10000 returns at most 250', async () => {
  const { result } = await counted(
    () => api('/api/customers/search?q=TEST%20CUSTOMER&limit=10000'));
  assert.equal(result.status, 200);
  const rows = Array.isArray(result.json) ? result.json : result.json.data;
  assert.ok(rows.length <= 250, `cap 250, got ${rows.length}`);
  assert.ok(rows.length > 0, 'search still finds customers');
});

test('customers list: slim columns, no clinical fields, page fields present', async () => {
  const { result } = await counted(() => api('/api/customers?per_page=5'));
  assert.equal(result.status, 200);
  const row = result.json.data[0];
  for (const f of ['id', 'name', 'phone', 'is_regular', 'credit_limit']) {
    assert.ok(f in row, `${f} present`);
  }
  for (const f of ['date_of_birth', 'pregnancy_status']) {
    assert.ok(!(f in row), `${f} must not ship in list payload`);
  }
});

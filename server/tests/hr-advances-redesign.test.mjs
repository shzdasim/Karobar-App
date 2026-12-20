// HR redesign money proof: explicit payment source (Cash Drawer = Cash
// in Hand, one physical cash), advance create/edit/delete/source-change
// reversing treasury + employee balance exactly, payroll partial/full
// advance recovery without double-counting Expenses Salaries, and the
// per-employee complete history endpoint.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3973;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `hr-redesign-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token;
let cashId; let bankId; let walletId; let empA; let empB; let sessionId;

const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
const bal = (id) => Number(dbq(`SELECT current_balance FROM accounts WHERE id=${id};`));
const advBal = (id) => Number(dbq(`SELECT advance_balance FROM employees WHERE id=${id};`));
const drawerExpected = () => Number(dbq(`SELECT closing_balance_expected FROM cash_drawer_sessions WHERE id=${sessionId};`));
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(pathname, { method = 'GET', body = null } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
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
  token = (await login.json()).token;
  assert.ok(token, 'admin login');
  dbq(`UPDATE accounts SET current_balance=10000, opening_balance=10000 WHERE type='cash' AND is_default=1;
       INSERT INTO accounts (name,type,code,current_balance,opening_balance,is_default,is_active) VALUES
         ('TEST BANK','bank','hr_bank',20000,20000,1,1),
         ('TEST WALLET','mobile_wallet','hr_wallet',5000,5000,1,1);`);
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1;"));
  bankId = Number(dbq("SELECT id FROM accounts WHERE code='hr_bank';"));
  walletId = Number(dbq("SELECT id FROM accounts WHERE code='hr_wallet';"));
  for (const [name, salary] of [['TEST HR A', 10000], ['TEST HR B', 8000]]) {
    const r = await api('/api/hr/employees', { method: 'POST', body: { name, basic_salary: salary, payment_method: 'cash', working_days_per_month: 26 } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    if (name.endsWith(' A')) empA = r.json.id; else empB = r.json.id;
  }
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 10000, notes: 'TEST' } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  sessionId = open.json.session.id;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('Cash Drawer source deducts drawer AND Cash in Hand exactly; no expense created', async () => {
  const r = await api('/api/hr/advances', { method: 'POST', body: {
    employee_id: empA, type: 'advance', amount: 1000, date: '2026-12-01',
    payment_source: 'cash_drawer', payment_method: 'cash', account_id: cashId, description: 'kharcha',
  } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.payment_source, 'cash_drawer');
  assert.equal(bal(cashId), 9000);
  assert.equal(drawerExpected(), 9000, 'drawer = Cash in Hand');
  assert.equal(advBal(empA), 1000);
  assert.equal(Number(dbq("SELECT COUNT(*) FROM expenses WHERE deleted_at IS NULL;")), 0, 'advance is not an expense');
  globalThis.__adv1 = r.json.id;
});

test('edit amount + source cash_drawer -> bank moves money exactly, balance follows', async () => {
  const r = await api(`/api/hr/advances/${globalThis.__adv1}`, { method: 'PUT', body: {
    employee_id: empA, type: 'advance', amount: 1500, date: '2026-12-01',
    payment_source: 'bank', payment_method: 'bank_transfer', account_id: bankId, description: 'kharcha bank',
  } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.payment_source, 'bank');
  assert.equal(bal(cashId), 10000, 'cash restored');
  assert.equal(drawerExpected(), 10000);
  assert.equal(bal(bankId), 18500, 'bank charged new amount');
  assert.equal(advBal(empA), 1500);
  assert.equal(Number(r.json.balance_after), 1500);
});

test('edit source bank -> wallet -> cash_in_hand; insufficient bank edit rolls back', async () => {
  let r = await api(`/api/hr/advances/${globalThis.__adv1}`, { method: 'PUT', body: {
    employee_id: empA, amount: 6000, date: '2026-12-01',
    payment_source: 'mobile_wallet', payment_method: 'mobile_wallet', account_id: walletId,
  } });
  assert.equal(r.status, 422, JSON.stringify(r.json), 'wallet 5000 cannot pay 6000');
  assert.equal(bal(bankId), 18500, 'rollback: bank unchanged');
  assert.equal(advBal(empA), 1500);

  r = await api(`/api/hr/advances/${globalThis.__adv1}`, { method: 'PUT', body: {
    employee_id: empA, amount: 1200, date: '2026-12-02',
    payment_source: 'cash_in_hand', payment_method: 'cash', account_id: cashId,
  } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bal(bankId), 20000);
  assert.equal(bal(cashId), 8800);
  assert.equal(drawerExpected(), 8800);
  assert.equal(advBal(empA), 1200);
});

test('repayment edit/delete and advance delete reverse money + balance, audit kept', async () => {
  let r = await api('/api/hr/advances', { method: 'POST', body: {
    employee_id: empA, type: 'repayment', amount: 200, date: '2026-12-03',
    payment_source: 'cash_drawer', payment_method: 'cash', account_id: cashId,
  } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const repayId = r.json.id;
  assert.equal(bal(cashId), 9000); assert.equal(drawerExpected(), 9000); assert.equal(advBal(empA), 1000);

  r = await api(`/api/hr/advances/${repayId}`, { method: 'PUT', body: {
    employee_id: empA, amount: 300, date: '2026-12-03',
    payment_source: 'bank', payment_method: 'bank_transfer', account_id: bankId,
  } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bal(cashId), 8800, 'cash repayment taken back');
  assert.equal(bal(bankId), 20300);
  assert.equal(advBal(empA), 900);

  r = await api(`/api/hr/advances/${repayId}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bal(bankId), 20000, 'delete repayment withdraws bank deposit');
  assert.equal(advBal(empA), 1200);
  // Audit: original soft-deleted + reversal row exist; list hides deleted original.
  assert.equal(dbq(`SELECT deleted_at IS NOT NULL FROM employee_advances WHERE id=${repayId};`), '1');
  const list = await api(`/api/hr/advances?employee_id=${empA}`);
  assert.ok(!list.json.some((a) => a.id === repayId), 'deleted hidden from advances list');
  assert.ok(list.json.some((a) => a.type === 'reversal'), 'reversal audit visible');

  // Delete the advance itself: cash back, balance zero.
  r = await api(`/api/hr/advances/${globalThis.__adv1}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bal(cashId), 10000); assert.equal(drawerExpected(), 10000); assert.equal(advBal(empA), 0);
  // Second delete refused, no double money.
  r = await api(`/api/hr/advances/${globalThis.__adv1}`, { method: 'DELETE' });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.equal(bal(cashId), 10000);
});

test('payroll partial then full advance recovery; salary expense once, advance not expensed', async () => {
  // Advance 9000 against salary 10000.
  let r = await api('/api/hr/advances', { method: 'POST', body: {
    employee_id: empA, type: 'advance', amount: 9000, date: '2026-12-05',
    payment_source: 'cash_drawer', payment_method: 'cash', account_id: cashId,
  } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(bal(cashId), 1000); assert.equal(advBal(empA), 9000);

  // December payroll: edit payslip advance deduction to partial 4000.
  r = await api('/api/hr/payroll-runs/generate', { method: 'POST', body: { period_month: '2026-12', auto_deduct_advances: true } });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 300));
  const itemA = r.json.items.find((i) => Number(i.employee_id) === empA);
  assert.equal(Number(itemA.advance_deduction), 9000, 'auto full recovery capped at net');
  r = await api(`/api/hr/payroll-items/${itemA.id}`, { method: 'PUT', body: { advance_deduction: 4000 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(Number(r.json.net_payable), 6000);

  const cashBefore = bal(cashId);
  r = await api(`/api/hr/payroll-items/${itemA.id}/pay`, { method: 'POST', body: {
    payment_source: 'cash_drawer', payment_method: 'cash', account_id: cashId, date: '2026-12-31',
  } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bal(cashId), cashBefore - 6000, 'only net salary leaves drawer');
  assert.equal(drawerExpected(), bal(cashId));
  assert.equal(advBal(empA), 5000, 'partial recovery');
  // Exactly one salary expense, for net paid; advance never expensed.
  assert.equal(Number(dbq("SELECT COUNT(*) FROM expenses WHERE deleted_at IS NULL AND payee='TEST HR A';")), 1);
  assert.equal(Number(dbq("SELECT amount FROM expenses WHERE deleted_at IS NULL AND payee='TEST HR A';")), 6000);

  // January payroll recovers remaining 5000 fully.
  r = await api('/api/hr/payroll-runs/generate', { method: 'POST', body: { period_month: '2027-01', auto_deduct_advances: true } });
  const itemJan = r.json.items.find((i) => Number(i.employee_id) === empA);
  assert.equal(Number(itemJan.advance_deduction), 5000);
  assert.equal(Number(itemJan.net_payable), 5000);
  r = await api(`/api/hr/payroll-items/${itemJan.id}/pay`, { method: 'POST', body: {
    payment_source: 'bank', payment_method: 'bank_transfer', account_id: bankId, date: '2027-01-31',
  } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(advBal(empA), 0, 'fully recovered');
  assert.equal(bal(bankId), 15000);
});

test('deleting advance after payroll recovery is blocked (balance would go negative)', async () => {
  const advId = Number(dbq(`SELECT id FROM employee_advances WHERE employee_id=${empA} AND type='advance' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1;`));
  const cashBefore = bal(cashId);
  const r = await api(`/api/hr/advances/${advId}`, { method: 'DELETE' });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.equal(bal(cashId), cashBefore);
  assert.equal(advBal(empA), 0);
});

test('employee history: attendance, advances, payroll, commission, payments, timeline', async () => {
  let r = await api('/api/hr/attendance/bulk', { method: 'POST', body: {
    date: '2026-12-01', entries: [{ employee_id: empA, status: 'present', overtime_hours: 2, fine_amount: 0 }],
  } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  r = await api(`/api/hr/employees/${empA}/history?month=all`);
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  assert.equal(r.json.employee.id, empA);
  assert.ok(r.json.summary, 'summary');
  assert.ok(Array.isArray(r.json.attendance) && r.json.attendance.length >= 1);
  assert.ok(Array.isArray(r.json.advances) && r.json.advances.some((a) => a.type === 'payroll_deduction'));
  assert.ok(Array.isArray(r.json.payroll) && r.json.payroll.length >= 2);
  assert.ok(Array.isArray(r.json.timeline) && r.json.timeline.length >= 3);
  // Simple history: no entry codes, no repeated cash source, cancelled flagged.
  for (const item of r.json.timeline) {
    assert.ok(!/ADV-\d/.test(item.title || ''), `code in history title: ${item.title}`);
    assert.ok(!/Cash Drawer/.test(item.detail || ''), `cash source repeated: ${item.detail}`);
  }
  const cancelled = r.json.timeline.filter((t) => t.is_cancelled);
  assert.ok(cancelled.length >= 1, 'cancelled entries flagged for hide-by-default');
  assert.equal(Number(r.json.summary.total_advances_given), 9000);
  assert.equal(Number(r.json.summary.total_recovered_in_payroll), 9000);
  assert.equal(Number(r.json.summary.advance_balance), 0);
  assert.ok(r.json.commissions, 'commissions section');
  assert.ok(r.json.timeline.some((t) => t.title === 'Advance taken back from salary'));
  // Fresh monthly history: December given 9000, taken back 4000, still 5000.
  r = await api(`/api/hr/employees/${empA}/history?month=2026-12`);
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  assert.equal(Number(r.json.summary.opening_advance_balance), 0);
  assert.equal(Number(r.json.summary.given_this_month), 9000);
  assert.equal(Number(r.json.summary.taken_back_from_salary_this_month), 4000);
  assert.equal(Number(r.json.summary.advance_balance), 5000);
  assert.ok(r.json.timeline.every((t) => String(t.date).startsWith('2026-12')));
  // January fresh: old 5000 brought forward, given 0, taken back 5000.
  r = await api(`/api/hr/employees/${empA}/history?month=2027-01`);
  assert.equal(Number(r.json.summary.opening_advance_balance), 5000);
  assert.equal(Number(r.json.summary.given_this_month), 0);
  assert.equal(Number(r.json.summary.taken_back_from_salary_this_month), 5000);
  assert.equal(Number(r.json.summary.advance_balance), 0);
});

test('overview exposes payment sources with drawer balance', async () => {
  const r = await api('/api/hr/overview?month=2026-12');
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
  const src = r.json.payment_sources || [];
  const drawer = src.find((s) => s.source === 'cash_drawer');
  assert.ok(drawer, JSON.stringify(src));
  assert.equal(Number(drawer.balance), bal(cashId));
  // December fresh totals: old 0 + given 9000 - taken back 4000 = 5000.
  const totals = r.json.advance_totals;
  assert.ok(totals?.all && totals?.by_employee, JSON.stringify(totals));
  assert.equal(totals.month, '2026-12');
  assert.equal(Number(totals.by_employee[String(empA)].opening_balance), 0);
  assert.equal(Number(totals.by_employee[String(empA)].given), 9000);
  assert.equal(Number(totals.by_employee[String(empA)].returned), 0);
  assert.equal(Number(totals.by_employee[String(empA)].taken_back_from_salary), 4000);
  assert.equal(Number(totals.by_employee[String(empA)].still_to_return), 5000);
  // January fresh totals: old 5000 brought forward, given 0, taken back 5000.
  const jan = await api('/api/hr/overview?month=2027-01');
  const janTotals = jan.json.advance_totals.by_employee[String(empA)];
  assert.equal(Number(janTotals.opening_balance), 5000);
  assert.equal(Number(janTotals.given), 0);
  assert.equal(Number(janTotals.taken_back_from_salary), 5000);
  assert.equal(Number(janTotals.still_to_return), 0);
});

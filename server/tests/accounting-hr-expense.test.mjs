// Accounting / HR / expense method<->account strictness:
//  - cash always forces canonical Cash in Hand (stale bank id ignored)
//    and may go negative (physical cash, no counter snag);
//  - non-cash needs a matching active account (explicit, or the default
//    matching one when omitted) and never falls back to cash;
//  - HR 'wallet' normalizes to mobile_wallet;
//  - advances/repayments post treasury movements, store/return the
//    resolved account, and can be reversed exactly once;
//  - salary stores the resolved account on payroll item + expense;
//  - cheque expenses/advances are pending (no withdrawal) until cleared;
//  - payroll expenses cannot be edited/deleted from Expenses;
//  - no direct cash-drawer insert fallback for expenses.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3941;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `acct-hr-exp-${process.pid}-`));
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
let token;
let cashId;
let bankId;
let bank2Id;
let walletId;
let inactiveBankId;
let categoryId;
let empA;
let empB;
let empC;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
const bal = (id) => Number(dbq(`SELECT current_balance FROM accounts WHERE id=${id};`));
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
const expenseBody = (over = {}) => ({
  expense_category_id: categoryId,
  amount: 100,
  date: '2026-12-10',
  payment_method: 'cash',
  payee: 'TEST PAYEE',
  ...over,
});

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

  dbq(`UPDATE accounts SET current_balance=1000, opening_balance=1000
         WHERE type='cash' AND is_default=1;
       INSERT INTO accounts (name,type,code,current_balance,opening_balance,is_default,is_active) VALUES
         ('TEST BANK','bank','test_acct_bank',20000,20000,1,1),
         ('TEST BANK2','bank','test_acct_bank2',3000,3000,0,1),
         ('TEST WALLET','mobile_wallet','test_acct_wallet',10000,10000,1,1),
         ('TEST CARD','card','test_acct_card',1000,1000,1,1),
         ('TEST INACTIVE BANK','bank','test_acct_inactive',5000,5000,0,0);`);
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1;"));
  bankId = Number(dbq("SELECT id FROM accounts WHERE code='test_acct_bank';"));
  bank2Id = Number(dbq("SELECT id FROM accounts WHERE code='test_acct_bank2';"));
  walletId = Number(dbq("SELECT id FROM accounts WHERE code='test_acct_wallet';"));
  inactiveBankId = Number(dbq("SELECT id FROM accounts WHERE code='test_acct_inactive';"));
  categoryId = Number(dbq("SELECT id FROM expense_categories WHERE code='rent';"));

  for (const [name, salary, method] of [
    ['TEST EMP A', 3000, 'cash'],
    ['TEST EMP B', 4000, 'wallet'],
  ]) {
    const r = await api('/api/hr/employees', {
      method: 'POST',
      body: { name, basic_salary: salary, payment_method: method },
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    if (name.endsWith(' A')) empA = r.json.id; else empB = r.json.id;
    // wallet normalizes on the employee record too
    if (name.endsWith(' B')) assert.equal(r.json.payment_method, 'mobile_wallet');
  }
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('expense cash ignores stale bank id, charges canonical Cash in Hand, may go negative, no drawer insert', async () => {
  const bankBefore = bal(bankId);
  const r = await api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ amount: 1500, payment_method: 'cash', account_id: bankId }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.expense.account_id, cashId);
  assert.equal(bal(cashId), -500);
  assert.equal(bal(bankId), bankBefore);
  assert.equal(Number(dbq('SELECT COUNT(*) FROM cash_drawer_transactions;')), 0,
    'no direct drawer insert fallback when no session/mirror exists');
});

test('expense non-cash: mismatch/inactive 422, explicit matching and default matching withdraw', async () => {
  let r = await api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ payment_method: 'bank_transfer', account_id: cashId }),
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.ok(r.json.errors?.account_id, JSON.stringify(r.json));

  r = await api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ payment_method: 'bank_transfer', account_id: inactiveBankId }),
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));

  const bank2Before = bal(bank2Id);
  r = await api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ amount: 200, payment_method: 'bank_transfer', account_id: bank2Id }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.expense.account_id, bank2Id);
  assert.equal(bal(bank2Id), bank2Before - 200);

  const bankBefore = bal(bankId);
  r = await api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ amount: 300, payment_method: 'bank_transfer' }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.expense.account_id, bankId, 'omitted account -> default matching bank');
  assert.equal(bal(bankId), bankBefore - 300);
});

test('expense wallet alias normalizes; other with no matching account 422s instead of draining cash', async () => {
  const walletBefore = bal(walletId);
  let r = await api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ amount: 120, payment_method: 'wallet' }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.expense.payment_method, 'mobile_wallet');
  assert.equal(r.json.expense.account_id, walletId);
  assert.equal(bal(walletId), walletBefore - 120);

  const cashBefore = bal(cashId);
  r = await api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ amount: 50, payment_method: 'other' }),
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.equal(bal(cashId), cashBefore, 'non-cash default never falls back to cash');
});

test('expense cheque is pending (bank recorded, no withdrawal) until cleared; pending delete reverses nothing', async () => {
  const bankBefore = bal(bankId);
  let r = await api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ amount: 700, payment_method: 'cheque' }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.expense.account_id, bankId);
  assert.equal(r.json.expense.cheque_status, 'pending');
  assert.equal(bal(bankId), bankBefore, 'pending cheque withdraws nothing');
  const chequeId = r.json.expense.id;

  r = await api(`/api/expenses/${chequeId}/cheque-status`, {
    method: 'POST', body: { cheque_status: 'cleared' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.expense.cheque_status, 'cleared');
  assert.equal(bal(bankId), bankBefore - 700);

  // Clearing again is a no-op (no double withdrawal).
  r = await api(`/api/expenses/${chequeId}/cheque-status`, {
    method: 'POST', body: { cheque_status: 'cleared' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bal(bankId), bankBefore - 700);

  // A second, still-pending cheque deleted: no phantom deposit.
  r = await api('/api/expenses', {
    method: 'POST',
    body: expenseBody({ amount: 400, payment_method: 'cheque', account_id: bank2Id }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const bank2Before = bal(bank2Id);
  r = await api(`/api/expenses/${r.json.expense.id}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bal(bank2Id), bank2Before);
});

test('advance/repayment post treasury, store and return resolved account; mismatch 422', async () => {
  const bankBefore = bal(bankId);
  const cashBefore = bal(cashId);
  // Cash advance carrying a stale bank id: canonical cash, may go negative.
  let r = await api('/api/hr/advances', {
    method: 'POST',
    body: {
      employee_id: empA, type: 'advance', amount: 2000, date: '2026-12-10',
      payment_method: 'cash', account_id: bankId,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.account_id, cashId);
  assert.equal(r.json.account?.id, cashId);
  assert.equal(bal(cashId), cashBefore - 2000);
  assert.equal(bal(bankId), bankBefore);
  assert.equal(Number(r.json.balance_after), 2000);

  // Repayment into explicit bank deposits there.
  r = await api('/api/hr/advances', {
    method: 'POST',
    body: {
      employee_id: empA, type: 'repayment', amount: 500, date: '2026-12-11',
      payment_method: 'bank_transfer', account_id: bankId,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.account_id, bankId);
  assert.equal(bal(bankId), bankBefore + 500);
  assert.equal(Number(r.json.balance_after), 1500);

  // Bank repayment pointed at the wallet account: strict mismatch.
  r = await api('/api/hr/advances', {
    method: 'POST',
    body: {
      employee_id: empA, type: 'repayment', amount: 100, date: '2026-12-11',
      payment_method: 'bank_transfer', account_id: walletId,
    },
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.ok(r.json.errors?.account_id, JSON.stringify(r.json));
});

test('wallet advance resolves default wallet; reverse restores balance + treasury exactly once', async () => {
  const walletBefore = bal(walletId);
  let r = await api('/api/hr/advances', {
    method: 'POST',
    body: {
      employee_id: empA, type: 'advance', amount: 300, date: '2026-12-11',
      payment_method: 'wallet',
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.payment_method, 'mobile_wallet');
  assert.equal(r.json.account_id, walletId);
  assert.equal(bal(walletId), walletBefore - 300);
  assert.equal(Number(r.json.balance_after), 1800);
  const advanceId = r.json.id;

  r = await api(`/api/hr/advances/${advanceId}/reverse`, { method: 'POST', body: {} });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.type, 'reversal');
  assert.equal(Number(r.json.balance_after), 1500);
  assert.equal(bal(walletId), walletBefore, 'reversal deposits back to wallet');

  r = await api(`/api/hr/advances/${advanceId}/reverse`, { method: 'POST', body: {} });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.equal(bal(walletId), walletBefore);
});

test('cheque advance pending until cleared, then reverse deposits back', async () => {
  const bankBefore = bal(bankId);
  let r = await api('/api/hr/advances', {
    method: 'POST',
    body: {
      employee_id: empA, type: 'advance', amount: 700, date: '2026-12-12',
      payment_method: 'cheque',
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.account_id, bankId);
  assert.equal(r.json.cheque_status, 'pending');
  assert.equal(bal(bankId), bankBefore);
  const advanceId = r.json.id;

  r = await api(`/api/hr/advances/${advanceId}/cheque-status`, {
    method: 'POST', body: { cheque_status: 'cleared' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.cheque_status, 'cleared');
  assert.equal(bal(bankId), bankBefore - 700);

  r = await api(`/api/hr/advances/${advanceId}/reverse`, { method: 'POST', body: {} });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(bal(bankId), bankBefore);
  assert.equal(Number(dbq(`SELECT advance_balance FROM employees WHERE id=${empA};`)), 1500);
});

test('salary wallet + cash: resolved account stored on payroll item and expense; payroll expense guarded', async () => {
  let r = await api('/api/hr/payroll-runs/generate', {
    method: 'POST', body: { period_month: '2026-11' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  const items = r.json.items;
  const itemB = items.find((i) => Number(i.employee_id) === empB);
  const itemA = items.find((i) => Number(i.employee_id) === empA);
  assert.ok(itemA && itemB, JSON.stringify(items).slice(0, 400));

  const walletBefore = bal(walletId);
  r = await api(`/api/hr/payroll-items/${itemB.id}/pay`, {
    method: 'POST', body: { payment_method: 'wallet', date: '2026-12-10' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.payment_method, 'mobile_wallet');
  assert.equal(r.json.account_id, walletId, 'resolved wallet account stored on payslip');
  assert.equal(r.json.account?.id, walletId);
  assert.equal(r.json.expense?.account_id, walletId);
  assert.equal(r.json.expense?.payment_method, 'mobile_wallet');
  assert.equal(bal(walletId), walletBefore - Number(itemB.net_payable));

  // Cash salary with the bank preselected (the old UI bug): cash wins.
  const bankBefore = bal(bankId);
  const cashBefore = bal(cashId);
  r = await api(`/api/hr/payroll-items/${itemA.id}/pay`, {
    method: 'POST',
    body: { payment_method: 'cash', account_id: bankId, date: '2026-12-10' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.account_id, cashId);
  assert.equal(r.json.expense?.account_id, cashId);
  assert.equal(bal(bankId), bankBefore);
  assert.equal(bal(cashId), cashBefore - Number(itemA.net_payable));
  const payrollExpenseId = r.json.expense_id;
  assert.ok(payrollExpenseId);

  // Payroll expense cannot be edited/deleted from Expenses.
  r = await api(`/api/expenses/${payrollExpenseId}`, {
    method: 'PUT',
    body: expenseBody({ amount: 1, payment_method: 'cash' }),
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  r = await api(`/api/expenses/${payrollExpenseId}`, { method: 'DELETE' });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.equal(bal(cashId), cashBefore - Number(itemA.net_payable), 'guard left treasury untouched');
});

test('salary cheque: bank recorded, pending, withdraws on expense cheque clear', async () => {
  let r = await api('/api/hr/employees', {
    method: 'POST',
    body: { name: 'TEST EMP C', basic_salary: 2500, payment_method: 'cheque' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  empC = r.json.id;

  r = await api('/api/hr/payroll-runs/generate', {
    method: 'POST', body: { period_month: '2026-12' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  const itemC = r.json.items.find((i) => Number(i.employee_id) === empC);
  assert.ok(itemC);

  const bankBefore = bal(bankId);
  r = await api(`/api/hr/payroll-items/${itemC.id}/pay`, {
    method: 'POST', body: { payment_method: 'cheque', date: '2026-12-15' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.account_id, bankId);
  assert.equal(r.json.cheque_status, 'pending');
  assert.equal(bal(bankId), bankBefore, 'pending cheque salary withdraws nothing');

  r = await api(`/api/expenses/${r.json.expense_id}/cheque-status`, {
    method: 'POST', body: { cheque_status: 'cleared' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bal(bankId), bankBefore - Number(itemC.net_payable));
});

test('frontend defaults are by method/default, never first-account or bank-for-cash', () => {
  const hr = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/pages/HrPayroll/HrPayrollCenter.jsx'), 'utf8');
  assert.ok(!hr.includes('treasuryAccounts[0]'), 'HR must not preselect the first treasury account');
  assert.ok(hr.includes('defaultTreasuryAccountId(treasuryAccounts, "cash")'));
  assert.ok(hr.includes('matchingTreasuryAccounts(treasuryAccounts, payForm.payment_method)'));
  assert.ok(!hr.includes('value="wallet"'), 'HR wallet option normalized');

  const expenses = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/pages/Expenses/index.jsx'), 'utf8');
  assert.ok(!expenses.includes('accounts.find((a) => a.type === "bank")'),
    'cash expense create must not preselect a bank');
  assert.ok(expenses.includes('defaultAccountIdFor(accounts, "cash")'));
  assert.ok(expenses.includes('matchingAccountsFor(accounts, form.payment_method)'));

  const selector = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/components/PaymentAccountSelector.jsx'), 'utf8');
  assert.ok(selector.includes('export function defaultAccountForMethod'));
  assert.ok(!selector.includes('accounts.find((a) => a.is_default) || accounts[0]'),
    'selector must not fall back across account types');
});

test('open drawer: exact UI payloads deduct Cash in Hand + drawer; reversals restore both', async () => {
  // Employee for the advance/payroll legs.
  let r = await api('/api/hr/employees', {
    method: 'POST',
    body: { name: 'TEST EMP D', basic_salary: 1000, payment_method: 'cash' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const empD = r.json.id;
  const salariesCatId = Number(dbq("SELECT id FROM expense_categories WHERE code='salaries';"));

  // Open the shop drawer at the current Cash in Hand balance (no
  // alignment delta), so every movement below is attributable.
  const opening = bal(cashId);
  r = await api('/api/cash-drawer/open', {
    method: 'POST', body: { opening_balance: opening, notes: 'TEST drawer' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const sessionId = r.json.session.id;
  const drawerRows = () => dbq(
    `SELECT type || ':' || amount || ':' || COALESCE(reference_type,'') FROM cash_drawer_transactions WHERE session_id=${sessionId} ORDER BY id;`
  ).split('\n').filter(Boolean);
  const expected = () => Number(dbq(
    `SELECT closing_balance_expected FROM cash_drawer_sessions WHERE id=${sessionId};`));

  // 1) Expenses page, Salaries category, cash — the EXACT multipart
  // FormData the UI sends (account_id = default cash account).
  const fd = new FormData();
  fd.append('expense_category_id', String(salariesCatId));
  fd.append('amount', '500');
  fd.append('date', '2026-12-17');
  fd.append('payment_method', 'cash');
  fd.append('account_id', String(cashId));
  fd.append('reference_number', '');
  fd.append('payee', 'TEST EMP D');
  fd.append('description', 'salary advance');
  fd.append('is_recurring', '0');
  const expResp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/expenses`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd,
  });
  const expJson = await expResp.json();
  assert.equal(expResp.status, 201, JSON.stringify(expJson));
  assert.equal(expJson.expense.account_id, cashId);
  assert.equal(expJson.expense.cash_drawer_session_id, sessionId);
  assert.equal(bal(cashId), opening - 500, 'cash expense deducts Cash in Hand');
  assert.equal(expected(), opening - 500, 'cash expense deducts drawer expected');
  assert.deepEqual(drawerRows(), ['expense:500:App\\Models\\Expense']);
  // An expense is a payout record only: it must NOT invent an employee
  // advance (the UI warns to use HR Disburse Staff Advance instead).
  assert.equal(Number(dbq(`SELECT advance_balance FROM employees WHERE id=${empD};`)), 0);
  let cur = await api('/api/cash-drawer/current');
  assert.equal(cur.json.summary.expenses, 500);
  assert.equal(cur.json.cash_in_hand_balance, opening - 500);

  // Delete (the UI reversal) restores Cash in Hand AND the drawer.
  r = await api(`/api/expenses/${expJson.expense.id}`, { method: 'DELETE' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bal(cashId), opening);
  assert.equal(expected(), opening);
  assert.deepEqual(drawerRows(), [
    'expense:500:App\\Models\\Expense',
    'cash_in:500:App\\Models\\Expense',
  ]);

  // 2) HR advance, exact UI JSON (cash + default cash account_id).
  r = await api('/api/hr/advances', {
    method: 'POST',
    body: {
      employee_id: empD, type: 'advance', amount: 400, date: '2026-12-17',
      payment_method: 'cash', account_id: cashId, reference_number: '', description: '',
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.account_id, cashId);
  assert.equal(bal(cashId), opening - 400, 'cash advance deducts Cash in Hand');
  assert.equal(expected(), opening - 400, 'cash advance deducts drawer expected');
  assert.equal(drawerRows().at(-1), 'cash_out:400:employee_advance');
  cur = await api('/api/cash-drawer/current');
  assert.equal(cur.json.summary.staff_advances, 400);
  const advId = r.json.id;

  // Reverse restores employee balance, Cash in Hand and drawer.
  r = await api(`/api/hr/advances/${advId}/reverse`, { method: 'POST', body: {} });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(bal(cashId), opening);
  assert.equal(expected(), opening);
  assert.equal(drawerRows().at(-1), 'cash_in:400:employee_advance');
  assert.equal(Number(dbq(`SELECT advance_balance FROM employees WHERE id=${empD};`)), 0);

  // 3) Payroll disburse (single pay, exact UI JSON), then pay-all.
  r = await api('/api/hr/payroll-runs/generate', {
    method: 'POST', body: { period_month: '2027-01', auto_deduct_advances: true },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  const runId = r.json.id;
  const itemD = r.json.items.find((i) => Number(i.employee_id) === empD);
  const restNet = r.json.items
    .filter((i) => Number(i.employee_id) !== empD)
    .reduce((s, i) => s + Number(i.net_payable), 0);
  r = await api(`/api/hr/payroll-items/${itemD.id}/pay`, {
    method: 'POST',
    body: { payment_method: 'cash', account_id: cashId, date: '2026-12-17' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.account_id, cashId);
  assert.equal(bal(cashId), opening - Number(itemD.net_payable));
  assert.equal(expected(), opening - Number(itemD.net_payable));
  assert.equal(drawerRows().at(-1), `expense:${Number(itemD.net_payable)}:App\\Models\\Expense`);

  r = await api(`/api/hr/payroll-runs/${runId}/pay-all`, {
    method: 'POST',
    body: { payment_method: 'cash', account_id: cashId, date: '2026-12-17' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 400));
  assert.equal(bal(cashId), opening - Number(itemD.net_payable) - restNet,
    'pay-all cash deducts Cash in Hand by total net payable');
  assert.equal(expected(), opening - Number(itemD.net_payable) - restNet,
    'pay-all cash deducts drawer expected by total net payable');
});

test('frontend cheque lifecycle + salary-advance warning are wired', () => {
  const hr = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/pages/HrPayroll/HrPayrollCenter.jsx'), 'utf8');
  assert.ok(hr.includes('cheque_status: "pending"'), 'HR forms carry cheque_status');
  assert.ok(hr.includes('/cheque-status'), 'employee ledger can clear/bounce cheque advances');
  assert.ok(hr.includes('Cheque Cleared'), 'ledger clear action present in plain words');
  const expenses = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/pages/Expenses/index.jsx'), 'utf8');
  assert.ok(expenses.includes('/cheque-status'), 'expenses list can clear/bounce cheque expenses');
  assert.ok(expenses.includes('Giving advance money to an employee?'), 'salary category warns to use Give Advance');
  assert.ok(expenses.includes('/hr-payroll?tab=advances'), 'warning links to Advance Money tab');
});

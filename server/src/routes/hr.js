// HR & Payroll — port of App\Http\Controllers\HrPayrollController +
// App\Services\HrPayrollService.
//
// NOTES / deltas vs Laravel:
// - Advances, repayments and payroll pays post real treasury movements:
//   the account is resolved strictly by payment method (cash = canonical
//   Cash in Hand, wallet = mobile_wallet, non-cash = matching active
//   account or the default matching one), stored on the HR row and
//   returned to the client. Cheque money moves only once cleared.
// - There is no `commissions` table in Laravel; commissions are computed on
//   the fly from sale_invoices (salesman_id / user_id attribution).
// - `canViewHr` / `authorizeManage` from the controller are ported with
//   requirePerm('hr.view' | 'hr.manage') plus the extra Laravel fallbacks.
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm, can } = require('../auth');
const { checkStringLengths } = require('../crud');
const { createSystemExpenseTx, normalizeChequeStatus } = require('../services/expenseHelper');
const { resolveMethodAccount, normalizePaymentMethod, withdraw, deposit } = require('./accounts');
const { vfail } = require('../services/invoiceCalc');
const advanceTax = require('../services/advanceTax');

const router = express.Router();
router.use(authMiddleware);

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toNum = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));

function nowDateTime() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function withTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

// Laravel: canViewHr — Admin role bypasses via can() already; the extra
// (user.view && account.view) fallback is kept.
function canViewHr(user) {
  return can(user, 'hr.view', 'hr.manage', 'user.manage')
    || (can(user, 'user.view') && can(user, 'account.view'));
}
function canManageHr(user) {
  return can(user, 'hr.manage', 'user.manage', 'account.manage')
    || (can(user, 'user.update') && can(user, 'account.update'));
}
const requireViewHr = (req, res, next) => {
  if (!canViewHr(req.user)) return res.status(403).json({ message: 'You do not have permission to see employees and salary.' });
  next();
};
const requireManageHr = (req, res, next) => {
  if (!canManageHr(req.user)) return res.status(403).json({ message: 'You do not have permission to change employees and salary.' });
  next();
};

const EMP_FIELDS = [
  'employee_code', 'user_id', 'name', 'phone', 'email', 'cnic', 'address',
  'department', 'designation', 'employment_type', 'joining_date',
  'shift_name', 'shift_start', 'shift_end', 'working_days_per_month',
  'basic_salary', 'default_allowances', 'hourly_overtime_rate',
  'commission_type', 'commission_rate', 'monthly_sales_target',
  'target_bonus_amount', 'payment_method', 'bank_name', 'bank_account_number',
  'status', 'notes',
];
const EMP_NUMERIC = new Set([
  'working_days_per_month', 'basic_salary', 'default_allowances',
  'hourly_overtime_rate', 'commission_rate', 'monthly_sales_target', 'target_bonus_amount',
]);
const EMP_ENUMS = {
  employment_type: ['full_time', 'part_time', 'commission_only', 'contract'],
  commission_type: ['none', 'net_sales_percent', 'gross_profit_percent', 'fixed_per_invoice'],
  payment_method: ['cash', 'bank_transfer', 'wallet', 'mobile_wallet', 'cheque'],
  status: ['active', 'on_leave', 'inactive'],
};
const ATT_STATUSES = ['present', 'absent', 'late', 'half_day', 'paid_leave', 'holiday'];

async function generateEmployeeCode(conn) {
  const [[last]] = await conn.query('SELECT employee_code FROM employees ORDER BY id DESC LIMIT 1');
  let next = 1;
  if (last?.employee_code) {
    const m = /EMP-(\d+)/.exec(String(last.employee_code));
    if (m) next = parseInt(m[1], 10) + 1;
    else {
      const [[c]] = await conn.query('SELECT COUNT(*) AS n FROM employees');
      next = Number(c.n) + 1;
    }
  }
  return 'EMP-' + String(next).padStart(4, '0');
}

async function loadEmployeeWithUser(conn, id) {
  const [rows] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const emp = rows[0];
  emp.user = null;
  if (emp.user_id) {
    const [u] = await conn.query('SELECT id, name, email FROM users WHERE id = ? LIMIT 1', [emp.user_id]);
    emp.user = u[0] || null;
  }
  return emp;
}

function validateEmployeeBody(req, res, isUpdate, existingId) {
  const body = req.body || {};
  const errors = {};
  const data = {};
  const str = (f, max) => {
    const v = body[f];
    if (v === undefined || v === null || v === '') return;
    if (typeof v !== 'string' && typeof v !== 'number') { errors[f] = ['Please write correct words.']; return; }
    const s = String(v);
    if (max && s.length > max) { errors[f] = ['This is too long. Write short.']; return; }
    data[f] = s;
  };
  const num = (f, min, max) => {
    const v = body[f];
    if (v === undefined || v === null || v === '') return;
    const n = Number(v);
    if (Number.isNaN(n)) { errors[f] = ['Please write a correct number.']; return; }
    if (min !== undefined && n < min) { errors[f] = [`Please write ${min} or more.`]; return; }
    if (max !== undefined && n > max) { errors[f] = [`Please write ${max} or less.`]; return; }
    data[f] = n;
  };
  const int = (f, min, max) => {
    const v = body[f];
    if (v === undefined || v === null || v === '') return;
    const n = Number(v);
    if (!Number.isInteger(n)) { errors[f] = ['Please write a full number, like 26.']; return; }
    if (min !== undefined && n < min) { errors[f] = [`Please write ${min} or more.`]; return; }
    if (max !== undefined && n > max) { errors[f] = [`Please write ${max} or less.`]; return; }
    data[f] = n;
  };

  if (isUpdate) {
    if (!body.employee_code) errors.employee_code = ['Please write employee number.'];
    if (!body.name) errors.name = ['Please write employee name.'];
  } else if (!body.name) {
    errors.name = ['Please write employee name.'];
  }
  str('employee_code', 40);
  if (body.user_id !== undefined && body.user_id !== null && body.user_id !== '') {
    const n = Number(body.user_id);
    if (!Number.isInteger(n)) errors.user_id = ['Please choose a correct computer login.'];
    else data.user_id = n;
  }
  str('name', 150);
  str('phone', 50);
  if (body.email !== undefined && body.email !== null && body.email !== '') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email))) errors.email = ['Please write a correct email.'];
    else if (String(body.email).length > 150) errors.email = ['Email is too long.'];
    else data.email = String(body.email);
  }
  str('cnic', 50);
  str('address', 500);
  str('department', 100);
  str('designation', 100);
  for (const [f, allowed] of Object.entries(EMP_ENUMS)) {
    const v = body[f];
    if (v === undefined || v === null || v === '') continue;
    if (!allowed.includes(String(v))) errors[f] = ['Please choose a correct option.'];
    else data[f] = String(v);
  }
  if (body.joining_date !== undefined && body.joining_date !== null && body.joining_date !== '') {
    // SQ8-BUG-01 (sibling): Date.parse rolls 2026-02-30 over to Mar-02, so
    // the old check accepted impossible joining dates. Strict calendar check.
    if (!isCalendarDate(String(body.joining_date))) {
      errors.joining_date = ['Please choose a correct joining date.'];
    } else data.joining_date = String(body.joining_date).slice(0, 10);
  }
  str('shift_name', 80);
  str('shift_start', 10);
  str('shift_end', 10);
  int('working_days_per_month', 1, 31);
  num('basic_salary', 0);
  num('default_allowances', 0);
  num('hourly_overtime_rate', 0);
  num('commission_rate', 0);
  if (['net_sales_percent', 'gross_profit_percent'].includes(String(body.commission_type || ''))
    && body.commission_rate !== undefined && Number(body.commission_rate) > 100) {
    errors.commission_rate = ['Commission percentage cannot be more than 100.'];
  }
  num('monthly_sales_target', 0);
  num('target_bonus_amount', 0);
  str('bank_name', 120);
  str('bank_account_number', 100);
  if (body.notes !== undefined && body.notes !== null) data.notes = String(body.notes);

  if (Object.keys(errors).length) {
    validationError(res, errors);
    return null;
  }
  if (data.payment_method) data.payment_method = normalizePaymentMethod(data.payment_method);
  return data;
}

// ---------- commissions (port of HrPayrollService::calculateEmployeeCommission / getCommissionsReport) ----------
async function calculateEmployeeCommission(conn, employee, fromDate, toDate) {
  await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
  const from = String(fromDate).slice(0, 10);
  const to = String(toDate).slice(0, 10);
  // Invoices attributed to this employee: salesman_id match, or (salesman
  // NULL and user_id match) when the employee is linked to a user.
  let invRows;
  if (employee.user_id) {
    [invRows] = await conn.query(
      `SELECT id, gross_amount, discount_amount, item_discount, tax_amount, total, advance_tax_amount, advance_tax_mode FROM sale_invoices
        WHERE date BETWEEN ? AND ? AND (status IS NULL OR status != 'reversed')
          AND (salesman_id = ? OR (salesman_id IS NULL AND user_id = ?))`,
      [from, `${to} 23:59:59`, employee.id, employee.user_id]);
  } else {
    [invRows] = await conn.query(
      `SELECT id, gross_amount, discount_amount, item_discount, tax_amount, total, advance_tax_amount, advance_tax_mode FROM sale_invoices
        WHERE date BETWEEN ? AND ? AND (status IS NULL OR status != 'reversed') AND salesman_id = ?`,
      [from, `${to} 23:59:59`, employee.id]);
  }
  const invoicesCount = invRows.length;
  let grossSales = r2(invRows.reduce((s, i) => s + toNum(i.gross_amount), 0));
  // Commission base is goods only: GST and charged advance tax u/s
  // 236H are not revenue (2026-12-14 profit tax-exclusion fix).
  let netSales = r2(invRows.reduce((s, i) => s + Math.max(0,
    toNum(i.total) - toNum(i.tax_amount)
    - (i.advance_tax_mode === 'charge' ? toNum(i.advance_tax_amount) : 0)), 0));
  let cogsTotal = 0;
  if (invoicesCount > 0) {
    const ids = invRows.map((i) => Number(i.id));
    const placeholders = ids.map(() => '?').join(',');
    const [[cogsRow]] = await conn.query(
      `SELECT COALESCE(SUM(COALESCE(sii.cost_price_snapshot, p.avg_price, p.unit_purchase_price, 0) * (COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0))), 0) AS total_cogs
       FROM sale_invoice_items sii LEFT JOIN products p ON p.id = sii.product_id
       WHERE sii.sale_invoice_id IN (${placeholders})`, ids);
    // Returns claw back only in the period they are dated in: a
    // future return must not reduce a past month's commission.
    const [retRows] = await conn.query(
      `SELECT sr.sale_invoice_id,
              COALESCE(SUM(COALESCE(sr.gross_total, sr.total, 0)), 0) AS gross_ret,
              COALESCE(SUM(GREATEST(0, COALESCE(sr.gross_total, sr.total, 0) - COALESCE(sr.discount_amount, 0))), 0) AS net_ret
       FROM sale_returns sr WHERE sr.sale_invoice_id IN (${placeholders})
         AND sr.date >= ? AND sr.date <= ?
       GROUP BY sr.sale_invoice_id`, [...ids, from, `${to} 23:59:59`]);
    const grossRet = retRows.reduce((sum, r) => sum + toNum(r.gross_ret), 0);
    const netRet = retRows.reduce((sum, r) => sum + toNum(r.net_ret), 0);
    const retByInvoice = new Map(retRows.map((r) => [Number(r.sale_invoice_id), toNum(r.net_ret)]));
    const [[retCogsRow]] = await conn.query(
      `SELECT COALESCE(SUM(COALESCE(sri.cost_price_snapshot, p.avg_price, p.unit_purchase_price, 0) * COALESCE(sri.unit_return_quantity, 0)), 0) AS ret_cogs
       FROM sale_return_items sri JOIN sale_returns sr ON sr.id = sri.sale_return_id
       LEFT JOIN products p ON p.id = sri.product_id
       WHERE sr.sale_invoice_id IN (${placeholders})
         AND sr.date >= ? AND sr.date <= ?`, [...ids, from, `${to} 23:59:59`]);
    grossSales = r2(Math.max(0, grossSales - grossRet));
    netSales = r2(Math.max(0, netSales - netRet));
    cogsTotal = r2(Math.max(0, toNum(cogsRow?.total_cogs) - toNum(retCogsRow?.ret_cogs)));
  }
  const grossProfit = r2(Math.max(0, netSales - cogsTotal));
  const commType = employee.commission_type || 'none';
  const commRate = Math.max(0, toNum(employee.commission_rate));
  let earnedCommission = 0;
  if (commType === 'net_sales_percent' && commRate > 0) earnedCommission = r2(netSales * commRate / 100);
  else if (commType === 'gross_profit_percent' && commRate > 0) earnedCommission = r2(grossProfit * commRate / 100);
  else if (commType === 'fixed_per_invoice' && commRate > 0) {
    const billable = invRows.filter((i) => {
      const invNet = Math.max(0, toNum(i.total) - toNum(i.tax_amount)
        - (i.advance_tax_mode === 'charge' ? toNum(i.advance_tax_amount) : 0));
      const returned = typeof retByInvoice !== 'undefined'
        ? (retByInvoice.get(Number(i.id)) || 0) : 0;
      return invNet <= 0 || returned < invNet - 0.009;
    }).length;
    earnedCommission = r2(billable * commRate);
  }
  const target = Math.max(0, toNum(employee.monthly_sales_target));
  const targetBonusConfig = Math.max(0, toNum(employee.target_bonus_amount));
  const targetAchieved = target > 0 && netSales >= target;
  const targetProgressPct = target > 0 ? Math.round(Math.min(999.9, (netSales / target) * 100) * 10) / 10 : 0;
  const targetBonus = targetAchieved ? r2(targetBonusConfig) : 0;
  return {
    employee_id: employee.id,
    employee_code: employee.employee_code,
    employee_name: employee.name,
    department: employee.department,
    designation: employee.designation,
    user_id: employee.user_id,
    commission_type: commType,
    commission_rate: commRate,
    invoices_count: invoicesCount,
    gross_sales: grossSales,
    net_sales: netSales,
    cogs_total: cogsTotal,
    gross_profit: grossProfit,
    commission_earned: earnedCommission,
    monthly_sales_target: target,
    target_achieved: targetAchieved,
    target_progress_pct: targetProgressPct,
    target_bonus: targetBonus,
    total_incentive: r2(earnedCommission + targetBonus),
  };
}

async function getCommissionsReport(conn, fromDate, toDate) {
  const from = String(fromDate).slice(0, 10);
  const to = String(toDate).slice(0, 10);
  const [employees] = await conn.query(
    `SELECT * FROM employees WHERE status IN ('active', 'on_leave') ORDER BY name`);
  const rows = [];
  let totalInvoices = 0, totalGrossSales = 0, totalNetSales = 0, totalGrossProfit = 0;
  let totalCommissions = 0, totalTargetBonuses = 0, totalIncentives = 0;
  const userIds = [...new Set(employees.map((e) => e.user_id).filter(Boolean))];
  const userById = new Map();
  if (userIds.length) {
    const [users] = await conn.query(`SELECT id, name, email FROM users WHERE id IN (${userIds.map(() => '?').join(',')})`, userIds);
    for (const u of users) userById.set(Number(u.id), u);
  }
  for (const emp of employees) {
    const m = await calculateEmployeeCommission(conn, emp, from, to);
    m.user_name = emp.user_id ? (userById.get(Number(emp.user_id))?.name ?? null) : null;
    rows.push(m);
    totalInvoices += m.invoices_count;
    totalGrossSales = r2(totalGrossSales + m.gross_sales);
    totalNetSales = r2(totalNetSales + m.net_sales);
    totalGrossProfit = r2(totalGrossProfit + m.gross_profit);
    totalCommissions = r2(totalCommissions + m.commission_earned);
    totalTargetBonuses = r2(totalTargetBonuses + m.target_bonus);
    totalIncentives = r2(totalIncentives + m.total_incentive);
  }
  rows.sort((a, b) => (b.total_incentive - a.total_incentive) || (b.net_sales - a.net_sales));
  return {
    period: { from, to },
    summary: {
      total_invoices: totalInvoices,
      total_gross_sales: totalGrossSales,
      total_net_sales: totalNetSales,
      total_gross_profit: totalGrossProfit,
      total_commissions: totalCommissions,
      total_target_bonuses: totalTargetBonuses,
      total_incentives: totalIncentives,
    },
    rows,
  };
}

// ---------- payroll run helpers ----------
async function loadRunWithItems(conn, runId) {
  const [runs] = await conn.query('SELECT * FROM payroll_runs WHERE id = ? LIMIT 1', [runId]);
  if (!runs.length) return null;
  const run = runs[0];
  const [items] = await conn.query('SELECT * FROM payroll_items WHERE payroll_run_id = ? ORDER BY id', [runId]);
  const empIds = [...new Set(items.map((i) => Number(i.employee_id)))];
  const empById = new Map();
  if (empIds.length) {
    const [emps] = await conn.query(`SELECT * FROM employees WHERE id IN (${empIds.map(() => '?').join(',')})`, empIds);
    for (const e of emps) empById.set(Number(e.id), { ...e, account: null });
  }
  const accIds = [...new Set(items.map((i) => i.account_id).filter(Boolean).map(Number))];
  const accById = new Map();
  if (accIds.length) {
    const [accs] = await conn.query(
      `SELECT id, name, type, current_balance FROM accounts WHERE id IN (${accIds.map(() => '?').join(',')})`, accIds);
    for (const a of accs) accById.set(Number(a.id), a);
  }
  run.items = items.map((it) => ({
    ...it,
    employee: empById.get(Number(it.employee_id)) || null,
    account: it.account_id ? (accById.get(Number(it.account_id)) || null) : null,
  }));
  run.generated_by_user = null;
  if (run.generated_by) {
    const [u] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [run.generated_by]);
    run.generated_by_user = u[0] || null;
  }
  return run;
}


// Perf Batch 3 (audit Q11): batch version of loadRunWithItems for the
// payroll-runs list. Was ~5 queries per run; now 4 queries total
// (items, employees, accounts, generators), identical output shape.
async function loadRunsWithItems(conn, runs) {
  if (!runs.length) return [];
  const inList = (ids) => ids.map(() => '?').join(',');
  const runIds = runs.map((r) => Number(r.id));
  const [items] = await conn.query(
    `SELECT * FROM payroll_items WHERE payroll_run_id IN (${inList(runIds)}) ORDER BY id`, runIds);
  const empIds = [...new Set(items.map((i) => Number(i.employee_id)))];
  const empById = new Map();
  if (empIds.length) {
    const [emps] = await conn.query(
      `SELECT * FROM employees WHERE id IN (${inList(empIds)})`, empIds);
    for (const e of emps) empById.set(Number(e.id), { ...e, account: null });
  }
  const accIds = [...new Set(items.map((i) => i.account_id).filter(Boolean).map(Number))];
  const accById = new Map();
  if (accIds.length) {
    const [accs] = await conn.query(
      `SELECT id, name, type, current_balance FROM accounts WHERE id IN (${inList(accIds)})`, accIds);
    for (const a of accs) accById.set(Number(a.id), a);
  }
  const itemsByRun = new Map();
  for (const it of items) {
    const key = Number(it.payroll_run_id);
    if (!itemsByRun.has(key)) itemsByRun.set(key, []);
    itemsByRun.get(key).push({
      ...it,
      employee: empById.get(Number(it.employee_id)) || null,
      account: it.account_id ? (accById.get(Number(it.account_id)) || null) : null,
    });
  }
  const genIds = [...new Set(runs.map((r) => r.generated_by).filter(Boolean).map(Number))];
  const genById = new Map();
  if (genIds.length) {
    const [users] = await conn.query(
      `SELECT id, name FROM users WHERE id IN (${inList(genIds)})`, genIds);
    for (const u of users) genById.set(Number(u.id), u);
  }
  return runs.map((run) => ({
    ...run,
    items: itemsByRun.get(Number(run.id)) || [],
    generated_by_user: run.generated_by ? (genById.get(Number(run.generated_by)) || null) : null,
  }));
}

async function recalculateRunTotals(conn, runId) {
  const [items] = await conn.query('SELECT * FROM payroll_items WHERE payroll_run_id = ?', [runId]);
  const sum = (f) => r2(items.reduce((s, i) => s + toNum(i[f]), 0));
  const totalBonuses = r2(items.reduce((s, i) => s + toNum(i.target_bonus) + toNum(i.other_bonus), 0));
  const paidItems = items.filter((i) => i.payment_status === 'paid');
  const allPaid = items.length > 0 && paidItems.length === items.length;
  const anyPaid = paidItems.length > 0;
  const status = allPaid ? 'paid' : (anyPaid ? 'partial' : 'draft');
  // Run paid_at derives from the items (latest payment date), never
  // "now": a December salary paid 2026-12-31 must not appear in the
  // January timeline because it was entered in January (full-test D2).
  const itemPaidAt = paidItems.map((i) => i.paid_at).filter(Boolean)
    .sort().slice(-1)[0] || null;
  await conn.query(
    `UPDATE payroll_runs SET status = ?, total_basic = ?, total_allowances = ?, total_overtime = ?,
       total_commissions = ?, total_bonuses = ?, total_deductions = ?, total_advance_deductions = ?,
       total_net_payable = ?, total_paid = ?, paid_at = ? WHERE id = ?`,
    [status, sum('basic_salary'), sum('allowances'), sum('overtime_pay'), sum('sales_commission'),
     totalBonuses, sum('total_deductions'), sum('advance_deduction'), sum('net_payable'),
     r2(paidItems.reduce((s, i) => s + toNum(i.net_payable), 0)),
     allPaid ? (itemPaidAt || nowDateTime()) : null, runId]);
  return loadRunWithItems(conn, runId);
}

async function generateAdvanceNumber(conn, dateStr) {
  const prefix = 'ADV-' + String(dateStr).slice(0, 10).replace(/-/g, '') + '-';
  const [[c]] = await conn.query('SELECT COUNT(*) AS n FROM employee_advances WHERE advance_number LIKE ?', [prefix + '%']);
  return prefix + String(Number(c.n) + 1).padStart(3, '0');
}

const HR_PAYMENT_METHODS = ['cash', 'bank_transfer', 'wallet', 'mobile_wallet', 'cheque'];

// Net treasury movement posted for an advance/repayment row (advance =
// withdrawal out, repayment = deposit in), derived from the ledger so a
// pending cheque (nothing posted) and a legacy row (nothing posted) both
// read as unposted, and reversals move only what actually moved.
async function advancePostedMovementTx(conn, advanceId) {
  const [rows] = await conn.query(
    `SELECT account_id,
       COALESCE(SUM(CASE WHEN type = 'withdrawal' THEN amount ELSE 0 END), 0) AS withdrawn,
       COALESCE(SUM(CASE WHEN type = 'deposit' THEN amount ELSE 0 END), 0) AS deposited
     FROM account_transactions
     WHERE reference_type = 'employee_advance' AND reference_id = ?
     GROUP BY account_id`,
    [advanceId]);
  return rows
    .map((r) => ({
      account_id: r.account_id,
      withdrawn: r2(Number(r.withdrawn)),
      deposited: r2(Number(r.deposited)),
      netOut: r2(Number(r.withdrawn) - Number(r.deposited)),
    }))
    .filter((r) => Math.abs(r.netOut) >= 0.005);
}

function advanceChequeStatus(adv, posted) {
  if (!adv || normalizePaymentMethod(adv.payment_method) !== 'cheque') return null;
  return posted && posted.length ? 'cleared' : 'pending';
}

async function loadAdvanceAccount(conn, accountId) {
  if (!accountId) return null;
  const [[acc]] = await conn.query(
    'SELECT id, name, type, current_balance, is_active, is_default FROM accounts WHERE id = ? LIMIT 1',
    [accountId]);
  return acc || null;
}


// ---- HR redesign: explicit payment source + edit/delete + history ----
// Malik 2026-12-20: disbursing an advance must let him pick WHERE the
// money comes from — Cash Drawer, Cash in Hand, a Bank account, Mobile
// Wallet or Cheque — and Cash Drawer selection must deduct the drawer.
// One cash truth (2026-12-12): the drawer and Cash in Hand are the same
// physical cash / canonical account, so both sources resolve to that
// account and withdraw()/deposit() mirror into the open drawer session
// exactly once. The chosen source is stored on the row for the ledger.
const HR_PAYMENT_SOURCES = ['cash_drawer', 'cash_in_hand', 'bank', 'mobile_wallet', 'cheque'];
const SOURCE_METHOD = {
  cash_drawer: 'cash', cash_in_hand: 'cash', bank: 'bank_transfer',
  mobile_wallet: 'mobile_wallet', cheque: 'cheque',
};
function normalizeHrSource(body, fallbackMethod) {
  const raw = String(body?.payment_source || '').trim().toLowerCase();
  if (HR_PAYMENT_SOURCES.includes(raw)) return raw;
  if (raw === 'cash') return 'cash_drawer';
  if (raw === 'bank_transfer') return 'bank';
  if (raw === 'wallet') return 'mobile_wallet';
  const m = normalizePaymentMethod(body?.payment_method || fallbackMethod || 'cash');
  if (m === 'cash') return 'cash_drawer';
  if (m === 'bank_transfer') return 'bank';
  if (m === 'mobile_wallet') return 'mobile_wallet';
  if (m === 'cheque') return 'cheque';
  return 'cash_drawer';
}
// Resolve source -> { source, method, account } strictly: cash sources
// always canonical Cash in Hand (drawer); bank/wallet/cheque must name a
// matching active account or fall back to the default matching one.
async function resolveHrSource(conn, body, fallbackMethod) {
  const source = normalizeHrSource(body, fallbackMethod);
  const method = SOURCE_METHOD[source];
  const account = await resolveMethodAccount(
    conn, body?.account_id ? Number(body.account_id) : null, method);
  return { source, method, account };
}

// Signed effect of an advance-ledger row on the employee's outstanding
// balance. A reversal negates the row it reverses (looked up by number).
function advanceEffect(row, byNumber) {
  const amt = r2(toNum(row.amount));
  if (row.type === 'advance') return amt;
  if (row.type === 'repayment' || row.type === 'payroll_deduction') return -amt;
  if (row.type === 'reversal') {
    const ref = String(row.reference_number || '');
    const orig = ref.startsWith('REVERSAL:') ? byNumber?.get(ref.slice(9)) : null;
    if (orig) return -advanceEffect(orig, byNumber);
    return 0;
  }
  return 0;
}
async function advanceLedgerOffset(conn, employeeId, currentBalance) {
  const [rows] = await conn.query(
    'SELECT * FROM employee_advances WHERE employee_id = ? ORDER BY date ASC, id ASC', [employeeId]);
  const byNumber = new Map(rows.map((r) => [r.advance_number, r]));
  const sum = r2(rows.reduce((s, r) => s + advanceEffect(r, byNumber), 0));
  // Preserve any legacy opening balance not represented in the ledger.
  return { rows, offset: r2(toNum(currentBalance) - sum) };
}
// Recompute balance_after down the ledger and the employee balance.
// Returns the final balance; caller validates it before committing.
async function recomputeAdvanceLedger(conn, employeeId, offset) {
  const [rows] = await conn.query(
    'SELECT * FROM employee_advances WHERE employee_id = ? ORDER BY date ASC, id ASC', [employeeId]);
  const byNumber = new Map(rows.map((r) => [r.advance_number, r]));
  let running = r2(offset || 0);
  for (const row of rows) {
    running = r2(running + advanceEffect(row, byNumber));
    if (r2(toNum(row.balance_after)) !== running) {
      await conn.query('UPDATE employee_advances SET balance_after = ? WHERE id = ?', [running, row.id]);
    }
  }
  await conn.query('UPDATE employees SET advance_balance = ? WHERE id = ?', [running, employeeId]);
  return running;
}
async function scheduledAdvanceDeductions(conn, employeeId) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(SUM(advance_deduction), 0) AS s FROM payroll_items
     WHERE employee_id = ? AND payment_status != 'paid'`, [employeeId]);
  return r2(toNum(row?.s));
}
// Reverse whatever treasury movement a row actually posted (pending
// cheque / legacy unposted rows move nothing), under refId for audit.
async function reverseAdvancePosted(conn, original, refId, userId, label) {
  const posted = await advancePostedMovementTx(conn, original.id);
  for (const move of posted) {
    const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [move.account_id]);
    if (!acc) continue;
    if (move.netOut > 0) {
      await deposit(conn, acc, move.netOut, 'employee_advance', refId,
        `${label} ${original.advance_number}`, userId ?? null);
    } else if (move.netOut < 0) {
      await withdraw(conn, acc, Math.abs(move.netOut), 'employee_advance', refId,
        `${label} ${original.advance_number}`, userId ?? null,
        { allowNegative: acc.type === 'cash' });
    }
  }
  return posted;
}
async function postAdvanceMovement(conn, { type, amount, method, chequeStatus, account, advanceId, advanceNumber, employeeName, userId }) {
  if (method === 'cheque' && chequeStatus !== 'cleared') return;
  if (type === 'advance') {
    await withdraw(conn, account, amount, 'employee_advance', advanceId,
      `Salary advance ${advanceNumber} to ${employeeName}`, userId ?? null,
      { allowNegative: account.type === 'cash' });
  } else {
    await deposit(conn, account, amount, 'employee_advance', advanceId,
      `Advance repayment ${advanceNumber} from ${employeeName}`, userId ?? null);
  }
}
async function decorateAdvance(conn, row) {
  const posted = await advancePostedMovementTx(conn, row.id);
  const [[reversal]] = await conn.query(
    'SELECT id FROM employee_advances WHERE reference_number = ? LIMIT 1',
    [`REVERSAL:${row.advance_number}`]);
  const [empRows] = await conn.query(
    'SELECT id, employee_code, name, department, designation, advance_balance FROM employees WHERE id = ? LIMIT 1',
    [row.employee_id]);
  return {
    ...row,
    payment_source: row.payment_source || normalizeHrSource(row, row.payment_method),
    employee: empRows[0] || null,
    account: await loadAdvanceAccount(conn, row.account_id),
    cheque_status: advanceChequeStatus(row, posted),
    is_reversed: !!reversal,
    is_deleted: !!row.deleted_at,
  };
}


// Perf Batch 3 (audit Q11): batch version of decorateAdvance for lists.
// Was 2-4 queries PER ROW (200-row advances list = ~400 queries;
// 400-row history = ~1,600). Now 4 queries total, identical output:
// same employee/account shapes, same cheque_status / is_reversed rules.
async function decorateAdvances(conn, rows, { accountColumns = 'id, name, type, current_balance' } = {}) {
  if (!rows.length) return [];
  const inList = (ids) => ids.map(() => '?').join(',');
  const empIds = [...new Set(rows.map((r) => Number(r.employee_id)))];
  const empById = new Map();
  if (empIds.length) {
    const [emps] = await conn.query(
      `SELECT id, employee_code, name, department, designation, advance_balance FROM employees WHERE id IN (${inList(empIds)})`, empIds);
    for (const e of emps) empById.set(Number(e.id), e);
  }
  const accIds = [...new Set(rows.map((r) => r.account_id).filter(Boolean).map(Number))];
  const accById = new Map();
  if (accIds.length) {
    const [accs] = await conn.query(
      `SELECT ${accountColumns} FROM accounts WHERE id IN (${inList(accIds)})`, accIds);
    for (const a of accs) accById.set(Number(a.id), a);
  }
  const advIds = [...new Set(rows.map((r) => Number(r.id)))];
  const postedByAdvance = new Map();
  if (advIds.length) {
    const [moves] = await conn.query(
      `SELECT reference_id, account_id,
         COALESCE(SUM(CASE WHEN type = 'withdrawal' THEN amount ELSE 0 END), 0) AS withdrawn,
         COALESCE(SUM(CASE WHEN type = 'deposit' THEN amount ELSE 0 END), 0) AS deposited
       FROM account_transactions
       WHERE reference_type = 'employee_advance' AND reference_id IN (${inList(advIds)})
       GROUP BY reference_id, account_id`, advIds);
    for (const m of moves) {
      const entry = {
        account_id: m.account_id,
        withdrawn: r2(Number(m.withdrawn)),
        deposited: r2(Number(m.deposited)),
        netOut: r2(Number(m.withdrawn) - Number(m.deposited)),
      };
      if (Math.abs(entry.netOut) < 0.005) continue;
      const key = Number(m.reference_id);
      if (!postedByAdvance.has(key)) postedByAdvance.set(key, []);
      postedByAdvance.get(key).push(entry);
    }
  }
  const reversalRefs = [...new Set(rows.map((r) => `REVERSAL:${r.advance_number}`))];
  const reversedRefs = new Set();
  if (reversalRefs.length) {
    const [reversals] = await conn.query(
      `SELECT reference_number FROM employee_advances WHERE reference_number IN (${inList(reversalRefs)})`,
      reversalRefs);
    for (const r of reversals) reversedRefs.add(String(r.reference_number));
  }
  return rows.map((r) => ({
    ...r,
    payment_source: r.payment_source || normalizeHrSource(r, r.payment_method),
    employee: empById.get(Number(r.employee_id)) || null,
    account: r.account_id ? (accById.get(Number(r.account_id)) || null) : null,
    cheque_status: advanceChequeStatus(r, postedByAdvance.get(Number(r.id)) || []),
    is_reversed: reversedRefs.has(`REVERSAL:${r.advance_number}`),
    is_deleted: !!r.deleted_at,
  }));
}

// Plain monthly advance totals. Fresh month data: old advance is shown
// separately as brought from last month, never mixed into given.
// opening + given this month - returned this month
//   - advance taken back from salary this month = still to return.
// Cancelled/deleted entries (original + reversal) never count.
async function advanceTotalsByEmployee(conn, month) {
  const [rows] = await conn.query(
    'SELECT employee_id, type, amount, date, deleted_at, advance_number, reference_number FROM employee_advances');
  const reversedNumbers = new Set(
    rows.filter((r) => r.type === 'reversal' && String(r.reference_number || '').startsWith('REVERSAL:'))
      .map((r) => String(r.reference_number).slice(9)));
  const blank = () => ({ opening_balance: 0, given: 0, returned: 0, taken_back_from_salary: 0, cut_from_salary: 0, still_to_return: 0 });
  const byEmployee = {};
  const all = blank();
  for (const r of rows) {
    if (r.deleted_at || r.type === 'reversal' || reversedNumbers.has(r.advance_number)) continue;
    if (!['advance', 'repayment', 'payroll_deduction'].includes(r.type)) continue;
    const empKey = String(r.employee_id);
    if (!byEmployee[empKey]) byEmployee[empKey] = blank();
    const amount = toNum(r.amount);
    const signed = r.type === 'advance' ? amount : -amount;
    const rowMonth = String(r.date || '').slice(0, 7);
    for (const bucket of [all, byEmployee[empKey]]) {
      if (rowMonth < month) {
        bucket.opening_balance = r2(bucket.opening_balance + signed);
      } else if (rowMonth === month) {
        if (r.type === 'advance') bucket.given = r2(bucket.given + amount);
        else if (r.type === 'repayment') bucket.returned = r2(bucket.returned + amount);
        else {
          bucket.taken_back_from_salary = r2(bucket.taken_back_from_salary + amount);
          bucket.cut_from_salary = bucket.taken_back_from_salary;
        }
      }
    }
  }
  for (const bucket of [all, ...Object.values(byEmployee)]) {
    bucket.still_to_return = r2(bucket.opening_balance + bucket.given - bucket.returned - bucket.taken_back_from_salary);
  }
  return { month, all, by_employee: byEmployee };
}

// ---------- routes ----------

// GET /api/hr/overview
router.get('/hr/overview', requireViewHr, async (req, res, next) => {
  try {
    // SQ8-BUG-01 (sibling): month=2026-13 and attendance_date=2026-02-30
    // were silently accepted (month rolled over via `new Date(y, m, 0)`,
    // the fake date was echoed and queried). Present-but-invalid -> 422,
    // same contract as the report endpoints.
    const monthRaw = req.query.month !== undefined && String(req.query.month).trim() !== '' ? String(req.query.month).trim() : null;
    if (monthRaw !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthRaw)) {
      return res.status(422).json({ message: 'Please choose a correct month.', errors: { month: ['Please choose a correct month.'] } });
    }
    const month = monthRaw ?? todayStr().slice(0, 7);
    if (req.query.attendance_date !== undefined && String(req.query.attendance_date).trim() !== ''
      && !isCalendarDate(String(req.query.attendance_date).trim())) {
      return res.status(422).json({ message: 'Please choose a correct date.', errors: { attendance_date: ['Please choose a correct date.'] } });
    }
    const attDate = req.query.attendance_date ? String(req.query.attendance_date).slice(0, 10) : todayStr();
    const startDate = `${month}-01`;
    const endDate = (() => {
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      return `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    })();
    const [employees] = await pool.query('SELECT * FROM employees ORDER BY name');
    const activeEmployees = employees.filter((e) => ['active', 'on_leave'].includes(e.status));
    const [atts] = await pool.query('SELECT * FROM employee_attendances WHERE date = ?', [attDate]);
    const attByEmp = new Map(atts.map((a) => [Number(a.employee_id), a]));
    let present = 0, late = 0, absent = 0, leave = 0, unmarked = 0;
    for (const emp of activeEmployees) {
      const rec = attByEmp.get(Number(emp.id));
      if (!rec) unmarked++;
      else if (rec.status === 'present') present++;
      else if (rec.status === 'late') late++;
      else if (rec.status === 'absent') absent++;
      else if (['paid_leave', 'half_day', 'holiday'].includes(rec.status)) leave++;
    }
    const commissionsReport = await getCommissionsReport(pool, startDate, endDate);
    // Payment sources for the advance/payroll forms: Cash Drawer and
    // Cash in Hand are the same physical cash (canonical account), then
    // every active bank / wallet account by name with its balance.
    const [sourceAccounts] = await pool.query(
      "SELECT id, name, type, code, current_balance, is_default FROM accounts WHERE is_active = 1 ORDER BY type, is_default DESC, id");
    const cashAccount = sourceAccounts.find((a) => a.type === 'cash' && a.is_default)
      || sourceAccounts.find((a) => a.type === 'cash') || null;
    const [openDrawer] = await pool.query(
      "SELECT id, closing_balance_expected FROM cash_drawer_sessions WHERE status = 'open' ORDER BY opened_at ASC, id ASC LIMIT 1");
    const paymentSources = [];
    if (cashAccount) {
      paymentSources.push({
        source: 'cash_drawer', label: 'Cash Drawer', method: 'cash',
        account_id: cashAccount.id, account_name: cashAccount.name,
        balance: r2(toNum(cashAccount.current_balance)),
        drawer_session_open: !!openDrawer.length,
        note: 'Deducts the cash drawer and Cash in Hand (same physical cash).',
      });
      paymentSources.push({
        source: 'cash_in_hand', label: 'Cash in Hand', method: 'cash',
        account_id: cashAccount.id, account_name: cashAccount.name,
        balance: r2(toNum(cashAccount.current_balance)),
        drawer_session_open: !!openDrawer.length,
        note: 'Same physical cash as the drawer.',
      });
    }
    for (const a of sourceAccounts) {
      if (a.type === 'bank') paymentSources.push({
        source: 'bank', label: a.name, method: 'bank_transfer',
        account_id: a.id, account_name: a.name, balance: r2(toNum(a.current_balance)),
      });
      if (a.type === 'mobile_wallet') paymentSources.push({
        source: 'mobile_wallet', label: a.name, method: 'mobile_wallet',
        account_id: a.id, account_name: a.name, balance: r2(toNum(a.current_balance)),
      });
    }
    paymentSources.push({ source: 'cheque', label: 'Cheque', method: 'cheque', account_id: null, balance: null });
    const [runs] = await pool.query('SELECT * FROM payroll_runs WHERE period_month = ? LIMIT 1', [month]);
    const currentRun = runs.length ? await loadRunWithItems(pool, runs[0].id) : null;
    const advanceTotals = await advanceTotalsByEmployee(pool, month);
    res.json(serialize({
      period_month: month,
      attendance_date: attDate,
      total_employees: employees.length,
      active_employees: employees.filter((e) => e.status === 'active').length,
      on_leave_employees: employees.filter((e) => e.status === 'on_leave').length,
      inactive_employees: employees.filter((e) => e.status === 'inactive').length,
      monthly_fixed_payroll_pool: r2(activeEmployees.reduce((s, e) => s + toNum(e.basic_salary) + toNum(e.default_allowances), 0)),
      total_outstanding_advances: advanceTotals.all.still_to_return,
      current_outstanding_advances: r2(employees.reduce((s, e) => s + toNum(e.advance_balance), 0)),
      advance_totals: advanceTotals,
      monthly_commissions_total: commissionsReport.summary.total_incentives || 0,
      monthly_net_sales_attributed: commissionsReport.summary.total_net_sales || 0,
      today_attendance: { date: attDate, present, late, absent, leave, unmarked },
      current_payroll_run: currentRun,
      payment_sources: paymentSources,
    }));
  } catch (e) { next(e); }
});

// GET /api/hr/employees/new-code
router.get('/hr/employees/new-code', requireViewHr, async (req, res, next) => {
  try {
    const code = await generateEmployeeCode(pool);
    res.json({ employee_code: code });
  } catch (e) { next(e); }
});

// GET /api/hr/employees
router.get('/hr/employees', async (req, res, next) => {
  try {
    const user = req.user;
    if (!canViewHr(user)) {
      // Laravel: slim active-salesman lookup for POS/barcode users.
      const canLookup = req.query.status === 'active' && can(user,
        'sale-invoice.view', 'sale-invoice.create', 'barcode-pos.view', 'barcode-pos.create');
      if (!canLookup) return res.status(403).json({ message: 'You do not have permission to see employees and salary.' });
      const [rows] = await pool.query(
        `SELECT id, employee_code, name, designation, department, status, commission_rate
         FROM employees WHERE status = 'active' ORDER BY name`);
      return res.json(serialize(rows));
    }
    let sql = 'SELECT * FROM employees';
    const where = [];
    const params = [];
    if (req.query.status && req.query.status !== 'all') { where.push('status = ?'); params.push(req.query.status); }
    if (req.query.department && req.query.department !== 'all') { where.push('department = ?'); params.push(req.query.department); }
    if (req.query.search) {
      const s = `%${String(req.query.search).trim()}%`;
      where.push('(name LIKE ? OR employee_code LIKE ? OR phone LIKE ? OR designation LIKE ?)');
      params.push(s, s, s, s);
    }
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY name';
    const [rows] = await pool.query(sql, params);
    const userIds = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
    const userById = new Map();
    if (userIds.length) {
      const [users] = await pool.query(`SELECT id, name, email FROM users WHERE id IN (${userIds.map(() => '?').join(',')})`, userIds);
      for (const u of users) userById.set(Number(u.id), u);
    }
    res.json(serialize(rows.map((r) => ({ ...r, user: r.user_id ? (userById.get(Number(r.user_id)) || null) : null }))));
  } catch (e) { next(e); }
});

// POST /api/hr/employees
router.post('/hr/employees', requireManageHr, async (req, res, next) => {
  try {
    const data = validateEmployeeBody(req, res, false);
    if (!data) return;
    const result = await withTx(async (conn) => {
      if (data.user_id) {
        const [u] = await conn.query('SELECT id FROM users WHERE id = ? LIMIT 1', [data.user_id]);
        if (!u.length) vfail({ user_id: ['Please choose a correct computer login.'] });
      }
      if (data.employee_code) {
        const [ex] = await conn.query('SELECT id FROM employees WHERE employee_code = ? LIMIT 1', [data.employee_code]);
        if (ex.length) vfail({ employee_code: ['The employee code has already been taken.'] });
      } else {
        data.employee_code = await generateEmployeeCode(conn);
      }
      const row = {
        employee_code: String(data.employee_code).trim(),
        user_id: data.user_id ?? null,
        name: String(data.name).trim(),
        phone: data.phone ?? null,
        email: data.email ?? null,
        cnic: data.cnic ?? null,
        address: data.address ?? null,
        department: data.department ?? 'Sales & Counter',
        designation: data.designation ?? 'Sales Associate',
        employment_type: data.employment_type ?? 'full_time',
        joining_date: data.joining_date ?? todayStr(),
        shift_name: data.shift_name ?? 'Regular Shift',
        shift_start: data.shift_start ?? '09:00',
        shift_end: data.shift_end ?? '18:00',
        working_days_per_month: data.working_days_per_month ?? 26,
        basic_salary: data.basic_salary ?? 0,
        default_allowances: data.default_allowances ?? 0,
        hourly_overtime_rate: data.hourly_overtime_rate ?? 0,
        commission_type: data.commission_type ?? 'none',
        commission_rate: data.commission_rate ?? 0,
        monthly_sales_target: data.monthly_sales_target ?? 0,
        target_bonus_amount: data.target_bonus_amount ?? 0,
        payment_method: data.payment_method ?? 'cash',
        bank_name: data.bank_name ?? null,
        bank_account_number: data.bank_account_number ?? null,
        status: data.status ?? 'active',
        notes: data.notes ?? null,
      };
      const fields = Object.keys(row);
      const [ins] = await conn.query(
        `INSERT INTO employees (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
        fields.map((f) => row[f]));
      return loadEmployeeWithUser(conn, ins.insertId);
    });
    res.status(201).json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/hr/employees/:id
router.put('/hr/employees/:id', requireManageHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [existing] = await pool.query('SELECT * FROM employees WHERE id = ? LIMIT 1', [id]);
    if (!existing.length) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    const data = validateEmployeeBody(req, res, true);
    if (!data) return;
    const result = await withTx(async (conn) => {
      if (data.user_id) {
        const [u] = await conn.query('SELECT id FROM users WHERE id = ? LIMIT 1', [data.user_id]);
        if (!u.length) vfail({ user_id: ['Please choose a correct computer login.'] });
      }
      const [dup] = await conn.query(
        'SELECT id FROM employees WHERE employee_code = ? AND id != ? LIMIT 1', [data.employee_code, id]);
      if (dup.length) vfail({ employee_code: ['The employee code has already been taken.'] });
      const sets = [];
      const params = [];
      for (const f of EMP_FIELDS) {
        if (data[f] !== undefined) { sets.push(`${f} = ?`); params.push(data[f]); }
      }
      if (sets.length) await conn.query(`UPDATE employees SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
      return loadEmployeeWithUser(conn, id);
    });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/hr/employees/:id
router.delete('/hr/employees/:id', requireManageHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM employees WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    const emp = rows[0];
    if (toNum(emp.advance_balance) > 0) {
      return res.status(422).json({
        message: 'Please check and try again.',
        errors: { employee: ['This employee still has advance money to return. Take the money back first, or mark him Not Working.'] },
      });
    }
    // SQ2-BUG-03: the old guard counted only *paid* payslips, so an employee
    // with a draft payslip hit the payroll_items FK and 500'd. Any payslip
    // (draft or paid) blocks deletion; mark inactive instead.
    const [[items]] = await pool.query(
      'SELECT COUNT(*) AS n FROM payroll_items WHERE employee_id = ?', [id]);
    if (Number(items.n) > 0) {
      return res.status(422).json({
        message: 'Please check and try again.',
        errors: { employee: ['This employee has salary history, so he cannot be deleted. Mark him Not Working instead.'] },
      });
    }
    await pool.query('DELETE FROM employees WHERE id = ?', [id]);
    res.json({ message: 'Employee deleted.' });
  } catch (e) { next(e); }
});


// GET /api/hr/employees/:id/history — one employee's complete record:
// attendance, advances/repayments/recoveries (incl. deleted audit rows),
// payroll payslips with transparent calculation, commissions, salary
// payments, and a unified timeline. Printable from the Employees tab.
router.get('/hr/employees/:id/history', requireViewHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const employee = await loadEmployeeWithUser(pool, id);
    if (!employee) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    const historyMonthRaw = req.query.month !== undefined && String(req.query.month).trim() !== ''
      ? String(req.query.month).trim() : todayStr().slice(0, 7);
    if (historyMonthRaw !== 'all' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(historyMonthRaw)) {
      return res.status(422).json({ message: 'Please choose a correct month.', errors: { month: ['Please choose a correct month.'] } });
    }
    const historyMonth = historyMonthRaw;
    const inHistoryMonth = (date) => historyMonth === 'all' || String(date || '').slice(0, 7) === historyMonth;
    const [allAttendance] = await pool.query(
      'SELECT * FROM employee_attendances WHERE employee_id = ? ORDER BY date DESC, id DESC LIMIT 400', [id]);
    const attendance = allAttendance.filter((a) => inHistoryMonth(a.date));
    const attCounts = {};
    for (const a of attendance) attCounts[a.status] = (attCounts[a.status] || 0) + 1;
    const [advanceRows] = await pool.query(
      'SELECT * FROM employee_advances WHERE employee_id = ? ORDER BY date DESC, id DESC LIMIT 400', [id]);
    const allAdvances = await decorateAdvances(pool, advanceRows, {
      accountColumns: 'id, name, type, current_balance, is_active, is_default',
    });
    const advances = allAdvances.filter((a) => inHistoryMonth(a.date));
    const [allPayroll] = await pool.query(
      `SELECT pi.*, pr.run_number, pr.period_month, pr.status AS run_status,
              e.expense_number, e.amount AS expense_amount, e.date AS expense_date
       FROM payroll_items pi
       JOIN payroll_runs pr ON pr.id = pi.payroll_run_id
       LEFT JOIN expenses e ON e.id = pi.expense_id
       WHERE pi.employee_id = ? ORDER BY pr.period_month DESC, pi.id DESC LIMIT 120`, [id]);
    const payrollAccIds = [...new Set(allPayroll.map((i) => i.account_id).filter(Boolean).map(Number))];
    const payrollAccById = new Map();
    if (payrollAccIds.length) {
      const [accs] = await pool.query(
        `SELECT id, name, type, current_balance, is_active, is_default FROM accounts WHERE id IN (${payrollAccIds.map(() => '?').join(',')})`,
        payrollAccIds);
      for (const a of accs) payrollAccById.set(Number(a.id), a);
    }
    for (const item of allPayroll) {
      item.account = item.account_id ? (payrollAccById.get(Number(item.account_id)) || null) : null;
      item.calculation = {
        earnings: r2(toNum(item.basic_salary) + toNum(item.allowances) + toNum(item.overtime_pay)
          + toNum(item.sales_commission) + toNum(item.target_bonus) + toNum(item.other_bonus)),
        deductions: r2(toNum(item.absence_deduction) + toNum(item.late_or_fine_deduction)
          + toNum(item.advance_deduction) + toNum(item.other_deduction)),
        net_payable: r2(toNum(item.net_payable)),
        formula: 'Fixed salary + extra money + extra hours + commission + bonus, minus absent cut, fine, advance taken back from salary and other cut = Salary to give',
      };
    }
    const payroll = allPayroll.filter((i) => historyMonth === 'all' || i.period_month === historyMonth);
    const today = todayStr();
    const commissionMonth = historyMonth === 'all' ? today.slice(0, 7) : historyMonth;
    const [cy, cm] = commissionMonth.split('-').map(Number);
    const commissionFrom = `${commissionMonth}-01`;
    const commissionTo = `${commissionMonth}-${String(new Date(cy, cm, 0).getDate()).padStart(2, '0')}`;
    const commissionCurrent = await calculateEmployeeCommission(pool, employee, commissionFrom, commissionTo);
    const liveAdvances = allAdvances.filter((a) => !a.deleted_at && !a.is_reversed && a.type !== 'reversal');
    const signedAdvance = (a) => (a.type === 'advance' ? toNum(a.amount) : -toNum(a.amount));
    const openingAdvance = historyMonth === 'all' ? 0
      : r2(liveAdvances.filter((a) => String(a.date || '').slice(0, 7) < historyMonth)
        .reduce((sum, a) => sum + signedAdvance(a), 0));
    const givenThisMonth = r2(advances.filter((a) => a.type === 'advance' && !a.deleted_at && !a.is_reversed)
      .reduce((sum, a) => sum + toNum(a.amount), 0));
    const returnedThisMonth = r2(advances.filter((a) => a.type === 'repayment' && !a.deleted_at && !a.is_reversed)
      .reduce((sum, a) => sum + toNum(a.amount), 0));
    const takenBackThisMonth = r2(advances.filter((a) => a.type === 'payroll_deduction' && !a.deleted_at && !a.is_reversed)
      .reduce((sum, a) => sum + toNum(a.amount), 0));
    const summary = {
      month: historyMonth,
      opening_advance_balance: openingAdvance,
      given_this_month: givenThisMonth,
      returned_this_month: returnedThisMonth,
      taken_back_from_salary_this_month: takenBackThisMonth,
      advance_balance: r2(openingAdvance + givenThisMonth - returnedThisMonth - takenBackThisMonth),
      current_advance_balance: r2(toNum(employee.advance_balance)),
      total_advances_given: givenThisMonth,
      total_repaid: returnedThisMonth,
      total_recovered_in_payroll: takenBackThisMonth,
      total_salary_paid: r2(payroll.filter((i) => i.payment_status === 'paid')
        .reduce((sum, i) => sum + toNum(i.net_payable), 0)),
      total_commission_paid: r2(payroll.filter((i) => i.payment_status === 'paid')
        .reduce((sum, i) => sum + toNum(i.sales_commission) + toNum(i.target_bonus), 0)),
      attendance_counts: attCounts,
      overtime_hours: r2(attendance.reduce((sum, a) => sum + toNum(a.overtime_hours), 0)),
      fines: r2(attendance.reduce((sum, a) => sum + toNum(a.fine_amount), 0)),
    };
    const timeline = [];
    for (const a of attendance) timeline.push({
      date: String(a.date).slice(0, 10), kind: 'attendance',
      title: `Attendance: ${{present:'Present',late:'Late',half_day:'Half Day',absent:'Absent',paid_leave:'Paid Leave',holiday:'Holiday / Off'}[a.status] || a.status}`, amount: null,
      detail: [a.overtime_hours ? `Extra hours ${a.overtime_hours}` : null,
        toNum(a.fine_amount) ? `Fine ${r2(toNum(a.fine_amount))}` : null, a.notes].filter(Boolean).join(' · '),
    });
    for (const a of advances) {
      const cancelled = Boolean(a.deleted_at || a.is_reversed || a.type === 'reversal');
      // Only name the source when it is not ordinary cash; repeating
      // "Cash Drawer" on every line confused a layman (Malik 2026-12-20).
      const sourceName = {bank:'Bank',bank_transfer:'Bank',mobile_wallet:'Mobile Wallet',cheque:'Cheque'}[a.payment_source || a.payment_method] || '';
      const autoNote = /^(advance money given to|salary advance to|reversal of|deleted (advance|repayment)|payroll advance deduction|advance (cut|taken back) from salary|money returned by) /i
        .test(String(a.description || '').trim());
      timeline.push({
        date: String(a.date).slice(0, 10), kind: 'advance',
        advance_type: a.type,
        is_cancelled: cancelled,
        is_deleted: Boolean(a.deleted_at),
        balance_after: r2(toNum(a.balance_after)),
        title: cancelled ? 'Cancelled entry'
          : {advance:'Money given',repayment:'Money returned',payroll_deduction:'Advance taken back from salary'}[a.type] || 'Entry',
        amount: a.type === 'advance' ? r2(toNum(a.amount)) : -r2(toNum(a.amount)),
        detail: [sourceName ? `${sourceName}${a.account ? ` · ${a.account.name}` : ''}` : null,
          !autoNote && a.description ? a.description : null].filter(Boolean).join(' · '),
      });
    }
    for (const item of payroll) timeline.push({
      date: item.paid_at ? String(item.paid_at).slice(0, 10) : `${item.period_month}-01`,
      kind: 'payroll',
      title: `Salary ${item.period_month} — ${item.payment_status === 'paid' ? 'Paid' : 'Not Paid Yet'}`,
      amount: r2(toNum(item.net_payable)),
      detail: `Total before money cut ${item.calculation.earnings}, minus money cut ${item.calculation.deductions} (advance taken back from salary ${r2(toNum(item.advance_deduction))}, commission ${r2(toNum(item.sales_commission))}) = Salary to give ${item.calculation.net_payable}`,
    });
    timeline.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    res.json(serialize({
      employee, month: historyMonth, summary, attendance, advances, payroll,
      commissions: { current_month: commissionCurrent, selected_month: commissionCurrent },
      payments: payroll.filter((i) => i.payment_status === 'paid').map((i) => ({
        payroll_item_id: i.id, period_month: i.period_month, paid_at: i.paid_at,
        amount: r2(toNum(i.net_payable)), payment_method: i.payment_method,
        account: i.account, expense_number: i.expense_number || null,
      })),
      timeline,
    }));
  } catch (e) { next(e); }
});

// GET /api/hr/attendance — daily sheet for ?date=YYYY-MM-DD (default today)
router.get('/hr/attendance', requireViewHr, async (req, res, next) => {
  try {
    const rawDate = req.query.date ? String(req.query.date).trim() : todayStr();
    // SQ8-BUG-01: Date.parse rolls 2026-02-30 over to Mar-02, so the old
    // check accepted impossible dates and echoed them. Strict calendar check.
    if (!isCalendarDate(rawDate)) {
      return res.status(422).json({ message: 'Please choose a correct date.', errors: { date: ['Please choose a correct date.'] } });
    }
    const date = rawDate;
    const [employees] = await pool.query(
      "SELECT * FROM employees WHERE status IN ('active', 'on_leave') ORDER BY name");
    const [records] = await pool.query('SELECT * FROM employee_attendances WHERE date = ?', [date]);
    const recByEmp = new Map(records.map((r) => [Number(r.employee_id), r]));
    const sheet = employees.map((emp) => {
      const att = recByEmp.get(Number(emp.id));
      return {
        employee_id: emp.id,
        employee_code: emp.employee_code,
        employee_name: emp.name,
        department: emp.department,
        designation: emp.designation,
        shift_name: emp.shift_name,
        shift_start: emp.shift_start,
        shift_end: emp.shift_end,
        date,
        attendance_id: att?.id ?? null,
        status: att?.status ?? 'present',
        is_marked: !!att,
        check_in: att?.check_in ?? emp.shift_start,
        check_out: att?.check_out ?? emp.shift_end,
        late_minutes: Number(att?.late_minutes ?? 0),
        overtime_hours: toNum(att?.overtime_hours ?? 0),
        fine_amount: toNum(att?.fine_amount ?? 0),
        notes: att?.notes ?? '',
      };
    });
    res.json(serialize({ date, sheet }));
  } catch (e) { next(e); }
});

function validateAttendanceEntry(body, prefix = '') {
  const errors = {};
  const data = {};
  const empId = Number(body.employee_id);
  if (!body.employee_id || !Number.isInteger(empId)) errors[`${prefix}employee_id`] = ['Please choose an employee.'];
  else data.employee_id = empId;
  if (!body.date) errors[`${prefix}date`] = ['Please choose a correct date.'];
  // SQ8-BUG-01: the old check was format-only, so 2026-02-30 was stored as
  // a phantom attendance row. Strict calendar check (covers POST single and,
  // via this validator, every bulk entry).
  else if (!isCalendarDate(String(body.date))) errors[`${prefix}date`] = ['Please choose a correct date.'];
  else data.date = String(body.date).slice(0, 10);
  if (!ATT_STATUSES.includes(String(body.status))) errors[`${prefix}status`] = ['Please choose Present, Late, Half Day, Absent, Paid Leave or Holiday.'];
  else data.status = String(body.status);
  if (body.check_in !== undefined && body.check_in !== null && body.check_in !== '') data.check_in = String(body.check_in).slice(0, 10);
  if (body.check_out !== undefined && body.check_out !== null && body.check_out !== '') data.check_out = String(body.check_out).slice(0, 10);
  const late = body.late_minutes === undefined || body.late_minutes === null || body.late_minutes === '' ? 0 : Number(body.late_minutes);
  if (!Number.isInteger(late) || late < 0) errors[`${prefix}late_minutes`] = ['Late minutes: write zero or more.'];
  else data.late_minutes = late;
  const ot = body.overtime_hours === undefined || body.overtime_hours === null || body.overtime_hours === '' ? 0 : Number(body.overtime_hours);
  if (Number.isNaN(ot) || ot < 0) errors[`${prefix}overtime_hours`] = ['Extra hours: write zero or more.'];
  else data.overtime_hours = ot;
  const fine = body.fine_amount === undefined || body.fine_amount === null || body.fine_amount === '' ? 0 : Number(body.fine_amount);
  if (Number.isNaN(fine) || fine < 0) errors[`${prefix}fine_amount`] = ['Fine money: write zero or more.'];
  else data.fine_amount = fine;
  if (body.notes !== undefined && body.notes !== null && body.notes !== '') {
    if (String(body.notes).length > 300) errors[`${prefix}notes`] = ['Note is too long. Write a short note.'];
    else data.notes = String(body.notes);
  }
  return { errors, data };
}

async function upsertAttendance(conn, data, userId) {
  const fields = ['employee_id', 'date', 'status', 'check_in', 'check_out', 'late_minutes', 'overtime_hours', 'fine_amount', 'notes', 'recorded_by'];
  const values = [data.employee_id, data.date, data.status, data.check_in ?? null, data.check_out ?? null,
    data.late_minutes ?? 0, data.overtime_hours ?? 0, data.fine_amount ?? 0, data.notes ?? null, userId ?? null];
  await conn.query(
    `INSERT INTO employee_attendances (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})
     ON DUPLICATE KEY UPDATE status = VALUES(status), check_in = VALUES(check_in), check_out = VALUES(check_out),
       late_minutes = VALUES(late_minutes), overtime_hours = VALUES(overtime_hours),
       fine_amount = VALUES(fine_amount), notes = VALUES(notes), recorded_by = VALUES(recorded_by)`,
    values);
  const [rows] = await conn.query(
    'SELECT * FROM employee_attendances WHERE employee_id = ? AND date = ? LIMIT 1', [data.employee_id, data.date]);
  return rows[0];
}

// POST /api/hr/attendance — single save/update
router.post('/hr/attendance', requireManageHr, async (req, res, next) => {
  try {
    const { errors, data } = validateAttendanceEntry(req.body || {});
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await withTx(async (conn) => {
      const [emp] = await conn.query('SELECT id FROM employees WHERE id = ? LIMIT 1', [data.employee_id]);
      if (!emp.length) vfail({ employee_id: ['Please choose a correct employee.'] });
      const att = await upsertAttendance(conn, data, req.user?.id);
      const [e] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1', [data.employee_id]);
      att.employee = e[0] || null;
      return att;
    });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/hr/attendance/bulk — whole daily sheet in one call
router.post('/hr/attendance/bulk', requireManageHr, async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = {};
    if (!body.date) errors.date = ['Please choose a date.'];
    else if (!isCalendarDate(String(body.date))) errors.date = ['Please choose a correct date.'];
    if (!Array.isArray(body.entries) || body.entries.length < 1) errors.entries = ['No attendance to save.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const dateStr = String(body.date).slice(0, 10);
    const entries = [];
    for (let i = 0; i < body.entries.length; i++) {
      const { errors: e2, data } = validateAttendanceEntry({ ...body.entries[i], date: dateStr }, `entries.${i}.`);
      if (Object.keys(e2).length) Object.assign(errors, e2);
      else entries.push(data);
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    await withTx(async (conn) => {
      const ids = [...new Set(entries.map((e) => e.employee_id))];
      const [emps] = await conn.query(`SELECT id FROM employees WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
      const found = new Set(emps.map((e) => Number(e.id)));
      for (const e of entries) {
        if (!found.has(e.employee_id)) vfail({ [`entries.employee_id`]: ['One employee is not correct. Please check attendance list.'] });
      }
      for (const e of entries) await upsertAttendance(conn, e, req.user?.id);
    });
    res.json({ message: `Attendance saved for ${entries.length} employees on ${dateStr}.`, date: dateStr });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/hr/advances
router.get('/hr/advances', requireViewHr, async (req, res, next) => {
  try {
    let sql = 'SELECT * FROM employee_advances';
    const where = [];
    if (!['1', 'true'].includes(String(req.query.include_deleted || '').toLowerCase())) {
      where.push('deleted_at IS NULL');
    }
    const params = [];
    if (req.query.month && String(req.query.month).trim() !== '') {
      const advanceMonth = String(req.query.month).trim();
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(advanceMonth)) {
        return res.status(422).json({ message: 'Please choose a correct month.', errors: { month: ['Please choose a correct month.'] } });
      }
      where.push("substr(date, 1, 7) = ?"); params.push(advanceMonth);
    }
    if (req.query.employee_id) { where.push('employee_id = ?'); params.push(Number(req.query.employee_id)); }
    if (req.query.type && req.query.type !== 'all') { where.push('type = ?'); params.push(req.query.type); }
    // SQ7-BUG-05 sweep: ?search= was silently ignored. Match employee name.
    if (String(req.query.search || '').trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push('EXISTS (SELECT 1 FROM employees e WHERE e.id = employee_advances.employee_id AND e.name LIKE ?)');
      params.push(s);
    }
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY date DESC, id DESC LIMIT 200';
    const [rows] = await pool.query(sql, params);
    const out = await decorateAdvances(pool, rows);
    res.json(serialize(out));
  } catch (e) { next(e); }
});

// POST /api/hr/advances
router.post('/hr/advances', requireManageHr, async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = {};
    const empId = Number(body.employee_id);
    if (!body.employee_id || !Number.isInteger(empId)) errors.employee_id = ['Please choose an employee.'];
    if (!['advance', 'repayment'].includes(String(body.type))) errors.type = ['Please choose: give advance money, or money returned.'];
    const amount = Number(body.amount);
    if (body.amount === undefined || body.amount === null || body.amount === '' || Number.isNaN(amount) || amount < 0.01) {
      errors.amount = ['Please write money amount more than zero.'];
    }
    if (body.payment_method !== undefined && body.payment_method !== null && body.payment_method !== ''
      && !HR_PAYMENT_METHODS.includes(String(body.payment_method))) {
      errors.payment_method = ['Please choose how money is paid: cash drawer, bank, mobile wallet or cheque.'];
    }
    if (body.cheque_status !== undefined && body.cheque_status !== null && body.cheque_status !== ''
      && !['pending', 'cleared', 'bounced'].includes(String(body.cheque_status))) {
      errors.cheque_status = ['Please choose: cheque cleared, or not cleared yet.'];
    }
    // SQ8-BUG-01 (sibling): `date` was stored verbatim with no validation
    // at all — 2026-02-30 landed in employee_advances (pre-fix probe row
    // ADV-20260230-001). Strict calendar check when a date is supplied.
    if (body.date !== undefined && body.date !== null && body.date !== ''
      && !isCalendarDate(String(body.date))) {
      errors.date = ['Please choose a correct date.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'employee_advances', { reference_number: body.reference_number, description: body.description })) return;
    const dateStr = body.date ? String(body.date).slice(0, 10) : todayStr();
    const result = await withTx(async (conn) => {
      const [empRows] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [empId]);
      if (!empRows.length) vfail({ employee_id: ['Please choose a correct employee.'] });
      const employee = empRows[0];
      const type = String(body.type);
      const amt = r2(amount);
      const currentBalance = r2(toNum(employee.advance_balance));
      if (type === 'repayment' && amt > currentBalance + 0.009) {
        vfail({ amount: [`Employee has only ${currentBalance} still to return. Money returned (${amt}) cannot be more than that.`] });
      }
      // Resolve the treasury account strictly by method BEFORE writing:
      // cash forces canonical Cash in Hand (stale bank id ignored),
      // wallet normalizes to mobile_wallet, non-cash needs a matching
      // active account or the default matching one — never cash.
      const { source: paymentSource, method: paymentMethod, account } =
        await resolveHrSource(conn, body, 'cash');
      const chequeStatus = normalizeChequeStatus(body.cheque_status, paymentMethod);
      const newBalance = type === 'advance' ? r2(currentBalance + amt) : r2(Math.max(0, currentBalance - amt));
      const advanceNumber = await generateAdvanceNumber(conn, dateStr);
      const [ins] = await conn.query(
        `INSERT INTO employee_advances (advance_number, employee_id, type, amount, balance_after, date,
           payment_method, account_id, reference_number, description, created_by, payment_source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [advanceNumber, empId, type, amt, newBalance, dateStr, paymentMethod,
         account.id,
         body.reference_number ?? null,
         body.description ?? (type === 'advance' ? `Advance money given to ${employee.name}` : `Money returned by ${employee.name}`),
         req.user?.id ?? null, paymentSource]);
      await conn.query('UPDATE employees SET advance_balance = ? WHERE id = ?', [newBalance, empId]);
      // Treasury posting: an advance pays money OUT, a repayment brings
      // it IN. A cheque moves nothing until cleared. Physical cash may
      // go negative (no counter snag); non-cash keeps the guard, so an
      // over-balance bank advance 422s and rolls the whole row back.
      await postAdvanceMovement(conn, {
        type, amount: amt, method: paymentMethod, chequeStatus, account,
        advanceId: ins.insertId, advanceNumber, employeeName: employee.name,
        userId: req.user?.id ?? null,
      });
      const [rows] = await conn.query('SELECT * FROM employee_advances WHERE id = ? LIMIT 1', [ins.insertId]);
      const adv = rows[0];
      adv.employee = { ...employee, advance_balance: newBalance };
      adv.account = await loadAdvanceAccount(conn, account.id);
      adv.cheque_status = paymentMethod === 'cheque' ? (chequeStatus || 'pending') : null;
      adv.is_reversed = false;
      adv.payment_source = paymentSource;
      return adv;
    });
    res.status(201).json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return validationError(res, e.errors || { account_id: [e.message] });
    next(e);
  }
});


// PUT /api/hr/advances/:id — edit a disbursement/repayment (amount,
// date, employee, payment source/account, description). The old treasury
// movement is reversed and the new one posted in the same transaction,
// so Cash Drawer / Cash in Hand / Bank / Wallet and the employee advance
// balance always move by exactly the difference. Blocked when the edit
// would drive the outstanding balance negative or below advances already
// scheduled for recovery in an unpaid payroll.
router.put('/hr/advances/:id', requireManageHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const amount = Number(body.amount);
    if (body.amount === undefined || body.amount === null || body.amount === '' || Number.isNaN(amount) || amount < 0.01) {
      return validationError(res, { amount: ['The amount must be at least 0.01.'] });
    }
    if (body.date && !isCalendarDate(String(body.date))) {
      return validationError(res, { date: ['The date is not a valid date.'] });
    }
    if (body.payment_source && !HR_PAYMENT_SOURCES.includes(String(body.payment_source).toLowerCase())) {
      return validationError(res, { payment_source: ['Please select where the money comes from: Cash Drawer, Cash in Hand, Bank, Mobile Wallet or Cheque.'] });
    }
    if (await checkStringLengths(res, 'employee_advances', { reference_number: body.reference_number, description: body.description })) return;
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM employee_advances WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const original = rows[0];
      if (!['advance', 'repayment'].includes(original.type)) {
        vfail({ type: [`A ${original.type} entry cannot be edited.`] });
      }
      if (original.deleted_at) vfail({ advance: ['This entry was deleted and cannot be edited.'] });
      const [[existingReversal]] = await conn.query(
        'SELECT id FROM employee_advances WHERE reference_number = ? LIMIT 1',
        [`REVERSAL:${original.advance_number}`]);
      if (existingReversal) vfail({ advance: [`${original.advance_number} is already deleted/cancelled. It cannot be changed.`] });

      const newEmpId = body.employee_id ? Number(body.employee_id) : Number(original.employee_id);
      const amt = r2(amount);
      const dateStr = body.date ? String(body.date).slice(0, 10) : String(original.date).slice(0, 10);
      const { source: paymentSource, method: paymentMethod, account } =
        await resolveHrSource(conn, body, original.payment_method);
      const chequeStatus = normalizeChequeStatus(
        body.cheque_status !== undefined ? body.cheque_status
          : (paymentMethod === 'cheque' && normalizePaymentMethod(original.payment_method) === 'cheque'
            ? ((await advancePostedMovementTx(conn, original.id)).length ? 'cleared' : 'pending')
            : undefined),
        paymentMethod);

      // Simulate employee balances before touching money.
      const empIds = [...new Set([Number(original.employee_id), newEmpId])];
      const employees = new Map();
      for (const eid of empIds) {
        const [er] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [eid]);
        if (!er.length) vfail({ employee_id: ['Please choose a correct employee.'] });
        employees.set(eid, er[0]);
      }
      const oldEffect = original.type === 'advance' ? r2(toNum(original.amount)) : -r2(toNum(original.amount));
      const newEffect = original.type === 'advance' ? amt : -amt;
      const offsets = new Map();
      for (const eid of empIds) {
        const { offset } = await advanceLedgerOffset(conn, eid, employees.get(eid).advance_balance);
        offsets.set(eid, offset);
        let simulated = r2(toNum(employees.get(eid).advance_balance));
        if (eid === Number(original.employee_id)) simulated = r2(simulated - oldEffect);
        if (eid === newEmpId) simulated = r2(simulated + newEffect);
        if (simulated < -0.009) {
          vfail({ amount: [`This change is not possible. ${employees.get(eid).name} has already returned this money, or it was taken back from salary.`] });
        }
        const scheduled = await scheduledAdvanceDeductions(conn, eid);
        if (simulated + 0.009 < scheduled) {
          vfail({ amount: [`${employees.get(eid).name} has ${scheduled} advance money already cut in a salary list that is not paid yet. Make that salary list again first, then change this entry.`] });
        }
      }

      // Reverse old money, update the row, post new money — one tx, so an
      // insufficient bank/wallet balance rolls everything back untouched.
      await reverseAdvancePosted(conn, original, original.id, req.user?.id,
        `Edit reversal of ${original.type}`);
      await conn.query(
        `UPDATE employee_advances SET employee_id = ?, amount = ?, date = ?,
           payment_method = ?, account_id = ?, payment_source = ?,
           reference_number = ?, description = ? WHERE id = ?`,
        [newEmpId, amt, dateStr, paymentMethod, account.id, paymentSource,
         body.reference_number !== undefined ? (body.reference_number || null) : original.reference_number,
         body.description !== undefined ? (body.description || null) : original.description,
         id]);
      await postAdvanceMovement(conn, {
        type: original.type, amount: amt, method: paymentMethod, chequeStatus, account,
        advanceId: id, advanceNumber: original.advance_number,
        employeeName: employees.get(newEmpId).name, userId: req.user?.id ?? null,
      });
      for (const eid of empIds) await recomputeAdvanceLedger(conn, eid, offsets.get(eid));
      const [[fresh]] = await conn.query('SELECT * FROM employee_advances WHERE id = ? LIMIT 1', [id]);
      return decorateAdvance(conn, fresh);
    });
    if (!result) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return validationError(res, e.errors || { amount: [e.message] });
    next(e);
  }
});

// DELETE /api/hr/advances/:id — delete a mistaken disbursement/repayment:
// reverses the treasury movement and the employee balance exactly, keeps
// the row soft-deleted plus a reversal audit row. Blocked when the money
// was already repaid/recovered (balance would go negative).
router.delete('/hr/advances/:id', requireManageHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM employee_advances WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const original = rows[0];
      if (!['advance', 'repayment'].includes(original.type)) {
        vfail({ type: [`A ${original.type} entry cannot be deleted.`] });
      }
      if (original.deleted_at) vfail({ advance: [`${original.advance_number} was already deleted.`] });
      const [[existingReversal]] = await conn.query(
        'SELECT id FROM employee_advances WHERE reference_number = ? LIMIT 1',
        [`REVERSAL:${original.advance_number}`]);
      if (existingReversal) vfail({ advance: [`${original.advance_number} is already deleted/cancelled.`] });
      const [empRows] = await conn.query(
        'SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [original.employee_id]);
      if (!empRows.length) vfail({ employee_id: ['Please choose a correct employee.'] });
      const employee = empRows[0];
      const amt = r2(toNum(original.amount));
      const effect = original.type === 'advance' ? amt : -amt;
      const simulated = r2(toNum(employee.advance_balance) - effect);
      if (simulated < -0.009) {
        vfail({ amount: [`Cannot delete ${original.advance_number}. ${employee.name} has already returned this money, or it was taken back from salary.`] });
      }
      const scheduled = await scheduledAdvanceDeductions(conn, employee.id);
      if (simulated + 0.009 < scheduled) {
        vfail({ amount: [`${employee.name} has ${scheduled} advance money already cut in a salary list that is not paid yet. Make that salary list again first, then delete this entry.`] });
      }
      const { offset } = await advanceLedgerOffset(conn, employee.id, employee.advance_balance);
      const dateStr = todayStr();
      const advanceNumber = await generateAdvanceNumber(conn, dateStr);
      const [ins] = await conn.query(
        `INSERT INTO employee_advances (advance_number, employee_id, type, amount, balance_after, date,
           payment_method, account_id, payroll_item_id, reference_number, description, created_by, payment_source)
         VALUES (?, ?, 'reversal', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        [advanceNumber, original.employee_id, amt, simulated, dateStr,
         normalizePaymentMethod(original.payment_method), original.account_id || null,
         `REVERSAL:${original.advance_number}`,
         `Deleted ${original.type} ${original.advance_number} (${employee.name}) — money and balance reversed`,
         req.user?.id ?? null, original.payment_source || null]);
      await reverseAdvancePosted(conn, original, ins.insertId, req.user?.id,
        `Deletion reversal of ${original.type}`);
      await conn.query(
        'UPDATE employee_advances SET deleted_at = NOW(), deleted_by = ? WHERE id = ?',
        [req.user?.id ?? null, id]);
      await recomputeAdvanceLedger(conn, employee.id, offset);
      const [[fresh]] = await conn.query('SELECT * FROM employee_advances WHERE id = ? LIMIT 1', [id]);
      const out = await decorateAdvance(conn, fresh);
      out.deleted = true;
      out.reversal_number = advanceNumber;
      return out;
    });
    if (!result) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return validationError(res, e.errors || { advance: [e.message] });
    next(e);
  }
});

// POST /api/hr/advances/:id/reverse — undo a mistaken advance/repayment:
// posts an audited reversal row (type 'reversal', reference
// REVERSAL:<advance_number> so it can never run twice), restores the
// employee advance balance and reverses whatever treasury movement
// actually posted (pending cheque / legacy unposted rows move nothing).
router.post('/hr/advances/:id/reverse', requireManageHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM employee_advances WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const original = rows[0];
      if (!['advance', 'repayment'].includes(original.type)) {
        vfail({ type: ['This entry cannot be cancelled from here.'] });
      }
      const [[existingReversal]] = await conn.query(
        'SELECT id FROM employee_advances WHERE reference_number = ? LIMIT 1',
        [`REVERSAL:${original.advance_number}`]);
      if (existingReversal) {
        vfail({ advance: [`${original.advance_number} is already cancelled.`] });
      }
      const [empRows] = await conn.query(
        'SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [original.employee_id]);
      if (!empRows.length) vfail({ employee_id: ['Please choose a correct employee.'] });
      const employee = empRows[0];
      const amt = r2(toNum(original.amount));
      const currentBalance = r2(toNum(employee.advance_balance));
      // Reversing an advance removes it from the outstanding balance —
      // refuse if repayments have already consumed it (balance would go
      // negative); reversing a repayment restores the balance.
      let newBalance;
      if (original.type === 'advance') {
        if (amt > currentBalance + 0.009) {
          vfail({ amount: [`Cannot cancel ${original.advance_number}. Employee has already returned this money, or it was taken back from salary.`] });
        }
        newBalance = r2(currentBalance - amt);
      } else {
        newBalance = r2(currentBalance + amt);
      }
      const dateStr = todayStr();
      const advanceNumber = await generateAdvanceNumber(conn, dateStr);
      const [ins] = await conn.query(
        `INSERT INTO employee_advances (advance_number, employee_id, type, amount, balance_after, date,
           payment_method, account_id, payroll_item_id, reference_number, description, created_by)
         VALUES (?, ?, 'reversal', ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        [advanceNumber, original.employee_id, amt, newBalance, dateStr,
         normalizePaymentMethod(original.payment_method), original.account_id || null,
         `REVERSAL:${original.advance_number}`,
         `Reversal of ${original.type} ${original.advance_number} (${employee.name})`,
         req.user?.id ?? null]);
      await conn.query('UPDATE employees SET advance_balance = ? WHERE id = ?', [newBalance, employee.id]);
      const posted = await advancePostedMovementTx(conn, original.id);
      for (const move of posted) {
        const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [move.account_id]);
        if (!acc) continue;
        if (move.netOut > 0) {
          await deposit(conn, acc, move.netOut, 'employee_advance', ins.insertId,
            `Reversal of advance ${original.advance_number} from ${employee.name}`, req.user?.id ?? null);
        } else if (move.netOut < 0) {
          await withdraw(conn, acc, Math.abs(move.netOut), 'employee_advance', ins.insertId,
            `Reversal of repayment ${original.advance_number} to ${employee.name}`, req.user?.id ?? null,
            { allowNegative: acc.type === 'cash' });
        }
      }
      const [fresh] = await conn.query('SELECT * FROM employee_advances WHERE id = ? LIMIT 1', [ins.insertId]);
      const reversal = fresh[0];
      reversal.employee = { ...employee, advance_balance: newBalance };
      reversal.account = await loadAdvanceAccount(conn, reversal.account_id);
      reversal.cheque_status = null;
      reversal.reversed_advance_id = original.id;
      reversal.reversed_advance_number = original.advance_number;
      return reversal;
    });
    if (!result) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    res.status(201).json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return validationError(res, e.errors || { advance: [e.message] });
    next(e);
  }
});

// POST /api/hr/advances/:id/cheque-status — clear a cheque advance /
// repayment (posts the treasury movement on its recorded bank account)
// or bounce it back to unposted.
router.post('/hr/advances/:id/cheque-status', requireManageHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const target = String((req.body || {}).cheque_status || (req.body || {}).status || '').trim().toLowerCase();
    if (!['pending', 'cleared', 'bounced'].includes(target)) {
      return validationError(res, { cheque_status: ['Please choose: cheque cleared, or not cleared yet.'] });
    }
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM employee_advances WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const adv = rows[0];
      if (normalizePaymentMethod(adv.payment_method) !== 'cheque'
        || !['advance', 'repayment'].includes(adv.type)) {
        vfail({ cheque_status: ['This entry was not paid by cheque.'] });
      }
      const [[reversal]] = await conn.query(
        'SELECT id FROM employee_advances WHERE reference_number = ? LIMIT 1',
        [`REVERSAL:${adv.advance_number}`]);
      if (reversal) vfail({ cheque_status: ['This entry is cancelled. Cheque cannot be changed now.'] });
      const posted = await advancePostedMovementTx(conn, adv.id);
      const amt = r2(toNum(adv.amount));
      const [empRows] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1', [adv.employee_id]);
      const employee = empRows[0] || {};
      if (target === 'cleared' && !posted.length) {
        const account = await resolveMethodAccount(
          conn, (req.body || {}).account_id || adv.account_id || null, 'cheque');
        if (Number(account.id) !== Number(adv.account_id)) {
          await conn.query('UPDATE employee_advances SET account_id = ? WHERE id = ?', [account.id, adv.id]);
          adv.account_id = account.id;
        }
        if (adv.type === 'advance') {
          await withdraw(conn, account, amt, 'employee_advance', adv.id,
            `Cheque advance ${adv.advance_number} cleared to ${employee.name || ''}`.trim(), req.user?.id ?? null);
        } else {
          await deposit(conn, account, amt, 'employee_advance', adv.id,
            `Cheque repayment ${adv.advance_number} cleared from ${employee.name || ''}`.trim(), req.user?.id ?? null);
        }
      } else if (target !== 'cleared' && posted.length) {
        for (const move of posted) {
          const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [move.account_id]);
          if (!acc) continue;
          if (move.netOut > 0) {
            await deposit(conn, acc, move.netOut, 'employee_advance', adv.id,
              `Cheque ${target}: reversal of advance ${adv.advance_number}`, req.user?.id ?? null);
          } else if (move.netOut < 0) {
            await withdraw(conn, acc, Math.abs(move.netOut), 'employee_advance', adv.id,
              `Cheque ${target}: reversal of repayment ${adv.advance_number}`, req.user?.id ?? null);
          }
        }
      }
      const [fresh] = await conn.query('SELECT * FROM employee_advances WHERE id = ? LIMIT 1', [adv.id]);
      const out = fresh[0];
      out.employee = employee.id ? employee : null;
      out.account = await loadAdvanceAccount(conn, out.account_id);
      out.cheque_status = advanceChequeStatus(out, await advancePostedMovementTx(conn, out.id));
      out.is_reversed = false;
      return out;
    });
    if (!result) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return validationError(res, e.errors || { cheque_status: [e.message] });
    next(e);
  }
});

// GET /api/hr/commissions
router.get('/hr/commissions', requireViewHr, async (req, res, next) => {
  try {
    // SQ8-BUG-01 (sibling): from/to were sliced and passed straight into
    // BETWEEN queries with no validation — 2026-02-30 silently queried an
    // empty range. Present-but-invalid -> 422, same as the report endpoints.
    for (const [key, val] of [['from', req.query.from], ['to', req.query.to]]) {
      if (val !== undefined && String(val).trim() !== '' && !isCalendarDate(String(val).trim())) {
        return res.status(422).json({ message: 'Please choose a correct date.', errors: { [key]: ['Please choose a correct date.'] } });
      }
    }
    const today = todayStr();
    const from = req.query.from ? String(req.query.from).slice(0, 10)
      : `${today.slice(0, 7)}-01`;
    const to = req.query.to ? String(req.query.to).slice(0, 10)
      : (() => {
        const y = Number(today.slice(0, 4));
        const m = Number(today.slice(5, 7));
        const lastDay = new Date(y, m, 0).getDate();
        return `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
      })();
    const report = await getCommissionsReport(pool, from, to);
    res.json(serialize(report));
  } catch (e) { next(e); }
});

// GET /api/hr/payroll-runs
router.get('/hr/payroll-runs', requireViewHr, async (req, res, next) => {
  try {
    const [runs] = await pool.query('SELECT * FROM payroll_runs ORDER BY period_month DESC');
    // Perf Batch 4 (audit M6): ?summary=1 returns run summaries only
    // (items: [] plus items_count) instead of every run's every item
    // with a full employee row each — 1.71MB at 24 runs x 50 staff,
    // growing monthly forever. Items load on demand from
    // GET /hr/payroll-runs/:id. Without the param the response is
    // byte-identical to before (shape compat for other consumers).
    if (req.query.summary === '1' || req.query.summary === 'true') {
      const runIds = runs.map((r) => Number(r.id));
      const countByRun = new Map();
      if (runIds.length) {
        const [counts] = await pool.query(
          `SELECT payroll_run_id, COUNT(*) AS c FROM payroll_items
           WHERE payroll_run_id IN (${runIds.map(() => '?').join(',')})
           GROUP BY payroll_run_id`, runIds);
        for (const c of counts) countByRun.set(Number(c.payroll_run_id), Number(c.c));
      }
      const genIds = [...new Set(runs.map((r) => r.generated_by).filter(Boolean).map(Number))];
      const genById = new Map();
      if (genIds.length) {
        const [users] = await pool.query(
          `SELECT id, name FROM users WHERE id IN (${genIds.map(() => '?').join(',')})`, genIds);
        for (const u of users) genById.set(Number(u.id), u);
      }
      const out = runs.map((run) => ({
        ...run,
        items: [],
        items_count: countByRun.get(Number(run.id)) || 0,
        generated_by_user: run.generated_by ? (genById.get(Number(run.generated_by)) || null) : null,
      }));
      return res.json(serialize(out));
    }
    const out = await loadRunsWithItems(pool, runs);
    res.json(serialize(out));
  } catch (e) { next(e); }
});

// GET /api/hr/payroll-runs/:id — one run with items (on demand).
router.get('/hr/payroll-runs/:id', requireViewHr, async (req, res, next) => {
  try {
    const run = await loadRunWithItems(pool, Number(req.params.id));
    if (!run) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(run));
  } catch (e) { next(e); }
});

// POST /api/hr/payroll-runs/generate
router.post('/hr/payroll-runs/generate', requireManageHr, async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = {};
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(body.period_month || ''))) {
      errors.period_month = ['Please choose a correct salary month.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    const periodMonth = String(body.period_month);
    const [y, m] = periodMonth.split('-').map(Number);
    const startDate = `${periodMonth}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    const endDate = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    const autoDeductAdvances = body.auto_deduct_advances === undefined ? true : !!body.auto_deduct_advances;
    const result = await withTx(async (conn) => {
      let [[run]] = await conn.query('SELECT * FROM payroll_runs WHERE period_month = ? LIMIT 1 FOR UPDATE', [periodMonth]);
      if (!run) {
        const [ins] = await conn.query(
          `INSERT INTO payroll_runs (run_number, period_month, start_date, end_date, status, notes, generated_by)
           VALUES (?, ?, ?, ?, 'draft', ?, ?)`,
          ['PAY-' + periodMonth, periodMonth, startDate, endDate,
           body.notes ?? `Monthly payroll & sales commissions for ${periodMonth}`, req.user?.id ?? null]);
        [[run]] = await conn.query('SELECT * FROM payroll_runs WHERE id = ? LIMIT 1', [ins.insertId]);
      } else if (body.notes) {
        await conn.query('UPDATE payroll_runs SET notes = ? WHERE id = ?', [body.notes, run.id]);
      }
      const [employees] = await conn.query(
        "SELECT * FROM employees WHERE status IN ('active', 'on_leave') ORDER BY id");
      for (const employee of employees) {
        const [exRows] = await conn.query(
          'SELECT * FROM payroll_items WHERE payroll_run_id = ? AND employee_id = ? LIMIT 1',
          [run.id, employee.id]);
        const existingItem = exRows[0] || null;
        if (existingItem && existingItem.payment_status === 'paid') continue; // never overwrite a paid payslip
        const [atts] = await conn.query(
          'SELECT * FROM employee_attendances WHERE employee_id = ? AND date BETWEEN ? AND ?',
          [employee.id, startDate, endDate]);
        const countStatus = (s) => atts.filter((a) => a.status === s).length;
        const presentDays = countStatus('present');
        const lateDays = countStatus('late');
        const absentDays = countStatus('absent');
        const halfDays = countStatus('half_day');
        const leaveDays = atts.filter((a) => ['paid_leave', 'holiday'].includes(a.status)).length;
        const overtimeHours = r2(atts.reduce((s, a) => s + toNum(a.overtime_hours), 0));
        const totalFines = r2(atts.reduce((s, a) => s + toNum(a.fine_amount), 0));
        const workingDays = Math.max(1, Number(employee.working_days_per_month || 26));
        const basicSalary = r2(toNum(employee.basic_salary));
        const allowances = r2(toNum(employee.default_allowances));
        const dailyRate = workingDays > 0 ? basicSalary / workingDays : 0;
        const absenceDeduction = r2(absentDays * dailyRate + halfDays * dailyRate * 0.5);
        const lateOrFineDeduction = r2(totalFines);
        const overtimePay = r2(overtimeHours * toNum(employee.hourly_overtime_rate));
        const comm = await calculateEmployeeCommission(conn, employee, startDate, endDate);
        const otherBonus = existingItem ? r2(toNum(existingItem.other_bonus)) : 0;
        const otherDeduction = existingItem ? r2(toNum(existingItem.other_deduction)) : 0;
        const grossEarnings = r2(basicSalary + allowances + overtimePay + comm.commission_earned + comm.target_bonus + otherBonus);
        const preAdvanceNet = Math.max(0, grossEarnings - (absenceDeduction + lateOrFineDeduction + otherDeduction));
        const [[sched]] = await conn.query(
          `SELECT COALESCE(SUM(advance_deduction), 0) AS s FROM payroll_items
           WHERE employee_id = ? AND payroll_run_id != ? AND payment_status != 'paid'`,
          [employee.id, run.id]);
        const availableAdvanceBalance = Math.max(0, toNum(employee.advance_balance) - toNum(sched.s));
        const advanceDeduction = autoDeductAdvances ? r2(Math.min(availableAdvanceBalance, preAdvanceNet)) : 0;
        const totalDeductions = r2(absenceDeduction + lateOrFineDeduction + advanceDeduction + otherDeduction);
        const netPayable = r2(Math.max(0, grossEarnings - totalDeductions));
        const payload = {
          working_days: workingDays,
          present_days: presentDays + lateDays,
          absent_days: absentDays,
          late_days: lateDays,
          half_days: halfDays,
          leave_days: leaveDays,
          overtime_hours: overtimeHours,
          basic_salary: basicSalary,
          allowances,
          overtime_pay: overtimePay,
          sales_invoices_count: comm.invoices_count,
          sales_volume: r2(comm.net_sales),
          sales_gross_profit: r2(comm.gross_profit),
          sales_commission: r2(comm.commission_earned),
          target_bonus: r2(comm.target_bonus),
          other_bonus: otherBonus,
          gross_earnings: grossEarnings,
          absence_deduction: absenceDeduction,
          late_or_fine_deduction: lateOrFineDeduction,
          advance_deduction: advanceDeduction,
          other_deduction: otherDeduction,
          total_deductions: totalDeductions,
          net_payable: netPayable,
          payment_method: normalizePaymentMethod(existingItem?.payment_method || employee.payment_method || 'cash'),
        };
        if (existingItem) {
          const sets = Object.keys(payload).map((f) => `${f} = ?`).join(', ');
          await conn.query(`UPDATE payroll_items SET ${sets} WHERE id = ?`,
            [...Object.values(payload), existingItem.id]);
        } else {
          const fields = ['payroll_run_id', 'employee_id', ...Object.keys(payload), 'payment_status'];
          const values = [run.id, employee.id, ...Object.values(payload), 'unpaid'];
          await conn.query(
            `INSERT INTO payroll_items (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`, values);
        }
      }
      return recalculateRunTotals(conn, run.id);
    });
    res.status(201).json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/hr/payroll-items/:id
router.put('/hr/payroll-items/:id', requireManageHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const errors = {};
    const allowed = ['basic_salary', 'allowances', 'overtime_pay', 'sales_commission', 'target_bonus',
      'other_bonus', 'absence_deduction', 'late_or_fine_deduction', 'advance_deduction', 'other_deduction'];
    const data = {};
    for (const f of allowed) {
      if (body[f] === undefined || body[f] === null || body[f] === '') continue;
      const n = Number(body[f]);
      if (Number.isNaN(n) || n < 0) errors[f] = ['Please write zero or more money.'];
      else data[f] = r2(n);
    }
    if (body.notes !== undefined && body.notes !== null) {
      if (String(body.notes).length > 400) errors.notes = ['Note is too long. Write a short note.'];
      else data.notes = String(body.notes);
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM payroll_items WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const item = rows[0];
      if (item.payment_status === 'paid') {
        vfail({ payment_status: ['Salary is already paid. It cannot be changed now.'] });
      }
      const [[emp]] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1', [item.employee_id]);
      const get = (f) => (data[f] !== undefined ? data[f] : r2(toNum(item[f])));
      const basicSalary = get('basic_salary');
      const allowances = get('allowances');
      const overtimePay = get('overtime_pay');
      const salesCommission = get('sales_commission');
      const targetBonus = get('target_bonus');
      const otherBonus = get('other_bonus');
      const absenceDeduction = get('absence_deduction');
      const lateOrFineDeduction = get('late_or_fine_deduction');
      const advanceDeduction = get('advance_deduction');
      const otherDeduction = get('other_deduction');
      if (advanceDeduction > toNum(emp?.advance_balance) + 0.009) {
        vfail({ advance_deduction: [`Advance taken back from salary (${advanceDeduction}) cannot be more than still to return (${emp?.advance_balance}).`] });
      }
      const grossEarnings = r2(basicSalary + allowances + overtimePay + salesCommission + targetBonus + otherBonus);
      const totalDeductions = r2(absenceDeduction + lateOrFineDeduction + advanceDeduction + otherDeduction);
      const netPayable = r2(Math.max(0, grossEarnings - totalDeductions));
      await conn.query(
        `UPDATE payroll_items SET basic_salary = ?, allowances = ?, overtime_pay = ?, sales_commission = ?,
           target_bonus = ?, other_bonus = ?, gross_earnings = ?, absence_deduction = ?,
           late_or_fine_deduction = ?, advance_deduction = ?, other_deduction = ?,
           total_deductions = ?, net_payable = ?, notes = ? WHERE id = ?`,
        [basicSalary, allowances, overtimePay, salesCommission, targetBonus, otherBonus, grossEarnings,
         absenceDeduction, lateOrFineDeduction, advanceDeduction, otherDeduction,
         totalDeductions, netPayable, data.notes !== undefined ? data.notes : item.notes, id]);
      await recalculateRunTotals(conn, item.payroll_run_id);
      const [fresh] = await conn.query('SELECT * FROM payroll_items WHERE id = ? LIMIT 1', [id]);
      const out = fresh[0];
      out.employee = emp || null;
      const [runRows] = await conn.query('SELECT * FROM payroll_runs WHERE id = ? LIMIT 1', [item.payroll_run_id]);
      out.payroll_run = runRows[0] || null;
      return out;
    });
    if (!result) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// Pay one payslip inside an existing transaction. Shared by single-pay
// and pay-all so both resolve/store the treasury account identically:
// cash forces canonical Cash in Hand (a preselected bank id is ignored),
// wallet normalizes to mobile_wallet, non-cash uses the explicit
// matching active account or the default matching one — never cash.
// A cheque salary records its bank account on the expense but withdraws
// only once cleared (POST /expenses/:id/cheque-status).
async function payPayrollItemTx(conn, itemId, body, userId) {
  const [rows] = await conn.query(
    'SELECT * FROM payroll_items WHERE id = ? LIMIT 1 FOR UPDATE', [itemId]);
  if (!rows.length) return null;
  const item = rows[0];
  if (item.payment_status === 'paid') {
    vfail({ payment_status: ['Salary is already paid. It cannot be paid again.'] });
  }
  const [empRows] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [item.employee_id]);
  const employee = empRows[0];
  const [[run]] = await conn.query('SELECT * FROM payroll_runs WHERE id = ? LIMIT 1', [item.payroll_run_id]);
  const resolvedSource = body.payment_source
    ? await resolveHrSource(conn, body, item.payment_method || employee?.payment_method || 'cash')
    : null;
  const paymentMethod = resolvedSource ? resolvedSource.method : normalizePaymentMethod(
    body.payment_method || item.payment_method || employee?.payment_method || 'cash');
  const paymentDate = body.date ? String(body.date).slice(0, 10) : todayStr();
  const netSalary = r2(item.net_payable);
  // Resolve first: a method/account mismatch (or no matching account)
  // 422s before the advance deduction or any row is touched.
  const account = netSalary > 0
    ? (resolvedSource ? resolvedSource.account
      : await resolveMethodAccount(conn, body.account_id ? Number(body.account_id) : null, paymentMethod))
    : null;
  // 1. Recover advance deduction from the employee's balance.
  const advDeduct = r2(toNum(item.advance_deduction));
  if (advDeduct > 0 && employee) {
    const currentAdv = r2(toNum(employee.advance_balance));
    const actualDeduct = Math.min(advDeduct, currentAdv);
    if (actualDeduct > 0) {
      const newAdvBalance = r2(Math.max(0, currentAdv - actualDeduct));
      const advanceNumber = await generateAdvanceNumber(conn, paymentDate);
      await conn.query(
        `INSERT INTO employee_advances (advance_number, employee_id, type, amount, balance_after, date,
           payment_method, payroll_item_id, reference_number, description, created_by)
         VALUES (?, ?, 'payroll_deduction', ?, ?, ?, 'payroll_deduction', ?, ?, ?, ?)`,
        [advanceNumber, employee.id, actualDeduct, newAdvBalance, paymentDate, item.id,
         run?.run_number ?? null,
         `Payroll advance deduction (${run?.period_month}) for ${employee.name}`,
         userId ?? null]);
      await conn.query('UPDATE employees SET advance_balance = ? WHERE id = ?', [newAdvBalance, employee.id]);
    }
  }
  // 2. Record operating Expense & treasury withdrawal (cash may go
  //    negative; cheque pending withdraws nothing yet).
  let expenseId = null;
  const expenseResult = {};
  if (netSalary > 0) {
    expenseId = await createSystemExpenseTx(conn, {
      categoryName: 'Staff Salaries & Payroll',
      categoryDescription: 'Employee payroll & salary payouts',
      amount: netSalary,
      date: paymentDate,
      paymentMethod,
      accountId: account.id,
      referenceNumber: run?.run_number ?? null,
      payee: employee.name,
      description: `Payroll (${run?.period_month || paymentDate.slice(0, 7)}) — ${employee.name}`,
      userId: userId ?? null,
      withdrawAccount: true,
      chequeStatus: body.cheque_status || null,
      result: expenseResult,
    });
  }
  const resolvedAccountId = expenseResult.accountId ?? (account ? account.id : null);
  // paid_at is the PAYMENT date (same date as the expense/advance),
  // with the current time only when paying today.
  const paidAt = paymentDate === todayStr() ? nowDateTime() : `${paymentDate} 00:00:00`;
  await conn.query(
    `UPDATE payroll_items SET payment_status = 'paid', payment_method = ?, account_id = ?,
       expense_id = ?, paid_at = ? WHERE id = ?`,
    [paymentMethod, resolvedAccountId, expenseId, paidAt, item.id]);
  await recalculateRunTotals(conn, item.payroll_run_id);
  const [fresh] = await conn.query('SELECT * FROM payroll_items WHERE id = ? LIMIT 1', [item.id]);
  const out = fresh[0];
  const [freshEmp] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1', [item.employee_id]);
  out.employee = freshEmp[0] || null;
  const [freshRun] = await conn.query('SELECT * FROM payroll_runs WHERE id = ? LIMIT 1', [item.payroll_run_id]);
  out.payroll_run = freshRun[0] || null;
  out.account = await loadAdvanceAccount(conn, out.account_id);
  if (expenseId) {
    const [freshExp] = await conn.query(
      'SELECT id, expense_number, amount, date, payment_method, account_id FROM expenses WHERE id = ? LIMIT 1',
      [expenseId]);
    out.expense = freshExp[0]
      ? { ...freshExp[0], cheque_status: expenseResult.chequeStatus ?? null }
      : null;
  } else {
    out.expense = null;
  }
  out.cheque_status = expenseResult.chequeStatus ?? null;
  return out;
}

function validatePayBody(body, res) {
  const errors = {};
  if (body.payment_method !== undefined && body.payment_method !== null && body.payment_method !== ''
    && !HR_PAYMENT_METHODS.includes(String(body.payment_method))) {
    errors.payment_method = ['Please choose how money is paid: cash drawer, bank, mobile wallet or cheque.'];
  }
  if (body.cheque_status !== undefined && body.cheque_status !== null && body.cheque_status !== ''
    && !['pending', 'cleared', 'bounced'].includes(String(body.cheque_status))) {
    errors.cheque_status = ['Please choose: cheque cleared, or not cleared yet.'];
  }
  if (body.payment_source !== undefined && body.payment_source !== null && body.payment_source !== ''
    && !HR_PAYMENT_SOURCES.includes(String(body.payment_source).toLowerCase())) {
    errors.payment_source = ['Please choose where money comes from: Cash Drawer, Bank, Mobile Wallet or Cheque.'];
  }
  // SQ8-BUG-01 (sibling): `date` was stored verbatim (advance rows +
  // expense date) with no validation. Strict calendar check, before the
  // item lookup, so an impossible date 422s even for a missing payslip.
  if (body.date !== undefined && body.date !== null && body.date !== ''
    && !isCalendarDate(String(body.date))) {
    errors.date = ['Please choose a correct date.'];
  }
  if (Object.keys(errors).length) { validationError(res, errors); return false; }
  return true;
}

// POST /api/hr/payroll-items/:id/pay
router.post('/hr/payroll-items/:id/pay', requireManageHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    if (!validatePayBody(body, res)) return;
    const result = await withTx((conn) => payPayrollItemTx(conn, id, body, req.user?.id));
    if (!result) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    res.json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return validationError(res, e.errors || { account_id: [e.message] });
    next(e);
  }
});

// POST /api/hr/payroll-runs/:id/pay-all
router.post('/hr/payroll-runs/:id/pay-all', requireManageHr, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    if (!validatePayBody(body, res)) return;
    const [runRows] = await pool.query('SELECT * FROM payroll_runs WHERE id = ? LIMIT 1', [id]);
    if (!runRows.length) return res.status(404).json({ message: 'Not found. Please refresh and try again.' });
    const [items] = await pool.query(
      "SELECT id FROM payroll_items WHERE payroll_run_id = ? AND payment_status != 'paid' ORDER BY id", [id]);
    // Pay one by one in separate transactions, like Laravel's nested
    // payPayrollItem calls. When the body omits method/account, each
    // payslip resolves its own method's default matching account.
    for (const it of items) {
      await withTx(async (conn) => {
        const [rows] = await conn.query(
          'SELECT payment_status FROM payroll_items WHERE id = ? LIMIT 1', [it.id]);
        if (!rows.length || rows[0].payment_status === 'paid') return;
        await payPayrollItemTx(conn, it.id, body, req.user?.id);
      });
    }
    const run = await loadRunWithItems(pool, id);
    res.json(serialize(run));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return validationError(res, e.errors || { account_id: [e.message] });
    next(e);
  }
});

module.exports = router;

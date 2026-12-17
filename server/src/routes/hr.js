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
  if (!canViewHr(req.user)) return res.status(403).json({ message: 'Unauthorized to view HR & Payroll.' });
  next();
};
const requireManageHr = (req, res, next) => {
  if (!canManageHr(req.user)) return res.status(403).json({ message: 'Unauthorized to manage HR & Payroll.' });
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
    if (typeof v !== 'string' && typeof v !== 'number') { errors[f] = [`The ${f} must be a string.`]; return; }
    const s = String(v);
    if (max && s.length > max) { errors[f] = [`The ${f} may not be greater than ${max} characters.`]; return; }
    data[f] = s;
  };
  const num = (f, min, max) => {
    const v = body[f];
    if (v === undefined || v === null || v === '') return;
    const n = Number(v);
    if (Number.isNaN(n)) { errors[f] = [`The ${f} must be a number.`]; return; }
    if (min !== undefined && n < min) { errors[f] = [`The ${f} must be at least ${min}.`]; return; }
    if (max !== undefined && n > max) { errors[f] = [`The ${f} may not be greater than ${max}.`]; return; }
    data[f] = n;
  };
  const int = (f, min, max) => {
    const v = body[f];
    if (v === undefined || v === null || v === '') return;
    const n = Number(v);
    if (!Number.isInteger(n)) { errors[f] = [`The ${f} must be an integer.`]; return; }
    if (min !== undefined && n < min) { errors[f] = [`The ${f} must be at least ${min}.`]; return; }
    if (max !== undefined && n > max) { errors[f] = [`The ${f} may not be greater than ${max}.`]; return; }
    data[f] = n;
  };

  if (isUpdate) {
    if (!body.employee_code) errors.employee_code = ['The employee code field is required.'];
    if (!body.name) errors.name = ['The name field is required.'];
  } else if (!body.name) {
    errors.name = ['The name field is required.'];
  }
  str('employee_code', 40);
  if (body.user_id !== undefined && body.user_id !== null && body.user_id !== '') {
    const n = Number(body.user_id);
    if (!Number.isInteger(n)) errors.user_id = ['The user id must be an integer.'];
    else data.user_id = n;
  }
  str('name', 150);
  str('phone', 50);
  if (body.email !== undefined && body.email !== null && body.email !== '') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email))) errors.email = ['The email must be a valid email address.'];
    else if (String(body.email).length > 150) errors.email = ['The email may not be greater than 150 characters.'];
    else data.email = String(body.email);
  }
  str('cnic', 50);
  str('address', 500);
  str('department', 100);
  str('designation', 100);
  for (const [f, allowed] of Object.entries(EMP_ENUMS)) {
    const v = body[f];
    if (v === undefined || v === null || v === '') continue;
    if (!allowed.includes(String(v))) errors[f] = [`The selected ${f} is invalid.`];
    else data[f] = String(v);
  }
  if (body.joining_date !== undefined && body.joining_date !== null && body.joining_date !== '') {
    // SQ8-BUG-01 (sibling): Date.parse rolls 2026-02-30 over to Mar-02, so
    // the old check accepted impossible joining dates. Strict calendar check.
    if (!isCalendarDate(String(body.joining_date))) {
      errors.joining_date = ['The joining date is not a valid date.'];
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
      [from, to, employee.id, employee.user_id]);
  } else {
    [invRows] = await conn.query(
      `SELECT id, gross_amount, discount_amount, item_discount, tax_amount, total, advance_tax_amount, advance_tax_mode FROM sale_invoices
        WHERE date BETWEEN ? AND ? AND (status IS NULL OR status != 'reversed') AND salesman_id = ?`,
      [from, to, employee.id]);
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
    const [retRows] = await conn.query(
      `SELECT COALESCE(SUM(COALESCE(sr.gross_total, sr.total, 0)), 0) AS gross_ret,
              COALESCE(SUM(GREATEST(0, COALESCE(sr.gross_total, sr.total, 0) - COALESCE(sr.discount_amount, 0))), 0) AS net_ret
       FROM sale_returns sr WHERE sr.sale_invoice_id IN (${placeholders})`, ids);
    const [[retCogsRow]] = await conn.query(
      `SELECT COALESCE(SUM(COALESCE(sri.cost_price_snapshot, p.avg_price, p.unit_purchase_price, 0) * COALESCE(sri.unit_return_quantity, 0)), 0) AS ret_cogs
       FROM sale_return_items sri JOIN sale_returns sr ON sr.id = sri.sale_return_id
       LEFT JOIN products p ON p.id = sri.product_id
       WHERE sr.sale_invoice_id IN (${placeholders})`, ids);
    grossSales = r2(Math.max(0, grossSales - toNum(retRows[0]?.gross_ret)));
    netSales = r2(Math.max(0, netSales - toNum(retRows[0]?.net_ret)));
    cogsTotal = r2(Math.max(0, toNum(cogsRow?.total_cogs) - toNum(retCogsRow?.ret_cogs)));
  }
  const grossProfit = r2(Math.max(0, netSales - cogsTotal));
  const commType = employee.commission_type || 'none';
  const commRate = Math.max(0, toNum(employee.commission_rate));
  let earnedCommission = 0;
  if (commType === 'net_sales_percent' && commRate > 0) earnedCommission = r2(netSales * commRate / 100);
  else if (commType === 'gross_profit_percent' && commRate > 0) earnedCommission = r2(grossProfit * commRate / 100);
  else if (commType === 'fixed_per_invoice' && commRate > 0) earnedCommission = r2(invoicesCount * commRate);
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

async function recalculateRunTotals(conn, runId) {
  const [items] = await conn.query('SELECT * FROM payroll_items WHERE payroll_run_id = ?', [runId]);
  const sum = (f) => r2(items.reduce((s, i) => s + toNum(i[f]), 0));
  const totalBonuses = r2(items.reduce((s, i) => s + toNum(i.target_bonus) + toNum(i.other_bonus), 0));
  const paidItems = items.filter((i) => i.payment_status === 'paid');
  const allPaid = items.length > 0 && paidItems.length === items.length;
  const anyPaid = paidItems.length > 0;
  const status = allPaid ? 'paid' : (anyPaid ? 'partial' : 'draft');
  const [[run]] = await conn.query('SELECT paid_at FROM payroll_runs WHERE id = ? LIMIT 1', [runId]);
  await conn.query(
    `UPDATE payroll_runs SET status = ?, total_basic = ?, total_allowances = ?, total_overtime = ?,
       total_commissions = ?, total_bonuses = ?, total_deductions = ?, total_advance_deductions = ?,
       total_net_payable = ?, total_paid = ?, paid_at = ? WHERE id = ?`,
    [status, sum('basic_salary'), sum('allowances'), sum('overtime_pay'), sum('sales_commission'),
     totalBonuses, sum('total_deductions'), sum('advance_deduction'), sum('net_payable'),
     r2(paidItems.reduce((s, i) => s + toNum(i.net_payable), 0)),
     allPaid ? (run?.paid_at || nowDateTime()) : null, runId]);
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
      return res.status(422).json({ message: 'Invalid month format (expected YYYY-MM).', errors: { month: ['Invalid month format.'] } });
    }
    const month = monthRaw ?? todayStr().slice(0, 7);
    if (req.query.attendance_date !== undefined && String(req.query.attendance_date).trim() !== ''
      && !isCalendarDate(String(req.query.attendance_date).trim())) {
      return res.status(422).json({ message: 'Invalid date format (expected YYYY-MM-DD).', errors: { attendance_date: ['Invalid date format.'] } });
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
    const [runs] = await pool.query('SELECT * FROM payroll_runs WHERE period_month = ? LIMIT 1', [month]);
    const currentRun = runs.length ? await loadRunWithItems(pool, runs[0].id) : null;
    res.json(serialize({
      period_month: month,
      attendance_date: attDate,
      total_employees: employees.length,
      active_employees: employees.filter((e) => e.status === 'active').length,
      on_leave_employees: employees.filter((e) => e.status === 'on_leave').length,
      inactive_employees: employees.filter((e) => e.status === 'inactive').length,
      monthly_fixed_payroll_pool: r2(activeEmployees.reduce((s, e) => s + toNum(e.basic_salary) + toNum(e.default_allowances), 0)),
      total_outstanding_advances: r2(employees.reduce((s, e) => s + toNum(e.advance_balance), 0)),
      monthly_commissions_total: commissionsReport.summary.total_incentives || 0,
      monthly_net_sales_attributed: commissionsReport.summary.total_net_sales || 0,
      today_attendance: { date: attDate, present, late, absent, leave, unmarked },
      current_payroll_run: currentRun,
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
      if (!canLookup) return res.status(403).json({ message: 'Unauthorized to view HR & Payroll.' });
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
        if (!u.length) vfail({ user_id: ['The selected user id is invalid.'] });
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
    if (!existing.length) return res.status(404).json({ message: 'Not found' });
    const data = validateEmployeeBody(req, res, true);
    if (!data) return;
    const result = await withTx(async (conn) => {
      if (data.user_id) {
        const [u] = await conn.query('SELECT id FROM users WHERE id = ? LIMIT 1', [data.user_id]);
        if (!u.length) vfail({ user_id: ['The selected user id is invalid.'] });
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
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const emp = rows[0];
    if (toNum(emp.advance_balance) > 0) {
      return res.status(422).json({
        message: 'The given data was invalid.',
        errors: { employee: ['Cannot delete employee with an outstanding salary advance balance. Recover the advance or mark the employee as Inactive.'] },
      });
    }
    // SQ2-BUG-03: the old guard counted only *paid* payslips, so an employee
    // with a draft payslip hit the payroll_items FK and 500'd. Any payslip
    // (draft or paid) blocks deletion; mark inactive instead.
    const [[items]] = await pool.query(
      'SELECT COUNT(*) AS n FROM payroll_items WHERE employee_id = ?', [id]);
    if (Number(items.n) > 0) {
      return res.status(422).json({
        message: 'The given data was invalid.',
        errors: { employee: ['Cannot delete employee with payslips (including drafts). Mark the employee as Inactive instead.'] },
      });
    }
    await pool.query('DELETE FROM employees WHERE id = ?', [id]);
    res.json({ message: 'Employee deleted successfully.' });
  } catch (e) { next(e); }
});

// GET /api/hr/attendance — daily sheet for ?date=YYYY-MM-DD (default today)
router.get('/hr/attendance', requireViewHr, async (req, res, next) => {
  try {
    const rawDate = req.query.date ? String(req.query.date).trim() : todayStr();
    // SQ8-BUG-01: Date.parse rolls 2026-02-30 over to Mar-02, so the old
    // check accepted impossible dates and echoed them. Strict calendar check.
    if (!isCalendarDate(rawDate)) {
      return res.status(422).json({ message: 'Invalid date format (expected YYYY-MM-DD).', errors: { date: ['Invalid date format.'] } });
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
  if (!body.employee_id || !Number.isInteger(empId)) errors[`${prefix}employee_id`] = ['The employee id field is required.'];
  else data.employee_id = empId;
  if (!body.date) errors[`${prefix}date`] = ['The date field is required.'];
  // SQ8-BUG-01: the old check was format-only, so 2026-02-30 was stored as
  // a phantom attendance row. Strict calendar check (covers POST single and,
  // via this validator, every bulk entry).
  else if (!isCalendarDate(String(body.date))) errors[`${prefix}date`] = ['The date is not a valid date.'];
  else data.date = String(body.date).slice(0, 10);
  if (!ATT_STATUSES.includes(String(body.status))) errors[`${prefix}status`] = ['The selected status is invalid.'];
  else data.status = String(body.status);
  if (body.check_in !== undefined && body.check_in !== null && body.check_in !== '') data.check_in = String(body.check_in).slice(0, 10);
  if (body.check_out !== undefined && body.check_out !== null && body.check_out !== '') data.check_out = String(body.check_out).slice(0, 10);
  const late = body.late_minutes === undefined || body.late_minutes === null || body.late_minutes === '' ? 0 : Number(body.late_minutes);
  if (!Number.isInteger(late) || late < 0) errors[`${prefix}late_minutes`] = ['The late minutes must be an integer greater than or equal to 0.'];
  else data.late_minutes = late;
  const ot = body.overtime_hours === undefined || body.overtime_hours === null || body.overtime_hours === '' ? 0 : Number(body.overtime_hours);
  if (Number.isNaN(ot) || ot < 0) errors[`${prefix}overtime_hours`] = ['The overtime hours must be a number greater than or equal to 0.'];
  else data.overtime_hours = ot;
  const fine = body.fine_amount === undefined || body.fine_amount === null || body.fine_amount === '' ? 0 : Number(body.fine_amount);
  if (Number.isNaN(fine) || fine < 0) errors[`${prefix}fine_amount`] = ['The fine amount must be a number greater than or equal to 0.'];
  else data.fine_amount = fine;
  if (body.notes !== undefined && body.notes !== null && body.notes !== '') {
    if (String(body.notes).length > 300) errors[`${prefix}notes`] = ['The notes may not be greater than 300 characters.'];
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
      if (!emp.length) vfail({ employee_id: ['The selected employee id is invalid.'] });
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
    if (!body.date) errors.date = ['The date field is required.'];
    else if (!isCalendarDate(String(body.date))) errors.date = ['The date is not a valid date.'];
    if (!Array.isArray(body.entries) || body.entries.length < 1) errors.entries = ['The entries field is required.'];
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
        if (!found.has(e.employee_id)) vfail({ [`entries.employee_id`]: [`Employee #${e.employee_id} is invalid.`] });
      }
      for (const e of entries) await upsertAttendance(conn, e, req.user?.id);
    });
    res.json({ message: `Saved attendance for ${entries.length} employees on ${dateStr}.`, date: dateStr });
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
    const params = [];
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
    const empIds = [...new Set(rows.map((r) => Number(r.employee_id)))];
    const empById = new Map();
    if (empIds.length) {
      const [emps] = await pool.query(
        `SELECT id, employee_code, name, department, designation, advance_balance FROM employees WHERE id IN (${empIds.map(() => '?').join(',')})`, empIds);
      for (const e of emps) empById.set(Number(e.id), e);
    }
    const accIds = [...new Set(rows.map((r) => r.account_id).filter(Boolean).map(Number))];
    const accById = new Map();
    if (accIds.length) {
      const [accs] = await pool.query(
        `SELECT id, name, type, current_balance FROM accounts WHERE id IN (${accIds.map(() => '?').join(',')})`, accIds);
      for (const a of accs) accById.set(Number(a.id), a);
    }
    const out = [];
    for (const r of rows) {
      const posted = await advancePostedMovementTx(pool, r.id);
      const [[reversal]] = await pool.query(
        'SELECT id FROM employee_advances WHERE reference_number = ? LIMIT 1',
        [`REVERSAL:${r.advance_number}`]);
      out.push({
        ...r,
        employee: empById.get(Number(r.employee_id)) || null,
        account: r.account_id ? (accById.get(Number(r.account_id)) || null) : null,
        cheque_status: advanceChequeStatus(r, posted),
        is_reversed: !!reversal,
      });
    }
    res.json(serialize(out));
  } catch (e) { next(e); }
});

// POST /api/hr/advances
router.post('/hr/advances', requireManageHr, async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = {};
    const empId = Number(body.employee_id);
    if (!body.employee_id || !Number.isInteger(empId)) errors.employee_id = ['The employee id field is required.'];
    if (!['advance', 'repayment'].includes(String(body.type))) errors.type = ['The selected type is invalid.'];
    const amount = Number(body.amount);
    if (body.amount === undefined || body.amount === null || body.amount === '' || Number.isNaN(amount) || amount < 0.01) {
      errors.amount = ['The amount must be at least 0.01.'];
    }
    if (body.payment_method !== undefined && body.payment_method !== null && body.payment_method !== ''
      && !HR_PAYMENT_METHODS.includes(String(body.payment_method))) {
      errors.payment_method = ['The selected payment method is invalid.'];
    }
    if (body.cheque_status !== undefined && body.cheque_status !== null && body.cheque_status !== ''
      && !['pending', 'cleared', 'bounced'].includes(String(body.cheque_status))) {
      errors.cheque_status = ['The selected cheque status is invalid.'];
    }
    // SQ8-BUG-01 (sibling): `date` was stored verbatim with no validation
    // at all — 2026-02-30 landed in employee_advances (pre-fix probe row
    // ADV-20260230-001). Strict calendar check when a date is supplied.
    if (body.date !== undefined && body.date !== null && body.date !== ''
      && !isCalendarDate(String(body.date))) {
      errors.date = ['The date is not a valid date.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'employee_advances', { reference_number: body.reference_number, description: body.description })) return;
    const dateStr = body.date ? String(body.date).slice(0, 10) : todayStr();
    const result = await withTx(async (conn) => {
      const [empRows] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [empId]);
      if (!empRows.length) vfail({ employee_id: ['The selected employee id is invalid.'] });
      const employee = empRows[0];
      const type = String(body.type);
      const amt = r2(amount);
      const currentBalance = r2(toNum(employee.advance_balance));
      if (type === 'repayment' && amt > currentBalance + 0.009) {
        vfail({ amount: [`Repayment amount (${amt}) cannot exceed employee's outstanding advance balance (${currentBalance}).`] });
      }
      // Resolve the treasury account strictly by method BEFORE writing:
      // cash forces canonical Cash in Hand (stale bank id ignored),
      // wallet normalizes to mobile_wallet, non-cash needs a matching
      // active account or the default matching one — never cash.
      const paymentMethod = normalizePaymentMethod(body.payment_method || 'cash');
      const account = await resolveMethodAccount(
        conn, body.account_id ? Number(body.account_id) : null, paymentMethod);
      const chequeStatus = normalizeChequeStatus(body.cheque_status, paymentMethod);
      const newBalance = type === 'advance' ? r2(currentBalance + amt) : r2(Math.max(0, currentBalance - amt));
      const advanceNumber = await generateAdvanceNumber(conn, dateStr);
      const [ins] = await conn.query(
        `INSERT INTO employee_advances (advance_number, employee_id, type, amount, balance_after, date,
           payment_method, account_id, reference_number, description, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [advanceNumber, empId, type, amt, newBalance, dateStr, paymentMethod,
         account.id,
         body.reference_number ?? null,
         body.description ?? (type === 'advance' ? `Salary advance to ${employee.name}` : `Advance repayment from ${employee.name}`),
         req.user?.id ?? null]);
      await conn.query('UPDATE employees SET advance_balance = ? WHERE id = ?', [newBalance, empId]);
      // Treasury posting: an advance pays money OUT, a repayment brings
      // it IN. A cheque moves nothing until cleared. Physical cash may
      // go negative (no counter snag); non-cash keeps the guard, so an
      // over-balance bank advance 422s and rolls the whole row back.
      if (!(paymentMethod === 'cheque' && chequeStatus !== 'cleared')) {
        if (type === 'advance') {
          await withdraw(conn, account, amt, 'employee_advance', ins.insertId,
            `Salary advance ${advanceNumber} to ${employee.name}`, req.user?.id ?? null,
            { allowNegative: account.type === 'cash' });
        } else {
          await deposit(conn, account, amt, 'employee_advance', ins.insertId,
            `Advance repayment ${advanceNumber} from ${employee.name}`, req.user?.id ?? null);
        }
      }
      const [rows] = await conn.query('SELECT * FROM employee_advances WHERE id = ? LIMIT 1', [ins.insertId]);
      const adv = rows[0];
      adv.employee = { ...employee, advance_balance: newBalance };
      adv.account = await loadAdvanceAccount(conn, account.id);
      adv.cheque_status = paymentMethod === 'cheque' ? (chequeStatus || 'pending') : null;
      adv.is_reversed = false;
      return adv;
    });
    res.status(201).json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return validationError(res, e.errors || { account_id: [e.message] });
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
        vfail({ type: [`A ${original.type} entry cannot be reversed from here.`] });
      }
      const [[existingReversal]] = await conn.query(
        'SELECT id FROM employee_advances WHERE reference_number = ? LIMIT 1',
        [`REVERSAL:${original.advance_number}`]);
      if (existingReversal) {
        vfail({ advance: [`Advance ${original.advance_number} has already been reversed.`] });
      }
      const [empRows] = await conn.query(
        'SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [original.employee_id]);
      if (!empRows.length) vfail({ employee_id: ['The selected employee id is invalid.'] });
      const employee = empRows[0];
      const amt = r2(toNum(original.amount));
      const currentBalance = r2(toNum(employee.advance_balance));
      // Reversing an advance removes it from the outstanding balance —
      // refuse if repayments have already consumed it (balance would go
      // negative); reversing a repayment restores the balance.
      let newBalance;
      if (original.type === 'advance') {
        if (amt > currentBalance + 0.009) {
          vfail({ amount: [`Cannot reverse advance ${original.advance_number}: outstanding balance (${currentBalance}) is less than the advance (${amt}).`] });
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
    if (!result) return res.status(404).json({ message: 'Not found' });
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
      return validationError(res, { cheque_status: ['The selected cheque status is invalid.'] });
    }
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM employee_advances WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const adv = rows[0];
      if (normalizePaymentMethod(adv.payment_method) !== 'cheque'
        || !['advance', 'repayment'].includes(adv.type)) {
        vfail({ cheque_status: ['Only cheque advances/repayments have a cheque status.'] });
      }
      const [[reversal]] = await conn.query(
        'SELECT id FROM employee_advances WHERE reference_number = ? LIMIT 1',
        [`REVERSAL:${adv.advance_number}`]);
      if (reversal) vfail({ cheque_status: ['A reversed entry cannot change cheque status.'] });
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
    if (!result) return res.status(404).json({ message: 'Not found' });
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
        return res.status(422).json({ message: 'Invalid date format (expected YYYY-MM-DD).', errors: { [key]: ['Invalid date format.'] } });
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
    const out = [];
    for (const run of runs) out.push(await loadRunWithItems(pool, run.id));
    res.json(serialize(out));
  } catch (e) { next(e); }
});

// POST /api/hr/payroll-runs/generate
router.post('/hr/payroll-runs/generate', requireManageHr, async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = {};
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(body.period_month || ''))) {
      errors.period_month = ['Payroll period must be in YYYY-MM format with month 01-12 (e.g. 2026-10).'];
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
      if (Number.isNaN(n) || n < 0) errors[f] = [`The ${f} must be a number greater than or equal to 0.`];
      else data[f] = r2(n);
    }
    if (body.notes !== undefined && body.notes !== null) {
      if (String(body.notes).length > 400) errors.notes = ['The notes may not be greater than 400 characters.'];
      else data.notes = String(body.notes);
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM payroll_items WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const item = rows[0];
      if (item.payment_status === 'paid') {
        vfail({ payment_status: ['Cannot modify a payslip that has already been paid.'] });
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
        vfail({ advance_deduction: [`Advance deduction (${advanceDeduction}) cannot exceed employee's outstanding advance balance (${emp?.advance_balance}).`] });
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
    if (!result) return res.status(404).json({ message: 'Not found' });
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
    vfail({ payment_status: ['This payslip has already been paid.'] });
  }
  const [empRows] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [item.employee_id]);
  const employee = empRows[0];
  const [[run]] = await conn.query('SELECT * FROM payroll_runs WHERE id = ? LIMIT 1', [item.payroll_run_id]);
  const paymentMethod = normalizePaymentMethod(
    body.payment_method || item.payment_method || employee?.payment_method || 'cash');
  const paymentDate = body.date ? String(body.date).slice(0, 10) : todayStr();
  const netSalary = r2(item.net_payable);
  // Resolve first: a method/account mismatch (or no matching account)
  // 422s before the advance deduction or any row is touched.
  const account = netSalary > 0
    ? await resolveMethodAccount(conn, body.account_id ? Number(body.account_id) : null, paymentMethod)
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
  await conn.query(
    `UPDATE payroll_items SET payment_status = 'paid', payment_method = ?, account_id = ?,
       expense_id = ?, paid_at = ? WHERE id = ?`,
    [paymentMethod, resolvedAccountId, expenseId, nowDateTime(), item.id]);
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
    errors.payment_method = ['The selected payment method is invalid.'];
  }
  if (body.cheque_status !== undefined && body.cheque_status !== null && body.cheque_status !== ''
    && !['pending', 'cleared', 'bounced'].includes(String(body.cheque_status))) {
    errors.cheque_status = ['The selected cheque status is invalid.'];
  }
  // SQ8-BUG-01 (sibling): `date` was stored verbatim (advance rows +
  // expense date) with no validation. Strict calendar check, before the
  // item lookup, so an impossible date 422s even for a missing payslip.
  if (body.date !== undefined && body.date !== null && body.date !== ''
    && !isCalendarDate(String(body.date))) {
    errors.date = ['The date is not a valid date.'];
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
    if (!result) return res.status(404).json({ message: 'Not found' });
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
    if (!runRows.length) return res.status(404).json({ message: 'Not found' });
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

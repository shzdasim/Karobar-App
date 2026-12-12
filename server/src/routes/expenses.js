// Expenses + Expense Categories — port of App\Http\Controllers\ExpenseController,
// ExpenseCategoryController and App\Services\ExpenseService (treasury parts only).
// Cash expenses mirror into the open drawer session via Cash in Hand
// (accounts.js mirrorDrawerMovement); linkExpenseToOpenDrawerTx only
// attaches the session id without double-posting. Receipt file
// upload/storage is not supported in this Node port (no public disk); a
// receipt_path string supplied by the client is stored as-is, and
// GET /expenses/:id/receipt redirects for http(s) URLs and 404s otherwise.
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const accounts = require('./accounts');
const { checkStringLengths } = require('../crud');
const { linkExpenseToOpenDrawerTx } = require('../services/expenseHelper');
const { currentTerminalId } = require('../services/actorContext');

const router = express.Router();
router.use(authMiddleware);

const { withTx, deposit, withdraw, getDefaultAccount } = accounts;

const PAYMENT_METHODS = ['cash', 'bank_transfer', 'card', 'mobile_wallet', 'cheque', 'other'];
const RECURRING_FREQUENCIES = ['weekly', 'monthly', 'yearly'];

function boolify(row, fields) {
  if (!row) return row;
  for (const f of fields) if (row[f] !== undefined && row[f] !== null) row[f] = !!row[f];
  return row;
}

const { signedStorageUrl } = require('../services/signedUrls');
function receiptUrl(path) {
  if (!path) return null;
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  // Phase 0.4: /storage is authenticated; hand out a signed URL.
  return signedStorageUrl(path);
}

// Next recurring date (Expense::getNextRecurringDate), no-overflow month/year.
function nextRecurringDate(dateStr, freq) {
  const base = new Date(dateStr + 'T00:00:00');
  if (Number.isNaN(base.getTime())) return null;
  if (freq === 'weekly') {
    base.setDate(base.getDate() + 7);
    return base;
  }
  if (freq === 'monthly' || freq === 'yearly') {
    const day = base.getDate();
    const months = freq === 'monthly' ? 1 : 12;
    const targetMonth = base.getMonth() + months;
    const targetYear = base.getFullYear() + Math.floor(targetMonth / 12);
    const month = ((targetMonth % 12) + 12) % 12;
    const lastDay = new Date(targetYear, month + 1, 0).getDate();
    return new Date(targetYear, month, Math.min(day, lastDay));
  }
  return null;
}

function fmtDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function serializeExpense(row) {
  if (!row) return null;
  const out = serialize(boolify({ ...row }, ['is_recurring']));
  out.amount = Number(out.amount);
  out.receipt_url = receiptUrl(out.receipt_path);
  out.next_recurring_date = out.is_recurring && out.recurring_frequency && out.date
    ? (() => { const d = nextRecurringDate(String(out.date).slice(0, 10), out.recurring_frequency); return d ? fmtDate(d) : null; })()
    : null;
  return out;
}

async function generateExpenseNumber(conn, dateStr) {
  const d = dateStr ? dateStr.slice(0, 10).replace(/-/g, '') : todayStr().replace(/-/g, '');
  const prefix = `EXP-${d}-`;
  const [rows] = await conn.query(
    'SELECT expense_number FROM expenses WHERE expense_number LIKE ? ORDER BY id DESC LIMIT 1',
    [`${prefix}%`]
  );
  let seq = 1;
  if (rows.length) seq = parseInt(rows[0].expense_number.slice(prefix.length), 10) + 1 || 1;
  return prefix + String(seq).padStart(4, '0');
}

async function loadExpense(conn, id) {
  const [rows] = await conn.query('SELECT * FROM expenses WHERE id = ? AND deleted_at IS NULL LIMIT 1', [id]);
  if (!rows.length) return null;
  const expense = serializeExpense(rows[0]);
  const [[cat]] = await conn.query('SELECT * FROM expense_categories WHERE id = ? LIMIT 1', [expense.expense_category_id]);
  expense.category = cat ? serialize(boolify({ ...cat }, ['is_active'])) : null;
  if (expense.account_id) {
    const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [expense.account_id]);
    expense.account = acc ? accounts.serializeAccount(acc) : null;
  } else {
    expense.account = null;
  }
  if (expense.user_id) {
    const [[u]] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [expense.user_id]);
    expense.user = u || null;
  } else {
    expense.user = null;
  }
  if (expense.cash_drawer_session_id) {
    const [[sess]] = await conn.query('SELECT id, user_id, opened_at, status FROM cash_drawer_sessions WHERE id = ? LIMIT 1', [expense.cash_drawer_session_id]);
    expense.drawer_session = sess ? serialize(sess) : null;
  } else {
    expense.drawer_session = null;
  }
  return expense;
}

// ExpenseService::createExpense (treasury part only).
async function createExpenseTx(conn, data, userId) {
  const amount = Math.round(Number(data.amount) * 100) / 100;
  if (!(amount > 0)) throw Object.assign(new Error('Expense amount must be greater than zero.'), { status: 422 });
  const dateStr = (data.date || todayStr()).slice(0, 10);
  const expenseNumber = await generateExpenseNumber(conn, dateStr);
  const paymentMethod = data.payment_method || 'cash';
  const [[category]] = await conn.query('SELECT * FROM expense_categories WHERE id = ? LIMIT 1', [data.expense_category_id]);
  if (!category) throw Object.assign(new Error('Expense category not found.'), { status: 404 });
  let account = null;
  if (data.account_id) {
    const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [data.account_id]);
    account = acc || null;
  }
  if (!account) account = await getDefaultAccount(conn, paymentMethod);
  const isRecurring = !!(data.is_recurring === true || data.is_recurring === 'true' || data.is_recurring === 1 || data.is_recurring === '1');
  const [ins] = await conn.query(
    `INSERT INTO expenses (expense_number, expense_category_id, account_id, user_id, terminal_id, cash_drawer_session_id, amount, date, payment_method, reference_number, payee, description, receipt_path, is_recurring, recurring_frequency)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [expenseNumber, category.id, account ? account.id : null, userId || null, currentTerminalId(), amount, dateStr, paymentMethod,
     data.reference_number || null, data.payee || null, data.description || null, data.receipt_path || null,
     isRecurring ? 1 : 0, isRecurring ? (data.recurring_frequency || null) : null]
  );
  if (account) {
    await withdraw(conn, account, amount, 'App\\Models\\Expense', ins.insertId,
      `Expense: ${category.name} - ${expenseNumber}${data.payee ? ` (${data.payee})` : ''}`, userId);
  }
  await linkExpenseToOpenDrawerTx(conn, {
    expenseId: ins.insertId,
    amount,
    paymentMethod,
    notes: `${category.name} - ${expenseNumber}${data.payee ? ` (${data.payee})` : ''}`,
    userId,
  });
  return ins.insertId;
}

async function validateExpenseBody(b, res) {
  const errors = {};
  if (!b.expense_category_id) errors.expense_category_id = ['The expense category id field is required.'];
  if (b.amount === undefined || b.amount === null || b.amount === '' || Number(b.amount) < 0.01) {
    errors.amount = ['The amount field is required and must be at least 0.01.'];
  }
  // SQ9-BUG-04: the old presence-only check stored any string verbatim
  // (2026-02-30, 'garbage') while deducting cash immediately — the money
  // left the drawer but the expense never appeared in its nominal
  // period's reports. Same strict isCalendarDate contract as HR dates /
  // reports. Sliced to YYYY-MM-DD first, matching how the value is stored
  // (dateStr = data.date.slice(0, 10)), so datetime inputs keep working.
  // Covers both POST and PUT: both funnel through validateExpenseBody.
  if (!b.date) errors.date = ['The date field is required.'];
  else if (!isCalendarDate(String(b.date).slice(0, 10))) errors.date = ['The date is not a valid date.'];
  if (!PAYMENT_METHODS.includes(b.payment_method)) errors.payment_method = ['The selected payment method is invalid.'];
  const isRecurring = !!(b.is_recurring === true || b.is_recurring === 'true' || b.is_recurring === 1 || b.is_recurring === '1');
  if (isRecurring && !RECURRING_FREQUENCIES.includes(b.recurring_frequency)) {
    errors.recurring_frequency = ['The recurring frequency field is required when is recurring is true.'];
  }
  if (Object.keys(errors).length) { validationError(res, errors); return null; }
  // R14-BUG-01 (sibling): payee 255, reference_number 100, receipt_path 500,
  // recurring_frequency 50 — all 500'd on overlong input. description is TEXT.
  if (await checkStringLengths(res, 'expenses', {
    reference_number: b.reference_number, payee: b.payee,
    receipt_path: b.receipt_path, recurring_frequency: b.recurring_frequency,
  })) return null;
  return { isRecurring };
}

// Static routes first so they are not swallowed by /:id.
router.get('/expenses/summary', requirePerm('expense.view'), async (req, res, next) => {
  try {
    const today = todayStr();
    const monthStart = today.slice(0, 8) + '01';
    const lastDay = new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0).getDate();
    const monthEnd = `${today.slice(0, 8)}${String(lastDay).padStart(2, '0')}`;
    const [[t]] = await pool.query('SELECT COALESCE(SUM(amount), 0) AS s FROM expenses WHERE date = ? AND deleted_at IS NULL', [today]);
    const [[m]] = await pool.query('SELECT COALESCE(SUM(amount), 0) AS s FROM expenses WHERE date BETWEEN ? AND ? AND deleted_at IS NULL', [monthStart, monthEnd]);
    const [[c]] = await pool.query("SELECT COALESCE(SUM(amount), 0) AS s FROM expenses WHERE date BETWEEN ? AND ? AND payment_method = 'cash' AND deleted_at IS NULL", [monthStart, monthEnd]);
    const [[bk]] = await pool.query("SELECT COALESCE(SUM(amount), 0) AS s FROM expenses WHERE date BETWEEN ? AND ? AND payment_method != 'cash' AND deleted_at IS NULL", [monthStart, monthEnd]);
    const [[top]] = await pool.query(
      `SELECT ec.name, SUM(e.amount) AS total FROM expenses e
       JOIN expense_categories ec ON ec.id = e.expense_category_id
       WHERE e.date BETWEEN ? AND ? AND e.deleted_at IS NULL
       GROUP BY ec.name ORDER BY total DESC LIMIT 1`,
      [monthStart, monthEnd]
    );
    const [recurring] = await pool.query(
      "SELECT id, date, is_recurring, recurring_frequency FROM expenses WHERE is_recurring = 1 AND recurring_frequency IN ('weekly','monthly','yearly') AND deleted_at IS NULL"
    );
    const todayDate = new Date(today + 'T00:00:00');
    let due = 0;
    for (const exp of recurring) {
      const nxt = nextRecurringDate(String(exp.date).slice(0, 10), exp.recurring_frequency);
      if (nxt && nxt <= todayDate) due++;
    }
    res.json({
      today_total: Math.round(Number(t.s) * 100) / 100,
      month_total: Math.round(Number(m.s) * 100) / 100,
      cash_total: Math.round(Number(c.s) * 100) / 100,
      bank_total: Math.round(Number(bk.s) * 100) / 100,
      top_category_name: top ? top.name : 'None',
      top_category_sum: Math.round(Number(top ? top.total : 0) * 100) / 100,
      recurring_active_count: recurring.length,
      recurring_due_count: due,
    });
  } catch (e) { next(e); }
});

// POST /expenses/process-recurring
router.post('/expenses/process-recurring', requirePerm('expense.create', 'expense.update'), async (req, res, next) => {
  try {
    const target = new Date(todayStr() + 'T00:00:00');
    const [heads] = await pool.query(
      "SELECT * FROM expenses WHERE is_recurring = 1 AND recurring_frequency IN ('weekly','monthly','yearly') AND deleted_at IS NULL ORDER BY date, id"
    );
    const created = [];
    for (const head of heads) {
      let current = head;
      let nextDate = nextRecurringDate(String(current.date).slice(0, 10), current.recurring_frequency);
      let iterations = 0;
      while (nextDate && nextDate <= target && iterations < 12) {
        iterations++;
        const spawnedId = await withTx(async (conn) => {
          const [lockedRows] = await conn.query('SELECT is_recurring FROM expenses WHERE id = ? FOR UPDATE', [current.id]);
          if (!lockedRows.length || !lockedRows[0].is_recurring) {
            return null;
          }
          const id = await createExpenseTx(conn, {
            expense_category_id: current.expense_category_id,
            account_id: current.account_id,
            amount: Number(current.amount),
            date: fmtDate(nextDate),
            payment_method: current.payment_method,
            reference_number: current.reference_number,
            payee: current.payee,
            description: current.description,
            is_recurring: true,
            recurring_frequency: current.recurring_frequency,
          }, req.user.id);
          await conn.query('UPDATE expenses SET is_recurring = 0 WHERE id = ?', [current.id]);
          return id;
        });
        if (!spawnedId) break;
        const spawned = await loadExpense(pool, spawnedId);
        created.push(spawned);
        current = { ...spawned, date: spawned.date, amount: spawned.amount };
        nextDate = nextRecurringDate(String(current.date).slice(0, 10), current.recurring_frequency);
      }
    }
    res.json({
      message: created.length > 0 ? `Generated ${created.length} due recurring expense(s).` : 'No recurring expenses are currently due.',
      processed_count: created.length,
      created_expenses: created,
    });
  } catch (e) {
    if (e.status === 422) return validationError(res, { amount: [e.message] });
    next(e);
  }
});

// GET /expenses/:id/receipt
router.get('/expenses/:id/receipt', requirePerm('expense.view'), async (req, res, next) => {
  try {
    const [[exp]] = await pool.query('SELECT * FROM expenses WHERE id = ? AND deleted_at IS NULL LIMIT 1', [req.params.id]);
    if (!exp) return res.status(404).json({ message: 'Not found' });
    const path = String(exp.receipt_path || '').replace(/^\/+/, '');
    if (!path || path.includes('..') || (!path.startsWith('expense-receipts/') && !path.startsWith('http://') && !path.startsWith('https://'))) {
      return res.status(404).json({ message: 'Receipt attachment not found.' });
    }
    if (path.startsWith('http://') || path.startsWith('https://')) return res.redirect(path);
    // No local public-disk storage exists in this Node port, so stored
    // relative receipt paths cannot be streamed.
    return res.status(404).json({ message: 'Receipt attachment not found.' });
  } catch (e) { next(e); }
});

// GET /expenses
router.get('/expenses', requirePerm('expense.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const where = ['e.deleted_at IS NULL'];
    const params = [];
    if (req.query.from) { where.push('e.date >= ?'); params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) { where.push('e.date <= ?'); params.push(String(req.query.to).slice(0, 10)); }
    if (req.query.category_id) { where.push('e.expense_category_id = ?'); params.push(req.query.category_id); }
    if (req.query.payment_method) { where.push('e.payment_method = ?'); params.push(req.query.payment_method); }
    if (req.query.account_id) { where.push('e.account_id = ?'); params.push(req.query.account_id); }
    if (req.query.is_recurring !== undefined && req.query.is_recurring !== '') {
      where.push('e.is_recurring = ?');
      params.push(req.query.is_recurring === 'true' || req.query.is_recurring === '1' ? 1 : 0);
    }
    if (req.query.search) {
      const s = `%${req.query.search}%`;
      where.push('(e.expense_number LIKE ? OR e.payee LIKE ? OR e.description LIKE ? OR e.reference_number LIKE ?)');
      params.push(s, s, s, s);
    }
    const whereSql = ' WHERE ' + where.join(' AND ');
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM expenses e${whereSql}`, params);
    const [[sum]] = await pool.query(`SELECT COALESCE(SUM(e.amount), 0) AS s FROM expenses e${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT e.* FROM expenses e${whereSql} ORDER BY e.date DESC, e.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]
    );
    const out = [];
    for (const r of rows) out.push(await loadExpense(pool, r.id));
    const payload = paginate(req, Number(cnt.n), out, perPage, page);
    res.json({ expenses: payload, total_amount: Math.round(Number(sum.s) * 100) / 100 });
  } catch (e) { next(e); }
});

// POST /expenses
router.post('/expenses', requirePerm('expense.create'), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!(await validateExpenseBody(b, res))) return;
    const [[cat]] = await pool.query('SELECT id FROM expense_categories WHERE id = ? LIMIT 1', [b.expense_category_id]);
    if (!cat) return validationError(res, { expense_category_id: ['The selected expense category id is invalid.'] });
    if (b.account_id) {
      const [[acc]] = await pool.query('SELECT id FROM accounts WHERE id = ? LIMIT 1', [b.account_id]);
      if (!acc) return validationError(res, { account_id: ['The selected account id is invalid.'] });
    }
    const id = await withTx(async (conn) => createExpenseTx(conn, {
      ...b,
      receipt_path: typeof b.receipt_path === 'string' ? b.receipt_path : null,
    }, req.user.id));
    const expense = await loadExpense(pool, id);
    res.status(201).json({ message: 'Expense recorded successfully.', expense });
  } catch (e) {
    if (e.status === 422) return validationError(res, { amount: [e.message] });
    if (e.status === 404) return res.status(404).json({ message: e.message });
    next(e);
  }
});

// GET /expenses/:id
router.get('/expenses/:id', requirePerm('expense.view'), async (req, res, next) => {
  try {
    const expense = await loadExpense(pool, req.params.id);
    if (!expense) return res.status(404).json({ message: 'Not found' });
    res.json(expense);
  } catch (e) { next(e); }
});

// PUT /expenses/:id
router.put('/expenses/:id', requirePerm('expense.update'), async (req, res, next) => {
  try {
    const [[existing]] = await pool.query('SELECT * FROM expenses WHERE id = ? AND deleted_at IS NULL LIMIT 1', [req.params.id]);
    if (!existing) return res.status(404).json({ message: 'Not found' });
    const b = req.body || {};
    if (!(await validateExpenseBody(b, res))) return;
    const [[cat]] = await pool.query('SELECT * FROM expense_categories WHERE id = ? LIMIT 1', [b.expense_category_id]);
    if (!cat) return validationError(res, { expense_category_id: ['The selected expense category id is invalid.'] });
    if (b.account_id) {
      const [[acc]] = await pool.query('SELECT id FROM accounts WHERE id = ? LIMIT 1', [b.account_id]);
      if (!acc) return validationError(res, { account_id: ['The selected account id is invalid.'] });
    }
    const isRecurring = !!(b.is_recurring === true || b.is_recurring === 'true' || b.is_recurring === 1 || b.is_recurring === '1');
    const removeReceipt = !!(b.remove_receipt === true || b.remove_receipt === 'true' || b.remove_receipt === 1 || b.remove_receipt === '1');
    await withTx(async (conn) => {
      const oldAmount = Number(existing.amount);
      const oldAccountId = existing.account_id;
      const newAmount = Math.round(Number(b.amount) * 100) / 100;
      const newMethod = b.payment_method;
      const newAccountId = b.account_id !== undefined ? (b.account_id || null) : oldAccountId;
      let newAccount = null;
      if (newAccountId) {
        const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [newAccountId]);
        newAccount = acc || null;
      }
      if (!newAccount) newAccount = await getDefaultAccount(conn, newMethod);
      // 1. Unwind old financial effects.
      if (oldAccountId) {
        const [[oldAcc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [oldAccountId]);
        if (oldAcc) {
          await deposit(conn, oldAcc, oldAmount, 'App\\Models\\Expense', existing.id,
            `Adjustment / Reversal of prior expense ${existing.expense_number}`, req.user.id);
        }
      } else if (existing.payment_method === 'cash') {
        const defAcc = await getDefaultAccount(conn, 'cash');
        if (defAcc) {
          await deposit(conn, defAcc, oldAmount, 'App\\Models\\Expense', existing.id,
            `Adjustment / Reversal of prior expense ${existing.expense_number}`, req.user.id);
        }
      }
      // 2. Update the expense row.
      let receiptPath = existing.receipt_path;
      if (typeof b.receipt_path === 'string') receiptPath = b.receipt_path || null;
      else if (removeReceipt) receiptPath = null;
      await conn.query(
        `UPDATE expenses SET expense_category_id = ?, account_id = ?, amount = ?, date = ?, payment_method = ?,
           reference_number = ?, payee = ?, description = ?, receipt_path = ?, is_recurring = ?, recurring_frequency = ? WHERE id = ?`,
        [cat.id, newAccount ? newAccount.id : null, newAmount, String(b.date).slice(0, 10), newMethod,
         b.reference_number !== undefined ? (b.reference_number || null) : existing.reference_number,
         b.payee !== undefined ? (b.payee || null) : existing.payee,
         b.description !== undefined ? (b.description || null) : existing.description,
         receiptPath, isRecurring ? 1 : 0, isRecurring ? (b.recurring_frequency || existing.recurring_frequency) : null,
         existing.id]
      );
      // 3. Apply new financial effects.
      if (newAccount) {
        await withdraw(conn, newAccount, newAmount, 'App\\Models\\Expense', existing.id,
          `Expense: ${cat.name} - ${existing.expense_number}${b.payee ? ` (${b.payee})` : ''}`, req.user.id);
      }
    });
    const expense = await loadExpense(pool, req.params.id);
    res.json({ message: 'Expense updated successfully.', expense });
  } catch (e) {
    if (e.status === 422) return validationError(res, { amount: [e.message] });
    next(e);
  }
});

// DELETE /expenses/:id
router.delete('/expenses/:id', requirePerm('expense.delete'), async (req, res, next) => {
  try {
    const [[existing]] = await pool.query('SELECT * FROM expenses WHERE id = ? AND deleted_at IS NULL LIMIT 1', [req.params.id]);
    if (!existing) return res.status(404).json({ message: 'Not found' });
    await withTx(async (conn) => {
      let acc = null;
      if (existing.account_id) {
        const [[a]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [existing.account_id]);
        acc = a || null;
      } else if (existing.payment_method === 'cash') {
        acc = await getDefaultAccount(conn, 'cash');
      }
      if (acc) {
        await deposit(conn, acc, Number(existing.amount), 'App\\Models\\Expense', existing.id,
          `Reversal of deleted expense ${existing.expense_number}`, req.user.id);
      }
      await conn.query('UPDATE expenses SET deleted_at = NOW() WHERE id = ?', [existing.id]);
    });
    res.json({ message: 'Expense deleted and financial balances reversed successfully.' });
  } catch (e) { next(e); }
});

// ---- Expense categories ----

// GET /expense-categories
router.get('/expense-categories', requirePerm('expense.view'), async (req, res, next) => {
  try {
    let sql = 'SELECT ec.*, (SELECT COUNT(*) FROM expenses e WHERE e.expense_category_id = ec.id AND e.deleted_at IS NULL) AS expenses_count FROM expense_categories ec';
    const params = [];
    const where = [];
    if (req.query.active_only === 'true' || req.query.active_only === '1') { where.push('ec.is_active = 1'); }
    // SQ7-BUG-05 sweep: ?search= was silently ignored. Match name or code.
    if (String(req.query.search || '').trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push('(ec.name LIKE ? OR ec.code LIKE ?)');
      params.push(s, s);
    }
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY ec.name';
    const [rows] = await pool.query(sql, params);
    res.json(rows.map((r) => serialize(boolify({ ...r }, ['is_active']))));
  } catch (e) { next(e); }
});

// POST /expense-categories
router.post('/expense-categories', requirePerm('expense.create'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const errors = {};
    if (!b.name || !String(b.name).trim()) errors.name = ['The name field is required.'];
    if (b.name && String(b.name).trim()) {
      // SWEEP-A3-BUG-01: duplicate names were accepted (201 twice). Same
      // app-level guard as for `code` below (no unique index on name, so
      // legacy installs with existing duplicates keep migrating cleanly).
      const [[dupName]] = await pool.query('SELECT id FROM expense_categories WHERE name = ? LIMIT 1', [String(b.name).trim()]);
      if (dupName) errors.name = ['The name has already been taken.'];
    }
    if (b.code) {
      const [[dup]] = await pool.query('SELECT id FROM expense_categories WHERE code = ? LIMIT 1', [b.code]);
      if (dup) errors.code = ['The code has already been taken.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    // R14-BUG-01 (sibling): name varchar(100), code varchar(50).
    if (await checkStringLengths(res, 'expense_categories', { name: b.name, code: b.code })) return;
    const [ins] = await pool.query(
      'INSERT INTO expense_categories (name, code, description, is_active) VALUES (?, ?, ?, ?)',
      [String(b.name).trim(), b.code || null, b.description || null, b.is_active === false || b.is_active === 'false' || b.is_active === 0 ? 0 : 1]
    );
    const [[row]] = await pool.query('SELECT * FROM expense_categories WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(boolify({ ...row }, ['is_active'])));
  } catch (e) { next(e); }
});

// GET /expense-categories/:id
router.get('/expense-categories/:id', requirePerm('expense.view'), async (req, res, next) => {
  try {
    const [[row]] = await pool.query('SELECT * FROM expense_categories WHERE id = ? LIMIT 1', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Not found' });
    const [[cnt]] = await pool.query('SELECT COUNT(*) AS n FROM expenses WHERE expense_category_id = ? AND deleted_at IS NULL', [req.params.id]);
    res.json(serialize({ ...boolify({ ...row }, ['is_active']), expenses_count: Number(cnt.n) }));
  } catch (e) { next(e); }
});

// PUT /expense-categories/:id
router.put('/expense-categories/:id', requirePerm('expense.update'), async (req, res, next) => {
  try {
    const [[row]] = await pool.query('SELECT * FROM expense_categories WHERE id = ? LIMIT 1', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Not found' });
    const b = req.body || {};
    const errors = {};
    if (!b.name || !String(b.name).trim()) errors.name = ['The name field is required.'];
    if (b.name && String(b.name).trim()) {
      // SWEEP-A3-BUG-01: same duplicate-name guard as POST.
      const [[dupName]] = await pool.query('SELECT id FROM expense_categories WHERE name = ? AND id != ? LIMIT 1', [String(b.name).trim(), req.params.id]);
      if (dupName) errors.name = ['The name has already been taken.'];
    }
    if (b.code) {
      const [[dup]] = await pool.query('SELECT id FROM expense_categories WHERE code = ? AND id != ? LIMIT 1', [b.code, req.params.id]);
      if (dup) errors.code = ['The code has already been taken.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    // R14-BUG-01 (sibling): same per-column check as POST.
    if (await checkStringLengths(res, 'expense_categories', { name: b.name, code: b.code })) return;
    await pool.query(
      'UPDATE expense_categories SET name = ?, code = ?, description = ?, is_active = ? WHERE id = ?',
      [String(b.name).trim(), b.code !== undefined ? (b.code || null) : row.code,
       b.description !== undefined ? (b.description || null) : row.description,
       b.is_active !== undefined ? (b.is_active ? 1 : 0) : row.is_active, req.params.id]
    );
    const [[updated]] = await pool.query('SELECT * FROM expense_categories WHERE id = ? LIMIT 1', [req.params.id]);
    res.json(serialize(boolify({ ...updated }, ['is_active'])));
  } catch (e) { next(e); }
});

// DELETE /expense-categories/:id
router.delete('/expense-categories/:id', requirePerm('expense.delete'), async (req, res, next) => {
  try {
    const [[row]] = await pool.query('SELECT * FROM expense_categories WHERE id = ? LIMIT 1', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Not found' });
    const [[cnt]] = await pool.query('SELECT COUNT(*) AS n FROM expenses WHERE expense_category_id = ? AND deleted_at IS NULL', [req.params.id]);
    if (Number(cnt.n) > 0) {
      return res.status(422).json({ message: 'Cannot delete category that contains recorded expenses. Deactivate it instead.' });
    }
    await pool.query('DELETE FROM expense_categories WHERE id = ?', [req.params.id]);
    res.json({ message: 'Expense category deleted successfully.' });
  } catch (e) { next(e); }
});

module.exports = router;

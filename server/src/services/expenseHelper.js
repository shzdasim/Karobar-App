// Shared transactional helpers for operating expenses & cash drawer linking.
const { todayStr } = require('../helpers');
const { resolveMethodAccount, normalizePaymentMethod, withdraw, deposit } = require('../routes/accounts');
const { currentTerminalId } = require('./actorContext');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function generateExpenseNumber(conn, dateStr) {
  const d = dateStr ? String(dateStr).slice(0, 10).replace(/-/g, '') : todayStr().replace(/-/g, '');
  const prefix = `EXP-${d}-`;
  const [rows] = await conn.query(
    'SELECT expense_number FROM expenses WHERE expense_number LIKE ? ORDER BY id DESC LIMIT 1 FOR UPDATE',
    [`${prefix}%`]
  );
  let seq = 1;
  if (rows.length) seq = parseInt(rows[0].expense_number.slice(prefix.length), 10) + 1 || 1;
  return prefix + String(seq).padStart(4, '0');
}

async function findOrCreateSystemCategory(conn, name, description = null) {
  const [rows] = await conn.query(
    'SELECT * FROM expense_categories WHERE LOWER(name) = LOWER(?) LIMIT 1',
    [name]
  );
  if (rows.length) return rows[0];
  const [ins] = await conn.query(
    'INSERT INTO expense_categories (name, description, is_active) VALUES (?, ?, 1)',
    [name, description]
  );
  const [[created]] = await conn.query('SELECT * FROM expense_categories WHERE id = ? LIMIT 1', [ins.insertId]);
  return created;
}

// Link a cash expense to the drawer session its Cash in Hand withdrawal
// already mirrored into (accounts.js mirrorDrawerMovement). This helper
// NEVER inserts a drawer transaction itself: the old direct-insert
// fallback double-counted (or invented) drawer cash whenever the mirror
// row was absent — e.g. no session was open, or the withdrawal had not
// happened. No mirror row => no session link.
async function linkExpenseToOpenDrawerTx(conn, { expenseId, paymentMethod }) {
  if (normalizePaymentMethod(paymentMethod) !== 'cash') return null;
  const [existing] = await conn.query(
    `SELECT session_id FROM cash_drawer_transactions
     WHERE reference_type = 'App\\Models\\Expense' AND reference_id = ? AND type = 'expense'
     ORDER BY id DESC LIMIT 1`,
    [expenseId]);
  if (!existing.length) return null;
  await conn.query('UPDATE expenses SET cash_drawer_session_id = ? WHERE id = ?', [existing[0].session_id, expenseId]);
  const [sess] = await conn.query('SELECT * FROM cash_drawer_sessions WHERE id = ? LIMIT 1', [existing[0].session_id]);
  return sess[0] || null;
}

// Net treasury movement actually posted for an expense, per account:
// withdrawals minus reversal deposits on the expense reference. A
// pending cheque expense has posted nothing (net 0), so edits/deletes/
// reversals must move only this net — never the full amount blindly.
async function expensePostedMovementTx(conn, expenseId) {
  const [rows] = await conn.query(
    `SELECT account_id,
       COALESCE(SUM(CASE WHEN type = 'withdrawal' THEN amount ELSE 0 END), 0) AS withdrawn,
       COALESCE(SUM(CASE WHEN type = 'deposit' THEN amount ELSE 0 END), 0) AS deposited
     FROM account_transactions
     WHERE reference_type = 'App\\Models\\Expense' AND reference_id = ?
     GROUP BY account_id`,
    [expenseId]);
  return rows
    .map((r) => ({ account_id: r.account_id, net: r2(Number(r.withdrawn) - Number(r.deposited)) }))
    .filter((r) => Math.abs(r.net) >= 0.005);
}

// Cheque state is derived from the ledger (there is no cheque_status
// column on expenses): a cheque expense with no posted withdrawal is
// pending; once the withdrawal posts it is cleared. Legacy cheque
// expenses that withdrew immediately therefore read as cleared.
async function expenseChequeStatusTx(conn, expense) {
  if (!expense || normalizePaymentMethod(expense.payment_method) !== 'cheque') return null;
  const posted = await expensePostedMovementTx(conn, expense.id);
  return posted.some((p) => p.net > 0) ? 'cleared' : 'pending';
}

function normalizeChequeStatus(value, paymentMethod) {
  if (normalizePaymentMethod(paymentMethod) !== 'cheque') return null;
  const v = String(value || 'pending').trim().toLowerCase();
  return ['pending', 'cleared', 'bounced'].includes(v) ? v : null;
}

async function createSystemExpenseTx(conn, {
  categoryName,
  categoryDescription = null,
  amount,
  date,
  paymentMethod = 'other',
  accountId = null,
  referenceNumber = null,
  payee = null,
  description = null,
  userId = null,
  withdrawAccount = true,
  chequeStatus = null,
  result = null,
}) {
  const amt = r2(amount);
  if (!(amt > 0)) return null;
  const method = normalizePaymentMethod(paymentMethod);
  const dateStr = (date || todayStr()).slice(0, 10);
  const category = await findOrCreateSystemCategory(conn, categoryName, categoryDescription);
  const expenseNumber = await generateExpenseNumber(conn, dateStr);
  // Strict method<->account resolution: cash forces the canonical Cash
  // in Hand (stale bank ids ignored), non-cash needs a matching active
  // account (explicit, or the default matching one when omitted — never
  // cash). 'wallet' normalizes to mobile_wallet. Non-treasury system
  // expenses (stock write-offs, withdrawAccount=false) keep account null.
  let account = null;
  if (withdrawAccount) {
    account = await resolveMethodAccount(conn, accountId, method);
  }
  const status = normalizeChequeStatus(chequeStatus, method);
  if (method === 'cheque' && withdrawAccount && status === null) {
    throw Object.assign(new Error('The selected cheque status is invalid.'), {
      status: 422, errors: { cheque_status: ['The selected cheque status is invalid.'] },
    });
  }
  const [ins] = await conn.query(
    `INSERT INTO expenses (expense_number, expense_category_id, account_id, user_id, terminal_id, cash_drawer_session_id, amount, date, payment_method, reference_number, payee, description, receipt_path, is_recurring, recurring_frequency)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`,
    [expenseNumber, category.id, account ? account.id : null, userId || null, currentTerminalId(), amt, dateStr, method,
     referenceNumber, payee, description]
  );
  // A cheque expense records its bank account immediately but moves no
  // money until it clears (cheque_status='cleared').
  const shouldWithdraw = !!account && !(method === 'cheque' && status !== 'cleared');
  if (shouldWithdraw) {
    await withdraw(conn, account, amt, 'App\\Models\\Expense', ins.insertId,
      `Expense: ${category.name} - ${expenseNumber}${payee ? ` (${payee})` : ''}`, userId,
      // Physical cash must not snag at the counter (Malik): cash may go
      // negative; bank/wallet/card keep the overdraw guard.
      { allowNegative: account.type === 'cash' });
  }
  await linkExpenseToOpenDrawerTx(conn, {
    expenseId: ins.insertId,
    paymentMethod: method,
  });
  if (result && typeof result === 'object') {
    result.expenseId = ins.insertId;
    result.accountId = account ? account.id : null;
    result.account = account;
    result.paymentMethod = method;
    result.chequeStatus = method === 'cheque' ? (status || 'pending') : null;
  }
  return ins.insertId;
}

async function deleteSystemExpenseByRefTx(conn, referenceNumber, userId = null) {
  if (!referenceNumber) return;
  const [rows] = await conn.query(
    'SELECT * FROM expenses WHERE reference_number = ? AND deleted_at IS NULL FOR UPDATE',
    [referenceNumber]
  );
  for (const exp of rows) {
    // Reverse only what actually posted (a pending cheque posted
    // nothing; a partially reversed expense reverses its net).
    const posted = await expensePostedMovementTx(conn, exp.id);
    for (const move of posted) {
      if (move.net <= 0) continue;
      const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [move.account_id]);
      if (acc) {
        await deposit(conn, acc, move.net, 'App\\Models\\Expense', exp.id,
          `Reversal of system expense ${exp.expense_number}`, userId);
      }
    }
    // The deposit above mirrors a reversal row into the open drawer
    // session; the original expense row stays as history (never delete
    // drawer history — a closed session must not be rewritten).
    await conn.query('UPDATE expenses SET deleted_at = NOW() WHERE id = ?', [exp.id]);
  }
}

module.exports = {
  generateExpenseNumber,
  findOrCreateSystemCategory,
  linkExpenseToOpenDrawerTx,
  createSystemExpenseTx,
  deleteSystemExpenseByRefTx,
  expensePostedMovementTx,
  expenseChequeStatusTx,
  normalizeChequeStatus,
};

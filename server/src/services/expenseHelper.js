// Shared transactional helpers for operating expenses & cash drawer linking.
const { todayStr } = require('../helpers');
const { getDefaultAccount, withdraw, deposit, ensureShopDrawerSession } = require('../routes/accounts');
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

async function linkExpenseToOpenDrawerTx(conn, { expenseId, amount, paymentMethod, notes, userId }) {
  if (paymentMethod !== 'cash' || !(amount > 0)) return null;
  try {
    // Cash in Hand movements already mirror into the open drawer session
    // (accounts.js mirrorDrawerMovement) — if that row exists, only link
    // the expense to its session; inserting again would double-count.
    const [existing] = await conn.query(
      `SELECT session_id FROM cash_drawer_transactions
       WHERE reference_type = 'App\\Models\\Expense' AND reference_id = ? AND type = 'expense'
       ORDER BY id DESC LIMIT 1`,
      [expenseId]);
    if (existing.length) {
      await conn.query('UPDATE expenses SET cash_drawer_session_id = ? WHERE id = ?', [existing[0].session_id, expenseId]);
      const [sess] = await conn.query('SELECT * FROM cash_drawer_sessions WHERE id = ? LIMIT 1', [existing[0].session_id]);
      return sess[0] || null;
    }
    // One shop-wide session (Malik, 2026-12-12) — never a per-user drawer.
    const session = await ensureShopDrawerSession(conn);
    if (!session) return null;
    await conn.query(
      `INSERT INTO cash_drawer_transactions (session_id, user_id, terminal_id, type, amount, reference_type, reference_id, notes)
       VALUES (?, ?, ?, 'expense', ?, 'App\\Models\\Expense', ?, ?)`,
      [session.id, userId || null, currentTerminalId(), r2(amount), expenseId, String(notes || 'Expense').slice(0, 255)]
    );
    await conn.query('UPDATE expenses SET cash_drawer_session_id = ? WHERE id = ?', [session.id, expenseId]);
    return session;
  } catch {
    return null;
  }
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
}) {
  const amt = r2(amount);
  if (!(amt > 0)) return null;
  const dateStr = (date || todayStr()).slice(0, 10);
  const category = await findOrCreateSystemCategory(conn, categoryName, categoryDescription);
  const expenseNumber = await generateExpenseNumber(conn, dateStr);
  let account = null;
  if (withdrawAccount) {
    if (accountId) {
      const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
      account = acc || null;
    }
    if (!account && (paymentMethod === 'cash' || paymentMethod === 'bank_transfer' || paymentMethod === 'card' || paymentMethod === 'cheque')) {
      account = await getDefaultAccount(conn, paymentMethod);
    }
  }
  const [ins] = await conn.query(
    `INSERT INTO expenses (expense_number, expense_category_id, account_id, user_id, terminal_id, cash_drawer_session_id, amount, date, payment_method, reference_number, payee, description, receipt_path, is_recurring, recurring_frequency)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`,
    [expenseNumber, category.id, account ? account.id : null, userId || null, currentTerminalId(), amt, dateStr, paymentMethod,
     referenceNumber, payee, description]
  );
  if (account) {
    await withdraw(conn, account, amt, 'App\\Models\\Expense', ins.insertId,
      `Expense: ${category.name} - ${expenseNumber}${payee ? ` (${payee})` : ''}`, userId);
  }
  await linkExpenseToOpenDrawerTx(conn, {
    expenseId: ins.insertId,
    amount: amt,
    paymentMethod,
    notes: description || `${category.name} (${expenseNumber})`,
    userId,
  });
  return ins.insertId;
}

async function deleteSystemExpenseByRefTx(conn, referenceNumber, userId = null) {
  if (!referenceNumber) return;
  const [rows] = await conn.query(
    'SELECT * FROM expenses WHERE reference_number = ? AND deleted_at IS NULL FOR UPDATE',
    [referenceNumber]
  );
  for (const exp of rows) {
    if (exp.account_id) {
      const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [exp.account_id]);
      if (acc) {
        await deposit(conn, acc, Number(exp.amount), 'App\\Models\\Expense', exp.id,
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
};

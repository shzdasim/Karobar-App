// Accounts — port of App\Http\Controllers\AccountController + App\Services\AccountService
// (treasury-account parts only; cash-drawer session syncing is deferred —
// the cash_drawer_sessions table is not ported yet, so there is never an
// open drawer session to reconcile against).
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { checkStringLengths } = require('../crud');

const router = express.Router();
router.use(authMiddleware);

// account_transactions.description is varchar(255), but deposit/withdraw/
// adjust/transfer all insert caller-built descriptions verbatim — a 255-char
// expense payee (valid for expenses.payee) made the withdraw description
// ~300 chars and 500'd the whole expense create. Truncate at the source,
// the same pattern expenseHelper already uses for cash_drawer_transactions
// notes. R14-BUG-01 (sibling, found by the 255-char payee boundary probe).
const txnDesc = (s) => String(s ?? '').slice(0, 255);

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

const METHOD_TYPE_MAP = {
  cash: 'cash',
  bank_transfer: 'bank',
  card: 'card',
  mobile_wallet: 'mobile_wallet',
  cheque: 'bank',
  other: 'other',
};

const ACCOUNT_TYPES = ['cash', 'bank', 'card', 'mobile_wallet', 'other'];

function isDefaultCashDrawerAccount(account) {
  return !!account && account.type === 'cash' && !!account.is_default;
}

function boolify(row, fields) {
  if (!row) return row;
  for (const f of fields) if (row[f] !== undefined && row[f] !== null) row[f] = !!row[f];
  return row;
}

function serializeAccount(row) {
  return serialize(boolify({ ...row }, ['is_active', 'is_default']));
}

// Ensure the default Cash in Hand (Drawer) account exists (AccountService::syncCashDrawerBalance).
async function syncCashDrawer(conn) {
  const [rows] = await conn.query(
    "SELECT * FROM accounts WHERE type = 'cash' AND is_default = 1 LIMIT 1"
  );
  if (rows.length) {
    const acc = rows[0];
    if (Number(acc.opening_balance) !== 0) {
      await conn.query('UPDATE accounts SET opening_balance = 0 WHERE id = ?', [acc.id]);
      acc.opening_balance = '0.00';
    }
    return acc;
  }
  const [anyCash] = await conn.query("SELECT * FROM accounts WHERE type = 'cash' LIMIT 1");
  if (anyCash.length) return anyCash[0];
  const [ins] = await conn.query(
    `INSERT INTO accounts (name, type, code, icon, color, opening_balance, current_balance, is_active, is_default, notes)
     VALUES ('Cash in Hand (Drawer)', 'cash', 'cash_drawer', 'drawer', '#10b981', 0, 0, 1, 1, 'Primary cash counter / drawer balance')`
  );
  const [created] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [ins.insertId]);
  return created[0];
}

async function getDefaultAccount(conn, method = 'cash') {
  const type = METHOD_TYPE_MAP[method] || 'cash';
  if (type === 'cash') await syncCashDrawer(conn);
  const [rows] = await conn.query(
    'SELECT * FROM accounts WHERE is_active = 1 AND type = ? AND is_default = 1 LIMIT 1',
    [type]
  );
  if (rows.length) return rows[0];
  const [any] = await conn.query(
    'SELECT * FROM accounts WHERE is_active = 1 AND type = ? LIMIT 1',
    [type]
  );
  if (any.length) return any[0];
  return syncCashDrawer(conn);
}

async function resolveAccount(conn, accountId, fallbackMethod = 'cash') {
  if (accountId) {
    const [rows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
    if (rows.length) return rows[0];
  }
  return getDefaultAccount(conn, fallbackMethod);
}

// Deposit into an account inside an existing transaction (locks the row).
async function deposit(conn, account, amount, refType, refId, description, userId) {
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0)) throw Object.assign(new Error('Deposit amount must be greater than zero.'), { status: 422 });
  const [locked] = await conn.query('SELECT * FROM accounts WHERE id = ? FOR UPDATE', [account.id]);
  const row = locked[0];
  const newBalance = Math.round((Number(row.current_balance) + amt) * 100) / 100;
  await conn.query('UPDATE accounts SET current_balance = ? WHERE id = ?', [newBalance, row.id]);
  const [ins] = await conn.query(
    `INSERT INTO account_transactions (account_id, user_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, 'deposit', ?, ?, ?, ?, ?, NOW())`,
    [row.id, userId || null, amt, newBalance, refType, refId || null, txnDesc(description || `Deposit to ${row.name}`)]
  );
  const [txn] = await conn.query('SELECT * FROM account_transactions WHERE id = ? LIMIT 1', [ins.insertId]);
  return txn[0];
}

// Withdraw from an account inside an existing transaction (locks the row).
async function withdraw(conn, account, amount, refType, refId, description, userId) {
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0)) throw Object.assign(new Error('Withdrawal amount must be greater than zero.'), { status: 422 });
  const [locked] = await conn.query('SELECT * FROM accounts WHERE id = ? FOR UPDATE', [account.id]);
  const row = locked[0];
  const currentBal = Math.round(Number(row.current_balance) * 100) / 100;
  if (currentBal < amt - 0.001) {
    throw Object.assign(
      new Error(`Insufficient balance in ${row.name} (available: ${currentBal.toFixed(2)}, requested: ${amt.toFixed(2)}).`),
      { status: 422 }
    );
  }
  const newBalance = Math.round((currentBal - amt) * 100) / 100;
  await conn.query('UPDATE accounts SET current_balance = ? WHERE id = ?', [newBalance, row.id]);
  const [ins] = await conn.query(
    `INSERT INTO account_transactions (account_id, user_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, 'withdrawal', ?, ?, ?, ?, ?, NOW())`,
    [row.id, userId || null, amt, newBalance, refType, refId || null, txnDesc(description || `Withdrawal from ${row.name}`)]
  );
  const [txn] = await conn.query('SELECT * FROM account_transactions WHERE id = ? LIMIT 1', [ins.insertId]);
  return txn[0];
}

// Manual deposit/withdrawal adjustment (AccountService::adjust).
async function adjustAccount(conn, account, type, amount, reason, userId) {
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0)) throw Object.assign(new Error('Adjustment amount must be greater than zero.'), { status: 422 });
  const [locked] = await conn.query('SELECT * FROM accounts WHERE id = ? FOR UPDATE', [account.id]);
  const row = locked[0];
  const currentBal = Math.round(Number(row.current_balance) * 100) / 100;
  if (type !== 'deposit' && currentBal < amt - 0.001) {
    throw Object.assign(
      new Error(`Insufficient balance in ${row.name} (available: ${currentBal.toFixed(2)}, requested: ${amt.toFixed(2)}).`),
      { status: 422 }
    );
  }
  const newBalance = type === 'deposit'
    ? Math.round((currentBal + amt) * 100) / 100
    : Math.round((currentBal - amt) * 100) / 100;
  await conn.query('UPDATE accounts SET current_balance = ? WHERE id = ?', [newBalance, row.id]);
  const desc = type === 'deposit'
    ? `Manual deposit / adjustment: ${reason}`
    : `Manual expense / withdrawal: ${reason}`;
  const [ins] = await conn.query(
    `INSERT INTO account_transactions (account_id, user_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, 'adjustment', ?, ?, 'manual', NULL, ?, NOW())`,
    [row.id, userId || null, amt, newBalance, txnDesc(desc)]
  );
  const [txn] = await conn.query('SELECT * FROM account_transactions WHERE id = ? LIMIT 1', [ins.insertId]);
  return txn[0];
}

// Transfer between two accounts (AccountService::transfer). Locks in ID order.
async function transferAccounts(conn, fromAccount, toAccount, amount, notes, userId) {
  if (fromAccount.id === toAccount.id) {
    throw Object.assign(new Error('Source and destination accounts must be different.'), { status: 422 });
  }
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0)) throw Object.assign(new Error('Transfer amount must be greater than zero.'), { status: 422 });
  const firstId = Math.min(fromAccount.id, toAccount.id);
  const secondId = Math.max(fromAccount.id, toAccount.id);
  await conn.query('SELECT * FROM accounts WHERE id = ? FOR UPDATE', [firstId]);
  await conn.query('SELECT * FROM accounts WHERE id = ? FOR UPDATE', [secondId]);
  const [[fromLocked]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [fromAccount.id]);
  const [[toLocked]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [toAccount.id]);
  const fromBal = Math.round(Number(fromLocked.current_balance) * 100) / 100;
  if (fromBal < amt - 0.001) {
    throw Object.assign(
      new Error(`Insufficient balance in ${fromLocked.name} (available: ${fromBal.toFixed(2)}, requested: ${amt.toFixed(2)}).`),
      { status: 422 }
    );
  }
  const fromAfter = Math.round((fromBal - amt) * 100) / 100;
  const toAfter = Math.round((Number(toLocked.current_balance) + amt) * 100) / 100;
  await conn.query('UPDATE accounts SET current_balance = ? WHERE id = ?', [fromAfter, fromLocked.id]);
  await conn.query('UPDATE accounts SET current_balance = ? WHERE id = ?', [toAfter, toLocked.id]);
  const desc = notes ? ` - ${notes}` : '';
  const [outIns] = await conn.query(
    `INSERT INTO account_transactions (account_id, user_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, 'transfer_out', ?, ?, 'transfer', ?, ?, NOW())`,
    [fromLocked.id, userId || null, amt, fromAfter, toLocked.id, txnDesc(`Transfer to ${toLocked.name}${desc}`)]
  );
  const [inIns] = await conn.query(
    `INSERT INTO account_transactions (account_id, user_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, 'transfer_in', ?, ?, 'transfer', ?, ?, NOW())`,
    [toLocked.id, userId || null, amt, toAfter, fromLocked.id, txnDesc(`Transfer from ${fromLocked.name}${desc}`)]
  );
  const [[outTxn]] = await conn.query('SELECT * FROM account_transactions WHERE id = ? LIMIT 1', [outIns.insertId]);
  const [[inTxn]] = await conn.query('SELECT * FROM account_transactions WHERE id = ? LIMIT 1', [inIns.insertId]);
  const [[fromFresh]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [fromLocked.id]);
  const [[toFresh]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [toLocked.id]);
  return { from_transaction: outTxn, to_transaction: inTxn, from_account: fromFresh, to_account: toFresh };
}

async function getSummary(conn) {
  const [accounts] = await conn.query('SELECT * FROM accounts ORDER BY type, name');
  let totalBalance = 0;
  const byType = {};
  for (const acc of accounts) {
    if (acc.is_active) totalBalance = Math.round((totalBalance + Number(acc.current_balance)) * 100) / 100;
    byType[acc.type] = Math.round(((byType[acc.type] || 0) + Number(acc.current_balance)) * 100) / 100;
  }
  return { total_balance: totalBalance, by_type: byType, accounts: accounts.map(serializeAccount) };
}

// Static routes first so they are not swallowed by /:id.
const PAKISTAN_BANKS = [
  { code: 'meezan', name: 'Meezan Bank', full_name: 'Meezan Bank Limited (Islamic)', type: 'bank', color: '#005b41', icon: 'meezan' },
  { code: 'hbl', name: 'HBL', full_name: 'Habib Bank Limited', type: 'bank', color: '#00835f', icon: 'hbl' },
  { code: 'ubl', name: 'UBL', full_name: 'United Bank Limited', type: 'bank', color: '#00539f', icon: 'ubl' },
  { code: 'mcb', name: 'MCB Bank', full_name: 'Muslim Commercial Bank Limited', type: 'bank', color: '#eb6909', icon: 'mcb' },
  { code: 'alfalah', name: 'Bank Alfalah', full_name: 'Bank Alfalah Limited', type: 'bank', color: '#dc2626', icon: 'alfalah' },
  { code: 'abl', name: 'Allied Bank (ABL)', full_name: 'Allied Bank Limited', type: 'bank', color: '#004b87', icon: 'abl' },
  { code: 'faysal', name: 'Faysal Bank', full_name: 'Faysal Bank Limited (Islamic)', type: 'bank', color: '#1a365d', icon: 'faysal' },
  { code: 'bop', name: 'Bank of Punjab (BOP)', full_name: 'The Bank of Punjab', type: 'bank', color: '#b91c1c', icon: 'bop' },
  { code: 'askari', name: 'Askari Bank', full_name: 'Askari Bank Limited', type: 'bank', color: '#065f46', icon: 'askari' },
  { code: 'scb', name: 'Standard Chartered', full_name: 'Standard Chartered Bank (Pakistan)', type: 'bank', color: '#0284c7', icon: 'scb' },
  { code: 'nbp', name: 'National Bank (NBP)', full_name: 'National Bank of Pakistan', type: 'bank', color: '#047857', icon: 'nbp' },
  { code: 'habibmetro', name: 'Habib Metro', full_name: 'Habib Metropolitan Bank', type: 'bank', color: '#1e40af', icon: 'habibmetro' },
  { code: 'soneri', name: 'Soneri Bank', full_name: 'Soneri Bank Limited', type: 'bank', color: '#ca8a04', icon: 'soneri' },
  { code: 'bankislami', name: 'BankIslami', full_name: 'BankIslami Pakistan Limited', type: 'bank', color: '#0d9488', icon: 'bankislami' },
  { code: 'dib', name: 'Dubai Islamic Bank (DIB)', full_name: 'Dubai Islamic Bank Pakistan', type: 'bank', color: '#854d0e', icon: 'dib' },
  { code: 'albaraka', name: 'Al Baraka Bank', full_name: 'Al Baraka Bank (Pakistan) Limited', type: 'bank', color: '#0284c7', icon: 'albaraka' },
  { code: 'js', name: 'JS Bank', full_name: 'JS Bank Limited', type: 'bank', color: '#0369a1', icon: 'js' },
  { code: 'bok', name: 'Bank of Khyber (BOK)', full_name: 'The Bank of Khyber', type: 'bank', color: '#059669', icon: 'bok' },
  { code: 'sindh', name: 'Sindh Bank', full_name: 'Sindh Bank Limited', type: 'bank', color: '#4338ca', icon: 'sindh' },
  { code: 'ztbl', name: 'ZTBL', full_name: 'Zarai Taraqiati Bank Limited', type: 'bank', color: '#15803d', icon: 'ztbl' },
  { code: 'samba', name: 'Samba Bank', full_name: 'Samba Bank Limited', type: 'bank', color: '#0369a1', icon: 'samba' },
  { code: 'silk', name: 'Silkbank', full_name: 'Silkbank Limited', type: 'bank', color: '#831843', icon: 'silk' },
];

const PAKISTAN_WALLETS = [
  { code: 'jazzcash', name: 'JazzCash', full_name: 'JazzCash Mobile Account (Mobilink Bank)', type: 'mobile_wallet', color: '#dc2626', icon: 'jazzcash' },
  { code: 'easypaisa', name: 'Easypaisa', full_name: 'Easypaisa Digital Account (Telenor Bank)', type: 'mobile_wallet', color: '#16a34a', icon: 'easypaisa' },
  { code: 'sadapay', name: 'SadaPay', full_name: 'SadaPay Business / Personal Wallet', type: 'mobile_wallet', color: '#0d9488', icon: 'sadapay' },
  { code: 'nayapay', name: 'NayaPay', full_name: 'NayaPay Arc / Digital Wallet', type: 'mobile_wallet', color: '#ea580c', icon: 'nayapay' },
  { code: 'upaisa', name: 'UPaisa', full_name: 'UPaisa (U Microfinance Bank)', type: 'mobile_wallet', color: '#f97316', icon: 'upaisa' },
  { code: 'zindigi', name: 'Zindigi', full_name: 'Zindigi Wallet by JS Bank', type: 'mobile_wallet', color: '#7c3aed', icon: 'zindigi' },
  { code: 'raast', name: 'Raast P2M', full_name: 'State Bank of Pakistan Raast', type: 'mobile_wallet', color: '#059669', icon: 'raast' },
];

const PRESET_SEED = [
  { code: 'meezan', name: 'Meezan Bank', bank_name: 'Meezan Bank Limited', type: 'bank', icon: 'meezan', color: '#005b41', notes: 'Primary Islamic bank account' },
  { code: 'hbl', name: 'HBL (Habib Bank)', bank_name: 'Habib Bank Limited', type: 'bank', icon: 'hbl', color: '#00835f', notes: 'Commercial bank account' },
  { code: 'jazzcash', name: 'JazzCash Business', bank_name: 'JazzCash', type: 'mobile_wallet', icon: 'jazzcash', color: '#dc2626', notes: 'Mobile wallet for retail customer transfers' },
  { code: 'easypaisa', name: 'Easypaisa Business', bank_name: 'Easypaisa', type: 'mobile_wallet', icon: 'easypaisa', color: '#16a34a', notes: 'Mobile wallet for digital payments' },
  { code: 'sadapay', name: 'SadaPay Business', bank_name: 'SadaPay', type: 'mobile_wallet', icon: 'sadapay', color: '#0d9488', notes: 'Digital fintech account' },
];

// GET /api/accounts — summary (Laravel returns AccountService::getSummary, not a paginator).
router.get('/', requirePerm('account.view', 'sale-invoice.create', 'sale-invoice.update', 'barcode-pos.view', 'barcode-pos.create', 'purchase-invoice.create', 'purchase-invoice.update', 'payment.create', 'expense.create', 'expense.update'), async (req, res, next) => {
  try {
    const summary = await getSummary(pool);
    if (req.query.active_only === 'true' || req.query.active_only === '1') {
      summary.accounts = summary.accounts.filter((a) => a.is_active);
      summary.total_balance = Math.round(summary.accounts.reduce((s, a) => s + Number(a.current_balance), 0) * 100) / 100;
    }
    res.json(summary);
  } catch (e) { next(e); }
});

// GET /api/accounts/presets
router.get('/presets', requirePerm('account.view'), async (req, res) => {
  res.json({ banks: PAKISTAN_BANKS, wallets: PAKISTAN_WALLETS });
});

// POST /api/accounts/seed-defaults
router.post('/seed-defaults', requirePerm('account.create'), async (req, res, next) => {
  try {
    const seeded = await withTx(async (conn) => {
      const out = [];
      const [[before]] = await conn.query('SELECT COUNT(*) AS n FROM accounts');
      const cashDrawer = await syncCashDrawer(conn);
      const [[after]] = await conn.query('SELECT COUNT(*) AS n FROM accounts');
      if (Number(after.n) > Number(before.n)) out.push(cashDrawer);
      if (req.body && (req.body.include_presets === true || req.body.include_presets === 'true' || req.body.include_presets === 1)) {
        for (const item of PRESET_SEED) {
          const [existing] = await conn.query(
            'SELECT id FROM accounts WHERE code = ? OR (name = ? AND type = ?) LIMIT 1',
            [item.code, item.name, item.type]
          );
          if (!existing.length) {
            const [ins] = await conn.query(
              `INSERT INTO accounts (name, code, icon, color, type, bank_name, account_number, opening_balance, current_balance, is_active, is_default, notes)
               VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 0, 1, 0, ?)`,
              [item.name, item.code, item.icon, item.color, item.type, item.bank_name, item.notes]
            );
            const [[row]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [ins.insertId]);
            out.push(row);
          }
        }
      }
      return out;
    });
    const summary = await getSummary(pool);
    res.json({
      message: seeded.length > 0 ? `Created ${seeded.length} default account(s)` : 'Default Cash in Hand account is ready',
      seeded: seeded.map(serializeAccount),
      summary,
    });
  } catch (e) { next(e); }
});

// POST /api/accounts/transfer
router.post('/transfer', requirePerm('account.transfer', 'account.update'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!data.from_account_id) errors.from_account_id = ['The from account id field is required.'];
    if (!data.to_account_id) errors.to_account_id = ['The to account id field is required.'];
    if (data.from_account_id && data.to_account_id && Number(data.from_account_id) === Number(data.to_account_id)) {
      errors.to_account_id = ['Source and destination accounts must be different.'];
    }
    if (data.amount === undefined || data.amount === null || data.amount === '' || Number(data.amount) < 0.01) {
      errors.amount = ['The amount field is required and must be at least 0.01.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    const [[from]] = await pool.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [data.from_account_id]);
    const [[to]] = await pool.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [data.to_account_id]);
    if (!from || !to) return res.status(404).json({ message: 'Not found' });
    const result = await withTx(async (conn) => transferAccounts(conn, from, to, Number(data.amount), data.notes || null, req.user.id));
    res.json({
      message: `Successfully transferred ${data.amount} from ${from.name} to ${to.name}.`,
      result: {
        from_transaction: serialize(result.from_transaction),
        to_transaction: serialize(result.to_transaction),
        from_account: serializeAccount(result.from_account),
        to_account: serializeAccount(result.to_account),
      },
    });
  } catch (e) {
    if (e.status === 422) return validationError(res, { amount: [e.message] });
    next(e);
  }
});

// POST /api/accounts
router.post('/', requirePerm('account.create'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const errors = {};
    if (!b.name || !String(b.name).trim()) errors.name = ['The name field is required.'];
    if (!ACCOUNT_TYPES.includes(b.type)) errors.type = ['The selected type is invalid.'];
    if (b.opening_balance !== undefined && b.opening_balance !== null && b.opening_balance !== '' && Number(b.opening_balance) < 0) {
      errors.opening_balance = ['The opening balance must be at least 0.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    // R14-BUG-01 (sibling): name is varchar(100), code/icon/color 50,
    // bank_name/account_number 100 — all 500'd on overlong input.
    if (await checkStringLengths(res, 'accounts', {
      name: b.name, code: b.code, icon: b.icon, color: b.color,
      bank_name: b.bank_name, account_number: b.account_number,
    })) return;
    const opening = Math.max(Math.round(Number(b.opening_balance || 0) * 100) / 100, 0);
    let isDefault = !!(b.is_default === true || b.is_default === 'true' || b.is_default === 1 || b.is_default === '1');
    if (b.type === 'cash' && isDefault) {
      const [[existing]] = await pool.query("SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 LIMIT 1");
      if (existing) isDefault = false; // only the primary Cash in Hand account may be the default cash account
    }
    const account = await withTx(async (conn) => {
      const [ins] = await conn.query(
        `INSERT INTO accounts (name, type, code, icon, color, bank_name, account_number, opening_balance, current_balance, is_active, is_default, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [String(b.name).trim(), b.type, b.code || null, b.icon || null, b.color || null,
         b.bank_name || null, b.account_number || null, opening, opening, isDefault ? 1 : 0, b.notes || null]
      );
      const [[row]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [ins.insertId]);
      if (opening > 0) {
        await conn.query(
          `INSERT INTO account_transactions (account_id, user_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
           VALUES (?, ?, 'opening_balance', ?, ?, 'opening_balance', ?, ?, NOW())`,
          [row.id, req.user.id, opening, opening, row.id, `Initial opening balance for ${row.name}`]
        );
      }
      return row;
    });
    res.status(201).json({ message: 'Account created successfully', account: serializeAccount(account) });
  } catch (e) { next(e); }
});

// PUT /api/accounts/:id
router.put('/:id', requirePerm('account.update'), async (req, res, next) => {
  try {
    const [[account]] = await pool.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [req.params.id]);
    if (!account) return res.status(404).json({ message: 'Not found' });
    const b = req.body || {};
    const errors = {};
    if (!b.name || !String(b.name).trim()) errors.name = ['The name field is required.'];
    if (!ACCOUNT_TYPES.includes(b.type)) errors.type = ['The selected type is invalid.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    // R14-BUG-01 (sibling): same per-column check as POST.
    if (await checkStringLengths(res, 'accounts', {
      name: b.name, code: b.code, icon: b.icon, color: b.color,
      bank_name: b.bank_name, account_number: b.account_number,
    })) return;
    const isPrimaryCashDrawer = account.code === 'cash_drawer' || (account.type === 'cash' && !!account.is_default);
    const targetType = isPrimaryCashDrawer ? 'cash' : b.type;
    const targetIsDefault = isPrimaryCashDrawer
      ? true
      : (targetType === 'cash' ? false : (b.is_default !== undefined ? !!b.is_default : !!account.is_default));
    await pool.query(
      `UPDATE accounts SET name = ?, type = ?, code = ?, icon = ?, color = ?, bank_name = ?, account_number = ?, is_active = ?, is_default = ?, notes = ? WHERE id = ?`,
      [String(b.name).trim(), targetType,
       isPrimaryCashDrawer ? 'cash_drawer' : (b.code !== undefined ? (b.code || null) : account.code),
       b.icon !== undefined ? (b.icon || null) : account.icon,
       b.color !== undefined ? (b.color || null) : account.color,
       b.bank_name || null, b.account_number || null,
       isPrimaryCashDrawer ? 1 : (b.is_active !== undefined ? (b.is_active ? 1 : 0) : (account.is_active ? 1 : 0)),
       targetIsDefault ? 1 : 0,
       b.notes !== undefined ? (b.notes || null) : account.notes,
       req.params.id]
    );
    const [[updated]] = await pool.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [req.params.id]);
    res.json({ message: 'Account updated successfully', account: serializeAccount(updated) });
  } catch (e) { next(e); }
});

// DELETE /api/accounts/:id
router.delete('/:id', requirePerm('account.delete', 'account.update'), async (req, res, next) => {
  try {
    const [[account]] = await pool.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [req.params.id]);
    if (!account) return res.status(404).json({ message: 'Not found' });
    if (account.code === 'cash_drawer' || (account.type === 'cash' && !!account.is_default)) {
      return res.status(422).json({ message: 'Cannot delete the default Cash in Hand (Drawer) system account.' });
    }
    if (Math.abs(Number(account.current_balance)) >= 0.01) {
      return res.status(422).json({ message: `Cannot delete an account with a non-zero balance (${Number(account.current_balance).toFixed(2)}). Transfer or withdraw the remaining balance first.` });
    }
    // R18-BUG-02: deleting an account cascade-deletes its
    // account_transactions (audit history destroyed, TB figures rewritten).
    // Block the delete while any transaction history exists; accounts with
    // no history still delete normally.
    const [[txnCount]] = await pool.query('SELECT COUNT(*) AS n FROM account_transactions WHERE account_id = ?', [account.id]);
    if (Number(txnCount.n) > 0) {
      return res.status(422).json({ message: 'Cannot delete this account because it has transaction history.' });
    }
    await withTx(async (conn) => {
      // Null the account on any financial document that references it (only where the column exists).
      const [cols] = await conn.query(
        `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'account_id' AND TABLE_NAME IN ('sale_invoices','purchase_invoices','payments','sale_returns','purchase_returns','expenses')`
      );
      for (const c of cols) {
        await conn.query(`UPDATE \`${c.TABLE_NAME}\` SET account_id = NULL WHERE account_id = ?`, [account.id]);
      }
      await conn.query('DELETE FROM account_transactions WHERE account_id = ?', [account.id]);
      await conn.query('DELETE FROM accounts WHERE id = ?', [account.id]);
    });
    res.json({ message: 'Account deleted successfully.' });
  } catch (e) { next(e); }
});

// GET /api/accounts/:id/transactions
router.get('/:id/transactions', requirePerm('account.view'), async (req, res, next) => {
  try {
    const [[account]] = await pool.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [req.params.id]);
    if (!account) return res.status(404).json({ message: 'Not found' });
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const where = ['at.account_id = ?'];
    const params = [account.id];
    if (req.query.type) { where.push('at.type = ?'); params.push(req.query.type); }
    if (req.query.from_date) { where.push('at.transaction_date >= ?'); params.push(String(req.query.from_date).slice(0, 10)); }
    if (req.query.to_date) {
      const to = new Date(String(req.query.to_date).slice(0, 10) + 'T00:00:00Z');
      to.setUTCDate(to.getUTCDate() + 1);
      where.push('at.transaction_date < ?'); params.push(to.toISOString().slice(0, 10));
    }
    const whereSql = ' WHERE ' + where.join(' AND ');
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM account_transactions at${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT at.*, u.id AS user_id, u.name AS user_name FROM account_transactions at
       LEFT JOIN users u ON u.id = at.user_id${whereSql}
       ORDER BY at.transaction_date DESC, at.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]
    );
    const txns = rows.map((r) => {
      const { user_id, user_name, ...rest } = r;
      return serialize({ ...rest, user: user_id ? { id: user_id, name: user_name } : null });
    });
    res.json({ account: serializeAccount(account), transactions: paginate(req, Number(cnt.n), txns, perPage, page) });
  } catch (e) { next(e); }
});

// POST /api/accounts/:id/adjust
router.post('/:id/adjust', requirePerm('account.adjust', 'account.update'), async (req, res, next) => {
  try {
    const [[account]] = await pool.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [req.params.id]);
    if (!account) return res.status(404).json({ message: 'Not found' });
    const b = req.body || {};
    const errors = {};
    if (!['deposit', 'withdrawal'].includes(b.type)) errors.type = ['The selected type is invalid.'];
    if (b.amount === undefined || b.amount === null || b.amount === '' || Number(b.amount) < 0.01) {
      errors.amount = ['The amount field is required and must be at least 0.01.'];
    }
    if (!b.reason || !String(b.reason).trim()) errors.reason = ['The reason field is required.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const txn = await withTx(async (conn) => adjustAccount(conn, account, b.type, Number(b.amount), String(b.reason).trim(), req.user.id));
    const [[fresh]] = await pool.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [req.params.id]);
    res.json({ message: 'Account adjusted successfully.', transaction: serialize(txn), account: serializeAccount(fresh) });
  } catch (e) {
    if (e.status === 422) return validationError(res, { amount: [e.message] });
    next(e);
  }
});

// Net cash an invoice has actually moved into (+) or out of (-) an account,
// read from the account_transactions log itself (the source of truth).
// receiptRefTypes are the movement refs that invoice wrote, e.g.
// ['sale_invoice', 'sale_invoice_update'] for a sale (deposits in,
// withdrawals out) or ['purchase_invoice', 'purchase_invoice_update']
// for a purchase (callers negate: purchases pay cash out).
// Why the log and not total_receive/total_paid: the row cannot tell a
// split sale's cash leg from its card leg (the legs are not stored), and
// a pre-change invoice never moved cash at all — recomputing from the row
// would over-withdraw the card leg on reverse and withdraw money that was
// never deposited when reversing a pre-change sale. The log holds exactly
// what this code deposited/withdrew, so reverse/delete/PUT deltas are
// exact in all three cases (and 0 for pre-change rows).
async function invoiceCashMoved(conn, accountId, refTypes, refId) {
  const [rows] = await conn.query(
    `SELECT type, COALESCE(SUM(amount), 0) AS s FROM account_transactions
      WHERE account_id = ? AND reference_id = ? AND reference_type IN (${refTypes.map(() => '?').join(',')})
      GROUP BY type`,
    [accountId, refId, ...refTypes]);
  let net = 0;
  for (const r of rows) net += r.type === 'deposit' ? Number(r.s) : -Number(r.s);
  return Math.round(net * 100) / 100;
}

module.exports = router;
// Shared treasury helpers for the accounting + expenses routers (same module, no new files).
module.exports.withTx = withTx;
module.exports.deposit = deposit;
module.exports.withdraw = withdraw;
module.exports.adjustAccount = adjustAccount;
module.exports.transferAccounts = transferAccounts;
module.exports.syncCashDrawer = syncCashDrawer;
module.exports.getDefaultAccount = getDefaultAccount;
module.exports.resolveAccount = resolveAccount;
module.exports.isDefaultCashDrawerAccount = isDefaultCashDrawerAccount;
module.exports.serializeAccount = serializeAccount;
module.exports.getSummary = getSummary;
module.exports.invoiceCashMoved = invoiceCashMoved;
module.exports.METHOD_TYPE_MAP = METHOD_TYPE_MAP;

// Accounts — port of App\Http\Controllers\AccountController + App\Services\AccountService
// (treasury accounts; the default Cash in Hand account is synchronised with
// the open cash-drawer session — see mirrorDrawerMovement below).
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { checkStringLengths } = require('../crud');
const { currentTerminalId, emitActorEvent } = require('../services/actorContext');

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
  // HR historically stored the wallet method as plain 'wallet' while the
  // treasury account type (and every other money path) is 'mobile_wallet'.
  // That mismatch resolved salary/advance wallet payments to no account
  // at all. Normalize the alias everywhere instead of inventing a type.
  wallet: 'mobile_wallet',
  cheque: 'bank',
  other: 'other',
};

function normalizePaymentMethod(method) {
  const m = String(method || 'cash').trim().toLowerCase();
  return m === 'wallet' ? 'mobile_wallet' : m;
}

function accountValidationError(message) {
  return Object.assign(new Error(message), {
    status: 422,
    errors: { account_id: [message] },
  });
}

const ACCOUNT_TYPES = ['cash', 'bank', 'card', 'mobile_wallet', 'other'];

function isDefaultCashDrawerAccount(account) {
  return !!account && account.type === 'cash' && !!account.is_default;
}

// Pre-shift drawer prompt (Malik 2026-12-18): editing a bill from before
// the current shift asks "Update Cash Drawer?" — "No, Keep Drawer As-Is"
// sends update_drawer:false (returns/purchase also
// update_drawer_if_pre_shift:false). The server ignored the flag, so No
// still moved Cash in Hand and the drawer. Explicit false on either key
// means: save the edit, but post NO movement on any cash account for it
// (Cash in Hand and the open drawer session stay exactly as they were;
// non-cash legs still move). Absent/true keeps the normal single delta.
// The account_transactions log then still holds the amount actually
// moved, so a later edit/reverse settles against real cash, once.
function keepDrawerAsIs(body) {
  const isNo = (v) => v === false || v === 0 || v === 'false' || v === '0';
  return !!body && (isNo(body.update_drawer) || isNo(body.update_drawer_if_pre_shift));
}

function boolify(row, fields) {
  if (!row) return row;
  for (const f of fields) if (row[f] !== undefined && row[f] !== null) row[f] = !!row[f];
  return row;
}

function serializeAccount(row) {
  const { default_cash_guard, ...rest } = row || {};
  return serialize(boolify({ ...rest }, ['is_active', 'is_default']));
}

// ---- Duplicate default Cash in Hand heal (Lane A, 2026-12-12) ----
// Malik's live DB held TWO type='cash' AND is_default=1 accounts (both
// labelled Default + Auto-synced, balances split -31,272.50 / +2,994.64).
// How a second default could appear: nothing enforced uniqueness — the
// AccountsModal preset directory offers 'Cash in Hand (Drawer)'
// (code 'cash_drawer') as an addable account, POST /accounts accepted a
// second cash_drawer code, and PUT /accounts/:id then treated ANY
// code='cash_drawer' row as the primary and forced is_default=1 on it.
// syncCashDrawer below also raced: two concurrent ensures on an empty
// accounts table could both insert (no unique guard in either dialect).
// Money paths then picked one duplicate (LIMIT 1, no ORDER BY) while the
// UI labelled both auto-synced, so balances silently split.
//
// Heal: merge every extra default-cash account into the oldest one
// (canonical) WITHOUT losing money — balances are summed onto the
// canonical row, every account_id reference (documents + the
// account_transactions ledger, so invoice reversals still read the exact
// moved amounts) is repointed to it, and the duplicate row is retained
// (never deleted) at balance 0, demoted, deactivated and renamed
// code='cash_drawer_merged_<id>' with an explanatory note. One audited
// zero-amount 'merge' ledger row per duplicate records what was folded
// in (zero amount so ledger-sum checks are untouched; the repointed
// history itself carries the money). Historical balance_after values on
// repointed rows keep their original per-account figures.
// Must run inside a transaction. Returns the canonical row or null.
const ACCOUNT_ID_TABLES = [
  'sale_invoices', 'purchase_invoices', 'sale_returns', 'purchase_returns',
  'payments', 'expenses', 'journal_entries', 'employee_advances',
  'payroll_items', 'account_transactions',
  // Manual-ledger treasury rows (2026-12-17) carry account_id too: if
  // they are not repointed, a later edit/delete reversal posts against
  // the merged-away duplicate instead of the canonical Cash in Hand.
  'customer_ledgers', 'supplier_ledgers',
];
async function mergeDuplicateDefaultCashAccounts(conn, userId = null) {
  const [defaults] = await conn.query(
    "SELECT * FROM accounts WHERE type = 'cash' AND is_default = 1 ORDER BY id ASC FOR UPDATE"
  );
  if (defaults.length <= 1) return defaults[0] || null;
  const [canonical, ...duplicates] = defaults;
  const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
  let mergedBalance = r2(canonical.current_balance);
  for (const dup of duplicates) mergedBalance = r2(mergedBalance + r2(dup.current_balance));

  const [cols] = await conn.query(
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'account_id' AND TABLE_NAME IN (${ACCOUNT_ID_TABLES.map((t) => `'${t}'`).join(',')})`
  );
  const tables = cols.map((c) => c.TABLE_NAME);
  for (const dup of duplicates) {
    for (const table of tables) {
      await conn.query(`UPDATE \`${table}\` SET account_id = ? WHERE account_id = ?`, [canonical.id, dup.id]);
    }
    // Transfer counterpart references point at the other account's id.
    await conn.query(
      "UPDATE account_transactions SET reference_id = ? WHERE reference_type = 'transfer' AND reference_id = ?",
      [canonical.id, dup.id]
    );
  }
  await conn.query('UPDATE accounts SET current_balance = ? WHERE id = ?', [mergedBalance, canonical.id]);
  for (const dup of duplicates) {
    await conn.query(
      `INSERT INTO account_transactions (account_id, user_id, terminal_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
       VALUES (?, ?, ?, 'merge', 0, ?, 'cash_account_merge', ?, ?, NOW())`,
      [canonical.id, userId || null, currentTerminalId(), mergedBalance, dup.id,
       txnDesc(`Merged duplicate Cash in Hand account #${dup.id} (${dup.name}, balance ${r2(dup.current_balance).toFixed(2)}) into #${canonical.id}; references repointed, duplicate retained inactive at 0`)]
    );
    const notes = [dup.notes,
      `Merged into Cash in Hand account #${canonical.id} (duplicate default cash account heal); balance ${r2(dup.current_balance).toFixed(2)} folded into the canonical account, history repointed there.`]
      .filter((n) => n && String(n).trim() !== '').join('\n');
    await conn.query(
      'UPDATE accounts SET is_default = 0, is_active = 0, current_balance = 0, code = ?, notes = ? WHERE id = ?',
      [`cash_drawer_merged_${dup.id}`, notes, dup.id]
    );
  }
  if (canonical.code !== 'cash_drawer') {
    await conn.query("UPDATE accounts SET code = 'cash_drawer' WHERE id = ?", [canonical.id]);
    canonical.code = 'cash_drawer';
  }
  canonical.current_balance = mergedBalance;
  return canonical;
}

// Ensure the default Cash in Hand (Drawer) account exists (AccountService::syncCashDrawerBalance).
// Idempotent: heals duplicate defaults first, and a concurrent ensure
// that loses the insert race (unique guard) re-reads the winner's row.
async function syncCashDrawer(conn) {
  // Pool callers (e.g. reconciliation-check GET) get their own transaction
  // so the duplicate heal is atomic; transaction callers join theirs.
  if (conn && typeof conn.getConnection === 'function') {
    return withTx((tx) => syncCashDrawer(tx));
  }
  const healed = await mergeDuplicateDefaultCashAccounts(conn);
  if (healed) {
    if (Number(healed.opening_balance) !== 0) {
      await conn.query('UPDATE accounts SET opening_balance = 0 WHERE id = ?', [healed.id]);
      healed.opening_balance = '0.00';
    }
    return healed;
  }
  const [anyCash] = await conn.query("SELECT * FROM accounts WHERE type = 'cash' ORDER BY id ASC LIMIT 1");
  if (anyCash.length) return anyCash[0];
  try {
    const [ins] = await conn.query(
      `INSERT INTO accounts (name, type, code, icon, color, opening_balance, current_balance, is_active, is_default, notes)
       VALUES ('Cash in Hand (Drawer)', 'cash', 'cash_drawer', 'drawer', '#10b981', 0, 0, 1, 1, 'Primary cash counter / drawer balance')`
    );
    const [created] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [ins.insertId]);
    return created[0];
  } catch (e) {
    if (e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062 || /unique|constraint/i.test(String(e.message || '')))) {
      const [rows] = await conn.query(
        "SELECT * FROM accounts WHERE type = 'cash' AND is_default = 1 ORDER BY id ASC LIMIT 1"
      );
      if (rows.length) return rows[0];
    }
    throw e;
  }
}

async function getDefaultAccount(conn, method = 'cash') {
  const normalized = normalizePaymentMethod(method);
  const type = METHOD_TYPE_MAP[normalized];
  if (!type) return null;
  if (type === 'cash') {
    // Cash is always the one canonical Cash in Hand (Drawer) account.
    const canonical = await syncCashDrawer(conn);
    if (canonical) return canonical;
  }
  const [rows] = await conn.query(
    'SELECT * FROM accounts WHERE is_active = 1 AND type = ? AND is_default = 1 ORDER BY id ASC LIMIT 1',
    [type]
  );
  if (rows.length) return rows[0];
  const [any] = await conn.query(
    'SELECT * FROM accounts WHERE is_active = 1 AND type = ? ORDER BY id ASC LIMIT 1',
    [type]
  );
  if (any.length) return any[0];
  // A non-cash method with no matching account has NO default. The old
  // code fell back to Cash in Hand here, so a bank/wallet/card expense
  // with no such account silently drained the drawer.
  return null;
}

// Strict method<->account resolution for expenses and HR money.
// - cash: the supplied account_id is ignored entirely (a stale bank id
//   left in a form must not charge the bank for a cash payment); the
//   canonical Cash in Hand account is always used.
// - non-cash with an explicit account_id: it must exist, be active and
//   be of the type the method maps to, else 422.
// - non-cash without one: the default matching account (is_default
//   first, then the first active matching account) — never cash. With
//   no matching account at all this 422s rather than guessing.
async function resolveMethodAccount(conn, accountId, method, options = {}) {
  const normalized = normalizePaymentMethod(method);
  const type = METHOD_TYPE_MAP[normalized];
  if (!type) {
    throw Object.assign(new Error(`The selected payment method (${method}) is invalid.`), {
      status: 422,
      errors: { payment_method: ['The selected payment method is invalid.'] },
    });
  }
  if (normalized === 'cash') {
    const canonical = await getDefaultAccount(conn, 'cash');
    if (!canonical) throw accountValidationError('Cash in Hand account is not available. Please set up the Cash in Hand (Drawer) account.');
    return canonical;
  }
  if (accountId) {
    const [rows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
    if (!rows.length) {
      throw accountValidationError(`The selected account (${accountId}) does not exist.`);
    }
    const account = rows[0];
    if (!account.is_active) {
      throw accountValidationError(`The selected account (${account.name}) is inactive. Please select an active ${type} account.`);
    }
    if (account.type !== type) {
      throw accountValidationError(
        `The selected account (${account.name}) is a ${account.type} account and does not match the ${normalized} payment method. Please select a ${type} account.`);
    }
    return account;
  }
  if (options.allowDefault === false) {
    throw accountValidationError(`A ${normalized} payment must name the account it moves on. Please select the account.`);
  }
  const fallback = await getDefaultAccount(conn, normalized);
  if (!fallback) {
    throw accountValidationError(
      `No active ${type} account is available for a ${normalized} payment. Please create or select a ${type} account first.`);
  }
  return fallback;
}

async function resolveAccount(conn, accountId, fallbackMethod = 'cash') {
  if (accountId) {
    const [rows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
    if (rows.length) return rows[0];
  }
  return getDefaultAccount(conn, fallbackMethod);
}

// SQ10-BUG-01: a settled non-cash purchase payment (bank_transfer, card,
// mobile_wallet, other) must move money out of the account the operator
// names — exactly like a paid cash purchase moves Cash in Hand — and never
// out of an arbitrary account. The account must be named explicitly and
// must exist; with no (or a nonexistent) account_id the create/receive
// 422s and the whole transaction rolls back. There is deliberately no
// default-account fallback here: unlike cheque clearance
// (resolveChequeAccount, SQ1-BUG-04) there is no "single configured
// default" — the PI already carries the account the operator chose, and
// silently picking a bank would hide which account was charged. Cash
// keeps resolveAccount (the single Cash in Hand drawer). Cheques never
// move at PI level: a cheque moves money only once cleared (see
// services/payments.js isCashEffective), and a PI carries no clearance
// lifecycle — a cheque PI stays unmoved, as a cheque sale does.
const SETTLED_NONCASH_METHODS = ['bank_transfer', 'card', 'mobile_wallet', 'wallet', 'other'];
const PI_METHOD_LABELS = {
  cash: 'Cash',
  bank_transfer: 'Bank transfer',
  card: 'Card',
  mobile_wallet: 'Mobile wallet',
  wallet: 'Mobile wallet',
  cheque: 'Cheque',
  other: 'Other',
};
function piMethodLabel(method) {
  return PI_METHOD_LABELS[method] || 'Cash';
}

// Explicit non-cash account named by the operator: must exist, be active
// and match the method's account type. Accepting any account here let a
// bank_transfer charge Cash in Hand (or a wallet charge a bank) while the
// document claimed the other method.
async function resolveExplicitMethodAccount(conn, accountId, method) {
  const normalized = normalizePaymentMethod(method);
  if (!accountId) {
    throw accountValidationError(
      `A ${piMethodLabel(normalized).toLowerCase()} payment must name the account it moves on. Please select the account.`);
  }
  return resolveMethodAccount(conn, accountId, normalized, { allowDefault: false });
}

async function resolvePurchasePaymentAccount(conn, accountId, method) {
  const normalized = normalizePaymentMethod(method);
  // Cash always moves the canonical Cash in Hand, whatever stale
  // account_id the form still carries.
  if (normalized === 'cash') return resolveMethodAccount(conn, null, 'cash');
  if (!SETTLED_NONCASH_METHODS.includes(normalized)) return null;
  return resolveExplicitMethodAccount(conn, accountId, normalized);
}

// SQ14-BUG-01: a settled non-cash *payment* (bank_transfer, card,
// mobile_wallet, other) must move money on the account the operator names
// — exactly like the PI path (resolvePurchasePaymentAccount, SQ10-BUG-01).
// The account must be named explicitly and must exist; with no (or a
// nonexistent) account_id the payment/settle 422s and the whole transaction
// rolls back. Deliberately no default-account fallback: silently picking a
// bank would hide which account was charged. Cash keeps resolveAccount
// (the single Cash in Hand drawer); cheques keep resolveChequeAccount
// (SQ1-BUG-04). credit_note never reaches here (isMoneyEffective excludes it).
async function resolvePaymentAccount(conn, accountId, method) {
  const normalized = normalizePaymentMethod(method);
  if (normalized === 'cash') return resolveMethodAccount(conn, null, 'cash');
  if (normalized === 'cheque') return resolveChequeAccount(conn, accountId);
  if (!SETTLED_NONCASH_METHODS.includes(normalized)) return null;
  return resolveExplicitMethodAccount(conn, accountId, normalized);
}

// Non-cash *sales* (Malik's decision 2026-12-04, dedicated fix run): a
// settled non-cash sale (bank_transfer, card, mobile_wallet, other) must
// move money into the account the operator names — exactly like the PI
// path (resolvePurchasePaymentAccount, SQ10-BUG-01) and the payments path
// (resolvePaymentAccount, SQ14-BUG-01). The account must be named
// explicitly and must exist; with no (or a nonexistent) account_id the
// create/PUT 422s and the whole transaction rolls back. Deliberately no
// default-bank fallback: silently picking a bank would hide which account
// was credited. Cash keeps resolveAccount (the single Cash in Hand drawer,
// or the sale's explicit cash account). Cheques never move at sale level
// until cleared (POST /sale-invoices/:id/cheque-status, mirroring the PI
// clearance route, SQ11-BUG-03); credit_note never moves.
async function resolveSalePaymentAccount(conn, accountId, method) {
  const normalized = normalizePaymentMethod(method);
  if (normalized === 'cash') return resolveMethodAccount(conn, null, 'cash');
  if (!SETTLED_NONCASH_METHODS.includes(normalized)) return null;
  return resolveExplicitMethodAccount(conn, accountId, normalized);
}

// The account a PI's paid money actually lives on, for reverse/delete/PUT:
// the stored account_id resolved by the PI's own method. A legacy PI that
// never moved money (a pre-SQ10-BUG-01 bank PI, or a cheque PI) resolves
// tolerantly — the account_transactions log read on that account is 0, so
// the reversal deposits nothing back, exactly as before.
async function resolveInvoiceMoneyAccount(conn, invoice) {
  const method = invoice.payment_method || 'cash';
  try {
    const acc = await resolvePurchasePaymentAccount(conn, invoice.account_id || null, method);
    if (acc) return acc;
  } catch (_) { /* legacy unresolvable PI: fall through to the log-safe fallback */ }
  return resolveAccount(conn, invoice.account_id || null, 'cash');
}

// SQ1-BUG-04: a cheque clearance must NEVER land in an arbitrary bank
// account. With no explicit account_id, only a single *configured* default
// bank account (is_default = 1) may be used; otherwise the caller must
// supply one (422). This matches the go-live rule: configure exactly one
// intended default bank account, or none.
async function resolveChequeAccount(conn, accountId) {
  if (accountId) {
    // An explicitly named cheque account must be an active bank account;
    // a stale cash/wallet id (or a deleted account) 422s instead of
    // quietly clearing into whatever it points at / the default bank.
    return resolveMethodAccount(conn, accountId, 'cheque', { allowDefault: false });
  }
  const [defaults] = await conn.query(
    "SELECT * FROM accounts WHERE is_active = 1 AND type = 'bank' AND is_default = 1"
  );
  if (defaults.length === 1) return defaults[0];
  throw Object.assign(
    new Error('No default bank account is configured for cheque clearance. Please select the bank account for this cheque.'),
    { status: 422 }
  );
}

// ---- Cash in Hand <-> cash drawer synchronisation (Malik, 2026-12-12) ----
// One cash truth: the default Cash in Hand account and the ONE shop-wide
// cash-drawer session (Malik, 2026-12-12: "one shop wide session" — there
// is one physical drawer, so there is one open session for the whole shop,
// whoever opened it; every user's cash movements mirror into it) are the
// same physical cash, so every movement of that account
// mirrors into the open drawer session exactly once, inside the same
// transaction. This is the single choke point — sale/purchase invoices,
// payments, expenses, returns, journals, adjustments and transfers all
// post through deposit()/withdraw()/adjustAccount()/transferAccounts()
// below, so none of them can move Cash in Hand without moving the drawer
// (the reported bug: a purchase invoice took Cash in Hand negative while
// the drawer never moved). Drawer-originated movements (manual cash in/out,
// session open/close alignment) post back through deposit()/withdraw() with
// cash_drawer_* reference types; open/close/reconcile alignments are NOT
// mirrored (they align the account TO the drawer — mirroring them would
// double-count). With no session open the account still moves; the next
// session open aligns the account to the counted opening float, so no cash
// is lost or double-counted. A pre-existing divergence (sessions opened
// before this sync existed) is healed with one audited cash_drawer_sync
// drawer transaction, never by rewriting history.
const DRAWER_IN_TYPES = ['cash_sale', 'customer_payment', 'purchase_return', 'cash_in'];
const DRAWER_OUT_TYPES = ['cash_purchase', 'cash_return', 'supplier_payment', 'expense', 'cash_out'];
const MIRROR_SKIP_REF_TYPES = ['cash_drawer_open', 'cash_drawer_close', 'cash_drawer_reconcile', 'opening_balance'];

function drawerTypeFor(direction, refType) {
  const ref = String(refType || '');
  if (direction === 'in') {
    if (ref.startsWith('sale_invoice') && !ref.includes('reversal') && !ref.includes('deletion')) return 'cash_sale';
    if (ref === 'customer_payment') return 'customer_payment';
    if (ref.startsWith('purchase_return') || ref.startsWith('purchase_invoice')) return 'purchase_return';
    return 'cash_in';
  }
  if (ref.startsWith('purchase_invoice')) return 'cash_purchase';
  if (ref === 'supplier_payment') return 'supplier_payment';
  if (ref.startsWith('sale_return') || ref.startsWith('sale_invoice')) return 'cash_return';
  if (ref.endsWith('Expense')) return 'expense';
  return 'cash_out';
}

async function drawerExpected(conn, session) {
  const [rows] = await conn.query(
    `SELECT
       COALESCE(SUM(CASE WHEN type IN (${DRAWER_IN_TYPES.map(() => '?').join(',')}) THEN amount ELSE 0 END), 0) AS cash_in,
       COALESCE(SUM(CASE WHEN type IN (${DRAWER_OUT_TYPES.map(() => '?').join(',')}) THEN amount ELSE 0 END), 0) AS cash_out
     FROM cash_drawer_transactions WHERE session_id = ?`,
    [...DRAWER_IN_TYPES, ...DRAWER_OUT_TYPES, session.id]);
  return Math.round((Number(session.opening_balance || 0) + Number(rows[0].cash_in) - Number(rows[0].cash_out)) * 100) / 100;
}

async function openDrawerSessions(conn) {
  const [rows] = await conn.query(
    "SELECT * FROM cash_drawer_sessions WHERE status = 'open' ORDER BY opened_at ASC, id ASC");
  return rows;
}

// ONE shop-wide drawer session (Malik, 2026-12-12). Returns the single
// open session, or null. Databases that already hold several open sessions
// (per-user sessions from before this rule) heal deterministically on any
// drawer access: the OLDEST open session becomes the shop session; every
// later one is auto-closed at its recalculated expected balance
// (difference 0, explanatory note appended). Their recorded movements are
// never moved or rewritten — they stay in that session's history — and the
// shop session then heals to the Cash in Hand truth via the audited
// cash_drawer_sync row (alignDrawerToCashInHand / mirror pre-heal), so no
// cash is lost or double-counted. Must run inside a transaction.
async function ensureShopDrawerSession(conn) {
  const open = await openDrawerSessions(conn);
  if (!open.length) return null;
  const [shop, ...extras] = open;
  for (const extra of extras) {
    const expected = await drawerExpected(conn, extra);
    const notes = [extra.notes,
      `Auto-closed: one shop-wide drawer session (merged into session #${shop.id}); movements retained in this session's history.`]
      .filter((n) => n && String(n).trim() !== '').join('\n');
    await conn.query(
      `UPDATE cash_drawer_sessions
       SET status = 'closed', closed_at = NOW(), closing_balance_expected = ?,
           closing_balance_actual = ?, difference = 0, notes = ?
       WHERE id = ? AND status = 'open'`,
      [expected, expected, notes, extra.id]);
  }
  return shop;
}

// Heal a pre-sync divergence between the shop session and Cash in Hand
// with one audited drawer transaction. No-op when balanced or when no
// session is open (closed history is never rewritten).
async function alignDrawerToCashInHand(conn, session, userId) {
  const shop = await ensureShopDrawerSession(conn);
  if (!shop) return 0;
  session = shop;
  const cashAccount = await getCashInHandAccount(conn);
  if (!cashAccount) return 0;
  const expected = await drawerExpected(conn, session);
  const diff = Math.round((Number(cashAccount.current_balance) - expected) * 100) / 100;
  if (Math.abs(diff) < 0.01) return 0;
  await conn.query(
    `INSERT INTO cash_drawer_transactions (session_id, user_id, terminal_id, type, amount, reference_type, reference_id, notes)
     VALUES (?, ?, ?, ?, ?, 'cash_drawer_sync', NULL, 'Synchronised with Cash in Hand')`,
    [session.id, userId || null, currentTerminalId(), diff > 0 ? 'cash_in' : 'cash_out', Math.abs(diff)]);
  const newExpected = Math.round((expected + diff) * 100) / 100;
  await conn.query('UPDATE cash_drawer_sessions SET closing_balance_expected = ? WHERE id = ?',
    [newExpected, session.id]);
  return diff;
}

// The Cash in Hand account row (default cash account, else first cash
// account) without syncCashDrawer's opening-balance mutation — safe for
// read paths. Null when no cash account exists yet.
async function getCashInHandAccount(conn) {
  const [rows] = await conn.query(
    "SELECT * FROM accounts WHERE type = 'cash' AND is_default = 1 ORDER BY id ASC LIMIT 1");
  if (rows.length) return rows[0];
  const [anyCash] = await conn.query("SELECT * FROM accounts WHERE type = 'cash' ORDER BY id ASC LIMIT 1");
  return anyCash[0] || null;
}

// Mirror one Cash in Hand movement into the one shop-wide drawer session
// (whoever opened it, whoever is acting). balanceBefore is the account
// balance before this movement, used to heal any pre-existing divergence
// first (audited cash_drawer_sync row) so the session and the account
// agree before and after the movement.
async function mirrorDrawerMovement(conn, { accountRow, direction, amount, refType, refId, description, userId, balanceBefore, drawerRefType, drawerRefId }) {
  if (!accountRow || accountRow.type !== 'cash') return null;
  if (MIRROR_SKIP_REF_TYPES.includes(String(refType || ''))) return null;
  const cashAccount = await getCashInHandAccount(conn);
  if (!cashAccount || Number(cashAccount.id) !== Number(accountRow.id)) return null;
  const session = await ensureShopDrawerSession(conn);
  if (!session) return null;
  if (balanceBefore !== undefined && balanceBefore !== null) {
    const expected = await drawerExpected(conn, session);
    const diff = Math.round((Number(balanceBefore) - expected) * 100) / 100;
    if (Math.abs(diff) >= 0.01) {
      await conn.query(
        `INSERT INTO cash_drawer_transactions (session_id, user_id, terminal_id, type, amount, reference_type, reference_id, notes)
         VALUES (?, ?, ?, ?, ?, 'cash_drawer_sync', NULL, 'Synchronised with Cash in Hand')`,
        [session.id, userId || null, currentTerminalId(), diff > 0 ? 'cash_in' : 'cash_out', Math.abs(diff)]);
    }
  }
  const isManual = String(refType || '') === 'cash_drawer_manual';
  const [ins] = await conn.query(
    `INSERT INTO cash_drawer_transactions (session_id, user_id, terminal_id, type, amount, reference_type, reference_id, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [session.id, userId || null, currentTerminalId(), drawerTypeFor(direction, refType), amount,
     drawerRefType !== undefined ? drawerRefType : (isManual ? 'manual' : (refType || null)),
     drawerRefId !== undefined ? drawerRefId : (isManual ? null : (refId || null)),
     txnDesc(description || '') || null]);
  const expected = await drawerExpected(conn, session);
  await conn.query('UPDATE cash_drawer_sessions SET closing_balance_expected = ? WHERE id = ?',
    [expected, session.id]);
  return ins.insertId;
}

// Deposit into an account inside an existing transaction (locks the row).
async function deposit(conn, account, amount, refType, refId, description, userId) {
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0)) throw Object.assign(new Error('Deposit amount must be greater than zero.'), { status: 422 });
  const [locked] = await conn.query('SELECT * FROM accounts WHERE id = ? FOR UPDATE', [account.id]);
  const row = locked[0];
  const balanceBefore = Math.round(Number(row.current_balance) * 100) / 100;
  const newBalance = Math.round((balanceBefore + amt) * 100) / 100;
  await conn.query('UPDATE accounts SET current_balance = ? WHERE id = ?', [newBalance, row.id]);
  const [ins] = await conn.query(
    `INSERT INTO account_transactions (account_id, user_id, terminal_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, ?, 'deposit', ?, ?, ?, ?, ?, NOW())`,
    [row.id, userId || null, currentTerminalId(), amt, newBalance, refType, refId || null, txnDesc(description || `Deposit to ${row.name}`)]
  );
  await mirrorDrawerMovement(conn, {
    accountRow: row, direction: 'in', amount: amt, refType, refId,
    description: description || `Deposit to ${row.name}`, userId, balanceBefore,
  });
  const [txn] = await conn.query('SELECT * FROM account_transactions WHERE id = ? LIMIT 1', [ins.insertId]);
  return txn[0];
}

// Withdraw from an account inside an existing transaction (locks the row).
// allowNegative (Malik, 2026-12-12): purchase-invoice saving and cash
// supplier payments must not hit a snag when Cash in Hand is low — the
// drawer may go negative (the shop may hold stored cash to introduce
// later). Callers opt in explicitly and only for cash accounts; every
// other caller (bank/wallet/card/cheque, expenses, returns, adjustments,
// transfers, journal) keeps the overdraw guard.
async function withdraw(conn, account, amount, refType, refId, description, userId, options = {}) {
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0)) throw Object.assign(new Error('Withdrawal amount must be greater than zero.'), { status: 422 });
  const [locked] = await conn.query('SELECT * FROM accounts WHERE id = ? FOR UPDATE', [account.id]);
  const row = locked[0];
  const currentBal = Math.round(Number(row.current_balance) * 100) / 100;
  // allowNegative is a physical-cash rule only; it can never authorise
  // overdrawing a bank/wallet/card account, whatever the caller passed.
  if (!(options.allowNegative && row.type === 'cash') && currentBal < amt - 0.001) {
    throw Object.assign(
      new Error(`Insufficient balance in ${row.name} (available: ${currentBal.toFixed(2)}, requested: ${amt.toFixed(2)}).`),
      { status: 422 }
    );
  }
  const newBalance = Math.round((currentBal - amt) * 100) / 100;
  await conn.query('UPDATE accounts SET current_balance = ? WHERE id = ?', [newBalance, row.id]);
  const [ins] = await conn.query(
    `INSERT INTO account_transactions (account_id, user_id, terminal_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, ?, 'withdrawal', ?, ?, ?, ?, ?, NOW())`,
    [row.id, userId || null, currentTerminalId(), amt, newBalance, refType, refId || null, txnDesc(description || `Withdrawal from ${row.name}`)]
  );
  await mirrorDrawerMovement(conn, {
    accountRow: row, direction: 'out', amount: amt, refType, refId,
    description: description || `Withdrawal from ${row.name}`, userId, balanceBefore: currentBal,
  });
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
    `INSERT INTO account_transactions (account_id, user_id, terminal_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, ?, 'adjustment', ?, ?, 'manual', NULL, ?, NOW())`,
    [row.id, userId || null, currentTerminalId(), amt, newBalance, txnDesc(desc)]
  );
  await mirrorDrawerMovement(conn, {
    accountRow: row, direction: type === 'deposit' ? 'in' : 'out', amount: amt,
    refType: 'account_adjustment', refId: ins.insertId, description: desc, userId,
    balanceBefore: currentBal,
  });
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
    `INSERT INTO account_transactions (account_id, user_id, terminal_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, ?, 'transfer_out', ?, ?, 'transfer', ?, ?, NOW())`,
    [fromLocked.id, userId || null, currentTerminalId(), amt, fromAfter, toLocked.id, txnDesc(`Transfer to ${toLocked.name}${desc}`)]
  );
  const [inIns] = await conn.query(
    `INSERT INTO account_transactions (account_id, user_id, terminal_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, ?, 'transfer_in', ?, ?, 'transfer', ?, ?, NOW())`,
    [toLocked.id, userId || null, currentTerminalId(), amt, toAfter, fromLocked.id, txnDesc(`Transfer from ${fromLocked.name}${desc}`)]
  );
  const [[outTxn]] = await conn.query('SELECT * FROM account_transactions WHERE id = ? LIMIT 1', [outIns.insertId]);
  const [[inTxn]] = await conn.query('SELECT * FROM account_transactions WHERE id = ? LIMIT 1', [inIns.insertId]);
  // A transfer touching Cash in Hand moves physical drawer cash too.
  await mirrorDrawerMovement(conn, {
    accountRow: fromLocked, direction: 'out', amount: amt, refType: 'account_transfer',
    refId: outIns.insertId, description: `Transfer to ${toLocked.name}${desc}`, userId,
    balanceBefore: fromBal,
  });
  await mirrorDrawerMovement(conn, {
    accountRow: toLocked, direction: 'in', amount: amt, refType: 'account_transfer',
    refId: inIns.insertId, description: `Transfer from ${fromLocked.name}${desc}`, userId,
    balanceBefore: Math.round(Number(toLocked.current_balance) * 100) / 100,
  });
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
router.get('/', requirePerm('account.view', 'sale-invoice.create', 'sale-invoice.update', 'barcode-pos.view', 'barcode-pos.create', 'purchase-invoice.create', 'purchase-invoice.update', 'payment.create', 'expense.create', 'expense.update', 'zakat.view', 'zakat.manage'), async (req, res, next) => {
  try {
    // Heal duplicate default Cash in Hand accounts on sight (the accounts
    // screen is where the split balances show); no-op when there is one.
    await withTx((conn) => mergeDuplicateDefaultCashAccounts(conn, req.user.id));
    const summary = await getSummary(pool);
    if (req.query.active_only === 'true' || req.query.active_only === '1') {
      summary.accounts = summary.accounts.filter((a) => a.is_active);
      summary.total_balance = Math.round(summary.accounts.reduce((s, a) => s + Number(a.current_balance), 0) * 100) / 100;
    }
    // SQ7-BUG-05 sweep: ?search= was silently ignored. Match account name,
    // bank, or account number (in-memory, like the active_only filter).
    if (String(req.query.search || '').trim() !== '') {
      const s = String(req.query.search).trim().toLowerCase();
      summary.accounts = summary.accounts.filter((a) =>
        String(a.name || '').toLowerCase().includes(s)
        || String(a.bank_name || a.bank || '').toLowerCase().includes(s)
        || String(a.account_number || '').toLowerCase().includes(s));
      summary.total_balance = Math.round(summary.accounts.reduce((t, a) => t + Number(a.current_balance), 0) * 100) / 100;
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
    // The cash_drawer code is the system Cash in Hand account: a second
    // row carrying it (e.g. re-adding the preset) is how duplicate
    // defaults were born. Refuse it and point at the existing account.
    if (String(b.code || '').trim() === 'cash_drawer') {
      const [[existingDrawer]] = await pool.query("SELECT id FROM accounts WHERE code = 'cash_drawer' ORDER BY id ASC LIMIT 1");
      if (existingDrawer) {
        return validationError(res, { code: ['Cash in Hand (Drawer) already exists as a system account; it cannot be added again.'] });
      }
    }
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
          `INSERT INTO account_transactions (account_id, user_id, terminal_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
           VALUES (?, ?, ?, 'opening_balance', ?, ?, 'opening_balance', ?, ?, NOW())`,
          [row.id, req.user.id, currentTerminalId(), opening, opening, row.id, `Initial opening balance for ${row.name}`]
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
    // Only the actual default cash account is primary. Treating any
    // code='cash_drawer' row as primary (the old rule) forced
    // is_default=1 onto a duplicate preset row, creating two defaults.
    const isPrimaryCashDrawer = account.type === 'cash' && !!account.is_default;
    const targetType = isPrimaryCashDrawer ? 'cash' : b.type;
    const targetIsDefault = isPrimaryCashDrawer
      ? true
      : (targetType === 'cash' ? false : (b.is_default !== undefined ? !!b.is_default : !!account.is_default));
    if (!isPrimaryCashDrawer && String(b.code || '').trim() === 'cash_drawer') {
      const [[existingDrawer]] = await pool.query("SELECT id FROM accounts WHERE code = 'cash_drawer' AND id != ? ORDER BY id ASC LIMIT 1", [account.id]);
      if (existingDrawer) {
        return validationError(res, { code: ['Cash in Hand (Drawer) already exists as a system account; its code cannot be reused.'] });
      }
    }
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
    const txn = await withTx(async (conn) => {
      const t = await adjustAccount(conn, account, b.type, Number(b.amount), String(b.reason).trim(), req.user.id);
      await emitActorEvent(conn, {
        action: 'account_adjustment', entityType: 'account', entityId: account.id,
        detail: { type: b.type, amount: Number(b.amount), reason: String(b.reason).trim(), transaction_id: t.id },
      });
      return t;
    });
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
async function invoiceCashMoved(conn, accountId, refTypes, refId, options = {}) {
  const [rows] = await conn.query(
    `SELECT type, COALESCE(SUM(amount), 0) AS s FROM account_transactions
      WHERE account_id = ? AND reference_id = ? AND reference_type IN (${refTypes.map(() => '?').join(',')})
        AND (type <> 'drawer_skip' OR ? = 1)
      GROUP BY type`,
    [accountId, refId, ...refTypes, options.includeDrawerSkips ? 1 : 0]);
  let net = 0;
  for (const r of rows) {
    // drawer_skip amount is already signed (virtual net change).
    net += (r.type === 'deposit' || r.type === 'drawer_skip') ? Number(r.s) : -Number(r.s);
  }
  return Math.round(net * 100) / 100;
}

// Record a cash difference the operator chose NOT to apply to the drawer
// ("No, Keep Drawer As-Is"): an audited drawer_skip row with the signed
// virtual net change, balance_after = the unchanged balance, and NO
// drawer mirror. Edit-delta reads include it (so the skipped difference
// is never caught up by a later edit/re-save); reverse/delete reads
// exclude it (only money actually moved is returned).
async function recordDrawerSkip(conn, account, signedAmount, refType, refId, description, userId) {
  const amt = Math.round(Number(signedAmount) * 100) / 100;
  if (!account || Math.abs(amt) < 0.005) return null;
  const [[row]] = await conn.query('SELECT current_balance FROM accounts WHERE id = ? LIMIT 1', [account.id]);
  const balance = Math.round(Number(row?.current_balance || 0) * 100) / 100;
  const [ins] = await conn.query(
    `INSERT INTO account_transactions (account_id, user_id, terminal_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, ?, 'drawer_skip', ?, ?, ?, ?, ?, NOW())`,
    [account.id, userId || null, currentTerminalId(), amt, balance, refType, refId || null,
     txnDesc(description || 'Drawer kept as-is on edit — cash difference not applied')]);
  return ins.insertId;
}

// Net money an invoice has actually moved, per account, read from the
// account_transactions log itself (the source of truth). Same basis as
// invoiceCashMoved, but grouped by account: a split sale's legs live on
// different accounts (cash on the drawer, card on the bank) and the legs
// are not stored on the row, so a single-account read cannot return them.
// Returns a Map<accountId, net> where net is deposits minus withdrawals
// (positive = money the invoice put into the account). A pre-fix row reads
// 0 everywhere — reversing one returns nothing, exactly as before (manual
// review on a live DB, no backfill).
async function invoiceMoneyMovedByAccount(conn, refTypes, refId, options = {}) {
  const [rows] = await conn.query(
    `SELECT account_id, type, COALESCE(SUM(amount), 0) AS s FROM account_transactions
      WHERE reference_id = ? AND reference_type IN (${refTypes.map(() => '?').join(',')})
        AND (type <> 'drawer_skip' OR ? = 1)
      GROUP BY account_id, type`,
    [refId, ...refTypes, options.includeDrawerSkips ? 1 : 0]);
  const byAccount = new Map();
  for (const r of rows) {
    const cur = byAccount.get(Number(r.account_id)) || 0;
    const signed = (r.type === 'deposit' || r.type === 'drawer_skip') ? Number(r.s) : -Number(r.s);
    byAccount.set(Number(r.account_id), Math.round((cur + signed) * 100) / 100);
  }
  return byAccount;
}

module.exports = router;
// Shared treasury helpers for the accounting + expenses routers (same module, no new files).
module.exports.withTx = withTx;
module.exports.deposit = deposit;
module.exports.withdraw = withdraw;
module.exports.adjustAccount = adjustAccount;
module.exports.transferAccounts = transferAccounts;
module.exports.syncCashDrawer = syncCashDrawer;
module.exports.mergeDuplicateDefaultCashAccounts = mergeDuplicateDefaultCashAccounts;
module.exports.getCashInHandAccount = getCashInHandAccount;
module.exports.alignDrawerToCashInHand = alignDrawerToCashInHand;
module.exports.openDrawerSessions = openDrawerSessions;
module.exports.ensureShopDrawerSession = ensureShopDrawerSession;
module.exports.getDefaultAccount = getDefaultAccount;
module.exports.resolveMethodAccount = resolveMethodAccount;
module.exports.normalizePaymentMethod = normalizePaymentMethod;
module.exports.resolveAccount = resolveAccount;
module.exports.resolveChequeAccount = resolveChequeAccount;
module.exports.resolvePurchasePaymentAccount = resolvePurchasePaymentAccount;
module.exports.resolvePaymentAccount = resolvePaymentAccount;
module.exports.resolveSalePaymentAccount = resolveSalePaymentAccount;
module.exports.resolveInvoiceMoneyAccount = resolveInvoiceMoneyAccount;
module.exports.piMethodLabel = piMethodLabel;
module.exports.SETTLED_NONCASH_METHODS = SETTLED_NONCASH_METHODS;
module.exports.isDefaultCashDrawerAccount = isDefaultCashDrawerAccount;
module.exports.keepDrawerAsIs = keepDrawerAsIs;
module.exports.recordDrawerSkip = recordDrawerSkip;
module.exports.serializeAccount = serializeAccount;
module.exports.getSummary = getSummary;
module.exports.invoiceCashMoved = invoiceCashMoved;
module.exports.invoiceMoneyMovedByAccount = invoiceMoneyMovedByAccount;
module.exports.METHOD_TYPE_MAP = METHOD_TYPE_MAP;

// Cash drawer <-> Cash in Hand parity reconciliation — port of the .NET
// CashDrawerController ReconciliationCheck + ReconcileCashAccount actions
// (native-win/src/Karobar.Api/Controllers/CashDrawerController.cs).
//
// "Cash in Hand" is the default cash treasury account, exactly like .NET
// AccountService::SyncCashDrawerBalanceAsync: the accounts row with
// type = 'cash' AND is_default = 1, falling back to the first type = 'cash'
// row, created as 'Cash in Hand (Drawer)' (code 'cash_drawer') when none
// exists. That lookup lives in routes/accounts.js (syncCashDrawer) and is
// reused here, as are its deposit()/withdraw() helpers, which post audited
// account_transactions rows with reference_type 'cash_drawer_reconcile' —
// the same reference .NET's DepositAsync/WithdrawAsync use.
//
// Endpoints (mounted at /api, like routes/cashDrawer.js):
//   GET  /api/cash-drawer/reconciliation-check
//   POST /api/cash-drawer/reconcile
//
// Differences from .NET, by design:
// - No terminals table exists in this Node DB, so there is no
//   duplicate-single-PC detection and no terminal_name in diagnostics.
// - The forensic "unmatched account txns in the open-shift window"
//   comparison from .NET is omitted (out of scope for this port).
// - POST /reconcile additionally accepts { counted_total, note } and an
//   optional close_stray_shifts flag: when true and more than one shift is
//   open, every open shift except the kept one is closed at its
//   recalculated expected balance before the account is synced, so one
//   click closes the strays AND aligns Cash in Hand.
const express = require('express');
const { pool } = require('../db');
const { validationError, serialize } = require('../helpers');
const { authMiddleware, requirePerm, isAdmin } = require('../auth');
const { syncCashDrawer, deposit, withdraw, ensureShopDrawerSession, alignDrawerToCashInHand } = require('./accounts');

const router = express.Router();
router.use(authMiddleware);

const CASH_IN_TYPES = ['cash_sale', 'customer_payment', 'purchase_return', 'cash_in'];
const CASH_OUT_TYPES = ['cash_purchase', 'cash_return', 'supplier_payment', 'expense', 'cash_out'];

function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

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

// Port of CashDrawerService::RecalculateExpectedBalanceAsync —
// opening balance + cash-in txns − cash-out txns for one session.
// Also refreshes the session's stored closing_balance_expected, exactly
// like .NET's reconciliation-check does, so read endpoints never show
// stale drawer figures. Returns the recalculated expected balance.
async function recalcExpected(conn, session) {
  const [rows] = await conn.query(
    `SELECT
       COALESCE(SUM(CASE WHEN type IN (${CASH_IN_TYPES.map(() => '?').join(',')}) THEN amount ELSE 0 END), 0) AS cash_in,
       COALESCE(SUM(CASE WHEN type IN (${CASH_OUT_TYPES.map(() => '?').join(',')}) THEN amount ELSE 0 END), 0) AS cash_out
     FROM cash_drawer_transactions WHERE session_id = ?`,
    [...CASH_IN_TYPES, ...CASH_OUT_TYPES, session.id]);
  const expected = r2(Number(session.opening_balance || 0) + Number(rows[0].cash_in) - Number(rows[0].cash_out));
  await conn.query('UPDATE cash_drawer_sessions SET closing_balance_expected = ? WHERE id = ?',
    [expected, session.id]);
  return expected;
}

// Port of the .NET ledger-vs-balance check: signed sum of the Cash in Hand
// account's account_transactions. Deposits / transfer-ins / opening
// balances add, withdrawals / transfer-outs subtract, and 'adjustment'
// rows take their signed effect from the balance_after step (Node stores
// adjustment amounts unsigned, unlike .NET's signed amounts).
async function accountLedgerSum(conn, accountId) {
  const [rows] = await conn.query(
    `SELECT COALESCE(SUM(signed), 0) AS total FROM (
       SELECT CASE
         WHEN type IN ('deposit', 'transfer_in', 'opening_balance') THEN amount
         WHEN type IN ('withdrawal', 'transfer_out') THEN -amount
         WHEN type = 'adjustment'
           THEN COALESCE(balance_after - LAG(balance_after) OVER (ORDER BY id), balance_after)
         WHEN type = 'drawer_skip' THEN 0
         ELSE 0
       END AS signed
       FROM account_transactions WHERE account_id = ?
     ) t`,
    [accountId]);
  return r2(rows[0].total);
}

async function openSessionDiagnostics(conn) {
  const [openSessions] = await conn.query(
    "SELECT * FROM cash_drawer_sessions WHERE status = 'open' ORDER BY id ASC");
  const diagnostics = [];
  let storedTotal = 0;
  let calcTotal = 0;
  let staleCount = 0;
  for (const sess of openSessions) {
    const stored = r2(sess.closing_balance_expected);
    const calc = await recalcExpected(conn, sess);
    const staleDelta = r2(stored - calc);
    if (Math.abs(staleDelta) > 0.001) staleCount += 1;
    storedTotal = r2(storedTotal + stored);
    calcTotal = r2(calcTotal + calc);
    const [uRows] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [sess.user_id]);
    diagnostics.push({
      session_id: sess.id,
      user_id: sess.user_id,
      user_name: uRows[0] ? uRows[0].name : null,
      opened_at: sess.opened_at,
      opening_balance: r2(sess.opening_balance),
      stored_expected_before_refresh: stored,
      calculated_expected: calc,
      stale_delta: staleDelta,
    });
  }
  return { openSessions, diagnostics, storedTotal, calcTotal, staleCount };
}

async function lastClosedDiagnostic(conn) {
  const [rows] = await conn.query(
    "SELECT * FROM cash_drawer_sessions WHERE status = 'closed' ORDER BY closed_at DESC, id DESC LIMIT 1");
  if (!rows.length) return null;
  const lastClosed = rows[0];
  const [uRows] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [lastClosed.user_id]);
  return {
    session_id: lastClosed.id,
    user_name: uRows[0] ? uRows[0].name : null,
    closed_at: lastClosed.closed_at,
    closing_balance_expected: r2(lastClosed.closing_balance_expected),
    closing_balance_actual: r2(lastClosed.closing_balance_actual),
  };
}

// GET /api/cash-drawer/reconciliation-check
// Port of .NET ReconciliationCheck. Compares the Cash in Hand account
// balance against the sum of open cash-drawer sessions' expected cash
// (or, with no open session, against the last closed shift's counted cash).
router.get('/cash-drawer/reconciliation-check',
  requirePerm('cash-drawer.view', 'account.view'),
  async (req, res, next) => {
    try {
      const cashAccount = await syncCashDrawer(pool);
      const cashAccountId = cashAccount ? Number(cashAccount.id) : 0;
      const cashAccountBalance = cashAccount ? r2(cashAccount.current_balance) : 0;

      const ledgerSum = cashAccountId > 0 ? await accountLedgerSum(pool, cashAccountId) : 0;
      // One shop-wide session (Malik, 2026-12-12): heal legacy multi-open
      // data + divergence first, so diagnostics describe the single drawer.
      await withTx(async (conn) => {
        const shop = await ensureShopDrawerSession(conn);
        if (shop) await alignDrawerToCashInHand(conn, shop, req.user.id);
      });
      const { diagnostics, storedTotal, calcTotal, staleCount } = await openSessionDiagnostics(pool);

      // Other active cash accounts (e.g. Petty Cash) tracked separately
      // from Cash in Hand (Drawer) — .NET parity.
      const [otherRows] = cashAccountId > 0
        ? await pool.query(
          "SELECT id, name, code, current_balance FROM accounts WHERE type = 'cash' AND is_active = 1 AND id != ? ORDER BY id ASC",
          [cashAccountId])
        : [[]];
      const otherCashAccounts = otherRows.map((a) => ({
        id: a.id, name: a.name, code: a.code, current_balance: r2(a.current_balance),
      }));
      const otherCashTotal = r2(otherCashAccounts.reduce((s, a) => s + a.current_balance, 0));

      let lastClosedDiag = null;
      let closedDifference = 0;
      if (diagnostics.length === 0) {
        lastClosedDiag = await lastClosedDiagnostic(pool);
        if (lastClosedDiag) closedDifference = r2(cashAccountBalance - lastClosedDiag.closing_balance_actual);
      }

      // Task shape: in_hand / counted / difference / open_shifts /
      // needs_reconciliation. The .NET field names are returned alongside
      // so the banner (mirroring .NET) can use either.
      const counted = diagnostics.length > 0
        ? calcTotal
        : (lastClosedDiag ? lastClosedDiag.closing_balance_actual : 0);
      const difference = diagnostics.length > 0
        ? r2(cashAccountBalance - calcTotal)
        : closedDifference;
      const hasComparableDrawer = diagnostics.length > 0 || lastClosedDiag !== null;
      const isBalanced = hasComparableDrawer ? Math.abs(difference) < 0.01 : true;

      res.json(serialize({
        ok: true,
        // Task contract
        in_hand: cashAccountBalance,
        counted,
        difference,
        open_shifts: diagnostics,
        needs_reconciliation: hasComparableDrawer && !isBalanced,
        // .NET-compatible fields
        cash_account_id: cashAccount ? cashAccount.id : null,
        cash_account_name: cashAccount ? cashAccount.name : null,
        cash_account_balance: cashAccountBalance,
        all_cash_accounts_total: r2(cashAccountBalance + otherCashTotal),
        other_cash_accounts_total: otherCashTotal,
        other_cash_accounts: otherCashAccounts,
        account_ledger_sum: ledgerSum,
        account_balance_vs_ledger_diff: r2(cashAccountBalance - ledgerSum),
        open_sessions_count: diagnostics.length,
        stale_open_sessions_count: staleCount,
        open_drawers_expected_total: calcTotal,
        open_drawers_stored_before_refresh: storedTotal,
        last_closed_session: lastClosedDiag,
        closed_difference: closedDifference,
        is_balanced: isBalanced,
        open_sessions: diagnostics,
      }));
    } catch (e) { next(e); }
  });

// POST /api/cash-drawer/reconcile
// Port of .NET ReconcileCashAccount, plus the { counted_total, note }
// contract and an optional close_stray_shifts flag. One action:
//   1. (optional) close stray open shifts at their recalculated expected
//      balance, keeping the caller's session (session_id, else the
//      caller's latest open shift);
//   2. sync the Cash in Hand account to the counted total with one audited
//      deposit/withdrawal (reference_type 'cash_drawer_reconcile').
// Target priority (mirrors .NET modes open_drawer / manual_target /
// last_closed_shift): counted_total (or target_balance) when given, else
// the open sessions' recalculated expected total, else the last closed
// shift's counted cash.
router.post('/cash-drawer/reconcile',
  requirePerm('cash-drawer.close', 'account.adjust', 'account.update'),
  async (req, res, next) => {
    try {
      const data = req.body || {};
      const reason = String(data.note || data.reason || '').trim()
        || 'Manual Cash Drawer to Cash in Hand reconciliation';
      if (reason.length > 500) {
        return validationError(res, { note: ['The note must not be greater than 500 characters.'] });
      }
      const hasCounted = data.counted_total !== undefined && data.counted_total !== null && data.counted_total !== '';
      const hasTarget = data.target_balance !== undefined && data.target_balance !== null && data.target_balance !== '';
      const countedTotal = hasCounted ? Number(data.counted_total) : (hasTarget ? Number(data.target_balance) : null);
      if (countedTotal !== null && (Number.isNaN(countedTotal) || countedTotal < 0)) {
        return validationError(res, { counted_total: ['The counted total must be a number of at least 0.'] });
      }
      const sessionId = data.session_id ? Number(data.session_id) : null;
      if (sessionId !== null && (Number.isNaN(sessionId) || sessionId <= 0)) {
        return validationError(res, { session_id: ['The session id is invalid.'] });
      }

      const result = await withTx(async (conn) => {
        const cashAccount = await syncCashDrawer(conn);
        if (!cashAccount) {
          const e = new Error('Default Cash in Hand account not found.');
          e.status = 422;
          e.body = { message: 'Default Cash in Hand account not found.' };
          throw e;
        }

        // One shop-wide session: legacy extras auto-close deterministically
        // (history retained) and the shop session heals to Cash in Hand
        // before any target is computed, so reconcile can never move the
        // account by a stray session's net. close_stray_shifts below is
        // then a legacy no-op.
        const shop = await ensureShopDrawerSession(conn);
        if (shop) await alignDrawerToCashInHand(conn, shop, req.user.id);
        const [openRows] = await conn.query(
          "SELECT * FROM cash_drawer_sessions WHERE status = 'open' ORDER BY id ASC");
        let sessionsToSum = openRows;
        if (sessionId !== null) {
          sessionsToSum = openRows.filter((s) => Number(s.id) === sessionId);
          if (sessionsToSum.length === 0) {
            const e = new Error('Session not found');
            e.status = 422;
            e.body = { message: `Open cash drawer session #${sessionId} was not found.` };
            throw e;
          }
        }

        // Recalculate every open session's expected cash first (also
        // refreshes the stored closing_balance_expected, like .NET).
        const expectedById = {};
        for (const sess of openRows) expectedById[sess.id] = await recalcExpected(conn, sess);

        // Optional stray-shift close: keep the requested session, else the
        // caller's latest open shift; close every other open shift at its
        // recalculated expected balance. Only an admin may close another
        // user's shift (same rule as POST /cash-drawer/close); others are
        // skipped, not failed.
        const closedSessions = [];
        const skippedSessions = [];
        if (data.close_stray_shifts && openRows.length > 1) {
          const keepId = sessionId !== null
            ? sessionId
            : (openRows.filter((s) => Number(s.user_id) === Number(req.user.id)).pop() || openRows[openRows.length - 1]).id;
          for (const sess of openRows) {
            if (Number(sess.id) === Number(keepId)) continue;
            if (Number(sess.user_id) !== Number(req.user.id) && !isAdmin(req.user)) {
              skippedSessions.push({ session_id: sess.id, reason: "Not authorized to close another user's shift." });
              continue;
            }
            const expected = expectedById[sess.id];
            const notes = [sess.notes, `${reason} (closed as stray open shift)`]
              .filter((n) => n && String(n).trim() !== '').join('\n') || null;
            await conn.query(
              `UPDATE cash_drawer_sessions
               SET status = 'closed', closed_at = NOW(), closing_balance_expected = ?,
                   closing_balance_actual = ?, difference = 0, notes = ?
               WHERE id = ?`,
              [expected, expected, notes, sess.id]);
            closedSessions.push({ session_id: sess.id, user_id: sess.user_id, closing_balance_actual: expected });
          }
        }

        let targetBalance;
        let mode;
        if (countedTotal !== null) {
          targetBalance = r2(countedTotal);
          mode = 'manual_target';
        } else if (sessionsToSum.length > 0) {
          targetBalance = r2(sessionsToSum.reduce((s, sess) => s + expectedById[sess.id], 0));
          mode = 'open_drawer';
        } else {
          // No counted total and no open session: fall back to the last
          // closed shift's counted cash (or an explicit target_balance,
          // which was already folded into countedTotal above).
          const lastClosed = await lastClosedDiagnostic(conn);
          if (!lastClosed) {
            const e = new Error('No session found');
            e.status = 422;
            e.body = { message: 'No open or closed cash drawer session found to reconcile against.' };
            throw e;
          }
          targetBalance = r2(lastClosed.closing_balance_actual);
          mode = 'last_closed_shift';
        }

        const currentBal = r2(cashAccount.current_balance);
        const delta = r2(targetBalance - currentBal);
        let adjustment = null;
        if (Math.abs(delta) >= 0.01) {
          adjustment = delta > 0
            ? await deposit(conn, cashAccount, delta, 'cash_drawer_reconcile', null, reason, req.user.id)
            : await withdraw(conn, cashAccount, Math.abs(delta), 'cash_drawer_reconcile', null, reason, req.user.id);
        }

        const [fresh] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [cashAccount.id]);
        const newBal = r2(fresh[0].current_balance);
        return {
          cashAccountId: cashAccount.id,
          cashAccountName: cashAccount.name,
          previousBalance: currentBal,
          newBal,
          targetBalance,
          delta,
          mode,
          reconciled: Math.abs(delta) >= 0.01,
          adjustment,
          closedSessions,
          skippedSessions,
          openExpectedTotal: sessionsToSum.length > 0
            ? r2(sessionsToSum.reduce((s, sess) => s + expectedById[sess.id], 0)) : 0,
        };
      });

      const message = !result.reconciled
        ? 'Cash in Hand is already balanced with Cash Drawer.'
        : result.mode === 'last_closed_shift'
          ? `Reconciled Cash in Hand by ${result.delta >= 0 ? '+' : ''}${result.delta.toFixed(2)} to match Last Closed Shift (${result.targetBalance.toFixed(2)}).`
          : `Reconciled Cash in Hand by ${result.delta >= 0 ? '+' : ''}${result.delta.toFixed(2)} to match Cash Drawer total (${result.targetBalance.toFixed(2)}).`;

      res.json(serialize({
        ok: true,
        reconciled: result.reconciled,
        mode: result.mode,
        message,
        // Task contract: resulting balances
        in_hand: result.newBal,
        counted: result.targetBalance,
        difference: r2(result.newBal - result.targetBalance),
        previous_balance: result.previousBalance,
        cash_account_id: result.cashAccountId,
        cash_account_name: result.cashAccountName,
        cash_account_balance: result.newBal,
        target_balance: result.targetBalance,
        open_drawers_expected_total: result.openExpectedTotal,
        adjustment_amount: result.reconciled ? result.delta : 0,
        adjustment_transaction: result.adjustment || null,
        closed_sessions: result.closedSessions,
        skipped_sessions: result.skippedSessions,
      }));
    } catch (e) {
      if (e.status && e.body) return res.status(e.status).json(e.body);
      next(e);
    }
  });

module.exports = router;

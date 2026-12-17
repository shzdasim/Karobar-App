// Advance income tax u/s 236H API (2026-12-14).
//   GET  /api/advance-tax/summary?from&to     receivable/payable/deposited
//   GET  /api/advance-tax/entries?direction&from&to&party_id&status&search
//   PUT  /api/advance-tax/entries/:id/cpr    record CPR no. (paid side)
//   POST /api/advance-tax/deposits           deposit collected tax to FBR
//                                            (FIFO allocation, challan no.)
//   GET  /api/advance-tax/deposits
//   GET  /api/advance-tax/certificate/:id    printable certificate (HTML)
//   GET  /api/advance-tax/annual?year=YYYY   year-end tax report
//   GET  /api/advance-tax/export?kind=quarterly|annual-paid|annual|annual-pdf
// Invoice-born entries are created by sale/purchase/return routes via
// services/advanceTax.js; this router owns deposit/CPR/reporting only.
const express = require('express');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { isCalendarDate, todayStr } = require('../helpers');
const { r2, fail } = require('../services/invoiceCalc');
const { emitActorEvent, currentTerminalId } = require('../services/actorContext');
const advanceTax = require('../services/advanceTax');
const { withdraw, resolveAccount } = require('./accounts');

const router = express.Router();
router.use(authMiddleware);
router.use(async (req, res, next) => {
  try { await advanceTax.ensureAdvanceTaxSchema(); } catch { /* migrator backstop */ }
  next();
});

const READ_PERMS = ['advance-tax.view', 'advance-tax.manage', 'report.tax-return.view',
  'report.net-profit.view', 'sale-invoice.view', 'purchase-invoice.view'];
const MANAGE_PERMS = ['advance-tax.manage'];

async function withTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    try { await conn.rollback(); } catch { /* ignore */ }
    throw e;
  } finally {
    conn.release();
  }
}

function dateRange(req) {
  const from = String(req.query.from || '2000-01-01').slice(0, 10);
  const to = String(req.query.to || todayStr()).slice(0, 10);
  if (!isCalendarDate(from) || !isCalendarDate(to) || from > to) {
    fail(422, {
      message: 'The from/to dates must be valid dates (YYYY-MM-DD) with from <= to.',
      errors: { from: ['Invalid date range.'] },
    });
  }
  return { from, to };
}

router.get('/advance-tax/summary', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const { from, to } = dateRange(req);
    const settings = await advanceTax.loadAdvanceTaxSettings(pool);
    const [[agg]] = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'paid' THEN amount ELSE 0 END), 0) AS paid_total,
         COALESCE(SUM(CASE WHEN direction = 'collected' THEN amount ELSE 0 END), 0) AS collected_total,
         COALESCE(SUM(CASE WHEN direction = 'collected' THEN COALESCE(deposited_amount, 0) ELSE 0 END), 0) AS deposited_total,
         COALESCE(SUM(CASE WHEN direction = 'collected' AND mode = 'absorb' THEN amount ELSE 0 END), 0) AS absorbed_total,
         COUNT(*) AS entry_count
       FROM advance_tax_entries WHERE entry_date BETWEEN ? AND ?`, [from, to]);
    const [[bal]] = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'paid' THEN amount ELSE 0 END), 0) AS receivable,
         COALESCE(SUM(CASE WHEN direction = 'collected' THEN amount - COALESCE(deposited_amount, 0) ELSE 0 END), 0) AS payable
       FROM advance_tax_entries WHERE entry_date <= ?`, [to]);
    const [byParty] = await pool.query(
      `SELECT direction, party_type, party_id, party_name,
              COUNT(*) AS entries, COALESCE(SUM(base_amount), 0) AS base_total,
              COALESCE(SUM(amount), 0) AS amount_total,
              COALESCE(SUM(COALESCE(deposited_amount, 0)), 0) AS deposited_total
       FROM advance_tax_entries WHERE entry_date BETWEEN ? AND ?
       GROUP BY direction, party_type, party_id, party_name
       ORDER BY direction, amount_total DESC`, [from, to]);
    res.json({
      enabled: settings.advance_tax_enabled === 1,
      settings,
      from, to,
      paid_total: r2(agg.paid_total),
      collected_total: r2(agg.collected_total),
      deposited_total: r2(agg.deposited_total),
      absorbed_total: r2(agg.absorbed_total),
      entry_count: Number(agg.entry_count) || 0,
      receivable_balance: r2(bal.receivable),
      payable_balance: r2(bal.payable),
      by_party: byParty.map((r) => ({
        direction: r.direction, party_type: r.party_type,
        party_id: r.party_id === null ? null : Number(r.party_id),
        party_name: r.party_name, entries: Number(r.entries),
        base_total: r2(r.base_total), amount_total: r2(r.amount_total),
        deposited_total: r2(r.deposited_total),
      })),
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

router.get('/advance-tax/entries', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const { from, to } = dateRange(req);
    const conds = ['entry_date BETWEEN ? AND ?'];
    const params = [from, to];
    if (['collected', 'paid'].includes(String(req.query.direction || ''))) {
      conds.push('direction = ?'); params.push(req.query.direction);
    }
    if (req.query.party_id) { conds.push('party_id = ?'); params.push(Number(req.query.party_id)); }
    if (req.query.status) { conds.push('status = ?'); params.push(String(req.query.status)); }
    if (req.query.search) {
      conds.push('(party_name LIKE ? OR invoice_number LIKE ? OR cpr_no LIKE ? OR challan_no LIKE ?)');
      const q = `%${String(req.query.search)}%`;
      params.push(q, q, q, q);
    }
    const [rows] = await pool.query(
      `SELECT * FROM advance_tax_entries WHERE ${conds.join(' AND ')}
       ORDER BY entry_date DESC, id DESC LIMIT 1000`, params);
    res.json({ data: rows.map(advanceTax.serializeEntry) });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// Record the CPR number the supplier/distributor issued for tax they
// collected from the shop (annual-return credit evidence), or the CPR
// the shop issued to a wholesale customer.
router.put('/advance-tax/entries/:id/cpr', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const cprNo = String(req.body?.cpr_no || '').trim().slice(0, 100) || null;
    const [rows] = await pool.query('SELECT * FROM advance_tax_entries WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Advance tax entry not found.' });
    await pool.query('UPDATE advance_tax_entries SET cpr_no = ? WHERE id = ?', [cprNo, req.params.id]);
    // Mirror onto the invoice row so print/reprint shows it.
    const entry = rows[0];
    if (entry.invoice_type === 'purchase_invoice' && entry.invoice_id) {
      await pool.query('UPDATE purchase_invoices SET advance_tax_cpr_no = ? WHERE id = ?',
        [cprNo, entry.invoice_id]).catch(() => {});
    } else if (entry.invoice_type === 'sale_invoice' && entry.invoice_id) {
      await pool.query('UPDATE sale_invoices SET advance_tax_cpr_no = ? WHERE id = ?',
        [cprNo, entry.invoice_id]).catch(() => {});
    }
    const [after] = await pool.query('SELECT * FROM advance_tax_entries WHERE id = ? LIMIT 1', [req.params.id]);
    res.json({ data: advanceTax.serializeEntry(after[0]) });
  } catch (e) { next(e); }
});

// Deposit collected 236H to FBR: money leaves the chosen account,
// allocation FIFO across pending collected entries (oldest first).
// Over-deposit beyond the payable balance is rejected — the ledger
// must never show FBR owing the shop collected tax it never held.
router.post('/advance-tax/deposits', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const b = req.body || {};
    const amount = r2(Number(b.amount) || 0);
    const depositDate = String(b.deposit_date || b.date || todayStr()).slice(0, 10);
    if (!(amount > 0)) {
      return res.status(422).json({
        message: 'The deposit amount must be greater than zero.',
        errors: { amount: ['Must be greater than zero.'] },
      });
    }
    if (!isCalendarDate(depositDate)) {
      return res.status(422).json({
        message: 'The deposit_date must be a valid date (YYYY-MM-DD).',
        errors: { deposit_date: ['Invalid date.'] },
      });
    }
    const challanNo = String(b.challan_no || '').trim().slice(0, 100) || null;
    const cprNo = String(b.cpr_no || '').trim().slice(0, 100) || null;
    const notes = String(b.notes || '').slice(0, 500) || null;
    const idemKey = b.idempotency_key || req.headers['idempotency-key'] || null;
    if (b.account_id !== undefined && b.account_id !== null && b.account_id !== ''
      && (!Number.isInteger(Number(b.account_id)) || Number(b.account_id) <= 0)) {
      return res.status(422).json({
        message: 'The selected account id is invalid.',
        errors: { account_id: ['The selected account id is invalid.'] },
      });
    }
    const out = await withTx(async (conn) => {
      if (idemKey) {
        const [existing] = await conn.query(
          'SELECT * FROM advance_tax_deposits WHERE idempotency_key = ? LIMIT 1',
          [String(idemKey).slice(0, 191)]);
        if (existing.length) {
          const ex = existing[0];
          const mismatch = r2(Number(ex.amount)) !== amount
            || String(ex.deposit_date).slice(0, 10) !== depositDate
            || (ex.challan_no || null) !== challanNo
            || (ex.cpr_no || null) !== cprNo
            || (ex.notes || null) !== notes
            || (b.account_id && Number(ex.account_id || 0) !== Number(b.account_id));
          if (mismatch) {
            fail(409, {
              message: 'Idempotency key already used with a different advance tax deposit.',
              already_posted: true, payload_mismatch: true, id: Number(ex.id),
            });
          }
          const [[balRow]] = await conn.query(
            `SELECT COALESCE(SUM(amount - COALESCE(deposited_amount, 0)), 0) AS payable
               FROM advance_tax_entries WHERE direction = 'collected'`);
          return {
            id: Number(ex.id), deposit_date: String(ex.deposit_date).slice(0, 10),
            amount: r2(Number(ex.amount)), challan_no: ex.challan_no,
            cpr_no: ex.cpr_no, account_id: ex.account_id ? Number(ex.account_id) : null,
            allocations: [], payable_after: r2(Number(balRow?.payable || 0)),
            _replay: true,
          };
        }
      }
      const [allCollected] = await conn.query(
        `SELECT * FROM advance_tax_entries
         WHERE direction = 'collected'
         ORDER BY entry_date ASC, id ASC FOR UPDATE`);
      // Payable is NET of signed return adjustments — depositing more
      // than the net balance would leave FBR owing the shop.
      const payable = r2(allCollected.reduce(
        (s, r) => s + (Number(r.amount) - Number(r.deposited_amount || 0)), 0));
      // Negative adjustments offset the same party's oldest pending
      // entries first, so a party balance never goes negative from
      // FIFO allocation while another party still owes.
      const offsets = new Map();
      for (const r of allCollected) {
        const due = Number(r.amount) - Number(r.deposited_amount || 0);
        if (due < -0.005) {
          const key = `${r.party_type || ''}:${r.party_id ?? r.party_name ?? ''}`;
          offsets.set(key, r2((offsets.get(key) || 0) - due));
        }
      }
      const pending = [];
      for (const r of allCollected) {
        let due = r2(Number(r.amount) - Number(r.deposited_amount || 0));
        if (due <= 0.005) continue;
        const key = `${r.party_type || ''}:${r.party_id ?? r.party_name ?? ''}`;
        const offset = Math.min(due, offsets.get(key) || 0);
        if (offset > 0) { due = r2(due - offset); offsets.set(key, r2(offsets.get(key) - offset)); }
        if (due > 0.005) pending.push({ ...r, _allocatable_due: due });
      }
      if (amount > payable + 0.005) {
        fail(422, {
          message: `Deposit Rs. ${amount.toFixed(2)} exceeds the collected advance tax payable balance Rs. ${payable.toFixed(2)}.`,
          errors: { amount: ['Exceeds payable balance.'] },
        });
      }
      // A named account must exist and be active — resolveAccount's
      // fallback used to charge Cash in Hand for a typo'd account_id.
      // Omitting account_id keeps the UI contract: Cash in Hand.
      let account = null;
      if (b.account_id) {
        const [accRows] = await conn.query(
          'SELECT * FROM accounts WHERE id = ? LIMIT 1', [Number(b.account_id)]);
        account = accRows[0] || null;
        if (!account || !account.is_active) {
          fail(422, {
            message: account ? 'The selected account is inactive.' : 'The selected account does not exist.',
            errors: { account_id: [account ? 'The selected account is inactive.' : 'The selected account does not exist.'] },
          });
        }
      } else {
        account = await resolveAccount(conn, null, 'cash');
      }
      if (!account) {
        fail(422, {
          message: 'No account available for the FBR deposit. Create/select an account first.',
          errors: { account_id: ['Account required.'] },
        });
      }
      const [ins] = await conn.query(
        `INSERT INTO advance_tax_deposits
           (deposit_date, amount, challan_no, cpr_no, account_id, notes,
            idempotency_key, created_by, terminal_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [depositDate, amount, challanNo, cprNo, account.id, notes,
          idemKey ? String(idemKey).slice(0, 191) : null,
          req.user.id, currentTerminalId()]);
      const depositId = ins.insertId;
      await withdraw(conn, account, amount, 'advance_tax_deposit', depositId,
        `Advance tax 236H deposited to FBR${challanNo ? ` (challan ${challanNo})` : ''}`,
        req.user.id, { allowNegative: account.type === 'cash' });
      let remaining = amount;
      const allocations = [];
      for (const entry of pending) {
        if (remaining <= 0.005) break;
        const due = entry._allocatable_due;
        const alloc = Math.min(due, remaining);
        const newDeposited = r2(Number(entry.deposited_amount || 0) + alloc);
        const status = newDeposited >= Number(entry.amount) - 0.005 ? 'deposited' : 'partially_deposited';
        await conn.query(
          `UPDATE advance_tax_entries
           SET deposited_amount = ?, status = ?, challan_no = COALESCE(?, challan_no),
               cpr_no = COALESCE(?, cpr_no), deposit_date = ?, account_id = ?
           WHERE id = ?`,
          [newDeposited, status, challanNo, cprNo, depositDate, account.id, entry.id]);
        allocations.push({ entry_id: Number(entry.id), invoice_number: entry.invoice_number, amount: alloc });
        remaining = r2(remaining - alloc);
      }
      await emitActorEvent(conn, {
        action: 'advance_tax_deposit', entityType: 'advance_tax_deposit', entityId: depositId,
        detail: { amount, challan_no: challanNo, deposit_date: depositDate, allocations: allocations.length },
      }).catch(() => {});
      return {
        id: depositId, deposit_date: depositDate, amount,
        challan_no: challanNo, cpr_no: cprNo, account_id: account.id,
        allocations, payable_after: r2(payable - amount),
      };
    });
    const { _replay, ...depositOut } = out;
    res.status(_replay ? 200 : 201).json({
      message: _replay ? 'Advance tax deposit already recorded' : 'Advance tax deposit recorded',
      ...(_replay ? { already_posted: true } : {}),
      data: depositOut,
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return res.status(422).json({ message: e.message });
    next(e);
  }
});

router.get('/advance-tax/deposits', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM advance_tax_deposits ORDER BY deposit_date DESC, id DESC LIMIT 500');
    res.json({
      data: rows.map((r) => ({
        id: Number(r.id),
        deposit_date: r.deposit_date ? String(r.deposit_date).slice(0, 10) : null,
        amount: r2(r.amount), challan_no: r.challan_no, cpr_no: r.cpr_no,
        account_id: r.account_id === null ? null : Number(r.account_id),
        notes: r.notes, idempotency_key: r.idempotency_key || null,
      })),
    });
  } catch (e) { next(e); }
});

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Printable tax-collection certificate (s.164) for one entry — given to
// the wholesale customer whose tax the shop collected, or kept as the
// shop's own evidence copy for supplier-collected tax.
router.get('/advance-tax/certificate/:id', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM advance_tax_entries WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Advance tax entry not found.' });
    const e = advanceTax.serializeEntry(rows[0]);
    const [settingsRows] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    const s = settingsRows[0] || {};
    const collector = e.direction === 'collected' ? (s.store_name || 'Karobar App') : (e.party_name || '');
    const collectee = e.direction === 'collected' ? (e.party_name || '') : (s.store_name || 'Karobar App');
    const html = `<!doctype html><html><head><meta charset="utf-8">
<title>Advance Tax Certificate u/s 236H</title>
<style>body{font-family:Arial,sans-serif;margin:40px;color:#111}h1{font-size:20px}
table{border-collapse:collapse;margin-top:16px}td{border:1px solid #999;padding:8px 12px}
td:first-child{font-weight:bold;background:#f3f4f6}.sig{margin-top:60px}</style></head><body>
<h1>Certificate of Collection of Advance Tax u/s 236H</h1>
<p>Income Tax Ordinance, 2001 — advance tax on sales to retailers.</p>
<table>
<tr><td>Collected by</td><td>${esc(collector)}</td></tr>
<tr><td>Collected from</td><td>${esc(collectee)}${e.party_tax_number ? ` (NTN/CNIC: ${esc(e.party_tax_number)})` : ''}</td></tr>
<tr><td>Invoice</td><td>${esc(e.invoice_number || '')} dated ${esc(e.entry_date || '')}</td></tr>
<tr><td>Gross sale amount (base)</td><td>Rs. ${e.base_amount.toFixed(2)}</td></tr>
<tr><td>Rate</td><td>${e.rate === null ? '' : `${e.rate}%`} (${esc(e.atl_status || '')})</td></tr>
<tr><td>Advance tax collected</td><td><strong>Rs. ${e.amount.toFixed(2)}</strong></td></tr>
<tr><td>CPR No.</td><td>${esc(e.cpr_no || '—')}</td></tr>
<tr><td>Challan No. / deposit date</td><td>${esc(e.challan_no || '—')}${e.deposit_date ? ` / ${esc(e.deposit_date)}` : ''}</td></tr>
</table>
<p>This tax is adjustable against the collectee's tax liability for the
tax year in which it was collected; excess is refundable.</p>
<p class="sig">Signature / stamp: ______________________</p>
</body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (e) { next(e); }
});

// Year-end tax report (Malik, 2026-12-14): one calendar year of 236H —
// paid on purchases (receivable), collected on wholesale (payable),
// absorbed, deposits actually made in the year, opening/closing
// balances, and month / supplier / customer breakdowns. Balances are
// cumulative to the year boundary; period totals are entries dated in
// the year (returns are signed adjustments in their own month).
async function annualData(year) {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const [[agg]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN direction = 'paid' THEN amount ELSE 0 END), 0) AS paid_total,
       COALESCE(SUM(CASE WHEN direction = 'paid' THEN base_amount ELSE 0 END), 0) AS paid_base,
       COALESCE(SUM(CASE WHEN direction = 'collected' THEN amount ELSE 0 END), 0) AS collected_total,
       COALESCE(SUM(CASE WHEN direction = 'collected' THEN base_amount ELSE 0 END), 0) AS collected_base,
       COALESCE(SUM(CASE WHEN direction = 'collected' AND mode = 'absorb' THEN amount ELSE 0 END), 0) AS absorbed_total,
       COALESCE(SUM(CASE WHEN direction = 'collected' AND COALESCE(mode,'charge') <> 'absorb' THEN amount ELSE 0 END), 0) AS charged_total,
       COALESCE(SUM(CASE WHEN direction = 'collected' THEN COALESCE(deposited_amount, 0) ELSE 0 END), 0) AS deposited_on_entries,
       COUNT(*) AS entry_count
     FROM advance_tax_entries WHERE entry_date BETWEEN ? AND ?`, [from, to]);
  const balanceAt = async (date, inclusive) => {
    const [[b]] = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'paid' THEN amount ELSE 0 END), 0) AS receivable,
         COALESCE(SUM(CASE WHEN direction = 'collected' THEN amount - COALESCE(deposited_amount, 0) ELSE 0 END), 0) AS payable
       FROM advance_tax_entries WHERE entry_date ${inclusive ? '<=' : '<'} ?`, [date]);
    return { receivable: r2(b.receivable), payable: r2(b.payable) };
  };
  const opening = await balanceAt(from, false);
  const closing = await balanceAt(to, true);
  const [months] = await pool.query(
    `SELECT substr(entry_date, 1, 7) AS month,
            COALESCE(SUM(CASE WHEN direction = 'paid' THEN amount ELSE 0 END), 0) AS paid,
            COALESCE(SUM(CASE WHEN direction = 'collected' THEN amount ELSE 0 END), 0) AS collected,
            COALESCE(SUM(CASE WHEN direction = 'collected' AND mode = 'absorb' THEN amount ELSE 0 END), 0) AS absorbed,
            COUNT(*) AS entries
     FROM advance_tax_entries WHERE entry_date BETWEEN ? AND ?
     GROUP BY substr(entry_date, 1, 7)`, [from, to]);
  const [depMonths] = await pool.query(
    `SELECT substr(deposit_date, 1, 7) AS month, COALESCE(SUM(amount), 0) AS deposited
     FROM advance_tax_deposits WHERE deposit_date BETWEEN ? AND ?
     GROUP BY substr(deposit_date, 1, 7)`, [from, to]);
  const depByMonth = Object.fromEntries(depMonths.map((r) => [r.month, r2(r.deposited)]));
  const monthMap = Object.fromEntries(months.map((r) => [r.month, r]));
  const byMonth = Array.from({ length: 12 }, (_, i) => {
    const month = `${year}-${String(i + 1).padStart(2, '0')}`;
    const r = monthMap[month] || {};
    return {
      month,
      paid: r2(r.paid || 0), collected: r2(r.collected || 0),
      absorbed: r2(r.absorbed || 0), deposited: depByMonth[month] || 0,
      entries: Number(r.entries) || 0,
    };
  });
  const partyRows = async (direction) => {
    const [rows] = await pool.query(
      `SELECT party_id, party_name, party_tax_number,
              COUNT(*) AS entries, COALESCE(SUM(base_amount), 0) AS base_total,
              COALESCE(SUM(amount), 0) AS amount_total,
              COALESCE(SUM(COALESCE(deposited_amount, 0)), 0) AS deposited_total,
              COALESCE(SUM(CASE WHEN mode = 'absorb' THEN amount ELSE 0 END), 0) AS absorbed_total
       FROM advance_tax_entries
       WHERE direction = ? AND entry_date BETWEEN ? AND ?
       GROUP BY party_id, party_name, party_tax_number
       ORDER BY amount_total DESC`, [direction, from, to]);
    return rows.map((r) => ({
      party_id: r.party_id === null ? null : Number(r.party_id),
      party_name: r.party_name, party_tax_number: r.party_tax_number,
      entries: Number(r.entries), base_total: r2(r.base_total),
      amount_total: r2(r.amount_total), deposited_total: r2(r.deposited_total),
      absorbed_total: r2(r.absorbed_total),
      balance: r2(Number(r.amount_total) - Number(r.deposited_total)),
    }));
  };
  const [deposits] = await pool.query(
    `SELECT * FROM advance_tax_deposits WHERE deposit_date BETWEEN ? AND ?
     ORDER BY deposit_date ASC, id ASC`, [from, to]);
  return {
    year, from, to,
    paid_total: r2(agg.paid_total), paid_base: r2(agg.paid_base),
    collected_total: r2(agg.collected_total), collected_base: r2(agg.collected_base),
    charged_total: r2(agg.charged_total), absorbed_total: r2(agg.absorbed_total),
    deposited_on_entries: r2(agg.deposited_on_entries),
    deposits_made_total: r2(deposits.reduce((s, d) => s + Number(d.amount), 0)),
    entry_count: Number(agg.entry_count) || 0,
    opening, closing,
    receivable_balance: closing.receivable, payable_balance: closing.payable,
    by_month: byMonth,
    by_supplier: await partyRows('paid'),
    by_customer: await partyRows('collected'),
    deposits: deposits.map((d) => ({
      id: Number(d.id),
      deposit_date: d.deposit_date ? String(d.deposit_date).slice(0, 10) : null,
      amount: r2(d.amount), challan_no: d.challan_no, cpr_no: d.cpr_no,
    })),
  };
}

function parseYear(req) {
  const year = Number(req.query.year || String(req.query.from || '').slice(0, 4)
    || new Date().getFullYear());
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    fail(422, {
      message: 'The year must be a valid calendar year (YYYY).',
      errors: { year: ['Invalid year.'] },
    });
  }
  return year;
}

router.get('/advance-tax/annual', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const settings = await advanceTax.loadAdvanceTaxSettings(pool);
    res.json({ enabled: settings.advance_tax_enabled === 1, ...(await annualData(parseYear(req))) });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// CSV exports:
//  quarterly   — withholding-statement data for tax the shop COLLECTED
//                from wholesale customers (s.165 quarterly statement).
//  annual-paid — advance tax PAID on purchases, supplier-wise with CPR
//                numbers, for the shop's annual return credit.
router.get('/advance-tax/export', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const { from, to } = dateRange(req);
    const kind = String(req.query.kind || 'quarterly');
    if (!['quarterly', 'annual-paid', 'annual', 'annual-pdf'].includes(kind)) {
      return res.status(422).json({ message: 'kind must be quarterly, annual-paid, annual or annual-pdf.' });
    }
    if (kind === 'annual' || kind === 'annual-pdf') {
      const a = await annualData(parseYear(req));
      const money = (v) => Number(v || 0).toFixed(2);
      if (kind === 'annual-pdf') {
        const { buildReportPdfBuffer } = require('../services/pdfGenerator');
        const pdf = await buildReportPdfBuffer({
          title: `Advance Tax u/s 236H — Year-End Report ${a.year}`,
          meta: [
            `Period: ${a.from} to ${a.to}`,
            `Paid on purchases (receivable): Rs. ${money(a.paid_total)} on base Rs. ${money(a.paid_base)}`,
            `Collected on wholesale sales: Rs. ${money(a.collected_total)} (charged Rs. ${money(a.charged_total)}, absorbed Rs. ${money(a.absorbed_total)})`,
            `Deposits made to FBR in year: Rs. ${money(a.deposits_made_total)}`,
            `Closing receivable balance: Rs. ${money(a.receivable_balance)} | Closing payable to FBR: Rs. ${money(a.payable_balance)}`,
          ],
          tables: [
            {
              title: 'By month',
              headers: ['Month', 'Paid', 'Collected', 'Absorbed', 'Deposited'],
              rows: a.by_month.map((m) => [m.month, money(m.paid), money(m.collected), money(m.absorbed), money(m.deposited)]),
              footer: ['TOTAL', money(a.paid_total), money(a.collected_total), money(a.absorbed_total), money(a.deposits_made_total)],
            },
            {
              title: 'By supplier (tax paid — annual return credit)',
              headers: ['Supplier', 'NTN/CNIC', 'Entries', 'Base', 'Tax paid'],
              rows: a.by_supplier.map((p) => [p.party_name || '', p.party_tax_number || '', p.entries, money(p.base_total), money(p.amount_total)]),
              footer: ['TOTAL', '', '', money(a.paid_base), money(a.paid_total)],
            },
            {
              title: 'By customer (tax collected — owed to FBR until deposited)',
              headers: ['Customer', 'NTN/CNIC', 'Entries', 'Base', 'Collected', 'Deposited', 'Balance'],
              rows: a.by_customer.map((p) => [p.party_name || '', p.party_tax_number || '', p.entries, money(p.base_total), money(p.amount_total), money(p.deposited_total), money(p.balance)]),
              footer: ['TOTAL', '', '', money(a.collected_base), money(a.collected_total), money(a.deposited_on_entries), money(a.collected_total - a.deposited_on_entries)],
            },
            {
              title: 'FBR deposits in year',
              headers: ['Date', 'Amount', 'Challan No.', 'CPR No.'],
              rows: a.deposits.map((d) => [d.deposit_date || '', money(d.amount), d.challan_no || '', d.cpr_no || '']),
              footer: ['TOTAL', money(a.deposits_made_total), '', ''],
            },
          ],
          note: 'Paid tax is adjustable/refundable in the annual return (keep supplier CPRs). Collected tax is held for FBR, not income; absorbed tax is a margin cost.',
        });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition',
          `attachment; filename="advance-tax-236h-annual-${a.year}.pdf"`);
        return res.send(pdf);
      }
      const lines = [
        [`Advance Tax u/s 236H Year-End Report ${a.year}`],
        ['Period', a.from, a.to],
        ['Paid on purchases (receivable)', money(a.paid_total), 'Base', money(a.paid_base)],
        ['Collected on wholesale sales', money(a.collected_total), 'Charged', money(a.charged_total), 'Absorbed', money(a.absorbed_total)],
        ['Deposits made to FBR in year', money(a.deposits_made_total)],
        ['Opening receivable', money(a.opening.receivable), 'Opening payable', money(a.opening.payable)],
        ['Closing receivable balance', money(a.receivable_balance), 'Closing payable to FBR', money(a.payable_balance)],
        [],
        ['By month'],
        ['Month', 'Paid', 'Collected', 'Absorbed', 'Deposited', 'Entries'],
        ...a.by_month.map((m) => [m.month, money(m.paid), money(m.collected), money(m.absorbed), money(m.deposited), m.entries]),
        ['TOTAL', money(a.paid_total), money(a.collected_total), money(a.absorbed_total), money(a.deposits_made_total), a.entry_count],
        [],
        ['By supplier (tax paid)'],
        ['Supplier', 'NTN/CNIC', 'Entries', 'Base', 'Tax paid'],
        ...a.by_supplier.map((p) => [p.party_name, p.party_tax_number, p.entries, money(p.base_total), money(p.amount_total)]),
        [],
        ['By customer (tax collected)'],
        ['Customer', 'NTN/CNIC', 'Entries', 'Base', 'Collected', 'Absorbed', 'Deposited', 'Balance'],
        ...a.by_customer.map((p) => [p.party_name, p.party_tax_number, p.entries, money(p.base_total), money(p.amount_total), money(p.absorbed_total), money(p.deposited_total), money(p.balance)]),
        [],
        ['FBR deposits in year'],
        ['Date', 'Amount', 'Challan No.', 'CPR No.'],
        ...a.deposits.map((d) => [d.deposit_date, money(d.amount), d.challan_no, d.cpr_no]),
      ].map((r) => r.map(csvCell).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition',
        `attachment; filename="advance-tax-236h-annual-${a.year}.csv"`);
      return res.send(lines.join('\n'));
    }
    const direction = kind === 'quarterly' ? 'collected' : 'paid';
    const [rows] = await pool.query(
      `SELECT * FROM advance_tax_entries
       WHERE direction = ? AND entry_date BETWEEN ? AND ?
       ORDER BY entry_date ASC, id ASC`, [direction, from, to]);
    const header = kind === 'quarterly'
      ? ['Date', 'Customer', 'NTN/CNIC', 'ATL status', 'Invoice', 'Gross amount', 'Rate %', 'Advance tax collected', 'Mode', 'CPR No.', 'Challan No.', 'Deposit date', 'Deposited']
      : ['Date', 'Supplier', 'NTN/CNIC', 'Invoice', 'Gross amount', 'Rate %', 'Advance tax paid', 'CPR No.'];
    const lines = [header.join(',')];
    let total = 0;
    for (const r of rows) {
      const e = advanceTax.serializeEntry(r);
      total = r2(total + e.amount);
      lines.push((kind === 'quarterly'
        ? [e.entry_date, e.party_name, e.party_tax_number, e.atl_status, e.invoice_number,
          e.base_amount.toFixed(2), e.rate ?? '', e.amount.toFixed(2), e.mode || '',
          e.cpr_no || '', e.challan_no || '', e.deposit_date || '', e.deposited_amount.toFixed(2)]
        : [e.entry_date, e.party_name, e.party_tax_number, e.invoice_number,
          e.base_amount.toFixed(2), e.rate ?? '', e.amount.toFixed(2), e.cpr_no || '']
      ).map(csvCell).join(','));
    }
    lines.push(['TOTAL', '', '', '', '', '', '', total.toFixed(2)].map(csvCell).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="advance-tax-236h-${kind}-${from}-to-${to}.csv"`);
    res.send(lines.join('\n'));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

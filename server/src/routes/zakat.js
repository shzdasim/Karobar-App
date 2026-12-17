// Zakat snapshot API (2026-12-14, R&D zakat-advance-tax-rd.md §4B).
//   GET    /api/zakat/snapshots            list (paid totals attached)
//   POST   /api/zakat/snapshots            capture live -> draft
//   GET    /api/zakat/snapshots/:id        snapshot + lines + payments
//   PUT    /api/zakat/snapshots/:id        draft only (422 finalised):
//                                          params + manual liabilities
//   DELETE /api/zakat/snapshots/:id        draft only (422 finalised)
//   POST   /api/zakat/snapshots/:id/finalise   freeze immutable
//   POST   /api/zakat/snapshots/:id/revision   finalised -> new linked draft
//   POST   /api/zakat/snapshots/:id/payments   paid tracking (finalised)
//   DELETE /api/zakat/snapshots/:id/payments/:paymentId
//   GET    /api/zakat/snapshots/:id/statement       printable HTML
//   GET    /api/zakat/snapshots/:id/statement.pdf   PDF export
//   GET    /api/zakat/history              year comparison (finalised)
// Settings live in Settings -> Tax & FBR (default OFF); creating a
// snapshot while disabled is a loud 422, reading history always works.
const express = require('express');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { isCalendarDate, todayStr } = require('../helpers');
const { r2 } = require('../services/invoiceCalc');
const { emitActorEvent, currentTerminalId } = require('../services/actorContext');
const zakat = require('../services/zakat');
const { deposit, withdraw, resolveAccount } = require('./accounts');

const router = express.Router();
router.use(authMiddleware);
router.use(async (req, res, next) => {
  try { await zakat.ensureZakatSchema(); } catch { /* migrator backstop */ }
  next();
});

const READ_PERMS = ['zakat.view', 'zakat.manage'];
const MANAGE_PERMS = ['zakat.manage'];

const err422 = (res, message, field) => res.status(422).json({
  message, errors: field ? { [field]: [message] } : {},
});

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

async function loadSnapshot(conn, id) {
  const [rows] = await conn.query('SELECT * FROM zakat_snapshots WHERE id = ? LIMIT 1', [id]);
  return rows[0] || null;
}
async function loadLines(conn, snapshotId) {
  const [rows] = await conn.query(
    'SELECT * FROM zakat_snapshot_lines WHERE snapshot_id = ? ORDER BY sort_order ASC, id ASC',
    [snapshotId]);
  return rows;
}
async function loadPayments(conn, snapshotId) {
  const [rows] = await conn.query(
    'SELECT * FROM zakat_payments WHERE snapshot_id = ? ORDER BY payment_date ASC, id ASC',
    [snapshotId]);
  return rows;
}
function paidSummary(snapshot, payments) {
  const paid = r2(payments.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const due = r2(snapshot.zakat_due);
  return {
    paid_total: paid,
    remaining: r2(Math.max(0, due - paid)),
    overpaid: r2(Math.max(0, paid - due)),
    payment_count: payments.length,
  };
}

// Validate + normalise snapshot parameters from settings defaults with
// per-request overrides. Returns { params } or { error, field }.
function resolveParams(settings, body = {}) {
  const pickEnum = (value, allowed, dflt, field) => {
    if (value === undefined || value === null || value === '') return { value: dflt };
    const v = String(value).trim().toLowerCase();
    if (!allowed.includes(v)) {
      return { error: `The ${field} must be one of: ${allowed.join(', ')}.`, field };
    }
    return { value: v };
  };
  const num = (value, dflt, field, max) => {
    if (value === undefined || value === null || value === '') return { value: dflt };
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || (max !== undefined && n > max)) {
      return { error: `The ${field} must be a number between 0 and ${max ?? 'a large value'}.`, field };
    }
    return { value: r2(n) };
  };
  const date = (value, dflt, field) => {
    if (value === undefined) return { value: dflt };
    if (value === null || value === '') return { value: null };
    const v = String(value).slice(0, 10);
    if (!isCalendarDate(v)) return { error: `The ${field} must be a valid date (YYYY-MM-DD).`, field };
    return { value: v };
  };
  const bool = (value, dflt) => {
    if (value === undefined || value === null) return dflt;
    return (value === true || value === 1 || value === '1'
      || String(value).toLowerCase() === 'true') ? 1 : 0;
  };
  const fields = [
    ['valuation_basis', pickEnum(body.valuation_basis, zakat.VALUATION_BASES,
      settings.zakat_valuation_basis, 'valuation_basis')],
    ['nisab_basis', pickEnum(body.nisab_basis, zakat.NISAB_BASES,
      settings.zakat_nisab_basis, 'nisab_basis')],
    ['silver_price_per_tola', num(body.silver_price_per_tola,
      settings.zakat_silver_price_per_tola, 'silver_price_per_tola')],
    ['gold_price_per_tola', num(body.gold_price_per_tola,
      settings.zakat_gold_price_per_tola, 'gold_price_per_tola')],
    ['metal_price_date', date(body.metal_price_date, settings.zakat_metal_price_date, 'metal_price_date')],
    ['doubtful_percent', num(body.doubtful_percent,
      settings.zakat_doubtful_percent, 'doubtful_percent', 100)],
    ['liabilities_mode', pickEnum(body.liabilities_mode, zakat.LIABILITIES_MODES,
      settings.zakat_liabilities_mode, 'liabilities_mode')],
    ['anniversary_type', pickEnum(body.anniversary_type, zakat.ANNIVERSARY_TYPES,
      settings.zakat_anniversary_type, 'anniversary_type')],
    ['anniversary_date', date(body.anniversary_date, settings.zakat_anniversary_date, 'anniversary_date')],
  ];
  const params = {};
  for (const [key, r] of fields) {
    if (r.error) return r;
    params[key] = r.value;
  }
  params.include_advance_tax = bool(body.include_advance_tax, settings.zakat_include_advance_tax);
  params.metal_price_source = body.metal_price_source !== undefined
    ? (String(body.metal_price_source || '').trim().slice(0, 255) || null)
    : settings.zakat_metal_price_source;
  return { params };
}

function validateManualLiabilities(raw) {
  if (raw === undefined) return { lines: null };
  if (!Array.isArray(raw)) {
    return { error: 'manual_liabilities must be an array.', field: 'manual_liabilities' };
  }
  const lines = [];
  for (const item of raw) {
    const label = String(item?.label || '').trim().slice(0, 255);
    const amount = Number(item?.amount);
    if (!label || !Number.isFinite(amount) || amount < 0) {
      return {
        error: 'Each manual liability needs a label and an amount of 0 or more.',
        field: 'manual_liabilities',
      };
    }
    let dueDate = null;
    if (item.due_date) {
      dueDate = String(item.due_date).slice(0, 10);
      if (!isCalendarDate(dueDate)) {
        return { error: 'Manual liability due_date must be YYYY-MM-DD.', field: 'manual_liabilities' };
      }
    }
    lines.push({
      line_type: 'manual_liability', label, amount: r2(amount),
      due_date: dueDate, is_manual: 1,
      detail: item.notes ? String(item.notes).slice(0, 500) : null,
    });
  }
  return { lines };
}

const TOTALS_COLS = [
  'stock_value', 'stock_retail_value', 'stock_wholesale_value', 'stock_cost_value',
  'expired_stock_value', 'cash_bank_total', 'receivables_total', 'receivables_included',
  'advance_tax_receivable', 'assets_total', 'supplier_payables_total',
  'manual_liabilities_total', 'liabilities_deducted', 'zakatable_base',
  'nisab_amount', 'nisab_met', 'zakat_due', 'rate_percent',
];

async function insertLines(conn, snapshotId, lines) {
  let sort = 0;
  for (const l of lines) {
    await conn.query(
      `INSERT INTO zakat_snapshot_lines
         (snapshot_id, line_type, label, party_type, party_id, account_id,
          quantity, amount, included_amount, due_date, is_manual, detail, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [snapshotId, l.line_type, l.label, l.party_type || null, l.party_id || null,
        l.account_id || null, l.quantity ?? null, r2(l.amount), r2(l.included_amount || 0),
        l.due_date || null, l.is_manual ? 1 : 0, l.detail || null,
        l.sort_order ?? sort]);
    sort += 1;
  }
}

async function persistTotals(conn, snapshotId, totals) {
  const sets = TOTALS_COLS.map((c) => `\`${c}\` = ?`).join(', ');
  await conn.query(`UPDATE zakat_snapshots SET ${sets} WHERE id = ?`,
    [...TOTALS_COLS.map((c) => totals[c]), snapshotId]);
}

async function fullSnapshot(conn, id) {
  const snapshot = await loadSnapshot(conn, id);
  if (!snapshot) return null;
  const lines = await loadLines(conn, id);
  const payments = await loadPayments(conn, id);
  return {
    ...zakat.serializeSnapshot(snapshot, paidSummary(snapshot, payments)),
    lines: lines.map(zakat.serializeLine),
    payments: payments.map(zakat.serializePayment),
  };
}

router.get('/zakat/snapshots', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const settings = await zakat.loadZakatSettings(pool);
    const [rows] = await pool.query(
      'SELECT * FROM zakat_snapshots ORDER BY snapshot_date DESC, id DESC LIMIT 200');
    const [payAgg] = await pool.query(
      `SELECT snapshot_id, COALESCE(SUM(amount), 0) AS paid, COUNT(*) AS c
       FROM zakat_payments GROUP BY snapshot_id`);
    const payMap = new Map(payAgg.map((r) => [Number(r.snapshot_id), r]));
    res.json({
      enabled: settings.zakat_enabled === 1,
      settings,
      data: rows.map((r) => {
        const agg = payMap.get(Number(r.id));
        const paid = agg ? r2(agg.paid) : 0;
        return zakat.serializeSnapshot(r, {
          paid_total: paid,
          remaining: r2(Math.max(0, r2(r.zakat_due) - paid)),
          overpaid: r2(Math.max(0, paid - r2(r.zakat_due))),
          payment_count: agg ? Number(agg.c) : 0,
        });
      }),
    });
  } catch (e) { next(e); }
});

router.post('/zakat/snapshots', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const settings = await zakat.loadZakatSettings(pool);
    if (settings.zakat_enabled !== 1) {
      return err422(res,
        'Zakat is switched off. Enable it in Settings -> Tax & FBR first, then capture a snapshot.',
        'zakat_enabled');
    }
    const b = req.body || {};
    const snapshotDate = String(b.snapshot_date || todayStr()).slice(0, 10);
    if (!isCalendarDate(snapshotDate)) {
      return err422(res, 'The snapshot_date must be a valid date (YYYY-MM-DD).', 'snapshot_date');
    }
    const { params, error, field } = resolveParams(settings, b);
    if (error) return err422(res, error, field);
    const manual = validateManualLiabilities(b.manual_liabilities);
    if (manual.error) return err422(res, manual.error, manual.field);

    const capture = await zakat.captureLive(pool, snapshotDate);
    const lines = zakat.linesFromCapture(capture, params.valuation_basis);
    for (const l of manual.lines || []) lines.push({ ...l, sort_order: lines.length });
    const draft = { snapshot_date: snapshotDate, ...params };
    const totals = zakat.recalculate(draft, lines);

    const id = await withTx(async (conn) => {
      const [ins] = await conn.query(
        `INSERT INTO zakat_snapshots
           (snapshot_date, title, status, revision_number, valuation_basis, nisab_basis,
            silver_price_per_tola, gold_price_per_tola, metal_price_date, metal_price_source,
            doubtful_percent, liabilities_mode, include_advance_tax, anniversary_type,
            anniversary_date, notes, created_by, terminal_id)
         VALUES (?, ?, 'draft', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [snapshotDate,
          String(b.title || '').trim().slice(0, 255) || `Zakat snapshot ${snapshotDate}`,
          params.valuation_basis, params.nisab_basis, params.silver_price_per_tola,
          params.gold_price_per_tola, params.metal_price_date, params.metal_price_source,
          params.doubtful_percent, params.liabilities_mode, params.include_advance_tax,
          params.anniversary_type, params.anniversary_date,
          b.notes ? String(b.notes).slice(0, 2000) : null,
          req.user?.id || null, currentTerminalId()]);
      const newId = Number(ins.insertId);
      await insertLines(conn, newId, lines);
      await persistTotals(conn, newId, totals);
      await emitActorEvent(conn, {
        action: 'zakat_snapshot_created', entityType: 'zakat_snapshot', entityId: newId,
        detail: { snapshot_date: snapshotDate, zakatable_base: totals.zakatable_base, zakat_due: totals.zakat_due },
      });
      return newId;
    });
    res.status(201).json({ message: 'Zakat snapshot draft captured', data: await fullSnapshot(pool, id) });
  } catch (e) { next(e); }
});

router.get('/zakat/snapshots/:id', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const data = await fullSnapshot(pool, req.params.id);
    if (!data) return res.status(404).json({ message: 'Zakat snapshot not found.' });
    res.json({ data });
  } catch (e) { next(e); }
});

router.put('/zakat/snapshots/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const snapshot = await loadSnapshot(pool, req.params.id);
    if (!snapshot) return res.status(404).json({ message: 'Zakat snapshot not found.' });
    if (snapshot.status !== 'draft') {
      return err422(res,
        'This zakat snapshot is finalised and immutable. Create a revision to change it.',
        'status');
    }
    const b = req.body || {};
    const settings = await zakat.loadZakatSettings(pool);
    // Draft edits start from the snapshot's own frozen parameters, not
    // today's settings — only fields sent in the body change.
    const base = {
      zakat_valuation_basis: snapshot.valuation_basis,
      zakat_nisab_basis: snapshot.nisab_basis,
      zakat_silver_price_per_tola: snapshot.silver_price_per_tola,
      zakat_gold_price_per_tola: snapshot.gold_price_per_tola,
      zakat_metal_price_date: snapshot.metal_price_date,
      zakat_metal_price_source: snapshot.metal_price_source,
      zakat_doubtful_percent: snapshot.doubtful_percent,
      zakat_liabilities_mode: snapshot.liabilities_mode,
      zakat_include_advance_tax: snapshot.include_advance_tax,
      zakat_anniversary_type: snapshot.anniversary_type,
      zakat_anniversary_date: snapshot.anniversary_date,
    };
    const { params, error, field } = resolveParams({ ...settings, ...base }, b);
    if (error) return err422(res, error, field);
    const manual = validateManualLiabilities(b.manual_liabilities);
    if (manual.error) return err422(res, manual.error, manual.field);
    const snapshotDate = b.snapshot_date !== undefined
      ? String(b.snapshot_date).slice(0, 10) : String(snapshot.snapshot_date).slice(0, 10);
    if (!isCalendarDate(snapshotDate)) {
      return err422(res, 'The snapshot_date must be a valid date (YYYY-MM-DD).', 'snapshot_date');
    }

    await withTx(async (conn) => {
      const lines = await loadLines(conn, snapshot.id);
      let kept = lines.filter((l) => l.line_type !== 'manual_liability');
      if (manual.lines !== null) {
        kept = [...kept, ...manual.lines.map((l, i) => ({ ...l, sort_order: kept.length + i }))];
      } else {
        kept = lines;
      }
      const totals = zakat.recalculate(
        { snapshot_date: snapshotDate, ...params }, kept);
      await conn.query(
        `UPDATE zakat_snapshots SET snapshot_date = ?, title = ?, valuation_basis = ?,
           nisab_basis = ?, silver_price_per_tola = ?, gold_price_per_tola = ?,
           metal_price_date = ?, metal_price_source = ?, doubtful_percent = ?,
           liabilities_mode = ?, include_advance_tax = ?, anniversary_type = ?,
           anniversary_date = ?, notes = ? WHERE id = ?`,
        [snapshotDate,
          b.title !== undefined ? String(b.title || '').trim().slice(0, 255) || snapshot.title : snapshot.title,
          params.valuation_basis, params.nisab_basis, params.silver_price_per_tola,
          params.gold_price_per_tola, params.metal_price_date, params.metal_price_source,
          params.doubtful_percent, params.liabilities_mode, params.include_advance_tax,
          params.anniversary_type, params.anniversary_date,
          b.notes !== undefined ? (b.notes ? String(b.notes).slice(0, 2000) : null) : snapshot.notes,
          snapshot.id]);
      if (manual.lines !== null) {
        await conn.query(
          "DELETE FROM zakat_snapshot_lines WHERE snapshot_id = ? AND line_type = 'manual_liability'",
          [snapshot.id]);
        await insertLines(conn, snapshot.id,
          kept.filter((l) => l.line_type === 'manual_liability'));
      }
      for (const l of kept) {
        if (l.id) {
          await conn.query(
            'UPDATE zakat_snapshot_lines SET label = ?, amount = ?, included_amount = ? WHERE id = ?',
            [l.label, r2(l.amount), r2(l.included_amount || 0), l.id]);
        }
      }
      await persistTotals(conn, snapshot.id, totals);
      await emitActorEvent(conn, {
        action: 'zakat_snapshot_updated', entityType: 'zakat_snapshot', entityId: snapshot.id,
        detail: { zakatable_base: totals.zakatable_base, zakat_due: totals.zakat_due },
      });
    });
    res.json({ message: 'Zakat snapshot draft updated', data: await fullSnapshot(pool, snapshot.id) });
  } catch (e) { next(e); }
});

router.delete('/zakat/snapshots/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const snapshot = await loadSnapshot(pool, req.params.id);
    if (!snapshot) return res.status(404).json({ message: 'Zakat snapshot not found.' });
    if (snapshot.status !== 'draft') {
      return err422(res,
        'A finalised zakat snapshot cannot be deleted. It is the frozen record for that year.',
        'status');
    }
    await withTx(async (conn) => {
      await conn.query('DELETE FROM zakat_snapshot_lines WHERE snapshot_id = ?', [snapshot.id]);
      await conn.query('DELETE FROM zakat_snapshots WHERE id = ?', [snapshot.id]);
      await emitActorEvent(conn, {
        action: 'zakat_snapshot_deleted', entityType: 'zakat_snapshot', entityId: snapshot.id,
        detail: { snapshot_date: String(snapshot.snapshot_date).slice(0, 10) },
      });
    });
    res.json({ message: 'Zakat snapshot draft deleted' });
  } catch (e) { next(e); }
});

router.post('/zakat/snapshots/:id/finalise', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const snapshot = await loadSnapshot(pool, req.params.id);
    if (!snapshot) return res.status(404).json({ message: 'Zakat snapshot not found.' });
    if (snapshot.status !== 'draft') {
      return err422(res, 'This zakat snapshot is already finalised.', 'status');
    }
    const price = snapshot.nisab_basis === 'gold'
      ? Number(snapshot.gold_price_per_tola) : Number(snapshot.silver_price_per_tola);
    if (!(price > 0)) {
      return err422(res,
        `Enter the ${snapshot.nisab_basis} price per tola before finalising — nisab cannot be worked out without it.`,
        snapshot.nisab_basis === 'gold' ? 'gold_price_per_tola' : 'silver_price_per_tola');
    }
    await withTx(async (conn) => {
      // Re-verify inside the transaction: a concurrent finalise must not
      // double-freeze.
      const [rows] = await conn.query(
        'SELECT status FROM zakat_snapshots WHERE id = ? FOR UPDATE', [snapshot.id]);
      if (!rows.length || rows[0].status !== 'draft') {
        const e = new Error('This zakat snapshot is already finalised.');
        e.status = 422; throw e;
      }
      await conn.query(
        `UPDATE zakat_snapshots SET status = 'finalised', finalised_by = ?,
           finalised_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [req.user?.id || null, snapshot.id]);
      await emitActorEvent(conn, {
        action: 'zakat_snapshot_finalised', entityType: 'zakat_snapshot', entityId: snapshot.id,
        detail: {
          snapshot_date: String(snapshot.snapshot_date).slice(0, 10),
          zakatable_base: r2(snapshot.zakatable_base), nisab_amount: r2(snapshot.nisab_amount),
          zakat_due: r2(snapshot.zakat_due),
        },
      });
    });
    res.json({ message: 'Zakat snapshot finalised', data: await fullSnapshot(pool, snapshot.id) });
  } catch (e) {
    if (e.status === 422) return err422(res, e.message, 'status');
    next(e);
  }
});

router.post('/zakat/snapshots/:id/revision', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const snapshot = await loadSnapshot(pool, req.params.id);
    if (!snapshot) return res.status(404).json({ message: 'Zakat snapshot not found.' });
    if (snapshot.status !== 'finalised') {
      return err422(res,
        'Only a finalised snapshot needs a revision — a draft can be edited directly.',
        'status');
    }
    const lines = await loadLines(pool, snapshot.id);
    const id = await withTx(async (conn) => {
      const [ins] = await conn.query(
        `INSERT INTO zakat_snapshots
           (snapshot_date, title, status, revision_of_id, revision_number, valuation_basis,
            nisab_basis, silver_price_per_tola, gold_price_per_tola, metal_price_date,
            metal_price_source, doubtful_percent, liabilities_mode, include_advance_tax,
            anniversary_type, anniversary_date, notes, created_by, terminal_id)
         VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [String(snapshot.snapshot_date).slice(0, 10),
          `${snapshot.title || 'Zakat snapshot'} (revision ${(Number(snapshot.revision_number) || 1) + 1})`,
          snapshot.id, (Number(snapshot.revision_number) || 1) + 1,
          snapshot.valuation_basis, snapshot.nisab_basis, snapshot.silver_price_per_tola,
          snapshot.gold_price_per_tola,
          snapshot.metal_price_date ? String(snapshot.metal_price_date).slice(0, 10) : null,
          snapshot.metal_price_source, snapshot.doubtful_percent, snapshot.liabilities_mode,
          snapshot.include_advance_tax, snapshot.anniversary_type,
          snapshot.anniversary_date ? String(snapshot.anniversary_date).slice(0, 10) : null,
          snapshot.notes, req.user?.id || null, currentTerminalId()]);
      const newId = Number(ins.insertId);
      const copied = lines.map((l) => ({ ...l, id: undefined }));
      const totals = zakat.recalculate(
        { ...snapshot, snapshot_date: String(snapshot.snapshot_date).slice(0, 10) }, copied);
      await insertLines(conn, newId, copied);
      await persistTotals(conn, newId, totals);
      await emitActorEvent(conn, {
        action: 'zakat_snapshot_revision', entityType: 'zakat_snapshot', entityId: newId,
        detail: { revision_of_id: Number(snapshot.id) },
      });
      return newId;
    });
    res.status(201).json({
      message: 'Revision draft created from the finalised snapshot',
      data: await fullSnapshot(pool, id),
    });
  } catch (e) { next(e); }
});

// Zakat payment money movement: cash withdraws Cash in Hand (or a named
// cash account), bank / bank_deducted withdraw the named bank account,
// other withdraws a named account when one is given. 'advance' records
// zakat paid before the snapshot — that money already left, so it moves
// nothing again. Deleting a payment deposits the movement back.
async function resolveZakatAccount(conn, method, accountId) {
  const fail422 = (message, field = 'account_id') => {
    const e = new Error(message);
    e.status = 422;
    e.body = { message, errors: { [field]: [message] } };
    throw e;
  };
  if (method === 'advance') return null;
  if (method === 'cash' && !accountId) return resolveAccount(conn, null, 'cash');
  if (!accountId) {
    if (method === 'other') return null;
    fail422(`A ${method.replace(/_/g, ' ')} zakat payment must name the account it is paid from. Please select the account.`);
  }
  const [rows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
  const account = rows[0];
  if (!account) fail422('The selected account does not exist.');
  if (!account.is_active) fail422('The selected account is inactive.');
  const expected = method === 'cash' ? 'cash'
    : (method === 'bank' || method === 'bank_deducted') ? 'bank' : null;
  if (expected && account.type !== expected) {
    fail422(`A ${method.replace(/_/g, ' ')} zakat payment must move a ${expected} account, not ${account.name} (${account.type}).`);
  }
  return account;
}

router.post('/zakat/snapshots/:id/payments', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const b = req.body || {};
    const amount = r2(Number(b.amount) || 0);
    if (!(amount > 0)) return err422(res, 'The payment amount must be greater than zero.', 'amount');
    const paymentDate = String(b.payment_date || todayStr()).slice(0, 10);
    if (!isCalendarDate(paymentDate)) {
      return err422(res, 'The payment_date must be a valid date (YYYY-MM-DD).', 'payment_date');
    }
    const method = String(b.method || 'cash').toLowerCase();
    if (!zakat.PAYMENT_METHODS.includes(method)) {
      return err422(res, `The method must be one of: ${zakat.PAYMENT_METHODS.join(', ')}.`, 'method');
    }
    if (b.account_id !== undefined && b.account_id !== null && b.account_id !== ''
      && (!Number.isInteger(Number(b.account_id)) || Number(b.account_id) <= 0)) {
      return err422(res, 'The selected account id is invalid.', 'account_id');
    }
    const recipient = String(b.recipient || '').trim().slice(0, 255) || null;
    const reference = String(b.reference || '').trim().slice(0, 255) || null;
    const idemKey = b.idempotency_key || req.headers['idempotency-key'] || null;
    const out = await withTx(async (conn) => {
      const [snapRows] = await conn.query(
        'SELECT * FROM zakat_snapshots WHERE id = ? LIMIT 1 FOR UPDATE', [req.params.id]);
      const snapshot = snapRows[0];
      if (!snapshot) return { status: 404, body: { message: 'Zakat snapshot not found.' } };
      if (snapshot.status !== 'finalised') {
        return { status: 422, body: {
          message: 'Payments are recorded against a finalised snapshot. Finalise the draft first.',
          errors: { status: ['Payments are recorded against a finalised snapshot. Finalise the draft first.'] } } };
      }
      if (idemKey) {
        const [existing] = await conn.query(
          'SELECT * FROM zakat_payments WHERE idempotency_key = ? LIMIT 1',
          [String(idemKey).slice(0, 191)]);
        if (existing.length) {
          const ex = existing[0];
          const mismatch = Number(ex.snapshot_id) !== Number(snapshot.id)
            || r2(Number(ex.amount)) !== amount
            || String(ex.payment_date).slice(0, 10) !== paymentDate
            || ex.method !== method
            || (ex.recipient || null) !== recipient
            || (b.account_id && Number(ex.account_id || 0) !== Number(b.account_id));
          if (mismatch) {
            return { status: 409, body: {
              message: 'Idempotency key already used with a different zakat payment.',
              already_posted: true, payload_mismatch: true, payment_id: Number(ex.id) } };
          }
          return { status: 200, snapshot, paymentId: Number(ex.id), replay: true };
        }
      }
      const payments = await loadPayments(conn, snapshot.id);
      const summary = paidSummary(snapshot, payments);
      if (amount > summary.remaining + 0.009) {
        return { status: 422, body: {
          message: `Payment Rs. ${amount.toFixed(2)} exceeds the zakat remaining Rs. ${summary.remaining.toFixed(2)} (due Rs. ${r2(snapshot.zakat_due).toFixed(2)}, already paid Rs. ${summary.paid_total.toFixed(2)}).`,
          errors: { amount: [`Exceeds zakat remaining Rs. ${summary.remaining.toFixed(2)}.`] } } };
      }
      const account = await resolveZakatAccount(
        conn, method, b.account_id ? Number(b.account_id) : null);
      const [ins] = await conn.query(
        `INSERT INTO zakat_payments
           (snapshot_id, payment_date, amount, recipient, method, account_id,
            reference, notes, idempotency_key, created_by, terminal_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [snapshot.id, paymentDate, amount, recipient, method,
          account ? account.id : null, reference,
          b.notes ? String(b.notes).slice(0, 1000) : null,
          idemKey ? String(idemKey).slice(0, 191) : null,
          req.user?.id || null, currentTerminalId()]);
      const newId = Number(ins.insertId);
      if (account) {
        await withdraw(conn, account, amount, 'zakat_payment', newId,
          `Zakat payment${recipient ? ` to ${recipient}` : ''} (${method.replace(/_/g, ' ')})`,
          req.user?.id || null, { allowNegative: account.type === 'cash' });
      }
      await emitActorEvent(conn, {
        action: 'zakat_payment_recorded', entityType: 'zakat_snapshot', entityId: snapshot.id,
        detail: { payment_id: newId, amount, method, payment_date: paymentDate, account_id: account?.id || null },
      });
      return { status: 201, snapshot, paymentId: newId, replay: false };
    });
    if (out.body) return res.status(out.status).json(out.body);
    const data = await fullSnapshot(pool, out.snapshot.id);
    res.status(out.status).json({
      message: out.replay ? 'Zakat payment already recorded' : 'Zakat payment recorded',
      ...(out.replay ? { already_posted: true } : {}),
      data: { payment_id: out.paymentId, ...paidSummary(out.snapshot, data.payments), snapshot: data },
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    if (e.status === 422) return res.status(422).json({ message: e.message });
    next(e);
  }
});

router.delete('/zakat/snapshots/:id/payments/:paymentId',
  requirePerm(...MANAGE_PERMS), async (req, res, next) => {
    try {
      const snapshot = await loadSnapshot(pool, req.params.id);
      if (!snapshot) return res.status(404).json({ message: 'Zakat snapshot not found.' });
      const out = await withTx(async (conn) => {
        const [rows] = await conn.query(
          'SELECT * FROM zakat_payments WHERE id = ? AND snapshot_id = ? LIMIT 1 FOR UPDATE',
          [req.params.paymentId, snapshot.id]);
        if (!rows.length) return null;
        const payment = rows[0];
        // Reverse the money movement first (same tx): deposit back into
        // the account the payment withdrew from. Legacy/advance payments
        // moved nothing, so they reverse nothing.
        const [txns] = await conn.query(
          `SELECT * FROM account_transactions
            WHERE reference_type = 'zakat_payment' AND reference_id = ?
              AND type = 'withdrawal' ORDER BY id DESC LIMIT 1`, [payment.id]);
        if (txns.length) {
          const [[acc]] = await conn.query(
            'SELECT * FROM accounts WHERE id = ? LIMIT 1', [txns[0].account_id]);
          if (acc) {
            await deposit(conn, acc, r2(Number(txns[0].amount)),
              'zakat_payment_reversal', Number(payment.id),
              'Zakat payment deleted — reversal', req.user?.id || null);
          }
        }
        await conn.query('DELETE FROM zakat_payments WHERE id = ?', [payment.id]);
        await emitActorEvent(conn, {
          action: 'zakat_payment_deleted', entityType: 'zakat_snapshot', entityId: snapshot.id,
          detail: { payment_id: Number(payment.id), amount: r2(payment.amount) },
        });
        return true;
      });
      if (!out) return res.status(404).json({ message: 'Zakat payment not found.' });
      const data = await fullSnapshot(pool, snapshot.id);
      res.json({ message: 'Zakat payment deleted', data: { ...paidSummary(snapshot, data.payments), snapshot: data } });
    } catch (e) { next(e); }
  });

// Year comparison: finalised snapshots oldest -> newest with the change
// against the previous finalised year.
router.get('/zakat/history', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      `SELECT * FROM zakat_snapshots WHERE status = 'finalised'
       ORDER BY snapshot_date ASC, id ASC LIMIT 100`);
    const [payAgg] = await pool.query(
      `SELECT snapshot_id, COALESCE(SUM(amount), 0) AS paid FROM zakat_payments GROUP BY snapshot_id`);
    const payMap = new Map(payAgg.map((r) => [Number(r.snapshot_id), r2(r.paid)]));
    let prev = null;
    const data = rows.map((r) => {
      const paid = payMap.get(Number(r.id)) || 0;
      const row = zakat.serializeSnapshot(r, {
        paid_total: paid,
        remaining: r2(Math.max(0, r2(r.zakat_due) - paid)),
        base_change: prev ? r2(r2(r.zakatable_base) - r2(prev.zakatable_base)) : null,
        due_change: prev ? r2(r2(r.zakat_due) - r2(prev.zakat_due)) : null,
        previous_snapshot_id: prev ? Number(prev.id) : null,
      });
      prev = r;
      return row;
    });
    res.json({ data });
  } catch (e) { next(e); }
});

const esc = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');
const money = (v) => `Rs. ${Number(v || 0).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function statementSections(s) {
  const byType = (type) => s.lines.filter((l) => l.line_type === type);
  const lineRows = (lines, showIncluded) => lines.map((l) => [
    l.label + (l.due_date ? ` (due ${l.due_date})` : ''),
    money(l.amount),
    ...(showIncluded ? [money(l.included_amount)] : []),
  ]);
  const sections = [
    {
      title: 'Zakatable assets',
      headers: ['Item', 'Amount', 'Counted'],
      rows: [
        ...lineRows(byType('stock'), true),
        ...lineRows(byType('cash_bank'), true),
        ...lineRows(byType('receivable'), true),
        ...lineRows(byType('advance_tax'), true),
      ],
      footer: ['Total assets counted', '', money(s.assets_total)],
    },
    {
      title: 'Liabilities',
      headers: ['Item', 'Amount', 'Deducted'],
      rows: [
        ...lineRows(byType('supplier_payable'), true),
        ...lineRows(byType('manual_liability'), true),
      ],
      footer: ['Total deducted', '', money(s.liabilities_deducted)],
    },
    {
      title: 'Calculation',
      headers: ['Item', 'Amount'],
      rows: [
        ['Zakatable base', money(s.zakatable_base)],
        [`Nisab (${s.nisab_basis === 'gold' ? '7.5 tola gold' : '52.5 tola silver'} @ ${money(s.nisab_basis === 'gold' ? s.gold_price_per_tola : s.silver_price_per_tola)}/tola)`,
          money(s.nisab_amount)],
        ['Nisab reached', s.nisab_met ? 'Yes' : 'No — no zakat due'],
        [`Zakat due @ ${s.rate_percent}%`, money(s.zakat_due)],
        ['Paid so far', money(s.paid_total)],
        ['Remaining', money(s.remaining)],
      ],
    },
  ];
  if (s.payments.length) {
    sections.push({
      title: 'Payments',
      headers: ['Date', 'Recipient', 'Method', 'Amount'],
      rows: s.payments.map((p) => [p.payment_date, p.recipient || '', p.method, money(p.amount)]),
      footer: ['Total paid', '', '', money(s.paid_total)],
    });
  }
  return sections;
}

function statementMeta(s) {
  return [
    `Snapshot date: ${s.snapshot_date} | Status: ${s.status}${s.revision_number > 1 ? ` | Revision ${s.revision_number}` : ''}`,
    `Stock valuation: ${s.valuation_basis} (retail ${money(s.stock_retail_value)}, wholesale ${money(s.stock_wholesale_value)}, cost ${money(s.stock_cost_value)}; expired excluded ${money(s.expired_stock_value)})`,
    `Receivables ${money(s.receivables_total)} with ${s.doubtful_percent}% doubtful excluded -> counted ${money(s.receivables_included)}`,
    `Liabilities mode: ${s.liabilities_mode} | Advance tax receivable ${s.include_advance_tax ? 'included' : 'not included'} (${money(s.advance_tax_receivable)})`,
    `Metal price${s.metal_price_date ? ` on ${s.metal_price_date}` : ''}${s.metal_price_source ? ` (${s.metal_price_source})` : ''}: silver ${money(s.silver_price_per_tola)}/tola, gold ${money(s.gold_price_per_tola)}/tola`,
    `Anniversary: ${s.anniversary_type}${s.anniversary_date ? ` (${s.anniversary_date})` : ''} | Rate ${s.rate_percent}%`,
  ];
}

const STATEMENT_NOTE = 'Self-assessed zakat calculation from Karobar-App. '
  + 'Method choices (stock valuation, nisab basis, doubtful receivables, liabilities, '
  + 'advance-tax inclusion) are the shop settings frozen into this snapshot — '
  + 'please confirm the method with a scholar. Bank-deducted zakat on savings '
  + 'accounts does not discharge zakat on stock, cash and receivables.';

router.get('/zakat/snapshots/:id/statement', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const s = await fullSnapshot(pool, req.params.id);
    if (!s) return res.status(404).json({ message: 'Zakat snapshot not found.' });
    const sections = statementSections(s).map((sec) => `
      <h2>${esc(sec.title)}</h2>
      <table><thead><tr>${sec.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
      <tbody>${sec.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}
      ${sec.footer ? `<tr class="footer">${sec.footer.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>` : ''}
      </tbody></table>`).join('');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html><head><meta charset="utf-8">
      <title>Zakat Statement ${esc(s.snapshot_date)}</title>
      <style>body{font-family:Arial,sans-serif;margin:32px;color:#111}
      h1{font-size:20px}h2{font-size:15px;margin-top:24px}
      table{border-collapse:collapse;width:100%;margin-top:8px}
      th,td{border:1px solid #ccc;padding:6px 8px;font-size:13px;text-align:left}
      td:last-child,th:last-child{text-align:right}
      tr.footer td{font-weight:bold;background:#f3f4f6}
      .meta{font-size:13px;line-height:1.6}.note{font-size:12px;color:#444;margin-top:24px}
      @media print{button{display:none}}</style></head><body>
      <h1>Zakat Statement — ${esc(s.title || s.snapshot_date)}</h1>
      <div class="meta">${statementMeta(s).map((m) => `<div>${esc(m)}</div>`).join('')}</div>
      ${sections}
      <p class="note">${esc(STATEMENT_NOTE)}</p>
      <button onclick="window.print()">Print</button>
      </body></html>`);
  } catch (e) { next(e); }
});

router.get('/zakat/snapshots/:id/statement.pdf', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const s = await fullSnapshot(pool, req.params.id);
    if (!s) return res.status(404).json({ message: 'Zakat snapshot not found.' });
    const { buildReportPdfBuffer } = require('../services/pdfGenerator');
    const pdf = await buildReportPdfBuffer({
      title: `Zakat Statement — ${s.title || s.snapshot_date}`,
      meta: statementMeta(s),
      tables: statementSections(s),
      note: STATEMENT_NOTE,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      `attachment; filename="zakat-statement-${s.snapshot_date}.pdf"`);
    res.send(pdf);
  } catch (e) { next(e); }
});

module.exports = router;

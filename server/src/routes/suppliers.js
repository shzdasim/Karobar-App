// Suppliers routes — mirrors Laravel SupplierController.
const express = require('express');
const { pool } = require('../db');
const { makeCrud } = require('../crud');
const { todayStr, validatePartyContact } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const advanceTax = require('../services/advanceTax');

const router = express.Router();
router.use(authMiddleware);
router.use(async (req, res, next) => {
  try { await advanceTax.ensureAdvanceTaxSchema(); } catch { /* migrator backstop */ }
  next();
});
function validateAtl(data) {
  if (data.atl_status !== undefined && data.atl_status !== null && data.atl_status !== '') {
    const atl = String(data.atl_status).toLowerCase().trim();
    if (!advanceTax.ATL_STATUSES.includes(atl)) {
      return { atl_status: [`The atl_status must be one of: ${advanceTax.ATL_STATUSES.join(', ')}.`] };
    }
    data.atl_status = atl;
  }
  return {};
}

// Supplier name guard (full-page test): "  Acme  " was stored
// untrimmed, a spaces-only name passed as a real name, and "ACME"
// duplicated "Acme" (the generic unique check is exact-match, which
// is case-sensitive on SQLite). Trim, reject blank, and reject a
// case-insensitive duplicate (trimming stored names too, so a legacy
// padded row still collides) on create and update alike.
async function validateSupplierName(data, existing = null) {
  if (data.name === undefined) return {};
  if (data.name === null || typeof data.name === 'object') {
    return { name: ['The name field is required.'] };
  }
  data.name = String(data.name).trim();
  if (data.name === '') return { name: ['The name field is required.'] };
  // Unchanged name on update (case/padding aside) never blocks the
  // edit — a legacy duplicate pair stays editable until renamed.
  if (existing && String(existing.name || '').trim().toLowerCase() === data.name.toLowerCase()) return {};
  const [dup] = existing
    ? await pool.query('SELECT id FROM suppliers WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ? LIMIT 1', [data.name, existing.id])
    : await pool.query('SELECT id FROM suppliers WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1', [data.name]);
  if (dup.length) return { name: ['The name has already been taken.'] };
  return {};
}

// Day-mimic fix: the suppliers list rendered `current_payable`, which
// the API never returned, so every supplier showed Payable Rs. 0 while
// the ledger header showed the real due (e.g. 32,000). Payable is the
// supplier-ledger net on a cash basis (invoice rows read through from
// purchase_invoices, allocated payments stepping once on their payment
// row, manual/opening rows included) plus any shortfall on a Debit
// purchase invoice, which has no ledger row. A legacy Debit invoice
// with total_paid 0 was paid in full at the counter, due 0.
const payableSql = (idRef) => `ROUND((
  COALESCE((
    SELECT SUM(CASE
      WHEN sl.entry_type = 'payment' THEN -COALESCE(sl.debited_amount, 0)
      WHEN sl.entry_type = 'invoice' AND pi.id IS NOT NULL THEN
        pi.total_amount - CASE
          WHEN pi.total_amount <= 0 THEN 0
          WHEN (COALESCE(pi.total_paid, 0) - COALESCE(a.alloc, 0)) <= 0 THEN 0
          WHEN (COALESCE(pi.total_paid, 0) - COALESCE(a.alloc, 0)) >= pi.total_amount THEN pi.total_amount
          ELSE (COALESCE(pi.total_paid, 0) - COALESCE(a.alloc, 0)) END
      ELSE COALESCE(sl.invoice_total, 0) - COALESCE(sl.total_paid, 0) END)
    FROM supplier_ledgers sl
    LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
    LEFT JOIN (
      SELECT pa.invoice_id, SUM(pa.amount) AS alloc FROM payment_allocations pa
      JOIN payments p ON p.id = pa.payment_id AND p.status = 'posted'
      WHERE pa.invoice_type = 'purchase_invoice' GROUP BY pa.invoice_id
    ) a ON a.invoice_id = sl.purchase_invoice_id
    WHERE sl.supplier_id = ${idRef}
  ), 0)
  + COALESCE((
    SELECT SUM(CASE
      WHEN COALESCE(pi2.total_paid, 0) <= 0 THEN 0
      WHEN pi2.total_amount > pi2.total_paid THEN pi2.total_amount - pi2.total_paid
      ELSE 0 END)
    FROM purchase_invoices pi2
    WHERE pi2.supplier_id = ${idRef}
      AND COALESCE(pi2.invoice_type, 'debit') = 'debit'
      AND (pi2.status IS NULL OR pi2.status != 'reversed')
      AND NOT EXISTS (
        SELECT 1 FROM supplier_ledgers sl2
        WHERE sl2.purchase_invoice_id = pi2.id AND sl2.entry_type = 'invoice')
  ), 0)
), 2)`;

const SUPPLIER_FIELDS = ['name', 'address', 'phone', 'credit_limit', 'credit_days', 'email',
  'tax_number', 'tax_status', 'expiry_return_policy', 'expiry_return_months',
  'expiry_return_days', 'expiry_return_notes', 'atl_status', 'atl_verified_at'];

const crud = makeCrud({
  table: 'suppliers',
  perm: 'supplier',
  plainWhenUnpaged: true,
  searchCols: ['name', 'phone', 'email'],
  searchSelect: 'id, name, phone, email, address, credit_limit, credit_days, tax_number, tax_status, atl_status',
  indexSelect: `suppliers.*, ${payableSql('suppliers.id')} AS current_payable`,
  indexOrder: 'name',
  storeFields: SUPPLIER_FIELDS,
  updateFields: SUPPLIER_FIELDS,
  uniqueFields: ['name'],
  exportHeaders: ['name', 'address', 'phone', 'email', 'credit_limit', 'credit_days', 'tax_number', 'tax_status'],
  exportRow: (s) => [s.name, s.address, s.phone, s.email, s.credit_limit, s.credit_days, s.tax_number, s.tax_status],
  beforeStore: async (b, data) => {
    if (data.name === undefined) return { __validationErrors: { name: ['The name field is required.'] } };
    // SWEEP2-A1-BUG-10: same email / credit_limit validation as customers.
    const errors = { ...(await validateSupplierName(data)), ...validatePartyContact(data), ...validateAtl(data) };
    if (Object.keys(errors).length) return { __validationErrors: errors };
    return data;
  },
  beforeUpdate: async (b, data, existing) => {
    const errors = { ...(await validateSupplierName(data, existing)), ...validatePartyContact(data), ...validateAtl(data) };
    if (Object.keys(errors).length) return { __validationErrors: errors };
    return data;
  },
  deleteGuard: async (supplier) => {
    const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM purchase_invoices WHERE supplier_id = ?', [supplier.id]);
    if (Number(c.n) > 0) return 'Cannot delete: supplier has purchase invoices.';
    // R18-BUG-02 (cascade class): supplier_ledgers.supplier_id is
    // ON DELETE CASCADE, so deleting a supplier silently destroyed its
    // ledger history. Block the delete while ledger rows exist.
    const [[l]] = await pool.query('SELECT COUNT(*) AS n FROM supplier_ledgers WHERE supplier_id = ?', [supplier.id]);
    if (Number(l.n) > 0) return 'Cannot delete: supplier has ledger entries.';
    return null;
  },
});

// GET /api/suppliers/:supplier/credit-summary
router.get('/:supplier/credit-summary', requirePerm('supplier.view'), async (req, res, next) => {
  try {
    const id = req.params.supplier;
    const [rows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Supplier not found' });
    const s = rows[0];
    const [[bal]] = await pool.query(
      `SELECT ${payableSql('?')} AS net`, [id, id]);
    const netBalance = Math.round(Number(bal.net) * 100) / 100;
    const creditLimit = s.credit_limit !== null && s.credit_limit !== undefined ? Number(s.credit_limit) : null;
    const availableCredit = creditLimit !== null ? Math.max(0, Math.round((creditLimit - netBalance) * 100) / 100) : null;
    const today = todayStr();
    const [open] = await pool.query(
      `SELECT id, posted_number, posted_date, due_date, total_amount, total_paid, (total_amount - total_paid) AS due
       FROM purchase_invoices
       WHERE supplier_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')
         AND (total_amount - total_paid) > 0 ORDER BY posted_date`,
      [id]
    );
    let totalOverdue = 0, overdueCount = 0, oldestDue = null;
    for (const inv of open) {
      const dueDate = String(inv.due_date || inv.posted_date || '').slice(0, 10);
      if (dueDate && dueDate < today) {
        totalOverdue += Number(inv.due);
        overdueCount++;
        if (!oldestDue || dueDate < oldestDue) oldestDue = dueDate;
      }
    }
    res.json({
      supplier_id: s.id, name: s.name, phone: s.phone,
      credit_status: s.credit_status || 'active',
      credit_limit: creditLimit, credit_days: s.credit_days ?? 30,
      net_balance: netBalance, current_balance: netBalance,
      available_credit: availableCredit,
      is_limit_exceeded: creditLimit !== null && creditLimit > 0 && netBalance > creditLimit,
      total_outstanding: netBalance,
      total_overdue: Math.round(totalOverdue * 100) / 100,
      overdue_invoices_count: overdueCount, oldest_due_date: oldestDue,
    });
  } catch (e) { next(e); }
});

router.use(crud);
module.exports = router;

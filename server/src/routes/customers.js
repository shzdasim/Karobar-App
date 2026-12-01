// Customers routes — mirrors Laravel CustomerController.
const express = require('express');
const { pool } = require('../db');
const { makeCrud } = require('../crud');
const { serialize, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

const CUSTOMER_FIELDS = ['name', 'email', 'phone', 'address', 'credit_limit', 'credit_days',
  'credit_status', 'tax_number', 'tax_status', 'is_regular', 'refill_cycle', 'refill_custom_days',
  'reminder_lead_days', 'next_refill_date', 'last_refill_reminded_at', 'last_refill_collected_at',
  'reminder_language', 'regular_notes'];

const crud = makeCrud({
  table: 'customers',
  perm: 'customer',
  searchCols: ['name', 'phone', 'email'],
  searchSelect: 'id, name, email, phone, address, credit_limit, credit_days, credit_status, tax_number, tax_status, is_regular',
  indexSelect: 'customers.*',
  indexOrder: 'name',
  searchOrder: "CASE WHEN LOWER(TRIM(name)) LIKE '%walk%in%' THEN 0 ELSE 1 END, name",
  storeFields: CUSTOMER_FIELDS,
  updateFields: CUSTOMER_FIELDS,
  uniqueFields: ['name', 'email'],
  exportHeaders: ['name', 'email', 'phone', 'address', 'credit_limit', 'credit_days', 'credit_status', 'tax_number', 'tax_status'],
  exportRow: (c) => [c.name, c.email, c.phone, c.address, c.credit_limit, c.credit_days, c.credit_status, c.tax_number, c.tax_status],
  beforeStore: async (b, data) => {
    if (!data.name) return false;
    if (data.is_regular !== undefined) data.is_regular = data.is_regular ? 1 : 0;
    return data;
  },
  beforeUpdate: async (b, data) => {
    if (data.is_regular !== undefined) data.is_regular = data.is_regular ? 1 : 0;
    return data;
  },
  deleteGuard: async (customer) => {
    const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM sale_invoices WHERE customer_id = ?', [customer.id]);
    if (Number(c.n) > 0) return 'Cannot delete: customer has sale invoices.';
    return null;
  },
});

// GET /api/customers/:customer/credit-summary
router.get('/:customer/credit-summary', requirePerm('customer.view'), async (req, res, next) => {
  try {
    const id = req.params.customer;
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    const c = rows[0];
    const [[bal]] = await pool.query(
      `SELECT COALESCE(SUM(total - total_receive), 0) AS net FROM sale_invoices
       WHERE customer_id = ? AND (status IS NULL OR status != 'reversed')`, [id]);
    const netBalance = Math.round(Number(bal.net) * 100) / 100;
    const creditLimit = c.credit_limit !== null && c.credit_limit !== undefined ? Number(c.credit_limit) : null;
    const availableCredit = creditLimit !== null ? Math.max(0, Math.round((creditLimit - netBalance) * 100) / 100) : null;
    const isLimitExceeded = creditLimit !== null && creditLimit > 0 && netBalance > creditLimit;
    const today = todayStr();
    const [open] = await pool.query(
      `SELECT id, posted_number, date, due_date, total, total_receive, (total - total_receive) AS due
       FROM sale_invoices
       WHERE customer_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')
         AND (total - total_receive) > 0 ORDER BY date`,
      [id]
    );
    let totalOverdue = 0, overdueCount = 0, oldestDue = null;
    for (const inv of open) {
      const dueDate = String(inv.due_date || inv.date || '').slice(0, 10);
      if (dueDate && dueDate < today) {
        totalOverdue += Number(inv.due);
        overdueCount++;
        if (!oldestDue || dueDate < oldestDue) oldestDue = dueDate;
      }
    }
    res.json({
      customer_id: c.id, name: c.name, phone: c.phone,
      credit_status: c.credit_status || 'active',
      credit_limit: creditLimit, credit_days: c.credit_days ?? 30,
      net_balance: netBalance, current_balance: netBalance,
      available_credit: availableCredit, is_limit_exceeded: isLimitExceeded,
      total_overdue: Math.round(totalOverdue * 100) / 100,
      overdue_invoices_count: overdueCount, oldest_due_date: oldestDue,
    });
  } catch (e) { next(e); }
});

// Refill reminder stubs (WhatsApp not wired in Phase 1) — return a clear shape.
router.get('/:customer/refill-reminder-preview', requirePerm('customer.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    res.json({ customer: serialize(rows[0]), message: 'Refill reminders are not configured in the Node.js backend yet.' });
  } catch (e) { next(e); }
});
router.post('/:customer/send-refill-reminder', requirePerm('customer.update'), async (req, res) => {
  res.json({ message: 'Refill reminder sending is not configured in the Node.js backend yet.', sent: false });
});
router.post('/:customer/advance-refill-cycle', requirePerm('customer.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    res.json({ message: 'Refill cycle advance is not configured in the Node.js backend yet.' });
  } catch (e) { next(e); }
});
router.post('/send-bulk-refill-reminders', requirePerm('customer.update'), async (req, res) => {
  res.json({ message: 'Bulk refill reminders are not configured in the Node.js backend yet.', sent: 0 });
});

router.use(crud);
module.exports = router;

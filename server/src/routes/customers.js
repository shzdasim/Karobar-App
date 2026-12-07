// Customers routes — mirrors Laravel CustomerController.
const express = require('express');
const { pool } = require('../db');
const { makeCrud } = require('../crud');
const { serialize, todayStr, validatePartyContact } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { sendWhatsAppMessage } = require('../services/whatsappAgent');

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
    // SWEEP2-A1-BUG-10: malformed email / negative credit_limit were stored
    // verbatim. Field-specific 422 via the crud hook contract.
    const errors = validatePartyContact(data);
    if (Object.keys(errors).length) return { __validationErrors: errors };
    if (data.is_regular !== undefined) data.is_regular = data.is_regular ? 1 : 0;
    return data;
  },
  beforeUpdate: async (b, data) => {
    const errors = validatePartyContact(data);
    if (Object.keys(errors).length) return { __validationErrors: errors };
    if (data.is_regular !== undefined) data.is_regular = data.is_regular ? 1 : 0;
    return data;
  },
  deleteGuard: async (customer) => {
    const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM sale_invoices WHERE customer_id = ?', [customer.id]);
    if (Number(c.n) > 0) return 'Cannot delete: customer has sale invoices.';
    // R18-BUG-02 (cascade class): customer_ledgers.customer_id is
    // ON DELETE CASCADE, so deleting a customer silently destroyed its
    // ledger history. Block the delete while ledger rows exist.
    const [[l]] = await pool.query('SELECT COUNT(*) AS n FROM customer_ledgers WHERE customer_id = ?', [customer.id]);
    if (Number(l.n) > 0) return 'Cannot delete: customer has ledger entries.';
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

// Refill reminders (WhatsApp agent + Cloud API fallback).
function buildRefillMessage(c, storeName) {
  const name = c.name || 'Customer';
  const due = c.next_refill_date ? String(c.next_refill_date).slice(0, 10) : 'soon';
  return `Hello ${name}, this is a friendly reminder from ${storeName || 'Karobar App'} that your medication refill is due on ${due}. Please reply or visit us to reorder.`;
}

router.get('/:customer/refill-reminder-preview', requirePerm('customer.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    const [setRows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1');
    const storeName = setRows[0]?.store_name || 'Karobar App';
    const message = buildRefillMessage(rows[0], storeName);
    res.json({ customer: serialize(rows[0]), message });
  } catch (e) { next(e); }
});
router.post('/:customer/send-refill-reminder', requirePerm('customer.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    const c = rows[0];
    if (!c.phone) return res.status(422).json({ message: 'Customer has no phone number.', sent: false });
    const [setRows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1');
    const storeName = setRows[0]?.store_name || 'Karobar App';
    const msg = req.body?.message ? String(req.body.message) : buildRefillMessage(c, storeName);
    const result = await sendWhatsAppMessage({ phone: c.phone, message: msg });
    res.json({ ...result, sent: !!result.ok });
  } catch (e) { next(e); }
});
router.post('/:customer/advance-refill-cycle', requirePerm('customer.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    const c = rows[0];
    const days = Math.max(1, Number(req.body?.days || c.refill_interval_days || 30));
    const base = c.next_refill_date ? new Date(String(c.next_refill_date).slice(0, 10) + 'T00:00:00') : new Date();
    base.setDate(base.getDate() + days);
    const nextIso = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
    try {
      await pool.query('UPDATE customers SET next_refill_date = ? WHERE id = ?', [nextIso, c.id]);
    } catch { /* column may not exist on legacy schema */ }
    const [fresh] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [c.id]);
    res.json({ message: `Refill cycle advanced to ${nextIso}.`, next_refill_date: nextIso, customer: serialize(fresh[0] || c) });
  } catch (e) { next(e); }
});
router.post('/send-bulk-refill-reminders', requirePerm('customer.update'), async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.customer_ids) ? req.body.customer_ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.json({ message: 'No customers selected.', sent: 0, failed: 0 });
    const [rows] = await pool.query(`SELECT * FROM customers WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    const [setRows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1');
    const storeName = setRows[0]?.store_name || 'Karobar App';
    let sent = 0;
    let failed = 0;
    for (const c of rows) {
      if (!c.phone) { failed++; continue; }
      try {
        const r = await sendWhatsAppMessage({ phone: c.phone, message: buildRefillMessage(c, storeName) });
        if (r.ok) sent++; else failed++;
      } catch { failed++; }
    }
    res.json({ message: `Refill reminders processed: ${sent} sent, ${failed} failed.`, sent, failed });
  } catch (e) { next(e); }
});

router.use(crud);
module.exports = router;

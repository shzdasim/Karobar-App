// Make Personal / Home Use from a sale invoice.
// (Release rebuild retrigger: run 164 macOS runner was cancelled - infra.)
// (Release rebuild retrigger: run 163 macOS runner was cancelled - infra.)
// (Release rebuild retrigger: run 162 macOS runner was cancelled - infra.)
// (Release rebuild retrigger: run 161 macOS runner was cancelled - infra.)
// (Release rebuild retrigger: run 142 macOS runner was never acquired.)
// (Release rebuild retrigger: run 146 macOS runner was cancelled - infra.)
// (Release rebuild retrigger: run 147 macOS runner was not acquired - infra.)
// (Release rebuild retrigger: run 150 macOS runner was not acquired - infra.)
// GET  /api/sale-invoices/:id/home-use-preview
// POST /api/sale-invoices/:id/convert-home-use
// Conversion is sale reversal WITHOUT stock restoration (goods were
// taken), plus a Home Use issue at cost. Direct money received is
// returned from the exact accounts it entered; udhar/ledger is removed;
// loyalty/insurance/advance-tax are unwound like reversal. A posted
// settle payment blocks conversion until reversed first, exactly like
// sale reversal, so payment money can never become orphan credit.
const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { serialize, todayStr } = require('../helpers');
const { r2, isAdminUser, canUser, resolveAuthorizingUser, loadUserAccess } = require('../services/invoiceCalc');
const { bulkInsert, deleteCustomerInvoiceLedger, detachInvoiceAllocations, findPostedSettleAllocations } = require('../services/stock');
const { withdraw, invoiceMoneyMovedByAccount } = require('./accounts');
const { emitActorEvent, currentTerminalId } = require('../services/actorContext');
const { emitBillingEvent, ensureLiveBillingTable, wakeLiveBillingPublisher } = require('../services/liveBilling');
const { invalidateDashboardOnMutation } = require('../services/dashboardCache');
const homeUse = require('../services/homeUse');
const { classifyProduct } = require('../services/rxValidation');
const loyalty = require('../services/loyalty');
const insurance = require('../services/insurance');
const advanceTax = require('../services/advanceTax');

const router = express.Router();
router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) return res.status(404).json({ message: 'Sale invoice not found' });
  next();
});
const CREATE = ['home-issue.create', 'home-issue.manage'];

function fail(status, body) {
  const e = new Error(body.message || 'Validation failed');
  e.status = status; e.body = body; throw e;
}
const err422 = (message, field, extra = {}) => fail(422, {
  message, errors: field ? { [field]: [message] } : {}, ...extra,
});

async function pinThreshold(conn) {
  try {
    const [rows] = await conn.query('SELECT home_issue_pin_threshold FROM settings WHERE id = 1 LIMIT 1');
    const v = Number(rows[0]?.home_issue_pin_threshold);
    return Number.isFinite(v) && v >= 0 ? v : 2000;
  } catch { return 2000; }
}

async function resolvePinAuthorizer(conn, pin) {
  const value = String(pin || '').trim();
  if (!/^\d{4}$/.test(value)) return null;
  let rows;
  try {
    [rows] = await conn.query(
      `SELECT owner_type, owner_id, pin_hash FROM operator_pins
        WHERE module IN ('home_issue', 'all', 'sale_invoice')`);
  } catch { return null; }
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await bcrypt.compare(value, row.pin_hash))) continue;
    let userId = null;
    if (row.owner_type === 'user') userId = Number(row.owner_id);
    else if (row.owner_type === 'employee') {
      const [emp] = await conn.query('SELECT user_id FROM employees WHERE id = ? LIMIT 1', [row.owner_id]);
      userId = emp[0]?.user_id ? Number(emp[0].user_id) : null;
    }
    if (!userId) continue;
    const [urows] = await conn.query('SELECT id, name, email, status FROM users WHERE id = ? LIMIT 1', [userId]);
    const u = urows[0];
    if (!u || (u.status || 'active') !== 'active') continue;
    const full = await loadUserAccess(u.id, u);
    if (isAdminUser(full) || canUser(full, 'home-issue.approve')) return full;
  }
  return null;
}

async function nextPostedNumber(conn) {
  const [rows] = await conn.query(
    "SELECT posted_number FROM home_issues WHERE posted_number LIKE 'HU-%' ORDER BY id DESC LIMIT 1");
  const m = rows[0] ? /^HU-(\d+)$/.exec(rows[0].posted_number) : null;
  return `HU-${String((m ? parseInt(m[1], 10) : 0) + 1).padStart(6, '0')}`;
}

async function loadConversion(conn, id, { lock = false } = {}) {
  const [rows] = await conn.query(
    `SELECT si.*, c.name AS customer_name FROM sale_invoices si
      LEFT JOIN customers c ON c.id = si.customer_id
      WHERE si.id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [id]);
  const invoice = rows[0];
  if (!invoice) fail(404, { message: 'Sale invoice not found' });
  if (invoice.status === 'reversed') {
    err422('This bill has already been reversed, so it cannot be made Personal / Home Use.');
  }
  const [existing] = await conn.query(
    'SELECT id, posted_number FROM home_issues WHERE migrated_from_invoice_id = ? LIMIT 1', [id]);
  if (existing.length) {
    err422(`This bill is already Personal / Home Use (${existing[0].posted_number}).`);
  }
  const [[ret]] = await conn.query('SELECT id FROM sale_returns WHERE sale_invoice_id = ? LIMIT 1', [id]);
  if (ret) {
    err422('Cannot make this bill Personal / Home Use because linked sale returns exist. Please remove the returns first.');
  }
  const blocking = await findPostedSettleAllocations(conn, 'sale_invoice', id);
  if (blocking.length) {
    err422(`Cannot make this bill Personal / Home Use because payment ${blocking.map((b) => b.payment_number).join(', ')} is still posted against it. Reverse the payment first.`);
  }
  const [rawItems] = await conn.query(
    `SELECT sii.*, p.name AS product_name, p.pack_size AS product_pack_size,
            p.narcotic, p.drug_schedule, p.unit_sale_price
       FROM sale_invoice_items sii LEFT JOIN products p ON p.id = sii.product_id
      WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [id]);
  if (!rawItems.length) err422('This bill has no items to make Personal / Home Use.');
  const items = rawItems.map((it) => {
    const qty = (Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0);
    const unitCost = Number(it.cost_price_snapshot) || 0;
    const cls = classifyProduct(it);
    return {
      product_id: Number(it.product_id),
      product_name: it.product_name || `Item #${it.product_id}`,
      batch_number: it.batch_number || null,
      expiry: it.expiry ? String(it.expiry).slice(0, 10) : null,
      pack_size: Number(it.pack_size || it.product_pack_size || 1),
      pack_qty: Number(it.pack_quantity) || 0,
      unit_qty: Number(it.unit_quantity) || 0,
      quantity_units: qty,
      unit_cost: unitCost,
      total_cost: r2(qty * unitCost),
      unit_retail: qty > 0 ? r2((Number(it.sub_total) || 0) / qty) : r2(it.unit_sale_price),
      total_retail: r2(it.sub_total),
      controlled: Boolean(cls.rx),
    };
  });
  const moved = await invoiceMoneyMovedByAccount(conn, ['sale_invoice', 'sale_invoice_update'], id);
  const moneyByAccount = [...moved.entries()].filter(([, v]) => v > 0.009)
    .map(([account_id, amount]) => ({ account_id, amount: r2(amount) }));
  const totalCost = r2(items.reduce((s, i) => s + i.total_cost, 0));
  const threshold = await pinThreshold(conn);
  return {
    invoice, items, moneyByAccount,
    preview: {
      invoice_id: Number(invoice.id),
      posted_number: invoice.posted_number,
      customer_name: invoice.customer_name || '',
      items,
      total_cost: totalCost,
      bill_total: r2(invoice.total),
      money_to_return: r2(moneyByAccount.reduce((s, x) => s + x.amount, 0)),
      outstanding_removed: r2(Math.max(0, r2(invoice.total) - r2(invoice.total_receive))),
      controlled: items.some((i) => i.controlled),
      controlled_items: items.filter((i) => i.controlled).map((i) => i.product_name),
      pin_threshold: threshold,
      requires_pin: false,
    },
  };
}

router.get('/:id/home-use-preview', authMiddleware, requirePerm(...CREATE), async (req, res, next) => {
  try {
    await homeUse.ensureHomeUseSchema();
    const { preview } = await loadConversion(pool, Number(req.params.id));
    preview.requires_pin = preview.total_cost > preview.pin_threshold && !isAdminUser(req.user);
    res.json(serialize(preview));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

router.post('/:id/convert-home-use', authMiddleware, requirePerm(...CREATE),
  invalidateDashboardOnMutation, async (req, res, next) => {
    const id = Number(req.params.id);
    const data = req.body || {};
    const personName = String(data.person_name || '').trim();
    const note = data.note ? String(data.note).trim() : null;
    let conn;
    try {
      await homeUse.ensureHomeUseSchema();
      await loyalty.ensureLoyaltySchema();
      await insurance.ensureInsuranceSchema();
      await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
      await ensureLiveBillingTable().catch(() => {});
      await advanceTax.assertNotDeposited(pool, 'sale_invoice', id, 'converted to home use');
      conn = await pool.getConnection();
      await conn.beginTransaction();
      const { invoice, items, moneyByAccount, preview } = await loadConversion(conn, id, { lock: true });
      await advanceTax.assertNotDeposited(conn, 'sale_invoice', id, 'converted to home use');
      if (!personName) err422("Please write the person's name — who took these items?", 'person_name');
      if (preview.controlled && !note) {
        err422(`Controlled/prescription items (${preview.controlled_items.join(', ')}) need a note (doctor/patient or reason).`, 'note',
          { controlled_products: preview.controlled_items });
      }
      let category = null;
      if (data.category_id) {
        const [rows] = await conn.query('SELECT * FROM home_issue_categories WHERE id = ? LIMIT 1', [Number(data.category_id)]);
        category = rows[0] || null;
        if (!category) err422('Selected category is invalid.', 'category_id');
        if (Number(category.is_active) !== 1) err422('Selected category is inactive.', 'category_id');
      } else {
        const [rows] = await conn.query("SELECT * FROM home_issue_categories WHERE code = 'family_home' LIMIT 1");
        category = rows[0] || null;
        if (!category) err422('No category selected and no default category exists.', 'category_id');
      }
      const treatment = category.accounting_treatment;
      let employee = null;
      if (data.employee_id) {
        const [rows] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [Number(data.employee_id)]);
        employee = rows[0] || null;
        if (!employee) err422('Selected employee is invalid.', 'employee_id');
      }
      if (treatment === 'salary_advance' && !employee) {
        err422('Please choose the employee whose salary this will be cut from.', 'employee_id');
      }
      const totalCost = preview.total_cost;
      const totalRetail = r2(items.reduce((s, i) => s + i.total_retail, 0));
      const threshold = preview.pin_threshold;
      let approvedBy = null; let approvalMethod = null;
      if (totalCost > threshold && !isAdminUser(req.user)) {
        let authorizer = await resolvePinAuthorizer(conn, data.manager_pin || data.operator_pin);
        if (!authorizer) {
          authorizer = await resolveAuthorizingUser(req.user, data, 'home-issue.approve');
          if (!(isAdminUser(authorizer) || canUser(authorizer, 'home-issue.approve'))
            || Number(authorizer.id) === Number(req.user.id)) authorizer = null;
        }
        if (!authorizer) {
          err422(`This Home Use is Rs.${totalCost.toLocaleString()} at cost, above the Rs.${threshold.toLocaleString()} limit. A manager PIN is required.`,
            'manager_pin', { requires_pin: true, pin_threshold: threshold, total_cost: totalCost });
        }
        approvedBy = Number(authorizer.id); approvalMethod = 'manager_pin';
      } else if (totalCost > threshold) {
        approvedBy = Number(req.user.id); approvalMethod = 'owner';
      }

      const postedNumber = await nextPostedNumber(conn);
      const issueDate = todayStr();
      const fullNote = [note, `Converted from sale invoice ${invoice.posted_number}`].filter(Boolean).join(' — ');
      const [ins] = await conn.query(
        `INSERT INTO home_issues
           (posted_number, issue_date, category_id, category_name, accounting_treatment,
            person_name, employee_id, note, total_cost, total_retail, status,
            approved_by, approval_method, source, migrated_from_invoice_id, user_id, terminal_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, 'sale_conversion', ?, ?, ?)`,
        [postedNumber, issueDate, category.id, category.name, treatment, personName,
         employee ? Number(employee.id) : null, fullNote, totalCost, totalRetail,
         approvedBy, approvalMethod, id, req.user.id, currentTerminalId()]);
      const issueId = ins.insertId;
      await bulkInsert(conn, 'home_issue_items',
        items.map(({ controlled, ...rest }) => ({ home_issue_id: issueId, ...rest })),
        ['home_issue_id', 'product_id', 'product_name', 'batch_number', 'expiry',
         'pack_size', 'pack_qty', 'unit_qty', 'quantity_units', 'unit_cost',
         'total_cost', 'unit_retail', 'total_retail']);
      const journalId = await homeUse.postHomeIssueJournal(conn, {
        issue: { posted_number: postedNumber, issue_date: issueDate, category_name: category.name, person_name: personName },
        treatment, totalCost, userId: req.user.id, terminalId: currentTerminalId(),
      });
      if (journalId) await conn.query('UPDATE home_issues SET journal_entry_id = ? WHERE id = ?', [journalId, issueId]);

      if (treatment === 'salary_advance' && employee && totalCost > 0) {
        const newBalance = r2((Number(employee.advance_balance) || 0) + totalCost);
        const prefix = `ADV-${issueDate.replace(/-/g, '')}-`;
        const [[cnt]] = await conn.query('SELECT COUNT(*) AS n FROM employee_advances WHERE advance_number LIKE ?', [`${prefix}%`]);
        const [advIns] = await conn.query(
          `INSERT INTO employee_advances
             (advance_number, employee_id, type, amount, balance_after, date,
              payment_method, account_id, reference_number, description, created_by)
           VALUES (?, ?, 'advance', ?, ?, ?, 'goods', NULL, ?, ?, ?)`,
          [prefix + String(Number(cnt.n) + 1).padStart(3, '0'), employee.id, totalCost,
           newBalance, issueDate, postedNumber, `Home use goods ${postedNumber} (${category.name})`, req.user.id]);
        await conn.query('UPDATE employees SET advance_balance = ? WHERE id = ?', [newBalance, employee.id]);
        await conn.query('UPDATE home_issues SET employee_advance_id = ? WHERE id = ?', [advIns.insertId, issueId]);
      }

      await detachInvoiceAllocations(conn, 'sale_invoice', id);
      for (const leg of moneyByAccount) {
        const [[account]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [leg.account_id]);
        if (!account) continue;
        // eslint-disable-next-line no-await-in-loop
        await withdraw(conn, account, leg.amount, 'sale_invoice_home_use', id,
          `Sale ${invoice.posted_number} made Personal / Home Use ${postedNumber} — money returned`, req.user.id);
      }
      if ((invoice.invoice_type || 'debit') === 'credit') {
        await deleteCustomerInvoiceLedger(conn, Number(invoice.customer_id), id, invoice.posted_number);
      }
      const loyaltyReversal = await loyalty.reverseInvoiceLoyalty(conn, {
        invoiceId: id, postedNumber: invoice.posted_number,
        reason: `Invoice made Personal / Home Use ${postedNumber}`, userId: req.user.id,
      });
      const insuranceCancellation = await insurance.cancelClaimForInvoice(conn, {
        invoiceId: id, postedNumber: invoice.posted_number,
        reason: `Invoice made Personal / Home Use ${postedNumber}`, userId: req.user.id,
      });
      await advanceTax.deleteEntryForInvoice(conn, 'sale_invoice', id);
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
      await conn.query(
        "UPDATE sale_invoices SET status = 'reversed', reversed_at = ?, reversed_by_id = ?, reversal_reason = ? WHERE id = ?",
        [now, req.user.id, `Converted to Personal / Home Use ${postedNumber}`, id]);
      await emitActorEvent(conn, {
        action: 'home_issue_sale_conversion', entityType: 'home_issue', entityId: issueId,
        detail: {
          posted_number: postedNumber, invoice_id: id, invoice_number: invoice.posted_number,
          category: category.name, treatment, person_name: personName,
          total_cost: totalCost, bill_total: preview.bill_total,
          money_returned: preview.money_to_return, outstanding_removed: preview.outstanding_removed,
        },
      });
      await emitBillingEvent(conn, {
        type: 'sale_void', entityType: 'sale_invoice', entityId: id,
        postedNumber: invoice.posted_number, amount: invoice.total,
        paymentMethod: invoice.payment_method || 'cash',
        discountAmount: (Number(invoice.discount_amount) || 0) + (Number(invoice.item_discount) || 0),
        discountPercentage: invoice.discount_percentage ?? 0,
        detail: { reason: `Converted to Personal / Home Use ${postedNumber}`, home_issue: postedNumber },
      }).catch(() => {});
      await conn.commit();
      wakeLiveBillingPublisher();
      const [huRows] = await pool.query('SELECT * FROM home_issues WHERE id = ? LIMIT 1', [issueId]);
      return res.status(201).json(serialize({
        message: `Done — bill ${invoice.posted_number} is now Personal / Home Use (${postedNumber}). It is no longer a sale.`,
        home_issue: { ...huRows[0], id: Number(huRows[0].id), total_cost: r2(huRows[0].total_cost) },
        home_use_number: postedNumber,
        money_returned: preview.money_to_return,
        outstanding_removed: preview.outstanding_removed,
        loyalty: loyaltyReversal, insurance: insuranceCancellation,
      }));
    } catch (e) {
      if (conn) { try { await conn.rollback(); } catch { /* ignore */ } }
      if (e.status && e.body) return res.status(e.status).json(e.body);
      if (e.status === 422 && e.message) return res.status(422).json({ message: e.message, errors: {} });
      return next(e);
    } finally {
      if (conn) conn.release();
    }
  });

module.exports = router;

// Retrigger release build (run 155 macOS runner cancelled - infra)

// Retrigger release build (run 155 macOS runner cancelled - infra)

// Retrigger release build (macOS runner cancelled - infra, 2026-12-23)

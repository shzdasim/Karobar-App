// Refill automation API (gap #10, 2026-12-14).
//   GET  /api/refills/queue?bucket=due|overdue|upcoming|all&search
//   POST /api/refills/sync                 rebuild detected plans
//   GET/POST /api/refills/plans            list / manual opt-in plan
//   PUT/DELETE /api/refills/plans/:id
//   POST /api/refills/plans/:id/action     whatsapp|call|snooze|
//                                          refilled_elsewhere|pause|resume|opt_out
//   POST /api/refills/plans/:id/reorder    repeat last invoice as draft
//   GET  /api/refills/report?from&to       due/reminded/converted/lapsed
// WhatsApp is staff-triggered per patient — there is NO auto-send and
// no bulk send anywhere in this module.
const express = require('express');
const crypto = require('crypto');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { r2 } = require('../services/invoiceCalc');
const { emitActorEvent } = require('../services/actorContext');
const refill = require('../services/refill');
const { sendWhatsAppMessage } = require('../services/whatsappAgent');

const router = express.Router();
router.use(authMiddleware);

const READ_PERMS = ['refill.view', 'customer.view', 'sale-invoice.view'];
const MANAGE_PERMS = ['refill.manage', 'customer.update'];

const idParam = (req, res) => {
  if (!/^\d+$/.test(String(req.params.id))) {
    res.status(404).json({ message: 'Not found' });
    return null;
  }
  return Number(req.params.id);
};

async function requireEnabled(res) {
  const settings = await refill.loadRefillSettings(pool);
  if (!settings.refill_enabled) {
    res.status(422).json({
      message: 'Refill automation is off. Enable it in Settings → Pharmacy & Compliance.',
      errors: { refill: ['Refill automation is disabled.'] },
    });
    return null;
  }
  return settings;
}

const PLAN_SELECT = `
  SELECT rp.*, cu.name AS customer_name, cu.phone AS customer_phone,
         p.name AS product_name, p.formulation, p.unit_sale_price,
         p.pack_sale_price, p.pack_size, p.quantity AS stock_quantity,
         p.narcotic, p.drug_schedule, p.drug_class, c.name AS category_name,
         si.posted_number AS last_posted_number, si.total AS last_invoice_total
    FROM refill_plans rp
    JOIN customers cu ON cu.id = rp.customer_id
    JOIN products p ON p.id = rp.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN sale_invoices si ON si.id = rp.last_sale_invoice_id`;

// A plan created while exclusions were off must leave the worklist (and
// refuse staff actions) once the shop turns exclusion back on.
function planExcluded(plan, settings) {
  if (refill.isWalkIn(plan.customer_name)) return true;
  const product = { ...plan, name: plan.product_name };
  if (settings.refill_exclude_controlled && refill.isControlled(product)) return true;
  if (settings.refill_exclude_antibiotics && refill.isAntibiotic(product)) return true;
  return false;
}

function serializePlan(row, today) {
  const due = refill.dateOnly(row.next_due_date);
  const daysUntilDue = due ? refill.diffDays(today, due) : null;
  return {
    ...row,
    id: Number(row.id), customer_id: Number(row.customer_id),
    product_id: Number(row.product_id), cycle_days: Number(row.cycle_days),
    reminder_lead_days: Number(row.reminder_lead_days),
    manual_cycle: refill.truthy(row.manual_cycle),
    last_purchase_date: refill.dateOnly(row.last_purchase_date),
    next_due_date: due, snoozed_until: refill.dateOnly(row.snoozed_until),
    days_until_due: daysUntilDue,
    bucket: row.status !== 'active' ? row.status
      : daysUntilDue === null ? 'upcoming'
        : daysUntilDue < 0 ? 'overdue'
          : daysUntilDue <= Number(row.reminder_lead_days) ? 'due' : 'upcoming',
  };
}

// The exact WhatsApp text a staff tap sends for this plan — shared by
// the preview endpoint and the send action so the preview cannot drift
// from what is actually sent.
function planWhatsAppMessage(plan, settings) {
  return refill.renderTemplate(settings.refill_whatsapp_template, {
    customer_name: plan.customer_name, product_name: plan.product_name,
    due_date: refill.dateOnly(plan.next_due_date) || refill.todayIso(),
    store_name: settings.store_name,
  });
}

async function getPlan(id) {
  const [rows] = await pool.query(`${PLAN_SELECT} WHERE rp.id = ? LIMIT 1`, [id]);
  return rows[0] || null;
}

async function recordEvent(plan, action, { channel = null, message = null,
  saleInvoiceId = null, revenue = 0, detail = null, actorId = null } = {}) {
  await pool.query(
    `INSERT INTO refill_events (plan_id, customer_id, product_id, action, channel,
       message, sale_invoice_id, revenue, detail, actor_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [plan.id, plan.customer_id, plan.product_id, action, channel, message,
     saleInvoiceId, r2(revenue), detail, actorId]);
}

// Queue: due + overdue by default (the staff worklist), snoozed hidden
// until their snooze date. Detection syncs first so the queue is fresh.
router.get('/refills/queue', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const settings = await refill.loadRefillSettings(pool);
    if (settings.refill_enabled) await refill.syncDetectedPlans(pool);
    const today = refill.todayIso();
    const bucket = String(req.query.bucket || 'worklist').toLowerCase();
    const [allRows] = await pool.query(
      `${PLAN_SELECT} WHERE rp.status = 'active'
         AND (rp.snoozed_until IS NULL OR rp.snoozed_until <= ?)
       ORDER BY rp.next_due_date ASC, cu.name ASC`, [today]);
    const rows = allRows.filter((r) => !planExcluded(r, settings));
    let data = rows.map((r) => serializePlan(r, today));
    if (bucket === 'worklist') data = data.filter((p) => p.bucket === 'due' || p.bucket === 'overdue');
    else if (['due', 'overdue', 'upcoming'].includes(bucket)) data = data.filter((p) => p.bucket === bucket);
    const search = String(req.query.search || '').trim().toLowerCase();
    if (search) {
      data = data.filter((p) => [p.customer_name, p.customer_phone, p.product_name]
        .some((v) => String(v || '').toLowerCase().includes(search)));
    }
    const counts = { due: 0, overdue: 0, upcoming: 0 };
    for (const r of rows) counts[serializePlan(r, today).bucket] += 1;
    res.json(serialize({ data, counts, refill_enabled: !!settings.refill_enabled, today }));
  } catch (e) { next(e); }
});

router.post('/refills/sync', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    if (!(await requireEnabled(res))) return;
    const out = await refill.syncDetectedPlans(pool);
    res.json({ message: 'Refill detection synced', ...out });
  } catch (e) { next(e); }
});

router.get('/refills/plans', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    await refill.ensureRefillSchema();
    const today = refill.todayIso();
    const where = []; const params = [];
    if (req.query.customer_id) { where.push('rp.customer_id = ?'); params.push(Number(req.query.customer_id)); }
    if (req.query.status) { where.push('rp.status = ?'); params.push(String(req.query.status)); }
    const [rows] = await pool.query(
      `${PLAN_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY rp.next_due_date ASC, cu.name ASC`, params);
    res.json(serialize({ data: rows.map((r) => serializePlan(r, today)) }));
  } catch (e) { next(e); }
});

function validatePlanBody(body, partial = false) {
  const errors = {}; const data = {};
  if (!partial || body.customer_id !== undefined) {
    data.customer_id = Number(body.customer_id);
    if (!Number.isInteger(data.customer_id) || data.customer_id <= 0) errors.customer_id = ['Customer is required.'];
  }
  if (!partial || body.product_id !== undefined) {
    data.product_id = Number(body.product_id);
    if (!Number.isInteger(data.product_id) || data.product_id <= 0) errors.product_id = ['Product is required.'];
  }
  if (body.cycle_days !== undefined) {
    data.cycle_days = Number(body.cycle_days);
    if (!Number.isInteger(data.cycle_days) || data.cycle_days < 3 || data.cycle_days > 180) {
      errors.cycle_days = ['Cycle must be 3-180 days.'];
    }
  }
  if (body.reminder_lead_days !== undefined) {
    data.reminder_lead_days = Number(body.reminder_lead_days);
    if (!Number.isInteger(data.reminder_lead_days) || data.reminder_lead_days < 0 || data.reminder_lead_days > 30) {
      errors.reminder_lead_days = ['Reminder lead must be 0-30 days.'];
    }
  }
  if (body.status !== undefined) {
    data.status = String(body.status).toLowerCase();
    if (!refill.PLAN_STATUSES.includes(data.status)) errors.status = ['Invalid status.'];
  }
  if (body.next_due_date !== undefined) {
    data.next_due_date = body.next_due_date ? refill.dateOnly(body.next_due_date) : null;
    if (data.next_due_date && !/^\d{4}-\d{2}-\d{2}$/.test(data.next_due_date)) {
      errors.next_due_date = ['Invalid date.'];
    }
  }
  if (body.notes !== undefined) data.notes = body.notes ? String(body.notes).slice(0, 2000) : null;
  return { errors, data };
}

// Manual opt-in plan (patient agreed a cycle at the counter).
router.post('/refills/plans', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const settings = await requireEnabled(res); if (!settings) return;
    const { errors, data } = validatePlanBody(req.body || {});
    if (Object.keys(errors).length) return validationError(res, errors);
    const [customers] = await pool.query('SELECT id, name FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
    if (!customers.length) return validationError(res, { customer_id: ['Customer not found.'] });
    if (refill.isWalkIn(customers[0].name)) {
      return validationError(res, { customer_id: ['Walk-in customers cannot hold a refill plan.'] });
    }
    const [products] = await pool.query(
      `SELECT p.*, c.name AS category_name FROM products p
        LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ? LIMIT 1`, [data.product_id]);
    if (!products.length) return validationError(res, { product_id: ['Product not found.'] });
    if (settings.refill_exclude_controlled && refill.isControlled(products[0])) {
      return validationError(res, { product_id: ['Controlled medicines are excluded from refill reminders in Settings.'] });
    }
    if (settings.refill_exclude_antibiotics && refill.isAntibiotic(products[0])) {
      return validationError(res, { product_id: ['Antibiotics are excluded from refill reminders in Settings.'] });
    }
    const [lastBuy] = await pool.query(
      `SELECT si.id, si.date FROM sale_invoice_items sii
         JOIN sale_invoices si ON si.id = sii.sale_invoice_id
        WHERE si.customer_id = ? AND sii.product_id = ? AND si.status = 'posted'
          AND si.reversed_at IS NULL ORDER BY si.date DESC, si.id DESC LIMIT 1`,
      [data.customer_id, data.product_id]);
    const cycle = data.cycle_days || settings.refill_default_cycle_days;
    const due = data.next_due_date
      || (lastBuy.length ? refill.addDays(lastBuy[0].date, cycle) : refill.addDays(refill.todayIso(), cycle));
    const [existing] = await pool.query(
      'SELECT id FROM refill_plans WHERE customer_id = ? AND product_id = ? LIMIT 1',
      [data.customer_id, data.product_id]);
    let planId;
    if (existing.length) {
      planId = existing[0].id;
      await pool.query(
        `UPDATE refill_plans SET cycle_days = ?, reminder_lead_days = ?, status = 'active',
           source = 'manual', manual_cycle = 1, next_due_date = ?, snoozed_until = NULL,
           last_purchase_date = COALESCE(?, last_purchase_date),
           last_sale_invoice_id = COALESCE(?, last_sale_invoice_id),
           notes = COALESCE(?, notes), updated_at = ? WHERE id = ?`,
        [cycle, data.reminder_lead_days ?? settings.refill_reminder_lead_days, due,
         lastBuy.length ? refill.dateOnly(lastBuy[0].date) : null,
         lastBuy.length ? lastBuy[0].id : null, data.notes ?? null, refill.nowStr(), planId]);
    } else {
      const [ins] = await pool.query(
        `INSERT INTO refill_plans (customer_id, product_id, cycle_days, reminder_lead_days,
           status, source, manual_cycle, last_purchase_date, last_sale_invoice_id,
           next_due_date, notes, created_by)
         VALUES (?, ?, ?, ?, 'active', 'manual', 1, ?, ?, ?, ?, ?)`,
        [data.customer_id, data.product_id, cycle,
         data.reminder_lead_days ?? settings.refill_reminder_lead_days,
         lastBuy.length ? refill.dateOnly(lastBuy[0].date) : null,
         lastBuy.length ? lastBuy[0].id : null, due, data.notes ?? null, req.user.id]);
      planId = ins.insertId;
    }
    const plan = await getPlan(planId);
    await recordEvent(plan, 'plan_created', { actorId: req.user.id });
    await emitActorEvent(pool, {
      action: 'refill_plan_created', entityType: 'refill_plan', entityId: planId,
      detail: { customer_id: data.customer_id, product_id: data.product_id, cycle_days: cycle },
    }).catch(() => {});
    res.status(201).json(serialize({
      message: 'Refill plan saved', data: serializePlan(plan, refill.todayIso()),
    }));
  } catch (e) { next(e); }
});

router.put('/refills/plans/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    await refill.ensureRefillSchema();
    const plan = await getPlan(id);
    if (!plan) return res.status(404).json({ message: 'Refill plan not found' });
    const { errors, data } = validatePlanBody(req.body || {}, true);
    if (Object.keys(errors).length) return validationError(res, errors);
    delete data.customer_id; delete data.product_id;
    const keys = Object.keys(data);
    if (keys.length) {
      const manual = data.cycle_days !== undefined ? ', manual_cycle = 1, source = \'manual\'' : '';
      await pool.query(
        `UPDATE refill_plans SET ${keys.map((k) => `${k} = ?`).join(', ')}${manual}, updated_at = ? WHERE id = ?`,
        [...keys.map((k) => data[k]), refill.nowStr(), id]);
    }
    const fresh = await getPlan(id);
    res.json(serialize({ message: 'Refill plan updated', data: serializePlan(fresh, refill.todayIso()) }));
  } catch (e) { next(e); }
});

router.delete('/refills/plans/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    await refill.ensureRefillSchema();
    await pool.query('DELETE FROM refill_plans WHERE id = ?', [id]);
    res.json({ message: 'Refill plan removed' });
  } catch (e) { next(e); }
});

// Preview the exact WhatsApp text for one plan (confirm modal).
// Read-only: sends nothing, records no event.
router.get('/refills/plans/:id/whatsapp-preview', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    const settings = await refill.loadRefillSettings(pool);
    const plan = await getPlan(id);
    if (!plan) return res.status(404).json({ message: 'Refill plan not found' });
    res.json({
      message: planWhatsAppMessage(plan, settings),
      customer_name: plan.customer_name,
      customer_phone: plan.customer_phone,
      product_name: plan.product_name,
    });
  } catch (e) { next(e); }
});

// Staff actions on a queue row. WhatsApp sends ONE message to ONE
// patient when a staff member taps it — never automatic, never bulk.
router.post('/refills/plans/:id/action', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    const settings = await requireEnabled(res); if (!settings) return;
    const plan = await getPlan(id);
    if (!plan) return res.status(404).json({ message: 'Refill plan not found' });
    const action = String(req.body?.action || '').toLowerCase();
    const today = refill.todayIso();
    // Paused / opted-out patients must not be contacted or queued for
    // reorder — only status transitions are allowed on such plans.
    if (plan.status !== 'active' && !['pause', 'resume', 'opt_out'].includes(action)) {
      return res.status(422).json({
        message: `This refill plan is ${String(plan.status).replace('_', ' ')} — resume it before staff actions.`,
        sent: false,
      });
    }
    if (planExcluded(plan, settings) && !['pause', 'resume', 'opt_out'].includes(action)) {
      return res.status(422).json({
        message: 'This medicine is excluded from refill reminders in Settings.',
        sent: false,
      });
    }
    if (action === 'whatsapp') {
      if (!plan.customer_phone) {
        return res.status(422).json({ message: 'Customer has no phone number.', sent: false });
      }
      const message = req.body?.message
        ? String(req.body.message).slice(0, 2000)
        : planWhatsAppMessage(plan, settings);
      const result = await sendWhatsAppMessage({ phone: plan.customer_phone, message });
      if (!result.ok) {
        await recordEvent(plan, 'whatsapp_failed', {
          channel: 'whatsapp', message, actorId: req.user.id,
          detail: String(result.message || result.error || 'send failed').slice(0, 500),
        });
        return res.status(422).json({
          message: result.message || 'WhatsApp message could not be sent. Is WhatsApp linked?',
          sent: false,
        });
      }
      await pool.query('UPDATE refill_plans SET last_reminded_at = ?, updated_at = ? WHERE id = ?',
        [refill.nowStr(), refill.nowStr(), id]);
      await pool.query('UPDATE customers SET last_refill_reminded_at = ? WHERE id = ?',
        [refill.nowStr(), plan.customer_id]).catch(() => {});
      await recordEvent(plan, 'reminded', { channel: 'whatsapp', message, actorId: req.user.id });
      return res.json({ message: 'WhatsApp refill reminder sent', sent: true, whatsapp_message: message });
    }
    if (action === 'call') {
      await recordEvent(plan, 'called', { channel: 'phone', actorId: req.user.id,
        detail: req.body?.note ? String(req.body.note).slice(0, 500) : null });
      return res.json({ message: 'Call logged', phone: plan.customer_phone });
    }
    if (action === 'snooze') {
      const days = Math.min(90, Math.max(1, Number(req.body?.days) || 7));
      const until = refill.addDays(today, days);
      await pool.query('UPDATE refill_plans SET snoozed_until = ?, updated_at = ? WHERE id = ?',
        [until, refill.nowStr(), id]);
      await recordEvent(plan, 'snoozed', { actorId: req.user.id, detail: `until ${until}` });
      return res.json({ message: `Snoozed until ${until}`, snoozed_until: until });
    }
    if (action === 'refilled_elsewhere') {
      const due = refill.addDays(today, Number(plan.cycle_days) || settings.refill_default_cycle_days);
      await pool.query(
        'UPDATE refill_plans SET next_due_date = ?, snoozed_until = NULL, updated_at = ? WHERE id = ?',
        [due, refill.nowStr(), id]);
      await recordEvent(plan, 'refilled_elsewhere', { actorId: req.user.id,
        detail: req.body?.note ? String(req.body.note).slice(0, 500) : null });
      return res.json({ message: `Marked refilled elsewhere — next due ${due}`, next_due_date: due });
    }
    if (['pause', 'resume', 'opt_out'].includes(action)) {
      const status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'opted_out';
      await pool.query('UPDATE refill_plans SET status = ?, updated_at = ? WHERE id = ?',
        [status, refill.nowStr(), id]);
      await recordEvent(plan, action === 'opt_out' ? 'opted_out' : action === 'pause' ? 'paused' : 'resumed',
        { actorId: req.user.id });
      return res.json({ message: `Plan ${status.replace('_', ' ')}`, status });
    }
    return validationError(res, { action: ['Action must be whatsapp, call, snooze, refilled_elsewhere, pause, resume or opt_out.'] });
  } catch (e) { next(e); }
});

// One-tap reorder: repeat the last invoice that contained this product
// as a held draft at CURRENT prices, ready for pharmacist review in
// the invoice screen / POS. Nothing is posted automatically.
router.post('/refills/plans/:id/reorder', requirePerm('refill.manage', 'sale-invoice.create'), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    const settings = await requireEnabled(res); if (!settings) return;
    const plan = await getPlan(id);
    if (!plan) return res.status(404).json({ message: 'Refill plan not found' });
    if (plan.status !== 'active') {
      return res.status(422).json({ message: `This refill plan is ${String(plan.status).replace('_', ' ')} — resume it before reordering.` });
    }
    if (planExcluded(plan, settings)) {
      return res.status(422).json({ message: 'This medicine is excluded from refill reminders in Settings.' });
    }
    if (!plan.last_sale_invoice_id) {
      return res.status(422).json({ message: 'No previous invoice to repeat for this plan.' });
    }
    const [items] = await pool.query(
      `SELECT sii.*, p.name AS product_name, p.unit_sale_price, p.pack_sale_price,
              p.pack_size AS product_pack_size, p.quantity AS stock_quantity
         FROM sale_invoice_items sii
         JOIN products p ON p.id = sii.product_id
        WHERE sii.sale_invoice_id = ? ORDER BY sii.id ASC`, [plan.last_sale_invoice_id]);
    if (!items.length) return res.status(422).json({ message: 'Previous invoice has no items.' });
    const draftItems = items.map((it) => {
      const packQty = Number(it.pack_quantity || 0);
      const unitQty = Number(it.unit_quantity || 0);
      const quantity = Number(it.quantity || 0) || unitQty + packQty * Math.max(1, Number(it.pack_size || 1));
      const price = Number(it.unit_sale_price ?? it.price ?? 0);
      const discountPct = Number(it.item_discount_percentage || 0);
      const subTotal = r2(quantity * price * (1 - discountPct / 100));
      return {
        product_id: Number(it.product_id), product_name: it.product_name,
        pack_size: Number(it.product_pack_size || it.pack_size || 1),
        quantity, unit_quantity: unitQty, pack_quantity: packQty,
        price: r2(price), pack_price: r2(Number(it.pack_sale_price || 0)),
        item_discount_percentage: discountPct, sub_total: subTotal,
        dosage_instruction: it.dosage_instruction || null,
        stock_quantity: Number(it.stock_quantity || 0),
      };
    });
    const total = r2(draftItems.reduce((s, i) => s + i.sub_total, 0));
    const warnings = draftItems
      .filter((i) => i.stock_quantity < i.quantity)
      .map((i) => `${i.product_name}: only ${i.stock_quantity} in stock, refill needs ${i.quantity}.`);
    const payload = {
      customer_id: Number(plan.customer_id), date: refill.todayIso(),
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
      payment_method: 'cash', gross_amount: total, total, total_receive: 0,
      refill_plan_id: id, items: draftItems,
    };
    const uuid = crypto.randomUUID();
    const title = `Refill - ${plan.customer_name} (${draftItems.length} items)`;
    const [ins] = await pool.query(
      `INSERT INTO invoice_drafts (uuid, user_id, type, title, party_name, total_amount, items_count, version, payload, status)
       VALUES (?, ?, 'sale_retail', ?, ?, ?, ?, 1, ?, 'draft')`,
      [uuid, req.user.id, title, plan.customer_name, total, draftItems.length, JSON.stringify(payload)]);
    await recordEvent(plan, 'reordered', {
      actorId: req.user.id, detail: `draft ${ins.insertId} total ${total}`,
    });
    res.status(201).json(serialize({
      message: 'Refill draft created — review and post it from held invoices or POS.',
      draft_id: ins.insertId, draft_uuid: uuid, total, items: draftItems, warnings,
      customer_id: Number(plan.customer_id),
      pos_payload: payload,
    }));
  } catch (e) { next(e); }
});

// Report: due now, reminded / converted / revenue in range, lapsed.
router.get('/refills/report', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const settings = await refill.loadRefillSettings(pool);
    if (settings.refill_enabled) await refill.syncDetectedPlans(pool);
    const today = refill.todayIso();
    const from = refill.dateOnly(req.query.from) || refill.addDays(today, -30);
    const to = refill.dateOnly(req.query.to) || today;
    const [allPlans] = await pool.query(`${PLAN_SELECT} WHERE rp.status = 'active'`);
    const plans = allPlans.filter((p) => !planExcluded(p, settings));
    const serialized = plans.map((p) => serializePlan(p, today));
    const due = serialized.filter((p) => p.bucket === 'due').length;
    const overdue = serialized.filter((p) => p.bucket === 'overdue');
    const lapsed = overdue.filter((p) => p.days_until_due < -Math.max(30, p.cycle_days));
    const [events] = await pool.query(
      `SELECT action, COUNT(*) AS n, COALESCE(SUM(revenue), 0) AS revenue
         FROM refill_events
        WHERE DATE(created_at) >= ? AND DATE(created_at) <= ?
        GROUP BY action`, [from, to]);
    const byAction = {};
    for (const e of events) byAction[e.action] = { count: Number(e.n), revenue: r2(Number(e.revenue)) };
    const reminded = byAction.reminded?.count || 0;
    const converted = byAction.converted?.count || 0;
    const [topProducts] = await pool.query(
      `SELECT p.name AS product_name, COUNT(*) AS due_count
         FROM refill_plans rp JOIN products p ON p.id = rp.product_id
        WHERE rp.status = 'active' AND rp.next_due_date <= ?
        GROUP BY p.name ORDER BY due_count DESC LIMIT 10`,
      [refill.addDays(today, settings.refill_reminder_lead_days)]);
    res.json(serialize({
      refill_enabled: !!settings.refill_enabled, from, to, today,
      due, overdue: overdue.length, upcoming: serialized.filter((p) => p.bucket === 'upcoming').length,
      active_plans: serialized.length,
      reminded, converted,
      conversion_percent: reminded ? r2((converted / reminded) * 100) : 0,
      revenue_recovered: byAction.converted?.revenue || 0,
      called: byAction.called?.count || 0,
      snoozed: byAction.snoozed?.count || 0,
      refilled_elsewhere: byAction.refilled_elsewhere?.count || 0,
      reordered: byAction.reordered?.count || 0,
      lapsed: lapsed.length,
      lapsed_patients: lapsed.slice(0, 50).map((p) => ({
        plan_id: p.id, customer_name: p.customer_name, customer_phone: p.customer_phone,
        product_name: p.product_name, next_due_date: p.next_due_date,
        days_overdue: -p.days_until_due,
      })),
      top_due_products: topProducts,
    }));
  } catch (e) { next(e); }
});

module.exports = router;

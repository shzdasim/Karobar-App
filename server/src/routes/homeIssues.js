// Home / Personal Use issue API (HU- series, 2026-12-14).
//   GET    /api/home-issues/meta                  categories/employees/persons/threshold
//   GET    /api/home-issues/categories            list (user-configurable)
//   POST   /api/home-issues/categories            add own category
//   PUT    /api/home-issues/categories/:id        edit / deactivate
//   DELETE /api/home-issues/categories/:id        delete (unused only; else deactivate)
//   GET    /api/home-issues                       list + filters
//   POST   /api/home-issues                       quick issue (stock out at cost)
//   GET    /api/home-issues/:id                   detail + items
//   POST   /api/home-issues/:id/reverse           restore stock + journal
//   GET    /api/home-issues/report?month=YYYY-MM  monthly by category/person/product
//   GET    /api/home-issues/migration/preview     old "home" customer bills
//   POST   /api/home-issues/migration/convert     convert + archive home customer
// Decisions (Malik): staff free/salary per issue; manager PIN above
// Rs.2,000 (Settings threshold), owner/Admin exempt; controlled allowed
// with note + person; categories user-made.
const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { isCalendarDate, todayStr, serialize, paginate, pageParams } = require('../helpers');
const { r2, isAdminUser, canUser, resolveAuthorizingUser, loadUserAccess } = require('../services/invoiceCalc');
const { applySaleDeltas, bulkInsert } = require('../services/stock');
const { emitActorEvent, currentTerminalId } = require('../services/actorContext');
const homeUse = require('../services/homeUse');
const { classifyProduct } = require('../services/rxValidation');

const router = express.Router();
router.use(authMiddleware);
router.use(async (req, res, next) => {
  try { await homeUse.ensureHomeUseSchema(); } catch { /* migrator backstop */ }
  next();
});

const VIEW = ['home-issue.view', 'home-issue.create', 'home-issue.manage'];
const CREATE = ['home-issue.create', 'home-issue.manage'];
const MANAGE = ['home-issue.manage'];

const err422 = (res, message, field, extra = {}) => res.status(422).json({
  message, errors: field ? { [field]: [message] } : {}, ...extra,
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

function fail(status, body) {
  const e = new Error(body.message || 'Validation failed');
  e.status = status;
  e.body = body;
  throw e;
}

async function pinThreshold(conn) {
  try {
    const [rows] = await conn.query('SELECT home_issue_pin_threshold FROM settings WHERE id = 1 LIMIT 1');
    const v = Number(rows[0]?.home_issue_pin_threshold);
    return Number.isFinite(v) && v >= 0 ? v : 2000;
  } catch { return 2000; }
}

// Manager PIN: operator_pins (module home_issue / all / sale_invoice)
// owned by Admin or home-issue.approve holder. Same pattern as Rx.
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
  let n = 1;
  const m = rows[0] ? /^HU-(\d+)$/.exec(rows[0].posted_number) : null;
  if (m) n = parseInt(m[1], 10) + 1;
  return `HU-${String(n).padStart(6, '0')}`;
}

function serializeIssue(row, items) {
  return serialize({
    ...row,
    id: Number(row.id),
    category_id: row.category_id ? Number(row.category_id) : null,
    employee_id: row.employee_id ? Number(row.employee_id) : null,
    total_cost: r2(row.total_cost),
    total_retail: r2(row.total_retail),
    treatment_label: homeUse.TREATMENTS[row.accounting_treatment]?.label || row.accounting_treatment,
    items: items || undefined,
  });
}

async function loadIssue(conn, id) {
  const [rows] = await conn.query('SELECT * FROM home_issues WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const [items] = await conn.query(
    'SELECT * FROM home_issue_items WHERE home_issue_id = ? ORDER BY id', [id]);
  return serializeIssue(rows[0], items.map((it) => serialize({
    ...it,
    id: Number(it.id),
    product_id: Number(it.product_id),
    quantity_units: Number(it.quantity_units),
    unit_cost: Number(it.unit_cost),
    total_cost: r2(it.total_cost),
    unit_retail: r2(it.unit_retail),
    total_retail: r2(it.total_retail),
  })));
}

// ---------- meta / categories ----------

router.get('/meta', requirePerm(...VIEW), async (req, res, next) => {
  try {
    const [cats] = await pool.query(
      'SELECT * FROM home_issue_categories WHERE is_active = 1 ORDER BY sort_order ASC, id ASC');
    let employees = [];
    try {
      const [rows] = await pool.query(
        "SELECT id, name FROM employees WHERE (status IS NULL OR status = 'active') ORDER BY name");
      employees = rows.map((e) => ({ id: Number(e.id), name: e.name }));
    } catch { employees = []; }
    const [persons] = await pool.query(
      `SELECT person_name, COUNT(*) AS n FROM home_issues
        GROUP BY person_name ORDER BY n DESC LIMIT 30`);
    res.json({
      categories: cats.map(homeUse.serializeCategory),
      treatments: homeUse.TREATMENT_KEYS.map((k) => ({ key: k, label: homeUse.TREATMENTS[k].label })),
      employees,
      persons: persons.map((p) => p.person_name),
      pin_threshold: await pinThreshold(pool),
      is_admin: isAdminUser(req.user),
    });
  } catch (e) { next(e); }
});

router.get('/categories', requirePerm(...VIEW), async (req, res, next) => {
  try {
    const includeInactive = String(req.query.include_inactive || '') === '1';
    const [rows] = await pool.query(
      `SELECT c.*, (SELECT COUNT(*) FROM home_issues h WHERE h.category_id = c.id) AS issues_count
         FROM home_issue_categories c
        ${includeInactive ? '' : 'WHERE c.is_active = 1'}
        ORDER BY c.sort_order ASC, c.id ASC`);
    res.json({ data: rows.map((r) => ({ ...homeUse.serializeCategory(r), issues_count: Number(r.issues_count || 0) })) });
  } catch (e) { next(e); }
});

function validateCategoryBody(body) {
  const name = String(body?.name || '').trim();
  if (!name) return { error: 'Category name is required.', field: 'name' };
  if (name.length > 120) return { error: 'Category name is too long.', field: 'name' };
  const treatment = String(body?.accounting_treatment || 'drawings').trim().toLowerCase();
  if (!homeUse.TREATMENT_KEYS.includes(treatment)) {
    return { error: `Accounting treatment must be one of: ${homeUse.TREATMENT_KEYS.join(', ')}.`, field: 'accounting_treatment' };
  }
  return {
    value: {
      name,
      accounting_treatment: treatment,
      description: body?.description ? String(body.description).slice(0, 500) : null,
      sort_order: Number.isFinite(Number(body?.sort_order)) ? Math.trunc(Number(body.sort_order)) : 0,
      is_active: body?.is_active === undefined ? 1
        : (body.is_active === true || body.is_active === 1 || body.is_active === '1' ? 1 : 0),
    },
  };
}

router.post('/categories', requirePerm(...MANAGE), async (req, res, next) => {
  try {
    const { value, error, field } = validateCategoryBody(req.body || {});
    if (error) return err422(res, error, field);
    const [dup] = await pool.query(
      'SELECT id FROM home_issue_categories WHERE LOWER(name) = LOWER(?) LIMIT 1', [value.name]);
    if (dup.length) return err422(res, 'A category with this name already exists.', 'name');
    const [ins] = await pool.query(
      `INSERT INTO home_issue_categories
         (name, code, accounting_treatment, description, is_system, is_active, sort_order)
       VALUES (?, NULL, ?, ?, 0, ?, ?)`,
      [value.name, value.accounting_treatment, value.description, value.is_active, value.sort_order]);
    const [rows] = await pool.query('SELECT * FROM home_issue_categories WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(homeUse.serializeCategory(rows[0]));
  } catch (e) { next(e); }
});

router.put('/categories/:id', requirePerm(...MANAGE), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM home_issue_categories WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Category not found' });
    const merged = { ...rows[0], ...(req.body || {}) };
    const { value, error, field } = validateCategoryBody(merged);
    if (error) return err422(res, error, field);
    const [dup] = await pool.query(
      'SELECT id FROM home_issue_categories WHERE LOWER(name) = LOWER(?) AND id != ? LIMIT 1',
      [value.name, id]);
    if (dup.length) return err422(res, 'A category with this name already exists.', 'name');
    await pool.query(
      `UPDATE home_issue_categories
          SET name = ?, accounting_treatment = ?, description = ?, is_active = ?, sort_order = ?
        WHERE id = ?`,
      [value.name, value.accounting_treatment, value.description, value.is_active, value.sort_order, id]);
    const [updated] = await pool.query('SELECT * FROM home_issue_categories WHERE id = ? LIMIT 1', [id]);
    res.json(homeUse.serializeCategory(updated[0]));
  } catch (e) { next(e); }
});

router.delete('/categories/:id', requirePerm(...MANAGE), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM home_issue_categories WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Category not found' });
    const [[cnt]] = await pool.query('SELECT COUNT(*) AS n FROM home_issues WHERE category_id = ?', [id]);
    if (Number(cnt.n) > 0) {
      await pool.query('UPDATE home_issue_categories SET is_active = 0 WHERE id = ?', [id]);
      return res.json({ message: 'Category has issues and was deactivated instead of deleted.', deactivated: true });
    }
    await pool.query('DELETE FROM home_issue_categories WHERE id = ?', [id]);
    res.status(204).send();
  } catch (e) { next(e); }
});

// ---------- monthly report ----------

router.get('/report', requirePerm(...VIEW), async (req, res, next) => {
  try {
    const monthRaw = String(req.query.month || '').trim();
    const month = /^\d{4}-\d{2}$/.test(monthRaw) ? monthRaw : todayStr().slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    if (m < 1 || m > 12) return err422(res, 'Month must be YYYY-MM.', 'month');
    const from = `${month}-01`;
    const to = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const prevMonth = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    const prevFrom = `${prevMonth}-01`;

    const agg = async (f, t) => {
      const [[row]] = await pool.query(
        `SELECT COUNT(*) AS issues, COALESCE(SUM(total_cost),0) AS total_cost,
                COALESCE(SUM(total_retail),0) AS total_retail
           FROM home_issues
          WHERE status = 'posted' AND issue_date >= ? AND issue_date < ?`, [f, t]);
      return {
        issues: Number(row.issues),
        total_cost: r2(row.total_cost),
        total_retail: r2(row.total_retail),
      };
    };
    const [byCategory] = await pool.query(
      `SELECT category_name, accounting_treatment, COUNT(*) AS issues,
              SUM(total_cost) AS total_cost, SUM(total_retail) AS total_retail
         FROM home_issues
        WHERE status = 'posted' AND issue_date >= ? AND issue_date < ?
        GROUP BY category_name, accounting_treatment
        ORDER BY total_cost DESC`, [from, to]);
    const [byPerson] = await pool.query(
      `SELECT person_name, COUNT(*) AS issues,
              SUM(total_cost) AS total_cost, SUM(total_retail) AS total_retail
         FROM home_issues
        WHERE status = 'posted' AND issue_date >= ? AND issue_date < ?
        GROUP BY person_name ORDER BY total_cost DESC`, [from, to]);
    const [byProduct] = await pool.query(
      `SELECT i.product_id, i.product_name, SUM(i.quantity_units) AS quantity_units,
              SUM(i.total_cost) AS total_cost, SUM(i.total_retail) AS total_retail
         FROM home_issue_items i
         JOIN home_issues h ON h.id = i.home_issue_id
        WHERE h.status = 'posted' AND h.issue_date >= ? AND h.issue_date < ?
        GROUP BY i.product_id, i.product_name ORDER BY total_cost DESC LIMIT 50`, [from, to]);
    const shape = (rows) => rows.map((r) => ({
      ...r,
      issues: r.issues !== undefined ? Number(r.issues) : undefined,
      quantity_units: r.quantity_units !== undefined ? Number(r.quantity_units) : undefined,
      total_cost: r2(r.total_cost),
      total_retail: r2(r.total_retail),
    }));
    res.json({
      month,
      summary: await agg(from, to),
      previous_month: { month: prevMonth, ...(await agg(prevFrom, from)) },
      by_category: shape(byCategory),
      by_person: shape(byPerson),
      by_product: shape(byProduct),
    });
  } catch (e) { next(e); }
});

// ---------- migration of old "home" customer ----------

async function homeCustomers(conn) {
  const [rows] = await conn.query(
    `SELECT * FROM customers
      WHERE LOWER(TRIM(name)) IN ('home', 'house', 'personal', 'home use', 'ghar')
         OR LOWER(TRIM(name)) LIKE 'home %'
      ORDER BY id`);
  return rows;
}

async function migrationPreview(conn) {
  const customers = await homeCustomers(conn);
  const out = [];
  for (const customer of customers) {
    const [invoices] = await conn.query(
      `SELECT si.*,
              (SELECT COUNT(*) FROM home_issues h WHERE h.migrated_from_invoice_id = si.id) AS converted
         FROM sale_invoices si
        WHERE si.customer_id = ? AND (si.status IS NULL OR si.status != 'reversed')
        ORDER BY si.date ASC, si.id ASC`, [customer.id]);
    const pending = invoices.filter((i) => Number(i.converted) === 0);
    let costTotal = 0;
    for (const inv of pending) {
      const [items] = await conn.query(
        'SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ?', [inv.id]);
      inv.items_count = items.length;
      inv.cost_total = r2(items.reduce((s, it) => s + (Number(it.quantity) || 0)
        * (Number(it.cost_price_snapshot) || 0), 0));
      costTotal = r2(costTotal + inv.cost_total);
    }
    out.push({
      customer: { id: Number(customer.id), name: customer.name, credit_status: customer.credit_status },
      invoices: pending.map((i) => ({
        id: Number(i.id), posted_number: i.posted_number, date: String(i.date).slice(0, 10),
        total: r2(i.total), total_receive: r2(i.total_receive),
        outstanding: r2(Math.max(0, r2(i.total) - r2(i.total_receive))),
        items_count: i.items_count, cost_total: i.cost_total,
      })),
      invoice_count: pending.length,
      total_billed: r2(pending.reduce((s, i) => s + r2(i.total), 0)),
      total_outstanding: r2(pending.reduce((s, i) => s + Math.max(0, r2(i.total) - r2(i.total_receive)), 0)),
      total_cost: costTotal,
    });
  }
  return out;
}

router.get('/migration/preview', requirePerm('home-issue.migrate', 'home-issue.manage'), async (req, res, next) => {
  try {
    res.json({ customers: await migrationPreview(pool) });
  } catch (e) { next(e); }
});

router.post('/migration/convert', requirePerm('home-issue.migrate', 'home-issue.manage'), async (req, res, next) => {
  try {
    const customerId = req.body?.customer_id ? Number(req.body.customer_id) : null;
    const categoryId = req.body?.category_id ? Number(req.body.category_id) : null;
    const result = await withTx(async (conn) => {
      const customers = await homeCustomers(conn);
      const targets = customerId ? customers.filter((c) => Number(c.id) === customerId) : customers;
      if (!targets.length) {
        fail(422, { message: 'No home customer found to migrate.', errors: { customer_id: ['No home customer found.'] } });
      }
      let category = null;
      if (categoryId) {
        const [rows] = await conn.query('SELECT * FROM home_issue_categories WHERE id = ? LIMIT 1', [categoryId]);
        category = rows[0] || null;
        if (!category) fail(422, { message: 'Selected category is invalid.', errors: { category_id: ['Invalid category.'] } });
      } else {
        const [rows] = await conn.query(
          "SELECT * FROM home_issue_categories WHERE code = 'family_home' LIMIT 1");
        category = rows[0] || null;
      }
      if (!category) fail(422, { message: 'Family/Home category is missing.', errors: {} });

      let converted = 0;
      let totalCost = 0;
      let totalBilled = 0;
      const created = [];
      for (const customer of targets) {
        const [invoices] = await conn.query(
          `SELECT si.* FROM sale_invoices si
            WHERE si.customer_id = ? AND (si.status IS NULL OR si.status != 'reversed')
              AND NOT EXISTS (SELECT 1 FROM home_issues h WHERE h.migrated_from_invoice_id = si.id)
            ORDER BY si.date ASC, si.id ASC FOR UPDATE`, [customer.id]);
        for (const inv of invoices) {
          const [items] = await conn.query(
            `SELECT sii.*, p.name AS product_name, p.pack_size AS product_pack_size,
                    p.unit_sale_price
               FROM sale_invoice_items sii
               LEFT JOIN products p ON p.id = sii.product_id
              WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [inv.id]);
          const postedNumber = await nextPostedNumber(conn);
          const issueDate = String(inv.date).slice(0, 10);
          const itemRows = items.map((it) => {
            const qty = Number(it.quantity) || 0;
            const unitCost = Number(it.cost_price_snapshot) || 0;
            const unitRetail = qty > 0 ? r2((Number(it.sub_total) || 0) / qty) : r2(it.unit_sale_price);
            return {
              product_id: Number(it.product_id),
              product_name: it.product_name || null,
              batch_number: it.batch_number || null,
              expiry: it.expiry ? String(it.expiry).slice(0, 10) : null,
              pack_size: Number(it.pack_size || it.product_pack_size || 1),
              pack_qty: Number(it.pack_quantity) || 0,
              unit_qty: Number(it.unit_quantity) || 0,
              quantity_units: qty,
              unit_cost: unitCost,
              total_cost: r2(qty * unitCost),
              unit_retail: unitRetail,
              total_retail: r2(it.sub_total),
            };
          });
          const invCost = r2(itemRows.reduce((s, r) => s + r.total_cost, 0));
          const invRetail = r2(itemRows.reduce((s, r) => s + r.total_retail, 0));
          const [ins] = await conn.query(
            `INSERT INTO home_issues
               (posted_number, issue_date, category_id, category_name, accounting_treatment,
                person_name, note, total_cost, total_retail, status, source,
                migrated_from_invoice_id, user_id, terminal_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', 'migration', ?, ?, ?)`,
            [postedNumber, issueDate, category.id, category.name, category.accounting_treatment,
             customer.name, `Converted from home-customer invoice ${inv.posted_number}`,
             invCost, invRetail, inv.id, req.user.id, currentTerminalId()]);
          const issueId = ins.insertId;
          if (itemRows.length) {
            await bulkInsert(conn, 'home_issue_items',
              itemRows.map((r) => ({ home_issue_id: issueId, ...r })),
              ['home_issue_id', 'product_id', 'product_name', 'batch_number', 'expiry',
               'pack_size', 'pack_qty', 'unit_qty', 'quantity_units', 'unit_cost',
               'total_cost', 'unit_retail', 'total_retail']);
          }
          // Stock already left when the fake sale was made — no stock
          // movement here. Journal records drawings at cost; reversing
          // the invoice below removes fake revenue/COGS/receivable.
          const journalId = await homeUse.postHomeIssueJournal(conn, {
            issue: {
              posted_number: postedNumber, issue_date: issueDate,
              category_name: category.name, person_name: customer.name,
            },
            treatment: category.accounting_treatment,
            totalCost: invCost,
            userId: req.user.id,
            terminalId: currentTerminalId(),
          });
          if (journalId) {
            await conn.query('UPDATE home_issues SET journal_entry_id = ? WHERE id = ?', [journalId, issueId]);
          }
          await conn.query(
            `UPDATE sale_invoices
                SET status = 'reversed', reversed_at = CURRENT_TIMESTAMP,
                    reversed_by_id = ?, reversal_reason = ?
              WHERE id = ?`,
            [req.user.id, `Converted to home use ${postedNumber}`, inv.id]);
          try {
            await conn.query('DELETE FROM customer_ledgers WHERE sale_invoice_id = ?', [inv.id]);
          } catch { /* ledger table shape differs on old DB */ }
          converted += 1;
          totalCost = r2(totalCost + invCost);
          totalBilled = r2(totalBilled + r2(inv.total));
          created.push({ invoice: inv.posted_number, home_issue: postedNumber, cost: invCost });
        }
        // Archive: blocked credit status stops new credit bills to it.
        await conn.query(
          "UPDATE customers SET credit_status = 'blocked' WHERE id = ?", [customer.id]);
      }
      await emitActorEvent(conn, {
        userId: req.user.id,
        terminalId: currentTerminalId(),
        action: 'home_issue_migration',
        entityType: 'home_issue',
        entityId: null,
        detail: { converted, total_cost: totalCost, total_billed: totalBilled },
      });
      return { converted, total_cost: totalCost, total_billed: totalBilled, created };
    });
    res.json({ message: `Converted ${result.converted} home invoice(s) to home use.`, ...result });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// ---------- list / detail ----------

router.get('/', requirePerm(...VIEW), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 50, 200);
    const where = [];
    const params = [];
    const month = String(req.query.month || '').trim();
    if (/^\d{4}-\d{2}$/.test(month)) {
      where.push('issue_date LIKE ?');
      params.push(`${month}-%`);
    }
    if (req.query.category_id) { where.push('category_id = ?'); params.push(Number(req.query.category_id)); }
    if (req.query.status) { where.push('status = ?'); params.push(String(req.query.status)); }
    const search = String(req.query.search || '').trim();
    if (search) {
      where.push('(posted_number LIKE ? OR person_name LIKE ? OR category_name LIKE ? OR note LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM home_issues${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT h.*, u.name AS user_name,
              (SELECT COUNT(*) FROM home_issue_items i WHERE i.home_issue_id = h.id) AS items_count
         FROM home_issues h LEFT JOIN users u ON u.id = h.user_id
         ${whereSql.replace(/issue_date|category_id|status|posted_number|person_name|category_name|note/g, (m) => `h.${m}`)}
        ORDER BY h.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    res.json(paginate(req, Number(cnt.n),
      rows.map((r) => ({ ...serializeIssue(r), items_count: Number(r.items_count || 0), user_name: r.user_name || null })),
      perPage, page));
  } catch (e) { next(e); }
});

router.get('/:id', requirePerm(...VIEW), async (req, res, next) => {
  try {
    if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ message: 'Home issue not found' });
    const issue = await loadIssue(pool, Number(req.params.id));
    if (!issue) return res.status(404).json({ message: 'Home issue not found' });
    res.json(issue);
  } catch (e) { next(e); }
});

// ---------- create ----------

router.post('/', requirePerm(...CREATE), async (req, res, next) => {
  try {
    const data = req.body || {};
    const personName = String(data.person_name || '').trim();
    if (!personName) return err422(res, 'Person name is required (who is taking the items?).', 'person_name');
    const issueDate = data.issue_date ? String(data.issue_date).slice(0, 10) : todayStr();
    if (!isCalendarDate(issueDate)) return err422(res, 'Issue date is not a valid date.', 'issue_date');
    if (!Array.isArray(data.items) || !data.items.length) {
      return err422(res, 'Add at least one item.', 'items');
    }
    const note = data.note ? String(data.note).trim() : null;

    const result = await withTx(async (conn) => {
      // Category: by id, or default Family/Home.
      let category = null;
      if (data.category_id) {
        const [rows] = await conn.query(
          'SELECT * FROM home_issue_categories WHERE id = ? LIMIT 1', [Number(data.category_id)]);
        category = rows[0] || null;
        if (!category) fail(422, { message: 'Selected category is invalid.', errors: { category_id: ['Invalid category.'] } });
        if (Number(category.is_active) !== 1) {
          fail(422, { message: 'Selected category is inactive.', errors: { category_id: ['Category is inactive.'] } });
        }
      } else {
        const [rows] = await conn.query(
          "SELECT * FROM home_issue_categories WHERE code = 'family_home' LIMIT 1");
        category = rows[0] || null;
        if (!category) fail(422, { message: 'No category selected and no default category exists.', errors: { category_id: ['Category is required.'] } });
      }
      const treatment = category.accounting_treatment;

      let employee = null;
      if (data.employee_id) {
        const [rows] = await conn.query('SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [Number(data.employee_id)]);
        employee = rows[0] || null;
        if (!employee) fail(422, { message: 'Selected employee is invalid.', errors: { employee_id: ['Invalid employee.'] } });
      }
      if (treatment === 'salary_advance' && !employee) {
        fail(422, {
          message: 'Select the employee for salary deduction.',
          errors: { employee_id: ['Employee is required for salary-deduct issues.'] },
        });
      }

      // Resolve lines: quantity in units, FEFO batch cost.
      const productIds = [...new Set(data.items.map((i) => Number(i.product_id)).filter(Boolean))];
      if (productIds.length !== data.items.length && data.items.some((i) => !Number(i.product_id))) {
        fail(422, { message: 'Every item needs a product.', errors: { items: ['Every item needs a product.'] } });
      }
      const [products] = await conn.query(
        `SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')}) FOR UPDATE`, productIds);
      const prodById = new Map(products.map((p) => [Number(p.id), p]));
      const [batchRows] = await conn.query(
        `SELECT * FROM batches WHERE product_id IN (${productIds.map(() => '?').join(',')})
          ORDER BY product_id, expiry_date ASC, id ASC FOR UPDATE`, productIds);
      const batchesByProduct = new Map();
      for (const b of batchRows) {
        if (!batchesByProduct.has(Number(b.product_id))) batchesByProduct.set(Number(b.product_id), []);
        batchesByProduct.get(Number(b.product_id)).push({ ...b, remaining: Number(b.quantity) || 0 });
      }

      const lines = [];
      const deltas = [];
      const controlledNames = [];
      for (const [index, raw] of data.items.entries()) {
        const product = prodById.get(Number(raw.product_id));
        if (!product) {
          fail(422, { message: `Item ${index + 1}: product not found.`, errors: { items: [`Product #${raw.product_id} not found.`] } });
        }
        const packSize = Math.max(1, Number(product.pack_size) || 1);
        const packQty = Number(raw.pack_qty ?? raw.pack_quantity ?? 0) || 0;
        const unitQty = Number(raw.unit_qty ?? raw.unit_quantity ?? 0) || 0;
        let qtyUnits = Math.round(packQty * packSize + unitQty);
        if (raw.quantity_units !== undefined && raw.quantity_units !== null && raw.quantity_units !== '') {
          qtyUnits = Math.round(Number(raw.quantity_units) || 0);
        }
        if (!(qtyUnits > 0)) {
          fail(422, {
            message: `Quantity for '${product.name}' must be more than zero.`,
            errors: { items: [`Quantity for '${product.name}' must be more than zero.`] },
          });
        }
        if (qtyUnits > (Number(product.quantity) || 0)) {
          fail(422, {
            message: `Insufficient stock for '${product.name}': ${product.quantity || 0} units available, ${qtyUnits} requested.`,
            errors: { items: [`Insufficient stock for '${product.name}'.`] },
          });
        }
        const cls = classifyProduct(product);
        if (cls.rx) controlledNames.push(product.name);

        // FEFO cost allocation (non-expired first, mirrors sale stock).
        const today = todayStr();
        const batches = (batchesByProduct.get(Number(product.id)) || [])
          .filter((b) => !raw.batch_number || String(b.batch_number) === String(raw.batch_number))
          .sort((a, b) => {
            const ae = String(a.expiry_date || '') < today ? 1 : 0;
            const be = String(b.expiry_date || '') < today ? 1 : 0;
            if (ae !== be) return ae - be;
            return String(a.expiry_date || '').localeCompare(String(b.expiry_date || ''))
              || Number(a.id) - Number(b.id);
          });
        let remaining = qtyUnits;
        let costTotal = 0;
        let firstBatch = null;
        for (const batch of batches) {
          if (remaining <= 0) break;
          const take = Math.min(batch.remaining, remaining);
          if (take <= 0) continue;
          const batchUnitCost = Number(batch.unit_purchase_price)
            || (Number(batch.pack_purchase_price) ? Number(batch.pack_purchase_price) / packSize : 0)
            || Number(product.avg_price) || Number(product.unit_purchase_price) || 0;
          costTotal += take * batchUnitCost;
          batch.remaining -= take;
          remaining -= take;
          if (!firstBatch) firstBatch = batch;
        }
        if (remaining > 0) {
          const fallbackCost = Number(product.avg_price) || Number(product.unit_purchase_price) || 0;
          costTotal += remaining * fallbackCost;
        }
        const unitCost = qtyUnits > 0 ? costTotal / qtyUnits : 0;
        const unitRetail = Number(product.unit_sale_price) || 0;
        lines.push({
          product_id: Number(product.id),
          product_name: product.name,
          batch_number: raw.batch_number ? String(raw.batch_number) : (firstBatch?.batch_number || null),
          expiry: firstBatch?.expiry_date ? String(firstBatch.expiry_date).slice(0, 10) : null,
          pack_size: packSize,
          pack_qty: packQty,
          unit_qty: unitQty,
          quantity_units: qtyUnits,
          unit_cost: Math.round(unitCost * 10000) / 10000,
          total_cost: r2(costTotal),
          unit_retail: r2(unitRetail),
          total_retail: r2(qtyUnits * unitRetail),
        });
        deltas.push({
          product_id: Number(product.id),
          delta: -qtyUnits,
          batch_number: raw.batch_number ? String(raw.batch_number) : '',
        });
      }

      if (controlledNames.length && !note) {
        fail(422, {
          message: `Controlled/prescription items (${[...new Set(controlledNames)].join(', ')}) need a note (doctor/patient or reason).`,
          errors: { note: ['A note is required for controlled/prescription items.'] },
          controlled_products: [...new Set(controlledNames)],
        });
      }

      const totalCost = r2(lines.reduce((s, l) => s + l.total_cost, 0));
      const totalRetail = r2(lines.reduce((s, l) => s + l.total_retail, 0));

      // PIN approval above threshold; owner/Admin exempt.
      const threshold = await pinThreshold(conn);
      let approvedBy = null;
      let approvalMethod = null;
      if (totalCost > threshold && !isAdminUser(req.user)) {
        let authorizer = await resolvePinAuthorizer(conn, data.manager_pin || data.operator_pin);
        if (!authorizer) {
          authorizer = await resolveAuthorizingUser(req.user, data, 'home-issue.approve');
          if (!(isAdminUser(authorizer) || canUser(authorizer, 'home-issue.approve'))
            || Number(authorizer.id) === Number(req.user.id)) {
            authorizer = null;
          }
        }
        if (!authorizer) {
          fail(422, {
            message: `This issue is Rs.${totalCost.toLocaleString()} at cost, above the Rs.${threshold.toLocaleString()} limit. A manager PIN is required.`,
            requires_pin: true,
            pin_threshold: threshold,
            total_cost: totalCost,
            errors: { manager_pin: ['Manager PIN is required above the limit.'] },
          });
        }
        approvedBy = Number(authorizer.id);
        approvalMethod = 'manager_pin';
      } else if (totalCost > threshold) {
        approvedBy = Number(req.user.id);
        approvalMethod = 'owner';
      }

      const postedNumber = await nextPostedNumber(conn);
      const [ins] = await conn.query(
        `INSERT INTO home_issues
           (posted_number, issue_date, category_id, category_name, accounting_treatment,
            person_name, employee_id, note, total_cost, total_retail, status,
            approved_by, approval_method, source, user_id, terminal_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, 'manual', ?, ?)`,
        [postedNumber, issueDate, category.id, category.name, treatment,
         personName, employee ? Number(employee.id) : null, note,
         totalCost, totalRetail, approvedBy, approvalMethod,
         req.user.id, currentTerminalId()]);
      const issueId = ins.insertId;
      await bulkInsert(conn, 'home_issue_items',
        lines.map((l) => ({ home_issue_id: issueId, ...l })),
        ['home_issue_id', 'product_id', 'product_name', 'batch_number', 'expiry',
         'pack_size', 'pack_qty', 'unit_qty', 'quantity_units', 'unit_cost',
         'total_cost', 'unit_retail', 'total_retail']);

      await applySaleDeltas(conn, deltas);

      const journalId = await homeUse.postHomeIssueJournal(conn, {
        issue: {
          posted_number: postedNumber, issue_date: issueDate,
          category_name: category.name, person_name: personName,
        },
        treatment, totalCost, userId: req.user.id, terminalId: currentTerminalId(),
      });
      if (journalId) {
        await conn.query('UPDATE home_issues SET journal_entry_id = ? WHERE id = ?', [journalId, issueId]);
      }

      // Salary deduction: employee advance balance carries the cost.
      if (treatment === 'salary_advance' && employee && totalCost > 0) {
        const currentBalance = r2(Number(employee.advance_balance) || 0);
        const newBalance = r2(currentBalance + totalCost);
        const prefix = `ADV-${issueDate.replace(/-/g, '')}-`;
        const [[cnt]] = await conn.query(
          'SELECT COUNT(*) AS n FROM employee_advances WHERE advance_number LIKE ?', [`${prefix}%`]);
        const advanceNumber = prefix + String(Number(cnt.n) + 1).padStart(3, '0');
        const [advIns] = await conn.query(
          `INSERT INTO employee_advances
             (advance_number, employee_id, type, amount, balance_after, date,
              payment_method, account_id, reference_number, description, created_by)
           VALUES (?, ?, 'advance', ?, ?, ?, 'goods', NULL, ?, ?, ?)`,
          [advanceNumber, employee.id, totalCost, newBalance, issueDate, postedNumber,
           `Home use goods ${postedNumber} (${category.name})`, req.user.id]);
        await conn.query('UPDATE employees SET advance_balance = ? WHERE id = ?', [newBalance, employee.id]);
        await conn.query('UPDATE home_issues SET employee_advance_id = ? WHERE id = ?', [advIns.insertId, issueId]);
      }

      await emitActorEvent(conn, {
        userId: req.user.id,
        terminalId: currentTerminalId(),
        action: 'home_issue_create',
        entityType: 'home_issue',
        entityId: issueId,
        detail: {
          posted_number: postedNumber, category: category.name, treatment,
          person_name: personName, total_cost: totalCost, total_retail: totalRetail,
          approved_by: approvedBy, approval_method: approvalMethod,
        },
      });
      return loadIssue(conn, issueId);
    });
    res.status(201).json(result);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// ---------- reverse ----------

router.post('/:id/reverse', requirePerm(...MANAGE), async (req, res, next) => {
  try {
    if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ message: 'Home issue not found' });
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim() || null;
    const result = await withTx(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM home_issues WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      const issue = rows[0];
      if (!issue) fail(404, { message: 'Home issue not found' });
      if (issue.status === 'reversed') {
        fail(422, { message: `${issue.posted_number} is already reversed.`, errors: {} });
      }
      const [items] = await conn.query('SELECT * FROM home_issue_items WHERE home_issue_id = ?', [id]);
      await applySaleDeltas(conn, items.map((it) => ({
        product_id: Number(it.product_id),
        delta: Number(it.quantity_units) || 0,
        batch_number: it.batch_number || '',
      })));
      await homeUse.postHomeIssueJournal(conn, {
        issue, treatment: issue.accounting_treatment,
        totalCost: issue.total_cost, userId: req.user.id,
        terminalId: currentTerminalId(), reversal: true,
      });
      if (issue.accounting_treatment === 'salary_advance' && issue.employee_id
        && r2(issue.total_cost) > 0) {
        const [empRows] = await conn.query(
          'SELECT * FROM employees WHERE id = ? LIMIT 1 FOR UPDATE', [issue.employee_id]);
        const employee = empRows[0];
        if (employee) {
          const currentBalance = r2(Number(employee.advance_balance) || 0);
          const deduct = Math.min(r2(issue.total_cost), currentBalance);
          const newBalance = r2(currentBalance - deduct);
          const dateStr = todayStr();
          const prefix = `ADV-${dateStr.replace(/-/g, '')}-`;
          const [[cnt]] = await conn.query(
            'SELECT COUNT(*) AS n FROM employee_advances WHERE advance_number LIKE ?', [`${prefix}%`]);
          await conn.query(
            `INSERT INTO employee_advances
               (advance_number, employee_id, type, amount, balance_after, date,
                payment_method, account_id, reference_number, description, created_by)
             VALUES (?, ?, 'repayment', ?, ?, ?, 'goods', NULL, ?, ?, ?)`,
            [prefix + String(Number(cnt.n) + 1).padStart(3, '0'), employee.id, deduct,
             newBalance, dateStr, issue.posted_number,
             `Home use reversal ${issue.posted_number}`, req.user.id]);
          await conn.query('UPDATE employees SET advance_balance = ? WHERE id = ?', [newBalance, employee.id]);
        }
      }
      await conn.query(
        `UPDATE home_issues
            SET status = 'reversed', reversed_by = ?, reversed_at = CURRENT_TIMESTAMP,
                reversal_reason = ?
          WHERE id = ?`,
        [req.user.id, reason, id]);
      await emitActorEvent(conn, {
        userId: req.user.id,
        terminalId: currentTerminalId(),
        action: 'home_issue_reverse',
        entityType: 'home_issue',
        entityId: id,
        detail: { posted_number: issue.posted_number, reason },
      });
      return loadIssue(conn, id);
    });
    res.json(result);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

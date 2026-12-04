// Make Regular Customer — POST /api/sale-invoices/:id/make-regular-customer
// Port of the .NET MakeRegularCustomer action in
// native-win/src/Karobar.Api/Controllers/SaleInvoiceController.cs
// ([HttpPost("{id:long}/make-regular-customer")]).
//
// Converts the invoice's customer into a "regular" customer with a refill
// schedule and attaches the invoice's medicines as regular items, so
// WhatsApp refill reminders can be sent on the due date.
//
// This router mounts at /api/sale-invoices (same prefix as saleInvoices.js)
// and MUST be mounted BEFORE the main saleInvoices router in index.js —
// otherwise the main router's GET /:id etc. still work, but keeping this
// action router first makes the mount order explicit and avoids any future
// route shadowing on this prefix.
//
// Permissions mirror .NET: any of sale-invoice.update / customer.update /
// customer.create (requirePerm is any-of, and Admin bypasses). No new
// permission is needed. NOTE: customer.create / customer.update are not
// seeded in the live DB today (same pre-existing gap as customer.view in
// customers.js); in practice sale-invoice.update is the effective gate.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { checkStringLengths } = require('../crud');

const router = express.Router();
// OPTIMIZATION: no router-level auth here — this router is mounted on
// /api/sale-invoices BEFORE saleInvoices (index.js), so router.use(auth)
// ran auth TWICE on every sale-invoices request (8 SELECTs + 2 autocommit
// last_used_at writes per request). Auth is on the make-regular route
// itself below; all other /api/sale-invoices/* requests are authenticated
// once by saleInvoices' own router.use(authMiddleware).
router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) {
    return res.status(404).json({ message: 'Not found' });
  }
  next();
});

const WALK_IN_NAMES = new Set([
  'walk-in customer',
  'walk in customer',
  'walk-in',
  'walkin',
  'counter sale',
]);

function isWalkInCustomer(customer) {
  if (!customer) return true;
  const name = String(customer.name || '').trim().toLowerCase();
  return WALK_IN_NAMES.has(name);
}

function toInt(v, fallback) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function toNum(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// Local YYYY-MM-DD date N days from today (mirrors .NET's
// DateTime.UtcNow.AddDays/AddMonths default next-refill calculation).
function addDays(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addMonths(months) {
  const d = new Date();
  d.setMonth(d.getMonth() + months);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Default next refill date for a cycle, mirroring the .NET switch.
function defaultNextRefillDate(cycle, customDays) {
  if (cycle === 'weekly') return addDays(7);
  if (cycle === 'biweekly') return addDays(14);
  if (cycle === 'custom') return addDays(Math.max(1, customDays || 30));
  return addMonths(1);
}

// Reload the invoice the way GET /api/sale-invoices/:id returns it
// (loadInvoice in saleInvoices.js is not exported, so the same shape is
// rebuilt here), with the customer carrying its regular_items.
async function loadInvoiceWithCustomer(conn, id) {
  const [invRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
  if (!invRows.length) return null;
  const inv = invRows[0];
  const [custRows] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [inv.customer_id]);
  const customer = custRows[0] || null;
  if (customer) {
    const [regRows] = await conn.query(
      `SELECT cri.*, p.name AS product_name, p.product_code
       FROM customer_regular_items cri
       LEFT JOIN products p ON p.id = cri.product_id
       WHERE cri.customer_id = ? ORDER BY cri.id`,
      [customer.id],
    ).catch(() => [[]]);
    customer.regular_items = regRows || [];
    customer.regularItems = customer.regular_items;
  }
  const [itemRows] = await conn.query(
    `SELECT sii.*, p.name AS product_name, p.product_code, p.pack_size AS product_pack_size
     FROM sale_invoice_items sii LEFT JOIN products p ON p.id = sii.product_id
     WHERE sii.sale_invoice_id = ? ORDER BY sii.id`,
    [id],
  );
  const items = itemRows.map((it) => ({
    ...it,
    product: it.product_id
      ? { id: it.product_id, name: it.product_name, product_code: it.product_code, pack_size: it.product_pack_size }
      : null,
  }));
  const remaining = Math.max(Number(inv.total || 0) - Number(inv.total_receive || 0), 0);
  return { ...inv, customer, items, remaining, customer_name: customer?.name ?? inv.customer_id };
}

router.post(
  '/:id/make-regular-customer',
  authMiddleware,
  requirePerm('sale-invoice.update', 'customer.update', 'customer.create'),
  async (req, res, next) => {
    const id = Number(req.params.id);
    const body = req.body || {};
    const conn = await pool.getConnection();
    try {
      const [invRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
      if (!invRows.length) return res.status(404).json({ message: 'Sale invoice not found.' });
      const invoice = invRows[0];

      // .NET: items array is required and must be non-empty.
      if (!Array.isArray(body.items) || body.items.length === 0) {
        return validationError(res, { items: ['At least one item is required.'] });
      }
      const itemsEl = body.items;

      // Length-check new-customer fields and per-item dosage notes before
      // the transaction starts (a 422 after beginTransaction would leak it).
      if (body.new_customer && typeof body.new_customer === 'object') {
        if (await checkStringLengths(res, 'customers', { name: body.new_customer.name, phone: body.new_customer.phone, address: body.new_customer.address })) return;
      }
      for (const raw of itemsEl) {
        if (await checkStringLengths(res, 'customer_regular_items', { dosage_notes: raw && raw.dosage_notes })) return;
      }

      await conn.beginTransaction();
      try {
        // ---- Resolve the customer: new_customer first, then
        // body.customer_id, then the invoice's own customer_id. ----
        let customer = null;
        const nc = body.new_customer;
        if (nc && typeof nc === 'object') {
          const newName = String(nc.name || '').trim();
          const newPhone = String(nc.phone || '').trim();
          const newAddr = String(nc.address || '').trim();
          if (newName) {
            const [found] = await conn.query('SELECT * FROM customers WHERE name = ? LIMIT 1', [newName]);
            if (found.length) {
              customer = found[0];
              // .NET fills a blank phone from the new-customer payload.
              if (newPhone && !String(customer.phone || '').trim()) customer.phone = newPhone;
            } else {
              const [ins] = await conn.query(
                'INSERT INTO customers (name, phone, address) VALUES (?, ?, ?)',
                [newName, newPhone || null, newAddr || null],
              );
              const [created] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [ins.insertId]);
              customer = created[0];
            }
          }
        }

        if (!customer) {
          const reqCid = toInt(body.customer_id, 0) || toInt(invoice.customer_id, 0);
          if (reqCid > 0) {
            const [found] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [reqCid]);
            if (found.length) customer = found[0];
          }
        }

        // Walk-in / counter-sale customers cannot hold a refill schedule.
        if (!customer || isWalkInCustomer(customer)) {
          await conn.rollback();
          return res.status(422).json({
            message: 'Please select an existing customer or provide a customer name to register regular refills.',
          });
        }

        const custId = Number(customer.id);
        const cycle = String(body.refill_cycle || customer.refill_cycle || 'monthly');
        const customDays = Math.max(1, toInt(body.refill_custom_days, toInt(customer.refill_custom_days, 30) || 30));
        let nextDate = String(body.next_refill_date || '').trim();
        if (!nextDate) nextDate = defaultNextRefillDate(cycle, customDays);

        // ---- Mark the customer regular + save the refill schedule. ----
        const custUpdates = {
          is_regular: 1,
          refill_cycle: cycle,
          refill_custom_days: cycle === 'custom' ? customDays : null,
          reminder_lead_days: Math.max(0, toInt(body.reminder_lead_days, toInt(customer.reminder_lead_days, 2) ?? 2)),
          next_refill_date: nextDate,
          reminder_language: String(body.reminder_language || customer.reminder_language || 'english'),
          phone: customer.phone || null,
        };
        if (Object.prototype.hasOwnProperty.call(body, 'regular_notes')) {
          custUpdates.regular_notes = body.regular_notes ? String(body.regular_notes) : null;
        }
        await conn.query('UPDATE customers SET ? WHERE id = ?', [custUpdates, custId]);

        // ---- Attach the invoice medicines as regular items. ----
        // customer_regular_items is created by migration (see report); the
        // existence check mirrors .NET's HasTableAsync guard so the endpoint
        // still marks the customer regular if the table is ever absent.
        const [[table]] = await conn.query(
          "SELECT 1 AS ok FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_regular_items' LIMIT 1",
        );
        let itemsCount = 0;
        if (table) {
          const mergeMode = String(body.merge_mode || 'replace');
          if (mergeMode === 'replace') {
            await conn.query('DELETE FROM customer_regular_items WHERE customer_id = ?', [custId]);
          }
          for (const raw of itemsEl) {
            if (!raw || typeof raw !== 'object') continue;
            const pid = toInt(raw.product_id, 0);
            if (pid <= 0) continue;
            const [[prod]] = await conn.query('SELECT pack_size FROM products WHERE id = ? LIMIT 1', [pid]);
            const prodPackSize = Math.max(1, toInt(prod?.pack_size, 1) || 1);
            const packQty = Math.max(0, toNum(raw.pack_quantity, 0));
            const unitQty = Math.max(0, toInt(raw.unit_quantity, 0));

            let finalUnit;
            let finalPack;
            if (unitQty > 0) {
              finalUnit = unitQty;
              finalPack = Math.floor(unitQty / prodPackSize);
            } else if (packQty > 0) {
              finalUnit = Math.max(1, Math.round(packQty * prodPackSize));
              finalPack = Math.floor(packQty);
            } else {
              finalUnit = prodPackSize;
              finalPack = 1;
            }

            const dosageNotes = raw.dosage_notes ? String(raw.dosage_notes).trim() : null;

            if (mergeMode === 'merge') {
              const [existing] = await conn.query(
                'SELECT * FROM customer_regular_items WHERE customer_id = ? AND product_id = ? LIMIT 1',
                [custId, pid],
              );
              if (existing.length) {
                await conn.query(
                  'UPDATE customer_regular_items SET pack_quantity = ?, unit_quantity = ?, dosage_notes = ? WHERE id = ?',
                  [finalPack, finalUnit, dosageNotes || existing[0].dosage_notes, existing[0].id],
                );
                itemsCount++;
                continue;
              }
            }

            await conn.query(
              'INSERT INTO customer_regular_items (customer_id, product_id, pack_quantity, unit_quantity, dosage_notes) VALUES (?, ?, ?, ?, ?)',
              [custId, pid, finalPack, finalUnit, dosageNotes],
            );
            itemsCount++;
          }
        }

        // ---- Link the invoice (and its ledger rows) to the customer. ----
        const updateInvoiceCustomer =
          !Object.prototype.hasOwnProperty.call(body, 'update_invoice_customer') ||
          body.update_invoice_customer === true ||
          body.update_invoice_customer === 'true' ||
          body.update_invoice_customer === 1;
        if (updateInvoiceCustomer && Number(invoice.customer_id) !== custId) {
          await conn.query('UPDATE sale_invoices SET customer_id = ? WHERE id = ?', [custId, id]);
          await conn.query('UPDATE customer_ledgers SET customer_id = ? WHERE sale_invoice_id = ?', [custId, id]);
        }

        await conn.commit();

        const loaded = await loadInvoiceWithCustomer(pool, id);
        const loadedCustomer = loaded?.customer || null;
        const custName = loadedCustomer?.name || 'Customer';
        return res.json({
          message: `Customer '${custName}' set as Regular Customer with ${itemsEl.length} regular medicines.`,
          customer: serialize(loadedCustomer),
          invoice: serialize(loaded),
          next_refill_date: nextDate,
          regular_items_count: itemsCount,
        });
      } catch (e) {
        await conn.rollback();
        throw e;
      }
    } catch (e) {
      next(e);
    } finally {
      conn.release();
    }
  },
);

module.exports = router;

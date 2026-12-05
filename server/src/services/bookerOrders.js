// Order Booker — shared order-request logic (Stage 2).
// Used by the phone endpoints and the desk queue in routes/booker.js.
// Nothing here touches sale_invoices, products.quantity or batches: an order
// request is a request, not a sale. Stock only moves when the desk converts
// an accepted order into a sale invoice through the existing sale-invoice
// create path (routes/saleInvoices.js).
//
// PRICE RULE (Stage 2 decision — discovery F3/F4 were open; this is the rule
// implemented, applied identically in the catalogue, order-submit and
// convert paths):
// - Booker orders are wholesale (sale_type 'wholesale'): shops buy from the
//   distributor, they are not retail walk-ins.
// - The booker price for a product at a shop is, in order:
//   1. customer_whole_sale_prices.pack_price for that (customer, product),
//   2. products.whole_sale_pack_price,
//   3. products.pack_sale_price (fallback when no wholesale price is set).
// - invoiceCalc.js does NOT read customer_whole_sale_prices (verified by
//   grep in discovery), so this module resolves the price and every caller
//   passes the resolved pack_price explicitly (with is_custom_price=1 when
//   rule 1 applied, so saveWholesalePrices keeps it on conversion).
//
// STOCK RULE (discovery §B.4): available units = products.quantity (base
// units, never packs) minus the quantities of EXPIRED batches; unbatched
// stock has no expiry and stays sellable. available_packs =
// FLOOR(available_units / pack_size). An over-stock line is accepted WITH
// needs_stock_confirmation (Q4) — never clamped, never silently reduced.
'use strict';

const crypto = require('crypto');
const { pool } = require('../db');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

const BOOKER_SALE_TYPE = 'wholesale';

// Lifecycle (plan §4): received -> under_review -> accepted / rejected ->
// packing -> invoiced -> dispatched -> delivered. 'cancelled' is the
// booker's own cancel (received/under_review only, Q9).
const ORDER_STATUSES = [
  'received', 'under_review', 'accepted', 'rejected', 'packing',
  'invoiced', 'dispatched', 'delivered', 'cancelled',
];
const EDITABLE_STATUSES = ['received', 'under_review'];
const STAGE_AT_COLUMN = {
  received: 'received_at',
  under_review: 'under_review_at',
  accepted: 'accepted_at',
  rejected: 'rejected_at',
  packing: 'packing_at',
  invoiced: 'invoiced_at',
  dispatched: 'dispatched_at',
  delivered: 'delivered_at',
  cancelled: 'cancelled_at',
};
// Timeline order shown to the phone (server timestamps only).
const TIMELINE_STATUSES = [
  'received', 'under_review', 'accepted', 'packing', 'invoiced',
  'dispatched', 'delivered',
];

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Canonical payload hash for an order submission (SQ5-BUG-01 pattern):
// binds the idempotency key to ONE submission — same key + different lines,
// shop or prices is a 409, not a silent retry.
function orderPayloadHash(customerId, lines, deliveryNote) {
  const canonical = {
    customer_id: Number(customerId || 0),
    delivery_note: String(deliveryNote || ''),
    lines: (lines || [])
      .map((l) => ({
        product_id: Number(l.product_id),
        pack_quantity: r2(Number(l.pack_quantity) || 0),
        unit_quantity: Math.round(Number(l.unit_quantity) || 0),
        pack_price: r2(Number(l.pack_price) || 0),
      }))
      .sort((a, b) => a.product_id - b.product_id),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

// Next server-issued reference (ORD-2026-0001). MAX+1 inside the caller's
// transaction with a taken-skip loop (same pattern as nextSalePostedNumber);
// the UNIQUE key on reference is the backstop and a collision retries the
// whole order transaction (up to 3 attempts, in the route).
async function nextOrderReference(conn) {
  const year = new Date().getFullYear();
  const prefix = `ORD-${year}-`;
  const [[m]] = await conn.query(
    `SELECT COALESCE(MAX(CAST(SUBSTRING(reference, 10) AS UNSIGNED)), 0) AS m
     FROM order_requests WHERE reference LIKE ?`,
    [`${prefix}%`]
  );
  let n = (Number(m?.m) || 0) + 1;
  for (;;) {
    const candidate = prefix + String(n).padStart(4, '0');
    const [dup] = await conn.query(
      'SELECT id FROM order_requests WHERE reference = ? LIMIT 1', [candidate]
    );
    if (!dup.length) return candidate;
    n += 1;
  }
}

// Available stock for a set of products (one query): on-hand base units,
// expired-batch units, and the sellable remainder. CURDATE() is translated
// to date('now') by the SQLite shim, so this runs on both drivers.
async function availableStockForProducts(conn, productIds) {
  const ids = [...new Set((productIds || []).map(Number).filter((n) => n > 0))];
  const out = new Map();
  if (!ids.length) return out;
  const [rows] = await conn.query(
    `SELECT p.id, COALESCE(p.quantity, 0) AS quantity,
            COALESCE(SUM(CASE WHEN b.expiry_date < CURDATE() THEN b.quantity ELSE 0 END), 0) AS expired_qty,
            p.pack_size
     FROM products p
     LEFT JOIN batches b ON b.product_id = p.id
     WHERE p.id IN (${ids.map(() => '?').join(',')})
     GROUP BY p.id`,
    ids
  );
  for (const r of rows) {
    const quantity = Number(r.quantity) || 0;
    const expiredQty = Number(r.expired_qty) || 0;
    const availableUnits = Math.max(0, quantity - expiredQty);
    const packSize = Math.max(1, Number(r.pack_size) || 1);
    out.set(Number(r.id), {
      quantity,
      expired_qty: expiredQty,
      available_units: availableUnits,
      available_packs: Math.floor(availableUnits / packSize),
      pack_size: packSize,
    });
  }
  return out;
}

// The booker price for one product at one shop (see the PRICE RULE above).
// `product` is a products row; returns { pack_price, source, is_custom }.
// source: 'customer' | 'wholesale' | 'retail'. pack_price is null when the
// product has no price at all (5 such products exist in the test DB).
async function resolveBookerPrice(conn, customerId, product) {
  let custom = null;
  if (customerId) {
    const [rows] = await conn.query(
      'SELECT pack_price FROM customer_whole_sale_prices WHERE customer_id = ? AND product_id = ? LIMIT 1',
      [customerId, product.id]
    );
    custom = rows[0] || null;
  }
  if (custom && Number(custom.pack_price) > 0) {
    return { pack_price: r2(Number(custom.pack_price)), source: 'customer', is_custom: true };
  }
  if (product.whole_sale_pack_price !== null && product.whole_sale_pack_price !== undefined
    && Number(product.whole_sale_pack_price) > 0) {
    return { pack_price: r2(Number(product.whole_sale_pack_price)), source: 'wholesale', is_custom: false };
  }
  if (product.pack_sale_price !== null && product.pack_sale_price !== undefined
    && Number(product.pack_sale_price) > 0) {
    return { pack_price: r2(Number(product.pack_sale_price)), source: 'retail', is_custom: false };
  }
  return { pack_price: null, source: null, is_custom: false };
}

// Batch version of resolveBookerPrice (one query for all products).
async function resolveBookerPrices(conn, customerId, products) {
  const out = new Map();
  let customs = new Map();
  if (customerId && products.length) {
    const ids = products.map((p) => Number(p.id));
    const [rows] = await conn.query(
      `SELECT product_id, pack_price FROM customer_whole_sale_prices
       WHERE customer_id = ? AND product_id IN (${ids.map(() => '?').join(',')})`,
      [customerId, ...ids]
    );
    customs = new Map(rows.map((r) => [Number(r.product_id), Number(r.pack_price)]));
  }
  for (const p of products) {
    const custom = customs.get(Number(p.id));
    if (custom !== undefined && custom > 0) {
      out.set(Number(p.id), { pack_price: r2(custom), source: 'customer', is_custom: true });
    } else if (p.whole_sale_pack_price !== null && p.whole_sale_pack_price !== undefined
      && Number(p.whole_sale_pack_price) > 0) {
      out.set(Number(p.id), { pack_price: r2(Number(p.whole_sale_pack_price)), source: 'wholesale', is_custom: false });
    } else if (p.pack_sale_price !== null && p.pack_sale_price !== undefined
      && Number(p.pack_sale_price) > 0) {
      out.set(Number(p.id), { pack_price: r2(Number(p.pack_sale_price)), source: 'retail', is_custom: false });
    } else {
      out.set(Number(p.id), { pack_price: null, source: null, is_custom: false });
    }
  }
  return out;
}

// The trade scheme that would apply to one line at invoice time — same
// matching rules as resolveAutoTradeBonus (invoiceCalc.js): active, inside
// its date window, sale_type 'all' or wholesale, customer NULL-or-equal,
// target product/brand/category, highest priority first. The snapshot is
// informational: the bonus itself is computed at invoice time, never by
// the phone.
async function resolveSchemeId(conn, customerId, product) {
  try {
    const checkDate = todayStr();
    const [schemes] = await conn.query(
      `SELECT id FROM trade_schemes
       WHERE is_active = 1
         AND (start_date IS NULL OR start_date <= ?)
         AND (end_date IS NULL OR end_date >= ?)
         AND (sale_type = 'all' OR sale_type = ?)
         AND (customer_id IS NULL OR customer_id = ?)
         AND (
           (target_type = 'product' AND target_id = ?)
           OR (target_type = 'brand' AND target_id = ?)
           OR (target_type = 'category' AND target_id = ?)
         )
       ORDER BY priority DESC, id ASC
       LIMIT 1`,
      [checkDate, checkDate, BOOKER_SALE_TYPE, customerId || 0,
       product.id, product.brand_id || 0, product.category_id || 0]
    );
    return schemes.length ? Number(schemes[0].id) : null;
  } catch {
    return null;
  }
}

// Validate + price order lines server-side. Returns
// { lines: [...priced...], conflicts: [...], estimated_total, errors }.
// - errors: 422-shape problems (unknown product, bad quantities, no price).
// - conflicts: price moved since the phone synced — the phone's snapshot
//   pack_price differs from the server's current price. A conflict is a
//   409 for the booker to decide, never a silent rewrite.
// - lines carry needs_stock_confirmation (over-stock, Q4) and the scheme
//   snapshot; quantities are pack OR unit only (design Q5).
async function validateAndPriceLines(conn, customerId, rawLines) {
  const errors = {};
  const conflicts = [];
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    return { lines: [], conflicts, estimated_total: 0, errors: { lines: ['At least one order line is required.'] } };
  }
  const productIds = [...new Set(rawLines.map((l) => Number(l?.product_id) || 0).filter(Boolean))];
  const [prodRows] = productIds.length
    ? await conn.query(`SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds)
    : [[]];
  const products = new Map(prodRows.map((p) => [Number(p.id), p]));
  const prices = await resolveBookerPrices(conn, customerId, prodRows);
  const stock = await availableStockForProducts(conn, productIds);

  const lines = [];
  let estimatedTotal = 0;
  for (let idx = 0; idx < rawLines.length; idx++) {
    const raw = rawLines[idx] || {};
    const productId = Number(raw.product_id) || 0;
    const product = products.get(productId);
    if (!product) {
      errors[`lines.${idx}.product_id`] = [`Product #${productId} not found.`];
      continue;
    }
    const packSize = Math.max(1, Number(product.pack_size) || 1);
    const packQty = Math.max(0, Number(raw.pack_quantity) || 0);
    const unitQty = Math.max(0, Math.round(Number(raw.unit_quantity) || 0));
    if (packQty <= 0 && unitQty <= 0) {
      errors[`lines.${idx}.quantity`] = ['Quantity must be at least 1 pack or 1 unit.'];
      continue;
    }
    if (packQty > 0 && unitQty > 0) {
      errors[`lines.${idx}.quantity`] = ['Quantity is pack OR unit only — send one of pack_quantity / unit_quantity.'];
      continue;
    }
    const price = prices.get(productId);
    if (!price || price.pack_price === null) {
      errors[`lines.${idx}.pack_price`] = [`Product '${product.name}' has no sale price set.`];
      continue;
    }
    // Price-conflict check: the phone's snapshot must match the server's
    // current price, or the booker decides (409) — never silently rewrite.
    const sentPrice = (raw.pack_price === undefined || raw.pack_price === null || raw.pack_price === '')
      ? null : Number(raw.pack_price);
    if (sentPrice !== null && Math.abs(r2(sentPrice) - price.pack_price) > 0.005) {
      conflicts.push({
        product_id: productId,
        product_name: product.name,
        pack_price_sent: r2(sentPrice),
        pack_price_current: price.pack_price,
        price_source: price.source,
      });
    }
    const totalUnits = Math.round(packQty * packSize) + unitQty;
    const avail = stock.get(productId);
    const needsStockConfirmation = avail ? totalUnits > avail.available_units : false;
    const schemeId = await resolveSchemeId(conn, customerId, product);
    const unitPrice = r4(price.pack_price / packSize);
    const lineTotal = r2(packQty * price.pack_price + unitQty * unitPrice);
    estimatedTotal = r2(estimatedTotal + lineTotal);
    lines.push({
      product_id: productId,
      product_name: product.name,
      product_code: product.product_code,
      pack_size: packSize,
      pack_quantity: packQty,
      unit_quantity: unitQty,
      total_units: totalUnits,
      pack_price: price.pack_price,
      price_source: price.source,
      is_custom_price: price.is_custom,
      line_total: lineTotal,
      available_units: avail ? avail.available_units : 0,
      available_packs: avail ? avail.available_packs : 0,
      needs_stock_confirmation: needsStockConfirmation,
      trade_scheme_id: schemeId,
    });
  }
  return { lines, conflicts, estimated_total: estimatedTotal, errors };
}

// Load one order with its lines (product names joined). Returns null when
// the order does not exist; the caller enforces booker/desk ownership.
async function loadOrder(conn, orderId) {
  const [rows] = await conn.query('SELECT * FROM order_requests WHERE id = ? LIMIT 1', [orderId]);
  if (!rows.length) return null;
  const order = rows[0];
  const [items] = await conn.query(
    `SELECT i.*, p.name AS product_name, p.product_code
     FROM order_request_items i
     LEFT JOIN products p ON p.id = i.product_id
     WHERE i.order_request_id = ? ORDER BY i.id ASC`,
    [orderId]
  );
  return { order, items };
}

// Serialize an order for the phone / desk: lines, stage timeline (server
// timestamps only), over-stock flag, and the linked invoice when converted.
function serializeOrder(order, items, invoice) {
  const timeline = [];
  for (const status of TIMELINE_STATUSES) {
    const at = order[STAGE_AT_COLUMN[status]];
    if (at) timeline.push({ status, at });
  }
  // Rejected / cancelled are terminal states, not timeline stages.
  if (order.status === 'rejected' && order.rejected_at) {
    timeline.push({ status: 'rejected', at: order.rejected_at });
  }
  if (order.status === 'cancelled' && order.cancelled_at) {
    timeline.push({ status: 'cancelled', at: order.cancelled_at });
  }
  const lines = (items || []).map((it) => ({
    id: it.id,
    product_id: it.product_id,
    product_name: it.product_name || null,
    product_code: it.product_code || null,
    pack_size: it.pack_size,
    pack_quantity: Number(it.pack_quantity),
    unit_quantity: Number(it.unit_quantity),
    pack_price: Number(it.pack_price),
    line_total: r2(Number(it.pack_quantity) * Number(it.pack_price)
      + Number(it.unit_quantity) * (Number(it.pack_size) > 0 ? Number(it.pack_price) / Number(it.pack_size) : 0)),
    needs_stock_confirmation: Number(it.needs_stock_confirmation) === 1,
    trade_scheme_id: it.trade_scheme_id,
  }));
  return {
    id: order.id,
    reference: order.reference,
    booker_user_id: order.booker_user_id,
    customer_id: order.customer_id,
    status: order.status,
    delivery_note: order.delivery_note,
    estimated_total: Number(order.estimated_total),
    idempotency_key: order.idempotency_key,
    sale_invoice_id: order.sale_invoice_id,
    sale_invoice: invoice ? { id: invoice.id, posted_number: invoice.posted_number } : null,
    rejected_reason: order.rejected_reason,
    over_stock: lines.some((l) => l.needs_stock_confirmation),
    lines,
    timeline,
    received_at: order.received_at,
    under_review_at: order.under_review_at,
    accepted_at: order.accepted_at,
    rejected_at: order.rejected_at,
    packing_at: order.packing_at,
    invoiced_at: order.invoiced_at,
    dispatched_at: order.dispatched_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };
}

async function loadSaleInvoiceLink(conn, saleInvoiceId) {
  if (!saleInvoiceId) return null;
  const [rows] = await conn.query(
    'SELECT id, posted_number, status FROM sale_invoices WHERE id = ? LIMIT 1', [saleInvoiceId]
  );
  return rows[0] || null;
}

module.exports = {
  pool,
  r2,
  r4,
  BOOKER_SALE_TYPE,
  ORDER_STATUSES,
  EDITABLE_STATUSES,
  STAGE_AT_COLUMN,
  todayStr,
  orderPayloadHash,
  nextOrderReference,
  availableStockForProducts,
  resolveBookerPrice,
  resolveBookerPrices,
  resolveSchemeId,
  validateAndPriceLines,
  loadOrder,
  serializeOrder,
  loadSaleInvoiceLink,
};

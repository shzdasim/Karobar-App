// Reports routes — mirrors Laravel ReportsController (app/Http/Controllers/ReportsController.php)
// plus ExpenseService::getNetProfitReport and AccountingService::getTaxReport /
// getTrialBalance / getBalanceSheet for the financial reports.
//
// SPEED RULES (the point of this conversion):
// - Date filters are direct ranges on DATE columns: `col >= ? AND col < ?`
//   with the second bound = to-date + 1 day. Columns are NEVER wrapped in a
//   function in SQL, so the existing date/status indexes stay usable.
// - Every list report is paginated (default 25, cap 200) via helpers.paginate;
//   summaries are computed with aggregate SQL over the full filtered set, not
//   by loading all rows.
// - /pdf variants: there is no PDF library in this Node backend, so each /pdf
//   route returns a print-friendly HTML page (Content-Type text/html) with the
//   same data in tables plus print CSS. This is an intentional substitution,
//   not a real PDF.
const express = require('express');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { buildReportPdfBuffer } = require('../services/pdfGenerator');
const { paginate, pageParams, validationError, todayStr } = require('../helpers');
const advanceTax = require('../services/advanceTax');

const router = express.Router();
router.use(authMiddleware);

const NOT_REVERSED = "(status IS NULL OR status != 'reversed')";
const PDF_MAX_ROWS = 2000; // cap for /pdf variants (Laravel near-expiry also caps at 2000)

// ---------- small value helpers ----------
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const isDateStr = (s) => {
  // SQ3-BUG-01: Date.parse rolls calendar-impossible dates over (2026-02-30
  // parses as Mar-02), so the old format-only check accepted them. Verify the
  // parsed components match the input.
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
};
function parseDate(v, fallback) { return isDateStr(v) ? v : fallback; }
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function addMonths(dateStr, months) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}
function monthStartStr() { return `${todayStr().slice(0, 8)}01`; }
function daysBetween(a, b) {
  // Whole days from a to b (b - a). Both are YYYY-MM-DD strings.
  return Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
// Upper bound (exclusive) for a `col >= from AND col < toPlus` range filter.
const toPlus1 = (to) => addDays(to, 1);

// SQ2-BUG-02: invalid from/to/as_of used to fail open to defaults (parseDate
// silently substituted the fallback), so ?from=banana returned 200 with
// fallback-range data. Present-but-invalid date params are now 422, matching
// the HR attendance endpoint. Absent/empty params still fall back as before.
router.use((req, res, next) => {
  for (const key of ['from', 'to', 'as_of']) {
    const v = req.query[key];
    if (v !== undefined && String(v).trim() !== '' && !isDateStr(String(v).trim())) {
      return validationError(res, { [key]: ['Invalid date format (expected YYYY-MM-DD).'] });
    }
  }
  next();
});

// Default range: current month .. today (matches most Laravel methods).
function monthRange(req) {
  return {
    from: parseDate(req.query.from, monthStartStr()),
    to: parseDate(req.query.to, todayStr()),
  };
}
function swapRange(r) {
  if (r.from > r.to) { const t = r.from; r.from = r.to; r.to = t; }
  return r;
}
// Laravel methods that abort 422 when from > to.
function assertRange(res, from, to) {
  if (from > to) {
    validationError(res, { from: ['The from date must be on or before the to date.'] });
    return false;
  }
  return true;
}
const intOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const x = Number(v);
  return Number.isInteger(x) ? x : null;
};

// ---------- optional-table checks (accounting/expense tables do not exist
// in the Node schema yet; reports degrade gracefully instead of crashing) ----------
const tableCache = new Map();
async function tableExists(name) {
  if (tableCache.has(name)) return tableCache.get(name);
  const [[row]] = await pool.query(
    'SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [name]
  );
  const exists = n(row.c) > 0;
  tableCache.set(name, exists);
  return exists;
}

// ---------- COGS expressions (match Laravel exactly) ----------
// Sales: (quantity + bonus) * snapshot, else product avg_price (or unit cost).
const COGS_SALE = `(COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)) * COALESCE(sii.cost_price_snapshot, CASE WHEN p.avg_price IS NULL OR p.avg_price = 0 THEN COALESCE(p.unit_purchase_price, 0) ELSE p.avg_price END)`;
// Returns: returned units * snapshot, else product avg_price (or unit cost).
const COGS_RETURN = `COALESCE(sri.unit_return_quantity, 0) * COALESCE(sri.cost_price_snapshot, CASE WHEN p.avg_price IS NULL OR p.avg_price = 0 THEN COALESCE(p.unit_purchase_price, 0) ELSE p.avg_price END)`;
// Effective per-unit cost of a product row (current-stock valuation).
const EFFECTIVE_COST = `CASE WHEN COALESCE(avg_price, 0) > 0 THEN avg_price WHEN COALESCE(unit_purchase_price, 0) > 0 THEN unit_purchase_price WHEN COALESCE(pack_size, 0) > 0 THEN (pack_purchase_price / pack_size) ELSE 0 END`;

// Per-item cost price in JS (mirrors costOfSaleDetail): snapshot, else
// avg_price, else unit_purchase_price when avg_price is 0/null.
function itemCostPrice(item, product) {
  if (item.cost_price_snapshot !== null && item.cost_price_snapshot !== undefined) return n(item.cost_price_snapshot);
  const avg = product ? n(product.avg_price) : 0;
  if (avg === 0) return product ? n(product.unit_purchase_price) : 0;
  return avg;
}

// ---------- print-friendly HTML (PDF substitution) ----------
function esc(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const money = (v) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtCell = (v) => {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'number') return money(v);
  return esc(v);
};
// tables: [{ title, headers: [..], rows: [[..]], footer: [[..]] | null }]
// meta: ["From: ...", ...] lines shown under the title. note: optional footer note.
function reportHtml({ title, meta = [], tables = [], note = null }) {
  return { __reportOpts: { title, meta, tables, note } };
}
async function sendHtml(res, payload) {
  if (payload && payload.__reportOpts) {
    const pdfBuf = await buildReportPdfBuffer(payload.__reportOpts);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="report.pdf"');
    return res.send(pdfBuf);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(payload);
}
function truncatedNote(total, shown) {
  return total > shown ? `Showing first ${shown} of ${total} rows — refine the filters to see the rest.` : null;
}
// Slice an in-memory array the way a SQL LIMIT/OFFSET would.
function pageSlice(rows, pageOpts) {
  if (!pageOpts) return rows.slice(0, PDF_MAX_ROWS);
  return rows.slice(pageOpts.offset, pageOpts.offset + pageOpts.perPage);
}

// ============================================================================
// COST OF SALE — GET /reports/cost-of-sale
// Per-day rows: gross_sale, item_discount, discount_amount, tax_amount,
// total_sales, sale_return, cost_of_sales (+ cost_is_estimated).
// Params: from, to (default current month), invoice_type=all|credit|debit.
// Laravel swaps from/to when reversed.
// ============================================================================
const channelParam = (req) => {
  const v = String(req.query.sale_type || req.query.channel || '').toLowerCase();
  return ['retail', 'wholesale'].includes(v) ? v : null;
};
async function buildCostOfSale({ from, to, invoiceType, saleType }) {
  const toP = toPlus1(to);
  let typeSql = invoiceType !== 'all' ? ' AND si.invoice_type = ?' : '';
  const typeParams = invoiceType !== 'all' ? [invoiceType] : [];
  if (saleType) { typeSql += ' AND si.sale_type = ?'; typeParams.push(saleType); }

  const [sales] = await pool.query(
    `SELECT si.date AS sale_date,
            COALESCE(SUM(si.gross_amount), 0) AS gross_sale,
            COALESCE(SUM(si.item_discount), 0) AS item_discount,
            COALESCE(SUM(si.discount_amount), 0) AS discount_amount,
            COALESCE(SUM(si.tax_amount), 0) AS tax_amount,
            COALESCE(SUM(si.total), 0) AS total_sales
     FROM sale_invoices si
     WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')${typeSql}
     GROUP BY si.date ORDER BY si.date`,
    [from, toP, ...typeParams]
  );
  // Sale returns (per day). Debit invoices include returns with no linked invoice.
  let retTypeSql = invoiceType === 'all' ? '' : (invoiceType === 'debit'
    ? ' AND (rsi.invoice_type = ? OR sr.sale_invoice_id IS NULL)'
    : ' AND rsi.invoice_type = ?');
  const retParams = invoiceType === 'all' ? [] : [invoiceType];
  if (saleType) { retTypeSql += ' AND rsi.sale_type = ?'; retParams.push(saleType); }
  const [returns] = await pool.query(
    `SELECT sr.date AS sale_date, COALESCE(SUM(sr.total), 0) AS sale_return
     FROM sale_returns sr
     LEFT JOIN sale_invoices rsi ON rsi.id = sr.sale_invoice_id
     WHERE sr.date >= ? AND sr.date < ?${retTypeSql}
     GROUP BY sr.date ORDER BY sr.date`,
    [from, toP, ...retParams]
  );
  const [cogsSales] = await pool.query(
    `SELECT si.date AS sale_date, COALESCE(SUM(${COGS_SALE}), 0) AS cogs_sales,
            COALESCE(SUM(CASE WHEN sii.cost_price_snapshot IS NULL THEN 1 ELSE 0 END), 0) AS estimated_items
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     JOIN products p ON p.id = sii.product_id
     WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')${typeSql}
     GROUP BY si.date ORDER BY si.date`,
    [from, toP, ...typeParams]
  );
  const [cogsReturns] = await pool.query(
    `SELECT sr.date AS sale_date, COALESCE(SUM(${COGS_RETURN}), 0) AS cogs_returns,
            COALESCE(SUM(CASE WHEN sri.cost_price_snapshot IS NULL THEN 1 ELSE 0 END), 0) AS estimated_items
     FROM sale_return_items sri
     JOIN sale_returns sr ON sr.id = sri.sale_return_id
     LEFT JOIN sale_invoices rsi ON rsi.id = sr.sale_invoice_id
     JOIN products p ON p.id = sri.product_id
     WHERE sr.date >= ? AND sr.date < ?${retTypeSql}
     GROUP BY sr.date ORDER BY sr.date`,
    [from, toP, ...retParams]
  );

  const byDay = new Map();
  const get = (d) => {
    if (!byDay.has(d)) {
      byDay.set(d, {
        sale_date: d, cost_is_estimated: false,
        gross_sale: 0, item_discount: 0, discount_amount: 0, tax_amount: 0,
        total_sales: 0, sale_return: 0, cost_of_sales: 0,
      });
    }
    return byDay.get(d);
  };
  for (const s of sales) {
    const r = get(dateOnly(s.sale_date));
    r.gross_sale = r2(s.gross_sale); r.item_discount = r2(s.item_discount);
    r.discount_amount = r2(s.discount_amount); r.tax_amount = r2(s.tax_amount);
    r.total_sales = r2(s.total_sales);
  }
  for (const x of returns) get(dateOnly(x.sale_date)).sale_return = r2(x.sale_return);
  const cogs = new Map();
  for (const x of cogsSales) cogs.set(dateOnly(x.sale_date), { sales: n(x.cogs_sales), est: n(x.estimated_items) });
  for (const x of cogsReturns) {
    const d = dateOnly(x.sale_date);
    const prev = cogs.get(d) || { sales: 0, est: 0 };
    prev.returns = n(x.cogs_returns); prev.est += n(x.estimated_items);
    cogs.set(d, prev);
  }
  for (const [d, c] of cogs) {
    const r = get(d);
    r.cost_of_sales = r2((c.sales || 0) - (c.returns || 0));
    r.cost_is_estimated = c.est > 0;
  }
  const rows = [...byDay.values()].sort((a, b) => (a.sale_date < b.sale_date ? -1 : 1));
  const sum = (k) => r2(rows.reduce((a, r) => a + n(r[k]), 0));
  const netSale = r2(sum('total_sales') - sum('sale_return'));
  const gpAmount = r2(netSale - sum('cost_of_sales'));
  const totals = {
    gross_sale: sum('gross_sale'), item_discount: sum('item_discount'),
    discount_amount: sum('discount_amount'), tax_amount: sum('tax_amount'),
    total_sales: sum('total_sales'), sale_return: sum('sale_return'),
    net_sale: netSale, cost_of_sales: sum('cost_of_sales'), gp_amount: gpAmount,
    gp_pct: netSale > 0 ? r2((gpAmount / netSale) * 100) : 0,
  };
  return { rows, total: rows.length, totals };
}

// ============================================================================
// COST OF SALE DETAIL — GET /reports/cost-of-sale-detail
// Per-invoice rows with per-item cost/profit. Params: invoice_id, customer_id,
// from, to. Laravel orders date desc, id desc and swaps from/to when reversed.
// ============================================================================
function costDetailWhere({ invoiceId, customerId, from, to, saleType }) {
  const conds = [`(si.status IS NULL OR si.status != 'reversed')`];
  const params = [];
  if (invoiceId) { conds.push('si.id = ?'); params.push(invoiceId); }
  if (customerId) { conds.push('si.customer_id = ?'); params.push(customerId); }
  if (saleType) { conds.push('si.sale_type = ?'); params.push(saleType); }
  if (from) { conds.push('si.date >= ?'); params.push(from); }
  if (to) { conds.push('si.date < ?'); params.push(toPlus1(to)); }
  return { conds: conds.join(' AND '), params };
}

async function buildCostOfSaleDetail({ invoiceId, customerId, from, to, saleType }, pageOpts) {
  const { conds, params } = costDetailWhere({ invoiceId, customerId, from, to, saleType });
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [invoices] = await pool.query(
    `SELECT si.*, c.name AS customer_name
     FROM sale_invoices si LEFT JOIN customers c ON c.id = si.customer_id
     WHERE ${conds} ORDER BY si.date DESC, si.id DESC${limitSql}`,
    [...params, ...limitParams]
  );
  const rows = await attachCostDetailItems(invoices);

  // Summary over the FULL filtered set (aggregate SQL, not loaded rows).
  // OPTIMIZATION: one header aggregate (count + sales total) and one item
  // aggregate (item count + COGS) instead of three separate same-filter
  // queries. The item-count merge is exact: sale_invoice_items
  // .sale_invoice_id and .product_id are NOT NULL with FK CASCADE to
  // sale_invoices/products, so every item row joins — the old LEFT JOIN
  // count and this INNER JOIN count are the same number.
  const [[hdrAgg]] = await pool.query(
    `SELECT COUNT(*) AS invoice_count, COALESCE(SUM(si.total), 0) AS total_sales FROM sale_invoices si WHERE ${conds}`,
    params
  );
  const total = n(hdrAgg.invoice_count);
  const [[costAgg]] = await pool.query(
    `SELECT COUNT(sii.id) AS total_items,
            COALESCE(SUM((COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)) * COALESCE(sii.cost_price_snapshot, CASE WHEN p.avg_price IS NULL OR p.avg_price = 0 THEN COALESCE(p.unit_purchase_price, 0) ELSE p.avg_price END)), 0) AS total_cost
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     JOIN products p ON p.id = sii.product_id
     WHERE ${conds}`,
    params
  );
  // Net off sale returns in the same filter scope (same COGS definition as
  // net-profit / cost-of-sale: COGS = COGS_SALE - COGS_RETURN, sales net of
  // returns). Without this the summary overstates cost and profit.
  const retConds = [];
  const retParams = [];
  if (invoiceId) { retConds.push('sr.sale_invoice_id = ?'); retParams.push(invoiceId); }
  if (customerId) { retConds.push('sr.customer_id = ?'); retParams.push(customerId); }
  if (from) { retConds.push('sr.date >= ?'); retParams.push(from); }
  if (to) { retConds.push('sr.date < ?'); retParams.push(toPlus1(to)); }
  const retWhere = retConds.length ? `WHERE ${retConds.join(' AND ')}` : '';
  const [[retSales]] = await pool.query(
    `SELECT COALESCE(SUM(sr.total), 0) AS v FROM sale_returns sr ${retWhere}`,
    retParams
  );
  const [[retCost]] = await pool.query(
    `SELECT COALESCE(SUM(${COGS_RETURN}), 0) AS v
     FROM sale_return_items sri
     JOIN sale_returns sr ON sr.id = sri.sale_return_id
     JOIN products p ON p.id = sri.product_id
     ${retWhere}`,
    retParams
  );
  const totalSales = r2(Math.max(0, n(hdrAgg.total_sales) - n(retSales.v)));
  const totalCost = r2(Math.max(0, n(costAgg.total_cost) - n(retCost.v)));
  const totalProfit = r2(totalSales - totalCost);
  const summary = {
    total_invoices: total,
    total_sales: totalSales,
    total_cost: totalCost,
    total_profit: totalProfit,
    total_items: n(costAgg.total_items),
    profit_margin: totalSales > 0 ? r2((totalProfit / totalSales) * 100) : 0,
  };
  return { rows, total, summary };
}

async function attachCostDetailItems(invoices) {
  if (!invoices.length) return [];
  const ids = invoices.map((i) => i.id);
  const [items] = await pool.query(
    `SELECT sii.*, p.product_code, p.name AS product_name, p.avg_price, p.unit_purchase_price
     FROM sale_invoice_items sii LEFT JOIN products p ON p.id = sii.product_id
     WHERE sii.sale_invoice_id IN (${ids.map(() => '?').join(',')})
     ORDER BY sii.sale_invoice_id, sii.id`,
    ids
  );
  const byInvoice = new Map();
  for (const it of items) {
    if (!byInvoice.has(it.sale_invoice_id)) byInvoice.set(it.sale_invoice_id, []);
    const costPrice = itemCostPrice(it, it);
    const quantity = n(it.quantity);
    const bonus = n(it.bonus);
    const totalCost = (quantity + bonus) * costPrice;
    const totalSale = n(it.sub_total);
    byInvoice.get(it.sale_invoice_id).push({
      id: it.id,
      product_id: it.product_id,
      product_code: it.product_code ?? null,
      product_name: it.product_name ?? null,
      pack_size: n(it.pack_size),
      quantity,
      bonus,
      cost_price: r2(costPrice),
      cost_is_estimated: it.cost_price_snapshot === null || it.cost_price_snapshot === undefined,
      sale_price: r2(it.price),
      item_discount_percentage: r2(it.item_discount_percentage),
      total_cost: r2(totalCost),
      total_sale: r2(totalSale),
      profit: r2(totalSale - totalCost),
      batch_number: it.batch_number ?? null,
      expiry: dateOnly(it.expiry),
    });
  }
  return invoices.map((inv) => {
    const its = byInvoice.get(inv.id) || [];
    const totalCost = r2(its.reduce((a, i) => a + i.total_cost, 0));
    const totalSale = r2(inv.total);
    const profit = r2(totalSale - totalCost);
    return {
      invoice_id: inv.id,
      posted_number: inv.posted_number ?? null,
      date: dateOnly(inv.date),
      customer_name: inv.customer_name ?? 'N/A',
      invoice_type: inv.invoice_type ?? 'debit',
      sale_type: inv.sale_type ?? 'retail',
      gross_amount: r2(inv.gross_amount),
      discount_percentage: r2(inv.discount_percentage),
      discount_amount: r2(inv.discount_amount),
      tax_percentage: r2(inv.tax_percentage),
      tax_amount: r2(inv.tax_amount),
      total: r2(inv.total),
      total_cost: totalCost,
      total_sale: totalSale,
      profit,
      profit_margin: totalSale > 0 ? r2((profit / totalSale) * 100) : 0,
      cost_is_estimated: its.some((i) => i.cost_is_estimated),
      items: its,
    };
  });
}

// ============================================================================
// PURCHASE DETAIL — GET /reports/purchase-detail
// Params: from, to (default current month), supplier_id, product_id.
// Filters by posted_date; excludes reversed. Ordered posted_date, id asc.
// ============================================================================
function purchaseDetailWhere({ from, to, supplierId, productId }) {
  const conds = [`pi.posted_date >= ?`, `pi.posted_date < ?`, `(pi.status IS NULL OR pi.status != 'reversed')`];
  const params = [from, toPlus1(to)];
  if (supplierId) { conds.push('pi.supplier_id = ?'); params.push(supplierId); }
  if (productId) {
    // OPTIMIZATION: IN (subquery) instead of EXISTS — measured ~4x faster on
    // the COUNT path. Exact because purchase_invoice_items.purchase_invoice_id
    // is NOT NULL (an IN list can only differ from EXISTS when it holds NULLs).
    conds.push(`pi.id IN (SELECT purchase_invoice_id FROM purchase_invoice_items WHERE product_id = ?)`);
    params.push(productId);
  }
  return { conds: conds.join(' AND '), params };
}

async function buildPurchaseDetail({ from, to, supplierId, productId }, pageOpts) {
  const { conds, params } = purchaseDetailWhere({ from, to, supplierId, productId });
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [invoices] = await pool.query(
    `SELECT pi.*, s.name AS supplier_name
     FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id
     WHERE ${conds} ORDER BY pi.posted_date ASC, pi.id ASC${limitSql}`,
    [...params, ...limitParams]
  );
  const rows = await attachPurchaseItems(invoices, productId);
  const [[hdrAgg]] = await pool.query(
    `SELECT COUNT(*) AS invoice_count,
            COALESCE(SUM(pi.total_amount), 0) AS total_amount,
            COALESCE(SUM(pi.total_paid), 0) AS total_paid
     FROM purchase_invoices pi WHERE ${conds}`,
    params
  );
  // OPTIMIZATION: the separate COUNT(*) above was the same filter on the
  // same table as hdrAgg — reuse its invoice_count (also true for
  // buildSaleDetail/invAgg).
  const total = n(hdrAgg.invoice_count);
  const [[agg]] = await pool.query(
    `SELECT COUNT(pii.id) AS item_count,
            COALESCE(SUM(pii.sub_total), 0) AS items_value
     FROM purchase_invoices pi
     LEFT JOIN purchase_invoice_items pii ON pii.purchase_invoice_id = pi.id
     WHERE ${conds}`,
    params
  );
  const summary = {
    invoice_count: n(hdrAgg.invoice_count),
    total_amount: r2(hdrAgg.total_amount),
    total_paid: r2(hdrAgg.total_paid),
    item_count: n(agg.item_count),
    items_value: r2(agg.items_value),
  };
  return { rows, total, summary };
}

async function attachPurchaseItems(invoices, productId) {
  if (!invoices.length) return [];
  const ids = invoices.map((i) => i.id);
  const prodFilter = productId ? ' AND pii.product_id = ?' : '';
  const prodParams = productId ? [productId] : [];
  const [items] = await pool.query(
    `SELECT pii.*, p.name AS product_name
     FROM purchase_invoice_items pii LEFT JOIN products p ON p.id = pii.product_id
     WHERE pii.purchase_invoice_id IN (${ids.map(() => '?').join(',')})${prodFilter}
     ORDER BY pii.purchase_invoice_id, pii.id`,
    [...ids, ...prodParams]
  );
  const byInvoice = new Map();
  for (const it of items) {
    if (!byInvoice.has(it.purchase_invoice_id)) byInvoice.set(it.purchase_invoice_id, []);
    byInvoice.get(it.purchase_invoice_id).push({
      id: it.id,
      product_id: it.product_id,
      product_name: it.product_name ?? null,
      batch: it.batch ?? null,
      expiry: dateOnly(it.expiry),
      pack_quantity: n(it.pack_quantity),
      pack_size: n(it.pack_size),
      unit_quantity: n(it.unit_quantity),
      pack_purchase_price: r2(it.pack_purchase_price),
      unit_purchase_price: r2(it.unit_purchase_price),
      pack_sale_price: r2(it.pack_sale_price),
      unit_sale_price: r2(it.unit_sale_price),
      pack_bonus: n(it.pack_bonus),
      unit_bonus: n(it.unit_bonus),
      item_discount_percentage: r2(it.item_discount_percentage),
      margin: r2(it.margin),
      sub_total: r2(it.sub_total),
      quantity: n(it.quantity),
    });
  }
  return invoices.map((inv) => ({
    id: inv.id,
    supplier_id: inv.supplier_id,
    supplier_name: inv.supplier_name ?? null,
    posted_number: inv.posted_number ?? null,
    invoice_number: inv.invoice_number ?? null,
    invoice_date: dateOnly(inv.posted_date),
    tax_percentage: r2(inv.tax_percentage),
    tax_amount: r2(inv.tax_amount),
    discount_percentage: r2(inv.discount_percentage),
    discount_amount: r2(inv.discount_amount),
    total_amount: r2(inv.total_amount ?? inv.total),
    items: byInvoice.get(inv.id) || [],
  }));
}

// ============================================================================
// SALE DETAIL — GET /reports/sale-detail
// Params: from, to (default current month), customer_id, product_id.
// Filters by date; excludes reversed. Ordered date, id asc.
// ============================================================================
function saleDetailWhere({ from, to, customerId, productId, saleType }) {
  const conds = [`si.date >= ?`, `si.date < ?`, `(si.status IS NULL OR si.status != 'reversed')`];
  const params = [from, toPlus1(to)];
  if (customerId) { conds.push('si.customer_id = ?'); params.push(customerId); }
  if (saleType) { conds.push('si.sale_type = ?'); params.push(saleType); }
  if (productId) {
    // OPTIMIZATION: IN (subquery) instead of EXISTS — measured ~4x faster on
    // the COUNT path. Exact because sale_invoice_items.sale_invoice_id is
    // NOT NULL (an IN list can only differ from EXISTS when it holds NULLs).
    conds.push(`si.id IN (SELECT sale_invoice_id FROM sale_invoice_items WHERE product_id = ?)`);
    params.push(productId);
  }
  return { conds: conds.join(' AND '), params };
}

async function buildSaleDetail({ from, to, customerId, productId, saleType }, pageOpts) {
  const { conds, params } = saleDetailWhere({ from, to, customerId, productId, saleType });
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [invoices] = await pool.query(
    `SELECT si.*, c.name AS customer_name, u.name AS user_name
     FROM sale_invoices si
     LEFT JOIN customers c ON c.id = si.customer_id
     LEFT JOIN users u ON u.id = si.user_id
     WHERE ${conds} ORDER BY si.date ASC, si.id ASC${limitSql}`,
    [...params, ...limitParams]
  );
  const rows = await attachSaleItems(invoices, productId);
  const [[invAgg]] = await pool.query(
    `SELECT COUNT(*) AS invoice_count,
            COALESCE(SUM(si.gross_amount), 0) AS gross_amount,
            COALESCE(SUM(si.total), 0) AS total
     FROM sale_invoices si
     WHERE ${conds}`,
    params
  );
  // OPTIMIZATION: the separate COUNT(*) above was the same filter on the
  // same table as invAgg — reuse its invoice_count.
  const total = n(invAgg.invoice_count);
  const [[itemAgg]] = await pool.query(
    `SELECT COUNT(sii.id) AS item_count,
            COALESCE(SUM(sii.sub_total), 0) AS items_value
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     WHERE ${conds}`,
    params
  );
  const summary = {
    invoice_count: n(invAgg.invoice_count),
    gross_amount: r2(invAgg.gross_amount),
    total: r2(invAgg.total),
    item_count: n(itemAgg.item_count),
    items_value: r2(itemAgg.items_value),
  };
  return { rows, total, summary };
}

async function attachSaleItems(invoices, productId) {
  if (!invoices.length) return [];
  const ids = invoices.map((i) => i.id);
  const prodFilter = productId ? ' AND sii.product_id = ?' : '';
  const prodParams = productId ? [productId] : [];
  const [items] = await pool.query(
    `SELECT sii.*, p.name AS product_name
     FROM sale_invoice_items sii LEFT JOIN products p ON p.id = sii.product_id
     WHERE sii.sale_invoice_id IN (${ids.map(() => '?').join(',')})${prodFilter}
     ORDER BY sii.sale_invoice_id, sii.id`,
    [...ids, ...prodParams]
  );
  const byInvoice = new Map();
  for (const it of items) {
    if (!byInvoice.has(it.sale_invoice_id)) byInvoice.set(it.sale_invoice_id, []);
    byInvoice.get(it.sale_invoice_id).push({
      id: it.id,
      product_id: it.product_id,
      product_name: it.product_name ?? null,
      pack_size: n(it.pack_size),
      batch_number: it.batch_number ?? null,
      expiry: dateOnly(it.expiry),
      current_quantity: n(it.current_quantity),
      pack_quantity: n(it.pack_quantity),
      unit_quantity: n(it.unit_quantity),
      quantity: n(it.quantity),
      bonus: n(it.bonus),
      price: r2(it.price),
      item_discount_percentage: r2(it.item_discount_percentage),
      sub_total: r2(it.sub_total),
    });
  }
  return invoices.map((inv) => ({
    id: inv.id,
    posted_number: inv.posted_number ?? null,
    invoice_date: dateOnly(inv.date),
    customer_name: inv.customer_name ?? null,
    user_name: inv.user_name ?? null,
    doctor_name: inv.doctor_name ?? null,
    patient_name: inv.patient_name ?? null,
    sale_type: inv.sale_type ?? 'retail',
    discount_percentage: r2(inv.discount_percentage),
    discount_amount: r2(inv.discount_amount),
    tax_percentage: r2(inv.tax_percentage),
    tax_amount: r2(inv.tax_amount),
    item_discount: r2(inv.item_discount),
    gross_amount: r2(inv.gross_amount),
    total: r2(inv.total),
    items: byInvoice.get(inv.id) || [],
  }));
}

// ============================================================================
// CURRENT STOCK — GET /reports/current-stock
// Products with quantity > 0, ordered by name. Params: category_id, brand_id,
// supplier_id. Summary is aggregate SQL over the full filtered set.
// ============================================================================
function currentStockWhere({ categoryId, brandId, supplierId, search }) {
  const conds = ['p.quantity > 0'];
  const params = [];
  if (categoryId) { conds.push('p.category_id = ?'); params.push(categoryId); }
  if (brandId) { conds.push('p.brand_id = ?'); params.push(brandId); }
  if (supplierId) { conds.push('p.supplier_id = ?'); params.push(supplierId); }
  if (search) {
    const like = `%${search}%`;
    conds.push('(p.name LIKE ? OR p.product_code LIKE ? OR p.barcode LIKE ? OR p.formulation LIKE ?)');
    params.push(like, like, like, like);
  }
  return { conds: conds.join(' AND '), params };
}

function stockRow(p) {
  const quantity = n(p.quantity);
  const packSize = n(p.pack_size ?? 1);
  const packPurchasePrice = r2(p.pack_purchase_price);
  const packSalePrice = r2(p.pack_sale_price);
  const unitPurchasePrice = r2(p.unit_purchase_price);
  const unitSalePrice = r2(p.unit_sale_price);
  const avgPrice = r2(p.avg_price);
  const effectiveCost = avgPrice > 0 ? avgPrice
    : (unitPurchasePrice > 0 ? unitPurchasePrice : (packSize > 0 ? packPurchasePrice / packSize : 0));
  return {
    id: p.id,
    product_code: p.product_code ?? null,
    name: p.name,
    category_name: p.category_name ?? null,
    brand_name: p.brand_name ?? null,
    supplier_name: p.supplier_name ?? null,
    pack_size: packSize,
    quantity,
    pack_purchase_price: packPurchasePrice,
    pack_sale_price: packSalePrice,
    unit_purchase_price: unitPurchasePrice,
    unit_sale_price: unitSalePrice,
    avg_price: avgPrice,
    rack: p.rack ?? null,
    total_purchase_value: r2(quantity * effectiveCost),
    total_sale_value: r2(quantity * unitSalePrice),
  };
}

async function buildCurrentStock({ categoryId, brandId, supplierId, search }, pageOpts) {
  const { conds, params } = currentStockWhere({ categoryId, brandId, supplierId, search });
  const [[cnt]] = await pool.query(`SELECT COUNT(*) AS c FROM products p WHERE ${conds}`, params);
  const total = n(cnt.c);
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [products] = await pool.query(
    `SELECT p.*, c.name AS category_name, b.name AS brand_name, s.name AS supplier_name
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN brands b ON b.id = p.brand_id
     LEFT JOIN suppliers s ON s.id = p.supplier_id
     WHERE ${conds} ORDER BY p.name ASC${limitSql}`,
    [...params, ...limitParams]
  );
  const rows = products.map(stockRow);
  const [[agg]] = await pool.query(
    `SELECT COUNT(*) AS total_items,
            COALESCE(SUM(p.quantity), 0) AS total_quantity,
            COALESCE(SUM(p.quantity * (${EFFECTIVE_COST})), 0) AS total_purchase_value,
            COALESCE(SUM(p.quantity * COALESCE(p.unit_sale_price, 0)), 0) AS total_sale_value
     FROM products p WHERE ${conds}`,
    params
  );
  const purchaseValue = r2(agg.total_purchase_value);
  const saleValue = r2(agg.total_sale_value);
  const summary = {
    total_items: n(agg.total_items),
    total_quantity: n(agg.total_quantity),
    total_purchase_value: purchaseValue,
    total_sale_value: saleValue,
    potential_profit: r2(saleValue - purchaseValue),
  };
  return { rows, total, summary };
}

// ============================================================================
// STOCK ADJUSTMENT — GET /reports/stock-adjustment
// Params: from, to (default current month). Ordered posted_date, id asc.
// ============================================================================
async function buildStockAdjustment({ from, to }, pageOpts) {
  const conds = 'sa.posted_date >= ? AND sa.posted_date < ?';
  const params = [from, toPlus1(to)];
  const [[cnt]] = await pool.query(`SELECT COUNT(*) AS c FROM stock_adjustments sa WHERE ${conds}`, params);
  const total = n(cnt.c);
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [adjs] = await pool.query(
    `SELECT sa.*, u.name AS user_name
     FROM stock_adjustments sa LEFT JOIN users u ON u.id = sa.user_id
     WHERE ${conds} ORDER BY sa.posted_date ASC, sa.id ASC${limitSql}`,
    [...params, ...limitParams]
  );
  const rows = await attachAdjustmentItems(adjs);
  // R13-BUG-06: SUM(sa.total_worth) over the item JOIN counted each header's
  // worth once per item row (~43x inflated). Item-level counts stay on the
  // JOIN; the header worth is summed in a separate unjoined query.
  const [[agg]] = await pool.query(
    `SELECT COUNT(DISTINCT sa.id) AS total_adjustments,
            COUNT(sai.id) AS total_items,
            COALESCE(SUM(CASE WHEN sai.diff_qty > 0 THEN sai.diff_qty ELSE 0 END), 0) AS positive_adjustments,
            COALESCE(SUM(CASE WHEN sai.diff_qty < 0 THEN ABS(sai.diff_qty) ELSE 0 END), 0) AS negative_adjustments
     FROM stock_adjustments sa
     LEFT JOIN stock_adjustment_items sai ON sai.stock_adjustment_id = sa.id
     WHERE ${conds}`,
    params
  );
  const [[worthAgg]] = await pool.query(
    `SELECT COALESCE(SUM(total_worth), 0) AS total_worth_adjusted FROM stock_adjustments sa WHERE ${conds}`,
    params
  );
  const summary = {
    total_adjustments: n(agg.total_adjustments),
    total_items: n(agg.total_items),
    total_worth_adjusted: r2(worthAgg.total_worth_adjusted),
    positive_adjustments: r2(agg.positive_adjustments),
    negative_adjustments: r2(agg.negative_adjustments),
  };
  return { rows, total, summary };
}

async function attachAdjustmentItems(adjs) {
  if (!adjs.length) return [];
  const ids = adjs.map((a) => a.id);
  const [items] = await pool.query(
    `SELECT sai.*, p.name AS product_name, p.product_code
     FROM stock_adjustment_items sai LEFT JOIN products p ON p.id = sai.product_id
     WHERE sai.stock_adjustment_id IN (${ids.map(() => '?').join(',')})
     ORDER BY sai.stock_adjustment_id, sai.id`,
    ids
  );
  const byAdj = new Map();
  for (const it of items) {
    if (!byAdj.has(it.stock_adjustment_id)) byAdj.set(it.stock_adjustment_id, []);
    byAdj.get(it.stock_adjustment_id).push({
      id: it.id,
      product_id: it.product_id,
      product_code: it.product_code ?? null,
      product_name: it.product_name ?? null,
      batch_number: it.batch_number ?? null,
      expiry: dateOnly(it.expiry),
      pack_size: n(it.pack_size),
      previous_qty: n(it.previous_qty),
      actual_qty: n(it.actual_qty),
      diff_qty: n(it.diff_qty),
      unit_purchase_price: r2(it.unit_purchase_price),
      worth_adjusted: r2(it.worth_adjusted),
    });
  }
  return adjs.map((a) => ({
    id: a.id,
    posted_number: a.posted_number ?? null,
    posted_date: dateOnly(a.posted_date),
    note: a.note ?? null,
    total_worth: r2(a.total_worth),
    user_name: a.user_name ?? null,
    items: byAdj.get(a.id) || [],
  }));
}

// ============================================================================
// PRODUCT COMPREHENSIVE — GET /reports/product-comprehensive
// All purchase / purchase-return / sale / sale-return / stock-adjustment
// movements for one product in the range, merged and sorted by date.
// product_id is required (400 without, 404 when not found).
// ============================================================================
async function buildProductComprehensive({ from, to, productId }) {
  const toP = toPlus1(to);
  const [[prod]] = await pool.query(
    `SELECT p.*, c.name AS category_name, b.name AS brand_name
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN brands b ON b.id = p.brand_id
     WHERE p.id = ? LIMIT 1`,
    [productId]
  );
  if (!prod) return { notFound: true };
  const product = {
    id: prod.id,
    product_code: prod.product_code ?? null,
    name: prod.name,
    pack_size: n(prod.pack_size ?? 1),
    current_quantity: n(prod.quantity),
    category_name: prod.category_name ?? null,
    brand_name: prod.brand_name ?? null,
  };
  const tx = (r) => ({
    date: dateOnly(r.date),
    reference_number: r.reference_number ?? null,
    type: r.type,
    type_label: r.type_label,
    counter_party: r.counter_party ?? null,
    batch: r.batch ?? null,
    expiry: dateOnly(r.expiry),
    quantity_in: n(r.quantity_in),
    quantity_out: n(r.quantity_out),
    unit_price: r2(r.unit_price),
    sub_total: r2(r.sub_total),
  });
  const [purchases] = await pool.query(
    `SELECT pi.posted_date AS date, pi.posted_number AS reference_number, 'purchase' AS type,
            'Purchase' AS type_label, s.name AS counter_party, pii.batch, pii.expiry,
            pii.quantity AS quantity_in, 0 AS quantity_out,
            pii.unit_purchase_price AS unit_price, pii.sub_total
     FROM purchase_invoice_items pii
     JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
     JOIN suppliers s ON s.id = pi.supplier_id
     WHERE pii.product_id = ? AND pi.posted_date >= ? AND pi.posted_date < ?
       AND (pi.status IS NULL OR pi.status != 'reversed')
     ORDER BY pi.posted_date ASC`,
    [productId, from, toP]
  );
  const [purchaseReturns] = await pool.query(
    `SELECT pr.date, pr.posted_number AS reference_number, 'purchase_return' AS type,
            'Purchase Return' AS type_label, s.name AS counter_party, pri.batch, pri.expiry,
            0 AS quantity_in, pri.return_unit_quantity AS quantity_out,
            pri.unit_purchase_price AS unit_price, pri.sub_total
     FROM purchase_return_items pri
     JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
     JOIN suppliers s ON s.id = pr.supplier_id
     WHERE pri.product_id = ? AND pr.date >= ? AND pr.date < ?
     ORDER BY pr.date ASC`,
    [productId, from, toP]
  );
  const [sales] = await pool.query(
    `SELECT si.date, si.posted_number AS reference_number, 'sale' AS type,
            'Sale' AS type_label, c.name AS counter_party, sii.batch_number AS batch, sii.expiry,
            0 AS quantity_in, (COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)) AS quantity_out,
            sii.price AS unit_price, sii.sub_total
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     JOIN customers c ON c.id = si.customer_id
     WHERE sii.product_id = ? AND si.date >= ? AND si.date < ?
       AND (si.status IS NULL OR si.status != 'reversed')
     ORDER BY si.date ASC`,
    [productId, from, toP]
  );
  const [saleReturns] = await pool.query(
    `SELECT sr.date, sr.posted_number AS reference_number, 'sale_return' AS type,
            'Sale Return' AS type_label, c.name AS counter_party, sri.batch_number AS batch, sri.expiry,
            sri.unit_return_quantity AS quantity_in, 0 AS quantity_out,
            sri.unit_sale_price AS unit_price, sri.sub_total
     FROM sale_return_items sri
     JOIN sale_returns sr ON sr.id = sri.sale_return_id
     JOIN customers c ON c.id = sr.customer_id
     WHERE sri.product_id = ? AND sr.date >= ? AND sr.date < ?
     ORDER BY sr.date ASC`,
    [productId, from, toP]
  );
  const [adjustments] = await pool.query(
    `SELECT sa.posted_date AS date, sa.posted_number AS reference_number, 'stock_adjustment' AS type,
            'Stock Adjustment' AS type_label, 'Inventory Adjustment' AS counter_party,
            sai.batch_number AS batch, sai.expiry, sai.diff_qty,
            sai.unit_purchase_price AS unit_price, sai.worth_adjusted AS sub_total
     FROM stock_adjustment_items sai
     JOIN stock_adjustments sa ON sa.id = sai.stock_adjustment_id
     WHERE sai.product_id = ? AND sa.posted_date >= ? AND sa.posted_date < ?
     ORDER BY sa.posted_date ASC`,
    [productId, from, toP]
  );
  const all = [
    ...purchases.map(tx),
    ...purchaseReturns.map(tx),
    ...sales.map(tx),
    ...saleReturns.map(tx),
    ...adjustments.map((r) => {
      const diff = n(r.diff_qty);
      return tx({
        ...r,
        quantity_in: diff > 0 ? diff : 0,
        quantity_out: diff < 0 ? Math.abs(diff) : 0,
      });
    }),
  ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const sumBy = (type, k) => r2(all.filter((t) => t.type === type).reduce((a, t) => a + n(t[k]), 0));
  const summary = {
    total_purchases: sumBy('purchase', 'sub_total'),
    total_purchase_returns: sumBy('purchase_return', 'sub_total'),
    net_purchases: r2(sumBy('purchase', 'sub_total') - sumBy('purchase_return', 'sub_total')),
    total_sales: sumBy('sale', 'sub_total'),
    total_sale_returns: sumBy('sale_return', 'sub_total'),
    net_sales: r2(sumBy('sale', 'sub_total') - sumBy('sale_return', 'sub_total')),
    total_quantity_in: all.reduce((a, t) => a + t.quantity_in, 0),
    total_quantity_out: all.reduce((a, t) => a + t.quantity_out, 0),
    current_quantity: product.current_quantity,
  };
  return { product, transactions: all, total: all.length, summary, date_range: { from, to } };
}

// ============================================================================
// NEAR EXPIRY PRODUCT — GET /reports/near-expiry-product
// Batches with expiry in [from, to], quantity > 0. Defaults: today .. +3 months.
// from is clamped to today; from/to are swapped when reversed.
// ============================================================================
function nearExpiryWhere({ from, to, supplierId, brandId, productId }) {
  const conds = ['b.expiry_date IS NOT NULL', 'b.expiry_date >= ?', 'b.expiry_date < ?', 'b.quantity > 0'];
  const params = [from, toPlus1(to)];
  if (supplierId) { conds.push('p.supplier_id = ?'); params.push(supplierId); }
  if (brandId) { conds.push('p.brand_id = ?'); params.push(brandId); }
  if (productId) { conds.push('p.id = ?'); params.push(productId); }
  return { conds: conds.join(' AND '), params };
}

async function buildNearExpiry({ from, to, supplierId, brandId, productId }, pageOpts) {
  const { conds, params } = nearExpiryWhere({ from, to, supplierId, brandId, productId });
  const [[cnt]] = await pool.query(
    `SELECT COUNT(*) AS c, COALESCE(SUM(b.quantity), 0) AS total_quantity
     FROM batches b JOIN products p ON p.id = b.product_id WHERE ${conds}`,
    params
  );
  const total = n(cnt.c);
  const summary = { total_batches: total, total_quantity: n(cnt.total_quantity) };
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [rows] = await pool.query(
    `SELECT b.id AS batch_id, b.batch_number, b.expiry_date, b.quantity,
            p.id AS product_id, p.product_code, p.name AS product_name,
            p.supplier_id, p.brand_id,
            COALESCE(s.name, '') AS supplier_name, COALESCE(br.name, '') AS brand_name
     FROM batches b
     JOIN products p ON p.id = b.product_id
     LEFT JOIN suppliers s ON s.id = p.supplier_id
     LEFT JOIN brands br ON br.id = p.brand_id
     WHERE ${conds} ORDER BY b.expiry_date ASC, p.name ASC${limitSql}`,
    [...params, ...limitParams]
  );
  const mapped = rows.map((r) => ({
    batch_id: r.batch_id,
    batch_number: r.batch_number ?? null,
    expiry_date: dateOnly(r.expiry_date),
    quantity: n(r.quantity),
    product_id: r.product_id,
    product_code: r.product_code ?? null,
    product_name: r.product_name,
    supplier_id: r.supplier_id,
    brand_id: r.brand_id,
    supplier_name: r.supplier_name,
    brand_name: r.brand_name,
  }));
  return { rows: mapped, total, summary, filters: { from, to, supplier_id: supplierId ?? null, brand_id: brandId ?? null, product_id: productId ?? null } };
}

// ============================================================================
// PURCHASE RETURNS — GET /reports/purchase-returns
// Params: from, to (default current month), supplier_id, product_id.
// 422 when from > to.
// ============================================================================
function purchaseReturnsWhere({ from, to, supplierId, productId }) {
  const conds = ['pr.date >= ?', 'pr.date < ?'];
  const params = [from, toPlus1(to)];
  if (supplierId) { conds.push('pr.supplier_id = ?'); params.push(supplierId); }
  if (productId) {
    // OPTIMIZATION: IN (subquery) instead of EXISTS (same proof as
    // saleDetailWhere — purchase_return_items.purchase_return_id is NOT NULL).
    conds.push(`pr.id IN (SELECT purchase_return_id FROM purchase_return_items WHERE product_id = ?)`);
    params.push(productId);
  }
  return { conds: conds.join(' AND '), params };
}

async function buildPurchaseReturns({ from, to, supplierId, productId }, pageOpts) {
  const { conds, params } = purchaseReturnsWhere({ from, to, supplierId, productId });
  const [[cnt]] = await pool.query(`SELECT COUNT(*) AS c FROM purchase_returns pr WHERE ${conds}`, params);
  const total = n(cnt.c);
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [rets] = await pool.query(
    `SELECT pr.*, s.name AS supplier_name, pi.invoice_number AS linked_invoice_number,
            pi.posted_number AS linked_posted_number
     FROM purchase_returns pr
     LEFT JOIN suppliers s ON s.id = pr.supplier_id
     LEFT JOIN purchase_invoices pi ON pi.id = pr.purchase_invoice_id
     WHERE ${conds} ORDER BY pr.date ASC, pr.id ASC${limitSql}`,
    [...params, ...limitParams]
  );
  const rows = await attachPurchaseReturnItems(rets, productId);
  const [[hdrAgg]] = await pool.query(
    `SELECT COUNT(*) AS return_count,
            COALESCE(SUM(pr.total), 0) AS total
     FROM purchase_returns pr WHERE ${conds}`,
    params
  );
  const [[agg]] = await pool.query(
    `SELECT COUNT(pri.id) AS item_count,
            COALESCE(SUM(pri.return_unit_quantity), 0) AS quantity
     FROM purchase_returns pr
     LEFT JOIN purchase_return_items pri ON pri.purchase_return_id = pr.id
     WHERE ${conds}`,
    params
  );
  const summary = {
    return_count: n(hdrAgg.return_count),
    item_count: n(agg.item_count),
    quantity: n(agg.quantity),
    total: r2(hdrAgg.total),
  };
  return { rows, total, summary };
}

async function attachPurchaseReturnItems(rets, productId) {
  if (!rets.length) return [];
  const ids = rets.map((r) => r.id);
  const prodFilter = productId ? ' AND pri.product_id = ?' : '';
  const prodParams = productId ? [productId] : [];
  const [items] = await pool.query(
    `SELECT pri.*, p.name AS product_name, p.product_code
     FROM purchase_return_items pri LEFT JOIN products p ON p.id = pri.product_id
     WHERE pri.purchase_return_id IN (${ids.map(() => '?').join(',')})${prodFilter}
     ORDER BY pri.purchase_return_id, pri.id`,
    [...ids, ...prodParams]
  );
  const byRet = new Map();
  for (const it of items) {
    if (!byRet.has(it.purchase_return_id)) byRet.set(it.purchase_return_id, []);
    byRet.get(it.purchase_return_id).push({
      id: it.id,
      product_name: it.product_name ?? null,
      product_code: it.product_code ?? null,
      batch: it.batch ?? null,
      expiry: dateOnly(it.expiry),
      pack_size: n(it.pack_size),
      return_pack_quantity: n(it.return_pack_quantity),
      return_unit_quantity: n(it.return_unit_quantity),
      quantity: n(it.return_unit_quantity),
      unit_purchase_price: r2(it.unit_purchase_price),
      item_discount_percentage: r2(it.item_discount_percentage),
      sub_total: r2(it.sub_total),
    });
  }
  return rets.map((ret) => ({
    id: ret.id,
    posted_number: ret.posted_number ?? null,
    date: dateOnly(ret.date),
    supplier_name: ret.supplier_name ?? null,
    invoice_number: ret.linked_invoice_number ?? ret.linked_posted_number ?? null,
    remarks: ret.remarks ?? null,
    gross_total: r2(ret.gross_total),
    discount_amount: r2(ret.discount_amount),
    tax_amount: r2(ret.tax_amount),
    total: r2(ret.total),
    items: byRet.get(ret.id) || [],
  }));
}

// ============================================================================
// SALE RETURNS — GET /reports/sale-returns
// Params: from, to (default current month), customer_id, product_id.
// 422 when from > to.
// ============================================================================
function saleReturnsWhere({ from, to, customerId, productId }) {
  const conds = ['sr.date >= ?', 'sr.date < ?'];
  const params = [from, toPlus1(to)];
  if (customerId) { conds.push('sr.customer_id = ?'); params.push(customerId); }
  if (productId) {
    // OPTIMIZATION: IN (subquery) instead of EXISTS (same proof as
    // saleDetailWhere — sale_return_items.sale_return_id is NOT NULL).
    conds.push(`sr.id IN (SELECT sale_return_id FROM sale_return_items WHERE product_id = ?)`);
    params.push(productId);
  }
  return { conds: conds.join(' AND '), params };
}

async function buildSaleReturns({ from, to, customerId, productId }, pageOpts) {
  const { conds, params } = saleReturnsWhere({ from, to, customerId, productId });
  const [[cnt]] = await pool.query(`SELECT COUNT(*) AS c FROM sale_returns sr WHERE ${conds}`, params);
  const total = n(cnt.c);
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [rets] = await pool.query(
    `SELECT sr.*, c.name AS customer_name, u.name AS user_name, si.posted_number AS linked_posted_number
     FROM sale_returns sr
     LEFT JOIN customers c ON c.id = sr.customer_id
     LEFT JOIN users u ON u.id = sr.user_id
     LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id
     WHERE ${conds} ORDER BY sr.date ASC, sr.id ASC${limitSql}`,
    [...params, ...limitParams]
  );
  const rows = await attachSaleReturnItems(rets, productId);
  const [[hdrAgg]] = await pool.query(
    `SELECT COUNT(*) AS return_count,
            COALESCE(SUM(sr.total), 0) AS total
     FROM sale_returns sr WHERE ${conds}`,
    params
  );
  const [[agg]] = await pool.query(
    `SELECT COUNT(sri.id) AS item_count,
            COALESCE(SUM(sri.unit_return_quantity), 0) AS quantity
     FROM sale_returns sr
     LEFT JOIN sale_return_items sri ON sri.sale_return_id = sr.id
     WHERE ${conds}`,
    params
  );
  const summary = {
    return_count: n(hdrAgg.return_count),
    item_count: n(agg.item_count),
    quantity: n(agg.quantity),
    total: r2(hdrAgg.total),
  };
  return { rows, total, summary };
}

async function attachSaleReturnItems(rets, productId) {
  if (!rets.length) return [];
  const ids = rets.map((r) => r.id);
  const prodFilter = productId ? ' AND sri.product_id = ?' : '';
  const prodParams = productId ? [productId] : [];
  const [items] = await pool.query(
    `SELECT sri.*, p.name AS product_name, p.product_code
     FROM sale_return_items sri LEFT JOIN products p ON p.id = sri.product_id
     WHERE sri.sale_return_id IN (${ids.map(() => '?').join(',')})${prodFilter}
     ORDER BY sri.sale_return_id, sri.id`,
    [...ids, ...prodParams]
  );
  const byRet = new Map();
  for (const it of items) {
    if (!byRet.has(it.sale_return_id)) byRet.set(it.sale_return_id, []);
    byRet.get(it.sale_return_id).push({
      id: it.id,
      product_name: it.product_name ?? null,
      product_code: it.product_code ?? null,
      batch: it.batch_number ?? null,
      expiry: dateOnly(it.expiry),
      quantity: n(it.unit_return_quantity),
      sale_price: r2(it.unit_sale_price),
      item_discount_percentage: r2(it.item_discount_percentage),
      sub_total: r2(it.sub_total),
    });
  }
  return rets.map((ret) => ({
    id: ret.id,
    posted_number: ret.posted_number ?? null,
    date: dateOnly(ret.date),
    customer_name: ret.customer_name ?? null,
    user_name: ret.user_name ?? null,
    invoice_number: ret.linked_posted_number ?? null,
    gross_total: r2(ret.gross_total),
    discount_amount: r2(ret.discount_amount),
    tax_amount: r2(ret.tax_amount),
    total: r2(ret.total),
    items: byRet.get(ret.id) || [],
  }));
}

// ============================================================================
// PURCHASE SUMMARY — GET /reports/purchase-summary
// Params: from, to (default current month), supplier_id, product_id.
// 422 when from > to. Excludes reversed purchase invoices.
// ============================================================================
async function buildPurchaseSummary({ from, to, supplierId, productId }, pageOpts) {
  const { conds, params } = purchaseDetailWhere({ from, to, supplierId, productId });
  const [[cnt]] = await pool.query(`SELECT COUNT(*) AS c FROM purchase_invoices pi WHERE ${conds}`, params);
  const total = n(cnt.c);
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [invoices] = await pool.query(
    `SELECT pi.*, s.name AS supplier_name
     FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id
     WHERE ${conds} ORDER BY pi.posted_date ASC, pi.id ASC${limitSql}`,
    [...params, ...limitParams]
  );
  const rows = await attachPurchaseSummaryItems(invoices, productId);
  const [[hdrAgg]] = await pool.query(
    `SELECT COUNT(*) AS invoice_count,
            COALESCE(SUM(pi.total_amount), 0) AS invoice_total,
            COALESCE(SUM(pi.total_paid), 0) AS total_paid
     FROM purchase_invoices pi WHERE ${conds}`,
    params
  );
  const [[agg]] = await pool.query(
    `SELECT COUNT(pii.id) AS item_count,
            COALESCE(SUM(pii.quantity), 0) AS quantity,
            COALESCE(SUM(pii.sub_total), 0) AS items_value
     FROM purchase_invoices pi
     LEFT JOIN purchase_invoice_items pii ON pii.purchase_invoice_id = pi.id
     WHERE ${conds}`,
    params
  );
  const summary = {
    invoice_count: n(hdrAgg.invoice_count),
    item_count: n(agg.item_count),
    quantity: n(agg.quantity),
    items_value: r2(agg.items_value),
    invoice_total: r2(hdrAgg.invoice_total),
    total_paid: r2(hdrAgg.total_paid),
  };
  return { rows, total, summary };
}

async function attachPurchaseSummaryItems(invoices, productId) {
  if (!invoices.length) return [];
  const ids = invoices.map((i) => i.id);
  const prodFilter = productId ? ' AND pii.product_id = ?' : '';
  const prodParams = productId ? [productId] : [];
  const [items] = await pool.query(
    `SELECT pii.*, p.name AS product_name
     FROM purchase_invoice_items pii LEFT JOIN products p ON p.id = pii.product_id
     WHERE pii.purchase_invoice_id IN (${ids.map(() => '?').join(',')})${prodFilter}
     ORDER BY pii.purchase_invoice_id, pii.id`,
    [...ids, ...prodParams]
  );
  const byInvoice = new Map();
  for (const it of items) {
    if (!byInvoice.has(it.purchase_invoice_id)) byInvoice.set(it.purchase_invoice_id, []);
    byInvoice.get(it.purchase_invoice_id).push({
      product_name: it.product_name ?? null,
      quantity: n(it.quantity),
      unit_purchase_price: r2(it.unit_purchase_price),
      sub_total: r2(it.sub_total),
    });
  }
  return invoices.map((inv) => {
    const its = byInvoice.get(inv.id) || [];
    return {
      id: inv.id,
      date: dateOnly(inv.posted_date),
      posted_number: inv.posted_number ?? null,
      invoice_number: inv.invoice_number ?? null,
      supplier_name: inv.supplier_name ?? null,
      item_count: its.length,
      quantity: its.reduce((a, i) => a + i.quantity, 0),
      items_value: r2(its.reduce((a, i) => a + i.sub_total, 0)),
      invoice_total: r2(inv.total_amount),
      total_paid: r2(inv.total_paid),
      items: its,
    };
  });
}

// ============================================================================
// OUTSTANDING AGING — GET /reports/outstanding-aging
// Params: as_of (default today), aging_by=due_date|invoice_date.
// Walks customer/supplier ledgers up to as_of, applies payments FIFO to the
// earliest open invoice obligations, and buckets the remainder by age.
// Parties with no open balance are dropped. Sorted by total desc.
// ============================================================================
function bucketForEntry(entryDate, dueDate, asOf, agingBy) {
  if (agingBy === 'due_date') {
    const target = dueDate || entryDate;
    if (target >= asOf) return 'current';
    const overdueDays = daysBetween(target, asOf);
    if (overdueDays <= 30) return 'days_1_30';
    if (overdueDays <= 60) return 'days_31_60';
    if (overdueDays <= 90) return 'days_61_90';
    return 'over_90';
  }
  const days = daysBetween(entryDate, asOf);
  if (days <= 30) return 'days_0_30';
  if (days <= 60) return 'days_31_60';
  if (days <= 90) return 'days_61_90';
  return 'over_90';
}

function buildPartyAging(entries, party, amountField, paidField, paymentField, asOf, agingBy, hasCreditStatus) {
  const obligations = [];
  let availableCredit = 0;
  // Perf Batch 4 (audit M5): FIFO pointer instead of re-scanning every
  // obligation on every entry (was O(n^2) — 658ms p50 in the audit,
  // blocking the whole server). Obligations are only ever paid down,
  // in creation order, and never re-open, so a monotonic head pointer
  // visits exactly the same obligations in the same order with the
  // same r2 rounding steps as the old full scan; settled obligations
  // the old scan touched with applied=0 are simply skipped. Output is
  // byte-identical (proven by perf-batch4-aging-ledger test vs a copy
  // of the old algorithm).
  let fifoHead = 0;
  const applyCredit = () => {
    while (availableCredit > 0 && fifoHead < obligations.length) {
      const ob = obligations[fifoHead];
      if (ob.outstanding <= 0) { fifoHead++; continue; }
      const applied = Math.min(ob.outstanding, availableCredit);
      ob.payments_applied = r2(ob.payments_applied + applied);
      ob.outstanding = r2(ob.outstanding - applied);
      availableCredit = r2(availableCredit - applied);
      if (ob.outstanding <= 0) fifoHead++;
    }
  };
  for (const e of entries) {
    if (e.entry_type === 'invoice' || e.entry_type === 'manual') {
      const invoiceAmount = Math.max(n(e[amountField]), 0);
      const paidOnInvoice = Math.min(invoiceAmount, Math.max(n(e[paidField]), 0));
      const dueDate = e.due_date ? dateOnly(e.due_date) : dateOnly(e.entry_date);
      obligations.push({
        ledger_id: e.id,
        reference: e.posted_number || e.invoice_number
          || (e.entry_type === 'manual' ? `Manual entry #${e.id}` : `Ledger entry #${e.id}`),
        entry_type: e.entry_type,
        date: dateOnly(e.entry_date),
        due_date: dueDate,
        invoice_amount: r2(invoiceAmount),
        paid_on_invoice: r2(paidOnInvoice),
        payments_applied: 0,
        outstanding: r2(Math.max(invoiceAmount - paidOnInvoice, 0)),
      });
      applyCredit();
    } else if (e.entry_type === 'payment') {
      const amt = n(e[paymentField]);
      if (amt < 0) {
        // Cash given TO the customer (paid direction): an amount owed
        // back, aged like any other obligation.
        const dueDate = e.due_date ? dateOnly(e.due_date) : dateOnly(e.entry_date);
        obligations.push({
          ledger_id: e.id,
          reference: e.posted_number || e.invoice_number || `Ledger entry #${e.id}`,
          entry_type: e.entry_type,
          date: dateOnly(e.entry_date),
          due_date: dueDate,
          invoice_amount: r2(-amt),
          paid_on_invoice: 0,
          payments_applied: 0,
          outstanding: r2(-amt),
        });
      } else {
        availableCredit = r2(availableCredit + amt);
      }
      applyCredit();
    }
  }
  const buckets = { current: 0, days_1_30: 0, days_31_60: 0, days_61_90: 0, over_90: 0, days_0_30: 0 };
  const open = [];
  for (const ob of obligations) {
    if (ob.outstanding <= 0) continue;
    ob.age_days = daysBetween(ob.date, asOf);
    ob.is_overdue = ob.due_date < asOf;
    ob.days_overdue = ob.is_overdue ? daysBetween(ob.due_date, asOf) : 0;
    ob.aging_bucket = bucketForEntry(ob.date, ob.due_date, asOf, agingBy);
    buckets[ob.aging_bucket] = r2(buckets[ob.aging_bucket] + ob.outstanding);
    open.push(ob);
  }
  let totalOverdue;
  if (agingBy === 'due_date') {
    buckets.days_0_30 = r2(buckets.current + buckets.days_1_30);
    totalOverdue = r2(buckets.days_1_30 + buckets.days_31_60 + buckets.days_61_90 + buckets.over_90);
  } else {
    buckets.days_1_30 = buckets.days_0_30;
    totalOverdue = r2(buckets.days_31_60 + buckets.days_61_90 + buckets.over_90);
  }
  const total = r2(open.reduce((a, o) => a + o.outstanding, 0));
  if (total <= 0) return null;
  const creditLimit = party.credit_limit !== null && party.credit_limit !== undefined ? n(party.credit_limit) : null;
  return {
    party_id: party.id,
    party_name: party.name,
    party_phone: party.phone ?? null,
    credit_limit: creditLimit,
    credit_days: party.credit_days ?? 30,
    credit_status: hasCreditStatus ? (party.credit_status ?? 'active') : 'active',
    is_limit_exceeded: creditLimit !== null && creditLimit > 0 && total > creditLimit,
    total_overdue: totalOverdue,
    open_entry_count: open.length,
    current: r2(buckets.current),
    days_1_30: r2(buckets.days_1_30),
    days_31_60: r2(buckets.days_31_60),
    days_61_90: r2(buckets.days_61_90),
    over_90: r2(buckets.over_90),
    days_0_30: r2(buckets.days_0_30),
    total,
    entries: open,
  };
}

// Perf Batch 4 (audit M5): fetch only what the FIFO walk needs.
// The old code selected l.* for EVERY ledger row up to as_of (both
// parties, all history) and re-scanned obligations per entry.
// Now, per side:
//  1. obligations only — invoice/manual rows plus negative payments
//     (cash given to the party, aged as an obligation) — slim columns,
//     index-ordered by (party, entry_date, id);
//  2. one credit-pool SUM per party over positive payments;
//  3. party master rows once (was a JOIN repeating name/phone/limit
//     on every historical row).
// Why the pool is exact: in the old chronological walk, after every
// entry either the credit is exhausted or every obligation is settled,
// and credit never expires — so the final allocation is exactly the
// FIFO allocation of the total positive-payment pool over the
// obligations in creation order, regardless of when each payment
// arrived. All amounts are DECIMAL(15,2), so the r2 rounding steps
// land on the same paisa values. Proven against a verbatim copy of
// the old algorithm + old l.* query in
// server/tests/perf-batch4-aging-ledger.test.mjs (partial payments,
// overpayment/credit, returns via reversed/allocated payments,
// opening/manual balances, paid-direction rows, both sides, both
// aging_by modes). Orphan ledger rows (party deleted) were dropped
// by the old JOIN and are dropped here by the party-map lookup.
async function fetchAgingSide(cfg, asOf, agingBy) {
  const effPaid = `CASE WHEN l.entry_type = 'invoice' AND inv.id IS NOT NULL
                 THEN LEAST(l.invoice_total, GREATEST(COALESCE(inv.${cfg.invoicePaidCol}, 0), 0))
                 ELSE l.${cfg.ledgerPaidCol} END`;
  const effPay = `CASE WHEN l.entry_type = 'payment' AND pay.id IS NOT NULL AND pay.status = 'reversed'
                 THEN 0
                 ${cfg.moneyDirectionPaid ? `WHEN l.entry_type = 'payment' AND l.money_direction = 'paid'
                 THEN -l.${cfg.ledgerPaymentCol}` : ''}
                 WHEN l.entry_type = 'payment' AND pay.id IS NOT NULL
                 THEN GREATEST(0, l.${cfg.ledgerPaymentCol} - COALESCE(pay.allocated_amount, 0))
                 ELSE l.${cfg.ledgerPaymentCol} END`;
  const [[partyRows], [obligations], [pools]] = await Promise.all([
    pool.query(
      `SELECT id, name, phone, credit_limit, credit_days${cfg.hasCreditStatus ? ', credit_status' : ''}
       FROM ${cfg.partyTable}`),
    pool.query(
      `SELECT l.id, l.${cfg.partyKey} AS party_id, l.entry_type, l.entry_date, l.due_date,
              l.posted_number, l.invoice_number, l.invoice_total,
              ${effPaid} AS ${cfg.paidField},
              ${effPay} AS ${cfg.paymentField}
       FROM ${cfg.ledgerTable} l
       LEFT JOIN ${cfg.invoiceTable} inv ON inv.id = l.${cfg.invoiceFk}
       LEFT JOIN payments pay ON pay.id = l.payment_id
       WHERE l.entry_date <= ?
         AND (l.entry_type IN ('invoice', 'manual')
              OR (l.entry_type = 'payment' AND (${effPay}) < 0))
       ORDER BY l.${cfg.partyKey} ASC, l.entry_date ASC, l.id ASC`,
      [asOf]),
    pool.query(
      `SELECT l.${cfg.partyKey} AS party_id,
              SUM(CASE WHEN (${effPay}) >= 0 THEN (${effPay}) ELSE 0 END) AS credit_pool,
              MIN(CAST(REPLACE(l.entry_date, '-', '') AS SIGNED) * 1000000000000 + l.id) AS first_payment_key
       FROM ${cfg.ledgerTable} l
       LEFT JOIN payments pay ON pay.id = l.payment_id
       WHERE l.entry_date <= ? AND l.entry_type = 'payment'
       GROUP BY l.${cfg.partyKey}`,
      [asOf]),
  ]);
  const partyById = new Map(partyRows.map((p) => [Number(p.id), p]));
  const poolByParty = new Map(pools.map((r) => [Number(r.party_id), r2(r.credit_pool)]));
  const firstPaymentKey = new Map(pools.map((r) => [Number(r.party_id), Number(r.first_payment_key)]));
  const entriesByParty = new Map();
  for (const row of obligations) {
    const pid = Number(row.party_id);
    if (!partyById.has(pid)) continue; // orphan row: old JOIN dropped it
    if (!entriesByParty.has(pid)) entriesByParty.set(pid, []);
    entriesByParty.get(pid).push(row);
  }
  const parties = [];
  for (const [pid, entries] of entriesByParty) {
    const poolAmt = poolByParty.get(pid) || 0;
    if (poolAmt > 0) {
      entries.push({ entry_type: 'payment', [cfg.paymentField]: poolAmt });
    }
    const built = buildPartyAging(entries, partyById.get(pid),
      'invoice_total', cfg.paidField, cfg.paymentField, asOf, agingBy, cfg.hasCreditStatus);
    if (built) {
      // Restore the old group order (first entry in global
      // entry_date/id order) so equal-total parties keep their exact
      // old relative order after the stable total-desc sort. The
      // earliest entry is the earlier of the first obligation and
      // the first payment (entry_type is CHECK-limited to
      // invoice/manual/payment).
      const firstOb = entries[0];
      const obKey = Number(String(firstOb.entry_date).slice(0, 10).replace(/-/g, '')) * 1e12 + Number(firstOb.id);
      built._firstKey = Math.min(obKey, firstPaymentKey.get(pid) ?? Infinity);
      parties.push(built);
    }
  }
  parties.sort((a, b) => a._firstKey - b._firstKey);
  for (const p of parties) delete p._firstKey;
  return parties.sort((a, b) => b.total - a.total);
}

async function buildOutstandingAging({ asOf, agingBy }) {
  const [customers, suppliers] = await Promise.all([
    fetchAgingSide({
      ledgerTable: 'customer_ledgers', partyTable: 'customers', partyKey: 'customer_id',
      invoiceTable: 'sale_invoices', invoiceFk: 'sale_invoice_id',
      invoicePaidCol: 'total_receive', ledgerPaidCol: 'total_received',
      ledgerPaymentCol: 'credited_amount', paidField: 'effective_received',
      paymentField: 'effective_credited', hasCreditStatus: true,
      moneyDirectionPaid: true,
    }, asOf, agingBy),
    fetchAgingSide({
      ledgerTable: 'supplier_ledgers', partyTable: 'suppliers', partyKey: 'supplier_id',
      invoiceTable: 'purchase_invoices', invoiceFk: 'purchase_invoice_id',
      invoicePaidCol: 'total_paid', ledgerPaidCol: 'total_paid',
      ledgerPaymentCol: 'debited_amount', paidField: 'effective_paid',
      paymentField: 'effective_debited', hasCreditStatus: false,
      moneyDirectionPaid: false,
    }, asOf, agingBy),
  ]);
  const sumBuckets = (parties) => ({
    current: r2(parties.reduce((a, p) => a + p.current, 0)),
    days_1_30: r2(parties.reduce((a, p) => a + p.days_1_30, 0)),
    days_0_30: r2(parties.reduce((a, p) => a + p.days_0_30, 0)),
    days_31_60: r2(parties.reduce((a, p) => a + p.days_31_60, 0)),
    days_61_90: r2(parties.reduce((a, p) => a + p.days_61_90, 0)),
    over_90: r2(parties.reduce((a, p) => a + p.over_90, 0)),
    total_overdue: r2(parties.reduce((a, p) => a + p.total_overdue, 0)),
    total: r2(parties.reduce((a, p) => a + p.total, 0)),
    party_count: parties.length,
    open_entry_count: parties.reduce((a, p) => a + p.open_entry_count, 0),
  });
  return {
    as_of: asOf,
    aging_by: agingBy,
    customers,
    suppliers,
    summary: { customers: sumBuckets(customers), suppliers: sumBuckets(suppliers) },
  };
}

// ============================================================================
// OVERDUE WORK QUEUE — GET /reports/overdue-work-queue
// Derived from outstanding-aging (due_date). Params: party_type=customers|
// suppliers, as_of, min_overdue, q (name/phone search).
// ============================================================================
async function buildOverdueWorkQueue({ partyType, asOf, minOverdue, search }) {
  const aging = await buildOutstandingAging({ asOf, agingBy: 'due_date' });
  const q = (search || '').toLowerCase();
  const parties = (aging[partyType] || [])
    .filter((p) => p.total_overdue > minOverdue)
    .filter((p) => {
      if (!q) return true;
      return (p.party_name || '').toLowerCase().includes(q)
        || (p.party_phone || '').toLowerCase().includes(q);
    })
    .map((p) => {
      const overdueEntries = (p.entries || [])
        .filter((e) => e.is_overdue && e.outstanding > 0)
        .sort((a, b) => b.days_overdue - a.days_overdue);
      return {
        ...p,
        overdue_entries: overdueEntries,
        max_days_overdue: overdueEntries.length ? Math.max(...overdueEntries.map((e) => e.days_overdue)) : 0,
      };
    })
    .sort((a, b) => b.total_overdue - a.total_overdue);
  return {
    as_of: asOf,
    party_type: partyType,
    total_parties: parties.length,
    total_overdue_sum: r2(parties.reduce((a, p) => a + p.total_overdue, 0)),
    parties,
  };
}

// ============================================================================
// REORDER — GET /reports/reorder
// Products whose on-hand quantity is below one pack (quantity < pack_size).
// supplier_id is REQUIRED (Laravel validates it). Optional brand_id.
// ============================================================================
function reorderWhere({ supplierId, brandId }) {
  const conds = ['p.quantity IS NOT NULL', 'p.pack_size > 0', 'p.quantity < p.pack_size'];
  const params = [];
  if (supplierId) { conds.push('p.supplier_id = ?'); params.push(supplierId); }
  if (brandId) { conds.push('p.brand_id = ?'); params.push(brandId); }
  return { conds: conds.join(' AND '), params };
}

async function buildReorder({ supplierId, brandId }, pageOpts) {
  const { conds, params } = reorderWhere({ supplierId, brandId });
  const [[cnt]] = await pool.query(`SELECT COUNT(*) AS c FROM products p WHERE ${conds}`, params);
  const total = n(cnt.c);
  const limitSql = pageOpts ? ' LIMIT ? OFFSET ?' : ` LIMIT ${PDF_MAX_ROWS}`;
  const limitParams = pageOpts ? [pageOpts.perPage, pageOpts.offset] : [];
  const [products] = await pool.query(
    `SELECT p.*, c.name AS category_name, b.name AS brand_name, s.name AS supplier_name
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN brands b ON b.id = p.brand_id
     LEFT JOIN suppliers s ON s.id = p.supplier_id
     WHERE ${conds}
     ORDER BY (p.quantity / NULLIF(p.pack_size, 0)) ASC, p.name ASC${limitSql}`,
    [...params, ...limitParams]
  );
  const rows = products.map((p) => {
    const quantity = n(p.quantity);
    const packSize = n(p.pack_size);
    const suggested = Math.max(packSize - quantity, 0);
    const unitPrice = r2(p.unit_purchase_price);
    return {
      id: p.id,
      product_code: p.product_code ?? null,
      name: p.name,
      category_name: p.category_name ?? null,
      brand_name: p.brand_name ?? null,
      supplier_name: p.supplier_name ?? null,
      quantity,
      pack_size: packSize,
      suggested_reorder_quantity: suggested,
      unit_purchase_price: unitPrice,
      estimated_reorder_value: r2(suggested * unitPrice),
    };
  });
  const [[agg]] = await pool.query(
    `SELECT COUNT(*) AS product_count,
            COALESCE(SUM(p.quantity), 0) AS total_quantity,
            COALESCE(SUM(GREATEST(p.pack_size - p.quantity, 0)), 0) AS suggested_quantity,
            COALESCE(SUM(GREATEST(p.pack_size - p.quantity, 0) * COALESCE(p.unit_purchase_price, 0)), 0) AS estimated_reorder_value
     FROM products p WHERE ${conds}`,
    params
  );
  const summary = {
    product_count: n(agg.product_count),
    total_quantity: n(agg.total_quantity),
    suggested_quantity: n(agg.suggested_quantity),
    estimated_reorder_value: r2(agg.estimated_reorder_value),
  };
  return { rows, total, summary, threshold: 'On-hand quantity below one pack (product pack size)' };
}

// ============================================================================
// NET PROFIT — GET /reports/net-profit
// Port of ExpenseService::getNetProfitReport. 422 when from > to.
// The expenses / expense_categories tables do not exist in the Node schema
// yet, so expenses report as 0 until they are added (checked per request).
// ============================================================================
async function buildNetProfit(from, to) {
  const toP = toPlus1(to);
  await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
  const [[sales]] = await pool.query(
    `SELECT COUNT(si.id) AS total_invoices,
            COALESCE(SUM(si.gross_amount), 0) AS gross_sales,
            COALESCE(SUM(si.discount_amount), 0) AS total_discounts,
            COALESCE(SUM(si.item_discount), 0) AS item_discounts,
            COALESCE(SUM(si.tax_amount), 0) AS total_taxes,
            COALESCE(SUM(CASE WHEN si.advance_tax_mode = 'charge'
              THEN si.advance_tax_amount ELSE 0 END), 0) AS advance_tax_charged,
            COALESCE(SUM(CASE WHEN si.advance_tax_mode = 'absorb'
              THEN si.advance_tax_amount ELSE 0 END), 0) AS advance_tax_absorbed_gross,
            COALESCE(SUM(si.total), 0) AS net_invoiced_sales
     FROM sale_invoices si
     WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')`,
    [from, toP]
  );
  const [[rets]] = await pool.query(
    `SELECT COUNT(sr.id) AS total_returns, COALESCE(SUM(sr.total), 0) AS total_returns_amount,
            COALESCE(SUM(sr.gross_total - sr.discount_amount), 0) AS returns_goods_amount,
            COALESCE(SUM(sr.advance_tax_amount), 0) AS returns_advance_tax
     FROM sale_returns sr WHERE sr.date >= ? AND sr.date < ?`,
    [from, toP]
  );
  const [[cogsS]] = await pool.query(
    `SELECT COALESCE(SUM(${COGS_SALE}), 0) AS v
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     JOIN products p ON p.id = sii.product_id
     WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')`,
    [from, toP]
  );
  const [[cogsR]] = await pool.query(
    `SELECT COALESCE(SUM(${COGS_RETURN}), 0) AS v
     FROM sale_return_items sri
     JOIN sale_returns sr ON sr.id = sri.sale_return_id
     JOIN products p ON p.id = sri.product_id
     WHERE sr.date >= ? AND sr.date < ?`,
    [from, toP]
  );
  const grossSales = r2(sales.gross_sales);
  const totalSales = r2(sales.net_invoiced_sales);
  const totalReturns = r2(rets.total_returns_amount);
  // Profit tax-exclusion fix (2026-12-14): net sales is GOODS only —
  // GST and advance tax u/s 236H are never revenue (GST is output tax,
  // charged 236H is money held for FBR). Absorbed 236H is a real cost
  // of the sale and comes off gross profit. Advance-tax figures come
  // from the ledger so return reductions net off exactly.
  const goodsSales = r2(grossSales - n(sales.item_discounts) - n(sales.total_discounts));
  const goodsReturns = r2(rets.returns_goods_amount);
  const netSales = r2(Math.max(0, goodsSales - goodsReturns));
  const cogs = r2(Math.max(0, n(cogsS.v) - n(cogsR.v)));
  let advanceCollected = 0;
  let advanceAbsorbed = 0;
  let advancePaid = 0;
  if (await tableExists('advance_tax_entries')) {
    const [[adv]] = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'collected' AND mode = 'charge'
           THEN amount ELSE 0 END), 0) AS collected,
         COALESCE(SUM(CASE WHEN direction = 'collected' AND mode = 'absorb'
           THEN amount ELSE 0 END), 0) AS absorbed,
         COALESCE(SUM(CASE WHEN direction = 'paid' THEN amount ELSE 0 END), 0) AS paid
       FROM advance_tax_entries WHERE entry_date >= ? AND entry_date < ?`,
      [from, toP]);
    advanceCollected = r2(adv.collected);
    advanceAbsorbed = r2(adv.absorbed);
    advancePaid = r2(adv.paid);
  }
  const grossProfit = r2(netSales - cogs - advanceAbsorbed);
  const grossMarginPct = netSales > 0 ? r2((grossProfit / netSales) * 100) : 0;

  let totalExpenses = 0;
  let byCategory = [];
  if (await tableExists('expenses') && await tableExists('expense_categories')) {
    const [[ex]] = await pool.query(
      `SELECT COALESCE(SUM(e.amount), 0) AS v
       FROM expenses e JOIN expense_categories ec ON ec.id = e.expense_category_id
       WHERE e.date >= ? AND e.date < ? AND e.deleted_at IS NULL`,
      [from, toP]
    );
    totalExpenses = r2(ex.v);
    const [cats] = await pool.query(
      `SELECT ec.id AS category_id, ec.name AS category_name, ec.code AS category_code,
              COUNT(e.id) AS count, COALESCE(SUM(e.amount), 0) AS total_amount
       FROM expenses e JOIN expense_categories ec ON ec.id = e.expense_category_id
       WHERE e.date >= ? AND e.date < ? AND e.deleted_at IS NULL
       GROUP BY ec.id, ec.name, ec.code ORDER BY total_amount DESC`,
      [from, toP]
    );
    byCategory = cats.map((c) => {
      const amt = r2(c.total_amount);
      return {
        category_id: c.category_id,
        category_name: c.category_name,
        category_code: c.category_code,
        count: n(c.count),
        total_amount: amt,
        percentage: totalExpenses > 0 ? r2((amt / totalExpenses) * 100) : 0,
      };
    });
  }

  const netProfit = r2(grossProfit - totalExpenses);
  const netMarginPct = netSales > 0 ? r2((netProfit / netSales) * 100) : 0;
  return {
    date_range: { from, to },
    kpis: {
      gross_sales: grossSales,
      total_discounts: r2(sales.total_discounts),
      total_taxes: r2(sales.total_taxes),
      invoiced_sales: totalSales,
      returns_amount: totalReturns,
      advance_tax_collected: advanceCollected,
      advance_tax_absorbed: advanceAbsorbed,
      advance_tax_paid: advancePaid,
      net_sales: netSales,
      cost_of_goods_sold: cogs,
      gross_profit: grossProfit,
      gross_margin_pct: grossMarginPct,
      total_expenses: totalExpenses,
      net_profit: netProfit,
      net_margin_pct: netMarginPct,
      is_profitable: netProfit >= 0,
    },
    expenses_by_category: byCategory,
  };
}

// ============================================================================
// TAX RETURN — GET /reports/tax-return
// Port of AccountingService::getTaxReport. Params: from, to (swapped when
// reversed), tax_scope=all|taxable_only. Output register (sales + sale
// returns) and input register (purchases + purchase returns), party annexures,
// rate-tier breakdown, and net tax payable after challans paid via journals.
// journal_entry_lines / tax_rates tables do not exist in the Node schema yet,
// so challans report as 0 and tax_rates as [] until they are added.
// ============================================================================
async function buildTaxReturn(from, to, taxScope) {
  const toP = toPlus1(to);
  const [sales] = await pool.query(
    `SELECT si.id, si.posted_number, si.date, si.sale_type, si.invoice_type,
            si.gross_amount, si.discount_amount, si.tax_percentage, si.tax_amount,
            si.total, si.customer_id,
            COALESCE(c.name, 'Walk-in Customer') AS party_name,
            COALESCE(c.tax_number, '') AS party_tax_number,
            COALESCE(c.tax_status, 'unregistered') AS party_tax_status
     FROM sale_invoices si LEFT JOIN customers c ON c.id = si.customer_id
     WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')
     ORDER BY si.date ASC, si.id ASC`,
    [from, toP]
  );
  const [saleReturns] = await pool.query(
    `SELECT sr.id, sr.posted_number, sr.date, sr.gross_total, sr.discount_amount,
            sr.tax_percentage, sr.tax_amount, sr.total, sr.customer_id,
            COALESCE(c.name, 'Walk-in Customer') AS party_name,
            COALESCE(c.tax_number, '') AS party_tax_number,
            COALESCE(c.tax_status, 'unregistered') AS party_tax_status
     FROM sale_returns sr LEFT JOIN customers c ON c.id = sr.customer_id
     WHERE sr.date >= ? AND sr.date < ?
     ORDER BY sr.date ASC, sr.id ASC`,
    [from, toP]
  );
  const [purchases] = await pool.query(
    `SELECT pi.id, pi.posted_number, pi.invoice_number, pi.posted_date, pi.invoice_amount,
            pi.discount_amount, pi.tax_percentage, pi.tax_amount, pi.total_amount, pi.supplier_id,
            COALESCE(s.name, 'Supplier') AS party_name,
            COALESCE(s.tax_number, '') AS party_tax_number,
            COALESCE(s.tax_status, 'registered') AS party_tax_status
     FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id
     WHERE pi.posted_date >= ? AND pi.posted_date < ? AND (pi.status IS NULL OR pi.status != 'reversed')
     ORDER BY pi.posted_date ASC, pi.id ASC`,
    [from, toP]
  );
  const [purchaseReturns] = await pool.query(
    `SELECT pr.id, pr.posted_number, pr.date, pr.gross_total, pr.discount_amount,
            pr.tax_percentage, pr.tax_amount, pr.total, pr.supplier_id,
            COALESCE(s.name, 'Supplier') AS party_name,
            COALESCE(s.tax_number, '') AS party_tax_number,
            COALESCE(s.tax_status, 'registered') AS party_tax_status
     FROM purchase_returns pr LEFT JOIN suppliers s ON s.id = pr.supplier_id
     WHERE pr.date >= ? AND pr.date < ?
     ORDER BY pr.date ASC, pr.id ASC`,
    [from, toP]
  );

  const outputRegister = [];
  let taxableSalesBase = 0, exemptSalesBase = 0, outputTaxCollected = 0;
  let taxableSalesCount = 0, exemptSalesCount = 0;
  for (const s of sales) {
    const taxAmt = r2(s.tax_amount), taxPct = r2(s.tax_percentage), total = r2(s.total);
    const taxableValue = r2(Math.max(0, total - taxAmt));
    if (taxAmt > 0 || taxPct > 0) {
      taxableSalesBase = r2(taxableSalesBase + taxableValue);
      outputTaxCollected = r2(outputTaxCollected + taxAmt);
      taxableSalesCount++;
    } else {
      exemptSalesBase = r2(exemptSalesBase + taxableValue);
      exemptSalesCount++;
    }
    if (taxScope === 'taxable_only' && taxAmt <= 0 && taxPct <= 0) continue;
    outputRegister.push({
      id: `SI-${s.id}`, doc_type: 'sale_invoice', doc_type_label: 'Sale Invoice',
      posted_number: s.posted_number ?? null, date: dateOnly(s.date),
      sale_type: s.sale_type || 'retail', party_id: s.customer_id, party_name: s.party_name,
      party_tax_number: s.party_tax_number || '—',
      party_tax_status: s.party_tax_status || 'unregistered',
      taxable_amount: taxableValue, tax_percentage: taxPct, tax_amount: taxAmt, invoice_total: total,
    });
  }
  let saleReturnsBase = 0, saleReturnsTaxReversed = 0;
  for (const sr of saleReturns) {
    const taxAmt = r2(sr.tax_amount), taxPct = r2(sr.tax_percentage), total = r2(sr.total);
    const baseVal = r2(Math.max(0, total - taxAmt));
    saleReturnsBase = r2(saleReturnsBase + baseVal);
    saleReturnsTaxReversed = r2(saleReturnsTaxReversed + taxAmt);
    if (taxScope === 'taxable_only' && taxAmt <= 0 && taxPct <= 0) continue;
    outputRegister.push({
      id: `SR-${sr.id}`, doc_type: 'sale_return', doc_type_label: 'Sale Return (Credit Note)',
      posted_number: sr.posted_number ?? null, date: dateOnly(sr.date),
      sale_type: 'return', party_id: sr.customer_id, party_name: sr.party_name,
      party_tax_number: sr.party_tax_number || '—',
      party_tax_status: sr.party_tax_status || 'unregistered',
      taxable_amount: -baseVal, tax_percentage: taxPct, tax_amount: -taxAmt, invoice_total: -total,
    });
  }

  const inputRegister = [];
  let taxablePurchasesBase = 0, exemptPurchasesBase = 0, inputTaxPaid = 0;
  let taxablePurchasesCount = 0, exemptPurchasesCount = 0;
  for (const p of purchases) {
    const taxAmt = r2(p.tax_amount), taxPct = r2(p.tax_percentage), total = r2(p.total_amount);
    const taxableValue = r2(Math.max(0, total - taxAmt));
    if (taxAmt > 0 || taxPct > 0) {
      taxablePurchasesBase = r2(taxablePurchasesBase + taxableValue);
      inputTaxPaid = r2(inputTaxPaid + taxAmt);
      taxablePurchasesCount++;
    } else {
      exemptPurchasesBase = r2(exemptPurchasesBase + taxableValue);
      exemptPurchasesCount++;
    }
    if (taxScope === 'taxable_only' && taxAmt <= 0 && taxPct <= 0) continue;
    inputRegister.push({
      id: `PI-${p.id}`, doc_type: 'purchase_invoice', doc_type_label: 'Purchase Invoice',
      posted_number: p.posted_number ?? null, supplier_inv_no: p.invoice_number || '—',
      date: dateOnly(p.posted_date), party_id: p.supplier_id, party_name: p.party_name,
      party_tax_number: p.party_tax_number || '—',
      party_tax_status: p.party_tax_status || 'registered',
      taxable_amount: taxableValue, tax_percentage: taxPct, tax_amount: taxAmt, invoice_total: total,
    });
  }
  let purchaseReturnsBase = 0, purchaseReturnsTaxReversed = 0;
  for (const pr of purchaseReturns) {
    const taxAmt = r2(pr.tax_amount), taxPct = r2(pr.tax_percentage), total = r2(pr.total);
    const baseVal = r2(Math.max(0, total - taxAmt));
    purchaseReturnsBase = r2(purchaseReturnsBase + baseVal);
    purchaseReturnsTaxReversed = r2(purchaseReturnsTaxReversed + taxAmt);
    if (taxScope === 'taxable_only' && taxAmt <= 0 && taxPct <= 0) continue;
    inputRegister.push({
      id: `PR-${pr.id}`, doc_type: 'purchase_return', doc_type_label: 'Purchase Return (Debit Note)',
      posted_number: pr.posted_number ?? null, supplier_inv_no: '—',
      date: dateOnly(pr.date), party_id: pr.supplier_id, party_name: pr.party_name,
      party_tax_number: pr.party_tax_number || '—',
      party_tax_status: pr.party_tax_status || 'registered',
      taxable_amount: -baseVal, tax_percentage: taxPct, tax_amount: -taxAmt, invoice_total: -total,
    });
  }

  const annexure = (register) => {
    const map = new Map();
    for (const row of register) {
      const key = `${row.party_id || 0}:${row.party_name}`;
      if (!map.has(key)) {
        map.set(key, {
          party_id: row.party_id, party_name: row.party_name,
          party_tax_number: row.party_tax_number, party_tax_status: row.party_tax_status,
          doc_count: 0, taxable_amount: 0, tax_amount: 0, invoice_total: 0,
        });
      }
      const a = map.get(key);
      a.doc_count++;
      a.taxable_amount = r2(a.taxable_amount + row.taxable_amount);
      a.tax_amount = r2(a.tax_amount + row.tax_amount);
      a.invoice_total = r2(a.invoice_total + row.invoice_total);
    }
    return [...map.values()];
  };
  const rateTiersMap = new Map();
  const tier = (rate) => {
    const key = n(rate).toFixed(2);
    if (!rateTiersMap.has(key)) {
      rateTiersMap.set(key, {
        rate: n(rate), sales_docs: 0, sales_base: 0, output_tax: 0,
        purchase_docs: 0, purchase_base: 0, input_tax: 0,
      });
    }
    return rateTiersMap.get(key);
  };
  for (const row of outputRegister) {
    const t = tier(row.tax_percentage);
    t.sales_docs++;
    t.sales_base = r2(t.sales_base + row.taxable_amount);
    t.output_tax = r2(t.output_tax + row.tax_amount);
  }
  for (const row of inputRegister) {
    const t = tier(row.tax_percentage);
    t.purchase_docs++;
    t.purchase_base = r2(t.purchase_base + row.taxable_amount);
    t.input_tax = r2(t.input_tax + row.tax_amount);
  }
  const rateBreakdown = [...rateTiersMap.values()].sort((a, b) => a.rate - b.rate);

  let taxPaymentsMade = 0;
  if (await tableExists('journal_entry_lines') && await tableExists('journal_entries') && await tableExists('chart_of_accounts')) {
    const [[challan]] = await pool.query(
      `SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS v
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jel.chart_of_account_id
       WHERE je.status = 'posted' AND je.entry_date >= ? AND je.entry_date < ?
         AND coa.system_key IN ('output_tax_payable', 'withholding_tax_payable')`,
      [from, toP]
    );
    taxPaymentsMade = r2(challan.v);
  }
  let taxRates = [];
  if (await tableExists('tax_rates')) {
    const [rates] = await pool.query(
      `SELECT * FROM tax_rates WHERE is_active = 1 ORDER BY is_default DESC, rate DESC, name ASC`);
    taxRates = rates;
  }

  const netOutputTax = r2(outputTaxCollected - saleReturnsTaxReversed);
  const netInputTax = r2(inputTaxPaid - purchaseReturnsTaxReversed);
  const netTaxBeforeChallan = r2(netOutputTax - netInputTax);
  const netTaxPayable = r2(netTaxBeforeChallan - taxPaymentsMade);
  return {
    period: { from, to },
    summary: {
      taxable_sales_count: taxableSalesCount,
      exempt_sales_count: exemptSalesCount,
      taxable_sales_base: taxableSalesBase,
      exempt_sales_base: exemptSalesBase,
      output_tax_collected: outputTaxCollected,
      sale_returns_base: saleReturnsBase,
      sale_returns_tax_reversed: saleReturnsTaxReversed,
      net_output_tax: netOutputTax,
      taxable_purchases_count: taxablePurchasesCount,
      exempt_purchases_count: exemptPurchasesCount,
      taxable_purchases_base: taxablePurchasesBase,
      exempt_purchases_base: exemptPurchasesBase,
      input_tax_paid: inputTaxPaid,
      purchase_returns_base: purchaseReturnsBase,
      purchase_returns_tax_reversed: purchaseReturnsTaxReversed,
      net_input_tax: netInputTax,
      tax_challans_paid: taxPaymentsMade,
      net_tax_before_challan: netTaxBeforeChallan,
      net_tax_payable: netTaxPayable,
      status: netTaxPayable > 0 ? 'payable' : (netTaxPayable < 0 ? 'refundable_credit' : 'settled'),
    },
    output_register: outputRegister,
    input_register: inputRegister,
    customer_annexure: annexure(outputRegister),
    supplier_annexure: annexure(inputRegister),
    rate_breakdown: rateBreakdown,
    tax_rates: taxRates,
  };
}

// ============================================================================
// FINANCIAL STATEMENTS — GET /reports/financial-statements/pdf (pdf-only)
// Port of AccountingService::getTrialBalance + getBalanceSheet.
// The chart_of_accounts / journal_entries / accounts tables do not exist in
// the Node schema yet, so the trial balance is empty and the response carries
// a note plus the operational metrics that CAN be computed from existing
// tables (receivables, payables, inventory valuation, period sales/COGS).
// The full logic is implemented and activates automatically once those
// tables exist.
// ============================================================================
async function totalReceivablesBalance() {
  // Port of CustomerLedger::getTotalReceivablesBalance (walk-in customers excluded).
  const [walkIn] = await pool.query(
    `SELECT id FROM customers WHERE UPPER(name) LIKE '%WALK-IN%' OR UPPER(name) LIKE '%WALK IN%' OR UPPER(name) LIKE '%WALK_IN%' OR UPPER(name) LIKE '%WALKIN%'`);
  const walkInIds = walkIn.map((r) => r.id);
  const notIn = walkInIds.length ? ` AND cl.customer_id NOT IN (${walkInIds.map(() => '?').join(',')})` : '';
  // R13-BUG-01: same double-count as totalReceivables in accounting.js —
  // stored total_received already includes allocated receipts, so payment
  // rows must credit only their unapplied part. See accounting.js.
  const [invRows] = await pool.query(
    `SELECT cl.customer_id,
            COALESCE(SUM(cl.invoice_total), 0) AS total_inv,
            COALESCE(SUM(CASE WHEN si.id IS NOT NULL THEN LEAST(COALESCE(cl.invoice_total, 0), GREATEST(COALESCE(si.total_receive, 0), 0)) WHEN COALESCE(cl.total_received, 0) < COALESCE(cl.invoice_total, 0) THEN COALESCE(cl.total_received, 0) ELSE COALESCE(cl.invoice_total, 0) END), 0) AS received_on_inv
     FROM customer_ledgers cl
     LEFT JOIN sale_invoices si ON si.id = cl.sale_invoice_id
     WHERE cl.customer_id IS NOT NULL AND cl.entry_type IN ('invoice', 'manual')
       AND (cl.sale_invoice_id IS NULL OR si.status IS NULL OR si.status != 'reversed')${notIn}
     GROUP BY cl.customer_id`,
    walkInIds
  );
  const [payRows] = await pool.query(
    `SELECT cl.customer_id, COALESCE(SUM(CASE WHEN cl.money_direction = 'paid' THEN -GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) ELSE GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) END), 0) AS total_credited
     FROM customer_ledgers cl
     LEFT JOIN payments pay ON pay.id = cl.payment_id
     WHERE cl.customer_id IS NOT NULL AND cl.entry_type = 'payment'
       AND (pay.status IS NULL OR pay.status != 'reversed')${walkInIds.length ? ` AND cl.customer_id NOT IN (${walkInIds.map(() => '?').join(',')})` : ''}
     GROUP BY cl.customer_id`,
    walkInIds
  );
  const payMap = new Map(payRows.map((r) => [r.customer_id, n(r.total_credited)]));
  const invByCustomer = new Map(invRows.map((inv) => [inv.customer_id, inv]));
  let total = 0;
  for (const customerId of new Set([...invByCustomer.keys(), ...payMap.keys()])) {
    const inv = invByCustomer.get(customerId);
    const net = ((inv ? n(inv.total_inv) - n(inv.received_on_inv) : 0)) - (payMap.get(customerId) || 0);
    if (net > 0) total = r2(total + net);
  }
  return r2(total);
}

async function bulkSupplierNetBalances(supplierIds) {
  // Port of SupplierLedger::getBulkSupplierNetBalances.
  const ids = [...new Set(supplierIds.map(Number).filter((x) => x > 0))];
  if (!ids.length) return {};
  const inList = ids.map(() => '?').join(',');
  const [ledgerRows] = await pool.query(
    `SELECT sl.*, pi.invoice_number AS pi_invoice_number, pi.posted_number AS pi_posted_number,
            pi.total_amount AS pi_total_amount, pi.total_paid AS pi_total_paid, pi.status AS pi_status
     FROM supplier_ledgers sl
     LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
     WHERE sl.supplier_id IN (${inList})`,
    ids
  );
  const linkedInvIds = [...new Set(ledgerRows.map((r) => r.purchase_invoice_id).filter(Boolean))];
  const [unlinked] = await pool.query(
    `SELECT id, supplier_id, total_amount, total_paid FROM purchase_invoices
     WHERE supplier_id IN (${inList}) AND invoice_type = 'credit'
       AND (status IS NULL OR status != 'reversed')`,
    ids
  );
  const allInvIds = [...new Set([...linkedInvIds, ...unlinked.map((u) => u.id)])];
  let allocated = {};
  if (allInvIds.length && await tableExists('payment_allocations') && await tableExists('payments')) {
    const [rows] = await pool.query(
      `SELECT pa.invoice_id, COALESCE(SUM(pa.amount), 0) AS total_allocated
       FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id
       WHERE pa.invoice_type = 'purchase_invoice' AND pa.invoice_id IN (${allInvIds.map(() => '?').join(',')})
         AND p.status = 'posted' GROUP BY pa.invoice_id`,
      allInvIds
    );
    allocated = Object.fromEntries(rows.map((r) => [r.invoice_id, n(r.total_allocated)]));
  }
  const result = {};
  for (const sid of ids) {
    let totalInvoiced = 0, paidOnInvoice = 0, paymentsDebited = 0;
    for (const row of ledgerRows.filter((r) => r.supplier_id === sid)) {
      if (row.entry_type === 'invoice' && row.purchase_invoice_id) {
        if (row.pi_status === 'reversed') continue;
        const invTotal = n(row.pi_total_amount ?? row.invoice_total);
        const rawPaid = n(row.pi_total_paid ?? row.total_paid);
        paidOnInvoice += Math.max(0, Math.min(rawPaid - (allocated[row.purchase_invoice_id] || 0), invTotal));
        totalInvoiced += invTotal;
      } else if (row.entry_type === 'invoice' || row.entry_type === 'manual') {
        const invTotal = n(row.invoice_total);
        totalInvoiced += invTotal;
        paidOnInvoice += Math.min(n(row.total_paid), invTotal);
      } else if (row.entry_type === 'payment') {
        paymentsDebited += n(row.debited_amount);
      }
    }
    for (const u of unlinked.filter((x) => x.supplier_id === sid && !linkedInvIds.includes(x.id))) {
      const uTotal = n(u.total_amount);
      paidOnInvoice += Math.max(0, Math.min(n(u.total_paid) - (allocated[u.id] || 0), uTotal));
      totalInvoiced += uTotal;
    }
    const net = (totalInvoiced - paidOnInvoice) - paymentsDebited;
    result[sid] = net > 0 ? r2(net) : 0;
  }
  return result;
}

async function computeOperationalMetrics(from, to) {
  const toP = toPlus1(to);
  let treasuryAccounts = [];
  let totalCashAndBanks = 0;
  if (await tableExists('accounts')) {
    const [accs] = await pool.query(
      `SELECT id, name, type, COALESCE(current_balance, 0) AS current_balance
       FROM accounts WHERE is_active = 1 ORDER BY type, name`);
    treasuryAccounts = accs.map((a) => ({ ...a, current_balance: r2(a.current_balance) }));
    totalCashAndBanks = r2(treasuryAccounts.reduce((a, x) => a + x.current_balance, 0));
  }
  const totalReceivables = await totalReceivablesBalance();
  let totalPayables = 0;
  const [ledgerSupIds] = await pool.query(
    `SELECT DISTINCT supplier_id FROM supplier_ledgers WHERE supplier_id IS NOT NULL`);
  const [creditInvSupIds] = await pool.query(
    `SELECT DISTINCT supplier_id FROM purchase_invoices
     WHERE invoice_type = 'credit' AND supplier_id IS NOT NULL
       AND (status IS NULL OR status != 'reversed')`);
  const allSupIds = [...new Set([...ledgerSupIds, ...creditInvSupIds].map((r) => r.supplier_id))];
  if (allSupIds.length) {
    const nets = await bulkSupplierNetBalances(allSupIds);
    totalPayables = r2(Object.values(nets).reduce((a, v) => a + v, 0));
  }
  const [[invVal]] = await pool.query(
    `SELECT COALESCE(SUM(COALESCE(quantity, 0) * CASE WHEN avg_price IS NULL OR avg_price <= 0 THEN COALESCE(unit_purchase_price, 0) ELSE avg_price END), 0) AS v
     FROM products WHERE quantity > 0`);
  const inventoryValuation = r2(Math.max(0, n(invVal.v)));

  const [[periodSales]] = await pool.query(
    `SELECT COALESCE(SUM(COALESCE(gross_amount, total - COALESCE(tax_amount, 0) + COALESCE(discount_amount, 0))), 0) AS gross_sales,
            COALESCE(SUM(COALESCE(discount_amount, 0) + COALESCE(item_discount, 0)), 0) AS discount_amount,
            COALESCE(SUM(tax_amount), 0) AS tax_amount,
            COALESCE(SUM(total), 0) AS net_total
     FROM sale_invoices WHERE date >= ? AND date < ? AND (status IS NULL OR status != 'reversed')`,
    [from, toP]
  );
  const [[cumSalesTax]] = await pool.query(
    `SELECT COALESCE(SUM(tax_amount), 0) AS v FROM sale_invoices
     WHERE date < ? AND (status IS NULL OR status != 'reversed')`, [toP]);
  const [[periodSaleReturns]] = await pool.query(
    `SELECT COALESCE(SUM(COALESCE(gross_total, total) - COALESCE(discount_amount, 0)), 0) AS net_returns,
            COALESCE(SUM(tax_amount), 0) AS tax_amount,
            COALESCE(SUM(total), 0) AS total_returns
     FROM sale_returns WHERE date >= ? AND date < ?`, [from, toP]);
  const [[cumSaleReturnTax]] = await pool.query(
    `SELECT COALESCE(SUM(tax_amount), 0) AS v FROM sale_returns WHERE date < ?`, [toP]);
  const [[periodPurchases]] = await pool.query(
    `SELECT COALESCE(SUM(tax_amount), 0) AS tax_amount,
            COALESCE(SUM(total_amount), 0) AS total_amount
     FROM purchase_invoices
     WHERE posted_date >= ? AND posted_date < ? AND (status IS NULL OR status != 'reversed')`,
    [from, toP]
  );
  const [[cumPurchaseTax]] = await pool.query(
    `SELECT COALESCE(SUM(tax_amount), 0) AS v FROM purchase_invoices
     WHERE posted_date < ? AND (status IS NULL OR status != 'reversed')`, [toP]);
  const [[cumPurchaseReturnTax]] = await pool.query(
    `SELECT COALESCE(SUM(tax_amount), 0) AS v FROM purchase_returns WHERE date < ?`, [toP]);
  const [[periodPurchaseReturnTax]] = await pool.query(
    `SELECT COALESCE(SUM(tax_amount), 0) AS v FROM purchase_returns WHERE date >= ? AND date < ?`, [from, toP]);
  const [[cogsS]] = await pool.query(
    `SELECT COALESCE(SUM((COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)) * COALESCE(sii.cost_price_snapshot, CASE WHEN p.avg_price IS NULL OR p.avg_price <= 0 THEN COALESCE(p.unit_purchase_price, 0) ELSE p.avg_price END)), 0) AS v
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     JOIN products p ON p.id = sii.product_id
     WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')`,
    [from, toP]
  );
  const [[cogsR]] = await pool.query(
    `SELECT COALESCE(SUM(COALESCE(sri.unit_return_quantity, 0) * COALESCE(sri.cost_price_snapshot, CASE WHEN p.avg_price IS NULL OR p.avg_price <= 0 THEN COALESCE(p.unit_purchase_price, 0) ELSE p.avg_price END)), 0) AS v
     FROM sale_return_items sri
     JOIN sale_returns sr ON sr.id = sri.sale_return_id
     JOIN products p ON p.id = sri.product_id
     WHERE sr.date >= ? AND sr.date < ?`,
    [from, toP]
  );
  const periodCogs = r2(Math.max(0, n(cogsS.v) - n(cogsR.v)));

  let periodShrinkage = 0;
  if (await tableExists('stock_disposals')) {
    const [[cols]] = await pool.query(
      `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_disposals' AND COLUMN_NAME = 'total_cost_value'`);
    const costCol = n(cols.c) > 0 ? 'total_cost_value' : 'total_cost';
    try {
      const [[d]] = await pool.query(
        `SELECT COALESCE(SUM(${costCol}), 0) AS v FROM stock_disposals
         WHERE COALESCE(disposed_at, disposal_date) >= ? AND COALESCE(disposed_at, disposal_date) < ?
           AND status = 'disposed'`,
        [from, toP]
      );
      periodShrinkage = r2(periodShrinkage + n(d.v));
    } catch { /* column shape differs; skip disposal loss */ }
  }
  if (await tableExists('expenses') && await tableExists('expense_categories')) {
    const [[s]] = await pool.query(
      `SELECT COALESCE(SUM(e.amount), 0) AS v
       FROM expenses e JOIN expense_categories ec ON ec.id = e.expense_category_id
       WHERE e.date >= ? AND e.date < ? AND e.deleted_at IS NULL
         AND ec.code IN ('stock_disposal_writeoff', 'stock_shrinkage_writeoff')`,
      [from, toP]
    );
    periodShrinkage = r2(periodShrinkage + n(s.v));
  }
  periodShrinkage = r2(Math.max(0, periodShrinkage));

  let periodExpenses = 0;
  if (await tableExists('expenses')) {
    const [[e]] = await pool.query(
      `SELECT COALESCE(SUM(e.amount), 0) AS v
       FROM expenses e LEFT JOIN expense_categories ec ON ec.id = e.expense_category_id
       WHERE e.date >= ? AND e.date < ? AND e.deleted_at IS NULL
         AND (ec.code IS NULL OR ec.code NOT IN ('stock_disposal_writeoff', 'stock_shrinkage_writeoff'))`,
      [from, toP]
    );
    periodExpenses = r2(e.v);
  }
  return {
    treasury_accounts: treasuryAccounts,
    cash_and_banks: totalCashAndBanks,
    accounts_receivable: totalReceivables,
    accounts_payable: totalPayables,
    inventory_valuation: inventoryValuation,
    output_tax_payable: r2(Math.max(0, n(cumSalesTax.v) - n(cumSaleReturnTax.v))),
    input_tax_receivable: r2(Math.max(0, n(cumPurchaseTax.v) - n(cumPurchaseReturnTax.v))),
    gross_sales: r2(periodSales.gross_sales),
    sales_discounts: r2(periodSales.discount_amount),
    sales_returns: r2(Math.max(0, n(periodSaleReturns.net_returns))),
    period_cogs: periodCogs,
    period_shrinkage: periodShrinkage,
    period_expenses: periodExpenses,
    period_output_tax: r2(n(periodSales.tax_amount) - n(periodSaleReturns.tax_amount)),
    period_input_tax: r2(n(periodPurchases.tax_amount) - n(periodPurchaseReturnTax.v)),
  };
}

async function buildTrialBalance(from, to) {
  const ops = await computeOperationalMetrics(from, to);
  let accounts = [];
  let manualTotals = new Map();
  if (await tableExists('chart_of_accounts')) {
    const [rows] = await pool.query(
      `SELECT * FROM chart_of_accounts WHERE is_active = 1 ORDER BY code ASC`);
    accounts = rows;
  }
  if (await tableExists('journal_entry_lines') && await tableExists('journal_entries')) {
    const [rows] = await pool.query(
      `SELECT jel.chart_of_account_id,
              COALESCE(SUM(CASE WHEN je.account_id IS NOT NULL THEN 0 ELSE jel.debit END), 0) AS unsynced_debit,
              COALESCE(SUM(CASE WHEN je.account_id IS NOT NULL THEN 0 ELSE jel.credit END), 0) AS unsynced_credit,
              COALESCE(SUM(jel.debit), 0) AS total_debit,
              COALESCE(SUM(jel.credit), 0) AS total_credit
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       WHERE je.status = 'posted' AND je.entry_date < ?
       GROUP BY jel.chart_of_account_id`,
      [toPlus1(to)]
    );
    manualTotals = new Map(rows.map((r) => [r.chart_of_account_id, r]));
  }
  const rows = [];
  let sumDebit = 0, sumCredit = 0, capitalRowIndex = null;
  for (const acc of accounts) {
    const m = manualTotals.get(acc.id) || {};
    let manDebit = r2(m.total_debit), manCredit = r2(m.total_credit);
    const opening = r2(acc.opening_balance);
    let baseDebit = 0, baseCredit = 0;
    switch (acc.system_key) {
      case 'cash_and_banks': {
        const unsyncedDelta = r2(n(m.unsynced_debit) - n(m.unsynced_credit));
        const val = r2(ops.cash_and_banks + unsyncedDelta + opening);
        if (val >= 0) baseDebit = val; else baseCredit = Math.abs(val);
        manDebit = 0; manCredit = 0;
        break;
      }
      case 'accounts_receivable': baseDebit = r2(ops.accounts_receivable + opening); break;
      case 'merchandise_inventory': baseDebit = r2(ops.inventory_valuation + opening); break;
      case 'input_tax_receivable': baseDebit = r2(ops.input_tax_receivable + opening); break;
      case 'accounts_payable': baseCredit = r2(ops.accounts_payable + opening); break;
      case 'output_tax_payable': baseCredit = r2(ops.output_tax_payable + opening); break;
      case 'gross_sales_revenue': baseCredit = r2(ops.gross_sales + opening); break;
      case 'sales_returns': baseDebit = r2(ops.sales_returns + opening); break;
      case 'sales_discounts': baseDebit = r2(ops.sales_discounts + opening); break;
      case 'cost_of_goods_sold': baseDebit = r2(ops.period_cogs + opening); break;
      case 'inventory_shrinkage': baseDebit = r2(ops.period_shrinkage + opening); break;
      case 'operating_expenses': baseDebit = r2(ops.period_expenses + opening); break;
      default:
        if (acc.normal_balance === 'debit') baseDebit = opening; else baseCredit = opening;
        break;
    }
    const net = r2((baseDebit + manDebit) - (baseCredit + manCredit));
    const rowDebit = net > 0 ? net : 0;
    const rowCredit = net < 0 ? Math.abs(net) : 0;
    if (acc.system_key === 'owners_capital') capitalRowIndex = rows.length;
    sumDebit = r2(sumDebit + rowDebit);
    sumCredit = r2(sumCredit + rowCredit);
    rows.push({
      id: acc.id, code: acc.code, name: acc.name,
      account_type: acc.account_type, sub_type: acc.sub_type ?? null,
      normal_balance: acc.normal_balance, system_key: acc.system_key ?? null,
      is_system: Boolean(acc.is_system), opening_balance: opening,
      manual_debit: r2(m.total_debit), manual_credit: r2(m.total_credit),
      debit: rowDebit, credit: rowCredit,
      net_balance: rowDebit > 0 ? rowDebit : rowCredit,
      balance_side: rowDebit > 0 ? 'Dr' : (rowCredit > 0 ? 'Cr' : '—'),
    });
  }
  if (capitalRowIndex !== null && Math.abs(sumDebit - sumCredit) > 0.001) {
    const diff = r2(sumDebit - sumCredit);
    const capRow = rows[capitalRowIndex];
    sumDebit = r2(sumDebit - capRow.debit);
    sumCredit = r2(sumCredit - capRow.credit);
    const currentCapNet = r2(capRow.credit - capRow.debit + diff);
    if (currentCapNet >= 0) {
      capRow.credit = currentCapNet; capRow.debit = 0;
      capRow.net_balance = currentCapNet; capRow.balance_side = currentCapNet > 0 ? 'Cr' : '—';
    } else {
      capRow.debit = Math.abs(currentCapNet); capRow.credit = 0;
      capRow.net_balance = Math.abs(currentCapNet); capRow.balance_side = 'Dr';
    }
    sumDebit = r2(sumDebit + capRow.debit);
    sumCredit = r2(sumCredit + capRow.credit);
  }
  const byClass = {
    asset: { debit: 0, credit: 0 }, liability: { debit: 0, credit: 0 },
    equity: { debit: 0, credit: 0 }, revenue: { debit: 0, credit: 0 }, expense: { debit: 0, credit: 0 },
  };
  for (const r of rows) {
    if (byClass[r.account_type]) {
      byClass[r.account_type].debit = r2(byClass[r.account_type].debit + r.debit);
      byClass[r.account_type].credit = r2(byClass[r.account_type].credit + r.credit);
    }
  }
  return {
    period: { from, to },
    rows, by_class: byClass,
    total_debit: sumDebit, total_credit: sumCredit,
    difference: r2(Math.abs(sumDebit - sumCredit)),
    is_balanced: Math.abs(sumDebit - sumCredit) < 0.01,
    treasury_accounts: ops.treasury_accounts,
    operational_metrics: ops,
    chart_of_accounts_missing: accounts.length === 0,
  };
}

async function buildBalanceSheet(asOf) {
  const yearStart = `${asOf.slice(0, 4)}-01-01`;
  const tb = await buildTrialBalance(yearStart, asOf);
  const treasuryAccounts = tb.treasury_accounts || [];
  const assets = [], liabilities = [], equity = [];
  let totalAssets = 0, totalLiabilities = 0, totalRevenue = 0, totalExpenses = 0;
  for (const row of tb.rows) {
    if (row.account_type === 'asset') {
      const amount = r2(row.debit - row.credit);
      totalAssets = r2(totalAssets + amount);
      assets.push({
        ...row, amount,
        sub_accounts: row.system_key === 'cash_and_banks'
          ? treasuryAccounts.map((a) => ({ id: a.id, name: a.name, type: a.type, balance: r2(a.current_balance) }))
          : [],
      });
    } else if (row.account_type === 'liability') {
      const amount = r2(row.credit - row.debit);
      totalLiabilities = r2(totalLiabilities + amount);
      liabilities.push({ ...row, amount });
    } else if (row.account_type === 'revenue') {
      totalRevenue = r2(totalRevenue + (row.credit - row.debit));
    } else if (row.account_type === 'expense') {
      totalExpenses = r2(totalExpenses + (row.debit - row.credit));
    } else if (row.account_type === 'equity') {
      equity.push({ ...row, amount: r2(row.credit - row.debit) });
    }
  }
  const periodNetIncome = r2(totalRevenue - totalExpenses);
  let totalEquity = 0;
  for (const eqRow of equity) {
    if (eqRow.system_key === 'retained_earnings') {
      eqRow.amount = r2(eqRow.amount + periodNetIncome);
      eqRow.includes_net_income = periodNetIncome;
    }
    totalEquity = r2(totalEquity + eqRow.amount);
  }
  const totalLiabilitiesAndEquity = r2(totalLiabilities + totalEquity);
  return {
    as_of: asOf, assets, liabilities, equity,
    total_assets: totalAssets, total_liabilities: totalLiabilities,
    period_net_income: periodNetIncome, total_equity: totalEquity,
    total_liabilities_and_equity: totalLiabilitiesAndEquity,
    is_balanced: Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.01,
  };
}

// ============================================================================
// ROUTES
// ============================================================================
function pageOpts(req) {
  const { perPage, page, offset } = pageParams(req, 25, 200);
  return { perPage, page, offset };
}
function paged(res, req, total, rows, opts, extra = {}) {
  return res.json({ ...paginate(req, total, rows, opts.perPage, opts.page), ...extra });
}
// One flattened row per nested item (for PDF tables).
function flattenItems(rows, headCells, itemCells) {
  const out = [];
  for (const row of rows) {
    const items = row.items || [];
    if (!items.length) { out.push([...headCells(row), ...itemCells(null, row)]); continue; }
    for (const it of items) out.push([...headCells(row), ...itemCells(it, row)]);
  }
  return out;
}

// ---------- Cost of Sale ----------
router.get('/reports/cost-of-sale', requirePerm('report.cost-of-sale.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const invoiceType = ['all', 'credit', 'debit'].includes(req.query.invoice_type) ? req.query.invoice_type : 'all';
    const opts = pageOpts(req);
    const data = await buildCostOfSale({ ...range, invoiceType, saleType: channelParam(req) });
    paged(res, req, data.total, data.rows.slice(opts.offset, opts.offset + opts.perPage), opts, {
      totals: data.totals, from: range.from, to: range.to, invoice_type: invoiceType,
    });
  } catch (e) { next(e); }
});

router.get('/reports/cost-of-sale/pdf', requirePerm('report.cost-of-sale.export', 'report.cost-of-sale.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const invoiceType = ['all', 'credit', 'debit'].includes(req.query.invoice_type) ? req.query.invoice_type : 'all';
    const data = await buildCostOfSale({ ...range, invoiceType, saleType: channelParam(req) });
    const rows = data.rows.map((r) => {
      const netSale = r2(r.total_sales - r.sale_return);
      const gp = r2(netSale - r.cost_of_sales);
      return [r.sale_date, r.gross_sale, r.item_discount, r.discount_amount, r.tax_amount,
        r.total_sales, r.sale_return, netSale, r.cost_of_sales, gp,
        netSale > 0 ? r2((gp / netSale) * 100) : 0];
    });
    const t = data.totals;
    sendHtml(res, reportHtml({
      title: 'Cost of Sale Report',
      meta: [`Period: ${range.from} to ${range.to}`, `Invoice type: ${invoiceType}`],
      tables: [{
        title: 'Daily Cost of Sale',
        headers: ['Date', 'Gross Sale', 'Item Discount', 'Discount', 'Tax', 'Total Sales', 'Sale Return', 'Net Sale', 'Cost of Sales', 'Gross Profit', 'GP %'],
        rows,
        footer: ['TOTAL', t.gross_sale, t.item_discount, t.discount_amount, t.tax_amount, t.total_sales, t.sale_return, t.net_sale, t.cost_of_sales, t.gp_amount, t.gp_pct],
      }],
    }));
  } catch (e) { next(e); }
});

// ---------- Cost of Sale Detail ----------
router.get('/reports/cost-of-sale-detail', requirePerm('report.cost-of-sale-detail.view'), async (req, res, next) => {
  try {
    const from = req.query.from ? parseDate(req.query.from, null) : null;
    const to = req.query.to ? parseDate(req.query.to, null) : null;
    const opts = pageOpts(req);
    const data = await buildCostOfSaleDetail({
      invoiceId: intOrNull(req.query.invoice_id),
      customerId: intOrNull(req.query.customer_id),
      saleType: channelParam(req),
      from, to,
    }, opts);
    res.json({ invoices: paginate(req, data.total, data.rows, opts.perPage, opts.page), summary: data.summary });
  } catch (e) { next(e); }
});

router.get('/reports/cost-of-sale-detail/pdf', requirePerm('report.cost-of-sale-detail.export', 'report.cost-of-sale-detail.view'), async (req, res, next) => {
  try {
    const from = req.query.from ? parseDate(req.query.from, null) : null;
    const to = req.query.to ? parseDate(req.query.to, null) : null;
    const data = await buildCostOfSaleDetail({
      invoiceId: intOrNull(req.query.invoice_id),
      customerId: intOrNull(req.query.customer_id),
      saleType: channelParam(req),
      from, to,
    }, null);
    const rows = flattenItems(data.rows,
      (inv) => [inv.posted_number, inv.date, inv.customer_name, inv.total, inv.total_cost, inv.profit],
      (it) => it ? [it.product_code, it.product_name, it.quantity, it.bonus, it.cost_price, it.sale_price, it.total_cost, it.total_sale, it.profit]
        : ['', '', '', '', '', '', '', '', '']);
    const s = data.summary;
    sendHtml(res, reportHtml({
      title: 'Cost of Sale Detail Report',
      meta: [`From: ${from || '—'}`, `To: ${to || '—'}`, `Invoice: ${req.query.invoice_id || 'all'}`],
      tables: [{
        title: 'Invoice Items (Cost vs Sale)',
        headers: ['Invoice', 'Date', 'Customer', 'Invoice Total', 'Total Cost', 'Profit', 'Code', 'Product', 'Qty', 'Bonus', 'Cost Price', 'Sale Price', 'Item Cost', 'Item Sale', 'Item Profit'],
        rows,
        footer: ['TOTAL', '', '', s.total_sales, s.total_cost, s.total_profit, '', '', '', '', '', '', '', '', ''],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Purchase Detail ----------
router.get('/reports/purchase-detail', requirePerm('report.purchase-detail.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const opts = pageOpts(req);
    const data = await buildPurchaseDetail({
      ...range,
      supplierId: intOrNull(req.query.supplier_id),
      productId: intOrNull(req.query.product_id),
    }, opts);
    paged(res, req, data.total, data.rows, opts, {
      summary: data.summary, from: range.from, to: range.to,
    });
  } catch (e) { next(e); }
});

router.get('/reports/purchase-detail/pdf', requirePerm('report.purchase-detail.export', 'report.purchase-detail.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const data = await buildPurchaseDetail({
      ...range,
      supplierId: intOrNull(req.query.supplier_id),
      productId: intOrNull(req.query.product_id),
    }, null);
    const rows = flattenItems(data.rows,
      (inv) => [inv.posted_number, inv.invoice_date, inv.supplier_name, inv.total_amount],
      (it) => it ? [it.product_name, it.batch, it.expiry, it.pack_quantity, it.unit_quantity, it.unit_purchase_price, it.sub_total]
        : ['', '', '', '', '', '', '']);
    sendHtml(res, reportHtml({
      title: 'Purchase Detail Report',
      meta: [`Period: ${range.from} to ${range.to}`],
      tables: [{
        title: 'Purchase Invoices',
        headers: ['Posted #', 'Date', 'Supplier', 'Invoice Total', 'Product', 'Batch', 'Expiry', 'Pack Qty', 'Unit Qty', 'Unit Price', 'Sub Total'],
        rows,
        footer: ['TOTAL', '', '', data.summary.total_amount, '', '', '', '', '', '', data.summary.items_value],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Sale Detail ----------
router.get('/reports/sale-detail', requirePerm('report.sale-detail.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const opts = pageOpts(req);
    const data = await buildSaleDetail({
      ...range,
      customerId: intOrNull(req.query.customer_id),
      productId: intOrNull(req.query.product_id),
      saleType: channelParam(req),
    }, opts);
    paged(res, req, data.total, data.rows, opts, {
      summary: data.summary, from: range.from, to: range.to,
    });
  } catch (e) { next(e); }
});

router.get('/reports/sale-detail/pdf', requirePerm('report.sale-detail.export', 'report.sale-detail.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const data = await buildSaleDetail({
      ...range,
      customerId: intOrNull(req.query.customer_id),
      productId: intOrNull(req.query.product_id),
      saleType: channelParam(req),
    }, null);
    const rows = flattenItems(data.rows,
      (inv) => [inv.posted_number, inv.invoice_date, inv.customer_name, inv.total],
      (it) => it ? [it.product_name, it.batch_number, it.expiry, it.quantity, it.bonus, it.price, it.sub_total]
        : ['', '', '', '', '', '', '']);
    sendHtml(res, reportHtml({
      title: 'Sale Detail Report',
      meta: [`Period: ${range.from} to ${range.to}`],
      tables: [{
        title: 'Sale Invoices',
        headers: ['Posted #', 'Date', 'Customer', 'Invoice Total', 'Product', 'Batch', 'Expiry', 'Qty', 'Bonus', 'Price', 'Sub Total'],
        rows,
        footer: ['TOTAL', '', '', data.summary.total, '', '', '', '', '', '', data.summary.items_value],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Current Stock ----------
router.get('/reports/current-stock', requirePerm('report.current-stock.view'), async (req, res, next) => {
  try {
    const opts = pageOpts(req);
    const data = await buildCurrentStock({
      categoryId: intOrNull(req.query.category_id),
      brandId: intOrNull(req.query.brand_id),
      supplierId: intOrNull(req.query.supplier_id),
      search: String(req.query.search || req.query.q || '').trim(),
    }, opts);
    res.json({ rows: paginate(req, data.total, data.rows, opts.perPage, opts.page), summary: data.summary });
  } catch (e) { next(e); }
});

router.get('/reports/current-stock/pdf', requirePerm('report.current-stock.export', 'report.current-stock.view'), async (req, res, next) => {
  try {
    const data = await buildCurrentStock({
      categoryId: intOrNull(req.query.category_id),
      brandId: intOrNull(req.query.brand_id),
      supplierId: intOrNull(req.query.supplier_id),
      search: String(req.query.search || req.query.q || '').trim(),
    }, null);
    const s = data.summary;
    sendHtml(res, reportHtml({
      title: 'Current Stock Report',
      meta: ['Products with quantity greater than zero'],
      tables: [{
        title: 'Stock on Hand',
        headers: ['Code', 'Product', 'Category', 'Brand', 'Pack Size', 'Quantity', 'Pack Purchase', 'Pack Sale', 'Avg Cost', 'Purchase Value', 'Sale Value'],
        rows: data.rows.map((r) => [r.product_code, r.name, r.category_name, r.brand_name, r.pack_size, r.quantity, r.pack_purchase_price, r.pack_sale_price, r.avg_price, r.total_purchase_value, r.total_sale_value]),
        footer: ['TOTAL', '', '', '', '', s.total_quantity, '', '', '', s.total_purchase_value, s.total_sale_value],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Stock Adjustment ----------
router.get('/reports/stock-adjustment', requirePerm('report.stock-adjustment.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const opts = pageOpts(req);
    const data = await buildStockAdjustment(range, opts);
    res.json({ rows: paginate(req, data.total, data.rows, opts.perPage, opts.page), summary: data.summary, from: range.from, to: range.to });
  } catch (e) { next(e); }
});

router.get('/reports/stock-adjustment/pdf', requirePerm('report.stock-adjustment.export', 'report.stock-adjustment.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const data = await buildStockAdjustment(range, null);
    const rows = flattenItems(data.rows,
      (a) => [a.posted_number, a.posted_date, a.user_name, a.total_worth],
      (it) => it ? [it.product_code, it.product_name, it.batch_number, it.expiry, it.previous_qty, it.actual_qty, it.diff_qty, it.unit_purchase_price, it.worth_adjusted]
        : ['', '', '', '', '', '', '', '', '']);
    sendHtml(res, reportHtml({
      title: 'Stock Adjustment Report',
      meta: [`Period: ${range.from} to ${range.to}`],
      tables: [{
        title: 'Adjustments',
        headers: ['Posted #', 'Date', 'User', 'Total Worth', 'Code', 'Product', 'Batch', 'Expiry', 'Previous', 'Actual', 'Diff', 'Unit Price', 'Worth Adjusted'],
        rows,
        footer: ['TOTAL', '', '', data.summary.total_worth_adjusted, '', '', '', '', '', '', '', '', ''],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Product Comprehensive ----------
router.get('/reports/product-comprehensive', requirePerm('report.product-comprehensive.view'), async (req, res, next) => {
  try {
    const productId = intOrNull(req.query.product_id);
    if (!productId) return res.status(400).json({ message: 'Product ID is required' });
    const range = swapRange(monthRange(req));
    const data = await buildProductComprehensive({ ...range, productId });
    if (data.notFound) return res.status(404).json({ message: 'Product not found' });
    const opts = pageOpts(req);
    res.json({
      product: data.product,
      date_range: data.date_range,
      transactions: paginate(req, data.total, data.transactions.slice(opts.offset, opts.offset + opts.perPage), opts.perPage, opts.page),
      summary: data.summary,
    });
  } catch (e) { next(e); }
});

router.get('/reports/product-comprehensive/pdf', requirePerm('report.product-comprehensive.export', 'report.product-comprehensive.view'), async (req, res, next) => {
  try {
    const productId = intOrNull(req.query.product_id);
    if (!productId) return res.status(400).json({ message: 'Product ID is required' });
    const range = swapRange(monthRange(req));
    const data = await buildProductComprehensive({ ...range, productId });
    if (data.notFound) return res.status(404).json({ message: 'Product not found' });
    const tx = data.transactions.slice(0, PDF_MAX_ROWS);
    const s = data.summary;
    sendHtml(res, reportHtml({
      title: `Product Comprehensive Report — ${data.product.name}`,
      meta: [`Product: ${data.product.product_code || ''} ${data.product.name}`, `Pack size: ${data.product.pack_size}`, `Current quantity: ${data.product.current_quantity}`, `Period: ${range.from} to ${range.to}`],
      tables: [{
        title: 'Transactions',
        headers: ['Date', 'Reference', 'Type', 'Counter Party', 'Batch', 'Expiry', 'Qty In', 'Qty Out', 'Unit Price', 'Sub Total'],
        rows: tx.map((t) => [t.date, t.reference_number, t.type_label, t.counter_party, t.batch, t.expiry, t.quantity_in, t.quantity_out, t.unit_price, t.sub_total]),
        footer: ['TOTAL', '', '', '', '', '', s.total_quantity_in, s.total_quantity_out, '', r2(s.net_purchases + s.net_sales)],
      }, {
        title: 'Summary',
        headers: ['Purchases', 'Purchase Returns', 'Net Purchases', 'Sales', 'Sale Returns', 'Net Sales', 'Qty In', 'Qty Out'],
        rows: [[s.total_purchases, s.total_purchase_returns, s.net_purchases, s.total_sales, s.total_sale_returns, s.net_sales, s.total_quantity_in, s.total_quantity_out]],
      }],
      note: truncatedNote(data.total, tx.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Near Expiry Product ----------
function nearExpiryRange(req) {
  const today = todayStr();
  let from = parseDate(req.query.from, today);
  const daysRaw = req.query.days;
  const defaultTo = (daysRaw !== undefined && daysRaw !== '' && !Number.isNaN(Number(daysRaw)))
    ? addDays(from < today ? today : from, Math.max(0, Math.floor(Number(daysRaw))))
    : addMonths(today, 3);
  let to = parseDate(req.query.to, defaultTo);
  if (from < today) from = today;
  if (from > to) { const t = from; from = to; to = t; }
  return { from, to };
}

router.get('/reports/near-expiry-product', requirePerm('report.near-expiry-product.view'), async (req, res, next) => {
  try {
    const range = nearExpiryRange(req);
    const opts = pageOpts(req);
    const data = await buildNearExpiry({
      ...range,
      supplierId: intOrNull(req.query.supplier_id),
      brandId: intOrNull(req.query.brand_id),
      productId: intOrNull(req.query.product_id),
    }, opts);
    res.json({ rows: paginate(req, data.total, data.rows, opts.perPage, opts.page), summary: data.summary, filters: data.filters });
  } catch (e) { next(e); }
});

router.get('/reports/near-expiry-product/pdf', requirePerm('report.near-expiry-product.export', 'report.near-expiry-product.view'), async (req, res, next) => {
  try {
    const range = nearExpiryRange(req);
    const data = await buildNearExpiry({
      ...range,
      supplierId: intOrNull(req.query.supplier_id),
      brandId: intOrNull(req.query.brand_id),
      productId: intOrNull(req.query.product_id),
    }, null);
    sendHtml(res, reportHtml({
      title: 'Near Expiry Product Report',
      meta: [`Period: ${range.from} to ${range.to}`],
      tables: [{
        title: 'Batches Expiring in Range',
        headers: ['Batch', 'Expiry Date', 'Quantity', 'Code', 'Product', 'Supplier', 'Brand'],
        rows: data.rows.map((r) => [r.batch_number, r.expiry_date, r.quantity, r.product_code, r.product_name, r.supplier_name, r.brand_name]),
        footer: ['TOTAL', '', data.summary.total_quantity, '', '', '', ''],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Purchase Returns ----------
router.get('/reports/purchase-returns', requirePerm('report.purchase-returns.view'), async (req, res, next) => {
  try {
    const range = monthRange(req);
    if (!assertRange(res, range.from, range.to)) return;
    const opts = pageOpts(req);
    const data = await buildPurchaseReturns({
      ...range,
      supplierId: intOrNull(req.query.supplier_id),
      productId: intOrNull(req.query.product_id),
    }, opts);
    res.json({ rows: paginate(req, data.total, data.rows, opts.perPage, opts.page), summary: data.summary, from: range.from, to: range.to });
  } catch (e) { next(e); }
});

router.get('/reports/purchase-returns/pdf', requirePerm('report.purchase-returns.export', 'report.purchase-returns.view'), async (req, res, next) => {
  try {
    const range = monthRange(req);
    if (!assertRange(res, range.from, range.to)) return;
    const data = await buildPurchaseReturns({
      ...range,
      supplierId: intOrNull(req.query.supplier_id),
      productId: intOrNull(req.query.product_id),
    }, null);
    const rows = flattenItems(data.rows,
      (ret) => [ret.posted_number, ret.date, ret.supplier_name, ret.total],
      (it) => it ? [it.product_code, it.product_name, it.batch, it.expiry, it.return_pack_quantity, it.return_unit_quantity, it.unit_purchase_price, it.sub_total]
        : ['', '', '', '', '', '', '', '']);
    sendHtml(res, reportHtml({
      title: 'Purchase Returns Report',
      meta: [`Period: ${range.from} to ${range.to}`],
      tables: [{
        title: 'Purchase Returns',
        headers: ['Posted #', 'Date', 'Supplier', 'Return Total', 'Code', 'Product', 'Batch', 'Expiry', 'Pack Qty', 'Unit Qty', 'Unit Price', 'Sub Total'],
        rows,
        footer: ['TOTAL', '', '', data.summary.total, '', '', '', '', '', '', '', ''],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Sale Returns ----------
router.get('/reports/sale-returns', requirePerm('report.sale-returns.view'), async (req, res, next) => {
  try {
    const range = monthRange(req);
    if (!assertRange(res, range.from, range.to)) return;
    const opts = pageOpts(req);
    const data = await buildSaleReturns({
      ...range,
      customerId: intOrNull(req.query.customer_id),
      productId: intOrNull(req.query.product_id),
    }, opts);
    res.json({ rows: paginate(req, data.total, data.rows, opts.perPage, opts.page), summary: data.summary, from: range.from, to: range.to });
  } catch (e) { next(e); }
});

router.get('/reports/sale-returns/pdf', requirePerm('report.sale-returns.export', 'report.sale-returns.view'), async (req, res, next) => {
  try {
    const range = monthRange(req);
    if (!assertRange(res, range.from, range.to)) return;
    const data = await buildSaleReturns({
      ...range,
      customerId: intOrNull(req.query.customer_id),
      productId: intOrNull(req.query.product_id),
    }, null);
    const rows = flattenItems(data.rows,
      (ret) => [ret.posted_number, ret.date, ret.customer_name, ret.total],
      (it) => it ? [it.product_code, it.product_name, it.batch, it.expiry, it.quantity, it.sale_price, it.sub_total]
        : ['', '', '', '', '', '', '']);
    sendHtml(res, reportHtml({
      title: 'Sale Returns Report',
      meta: [`Period: ${range.from} to ${range.to}`],
      tables: [{
        title: 'Sale Returns',
        headers: ['Posted #', 'Date', 'Customer', 'Return Total', 'Code', 'Product', 'Batch', 'Expiry', 'Qty', 'Sale Price', 'Sub Total'],
        rows,
        footer: ['TOTAL', '', '', data.summary.total, '', '', '', '', '', '', ''],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Purchase Summary ----------
router.get('/reports/purchase-summary', requirePerm('report.purchase-summary.view'), async (req, res, next) => {
  try {
    const range = monthRange(req);
    if (!assertRange(res, range.from, range.to)) return;
    const opts = pageOpts(req);
    const data = await buildPurchaseSummary({
      ...range,
      supplierId: intOrNull(req.query.supplier_id),
      productId: intOrNull(req.query.product_id),
    }, opts);
    res.json({ rows: paginate(req, data.total, data.rows, opts.perPage, opts.page), summary: data.summary, from: range.from, to: range.to });
  } catch (e) { next(e); }
});

router.get('/reports/purchase-summary/pdf', requirePerm('report.purchase-summary.export', 'report.purchase-summary.view'), async (req, res, next) => {
  try {
    const range = monthRange(req);
    if (!assertRange(res, range.from, range.to)) return;
    const data = await buildPurchaseSummary({
      ...range,
      supplierId: intOrNull(req.query.supplier_id),
      productId: intOrNull(req.query.product_id),
    }, null);
    const rows = flattenItems(data.rows,
      (inv) => [inv.posted_number, inv.date, inv.supplier_name, inv.invoice_total, inv.total_paid],
      (it) => it ? [it.product_name, it.quantity, it.unit_purchase_price, it.sub_total] : ['', '', '', '']);
    sendHtml(res, reportHtml({
      title: 'Purchase Summary Report',
      meta: [`Period: ${range.from} to ${range.to}`],
      tables: [{
        title: 'Purchase Invoices',
        headers: ['Posted #', 'Date', 'Supplier', 'Invoice Total', 'Total Paid', 'Product', 'Qty', 'Unit Price', 'Sub Total'],
        rows,
        footer: ['TOTAL', '', '', data.summary.invoice_total, data.summary.total_paid, '', '', '', data.summary.items_value],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Outstanding Aging ----------
router.get('/reports/outstanding-aging', requirePerm('report.outstanding-aging.view'), async (req, res, next) => {
  try {
    const asOf = parseDate(req.query.as_of, todayStr());
    const agingBy = req.query.aging_by === 'invoice_date' ? 'invoice_date' : 'due_date';
    const data = await buildOutstandingAging({ asOf, agingBy });
    const opts = pageOpts(req);
    res.json({
      as_of: data.as_of,
      aging_by: data.aging_by,
      customers: paginate(req, data.customers.length, data.customers.slice(opts.offset, opts.offset + opts.perPage), opts.perPage, opts.page),
      suppliers: paginate(req, data.suppliers.length, data.suppliers.slice(opts.offset, opts.offset + opts.perPage), opts.perPage, opts.page),
      summary: data.summary,
    });
  } catch (e) { next(e); }
});

router.get('/reports/outstanding-aging/pdf', requirePerm('report.outstanding-aging.export', 'report.outstanding-aging.view'), async (req, res, next) => {
  try {
    const asOf = parseDate(req.query.as_of, todayStr());
    const agingBy = req.query.aging_by === 'invoice_date' ? 'invoice_date' : 'due_date';
    const data = await buildOutstandingAging({ asOf, agingBy });
    const partyRows = (parties) => parties.slice(0, PDF_MAX_ROWS).map((p) => [
      p.party_name, p.party_phone, p.credit_limit, p.total, p.total_overdue,
      p.current, p.days_1_30, p.days_31_60, p.days_61_90, p.over_90,
    ]);
    const headers = ['Party', 'Phone', 'Credit Limit', 'Total Outstanding', 'Total Overdue', 'Current', '1-30 Days', '31-60 Days', '61-90 Days', 'Over 90'];
    const sc = data.summary.customers, ss = data.summary.suppliers;
    sendHtml(res, reportHtml({
      title: 'Outstanding Aging Report',
      meta: [`As of: ${asOf}`, `Aging by: ${agingBy}`],
      tables: [{
        title: 'Customers',
        headers,
        rows: partyRows(data.customers),
        footer: ['TOTAL', '', '', sc.total, sc.total_overdue, sc.current, sc.days_1_30, sc.days_31_60, sc.days_61_90, sc.over_90],
      }, {
        title: 'Suppliers',
        headers,
        rows: partyRows(data.suppliers),
        footer: ['TOTAL', '', '', ss.total, ss.total_overdue, ss.current, ss.days_1_30, ss.days_31_60, ss.days_61_90, ss.over_90],
      }],
      note: truncatedNote(Math.max(data.customers.length, data.suppliers.length), PDF_MAX_ROWS),
    }));
  } catch (e) { next(e); }
});

// ---------- Overdue Work Queue ----------
router.get('/reports/overdue-work-queue', requirePerm('report.outstanding-aging.view'), async (req, res, next) => {
  try {
    const partyType = req.query.party_type === 'suppliers' ? 'suppliers' : 'customers';
    const asOf = parseDate(req.query.as_of, todayStr());
    const minOverdue = n(req.query.min_overdue);
    const search = String(req.query.q || '').trim();
    const data = await buildOverdueWorkQueue({ partyType, asOf, minOverdue, search });
    const opts = pageOpts(req);
    res.json({
      as_of: data.as_of,
      party_type: data.party_type,
      total_parties: data.total_parties,
      total_overdue_sum: data.total_overdue_sum,
      parties: paginate(req, data.parties.length, data.parties.slice(opts.offset, opts.offset + opts.perPage), opts.perPage, opts.page),
    });
  } catch (e) { next(e); }
});

router.get('/reports/overdue-work-queue/pdf', requirePerm('report.outstanding-aging.export', 'report.outstanding-aging.view'), async (req, res, next) => {
  try {
    const partyType = req.query.party_type === 'suppliers' ? 'suppliers' : 'customers';
    const asOf = parseDate(req.query.as_of, todayStr());
    const data = await buildOverdueWorkQueue({
      partyType, asOf, minOverdue: n(req.query.min_overdue), search: String(req.query.q || '').trim(),
    });
    const parties = data.parties.slice(0, PDF_MAX_ROWS);
    const entryRows = [];
    for (const p of parties) {
      for (const e of p.overdue_entries || []) {
        entryRows.push([p.party_name, e.reference, e.date, e.due_date, e.days_overdue, e.outstanding]);
      }
    }
    sendHtml(res, reportHtml({
      title: `Overdue Work Queue — ${partyType}`,
      meta: [`As of: ${asOf}`, `Total parties: ${data.total_parties}`, `Total overdue: ${data.total_overdue_sum}`],
      tables: [{
        title: 'Overdue Parties',
        headers: ['Party', 'Phone', 'Credit Limit', 'Total Overdue', 'Max Days Overdue', 'Open Entries'],
        rows: parties.map((p) => [p.party_name, p.party_phone, p.credit_limit, p.total_overdue, p.max_days_overdue, p.open_entry_count]),
        footer: ['TOTAL', '', '', data.total_overdue_sum, '', ''],
      }, {
        title: 'Overdue Entries',
        headers: ['Party', 'Reference', 'Date', 'Due Date', 'Days Overdue', 'Outstanding'],
        rows: entryRows.slice(0, PDF_MAX_ROWS),
      }],
      note: truncatedNote(data.total_parties, parties.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Reorder ----------
router.get('/reports/reorder', requirePerm('report.reorder.view'), async (req, res, next) => {
  try {
    const supplierId = intOrNull(req.query.supplier_id);
    if (!supplierId) {
      return validationError(res, { supplier_id: ['The supplier id field is required.'] });
    }
    const opts = pageOpts(req);
    const data = await buildReorder({ supplierId, brandId: intOrNull(req.query.brand_id) }, opts);
    res.json({ rows: paginate(req, data.total, data.rows, opts.perPage, opts.page), summary: data.summary, threshold: data.threshold });
  } catch (e) { next(e); }
});

router.get('/reports/reorder/pdf', requirePerm('report.reorder.export', 'report.reorder.view'), async (req, res, next) => {
  try {
    const supplierId = intOrNull(req.query.supplier_id);
    if (!supplierId) {
      return validationError(res, { supplier_id: ['The supplier id field is required.'] });
    }
    const data = await buildReorder({ supplierId, brandId: intOrNull(req.query.brand_id) }, null);
    const s = data.summary;
    sendHtml(res, reportHtml({
      title: 'Reorder Report',
      meta: [`Threshold: ${data.threshold}`],
      tables: [{
        title: 'Products Below One Pack',
        headers: ['Code', 'Product', 'Category', 'Brand', 'On Hand', 'Pack Size', 'Suggested Reorder', 'Unit Price', 'Est. Value'],
        rows: data.rows.map((r) => [r.product_code, r.name, r.category_name, r.brand_name, r.quantity, r.pack_size, r.suggested_reorder_quantity, r.unit_purchase_price, r.estimated_reorder_value]),
        footer: ['TOTAL', '', '', '', s.total_quantity, '', s.suggested_quantity, '', s.estimated_reorder_value],
      }],
      note: truncatedNote(data.total, data.rows.length),
    }));
  } catch (e) { next(e); }
});

// ---------- Net Profit ----------
router.get('/reports/net-profit', requirePerm('report.net-profit.view'), async (req, res, next) => {
  try {
    const range = monthRange(req);
    if (!assertRange(res, range.from, range.to)) return;
    res.json(await buildNetProfit(range.from, range.to));
  } catch (e) { next(e); }
});

router.get('/reports/net-profit/pdf', requirePerm('report.net-profit.export', 'report.net-profit.view'), async (req, res, next) => {
  try {
    const range = monthRange(req);
    if (!assertRange(res, range.from, range.to)) return;
    const data = await buildNetProfit(range.from, range.to);
    const k = data.kpis;
    const kv = (label, value) => [label, value];
    sendHtml(res, reportHtml({
      title: 'Net Profit Report',
      meta: [`Period: ${data.date_range.from} to ${data.date_range.to}`],
      tables: [{
        title: 'Profit & Loss Summary',
        headers: ['Item', 'Amount'],
        rows: [
          kv('Gross Sales', k.gross_sales), kv('Total Discounts', k.total_discounts),
          kv('Total Taxes', k.total_taxes), kv('Invoiced Sales', k.invoiced_sales),
          kv('Returns Amount', k.returns_amount), kv('Net Sales', k.net_sales),
          kv('Cost of Goods Sold', k.cost_of_goods_sold), kv('Gross Profit', k.gross_profit),
          kv('Gross Margin %', k.gross_margin_pct), kv('Total Expenses', k.total_expenses),
          kv('Net Profit', k.net_profit), kv('Net Margin %', k.net_margin_pct),
        ],
      }, {
        title: 'Expenses by Category',
        headers: ['Category', 'Code', 'Count', 'Total Amount', '% of Expenses'],
        rows: data.expenses_by_category.map((c) => [c.category_name, c.category_code, c.count, c.total_amount, c.percentage]),
        footer: ['TOTAL', '', '', k.total_expenses, ''],
      }],
    }));
  } catch (e) { next(e); }
});

// ---------- Tax Return ----------
router.get('/reports/tax-return', requirePerm('report.net-profit.view', 'report.sale-detail.view', 'report.purchase-detail.view', 'account.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const taxScope = req.query.tax_scope === 'taxable_only' ? 'taxable_only' : 'all';
    const data = await buildTaxReturn(range.from, range.to, taxScope);
    const opts = pageOpts(req);
    res.json({
      ...data,
      output_register: paginate(req, data.output_register.length, data.output_register.slice(opts.offset, opts.offset + opts.perPage), opts.perPage, opts.page),
      input_register: paginate(req, data.input_register.length, data.input_register.slice(opts.offset, opts.offset + opts.perPage), opts.perPage, opts.page),
    });
  } catch (e) { next(e); }
});

router.get('/reports/tax-return/pdf', requirePerm('report.net-profit.export', 'report.net-profit.view', 'report.sale-detail.view', 'account.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const taxScope = req.query.tax_scope === 'taxable_only' ? 'taxable_only' : 'all';
    const data = await buildTaxReturn(range.from, range.to, taxScope);
    const s = data.summary;
    const kv = (label, value) => [label, value];
    sendHtml(res, reportHtml({
      title: 'Statutory Tax Return',
      meta: [`Period: ${data.period.from} to ${data.period.to}`, `Tax scope: ${taxScope}`, `Status: ${s.status}`],
      tables: [{
        title: 'Summary',
        headers: ['Item', 'Amount'],
        rows: [
          kv('Taxable Sales Base', s.taxable_sales_base), kv('Exempt Sales Base', s.exempt_sales_base),
          kv('Output Tax Collected', s.output_tax_collected), kv('Sale Returns Tax Reversed', s.sale_returns_tax_reversed),
          kv('Net Output Tax', s.net_output_tax), kv('Taxable Purchases Base', s.taxable_purchases_base),
          kv('Exempt Purchases Base', s.exempt_purchases_base), kv('Input Tax Paid', s.input_tax_paid),
          kv('Purchase Returns Tax Reversed', s.purchase_returns_tax_reversed), kv('Net Input Tax', s.net_input_tax),
          kv('Tax Challans Paid', s.tax_challans_paid), kv('Net Tax Before Challan', s.net_tax_before_challan),
          kv('Net Tax Payable', s.net_tax_payable),
        ],
      }, {
        title: 'Output Tax Register (Sales)',
        headers: ['Doc', 'Posted #', 'Date', 'Party', 'Tax %', 'Taxable Amount', 'Tax Amount', 'Invoice Total'],
        rows: data.output_register.slice(0, PDF_MAX_ROWS).map((r) => [r.id, r.posted_number, r.date, r.party_name, r.tax_percentage, r.taxable_amount, r.tax_amount, r.invoice_total]),
      }, {
        title: 'Input Tax Register (Purchases)',
        headers: ['Doc', 'Posted #', 'Date', 'Party', 'Tax %', 'Taxable Amount', 'Tax Amount', 'Invoice Total'],
        rows: data.input_register.slice(0, PDF_MAX_ROWS).map((r) => [r.id, r.posted_number, r.date, r.party_name, r.tax_percentage, r.taxable_amount, r.tax_amount, r.invoice_total]),
      }, {
        title: 'Rate Breakdown',
        headers: ['Rate %', 'Sales Docs', 'Sales Base', 'Output Tax', 'Purchase Docs', 'Purchase Base', 'Input Tax'],
        rows: data.rate_breakdown.map((r) => [r.rate, r.sales_docs, r.sales_base, r.output_tax, r.purchase_docs, r.purchase_base, r.input_tax]),
      }],
      note: truncatedNote(Math.max(data.output_register.length, data.input_register.length), PDF_MAX_ROWS),
    }));
  } catch (e) { next(e); }
});

// ---------- Financial Statements (pdf-only) ----------
router.get('/reports/financial-statements/pdf', requirePerm('report.net-profit.export', 'report.net-profit.view', 'account.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const trialBalance = await buildTrialBalance(range.from, range.to);
    const balanceSheet = await buildBalanceSheet(range.to);
    const missingNote = trialBalance.chart_of_accounts_missing
      ? 'Note: the chart_of_accounts / journal_entries / accounts tables do not exist in the Node database yet, so the trial balance has no chart rows and the balance sheet is empty. Operational metrics that can be computed from existing tables are shown below; the full statements activate automatically once the accounting tables are added.'
      : null;
    const ops = trialBalance.operational_metrics;
    sendHtml(res, reportHtml({
      title: 'Financial Statements',
      meta: [`Period: ${range.from} to ${range.to}`, `As of: ${range.to}`],
      tables: [{
        title: 'Trial Balance',
        headers: ['Code', 'Account', 'Type', 'Opening', 'Debit', 'Credit', 'Balance', 'Side'],
        rows: trialBalance.rows.map((r) => [r.code, r.name, r.account_type, r.opening_balance, r.debit, r.credit, r.net_balance, r.balance_side]),
        footer: ['TOTAL', '', '', '', trialBalance.total_debit, trialBalance.total_credit, '', trialBalance.is_balanced ? 'Balanced' : `Diff ${trialBalance.difference}`],
      }, {
        title: 'Balance Sheet — Assets',
        headers: ['Code', 'Account', 'Amount'],
        rows: balanceSheet.assets.map((a) => [a.code, a.name, a.amount]),
        footer: ['TOTAL ASSETS', '', balanceSheet.total_assets],
      }, {
        title: 'Balance Sheet — Liabilities',
        headers: ['Code', 'Account', 'Amount'],
        rows: balanceSheet.liabilities.map((l) => [l.code, l.name, l.amount]),
        footer: ['TOTAL LIABILITIES', '', balanceSheet.total_liabilities],
      }, {
        title: 'Balance Sheet — Equity',
        headers: ['Code', 'Account', 'Amount'],
        rows: balanceSheet.equity.map((e) => [e.code, e.name, e.amount]),
        footer: ['TOTAL EQUITY', '', balanceSheet.total_equity],
      }, {
        title: 'Operational Metrics (from existing tables)',
        headers: ['Metric', 'Amount'],
        rows: [
          ['Cash & Banks', ops.cash_and_banks],
          ['Accounts Receivable', ops.accounts_receivable],
          ['Accounts Payable', ops.accounts_payable],
          ['Inventory Valuation', ops.inventory_valuation],
          ['Output Tax Payable', ops.output_tax_payable],
          ['Input Tax Receivable', ops.input_tax_receivable],
          ['Gross Sales (period)', ops.gross_sales],
          ['Sales Discounts (period)', ops.sales_discounts],
          ['Sales Returns (period)', ops.sales_returns],
          ['Cost of Goods Sold (period)', ops.period_cogs],
          ['Inventory Shrinkage (period)', ops.period_shrinkage],
          ['Operating Expenses (period)', ops.period_expenses],
          ['Period Net Income', balanceSheet.period_net_income],
          ['Balance Sheet Balanced', balanceSheet.is_balanced ? 'Yes' : 'No'],
        ],
      }],
      note: missingNote,
    }));
  } catch (e) { next(e); }
});

// Exported for the Perf Batch 4 equivalence test (old O(n^2) algorithm
// vs FIFO pointer on synthetic data). Not used by other routes.
router._buildPartyAging = buildPartyAging;
router._buildOutstandingAging = buildOutstandingAging;

module.exports = router;

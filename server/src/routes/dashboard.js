// Dashboard routes — mirrors Laravel DashboardController.
const express = require('express');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { todayStr, isCalendarDate, validationError } = require('../helpers');
const advanceTax = require('../services/advanceTax');
const { getOrBuildDashboard } = require('../services/dashboardCache');

const router = express.Router();
router.use(authMiddleware);

function parseRange(req) {
  const today = todayStr();
  const from = req.query.date_from ? String(req.query.date_from).slice(0, 10) : today;
  const to = req.query.date_to ? String(req.query.date_to).slice(0, 10) : today;
  const errors = {};
  if (!isCalendarDate(from)) errors.date_from = ['The date from is not a valid date.'];
  if (!isCalendarDate(to)) errors.date_to = ['The date to is not a valid date.'];
  if (!Object.keys(errors).length && to < from) {
    errors.date_to = ['The date to must be a date after or equal to date from.'];
  }
  if (Object.keys(errors).length) {
    const e = new Error('The given data was invalid.');
    e.status = 422; e.body = { message: e.message, errors };
    throw e;
  }
  return { from, to, toEnd: `${to} 23:59:59` };
}
function monthStartStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`;
}
function addMonthsStr(months) {
  const d = new Date();
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const dashPerms = ['sale-invoice.view', 'purchase-invoice.view', 'report.sale-detail.view', 'report.purchase-detail.view', 'report.cost-of-sale.view'];
const NOT_REVERSED = `(status IS NULL OR status != 'reversed')`;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// Day-mimic fix: Paid/Dues (and Received/Dues) are money actually
// settled vs still owed on the period's invoices, NOT the full totals
// of Debit vs Credit invoices. A 648.48 Credit purchase paid 500 is
// Paid 500 / Dues 148.48 (was Paid 0 / Dues 648.48). Settled is capped
// at the bill (excess is party credit, not paid-on-this-bill); a legacy
// Debit invoice with 0 paid/received was settled in full at the counter.
const SALE_SETTLED = `CASE WHEN COALESCE(invoice_type, 'debit') = 'debit' AND COALESCE(total_receive, 0) <= 0 THEN COALESCE(total, 0)
  WHEN COALESCE(total_receive, 0) >= COALESCE(total, 0) THEN COALESCE(total, 0)
  WHEN COALESCE(total_receive, 0) <= 0 THEN 0 ELSE total_receive END`;
const PURCHASE_SETTLED = `CASE WHEN COALESCE(invoice_type, 'debit') = 'debit' AND COALESCE(total_paid, 0) <= 0 THEN COALESCE(total_amount, 0)
  WHEN COALESCE(total_paid, 0) >= COALESCE(total_amount, 0) THEN COALESCE(total_amount, 0)
  WHEN COALESCE(total_paid, 0) <= 0 THEN 0 ELSE total_paid END`;

async function advanceTaxTotals(from, to) {
  await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
  const [[row]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN direction = 'collected' AND mode = 'charge'
         THEN amount ELSE 0 END), 0) AS collected,
       COALESCE(SUM(CASE WHEN direction = 'collected' AND mode = 'absorb'
         THEN amount ELSE 0 END), 0) AS absorbed,
       COALESCE(SUM(CASE WHEN direction = 'paid' THEN amount ELSE 0 END), 0) AS paid
     FROM advance_tax_entries WHERE entry_date BETWEEN ? AND ?`,
    [from, to]).catch(() => [[{ collected: 0, absorbed: 0, paid: 0 }]]);
  return {
    advance_tax_collected: r2(row?.collected),
    advance_tax_absorbed: r2(row?.absorbed),
    advance_tax_paid: r2(row?.paid),
  };
}

async function buildSummaryPayload(from, to, totalsOnly = false) {
  const toEnd = `${to} 23:59:59`;
  const advTotals = await advanceTaxTotals(from, to);
  if (totalsOnly) {
    const [[s]] = await pool.query(
      `SELECT COALESCE(SUM(total),0) AS total,
              COALESCE(SUM(CASE WHEN invoice_type='credit' THEN total ELSE 0 END),0) AS credit_total,
              COALESCE(SUM(${SALE_SETTLED}),0) AS settled
       FROM sale_invoices WHERE date BETWEEN ? AND ? AND ${NOT_REVERSED}`,
      [from, toEnd]
    );
    const [[p]] = await pool.query(
      `SELECT COALESCE(SUM(total_amount),0) AS total,
              COALESCE(SUM(CASE WHEN invoice_type='credit' THEN total_amount ELSE 0 END),0) AS credit_total,
              COALESCE(SUM(${PURCHASE_SETTLED}),0) AS settled
       FROM purchase_invoices
       WHERE ((posted_date BETWEEN ? AND ?) OR (posted_date IS NULL AND created_at BETWEEN ? AND ?))
         AND ${NOT_REVERSED}`,
      [from, toEnd, from, toEnd]
    );
    const [[sr]] = await pool.query(
      'SELECT COALESCE(SUM(total),0) AS v FROM sale_returns WHERE date BETWEEN ? AND ?', [from, toEnd]);
    const [[pr]] = await pool.query(
      'SELECT COALESCE(SUM(total),0) AS v FROM purchase_returns WHERE date BETWEEN ? AND ?', [from, toEnd]);
    const salesTotal = Number(s.total), salesCredit = Number(s.credit_total);
    const purchasesTotal = Number(p.total), purchasesCredit = Number(p.credit_total);
    const saleReturnsTotal = Number(sr.v), purchaseReturnsTotal = Number(pr.v);
    return {
      totals: {
        sales: r2(salesTotal), purchases: r2(purchasesTotal),
        sale_returns: r2(saleReturnsTotal), purchase_returns: r2(purchaseReturnsTotal),
        net_sales: r2(salesTotal - saleReturnsTotal),
        sales_credit: r2(salesCredit), sales_debit: r2(salesTotal - salesCredit),
        purchases_credit: r2(purchasesCredit), purchases_debit: r2(purchasesTotal - purchasesCredit),
        sales_received: r2(s.settled), sales_due: r2(salesTotal - Number(s.settled || 0)),
        purchases_paid: r2(p.settled), purchases_due: r2(purchasesTotal - Number(p.settled || 0)),
        ...advTotals,
      },
      series: { sales: [], purchases: [], sale_returns: [], purchase_returns: [] },
    };
  }

  const [salesRows] = await pool.query(
    `SELECT DATE(date) AS date, COALESCE(SUM(total),0) AS value,
            COALESCE(SUM(CASE WHEN invoice_type='credit' THEN total ELSE 0 END),0) AS credit_value,
            COALESCE(SUM(${SALE_SETTLED}),0) AS settled_value
     FROM sale_invoices WHERE date BETWEEN ? AND ? AND ${NOT_REVERSED}
     GROUP BY DATE(date) ORDER BY date`,
    [from, toEnd]
  );
  const [purchaseRows] = await pool.query(
    `SELECT DATE(COALESCE(posted_date, created_at)) AS date, COALESCE(SUM(total_amount),0) AS value,
            COALESCE(SUM(CASE WHEN invoice_type='credit' THEN total_amount ELSE 0 END),0) AS credit_value,
            COALESCE(SUM(${PURCHASE_SETTLED}),0) AS settled_value
     FROM purchase_invoices
     WHERE ((posted_date BETWEEN ? AND ?) OR (posted_date IS NULL AND created_at BETWEEN ? AND ?))
       AND ${NOT_REVERSED}
     GROUP BY DATE(COALESCE(posted_date, created_at)) ORDER BY date`,
    [from, toEnd, from, toEnd]
  );
  const [saleReturnRows] = await pool.query(
    `SELECT DATE(date) AS date, COALESCE(SUM(total),0) AS value FROM sale_returns
     WHERE date BETWEEN ? AND ? GROUP BY DATE(date) ORDER BY date`, [from, toEnd]);
  const [purchaseReturnRows] = await pool.query(
    `SELECT DATE(date) AS date, COALESCE(SUM(total),0) AS value FROM purchase_returns
     WHERE date BETWEEN ? AND ? GROUP BY DATE(date) ORDER BY date`, [from, toEnd]);

  const sum = (rows, k) => rows.reduce((a, r) => a + Number(r[k] || 0), 0);
  const salesTotal = sum(salesRows, 'value'), salesCredit = sum(salesRows, 'credit_value');
  const purchasesTotal = sum(purchaseRows, 'value'), purchasesCredit = sum(purchaseRows, 'credit_value');
  const salesSettled = sum(salesRows, 'settled_value');
  const purchasesSettled = sum(purchaseRows, 'settled_value');
  const saleReturnsTotal = sum(saleReturnRows, 'value'), purchaseReturnsTotal = sum(purchaseReturnRows, 'value');
  // Lane A (2026-12-12): DATE(...) comes back as a JS Date on MySQL
  // (mysql2 default) but a 'YYYY-MM-DD' string on SQLite. The old
  // String(r.date).slice(0, 10) turned a MySQL Date into "Sat Dec 12",
  // which never matched the frontend's ISO scaffold keys — totals
  // showed purchases while the chart plotted only the scaffold zeros.
  // Always emit ISO YYYY-MM-DD (local calendar day for Date values).
  const seriesDate = (d) => {
    if (d instanceof Date) {
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }
    return String(d).slice(0, 10);
  };
  const series = (rows) => rows.map((r) => ({ date: seriesDate(r.date), value: r2(r.value) }));

  return {
    totals: {
      sales: r2(salesTotal), purchases: r2(purchasesTotal),
      sale_returns: r2(saleReturnsTotal), purchase_returns: r2(purchaseReturnsTotal),
      net_sales: r2(salesTotal - saleReturnsTotal),
      sales_credit: r2(salesCredit), sales_debit: r2(salesTotal - salesCredit),
      purchases_credit: r2(purchasesCredit), purchases_debit: r2(purchasesTotal - purchasesCredit),
      sales_received: r2(salesSettled), sales_due: r2(salesTotal - salesSettled),
      purchases_paid: r2(purchasesSettled), purchases_due: r2(purchasesTotal - purchasesSettled),
      ...advTotals,
    },
    series: {
      sales: series(salesRows), purchases: series(purchaseRows),
      sale_returns: series(saleReturnRows), purchase_returns: series(purchaseReturnRows),
    },
  };
}

async function buildInvoiceCounts() {
  const [[c]] = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM sale_invoices WHERE status IS NULL OR status != 'reversed') AS sale_invoices,
       (SELECT COUNT(*) FROM purchase_invoices WHERE status IS NULL OR status != 'reversed') AS purchase_invoices`
  );
  const sale = Number(c.sale_invoices), purchase = Number(c.purchase_invoices);
  return { sale_invoices: sale, purchase_invoices: purchase, total: sale + purchase };
}


async function buildSalesByCategory(from, to) {
  const [rows] = await pool.query(
    `SELECT COALESCE(c.name, 'Uncategorized') AS category,
            COALESCE(c.name, 'Uncategorized') AS name,
            COALESCE(SUM(COALESCE(sii.sub_total, sii.quantity * sii.price, 0)), 0) AS value,
            COALESCE(SUM(COALESCE(sii.sub_total, sii.quantity * sii.price, 0)), 0) AS revenue
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     JOIN products p ON p.id = sii.product_id
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE si.date BETWEEN ? AND ? AND (si.status IS NULL OR si.status != 'reversed')
     GROUP BY c.name ORDER BY value DESC LIMIT 10`,
    [from, `${to} 23:59:59`]
  );
  return { data: rows.map((r) => ({ ...r, value: r2(r.value), revenue: r2(r.revenue) })) };
}

async function buildSalesByBrands(from, to) {
  const [rows] = await pool.query(
    `SELECT COALESCE(br.name, 'No Brand') AS brand, SUM(sii.sub_total) AS revenue
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     JOIN products p ON p.id = sii.product_id
     LEFT JOIN brands br ON br.id = p.brand_id
     WHERE si.date BETWEEN ? AND ? AND (si.status IS NULL OR si.status != 'reversed')
     GROUP BY br.name ORDER BY revenue DESC LIMIT 5`,
    [from, `${to} 23:59:59`]
  );
  return rows.map((r) => ({ brand: r.brand, revenue: r2(r.revenue) }));
}

async function buildTopProducts(from, to, limit = 10) {
  const [rows] = await pool.query(
    `SELECT p.id, p.name AS product_name, SUM(sii.quantity) AS total_sold, SUM(sii.sub_total) AS revenue
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     JOIN products p ON p.id = sii.product_id
     WHERE si.date BETWEEN ? AND ? AND (si.status IS NULL OR si.status != 'reversed')
     GROUP BY p.id, p.name ORDER BY total_sold DESC LIMIT ?`,
    [from, `${to} 23:59:59`, limit]
  );
  return rows.map((r) => ({ ...r, total_sold: Number(r.total_sold), revenue: r2(r.revenue) }));
}

async function buildKpiMetrics(from, to) {
  const today = todayStr();
  const [[ps]] = await pool.query(
    `SELECT COUNT(*) AS active_products, COALESCE(SUM(quantity),0) AS stock_units,
      COALESCE(SUM(CASE WHEN COALESCE(quantity,0) > 0 THEN quantity ELSE 0 END * CASE WHEN COALESCE(avg_price,0) > 0 THEN avg_price WHEN COALESCE(unit_purchase_price,0) > 0 THEN unit_purchase_price WHEN COALESCE(pack_purchase_price,0) > 0 AND COALESCE(pack_size,0) > 0 THEN (pack_purchase_price * 1.0 / pack_size) ELSE 0 END),0) AS stock_value
     FROM products`
  );
  const threeMonthsOut = addMonthsStr(3);
  const [[counts]] = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM suppliers) AS suppliers,
       (SELECT COUNT(*) FROM customers) AS customers,
       (SELECT COUNT(*) FROM brands) AS brands,
       (SELECT COUNT(*) FROM categories) AS categories,
       (SELECT COUNT(*) FROM users) AS users,
       (SELECT COUNT(*) FROM stock_adjustments) AS stock_adjustments,
       (SELECT COUNT(*) FROM user_demands WHERE status = 'pending') AS pending_demands,
       (SELECT COUNT(*) FROM batches b WHERE b.expiry_date IS NOT NULL AND b.quantity > 0 AND b.expiry_date > ? AND b.expiry_date <= ?) AS near_expiry`,
    [today, threeMonthsOut]
  );
  const [[ls]] = await pool.query(
    `SELECT COUNT(*) AS n FROM products p
     WHERE EXISTS (SELECT 1 FROM purchase_invoice_items pii WHERE pii.product_id = p.id)
       AND p.quantity IS NOT NULL AND COALESCE(p.pack_size, 0) > 0 AND p.quantity < p.pack_size`
  );
  let expected = null;
  try {
    // Expected = still-to-receive value on OPEN orders in range:
    // received/cancelled orders and already-received units are not
    // expected spend. Remaining nets linked purchase-invoice receipts.
    const [[eo]] = await pool.query(
      `SELECT COALESCE(SUM(
          CASE WHEN poi.ordered_quantity - COALESCE(rec.received_qty, 0) > 0 THEN poi.ordered_quantity - COALESCE(rec.received_qty, 0) ELSE 0 END
          * poi.unit_purchase_price
          * (1 - COALESCE(poi.item_discount_percentage, 0) / 100.0)
        ), 0) AS v
       FROM purchase_orders po
       JOIN purchase_order_items poi ON poi.purchase_order_id = po.id
       LEFT JOIN (
         SELECT pii.purchase_order_item_id, SUM(pii.unit_quantity) AS received_qty
           FROM purchase_invoice_items pii
           JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
          WHERE (pi.status IS NULL OR pi.status != 'reversed')
            AND pii.purchase_order_item_id IS NOT NULL
          GROUP BY pii.purchase_order_item_id
       ) rec ON rec.purchase_order_item_id = poi.id
       WHERE po.date BETWEEN ? AND ?
         AND po.status IN ('ordered', 'partially_received')`,
      [from, `${to} 23:59:59`]
    );
    expected = r2(eo.v);
  } catch { expected = null; }
  return {
    active_products: Number(ps.active_products),
    customers: Number(counts.customers),
    suppliers: Number(counts.suppliers),
    brands: Number(counts.brands),
    categories: Number(counts.categories),
    users: Number(counts.users),
    near_expiry: Number(counts.near_expiry),
    low_stock: Number(ls.n),
    stock_adjustments: Number(counts.stock_adjustments),
    pending_demands: Number(counts.pending_demands),
    stock_units: Number(ps.stock_units),
    stock_value: r2(ps.stock_value),
    expected_orders_amount: expected,
  };
}

// GET /api/dashboard/overview — consolidated payload for native-windows-app Dashboard.jsx
router.get('/overview', requirePerm(...dashPerms), async (req, res, next) => {
  try {
    const { from, to } = parseRange(req);
    const prevFrom = req.query.prev_from ? String(req.query.prev_from).slice(0, 10) : null;
    const prevTo = req.query.prev_to ? String(req.query.prev_to).slice(0, 10) : null;
    if ((prevFrom && !isCalendarDate(prevFrom)) || (prevTo && !isCalendarDate(prevTo))
      || (prevFrom && prevTo && prevTo < prevFrom)) {
      return validationError(res, { prev_to: ['The previous period dates are not valid.'] });
    }
    const topLimit = Math.max(1, Math.min(parseInt(req.query.top_limit, 10) || 6, 100));
    const includeCounts = req.query.include_invoice_counts !== '0' && req.query.include_invoice_counts !== 'false';

    const payload = await getOrBuildDashboard(
      `overview|${from}|${to}|${prevFrom || ''}|${prevTo || ''}|${topLimit}|${includeCounts ? 1 : 0}`,
      async () => {
    const [summary, prevSummary, kpi_metrics, top_products, sales_by_brands, invoice_counts] = await Promise.all([
      buildSummaryPayload(from, to, false),
      (prevFrom && prevTo) ? buildSummaryPayload(prevFrom, prevTo, true) : Promise.resolve(null),
      buildKpiMetrics(from, to),
      buildTopProducts(from, to, topLimit),
      buildSalesByBrands(from, to),
      includeCounts ? buildInvoiceCounts() : Promise.resolve(null),
    ]);

    return {
      summary,
      prev_totals: prevSummary ? prevSummary.totals : null,
      kpi_metrics,
      top_products,
      sales_by_brands,
      invoice_counts,
    };
      }
    );
    return res.json(payload);
  } catch (e) { next(e); }
});

// GET /api/dashboard/summary
router.get('/summary', requirePerm(...dashPerms), async (req, res, next) => {
  try {
    const { from, to } = parseRange(req);
    const totalsOnly = req.query.totals_only === 'true' || req.query.totals_only === '1';
    return res.json(await getOrBuildDashboard(
      `summary|${from}|${to}|${totalsOnly ? 1 : 0}`,
      () => buildSummaryPayload(from, to, totalsOnly)
    ));
  } catch (e) { next(e); }
});

// GET /api/dashboard/near-expiry
router.get('/near-expiry', requirePerm('product.view', 'report.near-expiry-product.view'), async (req, res, next) => {
  try {
    let months = parseInt(req.query.months, 10) || 3;
    if (![1, 3, 6, 12, 18].includes(months)) months = 3;
    const supplierId = req.query.supplier_id;
    const brandId = req.query.brand_id;
    const today = todayStr();
    const to = addMonthsStr(months);
    const params = [today, to];
    let sql = `SELECT b.id AS batch_id, b.batch_number, b.expiry_date, b.quantity,
        p.id AS product_id, p.product_code, p.name AS product_name, p.supplier_id, p.brand_id,
        COALESCE(s.name, '') AS supplier_name, COALESCE(br.name, '') AS brand_name
      FROM batches b
      JOIN products p ON p.id = b.product_id
      LEFT JOIN suppliers s ON s.id = p.supplier_id
      LEFT JOIN brands br ON br.id = p.brand_id
      WHERE b.expiry_date IS NOT NULL AND b.expiry_date BETWEEN ? AND ? AND b.quantity > 0`;
    if (supplierId) { sql += ' AND p.supplier_id = ?'; params.push(supplierId); }
    if (brandId) { sql += ' AND p.brand_id = ?'; params.push(brandId); }
    sql += ' ORDER BY b.expiry_date LIMIT 1000';
    const [rows] = await pool.query(sql, params);
    res.json({ months, from: today, to, rows });
  } catch (e) { next(e); }
});

// GET /api/dashboard/near-expiry/filters
router.get('/near-expiry/filters', requirePerm('product.view', 'report.near-expiry-product.view'), async (req, res, next) => {
  try {
    const [suppliers] = await pool.query('SELECT id, name FROM suppliers ORDER BY name');
    const [brands] = await pool.query('SELECT id, name FROM brands ORDER BY name');
    res.json({ suppliers, brands });
  } catch (e) { next(e); }
});

// GET /api/dashboard/invoice-counts
router.get('/invoice-counts', requirePerm('sale-invoice.view', 'purchase-invoice.view', 'report.sale-detail.view', 'report.purchase-detail.view'), async (req, res, next) => {
  try {
    res.json(await getOrBuildDashboard('invoice-counts', buildInvoiceCounts));
  } catch (e) { next(e); }
});

// GET /api/dashboard/sales-by-category
router.get('/sales-by-category', requirePerm('sale-invoice.view', 'report.sale-detail.view', 'report.cost-of-sale.view'), async (req, res, next) => {
  try {
    const { from, to } = parseRange({ query: { date_from: req.query.date_from || monthStartStr(), date_to: req.query.date_to || todayStr() } });
    res.json(await getOrBuildDashboard(
      `sales-by-category|${from}|${to}`, () => buildSalesByCategory(from, to)));
  } catch (e) { next(e); }
});

// GET /api/dashboard/sales-by-brands
router.get('/sales-by-brands', requirePerm('sale-invoice.view', 'report.sale-detail.view', 'report.cost-of-sale.view'), async (req, res, next) => {
  try {
    const { from, to } = parseRange({ query: { date_from: req.query.date_from || monthStartStr(), date_to: req.query.date_to || todayStr() } });
    const data = await getOrBuildDashboard(
      `sales-by-brands|${from}|${to}`, () => buildSalesByBrands(from, to));
    res.json({ data });
  } catch (e) { next(e); }
});

// GET /api/dashboard/top-products
router.get('/top-products', requirePerm('sale-invoice.view', 'report.sale-detail.view', 'report.cost-of-sale.view'), async (req, res, next) => {
  try {
    const { from, to } = parseRange({ query: { date_from: req.query.date_from || monthStartStr(), date_to: req.query.date_to || todayStr() } });
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 10, 100));
    const data = await getOrBuildDashboard(
      `top-products|${from}|${to}|${limit}`, () => buildTopProducts(from, to, limit));
    res.json({ data });
  } catch (e) { next(e); }
});

// GET /api/dashboard/kpi-metrics
router.get('/kpi-metrics', requirePerm('product.view', 'sale-invoice.view', 'purchase-invoice.view', 'customer.view', 'supplier.view', 'user.view', 'report.current-stock.view'), async (req, res, next) => {
  try {
    const { from, to } = parseRange(req);
    res.json(await getOrBuildDashboard(
      `kpi-metrics|${from}|${to}`, () => buildKpiMetrics(from, to)));
  } catch (e) { next(e); }
});

module.exports = router;

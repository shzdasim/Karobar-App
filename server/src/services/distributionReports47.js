// Missing-features Modules 4-7 (proposal rows 4-7): Sales Matrix,
// Bonus & Hidden Discount true cost, Period Comparison, Retail vs
// Wholesale picture. READ-ONLY reports: no stock, no money posting,
// retail counter never touched. Distribution add-on + mode gated at
// the route (same as Group Reports).
//
// DEFINITIONS (test-pinned, shown on every screen/print):
// - Sale line net value = line sub_total minus its share of the bill
//   discount (discount_amount shared pro-rata by sub_total, exactly
//   like Group Reports item dimensions). Tax is never inside net.
// - Return value = the return document total, shared pro-rata over
//   its lines, so matrix/mode cells sum to invoice + return headers
//   to the paisa: Net = Gross - Item Discount - Bill Discount
//   - Sale Returns; Net + Tax = invoice totals (rounding aside).
// - Qty = paid units - returned units. Bonus (free) units are their
//   own column, never inside paid qty or value.
// - COGS = (paid + bonus) x cost snapshot at sale (fallback product
//   average/purchase cost, flagged estimated) - returned x cost.
//   Same expression as Group Reports profit.
// - Company of a product = brand -> company link (Not Set bucket
//   when unlinked, visible, never dropped). Town/zone/block/
//   salesman/customer type read the invoice snapshot; a return reads
//   its original invoice snapshot (Not Set when unlinked).
// - Recovery = customer payments posted in the period, credit notes
//   excluded (same as Recovery day-wise).
// - Scheme true cost: bonus valued at cost AND at trade/retail,
//   scheme discount, extra (hidden) counter discount on scheme
//   lines, late discount. Bonus cost already sits inside COGS, so
//   margin truth never subtracts it twice (see schemeCostReport).
'use strict';

const { pool } = require('../db');
const { todayStr, isCalendarDate } = require('../helpers');
const { buildXlsx } = require('./xlsxWriter');

const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const r3 = (v) => Math.round(n(v) * 1000) / 1000;
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
const NOT_SET = 'Not Set';

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
function fail(status, message, errors) {
  const e = new Error(message);
  e.status = status;
  e.body = { message, ...(errors ? { errors } : {}) };
  throw e;
}
const vfail = (field, message) => fail(422, message, { [field]: [message] });
const cleanDate = (v, fallback = todayStr()) => {
  const s = v ? String(v).slice(0, 10) : fallback;
  return isCalendarDate(s) ? s : null;
};
const cleanId = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const x = Number(v);
  return Number.isInteger(x) && x > 0 ? x : NaN;
};
const cleanStr = (v, max = 255) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s.slice(0, max);
};

// ---- Permissions (proposal rows 4-7) ----
const REPORTS47_PERMISSIONS = [
  'reports.matrix', 'reports.scheme_cost',
  'reports.compare', 'reports.mode_picture',
];
let schemaReady = null;
function ensureReports47Schema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const name of REPORTS47_PERMISSIONS) {
        try {
          await pool.query(
            "INSERT IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')", [name]);
        } catch (_) { /* permissions absent on bare DB */ }
      }
      try {
        await pool.query(
          `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT p.id, r.id FROM permissions p, roles r
            WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
              AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
              AND p.name IN (${REPORTS47_PERMISSIONS.map(() => '?').join(', ')})`,
          REPORTS47_PERMISSIONS);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// ---- Pure helpers (unit-tested) ----
// Variance: absolute + %; % is null (shown "—") when previous is 0.
function variance(current, previous) {
  const cur = r2(current); const prev = r2(previous);
  return {
    current: cur, previous: prev, change: r2(cur - prev),
    change_percent: prev === 0 ? null : r2(((cur - prev) / Math.abs(prev)) * 100),
  };
}

// Period presets. week = Monday..Sunday containing the anchor,
// month/quarter = calendar period containing the anchor; previous =
// the calendar period before it. custom = from..to vs the equal
// length period immediately before (leap/month lengths exact by
// calendar arithmetic, never 30-day guesses).
function periodRanges({ preset = 'month', anchor = null, from = null, to = null } = {}) {
  const a = cleanDate(anchor) || todayStr();
  if (preset === 'custom') {
    const f = cleanDate(from, null); const t = cleanDate(to, null);
    if (!f || !t) vfail('from', 'Choose both dates for a custom period.');
    if (f > t) vfail('from', 'The from date must be on or before the to date.');
    const len = daysBetween(f, t) + 1;
    return {
      preset, label: `${f} to ${t}`,
      current: { from: f, to: t },
      previous: { from: addDays(f, -len), to: addDays(f, -1) },
    };
  }
  const [y, m] = a.split('-').map(Number);
  const fmt = (yy, mm, dd) => `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  const monthEnd = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  if (preset === 'week') {
    const dow = new Date(`${a}T00:00:00Z`).getUTCDay(); // 0 Sun
    const monday = addDays(a, -((dow + 6) % 7));
    const sunday = addDays(monday, 6);
    return {
      preset, label: `Week ${monday} to ${sunday}`,
      current: { from: monday, to: sunday },
      previous: { from: addDays(monday, -7), to: addDays(monday, -1) },
    };
  }
  if (preset === 'quarter') {
    const qStartMonth = Math.floor((m - 1) / 3) * 3 + 1;
    const cur = { from: fmt(y, qStartMonth, 1), to: fmt(y, qStartMonth + 2, monthEnd(y, qStartMonth + 2)) };
    const pm = qStartMonth - 3;
    const py = pm < 1 ? y - 1 : y;
    const pmm = pm < 1 ? pm + 12 : pm;
    return {
      preset, label: `Quarter ${cur.from} to ${cur.to}`,
      current: cur,
      previous: { from: fmt(py, pmm, 1), to: fmt(py, pmm + 2, monthEnd(py, pmm + 2)) },
    };
  }
  if (preset !== 'month') vfail('preset', 'Period must be Week, Month, Quarter or Custom.');
  const cur = { from: fmt(y, m, 1), to: fmt(y, m, monthEnd(y, m)) };
  const pm = m === 1 ? 12 : m - 1;
  const py = m === 1 ? y - 1 : y;
  return {
    preset, label: `Month ${cur.from} to ${cur.to}`,
    current: cur,
    previous: { from: fmt(py, pm, 1), to: fmt(py, pm, monthEnd(py, pm)) },
  };
}

// Urdu headings (toggle): headings only, digits stay English.
const URDU_HEADINGS = {
  product: 'پروڈکٹ', customer: 'کسٹمر', company: 'کمپنی', qty: 'مقدار',
  value: 'قیمت', bonus: 'بونس', last_date: 'آخری تاریخ', total: 'کل',
  scheme: 'اسکیم', discount: 'رعایت', hidden_discount: 'اضافی رعایت',
  late_discount: 'لیٹ رعایت', net_rate: 'اصل ریٹ', margin: 'منافع',
  metric: 'تفصیل', current: 'اس دور میں', previous: 'پچھلے دور میں',
  change: 'فرق', mode: 'قسم', bills: 'بل', returns: 'واپسی',
  due: 'بقایا', credit_bills: 'ادھار بل', period: 'دورانیہ',
  rest_due: 'باقی بونس', cost: 'لاگت', retail_value: 'ریٹیل قیمت',
  true_cost: 'اصل لاگت', profit: 'منافع', sales: 'فروخت',
  purchase: 'خریداری', recovery: 'وصولی',
};
const heading = (key, label, urdu) => (urdu && URDU_HEADINGS[key] ? URDU_HEADINGS[key] : label);

// ---- Shared SQL fragments ----
const COST_EXPR = `COALESCE(sii.cost_price_snapshot,
  CASE WHEN COALESCE(p.avg_price, 0) > 0 THEN p.avg_price
       ELSE COALESCE(p.unit_purchase_price, 0) END)`;
const LINE_NET_EXPR = `(sii.sub_total - CASE
  WHEN (si.gross_amount - COALESCE(si.item_discount, 0)) > 0
  THEN COALESCE(si.discount_amount, 0) * sii.sub_total
       / (si.gross_amount - COALESCE(si.item_discount, 0))
  ELSE 0 END)`;
const COMPANY_JOIN = `LEFT JOIN distribution_company_brands cb ON cb.brand_id = p.brand_id
  LEFT JOIN distribution_companies co ON co.id = cb.company_id`;

function saleFilters(opts, alias = 'si') {
  const where = []; const params = [];
  const nameCols = {
    zone: 'distribution_zone_name', block: 'distribution_block_name',
    town: 'distribution_town_name', salesman: 'distribution_salesman_name',
    customer_type: 'distribution_customer_type',
  };
  for (const [key, col] of Object.entries(nameCols)) {
    const v = cleanStr(opts[key]);
    if (v) {
      if (v === NOT_SET) where.push(`(${alias}.${col} IS NULL OR ${alias}.${col} = '')`);
      else { where.push(`${alias}.${col} = ?`); params.push(v); }
    }
  }
  const saleType = cleanStr(opts.sale_type);
  if (saleType && saleType !== 'all') {
    where.push(`${alias}.sale_type = ?`); params.push(saleType);
  }
  const customerId = cleanId(opts.customer_id);
  if (customerId) { where.push(`${alias}.customer_id = ?`); params.push(customerId); }
  return { where, params };
}
function itemFilters(opts) {
  const where = []; const params = [];
  const productId = cleanId(opts.product_id);
  if (productId) { where.push('p.id = ?'); params.push(productId); }
  const companyId = cleanId(opts.company_id);
  if (companyId) { where.push('co.id = ?'); params.push(companyId); }
  else if (cleanStr(opts.company) === NOT_SET) where.push('co.id IS NULL');
  return { where, params };
}
function rangeOf(opts) {
  const to = cleanDate(opts.to) || todayStr();
  const from = cleanDate(opts.from, null) || `${to.slice(0, 8)}01`;
  if (from > to) vfail('from', 'The from date must be on or before the to date.');
  return { from, to, toP: addDays(to, 1) };
}

// Aggregated sale+return cells for a dimension pair. dimA/dimB are
// SQL {key,label} expressions valid in both queries (aliases si, p,
// c, co). Returns merged rows with qty/value/bonus/cogs/invoices/
// last_date. This is the one aggregation every Module 4/7 number
// comes from, so grids, totals and drill-downs cannot disagree.
async function cellRows(conn, { from, to, dimA, dimB, filters = {} }) {
  const toP = addDays(to, 1);
  const sf = saleFilters(filters, 'si');
  const itf = itemFilters(filters);
  const saleWhere = [...sf.where, ...itf.where];
  const [saleRows] = await conn.query(
    `SELECT ${dimA.key} AS a_key, ${dimA.label} AS a_label,
            ${dimB.key} AS b_key, ${dimB.label} AS b_label,
            COUNT(DISTINCT si.id) AS invoices,
            COALESCE(SUM(sii.quantity), 0) AS qty,
            COALESCE(SUM(COALESCE(sii.bonus, 0)), 0) AS bonus_qty,
            COALESCE(SUM(${LINE_NET_EXPR}), 0) AS value,
            COALESCE(SUM((COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)) * (${COST_EXPR})), 0) AS cogs,
            COALESCE(SUM(CASE WHEN sii.cost_price_snapshot IS NULL THEN 1 ELSE 0 END), 0) AS estimated_items,
            MAX(si.date) AS last_date
       FROM sale_invoice_items sii
       JOIN sale_invoices si ON si.id = sii.sale_invoice_id
       JOIN products p ON p.id = sii.product_id
       LEFT JOIN customers c ON c.id = si.customer_id
       ${COMPANY_JOIN}
      WHERE si.date >= ? AND si.date < ?
        AND (si.status IS NULL OR si.status != 'reversed')
        ${saleWhere.length ? `AND ${saleWhere.join(' AND ')}` : ''}
      GROUP BY a_key, a_label, b_key, b_label`,
    [from, toP, ...sf.params, ...itf.params]);
  // Returns: dimensions from the original invoice snapshot; value =
  // return total shared pro-rata over its lines.
  const rf = saleFilters(filters, 'si');
  // A return belongs to its own customer even without an invoice link.
  const retWhere = [...rf.where.map((w) => w.replace('si.customer_id', 'sr.customer_id')), ...itf.where];
  const [returnRows] = await conn.query(
    `SELECT ${dimA.key} AS a_key, ${dimA.label} AS a_label,
            ${dimB.key} AS b_key, ${dimB.label} AS b_label,
            COUNT(DISTINCT sr.id) AS return_docs,
            COALESCE(SUM(sri.unit_return_quantity), 0) AS return_qty,
            COALESCE(SUM(CASE WHEN rt.items_total > 0
              THEN sri.sub_total * sr.total / rt.items_total
              ELSE sri.sub_total END), 0) AS return_value,
            COALESCE(SUM(COALESCE(sri.unit_return_quantity, 0) *
              COALESCE(sri.cost_price_snapshot,
                CASE WHEN COALESCE(p.avg_price, 0) > 0 THEN p.avg_price
                     ELSE COALESCE(p.unit_purchase_price, 0) END)), 0) AS return_cogs
       FROM sale_return_items sri
       JOIN sale_returns sr ON sr.id = sri.sale_return_id
       JOIN products p ON p.id = sri.product_id
       LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id
       LEFT JOIN customers c ON c.id = sr.customer_id
       ${COMPANY_JOIN}
       LEFT JOIN (SELECT sale_return_id, SUM(sub_total) AS items_total
                    FROM sale_return_items GROUP BY sale_return_id) rt
         ON rt.sale_return_id = sr.id
      WHERE sr.date >= ? AND sr.date < ?
        ${retWhere.length ? `AND ${retWhere.join(' AND ')}` : ''}
      GROUP BY a_key, a_label, b_key, b_label`,
    [from, toP, ...rf.params, ...itf.params]).catch(() => [[]]);
  const byKey = new Map();
  const blank = (r) => ({
    a_key: r.a_key === null ? NOT_SET : String(r.a_key),
    a_label: r.a_label || NOT_SET,
    b_key: r.b_key === null ? NOT_SET : String(r.b_key),
    b_label: r.b_label || NOT_SET,
    invoices: 0, return_docs: 0, qty: 0, return_qty: 0, bonus_qty: 0,
    value: 0, return_value: 0, cogs: 0, estimated_items: 0, last_date: null,
  });
  for (const r of saleRows) {
    const cell = blank(r);
    cell.invoices = Number(r.invoices || 0);
    cell.qty = r3(r.qty); cell.bonus_qty = r3(r.bonus_qty);
    cell.value = r2(r.value); cell.cogs = r2(r.cogs);
    cell.estimated_items = Number(r.estimated_items || 0);
    cell.last_date = dateOnly(r.last_date);
    byKey.set(`${cell.a_key}|${cell.b_key}`, cell);
  }
  for (const r of returnRows) {
    const probe = blank(r);
    const k = `${probe.a_key}|${probe.b_key}`;
    if (!byKey.has(k)) byKey.set(k, probe);
    const cell = byKey.get(k);
    cell.return_docs += Number(r.return_docs || 0);
    cell.return_qty = r3(cell.return_qty + n(r.return_qty));
    cell.return_value = r2(cell.return_value + n(r.return_value));
    cell.cogs = r2(cell.cogs - n(r.return_cogs));
  }
  const cells = [...byKey.values()].map((cell) => ({
    ...cell,
    net_qty: r3(cell.qty - cell.return_qty),
    net_value: r2(cell.value - cell.return_value),
    profit: r2((cell.value - cell.return_value) - cell.cogs),
  }));
  return cells;
}

const DIMS = {
  product: { key: 'p.id', label: 'p.name' },
  customer: { key: 'c.id', label: `COALESCE(c.name, '${NOT_SET}')` },
  company: { key: `COALESCE(co.name, '${NOT_SET}')`, label: `COALESCE(co.name, '${NOT_SET}')` },
  mode: {
    key: `CASE WHEN si.sale_type = 'retail' THEN 'retail'
               WHEN si.sale_type = 'wholesale' THEN 'wholesale'
               ELSE '${NOT_SET}' END`,
    label: `CASE WHEN si.sale_type = 'retail' THEN 'Retail'
                 WHEN si.sale_type = 'wholesale' THEN 'Wholesale'
                 ELSE '${NOT_SET}' END`,
  },
};

// ================= MODULE 4: SALES MATRIX =================
const MATRIX_VIEWS = {
  product_customer: { row: 'product', col: 'customer', rowLabel: 'Product', colLabel: 'Customer' },
  company_product: { row: 'company', col: 'product', rowLabel: 'Company', colLabel: 'Product' },
};
const MATRIX_DEFINITION = 'Cell = paid qty - returned qty and net value '
  + '(line total after bill-discount share, tax excluded, minus returns). '
  + 'Bonus free units given on bills are separate (clawback on returns shows in Bonus & Hidden Discount). Grid total = Group Reports net sale '
  + 'for the same period/filters. Last date = last bill date in period.';

async function salesMatrix(conn, opts = {}) {
  const viewKey = MATRIX_VIEWS[opts.view] ? opts.view : 'product_customer';
  const view = MATRIX_VIEWS[viewKey];
  const { from, to } = rangeOf(opts);
  const cells = await cellRows(conn, {
    from, to, dimA: DIMS[view.row], dimB: DIMS[view.col], filters: opts,
  });
  const rowLimit = Math.min(500, Math.max(10, Number(opts.row_limit) || 200));
  const colLimit = Math.min(200, Math.max(5, Number(opts.col_limit) || 60));
  const sumCells = (list) => ({
    invoices: list.reduce((s, c) => s + c.invoices, 0),
    return_docs: list.reduce((s, c) => s + c.return_docs, 0),
    qty: r3(list.reduce((s, c) => s + c.qty, 0)),
    return_qty: r3(list.reduce((s, c) => s + c.return_qty, 0)),
    net_qty: r3(list.reduce((s, c) => s + c.net_qty, 0)),
    bonus_qty: r3(list.reduce((s, c) => s + c.bonus_qty, 0)),
    value: r2(list.reduce((s, c) => s + c.value, 0)),
    return_value: r2(list.reduce((s, c) => s + c.return_value, 0)),
    net_value: r2(list.reduce((s, c) => s + c.net_value, 0)),
    cogs: r2(list.reduce((s, c) => s + c.cogs, 0)),
    profit: r2(list.reduce((s, c) => s + c.profit, 0)),
  });
  const axis = (keyField, labelField) => {
    const map = new Map();
    for (const c of cells) {
      const k = c[keyField];
      if (!map.has(k)) map.set(k, { key: k, label: c[labelField], cells: [] });
      map.get(k).cells.push(c);
    }
    return [...map.values()]
      .map((a) => ({ key: a.key, label: a.label, ...sumCells(a.cells),
        last_date: a.cells.reduce((mx, c) => (c.last_date && (!mx || c.last_date > mx) ? c.last_date : mx), null) }))
      .sort((x, y) => y.net_value - x.net_value);
  };
  const allRows = axis('a_key', 'a_label');
  const allCols = axis('b_key', 'b_label');
  const rows = allRows.slice(0, rowLimit);
  const cols = allCols.slice(0, colLimit);
  const rowKeys = new Set(rows.map((r) => r.key));
  const colKeys = new Set(cols.map((c) => c.key));
  const shownCells = cells.filter((c) => rowKeys.has(c.a_key) && colKeys.has(c.b_key));
  const totals = sumCells(cells);
  const shownTotals = sumCells(shownCells);
  // Zero buyers + stopped buyers for the chosen scope (product /
  // company filter, else everything). Universe = customers matching
  // the customer-side filters on their master record.
  const len = daysBetween(from, to) + 1;
  const prev = { from: addDays(from, -len), to: addDays(from, -1) };
  const custCells = await cellRows(conn, {
    from, to, dimA: DIMS.customer, dimB: DIMS.customer, filters: opts,
  });
  const prevCells = await cellRows(conn, {
    from: prev.from, to: prev.to, dimA: DIMS.customer, dimB: DIMS.customer,
    filters: opts,
  });
  const curByCust = new Map(custCells.map((c) => [c.a_key, c]));
  const prevByCust = new Map(prevCells.map((c) => [c.a_key, c]));
  const [customers] = await conn.query(
    `SELECT c.id, c.name, c.distribution_customer_type AS customer_type,
            t.name AS town_name, z.name AS zone_name, b.name AS block_name,
            s.name AS salesman_name
       FROM customers c
       LEFT JOIN distribution_towns t ON t.id = c.town_id
       LEFT JOIN distribution_zones z ON z.id = t.zone_id
       LEFT JOIN distribution_blocks b ON b.id = t.block_id
       LEFT JOIN distribution_salesmen s ON s.id = c.distribution_salesman_id
      ORDER BY c.name LIMIT 5000`).catch(() => [[]]);
  const matchMaster = (c) => {
    const checks = [
      ['zone', c.zone_name], ['block', c.block_name], ['town', c.town_name],
      ['salesman', c.salesman_name], ['customer_type', c.customer_type],
    ];
    return checks.every(([k, v]) => {
      const want = cleanStr(opts[k]);
      if (!want) return true;
      return want === NOT_SET ? !v : v === want;
    });
  };
  const zeroBuyers = [];
  const stopped = [];
  for (const c of customers) {
    if (!matchMaster(c)) continue;
    const cur = curByCust.get(String(c.id));
    const before = prevByCust.get(String(c.id));
    const base = {
      customer_id: Number(c.id), customer_name: c.name,
      town_name: c.town_name || NOT_SET, zone_name: c.zone_name || NOT_SET,
      block_name: c.block_name || NOT_SET,
      salesman_name: c.salesman_name || NOT_SET,
      customer_type: c.customer_type || NOT_SET,
    };
    if (!cur || cur.net_qty <= 0) {
      zeroBuyers.push({ ...base, last_date: before?.last_date || null });
      if (before && before.net_qty > 0) {
        stopped.push({
          ...base, last_date: before.last_date,
          previous_qty: before.net_qty, previous_value: before.net_value,
          previous_from: prev.from, previous_to: prev.to,
        });
      }
    }
  }
  stopped.sort((x, y) => y.previous_value - x.previous_value);
  return {
    view: viewKey, row_label: view.rowLabel, col_label: view.colLabel,
    from, to, definition: MATRIX_DEFINITION,
    rows, cols, cells: shownCells, totals, shown_totals: shownTotals,
    truncated: allRows.length > rows.length || allCols.length > cols.length,
    row_count: allRows.length, col_count: allCols.length,
    zero_buyers: zeroBuyers.slice(0, 500), zero_buyer_count: zeroBuyers.length,
    stopped: stopped.slice(0, 500), stopped_count: stopped.length,
    previous_period: prev,
    estimated: cells.some((c) => c.estimated_items > 0),
  };
}

// Drill: bills + returns behind one matrix cell.
async function matrixDrill(conn, opts = {}) {
  const viewKey = MATRIX_VIEWS[opts.view] ? opts.view : 'product_customer';
  const { from, to, toP } = rangeOf(opts);
  const sf = saleFilters(opts, 'si');
  const itf = itemFilters(opts);
  const cellWhere = []; const cellParams = [];
  const rowKey = cleanStr(opts.row_key); const colKey = cleanStr(opts.col_key);
  const dimFor = (dim) => (dim === 'product' ? 'p.id'
    : dim === 'customer' ? 'si.customer_id' : `COALESCE(co.name, '${NOT_SET}')`);
  const view = MATRIX_VIEWS[viewKey];
  if (rowKey) { cellWhere.push(`${dimFor(view.row)} = ?`); cellParams.push(view.row === 'company' ? rowKey : Number(rowKey) || 0); }
  if (colKey) { cellWhere.push(`${dimFor(view.col)} = ?`); cellParams.push(view.col === 'company' ? colKey : Number(colKey) || 0); }
  const where = [...sf.where, ...itf.where, ...cellWhere];
  const [bills] = await conn.query(
    `SELECT si.id, si.posted_number, si.date, si.sale_type, si.total,
            si.total_receive, c.name AS customer_name, p.name AS product_name,
            COALESCE(co.name, '${NOT_SET}') AS company_name,
            COALESCE(SUM(sii.quantity), 0) AS qty,
            COALESCE(SUM(COALESCE(sii.bonus, 0)), 0) AS bonus_qty,
            COALESCE(SUM(${LINE_NET_EXPR}), 0) AS value
       FROM sale_invoice_items sii
       JOIN sale_invoices si ON si.id = sii.sale_invoice_id
       JOIN products p ON p.id = sii.product_id
       LEFT JOIN customers c ON c.id = si.customer_id
       ${COMPANY_JOIN}
      WHERE si.date >= ? AND si.date < ?
        AND (si.status IS NULL OR si.status != 'reversed')
        ${where.length ? `AND ${where.join(' AND ')}` : ''}
      GROUP BY si.id, si.posted_number, si.date, si.sale_type, si.total,
               si.total_receive, c.name, p.name, co.name
      ORDER BY si.date DESC, si.id DESC LIMIT 500`,
    [from, toP, ...sf.params, ...itf.params, ...cellParams]);
  const retCellWhere = cellWhere.map((w) => w.replace('si.customer_id', 'sr.customer_id'));
  const retWhere = [...sf.where.map((w) => w.replace('si.customer_id', 'sr.customer_id')),
    ...itf.where, ...retCellWhere];
  const [returns] = await conn.query(
    `SELECT sr.id, sr.posted_number, sr.date, sr.total, c.name AS customer_name,
            p.name AS product_name, COALESCE(co.name, '${NOT_SET}') AS company_name,
            COALESCE(SUM(sri.unit_return_quantity), 0) AS qty,
            COALESCE(SUM(CASE WHEN rt.items_total > 0
              THEN sri.sub_total * sr.total / rt.items_total
              ELSE sri.sub_total END), 0) AS value
       FROM sale_return_items sri
       JOIN sale_returns sr ON sr.id = sri.sale_return_id
       JOIN products p ON p.id = sri.product_id
       LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id
       LEFT JOIN customers c ON c.id = sr.customer_id
       ${COMPANY_JOIN}
       LEFT JOIN (SELECT sale_return_id, SUM(sub_total) AS items_total
                    FROM sale_return_items GROUP BY sale_return_id) rt
         ON rt.sale_return_id = sr.id
      WHERE sr.date >= ? AND sr.date < ?
        ${retWhere.length ? `AND ${retWhere.join(' AND ')}` : ''}
      GROUP BY sr.id, sr.posted_number, sr.date, sr.total, c.name, p.name, co.name
      ORDER BY sr.date DESC, sr.id DESC LIMIT 500`,
    [from, toP, ...sf.params, ...itf.params, ...cellParams]).catch(() => [[]]);
  const rows = [
    ...bills.map((r) => ({
      kind: 'sale', id: Number(r.id), number: r.posted_number,
      date: dateOnly(r.date), sale_type: r.sale_type,
      customer_name: r.customer_name, product_name: r.product_name,
      company_name: r.company_name, qty: r3(r.qty), bonus_qty: r3(r.bonus_qty),
      value: r2(r.value), bill_total: r2(r.total),
      due: r2(n(r.total) - n(r.total_receive)),
    })),
    ...returns.map((r) => ({
      kind: 'return', id: Number(r.id), number: r.posted_number,
      date: dateOnly(r.date), sale_type: null,
      customer_name: r.customer_name, product_name: r.product_name,
      company_name: r.company_name, qty: r3(-n(r.qty)), bonus_qty: 0,
      value: r2(-n(r.value)), bill_total: r2(r.total), due: 0,
    })),
  ].sort((x, y) => String(y.date).localeCompare(String(x.date)) || y.id - x.id);
  return {
    view: viewKey, from, to, rows,
    totals: {
      qty: r3(rows.reduce((s, r) => s + r.qty, 0)),
      bonus_qty: r3(rows.reduce((s, r) => s + r.bonus_qty, 0)),
      value: r2(rows.reduce((s, r) => s + r.value, 0)),
    },
  };
}

// ================= MODULE 5: BONUS & HIDDEN DISCOUNT =================
const SCHEME_COST_DEFINITION = 'True scheme cost = bonus free units at cost '
  + '(distribution schemes AND wholesale Trade Scheme / counter bonus) '
  + '+ scheme discount + extra counter discount on scheme lines + late '
  + 'discount. Bonus at trade/retail is what the customer saved. Net rate '
  + '= money kept for paid+bonus units. Margin truth = net sale - COGS '
  + '(bonus cost already inside COGS, never subtracted twice) - late discount.';
const SCHEME_GROUP_BYS = ['scheme', 'company', 'customer', 'product'];

async function schemeCostReport(conn, opts = {}) {
  const groupBy = SCHEME_GROUP_BYS.includes(opts.group_by) ? opts.group_by : 'scheme';
  const { from, to, toP } = rangeOf(opts);
  const [apps] = await conn.query(
    `SELECT a.*, s.scheme_number, s.name AS scheme_name, s.kind AS scheme_kind,
            s.buy_qty, s.get_qty, s.company_id AS scheme_company_id,
            sco.name AS scheme_company_name,
            c.name AS customer_name, p.name AS product_name,
            p.unit_sale_price, p.whole_sale_unit_price, p.pack_size,
            p.avg_price, p.unit_purchase_price,
            p.whole_sale_pack_price,
            co.id AS product_company_id, co.name AS product_company_name,
            si.date AS invoice_date, si.posted_number,
            sii.quantity AS line_qty, sii.price AS line_price,
            sii.sub_total AS line_sub_total, sii.bonus AS line_bonus,
            sii.cost_price_snapshot,
            ${LINE_NET_EXPR} AS line_net,
            (sii.quantity * sii.price - ${LINE_NET_EXPR}) AS line_discount_total
       FROM distribution_scheme_applications a
       JOIN sale_invoices si ON si.id = a.invoice_id
       LEFT JOIN distribution_scheme_declarations s ON s.id = a.scheme_id
       LEFT JOIN distribution_companies sco ON sco.id = s.company_id
       LEFT JOIN customers c ON c.id = a.customer_id
       LEFT JOIN products p ON p.id = a.product_id
       LEFT JOIN sale_invoice_items sii ON sii.id = a.invoice_item_id
       ${COMPANY_JOIN}
      WHERE a.status IN ('applied', 'partially_returned')
        AND si.date >= ? AND si.date < ?
        AND (si.status IS NULL OR si.status != 'reversed')
      ORDER BY si.date, a.id LIMIT 20000`, [from, toP]).catch(() => [[]]);
  // Wholesale Trade Scheme / counter bonus (full-test B1): bonus units
  // on sale lines with NO distribution scheme application. They left
  // stock and sit in COGS, so the report must show them — grouped as
  // "Trade Scheme / Counter Bonus" by scheme, by their real
  // company/customer/product otherwise. Lines WITH an application are
  // excluded here (counted above) — never double-counted.
  const [tradeBonus] = await conn.query(
    `SELECT sii.id AS item_id, sii.product_id, sii.quantity AS paid_qty,
            sii.bonus AS bonus_units, sii.price AS line_price,
            sii.cost_price_snapshot,
            si.customer_id, c.name AS customer_name,
            p.name AS product_name, p.unit_sale_price,
            p.whole_sale_unit_price, p.whole_sale_pack_price, p.pack_size,
            p.avg_price, p.unit_purchase_price,
            co.id AS product_company_id, co.name AS product_company_name,
            ${LINE_NET_EXPR} AS line_net,
            (sii.quantity * sii.price - ${LINE_NET_EXPR}) AS line_discount_total
       FROM sale_invoice_items sii
       JOIN sale_invoices si ON si.id = sii.sale_invoice_id
       LEFT JOIN customers c ON c.id = si.customer_id
       LEFT JOIN products p ON p.id = sii.product_id
       ${COMPANY_JOIN}
      WHERE COALESCE(sii.bonus, 0) > 0
        AND si.date >= ? AND si.date < ?
        AND (si.status IS NULL OR si.status != 'reversed')
        AND NOT EXISTS (SELECT 1 FROM distribution_scheme_applications a
                         WHERE a.invoice_item_id = sii.id
                           AND a.status IN ('applied', 'partially_returned'))
      ORDER BY si.date, sii.id LIMIT 20000`, [from, toP]).catch(() => [[]]);
  const [lateRows] = await conn.query(
    `SELECT ld.*, co.name AS company_name, s.scheme_number,
            s.name AS scheme_name, c.name AS customer_name
       FROM distribution_late_discounts ld
       LEFT JOIN distribution_companies co ON co.id = ld.company_id
       LEFT JOIN distribution_scheme_declarations s ON s.id = ld.scheme_id
       LEFT JOIN customers c ON c.id = ld.customer_id
      WHERE ld.status = 'posted' AND ld.discount_date >= ? AND ld.discount_date < ?
      ORDER BY ld.discount_date, ld.id LIMIT 5000`, [from, toP]).catch(() => [[]]);
  const [restRows] = await conn.query(
    `SELECT rb.*, c.name AS customer_name, p.name AS product_name,
            p.pack_size, p.unit_sale_price, p.whole_sale_unit_price,
            p.whole_sale_pack_price, p.avg_price, p.unit_purchase_price,
            s.scheme_number, s.name AS scheme_name, s.buy_qty, s.get_qty,
            s.company_id, co.name AS company_name
       FROM distribution_rest_bonus_balances rb
       JOIN customers c ON c.id = rb.customer_id
       JOIN products p ON p.id = rb.product_id
       JOIN distribution_scheme_declarations s ON s.id = rb.scheme_id
       LEFT JOIN distribution_companies co ON co.id = s.company_id
      ORDER BY c.name, p.name LIMIT 1000`).catch(() => [[]]);

  const keyOf = (r) => {
    if (groupBy === 'company') {
      const name = r.scheme_company_name || r.company_name
        || r.product_company_name || NOT_SET;
      return { key: `company:${name}`, label: name };
    }
    if (groupBy === 'customer') {
      return { key: `customer:${r.customer_id || NOT_SET}`, label: r.customer_name || NOT_SET };
    }
    if (groupBy === 'product') {
      return { key: `product:${r.product_id || NOT_SET}`, label: r.product_name || NOT_SET };
    }
    return {
      key: r.scheme_id ? `scheme:${r.scheme_id}` : 'scheme:manual',
      label: r.scheme_number ? `${r.scheme_number} — ${r.scheme_name}` : 'Manual / No Scheme',
    };
  };
  const blank = (meta) => ({
    ...meta, applications: 0, paid_qty: 0, returned_qty: 0, net_paid_qty: 0,
    bonus_qty: 0, bonus_clawed: 0, bonus_at_cost: 0, bonus_at_trade: 0,
    bonus_at_retail: 0, scheme_discount: 0, hidden_discount: 0,
    late_discount: 0, late_bonus_qty: 0, net_sale: 0, cogs: 0,
    rest_progress: 0, rest_owed_units: 0, rest_expected_units: 0,
    rest_value_at_cost: 0, estimated_items: 0,
  });
  const buckets = new Map();
  const bucket = (meta) => {
    if (!buckets.has(meta.key)) buckets.set(meta.key, blank(meta));
    return buckets.get(meta.key);
  };
  for (const a of apps) {
    const b = bucket(keyOf(a));
    const paid = n(a.paid_qty);
    const returned = Math.min(paid, n(a.returned_qty));
    const share = paid > 0 ? Math.max(0, (paid - returned) / paid) : 1;
    const bonusNet = Math.max(0, n(a.bonus_units) - n(a.bonus_clawed));
    const packSize = Math.max(1, n(a.pack_size) || 1);
    const cost = a.cost_price_snapshot !== null && a.cost_price_snapshot !== undefined
      ? n(a.cost_price_snapshot)
      : (n(a.avg_price) > 0 ? n(a.avg_price) : n(a.unit_purchase_price));
    const tradeRate = n(a.whole_sale_unit_price)
      || n(a.whole_sale_pack_price) / packSize || n(a.line_price);
    b.applications += 1;
    b.paid_qty = r3(b.paid_qty + paid);
    b.returned_qty = r3(b.returned_qty + returned);
    b.net_paid_qty = r3(b.net_paid_qty + (paid - returned));
    b.bonus_qty = r3(b.bonus_qty + bonusNet);
    b.bonus_clawed = r3(b.bonus_clawed + n(a.bonus_clawed));
    b.bonus_at_cost = r2(b.bonus_at_cost + bonusNet * cost);
    // Stored bonus_value is bonus x trade rate at sale time; scale
    // for clawback exactly like the Module 3 scheme report.
    b.bonus_at_trade = r2(b.bonus_at_trade + (n(a.bonus_units) > 0
      ? n(a.bonus_value) * bonusNet / n(a.bonus_units) : bonusNet * tradeRate));
    b.bonus_at_retail = r2(b.bonus_at_retail + bonusNet * n(a.unit_sale_price));
    const schemeDisc = r2(n(a.discount_amount) * share);
    b.scheme_discount = r2(b.scheme_discount + schemeDisc);
    // Extra (hidden) discount: everything taken off the line beyond
    // the scheme's own discount. Special-rate schemes lower the
    // price itself, so their discount is not inside line discount
    // and hidden stays honest at the counter-given extra only.
    const lineDisc = Math.max(0, n(a.line_discount_total)) * share;
    const hidden = a.kind === 'special_rate'
      ? lineDisc : Math.max(0, lineDisc - schemeDisc);
    b.hidden_discount = r2(b.hidden_discount + hidden);
    b.net_sale = r2(b.net_sale + n(a.line_net) * share);
    b.cogs = r2(b.cogs + ((paid - returned) + bonusNet) * cost);
    if (a.cost_price_snapshot === null || a.cost_price_snapshot === undefined) {
      b.estimated_items += 1;
    }
  }
  for (const t of tradeBonus) {
    const meta = groupBy === 'scheme'
      ? { key: 'scheme:trade-counter', label: 'Trade Scheme / Counter Bonus' }
      : keyOf({ ...t, scheme_company_name: null, company_name: null });
    const b = bucket(meta);
    const paid = n(t.paid_qty);
    const bonusNet = n(t.bonus_units);
    const packSize = Math.max(1, n(t.pack_size) || 1);
    const cost = t.cost_price_snapshot !== null && t.cost_price_snapshot !== undefined
      ? n(t.cost_price_snapshot)
      : (n(t.avg_price) > 0 ? n(t.avg_price) : n(t.unit_purchase_price));
    const tradeRate = n(t.whole_sale_unit_price)
      || n(t.whole_sale_pack_price) / packSize || n(t.line_price);
    b.applications += 1;
    b.paid_qty = r3(b.paid_qty + paid);
    b.net_paid_qty = r3(b.net_paid_qty + paid);
    b.bonus_qty = r3(b.bonus_qty + bonusNet);
    b.bonus_at_cost = r2(b.bonus_at_cost + bonusNet * cost);
    b.bonus_at_trade = r2(b.bonus_at_trade + bonusNet * tradeRate);
    b.bonus_at_retail = r2(b.bonus_at_retail + bonusNet * n(t.unit_sale_price));
    // No scheme discount is known for a trade line: every rupee taken
    // off the line is extra (hidden) discount, same truth as above.
    b.hidden_discount = r2(b.hidden_discount + Math.max(0, n(t.line_discount_total)));
    b.net_sale = r2(b.net_sale + n(t.line_net));
    b.cogs = r2(b.cogs + (paid + bonusNet) * cost);
    if (t.cost_price_snapshot === null || t.cost_price_snapshot === undefined) {
      b.estimated_items += 1;
    }
  }
  for (const ld of lateRows) {
    const b = bucket(keyOf({
      scheme_id: ld.scheme_id, scheme_number: ld.scheme_number,
      scheme_name: ld.scheme_name, company_name: ld.company_name,
      scheme_company_name: ld.company_name,
      customer_id: ld.customer_id, customer_name: ld.customer_name,
      product_id: null, product_name: null,
    }));
    b.late_discount = r2(b.late_discount + n(ld.amount));
    b.late_bonus_qty = r3(b.late_bonus_qty + n(ld.bonus_units));
  }
  const restDue = [];
  for (const r of restRows) {
    const progress = r3(r.progress_qty);
    const owed = r3(r.owed_units);
    if (!(progress > 0 || owed > 0)) continue;
    const expected = n(r.buy_qty) > 0 ? r3(progress / n(r.buy_qty) * n(r.get_qty)) : 0;
    const packSize = Math.max(1, n(r.pack_size) || 1);
    const tradeRate = n(r.whole_sale_unit_price) || n(r.whole_sale_pack_price) / packSize;
    const cost = n(r.avg_price) > 0 ? n(r.avg_price) : n(r.unit_purchase_price);
    const dueUnits = r3(owed + expected);
    restDue.push({
      customer_id: Number(r.customer_id), customer_name: r.customer_name,
      product_id: Number(r.product_id), product_name: r.product_name,
      scheme_id: Number(r.scheme_id), scheme_number: r.scheme_number,
      scheme_name: r.scheme_name, company_name: r.company_name || NOT_SET,
      buy_qty: r3(r.buy_qty), get_qty: r3(r.get_qty),
      progress_qty: progress, owed_units: owed, expected_units: expected,
      due_units: dueUnits,
      packs_to_go: r3(Math.max(n(r.buy_qty) - progress, 0)),
      value_at_cost: r2(dueUnits * cost),
      value_at_trade: r2(dueUnits * tradeRate),
      value_at_retail: r2(dueUnits * n(r.unit_sale_price)),
    });
    const b = bucket(keyOf({
      scheme_id: r.scheme_id, scheme_number: r.scheme_number,
      scheme_name: r.scheme_name, scheme_company_name: r.company_name,
      customer_id: r.customer_id, customer_name: r.customer_name,
      product_id: r.product_id, product_name: r.product_name,
    }));
    b.rest_progress = r3(b.rest_progress + progress);
    b.rest_owed_units = r3(b.rest_owed_units + owed);
    b.rest_expected_units = r3(b.rest_expected_units + expected);
    b.rest_value_at_cost = r2(b.rest_value_at_cost + dueUnits * cost);
  }
  const finish = (b) => {
    const units = b.net_paid_qty + b.bonus_qty;
    const trueCost = r2(b.bonus_at_cost + b.scheme_discount
      + b.hidden_discount + b.late_discount);
    const profit = r2(b.net_sale - b.cogs - b.late_discount);
    return {
      ...b, true_cost: trueCost,
      net_rate: units > 0 ? r2(b.net_sale / units) : null,
      net_rate_paid_only: b.net_paid_qty > 0 ? r2(b.net_sale / b.net_paid_qty) : null,
      profit,
      margin_percent: b.net_sale > 0 ? r2((profit / b.net_sale) * 100) : null,
      scheme_cost_percent: b.net_sale > 0 ? r2((trueCost / b.net_sale) * 100) : null,
    };
  };
  const rows = [...buckets.values()].map(finish)
    .sort((x, y) => y.true_cost - x.true_cost);
  const totals = finish(rows.reduce((t, r) => {
    const out = { ...t };
    for (const k of Object.keys(blank({}))) {
      if (typeof r[k] === 'number') out[k] = r2(n(out[k]) + r[k]);
    }
    return out;
  }, blank({ key: 'total', label: 'Total' })));
  return {
    group_by: groupBy, from, to, definition: SCHEME_COST_DEFINITION,
    rows, totals, rest_due: restDue,
    rest_totals: {
      due_units: r3(restDue.reduce((s, r) => s + r.due_units, 0)),
      value_at_cost: r2(restDue.reduce((s, r) => s + r.value_at_cost, 0)),
      value_at_trade: r2(restDue.reduce((s, r) => s + r.value_at_trade, 0)),
      value_at_retail: r2(restDue.reduce((s, r) => s + r.value_at_retail, 0)),
    },
    estimated: rows.some((r) => r.estimated_items > 0),
  };
}

// ================= MODULE 6: PERIOD COMPARISON =================
const COMPARE_DEFINITION = 'Net Sale = Gross - Discount - Sale Returns '
  + '(tax separate). Net Purchase = Gross - Discount - Purchase Returns. '
  + 'Recovery = customer payments posted (credit notes excluded). '
  + 'Profit = Net Sale - COGS (bonus units costed). Change % is blank '
  + 'when the previous period is zero.';

async function periodMetrics(conn, { from, to }) {
  const toP = addDays(to, 1);
  const [[sale]] = await conn.query(
    `SELECT COUNT(*) AS bills,
            COALESCE(SUM(gross_amount), 0) AS gross,
            COALESCE(SUM(COALESCE(item_discount, 0) + COALESCE(discount_amount, 0)), 0) AS discount,
            COALESCE(SUM(tax_amount), 0) AS tax,
            COALESCE(SUM(total), 0) AS total_incl_tax,
            COALESCE(SUM(total_receive), 0) AS received_on_bills,
            COALESCE(SUM(CASE WHEN total > total_receive THEN 1 ELSE 0 END), 0) AS credit_bills,
            COALESCE(SUM(CASE WHEN total > total_receive THEN total - total_receive ELSE 0 END), 0) AS due_on_bills
       FROM sale_invoices
      WHERE date >= ? AND date < ? AND (status IS NULL OR status != 'reversed')`,
    [from, toP]);
  const [[saleRet]] = await conn.query(
    `SELECT COUNT(*) AS docs, COALESCE(SUM(total), 0) AS total
       FROM sale_returns WHERE date >= ? AND date < ?`, [from, toP]);
  const [[lineAgg]] = await conn.query(
    `SELECT COALESCE(SUM(sii.quantity), 0) AS qty,
            COALESCE(SUM(COALESCE(sii.bonus, 0)), 0) AS bonus_qty,
            COALESCE(SUM((COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)) * (${COST_EXPR})), 0) AS cogs,
            COALESCE(SUM(CASE WHEN sii.cost_price_snapshot IS NULL THEN 1 ELSE 0 END), 0) AS estimated_items
       FROM sale_invoice_items sii
       JOIN sale_invoices si ON si.id = sii.sale_invoice_id
       JOIN products p ON p.id = sii.product_id
      WHERE si.date >= ? AND si.date < ?
        AND (si.status IS NULL OR si.status != 'reversed')`, [from, toP]);
  const [[retLine]] = await conn.query(
    `SELECT COALESCE(SUM(sri.unit_return_quantity), 0) AS qty,
            COALESCE(SUM(COALESCE(sri.unit_return_quantity, 0) *
              COALESCE(sri.cost_price_snapshot,
                CASE WHEN COALESCE(p.avg_price, 0) > 0 THEN p.avg_price
                     ELSE COALESCE(p.unit_purchase_price, 0) END)), 0) AS cogs
       FROM sale_return_items sri
       JOIN sale_returns sr ON sr.id = sri.sale_return_id
       JOIN products p ON p.id = sri.product_id
      WHERE sr.date >= ? AND sr.date < ?`, [from, toP]).catch(() => [[{}]]);
  const [[pur]] = await conn.query(
    `SELECT COUNT(*) AS bills, COALESCE(SUM(total_amount), 0) AS total_incl_tax,
            COALESCE(SUM(COALESCE(tax_amount, 0) + COALESCE(gst_amount, 0)
              + COALESCE(further_amount, 0) + COALESCE(fed_amount, 0)
              + COALESCE(advance_tax_amount, 0) - COALESCE(wht_amount, 0)), 0) AS tax,
            COALESCE(SUM(discount_amount), 0) AS bill_discount
       FROM purchase_invoices
      WHERE posted_date >= ? AND posted_date < ?
        AND (status IS NULL OR status != 'reversed')`, [from, toP]);
  const [[purItems]] = await conn.query(
    `SELECT COALESCE(SUM(pii.unit_quantity * pii.unit_purchase_price), 0) AS gross,
            COALESCE(SUM(pii.unit_quantity * pii.unit_purchase_price - pii.sub_total), 0) AS item_discount,
            COALESCE(SUM(pii.quantity), 0) AS qty,
            COALESCE(SUM(COALESCE(pii.pack_bonus, 0) * COALESCE(pii.pack_size, 1)
              + COALESCE(pii.unit_bonus, 0)), 0) AS bonus_qty
       FROM purchase_invoice_items pii
       JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
      WHERE pi.posted_date >= ? AND pi.posted_date < ?
        AND (pi.status IS NULL OR pi.status != 'reversed')`, [from, toP]);
  const [[purRet]] = await conn.query(
    `SELECT COUNT(*) AS docs, COALESCE(SUM(total), 0) AS total
       FROM purchase_returns WHERE date >= ? AND date < ?`, [from, toP]);
  const [[recovery]] = await conn.query(
    `SELECT COUNT(*) AS docs, COALESCE(SUM(amount), 0) AS total
       FROM payments
      WHERE party_type = 'customer' AND status = 'posted'
        AND payment_method != 'credit_note'
        AND payment_date >= ? AND payment_date < ?`, [from, toP]);
  const netSale = r2(n(sale.gross) - n(sale.discount) - n(saleRet.total));
  const cogs = r2(n(lineAgg.cogs) - n(retLine.cogs));
  const purchaseDiscount = r2(n(purItems.item_discount) + n(pur.bill_discount));
  return {
    from, to,
    sales_bills: Number(sale.bills || 0),
    sales_gross: r2(sale.gross), sales_discount: r2(sale.discount),
    sales_returns: r2(saleRet.total), sales_return_docs: Number(saleRet.docs || 0),
    net_sale: netSale, sales_tax: r2(sale.tax),
    sales_total_incl_tax: r2(sale.total_incl_tax),
    sales_qty: r3(n(lineAgg.qty) - n(retLine.qty)),
    bonus_qty: r3(lineAgg.bonus_qty),
    cogs, profit: r2(netSale - cogs),
    profit_margin_percent: netSale > 0 ? r2(((netSale - cogs) / netSale) * 100) : null,
    estimated: Number(lineAgg.estimated_items || 0) > 0,
    purchase_bills: Number(pur.bills || 0),
    purchase_gross: r2(purItems.gross), purchase_discount: purchaseDiscount,
    purchase_returns: r2(purRet.total),
    purchase_return_docs: Number(purRet.docs || 0),
    net_purchase: r2(n(purItems.gross) - purchaseDiscount - n(purRet.total)),
    purchase_tax: r2(pur.tax),
    purchase_total_incl_tax: r2(pur.total_incl_tax),
    purchase_qty: r3(purItems.qty), purchase_bonus_qty: r3(purItems.bonus_qty),
    recovery: r2(recovery.total), recovery_docs: Number(recovery.docs || 0),
    credit_bills: Number(sale.credit_bills || 0),
    due_on_bills: r2(sale.due_on_bills),
    received_on_bills: r2(sale.received_on_bills),
  };
}

const COMPARE_METRICS = [
  ['net_sale', 'Net Sale', 'money'], ['sales_bills', 'Sale Bills', 'int'],
  ['sales_gross', 'Gross Sale', 'money'], ['sales_discount', 'Sale Discount', 'money'],
  ['sales_returns', 'Sale Returns', 'money'], ['sales_qty', 'Net Qty Sold', 'qty'],
  ['bonus_qty', 'Bonus Free Qty', 'qty'],
  ['net_purchase', 'Net Purchase', 'money'], ['purchase_bills', 'Purchase Bills', 'int'],
  ['purchase_returns', 'Purchase Returns', 'money'],
  ['recovery', 'Recovery (customer payments)', 'money'],
  ['recovery_docs', 'Recovery Receipts', 'int'],
  ['cogs', 'Cost of Goods Sold', 'money'], ['profit', 'Profit', 'money'],
  ['credit_bills', 'Credit Bills', 'int'], ['due_on_bills', 'Due on Period Bills', 'money'],
];

async function periodComparison(conn, opts = {}) {
  const ranges = periodRanges(opts);
  const current = await periodMetrics(conn, ranges.current);
  const previous = await periodMetrics(conn, ranges.previous);
  const rows = COMPARE_METRICS.map(([key, label, format]) => ({
    key, label, format, ...variance(current[key], previous[key]),
  }));
  return {
    preset: ranges.preset, label: ranges.label,
    current_range: ranges.current, previous_range: ranges.previous,
    definition: COMPARE_DEFINITION, rows, current, previous,
    estimated: current.estimated || previous.estimated,
  };
}

// Drill: documents behind one compare metric in one period.
async function compareDrill(conn, opts = {}) {
  const ranges = periodRanges(opts);
  const which = opts.which === 'previous' ? 'previous' : 'current';
  const { from, to } = ranges[which];
  const toP = addDays(to, 1);
  const metric = String(opts.metric || 'net_sale');
  let rows = [];
  if (metric.startsWith('purchase')) {
    const [r] = metric === 'purchase_returns'
      ? await conn.query(
        `SELECT pr.id, pr.posted_number AS number, pr.date, pr.total AS amount,
                s.name AS party_name
           FROM purchase_returns pr LEFT JOIN suppliers s ON s.id = pr.supplier_id
          WHERE pr.date >= ? AND pr.date < ? ORDER BY pr.date DESC, pr.id DESC LIMIT 500`,
        [from, toP])
      : await conn.query(
        `SELECT pi.id, pi.posted_number AS number, pi.posted_date AS date,
                pi.total_amount AS amount, s.name AS party_name
           FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id
          WHERE pi.posted_date >= ? AND pi.posted_date < ?
            AND (pi.status IS NULL OR pi.status != 'reversed')
          ORDER BY pi.posted_date DESC, pi.id DESC LIMIT 500`, [from, toP]);
    rows = r;
  } else if (metric.startsWith('recovery')) {
    const [r] = await conn.query(
      `SELECT p.id, p.payment_number AS number, p.payment_date AS date,
              p.amount, c.name AS party_name, p.payment_method AS extra
         FROM payments p LEFT JOIN customers c ON c.id = p.party_id
        WHERE p.party_type = 'customer' AND p.status = 'posted'
          AND p.payment_method != 'credit_note'
          AND p.payment_date >= ? AND p.payment_date < ?
        ORDER BY p.payment_date DESC, p.id DESC LIMIT 500`, [from, toP]);
    rows = r;
  } else if (metric === 'sales_returns') {
    const [r] = await conn.query(
      `SELECT sr.id, sr.posted_number AS number, sr.date, sr.total AS amount,
              c.name AS party_name
         FROM sale_returns sr LEFT JOIN customers c ON c.id = sr.customer_id
        WHERE sr.date >= ? AND sr.date < ? ORDER BY sr.date DESC, sr.id DESC LIMIT 500`,
      [from, toP]);
    rows = r;
  } else {
    const creditOnly = metric === 'credit_bills' || metric === 'due_on_bills';
    const [r] = await conn.query(
      `SELECT si.id, si.posted_number AS number, si.date, si.total AS amount,
              si.total_receive, si.sale_type AS extra, c.name AS party_name
         FROM sale_invoices si LEFT JOIN customers c ON c.id = si.customer_id
        WHERE si.date >= ? AND si.date < ?
          AND (si.status IS NULL OR si.status != 'reversed')
          ${creditOnly ? 'AND si.total > si.total_receive' : ''}
        ORDER BY si.date DESC, si.id DESC LIMIT 500`, [from, toP]);
    rows = r.map((x) => ({ ...x, due: r2(n(x.amount) - n(x.total_receive)) }));
  }
  return {
    metric, which, from, to,
    rows: rows.map((r) => ({
      id: Number(r.id), number: r.number, date: dateOnly(r.date),
      party_name: r.party_name || NOT_SET, amount: r2(r.amount),
      due: r.due === undefined ? null : r2(r.due), extra: r.extra || null,
    })),
    total: r2(rows.reduce((s, r) => s + n(r.amount), 0)),
  };
}

// ================= MODULE 7: RETAIL vs WHOLESALE =================
const MODE_DEFINITION = 'Every bill and return sits in Retail, Wholesale '
  + 'or Not Set (return without a linked bill / unknown type), so the '
  + 'three always add to the total. Net = Gross - Discount - Returns, '
  + 'tax separate. Due = bill total - received (allocations included). '
  + 'Daily/monthly rows add to the same totals.';

async function modePicture(conn, opts = {}) {
  const { from, to, toP } = rangeOf(opts);
  const grain = opts.grain === 'monthly' ? 'monthly' : 'daily';
  const cells = await cellRows(conn, {
    from, to, dimA: DIMS.mode, dimB: DIMS.mode, filters: {},
  });
  const [headers] = await conn.query(
    `SELECT CASE WHEN sale_type = 'retail' THEN 'retail'
                 WHEN sale_type = 'wholesale' THEN 'wholesale'
                 ELSE '${NOT_SET}' END AS mode,
            COUNT(*) AS bills, COALESCE(SUM(gross_amount), 0) AS gross,
            COALESCE(SUM(COALESCE(item_discount, 0) + COALESCE(discount_amount, 0)), 0) AS discount,
            COALESCE(SUM(tax_amount), 0) AS tax,
            COALESCE(SUM(total), 0) AS total_incl_tax,
            COALESCE(SUM(total_receive), 0) AS received,
            COALESCE(SUM(CASE WHEN total > total_receive THEN 1 ELSE 0 END), 0) AS credit_bills,
            COALESCE(SUM(CASE WHEN total > total_receive THEN total - total_receive ELSE 0 END), 0) AS due
       FROM sale_invoices
      WHERE date >= ? AND date < ? AND (status IS NULL OR status != 'reversed')
      GROUP BY mode`, [from, toP]);
  const [retHeaders] = await conn.query(
    `SELECT CASE WHEN si.sale_type = 'retail' THEN 'retail'
                 WHEN si.sale_type = 'wholesale' THEN 'wholesale'
                 ELSE '${NOT_SET}' END AS mode,
            COUNT(*) AS docs, COALESCE(SUM(sr.total), 0) AS total
       FROM sale_returns sr
       LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id
      WHERE sr.date >= ? AND sr.date < ?
      GROUP BY mode`, [from, toP]);
  const cellByMode = new Map(cells.map((c) => [c.a_key, c]));
  const modes = ['retail', 'wholesale', NOT_SET].map((mode) => {
    const h = headers.find((x) => x.mode === mode) || {};
    const rh = retHeaders.find((x) => x.mode === mode) || {};
    const cell = cellByMode.get(mode) || {};
    const net = r2(n(h.gross) - n(h.discount) - n(rh.total));
    const cogs = r2(cell.cogs || 0);
    return {
      mode, label: mode === 'retail' ? 'Retail' : mode === 'wholesale' ? 'Wholesale' : NOT_SET,
      bills: Number(h.bills || 0), gross: r2(h.gross), discount: r2(h.discount),
      returns: r2(rh.total), return_docs: Number(rh.docs || 0),
      net_sale: net, tax: r2(h.tax), total_incl_tax: r2(h.total_incl_tax),
      qty: r3(cell.net_qty || 0), bonus_qty: r3(cell.bonus_qty || 0),
      cogs, profit: r2(net - cogs),
      margin_percent: net > 0 ? r2(((net - cogs) / net) * 100) : null,
      received: r2(h.received), due: r2(h.due),
      credit_bills: Number(h.credit_bills || 0),
      estimated_items: Number(cell.estimated_items || 0),
    };
  }).filter((m) => m.mode !== NOT_SET || m.bills > 0 || m.return_docs > 0);
  const sumModes = (list) => ({
    bills: list.reduce((s, m) => s + m.bills, 0),
    gross: r2(list.reduce((s, m) => s + m.gross, 0)),
    discount: r2(list.reduce((s, m) => s + m.discount, 0)),
    returns: r2(list.reduce((s, m) => s + m.returns, 0)),
    return_docs: list.reduce((s, m) => s + m.return_docs, 0),
    net_sale: r2(list.reduce((s, m) => s + m.net_sale, 0)),
    tax: r2(list.reduce((s, m) => s + m.tax, 0)),
    total_incl_tax: r2(list.reduce((s, m) => s + m.total_incl_tax, 0)),
    qty: r3(list.reduce((s, m) => s + m.qty, 0)),
    bonus_qty: r3(list.reduce((s, m) => s + m.bonus_qty, 0)),
    cogs: r2(list.reduce((s, m) => s + m.cogs, 0)),
    profit: r2(list.reduce((s, m) => s + m.profit, 0)),
    received: r2(list.reduce((s, m) => s + m.received, 0)),
    due: r2(list.reduce((s, m) => s + m.due, 0)),
    credit_bills: list.reduce((s, m) => s + m.credit_bills, 0),
  });
  const totals = sumModes(modes);
  totals.margin_percent = totals.net_sale > 0
    ? r2((totals.profit / totals.net_sale) * 100) : null;
  for (const m of modes) {
    m.share_percent = totals.net_sale !== 0
      ? r2((m.net_sale / totals.net_sale) * 100) : 0;
  }
  // Daily / monthly series: header net per mode per bucket.
  const bucketExpr = grain === 'monthly' ? 'SUBSTR(si.date, 1, 7)' : 'SUBSTR(si.date, 1, 10)';
  const retBucketExpr = grain === 'monthly' ? 'SUBSTR(sr.date, 1, 7)' : 'SUBSTR(sr.date, 1, 10)';
  const [seriesSale] = await conn.query(
    `SELECT ${bucketExpr} AS bucket,
            CASE WHEN si.sale_type = 'retail' THEN 'retail'
                 WHEN si.sale_type = 'wholesale' THEN 'wholesale'
                 ELSE '${NOT_SET}' END AS mode,
            COUNT(*) AS bills,
            COALESCE(SUM(si.gross_amount - COALESCE(si.item_discount, 0)
              - COALESCE(si.discount_amount, 0)), 0) AS net_before_returns
       FROM sale_invoices si
      WHERE si.date >= ? AND si.date < ?
        AND (si.status IS NULL OR si.status != 'reversed')
      GROUP BY bucket, mode ORDER BY bucket`, [from, toP]);
  const [seriesRet] = await conn.query(
    `SELECT ${retBucketExpr} AS bucket,
            CASE WHEN si.sale_type = 'retail' THEN 'retail'
                 WHEN si.sale_type = 'wholesale' THEN 'wholesale'
                 ELSE '${NOT_SET}' END AS mode,
            COALESCE(SUM(sr.total), 0) AS returns
       FROM sale_returns sr
       LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id
      WHERE sr.date >= ? AND sr.date < ?
      GROUP BY bucket, mode ORDER BY bucket`, [from, toP]);
  const seriesMap = new Map();
  const seriesRow = (bucket) => {
    if (!seriesMap.has(bucket)) {
      seriesMap.set(bucket, {
        bucket, retail_bills: 0, retail_net: 0,
        wholesale_bills: 0, wholesale_net: 0,
        not_set_bills: 0, not_set_net: 0, total_bills: 0, total_net: 0,
      });
    }
    return seriesMap.get(bucket);
  };
  const modeField = (mode) => (mode === 'retail' ? 'retail'
    : mode === 'wholesale' ? 'wholesale' : 'not_set');
  for (const r of seriesSale) {
    const row = seriesRow(r.bucket);
    const f = modeField(r.mode);
    row[`${f}_bills`] += Number(r.bills || 0);
    row[`${f}_net`] = r2(row[`${f}_net`] + n(r.net_before_returns));
  }
  for (const r of seriesRet) {
    const row = seriesRow(r.bucket);
    const f = modeField(r.mode);
    row[`${f}_net`] = r2(row[`${f}_net`] - n(r.returns));
  }
  const series = [...seriesMap.values()].sort((a, b) => a.bucket.localeCompare(b.bucket))
    .map((row) => ({
      ...row,
      total_bills: row.retail_bills + row.wholesale_bills + row.not_set_bills,
      total_net: r2(row.retail_net + row.wholesale_net + row.not_set_net),
    }));
  return {
    from, to, grain, definition: MODE_DEFINITION, modes, totals, series,
    estimated: modes.some((m) => m.estimated_items > 0),
  };
}

// ================= EXPORT / PRINT (real XLSX + CSV + landscape) ====
const escCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const escHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

// One table spec per report; CSV, XLSX and print all render the same
// numbers the screen shows. columns: [{key,label,format}]
function reportTable(kind, data, { urdu = false } = {}) {
  const col = (key, label, format = 'money') => ({
    key, label: heading(key, label, urdu), format,
  });
  if (kind === 'matrix') {
    const cellByKey = new Map(data.cells.map((c) => [`${c.a_key}|${c.b_key}`, c]));
    const columns = [
      col(data.view === 'company_product' ? 'company' : 'product', data.row_label, 'text'),
      ...data.cols.map((c) => ({ key: `col:${c.key}`, label: c.label, format: 'money' })),
      col('total', 'Total'), col('qty', 'Net Qty', 'qty'),
      col('bonus', 'Bonus Qty', 'qty'), col('last_date', 'Last Date', 'text'),
    ];
    const rows = data.rows.map((r) => {
      const row = { [columns[0].key]: r.label, total: r.net_value,
        qty: r.net_qty, bonus: r.bonus_qty, last_date: r.last_date || '' };
      for (const c of data.cols) {
        const cell = cellByKey.get(`${r.key}|${c.key}`);
        row[`col:${c.key}`] = cell ? cell.net_value : 0;
      }
      return row;
    });
    const totals = { [columns[0].key]: 'TOTAL', total: data.totals.net_value,
      qty: data.totals.net_qty, bonus: data.totals.bonus_qty, last_date: '' };
    for (const c of data.cols) totals[`col:${c.key}`] = c.net_value;
    return {
      title: `Sales Matrix — ${data.row_label} x ${data.col_label}`,
      subtitle: `${data.from} to ${data.to} · cell = net value (Rs) · ${data.definition}`,
      columns, rows, totals,
      extraSheets: [{
        title: 'Zero and Stopped Buyers',
        columns: [
          col('customer', 'Customer', 'text'), col('town', 'Town', 'text'),
          col('salesman', 'Salesman', 'text'),
          col('last_date', 'Last Bought', 'text'),
          col('qty', 'Previous Qty', 'qty'), col('value', 'Previous Value'),
          { key: 'status', label: 'Status', format: 'text' },
        ],
        rows: [
          ...data.stopped.map((s) => ({
            customer: s.customer_name, town: s.town_name,
            salesman: s.salesman_name, last_date: s.last_date || '',
            qty: s.previous_qty, value: s.previous_value, status: 'Stopped',
          })),
          ...data.zero_buyers
            .filter((z) => !data.stopped.some((s) => s.customer_id === z.customer_id))
            .map((z) => ({
              customer: z.customer_name, town: z.town_name,
              salesman: z.salesman_name, last_date: z.last_date || '',
              qty: 0, value: 0, status: 'Zero buyer',
            })),
        ],
        totals: null,
      }],
    };
  }
  if (kind === 'scheme_cost') {
    const columns = [
      col('scheme', data.group_by === 'scheme' ? 'Scheme'
        : data.group_by[0].toUpperCase() + data.group_by.slice(1), 'text'),
      col('qty', 'Net Paid Qty', 'qty'), col('bonus', 'Bonus Qty', 'qty'),
      col('cost', 'Bonus at Cost'), col('trade', 'Bonus at Trade'),
      col('retail_value', 'Bonus at Retail'),
      col('discount', 'Scheme Discount'),
      col('hidden_discount', 'Extra (Hidden) Discount'),
      col('late_discount', 'Late Discount'), col('true_cost', 'True Cost'),
      col('sales', 'Net Sale'), col('net_rate', 'Net Rate / Unit'),
      col('profit', 'Profit'), col('margin', 'Margin %', 'qty'),
      col('rest_due', 'Rest Bonus Due Qty', 'qty'),
    ];
    const mapRow = (r) => ({
      scheme: r.label, qty: r.net_paid_qty, bonus: r.bonus_qty,
      cost: r.bonus_at_cost, trade: r.bonus_at_trade,
      retail_value: r.bonus_at_retail, discount: r.scheme_discount,
      hidden_discount: r.hidden_discount, late_discount: r.late_discount,
      true_cost: r.true_cost, sales: r.net_sale, net_rate: r.net_rate ?? '',
      profit: r.profit, margin: r.margin_percent ?? '',
      rest_due: r3(r.rest_owed_units + r.rest_expected_units),
    });
    return {
      title: 'Bonus & Hidden Discount — True Cost',
      subtitle: `${data.from} to ${data.to} · by ${data.group_by} · ${data.definition}`,
      columns, rows: data.rows.map(mapRow),
      totals: { ...mapRow(data.totals), scheme: 'TOTAL' },
      extraSheets: [{
        title: 'Rest Bonus Due',
        columns: [
          col('customer', 'Customer', 'text'), col('product', 'Product', 'text'),
          col('scheme', 'Scheme', 'text'), col('qty', 'Progress Qty', 'qty'),
          col('rest_due', 'Due Units', 'qty'), col('cost', 'Value at Cost'),
          col('trade', 'Value at Trade'), col('retail_value', 'Value at Retail'),
        ],
        rows: data.rest_due.map((r) => ({
          customer: r.customer_name, product: r.product_name,
          scheme: `${r.scheme_number} — ${r.scheme_name}`,
          qty: r.progress_qty, rest_due: r.due_units,
          cost: r.value_at_cost, trade: r.value_at_trade,
          retail_value: r.value_at_retail,
        })),
        totals: {
          customer: 'TOTAL', product: '', scheme: '', qty: '',
          rest_due: data.rest_totals.due_units,
          cost: data.rest_totals.value_at_cost,
          trade: data.rest_totals.value_at_trade,
          retail_value: data.rest_totals.value_at_retail,
        },
      }],
    };
  }
  if (kind === 'compare') {
    const columns = [
      col('metric', 'Detail', 'text'),
      { key: 'current', label: `${heading('current', 'This Period', urdu)} (${data.current_range.from} to ${data.current_range.to})`, format: 'money' },
      { key: 'previous', label: `${heading('previous', 'Previous Period', urdu)} (${data.previous_range.from} to ${data.previous_range.to})`, format: 'money' },
      col('change', 'Change'), { key: 'change_percent', label: 'Change %', format: 'qty' },
    ];
    return {
      title: `Period Comparison — ${data.label}`,
      subtitle: data.definition, columns,
      rows: data.rows.map((r) => ({
        metric: r.label, current: r.current, previous: r.previous,
        change: r.change, change_percent: r.change_percent ?? '',
      })),
      totals: null, extraSheets: [],
    };
  }
  // mode_picture
  const columns = [
    col('mode', 'Mode', 'text'), col('bills', 'Bills', 'int'),
    col('sales', 'Gross'), col('discount', 'Discount'),
    col('returns', 'Returns'), col('value', 'Net Sale'),
    col('qty', 'Net Qty', 'qty'), col('bonus', 'Bonus Qty', 'qty'),
    col('cost', 'COGS'), col('profit', 'Profit'),
    col('margin', 'Margin %', 'qty'), col('due', 'Due'),
    col('credit_bills', 'Credit Bills', 'int'),
  ];
  const mapRow = (m) => ({
    mode: m.label, bills: m.bills, sales: m.gross, discount: m.discount,
    returns: m.returns, value: m.net_sale, qty: m.qty, bonus: m.bonus_qty,
    cost: m.cogs, profit: m.profit, margin: m.margin_percent ?? '',
    due: m.due, credit_bills: m.credit_bills,
  });
  return {
    title: 'Retail vs Wholesale Picture',
    subtitle: `${data.from} to ${data.to} · ${data.definition}`,
    columns, rows: data.modes.map(mapRow),
    totals: { ...mapRow({ ...data.totals, label: 'TOTAL' }) },
    extraSheets: [{
      title: data.grain === 'monthly' ? 'Monthly' : 'Daily',
      columns: [
        col('period', data.grain === 'monthly' ? 'Month' : 'Date', 'text'),
        { key: 'retail_bills', label: 'Retail Bills', format: 'int' },
        { key: 'retail_net', label: 'Retail Net', format: 'money' },
        { key: 'wholesale_bills', label: 'Wholesale Bills', format: 'int' },
        { key: 'wholesale_net', label: 'Wholesale Net', format: 'money' },
        { key: 'total_bills', label: 'Total Bills', format: 'int' },
        { key: 'total_net', label: 'Total Net', format: 'money' },
      ],
      rows: data.series, totals: {
        period: 'TOTAL',
        retail_bills: data.series.reduce((s, r) => s + r.retail_bills, 0),
        retail_net: r2(data.series.reduce((s, r) => s + r.retail_net, 0)),
        wholesale_bills: data.series.reduce((s, r) => s + r.wholesale_bills, 0),
        wholesale_net: r2(data.series.reduce((s, r) => s + r.wholesale_net, 0)),
        total_bills: data.series.reduce((s, r) => s + r.total_bills, 0),
        total_net: r2(data.series.reduce((s, r) => s + r.total_net, 0)),
      },
    }],
  };
}

function tableCsv(table) {
  const lines = [table.columns.map((c) => escCsv(c.label)).join(',')];
  for (const row of table.rows) {
    lines.push(table.columns.map((c) => escCsv(row[c.key] ?? '')).join(','));
  }
  if (table.totals) {
    lines.push(table.columns.map((c) => escCsv(table.totals[c.key] ?? '')).join(','));
  }
  for (const extra of table.extraSheets || []) {
    lines.push('', escCsv(extra.title));
    lines.push(extra.columns.map((c) => escCsv(c.label)).join(','));
    for (const row of extra.rows) {
      lines.push(extra.columns.map((c) => escCsv(row[c.key] ?? '')).join(','));
    }
    if (extra.totals) {
      lines.push(extra.columns.map((c) => escCsv(extra.totals[c.key] ?? '')).join(','));
    }
  }
  return lines.join('\n');
}

function tableXlsx(table, shopName = 'Karobar') {
  const sheet = (t, name) => ({
    name,
    titleRows: [shopName, t.title, t.subtitle || ''],
    columns: t.columns.map((c) => ({
      header: c.label,
      width: c.format === 'text' ? 30 : 16,
      format: c.format === 'int' ? 'int' : c.format === 'qty' ? 'qty'
        : c.format === 'money' ? 'money' : 'text',
    })),
    rows: t.rows.map((row) => t.columns.map((c) => row[c.key] ?? '')),
    totalsRow: t.totals ? t.columns.map((c) => t.totals[c.key] ?? '') : null,
  });
  const sheets = [sheet(table, table.title.slice(0, 28))];
  for (const extra of table.extraSheets || []) {
    sheets.push(sheet({ ...extra, subtitle: table.subtitle }, extra.title.slice(0, 28)));
  }
  return buildXlsx(sheets, { title: table.title });
}

// Print: A4 landscape, headings repeat, Urdu headings RTL when asked.
function tablePrintHtml(table, { shopName = 'Karobar', urdu = false } = {}) {
  const fmt = (v, format) => {
    if (v === '' || v === null || v === undefined) return '';
    if (typeof v === 'number') {
      return format === 'int' || format === 'qty'
        ? String(v) : v.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    return escHtml(v);
  };
  const render = (t) => `
    <h2>${escHtml(t.title)}</h2>
    ${t.subtitle ? `<p class="sub">${escHtml(t.subtitle)}</p>` : ''}
    <table>
      <thead><tr>${t.columns.map((c) => `<th class="${c.format === 'text' ? 'l' : 'r'}">${escHtml(c.label)}</th>`).join('')}</tr></thead>
      <tbody>${t.rows.map((row) => `<tr>${t.columns.map((c) => `<td class="${c.format === 'text' ? 'l' : 'r'}">${fmt(row[c.key], c.format)}</td>`).join('')}</tr>`).join('')}</tbody>
      ${t.totals ? `<tfoot><tr>${t.columns.map((c) => `<td class="${c.format === 'text' ? 'l' : 'r'}">${fmt(t.totals[c.key], c.format)}</td>`).join('')}</tr></tfoot>` : ''}
    </table>`;
  return `<!doctype html><html lang="${urdu ? 'ur' : 'en'}"><head><meta charset="utf-8">
<title>${escHtml(table.title)}</title>
<style>
@page { size: A4 landscape; margin: 10mm; }
body { font-family: Arial, sans-serif; color: #111; margin: 0; }
h1 { font-size: 18px; margin: 0 0 2px; }
h2 { font-size: 15px; margin: 14px 0 2px; }
.sub { font-size: 11px; color: #444; margin: 0 0 8px; }
table { border-collapse: collapse; width: 100%; font-size: 11px; }
thead { display: table-header-group; }
th { background: #164e63; color: #fff; padding: 5px 6px; ${urdu ? 'direction: rtl;' : ''} }
td { border-bottom: 1px solid #ddd; padding: 4px 6px; }
tfoot td { font-weight: 700; border-top: 2px solid #164e63; }
.l { text-align: left; } .r { text-align: right; }
@media print { button { display: none; } }
</style></head><body>
<h1>${escHtml(shopName)}</h1>
${render(table)}
${(table.extraSheets || []).map(render).join('')}
<script>window.addEventListener('load', () => setTimeout(() => window.print(), 150));</script>
</body></html>`;
}

module.exports = {
  REPORTS47_PERMISSIONS, ensureReports47Schema,
  MATRIX_VIEWS, MATRIX_DEFINITION, SCHEME_COST_DEFINITION,
  COMPARE_DEFINITION, MODE_DEFINITION, COMPARE_METRICS,
  URDU_HEADINGS, heading, variance, periodRanges,
  salesMatrix, matrixDrill, schemeCostReport,
  periodMetrics, periodComparison, compareDrill, modePicture,
  reportTable, tableCsv, tableXlsx, tablePrintHtml,
};

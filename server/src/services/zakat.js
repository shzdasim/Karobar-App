// Zakat snapshot (2026-12-14, R&D: zakat-advance-tax-rd.md §2/§4B).
// Shop stock, cash/bank and customer udhaar are SELF-ASSESSED: the app
// is a calculator, not a fatwa. Every scholarly difference is a setting
// with a plain-language label, never silently hard-coded:
//   stock valuation  retail selling (mainstream) / wholesale / cost
//   nisab basis      silver 52.5 tola (default for cash/trade in PK) /
//                    gold 7.5 tola; metal price per tola entered manually
//                    (no verified free feed — never hard-code a figure)
//   receivables      doubtful % excluded from the base
//   liabilities      due within 12 months (Hanafi/AAOIFI) / due now /
//                    none (Shafi'i view)
//   advance tax      refundable 236H receivable included only on toggle
//   anniversary      Hijri / 1 Ramadan -> 2.5%; Gregorian (solar year)
//                    -> 2.577% (AAOIFI)
// Balances are live-current and backdated reconstruction is unreliable,
// so a snapshot CAPTURES and freezes the figures on the day: draft ->
// review/edit manual lines -> finalise = immutable (revisions create a
// new linked draft, never a silent edit). Paid tracking is a ledger of
// payments against a finalised snapshot.
const { pool } = require('../db');
const { r2 } = require('./invoiceCalc');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

const VALUATION_BASES = ['retail', 'wholesale', 'cost'];
const NISAB_BASES = ['silver', 'gold'];
const LIABILITIES_MODES = ['due_12m', 'due_now', 'none'];
const ANNIVERSARY_TYPES = ['hijri', 'ramadan', 'gregorian'];
const SILVER_NISAB_TOLA = 52.5;
const GOLD_NISAB_TOLA = 7.5;
const PAYMENT_METHODS = ['cash', 'bank', 'bank_deducted', 'advance', 'other'];

const SETTINGS_COLUMNS = [
  ['zakat_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['zakat_valuation_basis', "VARCHAR(16) NOT NULL DEFAULT 'retail'"],
  ['zakat_nisab_basis', "VARCHAR(16) NOT NULL DEFAULT 'silver'"],
  ['zakat_silver_price_per_tola', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['zakat_gold_price_per_tola', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['zakat_metal_price_date', 'TEXT NULL'],
  ['zakat_metal_price_source', 'VARCHAR(255) NULL'],
  ['zakat_doubtful_percent', 'DECIMAL(5,2) NOT NULL DEFAULT 0'],
  ['zakat_liabilities_mode', "VARCHAR(16) NOT NULL DEFAULT 'due_12m'"],
  ['zakat_include_advance_tax', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['zakat_anniversary_type', "VARCHAR(16) NOT NULL DEFAULT 'hijri'"],
  ['zakat_anniversary_date', 'TEXT NULL'],
];

function snapshotsTableSql(sqlite) {
  const pk = sqlite ? 'id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL' : 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
  const money = sqlite ? 'NUMERIC(15,2)' : 'DECIMAL(15,2)';
  const dt = sqlite ? 'TEXT' : 'DATETIME';
  const tail = sqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
  return `CREATE TABLE IF NOT EXISTS zakat_snapshots (
    ${pk},
    snapshot_date TEXT NOT NULL,
    title VARCHAR(255) NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'draft',
    revision_of_id INTEGER NULL,
    revision_number INTEGER NOT NULL DEFAULT 1,
    valuation_basis VARCHAR(16) NOT NULL DEFAULT 'retail',
    nisab_basis VARCHAR(16) NOT NULL DEFAULT 'silver',
    silver_price_per_tola ${money} NOT NULL DEFAULT 0,
    gold_price_per_tola ${money} NOT NULL DEFAULT 0,
    metal_price_date TEXT NULL,
    metal_price_source VARCHAR(255) NULL,
    doubtful_percent ${sqlite ? 'NUMERIC(5,2)' : 'DECIMAL(5,2)'} NOT NULL DEFAULT 0,
    liabilities_mode VARCHAR(16) NOT NULL DEFAULT 'due_12m',
    include_advance_tax INTEGER NOT NULL DEFAULT 0,
    anniversary_type VARCHAR(16) NOT NULL DEFAULT 'hijri',
    anniversary_date TEXT NULL,
    rate_percent ${sqlite ? 'NUMERIC(6,3)' : 'DECIMAL(6,3)'} NOT NULL DEFAULT 2.5,
    stock_value ${money} NOT NULL DEFAULT 0,
    stock_retail_value ${money} NOT NULL DEFAULT 0,
    stock_wholesale_value ${money} NOT NULL DEFAULT 0,
    stock_cost_value ${money} NOT NULL DEFAULT 0,
    expired_stock_value ${money} NOT NULL DEFAULT 0,
    cash_bank_total ${money} NOT NULL DEFAULT 0,
    receivables_total ${money} NOT NULL DEFAULT 0,
    receivables_included ${money} NOT NULL DEFAULT 0,
    advance_tax_receivable ${money} NOT NULL DEFAULT 0,
    assets_total ${money} NOT NULL DEFAULT 0,
    supplier_payables_total ${money} NOT NULL DEFAULT 0,
    manual_liabilities_total ${money} NOT NULL DEFAULT 0,
    liabilities_deducted ${money} NOT NULL DEFAULT 0,
    zakatable_base ${money} NOT NULL DEFAULT 0,
    nisab_amount ${money} NOT NULL DEFAULT 0,
    nisab_met INTEGER NOT NULL DEFAULT 0,
    zakat_due ${money} NOT NULL DEFAULT 0,
    notes TEXT NULL,
    created_by INTEGER NULL,
    finalised_by INTEGER NULL,
    finalised_at ${dt} NULL,
    terminal_id INTEGER NULL,
    created_at ${dt} NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at ${dt} NULL DEFAULT CURRENT_TIMESTAMP
  )${tail}`;
}
function linesTableSql(sqlite) {
  const pk = sqlite ? 'id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL' : 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
  const money = sqlite ? 'NUMERIC(15,2)' : 'DECIMAL(15,2)';
  const dt = sqlite ? 'TEXT' : 'DATETIME';
  const tail = sqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
  return `CREATE TABLE IF NOT EXISTS zakat_snapshot_lines (
    ${pk},
    snapshot_id INTEGER NOT NULL,
    line_type VARCHAR(24) NOT NULL,
    label VARCHAR(255) NOT NULL,
    party_type VARCHAR(16) NULL,
    party_id INTEGER NULL,
    account_id INTEGER NULL,
    quantity ${sqlite ? 'NUMERIC(15,3)' : 'DECIMAL(15,3)'} NULL,
    amount ${money} NOT NULL DEFAULT 0,
    included_amount ${money} NOT NULL DEFAULT 0,
    due_date TEXT NULL,
    is_manual INTEGER NOT NULL DEFAULT 0,
    detail TEXT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at ${dt} NULL DEFAULT CURRENT_TIMESTAMP
  )${tail}`;
}
function paymentsTableSql(sqlite) {
  const pk = sqlite ? 'id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL' : 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
  const money = sqlite ? 'NUMERIC(15,2)' : 'DECIMAL(15,2)';
  const dt = sqlite ? 'TEXT' : 'DATETIME';
  const tail = sqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
  return `CREATE TABLE IF NOT EXISTS zakat_payments (
    ${pk},
    snapshot_id INTEGER NOT NULL,
    payment_date TEXT NOT NULL,
    amount ${money} NOT NULL DEFAULT 0,
    recipient VARCHAR(255) NULL,
    method VARCHAR(24) NOT NULL DEFAULT 'cash',
    account_id INTEGER NULL,
    reference VARCHAR(255) NULL,
    notes TEXT NULL,
    idempotency_key VARCHAR(191) NULL,
    created_by INTEGER NULL,
    terminal_id INTEGER NULL,
    created_at ${dt} NULL DEFAULT CURRENT_TIMESTAMP
  )${tail}`;
}

let schemaReady = null;
// Runtime ensure for DBs the migrator has not touched yet (advance-tax /
// insurance pattern). MUST run outside a transaction: MySQL DDL
// implicit-commits.
function ensureZakatSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const [existing] = await pool.query('SHOW COLUMNS FROM settings');
      const have = new Set(existing.map((c) => c.Field));
      for (const [col, def] of SETTINGS_COLUMNS) {
        if (!have.has(col)) {
          const sqlDef = isSqlite
            ? def.replace('TINYINT(1)', 'INTEGER')
              .replace(/DECIMAL\((\d+),(\d+)\)/g, 'NUMERIC($1,$2)')
            : def;
          try { await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${sqlDef}`); }
          catch (_) { /* concurrent ensure: migrator is the backstop */ }
        }
      }
      await pool.query(snapshotsTableSql(isSqlite));
      await pool.query(linesTableSql(isSqlite));
      await pool.query(paymentsTableSql(isSqlite));
      // Idempotency key column for DBs created before it existed.
      try {
        const [payCols] = await pool.query('SHOW COLUMNS FROM zakat_payments');
        if (!payCols.some((c) => c.Field === 'idempotency_key')) {
          await pool.query('ALTER TABLE zakat_payments ADD COLUMN idempotency_key VARCHAR(191) NULL');
        }
      } catch (_) { /* migrator backstop */ }
      for (const idx of [
        'CREATE INDEX IF NOT EXISTS idx_zakat_snap_status_date ON zakat_snapshots (status, snapshot_date)',
        'CREATE INDEX IF NOT EXISTS idx_zakat_lines_snapshot ON zakat_snapshot_lines (snapshot_id)',
        'CREATE INDEX IF NOT EXISTS idx_zakat_payments_snapshot ON zakat_payments (snapshot_id)',
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_zakat_payments_idem ON zakat_payments (idempotency_key)',
      ]) {
        try { await pool.query(isSqlite ? idx : idx.replace('IF NOT EXISTS ', '')); } catch (_) { /* exists */ }
      }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

const pick = (v, allowed, dflt) => {
  const s = String(v ?? '').trim().toLowerCase();
  return allowed.includes(s) ? s : dflt;
};
const nonNeg = (v, dflt = 0) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? r2(n) : dflt;
};

function normalizeSettings(row = {}) {
  const doubtful = Number(row.zakat_doubtful_percent);
  return {
    zakat_enabled: Number(row.zakat_enabled ?? 0) === 1 ? 1 : 0,
    zakat_valuation_basis: pick(row.zakat_valuation_basis, VALUATION_BASES, 'retail'),
    zakat_nisab_basis: pick(row.zakat_nisab_basis, NISAB_BASES, 'silver'),
    zakat_silver_price_per_tola: nonNeg(row.zakat_silver_price_per_tola),
    zakat_gold_price_per_tola: nonNeg(row.zakat_gold_price_per_tola),
    zakat_metal_price_date: row.zakat_metal_price_date
      ? String(row.zakat_metal_price_date).slice(0, 10) : null,
    zakat_metal_price_source: row.zakat_metal_price_source || null,
    zakat_doubtful_percent: Number.isFinite(doubtful)
      ? Math.min(100, Math.max(0, r2(doubtful))) : 0,
    zakat_liabilities_mode: pick(row.zakat_liabilities_mode, LIABILITIES_MODES, 'due_12m'),
    zakat_include_advance_tax: Number(row.zakat_include_advance_tax ?? 0) === 1 ? 1 : 0,
    zakat_anniversary_type: pick(row.zakat_anniversary_type, ANNIVERSARY_TYPES, 'hijri'),
    zakat_anniversary_date: row.zakat_anniversary_date
      ? String(row.zakat_anniversary_date).slice(0, 10) : null,
  };
}

async function loadZakatSettings(conn = pool) {
  try {
    const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    return normalizeSettings(rows[0] || {});
  } catch (_) {
    return normalizeSettings({});
  }
}

function rateForAnniversary(type) {
  return type === 'gregorian' ? 2.577 : 2.5;
}
function nisabAmount(nisabBasis, silverPrice, goldPrice) {
  return nisabBasis === 'gold'
    ? r2(GOLD_NISAB_TOLA * nonNeg(goldPrice))
    : r2(SILVER_NISAB_TOLA * nonNeg(silverPrice));
}

// Pure calculation core (unit-tested): given captured line amounts and
// the snapshot parameters, produce every total. Base is floored at 0;
// zakat is 0 below nisab (exact boundary base == nisab IS due).
function computeZakat({
  stockRetail = 0, stockWholesale = 0, stockCost = 0, expiredByBasis = {},
  valuationBasis = 'retail', cashBankTotal = 0,
  receivablesTotal = 0, doubtfulPercent = 0,
  advanceTaxReceivable = 0, includeAdvanceTax = false,
  supplierPayablesTotal = 0, manualLiabilities = [],
  liabilitiesMode = 'due_12m', snapshotDate = null,
  nisabBasis = 'silver', silverPricePerTola = 0, goldPricePerTola = 0,
  anniversaryType = 'hijri',
} = {}) {
  const basis = pick(valuationBasis, VALUATION_BASES, 'retail');
  const stockByBasis = {
    retail: r2(Math.max(0, Number(stockRetail) || 0)),
    wholesale: r2(Math.max(0, Number(stockWholesale) || 0)),
    cost: r2(Math.max(0, Number(stockCost) || 0)),
  };
  const stockValue = stockByBasis[basis];
  const expiredValue = r2(Math.max(0, Number(expiredByBasis[basis]) || 0));
  const doubtful = Math.min(100, Math.max(0, Number(doubtfulPercent) || 0));
  const receivables = r2(Math.max(0, Number(receivablesTotal) || 0));
  const receivablesIncluded = r2(receivables * (1 - doubtful / 100));
  const advIncluded = includeAdvanceTax ? r2(Math.max(0, Number(advanceTaxReceivable) || 0)) : 0;
  const assetsTotal = r2(stockValue + r2(cashBankTotal) + receivablesIncluded + advIncluded);

  const mode = pick(liabilitiesMode, LIABILITIES_MODES, 'due_12m');
  const snap = snapshotDate ? String(snapshotDate).slice(0, 10) : null;
  const plus12m = snap ? addMonths(snap, 12) : null;
  const manualAmount = (l) => Math.max(0, Number(l.amount) || 0);
  const manualTotal = r2(manualLiabilities.reduce((s, l) => s + manualAmount(l), 0));
  const supplierPayables = r2(Math.max(0, Number(supplierPayablesTotal) || 0));
  let liabilitiesDeducted = 0;
  if (mode !== 'none') {
    // Supplier payables have no due date in the ledger: treated as due.
    liabilitiesDeducted = supplierPayables;
    for (const l of manualLiabilities) {
      const due = l.due_date ? String(l.due_date).slice(0, 10) : null;
      const counts = !due || !snap
        || (mode === 'due_now' ? due <= snap : due <= plus12m);
      if (counts) liabilitiesDeducted = r2(liabilitiesDeducted + manualAmount(l));
    }
  }
  const base = r2(Math.max(0, assetsTotal - liabilitiesDeducted));
  const nisab = nisabAmount(nisabBasis, silverPricePerTola, goldPricePerTola);
  const nisabMet = nisab > 0 && base >= nisab;
  const rate = rateForAnniversary(pick(anniversaryType, ANNIVERSARY_TYPES, 'hijri'));
  return {
    valuation_basis: basis,
    stock_value: stockValue,
    stock_retail_value: stockByBasis.retail,
    stock_wholesale_value: stockByBasis.wholesale,
    stock_cost_value: stockByBasis.cost,
    expired_stock_value: expiredValue,
    cash_bank_total: r2(cashBankTotal),
    receivables_total: receivables,
    receivables_included: receivablesIncluded,
    advance_tax_receivable: r2(Math.max(0, Number(advanceTaxReceivable) || 0)),
    advance_tax_included: advIncluded,
    assets_total: assetsTotal,
    supplier_payables_total: supplierPayables,
    manual_liabilities_total: manualTotal,
    liabilities_deducted: liabilitiesDeducted,
    zakatable_base: base,
    nisab_amount: nisab,
    nisab_met: nisabMet ? 1 : 0,
    rate_percent: rate,
    zakat_due: nisabMet ? r2(base * rate / 100) : 0,
  };
}

function addMonths(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  // Clamp to the target month's last day (2024-02-29 + 12m = 2025-02-28,
  // not 2025-03-01) so the due-within-12-months boundary never slips.
  const lastDay = new Date(Date.UTC(y, m + months, 0)).getUTCDate();
  const dt = new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay)));
  return dt.toISOString().slice(0, 10);
}

// ---- Live capture -------------------------------------------------------
// Stock by all three bases with expired batches excluded. Batch quantity
// is authoritative where batches exist; any product quantity beyond the
// batch total (or products with no batches) is valued at product prices
// and noted, so the capture reconciles to products.quantity minus the
// expired batch quantity.
async function captureStock(conn, snapshotDate) {
  const [batches] = await conn.query(
    `SELECT b.product_id, b.quantity, b.expiry_date,
            b.unit_sale_price AS b_retail, b.whole_sale_unit_price AS b_wholesale,
            b.unit_purchase_price AS b_cost,
            p.pack_size, p.quantity AS product_qty, p.avg_price,
            p.unit_sale_price AS p_retail, p.whole_sale_unit_price AS p_wholesale,
            p.unit_purchase_price AS p_cost,
            p.pack_sale_price, p.whole_sale_pack_price, p.pack_purchase_price
     FROM batches b JOIN products p ON p.id = b.product_id
     WHERE b.quantity > 0`);
  const rawPerUnit = (row, kind) => {
    const packSize = Number(row.pack_size) > 0 ? Number(row.pack_size) : 1;
    if (kind === 'retail') {
      return Number(row.b_retail) > 0 ? Number(row.b_retail)
        : Number(row.p_retail) > 0 ? Number(row.p_retail)
          : (Number(row.pack_sale_price) || 0) / packSize;
    }
    if (kind === 'wholesale') {
      const w = Number(row.b_wholesale) > 0 ? Number(row.b_wholesale)
        : Number(row.p_wholesale) > 0 ? Number(row.p_wholesale)
          : (Number(row.whole_sale_pack_price) || 0) / packSize;
      return w > 0 ? w : rawPerUnit(row, 'retail');
    }
    return Number(row.avg_price) > 0 ? Number(row.avg_price)
      : Number(row.b_cost) > 0 ? Number(row.b_cost)
        : Number(row.p_cost) > 0 ? Number(row.p_cost)
          : (Number(row.pack_purchase_price) || 0) / packSize;
  };
  // Corrupt negative prices must never subtract from the zakatable base.
  const perUnit = (row, kind) => Math.max(0, rawPerUnit(row, kind) || 0);
  const totals = { retail: 0, wholesale: 0, cost: 0 };
  const expired = { retail: 0, wholesale: 0, cost: 0 };
  const batchQtyByProduct = new Map();
  const productRows = new Map();
  let includedQty = 0; let expiredQty = 0;
  for (const row of batches) {
    const qty = Number(row.quantity) || 0;
    batchQtyByProduct.set(row.product_id, (batchQtyByProduct.get(row.product_id) || 0) + qty);
    productRows.set(row.product_id, row);
    const expiry = row.expiry_date ? String(row.expiry_date).slice(0, 10) : null;
    const isExpired = expiry !== null && expiry < snapshotDate;
    for (const kind of VALUATION_BASES) {
      const v = qty * perUnit(row, kind);
      if (isExpired) expired[kind] += v; else totals[kind] += v;
    }
    if (isExpired) expiredQty += qty; else includedQty += qty;
  }
  // Residual / batch-less product quantity.
  const [products] = await conn.query(
    `SELECT id, pack_size, quantity, avg_price, unit_sale_price AS p_retail,
            whole_sale_unit_price AS p_wholesale, unit_purchase_price AS p_cost,
            pack_sale_price, whole_sale_pack_price, pack_purchase_price
     FROM products WHERE quantity > 0`);
  let residualQty = 0; let residualProducts = 0;
  for (const p of products) {
    const residual = (Number(p.quantity) || 0) - (batchQtyByProduct.get(p.id) || 0);
    if (residual > 0) {
      residualQty += residual; residualProducts += 1; includedQty += residual;
      for (const kind of VALUATION_BASES) totals[kind] += residual * perUnit(p, kind);
    }
  }
  for (const kind of VALUATION_BASES) { totals[kind] = r2(totals[kind]); expired[kind] = r2(expired[kind]); }
  return {
    totals, expired, includedQty, expiredQty, residualQty, residualProducts,
    productCount: products.length,
  };
}

async function captureAccounts(conn) {
  const [rows] = await conn.query(
    `SELECT id, name, type, COALESCE(current_balance, 0) AS current_balance
     FROM accounts WHERE is_active = 1 ORDER BY type, name`);
  return rows.map((a) => ({
    account_id: Number(a.id), label: a.name, type: a.type,
    amount: r2(a.current_balance),
  }));
}

// Per-customer receivables — same netting as reports.js
// totalReceivablesBalance (walk-ins excluded, allocated receipts not
// double-counted), grouped so each customer is a snapshot line.
async function captureReceivables(conn) {
  const [walkIn] = await conn.query(
    `SELECT id FROM customers WHERE UPPER(name) LIKE '%WALK-IN%' OR UPPER(name) LIKE '%WALK IN%' OR UPPER(name) LIKE '%WALK_IN%' OR UPPER(name) LIKE '%WALKIN%'`);
  const walkInIds = walkIn.map((r) => r.id);
  const notIn = walkInIds.length ? ` AND cl.customer_id NOT IN (${walkInIds.map(() => '?').join(',')})` : '';
  const [invRows] = await conn.query(
    `SELECT cl.customer_id, c.name AS customer_name,
            COALESCE(SUM(cl.invoice_total), 0) AS total_inv,
            COALESCE(SUM(CASE WHEN si.id IS NOT NULL THEN LEAST(COALESCE(cl.invoice_total, 0), GREATEST(COALESCE(si.total_receive, 0), 0)) WHEN COALESCE(cl.total_received, 0) < COALESCE(cl.invoice_total, 0) THEN COALESCE(cl.total_received, 0) ELSE COALESCE(cl.invoice_total, 0) END), 0) AS received_on_inv
     FROM customer_ledgers cl
     LEFT JOIN sale_invoices si ON si.id = cl.sale_invoice_id
     LEFT JOIN customers c ON c.id = cl.customer_id
     WHERE cl.customer_id IS NOT NULL AND cl.entry_type IN ('invoice', 'manual')
       AND (cl.sale_invoice_id IS NULL OR si.status IS NULL OR si.status != 'reversed')${notIn}
     GROUP BY cl.customer_id, c.name`,
    walkInIds);
  const [payRows] = await conn.query(
    `SELECT cl.customer_id, c.name AS customer_name, COALESCE(SUM(CASE WHEN cl.money_direction = 'paid' THEN -GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) ELSE GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) END), 0) AS total_credited
     FROM customer_ledgers cl
     LEFT JOIN payments pay ON pay.id = cl.payment_id
     LEFT JOIN customers c ON c.id = cl.customer_id
     WHERE cl.customer_id IS NOT NULL AND cl.entry_type = 'payment'
       AND (pay.status IS NULL OR pay.status != 'reversed')${walkInIds.length ? ` AND cl.customer_id NOT IN (${walkInIds.map(() => '?').join(',')})` : ''}
     GROUP BY cl.customer_id, c.name`,
    walkInIds);
  const payMap = new Map(payRows.map((r) => [r.customer_id, Number(r.total_credited) || 0]));
  const invByCustomer = new Map(invRows.map((inv) => [inv.customer_id, inv]));
  const nameByCustomer = new Map([
    ...invRows.map((inv) => [inv.customer_id, inv.customer_name]),
    ...payRows.map((r) => [r.customer_id, r.customer_name]),
  ]);
  const out = [];
  for (const customerId of new Set([...invByCustomer.keys(), ...payMap.keys()])) {
    const inv = invByCustomer.get(customerId);
    const net = r2(((inv ? Number(inv.total_inv) - Number(inv.received_on_inv) : 0))
      - (payMap.get(customerId) || 0));
    if (net > 0) {
      out.push({ party_id: Number(customerId), label: nameByCustomer.get(customerId) || `Customer #${customerId}`, amount: net });
    }
  }
  return out.sort((a, b) => b.amount - a.amount);
}

// Per-supplier payables — same netting as reports.js
// bulkSupplierNetBalances, for every supplier with ledger/credit rows.
async function capturePayables(conn) {
  const [ledgerRows] = await conn.query(
    `SELECT sl.*, s.name AS supplier_name, pi.total_amount AS pi_total_amount,
            pi.total_paid AS pi_total_paid, pi.status AS pi_status
     FROM supplier_ledgers sl
     LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
     LEFT JOIN suppliers s ON s.id = sl.supplier_id
     WHERE sl.supplier_id IS NOT NULL`);
  const linkedInvIds = [...new Set(ledgerRows.map((r) => r.purchase_invoice_id).filter(Boolean))];
  const [unlinked] = await conn.query(
    `SELECT id, supplier_id, total_amount, total_paid FROM purchase_invoices
     WHERE supplier_id IS NOT NULL AND invoice_type = 'credit'
       AND (status IS NULL OR status != 'reversed')`);
  const allInvIds = [...new Set([...linkedInvIds, ...unlinked.map((u) => u.id)])];
  let allocated = {};
  if (allInvIds.length) {
    try {
      const [rows] = await conn.query(
        `SELECT pa.invoice_id, COALESCE(SUM(pa.amount), 0) AS total_allocated
         FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id
         WHERE pa.invoice_type = 'purchase_invoice' AND pa.invoice_id IN (${allInvIds.map(() => '?').join(',')})
           AND p.status = 'posted' GROUP BY pa.invoice_id`,
        allInvIds);
      allocated = Object.fromEntries(rows.map((r) => [r.invoice_id, Number(r.total_allocated) || 0]));
    } catch (_) { /* allocations table absent on old DBs */ }
  }
  const names = new Map();
  const bySupplier = new Map();
  const bucket = (sid) => {
    if (!bySupplier.has(sid)) bySupplier.set(sid, { invoiced: 0, paidOnInvoice: 0, paymentsDebited: 0 });
    return bySupplier.get(sid);
  };
  for (const row of ledgerRows) {
    const sid = row.supplier_id;
    if (row.supplier_name) names.set(sid, row.supplier_name);
    const b = bucket(sid);
    if (row.entry_type === 'invoice' && row.purchase_invoice_id) {
      if (row.pi_status === 'reversed') continue;
      const invTotal = Number(row.pi_total_amount ?? row.invoice_total) || 0;
      const rawPaid = Number(row.pi_total_paid ?? row.total_paid) || 0;
      b.paidOnInvoice += Math.max(0, Math.min(rawPaid - (allocated[row.purchase_invoice_id] || 0), invTotal));
      b.invoiced += invTotal;
    } else if (row.entry_type === 'invoice' || row.entry_type === 'manual') {
      const invTotal = Number(row.invoice_total) || 0;
      b.invoiced += invTotal;
      b.paidOnInvoice += Math.min(Number(row.total_paid) || 0, invTotal);
    } else if (row.entry_type === 'payment') {
      b.paymentsDebited += Number(row.debited_amount) || 0;
    }
  }
  for (const u of unlinked) {
    if (linkedInvIds.includes(u.id)) continue;
    const b = bucket(u.supplier_id);
    const uTotal = Number(u.total_amount) || 0;
    b.paidOnInvoice += Math.max(0, Math.min((Number(u.total_paid) || 0) - (allocated[u.id] || 0), uTotal));
    b.invoiced += uTotal;
  }
  const missingNames = [...bySupplier.keys()].filter((sid) => !names.has(sid));
  if (missingNames.length) {
    const [rows] = await conn.query(
      `SELECT id, name FROM suppliers WHERE id IN (${missingNames.map(() => '?').join(',')})`,
      missingNames);
    for (const r of rows) names.set(r.id, r.name);
  }
  const out = [];
  for (const [sid, b] of bySupplier) {
    const net = r2((b.invoiced - b.paidOnInvoice) - b.paymentsDebited);
    if (net > 0) {
      out.push({ party_id: Number(sid), label: names.get(sid) || `Supplier #${sid}`, amount: net });
    }
  }
  return out.sort((a, b) => b.amount - a.amount);
}

async function captureAdvanceTaxReceivable(conn) {
  try {
    const [[row]] = await conn.query(
      `SELECT COALESCE(SUM(amount), 0) AS v FROM advance_tax_entries WHERE direction = 'paid'`);
    return r2(Math.max(0, Number(row.v) || 0));
  } catch (_) {
    return 0; // advance-tax module not migrated yet
  }
}

async function captureLive(conn, snapshotDate) {
  const [stock, accounts, receivables, payables, advanceTax] = await Promise.all([
    captureStock(conn, snapshotDate),
    captureAccounts(conn),
    captureReceivables(conn),
    capturePayables(conn),
    captureAdvanceTaxReceivable(conn),
  ]);
  return { stock, accounts, receivables, payables, advanceTax };
}

// Build snapshot lines from a live capture (manual liabilities appended
// by the caller). included_amount is stamped by recalculate().
function linesFromCapture(capture, valuationBasis) {
  const lines = [];
  let sort = 0;
  const basis = pick(valuationBasis, VALUATION_BASES, 'retail');
  lines.push({
    line_type: 'stock', label: `Stock-in-trade (${basis} value, expired excluded)`,
    quantity: capture.stock.includedQty,
    amount: capture.stock.totals[basis],
    detail: JSON.stringify({
      retail: capture.stock.totals.retail,
      wholesale: capture.stock.totals.wholesale,
      cost: capture.stock.totals.cost,
      expired_retail: capture.stock.expired.retail,
      expired_wholesale: capture.stock.expired.wholesale,
      expired_cost: capture.stock.expired.cost,
      expired_qty: capture.stock.expiredQty,
      residual_qty: capture.stock.residualQty,
      residual_products: capture.stock.residualProducts,
      product_count: capture.stock.productCount,
    }),
    sort_order: sort++,
  });
  for (const a of capture.accounts) {
    lines.push({
      line_type: 'cash_bank', label: a.label, account_id: a.account_id,
      amount: a.amount, detail: a.type, sort_order: sort++,
    });
  }
  for (const r of capture.receivables) {
    lines.push({
      line_type: 'receivable', label: r.label, party_type: 'customer',
      party_id: r.party_id, amount: r.amount, sort_order: sort++,
    });
  }
  if (capture.advanceTax > 0) {
    lines.push({
      line_type: 'advance_tax', label: 'Advance tax receivable u/s 236H (refundable excess)',
      amount: capture.advanceTax, sort_order: sort++,
    });
  }
  for (const p of capture.payables) {
    lines.push({
      line_type: 'supplier_payable', label: p.label, party_type: 'supplier',
      party_id: p.party_id, amount: p.amount, sort_order: sort++,
    });
  }
  return lines;
}

// Recompute a snapshot's totals from its stored lines + parameters and
// stamp each line's included_amount. The single recalculation path for
// create / draft edit / revision, so the maths can never drift.
function recalculate(snapshot, lines) {
  const stockLine = lines.find((l) => l.line_type === 'stock');
  let stockDetail = {};
  try { stockDetail = JSON.parse(stockLine?.detail || '{}'); } catch (_) { /* legacy */ }
  const sum = (type) => r2(lines.filter((l) => l.line_type === type)
    .reduce((s, l) => s + (Number(l.amount) || 0), 0));
  const manual = lines.filter((l) => l.line_type === 'manual_liability')
    .map((l) => ({ amount: Number(l.amount) || 0, due_date: l.due_date || null }));
  const totals = computeZakat({
    stockRetail: stockDetail.retail ?? (snapshot.valuation_basis === 'retail' ? stockLine?.amount : 0),
    stockWholesale: stockDetail.wholesale ?? (snapshot.valuation_basis === 'wholesale' ? stockLine?.amount : 0),
    stockCost: stockDetail.cost ?? (snapshot.valuation_basis === 'cost' ? stockLine?.amount : 0),
    expiredByBasis: {
      retail: stockDetail.expired_retail || 0,
      wholesale: stockDetail.expired_wholesale || 0,
      cost: stockDetail.expired_cost || 0,
    },
    valuationBasis: snapshot.valuation_basis,
    cashBankTotal: sum('cash_bank'),
    receivablesTotal: sum('receivable'),
    doubtfulPercent: snapshot.doubtful_percent,
    advanceTaxReceivable: sum('advance_tax'),
    includeAdvanceTax: Number(snapshot.include_advance_tax) === 1,
    supplierPayablesTotal: sum('supplier_payable'),
    manualLiabilities: manual,
    liabilitiesMode: snapshot.liabilities_mode,
    snapshotDate: snapshot.snapshot_date,
    nisabBasis: snapshot.nisab_basis,
    silverPricePerTola: snapshot.silver_price_per_tola,
    goldPricePerTola: snapshot.gold_price_per_tola,
    anniversaryType: snapshot.anniversary_type,
  });
  const doubtful = Math.min(100, Math.max(0, Number(snapshot.doubtful_percent) || 0));
  const mode = pick(snapshot.liabilities_mode, LIABILITIES_MODES, 'due_12m');
  const snap = snapshot.snapshot_date ? String(snapshot.snapshot_date).slice(0, 10) : null;
  const plus12m = snap ? addMonths(snap, 12) : null;
  for (const l of lines) {
    const amt = Number(l.amount) || 0;
    if (l.line_type === 'stock') {
      l.amount = totals.stock_value;
      l.label = `Stock-in-trade (${totals.valuation_basis} value, expired excluded)`;
      l.included_amount = totals.stock_value;
    } else if (l.line_type === 'receivable') {
      l.included_amount = r2(amt * (1 - doubtful / 100));
    } else if (l.line_type === 'advance_tax') {
      l.included_amount = Number(snapshot.include_advance_tax) === 1 ? amt : 0;
    } else if (l.line_type === 'supplier_payable') {
      l.included_amount = mode === 'none' ? 0 : amt;
    } else if (l.line_type === 'manual_liability') {
      const due = l.due_date ? String(l.due_date).slice(0, 10) : null;
      const counts = mode !== 'none' && (!due || !snap
        || (mode === 'due_now' ? due <= snap : due <= plus12m));
      l.included_amount = counts ? amt : 0;
    } else {
      l.included_amount = amt;
    }
  }
  // Per-line doubtful rounding must reconcile to the total-level
  // receivables_included to the paisa (101 x Rs.0.01 at 50% would
  // otherwise drift): adjust the largest receivable line by the diff.
  const receivableLines = lines.filter((l) => l.line_type === 'receivable');
  if (receivableLines.length) {
    const lineSum = r2(receivableLines.reduce((s, l) => s + (Number(l.included_amount) || 0), 0));
    const diff = r2(totals.receivables_included - lineSum);
    if (diff !== 0) {
      const largest = receivableLines.reduce((a, b) => (
        (Number(b.included_amount) || 0) > (Number(a.included_amount) || 0) ? b : a));
      largest.included_amount = r2(Math.max(0, (Number(largest.included_amount) || 0) + diff));
    }
  }
  return totals;
}

function serializeSnapshot(r, extra = {}) {
  if (!r) return null;
  const money = (v) => r2(v);
  return {
    id: Number(r.id),
    snapshot_date: r.snapshot_date ? String(r.snapshot_date).slice(0, 10) : null,
    title: r.title,
    status: r.status,
    revision_of_id: r.revision_of_id === null || r.revision_of_id === undefined ? null : Number(r.revision_of_id),
    revision_number: Number(r.revision_number) || 1,
    valuation_basis: r.valuation_basis,
    nisab_basis: r.nisab_basis,
    silver_price_per_tola: money(r.silver_price_per_tola),
    gold_price_per_tola: money(r.gold_price_per_tola),
    metal_price_date: r.metal_price_date ? String(r.metal_price_date).slice(0, 10) : null,
    metal_price_source: r.metal_price_source,
    doubtful_percent: Number(r.doubtful_percent) || 0,
    liabilities_mode: r.liabilities_mode,
    include_advance_tax: Number(r.include_advance_tax) === 1,
    anniversary_type: r.anniversary_type,
    anniversary_date: r.anniversary_date ? String(r.anniversary_date).slice(0, 10) : null,
    rate_percent: Number(r.rate_percent) || 2.5,
    stock_value: money(r.stock_value),
    stock_retail_value: money(r.stock_retail_value),
    stock_wholesale_value: money(r.stock_wholesale_value),
    stock_cost_value: money(r.stock_cost_value),
    expired_stock_value: money(r.expired_stock_value),
    cash_bank_total: money(r.cash_bank_total),
    receivables_total: money(r.receivables_total),
    receivables_included: money(r.receivables_included),
    advance_tax_receivable: money(r.advance_tax_receivable),
    assets_total: money(r.assets_total),
    supplier_payables_total: money(r.supplier_payables_total),
    manual_liabilities_total: money(r.manual_liabilities_total),
    liabilities_deducted: money(r.liabilities_deducted),
    zakatable_base: money(r.zakatable_base),
    nisab_amount: money(r.nisab_amount),
    nisab_met: Number(r.nisab_met) === 1,
    zakat_due: money(r.zakat_due),
    notes: r.notes,
    created_by: r.created_by === null || r.created_by === undefined ? null : Number(r.created_by),
    finalised_by: r.finalised_by === null || r.finalised_by === undefined ? null : Number(r.finalised_by),
    finalised_at: r.finalised_at || null,
    created_at: r.created_at || null,
    updated_at: r.updated_at || null,
    ...extra,
  };
}

function serializeLine(r) {
  return {
    id: r.id === null || r.id === undefined ? null : Number(r.id),
    snapshot_id: r.snapshot_id === null || r.snapshot_id === undefined ? null : Number(r.snapshot_id),
    line_type: r.line_type,
    label: r.label,
    party_type: r.party_type || null,
    party_id: r.party_id === null || r.party_id === undefined ? null : Number(r.party_id),
    account_id: r.account_id === null || r.account_id === undefined ? null : Number(r.account_id),
    quantity: r.quantity === null || r.quantity === undefined ? null : Number(r.quantity),
    amount: r2(r.amount),
    included_amount: r2(r.included_amount),
    due_date: r.due_date ? String(r.due_date).slice(0, 10) : null,
    is_manual: Number(r.is_manual) === 1,
    detail: r.detail || null,
    sort_order: Number(r.sort_order) || 0,
  };
}

function serializePayment(r) {
  return {
    id: Number(r.id),
    snapshot_id: Number(r.snapshot_id),
    payment_date: r.payment_date ? String(r.payment_date).slice(0, 10) : null,
    amount: r2(r.amount),
    recipient: r.recipient,
    method: r.method,
    account_id: r.account_id === null || r.account_id === undefined ? null : Number(r.account_id),
    reference: r.reference,
    notes: r.notes,
    idempotency_key: r.idempotency_key || null,
    created_by: r.created_by === null || r.created_by === undefined ? null : Number(r.created_by),
    created_at: r.created_at || null,
  };
}

module.exports = {
  VALUATION_BASES, NISAB_BASES, LIABILITIES_MODES, ANNIVERSARY_TYPES,
  SILVER_NISAB_TOLA, GOLD_NISAB_TOLA, PAYMENT_METHODS, SETTINGS_COLUMNS,
  ensureZakatSchema, normalizeSettings, loadZakatSettings,
  rateForAnniversary, nisabAmount, computeZakat, addMonths,
  captureLive, linesFromCapture, recalculate,
  serializeSnapshot, serializeLine, serializePayment,
  snapshotsTableSql, linesTableSql, paymentsTableSql,
};

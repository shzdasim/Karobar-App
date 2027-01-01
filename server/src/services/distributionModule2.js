// Distribution Module 2 (2026-12-27, Malik-approved design + decisions):
// Company Claims, Recovery, Group-by Reports, Day/Cash Book, Dead Stock,
// dashboard widgets. Built on Module 1 (business mode / masters / invoice
// snapshot) and the Phone Upload hub (claim documents).
//
// MONEY RULES (core, test-pinned):
// - A claim by itself NEVER posts money and NEVER removes stock.
//   Draft / Sent / Approved / Rejected are memo only: no ledger, no
//   payable change, no stock change. Day Book shows them as memo (no cash).
// - Settlement is the ONLY posting moment, and only up to the approved
//   amount. The cap is enforced inside the settlement transaction with
//   the claim row locked (FOR UPDATE; SQLite single-writer), so two
//   settlements can never double-settle past approved.
//   * credit_note          -> supplier credit-note payment (existing
//                             payments machinery, method credit_note):
//                             allocated FIFO to that supplier's open
//                             purchase invoices, remainder unapplied
//                             credit. No cash moves. Payable falls by
//                             exactly the settlement amount.
//   * cash_received /
//     bank_received        -> deposit into the chosen cash/bank account
//                             (drawer mirrors for Cash in Hand). Supplier
//                             payable is NOT touched (the company paid
//                             us; it did not reduce what we owe).
//   * adjust_next_purchase -> held claim credit (no posting yet). When
//                             applied to a purchase invoice it posts a
//                             credit-note payment allocated to that
//                             invoice, visibly linked claim<->settlement
//                             <->payment<->purchase invoice.
// - Settlement reversal = cancel the settlement document (audit trail):
//   credit-note payments reverse through payments.reversePayment,
//   cash/bank deposits post the opposite withdrawal, held credits just
//   cancel. Claim settled_amount is recomputed from live settlements.
// - Recovery collections post through payments.recordPayment (the one
//   money path): FIFO oldest-bill-first by default, manual allocation
//   override, extra amount stays unapplied customer advance. Recovery
//   due totals come from the SAME outstanding-aging service the Aging
//   report uses, so they reconcile to the paisa by construction.
// - Group-by reports: Net Sale = Gross - Discount - Sale Returns (tax
//   its own column; Net+Tax = existing cost-of-sale net). Net Purchase
//   = Gross - Discount - Purchase Returns (tax + claim adjustment own
//   columns, never netted hidden). Profit = Net Sale - COGS (batch cost
//   snapshot at sale time; estimated-cost rows flagged partial). Stock
//   value = qty x batch/product cost; claims waiting beside company
//   stock, never subtracted. Town/salesman/customer-type read the
//   invoice snapshot; untagged history groups under "Not Set".
'use strict';

const { pool } = require('../db');
const { todayStr, isCalendarDate } = require('../helpers');
const dist = require('./distribution');
const paymentsSvc = require('./payments');
const { deposit, withdraw, resolveAccount } = require('../routes/accounts');
const { createOutstandingAging } = require('./outstandingAging');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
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

// ---- Settings (Settings -> Distribution tab) ----
const DEFAULT_CLAIM_TYPES = ['Expiry', 'Damage', 'Rate Difference', 'Scheme', 'Shortage'];
const SETTLEMENT_TYPES = ['credit_note', 'cash_received', 'bank_received', 'adjust_next_purchase'];
const MODULE2_SETTINGS_COLUMNS = [
  ['distribution_claims_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['distribution_claim_approval_required', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['distribution_claim_types', 'TEXT NULL'],
  ['distribution_claim_expiry_window_days', 'INT NOT NULL DEFAULT 90'],
  ['distribution_claim_settlement_default', "VARCHAR(32) NOT NULL DEFAULT 'credit_note'"],
  ['distribution_recovery_print_default', "VARCHAR(16) NOT NULL DEFAULT 'a4'"],
  ['distribution_recovery_urdu_headings', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['distribution_recovery_show_zero_balance', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['distribution_collection_allocation_default', "VARCHAR(16) NOT NULL DEFAULT 'oldest_first'"],
  ['distribution_dead_stock_days', 'INT NOT NULL DEFAULT 90'],
  ['distribution_report_compare_default', "VARCHAR(32) NOT NULL DEFAULT 'previous_month'"],
];
const MODULE2_PERMISSIONS = [
  'claims.view', 'claims.create', 'claims.approve', 'claims.settle',
  'recovery.view', 'recovery.collect',
  'distribution.reports.view', 'distribution.reports.export',
  'books.view', 'books.close',
  'dead-stock.view', 'dead-stock.action',
];
// Manager gets the working set; Admin gets all (seed + ensure below).
const MANAGER_PERMISSIONS = MODULE2_PERMISSIONS.slice();

function parseClaimTypes(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch (_) { list = raw.split(','); }
  }
  if (!Array.isArray(list)) return [...DEFAULT_CLAIM_TYPES];
  const cleaned = [...new Set(list.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 50);
  return cleaned.length ? cleaned : [...DEFAULT_CLAIM_TYPES];
}
function module2Settings(row = {}) {
  const intIn = (v, dflt, min, max) => {
    const x = Number(v);
    return Number.isInteger(x) && x >= min && x <= max ? x : dflt;
  };
  return {
    claims_enabled: Number(row.distribution_claims_enabled ?? 1) === 1,
    claim_approval_required: Number(row.distribution_claim_approval_required ?? 0) === 1,
    claim_types: parseClaimTypes(row.distribution_claim_types),
    claim_expiry_window_days: intIn(row.distribution_claim_expiry_window_days, 90, 0, 3650),
    claim_settlement_default: SETTLEMENT_TYPES.includes(row.distribution_claim_settlement_default)
      ? row.distribution_claim_settlement_default : 'credit_note',
    recovery_print_default: row.distribution_recovery_print_default === 'thermal' ? 'thermal' : 'a4',
    recovery_urdu_headings: Number(row.distribution_recovery_urdu_headings ?? 0) === 1,
    recovery_show_zero_balance: Number(row.distribution_recovery_show_zero_balance ?? 0) === 1,
    collection_allocation_default: row.distribution_collection_allocation_default === 'manual'
      ? 'manual' : 'oldest_first',
    dead_stock_days: intIn(row.distribution_dead_stock_days, 90, 1, 3650),
    report_compare_default: ['none', 'previous_period', 'previous_month', 'same_month_last_year']
      .includes(row.distribution_report_compare_default)
      ? row.distribution_report_compare_default : 'previous_month',
  };
}
async function loadModule2Settings(conn = pool) {
  await ensureModule2Schema().catch(() => {});
  let row = {};
  try {
    const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    row = rows[0] || {};
  } catch (_) { row = {}; }
  return module2Settings(row);
}

// ---- Schema (runtime ensure; migrator + schema files are the record) ----
function tableDdl() {
  if (isSqlite) {
    return [
      `CREATE TABLE IF NOT EXISTS distribution_claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_number VARCHAR(40) NOT NULL, company_id INTEGER NOT NULL,
        supplier_id INTEGER NULL, claim_type VARCHAR(100) NOT NULL DEFAULT 'Expiry',
        status VARCHAR(20) NOT NULL DEFAULT 'draft',
        claim_date TEXT NOT NULL, sent_date TEXT NULL, approved_date TEXT NULL,
        settled_date TEXT NULL, rejected_date TEXT NULL,
        company_reference VARCHAR(255) NULL, purchase_invoice_id INTEGER NULL,
        claim_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        expected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        approved_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        settled_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1, is_opening TINYINT(1) NOT NULL DEFAULT 0,
        internally_approved TINYINT(1) NOT NULL DEFAULT 0,
        notes TEXT NULL, created_by INTEGER NULL, approved_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claims_number_unique UNIQUE (claim_number),
        CONSTRAINT dist_claims_company_fk FOREIGN KEY (company_id)
          REFERENCES distribution_companies (id) ON DELETE RESTRICT)`,
      `CREATE TABLE IF NOT EXISTS distribution_claim_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, product_id INTEGER NULL,
        product_name VARCHAR(255) NULL, batch_id INTEGER NULL,
        batch_number VARCHAR(255) NULL, expiry_date TEXT NULL,
        quantity NUMERIC(15,3) NOT NULL DEFAULT 0,
        rate NUMERIC(15,2) NOT NULL DEFAULT 0,
        claim_percent NUMERIC(7,2) NOT NULL DEFAULT 100,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        expected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_items_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS distribution_claim_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, phone_upload_inbox_id INTEGER NULL,
        source VARCHAR(20) NOT NULL DEFAULT 'upload',
        original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NULL,
        mime_type VARCHAR(100) NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
        uploaded_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_docs_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS distribution_claim_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, event VARCHAR(40) NOT NULL,
        from_status VARCHAR(20) NULL, to_status VARCHAR(20) NULL,
        amount NUMERIC(15,2) NULL, note TEXT NULL, user_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_events_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS distribution_claim_settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, settlement_type VARCHAR(32) NOT NULL,
        amount NUMERIC(15,2) NOT NULL, applied_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        settlement_date TEXT NOT NULL, supplier_id INTEGER NULL,
        account_id INTEGER NULL, payment_id INTEGER NULL,
        account_transaction_id INTEGER NULL, purchase_invoice_id INTEGER NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'posted',
        reference VARCHAR(255) NULL, notes TEXT NULL, created_by INTEGER NULL,
        cancelled_by INTEGER NULL, cancelled_at TEXT NULL, cancel_reason TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_settle_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE RESTRICT)`,
      `CREATE TABLE IF NOT EXISTS distribution_recovery_collections (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        payment_id INTEGER NOT NULL, customer_id INTEGER NOT NULL,
        salesman_id INTEGER NULL, collection_date TEXT NOT NULL,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        advance_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        method VARCHAR(50) NOT NULL DEFAULT 'cash', notes TEXT NULL,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_recovery_payment_unique UNIQUE (payment_id))`,
      `CREATE TABLE IF NOT EXISTS distribution_saved_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        user_id INTEGER NULL, name VARCHAR(255) NOT NULL,
        report_type VARCHAR(32) NOT NULL, group_by VARCHAR(32) NOT NULL,
        compare_mode VARCHAR(32) NOT NULL DEFAULT 'previous_month',
        filters TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP)`,
      `CREATE TABLE IF NOT EXISTS distribution_day_closes (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        close_date TEXT NOT NULL, account_id INTEGER NOT NULL,
        expected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        counted_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        difference NUMERIC(15,2) NOT NULL DEFAULT 0,
        difference_posted TINYINT(1) NOT NULL DEFAULT 0,
        account_transaction_id INTEGER NULL, note TEXT NULL,
        closed_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_day_close_unique UNIQUE (close_date, account_id))`,
      `CREATE TABLE IF NOT EXISTS distribution_action_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        kind VARCHAR(32) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'draft',
        product_ids TEXT NULL, supplier_id INTEGER NULL, company_id INTEGER NULL,
        linked_type VARCHAR(40) NULL, linked_id INTEGER NULL,
        total_value NUMERIC(15,2) NOT NULL DEFAULT 0, notes TEXT NULL,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP)`,
      'CREATE INDEX IF NOT EXISTS idx_dist_claims_company_status ON distribution_claims (company_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_dist_claims_status_sent ON distribution_claims (status, sent_date)',
      'CREATE INDEX IF NOT EXISTS idx_dist_claim_items_claim ON distribution_claim_items (claim_id)',
      'CREATE INDEX IF NOT EXISTS idx_dist_claim_settle_claim ON distribution_claim_settlements (claim_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_dist_recovery_date ON distribution_recovery_collections (collection_date, salesman_id)',
    ];
  }
  const t = (name, cols, extra = '') => `CREATE TABLE IF NOT EXISTS ${name} (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, ${cols}
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ${extra}
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
  return [
    t('distribution_claims', `
      claim_number VARCHAR(40) NOT NULL, company_id BIGINT UNSIGNED NOT NULL,
      supplier_id BIGINT UNSIGNED NULL, claim_type VARCHAR(100) NOT NULL DEFAULT 'Expiry',
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      claim_date DATE NOT NULL, sent_date DATE NULL, approved_date DATE NULL,
      settled_date DATE NULL, rejected_date DATE NULL,
      company_reference VARCHAR(255) NULL, purchase_invoice_id BIGINT UNSIGNED NULL,
      claim_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      expected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      approved_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      settled_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      revision INT NOT NULL DEFAULT 1, is_opening TINYINT(1) NOT NULL DEFAULT 0,
      internally_approved TINYINT(1) NOT NULL DEFAULT 0,
      notes TEXT NULL, created_by BIGINT UNSIGNED NULL, approved_by BIGINT UNSIGNED NULL,`,
    `, UNIQUE KEY dist_claims_number_unique (claim_number),
      KEY idx_dist_claims_company_status (company_id, status),
      KEY idx_dist_claims_status_sent (status, sent_date),
      CONSTRAINT dist_claims_company_fk FOREIGN KEY (company_id)
        REFERENCES distribution_companies (id) ON DELETE RESTRICT`),
    t('distribution_claim_items', `
      claim_id BIGINT UNSIGNED NOT NULL, product_id BIGINT UNSIGNED NULL,
      product_name VARCHAR(255) NULL, batch_id BIGINT UNSIGNED NULL,
      batch_number VARCHAR(255) NULL, expiry_date DATE NULL,
      quantity DECIMAL(15,3) NOT NULL DEFAULT 0,
      rate DECIMAL(15,2) NOT NULL DEFAULT 0,
      claim_percent DECIMAL(7,2) NOT NULL DEFAULT 100,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      expected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,`,
    `, KEY idx_dist_claim_items_claim (claim_id),
      CONSTRAINT dist_claim_items_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE CASCADE`),
    t('distribution_claim_documents', `
      claim_id BIGINT UNSIGNED NOT NULL, phone_upload_inbox_id BIGINT UNSIGNED NULL,
      source VARCHAR(20) NOT NULL DEFAULT 'upload',
      original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NULL,
      mime_type VARCHAR(100) NULL, size_bytes BIGINT NOT NULL DEFAULT 0,
      uploaded_by BIGINT UNSIGNED NULL,`,
    `, KEY idx_dist_claim_docs_claim (claim_id),
      CONSTRAINT dist_claim_docs_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE CASCADE`),
    t('distribution_claim_events', `
      claim_id BIGINT UNSIGNED NOT NULL, event VARCHAR(40) NOT NULL,
      from_status VARCHAR(20) NULL, to_status VARCHAR(20) NULL,
      amount DECIMAL(15,2) NULL, note TEXT NULL, user_id BIGINT UNSIGNED NULL,`,
    `, KEY idx_dist_claim_events_claim (claim_id),
      CONSTRAINT dist_claim_events_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE CASCADE`),
    t('distribution_claim_settlements', `
      claim_id BIGINT UNSIGNED NOT NULL, settlement_type VARCHAR(32) NOT NULL,
      amount DECIMAL(15,2) NOT NULL, applied_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      settlement_date DATE NOT NULL, supplier_id BIGINT UNSIGNED NULL,
      account_id BIGINT UNSIGNED NULL, payment_id BIGINT UNSIGNED NULL,
      account_transaction_id BIGINT UNSIGNED NULL,
      purchase_invoice_id BIGINT UNSIGNED NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'posted',
      reference VARCHAR(255) NULL, notes TEXT NULL, created_by BIGINT UNSIGNED NULL,
      cancelled_by BIGINT UNSIGNED NULL, cancelled_at DATETIME NULL,
      cancel_reason TEXT NULL,`,
    `, KEY idx_dist_claim_settle_claim (claim_id, status),
      CONSTRAINT dist_claim_settle_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE RESTRICT`),
    t('distribution_recovery_collections', `
      payment_id BIGINT UNSIGNED NOT NULL, customer_id BIGINT UNSIGNED NOT NULL,
      salesman_id BIGINT UNSIGNED NULL, collection_date DATE NOT NULL,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      advance_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      method VARCHAR(50) NOT NULL DEFAULT 'cash', notes TEXT NULL,
      created_by BIGINT UNSIGNED NULL,`,
    `, UNIQUE KEY dist_recovery_payment_unique (payment_id),
      KEY idx_dist_recovery_date (collection_date, salesman_id)`),
    t('distribution_saved_reports', `
      user_id BIGINT UNSIGNED NULL, name VARCHAR(255) NOT NULL,
      report_type VARCHAR(32) NOT NULL, group_by VARCHAR(32) NOT NULL,
      compare_mode VARCHAR(32) NOT NULL DEFAULT 'previous_month',
      filters TEXT NULL,`),
    t('distribution_day_closes', `
      close_date DATE NOT NULL, account_id BIGINT UNSIGNED NOT NULL,
      expected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      counted_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      difference DECIMAL(15,2) NOT NULL DEFAULT 0,
      difference_posted TINYINT(1) NOT NULL DEFAULT 0,
      account_transaction_id BIGINT UNSIGNED NULL, note TEXT NULL,
      closed_by BIGINT UNSIGNED NULL,`,
    `, UNIQUE KEY dist_day_close_unique (close_date, account_id)`),
    t('distribution_action_drafts', `
      kind VARCHAR(32) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'draft',
      product_ids TEXT NULL, supplier_id BIGINT UNSIGNED NULL,
      company_id BIGINT UNSIGNED NULL, linked_type VARCHAR(40) NULL,
      linked_id BIGINT UNSIGNED NULL,
      total_value DECIMAL(15,2) NOT NULL DEFAULT 0, notes TEXT NULL,
      created_by BIGINT UNSIGNED NULL,`),
  ];
}

let schemaReady = null;
function ensureModule2Schema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await dist.ensureDistributionSchema().catch(() => {});
      for (const ddl of tableDdl()) {
        try { await pool.query(ddl); } catch (_) { /* migrator backstop */ }
      }
      try {
        const [existing] = await pool.query('SHOW COLUMNS FROM settings');
        const have = new Set(existing.map((c) => c.Field));
        for (const [col, def] of MODULE2_SETTINGS_COLUMNS) {
          if (!have.has(col)) {
            try { await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${def}`); } catch (_) { /* backstop */ }
          }
        }
      } catch (_) { /* settings absent on bare DB */ }
      for (const name of MODULE2_PERMISSIONS) {
        try {
          await pool.query("INSERT IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')", [name]);
        } catch (_) { /* permissions absent on bare DB */ }
      }
      try {
        await pool.query(
          `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT p.id, r.id FROM permissions p, roles r
            WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
              AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
              AND p.name IN (${MODULE2_PERMISSIONS.map(() => '?').join(', ')})`,
          MODULE2_PERMISSIONS);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

async function withTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

// Mode gate: claims/recovery/reports-by-distribution need the add-on +
// a distribution mode. Day/Cash Book + Dead Stock run in BOTH modes
// (Malik decision), so they never call this.
async function requireDistributionMode(conn = pool) {
  const ctx = await dist.distributionContext(conn);
  if (!ctx.entitled || ctx.business_mode === 'retail') {
    fail(403, 'This screen is part of the Distribution add-on. '
      + 'Switch Business Mode to Distribution or Retail + Distribution in Settings to use it.');
  }
  return ctx;
}

const cleanStr = (v, max = 255) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s.slice(0, max);
};
const cleanId = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const x = Number(v);
  return Number.isInteger(x) && x > 0 ? x : NaN;
};
const cleanDate = (v, fallback = todayStr()) => {
  const s = v ? String(v).slice(0, 10) : fallback;
  return isCalendarDate(s) ? s : null;
};
async function existsRow(conn, table, id) {
  if (!id) return true;
  const [rows] = await conn.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [id]);
  return rows.length > 0;
}

// ============================ CLAIMS ============================

function claimAgeDays(claim, today = todayStr()) {
  const from = claim.sent_date ? dateOnly(claim.sent_date) : dateOnly(claim.claim_date);
  if (!from) return 0;
  return Math.max(0, daysBetween(from, today));
}
function serializeClaim(row, today = todayStr()) {
  if (!row) return null;
  const approved = row.approved_amount === null || row.approved_amount === undefined ? null : r2(row.approved_amount);
  const settled = r2(row.settled_amount);
  return {
    ...row,
    id: Number(row.id),
    company_id: Number(row.company_id),
    supplier_id: row.supplier_id ? Number(row.supplier_id) : null,
    purchase_invoice_id: row.purchase_invoice_id ? Number(row.purchase_invoice_id) : null,
    claim_date: dateOnly(row.claim_date),
    sent_date: dateOnly(row.sent_date),
    approved_date: dateOnly(row.approved_date),
    settled_date: dateOnly(row.settled_date),
    rejected_date: dateOnly(row.rejected_date),
    claim_amount: r2(row.claim_amount),
    expected_amount: r2(row.expected_amount),
    approved_amount: approved,
    settled_amount: settled,
    remaining_amount: r2(Math.max((approved ?? 0) - settled, 0)),
    revision: Number(row.revision || 1),
    reference_no: row.company_reference || null,
    is_opening: Number(row.is_opening || 0) === 1,
    internally_approved: Number(row.internally_approved || 0) === 1,
    age_days: claimAgeDays(row, today),
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
}
async function claimRow(conn, id, { lock = false } = {}) {
  const [rows] = await conn.query(
    `SELECT c.*, co.name AS company_name, co.default_supplier_id,
            sup.name AS supplier_name, pi.posted_number AS purchase_posted_number,
            pi.invoice_number AS purchase_invoice_number
       FROM distribution_claims c
       JOIN distribution_companies co ON co.id = c.company_id
       LEFT JOIN suppliers sup ON sup.id = c.supplier_id
       LEFT JOIN purchase_invoices pi ON pi.id = c.purchase_invoice_id
      WHERE c.id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] || null;
}
async function claimDetail(conn, id) {
  const row = await claimRow(conn, id);
  if (!row) return null;
  const [items] = await conn.query(
    'SELECT * FROM distribution_claim_items WHERE claim_id = ? ORDER BY id', [id]);
  const [documents] = await conn.query(
    `SELECT d.*, u.name AS uploaded_by_name,
            i.section AS inbox_section, i.status AS inbox_status,
            i.target_label AS inbox_target_label
       FROM distribution_claim_documents d
       LEFT JOIN users u ON u.id = d.uploaded_by
       LEFT JOIN phone_upload_inbox i ON i.id = d.phone_upload_inbox_id
      WHERE d.claim_id = ? ORDER BY d.id`, [id]);
  const [events] = await conn.query(
    `SELECT e.*, u.name AS user_name FROM distribution_claim_events e
       LEFT JOIN users u ON u.id = e.user_id
      WHERE e.claim_id = ? ORDER BY e.id`, [id]);
  const [settlements] = await conn.query(
    `SELECT s.*, sup.name AS supplier_name, acc.name AS account_name,
            p.payment_number, pi.posted_number AS purchase_posted_number,
            u.name AS created_by_name
       FROM distribution_claim_settlements s
       LEFT JOIN suppliers sup ON sup.id = s.supplier_id
       LEFT JOIN accounts acc ON acc.id = s.account_id
       LEFT JOIN payments p ON p.id = s.payment_id
       LEFT JOIN purchase_invoices pi ON pi.id = s.purchase_invoice_id
       LEFT JOIN users u ON u.id = s.created_by
      WHERE s.claim_id = ? ORDER BY s.id`, [id]);
  return {
    ...serializeClaim(row),
    items: items.map((it) => ({
      ...it,
      id: Number(it.id), claim_id: Number(it.claim_id),
      product_id: it.product_id ? Number(it.product_id) : null,
      batch_id: it.batch_id ? Number(it.batch_id) : null,
      expiry_date: dateOnly(it.expiry_date),
      batch_no: it.batch_number || null,
      quantity: n(it.quantity), rate: r2(it.rate),
      claim_percent: n(it.claim_percent), amount: r2(it.amount),
      expected_amount: r2(it.expected_amount),
    })),
    documents: documents.map((d) => ({
      ...d, id: Number(d.id), claim_id: Number(d.claim_id),
      phone_upload_inbox_id: d.phone_upload_inbox_id ? Number(d.phone_upload_inbox_id) : null,
      size_bytes: Number(d.size_bytes || 0),
      download_url: `/api/distribution/claims/${id}/documents/${d.id}/download`,
    })),
    events: events.map((e) => ({ ...e, id: Number(e.id), amount: e.amount === null ? null : r2(e.amount) })),
    settlements: settlements.map((s) => ({
      ...s, id: Number(s.id), claim_id: Number(s.claim_id),
      amount: r2(s.amount), applied_amount: r2(s.applied_amount),
      settlement_date: dateOnly(s.settlement_date),
      supplier_id: s.supplier_id ? Number(s.supplier_id) : null,
      account_id: s.account_id ? Number(s.account_id) : null,
      payment_id: s.payment_id ? Number(s.payment_id) : null,
      purchase_invoice_id: s.purchase_invoice_id ? Number(s.purchase_invoice_id) : null,
    })),
  };
}
async function recordClaimEvent(conn, claimId, event, { from = null, to = null, amount = null, note = null, userId = null } = {}) {
  await conn.query(
    `INSERT INTO distribution_claim_events (claim_id, event, from_status, to_status, amount, note, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [claimId, event, from, to, amount, note ? String(note).slice(0, 2000) : null, userId]);
}
async function nextClaimNumber(conn) {
  const year = new Date().getFullYear();
  const [rows] = await conn.query(
    'SELECT claim_number FROM distribution_claims WHERE claim_number LIKE ? ORDER BY id DESC LIMIT 1',
    [`CLM-${year}-%`]);
  let seq = 1;
  if (rows.length) {
    const parts = String(rows[0].claim_number).split('-');
    seq = (parseInt(parts[parts.length - 1], 10) || 0) + 1;
  }
  return `CLM-${year}-${String(seq).padStart(5, '0')}`;
}

// Validate + normalise claim lines. Amount = qty x rate; expected =
// amount x claim% (e.g. 90% expiry policy). Header totals are ALWAYS
// the line sums when lines exist — never trusted from the client.
function normalizeClaimItems(itemsInput) {
  if (itemsInput === undefined || itemsInput === null) return null;
  if (!Array.isArray(itemsInput)) vfail('items', 'Claim lines must be a list.');
  if (itemsInput.length > 500) vfail('items', 'A claim can have at most 500 lines.');
  return itemsInput.map((raw, i) => {
    const qty = n(raw?.quantity);
    const rate = r2(raw?.rate);
    const pctRaw = raw?.claim_percent === undefined || raw?.claim_percent === null || raw?.claim_percent === ''
      ? 100 : n(raw.claim_percent);
    if (!(qty > 0)) vfail('items', `Line ${i + 1}: quantity must be greater than zero.`);
    if (rate < 0) vfail('items', `Line ${i + 1}: rate cannot be negative.`);
    if (pctRaw < 0 || pctRaw > 100) vfail('items', `Line ${i + 1}: claim % must be between 0 and 100.`);
    const amount = raw?.amount !== undefined && raw?.amount !== null && raw?.amount !== ''
      ? r2(raw.amount) : r2(qty * rate);
    if (amount < 0) vfail('items', `Line ${i + 1}: amount cannot be negative.`);
    const expected = raw?.expected_amount !== undefined && raw?.expected_amount !== null && raw?.expected_amount !== ''
      ? r2(raw.expected_amount) : r2(amount * pctRaw / 100);
    return {
      product_id: cleanId(raw?.product_id),
      product_name: cleanStr(raw?.product_name),
      batch_id: cleanId(raw?.batch_id),
      batch_number: cleanStr(raw?.batch_number ?? raw?.batch_no, 100),
      expiry_date: raw?.expiry_date ? cleanDate(raw.expiry_date, null) : null,
      quantity: Math.round(qty * 1000) / 1000,
      rate, claim_percent: Math.round(pctRaw * 100) / 100,
      amount, expected_amount: Math.min(expected, amount),
    };
  });
}
async function insertClaimItems(conn, claimId, items) {
  for (const it of items) {
    if (Number.isNaN(it.product_id)) vfail('items', 'A claim line product id is invalid.');
    if (it.product_id && !(await existsRow(conn, 'products', it.product_id))) {
      vfail('items', 'A claim line product does not exist.');
    }
    let productName = it.product_name;
    if (it.product_id && !productName) {
      const [p] = await conn.query('SELECT name FROM products WHERE id = ? LIMIT 1', [it.product_id]);
      productName = p[0]?.name || null;
    }
    // eslint-disable-next-line no-await-in-loop
    await conn.query(
      `INSERT INTO distribution_claim_items
         (claim_id, product_id, product_name, batch_id, batch_number, expiry_date,
          quantity, rate, claim_percent, amount, expected_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [claimId, it.product_id, productName, Number.isNaN(it.batch_id) ? null : it.batch_id,
        it.batch_number, it.expiry_date, it.quantity, it.rate, it.claim_percent,
        it.amount, it.expected_amount]);
  }
}

async function createClaim(conn, body, user) {
  const settings = await loadModule2Settings(conn);
  if (!settings.claims_enabled) vfail('claims', 'Company Claims are turned off in Settings > Distribution.');
  const companyId = cleanId(body.company_id);
  if (!companyId || Number.isNaN(companyId)) vfail('company_id', 'Choose the company for this claim.');
  const [companies] = await conn.query(
    'SELECT * FROM distribution_companies WHERE id = ? LIMIT 1', [companyId]);
  if (!companies.length) vfail('company_id', 'The selected company does not exist.');
  const company = companies[0];
  const claimType = cleanStr(body.claim_type, 100) || settings.claim_types[0] || 'Expiry';
  if (!settings.claim_types.some((t) => t.toLowerCase() === claimType.toLowerCase())) {
    vfail('claim_type', `Claim type must be one of: ${settings.claim_types.join(', ')}. `
      + 'Add new types in Settings > Distribution.');
  }
  const claimDate = cleanDate(body.claim_date);
  if (!claimDate) vfail('claim_date', 'Claim date is not a valid date.');
  const supplierId = body.supplier_id !== undefined && body.supplier_id !== null && body.supplier_id !== ''
    ? cleanId(body.supplier_id)
    : (company.default_supplier_id ? Number(company.default_supplier_id) : null);
  if (Number.isNaN(supplierId)) vfail('supplier_id', 'The supplier id is invalid.');
  if (supplierId && !(await existsRow(conn, 'suppliers', supplierId))) {
    vfail('supplier_id', 'The selected supplier does not exist.');
  }
  const purchaseInvoiceId = cleanId(body.purchase_invoice_id);
  if (Number.isNaN(purchaseInvoiceId)) vfail('purchase_invoice_id', 'The purchase invoice id is invalid.');
  if (purchaseInvoiceId && !(await existsRow(conn, 'purchase_invoices', purchaseInvoiceId))) {
    vfail('purchase_invoice_id', 'The linked purchase invoice does not exist.');
  }
  const items = normalizeClaimItems(body.items) || [];
  let claimAmount; let expectedAmount;
  if (items.length) {
    claimAmount = r2(items.reduce((s, it) => s + it.amount, 0));
    expectedAmount = r2(items.reduce((s, it) => s + it.expected_amount, 0));
  } else {
    claimAmount = r2(body.claim_amount);
    expectedAmount = body.expected_amount === undefined || body.expected_amount === null || body.expected_amount === ''
      ? claimAmount : r2(body.expected_amount);
  }
  if (!(claimAmount > 0)) vfail('claim_amount', 'Claim amount must be greater than zero. Add lines or enter the amount.');
  if (expectedAmount < 0 || expectedAmount > claimAmount) {
    vfail('expected_amount', 'Expected amount cannot be more than the claim amount.');
  }
  const isOpening = body.is_opening === true || body.is_opening === 1 || body.is_opening === '1';
  // Opening claims (e.g. migrated COMPANYS balances, once explained)
  // enter already Approved so they can settle; flagged "opening".
  const status = isOpening ? 'approved' : 'draft';
  const approvedAmount = isOpening
    ? Math.min(r2(body.approved_amount ?? expectedAmount), claimAmount) : 0;
  const claimNumber = await nextClaimNumber(conn);
  const [ins] = await conn.query(
    `INSERT INTO distribution_claims
       (claim_number, company_id, supplier_id, claim_type, status, claim_date,
        sent_date, approved_date, company_reference, purchase_invoice_id,
        claim_amount, expected_amount, approved_amount, settled_amount,
        revision, is_opening, notes, created_by, approved_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)`,
    [claimNumber, companyId, supplierId, claimType, status, claimDate,
      isOpening ? claimDate : null, isOpening ? claimDate : null,
      cleanStr(body.company_reference ?? body.reference_no), purchaseInvoiceId,
      claimAmount, expectedAmount, approvedAmount,
      isOpening ? 1 : 0, cleanStr(body.notes, 5000),
      user ? user.id : null, isOpening && user ? user.id : null]);
  const claimId = ins.insertId;
  await insertClaimItems(conn, claimId, items);
  await recordClaimEvent(conn, claimId, isOpening ? 'opening' : 'created', {
    to: status, amount: claimAmount,
    note: isOpening ? 'Opening claim balance (imported as approved).' : null,
    userId: user ? user.id : null,
  });
  return claimDetail(conn, claimId);
}

async function updateClaim(conn, id, body, user) {
  const row = await claimRow(conn, id, { lock: true });
  if (!row) fail(404, 'Claim not found');
  if (!['draft', 'rejected'].includes(row.status)) {
    vfail('status', 'Only a Draft or Rejected claim can be edited. '
      + 'After sending, correct through Reject + resend, or change the approved amount.');
  }
  const settings = await loadModule2Settings(conn);
  const sets = [];
  const params = [];
  const set = (col, val) => { sets.push(`${col} = ?`); params.push(val); };
  if (body.company_id !== undefined) {
    const cid = cleanId(body.company_id);
    if (!cid || Number.isNaN(cid) || !(await existsRow(conn, 'distribution_companies', cid))) {
      vfail('company_id', 'The selected company does not exist.');
    }
    set('company_id', cid);
  }
  if (body.claim_type !== undefined) {
    const t = cleanStr(body.claim_type, 100);
    if (!t || !settings.claim_types.some((x) => x.toLowerCase() === t.toLowerCase())) {
      vfail('claim_type', `Claim type must be one of: ${settings.claim_types.join(', ')}.`);
    }
    set('claim_type', t);
  }
  if (body.claim_date !== undefined) {
    const d = cleanDate(body.claim_date, null);
    if (!d) vfail('claim_date', 'Claim date is not a valid date.');
    set('claim_date', d);
  }
  if (body.supplier_id !== undefined) {
    const sid = cleanId(body.supplier_id);
    if (Number.isNaN(sid) || (sid && !(await existsRow(conn, 'suppliers', sid)))) {
      vfail('supplier_id', 'The selected supplier does not exist.');
    }
    set('supplier_id', sid);
  }
  if (body.company_reference !== undefined || body.reference_no !== undefined) set('company_reference', cleanStr(body.company_reference ?? body.reference_no));
  if (body.purchase_invoice_id !== undefined) {
    const pid = cleanId(body.purchase_invoice_id);
    if (Number.isNaN(pid) || (pid && !(await existsRow(conn, 'purchase_invoices', pid)))) {
      vfail('purchase_invoice_id', 'The linked purchase invoice does not exist.');
    }
    set('purchase_invoice_id', pid);
  }
  if (body.notes !== undefined) set('notes', cleanStr(body.notes, 5000));
  const items = normalizeClaimItems(body.items);
  if (items !== null) {
    if (!items.length && body.claim_amount === undefined) {
      vfail('items', 'Keep at least one claim line, or enter a claim amount.');
    }
    await conn.query('DELETE FROM distribution_claim_items WHERE claim_id = ?', [id]);
    await insertClaimItems(conn, id, items);
    if (items.length) {
      set('claim_amount', r2(items.reduce((s, it) => s + it.amount, 0)));
      set('expected_amount', r2(items.reduce((s, it) => s + it.expected_amount, 0)));
    }
  }
  if (body.claim_amount !== undefined && !(items && items.length)) {
    const amt = r2(body.claim_amount);
    if (!(amt > 0)) vfail('claim_amount', 'Claim amount must be greater than zero.');
    set('claim_amount', amt);
    if (body.expected_amount === undefined) set('expected_amount', amt);
  }
  if (body.expected_amount !== undefined && !(items && items.length)) {
    set('expected_amount', r2(body.expected_amount));
  }
  if (sets.length) {
    await conn.query(`UPDATE distribution_claims SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
  }
  const after = await claimRow(conn, id);
  if (r2(after.expected_amount) > r2(after.claim_amount)) {
    vfail('expected_amount', 'Expected amount cannot be more than the claim amount.');
  }
  await recordClaimEvent(conn, id, 'edited', { userId: user ? user.id : null });
  return claimDetail(conn, id);
}

// Lifecycle transitions. Memo only — none of these post money or stock.
// send: draft|rejected -> sent (approval-before-send gate when ON:
//   claims.approve holder must internally approve first, or the sender
//   holds claims.approve). resend keeps the same claim number and bumps
//   revision with a timeline note.
// approve: sent -> approved (part-approve allowed; approved_amount may
//   be raised later while approved, never below settled).
// reject: sent|approved -> rejected (only when nothing settled).
async function transitionClaim(conn, id, action, body, user, canApprove) {
  const row = await claimRow(conn, id, { lock: true });
  if (!row) fail(404, 'Claim not found');
  const settings = await loadModule2Settings(conn);
  const today = todayStr();
  const date = cleanDate(body.date) || today;
  if (action === 'internal-approve') {
    if (row.status !== 'draft') vfail('status', 'Only a Draft claim can be approved for sending.');
    await conn.query('UPDATE distribution_claims SET internally_approved = 1 WHERE id = ?', [id]);
    await recordClaimEvent(conn, id, 'internal_approved', {
      from: 'draft', to: 'draft', note: cleanStr(body.note, 2000), userId: user?.id,
    });
    return claimDetail(conn, id);
  }
  if (action === 'send') {
    if (!['draft', 'rejected'].includes(row.status)) {
      vfail('status', `A ${row.status} claim cannot be sent.`);
    }
    if (settings.claim_approval_required && row.status === 'draft'
      && Number(row.internally_approved || 0) !== 1 && !canApprove) {
      fail(403, 'Approval before sending is ON in Settings > Distribution. '
        + 'A user with the claims.approve permission must approve this claim first.');
    }
    const resend = row.status === 'rejected';
    await conn.query(
      `UPDATE distribution_claims SET status = 'sent', sent_date = ?,
         rejected_date = NULL, revision = revision + ? WHERE id = ?`,
      [date, resend ? 1 : 0, id]);
    await recordClaimEvent(conn, id, resend ? 'resent' : 'sent', {
      from: row.status, to: 'sent', amount: r2(row.claim_amount),
      note: cleanStr(body.note, 2000)
        || (resend ? `Resent after correction (revision ${Number(row.revision || 1) + 1}).` : null),
      userId: user?.id,
    });
    return claimDetail(conn, id);
  }
  if (action === 'approve') {
    if (!['sent', 'approved'].includes(row.status)) {
      vfail('status', 'Only a Sent claim can be approved by the company.');
    }
    const approved = body.approved_amount === undefined || body.approved_amount === null || body.approved_amount === ''
      ? r2(row.expected_amount) : r2(body.approved_amount);
    if (!(approved > 0)) vfail('approved_amount', 'Approved amount must be greater than zero.');
    if (approved > r2(row.claim_amount)) {
      vfail('approved_amount', 'Approved amount cannot be more than the claim amount.');
    }
    if (approved < r2(row.settled_amount)) {
      vfail('approved_amount', 'Approved amount cannot be less than what is already settled.');
    }
    await conn.query(
      `UPDATE distribution_claims SET status = 'approved', approved_amount = ?,
         approved_date = COALESCE(approved_date, ?), approved_by = ?,
         company_reference = COALESCE(?, company_reference) WHERE id = ?`,
      [approved, date, user?.id || null, cleanStr(body.company_reference), id]);
    await recordClaimEvent(conn, id, row.status === 'approved' ? 'approval_changed' : 'approved', {
      from: row.status, to: 'approved', amount: approved,
      note: cleanStr(body.note, 2000), userId: user?.id,
    });
    return claimDetail(conn, id);
  }
  if (action === 'reject') {
    if (!['sent', 'approved'].includes(row.status)) {
      vfail('status', 'Only a Sent or Approved claim can be rejected.');
    }
    if (r2(row.settled_amount) > 0) {
      vfail('status', 'Part of this claim is already settled, so it cannot be rejected. '
        + 'Cancel the settlement first if it was wrong.');
    }
    await conn.query(
      `UPDATE distribution_claims SET status = 'rejected', rejected_date = ?,
         approved_amount = 0, internally_approved = 0 WHERE id = ?`, [date, id]);
    await recordClaimEvent(conn, id, 'rejected', {
      from: row.status, to: 'rejected',
      note: cleanStr(body.note, 2000) || cleanStr(body.reason, 2000), userId: user?.id,
    });
    return claimDetail(conn, id);
  }
  vfail('action', 'Unknown claim action.');
  return null;
}

async function recomputeClaimSettled(conn, claimId) {
  const [[agg]] = await conn.query(
    `SELECT COALESCE(SUM(amount), 0) AS settled FROM distribution_claim_settlements
      WHERE claim_id = ? AND status IN ('posted', 'held', 'applied')`, [claimId]);
  const settled = r2(agg.settled);
  const row = await claimRow(conn, claimId);
  let status = row.status;
  let settledDate = dateOnly(row.settled_date);
  if (['approved', 'settled'].includes(status)) {
    if (r2(row.approved_amount) > 0 && settled >= r2(row.approved_amount) - 0.001) {
      status = 'settled';
      settledDate = settledDate || todayStr();
    } else {
      status = 'approved';
      settledDate = null;
    }
  }
  await conn.query(
    'UPDATE distribution_claims SET settled_amount = ?, status = ?, settled_date = ? WHERE id = ?',
    [settled, status, settledDate, claimId]);
  return { settled, status };
}

// FIFO allocation plan for a supplier credit note: oldest open purchase
// invoices first (posted_date, id), remainder stays unapplied credit.
async function supplierCreditAllocations(conn, supplierId, amount) {
  const [invoices] = await conn.query(
    `SELECT id, posted_number, total_amount, total_paid FROM purchase_invoices
      WHERE supplier_id = ? AND (status IS NULL OR status != 'reversed')
        AND total_amount > total_paid
      ORDER BY posted_date ASC, id ASC`, [supplierId]);
  let left = r2(amount);
  const allocations = [];
  for (const inv of invoices) {
    if (left <= 0.001) break;
    const due = r2(Number(inv.total_amount) - Number(inv.total_paid));
    const slice = r2(Math.min(due, left));
    if (slice > 0) {
      allocations.push({ invoice_id: Number(inv.id), amount: slice });
      left = r2(left - slice);
    }
  }
  return allocations;
}

// THE posting moment. Atomic: claim row locked, cap checked against
// live settlements, money posted, settlement + event written, claim
// totals recomputed — all in the caller's transaction.
async function settleClaim(conn, id, body, user) {
  const row = await claimRow(conn, id, { lock: true });
  if (!row) fail(404, 'Claim not found');
  if (!['approved', 'settled'].includes(row.status)) {
    vfail('status', 'Only an Approved claim can be settled. Send it and record the company approval first.');
  }
  const settings = await loadModule2Settings(conn);
  const type = String(body.settlement_type || settings.claim_settlement_default || 'credit_note');
  if (!SETTLEMENT_TYPES.includes(type)) {
    vfail('settlement_type', 'Settlement must be Credit Note, Cash Received, Bank Received, or Adjust in Next Purchase.');
  }
  const remaining = r2(r2(row.approved_amount) - r2(row.settled_amount));
  const amount = body.amount === undefined || body.amount === null || body.amount === ''
    ? remaining : r2(body.amount);
  if (!(amount > 0)) vfail('amount', 'Settlement amount must be greater than zero.');
  if (amount > remaining + 0.001) {
    vfail('amount', `Settlement amount ${amount.toFixed(2)} is more than the approved amount still to settle (${remaining.toFixed(2)}). `
      + 'Double settlement is blocked.');
  }
  const date = cleanDate(body.date);
  if (!date) vfail('date', 'Settlement date is not a valid date.');
  const reference = cleanStr(body.reference) || cleanStr(row.company_reference);
  const notes = cleanStr(body.notes, 2000);
  let supplierId = body.supplier_id !== undefined && body.supplier_id !== null && body.supplier_id !== ''
    ? cleanId(body.supplier_id)
    : (row.supplier_id ? Number(row.supplier_id)
      : (row.default_supplier_id ? Number(row.default_supplier_id) : null));
  if (Number.isNaN(supplierId)) vfail('supplier_id', 'The supplier id is invalid.');
  let accountId = cleanId(body.account_id);
  if (Number.isNaN(accountId)) vfail('account_id', 'The account id is invalid.');
  let paymentId = null;
  let accountTransactionId = null;
  let status = 'posted';
  let appliedAmount = amount;

  if (type === 'credit_note' || type === 'adjust_next_purchase') {
    if (!supplierId) {
      vfail('supplier_id', 'Choose the supplier whose payable this claim reduces. '
        + 'Set a default supplier on the company, or pick one here.');
    }
    if (!(await existsRow(conn, 'suppliers', supplierId))) {
      vfail('supplier_id', 'The selected supplier does not exist.');
    }
  }
  if (type === 'credit_note') {
    const allocations = await supplierCreditAllocations(conn, supplierId, amount);
    const payment = await paymentsSvc.recordPayment(conn, 'supplier', supplierId, {
      amount, payment_method: 'credit_note', payment_date: date,
      reference: reference || row.claim_number,
      notes: `Company claim ${row.claim_number} (${row.company_name}) credit note${notes ? `: ${notes}` : ''}`,
      allocations,
    }, user);
    paymentId = Number(payment.id);
  } else if (type === 'cash_received' || type === 'bank_received') {
    const method = type === 'cash_received' ? 'cash' : 'bank_transfer';
    const account = await resolveAccount(conn, accountId, method).catch((e) => {
      throw Object.assign(new Error(e.message), { status: 422, body: { message: e.message } });
    });
    if (type === 'bank_received' && account.type === 'cash') {
      vfail('account_id', 'Bank Received needs a bank account. Choose the bank account the company paid into.');
    }
    accountId = Number(account.id);
    const txn = await deposit(conn, account, amount, 'claim_settlement', Number(row.id),
      `Company claim ${row.claim_number} (${row.company_name}) ${type === 'cash_received' ? 'cash' : 'bank'} received`,
      user ? user.id : null);
    accountTransactionId = Number(txn.id);
    // deposit() stamps NOW(); keep the book date the user chose.
    await conn.query('UPDATE account_transactions SET transaction_date = ? WHERE id = ?',
      [`${date} 12:00:00`, accountTransactionId]);
  } else {
    // adjust_next_purchase: held credit, nothing posts until applied.
    status = 'held';
    appliedAmount = 0;
  }

  const [ins] = await conn.query(
    `INSERT INTO distribution_claim_settlements
       (claim_id, settlement_type, amount, applied_amount, settlement_date,
        supplier_id, account_id, payment_id, account_transaction_id,
        status, reference, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, type, amount, appliedAmount, date, supplierId, accountId,
      paymentId, accountTransactionId, status, reference, notes, user ? user.id : null]);
  await recordClaimEvent(conn, id, 'settled', {
    from: row.status, amount,
    note: `${type.replace(/_/g, ' ')} settlement #${ins.insertId}${status === 'held' ? ' (held for next purchase)' : ''}`,
    userId: user?.id,
  });
  const after = await recomputeClaimSettled(conn, id);
  await conn.query(
    'UPDATE distribution_claim_events SET to_status = ? WHERE id = (SELECT MAX(id) FROM distribution_claim_events WHERE claim_id = ?)',
    [after.status, id]).catch(() => {});
  const detail = await claimDetail(conn, id);
  detail.settlement = detail.settlements.find((s) => s.id === Number(ins.insertId)) || null;
  return detail;
}

// Apply a held "adjust in next purchase" credit to a purchase invoice:
// posts the credit-note payment now, allocated to that invoice, so the
// purchase shows exactly what reduced its payable.
async function applyHeldSettlement(conn, settlementId, body, user) {
  const [rows] = await conn.query(
    'SELECT * FROM distribution_claim_settlements WHERE id = ? FOR UPDATE', [settlementId]);
  const s = rows[0];
  if (!s) fail(404, 'Settlement not found');
  if (s.settlement_type !== 'adjust_next_purchase' || s.status !== 'held') {
    vfail('status', 'Only a held Adjust-in-Next-Purchase settlement can be applied.');
  }
  const claim = await claimRow(conn, s.claim_id, { lock: true });
  const purchaseInvoiceId = cleanId(body.purchase_invoice_id);
  if (!purchaseInvoiceId || Number.isNaN(purchaseInvoiceId)) {
    vfail('purchase_invoice_id', 'Choose the purchase invoice to adjust this claim against.');
  }
  const [invoices] = await conn.query(
    'SELECT * FROM purchase_invoices WHERE id = ? FOR UPDATE', [purchaseInvoiceId]);
  const inv = invoices[0];
  if (!inv) vfail('purchase_invoice_id', 'The selected purchase invoice does not exist.');
  if (Number(inv.supplier_id) !== Number(s.supplier_id)) {
    vfail('purchase_invoice_id', 'That purchase invoice belongs to a different supplier than the claim credit.');
  }
  if (inv.status === 'reversed') vfail('purchase_invoice_id', 'A reversed purchase invoice cannot take a claim adjustment.');
  const due = r2(Number(inv.total_amount) - Number(inv.total_paid));
  const amount = r2(s.amount);
  const allocAmount = r2(Math.min(amount, Math.max(due, 0)));
  const date = cleanDate(body.date) || todayStr();
  const payment = await paymentsSvc.recordPayment(conn, 'supplier', Number(s.supplier_id), {
    amount, payment_method: 'credit_note', payment_date: date,
    reference: s.reference || claim.claim_number,
    notes: `Company claim ${claim.claim_number} (${claim.company_name}) adjusted in purchase ${inv.posted_number}`,
    allocations: allocAmount > 0 ? [{ invoice_id: purchaseInvoiceId, amount: allocAmount }] : [],
  }, user);
  await conn.query(
    `UPDATE distribution_claim_settlements
        SET status = 'applied', applied_amount = ?, payment_id = ?,
            purchase_invoice_id = ?
      WHERE id = ?`,
    [amount, Number(payment.id), purchaseInvoiceId, settlementId]);
  await recordClaimEvent(conn, s.claim_id, 'settlement_applied', {
    amount, note: `Adjusted in purchase ${inv.posted_number} (payment ${payment.payment_number}).`,
    userId: user?.id,
  });
  return claimDetail(conn, s.claim_id);
}

// Cancel a settlement document = the only reversal path (audit trail).
async function cancelSettlement(conn, settlementId, body, user) {
  const [rows] = await conn.query(
    'SELECT * FROM distribution_claim_settlements WHERE id = ? FOR UPDATE', [settlementId]);
  const s = rows[0];
  if (!s) fail(404, 'Settlement not found');
  if (s.status === 'cancelled') vfail('status', 'This settlement is already cancelled.');
  const claim = await claimRow(conn, s.claim_id, { lock: true });
  const reason = cleanStr(body.reason, 2000) || 'Settlement cancelled';
  if (s.payment_id) {
    const [pays] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [s.payment_id]);
    if (pays.length && pays[0].status !== 'reversed') {
      await paymentsSvc.reversePayment(conn, pays[0], `Claim ${claim.claim_number} settlement cancelled: ${reason}`, user);
    }
  }
  if (s.account_transaction_id) {
    const [txns] = await conn.query(
      'SELECT * FROM account_transactions WHERE id = ? LIMIT 1', [s.account_transaction_id]);
    if (txns.length) {
      const [accs] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [txns[0].account_id]);
      if (accs.length) {
        await withdraw(conn, accs[0], r2(s.amount), 'claim_settlement_reversal', Number(claim.id),
          `Reversal of claim ${claim.claim_number} settlement`, user ? user.id : null,
          { allowNegative: accs[0].type === 'cash' });
      }
    }
  }
  await conn.query(
    `UPDATE distribution_claim_settlements
        SET status = 'cancelled', applied_amount = 0, cancelled_by = ?,
            cancelled_at = NOW(), cancel_reason = ?
      WHERE id = ?`, [user?.id || null, reason, settlementId]);
  await recordClaimEvent(conn, s.claim_id, 'settlement_cancelled', {
    amount: r2(s.amount), note: reason, userId: user?.id,
  });
  await recomputeClaimSettled(conn, s.claim_id);
  return claimDetail(conn, s.claim_id);
}

// Expiry generation: expired + near-expiry batches (window setting,
// default 90 days) grouped by company via brand -> company. Tick lines,
// one Draft claim per company. Stock is NEVER touched here.
async function expiryClaimCandidates(conn, { windowDays = null, today = todayStr() } = {}) {
  const settings = await loadModule2Settings(conn);
  const win = windowDays === null || windowDays === undefined
    ? settings.claim_expiry_window_days : Math.max(0, Math.min(3650, Number(windowDays) || 0));
  const until = addDays(today, win);
  const [rows] = await conn.query(
    `SELECT b.id AS batch_id, b.product_id, p.name AS product_name,
            b.batch_number, b.expiry_date, b.quantity,
            COALESCE(NULLIF(b.unit_purchase_price, 0), NULLIF(p.unit_purchase_price, 0),
                     CASE WHEN COALESCE(p.pack_size, 0) > 0
                          THEN p.pack_purchase_price / p.pack_size ELSE 0 END, 0) AS unit_cost,
            br.name AS brand_name, co.id AS company_id, co.name AS company_name,
            co.default_supplier_id
       FROM batches b
       JOIN products p ON p.id = b.product_id
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN distribution_company_brands cb ON cb.brand_id = p.brand_id
       LEFT JOIN distribution_companies co ON co.id = cb.company_id
      WHERE b.quantity > 0 AND b.expiry_date IS NOT NULL AND b.expiry_date <= ?
      ORDER BY co.name ASC, b.expiry_date ASC, p.name ASC
      LIMIT 2000`, [until]);
  const lines = rows.map((r) => {
    const expiry = dateOnly(r.expiry_date);
    const qty = n(r.quantity);
    const rate = r2(r.unit_cost);
    return {
      batch_id: Number(r.batch_id), product_id: Number(r.product_id),
      product_name: r.product_name, batch_number: r.batch_number,
      expiry_date: expiry, quantity: qty, rate,
      amount: r2(qty * rate),
      expired: expiry < today,
      days_to_expiry: daysBetween(today, expiry),
      brand_name: r.brand_name || null,
      company_id: r.company_id ? Number(r.company_id) : null,
      company_name: r.company_name || 'Not Set',
      default_supplier_id: r.default_supplier_id ? Number(r.default_supplier_id) : null,
    };
  });
  const byCompany = new Map();
  for (const line of lines) {
    const key = line.company_id || 'not-set';
    if (!byCompany.has(key)) {
      byCompany.set(key, {
        company_id: line.company_id, company_name: line.company_name,
        lines: [], total_amount: 0, expired_amount: 0,
      });
    }
    const g = byCompany.get(key);
    g.lines.push(line);
    g.total_amount = r2(g.total_amount + line.amount);
    if (line.expired) g.expired_amount = r2(g.expired_amount + line.amount);
  }
  return {
    today, window_days: win, until,
    groups: [...byCompany.values()],
    total_amount: r2(lines.reduce((s, l) => s + l.amount, 0)),
    line_count: lines.length,
  };
}

async function generateExpiryClaims(conn, body, user) {
  const batchIds = Array.isArray(body.batch_ids)
    ? [...new Set(body.batch_ids.map(Number).filter((x) => Number.isInteger(x) && x > 0))]
    : [];
  if (!batchIds.length) vfail('batch_ids', 'Tick at least one batch line to make an expiry claim.');
  if (batchIds.length > 1000) vfail('batch_ids', 'Too many batch lines at once (max 1000).');
  const claimPercent = body.claim_percent === undefined || body.claim_percent === null || body.claim_percent === ''
    ? 100 : n(body.claim_percent);
  if (claimPercent < 0 || claimPercent > 100) vfail('claim_percent', 'Claim % must be between 0 and 100.');
  const candidates = await expiryClaimCandidates(conn, { windowDays: 3650 });
  const byBatch = new Map();
  for (const g of candidates.groups) for (const l of g.lines) byBatch.set(l.batch_id, l);
  const picked = [];
  for (const bid of batchIds) {
    const line = byBatch.get(bid);
    if (!line) vfail('batch_ids', `Batch ${bid} has no stock left or is not expiry-claimable.`);
    if (!line.company_id) {
      vfail('batch_ids', `"${line.product_name}" has no company (brand is not linked to a company). `
        + 'Link the brand to a company in Companies, then generate again.');
    }
    picked.push(line);
  }
  const byCompany = new Map();
  for (const line of picked) {
    if (!byCompany.has(line.company_id)) byCompany.set(line.company_id, []);
    byCompany.get(line.company_id).push(line);
  }
  const claims = [];
  for (const [companyId, lines] of byCompany) {
    // eslint-disable-next-line no-await-in-loop
    const claim = await createClaim(conn, {
      company_id: companyId,
      claim_type: 'Expiry',
      claim_date: cleanDate(body.claim_date) || todayStr(),
      notes: cleanStr(body.notes, 2000) || 'Generated from expired / near-expiry stock. Stock stays until the company accepts the return.',
      items: lines.map((l) => ({
        product_id: l.product_id, product_name: l.product_name,
        batch_id: l.batch_id, batch_number: l.batch_number,
        expiry_date: l.expiry_date, quantity: l.quantity, rate: l.rate,
        claim_percent: claimPercent,
      })),
    }, user);
    claims.push(claim);
  }
  return claims;
}

async function claimsSummary(conn, { today = todayStr() } = {}) {
  const [rows] = await conn.query(
    `SELECT c.company_id, co.name AS company_name, c.status,
            COUNT(*) AS claim_count,
            COALESCE(SUM(c.claim_amount), 0) AS claim_amount,
            COALESCE(SUM(c.expected_amount), 0) AS expected_amount,
            COALESCE(SUM(c.approved_amount), 0) AS approved_amount,
            COALESCE(SUM(c.settled_amount), 0) AS settled_amount,
            MIN(COALESCE(c.sent_date, c.claim_date)) AS oldest_date
       FROM distribution_claims c
       JOIN distribution_companies co ON co.id = c.company_id
      GROUP BY c.company_id, co.name, c.status
      ORDER BY co.name, c.status`);
  const companies = new Map();
  const totals = {
    draft: 0, sent: 0, approved: 0, settled: 0, rejected: 0,
    waiting_action: 0, waiting_amount: 0, approved_not_settled: 0,
    over_30_days: 0, oldest_waiting_days: 0,
  };
  for (const r of rows) {
    const cid = Number(r.company_id);
    if (!companies.has(cid)) {
      companies.set(cid, {
        company_id: cid, company_name: r.company_name,
        draft: 0, sent: 0, approved: 0, settled: 0, rejected: 0,
        draft_count: 0, sent_count: 0, approved_count: 0, settled_count: 0, rejected_count: 0,
        draft_amount: 0, sent_amount: 0, approved_status_amount: 0,
        settled_status_amount: 0, rejected_amount: 0, waiting_amount: 0,
        claim_amount: 0, expected_amount: 0, approved_amount: 0,
        settled_amount: 0, remaining_amount: 0, oldest_waiting_days: 0,
      });
    }
    const co = companies.get(cid);
    const count = Number(r.claim_count);
    co[r.status] = (co[r.status] || 0) + count;
    co[`${r.status}_count`] = (co[`${r.status}_count`] || 0) + count;
    const statusAmount = r.status === 'approved'
      ? Math.max(n(r.approved_amount) - n(r.settled_amount), 0)
      : r.status === 'settled' ? n(r.settled_amount)
        : Math.max(n(r.expected_amount) - n(r.settled_amount), 0);
    if (r.status === 'approved') co.approved_status_amount = r2(co.approved_status_amount + statusAmount);
    else if (r.status === 'settled') co.settled_status_amount = r2(co.settled_status_amount + statusAmount);
    else co[`${r.status}_amount`] = r2((co[`${r.status}_amount`] || 0) + statusAmount);
    if (['sent', 'approved'].includes(r.status)) {
      co.waiting_amount = r2(co.waiting_amount
        + Math.max(n(r.expected_amount) - n(r.settled_amount), 0));
    }
    co.claim_amount = r2(co.claim_amount + n(r.claim_amount));
    co.expected_amount = r2(co.expected_amount + n(r.expected_amount));
    co.approved_amount = r2(co.approved_amount + n(r.approved_amount));
    co.settled_amount = r2(co.settled_amount + n(r.settled_amount));
    totals[r.status] = (totals[r.status] || 0) + count;
    if (['draft', 'sent', 'approved'].includes(r.status) && r.oldest_date) {
      const age = Math.max(0, daysBetween(dateOnly(r.oldest_date), today));
      co.oldest_waiting_days = Math.max(co.oldest_waiting_days, age);
      totals.oldest_waiting_days = Math.max(totals.oldest_waiting_days, age);
    }
  }
  for (const co of companies.values()) {
    co.remaining_amount = r2(Math.max(co.approved_amount - co.settled_amount, 0));
  }
  const [[waiting]] = await conn.query(
    `SELECT
       SUM(CASE WHEN status = 'draft' OR (status = 'approved' AND approved_amount > settled_amount)
                THEN 1 ELSE 0 END) AS waiting_action,
       COALESCE(SUM(CASE WHEN status IN ('sent', 'approved')
                THEN GREATEST(expected_amount - settled_amount, 0) ELSE 0 END), 0) AS waiting_amount,
       COALESCE(SUM(CASE WHEN status = 'approved'
                THEN GREATEST(approved_amount - settled_amount, 0) ELSE 0 END), 0) AS approved_not_settled,
       SUM(CASE WHEN status IN ('sent', 'approved')
                 AND COALESCE(sent_date, claim_date) <= ?
                THEN 1 ELSE 0 END) AS over_30_days
     FROM distribution_claims`, [addDays(today, -30)]);
  totals.waiting_action = Number(waiting.waiting_action || 0);
  totals.waiting_amount = r2(waiting.waiting_amount);
  totals.approved_not_settled = r2(waiting.approved_not_settled);
  totals.over_30_days = Number(waiting.over_30_days || 0);
  // Aliases the UI + sidebar badge read.
  totals.draft_count = totals.draft;
  totals.sent_count = totals.sent;
  totals.approved_count = totals.approved;
  totals.settled_count = totals.settled;
  totals.rejected_count = totals.rejected;
  totals.over_30_count = totals.over_30_days;
  totals.approved_not_settled_amount = totals.approved_not_settled;
  const [[extra]] = await conn.query(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'sent'
                THEN GREATEST(expected_amount - settled_amount, 0) ELSE 0 END), 0) AS sent_amount,
       SUM(CASE WHEN status = 'approved' AND approved_amount > settled_amount
                THEN 1 ELSE 0 END) AS approved_not_settled_count
     FROM distribution_claims`);
  totals.sent_amount = r2(extra.sent_amount);
  totals.approved_not_settled_count = Number(extra.approved_not_settled_count || 0);
  for (const co of companies.values()) {
    co.approved_amount = co.approved_status_amount;
    co.settled_amount = co.settled_status_amount;
  }
  return { companies: [...companies.values()], totals };
}

// ============================ RECOVERY ============================
// Due totals come from outstandingAging (the Aging report service), so
// Recovery == Aging exactly. Open bills for allocation are the sale
// invoices behind that due, with any unapplied customer credit already
// FIFO-applied in the preview so allocatable bills sum to the due.

const agingService = createOutstandingAging((sql, params) => pool.query(sql, params));

async function recoverySheet(conn, { asOf = todayStr(), townId = null, salesmanId = null, zoneId = null, blockId = null, search = '' } = {}) {
  const settings = await loadModule2Settings(conn);
  const aging = await agingService.buildOutstandingAging({ asOf, agingBy: 'due_date' });
  const partyById = new Map(aging.customers.map((p) => [Number(p.party_id), p]));
  const [customers] = await conn.query(
    `SELECT c.id, c.name, c.phone, c.mobile, c.town_id, c.area_id, c.area_name,
            c.distribution_salesman_id, c.distribution_customer_type,
            c.credit_limit, c.credit_days, c.route_sequence, c.route_day,
            t.name AS town_name, t.zone_id, t.block_id,
            z.name AS zone_name, b.name AS block_name,
            a.name AS area_master_name,
            s.name AS salesman_name
       FROM customers c
       LEFT JOIN distribution_towns t ON t.id = c.town_id
       LEFT JOIN distribution_zones z ON z.id = t.zone_id
       LEFT JOIN distribution_blocks b ON b.id = t.block_id
       LEFT JOIN distribution_areas a ON a.id = c.area_id
       LEFT JOIN distribution_salesmen s ON s.id = c.distribution_salesman_id
      ORDER BY z.name ASC, b.name ASC, t.name ASC,
               COALESCE(c.route_sequence, 999999) ASC, c.name ASC`);
  const [lastPayments] = await conn.query(
    `SELECT party_id, MAX(payment_date) AS last_date,
            COALESCE(SUM(CASE WHEN payment_date = ? THEN amount ELSE 0 END), 0) AS today_amount,
            (SELECT p2.amount FROM payments p2
              WHERE p2.party_type = 'customer' AND p2.party_id = payments.party_id
                AND p2.status = 'posted' AND p2.payment_method != 'credit_note'
              ORDER BY p2.payment_date DESC, p2.id DESC LIMIT 1) AS last_amount
       FROM payments
      WHERE party_type = 'customer' AND status = 'posted'
        AND payment_method != 'credit_note'
      GROUP BY party_id`, [asOf]);
  const lastById = new Map(lastPayments.map((r) => [Number(r.party_id), r]));
  const q = String(search || '').trim().toLowerCase();
  const allRows = [];
  for (const c of customers) {
    const party = partyById.get(Number(c.id));
    const due = party ? r2(party.total) : 0;
    if (due <= 0 && !settings.recovery_show_zero_balance) continue;
    const last = lastById.get(Number(c.id));
    const oldest = party && party.entries.length
      ? party.entries.reduce((m, e) => (e.date < m ? e.date : m), party.entries[0].date)
      : null;
    allRows.push({
      customer_id: Number(c.id), customer_name: c.name,
      phone: c.mobile || c.phone || null,
      town_id: c.town_id ? Number(c.town_id) : null,
      town_name: c.town_name || 'Not Set',
      zone_id: c.zone_id ? Number(c.zone_id) : null,
      zone_name: c.zone_name || null,
      block_id: c.block_id ? Number(c.block_id) : null,
      block_name: c.block_name || null,
      route_sequence: c.route_sequence === null || c.route_sequence === undefined
        ? null : Number(c.route_sequence),
      route_day: c.route_day || null,
      area_name: c.area_master_name || c.area_name || null,
      salesman_id: c.distribution_salesman_id ? Number(c.distribution_salesman_id) : null,
      salesman_name: c.salesman_name || 'Not Set',
      customer_type: c.distribution_customer_type || 'Not Set',
      total_due: due,
      overdue: party ? r2(party.total_overdue) : 0,
      current: party ? r2(party.current) : 0,
      days_1_30: party ? r2(party.days_1_30) : 0,
      days_31_60: party ? r2(party.days_31_60) : 0,
      days_61_90: party ? r2(party.days_61_90) : 0,
      over_90: party ? r2(party.over_90) : 0,
      open_bills: party ? party.open_entry_count : 0,
      oldest_due_date: oldest,
      oldest_age_days: oldest ? Math.max(0, daysBetween(oldest, asOf)) : 0,
      credit_limit: c.credit_limit === null ? null : r2(c.credit_limit),
      credit_days: c.credit_days ?? 30,
      limit_exceeded: c.credit_limit !== null && Number(c.credit_limit) > 0 && due > Number(c.credit_limit),
      over_limit: c.credit_limit !== null && Number(c.credit_limit) > 0 && due > Number(c.credit_limit),
      last_payment_amount: last ? r2(last.last_amount || 0) : 0,
      last_payment_date: last ? dateOnly(last.last_date) : null,
      collected_today: last ? r2(last.today_amount) : 0,
      balance: due,
    });
  }
  // Zone/block come from the town. A due customer missing the
  // filtered hierarchy level must never silently vanish, but also
  // must not contaminate the filtered route: unassigned customers
  // are returned separately (unassigned_rows / unassigned_towns)
  // with their own totals. A customer assigned to a DIFFERENT zone
  // or block is not "unassigned" for this filter.
  const routeFilter = Boolean(zoneId || blockId);
  const rows = [];
  const unassignedRows = [];
  let filteredDue = 0;
  let unassignedDue = 0;
  for (const r of allRows) {
    if (townId && Number(r.town_id || 0) !== Number(townId)) continue;
    if (salesmanId && Number(r.salesman_id || 0) !== Number(salesmanId)) continue;
    if (q && !`${r.customer_name} ${r.town_name} ${r.zone_name || ''} ${r.block_name || ''} ${r.salesman_name}`
      .toLowerCase().includes(q)) continue;
    const zoneOk = !zoneId || Number(r.zone_id || 0) === Number(zoneId);
    const blockOk = !blockId || Number(r.block_id || 0) === Number(blockId);
    if (zoneOk && blockOk) {
      rows.push(r);
      filteredDue = r2(filteredDue + r.total_due);
    } else if (routeFilter && r.total_due > 0
      && (!zoneId || !r.zone_id || zoneOk)
      && (!blockId || !r.block_id || blockOk)
      && ((zoneId && !r.zone_id) || (blockId && !r.block_id))) {
      unassignedRows.push({
        ...r, unassigned: true,
        assignment_issue: !r.town_id ? 'assign town'
          : (zoneId && !r.zone_id) ? 'assign zone' : 'assign block',
      });
      unassignedDue = r2(unassignedDue + r.total_due);
    }
  }
  const groupTowns = (list) => {
    const towns = new Map();
    for (const r of list) {
      const key = r.town_id || 'not-set';
      if (!towns.has(key)) {
        towns.set(key, {
          town_id: r.town_id, town_name: r.town_name,
          zone_id: r.zone_id, zone_name: r.zone_name,
          block_id: r.block_id, block_name: r.block_name,
          customers: [],
          total_due: 0, overdue: 0, total_overdue: 0, collected_today: 0, customer_count: 0,
        });
      }
      const t = towns.get(key);
      t.customers.push(r);
      t.total_due = r2(t.total_due + r.total_due);
      t.overdue = r2(t.overdue + r.overdue);
      t.total_overdue = t.overdue;
      t.collected_today = r2(t.collected_today + r.collected_today);
      t.customer_count += 1;
    }
    return [...towns.values()];
  };
  // Collected today follows the same filter (paid-off customers
  // included), with unassigned collections separate.
  let collectedFiltered = 0;
  let collectedUnassigned = 0;
  for (const c of customers) {
    const last = lastById.get(Number(c.id));
    const amt = last ? r2(last.today_amount) : 0;
    if (!amt) continue;
    if (townId && Number(c.town_id || 0) !== Number(townId)) continue;
    if (salesmanId && Number(c.distribution_salesman_id || 0) !== Number(salesmanId)) continue;
    if (q && !`${c.name} ${c.town_name || ''} ${c.zone_name || ''} ${c.block_name || ''} ${c.salesman_name || ''}`
      .toLowerCase().includes(q)) continue;
    const zoneOk = !zoneId || Number(c.zone_id || 0) === Number(zoneId);
    const blockOk = !blockId || Number(c.block_id || 0) === Number(blockId);
    if (zoneOk && blockOk) collectedFiltered = r2(collectedFiltered + amt);
    else if (routeFilter
      && (!zoneId || !c.zone_id || zoneOk)
      && (!blockId || !c.block_id || blockOk)
      && ((zoneId && !c.zone_id) || (blockId && !c.block_id))) {
      collectedUnassigned = r2(collectedUnassigned + amt);
    }
  }
  const sumRows = (list, f) => r2(list.reduce((sum, r) => sum + r[f], 0));
  const totals = {
    // total_due is the FILTERED route total; unassigned and grand
    // are separate so a zone sheet never mixes the two.
    total_due: filteredDue,
    filtered_due: filteredDue,
    unassigned_due: unassignedDue,
    grand_total_due: r2(filteredDue + unassignedDue),
    overdue: sumRows(rows, 'overdue'),
    total_overdue: sumRows(rows, 'overdue'),
    unassigned_overdue: sumRows(unassignedRows, 'overdue'),
    collected_today: collectedFiltered,
    unassigned_collected_today: collectedUnassigned,
    grand_collected_today: r2(collectedFiltered + collectedUnassigned),
    customer_count: rows.length,
    unassigned_customer_count: unassignedRows.length,
    // The reconciliation anchor: Aging report customer total, same as-of.
    aging_total_due: r2(aging.summary.customers.total),
    aging_total_overdue: r2(aging.summary.customers.total_overdue),
  };
  const routeReconcile = require('./distributionRoutes').routeReconcile(
    allRows.map((r) => ({
      zone_id: r.zone_id, zone_name: r.zone_name,
      block_id: r.block_id, block_name: r.block_name,
      town_id: r.town_id, town_name: r.town_name === 'Not Set' ? null : r.town_name,
      total_due: r.total_due,
    })));
  return {
    as_of: asOf, towns: groupTowns(rows), rows,
    unassigned_towns: groupTowns(unassignedRows),
    unassigned_rows: unassignedRows,
    totals, settings,
    route_reconcile: routeReconcile,
  };
}

// Open bills for one customer with unapplied credit FIFO-previewed, so
// the allocation table the collector sees sums to the aging due.
async function customerOpenBills(conn, customerId) {
  const [invoices] = await conn.query(
    `SELECT id, posted_number, date, due_date, total, total_receive, sale_type,
            distribution_town_name, distribution_salesman_name
       FROM sale_invoices
      WHERE customer_id = ? AND (status IS NULL OR status != 'reversed')
        AND total > total_receive
      ORDER BY date ASC, id ASC`, [customerId]);
  const [[credit]] = await conn.query(
    `SELECT COALESCE(SUM(unapplied_amount), 0) AS credit FROM payments
      WHERE party_type = 'customer' AND party_id = ? AND status = 'posted'
        AND unapplied_amount > 0
        AND NOT (payment_method = 'cheque' AND COALESCE(cheque_status, 'pending') <> 'cleared')`,
    [customerId]);
  let poolCredit = r2(credit.credit);
  const bills = invoices.map((inv) => {
    const due = r2(Number(inv.total) - Number(inv.total_receive));
    const preview = r2(Math.min(due, poolCredit));
    poolCredit = r2(poolCredit - preview);
    return {
      invoice_id: Number(inv.id), posted_number: inv.posted_number,
      date: dateOnly(inv.date), due_date: dateOnly(inv.due_date),
      total: r2(inv.total), received: r2(inv.total_receive),
      due, credit_preview: preview, allocatable_due: r2(due - preview),
      sale_type: inv.sale_type,
    };
  });
  return { bills, unapplied_credit: r2(credit.credit) };
}

// Pure FIFO plan (unit-tested): oldest bill first until amount runs
// out; remainder is advance, never forced onto bills.
function fifoAllocationPlan(bills, amount) {
  let left = r2(amount);
  const allocations = [];
  for (const b of bills) {
    if (left <= 0.001) break;
    const due = r2(b.allocatable_due ?? b.due ?? 0);
    if (due <= 0) continue;
    const slice = r2(Math.min(due, left));
    allocations.push({ invoice_id: b.invoice_id, amount: slice });
    left = r2(left - slice);
  }
  return { allocations, allocated: r2(amount - left), advance: left };
}

async function collectPayment(conn, body, user) {
  const customerId = cleanId(body.customer_id);
  if (!customerId || Number.isNaN(customerId)) vfail('customer_id', 'Choose the customer you collected from.');
  if (!(await existsRow(conn, 'customers', customerId))) vfail('customer_id', 'The selected customer does not exist.');
  const amount = r2(body.amount);
  if (!(amount > 0)) vfail('amount', 'Collected amount must be greater than zero.');
  const date = cleanDate(body.date);
  if (!date) vfail('date', 'Collection date is not a valid date.');
  const method = String(body.method || body.payment_method || 'cash').toLowerCase();
  if (!['cash', 'cheque', 'bank_transfer', 'mobile_wallet', 'wallet', 'card', 'other'].includes(method)) {
    vfail('method', 'Collection method must be Cash, Cheque, Bank, Wallet or Card.');
  }
  const salesmanId = cleanId(body.salesman_id ?? body.collected_by_salesman_id);
  if (Number.isNaN(salesmanId)) vfail('salesman_id', 'The collected-by salesman id is invalid.');
  if (salesmanId && !(await existsRow(conn, 'distribution_salesmen', salesmanId))) {
    vfail('salesman_id', 'The selected salesman does not exist.');
  }
  const settings = await loadModule2Settings(conn);
  let allocations;
  if (Array.isArray(body.allocations) && body.allocations.length) {
    // Manual override: exactly what the collector ticked (validated by
    // recordPayment against each bill's real due).
    allocations = body.allocations
      .map((a) => ({ invoice_id: Number(a.invoice_id ?? a.sale_invoice_id), amount: r2(a.amount) }))
      .filter((a) => a.invoice_id > 0 && a.amount > 0);
  } else if (settings.collection_allocation_default === 'manual' && body.allocation_mode !== 'oldest_first') {
    allocations = [];
  } else {
    const { bills } = await customerOpenBills(conn, customerId);
    allocations = fifoAllocationPlan(bills, amount).allocations;
  }
  const payment = await paymentsSvc.recordPayment(conn, 'customer', customerId, {
    amount, payment_method: method, payment_date: date,
    account_id: body.account_id ? Number(body.account_id) : null,
    cheque_number: cleanStr(body.cheque_number ?? body.cheque_no, 100),
    bank_name: cleanStr(body.bank_name, 150),
    cheque_date: body.cheque_date ? cleanDate(body.cheque_date, null) : null,
    cheque_status: method === 'cheque' ? (body.cheque_status || 'pending') : null,
    reference: cleanStr(body.reference, 100),
    notes: cleanStr(body.notes ?? body.note, 2000) || 'Recovery collection',
    allocations,
    idempotency_key: cleanStr(body.idempotency_key, 100),
  }, user);
  const advance = r2(payment.unapplied_amount);
  await conn.query(
    `INSERT IGNORE INTO distribution_recovery_collections
       (payment_id, customer_id, salesman_id, collection_date, amount,
        advance_amount, method, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [Number(payment.id), customerId, salesmanId, date, amount, advance,
      method, cleanStr(body.notes ?? body.note, 2000), user ? user.id : null]);
  const [allocRows] = await conn.query(
    `SELECT pa.*, si.posted_number FROM payment_allocations pa
       LEFT JOIN sale_invoices si ON si.id = pa.invoice_id
      WHERE pa.payment_id = ? ORDER BY pa.id`, [payment.id]);
  return {
    payment: {
      id: Number(payment.id), payment_number: payment.payment_number,
      customer_id: customerId, amount: r2(payment.amount),
      allocated_amount: r2(payment.allocated_amount),
      advance_amount: advance, method, date,
      cheque_status: payment.cheque_status || null,
      salesman_id: salesmanId,
    },
    allocations: allocRows.map((a) => ({
      invoice_id: Number(a.invoice_id), sale_invoice_id: Number(a.invoice_id),
      posted_number: a.posted_number,
      amount: r2(a.amount),
    })),
    advance,
  };
}

async function recoveryDaywise(conn, { from, to } = {}) {
  const toDate = cleanDate(to) || todayStr();
  const fromDate = cleanDate(from, null) || addDays(toDate, -29);
  const [rows] = await conn.query(
    `SELECT p.payment_date, p.payment_method, p.cheque_status, p.amount,
            p.id AS payment_id, p.payment_number, p.cheque_number, p.bank_name,
            c.name AS customer_name, rc.salesman_id, s.name AS salesman_name
       FROM payments p
       JOIN customers c ON c.id = p.party_id
       LEFT JOIN distribution_recovery_collections rc ON rc.payment_id = p.id
       LEFT JOIN distribution_salesmen s ON s.id = rc.salesman_id
      WHERE p.party_type = 'customer' AND p.status = 'posted'
        AND p.payment_method != 'credit_note'
        AND p.payment_date >= ? AND p.payment_date <= ?
      ORDER BY p.payment_date DESC, p.id DESC
      LIMIT 5000`, [fromDate, toDate]);
  const byDay = new Map();
  const bySalesman = new Map();
  let chequeWaiting = 0;
  let chequeWaitingCount = 0;
  for (const r of rows) {
    const day = dateOnly(r.payment_date);
    if (!byDay.has(day)) {
      byDay.set(day, {
        date: day, cash: 0, cheque: 0, bank: 0, other: 0, total: 0, count: 0, rows: [],
      });
    }
    const d = byDay.get(day);
    const amt = r2(r.amount);
    const bucket = r.payment_method === 'cash' ? 'cash'
      : r.payment_method === 'cheque' ? 'cheque'
        : r.payment_method === 'bank_transfer' ? 'bank' : 'other';
    d[bucket] = r2(d[bucket] + amt);
    d.total = r2(d.total + amt);
    d.count += 1;
    d.rows.push({
      payment_id: Number(r.payment_id), payment_number: r.payment_number,
      customer_name: r.customer_name, amount: amt, method: r.payment_method,
      cheque_status: r.cheque_status || null, cheque_number: r.cheque_number || null,
      bank_name: r.bank_name || null,
      salesman_name: r.salesman_name || 'Not Set',
    });
    const sKey = r.salesman_id ? Number(r.salesman_id) : 'not-set';
    if (!bySalesman.has(sKey)) {
      bySalesman.set(sKey, {
        salesman_id: r.salesman_id ? Number(r.salesman_id) : null,
        salesman_name: r.salesman_name || 'Not Set',
        cash: 0, cheque: 0, bank: 0, other: 0, total: 0, count: 0,
      });
    }
    const s = bySalesman.get(sKey);
    s[bucket] = r2(s[bucket] + amt);
    s.total = r2(s.total + amt);
    s.count += 1;
    if (r.payment_method === 'cheque' && r.cheque_status !== 'cleared') {
      chequeWaiting = r2(chequeWaiting + amt);
      chequeWaitingCount += 1;
    }
  }
  const days = [...byDay.values()];
  return {
    from: fromDate, to: toDate, days,
    salesmen: [...bySalesman.values()].sort((a, b) => b.total - a.total),
    totals: {
      cash: r2(days.reduce((s, d) => s + d.cash, 0)),
      cheque: r2(days.reduce((s, d) => s + d.cheque, 0)),
      bank: r2(days.reduce((s, d) => s + d.bank, 0)),
      other: r2(days.reduce((s, d) => s + d.other, 0)),
      total: r2(days.reduce((s, d) => s + d.total, 0)),
      count: days.reduce((s, d) => s + d.count, 0),
      cheque_waiting: chequeWaiting,
      cheque_waiting_count: chequeWaitingCount,
      cheques_waiting_amount: chequeWaiting,
      cheques_waiting_count: chequeWaitingCount,
    },
  };
}

// Recovery print sheet data (A4 route sheet / thermal slip share the
// same numbers as the screen — one query, no second maths).
function recoveryPrintHtml(sheet, { format = 'a4', urdu = false, shopName = 'Karobar', date = todayStr() } = {}) {
  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const money = (v) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const H = urdu
    ? { title: 'ریکوری شیٹ', customer: 'گاہک', town: 'شہر', due: 'بقایا', collected: 'وصول', sign: 'دستخط', total: 'کل بقایا', route: 'روٹ کل' }
    : { title: 'Recovery Sheet', customer: 'Customer', town: 'Town', due: 'Total Due', collected: 'Collected', sign: 'Sign', total: 'Grand Total Due', route: 'Route Total' };
  const thermal = format === 'thermal';
  let body = '';
  const townSection = (town) => {
    body += `<h3>${esc(town.town_name)} — ${H.route}: ${money(town.total_due)}</h3>`;
    body += '<table><thead><tr>'
      + `<th>${H.customer}</th><th>${H.town}</th><th class="r">${H.due}</th>`
      + `<th class="r">${H.collected}</th><th>${H.sign}</th></tr></thead><tbody>`;
    for (const r of town.customers) {
      body += `<tr><td>${esc(r.customer_name)}${r.phone ? `<br><small>${esc(r.phone)}</small>` : ''}</td>`
        + `<td>${esc(r.town_name)}${r.area_name ? ` / ${esc(r.area_name)}` : ''}</td>`
        + `<td class="r">${money(r.total_due)}</td><td class="blank"></td><td class="blank"></td></tr>`;
    }
    body += `<tr class="total"><td colspan="2">${H.route} — ${esc(town.town_name)}</td>`
      + `<td class="r">${money(town.total_due)}</td><td></td><td></td></tr></tbody></table>`;
  };
  for (const town of sheet.towns) townSection(town);
  if ((sheet.unassigned_towns || []).length) {
    body += `<h2>Unassigned — assign town/zone/block (not in route total): ${money(sheet.totals.unassigned_due)}</h2>`;
    for (const town of sheet.unassigned_towns) townSection(town);
  }
  return `<!doctype html><html lang="${urdu ? 'ur' : 'en'}"><head><meta charset="utf-8">
<title>${H.title} ${esc(date)}</title><style>
body{font-family:Arial,sans-serif;color:#111;margin:${thermal ? '4mm' : '12mm'};font-size:${thermal ? '11px' : '13px'}}
h1{font-size:${thermal ? '15px' : '20px'};margin:0} h3{margin:14px 0 6px}
table{width:100%;border-collapse:collapse;margin-bottom:10px}
th{background:#1f2937;color:#fff;text-align:left;padding:6px}
td{border-bottom:1px solid #ddd;padding:6px;vertical-align:top}
.r{text-align:right}.blank{min-width:${thermal ? '52px' : '110px'};height:22px}
.total td{font-weight:bold;border-top:2px solid #111}
.footer{margin-top:16px;display:flex;gap:24px;flex-wrap:wrap}
@media print{button{display:none}}
</style></head><body>
<h1>${esc(shopName)} — ${H.title}</h1>
<p>Date: ${esc(date)} · ${H.total}: <b>${money(sheet.totals.total_due)}</b> · Customers: ${sheet.totals.customer_count}${sheet.totals.unassigned_due ? ` · Unassigned (separate): <b>${money(sheet.totals.unassigned_due)}</b> · Grand: <b>${money(sheet.totals.grand_total_due)}</b>` : ''}</p>
${body || '<p>No recovery due.</p>'}
<div class="footer"><span>Cash collected: __________</span><span>Cheques: __________</span><span>Sign: __________</span></div>
<script>window.addEventListener('load',()=>setTimeout(()=>window.print(),250))</script>
</body></html>`;
}

// ============================ DAY / CASH BOOK ============================
// Both modes. Day Book = every document of the day, time ordered;
// claim lifecycle entries are memo (no cash) and excluded from cash
// totals. Cash Book = per account opening -> in -> out -> running,
// from account_transactions (the one money log), so it ties to the
// ledger/drawer by construction.

async function dayBook(conn, { date = todayStr(), type = null, userId = null } = {}) {
  const d = cleanDate(date) || todayStr();
  const entries = [];
  let seq = 0;
  const push = (e) => entries.push({
    memo: false, cash_in: 0, cash_out: 0, ...e, _seq: seq++,
    is_memo: Boolean(e.memo), party_name: e.party || null,
    note: e.number ? String(e.number) : null,
  });
  // Cash-basis Day Book: an invoice row carries only the cash taken
  // at the counter when it was made (settled minus allocated
  // receipts/payments). Allocated money appears once, on its own
  // payment row below on the day it was actually received/paid —
  // total_receive/total_paid include allocations, so counting them
  // here too double-counted (credit 180 + receipt 100 read as 200).
  const allocatedFor = async (invoiceType, ids) => {
    if (!ids.length) return {};
    const [rows] = await conn.query(
      `SELECT pa.invoice_id, COALESCE(SUM(pa.amount), 0) AS total
         FROM payment_allocations pa
         JOIN payments p ON p.id = pa.payment_id AND p.status = 'posted'
        WHERE pa.invoice_type = ? AND pa.invoice_id IN (${ids.map(() => '?').join(',')})
        GROUP BY pa.invoice_id`, [invoiceType, ...ids]).catch(() => [[]]);
    const map = {};
    for (const r of rows) map[Number(r.invoice_id)] = n(r.total);
    return map;
  };
  // Settled on the bill, capped at the bill; a legacy Debit invoice
  // with nothing recorded was settled in full at the counter.
  const settledOf = (invoiceType, settledRaw, billTotal) => {
    const total = Math.max(0, n(billTotal));
    if ((invoiceType || 'debit') === 'debit' && n(settledRaw) <= 0) return total;
    return Math.min(Math.max(0, n(settledRaw)), total);
  };
  const counterCash = (invoiceType, settledRaw, billTotal, allocated) => r2(Math.min(
    Math.max(0, n(billTotal)),
    Math.max(0, settledOf(invoiceType, settledRaw, billTotal) - n(allocated))));
  const [sales] = await conn.query(
    `SELECT si.id, si.posted_number, si.date, si.created_at, si.total, si.total_receive,
            si.invoice_type, si.sale_type, si.payment_method,
            c.name AS party_name, u.name AS user_name
       FROM sale_invoices si LEFT JOIN customers c ON c.id = si.customer_id
       LEFT JOIN users u ON u.id = si.user_id
      WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')
      ORDER BY si.created_at ASC, si.id ASC`,
    [d, addDays(d, 1)]);
  const saleAlloc = await allocatedFor('sale_invoice', sales.map((r) => r.id));
  for (const r of sales) {
    push({
      type: 'sale', label: r.sale_type === 'wholesale' ? 'Distribution Invoice' : 'Sale Invoice',
      number: r.posted_number, party: r.party_name, user: r.user_name,
      time: r.created_at || r.date, amount: r2(r.total),
      cash_in: r.payment_method === 'cash'
        ? counterCash(r.invoice_type, r.total_receive, r.total, saleAlloc[Number(r.id)]) : 0,
      link: `/sale-invoices/${r.id}`,
    });
  }
  const [purchases] = await conn.query(
    `SELECT pi.id, pi.posted_number, pi.posted_date, pi.created_at, pi.total_amount,
            pi.total_paid, pi.invoice_type, pi.payment_method,
            s.name AS party_name, u.name AS user_name
       FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id
       LEFT JOIN users u ON u.id = pi.user_id
      WHERE pi.posted_date >= ? AND pi.posted_date < ?
        AND (pi.status IS NULL OR pi.status != 'reversed')
      ORDER BY pi.created_at ASC, pi.id ASC`, [d, addDays(d, 1)]);
  const purchaseAlloc = await allocatedFor('purchase_invoice', purchases.map((r) => r.id));
  for (const r of purchases) {
    push({
      type: 'purchase', label: 'Purchase Invoice', number: r.posted_number,
      party: r.party_name, user: r.user_name, time: r.created_at || r.posted_date,
      amount: r2(r.total_amount),
      cash_out: r.payment_method === 'cash'
        ? counterCash(r.invoice_type, r.total_paid, r.total_amount, purchaseAlloc[Number(r.id)]) : 0,
      link: `/purchase-invoices/${r.id}`,
    });
  }
  const [saleReturns] = await conn.query(
    `SELECT sr.id, sr.posted_number, sr.date, sr.created_at, sr.total, sr.settlement_mode,
            c.name AS party_name, u.name AS user_name
       FROM sale_returns sr LEFT JOIN customers c ON c.id = sr.customer_id
       LEFT JOIN users u ON u.id = sr.user_id
      WHERE sr.date >= ? AND sr.date < ?
      ORDER BY sr.created_at ASC, sr.id ASC`, [d, addDays(d, 1)]);
  for (const r of saleReturns) {
    push({
      type: 'sale_return', label: 'Sale Return', number: r.posted_number,
      party: r.party_name, user: r.user_name, time: r.created_at || r.date,
      amount: r2(r.total),
      cash_out: r.settlement_mode === 'cash_refund' ? r2(r.total) : 0,
      memo: r.settlement_mode !== 'cash_refund',
      link: `/sale-returns/${r.id}`,
    });
  }
  const [purchaseReturns] = await conn.query(
    `SELECT pr.id, pr.posted_number, pr.date, pr.created_at, pr.total, pr.settlement_mode,
            s.name AS party_name, u.name AS user_name
       FROM purchase_returns pr LEFT JOIN suppliers s ON s.id = pr.supplier_id
       LEFT JOIN users u ON u.id = pr.user_id
      WHERE pr.date >= ? AND pr.date < ?
      ORDER BY pr.created_at ASC, pr.id ASC`, [d, addDays(d, 1)]);
  for (const r of purchaseReturns) {
    push({
      type: 'purchase_return', label: 'Purchase Return', number: r.posted_number,
      party: r.party_name, user: r.user_name, time: r.created_at || r.date,
      amount: r2(r.total),
      cash_in: r.settlement_mode === 'cash_refund' ? r2(r.total) : 0,
      memo: r.settlement_mode !== 'cash_refund',
      link: `/purchase-returns/${r.id}`,
    });
  }
  const [payments] = await conn.query(
    `SELECT p.id, p.payment_number, p.party_type, p.payment_date, p.created_at,
            p.amount, p.payment_method, p.cheque_status, p.status,
            CASE WHEN p.party_type = 'customer' THEN c.name ELSE s.name END AS party_name,
            u.name AS user_name
       FROM payments p
       LEFT JOIN customers c ON p.party_type = 'customer' AND c.id = p.party_id
       LEFT JOIN suppliers s ON p.party_type = 'supplier' AND s.id = p.party_id
       LEFT JOIN users u ON u.id = p.created_by_id
      WHERE p.payment_date = ?
      ORDER BY p.created_at ASC, p.id ASC`, [d]);
  for (const r of payments) {
    const isCash = r.payment_method === 'cash';
    const reversed = r.status === 'reversed';
    push({
      type: r.party_type === 'customer' ? 'receipt' : 'payment',
      label: r.party_type === 'customer' ? 'Receipt (Collection)' : 'Supplier Payment',
      number: r.payment_number, party: r.party_name, user: r.user_name,
      time: r.created_at || r.payment_date, amount: r2(r.amount),
      method: r.payment_method, cheque_status: r.cheque_status || null,
      memo: !isCash || reversed,
      cash_in: isCash && !reversed && r.party_type === 'customer' ? r2(r.amount) : 0,
      cash_out: isCash && !reversed && r.party_type === 'supplier' ? r2(r.amount) : 0,
      link: '/finance?tab=payments',
    });
  }
  const [expenses] = await conn.query(
    `SELECT e.id, e.expense_number, e.date, e.created_at, e.amount, e.payment_method,
            e.payee, ec.name AS category_name, u.name AS user_name
       FROM expenses e LEFT JOIN expense_categories ec ON ec.id = e.expense_category_id
       LEFT JOIN users u ON u.id = e.user_id
      WHERE e.date >= ? AND e.date < ? AND e.deleted_at IS NULL
      ORDER BY e.created_at ASC, e.id ASC`, [d, addDays(d, 1)])
    .catch(() => [[]]);
  for (const r of expenses) {
    push({
      type: 'expense', label: `Expense${r.category_name ? ` — ${r.category_name}` : ''}`,
      number: r.expense_number, party: r.payee, user: r.user_name,
      time: r.created_at || r.date, amount: r2(r.amount), method: r.payment_method,
      memo: r.payment_method !== 'cash',
      cash_out: r.payment_method === 'cash' ? r2(r.amount) : 0,
      link: '/finance?tab=expenses',
    });
  }
  // Claim memo entries: lifecycle only, NEVER cash (settlement cash
  // appears as its account transaction in the Cash Book; the claim
  // itself is record-only here).
  const [claimEvents] = await conn.query(
    `SELECT e.id, e.event, e.amount, e.created_at, c.claim_number, c.id AS claim_id,
            co.name AS party_name, u.name AS user_name
       FROM distribution_claim_events e
       JOIN distribution_claims c ON c.id = e.claim_id
       JOIN distribution_companies co ON co.id = c.company_id
       LEFT JOIN users u ON u.id = e.user_id
      WHERE e.created_at >= ? AND e.created_at < ?
      ORDER BY e.created_at ASC, e.id ASC`, [d, addDays(d, 1)])
    .catch(() => [[]]);
  for (const r of claimEvents) {
    push({
      type: 'claim', label: `Company Claim — ${String(r.event).replace(/_/g, ' ')}`,
      number: r.claim_number, party: r.party_name, user: r.user_name,
      time: r.created_at, amount: r2(r.amount || 0), memo: true,
      link: `/distribution/claims?claim=${r.claim_id}`,
    });
  }
  // Same-second rows keep a stable, repeatable order (source query
  // order above, then insertion sequence) — totals unchanged (B4).
  let rows = entries
    .sort((a, b) => String(a.time).localeCompare(String(b.time)) || a._seq - b._seq)
    .map(({ _seq, ...r }) => r);
  if (type) rows = rows.filter((r) => r.type === type);
  if (userId) rows = rows.filter((r) => String(r.user || '') === String(userId));
  const totals = {
    cash_in: r2(rows.reduce((s, r) => s + r.cash_in, 0)),
    cash_out: r2(rows.reduce((s, r) => s + r.cash_out, 0)),
    memo_count: rows.filter((r) => r.memo).length,
    count: rows.length,
  };
  totals.net_cash = r2(totals.cash_in - totals.cash_out);
  return { date: d, rows, entries: rows, totals };
}

async function cashBook(conn, { date = todayStr(), accountId = null } = {}) {
  const d = cleanDate(date) || todayStr();
  const [accounts] = await conn.query(
    'SELECT id, name, type, opening_balance, current_balance, is_default FROM accounts WHERE is_active = 1 ORDER BY is_default DESC, name');
  let account = null;
  if (accountId) account = accounts.find((a) => Number(a.id) === Number(accountId)) || null;
  if (!account) {
    account = accounts.find((a) => a.type === 'cash' && Number(a.is_default) === 1)
      || accounts.find((a) => a.type === 'cash') || accounts[0] || null;
  }
  if (!account) {
    return { date: d, account: null, accounts: [], opening: 0, rows: [], totals: { received: 0, paid: 0, closing: 0 }, day_close: null };
  }
  const [[after]] = await conn.query(
    `SELECT COALESCE(SUM(CASE
        WHEN type IN ('deposit','transfer_in','drawer_skip','opening_balance') THEN amount
        WHEN type = 'adjustment' AND description LIKE 'Manual deposit%' THEN amount
        ELSE -amount END), 0) AS net
       FROM account_transactions
      WHERE account_id = ? AND DATE(transaction_date) >= ?`, [account.id, date]);
  const opening = r2(n(account.current_balance) - n(after && after.net));
  const [txns] = await conn.query(
    `SELECT t.*, u.name AS user_name FROM account_transactions t
       LEFT JOIN users u ON u.id = t.user_id
      WHERE t.account_id = ? AND t.transaction_date >= ? AND t.transaction_date < ?
      ORDER BY t.transaction_date ASC, t.id ASC`, [account.id, d, addDays(d, 1)]);
  let running = opening;
  const rows = txns.map((t) => {
    const isIn = ['deposit', 'transfer_in', 'drawer_skip'].includes(t.type)
      || (t.type === 'adjustment' && String(t.description || '').startsWith('Manual deposit'));
    const amt = r2(t.amount);
    running = r2(running + (isIn ? amt : -amt));
    return {
      id: Number(t.id), time: t.transaction_date, type: t.type,
      description: t.description, reference_type: t.reference_type,
      reference_id: t.reference_id ? Number(t.reference_id) : null,
      user: t.user_name || null,
      received: isIn ? amt : 0, paid: isIn ? 0 : amt,
      balance_after: r2(t.balance_after), running_balance: running,
    };
  });
  const [closes] = await conn.query(
    'SELECT * FROM distribution_day_closes WHERE close_date = ? AND account_id = ? LIMIT 1',
    [d, account.id]).catch(() => [[]]);
  return {
    date: d,
    account: {
      id: Number(account.id), name: account.name, type: account.type,
      current_balance: r2(account.current_balance),
    },
    accounts: accounts.map((a) => ({
      id: Number(a.id), name: a.name, type: a.type,
      current_balance: r2(a.current_balance), is_default: Number(a.is_default) === 1,
    })),
    opening, rows, entries: rows,
    received: r2(rows.reduce((s, r) => s + r.received, 0)),
    paid: r2(rows.reduce((s, r) => s + r.paid, 0)),
    closing: running,
    totals: {
      received: r2(rows.reduce((s, r) => s + r.received, 0)),
      paid: r2(rows.reduce((s, r) => s + r.paid, 0)),
      closing: running,
    },
    day_close: closes.length ? {
      id: Number(closes[0].id), close_date: dateOnly(closes[0].close_date),
      expected_amount: r2(closes[0].expected_amount),
      counted_amount: r2(closes[0].counted_amount),
      difference: r2(closes[0].difference),
      difference_posted: Number(closes[0].difference_posted) === 1,
      note: closes[0].note,
    } : null,
  };
}

// Day close: counted cash vs book closing. Difference is shown plainly
// and NEVER auto-adjusted: it posts only with books.close permission
// (route) + an explicit post_difference flag + a note.
async function closeDay(conn, body, user) {
  const date = cleanDate(body.date);
  if (!date) vfail('date', 'Day-close date is not a valid date.');
  const accountId = cleanId(body.account_id);
  if (!accountId || Number.isNaN(accountId)) vfail('account_id', 'Choose the cash/bank account to close.');
  const counted = r2(body.counted_amount);
  if (body.counted_amount === undefined || body.counted_amount === null || body.counted_amount === ''
    || !Number.isFinite(Number(body.counted_amount))) {
    vfail('counted_amount', 'Enter the counted cash amount.');
  }
  // Fix D-1: counted cash can never be negative — posting a negative
  // count drained the drawer below zero.
  if (counted < 0) {
    vfail('counted_amount', 'Counted cash cannot be less than 0. Count the drawer again and enter the real amount.');
  }
  const book = await cashBook(conn, { date, accountId });
  if (!book.account) vfail('account_id', 'The selected account does not exist.');
  const expected = r2(book.totals.closing);
  const difference = r2(counted - expected);
  const postDifference = body.post_difference === true || body.post_difference === 1
    || body.post_difference === '1';
  const note = cleanStr(body.note, 2000);
  if (postDifference && difference !== 0 && !note) {
    vfail('note', 'Write a note explaining the difference before posting it.');
  }
  let txnId = null;
  if (postDifference && difference !== 0) {
    const [accs] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
    const desc = `Day close ${date} difference: ${note}`;
    const txn = difference > 0
      ? await deposit(conn, accs[0], difference, 'day_close_difference', null, desc, user?.id)
      : await withdraw(conn, accs[0], Math.abs(difference), 'day_close_difference', null, desc,
        user?.id, { allowNegative: accs[0].type === 'cash' });
    txnId = Number(txn.id);
    await conn.query('UPDATE account_transactions SET transaction_date = ? WHERE id = ?',
      [`${date} 23:59:00`, txnId]);
  }
  await conn.query(
    `INSERT INTO distribution_day_closes
       (close_date, account_id, expected_amount, counted_amount, difference,
        difference_posted, account_transaction_id, note, closed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE expected_amount = VALUES(expected_amount),
       counted_amount = VALUES(counted_amount), difference = VALUES(difference),
       difference_posted = VALUES(difference_posted),
       account_transaction_id = VALUES(account_transaction_id),
       note = VALUES(note), closed_by = VALUES(closed_by)`,
    [date, accountId, expected, counted, difference,
      postDifference && difference !== 0 ? 1 : 0, txnId, note, user?.id || null]);
  const after = await cashBook(conn, { date, accountId });
  return { ...after, closed: after.day_close, difference, expected, counted,
    posted: postDifference && difference !== 0 };
}

// ============================ DEAD STOCK ============================
// Both modes. Threshold setting default 90 days no sale; never-sold
// included (age from first stock-in). Value at batch cost. The screen
// changes no money: actions create drafts/links only.

async function deadStock(conn, { days = null, today = todayStr(), search = '' } = {}) {
  const settings = await loadModule2Settings(conn);
  const threshold = days === null || days === undefined || days === ''
    ? settings.dead_stock_days
    : Math.max(1, Math.min(3650, Number(days) || settings.dead_stock_days));
  const cutoff = addDays(today, -threshold);
  const [rows] = await conn.query(
    `SELECT p.id AS product_id, p.name AS product_name, p.pack_size,
            p.quantity AS product_quantity, p.supplier_id, p.brand_id,
            br.name AS brand_name, co.id AS company_id, co.name AS company_name,
            sup.name AS supplier_name,
            (SELECT MAX(si.date) FROM sale_invoice_items sii
               JOIN sale_invoices si ON si.id = sii.sale_invoice_id
              WHERE sii.product_id = p.id
                AND (si.status IS NULL OR si.status != 'reversed')) AS last_sale_date,
            (SELECT MIN(pii.created_at) FROM purchase_invoice_items pii
              WHERE pii.product_id = p.id) AS first_stock_in,
            (SELECT MIN(b.expiry_date) FROM batches b
              WHERE b.product_id = p.id AND b.quantity > 0) AS nearest_expiry
       FROM products p
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN distribution_company_brands cb ON cb.brand_id = p.brand_id
       LEFT JOIN distribution_companies co ON co.id = cb.company_id
       LEFT JOIN suppliers sup ON sup.id = p.supplier_id
      WHERE COALESCE(p.quantity, 0) > 0
      ORDER BY p.name ASC
      LIMIT 5000`);
  const [batchRows] = await conn.query(
    `SELECT b.product_id, b.quantity,
            COALESCE(NULLIF(b.unit_purchase_price, 0), 0) AS unit_cost,
            b.expiry_date
       FROM batches b WHERE b.quantity > 0`);
  const batchByProduct = new Map();
  for (const b of batchRows) {
    const pid = Number(b.product_id);
    if (!batchByProduct.has(pid)) batchByProduct.set(pid, { qty: 0, value: 0, expiry_value: 0 });
    const g = batchByProduct.get(pid);
    g.qty += n(b.quantity);
    g.value = r2(g.value + n(b.quantity) * n(b.unit_cost));
    if (b.expiry_date && dateOnly(b.expiry_date) <= addDays(today, settings.claim_expiry_window_days)) {
      g.expiry_value = r2(g.expiry_value + n(b.quantity) * n(b.unit_cost));
    }
  }
  const [productCosts] = await conn.query(
    `SELECT id, COALESCE(NULLIF(avg_price, 0), NULLIF(unit_purchase_price, 0),
             CASE WHEN COALESCE(pack_size, 0) > 0 THEN pack_purchase_price / pack_size ELSE 0 END, 0) AS unit_cost
       FROM products`);
  const costById = new Map(productCosts.map((r) => [Number(r.id), n(r.unit_cost)]));
  const q = String(search || '').trim().toLowerCase();
  const out = [];
  for (const r of rows) {
    const lastSale = dateOnly(r.last_sale_date);
    const firstIn = dateOnly(r.first_stock_in);
    const neverSold = !lastSale;
    // Dead = last sale on/before the cutoff day (exactly threshold days
    // ago counts), or never sold and stocked at least threshold days.
    const reference = lastSale || firstIn;
    if (!reference) continue;
    const ageDays = daysBetween(reference, today);
    if (ageDays < threshold) continue;
    if (lastSale && lastSale > cutoff) continue;
    const batch = batchByProduct.get(Number(r.product_id));
    const qty = batch && batch.qty > 0 ? batch.qty : n(r.product_quantity);
    const unitCost = batch && batch.qty > 0 && batch.value > 0
      ? batch.value / batch.qty : (costById.get(Number(r.product_id)) || 0);
    const value = batch && batch.qty > 0 ? r2(batch.value) : r2(qty * unitCost);
    const row = {
      product_id: Number(r.product_id), product_name: r.product_name,
      brand_name: r.brand_name || null,
      company_id: r.company_id ? Number(r.company_id) : null,
      company_name: r.company_name || 'Not Set',
      supplier_id: r.supplier_id ? Number(r.supplier_id) : null,
      supplier_name: r.supplier_name || null,
      quantity: qty, pack_size: n(r.pack_size) || 1,
      unit_cost: r2(unitCost), value_at_cost: value,
      expiry_risk_value: batch ? r2(batch.expiry_value) : 0,
      nearest_expiry: dateOnly(r.nearest_expiry),
      last_sale_date: lastSale, never_sold: neverSold,
      first_stock_in: firstIn, days_dead: ageDays,
    };
    if (q && !`${row.product_name} ${row.brand_name || ''} ${row.company_name}`.toLowerCase().includes(q)) continue;
    out.push(row);
  }
  out.sort((a, b) => b.value_at_cost - a.value_at_cost);
  return {
    today, threshold_days: threshold, cutoff, rows: out,
    totals: {
      product_count: out.length,
      value_at_cost: r2(out.reduce((s, r) => s + r.value_at_cost, 0)),
      expiry_risk_value: r2(out.reduce((s, r) => s + r.expiry_risk_value, 0)),
      never_sold_count: out.filter((r) => r.never_sold).length,
    },
  };
}

async function deadStockAction(conn, body, user) {
  const action = String(body.action || '');
  const productIds = Array.isArray(body.product_ids)
    ? [...new Set(body.product_ids.map(Number).filter((x) => Number.isInteger(x) && x > 0))]
    : [];
  if (!productIds.length) vfail('product_ids', 'Tick at least one dead-stock product first.');
  if (productIds.length > 500) vfail('product_ids', 'Too many products at once (max 500).');
  const dead = await deadStock(conn, { days: body.days ?? null });
  const byId = new Map(dead.rows.map((r) => [r.product_id, r]));
  const picked = productIds.map((pid) => {
    const row = byId.get(pid);
    if (!row) vfail('product_ids', `Product ${pid} is not in the dead-stock list at this threshold.`);
    return row;
  });
  const totalValue = r2(picked.reduce((s, r) => s + r.value_at_cost, 0));

  if (action === 'export') {
    const lines = ['Product,Brand,Company,Quantity,Unit Cost,Value at Cost,Last Sale,Days Dead,Nearest Expiry'];
    for (const r of picked) {
      lines.push([r.product_name, r.brand_name || '', r.company_name, r.quantity,
        r.unit_cost, r.value_at_cost, r.never_sold ? 'Never sold' : r.last_sale_date,
        r.days_dead, r.nearest_expiry || '']
        .map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','));
    }
    return { action, csv: lines.join('\n'), total_value: totalValue, count: picked.length };
  }
  if (action === 'create_claim') {
    const byCompany = new Map();
    for (const r of picked) {
      if (!r.company_id) {
        vfail('product_ids', `"${r.product_name}" has no company (brand not linked). `
          + 'Link the brand to a company first, or untick it.');
      }
      if (!byCompany.has(r.company_id)) byCompany.set(r.company_id, []);
      byCompany.get(r.company_id).push(r);
    }
    const claims = [];
    for (const [companyId, lines] of byCompany) {
      // eslint-disable-next-line no-await-in-loop
      claims.push(await createClaim(conn, {
        company_id: companyId,
        claim_type: cleanStr(body.claim_type, 100) || 'Expiry',
        notes: 'Created from Dead Stock. Draft only — stock and money unchanged until settlement.',
        items: lines.map((r) => ({
          product_id: r.product_id, product_name: r.product_name,
          quantity: r.quantity, rate: r.unit_cost, claim_percent: 100,
        })),
      }, user));
    }
    return { action, claims, total_value: totalValue };
  }
  if (action === 'discount_scheme') {
    // Inactive trade-scheme drafts (is_active = 0): nothing discounts
    // until someone reviews and activates in Trade Schemes.
    const schemes = [];
    for (const r of picked) {
      // eslint-disable-next-line no-await-in-loop
      const [ins] = await conn.query(
        `INSERT INTO trade_schemes
           (name, scheme_type, target_type, target_id, bonus_type, sale_type, is_active, notes)
         VALUES (?, 'ratio', 'product', ?, 'pack', 'all', 0, ?)`,
        [`Dead stock clearance — ${r.product_name}`.slice(0, 255), r.product_id,
          `Draft from Dead Stock (${r.days_dead} days, value ${r.value_at_cost}). Review slab/discount, then activate.`]);
      schemes.push({ id: Number(ins.insertId), product_id: r.product_id, product_name: r.product_name });
    }
    const [draft] = await conn.query(
      `INSERT INTO distribution_action_drafts
         (kind, product_ids, linked_type, total_value, notes, created_by)
       VALUES ('discount_scheme', ?, 'trade_scheme', ?, ?, ?)`,
      [JSON.stringify(productIds), totalValue,
        `${schemes.length} inactive scheme draft(s) created.`, user?.id || null]);
    return { action, schemes, draft_id: Number(draft.insertId), total_value: totalValue };
  }
  if (action === 'return_to_supplier') {
    const supplierId = cleanId(body.supplier_id)
      || (picked.find((r) => r.supplier_id)?.supplier_id ?? null);
    const [draft] = await conn.query(
      `INSERT INTO distribution_action_drafts
         (kind, product_ids, supplier_id, linked_type, total_value, notes, created_by)
       VALUES ('return_to_supplier', ?, ?, 'purchase_return', ?, ?, ?)`,
      [JSON.stringify(productIds), supplierId, totalValue,
        cleanStr(body.notes, 2000) || 'Return draft from Dead Stock. Post the real Purchase Return to move stock/money.',
        user?.id || null]);
    return {
      action, draft_id: Number(draft.insertId), supplier_id: supplierId,
      total_value: totalValue,
      link: '/purchase-returns/create',
      products: picked.map((r) => ({
        product_id: r.product_id, product_name: r.product_name,
        quantity: r.quantity, value_at_cost: r.value_at_cost,
      })),
    };
  }
  vfail('action', 'Choose Create Claim, Discount Scheme, Return to Supplier, or Export List.');
  return null;
}

// ============================ DASHBOARD WIDGETS ============================
async function dashboardWidgets(conn, { today = todayStr() } = {}) {
  const ctx = await dist.distributionContext(conn);
  const settings = await loadModule2Settings(conn);
  const [[saleToday]] = await conn.query(
    `SELECT COALESCE(SUM(total), 0) AS v FROM sale_invoices
      WHERE date >= ? AND date < ? AND (status IS NULL OR status != 'reversed')`,
    [today, addDays(today, 1)]);
  const dead = await deadStock(conn, { today }).catch(() => null);
  const widgets = {
    business_mode: ctx.business_mode,
    entitled: ctx.entitled,
    has_distribution: ctx.entitled && ctx.business_mode !== 'retail',
    today_sale: r2(saleToday.v),
    dead_stock: dead ? { ...dead.totals, days: settings.dead_stock_days } : { product_count: 0, value_at_cost: 0, expiry_risk_value: 0, days: settings.dead_stock_days },
    dead_stock_days: settings.dead_stock_days,
    recovery: null, claims: null, needs_attention: [],
  };
  if (widgets.has_distribution) {
    const sheet = await recoverySheet(conn, { asOf: today });
    widgets.recovery = {
      total_due: sheet.totals.total_due,
      overdue: sheet.totals.overdue,
      total_overdue: sheet.totals.overdue,
      collected_today: sheet.totals.collected_today,
      customer_count: sheet.totals.customer_count,
    };
    const summary = await claimsSummary(conn, { today });
    widgets.claims = summary.totals;
    const attention = [];
    if (summary.totals.over_30_days > 0) {
      attention.push({
        kind: 'old_claims', label: `${summary.totals.over_30_days} claim(s) waiting over 30 days`,
        link: '/distribution/claims',
      });
    }
    if (summary.totals.approved_not_settled > 0) {
      attention.push({
        kind: 'approved_not_settled',
        label: `Approved claims not settled: ${summary.totals.approved_not_settled.toFixed(2)}`,
        link: '/distribution/claims',
      });
    }
    const overdueCustomers = sheet.rows.filter((r) => r.overdue > 0).length;
    if (overdueCustomers > 0) {
      attention.push({
        kind: 'overdue_customers',
        label: `${overdueCustomers} customer(s) overdue (${sheet.totals.overdue.toFixed(2)})`,
        link: '/distribution/recovery',
      });
    }
    const [[expiry]] = await conn.query(
      `SELECT COUNT(*) AS c FROM batches
        WHERE quantity > 0 AND expiry_date IS NOT NULL AND expiry_date <= ?`,
      [addDays(today, settings.claim_expiry_window_days)]);
    if (Number(expiry.c) > 0) {
      attention.push({
        kind: 'expiry_risk',
        label: `${Number(expiry.c)} batch(es) expired / near expiry — make an expiry claim`,
        link: '/distribution/claims?tab=expiry',
      });
    }
    widgets.needs_attention = attention;
    // Module 3 widgets (supply today / gatepass pending / to collect /
    // rest-bonus owed). Lazy require: module3 uses this module's
    // collection + claim engines, so a top-level require would cycle.
    try {
      const m3 = require('./distributionModule3');
      await m3.ensureModule3Schema().catch(() => {});
      const m3w = await m3.module3Widgets(conn, { today });
      widgets.supply = m3w.supply;
      widgets.rest_bonus = m3w.rest_bonus;
      widgets.needs_attention = [...attention, ...(m3w.attention || [])];
    } catch (_) { /* module 3 tables absent on a bare DB */ }
  }
  return widgets;
}

// ============================ GROUP-BY REPORTS ============================
const REPORT_TYPES = ['sales', 'purchase', 'stock', 'profit', 'aging'];
const GROUP_BYS = ['customer', 'company', 'salesman', 'town', 'zone', 'block', 'customer_type', 'product', 'group'];
const COMPARE_MODES = ['none', 'previous_period', 'previous_month', 'same_month_last_year'];
const DEFAULT_SAVED_REPORTS = [
  { name: 'Sales by Town', report_type: 'sales', group_by: 'town' },
  { name: 'Sales by Zone', report_type: 'sales', group_by: 'zone' },
  { name: 'Sales by Block', report_type: 'sales', group_by: 'block' },
  { name: 'Aging by Block', report_type: 'aging', group_by: 'block' },
  { name: 'Sales by Salesman', report_type: 'sales', group_by: 'salesman' },
  { name: 'Purchase by Company', report_type: 'purchase', group_by: 'company' },
  { name: 'Stock by Company', report_type: 'stock', group_by: 'company' },
  { name: 'Aging by Town', report_type: 'aging', group_by: 'town' },
  { name: 'Profit by Customer Type', report_type: 'profit', group_by: 'customer_type' },
];
const REPORT_DEFINITIONS = {
  sales: 'Net Sale = Gross - Discount - Sale Returns. Tax is its own column, never inside Net Sale. '
    + 'Net Sale + Tax = existing Cost of Sale net (invoice total rounding aside).',
  purchase: 'Net Purchase = Gross - Discount - Purchase Returns. Tax and Claim Adjustment are their own '
    + 'columns, never netted hidden.',
  stock: 'Stock value = quantity x cost (batch-weighted average cost, same as Current Stock report). '
    + 'Claims waiting is shown beside company stock, never subtracted from stock value.',
  profit: 'Profit = Net Sale - Cost of Goods Sold (batch cost snapshot at sale time). '
    + 'Rows marked partial use estimated cost where no snapshot exists.',
  aging: 'Aging = customer udhar still due (same maths as Outstanding Aging / Recovery). '
    + 'Buckets by due date.',
};
const DIMENSION_NOTE = 'Town, block, zone, salesman and customer type read the invoice snapshot, so history never '
  + 'rewrites when masters change. Untagged history groups under "Not Set" (unassigned) — visible, never dropped, '
  + 'so zone = sum of blocks + unassigned = total.';

function compareRange(from, to, mode) {
  if (!mode || mode === 'none') return null;
  if (mode === 'previous_period') {
    const len = daysBetween(from, to) + 1;
    return { from: addDays(from, -len), to: addDays(from, -1) };
  }
  const shiftMonths = (dateStr, months) => {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1 + months, 1));
    const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
    dt.setUTCDate(Math.min(d, lastDay));
    return dt.toISOString().slice(0, 10);
  };
  if (mode === 'previous_month') return { from: shiftMonths(from, -1), to: shiftMonths(to, -1) };
  if (mode === 'same_month_last_year') return { from: shiftMonths(from, -12), to: shiftMonths(to, -12) };
  return null;
}
// Pure: compare % with zero-compare = null (shown as "—").
function comparePercent(current, compare) {
  if (compare === null || compare === undefined || n(compare) === 0) return null;
  return r2(((n(current) - n(compare)) / Math.abs(n(compare))) * 100);
}

const NOT_SET = 'Not Set';
// Dimension SQL for sale/purchase headers (alias si / pi) and items.
// key = stable group key, label = display. Snapshot columns first.
function saleHeaderDim(groupBy) {
  switch (groupBy) {
    case 'customer': return { key: 'si.customer_id', label: "COALESCE(c.name, 'Not Set')", join: 'LEFT JOIN customers c ON c.id = si.customer_id' };
    case 'town': return { key: "COALESCE(si.distribution_town_name, 'Not Set')", label: "COALESCE(si.distribution_town_name, 'Not Set')", join: '' };
    case 'zone': return { key: "COALESCE(si.distribution_zone_name, 'Not Set')", label: "COALESCE(si.distribution_zone_name, 'Not Set')", join: '' };
    case 'block': return { key: "COALESCE(si.distribution_block_name, 'Not Set')", label: "COALESCE(si.distribution_block_name, 'Not Set')", join: '' };
    case 'salesman': return { key: "COALESCE(si.distribution_salesman_name, 'Not Set')", label: "COALESCE(si.distribution_salesman_name, 'Not Set')", join: '' };
    case 'customer_type': return { key: "COALESCE(si.distribution_customer_type, 'Not Set')", label: "COALESCE(si.distribution_customer_type, 'Not Set')", join: '' };
    default: return null;
  }
}
function saleReturnHeaderDim(groupBy) {
  switch (groupBy) {
    case 'customer': return { key: 'sr.customer_id', label: "COALESCE(c.name, 'Not Set')", join: 'LEFT JOIN customers c ON c.id = sr.customer_id LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id' };
    case 'town': return { key: "COALESCE(si.distribution_town_name, 'Not Set')", label: "COALESCE(si.distribution_town_name, 'Not Set')", join: 'LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id' };
    case 'zone': return { key: "COALESCE(si.distribution_zone_name, 'Not Set')", label: "COALESCE(si.distribution_zone_name, 'Not Set')", join: 'LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id' };
    case 'block': return { key: "COALESCE(si.distribution_block_name, 'Not Set')", label: "COALESCE(si.distribution_block_name, 'Not Set')", join: 'LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id' };
    case 'salesman': return { key: "COALESCE(si.distribution_salesman_name, 'Not Set')", label: "COALESCE(si.distribution_salesman_name, 'Not Set')", join: 'LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id' };
    case 'customer_type': return { key: "COALESCE(si.distribution_customer_type, 'Not Set')", label: "COALESCE(si.distribution_customer_type, 'Not Set')", join: 'LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id' };
    default: return null;
  }
}
function itemDim(groupBy, productAlias = 'p') {
  switch (groupBy) {
    case 'company': return {
      key: "COALESCE(co.name, 'Not Set')", label: "COALESCE(co.name, 'Not Set')",
      join: `LEFT JOIN distribution_company_brands cb ON cb.brand_id = ${productAlias}.brand_id
             LEFT JOIN distribution_companies co ON co.id = cb.company_id`,
    };
    case 'product': return { key: `${productAlias}.id`, label: `${productAlias}.name`, join: '' };
    case 'group': return {
      key: "COALESCE(cat.name, 'Not Set')", label: "COALESCE(cat.name, 'Not Set')",
      join: `LEFT JOIN categories cat ON cat.id = ${productAlias}.category_id`,
    };
    default: return null;
  }
}
const COGS_EXPR = `(COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)) *
  COALESCE(sii.cost_price_snapshot,
    CASE WHEN p.avg_price IS NULL OR p.avg_price = 0
         THEN COALESCE(p.unit_purchase_price, 0) ELSE p.avg_price END)`;
const COGS_RETURN_EXPR = `COALESCE(sri.unit_return_quantity, 0) *
  COALESCE(sri.cost_price_snapshot,
    CASE WHEN p.avg_price IS NULL OR p.avg_price = 0
         THEN COALESCE(p.unit_purchase_price, 0) ELSE p.avg_price END)`;

function mergeGroupRows(parts) {
  const byKey = new Map();
  for (const part of parts) {
    for (const r of part) {
      const key = String(r.group_key ?? NOT_SET);
      if (!byKey.has(key)) byKey.set(key, { group_key: key, group_label: r.group_label || key });
      const g = byKey.get(key);
      for (const [k, v] of Object.entries(r)) {
        if (['group_key', 'group_label'].includes(k)) continue;
        g[k] = r2(n(g[k]) + n(v));
      }
    }
  }
  return [...byKey.values()];
}

async function salesGroupRows(conn, { from, to, groupBy, withProfit }) {
  const toP = addDays(to, 1);
  const headerDim = saleHeaderDim(groupBy);
  let saleRows; let returnRows;
  if (headerDim) {
    [saleRows] = await conn.query(
      `SELECT ${headerDim.key} AS group_key, ${headerDim.label} AS group_label,
              COUNT(DISTINCT si.id) AS documents,
              COALESCE(SUM(si.gross_amount), 0) AS gross,
              COALESCE(SUM(COALESCE(si.item_discount, 0) + COALESCE(si.discount_amount, 0)), 0) AS discount,
              COALESCE(SUM(si.tax_amount), 0) AS tax,
              COALESCE(SUM(si.total), 0) AS total_incl_tax
         FROM sale_invoices si ${headerDim.join}
        WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')
        GROUP BY group_key, group_label`, [from, toP]);
    const retDim = saleReturnHeaderDim(groupBy);
    [returnRows] = await conn.query(
      `SELECT ${retDim.key} AS group_key, ${retDim.label} AS group_label,
              COALESCE(SUM(sr.total), 0) AS returns
         FROM sale_returns sr ${retDim.join}
        WHERE sr.date >= ? AND sr.date < ?
        GROUP BY group_key, group_label`, [from, toP]);
    if (withProfit) {
      const [cogsRows] = await conn.query(
        `SELECT ${headerDim.key} AS group_key, ${headerDim.label} AS group_label,
                COALESCE(SUM(${COGS_EXPR}), 0) AS cogs,
                COALESCE(SUM(CASE WHEN sii.cost_price_snapshot IS NULL THEN 1 ELSE 0 END), 0) AS estimated_items
           FROM sale_invoice_items sii
           JOIN sale_invoices si ON si.id = sii.sale_invoice_id
           JOIN products p ON p.id = sii.product_id ${headerDim.join}
          WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')
          GROUP BY group_key, group_label`, [from, toP]);
      const [cogsRetRows] = await conn.query(
        `SELECT ${retDim.key} AS group_key, ${retDim.label} AS group_label,
                COALESCE(SUM(-(${COGS_RETURN_EXPR})), 0) AS cogs,
                COALESCE(SUM(CASE WHEN sri.cost_price_snapshot IS NULL THEN 1 ELSE 0 END), 0) AS estimated_items
           FROM sale_return_items sri
           JOIN sale_returns sr ON sr.id = sri.sale_return_id
           JOIN products p ON p.id = sri.product_id ${retDim.join}
          WHERE sr.date >= ? AND sr.date < ?
          GROUP BY group_key, group_label`, [from, toP]);
      return mergeGroupRows([saleRows, returnRows, cogsRows, cogsRetRows]);
    }
    return mergeGroupRows([saleRows, returnRows]);
  }
  // Item-level dimension (company / product / group): bill discount and
  // tax shared pro-rata by line sub_total, exactly like the invoice calc.
  const dim = itemDim(groupBy);
  [saleRows] = await conn.query(
    `SELECT ${dim.key} AS group_key, ${dim.label} AS group_label,
            COUNT(DISTINCT si.id) AS documents,
            COALESCE(SUM(sii.quantity * sii.price), 0) AS gross,
            COALESCE(SUM(sii.quantity * sii.price - sii.sub_total
              + CASE WHEN (si.gross_amount - COALESCE(si.item_discount, 0)) > 0
                     THEN COALESCE(si.discount_amount, 0) * sii.sub_total
                          / (si.gross_amount - COALESCE(si.item_discount, 0))
                     ELSE 0 END), 0) AS discount,
            COALESCE(SUM(CASE WHEN (si.gross_amount - COALESCE(si.item_discount, 0)
                                     - COALESCE(si.discount_amount, 0)) > 0
                     THEN COALESCE(si.tax_amount, 0)
                          * (sii.sub_total - CASE WHEN (si.gross_amount - COALESCE(si.item_discount, 0)) > 0
                               THEN COALESCE(si.discount_amount, 0) * sii.sub_total
                                    / (si.gross_amount - COALESCE(si.item_discount, 0))
                               ELSE 0 END)
                          / (si.gross_amount - COALESCE(si.item_discount, 0)
                             - COALESCE(si.discount_amount, 0))
                     ELSE 0 END), 0) AS tax,
            COALESCE(SUM(sii.quantity), 0) AS quantity
            ${withProfit ? `, COALESCE(SUM(${COGS_EXPR}), 0) AS cogs,
            COALESCE(SUM(CASE WHEN sii.cost_price_snapshot IS NULL THEN 1 ELSE 0 END), 0) AS estimated_items` : ''}
       FROM sale_invoice_items sii
       JOIN sale_invoices si ON si.id = sii.sale_invoice_id
       JOIN products p ON p.id = sii.product_id ${dim.join}
      WHERE si.date >= ? AND si.date < ? AND (si.status IS NULL OR si.status != 'reversed')
      GROUP BY group_key, group_label`, [from, toP]);
  [returnRows] = await conn.query(
    `SELECT ${dim.key} AS group_key, ${dim.label} AS group_label,
            COALESCE(SUM(sri.sub_total), 0) AS returns
            ${withProfit ? `, COALESCE(SUM(-(${COGS_RETURN_EXPR})), 0) AS cogs,
            COALESCE(SUM(CASE WHEN sri.cost_price_snapshot IS NULL THEN 1 ELSE 0 END), 0) AS estimated_items` : ''}
       FROM sale_return_items sri
       JOIN sale_returns sr ON sr.id = sri.sale_return_id
       JOIN products p ON p.id = sri.product_id ${dim.join}
      WHERE sr.date >= ? AND sr.date < ?
      GROUP BY group_key, group_label`, [from, toP]);
  const merged = mergeGroupRows([saleRows, returnRows]);
  for (const g of merged) g.total_incl_tax = r2(n(g.gross) - n(g.discount) - n(g.returns) + n(g.tax));
  return merged;
}

async function purchaseGroupRows(conn, { from, to, groupBy }) {
  const toP = addDays(to, 1);
  const dim = itemDim(groupBy);
  let purchaseRows; let returnRows; let claimRows = [];
  if (dim) {
    [purchaseRows] = await conn.query(
      `SELECT ${dim.key} AS group_key, ${dim.label} AS group_label,
              COUNT(DISTINCT pi.id) AS documents,
              COALESCE(SUM(pii.unit_quantity * pii.unit_purchase_price), 0) AS gross,
              COALESCE(SUM(pii.unit_quantity * pii.unit_purchase_price - pii.sub_total), 0) AS item_discount,
              COALESCE(SUM(pii.quantity), 0) AS quantity
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
         JOIN products p ON p.id = pii.product_id ${dim.join}
        WHERE pi.posted_date >= ? AND pi.posted_date < ?
          AND (pi.status IS NULL OR pi.status != 'reversed')
        GROUP BY group_key, group_label`, [from, toP]);
    // Header bill discount + tax shared pro-rata by item sub_total.
    const [shareRows] = await conn.query(
      `SELECT ${dim.key} AS group_key, ${dim.label} AS group_label,
              COALESCE(SUM(CASE WHEN hdr.items_total > 0
                     THEN COALESCE(pi.discount_amount, 0) * pii.sub_total / hdr.items_total
                     ELSE 0 END), 0) AS bill_discount,
              COALESCE(SUM(CASE WHEN hdr.items_total > 0
                     THEN (COALESCE(pi.tax_amount, 0) + COALESCE(pi.gst_amount, 0)
                           + COALESCE(pi.further_amount, 0) + COALESCE(pi.fed_amount, 0)
                           + COALESCE(pi.advance_tax_amount, 0) - COALESCE(pi.wht_amount, 0))
                          * pii.sub_total / hdr.items_total
                     ELSE 0 END), 0) AS tax,
              COALESCE(SUM(CASE WHEN hdr.items_total > 0
                     THEN pi.total_amount * pii.sub_total / hdr.items_total ELSE 0 END), 0) AS total_incl_tax
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
         JOIN products p ON p.id = pii.product_id ${dim.join}
         JOIN (SELECT purchase_invoice_id, SUM(sub_total) AS items_total
                 FROM purchase_invoice_items GROUP BY purchase_invoice_id) hdr
           ON hdr.purchase_invoice_id = pi.id
        WHERE pi.posted_date >= ? AND pi.posted_date < ?
          AND (pi.status IS NULL OR pi.status != 'reversed')
        GROUP BY group_key, group_label`, [from, toP]);
    [returnRows] = await conn.query(
      `SELECT ${dim.key} AS group_key, ${dim.label} AS group_label,
              COALESCE(SUM(pri.sub_total), 0) AS returns
         FROM purchase_return_items pri
         JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
         JOIN products p ON p.id = pri.product_id ${dim.join}
        WHERE pr.date >= ? AND pr.date < ?
        GROUP BY group_key, group_label`, [from, toP]);
    if (groupBy === 'company') {
      [claimRows] = await conn.query(
        `SELECT co.name AS group_key, co.name AS group_label,
                COALESCE(SUM(s.amount), 0) AS claim_adjustment
           FROM distribution_claim_settlements s
           JOIN distribution_claims c ON c.id = s.claim_id
           JOIN distribution_companies co ON co.id = c.company_id
          WHERE s.status IN ('posted', 'applied')
            AND s.settlement_date >= ? AND s.settlement_date < ?
          GROUP BY co.name`, [from, toP]).catch(() => [[]]);
    }
    const merged = mergeGroupRows([purchaseRows, shareRows, returnRows, claimRows]);
    for (const g of merged) g.discount = r2(n(g.item_discount) + n(g.bill_discount));
    return merged;
  }
  // Header dimensions that purchases do not carry (customer/town/
  // salesman/customer type): one honest Not Set bucket, totals intact.
  const [[hdr]] = await conn.query(
    `SELECT COUNT(*) AS documents,
            COALESCE(SUM(pi.discount_amount), 0) AS bill_discount,
            COALESCE(SUM(COALESCE(pi.tax_amount, 0) + COALESCE(pi.gst_amount, 0)
              + COALESCE(pi.further_amount, 0) + COALESCE(pi.fed_amount, 0)
              + COALESCE(pi.advance_tax_amount, 0) - COALESCE(pi.wht_amount, 0)), 0) AS tax,
            COALESCE(SUM(pi.total_amount), 0) AS total_incl_tax
       FROM purchase_invoices pi
      WHERE pi.posted_date >= ? AND pi.posted_date < ?
        AND (pi.status IS NULL OR pi.status != 'reversed')`, [from, toP]);
  const [[itemsAgg]] = await conn.query(
    `SELECT COALESCE(SUM(pii.unit_quantity * pii.unit_purchase_price), 0) AS gross,
            COALESCE(SUM(pii.unit_quantity * pii.unit_purchase_price - pii.sub_total), 0) AS item_discount,
            COALESCE(SUM(pii.quantity), 0) AS quantity
       FROM purchase_invoice_items pii
       JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
      WHERE pi.posted_date >= ? AND pi.posted_date < ?
        AND (pi.status IS NULL OR pi.status != 'reversed')`, [from, toP]);
  const [[ret]] = await conn.query(
    `SELECT COALESCE(SUM(total), 0) AS returns FROM purchase_returns
      WHERE date >= ? AND date < ?`, [from, toP]);
  const [[claimAgg]] = await conn.query(
    `SELECT COALESCE(SUM(amount), 0) AS claim_adjustment
       FROM distribution_claim_settlements
      WHERE status IN ('posted', 'applied')
        AND settlement_date >= ? AND settlement_date < ?`, [from, toP]).catch(() => [[{ claim_adjustment: 0 }]]);
  return [{
    group_key: NOT_SET, group_label: NOT_SET,
    documents: Number(hdr.documents), gross: r2(itemsAgg.gross),
    item_discount: r2(itemsAgg.item_discount), bill_discount: r2(hdr.bill_discount),
    discount: r2(n(itemsAgg.item_discount) + n(hdr.bill_discount)),
    tax: r2(hdr.tax), total_incl_tax: r2(hdr.total_incl_tax),
    quantity: n(itemsAgg.quantity), returns: r2(ret.returns),
    claim_adjustment: r2(claimAgg.claim_adjustment),
  }];
}

const EFFECTIVE_COST = `CASE WHEN COALESCE(p.avg_price, 0) > 0 THEN p.avg_price
  WHEN COALESCE(p.unit_purchase_price, 0) > 0 THEN p.unit_purchase_price
  WHEN COALESCE(p.pack_size, 0) > 0 THEN p.pack_purchase_price / p.pack_size ELSE 0 END`;

async function stockGroupRows(conn, { groupBy }) {
  const dim = itemDim(groupBy);
  if (!dim) {
    const [[agg]] = await conn.query(
      `SELECT COUNT(*) AS documents, COALESCE(SUM(p.quantity), 0) AS quantity,
              COALESCE(SUM(p.quantity * (${EFFECTIVE_COST})), 0) AS stock_value,
              COALESCE(SUM(p.quantity * COALESCE(p.unit_sale_price, 0)), 0) AS sale_value
         FROM products p WHERE COALESCE(p.quantity, 0) > 0`);
    return [{
      group_key: NOT_SET, group_label: NOT_SET, documents: Number(agg.documents),
      quantity: n(agg.quantity), stock_value: r2(agg.stock_value),
      sale_value: r2(agg.sale_value), claims_waiting: 0,
    }];
  }
  const [rows] = await conn.query(
    `SELECT ${dim.key} AS group_key, ${dim.label} AS group_label,
            COUNT(DISTINCT p.id) AS documents,
            COALESCE(SUM(p.quantity), 0) AS quantity,
            COALESCE(SUM(p.quantity * (${EFFECTIVE_COST})), 0) AS stock_value,
            COALESCE(SUM(p.quantity * COALESCE(p.unit_sale_price, 0)), 0) AS sale_value
       FROM products p ${dim.join}
      WHERE COALESCE(p.quantity, 0) > 0
      GROUP BY group_key, group_label`);
  const merged = mergeGroupRows([rows]);
  if (groupBy === 'company') {
    const [claims] = await conn.query(
      `SELECT co.name AS group_key,
              COALESCE(SUM(GREATEST(c.expected_amount - c.settled_amount, 0)), 0) AS claims_waiting
         FROM distribution_claims c
         JOIN distribution_companies co ON co.id = c.company_id
        WHERE c.status IN ('sent', 'approved')
        GROUP BY co.name`).catch(() => [[]]);
    const byKey = new Map(claims.map((c) => [String(c.group_key), r2(c.claims_waiting)]));
    for (const g of merged) g.claims_waiting = byKey.get(String(g.group_key)) || 0;
  } else {
    for (const g of merged) g.claims_waiting = 0;
  }
  return merged;
}

async function agingGroupRows(conn, { to, groupBy }) {
  const aging = await agingService.buildOutstandingAging({ asOf: to, agingBy: 'due_date' });
  const [customers] = await conn.query(
    `SELECT c.id, c.name, c.distribution_customer_type,
            t.name AS town_name, z.name AS zone_name, b.name AS block_name,
            s.name AS salesman_name
       FROM customers c
       LEFT JOIN distribution_towns t ON t.id = c.town_id
       LEFT JOIN distribution_zones z ON z.id = t.zone_id
       LEFT JOIN distribution_blocks b ON b.id = t.block_id
       LEFT JOIN distribution_salesmen s ON s.id = c.distribution_salesman_id`);
  const custById = new Map(customers.map((c) => [Number(c.id), c]));
  const parts = aging.customers.map((p) => {
    const c = custById.get(Number(p.party_id)) || {};
    let key = NOT_SET; let label = NOT_SET;
    if (groupBy === 'customer') { key = String(p.party_id); label = p.party_name; }
    else if (groupBy === 'town') { key = c.town_name || NOT_SET; label = key; }
    else if (groupBy === 'zone') { key = c.zone_name || NOT_SET; label = key; }
    else if (groupBy === 'block') { key = c.block_name || NOT_SET; label = key; }
    else if (groupBy === 'salesman') { key = c.salesman_name || NOT_SET; label = key; }
    else if (groupBy === 'customer_type') { key = c.distribution_customer_type || NOT_SET; label = key; }
    return {
      group_key: key, group_label: label, documents: p.open_entry_count,
      current: p.current, days_1_30: p.days_1_30, days_31_60: p.days_31_60,
      days_61_90: p.days_61_90, over_90: p.over_90,
      overdue: p.total_overdue, total_due: p.total,
    };
  });
  return mergeGroupRows([parts]);
}

const PRIMARY_METRIC = {
  sales: 'net_sale', profit: 'profit', purchase: 'net_purchase',
  stock: 'stock_value', aging: 'total_due',
};

async function groupReport(conn, {
  reportType = 'sales', groupBy = 'town', from = null, to = null,
  compare = null, search = '',
} = {}) {
  if (!REPORT_TYPES.includes(reportType)) vfail('report_type', 'Report must be Sales, Purchase, Stock, Profit or Aging.');
  if (!GROUP_BYS.includes(groupBy)) vfail('group_by', 'Group by must be Customer, Company, Salesman, Town, Zone, Block, Customer Type, Product or Group.');
  const settings = await loadModule2Settings(conn);
  const toDate = cleanDate(to) || todayStr();
  const fromDate = cleanDate(from, null) || `${toDate.slice(0, 8)}01`;
  if (fromDate > toDate) vfail('from', 'The from date must be on or before the to date.');
  const compareMode = COMPARE_MODES.includes(compare) ? compare : settings.report_compare_default;

  const build = async (f, t) => {
    let rows;
    if (reportType === 'sales') rows = await salesGroupRows(conn, { from: f, to: t, groupBy, withProfit: false });
    else if (reportType === 'profit') rows = await salesGroupRows(conn, { from: f, to: t, groupBy, withProfit: true });
    else if (reportType === 'purchase') rows = await purchaseGroupRows(conn, { from: f, to: t, groupBy });
    else if (reportType === 'stock') rows = await stockGroupRows(conn, { groupBy });
    else rows = await agingGroupRows(conn, { to: t, groupBy });
    for (const g of rows) {
      g.documents = Number(g.documents || 0);
      if (reportType === 'sales' || reportType === 'profit') {
        g.gross = r2(g.gross); g.discount = r2(g.discount); g.tax = r2(g.tax);
        g.returns = r2(g.returns);
        g.net_sale = r2(g.gross - g.discount - g.returns);
        g.total_incl_tax = r2(g.total_incl_tax ?? (g.net_sale + g.tax));
        if (reportType === 'profit') {
          g.cogs = r2(g.cogs);
          g.profit = r2(g.net_sale - g.cogs);
          g.profit_margin = g.net_sale > 0 ? r2((g.profit / g.net_sale) * 100) : 0;
          g.partial = n(g.estimated_items) > 0;
        }
      } else if (reportType === 'purchase') {
        g.gross = r2(g.gross); g.discount = r2(g.discount); g.tax = r2(g.tax);
        g.returns = r2(g.returns); g.claim_adjustment = r2(g.claim_adjustment);
        g.net_purchase = r2(g.gross - g.discount - g.returns);
        g.total_incl_tax = r2(g.total_incl_tax ?? (g.net_purchase + g.tax));
      } else if (reportType === 'stock') {
        g.quantity = n(g.quantity); g.stock_value = r2(g.stock_value);
        g.sale_value = r2(g.sale_value); g.claims_waiting = r2(g.claims_waiting);
      } else {
        for (const k of ['current', 'days_1_30', 'days_31_60', 'days_61_90', 'over_90', 'overdue', 'total_due']) {
          g[k] = r2(g[k]);
        }
      }
    }
    return rows;
  };

  const rows = await build(fromDate, toDate);
  const metric = PRIMARY_METRIC[reportType];
  const totalMetric = r2(rows.reduce((s, g) => s + n(g[metric]), 0));
  for (const g of rows) {
    g.share_percent = totalMetric !== 0 ? r2((n(g[metric]) / totalMetric) * 100) : 0;
  }
  const cmpRange = reportType === 'stock' ? null : compareRange(fromDate, toDate, compareMode);
  let compareTotals = null;
  if (cmpRange) {
    const cmpRows = await build(cmpRange.from, cmpRange.to);
    const cmpByKey = new Map(cmpRows.map((g) => [String(g.group_key), g]));
    for (const g of rows) {
      const c = cmpByKey.get(String(g.group_key));
      g.compare_value = c ? r2(c[metric]) : 0;
      g.change_percent = comparePercent(g[metric], g.compare_value);
    }
    // Groups that existed only in the compare period stay visible.
    for (const c of cmpRows) {
      if (!rows.some((g) => String(g.group_key) === String(c.group_key))) {
        rows.push({
          ...c, [metric]: 0, share_percent: 0,
          compare_value: r2(c[metric]),
          change_percent: comparePercent(0, c[metric]),
          compare_only: true,
        });
      }
    }
    compareTotals = {
      from: cmpRange.from, to: cmpRange.to,
      [metric]: r2(cmpRows.reduce((s, g) => s + n(g[metric]), 0)),
    };
  }
  for (const g of rows) {
    g.key = g.group_key; g.label = g.group_label;
    g.invoices = g.documents; g.products = g.documents; g.customers = g.documents;
    if (g.profit_margin !== undefined) g.margin_percent = g.profit_margin;
    g.d1_30 = g.days_1_30; g.d31_60 = g.days_31_60; g.d61_90 = g.days_61_90;
    if (cmpRange) g.change = r2(n(g[metric]) - n(g.compare_value));
  }
  const q = String(search || '').trim().toLowerCase();
  const visible = q
    ? rows.filter((g) => String(g.group_label).toLowerCase().includes(q))
    : rows;
  visible.sort((a, b) => n(b[metric]) - n(a[metric]));
  const sumKeys = ['documents', 'gross', 'discount', 'tax', 'returns', 'net_sale',
    'net_purchase', 'total_incl_tax', 'cogs', 'profit', 'quantity', 'stock_value',
    'sale_value', 'claims_waiting', 'claim_adjustment', 'current', 'days_1_30',
    'days_31_60', 'days_61_90', 'over_90', 'overdue', 'total_due'];
  const totals = {};
  for (const k of sumKeys) {
    totals[k] = r2(rows.reduce((s, g) => s + n(g[k]), 0));
  }
  if (reportType === 'profit') {
    totals.profit_margin = totals.net_sale > 0 ? r2((totals.profit / totals.net_sale) * 100) : 0;
    totals.margin_percent = totals.profit_margin;
    totals.partial = rows.some((g) => g.partial);
  }
  totals.invoices = totals.documents; totals.products = totals.documents;
  totals.customers = totals.documents;
  totals.d1_30 = totals.days_1_30; totals.d31_60 = totals.days_31_60; totals.d61_90 = totals.days_61_90;
  if (compareTotals) {
    totals.compare_value = compareTotals[metric];
    totals.change = r2(n(totals[metric]) - n(compareTotals[metric]));
    totals.change_percent = comparePercent(totals[metric], compareTotals[metric]);
  }
  return {
    report_type: reportType, group_by: groupBy,
    from: fromDate, to: toDate,
    compare_mode: cmpRange ? compareMode : 'none',
    compare: compareTotals,
    compare_range: cmpRange,
    partial: rows.some((g) => g.partial),
    primary_metric: metric,
    definition: REPORT_DEFINITIONS[reportType],
    dimension_note: DIMENSION_NOTE,
    rows: visible, totals,
  };
}

// Drill-down: documents behind one group row.
async function groupReportDrilldown(conn, {
  reportType = 'sales', groupBy = 'town', groupKey = '', from = null, to = null,
} = {}) {
  const toDate = cleanDate(to) || todayStr();
  const fromDate = cleanDate(from, null) || `${toDate.slice(0, 8)}01`;
  const toP = addDays(toDate, 1);
  const key = String(groupKey ?? '');
  if (reportType === 'stock') {
    const dim = itemDim(groupBy);
    const where = dim ? `AND ${dim.key} = ?` : '';
    const params = dim ? [key] : [];
    const [rows] = await conn.query(
      `SELECT p.id, p.name AS product_name, p.quantity,
              p.quantity * (${EFFECTIVE_COST}) AS stock_value,
              br.name AS brand_name, cat.name AS group_name
         FROM products p
         LEFT JOIN brands br ON br.id = p.brand_id
         LEFT JOIN categories cat ON cat.id = p.category_id
         ${dim ? dim.join : ''}
        WHERE COALESCE(p.quantity, 0) > 0 ${where}
        ORDER BY stock_value DESC LIMIT 500`, params);
    return { kind: 'products', rows: rows.map((r) => ({ ...r, name: r.product_name, stock_value: r2(r.stock_value) })) };
  }
  if (reportType === 'aging') {
    const sheet = await recoverySheet(conn, { asOf: toDate });
    let rows = sheet.rows;
    if (groupBy === 'customer') rows = rows.filter((r) => String(r.customer_id) === key);
    else if (groupBy === 'town') rows = rows.filter((r) => r.town_name === key);
    else if (groupBy === 'zone') rows = rows.filter((r) => (r.zone_name || NOT_SET) === key);
    else if (groupBy === 'block') rows = rows.filter((r) => (r.block_name || NOT_SET) === key);
    else if (groupBy === 'salesman') rows = rows.filter((r) => r.salesman_name === key);
    else if (groupBy === 'customer_type') rows = rows.filter((r) => r.customer_type === key);
    return { kind: 'customers', rows: rows.map((r) => ({ ...r, id: r.customer_id, name: r.customer_name })) };
  }
  if (reportType === 'purchase') {
    const dim = itemDim(groupBy);
    if (dim) {
      const [rows] = await conn.query(
        `SELECT DISTINCT pi.id, pi.posted_number, pi.invoice_number,
                pi.posted_date AS date, pi.total_amount AS total,
                pi.total_paid, s.name AS party_name
           FROM purchase_invoices pi
           JOIN purchase_invoice_items pii ON pii.purchase_invoice_id = pi.id
           JOIN products p ON p.id = pii.product_id ${dim.join}
           LEFT JOIN suppliers s ON s.id = pi.supplier_id
          WHERE pi.posted_date >= ? AND pi.posted_date < ?
            AND (pi.status IS NULL OR pi.status != 'reversed')
            AND ${dim.key} = ?
          ORDER BY pi.posted_date DESC, pi.id DESC LIMIT 500`,
        [fromDate, toP, key]);
      return { kind: 'invoices', rows: rows.map((r) => ({ ...r, invoice_number: r.posted_number, date: dateOnly(r.date), amount: r2(r.total), due: r2(n(r.total) - n(r.total_paid ?? r.total_receive)), total: r2(r.total) })) };
    }
    const [rows] = await conn.query(
      `SELECT pi.id, pi.posted_number, pi.invoice_number, pi.posted_date AS date,
              pi.total_amount AS total, pi.total_paid, s.name AS party_name
         FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id
        WHERE pi.posted_date >= ? AND pi.posted_date < ?
          AND (pi.status IS NULL OR pi.status != 'reversed')
        ORDER BY pi.posted_date DESC, pi.id DESC LIMIT 500`, [fromDate, toP]);
    return { kind: 'invoices', rows: rows.map((r) => ({ ...r, invoice_number: r.posted_number, date: dateOnly(r.date), amount: r2(r.total), due: r2(n(r.total) - n(r.total_paid ?? r.total_receive)), total: r2(r.total) })) };
  }
  // sales / profit
  const headerDim = saleHeaderDim(groupBy);
  if (headerDim) {
    const [rows] = await conn.query(
      `SELECT si.id, si.posted_number, si.date, si.total, si.total_receive,
              si.sale_type, c.name AS party_name,
              si.distribution_town_name, si.distribution_salesman_name,
              si.distribution_zone_name, si.distribution_block_name
         FROM sale_invoices si
         LEFT JOIN customers c ON c.id = si.customer_id ${headerDim.join.includes('customers c') ? '' : headerDim.join}
        WHERE si.date >= ? AND si.date < ?
          AND (si.status IS NULL OR si.status != 'reversed')
          AND ${headerDim.key} = ?
        ORDER BY si.date DESC, si.id DESC LIMIT 500`,
      [fromDate, toP, groupBy === 'customer' ? Number(key) || 0 : key]);
    return { kind: 'invoices', rows: rows.map((r) => ({ ...r, invoice_number: r.posted_number, date: dateOnly(r.date), amount: r2(r.total), due: r2(n(r.total) - n(r.total_paid ?? r.total_receive)), total: r2(r.total) })) };
  }
  const dim = itemDim(groupBy);
  const [rows] = await conn.query(
    `SELECT DISTINCT si.id, si.posted_number, si.date, si.total, si.total_receive,
            si.sale_type, c.name AS party_name
       FROM sale_invoices si
       JOIN sale_invoice_items sii ON sii.sale_invoice_id = si.id
       JOIN products p ON p.id = sii.product_id ${dim.join}
       LEFT JOIN customers c ON c.id = si.customer_id
      WHERE si.date >= ? AND si.date < ?
        AND (si.status IS NULL OR si.status != 'reversed')
        AND ${dim.key} = ?
      ORDER BY si.date DESC, si.id DESC LIMIT 500`,
    [fromDate, toP, groupBy === 'product' ? Number(key) || 0 : key]);
  return { kind: 'invoices', rows: rows.map((r) => ({ ...r, invoice_number: r.posted_number, date: dateOnly(r.date), amount: r2(r.total), due: r2(n(r.total) - n(r.total_paid ?? r.total_receive)), total: r2(r.total) })) };
}

function groupReportCsv(report) {
  const cols = report.report_type === 'aging'
    ? ['group_label', 'documents', 'current', 'days_1_30', 'days_31_60', 'days_61_90', 'over_90', 'total_due']
    : report.report_type === 'stock'
      ? ['group_label', 'documents', 'quantity', 'stock_value', 'sale_value', 'claims_waiting']
      : report.report_type === 'purchase'
        ? ['group_label', 'documents', 'gross', 'discount', 'returns', 'net_purchase', 'tax', 'claim_adjustment', 'total_incl_tax']
        : ['group_label', 'documents', 'gross', 'discount', 'returns', 'net_sale', 'tax',
          ...(report.report_type === 'profit' ? ['cogs', 'profit', 'profit_margin'] : []), 'total_incl_tax'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [cols.join(',')];
  for (const r of report.rows) lines.push(cols.map((c) => esc(r[c] ?? '')).join(','));
  lines.push(cols.map((c) => esc(c === 'group_label' ? 'TOTAL' : (report.totals[c] ?? ''))).join(','));
  return lines.join('\n');
}

module.exports = {
  DEFAULT_CLAIM_TYPES, SETTLEMENT_TYPES, MODULE2_SETTINGS_COLUMNS,
  MODULE2_PERMISSIONS, MANAGER_PERMISSIONS,
  REPORT_TYPES, GROUP_BYS, COMPARE_MODES, DEFAULT_SAVED_REPORTS,
  REPORT_DEFINITIONS, DIMENSION_NOTE,
  parseClaimTypes, module2Settings, loadModule2Settings,
  ensureModule2Schema, _tableDdl: tableDdl, withTx, requireDistributionMode,
  claimAgeDays, serializeClaim, claimRow, claimDetail, createClaim,
  updateClaim, transitionClaim, settleClaim, applyHeldSettlement,
  cancelSettlement, expiryClaimCandidates, generateExpiryClaims,
  claimsSummary, recordClaimEvent,
  recoverySheet, customerOpenBills, fifoAllocationPlan, collectPayment,
  recoveryDaywise, recoveryPrintHtml,
  dayBook, cashBook, closeDay,
  deadStock, deadStockAction, dashboardWidgets,
  compareRange, comparePercent, groupReport, groupReportDrilldown,
  groupReportCsv, normalizeClaimItems,
};

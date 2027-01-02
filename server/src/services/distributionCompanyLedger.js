// Company Ledger + Purchase-to-Principal (Missing-features Module 1,
// 2027-01-01 proposal row 1). Supplier != principal: a purchase is
// bought from a supplier but belongs to one or more companies
// (principals); claims are owed BY the company; opening COMPANYS
// balances arrive parked for review and post only on approval.
//
// MONEY RULES (core, test-pinned):
// - Signed balance: POSITIVE = Payable (shop owes company),
//   NEGATIVE = Receivable (company owes shop). Plain words always
//   travel with the number (balance_direction) so no screen has to
//   guess. Debit column = payable side, Credit column = receivable
//   side (proposal wording: purchase allocation is a debit payable,
//   an approved claim is a credit receivable). Opening import DR
//   therefore means Payable and CR means Receivable; the API also
//   accepts direction: 'payable' | 'receivable' in plain words.
// - DERIVED read model, no double posting: the ledger is computed
//   from (a) purchase principal allocations, (b) approved claims
//   (-approved_amount) and their live settlements (+amount), and
//   (c) manual entries (opening / payment / receipt / adjustment /
//   reversal) stored in distribution_company_ledger_entries.
//   Claim approval/settlement/cancel in Module 2 therefore reflect
//   here exactly once with NO hook and NO second posting: a credit
//   note settlement still posts its supplier payment in Module 2,
//   and here it only closes the claim receivable. A held
//   adjust-next-purchase settlement counts once (held -> applied is
//   the same row), a cancelled settlement counts zero times.
// - Manual payment/receipt entries are ledger documents. Cash/bank
//   money moves ONLY when post_to_account is explicitly true (then
//   the account transaction is linked and reversal reverses it);
//   by default nothing touches the drawer, so recording the same
//   money as a supplier payment can never double-move cash.
// - Posted manual entries are never edited or deleted; correction
//   is a reversal entry (reason required) + a fresh entry.
// - Allocations: sum per purchase invoice <= invoice net total
//   (total_amount), exact to the paisa (amounts with >2 decimals
//   are refused, never silently rounded). One row per
//   (invoice, company); edit/delete are audited. Allocations of a
//   reversed purchase invoice drop out of the ledger by derivation.
// - Opening import is PARKED: preview writes nothing, import
//   creates a review batch only. Approve (item or batch) posts the
//   opening entry exactly once (unique source key + status check
//   in one transaction); the company is matched at preview and
//   created only on approve. Reject posts nothing. Every decision
//   carries user/time/reason in the audit table.
// - Require-company setting (distribution_purchase_company_mode,
//   Off/Warn/Enforce, default Warn): Enforce blocks a purchase
//   whose company allocations do not cover the full net total,
//   but ONLY in a distribution business mode with the add-on
//   entitled. Retail is never blocked and never warned.
'use strict';

const { pool } = require('../db');
const { todayStr, isCalendarDate } = require('../helpers');
const dist = require('./distribution');
const m2 = require('./distributionModule2');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
function fail(status, message, errors) {
  const e = new Error(message);
  e.status = status;
  e.body = { message, ...(errors ? { errors } : {}) };
  throw e;
}
const vfail = (field, message) => fail(422, message, { [field]: [message] });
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
function daysBetween(a, b) {
  return Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

// Exact paisa: returns integer paisa or null when the value is not a
// finite amount with at most 2 decimals.
function toPaisa(v) {
  if (v === undefined || v === null || v === '') return null;
  const x = Number(v);
  if (!Number.isFinite(x)) return null;
  const p = Math.round(x * 100);
  if (Math.abs(x * 100 - p) > 1e-6) return null;
  return p;
}
const fromPaisa = (p) => Math.round(p) / 100;
function moneyField(field, v, { allowZero = false } = {}) {
  const p = toPaisa(v);
  if (p === null) vfail(field, 'Amount must be a number with at most 2 decimals (exact paisa).');
  if (allowZero ? p < 0 : p <= 0) {
    vfail(field, allowZero ? 'Amount cannot be negative.' : 'Amount must be greater than zero.');
  }
  return fromPaisa(p);
}

const REQUIRE_COMPANY_MODES = ['off', 'warn', 'enforce'];
const ENTRY_TYPES = ['opening', 'payment', 'receipt', 'adjustment', 'reversal'];
const MANUAL_ENTRY_TYPES = ['payment', 'receipt', 'adjustment'];
const ENTRY_METHODS = ['cash', 'bank', 'adjust'];
const COMPANY_LEDGER_PERMISSIONS = [
  // Umbrella permission (page guard / menu); granular perms below it.
  'distribution.company_ledger',
  'distribution.company_ledger.view',
  'distribution.company_ledger.manage',
  'distribution.company_ledger.approve-opening',
];
const COMPANY_LEDGER_SETTINGS_COLUMNS = [
  ['distribution_purchase_company_mode', "VARCHAR(16) NOT NULL DEFAULT 'warn'"],
];

function normalizeRequireCompanyMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return REQUIRE_COMPANY_MODES.includes(v) ? v : 'warn';
}
function companyLedgerSettings(row = {}) {
  return {
    require_company_mode: normalizeRequireCompanyMode(row.distribution_purchase_company_mode),
  };
}
async function loadCompanyLedgerSettings(conn = pool) {
  await ensureCompanyLedgerSchema().catch(() => {});
  let row = {};
  try {
    const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    row = rows[0] || {};
  } catch (_) { row = {}; }
  return companyLedgerSettings(row);
}

// Direction words -> sign. DR = payable side, CR = receivable side
// (see header). Plain words win when both are sent.
function normalizeDirection(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (['payable', 'dr', 'debit', 'we_owe', 'owe_company'].includes(v)) return 'payable';
  if (['receivable', 'cr', 'credit', 'they_owe', 'company_owes'].includes(v)) return 'receivable';
  return null;
}
const signedFor = (direction, amount) => (direction === 'payable' ? r2(amount) : r2(-amount));
function balanceWords(signed) {
  const s = r2(signed);
  return {
    net_balance: s,
    balance_direction: s > 0 ? 'payable' : s < 0 ? 'receivable' : 'settled',
    payable_amount: s > 0 ? s : 0,
    receivable_amount: s < 0 ? r2(-s) : 0,
  };
}
const normalizeName = (v) => String(v || '').trim().toLowerCase()
  .replace(/[.,'"]/g, '').replace(/\s+/g, ' ');

// ---- Schema (runtime ensure; migrator + schema files are the record) ----
function tableDdl() {
  if (isSqlite) {
    return [
      `CREATE TABLE IF NOT EXISTS distribution_company_ledger_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        company_id INTEGER NOT NULL,
        entry_type VARCHAR(20) NOT NULL,
        entry_date TEXT NOT NULL,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        signed_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        method VARCHAR(20) NULL,
        account_id INTEGER NULL, account_transaction_id INTEGER NULL,
        supplier_id INTEGER NULL,
        reference VARCHAR(255) NULL, note TEXT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'posted',
        source_type VARCHAR(40) NULL, source_id INTEGER NULL,
        reverses_entry_id INTEGER NULL, reversed_by_entry_id INTEGER NULL,
        reversal_reason TEXT NULL,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_co_ledger_company_fk FOREIGN KEY (company_id)
          REFERENCES distribution_companies (id) ON DELETE RESTRICT,
        CONSTRAINT dist_co_ledger_source_unique UNIQUE (source_type, source_id),
        CONSTRAINT dist_co_ledger_reverses_unique UNIQUE (reverses_entry_id))`,
      `CREATE TABLE IF NOT EXISTS distribution_purchase_company_allocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        purchase_invoice_id INTEGER NOT NULL,
        company_id INTEGER NOT NULL,
        supplier_id INTEGER NULL,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        allocation_date TEXT NOT NULL, due_date TEXT NULL,
        reference VARCHAR(255) NULL, note TEXT NULL,
        created_by INTEGER NULL, updated_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_pca_invoice_fk FOREIGN KEY (purchase_invoice_id)
          REFERENCES purchase_invoices (id) ON DELETE CASCADE,
        CONSTRAINT dist_pca_company_fk FOREIGN KEY (company_id)
          REFERENCES distribution_companies (id) ON DELETE RESTRICT,
        CONSTRAINT dist_pca_unique UNIQUE (purchase_invoice_id, company_id))`,
      `CREATE TABLE IF NOT EXISTS distribution_company_opening_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        source VARCHAR(40) NOT NULL DEFAULT 'manual',
        status VARCHAR(20) NOT NULL DEFAULT 'parked',
        reference VARCHAR(255) NULL, note TEXT NULL,
        idempotency_key VARCHAR(128) NULL,
        total_payable NUMERIC(15,2) NOT NULL DEFAULT 0,
        total_receivable NUMERIC(15,2) NOT NULL DEFAULT 0,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_co_open_batch_idem_unique UNIQUE (idempotency_key))`,
      `CREATE TABLE IF NOT EXISTS distribution_company_opening_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        batch_id INTEGER NOT NULL,
        company_name VARCHAR(255) NOT NULL, company_code VARCHAR(50) NULL,
        matched_company_id INTEGER NULL, match_status VARCHAR(20) NOT NULL DEFAULT 'new',
        supplier_id INTEGER NULL,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        direction VARCHAR(20) NOT NULL DEFAULT 'payable',
        signed_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        entry_date TEXT NOT NULL,
        reference VARCHAR(255) NULL, note TEXT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'parked',
        approved_company_id INTEGER NULL, ledger_entry_id INTEGER NULL,
        decided_by INTEGER NULL, decided_at TEXT NULL, decision_reason TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_co_open_item_batch_fk FOREIGN KEY (batch_id)
          REFERENCES distribution_company_opening_batches (id) ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS distribution_company_ledger_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        company_id INTEGER NULL,
        entity_type VARCHAR(40) NOT NULL, entity_id INTEGER NULL,
        action VARCHAR(40) NOT NULL,
        amount NUMERIC(15,2) NULL, signed_amount NUMERIC(15,2) NULL,
        reason TEXT NULL, before_json TEXT NULL, after_json TEXT NULL,
        user_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP)`,
      'CREATE INDEX IF NOT EXISTS idx_dist_co_ledger_company_date ON distribution_company_ledger_entries (company_id, entry_date)',
      'CREATE INDEX IF NOT EXISTS idx_dist_pca_company ON distribution_purchase_company_allocations (company_id, due_date)',
      'CREATE INDEX IF NOT EXISTS idx_dist_pca_invoice ON distribution_purchase_company_allocations (purchase_invoice_id)',
      'CREATE INDEX IF NOT EXISTS idx_dist_co_open_items_batch ON distribution_company_opening_items (batch_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_dist_co_open_items_company ON distribution_company_opening_items (matched_company_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_dist_co_ledger_audit_company ON distribution_company_ledger_audit (company_id, id)',
    ];
  }
  const t = (name, cols, extra = '') => `CREATE TABLE IF NOT EXISTS ${name} (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, ${cols}
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ${extra}
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
  return [
    t('distribution_company_ledger_entries', `
      company_id BIGINT UNSIGNED NOT NULL,
      entry_type VARCHAR(20) NOT NULL, entry_date DATE NOT NULL,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      signed_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      method VARCHAR(20) NULL,
      account_id BIGINT UNSIGNED NULL, account_transaction_id BIGINT UNSIGNED NULL,
      supplier_id BIGINT UNSIGNED NULL,
      reference VARCHAR(255) NULL, note TEXT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'posted',
      source_type VARCHAR(40) NULL, source_id BIGINT UNSIGNED NULL,
      reverses_entry_id BIGINT UNSIGNED NULL, reversed_by_entry_id BIGINT UNSIGNED NULL,
      reversal_reason TEXT NULL, created_by BIGINT UNSIGNED NULL,`,
    `, UNIQUE KEY dist_co_ledger_source_unique (source_type, source_id),
      UNIQUE KEY dist_co_ledger_reverses_unique (reverses_entry_id),
      KEY idx_dist_co_ledger_company_date (company_id, entry_date),
      CONSTRAINT dist_co_ledger_company_fk FOREIGN KEY (company_id)
        REFERENCES distribution_companies (id) ON DELETE RESTRICT`),
    t('distribution_purchase_company_allocations', `
      purchase_invoice_id BIGINT UNSIGNED NOT NULL,
      company_id BIGINT UNSIGNED NOT NULL, supplier_id BIGINT UNSIGNED NULL,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      allocation_date DATE NOT NULL, due_date DATE NULL,
      reference VARCHAR(255) NULL, note TEXT NULL,
      created_by BIGINT UNSIGNED NULL, updated_by BIGINT UNSIGNED NULL,`,
    `, UNIQUE KEY dist_pca_unique (purchase_invoice_id, company_id),
      KEY idx_dist_pca_company (company_id, due_date),
      KEY idx_dist_pca_invoice (purchase_invoice_id),
      CONSTRAINT dist_pca_invoice_fk FOREIGN KEY (purchase_invoice_id)
        REFERENCES purchase_invoices (id) ON DELETE CASCADE,
      CONSTRAINT dist_pca_company_fk FOREIGN KEY (company_id)
        REFERENCES distribution_companies (id) ON DELETE RESTRICT`),
    t('distribution_company_opening_batches', `
      source VARCHAR(40) NOT NULL DEFAULT 'manual',
      status VARCHAR(20) NOT NULL DEFAULT 'parked',
      reference VARCHAR(255) NULL, note TEXT NULL,
      idempotency_key VARCHAR(128) NULL,
      total_payable DECIMAL(15,2) NOT NULL DEFAULT 0,
      total_receivable DECIMAL(15,2) NOT NULL DEFAULT 0,
      created_by BIGINT UNSIGNED NULL,`,
    `, UNIQUE KEY dist_co_open_batch_idem_unique (idempotency_key)`),
    t('distribution_company_opening_items', `
      batch_id BIGINT UNSIGNED NOT NULL,
      company_name VARCHAR(255) NOT NULL, company_code VARCHAR(50) NULL,
      matched_company_id BIGINT UNSIGNED NULL,
      match_status VARCHAR(20) NOT NULL DEFAULT 'new',
      supplier_id BIGINT UNSIGNED NULL,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      direction VARCHAR(20) NOT NULL DEFAULT 'payable',
      signed_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      entry_date DATE NOT NULL,
      reference VARCHAR(255) NULL, note TEXT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'parked',
      approved_company_id BIGINT UNSIGNED NULL, ledger_entry_id BIGINT UNSIGNED NULL,
      decided_by BIGINT UNSIGNED NULL, decided_at DATETIME NULL,
      decision_reason TEXT NULL,`,
    `, KEY idx_dist_co_open_items_batch (batch_id, status),
      KEY idx_dist_co_open_items_company (matched_company_id, status),
      CONSTRAINT dist_co_open_item_batch_fk FOREIGN KEY (batch_id)
        REFERENCES distribution_company_opening_batches (id) ON DELETE CASCADE`),
    t('distribution_company_ledger_audit', `
      company_id BIGINT UNSIGNED NULL,
      entity_type VARCHAR(40) NOT NULL, entity_id BIGINT UNSIGNED NULL,
      action VARCHAR(40) NOT NULL,
      amount DECIMAL(15,2) NULL, signed_amount DECIMAL(15,2) NULL,
      reason TEXT NULL, before_json TEXT NULL, after_json TEXT NULL,
      user_id BIGINT UNSIGNED NULL,`,
    `, KEY idx_dist_co_ledger_audit_company (company_id, id)`),
  ];
}

let schemaReady = null;
function ensureCompanyLedgerSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await m2.ensureModule2Schema().catch(() => {});
      for (const ddl of tableDdl()) {
        try { await pool.query(ddl); } catch (_) { /* migrator backstop */ }
      }
      try {
        const [existing] = await pool.query('SHOW COLUMNS FROM settings');
        const have = new Set(existing.map((c) => c.Field));
        for (const [col, def] of COMPANY_LEDGER_SETTINGS_COLUMNS) {
          if (!have.has(col)) {
            try { await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${def}`); } catch (_) { /* backstop */ }
          }
        }
      } catch (_) { /* settings absent on bare DB */ }
      for (const name of COMPANY_LEDGER_PERMISSIONS) {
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
              AND p.name IN (${COMPANY_LEDGER_PERMISSIONS.map(() => '?').join(', ')})`,
          COMPANY_LEDGER_PERMISSIONS);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

const withTx = m2.withTx;
// Same gate as claims: add-on entitled + a distribution business mode.
const requireDistributionMode = m2.requireDistributionMode;

async function audit(conn, {
  companyId = null, entityType, entityId = null, action,
  amount = null, signedAmount = null, reason = null,
  before = null, after = null, userId = null,
}) {
  await conn.query(
    `INSERT INTO distribution_company_ledger_audit
       (company_id, entity_type, entity_id, action, amount, signed_amount,
        reason, before_json, after_json, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [companyId, entityType, entityId, action, amount, signedAmount,
      reason ? String(reason).slice(0, 2000) : null,
      before === null ? null : JSON.stringify(before).slice(0, 8000),
      after === null ? null : JSON.stringify(after).slice(0, 8000),
      userId]);
}

async function assertPeriod(conn, dates, user, body, detail) {
  const { assertPeriodWritable } = require('./periodLock');
  await assertPeriodWritable(conn, dates, user, {
    confirmWarn: body?.confirm_period_lock === true
      || body?.period_lock_confirm === true,
    auditDetail: detail,
  });
}

async function companyRow(conn, id, { lock = false } = {}) {
  const [rows] = await conn.query(
    `SELECT co.*, sup.name AS default_supplier_name
       FROM distribution_companies co
       LEFT JOIN suppliers sup ON sup.id = co.default_supplier_id
      WHERE co.id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] || null;
}
async function requireCompany(conn, rawId, field = 'company_id') {
  const id = cleanId(rawId);
  if (!id || Number.isNaN(id)) vfail(field, 'Choose the company.');
  const company = await companyRow(conn, id);
  if (!company) vfail(field, 'The selected company does not exist.');
  return company;
}

// ================= Derived ledger rows =================
const SORT_ORDER = {
  opening: 0, purchase_allocation: 1, claim_approved: 2,
  claim_settlement: 3, payment: 4, receipt: 4, adjustment: 4, reversal: 5,
};
function ledgerRow(base) {
  const signed = r2(base.signed_amount);
  return {
    ...base,
    // amount is SIGNED in ledger rows (+ payable side, - receivable).
    amount: signed,
    signed_amount: signed,
    debit_amount: signed > 0 ? signed : 0,
    credit_amount: signed < 0 ? r2(-signed) : 0,
    direction: signed > 0 ? 'payable' : signed < 0 ? 'receivable' : 'settled',
  };
}

async function derivedRows(conn, { companyId = null, asOf = null } = {}) {
  await ensureCompanyLedgerSchema().catch(() => {});
  const rows = [];
  const coWhere = companyId ? ' AND x.company_id = ?' : '';
  const coParams = companyId ? [companyId] : [];

  const [entries] = await conn.query(
    `SELECT x.*, co.name AS company_name, co.code AS company_code,
            sup.name AS supplier_name, acc.name AS account_name,
            u.name AS created_by_name
       FROM distribution_company_ledger_entries x
       JOIN distribution_companies co ON co.id = x.company_id
       LEFT JOIN suppliers sup ON sup.id = x.supplier_id
       LEFT JOIN accounts acc ON acc.id = x.account_id
       LEFT JOIN users u ON u.id = x.created_by
      WHERE 1 = 1${coWhere}
      ORDER BY x.entry_date, x.id`, coParams).catch(() => [[]]);
  for (const e of entries) {
    rows.push(ledgerRow({
      row_key: `entry:${e.id}`, source_type: 'ledger_entry', source_id: Number(e.id),
      ledger_entry_id: Number(e.id),
      company_id: Number(e.company_id), company_name: e.company_name,
      company_code: e.company_code || null,
      date: dateOnly(e.entry_date), entry_type: e.entry_type,
      description: {
        opening: 'Opening balance', payment: 'Payment to company',
        receipt: 'Receipt from company', adjustment: 'Adjustment',
        reversal: 'Reversal',
      }[e.entry_type] || e.entry_type,
      reference: e.reference || null, note: e.note || null,
      signed_amount: e.signed_amount, method: e.method || null,
      account_id: e.account_id ? Number(e.account_id) : null,
      account_name: e.account_name || null,
      cash_posted: !!e.account_transaction_id,
      supplier_id: e.supplier_id ? Number(e.supplier_id) : null,
      supplier_name: e.supplier_name || null,
      purchase_invoice_id: null, claim_id: null, settlement_id: null,
      allocation_id: null, due_date: null,
      status: e.status,
      reverses_entry_id: e.reverses_entry_id ? Number(e.reverses_entry_id) : null,
      reversed_by_entry_id: e.reversed_by_entry_id ? Number(e.reversed_by_entry_id) : null,
      created_by: e.created_by ? Number(e.created_by) : null,
      created_by_name: e.created_by_name || null,
      created_at: e.created_at || null,
    }));
  }

  const [allocs] = await conn.query(
    `SELECT x.*, co.name AS company_name, co.code AS company_code,
            sup.name AS supplier_name,
            pi.posted_number, pi.invoice_number, pi.posted_date AS invoice_date,
            pi.due_date AS invoice_due_date, pi.total_amount AS invoice_total,
            pi.total_paid AS invoice_paid, pi.status AS invoice_status,
            u.name AS created_by_name
       FROM distribution_purchase_company_allocations x
       JOIN distribution_companies co ON co.id = x.company_id
       JOIN purchase_invoices pi ON pi.id = x.purchase_invoice_id
       LEFT JOIN suppliers sup ON sup.id = x.supplier_id
       LEFT JOIN users u ON u.id = x.created_by
      WHERE (pi.status IS NULL OR pi.status != 'reversed')${coWhere}
      ORDER BY x.allocation_date, x.id`, coParams).catch(() => [[]]);
  for (const a of allocs) {
    rows.push(ledgerRow({
      row_key: `allocation:${a.id}`, source_type: 'purchase_allocation',
      source_id: Number(a.id), allocation_id: Number(a.id), ledger_entry_id: null,
      company_id: Number(a.company_id), company_name: a.company_name,
      company_code: a.company_code || null,
      date: dateOnly(a.allocation_date), entry_type: 'purchase_allocation',
      description: `Purchase ${a.posted_number || `#${a.purchase_invoice_id}`}`
        + (a.invoice_number ? ` (supplier bill ${a.invoice_number})` : ''),
      reference: a.reference || a.posted_number || null, note: a.note || null,
      signed_amount: a.amount, method: null,
      account_id: null, account_name: null, cash_posted: false,
      supplier_id: a.supplier_id ? Number(a.supplier_id) : null,
      supplier_name: a.supplier_name || null,
      purchase_invoice_id: Number(a.purchase_invoice_id),
      purchase_posted_number: a.posted_number || null,
      purchase_invoice_number: a.invoice_number || null,
      invoice_date: dateOnly(a.invoice_date),
      invoice_total: r2(a.invoice_total), invoice_paid: r2(a.invoice_paid),
      claim_id: null, settlement_id: null,
      due_date: dateOnly(a.due_date) || dateOnly(a.invoice_due_date),
      status: 'posted',
      created_by: a.created_by ? Number(a.created_by) : null,
      created_by_name: a.created_by_name || null,
      created_at: a.created_at || null,
    }));
  }

  // Approved claims: company owes the shop. Derived from the claim
  // row itself, so approval changes/rejection reflect exactly once.
  const [claims] = await conn.query(
    `SELECT x.*, co.name AS company_name, co.code AS company_code,
            sup.name AS supplier_name
       FROM distribution_claims x
       JOIN distribution_companies co ON co.id = x.company_id
       LEFT JOIN suppliers sup ON sup.id = x.supplier_id
      WHERE x.status IN ('approved', 'settled') AND x.approved_amount > 0${coWhere}
      ORDER BY COALESCE(x.approved_date, x.claim_date), x.id`, coParams).catch(() => [[]]);
  for (const c of claims) {
    rows.push(ledgerRow({
      row_key: `claim:${c.id}`, source_type: 'claim_approved', source_id: Number(c.id),
      claim_id: Number(c.id), settlement_id: null, allocation_id: null,
      ledger_entry_id: null,
      company_id: Number(c.company_id), company_name: c.company_name,
      company_code: c.company_code || null,
      date: dateOnly(c.approved_date) || dateOnly(c.claim_date),
      entry_type: 'claim_approved',
      description: `Claim ${c.claim_number} approved (${c.claim_type})`,
      reference: c.company_reference || c.claim_number, note: c.notes || null,
      signed_amount: r2(-n(c.approved_amount)), method: null,
      account_id: null, account_name: null, cash_posted: false,
      supplier_id: c.supplier_id ? Number(c.supplier_id) : null,
      supplier_name: c.supplier_name || null,
      purchase_invoice_id: c.purchase_invoice_id ? Number(c.purchase_invoice_id) : null,
      claim_number: c.claim_number, claim_status: c.status,
      due_date: null, status: c.status,
      created_by: c.approved_by ? Number(c.approved_by) : null,
      created_by_name: null, created_at: c.created_at || null,
    }));
  }

  // Live settlements close the receivable exactly once, whatever the
  // settlement type (credit note / cash / bank / held / applied).
  const [settlements] = await conn.query(
    `SELECT x.*, c.company_id, c.claim_number, c.claim_type,
            co.name AS company_name, co.code AS company_code,
            sup.name AS supplier_name, u.name AS created_by_name
       FROM distribution_claim_settlements x
       JOIN distribution_claims c ON c.id = x.claim_id
       JOIN distribution_companies co ON co.id = c.company_id
       LEFT JOIN suppliers sup ON sup.id = x.supplier_id
       LEFT JOIN users u ON u.id = x.created_by
      WHERE x.status IN ('posted', 'held', 'applied')
        ${companyId ? ' AND c.company_id = ?' : ''}
      ORDER BY x.settlement_date, x.id`, coParams).catch(() => [[]]);
  for (const s of settlements) {
    rows.push(ledgerRow({
      row_key: `settlement:${s.id}`, source_type: 'claim_settlement',
      source_id: Number(s.id), settlement_id: Number(s.id),
      claim_id: Number(s.claim_id), allocation_id: null, ledger_entry_id: null,
      company_id: Number(s.company_id), company_name: s.company_name,
      company_code: s.company_code || null,
      date: dateOnly(s.settlement_date), entry_type: 'claim_settlement',
      description: `Claim ${s.claim_number} settled (${String(s.settlement_type).replace(/_/g, ' ')})`
        + (s.status === 'held' ? ' — held for next purchase' : ''),
      reference: s.reference || s.claim_number, note: s.notes || null,
      signed_amount: s.amount, method: s.settlement_type,
      account_id: s.account_id ? Number(s.account_id) : null,
      account_name: null, cash_posted: !!s.account_transaction_id,
      supplier_id: s.supplier_id ? Number(s.supplier_id) : null,
      supplier_name: s.supplier_name || null,
      purchase_invoice_id: s.purchase_invoice_id ? Number(s.purchase_invoice_id) : null,
      claim_number: s.claim_number, due_date: null, status: s.status,
      created_by: s.created_by ? Number(s.created_by) : null,
      created_by_name: s.created_by_name || null,
      created_at: s.created_at || null,
    }));
  }

  const filtered = asOf ? rows.filter((r) => r.date && r.date <= asOf) : rows;
  filtered.sort((a, b) => String(a.date).localeCompare(String(b.date))
    || (SORT_ORDER[a.entry_type] ?? 4) - (SORT_ORDER[b.entry_type] ?? 4)
    || a.source_id - b.source_id
    || a.row_key.localeCompare(b.row_key));
  return filtered;
}

function sumPaisa(rows, pred = () => true) {
  let p = 0;
  for (const r of rows) if (pred(r)) p += Math.round(r.signed_amount * 100);
  return fromPaisa(p);
}

async function unallocatedPurchases(conn, { from = null, to = null, supplierId = null, q = '', limit = 500 } = {}) {
  await ensureCompanyLedgerSchema().catch(() => {});
  const where = ["(pi.status IS NULL OR pi.status != 'reversed')"];
  const params = [];
  if (from) { where.push('pi.posted_date >= ?'); params.push(from); }
  if (to) { where.push('pi.posted_date <= ?'); params.push(to); }
  if (supplierId) { where.push('pi.supplier_id = ?'); params.push(supplierId); }
  if (q) {
    where.push('(pi.posted_number LIKE ? OR pi.invoice_number LIKE ? OR sup.name LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const [rows] = await conn.query(
    `SELECT pi.id, pi.posted_number, pi.invoice_number, pi.posted_date, pi.due_date,
            pi.supplier_id, sup.name AS supplier_name, pi.invoice_type,
            pi.total_amount, pi.total_paid,
            COALESCE(SUM(a.amount), 0) AS allocated_amount,
            COUNT(a.id) AS allocation_count
       FROM purchase_invoices pi
       LEFT JOIN suppliers sup ON sup.id = pi.supplier_id
       LEFT JOIN distribution_purchase_company_allocations a
         ON a.purchase_invoice_id = pi.id
      WHERE ${where.join(' AND ')}
      GROUP BY pi.id, pi.posted_number, pi.invoice_number, pi.posted_date,
               pi.due_date, pi.supplier_id, sup.name, pi.invoice_type,
               pi.total_amount, pi.total_paid
      ORDER BY pi.posted_date, pi.id`, params).catch(() => [[]]);
  const out = [];
  for (const r of rows) {
    const total = r2(r.total_amount);
    const allocated = r2(r.allocated_amount);
    const unallocated = r2(total - allocated);
    if (unallocated <= 0.004) continue;
    out.push({
      id: Number(r.id),
      purchase_invoice_id: Number(r.id),
      posted_number: r.posted_number || null,
      invoice_number: r.invoice_number || null,
      posted_date: dateOnly(r.posted_date), due_date: dateOnly(r.due_date),
      supplier_id: r.supplier_id ? Number(r.supplier_id) : null,
      supplier_name: r.supplier_name || null,
      invoice_type: r.invoice_type || null,
      invoice_total: total, total_amount: total, invoice_paid: r2(r.total_paid),
      allocated_amount: allocated, unallocated_amount: unallocated,
      allocation_count: Number(r.allocation_count || 0),
      fully_allocated: false,
    });
  }
  return {
    purchases: out.slice(0, Math.max(1, Math.min(2000, limit))),
    count: out.length,
    total_unallocated: r2(out.reduce((s, x) => s + x.unallocated_amount, 0)),
    total_invoice_amount: r2(out.reduce((s, x) => s + x.invoice_total, 0)),
  };
}

async function parkedOpening(conn) {
  const [rows] = await conn.query(
    `SELECT matched_company_id, COUNT(*) AS item_count,
            COALESCE(SUM(signed_amount), 0) AS signed_amount,
            COALESCE(SUM(CASE WHEN signed_amount > 0 THEN signed_amount ELSE 0 END), 0) AS payable,
            COALESCE(SUM(CASE WHEN signed_amount < 0 THEN -signed_amount ELSE 0 END), 0) AS receivable
       FROM distribution_company_opening_items
      WHERE status = 'parked'
      GROUP BY matched_company_id`).catch(() => [[]]);
  return rows;
}

async function companiesSummary(conn, { asOf = null } = {}) {
  await ensureCompanyLedgerSchema().catch(() => {});
  const [companies] = await conn.query(
    `SELECT co.*, sup.name AS default_supplier_name
       FROM distribution_companies co
       LEFT JOIN suppliers sup ON sup.id = co.default_supplier_id
      ORDER BY co.name, co.id`).catch(() => [[]]);
  const rows = await derivedRows(conn, { asOf });
  const parked = await parkedOpening(conn);
  const parkedByCompany = new Map();
  let parkedUnmatched = { count: 0, signed_amount: 0, payable: 0, receivable: 0 };
  for (const p of parked) {
    const v = {
      count: Number(p.item_count), signed_amount: r2(p.signed_amount),
      payable: r2(p.payable), receivable: r2(p.receivable),
    };
    if (p.matched_company_id) parkedByCompany.set(Number(p.matched_company_id), v);
    else parkedUnmatched = v;
  }
  const byCompany = new Map(companies.map((c) => [Number(c.id), []]));
  for (const r of rows) {
    if (!byCompany.has(r.company_id)) byCompany.set(r.company_id, []);
    byCompany.get(r.company_id).push(r);
  }
  const summaryRows = companies.map((c) => {
    const list = byCompany.get(Number(c.id)) || [];
    const net = sumPaisa(list);
    const claimApproved = r2(-sumPaisa(list, (r) => r.entry_type === 'claim_approved'));
    const claimSettled = sumPaisa(list, (r) => r.entry_type === 'claim_settlement');
    const park = parkedByCompany.get(Number(c.id))
      || { count: 0, signed_amount: 0, payable: 0, receivable: 0 };
    return {
      company_id: Number(c.id), company_name: c.name, company_code: c.code || null,
      default_supplier_id: c.default_supplier_id ? Number(c.default_supplier_id) : null,
      default_supplier_name: c.default_supplier_name || null,
      opening_signed: sumPaisa(list, (r) => r.entry_type === 'opening'),
      purchase_allocated: sumPaisa(list, (r) => r.entry_type === 'purchase_allocation'),
      claim_approved: claimApproved,
      claim_settled: claimSettled,
      claim_receivable: r2(Math.max(claimApproved - claimSettled, 0)),
      manual_signed: sumPaisa(list, (r) => ['payment', 'receipt', 'adjustment', 'reversal'].includes(r.entry_type)),
      ...balanceWords(net),
      payable: r2(net + Math.max(claimApproved - claimSettled, 0)),
      parked_opening: park.signed_amount,
      parked_opening_count: park.count,
      parked_opening_signed: park.signed_amount,
      parked_opening_payable: park.payable,
      parked_opening_receivable: park.receivable,
      last_entry_date: list.length ? list[list.length - 1].date : null,
      entry_count: list.length,
    };
  });
  const unallocated = await unallocatedPurchases(conn, {});
  const totalsNet = r2(summaryRows.reduce((s, x) => s + x.net_balance, 0));
  return {
    as_of: asOf,
    companies: summaryRows,
    totals: {
      ...balanceWords(totalsNet),
      purchase_allocated: r2(summaryRows.reduce((s, x) => s + x.purchase_allocated, 0)),
      claim_receivable: r2(summaryRows.reduce((s, x) => s + x.claim_receivable, 0)),
      parked_opening_count: summaryRows.reduce((s, x) => s + x.parked_opening_count, 0)
        + parkedUnmatched.count,
      parked_opening_signed: r2(summaryRows.reduce((s, x) => s + x.parked_opening_signed, 0)
        + parkedUnmatched.signed_amount),
      parked_unmatched_count: parkedUnmatched.count,
      parked_unmatched_signed: parkedUnmatched.signed_amount,
      payable: r2(totalsNet + summaryRows.reduce((s, x) => s + x.claim_receivable, 0)),
      parked_opening: r2(summaryRows.reduce((s, x) => s + x.parked_opening_signed, 0)
        + parkedUnmatched.signed_amount),
      unallocated_amount: unallocated.total_unallocated,
      unallocated_purchase_count: unallocated.count,
      unallocated_purchase_amount: unallocated.total_unallocated,
    },
    unallocated_purchases: {
      count: unallocated.count, amount: unallocated.total_unallocated,
    },
    settings: await loadCompanyLedgerSettings(conn),
  };
}

async function companyLedger(conn, companyId, { from = null, to = null } = {}) {
  const company = await requireCompany(conn, companyId);
  const all = await derivedRows(conn, { companyId: Number(company.id) });
  const openingBalance = from ? sumPaisa(all, (r) => r.date < from) : 0;
  const inRange = all.filter((r) => (!from || r.date >= from) && (!to || r.date <= to));
  let running = Math.round(openingBalance * 100);
  const rows = inRange.map((r) => {
    running += Math.round(r.signed_amount * 100);
    return {
      ...r,
      running_balance: fromPaisa(running),
      running_direction: running > 0 ? 'payable' : running < 0 ? 'receivable' : 'settled',
    };
  });
  const closing = rows.length ? rows[rows.length - 1].running_balance
    : (to && from && to < from ? openingBalance : sumPaisa(all, (r) => !to || r.date <= to));
  // When a `to` filter cuts the tail, closing is the balance at `to`,
  // which the running total above already is (rows start at `from`).
  return {
    company: {
      id: Number(company.id), name: company.name, code: company.code || null,
      default_supplier_id: company.default_supplier_id
        ? Number(company.default_supplier_id) : null,
      default_supplier_name: company.default_supplier_name || null,
    },
    from, to,
    opening_balance: openingBalance,
    opening_direction: openingBalance > 0 ? 'payable'
      : openingBalance < 0 ? 'receivable' : 'settled',
    rows,
    entries: rows,
    totals: {
      debit_amount: r2(rows.reduce((s, x) => s + x.debit_amount, 0)),
      credit_amount: r2(rows.reduce((s, x) => s + x.credit_amount, 0)),
      signed_amount: sumPaisa(rows),
    },
    closing_balance: closing,
    ...balanceWords(closing),
    settings: await loadCompanyLedgerSettings(conn),
  };
}

// Aging of purchase allocations by due date. Credits that reduce the
// payable (claim receivable net of settlements, payments, opening
// receivable...) are applied FIFO to the oldest-due allocations, so
// bucket outstanding + other payable = net payable exactly.
function agingBuckets(allocRows, creditPool, asOf) {
  const sorted = [...allocRows].sort((a, b) => String(a.due_date || a.date)
    .localeCompare(String(b.due_date || b.date)) || a.source_id - b.source_id);
  let poolLeft = Math.round(Math.max(creditPool, 0) * 100);
  const buckets = {
    not_due: 0, overdue_1_30: 0, overdue_31_60: 0,
    overdue_61_90: 0, overdue_90_plus: 0, no_due_date: 0,
  };
  const details = [];
  for (const r of sorted) {
    const grossP = Math.round(r.signed_amount * 100);
    const appliedP = Math.min(grossP, poolLeft);
    poolLeft -= appliedP;
    const outstanding = fromPaisa(grossP - appliedP);
    const due = r.due_date || null;
    let bucket;
    let overdueDays = null;
    if (!due) bucket = 'no_due_date';
    else {
      overdueDays = daysBetween(due, asOf);
      if (overdueDays <= 0) bucket = 'not_due';
      else if (overdueDays <= 30) bucket = 'overdue_1_30';
      else if (overdueDays <= 60) bucket = 'overdue_31_60';
      else if (overdueDays <= 90) bucket = 'overdue_61_90';
      else bucket = 'overdue_90_plus';
    }
    buckets[bucket] = r2(buckets[bucket] + outstanding);
    details.push({
      allocation_id: r.allocation_id, purchase_invoice_id: r.purchase_invoice_id,
      posted_number: r.purchase_posted_number || null,
      invoice_number: r.purchase_invoice_number || null,
      supplier_id: r.supplier_id, supplier_name: r.supplier_name,
      allocation_date: r.date, due_date: due, overdue_days: overdueDays,
      bucket, amount: r.amount, credit_applied: fromPaisa(appliedP),
      outstanding_amount: outstanding,
    });
  }
  return { buckets, details };
}

async function companyAging(conn, companyId, { asOf = todayStr() } = {}) {
  const company = await requireCompany(conn, companyId);
  const rows = await derivedRows(conn, { companyId: Number(company.id), asOf });
  const allocs = rows.filter((r) => r.entry_type === 'purchase_allocation');
  const otherSigned = sumPaisa(rows, (r) => r.entry_type !== 'purchase_allocation');
  const net = sumPaisa(rows);
  const { buckets, details } = agingBuckets(allocs, Math.max(-otherSigned, 0), asOf);
  const allocOutstanding = r2(Object.values(buckets).reduce((s, x) => s + x, 0));
  const otherPayable = Math.max(otherSigned, 0);
  return {
    company: { id: Number(company.id), name: company.name, code: company.code || null },
    as_of: asOf, buckets,
    allocation_gross: sumPaisa(allocs),
    allocation_outstanding: allocOutstanding,
    other_payable: r2(otherPayable),
    total_payable: r2(allocOutstanding + otherPayable),
    ...balanceWords(net),
    allocations: details,
  };
}

async function allCompaniesAging(conn, { asOf = todayStr() } = {}) {
  const summary = await companiesSummary(conn, { asOf });
  const out = [];
  for (const c of summary.companies) {
    // eslint-disable-next-line no-await-in-loop
    const aging = await companyAging(conn, c.company_id, { asOf });
    out.push({ ...aging, allocations: undefined });
  }
  const buckets = {
    not_due: 0, overdue_1_30: 0, overdue_31_60: 0,
    overdue_61_90: 0, overdue_90_plus: 0, no_due_date: 0,
  };
  for (const a of out) {
    for (const k of Object.keys(buckets)) buckets[k] = r2(buckets[k] + a.buckets[k]);
  }
  return {
    as_of: asOf, companies: out, buckets,
    total_payable: r2(out.reduce((s, x) => s + x.total_payable, 0)),
  };
}

// ================= Purchase allocations =================
function serializeAllocation(a) {
  return {
    id: Number(a.id),
    purchase_invoice_id: Number(a.purchase_invoice_id),
    company_id: Number(a.company_id),
    company_name: a.company_name || null, company_code: a.company_code || null,
    supplier_id: a.supplier_id ? Number(a.supplier_id) : null,
    supplier_name: a.supplier_name || null,
    amount: r2(a.amount),
    allocation_date: dateOnly(a.allocation_date), due_date: dateOnly(a.due_date),
    reference: a.reference || null, note: a.note || null,
    posted_number: a.posted_number || null,
    invoice_number: a.invoice_number || null,
    invoice_date: dateOnly(a.invoice_date),
    invoice_total: a.invoice_total === undefined ? null : r2(a.invoice_total),
    created_by: a.created_by ? Number(a.created_by) : null,
    updated_by: a.updated_by ? Number(a.updated_by) : null,
    created_at: a.created_at || null, updated_at: a.updated_at || null,
  };
}
const ALLOCATION_SELECT = `
  SELECT a.*, co.name AS company_name, co.code AS company_code,
         sup.name AS supplier_name, pi.posted_number, pi.invoice_number,
         pi.posted_date AS invoice_date, pi.total_amount AS invoice_total
    FROM distribution_purchase_company_allocations a
    JOIN distribution_companies co ON co.id = a.company_id
    JOIN purchase_invoices pi ON pi.id = a.purchase_invoice_id
    LEFT JOIN suppliers sup ON sup.id = a.supplier_id`;
async function allocationRow(conn, id, { lock = false } = {}) {
  const [rows] = await conn.query(
    `${ALLOCATION_SELECT} WHERE a.id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] || null;
}
async function allocationsForInvoice(conn, invoiceId) {
  const [rows] = await conn.query(
    `${ALLOCATION_SELECT} WHERE a.purchase_invoice_id = ? ORDER BY a.id`, [invoiceId])
    .catch(() => [[]]);
  return rows.map(serializeAllocation);
}
async function invoiceAllocationsSummary(conn, invoiceId) {
  const [rows] = await conn.query(
    `SELECT pi.*, sup.name AS supplier_name FROM purchase_invoices pi
       LEFT JOIN suppliers sup ON sup.id = pi.supplier_id
      WHERE pi.id = ? LIMIT 1`, [invoiceId]);
  if (!rows.length) return null;
  const inv = rows[0];
  const allocations = await allocationsForInvoice(conn, invoiceId);
  const allocated = r2(allocations.reduce((s, a) => s + a.amount, 0));
  const total = r2(inv.total_amount);
  return {
    purchase_invoice_id: Number(inv.id),
    posted_number: inv.posted_number || null,
    invoice_number: inv.invoice_number || null,
    posted_date: dateOnly(inv.posted_date), due_date: dateOnly(inv.due_date),
    supplier_id: inv.supplier_id ? Number(inv.supplier_id) : null,
    supplier_name: inv.supplier_name || null,
    invoice_type: inv.invoice_type || null, status: inv.status || null,
    invoice_total: total, invoice_paid: r2(inv.total_paid),
    allocated_amount: allocated,
    unallocated_amount: r2(total - allocated),
    fully_allocated: r2(total - allocated) <= 0.004,
    allocations,
  };
}

// Validate a proposed allocation set against an invoice (existing row
// or a not-yet-inserted purchase described by total/supplier/dates).
async function validateAllocationSet(conn, {
  invoiceTotal, supplierId, allocations, excludeAllocationId = null,
  existingAllocatedPaisa = 0, supplierFollowsInvoice = false,
}) {
  const totalP = toPaisa(invoiceTotal);
  if (totalP === null || totalP < 0) vfail('total_amount', 'Purchase invoice total is invalid.');
  const seen = new Set();
  const cleaned = [];
  let sumP = existingAllocatedPaisa;
  for (const [i, raw] of (allocations || []).entries()) {
    const company = await requireCompany(conn, raw?.company_id, 'company_allocations');
    if (seen.has(Number(company.id))) {
      vfail('company_allocations', `Company ${company.name} is listed twice for this purchase. Combine it into one row.`);
    }
    seen.add(Number(company.id));
    const amount = moneyField('company_allocations', raw?.amount);
    let allocSupplier = raw?.supplier_id === undefined || raw?.supplier_id === null
      || raw?.supplier_id === '' ? supplierId : cleanId(raw.supplier_id);
    if (Number.isNaN(allocSupplier)) vfail('supplier_id', 'The supplier id is invalid.');
    // The allocation supplier is derived from the bill, never an
    // independent choice: the company is the principal; the supplier
    // is who the bill came from. On a purchase save, a stale
    // supplier_id riding along in the payload (e.g. the PO supplier
    // after the operator changed the invoice supplier in the
    // converted draft, Malik) follows the invoice supplier instead
    // of blocking the save. Direct allocation CRUD stays strict.
    if (supplierFollowsInvoice && supplierId) {
      allocSupplier = Number(supplierId);
    } else if (allocSupplier && supplierId
      && Number(allocSupplier) !== Number(supplierId)) {
      vfail('supplier_id', 'Allocation supplier must be the purchase invoice supplier. '
        + 'The company is the principal; the supplier is who the bill came from.');
    }
    const allocationDate = raw?.allocation_date || raw?.date
      ? cleanDate(raw.allocation_date || raw.date, null) : null;
    if ((raw?.allocation_date || raw?.date) && !allocationDate) {
      vfail('allocation_date', `Allocation ${i + 1} date is not a valid date.`);
    }
    const dueDate = raw?.due_date ? cleanDate(raw.due_date, null) : null;
    if (raw?.due_date && !dueDate) vfail('due_date', `Allocation ${i + 1} due date is not a valid date.`);
    sumP += Math.round(amount * 100);
    cleaned.push({
      company_id: Number(company.id), company_name: company.name,
      supplier_id: allocSupplier ? Number(allocSupplier) : null,
      amount, allocation_date: allocationDate, due_date: dueDate,
      reference: cleanStr(raw?.reference), note: cleanStr(raw?.note, 2000),
      supplier_mismatch_warning: company.default_supplier_id && supplierId
        && Number(company.default_supplier_id) !== Number(supplierId)
        ? `${company.name} usually buys through a different supplier.` : null,
    });
  }
  if (sumP > totalP) {
    vfail('company_allocations',
      `Company allocations (${fromPaisa(sumP).toFixed(2)}) are more than the purchase `
      + `invoice net total (${fromPaisa(totalP).toFixed(2)}). Reduce an allocation by `
      + `${fromPaisa(sumP - totalP).toFixed(2)}.`);
  }
  return {
    allocations: cleaned,
    allocated_amount: fromPaisa(sumP),
    unallocated_amount: fromPaisa(totalP - sumP),
    fully_allocated: sumP >= totalP,
  };
}

async function insertAllocations(conn, invoice, cleaned, user, { action = 'allocation_created' } = {}) {
  const created = [];
  for (const a of cleaned) {
    // eslint-disable-next-line no-await-in-loop
    const [ins] = await conn.query(
      `INSERT INTO distribution_purchase_company_allocations
         (purchase_invoice_id, company_id, supplier_id, amount,
          allocation_date, due_date, reference, note, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [invoice.id, a.company_id, a.supplier_id ?? invoice.supplier_id ?? null, a.amount,
        a.allocation_date || dateOnly(invoice.posted_date) || todayStr(),
        a.due_date || dateOnly(invoice.due_date),
        a.reference || invoice.posted_number || null, a.note,
        user?.id || null, user?.id || null]);
    // eslint-disable-next-line no-await-in-loop
    const row = await allocationRow(conn, Number(ins.insertId));
    created.push(serializeAllocation(row));
    // eslint-disable-next-line no-await-in-loop
    await audit(conn, {
      companyId: a.company_id, entityType: 'purchase_allocation',
      entityId: Number(ins.insertId), action, amount: a.amount,
      signedAmount: a.amount, after: serializeAllocation(row), userId: user?.id,
    });
  }
  return created;
}

async function createAllocation(conn, body, user) {
  const invoiceId = cleanId(body.purchase_invoice_id);
  if (!invoiceId || Number.isNaN(invoiceId)) vfail('purchase_invoice_id', 'Choose the purchase invoice.');
  const [invoices] = await conn.query(
    'SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1 FOR UPDATE', [invoiceId]);
  const inv = invoices[0];
  if (!inv) vfail('purchase_invoice_id', 'The selected purchase invoice does not exist.');
  if (inv.status === 'reversed') {
    vfail('purchase_invoice_id', 'A reversed purchase invoice cannot take a company allocation.');
  }
  const existing = await allocationsForInvoice(conn, invoiceId);
  const companyId = cleanId(body.company_id);
  if (existing.some((a) => a.company_id === companyId)) {
    const dup = existing.find((a) => a.company_id === companyId);
    vfail('company_id', `This purchase already has an allocation for that company (#${dup.id}). Edit that row instead.`);
  }
  const existingP = existing.reduce((s, a) => s + Math.round(a.amount * 100), 0);
  const checked = await validateAllocationSet(conn, {
    invoiceTotal: inv.total_amount, supplierId: inv.supplier_id,
    allocations: [body], existingAllocatedPaisa: existingP,
  });
  await assertPeriod(conn,
    [checked.allocations[0].allocation_date || dateOnly(inv.posted_date)],
    user, body, `Company allocation for purchase ${inv.posted_number}`);
  const [created] = await insertAllocations(conn, inv, checked.allocations, user);
  return {
    allocation: created,
    invoice: await invoiceAllocationsSummary(conn, invoiceId),
  };
}

async function updateAllocation(conn, id, body, user) {
  const before = await allocationRow(conn, id, { lock: true });
  if (!before) fail(404, 'Allocation not found');
  const [invoices] = await conn.query(
    'SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1 FOR UPDATE',
    [before.purchase_invoice_id]);
  const inv = invoices[0];
  if (!inv) vfail('purchase_invoice_id', 'The purchase invoice no longer exists.');
  if (inv.status === 'reversed') {
    vfail('purchase_invoice_id', 'A reversed purchase invoice allocation cannot be edited.');
  }
  const merged = {
    company_id: body.company_id ?? before.company_id,
    supplier_id: body.supplier_id ?? before.supplier_id,
    amount: body.amount ?? before.amount,
    allocation_date: body.allocation_date ?? body.date ?? dateOnly(before.allocation_date),
    due_date: body.due_date === undefined ? dateOnly(before.due_date) : body.due_date,
    reference: body.reference === undefined ? before.reference : body.reference,
    note: body.note === undefined ? before.note : body.note,
  };
  const siblings = (await allocationsForInvoice(conn, inv.id))
    .filter((a) => a.id !== Number(id));
  if (siblings.some((a) => a.company_id === Number(merged.company_id))) {
    vfail('company_id', 'This purchase already has an allocation for that company. Edit that row instead.');
  }
  const siblingP = siblings.reduce((s, a) => s + Math.round(a.amount * 100), 0);
  const checked = await validateAllocationSet(conn, {
    invoiceTotal: inv.total_amount, supplierId: inv.supplier_id,
    allocations: [merged], existingAllocatedPaisa: siblingP,
  });
  const a = checked.allocations[0];
  await assertPeriod(conn,
    [dateOnly(before.allocation_date), a.allocation_date || dateOnly(inv.posted_date)],
    user, body, `Company allocation #${id} edited`);
  await conn.query(
    `UPDATE distribution_purchase_company_allocations
        SET company_id = ?, supplier_id = ?, amount = ?, allocation_date = ?,
            due_date = ?, reference = ?, note = ?, updated_by = ?
      WHERE id = ?`,
    [a.company_id, a.supplier_id, a.amount,
      a.allocation_date || dateOnly(inv.posted_date) || todayStr(),
      a.due_date, a.reference, a.note, user?.id || null, id]);
  const after = serializeAllocation(await allocationRow(conn, id));
  await audit(conn, {
    companyId: after.company_id, entityType: 'purchase_allocation', entityId: Number(id),
    action: 'allocation_updated', amount: after.amount, signedAmount: after.amount,
    reason: cleanStr(body.reason, 2000),
    before: serializeAllocation(before), after, userId: user?.id,
  });
  return { allocation: after, invoice: await invoiceAllocationsSummary(conn, inv.id) };
}

async function deleteAllocation(conn, id, body, user) {
  const before = await allocationRow(conn, id, { lock: true });
  if (!before) fail(404, 'Allocation not found');
  await assertPeriod(conn, [dateOnly(before.allocation_date)], user, body,
    `Company allocation #${id} deleted`);
  await conn.query(
    'DELETE FROM distribution_purchase_company_allocations WHERE id = ?', [id]);
  await audit(conn, {
    companyId: Number(before.company_id), entityType: 'purchase_allocation',
    entityId: Number(id), action: 'allocation_deleted',
    amount: r2(before.amount), signedAmount: r2(-n(before.amount)),
    reason: cleanStr(body?.reason, 2000),
    before: serializeAllocation(before), userId: user?.id,
  });
  return {
    deleted: true, allocation: serializeAllocation(before),
    invoice: await invoiceAllocationsSummary(conn, before.purchase_invoice_id),
  };
}

// Replace the whole allocation set of one invoice atomically.
async function replaceInvoiceAllocations(conn, invoiceId, allocations, user, body = {}) {
  const [invoices] = await conn.query(
    'SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1 FOR UPDATE', [invoiceId]);
  const inv = invoices[0];
  if (!inv) fail(404, 'Purchase invoice not found');
  if (inv.status === 'reversed') {
    vfail('purchase_invoice_id', 'A reversed purchase invoice cannot take company allocations.');
  }
  const before = await allocationsForInvoice(conn, invoiceId);
  const checked = await validateAllocationSet(conn, {
    invoiceTotal: inv.total_amount, supplierId: inv.supplier_id, allocations,
  });
  await assertPeriod(conn,
    [dateOnly(inv.posted_date), ...before.map((a) => a.allocation_date)],
    user, body, `Company allocations replaced for purchase ${inv.posted_number}`);
  await conn.query(
    'DELETE FROM distribution_purchase_company_allocations WHERE purchase_invoice_id = ?',
    [invoiceId]);
  const created = await insertAllocations(conn, inv, checked.allocations, user,
    { action: 'allocation_replaced' });
  await audit(conn, {
    entityType: 'purchase_invoice', entityId: Number(invoiceId),
    action: 'allocations_replaced', amount: checked.allocated_amount,
    signedAmount: checked.allocated_amount,
    reason: cleanStr(body.reason, 2000),
    before: { allocations: before }, after: { allocations: created },
    userId: user?.id,
  });
  return {
    allocations: created,
    invoice: await invoiceAllocationsSummary(conn, invoiceId),
    unallocated_amount: checked.unallocated_amount,
    fully_allocated: checked.fully_allocated,
  };
}

// ---- Purchase create/update rule (Off/Warn/Enforce) ----
// Returns { warning, unallocated_amount, checked } — throws 422 under
// Enforce (distribution mode + entitled only) or on an invalid set.
async function assertPurchaseCompanyRule(conn, {
  allocations, invoiceTotal, supplierId,
}) {
  await ensureCompanyLedgerSchema().catch(() => {});
  const settings = await loadCompanyLedgerSettings(conn);
  const ctx = await dist.distributionContext(conn).catch(() => null);
  const distributionActive = !!ctx && ctx.business_mode !== 'retail' && ctx.entitled;
  const hasAllocations = allocations !== undefined && allocations !== null;
  if (hasAllocations && !Array.isArray(allocations)) {
    vfail('company_allocations', 'Company allocations must be a list.');
  }
  if (hasAllocations && allocations.length && !distributionActive) {
    if (ctx && ctx.business_mode === 'retail') {
      vfail('company_allocations', 'Company allocations belong to Distribution mode. '
        + 'Switch Business Mode to Distribution or Retail + Distribution, or remove the company allocations.');
    }
    fail(403, 'Company Ledger is part of the Distribution add-on and is not on your licence yet.');
  }
  let checked = null;
  if (hasAllocations && allocations.length) {
    checked = await validateAllocationSet(conn, {
      invoiceTotal, supplierId, allocations, supplierFollowsInvoice: true,
    });
  }
  const totalP = toPaisa(invoiceTotal) || 0;
  const allocatedP = checked ? Math.round(checked.allocated_amount * 100) : 0;
  const unallocated = fromPaisa(Math.max(totalP - allocatedP, 0));
  let warning = null;
  if (distributionActive && settings.require_company_mode !== 'off'
    && totalP > 0 && unallocated > 0.004) {
    const message = allocatedP === 0
      ? `No company (principal) is linked to this purchase. Rs ${unallocated.toFixed(2)} `
        + 'will stay unallocated in the Company Ledger.'
      : `Company allocations cover Rs ${fromPaisa(allocatedP).toFixed(2)} of `
        + `Rs ${fromPaisa(totalP).toFixed(2)}; Rs ${unallocated.toFixed(2)} stays unallocated.`;
    if (settings.require_company_mode === 'enforce') {
      vfail('company_allocations',
        `Company is required for distribution purchases (Settings > Distribution). ${message} `
        + 'Allocate the full purchase total across companies to save.');
    }
    warning = message;
  }
  return {
    warning, unallocated_amount: unallocated,
    fully_allocated: unallocated <= 0.004,
    require_company_mode: settings.require_company_mode,
    distribution_active: distributionActive,
    checked,
  };
}

// PUT guard: supplied set replaces; absent set must still fit the new
// total and keep its supplier. Enforce/Warn follow the same rule.
async function applyPurchaseUpdateAllocations(conn, invoiceId, {
  allocations, invoiceTotal, supplierId, user, body = {},
}) {
  await ensureCompanyLedgerSchema().catch(() => {});
  if (allocations !== undefined && allocations !== null) {
    const rule = await assertPurchaseCompanyRule(conn, {
      allocations, invoiceTotal, supplierId,
    });
    // Replace against the NEW total/supplier inside the purchase tx.
    const [invoices] = await conn.query(
      'SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [invoiceId]);
    const inv = { ...invoices[0], total_amount: invoiceTotal, supplier_id: supplierId,
      posted_date: body.posted_date || invoices[0].posted_date,
      due_date: body.due_date === undefined ? invoices[0].due_date : body.due_date };
    const before = await allocationsForInvoice(conn, invoiceId);
    await assertPeriod(conn,
      [dateOnly(inv.posted_date), ...before.map((x) => x.allocation_date)],
      user, body, `Company allocations replaced for purchase ${inv.posted_number}`);
    await conn.query(
      'DELETE FROM distribution_purchase_company_allocations WHERE purchase_invoice_id = ?',
      [invoiceId]);
    const created = rule.checked
      ? await insertAllocations(conn, inv, rule.checked.allocations, user,
        { action: 'allocation_replaced' })
      : [];
    await audit(conn, {
      entityType: 'purchase_invoice', entityId: Number(invoiceId),
      action: 'allocations_replaced_on_purchase_update',
      amount: rule.checked ? rule.checked.allocated_amount : 0,
      before: { allocations: before }, after: { allocations: created },
      userId: user?.id,
    });
    return { ...rule, allocations: created };
  }
  const existing = await allocationsForInvoice(conn, invoiceId);
  if (existing.length) {
    const allocatedP = existing.reduce((s, a) => s + Math.round(a.amount * 100), 0);
    const totalP = toPaisa(invoiceTotal) || 0;
    if (allocatedP > totalP) {
      vfail('company_allocations',
        `This purchase has company allocations of Rs ${fromPaisa(allocatedP).toFixed(2)}, `
        + `more than the new invoice total Rs ${fromPaisa(totalP).toFixed(2)}. `
        + 'Reduce the company allocations first (Company Ledger), then edit the purchase.');
    }
    // Supplier changed on the purchase edit (Malik: everything in
    // the draft is changeable): the allocations follow the bill to
    // the new supplier, audited — never a block on saving.
    const moved = existing.filter(
      (a) => a.supplier_id && Number(a.supplier_id) !== Number(supplierId));
    if (moved.length && supplierId) {
      await conn.query(
        'UPDATE distribution_purchase_company_allocations SET supplier_id = ?, updated_by = ? WHERE purchase_invoice_id = ?',
        [Number(supplierId), user?.id || null, invoiceId]);
      for (const a of moved) {
        // eslint-disable-next-line no-await-in-loop
        await audit(conn, {
          companyId: a.company_id, entityType: 'purchase_allocation',
          entityId: a.id, action: 'allocation_supplier_followed_invoice',
          amount: a.amount, signedAmount: a.amount,
          before: { supplier_id: a.supplier_id },
          after: { supplier_id: Number(supplierId) },
          userId: user?.id,
        });
        a.supplier_id = Number(supplierId);
      }
    }
  }
  const rule = await assertPurchaseCompanyRule(conn, {
    allocations: existing.map((a) => ({ company_id: a.company_id, amount: a.amount })),
    invoiceTotal, supplierId,
  }).catch((e) => {
    // Existing allocations in a now-retail / unentitled shop must not
    // trap a purchase edit; only Enforce (distribution) may block.
    if (e.status === 403) return { warning: null, unallocated_amount: 0, fully_allocated: false };
    throw e;
  });
  return { ...rule, allocations: existing };
}

// Delete-purchase hook: audit + remove allocations inside the delete tx
// (FK CASCADE is the backstop, audit keeps the money trail).
async function removeAllocationsForDeletedInvoice(conn, invoiceId, user) {
  await ensureCompanyLedgerSchema().catch(() => {});
  const existing = await allocationsForInvoice(conn, invoiceId).catch(() => []);
  if (!existing.length) return 0;
  await conn.query(
    'DELETE FROM distribution_purchase_company_allocations WHERE purchase_invoice_id = ?',
    [invoiceId]);
  for (const a of existing) {
    // eslint-disable-next-line no-await-in-loop
    await audit(conn, {
      companyId: a.company_id, entityType: 'purchase_allocation', entityId: a.id,
      action: 'allocation_deleted_with_invoice', amount: a.amount,
      signedAmount: r2(-a.amount), before: a, userId: user?.id,
    });
  }
  return existing.length;
}

// ================= Manual entries =================
function serializeEntry(e) {
  const signed = r2(e.signed_amount);
  return {
    id: Number(e.id), company_id: Number(e.company_id),
    company_name: e.company_name || null, company_code: e.company_code || null,
    entry_type: e.entry_type, entry_date: dateOnly(e.entry_date),
    amount: r2(e.amount), signed_amount: signed,
    debit_amount: signed > 0 ? signed : 0,
    credit_amount: signed < 0 ? r2(-signed) : 0,
    direction: signed > 0 ? 'payable' : signed < 0 ? 'receivable' : 'settled',
    method: e.method || null,
    account_id: e.account_id ? Number(e.account_id) : null,
    account_name: e.account_name || null,
    account_transaction_id: e.account_transaction_id
      ? Number(e.account_transaction_id) : null,
    cash_posted: !!e.account_transaction_id,
    supplier_id: e.supplier_id ? Number(e.supplier_id) : null,
    supplier_name: e.supplier_name || null,
    reference: e.reference || null, note: e.note || null,
    status: e.status,
    source_type: e.source_type || null,
    source_id: e.source_id ? Number(e.source_id) : null,
    reverses_entry_id: e.reverses_entry_id ? Number(e.reverses_entry_id) : null,
    reversed_by_entry_id: e.reversed_by_entry_id ? Number(e.reversed_by_entry_id) : null,
    reversal_reason: e.reversal_reason || null,
    created_by: e.created_by ? Number(e.created_by) : null,
    created_by_name: e.created_by_name || null,
    created_at: e.created_at || null, updated_at: e.updated_at || null,
  };
}
const ENTRY_SELECT = `
  SELECT e.*, co.name AS company_name, co.code AS company_code,
         sup.name AS supplier_name, acc.name AS account_name,
         u.name AS created_by_name
    FROM distribution_company_ledger_entries e
    JOIN distribution_companies co ON co.id = e.company_id
    LEFT JOIN suppliers sup ON sup.id = e.supplier_id
    LEFT JOIN accounts acc ON acc.id = e.account_id
    LEFT JOIN users u ON u.id = e.created_by`;
async function entryRow(conn, id, { lock = false } = {}) {
  const [rows] = await conn.query(
    `${ENTRY_SELECT} WHERE e.id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] || null;
}

async function postEntryCash(conn, {
  entryType, method, accountId, amount, date, company, user, reference,
}) {
  const { deposit, withdraw, resolveAccount } = require('../routes/accounts');
  const account = await resolveAccount(conn, accountId, method === 'bank' ? 'bank_transfer' : 'cash')
    .catch((e) => { throw Object.assign(new Error(e.message), { status: 422, body: { message: e.message } }); });
  if (method === 'bank' && account.type === 'cash') {
    vfail('account_id', 'Bank method needs a bank account. Choose the bank account.');
  }
  if (method === 'cash' && account.type !== 'cash') {
    vfail('account_id', 'Cash method needs the Cash in Hand account.');
  }
  const label = entryType === 'payment' ? 'Payment to company' : 'Receipt from company';
  const description = `${label} ${company.name}${reference ? ` (${reference})` : ''}`;
  const txn = entryType === 'payment'
    ? await withdraw(conn, account, amount, 'company_ledger_payment', Number(company.id),
      description, user?.id || null, { allowNegative: account.type === 'cash' })
    : await deposit(conn, account, amount, 'company_ledger_receipt', Number(company.id),
      description, user?.id || null);
  await conn.query('UPDATE account_transactions SET transaction_date = ? WHERE id = ?',
    [`${date} 12:00:00`, Number(txn.id)]);
  return { accountId: Number(account.id), accountTransactionId: Number(txn.id) };
}

async function createManualEntry(conn, body, user) {
  const company = await requireCompany(conn, body.company_id);
  const entryType = String(body.entry_type || body.type || '').trim().toLowerCase();
  if (!MANUAL_ENTRY_TYPES.includes(entryType)) {
    vfail('entry_type', 'Entry type must be payment, receipt or adjustment. '
      + 'Opening balances come through the opening review; corrections use reversal.');
  }
  const amount = moneyField('amount', body.amount);
  const date = cleanDate(body.date ?? body.entry_date);
  if (!date) vfail('date', 'Entry date is not a valid date.');
  const method = String(body.method || body.payment_method
    || (entryType === 'adjustment' ? 'adjust' : 'cash')).trim().toLowerCase();
  if (!ENTRY_METHODS.includes(method)) vfail('method', 'Method must be cash, bank or adjust.');
  let signed;
  if (entryType === 'payment') signed = r2(-amount); // shop pays: payable falls
  else if (entryType === 'receipt') signed = amount; // company pays: receivable falls
  else {
    const direction = normalizeDirection(body.direction)
      || (String(body.direction || '').toLowerCase() === 'increase' ? 'payable'
        : String(body.direction || '').toLowerCase() === 'decrease' ? 'receivable' : null);
    if (!direction) {
      vfail('direction', 'Adjustment needs a direction: payable (we owe the company more) '
        + 'or receivable (the company owes us more).');
    }
    signed = signedFor(direction, amount);
  }
  const supplierId = cleanId(body.supplier_id);
  if (Number.isNaN(supplierId)) vfail('supplier_id', 'The supplier id is invalid.');
  if (supplierId) {
    const [sup] = await conn.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!sup.length) vfail('supplier_id', 'The selected supplier does not exist.');
  }
  // Cash moves when explicitly requested, when an account is named,
  // or when the caller uses the payment_method shape (entry form).
  // Canonical API callers sending only method stay ledger-only, so a
  // supplier payment recorded elsewhere never double-moves cash.
  const postToAccount = body.post_to_account === false || body.post_to_account === 0
    ? false
    : body.post_to_account === true || body.post_to_account === 1
      || body.post_to_account === '1'
      || (body.account_id !== undefined && body.account_id !== null && body.account_id !== '')
      || body.payment_method !== undefined;
  if (postToAccount && entryType === 'adjustment') {
    vfail('post_to_account', 'An adjustment does not move cash. Use payment or receipt to post to an account.');
  }
  if (postToAccount && method === 'adjust') {
    vfail('method', 'Adjust method does not move cash. Choose cash or bank to post to an account.');
  }
  await assertPeriod(conn, [date], user, body,
    `Company ledger ${entryType} for ${company.name}`);
  let accountId = cleanId(body.account_id);
  if (Number.isNaN(accountId)) vfail('account_id', 'The account id is invalid.');
  let accountTransactionId = null;
  if (postToAccount) {
    const posted = await postEntryCash(conn, {
      entryType, method, accountId, amount, date, company, user,
      reference: cleanStr(body.reference),
    });
    accountId = posted.accountId;
    accountTransactionId = posted.accountTransactionId;
  }
  const [ins] = await conn.query(
    `INSERT INTO distribution_company_ledger_entries
       (company_id, entry_type, entry_date, amount, signed_amount, method,
        account_id, account_transaction_id, supplier_id, reference, note,
        status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?)`,
    [company.id, entryType, date, amount, signed, method, accountId,
      accountTransactionId, supplierId, cleanStr(body.reference),
      cleanStr(body.note ?? body.notes, 2000), user?.id || null]);
  const entry = serializeEntry(await entryRow(conn, Number(ins.insertId)));
  await audit(conn, {
    companyId: Number(company.id), entityType: 'ledger_entry',
    entityId: entry.id, action: `entry_${entryType}_created`,
    amount, signedAmount: signed, after: entry, userId: user?.id,
  });
  return entry;
}

async function reverseEntry(conn, id, body, user) {
  const original = await entryRow(conn, id, { lock: true });
  if (!original) fail(404, 'Ledger entry not found');
  if (original.entry_type === 'reversal') {
    vfail('status', 'A reversal entry cannot be reversed. Post a fresh adjustment if needed.');
  }
  if (original.status === 'reversed' || original.reversed_by_entry_id) {
    vfail('status', 'This entry is already reversed. Double reversal is blocked.');
  }
  const reason = cleanStr(body?.reason, 2000);
  if (!reason) vfail('reason', 'Give the reason for reversing this entry.');
  const date = cleanDate(body?.date ?? body?.entry_date);
  if (!date) vfail('date', 'Reversal date is not a valid date.');
  await assertPeriod(conn, [date], user, body,
    `Company ledger entry #${id} reversed`);
  const amount = r2(original.amount);
  const signed = r2(-n(original.signed_amount));
  let accountTransactionId = null;
  if (original.account_transaction_id && original.account_id) {
    const { deposit, withdraw } = require('../routes/accounts');
    const [accs] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1',
      [original.account_id]);
    if (accs.length) {
      const description = `Reversal of company ledger entry #${id} (${original.company_name})`;
      const txn = original.entry_type === 'payment'
        ? await deposit(conn, accs[0], amount, 'company_ledger_reversal',
          Number(original.company_id), description, user?.id || null)
        : await withdraw(conn, accs[0], amount, 'company_ledger_reversal',
          Number(original.company_id), description, user?.id || null,
          { allowNegative: accs[0].type === 'cash' });
      accountTransactionId = Number(txn.id);
      await conn.query('UPDATE account_transactions SET transaction_date = ? WHERE id = ?',
        [`${date} 12:00:00`, accountTransactionId]);
    }
  }
  const [ins] = await conn.query(
    `INSERT INTO distribution_company_ledger_entries
       (company_id, entry_type, entry_date, amount, signed_amount, method,
        account_id, account_transaction_id, supplier_id, reference, note,
        status, reverses_entry_id, reversal_reason, created_by)
     VALUES (?, 'reversal', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?)`,
    [original.company_id, date, amount, signed, original.method,
      original.account_id, accountTransactionId, original.supplier_id,
      original.reference, `Reversal of entry #${id}: ${reason}`,
      Number(id), reason, user?.id || null]);
  const reversalId = Number(ins.insertId);
  await conn.query(
    `UPDATE distribution_company_ledger_entries
        SET status = 'reversed', reversed_by_entry_id = ?, reversal_reason = ?
      WHERE id = ?`,
    [reversalId, reason, id]);
  const reversal = serializeEntry(await entryRow(conn, reversalId));
  const after = serializeEntry(await entryRow(conn, id));
  await audit(conn, {
    companyId: Number(original.company_id), entityType: 'ledger_entry',
    entityId: Number(id), action: 'entry_reversed', amount,
    signedAmount: signed, reason,
    before: serializeEntry(original), after, userId: user?.id,
  });
  return { entry: after, reversal };
}

// ================= Opening import / review =================
function normalizeOpeningRow(raw, index) {
  const errors = [];
  const companyName = cleanStr(raw?.company_name ?? raw?.name ?? raw?.company);
  const companyCode = cleanStr(raw?.company_code ?? raw?.code, 50);
  if (!companyName && !companyCode) errors.push('Company name (or code) is required.');
  let direction = normalizeDirection(raw?.direction ?? raw?.dr_cr ?? raw?.balance_type);
  let amount = null;
  const debitP = toPaisa(raw?.debit_amount ?? raw?.dr_amount);
  const creditP = toPaisa(raw?.credit_amount ?? raw?.cr_amount);
  if (raw?.signed_amount !== undefined && raw?.signed_amount !== null && raw?.signed_amount !== '') {
    const p = toPaisa(raw.signed_amount);
    if (p === null || p === 0) errors.push('Signed amount must be a non-zero amount with at most 2 decimals.');
    else {
      direction = p > 0 ? 'payable' : 'receivable';
      amount = fromPaisa(Math.abs(p));
    }
  } else if (debitP !== null || creditP !== null) {
    if ((debitP || 0) > 0 && (creditP || 0) > 0) {
      errors.push('Give either a debit (payable) or a credit (receivable) amount, not both.');
    } else if ((debitP || 0) > 0) { direction = 'payable'; amount = fromPaisa(debitP); }
    else if ((creditP || 0) > 0) { direction = 'receivable'; amount = fromPaisa(creditP); }
    else errors.push('Debit/credit amount must be greater than zero.');
  } else {
    const p = toPaisa(raw?.amount ?? raw?.balance ?? raw?.opening_balance);
    if (p === null || p === 0) {
      errors.push('Amount must be a non-zero amount with at most 2 decimals (exact paisa).');
    } else if (!direction && p < 0) {
      direction = 'receivable'; amount = fromPaisa(-p);
    } else {
      amount = fromPaisa(Math.abs(p));
      if (!direction) {
        errors.push('Direction is required: payable (DR, we owe the company) '
          + 'or receivable (CR, the company owes us).');
      }
    }
  }
  const date = cleanDate(raw?.date ?? raw?.entry_date ?? raw?.opening_date, null)
    || (raw?.date || raw?.entry_date || raw?.opening_date ? null : todayStr());
  if (!date) errors.push('Date is not a valid date.');
  const supplierId = cleanId(raw?.supplier_id);
  if (Number.isNaN(supplierId)) errors.push('Supplier id is invalid.');
  return {
    row_index: index,
    company_name: companyName || companyCode,
    company_code: companyCode,
    supplier_id: supplierId || null,
    amount, direction,
    signed_amount: amount !== null && direction ? signedFor(direction, amount) : null,
    entry_date: date,
    reference: cleanStr(raw?.reference ?? raw?.ref),
    note: cleanStr(raw?.note ?? raw?.notes, 2000),
    errors,
  };
}

async function matchCompanies(conn, normalizedRows) {
  const [companies] = await conn.query(
    'SELECT id, name, code, default_supplier_id FROM distribution_companies ORDER BY id')
    .catch(() => [[]]);
  return normalizedRows.map((row) => {
    let matches = [];
    if (row.company_code) {
      matches = companies.filter((c) => c.code
        && String(c.code).trim().toLowerCase() === row.company_code.toLowerCase());
    }
    if (!matches.length && row.company_name) {
      matches = companies.filter((c) => normalizeName(c.name) === normalizeName(row.company_name));
    }
    const matchStatus = matches.length === 1 ? 'matched'
      : matches.length > 1 ? 'ambiguous' : 'new';
    return {
      ...row,
      opening_date: row.entry_date,
      company_id: matches.length === 1 ? Number(matches[0].id) : null,
      matched: matchStatus === 'matched',
      match_status: matchStatus,
      matched_company_id: matches.length === 1 ? Number(matches[0].id) : null,
      matched_company_name: matches.length === 1 ? matches[0].name : null,
      match_candidates: matches.map((c) => ({
        id: Number(c.id), name: c.name, code: c.code || null,
      })),
      will_create_company: matchStatus === 'new',
    };
  });
}

async function previewOpening(conn, rowsInput) {
  if (!Array.isArray(rowsInput) || !rowsInput.length) {
    vfail('rows', 'Give at least one opening row to preview.');
  }
  if (rowsInput.length > 2000) vfail('rows', 'At most 2000 opening rows at once.');
  const normalized = rowsInput.map((r, i) => normalizeOpeningRow(r, i));
  const matched = await matchCompanies(conn, normalized);
  const valid = matched.filter((r) => !r.errors.length);
  return {
    rows: matched,
    valid_count: valid.length,
    error_count: matched.length - valid.length,
    matched_count: matched.filter((r) => r.match_status === 'matched').length,
    new_company_count: matched.filter((r) => r.match_status === 'new').length,
    ambiguous_count: matched.filter((r) => r.match_status === 'ambiguous').length,
    total_payable: r2(valid.filter((r) => r.signed_amount > 0)
      .reduce((s, r) => s + r.signed_amount, 0)),
    total_receivable: r2(valid.filter((r) => r.signed_amount < 0)
      .reduce((s, r) => s - r.signed_amount, 0)),
    net_signed: r2(valid.reduce((s, r) => s + r.signed_amount, 0)),
    posted: false,
    note: 'Preview only — nothing is parked or posted. Import creates a parked review batch; '
      + 'opening balances post only when approved.',
  };
}

function serializeOpeningItem(i) {
  return {
    id: Number(i.id), batch_id: Number(i.batch_id),
    company_name: i.company_name, company_code: i.company_code || null,
    matched_company_id: i.matched_company_id ? Number(i.matched_company_id) : null,
    matched_company_name: i.matched_company_name || null,
    match_status: i.match_status,
    supplier_id: i.supplier_id ? Number(i.supplier_id) : null,
    amount: r2(i.amount), direction: i.direction,
    signed_amount: r2(i.signed_amount),
    entry_date: dateOnly(i.entry_date), opening_date: dateOnly(i.entry_date),
    reference: i.reference || null, note: i.note || null,
    status: i.status,
    approved_company_id: i.approved_company_id ? Number(i.approved_company_id) : null,
    ledger_entry_id: i.ledger_entry_id ? Number(i.ledger_entry_id) : null,
    decided_by: i.decided_by ? Number(i.decided_by) : null,
    decided_by_name: i.decided_by_name || null,
    decided_at: i.decided_at || null,
    decision_reason: i.decision_reason || null,
    created_at: i.created_at || null, updated_at: i.updated_at || null,
  };
}
async function openingBatchDetail(conn, batchId) {
  const [batches] = await conn.query(
    `SELECT b.*, u.name AS created_by_name
       FROM distribution_company_opening_batches b
       LEFT JOIN users u ON u.id = b.created_by
      WHERE b.id = ? LIMIT 1`, [batchId]);
  if (!batches.length) return null;
  const b = batches[0];
  const [items] = await conn.query(
    `SELECT i.*, co.name AS matched_company_name, u.name AS decided_by_name
       FROM distribution_company_opening_items i
       LEFT JOIN distribution_companies co ON co.id = i.matched_company_id
       LEFT JOIN users u ON u.id = i.decided_by
      WHERE i.batch_id = ? ORDER BY i.id`, [batchId]);
  const serialized = items.map(serializeOpeningItem);
  const counts = { parked: 0, approved: 0, rejected: 0 };
  for (const i of serialized) counts[i.status] = (counts[i.status] || 0) + 1;
  return {
    id: Number(b.id), source: b.source, status: b.status,
    reference: b.reference || null, note: b.note || null,
    total_payable: r2(b.total_payable), total_receivable: r2(b.total_receivable),
    net_signed: r2(n(b.total_payable) - n(b.total_receivable)),
    counts, items: serialized,
    created_by: b.created_by ? Number(b.created_by) : null,
    created_by_name: b.created_by_name || null,
    created_at: b.created_at || null, updated_at: b.updated_at || null,
  };
}
async function refreshBatchStatus(conn, batchId) {
  const [rows] = await conn.query(
    `SELECT status, COUNT(*) AS c FROM distribution_company_opening_items
      WHERE batch_id = ? GROUP BY status`, [batchId]);
  const counts = { parked: 0, approved: 0, rejected: 0 };
  for (const r of rows) counts[r.status] = Number(r.c);
  const status = counts.parked > 0
    ? (counts.approved + counts.rejected > 0 ? 'partially_decided' : 'parked')
    : counts.approved > 0 && counts.rejected === 0 ? 'approved'
      : counts.rejected > 0 && counts.approved === 0 ? 'rejected' : 'decided';
  await conn.query(
    'UPDATE distribution_company_opening_batches SET status = ? WHERE id = ?',
    [status, batchId]);
  return status;
}

async function importOpening(conn, body, user) {
  const rowsInput = body.rows || body.items;
  const preview = await previewOpening(conn, rowsInput);
  if (preview.error_count > 0) {
    const first = preview.rows.find((r) => r.errors.length);
    fail(422,
      `Opening import refused: row ${first.row_index + 1} (${first.company_name || 'no company'}): `
      + `${first.errors.join(' ')} Nothing was parked. Fix the rows and import again.`,
      { rows: preview.rows.filter((r) => r.errors.length)
        .map((r) => `Row ${r.row_index + 1}: ${r.errors.join(' ')}`) });
  }
  for (const row of preview.rows) {
    if (row.supplier_id) {
      // eslint-disable-next-line no-await-in-loop
      const [sup] = await conn.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1',
        [row.supplier_id]);
      if (!sup.length) vfail('rows', `Row ${row.row_index + 1}: the supplier does not exist.`);
    }
  }
  const idempotencyKey = cleanStr(body.idempotency_key, 128);
  if (idempotencyKey) {
    const [existing] = await conn.query(
      'SELECT id FROM distribution_company_opening_batches WHERE idempotency_key = ? LIMIT 1',
      [idempotencyKey]);
    if (existing.length) {
      return {
        batch: await openingBatchDetail(conn, Number(existing[0].id)),
        duplicate: true, posted: false,
      };
    }
  }
  const source = ['manual', 'pd2010_companys', 'excel', 'csv'].includes(
    String(body.source || '').toLowerCase())
    ? String(body.source).toLowerCase() : 'manual';
  const [ins] = await conn.query(
    `INSERT INTO distribution_company_opening_batches
       (source, status, reference, note, idempotency_key,
        total_payable, total_receivable, created_by)
     VALUES (?, 'parked', ?, ?, ?, ?, ?, ?)`,
    [source, cleanStr(body.reference), cleanStr(body.note, 2000), idempotencyKey,
      preview.total_payable, preview.total_receivable, user?.id || null]);
  const batchId = Number(ins.insertId);
  for (const row of preview.rows) {
    // eslint-disable-next-line no-await-in-loop
    await conn.query(
      `INSERT INTO distribution_company_opening_items
         (batch_id, company_name, company_code, matched_company_id, match_status,
          supplier_id, amount, direction, signed_amount, entry_date,
          reference, note, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'parked')`,
      [batchId, row.company_name, row.company_code, row.matched_company_id,
        row.match_status, row.supplier_id, row.amount, row.direction,
        row.signed_amount, row.entry_date, row.reference, row.note]);
  }
  await audit(conn, {
    entityType: 'opening_batch', entityId: batchId, action: 'opening_import_parked',
    amount: r2(preview.total_payable + preview.total_receivable),
    signedAmount: preview.net_signed,
    after: {
      source, rows: preview.rows.length,
      total_payable: preview.total_payable,
      total_receivable: preview.total_receivable,
    },
    userId: user?.id,
  });
  return { batch: await openingBatchDetail(conn, batchId), duplicate: false, posted: false };
}

async function openingItemRow(conn, id, { lock = false } = {}) {
  const [rows] = await conn.query(
    `SELECT i.*, co.name AS matched_company_name
       FROM distribution_company_opening_items i
       LEFT JOIN distribution_companies co ON co.id = i.matched_company_id
      WHERE i.id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] || null;
}

async function updateOpeningItem(conn, id, body, user) {
  const item = await openingItemRow(conn, id, { lock: true });
  if (!item) fail(404, 'Opening item not found');
  if (item.status !== 'parked') {
    vfail('status', `Only a parked opening item can be edited (this one is ${item.status}).`);
  }
  const merged = normalizeOpeningRow({
    company_name: body.company_name ?? item.company_name,
    company_code: body.company_code === undefined ? item.company_code : body.company_code,
    supplier_id: body.supplier_id === undefined ? item.supplier_id : body.supplier_id,
    amount: body.amount ?? item.amount,
    direction: body.direction ?? item.direction,
    date: body.date ?? body.entry_date ?? dateOnly(item.entry_date),
    reference: body.reference === undefined ? item.reference : body.reference,
    note: body.note === undefined ? item.note : body.note,
  }, 0);
  if (merged.errors.length) vfail('rows', merged.errors.join(' '));
  let matchedId = null;
  let matchStatus = 'new';
  if (body.matched_company_id !== undefined && body.matched_company_id !== null
    && body.matched_company_id !== '') {
    const company = await requireCompany(conn, body.matched_company_id, 'matched_company_id');
    matchedId = Number(company.id);
    matchStatus = 'matched';
  } else {
    const [matched] = await matchCompanies(conn, [merged]);
    matchedId = matched.matched_company_id;
    matchStatus = matched.match_status;
  }
  await conn.query(
    `UPDATE distribution_company_opening_items
        SET company_name = ?, company_code = ?, matched_company_id = ?,
            match_status = ?, supplier_id = ?, amount = ?, direction = ?,
            signed_amount = ?, entry_date = ?, reference = ?, note = ?
      WHERE id = ?`,
    [merged.company_name, merged.company_code, matchedId, matchStatus,
      merged.supplier_id, merged.amount, merged.direction, merged.signed_amount,
      merged.entry_date, merged.reference, merged.note, id]);
  const after = serializeOpeningItem(await openingItemRow(conn, id));
  await audit(conn, {
    companyId: matchedId, entityType: 'opening_item', entityId: Number(id),
    action: 'opening_item_edited', amount: after.amount,
    signedAmount: after.signed_amount,
    reason: cleanStr(body.reason, 2000),
    before: serializeOpeningItem(item), after, userId: user?.id,
  });
  return after;
}

// Approve ONE parked item: company matched/created now, opening entry
// posted exactly once. Caller wraps in a transaction.
async function approveOpeningItem(conn, id, body, user) {
  const item = await openingItemRow(conn, id, { lock: true });
  if (!item) fail(404, 'Opening item not found');
  if (item.status === 'approved') {
    vfail('status', 'This opening balance is already approved and posted. Double posting is blocked.');
  }
  if (item.status === 'rejected') {
    vfail('status', 'This opening item was rejected. Import it again if it should post.');
  }
  if (item.match_status === 'ambiguous' && !body.company_id && !item.matched_company_id) {
    vfail('company_id', `More than one company matches "${item.company_name}". `
      + 'Pick the exact company to approve this opening balance.');
  }
  await assertPeriod(conn, [dateOnly(item.entry_date)], user, body,
    `Opening balance approval for ${item.company_name}`);
  let company = null;
  const chosenId = body.company_id ?? item.matched_company_id;
  if (chosenId) {
    company = await requireCompany(conn, chosenId, 'company_id');
  } else {
    // Re-match at approve time (a company may have been created since
    // import); only create when still genuinely new.
    const [matched] = await matchCompanies(conn, [{
      company_name: item.company_name, company_code: item.company_code,
    }]);
    if (matched.match_status === 'ambiguous') {
      vfail('company_id', `More than one company matches "${item.company_name}". Pick the exact company.`);
    }
    if (matched.matched_company_id) {
      company = await companyRow(conn, matched.matched_company_id);
    } else {
      const [ins] = await conn.query(
        `INSERT INTO distribution_companies (name, code, default_supplier_id, notes)
         VALUES (?, ?, ?, ?)`,
        [item.company_name, item.company_code, item.supplier_id || null,
          'Created on opening-balance approval (Company Ledger).']);
      company = await companyRow(conn, Number(ins.insertId));
      await audit(conn, {
        companyId: Number(company.id), entityType: 'company',
        entityId: Number(company.id), action: 'company_created_on_opening_approve',
        after: { name: company.name, code: company.code || null }, userId: user?.id,
      });
    }
  }
  const [existingEntry] = await conn.query(
    `SELECT id FROM distribution_company_ledger_entries
      WHERE source_type = 'opening_item' AND source_id = ? LIMIT 1`, [id]);
  if (existingEntry.length) {
    vfail('status', 'This opening balance is already posted. Double posting is blocked.');
  }
  const [ins] = await conn.query(
    `INSERT INTO distribution_company_ledger_entries
       (company_id, entry_type, entry_date, amount, signed_amount, method,
        supplier_id, reference, note, status, source_type, source_id, created_by)
     VALUES (?, 'opening', ?, ?, ?, 'adjust', ?, ?, ?, 'posted', 'opening_item', ?, ?)`,
    [company.id, dateOnly(item.entry_date), r2(item.amount), r2(item.signed_amount),
      item.supplier_id || null, item.reference || `Opening #${id}`,
      item.note || 'Opening balance (approved from parked review).',
      Number(id), user?.id || null]);
  const entryId = Number(ins.insertId);
  const reason = cleanStr(body.reason ?? body.note, 2000);
  await conn.query(
    `UPDATE distribution_company_opening_items
        SET status = 'approved', matched_company_id = ?, match_status = 'matched',
            approved_company_id = ?, ledger_entry_id = ?,
            decided_by = ?, decided_at = CURRENT_TIMESTAMP, decision_reason = ?
      WHERE id = ?`,
    [company.id, company.id, entryId, user?.id || null, reason, id]);
  await refreshBatchStatus(conn, item.batch_id);
  const after = serializeOpeningItem(await openingItemRow(conn, id));
  await audit(conn, {
    companyId: Number(company.id), entityType: 'opening_item', entityId: Number(id),
    action: 'opening_approved', amount: after.amount,
    signedAmount: after.signed_amount, reason,
    before: serializeOpeningItem(item), after, userId: user?.id,
  });
  return {
    item: after,
    entry: serializeEntry(await entryRow(conn, entryId)),
    company: { id: Number(company.id), name: company.name, code: company.code || null },
  };
}

async function rejectOpeningItem(conn, id, body, user) {
  const item = await openingItemRow(conn, id, { lock: true });
  if (!item) fail(404, 'Opening item not found');
  if (item.status === 'approved') {
    vfail('status', 'This opening balance is already approved and posted. Reverse the ledger entry instead.');
  }
  if (item.status === 'rejected') vfail('status', 'This opening item is already rejected.');
  const reason = cleanStr(body?.reason ?? body?.note, 2000);
  if (!reason) vfail('reason', 'Give the reason for rejecting this opening balance.');
  await conn.query(
    `UPDATE distribution_company_opening_items
        SET status = 'rejected', decided_by = ?, decided_at = CURRENT_TIMESTAMP,
            decision_reason = ?
      WHERE id = ?`,
    [user?.id || null, reason, id]);
  await refreshBatchStatus(conn, item.batch_id);
  const after = serializeOpeningItem(await openingItemRow(conn, id));
  await audit(conn, {
    companyId: item.matched_company_id ? Number(item.matched_company_id) : null,
    entityType: 'opening_item', entityId: Number(id), action: 'opening_rejected',
    amount: after.amount, signedAmount: after.signed_amount, reason,
    before: serializeOpeningItem(item), after, userId: user?.id,
  });
  return { item: after, posted: false };
}

async function decideOpeningBatch(conn, batchId, action, body, user) {
  const [batches] = await conn.query(
    'SELECT * FROM distribution_company_opening_batches WHERE id = ? LIMIT 1 FOR UPDATE',
    [batchId]);
  if (!batches.length) fail(404, 'Opening batch not found');
  const [items] = await conn.query(
    `SELECT id FROM distribution_company_opening_items
      WHERE batch_id = ? AND status = 'parked' ORDER BY id`, [batchId]);
  if (!items.length) {
    vfail('status', 'No parked items are left in this batch. Nothing was posted again.');
  }
  const results = [];
  for (const item of items) {
    // Sequential: company creation/matching must see earlier approvals.
    // eslint-disable-next-line no-await-in-loop
    results.push(action === 'approve'
      ? await approveOpeningItem(conn, Number(item.id), body, user)
      : await rejectOpeningItem(conn, Number(item.id), body, user));
  }
  return {
    batch: await openingBatchDetail(conn, batchId),
    decided_count: results.length, results,
  };
}

// PD2010 COMPANYS preview: rows supplied by the caller, or a parked
// audit table left by the PD2010 import when one exists. Preview
// ONLY — importing still goes through importOpening (parked review).
async function pd2010Preview(conn, body = {}) {
  if (Array.isArray(body.rows) && body.rows.length) {
    const preview = await previewOpening(conn, body.rows);
    return { source: 'pd2010_companys', available: true, ...preview };
  }
  let tables = [];
  try {
    if (isSqlite) {
      const [rows] = await conn.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) LIKE 'pd2010%'");
      tables = rows.map((r) => r.name);
    } else {
      const [rows] = await conn.query(
        `SELECT TABLE_NAME AS name FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) LIKE 'pd2010%'`);
      tables = rows.map((r) => r.name);
    }
  } catch (_) { tables = []; }
  const companyTable = tables.find((t) => /compan/i.test(t));
  if (!companyTable || !/^[A-Za-z0-9_]+$/.test(companyTable)) {
    return {
      source: 'pd2010_companys', available: false, rows: [], posted: false,
      tables_found: tables,
      note: 'No PD2010 COMPANYS audit table is present in this database. '
        + 'Send the COMPANYS rows to POST /opening/pd2010-preview (or /opening/preview) '
        + 'to preview them; import parks them for approval and posts nothing.',
    };
  }
  const [raw] = await conn.query(`SELECT * FROM \`${companyTable}\` LIMIT 2000`)
    .catch(() => [[]]);
  const pick = (row, names) => {
    for (const key of Object.keys(row)) {
      if (names.includes(key.toLowerCase())) return row[key];
    }
    return undefined;
  };
  const mapped = raw.map((row) => ({
    company_name: pick(row, ['company_name', 'name', 'company', 'comp_name', 'title']),
    company_code: pick(row, ['company_code', 'code', 'comp_code', 'compcode']),
    amount: pick(row, ['amount', 'balance', 'opening_balance', 'bal']),
    debit_amount: pick(row, ['debit_amount', 'debit', 'dr', 'dr_amount']),
    credit_amount: pick(row, ['credit_amount', 'credit', 'cr', 'cr_amount']),
    direction: pick(row, ['direction', 'dr_cr', 'balance_type', 'type']),
    date: pick(row, ['date', 'entry_date', 'opening_date', 'bal_date']),
    reference: pick(row, ['reference', 'ref', 'ref_no']),
    note: pick(row, ['note', 'notes', 'remarks']),
  })).filter((r) => r.company_name || r.company_code);
  const preview = mapped.length
    ? await previewOpening(conn, mapped)
    : { rows: [], valid_count: 0, error_count: 0, posted: false };
  return {
    source: 'pd2010_companys', available: true, table: companyTable,
    tables_found: tables, ...preview,
  };
}

// ================= Print data / Excel =================
async function printData(conn, companyId, { from = null, to = null } = {}) {
  const ledger = await companyLedger(conn, companyId, { from, to });
  const [settingsRows] = await conn.query(
    'SELECT store_name, address, phone_number FROM settings WHERE id = 1 LIMIT 1')
    .catch(() => [[]]);
  const s = settingsRows[0] || {};
  return {
    title: 'Company Ledger',
    shop: {
      name: s.store_name || 'Karobar', address: s.address || null,
      phone: s.phone_number || null,
    },
    company: ledger.company, from, to,
    opening_balance: ledger.opening_balance,
    opening_direction: ledger.opening_direction,
    rows: ledger.rows.map((r) => ({
      date: r.date, description: r.description, reference: r.reference,
      supplier_name: r.supplier_name, debit_amount: r.debit_amount,
      credit_amount: r.credit_amount, running_balance: r.running_balance,
      running_direction: r.running_direction,
    })),
    totals: ledger.totals,
    closing_balance: ledger.closing_balance,
    balance_direction: ledger.balance_direction,
    payable_amount: ledger.payable_amount,
    receivable_amount: ledger.receivable_amount,
    balance_label: ledger.balance_direction === 'payable'
      ? `Payable to ${ledger.company.name}: Rs ${ledger.payable_amount.toFixed(2)}`
      : ledger.balance_direction === 'receivable'
        ? `Receivable from ${ledger.company.name}: Rs ${ledger.receivable_amount.toFixed(2)}`
        : `Settled with ${ledger.company.name}`,
    generated_at: new Date().toISOString(),
  };
}

function ledgerSheet(ledger, titleLines) {
  return {
    name: ledger.company.name.slice(0, 31) || 'Company Ledger',
    titleRows: titleLines,
    columns: [
      { header: 'Date', width: 12, format: 'text' },
      { header: 'Detail', width: 52, format: 'text' },
      { header: 'Reference', width: 20, format: 'text' },
      { header: 'Supplier', width: 24, format: 'text' },
      { header: 'Debit (Payable)', width: 16, format: 'money' },
      { header: 'Credit (Receivable)', width: 18, format: 'money' },
      { header: 'Balance', width: 16, format: 'money' },
      { header: 'Payable / Receivable', width: 18, format: 'text' },
    ],
    rows: [
      [ledger.from || '', 'Opening balance', '', '',
        ledger.opening_balance > 0 ? ledger.opening_balance : null,
        ledger.opening_balance < 0 ? r2(-ledger.opening_balance) : null,
        ledger.opening_balance, ledger.opening_direction],
      ...ledger.rows.map((r) => [
        r.date, r.description, r.reference || '', r.supplier_name || '',
        r.debit_amount || null, r.credit_amount || null,
        r.running_balance, r.running_direction,
      ]),
    ],
    totalsRow: ['', 'TOTAL', '', '', ledger.totals.debit_amount,
      ledger.totals.credit_amount, ledger.closing_balance, ledger.balance_direction],
  };
}

async function companyLedgerXlsx(conn, companyId, { from = null, to = null } = {}) {
  const { buildXlsx } = require('./xlsxWriter');
  const ledger = await companyLedger(conn, companyId, { from, to });
  const aging = await companyAging(conn, companyId, { asOf: to || todayStr() });
  const agingSheet = {
    name: 'Aging',
    titleRows: [`${ledger.company.name} — Purchase allocation aging as of ${aging.as_of}`],
    columns: [
      { header: 'Bucket', width: 24, format: 'text' },
      { header: 'Outstanding', width: 18, format: 'money' },
    ],
    rows: [
      ['Not due', aging.buckets.not_due],
      ['Overdue 1-30 days', aging.buckets.overdue_1_30],
      ['Overdue 31-60 days', aging.buckets.overdue_31_60],
      ['Overdue 61-90 days', aging.buckets.overdue_61_90],
      ['Overdue 90+ days', aging.buckets.overdue_90_plus],
      ['No due date', aging.buckets.no_due_date],
      ['Other payable (opening/manual)', aging.other_payable],
    ],
    totalsRow: ['TOTAL PAYABLE', aging.total_payable],
  };
  return buildXlsx([
    ledgerSheet(ledger, [
      `Company Ledger — ${ledger.company.name}`,
      `From ${from || 'start'} to ${to || 'today'} | Positive balance = Payable (we owe), Negative = Receivable (company owes)`,
    ]),
    agingSheet,
  ], { title: `Company Ledger ${ledger.company.name}` });
}

async function summaryXlsx(conn, { asOf = null } = {}) {
  const { buildXlsx } = require('./xlsxWriter');
  const summary = await companiesSummary(conn, { asOf });
  const sheet = {
    name: 'Company Summary',
    titleRows: [
      'Company Ledger Summary',
      `As of ${asOf || 'today'} | Positive = Payable (we owe), Negative = Receivable (company owes)`,
    ],
    columns: [
      { header: 'Company', width: 32, format: 'text' },
      { header: 'Code', width: 12, format: 'text' },
      { header: 'Opening (signed)', width: 16, format: 'money' },
      { header: 'Purchase Allocated', width: 18, format: 'money' },
      { header: 'Claim Receivable', width: 18, format: 'money' },
      { header: 'Net Balance', width: 16, format: 'money' },
      { header: 'Payable / Receivable', width: 18, format: 'text' },
      { header: 'Parked Opening (signed)', width: 20, format: 'money' },
    ],
    rows: summary.companies.map((c) => [
      c.company_name, c.company_code || '', c.opening_signed,
      c.purchase_allocated, c.claim_receivable, c.net_balance,
      c.balance_direction, c.parked_opening_signed,
    ]),
    totalsRow: ['TOTAL', '', r2(summary.companies.reduce((s, c) => s + c.opening_signed, 0)),
      summary.totals.purchase_allocated, summary.totals.claim_receivable,
      summary.totals.net_balance, summary.totals.balance_direction,
      summary.totals.parked_opening_signed],
  };
  const unallocated = await unallocatedPurchases(conn, { limit: 2000 });
  const unSheet = {
    name: 'Unallocated Purchases',
    titleRows: ['Purchases not fully allocated to a company'],
    columns: [
      { header: 'Purchase', width: 16, format: 'text' },
      { header: 'Supplier Bill', width: 18, format: 'text' },
      { header: 'Date', width: 12, format: 'text' },
      { header: 'Supplier', width: 28, format: 'text' },
      { header: 'Invoice Total', width: 16, format: 'money' },
      { header: 'Allocated', width: 16, format: 'money' },
      { header: 'Unallocated', width: 16, format: 'money' },
    ],
    rows: unallocated.purchases.map((p) => [
      p.posted_number || `#${p.purchase_invoice_id}`, p.invoice_number || '',
      p.posted_date, p.supplier_name || '', p.invoice_total,
      p.allocated_amount, p.unallocated_amount,
    ]),
    totalsRow: ['TOTAL', '', '', '', unallocated.total_invoice_amount, '',
      unallocated.total_unallocated],
  };
  return buildXlsx([sheet, unSheet], { title: 'Company Ledger Summary' });
}

module.exports = {
  REQUIRE_COMPANY_MODES, ENTRY_TYPES, MANUAL_ENTRY_TYPES, ENTRY_METHODS,
  COMPANY_LEDGER_PERMISSIONS, COMPANY_LEDGER_SETTINGS_COLUMNS,
  normalizeRequireCompanyMode, companyLedgerSettings, loadCompanyLedgerSettings,
  normalizeDirection, balanceWords, normalizeName, toPaisa, fromPaisa,
  ensureCompanyLedgerSchema, _tableDdl: tableDdl, withTx, requireDistributionMode,
  derivedRows, companiesSummary, companyLedger, companyAging, allCompaniesAging,
  unallocatedPurchases, invoiceAllocationsSummary, allocationsForInvoice,
  createAllocation, updateAllocation, deleteAllocation, replaceInvoiceAllocations,
  serializeAllocation,
  validateAllocationSet, assertPurchaseCompanyRule, applyPurchaseUpdateAllocations,
  insertAllocations, removeAllocationsForDeletedInvoice,
  createManualEntry, reverseEntry, serializeEntry, entryRow,
  previewOpening, importOpening, updateOpeningItem,
  approveOpeningItem, rejectOpeningItem, decideOpeningBatch,
  openingBatchDetail, pd2010Preview, printData,
  companyLedgerXlsx, summaryXlsx, normalizeOpeningRow, agingBuckets,
};

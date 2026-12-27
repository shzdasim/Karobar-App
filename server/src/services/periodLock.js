// Distribution Module 4 (2026-12-27, Malik-approved design): Period
// Close / Lock enforcement.
//
// Policy (Settings): Off (default) / Warn / Enforce. A period record
// (YYYY-MM) with status 'closed' is a locked period. Lock stops
// CHANGES only: viewing, printing, sharing, collecting a new-period
// payment against a locked-period bill and all reports stay allowed;
// corrections are new-period documents.
//
// Enforcement is server-side on EVERY dated posting path, not UI-only:
// the periodLockGuard middleware below carries an explicit route table
// (method + path -> document date sources: body date fields and/or the
// existing record's date) and runs before every router. Creating,
// editing, deleting, reversing or backdating a document into a locked
// period is refused under Enforce with a layman message; under Warn it
// needs an explicit confirm flag (period_lock_confirm) and the
// confirmed posting is audited. assertPeriodWritable() is the same
// check for direct service callers.
//
// Close itself posts NOTHING (see distributionModule4.js): it snapshots
// balances and locks. Unlock needs a manager PIN + reason and is
// audited with before/after snapshots.
'use strict';

const { pool } = require('../db');
const { todayStr, isCalendarDate } = require('../helpers');
const { getCachedSettings } = require('./settingsCache');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));

const LOCK_POLICIES = ['off', 'warn', 'enforce'];
const PRINT_LANGUAGES = ['english', 'urdu', 'both'];

const MODULE4_SETTINGS_COLUMNS = [
  ['distribution_period_lock_policy', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
  ['distribution_period_stock_count_required', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['distribution_period_close_reminder', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['distribution_period_backup_max_age_days', 'INT NOT NULL DEFAULT 7'],
  ['distribution_excel_reminder_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['distribution_excel_auto_send_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['distribution_excel_recovery_sheet_default', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['distribution_print_language', "VARCHAR(16) NOT NULL DEFAULT 'english'"],
  ['distribution_urdu_font_size', 'INT NOT NULL DEFAULT 100'],
  ['distribution_print_previous_balance', 'TINYINT(1) NOT NULL DEFAULT 1'],
];
const MODULE4_PERMISSIONS = [
  'period.view', 'period.close', 'period.unlock',
  'excel_pack.view', 'excel_pack.generate', 'excel_pack.share',
  'urdu_print.view',
];
// Additive columns on existing tables (Module 4): customer Urdu print
// identity + per-customer print language; company email/WhatsApp for
// the principal pack share (no company email field existed before).
const MODULE4_CUSTOMER_COLUMNS = [
  ['urdu_name', 'VARCHAR(255) NULL'],
  ['urdu_address', 'TEXT NULL'],
  ['print_language', 'VARCHAR(16) NULL'],
];
const MODULE4_COMPANY_COLUMNS = [
  ['email', 'VARCHAR(255) NULL'],
  ['whatsapp', 'VARCHAR(60) NULL'],
];

function module4Settings(row = {}) {
  const policy = String(row.distribution_period_lock_policy || 'off').toLowerCase();
  const lang = String(row.distribution_print_language || 'english').toLowerCase();
  const intIn = (v, dflt, min, max) => {
    const x = Number(v);
    return Number.isInteger(x) && x >= min && x <= max ? x : dflt;
  };
  return {
    period_lock_policy: LOCK_POLICIES.includes(policy) ? policy : 'off',
    period_stock_count_required: Number(row.distribution_period_stock_count_required ?? 0) === 1,
    period_close_reminder: Number(row.distribution_period_close_reminder ?? 1) === 1,
    period_backup_max_age_days: intIn(row.distribution_period_backup_max_age_days, 7, 0, 3650),
    excel_reminder_enabled: Number(row.distribution_excel_reminder_enabled ?? 1) === 1,
    // Approved: reminder only, auto-send stays OFF. The flag exists so
    // Settings can show it; no sender runs on it (manual share only).
    excel_auto_send_enabled: Number(row.distribution_excel_auto_send_enabled ?? 0) === 1,
    excel_recovery_sheet_default: Number(row.distribution_excel_recovery_sheet_default ?? 0) === 1,
    print_language: PRINT_LANGUAGES.includes(lang) ? lang : 'english',
    urdu_font_size: intIn(row.distribution_urdu_font_size, 100, 50, 200),
    print_previous_balance: Number(row.distribution_print_previous_balance ?? 1) === 1,
  };
}

async function loadModule4Settings(conn = pool) {
  await ensureModule4Schema().catch(() => {});
  let row = {};
  try {
    const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    row = rows[0] || {};
  } catch (_) { row = {}; }
  return module4Settings(row);
}

// ---- Schema (one spec -> SQLite + MySQL DDL, migrations, schema files) ----
const TABLES = [
  {
    name: 'distribution_periods',
    cols: [
      ['period', 'str7', 'NOT NULL'],
      ['status', 'str20', "NOT NULL DEFAULT 'open'"],
      ['closed_by', 'ref', 'NULL'], ['closed_at', 'datetime', 'NULL'],
      ['reopened_by', 'ref', 'NULL'], ['reopened_at', 'datetime', 'NULL'],
      ['unlock_authorized_by', 'ref', 'NULL'],
      ['unlock_reason', 'text', 'NULL'],
      ['close_count', 'int', 'NOT NULL DEFAULT 0'],
      ['unlock_count', 'int', 'NOT NULL DEFAULT 0'],
      ['receivable_total', 'money', 'NOT NULL DEFAULT 0'],
      ['payable_total', 'money', 'NOT NULL DEFAULT 0'],
      ['stock_value_total', 'money', 'NOT NULL DEFAULT 0'],
      ['cash_bank_total', 'money', 'NOT NULL DEFAULT 0'],
      ['claims_waiting_total', 'money', 'NOT NULL DEFAULT 0'],
      ['opening_snapshot', 'text', 'NULL'],
      ['backup_ref', 'str255', 'NULL'],
      ['notes', 'text', 'NULL'],
    ],
    uniques: [['dist_period_unique', 'period']],
    indexes: [['idx_dist_period_status', 'status, period']],
  },
  {
    name: 'distribution_period_events',
    cols: [
      ['period', 'str7', 'NOT NULL'],
      ['event', 'str40', 'NOT NULL'],
      ['user_id', 'ref', 'NULL'],
      ['authorizer_id', 'ref', 'NULL'],
      ['reason', 'text', 'NULL'],
      ['before_snapshot', 'text', 'NULL'],
      ['after_snapshot', 'text', 'NULL'],
      ['detail', 'text', 'NULL'],
    ],
    indexes: [['idx_dist_period_events_period', 'period, id']],
  },
  {
    name: 'distribution_year_closes',
    cols: [
      ['year', 'int', 'NOT NULL'],
      ['closed_by', 'ref', 'NULL'], ['closed_at', 'datetime', 'NULL'],
      ['opening_snapshot', 'text', 'NULL'],
      ['notes', 'text', 'NULL'],
    ],
    uniques: [['dist_year_close_unique', 'year']],
  },
  {
    name: 'distribution_excel_pack_logs',
    cols: [
      ['company_id', 'ref', 'NULL'],
      ['company_name', 'str255', 'NULL'],
      ['period_from', 'date', 'NULL'], ['period_to', 'date', 'NULL'],
      ['sheets', 'str255', 'NULL'],
      ['channel', 'str20', "NOT NULL DEFAULT 'download'"],
      ['recipient', 'str255', 'NULL'],
      ['totals', 'text', 'NULL'],
      ['generated_by', 'ref', 'NULL'],
    ],
    indexes: [['idx_dist_excel_pack_company', 'company_id, created_at']],
  },
];

function colType(kind, driver) {
  const sqlite = driver === 'sqlite';
  if (kind === 'ref') return sqlite ? 'INTEGER' : 'BIGINT UNSIGNED';
  if (kind === 'money') return sqlite ? 'NUMERIC(15,2)' : 'DECIMAL(15,2)';
  if (kind === 'date') return sqlite ? 'TEXT' : 'DATE';
  if (kind === 'datetime') return sqlite ? 'TEXT' : 'DATETIME';
  if (kind === 'int') return sqlite ? 'INTEGER' : 'INT';
  if (kind === 'text') return 'TEXT';
  const m = kind.match(/^str(\d+)$/);
  if (m) return `VARCHAR(${m[1]})`;
  return 'TEXT';
}
function tableDdl(driver = isSqlite ? 'sqlite' : 'mysql') {
  const sqlite = driver === 'sqlite';
  const out = [];
  for (const t of TABLES) {
    const cols = t.cols.map(([name, kind, tail]) => `${name} ${colType(kind, driver)} ${tail}`);
    const extra = [];
    for (const [uname, ucols] of t.uniques || []) {
      extra.push(sqlite ? `CONSTRAINT ${uname} UNIQUE (${ucols})` : `UNIQUE KEY ${uname} (${ucols})`);
    }
    if (!sqlite) {
      for (const [iname, icols] of t.indexes || []) extra.push(`KEY ${iname} (${icols})`);
    }
    if (sqlite) {
      out.push(`CREATE TABLE IF NOT EXISTS ${t.name} (\n`
        + '        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,\n        '
        + [...cols,
          'created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP',
          'updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP',
          ...extra].join(',\n        ')
        + ')');
      for (const [iname, icols] of t.indexes || []) {
        out.push(`CREATE INDEX IF NOT EXISTS ${iname} ON ${t.name} (${icols})`);
      }
    } else {
      out.push(`CREATE TABLE IF NOT EXISTS ${t.name} (\n`
        + '      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,\n      '
        + [...cols,
          'created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP',
          'updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP',
          ...extra].join(',\n      ')
        + '\n    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');
    }
  }
  return out;
}

let schemaReady = null;
function ensureModule4Schema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const dist = require('./distribution');
      const m2 = require('./distributionModule2');
      const m3 = require('./distributionModule3');
      await dist.ensureDistributionSchema().catch(() => {});
      await m2.ensureModule2Schema().catch(() => {});
      await m3.ensureModule3Schema().catch(() => {});
      for (const ddl of tableDdl()) {
        try { await pool.query(ddl); } catch (_) { /* migrator backstop */ }
      }
      const addColumns = async (table, cols) => {
        try {
          const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
          const have = new Set(existing.map((c) => c.Field));
          for (const [col, def] of cols) {
            if (!have.has(col)) {
              try { await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${def}`); } catch (_) { /* backstop */ }
            }
          }
        } catch (_) { /* table absent on bare DB */ }
      };
      await addColumns('settings', MODULE4_SETTINGS_COLUMNS);
      await addColumns('customers', MODULE4_CUSTOMER_COLUMNS);
      await addColumns('distribution_companies', MODULE4_COMPANY_COLUMNS);
      for (const name of MODULE4_PERMISSIONS) {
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
              AND p.name IN (${MODULE4_PERMISSIONS.map(() => '?').join(', ')})`,
          MODULE4_PERMISSIONS);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// ---- Period helpers ----
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const isPeriod = (v) => typeof v === 'string' && PERIOD_RE.test(v);
const periodOfDate = (date) => (isCalendarDate(dateOnly(date) || '') ? dateOnly(date).slice(0, 7) : null);
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
function periodLabel(period) {
  if (!isPeriod(period)) return String(period || '');
  return `${MONTH_NAMES[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;
}
function periodRange(period) {
  const [y, m] = period.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, '0')}` };
}
function nextPeriod(period) {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function lockMessage(period) {
  const label = periodLabel(period);
  const next = periodLabel(nextPeriod(period));
  return `${label} is closed. Use a ${next.split(' ')[0]} date, or ask a manager to unlock.`;
}

async function closedPeriods(conn = pool) {
  try {
    const [rows] = await conn.query(
      "SELECT period FROM distribution_periods WHERE status = 'closed'");
    return new Set(rows.map((r) => String(r.period)));
  } catch (_) { return new Set(); }
}

// Badge fields for list/show/ledger rows (Module 4 integration):
// policy-INDEPENDENT — a closed period badges its records even when
// the lock policy is Off/Warn, because the period IS closed; only
// enforcement follows the policy. Adds period_locked (bool),
// locked_period ('YYYY-MM' or null) and period_label ('December
// 2026' or null) computed from the row's document date. Rows keep
// every existing field; a missing table degrades to all-unlocked.
async function attachPeriodLock(rows, dateField = 'date', conn = pool) {
  const list = Array.isArray(rows) ? rows : [rows];
  const closed = list.length ? await closedPeriods(conn) : new Set();
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const period = periodOfDate(row[dateField]);
    const locked = !!period && closed.has(period);
    row.period_locked = locked;
    row.locked_period = locked ? period : null;
    row.period_label = locked ? periodLabel(period) : null;
  }
  return rows;
}

async function recordPeriodEvent(conn, {
  period, event, userId = null, authorizerId = null, reason = null,
  before = null, after = null, detail = null,
}) {
  await conn.query(
    `INSERT INTO distribution_period_events
       (period, event, user_id, authorizer_id, reason, before_snapshot, after_snapshot, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [period, event, userId, authorizerId, reason,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
      detail === null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail))]);
}

// Central check. dates: array of YYYY-MM-DD (document dates touched).
// Returns { policy, locked_periods } when allowed. Throws an error
// with .status/.body: 423 period_locked under Enforce; 409
// period_lock_warn (requires_confirm) under Warn without confirm.
// With confirm under Warn the caller must audit (the guard middleware
// audits on successful response; direct callers pass auditDetail to
// have this function write the warn audit row itself).
async function assertPeriodWritable(conn, dates, user, {
  confirmWarn = false, auditDetail = null,
} = {}) {
  const settingsRow = conn === pool
    ? await getCachedSettings(pool).catch(() => ({}))
    : ((await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1').catch(() => [[]]))[0][0] || {});
  const { period_lock_policy: policy } = module4Settings(settingsRow);
  if (policy === 'off') return { policy, locked_periods: [] };
  const periods = [...new Set((dates || []).map(periodOfDate).filter(Boolean))];
  if (!periods.length) return { policy, locked_periods: [] };
  const closed = await closedPeriods(conn);
  const locked = periods.filter((p) => closed.has(p));
  if (!locked.length) return { policy, locked_periods: [] };
  const period = locked[0];
  const message = lockMessage(period);
  if (policy === 'enforce') {
    const e = new Error(message);
    e.status = 423;
    e.body = {
      message, code: 'period_locked', period, period_label: periodLabel(period),
      locked_periods: locked, policy,
    };
    throw e;
  }
  // Warn
  if (!confirmWarn) {
    const e = new Error(`${message} If this change is correct, confirm to save it in the closed month.`);
    e.status = 409;
    e.body = {
      message: e.message, code: 'period_lock_warn', requires_confirm: true,
      period, period_label: periodLabel(period), locked_periods: locked, policy,
    };
    throw e;
  }
  if (auditDetail !== null) {
    await ensureModule4Schema().catch(() => {});
    for (const p of locked) {
      // eslint-disable-next-line no-await-in-loop
      await recordPeriodEvent(conn, {
        period: p, event: 'warn_posting', userId: user?.id || null,
        detail: auditDetail,
      }).catch(() => {});
    }
  }
  return { policy, locked_periods: locked, warn_confirmed: true };
}

// ---- Guard middleware: every dated posting path ----
// Spec: { body: [field...] (also nested rows[]/allocations[] handled),
//         existing: [table, dateColumn] with the id in capture group 1,
//         bulkRows: [table, dateColumn] ids+dates in body.rows[],
//         today: posting date defaults to today when body has none,
//         label: plain words for the warn audit }
const POST = ['POST']; const PUT = ['PUT', 'PATCH']; const DEL = ['DELETE'];
const GUARD_ROUTES = [
  // Sale invoices: create / edit / reverse / delete / meta edit /
  // convert home-use / make-regular (existing invoice date).
  { m: POST, re: /^\/api\/sale-invoices$/, body: ['date'], today: true, label: 'Sale invoice create' },
  { m: PUT, re: /^\/api\/sale-invoices\/(\d+)$/, body: ['date'], existing: ['sale_invoices', 'date'], label: 'Sale invoice edit' },
  { m: PUT, re: /^\/api\/sale-invoices\/(\d+)\/meta$/, body: ['date'], existing: ['sale_invoices', 'date'], label: 'Sale invoice meta edit' },
  { m: POST, re: /^\/api\/sale-invoices\/(\d+)\/reverse$/, existing: ['sale_invoices', 'date'], label: 'Sale invoice reverse' },
  { m: DEL, re: /^\/api\/sale-invoices\/(\d+)$/, existing: ['sale_invoices', 'date'], label: 'Sale invoice delete' },
  { m: POST, re: /^\/api\/sale-invoices\/(\d+)\/convert-home-use$/, body: ['date', 'issue_date'], existing: ['sale_invoices', 'date'], label: 'Convert to home use' },
  { m: POST, re: /^\/api\/sale-invoices\/(\d+)\/make-regular-customer$/, body: ['date'], existing: ['sale_invoices', 'date'], label: 'Make regular sale' },
  // Purchase invoices (+ PO receive creates a purchase invoice).
  { m: POST, re: /^\/api\/purchase-invoices$/, body: ['posted_date', 'date'], today: true, label: 'Purchase invoice create' },
  { m: PUT, re: /^\/api\/purchase-invoices\/(\d+)$/, body: ['posted_date', 'date'], existing: ['purchase_invoices', 'posted_date'], label: 'Purchase invoice edit' },
  { m: POST, re: /^\/api\/purchase-invoices\/(\d+)\/reverse$/, existing: ['purchase_invoices', 'posted_date'], label: 'Purchase invoice reverse' },
  { m: DEL, re: /^\/api\/purchase-invoices\/(\d+)$/, existing: ['purchase_invoices', 'posted_date'], label: 'Purchase invoice delete' },
  { m: POST, re: /^\/api\/purchase-orders\/(\d+)\/receive$/, body: ['posted_date', 'date', 'receive_date'], today: true, label: 'Purchase order receive' },
  // Returns (a new-period return against a locked bill stays allowed:
  // only the return's own date is checked).
  { m: POST, re: /^\/api\/sale-returns$/, body: ['date'], today: true, label: 'Sale return create' },
  { m: PUT, re: /^\/api\/sale-returns\/(\d+)$/, body: ['date'], existing: ['sale_returns', 'date'], label: 'Sale return edit' },
  { m: DEL, re: /^\/api\/sale-returns\/(\d+)$/, existing: ['sale_returns', 'date'], label: 'Sale return delete' },
  { m: POST, re: /^\/api\/purchase-returns$/, body: ['date'], today: true, label: 'Purchase return create' },
  { m: PUT, re: /^\/api\/purchase-returns\/(\d+)$/, body: ['date'], existing: ['purchase_returns', 'date'], label: 'Purchase return edit' },
  { m: DEL, re: /^\/api\/purchase-returns\/(\d+)$/, existing: ['purchase_returns', 'date'], label: 'Purchase return delete' },
  // Payments (new-period collection against a locked bill allowed:
  // only the payment date is checked) + reverse/allocate/apply-credits
  // (allocating a locked-period payment rewrites locked ledgers).
  { m: POST, re: /^\/api\/payments$/, body: ['payment_date', 'date'], today: true, label: 'Payment create' },
  { m: POST, re: /^\/api\/payments\/(\d+)\/reverse$/, existing: ['payments', 'payment_date'], label: 'Payment reverse' },
  { m: POST, re: /^\/api\/payments\/(\d+)\/allocate$/, existing: ['payments', 'payment_date'], label: 'Payment allocate' },
  { m: POST, re: /^\/api\/payments\/apply-credits$/, applyCredits: true, label: 'Apply party credits' },
  // Manual ledgers: create / bulk edit / delete / settle-invoice.
  { m: POST, re: /^\/api\/customer-ledger$/, body: ['entry_date', 'date'], today: true, label: 'Customer ledger entry' },
  { m: PUT, re: /^\/api\/customer-ledger\/bulk$/, bulkRows: ['customer_ledgers', 'entry_date'], label: 'Customer ledger bulk edit' },
  { m: DEL, re: /^\/api\/customer-ledger\/(\d+)$/, existing: ['customer_ledgers', 'entry_date'], label: 'Customer ledger delete' },
  { m: POST, re: /^\/api\/customer-ledger\/settle-invoice$/, body: ['entry_date', 'date'], today: true, label: 'Customer settle invoice' },
  { m: POST, re: /^\/api\/supplier-ledger$/, body: ['entry_date', 'date'], today: true, label: 'Supplier ledger entry' },
  { m: PUT, re: /^\/api\/supplier-ledger\/bulk$/, bulkRows: ['supplier_ledgers', 'entry_date'], label: 'Supplier ledger bulk edit' },
  { m: DEL, re: /^\/api\/supplier-ledger\/(\d+)$/, existing: ['supplier_ledgers', 'entry_date'], label: 'Supplier ledger delete' },
  { m: POST, re: /^\/api\/supplier-ledger\/settle-invoice$/, body: ['entry_date', 'date'], today: true, label: 'Supplier settle invoice' },
  // Expenses + recurring generation (spawn dates are computed from
  // each recurring head exactly as the route does, so a spawn landing
  // in a locked month blocks; current-month spawns stay allowed).
  { m: POST, re: /^\/api\/expenses$/, body: ['date'], today: true, label: 'Expense create' },
  { m: PUT, re: /^\/api\/expenses\/(\d+)$/, body: ['date'], existing: ['expenses', 'date'], label: 'Expense edit' },
  { m: DEL, re: /^\/api\/expenses\/(\d+)$/, existing: ['expenses', 'date'], label: 'Expense delete' },
  { m: POST, re: /^\/api\/expenses\/process-recurring$/, recurringExpenses: true, label: 'Recurring expenses' },
  // Accounting journal entries.
  { m: POST, re: /^\/api\/accounting\/journal-entries$/, body: ['entry_date', 'date'], today: true, label: 'Journal entry' },
  { m: POST, re: /^\/api\/accounting\/journal-entries\/(\d+)\/reverse$/, existing: ['journal_entries', 'entry_date'], label: 'Journal reverse' },
  // Accounts: transfer / adjust (dated money moves).
  { m: POST, re: /^\/api\/accounts\/transfer$/, body: ['date', 'transfer_date'], today: true, label: 'Account transfer' },
  { m: POST, re: /^\/api\/accounts\/(\d+)\/adjust$/, body: ['date'], today: true, label: 'Account adjust' },
  // Cash drawer transaction (dated cash move).
  { m: POST, re: /^\/api\/cash-drawer\/transaction$/, body: ['date'], today: true, label: 'Cash drawer transaction' },
  // Stock: adjustments / disposals / stocktake finalize.
  { m: POST, re: /^\/api\/stock-adjustments$/, body: ['posted_date', 'date'], today: true, label: 'Stock adjustment' },
  { m: DEL, re: /^\/api\/stock-adjustments\/(\d+)$/, existing: ['stock_adjustments', 'posted_date'], label: 'Stock adjustment delete' },
  { m: POST, re: /^\/api\/stock-disposals$/, body: ['disposal_date', 'date'], today: true, label: 'Stock disposal' },
  { m: POST, re: /^\/api\/stock-disposals\/(\d+)\/(dispose|restore)$/, existing: ['stock_disposals', 'disposal_date'], label: 'Stock disposal post/restore' },
  { m: POST, re: /^\/api\/stocktake-sessions\/(\d+)\/finalize$/, body: ['date', 'posted_date'], today: true, label: 'Stocktake finalize' },
  // Home / personal use issues.
  { m: POST, re: /^\/api\/home-issues$/, body: ['date', 'issue_date'], today: true, label: 'Home issue create' },
  { m: POST, re: /^\/api\/home-issues\/(\d+)\/reverse$/, existing: ['home_issues', 'issue_date'], label: 'Home issue reverse' },
  // HR money: advances + payroll pay.
  { m: POST, re: /^\/api\/hr\/advances$/, body: ['date'], today: true, label: 'HR advance create' },
  { m: PUT, re: /^\/api\/hr\/advances\/(\d+)$/, body: ['date'], existing: ['employee_advances', 'date'], label: 'HR advance edit' },
  { m: DEL, re: /^\/api\/hr\/advances\/(\d+)$/, existing: ['employee_advances', 'date'], label: 'HR advance delete' },
  { m: POST, re: /^\/api\/hr\/advances\/(\d+)\/reverse$/, existing: ['employee_advances', 'date'], label: 'HR advance reverse' },
  { m: POST, re: /^\/api\/hr\/payroll-items\/(\d+)\/pay$/, body: ['date', 'payment_date'], today: true, label: 'Payroll item pay' },
  { m: POST, re: /^\/api\/hr\/payroll-runs\/(\d+)\/pay-all$/, body: ['date', 'payment_date'], today: true, label: 'Payroll pay all' },
  // Distribution Module 2: claim settlement (the posting moment),
  // held-settlement apply, settlement cancel, recovery collect,
  // day-book close difference posting.
  { m: POST, re: /^\/api\/distribution\/claims\/(\d+)\/settle$/, body: ['settlement_date', 'date'], today: true, label: 'Claim settlement' },
  { m: POST, re: /^\/api\/distribution\/claims\/settlements\/(\d+)\/apply$/, body: ['settlement_date', 'date'], today: true, label: 'Claim held settlement apply' },
  { m: POST, re: /^\/api\/distribution\/claims\/settlements\/(\d+)\/cancel$/, existing: ['distribution_claim_settlements', 'settlement_date'], label: 'Claim settlement cancel' },
  { m: POST, re: /^\/api\/distribution\/recovery\/collect$/, body: ['collection_date', 'payment_date', 'date'], today: true, label: 'Recovery collection' },
  { m: POST, re: /^\/api\/distribution\/books\/close$/, body: ['close_date', 'date'], today: true, label: 'Day book close' },
  // Distribution Module 3: gatepass create/close/cancel/freight
  // (close posts collection + returns; supply_date is the document
  // date), late-discount create/approve (approve posts the credit),
  // rest-bonus settle-end (posts discount/claim).
  { m: POST, re: /^\/api\/distribution\/gatepasses$/, body: ['supply_date', 'date'], today: true, label: 'Gatepass create' },
  { m: POST, re: /^\/api\/distribution\/gatepasses\/(\d+)\/close$/, body: ['close_date', 'collection_date', 'date'], existing: ['distribution_gatepasses', 'supply_date'], label: 'Gatepass close/collection' },
  { m: POST, re: /^\/api\/distribution\/gatepasses\/(\d+)\/cancel$/, existing: ['distribution_gatepasses', 'supply_date'], label: 'Gatepass cancel' },
  { m: POST, re: /^\/api\/distribution\/gatepasses\/(\d+)\/freight$/, existing: ['distribution_gatepasses', 'supply_date'], label: 'Gatepass freight' },
  { m: POST, re: /^\/api\/distribution\/late-discounts$/, body: ['discount_date', 'date'], today: true, label: 'Late discount create' },
  { m: POST, re: /^\/api\/distribution\/late-discounts\/(\d+)\/approve$/, body: ['discount_date', 'date'], existing: ['distribution_late_discounts', 'discount_date'], label: 'Late discount approve/post' },
  { m: POST, re: /^\/api\/distribution\/rest-bonus\/(\d+)\/settle-end$/, body: ['date'], today: true, label: 'Rest-bonus settle end' },
  // Insurance claim payments, zakat payments, advance-tax deposits,
  // loyalty adjust: dated money postings.
  { m: POST, re: /^\/api\/insurance\/claims\/(\d+)\/payments$/, body: ['payment_date', 'date'], today: true, label: 'Insurance claim payment' },
  { m: POST, re: /^\/api\/zakat\/snapshots\/(\d+)\/payments$/, body: ['payment_date', 'date'], today: true, label: 'Zakat payment' },
  { m: DEL, re: /^\/api\/zakat\/snapshots\/\d+\/payments\/(\d+)$/, existing: ['zakat_payments', 'payment_date'], label: 'Zakat payment delete' },
  { m: POST, re: /^\/api\/advance-tax\/deposits$/, body: ['deposit_date', 'date'], today: true, label: 'Advance tax deposit' },
  { m: POST, re: /^\/api\/loyalty\/customers\/(\d+)\/adjust$/, body: ['date'], today: true, label: 'Loyalty adjust' },
  // Imports commit (opening ledgers/invoices dated in the file): the
  // file dates are not visible here, so any locked period blocks the
  // commit until unlock (imports are a setup-time action).
  { m: POST, re: /^\/api\/[^/]+\/import\/commit$/, anyLocked: true, label: 'Import commit' },
  // Fix E-B3: whole-database sqlite import commit rewrites history —
  // same any-locked block (its path does not match the import regex).
  { m: POST, re: /^\/api\/settings\/sqlite-import\/commit$/, anyLocked: true, label: 'SQLite import commit' },
  // Fix E-B3 bypasses: dated distribution/HR documents created into a
  // locked month (claim draft, scheme window, payroll month).
  { m: POST, re: /^\/api\/distribution\/claims$/, body: ['claim_date'], today: true, label: 'Claim create' },
  { m: PUT, re: /^\/api\/distribution\/claims\/(\d+)$/, body: ['claim_date'], existing: ['distribution_claims', 'claim_date'], label: 'Claim edit' },
  { m: POST, re: /^\/api\/distribution\/schemes$/, body: ['valid_from', 'valid_to'], label: 'Scheme create' },
  { m: PUT, re: /^\/api\/distribution\/schemes\/(\d+)$/, body: ['valid_from', 'valid_to'], label: 'Scheme edit' },
  { m: POST, re: /^\/api\/hr\/payroll-runs\/generate$/, periodMonth: true, label: 'Payroll generate' },
  // Fix E-B3: silent stock / opening-balance rewrites defeat the close
  // snapshot. A product quantity CHANGE (not a name/price edit) or a
  // non-zero/changed account opening balance is blocked while ANY
  // period is closed — use a dated stock adjustment / journal in the
  // open month instead. Conditional specs resolve in guardDates.
  { m: PUT, re: /^\/api\/products\/(\d+)$/, productQuantity: true, label: 'Product quantity edit' },
  { m: POST, re: /^\/api\/accounts$/, accountOpening: true, label: 'Account opening balance' },
  { m: PUT, re: /^\/api\/accounts\/(\d+)$/, accountOpening: true, label: 'Account opening balance edit' },
];

function bodyDates(body, fields) {
  const out = [];
  for (const f of fields || []) {
    const v = body?.[f];
    if (v !== undefined && v !== null && v !== '' && isCalendarDate(dateOnly(v))) {
      out.push(dateOnly(v));
    }
  }
  return out;
}

async function guardDates(req, spec, match) {
  const body = req.body || {};
  const dates = bodyDates(body, spec.body);
  if (spec.existing && match[1]) {
    const [table, col] = spec.existing;
    try {
      const [rows] = await pool.query(
        `SELECT ${col} AS d FROM ${table} WHERE id = ? LIMIT 1`, [Number(match[1])]);
      if (rows.length && isCalendarDate(dateOnly(rows[0].d))) dates.push(dateOnly(rows[0].d));
    } catch (_) { /* table absent: the route itself will answer */ }
  }
  if (spec.bulkRows && Array.isArray(body.rows)) {
    const [table, col] = spec.bulkRows;
    for (const r of body.rows) {
      if (r && isCalendarDate(dateOnly(r.entry_date || r.date))) {
        dates.push(dateOnly(r.entry_date || r.date));
      }
    }
    const ids = body.rows.map((r) => Number(r?.id)).filter((x) => x > 0);
    if (ids.length) {
      try {
        const [rows] = await pool.query(
          `SELECT ${col} AS d FROM ${table} WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
        for (const r of rows) if (isCalendarDate(dateOnly(r.d))) dates.push(dateOnly(r.d));
      } catch (_) { /* route answers */ }
    }
  }
  if (spec.applyCredits) {
    // applyPartyCredits consumes the party's unapplied posted credits
    // oldest-first (allocations name invoices, not payments), so the
    // dates that matter are those credits' payment dates.
    const ids = Array.isArray(body.allocations)
      ? body.allocations.map((a) => Number(a?.payment_id)).filter((x) => x > 0) : [];
    try {
      if (ids.length) {
        const [rows] = await pool.query(
          `SELECT payment_date AS d FROM payments WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
        for (const r of rows) if (isCalendarDate(dateOnly(r.d))) dates.push(dateOnly(r.d));
      } else if (['customer', 'supplier'].includes(body.party_type) && Number(body.party_id) > 0) {
        const [rows] = await pool.query(
          `SELECT payment_date AS d FROM payments
            WHERE party_type = ? AND party_id = ? AND status = 'posted'
              AND unapplied_amount > 0
            ORDER BY payment_date ASC, id ASC`,
          [body.party_type, Number(body.party_id)]);
        for (const r of rows) if (isCalendarDate(dateOnly(r.d))) dates.push(dateOnly(r.d));
      }
    } catch (_) { /* route answers */ }
  }
  if (spec.recurringExpenses) {
    // Mirror expenses.js process-recurring: each recurring head spawns
    // next dates (weekly +7d, monthly/yearly same day clamped) up to
    // today, max 12 per head. Those spawn dates are the posting dates.
    try {
      const [heads] = await pool.query(
        `SELECT date, recurring_frequency FROM expenses
          WHERE is_recurring = 1
            AND recurring_frequency IN ('weekly', 'monthly', 'yearly')
            AND deleted_at IS NULL ORDER BY date, id`);
      const today = todayStr();
      for (const head of heads) {
        let cur = dateOnly(head.date);
        for (let i = 0; i < 12 && isCalendarDate(cur); i++) {
          const base = new Date(`${cur}T00:00:00Z`);
          let next;
          if (head.recurring_frequency === 'weekly') {
            base.setUTCDate(base.getUTCDate() + 7);
            next = base.toISOString().slice(0, 10);
          } else {
            const months = head.recurring_frequency === 'monthly' ? 1 : 12;
            const day = base.getUTCDate();
            const totalMonth = base.getUTCMonth() + months;
            const year = base.getUTCFullYear() + Math.floor(totalMonth / 12);
            const month = ((totalMonth % 12) + 12) % 12;
            const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
            next = new Date(Date.UTC(year, month, Math.min(day, lastDay)))
              .toISOString().slice(0, 10);
          }
          if (next > today) break;
          dates.push(next);
          cur = next;
        }
      }
    } catch (_) { /* route answers */ }
  }
  if (spec.periodMonth) {
    const pm = String(body.period_month || '');
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(pm)) dates.push(`${pm}-01`);
  }
  if (spec.productQuantity && match[1]
    && body.quantity !== undefined && body.quantity !== null && body.quantity !== '') {
    try {
      const [rows] = await pool.query(
        'SELECT quantity FROM products WHERE id = ? LIMIT 1', [Number(match[1])]);
      if (rows.length && Number(rows[0].quantity || 0) !== Number(body.quantity)) {
        const closed = await closedPeriods(pool);
        for (const p of closed) dates.push(`${p}-01`);
      }
    } catch (_) { /* route answers */ }
  }
  if (spec.accountOpening
    && body.opening_balance !== undefined && body.opening_balance !== null
    && body.opening_balance !== '') {
    let changed = Number(body.opening_balance) !== 0;
    if (match[1]) {
      try {
        const [rows] = await pool.query(
          'SELECT opening_balance FROM accounts WHERE id = ? LIMIT 1', [Number(match[1])]);
        changed = rows.length
          && Number(rows[0].opening_balance || 0) !== Number(body.opening_balance);
      } catch (_) { changed = false; }
    }
    if (changed) {
      const closed = await closedPeriods(pool);
      for (const p of closed) dates.push(`${p}-01`);
    }
  }
  if (spec.anyLocked) {
    const closed = await closedPeriods(pool);
    for (const p of closed) dates.push(`${p}-01`);
  }
  if (spec.today && !dates.length) dates.push(todayStr());
  return [...new Set(dates)];
}

async function resolveGuardUser(req) {
  try {
    const header = String(req.headers.authorization || '');
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
    if (!bearer) return null;
    const { findTokenRow, tokenExpired, loadUserWithAccess } = require('../auth');
    const row = await findTokenRow(bearer);
    if (!row || row.invalid || tokenExpired(row)) return null;
    return await loadUserWithAccess(row.tokenable_id);
  } catch (_) { return null; }
}

// Express middleware. Mounted in index.js after idempotency/audit and
// before every router. Fast path: policy Off (default) costs one
// cached settings read; non-posting routes pass untouched.
function periodLockGuard(req, res, next) {
  (async () => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    const path = req.path || '';
    let spec = null; let match = null;
    for (const route of GUARD_ROUTES) {
      if (!route.m.includes(req.method)) continue;
      const mm = path.match(route.re);
      if (mm) { spec = route; match = mm; break; }
    }
    if (!spec) return next();
    const settingsRow = await getCachedSettings(pool).catch(() => ({}));
    const { period_lock_policy: policy } = module4Settings(settingsRow);
    if (policy === 'off') return next();
    await ensureModule4Schema().catch(() => {});
    const dates = await guardDates(req, spec, match);
    const confirm = req.body?.period_lock_confirm === true
      || req.body?.period_lock_confirm === 1
      || req.body?.period_lock_confirm === '1'
      || req.headers['x-period-lock-confirm'] === '1';
    let result;
    try {
      result = await assertPeriodWritable(pool, dates, null, { confirmWarn: confirm });
    } catch (e) {
      if (e.status && e.body) return res.status(e.status).json(e.body);
      throw e;
    }
    if (result.warn_confirmed && result.locked_periods.length) {
      // Audit the confirmed Warn posting once it actually succeeds:
      // wrap res.end so the audit row is written before the client
      // sees the response (no race for the reader of the audit log).
      const locked = result.locked_periods;
      const label = spec.label;
      const origEnd = res.end.bind(res);
      let ended = false;
      res.end = function wrappedEnd(...args) {
        if (ended) return origEnd(...args);
        ended = true;
        const status = res.statusCode || 200;
        if (status >= 400) return origEnd(...args);
        (async () => {
          const user = await resolveGuardUser(req);
          for (const p of locked) {
            // eslint-disable-next-line no-await-in-loop
            await recordPeriodEvent(pool, {
              period: p, event: 'warn_posting', userId: user?.id || null,
              detail: { action: label, method: req.method, path, dates },
            }).catch(() => {});
          }
        })().finally(() => origEnd(...args));
        return res;
      };
    }
    return next();
  })().catch(next);
}

module.exports = {
  LOCK_POLICIES, PRINT_LANGUAGES,
  MODULE4_SETTINGS_COLUMNS, MODULE4_PERMISSIONS,
  MODULE4_CUSTOMER_COLUMNS, MODULE4_COMPANY_COLUMNS, TABLES,
  module4Settings, loadModule4Settings, ensureModule4Schema,
  _tableDdl: tableDdl,
  isPeriod, periodOfDate, periodLabel, periodRange, nextPeriod, lockMessage,
  closedPeriods, attachPeriodLock, recordPeriodEvent, assertPeriodWritable,
  GUARD_ROUTES, periodLockGuard,
  _r2: r2, _n: n, _dateOnly: dateOnly,
};

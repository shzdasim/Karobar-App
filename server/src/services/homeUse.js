// Home / Personal Use issue (HU- series, 2026-12-14, Malik approved).
//
// Goods taken home / staff / samples / shop use are NOT sales: stock
// leaves at batch cost and the debit lands where it belongs —
//   drawings       -> 3200 Owner's Drawings (equity, below profit)
//   welfare        -> 5350 Staff Welfare (OpEx)
//   salary_advance -> 1510 Staff Advances + employee advance_balance
//   promotion      -> 5360 Samples & Promotion (OpEx)
//   consumables    -> 5370 Store Consumables (OpEx)
// Credit is always 1300 Merchandise Inventory. No revenue, no
// receivable, no cash, no tax/FBR/loyalty/refill pollution — the old
// "home" credit customer did all of that (see proposal report).
//
// Categories are USER-CONFIGURABLE (Malik: "open it to make as user
// want"): defaults seeded, shop adds/edits/deactivates its own, each
// mapped to one accounting treatment above. Issues snapshot the
// category name + treatment so later edits never rewrite history.
const { pool } = require('../db');
const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const { r2 } = require('./invoiceCalc');

const TREATMENTS = {
  drawings: {
    label: "Owner's Drawings",
    account: { code: '3200', name: "Owner's Drawings & Distributions", account_type: 'equity', sub_type: 'equity', normal_balance: 'debit', system_key: 'owners_drawings', description: 'Personal withdrawals and profit distributions to owners/partners' },
  },
  welfare: {
    label: 'Staff Welfare (free)',
    account: { code: '5350', name: 'Staff Welfare & Personal Issues', account_type: 'expense', sub_type: 'operating_expense', normal_balance: 'debit', system_key: 'staff_welfare', description: 'Goods issued free to staff (personal use)' },
  },
  salary_advance: {
    label: 'Staff Salary Advance (deduct)',
    account: { code: '1510', name: 'Staff Advances Receivable', account_type: 'asset', sub_type: 'current_asset', normal_balance: 'debit', system_key: 'staff_advances_receivable', description: 'Salary advances and goods issued to staff against salary' },
  },
  promotion: {
    label: 'Samples & Promotion',
    account: { code: '5360', name: 'Samples & Promotion', account_type: 'expense', sub_type: 'operating_expense', normal_balance: 'debit', system_key: 'samples_promotion', description: 'Doctor samples and promotional free issues' },
  },
  consumables: {
    label: 'Store Consumables',
    account: { code: '5370', name: 'Store Consumables', account_type: 'expense', sub_type: 'operating_expense', normal_balance: 'debit', system_key: 'store_consumables', description: 'Goods consumed inside the shop (cleaning, first aid, packing)' },
  },
};
const TREATMENT_KEYS = Object.keys(TREATMENTS);
const INVENTORY_ACCOUNT = {
  code: '1300', name: 'Merchandise Inventory (Stock-on-Hand)', account_type: 'asset',
  sub_type: 'inventory', normal_balance: 'debit', system_key: 'merchandise_inventory',
  description: 'On-hand product inventory valued at weighted-average cost',
};

const DEFAULT_CATEGORIES = [
  { name: 'Family / Home', code: 'family_home', accounting_treatment: 'drawings', description: 'Owner and family personal use', sort_order: 1 },
  { name: 'Staff (Free)', code: 'staff_free', accounting_treatment: 'welfare', description: 'Free personal items for staff', sort_order: 2 },
  { name: 'Staff (Salary Deduct)', code: 'staff_salary', accounting_treatment: 'salary_advance', description: 'Staff items recovered from salary', sort_order: 3 },
  { name: 'Doctor Sample', code: 'doctor_sample', accounting_treatment: 'promotion', description: 'Samples given to doctors', sort_order: 4 },
  { name: 'Shop Use', code: 'shop_use', accounting_treatment: 'consumables', description: 'Consumed inside the shop', sort_order: 5 },
];

const PERMISSIONS = [
  'home-issue.view', 'home-issue.create', 'home-issue.manage',
  'home-issue.approve', 'home-issue.migrate',
];

function categoriesTableSql(sqlite) {
  if (sqlite) return `CREATE TABLE IF NOT EXISTS home_issue_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    name VARCHAR(120) NOT NULL,
    code VARCHAR(60) NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    description VARCHAR(500) NULL,
    is_system INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  )`;
  return `CREATE TABLE IF NOT EXISTS home_issue_categories (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    code VARCHAR(60) NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    description VARCHAR(500) NULL,
    is_system TINYINT(1) NOT NULL DEFAULT 0,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY home_issue_categories_code_unique (code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
}

function issuesTableSql(sqlite) {
  if (sqlite) return `CREATE TABLE IF NOT EXISTS home_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    posted_number VARCHAR(30) NOT NULL,
    issue_date TEXT NOT NULL,
    category_id INTEGER NULL,
    category_name VARCHAR(120) NOT NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    person_name VARCHAR(255) NOT NULL,
    employee_id INTEGER NULL,
    note TEXT NULL,
    total_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_retail NUMERIC(15,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'posted',
    journal_entry_id INTEGER NULL,
    employee_advance_id INTEGER NULL,
    approved_by INTEGER NULL,
    approval_method VARCHAR(30) NULL,
    source VARCHAR(30) NOT NULL DEFAULT 'manual',
    migrated_from_invoice_id INTEGER NULL,
    user_id INTEGER NULL,
    terminal_id INTEGER NULL,
    reversed_by INTEGER NULL,
    reversed_at TEXT NULL,
    reversal_reason VARCHAR(500) NULL,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT home_issues_category_id_fk FOREIGN KEY (category_id) REFERENCES home_issue_categories (id) ON DELETE SET NULL
  )`;
  return `CREATE TABLE IF NOT EXISTS home_issues (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    posted_number VARCHAR(30) NOT NULL,
    issue_date DATE NOT NULL,
    category_id BIGINT UNSIGNED NULL,
    category_name VARCHAR(120) NOT NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    person_name VARCHAR(255) NOT NULL,
    employee_id BIGINT UNSIGNED NULL,
    note TEXT NULL,
    total_cost DECIMAL(15,2) NOT NULL DEFAULT 0,
    total_retail DECIMAL(15,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'posted',
    journal_entry_id BIGINT UNSIGNED NULL,
    employee_advance_id BIGINT UNSIGNED NULL,
    approved_by BIGINT UNSIGNED NULL,
    approval_method VARCHAR(30) NULL,
    source VARCHAR(30) NOT NULL DEFAULT 'manual',
    migrated_from_invoice_id BIGINT UNSIGNED NULL,
    user_id BIGINT UNSIGNED NULL,
    terminal_id BIGINT UNSIGNED NULL,
    reversed_by BIGINT UNSIGNED NULL,
    reversed_at TIMESTAMP NULL,
    reversal_reason VARCHAR(500) NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY home_issues_posted_number_unique (posted_number),
    KEY idx_home_issues_date (issue_date),
    KEY idx_home_issues_category (category_id),
    KEY idx_home_issues_migrated_invoice (migrated_from_invoice_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
}

function itemsTableSql(sqlite) {
  if (sqlite) return `CREATE TABLE IF NOT EXISTS home_issue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    home_issue_id INTEGER NOT NULL,
    product_id INTEGER NOT NULL,
    product_name VARCHAR(255) NULL,
    batch_number VARCHAR(255) NULL,
    expiry TEXT NULL,
    pack_size INTEGER NULL,
    pack_qty NUMERIC(15,2) NOT NULL DEFAULT 0,
    unit_qty INTEGER NOT NULL DEFAULT 0,
    quantity_units INTEGER NOT NULL DEFAULT 0,
    unit_cost NUMERIC(15,4) NOT NULL DEFAULT 0,
    total_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    unit_retail NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_retail NUMERIC(15,2) NOT NULL DEFAULT 0,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT home_issue_items_issue_fk FOREIGN KEY (home_issue_id) REFERENCES home_issues (id) ON DELETE CASCADE
  )`;
  return `CREATE TABLE IF NOT EXISTS home_issue_items (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    home_issue_id BIGINT UNSIGNED NOT NULL,
    product_id BIGINT UNSIGNED NOT NULL,
    product_name VARCHAR(255) NULL,
    batch_number VARCHAR(255) NULL,
    expiry DATE NULL,
    pack_size INT NULL,
    pack_qty DECIMAL(15,2) NOT NULL DEFAULT 0,
    unit_qty INT NOT NULL DEFAULT 0,
    quantity_units INT NOT NULL DEFAULT 0,
    unit_cost DECIMAL(15,4) NOT NULL DEFAULT 0,
    total_cost DECIMAL(15,2) NOT NULL DEFAULT 0,
    unit_retail DECIMAL(15,2) NOT NULL DEFAULT 0,
    total_retail DECIMAL(15,2) NOT NULL DEFAULT 0,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_home_issue_items_issue (home_issue_id),
    KEY idx_home_issue_items_product (product_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
}

let schemaReady = null;
function ensureHomeUseSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(categoriesTableSql(isSqlite));
      await pool.query(issuesTableSql(isSqlite));
      await pool.query(itemsTableSql(isSqlite));
      for (const idx of [
        'CREATE UNIQUE INDEX IF NOT EXISTS home_issues_posted_number_unique ON home_issues (posted_number)',
        'CREATE INDEX IF NOT EXISTS idx_home_issues_date ON home_issues (issue_date)',
        'CREATE INDEX IF NOT EXISTS idx_home_issues_category ON home_issues (category_id)',
        'CREATE INDEX IF NOT EXISTS idx_home_issues_migrated_invoice ON home_issues (migrated_from_invoice_id)',
        'CREATE INDEX IF NOT EXISTS idx_home_issue_items_issue ON home_issue_items (home_issue_id)',
        'CREATE INDEX IF NOT EXISTS idx_home_issue_items_product ON home_issue_items (product_id)',
        'CREATE UNIQUE INDEX IF NOT EXISTS home_issue_categories_code_unique ON home_issue_categories (code)',
      ]) {
        try { await pool.query(isSqlite ? idx : idx.replace('IF NOT EXISTS ', '')); } catch (_) { /* exists */ }
      }
      // Settings: PIN approval threshold (Malik: Rs.2,000, owner exempt).
      try {
        const [cols] = await pool.query('SHOW COLUMNS FROM settings');
        if (!cols.some((c) => c.Field === 'home_issue_pin_threshold')) {
          await pool.query(`ALTER TABLE settings ADD COLUMN home_issue_pin_threshold ${isSqlite ? 'NUMERIC(15,2)' : 'DECIMAL(15,2)'} NOT NULL DEFAULT 2000`);
        }
      } catch (_) { /* migrator backstop */ }
      // Default categories (only seed a code once; user edits survive).
      for (const cat of DEFAULT_CATEGORIES) {
        const [existing] = await pool.query(
          'SELECT id FROM home_issue_categories WHERE code = ? LIMIT 1', [cat.code]);
        if (!existing.length) {
          await pool.query(
            `INSERT INTO home_issue_categories
               (name, code, accounting_treatment, description, is_system, is_active, sort_order)
             VALUES (?, ?, ?, ?, 1, 1, ?)`,
            [cat.name, cat.code, cat.accounting_treatment, cat.description, cat.sort_order]);
        }
      }
      // Permissions + Admin grant (existing DBs never re-run seed).
      try {
        for (const name of PERMISSIONS) {
          await pool.query(
            isSqlite
              ? "INSERT OR IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')"
              : "INSERT IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')",
            [name]);
        }
        const [adminRoles] = await pool.query(
          "SELECT id FROM roles WHERE name IN ('Admin', 'admin', 'super-admin')");
        const [permRows] = await pool.query(
          `SELECT id FROM permissions WHERE name IN (${PERMISSIONS.map(() => '?').join(',')})`,
          PERMISSIONS);
        for (const role of adminRoles) {
          for (const perm of permRows) {
            await pool.query(
              isSqlite
                ? 'INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id) VALUES (?, ?)'
                : 'INSERT IGNORE INTO role_has_permissions (permission_id, role_id) VALUES (?, ?)',
              [perm.id, role.id]);
          }
        }
      } catch (_) { /* permissions tables absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

async function ensureAccount(conn, def) {
  const [rows] = await conn.query(
    'SELECT * FROM chart_of_accounts WHERE system_key = ? OR code = ? ORDER BY id LIMIT 1',
    [def.system_key, def.code]);
  if (rows.length) return rows[0];
  const [ins] = await conn.query(
    `INSERT INTO chart_of_accounts
       (code, name, account_type, sub_type, normal_balance, system_key,
        opening_balance, is_system, is_active, description)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1, ?)`,
    [def.code, def.name, def.account_type, def.sub_type, def.normal_balance,
     def.system_key, def.description]);
  const [created] = await conn.query('SELECT * FROM chart_of_accounts WHERE id = ? LIMIT 1', [ins.insertId]);
  return created[0];
}

// Post Dr treatment / Cr inventory. Returns journal entry id (null when
// total is zero — free goods still move stock, no journal needed).
async function postHomeIssueJournal(conn, { issue, treatment, totalCost, userId, terminalId, reversal = false }) {
  const amount = r2(totalCost);
  if (!(amount > 0)) return null;
  const debitAcc = await ensureAccount(conn, TREATMENTS[treatment].account);
  const creditAcc = await ensureAccount(conn, INVENTORY_ACCOUNT);
  const [[cnt]] = await conn.query(
    "SELECT COUNT(*) AS n FROM journal_entries WHERE entry_number LIKE 'JE-HU-%'");
  const entryNumber = `JE-HU-${String(Number(cnt.n) + 1).padStart(6, '0')}`;
  const desc = reversal
    ? `Home use reversal ${issue.posted_number} (${issue.category_name} — ${issue.person_name})`
    : `Home use ${issue.posted_number} (${issue.category_name} — ${issue.person_name})`;
  const [ins] = await conn.query(
    `INSERT INTO journal_entries
       (entry_number, entry_date, reference_type, reference_number, account_id,
        description, total_debit, total_credit, status, created_by, terminal_id)
     VALUES (?, ?, 'home_issue', ?, NULL, ?, ?, ?, 'posted', ?, ?)`,
    [entryNumber, issue.issue_date, issue.posted_number, desc, amount, amount,
     userId ?? null, terminalId ?? null]);
  const lines = reversal
    ? [
      [creditAcc.id, amount, 0, `Inventory restored — ${issue.posted_number}`],
      [debitAcc.id, 0, amount, `${TREATMENTS[treatment].label} reversed — ${issue.posted_number}`],
    ]
    : [
      [debitAcc.id, amount, 0, `${TREATMENTS[treatment].label} — ${issue.posted_number} (${issue.person_name})`],
      [creditAcc.id, 0, amount, `Inventory issued — ${issue.posted_number}`],
    ];
  for (const [accId, debit, credit, lineDesc] of lines) {
    await conn.query(
      `INSERT INTO journal_entry_lines
         (journal_entry_id, chart_of_account_id, party_type, party_id, description, debit, credit)
       VALUES (?, ?, NULL, NULL, ?, ?, ?)`,
      [ins.insertId, accId, lineDesc, debit, credit]);
  }
  return ins.insertId;
}

function serializeCategory(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: row.name,
    code: row.code || null,
    accounting_treatment: row.accounting_treatment,
    treatment_label: TREATMENTS[row.accounting_treatment]?.label || row.accounting_treatment,
    description: row.description || null,
    is_system: Number(row.is_system) === 1,
    is_active: Number(row.is_active) === 1,
    sort_order: Number(row.sort_order || 0),
  };
}

module.exports = {
  TREATMENTS, TREATMENT_KEYS, DEFAULT_CATEGORIES, PERMISSIONS,
  ensureHomeUseSchema, ensureAccount, postHomeIssueJournal, serializeCategory,
  categoriesTableSql, issuesTableSql, itemsTableSql,
};

// Advance income tax u/s 236H (2026-12-14, Malik approved; R&D:
// zakat-advance-tax-rd.md). Section 236H: a distributor/dealer/wholesaler
// collects advance tax on sales to retailers — 0.5% if the buyer is on
// the Active Taxpayer List (ATL), 2.5% if not. Adjustable in the buyer's
// annual return, excess refundable. It is NOT an expense and NOT revenue:
//   purchase side  Dr Advance Tax Receivable (asset, GL 1450)
//   wholesale sale Cr WHT Payable 236H (liability, GL 2300)
// Retail/POS sales to end consumers NEVER carry it.
//
// Money contract:
//   Wholesale sale: server computes rate from the customer's ATL status
//   on the goods base (after item+bill discount, excluding GST).
//   charge mode (default): amount added to invoice total, customer pays.
//   absorb mode: total unchanged, shop bears it as a margin cost, the
//   liability to FBR is identical and the credit still belongs to the
//   customer. Per-invoice override: advance_tax_mode charge|absorb|none
//   (none = exempt buyer / certificate; recorded, amount 0).
//   Purchase: supplier-charged amount recorded (client may pass the
//   actual advance_tax_amount from the supplier invoice + CPR no.;
//   otherwise computed from the shop's own ATL status). Added to the
//   payable total, excluded from stock cost.
//   Returns reduce the entry proportionally (signed adjustment entries).
//
// Ledger: advance_tax_entries is the single source for receivable /
// payable balances, CPR + challan/deposit tracking and the quarterly /
// annual exports. One live entry per (invoice_type, invoice_id) for
// invoice-born rows, synced inside the invoice transaction; deposits
// allocate FIFO against collected entries (deposited_amount).
const { pool } = require('../db');
const { fail, r2 } = require('./invoiceCalc');
const { emitActorEvent, currentTerminalId } = require('./actorContext');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const SECTION = '236H';
const ATL_STATUSES = ['atl', 'non_atl', 'unknown', 'exempt'];

const SETTINGS_COLUMNS = [
  ['advance_tax_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['advance_tax_shop_atl', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['advance_tax_atl_rate', 'DECIMAL(5,2) NOT NULL DEFAULT 0.5'],
  ['advance_tax_non_atl_rate', 'DECIMAL(5,2) NOT NULL DEFAULT 2.5'],
  ['advance_tax_wholesale_mode', "VARCHAR(16) NOT NULL DEFAULT 'charge'"],
  ['advance_tax_purchase_record', 'TINYINT(1) NOT NULL DEFAULT 1'],
];
const PARTY_COLUMNS = [
  ['atl_status', "VARCHAR(16) NOT NULL DEFAULT 'unknown'"],
  ['atl_verified_at', 'DATETIME NULL'],
];
const SALE_INVOICE_COLUMNS = [
  ['advance_tax_rate', 'DECIMAL(5,2) NULL'],
  ['advance_tax_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['advance_tax_section', 'VARCHAR(16) NULL'],
  ['advance_tax_mode', 'VARCHAR(16) NULL'],
  ['advance_tax_cpr_no', 'VARCHAR(100) NULL'],
];
const PURCHASE_INVOICE_COLUMNS = [
  ['advance_tax_rate', 'DECIMAL(5,2) NULL'],
  ['advance_tax_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['advance_tax_section', 'VARCHAR(16) NULL'],
  ['advance_tax_cpr_no', 'VARCHAR(100) NULL'],
];
const RETURN_COLUMNS = [
  ['advance_tax_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
];

function entriesTableSql(sqlite) {
  const pk = sqlite ? 'id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL' : 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
  const money = sqlite ? 'NUMERIC(15,2)' : 'DECIMAL(15,2)';
  const dt = sqlite ? 'TEXT' : 'DATETIME';
  const tail = sqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
  return `CREATE TABLE IF NOT EXISTS advance_tax_entries (
    ${pk},
    direction VARCHAR(16) NOT NULL,
    party_type VARCHAR(16) NULL,
    party_id INTEGER NULL,
    party_name VARCHAR(255) NULL,
    party_tax_number VARCHAR(255) NULL,
    invoice_type VARCHAR(24) NOT NULL,
    invoice_id INTEGER NULL,
    invoice_number VARCHAR(255) NULL,
    entry_date TEXT NOT NULL,
    section VARCHAR(16) NOT NULL DEFAULT '236H',
    atl_status VARCHAR(16) NULL,
    rate ${sqlite ? 'NUMERIC(5,2)' : 'DECIMAL(5,2)'} NULL,
    base_amount ${money} NOT NULL DEFAULT 0,
    amount ${money} NOT NULL DEFAULT 0,
    mode VARCHAR(16) NULL,
    cpr_no VARCHAR(100) NULL,
    challan_no VARCHAR(100) NULL,
    deposited_amount ${money} NOT NULL DEFAULT 0,
    deposit_date TEXT NULL,
    account_id INTEGER NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    notes TEXT NULL,
    created_by INTEGER NULL,
    terminal_id INTEGER NULL,
    created_at ${dt} NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at ${dt} NULL DEFAULT CURRENT_TIMESTAMP
  )${tail}`;
}
const DEPOSITS_TABLE_SQLITE = `CREATE TABLE IF NOT EXISTS advance_tax_deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  deposit_date TEXT NOT NULL,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  challan_no VARCHAR(100) NULL,
  cpr_no VARCHAR(100) NULL,
  account_id INTEGER NULL,
  notes TEXT NULL,
  idempotency_key VARCHAR(191) NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
)`;
const DEPOSITS_TABLE_MYSQL = `CREATE TABLE IF NOT EXISTS advance_tax_deposits (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  deposit_date TEXT NOT NULL,
  amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  challan_no VARCHAR(100) NULL,
  cpr_no VARCHAR(100) NULL,
  account_id INTEGER NULL,
  notes TEXT NULL,
  idempotency_key VARCHAR(191) NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

let schemaReady = null;
// Runtime ensure for DBs the migrator has not touched yet (insurance /
// loyalty pattern). MUST run outside a transaction: MySQL DDL
// implicit-commits.
function ensureAdvanceTaxSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const addColumns = async (table, cols) => {
        const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
        const have = new Set(existing.map((c) => c.Field));
        for (const [col, def] of cols) {
          if (!have.has(col)) {
            const sqlDef = isSqlite
              ? def.replace('TINYINT(1)', 'INTEGER').replace('DATETIME', 'TEXT')
                .replace(/DECIMAL\((\d+),(\d+)\)/g, 'NUMERIC($1,$2)')
              : def;
            try { await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${sqlDef}`); }
            catch (_) { /* concurrent ensure: migrator is the backstop */ }
          }
        }
      };
      await addColumns('settings', SETTINGS_COLUMNS);
      await addColumns('customers', PARTY_COLUMNS);
      await addColumns('suppliers', PARTY_COLUMNS);
      await addColumns('sale_invoices', SALE_INVOICE_COLUMNS);
      await addColumns('purchase_invoices', PURCHASE_INVOICE_COLUMNS);
      await addColumns('sale_returns', RETURN_COLUMNS);
      await addColumns('purchase_returns', RETURN_COLUMNS);
      await pool.query(entriesTableSql(isSqlite));
      await pool.query(isSqlite ? DEPOSITS_TABLE_SQLITE : DEPOSITS_TABLE_MYSQL);
      // Idempotency key column for deposit tables created before it.
      try {
        const [depCols] = await pool.query('SHOW COLUMNS FROM advance_tax_deposits');
        if (!depCols.some((c) => c.Field === 'idempotency_key')) {
          await pool.query(
            'ALTER TABLE advance_tax_deposits ADD COLUMN idempotency_key VARCHAR(191) NULL');
        }
      } catch (_) { /* migrator backstop */ }
      for (const idx of [
        'CREATE INDEX IF NOT EXISTS idx_adv_tax_invoice ON advance_tax_entries (invoice_type, invoice_id)',
        'CREATE INDEX IF NOT EXISTS idx_adv_tax_direction_date ON advance_tax_entries (direction, entry_date)',
        'CREATE INDEX IF NOT EXISTS idx_adv_tax_party ON advance_tax_entries (party_type, party_id)',
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_adv_tax_deposits_idem ON advance_tax_deposits (idempotency_key)',
      ]) {
        try { await pool.query(isSqlite ? idx : idx.replace('IF NOT EXISTS ', '')); } catch (_) { /* exists */ }
      }
      // GL head for the receivable side (1450; 2300 WHT payable seeded).
      try {
        const [coa] = await pool.query("SELECT id FROM chart_of_accounts WHERE code = '1450' LIMIT 1");
        if (!coa.length) {
          await pool.query(
            `INSERT INTO chart_of_accounts (code, name, account_type, sub_type, normal_balance, system_key, opening_balance, is_system, is_active, description)
             VALUES ('1450', 'Advance Income Tax Receivable (236H)', 'asset', 'tax_receivable', 'debit', 'advance_tax_receivable', 0, 0, 1, 'Advance tax u/s 236H paid on purchases, adjustable in annual return')`);
        }
      } catch (_) { /* chart table may not exist yet */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

function normalizeSettings(row = {}) {
  const rate = (v, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? r2(n) : dflt;
  };
  return {
    advance_tax_enabled: Number(row.advance_tax_enabled ?? 0) === 1 ? 1 : 0,
    advance_tax_shop_atl: Number(row.advance_tax_shop_atl ?? 0) === 1 ? 1 : 0,
    advance_tax_atl_rate: rate(row.advance_tax_atl_rate, 0.5),
    advance_tax_non_atl_rate: rate(row.advance_tax_non_atl_rate, 2.5),
    advance_tax_wholesale_mode: row.advance_tax_wholesale_mode === 'absorb' ? 'absorb' : 'charge',
    advance_tax_purchase_record: Number(row.advance_tax_purchase_record ?? 1) === 1 ? 1 : 0,
  };
}

async function loadAdvanceTaxSettings(conn = pool) {
  try {
    const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    return normalizeSettings(rows[0] || {});
  } catch (_) {
    return normalizeSettings({});
  }
}

function normalizeAtlStatus(v) {
  const s = String(v || 'unknown').toLowerCase().trim();
  return ATL_STATUSES.includes(s) ? s : 'unknown';
}

// Rate for a buyer ATL status. unknown is treated as non-ATL (the
// legally safe side: not on the ATL = higher rate) and flagged so the
// UI can warn staff to verify the customer.
function rateForAtl(settings, atlStatus) {
  const status = normalizeAtlStatus(atlStatus);
  if (status === 'exempt') return { rate: 0, status, unknown: false };
  if (status === 'atl') return { rate: settings.advance_tax_atl_rate, status, unknown: false };
  return { rate: settings.advance_tax_non_atl_rate, status, unknown: status === 'unknown' };
}

// Wholesale sale computation. Returns null when nothing applies
// (disabled / retail / exempt / explicit none / zero base).
function computeSaleAdvanceTax({ settings, saleType, customer, baseAmount, requestedMode }) {
  if (!settings.advance_tax_enabled) return null;
  if (saleType !== 'wholesale') return null;
  const mode = ['charge', 'absorb', 'none'].includes(String(requestedMode || '').toLowerCase())
    ? String(requestedMode).toLowerCase()
    : settings.advance_tax_wholesale_mode;
  if (mode === 'none') return { rate: 0, amount: 0, mode, base_amount: r2(baseAmount), atl_status: normalizeAtlStatus(customer?.atl_status), unknown_atl: false, section: SECTION };
  const { rate, status, unknown } = rateForAtl(settings, customer?.atl_status);
  const base = r2(Math.max(0, Number(baseAmount) || 0));
  const amount = r2((base * rate) / 100);
  if (!(amount > 0)) return null;
  return { rate, amount, mode, base_amount: base, atl_status: status, unknown_atl: unknown, section: SECTION };
}

// Settings auto rate for purchase rows/bottom (same interchangeable
// invoice rate). Null = option off; 0 = exempt supplier.
function purchaseAdvRate(settings, supplier) {
  if (!settings.advance_tax_enabled || !settings.advance_tax_purchase_record) return null;
  if (normalizeAtlStatus(supplier?.atl_status) === 'exempt') return 0;
  return settings.advance_tax_shop_atl
    ? settings.advance_tax_atl_rate : settings.advance_tax_non_atl_rate;
}

// Purchase computation: the supplier invoice is the truth — an explicit
// client amount (what the distributor actually charged) wins; otherwise
// compute from the shop's own ATL status. Explicit 0 = not charged.
function computePurchaseAdvanceTax({ settings, supplier, baseAmount, clientAmount, clientRate }) {
  if (!settings.advance_tax_enabled || !settings.advance_tax_purchase_record) return null;
  if (normalizeAtlStatus(supplier?.atl_status) === 'exempt' && clientAmount === undefined) return null;
  const base = r2(Math.max(0, Number(baseAmount) || 0));
  if (clientAmount !== undefined && clientAmount !== null && clientAmount !== '') {
    const amount = Number(clientAmount);
    if (!Number.isFinite(amount) || amount < 0) {
      fail(422, {
        message: 'The advance_tax_amount must be a non-negative number.',
        errors: { advance_tax_amount: ['Must be a non-negative number.'] },
      });
    }
    if (!(amount > 0)) return null;
    const rate = clientRate !== undefined && clientRate !== null && clientRate !== ''
      ? r2(Number(clientRate))
      : (base > 0 ? r2((amount / base) * 100) : 0);
    return { rate, amount: r2(amount), base_amount: base, atl_status: settings.advance_tax_shop_atl ? 'atl' : 'non_atl', section: SECTION, explicit: true };
  }
  const rate = settings.advance_tax_shop_atl ? settings.advance_tax_atl_rate : settings.advance_tax_non_atl_rate;
  const amount = r2((base * rate) / 100);
  if (!(amount > 0)) return null;
  return { rate, amount, base_amount: base, atl_status: settings.advance_tax_shop_atl ? 'atl' : 'non_atl', section: SECTION, explicit: false };
}

// Proportional advance-tax reduction for a return against an original
// invoice: return goods base / original goods base x original advance,
// capped at what remains unreturned. Exact cents via r2; a full return
// of the whole base takes the exact remainder.
function proportionalReduction({ originalBase, originalAdvance, returnBase, alreadyReturnedAdvance = 0 }) {
  const origBase = Number(originalBase) || 0;
  const origAdv = r2(originalAdvance);
  const retBase = Math.max(0, Number(returnBase) || 0);
  const remaining = r2(Math.max(0, origAdv - (Number(alreadyReturnedAdvance) || 0)));
  if (!(origAdv > 0) || !(retBase > 0) || !(remaining > 0)) return 0;
  if (!(origBase > 0) || retBase >= origBase - 0.005) return remaining;
  return Math.min(remaining, r2((origAdv * retBase) / origBase));
}

// Sync the ledger entry for one invoice-born row inside the invoice tx.
// amount 0 / null deletes a pending entry; a deposited entry is never
// silently rewritten (caller guards edit/reverse before this point).
async function syncAdvanceTaxEntry(conn, {
  direction, partyType, partyId, partyName, partyTaxNumber,
  invoiceType, invoiceId, invoiceNumber, date, rate, baseAmount,
  amount, mode = null, atlStatus = null, cprNo = null, userId = null,
  section = SECTION,
}) {
  const [rows] = await conn.query(
    'SELECT * FROM advance_tax_entries WHERE invoice_type = ? AND invoice_id = ? LIMIT 1',
    [invoiceType, invoiceId]);
  const existing = rows[0] || null;
  const amt = r2(amount || 0);
  if (!(Math.abs(amt) > 0)) {
    if (existing && Number(existing.deposited_amount || 0) <= 0) {
      await conn.query('DELETE FROM advance_tax_entries WHERE id = ?', [existing.id]);
    }
    return null;
  }
  const status = existing && Number(existing.deposited_amount || 0) >= Math.abs(amt) - 0.005 && amt > 0
    ? 'deposited'
    : (existing && Number(existing.deposited_amount || 0) > 0 ? 'partially_deposited' : 'pending');
  if (existing) {
    await conn.query(
      `UPDATE advance_tax_entries SET direction = ?, party_type = ?, party_id = ?,
         party_name = ?, party_tax_number = ?, invoice_number = ?, entry_date = ?,
         section = ?, atl_status = ?, rate = ?, base_amount = ?, amount = ?, mode = ?,
         cpr_no = COALESCE(?, cpr_no), status = ?
       WHERE id = ?`,
      [direction, partyType, partyId, partyName, partyTaxNumber, invoiceNumber,
        String(date).slice(0, 10), section || SECTION, atlStatus, rate, r2(baseAmount), amt, mode,
        cprNo, status, existing.id]);
    return existing.id;
  }
  const [ins] = await conn.query(
    `INSERT INTO advance_tax_entries
       (direction, party_type, party_id, party_name, party_tax_number,
        invoice_type, invoice_id, invoice_number, entry_date, section,
        atl_status, rate, base_amount, amount, mode, cpr_no, status,
        created_by, terminal_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    [direction, partyType, partyId, partyName, partyTaxNumber,
      invoiceType, invoiceId, invoiceNumber, String(date).slice(0, 10), section || SECTION,
      atlStatus, rate, r2(baseAmount), amt, mode, cprNo, userId, currentTerminalId()]);
  return ins.insertId;
}

async function entryForInvoice(conn, invoiceType, invoiceId) {
  try {
    const [rows] = await conn.query(
      'SELECT * FROM advance_tax_entries WHERE invoice_type = ? AND invoice_id = ? LIMIT 1',
      [invoiceType, invoiceId]);
    return rows[0] || null;
  } catch (_) { return null; }
}

// Edit/reverse/delete guard: once collected tax has been deposited to
// FBR against an invoice, the invoice cannot be rewritten underneath
// the challan. Returns (credit entries) stay allowed.
async function assertNotDeposited(conn, invoiceType, invoiceId, action = 'edited') {
  const entry = await entryForInvoice(conn, invoiceType, invoiceId);
  if (entry && Number(entry.deposited_amount || 0) > 0) {
    fail(422, {
      message: `Advance tax Rs. ${Number(entry.deposited_amount).toFixed(2)} on this invoice has already been deposited to FBR (challan ${entry.challan_no || 'recorded'}), so the invoice cannot be ${action}. Record a sale return instead, or adjust through the advance-tax ledger.`,
      advance_tax_deposited: true,
      errors: { advance_tax_amount: ['Advance tax already deposited to FBR.'] },
    });
  }
  return entry;
}

async function deleteEntryForInvoice(conn, invoiceType, invoiceId) {
  try {
    await conn.query('DELETE FROM advance_tax_entries WHERE invoice_type = ? AND invoice_id = ?',
      [invoiceType, invoiceId]);
  } catch (_) { /* table may not exist on unmigrated DB */ }
}

function serializeEntry(r) {
  if (!r) return null;
  return {
    id: Number(r.id),
    direction: r.direction,
    party_type: r.party_type,
    party_id: r.party_id === null || r.party_id === undefined ? null : Number(r.party_id),
    party_name: r.party_name,
    party_tax_number: r.party_tax_number,
    invoice_type: r.invoice_type,
    invoice_id: r.invoice_id === null || r.invoice_id === undefined ? null : Number(r.invoice_id),
    invoice_number: r.invoice_number,
    entry_date: r.entry_date ? String(r.entry_date).slice(0, 10) : null,
    section: r.section || SECTION,
    atl_status: r.atl_status,
    rate: r.rate === null || r.rate === undefined ? null : Number(r.rate),
    base_amount: r2(r.base_amount),
    amount: r2(r.amount),
    mode: r.mode,
    cpr_no: r.cpr_no,
    challan_no: r.challan_no,
    deposited_amount: r2(r.deposited_amount),
    deposit_date: r.deposit_date ? String(r.deposit_date).slice(0, 10) : null,
    account_id: r.account_id === null || r.account_id === undefined ? null : Number(r.account_id),
    status: r.status,
    notes: r.notes,
    created_by: r.created_by === null || r.created_by === undefined ? null : Number(r.created_by),
  };
}

module.exports = {
  SECTION,
  ATL_STATUSES,
  ensureAdvanceTaxSchema,
  normalizeSettings,
  loadAdvanceTaxSettings,
  normalizeAtlStatus,
  rateForAtl,
  computeSaleAdvanceTax,
  computePurchaseAdvanceTax,
  purchaseAdvRate,
  proportionalReduction,
  syncAdvanceTaxEntry,
  entryForInvoice,
  assertNotDeposited,
  deleteEntryForInvoice,
  serializeEntry,
  emitActorEvent,
};

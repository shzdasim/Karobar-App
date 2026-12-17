// Insurance / TPA (gap #7, 2026-12-14): payers (insurer/TPA/corporate),
// customer policies (co-pay %, per-claim + annual caps, validity), sale
// split (patient co-pay vs insurer receivable), claim lifecycle and the
// insurer receivable ledger.
//
// Money contract (sale create/update payload):
//   insurance_policy_id     policy to bill (omit/null = no insurance)
//   insurance_pre_auth_no   optional pre-authorisation number
//   insurance_claim_no      optional external claim number
//   total_receive           MONEY received from the patient only,
//                           EXCLUDING the insurer share
// Stored sale_invoices.total_receive INCLUDES the insurer share
// (insurance_insurer_amount) and any loyalty tender, exactly like the
// loyalty tender: remaining/credit/ledger math then shows only the
// patient's unpaid co-pay, while account deposits move only the money
// part (postSaleReceipt reads data._money_receive). The insurer share
// is a receivable on insurance_claims + insurance_ledger, never cash.
//
// Split maths is integer-cents exact: patient = round-half-up(total x
// co-pay%), insurer = total - patient, then the insurer share is capped
// by the per-claim cap and the remaining annual cap; any capped excess
// moves to the patient, so patient + insurer === total always.
//
// Claim receivable: insurance_ledger is append-only, signed, with a
// unique idempotency_key per logical movement. Every claim change
// (create/edit/return/approve/reject/cancel/payment) syncs the ledger
// to the claim's desired receivable:
//   draft/pending/submitted  claim_amount - paid_amount
//   approved/partial/paid    approved_amount - paid_amount
//   rejected/cancelled       -paid_amount (0 unless money already came)
// so payer balance = SUM(ledger.amount) and a short approval, a return
// or a rejection writes the difference off in one adjustment entry.
const crypto = require('crypto');
const { pool } = require('../db');
const { fail, r2 } = require('./invoiceCalc');
const { emitActorEvent, ensureActorEventsTable, currentTerminalId } = require('./actorContext');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

const SETTINGS_COLUMNS = [
  ['insurance_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
];
const SALE_INVOICE_COLUMNS = [
  ['insurance_policy_id', 'BIGINT UNSIGNED NULL'],
  ['insurance_payer_id', 'BIGINT UNSIGNED NULL'],
  ['insurance_patient_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['insurance_insurer_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['insurance_copay_percent', 'DECIMAL(5,2) NULL'],
  ['insurance_payer_name', 'VARCHAR(255) NULL'],
  ['insurance_member_no', 'VARCHAR(100) NULL'],
  ['insurance_pre_auth_no', 'VARCHAR(100) NULL'],
  ['insurance_claim_no', 'VARCHAR(100) NULL'],
];
const CLAIM_COLUMNS = [
  ['patient_shortfall_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
];
const CLAIM_PAYMENT_COLUMNS = [
  ['cheque_status', 'VARCHAR(16) NULL'],
  ['cleared_at', 'DATETIME NULL'],
  ['reversed_at', 'DATETIME NULL'],
];
const SALE_RETURN_COLUMNS = [
  ['insurance_patient_amount', 'DECIMAL(15,2) NULL'],
  ['insurance_claim_reduction', 'DECIMAL(15,2) NULL'],
];

const PAYER_TYPES = ['insurer', 'tpa', 'corporate'];
const CLAIM_STATUSES = ['draft', 'pending', 'submitted', 'approved', 'partially_paid', 'paid', 'rejected', 'cancelled'];
// Allowed manual transitions. partially_paid/paid are reached only by
// recording a payment; cancelled only by invoice reverse/delete or an
// explicit cancel of an unpaid claim.
const CLAIM_TRANSITIONS = {
  draft: ['pending', 'submitted', 'cancelled'],
  pending: ['draft', 'submitted', 'cancelled'],
  submitted: ['approved', 'rejected', 'pending'],
  approved: ['submitted'],
  partially_paid: [],
  paid: [],
  rejected: ['pending'],
  cancelled: [],
};

let schemaReady = null;
// Runtime ensure for DBs the migrator has not touched yet (same pattern
// as loyalty). MUST run outside a transaction: MySQL DDL implicit-commits.
function ensureInsuranceSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const addColumns = async (table, cols) => {
        const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
        const have = new Set(existing.map((c) => c.Field));
        for (const [col, def] of cols) {
          if (!have.has(col)) {
            // SQLite has no BIGINT UNSIGNED / TINYINT(1); the shim
            // translates types, but keep the stored type sane anyway.
            const sqlDef = isSqlite
              ? def.replace('BIGINT UNSIGNED', 'INTEGER').replace('TINYINT(1)', 'INTEGER')
                .replace(/DECIMAL\((\d+),(\d+)\)/g, 'NUMERIC($1,$2)')
              : def;
            try { await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${sqlDef}`); }
            catch (_) { /* concurrent ensure: migrator is the backstop */ }
          }
        }
      };
      await addColumns('settings', SETTINGS_COLUMNS);
      await addColumns('sale_invoices', SALE_INVOICE_COLUMNS);
      await addColumns('sale_returns', SALE_RETURN_COLUMNS);
      if (isSqlite) {
        await pool.query(`CREATE TABLE IF NOT EXISTS insurance_payers (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          name VARCHAR(255) NOT NULL,
          type VARCHAR(32) NOT NULL DEFAULT 'insurer',
          contact_person VARCHAR(255) NULL,
          phone VARCHAR(50) NULL,
          email VARCHAR(255) NULL,
          address TEXT NULL,
          claim_submission_info TEXT NULL,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_by INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_payers_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        )`);
        await pool.query(`CREATE TABLE IF NOT EXISTS customer_insurance_policies (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          customer_id INTEGER NOT NULL,
          payer_id INTEGER NOT NULL,
          member_no VARCHAR(100) NOT NULL,
          plan_name VARCHAR(255) NULL,
          copay_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
          per_claim_cap NUMERIC(15,2) NULL,
          annual_cap NUMERIC(15,2) NULL,
          valid_from TEXT NULL,
          valid_to TEXT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          is_active INTEGER NOT NULL DEFAULT 1,
          notes TEXT NULL,
          created_by INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_policies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT insurance_policies_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_policies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        )`);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_insurance_policies_customer ON customer_insurance_policies (customer_id, is_active, is_primary)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_insurance_policies_payer ON customer_insurance_policies (payer_id)');
        await pool.query(`CREATE TABLE IF NOT EXISTS insurance_claims (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          sale_invoice_id INTEGER NULL,
          customer_id INTEGER NULL,
          policy_id INTEGER NULL,
          payer_id INTEGER NOT NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'pending',
          claim_date TEXT NULL,
          bill_total NUMERIC(15,2) NOT NULL DEFAULT 0,
          patient_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          claim_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          approved_amount NUMERIC(15,2) NULL,
          paid_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          copay_percent NUMERIC(5,2) NULL,
          per_claim_cap NUMERIC(15,2) NULL,
          annual_cap NUMERIC(15,2) NULL,
          annual_available_snapshot NUMERIC(15,2) NULL,
          pre_auth_no VARCHAR(100) NULL,
          claim_no VARCHAR(100) NULL,
          submitted_at TEXT NULL,
          approved_at TEXT NULL,
          rejected_at TEXT NULL,
          paid_at TEXT NULL,
          rejection_reason TEXT NULL,
          notes TEXT NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_claims_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_policy_fk FOREIGN KEY (policy_id) REFERENCES customer_insurance_policies (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_claims_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        )`);
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS insurance_claims_invoice_unique ON insurance_claims (sale_invoice_id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_insurance_claims_payer_status ON insurance_claims (payer_id, status)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_insurance_claims_policy_date ON insurance_claims (policy_id, claim_date)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_insurance_claims_customer ON insurance_claims (customer_id)');
        await pool.query(`CREATE TABLE IF NOT EXISTS insurance_claim_payments (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          claim_id INTEGER NOT NULL,
          payer_id INTEGER NOT NULL,
          amount NUMERIC(15,2) NOT NULL,
          payment_date TEXT NULL,
          payment_method VARCHAR(32) NOT NULL DEFAULT 'bank_transfer',
          account_id INTEGER NULL,
          reference VARCHAR(255) NULL,
          notes TEXT NULL,
          idempotency_key VARCHAR(191) NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_payments_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE CASCADE,
          CONSTRAINT insurance_payments_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_payments_account_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL,
          CONSTRAINT insurance_payments_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        )`);
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS insurance_payments_idem_unique ON insurance_claim_payments (idempotency_key)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_insurance_payments_claim ON insurance_claim_payments (claim_id)');
        await pool.query(`CREATE TABLE IF NOT EXISTS insurance_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          payer_id INTEGER NOT NULL,
          claim_id INTEGER NULL,
          sale_invoice_id INTEGER NULL,
          sale_return_id INTEGER NULL,
          entry_type VARCHAR(32) NOT NULL,
          amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          balance_after NUMERIC(15,2) NOT NULL DEFAULT 0,
          idempotency_key VARCHAR(191) NOT NULL,
          reason TEXT NULL,
          detail TEXT NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_ledger_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_ledger_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        )`);
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS insurance_ledger_idem_unique ON insurance_ledger (idempotency_key)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_insurance_ledger_payer ON insurance_ledger (payer_id, id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_insurance_ledger_claim ON insurance_ledger (claim_id)');
      } else {
        await pool.query(`CREATE TABLE IF NOT EXISTS insurance_payers (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          name VARCHAR(255) NOT NULL,
          type VARCHAR(32) NOT NULL DEFAULT 'insurer',
          contact_person VARCHAR(255) NULL,
          phone VARCHAR(50) NULL,
          email VARCHAR(255) NULL,
          address TEXT NULL,
          claim_submission_info TEXT NULL,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_by BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          CONSTRAINT insurance_payers_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        await pool.query(`CREATE TABLE IF NOT EXISTS customer_insurance_policies (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          customer_id BIGINT UNSIGNED NOT NULL,
          payer_id BIGINT UNSIGNED NOT NULL,
          member_no VARCHAR(100) NOT NULL,
          plan_name VARCHAR(255) NULL,
          copay_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
          per_claim_cap DECIMAL(15,2) NULL,
          annual_cap DECIMAL(15,2) NULL,
          valid_from DATE NULL,
          valid_to DATE NULL,
          is_primary TINYINT(1) NOT NULL DEFAULT 0,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          notes TEXT NULL,
          created_by BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_insurance_policies_customer (customer_id, is_active, is_primary),
          KEY idx_insurance_policies_payer (payer_id),
          CONSTRAINT insurance_policies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT insurance_policies_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_policies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        await pool.query(`CREATE TABLE IF NOT EXISTS insurance_claims (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          sale_invoice_id BIGINT UNSIGNED NULL,
          customer_id BIGINT UNSIGNED NULL,
          policy_id BIGINT UNSIGNED NULL,
          payer_id BIGINT UNSIGNED NOT NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'pending',
          claim_date DATE NULL,
          bill_total DECIMAL(15,2) NOT NULL DEFAULT 0,
          patient_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          claim_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          approved_amount DECIMAL(15,2) NULL,
          paid_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          copay_percent DECIMAL(5,2) NULL,
          per_claim_cap DECIMAL(15,2) NULL,
          annual_cap DECIMAL(15,2) NULL,
          annual_available_snapshot DECIMAL(15,2) NULL,
          pre_auth_no VARCHAR(100) NULL,
          claim_no VARCHAR(100) NULL,
          submitted_at DATETIME NULL,
          approved_at DATETIME NULL,
          rejected_at DATETIME NULL,
          paid_at DATETIME NULL,
          rejection_reason TEXT NULL,
          notes TEXT NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY insurance_claims_invoice_unique (sale_invoice_id),
          KEY idx_insurance_claims_payer_status (payer_id, status),
          KEY idx_insurance_claims_policy_date (policy_id, claim_date),
          KEY idx_insurance_claims_customer (customer_id),
          CONSTRAINT insurance_claims_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_policy_fk FOREIGN KEY (policy_id) REFERENCES customer_insurance_policies (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_claims_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        await pool.query(`CREATE TABLE IF NOT EXISTS insurance_claim_payments (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          claim_id BIGINT UNSIGNED NOT NULL,
          payer_id BIGINT UNSIGNED NOT NULL,
          amount DECIMAL(15,2) NOT NULL,
          payment_date DATE NULL,
          payment_method VARCHAR(32) NOT NULL DEFAULT 'bank_transfer',
          account_id BIGINT UNSIGNED NULL,
          reference VARCHAR(255) NULL,
          notes TEXT NULL,
          idempotency_key VARCHAR(191) NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY insurance_payments_idem_unique (idempotency_key),
          KEY idx_insurance_payments_claim (claim_id),
          CONSTRAINT insurance_payments_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE CASCADE,
          CONSTRAINT insurance_payments_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_payments_account_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL,
          CONSTRAINT insurance_payments_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        await pool.query(`CREATE TABLE IF NOT EXISTS insurance_ledger (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          payer_id BIGINT UNSIGNED NOT NULL,
          claim_id BIGINT UNSIGNED NULL,
          sale_invoice_id BIGINT UNSIGNED NULL,
          sale_return_id BIGINT UNSIGNED NULL,
          entry_type VARCHAR(32) NOT NULL,
          amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          balance_after DECIMAL(15,2) NOT NULL DEFAULT 0,
          idempotency_key VARCHAR(191) NOT NULL,
          reason TEXT NULL,
          detail JSON NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY insurance_ledger_idem_unique (idempotency_key),
          KEY idx_insurance_ledger_payer (payer_id, id),
          KEY idx_insurance_ledger_claim (claim_id),
          CONSTRAINT insurance_ledger_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_ledger_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      }
      await addColumns('insurance_claims', CLAIM_COLUMNS);
      await addColumns('insurance_claim_payments', CLAIM_PAYMENT_COLUMNS);
      await ensureActorEventsTable().catch(() => {});
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

const truthy = (v) => v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';
const nowStr = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');
const dateOnly = (v) => (v ? String(v).slice(0, 10) : null);
const parseJson = (v, fallback) => {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};

function normalizeSettings(row) {
  const s = row || {};
  return { insurance_enabled: truthy(s.insurance_enabled ?? 0) ? 1 : 0 };
}
async function loadInsuranceSettings(conn) {
  const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1').catch(() => [[]]);
  return normalizeSettings(rows[0] || {});
}

function insuranceError(message, field = 'insurance_policy_id') {
  fail(422, { message, errors: { [field]: [message] } });
}

// Exact split in integer cents. annualRemaining null = no annual cap.
function splitInsurance(total, { copayPercent = 0, perClaimCap = null, annualRemaining = null } = {}) {
  const totalCents = Math.max(0, Math.round((Number(total) || 0) * 100));
  const copayBp = Math.min(10000, Math.max(0, Math.round((Number(copayPercent) || 0) * 100)));
  let patientCents = Math.floor((totalCents * copayBp + 5000) / 10000); // round half-up
  let insurerCents = totalCents - patientCents;
  let cappedBy = null;
  if (perClaimCap !== null && perClaimCap !== undefined && perClaimCap !== '') {
    const capCents = Math.max(0, Math.round(Number(perClaimCap) * 100));
    if (insurerCents > capCents) { insurerCents = capCents; cappedBy = 'per_claim_cap'; }
  }
  if (annualRemaining !== null && annualRemaining !== undefined && annualRemaining !== '') {
    const capCents = Math.max(0, Math.round(Number(annualRemaining) * 100));
    if (insurerCents > capCents) { insurerCents = capCents; cappedBy = 'annual_cap'; }
  }
  patientCents = totalCents - insurerCents;
  return {
    total: totalCents / 100,
    patient_amount: patientCents / 100,
    insurer_amount: insurerCents / 100,
    copay_percent: copayBp / 100,
    capped_by: cappedBy,
  };
}

// Annual-cap usage for one policy in the claim_date calendar year.
// Approved claims consume their approved amount (a short approval frees
// the difference); rejected/cancelled consume nothing.
async function annualUsed(conn, policyId, { year, excludeInvoiceId = null } = {}) {
  const params = [policyId, `${year}-01-01`, `${Number(year) + 1}-01-01`];
  let exclude = '';
  if (excludeInvoiceId) { exclude = ' AND (sale_invoice_id IS NULL OR sale_invoice_id != ?)'; params.push(excludeInvoiceId); }
  const [[row]] = await conn.query(
    `SELECT COALESCE(SUM(CASE
        WHEN status IN ('approved','partially_paid','paid') AND approved_amount IS NOT NULL
          THEN approved_amount ELSE claim_amount END), 0) AS used
       FROM insurance_claims
      WHERE policy_id = ? AND status NOT IN ('rejected','cancelled')
        AND claim_date >= ? AND claim_date < ?${exclude}`, params);
  return r2(Number(row?.used || 0));
}

async function loadPolicyWithPayer(conn, policyId) {
  const [rows] = await conn.query(
    `SELECT pol.*, pay.name AS payer_name, pay.type AS payer_type, pay.is_active AS payer_is_active
       FROM customer_insurance_policies pol
       JOIN insurance_payers pay ON pay.id = pol.payer_id
      WHERE pol.id = ? LIMIT 1`, [policyId]);
  return rows[0] || null;
}

// Validate a policy for a sale and compute the split. Policy terms always
// come from the DB, never the client. preserveExisting (editing an
// invoice that already carries this policy) waives the enabled check so
// switching insurance off never strands an existing claim.
async function validatePolicyForSale(conn, {
  settings, customerId, customerName, policyId, date, total,
  excludeInvoiceId = null, preserveExisting = false,
}) {
  if (!policyId) return null;
  if (!settings.insurance_enabled && !preserveExisting) {
    insuranceError('Insurance / TPA is not enabled in Settings.');
  }
  if (!customerId || /walk[\s\-_]*in/i.test(String(customerName || '').trim())) {
    insuranceError('Select a named customer to bill insurance — walk-in bills cannot carry a claim.', 'customer_id');
  }
  const policy = await loadPolicyWithPayer(conn, policyId);
  if (!policy) insuranceError('The selected insurance policy does not exist.');
  if (Number(policy.customer_id) !== Number(customerId)) {
    insuranceError('The selected insurance policy belongs to a different customer.');
  }
  if (!truthy(policy.is_active)) insuranceError('The selected insurance policy is inactive.');
  if (!truthy(policy.payer_is_active)) insuranceError(`Payer ${policy.payer_name} is inactive.`);
  const saleDate = dateOnly(date) || dateOnly(nowStr());
  if (policy.valid_from && saleDate < dateOnly(policy.valid_from)) {
    insuranceError(`Insurance policy is not valid yet (starts ${dateOnly(policy.valid_from)}).`);
  }
  if (policy.valid_to && saleDate > dateOnly(policy.valid_to)) {
    insuranceError(`Insurance policy expired on ${dateOnly(policy.valid_to)} — it cannot be billed on ${saleDate}.`);
  }
  const annualCap = policy.annual_cap === null || policy.annual_cap === undefined
    ? null : r2(Number(policy.annual_cap));
  let used = 0;
  let annualRemaining = null;
  if (annualCap !== null) {
    used = await annualUsed(conn, policy.id, {
      year: Number(saleDate.slice(0, 4)), excludeInvoiceId,
    });
    annualRemaining = Math.max(0, r2(annualCap - used));
  }
  const split = splitInsurance(total, {
    copayPercent: policy.copay_percent,
    perClaimCap: policy.per_claim_cap,
    annualRemaining,
  });
  return {
    policy, payer_id: Number(policy.payer_id), payer_name: policy.payer_name,
    member_no: policy.member_no, plan_name: policy.plan_name || null,
    per_claim_cap: policy.per_claim_cap === null || policy.per_claim_cap === undefined
      ? null : r2(Number(policy.per_claim_cap)),
    annual_cap: annualCap, annual_used: used, annual_remaining: annualRemaining,
    ...split,
  };
}

function desiredReceivable(claim) {
  const paid = r2(Number(claim.paid_amount || 0));
  if (['rejected', 'cancelled'].includes(claim.status)) return r2(-paid);
  if (['approved', 'partially_paid', 'paid'].includes(claim.status)
    && claim.approved_amount !== null && claim.approved_amount !== undefined) {
    return r2(Number(claim.approved_amount) - paid);
  }
  return r2(Number(claim.claim_amount || 0) - paid);
}

async function payerBalance(conn, payerId) {
  const [[row]] = await conn.query(
    'SELECT COALESCE(SUM(amount), 0) AS bal FROM insurance_ledger WHERE payer_id = ?', [payerId]);
  return r2(Number(row?.bal || 0));
}
async function claimLedgerSum(conn, claimId) {
  const [[row]] = await conn.query(
    'SELECT COALESCE(SUM(amount), 0) AS bal FROM insurance_ledger WHERE claim_id = ?', [claimId]);
  return r2(Number(row?.bal || 0));
}

async function insertLedger(conn, {
  payerId, claimId = null, saleInvoiceId = null, saleReturnId = null,
  entryType, amount, idempotencyKey, reason = null, detail = null, userId = null,
}) {
  const amt = r2(amount);
  const before = await payerBalance(conn, payerId);
  const balanceAfter = r2(before + amt);
  const [ins] = await conn.query(
    `INSERT INTO insurance_ledger
       (payer_id, claim_id, sale_invoice_id, sale_return_id, entry_type, amount,
        balance_after, idempotency_key, reason, detail, created_by, terminal_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [payerId, claimId, saleInvoiceId, saleReturnId, entryType, amt, balanceAfter,
     idempotencyKey, reason, detail === null ? null : JSON.stringify(detail),
     userId ?? null, currentTerminalId()]);
  return { id: ins.insertId, balance_after: balanceAfter };
}

// Bring the claim's ledger contribution to its desired receivable with a
// single adjustment entry (no entry when already exact). The generation
// suffix keeps successive adjustments distinct; a replayed operation
// finds delta 0 and writes nothing.
async function syncClaimLedger(conn, claim, { entryType, reason, saleReturnId = null, userId = null, detail = null }) {
  const desired = desiredReceivable(claim);
  const current = await claimLedgerSum(conn, claim.id);
  const delta = r2(desired - current);
  if (delta === 0) return { delta: 0, balance_after: await payerBalance(conn, claim.payer_id) };
  const [[cnt]] = await conn.query(
    'SELECT COUNT(*) AS n FROM insurance_ledger WHERE claim_id = ?', [claim.id]);
  const key = `${entryType}:claim:${claim.id}:g${Number(cnt.n) + 1}`;
  const row = await insertLedger(conn, {
    payerId: claim.payer_id, claimId: claim.id,
    saleInvoiceId: claim.sale_invoice_id || null, saleReturnId,
    entryType, amount: delta, idempotencyKey: key, reason,
    detail: { ...(detail || {}), claim_amount: r2(Number(claim.claim_amount || 0)),
      approved_amount: claim.approved_amount === null || claim.approved_amount === undefined
        ? null : r2(Number(claim.approved_amount)),
      paid_amount: r2(Number(claim.paid_amount || 0)), status: claim.status },
    userId,
  });
  return { delta, balance_after: row.balance_after };
}

// Patient shortfall: when the payer approves less than the claim (or
// rejects it), the difference does not vanish — the patient owes it.
// Stored sale total_receive includes the FULL insurer share, so the
// shortfall is backed out of total_receive (remaining due then shows
// exactly the patient receivable) and the customer invoice ledger is
// synced to the same balance. patient_shortfall_amount on the claim is
// the amount currently backed out, so every sync is a delta and
// re-approval / reopening / returns restore it exactly.
function patientShortfallFor(claim) {
  const claimAmount = r2(Number(claim.claim_amount || 0));
  if (claim.status === 'rejected') return claimAmount;
  if (['approved', 'partially_paid', 'paid'].includes(claim.status)
    && claim.approved_amount !== null && claim.approved_amount !== undefined) {
    return Math.max(0, r2(claimAmount - Number(claim.approved_amount)));
  }
  return 0;
}

async function syncPatientShortfall(conn, claim, { userId = null, adjustInvoice = true } = {}) {
  const desired = patientShortfallFor(claim);
  const stored = r2(Number(claim.patient_shortfall_amount || 0));
  const delta = r2(desired - stored);
  if (delta === 0) return desired;
  await conn.query(
    'UPDATE insurance_claims SET patient_shortfall_amount = ? WHERE id = ?',
    [desired, claim.id]);
  claim.patient_shortfall_amount = desired;
  if (!adjustInvoice || !claim.sale_invoice_id) return desired;
  const [invRows] = await conn.query(
    'SELECT * FROM sale_invoices WHERE id = ? LIMIT 1 FOR UPDATE', [claim.sale_invoice_id]);
  const invoice = invRows[0];
  if (!invoice || invoice.status === 'reversed') return desired;
  const newReceive = Math.max(0, r2(Number(invoice.total_receive || 0) - delta));
  const remainingDue = Math.max(0, r2(Number(invoice.total || 0) - newReceive));
  await conn.query(
    `UPDATE sale_invoices SET total_receive = ?,
       invoice_type = CASE WHEN ? > 0 AND ? > 0 THEN 'credit' ELSE invoice_type END
     WHERE id = ?`,
    [newReceive, desired, remainingDue, invoice.id]);
  // Customer ledger: the invoice row (created for credit sales, or here
  // when a shortfall first makes a debit bill partly receivable) shows
  // direct receipt and the balance still owed by the patient. Allocated
  // settle payments have their own ledger rows, so they are excluded
  // from total_received here to avoid double-counting.
  const [[allocRow]] = await conn.query(
    `SELECT COALESCE(SUM(pa.amount), 0) AS s FROM payment_allocations pa
       JOIN payments p ON p.id = pa.payment_id
      WHERE pa.invoice_type = 'sale_invoice' AND pa.invoice_id = ? AND p.status = 'posted'`,
    [invoice.id]).catch(() => [[{ s: 0 }]]);
  const allocated = r2(Number(allocRow?.s || 0));
  const directReceived = Math.min(
    Math.max(0, r2(newReceive - allocated)), r2(Number(invoice.total || 0)));
  const [ledRows] = await conn.query(
    `SELECT * FROM customer_ledgers
      WHERE sale_invoice_id = ? AND entry_type = 'invoice' ORDER BY id ASC LIMIT 1`,
    [invoice.id]);
  if (ledRows.length) {
    await conn.query(
      `UPDATE customer_ledgers SET invoice_total = ?, total_received = ?,
         balance_remaining = ? WHERE id = ?`,
      [r2(Number(invoice.total || 0)), directReceived, remainingDue, ledRows[0].id]);
  } else if (desired > 0 && remainingDue > 0) {
    await conn.query(
      `INSERT INTO customer_ledgers
         (customer_id, sale_invoice_id, entry_type, is_manual, entry_date, due_date,
          posted_number, invoice_total, total_received, balance_remaining,
          credited_amount, payment_ref, description, created_by)
       VALUES (?, ?, 'invoice', 0, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      [invoice.customer_id, invoice.id, dateOnly(invoice.date),
       dateOnly(invoice.due_date), invoice.posted_number,
       r2(Number(invoice.total || 0)), directReceived, remainingDue,
       `Sale invoice ${invoice.posted_number} (insurance shortfall Rs. ${desired.toFixed(2)} payable by patient)`,
       userId]);
  }
  return desired;
}

async function loadClaimByInvoice(conn, invoiceId) {
  const [rows] = await conn.query(
    'SELECT * FROM insurance_claims WHERE sale_invoice_id = ? LIMIT 1', [invoiceId]);
  return rows[0] || null;
}
async function loadClaim(conn, claimId) {
  const [rows] = await conn.query('SELECT * FROM insurance_claims WHERE id = ? LIMIT 1', [claimId]);
  return rows[0] || null;
}

function assertClaimNotPaid(claim, action) {
  if (claim && r2(Number(claim.paid_amount || 0)) > 0) {
    insuranceError(
      `Cannot ${action} this invoice: insurance claim #${claim.id} already has `
      + `Rs. ${r2(Number(claim.paid_amount)).toFixed(2)} paid by the payer. `
      + 'Reverse the insurer payment first.', 'insurance_policy_id');
  }
}

// Create (or recalculate on edit) the claim for an insured sale, inside
// the caller's tx. split=null removes insurance: an existing unpaid
// claim is cancelled, a paid one blocks the edit.
async function applySaleInsurance(conn, {
  invoiceId, postedNumber, customerId, date, split,
  preAuthNo = null, claimNo = null, userId = null,
}) {
  const existing = await loadClaimByInvoice(conn, invoiceId);
  if (!split) {
    if (!existing || existing.status === 'cancelled') return null;
    assertClaimNotPaid(existing, 'remove insurance from');
    await conn.query(
      "UPDATE insurance_claims SET status = 'cancelled', updated_at = ? WHERE id = ?",
      [nowStr(), existing.id]);
    const cancelled = { ...existing, status: 'cancelled' };
    await syncClaimLedger(conn, cancelled, {
      entryType: 'claim_cancelled',
      reason: `Insurance removed on edit of ${postedNumber || `sale #${invoiceId}`}`,
      userId,
    });
    await syncPatientShortfall(conn, cancelled, { userId, adjustInvoice: false });
    await emitActorEvent(conn, {
      action: 'insurance_claim_cancelled', entityType: 'insurance_claim', entityId: existing.id,
      detail: { sale_invoice_id: invoiceId, posted_number: postedNumber, reason: 'insurance_removed_on_edit' },
    });
    return { claim_id: Number(existing.id), status: 'cancelled', claim_amount: 0,
      patient_amount: 0, insurer_amount: 0, patient_shortfall_amount: 0 };
  }
  const claimDate = dateOnly(date);
  let claim;
  if (!existing) {
    const [ins] = await conn.query(
      `INSERT INTO insurance_claims
         (sale_invoice_id, customer_id, policy_id, payer_id, status, claim_date,
          bill_total, patient_amount, claim_amount, approved_amount, paid_amount,
          copay_percent, per_claim_cap, annual_cap, annual_available_snapshot,
          pre_auth_no, claim_no, created_by, terminal_id)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [invoiceId, customerId, split.policy.id, split.payer_id, claimDate,
       split.total, split.patient_amount, split.insurer_amount,
       split.copay_percent, split.per_claim_cap, split.annual_cap,
       split.annual_remaining, preAuthNo || null, claimNo || null,
       userId ?? null, currentTerminalId()]);
    claim = await loadClaim(conn, ins.insertId);
    await syncClaimLedger(conn, claim, {
      entryType: 'claim_created',
      reason: `Claim created on ${postedNumber || `sale #${invoiceId}`}`,
      userId,
      detail: { posted_number: postedNumber, member_no: split.member_no, capped_by: split.capped_by },
    });
    await emitActorEvent(conn, {
      action: 'insurance_claim_created', entityType: 'insurance_claim', entityId: claim.id,
      detail: {
        sale_invoice_id: invoiceId, posted_number: postedNumber,
        payer_id: split.payer_id, policy_id: Number(split.policy.id),
        claim_amount: split.insurer_amount, patient_amount: split.patient_amount,
        pre_auth_no: preAuthNo || null, claim_no: claimNo || null,
      },
    });
  } else {
    // Edit recalculation. A cancelled/rejected claim being re-billed goes
    // back to pending; an approved claim keeps its approval ratio
    // (approved scales with the new claim amount, capped at it).
    const oldClaimAmount = r2(Number(existing.claim_amount || 0));
    let status = existing.status;
    let approved = existing.approved_amount === null || existing.approved_amount === undefined
      ? null : r2(Number(existing.approved_amount));
    if (['cancelled', 'rejected'].includes(status)) {
      status = 'pending'; approved = null;
    }
    if (r2(Number(existing.paid_amount || 0)) > 0) {
      const unchanged = Number(existing.policy_id) === Number(split.policy.id)
        && Number(existing.payer_id) === split.payer_id
        && Number(existing.customer_id) === Number(customerId);
      // Claim amount after returns is checked below once remainingSplit
      // is known; policy/payer/customer changes block immediately.
      if (!unchanged) assertClaimNotPaid(existing, 'edit');
    }
    // Cumulative returns already reduced the claim: the edited bill's
    // claim is the split of what remains after those returns.
    const [[retSum]] = await conn.query(
      'SELECT COALESCE(SUM(total), 0) AS t FROM sale_returns WHERE sale_invoice_id = ?',
      [invoiceId]);
    const returned = Math.min(r2(Number(retSum.t || 0)), split.total);
    const remainingSplit = returned > 0
      ? splitInsurance(r2(split.total - returned), {
        copayPercent: split.copay_percent, perClaimCap: split.per_claim_cap,
        annualRemaining: split.annual_remaining,
      })
      : split;
    const claimAmount = remainingSplit.insurer_amount;
    if (r2(Number(existing.paid_amount || 0)) > 0
      && claimAmount !== r2(Number(existing.claim_amount || 0))) {
      assertClaimNotPaid(existing, 'edit');
    }
    if (approved !== null && oldClaimAmount > 0) {
      approved = Math.min(claimAmount, r2((approved * claimAmount) / oldClaimAmount));
      if (status === 'approved' && approved === 0 && claimAmount > 0) {
        status = 'submitted'; approved = null;
      }
    } else if (approved !== null) {
      approved = Math.min(approved, claimAmount);
    }
    if (existing.payer_id !== split.payer_id) {
      // Policy switched to another payer on edit: write the old payer's
      // receivable off under the old payer before moving the claim.
      const oldClaim = { ...existing, status: 'cancelled' };
      await syncClaimLedger(conn, oldClaim, {
        entryType: 'claim_cancelled',
        reason: `Claim moved to another payer on edit of ${postedNumber || `sale #${invoiceId}`}`,
        userId,
      });
    }
    await conn.query(
      `UPDATE insurance_claims SET customer_id = ?, policy_id = ?, payer_id = ?,
         status = ?, claim_date = ?, bill_total = ?, patient_amount = ?,
         claim_amount = ?, approved_amount = ?, copay_percent = ?,
         per_claim_cap = ?, annual_cap = ?, annual_available_snapshot = ?,
         pre_auth_no = ?, claim_no = ?, rejection_reason = NULL, updated_at = ?
       WHERE id = ?`,
      [customerId, split.policy.id, split.payer_id, status, claimDate,
       split.total, split.patient_amount, claimAmount, approved,
       split.copay_percent, split.per_claim_cap, split.annual_cap,
       split.annual_remaining, preAuthNo || null, claimNo || null,
       nowStr(), existing.id]);
    claim = await loadClaim(conn, existing.id);
    var patientShortfall = 0;
    await syncClaimLedger(conn, claim, {
      entryType: 'claim_adjusted',
      reason: `Claim recalculated on edit of ${postedNumber || `sale #${invoiceId}`}`,
      userId,
      detail: { posted_number: postedNumber, returned_total: returned },
    });
    patientShortfall = await syncPatientShortfall(conn, claim, { userId, adjustInvoice: false });
    await emitActorEvent(conn, {
      action: 'insurance_claim_adjusted', entityType: 'insurance_claim', entityId: claim.id,
      detail: {
        sale_invoice_id: invoiceId, posted_number: postedNumber,
        claim_amount: claimAmount, patient_amount: split.patient_amount, status,
      },
    });
  }
  return {
    claim_id: Number(claim.id), status: claim.status,
    claim_amount: r2(Number(claim.claim_amount || 0)),
    patient_shortfall_amount: r2(Number(patientShortfall || 0)),
    patient_amount: split.patient_amount, insurer_amount: split.insurer_amount,
    payer_id: split.payer_id, payer_name: split.payer_name,
    member_no: split.member_no, pre_auth_no: preAuthNo || null,
    claim_no: claimNo || null, capped_by: split.capped_by,
  };
}

// Invoice reverse/delete: cancel the claim (paid claims block).
async function cancelClaimForInvoice(conn, { invoiceId, postedNumber = null, reason, userId = null }) {
  const claim = await loadClaimByInvoice(conn, invoiceId);
  if (!claim || claim.status === 'cancelled') return null;
  assertClaimNotPaid(claim, 'reverse/delete');
  await conn.query(
    "UPDATE insurance_claims SET status = 'cancelled', updated_at = ? WHERE id = ?",
    [nowStr(), claim.id]);
  const cancelled = { ...claim, status: 'cancelled' };
  await syncClaimLedger(conn, cancelled, {
    entryType: 'claim_cancelled', reason, userId,
    detail: { posted_number: postedNumber },
  });
  await syncPatientShortfall(conn, cancelled, { userId, adjustInvoice: false });
  await emitActorEvent(conn, {
    action: 'insurance_claim_cancelled', entityType: 'insurance_claim', entityId: claim.id,
    detail: { sale_invoice_id: invoiceId, posted_number: postedNumber, reason },
  });
  return { claim_id: Number(claim.id), status: 'cancelled' };
}

// Split of the bill that remains after cumulative returns, from the
// claim's own snapshot terms (policy edits after the sale never rewrite
// an existing claim's maths).
function remainingSplitFor(claim, invoiceTotal, cumulativeReturns) {
  const remaining = Math.max(0, r2(Number(invoiceTotal || 0) - Math.min(
    r2(Number(cumulativeReturns || 0)), r2(Number(invoiceTotal || 0)))));
  return splitInsurance(remaining, {
    copayPercent: claim.copay_percent ?? 0,
    perClaimCap: claim.per_claim_cap,
    annualRemaining: claim.annual_available_snapshot,
  });
}

// Sale return create/edit/delete: sync the claim to the remaining bill
// and return the patient portion of THIS return (the only part the shop
// refunds/credits the patient — the insurer portion reduces the claim).
// Cumulative targets make several partial returns sum exactly.
//   create: oldReturnTotal=0, oldPatientAmount=0
//   edit:   pass the pre-edit return total + its stored patient amount
//   delete: excludeReturnId set, returnTotal=0
async function syncClaimForReturn(conn, {
  invoice, returnId = null, returnTotal = 0,
  oldReturnTotal = 0, oldPatientAmount = 0, excludeReturnId = null,
  postedNumber = null, userId = null,
}) {
  const none = { claim_id: null, patient_amount: r2(returnTotal), claim_reduction: 0,
    claim_amount: null, status: null };
  if (!invoice?.id) return none;
  const claim = await loadClaimByInvoice(conn, invoice.id);
  if (!claim) return none;
  const invoiceTotal = r2(Number(invoice.total || 0));
  const [[retSum]] = await conn.query(
    'SELECT COALESCE(SUM(total), 0) AS t FROM sale_returns WHERE sale_invoice_id = ?',
    [invoice.id]);
  let cumulative = r2(Number(retSum.t || 0));
  if (excludeReturnId) cumulative = Math.max(0, r2(cumulative - r2(Number(oldReturnTotal || 0))));
  cumulative = Math.min(cumulative, invoiceTotal);
  const after = remainingSplitFor(claim, invoiceTotal, cumulative);
  const cumulativeBefore = Math.min(invoiceTotal,
    Math.max(0, r2(cumulative - r2(Number(returnTotal || 0)) + r2(Number(oldReturnTotal || 0)))));
  const before = remainingSplitFor(claim, invoiceTotal, cumulativeBefore);
  // Patient refund for this return = drop in the patient share of the
  // remaining bill. On edit, the pre-edit refund is adjusted by the
  // change in cumulative patient refund (before -> after), so the
  // return's standalone patient amount stays exact.
  let patientForReturn = 0;
  if (!excludeReturnId) {
    const delta = r2(before.patient_amount - after.patient_amount);
    if (oldReturnTotal) {
      let oldPatient = oldPatientAmount === null || oldPatientAmount === undefined
        ? null : r2(Number(oldPatientAmount));
      if (oldPatient === null) {
        const beforeOld = remainingSplitFor(claim, invoiceTotal,
          Math.max(0, r2(cumulativeBefore - r2(Number(oldReturnTotal)))));
        oldPatient = Math.max(0, r2(beforeOld.patient_amount - before.patient_amount));
      }
      patientForReturn = Math.max(0, r2(oldPatient + delta));
    } else {
      patientForReturn = Math.max(0, delta);
    }
  }

  const oldClaimAmount = r2(Number(claim.claim_amount || 0));
  let approved = claim.approved_amount === null || claim.approved_amount === undefined
    ? null : r2(Number(claim.approved_amount));
  if (approved !== null && oldClaimAmount > 0) {
    approved = Math.min(after.insurer_amount,
      r2((approved * after.insurer_amount) / oldClaimAmount));
  } else if (approved !== null) {
    approved = Math.min(approved, after.insurer_amount);
  }
  let status = claim.status;
  const paid = r2(Number(claim.paid_amount || 0));
  if (!['rejected', 'cancelled'].includes(status)) {
    if (approved !== null && paid > 0) {
      status = paid >= approved - 0.009 ? 'paid' : 'partially_paid';
    } else if (status === 'paid' && paid < after.insurer_amount - 0.009) {
      status = 'partially_paid';
    }
  }
  await conn.query(
    `UPDATE insurance_claims SET claim_amount = ?, approved_amount = ?,
       status = ?, updated_at = ? WHERE id = ?`,
    [after.insurer_amount, approved, status, nowStr(), claim.id]);
  const fresh = { ...claim, claim_amount: after.insurer_amount, approved_amount: approved, status };
  const { delta } = await syncClaimLedger(conn, fresh, {
    entryType: 'claim_return_adjustment',
    reason: excludeReturnId
      ? `Sale return deleted — claim restored for invoice ${invoice.posted_number || `#${invoice.id}`}`
      : `Sale return ${postedNumber || `#${returnId}`} reduced the claim`,
    saleReturnId: excludeReturnId ? null : returnId,
    userId,
    detail: { cumulative_returns: cumulative, remaining_total: after.total },
  });
  const patientShortfall = await syncPatientShortfall(conn, fresh, { userId });
  await emitActorEvent(conn, {
    action: 'insurance_claim_return_adjustment', entityType: 'insurance_claim',
    entityId: claim.id,
    detail: {
      sale_invoice_id: invoice.id, sale_return_id: returnId,
      claim_amount: after.insurer_amount, ledger_delta: delta,
      patient_amount: patientForReturn, status,
    },
  });
  return {
    claim_id: Number(claim.id), status,
    claim_amount: after.insurer_amount,
    patient_amount: patientForReturn,
    claim_reduction: r2(Math.max(0, r2(Number(returnTotal || 0)) - patientForReturn)),
    patient_shortfall_amount: patientShortfall,
    ledger_delta: delta,
  };
}

// Manual lifecycle transition (routes/insurance.js). Approved amount
// defaults to the full claim; a short approval writes the difference
// off through the ledger sync.
async function transitionClaim(conn, claim, { to, approvedAmount, rejectionReason, claimNo, notes, userId = null }) {
  const from = claim.status;
  const allowed = CLAIM_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    insuranceError(
      `Claim cannot move from ${from} to ${to}.`
      + (['approved', 'partially_paid'].includes(from)
        ? ' Record an insurer payment to move it forward.' : ''),
      'status');
  }
  const now = nowStr();
  const sets = ['status = ?', 'updated_at = ?'];
  const vals = [to, now];
  let approved = claim.approved_amount === null || claim.approved_amount === undefined
    ? null : r2(Number(claim.approved_amount));
  if (to === 'submitted') { sets.push('submitted_at = ?'); vals.push(now); }
  if (to === 'approved') {
    approved = approvedAmount === undefined || approvedAmount === null || approvedAmount === ''
      ? r2(Number(claim.claim_amount || 0)) : r2(Number(approvedAmount));
    if (!(approved >= 0) || approved > r2(Number(claim.claim_amount || 0)) + 0.009) {
      insuranceError(
        `Approved amount must be between 0 and the claim amount Rs. ${r2(Number(claim.claim_amount || 0)).toFixed(2)}.`,
        'approved_amount');
    }
    sets.push('approved_amount = ?', 'approved_at = ?', 'rejection_reason = NULL');
    vals.push(approved, now);
  }
  if (to === 'rejected') {
    const reason = String(rejectionReason || '').trim();
    if (reason.length < 3) {
      insuranceError('A rejection reason is required.', 'rejection_reason');
    }
    sets.push('rejected_at = ?', 'rejection_reason = ?');
    vals.push(now, reason);
  }
  if (to === 'pending' && from === 'rejected') {
    approved = null;
    sets.push('approved_amount = NULL', 'rejection_reason = NULL', 'rejected_at = NULL');
  }
  if (to === 'submitted' && from === 'approved') {
    // Re-opening an approval: receivable goes back to the full claim.
    approved = null;
    sets.push('approved_amount = NULL', 'approved_at = NULL');
  }
  if (claimNo !== undefined && claimNo !== null && String(claimNo).trim() !== '') {
    sets.push('claim_no = ?'); vals.push(String(claimNo).trim().slice(0, 100));
  }
  if (notes !== undefined && notes !== null) {
    sets.push('notes = ?'); vals.push(String(notes).slice(0, 2000) || null);
  }
  vals.push(claim.id);
  await conn.query(`UPDATE insurance_claims SET ${sets.join(', ')} WHERE id = ?`, vals);
  const fresh = { ...claim, status: to, approved_amount: approved };
  await syncClaimLedger(conn, fresh, {
    entryType: `claim_${to}`,
    reason: to === 'rejected'
      ? `Claim rejected: ${String(rejectionReason).trim()}`
      : `Claim ${from} -> ${to}`,
    userId,
  });
  await syncPatientShortfall(conn, fresh, { userId });
  await emitActorEvent(conn, {
    action: `insurance_claim_${to}`, entityType: 'insurance_claim', entityId: claim.id,
    detail: {
      from, to, claim_amount: r2(Number(claim.claim_amount || 0)),
      approved_amount: approved,
      rejection_reason: to === 'rejected' ? String(rejectionReason).trim() : null,
    },
  });
  return loadClaim(conn, claim.id);
}

// Aging bucket for an outstanding claim, by claim_date age in days.
function agingBucket(claimDate, asOf = new Date()) {
  const d = dateOnly(claimDate);
  if (!d) return '90+';
  const days = Math.floor((Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate())
    - Date.parse(`${d}T00:00:00Z`)) / 86400000);
  if (days <= 30) return '0-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}

function serializeClaim(row) {
  if (!row) return null;
  const claimAmount = r2(Number(row.claim_amount || 0));
  const approved = row.approved_amount === null || row.approved_amount === undefined
    ? null : r2(Number(row.approved_amount));
  const paid = r2(Number(row.paid_amount || 0));
  const outstanding = ['rejected', 'cancelled'].includes(row.status)
    ? r2(-paid)
    : r2((approved !== null && ['approved', 'partially_paid', 'paid'].includes(row.status)
      ? approved : claimAmount) - paid);
  return {
    ...row,
    id: Number(row.id),
    sale_invoice_id: row.sale_invoice_id ? Number(row.sale_invoice_id) : null,
    customer_id: row.customer_id ? Number(row.customer_id) : null,
    policy_id: row.policy_id ? Number(row.policy_id) : null,
    payer_id: Number(row.payer_id),
    bill_total: r2(Number(row.bill_total || 0)),
    patient_amount: r2(Number(row.patient_amount || 0)),
    claim_amount: claimAmount,
    approved_amount: approved,
    paid_amount: paid,
    patient_shortfall_amount: r2(Number(row.patient_shortfall_amount || 0)),
    outstanding,
    aging_bucket: outstanding > 0 ? agingBucket(row.claim_date) : null,
    claim_date: dateOnly(row.claim_date),
    is_active: undefined,
  };
}

module.exports = {
  SETTINGS_COLUMNS,
  SALE_INVOICE_COLUMNS,
  SALE_RETURN_COLUMNS,
  PAYER_TYPES,
  CLAIM_STATUSES,
  CLAIM_TRANSITIONS,
  ensureInsuranceSchema,
  normalizeSettings,
  loadInsuranceSettings,
  splitInsurance,
  annualUsed,
  loadPolicyWithPayer,
  validatePolicyForSale,
  desiredReceivable,
  payerBalance,
  claimLedgerSum,
  insertLedger,
  syncClaimLedger,
  patientShortfallFor,
  syncPatientShortfall,
  loadClaimByInvoice,
  loadClaim,
  assertClaimNotPaid,
  applySaleInsurance,
  cancelClaimForInvoice,
  syncClaimForReturn,
  transitionClaim,
  agingBucket,
  serializeClaim,
  parseJson,
  truthy,
  nowStr,
  dateOnly,
  crypto,
};

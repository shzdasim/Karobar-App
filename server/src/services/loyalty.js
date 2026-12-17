// Loyalty points (2026-12-14): earn on eligible sale lines, redeem as a
// tender on a later sale, FIFO lots with expiry, full reversal on invoice
// edit/reverse/delete and proportional clawback/restore on sale returns.
//
// Money contract (sale create/update payload):
//   loyalty_redeem_points  points the customer spends on this bill
//   total_receive          MONEY received only (cash/card/bank/split legs),
//                          EXCLUDING the loyalty tender
// Stored sale_invoices.total_receive INCLUDES the loyalty tender amount
// (loyalty_redeem_amount), so remaining/credit/ledger math keeps working
// unchanged; account deposits move only the money part (postSaleReceipt
// reads data._money_receive). Earn is computed on eligible line sub-totals
// (excluded categories / controlled products removed when configured),
// floor(eligible / loyalty_earn_rs_per_point).
//
// Ledger + lots:
//   loyalty_points_ledger  append-only, signed points, unique
//                          idempotency_key per logical movement — a replayed
//                          sale/return/adjust can never double-earn/redeem.
//   loyalty_points_lots    one lot per credit (earn/adjust/restore),
//                          points_remaining consumed FIFO (earliest expiry
//                          first, never-expiring last). Redemption lot
//                          allocations live in the ledger row's detail JSON
//                          so a reversal restores the exact lots.
//   customers.loyalty_points_balance  cache = SUM(ledger.points); may go
//                          negative when earned points were already spent
//                          and the sale is then reversed/returned (the
//                          customer owes points; future earns offset it).
// Expiry is lazy: lots past expires_at are swept (ledger 'expire' entry)
// whenever a balance is read or spent. Restored points whose lot already
// expired get a fresh expiry window instead of dying on the spot.
const crypto = require('crypto');
const { pool } = require('../db');
const { fail, r2 } = require('./invoiceCalc');
const { emitActorEvent, ensureActorEventsTable, currentTerminalId } = require('./actorContext');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

const LOYALTY_DEFAULTS = {
  loyalty_enabled: 0,
  loyalty_earn_rs_per_point: 100,
  loyalty_point_value: 1,
  loyalty_expiry_months: 12,
  loyalty_min_redeem_points: 100,
  loyalty_max_redeem_percent: 50,
  loyalty_exclude_controlled: 1,
  loyalty_excluded_category_ids: [],
  loyalty_whatsapp_template:
    'Assalam-o-Alaikum {customer_name}, you earned {points_earned} loyalty points at {store_name}. '
    + 'Your balance is {points_balance} points.',
};

// Column definitions shared by the runtime ensure below, the settings
// route's EXTRA_SETTINGS_COLUMNS and both migration dialects.
const SETTINGS_COLUMNS = [
  ['loyalty_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['loyalty_earn_rs_per_point', 'DECIMAL(15,2) NOT NULL DEFAULT 100'],
  ['loyalty_point_value', 'DECIMAL(15,2) NOT NULL DEFAULT 1'],
  ['loyalty_expiry_months', 'INT NOT NULL DEFAULT 12'],
  ['loyalty_min_redeem_points', 'INT NOT NULL DEFAULT 100'],
  ['loyalty_max_redeem_percent', 'DECIMAL(5,2) NOT NULL DEFAULT 50'],
  ['loyalty_exclude_controlled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['loyalty_excluded_category_ids', 'JSON NULL'],
  ['loyalty_whatsapp_template', 'TEXT NULL'],
];
const CUSTOMER_COLUMNS = [
  ['loyalty_points_balance', 'INT NOT NULL DEFAULT 0'],
];
const SALE_INVOICE_COLUMNS = [
  ['loyalty_points_earned', 'INT NOT NULL DEFAULT 0'],
  ['loyalty_points_redeemed', 'INT NOT NULL DEFAULT 0'],
  ['loyalty_redeem_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
];
const SALE_RETURN_COLUMNS = [
  // Money value of the points a return restored: the settlement
  // (cash refund / credit note) is the goods total minus this, so the
  // loyalty tender is never paid out twice (points + full cash).
  ['loyalty_restore_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
];

let schemaReady = null;
// Runtime ensure for DBs the migrator has not touched yet (same pattern as
// prescriptions/actor_events). MUST run outside a transaction: MySQL DDL
// implicit-commits. Callers invoke it before opening their money tx.
function ensureLoyaltySchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const addColumns = async (table, cols) => {
        const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
        const have = new Set(existing.map((c) => c.Field));
        for (const [col, def] of cols) {
          if (!have.has(col)) {
            try { await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${def}`); }
            catch (_) { /* concurrent ensure / restricted ALTER: migrator is the backstop */ }
          }
        }
      };
      await addColumns('settings', SETTINGS_COLUMNS);
      await addColumns('customers', CUSTOMER_COLUMNS);
      await addColumns('sale_invoices', SALE_INVOICE_COLUMNS);
      await addColumns('sale_returns', SALE_RETURN_COLUMNS);
      if (isSqlite) {
        await pool.query(`CREATE TABLE IF NOT EXISTS loyalty_points_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          customer_id INTEGER NOT NULL,
          sale_invoice_id INTEGER NULL,
          sale_return_id INTEGER NULL,
          entry_type VARCHAR(32) NOT NULL,
          points INTEGER NOT NULL,
          amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          balance_after INTEGER NOT NULL DEFAULT 0,
          idempotency_key VARCHAR(191) NOT NULL,
          reason TEXT NULL,
          detail TEXT NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT loyalty_ledger_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT loyalty_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT loyalty_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
          CONSTRAINT loyalty_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        )`);
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS loyalty_ledger_idem_unique ON loyalty_points_ledger (idempotency_key)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_customer ON loyalty_points_ledger (customer_id, id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_invoice ON loyalty_points_ledger (sale_invoice_id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_return ON loyalty_points_ledger (sale_return_id)');
        await pool.query(`CREATE TABLE IF NOT EXISTS loyalty_points_lots (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          customer_id INTEGER NOT NULL,
          source_ledger_id INTEGER NULL,
          sale_invoice_id INTEGER NULL,
          points_total INTEGER NOT NULL,
          points_remaining INTEGER NOT NULL,
          expires_at TEXT NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT loyalty_lots_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT loyalty_lots_ledger_fk FOREIGN KEY (source_ledger_id) REFERENCES loyalty_points_ledger (id) ON DELETE SET NULL,
          CONSTRAINT loyalty_lots_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL
        )`);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_loyalty_lots_customer ON loyalty_points_lots (customer_id, points_remaining, expires_at)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_loyalty_lots_expiry ON loyalty_points_lots (expires_at, points_remaining)');
      } else {
        await pool.query(`CREATE TABLE IF NOT EXISTS loyalty_points_ledger (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          customer_id BIGINT UNSIGNED NOT NULL,
          sale_invoice_id BIGINT UNSIGNED NULL,
          sale_return_id BIGINT UNSIGNED NULL,
          entry_type VARCHAR(32) NOT NULL,
          points INT NOT NULL,
          amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          balance_after INT NOT NULL DEFAULT 0,
          idempotency_key VARCHAR(191) NOT NULL,
          reason TEXT NULL,
          detail JSON NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY loyalty_ledger_idem_unique (idempotency_key),
          KEY idx_loyalty_ledger_customer (customer_id, id),
          KEY idx_loyalty_ledger_invoice (sale_invoice_id),
          KEY idx_loyalty_ledger_return (sale_return_id),
          CONSTRAINT loyalty_ledger_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT loyalty_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT loyalty_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
          CONSTRAINT loyalty_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        await pool.query(`CREATE TABLE IF NOT EXISTS loyalty_points_lots (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          customer_id BIGINT UNSIGNED NOT NULL,
          source_ledger_id BIGINT UNSIGNED NULL,
          sale_invoice_id BIGINT UNSIGNED NULL,
          points_total INT NOT NULL,
          points_remaining INT NOT NULL,
          expires_at DATETIME NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_loyalty_lots_customer (customer_id, points_remaining, expires_at),
          KEY idx_loyalty_lots_expiry (expires_at, points_remaining),
          CONSTRAINT loyalty_lots_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT loyalty_lots_ledger_fk FOREIGN KEY (source_ledger_id) REFERENCES loyalty_points_ledger (id) ON DELETE SET NULL,
          CONSTRAINT loyalty_lots_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      }
      // Audit inserts run inside money transactions; the table must exist
      // before any of them opens (MySQL DDL implicit-commit).
      await ensureActorEventsTable().catch(() => {});
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

const parseJson = (v, fallback) => {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};
const truthy = (v) => v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';
const isWalkInName = (name) => /walk[\s\-_]*in/i.test(String(name || '').trim());
const nowStr = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');
function addMonths(date, months) {
  const d = new Date(date.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}
function expiryFor(settings, from = new Date()) {
  const months = Number(settings.loyalty_expiry_months ?? LOYALTY_DEFAULTS.loyalty_expiry_months);
  if (!months || months <= 0) return null; // 0 = never expires
  return nowStr(addMonths(from, months));
}

function normalizeSettings(row) {
  const s = row || {};
  const num = (v, dflt) => {
    const n = Number(v);
    return v === null || v === undefined || v === '' || !Number.isFinite(n) ? dflt : n;
  };
  let excluded = parseJson(s.loyalty_excluded_category_ids, []);
  if (!Array.isArray(excluded)) excluded = [];
  excluded = [...new Set(excluded.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  return {
    loyalty_enabled: truthy(s.loyalty_enabled ?? LOYALTY_DEFAULTS.loyalty_enabled) ? 1 : 0,
    loyalty_earn_rs_per_point: num(s.loyalty_earn_rs_per_point, LOYALTY_DEFAULTS.loyalty_earn_rs_per_point),
    loyalty_point_value: num(s.loyalty_point_value, LOYALTY_DEFAULTS.loyalty_point_value),
    loyalty_expiry_months: Math.trunc(num(s.loyalty_expiry_months, LOYALTY_DEFAULTS.loyalty_expiry_months)),
    loyalty_min_redeem_points: Math.trunc(num(s.loyalty_min_redeem_points, LOYALTY_DEFAULTS.loyalty_min_redeem_points)),
    loyalty_max_redeem_percent: num(s.loyalty_max_redeem_percent, LOYALTY_DEFAULTS.loyalty_max_redeem_percent),
    loyalty_exclude_controlled: truthy(s.loyalty_exclude_controlled ?? LOYALTY_DEFAULTS.loyalty_exclude_controlled) ? 1 : 0,
    loyalty_excluded_category_ids: excluded,
    loyalty_whatsapp_template: s.loyalty_whatsapp_template === null || s.loyalty_whatsapp_template === undefined
      ? LOYALTY_DEFAULTS.loyalty_whatsapp_template : String(s.loyalty_whatsapp_template),
  };
}

async function loadLoyaltySettings(conn) {
  const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1').catch(() => [[]]);
  return normalizeSettings(rows[0] || {});
}

async function ledgerBalance(conn, customerId) {
  const [[row]] = await conn.query(
    'SELECT COALESCE(SUM(points), 0) AS bal FROM loyalty_points_ledger WHERE customer_id = ?',
    [customerId]);
  return Math.trunc(Number(row?.bal || 0));
}

async function syncBalanceCache(conn, customerId) {
  const bal = await ledgerBalance(conn, customerId);
  await conn.query('UPDATE customers SET loyalty_points_balance = ? WHERE id = ?', [bal, customerId])
    .catch(() => {}); // cache column absent on a DB ensure has not reached
  return bal;
}

async function findLedgerByKey(conn, key) {
  const [rows] = await conn.query(
    'SELECT * FROM loyalty_points_ledger WHERE idempotency_key = ? LIMIT 1', [key]);
  return rows[0] || null;
}

// Insert one ledger row + refresh the balance cache. Callers check
// findLedgerByKey first and only move lots when this will insert; the
// unique key is the backstop (a collision rolls the caller's tx back).
async function insertLedger(conn, {
  customerId, saleInvoiceId = null, saleReturnId = null, entryType, points,
  amount = 0, idempotencyKey, reason = null, detail = null, userId = null,
}) {
  const before = await ledgerBalance(conn, customerId);
  const balanceAfter = before + Math.trunc(points);
  const [ins] = await conn.query(
    `INSERT INTO loyalty_points_ledger
       (customer_id, sale_invoice_id, sale_return_id, entry_type, points, amount,
        balance_after, idempotency_key, reason, detail, created_by, terminal_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [customerId, saleInvoiceId, saleReturnId, entryType, Math.trunc(points), r2(amount),
     balanceAfter, idempotencyKey, reason,
     detail === null ? null : JSON.stringify(detail),
     userId ?? null, currentTerminalId()]);
  await conn.query('UPDATE customers SET loyalty_points_balance = ? WHERE id = ?',
    [balanceAfter, customerId]).catch(() => {});
  return { id: ins.insertId, balance_after: balanceAfter };
}

async function createLot(conn, { customerId, sourceLedgerId = null, saleInvoiceId = null, points, expiresAt }) {
  const [ins] = await conn.query(
    `INSERT INTO loyalty_points_lots
       (customer_id, source_ledger_id, sale_invoice_id, points_total, points_remaining, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [customerId, sourceLedgerId, saleInvoiceId, Math.trunc(points), Math.trunc(points), expiresAt || null]);
  return ins.insertId;
}

// Consume up to `points` from open lots, earliest expiry first (never-
// expiring lots last). Returns the allocations actually taken; the caller
// decides whether a shortfall is an error (redeem validates balance first,
// so a shortfall there means lots and ledger disagree — debt from an
// earlier clawback — and the ledger debit still stands).
async function consumeLotsFifo(conn, customerId, points) {
  let remaining = Math.trunc(points);
  const allocations = [];
  if (remaining <= 0) return allocations;
  const [lots] = await conn.query(
    `SELECT * FROM loyalty_points_lots
      WHERE customer_id = ? AND points_remaining > 0
      ORDER BY (expires_at IS NULL) ASC, expires_at ASC, id ASC`,
    [customerId]);
  for (const lot of lots) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Math.trunc(Number(lot.points_remaining)));
    if (take <= 0) continue;
    await conn.query(
      'UPDATE loyalty_points_lots SET points_remaining = points_remaining - ? WHERE id = ?',
      [take, lot.id]);
    allocations.push({
      lot_id: Number(lot.id), points: take,
      expires_at: lot.expires_at ? String(lot.expires_at).slice(0, 19).replace('T', ' ') : null,
    });
    remaining -= take;
  }
  return allocations;
}

// Put points back into the lots they came from. A lot whose expiry has
// already passed gets a fresh window (settings expiry, else 30 days) so
// restored points are actually spendable.
async function restoreAllocations(conn, allocations, settings) {
  for (const alloc of allocations || []) {
    const pts = Math.trunc(Number(alloc.points) || 0);
    if (pts <= 0 || !alloc.lot_id) continue;
    const [rows] = await conn.query('SELECT * FROM loyalty_points_lots WHERE id = ? LIMIT 1', [alloc.lot_id]);
    if (!rows.length) continue;
    const lot = rows[0];
    let expiresAt = lot.expires_at ? String(lot.expires_at).slice(0, 19).replace('T', ' ') : null;
    if (expiresAt && expiresAt <= nowStr()) {
      expiresAt = expiryFor(settings) || nowStr(new Date(Date.now() + 30 * 24 * 3600 * 1000));
    }
    await conn.query(
      'UPDATE loyalty_points_lots SET points_remaining = points_remaining + ?, expires_at = ? WHERE id = ?',
      [pts, expiresAt, lot.id]);
  }
}

// Lazy expiry sweep. With customerId, only that customer; without, all.
// Runs inside the caller's transaction. Returns expired points total.
async function expireLots(conn, customerId = null, userId = null) {
  const now = nowStr();
  const [lots] = customerId
    ? await conn.query(
      `SELECT * FROM loyalty_points_lots
        WHERE customer_id = ? AND points_remaining > 0 AND expires_at IS NOT NULL AND expires_at <= ?
        ORDER BY expires_at ASC, id ASC`, [customerId, now])
    : await conn.query(
      `SELECT * FROM loyalty_points_lots
        WHERE points_remaining > 0 AND expires_at IS NOT NULL AND expires_at <= ?
        ORDER BY expires_at ASC, id ASC`, [now]);
  let expired = 0;
  for (const lot of lots) {
    const pts = Math.trunc(Number(lot.points_remaining));
    if (pts <= 0) continue;
    const exp = String(lot.expires_at).slice(0, 19).replace('T', ' ');
    const key = `expire:lot:${lot.id}:${exp}:${pts}`;
    if (await findLedgerByKey(conn, key)) {
      // Already swept in a committed tx; just zero the lot.
      await conn.query('UPDATE loyalty_points_lots SET points_remaining = 0 WHERE id = ?', [lot.id]);
      continue;
    }
    await conn.query('UPDATE loyalty_points_lots SET points_remaining = 0 WHERE id = ?', [lot.id]);
    await insertLedger(conn, {
      customerId: Number(lot.customer_id), saleInvoiceId: lot.sale_invoice_id || null,
      entryType: 'expire', points: -pts, idempotencyKey: key,
      reason: 'Points expired', detail: { lot_id: Number(lot.id), expires_at: exp }, userId,
    });
    expired += pts;
    await emitActorEvent(conn, {
      action: 'loyalty_expire', entityType: 'customer', entityId: Number(lot.customer_id),
      detail: { lot_id: Number(lot.id), points: pts, expires_at: exp },
    });
  }
  return expired;
}

async function getBalance(conn, customerId, { expire = true, userId = null } = {}) {
  if (expire) await expireLots(conn, customerId, userId);
  return syncBalanceCache(conn, customerId);
}

// Earn calculation over calculated sale lines ({product_id, sub_total}).
// Product flags always come from the DB, never the client.
async function calculateEarn(conn, settings, customer, items) {
  if (!settings.loyalty_enabled || !customer || isWalkInName(customer.name)) {
    return { points: 0, eligible_amount: 0 };
  }
  const rate = Number(settings.loyalty_earn_rs_per_point);
  if (!(rate > 0)) return { points: 0, eligible_amount: 0 };
  const ids = [...new Set((items || []).map((i) => Number(i.product_id)).filter(Boolean))];
  if (!ids.length) return { points: 0, eligible_amount: 0 };
  const [products] = await conn.query(
    `SELECT id, category_id, narcotic, drug_schedule FROM products WHERE id IN (${ids.map(() => '?').join(',')})`,
    ids);
  const byId = new Map(products.map((p) => [Number(p.id), p]));
  const excludedCats = new Set(settings.loyalty_excluded_category_ids.map(Number));
  let eligible = 0;
  for (const it of items || []) {
    const p = byId.get(Number(it.product_id));
    if (!p) continue;
    if (excludedCats.has(Number(p.category_id))) continue;
    if (settings.loyalty_exclude_controlled) {
      const controlled = String(p.narcotic || '').toLowerCase() === 'yes'
        || String(p.drug_schedule || '').toLowerCase() === 'narcotic';
      if (controlled) continue;
    }
    eligible += Math.max(0, Number(it.sub_total) || 0);
  }
  eligible = r2(eligible);
  return { points: Math.floor(eligible / rate), eligible_amount: eligible };
}

function redeemError(message) {
  fail(422, { message, errors: { loyalty_redeem_points: [message] } });
}

// Validate a redemption against current settings + balance (lots swept
// first). `preserveExisting` is the invoice-edit path where the payload
// omitted loyalty_redeem_points and the already-redeemed points carry
// over: enabled/min are waived (not a new redemption), balance/max/value
// still enforced. Returns { points, amount, balance }.
async function validateRedeem(conn, settings, {
  customer, points, billTotal, preserveExisting = false, userId = null,
}) {
  const pts = Number(points);
  if (!Number.isInteger(pts) || pts < 0) {
    redeemError('Loyalty redeem points must be a whole number of points (0 or more).');
  }
  if (pts === 0) return { points: 0, amount: 0, balance: null };
  if (!settings.loyalty_enabled && !preserveExisting) {
    redeemError('Loyalty points are not enabled in Settings.');
  }
  if (!customer) redeemError('Select a named customer to redeem loyalty points.');
  if (isWalkInName(customer.name)) {
    redeemError('Walk-in customers cannot redeem loyalty points — select a named customer.');
  }
  const balance = await getBalance(conn, Number(customer.id), { userId });
  if (pts > balance) {
    redeemError(`Customer has ${Math.max(balance, 0)} loyalty points available; ${pts} cannot be redeemed.`);
  }
  const min = Math.trunc(Number(settings.loyalty_min_redeem_points) || 0);
  if (!preserveExisting && min > 0 && pts < min) {
    redeemError(`Minimum ${min} points are required to redeem.`);
  }
  const amount = r2(pts * Number(settings.loyalty_point_value));
  const total = r2(Number(billTotal) || 0);
  if (amount > total + 0.009) {
    redeemError(`Loyalty value Rs. ${amount.toFixed(2)} exceeds the bill total Rs. ${total.toFixed(2)}.`);
  }
  const maxPercent = Number(settings.loyalty_max_redeem_percent);
  if (Number.isFinite(maxPercent) && amount > r2((total * maxPercent) / 100) + 0.009) {
    redeemError(
      `Loyalty redemption is limited to ${maxPercent}% of the bill (max Rs. ${r2((total * maxPercent) / 100).toFixed(2)} on this bill).`);
  }
  return { points: pts, amount, balance };
}

// Apply earn + redeem for a sale invoice inside the caller's tx. The
// generation suffix (count of prior earn/redeem rows for the invoice)
// keeps edit re-applies distinct while a replayed create — which never
// reaches here twice thanks to the sale idempotency dedup — and the
// unique ledger keys together prevent any double movement.
async function applySaleLoyalty(conn, {
  settings, customer, invoiceId, postedNumber, items, redeemPoints,
  billTotal, preserveExisting = false, userId = null,
}) {
  const redeem = await validateRedeem(conn, settings, {
    customer, points: redeemPoints || 0, billTotal, preserveExisting, userId,
  });
  const earn = await calculateEarn(conn, settings, customer, items);
  let balance = customer ? await ledgerBalance(conn, Number(customer.id)) : 0;

  if (redeem.points > 0) {
    const [[cnt]] = await conn.query(
      "SELECT COUNT(*) AS n FROM loyalty_points_ledger WHERE sale_invoice_id = ? AND entry_type = 'redeem'",
      [invoiceId]);
    const key = `redeem:sale:${invoiceId}:g${Number(cnt.n) + 1}`;
    if (!(await findLedgerByKey(conn, key))) {
      const allocations = await consumeLotsFifo(conn, Number(customer.id), redeem.points);
      const row = await insertLedger(conn, {
        customerId: Number(customer.id), saleInvoiceId: invoiceId, entryType: 'redeem',
        points: -redeem.points, amount: redeem.amount, idempotencyKey: key,
        reason: `Redeemed on ${postedNumber || `sale #${invoiceId}`}`,
        detail: { allocations, point_value: settings.loyalty_point_value }, userId,
      });
      balance = row.balance_after;
      await emitActorEvent(conn, {
        action: 'loyalty_redeem', entityType: 'sale_invoice', entityId: invoiceId,
        detail: {
          posted_number: postedNumber || null, customer_id: Number(customer.id),
          points: redeem.points, amount: redeem.amount, balance_after: balance,
        },
      });
    }
  }
  if (earn.points > 0) {
    const [[cnt]] = await conn.query(
      "SELECT COUNT(*) AS n FROM loyalty_points_ledger WHERE sale_invoice_id = ? AND entry_type = 'earn'",
      [invoiceId]);
    const key = `earn:sale:${invoiceId}:g${Number(cnt.n) + 1}`;
    if (!(await findLedgerByKey(conn, key))) {
      const expiresAt = expiryFor(settings);
      const row = await insertLedger(conn, {
        customerId: Number(customer.id), saleInvoiceId: invoiceId, entryType: 'earn',
        points: earn.points, amount: r2(earn.points * Number(settings.loyalty_point_value)),
        idempotencyKey: key,
        reason: `Earned on ${postedNumber || `sale #${invoiceId}`}`,
        detail: {
          eligible_amount: earn.eligible_amount,
          earn_rs_per_point: settings.loyalty_earn_rs_per_point, expires_at: expiresAt,
        },
        userId,
      });
      await createLot(conn, {
        customerId: Number(customer.id), sourceLedgerId: row.id,
        saleInvoiceId: invoiceId, points: earn.points, expiresAt,
      });
      balance = row.balance_after;
      await emitActorEvent(conn, {
        action: 'loyalty_earn', entityType: 'sale_invoice', entityId: invoiceId,
        detail: {
          posted_number: postedNumber || null, customer_id: Number(customer.id),
          points: earn.points, eligible_amount: earn.eligible_amount, balance_after: balance,
        },
      });
    }
  }
  return {
    earned: earn.points, eligible_amount: earn.eligible_amount,
    redeemed: redeem.points, redeem_amount: redeem.amount, balance,
  };
}

// Active (not yet reversed) earn/redeem rows for an invoice.
async function activeInvoiceEntries(conn, invoiceId) {
  const [rows] = await conn.query(
    'SELECT * FROM loyalty_points_ledger WHERE sale_invoice_id = ? ORDER BY id ASC', [invoiceId]);
  const reversedIds = new Set();
  for (const row of rows) {
    if (row.entry_type === 'earn_reversal' || row.entry_type === 'redeem_reversal') {
      const detail = parseJson(row.detail, {});
      if (detail.original_ledger_id) reversedIds.add(Number(detail.original_ledger_id));
    }
  }
  return {
    rows,
    earn: rows.filter((r) => r.entry_type === 'earn' && !reversedIds.has(Number(r.id))),
    redeem: rows.filter((r) => r.entry_type === 'redeem' && !reversedIds.has(Number(r.id))),
  };
}

// Undo an invoice's active earn + redeem (edit re-apply, reverse, delete).
// Earned points are clawed back in full even if already spent (balance may
// go negative); redeemed points return to their original lots. Idempotent:
// a second call finds no active entries and moves nothing.
async function reverseInvoiceLoyalty(conn, { invoiceId, postedNumber = null, reason = 'Invoice reversed', userId = null }) {
  const settings = await loadLoyaltySettings(conn);
  const { earn, redeem } = await activeInvoiceEntries(conn, invoiceId);
  let earnedReversed = 0;
  let redeemedRestored = 0;
  let customerId = null;
  for (const entry of redeem) {
    customerId = Number(entry.customer_id);
    const pts = Math.abs(Math.trunc(Number(entry.points)));
    const key = `redeem-reversal:ledger:${entry.id}`;
    if (pts > 0 && !(await findLedgerByKey(conn, key))) {
      const detail = parseJson(entry.detail, {});
      await restoreAllocations(conn, detail.allocations || [], settings);
      await insertLedger(conn, {
        customerId, saleInvoiceId: invoiceId, entryType: 'redeem_reversal',
        points: pts, amount: Number(entry.amount) || 0, idempotencyKey: key,
        reason, detail: { original_ledger_id: Number(entry.id) }, userId,
      });
      redeemedRestored += pts;
    }
  }
  for (const entry of earn) {
    customerId = Number(entry.customer_id);
    const pts = Math.abs(Math.trunc(Number(entry.points)));
    const key = `earn-reversal:ledger:${entry.id}`;
    if (pts > 0 && !(await findLedgerByKey(conn, key))) {
      // Drain this sale's own lot first, then any other open lots FIFO;
      // a shortfall stays as a negative balance (points already spent).
      const [ownLots] = await conn.query(
        `SELECT * FROM loyalty_points_lots
          WHERE source_ledger_id = ? AND points_remaining > 0 ORDER BY id ASC`, [entry.id]);
      let remaining = pts;
      for (const lot of ownLots) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, Math.trunc(Number(lot.points_remaining)));
        await conn.query(
          'UPDATE loyalty_points_lots SET points_remaining = points_remaining - ? WHERE id = ?',
          [take, lot.id]);
        remaining -= take;
      }
      if (remaining > 0) await consumeLotsFifo(conn, customerId, remaining);
      await insertLedger(conn, {
        customerId, saleInvoiceId: invoiceId, entryType: 'earn_reversal',
        points: -pts, amount: Number(entry.amount) || 0, idempotencyKey: key,
        reason, detail: { original_ledger_id: Number(entry.id) }, userId,
      });
      earnedReversed += pts;
    }
  }
  const balance = customerId ? await syncBalanceCache(conn, customerId) : null;
  if (earnedReversed || redeemedRestored) {
    await emitActorEvent(conn, {
      action: 'loyalty_reverse', entityType: 'sale_invoice', entityId: invoiceId,
      detail: {
        posted_number: postedNumber, customer_id: customerId,
        earned_reversed: earnedReversed, redeemed_restored: redeemedRestored,
        balance_after: balance, reason,
      },
    });
  }
  return { earned_reversed: earnedReversed, redeemed_restored: redeemedRestored, customer_id: customerId, balance };
}

// Proportional clawback + redeem restore for one sale return. Targets are
// cumulative over all returns against the invoice (floor), so several
// partial returns sum to the full earn/redeem exactly on a full return
// and never overshoot. Unique keys per return id make a replay a no-op.
// Cumulative-target plan for the returns currently on an invoice
// (the return being created/edited is already in sale_returns, and an
// edit has already undone its own prior movements). Shared by the
// settlement preview and the apply step so the cash/credit leg and
// the points leg can never disagree.
async function returnLoyaltyPlan(conn, invoice) {
  const empty = {
    customerId: null, settings: null, earn: [], redeem: [],
    earnedTotal: 0, redeemedTotal: 0, invoiceTotal: 0, ratio: 0,
    priorClawed: 0, priorRestored: 0, clawNow: 0, restoreNow: 0,
    restoreAmount: 0,
  };
  if (!invoice || !invoice.id) return empty;
  const customerId = Number(invoice.customer_id);
  const [custRows] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
  const customer = custRows[0] || null;
  if (!customer || isWalkInName(customer.name)) return empty;
  const settings = await loadLoyaltySettings(conn);
  const { earn, redeem } = await activeInvoiceEntries(conn, invoice.id);
  const earnedTotal = earn.reduce((s, e) => s + Math.abs(Math.trunc(Number(e.points))), 0);
  const redeemedTotal = redeem.reduce((s, e) => s + Math.abs(Math.trunc(Number(e.points))), 0);
  if (!earnedTotal && !redeemedTotal) return { ...empty, customerId, settings };
  const [[retSum]] = await conn.query(
    'SELECT COALESCE(SUM(total), 0) AS t FROM sale_returns WHERE sale_invoice_id = ?',
    [invoice.id]);
  const invoiceTotal = r2(Number(invoice.total) || 0);
  const returnedCumulative = Math.min(r2(Number(retSum.t) || 0), invoiceTotal > 0 ? invoiceTotal : r2(Number(retSum.t) || 0));
  const ratio = invoiceTotal > 0 ? returnedCumulative / invoiceTotal : 0;
  const [prior] = await conn.query(
    `SELECT entry_type, COALESCE(SUM(points), 0) AS pts FROM loyalty_points_ledger
      WHERE sale_invoice_id = ? AND entry_type IN
        ('return_clawback', 'return_clawback_reversal', 'return_redeem_restore', 'return_redeem_restore_reversal')
      GROUP BY entry_type`, [invoice.id]);
  const priorPts = (t) => Math.trunc(Number(prior.find((p) => p.entry_type === t)?.pts || 0));
  // Net of return edit/delete undos, so a re-applied return claws/restores
  // the full cumulative target again.
  const priorClawed = Math.max(0, Math.abs(priorPts('return_clawback')) - priorPts('return_clawback_reversal'));
  const priorRestored = Math.max(0, priorPts('return_redeem_restore') - Math.abs(priorPts('return_redeem_restore_reversal')));
  const clawNow = Math.max(0, Math.floor(earnedTotal * ratio) - priorClawed);
  const restoreNow = Math.max(0, Math.floor(redeemedTotal * ratio) - priorRestored);
  // Money value of the restored tender at the rate the invoice was
  // redeemed at (ledger amount / points), exact to the paisa.
  const redeemedAmount = redeem.reduce((s, e) => s + Math.abs(Number(e.amount) || 0), 0);
  const restoreAmount = redeemedTotal > 0
    ? r2(redeemedAmount * restoreNow / redeemedTotal) : 0;
  return {
    customerId, settings, earn, redeem, earnedTotal, redeemedTotal,
    invoiceTotal, ratio, priorClawed, priorRestored, clawNow,
    restoreNow, restoreAmount,
  };
}

// Settlement preview: how much of this return's total is loyalty
// tender coming back as points (so cash/credit is total minus this).
async function previewReturnRestore(conn, invoice) {
  const plan = await returnLoyaltyPlan(conn, invoice);
  return { points: plan.restoreNow, amount: plan.restoreAmount };
}

async function applyReturnLoyalty(conn, {
  returnId, postedNumber = null, invoice, returnTotal, userId = null,
}) {
  const none = { clawed_back: 0, redeem_restored: 0, restore_amount: 0, balance: null };
  const plan = await returnLoyaltyPlan(conn, invoice);
  if (!plan.customerId) return none;
  const {
    customerId, settings, earn, redeem, invoiceTotal, ratio,
    priorRestored, clawNow, restoreNow, restoreAmount,
  } = plan;
  await expireLots(conn, customerId, userId);
  let clawed = 0;
  let restored = 0;
  if (clawNow > 0) {
    // Generation suffix: a return edited/re-applied after an undo gets a
    // fresh key; a replayed create never reaches here twice.
    const [[clawCnt]] = await conn.query(
      "SELECT COUNT(*) AS n FROM loyalty_points_ledger WHERE sale_return_id = ? AND entry_type = 'return_clawback'",
      [returnId]);
    const key = `return-clawback:return:${returnId}:g${Number(clawCnt.n) + 1}`;
    if (!(await findLedgerByKey(conn, key))) {
      // Drain the invoice's earn lots first, then FIFO.
      let remaining = clawNow;
      const earnIds = earn.map((e) => Number(e.id));
      if (earnIds.length) {
        const [ownLots] = await conn.query(
          `SELECT * FROM loyalty_points_lots
            WHERE source_ledger_id IN (${earnIds.map(() => '?').join(',')}) AND points_remaining > 0
            ORDER BY (expires_at IS NULL) ASC, expires_at ASC, id ASC`, earnIds);
        for (const lot of ownLots) {
          if (remaining <= 0) break;
          const take = Math.min(remaining, Math.trunc(Number(lot.points_remaining)));
          await conn.query(
            'UPDATE loyalty_points_lots SET points_remaining = points_remaining - ? WHERE id = ?',
            [take, lot.id]);
          remaining -= take;
        }
      }
      if (remaining > 0) await consumeLotsFifo(conn, customerId, remaining);
      await insertLedger(conn, {
        customerId, saleInvoiceId: invoice.id, saleReturnId: returnId,
        entryType: 'return_clawback', points: -clawNow,
        amount: r2(clawNow * Number(settings.loyalty_point_value)),
        idempotencyKey: key,
        reason: `Points clawed back on return ${postedNumber || `#${returnId}`}`,
        detail: { return_total: r2(returnTotal), invoice_total: invoiceTotal, ratio: r2(ratio * 10000) / 10000 },
        userId,
      });
      clawed = clawNow;
    }
  }
  if (restoreNow > 0) {
    const [[restoreCnt]] = await conn.query(
      "SELECT COUNT(*) AS n FROM loyalty_points_ledger WHERE sale_return_id = ? AND entry_type = 'return_redeem_restore'",
      [returnId]);
    const key = `return-redeem-restore:return:${returnId}:g${Number(restoreCnt.n) + 1}`;
    if (!(await findLedgerByKey(conn, key))) {
      // Restore into the original redemption lots, in allocation order,
      // skipping what earlier returns already put back.
      const allocations = [];
      for (const entry of redeem) {
        const detail = parseJson(entry.detail, {});
        for (const a of detail.allocations || []) allocations.push({ ...a });
      }
      let toSkip = priorRestored;
      let toRestore = restoreNow;
      const restoreAllocs = [];
      for (const alloc of allocations) {
        if (toRestore <= 0) break;
        let pts = Math.trunc(Number(alloc.points) || 0);
        if (toSkip > 0) {
          const skipped = Math.min(toSkip, pts);
          toSkip -= skipped;
          pts -= skipped;
        }
        if (pts <= 0) continue;
        const take = Math.min(pts, toRestore);
        restoreAllocs.push({ lot_id: alloc.lot_id, points: take });
        toRestore -= take;
      }
      await restoreAllocations(conn, restoreAllocs, settings);
      if (toRestore > 0) {
        // Original lots are gone (customer merge/delete edge): credit a
        // fresh lot so the points are not lost.
        await createLot(conn, {
          customerId, saleInvoiceId: invoice.id, points: toRestore,
          expiresAt: expiryFor(settings),
        });
      }
      await insertLedger(conn, {
        customerId, saleInvoiceId: invoice.id, saleReturnId: returnId,
        entryType: 'return_redeem_restore', points: restoreNow,
        amount: r2(restoreNow * Number(settings.loyalty_point_value)),
        idempotencyKey: key,
        reason: `Redeemed points restored on return ${postedNumber || `#${returnId}`}`,
        detail: { allocations: restoreAllocs, return_total: r2(returnTotal), invoice_total: invoiceTotal },
        userId,
      });
      restored = restoreNow;
    }
  }
  const balance = await syncBalanceCache(conn, customerId);
  if (clawed || restored) {
    await emitActorEvent(conn, {
      action: 'loyalty_return', entityType: 'sale_return', entityId: returnId,
      detail: {
        posted_number: postedNumber, sale_invoice_id: invoice.id, customer_id: customerId,
        clawed_back: clawed, redeem_restored: restored, balance_after: balance,
      },
    });
  }
  return { clawed_back: clawed, redeem_restored: restored, restore_amount: restored ? restoreAmount : 0, balance };
}

// Undo a return's loyalty movements (return edit/delete): clawed points go
// back to the invoice's earn lots, restored points are debited FIFO.
async function reverseReturnLoyalty(conn, { returnId, userId = null }) {
  const settings = await loadLoyaltySettings(conn);
  const [rows] = await conn.query(
    `SELECT * FROM loyalty_points_ledger
      WHERE sale_return_id = ? AND entry_type IN ('return_clawback', 'return_redeem_restore')
      ORDER BY id ASC`, [returnId]);
  let undone = 0;
  let customerId = null;
  for (const entry of rows) {
    customerId = Number(entry.customer_id);
    const key = `return-undo:ledger:${entry.id}`;
    if (await findLedgerByKey(conn, key)) continue;
    const pts = Math.abs(Math.trunc(Number(entry.points)));
    if (!pts) continue;
    if (entry.entry_type === 'return_clawback') {
      // Credit back into a fresh lot tied to the invoice (the original
      // earn lot may have been drained/expired in the meantime).
      const row = await insertLedger(conn, {
        customerId, saleInvoiceId: entry.sale_invoice_id, saleReturnId: returnId,
        entryType: 'return_clawback_reversal', points: pts,
        amount: Number(entry.amount) || 0, idempotencyKey: key,
        reason: 'Sale return edited/deleted — clawback undone',
        detail: { original_ledger_id: Number(entry.id) }, userId,
      });
      await createLot(conn, {
        customerId, sourceLedgerId: row.id, saleInvoiceId: entry.sale_invoice_id,
        points: pts, expiresAt: expiryFor(settings),
      });
    } else {
      await consumeLotsFifo(conn, customerId, pts);
      await insertLedger(conn, {
        customerId, saleInvoiceId: entry.sale_invoice_id, saleReturnId: returnId,
        entryType: 'return_redeem_restore_reversal', points: -pts,
        amount: Number(entry.amount) || 0, idempotencyKey: key,
        reason: 'Sale return edited/deleted — redeem restore undone',
        detail: { original_ledger_id: Number(entry.id) }, userId,
      });
    }
    undone += pts;
  }
  const balance = customerId ? await syncBalanceCache(conn, customerId) : null;
  if (undone) {
    await emitActorEvent(conn, {
      action: 'loyalty_return_reverse', entityType: 'sale_return', entityId: returnId,
      detail: { customer_id: customerId, points: undone, balance_after: balance },
    });
  }
  return { undone, customer_id: customerId, balance };
}

// Manual adjustment (admin / loyalty.adjust, reason required by route).
async function adjustPoints(conn, { customer, points, reason, idempotencyKey = null, userId = null }) {
  const pts = Number(points);
  if (!Number.isInteger(pts) || pts === 0) {
    fail(422, {
      message: 'Points must be a non-zero whole number.',
      errors: { points: ['Points must be a non-zero whole number.'] },
    });
  }
  const settings = await loadLoyaltySettings(conn);
  await expireLots(conn, Number(customer.id), userId);
  const key = idempotencyKey
    ? `adjust:${customer.id}:${String(idempotencyKey).slice(0, 150)}`
    : `adjust:${customer.id}:${crypto.randomUUID()}`;
  const existing = await findLedgerByKey(conn, key);
  if (existing) {
    // Same key, different adjustment is a conflict, never a silent
    // replay of the first one (generic-layer semantics; this endpoint
    // is mutex-only there, so the check lives here).
    if (Math.trunc(Number(existing.points)) !== pts
      || String(existing.reason || '') !== String(reason || '')) {
      fail(409, {
        message: 'Idempotency key already used with a different loyalty adjustment.',
        already_posted: true, payload_mismatch: true,
      });
    }
    return {
      entry: existing, balance: await syncBalanceCache(conn, Number(customer.id)),
      already_applied: true,
    };
  }
  if (pts < 0) {
    const balance = await ledgerBalance(conn, Number(customer.id));
    if (-pts > balance) {
      fail(422, {
        message: `Customer has ${Math.max(balance, 0)} loyalty points; ${-pts} cannot be deducted.`,
        errors: { points: [`Customer has ${Math.max(balance, 0)} loyalty points available.`] },
      });
    }
  }
  let lotId = null;
  if (pts < 0) await consumeLotsFifo(conn, Number(customer.id), -pts);
  const row = await insertLedger(conn, {
    customerId: Number(customer.id), entryType: 'adjust', points: pts,
    amount: r2(Math.abs(pts) * Number(settings.loyalty_point_value)),
    idempotencyKey: key, reason, userId,
  });
  if (pts > 0) {
    lotId = await createLot(conn, {
      customerId: Number(customer.id), sourceLedgerId: row.id,
      points: pts, expiresAt: expiryFor(settings),
    });
  }
  await emitActorEvent(conn, {
    action: 'loyalty_adjust', entityType: 'customer', entityId: Number(customer.id),
    detail: { points: pts, reason, balance_after: row.balance_after, lot_id: lotId },
  });
  const [entries] = await conn.query(
    'SELECT * FROM loyalty_points_ledger WHERE id = ? LIMIT 1', [row.id]);
  return { entry: entries[0], balance: row.balance_after, already_applied: false };
}

module.exports = {
  LOYALTY_DEFAULTS,
  SETTINGS_COLUMNS,
  ensureLoyaltySchema,
  normalizeSettings,
  loadLoyaltySettings,
  expireLots,
  getBalance,
  ledgerBalance,
  syncBalanceCache,
  calculateEarn,
  validateRedeem,
  applySaleLoyalty,
  reverseInvoiceLoyalty,
  applyReturnLoyalty,
  previewReturnRestore,
  reverseReturnLoyalty,
  adjustPoints,
  isWalkInName,
  parseJson,
};

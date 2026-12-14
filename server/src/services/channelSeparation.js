// Retail / wholesale separation Stages 1-2 (2026-12-14, Malik decisions):
// two channels in one business. Series SI- (retail) / WS- (wholesale),
// sale_system mode enforced server-side, channel permissions, customer
// type + per-channel credit, licence per channel, one drawer with
// channel-tagged movements, shared stock pool.
// Per-customer price memory is WHOLESALE ONLY (Malik correction):
// saving a wholesale bill updates that customer's price + discount per
// product; the next wholesale bill auto-picks them up. Retail pricing
// is untouched.
const { pool } = require('../db');
const { fail, r2, isAdminUser, canUser } = require('./invoiceCalc');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const CHANNELS = ['retail', 'wholesale'];
const CHANNEL_PERMS = { retail: 'sale-invoice.retail', wholesale: 'sale-invoice.wholesale' };

const CUSTOMER_COLUMNS = [
  ['customer_type', "VARCHAR(20) NOT NULL DEFAULT 'both'"],
  ['retail_credit_limit', 'DECIMAL(15,2) NULL'],
  ['retail_credit_days', 'INT NULL'],
  ['wholesale_credit_limit', 'DECIMAL(15,2) NULL'],
  ['wholesale_credit_days', 'INT NULL'],
];
const SETTINGS_COLUMNS = [
  ['retail_license_number', 'VARCHAR(255) NULL'],
  ['wholesale_license_number', 'VARCHAR(255) NULL'],
];
const ACCOUNT_TXN_COLUMNS = [
  ['channel', 'VARCHAR(20) NULL'],
];

let schemaReady = null;
function ensureChannelSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const addColumns = async (table, cols) => {
        try {
          const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
          const have = new Set(existing.map((c) => c.Field));
          for (const [col, def] of cols) {
            if (!have.has(col)) {
              try { await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${def}`); } catch (_) { /* migrator backstop */ }
            }
          }
        } catch (_) { /* table may not exist on a bare DB */ }
      };
      await addColumns('customers', CUSTOMER_COLUMNS);
      await addColumns('settings', SETTINGS_COLUMNS);
      await addColumns('account_transactions', ACCOUNT_TXN_COLUMNS);
      if (isSqlite) {
        await pool.query(`CREATE TABLE IF NOT EXISTS customer_channel_prices (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          customer_id INTEGER NOT NULL,
          product_id INTEGER NOT NULL,
          channel VARCHAR(20) NOT NULL DEFAULT 'wholesale',
          price NUMERIC(15,2) NOT NULL DEFAULT 0,
          pack_price NUMERIC(15,2) NULL,
          discount_percentage NUMERIC(8,2) NOT NULL DEFAULT 0,
          source_invoice_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT ccp_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT ccp_product_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
        )`);
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS ccp_unique ON customer_channel_prices (customer_id, product_id, channel)');
      } else {
        await pool.query(`CREATE TABLE IF NOT EXISTS customer_channel_prices (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          customer_id BIGINT UNSIGNED NOT NULL,
          product_id BIGINT UNSIGNED NOT NULL,
          channel VARCHAR(20) NOT NULL DEFAULT 'wholesale',
          price DECIMAL(15,2) NOT NULL DEFAULT 0,
          pack_price DECIMAL(15,2) NULL,
          discount_percentage DECIMAL(8,2) NOT NULL DEFAULT 0,
          source_invoice_id BIGINT UNSIGNED NULL,
          created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY ccp_unique (customer_id, product_id, channel),
          KEY idx_ccp_customer (customer_id, channel)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      }
      // Backfill legacy wholesale memory (pack price only) once.
      try {
        await pool.query(
          `INSERT IGNORE INTO customer_channel_prices (customer_id, product_id, channel, price, pack_price, discount_percentage)
           SELECT w.customer_id, w.product_id, 'wholesale',
                  CASE WHEN COALESCE(p.pack_size,1) > 0 THEN w.pack_price / p.pack_size ELSE w.pack_price END,
                  w.pack_price, 0
           FROM customer_whole_sale_prices w LEFT JOIN products p ON p.id = w.product_id`
        );
      } catch (_) { /* legacy table absent */ }
      // Channel permissions: create once; on first creation copy grants
      // from roles holding sale-invoice.create so existing cashiers keep
      // working, then admins can remove a channel per role.
      for (const perm of Object.values(CHANNEL_PERMS)) {
        try {
          const [existing] = await pool.query(
            "SELECT id FROM permissions WHERE name = ? AND guard_name = 'sanctum' LIMIT 1", [perm]);
          if (!existing.length) {
            const [ins] = await pool.query(
              "INSERT INTO permissions (name, guard_name) VALUES (?, 'sanctum')", [perm]);
            const permId = ins.insertId;
            if (permId) {
              await pool.query(
                `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
                 SELECT ?, rhp.role_id FROM role_has_permissions rhp
                 JOIN permissions p ON p.id = rhp.permission_id
                 WHERE p.name IN ('sale-invoice.create','sale-invoice.update','sale-invoice.view')`,
                [permId]);
            }
          }
        } catch (_) { /* permissions tables absent on bare DB */ }
      }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// Wholesale bills belong to a named B2B customer (Malik, 2026-12-14):
// walk-in / default / missing customers can never save a wholesale
// invoice, on create or update. Retail keeps its walk-in fallback.
const WHOLESALE_CUSTOMER_REQUIRED =
  'Select a named wholesale customer before saving — wholesale invoices cannot be saved for Walk-In, the default customer, or with no customer.';

function isWalkInOrDefaultCustomer(customer) {
  if (!customer) return true;
  // is_default exists on accounts/tax_rates, not customers today; honour
  // it if a customers.is_default column ever appears.
  if (customer.is_default === 1 || customer.is_default === true || customer.is_default === '1') return true;
  const name = String(customer.name || '').trim();
  if (!name) return true;
  if (/walk[\s\-_]*in/i.test(name)) return true;
  if (/^default(\s+customer)?$/i.test(name)) return true;
  return false;
}

// Throws 422 (clear message) when a wholesale save has no named customer.
// Returns the customer row otherwise; retail is untouched (returns null).
async function assertWholesaleNamedCustomer(conn, { channel, customerId }) {
  if (channel !== 'wholesale') return null;
  if (customerId === undefined || customerId === null || customerId === '' || Number(customerId) <= 0) {
    fail(422, { message: WHOLESALE_CUSTOMER_REQUIRED, errors: { customer_id: [WHOLESALE_CUSTOMER_REQUIRED] } });
  }
  const [rows] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
  if (!rows.length || isWalkInOrDefaultCustomer(rows[0])) {
    fail(422, { message: WHOLESALE_CUSTOMER_REQUIRED, errors: { customer_id: [WHOLESALE_CUSTOMER_REQUIRED] } });
  }
  return rows[0];
}

function channelOf(saleType) {
  return saleType === 'wholesale' ? 'wholesale' : 'retail';
}
function seriesPrefix(channel) {
  return channel === 'wholesale' ? 'WS' : 'SI';
}

// Server-enforced sale_system mode + channel permission. Admin bypasses
// permission, never the mode (a retail-only shop must not create
// wholesale bills through the API).
async function enforceChannel(conn, { saleType, user }) {
  const channel = channelOf(saleType);
  let mode = 'retail_wholesale';
  try {
    const [rows] = await conn.query('SELECT sale_system FROM settings WHERE id = 1 LIMIT 1');
    if (rows.length && rows[0].sale_system) mode = String(rows[0].sale_system);
  } catch (_) { /* settings absent: default both */ }
  if (mode === 'retail' && channel === 'wholesale') {
    fail(422, {
      message: 'Wholesale sales are disabled: this shop is set to Retail Only in Settings.',
      errors: { sale_type: ['Wholesale is disabled in Settings (Retail Only).'] },
    });
  }
  if (mode === 'wholesale' && channel === 'retail') {
    fail(422, {
      message: 'Retail sales are disabled: this shop is set to Wholesale Only in Settings.',
      errors: { sale_type: ['Retail is disabled in Settings (Wholesale Only).'] },
    });
  }
  if (user && !isAdminUser(user) && !canUser(user, CHANNEL_PERMS[channel])) {
    // Backward compat: a user whose role predates channel permissions
    // and was never granted either channel keeps generic access. Once
    // a role holds one channel, the other is denied.
    const hasAnyChannel = canUser(user, CHANNEL_PERMS.retail) || canUser(user, CHANNEL_PERMS.wholesale);
    if (hasAnyChannel) {
      fail(403, {
        message: `You do not have permission for ${channel} sales.`,
        errors: { sale_type: [`Missing permission ${CHANNEL_PERMS[channel]}.`] },
      });
    }
  }
  return channel;
}

// Wholesale-only price memory: every saved wholesale line for a named
// (non-walk-in) customer updates price + discount. Returns count.
async function saveCustomerPriceMemory(conn, { customerId, channel, items, invoiceId }) {
  if (channel !== 'wholesale' || !customerId) return 0;
  const [cust] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
  if (!cust.length || isWalkInOrDefaultCustomer(cust[0])) return 0;
  let saved = 0;
  for (const it of items || []) {
    const productId = Number(it.product_id);
    const price = r2(Number(it.price) || 0);
    if (!productId || price <= 0) continue;
    const packSize = Math.max(1, Number(it.pack_size || 1));
    const packPrice = it.pack_price !== undefined && it.pack_price !== null && Number(it.pack_price) > 0
      ? r2(Number(it.pack_price)) : r2(price * packSize);
    const discount = Math.min(100, Math.max(0, r2(Number(it.item_discount_percentage) || 0)));
    await conn.query(
      `INSERT INTO customer_channel_prices
         (customer_id, product_id, channel, price, pack_price, discount_percentage, source_invoice_id)
       VALUES (?, ?, 'wholesale', ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE price = VALUES(price), pack_price = VALUES(pack_price),
         discount_percentage = VALUES(discount_percentage),
         source_invoice_id = VALUES(source_invoice_id), updated_at = CURRENT_TIMESTAMP`,
      [customerId, productId, price, packPrice, discount, invoiceId || null]);
    // Keep legacy table in sync for booker pricing.
    try {
      await conn.query(
        `INSERT INTO customer_whole_sale_prices (customer_id, product_id, pack_price) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE pack_price = VALUES(pack_price)`,
        [customerId, productId, packPrice]);
    } catch (_) { /* legacy absent */ }
    saved += 1;
  }
  return saved;
}

async function listCustomerPrices(conn, customerId, channel = 'wholesale') {
  const [rows] = await conn.query(
    `SELECT ccp.product_id, ccp.price, ccp.pack_price, ccp.discount_percentage,
            ccp.source_invoice_id, ccp.updated_at, p.name AS product_name
     FROM customer_channel_prices ccp LEFT JOIN products p ON p.id = ccp.product_id
     WHERE ccp.customer_id = ? AND ccp.channel = ? ORDER BY p.name`,
    [customerId, channel]);
  return rows.map((r) => ({
    product_id: Number(r.product_id),
    product_name: r.product_name || null,
    price: r2(Number(r.price) || 0),
    pack_price: r.pack_price === null ? null : r2(Number(r.pack_price)),
    discount_percentage: r2(Number(r.discount_percentage) || 0),
    source: 'customer_memory',
    source_invoice_id: r.source_invoice_id ? Number(r.source_invoice_id) : null,
    updated_at: r.updated_at || null,
  }));
}

// Missing wholesale price = warn, never silently fall back to retail.
async function wholesalePriceWarnings(conn, { customerId, items }) {
  const ids = [...new Set((items || []).map((i) => Number(i.product_id)).filter(Boolean))];
  if (!ids.length) return [];
  const [prods] = await conn.query(
    `SELECT id, name, whole_sale_pack_price, whole_sale_unit_price FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  const memory = new Set();
  if (customerId) {
    const [mem] = await conn.query(
      `SELECT product_id FROM customer_channel_prices WHERE customer_id = ? AND channel = 'wholesale'
       AND product_id IN (${ids.map(() => '?').join(',')})`, [customerId, ...ids]);
    mem.forEach((m) => memory.add(Number(m.product_id)));
  }
  const warnings = [];
  for (const p of prods) {
    const hasWs = Number(p.whole_sale_pack_price) > 0 || Number(p.whole_sale_unit_price) > 0;
    if (!hasWs && !memory.has(Number(p.id))) {
      warnings.push({
        product_id: Number(p.id),
        product_name: p.name,
        message: `${p.name} has no wholesale price set — the price on this bill was used as entered (retail price was NOT applied automatically). Set a wholesale price on the product, or this customer's price is now remembered.`,
      });
    }
  }
  return warnings;
}

function creditTermsFor(customer, channel) {
  if (!customer) return { limit: null, days: 30 };
  const limitRaw = channel === 'wholesale' ? customer.wholesale_credit_limit : customer.retail_credit_limit;
  const daysRaw = channel === 'wholesale' ? customer.wholesale_credit_days : customer.retail_credit_days;
  return {
    limit: limitRaw !== null && limitRaw !== undefined && limitRaw !== ''
      ? Number(limitRaw)
      : (customer.credit_limit !== null && customer.credit_limit !== undefined ? Number(customer.credit_limit) : null),
    days: daysRaw !== null && daysRaw !== undefined && daysRaw !== ''
      ? Number(daysRaw)
      : (customer.credit_days !== null && customer.credit_days !== undefined ? Number(customer.credit_days) : 30),
  };
}

function licenceForChannel(setting, channel) {
  if (!setting) return '';
  const specific = channel === 'wholesale' ? setting.wholesale_license_number : setting.retail_license_number;
  return specific || setting.drug_licence_no || setting.license_number || '';
}

module.exports = {
  CHANNELS, CHANNEL_PERMS, CUSTOMER_COLUMNS, SETTINGS_COLUMNS,
  ensureChannelSchema, channelOf, seriesPrefix, enforceChannel,
  saveCustomerPriceMemory, listCustomerPrices, wholesalePriceWarnings,
  creditTermsFor, licenceForChannel,
  WHOLESALE_CUSTOMER_REQUIRED, isWalkInOrDefaultCustomer, assertWholesaleNamedCustomer,
};

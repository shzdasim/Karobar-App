// SQLite / SQL-dump / Waseela CSV import — Node port of the .NET
// SqliteImportController + WaseelaAndSqliteImportEngine (table/column
// mapping only; there is NO background service in this port).
//
// Flow (same as .NET): unlock -> upload -> preview-table -> commit,
// keyed by a one-time session token. Staging lives on disk under
// server/storage/imports/sqlite/ + an in-memory session map; NO new DB
// table is needed, so there is no migration for this feature.
//
// DEVIATIONS from .NET (documented, deliberate):
// - Unlock verifies the CURRENT user's bcrypt password (bcryptjs, same
//   hash the login route checks) or SQLITE_IMPORT_ADMIN_HASH when set,
//   and issues the same date-scoped HMAC token scheme as .NET.
// - SQLite files are read with the `sqlite3` CLI (present on this host;
//   no sqlite npm driver is installed) in read-only mode; nothing is
//   written to the source file.
// - Only `merge` mode is supported. `replace` (truncate + reload) is
//   rejected with 422: this backend must NEVER drop or truncate data.
// - Commit does plain column mapping + INSERT ... ON DUPLICATE KEY UPDATE
//   (upsert) or INSERT IGNORE (skip). It does NOT do the .NET engine's
//   FK idMap translation, batch reconciliation, or safety-backup snapshot.
//   The one exception: *_id columns fed a NAME are resolved by name in
//   the referenced table (auto-creating categories/brands/suppliers/
//   formulations masters), mirroring the JSON importers in imports.js.
// - Upload size is capped at 1 GB by the multipart middleware for this
//   route (ordinary form files stay at 10 MB). SQL/CSV text is still
//   capped at 256 MB in-memory by this router (MAX_TEXT_BYTES).
// - No `local_file_path` server-disk import: upload only.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pathToFileURL } = require('url');
const { DatabaseSync } = require('node:sqlite');
const { pool } = require('../db');
const { validationError, serialize } = require('../helpers');
const { authMiddleware, requirePerm, bcrypt, isAdmin } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

const PERM = 'sqlite-import.manage';
// NOTE FOR COORDINATOR: add "sqlite-import.manage" to the PERMISSIONS array
// in server/src/seed.js and grant it to the Admin role. Admins bypass
// requirePerm anyway (see auth.js `can()`), so the endpoints work for the
// admin user before the seed change lands.

// Tables that must never be previewed or imported (mirrors .NET ProtectedTables).
// Phase 1A: terminals (registry + credential hashes — an import must
// never overwrite or resurrect terminal identities; the registry
// survives reinstall because the DB itself is adopted/preserved, D4),
// idempotency_records (permanent tombstones) and actor_events (audit
// trail) are local accountability state, protected the same way.
// Phase 1B: pairing codes/requests likewise — an import must never
// resurrect pairing state. The server TLS identity is not in the DB
// at all (0600 files next to it), so no import/restore can carry or
// overwrite it; a restored DB on a new PC mints a new identity and
// counters refuse it until a human confirms (new trust event).
const PROTECTED_TABLES = new Set([
  'users', 'licenses', 'roles', 'permissions', 'model_has_roles',
  'model_has_permissions', 'role_has_permissions', 'sessions',
  'personal_access_tokens', 'password_reset_tokens', 'migrations',
  'cache', 'cache_locks', 'jobs', 'job_batches', 'failed_jobs',
  'backup_logs', 'backup_schedules', 'cube_provider_usages',
  'terminals', 'idempotency_records', 'actor_events',
  'terminal_pairing_codes', 'terminal_pairing_requests',
  // Phase 1E: outbox is this install's billing-event history; an
  // import must never resurrect or wipe it.
  'live_billing_events',
]);

// Import order: masters first, then dependents (mirrors .NET DependencyStages).
const STAGE_ORDER = [
  ['categories', 'brands', 'suppliers', 'formulations', 'storage_locations',
   'expense_categories', 'accounts', 'employees', 'doctors'],
  ['products', 'customers'],
  ['batches', 'product_suppliers', 'customer_whole_sale_prices'],
  ['sale_invoices', 'purchase_invoices', 'purchase_orders', 'payments', 'expenses',
   'stock_adjustments', 'stocktake_sessions'],
  ['sale_invoice_items', 'purchase_invoice_items', 'purchase_order_items',
   'sale_returns', 'purchase_returns', 'payment_allocations',
   'stock_adjustment_items', 'stocktake_items', 'stock_disposals'],
  ['sale_return_items', 'purchase_return_items', 'customer_ledgers',
   'supplier_ledgers', 'stock_disposal_items'],
];
function stageFor(table) {
  const t = String(table).toLowerCase();
  for (let i = 0; i < STAGE_ORDER.length; i++) {
    if (STAGE_ORDER[i].includes(t)) return i + 1;
  }
  return 6;
}

// Topological sort by actual MySQL FK dependencies (parent before child),
// using stageFor() + alphabetical order as the tie-breaker.
function sortJobsByFkDeps(jobs, targetSchema) {
  const byTarget = new Map();
  for (const j of jobs) {
    if (!byTarget.has(j.target)) byTarget.set(j.target, []);
    byTarget.get(j.target).push(j);
  }
  const deps = new Map(); // target -> Set<parentTarget>
  const inDegree = new Map();
  for (const t of byTarget.keys()) {
    deps.set(t, new Set());
    inDegree.set(t, 0);
  }
  for (const t of byTarget.keys()) {
    const schema = targetSchema[t];
    if (!schema) continue;
    for (const col of Object.values(schema.columns)) {
      const ref = col.refTable && col.refTable.toLowerCase();
      if (ref && ref !== t && byTarget.has(ref) && !deps.get(ref).has(t)) {
        deps.get(ref).add(t); // ref must run before t
        inDegree.set(t, inDegree.get(t) + 1);
      }
    }
  }
  const cmp = (a, b) => stageFor(a) - stageFor(b) || a.localeCompare(b);
  const ready = Array.from(byTarget.keys()).filter((t) => inDegree.get(t) === 0).sort(cmp);
  const orderedTargets = [];
  while (ready.length) {
    const cur = ready.shift();
    orderedTargets.push(cur);
    for (const child of deps.get(cur)) {
      inDegree.set(child, inDegree.get(child) - 1);
      if (inDegree.get(child) === 0) {
        ready.push(child);
        ready.sort(cmp);
      }
    }
  }
  // Append any remaining targets (e.g. mutual cycle) in stage order.
  for (const t of Array.from(byTarget.keys()).sort(cmp)) {
    if (!orderedTargets.includes(t)) orderedTargets.push(t);
  }
  const sorted = [];
  for (const t of orderedTargets) {
    const list = byTarget.get(t);
    list.sort((a, b) => a.source.localeCompare(b.source));
    sorted.push(...list);
  }
  return sorted;
}

// Table name synonyms & Abuzar Waseela legacy aliases -> canonical table
// (mirrors WaseelaAndSqliteImportEngine.TableAliases).
const TABLE_ALIASES = {
  item: 'products', items: 'products', medicine: 'products', medicines: 'products',
  drug: 'products', drugs: 'products', inventory: 'products', product: 'products',
  stock_items: 'products', category: 'categories', product_categories: 'categories',
  item_categories: 'categories', brand: 'brands', company: 'brands', companies: 'brands',
  manufacturer: 'brands', manufacturers: 'brands', generic: 'formulations',
  generics: 'formulations', salt: 'formulations', salts: 'formulations',
  formula: 'formulations', formulas: 'formulations', formulation: 'formulations',
  supplier: 'suppliers', vendor: 'suppliers', vendors: 'suppliers',
  distributor: 'suppliers', distributors: 'suppliers', customer: 'customers',
  client: 'customers', clients: 'customers', patient: 'customers', patients: 'customers',
  buyer: 'customers', buyers: 'customers', batch: 'batches',
  product_batches: 'batches', stock_batches: 'batches', lots: 'batches',
  sale: 'sale_invoices', sales: 'sale_invoices', sale_invoice: 'sale_invoices',
  sales_invoices: 'sale_invoices', bills: 'sale_invoices', pos_sales: 'sale_invoices',
  invoices: 'sale_invoices', sale_item: 'sale_invoice_items',
  sale_items: 'sale_invoice_items', sales_items: 'sale_invoice_items',
  sale_details: 'sale_invoice_items', sale_invoice_details: 'sale_invoice_items',
  bill_items: 'sale_invoice_items', invoice_items: 'sale_invoice_items',
  purchase: 'purchase_invoices', purchases: 'purchase_invoices',
  purchase_invoice: 'purchase_invoices', purchase_bills: 'purchase_invoices',
  grn: 'purchase_invoices', purchase_item: 'purchase_invoice_items',
  purchase_items: 'purchase_invoice_items', purchase_details: 'purchase_invoice_items',
  purchase_invoice_details: 'purchase_invoice_items',
  sale_return: 'sale_returns', sales_returns: 'sale_returns',
  sale_return_details: 'sale_return_items', purchase_return: 'purchase_returns',
  purchase_return_details: 'purchase_return_items',
  customer_ledger: 'customer_ledgers', supplier_ledger: 'supplier_ledgers',
  vendor_ledger: 'supplier_ledgers', vendor_ledgers: 'supplier_ledgers',
  employee: 'employees', staff: 'employees', workers: 'employees',
  expense: 'expenses', expense_category: 'expense_categories',
  bank_accounts: 'accounts', financial_accounts: 'accounts',
  locations: 'storage_locations', warehouses: 'storage_locations',
  tblitems: 'products', tbl_items: 'products', waseela_items: 'products',
  itemmaster: 'products', item_master: 'products', med_items: 'products',
  tblcompany: 'brands', tbl_company: 'brands', companymaster: 'brands',
  tblcategory: 'categories', tbl_category: 'categories', tblbatch: 'batches',
  tblbatches: 'batches', tbl_batch: 'batches', batchmaster: 'batches',
  batch_stock: 'batches', waseela_batches: 'batches', tblsupplier: 'suppliers',
  tblsuppliers: 'suppliers', tbl_suppliers: 'suppliers',
  partymaster_supplier: 'suppliers', waseela_suppliers: 'suppliers',
  tblcustomer: 'customers', tblcustomers: 'customers', tbl_customers: 'customers',
  partymaster_customer: 'customers', waseela_customers: 'customers',
  tblkhata: 'customer_ledgers', tbl_khata: 'customer_ledgers',
  customer_khata: 'customer_ledgers', opening_khata: 'customer_ledgers',
  waseela_khata: 'customer_ledgers', supplier_khata: 'supplier_ledgers',
  vendor_khata: 'supplier_ledgers',
};

// Column synonyms per target column (subset of .NET ColumnAliases — the
// ones that occur in this schema; keeps mapping useful without the full list).
const COLUMN_ALIASES = {
  product_code: ['code', 'sku', 'item_code', 'itemcode', 'prod_code', 'productcode', 'medicine_code', 'article_no', 'waseela_code'],
  name: ['title', 'product_name', 'item_name', 'itemname', 'medname', 'medicine_name', 'brand_name', 'companyname', 'category_name', 'supplier_name', 'partyname', 'vendor_name', 'customer_name', 'client_name', 'party_name', 'employee_name', 'full_name', 'account_name', 'location_name'],
  formulation: ['formula', 'generic', 'generic_name', 'genericname', 'salt', 'salt_name', 'saltname', 'composition', 'active_ingredient'],
  description: ['desc', 'details', 'narration', 'summary', 'info', 'khatadetail', 'particulars'],
  pack_size: ['units_per_pack', 'units', 'uom_qty', 'pack', 'packing', 'packsize', 'pieces_per_pack', 'box_size', 'strip_size'],
  quantity: ['qty', 'stock', 'onhand', 'on_hand', 'current_stock', 'total_qty', 'total_quantity', 'available_qty', 'units_qty', 'closingstock', 'openingstock'],
  pack_purchase_price: ['ppp', 'purchase_price_pack', 'pack_cost', 'cost_per_pack', 'box_cost', 'trade_price_pack', 'tp_pack', 'tppack', 'tradeprice'],
  pack_sale_price: ['psp', 'sale_price_pack', 'pack_retail_price', 'mrp_pack', 'box_price', 'retail_pack_price', 'mrp', 'retailprice'],
  unit_purchase_price: ['upp', 'purchase_price_unit', 'unit_cost', 'cost', 'cost_price', 'purchase_price', 'buy_price', 'rate', 'trade_price', 'unitcost'],
  unit_sale_price: ['usp', 'sale_price_unit', 'unit_price', 'price', 'sale_price', 'selling_price', 'retail_price', 'unitrate'],
  avg_price: ['average_price', 'weighted_avg', 'wac', 'wa_cost', 'avg_cost'],
  margin: ['gross_margin_pct', 'profit_margin', 'margin_percentage', 'markup'],
  narcotic: ['is_narcotic', 'controlled', 'is_controlled', 'narcotics'],
  max_discount: ['maxdisc', 'max_discount_pct', 'max_disc'],
  category_id: ['cat_id', 'category', 'category_name', 'cat_name', 'catid'],
  brand_id: ['company_id', 'companyid', 'manufacturer_id', 'brand', 'brand_name', 'company_name', 'companyname', 'manufacturer'],
  supplier_id: ['vendor_id', 'distributor_id', 'supplier', 'supplier_name', 'vendor', 'vendor_name', 'partyid'],
  customer_id: ['client_id', 'patient_id', 'buyer_id', 'customer', 'customer_name', 'client_name', 'partyid', 'partyname', 'party_name'],
  product_id: ['item_id', 'itemid', 'medicine_id', 'drug_id', 'product_code', 'sku'],
  rack: ['shelf', 'bin', 'cabinet', 'row_rack', 'rackno', 'rack_no', 'locationcode'],
  barcode: ['ean', 'upc', 'bar_code', 'gtin', 'qr_code', 'itembarcode'],
  batch_number: ['batch', 'batch_no', 'batchno', 'lot', 'lot_no', 'lot_number'],
  expiry_date: ['expiry', 'exp_date', 'expdate', 'expire_date', 'expiration_date', 'exp'],
  phone: ['phone_number', 'mobile', 'mobile_no', 'mobileno', 'contact', 'contact_no', 'tel', 'telephone', 'cell'],
  email: ['email_address', 'mail'],
  address: ['street_address', 'location', 'city', 'partyaddress'],
  posted_number: ['invoice_no', 'inv_no', 'bill_no', 'billno', 'voucher_no', 'voucherno', 'doc_no', 'number', 'ref_no', 'code', 'return_no'],
  invoice_number: ['bill_no', 'billno', 'supplier_invoice_no', 'ref_no', 'inv_no'],
  date: ['invoice_date', 'sale_date', 'bill_date', 'inv_date', 'trans_date', 'created_date'],
  posted_date: ['invoice_date', 'purchase_date', 'bill_date', 'inv_date', 'trans_date'],
  entry_date: ['date', 'khata_date', 'trans_date', 'ledger_date'],
  total: ['net_total', 'grand_total', 'invoice_total', 'net_amount', 'bill_amount', 'amount'],
  invoice_total: ['total', 'debit', 'opening_debit', 'openingbalance', 'opening_balance', 'khata_debit', 'bill_amount'],
  notes: ['note', 'remarks', 'description', 'comments'],
  // Legacy item-table shapes (Malik, 2026-12-12: old purchase invoices
  // imported with 0 item rows — the items were skipped because these
  // columns had no alias and derivable required fields were missing).
  purchase_invoice_id: ['invoice_id', 'purchase_id', 'bill_id', 'grn_id', 'purchase_bill_id'],
  sale_invoice_id: ['invoice_id', 'sale_id', 'bill_id'],
  purchase_order_id: ['order_id', 'po_id'],
  sale_return_id: ['return_id', 'invoice_id'],
  purchase_return_id: ['return_id', 'invoice_id'],
  pack_quantity: ['pack_qty', 'packs', 'qty_pack', 'packqty', 'no_of_packs'],
  unit_quantity: ['unit_qty', 'qty_unit', 'unitqty', 'loose_quantity'],
  ordered_quantity: ['ordered_qty', 'order_quantity', 'qty'],
  unit_return_quantity: ['return_quantity', 'return_qty', 'unit_quantity', 'quantity', 'qty'],
  return_pack_quantity: ['return_packs', 'pack_return_quantity'],
  return_unit_quantity: ['return_units', 'unit_return_quantity'],
  sub_total: ['subtotal', 'line_total', 'item_total', 'amount'],
};

// Waseela column markers (mirrors .NET DetectWaseelaSchema).
const WASEELA_TABLE_MARKERS = new Set([
  'tblitems', 'tbl_items', 'waseela_items', 'itemmaster', 'tblbatch', 'tblbatches',
  'batchmaster', 'tblcompany', 'tblsupplier', 'tblcustomer', 'tblkhata',
  'opening_khata', 'waseela_khata',
]);
const WASEELA_COL_MARKERS = new Set([
  'itemcode', 'itemname', 'medname', 'companyname', 'packsize', 'tppack',
  'tradeprice', 'retailprice', 'batchno', 'expdate', 'rackno', 'partyname',
  'openingbalance', 'khatadetail',
]);

const STAGING_DIR = process.env.KAROBAR_STAGING_DIR || path.join(__dirname, '..', 'storage', 'imports', 'sqlite');
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_TEXT_BYTES = 256 * 1024 * 1024; // .NET MaxTextImportBytes
const MAX_COMMIT_ROWS_PER_TABLE = 1000000;

function ensureStagingDir() {
  fs.mkdirSync(STAGING_DIR, { recursive: true });
}

// ---------- in-memory sessions ----------
const sessions = new Map(); // token -> {token, userId, filePath, kind, originalName, tables, createdAt}
function createSession(userId, filePath, kind, originalName, tables) {
  const token = crypto.randomBytes(16).toString('hex');
  const session = { token, userId, filePath, kind, originalName, tables, createdAt: Date.now() };
  sessions.set(token, session);
  setTimeout(() => destroySession(token), SESSION_TTL_MS).unref();
  return session;
}
function getSession(token) {
  const s = sessions.get(String(token || ''));
  if (!s) return null;
  if (Date.now() - s.createdAt > SESSION_TTL_MS) { destroySession(String(token)); return null; }
  return s;
}
function destroySession(token) {
  const s = sessions.get(String(token || ''));
  if (!s) return;
  sessions.delete(String(token));
  try { if (s.filePath && fs.existsSync(s.filePath)) fs.unlinkSync(s.filePath); } catch (_) {}
}

// ---------- unlock token (same scheme as .NET) ----------
const ephemeralSecret = 'base64:' + crypto.randomBytes(32).toString('base64');
function appSecret() {
  return process.env.APP_KEY && process.env.APP_KEY.trim() ? process.env.APP_KEY.trim() : ephemeralSecret;
}
function generateUnlockToken(userId, dateStr) {
  const date = dateStr || new Date().toISOString().slice(0, 10);
  const sig = crypto.createHmac('sha256', Buffer.from(appSecret(), 'utf8'))
    .update(Buffer.from(`sqlite_import_sw_admin|${userId}|${date}`, 'utf8'))
    .digest('hex');
  return Buffer.from(`${userId}|${date}|${sig}`, 'utf8').toString('base64');
}
function verifyUnlockToken(token, userId) {
  if (!token) return false;
  const today = new Date().toISOString().slice(0, 10);
  const y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const t = String(token).trim();
  for (const d of [today, y]) {
    const expected = generateUnlockToken(userId, d);
    const a = Buffer.from(t); const b = Buffer.from(expected);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

async function isValidAdminPassword(input, userId) {
  if (!input || !String(input).trim()) return false;
  const configuredHash = (process.env.SQLITE_IMPORT_ADMIN_HASH || '').trim();
  if (configuredHash) {
    try { if (bcrypt.compareSync(String(input), configuredHash)) return true; } catch (_) {}
    try { if (bcrypt.compareSync(String(input).trim(), configuredHash)) return true; } catch (_) {}
    return false;
  }
  const [[row]] = await pool.query('SELECT password FROM users WHERE id = ? LIMIT 1', [userId]);
  const hash = row ? String(row.password || '') : '';
  if (!hash) return false;
  try { return bcrypt.compareSync(String(input), hash) || bcrypt.compareSync(String(input).trim(), hash); }
  catch (_) { return false; }
}

// Authorize a request the .NET way: unlock token (header/body/form) OR a
// direct Software Admin password. Returns true when authorized.
async function authorizeImport(req, body) {
  const userId = req.user && req.user.id;
  if (!userId) return false;
  const token = req.headers['x-software-admin-token']
    || req.headers['x-sqlite-import-admin-token']
    || (body && (body.software_admin_token || body.unlock_token))
    || (req.body && (req.body.software_admin_token || req.body.unlock_token));
  if (token && verifyUnlockToken(token, userId)) return true;
  const password = req.headers['x-software-admin-password']
    || (body && (body.software_admin_password || body.password))
    || (req.body && (req.body.software_admin_password || req.body.password));
  if (password && await isValidAdminPassword(password, userId)) return true;
  return false;
}
function lockedResponse(res) {
  return res.status(403).json({
    message: 'Software Admin authorization required. Please unlock with the Software Admin password.',
    software_admin_locked: true,
  });
}

function withTx(fn) {
  return (async () => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const out = await fn(conn);
      await conn.commit();
      return out;
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally { conn.release(); }
  })();
}

// ---------- target (MySQL) schema ----------
let schemaCache = null;
let schemaCacheAt = 0;
async function loadTargetSchema() {
  if (schemaCache && Date.now() - schemaCacheAt < 60000) return schemaCache;
  const [cols] = await pool.query(
    `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name,
            DATA_TYPE AS data_type, IS_NULLABLE AS is_nullable,
            COLUMN_DEFAULT AS column_default, COLUMN_KEY AS column_key,
            EXTRA AS extra
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()`);
  const [fks] = await pool.query(
    `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name,
            REFERENCED_TABLE_NAME AS ref_table, REFERENCED_COLUMN_NAME AS ref_column
       FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`);
  const tables = {};
  for (const c of cols) {
    const t = c.table_name;
    if (!tables[t]) tables[t] = { name: t, columns: {}, order: [] };
    tables[t].columns[c.column_name] = {
      name: c.column_name, type: c.data_type,
      nullable: c.is_nullable === 'YES',
      default: c.column_default, key: c.column_key, extra: c.extra,
    };
    tables[t].order.push(c.column_name);
  }
  for (const f of fks) {
    const t = tables[f.table_name];
    if (t && t.columns[f.column_name]) {
      t.columns[f.column_name].refTable = f.ref_table;
      t.columns[f.column_name].refColumn = f.ref_column;
    }
  }
  schemaCache = tables;
  schemaCacheAt = Date.now();
  return tables;
}

// ---------- source parsing ----------

// Built-in node:sqlite (read-only) — works on Windows, macOS, and Linux with no external CLI.
async function sqliteQuery(filePath, sql) {
  const url = pathToFileURL(filePath);
  url.searchParams.set('mode', 'ro');
  if (!fs.existsSync(filePath + '-wal')) {
    url.searchParams.set('immutable', '1');
  }
  const srcDb = new DatabaseSync(url.href, { readOnly: true });
  try {
    const stmt = srcDb.prepare(sql);
    return stmt.all();
  } finally {
    srcDb.close();
  }
}
function qIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}
function qStr(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

async function inspectSqlite(filePath) {
  // Magic-header check: "SQLite format 3\0".
  const fd = fs.openSync(filePath, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  fs.closeSync(fd);
  if (head.toString('latin1', 0, 15) !== 'SQLite format 3') {
    throw new Error('File is not a valid SQLite database (bad header).');
  }
  const rows = await sqliteQuery(filePath,
    // products_fts% is the internal FTS5 search index (Perf Batch 5),
    // rebuilt on the target — never imported as data.
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'products_fts%' ORDER BY name");
  const tables = [];
  for (const r of rows) {
    const name = r.name;
    const cols = await sqliteQuery(filePath,
      `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(${qStr(name)}) ORDER BY cid`);
    const [{ c }] = await sqliteQuery(filePath, `SELECT COUNT(*) AS c FROM ${qIdent(name)}`);
    tables.push({ name, columns: cols.map((c) => c.name), rowCount: Number(c) || 0 });
  }
  return tables;
}

async function readSqliteRows(filePath, table, limit) {
  const sql = limit
    ? `SELECT * FROM ${qIdent(table)} LIMIT ${Number(limit)}`
    : `SELECT * FROM ${qIdent(table)}`;
  return sqliteQuery(filePath, sql);
}

// ---- SQL dump parsing ----
const CONSTRAINT_WORDS = new Set(['primary', 'key', 'unique', 'constraint', 'index', 'foreign', 'check', 'fulltext', 'spatial']);
function splitTopLevel(s, sep) {
  const parts = [];
  let depth = 0; let quote = null; let esc = false; let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && quote) { cur += ch; esc = true; continue; }
    if (quote) {
      cur += ch;
      if (ch === quote) {
        if (s[i + 1] === quote) { cur += s[i + 1]; i++; } else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === sep && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim() !== '') parts.push(cur);
  return parts;
}
function parseSqlValue(raw) {
  const v = String(raw).trim();
  if (/^null$/i.test(v)) return null;
  if (/^(true|false)$/i.test(v)) return /^true$/i.test(v) ? 1 : 0;
  if (/^'(.*)'$/s.test(v)) {
    return v.slice(1, -1).replace(/\\'/g, "'").replace(/''/g, "'").replace(/\\\\/g, '\\');
  }
  if (/^"(.*)"$/s.test(v)) return v.slice(1, -1).replace(/""/g, '"');
  if (/^x'([0-9a-f]*)'$/i.test(v)) return v;
  const n = Number(v);
  if (!Number.isNaN(n) && v !== '') return n;
  return v;
}
function parseSqlDump(text) {
  const tables = {}; // name -> {name, columns, rows, rowCount}
  // CREATE TABLE ... ( ... ) — capture column names from the definition list.
  const createRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"]?([\w$]+)[`"]?\s*\(([\s\S]*?)\)\s*(?:ENGINE|CHARSET|COLLATE|;|$)/gi;
  let m;
  while ((m = createRe.exec(text)) !== null) {
    const name = m[1];
    if (tables[name]) continue;
    const defs = splitTopLevel(m[2], ',');
    const columns = [];
    for (const d of defs) {
      const t = d.trim().replace(/^[`"]([^`"]+)[`"]/, '$1');
      const first = t.split(/\s+/)[0].toLowerCase();
      if (!first || CONSTRAINT_WORDS.has(first)) continue;
      columns.push(t.split(/\s+/)[0]);
    }
    tables[name] = { name, columns, rows: [], rowCount: 0 };
  }
  // INSERT INTO `t` [(cols)] VALUES (...),(...),...;
  const insertRe = /INSERT\s+(?:IGNORE\s+)?INTO\s+[`"]?([\w$]+)[`"]?\s*(?:\(([^)]*)\))?\s*VALUES\s*/gi;
  while ((m = insertRe.exec(text)) !== null) {
    const name = m[1];
    const colList = m[2] ? m[2].split(',').map((c) => c.trim().replace(/^[`"]|[`"]$/g, '')) : null;
    // Scan the VALUES list: a run of top-level (...) groups terminated by ';'.
    let i = insertRe.lastIndex;
    let depth = 0; let quote = null; let esc = false; let group = null; let groups = [];
    for (; i < text.length; i++) {
      const ch = text[i];
      if (esc) { if (group !== null) group += ch; esc = false; continue; }
      if (ch === '\\' && quote) { if (group !== null) group += ch; esc = true; continue; }
      if (quote) {
        if (group !== null) group += ch;
        if (ch === quote) {
          if (text[i + 1] === quote) { if (group !== null) group += text[i + 1]; i++; }
          else quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; if (group !== null) group += ch; continue; }
      if (ch === '(') {
        depth++;
        if (depth === 1) { group = ''; continue; }
        if (group !== null) group += ch;
        continue;
      }
      if (ch === ')') {
        depth--;
        if (depth === 0 && group !== null) { groups.push(group); group = null; continue; }
        if (group !== null) group += ch;
        continue;
      }
      if (ch === ';' && depth === 0) { i++; break; }
      if (group !== null) group += ch;
    }
    insertRe.lastIndex = i;
    if (!tables[name]) tables[name] = { name, columns: colList || [], rows: [], rowCount: 0 };
    const t = tables[name];
    const cols = colList || t.columns;
    if (!t.columns.length && cols.length) t.columns = cols;
    for (const g of groups) {
      const vals = splitTopLevel(g, ',').map(parseSqlValue);
      const row = {};
      cols.forEach((c, idx) => { row[c] = vals[idx] !== undefined ? vals[idx] : null; });
      t.rows.push(row);
      t.rowCount++;
    }
  }
  return Object.values(tables);
}

// ---- CSV parsing (Waseela exports) ----
function parseCsv(text) {
  const rows = [];
  let row = []; let cur = ''; let inQuotes = false;
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cur += '"'; i++; } else inQuotes = false;
      } else cur += ch;
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === ',') { row.push(cur); cur = ''; continue; }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      continue;
    }
    cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

// ---------- mapping ----------
function resolveTarget(sourceName, targetSchema) {
  const lower = String(sourceName).toLowerCase();
  if (targetSchema[lower]) return { target: lower, matchType: 'exact', confidence: 100 };
  if (TABLE_ALIASES[lower] && targetSchema[TABLE_ALIASES[lower]]) {
    return { target: TABLE_ALIASES[lower], matchType: 'alias', confidence: 80 };
  }
  return { target: '', matchType: 'unmapped', confidence: 0 };
}

function buildColumnMappings(sourceColumns, targetTable) {
  const byLower = {};
  for (const c of sourceColumns) byLower[String(c).toLowerCase()] = c;
  const mappings = [];
  const unmapped = [];
  for (const [targetCol, colDef] of Object.entries(targetTable.columns)) {
    if (targetCol === 'created_at' || targetCol === 'updated_at') continue;
    if (targetCol === 'id' && !byLower['id']) continue;
    let src = null;
    if (byLower[targetCol]) src = byLower[targetCol];
    else {
      const aliases = COLUMN_ALIASES[targetCol] || [];
      for (const a of aliases) {
        if (byLower[a]) { src = byLower[a]; break; }
      }
    }
    mappings.push({
      target_column: targetCol,
      source_column: src || '',
      static_value: null,
      required: !colDef.nullable && colDef.default === null && colDef.extra !== 'auto_increment',
      note: src ? '' : 'no matching source column',
    });
  }
  for (const c of sourceColumns) {
    const lc = String(c).toLowerCase();
    const used = mappings.some((mm) => mm.source_column && String(mm.source_column).toLowerCase() === lc);
    if (!used) unmapped.push(c);
  }
  return { mappings, unmapped };
}


// Fill derivable required fields on imported item rows (Malik, 2026-12-12).
// Legacy/other-POS item tables often lack avg_price, margin, quantity, or
// one side of the pack/unit pair; the commit used to skip every such row
// ("Missing required columns"), so old purchase invoices opened with 0
// rows. Derive what arithmetic allows; never overwrite a supplied value.
function deriveImportedItemFields(targetTable, payload) {
  const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  const has = (k) => num(payload[k]) !== null && !Number.isNaN(num(payload[k]));
  const set = (k, v) => { if (!has(k) && v !== null && v !== undefined && !Number.isNaN(Number(v))) payload[k] = Math.round(Number(v) * 100) / 100; };
  const get = (k) => (has(k) ? num(payload[k]) : null);
  if (targetTable === 'purchase_invoice_items') {
    if (!has('pack_size') && get('pack_quantity') > 0 && get('unit_quantity') !== null) set('pack_size', Math.round(get('unit_quantity') / get('pack_quantity')));
    if (!has('pack_quantity') && get('unit_quantity') !== null && get('pack_size') > 0) set('pack_quantity', get('unit_quantity') / get('pack_size'));
    if (!has('unit_quantity') && get('pack_quantity') !== null && get('pack_size') !== null) set('unit_quantity', get('pack_quantity') * get('pack_size'));
    if (!has('quantity')) set('quantity', (get('unit_quantity') || 0) + (get('unit_bonus') || 0));
    if (!has('pack_purchase_price') && get('unit_purchase_price') !== null && get('pack_size') !== null) set('pack_purchase_price', get('unit_purchase_price') * get('pack_size'));
    if (!has('pack_purchase_price') && get('sub_total') !== null && get('pack_quantity') > 0) set('pack_purchase_price', get('sub_total') / get('pack_quantity'));
    if (!has('unit_purchase_price') && get('pack_purchase_price') !== null && get('pack_size') > 0) set('unit_purchase_price', get('pack_purchase_price') / get('pack_size'));
    if (!has('pack_sale_price') && get('unit_sale_price') !== null && get('pack_size') !== null) set('pack_sale_price', get('unit_sale_price') * get('pack_size'));
    if (!has('pack_sale_price')) set('pack_sale_price', get('pack_purchase_price'));
    if (!has('unit_sale_price') && get('pack_sale_price') !== null && get('pack_size') > 0) set('unit_sale_price', get('pack_sale_price') / get('pack_size'));
    if (!has('unit_sale_price')) set('unit_sale_price', get('unit_purchase_price'));
    if (!has('sub_total') && get('pack_quantity') !== null && get('pack_purchase_price') !== null) set('sub_total', get('pack_quantity') * get('pack_purchase_price'));
    if (!has('sub_total') && get('unit_quantity') !== null && get('unit_purchase_price') !== null) set('sub_total', get('unit_quantity') * get('unit_purchase_price'));
    if (!has('avg_price')) set('avg_price', get('unit_purchase_price'));
    if (!has('margin')) {
      const pp = get('pack_purchase_price'); const sp = get('pack_sale_price');
      set('margin', pp > 0 && sp !== null ? ((sp - pp) / pp) * 100 : 0);
    }
  } else if (targetTable === 'sale_invoice_items') {
    if (!has('quantity') && get('unit_quantity') !== null) set('quantity', get('unit_quantity'));
    if (!has('quantity') && get('pack_quantity') !== null && get('pack_size') !== null) set('quantity', get('pack_quantity') * get('pack_size'));
    if (!has('pack_size')) set('pack_size', 1);
    if (!has('price') && get('sub_total') !== null && get('quantity') > 0) set('price', get('sub_total') / get('quantity'));
    if (!has('sub_total') && get('quantity') !== null && get('price') !== null) set('sub_total', get('quantity') * get('price'));
  } else if (targetTable === 'purchase_order_items') {
    if (!has('pack_size')) set('pack_size', 1);
  } else if (targetTable === 'sale_return_items') {
    if (!has('sub_total') && get('unit_return_quantity') !== null && get('unit_sale_price') !== null) set('sub_total', get('unit_return_quantity') * get('unit_sale_price'));
    if (!has('unit_sale_price') && get('sub_total') !== null && get('unit_return_quantity') > 0) set('unit_sale_price', get('sub_total') / get('unit_return_quantity'));
  } else if (targetTable === 'purchase_return_items') {
    if (!has('sub_total') && get('return_pack_quantity') !== null && get('pack_purchase_price') !== null) set('sub_total', get('return_pack_quantity') * get('pack_purchase_price'));
  }
  return payload;
}

function detectWaseela(tablesAndColumns) {
  let score = 0;
  const matched = [];
  const waseelaMappings = {};
  for (const [table, cols] of Object.entries(tablesAndColumns)) {
    const lt = String(table).toLowerCase();
    if (WASEELA_TABLE_MARKERS.has(lt)) { score += 25; matched.push(`Table:${table}`); }
    if (TABLE_ALIASES[lt]) waseelaMappings[table] = TABLE_ALIASES[lt];
    for (const col of cols) {
      if (WASEELA_COL_MARKERS.has(String(col).toLowerCase())) {
        score += 10; matched.push(`Column:${table}.${col}`);
      }
    }
  }
  return {
    isWaseela: score >= 25,
    profile: score >= 25 ? 'abuzar_waseela' : (tablesAndColumns.sale_invoices ? 'karobar_v2' : 'legacy_pos'),
    confidence: score >= 25 ? Math.min(100, score) : 95,
    matched, mappings: waseelaMappings,
  };
}

async function buildInspection(session) {
  const targetSchema = await loadTargetSchema();
  const tablesAndColumns = {};
  for (const t of session.tables) tablesAndColumns[t.name] = t.columns;
  const detection = detectWaseela(tablesAndColumns);

  const importable = [];
  const skipped = [];
  for (const t of session.tables) {
    if (PROTECTED_TABLES.has(t.name.toLowerCase())) {
      skipped.push({ table: t.name, reason: 'Protected table — users, roles, licenses and auth data are never imported.' });
      continue;
    }
    const resolved = resolveTarget(t.name, targetSchema);
    if (!resolved.target) {
      skipped.push({ table: t.name, reason: 'No matching table in the Karobar schema.' });
      continue;
    }
    const target = targetSchema[resolved.target];
    const { mappings, unmapped } = buildColumnMappings(t.columns, target);
    importable.push({
      source_table: t.name,
      target_table: resolved.target,
      enabled: true,
      match_type: resolved.matchType,
      confidence: resolved.confidence,
      stage: stageFor(resolved.target),
      row_count: t.rowCount,
      source_columns: t.columns,
      column_mappings: mappings,
      unmapped_source_columns: unmapped,
      sample_rows: (t.sampleRows || []).slice(0, 5),
      stats: { total_rows: t.rowCount, mapped_columns: mappings.filter((mm) => mm.source_column).length, total_target_columns: mappings.length },
    });
  }
  importable.sort((a, b) => a.stage - b.stage || a.source_table.localeCompare(b.source_table));
  const availableTargets = Object.keys(targetSchema)
    .filter((t) => !PROTECTED_TABLES.has(t))
    .sort()
    .map((t) => ({ table: t, stage: stageFor(t) }));
  return {
    ok: true,
    message: 'Database analyzed successfully.',
    session_token: session.token,
    token: session.token,
    file_name: session.originalName,
    file_type: session.kind,
    detected_profile: detection.profile,
    is_waseela: detection.isWaseela,
    confidence: detection.confidence,
    matched_signatures: detection.matched,
    importable_tables: importable,
    skipped_tables: skipped,
    available_target_tables: availableTargets,
    protected_tables: [...PROTECTED_TABLES].sort(),
  };
}

// Read ALL rows of a source table (capped) for commit.
async function readAllSourceRows(session, sourceTable) {
  const t = session.tables.find((x) => x.name === sourceTable);
  if (!t) throw new Error(`Source table [${sourceTable}] is not part of this import session.`);
  if (session.kind === 'sqlite') {
    return readSqliteRows(session.filePath, sourceTable, null);
  }
  return t.rows || [];
}
async function readSampleRows(session, sourceTable, limit) {
  if (session.kind === 'sqlite') {
    return readSqliteRows(session.filePath, sourceTable, limit);
  }
  const t = session.tables.find((x) => x.name === sourceTable);
  return (t ? t.rows || [] : []).slice(0, limit);
}

// ---------- routes ----------

// POST /api/settings/sqlite-import/unlock
router.post('/settings/sqlite-import/unlock', requirePerm(PERM), async (req, res, next) => {
  try {
    if (!isAdmin(req.user)) return lockedResponse(res);
    const password = (req.body || {}).password || (req.body || {}).software_admin_password || '';
    if (!await isValidAdminPassword(password, req.user.id)) {
      return res.status(422).json({
        ok: false,
        message: 'Invalid Software Admin password. Access is restricted to Software Administrators.',
        errors: { password: ['Invalid Software Admin password.'] },
      });
    }
    return res.json({
      ok: true,
      unlock_token: generateUnlockToken(req.user.id),
      message: 'Software Admin access unlocked.',
    });
  } catch (e) { next(e); }
});

// POST /api/settings/sqlite-import/upload
router.post('/settings/sqlite-import/upload', requirePerm(PERM), async (req, res, next) => {
  let stagedPath = null; // hoisted so the catch below can clean it up
  try {
    // The global multer middleware already saved the file before this route
    // runs, so every early return below must delete it or it orphans in
    // public/storage/uploads.
    const file = Array.isArray(req.files) && req.files.length
      ? (req.files.find((f) => f.fieldname === 'database_file')
        || req.files.find((f) => f.fieldname === 'file')
        || req.files[0])
      : null;
    const discardUpload = () => { try { if (file && fs.existsSync(file.path)) fs.unlinkSync(file.path); } catch (_) {} };
    if (!await authorizeImport(req, req.body)) { discardUpload(); return lockedResponse(res); }
    if (!file) {
      return validationError(res, { database_file: ['Please select a valid database or CSV file to upload.'] });
    }
    const originalName = path.basename(file.originalname || 'upload.sqlite');
    let ext = path.extname(originalName).toLowerCase();
    stagedPath = file.path;
    let kind = null;
    let gzipped = false;
    if (ext === '.gz') {
      gzipped = true;
      ext = path.extname(originalName.slice(0, -3)).toLowerCase();
    }
    if (['.sqlite', '.sqlite3', '.db', '.db3'].includes(ext)) kind = 'sqlite';
    else if (ext === '.sql') kind = 'sql';
    else if (ext === '.csv') kind = 'csv';
    else {
      try { fs.unlinkSync(file.path); } catch (_) {}
      return res.status(422).json({ message: `Unsupported file type "${ext}". Select a .sqlite, .db, .sql, .sql.gz, or .csv file.` });
    }
    ensureStagingDir();
    // Move the multer upload into the staging dir under a session-owned name.
    const stagedName = `raw-${crypto.randomBytes(8).toString('hex')}${ext === '.sql' && gzipped ? '.sql' : ext}`;
    const dest = path.join(STAGING_DIR, stagedName);
    try { fs.renameSync(file.path, dest); } catch (_) { fs.copyFileSync(file.path, dest); fs.unlinkSync(file.path); }
    stagedPath = dest;
    if (gzipped) {
      const raw = fs.readFileSync(stagedPath);
      let out;
      try { out = zlib.gunzipSync(raw, { maxOutputLength: MAX_TEXT_BYTES }); }
      catch (e) { fs.unlinkSync(stagedPath); return res.status(422).json({ message: 'Could not decompress .gz file: ' + e.message }); }
      fs.writeFileSync(stagedPath, out);
    }

    let tables;
    if (kind === 'sqlite') {
      try {
        tables = await inspectSqlite(stagedPath);
        // Attach a few sample rows per table for the inspection response.
        for (const t of tables) {
          try { t.sampleRows = await readSqliteRows(stagedPath, t.name, 5); } catch (_) { t.sampleRows = []; }
        }
      } catch (e) {
        try { fs.unlinkSync(stagedPath); } catch (_) {}
        const msg = String(e?.message || '');
        const cleanMsg = msg.includes('bad header')
          ? 'File is not a valid SQLite database (bad header).'
          : 'Invalid or corrupt SQLite database file.';
        return res.status(422).json({ message: cleanMsg });
      }
    } else if (kind === 'sql') {
      const text = fs.readFileSync(stagedPath, 'utf8');
      if (Buffer.byteLength(text) > MAX_TEXT_BYTES) {
        fs.unlinkSync(stagedPath);
        return res.status(422).json({ message: 'SQL dump is larger than the 256 MB in-memory limit.' });
      }
      const parsed = parseSqlDump(text);
      tables = parsed.map((t) => ({ ...t, sampleRows: t.rows.slice(0, 5) }));
    } else {
      const text = fs.readFileSync(stagedPath, 'utf8');
      if (Buffer.byteLength(text) > MAX_TEXT_BYTES) {
        fs.unlinkSync(stagedPath);
        return res.status(422).json({ message: 'CSV file is larger than the 256 MB in-memory limit.' });
      }
      const rows = parseCsv(text);
      if (!rows.length) { fs.unlinkSync(stagedPath); return res.status(422).json({ message: 'CSV file is empty.' }); }
      const headers = rows[0].map((h) => String(h || '').trim()).filter(Boolean);
      if (!headers.length) { fs.unlinkSync(stagedPath); return res.status(422).json({ message: 'CSV file has no header row.' }); }
      const dataRows = rows.slice(1).filter((r) => r.some((c) => String(c).trim() !== ''));
      const baseName = path.basename(originalName, path.extname(originalName)).replace(/[^a-zA-Z0-9_]/g, '_') || 'csv_import';
      const objects = dataRows.map((r) => {
        const o = {};
        headers.forEach((h, i) => { o[h] = r[i] !== undefined ? r[i] : null; });
        return o;
      });
      tables = [{ name: baseName, columns: headers, rows: objects, rowCount: objects.length, sampleRows: objects.slice(0, 5) }];
    }
    if (!tables.length) {
      fs.unlinkSync(stagedPath);
      return res.status(422).json({ message: 'No tables found in the uploaded file.' });
    }
    const session = createSession(req.user.id, stagedPath, kind, originalName, tables);
    const inspection = await buildInspection(session);
    return res.json(inspection);
  } catch (e) {
    try { if (typeof stagedPath === 'string' && stagedPath && fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath); } catch (_) {}
    next(e);
  }
});

// POST /api/settings/sqlite-import/preview-table
router.post('/settings/sqlite-import/preview-table', requirePerm(PERM), async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!await authorizeImport(req, body)) return lockedResponse(res);
    const token = (body.token || body.session_token || '').trim();
    const sourceTable = (body.source_table || '').trim();
    const targetTable = (body.target_table || '').trim();
    if (!token || !sourceTable || !targetTable) {
      return res.status(422).json({ message: 'Session token, source_table, and target_table are required.' });
    }
    if (PROTECTED_TABLES.has(sourceTable.toLowerCase()) || PROTECTED_TABLES.has(targetTable.toLowerCase())) {
      return res.status(403).json({ message: `Table [${targetTable}] is protected and cannot be previewed or imported.` });
    }
    const session = getSession(token);
    if (!session) return res.status(422).json({ message: 'Import session not found or expired. Please upload the file again.' });
    if (session.userId !== req.user.id) return res.status(403).json({ message: 'This import session belongs to another user.' });
    const targetSchema = await loadTargetSchema();
    const target = targetSchema[targetTable.toLowerCase()];
    if (!target) return res.status(422).json({ message: `Target table [${targetTable}] is not an importable table.` });
    const src = session.tables.find((t) => t.name === sourceTable);
    if (!src) return res.status(422).json({ message: `Source table [${sourceTable}] was not found in the uploaded file.` });

    // Custom column mapping from the caller: {target_col: source_col} plus
    // optional defaults {target_col: value}. "__skip__" (or "") skips a column.
    const customColumns = body.column_map || body.custom_columns || {};
    const customDefaults = body.custom_defaults || body.defaults || {};
    const { mappings, unmapped } = buildColumnMappings(src.columns, target);
    for (const mm of mappings) {
      if (customColumns && customColumns[mm.target_column] !== undefined) {
        const v = String(customColumns[mm.target_column] || '').trim();
        mm.source_column = (v === '__skip__' || v === '') ? '' : v;
      }
      if (customDefaults && customDefaults[mm.target_column] !== undefined && customDefaults[mm.target_column] !== null) {
        mm.static_value = String(customDefaults[mm.target_column]);
      }
    }
    const sampleRows = await readSampleRows(session, sourceTable, 10);
    return res.json({
      source_table: sourceTable,
      target_table: targetTable,
      columns: src.columns,
      column_mappings: mappings,
      unmapped_source_columns: unmapped,
      sample_rows: serialize(sampleRows),
      stats: { total_rows: src.rowCount, sample_count: sampleRows.length },
    });
  } catch (e) { next(e); }
});

// GET /api/settings/sqlite-import/progress/:token
router.get('/settings/sqlite-import/progress/:token', requirePerm(PERM), async (req, res, next) => {
  try {
    if (!await authorizeImport(req, req.query)) return lockedResponse(res);
    const session = getSession(req.params.token);
    if (!session) return res.json({ status: 'done' });
    if (session.userId !== req.user.id) return res.status(403).json({ message: 'This import session belongs to another user.' });
    return res.json(session.progress || { status: 'idle' });
  } catch (e) { next(e); }
});

// POST /api/settings/sqlite-import/commit
router.post('/settings/sqlite-import/commit', requirePerm(PERM), async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!await authorizeImport(req, body)) return lockedResponse(res);
    const token = (body.token || body.session_token || '').trim();
    if (!token) return res.status(422).json({ message: 'Valid import session token is required.' });
    const session = getSession(token);
    if (!session) return res.status(422).json({ message: 'Import session not found or expired. Please upload the file again.' });
    if (session.userId !== req.user.id) return res.status(403).json({ message: 'This import session belongs to another user.' });

    const options = body.options || {};
    const mode = String(options.mode || body.mode || 'merge').trim().toLowerCase();
    if (mode === 'replace') {
      // Deliberate: this backend never truncates. Mirror the .NET gate by
      // refusing instead of silently merging.
      return res.status(422).json({
        message: 'Replace mode is not supported in the Node backend. Use merge mode — existing data is never truncated.',
        errors: { mode: ['Replace mode is not supported.'] },
      });
    }
    const conflictPolicy = String(options.conflict_policy || body.conflict_policy || 'upsert').trim().toLowerCase() === 'skip' ? 'skip' : 'upsert';
    const tableOverrides = options.tables || body.tables || {};

    const targetSchema = await loadTargetSchema();
    // Resolve the enabled tables and order by FK dependencies (parents before children).
    const jobs = [];
    for (const src of session.tables) {
      const ov = tableOverrides[src.name] || tableOverrides[src.name.toLowerCase()] || {};
      const resolved = resolveTarget(src.name, targetSchema);
      const targetName = (ov.target_table || resolved.target || '').toLowerCase();
      const enabled = ov.enabled !== undefined
        ? Boolean(ov.enabled && targetName)
        : Boolean(resolved.target);
      if (!enabled || !targetName) continue;
      if (PROTECTED_TABLES.has(src.name.toLowerCase()) || PROTECTED_TABLES.has(targetName)) continue;
      if (!targetSchema[targetName]) continue;
      jobs.push({
        source: src.name,
        target: targetName,
        columnMap: ov.column_map || ov.columns || {},
        defaults: ov.defaults || ov.custom_defaults || {},
      });
    }
    const orderedJobs = sortJobsByFkDeps(jobs, targetSchema);
    if (!orderedJobs.length) {
      return res.status(422).json({ message: 'No tables are enabled for import.' });
    }

    const totalRowsEstimate = orderedJobs.reduce((acc, j) => {
      const src = session.tables.find((t) => t.name === j.source);
      return acc + Math.min(Number(src?.rowCount) || 0, MAX_COMMIT_ROWS_PER_TABLE);
    }, 0);
    session.progress = {
      status: 'running',
      total_tables: orderedJobs.length,
      completed_tables: 0,
      current_table: orderedJobs[0].target,
      current_table_rows: 0,
      current_table_processed: 0,
      total_rows: totalRowsEstimate,
      processed_rows: 0,
      inserted: 0,
      updated: 0,
      skipped: 0,
      started_at: Date.now(),
    };

    const AUTO_CREATE_MASTERS = new Set(['categories', 'brands', 'suppliers', 'formulations']);
    const idMaps = new Map(); // targetTable -> Map<string(oldId), newId>
    const getTableIdMap = (tbl) => {
      let m = idMaps.get(tbl);
      if (!m) { m = new Map(); idMaps.set(tbl, m); }
      return m;
    };
    const validProtectedIds = new Map(); // protectedTable -> Set<string(id)>
    const getValidProtectedIds = async (tbl) => {
      if (validProtectedIds.has(tbl)) return validProtectedIds.get(tbl);
      const set = new Set();
      try {
        const [idRows] = await pool.query(`SELECT id FROM ${tbl}`);
        for (const r of idRows) set.add(String(r.id));
      } catch (_) {}
      validProtectedIds.set(tbl, set);
      return set;
    };

    const results = [];
    let totalInserted = 0, totalUpdated = 0, totalSkipped = 0, totalProcessed = 0;

    for (const job of orderedJobs) {
      const target = targetSchema[job.target];
      const src = session.tables.find((t) => t.name === job.source);
      const { mappings } = buildColumnMappings(src.columns, target);
      // Apply caller overrides.
      for (const mm of mappings) {
        if (job.columnMap && job.columnMap[mm.target_column] !== undefined) {
          const v = String(job.columnMap[mm.target_column] || '').trim();
          mm.source_column = (v === '__skip__' || v === '') ? '' : v;
        }
        if (job.defaults && job.defaults[mm.target_column] !== undefined && job.defaults[mm.target_column] !== null) {
          mm.static_value = String(job.defaults[mm.target_column]);
        }
      }
      const active = mappings.filter((mm) => mm.source_column || mm.static_value !== null);
      session.progress.current_table = job.target;
      session.progress.current_table_rows = Math.min(Number(src?.rowCount) || 0, MAX_COMMIT_ROWS_PER_TABLE);
      session.progress.current_table_processed = 0;
      await new Promise((r) => setImmediate(r));
      const allRows = await readAllSourceRows(session, job.source);
      const truncated = allRows.length > MAX_COMMIT_ROWS_PER_TABLE;
      const rows = truncated ? allRows.slice(0, MAX_COMMIT_ROWS_PER_TABLE) : allRows;

      session.progress.current_table = job.target;
      session.progress.current_table_rows = rows.length;
      session.progress.current_table_processed = 0;

      const result = { source_table: job.source, target_table: job.target, inserted: 0, updated: 0, skipped: 0, errors: [] };
      if (truncated) result.errors.push(`Row cap reached: only the first ${MAX_COMMIT_ROWS_PER_TABLE} rows were imported.`);

      const hasIdCol = Boolean(target.columns.id);
      const idAutoInc = hasIdCol && target.columns.id.extra === 'auto_increment';
      const tableIdMap = getTableIdMap(job.target);
      const existingIds = new Set();
      if (hasIdCol) {
        try {
          const [idRows] = await pool.query(`SELECT id FROM ${job.target}`);
          for (const r of idRows) existingIds.add(String(r.id));
        } catch (_) {}
      }

      // Unique-key matching is case/space-insensitive for text: the
      // seed "Walk-In Customer" and an imported "Walk-in Customer"
      // are the SAME counter customer — re-import must merge, never
      // duplicate (full-test D3). Numbers keep exact string form.
      const uniqueKeyOf = (cols, payload) => JSON.stringify(cols.map((c) => {
        const v = payload[c];
        return typeof v === 'string' ? v.trim().toLowerCase() : String(v);
      }));
      // Preload unique-key -> id maps so insert-vs-update and FK idMap
      // translation work accurately even when a row matches a natural key.
      const uniqueIndexes = [];
      try {
        const [idxRows] = await pool.query(
          `SELECT INDEX_NAME AS name, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
             FROM INFORMATION_SCHEMA.STATISTICS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND NON_UNIQUE = 0 AND INDEX_NAME <> 'PRIMARY'
            GROUP BY INDEX_NAME`,
          [job.target]);
        for (const r of idxRows) {
          const cols = String(r.cols || '').split(',').filter(Boolean);
          if (!cols.length) continue;
          const selectCols = hasIdCol ? `id, ${cols.join(', ')}` : cols.join(', ');
          const [vals] = await pool.query(
            `SELECT ${selectCols} FROM ${job.target} WHERE ${cols.map((c) => `${c} IS NOT NULL`).join(' AND ')}`);
          const map = new Map();
          for (const v of vals) {
            map.set(uniqueKeyOf(cols, v), hasIdCol ? v.id : true);
          }
          uniqueIndexes.push({ cols, map });
        }
      } catch (_) { /* no unique keys: fall back to PK / affectedRows */ }

      const findExistingIdByUnique = (payload) => {
        for (const { cols, map } of uniqueIndexes) {
          if (cols.some((c) => payload[c] === undefined || payload[c] === null)) continue;
          const k = uniqueKeyOf(cols, payload);
          if (map.has(k)) return map.get(k);
        }
        return null;
      };
      const rememberRow = (payload, assignedId) => {
        for (const { cols, map } of uniqueIndexes) {
          if (cols.some((c) => payload[c] === undefined || payload[c] === null)) continue;
          map.set(uniqueKeyOf(cols, payload), hasIdCol ? assignedId : true);
        }
      };
      const nameCache = new Map(); // `${refTable}:${lowerName}` -> id
      const resolveNameToId = async (conn, refTable, refCol, name) => {
        const key = `${refTable}:${String(name).toLowerCase()}`;
        if (nameCache.has(key)) return nameCache.get(key);
        const [[ex]] = await conn.query(`SELECT id FROM ${refTable} WHERE LOWER(name) = LOWER(?) LIMIT 1`, [name]);
        if (ex) { nameCache.set(key, ex.id); return ex.id; }
        if (AUTO_CREATE_MASTERS.has(refTable)) {
          const cols = targetSchema[refTable].columns;
          const insert = { name };
          if (cols.normalized_name) insert.normalized_name = String(name).toLowerCase().trim();
          const [ins] = await conn.query(`INSERT INTO ${refTable} (${Object.keys(insert).join(', ')}) VALUES (${Object.keys(insert).map(() => '?').join(', ')})`, Object.values(insert));
          nameCache.set(key, ins.insertId);
          return ins.insertId;
        }
        nameCache.set(key, null);
        return null;
      };

      await withTx(async (conn) => {
        let rowIdx = 0;
        const bumpProgress = () => {
          rowIdx++;
          totalProcessed++;
          if (rowIdx % 200 === 0 || rowIdx === rows.length) {
            session.progress.current_table_processed = rowIdx;
            session.progress.processed_rows = totalProcessed;
            session.progress.inserted = totalInserted + result.inserted;
            session.progress.updated = totalUpdated + result.updated;
            session.progress.skipped = totalSkipped + result.skipped;
          }
        };
        for (const raw of rows) {
          const payload = {};
          let bad = null;
          for (const mm of active) {
            let val = mm.static_value !== null && mm.static_value !== undefined
              ? mm.static_value
              : (mm.source_column ? raw[mm.source_column] : null);
            if (val === undefined) val = null;
            if (val === '') val = null;
            const colDef = target.columns[mm.target_column];
            // *_id fed a name: resolve it in the referenced table.
            if (val !== null && /_id$/.test(mm.target_column) && colDef.refTable
              && typeof val === 'string' && !/^\d+$/.test(val.trim())) {
              const id = await resolveNameToId(conn, colDef.refTable, colDef.refColumn, val.trim());
              if (id === null) { bad = `Could not resolve ${mm.target_column} name "${val}" in ${colDef.refTable}.`; break; }
              val = id;
            }
            if (val !== null && colDef.type && /int|decimal|numeric|float|double/.test(colDef.type)) {
              const n = Number(val);
              if (Number.isNaN(n)) { bad = `Column ${mm.target_column} must be numeric (got "${val}").`; break; }
              val = n;
            }
            if (val !== null && colDef.type === 'tinyint' && typeof val === 'string') {
              const lv = val.toLowerCase();
              if (['yes', 'true', '1', 'y', 'on'].includes(lv)) val = 1;
              else if (['no', 'false', '0', 'n', 'off'].includes(lv)) val = 0;
            }
            payload[mm.target_column] = val;
          }
          if (bad) { result.skipped++; if (result.errors.length < 5) result.errors.push(bad); bumpProgress(); continue; }

          const oldId = (hasIdCol && payload.id !== undefined && payload.id !== null)
            ? payload.id
            : (hasIdCol && raw.id !== undefined && raw.id !== null && raw.id !== '' ? raw.id : null);
          if (hasIdCol && payload.id === undefined && oldId !== null) {
            payload.id = Number.isInteger(Number(oldId)) ? Number(oldId) : oldId;
          }

          // Translate foreign-key columns using idMaps built from parent tables.
          for (const [colName, colDef] of Object.entries(target.columns)) {
            if (!colDef.refTable || payload[colName] === undefined || payload[colName] === null) continue;
            const refTable = colDef.refTable.toLowerCase();
            const refMap = idMaps.get(refTable);
            if (refMap && refMap.has(String(payload[colName]))) {
              payload[colName] = refMap.get(String(payload[colName]));
            } else if (PROTECTED_TABLES.has(refTable)) {
              const validSet = await getValidProtectedIds(refTable);
              if (!validSet.has(String(payload[colName]))) {
                payload[colName] = colDef.nullable ? null : (refTable === 'users' ? req.user.id : payload[colName]);
              }
            } else if (colDef.nullable) {
              // If an optional FK points to a parent row that doesn't exist in MySQL
              // (orphan FK in legacy SQLite), null it out instead of failing the row.
              const validSet = await getValidProtectedIds(refTable);
              if (!validSet.has(String(payload[colName]))) {
                payload[colName] = null;
              }
            }
          }

          // Derive missing-but-computable item fields, and give legacy
          // products the masters/codes the current schema requires, so
          // rows are not silently skipped (Malik, 2026-12-12).
          // Malik: PD2010 COUNTER is the walk-in customer. Rename on
          // import (same id, invoices/ledger/credits untouched); if a
          // Walk-in Customer already exists, unique-name binding above
          // maps this row onto it instead of duplicating.
          if (job.target === 'customers' && typeof payload.name === 'string'
            && payload.name.trim().toUpperCase() === 'COUNTER') {
            payload.name = 'Walk-in Customer';
          }
          deriveImportedItemFields(job.target, payload);
          if (job.target === 'products') {
            if (payload.product_code === undefined || payload.product_code === null || payload.product_code === '') {
              payload.product_code = `IMP-${oldId !== null ? oldId : String(payload.name || 'ITEM').replace(/[^A-Za-z0-9]+/g, '-').slice(0, 40)}`;
            }
            if (payload.barcode === undefined || payload.barcode === null || payload.barcode === '') {
              payload.barcode = String(payload.product_code);
            }
            if (payload.category_id === undefined || payload.category_id === null) {
              payload.category_id = await resolveNameToId(conn, 'categories', 'id', 'Imported');
            }
            if (payload.brand_id === undefined || payload.brand_id === null) {
              payload.brand_id = await resolveNameToId(conn, 'brands', 'id', 'Imported');
            }
            if (payload.pack_size === undefined || payload.pack_size === null) payload.pack_size = 1;
          }

          // Required target columns with no value and no default -> skip row.
          const missingRequired = Object.entries(target.columns)
            .filter(([, cd]) => !cd.nullable && cd.default === null && cd.extra !== 'auto_increment'
              && cd.name !== 'id' && (payload[cd.name] === undefined || payload[cd.name] === null))
            .map(([n]) => n);
          if (missingRequired.length) {
            result.skipped++;
            if (result.errors.length < 5) result.errors.push(`Missing required columns: ${missingRequired.join(', ')}.`);
            bumpProgress();
            continue;
          }

          // Prevent PK id collisions when merging into a non-empty DB:
          // - If a natural/unique key matches an existing row, bind to that row's id.
          // - Else if payload.id is already occupied by a different row, drop id so
          //   MySQL auto-increments a fresh id and idMap translates child FKs.
          const matchedUniqueId = findExistingIdByUnique(payload);
          if (hasIdCol && idAutoInc && payload.id !== undefined && payload.id !== null) {
            if (matchedUniqueId !== null && matchedUniqueId !== true) {
              if (conflictPolicy === 'skip') {
                result.skipped++;
                if (oldId !== null) tableIdMap.set(String(oldId), matchedUniqueId);
                bumpProgress();
                continue;
              }
              payload.id = matchedUniqueId;
            } else if (existingIds.has(String(payload.id))) {
              delete payload.id;
            }
          }

          const cols = Object.keys(payload);
          if (!cols.length) { result.skipped++; bumpProgress(); continue; }
          const quotedCols = cols.map((c) => `\`${c}\``).join(', ');
          try {
            let res;
            if (conflictPolicy === 'skip') {
              [res] = await conn.query(
                `INSERT IGNORE INTO \`${job.target}\` (${quotedCols}) VALUES (${cols.map(() => '?').join(', ')})`,
                cols.map((c) => payload[c]));
              if (res.affectedRows === 1) {
                result.inserted++;
                const newId =
                res.insertId ||
                payload.id ||
                (matchedUniqueId !== null && matchedUniqueId !== true ? matchedUniqueId : null);
                if (oldId !== null && newId) tableIdMap.set(String(oldId), newId);
                if (newId) { existingIds.add(String(newId)); rememberRow(payload, newId); }
              } else {
                result.skipped++;
                if (oldId !== null) {
                  const exId = (matchedUniqueId !== null && matchedUniqueId !== true)
                    ? matchedUniqueId
                    : (payload.id !== undefined && existingIds.has(String(payload.id)) ? payload.id : null);
                  if (exId !== null) tableIdMap.set(String(oldId), exId);
                }
              }
            } else if (payload.id === undefined || payload.id === null) {
              // No PK to conflict on (source id collided and was dropped, or
              // the source had none): a plain INSERT is the correct upsert.
              // ON DUPLICATE KEY UPDATE here has no unique key to target on
              // tables like purchase_invoices/purchase_invoice_items and the
              // SQLite shim throws, which silently skipped those rows.
              [res] = await conn.query(
                `INSERT INTO \`${job.target}\` (${quotedCols}) VALUES (${cols.map(() => '?').join(', ')})`,
                cols.map((c) => payload[c]));
              result.inserted++;
              const newId = res.insertId || null;
              if (oldId !== null && newId) tableIdMap.set(String(oldId), newId);
              if (newId) { existingIds.add(String(newId)); rememberRow(payload, newId); }
            } else {
              const updateCols = cols.filter((c) => c !== 'id').map((c) => `\`${c}\` = VALUES(\`${c}\`)`);
              if (hasIdCol && idAutoInc) updateCols.unshift('`id` = LAST_INSERT_ID(`id`)');
              const updates = updateCols.join(', ');
              const existed = matchedUniqueId !== null || (hasIdCol && payload.id !== undefined && existingIds.has(String(payload.id)));
              [res] = await conn.query(
                `INSERT INTO \`${job.target}\` (${quotedCols}) VALUES (${cols.map(() => '?').join(', ')})` +
                (updates ? ` ON DUPLICATE KEY UPDATE ${updates}` : ''),
                cols.map((c) => payload[c]));
              const newId =
                res.insertId ||
                payload.id ||
                (matchedUniqueId !== null && matchedUniqueId !== true ? matchedUniqueId : null);
              if (oldId !== null && newId) tableIdMap.set(String(oldId), newId);
              if (existed) {
                result.updated++;
              } else {
                result.inserted++;
                if (newId) { existingIds.add(String(newId)); rememberRow(payload, newId); }
              }
            }
          } catch (e) {
            result.skipped++;
            if (result.errors.length < 5) result.errors.push(e.message);
          }
          bumpProgress();
          // SQLite driver is synchronous: without yielding, the event
          // loop is blocked for the whole table and progress polls
          // cannot be served (bar frozen at 0% until done).
          if (rowIdx % 200 === 0) await new Promise((r) => setImmediate(r));
        }
      });
      totalInserted += result.inserted;
      totalUpdated += result.updated;
      totalSkipped += result.skipped;
      session.progress.completed_tables++;
      session.progress.inserted = totalInserted;
      session.progress.updated = totalUpdated;
      session.progress.skipped = totalSkipped;
      results.push(result);
    }

    session.progress.status = 'done';
    destroySession(token);
    schemaCache = null;
    if (totalSkipped > 0 && totalInserted === 0 && totalUpdated === 0) {
      return res.status(422).json({
        ok: false,
        message: `SQLite import failed: 0 rows imported, ${totalSkipped} row(s) skipped.`,
        mode: 'merge',
        conflict_policy: conflictPolicy,
        tables: results,
        totals: { inserted: totalInserted, updated: totalUpdated, skipped: totalSkipped },
        stats: {
          total_inserted: totalInserted,
          total_updated: totalUpdated,
          total_skipped: totalSkipped,
          tables: results,
        },
      });
    }
    return res.json({
      ok: true,
      partial: totalSkipped > 0,
      message: totalSkipped > 0
        ? `SQLite import completed with ${totalSkipped} skipped row(s) (${totalInserted} inserted, ${totalUpdated} updated).`
        : 'SQLite import completed successfully.',
      mode: 'merge',
      conflict_policy: conflictPolicy,
      tables: results,
      totals: { inserted: totalInserted, updated: totalUpdated, skipped: totalSkipped },
      stats: {
        total_inserted: totalInserted,
        total_updated: totalUpdated,
        total_skipped: totalSkipped,
        tables: results,
      },
    });
  } catch (e) { next(e); }
});

// DELETE /api/settings/sqlite-import/:token
router.delete('/settings/sqlite-import/:token', requirePerm(PERM), async (req, res, next) => {
  try {
    if (!await authorizeImport(req, req.body)) return lockedResponse(res);
    destroySession(req.params.token);
    return res.json({ message: 'Import session cancelled and temporary files removed.' });
  } catch (e) { next(e); }
});

module.exports = router;

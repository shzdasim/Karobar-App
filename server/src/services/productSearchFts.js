// Perf Batch 5 (Lane 3): FTS5 candidate narrowing for product search.
//
// The products index search ORs prefix LIKEs across name/code/brand/
// supplier/barcode/rack plus a %substring% formulation LIKE, which no
// single index can serve — SQLite scans products (measured 3.0-6.4ms
// p50 warm at 5,000 products, growing linearly). The counter search
// (name prefix) scans the name index in order until LIMIT matches,
// which is fine for common prefixes but walks the whole index for a
// no-match query.
//
// Design rule: FTS NEVER decides the result set. It only narrows
// candidates (`p.id IN (SELECT rowid FROM products_fts WHERE ... MATCH
// ?)`); the exact original LIKE predicate, ORDER BY and LIMIT stay in
// the query. The trigram phrase match is a substring match, and every
// LIKE leg (`col LIKE 'q%'` or `col LIKE '%q%'`) implies the column
// contains q as a substring, so the FTS candidate set is a superset of
// the LIKE result set and the final rows are identical by
// construction — same ordering, same limits, same availability fields
// (quantity semantics untouched; nothing here reads or filters stock).
//
// Safety / fallback:
// - SQLite only. MySQL keeps the plain LIKE path (twin handling).
// - Kill switch: KAROBAR_DISABLE_PRODUCT_FTS=1 (checked per call).
// - Ineligible queries keep the LIKE path: shorter than 3 chars
//   (trigram minimum), LIKE wildcards %/_ (their wildcard meaning
//   would break the superset argument), or characters outside
//   letters/numbers/space/.'-/ (Urdu and other scripts are letters
//   and stay eligible; anything exotic falls back, never errors).
// - Any FTS error at query time (table missing after a restore swap,
//   FTS5 unavailable in the SQLite build, ...) retries the plain LIKE
//   query and resets the ensure state so the next search re-creates
//   the index on the current DB file.
// - The index is created at runtime (ensureProductFts, warmed at
//   server start, lazily on first eligible search), NOT by migration:
//   a SQLite build without FTS5 must degrade to LIKE, never fail
//   migrate/startup. Triggers keep it in sync; quantity-only updates
//   (every sale/purchase stock move) do not fire the product trigger
//   (UPDATE OF lists only the indexed text/FK columns).
// - Stale rows are harmless (candidate superset + JOIN + LIKE filter;
//   AUTOINCREMENT ids are never reused). Missing rows would lose
//   results, so ensure backfills any product without an FTS row and
//   prunes extras once per process. FK cascade deletes (brand/
//   category) do not fire product triggers in SQLite — those FTS rows
//   go stale-but-harmless and are pruned at next ensure.
'use strict';

const FTS_TABLE = 'products_fts';

function isSqliteDriver() {
  return (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
}

function ftsDisabled() {
  return process.env.KAROBAR_DISABLE_PRODUCT_FTS === '1';
}

// Eligible = the superset argument holds and trigram can answer it.
const ELIGIBLE_RE = /^[\p{L}\p{N} .'\-]+$/u;
function ftsEligible(q) {
  if (!isSqliteDriver() || ftsDisabled()) return false;
  const s = String(q || '').trim();
  if (s.length < 3) return false;
  return ELIGIBLE_RE.test(s);
}

// FTS5 phrase for q; column-scoped when `column` is given (counter
// search matches name only, so candidates come from the name column).
function ftsPhrase(q, column) {
  const phrase = '"' + String(q).trim().replace(/"/g, '""') + '"';
  return column ? `${column} : ${phrase}` : phrase;
}

const CANDIDATE_SQL =
  `p.id IN (SELECT rowid FROM ${FTS_TABLE} WHERE ${FTS_TABLE} MATCH ?)`;

const DDL = [
  `CREATE VIRTUAL TABLE IF NOT EXISTS ${FTS_TABLE} USING fts5(
     name, formulation, product_code, barcode, rack, brand, category, supplier,
     tokenize = 'trigram')`,
  `CREATE TRIGGER IF NOT EXISTS trg_products_fts_insert
   AFTER INSERT ON products BEGIN
     INSERT INTO ${FTS_TABLE}(rowid, name, formulation, product_code, barcode, rack, brand, category, supplier)
     VALUES (NEW.id, NEW.name, COALESCE(NEW.formulation, ''), NEW.product_code, NEW.barcode,
             COALESCE(NEW.rack, ''),
             COALESCE((SELECT name FROM brands WHERE id = NEW.brand_id), ''),
             COALESCE((SELECT name FROM categories WHERE id = NEW.category_id), ''),
             COALESCE((SELECT name FROM suppliers WHERE id = NEW.supplier_id), ''));
   END`,
  // UPDATE OF: stock/price-only updates (quantity, avg_price — every
  // sale and purchase) must not pay FTS maintenance.
  `CREATE TRIGGER IF NOT EXISTS trg_products_fts_update
   AFTER UPDATE OF name, formulation, product_code, barcode, rack, brand_id, category_id, supplier_id
   ON products BEGIN
     UPDATE ${FTS_TABLE} SET
       name = NEW.name, formulation = COALESCE(NEW.formulation, ''),
       product_code = NEW.product_code, barcode = NEW.barcode,
       rack = COALESCE(NEW.rack, ''),
       brand = COALESCE((SELECT name FROM brands WHERE id = NEW.brand_id), ''),
       category = COALESCE((SELECT name FROM categories WHERE id = NEW.category_id), ''),
       supplier = COALESCE((SELECT name FROM suppliers WHERE id = NEW.supplier_id), '')
     WHERE rowid = NEW.id;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_products_fts_delete
   AFTER DELETE ON products BEGIN
     DELETE FROM ${FTS_TABLE} WHERE rowid = OLD.id;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_brands_fts_update
   AFTER UPDATE OF name ON brands BEGIN
     UPDATE ${FTS_TABLE} SET brand = NEW.name
     WHERE rowid IN (SELECT id FROM products WHERE brand_id = NEW.id);
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_categories_fts_update
   AFTER UPDATE OF name ON categories BEGIN
     UPDATE ${FTS_TABLE} SET category = NEW.name
     WHERE rowid IN (SELECT id FROM products WHERE category_id = NEW.id);
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_suppliers_fts_update
   AFTER UPDATE OF name ON suppliers BEGIN
     UPDATE ${FTS_TABLE} SET supplier = NEW.name
     WHERE rowid IN (SELECT id FROM products WHERE supplier_id = NEW.id);
   END`,
];

const BACKFILL_SQL = `
  INSERT INTO ${FTS_TABLE}(rowid, name, formulation, product_code, barcode, rack, brand, category, supplier)
  SELECT p.id, p.name, COALESCE(p.formulation, ''), p.product_code, p.barcode,
         COALESCE(p.rack, ''), COALESCE(br.name, ''), COALESCE(c.name, ''), COALESCE(s.name, '')
  FROM products p
  LEFT JOIN brands br ON br.id = p.brand_id
  LEFT JOIN categories c ON c.id = p.category_id
  LEFT JOIN suppliers s ON s.id = p.supplier_id
  WHERE p.id NOT IN (SELECT rowid FROM ${FTS_TABLE})`;

const PRUNE_SQL =
  `DELETE FROM ${FTS_TABLE} WHERE rowid NOT IN (SELECT id FROM products)`;

let ftsReady = false;
let ftsFailed = false;
let ensurePromise = null;
const stats = { ensures: 0, fallbacks: 0 };

// Create table + triggers, backfill missing rows, prune stale rows.
// Order matters: triggers before backfill, so a product inserted
// while ensure is in flight is either trigger-indexed or picked up
// by the backfill SELECT — never missed. Returns true when the FTS
// path may be used. Never throws.
async function ensureProductFts(pool) {
  if (!isSqliteDriver() || ftsDisabled()) return false;
  if (ftsReady) return true;
  if (ftsFailed) return false;
  if (!ensurePromise) {
    ensurePromise = (async () => {
      try {
        for (const stmt of DDL) await pool.query(stmt);
        await pool.query(BACKFILL_SQL);
        await pool.query(PRUNE_SQL);
        ftsReady = true;
        stats.ensures += 1;
      } catch (_) {
        // FTS5 unavailable / products table not there yet: LIKE path
        // for the rest of this process. Startup stays clean.
        ftsFailed = true;
      }
    })();
  }
  await ensurePromise;
  return ftsReady;
}

// An FTS query failed (e.g. DB file swapped by restore): forget the
// ensure state so the next eligible search re-ensures against the
// current file instead of failing forever.
function noteFtsError() {
  stats.fallbacks += 1;
  ftsReady = false;
  ftsFailed = false;
  ensurePromise = null;
}

module.exports = {
  FTS_TABLE,
  CANDIDATE_SQL,
  ftsEligible,
  ftsPhrase,
  ensureProductFts,
  noteFtsError,
  _stats: () => ({ ...stats, ready: ftsReady, failed: ftsFailed }),
  _resetForTest: () => {
    ftsReady = false; ftsFailed = false; ensurePromise = null;
    stats.ensures = 0; stats.fallbacks = 0;
  },
};

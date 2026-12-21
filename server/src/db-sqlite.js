// SQLite driver shim — presents a mysql2/promise-compatible `pool` interface
// over the built-in node:sqlite (DatabaseSync), so the 1,600+ existing
// pool.query / conn.query call sites run unchanged.
//
// Money strategy (Malik, 2026-12-03): 2 decimals are fine. Money is stored as
// NUMERIC and rounded with ROUND(...,2) at computation points; the shim does
// NOT convert to integer cents (too much churn across 1,616 call sites).
//
// Known differences vs MySQL (documented, not hidden):
// - DECIMAL columns come back as JS numbers (250.1), not mysql2's strings
//   ("250.10"). Values are identical; formatting differs.
// - Queries are synchronous under the hood (node:sqlite is sync-only), so a
//   long query blocks the event loop briefly. Fine for a single-user desktop
//   app; not a design for a multi-tenant server.
// - All connections share ONE underlying DatabaseSync. pool.query() issued
//   while a transaction is open on another connection executes INSIDE that
//   transaction (MySQL would use a separate connection). withTx() nesting is
//   handled with SAVEPOINTs.
// - GET_LOCK/RELEASE_LOCK are emulated with an in-process JS mutex (correct
//   for a single-process SQLite database: there is only one writer anyway).
// - `FOR UPDATE` is stripped: SQLite's single-writer lock replaces row locks.
// - Errors are translated to mysql2-like codes the codebase already checks:
//   UNIQUE constraint -> ER_DUP_ENTRY (1062, message includes the unique
//   index name), no such table -> ER_NO_SUCH_TABLE (1146),
//   database is locked -> ER_LOCK_DEADLOCK (1213),
//   FOREIGN KEY constraint -> ER_NO_REFERENCED_ROW_2 (1452) /
//   ER_ROW_IS_REFERENCED_2 (1451).
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const SQLITE_PATH =
  process.env.SQLITE_PATH || path.join(__dirname, '..', 'karobar.sqlite');

let db = null;
// Restore gate: while the live DB file is being swapped, queries wait
// instead of reopening a half-copied file (malformed-image race).
let gatePromise = null;
let gateResolve = null;
function gatedQuery(sql, params) {
  if (gatePromise) return gatePromise.then(() => runQuery(sql, params));
  return runQuery(sql, params);
}

function openDb() {
  if (db) return db;
  // Perf Batch 5: the report worker thread opens its own READ-ONLY
  // connection (KAROBAR_SQLITE_READONLY=1, set before require). It
  // must never write, take the writer lock, or change journal mode;
  // WAL readers run beside the main writer. synchronous/journal
  // pragmas are writer concerns and are skipped (journal_mode=WAL on
  // a read-only handle can error when the file is not yet WAL).
  const readOnly = process.env.KAROBAR_SQLITE_READONLY === '1';
  const dir = path.dirname(SQLITE_PATH);
  if (!readOnly && dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  db = readOnly
    ? new DatabaseSync(SQLITE_PATH, { readOnly: true })
    : new DatabaseSync(SQLITE_PATH);
  db.exec('PRAGMA foreign_keys = ON');
  if (!readOnly) db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  // FULL synchronous: a committed money transaction survives a power cut.
  // (WAL + NORMAL would be faster but can lose the last commit on OS crash.)
  if (!readOnly) db.exec('PRAGMA synchronous = FULL');
  // Perf Batch 5: bound the ANALYZE work PRAGMA optimize may do
  // (services/dbMaintenance.js) so periodic optimize stays a short,
  // predictable pause instead of scanning whole indexes.
  db.exec('PRAGMA analysis_limit = 1000');
  db.exec('PRAGMA recursive_triggers = OFF');
  // OPTIMIZATION (measured 2026-12-04 on the 84 MB real DB): a 16 MB page
  // cache instead of the ~2 MB default gives a consistent ~5-10% warm gain
  // (64 MB measured no further gain); a 256 MB mmap gives ~8% on the COGS
  // aggregation. Both are memory-only settings — no durability change.
  // temp_store=MEMORY was measured slightly WORSE and is deliberately not set.
  db.exec('PRAGMA cache_size = -16000');
  db.exec('PRAGMA mmap_size = 268435456');
  // MySQL REGEXP is case-insensitive by default; emulate it.
  db.function('regexp', (pattern, value) => {
    if (value === null || value === undefined) return 0;
    try {
      return new RegExp(String(pattern), 'i').test(String(value)) ? 1 : 0;
    } catch (_) {
      return 0;
    }
  });
  return db;
}

// ---------------------------------------------------------------------------
// Unique-index cache (for ON DUPLICATE KEY UPDATE translation and for
// ER_DUP_ENTRY messages, which the codebase matches against index names
// like 'sale_invoices_posted_number_unique').
// ---------------------------------------------------------------------------
const uniqueIndexCache = new Map(); // table -> [{ name, columns, isPk }]

function getUniqueIndexes(table) {
  if (uniqueIndexCache.has(table)) return uniqueIndexCache.get(table);
  const database = openDb();
  const out = [];
  try {
    const pkCols = [];
    for (const c of database.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all()) {
      if (c.pk) pkCols.push({ name: c.name, order: c.pk });
    }
    if (pkCols.length) {
      pkCols.sort((a, b) => a.order - b.order);
      out.push({ name: `${table}_pkey`, columns: pkCols.map((c) => c.name), isPk: true });
    }
    for (const idx of database.prepare(`PRAGMA index_list(${quoteIdent(table)})`).all()) {
      if (!idx.unique) continue;
      const cols = database
        .prepare(`PRAGMA index_info(${quoteIdent(idx.name)})`)
        .all()
        .sort((a, b) => a.seqno - b.seqno)
        .map((c) => c.name);
      out.push({ name: idx.name, columns: cols, isPk: false });
    }
  } catch (_) {
    // Table does not exist (yet) — caller decides what to do.
  }
  uniqueIndexCache.set(table, out);
  return out;
}

function quoteIdent(name) {
  return '`' + String(name).replace(/`/g, '``') + '`';
}

// ---------------------------------------------------------------------------
// SQL translation (MySQL dialect -> SQLite dialect)
// ---------------------------------------------------------------------------

function translateTypeDef(def) {
  // Translate a MySQL column definition fragment (used by ALTER TABLE ADD
  // COLUMN from settings.js, e.g. 'DECIMAL(15,2) NOT NULL DEFAULT 1').
  return String(def)
    .replace(/\bTINYINT\s*\(\s*1\s*\)/gi, 'INTEGER')
    .replace(/\bTINYINT\s*\(\s*\d+\s*\)/gi, 'INTEGER')
    .replace(/\bSMALLINT\s*\(\s*\d+\s*\)/gi, 'INTEGER')
    .replace(/\bMEDIUMINT\s*\(\s*\d+\s*\)/gi, 'INTEGER')
    .replace(/\bINT\s*\(\s*\d+\s*\)/gi, 'INTEGER')
    .replace(/\bBIGINT\s*\(\s*\d+\s*\)/gi, 'INTEGER')
    .replace(/\bDECIMAL\s*\(/gi, 'NUMERIC(')
    .replace(/\bUNSIGNED\b/gi, '')
    .replace(/\bAUTO_INCREMENT\b/gi, '')
    .replace(/\s+ON\s+UPDATE\s+CURRENT_TIMESTAMP\b/gi, '');
}

function translateUpsert(sql) {
  // INSERT ... ON DUPLICATE KEY UPDATE a = VALUES(a), b = expr
  //   -> INSERT ... ON CONFLICT(<unique cols>) DO UPDATE SET a = excluded.a, b = expr
  const m = sql.match(
    /^(INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+`?([A-Za-z0-9_]+)`?\s*\(([^)]*)\)\s*VALUES\s*(.+?))\s+ON\s+DUPLICATE\s+KEY\s+UPDATE\s+(.+)$/is
  );
  if (!m) {
    throw new Error(
      'SQLite: unsupported ON DUPLICATE KEY UPDATE form (not a VALUES insert): ' +
        sql.slice(0, 200)
    );
  }
  const [, head, table, colsStr, , assignments] = m;
  const cols = colsStr.split(',').map((c) => c.trim().replace(/`/g, ''));
  const colSet = new Set(cols);
  const uniques = getUniqueIndexes(table);
  // Prefer the PK, else the unique index with the most columns whose columns
  // are all present in the INSERT column list.
  const candidates = uniques.filter((u) => u.columns.every((c) => colSet.has(c)));
  candidates.sort((a, b) => {
    if (a.isPk !== b.isPk) return a.isPk ? -1 : 1;
    return b.columns.length - a.columns.length;
  });
  const target = candidates[0];
  if (!target) {
    throw new Error(
      `SQLite: no unique key found for upsert into ${table} (insert columns: ${cols.join(
        ', '
      )}). Hand-rewrite this site with an explicit ON CONFLICT target.`
    );
  }
  const setAssignments = assignments
    .split(',')
    .map((a) => {
      const am = a.trim().match(/^`?([A-Za-z0-9_]+)`?\s*=\s*(.+)$/s);
      if (!am) {
        throw new Error('SQLite: cannot parse upsert assignment: ' + a.trim());
      }
      const rawRhs = am[2].trim();
      // MySQL uses `id = LAST_INSERT_ID(id)` on ON DUPLICATE KEY UPDATE so
      // res.insertId returns the existing row's id; SQLite has no 1-arg
      // LAST_INSERT_ID(x) and leaves the PK untouched when omitted from SET.
      if (/^LAST_INSERT_ID\s*\(\s*`?[A-Za-z0-9_]+`?\s*\)$/i.test(rawRhs)) {
        return null;
      }
      const rhs = rawRhs.replace(/\bVALUES\s*\(\s*`?([A-Za-z0-9_]+)`?\s*\)/gi, 'excluded.$1');
      return `\`${am[1]}\` = ${rhs}`;
    })
    .filter(Boolean);
  const conflictTarget = target.columns.map((c) => `\`${c}\``).join(', ');
  if (!setAssignments.length) {
    return `${head} ON CONFLICT(${conflictTarget}) DO NOTHING`;
  }
  return `${head} ON CONFLICT(${conflictTarget}) DO UPDATE SET ${setAssignments.join(', ')}`;
}

// Replace every call of a named SQL function with the result of `replacer`
// applied to its top-level arguments (split on commas at paren depth 0,
// respecting single/double-quoted strings). Used for GREATEST/LEAST so each
// argument can be wrapped in CAST(... AS NUMERIC).
function replaceFnCall(sql, name, replacer) {
  const re = new RegExp(`\\b${name}\\s*\\(`, 'gi');
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(sql)) !== null) {
    const openIdx = sql.indexOf('(', m.index);
    let depth = 0;
    let inStr = null;
    let i = openIdx;
    for (; i < sql.length; i++) {
      const ch = sql[i];
      if (inStr) {
        if (ch === inStr && sql[i + 1] !== inStr) inStr = null;
        else if (ch === inStr) i++;
        continue;
      }
      if (ch === "'" || ch === '"') { inStr = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (i >= sql.length) break; // unbalanced — leave the rest untouched
    const inner = sql.slice(openIdx + 1, i);
    const args = [];
    let cur = '';
    let d = 0;
    let s = null;
    for (let j = 0; j < inner.length; j++) {
      const ch = inner[j];
      if (s) {
        cur += ch;
        if (ch === s && inner[j + 1] !== s) s = null;
        else if (ch === s) { cur += inner[++j]; }
        continue;
      }
      if (ch === "'" || ch === '"') { s = ch; cur += ch; continue; }
      if (ch === '(') d++;
      else if (ch === ')') d--;
      if (ch === ',' && d === 0) { args.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim() !== '') args.push(cur.trim());
    out += sql.slice(last, m.index) + replacer(args);
    last = i + 1;
    re.lastIndex = last;
  }
  return out + sql.slice(last);
}

function translateSql(sql) {
  let out = sql;
  // MySQL-only table options on CREATE TABLE (e.g. auth.js
  // ensureResetTable): SQLite has no ENGINE/CHARSET/COLLATE clauses.
  // SQ1-BUG-01: without this the statement is a syntax error.
  if (/^\s*CREATE\s+TABLE\b/i.test(out)) {
    out = out
      .replace(/\s+ENGINE\s*=\s*[A-Za-z0-9_]+/gi, '')
      .replace(/\s+DEFAULT\s+CHARSET\s*=\s*[A-Za-z0-9_]+/gi, '')
      .replace(/\s+CHARSET\s*=\s*[A-Za-z0-9_]+/gi, '')
      .replace(/\s+COLLATE\s*=\s*[A-Za-z0-9_]+/gi, '')
      .replace(/\s+COLLATE\s+[A-Za-z0-9_]+/gi, '');
  }
  // Row locks: SQLite serializes writers; the lock is meaningless here.
  out = out.replace(/\s+FOR\s+UPDATE\b/gi, ' ');
  out = out.replace(/\s+LOCK\s+IN\s+SHARE\s+MODE\b/gi, ' ');
  // Date arithmetic.
  out = out.replace(
    /\bDATE_SUB\s*\(\s*([^,]+?)\s*,\s*INTERVAL\s+(\d+)\s+(SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|YEAR)S?\s*\)/gi,
    (_m, expr, n, unit) => `datetime(${expr}, '-${n} ${unit.toLowerCase()}s')`
  );
  out = out.replace(
    /\bDATE_ADD\s*\(\s*([^,]+?)\s*,\s*INTERVAL\s+(\d+)\s+(SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|YEAR)S?\s*\)/gi,
    (_m, expr, n, unit) => `datetime(${expr}, '+${n} ${unit.toLowerCase()}s')`
  );
  out = out.replace(/\bNOW\s*\(\s*\d*\s*\)/gi, "datetime('now')");
  out = out.replace(/\bUTC_TIMESTAMP\s*\(\s*\)/gi, "datetime('now')");
  out = out.replace(/\bVERSION\s*\(\s*\)/gi, 'sqlite_version()');
  out = out.replace(/\bCURDATE\s*\(\s*\)/gi, "date('now')");
  out = out.replace(/\bDATE\s*\(/gi, 'date(');
  // INSERT IGNORE / LAST_INSERT_ID / scalar functions.
  out = out.replace(/\bINSERT\s+IGNORE\b/gi, 'INSERT OR IGNORE');
  out = out.replace(/\bLAST_INSERT_ID\s*\(\s*\)/gi, 'last_insert_rowid()');
  // GREATEST/LEAST -> max/min with NUMERIC coercion on every argument.
  // The coercion is load-bearing: money columns in a Laravel-origin SQLite
  // file have TEXT affinity, and SQLite's max()/min() compare TEXT
  // lexicographically ('17505' < '2000' because '1' < '2'), while MySQL's
  // GREATEST/LEAST coerce to numbers. CAST(... AS NUMERIC) restores numeric
  // comparison. All 33 call sites are numeric (money/quantities) — no dates.
  out = replaceFnCall(out, 'GREATEST', (args) => `max(${args.map((a) => `CAST(${a} AS NUMERIC)`).join(', ')})`);
  out = replaceFnCall(out, 'LEAST', (args) => `min(${args.map((a) => `CAST(${a} AS NUMERIC)`).join(', ')})`);
  out = out.replace(/\bSUBSTRING\s*\(/gi, 'substr(');
  // CAST(x AS SIGNED/UNSIGNED) -> CAST(x AS INTEGER). Scoped to inside
  // CAST(...) only: a bare `AS signed` alias (e.g. `END AS signed` in
  // accountLedgerSum) must never be rewritten (SQ1-BUG-05).
  out = replaceFnCall(out, 'CAST', (args) =>
    `CAST(${args.join(', ').replace(/\bAS\s+(SIGNED|UNSIGNED)\b/gi, 'AS INTEGER')})`
  );
  // ALTER TABLE ... ADD COLUMN ... AFTER x — SQLite has no AFTER/FIRST.
  out = out.replace(
    /^(\s*ALTER\s+TABLE\s+`?[A-Za-z0-9_]+`?\s+ADD\s+COLUMN\s+`?[A-Za-z0-9_]+`?\s+)(.+?)\s+AFTER\s+`?[A-Za-z0-9_]+`?\s*$/i,
    (_m, head, def) => head + translateTypeDef(def)
  );
  out = out.replace(
    /^(\s*ALTER\s+TABLE\s+`?[A-Za-z0-9_]+`?\s+ADD\s+COLUMN\s+`?[A-Za-z0-9_]+`?\s+)(.+?)\s+FIRST\s*$/i,
    (_m, head, def) => head + translateTypeDef(def)
  );
  // Plain ALTER TABLE ADD COLUMN with a MySQL type also needs the type mapped.
  out = out.replace(
    /^(\s*ALTER\s+TABLE\s+`?[A-Za-z0-9_]+`?\s+ADD\s+COLUMN\s+`?[A-Za-z0-9_]+`?\s+)(.+)$/i,
    (_m, head, def) => head + translateTypeDef(def)
  );
  // Upserts (after the mechanical rewrites above, so NOW() inside the SET
  // clause is already datetime('now')).
  if (/ON\s+DUPLICATE\s+KEY\s+UPDATE/i.test(out)) out = translateUpsert(out);
  return out;
}

// ---------------------------------------------------------------------------
// Named locks (GET_LOCK / RELEASE_LOCK emulation)
// ---------------------------------------------------------------------------
const namedLocks = new Map(); // name -> { locked: bool, waiters: Array<() => void> }

function acquireLock(name, timeoutSec) {
  let entry = namedLocks.get(name);
  if (!entry) {
    entry = { locked: false, waiters: [] };
    namedLocks.set(name, entry);
  }
  if (!entry.locked) {
    entry.locked = true;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const i = entry.waiters.indexOf(wake);
      if (i >= 0) entry.waiters.splice(i, 1);
      resolve(false);
    }, Math.max(0, timeoutSec || 0) * 1000);
    const wake = () => {
      clearTimeout(timer);
      resolve(true);
    };
    entry.waiters.push(wake);
  });
}

function releaseLock(name) {
  const entry = namedLocks.get(name);
  if (!entry || !entry.locked) return false;
  const next = entry.waiters.shift();
  if (next) next();
  else entry.locked = false;
  return true;
}

// ---------------------------------------------------------------------------
// Error translation (SQLite -> mysql2-like codes the codebase checks)
// ---------------------------------------------------------------------------
function indexNameForUniqueFailure(table, columns) {
  const uniques = getUniqueIndexes(table);
  const colSet = new Set(columns);
  const match = uniques.find(
    (u) => u.columns.length === columns.length && u.columns.every((c) => colSet.has(c))
  );
  return match ? match.name : null;
}

function translateError(err, sql) {
  const msg = String(err && err.message ? err.message : err);
  const e = new Error(msg);
  e.sqlMessage = msg;
  e.sql = sql;
  e.code = err && err.code ? err.code : 'ERR_SQLITE_ERROR';
  e.errno = -1;
  let m;
  if ((m = msg.match(/UNIQUE constraint failed: ([A-Za-z0-9_]+)\.(.+)$/))) {
    const table = m[1];
    const columns = m[2].split(',').map((s) => s.trim().replace(/^[^.]+\./, ''));
    const idx = indexNameForUniqueFailure(table, columns);
    e.code = 'ER_DUP_ENTRY';
    e.errno = 1062;
    // The retry guards match on the index name (e.g.
    // 'sale_invoices_posted_number_unique'), so include it.
    e.message = idx
      ? `Duplicate entry for key '${idx}' (UNIQUE constraint failed: ${table}.${columns.join(', ')})`
      : `Duplicate entry (UNIQUE constraint failed: ${table}.${columns.join(', ')})`;
    e.sqlMessage = e.message;
  } else if ((m = msg.match(/no such table: ([A-Za-z0-9_]+)/i))) {
    e.code = 'ER_NO_SUCH_TABLE';
    e.errno = 1146;
  } else if (/no such column/i.test(msg)) {
    e.code = 'ER_BAD_FIELD_ERROR';
    e.errno = 1054;
  } else if (/database is locked|database table is locked|SQLITE_BUSY|busy/i.test(msg)) {
    e.code = 'ER_LOCK_DEADLOCK';
    e.errno = 1213;
  } else if (/FOREIGN KEY constraint failed/i.test(msg)) {
    if (/^\s*DELETE/i.test(sql)) {
      e.code = 'ER_ROW_IS_REFERENCED_2';
      e.errno = 1451;
    } else {
      e.code = 'ER_NO_REFERENCED_ROW_2';
      e.errno = 1452;
    }
  }
  return e;
}

// ---------------------------------------------------------------------------
// Parameter formatting (mysql2 semantics -> node:sqlite)
// ---------------------------------------------------------------------------
function formatParam(v) {
  if (v === undefined) return null;
  if (v instanceof Date) {
    const p = (n) => String(n).padStart(2, '0');
    return (
      `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())} ` +
      `${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}`
    );
  }
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

function formatParams(params) {
  if (params === undefined || params === null) return [];
  if (Array.isArray(params)) return params.map(formatParam);
  // mysql2 also accepts a single scalar / object for named placeholders;
  // the codebase only uses arrays — anything else is a bug worth surfacing.
  return [formatParam(params)];
}

// ---------------------------------------------------------------------------
// information_schema translation (20 sites, all table/column existence
// checks). Handles exactly the shapes present in the codebase; anything
// else throws a clear error naming the query.
// ---------------------------------------------------------------------------
function translateInformationSchema(sql, params) {
  const flat = sql.replace(/\s+/g, ' ').trim();
  const args = [...(params || [])];
  let m;

  // serverDashboard aggregate: tables + row estimate + bytes. SQLite has no
  // TABLE_ROWS/DATA_LENGTH — compute from sqlite_master + the file itself.
  if (
    /FROM\s+information_schema\.TABLES/i.test(flat) &&
    /TABLE_ROWS|DATA_LENGTH/i.test(flat)
  ) {
    return { special: 'dashboardStats', sql: flat, params: [] };
  }

  // Shape D: COUNT(*) ... table_name IN ('a', 'b', ...)
  if (
    (m = flat.match(
      /^SELECT\s+COUNT\(\*\)\s+AS\s+(\w+)\s+FROM\s+information_schema\.TABLES\s+WHERE\s+TABLE_SCHEMA\s*=\s*DATABASE\(\)\s+AND\s+TABLE_NAME\s+IN\s*\(([^)]*)\)\s*$/i
    ))
  ) {
    return {
      sql: `SELECT COUNT(*) AS ${m[1]} FROM sqlite_master WHERE type = 'table' AND name IN (${m[2]})`,
      params: args,
    };
  }
  // Shape A: COUNT(*) / 1 AS ok ... table_name = 'literal' [+ LIMIT n]
  if (
    (m = flat.match(
      /^SELECT\s+(COUNT\(\*\)\s+AS\s+\w+|1\s+AS\s+\w+)\s+FROM\s+information_schema\.TABLES\s+WHERE\s+TABLE_SCHEMA\s*=\s*DATABASE\(\)\s+AND\s+TABLE_NAME\s*=\s*'([^']+)'(\s+LIMIT\s+\d+)?\s*$/i
    ))
  ) {
    return {
      sql: `SELECT ${m[1]} FROM sqlite_master WHERE type = 'table' AND name = '${m[2]}'${m[3] || ''}`,
      params: args,
    };
  }
  // Shape B: COUNT(*) ... table_name = ? (param kept)
  if (
    (m = flat.match(
      /^SELECT\s+COUNT\(\*\)\s+AS\s+(\w+)\s+FROM\s+information_schema\.TABLES\s+WHERE\s+TABLE_SCHEMA\s*=\s*DATABASE\(\)\s+AND\s+TABLE_NAME\s*=\s*\?\s*$/i
    ))
  ) {
    return {
      sql: `SELECT COUNT(*) AS ${m[1]} FROM sqlite_master WHERE type = 'table' AND name = ?`,
      params: args,
    };
  }
  // Shape C: COUNT(*) of all tables (no table condition)
  if (
    (m = flat.match(
      /^SELECT\s+COUNT\(\*\)\s+AS\s+(\w+)\s+FROM\s+information_schema\.TABLES\s+WHERE\s+TABLE_SCHEMA\s*=\s*DATABASE\(\)\s*$/i
    ))
  ) {
    return {
      // sqlite_sequence is an internal AUTOINCREMENT bookkeeping table, not
      // an application table — exclude it like MySQL would have no such row.
      sql: `SELECT COUNT(*) AS ${m[1]} FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'products_fts%'`,
      params: args,
    };
  }
  // Shape F: COLUMN_NAME AS c ... TABLE_NAME = 't' AND COLUMN_NAME IN (...)
  if (
    (m = flat.match(
      /^SELECT\s+COLUMN_NAME\s+AS\s+(\w+)\s+FROM\s+information_schema\.COLUMNS\s+WHERE\s+TABLE_SCHEMA\s*=\s*DATABASE\(\)\s+AND\s+TABLE_NAME\s*=\s*'([^']+)'\s+AND\s+COLUMN_NAME\s+IN\s*\(([^)]*)\)\s*$/i
    ))
  ) {
    return {
      sql: `SELECT name AS ${m[1]} FROM pragma_table_info('${m[2]}') WHERE name IN (${m[3]})`,
      params: args,
    };
  }
  // Shape G: COUNT(*) ... TABLE_NAME = 't' AND COLUMN_NAME = 'c'
  if (
    (m = flat.match(
      /^SELECT\s+COUNT\(\*\)\s+AS\s+(\w+)\s+FROM\s+information_schema\.COLUMNS\s+WHERE\s+TABLE_SCHEMA\s*=\s*DATABASE\(\)\s+AND\s+TABLE_NAME\s*=\s*'([^']+)'\s+AND\s+COLUMN_NAME\s*=\s*'([^']+)'\s*$/i
    ))
  ) {
    return {
      sql: `SELECT COUNT(*) AS ${m[1]} FROM pragma_table_info('${m[2]}') WHERE name = '${m[3]}'`,
      params: args,
    };
  }

  // Shape H: COLUMN_NAME + CHARACTER_MAXIMUM_LENGTH ... TABLE_NAME = ?
  // AND DATA_TYPE IN ('varchar','char','text','mediumtext','longtext')
  // (crud.js varcharLengths — SQ1-BUG-02). Lengths come from
  // pragma_table_info type strings: VARCHAR(n)/CHAR(n) -> n, TEXT ->
  // 65535, MEDIUMTEXT -> 16777215, LONGTEXT -> 4294967295.
  if (
    (m = flat.match(
      /^SELECT\s+COLUMN_NAME\s*,\s*CHARACTER_MAXIMUM_LENGTH\s+FROM\s+information_schema\.COLUMNS\s+WHERE\s+TABLE_SCHEMA\s*=\s*DATABASE\(\)\s+AND\s+TABLE_NAME\s*=\s*\?\s+AND\s+DATA_TYPE\s+IN\s*\(([^)]*)\)\s*$/i
    ))
  ) {
    const wanted = m[1]
      .split(',')
      .map((t) => t.trim().replace(/^'|'$/g, '').toLowerCase());
    const conds = wanted.map((t) => {
      if (t === 'varchar') return `upper(type) LIKE 'VARCHAR%'`;
      if (t === 'char') return `upper(type) LIKE 'CHAR%'`;
      if (t === 'text') return `upper(type) = 'TEXT'`;
      if (t === 'mediumtext') return `upper(type) = 'MEDIUMTEXT'`;
      if (t === 'longtext') return `upper(type) = 'LONGTEXT'`;
      return '1 = 0';
    });
    return {
      sql: `SELECT name AS COLUMN_NAME,
        CASE
          WHEN instr(type, '(') > 0 AND (upper(type) LIKE 'VARCHAR%' OR upper(type) LIKE 'CHAR%')
            THEN CAST(substr(type, instr(type, '(') + 1, instr(type, ')') - instr(type, '(') - 1) AS INTEGER)
          WHEN upper(type) = 'TEXT' THEN 65535
          WHEN upper(type) = 'MEDIUMTEXT' THEN 16777215
          WHEN upper(type) = 'LONGTEXT' THEN 4294967295
          ELSE NULL
        END AS CHARACTER_MAXIMUM_LENGTH
        FROM pragma_table_info(?) WHERE (${conds.join(' OR ')})`,
      params: args,
    };
  }
  // Shape I: SELECT TABLE_NAME ... COLUMN_NAME = 'c' AND TABLE_NAME IN
  // ('a', 'b', ...) (accounts.js DELETE — SQ1-BUG-03). SQLite has no such
  // catalog — answer with one UNION ALL leg per candidate table, guarded
  // by an EXISTS on pragma_table_info.
  if (
    (m = flat.match(
      /^SELECT\s+TABLE_NAME\s+FROM\s+information_schema\.COLUMNS\s+WHERE\s+TABLE_SCHEMA\s*=\s*DATABASE\(\)\s+AND\s+COLUMN_NAME\s*=\s*'([^']+)'\s+AND\s+TABLE_NAME\s+IN\s*\(([^)]*)\)\s*$/i
    ))
  ) {
    const col = m[1].replace(/'/g, "''");
    const tables = m[2]
      .split(',')
      .map((t) => t.trim().replace(/^'|'$/g, '').replace(/'/g, "''"))
      .filter(Boolean);
    if (!tables.length) return { sql: 'SELECT NULL AS TABLE_NAME WHERE 1 = 0', params: [] };
    const legs = tables.map(
      (t) =>
        `SELECT '${t}' AS TABLE_NAME WHERE EXISTS (SELECT 1 FROM pragma_table_info('${t}') WHERE name = '${col}')`
    );
    return { sql: legs.join(' UNION ALL '), params: [] };
  }

  // Shape J: Full schema dump from INFORMATION_SCHEMA.COLUMNS (sqliteImport.js)
  if (
    /^SELECT\s+TABLE_NAME\s+AS\s+table_name\s*,\s*COLUMN_NAME\s+AS\s+column_name\b/i.test(flat) &&
    /FROM\s+information_schema\.COLUMNS\s+WHERE\s+TABLE_SCHEMA\s*=\s*DATABASE\(\)\s*$/i.test(flat)
  ) {
    return { special: 'allColumns', sql: flat, params: [] };
  }

  // Shape K: Foreign keys from INFORMATION_SCHEMA.KEY_COLUMN_USAGE (sqliteImport.js)
  if (
    /FROM\s+information_schema\.KEY_COLUMN_USAGE\b/i.test(flat) &&
    /REFERENCED_TABLE_NAME\s+IS\s+NOT\s+NULL/i.test(flat)
  ) {
    return { special: 'allForeignKeys', sql: flat, params: [] };
  }

  // Shape L: Unique indexes from INFORMATION_SCHEMA.STATISTICS (sqliteImport.js)
  if (
    /FROM\s+information_schema\.STATISTICS\b/i.test(flat) &&
    /TABLE_NAME\s*=\s*\?/i.test(flat) &&
    /NON_UNIQUE\s*=\s*0/i.test(flat)
  ) {
    return { special: 'tableUniqueIndexes', sql: flat, params: args };
  }

  throw new Error(
    'SQLite: unsupported information_schema query (no translator for this shape): ' +
      sql.slice(0, 200)
  );
}

function computeAllColumnsSchema() {
  const database = openDb();
  const tables = database
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'products_fts%' ORDER BY name"
    )
    .all();
  const rows = [];
  for (const t of tables) {
    const uniqueCols = new Set();
    try {
      const idxs = database.prepare(`PRAGMA index_list(${quoteIdent(t.name)})`).all();
      for (const idx of idxs) {
        if (idx.unique && idx.origin !== 'pk') {
          const cols = database.prepare(`PRAGMA index_info(${quoteIdent(idx.name)})`).all();
          if (cols.length === 1 && cols[0].name) uniqueCols.add(cols[0].name);
        }
      }
    } catch (_) {}
    const cols = database.prepare(`PRAGMA table_info(${quoteIdent(t.name)})`).all();
    for (const c of cols) {
      const rawType = String(c.type || '').trim();
      const dataType = rawType.replace(/\(.*\)$/, '').trim().toLowerCase() || 'text';
      const isPk = Boolean(c.pk);
      const isAutoInc =
        isPk &&
        (dataType === 'integer' || dataType === 'int' || /\bAUTOINCREMENT\b/i.test(t.sql || ''));
      rows.push({
        table_name: t.name,
        column_name: c.name,
        data_type: dataType,
        is_nullable: c.notnull || isPk ? 'NO' : 'YES',
        column_default: c.dflt_value === undefined ? null : c.dflt_value,
        column_key: isPk ? 'PRI' : uniqueCols.has(c.name) ? 'UNI' : '',
        extra: isAutoInc ? 'auto_increment' : '',
      });
    }
  }
  return rows;
}

function computeAllForeignKeys() {
  const database = openDb();
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'products_fts%' ORDER BY name"
    )
    .all();
  const rows = [];
  for (const t of tables) {
    try {
      const fks = database.prepare(`PRAGMA foreign_key_list(${quoteIdent(t.name)})`).all();
      for (const fk of fks) {
        rows.push({
          table_name: t.name,
          column_name: fk.from,
          ref_table: fk.table,
          ref_column: fk.to || 'id',
        });
      }
    } catch (_) {}
  }
  return rows;
}

function computeTableUniqueIndexes(tableName) {
  if (!tableName) return [];
  const database = openDb();
  const rows = [];
  try {
    const idxs = database.prepare(`PRAGMA index_list(${quoteIdent(tableName)})`).all();
    for (const idx of idxs) {
      if (!idx.unique || idx.origin === 'pk') continue;
      const info = database
        .prepare(`PRAGMA index_info(${quoteIdent(idx.name)})`)
        .all()
        .sort((a, b) => a.seqno - b.seqno);
      const cols = info.map((i) => i.name).filter(Boolean);
      if (cols.length) {
        rows.push({ name: idx.name, cols: cols.join(',') });
      }
    }
  } catch (_) {}
  return rows;
}

function computeDashboardStats() {
  const database = openDb();
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'products_fts%'"
    )
    .all();
  let rowCount = 0;
  for (const t of tables) {
    try {
      const r = database
        .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(t.name)}`)
        .get();
      rowCount += r.n;
    } catch (_) {
      // A table that cannot be counted (e.g. a virtual table) is skipped.
    }
  }
  let bytes = 0;
  try {
    bytes = fs.statSync(SQLITE_PATH).size;
  } catch (_) {}
  return [{ tables: tables.length, row_count: rowCount, bytes }];
}

// ---------------------------------------------------------------------------
// Prepared-statement cache (Perf Batch 4, audit M4)
// ---------------------------------------------------------------------------
// Every pool.query used to re-run the MySQL->SQLite regex translation and
// database.prepare() — measured ~26us/query overhead on a trivial
// select-by-id, ~48us for MySQL-dialect SQL. Cache keyed by the ORIGINAL
// SQL text, so a hit skips translation AND prepare. Bounded LRU (512):
// dynamic SQL (variable-length IN lists) churns through eviction instead
// of growing without bound; very long SQL is never cached.
//
// Safety rules:
// - Only SELECT/WITH/INSERT/UPDATE/DELETE/REPLACE are cached. DDL, PRAGMA,
//   transaction control and information_schema translations always run
//   fresh (their result/translation depends on current schema).
// - Any successful DDL (CREATE/ALTER/DROP/REINDEX/VACUUM/ANALYZE/ATTACH/
//   DETACH) clears the whole cache plus the unique-index cache, so an
//   upsert translation or prepared plan can never outlive a schema change
//   made through this layer. (Schema changes from another process —
//   migrate fork — happen while this process is not serving; SQLite also
//   reprepares internally on schema-cookie change, and any execution
//   error evicts the entry below.)
// - Execution error evicts the entry: a stale plan fails once, then the
//   next call re-translates/re-prepares against the live schema.
// - node:sqlite statements are reusable and runQuery only ever calls
//   .all()/.run(), which fully consume the statement — no iterator is
//   ever leaked or held across calls, and execution is synchronous, so
//   a cached statement can never be re-entered mid-step.
// - pool.end() clears the cache (statements belong to the closed handle;
//   restore swaps the file and reopens).
const STMT_CACHE_MAX = 512;
const STMT_CACHE_MAX_SQL = 16384;
const stmtCache = new Map(); // original SQL -> { stmt, translated, isSelect, isUpsert }
let stmtCacheHits = 0;
let stmtCacheMisses = 0;

function clearStmtCache() {
  stmtCache.clear();
  uniqueIndexCache.clear();
}

function stmtCacheGet(sql) {
  const entry = stmtCache.get(sql);
  if (!entry) { stmtCacheMisses += 1; return null; }
  stmtCacheHits += 1;
  stmtCache.delete(sql); // LRU touch
  stmtCache.set(sql, entry);
  return entry;
}

function stmtCacheSet(sql, entry) {
  if (sql.length > STMT_CACHE_MAX_SQL) return;
  stmtCache.delete(sql);
  stmtCache.set(sql, entry);
  while (stmtCache.size > STMT_CACHE_MAX) {
    stmtCache.delete(stmtCache.keys().next().value); // evict oldest
  }
}

const CACHEABLE_SQL = /^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*(SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE)\b/i;
const DDL_SQL = /^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*(CREATE|ALTER|DROP|REINDEX|VACUUM|ANALYZE|ATTACH|DETACH)\b/i;

// ---------------------------------------------------------------------------
// Core query execution
// ---------------------------------------------------------------------------
const SELECT_LIKE = /^\s*(SELECT|WITH|PRAGMA|EXPLAIN|VALUES)\b/i;

function isSelectLike(sql) {
  return SELECT_LIKE.test(sql);
}

// Slow-query log threshold, read once at module load (env is fixed for the
// process lifetime; the server restarts to change it).
const SLOW_QUERY_MS = Number(process.env.KAROBAR_SLOW_QUERY_MS || 0);

// Slow-query log (observability only; off by default).
// Set KAROBAR_SLOW_QUERY_MS=N to log every query slower than N ms to stderr
// as `[slow-query] <ms>ms :: <sql>`. Params are never logged. A logging
// failure must never break a query.
function slowLog(t0, sqlText) {
  try {
    if (!(SLOW_QUERY_MS > 0)) return;
    const ms = performance.now() - t0;
    if (ms < SLOW_QUERY_MS) return;
    const oneLine = String(sqlText).replace(/\s+/g, ' ').slice(0, 300);
    console.error(`[slow-query] ${ms.toFixed(1)}ms :: ${oneLine}`);
  } catch (_) {}
}

function runQuery(sql, params) {
  const database = openDb();
  let args = formatParams(params);

  // Named advisory locks (saleInvoices double-submit guard).
  let m;
  if ((m = sql.match(/^\s*SELECT\s+GET_LOCK\s*\(\s*\?\s*,\s*(\d+)\s*\)/i))) {
    const timeout = Number(m[1]);
    return acquireLock(String(args[0]), timeout).then((ok) => [[{ acquired: ok ? 1 : 0 }], []]);
  }
  if (/^\s*SELECT\s+RELEASE_LOCK\s*\(\s*\?\s*\)/i.test(sql)) {
    const ok = releaseLock(String(args[0]));
    return Promise.resolve([[{ released: ok ? 1 : 0 }], []]);
  }

  // SHOW COLUMNS FROM t [LIKE 'pat'] — settings.js column-ensure helpers.
  if ((m = sql.match(/^\s*SHOW\s+COLUMNS\s+FROM\s+`?([A-Za-z0-9_]+)`?(?:\s+LIKE\s+'([^']*)')?/i))) {
    const table = m[1];
    const like = m[2];
    let cols = [];
    try {
      cols = database.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all();
    } catch (e) {
      throw translateError(e, sql);
    }
    if (like) {
      const re = new RegExp(
        '^' + like.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$',
        'i'
      );
      cols = cols.filter((c) => re.test(c.name));
    }
    const rows = cols.map((c) => ({
      Field: c.name,
      Type: c.type || '',
      Null: c.notnull ? 'NO' : 'YES',
      Key: c.pk ? 'PRI' : '',
      Default: c.dflt_value === null || c.dflt_value === undefined ? null : String(c.dflt_value),
      Extra: '',
    }));
    return Promise.resolve([rows, []]);
  }
  if (/^\s*SHOW\s+TABLES/i.test(sql)) {
    const rows = database
      .prepare(
        "SELECT name AS `Tables_in_karobar` FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'products_fts%' ORDER BY name"
      )
      .all();
    return Promise.resolve([rows, []]);
  }

  let fromInformationSchema = false;
  if (/information_schema/i.test(sql)) {
    fromInformationSchema = true;
    const translated = translateInformationSchema(sql, args);
    if (translated.special === 'dashboardStats') {
      return Promise.resolve([computeDashboardStats(), []]);
    }
    if (translated.special === 'allColumns') {
      return Promise.resolve([computeAllColumnsSchema(), []]);
    }
    if (translated.special === 'allForeignKeys') {
      return Promise.resolve([computeAllForeignKeys(), []]);
    }
    if (translated.special === 'tableUniqueIndexes') {
      return Promise.resolve([computeTableUniqueIndexes(translated.params[0]), []]);
    }
    sql = translated.sql;
    args = translated.params;
  }

  // Prepared-statement cache: hit skips translation + prepare entirely.
  // information_schema rewrites are schema-shape dependent — never cached.
  const cacheable = !fromInformationSchema && CACHEABLE_SQL.test(sql);
  let entry = cacheable ? stmtCacheGet(sql) : null;
  let translated;
  let stmt;
  const _t0 = SLOW_QUERY_MS > 0 ? performance.now() : 0;
  if (entry) {
    translated = entry.translated;
    stmt = entry.stmt;
  } else {
    try {
      translated = translateSql(sql);
    } catch (e) {
      throw translateError(e, sql);
    }
    try {
      stmt = database.prepare(translated);
    } catch (e) {
      throw translateError(e, sql);
    }
    if (cacheable) {
      entry = {
        stmt,
        translated,
        isSelect: isSelectLike(translated),
        isUpsert: /ON\s+CONFLICT/i.test(translated),
      };
      stmtCacheSet(sql, entry);
    }
  }
  // MySQL parity for upserts: on the UPDATE path of INSERT ... ON CONFLICT,
  // SQLite leaves last_insert_rowid() unchanged, so it would report a stale
  // id from an unrelated earlier insert. MySQL returns insertId 0 there and
  // callers (e.g. seed.js) fall back to a SELECT. Mirror that: when an
  // upsert did not move last_insert_rowid(), report insertId 0.
  // (Found via seed.js failing on the Booker role: the Stage 1 migration
  // pre-creates that role, so the seed's upsert always takes the UPDATE path
  // and the stale id pointed at a permission row, failing the FK.)
  const isUpsert = entry ? entry.isUpsert : /ON\s+CONFLICT/i.test(translated);
  let rowidBefore = null;
  if (isUpsert) {
    try { rowidBefore = Number(lastInsertRowidStmt(database).get().v); } catch (_) { /* ignore */ }
  }
  try {
    if (entry ? entry.isSelect : isSelectLike(translated)) {
      const rows = stmt.all(...args);
      if (SLOW_QUERY_MS > 0) slowLog(_t0, translated);
      return Promise.resolve([rows, []]);
    }
    const info = stmt.run(...args);
    if (SLOW_QUERY_MS > 0) slowLog(_t0, translated);
    // DDL through this layer invalidates every cached plan/translation.
    if (DDL_SQL.test(sql)) clearStmtCache();
    let insertId = Number(info.lastInsertRowid);
    if (isUpsert && rowidBefore !== null && insertId === rowidBefore) insertId = 0;
    return Promise.resolve([
      {
        insertId,
        affectedRows: info.changes,
        warningStatus: 0,
      },
      [],
    ]);
  } catch (e) {
    // A failed execution may mean the schema moved under a cached plan —
    // evict so the next call re-translates/re-prepares. Harmless for
    // ordinary constraint errors (one re-prepare).
    if (cacheable) stmtCache.delete(sql);
    throw translateError(e, sql);
  }
}

// last_insert_rowid() probe for the upsert insertId parity check — one
// prepared statement per open handle instead of a prepare per upsert.
let rowidStmt = null;
let rowidStmtDb = null;
function lastInsertRowidStmt(database) {
  if (rowidStmtDb !== database) {
    rowidStmt = database.prepare('SELECT last_insert_rowid() AS v');
    rowidStmtDb = database;
  }
  return rowidStmt;
}

// ---------------------------------------------------------------------------
// Transactions — one shared DatabaseSync, so nesting uses SAVEPOINTs.
// ---------------------------------------------------------------------------
let txDepth = 0;

function createConnection() {
  const database = openDb();
  return {
    query: (sql, params) => gatedQuery(sql, params),
    execute: (sql, params) => gatedQuery(sql, params),
    beginTransaction: async () => {
      if (txDepth === 0) database.exec('BEGIN IMMEDIATE');
      else database.exec(`SAVEPOINT sp${txDepth}`);
      txDepth += 1;
    },
    commit: async () => {
      if (txDepth <= 0) return;
      txDepth -= 1;
      if (txDepth === 0) database.exec('COMMIT');
      else database.exec(`RELEASE sp${txDepth}`);
    },
    rollback: async () => {
      if (txDepth <= 0) return;
      txDepth -= 1;
      if (txDepth === 0) database.exec('ROLLBACK');
      else database.exec(`ROLLBACK TO sp${txDepth}; RELEASE sp${txDepth}`);
    },
    release: () => {},
    end: async () => {},
    // Escape helper parity (rarely used by the codebase).
    escape: (v) =>
      v === null || v === undefined
        ? 'NULL'
        : typeof v === 'number'
          ? String(v)
          : `'${String(v).replace(/'/g, "''")}'`,
  };
}

const pool = {
  query: (sql, params) => gatedQuery(sql, params),
  execute: (sql, params) => gatedQuery(sql, params),
  getConnection: async () => createConnection(),
  end: async () => {
    if (db) {
      try {
        db.close();
      } catch (_) {}
      db = null;
      clearStmtCache(); // statements belong to the closed handle (restore swap)
      rowidStmt = null;
      rowidStmtDb = null;
    }
  },
  // Test/debug hooks (not part of the mysql2 interface).
  __sqlite: {
    path: () => SQLITE_PATH,
    raw: () => openDb(),
    pause: () => { if (!gatePromise) gatePromise = new Promise((r) => { gateResolve = r; }); },
    resume: () => { const r = gateResolve; gatePromise = null; gateResolve = null; if (r) r(); },
    translateSql,
    stmtCacheStats: () => ({
      size: stmtCache.size, max: STMT_CACHE_MAX,
      hits: stmtCacheHits, misses: stmtCacheMisses,
    }),
  },
};

module.exports = { pool };

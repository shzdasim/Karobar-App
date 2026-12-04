// convert-schema-to-sqlite.mjs
//
// Converts the Karobar-App MySQL schema files to SQLite DDL.
//
//   node server/scripts/convert-schema-to-sqlite.mjs [input.sql ...]
//   node server/scripts/convert-schema-to-sqlite.mjs --out <path> [input.sql ...]
//
// Defaults (relative to the repo server/ dir, resolved from this file):
//   inputs: schema.sql, schema-p3-accounting.sql, schema-p3-hr-orders.sql,
//           schema-p3-ops.sql, trade-schemes-migration.sql
//   output: schema.sqlite.sql
//
// Money strategy (Malik, 2026-12-03): DECIMAL(m,n) -> NUMERIC(m,n).
// "2 decimals are fine" — no cents conversion in the schema.
//
// Conversion rules (see ~/workspace/karobar-electron/schema-port.md):
//  - Table/column names identical (backticks kept; SQLite accepts them).
//  - CREATE TABLE IF NOT EXISTS kept. Duplicate CREATE TABLEs across the
//    input files (the p3 fragments are merged into schema.sql already) are
//    skipped: first occurrence wins.
//  - INT*/BIGINT*/TINYINT*/SMALLINT*/MEDIUMINT* -> INTEGER; VARCHAR(n)/CHAR(n)
//    kept as declared (crud.js length validation parses the declared type
//    from PRAGMA table_info); TEXT/MEDIUMTEXT/LONGTEXT -> TEXT;
//    DECIMAL(m,n) -> NUMERIC(m,n); FLOAT/DOUBLE -> REAL;
//    DATETIME/TIMESTAMP/DATE/TIME -> TEXT; BOOLEAN/BOOL -> INTEGER;
//    JSON -> TEXT; BLOB/LONGBLOB -> BLOB; UNSIGNED dropped.
//  - ON UPDATE CURRENT_TIMESTAMP dropped from the column; one trigger per
//    affected table (trg_<table>_updated_at) refreshes updated_at.
//  - DEFAULT CURRENT_TIMESTAMP / DEFAULT 'x' / DEFAULT 0 kept.
//    COMMENT '...' stripped. Table options ENGINE/CHARSET/COLLATE/
//    ROW_FORMAT/AUTO_INCREMENT=n stripped.
//  - AUTO_INCREMENT on a column -> AUTOINCREMENT, only valid on an INTEGER
//    PRIMARY KEY column; a non-PK AUTO_INCREMENT is flagged, never guessed.
//  - ENUM('a','b',...) -> TEXT + CHECK ("col" IN ('a','b',...)), values exact.
//  - UNIQUE KEY name (cols) -> CREATE UNIQUE INDEX IF NOT EXISTS name ON
//    tbl (cols); KEY/INDEX name (cols) -> CREATE INDEX IF NOT EXISTS name ON
//    tbl (cols); PRIMARY KEY (...) kept inline; FOREIGN KEY ... kept inline.
//    (IF NOT EXISTS keeps the whole file safely re-runnable — plain
//    CREATE INDEX / CREATE TRIGGER fails a second run.)
//  - Inline column-level UNIQUE -> named CREATE UNIQUE INDEX
//    <table>_<column>_unique (so duplicate-key errors keep a stable,
//    matchable name instead of SQLite's sqlite_autoindex_<table>_N).
//    If a named UNIQUE KEY already covers the same column(s), only the
//    named one is emitted.
//  - CHECK (...) kept only if it uses no MySQL-only function; otherwise
//    flagged and dropped.
//  - DEFAULT (expr) flagged and dropped (never silently converted).
//  - SET statements dropped. INSERT IGNORE -> INSERT OR IGNORE;
//    FROM DUAL dropped; NOW() -> datetime('now').
//  - CHECK constraints, unknown types and anything not covered above are
//    flagged in the JSON summary on stdout (warnings[]) rather than guessed.
//
// The script is deterministic: re-running it over the same inputs produces
// byte-identical output (no timestamps in the emitted file).
//
// Exit code: 0 on success (warnings do not fail the run — read them in the
// report). Non-zero only on I/O errors or an unparseable statement.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, '..');

const DEFAULT_INPUTS = [
  'schema.sql',
  'schema-p3-accounting.sql',
  'schema-p3-hr-orders.sql',
  'schema-p3-ops.sql',
  'trade-schemes-migration.sql',
].map((f) => path.join(SERVER_DIR, f));
const DEFAULT_OUTPUT = path.join(SERVER_DIR, 'schema.sqlite.sql');

// ---------------------------------------------------------------------------
// Small SQL scanner helpers (quote/backtick/comment aware)
// ---------------------------------------------------------------------------

function isIdentStart(ch) {
  return /[A-Za-z_]/.test(ch);
}
function isIdentChar(ch) {
  return /[A-Za-z0-9_$]/.test(ch);
}

// Split a SQL script into statements on top-level ';'. Returns
// [{ sql, line }] where line is the 1-based start line in the source.
function splitStatements(script) {
  const stmts = [];
  let buf = '';
  let startLine = 1;
  let line = 1;
  let i = 0;
  let state = null; // null | "'" | '`' | '"' | '--' | '/*'
  while (i < script.length) {
    const ch = script[i];
    const next = script[i + 1];
    if (ch === '\n') line += 1;
    if (state === "'") {
      buf += ch;
      if (ch === "'") {
        if (next === "'") { buf += next; i += 2; continue; } // '' escaped quote
        state = null;
      }
      i += 1;
      continue;
    }
    if (state === '`') {
      buf += ch;
      if (ch === '`') state = null;
      i += 1;
      continue;
    }
    if (state === '"') {
      buf += ch;
      if (ch === '"') state = null;
      i += 1;
      continue;
    }
    if (state === '--') {
      buf += ch;
      if (ch === '\n') state = null;
      i += 1;
      continue;
    }
    if (state === '/*') {
      buf += ch;
      if (ch === '*' && next === '/') { buf += next; i += 2; continue; }
      i += 1;
      continue;
    }
    // state === null
    if (ch === '-' && next === '-' && /[\s]/.test(script[i + 2] ?? ' ')) { state = '--'; buf += ch; i += 1; continue; }
    if (ch === '/' && next === '*') { state = '/*'; buf += ch; i += 2; continue; }
    if (ch === "'") { state = "'"; buf += ch; i += 1; continue; }
    if (ch === '`') { state = '`'; buf += ch; i += 1; continue; }
    if (ch === '"') { state = '"'; buf += ch; i += 1; continue; }
    if (ch === ';') {
      const sql = buf.trim();
      if (sql) stmts.push({ sql, line: startLine });
      buf = '';
      startLine = line + (script[i + 1] === '\n' ? 1 : 0);
      // startLine is approximate for the next statement; refined below.
      i += 1;
      continue;
    }
    if (buf === '' && /\s/.test(ch)) { i += 1; continue; }
    if (buf === '') startLine = line;
    buf += ch;
    i += 1;
  }
  const tail = buf.trim();
  if (tail) stmts.push({ sql: tail, line: startLine });
  return stmts;
}

// Split a comma-separated list at paren depth 0, respecting quotes/backticks.
function splitTopLevel(str) {
  const parts = [];
  let buf = '';
  let depth = 0;
  let state = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    const next = str[i + 1];
    if (state === "'") {
      buf += ch;
      if (ch === "'") {
        if (next === "'") { buf += next; i += 1; continue; }
        state = null;
      }
      continue;
    }
    if (state === '`') { buf += ch; if (ch === '`') state = null; continue; }
    if (state === '"') { buf += ch; if (ch === '"') state = null; continue; }
    if (ch === "'") { state = "'"; buf += ch; continue; }
    if (ch === '`') { state = '`'; buf += ch; continue; }
    if (ch === '"') { state = '"'; buf += ch; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(buf); buf = ''; continue; }
    buf += ch;
  }
  if (buf.trim() !== '') parts.push(buf);
  return parts.map((p) => p.trim()).filter((p) => p !== '');
}

// Find the index of the ')' matching the '(' at openIdx (quote aware).
function findMatchingParen(str, openIdx) {
  let depth = 0;
  let state = null;
  for (let i = openIdx; i < str.length; i += 1) {
    const ch = str[i];
    const next = str[i + 1];
    if (state === "'") {
      if (ch === "'") {
        if (next === "'") { i += 1; continue; }
        state = null;
      }
      continue;
    }
    if (state === '`') { if (ch === '`') state = null; continue; }
    if (state === '"') { if (ch === '"') state = null; continue; }
    if (ch === "'") { state = "'"; continue; }
    if (ch === '`') { state = '`'; continue; }
    if (ch === '"') { state = '"'; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

// Strip a trailing COMMENT '...' / COMMENT "..." / COMMENT='...' clause.
function stripCommentClause(s) {
  const m = s.match(/\bCOMMENT\s*=\s*('(?:[^']|'')*'|"(?:[^"]*)")\s*$/i)
    || s.match(/\bCOMMENT\s+('(?:[^']|'')*'|"(?:[^"]*)")\s*$/i);
  if (m) return s.slice(0, m.index).trim();
  return s;
}

function stripBackticks(name) {
  return name.replace(/^`|`$/g, '');
}

// ---------------------------------------------------------------------------
// Column conversion
// ---------------------------------------------------------------------------

const MYSQL_ONLY_FUNCS = /\b(NOW|CURDATE|CURTIME|SYSDATE|UUID|RAND|CONNECTION_ID|DATABASE|SCHEMA|VERSION|USER|CURRENT_USER|SESSION_USER|SYSTEM_USER|LAST_INSERT_ID|FOUND_ROWS|ROW_COUNT)\s*\(/i;

function convertColumn(item, tableName, stats, warn) {
  // item: "<name> <TYPE...> [constraints...]"
  let rest = item.trim();
  const nameMatch = rest.match(/^(`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*/);
  if (!nameMatch) {
    warn(`Could not parse column definition: ${item}`);
    return { sql: item, name: null };
  }
  const rawName = nameMatch[1];
  const colName = stripBackticks(rawName);
  rest = rest.slice(nameMatch[0].length);

  // Type: WORD + optional (params...) where params may hold quoted strings.
  const typeMatch = rest.match(/^([A-Za-z]+)\s*(\((?:[^()'"]|'(?:[^']|'')*'|"(?:[^"]*)")*\))?/);
  if (!typeMatch) {
    warn(`Table ${tableName}: column ${colName}: could not parse type in: ${item}`);
    return { sql: item, name: colName };
  }
  const typeWord = typeMatch[1].toUpperCase();
  const typeParams = typeMatch[2] || '';
  rest = rest.slice(typeMatch[0].length).trim();

  let sqliteType;
  let enumCheck = null;
  if (['INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT', 'MEDIUMINT'].includes(typeWord)) {
    sqliteType = 'INTEGER';
  } else if (typeWord === 'DECIMAL' || typeWord === 'DEC' || typeWord === 'FIXED' || typeWord === 'NUMERIC') {
    sqliteType = `NUMERIC${typeParams}`;
    stats.decimalToNumeric += 1;
  } else if (['FLOAT', 'DOUBLE', 'REAL'].includes(typeWord)) {
    sqliteType = 'REAL';
  } else if (typeWord === 'VARCHAR' || typeWord === 'CHAR' || typeWord === 'CHARACTER') {
    sqliteType = `${typeWord}${typeParams}`; // kept as declared (length validation)
  } else if (['TEXT', 'MEDIUMTEXT', 'LONGTEXT', 'TINYTEXT'].includes(typeWord)) {
    sqliteType = 'TEXT';
  } else if (['DATETIME', 'TIMESTAMP', 'DATE', 'TIME', 'YEAR'].includes(typeWord)) {
    sqliteType = 'TEXT';
  } else if (typeWord === 'BOOLEAN' || typeWord === 'BOOL') {
    sqliteType = 'INTEGER';
  } else if (typeWord === 'JSON') {
    sqliteType = 'TEXT';
  } else if (['BLOB', 'LONGBLOB', 'MEDIUMBLOB', 'TINYBLOB', 'BINARY', 'VARBINARY'].includes(typeWord)) {
    sqliteType = 'BLOB';
  } else if (typeWord === 'ENUM') {
    sqliteType = 'TEXT';
    enumCheck = `CHECK ("${colName}" IN ${typeParams})`;
    stats.enumsConverted += 1;
  } else if (typeWord === 'SET') {
    // MySQL SET has no SQLite equivalent; TEXT + no CHECK (multi-value).
    warn(`Table ${tableName}: column ${colName}: SET type has no SQLite equivalent, kept as TEXT without a CHECK`);
    sqliteType = 'TEXT';
  } else {
    warn(`Table ${tableName}: column ${colName}: unknown type ${typeWord}${typeParams}, kept verbatim`);
    sqliteType = `${typeWord}${typeParams}`;
  }

  // Remainder constraints.
  let r = rest;
  r = stripCommentClause(r);
  if (/\bCOMMENT\b/i.test(r)) {
    warn(`Table ${tableName}: column ${colName}: unparsed COMMENT clause left in: ${r}`);
  }

  const isUnsigned = /\bUNSIGNED\b/i.test(r);
  r = r.replace(/\bUNSIGNED\b/gi, ' ').trim();
  void isUnsigned; // UNSIGNED is dropped by design; nothing else to do.

  let hasOnUpdate = false;
  if (/\bON\s+UPDATE\s+CURRENT_TIMESTAMP\b/i.test(r)) {
    hasOnUpdate = true;
    r = r.replace(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP\b/gi, ' ').trim();
  }

  const isAutoIncrement = /\bAUTO_INCREMENT\b/i.test(r);
  r = r.replace(/\bAUTO_INCREMENT\b/gi, ' ').trim();

  const isPrimaryKey = /\bPRIMARY\s+KEY\b/i.test(r);
  r = r.replace(/\bPRIMARY\s+KEY\b/gi, ' ').trim();

  let isUniqueInline = false;
  if (/\bUNIQUE\b/i.test(r)) {
    isUniqueInline = true;
    r = r.replace(/\bUNIQUE\b/gi, ' ').trim();
  }

  const isNotNull = /\bNOT\s+NULL\b/i.test(r);
  if (isNotNull) r = r.replace(/\bNOT\s+NULL\b/gi, ' ').trim();
  const isNull = !isNotNull && /\bNULL\b/i.test(r);
  if (isNull) r = r.replace(/\bNULL\b/gi, ' ').trim();

  // DEFAULT (expr) — flag, never silently convert.
  let defaultClause = null;
  const defaultParen = r.match(/\bDEFAULT\s*\(/i);
  if (defaultParen) {
    const openIdx = r.indexOf('(', defaultParen.index);
    const closeIdx = findMatchingParen(r, openIdx);
    const expr = closeIdx >= 0 ? r.slice(openIdx, closeIdx + 1) : '(...)';
    warn(`Table ${tableName}: column ${colName}: DEFAULT ${expr} dropped — expression defaults are not auto-converted`);
    r = (closeIdx >= 0 ? r.slice(0, defaultParen.index) + r.slice(closeIdx + 1) : r.slice(0, defaultParen.index)).trim();
    stats.defaultsDropped += 1;
  } else {
    const dm = r.match(/\bDEFAULT\s+('(?:[^']|'')*'|"(?:[^"]*)"|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|NULL|TRUE|FALSE|-?\d+(?:\.\d+)?)/i);
    if (dm) {
      defaultClause = `DEFAULT ${dm[1]}`;
      r = (r.slice(0, dm.index) + r.slice(dm.index + dm[0].length)).trim();
    }
  }

  let checkClause = enumCheck;
  const checkMatch = r.match(/\bCHECK\s*\(/i);
  if (checkMatch) {
    const openIdx = r.indexOf('(', checkMatch.index);
    const closeIdx = findMatchingParen(r, openIdx);
    const checkSql = closeIdx >= 0 ? r.slice(checkMatch.index, closeIdx + 1) : r.slice(checkMatch.index);
    if (MYSQL_ONLY_FUNCS.test(checkSql)) {
      warn(`Table ${tableName}: column ${colName}: CHECK uses a MySQL-only function, dropped: ${checkSql}`);
      stats.checksDropped += 1;
    } else {
      checkClause = checkClause ? `${checkClause} ${checkSql}` : checkSql;
      stats.checksKept += 1;
    }
    r = (closeIdx >= 0 ? r.slice(0, checkMatch.index) + r.slice(closeIdx + 1) : r.slice(0, checkMatch.index)).trim();
  }

  let referencesClause = null;
  const refMatch = r.match(/\bREFERENCES\b/i);
  if (refMatch) {
    referencesClause = r.slice(refMatch.index).trim();
    r = r.slice(0, refMatch.index).trim();
  }

  if (/\bCOLLATE\b/i.test(r)) {
    warn(`Table ${tableName}: column ${colName}: per-column COLLATE dropped: ${r}`);
    r = r.replace(/\bCOLLATE\s+[A-Za-z0-9_]+/gi, ' ').trim();
  }
  if (r.replace(/\s+/g, '') !== '') {
    warn(`Table ${tableName}: column ${colName}: unparsed trailing definition dropped: "${r}" (from: ${item})`);
    stats.unparsedDropped += 1;
  }

  const parts = [`${rawName} ${sqliteType}`];
  if (isPrimaryKey) parts.push('PRIMARY KEY');
  if (isAutoIncrement) parts.push('AUTOINCREMENT');
  if (isNotNull) parts.push('NOT NULL');
  else if (isNull) parts.push('NULL');
  if (defaultClause) parts.push(defaultClause);
  if (checkClause) parts.push(checkClause);
  if (referencesClause) parts.push(referencesClause);

  stats.columns += 1;
  return {
    sql: parts.join(' '),
    name: colName,
    rawName,
    hasOnUpdate,
    isAutoIncrement,
    isPrimaryKey,
    isUniqueInline,
  };
}

// ---------------------------------------------------------------------------
// CREATE TABLE conversion
// ---------------------------------------------------------------------------

function convertCreateTable(stmt, fileLabel, stats, warn, seenTables, emittedIndexNames) {
  const headMatch = stmt.match(/^CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\(/i);
  if (!headMatch) {
    warn(`${fileLabel}: could not parse CREATE TABLE head: ${stmt.slice(0, 120)}`);
    return null;
  }
  const rawTable = headMatch[2];
  const tableName = stripBackticks(rawTable);
  const openIdx = stmt.indexOf('(', headMatch[0].length - 1);
  const closeIdx = findMatchingParen(stmt, openIdx);
  if (closeIdx < 0) {
    warn(`${fileLabel}: table ${tableName}: unbalanced parentheses, skipped`);
    return null;
  }
  if (seenTables.has(tableName)) {
    stats.tablesSkippedDup += 1;
    warn(`${fileLabel}: duplicate CREATE TABLE ${tableName} skipped (first occurrence kept)`);
    return null;
  }
  seenTables.add(tableName);

  const body = stmt.slice(openIdx + 1, closeIdx);
  const tail = stmt.slice(closeIdx + 1).trim();
  if (tail !== '') {
    // Table options: ENGINE / CHARSET / COLLATE / ROW_FORMAT / AUTO_INCREMENT=n
    // / COMMENT / etc. — stripped by design; flag anything unrecognised.
    const knownTail = /^(ENGINE\s*=\s*\w+\s*)?(DEFAULT\s+)?(CHARSET\s*=\s*\w+\s*)?(COLLATE\s*=\s*\w+\s*)?(ROW_FORMAT\s*=\s*\w+\s*)?(AUTO_INCREMENT\s*=\s*\d+\s*)?(COMMENT\s*=\s*('(?:[^']|'')*'|"(?:[^"]*)")\s*)?$/i;
    if (!knownTail.test(tail.replace(/;$/, ''))) {
      warn(`${fileLabel}: table ${tableName}: unrecognised table options stripped: ${tail}`);
    }
    stats.tableOptionsStripped += 1;
  }

  const items = splitTopLevel(body);
  const outCols = [];
  const outConstraints = [];
  const indexes = []; // { name, unique, cols, source }
  let pkColumns = null; // from PRIMARY KEY (cols) line
  const columnResults = [];
  let hasOnUpdateCol = null; // column name (non-updated_at triggers a warning)

  for (const item of items) {
    const t = item.trim();
    if (/^PRIMARY\s+KEY\s*\(/i.test(t)) {
      const m = t.match(/^PRIMARY\s+KEY\s*\(([^)]*)\)/i);
      pkColumns = m[1].split(',').map((c) => stripBackticks(c.trim())).filter(Boolean);
      // Kept inline below unless it is the single AUTO_INCREMENT id column
      // (handled after all columns are converted).
      outConstraints.push({ kind: 'pk', sql: t });
      continue;
    }
    if (/^CONSTRAINT\s+(`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s+UNIQUE\s*\(/i.test(t)
      || /^UNIQUE\s+KEY\s+/i.test(t)
      || /^UNIQUE\s+INDEX\s+/i.test(t)
      || /^UNIQUE\s*\(/i.test(t)) {
      const m = t.match(/(?:UNIQUE\s+(?:KEY|INDEX)\s+)?(`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)?\s*\(([^)]*)\)/i);
      // For UNIQUE KEY name (cols): name is the token after KEY.
      const named = t.match(/UNIQUE\s+(?:KEY|INDEX)\s+(`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\(([^)]*)\)/i);
      const cols = named ? named[2] : (m ? m[2] : '');
      const name = named ? stripBackticks(named[1]) : null;
      const colList = cols.split(',').map((c) => stripBackticks(c.trim())).filter(Boolean);
      indexes.push({ name, unique: true, cols: colList, source: 'unique-key' });
      stats.uniqueIndexesExtracted += 1;
      continue;
    }
    if (/^(KEY|INDEX)\s+/i.test(t)) {
      const m = t.match(/^(?:KEY|INDEX)\s+(`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\(([^)]*)\)/i);
      if (!m) { warn(`${fileLabel}: table ${tableName}: could not parse index line: ${t}`); continue; }
      const colList = m[2].split(',').map((c) => stripBackticks(c.trim())).filter(Boolean);
      indexes.push({ name: stripBackticks(m[1]), unique: false, cols: colList, source: 'key' });
      stats.plainIndexesExtracted += 1;
      continue;
    }
    if (/^(FULLTEXT|SPATIAL)\s+(KEY|INDEX)/i.test(t)) {
      warn(`${fileLabel}: table ${tableName}: FULLTEXT/SPATIAL index dropped (no SQLite equivalent): ${t}`);
      stats.indexesDropped += 1;
      continue;
    }
    if (/^CONSTRAINT\s+/i.test(t) || /^FOREIGN\s+KEY\s*\(/i.test(t)) {
      // FOREIGN KEY ... REFERENCES ... ON DELETE ... ON UPDATE ... kept inline.
      outConstraints.push({ kind: 'fk', sql: t });
      stats.fksKept += 1;
      continue;
    }
    if (/^CHECK\s*\(/i.test(t) || /^CONSTRAINT\s+(`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s+CHECK\s*\(/i.test(t)) {
      if (MYSQL_ONLY_FUNCS.test(t)) {
        warn(`${fileLabel}: table ${tableName}: table-level CHECK uses a MySQL-only function, dropped: ${t}`);
        stats.checksDropped += 1;
      } else {
        outConstraints.push({ kind: 'check', sql: t });
        stats.checksKept += 1;
      }
      continue;
    }
    // Otherwise: a column definition.
    const col = convertColumn(t, tableName, stats, (msg) => warn(`${fileLabel}: ${msg}`));
    columnResults.push(col);
    outCols.push(col);
    if (col.hasOnUpdate) {
      if (col.name !== 'updated_at') {
        warn(`${fileLabel}: table ${tableName}: ON UPDATE CURRENT_TIMESTAMP on non-updated_at column ${col.name}; trigger still refreshes updated_at only`);
      }
      hasOnUpdateCol = col.name;
    }
  }

  // Resolve AUTO_INCREMENT / PRIMARY KEY interplay.
  const autoCols = columnResults.filter((c) => c.isAutoIncrement);
  for (const c of autoCols) {
    const isSolePk = (c.isPrimaryKey && !pkColumns)
      || (pkColumns && pkColumns.length === 1 && pkColumns[0] === c.name && !c.isPrimaryKey);
    if (!isSolePk) {
      warn(`${fileLabel}: table ${tableName}: AUTO_INCREMENT on column ${c.name} which is not the sole PRIMARY KEY — AUTOINCREMENT dropped, kept as plain INTEGER`);
      stats.autoIncrementDropped += 1;
      // Remove the AUTOINCREMENT token from the emitted column SQL.
      c.sql = c.sql.replace(/\s+AUTOINCREMENT\b/i, '');
    }
  }
  // If the id column became INTEGER PRIMARY KEY AUTOINCREMENT via a separate
  // PRIMARY KEY (id) line, drop that line (SQLite forbids two PKs).
  let pkLineKept = true;
  if (pkColumns && pkColumns.length === 1) {
    const pkCol = columnResults.find((c) => c.name === pkColumns[0]);
    if (pkCol && pkCol.isAutoIncrement && !pkCol.isPrimaryKey) {
      pkLineKept = false;
      // Merge the PK into the column definition.
      pkCol.sql = pkCol.sql.replace(/^(\S+\s+INTEGER)(\s+AUTOINCREMENT)?/, '$1 PRIMARY KEY AUTOINCREMENT');
      if (!/PRIMARY KEY AUTOINCREMENT/.test(pkCol.sql)) {
        pkCol.sql = pkCol.sql.replace(/^(\S+\s+INTEGER)/, '$1 PRIMARY KEY AUTOINCREMENT');
      }
    }
  }

  const tableLines = [];
  for (const c of outCols) tableLines.push(`  ${c.sql}`);
  for (const con of outConstraints) {
    if (con.kind === 'pk' && !pkLineKept) continue;
    tableLines.push(`  ${con.sql}`);
  }
  // Inline column UNIQUEs become named unique indexes (deduped against the
  // named UNIQUE KEYs extracted above: same column set -> keep named only).
  for (const c of columnResults) {
    if (!c.isUniqueInline) continue;
    const alreadyCovered = indexes.some((ix) => ix.unique
      && ix.cols.length === 1 && ix.cols[0] === c.name);
    if (alreadyCovered) {
      stats.inlineUniquesDeduped += 1;
      continue;
    }
    const idxName = `${tableName}_${c.name}_unique`;
    indexes.push({ name: idxName, unique: true, cols: [c.name], source: 'inline-unique' });
    stats.inlineUniquesConverted += 1;
  }

  const createSql = `CREATE TABLE IF NOT EXISTS ${rawTable} (\n${tableLines.join(',\n')}\n);`;
  const after = [];
  for (const ix of indexes) {
    let idxName = ix.name;
    if (!idxName) {
      idxName = `idx_${tableName}_${ix.cols.join('_')}`;
      warn(`${fileLabel}: table ${tableName}: unnamed ${ix.unique ? 'UNIQUE' : ''} index auto-named ${idxName}`);
    }
    if (emittedIndexNames.has(idxName)) {
      const renamed = `${tableName}_${idxName}`;
      warn(`${fileLabel}: table ${tableName}: index name ${idxName} already used by another table, renamed to ${renamed}`);
      idxName = renamed;
      stats.indexesRenamed += 1;
    }
    emittedIndexNames.add(idxName);
    const colSql = ix.cols.map((c) => (c.startsWith('`') ? c : `"${c}"`)).join(', ');
    // IF NOT EXISTS: the whole file must be safely re-runnable (migrate.js
    // re-applies the schema each boot, as it does for MySQL). Plain
    // CREATE INDEX / CREATE TRIGGER would fail a second run with
    // "index <name> already exists" / "trigger <name> already exists".
    after.push(ix.unique
      ? `CREATE UNIQUE INDEX IF NOT EXISTS ${idxName} ON ${rawTable} (${colSql});`
      : `CREATE INDEX IF NOT EXISTS ${idxName} ON ${rawTable} (${colSql});`);
  }

  let triggerSql = null;
  if (hasOnUpdateCol) {
    triggerSql = `CREATE TRIGGER IF NOT EXISTS trg_${tableName}_updated_at AFTER UPDATE ON ${rawTable} FOR EACH ROW BEGIN\n`
      + `  UPDATE ${rawTable} SET updated_at = datetime('now') WHERE rowid = NEW.rowid;\n`
      + 'END;';
    stats.triggersGenerated += 1;
  }

  stats.tablesCreated += 1;
  return { tableName, createSql, after, triggerSql };
}

// ---------------------------------------------------------------------------
// INSERT conversion
// ---------------------------------------------------------------------------

function convertInsert(stmt, stats) {
  let s = stmt;
  s = s.replace(/^INSERT\s+IGNORE\s+INTO\b/i, 'INSERT OR IGNORE INTO');
  s = s.replace(/\bFROM\s+DUAL\b/gi, '');
  s = s.replace(/\bNOW\(\)/gi, "datetime('now')");
  stats.insertsConverted += 1;
  return s;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const inputs = [];
  let out = DEFAULT_OUTPUT;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) { out = path.resolve(argv[i + 1]); i += 1; }
    else if (argv[i].startsWith('--out=')) { out = path.resolve(argv[i].slice('--out='.length)); }
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node convert-schema-to-sqlite.mjs [--out <path>] [input.sql ...]');
      process.exit(0);
    } else { inputs.push(path.resolve(argv[i])); }
  }
  return { inputs: inputs.length ? inputs : DEFAULT_INPUTS, out };
}

// Split leading `--` / `/* */` comments off a statement. The statement
// splitter keeps section-header comments attached to the following
// statement, so classification must look past them.
function splitLeadingComments(sql) {
  let rest = sql;
  let comments = '';
  for (;;) {
    const lineComment = rest.match(/^\s*(--[^\n]*(?:\n|$))/);
    if (lineComment) {
      comments += `${lineComment[1].trimEnd()}\n`;
      rest = rest.slice(lineComment[0].length);
      continue;
    }
    const blockComment = rest.match(/^\s*(\/\*[\s\S]*?\*\/\s*)/);
    if (blockComment) {
      comments += `${blockComment[1].trim()}\n`;
      rest = rest.slice(blockComment[0].length);
      continue;
    }
    break;
  }
  return { comments: comments.trimEnd(), body: rest.trim() };
}

function main() {
  const { inputs, out } = parseArgs(process.argv.slice(2));
  const stats = {
    tablesCreated: 0,
    tablesSkippedDup: 0,
    columns: 0,
    decimalToNumeric: 0,
    enumsConverted: 0,
    uniqueIndexesExtracted: 0,
    plainIndexesExtracted: 0,
    inlineUniquesConverted: 0,
    inlineUniquesDeduped: 0,
    fksKept: 0,
    triggersGenerated: 0,
    insertsConverted: 0,
    insertsSkippedDup: 0,
    tableOptionsStripped: 0,
    setStatementsDropped: 0,
    checksKept: 0,
    checksDropped: 0,
    defaultsDropped: 0,
    indexesDropped: 0,
    indexesRenamed: 0,
    autoIncrementDropped: 0,
    unparsedDropped: 0,
  };
  const warnings = [];
  const warn = (msg) => warnings.push(msg);

  const seenTables = new Set();
  const emittedIndexNames = new Set();
  const seenInserts = new Set();
  const outChunks = [];

  outChunks.push('-- Karobar-App SQLite schema — generated from the MySQL schema files.');
  outChunks.push('-- Generator: server/scripts/convert-schema-to-sqlite.mjs (re-run it to regenerate; do not hand-edit).');
  outChunks.push('-- Sources: schema.sql, schema-p3-accounting.sql, schema-p3-hr-orders.sql,');
  outChunks.push('--   schema-p3-ops.sql, trade-schemes-migration.sql (duplicates across files skipped).');
  outChunks.push('-- Money: DECIMAL(m,n) -> NUMERIC(m,n) (Malik: 2 decimals are fine).');
  outChunks.push('-- Notes: ENUM -> TEXT + CHECK; ON UPDATE CURRENT_TIMESTAMP -> trg_<table>_updated_at;');
  outChunks.push('--   UNIQUE KEY / KEY extracted to CREATE [UNIQUE] INDEX IF NOT EXISTS; inline UNIQUE -> named unique index.');
  outChunks.push('');
  outChunks.push('PRAGMA foreign_keys = ON;');
  outChunks.push('');

  for (const input of inputs) {
    const fileLabel = `${path.basename(input)}`;
    let script;
    try {
      script = fs.readFileSync(input, 'utf8');
    } catch (err) {
      console.error(`Cannot read ${input}: ${err.message}`);
      process.exit(1);
    }
    const stmts = splitStatements(script);
    for (const { sql } of stmts) {
      const { comments: leadingComments, body } = splitLeadingComments(sql.trim());
      const trimmed = body;
      if (trimmed === '') {
        // Pure comment block (section header / file header) — keep it.
        if (leadingComments) outChunks.push(leadingComments);
        continue;
      }
      if (/^SET\s+/i.test(trimmed)) {
        stats.setStatementsDropped += 1;
        warn(`${fileLabel}: SET statement dropped (no SQLite equivalent): ${trimmed.slice(0, 80)}`);
        continue;
      }
      if (/^CREATE\s+TABLE\b/i.test(trimmed)) {
        const converted = convertCreateTable(trimmed, fileLabel, stats, warn, seenTables, emittedIndexNames);
        if (!converted) continue;
        if (leadingComments) outChunks.push(leadingComments);
        outChunks.push(`-- ---------- ${converted.tableName} (from ${fileLabel}) ----------`);
        outChunks.push(converted.createSql);
        for (const ix of converted.after) outChunks.push(ix);
        if (converted.triggerSql) outChunks.push(converted.triggerSql);
        outChunks.push('');
        continue;
      }
      if (/^INSERT\b/i.test(trimmed)) {
        const normalized = trimmed.replace(/\s+/g, ' ');
        if (seenInserts.has(normalized)) {
          stats.insertsSkippedDup += 1;
          continue;
        }
        seenInserts.add(normalized);
        if (leadingComments) outChunks.push(leadingComments);
        outChunks.push(`${convertInsert(trimmed, stats)};`);
        outChunks.push('');
        continue;
      }
      warn(`${fileLabel}: unhandled statement type, emitted unchanged: ${trimmed.slice(0, 120)}`);
      if (leadingComments) outChunks.push(leadingComments);
      outChunks.push(`${trimmed};`);
      outChunks.push('');
    }
  }

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${outChunks.join('\n')}\n`, 'utf8');

  const summary = { output: out, inputs: inputs.map((p) => path.basename(p)), ...stats, warnings };
  console.log(JSON.stringify(summary, null, 2));
}

main();

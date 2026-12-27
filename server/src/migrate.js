// Run schema.sql against the karobar database.
//
// Two drivers (DB_DRIVER env, default 'sqlite' on the `sqlite` branch):
// - mysql: the original MySQL path (create DB, apply schema.sql, migrations).
// - sqlite: open/create the SQLite file (SQLITE_PATH, default
//   server/karobar.sqlite), apply schema.sqlite.sql, then the ported
//   migrations in server/migrations-sqlite/*.sql, idempotently.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// OPTIMIZATION (migrate stamp, 2026-12-04): re-applying the whole schema +
// all migrations + a full foreign_key_check on every migrate run cost
// ~2.5 s cold / ~0.3 s warm, ~90% of it the FK check — and migrate runs at
// install/upgrade time, not at server boot (npm start does not migrate).
// The migrator therefore stamps the DB with a SHA-256 of everything that
// determines the desired schema state; a matching stamp skips the slow
// path (~0.05-0.1 s). A mismatch (or --force) runs today's slow path with
// the FK check and re-stamps at the end. --verify runs the FK check even
// on a stamp match (periodic verification — the fast path cannot catch
// data-level violations introduced by bugs or hand edits).
// Bump MIGRATOR_VERSION when migrate.js's own apply logic changes in a way
// that must re-run even though the schema/migration files are unchanged.
const MIGRATOR_VERSION = 1;
const SCHEMA_STAMP_KEY = 'schema_stamp';

function computeSchemaStamp(driver) {
  const hash = crypto.createHash('sha256');
  hash.update('migrator-version=' + MIGRATOR_VERSION + '\n');
  const schemaFile = driver === 'mysql' ? 'schema.sql' : 'schema.sqlite.sql';
  hash.update(fs.readFileSync(path.join(__dirname, '..', schemaFile)));
  const migDir = path.join(__dirname, '..', driver === 'mysql' ? 'migrations' : 'migrations-sqlite');
  if (fs.existsSync(migDir)) {
    for (const file of fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort()) {
      hash.update('\n-- migration: ' + file + '\n');
      hash.update(fs.readFileSync(path.join(migDir, file)));
    }
  }
  return hash.digest('hex');
}

const DRIVER = (process.env.DB_DRIVER || 'sqlite').toLowerCase();
const SQLITE_PATH =
  process.env.SQLITE_PATH || path.join(__dirname, '..', 'karobar.sqlite');

async function mainMysql() {
  const mysql = require('mysql2/promise');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    socketPath: process.env.DB_SOCKET || undefined,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true,
    // MySQL 8 caching_sha2_password needs the server RSA public key after
    // a restart (empty auth cache). Allow retrieval over this localhost
    // connection — see src/db.js for the reasoning.
    allowPublicKeyRetrieval: true,
  });
  await conn.query(`CREATE DATABASE IF NOT EXISTS \`${process.env.DB_NAME || 'karobar'}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await conn.changeUser({ database: process.env.DB_NAME || 'karobar' });
  // Migrate stamp (see the header comment): skip the slow path when the
  // desired schema state is unchanged. schema_meta is created by the
  // migrator itself, so stamping works on DBs created before stamping.
  const stamp = computeSchemaStamp('mysql');
  const force = process.argv.includes('--force');
  await conn.query('CREATE TABLE IF NOT EXISTS schema_meta (`key` VARCHAR(64) PRIMARY KEY, `value` TEXT NOT NULL)');
  const [stampRows] = await conn.query('SELECT `value` FROM schema_meta WHERE `key` = ?', [SCHEMA_STAMP_KEY]);
  if (!force && stampRows.length && stampRows[0].value === stamp) {
    console.log(`schema stamp matches (${stamp.slice(0, 12)}…); skipping schema + migrations`);
    await conn.end();
    return;
  }
  // Apply schema statement-by-statement ignoring idempotent
  // "already exists" errors: schema.sql contains standalone
  // CREATE INDEX statements (MySQL has no CREATE INDEX IF NOT EXISTS),
  // so a bulk re-apply on an existing DB (any upgrade where the stamp
  // changed) died with ER_DUP_KEYNAME. Verified on MySQL 8.0.46.
  for (const stmt of splitSqlStatements(sql)) {
    try {
      await conn.query(stmt);
    } catch (err) {
      if ([1050, 1060, 1061, 1091, 1304, 1826].includes(err.errno)) continue;
      throw new Error(`schema.sql failed: ${err.message}`);
    }
  }

  // Apply incremental SQL migrations in server/migrations/*.sql idempotently.
  const migDir = path.join(__dirname, '..', 'migrations');
  if (fs.existsSync(migDir)) {
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const raw = fs.readFileSync(path.join(migDir, file), 'utf8');
      const stmts = splitSqlStatements(raw);
      for (const stmt of stmts) {
        try {
          await conn.query(stmt);
        } catch (err) {
          // Ignore idempotent "already exists" errors (duplicate column/key/table/proc/FK name 1826)
          // and 1091 "can't DROP index; check it exists" so DROP INDEX
          // migrations (perf Batch 4) re-run cleanly on fresh schemas
          // where the index was never created.
          if ([1050, 1060, 1061, 1091, 1304, 1826].includes(err.errno)) continue;
          throw new Error(`Migration ${file} failed: ${err.message}`);
        }
      }
    }
  }

  const [rows] = await conn.query(
    "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ?",
    [process.env.DB_NAME || 'karobar']
  );
  console.log(`schema applied, ${rows[0].n} tables in ${process.env.DB_NAME || 'karobar'}`);
  // Stamp last, after everything succeeded: a crash midway leaves no
  // stamp, so the next run re-applies (idempotent). The migrator is
  // autocommit throughout, so the stamp is not transactional with the
  // schema apply — it only ever claims a state that fully applied.
  await conn.query(
    'INSERT INTO schema_meta (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)',
    [SCHEMA_STAMP_KEY, stamp]
  );
  await conn.end();
}

function mainSqlite() {
  const { DatabaseSync } = require('node:sqlite');
  const dir = path.dirname(SQLITE_PATH);
  if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(SQLITE_PATH);
  // Migrate stamp (see the header comment): skip the slow path when the
  // desired schema state is unchanged. schema_meta is created by the
  // migrator itself, so stamping works on DBs created before stamping.
  const stamp = computeSchemaStamp('sqlite');
  const force = process.argv.includes('--force');
  const verify = process.argv.includes('--verify');
  db.exec('CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const stampRow = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(SCHEMA_STAMP_KEY);
  if (!force && stampRow && stampRow.value === stamp) {
    if (verify) {
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) console.warn(`WARNING: ${violations.length} foreign-key violations (stamp matched)`);
      else console.log(`schema stamp matches (${stamp.slice(0, 12)}…); FK check clean, nothing to apply`);
    } else {
      console.log(`schema stamp matches (${stamp.slice(0, 12)}…); skipping schema + migrations + FK check`);
    }
    db.close();
    return;
  }
  // Run DDL with FK enforcement off (tables may reference tables created
  // later in the file); the app's connections enforce FKs at runtime.
  db.exec('PRAGMA foreign_keys = OFF');
  const schemaPath = path.join(__dirname, '..', 'schema.sqlite.sql');
  const schema = fs.readFileSync(schemaPath, 'utf8');
  try {
    db.exec(schema);
  } catch (err) {
    // SQ4-BUG-01: a CREATE INDEX in the schema can reference a column that
    // only a later migration adds (sale_invoices.idempotency_key). The single
    // exec aborts on that statement, so re-apply statement-by-statement,
    // skipping just those index statements — the migration creates the index
    // itself once the column exists. Any other failure still throws.
    if (!/no such column/i.test(err.message)) throw err;
    console.log(`schema bulk apply hit "${err.message}"; retrying statement-by-statement (index-only skips)`);
    for (const stmt of splitSqlStatements(schema)) {
      try {
        db.exec(stmt);
      } catch (e2) {
        if (/^CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(stmt) && /no such column/i.test(e2.message)) {
          console.log(`  skipped (column arrives via migration): ${stmt.split('\n')[0].slice(0, 120)}`);
          continue;
        }
        throw new Error(`schema.sqlite.sql failed: ${e2.message}`);
      }
    }
  }
  console.log(`schema.sqlite.sql applied to ${SQLITE_PATH}`);

  // Ported incremental migrations, idempotently. SQLite's "already exists"
  // errors are matched by message (there are no MySQL errnos here).
  const migDir = path.join(__dirname, '..', 'migrations-sqlite');
  if (fs.existsSync(migDir)) {
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const raw = fs.readFileSync(path.join(migDir, file), 'utf8');
      const stmts = splitSqlStatements(raw);
      for (const stmt of stmts) {
        try {
          db.exec(stmt);
        } catch (err) {
          if (/already exists|duplicate column name/i.test(err.message)) continue;
          throw new Error(`Migration ${file} failed: ${err.message}`);
        }
      }
      console.log(`migration ${file} applied`);
    }
  }

  db.exec('PRAGMA foreign_keys = ON');
  const violations = db
    .prepare('PRAGMA foreign_key_check')
    .all();
  if (violations.length) {
    console.warn(`WARNING: ${violations.length} foreign-key violations in fresh schema (should be 0)`);
  }
  const tables = db
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    )
    .get();
  console.log(`schema applied, ${tables.n} tables in ${SQLITE_PATH}`);
  // Stamp last, after everything succeeded: a crash midway leaves no
  // stamp, so the next run re-applies (idempotent). The migrator is
  // autocommit throughout, so the stamp is not transactional with the
  // schema apply — it only ever claims a state that fully applied.
  db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(SCHEMA_STAMP_KEY, stamp);
  db.close();
}

function splitSqlStatements(sql) {
  const lines = sql.split(/\r?\n/);
  const stmts = [];
  let delim = ';';
  let buf = '';
  // CREATE TRIGGER ... BEGIN ... END; blocks contain ';' inside the body —
  // do not split until the closing END; line.
  let inTrigger = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^DELIMITER\s+(\S+)/i.test(trimmed)) {
      const m = trimmed.match(/^DELIMITER\s+(\S+)/i);
      if (buf.trim()) { stmts.push(buf.trim()); buf = ''; }
      delim = m[1];
      continue;
    }
    if (trimmed.startsWith('--') || trimmed === '') continue;
    if (/^CREATE\s+TRIGGER\b/i.test(trimmed)) inTrigger = true;
    buf += line + '\n';
    if (inTrigger) {
      if (/^END\s*;?\s*$/.test(trimmed)) {
        const body = buf.trim();
        const cleaned = body.endsWith(';') ? body.slice(0, -1).trim() : body;
        if (cleaned) stmts.push(cleaned);
        buf = '';
        inTrigger = false;
      }
      continue;
    }
    if (trimmed.endsWith(delim)) {
      const body = buf.trim();
      const cleaned = body.slice(0, body.length - delim.length).trim();
      if (cleaned) stmts.push(cleaned);
      buf = '';
    }
  }
  if (buf.trim()) stmts.push(buf.trim());
  return stmts;
}

async function main() {
  if (DRIVER === 'mysql') return mainMysql();
  return mainSqlite();
}

main().catch((e) => { console.error(e); process.exit(1); });

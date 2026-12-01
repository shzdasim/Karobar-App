// Run schema.sql against the karobar MySQL DB.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

async function main() {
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
  await conn.query(sql);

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
          // Ignore idempotent "already exists" errors (duplicate column/key/table/proc).
          if ([1050, 1060, 1061, 1304].includes(err.errno)) continue;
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
  await conn.end();
}

function splitSqlStatements(sql) {
  const lines = sql.split(/\r?\n/);
  const stmts = [];
  let delim = ';';
  let buf = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^DELIMITER\s+(\S+)/i.test(trimmed)) {
      const m = trimmed.match(/^DELIMITER\s+(\S+)/i);
      if (buf.trim()) { stmts.push(buf.trim()); buf = ''; }
      delim = m[1];
      continue;
    }
    if (trimmed.startsWith('--') || trimmed === '') continue;
    buf += line + '\n';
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
main().catch((e) => { console.error(e); process.exit(1); });

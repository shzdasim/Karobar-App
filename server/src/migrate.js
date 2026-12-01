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
  const [rows] = await conn.query(
    "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ?",
    [process.env.DB_NAME || 'karobar']
  );
  console.log(`schema applied, ${rows[0].n} tables in ${process.env.DB_NAME || 'karobar'}`);
  await conn.end();
}
main().catch((e) => { console.error(e); process.exit(1); });

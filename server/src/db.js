// MySQL connection pool (mysql2/promise).
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  socketPath: process.env.DB_SOCKET || undefined,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'karobar',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  // MySQL 8 uses caching_sha2_password; after a server restart its auth
  // cache is empty and the client must fetch the server RSA public key to
  // encrypt the password. The driver refuses that over plain connections
  // by default — allow it. Safe here: this connects to localhost only,
  // where there is no network path for a key-substitution attack.
  allowPublicKeyRetrieval: true,
  // Return dates as strings (YYYY-MM-DD / YYYY-MM-DD HH:mm:ss) like Laravel does.
  dateStrings: true,
  // DECIMAL columns come back as strings by default in mysql2; keep that
  // (Laravel returns them as strings in JSON too when not cast).
});

module.exports = { pool };

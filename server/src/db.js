// Database driver selector: SQLite (built-in node:sqlite shim) or MySQL (mysql2).
// DB_DRIVER=sqlite (default on the `sqlite` branch) | mysql.
// The SQLite path is SQLITE_PATH (default server/karobar.sqlite).
// Everything else in the codebase keeps using `require('./db').pool` unchanged.
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const DRIVER = (process.env.DB_DRIVER || 'sqlite').toLowerCase();

module.exports = DRIVER === 'mysql' ? require('./db-mysql') : require('./db-sqlite');

// Report worker thread entry (Perf Batch 5 Lane 3).
// Runs the identical outstanding-aging code as the main thread, on
// its own READ-ONLY SQLite connection, so a heavy aging report
// cannot freeze counter product search on the main thread.
// Env must be set before requiring the db layer: read-only mode is
// honoured in db-sqlite.js openDb().
'use strict';

const { parentPort, workerData } = require('worker_threads');

process.env.DB_DRIVER = 'sqlite';
process.env.KAROBAR_SQLITE_READONLY = '1';
if (workerData && workerData.sqlitePath) {
  process.env.SQLITE_PATH = workerData.sqlitePath;
}

const { pool } = require('../db');
const aging = require('./outstandingAging')
  .createOutstandingAging((sql, params) => pool.query(sql, params));

parentPort.on('message', async (msg) => {
  try {
    const data = await aging.buildOutstandingAging({
      asOf: msg.asOf,
      agingBy: msg.agingBy,
    });
    parentPort.postMessage({ id: msg.id, ok: true, data });
  } catch (e) {
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      error: e && e.message ? e.message : String(e),
    });
  }
});

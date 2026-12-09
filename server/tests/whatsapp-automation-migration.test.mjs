// WhatsApp product-inquiry automation, Phase A — migration tests (node:test).
//
// Runs the REAL migrator (server/src/migrate.js) against a scratch SQLite
// DB and asserts the Phase A DDL landed: both new tables with every column
// and default, the two whatsapp_contacts pause columns, the
// settings.whatsapp_automation_enabled flag (default OFF), the queue UNIQUE
// constraint, and that a forced re-run is idempotent. No server boot, no
// seed, no real WhatsApp account — TEST data only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const TEST_RUN = `wa-automation-mig-${process.pid}`;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;

function runMigrate(args = []) {
  execFileSync('node', ['server/src/migrate.js', ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env },
    stdio: 'pipe',
  });
}

function openDb() {
  return new DatabaseSync(SQLITE_PATH);
}

function tableInfo(db, table) {
  return db.prepare('SELECT name, type, "notnull", dflt_value FROM pragma_table_info(?)').all(table);
}

function colMap(db, table) {
  return Object.fromEntries(tableInfo(db, table).map((c) => [c.name, c]));
}

function indexNames(db, table) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
    .all(table)
    .map((r) => r.name);
}

before(() => {
  runMigrate();
});

after(() => {
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('queue table: all columns with correct types and defaults', () => {
  const db = openDb();
  try {
    const cols = colMap(db, 'whatsapp_automation_queue');
    assert.deepEqual(Object.keys(cols).sort(), [
      'attempts', 'claimed_at', 'created_at', 'error', 'id', 'lease_token',
      'message_id', 'next_attempt_at', 'phone', 'provider_message_id',
      'shop_id', 'status', 'updated_at', 'worker_id',
    ]);
    const expected = {
      id: { type: 'INTEGER', notnull: 1 },
      shop_id: { type: 'INTEGER', notnull: 1, dflt_value: '1' },
      provider_message_id: { type: 'VARCHAR(128)', notnull: 1 },
      phone: { type: 'VARCHAR(32)', notnull: 1 },
      message_id: { type: 'INTEGER', notnull: 0 },
      status: { type: 'VARCHAR(16)', notnull: 1, dflt_value: "'pending'" },
      attempts: { type: 'INTEGER', notnull: 1, dflt_value: '0' },
      next_attempt_at: { type: 'DATETIME', notnull: 0 },
      lease_token: { type: 'VARCHAR(64)', notnull: 0 },
      claimed_at: { type: 'DATETIME', notnull: 0 },
      worker_id: { type: 'VARCHAR(64)', notnull: 0 },
      error: { type: 'TEXT', notnull: 0 },
      created_at: { type: 'DATETIME', notnull: 1, dflt_value: 'CURRENT_TIMESTAMP' },
      updated_at: { type: 'DATETIME', notnull: 1, dflt_value: 'CURRENT_TIMESTAMP' },
    };
    for (const [name, exp] of Object.entries(expected)) {
      assert.ok(cols[name], `missing column ${name}`);
      assert.equal(cols[name].type, exp.type, `${name} type`);
      assert.equal(cols[name].notnull, exp.notnull, `${name} notnull`);
      if (exp.dflt_value !== undefined) assert.equal(cols[name].dflt_value, exp.dflt_value, `${name} default`);
    }
    const idx = indexNames(db, 'whatsapp_automation_queue');
    assert.ok(idx.includes('whatsapp_automation_queue_shop_provider_unique'), 'unique index present');
    assert.ok(idx.includes('whatsapp_automation_queue_status_next_idx'), 'status/next index present');
    assert.ok(idx.includes('whatsapp_automation_queue_phone_idx'), 'phone index present');
  } finally {
    db.close();
  }
});

test('log table: all columns with correct types and defaults', () => {
  const db = openDb();
  try {
    const cols = colMap(db, 'whatsapp_automation_log');
    const expected = {
      id: { type: 'INTEGER', notnull: 1 },
      shop_id: { type: 'INTEGER', notnull: 1, dflt_value: '1' },
      provider_message_id: { type: 'VARCHAR(128)', notnull: 0 },
      phone: { type: 'VARCHAR(32)', notnull: 1 },
      incoming_message_id: { type: 'INTEGER', notnull: 0 },
      intent: { type: 'VARCHAR(32)', notnull: 0 },
      normalized_inquiry: { type: 'TEXT', notnull: 0 },
      matching_method: { type: 'VARCHAR(32)', notnull: 0 },
      candidate_product_ids: { type: 'TEXT', notnull: 0 },
      selected_product_id: { type: 'INTEGER', notnull: 0 },
      match_decision: { type: 'VARCHAR(32)', notnull: 0 },
      available_units: { type: 'INTEGER', notnull: 0 },
      available_packs: { type: 'INTEGER', notnull: 0 },
      requested_quantity: { type: 'INTEGER', notnull: 0 },
      requested_packs: { type: 'INTEGER', notnull: 0 },
      pack_size: { type: 'INTEGER', notnull: 0 },
      retail_unit_price: { type: 'DECIMAL(10,2)', notnull: 0 },
      retail_pack_price: { type: 'DECIMAL(10,2)', notnull: 0 },
      price_source: { type: 'VARCHAR(32)', notnull: 0 },
      automation_enabled: { type: 'INTEGER', notnull: 1, dflt_value: '0' },
      conversation_paused: { type: 'INTEGER', notnull: 1, dflt_value: '0' },
      decision: { type: 'VARCHAR(32)', notnull: 1 },
      queue_job_id: { type: 'INTEGER', notnull: 0 },
      outgoing_message_id: { type: 'INTEGER', notnull: 0 },
      processing_ms: { type: 'INTEGER', notnull: 0 },
      error_code: { type: 'VARCHAR(64)', notnull: 0 },
      error_message: { type: 'TEXT', notnull: 0 },
      created_at: { type: 'DATETIME', notnull: 1, dflt_value: 'CURRENT_TIMESTAMP' },
    };
    assert.equal(Object.keys(cols).length, Object.keys(expected).length, 'log column count');
    for (const [name, exp] of Object.entries(expected)) {
      assert.ok(cols[name], `missing column ${name}`);
      assert.equal(cols[name].type, exp.type, `${name} type`);
      assert.equal(cols[name].notnull, exp.notnull, `${name} notnull`);
      if (exp.dflt_value !== undefined) assert.equal(cols[name].dflt_value, exp.dflt_value, `${name} default`);
    }
    const idx = indexNames(db, 'whatsapp_automation_log');
    assert.ok(idx.includes('whatsapp_automation_log_phone_idx'), 'phone index present');
    assert.ok(idx.includes('whatsapp_automation_log_provider_idx'), 'provider index present');
    assert.ok(idx.includes('whatsapp_automation_log_created_idx'), 'created index present');
  } finally {
    db.close();
  }
});

test('contacts pause columns + settings flag default OFF (0)', () => {
  const db = openDb();
  try {
    const contacts = colMap(db, 'whatsapp_contacts');
    assert.equal(contacts.automation_paused.type, 'INTEGER');
    assert.equal(contacts.automation_paused.notnull, 1);
    assert.equal(contacts.automation_paused.dflt_value, '0');
    assert.equal(contacts.automation_paused_at.type, 'DATETIME');
    assert.equal(contacts.automation_paused_at.notnull, 0);
    assert.equal(contacts.automation_paused_at.dflt_value, null);

    const settings = colMap(db, 'settings');
    assert.equal(settings.whatsapp_automation_enabled.type, 'INTEGER');
    assert.equal(settings.whatsapp_automation_enabled.notnull, 1);
    assert.equal(settings.whatsapp_automation_enabled.dflt_value, '0');

    // Defaults on real inserts.
    db.exec('INSERT INTO settings (id) VALUES (1)');
    assert.equal(
      db.prepare('SELECT whatsapp_automation_enabled FROM settings WHERE id = 1').get().whatsapp_automation_enabled,
      0,
      'flag defaults to 0 (OFF)'
    );
    db.exec("INSERT INTO whatsapp_contacts (shop_id, phone) VALUES (1, '923001234567')");
    // node:sqlite rows are null-prototype objects: compare field by field.
    const contact = db.prepare('SELECT automation_paused, automation_paused_at FROM whatsapp_contacts WHERE phone = ?').get('923001234567');
    assert.equal(contact.automation_paused, 0);
    assert.equal(contact.automation_paused_at, null);
    db.exec("INSERT INTO whatsapp_automation_queue (provider_message_id, phone) VALUES ('PM-TEST-1', '923001234567')");
    const job = db.prepare('SELECT status, attempts, shop_id FROM whatsapp_automation_queue WHERE provider_message_id = ?').get('PM-TEST-1');
    assert.equal(job.status, 'pending');
    assert.equal(job.attempts, 0);
    assert.equal(job.shop_id, 1);
    db.exec("INSERT INTO whatsapp_automation_log (phone, decision) VALUES ('923001234567', 'replied')");
    const logRow = db.prepare('SELECT automation_enabled, conversation_paused, shop_id FROM whatsapp_automation_log WHERE phone = ?').get('923001234567');
    assert.equal(logRow.automation_enabled, 0);
    assert.equal(logRow.conversation_paused, 0);
    assert.equal(logRow.shop_id, 1);
  } finally {
    db.close();
  }
});

test('queue UNIQUE (shop_id, provider_message_id) enforced', () => {
  const db = openDb();
  try {
    db.exec("INSERT INTO whatsapp_automation_queue (provider_message_id, phone) VALUES ('PM-TEST-2', '923001234567')");
    assert.throws(
      () => db.exec("INSERT INTO whatsapp_automation_queue (provider_message_id, phone) VALUES ('PM-TEST-2', '923001234567')"),
      /UNIQUE constraint failed/
    );
    // Same provider id under a different shop is a different job.
    db.exec("INSERT INTO whatsapp_automation_queue (shop_id, provider_message_id, phone) VALUES (2, 'PM-TEST-2', '923001234567')");
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM whatsapp_automation_queue WHERE provider_message_id = ?').get('PM-TEST-2').n,
      2
    );
  } finally {
    db.close();
  }
});

test('idempotent re-run: migrate --force succeeds, schema unchanged', () => {
  const beforeDb = openDb();
  let beforeCols;
  try {
    beforeCols = {
      queue: tableInfo(beforeDb, 'whatsapp_automation_queue'),
      log: tableInfo(beforeDb, 'whatsapp_automation_log'),
    };
  } finally {
    beforeDb.close();
  }
  assert.doesNotThrow(() => runMigrate(['--force']), 'forced re-run must succeed (no duplicate-column failure)');
  const db = openDb();
  try {
    assert.deepEqual(tableInfo(db, 'whatsapp_automation_queue'), beforeCols.queue, 'queue columns unchanged by re-run');
    assert.deepEqual(tableInfo(db, 'whatsapp_automation_log'), beforeCols.log, 'log columns unchanged by re-run');
    // Rows inserted by earlier tests survived the re-run untouched.
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM whatsapp_automation_queue').get().n,
      3,
      'queue rows preserved across re-run'
    );
  } finally {
    db.close();
  }
});

test('settings route wires the flag (allow-list + boolean coercion, not a secret)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server', 'src', 'routes', 'settings.js'), 'utf8');
  assert.ok(src.includes("'whatsapp_automation_enabled'"), 'flag named in settings.js');
  const allowed = src.match(/const allowed = \[([\s\S]*?)\];/);
  assert.ok(allowed && allowed[1].includes("'whatsapp_automation_enabled'"), 'flag in POST allow-list');
  const bools = src.match(/const boolFields = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(bools && bools[1].includes("'whatsapp_automation_enabled'"), 'flag in boolFields (0/1 coercion)');
  const secrets = src.match(/const SECRET_FIELDS = \[([\s\S]*?)\];/);
  assert.ok(secrets && !secrets[1].includes('whatsapp_automation_enabled'), 'flag is NOT masked as a secret');
});

// WhatsApp pending product-variant selections — store tests
// (Phase 2.1 Phase B2.2-variant).
//
// Direct-pool tests (no server boot, no real WhatsApp): the selection
// store runs against a scratch SQLite DB (the B2.2 migration is applied
// by the REAL migrator in before()), with fake product IDs. No real
// messages are ever sent. TEST data only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEST_RUN = `wa-pending-sel-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const sel = require('../src/services/whatsappPendingSelection');

const A = '923001111111';
const B = '923002222222';

let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(3000000 + phoneSeq)}`;
}

const NOW = 1700000000;
const IDS = [101, 102, 103];
const LINES = ['1. NOVIDAT SUSPENTION 125 5ML60ML', '2. NOVIDAT SUSPENTION 250 5ML60ML', '3. NOVIDAT TABLET 500MG (Pack of 10)'];

async function q(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function create(phone, overrides = {}, now = NOW) {
  await sel.createSelection(pool, phone, {
    productIds: IDS,
    displayLines: LINES,
    inquiry: 'novidat',
    matchedQuery: 'novidat',
    requestedQuantity: null,
    requestedUnit: null,
    requestedUnitWord: null,
    totalCandidates: 3,
    ...overrides,
  }, now);
}

async function rawRow(phone) {
  const rows = await q('SELECT * FROM whatsapp_pending_selections WHERE shop_id = 1 AND phone = ?', [phone]);
  return rows[0] || null;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  // The B2.2 migration runs through the REAL migrator above (fresh DB,
  // no stamp) — the selection table must already exist here.
  const tables = await q("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'whatsapp_pending_selections'");
  assert.equal(tables.length, 1, 'B2.2 migration must create whatsapp_pending_selections via migrate.js');
});

after(async () => {
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// Migration (fresh DB, real migrator)
// ---------------------------------------------------------------------------

test('B2.2 migration: selection table + indexes exist on a fresh DB, re-run is idempotent', async () => {
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), `wa-sel-b22-mig-${process.pid}-`));
  const migPath = path.join(migDir, 'karobar.sqlite');
  try {
    execFileSync('node', ['server/src/migrate.js'], {
      cwd: REPO_ROOT,
      env: { ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH: migPath },
      stdio: 'pipe',
    });
    const db = new DatabaseSync(migPath);
    try {
      const cols = Object.fromEntries(
        db.prepare('SELECT name, type, "notnull", dflt_value FROM pragma_table_info(?)').all('whatsapp_pending_selections')
          .map((c) => [c.name, c]),
      );
      assert.deepEqual(Object.keys(cols).sort(), [
        'created_at', 'display_lines', 'expires_at', 'inquiry', 'list_message_id',
        'listed_at', 'matched_query', 'phone', 'product_ids',
        'requested_quantity', 'requested_unit', 'requested_unit_word',
        'reserved_at', 'reserved_by',
        'shop_id', 'status', 'total_candidates', 'updated_at',
      ]);
      assert.equal(cols.shop_id.type, 'INTEGER');
      assert.equal(cols.phone.type, 'VARCHAR(32)');
      assert.equal(cols.product_ids.type, 'TEXT');
      assert.equal(cols.display_lines.type, 'TEXT');
      assert.equal(cols.inquiry.type, 'TEXT');
      assert.equal(cols.matched_query.type, 'VARCHAR(255)');
      assert.equal(cols.requested_quantity.type, 'INTEGER');
      assert.equal(cols.requested_unit.type, 'VARCHAR(16)');
      assert.equal(cols.requested_unit_word.type, 'VARCHAR(32)');
      assert.equal(cols.total_candidates.type, 'INTEGER');
      assert.equal(cols.total_candidates.dflt_value, '0');
      assert.equal(cols.list_message_id.type, 'INTEGER');
      assert.equal(cols.reserved_by.type, 'VARCHAR(64)');
      assert.equal(cols.reserved_at.type, 'INTEGER');
      assert.equal(cols.status.type, 'VARCHAR(16)');
      assert.equal(cols.status.dflt_value, "'pending'");
      assert.equal(cols.listed_at.type, 'INTEGER');
      assert.equal(cols.expires_at.type, 'INTEGER');
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'whatsapp_pending_selections'").all().map((r) => r.name);
      assert.ok(idx.includes('whatsapp_pending_selections_expires_idx'), 'expiry index present');
      assert.ok(idx.includes('whatsapp_pending_selections_status_idx'), 'status index present');
      // Composite PK (shop_id, phone): a second row for the same phone
      // under the same shop must violate the PK.
      db.exec("INSERT INTO whatsapp_pending_selections (phone, product_ids, display_lines, inquiry, listed_at, expires_at) VALUES ('923001234567', '[1]', '[\"1. X\"]', 'x', 1700000000, 1700000900)");
      assert.throws(
        () => db.exec("INSERT INTO whatsapp_pending_selections (phone, product_ids, display_lines, inquiry, listed_at, expires_at) VALUES ('923001234567', '[2]', '[\"1. Y\"]', 'y', 1700000000, 1700000900)"),
        /UNIQUE constraint failed|PRIMARY KEY/,
      );
      // Forced re-run is idempotent and preserves the row.
      assert.doesNotThrow(() => execFileSync('node', ['server/src/migrate.js', '--force'], {
        cwd: REPO_ROOT,
        env: { ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH: migPath },
        stdio: 'pipe',
      }), 'forced re-run must succeed');
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM whatsapp_pending_selections').get().n,
        1, 'selection row preserved across re-run',
      );
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Store: create / read / TTL
// ---------------------------------------------------------------------------

test('create + get round-trip preserves every field, expiry is listed_at + 900', async () => {
  const phone = freshPhone();
  await create(phone, { requestedQuantity: 2, requestedUnit: 'pack', requestedUnitWord: 'packs', totalCandidates: 6 }, NOW);
  const row = await sel.getSelection(pool, phone, NOW + 10);
  assert.ok(row, 'row must be readable while live');
  assert.deepEqual(row.product_ids, IDS);
  assert.deepEqual(row.display_lines, LINES);
  assert.equal(row.inquiry, 'novidat');
  assert.equal(row.matched_query, 'novidat');
  assert.equal(row.requested_quantity, 2);
  assert.equal(row.requested_unit, 'pack');
  assert.equal(row.requested_unit_word, 'packs');
  assert.equal(row.total_candidates, 6);
  assert.equal(row.list_message_id, null);
  assert.equal(row.status, 'pending');
  assert.equal(row.listed_at, NOW);
  assert.equal(row.expires_at, NOW + 900, 'fixed 15-minute TTL from creation');
});

test('fixed TTL: live at +10 min, expired at +16 min, expired reply survives within retention', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  const live = await sel.getSelection(pool, phone, NOW + 600);
  assert.ok(live, 'live 10 minutes after the list');
  assert.equal(live.status, 'pending');
  assert.equal(live.expires_at, NOW + 900, 'expiry unchanged by reads');
  const expired = await sel.getSelection(pool, phone, NOW + 960);
  assert.ok(expired, 'row is still returned after expiry, as expired');
  assert.equal(expired.status, 'expired');
  assert.equal(expired.expires_at, NOW + 900, 'expiry never moves');
  const again = await sel.getSelection(pool, phone, NOW + 1200);
  assert.ok(again, 'expired row is retained for the late-number reply');
  assert.equal(again.status, 'expired');
});

test('terminal retention: a row older than expiry + 24h is lazily deleted on read', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  const gone = await sel.getSelection(pool, phone, NOW + 900 + 24 * 3600 + 1);
  assert.equal(gone, null, 'terminal row past retention must read as no selection');
  assert.equal(await rawRow(phone), null, 'row must actually be deleted');
});

test('reads never extend the expiry (fixed TTL, override B)', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  await sel.getSelection(pool, phone, NOW + 100);
  await sel.getSelection(pool, phone, NOW + 200);
  await sel.getSelection(pool, phone, NOW + 800);
  const row = await rawRow(phone);
  assert.equal(Number(row.expires_at), NOW + 900, 'no read may move expires_at');
});

test('isolation: selections are per phone and invisible across shops', async () => {
  const phoneA = freshPhone();
  const phoneB = freshPhone();
  await create(phoneA, { inquiry: 'novidat' }, NOW);
  await create(phoneB, { inquiry: 'panadol', productIds: [201, 202], displayLines: ['1. PANADOL TABLET 500MG (Pack of 200)', '2. PANADOL TABLET CF (Pack of 100)'], totalCandidates: 2 }, NOW);
  const a = await sel.getSelection(pool, phoneA, NOW + 5);
  const b = await sel.getSelection(pool, phoneB, NOW + 5);
  assert.deepEqual(a.product_ids, IDS);
  assert.deepEqual(b.product_ids, [201, 202]);
  assert.equal(await sel.getSelection(pool, freshPhone(), NOW + 5), null, 'a phone with no list has no selection');
  // A row under a different shop is invisible to the shop-1 service.
  await pool.query(
    "INSERT INTO whatsapp_pending_selections (shop_id, phone, product_ids, display_lines, inquiry, listed_at, expires_at) VALUES (2, ?, '[901]', '[\"1. OTHER SHOP\"]', 'other', ?, ?)",
    [phoneA, NOW, NOW + 900],
  );
  const stillA = await sel.getSelection(pool, phoneA, NOW + 5);
  assert.deepEqual(stillA.product_ids, IDS, 'shop-2 row must not shadow the shop-1 row');
});

test('create validates: empty IDs or mismatched lines throw', async () => {
  const phone = freshPhone();
  await assert.rejects(
    () => sel.createSelection(pool, phone, { productIds: [], displayLines: [] }, NOW),
    /equal non-zero length/,
  );
  await assert.rejects(
    () => sel.createSelection(pool, phone, { productIds: [1, 2], displayLines: ['1. X'] }, NOW),
    /equal non-zero length/,
  );
  assert.equal(await rawRow(phone), null, 'a rejected create must not leave a row');
});

// ---------------------------------------------------------------------------
// Claim / clear / supersede
// ---------------------------------------------------------------------------

test('atomic claim: two concurrent claims produce exactly one winner, row is deleted', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  const [first, second] = await Promise.all([
    sel.claimSelection(pool, phone, NOW + 5),
    sel.claimSelection(pool, phone, NOW + 5),
  ]);
  assert.equal([first, second].filter(Boolean).length, 1, 'exactly one claim must win');
  assert.equal(await rawRow(phone), null, 'the claim DELETES the row (no retained selected state)');
  assert.equal(await sel.getSelection(pool, phone, NOW + 5), null);
  // A claim after consumption is a loss.
  assert.equal(await sel.claimSelection(pool, phone, NOW + 5), false);
});

test('claim of an expired row fails (expiry enforced in the claim itself)', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  assert.equal(await sel.claimSelection(pool, phone, NOW + 901), false, 'stale claim must not win');
  // The row is still there as expired (the claim does not delete it).
  const row = await sel.getSelection(pool, phone, NOW + 901);
  assert.ok(row);
  assert.equal(row.status, 'expired');
});

test('clearSelection is idempotent and never resurrects', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  await sel.clearSelection(pool, phone);
  assert.equal(await sel.getSelection(pool, phone, NOW + 5), null);
  await sel.clearSelection(pool, phone);
  assert.equal(await sel.getSelection(pool, phone, NOW + 5), null);
  await sel.clearSelection(pool, freshPhone());
});

test('supersede replaces the list: new IDs, lines, inquiry and a fresh fixed window', async () => {
  const phone = freshPhone();
  await create(phone, { inquiry: 'novidat' }, NOW);
  await sel.createSelection(pool, phone, {
    productIds: [301, 302],
    displayLines: ['1. PANADOL TABLET 500MG (Pack of 200)', '2. PANADOL TABLET CF (Pack of 100)'],
    inquiry: 'panadol',
    matchedQuery: 'panadol',
    requestedQuantity: null,
    requestedUnit: null,
    requestedUnitWord: null,
    totalCandidates: 2,
  }, NOW + 300);
  const row = await sel.getSelection(pool, phone, NOW + 310);
  assert.deepEqual(row.product_ids, [301, 302]);
  assert.equal(row.inquiry, 'panadol');
  assert.equal(row.listed_at, NOW + 300);
  assert.equal(row.expires_at, NOW + 300 + 900, 'the replacement list gets its own fixed window');
});

test('setListMessageId records the correlation only while pending', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  assert.equal(await sel.setListMessageId(pool, phone, 4242), true);
  assert.equal(Number((await rawRow(phone)).list_message_id), 4242);
  assert.equal(await sel.setListMessageId(pool, phone, null), false, 'null is never recorded');
  await sel.claimSelection(pool, phone, NOW + 5);
  assert.equal(await sel.setListMessageId(pool, phone, 9999), false, 'a consumed row must not be recreated');
});

// ---------------------------------------------------------------------------
// Reservation lifecycle (corrective pass, Correction 1)
// ---------------------------------------------------------------------------

test('reservation: reserve -> reserved, release -> pending with the same expiry, consume -> gone', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  const reserved = await sel.reserveSelection(pool, phone, 'job-1', NOW + 5);
  assert.ok(reserved, 'reserve must win on a pending row');
  assert.equal(reserved.status, 'reserved');
  assert.equal(reserved.reserved_by, 'job-1');
  assert.equal(reserved.reserved_at, NOW + 5);
  assert.deepEqual(reserved.product_ids, IDS);
  const held = await sel.getSelection(pool, phone, NOW + 6);
  assert.equal(held.status, 'reserved', 'a live reservation reads as reserved, not pending');
  assert.equal(await sel.releaseSelection(pool, phone, 'job-1', NOW + 7), true);
  const released = await sel.getSelection(pool, phone, NOW + 8);
  assert.equal(released.status, 'pending');
  assert.equal(released.reserved_by, null);
  assert.equal(released.reserved_at, null);
  assert.equal(released.expires_at, NOW + 900, 'release never moves the expiry');
  assert.equal(released.listed_at, NOW, 'release never moves the origin either');
  // Reserve again and consume: the row is gone.
  const again = await sel.reserveSelection(pool, phone, 'job-1', NOW + 10);
  assert.ok(again);
  assert.equal(await sel.consumeSelection(pool, phone, 'job-1', NOW + 11), true);
  assert.equal(await rawRow(phone), null, 'consume DELETES the row');
  assert.equal(await sel.getSelection(pool, phone, NOW + 11), null);
  // Consume / release after consumption are losses.
  assert.equal(await sel.consumeSelection(pool, phone, 'job-1', NOW + 12), false);
  assert.equal(await sel.releaseSelection(pool, phone, 'job-1', NOW + 12), false);
});

test('reservation: two concurrent reserves produce exactly one winner; the loser cannot release or consume', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  const [first, second] = await Promise.all([
    sel.reserveSelection(pool, phone, 'job-A', NOW + 5),
    sel.reserveSelection(pool, phone, 'job-B', NOW + 5),
  ]);
  assert.equal([first, second].filter(Boolean).length, 1, 'exactly one reserve must win');
  const winner = first || second;
  const loserOwner = first ? 'job-B' : 'job-A';
  assert.equal(winner.reserved_by, first ? 'job-A' : 'job-B');
  assert.equal(await sel.releaseSelection(pool, phone, loserOwner, NOW + 6), false, 'the loser cannot release the winner’s reservation');
  assert.equal(await sel.consumeSelection(pool, phone, loserOwner, NOW + 6), false, 'the loser cannot consume the winner’s reservation');
  const held = await sel.getSelection(pool, phone, NOW + 6);
  assert.equal(held.status, 'reserved');
  assert.equal(held.reserved_by, winner.reserved_by);
});

test('reservation: a live reservation cannot be stolen; the same owner may reclaim it; a stale one can be taken over', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  assert.ok(await sel.reserveSelection(pool, phone, 'job-A', NOW + 5));
  assert.equal(await sel.reserveSelection(pool, phone, 'job-B', NOW + 10), null, 'a live reservation held by another owner cannot be stolen');
  // Same owner reclaims its own reservation (a retry of the same job).
  const reclaimed = await sel.reserveSelection(pool, phone, 'job-A', NOW + 20);
  assert.ok(reclaimed, 'the same owner may reclaim its own reservation');
  assert.equal(reclaimed.reserved_at, NOW + 20, 'reclaim refreshes the lease');
  // Another owner once the lease (60 s) has expired may take it over.
  const taken = await sel.reserveSelection(pool, phone, 'job-B', NOW + 20 + 61);
  assert.ok(taken, 'a stale reservation may be taken over');
  assert.equal(taken.reserved_by, 'job-B');
  assert.equal(taken.reserved_at, NOW + 20 + 61);
});

test('reservation: getSelection releases a stale reservation on read, never past expiry', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  assert.ok(await sel.reserveSelection(pool, phone, 'job-A', NOW + 5));
  const live = await sel.getSelection(pool, phone, NOW + 5 + 30);
  assert.equal(live.status, 'reserved', 'within the 60 s lease the reservation is still held');
  const released = await sel.getSelection(pool, phone, NOW + 5 + 61);
  assert.equal(released.status, 'pending', 'past the lease the next read releases it');
  assert.equal(released.reserved_by, null);
  assert.equal(released.reserved_at, null);
  assert.equal(released.expires_at, NOW + 900, 'release never moves the expiry');
  // A reservation that expires while held is marked expired, never revived.
  const phone2 = freshPhone();
  await create(phone2, {}, NOW);
  assert.ok(await sel.reserveSelection(pool, phone2, 'job-A', NOW + 5));
  const expired = await sel.getSelection(pool, phone2, NOW + 901);
  assert.equal(expired.status, 'expired', 'an expired reservation reads as expired');
  assert.equal(expired.reserved_by, null, 'expiry clears the reservation owner');
  assert.equal(await sel.releaseSelection(pool, phone2, 'job-A', NOW + 902), false, 'an expired reservation is never released back to pending');
  assert.equal(await sel.reserveSelection(pool, phone2, 'job-B', NOW + 902), null, 'an expired row can never be reserved');
  assert.equal(await sel.consumeSelection(pool, phone2, 'job-A', NOW + 902), false, 'an expired row can never be consumed');
  const still = await sel.getSelection(pool, phone2, NOW + 903);
  assert.equal(still.status, 'expired');
});

// ---------------------------------------------------------------------------
// List reuse (corrective pass, Correction 2)
// ---------------------------------------------------------------------------

test('findReusableSelection: identical list reuses, different list creates, expired/reserved never revive', async () => {
  const data = {
    productIds: IDS,
    displayLines: LINES,
    inquiry: 'novidat',
    matchedQuery: 'novidat',
    requestedQuantity: null,
    requestedUnit: null,
    requestedUnitWord: null,
    totalCandidates: 3,
  };
  const phone = freshPhone();
  await create(phone, {}, NOW);
  const reuse = await sel.findReusableSelection(pool, phone, data, NOW + 30);
  assert.equal(reuse.action, 'reuse', 'the same list reuses the stored row');
  assert.equal(reuse.row.listed_at, NOW, 'reuse keeps the original origin');
  assert.equal(reuse.row.expires_at, NOW + 900, 'reuse keeps the original expiry');
  assert.deepEqual(reuse.row.product_ids, IDS, 'reuse keeps the exact product IDs in order');
  assert.deepEqual(reuse.row.display_lines, LINES, 'reuse keeps the exact displayed lines');
  // A different list (different IDs) is a genuinely new inquiry.
  const different = await sel.findReusableSelection(pool, phone, {
    ...data,
    productIds: [201, 202],
    displayLines: ['1. PANADOL TABLET 500MG (Pack of 200)', '2. PANADOL TABLET CF (Pack of 100)'],
    totalCandidates: 2,
  }, NOW + 40);
  assert.equal(different.action, 'create');
  // Same IDs in a different order is a different list.
  const reordered = await sel.findReusableSelection(pool, phone, {
    ...data, productIds: [103, 102, 101], displayLines: [LINES[2], LINES[1], LINES[0]],
  }, NOW + 40);
  assert.equal(reordered.action, 'create');
  // No row at all: create.
  assert.equal((await sel.findReusableSelection(pool, freshPhone(), data, NOW + 40)).action, 'create');
  // Expired row: never revived.
  const phone2 = freshPhone();
  await create(phone2, {}, NOW);
  await sel.getSelection(pool, phone2, NOW + 901); // marks it expired
  assert.equal((await sel.findReusableSelection(pool, phone2, data, NOW + 902)).action, 'none');
  // Reserved row: never destroyed by a re-list.
  const phone3 = freshPhone();
  await create(phone3, {}, NOW);
  assert.ok(await sel.reserveSelection(pool, phone3, 'job-A', NOW + 5));
  assert.equal((await sel.findReusableSelection(pool, phone3, data, NOW + 6)).action, 'none');
  assert.equal((await sel.getSelection(pool, phone3, NOW + 6)).status, 'reserved', 'the live reservation survives the reuse check');
});

test('restart preserves a pending selection (fresh process, same DB file)', async () => {
  const phone = freshPhone();
  await create(phone, {}, NOW);
  const script = [
    "const { pool } = require('" + path.join(REPO_ROOT, 'server', 'src', 'db').replace(/\\/g, '\\\\') + "');",
    "const s = require('" + path.join(REPO_ROOT, 'server', 'src', 'services', 'whatsappPendingSelection').replace(/\\/g, '\\\\') + "');",
    `(async () => { const row = await s.getSelection(pool, process.argv[1], ${NOW + 30}); console.log(JSON.stringify(row)); process.exit(0); })();`,
  ].join('\n');
  const out = execFileSync('node', ['-e', script, phone], {
    cwd: REPO_ROOT,
    env: { ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH },
    encoding: 'utf8',
  });
  const row = JSON.parse(out.trim());
  assert.ok(row, 'selection row must survive a fresh process (restart)');
  assert.deepEqual(row.product_ids, IDS);
  assert.equal(row.status, 'pending');
  assert.equal(row.expires_at, NOW + 900);
});

// ---------------------------------------------------------------------------
// Bare option number (pure)
// ---------------------------------------------------------------------------

test('parseBareOptionNumber: digits only, never words or quantities', () => {
  const parse = sel.parseBareOptionNumber;
  assert.equal(parse('2'), 2);
  assert.equal(parse('02'), 2);
  assert.equal(parse('2.'), 2);
  assert.equal(parse('#2'), 2);
  assert.equal(parse(' 2 '), 2);
  assert.equal(parse('10'), 10);
  assert.equal(parse('0'), 0, '0 is a bare number — the engine rejects it as out of range');
  assert.equal(parse('2 packs'), null);
  assert.equal(parse('two'), null);
  assert.equal(parse('do'), null, 'number words are NOT selections in v1');
  assert.equal(parse('2.5'), null);
  assert.equal(parse(''), null);
  assert.equal(parse('option 2'), null);
  assert.equal(parse('1 2'), null);
});

// ---------------------------------------------------------------------------
// Route / engine wiring (static — mirrors the migration test's
// settings-route wiring assertions)
// ---------------------------------------------------------------------------

test('route wiring: manual send, pause endpoint and LID merge all clear the selection', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server', 'src', 'routes', 'whatsapp.js'), 'utf8');
  assert.ok(src.includes("require('../services/whatsappPendingSelection')"), 'route requires the selection service');
  const clears = src.match(/pendingSelection\.clearSelection\(/g) || [];
  assert.ok(clears.length >= 3, `expected >= 3 clearSelection call sites in routes, found ${clears.length}`);
  assert.ok(src.includes('mergeLidContact'), 'LID merge helper present');
});

test('engine wiring: pauseConversation clears the selection (both pause paths)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server', 'src', 'services', 'whatsappAutomation.js'), 'utf8');
  assert.ok(src.includes("require('./whatsappPendingSelection')"), 'engine requires the selection service');
  assert.ok(src.includes('pendingSelection.clearSelection(pool, phone)'), 'pauseConversation clears the selection');
  assert.ok(src.includes('resolveSelectionNumber'), 'selection branch helper present');
  assert.ok(src.includes('sendSelectionList'), 'list-send helper present');
  assert.ok(src.includes("selectionList: ({ query, lines, total })"), 'selectionList template present');
  assert.ok(src.includes('selectionInvalid:'), 'selectionInvalid template present');
  assert.ok(src.includes('selectionExpired:'), 'selectionExpired template present');
  assert.ok(!src.includes('selectionAlreadySelected'), 'no retained selected-state template (override A)');
  // Corrective pass: the engine reserves (never claims before the
  // gate), consumes at dispatch acceptance, releases on paths that
  // end without dispatch, reuses a stored list on reprocessing, and
  // supersedes only after a real match — never on any non-empty
  // productText.
  assert.ok(src.includes('pendingSelection.reserveSelection'), 'engine reserves the selection instead of claiming it');
  assert.ok(!src.includes('pendingSelection.claimSelection'), 'the engine no longer claims (deletes) before the gate');
  assert.ok(src.includes('pendingSelection.consumeSelection'), 'engine consumes at the dispatch-acceptance boundary');
  assert.ok(src.includes('pendingSelection.releaseSelection'), 'finish() releases a reservation that never dispatched');
  assert.ok(src.includes('pendingSelection.findReusableSelection'), 'list reprocessing reuses the stored row');
  assert.ok(src.includes('jobAlreadySentSelectionList'), 'same-job reprocessing skips its own supersede');
  assert.ok(!src.includes('BEFORE matching runs'), 'no pre-match supersede on any non-empty productText');
});

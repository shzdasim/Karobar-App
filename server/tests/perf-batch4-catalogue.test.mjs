// Perf Batch 4 lane C (2026-12-21): catalogue publish hash-skip +
// read-back removal. Mock Firestore counts every write/read so the
// before/after is exact: before, every publish rewrote all chunks
// and downloaded the whole chunk collection to find stale ids;
// after, an unchanged republish writes 0 chunks + 1 manifest
// (freshness/health proof), a one-price change writes 1 chunk, a
// shrink deletes stale ids by remembered count with zero reads.
// Scratch SQLite only; no live Firebase, no HTTP server needed.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `perf-batch4-cat-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.CUSTOMER_APP_RELAY = 'file';
process.env.CUSTOMER_APP_RELAY_DIR = path.join(scratchDir, 'relay');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let publisher; let relayMod; let pool;

// ---- Counting mock Firestore ----------------------------------------------
// collection().doc().set, collection().get() (FULL download, counted),
// collection().select().get() (ids only, counted separately), batch().
class MockFirestore {
  constructor() {
    this.store = new Map();
    this.resetCounters();
    this.failManifest = false;
  }
  resetCounters() {
    this.chunkWrites = [];
    this.manifestWrites = 0;
    this.deletes = [];
    this.fullGets = 0;
    this.docsDownloaded = 0;
    this.selectGets = 0;
  }
  col(name) {
    if (!this.store.has(name)) this.store.set(name, new Map());
    return this.store.get(name);
  }
  docData(collection, id) {
    return this.col(collection).get(id) || null;
  }
  seed(collection, id, data) {
    this.col(collection).set(id, structuredClone(data));
  }
  collection(name) {
    const self = this;
    const snapOf = (entries, withData) => ({
      forEach: (fn) => entries.forEach(([id, data]) => fn({
        id,
        exists: true,
        data: () => (withData ? structuredClone(data) : undefined),
        ref: self.collection(name).doc(id),
      })),
    });
    return {
      doc(id) {
        return {
          id,
          _collection: name,
          async set(data) {
            if (name === 'customer_catalogue_manifest') {
              if (self.failManifest) throw new Error('firestore unavailable (test)');
              self.manifestWrites += 1;
            }
            self.col(name).set(id, structuredClone(data));
          },
          async get() {
            const data = self.col(name).get(id);
            return {
              id, exists: data !== undefined,
              data: () => (data === undefined ? undefined : structuredClone(data)),
              ref: self.collection(name).doc(id),
            };
          },
        };
      },
      async get() {
        self.fullGets += 1;
        self.docsDownloaded += self.col(name).size;
        return snapOf([...self.col(name).entries()], true);
      },
      select() {
        return {
          async get() {
            self.selectGets += 1;
            return snapOf([...self.col(name).entries()], false);
          },
        };
      },
    };
  }
  batch() {
    const self = this;
    const pending = [];
    return {
      set(ref, data) { pending.push(['set', ref, data]); },
      delete(ref) { pending.push(['delete', ref]); },
      async commit() {
        for (const [kind, ref, data] of pending) {
          if (kind === 'set') {
            self.chunkWrites.push(ref.id);
            self.col(ref._collection).set(ref.id, structuredClone(data));
          } else {
            self.deletes.push(ref.id);
            self.col(ref._collection).delete(ref.id);
          }
        }
      },
    };
  }
}

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}

// Fixed shop-hours-safe clock: midday local, advancing minutes, so
// open_now never flips mid-test and version/published_at always move.
const baseNow = new Date(2026, 11, 21, 12, 0, 0);
let tick = 0;
function nextNow() {
  tick += 5;
  return new Date(baseNow.getTime() + tick * 60 * 1000);
}

const mock = new MockFirestore();
let relay;
async function publish(opts = {}) {
  mock.resetCounters();
  return publisher.publishCatalogue(pool, relay, { now: nextNow(), ...opts });
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  // 450 products -> 3 chunks (200 / 200 / 50).
  const values = [];
  for (let id = 1; id <= 450; id += 1) {
    values.push(`(${id},'C${id}','Med ${id}',1,10,100,'no','otc',1,1,'BC${id}')`);
  }
  dbq(`
    INSERT INTO categories (id, name) VALUES (1, 'General');
    INSERT INTO brands (id, name) VALUES (1, 'BrandA');
    INSERT INTO products
      (id, product_code, name, pack_size, quantity, unit_sale_price,
       narcotic, drug_schedule, category_id, brand_id, barcode)
    VALUES ${values.join(',')};
    UPDATE customer_app_settings SET ordering_enabled = 1 WHERE id = 1;
  `);
  // State column arrived with the Batch 4 migration.
  assert.match(
    dbq("SELECT sql FROM sqlite_master WHERE name='customer_app_settings';"),
    /last_published_state_json/);

  publisher = require('../src/services/customerAppPublisher.js');
  relayMod = require('../src/services/customerAppRelay.js');
  ({ pool } = require('../src/db.js'));
  relay = new relayMod.FirebaseRelayAdapter({ db: mock });
});

after(async () => {
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('hashes: volatile stamps excluded, deals/profile/chunk content included', async () => {
  const settings = await require('../src/services/customerAppSettings.js').getSettings();
  const a = await publisher.buildSnapshot(pool, settings, { now: nextNow() });
  const b = await publisher.buildSnapshot(pool, settings, { now: nextNow() });
  assert.notEqual(a.manifest.version, b.manifest.version);
  const ha = publisher.computePublishHashes(a);
  const hb = publisher.computePublishHashes(b);
  assert.equal(ha.manifestHash, hb.manifestHash,
    'version/published_at must not change the manifest hash');
  assert.deepEqual(ha.chunkHashes, hb.chunkHashes);
  assert.equal(ha.chunkHashes.length, 3);

  // A deal appearing changes ONLY the manifest hash.
  const withDeal = structuredClone(a);
  withDeal.manifest.deals = [{ id: 1, title: 'B2G1' }];
  withDeal.profile.deals = withDeal.manifest.deals;
  const hd = publisher.computePublishHashes(withDeal);
  assert.notEqual(hd.manifestHash, ha.manifestHash, 'deal change must republish');
  assert.deepEqual(hd.chunkHashes, ha.chunkHashes);

  // Merchandising / coupons / open_now ride the manifest hash too.
  for (const mutate of [
    (s) => { s.manifest.merchandising = { banners: [{ title: 'Sale' }] }; },
    (s) => { s.manifest.coupons = { enabled: true }; },
    (s) => { s.profile.open_now = !s.profile.open_now; },
    (s) => { s.profile.delivery_fee = 999; },
  ]) {
    const s = structuredClone(a);
    mutate(s);
    assert.notEqual(publisher.computePublishHashes(s).manifestHash, ha.manifestHash);
  }

  // One price changes exactly one chunk hash.
  const priced = structuredClone(a);
  priced.chunks[1].products[0].price = 123;
  const hp = publisher.computePublishHashes(priced);
  assert.equal(hp.chunkHashes[0], ha.chunkHashes[0]);
  assert.notEqual(hp.chunkHashes[1], ha.chunkHashes[1]);
  assert.equal(hp.chunkHashes[2], ha.chunkHashes[2]);

  assert.deepEqual(publisher.scanSnapshot(a), [], 'banned-field scan still clean');
});

test('first publish: all chunks written, stale id swept ids-only, state persisted', async () => {
  mock.seed('customer_catalogue_chunks', 'chunk-000', { stale: true });
  mock.seed('customer_catalogue_chunks', 'chunk-007', { stale: true });
  const { manifest, publish: stats } = await publish();
  assert.equal(manifest.product_count, 450);
  assert.equal(manifest.chunk_count, 3);
  assert.deepEqual(mock.chunkWrites.sort(), ['chunk-000', 'chunk-001', 'chunk-002']);
  assert.equal(mock.manifestWrites, 1);
  assert.deepEqual(mock.deletes, ['chunk-007'],
    'unknown previous count: one ids-only sweep deletes stale chunk-007');
  assert.equal(mock.selectGets, 1);
  assert.equal(mock.fullGets, 0, 'never download the whole catalogue');
  assert.equal(mock.docsDownloaded, 0);
  assert.equal(stats.chunks_written, 3);
  assert.equal(stats.chunks_skipped, 0);
  assert.equal(stats.unchanged, false);

  const state = JSON.parse(dbq(
    'SELECT last_published_state_json FROM customer_app_settings WHERE id = 1;'));
  assert.equal(state.relay_key, 'firebase');
  assert.equal(state.chunk_count, 3);
  assert.equal(state.chunk_hashes.length, 3);
  assert.ok(state.manifest_hash);
  const chunk0 = mock.docData('customer_catalogue_chunks', 'chunk-000');
  assert.equal(chunk0.products.length, 200);
  assert.deepEqual(publisher.scanSnapshot(chunk0), [],
    'quantity/banned fields never sent');
});

test('republish unchanged: 0 chunk writes, 1 manifest refresh, freshness advances', async () => {
  const beforeVersion = mock.docData('customer_catalogue_manifest', 'current').version;
  const beforePublishedAt = mock.docData('customer_catalogue_manifest', 'current').published_at;
  const chunk0Version = mock.docData('customer_catalogue_chunks', 'chunk-000').catalogue_version;
  const { manifest, publish: stats } = await publish();
  assert.equal(stats.unchanged, true);
  assert.deepEqual(mock.chunkWrites, [], '0 chunk writes');
  assert.equal(mock.manifestWrites, 1, 'manifest refreshed (freshness/health proof)');
  assert.deepEqual(mock.deletes, []);
  assert.equal(mock.fullGets, 0);
  assert.equal(mock.selectGets, 0, 'no read-back at all once state is known');
  assert.notEqual(manifest.version, beforeVersion);
  const manifestDoc = mock.docData('customer_catalogue_manifest', 'current');
  assert.equal(manifestDoc.version, manifest.version);
  assert.ok(manifestDoc.published_at > beforePublishedAt,
    'remote published_at advances on a no-change publish');
  assert.equal(manifestDoc.profile.published_at, manifest.published_at);
  // Chunk keeps the stamp of the publish that last changed it.
  assert.equal(
    mock.docData('customer_catalogue_chunks', 'chunk-000').catalogue_version,
    chunk0Version);
  // Local freshness (stale-pause/auto-republish input) advanced too.
  const settings = await require('../src/services/customerAppSettings.js').getSettings();
  assert.equal(settings.last_published_version, manifest.version);
  assert.ok(settings.last_published_at);
});

test('one price change: only the affected chunk is written', async () => {
  dbq('UPDATE products SET unit_sale_price = 175 WHERE id = 250;'); // chunk-001
  const { publish: stats } = await publish();
  assert.equal(stats.unchanged, false);
  assert.deepEqual(mock.chunkWrites, ['chunk-001']);
  assert.equal(stats.chunks_written, 1);
  assert.equal(stats.chunks_skipped, 2);
  assert.equal(mock.manifestWrites, 1);
  assert.equal(mock.fullGets + mock.selectGets, 0);
  const chunk1 = mock.docData('customer_catalogue_chunks', 'chunk-001');
  assert.equal(chunk1.products.find((p) => p.id === 250).price, 175);
});

test('deal change republishes manifest with 0 chunk writes', async () => {
  dbq(`INSERT INTO customer_app_deals (id, title, type, config_json, active)
       VALUES (1, 'Buy 2 Get 1', 'buy_x_get_y',
         '{"buy":{"product_id":1,"qty":2,"kind":"unit"},'
         || '"get":{"product_id":1,"qty":1,"kind":"unit"},"bundle":null}', 1);`);
  const { manifest, publish: stats } = await publish();
  assert.equal(stats.unchanged, false, 'deal must trigger republish');
  assert.deepEqual(mock.chunkWrites, [], 'products unchanged: 0 chunk writes');
  assert.equal(mock.manifestWrites, 1);
  assert.equal(manifest.deals.length, 1);
  assert.equal(mock.docData('customer_catalogue_manifest', 'current').deals[0].title,
    'Buy 2 Get 1');

  dbq("UPDATE customer_app_deals SET title = 'Buy 2 Get 1 Free' WHERE id = 1;");
  const again = await publish();
  assert.equal(again.publish.unchanged, false);
  assert.deepEqual(mock.chunkWrites, []);
  assert.equal(again.manifest.deals[0].title, 'Buy 2 Get 1 Free');
});

test('shrink: stale chunks deleted by remembered count, zero reads', async () => {
  dbq('DELETE FROM products WHERE id > 150;'); // 450 -> 150, 3 chunks -> 1
  const { manifest, publish: stats } = await publish();
  assert.equal(manifest.chunk_count, 1);
  assert.deepEqual(mock.chunkWrites, ['chunk-000']);
  assert.deepEqual(mock.deletes.sort(), ['chunk-001', 'chunk-002'],
    'stale ids constructed from previous count 3');
  assert.equal(stats.stale_chunks_deleted, 2);
  assert.equal(mock.fullGets, 0);
  assert.equal(mock.selectGets, 0, 'no sweep needed: count remembered');
  assert.equal(mock.docData('customer_catalogue_chunks', 'chunk-001'), null);
  assert.equal(mock.docData('customer_catalogue_chunks', 'chunk-002'), null);
  assert.equal(mock.docData('customer_catalogue_manifest', 'current').chunk_count, 1);
});

test('failed manifest write on unchanged publish: freshness does NOT advance', async () => {
  const settingsSvc = require('../src/services/customerAppSettings.js');
  const beforeAt = (await settingsSvc.getSettings()).last_published_at;
  mock.failManifest = true;
  mock.resetCounters();
  await assert.rejects(
    publisher.publishCatalogue(pool, relay, { now: nextNow() }),
    /firestore unavailable/);
  mock.failManifest = false;
  assert.deepEqual(mock.chunkWrites, [], 'still 0 chunk writes on the failed attempt');
  const afterAt = (await settingsSvc.getSettings()).last_published_at;
  assert.equal(afterAt, beforeAt,
    'a no-change publish that cannot reach the relay must not look fresh');
  const log = dbq(`SELECT result FROM customer_app_publish_log ORDER BY id DESC LIMIT 1;`);
  assert.equal(log, 'failed');
  // Recovery: next publish succeeds and is still unchanged/0 chunks.
  const { publish: stats } = await publish();
  assert.equal(stats.unchanged, true);
  assert.deepEqual(mock.chunkWrites, []);
});

test('force publish rewrites every chunk; lost state falls back to publish log count', async () => {
  const forced = await publish({ force: true });
  assert.equal(forced.publish.forced, true);
  assert.deepEqual(mock.chunkWrites, ['chunk-000'], 'only 1 chunk exists now');
  assert.equal(mock.fullGets + mock.selectGets, 0,
    'force still deletes stale by remembered count, no sweep');

  // State wiped (DB restore / corrupt): hashes unknown -> full chunk
  // write, but previous count comes from the publish log, so still
  // no collection read.
  dbq('UPDATE customer_app_settings SET last_published_state_json = NULL WHERE id = 1;');
  const recovered = await publish();
  assert.equal(recovered.publish.unchanged, false);
  assert.deepEqual(mock.chunkWrites, ['chunk-000']);
  assert.deepEqual(mock.deletes, []);
  assert.equal(mock.fullGets + mock.selectGets, 0);
  // State re-persisted: next publish is hash-skipped again.
  const again = await publish();
  assert.equal(again.publish.unchanged, true);
  assert.deepEqual(mock.chunkWrites, []);
});

test('file relay: same plan, relay-dir switch never skips into an empty dir', async () => {
  const dirA = path.join(scratchDir, 'relay-a');
  const dirB = path.join(scratchDir, 'relay-b');
  const fileA = new relayMod.FileRelayAdapter({ dir: dirA });
  const first = await publisher.publishCatalogue(pool, fileA, { now: nextNow() });
  assert.equal(first.publish.chunks_written, 1, 'state was for firebase: full write');
  assert.ok(fs.existsSync(path.join(dirA, 'chunk-000.json')));

  const second = await publisher.publishCatalogue(pool, fileA, { now: nextNow() });
  assert.equal(second.publish.unchanged, true);
  assert.equal(second.publish.chunks_written, 0);
  assert.equal(second.publish.chunks_skipped, 1);

  const fileB = new relayMod.FileRelayAdapter({ dir: dirB });
  const switched = await publisher.publishCatalogue(pool, fileB, { now: nextNow() });
  assert.equal(switched.publish.chunks_written, 1,
    'different relay dir: hashes from dir A must not skip dir B writes');
  assert.ok(fs.existsSync(path.join(dirB, 'chunk-000.json')));
  const manifestB = JSON.parse(fs.readFileSync(path.join(dirB, 'manifest.json'), 'utf8'));
  assert.equal(manifestB.chunk_count, 1);
});

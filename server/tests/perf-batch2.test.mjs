// Perf Batch 2 (2026-12-20 audit Q6/Q9): live-billing publisher
// gated on subscribers, WhatsApp unread+inbound_total merged into
// one poll response. Behaviour must be identical — only background
// weight changes. Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3982;
const scratchDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `perf-batch2-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token; let pool;
let liveBillingQueries = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > 10000) throw new Error(`Timed out: ${label}`);
    await sleep(50);
  }
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  ({ pool } = require('../src/db.js'));
  const orig = pool.query.bind(pool);
  pool.query = (...a) => {
    const sql = String(a[0] || '');
    if (sql.includes('live_billing_events') || sql.includes('server_mode FROM settings')) {
      liveBillingQueries++;
    }
    return orig(...a);
  };
  const mod = await import('../src/index.js');
  server = mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
      if (r.ok) break;
    } catch { /* retry */ }
    await sleep(200);
  }
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  token = (await login.json()).token;
  assert.ok(token, 'admin login');
});

after(async () => {
  try { require('../src/services/liveBilling.js').stopLiveBillingPublisher(); } catch { /* ignore */ }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('live-billing: zero subscribers = zero drain queries (was ~240/min)', async () => {
  const lb = require('../src/services/liveBilling.js');
  await lb.ensureLiveBillingTable();
  lb.stopLiveBillingPublisher();
  lb.startLiveBillingPublisher(20); // fast interval: would be ~15 drains below
  liveBillingQueries = 0;
  lb.wakeLiveBillingPublisher();
  await sleep(320);
  assert.equal(lb.liveBillingSubscriberCount(), 0);
  assert.equal(liveBillingQueries, 0,
    `idle publisher ran ${liveBillingQueries} queries with no subscribers`);
});

test('live-billing: subscriber receives backlog + live, unsubscribe re-gates', async () => {
  const lb = require('../src/services/liveBilling.js');
  const insert = async (amount) => {
    const [ins] = await pool.query(
      `INSERT INTO live_billing_events
         (event_type, entity_type, entity_id, posted_number, amount)
       VALUES ('sale_created', 'sale_invoice', ?, 'T-1', ?)`,
      [amount, amount]);
    return Number(ins.insertId);
  };

  // Event committed while nobody listens: stays unpublished, no drain.
  const backlogId = await insert(111);
  lb.wakeLiveBillingPublisher();
  await sleep(150);
  const [[row1]] = await pool.query(
    'SELECT published_at FROM live_billing_events WHERE id = ?', [backlogId]);
  assert.equal(row1.published_at, null, 'unpublished while zero subscribers');

  // Subscribing kicks the drain: backlog delivered + stamped.
  const got = [];
  const unsubscribe = lb.subscribeLiveBilling((e) => { got.push(e); return true; });
  await waitFor(() => got.some((e) => e.seq === backlogId), 'backlog delivery');
  await waitFor(async () => {
    const [[r]] = await pool.query(
      'SELECT published_at FROM live_billing_events WHERE id = ?', [backlogId]);
    return r.published_at;
  }, 'backlog stamped published');

  // Live event with a subscriber: wake delivers at once.
  const liveId = await insert(222);
  lb.wakeLiveBillingPublisher();
  await waitFor(() => got.some((e) => e.seq === liveId), 'live delivery');

  // Unsubscribe: gate closes again, next event waits for a listener.
  unsubscribe();
  const gatedId = await insert(333);
  lb.wakeLiveBillingPublisher();
  await sleep(200);
  assert.equal(got.some((e) => e.seq === gatedId), false);
  const [[row2]] = await pool.query(
    'SELECT published_at FROM live_billing_events WHERE id = ?', [gatedId]);
  assert.equal(row2.published_at, null);

  // Replay path (recentEvents) still sees gated events by seq —
  // a reopening window misses nothing.
  const page = await lb.recentEvents({ since: liveId, limit: 10 });
  assert.deepEqual(page.events.map((e) => e.seq), [gatedId]);
});

test('whatsapp unread: inbound_total merged (one poll request, same total)', async () => {
  try {
    await pool.query(
      "INSERT INTO whatsapp_contacts (phone, display_name, unread_count) VALUES ('923001234567', 'Perf Test', 3)");
  } catch {
    await pool.query(
      "INSERT INTO whatsapp_contacts (phone, display_name) VALUES ('923001234567', 'Perf Test')");
  }
  for (const dir of ['inbound', 'inbound', 'outbound']) {
    await pool.query(
      `INSERT INTO whatsapp_messages (remote_jid, phone, direction, body)
       VALUES ('923001234567@s.whatsapp.net', '923001234567', ?, 'hi')`, [dir]);
  }
  const headers = { Authorization: `Bearer ${token}` };
  const unread = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/whatsapp/unread`, { headers })
    .then((r) => r.json());
  assert.equal(unread.inbound_total, 2, 'inbound_total in unread response');
  assert.ok(unread.unread_total >= 0 && unread.unread_chats >= 0);

  // The merged total must equal the old probe's total exactly.
  const probe = await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/whatsapp/messages?direction=inbound&per_page=1`,
    { headers }).then((r) => r.json());
  assert.equal(unread.inbound_total, probe.total);
});

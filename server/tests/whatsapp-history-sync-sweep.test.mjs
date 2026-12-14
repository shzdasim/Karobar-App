// WhatsApp old-messages sync + Settings tab backend (2026-12-12).
//
// Unit: the history-sync orchestrator with stubbed agent/DB — pacing,
// round-robin paging, exhausted vs no-answer outcomes, NO false
// phone-offline early stop (2026-12-12 shop-PC report), global answer
// detection (LID-resolved landings), disconnect mid-run stop, 429
// retry, agent-not-running / not-connected refusals, cooperative stop.
// Integration: real server on scratch SQLite + stub sidecar whose
// /fetch-older simulates the phone answering via /agent/history-sync;
// the sweep must store the older rows as source='history' and report
// progress. A real phone answering fetchMessageHistory can only be
// proven on Malik's phone + PC — stated in the report.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3899;
const STUB_PORT = 3898; // unique: lid-send owns 3698 (server 3899)
const AGENT_KEY = 'wa-histsync-test-key-0123456789abcdef';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `wa-histsync-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'agent-storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const FAST = {
  globalPaceMs: 1,
  perChatPaceMs: 1,
  answerWaitMs: 60,
  firstAnswerWaitMs: 60,
  answerPollMs: 5,
};

let createHistorySyncOrchestrator;

function fakeWorld({ chats, answers, answersElsewhere = {} }) {
  // answers: phone -> array of "rows added per page" (0 = silence)
  // answersElsewhere: phone -> pages that land under a different
  // (LID-resolved) phone: global history grows, candidate count doesn't.
  const stats = new Map(chats.map((c) => [c.phone, { count: 10, ts: 1700000000 }]));
  const global = { count: 100, maxId: 100 };
  const calls = [];
  const deps = {
    config: { ...FAST },
    getStatus: async () => ({ running: true, connected: true, status: 'connected' }),
    resyncChatStates: async () => ({ ok: true }),
    listCandidates: async () => ({
      chats: chats.map((c) => ({ phone: c.phone, display_name: c.name || null, message_count: 10 })),
      chatsWithoutAnchor: 2,
    }),
    chatStats: async (phone) => {
      const s = stats.get(phone);
      return {
        count: s.count,
        oldest: {
          providerMessageId: `OLD-${phone}-${s.ts}`,
          remoteJid: `${phone}@s.whatsapp.net`,
          fromMe: false,
          timestamp: s.ts,
        },
      };
    },
    globalStats: async () => ({ ...global }),
    fetchOlder: async (args) => {
      const phone = args.remoteJid.split('@')[0];
      calls.push({ phone, oldest: args.oldestMessageId });
      const elsewhere = answersElsewhere[phone] || [];
      if (elsewhere.length && elsewhere.shift() > 0) {
        global.count += 7;
        global.maxId += 7;
        return { ok: true, requested: 50 };
      }
      const pages = answers[phone] || [];
      const added = pages.length ? pages.shift() : 0;
      if (added > 0) {
        const s = stats.get(phone);
        s.count += added;
        s.ts -= added * 100;
        global.count += added;
        global.maxId += added;
      }
      return { ok: true, requested: 50 };
    },
    sleep: async () => {},
  };
  return { deps, calls };
}

before(async () => {
  ({ createHistorySyncOrchestrator } = await import('../src/services/whatsappHistorySync.js'));
});

test('orchestrator: pages each chat until silence, counts added, reports no-anchor chats', async () => {
  const { deps, calls } = fakeWorld({
    chats: [{ phone: '923000000001' }, { phone: '923000000002' }],
    answers: { '923000000001': [50, 20, 0], '923000000002': [0] },
  });
  const orch = createHistorySyncOrchestrator(deps);
  const started = await orch.start({});
  assert.equal(started.ok, true);
  const done = await orch.whenIdle();
  assert.equal(done.phase, 'done');
  assert.equal(done.chats_total, 2);
  assert.equal(done.chats_done, 2);
  assert.equal(done.messages_added, 70);
  assert.equal(done.chats_with_new_messages, 1);
  assert.equal(done.chats_without_anchor, 2);
  assert.match(done.message, /70 older message/);
  // Round-robin: chat 2 is asked before chat 1's second page.
  assert.deepEqual(calls.map((c) => c.phone), [
    '923000000001', '923000000002', '923000000001', '923000000001',
  ]);
});

test('orchestrator: page budget caps a chat even when the phone keeps answering', async () => {
  const { deps, calls } = fakeWorld({
    chats: [{ phone: '923000000001' }],
    answers: { '923000000001': [50, 50, 50, 50, 50] },
  });
  const orch = createHistorySyncOrchestrator(deps);
  await orch.start({ pages_per_chat: 2 });
  const done = await orch.whenIdle();
  assert.equal(done.phase, 'done');
  assert.equal(calls.length, 2);
  assert.equal(done.messages_added, 100);
});

test('orchestrator: silent chats never read as phone-offline; every chat is checked', async () => {
  // Regression (2026-12-12): Malik's phone was online with WhatsApp
  // open, yet the sweep stopped after 5 silent chats claiming the
  // phone did not answer. Silence can mean already-fully-stored.
  const chats = Array.from({ length: 8 }, (_, i) => ({ phone: `92300000000${i}` }));
  const { deps, calls } = fakeWorld({ chats, answers: {} });
  const orch = createHistorySyncOrchestrator(deps);
  await orch.start({});
  const done = await orch.whenIdle();
  assert.equal(done.phase, 'done');
  assert.equal(calls.length, 8); // all chats checked, no early stop
  assert.equal(done.chats_no_answer, 8);
  assert.equal(done.answers_seen, 0);
  assert.equal(done.agent_connected, true);
  assert.doesNotMatch(done.message, /make sure the shop phone is online/i);
  assert.match(done.message, /not an offline phone/i);
  assert.match(done.message, /answered 0 of 8/);
});

test('orchestrator: answer landing under another phone counts as answered, not silence', async () => {
  const { deps } = fakeWorld({
    chats: [{ phone: '923000000001' }, { phone: '923000000002' }],
    answers: { '923000000002': [5, 0] },
    answersElsewhere: { '923000000001': [1] },
  });
  const orch = createHistorySyncOrchestrator(deps);
  await orch.start({});
  const done = await orch.whenIdle();
  assert.equal(done.phase, 'done');
  assert.equal(done.chats_exhausted, 1); // chat 1: answered, landed elsewhere
  assert.equal(done.chats_no_answer, 1); // chat 2 final page: silence
  assert.equal(done.answers_seen, 2);
  assert.ok(done.last_answer_at);
  assert.equal(done.messages_added, 5);
});

test('orchestrator: agent disconnecting mid-run stops honestly, not as silence', async () => {
  const chats = Array.from({ length: 4 }, (_, i) => ({ phone: `92300000000${i}` }));
  const { deps } = fakeWorld({ chats, answers: {} });
  let statusCalls = 0;
  const orch = createHistorySyncOrchestrator({
    ...deps,
    getStatus: async () => {
      statusCalls += 1;
      // start() check passes; mid-run check sees the disconnect.
      return statusCalls === 1
        ? { running: true, connected: true, status: 'connected' }
        : { running: true, connected: false, status: 'connecting' };
    },
  });
  await orch.start({});
  const done = await orch.whenIdle();
  assert.equal(done.phase, 'stopped');
  assert.match(done.message, /disconnected during the sync/i);
  assert.equal(done.agent_connected, false);
});

test('orchestrator: refuses when agent stopped or not connected; 409 while running', async () => {
  const { deps } = fakeWorld({ chats: [{ phone: '923000000001' }], answers: {} });
  const stopped = createHistorySyncOrchestrator({
    ...deps,
    getStatus: async () => ({ running: false, connected: false, status: 'stopped' }),
  });
  const r1 = await stopped.start({});
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 422);
  assert.match(r1.message, /not running/);

  const unlinked = createHistorySyncOrchestrator({
    ...deps,
    getStatus: async () => ({ running: true, connected: false, status: 'qr_ready' }),
  });
  const r2 = await unlinked.start({});
  assert.equal(r2.ok, false);
  assert.match(r2.message, /not connected/);

  let release;
  const slow = createHistorySyncOrchestrator({
    ...deps,
    listCandidates: () => new Promise((r) => { release = r; }),
  });
  const first = await slow.start({});
  assert.equal(first.ok, true);
  const second = await slow.start({});
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);
  slow.stop();
  release({ chats: [], chatsWithoutAnchor: 0 });
  const done = await slow.whenIdle();
  assert.equal(done.phase, 'stopped');
});

test('orchestrator: sidecar 429 waits and retries without burning the page', async () => {
  const { deps, calls } = fakeWorld({
    chats: [{ phone: '923000000001' }],
    answers: { '923000000001': [10, 0] },
  });
  let firstCall = true;
  const orch = createHistorySyncOrchestrator({
    ...deps,
    fetchOlder: async (args) => {
      if (firstCall) {
        firstCall = false;
        return { ok: false, status: 429, message: 'already in progress' };
      }
      return deps.fetchOlder(args);
    },
  });
  await orch.start({});
  const done = await orch.whenIdle();
  assert.equal(done.phase, 'done');
  assert.equal(done.messages_added, 10);
  assert.equal(calls.length, 2);
});

test('orchestrator: agent dying mid-run stops with a clear error', async () => {
  const { deps } = fakeWorld({
    chats: [{ phone: '923000000001' }, { phone: '923000000002' }],
    answers: { '923000000001': [5, 0] },
  });
  let n = 0;
  const orch = createHistorySyncOrchestrator({
    ...deps,
    fetchOlder: async (args) => {
      n += 1;
      if (n === 2) return { ok: false, status: 422, message: 'WhatsApp agent is not running. Start it in Settings first.' };
      return deps.fetchOlder(args);
    },
  });
  await orch.start({});
  const done = await orch.whenIdle();
  assert.equal(done.phase, 'error');
  assert.match(done.error, /not running/);
  assert.equal(done.messages_added, 5);
});

// --- integration ------------------------------------------------------------
const stubCalls = [];
let stubServer;
let server;
let agent;
let bearer;
const PHONE_A = '923005552221';
const PHONE_B = '923005552222';
const phoneAnswers = new Map(); // phone -> pages of older messages to "send"

async function api(pathname, { method = 'GET', token = null, key = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['x-api-key'] = key;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, {
    method, headers, body: body !== null ? JSON.stringify(body) : undefined,
  });
  return { status: resp.status, json: await resp.json().catch(() => ({})) };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  stubServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers['x-api-key'] !== AGENT_KEY) return send(401, { ok: false });
      const body = raw ? JSON.parse(raw) : {};
      stubCalls.push({ url: req.url, body });
      if (req.url === '/status') return send(200, { ok: true, status: 'connected', running: true, user: { phone: '923000000001' } });
      if (req.url === '/resync-app-state') return send(200, { ok: true, message: 'Chat states re-synced.' });
      if (req.url === '/fetch-older') {
        // Simulate the phone answering asynchronously via history-sync.
        const phone = String(body.remote_jid || '').split('@')[0];
        const pages = phoneAnswers.get(phone) || [];
        const page = pages.length ? pages.shift() : null;
        send(200, { ok: true, requested: body.count, message: 'Asked the phone.' });
        if (page) {
          setTimeout(() => {
            fetch(`http://127.0.0.1:${SERVER_PORT}/api/whatsapp/agent/history-sync`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-api-key': AGENT_KEY },
              body: JSON.stringify({
                account_phone: '923000000001',
                chats: [], contacts: [],
                messages: page.map((m) => ({
                  provider_message_id: m.id,
                  remote_jid: `${phone}@s.whatsapp.net`,
                  phone,
                  direction: 'inbound',
                  message_type: 'text',
                  body: m.body,
                  message_timestamp: m.ts,
                })),
              }),
            }).catch(() => {});
          }, 50);
        }
        return;
      }
      if (req.url === '/shutdown') return send(200, { ok: true });
      return send(404, { ok: false });
    });
  });
  await new Promise((r) => stubServer.listen(STUB_PORT, '127.0.0.1', r));
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  const login = await api('/api/login', { method: 'POST', body: { email: 'admin@example.com', password: 'password' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  bearer = login.json.token;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try {
    const { getApps, deleteApp } = await import('firebase-admin/app');
    for (const app of getApps()) { try { await deleteApp(app); } catch { /* ignore */ } }
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { stubServer?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => stubServer?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('integration: sweep pulls older history for known chats, stores source=history', async () => {
  // Seed one stored message per chat (the anchor) via the events endpoint.
  for (const [phone, id] of [[PHONE_A, 'HIST-A-ANCHOR'], [PHONE_B, 'HIST-B-ANCHOR']]) {
    const r = await api('/api/whatsapp/agent/events', {
      method: 'POST', key: AGENT_KEY,
      body: {
        event_type: 'message', provider_message_id: id,
        remote_jid: `${phone}@s.whatsapp.net`, phone, direction: 'inbound',
        message_type: 'text', body: 'anchor', message_timestamp: 1700001000, source: 'live',
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
  // Phone answers: A has one page of 2 older, then silence; B silence.
  phoneAnswers.set(PHONE_A, [[
    { id: 'HIST-A-OLD-1', body: 'older one', ts: 1700000000 },
    { id: 'HIST-A-OLD-2', body: 'older two', ts: 1700000100 },
  ]]);
  phoneAnswers.set(PHONE_B, []);

  const started = await api('/api/whatsapp/sync/history', { method: 'POST', token: bearer, body: {} });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.equal(started.json.ok, true);

  // Poll progress until the sweep finishes (real pacing: 3.5s global,
  // up to 20s answer wait per silent chat — allow generous time).
  let sync = started.json.sync;
  const deadline = Date.now() + 90000;
  while (sync.running && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    sync = (await api('/api/whatsapp/sync/history', { token: bearer })).json.sync;
  }
  assert.equal(sync.running, false, JSON.stringify(sync));
  assert.equal(sync.phase, 'done', JSON.stringify(sync));
  assert.equal(sync.chats_total, 2);
  assert.equal(sync.messages_added, 2);
  assert.ok(stubCalls.some((c) => c.url === '/resync-app-state'), 'discovery resync ran first');
  assert.ok(stubCalls.filter((c) => c.url === '/fetch-older').length >= 3);

  const threadA = (await api(`/api/whatsapp/messages?phone=${PHONE_A}&per_page=500`, { token: bearer })).json.data;
  const old = threadA.filter((m) => m.provider_message_id.startsWith('HIST-A-OLD'));
  assert.equal(old.length, 2);
  assert.ok(old.every((m) => m.source === 'history'), 'older rows never toast (source=history)');
  const live = (await api(`/api/whatsapp/messages?phone=${PHONE_A}&per_page=500&source=live`, { token: bearer })).json.data;
  assert.equal(live.some((m) => m.provider_message_id.startsWith('HIST-A-OLD')), false);
});

test('anchor: inbound PN-jid row wins over older LID/failed/local rows', async () => {
  const { pool } = (await import('../src/db.js')).default;
  const { pickAnchorFromDb } = (await import('../src/services/whatsappHistorySync.js')).default;
  const phone = '923005553333';
  const rows = [
    // [provider_id, remote_jid, direction, ts, status]
    ['local-123', `${phone}@s.whatsapp.net`, 'outbound', 1600000000, 'sent'],
    ['FAILED-1', `${phone}@s.whatsapp.net`, 'outbound', 1600000100, 'failed'],
    ['LID-OLD', '123456789@lid', 'inbound', 1600000200, 'received'],
    ['PN-INBOUND', `${phone}@s.whatsapp.net`, 'inbound', 1600000300, 'received'],
    ['PN-NEWER', `${phone}@s.whatsapp.net`, 'inbound', 1600000400, 'received'],
  ];
  for (const [id, jid, dir, ts, status] of rows) {
    await pool.query(
      'INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, jid, phone, dir, 'text', 'x', ts, status, 'live'],
    );
  }
  const anchor = await pickAnchorFromDb(phone);
  assert.equal(anchor.providerMessageId, 'PN-INBOUND');
  assert.equal(anchor.remoteJid, `${phone}@s.whatsapp.net`);
  assert.equal(anchor.fromMe, false);
});

test('diagnostics: ON_DEMAND history batches counted, empty answers visible', async () => {
  const { recordHistoryBatch, historySyncOrchestrator } = (await import('../src/services/whatsappHistorySync.js')).default;
  const before = historySyncOrchestrator.snapshot().history_batches;
  recordHistoryBatch({ syncType: 6, progress: 100, chats: 0, messagesReceived: 0, messagesStored: 0 });
  recordHistoryBatch({ syncType: 6, progress: 100, chats: 1, messagesReceived: 50, messagesStored: 48 });
  recordHistoryBatch({ syncType: 3, progress: 100, chats: 10, messagesReceived: 200, messagesStored: 200 });
  const after = historySyncOrchestrator.snapshot().history_batches;
  assert.equal(after.on_demand_batches, before.on_demand_batches + 2);
  assert.equal(after.on_demand_empty_batches, before.on_demand_empty_batches + 1);
  assert.equal(after.on_demand_messages_received, before.on_demand_messages_received + 50);
  assert.equal(after.on_demand_messages_stored, before.on_demand_messages_stored + 48);
  assert.ok(after.last_on_demand_at);
});

test('orchestrator: empty ON_DEMAND answer counts as answered/exhausted, not no-answer', async () => {
  const { deps } = fakeWorld({
    chats: [{ phone: '923000000009' }],
    answers: { '923000000009': [0] },
  });
  let batches = 0;
  const origFetch = deps.fetchOlder;
  deps.fetchOlder = async (args) => { batches += 1; return origFetch(args); };
  deps.historyBatches = () => ({ on_demand_batches: batches });
  const orch = createHistorySyncOrchestrator(deps);
  await orch.start({});
  const done = await orch.whenIdle();
  assert.equal(done.answers_seen, 1);
  assert.equal(done.chats_exhausted, 1);
  assert.equal(done.chats_no_answer, 0);
});

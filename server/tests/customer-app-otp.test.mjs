// City Pharmacy WhatsApp OTP (desktop service) — mock Firestore/Auth/
// WhatsApp, no live Firebase, no real WhatsApp, no shop credentials.
// Covers: send + secret hash, register verify (claims merge + profile),
// wrong attempts/attempts_left, lockout, expiry, cooldown, hourly cap,
// stale-pending desktop-offline expiry, WhatsApp-disconnected failure,
// reset custom token, idempotent no-resend, validation rejections,
// listener-driven flow, and plain-code hygiene (Firestore docs, logs,
// whatsapp_messages record body on local-agent AND Cloud paths).
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Scratch SQLite for the whatsappAgent record-body tests. Set before
// anything requires the DB pool.
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-otp-${process.pid}-`));
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.CUSTOMER_APP_RELAY = 'file';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const otp = require('../src/services/customerAppOtp.js');

const PHONE = '+923001234567';
const CODE = '482916';
const T0 = Date.parse('2026-12-16T08:00:00.000Z');
const sha = (requestId, code) => crypto.createHash('sha256')
  .update(`${requestId}:${code}`).digest('hex');

// ---- Mock Firestore -------------------------------------------------
class MockFirestore {
  constructor() {
    this.store = new Map(); // collection -> Map(id -> data)
    this.listeners = [];
  }

  col(name) {
    if (!this.store.has(name)) this.store.set(name, new Map());
    return this.store.get(name);
  }

  docData(collection, id) {
    const data = this.col(collection).get(id);
    return data === undefined ? null : structuredClone(data);
  }

  seed(collection, id, data) {
    this.col(collection).set(id, structuredClone(data));
  }

  allDocsJson() {
    const out = {};
    for (const [name, docs] of this.store) out[name] = Object.fromEntries(docs);
    return JSON.stringify(out);
  }

  notify(collection, id) {
    for (const listener of this.listeners) {
      if (listener.collection !== collection) continue;
      const data = this.col(collection).get(id);
      const matches = data !== undefined && listener.matches(data);
      const wasKnown = listener.known.has(id);
      if (matches) listener.known.add(id); else listener.known.delete(id);
      if (!matches && !wasKnown) continue;
      const type = !matches ? 'removed' : wasKnown ? 'modified' : 'added';
      const doc = {
        id,
        exists: data !== undefined,
        data: () => (data === undefined ? undefined : structuredClone(data)),
      };
      queueMicrotask(() => listener.onNext({ docChanges: () => [{ type, doc }] }));
    }
  }

  collection(name) {
    const self = this;
    const snapOf = (entries) => ({
      forEach: (fn) => entries.forEach(([id, data]) => fn({
        id, exists: true, data: () => structuredClone(data),
      })),
      docs: entries.map(([id, data]) => ({
        id, exists: true, data: () => structuredClone(data),
      })),
    });
    return {
      doc(id) {
        return {
          id,
          async set(data, opts = {}) {
            const prev = opts.merge ? (self.col(name).get(id) || {}) : {};
            self.col(name).set(id, { ...prev, ...structuredClone(data) });
            self.notify(name, id);
          },
          async get() {
            const data = self.col(name).get(id);
            return {
              id,
              exists: data !== undefined,
              data: () => (data === undefined ? undefined : structuredClone(data)),
            };
          },
          async delete() {
            self.col(name).delete(id);
            self.notify(name, id);
          },
        };
      },
      where(field, op, value) {
        const matches = (data) => (op === 'in'
          ? value.includes(data[field]) : data[field] === value);
        return {
          async get() {
            return snapOf([...self.col(name).entries()]
              .filter(([, d]) => matches(d)));
          },
          onSnapshot(onNext, onError) {
            const listener = {
              collection: name, matches, onNext, onError, known: new Set(),
            };
            self.listeners.push(listener);
            const changes = [...self.col(name).entries()]
              .filter(([, d]) => matches(d))
              .map(([id, data]) => {
                listener.known.add(id);
                return {
                  type: 'added',
                  doc: { id, exists: true, data: () => structuredClone(data) },
                };
              });
            queueMicrotask(() => onNext({ docChanges: () => changes }));
            return () => {
              self.listeners = self.listeners.filter((l) => l !== listener);
            };
          },
        };
      },
    };
  }
}

// ---- Mock Firebase Auth ----------------------------------------------
class MockAuth {
  constructor() {
    this.users = new Map(); // uid -> {uid,email,phoneNumber,customClaims}
    this.claimsCalls = [];
    this.tokenCalls = [];
  }

  addUser(user) {
    this.users.set(user.uid, { customClaims: {}, ...user });
    return this.users.get(user.uid);
  }

  notFound() {
    return Object.assign(new Error('no user'), { code: 'auth/user-not-found' });
  }

  async getUser(uid) {
    const user = this.users.get(uid);
    if (!user) throw this.notFound();
    return structuredClone(user);
  }

  async getUserByEmail(email) {
    const user = [...this.users.values()].find((u) => u.email === email);
    if (!user) throw this.notFound();
    return structuredClone(user);
  }

  async getUserByPhoneNumber(phone) {
    const user = [...this.users.values()].find((u) => u.phoneNumber === phone);
    if (!user) throw this.notFound();
    return structuredClone(user);
  }

  async setCustomUserClaims(uid, claims) {
    this.claimsCalls.push({ uid, claims: structuredClone(claims) });
    this.users.get(uid).customClaims = structuredClone(claims);
  }

  async createCustomToken(uid) {
    this.tokenCalls.push(uid);
    return `custom-token-for-${uid}`;
  }
}

function makeHarness({ sendResult = { ok: true, status: 'sent' }, sendRetryDelaysMs = [] } = {}) {
  const db = new MockFirestore();
  const auth = new MockAuth();
  const sends = [];
  const logs = [];
  let nowMs = T0;
  const service = otp.createCustomerOtpService({
    db,
    auth,
    sendWhatsAppMessage: async (args) => {
      sends.push(structuredClone(args));
      return typeof sendResult === 'function' ? sendResult(args) : sendResult;
    },
    now: () => nowMs,
    generateCode: () => CODE,
    retryBaseMs: 0,
    sendRetryDelaysMs,
    sleep: async () => {},
    logger: {
      log: (...a) => logs.push(a.join(' ')),
      error: (...a) => logs.push(a.join(' ')),
    },
  });
  return {
    db, auth, sends, logs, service,
    setNow: (ms) => { nowMs = ms; },
    now: () => nowMs,
  };
}

function seedRequest(h, id, overrides = {}) {
  h.db.seed('customer_otp_requests', id, {
    uid: 'uid-register-1',
    phone_e164: PHONE,
    purpose: 'register',
    status: 'pending',
    created_at: new Date(h.now()).toISOString(),
    ...overrides,
  });
}

async function clientAttempt(h, id, code, atMs) {
  await h.db.collection('customer_otp_requests').doc(id).set({
    attempt_hash: sha(id, code),
    attempt_at: new Date(atMs).toISOString(),
  }, { merge: true });
  return h.service.handleRequest(id);
}

function registerUser(h, overrides = {}) {
  return h.auth.addUser({
    uid: 'uid-register-1',
    email: otp.syntheticEmail(PHONE),
    customClaims: { existing_claim: 'keep-me' },
    ...overrides,
  });
}

test('send: secret holds only the hash, request stamped sent, WhatsApp gets the code sensitively', async () => {
  const h = makeHarness();
  registerUser(h);
  seedRequest(h, 'req-send');
  const result = await h.service.handleRequest('req-send');
  assert.equal(result.outcome, 'sent');

  const req = h.db.docData('customer_otp_requests', 'req-send');
  assert.equal(req.status, 'sent');
  assert.equal(req.attempts_left, 5);
  assert.equal(req.sent_at, new Date(T0).toISOString());
  assert.equal(req.expires_at, new Date(T0 + 5 * 60 * 1000).toISOString());
  assert.match(req.customer_message, /WhatsApp/);

  const secret = h.db.docData('customer_otp_secrets', 'req-send');
  assert.equal(secret.expected_hash, sha('req-send', CODE));
  assert.equal(secret.expires_at, req.expires_at);
  assert.equal(secret.attempts, 0);
  assert.equal(secret.uid, 'uid-register-1');
  assert.equal(secret.phone, PHONE);
  assert.equal(secret.purpose, 'register');

  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].phone, PHONE);
  assert.equal(h.sends[0].sensitive, true);
  assert.match(h.sends[0].message, new RegExp(CODE));

  // Plain code nowhere in Firestore or logs.
  assert.ok(!h.db.allDocsJson().includes(CODE), 'code leaked into Firestore');
  assert.ok(!h.logs.join('\n').includes(CODE), 'code leaked into logs');

  // Idempotent: handling the sent doc again never re-sends.
  const again = await h.service.handleRequest('req-send');
  assert.equal(again.outcome, 'skipped');
  assert.equal(h.sends.length, 1);
});

test('register verify: claims merged (existing kept), profile stamped, secret deleted', async () => {
  const h = makeHarness();
  registerUser(h);
  h.db.seed('customer_profiles', 'uid-register-1', {
    uid: 'uid-register-1', name: 'Test Patient', phone_e164: PHONE,
  });
  seedRequest(h, 'req-verify');
  await h.service.handleRequest('req-verify');
  const result = await clientAttempt(h, 'req-verify', CODE, T0 + 30 * 1000);
  assert.equal(result.outcome, 'verified');

  const req = h.db.docData('customer_otp_requests', 'req-verify');
  assert.equal(req.status, 'verified');
  assert.equal(req.attempt_hash, null, 'attempt hash cleared after processing');
  assert.ok(req.verified_at);
  assert.equal(h.db.docData('customer_otp_secrets', 'req-verify'), null);

  assert.equal(h.auth.claimsCalls.length, 1);
  assert.deepEqual(h.auth.claimsCalls[0], {
    uid: 'uid-register-1',
    claims: {
      existing_claim: 'keep-me',
      wa_phone_verified: true,
      wa_phone: PHONE,
    },
  });
  const profile = h.db.docData('customer_profiles', 'uid-register-1');
  assert.equal(profile.name, 'Test Patient', 'profile merge keeps name');
  assert.equal(profile.phone_verified_at, new Date(T0).toISOString());
});

test('wrong code: attempts_left counts down, replay does not double-count, lockout at 5', async () => {
  const h = makeHarness();
  registerUser(h);
  seedRequest(h, 'req-wrong');
  await h.service.handleRequest('req-wrong');

  let result = await clientAttempt(h, 'req-wrong', '000000', T0 + 1000);
  assert.deepEqual(result, { outcome: 'wrong', attempts_left: 4 });
  let req = h.db.docData('customer_otp_requests', 'req-wrong');
  assert.equal(req.status, 'wrong');
  assert.equal(req.attempts_left, 4);
  assert.equal(h.db.docData('customer_otp_secrets', 'req-wrong').attempts, 1);

  // Listener replay of the same processed attempt: no extra burn.
  await h.db.collection('customer_otp_requests').doc('req-wrong').set({
    attempt_hash: sha('req-wrong', '000000'),
    attempt_at: new Date(T0 + 1000).toISOString(),
  }, { merge: true });
  result = await h.service.handleRequest('req-wrong');
  assert.equal(result.outcome, 'skipped');
  assert.equal(h.db.docData('customer_otp_secrets', 'req-wrong').attempts, 1);

  for (let i = 2; i <= 4; i += 1) {
    result = await clientAttempt(h, 'req-wrong', '111111', T0 + i * 1000);
    assert.equal(result.outcome, 'wrong');
    assert.equal(result.attempts_left, 5 - i);
  }
  result = await clientAttempt(h, 'req-wrong', '222222', T0 + 5000);
  assert.equal(result.outcome, 'locked');
  req = h.db.docData('customer_otp_requests', 'req-wrong');
  assert.equal(req.status, 'locked');
  assert.equal(req.attempts_left, 0);
  assert.match(req.customer_message, /Too many wrong attempts/);
  assert.equal(h.db.docData('customer_otp_secrets', 'req-wrong'), null,
    'secret deleted on lockout');
  assert.equal(h.auth.claimsCalls.length, 0);
});

test('expiry: correct code after 5 minutes is expired, secret deleted', async () => {
  const h = makeHarness();
  registerUser(h);
  seedRequest(h, 'req-expired');
  await h.service.handleRequest('req-expired');
  h.setNow(T0 + 5 * 60 * 1000 + 1000);
  const result = await clientAttempt(h, 'req-expired', CODE, h.now());
  assert.equal(result.outcome, 'expired');
  const req = h.db.docData('customer_otp_requests', 'req-expired');
  assert.equal(req.status, 'expired');
  assert.match(req.customer_message, /expired/);
  assert.equal(h.db.docData('customer_otp_secrets', 'req-expired'), null);
  assert.equal(h.auth.claimsCalls.length, 0);
});

test('stale pending (>10 min, desktop offline) expires without sending', async () => {
  const h = makeHarness();
  registerUser(h);
  seedRequest(h, 'req-stale', {
    created_at: new Date(T0 - 11 * 60 * 1000).toISOString(),
  });
  const result = await h.service.handleRequest('req-stale');
  assert.equal(result.outcome, 'expired');
  const req = h.db.docData('customer_otp_requests', 'req-stale');
  assert.equal(req.status, 'expired');
  assert.equal(req.error_code, 'desktop_offline');
  assert.match(req.customer_message, /shop computer was offline/);
  assert.equal(h.sends.length, 0);
});

test('cooldown: second send within 60s fails with retry_after; after 60s it sends', async () => {
  const h = makeHarness();
  registerUser(h);
  seedRequest(h, 'req-first');
  await h.service.handleRequest('req-first');

  h.setNow(T0 + 30 * 1000);
  seedRequest(h, 'req-second');
  let result = await h.service.handleRequest('req-second');
  assert.equal(result.outcome, 'failed');
  assert.equal(result.code, 'otp_cooldown');
  const req = h.db.docData('customer_otp_requests', 'req-second');
  assert.equal(req.status, 'failed');
  assert.equal(req.retry_after_seconds, 30);
  assert.equal(h.sends.length, 1, 'no WhatsApp message during cooldown');

  h.setNow(T0 + 61 * 1000);
  seedRequest(h, 'req-third');
  result = await h.service.handleRequest('req-third');
  assert.equal(result.outcome, 'sent');
  assert.equal(h.sends.length, 2);
});

test('hourly cap: 6th send within an hour is rate-limited', async () => {
  const h = makeHarness();
  registerUser(h);
  for (let i = 0; i < 5; i += 1) {
    h.setNow(T0 + i * 61 * 1000);
    seedRequest(h, `req-hour-${i}`);
    const r = await h.service.handleRequest(`req-hour-${i}`);
    assert.equal(r.outcome, 'sent', `send ${i + 1}`);
  }
  h.setNow(T0 + 5 * 61 * 1000);
  seedRequest(h, 'req-hour-6');
  const result = await h.service.handleRequest('req-hour-6');
  assert.equal(result.outcome, 'failed');
  assert.equal(result.code, 'otp_rate_limited');
  assert.ok(h.db.docData('customer_otp_requests', 'req-hour-6')
    .retry_after_seconds > 0);
  assert.equal(h.sends.length, 5);
});

test('WhatsApp disconnected: failed with shop wording, secret deleted, no cooldown stamp', async () => {
  const h = makeHarness({
    sendResult: { ok: false, status: 'not_connected', message: 'agent down' },
  });
  registerUser(h);
  seedRequest(h, 'req-offline');
  const result = await h.service.handleRequest('req-offline');
  assert.equal(result.outcome, 'failed');
  assert.equal(result.code, 'whatsapp_unavailable');
  const req = h.db.docData('customer_otp_requests', 'req-offline');
  assert.equal(req.status, 'failed');
  assert.match(req.customer_message, /WhatsApp is disconnected/);
  assert.equal(req.sent_at, undefined, 'failed send must not start cooldown');
  assert.equal(h.db.docData('customer_otp_secrets', 'req-offline'), null);
  assert.ok(!h.db.allDocsJson().includes(CODE));
});

test('validation: register phone mismatch and reset unknown account never send', async () => {
  const h = makeHarness();
  // Account exists but for a different number.
  h.auth.addUser({ uid: 'uid-register-1', email: otp.syntheticEmail('+923219876543') });
  seedRequest(h, 'req-mismatch');
  let result = await h.service.handleRequest('req-mismatch');
  assert.equal(result.code, 'phone_mismatch');
  assert.equal(h.sends.length, 0);

  seedRequest(h, 'req-reset-none', { uid: 'anon-1', purpose: 'reset' });
  result = await h.service.handleRequest('req-reset-none');
  assert.equal(result.code, 'account_not_found');
  assert.match(h.db.docData('customer_otp_requests', 'req-reset-none')
    .customer_message, /No account/);
  assert.equal(h.sends.length, 0);

  seedRequest(h, 'req-bad-phone', { phone_e164: '03001234567' });
  result = await h.service.handleRequest('req-bad-phone');
  assert.equal(result.code, 'invalid_request');
  assert.equal(h.sends.length, 0);
});

test('reset verify: custom token for the account uid on the request doc, secret deleted', async () => {
  const h = makeHarness();
  h.auth.addUser({ uid: 'uid-account-9', email: otp.syntheticEmail(PHONE) });
  seedRequest(h, 'req-reset', { uid: 'anon-session-1', purpose: 'reset' });
  let result = await h.service.handleRequest('req-reset');
  assert.equal(result.outcome, 'sent');
  assert.equal(
    h.db.docData('customer_otp_secrets', 'req-reset').account_uid,
    'uid-account-9');

  result = await clientAttempt(h, 'req-reset', CODE, T0 + 2000);
  assert.equal(result.outcome, 'verified');
  const req = h.db.docData('customer_otp_requests', 'req-reset');
  assert.equal(req.status, 'verified');
  assert.equal(req.reset_token, 'custom-token-for-uid-account-9');
  assert.deepEqual(h.auth.tokenCalls, ['uid-account-9']);
  assert.equal(h.db.docData('customer_otp_secrets', 'req-reset'), null);
  assert.ok(!h.db.allDocsJson().includes(CODE), 'code leaked into Firestore');
  assert.ok(!h.logs.join('\n').includes(CODE), 'code leaked into logs');
});

test('reset legacy account: found by phone_number when no synthetic email', async () => {
  const h = makeHarness();
  h.auth.addUser({ uid: 'uid-legacy', email: 'real@example.com', phoneNumber: PHONE });
  seedRequest(h, 'req-reset-legacy', { uid: 'anon-2', purpose: 'reset' });
  const result = await h.service.handleRequest('req-reset-legacy');
  assert.equal(result.outcome, 'sent');
  assert.equal(
    h.db.docData('customer_otp_secrets', 'req-reset-legacy').account_uid,
    'uid-legacy');
});

test('interrupted send (secret exists, still pending) never re-sends', async () => {
  const h = makeHarness();
  registerUser(h);
  seedRequest(h, 'req-crash');
  h.db.seed('customer_otp_secrets', 'req-crash', {
    expected_hash: sha('req-crash', CODE),
    expires_at: new Date(T0 + 5 * 60 * 1000).toISOString(),
    attempts: 0, uid: 'uid-register-1', phone: PHONE, purpose: 'register',
    created_at: new Date(T0).toISOString(),
  });
  const result = await h.service.handleRequest('req-crash');
  assert.equal(result.code, 'send_interrupted');
  assert.equal(h.sends.length, 0, 'must not double-send after a crash');
  assert.equal(h.db.docData('customer_otp_requests', 'req-crash').status, 'failed');
});

test('listener flow: pending doc sends, attempt update verifies, sequential', async () => {
  const h = makeHarness();
  registerUser(h);
  seedRequest(h, 'req-live');
  assert.equal(await h.service.start(), true);
  await h.service.whenIdle();
  // Initial snapshot is delivered on a microtask; drain again.
  await new Promise((r) => setImmediate(r));
  await h.service.whenIdle();
  assert.equal(h.db.docData('customer_otp_requests', 'req-live').status, 'sent');

  await h.db.collection('customer_otp_requests').doc('req-live').set({
    attempt_hash: sha('req-live', CODE),
    attempt_at: new Date(T0 + 3000).toISOString(),
  }, { merge: true });
  await new Promise((r) => setImmediate(r));
  await h.service.whenIdle();
  assert.equal(h.db.docData('customer_otp_requests', 'req-live').status, 'verified');
  assert.equal(h.sends.length, 1);
  h.service.stop();
  assert.equal(h.service.isStarted(), false);
});

test('firestore.rules: OTP mailbox, secrets denied, wa/legacy verified orders+profile', () => {
  for (const rel of ['server/firestore.rules',
    'city-pharmacy-android/firestore.rules.example']) {
    const rules = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(rules, /match \/customer_otp_requests\/\{requestId\}/, rel);
    assert.match(rules, /request\.resource\.data\.status == 'pending'/, rel);
    assert.match(rules, /purpose in \['register', 'reset'\]/, rel);
    assert.match(rules, /hasOnly\(\s*\['uid', 'phone_e164', 'purpose', 'status', 'created_at'\]\)/, rel);
    assert.match(rules, /resource\.data\.status in \['sent', 'wrong'\]/, rel);
    assert.match(rules, /hasOnly\(\['attempt_hash', 'attempt_at'\]\)/, rel);
    assert.match(rules, /hasOnly\(\['reset_token'\]\)/, rel);
    assert.match(rules, /match \/customer_otp_secrets\/\{requestId\} \{\s+allow read, write: if false;/, rel);
    // Verified via wa claims OR legacy phone_number, order phone equal.
    assert.match(rules, /wa_phone_verified/, rel);
    assert.match(rules, /function anyPhoneVerified\(\)/, rel);
    assert.match(rules, /allow create: if anyPhoneVerified\(\)/, rel);
    assert.match(rules, /verifiedPhoneIs\(request\.resource\.data\.payload\.customer\.phone\)/, rel);
    assert.match(rules, /verifiedPhoneIs\(request\.resource\.data\.phone_e164\)/, rel);
    // Client can never write phone_verified_at.
    assert.doesNotMatch(rules,
      /hasOnly\(\[[^\]]*'phone_verified_at'/, rel);
  }
  const server = fs.readFileSync(path.join(REPO_ROOT, 'server/firestore.rules'), 'utf8');
  const android = fs.readFileSync(
    path.join(REPO_ROOT, 'city-pharmacy-android/firestore.rules.example'), 'utf8');
  assert.equal(server, android, 'rules copies must stay identical');
});

// ---- whatsappAgent sensitive redaction (record body) ------------------
let pool;
let whatsappAgent;
before(async () => {
  pool = require('../src/db.js').pool;
  await pool.query(`CREATE TABLE whatsapp_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, shop_id INTEGER,
    provider_message_id TEXT UNIQUE, remote_jid TEXT, phone TEXT,
    direction TEXT, message_type TEXT, body TEXT, media_path TEXT,
    media_mime TEXT, media_size INTEGER, media_name TEXT,
    message_timestamp INTEGER, status TEXT, error TEXT)`);
  await pool.query(`CREATE TABLE whatsapp_contacts (
    shop_id INTEGER, phone TEXT, display_name TEXT, updated_at TEXT,
    UNIQUE(shop_id, phone))`);
  await pool.query(`CREATE TABLE settings (
    id INTEGER PRIMARY KEY, whatsapp_access_token TEXT,
    whatsapp_phone_number_id TEXT, whatsapp_api_version TEXT)`);
  await pool.query('INSERT INTO settings (id) VALUES (1)');
  whatsappAgent = require('../src/services/whatsappAgent.js');
});

async function recordedBodies() {
  const [rows] = await pool.query(
    'SELECT body, status FROM whatsapp_messages ORDER BY id');
  return rows;
}

test('sensitive send via local agent: delivered, record body redacted', async () => {
  const realFetch = global.fetch;
  const agentCalls = [];
  global.fetch = async (url, opts = {}) => {
    agentCalls.push({ url: String(url), body: opts.body });
    if (String(url).endsWith('/status')) {
      return { ok: true, status: 200, json: async () => ({ status: 'connected' }) };
    }
    return {
      ok: true, status: 200,
      json: async () => ({ message_id: 'wamid-local-1', recipient: '923001234567@s.whatsapp.net' }),
    };
  };
  try {
    const result = await whatsappAgent.sendWhatsAppMessage({
      phone: PHONE,
      message: otp.otpMessage(CODE, 'register'),
      sensitive: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.channel, 'local_agent');
    // The sidecar received the real code...
    assert.ok(agentCalls.some((c) => String(c.body || '').includes(CODE)));
    // ...but the DB record does not.
    const rows = await recordedBodies();
    const last = rows[rows.length - 1];
    assert.equal(last.body, '[OTP code hidden]');
    assert.equal(last.status, 'sent');
    assert.ok(!JSON.stringify(rows).includes(CODE));
  } finally {
    global.fetch = realFetch;
  }
});

test('sensitive send via Cloud fallback: record body redacted, no wa.me leak', async () => {
  await pool.query(
    `UPDATE settings SET whatsapp_access_token = 'test-token',
     whatsapp_phone_number_id = '12345', whatsapp_api_version = 'v21.0'
     WHERE id = 1`);
  const realFetch = global.fetch;
  let graphBody = null;
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('graph.facebook.com')) {
      graphBody = opts.body;
      return {
        ok: true, status: 200,
        json: async () => ({ messages: [{ id: 'wamid-cloud-1' }] }),
      };
    }
    throw new Error('agent unreachable'); // local sidecar down
  };
  try {
    const result = await whatsappAgent.sendWhatsAppMessage({
      phone: PHONE,
      message: otp.otpMessage(CODE, 'reset'),
      sensitive: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.channel, 'cloud_api');
    assert.ok(String(graphBody).includes(CODE), 'cloud payload carries the code');
    const rows = await recordedBodies();
    assert.equal(rows[rows.length - 1].body, '[OTP code hidden]');
    assert.ok(!JSON.stringify(rows).includes(CODE));
  } finally {
    global.fetch = realFetch;
  }
});

test('sensitive send failure (nothing connected): record redacted, no wa.me_url', async () => {
  await pool.query(
    `UPDATE settings SET whatsapp_access_token = NULL,
     whatsapp_phone_number_id = NULL WHERE id = 1`);
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('agent unreachable'); };
  try {
    const result = await whatsappAgent.sendWhatsAppMessage({
      phone: PHONE,
      message: otp.otpMessage(CODE, 'register'),
      sensitive: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'not_connected');
    assert.equal(result.wa_me_url, undefined,
      'wa.me link would embed the code in the URL');
    assert.ok(!JSON.stringify(result).includes(CODE));
    const rows = await recordedBodies();
    assert.equal(rows[rows.length - 1].body, '[OTP code hidden]');
    assert.equal(rows[rows.length - 1].status, 'failed');
    assert.ok(!JSON.stringify(rows).includes(CODE));
  } finally {
    global.fetch = realFetch;
  }
});

test('non-sensitive send still records the real body (no behaviour change)', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).endsWith('/status')) {
      return { ok: true, status: 200, json: async () => ({ status: 'connected' }) };
    }
    return {
      ok: true, status: 200,
      json: async () => ({ message_id: 'wamid-plain-1', recipient: '923001234567@s.whatsapp.net' }),
    };
  };
  try {
    const result = await whatsappAgent.sendWhatsAppMessage({
      phone: PHONE, message: 'Your order is ready for pickup.',
    });
    assert.equal(result.ok, true);
    const rows = await recordedBodies();
    assert.equal(rows[rows.length - 1].body, 'Your order is ready for pickup.');
  } finally {
    global.fetch = realFetch;
  }
});

test('WhatsApp reconnecting: pre-dispatch failure held pending, retried, then sent', async () => {
  let calls = 0;
  const h = makeHarness({
    sendRetryDelaysMs: [1, 1],
    sendResult: () => (++calls === 1
      ? { ok: false, status: 'not_connected', message: 'agent down' }
      : { ok: true, status: 'sent' }),
  });
  registerUser(h);
  seedRequest(h, 'req-reconnect');
  const result = await h.service.handleRequest('req-reconnect');
  assert.equal(result.outcome, 'sent');
  assert.equal(h.sends.length, 2, 'one retry after reconnect');
  const req = h.db.docData('customer_otp_requests', 'req-reconnect');
  assert.equal(req.status, 'sent');
  assert.equal(h.service.getHealth().last_sent_at !== null, true);
  assert.equal(h.service.getHealth().last_error, null);
});

test('distinct errors: not-on-WhatsApp is not retried and says check the number', async () => {
  const h = makeHarness({
    sendRetryDelaysMs: [1, 1],
    sendResult: { ok: false, status: 'failed', message: 'number is not on WhatsApp' },
  });
  registerUser(h);
  seedRequest(h, 'req-not-wa');
  const result = await h.service.handleRequest('req-not-wa');
  assert.equal(result.code, 'whatsapp_not_registered');
  assert.equal(h.sends.length, 1, 'ambiguous/permanent failure never auto-retries');
  assert.match(h.db.docData('customer_otp_requests', 'req-not-wa').customer_message,
    /does not appear to be on WhatsApp/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const discoveryClient = require('../../electron/terminal/discoveryClient.cjs');
const { createTerminalStore } = require('../../electron/terminal/terminalStore.cjs');
const { createPendingOps } = require('../../electron/terminal/pendingOps.cjs');
const { createPairingClient, describeRefusal, fingerprintMatches, pinnedRequest } =
  require('../../electron/terminal/pairingClient.cjs');
const serverDiscovery = require('../src/services/discovery.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'karobar-1c-'));
const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`enc:${s}`),
  decryptString: (b) => b.toString().replace(/^enc:/, ''),
};
const identity = (uuid, shop, fp) => ({
  server_uuid: uuid, shop_name: shop, fingerprint: fp, hostname: 'shop-pc',
  tls_port: 3443, protocol_version: 1,
});

test('discovery: parses server advertisement, lists ALL servers, human picks', () => {
  const a = discoveryClient.parseResponse(
    serverDiscovery.buildResponse(identity('uuid-a', 'City Pharmacy', 'AA:BB'), { pairingOpen: true }), '192.168.1.10');
  const b = discoveryClient.parseResponse(
    serverDiscovery.buildResponse(identity('uuid-b', 'Neighbour Shop', 'CC:DD'), {}), '192.168.1.11');
  assert.equal(a.length, 1);
  assert.equal(a[0].shopName, 'City Pharmacy');
  assert.equal(a[0].fingerprint, 'AA:BB');
  assert.equal(a[0].port, 3443);
  assert.equal(a[0].pairingOpen, true);
  const merged = discoveryClient.mergeServers(a, b);
  assert.equal(merged.length, 2); // never first-responder: both listed
  assert.deepEqual(merged.map((s) => s.serverUuid).sort(), ['uuid-a', 'uuid-b']);
  // same server twice dedupes by uuid
  assert.equal(discoveryClient.mergeServers(merged, a).length, 2);
  assert.ok(discoveryClient.buildQuery().length > 12);
});

test('store: credential encrypted at rest, never plaintext; refuses without safeStorage', () => {
  const file = path.join(tmp(), 'terminal.json');
  const store = createTerminalStore({ filePath: file, safeStorage: fakeSafeStorage });
  const server = { serverUuid: 'u1', shopName: 'City', fingerprint: 'AA', host: '192.168.1.10', port: 3443 };
  store.savePairing({ server, requestId: 7, pairingSecret: 'pair-secret' });
  assert.ok(!fs.readFileSync(file, 'utf8').includes('pair-secret'));
  store.saveCredential('3|super-secret');
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('super-secret'));
  assert.equal(store.credential(), '3|super-secret');
  assert.equal(store.isPaired(), true);
  assert.equal(store.pairingSecret(), null);
  const noCrypto = createTerminalStore({
    filePath: path.join(tmp(), 't.json'),
    safeStorage: { isEncryptionAvailable: () => false },
  });
  assert.throws(() => noCrypto.savePairing({ server, requestId: 1, pairingSecret: 'x' }), /Secure storage/);
});

test('pairing machine: join -> waiting -> claim once -> paired', async () => {
  const store = createTerminalStore({ filePath: path.join(tmp(), 't.json'), safeStorage: fakeSafeStorage });
  const calls = [];
  let claims = 0;
  const request = async (opts) => {
    calls.push(opts);
    if (opts.path === '/api/pairing/join') return { status: 201, body: { request_id: 5, pairing_secret: 'ps' } };
    claims += 1;
    if (claims < 3) return { status: 200, body: { status: 'pending' } };
    return { status: 200, body: { status: 'approved', credential: '9|cred' } };
  };
  const client = createPairingClient({ store, request, sleep: async () => {} });
  const server = { serverUuid: 'u1', shopName: 'City', fingerprint: 'AA:BB', host: 'h', port: 3443 };
  assert.equal((await client.join({ server, code: '123456', counterName: 'Counter 2' })).state, 'waiting');
  assert.equal(calls[0].fingerprint, 'AA:BB'); // pinned from discovery
  const done = await client.waitForApproval({});
  assert.equal(done.state, 'paired');
  assert.equal(store.credential(), '9|cred');
});

test('pairing refusals map to plain screens', () => {
  assert.equal(describeRefusal(403, { code: 'terminal_identity_refused', terminal_status: 'blocked' }).screen, 'blocked');
  assert.equal(describeRefusal(403, { code: 'terminal_identity_refused', terminal_status: 'revoked' }).screen, 'revoked');
  assert.equal(describeRefusal(401, { code: 'terminal_identity_invalid' }).screen, 'identity_invalid');
  assert.equal(describeRefusal(200, { status: 'rejected' }).screen, 'rejected');
  assert.equal(describeRefusal(200, { status: 'expired' }).screen, 'expired');
  assert.equal(describeRefusal(410, {}).screen, 'already_delivered');
  assert.equal(describeRefusal(422, { message: 'No seats left' }).screen, 'seat_full');
});

test('pinning: fingerprint match is format-insensitive, mismatch refuses', async () => {
  assert.ok(fingerprintMatches('AA:BB:CC', 'aabbcc'));
  assert.ok(!fingerprintMatches('AA:BB', 'AA:BC'));
  const fakeReq = (fp) => (opts, cb) => {
    const { EventEmitter } = require('events');
    const req = new EventEmitter();
    req.write = () => {}; req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.socket = { getPeerCertificate: () => ({ fingerprint256: fp }) };
      res.resume = () => {};
      cb(res);
      process.nextTick(() => { res.emit('data', Buffer.from('{"ok":true}')); res.emit('end'); });
    };
    return req;
  };
  const ok = await pinnedRequest({ host: 'h', port: 3443, fingerprint: 'AA:BB', path: '/x', requestFn: fakeReq('AA:BB') });
  assert.equal(ok.status, 200);
  await assert.rejects(
    pinnedRequest({ host: 'h', port: 3443, fingerprint: 'AA:BB', path: '/x', requestFn: fakeReq('DD:EE') }),
    (e) => e.code === 'fingerprint_mismatch' && e.screen.screen === 'cert_changed');
});

test('pending ops: persist before send, lockout, uncertain replay same key', () => {
  const file = path.join(tmp(), 'pending.json');
  const ops = createPendingOps({ filePath: file });
  const rec = ops.begin({ operation: 'POST /api/sale-invoices', method: 'POST', urlPath: '/api/sale-invoices', payload: { total: 100 } });
  assert.ok(fs.existsSync(file));
  assert.throws(() => ops.begin({ operation: 'x', method: 'POST', urlPath: '/y', payload: {} }),
    (e) => e.code === 'pending_operation_unresolved');
  // restart: pending becomes uncertain, replay plan reuses key+payload
  const ops2 = createPendingOps({ filePath: file });
  assert.equal(ops2.recoverOnStartup().state, 'uncertain');
  const plan = ops2.replayPlan();
  assert.equal(plan.headers['Idempotency-Key'], rec.idempotency_key);
  assert.deepEqual(plan.payload, { total: 100 });
  assert.equal(ops2.interpretReplay(200, { already_posted: true }).outcome, 'already_posted');
  assert.equal(ops2.interpretReplay(409, {}).outcome, 'payload_conflict');
  assert.equal(ops2.interpretReplay(500, {}).outcome, 'still_uncertain');
  ops2.complete(rec.id, 'invoice-1');
  assert.equal(ops2.unresolved(), null);
});

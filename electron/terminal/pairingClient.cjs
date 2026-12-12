'use strict';
// Pairing client + pinned TLS (Phase 1C). Every request to the shop
// server verifies the certificate fingerprint against the pin taken at
// discovery/pairing. Mismatch = refuse, plain recovery screen, no HTTP
// fallback ever for pairing or POS mutations.
const https = require('https');
const crypto = require('crypto');

function normalizeFingerprint(fp) {
  return String(fp || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
}
function fingerprintMatches(expected, actual) {
  const a = normalizeFingerprint(expected);
  const b = normalizeFingerprint(actual);
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
// Plain-language screens for every refusal state (1A error codes).
function describeRefusal(status, body) {
  const code = body && (body.code || body.error);
  if (code === 'terminal_identity_refused') {
    return body.terminal_status === 'revoked'
      ? { screen: 'revoked', title: 'This counter was removed', message: 'The shop admin removed this counter. It cannot bill. Ask the admin to pair it again if this was a mistake.' }
      : { screen: 'blocked', title: 'This counter is blocked', message: 'The shop admin has blocked this counter. Billing is paused until they unblock it in Server Dashboard.' };
  }
  if (code === 'terminal_identity_invalid' || code === 'terminal_identity_missing') {
    return { screen: 'identity_invalid', title: 'Counter identity not recognised', message: 'The server does not recognise this counter. Ask the admin to check Terminals in Server Dashboard, then pair again.' };
  }
  if (status === 410) return { screen: 'already_delivered', title: 'Credential already delivered', message: 'This pairing already completed once. Ask the admin to rotate the credential or pair this counter again.' };
  if (body && body.status === 'rejected') return { screen: 'rejected', title: 'Pairing not approved', message: body.message || 'The shop admin did not approve this counter.' };
  if (body && body.status === 'expired') return { screen: 'expired', title: 'Pairing expired', message: body.message || 'This pairing request expired. Pair again with a fresh code.' };
  if (status === 429) return { screen: 'rate_limited', title: 'Too many attempts', message: 'Too many wrong codes. Wait a few minutes, then try with a fresh code from the admin.' };
  if (status === 422 && /seat/i.test(String(body && body.message))) {
    return { screen: 'seat_full', title: 'No counter seats left', message: 'All counter seats in the licence are in use. The admin can add a seat or revoke an old counter.' };
  }
  return { screen: 'error', title: 'Something went wrong', message: (body && body.message) || `The server refused the request (${status}).` };
}

// One pinned-TLS JSON request. requestFn injectable for tests.
function pinnedRequest({ host, port, fingerprint, method = 'POST', path: urlPath, body, headers = {}, timeoutMs = 10000, requestFn }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = (requestFn || https.request)({
      host, port, method, path: urlPath,
      rejectUnauthorized: false, // self-signed by design; pinning below is the check
      headers: { 'Content-Type': 'application/json', ...(payload ? { 'Content-Length': payload.length } : {}), ...headers },
      timeout: timeoutMs,
    }, (res) => {
      const cert = res.socket && res.socket.getPeerCertificate && res.socket.getPeerCertificate();
      const actual = cert && (cert.fingerprint256 || cert.fingerprint);
      if (fingerprint && !fingerprintMatches(fingerprint, actual)) {
        res.resume();
        const err = new Error('Server certificate changed');
        err.code = 'fingerprint_mismatch';
        err.expected = fingerprint; err.actual = actual || null;
        err.screen = { screen: 'cert_changed', title: 'Shop server identity changed',
          message: 'This counter expected a different server certificate. This happens after a legitimate server restore or identity rotation — or if another PC is pretending to be the shop server. Do not continue until the admin confirms the new fingerprint shown in Server Dashboard.' };
        return reject(err);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => {
      if (e.code === 'fingerprint_mismatch') return reject(e);
      const err = new Error('Cannot reach the shop server');
      err.code = 'server_unreachable'; err.cause = e;
      err.screen = { screen: 'unreachable', title: 'Cannot reach the shop server',
        message: 'Check the main PC is on, Karobar is running there with server mode on, and both PCs are on the same shop network. This counter will keep trying.' };
      reject(err);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

// Pairing state machine: join -> waiting -> claim (exactly once).
function createPairingClient({ store, request = pinnedRequest, pollMs = 3000, sleep }) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  return {
    async join({ server, code, counterName, hostname, shellVersion }) {
      const res = await request({
        host: server.host, port: server.port, fingerprint: server.fingerprint,
        path: '/api/pairing/join',
        body: { code, name: counterName, uuid: store.deviceUuid(), hostname, shell_version: shellVersion },
      });
      if ((res.status !== 200 && res.status !== 201) || !res.body || !res.body.pairing_secret) {
        return { state: 'refused', ...describeRefusal(res.status, res.body), status: res.status };
      }
      store.savePairing({ server, requestId: res.body.request_id, pairingSecret: res.body.pairing_secret });
      return { state: 'waiting', requestId: res.body.request_id, expiresAt: res.body.expires_at };
    },
    async claimOnce() {
      const cur = store.read();
      if (!cur || cur.state !== 'pairing') return { state: 'not_pairing' };
      const res = await request({
        host: cur.host, port: cur.port, fingerprint: cur.fingerprint,
        path: '/api/pairing/claim',
        body: { request_id: cur.requestId, pairing_secret: store.pairingSecret() },
      });
      if (res.body && res.body.status === 'pending') return { state: 'waiting' };
      if (res.status === 200 && res.body && res.body.credential) {
        store.saveCredential(res.body.credential);
        return { state: 'paired' };
      }
      return { state: 'refused', ...describeRefusal(res.status, res.body), status: res.status };
    },
    async waitForApproval({ maxPolls = 200, onState } = {}) {
      for (let i = 0; i < maxPolls; i++) {
        const r = await this.claimOnce();
        if (onState) onState(r);
        if (r.state !== 'waiting') return r;
        await wait(pollMs);
      }
      return { state: 'refused', ...describeRefusal(0, { status: 'expired' }) };
    },
  };
}
module.exports = { normalizeFingerprint, fingerprintMatches, describeRefusal, pinnedRequest, createPairingClient };

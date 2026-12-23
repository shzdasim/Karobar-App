// Firebase UNAUTHENTICATED plain error + truthful health (2026-12-23
// photo: raw Google error in the toast while the same screen said
// "Connected / Running"). No live Firebase, no shop credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const bookerFirebase = require('../src/services/bookerFirebase.js');

const RAW = '16 UNAUTHENTICATED: Request had invalid authentication '
  + 'credentials. Expected OAuth 2 access token, login cookie or other '
  + 'valid authentication credential. See '
  + 'https://developers.google.com/identity/sign-in/web/devconsole-project.';

test('unauthenticated becomes plain words + new-key steps, never raw', () => {
  const e = new Error(RAW);
  e.code = 16;
  const plain = bookerFirebase.plainFirebaseError(e);
  assert.equal(plain.code, 'unauthenticated');
  assert.match(plain.message, /Google rejected this computer's Firebase key/);
  assert.match(plain.message, /date and time are set to automatic/);
  assert.match(plain.message, /Generate new private key/);
  assert.match(plain.message, /Test Connection/);
  assert.doesNotMatch(plain.message, /OAuth 2|developers\.google\.com|16 UNAUTHENTICATED/);
});

test('old stored raw last-test error is translated on read', () => {
  const plain = bookerFirebase.plainStoredTestError('Connection test failed: ' + RAW);
  assert.match(plain, /Google rejected/);
  assert.doesNotMatch(plain, /OAuth 2|developers\.google\.com/);
  assert.equal(bookerFirebase.plainStoredTestError(null), null);
});

test('network and permission failures get their own plain guidance', () => {
  assert.equal(
    bookerFirebase.plainFirebaseError(new Error('getaddrinfo ENOTFOUND firestore.googleapis.com')).code,
    'network');
  const denied = new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.');
  denied.code = 7;
  const plain = bookerFirebase.plainFirebaseError(denied);
  assert.equal(plain.code, 'permission_denied');
  assert.doesNotMatch(plain.message, /PERMISSION_DENIED/);
});

test('health: failure is plain auth_failed, success clears, reset checks', async () => {
  bookerFirebase.resetFirebaseHealth();
  assert.equal(bookerFirebase.getFirebaseHealth().state, 'unknown');

  const unauthDb = {
    collection: () => ({
      doc: () => ({
        set: async () => { const e = new Error(RAW); e.code = 16; throw e; },
      }),
    }),
  };
  await assert.rejects(bookerFirebase.probeConnection(unauthDb), /UNAUTHENTICATED/);
  let health = bookerFirebase.getFirebaseHealth();
  assert.equal(health.state, 'auth_failed');
  assert.match(health.last_auth_error, /Generate new private key/);
  assert.doesNotMatch(health.last_auth_error, /OAuth 2|developers\.google\.com/);
  assert.equal(health.last_error_code, 'unauthenticated');

  const okDb = {
    collection: () => ({
      doc: () => ({ set: async () => {}, get: async () => ({ exists: true }) }),
    }),
  };
  await bookerFirebase.probeConnection(okDb);
  health = bookerFirebase.getFirebaseHealth();
  assert.equal(health.state, 'healthy');
  assert.equal(health.last_auth_error, null);
  assert.equal(health.last_error, null);

  // A rebuilt app / new key proves nothing until it probes.
  bookerFirebase.resetFirebaseHealth();
  assert.equal(bookerFirebase.getFirebaseHealth().state, 'unknown');
  assert.equal(bookerFirebase.getFirebaseHealth().last_successful_contact_at, null);
});

test('non-auth failure is degraded, not silently unknown', () => {
  bookerFirebase.resetFirebaseHealth();
  bookerFirebase.markFirebaseFailure(new Error('socket hang up'));
  const health = bookerFirebase.getFirebaseHealth();
  assert.equal(health.state, 'degraded');
  assert.match(health.last_error, /could not reach Google/);
  bookerFirebase.resetFirebaseHealth();
});

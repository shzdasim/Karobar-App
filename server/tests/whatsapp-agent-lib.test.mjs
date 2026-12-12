// WhatsApp CRM Phase 1 — unit tests for scripts/whatsapp-agent-lib.mjs.
// Pure helpers only: no socket, no network, no real WhatsApp account.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  computeBackoffDelay,
  extractPhoneFromJid,
  extractPhoneFromKey,
  isLidJid,
  extractMessageText,
  extractMessageType,
  hasMedia,
  unwrapMessageContent,
  validateMediaMime,
  collectStreamWithLimit,
  mediaFileName,
  profilePhotoPath,
  isValidProfilePhotoPath,
  downloadProfilePhoto,
  withTimeout,
  normalizeReadMessageKeys,
  buildMarkReadModification,
  MAX_READ_RECEIPT_KEYS,
  PROFILE_PHOTO_MAX_BYTES,
  Outbox,
} from '../../scripts/whatsapp-agent-lib.mjs';

// --- Backoff math (shared shape with server/src/services/whatsappAgent.js) ---
test('backoff: base 2s, doubles, caps at 60s (deterministic, no jitter)', () => {
  const noJitter = { jitter: 0 };
  assert.equal(computeBackoffDelay(0, noJitter), 2000);
  assert.equal(computeBackoffDelay(1, noJitter), 4000);
  assert.equal(computeBackoffDelay(2, noJitter), 8000);
  assert.equal(computeBackoffDelay(3, noJitter), 16000);
  assert.equal(computeBackoffDelay(4, noJitter), 32000);
  assert.equal(computeBackoffDelay(5, noJitter), 60000); // capped (64s -> 60s)
  assert.equal(computeBackoffDelay(10, noJitter), 60000);
  assert.equal(computeBackoffDelay(-3, noJitter), 2000); // negative attempt clamps to 0
});

test('backoff: jitter stays within +/-20% of the raw delay', () => {
  for (let attempt = 0; attempt <= 6; attempt += 1) {
    for (let i = 0; i < 50; i += 1) {
      const raw = Math.min(60000, 2000 * 2 ** attempt);
      const d = computeBackoffDelay(attempt);
      assert.ok(d >= raw * 0.8 && d <= raw * 1.2, `attempt ${attempt}: ${d} outside ±20% of ${raw}`);
    }
  }
});

// --- JID / phone extraction ---
test('extractPhoneFromJid strips the domain, :lid suffix and non-digits', () => {
  assert.equal(extractPhoneFromJid('923001234567@s.whatsapp.net'), '923001234567');
  assert.equal(extractPhoneFromJid('923001234567:12@s.whatsapp.net'), '923001234567');
  assert.equal(extractPhoneFromJid('12345@g.us'), '12345');
  assert.equal(extractPhoneFromJid(''), '');
  assert.equal(extractPhoneFromJid(null), '');
});

// --- LID addressing: the LID digits are NOT a phone number ---
test('isLidJid only matches @lid JIDs (bare digits are not LIDs)', () => {
  assert.equal(isLidJid('28110661619765@lid'), true);
  assert.equal(isLidJid('923001234567@s.whatsapp.net'), false);
  assert.equal(isLidJid('28110661619765'), false); // bare digits: NOT a LID
  assert.equal(isLidJid(''), false);
  assert.equal(isLidJid(null), false);
});

test('extractPhoneFromKey prefers remoteJidAlt for @lid remotes (Malik live case)', () => {
  // The exact live case: Malik's personal number arrived as a LID remote
  // with the real phone in remoteJidAlt. Storing the LID digits as the
  // phone produced the phantom "+28110661619765" conversation, and replies
  // to `<lid-digits>@s.whatsapp.net` were never delivered.
  assert.equal(
    extractPhoneFromKey({ remoteJid: '28110661619765@lid', remoteJidAlt: '923041234567@s.whatsapp.net' }),
    '923041234567',
  );
  assert.equal(
    extractPhoneFromKey({ remoteJid: '28110661619765@lid', remoteJidAlt: '923001234567@s.whatsapp.net' }),
    '923001234567',
  );
});

test('extractPhoneFromKey falls back to remoteJid when there is no alt', () => {
  // No alt: the LID digits are the only identifier we have. The send path
  // must then use the @lid JID itself, never the digits as a phone number.
  assert.equal(
    extractPhoneFromKey({ remoteJid: '28110661619765@lid', remoteJidAlt: undefined }),
    '28110661619765',
  );
  assert.equal(
    extractPhoneFromKey({ remoteJid: '923001234567@s.whatsapp.net', remoteJidAlt: undefined }),
    '923001234567',
  );
  // A non-LID remote ignores the alt entirely.
  assert.equal(
    extractPhoneFromKey({ remoteJid: '923001234567@s.whatsapp.net', remoteJidAlt: '923009999999@s.whatsapp.net' }),
    '923001234567',
  );
  assert.equal(extractPhoneFromKey({}), '');
  assert.equal(extractPhoneFromKey(null), '');
});

// --- Message extraction ---
test('extractMessageText reads conversation, extended text and captions', () => {
  assert.equal(extractMessageText({ message: { conversation: 'hello' } }), 'hello');
  assert.equal(extractMessageText({ message: { extendedTextMessage: { text: 'hi there' } } }), 'hi there');
  assert.equal(extractMessageText({ message: { imageMessage: { caption: 'see this' } } }), 'see this');
  assert.equal(extractMessageText({ message: { videoMessage: { caption: 'watch' } } }), 'watch');
  assert.equal(extractMessageText({ message: { documentMessage: {} } }), '');
  assert.equal(extractMessageText({}), '');
});

test('extractMessageType classifies text vs media vs other', () => {
  assert.equal(extractMessageType({ message: { conversation: 'x' } }), 'text');
  assert.equal(extractMessageType({ message: { extendedTextMessage: { text: 'x' } } }), 'text');
  assert.equal(extractMessageType({ message: { imageMessage: {} } }), 'image');
  assert.equal(extractMessageType({ message: { audioMessage: {} } }), 'audio');
  assert.equal(extractMessageType({ message: { documentMessage: {} } }), 'document');
  assert.equal(extractMessageType({ message: { stickerMessage: {} } }), 'sticker');
  assert.equal(extractMessageType({ message: { ephemeralMessage: { message: { imageMessage: {} } } } }), 'image');
  assert.equal(extractMessageType({ message: {} }), 'other');
});

// --- Media reception: GIFs, view-once, ephemeral (2026-12-11) -------------
test('extractMessageType classifies a GIF video as gif, not video', () => {
  assert.equal(
    extractMessageType({ message: { videoMessage: { gifPlayback: true, mimetype: 'video/mp4' } } }),
    'gif',
  );
  assert.equal(
    extractMessageType({ message: { videoMessage: { gifPlayback: false, mimetype: 'video/mp4' } } }),
    'video',
  );
  assert.equal(
    extractMessageType({ message: { videoMessage: { mimetype: 'video/mp4' } } }),
    'video',
  );
});

test('view-once and ephemeral wrappers unwrap for type, media and caption', () => {
  const viewOnceImage = { message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'secret pic', mimetype: 'image/jpeg' } } } } };
  assert.equal(extractMessageType(viewOnceImage), 'image');
  assert.equal(hasMedia(viewOnceImage), true);
  assert.equal(extractMessageText(viewOnceImage), 'secret pic');
  const viewOnceVideo = { message: { viewOnceMessage: { message: { videoMessage: { caption: 'once', mimetype: 'video/mp4' } } } } };
  assert.equal(extractMessageType(viewOnceVideo), 'video');
  assert.equal(hasMedia(viewOnceVideo), true);
  assert.equal(extractMessageText(viewOnceVideo), 'once');
  const ephemeralImage = { message: { ephemeralMessage: { message: { imageMessage: { caption: 'ephemeral pic', mimetype: 'image/jpeg' } } } } };
  assert.equal(extractMessageType(ephemeralImage), 'image');
  assert.equal(hasMedia(ephemeralImage), true);
  assert.equal(extractMessageText(ephemeralImage), 'ephemeral pic');
  // Nested: view-once inside a disappearing message.
  const nested = { message: { ephemeralMessage: { message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'nested', mimetype: 'image/jpeg' } } } } } } };
  assert.equal(hasMedia(nested), true);
  assert.equal(extractMessageText(nested), 'nested');
  assert.equal(unwrapMessageContent({ message: { conversation: 'x' } }).conversation, 'x');
  assert.equal(hasMedia({ message: { conversation: 'x' } }), false);
  assert.equal(hasMedia({ message: { reactionMessage: {} } }), false);
});

// --- Media limits ---
// Expanded 2026-12-11: every media type WhatsApp allows — images incl.
// GIF, video (mp4/3gpp), audio/voice notes (ogg/mp3/m4a/aac/amr) and the
// documents shops receive (pdf + Office + text + zip). Executables and
// HTML are still rejected.
test('validateMediaMime allows the full WhatsApp media allow-list', () => {
  const allowed = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/3gpp': '3gp',
    'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr',
    'application/pdf': 'pdf', 'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'text/plain': 'txt', 'text/csv': 'csv', 'application/zip': 'zip',
  };
  for (const [mime, ext] of Object.entries(allowed)) {
    const check = validateMediaMime(mime);
    assert.equal(check.ok, true, mime);
    assert.equal(check.ext, ext, mime);
  }
  assert.equal(validateMediaMime('application/x-msdownload').ok, false);
  assert.equal(validateMediaMime('text/html').ok, false);
  assert.equal(validateMediaMime('application/octet-stream').ok, false);
  assert.equal(validateMediaMime('').ok, false);
  assert.equal(validateMediaMime('image/jpeg; charset=binary').ext, 'jpg');
  assert.equal(validateMediaMime('IMAGE/PNG').ext, 'png');
});

test('mediaFileName sanitizes the provider id into a safe filename', () => {
  assert.equal(mediaFileName('ABC123.def', 'jpg'), 'ABC123.def.jpg');
  assert.equal(mediaFileName('../../etc/passwd', 'png'), '.._.._etc_passwd.png');
});

test('collectStreamWithLimit accepts data under the limit', async () => {
  const stream = Readable.from([Buffer.alloc(100, 1), Buffer.alloc(200, 2)]);
  const buf = await collectStreamWithLimit(stream, 1024);
  assert.equal(buf.length, 300);
});

test('collectStreamWithLimit aborts and rejects once the limit is exceeded', async () => {
  const stream = Readable.from([Buffer.alloc(600, 1), Buffer.alloc(600, 2)]);
  await assert.rejects(() => collectStreamWithLimit(stream, 1024), (err) => err.code === 'MEDIA_TOO_LARGE');
});

// --- Outbox ---
function tmpOutboxFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-outbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'outbox.json');
}

test('outbox: enqueue persists atomically and flush delivers in order', async (t) => {
  const file = tmpOutboxFile(t);
  const delivered = [];
  const box = new Outbox({ filePath: file, postEvent: async (e) => { delivered.push(e.provider_message_id); return { ok: true }; } });
  box.enqueue({ provider_message_id: 'A', event_type: 'message' });
  box.enqueue({ provider_message_id: 'B', event_type: 'message' });
  assert.equal(box.pendingCount, 2);
  // A fresh instance loads the persisted queue (crash recovery).
  const reloaded = new Outbox({ filePath: file, postEvent: async () => ({ ok: true }) });
  assert.equal(reloaded.pendingCount, 2);
  const res = await box.flush();
  assert.deepEqual(res, { delivered: 2, failed: 0, dead: 0 });
  assert.deepEqual(delivered, ['A', 'B']);
  assert.equal(box.pendingCount, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items.length, 0);
  // The file is 0600 (auth-adjacent data).
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('outbox: a failing backend is retried with backoff, then delivered', async (t) => {
  const file = tmpOutboxFile(t);
  let calls = 0;
  const box = new Outbox({
    filePath: file,
    postEvent: async () => {
      calls += 1;
      return calls < 3 ? { ok: false, error: 'boom' } : { ok: true };
    },
  });
  box.enqueue({ provider_message_id: 'R1', event_type: 'message' });
  await box.flush();
  assert.equal(box.pendingCount, 1); // failed, still queued
  assert.equal(box.lastError, 'boom');
  // Not due yet (backoff) — a flush before the retry time delivers nothing.
  const early = await box.flush();
  assert.equal(early.delivered, 0);
  // Force the retry window open and flush again.
  box.items[0].next_retry_at = 0;
  await box.flush();
  assert.equal(box.pendingCount, 1); // second failure
  box.items[0].next_retry_at = 0;
  const res = await box.flush();
  assert.equal(res.delivered, 1);
  assert.equal(box.pendingCount, 0);
  assert.equal(calls, 3);
});

test('outbox: after MAX_ATTEMPTS an event moves to dead — never silently dropped', async (t) => {
  const file = tmpOutboxFile(t);
  const box = new Outbox({
    filePath: file,
    maxAttempts: 3,
    postEvent: async () => ({ ok: false, status: 500, error: 'unprocessable' }), // 5xx: retryable until MAX_ATTEMPTS (4xx dead-letters at once, tested below)
  });
  box.enqueue({ provider_message_id: 'D1', event_type: 'message' });
  for (let i = 0; i < 3; i += 1) {
    box.items[0].next_retry_at = 0;
    await box.flush();
  }
  assert.equal(box.pendingCount, 0);
  assert.equal(box.deadCount, 1);
  assert.equal(box.dead[0].event.provider_message_id, 'D1');
  assert.match(box.dead[0].last_error, /unprocessable/);
  // Dead events survive a reload.
  const reloaded = new Outbox({ filePath: file, postEvent: async () => ({ ok: true }) });
  assert.equal(reloaded.deadCount, 1);
});

// --- Contact profile photos (2026-12-08) ---------------------------------
// The sidecar downloads the picture once; the server stores only the
// relative path. A stub sock + a tiny local HTTP server stand in for
// Baileys + the WhatsApp CDN — no real account anywhere here.
import http from 'node:http';

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);

function photoServer(t, { mime = 'image/jpeg', body = FAKE_JPEG, status = 200 } = {}) {
  const server = http.createServer((req, res) => {
    res.writeHead(status, { 'Content-Type': mime });
    res.end(body);
  });
  t.after(() => new Promise((r) => server.close(r)));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve(`http://127.0.0.1:${server.address().port}/photo.jpg`);
  }));
}

test('profile photo: path shape is media/profiles/<digits>.<ext>, nothing else validates', () => {
  assert.equal(profilePhotoPath('923001234567'), 'media/profiles/923001234567.jpg');
  assert.equal(profilePhotoPath('923001234567', 'png'), 'media/profiles/923001234567.png');
  assert.equal(profilePhotoPath(''), null);
  assert.equal(isValidProfilePhotoPath('media/profiles/923001234567.jpg'), true);
  assert.equal(isValidProfilePhotoPath('media/profiles/923001234567.png'), true);
  assert.equal(isValidProfilePhotoPath('media/profiles/923001234567.webp'), true);
  // Traversal, absolute paths, CDN URLs and wrong dirs are all rejected.
  assert.equal(isValidProfilePhotoPath('media/profiles/../../etc/passwd'), false);
  assert.equal(isValidProfilePhotoPath('/etc/passwd'), false);
  assert.equal(isValidProfilePhotoPath('https://cdn.whatsapp.net/photo.jpg'), false);
  assert.equal(isValidProfilePhotoPath('media/2026-12-08/x.jpg'), false);
  assert.equal(isValidProfilePhotoPath('media/profiles/923001234567.exe'), false);
  assert.equal(isValidProfilePhotoPath(null), false);
});

test('profile photo: stub sock + stub CDN downloads the picture to disk (0600)', async (t) => {
  const url = await photoServer(t);
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-photo-'));
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }));
  const sock = { profilePictureUrl: async (jid) => { assert.equal(jid, '923001234567@s.whatsapp.net'); return url; } };
  const res = await downloadProfilePhoto({ sock, phone: '923001234567', mediaDir });
  assert.equal(res.profile_photo_path, 'media/profiles/923001234567.jpg');
  assert.equal(res.reason, null);
  const saved = path.join(mediaDir, 'profiles', '923001234567.jpg');
  assert.ok(fs.existsSync(saved), 'file must be on disk');
  assert.deepEqual(fs.readFileSync(saved), FAKE_JPEG);
  assert.equal(fs.statSync(saved).mode & 0o777, 0o600, 'photo file must be 0600 like media');
});

test('profile photo: a fresh file on disk is reused without a network call', async (t) => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-photo-'));
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(mediaDir, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(mediaDir, 'profiles', '923001234567.jpg'), FAKE_JPEG);
  let calls = 0;
  const sock = { profilePictureUrl: async () => { calls += 1; return 'http://127.0.0.1/never.jpg'; } };
  const res = await downloadProfilePhoto({ sock, phone: '923001234567', mediaDir });
  assert.equal(res.profile_photo_path, 'media/profiles/923001234567.jpg');
  assert.equal(res.cached, true);
  assert.equal(calls, 0, 'cached photo must not hit the network');
  // force: true bypasses the cache and re-downloads.
  const url = await photoServer(t);
  const sock2 = { profilePictureUrl: async () => url };
  const forced = await downloadProfilePhoto({ sock: sock2, phone: '923001234567', mediaDir, force: true });
  assert.equal(forced.profile_photo_path, 'media/profiles/923001234567.jpg');
  assert.equal(forced.cached, undefined);
});

test('profile photo: every failure mode returns null + reason, never throws', async (t) => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-photo-'));
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }));
  // No socket at all (sidecar not connected).
  assert.deepEqual(await downloadProfilePhoto({ sock: null, phone: '923001234567', mediaDir }), { profile_photo_path: null, reason: 'no_socket' });
  // No phone.
  assert.deepEqual(await downloadProfilePhoto({ sock: {}, phone: '', mediaDir }), { profile_photo_path: null, reason: 'no_phone' });
  // profilePictureUrl throws (non-existent number / hidden photo / Baileys error).
  const throwing = { profilePictureUrl: async () => { throw new Error('404 not found'); } };
  const r1 = await downloadProfilePhoto({ sock: throwing, phone: '923001234567', mediaDir });
  assert.equal(r1.profile_photo_path, null);
  assert.match(r1.reason, /profile_url_failed/);
  // No photo (Baileys returns null for accounts without one).
  const nullUrl = { profilePictureUrl: async () => null };
  const r2 = await downloadProfilePhoto({ sock: nullUrl, phone: '923001234567', mediaDir });
  assert.equal(r2.profile_photo_path, null);
  assert.equal(r2.reason, 'no_profile_photo');
  // Disallowed MIME (an HTML error page, not an image).
  const htmlUrl = await photoServer(t, { mime: 'text/html', body: Buffer.from('<html/>') });
  const htmlSock = { profilePictureUrl: async () => htmlUrl };
  const r3 = await downloadProfilePhoto({ sock: htmlSock, phone: '923001234567', mediaDir });
  assert.equal(r3.profile_photo_path, null);
  assert.match(r3.reason, /disallowed_photo_mime/);
  // Oversize body is rejected.
  const bigUrl = await photoServer(t, { body: Buffer.alloc(PROFILE_PHOTO_MAX_BYTES + 1) });
  const bigSock = { profilePictureUrl: async () => bigUrl };
  const r4 = await downloadProfilePhoto({ sock: bigSock, phone: '923001234567', mediaDir });
  assert.equal(r4.profile_photo_path, null);
  assert.match(r4.reason, /photo_too_large_or_empty/);
  // Nothing was written to disk by any failure.
  assert.equal(fs.existsSync(path.join(mediaDir, 'profiles')), false);
});

// --- Registration-refusal circuit breaker (2026-12-12, code 428) ---
import {
  isRegistrationRefusal,
  registrationRefusalDelay,
  shouldStopRegistrationRetry,
  describeDisconnect,
  REGISTRATION_REFUSED_MESSAGE,
} from '../../scripts/whatsapp-agent-lib.mjs';

test('registration refusal: only pre-QR 428/403 count', () => {
  assert.equal(isRegistrationRefusal(428, false), true);
  assert.equal(isRegistrationRefusal(403, false), true);
  assert.equal(isRegistrationRefusal(428, true), false); // had QR/open: normal reconnect
  assert.equal(isRegistrationRefusal(401, false), false); // loggedOut: clear auth path
  assert.equal(isRegistrationRefusal(515, false), false); // restartRequired
  assert.equal(isRegistrationRefusal(null, false), false);
});

test('registration refusal: hard backoff 30s doubling, 15min cap, stops at 6', () => {
  const noJitter = { jitter: 0 };
  assert.equal(registrationRefusalDelay(0, noJitter), 30000);
  assert.equal(registrationRefusalDelay(1, noJitter), 60000);
  assert.equal(registrationRefusalDelay(4, noJitter), 480000);
  assert.equal(registrationRefusalDelay(10, noJitter), 15 * 60 * 1000);
  assert.equal(shouldStopRegistrationRetry(5), false);
  assert.equal(shouldStopRegistrationRetry(6), true);
  assert.match(REGISTRATION_REFUSED_MESSAGE, /Linked devices/);
  assert.match(REGISTRATION_REFUSED_MESSAGE, /rate limit/);
});

test('describeDisconnect: captures code/message/data, bare 428 has no data', () => {
  const bare = describeDisconnect({ message: 'Connection Terminated', output: { statusCode: 428 } });
  assert.deepEqual(bare, { code: 428, message: 'Connection Terminated', data: null });
  const rich = describeDisconnect({ message: 'Stream Errored', output: { statusCode: 515 }, data: { reason: 'restart' } });
  assert.equal(rich.code, 515);
  assert.match(rich.data, /restart/);
  assert.deepEqual(describeDisconnect(null), { code: null, message: 'Connection closed', data: null });
});

// --- Pairing-code fallback (2026-12-12) ---
import {
  normalizePairingPhone,
  formatPairingCode,
  redactPairingCode,
  decidePairingRequest,
  PAIRING_REQUEST_MIN_INTERVAL_MS,
} from '../../scripts/whatsapp-agent-lib.mjs';
import { createRequire } from 'node:module';
const requireCjs = createRequire(import.meta.url);
const { validatePairingPhone } = requireCjs('../src/services/whatsappAgent.js');

test('pairing phone: Pakistani mobile forms normalise to 923xx', () => {
  for (const raw of ['0300-1234567', '+92 300 1234567', '0092 300 1234567', '3001234567', '923001234567']) {
    assert.deepEqual(normalizePairingPhone(raw), { ok: true, phone: '923001234567' }, raw);
    assert.deepEqual(validatePairingPhone(raw), { ok: true, phone: '923001234567' }, raw);
  }
});

test('pairing phone: landlines and malformed numbers refused', () => {
  for (const raw of ['', '042-35781234', '924235781234', '0300-123', '12345', 'abcdefghij']) {
    assert.equal(normalizePairingPhone(raw).ok, false, raw);
    assert.equal(validatePairingPhone(raw).ok, false, raw);
  }
  assert.match(normalizePairingPhone('042-35781234').message, /landline/i);
});

test('pairing phone: other international mobile accepted as-is', () => {
  assert.deepEqual(normalizePairingPhone('+1 415 555 0132'), { ok: true, phone: '14155550132' });
});

test('pairing code format + redaction', () => {
  assert.equal(formatPairingCode('abcd1234'), 'ABCD-1234');
  assert.equal(formatPairingCode('ABCD-1234'), 'ABCD-1234');
  assert.equal(redactPairingCode('ABCD-1234'), 'AB**-****');
  assert.equal(redactPairingCode(''), '****-****');
});

test('pairing gate: connected / registered / breaker / cooldown / allow', () => {
  assert.equal(decidePairingRequest({ status: 'connected' }).code, 'already_connected');
  assert.equal(decidePairingRequest({ status: 'qr_ready', registered: true }).code, 'already_registered');
  const stopped = decidePairingRequest({ status: 'error', registrationRefusals: 6 });
  assert.equal(stopped.allow, false);
  assert.equal(stopped.httpStatus, 429);
  const now = 1_000_000;
  const cooldown = decidePairingRequest({ status: 'qr_ready', lastRequestAt: now - 1000, now });
  assert.equal(cooldown.code, 'pairing_cooldown');
  assert.ok(cooldown.retryAfterSeconds > 0 && cooldown.retryAfterSeconds <= PAIRING_REQUEST_MIN_INTERVAL_MS / 1000);
  assert.equal(decidePairingRequest({ status: 'qr_ready', lastRequestAt: now - PAIRING_REQUEST_MIN_INTERVAL_MS, now }).allow, true);
  assert.equal(decidePairingRequest({ status: 'connecting', registrationRefusals: 2 }).allow, true);
});

// --- Platform identity + diagnostics + persistent breaker (2026-12-12) ---
import {
  resolveWhatsAppBrowser,
  defaultBrowserKeyForPlatform,
  recordRegistrationRefusal,
  resetBreakerState,
  loadBreakerState,
  saveBreakerState,
  breakerCooldownRemainingMs,
  isBreakerCoolingDown,
  createGenerationGuard,
  buildRegistrationDiagnostics,
  classifyConnectionClose,
} from '../../scripts/whatsapp-agent-lib.mjs';

const fakeBrowsers = {
  windows: (b) => ['Windows', b, '10.0.22631'],
  macOS: (b) => ['Mac OS', b, '14.4.1'],
  ubuntu: (b) => ['Ubuntu', b, '22.04.4'],
};

test('browser identity: platform defaults (win desktop, mac chrome, linux ubuntu)', () => {
  assert.equal(defaultBrowserKeyForPlatform('win32'), 'windows-desktop');
  assert.equal(defaultBrowserKeyForPlatform('darwin'), 'macos-chrome');
  assert.equal(defaultBrowserKeyForPlatform('linux'), 'ubuntu-desktop');
  assert.equal(defaultBrowserKeyForPlatform('freebsd'), 'windows-desktop');
  const win = resolveWhatsAppBrowser({ platform: 'win32', browsers: fakeBrowsers });
  assert.deepEqual(win.tuple, ['Windows', 'Desktop', '10.0.22631']);
  assert.equal(win.history_class, 'desktop');
  assert.equal(win.source, 'platform');
  const mac = resolveWhatsAppBrowser({ platform: 'darwin', browsers: fakeBrowsers });
  assert.deepEqual(mac.tuple, ['Mac OS', 'Chrome', '14.4.1']);
  assert.equal(mac.history_class, 'browser');
  const linux = resolveWhatsAppBrowser({ platform: 'linux', browsers: fakeBrowsers });
  assert.deepEqual(linux.tuple, ['Ubuntu', 'Desktop', '22.04.4']);
});

test('browser identity: env override honoured, invalid ignored + reported', () => {
  const over = resolveWhatsAppBrowser({ platform: 'darwin', override: ' Windows-Desktop ', browsers: fakeBrowsers });
  assert.equal(over.key, 'windows-desktop');
  assert.equal(over.source, 'env_override');
  assert.equal(over.invalid_override, null);
  const bad = resolveWhatsAppBrowser({ platform: 'darwin', override: 'netscape-navigator', browsers: fakeBrowsers });
  assert.equal(bad.key, 'macos-chrome');
  assert.equal(bad.invalid_override, 'netscape-navigator');
  const missing = resolveWhatsAppBrowser({
    platform: 'linux',
    browsers: { windows: fakeBrowsers.windows, macOS: fakeBrowsers.macOS },
  });
  assert.equal(missing.key, 'windows-desktop');
  assert.equal(missing.source, 'fallback');
});

test('persistent breaker: record, cooldown, persistence round-trip 0600, reset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karobar-breaker-'));
  const file = path.join(dir, 'registration-breaker.json');
  const now = 1_700_000_000_000;
  assert.deepEqual(loadBreakerState(file).refusals, 0);
  const first = recordRegistrationRefusal(loadBreakerState(file), { now, jitter: 0 });
  assert.equal(first.state.refusals, 1);
  assert.equal(first.delayMs, 30000);
  assert.equal(first.stopped, false);
  assert.equal(isBreakerCoolingDown(first.state, now + 1000), true);
  assert.equal(breakerCooldownRemainingMs(first.state, now + 31000), 0);
  saveBreakerState(file, first.state);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const reloaded = loadBreakerState(file);
  assert.equal(reloaded.refusals, 1);
  assert.equal(reloaded.cooldown_until, first.state.cooldown_until);
  // Sixth refusal stops auto-retry; cooldown still applies to manual.
  let state = reloaded;
  let last;
  for (let i = 0; i < 5; i += 1) { last = recordRegistrationRefusal(state, { now, jitter: 0 }); state = last.state; }
  assert.equal(state.refusals, 6);
  assert.equal(last.stopped, true);
  assert.ok(isBreakerCoolingDown(state, now + 1000));
  const reset = resetBreakerState(now);
  assert.equal(reset.refusals, 0);
  assert.equal(reset.cooldown_until, null);
  // Corrupt file never crashes: empty state.
  fs.writeFileSync(file, '{nope');
  assert.equal(loadBreakerState(file).refusals, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pairing gate: breaker cooldown blocks pairing too', () => {
  const now = 1_000_000;
  const gate = decidePairingRequest({
    status: 'connecting',
    registrationRefusals: 2,
    breakerCooldownUntil: new Date(now + 45000).toISOString(),
    now,
  });
  assert.equal(gate.allow, false);
  assert.equal(gate.code, 'registration_cooldown');
  assert.equal(gate.retryAfterSeconds, 45);
});

test('generation guard: obsolete socket events ignored', () => {
  const guard = createGenerationGuard();
  const first = guard.next();
  assert.equal(guard.isCurrent(first), true);
  const second = guard.next();
  assert.equal(guard.isCurrent(first), false);
  assert.equal(guard.isCurrent(second), true);
});

test('registration diagnostics: shape, elapsed, no secret fields', () => {
  const diag = buildRegistrationDiagnostics({
    attempt_id: 'a1',
    socket_generation: 3,
    started_at_ms: 1000,
    now_ms: 2500,
    node_version: 'v20.0.0',
    platform: 'darwin',
    arch: 'arm64',
    cwd: '/tmp/x',
    baileys_version: '7.1.1',
    browser_key: 'macos-chrome',
    browser_tuple: ['Mac OS', 'Chrome', '14.4.1'],
    history_class: 'browser',
    sync_full_history: true,
    protocol_version: [2, 3000, 1],
    protocol_version_source: 'remote_latest',
    proxy_enabled: false,
    auth_registered: false,
    qr_seen: false,
    close_code: 428,
    close_classification: classifyConnectionClose(428, false),
    time_to_close_ms: 700,
    registration_refusals: 2,
    cooldown_until: '2026-12-12T00:00:00.000Z',
  });
  assert.equal(diag.elapsed_ms, 1500);
  assert.equal(diag.close_classification, 'pre_qr_connection_closed');
  assert.equal(diag.browser_key, 'macos-chrome');
  const serialized = JSON.stringify(diag);
  assert.doesNotMatch(serialized, /qr_data|api_key|password|pairing_code|noise|private/i);
  assert.equal(classifyConnectionClose(401, false), 'logged_out');
  assert.equal(classifyConnectionClose(428, true), 'post_qr_or_open_close');
});

// --- Read receipts (2026-12-12 unread badge fix) ---------------------------
// Opening a thread must tell the phone it was read, or the phone's stale
// unread resurrects the badge. The server sends stored inbound keys
// (snake_case); the lib normalises them for sock.readMessages +
// chatModify({ markRead: true, lastMessages }).
test('normalizeReadMessageKeys: snake_case keys -> WAMessageKeys, malformed dropped', () => {
  const keys = normalizeReadMessageKeys([
    { remote_jid: '923001234567@s.whatsapp.net', provider_message_id: 'ABC', message_timestamp: 1700000000 },
    { remoteJid: '28110661619765@lid', id: 'DEF', messageTimestamp: 1700000100000 }, // ms -> s
    { remote_jid: '120363111111111@g.us', provider_message_id: 'GRP', message_timestamp: 1700000000 }, // group: dropped
    { remote_jid: '923001234567@s.whatsapp.net', provider_message_id: '', message_timestamp: 1 }, // no id
    { remote_jid: 'not-a-jid', provider_message_id: 'X', message_timestamp: 1 },
    null, 'junk', {},
    { remote_jid: '923001234567@s.whatsapp.net', provider_message_id: 'ABC', message_timestamp: 1700000000 }, // dupe
  ]);
  assert.deepEqual(keys, [
    { remoteJid: '923001234567@s.whatsapp.net', id: 'ABC', fromMe: false, messageTimestamp: 1700000000 },
    { remoteJid: '28110661619765@lid', id: 'DEF', fromMe: false, messageTimestamp: 1700000100 },
  ]);
  assert.deepEqual(normalizeReadMessageKeys(null), []);
  assert.deepEqual(normalizeReadMessageKeys('nope'), []);
  const many = Array.from({ length: 80 }, (_, i) => ({
    remote_jid: '923001234567@s.whatsapp.net', provider_message_id: `M${i}`, message_timestamp: 1700000000 + i,
  }));
  assert.equal(normalizeReadMessageKeys(many).length, MAX_READ_RECEIPT_KEYS);
});

test('buildMarkReadModification: newest key only, null when nothing valid', () => {
  const keys = normalizeReadMessageKeys([
    { remote_jid: '923001234567@s.whatsapp.net', provider_message_id: 'NEW', message_timestamp: 1700000200 },
    { remote_jid: '923001234567@s.whatsapp.net', provider_message_id: 'OLD', message_timestamp: 1700000100 },
  ]);
  assert.deepEqual(buildMarkReadModification(keys), {
    jid: '923001234567@s.whatsapp.net',
    modification: {
      markRead: true,
      lastMessages: [
        { key: { remoteJid: '923001234567@s.whatsapp.net', id: 'NEW', fromMe: false }, messageTimestamp: 1700000200 },
      ],
    },
  });
  assert.equal(buildMarkReadModification([]), null);
  assert.equal(buildMarkReadModification(null), null);
  // A key without a timestamp can receipt (readMessages) but cannot
  // anchor a markRead range (Baileys throws on missing timestamp).
  const noTs = normalizeReadMessageKeys([
    { remote_jid: '923001234567@s.whatsapp.net', provider_message_id: 'NOTS' },
  ]);
  assert.equal(noTs.length, 1);
  assert.equal(buildMarkReadModification(noTs), null);
});

test('outbox: 4xx validation dead-letters immediately with reason; revive restores', async (t) => {
  const file = tmpOutboxFile(t);
  const box = new Outbox({
    filePath: file,
    postEvent: async () => ({ ok: false, status: 422, error: 'media_mime is not in the allow-list.' }),
  });
  box.enqueue({ event_type: 'message', provider_message_id: 'BAD1' });
  const r = await box.flush();
  assert.equal(r.dead, 1);
  assert.equal(box.pendingCount, 0);
  assert.deepEqual(box.deadSummary(), [{ reason: 'message: media_mime is not in the allow-list.', count: 1 }]);
  assert.equal(box.reviveDead(), 1);
  assert.equal(box.pendingCount, 1);
  assert.equal(box.deadCount, 0);
});

test('outbox: 429 still retries with backoff, not dead-letter', async (t) => {
  const file = tmpOutboxFile(t);
  const box = new Outbox({
    filePath: file,
    postEvent: async () => ({ ok: false, status: 429, error: 'slow down' }),
  });
  box.enqueue({ event_type: 'message', provider_message_id: 'RL1' });
  const r = await box.flush();
  assert.equal(r.dead, 0);
  assert.equal(box.pendingCount, 1);
});

// --- Live-inbound audit 2026-12-12: non-text content must not vanish ---
test('extractMessageText: location/contact/poll/buttons/list/template never extract empty', () => {
  assert.match(extractMessageText({ message: { locationMessage: { degreesLatitude: 31.5, degreesLongitude: 74.3 } } }), /\[Location\]/);
  assert.equal(extractMessageText({ message: { locationMessage: { name: 'City Pharmacy' } } }), '[Location] City Pharmacy');
  assert.equal(extractMessageText({ message: { contactMessage: { displayName: 'Ali' } } }), '[Contact] Ali');
  assert.equal(extractMessageText({ message: { pollCreationMessage: { name: 'Open Sunday?' } } }), '[Poll] Open Sunday?');
  assert.equal(extractMessageText({ message: { buttonsMessage: { contentText: 'Choose one' } } }), 'Choose one');
  assert.equal(extractMessageText({ message: { listMessage: { description: 'Price list' } } }), 'Price list');
  assert.equal(extractMessageText({ message: { templateMessage: { hydratedTemplate: { hydratedContentText: 'Your order shipped' } } } }), 'Your order shipped');
  assert.equal(extractMessageText({ message: { interactiveMessage: { body: { text: 'Tap to pay' } } } }), 'Tap to pay');
  assert.match(extractMessageText({ message: { orderMessage: {} } }), /\[order\]/);
  assert.equal(extractMessageText({ message: { protocolMessage: {} } }), '');
});

test('withTimeout rejects a hung promise and passes a fast one', async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 1000), 7);
  await assert.rejects(withTimeout(new Promise(() => {}), 20, 'hung'), /hung_timeout_20ms/);
});

test('downloadProfilePhoto: hung profilePictureUrl times out instead of swallowing the message', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-photo-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const started = Date.now();
  const r = await downloadProfilePhoto({
    sock: { profilePictureUrl: () => new Promise(() => {}) },
    phone: '923001234567', mediaDir: dir,
  });
  // 8s deadline: must return (null photo), never hang forever.
  assert.equal(r.profile_photo_path, null);
  assert.match(r.reason, /profile_url_failed:.*timeout/);
  assert.ok(Date.now() - started < 12000);
});

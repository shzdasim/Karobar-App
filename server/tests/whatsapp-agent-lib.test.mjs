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
  validateMediaMime,
  collectStreamWithLimit,
  mediaFileName,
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

// --- Media limits ---
test('validateMediaMime allows only the Phase 1 allow-list', () => {
  for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'application/pdf']) {
    assert.equal(validateMediaMime(mime).ok, true, mime);
  }
  assert.equal(validateMediaMime('image/gif').ok, false);
  assert.equal(validateMediaMime('application/x-msdownload').ok, false);
  assert.equal(validateMediaMime('text/html').ok, false);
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
    postEvent: async () => ({ ok: false, status: 422, error: 'unprocessable' }),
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

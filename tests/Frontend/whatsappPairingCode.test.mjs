// WhatsApp pairing-code linking fallback UI (2026-12-12) — source contracts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const setting = readSrc('resources/js/components/settings/WhatsAppSetting.jsx');

test('settings: link with phone number option beside QR', () => {
  assert.match(setting, /Link with phone number instead \(8-digit code\)/);
  assert.match(setting, /\/api\/settings\/whatsapp-agent\/pair-code/);
  assert.match(setting, /Link with phone\s+number instead/);
});

test('settings: pairing code expiry tracked, stale code not resurrected from prev state', () => {
  assert.match(setting, /pairing_code_expires_at/);
  assert.doesNotMatch(setting, /pairing_code: data\.pairing_code \|\| prev\.pairing_code/);
  assert.match(setting, /expires in a few minutes/);
});

test('settings: already-connected pairing response handled', () => {
  assert.match(setting, /already_connected/);
});

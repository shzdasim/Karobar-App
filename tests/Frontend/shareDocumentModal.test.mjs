// Share simplification (Malik, 2026-12-17): the share popup is only a
// prefilled number + Send. It must never pre-build/download the PDF,
// never fall back to wa.me/browser share, and must say plainly (with a
// WhatsApp Settings link) when WhatsApp is not linked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rawSrc = fs.readFileSync(
  path.join(root, 'resources/js/components/ShareDocumentModal.jsx'),
  'utf8',
);
// Assertions run on code, not the explanatory comments above it.
const src = rawSrc
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');

test('popup prefills from metadata only — no PDF prebuild on open', () => {
  assert.ok(src.includes('"/api/share/metadata"'));
  assert.ok(src.includes('data.recipient_phone'));
  assert.ok(!src.includes('/api/share/pdf'), 'opening must not render the PDF');
  assert.ok(!src.includes('responseType: "blob"'));
  assert.ok(!src.includes('createObjectURL'));
});

test('Send posts directly to /api/share/whatsapp with only type/id/query/phone', () => {
  assert.ok(src.includes('"/api/share/whatsapp"'));
  assert.ok(src.includes('{ email: target } : { phone: target }'));
  // No client-built message/template/paper: Settings drives them server-side.
  const payloadBlock = src.slice(src.indexOf('const payload = {'), src.indexOf('};', src.indexOf('const payload = {')));
  for (const banned of ['message', 'subject', 'template', 'size']) {
    assert.ok(!payloadBlock.includes(banned), `payload must not carry ${banned}`);
  }
});

test('no wa.me / download / browser-share fallback ever', () => {
  for (const banned of [
    'wa.me',
    'window.open',
    'navigator.share',
    'canShare',
    'triggerBrowserDownload',
    'Download PDF',
    'Download &',
    'System Share',
    'qr_required" || data.status === "qr_required") {\n        setQrStep',
  ]) {
    assert.ok(!src.includes(banned), `share popup must not contain: ${banned}`);
  }
});

test('not linked = clear inline error + link to WhatsApp settings', () => {
  assert.ok(src.includes('data.status === "not_connected"'));
  assert.ok(src.includes('WhatsApp is not linked, so nothing was sent.'));
  assert.ok(src.includes('href="/whatsapp?tab=settings"'));
  assert.ok(src.includes('Open WhatsApp Settings'));
  // HTTP 200 with ok:false is a failure, never a false success toast.
  assert.ok(src.includes('data?.ok === false'));
});

test('keyboard: autofocus, Enter sends (form submit), Esc closes', () => {
  assert.ok(src.includes('autoFocus'));
  assert.ok(src.includes('inputRef.current?.focus()'));
  assert.ok(src.includes('inputRef.current?.select()'));
  assert.ok(src.includes('<form onSubmit={handleSend}'));
  assert.ok(src.includes('type="submit"'));
  assert.ok(src.includes('e.key === "Escape"'));
});

test('small popup only; initialTab="email" keeps a small email popup', () => {
  assert.ok(src.includes('max-w-sm'));
  assert.ok(!src.includes('max-w-4xl'), 'the old big modal is gone');
  assert.ok(src.includes('initialTab === "email"'));
  assert.ok(src.includes('"/api/share/email"'));
  assert.ok(src.includes('data.recipient_email'));
  // No big-modal controls survive.
  for (const banned of ['textarea', 'English Format', 'Urdu Format', 'Preview', 'Save phone']) {
    assert.ok(!src.includes(banned), `share popup must not contain: ${banned}`);
  }
});

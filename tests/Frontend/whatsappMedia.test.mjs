// WhatsApp thread media + scroll-to-last-message (2026-12-11).
//
// Two kinds of tests, because this repo's harness is plain node:test with
// no DOM and no React mount (same split as whatsappPopup.test.mjs):
//   (a) SOURCE-CONTRACT tests that read the component source and pin the
//       wiring: the thread renders WhatsAppMedia for stored media, GIFs
//       render as looping muted video, documents render as downloads, and
//       opening a chat jumps instantly to the latest message while new
//       arrivals scroll smoothly only when the user is near the bottom.
//       These fail loudly if a later edit drops media rendering or
//       re-introduces the smooth-scroll-on-open. They cannot click a real
//       chat — the real open/scroll behaviour is proven in Playwright
//       (see the scroll-and-media report), not here.
//   (b) No pure-helper tests live here: the media/snippet helpers are
//       inline in the component.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const count = (src, re) => (src.match(re) || []).length;

const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
const media = readSrc('resources/js/components/WhatsAppMedia.jsx');

// --- Media rendering in the thread ----------------------------------------
test('inbox: messages with stored media render WhatsAppMedia, captions below', () => {
  assert.ok(inbox.includes('import WhatsAppMedia from "./WhatsAppMedia.jsx"'), 'inbox must import WhatsAppMedia');
  assert.ok(
    inbox.includes('<WhatsAppMedia message={m} onMediaLoad={handleMediaLoad} />'),
    'thread must render WhatsAppMedia for a message with media_path',
  );
  assert.ok(
    inbox.includes('{!m.deleted_at && m.media_path && m.body ? ('),
    'a media caption (body) must render below the media',
  );
  // The old text-only render (body || snippet) must only apply to messages
  // WITHOUT media — history rows (no media_path) still show their label.
  assert.ok(inbox.includes('{m.body || snippetFor('), 'non-media messages still render body or type label');
});

test('inbox: GIF last-messages read [GIF] in the conversation list', () => {
  assert.ok(inbox.includes('if (t === "gif") return "[GIF]";'), 'snippetFor must map gif to [GIF]');
});

// --- WhatsAppMedia: one renderer per type ---------------------------------
test('media: images render <img>, GIFs loop muted autoplay, videos have controls', () => {
  assert.ok(media.includes('<img'), 'images must render an <img>');
  assert.ok(media.includes('type === "gif"'), 'GIFs must be distinguished from videos');
  assert.ok(media.includes('loop') && media.includes('muted') && media.includes('autoPlay'), 'GIF video must loop muted autoplay');
  assert.ok(media.includes('<video') && media.includes('controls'), 'videos must render a <video controls>');
});

test('media: voice notes render the WhatsApp-style player, never a native <audio controls>', () => {
  assert.ok(media.includes('VoiceNotePlayer'), 'audio must render the WhatsApp-style VoiceNotePlayer');
  // The string "<audio" also appears in a header comment; the pin is that
  // no JSX <audio ...> element exists (a tag is "<audio" + whitespace).
  assert.ok(!/<audio\s/.test(media), 'WhatsAppMedia must not render a native <audio> element at all (the player owns the hidden one)');
  // The only `controls` JSX prop in the file must be the <video controls>
  // for video messages (the word also appears in header comments).
  assert.ok(/<video[^>]*controls/.test(media), 'videos must keep their <video controls>');
  assert.ok(!/<audio[^>]*controls/.test(media), 'no <audio> element may carry controls');
});

test('media: documents render a download card with the sender filename + size', () => {
  assert.ok(media.includes('viewer("document", name)') || media.includes('setPdfOpen(true)'), 'document card opens a viewer with download');
  assert.ok(media.includes('m.media_name'), 'document card must use the stored media_name');
  assert.ok(media.includes('formatBytes'), 'document card must show the file size');
});

test('media: bytes come from the authed /media/:id route as a blob, never a bare <img src>', () => {
  assert.ok(media.includes("`/api/whatsapp/media/${id}`"), 'media must be fetched from /media/:id');
  assert.ok(media.includes("responseType: \"blob\""), 'media bytes must be fetched as a blob (Bearer auth)');
  assert.ok(media.includes('URL.createObjectURL'), 'media must render from a blob object URL');
  assert.ok(!media.includes('cdn'), 'media must never reference a WhatsApp CDN URL');
});

// --- Scroll: instant jump on open, smooth only for new arrivals -----------
test('inbox: opening a chat jumps instantly to the latest message (no smooth scrollIntoView)', () => {
  assert.equal(count(inbox, /scrollIntoView/g), 1, 'only the composer focus scrollIntoView may remain; thread open must not use it');
  assert.match(inbox, /e\.target\.scrollIntoView\(\{ block: "nearest"/);
  assert.ok(inbox.includes('justOpenedRef'), 'open must arm a just-opened flag');
  assert.ok(inbox.includes('el.scrollTop = el.scrollHeight'), 'open must set scrollTop directly (instant)');
  assert.ok(inbox.includes('requestAnimationFrame'), 'open scroll must re-assert after layout settles');
});

test('inbox: new arrivals scroll smoothly only when the user is near the bottom', () => {
  assert.ok(inbox.includes('nearBottomRef'), 'the thread must track whether the user is near the bottom');
  assert.ok(inbox.includes('onScroll={handleThreadScroll}'), 'the thread container must update the near-bottom flag on scroll');
  assert.ok(
    inbox.includes('thread.length > prevThreadLengthRef.current && nearBottomRef.current'),
    'a smooth scroll must fire only for a genuine new arrival while near the bottom',
  );
  assert.ok(inbox.includes("scrollThreadToBottom(\"smooth\")"), 'new arrivals scroll smoothly');
  assert.ok(inbox.includes('onMediaLoad={handleMediaLoad}'), 'media finishing loading must re-stick to the bottom when there');
});

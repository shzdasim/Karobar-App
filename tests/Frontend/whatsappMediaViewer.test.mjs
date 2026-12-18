// Chat media opens full screen on click (Malik, 2026-12-18): image/GIF/
// sticker/video/document -> WhatsAppMediaViewer with zoom, download,
// close, keyboard. Source-contract split like whatsappMedia.test.mjs;
// real click behaviour is proven in the headless harness screenshot.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const media = readSrc('resources/js/components/WhatsAppMedia.jsx');
const viewer = readSrc('resources/js/components/WhatsAppMediaViewer.jsx');

test('media: clicking image/gif/sticker/video/document opens the viewer', () => {
  assert.ok(media.includes('import WhatsAppMediaViewer from "./WhatsAppMediaViewer.jsx"'));
  for (const label of ['Open image full screen', 'Open GIF full screen', 'Open sticker full screen', 'Open video full screen']) {
    assert.ok(media.includes(`aria-label="${label}"`), label);
  }
  assert.ok(media.includes('onDoubleClick={openViewer}'), 'video double-click opens');
  assert.ok(media.includes('viewer("document", name)'), 'non-PDF documents open the viewer');
  assert.ok(media.includes('Tap to open'));
  assert.ok(media.includes('mediaDragProps'), 'prescription drag preserved on images');
});

test('viewer: zoom buttons/wheel/double-click/keys, pan, download, close', () => {
  for (const s of ['Zoom in', 'Zoom out', 'Reset zoom', 'onWheel', 'onDoubleClick', 'setPointerCapture', 'download={name', 'Close media viewer', 'e.key === "Escape"', 'e.key === "0"', 'requestFullscreen']) {
    assert.ok(viewer.includes(s), s);
  }
  assert.ok(viewer.includes('createPortal(') && viewer.includes('z-[110]'), 'portalled above popup');
  assert.ok(viewer.includes('role="dialog"'));
});

test('viewer: video plays, pdf/text documents frame, other docs download', () => {
  assert.ok(viewer.includes('autoPlay') && viewer.includes('controls={kind !== "gif"}'));
  assert.ok(viewer.includes('mime === "application/pdf"') && viewer.includes('<iframe'));
  assert.ok(viewer.includes('kind === "document" && !isFrameDoc'));
  assert.ok(viewer.includes('{caption}'), 'caption shown');
});

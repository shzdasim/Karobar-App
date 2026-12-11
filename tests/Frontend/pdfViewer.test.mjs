// WhatsApp PDFs open in the chat (2026-12-11).
//
// Source-contract tests (plain node:test, no DOM/React mount — same split
// as whatsappMedia.test.mjs): tapping a PDF card opens the in-chat viewer
// instead of downloading, the viewer shows the PDF frame with a download
// button and close actions, and non-PDF documents still download. The real
// tap/open behaviour is proven in Playwright (see the PDF viewer report),
// not here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

const media = readSrc('resources/js/components/WhatsAppMedia.jsx');
const viewer = readSrc('resources/js/components/PdfViewerModal.jsx');

// --- PDF cards open the viewer, never a download link ---------------------
test('media: tapping a PDF opens the in-chat viewer instead of downloading', () => {
  assert.ok(media.includes('import PdfViewerModal from "./PdfViewerModal.jsx"'), 'WhatsAppMedia must import the viewer');
  assert.ok(media.includes('mime === "application/pdf"'), 'PDFs must be detected by mime (the server only stores PDFs as application/pdf)');
  assert.ok(media.includes('onClick={() => setPdfOpen(true)}'), 'tapping the PDF card must open the viewer');
  assert.ok(
    media.includes('<PdfViewerModal'),
    'the viewer must render from the media component',
  );
  assert.ok(media.includes('Tap to view'), 'the PDF card must say it opens instead of downloading');
});

test('media: non-PDF documents still download on tap', () => {
  assert.ok(media.includes('download={name}'), 'non-PDF document cards must keep the download link with the filename');
  assert.ok(media.includes('Tap to download'), 'non-PDF cards must still say download');
});

// --- The viewer shows the PDF with download + close ------------------------
test('viewer: shows the PDF in an iframe fed by the blob URL', () => {
  assert.ok(viewer.includes('<iframe'), 'the viewer must show the PDF in an iframe (Chromium PDF viewer: scroll/zoom free)');
  assert.ok(viewer.includes('src={src}'), 'the iframe must use the blob object URL from the authed fetch');
  assert.ok(viewer.includes('title={`PDF: ${name}`}'), 'the frame must be labelled with the filename');
  assert.ok(!viewer.includes('pdfjs-dist') && !viewer.includes('from "pdfjs'), 'no PDF library dependency — the built-in viewer is enough');
});

test('viewer: header shows filename + size, with a download button', () => {
  assert.ok(viewer.includes('{name}'), 'the viewer header must show the sender filename');
  assert.ok(viewer.includes('{size}'), 'the viewer header must show the file size');
  assert.ok(viewer.includes('download={name}'), 'the viewer must keep download as a secondary action');
  assert.ok(viewer.includes('ArrowDownTrayIcon'), 'the download action must use the download icon');
});

test('viewer: closes via X, Escape, and backdrop click', () => {
  assert.ok(viewer.includes('aria-label="Close PDF viewer"'), 'the viewer must have a close button');
  assert.ok(viewer.includes('e.key === "Escape"'), 'Escape must close the viewer');
  assert.ok(viewer.includes('onClick={onClose}'), 'clicking the backdrop must close the viewer');
  assert.ok(viewer.includes('stopPropagation'), 'clicks inside the panel must not close the viewer');
});

// --- The viewer is never clipped by the thread -----------------------------
test('viewer: portals to document.body above the WhatsApp popup', () => {
  assert.ok(viewer.includes('createPortal('), 'the viewer must portal out of the thread containers');
  assert.ok(viewer.includes('document.body'), 'the portal target must be document.body');
  assert.ok(viewer.includes('z-[110]'), 'the viewer must sit above the WhatsApp popup (z-[100])');
  assert.ok(viewer.includes('fixed inset-0'), 'the viewer must be fixed to the viewport, not the thread');
  assert.ok(viewer.includes('role="dialog"'), 'the viewer must be a dialog');
});

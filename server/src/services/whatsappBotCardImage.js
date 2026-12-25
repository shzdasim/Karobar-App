'use strict';
// Generated product card image for the WhatsApp AI bot (Malik,
// 2026-12-25): most products have no catalogue picture, so the card
// carries an elegant generated image instead — deep City green
// background, white writing, product name typed on it (strength /
// form / pack are already in the Karobar name), small City Pharmacy
// label. This is a name card, never a fake product photo, and the
// shop logo is not redrawn or changed. A real catalogue image
// (products.image) always wins; this is only the no-picture fallback.
//
// Cached per product under storage/wa-bot-cards/<id>-<hash>.png; the
// hash covers name + pack + store label, so a renamed product gets a
// fresh card and the old file is simply orphaned. No price or
// availability is printed on the image (facts change; the message
// text/card rows carry them). Any failure returns null and the card
// goes out without an image — never a crash, never a guess.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const WIDTH = 1080;
const HEIGHT = 590; // ~1.83:1, WhatsApp header / draft thumbnail ratio
const GREEN = '#064E3B'; // City Pharmacy deep green
const GREEN_DARK = '#04382B';
const GOLD = '#C98A2D';
const WHITE = '#FFFFFF';

function storageRoot() {
  return process.env.KAROBAR_STORAGE_DIR
    || path.join(__dirname, '..', '..', '..', 'public', 'storage');
}
function escapeXml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function cleanName(name) {
  return String(name || '').replace(/\s+/g, ' ').replace(/\s*\.\s*$/, '').trim();
}
// Wrap by words into at most 4 lines; font size shrinks with the
// longest line so long names stay readable and never clip.
function layout(name) {
  const words = cleanName(name).split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    if (!line) { line = w; continue; }
    if ((line + ' ' + w).length <= 15) line += ' ' + w;
    else { lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  const shown = lines.slice(0, 4);
  if (lines.length > 4) shown[3] = `${shown[3]}…`;
  const longest = Math.max(...shown.map((l) => l.length), 1);
  // Bold caps average ~0.74em glyph width in DejaVu Sans.
  const byWidth = Math.floor((WIDTH - 200) / (longest * 0.74));
  const byHeight = Math.floor(280 / shown.length);
  const fontSize = Math.max(40, Math.min(96, byWidth, byHeight));
  return { lines: shown, fontSize };
}
function cardSvg({ name, packSize, storeLabel }) {
  const { lines, fontSize } = layout(name);
  const lineHeight = Math.round(fontSize * 1.18);
  const blockTop = Math.max(215, Math.round(340 - (lines.length * lineHeight) / 2));
  const tspans = lines.map((l, i) =>
    `<tspan x="${WIDTH / 2}" y="${blockTop + i * lineHeight}">${escapeXml(l)}</tspan>`).join('');
  const pack = Number(packSize) || 0;
  const showPack = pack > 1
    && !new RegExp(`\\b${pack}\\b`).test(cleanName(name));
  const packY = Math.min(HEIGHT - 62, blockTop + lines.length * lineHeight + 34);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${GREEN}"/>
      <stop offset="1" stop-color="${GREEN_DARK}"/>
    </linearGradient>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bg)"/>
  <rect x="34" y="34" width="${WIDTH - 68}" height="${HEIGHT - 68}" fill="none" stroke="${WHITE}" stroke-opacity="0.35" stroke-width="2" rx="18"/>
  <text x="${WIDTH / 2}" y="104" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="34" font-weight="bold" letter-spacing="10" fill="${WHITE}">${escapeXml(String(storeLabel || 'CITY PHARMACY').toUpperCase())}</text>
  <rect x="${WIDTH / 2 - 70}" y="126" width="140" height="5" fill="${GOLD}"/>
  <text text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="${fontSize}" font-weight="bold" fill="${WHITE}">${tspans}</text>
  ${showPack ? `<text x="${WIDTH / 2}" y="${packY}" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="40" fill="${WHITE}" fill-opacity="0.85">Pack of ${pack}</text>` : ''}
</svg>`;
}

async function ensureGeneratedCardImage({ productId, name, packSize = 1,
  storeLabel = 'City Pharmacy' } = {}) {
  try {
    const clean = cleanName(name);
    if (!clean || !Number(productId)) return null;
    const hash = crypto.createHash('sha256')
      .update(`${productId}|${clean}|${packSize}|${storeLabel}`)
      .digest('hex').slice(0, 12);
    const rel = `wa-bot-cards/${Number(productId)}-${hash}.png`;
    const abs = path.join(storageRoot(), rel);
    if (fs.existsSync(abs) && fs.statSync(abs).size > 0) return rel;
    const sharp = require('sharp');
    const png = await sharp(Buffer.from(cardSvg({
      name: clean, packSize, storeLabel,
    }))).png().toBuffer();
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, png);
    fs.renameSync(tmp, abs);
    return rel;
  } catch (_) {
    return null; // card without image beats a failed reply
  }
}

// Attach generated images to cards that have no real catalogue
// image. Multi-product list rows cannot carry images on WhatsApp,
// but the Karobar draft preview shows these thumbnails; a single
// card carries it as the WhatsApp header image.
async function attachGeneratedCardImages(cardPayload, { storeLabel } = {}) {
  if (!cardPayload?.cards?.length) return cardPayload;
  for (const card of cardPayload.cards) {
    if (card.image_path) continue;
    const rel = await ensureGeneratedCardImage({
      productId: card.product_id, name: card.name,
      packSize: card.pack_size, storeLabel,
    });
    if (rel) {
      card.image_path = rel;
      card.has_image = true;
      card.generated_image = true;
    }
  }
  return cardPayload;
}

module.exports = {
  ensureGeneratedCardImage, attachGeneratedCardImages, cardSvg, layout,
  WIDTH, HEIGHT,
};

'use strict';
// Elegant full product-card image for the WhatsApp AI bot
// (Malik, 2026-12-25): top picture area is deep City green with the
// product name in white writing; below it a clean white card area
// carries the product details. This image is sent as a NORMAL
// WhatsApp image message — the reliable transport — because Baileys
// native-flow interactive cards can be server-acked yet silently
// dropped by the customer's phone. Buttons/list follow only as an
// enhancement; numbered text is always guaranteed.
//
// A real catalogue picture (products.image), when one exists, is
// placed inside the green header area; otherwise the product name is
// typed large in white — never a fake product photo, and the shop
// logo is not redrawn or changed. No stock quantity is ever printed.
// Availability/price printed here are the same fact-locked values the
// text reply uses; the cache hash covers them, so changed facts get
// a fresh card. Any failure returns null and the reply still goes
// out as text — never a crash, never a guess.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const WIDTH = 1080;
const HEIGHT = 1350; // 4:5 portrait — elegant in WhatsApp chat
const HEADER_H = 620;
const GREEN = '#064E3B'; // City Pharmacy deep green
const GREEN_DARK = '#04382B';
const GOLD = '#C98A2D';
const WHITE = '#FFFFFF';
const INK = '#17352B';
const MUTED = '#5B6B64';
const RED = '#B42318';
const FONT = 'DejaVu Sans, Noto Sans Arabic, Arial, sans-serif';
const MAX_IMAGE_CARDS = 4; // individual card images per reply (anti-spam)

const L = {
  en: {
    available: 'Available', notAvailable: 'Not Available',
    alternative: 'Alternative option', price: 'Price',
    packOf: (n) => `Pack of ${n}`,
    choose: (n) => `Reply ${n} to choose this product`,
    order: 'Reply "order" to request this product',
    alternativeHint: 'Reply "alternative" to see another option',
    footer: 'Prices from the shop system. Team confirms every order.',
  },
  ur: {
    available: 'دستیاب ہے', notAvailable: 'دستیاب نہیں',
    alternative: 'متبادل آپشن', price: 'قیمت',
    packOf: (n) => `${n} کا پیک`,
    choose: (n) => `یہ دوائی منتخب کرنے کے لیے ${n} لکھیں`,
    order: 'آرڈر درخواست کے لیے "order" لکھیں',
    alternativeHint: 'دوسرا آپشن دیکھنے کے لیے "alternative" لکھیں',
    footer: 'قیمتیں دکان کے سسٹم سے ہیں۔ ہر آرڈر ٹیم تصدیق کرے گی۔',
  },
  roman_ur: {
    available: 'Available hai', notAvailable: 'Not Available',
    alternative: 'Alternative option', price: 'Price',
    packOf: (n) => `Pack of ${n}`,
    choose: (n) => `Yeh product choose karne ke liye ${n} likhein`,
    order: 'Order request ke liye "order" likhein',
    alternativeHint: 'Doosra option dekhne ke liye "alternative" likhein',
    footer: 'Prices shop system se hain. Har order team confirm karegi.',
  },
};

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
// Wrap by words into at most maxLines lines; font size shrinks with
// the longest line so long names stay readable and never clip.
function layout(name, { maxChars = 15, maxLines = 4, maxFont = 96,
  minFont = 40, width = WIDTH - 200, height = 300 } = {}) {
  const words = cleanName(name).split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    if (!line) { line = w; continue; }
    if ((line + ' ' + w).length <= maxChars) line += ' ' + w;
    else { lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  const shown = lines.slice(0, maxLines);
  if (lines.length > maxLines) shown[maxLines - 1] = `${shown[maxLines - 1]}…`;
  const longest = Math.max(...shown.map((l) => l.length), 1);
  // Bold caps average ~0.74em glyph width in DejaVu Sans.
  const byWidth = Math.floor(width / (longest * 0.74));
  const byHeight = Math.floor(height / shown.length);
  const fontSize = Math.max(minFont, Math.min(maxFont, byWidth, byHeight));
  return { lines: shown, fontSize };
}

function availabilityLabel(card, t) {
  return card.availability === 'Available' ? t.available : t.notAvailable;
}

// Full card SVG. When a real catalogue picture exists it is composited
// into the green header by ensureFullCardImage (hasPhoto reserves the
// photo box and moves the white name under it).
function fullCardSvg({ card, language = 'en', storeLabel = 'City Pharmacy',
  index = null, hasPhoto = false } = {}) {
  const t = L[language] || L.en;
  const name = cleanName(card.name || card.display_name);
  const packSize = Math.max(1, Number(card.pack_size) || 1);
  const showPack = packSize > 1
    && !new RegExp(`\\b${packSize}\\b`).test(name);
  const nameLayout = layout(name, hasPhoto
    ? { maxChars: 22, maxLines: 2, maxFont: 62, height: 150 }
    : { maxChars: 15, maxLines: 4, maxFont: 104, height: 360,
        width: index ? WIDTH - 340 : WIDTH - 200 });
  const nameLH = Math.round(nameLayout.fontSize * 1.16);
  const nameTop = hasPhoto
    ? 512
    : Math.round(360 - (nameLayout.lines.length * nameLH) / 2) + 40;
  const nameTspans = nameLayout.lines.map((l, i) =>
    `<tspan x="${WIDTH / 2}" y="${nameTop + i * nameLH}">${escapeXml(l)}</tspan>`).join('');

  const detailLayout = layout(card.display_name || name,
    { maxChars: 28, maxLines: 2, maxFont: 54, minFont: 36,
      width: WIDTH - 160, height: 130 });
  const detailLH = Math.round(detailLayout.fontSize * 1.18);
  const detailTop = HEADER_H + 118;
  const rtl = language === 'ur';
  const detailX = rtl ? WIDTH - 80 : 80;
  const detailAnchor = rtl ? ' text-anchor="end"' : '';
  const detailTspans = detailLayout.lines.map((l, i) =>
    `<tspan x="${detailX}" y="${detailTop + i * detailLH}">${escapeXml(l)}</tspan>`).join('');
  let y = detailTop + detailLayout.lines.length * detailLH + 26;

  const avail = availabilityLabel(card, t);
  const availColor = card.availability === 'Available' ? GREEN : RED;
  const pillW = Math.min(560, 90 + avail.length * 26);
  const pillX = rtl ? WIDTH - 80 - pillW : 80;
  const pill = `
  <rect x="${pillX}" y="${y}" width="${pillW}" height="64" rx="32" fill="${availColor}" fill-opacity="0.12"/>
  <circle cx="${rtl ? pillX + pillW - 42 : pillX + 42}" cy="${y + 32}" r="13" fill="${availColor}"/>
  <text x="${rtl ? pillX + pillW - 72 : pillX + 72}" y="${y + 43}"${rtl ? ' text-anchor="end"' : ''} font-family="${FONT}" font-size="36" font-weight="bold" fill="${availColor}">${escapeXml(avail)}</text>`;
  y += 64;

  const rows = [];
  if (card.is_alternative) rows.push(t.alternative);
  if (showPack) rows.push(t.packOf(packSize));
  if (card.price_text) rows.push(`${t.price}: ${card.price_text}`);
  const rowSvg = rows.flatMap((r) => {
    // Wrap long price lines (unit + pack) so nothing clips.
    const parts = String(r).split(', ').reduce((acc, part) => {
      const last = acc[acc.length - 1];
      if (last && (last + ', ' + part).length <= 44) acc[acc.length - 1] = `${last}, ${part}`;
      else acc.push(part);
      return acc;
    }, []);
    return parts.map((part) => {
      y += 60;
      return `<text x="${detailX}" y="${y}"${detailAnchor} font-family="${FONT}" font-size="40" fill="${INK}">${escapeXml(part)}</text>`;
    });
  }).join('');

  const hint = index
    ? t.choose(index)
    : (card.availability === 'Available' ? t.order : t.alternativeHint);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${GREEN}"/>
      <stop offset="1" stop-color="${GREEN_DARK}"/>
    </linearGradient>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="${WHITE}"/>
  <rect width="${WIDTH}" height="${HEADER_H}" fill="url(#bg)"/>
  <rect x="30" y="30" width="${WIDTH - 60}" height="${HEADER_H - 60}" fill="none" stroke="${WHITE}" stroke-opacity="0.35" stroke-width="2" rx="20"/>
  <text x="${WIDTH / 2}" y="96" text-anchor="middle" font-family="${FONT}" font-size="34" font-weight="bold" letter-spacing="10" fill="${WHITE}">${escapeXml(String(storeLabel || 'CITY PHARMACY').toUpperCase())}</text>
  <rect x="${WIDTH / 2 - 70}" y="118" width="140" height="5" fill="${GOLD}"/>
  ${index ? `<circle cx="108" cy="196" r="44" fill="${WHITE}"/><text x="108" y="214" text-anchor="middle" font-family="${FONT}" font-size="52" font-weight="bold" fill="${GREEN}">${index}</text>` : ''}
  <text text-anchor="middle" font-family="${FONT}" font-size="${nameLayout.fontSize}" font-weight="bold" fill="${WHITE}">${nameTspans}</text>
  <rect y="${HEADER_H}" width="${WIDTH}" height="8" fill="${GOLD}"/>
  <text${detailAnchor} font-family="${FONT}" font-size="${detailLayout.fontSize}" font-weight="bold" fill="${INK}">${detailTspans}</text>
  ${pill}
  ${rowSvg}
  <rect x="80" y="${HEIGHT - 190}" width="${WIDTH - 160}" height="2" fill="#D8E2DC"/>
  <text x="${detailX}" y="${HEIGHT - 128}"${detailAnchor} font-family="${FONT}" font-size="38" font-weight="bold" fill="${GREEN}">${escapeXml(hint)}</text>
  <text x="${detailX}" y="${HEIGHT - 66}"${detailAnchor} font-family="${FONT}" font-size="29" fill="${MUTED}">${escapeXml(t.footer)}</text>
</svg>`;
}

// Legacy green name-only header (kept for compatibility/tests).
function cardSvg({ name, packSize, storeLabel }) {
  return fullCardSvg({
    card: { name, pack_size: packSize, availability: 'Available' },
    storeLabel,
  });
}

async function loadCataloguePhoto(imagePath) {
  try {
    const rel = String(imagePath || '').trim();
    if (!rel || rel.startsWith('wa-bot-cards/')) return null;
    if (/^https:\/\//i.test(rel)) {
      const resp = await fetch(rel, { signal: AbortSignal.timeout(8000) });
      if (!resp.ok) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      return buf.length && buf.length <= 4 * 1024 * 1024 ? buf : null;
    }
    const root = storageRoot();
    const clean = rel.replace(/^\/+/, '').replace(/^storage\//, '');
    const resolved = path.resolve(root, clean);
    if (!resolved.startsWith(path.resolve(root) + path.sep)) return null;
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    return fs.readFileSync(resolved);
  } catch (_) { return null; }
}

// Generate (or reuse cached) full card image for one card.
// Returns storage-relative path or null.
async function ensureFullCardImage(card, { language = 'en',
  storeLabel = 'City Pharmacy', index = null } = {}) {
  try {
    if (!card || !Number(card.product_id) || !cleanName(card.name)) return null;
    const photo = await loadCataloguePhoto(card.image_path);
    const hash = crypto.createHash('sha256').update(JSON.stringify({
      v: 3, id: card.product_id, name: card.name, display: card.display_name,
      pack: card.pack_size, avail: card.availability,
      price: card.price_text, alt: Boolean(card.is_alternative),
      language, storeLabel, index,
      photo: photo ? crypto.createHash('sha256').update(photo).digest('hex') : null,
    })).digest('hex').slice(0, 14);
    const rel = `wa-bot-cards/full-${Number(card.product_id)}-${hash}.png`;
    const abs = path.join(storageRoot(), rel);
    if (fs.existsSync(abs) && fs.statSync(abs).size > 0) return rel;
    const sharp = require('sharp');
    const render = async (withPhoto) => {
    let img = sharp(Buffer.from(fullCardSvg({
      card, language, storeLabel, index, hasPhoto: withPhoto,
    })));
    if (withPhoto && photo) {
      // Real picture inside the green header, on a white rounded plate.
      const plate = await sharp({
        create: { width: 560, height: 260, channels: 4,
          background: { r: 255, g: 255, b: 255, alpha: 1 } },
      }).png().toBuffer();
      const fitted = await sharp(photo)
        .resize(520, 220, { fit: 'contain',
          background: { r: 255, g: 255, b: 255, alpha: 0 } })
        .png().toBuffer();
      const meta = await sharp(fitted).metadata();
      const photoCard = await sharp(plate).composite([{
        input: fitted,
        left: Math.round((560 - (meta.width || 520)) / 2),
        top: Math.round((260 - (meta.height || 220)) / 2),
      }]).png().toBuffer();
      img = img.composite([{ input: photoCard, left: (WIDTH - 560) / 2, top: 142 }]);
    }
    return img.png().toBuffer();
    };
    let png;
    try { png = await render(Boolean(photo)); }
    catch (_) { png = await render(false); } // bad photo -> name card
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, png);
    fs.renameSync(tmp, abs);
    return rel;
  } catch (_) {
    return null; // text reply beats a failed card image
  }
}

// Attach full card images to a payload: first MAX_IMAGE_CARDS cards
// get an individual elegant card image (numbered when choosing);
// remaining choices still ride in the numbered text/list. The draft
// preview shows exactly these images.
async function attachFullCardImages(cardPayload, { storeLabel } = {}) {
  if (!cardPayload?.cards?.length) return cardPayload;
  cardPayload.store_label = storeLabel || 'City Pharmacy';
  cardPayload.delivery = 'text+card-images+interactive';
  const choosing = cardPayload.mode === 'choose' || cardPayload.cards.length > 1;
  for (let i = 0; i < cardPayload.cards.length; i += 1) {
    const card = cardPayload.cards[i];
    if (i >= MAX_IMAGE_CARDS) { card.card_image_path = null; continue; }
    const rel = await ensureFullCardImage(card, {
      language: cardPayload.language || 'en',
      storeLabel,
      index: choosing ? i + 1 : null,
    });
    card.card_image_path = rel;
    if (rel) card.has_card_image = true;
  }
  return cardPayload;
}

// Back-compat name: callers now get full elegant cards.
const attachGeneratedCardImages = attachFullCardImages;
async function ensureGeneratedCardImage({ productId, name, packSize = 1,
  storeLabel = 'City Pharmacy' } = {}) {
  return ensureFullCardImage(
    { product_id: productId, name, pack_size: packSize,
      availability: 'Available' },
    { storeLabel });
}

// Caption that rides with each card image in WhatsApp: same facts,
// plus the tap/number instruction. Short enough for image captions.
function cardCaption(card, { language = 'en', index = null } = {}) {
  const t = L[language] || L.en;
  const lines = [
    `${index ? `${index}. ` : ''}${card.display_name || card.name}`,
    [availabilityLabel(card, t), card.price_text].filter(Boolean).join(' • '),
    index ? t.choose(index)
      : (card.availability === 'Available' ? t.order : t.alternativeHint),
  ];
  return lines.filter(Boolean).join('\n').slice(0, 1000);
}

module.exports = {
  ensureFullCardImage, attachFullCardImages,
  ensureGeneratedCardImage, attachGeneratedCardImages,
  fullCardSvg, cardSvg, cardCaption, layout,
  WIDTH, HEIGHT, MAX_IMAGE_CARDS,
};

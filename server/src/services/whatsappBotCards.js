'use strict';
// Clickable WhatsApp product cards for the AI reply assistant.
//
// Malik saw ads where a product inquiry returns tappable cards and
// tapping a card shows that product's information. This module builds
// ONE fact-locked card payload from the same Karobar facts the text
// reply uses (availability Available/Not Available — quantity never
// shown — exact unit/pack price, real catalogue image only when
// products.image is set; never a guessed/fake image).
//
// Transport: WhatsApp native-flow interactive message via Baileys
// (single_select list for several products, quick_reply buttons for
// one product). Native-flow rendering is client-dependent on the
// unofficial Baileys link, so every payload also carries the exact
// numbered-text fallback with the same choices; if the interactive
// send is explicitly unsupported, the bot sends that text instead.
// Selection ids are token-bound (kb1:<token>:<action>:<productId>)
// so a tap can be matched to the conversation that issued the card,
// audited, and duplicate taps ignored.
const crypto = require('crypto');

const MAX_CARDS = 10; // WhatsApp list rows cap
const ROW_TITLE_MAX = 24; // WhatsApp list row title limit
const ROW_DESC_MAX = 72; // WhatsApp list row description limit
const BUTTON_LABEL_MAX = 20; // quick-reply display_text limit
const BODY_MAX = 1024;
const HEADER_MAX = 60;
const FOOTER_MAX = 60;

const L = {
  en: {
    choose: 'Choose a product',
    chooseBody: 'Tap a product to see its price and availability:',
    detailsBody: 'Tap a button below:',
    view: 'View details',
    order: 'Order request',
    alternative: 'See alternative',
    footer: 'Shop system prices. No buttons? Reply with a number.',
    packOf: (n) => `pack of ${n}`,
  },
  ur: {
    choose: 'دوائی منتخب کریں',
    chooseBody: 'قیمت اور دستیابی دیکھنے کے لیے دوائی پر ٹیپ کریں:',
    detailsBody: 'نیچے بٹن پر ٹیپ کریں:',
    view: 'تفصیل دیکھیں',
    order: 'آرڈر درخواست',
    alternative: 'متبادل دیکھیں',
    footer: 'دکان کے سسٹم کی قیمتیں۔ بٹن نہ دکھیں تو نمبر لکھیں۔',
    packOf: (n) => `${n} کا پیک`,
  },
  roman_ur: {
    choose: 'Product choose karein',
    chooseBody: 'Price aur availability dekhne ke liye product par tap karein:',
    detailsBody: 'Neeche button par tap karein:',
    view: 'Details dekhein',
    order: 'Order request',
    alternative: 'Alternative dekhein',
    footer: 'Shop system prices. Buttons na dikhein to number likhein.',
    packOf: (n) => `pack of ${n}`,
  },
};

function trunc(s, max) {
  const t = String(s || '').trim();
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trim()}…`;
}

function cardToken(seed) {
  return crypto.createHash('sha256').update(String(seed || ''))
    .digest('hex').slice(0, 10);
}

function selectionId(token, action, productId) {
  return `kb1:${token}:${action}:${Number(productId)}`;
}

// Parse a card tap from any shape WhatsApp/Baileys may deliver:
// native-flow interactiveResponseMessage paramsJson, legacy list
// selectedRowId, buttons selectedButtonId, template selectedId, or
// the raw id as message text (simulate/tests).
function parseCardSelection(input) {
  if (!input) return null;
  let raw = null;
  if (typeof input === 'string') raw = input.trim();
  else if (typeof input === 'object') {
    raw = input.id || input.selectedRowId || input.selectedButtonId
      || input.selectedId || null;
    if (!raw && typeof input.paramsJson === 'string') {
      try { raw = JSON.parse(input.paramsJson)?.id || null; } catch (_) {}
    }
    if (!raw && typeof input.nativeFlowResponseMessage?.paramsJson === 'string') {
      try {
        raw = JSON.parse(input.nativeFlowResponseMessage.paramsJson)?.id || null;
      } catch (_) {}
    }
  }
  if (!raw) return null;
  const m = String(raw).trim()
    .match(/^kb1:([a-f0-9]{6,32}):(view|order|alternative):(\d+)$/);
  if (!m) return null;
  return { token: m[1], action: m[2], product_id: Number(m[3]), id: String(raw).trim() };
}

function toCard(p, language, token, { isAlternative = false } = {}) {
  const t = L[language] || L.en;
  const packSize = Math.max(1, Number(p.pack_size) || 1);
  const actions = [{
    action: 'view',
    id: selectionId(token, 'view', p.product_id),
    label: trunc(t.view, BUTTON_LABEL_MAX),
  }];
  if (p.availability === 'Available') {
    actions.push({
      action: 'order',
      id: selectionId(token, 'order', p.product_id),
      label: trunc(t.order, BUTTON_LABEL_MAX),
    });
  } else if (!isAlternative && (p.alternatives || []).length) {
    actions.push({
      action: 'alternative',
      id: selectionId(token, 'alternative', p.product_id),
      label: trunc(t.alternative, BUTTON_LABEL_MAX),
    });
  }
  return {
    product_id: Number(p.product_id),
    name: String(p.product_name || '').trim(),
    display_name: p.display_name
      || (packSize > 1 && !new RegExp(`\\b${packSize}\\b`).test(p.product_name || '')
        ? `${p.product_name} (${t.packOf(packSize)})` : String(p.product_name || '').trim()),
    availability: p.availability || null,
    price_text: p.price_text || null,
    unit_price: p.unit_price ?? null,
    pack_size: packSize,
    // Real catalogue image only (products.image, human-approved in
    // Product Images). Null = no image on the card, never a guess.
    image_path: p.image || null,
    has_image: Boolean(p.image),
    is_alternative: isAlternative,
    actions,
  };
}

// Build the card payload for a product-inquiry draft, or null when
// cards must not be shown: controlled/prescription product anywhere
// in the result, no priced non-controlled product, or a handoff.
// fallbackText is the exact numbered/plain text reply (same choices)
// sent when interactive rendering/sending is unsupported.
function buildProductCards(facts, language = 'en', { token, fallbackText = '' } = {}) {
  if (!facts || facts.controlled) return null;
  const t = L[language] || L.en;
  const tok = token || cardToken(fallbackText);
  let cards = [];
  let mode = 'details';
  const pending = facts.pending_candidates;
  if (facts.clarification && pending?.candidates?.length) {
    if (pending.candidates.some((c) => c.controlled)) return null;
    cards = pending.candidates
      .filter((c) => c.availability && c.price_text)
      .map((c) => toCard(c, language, tok));
    mode = 'choose';
    if (!cards.length) return null;
  } else {
    const selected = (facts.products || [])
      .filter((p) => p.status === 'selected' && p.availability && p.price_text);
    if (!selected.length) return null;
    if ((facts.products || []).some((p) => p.status === 'controlled')) return null;
    cards = selected.map((p) => toCard(p, language, tok));
    // Unavailable product: its catalogue alternatives ride along as
    // their own tappable cards (view/order), clearly marked.
    for (const p of selected) {
      if (p.availability !== 'Available') {
        for (const a of p.alternatives || []) {
          cards.push(toCard(a, language, tok, { isAlternative: true }));
        }
      }
    }
    mode = cards.length > 1 ? 'choose' : 'details';
  }
  cards = cards.slice(0, MAX_CARDS);
  return {
    kind: 'product_cards',
    version: 1,
    mode,
    language,
    token: tok,
    header: trunc(cards.length === 1 ? cards[0].display_name : t.choose, HEADER_MAX),
    body: trunc(mode === 'choose' ? t.chooseBody : t.detailsBody, BODY_MAX),
    footer: trunc(t.footer, FOOTER_MAX),
    button_text: trunc(t.choose, BUTTON_LABEL_MAX),
    cards,
    fallback_text: String(fallbackText || ''),
  };
}

// Baileys native-flow interactiveMessage content. Several products =
// one single_select list (tap a row = view that product); one product
// = quick_reply buttons (View details / Order request / Alternative).
// Header image is attached by the sidecar when a real image exists
// (media upload needs the live socket), so it is not set here.
function toNativeFlowContent(payload) {
  const buttons = [];
  if (payload.cards.length > 1 || payload.mode === 'choose') {
    buttons.push({
      name: 'single_select',
      buttonParamsJson: JSON.stringify({
        title: payload.button_text,
        sections: [{
          title: trunc(payload.header, ROW_TITLE_MAX),
          rows: payload.cards.map((c) => ({
            header: c.is_alternative ? 'Alternative' : '',
            title: trunc(c.display_name, ROW_TITLE_MAX),
            description: trunc(
              [c.availability, c.price_text].filter(Boolean).join(' • '),
              ROW_DESC_MAX),
            id: c.actions.find((a) => a.action === 'view')?.id
              || selectionId(payload.token, 'view', c.product_id),
          })),
        }],
      }),
    });
  } else {
    for (const a of payload.cards[0].actions.slice(0, 3)) {
      buttons.push({
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: trunc(a.label, BUTTON_LABEL_MAX),
          id: a.id,
        }),
      });
    }
  }
  return {
    interactiveMessage: {
      header: { title: payload.header, hasMediaAttachment: false },
      body: { text: payload.body },
      footer: { text: payload.footer },
      nativeFlowMessage: { buttons },
    },
  };
}

module.exports = {
  MAX_CARDS, ROW_TITLE_MAX, ROW_DESC_MAX, BUTTON_LABEL_MAX,
  cardToken, selectionId, parseCardSelection,
  buildProductCards, toNativeFlowContent, trunc,
};

// WhatsApp AI reply assistant Phase 1 (2026-12-25): Settings home in
// the WhatsApp page Settings tab, draft approval above the inbox,
// plain easy English, ban-risk + Business warnings, kill switch,
// per-intent auto-send default OFF, model download size shown, and
// settings-form partitioning (bot save posts only its own group).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = (r) => fs.readFileSync(new URL(`../../${r}`, import.meta.url), 'utf8');
const settings = read('resources/js/components/WhatsAppBotSettings.jsx');
const drafts = read('resources/js/components/WhatsAppBotDrafts.jsx');
const tab = read('resources/js/components/WhatsAppSettingsTab.jsx');
const page = read('resources/js/pages/WhatsApp.jsx');
const form = read('resources/js/components/settings/settingsForm.js');

test('settings home is WhatsApp page Settings tab, drafts above inbox', () => {
  assert.match(tab, /import WhatsAppBotSettings/);
  assert.match(tab, /whatsapp-settings-bot/);
  assert.match(tab, /AI reply assistant/);
  assert.match(page, /import WhatsAppBotDrafts/);
  assert.ok(page.indexOf('<WhatsAppBotDrafts />')
    < page.indexOf('<WhatsAppInbox'), 'drafts above inbox');
});

test('plain warnings: Business only + linked-device ban risk', () => {
  assert.match(settings, /WhatsApp Business/);
  assert.match(settings, /not an official WhatsApp/);
  assert.match(settings, /blocking/);
  assert.match(settings, /wa-bot-business-warning/);
  assert.match(settings, /Kill switch — stop the bot now/);
  assert.match(settings, /\/api\/whatsapp\/bot\/kill-switch/);
});

test('draft default, auto-send per intent, unsafe never auto', () => {
  assert.match(settings, /Draft mode \(recommended\)/);
  assert.match(settings, /Auto-send mode/);
  for (const key of ['wa_bot_auto_shop_info', 'wa_bot_auto_app_offer',
    'wa_bot_auto_product', 'wa_bot_auto_order_status', 'wa_bot_auto_delivery']) {
    assert.ok(settings.includes(key), key);
    assert.ok(form.includes(`"${key}"`), `form group ${key}`);
  }
  assert.match(settings, /Medical advice/);
  assert.match(settings, /can never auto-send/);
  assert.match(settings, /Quantity is never shown/);
});

test('facts, disclosure, handoff, rate limits are editable', () => {
  for (const id of ['wa-bot-hours', 'wa-bot-app-url', 'wa-bot-offer',
    'wa-bot-delivery', 'wa-bot-disclosure-text', 'wa-bot-handoff',
    'wa-bot-rate-contact', 'wa-bot-rate-global']) {
    assert.ok(settings.includes(id), id);
  }
  assert.match(settings, /never invents facts/);
  assert.match(settings, /Tell customers a reply is automated/);
});

test('model download shows size, RAM need, idle stop, remove', () => {
  assert.match(settings, /Download model \(\{modelGb\} GB, one time\)/);
  assert.match(settings, /8 GB RAM minimum/);
  assert.match(settings, /90 seconds/);
  assert.match(settings, /never runs together with Smart OCR/);
  assert.match(settings, /Remove model/);
  assert.match(settings, /\/api\/whatsapp\/bot\/model\/download/);
  assert.match(settings, /\/api\/whatsapp\/bot\/model\/remove/);
});

test('simulate box is honest: nothing is sent', () => {
  assert.match(settings, /Test safely \(nothing is sent\)/);
  assert.match(settings, /never sends a/);
  assert.match(settings, /\/api\/whatsapp\/bot\/simulate/);
});

test('draft approval shows intent, language, facts, confidence, actions', () => {
  for (const text of ['Facts used:', 'Confidence', 'Approve and send',
    'Send edited reply', 'Reject', 'Human takeover',
    'Resume bot for this chat', 'Person must help']) {
    assert.ok(drafts.includes(text), text);
  }
  assert.match(drafts, /\/approve/);
  assert.match(drafts, /\/reject/);
  assert.match(drafts, /\/takeover/);
  assert.match(drafts, /\/resume/);
  // Hidden entirely when the bot is off and nothing is waiting.
  assert.match(drafts, /!status\.enabled && drafts\.length === 0/);
});

test('settings form partition: whatsapp group only, defaults OFF/draft', () => {
  assert.match(form, /whatsapp: \[/);
  assert.match(settings, /SETTINGS_FIELD_GROUPS\.whatsapp/);
  assert.match(form, /wa_bot_enabled: false/);
  assert.match(form, /wa_bot_mode: "draft"/);
  assert.match(form, /wa_bot_auto_product: false/);
  assert.match(form, /wa_bot_disclosure_enabled: true/);
});

test('draft approval previews exact product cards with fallback note', () => {
  for (const text of ['ProductCardsPreview', 'wa-bot-cards-preview',
    'Product cards for WhatsApp', 'Sent as card images in WhatsApp',
    'Numbered text is always sent first', 'Edited reply sends as text only',
    'card_image_preview_url', 'Alternative option']) {
    assert.ok(drafts.includes(text), text);
  }
});

test('prescription photos: toggles default OFF, pharmacist review UI', () => {
  for (const key of ['wa_bot_prescription_enabled', 'wa_bot_auto_prescription']) {
    assert.ok(settings.includes(key), key);
    assert.ok(form.includes(`"${key}"`), `form group ${key}`);
    assert.ok(form.includes(`${key}: false`), `default off ${key}`);
  }
  assert.match(settings, /Read prescription photos/);
  assert.match(settings, /never guesses/);
  assert.match(settings, /Handwriting is often unclear/);
  for (const text of ['PrescriptionReview', 'Prescription photo — pharmacist check',
    'No medicine or price is quoted until you approve',
    'Remove this line', 'Add a missed medicine',
    'Controlled — pharmacist only, no price quoted',
    'prescription-lines', 'WhatsAppMedia']) {
    assert.ok(drafts.includes(text), text);
  }
});

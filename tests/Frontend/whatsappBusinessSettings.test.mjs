// WhatsApp Business settings (2026-12-18, Malik: only WhatsApp
// Business connected, not personal): Business sections at the TOP of
// the Settings tab, every control wired to POST /api/whatsapp/action,
// honest account-type banner, no fake greeting/away toggles.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = (r) => fs.readFileSync(new URL(`../../${r}`, import.meta.url), 'utf8');
const biz = read('resources/js/components/WhatsAppBusinessSettings.jsx');
const settings = read('resources/js/components/WhatsAppSettingsTab.jsx');

test('integrated at the top of the Settings tab, existing sections kept below', () => {
  assert.match(settings, /import WhatsAppBusinessSettings from "\.\/WhatsAppBusinessSettings\.jsx"/);
  const bizAt = settings.indexOf('<WhatsAppBusinessSettings');
  assert.ok(bizAt > -1 && bizAt < settings.indexOf('<WhatsAppWholeSettings'), 'business first');
  assert.ok(bizAt < settings.indexOf('<WhatsAppAccountSection'), 'business before account');
  assert.ok(bizAt < settings.indexOf('<WhatsAppSetting'), 'business before linked device');
  for (const label of ['Profile photo', 'Notifications', 'Chats', 'Storage and data', 'Help', 'Linked device', 'Privacy']) {
    assert.ok(settings.includes(label), label);
  }
  // Profile name lives only in the business form now (no duplicate).
  assert.doesNotMatch(settings, /wa-profile-name/);
  assert.match(biz, /wa-biz-name/);
});

test('account banner: business confirmed, personal warned, unknown never claimed', () => {
  assert.match(biz, /data-testid="whatsapp-business-settings"/);
  assert.match(biz, /account_type/);
  assert.match(biz, /\/api\/whatsapp\/status/);
  assert.match(biz, /Business account ✓/);
  assert.match(biz, /Personal WhatsApp is connected/);
  assert.match(biz, /scan the new QR code with the/);
  assert.match(biz, /WhatsApp Business<\/strong> app — not personal WhatsApp/);
  assert.match(biz, /Checking account type/);
  // The ✓ banner is gated on the exact business value.
  assert.match(biz, /accountType === "business"/);
  assert.match(biz, /accountType === "personal"/);
});

test('business profile form wired to the contract actions', () => {
  for (const action of ['business-profile-get', 'business-profile-update', 'profile-name',
    'business-cover-photo', 'business-cover-remove']) {
    assert.ok(biz.includes(`"${action}"`), action);
  }
  for (const field of ['address:', 'description:', 'email:', 'websites:', 'hours:']) {
    assert.ok(biz.includes(field), field);
  }
  assert.match(biz, /Asia\/Karachi/); // default timezone
  for (const mode of ['"open"', '"closed"', '"open_24h"']) assert.ok(biz.includes(mode), mode);
  assert.match(biz, /Open 24 hours/);
  assert.match(biz, /Category is set in the WhatsApp Business app/); // read-only category
  assert.match(biz, /readOnly/);
  // Profile photo is NOT duplicated here — it stays in the section below.
  assert.doesNotMatch(biz, /"profile-photo"/);
  assert.match(settings, /profile-photo/);
});

test('catalog: list, add/edit/delete, collections, honest empty state', () => {
  for (const action of ['catalog-get', 'product-create', 'product-update', 'product-delete']) {
    assert.ok(biz.includes(`"${action}"`), action);
  }
  assert.match(biz, /currency: "PKR"|currency \|\| "PKR"/);
  assert.match(biz, /No products in the WhatsApp Business catalog yet/);
  assert.match(biz, /collections/);
  assert.match(biz, /imageUrl/);
  assert.match(biz, /ConfirmModal/); // delete is confirmed, not one-tap
});

test('business tools: quick replies + labels wired, greeting/away honest note only', () => {
  for (const action of ['quick-reply-save', 'quick-reply-remove', 'label-save',
    'label-chat-add', 'label-chat-remove']) {
    assert.ok(biz.includes(`"${action}"`), action);
  }
  assert.match(biz, /shortcut:/);
  assert.match(biz, /timestamp: q\.timestamp/); // remove by timestamp
  assert.match(biz, /label_id:/);
  assert.match(biz, /syncs from the WhatsApp Business app/);
  assert.match(biz, /Auto-replies are off in Karobar/);
  assert.match(biz, /never sends automatic replies/);
  // No fake greeting/away toggles or dummy controls anywhere here.
  assert.doesNotMatch(biz, /WaSwitch/);
  assert.doesNotMatch(biz, /onClick=\{\(\) => \{\}\}/);
  assert.doesNotMatch(biz, /TODO|coming soon/i);
});

test('loading/error states are honest with retry', () => {
  assert.match(biz, /Loading business profile/);
  assert.match(biz, /Loading catalog/);
  assert.match(biz, /is WhatsApp Business linked\?/);
  assert.match(biz, /Try again/);
  assert.match(biz, /Promise\.allSettled/); // one failing load does not blank the rest
});

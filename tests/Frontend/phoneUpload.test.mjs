// Phone Upload hub frontend wiring (Malik-approved design
// 2026-12-27): Tools sidebar + waiting badge, routes, Settings tab,
// Scan Invoice / Scan with Phone shortcuts into the hub, OCR review
// hand-off, Alt+I / Ctrl+I shortcut (never Ctrl+Alt together),
// product search modal untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAV_SECTIONS, NAV_ALL_ITEMS } from '../../resources/js/utils/navigation.js';
import {
  SETTINGS_TABS, buildSettingsSearchIndex, searchSettings,
} from '../../resources/js/components/settings/settingsCatalog.js';
import { SETTINGS_FIELD_GROUPS } from '../../resources/js/components/settings/settingsForm.js';
import { SHORTCUTS, resolveGlobalShortcut } from '../../resources/js/utils/shortcutRegistry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('Tools section: Phone Upload + Upload Inbox with waiting badge, permission-gated', () => {
  const tools = NAV_SECTIONS.find((s) => s.key === 'tools');
  assert.ok(tools, 'Tools section exists');
  assert.deepEqual(tools.items.map((i) => i.name), ['Phone Upload', 'Upload Inbox']);
  const inbox = NAV_ALL_ITEMS.find((i) => i.name === 'Upload Inbox');
  assert.equal(inbox.path, '/phone-upload/inbox');
  assert.equal(inbox.badge, 'phoneUpload');
  for (const item of tools.items) {
    assert.ok(item.permAny.includes('phone_upload.view'), item.name);
    assert.ok(item.icon, item.name);
  }
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /\/api\/phone-upload\/waiting-count/);
  assert.match(sidebar, /data-phone-upload-badge/);
  assert.match(sidebar, /IconDeviceMobile/);
  assert.match(sidebar, /IconInbox/);
  const routes = read('resources/js/routes/index.jsx');
  assert.match(routes, /path="\/phone-upload"/);
  assert.match(routes, /path="\/phone-upload\/inbox"/);
  const search = read('resources/js/components/PageSearchModal.jsx');
  assert.match(search, /name: "Phone Upload"/);
  assert.match(search, /name: "Upload Inbox"/);
});

test('desktop pages: QR, code, phones, disconnect, inbox approve/reject, OCR review hand-off', () => {
  const page = read('resources/js/pages/PhoneUpload/PhoneUpload.jsx');
  assert.match(page, /data-phone-upload-qr/);
  assert.match(page, /data-phone-upload-code/);
  assert.match(page, /Connected phones/);
  assert.match(page, /Disconnect/);
  assert.match(page, /New QR \(disconnects all phones\)/);
  assert.match(page, /Approve phone/);
  assert.match(page, /Works while this computer is on/);
  assert.match(page, /SettingsGearLink tab="phone-upload"/);
  assert.doesNotMatch(page, /rescan/i);
  const inbox = read('resources/js/pages/PhoneUpload/UploadInbox.jsx');
  assert.match(inbox, /Upload Inbox/);
  assert.match(inbox, /Approve & read/);
  assert.match(inbox, /Open OCR review/);
  assert.match(inbox, /phoneUploadOcrResult/);
  assert.match(inbox, /Reject/);
  assert.doesNotMatch(inbox, /rescan/i);
  const create = read('resources/js/pages/PurchaseInvoice/Create.jsx');
  assert.match(create, /phoneUploadOcrResult/);
  assert.match(create, /initialResult=/);
});

test('Settings tab: two fields exactly once, search finds them, approval policy wording', () => {
  assert.deepEqual(SETTINGS_FIELD_GROUPS.phone_upload,
    ['phone_upload_enabled', 'phone_upload_document_approval']);
  const tab = SETTINGS_TABS.find((t) => t.id === 'phone-upload');
  assert.ok(tab);
  assert.deepEqual(tab.fields, SETTINGS_FIELD_GROUPS.phone_upload);
  const index = buildSettingsSearchIndex();
  assert.ok(searchSettings('phone upload qr', index)
    .some((h) => h.key === 'phone_upload_enabled'));
  assert.ok(searchSettings('save directly', index)
    .some((h) => h.key === 'phone_upload_document_approval'));
  const setting = read('resources/js/pages/Setting.jsx');
  assert.match(setting, /<PhoneUploadSetting /);
  assert.match(setting, /"phone-upload": DeviceMobileIcon/);
  const comp = read('resources/js/components/settings/PhoneUploadSetting.jsx');
  assert.match(comp, /Ask first \(recommended\)/);
  assert.match(comp, /Save directly/);
  assert.match(comp, /Purchase invoices always wait for approval/);
  assert.match(comp, /Only Admin or Manager can connect a phone/);
});

test('shortcuts into hub: Scan with Phone buttons pre-fill, one-time QR UI gone', () => {
  const panel = read('resources/js/components/PurchaseOcrPanel.jsx');
  assert.match(panel, /Scan with Phone/);
  assert.match(panel, /\/api\/phone-upload\/intent/);
  assert.match(panel, /section: "purchase_invoice"/);
  assert.match(panel, /\/phone-upload\?section=purchase_invoice/);
  assert.doesNotMatch(panel, /capture-session/);
  // Desktop drag/drop scan + review unchanged in shape.
  assert.match(panel, /data-purchase-ocr-review/);
  assert.match(panel, /acceptScanResult/);
  const docs = read('resources/js/components/distribution/CustomerDocuments.jsx');
  assert.match(docs, /Scan with Phone/);
  assert.match(docs, /\/api\/phone-upload\/intent/);
  assert.match(docs, /drug_licence/);
  assert.match(docs, /ntn_certificate/);
  assert.doesNotMatch(docs, /capture-session/);
});

test('keyboard: Alt+I and Ctrl+I open inbox, Ctrl+Alt together never fires', () => {
  const entry = SHORTCUTS.find((s) => s.id === 'upload-inbox');
  assert.ok(entry);
  const ev = (over) => ({
    key: 'i', code: 'KeyI', altKey: false, ctrlKey: false, metaKey: false,
    shiftKey: false, target: { tagName: 'BODY' }, ...over,
  });
  assert.equal(resolveGlobalShortcut(ev({ altKey: true }))?.id, 'upload-inbox');
  assert.equal(resolveGlobalShortcut(ev({ ctrlKey: true }))?.id, 'upload-inbox');
  assert.equal(resolveGlobalShortcut(ev({ altKey: true, ctrlKey: true })), null);
  // Settings search Alt+F AND Ctrl+F untouched.
  const settings = SHORTCUTS.find((s) => s.id === 'settings-search');
  assert.deepEqual(settings.altKeys, ['Ctrl', 'F']);
  const global = read('resources/js/components/GlobalShortcuts.jsx');
  assert.match(global, /"upload-inbox": \(\) => openInNewTab\("\/phone-upload\/inbox"\)/);
});

test('phone page: sections EN+Urdu, queue, exact Retry label, no rescan wording', () => {
  const page = read('server/src/services/phoneUploadPage.js');
  for (const text of ['Purchase Invoice', 'خریداری انوائس', 'Drug Licence',
    'NTN Certificate', 'Other Document', 'Retry · دوبارہ کوشش',
    'Retake · دوبارہ تصویر', 'My Uploads', 'indexedDB',
    'stays good while the shop computer is on']) {
    assert.ok(page.includes(text), `missing ${text}`);
  }
  assert.doesNotMatch(page, /rescan/i);
});

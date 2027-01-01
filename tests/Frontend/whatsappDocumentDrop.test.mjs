// Drag-and-drop document sharing to WhatsApp — DROP + SEND side
// (2026-12-11).
//
// Two kinds of tests, following the repo's node:test convention (no DOM,
// no React mount — see tests/Frontend/whatsappPopup.test.mjs):
//   (a) REAL unit tests for the pure helpers in
//       resources/js/utils/karobarDocumentDrag.js (the shared drag
//       contract) and resources/js/utils/whatsappDocumentSend.js
//       (send-payload builder, picker filtering, agent-status guard).
//   (b) SOURCE-CONTRACT tests that read the component sources and pin
//       the wiring the flow promises: drop zone + overlay copy, contact
//       picker + confirmation modals (portals, testids), Topbar
//       highlight + 500ms hover-to-open, popup not closing mid-drop or
//       under a send modal, and every guard surfacing in the UI.
// These cannot click a real drop: the full drag → picker → confirm →
// send flow is proven by the Playwright test agent (data-testids below);
// the send CALL SHAPE is pinned exactly here in (a).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DOCUMENT_DRAG_MIME,
  SUPPORTED_DOCUMENT_TYPES,
  documentTypeLabel,
  setDocumentDragPayload,
  parseDocumentDragPayload,
  isKarobarDocumentDrag,
  notifyDocumentDragStart,
  notifyDocumentDragEnd,
  isDocumentDragActive,
} from '../../resources/js/utils/karobarDocumentDrag.js';
import {
  buildShareWhatsAppPayload,
  SHARE_QUERY_PARAMS_ALLOWLIST,
  normalizeWhatsAppPhone,
  isSendablePhone,
  displayNameForContact,
  filterPickerContacts,
  interpretAgentStatus,
  shareErrorMessage,
  parseManualWhatsAppNumber,
  PERMISSION_DENIED_MESSAGE,
  NOT_LINKED_MESSAGE,
  AGENT_NOT_RUNNING_MESSAGE,
  AGENT_STATUS_UNKNOWN_MESSAGE,
  ALREADY_SENDING_MESSAGE,
  UNSUPPORTED_DOCUMENT_MESSAGE,
} from '../../resources/js/utils/whatsappDocumentSend.js';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

const fakeEvent = (types, stored) => ({
  dataTransfer: {
    types,
    _store: stored || {},
    setData(mime, value) {
      this._store[mime] = value;
    },
    getData(mime) {
      return this._store[mime] || '';
    },
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
  },
});

// --- (a) Shared drag contract --------------------------------------------

test('drag MIME is application/x-karobar-document', () => {
  assert.equal(DOCUMENT_DRAG_MIME, 'application/x-karobar-document');
});

test('supported document types match misc.js SUPPORTED_TYPES exactly', () => {
  assert.deepEqual(SUPPORTED_DOCUMENT_TYPES, [
    'sale_invoice', 'delivery_challan', 'quotation', 'customer_ledger',
    'supplier_ledger', 'payment', 'purchase_order', 'purchase_invoice',
    'sale_return', 'purchase_return', 'stock_disposal',
    'cash_drawer_session', 'stocktake_session', 'regular_refill_reminder',
  ]);
  const misc = readSrc('server/src/routes/misc.js');
  for (const t of SUPPORTED_DOCUMENT_TYPES) {
    assert.ok(misc.includes(`'${t}'`), `misc.js must list ${t}`);
  }
});

test('documentTypeLabel names every supported type', () => {
  assert.equal(documentTypeLabel('sale_invoice'), 'Sale Invoice');
  assert.equal(documentTypeLabel('customer_ledger'), 'Customer Ledger');
  assert.equal(documentTypeLabel('regular_refill_reminder'), 'Refill Reminder');
  assert.equal(documentTypeLabel('nope'), 'nope');
});

test('set + parse round-trips a document payload, effect is a copy', () => {
  const e = fakeEvent(['text/plain']);
  const doc = { documentType: 'sale_invoice', documentId: 42, title: 'INV-1042' };
  assert.equal(setDocumentDragPayload(e, doc), true);
  assert.equal(e.dataTransfer.effectAllowed, 'copy');
  assert.deepEqual(parseDocumentDragPayload(e), doc);
});

test('setDocumentDragPayload fails cleanly with no dataTransfer', () => {
  assert.equal(setDocumentDragPayload({}, { documentType: 'payment' }), false);
  assert.equal(setDocumentDragPayload(null, { documentType: 'payment' }), false);
});

test('parse returns null for non-Karobar drags and malformed payloads', () => {
  assert.equal(parseDocumentDragPayload(fakeEvent(['Files'])), null);
  assert.equal(parseDocumentDragPayload(fakeEvent([DOCUMENT_DRAG_MIME], {}), ), null);
  const badJson = fakeEvent([DOCUMENT_DRAG_MIME]);
  badJson.dataTransfer.setData(DOCUMENT_DRAG_MIME, '{not json');
  assert.equal(parseDocumentDragPayload(badJson), null);
  const noType = fakeEvent([DOCUMENT_DRAG_MIME]);
  noType.dataTransfer.setData(DOCUMENT_DRAG_MIME, JSON.stringify({ title: 'x' }));
  assert.equal(parseDocumentDragPayload(noType), null);
  const badId = fakeEvent([DOCUMENT_DRAG_MIME]);
  badId.dataTransfer.setData(DOCUMENT_DRAG_MIME, JSON.stringify({
    documentType: 'payment', documentId: { nested: true }, title: 'x',
  }));
  assert.equal(parseDocumentDragPayload(badId), null);
});

test('parse rejects unknown document types (never sends them)', () => {
  const e = fakeEvent([DOCUMENT_DRAG_MIME]);
  e.dataTransfer.setData(DOCUMENT_DRAG_MIME, JSON.stringify({
    documentType: 'stock_adjustment', documentId: 1, title: 'x',
  }));
  assert.equal(parseDocumentDragPayload(e), null);
});

test('parse keeps a null documentId, but a ledger carries queryParams with the party id', () => {
  const e = fakeEvent([DOCUMENT_DRAG_MIME]);
  e.dataTransfer.setData(DOCUMENT_DRAG_MIME, JSON.stringify({
    documentType: 'customer_ledger', documentId: null, title: 'Ledger — Ali',
    queryParams: { customer_id: 7, from: '2026-11-01', to: '2026-11-30' },
  }));
  assert.deepEqual(parseDocumentDragPayload(e), {
    documentType: 'customer_ledger', documentId: null, title: 'Ledger — Ali',
    queryParams: { customer_id: 7, from: '2026-11-01', to: '2026-11-30' },
  });
});

test('parse still accepts a ledger with no queryParams (back-compat)', () => {
  const e = fakeEvent([DOCUMENT_DRAG_MIME]);
  e.dataTransfer.setData(DOCUMENT_DRAG_MIME, JSON.stringify({
    documentType: 'customer_ledger', documentId: null, title: 'Ledger — Ali',
  }));
  assert.deepEqual(parseDocumentDragPayload(e), {
    documentType: 'customer_ledger', documentId: null, title: 'Ledger — Ali',
  });
});

test('set + parse round-trips a payload with queryParams', () => {
  const e = fakeEvent(['text/plain']);
  const doc = {
    documentType: 'supplier_ledger', documentId: null, title: 'Ledger — Bilal',
    queryParams: { supplier_id: 9, from: '2026-11-01', to: '2026-11-30' },
  };
  assert.equal(setDocumentDragPayload(e, doc), true);
  assert.deepEqual(parseDocumentDragPayload(e), doc);
  // Undefined-valued keys (an unset from/to) are dropped, not sent.
  const e2 = fakeEvent(['text/plain']);
  const doc2 = {
    documentType: 'customer_ledger', documentId: null, title: 'Ledger — Ali',
    queryParams: { customer_id: 7, from: undefined, to: undefined },
  };
  assert.equal(setDocumentDragPayload(e2, doc2), true);
  assert.deepEqual(parseDocumentDragPayload(e2), {
    documentType: 'customer_ledger', documentId: null, title: 'Ledger — Ali',
    queryParams: { customer_id: 7 },
  });
});

test('set + parse reject non-scalar queryParams (whole payload rejected)', () => {
  const invalid = [
    { documentType: 'customer_ledger', documentId: null, title: 'x', queryParams: 'nope' },
    { documentType: 'customer_ledger', documentId: null, title: 'x', queryParams: [1, 2] },
    { documentType: 'customer_ledger', documentId: null, title: 'x', queryParams: { customer_id: { nested: true } } },
    { documentType: 'customer_ledger', documentId: null, title: 'x', queryParams: { customer_id: [7] } },
    { documentType: 'customer_ledger', documentId: null, title: 'x', queryParams: { customer_id: true } },
    { documentType: 'customer_ledger', documentId: null, title: 'x', queryParams: { customer_id: null } },
    { documentType: 'customer_ledger', documentId: null, title: 'x', queryParams: { customer_id: Number.NaN } },
  ];
  for (const doc of invalid) {
    const e = fakeEvent(['text/plain']);
    assert.equal(setDocumentDragPayload(e, doc), false, JSON.stringify(doc));
    assert.equal(e.dataTransfer.getData(DOCUMENT_DRAG_MIME), '');
    assert.equal(e.dataTransfer.getData('text/plain'), '');
    const e2 = fakeEvent([DOCUMENT_DRAG_MIME]);
    e2.dataTransfer.setData(DOCUMENT_DRAG_MIME, JSON.stringify(doc));
    assert.equal(parseDocumentDragPayload(e2), null, JSON.stringify(doc));
  }
});

test('isKarobarDocumentDrag is types-only (getData is unreadable pre-drop)', () => {
  assert.equal(isKarobarDocumentDrag(fakeEvent([DOCUMENT_DRAG_MIME])), true);
  assert.equal(isKarobarDocumentDrag(fakeEvent(['Files', 'text/plain'])), false);
  assert.equal(isKarobarDocumentDrag(fakeEvent([])), false);
  assert.equal(isKarobarDocumentDrag({}), false);
  // DOMStringList shape (has .contains, no .includes)
  const listLike = { dataTransfer: { types: { contains: (t) => t === DOCUMENT_DRAG_MIME } } };
  assert.equal(isKarobarDocumentDrag(listLike), true);
});

test('notify start/end flip isDocumentDragActive', () => {
  assert.equal(isDocumentDragActive(), false);
  notifyDocumentDragStart({ documentType: 'payment', documentId: 7, title: 'PAY-7' });
  assert.equal(isDocumentDragActive(), true);
  notifyDocumentDragEnd();
  assert.equal(isDocumentDragActive(), false);
});

// --- (a) Send payload: the exact POST /api/share/whatsapp shape ----------

test('send payload is exact: type, id, phone, message (no size/template — Settings decides)', () => {
  assert.deepEqual(
    buildShareWhatsAppPayload(
      { documentType: 'sale_invoice', documentId: 42, title: 'INV-1042' },
      '923001234567',
      'INV-1042'
    ),
    {
      type: 'sale_invoice', id: 42,
      phone: '923001234567', message: 'INV-1042',
    }
  );
});

test('send payload omits id when the document has none (ledger case)', () => {
  const payload = buildShareWhatsAppPayload(
    { documentType: 'customer_ledger', documentId: null, title: 'Ledger — Ali' },
    '923001234567',
    'Ledger — Ali'
  );
  assert.equal('id' in payload, false);
  assert.equal(payload.type, 'customer_ledger');
});

test('ledger drop sends customer_id + from/to after type (modal position)', () => {
  const payload = buildShareWhatsAppPayload(
    {
      documentType: 'customer_ledger', documentId: null, title: 'Ledger — Ali',
      queryParams: { customer_id: 7, from: '2026-11-01', to: '2026-11-30' },
    },
    '923001234567',
    'Ledger — Ali'
  );
  assert.deepEqual(payload, {
    type: 'customer_ledger', customer_id: 7, from: '2026-11-01', to: '2026-11-30',
    phone: '923001234567', message: 'Ledger — Ali',
  });
  assert.deepEqual(Object.keys(payload), [
    'type', 'customer_id', 'from', 'to', 'phone', 'message',
  ]);
  // Supplier ledger mirrors it with supplier_id.
  const supplierPayload = buildShareWhatsAppPayload(
    {
      documentType: 'supplier_ledger', documentId: null, title: 'Ledger — Bilal',
      queryParams: { supplier_id: 9, from: '2026-11-01', to: '2026-11-30' },
    },
    '923001234567',
    'Ledger — Bilal'
  );
  assert.equal(supplierPayload.supplier_id, 9);
  assert.equal(supplierPayload.from, '2026-11-01');
  assert.equal(supplierPayload.to, '2026-11-30');
  assert.equal('id' in supplierPayload, false);
});

test('send payload spreads only allowlisted queryParams and drops unknown keys', () => {
  assert.deepEqual(SHARE_QUERY_PARAMS_ALLOWLIST, ['customer_id', 'supplier_id', 'from', 'to']);
  const payload = buildShareWhatsAppPayload(
    {
      documentType: 'customer_ledger', documentId: null, title: 'Ledger — Ali',
      queryParams: {
        customer_id: 7, from: '2026-11-01', to: '2026-11-30',
        id: 999, size: 'thermal', template: 'bold', show_logo: false,
        email: 'a@b.c', supplier_id: 3,
      },
    },
    '923001234567',
    'Ledger — Ali'
  );
  // supplier_id IS allowlisted, so it spreads too (harmless: the server
  // only reads the party id matching the ledger type); everything else
  // outside the allowlist is dropped, including id/size/template.
  assert.equal(payload.customer_id, 7);
  assert.equal(payload.supplier_id, 3);
  assert.equal(payload.from, '2026-11-01');
  assert.equal(payload.to, '2026-11-30');
  // No size/template in the payload: the server must render with the
  // template selected in Settings, not a hardcoded standard/A4.
  assert.equal(payload.size, undefined);
  assert.equal(payload.template, undefined);
  assert.equal('id' in payload, false);
  assert.equal('show_logo' in payload, false);
  assert.equal('email' in payload, false);
});

test('send payload falls back to the document title when caption is blank', () => {
  const payload = buildShareWhatsAppPayload(
    { documentType: 'payment', documentId: 7, title: 'PAY-7' },
    '923001234567',
    '   '
  );
  assert.equal(payload.message, 'PAY-7');
});

test('send payload is null for an unsupported document type', () => {
  assert.equal(
    buildShareWhatsAppPayload({ documentType: 'stock_adjustment', documentId: 1, title: 'x' }, '923001234567', 'x'),
    null
  );
  assert.equal(buildShareWhatsAppPayload(null, '923001234567', 'x'), null);
});

// --- (a) Picker: phone validity + search ----------------------------------

test('phone validity is digit-based, 7–15 digits', () => {
  assert.equal(isSendablePhone('923001234567'), true);
  assert.equal(isSendablePhone('0300-1234567'), true);
  assert.equal(isSendablePhone('+92 300 1234567'), true);
  assert.equal(isSendablePhone(''), false);
  assert.equal(isSendablePhone(null), false);
  assert.equal(isSendablePhone('abc'), false);
  assert.equal(isSendablePhone('123456'), false);
  assert.equal(isSendablePhone('1234567890123456'), false);
  assert.equal(normalizeWhatsAppPhone('0300-123 4567'), '03001234567');
});

test('picker filters out contacts with no/invalid phone', () => {
  const convs = [
    { phone: '923001234567', display_name: 'Ali' },
    { phone: '', display_name: 'No Phone' },
    { phone: 'abc', display_name: 'Letters' },
    { phone: '123', display_name: 'Too Short' },
    { phone: null, display_name: 'Null Phone' },
  ];
  assert.deepEqual(
    filterPickerContacts(convs, '').map((c) => c.display_name),
    ['Ali']
  );
});

test('picker search filters name (case-insensitive) and phone digits', () => {
  const convs = [
    { phone: '923001234567', display_name: 'Ali Raza' },
    { phone: '923219876543', display_name: 'Bilal' },
    { phone: '923333333333', display_name: 'Sara' },
  ];
  assert.deepEqual(filterPickerContacts(convs, 'ali').map((c) => c.display_name), ['Ali Raza']);
  assert.deepEqual(filterPickerContacts(convs, 'ALI').map((c) => c.display_name), ['Ali Raza']);
  assert.deepEqual(filterPickerContacts(convs, '9876').map((c) => c.display_name), ['Bilal']);
  assert.deepEqual(filterPickerContacts(convs, '0300').map((c) => c.display_name), ['Ali Raza']);
  assert.deepEqual(filterPickerContacts(convs, 'zzz'), []);
});

test('picker display name falls back to +phone, then Unknown contact', () => {
  assert.equal(displayNameForContact({ display_name: 'Ali', phone: '923001234567' }), 'Ali');
  assert.equal(displayNameForContact({ display_name: '  ', phone: '923001234567' }), '+923001234567');
  assert.equal(displayNameForContact({ display_name: '', phone: '' }), 'Unknown contact');
});

// --- (a) Agent-status guard: linked first, then running --------------------
// Semantics from server/src/services/whatsappAgent.js getStatus:
//   linked = status === 'connected' OR persisted creds (registered === true)
//   running = sidecar answers (unreachable → status 'stopped'; 401 zombie
//     → status 'stale', both running:false). Live needs linked + running.

test('agent guard passes only when linked AND running', () => {
  assert.deepEqual(
    interpretAgentStatus({ running: true, agent_running: true, status: 'connected', connected: true, linked: true }),
    { ok: true, reason: null, message: null }
  );
});

test('agent guard says not-linked when the shop never linked (agent up)', () => {
  const r = interpretAgentStatus({ running: true, status: 'qr_ready', connected: false, linked: false });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-linked');
  assert.equal(r.message, NOT_LINKED_MESSAGE);
  assert.equal(
    NOT_LINKED_MESSAGE,
    'WhatsApp is not linked — link it in Settings → Document Sharing → WhatsApp Integration'
  );
});

test('agent guard says agent-not-running for a linked shop whose sidecar is down', () => {
  // Unreachable sidecar: running false, status 'stopped', but linked
  // stays true via persisted creds — must NOT say "not linked".
  const r = interpretAgentStatus({ running: false, agent_running: false, status: 'stopped', connected: false, linked: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'agent-stopped');
  assert.equal(r.message, AGENT_NOT_RUNNING_MESSAGE);
  assert.equal(AGENT_NOT_RUNNING_MESSAGE, 'WhatsApp agent is not running');
});

test('agent guard treats a stale (401 zombie) sidecar as not running', () => {
  const r = interpretAgentStatus({ running: false, status: 'stale', connected: false, linked: true, stale_sidecar: true });
  assert.equal(r.reason, 'agent-stopped');
});

test('agent guard reads running from agent_running when running is absent', () => {
  assert.equal(interpretAgentStatus({ agent_running: true, status: 'connected', linked: true }).ok, true);
  assert.equal(interpretAgentStatus({ agent_running: false, status: 'connected', linked: true }).reason, 'agent-stopped');
});

test('agent guard blocks on an unknown status (fetch failed) — never sends blind', () => {
  assert.equal(interpretAgentStatus(null).reason, 'unknown');
  assert.equal(interpretAgentStatus(undefined).reason, 'unknown');
  assert.equal(interpretAgentStatus('garbage').reason, 'unknown');
  assert.equal(interpretAgentStatus(null).message, AGENT_STATUS_UNKNOWN_MESSAGE);
});

test('share errors surface the server message, 404, then a fallback', () => {
  assert.equal(
    shareErrorMessage({ response: { data: { message: 'Document not found' } } }),
    'Document not found'
  );
  assert.equal(shareErrorMessage({ response: { status: 404, data: {} } }), 'Document not found');
  assert.equal(shareErrorMessage(new Error('boom')), 'boom');
  assert.equal(shareErrorMessage({}), 'Failed to send document on WhatsApp');
});

test('guard copy is exact', () => {
  assert.equal(PERMISSION_DENIED_MESSAGE, "You don't have permission to send on WhatsApp");
  assert.equal(ALREADY_SENDING_MESSAGE, 'A document is already sending — please wait');
  assert.equal(UNSUPPORTED_DOCUMENT_MESSAGE, "This document can't be sent on WhatsApp");
});

// --- (b) Inbox drop zone ----------------------------------------------------

test('whole inbox is the drop zone with all four handlers + testid', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(src, /data-testid="whatsapp-drop-zone"/);
  assert.match(src, /onDragEnter=\{handleInboxDragEnter\}/);
  assert.match(src, /onDragLeave=\{handleInboxDragLeave\}/);
  assert.match(src, /onDragOver=\{handleInboxDragOver\}/);
  assert.match(src, /onDrop=\{handleInboxDrop\}/);
  // Only Karobar drags accepted; anything else is a no-op (early return).
  assert.match(src, /if \(!isKarobarDocumentDrag\(e\)\) return;/);
  assert.match(src, /parseDocumentDragPayload\(e\)/);
  assert.match(src, /dropEffect = "copy"/);
  // The shared module is imported — no second copy of the MIME string.
  assert.match(src, /from "@\/utils\/karobarDocumentDrag\.js"/);
  assert.doesNotMatch(src, /application\/x-karobar-document/);
});

test('inbox overlay copy covers chat-open and chat-closed', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(src, /Drop to send to \$\{displayName\(selectedConv\)\}/);
  assert.match(src, /Drop to choose who to send to/);
  assert.match(src, /data-testid="whatsapp-drop-overlay"/);
  // Overlay must not swallow the drop: pointer-events-none.
  assert.match(src, /pointer-events-none absolute inset-0/);
  // Flicker guard: enter/leave counted, cleared at zero + on drag-end.
  assert.match(src, /dragCounterRef\.current \+= 1/);
  assert.match(src, /karobar:document-drag-end/);
});

test('inbox drop guards: bad payload, no permission, double-send', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(src, /UNSUPPORTED_DOCUMENT_MESSAGE/);
  assert.match(src, /if \(!canReply\)/);
  assert.match(src, /PERMISSION_DENIED_MESSAGE/);
  assert.match(src, /if \(documentSending\)/);
  assert.match(src, /ALREADY_SENDING_MESSAGE/);
  assert.match(src, /const \[documentSending, setDocumentSending\] = useState\(false\)/);
});

test('inbox drop routes: explicitly-open chat → confirm, otherwise → picker', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // Lane A: auto-selected first chat must NOT route straight to confirm.
  assert.match(src, /if \(!forcePicker && selectedConv && explicitPhone === selectedConv\.phone\) \{\s*setConfirmTarget\(/);
  assert.match(src, /setDropDoc\(doc\);\s*setPickerOpen\(true\)/);
  assert.match(src, /<WhatsAppContactPicker/);
  assert.match(src, /<WhatsAppDocumentSendConfirm/);
  // Picker selection opens the picked contact's thread, then confirms.
  assert.match(src, /selectConversation\(contact\.phone\)/);
  // Success refreshes the thread + list so the sent document appears.
  assert.match(src, /fetchThread\(confirmTarget\.recipient\.phone\)/);
  assert.match(src, /fetchConversations\(\{ silent: true \}\)/);
});

// --- (b) Confirmation modal ---------------------------------------------------

test('confirm modal: testids, portal above popup, caption, guard, send shape', () => {
  const src = readSrc('resources/js/components/WhatsAppDocumentSendConfirm.jsx');
  assert.match(src, /data-testid="document-send-confirm"/);
  assert.match(src, /data-testid="document-send-button"/);
  assert.match(src, /data-testid="document-send-cancel"/);
  assert.match(src, /createPortal\(/);
  assert.match(src, /z-\[120\]/);
  // Caption prefilled with the document title.
  assert.match(src, /useState\(doc\?\.title \|\| ""\)/);
  // Agent guard is checked BEFORE the send POST (order matters).
  assert.ok(
    src.indexOf('/api/settings/whatsapp-agent/status') <
      src.indexOf('axios.post("/api/share/whatsapp"'),
    'agent status must be checked before posting the send'
  );
  assert.match(src, /interpretAgentStatus\(agentStatus\)/);
  assert.match(src, /buildShareWhatsAppPayload\(doc, recipient\.phone, caption\)/);
  // Failure shows the server message with Retry; thread untouched on failure.
  assert.match(src, /shareErrorMessage\(err\)/);
  assert.match(src, /\{error \? "Retry" : "Send"\}/);
  // Success toasts + calls onSent (the inbox refreshes the thread).
  assert.match(src, /toast\.success\(`Document sent to/);
  assert.match(src, /onSent\?\.\(\)/);
  // Escape / backdrop cancel; never while a send is in flight.
  assert.match(src, /if \(e\.key === "Escape" && !sending\) onClose/);
});

// --- (b) Contact picker ---------------------------------------------------------

test('contact picker: testid, portal, conversations source, empty states', () => {
  const src = readSrc('resources/js/components/WhatsAppContactPicker.jsx');
  assert.match(src, /data-testid="document-contact-picker"/);
  assert.match(src, /createPortal\(/);
  assert.match(src, /z-\[120\]/);
  assert.match(src, /axios\.get\("\/api\/whatsapp\/conversations"\)/);
  assert.match(src, /filterPickerContacts\(conversations, query\)/);
  assert.match(src, /No WhatsApp conversations yet/);
  assert.match(src, /No contacts match/);
  assert.match(src, /data-testid="document-picker-cancel"/);
});

// --- (b) Topbar icon --------------------------------------------------------------

test('topbar highlights the WhatsApp icon during a document drag', () => {
  const src = readSrc('resources/js/components/Topbar.jsx');
  assert.match(src, /window\.addEventListener\("karobar:document-drag-start"/);
  assert.match(src, /window\.addEventListener\("karobar:document-drag-end"/);
  assert.match(src, /data-document-drag-active=\{documentDragActive/);
  assert.match(src, /ring-emerald-500 animate-pulse/);
  // Normal click-to-open is untouched.
  assert.match(src, /aria-label="Open WhatsApp"/);
  assert.match(src, /setWhatsappPopupOpen\(false\)/);
});

test('topbar opens the popup after ~500ms hover mid-drag', () => {
  const src = readSrc('resources/js/components/Topbar.jsx');
  assert.match(src, /onDragEnter=\{handleWhatsAppDragEnter\}/);
  assert.match(src, /onDragLeave=\{handleWhatsAppDragLeave\}/);
  assert.match(src, /setTimeout\(\(\) => \{\s*docDragHoverTimerRef\.current = null;\s*setWhatsappPopupPhone\(""\)/);
  assert.match(src, /\}, 500\)/);
  assert.match(src, /clearTimeout\(docDragHoverTimerRef\.current\)/);
  // Hover timer is a timeout, not a second polling loop. The Topbar's
  // one loop is its 30s notifications visibility-poll (Perf Batch 2);
  // count every poll starter so a second loop in any form fails.
  assert.equal(
    (src.match(/\b(?:setInterval|startLeaderPoll|startVisibilityPoll)\(/g) || []).length,
    1
  );
  assert.match(src, /startVisibilityPoll\(\s*\(\) => fetchCount\(\{ isInitialMount: false \}\), 30000\)/);
});

// --- (b) Popup must not close mid-drop or under a send modal ----------------------

test('popup ignores Escape/mousedown while a send modal is open; drop ends with mouseup', () => {
  const src = readSrc('resources/js/components/WhatsAppPopup.jsx');
  assert.match(src, /document-send-confirm/);
  assert.match(src, /document-contact-picker/);
  assert.match(src, /target\?\.closest\?\.\(/);
  // The close-on-mousedown listener is still there (normal close works).
  assert.match(src, /window\.addEventListener\("mousedown", onDown\)/);
});

// --- (b) No automation re-added, no server change -----------------------------------

test('drop/send files contain no automation or auto-reply code', () => {
  for (const rel of [
    'resources/js/components/WhatsAppInbox.jsx',
    'resources/js/components/WhatsAppDocumentSendConfirm.jsx',
    'resources/js/components/WhatsAppContactPicker.jsx',
    'resources/js/utils/karobarDocumentDrag.js',
    'resources/js/utils/whatsappDocumentSend.js',
    'resources/js/components/Topbar.jsx',
    'resources/js/components/WhatsAppPopup.jsx',
  ]) {
    const src = readSrc(rel);
    assert.doesNotMatch(src, /auto-?reply/i, `${rel}: no auto-reply`);
    // The inbox carries the automation PAUSE control (staff takeover);
    // the drop/send path itself must never gain automation code.
    if (!rel.endsWith('WhatsAppInbox.jsx')) {
      assert.doesNotMatch(src, /automation/i, `${rel}: no automation`);
    }
  }
});

test('shared drag module is the single source of the contract', () => {
  const drag = readSrc('resources/js/utils/karobarDocumentDrag.js');
  for (const name of [
    'DOCUMENT_DRAG_MIME', 'SUPPORTED_DOCUMENT_TYPES',
    'setDocumentDragPayload', 'parseDocumentDragPayload',
    'isKarobarDocumentDrag', 'notifyDocumentDragStart',
    'notifyDocumentDragEnd', 'isDocumentDragActive',
  ]) {
    assert.ok(drag.includes(`export ${name.startsWith('DOCUMENT') || name.startsWith('SUPPORTED') ? 'const' : 'function'} ${name}`), `exports ${name}`);
  }
  assert.match(drag, /karobar:document-drag-start/);
  assert.match(drag, /karobar:document-drag-end/);
});


// --- (b) Real-input popup/icon regressions (Malik, 2026-12-11) -------------

test('popup defers outside-close for a document grab, closes on plain mouseup', () => {
  const src = readSrc('resources/js/components/WhatsAppPopup.jsx');
  assert.match(src, /data-document-drag-surface="true"/);
  assert.match(src, /karobar:document-drag-start/);
  assert.match(src, /window\.addEventListener\("mouseup", onMouseUp\)/);
  assert.match(src, /const onMouseUp = \(\) => \{\s*cleanup\(\);\s*onClose\(\);/);
  assert.match(src, /pendingDocument=\{pendingDocument\}/);
  assert.match(src, /onPendingDocumentConsumed=\{onPendingDocumentConsumed\}/);
});

test('topbar hover ignores child transitions and direct icon drop is handled', () => {
  const src = readSrc('resources/js/components/Topbar.jsx');
  assert.match(src, /currentTarget.*contains.*relatedTarget/);
  assert.match(src, /onDragOver=\{handleWhatsAppDragOver\}/);
  assert.match(src, /onDrop=\{handleWhatsAppDrop\}/);
  assert.match(src, /parseDocumentDragPayload\(e\)/);
  assert.match(src, /setPendingWhatsAppDocument\(doc\)/);
  assert.match(src, /pendingDocument=\{pendingWhatsAppDocument\}/);
  assert.match(src, /dropEffect = "copy"/);
});

test('inbox consumes a Topbar-icon pending document once through shared guards', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(src, /pendingDocument = null/);
  assert.match(src, /pendingDocumentHandledRef/);
  assert.match(src, /if \(permsLoading \|\| loading\) return;/);
  assert.match(src, /routeDocumentDrop\(pendingDocument, \{ forcePicker: true \}\)/);
  assert.match(src, /onPendingDocumentConsumed\?\.\(\)/);
  assert.match(src, /const routeDocumentDrop = useCallback/);
});

// --- (c) Lane A (Malik, 2026-12-11): picker always asks who; manual
// number entry; sent PDF opens on our side -------------------------------

test('manual number: Pakistani formats normalise to 92… JID form', () => {
  for (const raw of [
    '0321-765 4321', '03217654321', '+92 321 7654321', '923217654321',
    '92 321 7654321', '0092 321 7654321', '3217654321', '(0321) 765.4321',
  ]) {
    const r = parseManualWhatsAppNumber(raw);
    assert.equal(r.ok, true, raw);
    assert.equal(r.phone, '923217654321', raw);
    assert.equal(r.jid, '923217654321@s.whatsapp.net', raw);
  }
  const intl = parseManualWhatsAppNumber('+44 20 7946 0958');
  assert.equal(intl.ok, true);
  assert.equal(intl.phone, '442079460958');
});

test('manual number: invalid input is rejected with a clear error, never a phone', () => {
  for (const raw of ['', '12345', '0300123', '032176543210', 'abc', '0300-ABC-4567', '04235712345', '+92 421 2345678']) {
    const r = parseManualWhatsAppNumber(raw);
    assert.equal(r.ok, false, raw);
    assert.equal(r.phone, null, raw);
    assert.match(r.error, /valid WhatsApp number/);
  }
});

test('icon drop always forces the picker; auto-select cannot hijack routing', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(src, /const \[explicitPhone, setExplicitPhone\] = useState\(null\)/);
  assert.match(src, /explicit: Boolean\(match\)/);
  assert.match(src, /!forcePicker && selectedConv && explicitPhone === selectedConv\.phone/);
  assert.match(src, /routeDocumentDrop\(pendingDocument, \{ forcePicker: true \}\)/);
  // Back to the list: the chat is no longer explicitly open.
  assert.match(src, /setMobileThread\(false\);\s*setExplicitPhone\(null\);/);
});

test('picker offers manual number entry with validation error, sends nothing itself', () => {
  const src = readSrc('resources/js/components/WhatsAppContactPicker.jsx');
  assert.match(src, /data-testid="document-picker-manual-input"/);
  assert.match(src, /data-testid="document-picker-manual-use"/);
  assert.match(src, /data-testid="document-picker-manual-error"/);
  assert.match(src, /parseManualWhatsAppNumber\(manualNumber\)/);
  assert.doesNotMatch(src, /share\/whatsapp/);
});

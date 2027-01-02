// Drag-and-drop document sharing to WhatsApp — DRAG SOURCE side
// (2026-12-11).
//
// Two kinds of tests, following the repo's node:test convention (no DOM,
// no React mount — see tests/Frontend/whatsappPopup.test.mjs):
//   (a) REAL unit tests for the shared contract module
//       resources/js/utils/karobarDocumentDrag.js: set/parse round-trip,
//       text/plain title fallback, invalid payloads rejected, unknown
//       types rejected, null id allowed (ledgers), types-only detection,
//       start/end events + active flag.
//   (b) SOURCE-CONTRACT tests that pin the wiring: every view that mounts
//       a ShareDocumentModal with a concrete shareable document renders a
//       <DraggableDocument> with the SAME documentType/documentId the modal
//       call uses, plus the component's own contract (draggable, copy
//       effect, grip + hint, testid, document-type attribute).
// The live drag → drop → send flow is proven by the Playwright test agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DOCUMENT_DRAG_MIME,
  SUPPORTED_DOCUMENT_TYPES,
  isValidDocumentDragPayload,
  setDocumentDragPayload,
  parseDocumentDragPayload,
  isKarobarDocumentDrag,
  notifyDocumentDragStart,
  notifyDocumentDragEnd,
  isDocumentDragActive,
} from '../../resources/js/utils/karobarDocumentDrag.js';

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

// --- (a) Shared drag contract: set / parse ---------------------------------

test('set + parse round-trips a document payload, effect is a copy', () => {
  const e = fakeEvent(['text/plain']);
  const doc = { documentType: 'sale_invoice', documentId: 42, title: 'Sale Invoice INV-1042' };
  assert.equal(setDocumentDragPayload(e, doc), true);
  assert.equal(e.dataTransfer.effectAllowed, 'copy');
  assert.deepEqual(parseDocumentDragPayload(e), doc);
});

test('set writes the title to text/plain as a fallback for plain targets', () => {
  const e = fakeEvent(['text/plain']);
  assert.equal(
    setDocumentDragPayload(e, { documentType: 'payment', documentId: 7, title: 'Payment PAY-7' }),
    true
  );
  assert.equal(e.dataTransfer.getData('text/plain'), 'Payment PAY-7');
  assert.equal(e.dataTransfer.getData(DOCUMENT_DRAG_MIME), JSON.stringify({
    documentType: 'payment', documentId: 7, title: 'Payment PAY-7',
  }));
});

test('set rejects invalid payloads and sets nothing', () => {
  const invalid = [
    null,
    undefined,
    'nope',
    { documentType: 'stock_adjustment', documentId: 1, title: 'x' }, // unknown type
    { documentType: 'payment', documentId: 0, title: 'x' },
    { documentType: 'payment', documentId: -3, title: 'x' },
    { documentType: 'payment', documentId: 1.5, title: 'x' },
    { documentType: 'payment', documentId: '7', title: 'x' }, // string id
    { documentType: 'payment', documentId: { nested: true }, title: 'x' },
    { documentType: 'payment', documentId: 7, title: '' },
    { documentType: 'payment', documentId: 7, title: '   ' },
    { documentType: 'payment', documentId: 7 },
    { documentId: 7, title: 'x' },
  ];
  for (const doc of invalid) {
    const e = fakeEvent(['text/plain']);
    assert.equal(setDocumentDragPayload(e, doc), false, JSON.stringify(doc));
    assert.equal(e.dataTransfer.getData(DOCUMENT_DRAG_MIME), '');
    assert.equal(e.dataTransfer.getData('text/plain'), '');
    assert.equal(isValidDocumentDragPayload(doc), false, JSON.stringify(doc));
  }
});

test('set accepts a null documentId (ledgers carry no single id)', () => {
  const e = fakeEvent(['text/plain']);
  const doc = { documentType: 'customer_ledger', documentId: null, title: 'Customer Ledger — Ali' };
  assert.equal(setDocumentDragPayload(e, doc), true);
  assert.deepEqual(parseDocumentDragPayload(e), doc);
  assert.equal(isValidDocumentDragPayload(doc), true);
  // undefined id normalises to null
  assert.equal(
    isValidDocumentDragPayload({ documentType: 'supplier_ledger', title: 'Supplier Ledger — Bilal' }),
    true
  );
});

test('parse rejects invalid payloads (unknown type, bad id, empty title)', () => {
  const cases = [
    { documentType: 'stock_adjustment', documentId: 1, title: 'x' },
    { documentType: 'payment', documentId: 0, title: 'x' },
    { documentType: 'payment', documentId: -1, title: 'x' },
    { documentType: 'payment', documentId: 2.5, title: 'x' },
    { documentType: 'payment', documentId: '7', title: 'x' },
    { documentType: 'payment', documentId: 7, title: '' },
    { documentType: 'payment', documentId: 7, title: '  ' },
    { documentType: 'payment', documentId: 7 },
    { documentId: 7, title: 'x' },
  ];
  for (const doc of cases) {
    const e = fakeEvent([DOCUMENT_DRAG_MIME]);
    e.dataTransfer.setData(DOCUMENT_DRAG_MIME, JSON.stringify(doc));
    assert.equal(parseDocumentDragPayload(e), null, JSON.stringify(doc));
  }
  assert.equal(parseDocumentDragPayload(fakeEvent(['Files'])), null);
  assert.equal(parseDocumentDragPayload(fakeEvent([DOCUMENT_DRAG_MIME], {})), null);
  const badJson = fakeEvent([DOCUMENT_DRAG_MIME]);
  badJson.dataTransfer.setData(DOCUMENT_DRAG_MIME, '{not json');
  assert.equal(parseDocumentDragPayload(badJson), null);
  // text/plain carrying just a title is the plain-target fallback, not a doc
  const titleOnly = fakeEvent(['text/plain']);
  titleOnly.dataTransfer.setData('text/plain', 'Sale Invoice INV-1042');
  assert.equal(parseDocumentDragPayload(titleOnly), null);
});

test('parse accepts a JSON payload on text/plain as a fallback', () => {
  const e = fakeEvent(['text/plain']);
  e.dataTransfer.setData(
    'text/plain',
    JSON.stringify({ documentType: 'quotation', documentId: 9, title: 'Quotation Q-9' })
  );
  assert.deepEqual(parseDocumentDragPayload(e), {
    documentType: 'quotation', documentId: 9, title: 'Quotation Q-9',
  });
});

test('isKarobarDocumentDrag is types-only', () => {
  assert.equal(isKarobarDocumentDrag(fakeEvent([DOCUMENT_DRAG_MIME])), true);
  assert.equal(isKarobarDocumentDrag(fakeEvent([DOCUMENT_DRAG_MIME, 'text/plain'])), true);
  assert.equal(isKarobarDocumentDrag(fakeEvent(['Files', 'text/plain'])), false);
  assert.equal(isKarobarDocumentDrag(fakeEvent([])), false);
  assert.equal(isKarobarDocumentDrag({}), false);
  assert.equal(isKarobarDocumentDrag(null), false);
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

test('supported types are exactly the server SUPPORTED_TYPES', () => {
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

// --- (b) DraggableDocument component contract -------------------------------

test('DraggableDocument: draggable, copy effect, grip + hint, testids', () => {
  const src = readSrc('resources/js/components/DraggableDocument.jsx');
  assert.match(src, /draggable/);
  assert.match(src, /data-testid="draggable-document"/);
  assert.match(src, /data-document-type=\{documentType\}/);
  assert.match(src, /title="Drag to WhatsApp to send \(header only\)/);
  assert.match(src, /Drag to WhatsApp to send/);
  assert.match(src, /effectAllowed = "copy"/);
  assert.match(src, /setDocumentDragPayload\(event, doc\)/);
  assert.match(src, /notifyDocumentDragStart\(doc\)/);
  assert.match(src, /notifyDocumentDragEnd\(\)/);
  // Grip glyph from the single Tabler pack (IconGripVertical).
  assert.match(src, /IconGripVertical/);
  assert.match(src, /IconGripVertical/); assert.doesNotMatch(src, /heroicons/);
  // Dragging must not leave a text selection behind.
  assert.match(src, /removeAllRanges/);
  // No document yet → children render plain, no grip, no drag.
  assert.match(src, /isValidDocumentDragPayload\(doc\)/);
  assert.match(src, /display: "contents"/);
  // queryParams (ledger party id + date range) ride on the doc payload.
  assert.match(src, /queryParams,/);
  assert.match(src, /\.\.\.\(queryParams !== undefined \? \{ queryParams \} : \{\}\)/);
});

// --- (b) Every wired source renders a draggable with the modal's doc -------

// [file, documentType, documentId expression as written in the source]
// documentId null = ledgers (the modal shares them by party query params;
// the drag carries no id — the party id + date range ride in queryParams,
// mirroring the modal's queryParams exactly, and the party name rides in
// the title).
const WIRED_SOURCES = [
  ['resources/js/pages/SaleInvoice/Show.jsx', 'sale_invoice', 'Number(id)'],
  ['resources/js/pages/SaleInvoice/Show.jsx', 'delivery_challan', 'Number(id)'],
  ['resources/js/pages/SaleInvoice/Index.jsx', 'sale_invoice', 'invoice.id'],
  ['resources/js/pages/SaleInvoice/BarcodePos.jsx', 'sale_invoice', 'completedSale.invoice_id'],
  ['resources/js/pages/SaleInvoice/BarcodePos.jsx', 'quotation', 'p.draftId ?? null'],
  // Show.jsx is now a Tax/Legacy wrapper; BOTH real shows must stay wired.
  ['resources/js/pages/PurchaseInvoice/ShowTax.jsx', 'purchase_invoice', 'Number(inv?.id || id) || null'],
  ['resources/js/pages/PurchaseInvoice/ShowLegacy.jsx', 'purchase_invoice', 'Number(inv?.id || id) || null'],
  ['resources/js/pages/PurchaseInvoice/index.jsx', 'purchase_invoice', 'inv.id'],
  ['resources/js/pages/PurchaseReturn/index.jsx', 'purchase_return', 'viewingReturn?.id'],
  ['resources/js/pages/Payments/index.jsx', 'payment', 'payment.id'],
  ['resources/js/components/PaymentReceiptModal.jsx', 'payment', 'payment?.id'],
  ['resources/js/pages/Ledger/CustomerLedgerPage.jsx', 'customer_ledger', null],
  ['resources/js/pages/Ledger/SupplierLedgerPage.jsx', 'supplier_ledger', null],
  ['resources/js/pages/PurchaseOrders.jsx', 'purchase_order', 'po.id'],
  ['resources/js/pages/PurchaseOrders.jsx', 'purchase_order', 'order?.id'],
  ['resources/js/pages/SaleReturn/Index.jsx', 'sale_return', 'viewingReturn?.id'],
  ['resources/js/components/DisposalCertificateModal.jsx', 'stock_disposal', 'disposal?.id'],
  ['resources/js/components/InvoiceDraftsModal.jsx', 'quotation', 'd.id'],
  ['resources/js/pages/CashDrawer/index.jsx', 'cash_drawer_session', 'session.id'],
  ['resources/js/pages/CashDrawer/index.jsx', 'cash_drawer_session', 'lastClosedSession.id'],
  ['resources/js/pages/stocktake/Review.jsx', 'stocktake_session', 'session?.id'],
  ['resources/js/pages/stocktake/Session.jsx', 'stocktake_session', 'session?.id'],
  ['resources/js/components/RegularRefillReminderModal.jsx', 'regular_refill_reminder', 'customer?.id'],
];

test('each wired source renders a DraggableDocument with the modal document', () => {
  for (const [file, documentType, documentId] of WIRED_SOURCES) {
    const src = readSrc(file);
    // The file still mounts its ShareDocumentModal (share must not break) —
    // except RegularRefillReminderModal, which shares via a direct POST to
    // /api/share/whatsapp and never mounts the modal.
    if (file !== 'resources/js/components/RegularRefillReminderModal.jsx') {
      assert.ok(src.includes('<ShareDocumentModal'), `${file}: ShareDocumentModal gone`);
    } else {
      assert.ok(
        src.includes('axios.post("/api/share/whatsapp"'),
        `${file}: direct WhatsApp share POST gone`
      );
    }
    assert.ok(
      src.includes('DraggableDocument'),
      `${file}: no DraggableDocument`
    );
    // Opening tags of every DraggableDocument in the file.
    const tags = src.match(/<DraggableDocument[\s\S]*?>/g) || [];
    assert.ok(tags.length > 0, `${file}: no <DraggableDocument> tag`);
    const match = tags.find(
      (tag) =>
        tag.includes(`documentType="${documentType}"`) &&
        (documentId === null
          ? tag.includes('documentId={null}')
          : tag.includes(`documentId={${documentId}`))
    );
    assert.ok(
      match,
      `${file}: no <DraggableDocument documentType="${documentType}" documentId={${documentId}}>`
    );
  }
});

test('MissingReports wires both ledger types from the party row', () => {
  const src = readSrc('resources/js/pages/Reports/MissingReports.jsx');
  assert.ok(src.includes('<ShareDocumentModal'), 'ShareDocumentModal gone');
  const tags = src.match(/<DraggableDocument[\s\S]*?>/g) || [];
  assert.equal(tags.length, 1, 'exactly one draggable in MissingReports');
  assert.match(tags[0], /customer_ledger/);
  assert.match(tags[0], /supplier_ledger/);
  assert.match(tags[0], /documentId=\{null\}/);
  assert.match(tags[0], /row\.party_name/);
});

// --- (b) queryParams: only the sources whose Share modal passes them ------
// Per-source table (modal queryParams → draggable queryParams, identical):
//   CustomerLedgerPage  { customer_id, from, to }  (from/to only when set)
//   SupplierLedgerPage  { supplier_id, from, to }  (from/to only when set)
//   MissingReports      { customer_id } | { supplier_id }  (party only —
//                       its modal passes no date range, so neither does
//                       the drag, even though the view has from/to state)
// Every other ShareDocumentModal usage passes no queryParams, so no other
// wired draggable may carry any.
test('ledger draggables carry exactly their Share modal queryParams', () => {
  const customer = readSrc('resources/js/pages/Ledger/CustomerLedgerPage.jsx');
  const customerTags = customer.match(/<DraggableDocument[\s\S]*?>/g) || [];
  assert.equal(customerTags.length, 1);
  assert.match(customerTags[0], /queryParams=\{\{\s*customer_id: customerId,\s*from: fromDate \|\| undefined,\s*to: toDate \|\| undefined,\s*\}\}/);
  // The draggable mirrors the modal call in the same file, key for key.
  assert.equal(
    (customer.match(/queryParams=\{\{\s*customer_id: customerId,\s*from: fromDate \|\| undefined,\s*to: toDate \|\| undefined,\s*\}\}/g) || []).length,
    2,
    'draggable + modal must both pass the same queryParams'
  );

  const supplier = readSrc('resources/js/pages/Ledger/SupplierLedgerPage.jsx');
  const supplierTags = supplier.match(/<DraggableDocument[\s\S]*?>/g) || [];
  assert.equal(supplierTags.length, 1);
  assert.match(supplierTags[0], /queryParams=\{\{\s*supplier_id: supplierId,\s*from: fromDate \|\| undefined,\s*to: toDate \|\| undefined,\s*\}\}/);

  const missing = readSrc('resources/js/pages/Reports/MissingReports.jsx');
  const missingTags = missing.match(/<DraggableDocument[\s\S]*?>/g) || [];
  assert.equal(missingTags.length, 1);
  assert.match(missingTags[0], /\{ customer_id: row\.party_id \}/);
  assert.match(missingTags[0], /\{ supplier_id: row\.party_id \}/);
  assert.doesNotMatch(missingTags[0], /\bfrom\b/);
  assert.doesNotMatch(missingTags[0], /\bto\b/);
});

test('no other wired draggable carries queryParams (their modals pass none)', () => {
  const withQueryParams = new Set([
    'resources/js/pages/Ledger/CustomerLedgerPage.jsx',
    'resources/js/pages/Ledger/SupplierLedgerPage.jsx',
    'resources/js/pages/Reports/MissingReports.jsx',
  ]);
  const files = [...new Set(WIRED_SOURCES.map(([f]) => f))];
  for (const file of files) {
    if (withQueryParams.has(file)) continue;
    const src = readSrc(file);
    const tags = src.match(/<DraggableDocument[\s\S]*?>/g) || [];
    assert.ok(tags.length > 0, `${file}: no <DraggableDocument> tag`);
    for (const tag of tags) {
      assert.doesNotMatch(tag, /queryParams/, `${file}: draggable must not carry queryParams`);
    }
    // And its ShareDocumentModal passes no queryParams either.
    assert.doesNotMatch(src, /<ShareDocumentModal[\s\S]*?queryParams/, `${file}: modal passes queryParams but the drag does not mirror it`);
  }
});

test('every wired file imports DraggableDocument (no silent no-op)', () => {
  const files = [...new Set(WIRED_SOURCES.map(([f]) => f)), 'resources/js/pages/Reports/MissingReports.jsx'];
  for (const file of files) {
    const src = readSrc(file);
    assert.match(
      src,
      /import DraggableDocument from "[^"]*DraggableDocument\.jsx";/,
      `${file}: missing DraggableDocument import`
    );
  }
});

test('no wired source touches the forbidden drop-side / modal files', () => {
  // This test file only reads sources; the guard is that the drag-source
  // diff must not contain the drop side. Kept as a tripwire: the files
  // below must not import DraggableDocument (they are the drop side).
  for (const file of [
    'resources/js/components/WhatsAppInbox.jsx',
    'resources/js/components/WhatsAppPopup.jsx',
    'resources/js/components/Topbar.jsx',
    'resources/js/components/ShareDocumentModal.jsx',
  ]) {
    assert.doesNotMatch(readSrc(file), /DraggableDocument/, `${file}: drop side must not import the drag source`);
  }
});


// --- (b) Header-only dragging (Malik, 2027-01-02, LOCKED) ------------------
// Only the invoice/document HEADER handle starts a drag. Body, grid
// and rows are never draggable; no call site may widen the surface.

test('DraggableDocument is header-only: sole draggable, keyboard share', () => {
  const src = readSrc('resources/js/components/DraggableDocument.jsx');
  assert.match(src, /data-document-drag-handle="header"/);
  assert.match(src, /tabIndex=\{0\}/);
  assert.match(src, /aria-label=\{`Drag \$\{title\} to WhatsApp/);
  assert.match(src, /notifyDocumentShareRequest\(doc\)/);
  assert.match(src, /event\.key !== "Enter"/);
  // No surface widening machinery may return.
  assert.doesNotMatch(src, /closest\(surfaceSelector\)/);
  assert.doesNotMatch(src, /surface\.draggable/);
  assert.doesNotMatch(src, /data-document-drag-surface/);
  assert.doesNotMatch(src, /addEventListener\("dragstart"/);
  const css = readSrc('resources/css/app.css');
  assert.match(css, /\[data-document-drag-handle="header"\]/);
  assert.doesNotMatch(css, /data-document-drag-surface/);
  const util = readSrc('resources/js/utils/karobarDocumentDrag.js');
  assert.match(util, /export function notifyDocumentShareRequest/);
  assert.match(util, /karobar:document-share-request/);
  const topbar = readSrc('resources/js/components/Topbar.jsx');
  assert.match(topbar, /karobar:document-share-request/);
  assert.match(topbar, /setPendingWhatsAppDocument\(e\.detail\)/);
});

test('no invoice/document source passes a drag surface (sale/distribution/purchase/returns locked)', () => {
  const files = [
    'resources/js/components/DisposalCertificateModal.jsx',
    'resources/js/components/InvoiceDraftsModal.jsx',
    'resources/js/components/PaymentReceiptModal.jsx',
    'resources/js/components/RegularRefillReminderModal.jsx',
    'resources/js/pages/CashDrawer/index.jsx',
    'resources/js/pages/Ledger/CustomerLedgerPage.jsx',
    'resources/js/pages/Ledger/SupplierLedgerPage.jsx',
    'resources/js/pages/Payments/index.jsx',
    'resources/js/pages/PurchaseInvoice/ShowTax.jsx',
    'resources/js/pages/PurchaseInvoice/ShowLegacy.jsx',
    'resources/js/pages/PurchaseInvoice/index.jsx',
    'resources/js/pages/PurchaseReturn/index.jsx',
    'resources/js/pages/Reports/MissingReports.jsx',
    'resources/js/pages/SaleInvoice/BarcodePos.jsx',
    'resources/js/pages/SaleInvoice/Index.jsx',
    'resources/js/pages/SaleInvoice/Show.jsx',
    'resources/js/pages/SaleReturn/Index.jsx',
    'resources/js/pages/stocktake/Review.jsx',
    'resources/js/pages/stocktake/Session.jsx',
    'resources/js/pages/PurchaseOrders.jsx',
  ];
  let total = 0;
  for (const file of files) {
    const src = readSrc(file);
    const tags = src.match(/<DraggableDocument[\s\S]*?>/g) || [];
    total += tags.length;
    assert.doesNotMatch(src, /surfaceSelector=/, `${file}: surface drag must stay locked off`);
    assert.doesNotMatch(src, /surfaceEnabled=/, `${file}: surface drag must stay locked off`);
    assert.doesNotMatch(src, /data-document-surface/, `${file}: no drag surface marker`);
  }
  assert.equal(total, 25);
});

test('invoice rows: click opens, row itself is not a drag source', () => {
  const sale = readSrc('resources/js/pages/SaleInvoice/Index.jsx');
  assert.doesNotMatch(sale, /surfaceSelector="tr"/);
  assert.match(sale, /Header-only drag: a no-movement row click opens/);
  assert.match(sale, /event\.target\.closest\(\s*"button, a\[href\]/);
  const purchase = readSrc('resources/js/pages/PurchaseInvoice/index.jsx');
  assert.doesNotMatch(purchase, /surfaceSelector="tr"/);
  assert.match(purchase, /navigate\(`\/purchase-invoices\/\$\{inv\.id\}`\)/);
  const show = readSrc('resources/js/pages/SaleInvoice/Show.jsx');
  assert.doesNotMatch(show, /surfaceSelector="\.sale-entry"/);
  // Sale + distribution share Show/Index; returns keep header handles.
  for (const f of [
    'resources/js/pages/SaleReturn/Index.jsx',
    'resources/js/pages/PurchaseReturn/index.jsx',
    'resources/js/pages/PurchaseInvoice/ShowTax.jsx',
    'resources/js/pages/PurchaseInvoice/ShowLegacy.jsx',
  ]) {
    assert.match(readSrc(f), /<DraggableDocument/, `${f}: header handle present`);
  }
});

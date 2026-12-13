// Prescription uploader wiring (2026-12-13): FilePond component on retail
// + wholesale create/edit forms and the show page, staged ids in the
// create payload, WhatsApp media drag source with the shared data type.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const uploader = read('resources/js/components/PrescriptionUploader.jsx');
const media = read('resources/js/components/WhatsAppMedia.jsx');
const retail = read('resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx');
const wholesale = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
const show = read('resources/js/pages/SaleInvoice/Show.jsx');

test('uploader is FilePond, image/PDF only, compact, multiple', () => {
  assert.match(uploader, /from "react-filepond"/);
  assert.match(uploader, /allowMultiple/);
  assert.match(uploader, /acceptedFileTypes=\{\["image\/jpeg", "image\/png", "image\/webp", "image\/gif", "application\/pdf"\]\}/);
  assert.match(uploader, /stylePanelLayout="compact"/);
  assert.match(uploader, /maxFileSize="10MB"/);
});

test('staged create flow + direct attach + delete confirm + preview', () => {
  assert.match(uploader, /\/api\/sale-invoices\/prescriptions\/stage/);
  assert.match(uploader, /\/api\/sale-invoices\/\$\{invoiceId\}\/prescriptions/);
  assert.match(uploader, /window\.confirm/);
  assert.match(uploader, /PdfViewerModal/);
  assert.match(uploader, /uploaded_by_name/);
});

test('WhatsApp drag type shared between media source and drop target', () => {
  const type = 'application/x-karobar-whatsapp-media';
  assert.ok(media.includes(type), 'WhatsAppMedia sets the drag type');
  assert.ok(uploader.includes(type), 'uploader accepts the drag type');
  assert.match(media, /draggable: true/);
  assert.match(uploader, /source: "whatsapp"/);
  assert.match(uploader, /\/api\/whatsapp\/media\/\$\{payload\.message_id\}/);
});

test('retail + wholesale forms render uploader and send staged ids', () => {
  for (const [name, src] of [['retail', retail], ['wholesale', wholesale]]) {
    assert.match(src, /<PrescriptionUploader/, name);
    assert.match(src, /payload\.prescription_upload_ids/, name);
    assert.match(src, /prescriptions\/attach/, name);
    assert.match(src, /invoiceId=\{saleId \? Number\(saleId\) : null\}/, name);
  }
});

test('show page renders uploader gated on update permission', () => {
  assert.match(show, /<PrescriptionUploader invoiceId=\{Number\(id\)\} canEdit=\{Boolean\(can\.update\)\}/);
});

test('placement: small inline next to patient (doctor, patient, prescription)', () => {
  for (const [name, src] of [['retail', retail], ['wholesale', wholesale]]) {
    const doctor = src.search(/>\s*Doctor\s*</);
    const patient = src.indexOf('name="patient_name"');
    const rx = src.indexOf('<PrescriptionUploader');
    assert.ok(doctor > -1 && patient > doctor && rx > patient, `${name}: doctor < patient < prescription`);
    assert.match(src, /<PrescriptionUploader[^>]*\binline\b/, `${name} inline variant`);
    assert.equal(src.split('<PrescriptionUploader').length - 1, 1, `${name}: one uploader, no full-width strip`);
  }
  // Show: Prescription column after Patient in both tables, inline, no panel
  assert.equal(show.split('<PrescriptionUploader').length - 1, 2, 'retail + wholesale show tables');
  assert.match(show, /Prescription<\/th>/);
  assert.ok(!show.includes('compact />'), 'old full-width show panel gone');
  assert.match(uploader, /inline = false/);
});

test('unified component: one h-7 field, files inside, popover list, row never grows', () => {
  assert.match(uploader, /relative h-7 w-full min-w-0/);
  assert.match(uploader, /flex h-7 w-full items-center/);
  assert.match(uploader, /data-testid="prescription-field"/);
  assert.match(uploader, /items\.slice\(0, 3\)/);
  assert.match(uploader, /prescriptions`/);
  assert.match(uploader, /data-rx-popover/);
  assert.match(uploader, /createPortal/);
  // no chip list under the field anymore
  assert.ok(!uploader.includes('mt-1 flex flex-wrap'), 'no growing chip list');
});

test('whole page is a drop target with overlay, other drags untouched', () => {
  assert.match(uploader, /prescription-page-drop-overlay/);
  assert.match(uploader, /Drop prescription to upload/);
  assert.match(uploader, /window\.addEventListener\("drop", onDrop\)/);
  assert.match(uploader, /types\.includes\("Files"\) \|\| types\.includes\(WHATSAPP_MEDIA_DRAG_TYPE\)/);
});

test('overlay only while physically dragging, never blocks invoicing', () => {
  assert.match(uploader, /pointer-events-none fixed inset-0/);
  assert.match(uploader, /pageDragTimer\.current = setTimeout\(clear, 250\)/);
  assert.match(uploader, /window\.addEventListener\("dragend", clear\)/);
  assert.match(uploader, /window\.addEventListener\("blur", clear\)/);
  assert.match(uploader, /e\.key === "Escape"\) clear\(\)/);
  assert.ok(!uploader.includes('dragDepth'), 'no stuck depth counter');
});

test('auto-naming: patient name, numbering, fallback, live props', () => {
  assert.match(uploader, /export function prescriptionDisplayName/);
  assert.match(uploader, /patientName = ""/);
  assert.match(uploader, /nameOf\(items\[0\]\)/);
  assert.match(uploader, /download=\{prescriptionDownloadName\(item, displayName\)\}/);
  for (const src of [retail, wholesale]) assert.match(src, /patientName=\{form\.patient_name\}/);
  assert.match(show, /patientName=\{inv\.patient_name\}/);
  // naming logic itself, extracted and evaluated
  const fn = uploader.match(/export function prescriptionDisplayName[\s\S]*?\n\}/)[0].replace('export ', '');
  const name = eval(`(${fn.replace('function prescriptionDisplayName', 'function')})`);
  assert.equal(name('Malik Asim', '', 1), "Malik Asim's prescription");
  assert.equal(name('Malik Asim', '', 2), "Malik Asim's prescription 2");
  assert.equal(name('', 'Ahmed Khan', 1), "Ahmed Khan's prescription");
  assert.equal(name('', '', 1), 'Prescription');
  assert.equal(name('James', '', 1), "James' prescription");
});

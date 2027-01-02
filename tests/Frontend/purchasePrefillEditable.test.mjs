// Malik: PO -> Purchase Invoice and Scan/OCR prefill must let him
// change everything (supplier included) and save. Root causes fixed:
// the PO draft carries no bill number/amount, so Bill Amt "" vs the
// total blocked every save; the OCR review forced the PO supplier;
// changing a prefilled row's product wiped qty/price/batch/expiry.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  prefillBillAmountIsAuto, prefillInvoiceAmount, normalizePrefillDate,
  purchaseSaveBlocker, effectiveInvoiceAmount, withChosenSupplier,
} from '../../resources/js/utils/purchasePrefill.js';

const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const LEGACY = 'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx';
const TAX = 'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx';
const OCR = 'resources/js/components/PurchaseOcrPanel.jsx';

const poDraft = {
  purchase_order_id: 9, receipt_key: 'k', supplier_id: 3,
  supplier: { id: 3, name: 'PO Supplier' }, posted_date: '2027-01-02',
  items: [{ product_id: 1, unit_quantity: 10 }],
  // no invoice_number, no invoice_amount — the receive draft shape
};

test('PO draft bill amount starts at the total and follows it (never blocks save)', () => {
  assert.equal(prefillBillAmountIsAuto(poDraft), true);
  assert.equal(prefillInvoiceAmount(poDraft, 12500), 12500);
  const form = {
    invoice_type: 'credit', supplier_id: 3, invoice_number: 'B-1',
    posted_date: '2027-01-02', invoice_amount: 12500, total_amount: 13000, total_paid: '',
  };
  // Rows edited after prefill: auto amount follows, save is allowed.
  assert.equal(purchaseSaveBlocker(form, { autoBillAmount: true }), null);
  assert.equal(effectiveInvoiceAmount(form, { autoBillAmount: true }), 13000);
  // Even a still-blank amount cannot block: it is the total.
  assert.equal(purchaseSaveBlocker({ ...form, invoice_amount: '' }), null);
  assert.equal(effectiveInvoiceAmount({ ...form, invoice_amount: '' }), 13000);
});

test('printed/scanned or hand-typed bill amount is kept and still checked', () => {
  assert.equal(prefillBillAmountIsAuto({ invoice_amount: 999 }), false);
  assert.equal(prefillInvoiceAmount({ invoice_amount: 999 }, 12500), 999);
  const form = {
    invoice_type: 'credit', supplier_id: 3, invoice_number: 'B-1',
    posted_date: '2027-01-02', invoice_amount: 999, total_amount: 12500, total_paid: '',
  };
  const blocker = purchaseSaveBlocker(form);
  assert.match(blocker.message, /Bill Amt \(999\) must equal the total \(12500\)/);
  assert.equal(blocker.focus, 'invoice_amount');
  assert.equal(effectiveInvoiceAmount(form), 999);
});

test('save checks name the editable field: supplier, bill number, date, paid', () => {
  const base = {
    invoice_type: 'credit', supplier_id: 3, invoice_number: 'B-1',
    posted_date: '2027-01-02', invoice_amount: 100, total_amount: 100, total_paid: '',
  };
  assert.equal(purchaseSaveBlocker(base), null);
  // Supplier is required for debit too (server contract), with a
  // change-it message instead of a server 422.
  let b = purchaseSaveBlocker({ ...base, invoice_type: 'debit', supplier_id: '', total_paid: 100 });
  assert.equal(b.focus, 'supplier');
  assert.match(b.message, /click the Supplier field to search and change it/);
  b = purchaseSaveBlocker({ ...base, invoice_number: '  ' });
  assert.equal(b.focus, 'invoice_number');
  assert.match(b.message, /supplier bill number \(Invoice #\)/);
  b = purchaseSaveBlocker({ ...base, posted_date: '32/13/2027' });
  assert.equal(b.focus, 'posted_date');
  b = purchaseSaveBlocker({ ...base, invoice_type: 'debit', total_paid: 101 });
  assert.match(b.message, /Total Paid cannot exceed Total Amount/);
});

test('scanned printed dates normalise to ISO, ISO untouched', () => {
  assert.equal(normalizePrefillDate('02/01/2027'), '2027-01-02');
  assert.equal(normalizePrefillDate('2-1-2027'), '2027-01-02');
  assert.equal(normalizePrefillDate('2027-01-02'), '2027-01-02');
  assert.equal(normalizePrefillDate(''), '');
});

test('OCR chosen supplier wins and the PO link remains', () => {
  const prefill = {
    purchase_order_id: 9, receipt_key: 'k', supplier_id: 3,
    supplier: { id: 3, name: 'PO Supplier' },
    items: [{ product_id: 1, purchase_order_item_id: 44 }],
  };
  const out = withChosenSupplier(prefill, { id: 7, name: 'Chosen Supplier' });
  assert.equal(out.supplier_id, 7);
  assert.equal(out.supplier.name, 'Chosen Supplier');
  assert.equal(out.purchase_order_id, 9, 'PO link remains');
  assert.equal(out.receipt_key, 'k');
  assert.equal(out.items[0].purchase_order_item_id, 44);
  assert.equal(withChosenSupplier(prefill, { id: 3, name: 'PO Supplier' }), prefill);
});

test('both forms: supplier changeable, PO note, auto bill amount, no locked header fields', () => {
  for (const path of [LEGACY, TAX]) {
    const src = read(path);
    // Supplier button opens the search modal; never disabled/readOnly.
    assert.match(src, /aria-label="Supplier — click to search and change"/, path);
    assert.match(src, /onClick=\{\(\) => setSupplierSearchOpen\(true\)\}/, path);
    assert.match(src, /onSelect=\{handleSupplierSelect\}/, path);
    assert.doesNotMatch(src, /supplier[^>\n]*\bdisabled\b/i, path);
    // Clear note: everything editable, supplier change keeps PO link.
    assert.match(src, /Everything is editable — supplier, date, Invoice #, Bill Amt/, path);
    assert.match(src, /Changing the supplier\s+does not remove the Purchase Order link/, path);
    assert.match(src, /Scanned invoice filled in — everything is editable/, path);
    // Auto bill amount wiring + shared save blocker + focus.
    assert.match(src, /autoBillAmountRef\.current = !invoiceId && prefillBillAmountIsAuto\(initialData\)/, path);
    assert.match(src, /if \(name === "invoice_amount"\) autoBillAmountRef\.current = false/, path);
    assert.match(src, /purchaseSaveBlocker\(form, \{ autoBillAmount: autoBillAmountRef\.current \}\)/, path);
    assert.match(src, /invoice_amount: effectiveInvoiceAmount\(form/, path);
    assert.doesNotMatch(src, /must be equal to total amount/, path);
    // Date/invoice/remarks/payment/discount/tax inputs keep onChange.
    for (const name of ['invoice_number', 'invoice_amount', 'remarks', 'total_paid',
      'discount_percentage', 'discount_amount']) {
      assert.match(src, new RegExp(`name="${name}"`), `${path} ${name}`);
    }
    assert.match(src, /ModernDatePicker size="xs" value=\{form\.posted_date\} onChange=/, path);
    assert.match(src, /PaymentAccountSelector/, path);
    // Product swap on a prefilled row keeps qty/bonus/disc/prices/batch/expiry.
    assert.match(src, /keepPrefillRow/, path);
    assert.match(src, /pack_quantity: keepPrefillRow \?/, path);
    // Row save checks are clear, not server failures.
    assert.match(src, /Enter the batch for expiry/, path);
    assert.match(src, /Enter quantity \(or bonus\) on at least one row/, path);
    // Product search modal function untouched: same component + handlers.
    assert.match(src, /<ProductSearchInput/, path);
    assert.match(src, /onChange=\{\(val\) => api(?:Ref)?\.current\.handleProductSelect\(i, val\)\}/, path);
  }
});

test('OCR review: no forced PO supplier, chosen supplier applied, rows add/remove, WHT editable', () => {
  const src = read(OCR);
  assert.doesNotMatch(src, /supplier_differs && c\.supplier_id/);
  assert.doesNotMatch(src, /setSupplier\(\{ id: c\.supplier_id/);
  assert.match(src, /onChange=\{\(\) => setSelectedPoId\(c\.purchase_order_id\)\}/);
  assert.match(src, /Your chosen supplier will be saved on the invoice — the Purchase Order link remains/);
  assert.match(src, /onApply\(withChosenSupplier\(data\?\.initialData \|\| data\?\.data \|\| data, supplier\)\)/);
  assert.match(src, /prefillSupplierId = receivePoId && selectedPo\?\.supplier_id/);
  // Supplier/product keyboard: Enter picks the first hit.
  assert.match(src, /aria-label="Supplier — search and change"/);
  assert.match(src, /search\.hits\[0\]/);
  // Rows can be removed and added; WHT is an editable review field.
  assert.match(src, /Remove row \$\{idx \+ 1\}/);
  assert.match(src, />\s*Add row\s*</);
  assert.match(src, /cell\("wht"\)/);
  assert.match(src, /"adv", "wht", "net"/);
});

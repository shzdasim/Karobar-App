// FBR Digital Invoicing (DI) API v1.12 — pure payload builder, arithmetic
// validator and gateway-response parser. No DB, no network: routes/fbr.js
// loads the document/items/customer/settings, this module turns them into
// the DI wire shape and judges what the gateway said back. Unit-tested in
// server/tests/fbr-di.test.mjs with a mocked gateway (no live call).
//
// Wire shape (DI v1.12):
//   header: invoiceType ('Sale Invoice' | 'Debit Note'), invoiceDate,
//     sellerNTNCNIC, sellerBusinessName, sellerProvince, sellerAddress,
//     buyerNTNCNIC, buyerBusinessName, buyerProvince, buyerAddress,
//     buyerRegistrationType ('Registered' | 'Unregistered'),
//     invoiceRefNo (Debit Note only), scenarioId (sandbox only), items[]
//   item: hsCode, productDescription, rate, uoM, quantity, totalValues,
//     valueSalesExcludingST, fixedNotifiedValueOrRetailPrice,
//     salesTaxApplicable, salesTaxWithheldAtSource, extraTax, furtherTax,
//     sroScheduleNo, fedPayable, discount, saleType, sroItemSerialNo
//
// Money mapping from Karobar documents:
//   valueSalesExcludingST = line gross (qty x price, before discounts)
//   discount              = item discount + pro-rata share of the header
//                           (bill) discount
//   salesTaxApplicable    = pro-rata share of the header tax_amount
//   totalValues           = valueSalesExcludingST - discount
//                           + salesTaxApplicable + extraTax + furtherTax
//                           + fedPayable
// (salesTaxWithheldAtSource is a withheld portion of the tax, not an
// add-on, so it is not part of the total.) Shares are rounded to 2dp with
// the last line absorbing the residual, so the per-item arithmetic and the
// header discount/tax sums hold exactly. The document total itself is
// integer-rounded by invoiceCalc, so sum(totalValues) may differ from it
// by < 1 — that is the shop's rounding, not an arithmetic error here.
'use strict';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function str(v, fallback = '') {
  if (v === null || v === undefined) return fallback;
  const s = String(v).trim();
  return s === '' ? fallback : s;
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// 'YYYY-MM-DD' from a DATE column value (string, Date, or datetime string).
function dateStr(v) {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

function isCalendarDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  if (!m) return false;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return dt.getUTCFullYear() === Number(m[1])
    && dt.getUTCMonth() + 1 === Number(m[2])
    && dt.getUTCDate() === Number(m[3]);
}

function daysBetween(fromYmd, toYmd) {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
}

// Normalise a stored rate ('18', '18%', 18, '0%') to the DI string form.
// Returns null when the value is present but unparseable.
function formatRate(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const s = String(v).trim();
  const m = /^(\d+(?:\.\d+)?)\s*%?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return `${Number.isInteger(n) ? n : r2(n)}%`;
}

const DEFAULT_SALE_TYPE = 'Goods at standard rate (default)';
const DEFAULT_UOM = 'Numbers, pieces, units';
const DEBIT_NOTE_MAX_DAYS = 180;

// Split `total` across lines pro-rata by `weights`, 2dp, last non-zero
// line absorbs the rounding residual so the parts sum to `total` exactly.
function distribute(total, weights) {
  const t = r2(total);
  const sumW = weights.reduce((a, w) => a + Math.max(0, w), 0);
  if (t === 0 || sumW <= 0) return weights.map(() => 0);
  const parts = weights.map((w) => r2((t * Math.max(0, w)) / sumW));
  const drift = r2(t - parts.reduce((a, p) => a + p, 0));
  if (drift !== 0) {
    let idx = weights.length - 1;
    while (idx > 0 && weights[idx] <= 0) idx -= 1;
    parts[idx] = r2(parts[idx] + drift);
  }
  return parts;
}

// Build the DI payload for one document.
//
// input: {
//   documentType: 'sale_invoice' | 'sale_return',
//   document:     sale_invoices / sale_returns row,
//   items:        item rows joined with product fields (product_name,
//                 hs_code, fbr_sale_type, fbr_rate, fbr_uom),
//   customer:     customers row (may be null for walk-in),
//   settings:     settings row (store_name/address + fbr_* columns),
//   environment:  'sandbox' | 'production',
//   original:     for returns, the original sale_invoices row (or null),
// }
// Returns { payload, errors } — payload is always built best-effort so it
// can be stored in the queue for inspection; errors[] lists every reason
// it must not be posted yet.
function buildDiPayload(input) {
  const {
    documentType, document: doc, items = [], customer = null,
    settings = {}, environment = 'sandbox', original = null,
  } = input || {};
  const errors = [];
  const isReturn = documentType === 'sale_return';

  const sellerProvince = str(settings.fbr_seller_province, 'Punjab');
  const buyerTaxNumber = str(customer && customer.tax_number, '');
  const buyerRegRaw = str(
    (customer && customer.tax_status) || settings.fbr_default_buyer_registration_type,
    buyerTaxNumber ? 'Registered' : 'Unregistered'
  );
  const buyerRegistrationType = /^registered$/i.test(buyerRegRaw)
    ? 'Registered'
    : (/^unregistered$/i.test(buyerRegRaw) ? 'Unregistered' : buyerRegRaw);

  const payload = {
    invoiceType: isReturn ? 'Debit Note' : 'Sale Invoice',
    invoiceDate: dateStr(doc && doc.date),
    sellerNTNCNIC: str(settings.fbr_seller_ntn, ''),
    sellerBusinessName: str(settings.store_name, ''),
    sellerProvince,
    sellerAddress: str(settings.address, ''),
    buyerNTNCNIC: buyerTaxNumber,
    buyerBusinessName: str(customer && customer.name, 'Walk-in Customer'),
    buyerProvince: str(
      (customer && customer.province) || settings.fbr_default_buyer_province,
      sellerProvince
    ),
    buyerAddress: str(customer && customer.address, ''),
    buyerRegistrationType,
  };
  if (isReturn) {
    payload.invoiceRefNo = str(original && original.fbr_invoice_number, '');
  }
  if (environment === 'sandbox') {
    payload.scenarioId = str(settings.fbr_scenario_id, 'SN001');
  }

  // ---- items ----
  const lines = (items || []).map((it) => {
    const qty = isReturn
      ? num(it.unit_return_quantity, num(it.quantity))
      : num(it.quantity, num(it.unit_quantity));
    const price = isReturn
      ? num(it.unit_sale_price, num(it.price))
      : num(it.price, num(it.unit_sale_price));
    const gross = r2(qty * price);
    const subTotal = it.sub_total === null || it.sub_total === undefined
      ? gross : r2(it.sub_total);
    return { it, qty, price, gross, subTotal, itemDiscount: r2(Math.max(0, gross - subTotal)) };
  });

  const headerDiscount = r2(Math.max(0, num(doc && doc.discount_amount)));
  const headerTax = r2(Math.max(0, num(doc && doc.tax_amount)));
  const billDiscountShares = distribute(headerDiscount, lines.map((l) => l.subTotal));
  const taxableBases = lines.map((l, i) => Math.max(0, r2(l.subTotal - billDiscountShares[i])));
  const taxShares = distribute(headerTax, taxableBases);
  const headerTaxPct = num(doc && doc.tax_percentage);

  payload.items = lines.map((l, i) => {
    const discount = r2(l.itemDiscount + billDiscountShares[i]);
    const salesTaxApplicable = taxShares[i];
    // Rate label must agree with the tax actually charged: a per-product
    // rate wins; the shop default (18%) only labels lines when the
    // document really carries tax — a tax-free bill must not claim 18%
    // with salesTaxApplicable 0.
    const rate = formatRate(l.it.fbr_rate)
      || (headerTax > 0
        ? (formatRate(settings.fbr_default_rate)
          || (headerTaxPct > 0 ? formatRate(headerTaxPct) : '0%'))
        : '0%');
    const item = {
      hsCode: str(l.it.hs_code, str(settings.fbr_default_hs_code, '')),
      productDescription: str(l.it.product_name || l.it.name, ''),
      rate,
      uoM: str(l.it.fbr_uom, str(settings.fbr_default_uom, DEFAULT_UOM)),
      quantity: l.qty,
      totalValues: 0, // filled below, after the add-ons are known
      valueSalesExcludingST: l.gross,
      fixedNotifiedValueOrRetailPrice: r2(num(l.it.fbr_fixed_value)),
      salesTaxApplicable,
      salesTaxWithheldAtSource: r2(num(l.it.fbr_tax_withheld)),
      extraTax: r2(num(l.it.fbr_extra_tax)),
      furtherTax: r2(num(l.it.fbr_further_tax)),
      sroScheduleNo: str(l.it.fbr_sro_schedule_no, ''),
      fedPayable: r2(num(l.it.fbr_fed_payable)),
      discount,
      saleType: str(l.it.fbr_sale_type, str(settings.fbr_default_sale_type, DEFAULT_SALE_TYPE)),
      sroItemSerialNo: str(l.it.fbr_sro_item_serial_no, ''),
    };
    item.totalValues = r2(
      item.valueSalesExcludingST - item.discount + item.salesTaxApplicable
      + item.extraTax + item.furtherTax + item.fedPayable
    );
    return item;
  });

  errors.push(...validateDiPayload(payload, { environment }));

  // Debit-note specifics the generic validator cannot know: the original
  // must already carry an FBR number, and FBR only accepts a debit note
  // within 180 days of the original invoice.
  if (isReturn) {
    if (!original) {
      errors.push('Sale return is not linked to an original sale invoice; a Debit Note needs invoiceRefNo.');
    } else if (!str(original.fbr_invoice_number, '')) {
      errors.push('Original sale invoice has no FBR invoice number yet; sync it before this Debit Note.');
    } else {
      const age = daysBetween(dateStr(original.date), payload.invoiceDate);
      if (age !== null && age > DEBIT_NOTE_MAX_DAYS) {
        errors.push(
          `Debit Note is ${age} days after the original invoice; FBR accepts debit notes within ${DEBIT_NOTE_MAX_DAYS} days.`
        );
      }
      if (age !== null && age < 0) {
        errors.push('Debit Note date is before the original invoice date.');
      }
    }
  }

  return { payload, errors: [...new Set(errors)] };
}

// Arithmetic + required-field validation of a DI payload (also usable on
// a payload read back from the queue). Returns an array of error strings.
function validateDiPayload(payload, opts = {}) {
  const errors = [];
  const p = payload || {};
  const environment = opts.environment || 'sandbox';

  if (!['Sale Invoice', 'Debit Note'].includes(p.invoiceType)) {
    errors.push(`invoiceType must be "Sale Invoice" or "Debit Note" (got "${p.invoiceType || ''}").`);
  }
  if (!isCalendarDate(p.invoiceDate)) {
    errors.push('invoiceDate must be a valid YYYY-MM-DD date.');
  }
  if (!str(p.sellerNTNCNIC)) errors.push('sellerNTNCNIC is missing (Settings → FBR Seller NTN/CNIC).');
  if (!str(p.sellerBusinessName)) errors.push('sellerBusinessName is missing (Settings → Store Name).');
  if (!str(p.sellerProvince)) errors.push('sellerProvince is missing.');
  if (!str(p.sellerAddress)) errors.push('sellerAddress is missing (Settings → Address).');
  if (!str(p.buyerBusinessName)) errors.push('buyerBusinessName is missing.');
  if (!str(p.buyerProvince)) errors.push('buyerProvince is missing.');
  if (!['Registered', 'Unregistered'].includes(p.buyerRegistrationType)) {
    errors.push(`buyerRegistrationType must be "Registered" or "Unregistered" (got "${p.buyerRegistrationType || ''}").`);
  }
  if (p.buyerRegistrationType === 'Registered' && !str(p.buyerNTNCNIC)) {
    errors.push('buyerNTNCNIC is required for a Registered buyer (customer tax number).');
  }
  if (p.invoiceType === 'Debit Note' && !str(p.invoiceRefNo)) {
    errors.push('invoiceRefNo is required for a Debit Note (original FBR invoice number).');
  }
  if (p.invoiceType === 'Sale Invoice' && p.invoiceRefNo !== undefined && str(p.invoiceRefNo)) {
    errors.push('invoiceRefNo must only be sent on a Debit Note.');
  }
  if (environment === 'production' && p.scenarioId !== undefined) {
    errors.push('scenarioId must only be sent in the sandbox environment.');
  }
  if (environment === 'sandbox' && !str(p.scenarioId)) {
    errors.push('scenarioId is required in the sandbox environment.');
  }

  if (!Array.isArray(p.items) || p.items.length === 0) {
    errors.push('items must contain at least one line.');
    return errors;
  }
  p.items.forEach((item, i) => {
    const at = `items[${i}]`;
    if (!str(item.hsCode)) errors.push(`${at}.hsCode is missing (product HS code or FBR default HS code).`);
    if (!str(item.productDescription)) errors.push(`${at}.productDescription is missing.`);
    if (!formatRate(item.rate)) errors.push(`${at}.rate is not a valid percentage (got "${item.rate ?? ''}").`);
    if (!str(item.uoM)) errors.push(`${at}.uoM is missing.`);
    if (!str(item.saleType)) errors.push(`${at}.saleType is missing.`);
    if (!(num(item.quantity) > 0)) errors.push(`${at}.quantity must be greater than 0.`);
    for (const f of ['totalValues', 'valueSalesExcludingST', 'salesTaxApplicable', 'discount']) {
      if (!Number.isFinite(Number(item[f]))) errors.push(`${at}.${f} must be a number.`);
      else if (Number(item[f]) < 0) errors.push(`${at}.${f} cannot be negative.`);
    }
    const expected = r2(
      num(item.valueSalesExcludingST) - num(item.discount)
      + num(item.salesTaxApplicable) + num(item.extraTax)
      + num(item.furtherTax) + num(item.fedPayable)
    );
    if (Math.abs(r2(item.totalValues) - expected) > 0.01) {
      errors.push(
        `${at}.totalValues ${r2(item.totalValues)} does not equal valueSalesExcludingST `
        + `- discount + salesTaxApplicable + extraTax + furtherTax + fedPayable (${expected}).`
      );
    }
    if (num(item.discount) > num(item.valueSalesExcludingST) + 0.01) {
      errors.push(`${at}.discount exceeds valueSalesExcludingST.`);
    }
  });
  return errors;
}

// Parse a gateway response. FBR can reject at business level inside an
// HTTP 200 body ({ response: { errorCode, error } } and friends), so a
// 2xx alone is NOT success: success needs 2xx, no error indicators, and
// (for a post, not a validate) an invoiceNumber.
//
// Returns { ok, invoiceNumber, itemNumbers, errorCode, error, status }.
function parseFbrResponse(httpStatus, data, opts = {}) {
  const requireInvoiceNumber = opts.requireInvoiceNumber !== false;
  const d = (data && typeof data === 'object') ? data : {};
  const nested = (d.response && typeof d.response === 'object') ? d.response : {};

  const invoiceNumber = str(
    d.invoiceNumber || d.InvoiceNumber || nested.invoiceNumber || nested.InvoiceNumber, ''
  ) || null;
  const rawItems = Array.isArray(d.items) ? d.items
    : (Array.isArray(d.Items) ? d.Items
      : (Array.isArray(nested.items) ? nested.items : []));
  const itemNumbers = rawItems
    .map((it) => str(it && (it.invoiceNumber || it.InvoiceNumber), ''))
    .filter(Boolean);

  const errorCode = str(
    d.errorCode || nested.errorCode || d.ErrorCode || nested.ErrorCode, ''
  ) || null;
  const rawError = d.error || nested.error || d.Error || nested.Error
    || d.errorMessage || nested.errorMessage || '';
  let error = str(
    (rawError && typeof rawError === 'object')
      ? (rawError.message || rawError.error || JSON.stringify(rawError))
      : rawError,
    ''
  ) || null;
  const statusText = str(d.status || nested.status || d.Status || nested.Status, '');
  const rejectedStatus = /^(invalid|error|rejected|failed|failure)$/i.test(statusText);

  const httpOk = httpStatus >= 200 && httpStatus < 300;
  if (!httpOk && !error) {
    error = str(d.message || nested.message || d.raw, '')
      || `FBR gateway HTTP ${httpStatus || 'connection error'}`;
  }
  if (rejectedStatus && !error) {
    error = str(d.message || nested.message, '') || `FBR rejected the document (status: ${statusText}).`;
  }
  if (errorCode && !error) error = `FBR error ${errorCode}.`;

  let ok = httpOk && !errorCode && !error && !rejectedStatus;
  if (ok && requireInvoiceNumber && !invoiceNumber) {
    ok = false;
    error = 'FBR gateway returned success without an invoiceNumber; treating as rejected.';
  }
  return {
    ok,
    invoiceNumber: ok || invoiceNumber ? invoiceNumber : null,
    itemNumbers,
    errorCode,
    error: ok ? null : (error || 'FBR gateway rejected the document.'),
    status: statusText || null,
  };
}

module.exports = {
  buildDiPayload,
  validateDiPayload,
  parseFbrResponse,
  formatRate,
  distribute,
  DEFAULT_SALE_TYPE,
  DEFAULT_UOM,
  DEBIT_NOTE_MAX_DAYS,
};

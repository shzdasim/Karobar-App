// Purchase-invoice prefill rules for the two ways a form arrives
// already filled: PO -> Purchase Invoice (receive draft) and
// Scan/OCR -> Apply. Malik's rule: everything stays changeable —
// supplier, date, invoice no./amount, products, qty, batch, expiry,
// prices, discount, tax, payment, remarks. A prefill is a starting
// point, never a lock, and changing the supplier never removes the
// Purchase Order link.
//
// The receive draft carries no supplier-bill number or bill amount,
// and a scan may not read them either. The bill amount therefore
// starts as the form total and follows it until the operator types
// a bill amount by hand; a printed/scanned bill amount is kept as
// evidence and the difference check still applies to it. The bill
// number is never invented — saving asks for it, by name, with the
// field focused, instead of failing on the server.

export const isBlankValue = (v) => v === undefined || v === null || String(v).trim() === "";

/** True when the prefill brought no bill amount (PO draft, unread scan total). */
export function prefillBillAmountIsAuto(initialData) {
  return Boolean(initialData) && isBlankValue(initialData.invoice_amount);
}

/** Bill amount to show on load: the prefilled one, or the form total. */
export function prefillInvoiceAmount(initialData, totalAmount) {
  if (!isBlankValue(initialData?.invoice_amount)) return initialData.invoice_amount;
  return totalAmount ?? "";
}

/**
 * Normalise a prefilled date to YYYY-MM-DD. Scans can read the
 * printed Pakistani DD/MM/YYYY (also DD-MM-YYYY / DD.MM.YYYY);
 * anything unrecognised is returned untouched so the save check
 * below can name it and the operator can fix the editable field.
 */
export function normalizePrefillDate(value) {
  if (isBlankValue(value)) return value ?? "";
  const text = String(value).trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = text.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/);
  if (dmy) {
    const [, d, m, y] = dmy;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  return text;
}

export function isValidIsoDate(value) {
  const m = String(value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const [, y, mo, d] = m.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/**
 * Header save checks shared by the tax and legacy forms. Returns
 * { message, focus } for the first problem, or null. `focus` names
 * the editable field to land on: "supplier" | "invoice_number" |
 * "invoice_amount" | "posted_date" | null.
 * `autoBillAmount` = the bill amount is following the total (no
 * printed amount was prefilled and none typed yet), so it can
 * never block the save; the effective amount is the total.
 */
export function purchaseSaveBlocker(form, { autoBillAmount = false } = {}) {
  if (!form?.supplier_id) {
    return {
      message: form?.invoice_type === "credit"
        ? "Please select a supplier for credit purchase — click the Supplier field to search and change it."
        : "Please select a supplier — click the Supplier field to search and change it.",
      focus: "supplier",
    };
  }
  if (isBlankValue(form.invoice_number)) {
    return {
      message: "Enter the supplier bill number (Invoice #) before saving — it is editable above, next to Supplier.",
      focus: "invoice_number",
    };
  }
  if (!isValidIsoDate(form.posted_date)) {
    return {
      message: "Enter a valid invoice date (Date field above) before saving.",
      focus: "posted_date",
    };
  }
  const totalAmount = Number(form.total_amount || 0);
  const totalPaid = Number(form.total_paid || 0);
  if (totalPaid < 0) return { message: "Total Paid cannot be negative", focus: null };
  if (form.invoice_type !== "credit" && totalPaid > totalAmount) {
    return { message: "Total Paid cannot exceed Total Amount", focus: null };
  }
  const invoiceAmount = autoBillAmount || isBlankValue(form.invoice_amount)
    ? totalAmount
    : Number(form.invoice_amount || 0);
  if (Math.abs(invoiceAmount - totalAmount) > 5) {
    return {
      message: `Bill Amt (${invoiceAmount}) must equal the total (${totalAmount}), difference is more than 5. `
        + "Edit Bill Amt above if the supplier bill shows a different amount, or fix the rows/discount/tax below.",
      focus: "invoice_amount",
    };
  }
  return null;
}

/** Bill amount to send on save: a following/blank amount is the total. */
export function effectiveInvoiceAmount(form, { autoBillAmount = false } = {}) {
  if (autoBillAmount || isBlankValue(form?.invoice_amount)) {
    return Number(form?.total_amount || 0);
  }
  return form.invoice_amount;
}

/**
 * OCR review: the operator's chosen supplier wins, even when the
 * invoice is received against a Purchase Order belonging to another
 * supplier. The PO link (purchase_order_id + receipt_key + row
 * links) is kept exactly as prefilled; only the supplier changes.
 */
export function withChosenSupplier(initialData, supplier) {
  if (!initialData || !supplier?.id) return initialData;
  if (String(initialData.supplier_id ?? "") === String(supplier.id)) return initialData;
  return { ...initialData, supplier_id: supplier.id, supplier };
}

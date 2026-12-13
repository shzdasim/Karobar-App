// Server-side Rx validation (gap #3, 2026-12-14, Malik approved).
//
// Before this, the ONLY enforcement was in the retail/wholesale React
// forms: narcotic-flagged items required doctor + patient names. Barcode
// POS, direct API calls, held-draft conversion and invoice edits all
// bypassed it, and Schedule-H (prescription) products were never checked
// anywhere. This module is the single server rule every sale path runs:
//
//   Pharmacy shops only (settings.shop_type = 'pharmacy', mirroring the
//   frontend isPharmacy gate).
//   Rx product      = narcotic = 'yes' OR drug_schedule IN
//                     ('schedule_h', 'narcotic').
//   Controlled      = narcotic = 'yes' OR drug_schedule = 'narcotic'.
//   Any Rx item     -> doctor_name AND patient_name required.
//   Controlled item -> prescription evidence required too: a
//                     prescription_no, staged prescription uploads owned
//                     by the caller (create page), or prescriptions
//                     already attached to the invoice (edit/meta).
//
// Missing pieces 422 with the product names and missing fields, unless a
// manager override is supplied: rx_override + rx_override_reason (>= 3
// chars) authorised by an Admin / 'sale-invoice.rx-override' user — via
// their own login, supervisor_password (existing override pattern), or a
// manager operator PIN (rx_override_pin). The caller audits a used
// override as a critical actor event in the sale transaction; there is
// no silent bypass.
const bcrypt = require('bcryptjs');
const { fail, resolveAuthorizingUser, loadUserAccess, isAdminUser, canUser } = require('./invoiceCalc');

const RX_PERMISSION = 'sale-invoice.rx-override';

function canOverrideRx(user) {
  if (!user) return false;
  return isAdminUser(user) || canUser(user, RX_PERMISSION);
}

function classifyProduct(product) {
  const narcotic = String(product?.narcotic || '').toLowerCase() === 'yes';
  const schedule = String(product?.drug_schedule || '').toLowerCase();
  const controlled = narcotic || schedule === 'narcotic';
  const rx = controlled || schedule === 'schedule_h';
  return { rx, controlled, schedule: schedule || null };
}

const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';
const blank = (v) => v === undefined || v === null || String(v).trim() === '';

// Manager PIN: an operator_pins row (module sale_invoice / all) owned by a
// user who is Admin or holds the rx-override permission. Employee-owned
// PINs resolve through their linked user account.
async function resolvePinAuthorizer(conn, pin) {
  const value = String(pin || '').trim();
  if (!/^\d{4}$/.test(value)) return null;
  let rows;
  try {
    [rows] = await conn.query(
      `SELECT owner_type, owner_id, pin_hash FROM operator_pins
        WHERE module IN ('sale_invoice', 'all')`);
  } catch { return null; } // table absent on unmigrated DB: no PIN path
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await bcrypt.compare(value, row.pin_hash))) continue;
    let userId = null;
    if (row.owner_type === 'user') userId = Number(row.owner_id);
    else if (row.owner_type === 'employee') {
      const [emp] = await conn.query('SELECT user_id FROM employees WHERE id = ? LIMIT 1', [row.owner_id]);
      userId = emp[0]?.user_id ? Number(emp[0].user_id) : null;
    }
    if (!userId) continue;
    const [urows] = await conn.query(
      'SELECT id, name, email, status FROM users WHERE id = ? LIMIT 1', [userId]);
    const u = urows[0];
    if (!u || (u.status || 'active') !== 'active') continue;
    const full = await loadUserAccess(u.id, u);
    if (canOverrideRx(full)) return full;
  }
  return null;
}

async function hasPrescriptionEvidence(conn, data, user, existingInvoiceId) {
  if (!blank(data.prescription_no)) return true;
  const stagedIds = Array.isArray(data.prescription_upload_ids)
    ? [...new Set(data.prescription_upload_ids.map(Number).filter(Boolean))] : [];
  try {
    if (stagedIds.length) {
      const [rows] = await conn.query(
        `SELECT id FROM sale_invoice_prescriptions
          WHERE id IN (${stagedIds.map(() => '?').join(',')})
            AND sale_invoice_id IS NULL AND staged_by = ? LIMIT 1`,
        [...stagedIds, user.id]);
      if (rows.length) return true;
    }
    if (existingInvoiceId) {
      const [rows] = await conn.query(
        'SELECT id FROM sale_invoice_prescriptions WHERE sale_invoice_id = ? LIMIT 1',
        [existingInvoiceId]);
      if (rows.length) return true;
    }
  } catch { /* prescriptions table absent: no file evidence */ }
  return false;
}

// Validate one sale payload. `items` are the raw/calculated lines (only
// product_id is read; product flags always come from the DB, never the
// client). Returns null when the rule does not apply / passes cleanly,
// or { override: true, authorizingUser, reason, products, missing }
// when a manager override was used (caller MUST audit it in-tx).
// Throws fail(422/403) otherwise.
async function validateRxRequirements(conn, { data, user, existingInvoiceId = null, via = 'sale' }) {
  const [setRows] = await conn.query('SELECT shop_type, rx_enforcement_mode FROM settings WHERE id = 1 LIMIT 1')
    .catch(() => [[]]);
  const shopType = String(setRows[0]?.shop_type || 'pharmacy').toLowerCase();
  if (shopType !== 'pharmacy') return null;
  // Malik 2026-12-14: enforcement is the shop's choice, never forced.
  // Default 'off' = old behaviour (no server block); 'warn' allows the
  // sale and returns a warning; 'enforce' blocks 422 as below.
  const mode = ['off', 'warn', 'enforce'].includes(String(setRows[0]?.rx_enforcement_mode || 'off').toLowerCase())
    ? String(setRows[0]?.rx_enforcement_mode || 'off').toLowerCase() : 'off';
  if (mode === 'off') return null;

  const items = Array.isArray(data.items) ? data.items : [];
  const productIds = [...new Set(items.map((i) => Number(i?.product_id)).filter(Boolean))];
  if (!productIds.length) return null;
  const [prodRows] = await conn.query(
    `SELECT id, name, narcotic, drug_schedule FROM products
      WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds);
  const rxProducts = prodRows
    .map((p) => ({ id: Number(p.id), name: p.name, ...classifyProduct(p) }))
    .filter((p) => p.rx);
  if (!rxProducts.length) return null;

  const missing = [];
  const errors = {};
  const names = rxProducts.map((p) => p.name).join(', ');
  if (blank(data.doctor_name)) {
    missing.push('doctor_name');
    errors.doctor_name = [`Doctor name is required for prescription products: ${names}.`];
  }
  if (blank(data.patient_name)) {
    missing.push('patient_name');
    errors.patient_name = [`Patient name is required for prescription products: ${names}.`];
  }
  const controlled = rxProducts.filter((p) => p.controlled);
  if (controlled.length
    && !(await hasPrescriptionEvidence(conn, data, user, existingInvoiceId))) {
    missing.push('prescription');
    errors.prescription = [
      `A prescription (upload or prescription number) is required for controlled products: ${controlled.map((p) => p.name).join(', ')}.`,
    ];
  }
  if (!missing.length) return null;

  const missingLabels = {
    doctor_name: 'doctor name', patient_name: 'patient name', prescription: 'prescription',
  };
  const message = `Prescription details required for ${names}: `
    + `missing ${missing.map((m) => missingLabels[m]).join(', ')}.`;
  const body = {
    message,
    requires_rx: true,
    requires_rx_override: true,
    rx_products: rxProducts,
    missing_fields: missing,
    errors,
  };

  if (mode === 'warn') {
    return { warning: true, mode, message, products: rxProducts, missing, via };
  }
  if (!truthy(data.rx_override)) fail(422, body);

  const reason = String(data.rx_override_reason || '').trim();
  if (reason.length < 3) {
    fail(422, {
      ...body,
      message: `${message} A manager override reason is required.`,
      errors: { ...errors, rx_override_reason: ['An override reason (at least 3 characters) is required.'] },
    });
  }
  let authorizingUser = await resolvePinAuthorizer(conn, data.rx_override_pin || data.operator_pin);
  if (!authorizingUser) {
    authorizingUser = await resolveAuthorizingUser(user, data, RX_PERMISSION);
  }
  if (!canOverrideRx(authorizingUser)) {
    fail(403, {
      message: 'You do not have permission to override prescription requirements. '
        + 'A manager PIN or supervisor password is required.',
      requires_rx: true,
      requires_rx_override: true,
      rx_products: rxProducts,
      missing_fields: missing,
      errors: { rx_override: ['User does not have permission to authorize prescription overrides.'] },
    });
  }
  return {
    override: true,
    authorizingUser: { id: authorizingUser.id, name: authorizingUser.name || null },
    reason,
    products: rxProducts,
    missing,
    via,
  };
}

module.exports = { validateRxRequirements, classifyProduct, canOverrideRx, RX_PERMISSION, RX_MODES: ['off', 'warn', 'enforce'] };

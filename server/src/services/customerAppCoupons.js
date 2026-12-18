// City Pharmacy customer app — coupons / vouchers (Phase 3-5 core,
// Malik 2026-12-18).
//
// Desk-built codes (Settings → Customer App → Coupons). Codes are
// NEVER published to the app — publishing a code would let anyone
// use it. The published profile/manifest carries only
// `coupons: { enabled: true|false }` (at least one active in-date
// coupon exists) so the app knows to show the voucher field; there
// is deliberately no client-side preview amount. The order payload
// carries `coupon_code`; the server validates and applies it at
// import and the granted discount comes back in the order status
// doc (customerAppStatus.js) — the app shows the confirmed amount,
// never a guessed one.
//
// Money rules (stacking order, documented for desk + app):
//   1. Deals first (customerAppDeals.js): free lines + bundle %.
//   2. Coupon second, on the payable goods total AFTER deals.
//      percent: payable * value%, capped at max_discount when set;
//      flat: Rs. value. Either way capped at the payable total —
//      goods can reach Rs. 0, never below. Delivery fee is never
//      discounted by a coupon.
//   3. Coupon min_order is judged on the after-deals payable total
//      (before the coupon itself).
//   4. Shop min_order is judged after deals, before coupon (a coupon
//      must not push a qualifying order under the shop minimum);
//      the free-delivery threshold is judged on the final payable
//      after deal + coupon (what the customer actually pays).
//
// Usage limits: counted from imported customer orders carrying the
// coupon, excluding rejected/cancelled (a refused order does not
// burn a voucher). used_count on the coupon row is the desk display
// counter, incremented inside the import transaction. The limit
// check runs just before insert; the watcher imports sequentially,
// so the only race is a simultaneous desk import — accepted and
// documented, the counter can overshoot by that one order at most
// in practice.
//
// An invalid code REJECTS the order import (422 coupon_invalid) with
// a customer-readable reason, so the customer retries without it
// instead of being silently charged more than expected on COD.
// Unknown/inactive codes get one generic message (no oracle for
// guessing codes); a real code that is expired / below its minimum
// / out of uses says so plainly — the holder already knows it.
'use strict';

const { parseDealDate, formatDbDatetime } = require('./customerAppDeals');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const COUPON_TYPES = ['percent', 'flat'];
const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;

function normalizeCode(raw) {
  const code = String(raw ?? '').trim().toUpperCase().replace(/\s+/g, '');
  return code || null;
}

function couponInWindow(coupon, now = new Date()) {
  const start = parseDealDate(coupon?.starts_at);
  const end = parseDealDate(coupon?.ends_at, { endOfDay: true });
  if (start && now < start) return false;
  if (end && now > end) return false;
  return true;
}

function optionalPositiveInt(raw, field, errors, label) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000000) {
    errors[field] = [`${label} must be a whole number of at least 1, or blank for no limit.`];
    return null;
  }
  return n;
}

// Pure shape validation for the desk CRUD. Code UNIQUENESS is the
// caller's DB check (409), like the blocklist.
function normalizeCouponInput(body) {
  const b = body && typeof body === 'object' ? body : {};
  const errors = {};
  const code = normalizeCode(b.code);
  if (!code || !CODE_RE.test(code)) {
    errors.code = ['Coupon code must be 3-32 characters: letters, numbers, dash or underscore (e.g. EID10).'];
  }
  const title = String(b.title || '').trim().slice(0, 255) || null;
  const type = String(b.type || 'percent').trim().toLowerCase();
  if (!COUPON_TYPES.includes(type)) {
    errors.type = ['Choose percent off or flat Rs. off.'];
  }
  const value = Number(b.value);
  if (!Number.isFinite(value) || value <= 0) {
    errors.value = [type === 'flat'
      ? 'Enter the Rs. amount off (more than 0).'
      : 'Enter the percent off (more than 0).'];
  } else if (type === 'percent' && value > 90) {
    errors.value = ['Percent off must be between 1 and 90.'];
  } else if (type === 'flat' && value > 100000) {
    errors.value = ['Flat amount off looks too large — check the amount.'];
  }
  let minOrder = 0;
  if (b.min_order !== undefined && b.min_order !== null && b.min_order !== '') {
    minOrder = Number(b.min_order);
    if (!Number.isFinite(minOrder) || minOrder < 0) {
      errors.min_order = ['Minimum order must be Rs. 0 or more.'];
      minOrder = 0;
    }
  }
  let maxDiscount = null;
  if (b.max_discount !== undefined && b.max_discount !== null
    && b.max_discount !== '') {
    maxDiscount = Number(b.max_discount);
    if (!Number.isFinite(maxDiscount) || maxDiscount <= 0) {
      errors.max_discount = ['Maximum discount cap must be more than Rs. 0, or blank for no cap.'];
      maxDiscount = null;
    }
  }
  const starts = parseDealDate(b.starts_at);
  const ends = parseDealDate(b.ends_at, { endOfDay: true });
  if (starts === undefined) errors.starts_at = ['Start date is not a valid date.'];
  if (ends === undefined) errors.ends_at = ['End date is not a valid date.'];
  if (starts && ends && ends < starts) {
    errors.ends_at = ['End date must be after the start date.'];
  }
  const usageLimitTotal = optionalPositiveInt(
    b.usage_limit_total, 'usage_limit_total', errors, 'Total usage limit');
  const usageLimitPerPhone = optionalPositiveInt(
    b.usage_limit_per_phone, 'usage_limit_per_phone', errors,
    'Per-phone usage limit');
  const active = b.active === undefined
    ? true
    : !(b.active === false || b.active === 0 || b.active === '0');
  return {
    errors,
    value: {
      code,
      title,
      type,
      value: Number.isFinite(value) ? r2(value) : null,
      min_order: r2(minOrder),
      // A cap only means something for percent coupons; a flat coupon
      // is its own cap. Stored null for flat so the desk never shows
      // a cap that does nothing.
      max_discount: type === 'percent' && maxDiscount !== null
        ? r2(maxDiscount) : null,
      active,
      starts_at: starts ? formatDbDatetime(starts) : null,
      ends_at: ends ? formatDbDatetime(ends) : null,
      usage_limit_total: usageLimitTotal,
      usage_limit_per_phone: usageLimitPerPhone,
    },
  };
}

function couponFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    code: row.code,
    title: row.title ?? null,
    type: row.type === 'flat' ? 'flat' : 'percent',
    value: r2(Number(row.value) || 0),
    min_order: r2(Number(row.min_order) || 0),
    max_discount: row.max_discount === null || row.max_discount === undefined
      ? null : r2(Number(row.max_discount)),
    active: !(row.active === 0 || row.active === false || row.active === '0'),
    starts_at: row.starts_at ?? null,
    ends_at: row.ends_at ?? null,
    usage_limit_total: row.usage_limit_total === null
      || row.usage_limit_total === undefined
      ? null : Number(row.usage_limit_total),
    usage_limit_per_phone: row.usage_limit_per_phone === null
      || row.usage_limit_per_phone === undefined
      ? null : Number(row.usage_limit_per_phone),
    used_count: Number(row.used_count) || 0,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

function serializeCoupon(row) {
  return couponFromRow(row);
}

// Pure discount math: coupon on the after-deals payable total.
function couponDiscountFor(coupon, payableAfterDeals) {
  const payable = Math.max(0, r2(payableAfterDeals));
  if (!coupon || payable <= 0) return 0;
  let discount = coupon.type === 'flat'
    ? r2(Number(coupon.value) || 0)
    : r2(payable * Math.min(Number(coupon.value) || 0, 90) / 100);
  if (coupon.type === 'percent'
    && coupon.max_discount !== null && coupon.max_discount !== undefined) {
    discount = Math.min(discount, r2(Number(coupon.max_discount)));
  }
  return Math.min(Math.max(0, discount), payable);
}

class CouponError extends Error {
  constructor(message) {
    super(message);
    this.status = 422;
    this.code = 'coupon_invalid';
    this.errors = { coupon_code: [message] };
  }
}

// Validate + price a coupon_code at order import. Returns
// { coupon, discount } or throws CouponError (customer-readable).
// A missing coupons table (migration not yet run) reads as "code not
// valid" rather than breaking ordering for everyone else — but a
// customer who typed a code still gets an honest rejection.
async function evaluateCoupon(db, rawCode, {
  payableAfterDeals, phone, now = new Date(),
} = {}) {
  const code = normalizeCode(rawCode);
  if (!code) return null;
  let rows;
  try {
    [rows] = await db.query(
      'SELECT * FROM customer_app_coupons WHERE code = ? LIMIT 1', [code]);
  } catch (e) {
    console.error('[customer-app] coupons table unavailable:', e.message);
    throw new CouponError(
      'That voucher code is not valid. Remove it and try again, or call the pharmacy.');
  }
  const coupon = rows.length ? couponFromRow(rows[0]) : null;
  if (!coupon || !coupon.active) {
    throw new CouponError(
      'That voucher code is not valid. Check the code, or remove it and try again.');
  }
  if (!couponInWindow(coupon, now)) {
    const start = parseDealDate(coupon.starts_at);
    throw new CouponError(start && now < start
      ? 'That voucher is not active yet.'
      : 'That voucher has expired.');
  }
  const payable = Math.max(0, r2(payableAfterDeals));
  if (payable < coupon.min_order) {
    throw new CouponError(
      `That voucher needs a minimum order of Rs. ${coupon.min_order.toFixed(0)} `
      + `(your items total Rs. ${payable.toFixed(2)} after deals).`);
  }
  if (coupon.usage_limit_total !== null
    || coupon.usage_limit_per_phone !== null) {
    const [[counts]] = await db.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN customer_phone = ? THEN 1 ELSE 0 END) AS mine
         FROM order_requests
        WHERE channel = 'customer_app' AND coupon_id = ?
          AND status NOT IN ('rejected', 'cancelled')`,
      [phone || '', coupon.id]);
    if (coupon.usage_limit_total !== null
      && Number(counts.total) >= coupon.usage_limit_total) {
      throw new CouponError('That voucher has been fully used.');
    }
    if (coupon.usage_limit_per_phone !== null
      && Number(counts.mine) >= coupon.usage_limit_per_phone) {
      throw new CouponError(
        'You have already used that voucher the maximum number of times.');
    }
  }
  return { coupon, discount: couponDiscountFor(coupon, payable) };
}

// Published existence only — never codes, values or limits.
async function couponsEnabled(db, now = new Date()) {
  try {
    const [rows] = await db.query(
      'SELECT starts_at, ends_at FROM customer_app_coupons WHERE active = 1');
    return rows.some((r) => couponInWindow(r, now));
  } catch (e) {
    console.error('[customer-app] coupons table unavailable, publishing coupons disabled:',
      e.message);
    return false;
  }
}

module.exports = {
  COUPON_TYPES,
  normalizeCode,
  couponInWindow,
  normalizeCouponInput,
  couponFromRow,
  serializeCoupon,
  couponDiscountFor,
  CouponError,
  evaluateCoupon,
  couponsEnabled,
};

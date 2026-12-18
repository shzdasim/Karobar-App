// City Pharmacy customer app — deals engine + storage helpers
// (DVAGO Phase 2/3, Malik 2026-12-18).
//
// Malik's deal shapes, built on the desktop (Settings → Customer App →
// Deals) and shown in the customer app:
//   buy_x_get_y    "Buy 2 get 1 free" — buy/get may be the same or
//                  different products; kind unit|pack each. Free qty =
//                  floor(buyQty / buy.qty) * get.qty, counted only on
//                  paid lines of the buy product in the buy kind.
//   bundle_percent "Buy these 3, extra 10% off" — when every listed
//                  product is present (>= 1 paid sell line each), the
//                  percent comes off those products' paid lines.
//
// Money rules (decided here, documented for the desk + app):
//   - The server is the only authority: import reprices from current
//     retail prices and evaluates deals itself; any client total /
//     client-claimed deal is ignored.
//   - Multiple deals can apply to one order. Bundle discounts are
//     computed on paid lines only (free lines never discount), applied
//     in deal-id order, and the total deal discount is capped at the
//     paid subtotal — an order can reach Rs. 0 of goods, never below.
//   - Free-delivery threshold and minimum order are judged on the
//     AFTER-discount goods total (what the customer actually pays for
//     goods). Honest both ways: a discount cannot be used to unlock
//     free delivery the paid amount did not earn.
//   - A free narcotic line is still a narcotic dispensing: the order
//     imports HELD for a prescription exactly like a paid narcotic
//     line (prescriptionHoldFor sees the free line's product class).
//
// Published contract (profile + manifest `deals`, Android reads this):
//   { id, title, type, starts_at, ends_at,
//     buy:    { product_id, name, qty, kind, image_url,
//               requires_prescription } | null,
//     get:    { product_id, name, qty, kind, image_url,
//               requires_prescription } | null,
//     bundle: { product_ids, percent,
//               products: [{ product_id, name, image_url }] } | null }
// starts_at/ends_at are ISO strings or null (open-ended). Only active,
// in-date deals whose products still exist are published; the banned-
// field scan still runs over the whole snapshot (no quantity/cost/
// wholesale keys — deal `qty` is an offer term, not stock).
'use strict';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const DEAL_TYPES = ['buy_x_get_y', 'bundle_percent'];
const MAX_DEAL_QTY = 50;
const MAX_BUNDLE_PRODUCTS = 10;

// ---- dates ---------------------------------------------------------------
// Stored naive local 'YYYY-MM-DD HH:mm:ss' (same convention as every
// other DATETIME in this schema). A date-only start means start of
// that shop day; a date-only end means END of that shop day, so
// "ends 25 Dec" still runs on the 25th.

function parseDealDate(value, { endOfDay = false } = {}) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateOnly) {
    const d = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1,
      Number(dateOnly[3]), endOfDay ? 23 : 0, endOfDay ? 59 : 0,
      endOfDay ? 59 : 0);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  const d = new Date(s.replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function formatDbDatetime(d) {
  if (!d) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function dealInWindow(deal, now = new Date()) {
  const start = parseDealDate(deal?.starts_at);
  const end = parseDealDate(deal?.ends_at, { endOfDay: true });
  if (start && now < start) return false;
  if (end && now > end) return false;
  return true;
}

// ---- input validation / normalization ------------------------------------
// Pure shape validation for the desk CRUD. Product EXISTENCE is the
// caller's DB check (dealProductIds lists what to verify).

function normalizeSide(raw, field, errors) {
  const side = raw && typeof raw === 'object' ? raw : {};
  const productId = Number(side.product_id);
  if (!Number.isInteger(productId) || productId <= 0) {
    errors[`${field}.product_id`] = ['Choose a product.'];
  }
  const qty = Number(side.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_DEAL_QTY) {
    errors[`${field}.qty`] = [`Quantity must be a whole number from 1 to ${MAX_DEAL_QTY}.`];
  }
  const kind = String(side.kind || 'unit').trim().toLowerCase();
  if (!['unit', 'pack'].includes(kind)) {
    errors[`${field}.kind`] = ['Choose unit or pack.'];
  }
  return { product_id: productId || null, qty: qty || null, kind };
}

function normalizeDealInput(body) {
  const b = body && typeof body === 'object' ? body : {};
  const errors = {};
  const title = String(b.title || '').trim().slice(0, 255);
  if (!title) errors.title = ['Give the deal a title customers will see.'];
  const type = String(b.type || '').trim().toLowerCase();
  if (!DEAL_TYPES.includes(type)) {
    errors.type = ['Choose a deal type: buy_x_get_y or bundle_percent.'];
  }
  let buy = null; let get = null; let bundle = null;
  if (type === 'buy_x_get_y') {
    buy = normalizeSide(b.buy, 'buy', errors);
    get = normalizeSide(b.get, 'get', errors);
  } else if (type === 'bundle_percent') {
    const rawIds = Array.isArray(b.bundle?.product_ids)
      ? b.bundle.product_ids : [];
    const ids = [...new Set(rawIds.map(Number)
      .filter((n) => Number.isInteger(n) && n > 0))];
    if (ids.length < 2) {
      errors['bundle.product_ids'] = ['Pick at least 2 products for a bundle deal.'];
    }
    if (ids.length > MAX_BUNDLE_PRODUCTS) {
      errors['bundle.product_ids'] = [`A bundle can list at most ${MAX_BUNDLE_PRODUCTS} products.`];
    }
    const percent = Number(b.bundle?.percent);
    if (!Number.isFinite(percent) || percent < 1 || percent > 90) {
      errors['bundle.percent'] = ['Discount percent must be between 1 and 90.'];
    }
    bundle = { product_ids: ids, percent: r2(percent) || null };
  }
  const starts = parseDealDate(b.starts_at);
  const ends = parseDealDate(b.ends_at, { endOfDay: true });
  if (starts === undefined) errors.starts_at = ['Start date is not a valid date.'];
  if (ends === undefined) errors.ends_at = ['End date is not a valid date.'];
  if (starts && ends && ends < starts) {
    errors.ends_at = ['End date must be after the start date.'];
  }
  const active = b.active === undefined
    ? true
    : !(b.active === false || b.active === 0 || b.active === '0');
  return {
    errors,
    value: {
      title,
      type,
      config: { buy, get, bundle },
      active,
      starts_at: starts ? formatDbDatetime(starts) : null,
      ends_at: ends ? formatDbDatetime(ends) : null,
    },
  };
}

function dealProductIds(config) {
  const ids = [];
  if (config?.buy?.product_id) ids.push(Number(config.buy.product_id));
  if (config?.get?.product_id) ids.push(Number(config.get.product_id));
  for (const id of config?.bundle?.product_ids || []) ids.push(Number(id));
  return [...new Set(ids.filter(Boolean))];
}

// ---- row <-> deal ----------------------------------------------------------

function parseConfig(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

// Normalized deal object used by the engine, publisher and desk
// serializer. `products` is a Map id -> product row (name/image/
// narcotic/drug_schedule) when available.
function dealFromRow(row, products = new Map()) {
  const config = parseConfig(row.config_json ?? row.config);
  const side = (s) => (s ? {
    product_id: Number(s.product_id) || null,
    name: products.get(Number(s.product_id))?.name ?? s.name ?? null,
    qty: Number(s.qty) || null,
    kind: s.kind === 'pack' ? 'pack' : 'unit',
  } : null);
  return {
    id: Number(row.id),
    title: row.title ?? null,
    type: row.type,
    active: !(row.active === 0 || row.active === false || row.active === '0'),
    starts_at: row.starts_at ?? null,
    ends_at: row.ends_at ?? null,
    buy: side(config.buy),
    get: side(config.get),
    bundle: config.bundle ? {
      product_ids: (config.bundle.product_ids || []).map(Number).filter(Boolean),
      percent: Number(config.bundle.percent) || null,
    } : null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

function imageUrlOf(product) {
  const raw = String(product?.image ?? '').trim();
  return /^https?:\/\//i.test(raw) ? raw : null;
}

// Desk serializer (Settings deals builder). Includes product names and
// a narcotic warning flag so staff see that a free narcotic still
// needs a prescription before they save the deal.
function serializeDeal(deal, products = new Map(), isNarcoticFn = null) {
  const side = (s) => (s ? {
    ...s,
    image_url: imageUrlOf(products.get(s.product_id)),
    requires_prescription: isNarcoticFn
      ? Boolean(products.get(s.product_id)
        && isNarcoticFn(products.get(s.product_id)))
      : false,
  } : null);
  return {
    id: deal.id,
    title: deal.title,
    type: deal.type,
    active: deal.active,
    starts_at: deal.starts_at,
    ends_at: deal.ends_at,
    buy: side(deal.buy),
    get: side(deal.get),
    bundle: deal.bundle ? {
      product_ids: deal.bundle.product_ids,
      percent: deal.bundle.percent,
      products: deal.bundle.product_ids.map((id) => ({
        product_id: id,
        name: products.get(id)?.name ?? null,
        image_url: imageUrlOf(products.get(id)),
      })),
    } : null,
    created_at: deal.created_at,
    updated_at: deal.updated_at,
  };
}

// Published (customer-safe) deal. Same whitelist discipline as the
// catalogue rows: names, offer terms and an http(s) image only.
function publishDeal(deal, products = new Map(), isNarcoticFn = null) {
  const out = serializeDeal(deal, products, isNarcoticFn);
  const iso = (v, endOfDay) => {
    const d = parseDealDate(v, { endOfDay });
    return d ? d.toISOString() : null;
  };
  return {
    id: out.id,
    title: out.title,
    type: out.type,
    starts_at: iso(out.starts_at, false),
    ends_at: iso(out.ends_at, true),
    buy: out.buy,
    get: out.get,
    bundle: out.bundle,
  };
}

// A deal is publishable/evaluable only when every product it names
// still exists (a deleted product must not strand a broken offer in
// the app or at import).
function dealProductsExist(deal, products) {
  const ids = dealProductIds(deal);
  return ids.length > 0 && ids.every((id) => products.has(id));
}

async function loadProductsForDeals(db, deals) {
  const ids = [...new Set(deals.flatMap((d) => dealProductIds(d)))];
  if (!ids.length) return new Map();
  const [rows] = await db.query(
    `SELECT id, name, image, narcotic, drug_schedule, pack_size,
            unit_sale_price, pack_sale_price
       FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  return new Map(rows.map((r) => [Number(r.id), r]));
}

// All deals (desk list) or only active in-date ones (publisher /
// import). A missing table (migration not yet run on this PC) reads
// as "no deals" for publish/import so ordering never breaks on it;
// the desk CRUD routes query the table directly and fail loudly.
async function loadDeals(db, { activeOnly = false, now = new Date() } = {}) {
  let rows;
  try {
    [rows] = await db.query(
      'SELECT * FROM customer_app_deals ORDER BY id ASC');
  } catch (e) {
    if (activeOnly) {
      console.error('[customer-app] deals table unavailable, treating as no deals:', e.message);
      return { deals: [], products: new Map() };
    }
    throw e;
  }
  let deals = rows.map((r) => dealFromRow(r));
  if (activeOnly) {
    deals = deals.filter((d) => d.active && dealInWindow(d, now));
  }
  const products = await loadProductsForDeals(db, deals);
  deals = deals.map((d) => dealFromRow(
    { ...d, config: { buy: d.buy, get: d.get, bundle: d.bundle } }, products));
  if (activeOnly) {
    deals = deals.filter((d) => dealProductsExist(d, products));
  }
  return { deals, products };
}

// ---- engine ----------------------------------------------------------------
// Pure: pricedLines are the PAID lines only, server-priced:
//   [{ product_id, sell_kind: 'unit'|'pack', qty, price, line_total? }]
// deals are normalized deal objects (dealFromRow shape). Returns free
// lines to insert at price 0, the total bundle discount, and what
// applied (for the order record + desk/app display).
function evaluateDeals(pricedLines, deals, now = new Date()) {
  const lines = (pricedLines || []).map((l) => ({
    product_id: Number(l.product_id),
    sell_kind: l.sell_kind === 'pack' ? 'pack' : 'unit',
    qty: Number(l.qty) || 0,
    price: Number(l.price) || 0,
    line_total: l.line_total === undefined || l.line_total === null
      ? r2((Number(l.qty) || 0) * (Number(l.price) || 0))
      : r2(Number(l.line_total)),
  })).filter((l) => l.product_id > 0 && l.qty > 0);
  const subtotal = r2(lines.reduce((s, l) => s + l.line_total, 0));

  const freeLines = [];
  const applied = [];
  let discountTotal = 0;

  const ordered = [...(deals || [])]
    .filter((d) => d && d.active !== false && dealInWindow(d, now))
    .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));

  for (const deal of ordered) {
    if (deal.type === 'buy_x_get_y' && deal.buy && deal.get) {
      const buyQty = lines
        .filter((l) => l.product_id === Number(deal.buy.product_id)
          && l.sell_kind === (deal.buy.kind === 'pack' ? 'pack' : 'unit'))
        .reduce((s, l) => s + l.qty, 0);
      const per = Math.max(1, Math.trunc(Number(deal.buy.qty) || 1));
      const freeQty = Math.floor(buyQty / per)
        * Math.max(1, Math.trunc(Number(deal.get.qty) || 1));
      if (freeQty > 0) {
        freeLines.push({
          product_id: Number(deal.get.product_id),
          sell_kind: deal.get.kind === 'pack' ? 'pack' : 'unit',
          qty: freeQty,
          deal_id: Number(deal.id) || null,
          title: deal.title ?? null,
        });
        applied.push({
          deal_id: Number(deal.id) || null,
          title: deal.title ?? null,
          type: deal.type,
          discount_amount: 0,
          free_qty: freeQty,
        });
      }
    } else if (deal.type === 'bundle_percent' && deal.bundle) {
      const ids = (deal.bundle.product_ids || []).map(Number).filter(Boolean);
      const percent = Number(deal.bundle.percent) || 0;
      if (ids.length < 2 || percent <= 0) continue;
      const present = ids.every((id) => lines.some(
        (l) => l.product_id === id && l.qty >= 1));
      if (!present) continue;
      const base = r2(lines
        .filter((l) => ids.includes(l.product_id))
        .reduce((s, l) => s + l.line_total, 0));
      // Cap at what is left of the subtotal after earlier deals.
      const granted = Math.min(
        r2(base * Math.min(percent, 90) / 100),
        Math.max(0, r2(subtotal - discountTotal)));
      if (granted > 0) {
        discountTotal = r2(discountTotal + granted);
        applied.push({
          deal_id: Number(deal.id) || null,
          title: deal.title ?? null,
          type: deal.type,
          discount_amount: granted,
          free_qty: 0,
        });
      }
    }
  }

  return {
    free_lines: freeLines,
    discount_total: Math.min(discountTotal, subtotal),
    applied,
  };
}

module.exports = {
  DEAL_TYPES,
  MAX_DEAL_QTY,
  MAX_BUNDLE_PRODUCTS,
  parseDealDate,
  formatDbDatetime,
  dealInWindow,
  normalizeDealInput,
  dealProductIds,
  dealFromRow,
  serializeDeal,
  publishDeal,
  dealProductsExist,
  loadDeals,
  loadProductsForDeals,
  evaluateDeals,
};

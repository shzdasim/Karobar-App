// City Pharmacy customer catalogue publisher (Phase 1 Slice B, 2026-12-15).
//
// Builds the customer-safe catalogue snapshot (architecture §2.2/§3.1-3.3)
// on the shop PC and hands it to a relay adapter. Three enforcement layers
// for the locked rule "stock quantity is never shown and never sent":
//   1. customerCatalogueRow() is a NEW whitelist serializer. The booker
//      catalogueRow() (routes/booker.js) sends available_units/packs and
//      wholesale prices and must NEVER be reused for customers.
//   2. scanSnapshot() recursively checks every key in the built snapshot
//      against the banned-field list; publish FAILS if it hits.
//   3. The snapshot is built here, on the PC, so banned data never
//      reaches the relay at all.
//
// Classification mapping (Malik policy, 2026-12-16 — supersedes the
// Phase 1 §3.7 exclusion rules; canonical drug_schedule values are
// otc / schedule_g / schedule_h / narcotic, but the column is free text
// so arbitrary values can exist):
//   narcotic   — narcotic flag truthy (yes/1/true) OR drug_schedule
//     'narcotic'. LISTED like everything else, and the ONLY class with
//     requires_prescription=true.
//   controlled — drug_schedule in (controlled, schedule_x, schedule_b,
//     schedule_d) and not narcotic. LISTED, requires_prescription=false,
//     orderable with no prescription gate and no pickup-only rule.
//   rx — drug_schedule schedule_h or schedule_g, OR any other unknown
//     non-empty non-'otc' value. LISTED, requires_prescription=false,
//     orderable with no prescription gate and no pickup-only rule.
//   otc — drug_schedule 'otc', empty or NULL (and narcotic not truthy).
// There is NO controlled/Rx/category exclusion and no setting can create
// one: the legacy rx_listed / strict_rx_pickup_only /
// excluded_category_ids columns are ignored even if a stale DB row or a
// caller still passes them. (hide_no_price / include_not_available /
// safety_buffer remain ordinary display settings.)
//
// Availability (architecture §3.3, same stock rule as the booker):
//   sellable = max(0, products.quantity - expired-batch qty)
//   available iff sellable > settings.safety_buffer. Two states only —
//   no "low stock", no counts, ever.
//
// Products schema notes: there is NO genuine MRP column distinct from
// sale price. Malik ruled 2026-12-18 that MRP in the customer app IS
// our sale price, with pack and unit sale prices both listed — so the
// row carries mrp_pack_price / mrp_unit_price copied from the sale
// prices (null when unset, never invented, never a fake strike-through
// above what we charge) plus pack_units so the app can label packs.
// The image column is products.image; Image Finder
// stores a relative storage path (products/<file>) there, which a
// customer phone cannot reach, so image_url passes through ONLY absolute
// http(s) URLs and is null otherwise (client shows a text placeholder).
// Hosting product images on the relay is a Phase 2 item.
'use strict';

const crypto = require('crypto');
const { pool } = require('../db');
const { recordHistory } = require('./documentHistory');
const customerAppSettings = require('./customerAppSettings');
const customerAppDeals = require('./customerAppDeals');
const customerAppCoupons = require('./customerAppCoupons');

const CHUNK_SIZE = 200;
// Firestore doc limit is 1 MiB; stay well under it (booker mailbox cap
// precedent is 900 KB).
const MAX_CHUNK_BYTES = 900 * 1024;

// ---- Classification ------------------------------------------------------

function normalizeSchedule(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function isNarcoticFlag(value) {
  return ['yes', '1', 'true'].includes(String(value ?? '').trim().toLowerCase());
}

const CONTROLLED_SCHEDULES = new Set([
  'controlled', 'schedule_x', 'schedule_b', 'schedule_d',
]);

// The single prescription gate in the customer channel: narcotics only.
function isNarcotic(product) {
  return isNarcoticFlag(product?.narcotic)
    || normalizeSchedule(product?.drug_schedule) === 'narcotic';
}

function classifyProduct(product) {
  if (isNarcotic(product)) return 'narcotic';
  const schedule = normalizeSchedule(product?.drug_schedule);
  if (CONTROLLED_SCHEDULES.has(schedule)) return 'controlled';
  if (schedule === '' || schedule === 'otc') return 'otc';
  // schedule_h, schedule_g and every unknown value: Rx (listed, no gate).
  return 'rx';
}

function requiresPrescription(product) {
  return isNarcotic(product);
}

// ---- Whitelist serializer --------------------------------------------------

function money(value) {
  const n = Number(value);
  return value === null || value === undefined || !Number.isFinite(n)
    ? null : Math.round(n * 100) / 100;
}

function positiveMoney(value) {
  const n = money(value);
  return n !== null && n > 0 ? n : null;
}

function imageUrl(product) {
  const raw = String(product?.image ?? '').trim();
  return /^https?:\/\//i.test(raw) ? raw : null;
}

// Sellable units by the booker stock rule. Internal only — the number
// itself never leaves this module; only the availability outcome does.
function sellableUnits(product) {
  const onHand = Number(product?.quantity) || 0;
  const expired = Number(product?.expired_qty) || 0;
  return Math.max(0, onHand - expired);
}

// Whitelist row (architecture §3.2 — complete allowed list). `product` is
// a products row joined with category_name / brand_name / expired_qty.
// Scope filtering (no-price / not-available display settings only —
// never class or category) happens in buildSnapshot; this only
// serializes.
function customerCatalogueRow(product, settings) {
  const packSize = Math.max(1, Math.trunc(Number(product.pack_size) || 1));
  const unitPrice = positiveMoney(product.unit_sale_price);
  const packPrice = positiveMoney(product.pack_sale_price);
  const sellOptions = [];
  if (unitPrice !== null) {
    sellOptions.push({ kind: 'unit', label: '1 unit', price: unitPrice });
  }
  if (packPrice !== null && packSize > 1) {
    sellOptions.push({
      kind: 'pack', label: `Full pack (${packSize} units)`, price: packPrice,
    });
  }
  const buffer = Math.max(0, Math.trunc(Number(settings?.safety_buffer) || 0));
  return {
    id: Number(product.id),
    name: product.name ?? null,
    formulation: product.formulation || null,
    pack_label: packSize > 1 ? `Pack of ${packSize}` : null,
    brand: product.brand_name || null,
    category: product.category_name || null,
    image_url: imageUrl(product),
    price: unitPrice ?? packPrice,
    price_unit_label: unitPrice !== null ? 'per unit' : 'per pack',
    // MRP = our sale price (Malik 2026-12-18), pack and unit both
    // listed; null when that sale price is not set. pack_units is the
    // pack size as a count of units for labelling ("Pack of 10") — it
    // is a product attribute, never stock (banned scan: 'packunits'
    // contains no banned substring).
    mrp_pack_price: packPrice,
    mrp_unit_price: unitPrice,
    pack_units: packSize,
    availability: sellableUnits(product) > buffer
      ? 'available' : 'not_available',
    requires_prescription: requiresPrescription(product),
    sell_options: sellOptions,
  };
}

// ---- Banned-field scanner --------------------------------------------------
// Keys are normalized (lowercase, separators stripped) so case/underscore
// variants (wholeSalePackPrice, whole_sale_pack_price, WHOLESALE-PRICE)
// all match. Substring rules catch prefixed/suffixed variants
// (batch_number, expiry_date, avg_cost, supplier_id, ...).
const BANNED_SUBSTRINGS = [
  'quantity', 'availableunits', 'availablepacks', 'onhand', 'reserved',
  'lowstock', 'purchaseprice', 'avgprice', 'cost', 'margin',
  'wholesale', 'scheme', 'bonus', 'batch', 'expiry', 'rack', 'shelf',
  'supplier', 'drugschedule', 'narcotic', 'barcode',
];

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isBannedKey(key) {
  const k = normalizeKey(key);
  return BANNED_SUBSTRINGS.some((b) => k.includes(b));
}

// Recursive scan of every object key. Returns [{ path, key }] hits;
// an empty array means the snapshot is clean.
function scanSnapshot(value, path = '$', hits = []) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => scanSnapshot(v, `${path}[${i}]`, hits));
  } else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (isBannedKey(key)) hits.push({ path: `${path}.${key}`, key });
      scanSnapshot(v, `${path}.${key}`, hits);
    }
  }
  return hits;
}

// ---- Snapshot build --------------------------------------------------------

function openNow(settings, now) {
  const toMin = (t) => {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(t || ''));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const open = toMin(settings.shop_open_time);
  const close = toMin(settings.shop_close_time);
  if (open === null || close === null) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  // Overnight hours (close <= open, e.g. 08:00-02:00) wrap midnight.
  return close > open
    ? cur >= open && cur < close
    : cur >= open || cur < close;
}

function shopProfile(settings, { version, publishedAt, now, logoPath, merchandising, deals, couponsEnabled }) {
  const eff = settings.effective || {};
  return {
    v: 1,
    name: eff.name ?? null,
    tagline: eff.tagline ?? null,
    logo_url: /^https?:\/\//i.test(String(logoPath || '')) ? logoPath : null,
    phone: eff.phone ?? null,
    whatsapp_phone: eff.whatsapp_phone ?? null,
    address: eff.address ?? null,
    // effective.license_number is already null when the display toggle
    // (show_license_number) is off — Slice A owns that rule.
    license_number: eff.license_number ?? null,
    hours: {
      open_time: settings.shop_open_time,
      close_time: settings.shop_close_time,
    },
    open_now: openNow(settings, now),
    ordering_enabled: Boolean(settings.ordering_enabled),
    pickup_enabled: Boolean(settings.pickup_enabled),
    delivery_enabled: Boolean(settings.delivery_enabled),
    delivery_fee: money(settings.delivery_fee),
    free_delivery_above: money(settings.free_delivery_above),
    min_order: money(settings.min_order),
    delivery_areas_note: settings.delivery_areas_note ?? null,
    payment_methods: ['cod', 'pay_at_pickup'],
    // Home-screen merchandising (Phase 1 DVAGO redesign): banners /
    // promise_text / category_order, already whitelist-sanitized by
    // customerAppSettings.normalizeMerchandising. Display-only —
    // percent_off advertises an offer, it never changes a price.
    // Older apps ignore the unknown key.
    merchandising,
    // Active in-date deals (2026-12-18), whitelist-sanitized by
    // customerAppDeals.publishDeal. Display + cart preview only: the
    // server re-evaluates deals at order import and is the authority.
    deals,
    // Coupons (Phase 3): existence ONLY. Codes/values/limits never
    // publish — anyone could use a published code. The app shows a
    // voucher field; the server validates coupon_code at import and
    // the granted discount returns in the order status doc.
    coupons: { enabled: Boolean(couponsEnabled) },
    // Phase 4: shop's own Google review link ('' -> null, no review
    // prompt) + pharmacist hours text. Both ride merchandising too.
    google_review_url: merchandising.google_review_url || null,
    pharmacist_hours: merchandising.pharmacist_hours || null,
    catalogue_version: version,
    published_at: publishedAt,
  };
}

function chunkProducts(rows, version, publishedAt) {
  const chunks = [];
  const pushChunk = (slice) => {
    const chunk = {
      v: 1,
      catalogue_version: version,
      published_at: publishedAt,
      chunk_index: chunks.length,
      products: slice,
    };
    const bytes = Buffer.byteLength(JSON.stringify(chunk), 'utf8');
    if (bytes > MAX_CHUNK_BYTES && slice.length > 1) {
      const mid = Math.ceil(slice.length / 2);
      pushChunk(slice.slice(0, mid));
      pushChunk(slice.slice(mid));
      return;
    }
    if (bytes > MAX_CHUNK_BYTES) {
      throw new Error(
        `Catalogue chunk exceeds ${MAX_CHUNK_BYTES} bytes (${bytes}) `
        + 'for a single product; refusing to publish.');
    }
    chunks.push(chunk);
  };
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    pushChunk(rows.slice(i, i + CHUNK_SIZE));
  }
  // Re-index after any adaptive splits.
  chunks.forEach((c, i) => { c.chunk_index = i; });
  return chunks;
}

// db: pool-like { query(sql, params) -> [rows] } (the app pool by
// default; tests pass the same pool against a scratch DB).
// settings: customerAppSettings.getSettings() shape (with `effective`).
async function buildSnapshot(db, settings, { now = new Date() } = {}) {
  const publishedAt = now.toISOString();
  const version = `cat-${now.getTime()}`;

  // Same expired-batch stock rule as the booker catalogue query
  // (routes/booker.js): expired_qty = SUM(batches.quantity) where
  // expiry_date < today; unbatched stock stays sellable. CURDATE() is
  // translated to date('now') by the SQLite shim.
  const [products] = await db.query(
    `SELECT p.id, p.name, p.image, p.formulation, p.pack_size, p.quantity,
            p.unit_sale_price, p.pack_sale_price, p.narcotic, p.drug_schedule,
            p.category_id, c.name AS category_name, br.name AS brand_name,
            (SELECT COALESCE(SUM(b.quantity), 0) FROM batches b
              WHERE b.product_id = p.id AND b.expiry_date < CURDATE())
              AS expired_qty
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN brands br ON br.id = p.brand_id
      ORDER BY p.id ASC`);

  let logoPath = null;
  try {
    const [rows] = await db.query(
      'SELECT logo_path FROM settings WHERE id = 1 LIMIT 1');
    logoPath = rows[0]?.logo_path || null;
  } catch { /* logo is display-only; publish without it */ }

  // Malik policy 2026-12-16: ALL medicines list — no controlled, Rx or
  // category exclusion. Legacy rx_listed / excluded_category_ids values
  // in `settings` are deliberately not read here.
  const rows = [];
  for (const product of products) {
    const row = customerCatalogueRow(product, settings);
    if (settings.hide_no_price && row.price === null) continue;
    if (!settings.include_not_available
      && row.availability === 'not_available') continue;
    rows.push(row);
  }

  // Re-sanitize here even though settings were validated on save: a
  // hand-edited DB row or stale caller must not push markup, over-long
  // text or unknown (e.g. stock) keys into the snapshot. The banned-
  // field scan in publishCatalogue is the second net.
  const normalizedMerchandising = customerAppSettings
    .normalizeMerchandising(settings.merchandising);
  // Only ACTIVE banners are published: a banner the shop switched off
  // must never reach a phone, whatever the client does with the flag.
  // (Settings still stores inactive banners for later re-use; the
  // published `active` field is therefore always true.)
  const merchandising = {
    ...normalizedMerchandising,
    banners: normalizedMerchandising.banners.filter((b) => b.active),
  };
  // Manifest categories honour the shop's tile order first (matched
  // case-insensitively, only categories that really have products),
  // then the rest A-Z. Empty order = the old plain A-Z list.
  const orderRank = new Map(
    merchandising.category_order.map((name, i) => [name.toLowerCase(), i]));
  const categories = [...new Set(rows.map((r) => r.category).filter(Boolean))]
    .sort((a, b) => {
      const ra = orderRank.get(a.toLowerCase());
      const rb = orderRank.get(b.toLowerCase());
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.localeCompare(b);
    });
  const brands = [...new Set(rows.map((r) => r.brand).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  const chunks = chunkProducts(rows, version, publishedAt);
  // Deals: only active, in-date, products-still-exist offers publish.
  const { deals: activeDeals, products: dealProducts } = await customerAppDeals
    .loadDeals(db, { activeOnly: true, now });
  const deals = activeDeals.map((d) => customerAppDeals
    .publishDeal(d, dealProducts, isNarcotic));
  const couponsEnabled = await customerAppCoupons.couponsEnabled(db, now);
  const profile = shopProfile(settings, {
    version, publishedAt, now, logoPath, merchandising, deals, couponsEnabled,
  });
  const manifest = {
    v: 1,
    version,
    published_at: publishedAt,
    product_count: rows.length,
    chunk_count: chunks.length,
    categories,
    brands,
    // Same merchandising document as the profile, so the app can read
    // it from whichever doc it loads first. Older apps ignore it.
    merchandising,
    // Same deals array as the profile (app reads either doc first).
    deals,
    coupons: { enabled: couponsEnabled },
  };
  // Image audit (not published): how many listed products carry a
  // phone-reachable http(s) image vs a placeholder. Surfaced in the
  // publish response/history so missing images are visible work, not
  // a silent blank in the app.
  const imageAudit = {
    with_image: rows.filter((r) => r.image_url).length,
    without_image: rows.filter((r) => !r.image_url).length,
  };
  return { profile, manifest, chunks, categories, brands, deals, image_audit: imageAudit };
}

// ---- Publish content hashes (Perf Batch 4 lane C) ---------------------------
// A republish used to rewrite every chunk and then download the whole
// catalogue back from Firestore just to find stale chunk ids. Now the
// publisher hashes the snapshot CONTENT, remembers the hashes of the
// last successful publish (customer_app_settings.
// last_published_state_json), and hands the relay a plan: write only
// chunks whose hash changed, delete stale chunk ids by remembered
// count (chunk-<new> .. chunk-<previous-1>), never read the chunk
// collection back.
//
// Volatile stamps are EXCLUDED from every hash — version /
// published_at / catalogue_version change on every publish by
// construction, so hashing them would make "unchanged" unreachable.
// Everything a customer can see IS hashed: chunk products, and the
// manifest + profile minus stamps — which includes deals, coupons
// enabled, merchandising, categories/brands, counts, delivery fee,
// ordering/open-now flags. A deal or banner change therefore changes
// the manifest hash and republishes (manifest write, 0 chunk writes
// if products did not move); a price change changes exactly its
// chunk's hash.
//
// A no-change publish still writes the ONE manifest doc (fresh
// version/published_at) and only then advances the local
// last_published_at. That is deliberate, not a missed optimisation:
// the watcher's stale-catalogue auto-republish (1h before the
// stale_pause_hours ordering pause) keys freshness off
// last_published_at and marks Firebase healthy when publish returns.
// A zero-I/O "publish" would advance freshness and health without
// proving the relay is reachable — a dead Firebase would look fresh
// for another ~11h while ordering stayed open on a stale catalogue.
// One manifest write proves contact; unchanged chunks cost nothing.
// Chunk docs keep the version/published_at stamps of the publish
// that last changed them (mixed stamps across chunks are expected;
// the app reads version from the manifest and products from chunks,
// and validates neither stamp).
//
// State is keyed to the relay identity (relay.stateKey: file dir, or
// 'firebase'). A relay switch, missing/corrupt state, or an explicit
// force publish ignores the hashes and writes every chunk; the
// previous chunk count then comes from the publish log, and if even
// that is unknown the relay falls back to an ids-only sweep
// (Firestore select() with no fields — ids, no document bodies).

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

function contentHash(value) {
  return crypto.createHash('sha256')
    .update(canonicalStringify(value), 'utf8').digest('hex');
}

function hashChunk(chunk) {
  return contentHash({
    v: chunk.v, chunk_index: chunk.chunk_index, products: chunk.products,
  });
}

function hashManifest(manifest, profile) {
  const { version, published_at, ...manifestContent } = manifest;
  const { catalogue_version, published_at: profilePublishedAt, ...profileContent } = profile;
  return contentHash({ manifest: manifestContent, profile: profileContent });
}

function computePublishHashes({ manifest, chunks, profile }) {
  return {
    manifestHash: hashManifest(manifest, profile),
    chunkHashes: chunks.map(hashChunk),
  };
}

function relayStateKey(relay) {
  return String(relay?.stateKey || relay?.kind || 'unknown');
}

// Previous publish state for THIS relay, or null. previousChunkCount
// is returned separately: even with no usable hashes (first publish
// after upgrade, corrupt state) the publish log remembers how many
// chunks the last successful publish left on the relay, so stale ids
// can still be deleted by count. It is null only when nothing is
// known (never published here, or the relay identity changed — the
// log then describes a different relay), which tells the relay to
// do its one-time ids-only sweep.
async function loadPublishState(db, relay) {
  let state = null;
  try {
    const [rows] = await db.query(
      'SELECT last_published_state_json FROM customer_app_settings WHERE id = 1 LIMIT 1');
    const raw = rows[0]?.last_published_state_json;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.v === 1
        && typeof parsed.manifest_hash === 'string'
        && Array.isArray(parsed.chunk_hashes)
        && parsed.chunk_hashes.every((h) => typeof h === 'string')) {
        state = parsed;
      }
    }
  } catch { /* column/state unreadable: full write, never a failed publish */ }
  if (state && state.relay_key !== relayStateKey(relay)) {
    return { state: null, previousChunkCount: null };
  }
  if (state) {
    return {
      state,
      previousChunkCount: Number.isInteger(state.chunk_count)
        ? state.chunk_count : state.chunk_hashes.length,
    };
  }
  try {
    const [logs] = await db.query(
      `SELECT chunk_count FROM customer_app_publish_log
        WHERE result = 'success' ORDER BY id DESC LIMIT 1`);
    if (logs.length && Number.isInteger(Number(logs[0].chunk_count))) {
      return { state: null, previousChunkCount: Number(logs[0].chunk_count) };
    }
  } catch { /* log unreadable: ids-only sweep */ }
  return { state: null, previousChunkCount: null };
}

function buildPublishPlan({ manifestHash, chunkHashes }, { state, previousChunkCount }, { force = false } = {}) {
  const usable = !force && state ? state : null;
  const unchanged = Boolean(usable)
    && usable.manifest_hash === manifestHash
    && usable.chunk_hashes.length === chunkHashes.length
    && usable.chunk_hashes.every((h, i) => h === chunkHashes[i]);
  return {
    unchanged,
    manifest_hash: manifestHash,
    chunk_hashes: chunkHashes,
    previous_chunk_hashes: usable ? usable.chunk_hashes : null,
    // A forced publish still deletes stale ids by remembered count.
    previous_chunk_count: previousChunkCount,
  };
}

// ---- Publish ---------------------------------------------------------------

function formatDbDatetime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} `
    + `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

async function logPublish(db, { version, publishedAt, productCount, chunkCount, result, error }) {
  await db.query(
    `INSERT INTO customer_app_publish_log
       (version, published_at, product_count, chunk_count, result, error)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [version, formatDbDatetime(publishedAt), productCount, chunkCount,
      result, error || null]);
}

// Publishing while ordering_enabled is OFF is allowed and intended: the
// profile carries ordering_enabled=false so the app shows the catalogue
// with ordering paused (kill-switch, architecture §3.9). The manual
// publish ENDPOINT is permission-gated (customer_app.settings); this
// service trusts its caller.
async function publishCatalogue(db, relay, {
  settings = null, userId = null, terminalId = null, now = new Date(),
  force = false,
} = {}) {
  const effectiveSettings = settings || await customerAppSettings.getSettings();
  const snapshot = await buildSnapshot(db, effectiveSettings, { now });
  const { manifest, chunks, profile, image_audit: imageAudit } = snapshot;

  const hits = scanSnapshot(snapshot);
  if (hits.length) {
    const message = 'Banned field(s) in customer catalogue snapshot: '
      + hits.map((h) => `${h.path} (${h.key})`).join(', ');
    await logPublish(db, {
      version: manifest.version, publishedAt: now,
      productCount: manifest.product_count, chunkCount: manifest.chunk_count,
      result: 'failed', error: message,
    });
    const err = new Error(message);
    err.code = 'CUSTOMER_APP_BANNED_FIELD';
    err.hits = hits;
    throw err;
  }

  // Hash-skip plan (see the hash section above). The banned-field
  // scan above runs on the FULL snapshot every publish, changed or
  // not — skipping chunk writes never skips the scan.
  const hashes = computePublishHashes(snapshot);
  const previous = await loadPublishState(db, relay);
  const plan = buildPublishPlan(hashes, previous, { force });

  let relayResult;
  try {
    relayResult = await relay.writeSnapshot(manifest, chunks, profile, plan);
  } catch (e) {
    await logPublish(db, {
      version: manifest.version, publishedAt: now,
      productCount: manifest.product_count, chunkCount: manifest.chunk_count,
      result: 'failed', error: String(e.message || e).slice(0, 1000),
    });
    throw e;
  }
  // Relays that predate the plan argument write everything and
  // report no stats; say so honestly instead of inventing counts.
  const publishStats = {
    unchanged: plan.unchanged,
    forced: Boolean(force),
    chunks_written: relayResult?.chunks_written ?? chunks.length,
    chunks_skipped: relayResult?.chunks_skipped ?? 0,
    stale_chunks_deleted: relayResult?.stale_chunks_deleted ?? null,
    manifest_written: relayResult?.manifest_written ?? true,
  };

  // Freshness advances only after the relay accepted the manifest
  // (unchanged publishes included — that write is the proof of
  // contact the stale-pause logic relies on).
  await db.query(
    `UPDATE customer_app_settings
        SET last_published_at = ?, last_published_version = ?,
            last_published_count = ?
      WHERE id = 1`,
    [formatDbDatetime(now), manifest.version, manifest.product_count]);
  // Remember hashes for the next publish. Best-effort by design: if
  // this write fails (e.g. state column not migrated yet) the
  // catalogue is still published and fresh, and the next publish
  // simply writes every chunk again — safe degradation, logged.
  try {
    await db.query(
      `UPDATE customer_app_settings
          SET last_published_state_json = ?
        WHERE id = 1`,
      [JSON.stringify({
        v: 1,
        relay_key: relayStateKey(relay),
        manifest_hash: hashes.manifestHash,
        chunk_hashes: hashes.chunkHashes,
        chunk_count: chunks.length,
        version: manifest.version,
        published_at: manifest.published_at,
      })]);
  } catch (e) {
    console.error('[customer-app] publish state not saved '
      + `(next publish rewrites all chunks): ${e.message}`);
  }
  await logPublish(db, {
    version: manifest.version, publishedAt: now,
    productCount: manifest.product_count, chunkCount: manifest.chunk_count,
    result: 'success', error: null,
  });
  await recordHistory({
    userId,
    terminalId,
    entityType: 'customer_app_publish',
    entityId: 1,
    action: 'published',
    reason: `Customer catalogue published (${manifest.product_count} products, `
      + `${manifest.chunk_count} chunks, relay: ${relay.kind || 'unknown'}`
      + `${plan.unchanged ? ', unchanged — manifest refreshed only' : ''})`,
    before: null,
    after: {
      version: manifest.version,
      published_at: manifest.published_at,
      product_count: manifest.product_count,
      chunk_count: manifest.chunk_count,
      deal_count: (manifest.deals || []).length,
      products_with_image: imageAudit?.with_image ?? null,
      products_without_image: imageAudit?.without_image ?? null,
      unchanged: publishStats.unchanged,
      chunks_written: publishStats.chunks_written,
      chunks_skipped: publishStats.chunks_skipped,
      stale_chunks_deleted: publishStats.stale_chunks_deleted,
    },
  });
  return { manifest, profile, image_audit: imageAudit, publish: publishStats };
}

async function getPublishStatus(db = pool) {
  const [logs] = await db.query(
    `SELECT id, version, published_at, product_count, chunk_count, result, error
       FROM customer_app_publish_log ORDER BY id DESC LIMIT 1`);
  const settings = await customerAppSettings.getSettings();
  return {
    last_publish: logs[0] || null,
    last_published_at: settings.last_published_at,
    last_published_version: settings.last_published_version,
    last_published_count: settings.last_published_count,
    ordering_enabled: settings.ordering_enabled,
  };
}

module.exports = {
  CHUNK_SIZE,
  MAX_CHUNK_BYTES,
  classifyProduct,
  isNarcotic,
  requiresPrescription,
  customerCatalogueRow,
  scanSnapshot,
  isBannedKey,
  buildSnapshot,
  publishCatalogue,
  getPublishStatus,
  computePublishHashes,
  buildPublishPlan,
};

// AI image finder (2026-12-14): finds CANDIDATE images for products/brands
// that have no image, scores them, and waits. NEVER auto-applies: a scan
// only inserts `pending` candidates; the entity's image column changes
// exclusively in approveCandidate(), which a human triggers per candidate
// (low-confidence candidates additionally need an explicit confirm flag).
// Every approval writes an append-only provenance row (source URL, score,
// approver) so a wrong pack photo can always be traced and replaced.
//
// Search provider is configurable in settings (image_finder_* columns):
//   none        -> not configured; scan returns a clear setup error
//   generic_http-> GET a JSON endpoint ({query} placeholder or ?q=),
//                  optional API key sent as Bearer + X-Api-Key
//   bing        -> Bing Image Search v7 (API key required)
//   duckduckgo  -> DuckDuckGo image search (no key; best-effort, may break)
// Tests inject a mock provider/downloader via setSearchProviderForTests /
// setDownloaderForTests — no network, no key needed there.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../db');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

const PROVIDERS = ['none', 'generic_http', 'bing', 'duckduckgo'];
const ENTITY_TYPES = ['product', 'brand'];
const LOW_CONFIDENCE_BELOW = 50;
const HIGH_CONFIDENCE_FROM = 75;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MIN_IMAGE_BYTES = 256;
const SEARCH_TIMEOUT_MS = 15000;
const DOWNLOAD_TIMEOUT_MS = 20000;

const SETTINGS_COLUMNS = [
  ['image_finder_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['image_finder_provider', "VARCHAR(32) NOT NULL DEFAULT 'none'"],
  ['image_finder_api_key', 'TEXT NULL'],
  ['image_finder_endpoint', 'VARCHAR(1024) NULL'],
  ['image_finder_max_results', 'INT NOT NULL DEFAULT 12'],
  ['image_finder_max_bytes', 'INT NOT NULL DEFAULT 5242880'],
  ['image_finder_trusted_domains', 'TEXT NULL'],
];

function candidatesTableSql(sqlite) {
  const pk = sqlite ? 'id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL' : 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
  const dt = sqlite ? 'TEXT' : 'DATETIME';
  const tail = sqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
  return `CREATE TABLE IF NOT EXISTS image_finder_candidates (
    ${pk},
    entity_type VARCHAR(16) NOT NULL,
    entity_id INTEGER NOT NULL,
    query VARCHAR(512) NULL,
    title VARCHAR(512) NULL,
    image_url VARCHAR(2048) NOT NULL,
    thumbnail_url VARCHAR(2048) NULL,
    source_url VARCHAR(2048) NULL,
    source_domain VARCHAR(255) NULL,
    provider VARCHAR(32) NOT NULL DEFAULT 'none',
    score ${sqlite ? 'NUMERIC(5,2)' : 'DECIMAL(5,2)'} NOT NULL DEFAULT 0,
    confidence VARCHAR(16) NOT NULL DEFAULT 'low',
    low_confidence INTEGER NOT NULL DEFAULT 1,
    score_reasons TEXT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    created_by INTEGER NULL,
    reviewed_by INTEGER NULL,
    reviewed_at ${dt} NULL,
    created_at ${dt} NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at ${dt} NULL DEFAULT CURRENT_TIMESTAMP
  )${tail}`;
}

function provenanceTableSql(sqlite) {
  const pk = sqlite ? 'id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL' : 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
  const dt = sqlite ? 'TEXT' : 'DATETIME';
  const tail = sqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
  return `CREATE TABLE IF NOT EXISTS image_finder_provenance (
    ${pk},
    entity_type VARCHAR(16) NOT NULL,
    entity_id INTEGER NOT NULL,
    candidate_id INTEGER NULL,
    stored_path VARCHAR(512) NOT NULL,
    source_url VARCHAR(2048) NULL,
    image_url VARCHAR(2048) NULL,
    provider VARCHAR(32) NULL,
    score ${sqlite ? 'NUMERIC(5,2)' : 'DECIMAL(5,2)'} NULL,
    approved_by INTEGER NULL,
    created_at ${dt} NULL DEFAULT CURRENT_TIMESTAMP
  )${tail}`;
}

let schemaReady = null;
function ensureImageFinderSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const [existing] = await pool.query('SHOW COLUMNS FROM settings');
      const have = new Set(existing.map((c) => c.Field));
      for (const [col, def] of SETTINGS_COLUMNS) {
        if (!have.has(col)) {
          const sqlDef = isSqlite ? def.replace('TINYINT(1)', 'INTEGER') : def;
          try { await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${sqlDef}`); }
          catch (_) { /* concurrent ensure: migrator is the backstop */ }
        }
      }
      await pool.query(candidatesTableSql(isSqlite));
      await pool.query(provenanceTableSql(isSqlite));
      for (const idx of [
        'CREATE INDEX IF NOT EXISTS idx_imgfind_cand_entity ON image_finder_candidates (entity_type, entity_id, status)',
        'CREATE INDEX IF NOT EXISTS idx_imgfind_cand_status ON image_finder_candidates (status, score)',
        'CREATE INDEX IF NOT EXISTS idx_imgfind_prov_entity ON image_finder_provenance (entity_type, entity_id)',
      ]) {
        try { await pool.query(isSqlite ? idx : idx.replace('IF NOT EXISTS ', '')); } catch (_) { /* exists */ }
      }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// ---------------------------------------------------------------- settings
function normalizeSettings(row = {}) {
  const provider = PROVIDERS.includes(String(row.image_finder_provider || 'none'))
    ? String(row.image_finder_provider) : 'none';
  const clampInt = (v, dflt, min, max) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
  };
  return {
    image_finder_enabled: row.image_finder_enabled ? 1 : 0,
    image_finder_provider: provider,
    image_finder_api_key: row.image_finder_api_key || null,
    image_finder_endpoint: row.image_finder_endpoint || null,
    image_finder_max_results: clampInt(row.image_finder_max_results, 12, 1, 50),
    image_finder_max_bytes: clampInt(row.image_finder_max_bytes, DEFAULT_MAX_BYTES, 10240, 20 * 1024 * 1024),
    image_finder_trusted_domains: row.image_finder_trusted_domains || null,
  };
}

// Public shape: never leak the API key back out.
function publicSettings(s) {
  const { image_finder_api_key, ...rest } = s;
  return { ...rest, has_api_key: !!image_finder_api_key, configured: isConfigured(s).ok };
}

async function loadSettings() {
  await ensureImageFinderSchema();
  const [rows] = await pool.query('SELECT * FROM settings ORDER BY id ASC LIMIT 1');
  return normalizeSettings(rows[0] || {});
}

async function saveSettings(patch) {
  await ensureImageFinderSchema();
  const current = await loadSettings();
  const next = normalizeSettings({ ...current, ...patch });
  if (patch.image_finder_provider !== undefined
    && !PROVIDERS.includes(String(patch.image_finder_provider))) {
    const e = new Error(`image_finder_provider must be one of: ${PROVIDERS.join(', ')}`);
    e.status = 422; throw e;
  }
  // Empty string clears the key/endpoint; undefined keeps the stored value.
  if (patch.image_finder_api_key === '') next.image_finder_api_key = null;
  if (patch.image_finder_endpoint === '') next.image_finder_endpoint = null;
  const cols = SETTINGS_COLUMNS.map(([c]) => c);
  const [rows] = await pool.query('SELECT id FROM settings ORDER BY id ASC LIMIT 1');
  if (!rows.length) {
    await pool.query(
      `INSERT INTO settings (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      cols.map((c) => next[c])
    );
  } else {
    await pool.query(
      `UPDATE settings SET ${cols.map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`,
      [...cols.map((c) => next[c]), rows[0].id]
    );
  }
  return next;
}

function isConfigured(s) {
  if (!s.image_finder_enabled) {
    return { ok: false, reason: 'Image finder is disabled. Enable it in Image Finder settings and choose a search provider.' };
  }
  if (s.image_finder_provider === 'none') {
    return { ok: false, reason: 'No image search provider configured. Choose generic_http, bing or duckduckgo in Image Finder settings.' };
  }
  if (s.image_finder_provider === 'generic_http' && !s.image_finder_endpoint) {
    return { ok: false, reason: 'generic_http provider needs an endpoint URL (use {query} as placeholder) in Image Finder settings.' };
  }
  if (s.image_finder_provider === 'bing' && !s.image_finder_api_key) {
    return { ok: false, reason: 'Bing image search needs an API key in Image Finder settings.' };
  }
  return { ok: true };
}

// ------------------------------------------------------------------ entity
async function loadEntity(entityType, entityId) {
  if (entityType === 'product') {
    const [rows] = await pool.query(
      `SELECT p.id, p.name, p.image, p.formulation, p.pack_size, p.barcode,
              p.brand_id, b.name AS brand_name
         FROM products p LEFT JOIN brands b ON b.id = p.brand_id
        WHERE p.id = ? LIMIT 1`, [entityId]);
    if (!rows.length) return null;
    const r = rows[0];
    return {
      entity_type: 'product', id: r.id, name: r.name, image: r.image || null,
      brand_id: r.brand_id, brand_name: r.brand_name || null,
      formulation: r.formulation || null, pack_size: r.pack_size ?? null,
      barcode: r.barcode || null,
    };
  }
  const [rows] = await pool.query('SELECT id, name, image FROM brands WHERE id = ? LIMIT 1', [entityId]);
  if (!rows.length) return null;
  const r = rows[0];
  return {
    entity_type: 'brand', id: r.id, name: r.name, image: r.image || null,
    brand_id: r.id, brand_name: r.name, formulation: null, pack_size: null, barcode: null,
  };
}

function buildQuery(entity) {
  const parts = [entity.name];
  if (entity.entity_type === 'product') {
    if (entity.brand_name && !String(entity.name).toLowerCase().includes(String(entity.brand_name).toLowerCase())) {
      parts.push(entity.brand_name);
    }
    if (entity.formulation) parts.push(entity.formulation);
    if (entity.pack_size) parts.push(`pack of ${entity.pack_size}`);
    parts.push('product pack image');
  } else {
    parts.push('logo');
  }
  return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

// ----------------------------------------------------------------- scoring
const FORM_WORDS = ['tablet', 'tablets', 'capsule', 'capsules', 'syrup', 'suspension',
  'injection', 'cream', 'ointment', 'gel', 'drops', 'inhaler', 'powder', 'sachet',
  'sachets', 'lotion', 'spray', 'solution', 'suppository', 'patch'];
const FORM_SINGULAR = Object.fromEntries(FORM_WORDS.map((w) => [w, w.replace(/s$/, '')]));

// Known manufacturer / pharmacy-retailer domains get a small trust bump;
// marketplaces/social (anyone can upload anything) get a small penalty.
// Extra trusted domains are configurable in settings.
const TRUSTED_DOMAINS = ['gsk.com', 'pfizer.com', 'abbott.com', 'novartis.com',
  'sanofi.com', 'astrazeneca.com', 'searle.pk', 'sami.com.pk', 'getzpharma.com',
  'hiltonpharma.com', 'fresenius-kabi.com', 'dawaai.pk', 'dvago.pk', 'servaid.pk',
  'shifamart.com', 'marham.pk', 'oladoc.com'];
const UNTRUSTED_DOMAINS = ['pinterest.com', 'alibaba.com', 'aliexpress.com',
  'ebay.com', 'facebook.com', 'instagram.com', 'tiktok.com'];

function normText(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function tokens(s) {
  return normText(s).split(' ').filter((t) => t.length > 1);
}
function domainOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}
function domainMatches(domain, list) {
  return !!domain && list.some((d) => domain === d || domain.endsWith('.' + d));
}
// Strengths like 500mg / 5 ml / 250mcg mentioned in a text.
function strengthsIn(text) {
  const out = new Set();
  const re = /(\d+(?:\.\d+)?)\s*(mg|mcg|g|ml|iu|%)/gi;
  let m;
  while ((m = re.exec(String(text || '')))) out.add(`${m[1]}${m[2].toLowerCase()}`);
  return out;
}
// Pack counts: "pack of 10", "10 tablets", "x10", "10's", "strip of 10".
function packCountsIn(text) {
  const out = new Set();
  const t = String(text || '').toLowerCase();
  const patterns = [
    /pack of\s*(\d{1,4})/g, /strip of\s*(\d{1,4})/g, /box of\s*(\d{1,4})/g,
    /(\d{1,4})\s*(?:tablets|capsules|sachets|strips|pcs|pieces)\b/g,
    /\bx\s*(\d{1,4})\b/g, /(\d{1,4})\s*'s\b/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(t))) out.add(parseInt(m[1], 10));
  }
  return out;
}

// Score one candidate against the entity. Pure + exported for tests.
// Returns { score 0..100, confidence, low_confidence, reasons[] }.
function scoreCandidate(entity, candidate, settings = {}) {
  const reasons = [];
  let score = 0;
  const title = String(candidate.title || '');
  const hay = normText(`${title} ${candidate.source_url || ''} ${candidate.image_url || ''}`);
  const titleNorm = normText(title);

  // Name: exact phrase is the strongest signal.
  const nameNorm = normText(entity.name);
  const nameTokens = tokens(entity.name).filter((t) => !/^\d+$/.test(t));
  if (nameNorm && titleNorm.includes(nameNorm)) {
    score += 40; reasons.push('exact_name_match');
  } else if (nameTokens.length) {
    const hit = nameTokens.filter((t) => hay.split(' ').includes(t)).length;
    const ratio = hit / nameTokens.length;
    score += Math.round(ratio * 30);
    reasons.push(ratio >= 0.99 ? 'all_name_words_match' : `partial_name_match_${hit}_of_${nameTokens.length}`);
    if (ratio < 0.5) { score -= 10; reasons.push('name_mostly_missing'); }
  }

  // Brand (for a brand entity the name IS the brand; already scored).
  if (entity.entity_type === 'product' && entity.brand_name) {
    const brandTokens = tokens(entity.brand_name);
    const brandHit = brandTokens.length
      && brandTokens.every((t) => hay.split(' ').includes(t));
    if (brandHit) { score += 20; reasons.push('brand_match'); }
    else { score -= 15; reasons.push('brand_missing_or_different'); }
  } else if (entity.entity_type === 'brand') {
    score += 20; reasons.push('brand_entity');
  }

  // Strength (500mg vs 250mg is a different product on the shelf).
  const wantStrengths = strengthsIn(`${entity.name} ${entity.formulation || ''}`);
  const gotStrengths = strengthsIn(title);
  if (wantStrengths.size && gotStrengths.size) {
    const overlap = [...wantStrengths].some((s) => gotStrengths.has(s));
    if (overlap) { score += 10; reasons.push('strength_match'); }
    else { score -= 25; reasons.push('strength_mismatch'); }
  }

  // Pack size.
  if (entity.pack_size) {
    const packs = packCountsIn(title);
    if (packs.size) {
      if (packs.has(Number(entity.pack_size))) { score += 15; reasons.push('pack_size_match'); }
      else { score -= 25; reasons.push('pack_size_mismatch'); }
    } else {
      reasons.push('pack_size_unverified');
    }
  }

  // Formulation form (tablet vs syrup).
  const wantForms = new Set(tokens(entity.formulation || '')
    .filter((t) => FORM_SINGULAR[t]).map((t) => FORM_SINGULAR[t]));
  const gotForms = new Set(tokens(title)
    .filter((t) => FORM_SINGULAR[t]).map((t) => FORM_SINGULAR[t]));
  if (wantForms.size && gotForms.size) {
    if ([...wantForms].some((f) => gotForms.has(f))) { score += 10; reasons.push('formulation_match'); }
    else { score -= 15; reasons.push('formulation_mismatch'); }
  }

  // Source trust.
  const domain = candidate.source_domain || domainOf(candidate.source_url || candidate.image_url);
  const extraTrusted = String(settings.image_finder_trusted_domains || '')
    .split(/[,\s]+/).map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (domainMatches(domain, [...TRUSTED_DOMAINS, ...extraTrusted])) {
    score += 10; reasons.push('trusted_source');
  } else if (domainMatches(domain, UNTRUSTED_DOMAINS)) {
    score -= 5; reasons.push('untrusted_source');
  } else {
    reasons.push('unknown_source');
  }
  if (String(candidate.image_url || '').startsWith('https://')) score += 5;
  else reasons.push('non_https_image');

  score = Math.max(0, Math.min(100, Math.round(score)));
  const confidence = score >= HIGH_CONFIDENCE_FROM ? 'high'
    : score >= LOW_CONFIDENCE_BELOW ? 'medium' : 'low';
  return { score, confidence, low_confidence: score < LOW_CONFIDENCE_BELOW, reasons };
}

// --------------------------------------------------------------- providers
let injectedSearchProvider = null; // tests only
let injectedDownloader = null; // tests only
function setSearchProviderForTests(fn) { injectedSearchProvider = fn; }
function setDownloaderForTests(fn) { injectedDownloader = fn; }

async function fetchWithTimeout(url, opts = {}, timeoutMs = SEARCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, redirect: 'follow' });
  } finally { clearTimeout(timer); }
}

// Normalize the many shapes image-search APIs return into one candidate shape.
function normalizeResults(raw, limit) {
  const list = Array.isArray(raw) ? raw
    : (raw?.results || raw?.items || raw?.value || raw?.data || raw?.images || []);
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    // DuckDuckGo i.js shape: { image, thumbnail, url: <source page>,
    // source: 'Bing' } — r.image must win over r.url, and r.source is a
    // label there, not a URL (live-test bug 2026-12-14: image_url held the
    // source page, source_url held 'Bing', domain was null).
    const imageUrl = r.image_url || r.imageUrl || r.contentUrl || r.original
      || r.image || r.src || r.url || null;
    if (!imageUrl || !/^https?:\/\//i.test(String(imageUrl))) continue;
    let sourceUrl = r.source_url || r.sourceUrl || r.hostPageUrl || r.page_url
      || r.pageUrl || r.link || null;
    if (!sourceUrl && r.url && String(r.url) !== String(imageUrl)) sourceUrl = r.url;
    if (!sourceUrl && r.source && /^https?:\/\//i.test(String(r.source))) sourceUrl = r.source;
    if (sourceUrl && !/^https?:\/\//i.test(String(sourceUrl))) sourceUrl = null;
    out.push({
      title: String(r.title || r.name || r.alt || '').slice(0, 512) || null,
      image_url: String(imageUrl).slice(0, 2048),
      thumbnail_url: (r.thumbnail_url || r.thumbnailUrl || r.thumbnail || r.thumb)
        ? String(r.thumbnail_url || r.thumbnailUrl || r.thumbnail || r.thumb).slice(0, 2048) : null,
      source_url: sourceUrl ? String(sourceUrl).slice(0, 2048) : null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function providerGenericHttp(settings, query) {
  let url = settings.image_finder_endpoint;
  if (url.includes('{query}')) url = url.replace('{query}', encodeURIComponent(query));
  else url += (url.includes('?') ? '&' : '?') + 'q=' + encodeURIComponent(query);
  const headers = { Accept: 'application/json' };
  if (settings.image_finder_api_key) {
    headers.Authorization = `Bearer ${settings.image_finder_api_key}`;
    headers['X-Api-Key'] = settings.image_finder_api_key;
  }
  const resp = await fetchWithTimeout(url, { headers });
  if (!resp.ok) throw new Error(`Image search provider returned HTTP ${resp.status}`);
  return normalizeResults(await resp.json(), settings.image_finder_max_results);
}

async function providerBing(settings, query) {
  const endpoint = settings.image_finder_endpoint
    || 'https://api.bing.microsoft.com/v7.0/images/search';
  const url = `${endpoint}${endpoint.includes('?') ? '&' : '?'}q=${encodeURIComponent(query)}`
    + `&count=${settings.image_finder_max_results}&safeSearch=Strict`;
  const resp = await fetchWithTimeout(url, {
    headers: { 'Ocp-Apim-Subscription-Key': settings.image_finder_api_key, Accept: 'application/json' },
  });
  if (!resp.ok) throw new Error(`Bing image search returned HTTP ${resp.status}`);
  return normalizeResults(await resp.json(), settings.image_finder_max_results);
}

async function providerDuckDuckGo(settings, query) {
  // Best-effort, no key: fetch the vqd token, then the i.js JSON feed.
  const page = await fetchWithTimeout(
    `https://duckduckgo.com/?q=${encodeURIComponent(query)}&iax=images&ia=images`,
    { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KarobarApp/1.0)' } });
  if (!page.ok) throw new Error(`DuckDuckGo returned HTTP ${page.status}`);
  const html = await page.text();
  const vqd = (html.match(/vqd=["']?([\d-]+)/) || [])[1];
  if (!vqd) throw new Error('DuckDuckGo image search is unavailable right now (no token). Try another provider.');
  const ijs = () => fetchWithTimeout(
    `https://duckduckgo.com/i.js?l=us-en&o=json&q=${encodeURIComponent(query)}&vqd=${vqd}&f=,,,,,&p=1`,
    { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KarobarApp/1.0)', Referer: 'https://duckduckgo.com/' } });
  let resp;
  try { resp = await ijs(); } catch (e) {
    if (e?.name !== 'AbortError') throw e;
    await new Promise((r) => setTimeout(r, 1000));
    resp = await ijs();
  }
  if (resp.status === 403 || resp.status === 429) {
    // DDG rate-limits bursts (live test 2026-12-14: batch of 20 tripped it,
    // single retry after a pause succeeded). One retry, then report honestly.
    await new Promise((r) => setTimeout(r, 2000));
    resp = await ijs();
  }
  if (!resp.ok) throw new Error(`DuckDuckGo image search returned HTTP ${resp.status}`);
  return normalizeResults(await resp.json(), settings.image_finder_max_results);
}

async function searchImages(settings, query) {
  if (injectedSearchProvider) {
    return normalizeResults(await injectedSearchProvider(query, settings),
      settings.image_finder_max_results);
  }
  const cfg = isConfigured(settings);
  if (!cfg.ok) {
    const e = new Error(cfg.reason);
    e.status = 422; e.code = 'image_finder_not_configured';
    throw e;
  }
  if (settings.image_finder_provider === 'generic_http') return providerGenericHttp(settings, query);
  if (settings.image_finder_provider === 'bing') return providerBing(settings, query);
  if (settings.image_finder_provider === 'duckduckgo') return providerDuckDuckGo(settings, query);
  const e = new Error('No image search provider configured.');
  e.status = 422; e.code = 'image_finder_not_configured';
  throw e;
}

// -------------------------------------------------------------------- scan
// Inserts PENDING candidates only. Deliberately has no path that touches
// products.image / brands.image — approval is a separate human action.
async function scanEntity(entityType, entityId, { query = null, userId = null } = {}) {
  await ensureImageFinderSchema();
  const entity = await loadEntity(entityType, entityId);
  if (!entity) { const e = new Error(`${entityType} not found`); e.status = 404; throw e; }
  const settings = await loadSettings();
  const q = String(query || buildQuery(entity)).slice(0, 512);
  const results = await searchImages(settings, q);
  const providerName = injectedSearchProvider ? 'mock' : settings.image_finder_provider;

  // Fresh scan supersedes still-pending candidates for this entity so the
  // reviewer never sees stale duplicates from an older query.
  await pool.query(
    `UPDATE image_finder_candidates SET status = 'skipped', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
      WHERE entity_type = ? AND entity_id = ? AND status = 'pending'`,
    [userId, entityType, entityId]);

  const inserted = [];
  for (const r of results) {
    const scored = scoreCandidate(entity, { ...r, source_domain: domainOf(r.source_url || r.image_url) }, settings);
    const [res] = await pool.query(
      `INSERT INTO image_finder_candidates
         (entity_type, entity_id, query, title, image_url, thumbnail_url, source_url,
          source_domain, provider, score, confidence, low_confidence, score_reasons,
          status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [entityType, entityId, q, r.title, r.image_url, r.thumbnail_url, r.source_url,
       domainOf(r.source_url || r.image_url), providerName, scored.score,
       scored.confidence, scored.low_confidence ? 1 : 0,
       JSON.stringify(scored.reasons), userId]);
    inserted.push(res.insertId);
  }
  const candidates = await listCandidates({ entityType, entityId, status: 'pending' });
  return { entity, query: q, provider: providerName, candidates, inserted: inserted.length };
}

function presentCandidate(r) {
  let reasons = [];
  try { reasons = JSON.parse(r.score_reasons || '[]'); } catch { reasons = []; }
  return {
    id: r.id, entity_type: r.entity_type, entity_id: r.entity_id,
    query: r.query, title: r.title, image_url: r.image_url,
    thumbnail_url: r.thumbnail_url, source_url: r.source_url,
    source_domain: r.source_domain, provider: r.provider,
    score: Number(r.score), confidence: r.confidence,
    low_confidence: !!r.low_confidence, score_reasons: reasons,
    status: r.status, created_by: r.created_by,
    reviewed_by: r.reviewed_by, reviewed_at: r.reviewed_at,
    created_at: r.created_at,
    requires_approval: true, // always — there is no auto-apply
  };
}

async function listCandidates({ entityType = null, entityId = null, status = 'pending', limit = 200 } = {}) {
  await ensureImageFinderSchema();
  const where = []; const params = [];
  if (entityType) { where.push('entity_type = ?'); params.push(entityType); }
  if (entityId) { where.push('entity_id = ?'); params.push(entityId); }
  if (status && status !== 'all') { where.push('status = ?'); params.push(status); }
  const [rows] = await pool.query(
    `SELECT * FROM image_finder_candidates
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY score DESC, id ASC LIMIT ?`,
    [...params, Math.min(500, Math.max(1, limit))]);
  return rows.map(presentCandidate);
}

async function getCandidate(id) {
  const [rows] = await pool.query('SELECT * FROM image_finder_candidates WHERE id = ? LIMIT 1', [id]);
  return rows[0] || null;
}

// ------------------------------------------------------------------- queue
async function queue({ type = 'all', search = '', page = 1, perPage = 50 } = {}) {
  await ensureImageFinderSchema();
  const limit = Math.min(200, Math.max(1, parseInt(perPage, 10) || 50));
  const offset = (Math.max(1, parseInt(page, 10) || 1) - 1) * limit;
  const like = `%${String(search || '').trim()}%`;
  const items = [];
  let total = 0;

  if (type === 'all' || type === 'product') {
    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS c FROM products
        WHERE (image IS NULL OR image = '') AND (? = '%%' OR name LIKE ?)`, [like, like]);
    total += Number(countRows[0].c);
    const [rows] = await pool.query(
      `SELECT p.id, p.name, p.formulation, p.pack_size, p.barcode, p.brand_id,
              b.name AS brand_name,
              (SELECT COUNT(*) FROM image_finder_candidates c
                WHERE c.entity_type = 'product' AND c.entity_id = p.id AND c.status = 'pending') AS pending_candidates,
              (SELECT MAX(c.score) FROM image_finder_candidates c
                WHERE c.entity_type = 'product' AND c.entity_id = p.id AND c.status = 'pending') AS best_score
         FROM products p LEFT JOIN brands b ON b.id = p.brand_id
        WHERE (p.image IS NULL OR p.image = '') AND (? = '%%' OR p.name LIKE ?)
        ORDER BY p.name ASC LIMIT ? OFFSET ?`,
      [like, like, type === 'all' ? limit : limit, type === 'all' ? 0 : offset]);
    for (const r of rows) {
      items.push({
        entity_type: 'product', id: r.id, name: r.name, image: null,
        brand_id: r.brand_id, brand_name: r.brand_name,
        formulation: r.formulation, pack_size: r.pack_size, barcode: r.barcode,
        pending_candidates: Number(r.pending_candidates || 0),
        best_score: r.best_score === null ? null : Number(r.best_score),
      });
    }
  }
  if (type === 'all' || type === 'brand') {
    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS c FROM brands
        WHERE (image IS NULL OR image = '') AND (? = '%%' OR name LIKE ?)`, [like, like]);
    total += Number(countRows[0].c);
    const [rows] = await pool.query(
      `SELECT br.id, br.name,
              (SELECT COUNT(*) FROM image_finder_candidates c
                WHERE c.entity_type = 'brand' AND c.entity_id = br.id AND c.status = 'pending') AS pending_candidates,
              (SELECT MAX(c.score) FROM image_finder_candidates c
                WHERE c.entity_type = 'brand' AND c.entity_id = br.id AND c.status = 'pending') AS best_score
         FROM brands br
        WHERE (br.image IS NULL OR br.image = '') AND (? = '%%' OR br.name LIKE ?)
        ORDER BY br.name ASC LIMIT ? OFFSET ?`,
      [like, like, type === 'all' ? limit : limit, type === 'all' ? 0 : offset]);
    for (const r of rows) {
      items.push({
        entity_type: 'brand', id: r.id, name: r.name, image: null,
        brand_id: r.id, brand_name: r.name, formulation: null, pack_size: null,
        pending_candidates: Number(r.pending_candidates || 0),
        best_score: r.best_score === null ? null : Number(r.best_score),
      });
    }
  }
  return { data: items, total, page: Math.max(1, parseInt(page, 10) || 1), per_page: limit };
}

// ------------------------------------------------------- download + approve
function detectImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf.toString('ascii', 0, 4) === 'GIF8') return { ext: 'gif', mime: 'image/gif' };
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

// SSRF guard for candidate URLs (they come from the open web): http(s) only,
// no loopback/private/link-local IP literals, no .local names. DNS-rebinding
// via a public name resolving privately is a residual risk (documented).
function assertPublicHttpUrl(url) {
  let u;
  try { u = new URL(url); } catch { const e = new Error('Candidate image URL is invalid.'); e.status = 422; throw e; }
  if (!['http:', 'https:'].includes(u.protocol)) {
    const e = new Error('Candidate image URL must be http(s).'); e.status = 422; throw e;
  }
  const host = u.hostname.toLowerCase();
  const blocked = host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')
    || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host)
    || host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') && host.includes(':');
  if (blocked && process.env.IMAGE_FINDER_ALLOW_PRIVATE_URLS !== '1') {
    const e = new Error('Candidate image URL points to a private address and was refused.');
    e.status = 422; throw e;
  }
  return u;
}

async function downloadImage(url, maxBytes) {
  if (injectedDownloader) {
    const buf = await injectedDownloader(url, maxBytes);
    return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  }
  assertPublicHttpUrl(url);
  const resp = await fetchWithTimeout(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KarobarApp/1.0)', Accept: 'image/*' },
  }, DOWNLOAD_TIMEOUT_MS);
  if (!resp.ok) {
    const e = new Error(`Downloading the candidate image failed (HTTP ${resp.status}).`);
    e.status = 422; throw e;
  }
  assertPublicHttpUrl(resp.url || url); // redirect target too
  const declared = Number(resp.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    const e = new Error(`Candidate image is too large (${declared} bytes, limit ${maxBytes}).`);
    e.status = 422; throw e;
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > maxBytes) {
    const e = new Error(`Candidate image is too large (${buf.length} bytes, limit ${maxBytes}).`);
    e.status = 422; throw e;
  }
  return buf;
}

function storageRoot() {
  return process.env.KAROBAR_STORAGE_DIR
    || path.join(__dirname, '..', '..', '..', 'public', 'storage');
}

// The ONLY place an entity image is written by this feature. Human-triggered.
async function approveCandidate(candidateId, { userId = null, confirmLowConfidence = false } = {}) {
  await ensureImageFinderSchema();
  const candidate = await getCandidate(candidateId);
  if (!candidate) { const e = new Error('Candidate not found'); e.status = 404; throw e; }
  if (candidate.status !== 'pending') {
    const e = new Error(`Candidate is already ${candidate.status}; only a pending candidate can be approved.`);
    e.status = 409; throw e;
  }
  if (candidate.low_confidence && !confirmLowConfidence) {
    const e = new Error('This is a low-confidence match. Check the pack, brand and strength carefully, then approve again with confirm_low_confidence: true.');
    e.status = 422; e.code = 'low_confidence_confirmation_required';
    throw e;
  }
  const entity = await loadEntity(candidate.entity_type, candidate.entity_id);
  if (!entity) { const e = new Error(`${candidate.entity_type} no longer exists`); e.status = 404; throw e; }
  const settings = await loadSettings();

  const buf = await downloadImage(candidate.image_url, settings.image_finder_max_bytes);
  if (buf.length < MIN_IMAGE_BYTES) {
    const e = new Error('Downloaded file is too small to be a real product image.');
    e.status = 422; e.code = 'invalid_image'; throw e;
  }
  const type = detectImageType(buf);
  if (!type) {
    const e = new Error('Downloaded file is not a PNG, JPG, WEBP or GIF image (magic-byte check failed). Nothing was applied.');
    e.status = 422; e.code = 'invalid_image'; throw e;
  }

  const folder = candidate.entity_type === 'product' ? 'products' : 'brands';
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
  const fileName = `${candidate.entity_id}-${candidate.id}-${hash}.${type.ext}`;
  const relPath = `${folder}/${fileName}`;
  const absDir = path.join(storageRoot(), folder);
  fs.mkdirSync(absDir, { recursive: true });
  const absPath = path.join(absDir, fileName);
  fs.writeFileSync(absPath, buf);

  try {
    const table = candidate.entity_type === 'product' ? 'products' : 'brands';
    await pool.query(`UPDATE ${table} SET image = ? WHERE id = ?`, [relPath, candidate.entity_id]);
    await pool.query(
      `UPDATE image_finder_candidates
          SET status = 'approved', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'`, [userId, candidate.id]);
    const [prov] = await pool.query(
      `INSERT INTO image_finder_provenance
         (entity_type, entity_id, candidate_id, stored_path, source_url, image_url,
          provider, score, approved_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [candidate.entity_type, candidate.entity_id, candidate.id, relPath,
       candidate.source_url, candidate.image_url, candidate.provider,
       candidate.score, userId]);
    return {
      candidate: presentCandidate(await getCandidate(candidate.id)),
      entity: { ...entity, image: relPath },
      stored_path: relPath,
      provenance_id: prov.insertId,
    };
  } catch (e) {
    try { fs.unlinkSync(absPath); } catch { /* best effort */ }
    throw e;
  }
}

async function reviewCandidate(candidateId, status, { userId = null } = {}) {
  await ensureImageFinderSchema();
  const candidate = await getCandidate(candidateId);
  if (!candidate) { const e = new Error('Candidate not found'); e.status = 404; throw e; }
  if (candidate.status !== 'pending') {
    const e = new Error(`Candidate is already ${candidate.status}.`);
    e.status = 409; throw e;
  }
  await pool.query(
    `UPDATE image_finder_candidates
        SET status = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'pending'`, [status, userId, candidateId]);
  return presentCandidate(await getCandidate(candidateId));
}

async function listProvenance({ entityType = null, entityId = null, limit = 100 } = {}) {
  await ensureImageFinderSchema();
  const where = []; const params = [];
  if (entityType) { where.push('entity_type = ?'); params.push(entityType); }
  if (entityId) { where.push('entity_id = ?'); params.push(entityId); }
  const [rows] = await pool.query(
    `SELECT * FROM image_finder_provenance
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY id DESC LIMIT ?`,
    [...params, Math.min(500, Math.max(1, limit))]);
  return rows.map((r) => ({ ...r, score: r.score === null ? null : Number(r.score) }));
}


// ------------------------------------------------------------------- batch
// Batch mode (Malik): next 20 missing items at once, grid review, change any
// card, Accept batch applies only ticked cards, then next batch. Low
// confidence is never pre-ticked (frontend) and never applied here without
// explicit confirm flag. Resume: pending candidates are reused, not rescanned.
const BATCH_SIZE = 20;
async function nextBatch({ type = 'all', search = '', size = BATCH_SIZE, exclude = [], userId = null, allowedTypes = ENTITY_TYPES } = {}) {
  const limit = Math.min(50, Math.max(1, parseInt(size, 10) || BATCH_SIZE));
  const excluded = new Set((exclude || []).map((e) => `${e.entity_type}:${e.entity_id}`));
  const q = await queue({ type, search, page: 1, perPage: 200 });
  const poolItems = q.data.filter((i) => allowedTypes.includes(i.entity_type) && !excluded.has(`${i.entity_type}:${i.id}`));
  const chosen = poolItems.slice(0, limit);
  const items = [];
  for (const item of chosen) {
    let candidates = await listCandidates({ entityType: item.entity_type, entityId: item.id, status: 'pending' });
    let error = null; let scanned = false;
    if (!candidates.length) {
      // Pace provider calls: 20 back-to-back searches trip DDG rate limits.
      if (items.length) await new Promise((r) => setTimeout(r, 400));
      try {
        const r = await scanEntity(item.entity_type, item.id, { userId });
        candidates = r.candidates; scanned = true;
      } catch (e) { error = e.message; }
    }
    items.push({ entity: item, candidates, error, scanned, reused_pending: !scanned && candidates.length > 0 });
  }
  return {
    items, batch_size: limit,
    progress: {
      total_missing: q.total,
      excluded: excluded.size,
      in_batch: items.length,
      remaining_after_batch: Math.max(0, q.total - excluded.size - items.length),
      with_candidates: items.filter((i) => i.candidates.length).length,
      without_candidates: items.filter((i) => !i.candidates.length).length,
      low_confidence_best: items.filter((i) => i.candidates[0]?.low_confidence).length,
    },
  };
}

async function applyBatch({ approve = [], reject = [], skip = [], userId = null, canUpdate = () => true } = {}) {
  const results = [];
  const run = async (action, id, fn) => {
    try {
      const cand = await getCandidate(id);
      if (!cand) throw Object.assign(new Error('Candidate not found'), { status: 404 });
      if (!canUpdate(cand.entity_type)) throw Object.assign(new Error('This action is unauthorized.'), { status: 403 });
      const r = await fn();
      results.push({ action, candidate_id: id, entity_type: cand.entity_type, entity_id: cand.entity_id, ok: true, stored_path: r.stored_path || null });
    } catch (e) {
      results.push({ action, candidate_id: id, ok: false, status: e.status || 500, code: e.code || null, message: e.message });
    }
  };
  for (const a of approve) {
    const id = parseInt(a.candidate_id ?? a.id, 10);
    await run('approve', id, () => approveCandidate(id, { userId, confirmLowConfidence: a.confirm_low_confidence === true }));
  }
  for (const id0 of reject) { const id = parseInt(id0.candidate_id ?? id0, 10); await run('reject', id, () => reviewCandidate(id, 'rejected', { userId })); }
  for (const id0 of skip) { const id = parseInt(id0.candidate_id ?? id0, 10); await run('skip', id, () => reviewCandidate(id, 'skipped', { userId })); }
  const ok = results.filter((r) => r.ok);
  return {
    results,
    counts: {
      approved: ok.filter((r) => r.action === 'approve').length,
      rejected: ok.filter((r) => r.action === 'reject').length,
      skipped: ok.filter((r) => r.action === 'skip').length,
      failed: results.filter((r) => !r.ok).length,
    },
  };
}

module.exports = {
  BATCH_SIZE, nextBatch, applyBatch,
  PROVIDERS, ENTITY_TYPES, LOW_CONFIDENCE_BELOW, HIGH_CONFIDENCE_FROM,
  ensureImageFinderSchema, loadSettings, saveSettings, publicSettings,
  isConfigured, loadEntity, buildQuery, scoreCandidate, normalizeResults,
  scanEntity, queue, listCandidates, approveCandidate, reviewCandidate,
  listProvenance, getCandidate, detectImageType, assertPublicHttpUrl,
  setSearchProviderForTests, setDownloaderForTests,
  candidatesTableSql, provenanceTableSql, SETTINGS_COLUMNS,
};

// AI image finder (2026-12-14): finds CANDIDATE images for products/brands
// that have no image, scores them, and waits. NEVER auto-applies: a scan
// only inserts `pending` candidates; the entity's image column changes
// exclusively in approveCandidate(), which a human triggers per candidate
// (low-confidence candidates additionally need an explicit confirm flag).
// Every approval writes an append-only provenance row (source URL, score,
// approver) so a wrong pack photo can always be traced and replaced.
//
// NO-API CHAIN BY DEFAULT (Malik, 2026-12-15): no key, no signup, no setup.
// Default provider 'chain' walks approved cache -> barcode DBs -> Wikimedia
// brand logos -> Pakistani pharmacy adapters -> DuckDuckGo, degrading per
// provider (see imageFinderProviders.js). Google Custom Search stays as an
// OPTIONAL provider: provider 'google' uses it alone, and inside the chain
// it runs only when a key+cx happen to be configured — never required.
// Scraping google.com/search is NOT used: it is captcha-blocked (HTTP 429,
// verified 2026-12-15) and against Google's terms. Instead the manual
// Google assist hands the user a Google Images URL to open themselves and
// accepts an image URL they paste back as a pending candidate.
// When nothing is found, the batch card offers a generated placeholder:
// black background, white product/brand name, applied only on batch accept.
// DUAL SOURCE (Malik, 2026-12-15): DuckDuckGo and Gemini are both always
// consulted. Gemini cannot return image URLs on this model (grounding =
// citation pages only, terms bar harvesting; live 429 quota), so Gemini
// writes search queries that DuckDuckGo fetches (labelled
// gemini_query_duckduckgo) and vision-verifies the merged top candidates.
// Duplicates from independent sources merge and earn an agreement boost.
// AI VERIFICATION (2026-12-15, optional): after a scan, the top 3
// candidates per entity get one bounded Cube-AI check (existing Cube
// settings only — Gemini vision inline image when a Gemini key is set,
// else Groq vision only for a vision-capable configured model, else
// Groq text on title/source; no key = deterministic scoring stands).
// Verdicts re-rank pending candidates and force "wrong" ones
// low-confidence/unticked; they never apply an image. See
// imageFinderAiVerify.js. Tests mock it via setAiFetchForTests.
//
// Tests inject a mock provider/fetch/downloader via setSearchProviderForTests
// / setFetchForTests / setDownloaderForTests — no network, no key needed.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../db');
const providers = require('./imageFinderProviders');
const aiVerify = require('./imageFinderAiVerify');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

const PROVIDERS = ['chain', 'google']; // 'chain' = no-API default; 'google' = optional key+cx
const ENTITY_TYPES = ['product', 'brand'];
const LOW_CONFIDENCE_BELOW = 50;
const HIGH_CONFIDENCE_FROM = 75;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MIN_IMAGE_BYTES = 256;
const SEARCH_TIMEOUT_MS = 15000;
const DOWNLOAD_TIMEOUT_MS = 20000;
// AI verification bound: only the top candidates per entity are checked,
// in ONE AI call per entity (a 20-item batch = at most 20 calls, never
// 12 candidates x 20 entities), at most 2 calls in flight at once.
const AI_VERIFY_TOP_N = 3;
const AI_MAX_CONCURRENT = 2;
const AI_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

const SETTINGS_COLUMNS = [
  ['image_finder_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['image_finder_provider', "VARCHAR(32) NOT NULL DEFAULT 'chain'"],
  ['image_finder_api_key', 'TEXT NULL'],
  ['image_finder_google_cx', 'VARCHAR(255) NULL'],
  ['image_finder_endpoint', 'VARCHAR(1024) NULL'],
  ['image_finder_max_results', 'INT NOT NULL DEFAULT 12'],
  ['image_finder_max_bytes', 'INT NOT NULL DEFAULT 5242880'],
  ['image_finder_trusted_domains', 'TEXT NULL'],
];

// AI-verification columns on candidates (2026-12-15). ai_verdict:
// correct|wrong|uncertain|unchecked (NULL = not yet checked);
// ai_checked_by: e.g. 'gemini-vision:<model>', 'groq-text:<model>' or
// 'deterministic'; ai_mismatches: JSON array of clear differences.
function candidateAiColumns(sqlite) {
  return [
    ['ai_verdict', 'VARCHAR(16) NULL'],
    ['ai_score', `${sqlite ? 'NUMERIC(5,2)' : 'DECIMAL(5,2)'} NULL`],
    ['ai_explanation', 'TEXT NULL'],
    ['ai_checked_by', 'VARCHAR(128) NULL'],
    ['ai_mismatches', 'TEXT NULL'],
  ];
}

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
    provider VARCHAR(128) NOT NULL DEFAULT 'none',
    score ${sqlite ? 'NUMERIC(5,2)' : 'DECIMAL(5,2)'} NOT NULL DEFAULT 0,
    confidence VARCHAR(16) NOT NULL DEFAULT 'low',
    low_confidence INTEGER NOT NULL DEFAULT 1,
    score_reasons TEXT NULL,
    ai_verdict VARCHAR(16) NULL,
    ai_score ${sqlite ? 'NUMERIC(5,2)' : 'DECIMAL(5,2)'} NULL,
    ai_explanation TEXT NULL,
    ai_checked_by VARCHAR(128) NULL,
    ai_mismatches TEXT NULL,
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
    provider VARCHAR(128) NULL,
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
      // Existing installs: add the AI-verification columns in place
      // (migration files are the backstop; this keeps a not-yet-migrated
      // DB working, same pattern as the settings columns above).
      try {
        const [candCols] = await pool.query('SHOW COLUMNS FROM image_finder_candidates');
        const haveCand = new Set(candCols.map((c) => c.Field));
        for (const [col, def] of candidateAiColumns(isSqlite)) {
          if (!haveCand.has(col)) {
            try { await pool.query(`ALTER TABLE image_finder_candidates ADD COLUMN \`${col}\` ${def}`); }
            catch (_) { /* concurrent ensure: migrator is the backstop */ }
          }
        }
      } catch (_) { /* table just created above carries the columns */ }
      // No-API chain migration: pending candidates are NEVER retired for
      // coming from a non-Google provider — they stay reviewable. The old
      // google-only build forced provider='google' on every install; where
      // no key+cx was ever configured that was never a real choice, so fall
      // back to the no-key chain. A configured Google setup is untouched.
      try {
        await pool.query(`UPDATE settings SET image_finder_provider = 'chain'
          WHERE image_finder_provider NOT IN ('chain', 'google')
             OR (image_finder_provider = 'google'
                 AND (image_finder_api_key IS NULL OR image_finder_api_key = ''
                      OR image_finder_google_cx IS NULL OR image_finder_google_cx = ''))`);
      } catch (_) { /* settings row may not exist yet; defaults apply */ }
      if (!isSqlite) {
        // Merged dual-source provenance ("chemistdirect+duckduckgo+...")
        // needs more than the original VARCHAR(32).
        try { await pool.query('ALTER TABLE image_finder_candidates MODIFY provider VARCHAR(128) NOT NULL DEFAULT \'none\''); } catch (_) { /* already wide */ }
        try { await pool.query('ALTER TABLE image_finder_provenance MODIFY provider VARCHAR(128) NULL'); } catch (_) { /* already wide */ }
      }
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
  // Default is the no-API chain; legacy values (none/duckduckgo/bing/...)
  // migrate to it. 'google' survives only as an explicit choice.
  const provider = PROVIDERS.includes(row.image_finder_provider)
    ? row.image_finder_provider : 'chain';
  const clampInt = (v, dflt, min, max) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
  };
  return {
    image_finder_enabled: row.image_finder_enabled ? 1 : 0,
    image_finder_provider: provider,
    image_finder_api_key: row.image_finder_api_key || null,
    image_finder_google_cx: row.image_finder_google_cx || null,
    image_finder_endpoint: null,
    image_finder_max_results: clampInt(row.image_finder_max_results, 12, 1, 50),
    image_finder_max_bytes: clampInt(row.image_finder_max_bytes, DEFAULT_MAX_BYTES, 10240, 20 * 1024 * 1024),
    image_finder_trusted_domains: row.image_finder_trusted_domains || null,
  };
}

// Public shape: never leak the API key back out.
function publicSettings(s) {
  const { image_finder_api_key, ...rest } = s;
  return {
    ...rest,
    has_api_key: !!image_finder_api_key,
    google_configured: !!(image_finder_api_key && s.image_finder_google_cx),
    configured: isConfigured(s).ok,
  };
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
  if (patch.image_finder_google_cx === '') next.image_finder_google_cx = null;
  next.image_finder_endpoint = null; // legacy custom-endpoint column, unused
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
    return { ok: false, reason: 'Image Finder is disabled. Enable it in Settings — the default search needs no API key.' };
  }
  // The chain needs no key at all. Only the explicit Google-only provider
  // requires key+cx; inside the chain Google is skipped when unconfigured.
  if (s.image_finder_provider === 'google'
    && (!s.image_finder_api_key || !s.image_finder_google_cx)) {
    return { ok: false, reason: 'Google-only search needs a Google API key and a Programmable Search Engine ID (cx). Switch the provider to the no-API chain to search without a key.' };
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
const FORM_SINGULAR = {
  ...Object.fromEntries(FORM_WORDS.map((w) => [w, w.replace(/s$/, '')])),
  // Local listings abbreviate: "Brufen 400mg Tab", "Risek 20mg Cap".
  tab: 'tablet', tabs: 'tablet', cap: 'capsule', caps: 'capsule',
  syp: 'syrup', susp: 'suspension', inj: 'injection',
};

// Known manufacturer / pharmacy-retailer domains get a small trust bump;
// marketplaces/social (anyone can upload anything) get a small penalty.
// Extra trusted domains are configurable in settings.
const TRUSTED_DOMAINS = ['gsk.com', 'pfizer.com', 'abbott.com', 'novartis.com',
  'sanofi.com', 'astrazeneca.com', 'searle.pk', 'sami.com.pk', 'getzpharma.com',
  'hiltonpharma.com', 'fresenius-kabi.com', 'dawaai.pk', 'dvago.pk', 'servaid.pk',
  'shifamart.com', 'marham.pk', 'oladoc.com', 'naheed.pk', 'servaid.com.pk',
  'chemistdirect.pk', 'healthwire.pk', 'wikimedia.org', 'wikipedia.org'];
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
// Strengths like 500mg / 5 ml / 250mcg mentioned in a text, including
// combination strengths "500/65 Mg" (Panadol Extra on Healthwire — the
// old parser read only 65mg and scored a strength MISMATCH).
function strengthsIn(text) {
  const out = new Set();
  const t = String(text || '');
  const combo = /(\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)+)\s*(mg|mcg|g|ml|iu|%)/gi;
  let m;
  while ((m = combo.exec(t))) {
    for (const part of m[1].split('/')) out.add(`${part.trim()}${m[2].toLowerCase()}`);
  }
  const re = /(\d+(?:\.\d+)?)\s*(mg|mcg|g|ml|iu|%)/gi;
  while ((m = re.exec(t))) out.add(`${m[1]}${m[2].toLowerCase()}`);
  return out;
}
// Pack counts: "pack of 10", "10 tablets", "x10", "10's", "strip of 10".
function packCountsIn(text) {
  const out = new Set();
  // "10x10" / "2x50" is strips x units = total pack (Arinac/Lasix live:
  // read as pack-of-10/2, a false mismatch that blocked the local floor).
  const t = String(text || '').toLowerCase()
    .replace(/\b(\d{1,3})\s*x\s*(\d{1,3})\b/g,
      (_, a, b) => `pack of ${parseInt(a, 10) * parseInt(b, 10)}`);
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
// Trusted Pakistani pharmacy sources: a listing there is a real local
// pack photo for the named product, even when its terse title omits the
// manufacturer/pack words DuckDuckGo titles carry. Exact distinctive
// name words from one of these floors the score (see below) so the
// local pack wins the card and the chain can stop early.
const LOCAL_PHARMACY_PROVIDERS = ['chemistdirect', 'servaid', 'healthwire', 'dvago', 'naheed'];
const LOCAL_PHARMACY_DOMAINS = ['chemistdirect.pk', 'servaid.com.pk', 'servaid.pk',
  'healthwire.pk', 'dvago.pk', 'naheed.pk'];
const LOCAL_EXACT_FLOOR = 85;
// Manufacturer names as listings state them vs the brand on file
// (ChemistDirect: "Manufactured By: Glaxosmithkline Pakistan Limited";
// Healthwire lists Panadol under Haleon, GSK's consumer spin-off).
const BRAND_ALIASES = {
  gsk: ['glaxosmithkline', 'glaxo smith kline', 'haleon'],
  astrazeneca: ['astra zeneca'],
  'martin dow': ['martindow'],
  sanofi: ['sanofi aventis'],
  reckitt: ['reckitt benckiser'],
};
const GENERIC_BRAND_TOKENS = new Set(['pharma', 'pharmaceuticals', 'pharmaceutical',
  'laboratories', 'labs', 'pakistan', 'limited', 'ltd', 'company', 'co',
  'healthcare', 'consumer', 'industries']);

function scoreCandidate(entity, candidate, settings = {}) {
  const reasons = [];
  let score = 0;
  const title = String(candidate.title || '');
  // "500 MG" and "500mg" are the same token; join number+unit everywhere.
  const joinUnits = (s) => normText(s).replace(/(\d+(?:\.\d+)?) (mg|mcg|ml|iu)\b/g, '$1$2');
  const hay = joinUnits(`${title} ${candidate.source_url || ''} ${candidate.image_url || ''}`);
  const hayTokens = hay.split(' ');
  const titleNorm = joinUnits(title);
  // Strength/pack/form are read from title + product slug (the slug is
  // the site's own product identifier: /products/brufen-400mg-tab).
  let slugText = '';
  try { slugText = decodeURIComponent(new URL(candidate.source_url).pathname); } catch { /* no slug */ }
  const factText = `${title} ${slugText}`;

  // Name: exact phrase is the strongest signal.
  const nameNorm = joinUnits(entity.name);
  const nameTokens = tokens(entity.name).filter((t) => !/^\d+$/.test(t));
  const gotStrengths = strengthsIn(factText);
  if (nameNorm && titleNorm.includes(nameNorm)) {
    score += 40; reasons.push('exact_name_match');
  } else if (nameTokens.length) {
    const hit = nameTokens.filter((t) => hayTokens.includes(t)
      || gotStrengths.has(t)).length;
    const ratio = hit / nameTokens.length;
    score += Math.round(ratio * 30);
    reasons.push(ratio >= 0.99 ? 'all_name_words_match' : `partial_name_match_${hit}_of_${nameTokens.length}`);
    if (ratio < 0.5) { score -= 10; reasons.push('name_mostly_missing'); }
  }

  // Local pharmacy exact-name detection (floor applied at the end,
  // after mismatch checks have had their say).
  const domain = candidate.source_domain || domainOf(candidate.source_url || candidate.image_url);
  const candidateProviders = candidate.source_providers
    || String(candidate.provider || '').toLowerCase().split('+').filter(Boolean);
  const isLocalPharmacy = candidateProviders.some((pr) => LOCAL_PHARMACY_PROVIDERS.includes(pr))
    || domainMatches(domain, LOCAL_PHARMACY_DOMAINS);
  const distinctive = providers.distinctiveNameTokens(entity.name);
  const exactLocalName = entity.entity_type === 'product' && isLocalPharmacy
    && distinctive.length > 0
    && distinctive.every((w) => hayTokens.includes(w)
      || (w.length > 2 && hay.includes(w)));

  // Brand (for a brand entity the name IS the brand; already scored).
  if (entity.entity_type === 'product' && entity.brand_name) {
    const brandTokens = tokens(entity.brand_name)
      .filter((t) => !GENERIC_BRAND_TOKENS.has(t));
    const aliases = BRAND_ALIASES[normText(entity.brand_name)] || [];
    const brandHit = (brandTokens.length
        && brandTokens.every((t) => hayTokens.includes(t)))
      || aliases.some((a) => hay.includes(a));
    if (brandHit) { score += 20; reasons.push('brand_match'); }
    else if (exactLocalName) {
      // Local listings routinely omit the manufacturer; that is not
      // evidence of a different brand, so no penalty (floor below).
      reasons.push('brand_not_listed_local_pharmacy');
    } else { score -= 15; reasons.push('brand_missing_or_different'); }
  } else if (entity.entity_type === 'brand') {
    score += 20; reasons.push('brand_entity');
  }

  // Strength (500mg vs 250mg is a different product on the shelf).
  const wantStrengths = strengthsIn(`${entity.name} ${entity.formulation || ''}`);
  let strengthMismatch = false;
  if (wantStrengths.size && gotStrengths.size) {
    const overlap = [...wantStrengths].some((s) => gotStrengths.has(s));
    if (overlap) { score += 10; reasons.push('strength_match'); }
    else {
      // Only comparable units can mismatch: Calpol 120mg (concentration)
      // vs a 100ml bottle is not a different strength.
      const unitOf = (s) => s.replace(/^[\d.]+/, '');
      const wantUnits = new Set([...wantStrengths].map(unitOf));
      const comparable = [...gotStrengths].some((s) => wantUnits.has(unitOf(s)));
      if (comparable) {
        score -= 25; strengthMismatch = true; reasons.push('strength_mismatch');
      }
    }
  }

  // Pack size.
  let packMismatch = false;
  if (entity.pack_size) {
    const packs = packCountsIn(factText);
    if (packs.size) {
      if (packs.has(Number(entity.pack_size))) { score += 15; reasons.push('pack_size_match'); }
      else { score -= 25; packMismatch = true; reasons.push('pack_size_mismatch'); }
    } else {
      reasons.push('pack_size_unverified');
    }
  }

  // Formulation form (tablet vs syrup).
  const wantForms = new Set(tokens(entity.formulation || '')
    .filter((t) => FORM_SINGULAR[t]).map((t) => FORM_SINGULAR[t]));
  const gotForms = new Set(tokens(factText)
    .filter((t) => FORM_SINGULAR[t]).map((t) => FORM_SINGULAR[t]));
  let formMismatch = false;
  if (wantForms.size && gotForms.size) {
    if ([...wantForms].some((f) => gotForms.has(f))) { score += 10; reasons.push('formulation_match'); }
    else { score -= 15; formMismatch = true; reasons.push('formulation_mismatch'); }
  }

  // Source trust.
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

  // Exact barcode stated on the product page (JSON-LD gtin) is identity.
  const candidateBarcode = String(candidate.barcode || '').replace(/\D/g, '');
  const entityBarcode = String(entity.barcode || '').replace(/\D/g, '');
  if (candidateBarcode && entityBarcode && candidateBarcode === entityBarcode) {
    score = Math.max(score, 95);
    reasons.push('barcode_exact_match');
  } else if (exactLocalName && !strengthMismatch && !packMismatch && !formMismatch
    && !candidate.generic_image_filename && !candidate.image_reused) {
    // Trusted local pharmacy listing for the exact product name, with
    // nothing contradicting strength/pack/form: confident local pack.
    // This is what lets the chain stop before DuckDuckGo.
    if (score < LOCAL_EXACT_FLOOR) {
      score = LOCAL_EXACT_FLOOR;
      reasons.push('local_pharmacy_exact_match');
    }
  }

  // Dual-source agreement: the same image/product page found by
  // independent sources (e.g. a Pakistani pharmacy AND DuckDuckGo) is
  // stronger evidence than either alone. A Gemini-written query fetched
  // by DuckDuckGo is the same family as DuckDuckGo and never counts as
  // independent agreement (see providers.sourceFamily).
  const families = candidate.source_families
    || [...new Set(candidateProviders.map((pr) => providers.sourceFamily(pr)))];
  const agreement = candidate.agreement_count || families.length;
  if (agreement >= 3) { score = Math.min(98, score + 12); reasons.push('multi_source_agreement'); }
  else if (agreement >= 2) { score = Math.min(98, score + 8); reasons.push('dual_source_agreement'); }

  // A generically-named or cross-listing-reused image cannot be the
  // exact pack for every listing that shows it (ChemistDirect reuses
  // one WhatsApp upload across Brufen strengths live): cap it so it
  // never wins a card or stops the chain on its own. Human can still
  // pick it after eyeballing the pack.
  if (candidate.generic_image_filename || candidate.image_reused) {
    if (candidate.generic_image_filename) reasons.push('generic_image_filename');
    if (candidate.image_reused) reasons.push('image_reused_across_listings');
    score = Math.min(score, 60);
  }

  const confidence = score >= HIGH_CONFIDENCE_FROM ? 'high'
    : score >= LOW_CONFIDENCE_BELOW ? 'medium' : 'low';
  return { score, confidence, low_confidence: score < LOW_CONFIDENCE_BELOW, reasons };
}

// --------------------------------------------------------------- providers
let injectedSearchProvider = null; // tests only: replaces the whole search
let injectedDownloader = null; // tests only
function setSearchProviderForTests(fn) { injectedSearchProvider = fn; }
function setDownloaderForTests(fn) { injectedDownloader = fn; }
// Tests mock the network at fetch level so the real adapters/chain run.
function setFetchForTests(fn) { providers.setFetchForTests(fn); }
function setPacingForTests(ms) { providers.setPacingForTests(ms); }
function resetProviderStateForTests() { providers.resetProviderStateForTests(); }

async function fetchWithTimeout(url, opts = {}, timeoutMs = SEARCH_TIMEOUT_MS) {
  return providers.fetchWithTimeout(url, opts, timeoutMs);
}

// Normalize the many shapes image-search APIs return into one candidate shape.
function normalizeResults(raw, limit) {
  const list = Array.isArray(raw) ? raw
    : (raw?.results || raw?.items || raw?.value || raw?.data || raw?.images || []);
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    // Google Custom Search image item: { title, link: <image URL>,
    // image: { contextLink: <source page>, thumbnailLink, width, height } }.
    if (r.image && typeof r.image === 'object' && r.link) {
      if (!/^https?:\/\//i.test(String(r.link))) continue;
      out.push({
        title: String(r.title || '').slice(0, 512) || null,
        image_url: String(r.link).slice(0, 2048),
        thumbnail_url: r.image.thumbnailLink ? String(r.image.thumbnailLink).slice(0, 2048) : null,
        source_url: r.image.contextLink ? String(r.image.contextLink).slice(0, 2048) : null,
        width: r.image.width || null, height: r.image.height || null,
      });
      if (out.length >= limit) break;
      continue;
    }
    const imageUrl = r.image_url || r.imageUrl || r.contentUrl || r.original
      || (typeof r.image === 'string' ? r.image : null) || r.src || r.url || null;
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

// The ONLY provider: Google Images via Custom Search JSON API.
// GET https://customsearch.googleapis.com/customsearch/v1
//   ?key=<Google API key>&cx=<Programmable Search Engine ID>
//   &q=<query>&searchType=image&num=<1-10>&safe=active
// The Programmable Search Engine must have "Image search" ON and
// trusted pharmacy/manufacturer domains in "Sites to search" (Google
// removed "Search the entire web" for new engines in Jan 2026; max 50
// domains), and the API key's project must have the
// Custom Search API enabled. Note: Google closed this API to new
// customers and announced discontinuation on 2027-01-01 — existing
// key/cx pairs keep working until then; there is no keyless Google route.
async function providerGoogle(settings, query) {
  const params = new URLSearchParams({
    key: settings.image_finder_api_key,
    cx: settings.image_finder_google_cx,
    q: query,
    searchType: 'image',
    num: String(Math.min(10, Math.max(1, settings.image_finder_max_results || 10))),
    safe: 'active',
  });
  const resp = await fetchWithTimeout(
    `https://customsearch.googleapis.com/customsearch/v1?${params}`,
    { headers: { Accept: 'application/json' } });
  let body = null;
  try { body = await resp.json(); } catch { /* non-JSON error body */ }
  if (!resp.ok) {
    const detail = body?.error?.message || '';
    const hint = /api key not valid/i.test(detail)
      ? ' Paste a valid Google API key in Image Finder settings.'
      : resp.status === 403
        ? ' Check that the Custom Search API is enabled for the key\'s Google Cloud project, and the daily quota (100 free queries/day).'
        : resp.status === 400
          ? ' Check the Search Engine ID (cx) and that Image search is turned ON in the Programmable Search Engine.'
          : '';
    const e = new Error(`Google Images search failed (HTTP ${resp.status})${detail ? `: ${detail}` : ''}.${hint}`);
    e.status = 422; e.code = 'google_search_failed';
    throw e;
  }
  return normalizeResults(body, settings.image_finder_max_results)
    .map((c) => ({ ...c, provider: 'google' }));
}

// Test the Google key + cx from the settings guide. Uses ONE search from
// the 100/day free quota. Unsaved values from the form win; blank fields
// fall back to the saved key/cx. Works while the feature is still disabled
// so Malik can verify before enabling. Never returns the key.
async function testGoogleConnection({ apiKey = null, googleCx = null } = {}) {
  const saved = await loadSettings();
  const settings = {
    ...saved,
    image_finder_enabled: 1,
    image_finder_api_key: String(apiKey || '').trim() || saved.image_finder_api_key,
    image_finder_google_cx: String(googleCx || '').trim() || saved.image_finder_google_cx,
    image_finder_max_results: 1,
  };
  if (!settings.image_finder_api_key || !settings.image_finder_google_cx) {
    return {
      ok: false,
      code: 'image_finder_not_configured',
      message: 'Paste both the Google API key and the Search Engine ID (cx) first — follow the guide above — then test again.',
    };
  }
  try {
    const results = injectedSearchProvider
      ? normalizeResults(await injectedSearchProvider('Panadol Extra', settings), 1)
      : await providerGoogle(settings, 'Panadol Extra');
    return {
      ok: true,
      results: results.length,
      sample_title: results[0]?.title || null,
      message: results.length
        ? `Google connection works — test search returned ${results.length} image result${results.length === 1 ? '' : 's'}. Save the settings and enable Image Finder. (This test used 1 of the 100 free searches/day.)`
        : 'Google answered but returned no image for the test search. Check that "Image search" is ON and trusted pharmacy/manufacturer domains are listed under "Sites to search" in the Programmable Search Engine (Google removed "Search the entire web" for new engines). (This test used 1 of the 100 free searches/day.)',
    };
  } catch (e) {
    return { ok: false, code: e.code || 'google_search_failed', message: e.message };
  }
}

// ------------------------------------------------------- approved cache
// Step 1 of the chain: an image a human already approved (provenance) or
// that already sits on a product/brand with the same barcode, or the same
// normalised name+brand+strength, is offered again instantly. The
// candidate points at the local stored file; approveCandidate copies it.
// Placeholders are never reused as if they were real pack images.
function normalizedEntityKey(entity) {
  const strengths = [...strengthsIn(`${entity.name} ${entity.formulation || ''}`)].sort().join(',');
  return [normText(entity.name), normText(entity.brand_name || ''), strengths].join('|');
}

async function approvedCacheCandidates(entity) {
  const out = [];
  const wantKey = normalizedEntityKey(entity);
  const wantBarcode = String(entity.barcode || '').trim();
  const consider = (row, matchKind) => {
    const stored = String(row.image || row.stored_path || '').trim();
    if (!stored || /^https?:\/\//i.test(stored)) return; // local files only
    if (row.provider === 'placeholder') return;
    out.push({
      title: row.name || entity.name,
      image_url: stored,
      thumbnail_url: null,
      source_url: row.source_url || null,
      provider: 'cache',
      score_floor: matchKind === 'barcode' ? 95 : 90,
      extra_reasons: [matchKind === 'barcode' ? 'cache_same_barcode' : 'cache_same_name_brand_strength'],
    });
  };

  if (entity.entity_type === 'product') {
    const [rows] = await pool.query(
      `SELECT p.id, p.name, p.image, p.barcode, p.formulation, b.name AS brand_name
         FROM products p LEFT JOIN brands b ON b.id = p.brand_id
        WHERE p.id <> ? AND p.image IS NOT NULL AND p.image <> ''
        ORDER BY p.id DESC LIMIT 1000`, [entity.id]);
    for (const r of rows) {
      if (wantBarcode && String(r.barcode || '').trim() === wantBarcode) consider(r, 'barcode');
      else if (normalizedEntityKey({ ...r, brand_name: r.brand_name }) === wantKey) consider(r, 'name');
      if (out.length >= 3) break;
    }
    if (!out.length) {
      const [prov] = await pool.query(
        `SELECT pr.stored_path, pr.source_url, pr.provider, p.name, p.barcode,
                p.formulation, b.name AS brand_name
           FROM image_finder_provenance pr
           JOIN products p ON p.id = pr.entity_id
           LEFT JOIN brands b ON b.id = p.brand_id
          WHERE pr.entity_type = 'product' AND pr.entity_id <> ?
          ORDER BY pr.id DESC LIMIT 500`, [entity.id]);
      for (const r of prov) {
        if (wantBarcode && String(r.barcode || '').trim() === wantBarcode) consider(r, 'barcode');
        else if (normalizedEntityKey(r) === wantKey) consider(r, 'name');
        if (out.length >= 3) break;
      }
    }
  } else {
    const [rows] = await pool.query(
      `SELECT id, name, image FROM brands
        WHERE id <> ? AND image IS NOT NULL AND image <> ''
        ORDER BY id DESC LIMIT 1000`, [entity.id]);
    for (const r of rows) {
      if (normText(r.name) === normText(entity.name)) consider(r, 'name');
      if (out.length >= 3) break;
    }
  }
  return providers.dedupeCandidates(out);
}

// Search dispatch. Returns { candidates, providers_tried, provider_errors }
// where every candidate carries its OWN provider name. Provider failures
// inside the chain degrade into provider_errors; only a disabled feature
// or an unconfigured Google-only choice throws.
async function searchImages(settings, query, entity) {
  if (injectedSearchProvider) {
    const results = normalizeResults(await injectedSearchProvider(query, settings),
      settings.image_finder_max_results)
      .map((c) => ({ provider: 'mock', ...c }));
    return { candidates: results, providers_tried: ['mock'], provider_errors: [] };
  }
  const cfg = isConfigured(settings);
  if (!cfg.ok) {
    const e = new Error(cfg.reason);
    e.status = 422; e.code = 'image_finder_not_configured';
    throw e;
  }
  if (settings.image_finder_provider === 'google') {
    const candidates = await providerGoogle(settings, query);
    return { candidates, providers_tried: ['google'], provider_errors: [] };
  }
  // Gemini dual source: only when a Cube Gemini key is configured.
  // Gemini writes queries; DuckDuckGo fetches them (honest labelling).
  let geminiQueries = null;
  try {
    const cubeConfig = await require('./cubeAi').getCubeConfig();
    const plan = aiVerify.geminiQueryPlan(cubeConfig);
    if (plan) {
      geminiQueries = async () => {
        try {
          return await withAiSlot(() => aiVerify.callGeminiQueries(plan, entity, query));
        } catch (e) {
          // Scrub the key from any provider error before it is stored/shown.
          const clean = new Error(String(e.message || e).split(plan.key).join('[key]').slice(0, 300));
          clean.code = e.code || 'gemini_query_failed';
          throw clean;
        }
      };
    }
  } catch { geminiQueries = null; }
  return providers.runChain({
    entity,
    query,
    settings,
    score: (c) => scoreCandidate(entity,
      { ...c, source_domain: domainOf(c.source_url || c.image_url) }, settings),
    cacheCandidates: () => approvedCacheCandidates(entity),
    geminiQueries,
    // Optional inside the chain: runChain calls this only when key+cx exist.
    googleSearch: () => providerGoogle(settings, query),
  });
}

// ------------------------------------------------------- AI verification
// Bounded second opinion on the top candidates (see header). Uses the
// EXISTING Cube settings only; with no key (or Cube AI disabled, or a
// provider failure) the deterministic score stands and the candidate is
// marked ai_verdict='unchecked', ai_checked_by='deterministic' with the
// deterministic mismatches as its explanation. Verdicts only re-rank
// PENDING candidates — this code has no path to products/brands.image.
let aiInFlight = 0;
const aiWaiters = [];
async function acquireAiSlot() {
  if (aiInFlight < AI_MAX_CONCURRENT && !aiWaiters.length) { aiInFlight++; return; }
  await new Promise((resolve) => aiWaiters.push(resolve)); // slot handed over
}
function releaseAiSlot() {
  const next = aiWaiters.shift();
  if (next) next(); // hand the slot over; in-flight count unchanged
  else aiInFlight--;
}
async function withAiSlot(fn) {
  await acquireAiSlot();
  try { return await fn(); } finally { releaseAiSlot(); }
}
function setAiFetchForTests(fn) { aiVerify.setAiFetchForTests(fn); }

// Download a candidate image for vision input (SSRF-guarded via
// downloadImage; approved-cache local files work too). Full image
// first, thumbnail as the smaller fallback; null when neither is a
// readable image — that candidate is then judged on title/source.
async function loadAiImage(candidate, settings) {
  const cap = Math.min(settings.image_finder_max_bytes || DEFAULT_MAX_BYTES, AI_IMAGE_MAX_BYTES);
  const urls = [...new Set([candidate.image_url, candidate.thumbnail_url].filter(Boolean))];
  for (const url of urls) {
    try {
      const buf = await downloadImage(url, cap);
      if (buf.length < MIN_IMAGE_BYTES) continue;
      const type = detectImageType(buf);
      if (type) return { buf, mime: type.mime };
    } catch { /* try the thumbnail, then text-only */ }
  }
  return null;
}

// Verify the top AI_VERIFY_TOP_N unchecked candidates of one entity in
// ONE AI call. `candidates` are presented candidates (listCandidates
// shape). Returns a summary; never throws for provider problems.
async function verifyTopCandidates(entity, candidates, settings) {
  const ranked = [...(candidates || [])]
    .sort((a, b) => (b.score - a.score) || (a.id - b.id))
    .slice(0, AI_VERIFY_TOP_N);
  if (!ranked.length) return { checked: 0, checked_by: null, verdicts: {} };

  let cubeConfig = {};
  try {
    // Lazy require: Cube config is optional for this feature and a
    // broken Cube module must never break scanning.
    cubeConfig = await require('./cubeAi').getCubeConfig();
  } catch { cubeConfig = {}; }
  const plans = aiVerify.aiVerificationPlans(cubeConfig);
  // Real verdicts are never re-checked. 'unchecked' (recorded when no
  // key was configured or the provider failed) is upgraded to a real
  // AI verdict once a key exists; without a key it is left as-is so
  // batch resume does not churn.
  const top = ranked.filter((c) => !c.ai_verdict
    || (plans.length && c.ai_verdict === 'unchecked'));
  if (!top.length) return { checked: 0, checked_by: null, verdicts: {} };

  let verdicts = null;
  if (plans.length) {
    const scrub = (msg) => {
      let out = String(msg || '');
      for (const k of [cubeConfig.geminiKey, cubeConfig.groqKey]) {
        if (k) out = out.split(k).join('[key]');
      }
      return out.slice(0, 200);
    };
    const entries = top.map((candidate) => ({ candidate, rawImage: null }));
    let imagesLoaded = false;
    const errors = [];
    for (const plan of plans) {
      try {
        if (plan.mode === 'vision' && !imagesLoaded) {
          const images = await Promise.all(top.map((c) => loadAiImage(c, settings)));
          entries.forEach((entry, i) => { entry.rawImage = images[i]; });
          imagesLoaded = true;
        }
        const allowedMimes = plan.provider === 'gemini'
          ? aiVerify.GEMINI_INLINE_MIMES : aiVerify.GROQ_VISION_MIMES;
        const planEntries = entries.map((entry) => ({
          candidate: entry.candidate,
          image: plan.mode === 'vision' && entry.rawImage
            && allowedMimes.includes(entry.rawImage.mime) ? entry.rawImage : null,
        }));
        verdicts = await withAiSlot(() => aiVerify.callAiVerification(plan, entity, planEntries));
        break;
      } catch (e) {
        errors.push(scrub(e.message));
      }
    }
    if (!verdicts) {
      const note = `AI verification unavailable (${errors.join('; ') || 'provider error'}) — ranked by deterministic title/source scoring only.`;
      verdicts = top.map((c) => aiVerify.deterministicVerification(c.score_reasons, note));
    }
  } else {
    verdicts = top.map((c) => aiVerify.deterministicVerification(c.score_reasons));
  }

  const counts = {};
  for (let i = 0; i < top.length; i++) {
    const candidate = top[i];
    const v = verdicts[i];
    counts[v.verdict] = (counts[v.verdict] || 0) + 1;
    const { score, extra_reasons } = aiVerify.applyAiToScore(
      candidate.score, candidate.score_reasons, v);
    const confidence = score >= HIGH_CONFIDENCE_FROM ? 'high'
      : score >= LOW_CONFIDENCE_BELOW ? 'medium' : 'low';
    const reasons = [...(candidate.score_reasons || [])];
    for (const r of extra_reasons) if (!reasons.includes(r)) reasons.push(r);
    // A "wrong" verdict is forced low-confidence: unticked in batch
    // review and explicit-confirm to approve, like any low match.
    const lowConfidence = v.verdict === 'wrong' || score < LOW_CONFIDENCE_BELOW;
    await pool.query(
      `UPDATE image_finder_candidates
          SET score = ?, confidence = ?, low_confidence = ?, score_reasons = ?,
              ai_verdict = ?, ai_score = ?, ai_explanation = ?,
              ai_checked_by = ?, ai_mismatches = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'`,
      [score, v.verdict === 'wrong' ? 'low' : confidence, lowConfidence ? 1 : 0,
       JSON.stringify(reasons), v.verdict, v.ai_score, v.explanation,
       v.checked_by, JSON.stringify(v.mismatches || []), candidate.id]);
  }
  return { checked: top.length, checked_by: verdicts[0]?.checked_by || null, verdicts: counts };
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
  const { candidates: results, providers_tried, provider_errors, gemini_queries } =
    await searchImages(settings, q, entity);
  const providerName = injectedSearchProvider ? 'mock' : settings.image_finder_provider;

  // Fresh scan supersedes still-pending candidates for this entity so the
  // reviewer never sees stale duplicates from an older query.
  await pool.query(
    `UPDATE image_finder_candidates SET status = 'skipped', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
      WHERE entity_type = ? AND entity_id = ? AND status = 'pending'`,
    [userId, entityType, entityId]);

  const inserted = [];
  for (const r of results) {
    const base = scoreCandidate(entity, { ...r, source_domain: domainOf(r.source_url || r.image_url) }, settings);
    // Exact-match providers (cache/barcode/manual pick) carry a score floor:
    // the title text alone cannot express "same barcode".
    const score = Math.max(base.score, Math.min(100, r.score_floor || 0));
    const scored = {
      score,
      confidence: score >= HIGH_CONFIDENCE_FROM ? 'high' : score >= LOW_CONFIDENCE_BELOW ? 'medium' : 'low',
      low_confidence: score < LOW_CONFIDENCE_BELOW,
      reasons: [...base.reasons, ...(r.extra_reasons || [])],
    };
    const [res] = await pool.query(
      `INSERT INTO image_finder_candidates
         (entity_type, entity_id, query, title, image_url, thumbnail_url, source_url,
          source_domain, provider, score, confidence, low_confidence, score_reasons,
          status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [entityType, entityId, q, r.title, r.image_url, r.thumbnail_url, r.source_url,
       domainOf(r.source_url || r.image_url),
       // Per-result provider provenance: cache/dvago/duckduckgo/... — never
       // one scan-wide name stamped over every candidate.
       String(r.provider || providerName).slice(0, 128), scored.score,
       scored.confidence, scored.low_confidence ? 1 : 0,
       JSON.stringify(scored.reasons), userId]);
    inserted.push(res.insertId);
  }
  let candidates = await listCandidates({ entityType, entityId, status: 'pending' });
  // Bounded AI verification of the top candidates, then re-list so the
  // response is already re-ranked (wrong verdicts sink, low/unticked).
  // Verification failure never fails the scan: deterministic stands.
  let aiVerification = { checked: 0, checked_by: null, verdicts: {} };
  try {
    aiVerification = await verifyTopCandidates(entity, candidates, settings);
    if (aiVerification.checked) {
      candidates = await listCandidates({ entityType, entityId, status: 'pending' });
    }
  } catch { /* deterministic ranking stands */ }
  return {
    entity, query: q, provider: providerName, candidates,
    inserted: inserted.length, providers_tried, provider_errors,
    gemini_queries: gemini_queries || [],
    ai_verification: aiVerification,
  };
}

function presentCandidate(r) {
  let reasons = [];
  try { reasons = JSON.parse(r.score_reasons || '[]'); } catch { reasons = []; }
  let aiMismatches = [];
  try { aiMismatches = JSON.parse(r.ai_mismatches || '[]'); } catch { aiMismatches = []; }
  if (!Array.isArray(aiMismatches)) aiMismatches = [];
  return {
    id: r.id, entity_type: r.entity_type, entity_id: r.entity_id,
    query: r.query, title: r.title, image_url: r.image_url,
    thumbnail_url: r.thumbnail_url, source_url: r.source_url,
    source_domain: r.source_domain, provider: r.provider,
    source_providers: String(r.provider || '').split('+').filter(Boolean),
    agreement_count: reasons.includes('multi_source_agreement') ? 3
      : reasons.includes('dual_source_agreement') ? 2 : 1,
    score: Number(r.score), confidence: r.confidence,
    low_confidence: !!r.low_confidence, score_reasons: reasons,
    ai_verdict: r.ai_verdict || null,
    ai_checked: !!r.ai_verdict,
    ai_score: r.ai_score === null || r.ai_score === undefined ? null : Number(r.ai_score),
    ai_explanation: r.ai_explanation || null,
    ai_checked_by: r.ai_checked_by || null,
    ai_mismatches: aiMismatches,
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
  // SVG (Wikimedia brand logos): text format, so check the root element and
  // refuse anything scriptable — a stored logo must never run code.
  const head = buf.toString('utf8', 0, Math.min(buf.length, 4096)).trimStart();
  if ((head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg')))
    && !/<script|javascript:|\son\w+\s*=/i.test(buf.toString('utf8'))) {
    return { ext: 'svg', mime: 'image/svg+xml' };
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
  // Approved-cache candidates point at an already-stored local file
  // (relative path under the storage root), not the web. Copy its bytes;
  // path traversal outside the storage root is refused.
  if (!/^https?:\/\//i.test(String(url))) {
    const root = path.resolve(storageRoot());
    const abs = path.resolve(root, String(url));
    if (!abs.startsWith(root + path.sep)) {
      const e = new Error('Cached image path escapes the storage folder and was refused.');
      e.status = 422; throw e;
    }
    let buf;
    try { buf = fs.readFileSync(abs); } catch {
      const e = new Error('Cached image file no longer exists on disk.');
      e.status = 422; e.code = 'cache_file_missing'; throw e;
    }
    if (buf.length > maxBytes) {
      const e = new Error(`Cached image is too large (${buf.length} bytes, limit ${maxBytes}).`);
      e.status = 422; throw e;
    }
    return buf;
  }
  assertPublicHttpUrl(url);
  const resp = await fetchWithTimeout(url, {
    headers: { 'User-Agent': providers.USER_AGENT, Accept: 'image/*' },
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
    const e = new Error('Downloaded file is not a PNG, JPG, WEBP, GIF or safe SVG image (magic-byte check failed). Nothing was applied.');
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


// ------------------------------------------------- name placeholder image
// Malik: when Google finds no image, place the product/brand NAME instead —
// black background, white text (e.g. "Abbott"). Generated locally, no
// network, clean bold typography, word-wrapped and auto-sized.
function escapeXml(t) {
  return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function wrapName(name, maxChars) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  const lines = []; let line = '';
  for (const w of words) {
    if (line && (line + ' ' + w).length > maxChars) { lines.push(line); line = w; }
    else line = line ? line + ' ' + w : w;
    while (line.length > maxChars) { lines.push(line.slice(0, maxChars)); line = line.slice(maxChars); }
  }
  if (line) lines.push(line);
  return lines.slice(0, 5).length ? lines.slice(0, 5) : ['—'];
}
function placeholderSvg(name, size = 800) {
  const clean = String(name || '').trim() || '—';
  // Pick the largest font whose wrapped lines fit the square with padding.
  let font = 150; let lines = wrapName(clean, 8);
  for (const f of [150, 128, 108, 92, 78, 66, 56, 48, 40]) {
    const maxChars = Math.max(4, Math.floor((size * 0.84) / (f * 0.58)));
    lines = wrapName(clean, maxChars); font = f;
    if (lines.length * f * 1.18 <= size * 0.8) break;
  }
  const lineH = font * 1.18;
  const startY = size / 2 - ((lines.length - 1) * lineH) / 2;
  const tspans = lines.map((l, i) =>
    `<tspan x="${size / 2}" y="${Math.round(startY + i * lineH)}">${escapeXml(l)}</tspan>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`
    + `<rect width="${size}" height="${size}" fill="#000000"/>`
    + `<text font-family="Arial, Helvetica, sans-serif" font-size="${font}" font-weight="700" `
    + `fill="#ffffff" text-anchor="middle" dominant-baseline="middle">${tspans}</text></svg>`;
}
async function generatePlaceholderImage(name) {
  const svg = placeholderSvg(name);
  try {
    const sharp = require('sharp');
    const buf = await sharp(Buffer.from(svg)).png().toBuffer();
    return { buf, ext: 'png' };
  } catch (_) {
    // No rasterizer in this install: the SVG itself is a valid image.
    return { buf: Buffer.from(svg), ext: 'svg' };
  }
}
// Apply the name placeholder to an entity that has no image. Human-triggered
// (batch accept / explicit button), provenance recorded as 'placeholder'.
async function applyPlaceholder(entityType, entityId, { userId = null } = {}) {
  await ensureImageFinderSchema();
  const entity = await loadEntity(entityType, entityId);
  if (!entity) { const e = new Error(`${entityType} not found`); e.status = 404; throw e; }
  if (entity.image) {
    const e = new Error(`${entity.name} already has an image; placeholder not applied.`);
    e.status = 409; e.code = 'already_has_image'; throw e;
  }
  const { buf, ext } = await generatePlaceholderImage(entity.name);
  const folder = entityType === 'product' ? 'products' : 'brands';
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
  const fileName = `${entityId}-placeholder-${hash}.${ext}`;
  const relPath = `${folder}/${fileName}`;
  const absDir = path.join(storageRoot(), folder);
  fs.mkdirSync(absDir, { recursive: true });
  const absPath = path.join(absDir, fileName);
  fs.writeFileSync(absPath, buf);
  try {
    const table = entityType === 'product' ? 'products' : 'brands';
    await pool.query(`UPDATE ${table} SET image = ? WHERE id = ?`, [relPath, entityId]);
    const [prov] = await pool.query(
      `INSERT INTO image_finder_provenance
         (entity_type, entity_id, candidate_id, stored_path, source_url, image_url,
          provider, score, approved_by)
       VALUES (?, ?, NULL, ?, NULL, NULL, 'placeholder', NULL, ?)`,
      [entityType, entityId, relPath, userId]);
    return { entity: { ...entity, image: relPath }, stored_path: relPath, provenance_id: prov.insertId, placeholder: true };
  } catch (e) {
    try { fs.unlinkSync(absPath); } catch { /* best effort */ }
    throw e;
  }
}


// ------------------------------------------------------------------- batch
// Batch mode (Malik): next 20 missing items at once, grid review, change any
// card, Accept batch applies only ticked cards, then next batch. Low
// confidence is never pre-ticked (frontend) and never applied here without
// explicit confirm flag. Resume: pending candidates are reused, not rescanned.
const BATCH_SIZE = 20;
const BATCH_CONCURRENCY = 6;
async function nextBatch({ type = 'all', search = '', size = BATCH_SIZE, exclude = [], userId = null, allowedTypes = ENTITY_TYPES } = {}) {
  const limit = Math.min(50, Math.max(1, parseInt(size, 10) || BATCH_SIZE));
  const excluded = new Set((exclude || []).map((e) => `${e.entity_type}:${e.entity_id}`));
  const q = await queue({ type, search, page: 1, perPage: 200 });
  const poolItems = q.data.filter((i) => allowedTypes.includes(i.entity_type) && !excluded.has(`${i.entity_type}:${i.id}`));
  const chosen = poolItems.slice(0, limit);
  // Scan products in parallel (live sequential batch of 20 took 453s).
  // Safety: every external request still goes through the providers'
  // global per-host pacing queue (>= 1s between request starts to the
  // same host, slots reserved synchronously, robots.txt fetched once
  // per host), so parallelism overlaps latency across hosts/products
  // without raising the request rate to any one site. Each worker owns
  // a distinct entity; DB writes stay serialized by the event loop
  // (SQLite) / pool (MySQL). Item order is preserved.
  const items = new Array(chosen.length);
  const batchSettings = await loadSettings().catch(() => normalizeSettings({}));
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < chosen.length) {
      const index = nextIndex++;
      const item = chosen[index];
      let candidates = await listCandidates({ entityType: item.entity_type, entityId: item.id, status: 'pending' });
      let error = null; let scanned = false; let providerErrors = []; let providersTried = []; let geminiQueries = [];
      let aiVerification = { checked: 0, checked_by: null, verdicts: {} };
      if (!candidates.length) {
        try {
          const r = await scanEntity(item.entity_type, item.id, { userId });
          candidates = r.candidates; scanned = true;
          // Fresh scan ran AI verification inside scanEntity — surface
          // its summary on the batch card (live test 2026-12-15: this
          // was dropped, so every fresh card reported checked: 0).
          aiVerification = r.ai_verification || aiVerification;
          providerErrors = r.provider_errors || [];
          providersTried = r.providers_tried || [];
          geminiQueries = r.gemini_queries || [];
        } catch (e) { error = e.message; }
      } else if (candidates.slice(0, AI_VERIFY_TOP_N)
        .some((c) => !c.ai_verdict || c.ai_verdict === 'unchecked')) {
        // Resumed card whose top candidates predate AI verification (or
        // were added manually): verify them now, same bound (top 3, one
        // call). Already-checked candidates are never re-verified.
        try {
          const entity = await loadEntity(item.entity_type, item.id);
          if (entity) {
            aiVerification = await verifyTopCandidates(entity, candidates, batchSettings);
            if (aiVerification.checked) {
              candidates = await listCandidates({ entityType: item.entity_type, entityId: item.id, status: 'pending' });
            }
          }
        } catch { /* deterministic ranking stands */ }
      }
      items[index] = {
        ai_verification: aiVerification,
        entity: item, candidates, error, scanned,
        providers_tried: providersTried,
        provider_errors: providerErrors,
        gemini_queries: geminiQueries,
        reused_pending: !scanned && candidates.length > 0,
        // Search found nothing (scan ran, no error, zero candidates): the card
        // offers the black/white name placeholder, pre-ticked in the UI.
        no_image_found: !error && candidates.length === 0,
        placeholder: { name: item.name, background: '#000000', text_color: '#ffffff' },
      };
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(BATCH_CONCURRENCY, chosen.length) }, () => worker()));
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

async function applyBatch({ approve = [], reject = [], skip = [], placeholders = [], userId = null, canUpdate = () => true } = {}) {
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
  for (const ph of placeholders) {
    const entityType = ph.entity_type; const entityId = parseInt(ph.entity_id, 10);
    try {
      if (!ENTITY_TYPES.includes(entityType) || !Number.isInteger(entityId)) throw Object.assign(new Error('Invalid placeholder entity.'), { status: 422 });
      if (!canUpdate(entityType)) throw Object.assign(new Error('This action is unauthorized.'), { status: 403 });
      const r = await applyPlaceholder(entityType, entityId, { userId });
      results.push({ action: 'placeholder', candidate_id: null, entity_type: entityType, entity_id: entityId, ok: true, stored_path: r.stored_path });
    } catch (e) {
      results.push({ action: 'placeholder', candidate_id: null, entity_type: entityType, entity_id: entityId, ok: false, status: e.status || 500, code: e.code || null, message: e.message });
    }
  }
  for (const id0 of reject) { const id = parseInt(id0.candidate_id ?? id0, 10); await run('reject', id, () => reviewCandidate(id, 'rejected', { userId })); }
  for (const id0 of skip) { const id = parseInt(id0.candidate_id ?? id0, 10); await run('skip', id, () => reviewCandidate(id, 'skipped', { userId })); }
  const ok = results.filter((r) => r.ok);
  return {
    results,
    counts: {
      approved: ok.filter((r) => r.action === 'approve').length,
      placeholders: ok.filter((r) => r.action === 'placeholder').length,
      rejected: ok.filter((r) => r.action === 'reject').length,
      skipped: ok.filter((r) => r.action === 'skip').length,
      failed: results.filter((r) => !r.ok).length,
    },
  };
}

// ----------------------------------------------------- manual Google assist
// Human-in-the-loop Google: the app hands over a Google Images URL for the
// user to open and browse themselves (no automated scraping — captcha +
// terms), and accepts an image URL the user pasted back as a PENDING
// candidate (provider 'manual_google'). Approval still applies it.
function googleAssistUrl(entity) {
  const q = buildQuery(entity);
  return {
    query: q,
    url: `https://www.google.com/search?tbm=isch&q=${encodeURIComponent(q)}`,
  };
}

async function googleAssist(entityType, entityId) {
  await ensureImageFinderSchema();
  const entity = await loadEntity(entityType, entityId);
  if (!entity) { const e = new Error(`${entityType} not found`); e.status = 404; throw e; }
  return { entity, ...googleAssistUrl(entity) };
}

async function addManualCandidate(entityType, entityId,
  { imageUrl = null, sourceUrl = null, title = null, userId = null } = {}) {
  await ensureImageFinderSchema();
  const entity = await loadEntity(entityType, entityId);
  if (!entity) { const e = new Error(`${entityType} not found`); e.status = 404; throw e; }
  const cleanImage = String(imageUrl || '').trim().slice(0, 2048);
  if (!cleanImage) {
    const e = new Error('Paste the image URL you picked on Google Images first.');
    e.status = 422; e.code = 'manual_image_url_required'; throw e;
  }
  assertPublicHttpUrl(cleanImage); // http(s), no private/loopback hosts
  if (/\.(html?|php|aspx?|jsp)(\?|#|$)/i.test(cleanImage)) {
    const e = new Error('That looks like a web page URL, not an image URL. Right-click the image on Google Images and copy the image address.');
    e.status = 422; e.code = 'manual_image_url_not_image'; throw e;
  }
  const cleanSource = sourceUrl ? String(sourceUrl).trim().slice(0, 2048) : null;
  if (cleanSource) assertPublicHttpUrl(cleanSource);

  // Same image already pending for this entity: return it, don't duplicate.
  const [existing] = await pool.query(
    `SELECT * FROM image_finder_candidates
      WHERE entity_type = ? AND entity_id = ? AND status = 'pending' AND image_url = ?
      ORDER BY id ASC LIMIT 1`, [entityType, entityId, cleanImage]);
  if (existing.length) {
    return { candidate: presentCandidate(existing[0]), existing: true };
  }

  const cleanTitle = String(title || '').trim().slice(0, 512)
    || `${entity.name} — manually picked image`;
  const base = scoreCandidate(entity,
    { title: cleanTitle, image_url: cleanImage, source_url: cleanSource }, await loadSettings());
  // A human picked this exact image: floor at medium so approval is not
  // blocked by the low-confidence gate, but it still needs that approval.
  const score = Math.max(base.score, 60);
  const [res] = await pool.query(
    `INSERT INTO image_finder_candidates
       (entity_type, entity_id, query, title, image_url, thumbnail_url, source_url,
        source_domain, provider, score, confidence, low_confidence, score_reasons,
        status, created_by)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'manual_google', ?, ?, 0, ?, 'pending', ?)`,
    [entityType, entityId, buildQuery(entity), cleanTitle, cleanImage, cleanSource,
     domainOf(cleanSource || cleanImage), score,
     score >= HIGH_CONFIDENCE_FROM ? 'high' : 'medium',
     JSON.stringify([...base.reasons, 'manual_google_pick']), userId]);
  return { candidate: presentCandidate(await getCandidate(res.insertId)), existing: false };
}

module.exports = {
  BATCH_SIZE, BATCH_CONCURRENCY, nextBatch, applyBatch,
  PROVIDERS, ENTITY_TYPES, LOW_CONFIDENCE_BELOW, HIGH_CONFIDENCE_FROM,
  ensureImageFinderSchema, loadSettings, saveSettings, publicSettings,
  isConfigured, loadEntity, buildQuery, scoreCandidate, normalizeResults,
  scanEntity, queue, listCandidates, approveCandidate, reviewCandidate,
  listProvenance, getCandidate, detectImageType, assertPublicHttpUrl,
  setSearchProviderForTests, setDownloaderForTests, setAiFetchForTests,
  AI_VERIFY_TOP_N, verifyTopCandidates, candidateAiColumns, aiVerify,
  setFetchForTests, setPacingForTests, resetProviderStateForTests,
  approvedCacheCandidates, normalizedEntityKey, searchImages,
  googleAssist, googleAssistUrl, addManualCandidate,
  providers,
  placeholderSvg, generatePlaceholderImage, applyPlaceholder, providerGoogle,
  testGoogleConnection,
  candidatesTableSql, provenanceTableSql, SETTINGS_COLUMNS,
};

// No-API image-search providers for the Image Finder (2026-12-15).
//
// Malik's requirement: no API key, no signup, no setup. There is no
// official keyless whole-web image search, so the default provider is a
// fallback CHAIN (see whatsapp-crm-report/no-api-image-search-research.md):
//
//   product: approved cache -> barcode DBs (Open*Facts, UPCitemdb trial)
//            -> Pakistani pharmacy adapters (ChemistDirect, Servaid,
//               Healthwire, DVago, Naheed — fastest/highest-yield first,
//               measured live 2026-12-15) -> Gemini-written search queries
//               (Gemini cannot return image URLs on this model — web
//               grounding returns citation pages only and its terms bar
//               harvesting them; verified 2026-12-15) -> DuckDuckGo i.js
//               with BOTH the base query and the Gemini query -> Google API
//               (ONLY if a key+cx happen to be configured; never required)
//   brand:   approved cache -> Wikimedia logos -> Gemini assistance
//            -> DuckDuckGo (base + Gemini query) -> Google (if configured)
// DUAL SOURCE (Malik, 2026-12-15): DuckDuckGo and Gemini are BOTH always
// consulted (Gemini when a Cube Gemini key is configured) — a confident
// pharmacy pack no longer stops the chain before them, because the same
// image turning up from independent sources is itself a match signal
// (agreement boost in imageFinder.scoreCandidate). Only an identity
// match (approved cache / exact barcode) still short-circuits.
//   then:    black/white name placeholder (existing, in imageFinder.js)
//
// Rules that hold for every step:
// - Nothing auto-applies. Providers only return candidate descriptors;
//   imageFinder.js scores them and stores them `pending` for a human.
// - Every candidate carries its own `provider` name (provenance per result,
//   not one provider name for the whole scan).
// - A provider that errors, times out, is robots-blocked or rate-limited
//   degrades: the error is recorded in provider_errors and the chain moves
//   on. One dead site never fails the whole scan.
// - Pharmacy/API hosts are paced >= 1s between requests to the same host,
//   robots.txt is checked (and cached) before fetching a site's pages,
//   and requests carry an honest KarobarApp User-Agent (no browser spoof).
// - The chain stops early once it holds a confident candidate
//   (best score >= 85, or best >= 75 with at least 3 candidates), so a
//   good local pack image does not trigger five more site visits or a
//   DuckDuckGo search. Adapter titles are enriched from the product
//   page (JSON-LD brand/manufacturer, description pack/form facts) and
//   the URL slug, because bare listing titles ("Augmentin 625mg Tablet")
//   lack the brand/pack words scoring needs and local packs scored
//   25-60 live while DuckDuckGo's rich titles won every card.
//
// Tests inject a mock fetch via setFetchForTests() and zero pacing via
// setPacingForTests(0) — no network needed there.
'use strict';

const USER_AGENT = 'KarobarApp/1.0 (Image Finder; local pharmacy catalogue tool)';
const SEARCH_TIMEOUT_MS = 15000;
const DEFAULT_PACE_MS = 1000; // >= 1s between requests to the same host
const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;

let injectedFetch = null; // tests only
let paceMs = DEFAULT_PACE_MS;
const lastRequestAt = new Map(); // host -> timestamp
const robotsCache = new Map(); // origin -> { at, rules|null, disallowAll }

function setFetchForTests(fn) { injectedFetch = fn; }
function setPacingForTests(ms) { paceMs = ms == null ? DEFAULT_PACE_MS : Math.max(0, ms); }
function resetProviderStateForTests() {
  lastRequestAt.clear();
  robotsCache.clear();
  ddgConsecutiveTimeouts = 0;
  ddgCircuitUntil = 0;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Pace requests per host (>= paceMs apart). Serializes callers that race
// for the same host by reserving the slot before sleeping.
async function paceHost(host) {
  if (!paceMs) return;
  const now = Date.now();
  const next = Math.max(now, (lastRequestAt.get(host) || 0) + paceMs);
  lastRequestAt.set(host, next);
  // Sleep until the reserved slot actually arrives: a single timer can
  // fire early under load, which would break the per-host pace.
  let remaining = next - Date.now();
  while (remaining > 0) {
    await sleep(remaining);
    remaining = next - Date.now();
  }
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = SEARCH_TIMEOUT_MS) {
  const doFetch = injectedFetch || fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await doFetch(url, {
      ...opts,
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT, ...(opts.headers || {}) },
    });
  } finally { clearTimeout(timer); }
}

// Paced fetch for provider hosts. Every external provider request goes
// through here so the >=1s/site rule cannot be bypassed by a new adapter.
async function pacedFetch(url, opts = {}, timeoutMs) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { /* fetch will throw */ }
  await paceHost(host);
  return fetchWithTimeout(url, opts, timeoutMs);
}

async function fetchText(url, opts = {}, timeoutMs) {
  const resp = await pacedFetch(url, { headers: { Accept: 'text/html,application/xhtml+xml' }, ...opts }, timeoutMs);
  if (!resp.ok) {
    const e = new Error(`HTTP ${resp.status} from ${new URL(url).hostname}`);
    e.status = resp.status;
    throw e;
  }
  const text = await resp.text();
  return { text: text.slice(0, MAX_HTML_BYTES), finalUrl: resp.url || url };
}

async function fetchJson(url, opts = {}, timeoutMs) {
  const resp = await pacedFetch(url, { headers: { Accept: 'application/json' }, ...opts }, timeoutMs);
  if (!resp.ok) {
    const e = new Error(`HTTP ${resp.status} from ${new URL(url).hostname}`);
    e.status = resp.status;
    throw e;
  }
  return resp.json();
}

// ------------------------------------------------------------------ robots
// Minimal RFC 9309 reader: groups for our UA token (KarobarApp) win over
// the `*` group; Allow/Disallow longest-prefix match, Allow wins ties.
// 4xx (incl. 404) = no restrictions; 5xx = treat as fully disallowed for
// this scan (RFC 9309 §2.3.1.4); network error = no restrictions known.
function parseRobots(text) {
  const groups = [];
  let current = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!current || current.rules.length) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if ((field === 'allow' || field === 'disallow') && current) {
      if (value) current.rules.push({ allow: field === 'allow', path: value });
    }
  }
  const ours = groups.filter((g) => g.agents.some((a) => a !== '*' && 'karobarapp'.startsWith(a)));
  const star = groups.filter((g) => g.agents.includes('*'));
  const chosen = ours.length ? ours : star;
  return chosen.flatMap((g) => g.rules);
}

function robotsAllows(rules, pathname) {
  if (!rules) return true;
  let best = null;
  for (const rule of rules) {
    // Prefix match; `*` wildcard and trailing `$` anchor per RFC 9309.
    let pattern = rule.path;
    const anchored = pattern.endsWith('$');
    if (anchored) pattern = pattern.slice(0, -1);
    const parts = pattern.split('*');
    let pos = 0;
    let matched = true;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      const at = pathname.indexOf(part, pos);
      if (at < 0 || (i === 0 && at !== 0)) { matched = false; break; }
      pos = at + part.length;
    }
    if (matched && anchored && pos !== pathname.length) matched = false;
    if (!matched) continue;
    if (!best || rule.path.length > best.path.length
      || (rule.path.length === best.path.length && rule.allow)) best = rule;
  }
  return best ? best.allow : true;
}

async function siteAllows(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  const origin = u.origin;
  let entry = robotsCache.get(origin);
  if (!entry || Date.now() - entry.at > ROBOTS_TTL_MS) {
    // Cache the in-flight promise, not just the result: a parallel batch
    // would otherwise queue one robots.txt fetch per worker on the same
    // host's pacing slots before the first one lands.
    entry = {
      at: Date.now(),
      promise: (async () => {
        const loaded = { rules: null, disallowAll: false };
        try {
          const resp = await pacedFetch(`${origin}/robots.txt`, { headers: { Accept: 'text/plain' } }, 8000);
          if (resp.ok) loaded.rules = parseRobots(await resp.text());
          else if (resp.status >= 500) loaded.disallowAll = true;
          // 4xx: no robots restrictions.
        } catch { /* unreachable robots.txt: no restrictions known */ }
        return loaded;
      })(),
    };
    robotsCache.set(origin, entry);
  }
  const loaded = await entry.promise;
  if (loaded.disallowAll) return false;
  return robotsAllows(loaded.rules, u.pathname + u.search);
}

// ------------------------------------------------------------- HTML parsing
function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function absolutize(url, base) {
  if (!url) return null;
  try {
    const u = new URL(decodeEntities(String(url).trim()), base);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    return u.toString();
  } catch { return null; }
}

// ------------------------------------------------------- title enrichment
// Listing titles are terse ("Brufen 400mg Tab"); the facts scoring needs
// (manufacturer, pack size, form, strength) live in the JSON-LD
// brand/manufacturer fields, the description text ("Manufactured By: …
// Pack Size: 6's Product Form: Tablets" — ChemistDirect) and the product
// URL slug. Enrichment only appends facts the page itself states; it
// never invents a brand or pack size.
const FORM_TOKENS = new Set(['tablet', 'tablets', 'tab', 'tabs', 'capsule', 'capsules',
  'cap', 'caps', 'caplet', 'caplets', 'syrup', 'syp', 'suspension', 'susp', 'liquid',
  'injection', 'inj', 'cream',
  'ointment', 'gel', 'drops', 'drop', 'inhaler', 'powder', 'sachet', 'sachets',
  'lotion', 'spray', 'solution', 'suppository', 'patch', 'pack', 'of']);
const STRENGTH_TOKEN = /^\d+(?:\.\d+)?(?:mg|mcg|g|ml|iu|%)$/;

function nameTokensOf(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ')
    .split(' ').filter(Boolean);
}
// The words that identify THIS product/variant: name minus strength,
// form and pure numbers ("Panadol Extra 500mg" -> [panadol, extra]).
function distinctiveNameTokens(name) {
  return nameTokensOf(name).filter((t) => !STRENGTH_TOKEN.test(t)
    && !FORM_TOKENS.has(t) && !/^\d+(?:\.\d+)?$/.test(t));
}
// Site search chokes on the full pack name (live: ChemistDirect and
// Servaid return 0 results for "Panadol Extra 500mg", real results for
// "Panadol Extra"). Search by distinctive words; strength/form still
// rank links and score candidates afterwards.
function adapterSearchQuery(name) {
  const words = String(name || '').trim().split(/\s+/)
    .filter((w) => !STRENGTH_TOKEN.test(w.toLowerCase().replace(/[^a-z0-9.%]/g, ''))
      && !/^(mg|mcg|ml|iu)$/i.test(w));
  const q = words.join(' ').trim();
  return q || String(name || '').trim();
}
// Strength/form/pack facts stated by a product URL slug
// (/products/brufen-400mg-tab -> "400mg tab").
function slugFacts(sourceUrl) {
  let pathname = '';
  try { pathname = decodeURIComponent(new URL(sourceUrl).pathname); } catch { return ''; }
  const segment = pathname.split('/').filter(Boolean).pop() || '';
  const facts = [];
  for (const token of segment.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean)) {
    if (STRENGTH_TOKEN.test(token) || FORM_TOKENS.has(token) && token !== 'pack' && token !== 'of'
      || /^\d{1,4}s$/.test(token)) facts.push(token);
  }
  // "10-s" / "100s" pack counts arrive as separate segments.
  const pack = /(?:^|-)(\d{1,4})-s(?:-|$)/.exec(segment.toLowerCase());
  if (pack) facts.push(`pack of ${pack[1]}`);
  return facts.join(' ');
}
// "Manufactured By: X / Pack Size: 6's / Product Form: Tablets" facts
// from a product description (labels may be glued together with no
// whitespace, ChemistDirect-style, so stop at the next known label).
function descriptionFacts(description) {
  const text = decodeEntities(String(description || '')).replace(/\s+/g, ' ');
  const facts = [];
  const label = '(?:Product Name|Product Form|Pack Size|Manufactured By|Manufacturer|Brand|Generic Category|Ingredients|Dosage Form)';
  const grab = (re) => {
    const m = re.exec(text);
    return m ? m[1].trim().replace(/[:\-–\s]+$/, '') : null;
  };
  const maker = grab(new RegExp(`(?:Manufactured By|Manufacturer)\\s*:\\s*(.+?)(?=${label}\\s*:|$)`));
  if (maker) facts.push(maker.slice(0, 80));
  const form = grab(new RegExp(`(?:Product Form|Dosage Form)\\s*:\\s*(.+?)(?=${label}\\s*:|$)`));
  if (form) facts.push(form.slice(0, 40));
  const pack = grab(new RegExp(`Pack Size\\s*:\\s*(.+?)(?=${label}\\s*:|$)`));
  // Some listings state a strength/volume as "pack size" (Nexum
  // injection "Pack Size: 40mg", Ventolin solution "20ml") — that is not
  // a unit count and must not become a false pack mismatch.
  if (pack && !/^\d+(?:\.\d+)?\s*(?:mg|mcg|ml|g|iu)\b/i.test(pack)) {
    facts.push(`pack of ${pack.replace(/'s$/i, '').slice(0, 20)}`);
  }
  return facts;
}
const RETAILER_NAMES = ['chemistdirect', 'dvago', 'naheed', 'servaid', 'healthwire', 'dawaai'];
function brandNameOf(node) {
  for (const field of ['brand', 'manufacturer']) {
    const v = node?.[field];
    const name = typeof v === 'string' ? v : v?.name;
    if (!name) continue;
    const clean = decodeEntities(String(name)).trim();
    // Shopify sets brand = the retailer itself; that is not a manufacturer.
    if (RETAILER_NAMES.some((r) => clean.toLowerCase().replace(/[^a-z]/g, '').startsWith(r))) continue;
    return clean.slice(0, 80);
  }
  return null;
}
const FORM_EQUIV = {
  tab: 'tablet', tabs: 'tablet', cap: 'capsule', caps: 'capsule',
  syp: 'syrup', susp: 'suspension', inj: 'injection',
};
// Append page-stated facts the title does not already carry. Slug facts
// are appended token-by-token so "Risek 20mg Capsule" does not gain a
// duplicate "20mg cap" from its slug.
function enrichTitle(title, sourceUrl, extraFacts = []) {
  const base = decodeEntities(String(title || '')).trim();
  const have = new Set(nameTokensOf(base));
  const additions = [];
  for (const fact of extraFacts) {
    const clean = String(fact || '').trim();
    if (!clean) continue;
    const words = nameTokensOf(clean).filter((w) => !have.has(w));
    if (!words.length) continue;
    additions.push(clean);
    for (const w of nameTokensOf(clean)) have.add(w);
  }
  let slugTokens = slugFacts(sourceUrl).split(' ').filter(Boolean)
    .filter((t) => !have.has(t) && !(FORM_EQUIV[t] && have.has(FORM_EQUIV[t]))
      && !Object.entries(FORM_EQUIV).some(([abbr, full]) => full === t && have.has(abbr)));
  if (!slugTokens.some((t) => /^\d+$/.test(t))) {
    slugTokens = slugTokens.filter((t) => t !== 'pack' && t !== 'of');
  }
  if (slugTokens.length) additions.push(slugTokens.join(' '));
  const enriched = additions.length ? `${base} — ${additions.join(', ')}` : base;
  return enriched.slice(0, 512) || null;
}
// A generically-named upload ("WhatsApp_Image_2021-…jpg", reused live by
// ChemistDirect across Brufen 200/400/600mg) cannot be trusted as the
// exact pack: scoring caps it and it never triggers an early stop.
// DVago serves its own logo (dvago-logo.svg) when a listing has no
// pack photo (live Ponstan 250mg, 2026-12-26) — a site logo is never
// a product image.
const GENERIC_IMAGE_FILENAME = /whatsapp[_-]?image|placeholder|no[_-]?image|default[_-]?(?:product|image)|untitled|coming[_-]?soon|image[_-]?not[_-]?available|(?:^|[-_/])(?:dvago|dawaai)[-_]?logo\.|(?:^|[-_/])logo\.svg(?:[?#]|$)/i;
function markSuspectImages(candidates) {
  const byImage = new Map();
  for (const c of candidates) {
    if (GENERIC_IMAGE_FILENAME.test(String(c.image_url || ''))) c.generic_image_filename = true;
    const key = dedupeKey(c);
    if (!byImage.has(key)) byImage.set(key, new Set());
    byImage.get(key).add(c.source_url || c.title || '');
  }
  for (const c of candidates) {
    if (byImage.get(dedupeKey(c))?.size > 1) c.image_reused = true;
  }
  return candidates;
}

// All JSON-LD blocks in a page, flattened (@graph unwrapped).
function extractJsonLd(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item && Array.isArray(item['@graph'])) out.push(...item['@graph']);
        else if (item) out.push(item);
      }
    } catch { /* broken JSON-LD on the page: skip that block */ }
  }
  return out;
}

function jsonLdImageValue(image) {
  if (!image) return null;
  if (typeof image === 'string') return image;
  if (Array.isArray(image)) {
    for (const i of image) { const v = jsonLdImageValue(i); if (v) return v; }
    return null;
  }
  if (typeof image === 'object') return image.url || image.contentUrl || null;
  return null;
}

function isType(node, type) {
  const t = node?.['@type'];
  return Array.isArray(t) ? t.includes(type) : t === type;
}

// Product candidates from JSON-LD: a Product node (product page) or an
// ItemList of Products (search/category page, e.g. DVago).
function jsonLdProducts(html, baseUrl) {
  const out = [];
  const pushProduct = (node) => {
    const image = absolutize(jsonLdImageValue(node.image), baseUrl);
    if (!image) return;
    const sourceUrl = absolutize(node.url || node['@id'], baseUrl) || baseUrl;
    const offers = Array.isArray(node.offers) ? node.offers : [node.offers].filter(Boolean);
    const gtin = [node.gtin13, node.gtin12, node.gtin8, node.gtin,
      ...offers.flatMap((o) => [o?.gtin13, o?.gtin12, o?.gtin8, o?.gtin])]
      .map((v) => String(v || '').replace(/\D/g, ''))
      .find((v) => /^\d{8,14}$/.test(v));
    const manufacturer = brandNameOf(node);
    const price = offers.map((o) => Number(o?.price)).find((n) => Number.isFinite(n) && n > 0);
    out.push({
      title: enrichTitle(node.name || '', sourceUrl,
        [manufacturer, ...descriptionFacts(node.description)]),
      listing_name: decodeEntities(String(node.name || '')).trim() || null,
      manufacturer: manufacturer || null,
      price: price ?? null,
      image_url: image,
      thumbnail_url: null,
      source_url: sourceUrl,
      ...(gtin ? { barcode: gtin } : {}),
    });
  };
  for (const node of extractJsonLd(html)) {
    if (isType(node, 'Product')) pushProduct(node);
    if (isType(node, 'ItemList') && Array.isArray(node.itemListElement)) {
      for (const el of node.itemListElement) {
        const item = el?.item && typeof el.item === 'object' ? el.item : el;
        if (item && (isType(item, 'Product') || item.image)) pushProduct(item);
      }
    }
  }
  return out;
}

// OpenGraph / Twitter card image + title (fallback when no JSON-LD).
function ogCandidate(html, baseUrl) {
  const meta = {};
  const re = /<meta[^>]+(?:property|name)=["'](og:image(?::secure_url)?|og:title|og:description|twitter:image|twitter:title|description)["'][^>]+content=["']([^"']*)["']/gi;
  const re2 = /<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["'](og:image(?::secure_url)?|og:title|og:description|twitter:image|twitter:title|description)["']/gi;
  let m;
  while ((m = re.exec(html))) meta[m[1].toLowerCase()] = decodeEntities(m[2]);
  while ((m = re2.exec(html))) meta[m[2].toLowerCase()] = decodeEntities(m[1]);
  const image = absolutize(meta['og:image:secure_url'] || meta['og:image'] || meta['twitter:image'], baseUrl);
  if (!image) return null;
  let title = meta['og:title'] || meta['twitter:title'] || null;
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const h1Text = h1 ? decodeEntities(h1[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : null;
  if (!title) title = h1Text;
  if (!title) {
    const t = /<title[^>]*>([^<]*)<\/title>/i.exec(html);
    title = t ? decodeEntities(t[1]).trim() : null;
  }
  return {
    title: enrichTitle(title || '', baseUrl, [
      ...(h1Text && h1Text !== title ? [slugFacts(`https://x/${h1Text.replace(/[^a-z0-9]+/gi, '-')}`)] : []),
      ...descriptionFacts(meta['og:description'] || meta.description),
    ]),
    image_url: image, thumbnail_url: null, source_url: baseUrl,
  };
}

// Candidate images from one HTML page: JSON-LD first, OG as fallback.
function pageCandidates(html, baseUrl) {
  const fromLd = jsonLdProducts(html, baseUrl);
  if (fromLd.length) return fromLd;
  const og = ogCandidate(html, baseUrl);
  return og ? [og] : [];
}

// Product-page links on a search-results page. A link only qualifies
// when its slug carries every distinctive name word (live: ChemistDirect
// "Panadol Extra" search returns only Panadol syrup/drops — fetching
// those pages wasted ~3s/product on the wrong variant). Ranking then
// prefers slugs that also state the strength and form.
function extractProductLinks(html, baseUrl, productPathPatterns, query, limit = 3) {
  const host = new URL(baseUrl).hostname.toLowerCase();
  const distinctive = distinctiveNameTokens(query);
  const strengthTokens = nameTokensOf(query).filter((t) => STRENGTH_TOKEN.test(t));
  const formTokens = nameTokensOf(query).filter((t) => FORM_TOKENS.has(t));
  const seen = new Map();
  const re = /<a[^>]+href=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const abs = absolutize(m[1], baseUrl);
    if (!abs) continue;
    let u;
    try { u = new URL(abs); } catch { continue; }
    if (u.hostname.toLowerCase() !== host) continue;
    if (!productPathPatterns.some((p) => p.test(u.pathname))) continue;
    const clean = `${u.origin}${u.pathname}`;
    if (seen.has(clean)) continue;
    const slugTokens = nameTokensOf(decodeURIComponent(u.pathname));
    const slugText = slugTokens.join(' ');
    const has = (w) => slugTokens.includes(w) || (w.length > 2 && slugText.includes(w));
    if (distinctive.length && !distinctive.every(has)) continue;
    let rank = distinctive.length * 10;
    if (strengthTokens.some(has)) rank += 5;
    if (formTokens.some(has)) rank += 2;
    // Slug stating a different strength than the product is a variant.
    const slugStrengths = slugTokens.filter((t) => STRENGTH_TOKEN.test(t));
    if (strengthTokens.length && slugStrengths.length
      && !slugStrengths.some((s) => strengthTokens.includes(s))) rank -= 8;
    seen.set(clean, { url: clean, rank });
  }
  return [...seen.values()]
    .sort((a, b) => b.rank - a.rank)
    .slice(0, limit)
    .map((l) => l.url);
}

// DVago search page (Next.js, live-checked 2026-12-26): no JSON-LD and
// the <img> tags are lazy placeholders, but the RSC payload embeds each
// result as escaped JSON — Slug, Title, ProductImage (real S3 pack
// photo), Brand. Parsing it turns an exact match into ONE search
// request instead of search + product pages (~4.7s/product live before,
// pacing unchanged). Only fields the page itself states are read.
function dvagoSearchCandidates(html, baseUrl) {
  const out = [];
  const seen = new Set();
  const text = String(html || '');
  // Each result object: read its fields from the window up to the next
  // result's Slug, so Price/Category/Brand (stated in the payload,
  // order not guaranteed) are carried as structured fields for the
  // two-source identity gate, not just glued into the title.
  const slugRes = [
    /\\"Slug\\":\\"([^\\"]+)\\"/g,
    /"Slug":"([^"]+)"/g,
  ];
  for (const slugRe of slugRes) {
    const starts = [];
    let m;
    while ((m = slugRe.exec(text))) starts.push({ slug: m[1].trim(), at: m.index });
    for (let i = 0; i < starts.length; i++) {
      const { slug, at } = starts[i];
      if (!slug || seen.has(slug)) continue;
      const end = i + 1 < starts.length ? starts[i + 1].at : Math.min(text.length, at + 4000);
      const chunk = text.slice(at, Math.min(end, at + 4000));
      const field = (name) => {
        const esc = new RegExp(`\\\\"${name}\\\\":\\\\"([^\\\\"]*)\\\\"`).exec(chunk);
        if (esc) return esc[1];
        const plain = new RegExp(`"${name}":"([^"]*)"`).exec(chunk);
        return plain ? plain[1] : null;
      };
      const title = field('Title');
      const image = absolutize(String(field('ProductImage') || '').replace(/\\\//g, '/'), baseUrl);
      if (!title || !image) continue;
      seen.add(slug);
      const brand = decodeEntities(field('Brand') || '').trim();
      const price = Number(field('Price'));
      const sourceUrl = absolutize(`/p/${slug}`, baseUrl);
      out.push({
        title: enrichTitle(decodeEntities(title), sourceUrl, [brand]),
        listing_name: decodeEntities(title).trim(),
        manufacturer: brand || null,
        price: Number.isFinite(price) && price > 0 ? price : null,
        category: decodeEntities(field('Category') || '').trim() || null,
        image_url: image,
        thumbnail_url: null,
        source_url: sourceUrl,
      });
    }
    if (out.length) break;
  }
  return out;
}

// Dawaai.pk search page (server-rendered, robots-allowed, live-checked
// 2026-12-26): GET /search?search=<term> returns product cards carrying
// name (strength sometimes in the title, often bare — "Augmentin"
// repeated across variants), a form line (Tablet/Caplets/Liquid/Drops/
// Suspension), "Pack Size: 20 x 10's", a manufacturer link line
// ("GSK Consumer Healthcare"), price and a 400px product image.
// robots.txt disallows /Ajax_request and /product/quickview — neither
// is used; there is no JSON API (api.dawaai.pk serves the same HTML).
// The placeholder no-image.svg is filtered out, never offered.
const DAWAAI_ADAPTER = {
  name: 'dawaai', label: 'Dawaai',
  searchUrl: (q) => `https://dawaai.pk/search?search=${encodeURIComponent(q)}`,
  productPaths: [/^\/[^/]+-\d+\.html$/],
};

function dawaaiSearchCandidates(html, baseUrl) {
  const out = [];
  const seen = new Set();
  const text = String(html || '');
  const stripTags = (s) => decodeEntities(String(s || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
  // One chunk per product card.
  const chunks = text.split(/class="ui link card/).slice(1);
  for (const chunk of chunks) {
    const head = /<h2[^>]*>\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(chunk);
    if (!head) continue;
    const sourceUrl = absolutize(head[1].split('?')[0], baseUrl);
    const name = stripTags(head[2]);
    // The page embeds a JS card template (${value.p_title} …) — not a listing.
    if (!sourceUrl || !name || seen.has(sourceUrl) || name.includes('${')
      || sourceUrl.includes('$') || sourceUrl.includes('%7B')) continue;
    const img = /<img[^>]+src="([^"]+)"/.exec(chunk);
    const image = absolutize(img ? img[1] : '', baseUrl);
    // Placeholder = Dawaai has no photo for this listing; never a candidate.
    if (!image || /no[-_]?image\.svg/i.test(image)) continue;
    seen.add(sourceUrl);
    const formLine = /<div class="meta">\s*<p[^>]*>([^<]*)<\/p>/.exec(chunk);
    const packLine = /Pack Size:\s*([^<]+)<\/p>/.exec(chunk);
    const makerLine = /\/brands\/[^"]*">([^<]+)<\/a>/.exec(chunk);
    const priceLine = /<h4[^>]*>\s*Rs\.?\s*([\d,]+(?:\.\d+)?)/.exec(chunk);
    const form = formLine ? stripTags(formLine[1]) : '';
    const packSize = packLine ? stripTags(packLine[1]) : '';
    const manufacturer = makerLine ? stripTags(makerLine[1]) : '';
    const price = priceLine ? Number(priceLine[1].replace(/,/g, '')) : null;
    out.push({
      // Title carries the card's own stated facts (form/pack/maker) so
      // scoring and human review see them; structured fields alongside
      // are what the identity gate reads.
      title: enrichTitle(name, sourceUrl, [form, packSize ? `pack ${packSize}` : null, manufacturer]),
      listing_name: name,
      form: form || null,
      pack_size: packSize || null,
      manufacturer: manufacturer || null,
      price: Number.isFinite(price) && price > 0 ? price : null,
      image_url: image,
      thumbnail_url: null,
      source_url: sourceUrl,
      provider: 'dawaai',
    });
  }
  return out;
}

// Search Dawaai once (search page only — no product-page fetches: the
// card already states name/form/pack/manufacturer, and a bare-name card
// that cannot prove its strength is review material, not a reason to
// crawl deeper). Same rules as every adapter: robots check first,
// >=1s/host pacing via pacedFetch, honest User-Agent, candidates must
// carry every distinctive name word (search pads with recommendations).
async function providerDawaai(query) {
  // Distinctive words only: strength/form in the query skews Dawaai's
  // ranking toward one variant; the identity gate judges strength/form
  // from the cards themselves.
  const distinctive = distinctiveNameTokens(query);
  const searchTerm = distinctive.length ? distinctive.join(' ') : adapterSearchQuery(query);
  const searchUrl = DAWAAI_ADAPTER.searchUrl(searchTerm);
  if (!(await siteAllows(searchUrl))) {
    const e = new Error('Dawaai robots.txt disallows its search page; skipped.');
    e.code = 'robots_disallowed';
    throw e;
  }
  const { text, finalUrl } = await fetchText(searchUrl, {}, 12000);
  const carriesName = (c) => {
    if (!distinctive.length) return true;
    const tokens = nameTokensOf(`${c.listing_name || c.title || ''}`);
    return distinctive.every((w) => tokens.includes(w)
      || (w.length > 2 && tokens.join(' ').includes(w)));
  };
  return markSuspectImages(
    dawaaiSearchCandidates(text, finalUrl).filter(carriesName).slice(0, 24));
}

// -------------------------------------------------------- pharmacy adapters
// One small config per site: search-URL template + product-path shape.
// Parsing is generic (JSON-LD/OG), so a redesign usually means fixing the
// template here, not new code. Order is measured yield/speed (live batch
// 2026-12-15): ChemistDirect supplied most local packs, Servaid's API is
// one fast request with maker/pack data, Healthwire titles carry
// strength+pack; DVago timed out under batch load and Naheed's robots.txt
// bars search, so both go last and are usually never reached.
const PHARMACY_ADAPTERS = [
  {
    name: 'chemistdirect', label: 'ChemistDirect',
    searchUrl: (q) => `https://chemistdirect.pk/search?q=${encodeURIComponent(q)}&type=product`,
    productPaths: [/^\/products\//],
  },
  {
    // Servaid's shop search is a JS shell; its public JSON API answers
    // /api/products?q= (robots.txt allows it). image_key 'prod-*' is a
    // real pack photo, 'gen-*' is a generic form icon — generic icons are
    // never offered as candidates (never guess).
    name: 'servaid', label: 'Servaid',
    searchUrl: (q) => `https://www.servaid.com.pk/api/products?q=${encodeURIComponent(q)}`,
    productPaths: [/^\/product\//],
    jsonApi: 'servaid',
  },
  {
    name: 'healthwire', label: 'Healthwire',
    searchUrl: (q) => `https://healthwire.pk/pharmacy/search?query=${encodeURIComponent(q)}`,
    productPaths: [/^\/pharmacy\/medicine\//],
  },
  {
    name: 'dvago', label: 'DVago',
    searchUrl: (q) => `https://www.dvago.pk/search?search=${encodeURIComponent(q)}`,
    productPaths: [/^\/p\//],
  },
  {
    // Live check 2026-12-15: Naheed's robots.txt disallows /catalogsearch/,
    // so this adapter honestly skips itself (robots_disallowed) and the
    // chain moves on; DDG still surfaces naheed.pk pack images. If Naheed
    // ever opens search to crawlers, this adapter starts working as-is.
    name: 'naheed', label: 'Naheed',
    searchUrl: (q) => `https://www.naheed.pk/catalogsearch/result/?q=${encodeURIComponent(q)}`,
    // Magento product slugs sit at the root; keep category-ish paths out.
    productPaths: [/^\/[a-z0-9][a-z0-9-]*$/],
    excludePaths: [/^\/(catalogsearch|customer|checkout|cart|wishlist|sales|newsletter|contacts|about|privacy|terms)/],
  },
];


// Search one pharmacy site: search page -> (JSON-LD ItemList candidates)
// and/or top product links -> product pages -> JSON-LD/OG image.
// `query` is the full product name; the site search itself uses the
// simplified distinctive-words query (full names return 0 results live).
// Candidates must carry every distinctive name word in title/slug —
// search pages pad results with unrelated recommendations (Healthwire
// offered Evion/Glucophage for Brufen/Panadol live).
// `scoreCandidate` (optional) lets the adapter stop fetching product
// pages as soon as one candidate is confident (>= 85): a confident
// ChemistDirect pack costs 2 requests, not search + 3 pages.
// Throws on hard failure (caller records + degrades); returns [] when the
// site simply has nothing. Robots-disallowed search = throw with code
// 'robots_disallowed' so the scan can report it honestly.
const CONFIDENT_SCORE = 85;
async function providerPharmacyAdapter(adapter, query, { maxProductPages = 3, scoreCandidate = null } = {}) {
  const searchUrl = adapter.searchUrl(adapterSearchQuery(query));
  if (!(await siteAllows(searchUrl))) {
    const e = new Error(`${adapter.label} robots.txt disallows its search page; skipped.`);
    e.code = 'robots_disallowed';
    throw e;
  }
  const distinctive = distinctiveNameTokens(query);
  const carriesName = (c) => {
    if (!distinctive.length) return true;
    const tokens = nameTokensOf(`${c.title || ''} ${c.source_url || ''}`);
    return distinctive.every((w) => tokens.includes(w)
      || (w.length > 2 && tokens.join(' ').includes(w)));
  };
  const confident = (list) => !!scoreCandidate
    && markSuspectImages(list).some((c) => scoreCandidate(c) >= CONFIDENT_SCORE);

  if (adapter.jsonApi === 'servaid') {
    const body = await fetchJson(searchUrl, {}, 10000);
    const strengthTokens = nameTokensOf(query).filter((t) => STRENGTH_TOKEN.test(t));
    const candidates = (body?.products || [])
      .filter((prod) => prod?.image_url && !String(prod.image_key || '').startsWith('gen-'))
      .map((prod) => {
        const sourceUrl = `https://www.servaid.com.pk/product/${
          String(prod.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${prod.id}`;
        return {
          // Maker + pack size are stated by the API; append them so
          // scoring/human review see brand and pack, not just the name.
          title: enrichTitle(prod.name, sourceUrl, [
            prod.maker || null,
            prod.pack_size ? `pack of ${prod.pack_size}` : null,
          ]),
          image_url: absolutize(prod.image_url, searchUrl),
          thumbnail_url: null,
          source_url: sourceUrl,
          provider: adapter.name,
          _rank: strengthTokens.some((t) => nameTokensOf(
            String(prod.name).replace(/(\d+(?:\.\d+)?)\s+(mg|mcg|ml|iu)\b/gi, '$1$2')).includes(t)) ? 1 : 0,
        };
      })
      .filter((c) => c.image_url && carriesName(c))
      .sort((a, b) => b._rank - a._rank)
      .slice(0, maxProductPages)
      .map(({ _rank, ...c }) => c);
    return markSuspectImages(candidates);
  }
  const { text: searchHtml, finalUrl } = await fetchText(searchUrl, {}, 10000);
  const candidates = [];
  // ItemList JSON-LD on the search page already carries name+image+url.
  for (const c of jsonLdProducts(searchHtml, finalUrl)) {
    const cand = { ...c, provider: adapter.name };
    if (carriesName(cand)) candidates.push(cand);
  }
  // DVago: search results ride in the Next.js payload (see above) —
  // an exact/confident hit there needs no product-page fetch at all.
  if (adapter.name === 'dvago') {
    for (const c of dvagoSearchCandidates(searchHtml, finalUrl)) {
      const cand = { ...c, provider: adapter.name };
      if (carriesName(cand) && !candidates.some((x) => x.source_url === cand.source_url)) {
        candidates.push(cand);
      }
    }
  }
  if (confident(candidates)) return markSuspectImages(candidates);
  const links = extractProductLinks(searchHtml, finalUrl, adapter.productPaths, query, maxProductPages)
    .filter((l) => !(adapter.excludePaths || []).some((p) => p.test(new URL(l).pathname)));
  for (const link of links) {
    if (candidates.some((c) => c.source_url === link)) continue;
    if (!(await siteAllows(link))) continue;
    try {
      const { text, finalUrl: productUrl } = await fetchText(link, {}, 8000);
      for (const c of pageCandidates(text, productUrl)) {
        const cand = { ...c, source_url: c.source_url || productUrl, provider: adapter.name };
        if (carriesName(cand)) candidates.push(cand);
      }
    } catch { /* one product page failing does not kill the adapter */ }
    if (confident(candidates)) break;
  }
  return markSuspectImages(candidates);
}

// ------------------------------------------------------------ barcode DBs
const OPEN_FACTS_HOSTS = [
  ['openfoodfacts', 'world.openfoodfacts.org'],
  ['openproductsfacts', 'world.openproductsfacts.org'],
  ['openbeautyfacts', 'world.openbeautyfacts.org'],
];

function isBarcodeLike(barcode) {
  return /^\d{8,14}$/.test(String(barcode || '').replace(/[\s-]/g, ''));
}

// Open Food/Products/Beauty Facts: official keyless API, exact barcode.
// Stops at the first family that knows the product with an image.
async function providerOpenFacts(barcode) {
  const code = String(barcode).replace(/[\s-]/g, '');
  for (const [name, host] of OPEN_FACTS_HOSTS) {
    try {
      const body = await fetchJson(
        `https://${host}/api/v2/product/${encodeURIComponent(code)}.json`
        + '?fields=product_name,brands,image_url,image_front_url');
      const p = body?.product;
      const image = p?.image_front_url || p?.image_url;
      if (body?.status === 1 && image) {
        return [{
          title: [p.brands, p.product_name].filter(Boolean).join(' ').slice(0, 512) || null,
          image_url: image,
          thumbnail_url: null,
          source_url: `https://${host}/product/${encodeURIComponent(code)}`,
          provider: name,
          score_floor: 90,
          extra_reasons: ['barcode_exact_match'],
        }];
      }
    } catch (e) {
      if (e.status !== 404) throw e; // 404 = not in this family, try next
    }
  }
  return [];
}

// UPCitemdb free trial (no signup; ~100 lookups/day/IP): exact barcode.
async function providerUpcItemDb(barcode) {
  const code = String(barcode).replace(/[\s-]/g, '');
  const body = await fetchJson(
    `https://api.upcitemdb.com/prod/trial/lookup?upc=${encodeURIComponent(code)}`);
  const out = [];
  for (const item of body?.items || []) {
    for (const image of item.images || []) {
      if (!/^https?:\/\//i.test(String(image))) continue;
      out.push({
        title: [item.brand, item.title].filter(Boolean).join(' ').slice(0, 512) || null,
        image_url: String(image),
        thumbnail_url: null,
        source_url: `https://www.upcitemdb.com/upc/${encodeURIComponent(code)}`,
        provider: 'upcitemdb',
        score_floor: 90,
        extra_reasons: ['barcode_exact_match'],
      });
    }
  }
  return out;
}

// --------------------------------------------------------------- Wikimedia
// Brand logos: Wikipedia page image first (usually the logo), then
// Wikimedia Commons file search for "<brand> logo".
async function providerWikimedia(entity) {
  const out = [];
  const name = String(entity.name || '').trim();
  if (!name) return out;
  try {
    const body = await fetchJson('https://en.wikipedia.org/w/api.php?action=query'
      + `&titles=${encodeURIComponent(name)}&prop=pageimages`
      + '&piprop=original|thumbnail&pithumbsize=600&format=json&redirects=1');
    for (const page of Object.values(body?.query?.pages || {})) {
      const image = page?.original?.source || page?.thumbnail?.source;
      if (image && page.pageid) {
        out.push({
          title: `${page.title || name} logo`,
          image_url: image,
          thumbnail_url: page.thumbnail?.source || null,
          source_url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(page.title || name).replace(/ /g, '_'))}`,
          provider: 'wikimedia',
          extra_reasons: ['wikimedia_logo'],
        });
      }
    }
  } catch { /* Commons below may still answer */ }

  const body = await fetchJson('https://commons.wikimedia.org/w/api.php?action=query'
    + `&generator=search&gsrsearch=${encodeURIComponent(`${name} logo`)}`
    + '&gsrnamespace=6&gsrlimit=10&prop=imageinfo'
    + '&iiprop=url|mime&iiurlwidth=600&format=json');
  const nameWords = name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  for (const page of Object.values(body?.query?.pages || {})) {
    const info = page?.imageinfo?.[0];
    if (!info?.url) continue;
    if (!/^image\/(png|jpeg|svg\+xml|webp|gif)$/.test(info.mime || '')) continue;
    const title = String(page.title || '').replace(/^File:/, '');
    const titleLower = title.toLowerCase();
    if (!nameWords.some((w) => titleLower.includes(w))) continue;
    out.push({
      title: title.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').slice(0, 512),
      image_url: info.thumburl || info.url,
      thumbnail_url: info.thumburl || null,
      source_url: info.descriptionurl || null,
      provider: 'wikimedia',
      extra_reasons: ['wikimedia_logo'],
    });
  }
  return out.slice(0, 6);
}

// ------------------------------------------------------------ DuckDuckGo
// Restored i.js provider (proven live 2026-12-14: 20/20 medicines).
// Unofficial endpoint: vqd token from the HTML page, then i.js JSON.
// One retry on 403 (rate-limit bursts); pacing does the rest.
// DuckDuckGo circuit breaker: live 2026-12-15 DDG hung for 15s on 18/20
// products (rate-limit/egress), and dual-source doubles DDG queries, so
// a dead DDG must degrade fast instead of adding ~60s per product.
// After 3 consecutive timeouts DDG is skipped for 60s (recorded as a
// provider error, pharmacy/Gemini candidates still show).
let ddgConsecutiveTimeouts = 0;
let ddgCircuitUntil = 0;
const DDG_TIMEOUT_MS = 8000;
async function providerDuckDuckGo(query, limit = 12, providerName = 'duckduckgo') {
  if (Date.now() < ddgCircuitUntil) {
    const e = new Error('DuckDuckGo is timing out right now; skipped for this scan (pharmacy/Gemini results still shown).');
    e.code = 'duckduckgo_unavailable';
    throw e;
  }
  const pageUrl = `https://duckduckgo.com/?q=${encodeURIComponent(query)}&iax=images&ia=images`;
  const attempt = async () => {
    const { text } = await fetchText(pageUrl, {}, DDG_TIMEOUT_MS);
    const m = /vqd=["']?([\d-]+)["']?/.exec(text) || /vqd=([\d-]+)&/.exec(text);
    if (!m) {
      const e = new Error('DuckDuckGo did not return a search token (bot check?).');
      e.code = 'duckduckgo_blocked';
      throw e;
    }
    const params = new URLSearchParams({
      l: 'us-en', o: 'json', q: query, vqd: m[1], f: ',,,', p: '1',
    });
    const body = await fetchJson(`https://duckduckgo.com/i.js?${params}`, {
      headers: { Referer: pageUrl },
    }, DDG_TIMEOUT_MS);
    return (body?.results || [])
      .filter((r) => r?.image && /^https?:\/\//i.test(String(r.image)))
      .slice(0, limit)
      .map((r) => ({
        title: r.title ? String(r.title).slice(0, 512) : null,
        image_url: String(r.image),
        thumbnail_url: r.thumbnail ? String(r.thumbnail) : null,
        source_url: r.url && /^https?:\/\//i.test(String(r.url)) ? String(r.url) : null,
        // 'duckduckgo' for the base query; 'gemini_query_duckduckgo' when
        // Gemini wrote the query but DuckDuckGo fetched the images — the
        // label must never claim Gemini returned the image itself.
        provider: providerName,
      }));
  };
  try {
    const results = await attempt();
    ddgConsecutiveTimeouts = 0;
    return results;
  } catch (e) {
    if (e.status === 403 || e.code === 'duckduckgo_blocked') {
      await sleep(Math.max(paceMs, 1000));
      return attempt(); // exactly one retry, then degrade
    }
    if (e.name === 'AbortError' || e.code === 20 || /aborted/i.test(e.message || '')) {
      ddgConsecutiveTimeouts += 1;
      if (ddgConsecutiveTimeouts >= 3) ddgCircuitUntil = Date.now() + 60000;
      const err = new Error('DuckDuckGo timed out; skipped (pharmacy/Gemini results still shown).');
      err.code = 'duckduckgo_timeout';
      throw err;
    }
    throw e;
  }
}

// ------------------------------------------------------------------- chain
function dedupeKey(candidate) {
  const raw = String(candidate.image_url || '');
  try {
    const u = new URL(raw);
    return `${u.hostname.toLowerCase()}${decodeURIComponent(u.pathname).toLowerCase()}`;
  } catch {
    return raw.toLowerCase(); // local cache paths etc.
  }
}

// Dedupe by image identity, keeping the earliest (highest-priority
// provider) copy — its provider name is the provenance that survives.
function dedupeCandidates(candidates) {
  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    if (!c?.image_url) continue;
    const key = dedupeKey(c);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

// Independent source family of a provider name, for agreement scoring.
// A Gemini-written query fetched by DuckDuckGo is still DuckDuckGo
// evidence — it must NOT count as a second independent source agreeing
// with plain DuckDuckGo. Pharmacy adapters are one family each (two
// pharmacies showing the same pack IS independent agreement).
function sourceFamily(provider) {
  const p = String(provider || '').toLowerCase();
  if (p === 'gemini_query_duckduckgo' || p === 'duckduckgo') return 'duckduckgo';
  return p || 'unknown';
}

function sourcePageKey(candidate) {
  try {
    const u = new URL(candidate.source_url || '');
    return `${u.hostname.toLowerCase()}${decodeURIComponent(u.pathname).replace(/\/$/, '').toLowerCase()}`;
  } catch { return null; }
}

// Merge duplicates across providers instead of dropping them: the same
// image (or same product page) found by independent sources keeps every
// provenance, and imageFinder.scoreCandidate adds an agreement boost.
// Union-find over image identity + source-page identity.
function mergeCandidates(candidates) {
  const list = (candidates || []).filter((c) => c?.image_url);
  const parent = list.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => { parent[find(a)] = find(b); };
  const byImage = new Map();
  const byPage = new Map();
  list.forEach((c, i) => {
    const ik = dedupeKey(c);
    if (byImage.has(ik)) union(i, byImage.get(ik)); else byImage.set(ik, i);
    const pk = sourcePageKey(c);
    if (pk) {
      if (byPage.has(pk)) union(i, byPage.get(pk)); else byPage.set(pk, i);
    }
  });
  const groups = new Map();
  list.forEach((c, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(c);
  });
  return [...groups.values()].map((group) => {
    // Earliest copy is the highest-priority provider's; keep its fields,
    // fill gaps (thumbnail/title/source) from the others.
    const base = { ...group[0] };
    for (const c of group.slice(1)) {
      if (!base.thumbnail_url && c.thumbnail_url) base.thumbnail_url = c.thumbnail_url;
      if (!base.title && c.title) base.title = c.title;
      if (!base.source_url && c.source_url) base.source_url = c.source_url;
      if (!base.barcode && c.barcode) base.barcode = c.barcode;
      if (c.generic_image_filename) base.generic_image_filename = true;
      if (c.image_reused) base.image_reused = true;
      base.score_floor = Math.max(base.score_floor || 0, c.score_floor || 0) || undefined;
    }
    const providers = [...new Set(group.map((c) => String(c.provider || 'unknown').toLowerCase()))];
    const families = [...new Set(providers.map(sourceFamily))];
    base.source_providers = providers;
    base.source_families = families;
    base.agreement_count = families.length;
    base.provider = providers.join('+');
    const reasons = new Set(base.extra_reasons || []);
    for (const c of group) for (const r of c.extra_reasons || []) reasons.add(r);
    for (const p of providers) reasons.add(`found_by_${p}`);
    if (families.length >= 2) reasons.add('dual_source_agreement');
    if (families.length >= 3) reasons.add('multi_source_agreement');
    base.extra_reasons = [...reasons];
    return base;
  });
}

// Confident enough to stop walking the chain? A single exact local
// pharmacy pack floors at 85 (imageFinder.scoreCandidate) and stops the
// walk — no more adapters, no Google, no DuckDuckGo for that product.
function chainSatisfied(scored) {
  if (!scored.length) return false;
  const best = Math.max(...scored.map((c) => c._score ?? 0));
  return best >= CONFIDENT_SCORE || (best >= 75 && scored.length >= 3);
}

// Run the dual-source chain for one entity.
//   entity: { entity_type, name, brand_name, formulation, pack_size, barcode }
//   query:  search text (buildQuery output)
//   settings: image finder settings (max_results; google key/cx optional)
//   score:  (candidate) => { score, ... } from imageFinder.scoreCandidate
//   cacheCandidates: () => Promise<candidate[]> approved-cache lookup
//   geminiQueries: optional () => Promise<{queries:[...]}|string[]> —
//                 Gemini-written search queries (imageFinder supplies
//                 this only when a Cube Gemini key is configured).
//                 Gemini never supplies image URLs (it cannot on this
//                 model); its queries are fetched through DuckDuckGo and
//                 labelled gemini_query_duckduckgo.
//   googleSearch: optional () => Promise<candidate[]> — called ONLY when
//                 settings carry a key+cx; candidates must carry
//                 provider:'google' (imageFinder supplies this).
// Returns { candidates (merged/deduped, capped, each with .provider,
//           .source_providers, .agreement_count),
//           providers_tried, provider_errors, gemini_queries }
async function runChain({ entity, query, settings, score, cacheCandidates, geminiQueries, googleSearch }) {
  const maxResults = Math.min(50, Math.max(1, settings?.image_finder_max_results || 12));
  let collected = [];
  const providersTried = [];
  const providerErrors = [];
  let geminiQueryList = [];

  const rescore = (c) => {
    const scored = score ? score(c) : { score: 0 };
    return { ...c, _score: Math.max(scored.score || 0, c.score_floor || 0) };
  };
  // Merge, never drop: a duplicate from another source is agreement
  // evidence, so re-merge the whole pool and re-score (agreement boost).
  const consider = (list) => {
    if (!list?.length) return;
    collected = mergeCandidates([...collected, ...list]).map(rescore);
  };
  const step = async (name, fn) => {
    providersTried.push(name);
    try {
      consider(await fn());
      step.lastError = null;
    } catch (e) {
      step.lastError = e;
      providerErrors.push({ provider: name, code: e.code || null, message: e.message });
    }
    return chainSatisfied(collected);
  };
  const identityMatch = () => collected.some((c) => (c.extra_reasons || [])
    .some((r) => r === 'barcode_exact_match' || r.startsWith('cache_same_')));

  // 1. Approved cache (same barcode / normalised name+brand+strength).
  // Identity match short-circuits: a human already approved this image.
  if (cacheCandidates) { await step('cache', cacheCandidates); if (identityMatch()) return finish(); }
  // 2. Barcode databases (products with a real EAN/UPC only).
  if (entity.entity_type === 'product' && isBarcodeLike(entity.barcode)) {
    await step('openfacts', () => providerOpenFacts(entity.barcode));
    if (identityMatch()) return finish();
    await step('upcitemdb', () => providerUpcItemDb(entity.barcode));
    if (identityMatch()) return finish();
  }
  // 3. Brand logos from Wikimedia (dual-source steps still follow).
  if (entity.entity_type === 'brand') {
    await step('wikimedia', () => providerWikimedia(entity));
  }
  // 4. Pakistani pharmacy adapters (products: local pack images). Stop
  // walking adapters once a confident local pack exists — but do NOT
  // stop the chain: DuckDuckGo + Gemini still run for agreement.
  if (entity.entity_type === 'product') {
    for (const adapter of PHARMACY_ADAPTERS) {
      const satisfied = await step(adapter.name, () => providerPharmacyAdapter(adapter, entity.name, {
        scoreCandidate: score
          ? (c) => Math.max(score(c).score || 0, c.score_floor || 0)
          : null,
      }));
      if (satisfied) break;
    }
  }
  // 5. Gemini-written queries (only when a Cube Gemini key exists).
  // Failure degrades to base-query DuckDuckGo; it never fails the scan.
  if (geminiQueries) {
    providersTried.push('gemini');
    try {
      const out = await geminiQueries();
      const list = Array.isArray(out) ? out : (out?.queries || []);
      const seen = new Set([String(query || '').trim().toLowerCase()]);
      for (const q of list) {
        const clean = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 256);
        if (!clean || seen.has(clean.toLowerCase())) continue;
        seen.add(clean.toLowerCase());
        geminiQueryList.push(clean);
        if (geminiQueryList.length >= 2) break;
      }
    } catch (e) {
      providerErrors.push({ provider: 'gemini', code: e.code || null, message: e.message });
    }
  }
  // 6. DuckDuckGo ALWAYS: base query, plus the best Gemini query when
  // Gemini supplied one. Limits keep DDG from crowding local packs out
  // of the capped review set while still giving agreement a chance.
  const bestSoFar = collected.length
    ? Math.max(...collected.map((c) => c._score ?? 0)) : 0;
  const ddgLimit = bestSoFar >= 60 ? Math.min(8, maxResults) : maxResults;
  await step('duckduckgo', () => providerDuckDuckGo(query, ddgLimit));
  // If DuckDuckGo just timed out, the Gemini-query fetch to the same
  // host will too — skip it and say so, instead of doubling the wait.
  if (geminiQueryList.length && step.lastError
    && ['duckduckgo_timeout', 'duckduckgo_unavailable'].includes(step.lastError.code)) {
    providersTried.push('gemini_query_duckduckgo');
    providerErrors.push({
      provider: 'gemini_query_duckduckgo', code: 'duckduckgo_timeout',
      message: 'Gemini query not fetched: DuckDuckGo is timing out right now.',
    });
  } else if (geminiQueryList.length) {
    await step('gemini_query_duckduckgo',
      () => providerDuckDuckGo(geminiQueryList[0], Math.min(8, maxResults), 'gemini_query_duckduckgo'));
  }
  // 7. Google API — optional, only when key+cx are already configured.
  if (googleSearch && settings?.image_finder_api_key && settings?.image_finder_google_cx) {
    await step('google', googleSearch);
  }
  return finish();

  function finish() {
    // Cap with provider diversity: DDG returns many at once and must not
    // crowd the local pharmacy pack images out of the review set.
    // Round-robin by first source provider, best score first per provider.
    // Agreement candidates (found by 2+ sources) are always kept.
    const byProvider = new Map();
    for (const c of collected) {
      const key = (c.source_providers || [c.provider])[0] || 'unknown';
      if (!byProvider.has(key)) byProvider.set(key, []);
      byProvider.get(key).push(c);
    }
    for (const list of byProvider.values()) list.sort((a, b) => (b._score || 0) - (a._score || 0));
    const selected = [];
    const keep = (c) => { if (c && !selected.includes(c) && selected.length < maxResults) selected.push(c); };
    for (const c of [...collected].sort((a, b) => (b._score || 0) - (a._score || 0))) {
      if ((c.agreement_count || 1) >= 2) keep(c);
    }
    let round = 0;
    while (selected.length < maxResults) {
      let progressed = false;
      for (const list of byProvider.values()) {
        if (list[round] && selected.length < maxResults) {
          keep(list[round]);
          progressed = true;
        }
      }
      if (!progressed) break;
      round++;
    }
    const candidates = selected
      .sort((a, b) => (b._score || 0) - (a._score || 0))
      .map(({ _score, ...c }) => c);
    return {
      candidates, providers_tried: providersTried, provider_errors: providerErrors,
      gemini_queries: geminiQueryList,
    };
  }
}

module.exports = {
  USER_AGENT,
  PHARMACY_ADAPTERS,
  setFetchForTests, setPacingForTests, resetProviderStateForTests,
  pacedFetch, fetchWithTimeout,
  parseRobots, robotsAllows, siteAllows,
  extractJsonLd, jsonLdProducts, ogCandidate, pageCandidates, extractProductLinks,
  dvagoSearchCandidates, dawaaiSearchCandidates, DAWAAI_ADAPTER, providerDawaai,
  providerPharmacyAdapter, providerOpenFacts, providerUpcItemDb,
  providerWikimedia, providerDuckDuckGo,
  CONFIDENT_SCORE, distinctiveNameTokens, adapterSearchQuery,
  slugFacts, descriptionFacts, enrichTitle, markSuspectImages,
  isBarcodeLike, dedupeCandidates, dedupeKey, mergeCandidates, sourceFamily,
  chainSatisfied, runChain,
};

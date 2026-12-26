// AI Image Finder helpers — pure functions, unit-tested.
//
// Backend contract (server/src/routes/imageFinder.js):
//   GET  /api/image-finder/queue?type=all|product|brand&search=&per_page=
//        -> { data: [{ entity_type, id, name, brand_name, formulation,
//             pack_size, barcode, pending_candidates, best_score }], total }
//   POST /api/image-finder/search { entity_type, entity_id }
//        -> { entity, query, provider, providers_tried, provider_errors,
//             candidates, message }
//   GET  /api/image-finder/google-assist?entity_type=&entity_id=
//        -> { entity, query, url }  (Google Images URL for the USER to open)
//   POST /api/image-finder/manual-candidate { entity_type, entity_id, image_url }
//        -> { candidate (provider 'manual_google', pending), existing, message }
//   POST /api/image-finder/batch/next -> { items: [{ entity, candidates,
//             providers_tried, provider_errors, no_image_found, ... }], progress }
//   GET  /api/image-finder/candidates?entity_type=&entity_id=&status=pending
//        -> { data: [candidate] }
//   POST /api/image-finder/candidates/:id/approve { confirm_low_confidence }
//   POST /api/image-finder/candidates/:id/reject | /skip
//   GET  /api/image-finder/settings
//        -> { image_finder_enabled, image_finder_provider ('chain' default |
//             'google'), image_finder_google_cx, image_finder_max_results,
//             image_finder_trusted_domains, has_api_key, google_configured,
//             configured }
//   PUT  /api/image-finder/settings { image_finder_* }  (API key write-only:
//        omitted = keep stored key, "" = clear it, never sent back out)
//
// Candidate: { id, title, image_url, thumbnail_url, source_url,
//   source_domain, provider, score (0-100), confidence, low_confidence,
//   score_reasons: [codes], status, requires_approval: true,
//   ai_verdict?, ai_explanation?, ai_checked? }  (agent fields optional —
//   the UI shows the agent badge/reason only when present)
//
// Safety rule baked into the UI: an image is only ever applied when a person
// clicks Approve on one candidate for one item. Sole exception (Malik,
// 2026-12-26): the two-source (DVago + Dawaai) single-go fill auto-applies
// proven EXACT matches only (server-side gate, never claimed 100%);
// wrong strength/variant/disagreement/not-found wait in one review list
// below and are never pre-ticked.

// Matches backend thresholds (LOW_CONFIDENCE_BELOW 50, HIGH_CONFIDENCE_FROM 75).
export const LOW_CONFIDENCE_THRESHOLD = 0.5;
export const HIGH_CONFIDENCE_THRESHOLD = 0.75;

// NO-API CHAIN BY DEFAULT (Malik, 2026-12-15): no key, no signup, no setup.
// 'chain' walks the free sources below and degrades per source; Google
// Custom Search is OPTIONAL — inside the chain it runs only when a key+cx
// happen to be configured, and 'google' alone is an explicit opt-in.
export const PROVIDERS = [
  {
    value: "chain",
    label: "No-API chain (default — no key needed)",
    needs_key: false,
    needs_cx: false,
    needs_endpoint: false,
    note: "Free sources in order, no API key, no signup. Google is added inside the chain only if you have already configured a key + cx — never required.",
  },
  {
    value: "google",
    label: "Google Images only (optional — needs key + cx)",
    needs_key: true,
    needs_cx: true,
    needs_endpoint: false,
    note: "Searches Google Images only via the Custom Search API. Needs a Google API key and a Programmable Search Engine ID (cx) with Image search turned ON.",
  },
];

// The chain, in the order the backend walks it (imageFinderProviders.js).
// Shown in Settings so the user can see exactly where pictures come from.
export const CHAIN_SOURCES = [
  { step: "1", label: "Your approved images", detail: "An image you already approved for the same barcode or same name + brand + strength is reused first." },
  { step: "2", label: "Barcode databases", detail: "Open Food / Products / Beauty Facts and UPCitemdb — only when the product has a real barcode. Exact product, free, no key." },
  { step: "3", label: "Wikimedia logos (brands)", detail: "Brand logos from Wikipedia / Wikimedia Commons." },
  { step: "4", label: "Pakistani pharmacy sites (products)", detail: "ChemistDirect, Servaid, Healthwire, DVago, Dawaai, Naheed — local Pakistani pack photos. A site that blocks or fails is skipped, never fatal." },
  { step: "5", label: "Gemini + DuckDuckGo (both, always)", detail: "Gemini cannot return image URLs itself, so Gemini writes the best search queries and DuckDuckGo fetches images for BOTH the standard query and Gemini's query. The same image found by independent sources is merged and scored higher (source agreement). Gemini then checks the top packs by reading the pack text. Needs the Cube Gemini key; without it DuckDuckGo still runs alone." },
  { step: "6", label: "Google Images (only if configured)", detail: "Runs inside the chain only when a Google API key + cx are already saved below. No key = this step is simply skipped." },
  { step: "7", label: "Manual Google pick + name placeholder", detail: "Every card has a Google Images button you open yourself and a box to paste the image URL you picked. If nothing is found at all, the black name placeholder (white text) is offered instead." },
];

// Per-candidate provider -> badge label. Every candidate carries its OWN
// provider from the backend; the badge is that provenance, not the scan's.
export const PROVIDER_LABELS = {
  cache: "Your approved image",
  openfacts: "Barcode database",
  openfoodfacts: "Open Food Facts",
  openproductsfacts: "Open Products Facts",
  openbeautyfacts: "Open Beauty Facts",
  upcitemdb: "UPCitemdb (barcode)",
  wikimedia: "Wikimedia logo",
  dvago: "DVago",
  dawaai: "Dawaai",
  naheed: "Naheed",
  servaid: "Servaid",
  chemistdirect: "ChemistDirect",
  healthwire: "Healthwire",
  google: "Google Images",
  duckduckgo: "DuckDuckGo",
  gemini: "Gemini queries",
  gemini_query_duckduckgo: "Gemini query → DuckDuckGo",
  manual_google: "Manual Google pick",
  placeholder: "Name placeholder",
};

export function providerLabel(provider) {
  const key = String(provider || "").toLowerCase();
  if (!key) return "Unknown source";
  // Merged dual-source provenance: "chemistdirect+duckduckgo" etc.
  return key.split("+").filter(Boolean)
    .map((part) => PROVIDER_LABELS[part] || part.replace(/_/g, " "))
    .join(" + ");
}

const truthy = (v, dflt) =>
  v === undefined || v === null
    ? dflt
    : v === true || v === 1 || v === "1" || String(v).toLowerCase() === "true";

/** Normalise a score that may arrive as 0–1 or 0–100 into 0–1 (or null). */
export function normalizeScore(score) {
  if (score === null || score === undefined || score === "") return null;
  const n = Number(score);
  if (!Number.isFinite(n)) return null;
  const scaled = n > 1 ? n / 100 : n;
  return Math.min(1, Math.max(0, scaled));
}

export function scorePercent(score) {
  const s = normalizeScore(score);
  return s === null ? null : Math.round(s * 100);
}

/** 'high' | 'medium' | 'low' | 'unknown' */
export function scoreBand(score) {
  const s = normalizeScore(score);
  if (s === null) return "unknown";
  if (s >= HIGH_CONFIDENCE_THRESHOLD) return "high";
  if (s >= LOW_CONFIDENCE_THRESHOLD) return "medium";
  return "low";
}

export function isLowConfidence(score) {
  return scoreBand(score) === "low";
}

const REASON_LABELS = {
  exact_name_match: "Product name matches exactly",
  all_name_words_match: "All name words match",
  name_mostly_missing: "Most of the name is missing — likely a different product",
  brand_match: "Brand matches",
  brand_missing_or_different: "Brand missing or different in the image title",
  brand_entity: "Brand logo search",
  strength_match: "Strength matches (e.g. 500mg)",
  strength_mismatch: "Strength differs — check carefully, this may be another variant",
  pack_size_match: "Pack size matches",
  pack_size_mismatch: "Pack size differs from your product",
  pack_size_unverified: "Pack size not visible in the title",
  formulation_match: "Form matches (tablet / syrup / etc.)",
  formulation_mismatch: "Form differs (e.g. syrup vs tablets)",
  trusted_source: "From a trusted manufacturer / pharmacy source",
  untrusted_source: "From a marketplace / social source — anyone can upload there",
  unknown_source: "Source is not a known trusted site",
  non_https_image: "Image is not served over HTTPS",
  barcode_exact_match: "Exact barcode match in a product database",
  cache_same_barcode: "Same barcode as an image you already approved",
  cache_same_name_brand_strength: "Same name, brand and strength as an image you already approved",
  wikimedia_logo: "Logo from Wikimedia / Wikipedia",
  manual_google_pick: "You picked this image yourself on Google Images",
  local_pharmacy_exact_match: "Exact product listing at a trusted Pakistani pharmacy",
  brand_not_listed_local_pharmacy: "Pharmacy listing does not name the manufacturer",
  generic_image_filename: "Image looks like a generic upload — check the pack carefully",
  image_reused_across_listings: "Same image is reused for other listings — check the pack carefully",
  dual_source_agreement: "Same image found by 2 independent sources — stronger match",
  multi_source_agreement: "Same image found by 3+ independent sources — stronger match",
  found_by_duckduckgo: "Found via DuckDuckGo",
  found_by_gemini_query_duckduckgo: "Found via a Gemini-written query on DuckDuckGo",
  found_by_chemistdirect: "Found at ChemistDirect",
  found_by_servaid: "Found at Servaid",
  found_by_healthwire: "Found at Healthwire",
  found_by_dvago: "Found at DVago",
  found_by_dawaai: "Found at Dawaai",
  found_by_naheed: "Found at Naheed",
  found_by_google: "Found via Google Images",
  found_by_wikimedia: "Found via Wikimedia",
  found_by_cache: "From your approved images",
};

/** Turn a backend score-reason code into readable text. */
export function humanizeReason(code) {
  const partial = /^partial_name_match_(\d+)_of_(\d+)$/.exec(String(code || ""));
  if (partial) return `Name partly matches (${partial[1]} of ${partial[2]} words)`;
  return REASON_LABELS[code] || String(code || "").replace(/_/g, " ");
}

export function normalizeQueueItem(raw = {}) {
  const type = (raw.entity_type || raw.type) === "brand" ? "brand" : "product";
  return {
    key: `${type}:${raw.id}`,
    type,
    id: raw.id,
    name: raw.name || "(unnamed)",
    brandName: type === "brand" ? "" : raw.brand_name || raw.brand?.name || "",
    categoryName: raw.category_name || raw.category?.name || "",
    formulation: raw.formulation || raw.generic_name || "",
    packSize: raw.pack_size ?? "",
    barcode: raw.barcode || "",
    productCode: raw.product_code || raw.code || "",
    currentImageUrl: raw.current_image_url || raw.image_url || raw.image || "",
    candidateCount: Number(raw.pending_candidates ?? raw.candidate_count ?? 0) || 0,
    bestScore: normalizeScore(raw.best_score),
  };
}


// ------------------------------------------------------- agent verdict
// Optional per-candidate agent check (backend may add these fields; older
// payloads simply lack them and the UI shows nothing extra):
//   ai_verdict     e.g. "match" | "mismatch" | "uncertain" (free-form ok)
//   ai_explanation short human reason from the agent
//   ai_checked     true/1, or an ISO timestamp of when it was checked
const AI_POSITIVE = new Set(["match", "matched", "correct", "verified", "approve",
  "approved", "yes", "true", "good", "exact", "exact_match", "same", "same_product"]);
const AI_NEGATIVE = new Set(["mismatch", "no_match", "not_match", "wrong",
  "incorrect", "reject", "rejected", "no", "false", "bad", "different",
  "different_product", "not_same"]);
const AI_UNCERTAIN = new Set(["uncertain", "unsure", "maybe", "unclear",
  "partial", "partial_match", "possible", "possible_match", "unknown"]);

/**
 * Normalise the optional agent fields on a raw candidate.
 * Returns { aiVerdict, aiVerdictLabel, aiVerdictTone, aiExplanation,
 * aiChecked, aiCheckedAt } — all empty/false when the backend sent none,
 * so callers can render conditionally without special-casing.
 * Tone: "positive" | "negative" | "uncertain" | "neutral" | "" (absent).
 */
export function normalizeAiVerdict(raw = {}) {
  const verdictRaw = raw.ai_verdict ?? raw.aiVerdict ?? "";
  const verdict = String(verdictRaw || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  const explanation = String(raw.ai_explanation ?? raw.aiExplanation ?? "").trim();
  const checkedRaw = raw.ai_checked ?? raw.aiChecked;
  const checkedAt = typeof checkedRaw === "string" && /\d{4}-\d{2}-\d{2}/.test(checkedRaw)
    ? checkedRaw : "";
  const aiChecked = Boolean(checkedAt) || truthy(checkedRaw, false) || Boolean(verdict);
  if (!verdict && !explanation && !aiChecked) {
    return { aiVerdict: "", aiVerdictLabel: "", aiVerdictTone: "",
             aiExplanation: "", aiChecked: false, aiCheckedAt: "" };
  }
  let tone = "neutral";
  let label = verdict ? verdict.replace(/_/g, " ") : "checked";
  if (AI_POSITIVE.has(verdict)) { tone = "positive"; label = "match"; }
  else if (AI_NEGATIVE.has(verdict)) { tone = "negative"; label = "mismatch"; }
  else if (AI_UNCERTAIN.has(verdict)) { tone = "uncertain"; label = "uncertain"; }
  label = label.charAt(0).toUpperCase() + label.slice(1);
  return {
    aiVerdict: verdict,
    aiVerdictLabel: `Agent: ${label}`,
    aiVerdictTone: tone,
    aiExplanation: explanation,
    aiChecked,
    aiCheckedAt: checkedAt,
  };
}

/** True when the agent explicitly says this image is the wrong product. */
export function isAiMismatch(candidate) {
  return candidate?.aiVerdictTone === "negative";
}

export function normalizeCandidate(raw = {}, index = 0) {
  const rawReasons = Array.isArray(raw.score_reasons)
    ? raw.score_reasons
    : Array.isArray(raw.reasons)
      ? raw.reasons
      : raw.reason
        ? [raw.reason]
        : [];
  return {
    id: raw.id ?? raw.candidate_id ?? `candidate-${index}`,
    imageUrl: raw.image_url || raw.url || raw.image || "",
    thumbnailUrl: raw.thumbnail_url || raw.thumbnail || raw.image_url || raw.url || "",
    sourceUrl: raw.source_url || raw.page_url || raw.link || "",
    sourceName: raw.source_domain || raw.source_name || raw.source || hostOf(raw.source_url || ""),
    provider: String(raw.provider || "").toLowerCase(),
    providerLabel: providerLabel(raw.provider),
    sourceProviders: Array.isArray(raw.source_providers) && raw.source_providers.length
      ? raw.source_providers.map((x) => String(x).toLowerCase())
      : String(raw.provider || "").toLowerCase().split("+").filter(Boolean),
    agreementCount: Number(raw.agreement_count) || 1,
    title: raw.title || "",
    score: normalizeScore(raw.score ?? raw.confidence_score),
    confidence: raw.confidence || "",
    lowConfidence: truthy(raw.low_confidence, false),
    reasons: rawReasons.filter(Boolean).map(humanizeReason),
    ...normalizeAiVerdict(raw),
    width: raw.width || null,
    height: raw.height || null,
  };
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * Sort candidates best-first: an agent "match" outranks score alone and an
 * agent "mismatch" sinks below everything (it stays reachable via Next,
 * never pre-ticked). Without agent fields this is plain score order,
 * unscored last, original order kept on ties.
 */
export function sortCandidates(candidates = []) {
  const tier = (c) => (c?.aiVerdictTone === "positive" ? 0
    : c?.aiVerdictTone === "negative" ? 2 : 1);
  return [...candidates].sort((a, b) => {
    if (tier(a) !== tier(b)) return tier(a) - tier(b);
    if (a.score === null && b.score === null) return 0;
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return b.score - a.score;
  });
}

export function parseImageFinderSettings(data = {}) {
  // Default is the no-API chain; 'google' survives only as an explicit
  // choice (legacy/unknown values fall back to the chain, like the backend).
  const provider = data.image_finder_provider === "google" ? "google" : "chain";
  return {
    enabled: truthy(data.image_finder_enabled ?? data.enabled, false),
    provider,
    googleCx: data.image_finder_google_cx || "",
    endpoint: "",
    maxResults: Number(data.image_finder_max_results) || 12,
    trustedDomains: data.image_finder_trusted_domains || "",
    hasApiKey: truthy(data.has_api_key, false),
    googleConfigured: truthy(data.google_configured, false),
    configured: truthy(data.configured, false),
    providers: PROVIDERS,
  };
}

/** True only for the explicit Google-only provider — the chain needs no key. */
export function settingsNeedsGoogleKey(settings) {
  return settings?.provider === "google";
}

export function providerMeta(settings) {
  return PROVIDERS.find((p) => p.value === settings?.provider) || PROVIDERS[0];
}

/**
 * Build the settings PUT payload. A blank key field means "keep the stored
 * key" — it is omitted entirely; clearing sends "" explicitly (backend
 * treats "" as clear, undefined as keep).
 */
export function buildSettingsPayload({ enabled, provider, maxResults, apiKey, clearApiKey, googleCx }) {
  const payload = {
    image_finder_enabled: enabled ? 1 : 0,
    image_finder_provider: provider === "google" ? "google" : "chain",
    image_finder_google_cx: (googleCx || "").trim(),
    image_finder_max_results: Number(maxResults) || 12,
  };
  const key = (apiKey || "").trim();
  if (clearApiKey) payload.image_finder_api_key = "";
  else if (key) payload.image_finder_api_key = key;
  return payload;
}

/** Detail rows shown side-by-side against a candidate image. */
export function itemDetailRows(item) {
  if (!item) return [];
  const rows = [
    ["Type", item.type === "brand" ? "Brand logo" : "Product"],
    ["Name", item.name],
  ];
  if (item.type === "product") {
    if (item.brandName) rows.push(["Brand", item.brandName]);
    if (item.formulation) rows.push(["Formula / generic", item.formulation]);
    if (item.categoryName) rows.push(["Category", item.categoryName]);
    if (item.packSize !== "" && item.packSize !== null) rows.push(["Pack size", String(item.packSize)]);
    if (item.barcode) rows.push(["Barcode", item.barcode]);
    if (item.productCode) rows.push(["Product code", item.productCode]);
  } else if (item.categoryName) {
    rows.push(["Category", item.categoryName]);
  }
  return rows;
}

// ------------------------------------------------------------- batch mode
export const BATCH_SIZE = 20;

/**
 * A card is pre-ticked only when it has a candidate that is NOT low
 * confidence and the agent has not flagged it as a mismatch.
 */
export function defaultBatchChecked(candidate) {
  return Boolean(candidate) && !candidate.lowConfidence
    && !isLowConfidence(candidate.score) && !isAiMismatch(candidate)
    && candidate.aiVerdictTone !== "uncertain";
}

export function normalizeBatchItem(raw = {}) {
  const item = normalizeQueueItem(raw.entity || raw);
  const candidates = sortCandidates((raw.candidates || []).map(normalizeCandidate));
  // Chain found nothing -> black/white name placeholder, pre-ticked so
  // Accept batch places the name; user can untick or search again.
  const noImageFound = Boolean(raw.no_image_found) && candidates.length === 0 && !raw.error;
  return {
    ...item,
    candidates,
    candidateIdx: 0,
    checked: candidates.length ? defaultBatchChecked(candidates[0]) : noImageFound,
    usePlaceholder: candidates.length === 0,
    noImageFound,
    lowConfirmed: false,
    error: raw.error || "",
    reusedPending: Boolean(raw.reused_pending),
    providersTried: Array.isArray(raw.providers_tried) ? raw.providers_tried : [],
    geminiQueries: Array.isArray(raw.gemini_queries) ? raw.gemini_queries : [],
    providerErrors: normalizeProviderErrors(raw.provider_errors),
  };
}

/** Backend provider_errors: [{ provider, code, message }] -> labelled rows. */
export function normalizeProviderErrors(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter(Boolean).map((e) => ({
    provider: String(e.provider || "").toLowerCase(),
    providerLabel: providerLabel(e.provider),
    code: e.code || "",
    message: e.message || "",
  }));
}

/** "DVago · Servaid · DuckDuckGo" for a providers_tried list. */
export function providersTriedLabel(list) {
  return (Array.isArray(list) ? list : []).map(providerLabel).join(" · ");
}

/**
 * Client-side check for a pasted manual image URL (backend re-validates:
 * public http(s) only, page URLs refused). Returns "" when acceptable.
 */
export function validateManualImageUrl(url) {
  const clean = String(url || "").trim();
  if (!clean) return "Paste the image URL you picked on Google Images first.";
  let parsed;
  try { parsed = new URL(clean); } catch { return "That is not a valid URL — copy the image address and paste it again."; }
  if (!/^https?:$/.test(parsed.protocol)) return "The image URL must start with http:// or https://.";
  if (/\.(html?|php|aspx?|jsp)$/i.test(parsed.pathname)) {
    return "That looks like a web page URL, not an image URL. Right-click the image on Google Images and copy the image address.";
  }
  return "";
}

/**
 * Card patch after POST /manual-candidate: the pasted image becomes the
 * selected candidate (deduped against what is already on the card). It is
 * still only a pending candidate — ticking follows the normal confidence
 * rule and nothing applies until Accept batch.
 */
export function withManualCandidate(card, rawCandidate) {
  const manual = normalizeCandidate(rawCandidate || {});
  const rest = (card?.candidates || []).filter(
    (c) => c.id !== manual.id && c.imageUrl !== manual.imageUrl,
  );
  return {
    candidates: [manual, ...rest],
    candidateIdx: 0,
    checked: defaultBatchChecked(manual),
    usePlaceholder: false,
    noImageFound: false,
    lowConfirmed: false,
    error: "",
    manualUrl: "",
  };
}

/** Payload for POST /batch/apply from grid cards (partial accept supported). */
export function buildBatchApplyPayload(cards = []) {
  const approve = [];
  const placeholders = [];
  for (const card of cards) {
    if (!card.checked) continue;
    const cand = card.candidates?.[card.candidateIdx || 0];
    if (!cand) {
      if (card.usePlaceholder) placeholders.push({ entity_type: card.type, entity_id: card.id });
      continue;
    }
    const low = cand.lowConfidence || isLowConfidence(cand.score);
    if (low && !card.lowConfirmed) continue; // never auto-accept low confidence
    if (isAiMismatch(cand) && !card.lowConfirmed) continue; // agent mismatch needs explicit human override
    approve.push({ candidate_id: cand.id, confirm_low_confidence: Boolean(low && card.lowConfirmed) });
  }
  return { approve, reject: [], skip: [], placeholders };
}

export function batchCounts(cards = []) {
  const withCand = cards.filter((c) => c.candidates?.length);
  return {
    total: cards.length,
    withCandidates: withCand.length,
    noCandidates: cards.length - withCand.length,
    checked: cards.filter((c) => c.checked && (c.candidates?.[c.candidateIdx || 0] || c.usePlaceholder)).length,
    placeholders: cards.filter((c) => c.checked && !c.candidates?.length && c.usePlaceholder).length,
    agentChecked: withCand.filter((c) => c.candidates[c.candidateIdx || 0].aiChecked).length,
    agentMismatch: withCand.filter((c) => isAiMismatch(c.candidates[c.candidateIdx || 0])).length,
    lowConfidence: withCand.filter((c) => {
      const cand = c.candidates[c.candidateIdx || 0];
      return cand.lowConfidence || isLowConfidence(cand.score);
    }).length,
    // Selected-candidate provider breakdown, e.g. { dvago: 9, duckduckgo: 8 }.
    byProvider: withCand.reduce((acc, c) => {
      const p = c.candidates[c.candidateIdx || 0]?.provider || "unknown";
      acc[p] = (acc[p] || 0) + 1;
      return acc;
    }, {}),
  };
}

// ------------------------------------------- two-source single-go fill
// Malik (2026-12-26): one background run over ALL products missing an
// image, DVago + Dawaai checked for each. Only proven-exact matches
// auto-fill on the server (both sources agree, or one exact — never
// claimed 100%); everything else waits in ONE review list with both
// candidates side by side. Review rows start ticked ONLY for a plain
// possible match — wrong strength, variant, disagreement, ambiguous,
// suspect and low-confidence rows always start unticked (never guess).
export const DVAGO_REVIEW_UNTICKED_REASONS = new Set([
  "wrong_strength", "variant", "ambiguous", "suspect_image",
  "name_mismatch", "form_mismatch", "not_dvago", "no_image",
  "disagreement", "manufacturer_mismatch", "strength_not_stated",
  "form_not_stated", "pack_mismatch", "wrong_source",
]);

export function normalizeDvagoStatus(data = {}) {
  const run = data.run || null;
  const counts = data.counts || {};
  return {
    run: run ? {
      id: run.id,
      status: run.status || "",
      total: Number(run.total) || 0,
      active: Boolean(run.active),
      cancelRequested: Boolean(run.cancel_requested),
      errorMessage: run.error_message || "",
      startedAt: run.started_at || "",
      finishedAt: run.finished_at || "",
    } : null,
    counts: {
      total: Number(counts.total) || 0,
      done: Number(counts.done) || 0,
      filled: Number(counts.filled) || 0,
      applied: Number(counts.applied) || 0,
      review: Number(counts.review) || 0,
      notFound: Number(counts.not_found) || 0,
      error: Number(counts.error) || 0,
      skipped: Number(counts.skipped) || 0,
      pending: Number(counts.pending) || 0,
    },
    review: (Array.isArray(data.review) ? data.review : []).map(normalizeDvagoReviewItem),
    alreadyRunning: Boolean(data.already_running),
    resumed: Boolean(data.resumed),
    message: data.message || "",
  };
}

export function normalizeDvagoReviewItem(raw = {}) {
  // Both sources' closest candidates, side by side (DVago first).
  // Older payloads carried a single `candidate` — still accepted.
  const rawCandidates = Array.isArray(raw.candidates) && raw.candidates.length
    ? raw.candidates
    : (raw.candidate ? [raw.candidate] : []);
  const candidates = rawCandidates.map((c) => normalizeCandidate({
    ...c,
    provider: c.provider || "dvago",
  }));
  const candidate = candidates[0] || null;
  const reason = raw.reason || "";
  const checked = Boolean(candidate)
    && !candidate.lowConfidence
    && !isLowConfidence(candidate.score)
    && !DVAGO_REVIEW_UNTICKED_REASONS.has(reason);
  return {
    itemId: raw.item_id,
    productId: raw.product_id,
    productName: raw.product_name || "(unnamed product)",
    status: raw.status || "review",
    reason,
    message: raw.message || "",
    tier: raw.tier || "",
    sourceDetail: raw.source_detail || null,
    candidate,
    candidates,
    checked,
    // Which of the side-by-side candidates is ticked (one per row).
    checkedCandidateId: checked ? candidate.id : null,
  };
}

/** Payload for POST /dvago-fill/review/apply from review rows. */
export function buildDvagoReviewPayload(rows = []) {
  const approve = [];
  const skip = [];
  for (const row of rows) {
    const tickedId = row.checkedCandidateId
      || (row.checked && row.candidate ? row.candidate.id : null);
    if (tickedId) approve.push(tickedId);
    else if (row.skip) skip.push(row.itemId);
  }
  return { approve, skip };
}

export function dvagoProgressPercent(counts) {
  if (!counts?.total) return 0;
  return Math.min(100, Math.round((counts.done / counts.total) * 100));
}

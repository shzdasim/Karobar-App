// AI Image Finder helpers — pure functions, unit-tested.
//
// Backend contract (server/src/routes/imageFinder.js):
//   GET  /api/image-finder/queue?type=all|product|brand&search=&per_page=
//        -> { data: [{ entity_type, id, name, brand_name, formulation,
//             pack_size, barcode, pending_candidates, best_score }], total }
//   POST /api/image-finder/search { entity_type, entity_id }
//        -> { entity, query, provider, candidates, message }
//   GET  /api/image-finder/candidates?entity_type=&entity_id=&status=pending
//        -> { data: [candidate] }
//   POST /api/image-finder/candidates/:id/approve { confirm_low_confidence }
//   POST /api/image-finder/candidates/:id/reject | /skip
//   GET  /api/image-finder/settings
//        -> { image_finder_enabled, image_finder_provider,
//             image_finder_endpoint, image_finder_max_results,
//             image_finder_trusted_domains, has_api_key, configured }
//   PUT  /api/image-finder/settings { image_finder_* }  (API key write-only:
//        omitted = keep stored key, "" = clear it, never sent back out)
//
// Candidate: { id, title, image_url, thumbnail_url, source_url,
//   source_domain, provider, score (0-100), confidence, low_confidence,
//   score_reasons: [codes], status, requires_approval: true }
//
// Safety rule baked into the UI: an image is only ever applied when a person
// clicks Approve on one candidate for one item. There is no auto-apply and
// no bulk-approve path anywhere in this feature; bulk scan only collects
// pending candidates.

// Matches backend thresholds (LOW_CONFIDENCE_BELOW 50, HIGH_CONFIDENCE_FROM 75).
export const LOW_CONFIDENCE_THRESHOLD = 0.5;
export const HIGH_CONFIDENCE_THRESHOLD = 0.75;

export const PROVIDERS = [
  {
    value: "none",
    label: "No provider (searches off)",
    needs_key: false,
    needs_endpoint: false,
    note: "Image searches will not run until a provider is chosen.",
  },
  {
    value: "duckduckgo",
    label: "DuckDuckGo image search (free, no key)",
    needs_key: false,
    needs_endpoint: false,
    note: "Free and needs no API key. Good first choice; results vary for local brands.",
  },
  {
    value: "bing",
    label: "Bing image search (API key)",
    needs_key: true,
    needs_endpoint: false,
    note: "Needs a Bing Search API key from Azure. Strong coverage for branded packs.",
  },
  {
    value: "generic_http",
    label: "Custom HTTP search endpoint",
    needs_key: false,
    needs_endpoint: true,
    note: "Your own search service URL, with {query} as the placeholder. An API key is sent if one is saved.",
  },
];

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
    title: raw.title || "",
    score: normalizeScore(raw.score ?? raw.confidence_score),
    confidence: raw.confidence || "",
    lowConfidence: truthy(raw.low_confidence, false),
    reasons: rawReasons.filter(Boolean).map(humanizeReason),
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

/** Sort candidates best-first; unscored candidates go last, order kept. */
export function sortCandidates(candidates = []) {
  return [...candidates].sort((a, b) => {
    if (a.score === null && b.score === null) return 0;
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return b.score - a.score;
  });
}

export function parseImageFinderSettings(data = {}) {
  return {
    enabled: truthy(data.image_finder_enabled ?? data.enabled, false),
    provider: data.image_finder_provider || data.provider || "none",
    endpoint: data.image_finder_endpoint || "",
    maxResults: Number(data.image_finder_max_results) || 12,
    trustedDomains: data.image_finder_trusted_domains || "",
    hasApiKey: truthy(data.has_api_key, false),
    configured: truthy(data.configured, false),
    providers: PROVIDERS,
  };
}

export function providerMeta(settings) {
  return PROVIDERS.find((p) => p.value === settings?.provider) || PROVIDERS[0];
}

/**
 * Build the settings PUT payload. A blank key field means "keep the stored
 * key" — it is omitted entirely; clearing sends "" explicitly (backend
 * treats "" as clear, undefined as keep).
 */
export function buildSettingsPayload({ enabled, provider, endpoint, maxResults, apiKey, clearApiKey }) {
  const payload = {
    image_finder_enabled: enabled ? 1 : 0,
    image_finder_provider: provider,
    image_finder_endpoint: (endpoint || "").trim(),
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

/** A card is pre-ticked only when it has a candidate that is NOT low confidence. */
export function defaultBatchChecked(candidate) {
  return Boolean(candidate) && !candidate.lowConfidence && !isLowConfidence(candidate.score);
}

export function normalizeBatchItem(raw = {}) {
  const item = normalizeQueueItem(raw.entity || raw);
  const candidates = sortCandidates((raw.candidates || []).map(normalizeCandidate));
  return {
    ...item,
    candidates,
    candidateIdx: 0,
    checked: defaultBatchChecked(candidates[0]),
    lowConfirmed: false,
    error: raw.error || "",
    reusedPending: Boolean(raw.reused_pending),
  };
}

/** Payload for POST /batch/apply from grid cards (partial accept supported). */
export function buildBatchApplyPayload(cards = []) {
  const approve = [];
  for (const card of cards) {
    const cand = card.candidates?.[card.candidateIdx || 0];
    if (!card.checked || !cand) continue;
    const low = cand.lowConfidence || isLowConfidence(cand.score);
    if (low && !card.lowConfirmed) continue; // never auto-accept low confidence
    approve.push({ candidate_id: cand.id, confirm_low_confidence: Boolean(low && card.lowConfirmed) });
  }
  return { approve, reject: [], skip: [] };
}

export function batchCounts(cards = []) {
  const withCand = cards.filter((c) => c.candidates?.length);
  return {
    total: cards.length,
    withCandidates: withCand.length,
    noCandidates: cards.length - withCand.length,
    checked: cards.filter((c) => c.checked && c.candidates?.[c.candidateIdx || 0]).length,
    lowConfidence: withCand.filter((c) => {
      const cand = c.candidates[c.candidateIdx || 0];
      return cand.lowConfidence || isLowConfidence(cand.score);
    }).length,
  };
}

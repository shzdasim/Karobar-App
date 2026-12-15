// AI verification for Image Finder candidates (2026-12-15).
//
// The no-API chain finds candidate pack images; deterministic scoring
// (imageFinder.scoreCandidate) ranks them by title/source text. This
// module adds an OPTIONAL second opinion from the Cube AI settings the
// shop already has — no new key, no paid requirement:
//
//   1. Gemini key configured  -> Gemini vision: the top candidates'
//      pack images are sent inline (base64) in ONE generateContent
//      call per entity, and the model reads the pack text itself.
//   2. Else Groq key configured -> Groq vision ONLY when the configured
//      model is vision-capable; a text-only Groq model instead judges
//      the candidate title/source text (never sent an image it cannot
//      see).
//   3. No key / Cube AI disabled / provider error / unparsable reply ->
//      caller falls back to the deterministic score untouched.
//
// The model compares pack text / brand / strength / form / pack size
// against the product (or brand logo name) and returns, per candidate:
// verdict correct|wrong|uncertain, score 0-100, a short explanation and
// the clear mismatches. Verdicts only re-rank pending candidates and
// force a "wrong" candidate low-confidence (unticked in batch review);
// nothing here can apply an image — approval stays human-only.
//
// Bounded by design: the caller verifies only the top ~3 candidates per
// entity, in a single AI call, so a 20-item batch costs at most 20
// calls — never 12 candidates x 20 entities.
//
// GEMINI QUERY GENERATION (Malik, 2026-12-15 — dual source): Gemini on
// this model CANNOT return image candidates. Google Search grounding
// returns citation web pages only (no image URLs; live probe 2026-12-15
// also returned HTTP 429 quota on the shop key), image-search grounding
// exists only on image-generation models, and grounding terms bar
// harvesting its links. So Gemini's fetching contribution is writing
// better search queries, which DuckDuckGo then fetches; candidates are
// labelled gemini_query_duckduckgo, never "Gemini images". Gemini also
// vision-verifies the merged top candidates (above).
'use strict';

const AI_TIMEOUT_MS = 45000;
const VERDICTS = ['correct', 'wrong', 'uncertain'];
// Gemini inline_data image mime types (SVG/GIF are not accepted inline).
const GEMINI_INLINE_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
const GROQ_VISION_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

let injectedAiFetch = null; // tests only
function setAiFetchForTests(fn) { injectedAiFetch = fn; }
let aiRetryDelayMs = null; // tests only: override backoff base
function setAiRetryDelayForTests(ms) { aiRetryDelayMs = ms; }

// Groq models that accept image input. Anything else (the default
// llama-3.3-70b-versatile included) is text-only and must not be sent
// image parts — it gets the title/source text fallback instead.
function groqModelSupportsVision(model) {
  const m = String(model || '').toLowerCase();
  return /vision/.test(m)
    || /llama-4-(scout|maverick)/.test(m);
}

// Ordered provider attempts from the existing Cube settings. Gemini
// first (vision), Groq second. Empty array = no AI configured, caller
// uses deterministic scoring. Enabled flags are honoured: a disabled
// Cube AI / provider is never called even if a key is stored.
function aiVerificationPlans(cubeConfig = {}) {
  if (cubeConfig.aiEnabled === false) return [];
  const plans = [];
  if (cubeConfig.geminiKey && cubeConfig.geminiEnabled !== false) {
    plans.push({
      provider: 'gemini', mode: 'vision',
      // gemini-2.5-flash returns 404 "no longer available to new users"
      // for new keys (live test 2026-12-15); flash-lite is the live one.
      model: cubeConfig.geminiModel || 'gemini-3.5-flash-lite',
      key: cubeConfig.geminiKey,
    });
  }
  if (cubeConfig.groqKey && cubeConfig.groqEnabled !== false) {
    const model = cubeConfig.groqModel || 'llama-3.3-70b-versatile';
    plans.push({
      provider: 'groq',
      mode: groqModelSupportsVision(model) ? 'vision' : 'text',
      model, key: cubeConfig.groqKey,
    });
  }
  return plans;
}

function entityFacts(entity) {
  if (entity.entity_type === 'brand') {
    return [`Brand (logo should read exactly this name): ${entity.name}`];
  }
  const facts = [`Product name: ${entity.name}`];
  if (entity.brand_name) facts.push(`Brand / manufacturer: ${entity.brand_name}`);
  if (entity.formulation) facts.push(`Formulation / form: ${entity.formulation}`);
  if (entity.pack_size) facts.push(`Pack size: ${entity.pack_size}`);
  if (entity.barcode) facts.push(`Barcode: ${entity.barcode}`);
  return facts;
}

// One prompt for the entity's top candidates. In vision mode each
// candidate's image follows its heading; in text mode only the listing
// title/source are judged and the model is told to be conservative.
function buildVerificationPrompt(entity, entries, mode) {
  const lines = [
    'You verify pharmacy product-pack images for a shop catalogue.',
    'Compare each candidate against the item below: pack text / product name,',
    'brand or manufacturer, strength (e.g. 500mg vs 250mg), form (tablet vs',
    'syrup vs capsule ...) and pack size/count.',
    '',
    ...entityFacts(entity),
    '',
  ];
  if (mode === 'vision') {
    lines.push(
      'Judge what is actually readable on the pack image. The listing title is',
      'only a hint — if the pack in the image clearly shows a different product,',
      'brand, strength, form or pack size, the verdict is "wrong" even when the',
      'title matches. If the pack text is unreadable, cropped out, or the image',
      'shows loose tablets / a generic photo with no identifiable pack, the',
      'verdict is "uncertain", not "correct". A field that is simply not visible',
      'is NOT a mismatch; only a clearly different value is.');
  } else {
    lines.push(
      'You cannot see the images. Judge ONLY the listing title and source below.',
      'Be conservative: "correct" only when the title itself states the same',
      'product/brand and no conflicting strength, form or pack size; "wrong"',
      'when the title clearly states a different product, brand, strength, form',
      'or pack size; otherwise "uncertain".');
  }
  lines.push(
    '',
    `Reply with ONLY this JSON (no markdown, one result per candidate, in order):`,
    '{"results":[{"index":1,"verdict":"correct|wrong|uncertain","score":0-100,',
    '"explanation":"one short sentence","mismatches":["field: expected X, pack shows Y"],',
    '"observed":{"name":"","brand":"","strength":"","form":"","pack_size":""}}]}',
    'score = how confident you are this image is the right pack for the item.',
    '"correct" needs score >= 60 and no mismatches. "wrong" needs the mismatch listed.',
    '');
  entries.forEach((entry, i) => {
    const c = entry.candidate;
    lines.push(`Candidate ${i + 1}:`);
    lines.push(`  Listing title: ${c.title || '(none)'}`);
    lines.push(`  Source: ${c.source_url || c.source_domain || '(unknown)'} (provider: ${c.provider || 'unknown'})`);
    if (mode === 'vision') {
      lines.push(entry.image
        ? `  Pack image for candidate ${i + 1} is attached next.`
        : `  No readable image could be attached for candidate ${i + 1}; judge its title/source only and prefer "uncertain".`);
    }
  });
  return lines.join('\n');
}

function cleanMismatches(raw) {
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const out = [];
  for (const item of list.slice(0, 8)) {
    let text = '';
    if (typeof item === 'string') text = item;
    else if (item && typeof item === 'object') {
      const field = item.field || item.name || 'mismatch';
      const expected = item.expected ?? item.want ?? '';
      const seen = item.observed ?? item.got ?? item.actual ?? item.value ?? '';
      text = expected || seen
        ? `${field}: expected ${expected || '?'}, pack shows ${seen || '?'}`
        : String(item.message || field);
    }
    text = String(text).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (text) out.push(text);
  }
  return out;
}

// Normalise one model result; inconsistent replies are downgraded, never
// trusted upward (a "correct" with listed mismatches becomes uncertain).
function normalizeVerdict(raw, mode) {
  const r = raw && typeof raw === 'object' ? raw : {};
  let verdict = VERDICTS.includes(String(r.verdict || '').toLowerCase())
    ? String(r.verdict).toLowerCase() : 'uncertain';
  let score = Number(r.score);
  if (!Number.isFinite(score)) score = verdict === 'correct' ? 70 : verdict === 'wrong' ? 15 : 45;
  score = Math.max(0, Math.min(100, Math.round(score)));
  const mismatches = cleanMismatches(r.mismatches);
  let explanation = String(r.explanation || '').replace(/\s+/g, ' ').trim().slice(0, 500);

  if (verdict === 'correct' && mismatches.length) verdict = 'uncertain';
  if (verdict === 'correct' && score < 60) verdict = 'uncertain';
  if (verdict === 'wrong') {
    score = Math.min(score, 35);
    if (!mismatches.length) mismatches.push('ai_verdict_wrong: pack does not match the item');
  }
  if (verdict === 'uncertain') score = Math.min(score, 74);
  // Text-only judging cannot see the pack, so it never earns near-certainty.
  if (mode === 'text') score = Math.min(score, 85);
  if (!explanation) {
    explanation = verdict === 'correct'
      ? 'AI check: pack matches the item.'
      : verdict === 'wrong'
        ? `AI check: pack does not match — ${mismatches.join('; ')}.`
        : 'AI check: could not confirm the pack from this image.';
  }
  return { verdict, ai_score: score, explanation, mismatches };
}

// Parse the model's JSON reply into one normalised verdict per entry.
// Accepts {"results":[...]} or a bare array; results are matched by
// their 1-based index when present, else by position. A candidate the
// model skipped gets an honest "uncertain", not a borrowed verdict.
function parseAiVerdicts(rawText, count, mode) {
  const txt = String(rawText || '').trim();
  const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt;
  const starts = [candidate.indexOf('{'), candidate.indexOf('[')].filter((i) => i >= 0);
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const end = Math.max(candidate.lastIndexOf('}'), candidate.lastIndexOf(']'));
  if (end <= start) return null;
  let parsed;
  try { parsed = JSON.parse(candidate.slice(start, end + 1)); } catch { return null; }
  const list = Array.isArray(parsed) ? parsed
    : (Array.isArray(parsed?.results) ? parsed.results
      : (parsed && typeof parsed === 'object' && parsed.verdict ? [parsed] : null));
  if (!list || !list.length) return null;
  const byIndex = new Map();
  list.forEach((item, i) => {
    const idx = Number(item?.index);
    byIndex.set(Number.isInteger(idx) && idx >= 1 ? idx - 1 : i, item);
  });
  return Array.from({ length: count }, (_, i) => (byIndex.has(i)
    ? normalizeVerdict(byIndex.get(i), mode)
    : {
      verdict: 'uncertain', ai_score: 40,
      explanation: 'AI check returned no verdict for this candidate.',
      mismatches: [],
    }));
}

async function aiFetchOnce(url, opts) {
  const doFetch = injectedAiFetch || fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);
  try {
    return await doFetch(url, { ...opts, signal: ctrl.signal });
  } finally { clearTimeout(timer); }
}

// Transient provider overload (Gemini 503 "high demand" hit 7 of 20
// entities in the 2026-12-15 live batch; Groq 429 likewise) must not
// silently downgrade the whole card to deterministic — retry twice
// with backoff. Other statuses return immediately for the caller to
// report / fall through to the next provider.
async function aiFetch(url, opts) {
  let resp = await aiFetchOnce(url, opts);
  for (let attempt = 0; attempt < 2 && (resp.status === 429 || resp.status === 503); attempt++) {
    try { await resp.body?.cancel?.(); } catch { /* mock/undici variance */ }
    const base = aiRetryDelayMs ?? 2000;
    await new Promise((r) => setTimeout(r, base * (attempt + 1) ** 2));
    resp = await aiFetchOnce(url, opts);
  }
  return resp;
}

function providerError(provider, status, detail) {
  const e = new Error(`${provider} AI verification failed (HTTP ${status})${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
  e.status = 502;
  return e;
}

// One AI call for the entity's top candidates under one plan.
// entries: [{ candidate, image: { buf, mime } | null }]
// Returns [{ verdict, ai_score, explanation, mismatches, checked_by }]
// aligned with entries. Throws on provider/parse failure so the caller
// can try the next provider, then deterministic fallback.
async function callAiVerification(plan, entity, entries) {
  const anyImage = entries.some((e) => e.image);
  const mode = plan.mode === 'vision' && anyImage ? 'vision' : 'text';
  const prompt = buildVerificationPrompt(entity, entries, mode);
  const checkedBy = `${plan.provider}-${mode}:${plan.model}`.slice(0, 128);
  let rawText = '';

  if (plan.provider === 'gemini') {
    const parts = [{ text: prompt }];
    if (mode === 'vision') {
      for (const entry of entries) {
        if (entry.image) {
          parts.push({
            inline_data: {
              mime_type: entry.image.mime,
              data: entry.image.buf.toString('base64'),
            },
          });
        }
      }
    }
    // Key goes in the x-goog-api-key header, never the URL: query-string
    // keys leak into proxy/server logs (live test 2026-12-15).
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(plan.model)}:generateContent`;
    const resp = await aiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': plan.key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json' },
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) throw providerError('Gemini', resp.status, json?.error?.message);
    rawText = (json?.candidates?.[0]?.content?.parts || [])
      .map((p) => p?.text || '').join('');
  } else {
    // Groq (OpenAI-compatible). Vision models get image_url parts
    // (base64 data URI of the already-downloaded pack image); text
    // models get the prompt alone.
    const content = [{ type: 'text', text: prompt }];
    if (mode === 'vision') {
      for (const entry of entries) {
        if (entry.image) {
          content.push({
            type: 'image_url',
            image_url: { url: `data:${entry.image.mime};base64,${entry.image.buf.toString('base64')}` },
          });
        }
      }
    }
    const resp = await aiFetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plan.key}`,
      },
      body: JSON.stringify({
        model: plan.model,
        messages: [{ role: 'user', content }],
        temperature: 0,
        max_tokens: 1200,
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) throw providerError('Groq', resp.status, json?.error?.message);
    rawText = json?.choices?.[0]?.message?.content || '';
  }

  const verdicts = parseAiVerdicts(rawText, entries.length, mode);
  if (!verdicts) {
    const e = new Error(`${plan.provider} AI verification returned an unreadable reply.`);
    e.status = 502;
    throw e;
  }
  return verdicts.map((v) => ({ ...v, checked_by: checkedBy }));
}


// ------------------------------------------------- Gemini query writing
// One cheap text call: Gemini normalises the item (Pakistan market name
// variants, manufacturer aliases) and writes image-search queries that
// DuckDuckGo will fetch. It is explicitly forbidden from returning URLs
// — any URL in its reply is discarded, never entered as a candidate.
function geminiQueryPlan(cubeConfig = {}) {
  if (cubeConfig.aiEnabled === false) return null;
  if (!cubeConfig.geminiKey || cubeConfig.geminiEnabled === false) return null;
  return {
    provider: 'gemini', mode: 'query',
    model: cubeConfig.geminiModel || 'gemini-3.5-flash-lite',
    key: cubeConfig.geminiKey,
  };
}

function buildGeminiQueryPrompt(entity, baseQuery) {
  const lines = [
    'You write image-search queries for a Pakistani pharmacy catalogue.',
    'Write 3 short DuckDuckGo image-search queries that will find the',
    'EXACT retail pack photo (or exact brand logo) for the item below,',
    'preferably the Pakistani pack. Include brand/manufacturer and',
    'strength/form/pack when known. Use Pakistan market name variants',
    'only when you are sure of them. First query = most exact.',
    '',
    ...entityFacts(entity),
    `Base query already being searched: ${baseQuery || entity.name}`,
    '',
    'Reply with ONLY this JSON (no markdown, NO URLs):',
    '{"queries":["...","...","..."]}',
  ];
  return lines.join('\n');
}

function parseGeminiQueries(rawText) {
  const txt = String(rawText || '').trim();
  const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  let parsed;
  try { parsed = JSON.parse(candidate.slice(start, end + 1)); } catch { return []; }
  const list = Array.isArray(parsed?.queries) ? parsed.queries : [];
  const out = [];
  for (const q of list) {
    const clean = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 256);
    // Never accept a URL as a "query" — model-invented URLs are not search.
    if (!clean || /https?:\/\//i.test(clean) || clean.includes('www.')) continue;
    if (!out.some((x) => x.toLowerCase() === clean.toLowerCase())) out.push(clean);
    if (out.length >= 3) break;
  }
  return out;
}

async function callGeminiQueries(plan, entity, baseQuery) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(plan.model)}:generateContent`;
  const resp = await aiFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': plan.key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: buildGeminiQueryPrompt(entity, baseQuery) }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw providerError('Gemini query', resp.status, json?.error?.message);
  const rawText = (json?.candidates?.[0]?.content?.parts || [])
    .map((part) => part?.text || '').join('');
  const queries = parseGeminiQueries(rawText);
  if (!queries.length) {
    const e = new Error('Gemini query generation returned no usable queries.');
    e.status = 502;
    throw e;
  }
  return { queries, checked_by: `gemini-query:${plan.model}` };
}

// No-AI fallback record: deterministic score stands, with the
// deterministic mismatch reasons surfaced as the explanation.
function deterministicVerification(detReasons = [], note = null) {
  const mismatchReasons = (detReasons || []).filter((r) => /_mismatch$/.test(r)
    || r === 'brand_missing_or_different' || r === 'name_mostly_missing');
  return {
    verdict: 'unchecked',
    ai_score: null,
    explanation: note
      || 'No Cube AI key configured — ranked by deterministic title/source scoring only.',
    mismatches: mismatchReasons,
    checked_by: 'deterministic',
  };
}

// Fold a verdict into the candidate's ranking score. "wrong" is forced
// low (low-confidence => unticked in batch review, explicit confirm to
// approve); "correct" can lift a candidate the title text undersold;
// "uncertain" blends mildly and cannot stay high-confidence unless the
// deterministic match was an identity match (exact barcode / cache).
function applyAiToScore(detScore, detReasons, verification) {
  const det = Math.max(0, Math.min(100, Math.round(Number(detScore) || 0)));
  if (!verification || verification.verdict === 'unchecked') {
    return { score: det, extra_reasons: [] };
  }
  const ai = Math.max(0, Math.min(100, Number(verification.ai_score) || 0));
  if (verification.verdict === 'wrong') {
    return { score: Math.min(det, 25, ai || 25), extra_reasons: ['ai_verdict_wrong'] };
  }
  if (verification.verdict === 'correct') {
    return {
      score: Math.min(98, Math.max(det, Math.round(det * 0.35 + ai * 0.65))),
      extra_reasons: ['ai_verdict_correct'],
    };
  }
  const identity = (detReasons || []).some((r) => r === 'barcode_exact_match'
    || r.startsWith('cache_same_'));
  const blended = Math.round(det * 0.75 + ai * 0.25);
  return {
    score: identity ? det : Math.min(74, blended),
    extra_reasons: ['ai_verdict_uncertain'],
  };
}

module.exports = {
  VERDICTS, GEMINI_INLINE_MIMES, GROQ_VISION_MIMES,
  setAiFetchForTests, setAiRetryDelayForTests, groqModelSupportsVision, aiVerificationPlans,
  buildVerificationPrompt, normalizeVerdict, parseAiVerdicts,
  callAiVerification, deterministicVerification, applyAiToScore,
  geminiQueryPlan, buildGeminiQueryPrompt, parseGeminiQueries, callGeminiQueries,
};

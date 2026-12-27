// AI Image Finder frontend helpers + wiring.
// Core safety rule: an image is only applied by a person clicking Approve
// on one candidate — sole exception (Malik, 2026-12-26): DVago single-go
// fill auto-applies EXACT matches only; the rest waits in one review list.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const util = () => import('../../resources/js/utils/imageFinder.js');

test('score normalisation handles 0-1 and 0-100, bands + low confidence', async () => {
  const { normalizeScore, scorePercent, scoreBand, isLowConfidence } = await util();
  assert.equal(normalizeScore(0.92), 0.92);
  assert.equal(normalizeScore(92), 0.92);
  assert.equal(normalizeScore(150), 1);
  assert.equal(normalizeScore(null), null);
  assert.equal(normalizeScore('nope'), null);
  assert.equal(scorePercent(0.437), 44);
  assert.equal(scoreBand(0.9), 'high');
  assert.equal(scoreBand(0.7), 'medium');
  assert.equal(scoreBand(0.49), 'low');
  assert.equal(scoreBand(0.59), 'medium'); // backend: low <50, high >=75
  assert.equal(scoreBand(null), 'unknown');
  assert.equal(isLowConfidence(0.4), true);
  assert.equal(isLowConfidence(0.5), false);
  assert.equal(isLowConfidence(null), false);
});

test('queue item + candidate normalisation is tolerant of backend shapes', async () => {
  const { normalizeQueueItem, normalizeCandidate, sortCandidates, itemDetailRows } = await util();
  const p = normalizeQueueItem({
    entity_type: 'product', id: 7, name: 'Panadol Extra', brand_name: 'GSK',
    formulation: 'Paracetamol + Caffeine',
    pack_size: 100, barcode: '896400001', pending_candidates: 3, best_score: 88,
  });
  assert.equal(p.key, 'product:7');
  assert.equal(p.candidateCount, 3);
  const rows = Object.fromEntries(itemDetailRows(p));
  assert.equal(rows.Brand, 'GSK');
  assert.equal(rows['Pack size'], '100');
  assert.equal(rows.Barcode, '896400001');

  const b = normalizeQueueItem({ entity_type: 'brand', id: 2, name: 'City Care' });
  assert.equal(b.key, 'brand:2');
  assert.deepEqual(itemDetailRows(b), [['Type', 'Brand logo'], ['Name', 'City Care']]);

  const c = normalizeCandidate({
    id: 11, image_url: 'https://cdn.example.com/a.jpg',
    source_url: 'https://www.pharmacy.example.com/panadol',
    source_domain: 'pharmacy.example.com',
    title: 'Panadol Extra 100 tablets', score: 88, low_confidence: false,
    score_reasons: ['exact_name_match', 'pack_size_match', 'partial_name_match_2_of_3',
      'local_pharmacy_exact_match', 'generic_image_filename'],
  });
  assert.equal(c.score, 0.88);
  assert.equal(c.sourceName, 'pharmacy.example.com');
  assert.deepEqual(c.reasons, [
    'Product name matches exactly', 'Pack size matches',
    'Name partly matches (2 of 3 words)',
    'Exact product listing at a trusted Pakistani pharmacy',
    'Image looks like a generic upload — check the pack carefully',
  ]);

  const sorted = sortCandidates([
    normalizeCandidate({ id: 1, score: null }),
    normalizeCandidate({ id: 2, score: 0.5 }),
    normalizeCandidate({ id: 3, score: 0.95 }),
  ]);
  assert.deepEqual(sorted.map((x) => x.id), [3, 2, 1]);
});

test('settings parse: disabled by default, no-API chain default, Google optional', async () => {
  const { parseImageFinderSettings, providerMeta, settingsNeedsGoogleKey, CHAIN_SOURCES } = await util();
  const d = parseImageFinderSettings({});
  assert.equal(d.enabled, false);
  assert.equal(d.provider, 'chain', 'no-API chain is the default — no key required');
  assert.equal(d.hasApiKey, false);
  assert.equal(d.googleConfigured, false);
  assert.deepEqual(d.providers.map((p) => p.value), ['chain', 'google']);
  assert.equal(providerMeta(d).needs_key, false, 'chain needs no key');
  assert.equal(settingsNeedsGoogleKey(d), false);
  // Legacy/unknown stored providers fall back to the chain, like the backend.
  assert.equal(parseImageFinderSettings({ image_finder_provider: 'duckduckgo' }).provider, 'chain');
  assert.equal(parseImageFinderSettings({ image_finder_provider: 'none' }).provider, 'chain');
  // Chain sources are explained in walk order.
  const chainText = CHAIN_SOURCES.map((x) => `${x.label} ${x.detail}`).join(' ');
  for (const src of ['approved', 'Barcode', 'Wikimedia', 'DVago', 'Naheed', 'Servaid',
                     'ChemistDirect', 'Healthwire', 'Google', 'DuckDuckGo', 'placeholder']) {
    assert.ok(chainText.includes(src), src);
  }
  assert.ok(chainText.indexOf('ChemistDirect') < chainText.indexOf('DVago'),
    'chain text lists fastest local pharmacies first');
  assert.match(chainText, /Gemini \+ DuckDuckGo \(both, always\)/);
  assert.match(chainText, /cannot return image URLs/);
  assert.match(chainText, /source agreement/);

  const on = parseImageFinderSettings({
    image_finder_enabled: 1, image_finder_provider: 'google', has_api_key: true,
    google_configured: true, image_finder_google_cx: 'cx-123',
  });
  assert.equal(on.enabled, true);
  assert.equal(on.provider, 'google');
  assert.equal(providerMeta(on).needs_key, true);
  assert.equal(providerMeta(on).needs_cx, true);
  assert.equal(settingsNeedsGoogleKey(on), true, 'only Google-only needs key+cx');
  assert.equal(on.googleCx, 'cx-123');
  assert.equal(on.googleConfigured, true);
});

test('settings payload: blank key keeps stored key, clear flag explicit', async () => {
  const { buildSettingsPayload } = await util();
  // Blank key = omitted (backend keeps stored key); clear = "" explicitly.
  assert.deepEqual(
    buildSettingsPayload({ enabled: true, maxResults: 12, apiKey: '  ', googleCx: ' cx-9 ' }),
    { image_finder_enabled: 1, image_finder_provider: 'chain', image_finder_google_cx: 'cx-9', image_finder_max_results: 12 },
    'default payload is the no-API chain',
  );
  assert.equal(buildSettingsPayload({ enabled: true, provider: 'google' }).image_finder_provider, 'google');
  assert.equal(buildSettingsPayload({ enabled: true, provider: 'bing' }).image_finder_provider, 'chain');
  assert.equal(
    buildSettingsPayload({ enabled: true, apiKey: ' secret-key ' }).image_finder_api_key,
    'secret-key',
  );
  assert.equal(
    buildSettingsPayload({ enabled: false, apiKey: 'ignored', clearApiKey: true }).image_finder_api_key,
    '',
  );
});

test('page: batch grid of 20, change any card, accept batch, low never auto', () => {
  const page = read('resources/js/pages/ImageFinder/index.jsx');
  for (const ep of ['/api/image-finder/batch/next', '/api/image-finder/batch/apply',
                    '/api/image-finder/search', '/reject', '/skip',
                    '/api/image-finder/google-assist', '/api/image-finder/manual-candidate']) {
    assert.ok(page.includes(ep), ep);
  }
  for (const label of ['Batch mode', 'Accept batch', 'load next', 'Search again',
                       'Reject', 'Skip', 'Apply this image', 'Apply name placeholder',
                       'No API key needed', 'both DuckDuckGo and Gemini', 'sources agree', 'data-name-placeholder',
                       'Low-confidence match', 'Batch mode applies nothing automatically',
                       'data-image-finder-batch-grid', 'sessionStorage',
                       'data-provider-badge', 'Found via', 'Sources tried',
                       'data-providers-tried', 'Google Images', 'data-google-assist',
                       'Paste image URL from Google Images', 'data-manual-candidate',
                       'withManualCandidate', 'validateManualImageUrl']) {
    assert.ok(page.includes(label), label);
  }
  assert.ok(page.includes('size: BATCH_SIZE'));
  assert.ok(page.includes('buildBatchApplyPayload'));
  // Auto-apply wording may ONLY describe the DVago exact-match fill.
  assert.ok(page.includes('exact matches auto-fill') || page.includes('Exact matches fill automatically'),
    'dvago exact auto-fill is the only auto-apply');
});

test('batch helpers: low confidence unticked + excluded from payload, partial accept', async () => {
  const { BATCH_SIZE, normalizeBatchItem, buildBatchApplyPayload, batchCounts } = await util();
  assert.equal(BATCH_SIZE, 20);
  const mk = (id, score, low) => normalizeBatchItem({
    entity: { entity_type: 'product', id, name: `Med ${id}` },
    candidates: [{ id: id * 10, image_url: 'https://x.example/a.png', score, low_confidence: low }],
  });
  const cards = [mk(1, 90, false), mk(2, 30, true), mk(3, 80, false)];
  assert.equal(cards[0].checked, true);
  assert.equal(cards[1].checked, false, 'low confidence starts unticked');
  cards[2].checked = false; // user unticks one -> partial accept
  const payload = buildBatchApplyPayload(cards);
  assert.deepEqual(payload.approve.map((a) => a.candidate_id), [10]);
  // Even if force-ticked without confirm, low is held back.
  cards[1].checked = true;
  assert.deepEqual(buildBatchApplyPayload(cards).approve.map((a) => a.candidate_id), [10]);
  cards[1].lowConfirmed = true;
  const p2 = buildBatchApplyPayload(cards);
  assert.deepEqual(p2.approve.map((a) => a.candidate_id), [10, 20]);
  assert.equal(p2.approve[1].confirm_low_confidence, true);
  assert.equal(batchCounts(cards).lowConfidence, 1);
  // Chain found nothing -> black/white name placeholder, pre-ticked, in payload.
  const noImg = normalizeBatchItem({
    entity: { entity_type: 'brand', id: 7, name: 'Abbott' },
    candidates: [], no_image_found: true,
    placeholder: { name: 'Abbott', background: '#000000', text_color: '#ffffff' },
  });
  assert.equal(noImg.checked, true);
  assert.equal(noImg.usePlaceholder, true);
  assert.deepEqual(buildBatchApplyPayload([noImg]).placeholders,
    [{ entity_type: 'brand', entity_id: 7 }]);
  noImg.checked = false;
  assert.deepEqual(buildBatchApplyPayload([noImg]).placeholders, []);
  // Search error is NOT "not found": placeholder not pre-ticked.
  const errCard = normalizeBatchItem({
    entity: { entity_type: 'brand', id: 8, name: 'Getz' },
    candidates: [], error: 'Search failed', no_image_found: false,
  });
  assert.equal(errCard.checked, false);
});

test('settings card: no-API chain default, Google optional collapsed, setup steps', () => {
  const card = read('resources/js/components/settings/ImageFinderSetting.jsx');
  assert.ok(card.includes('/api/image-finder/settings'));
  assert.ok(card.includes('type={showKey ? "text" : "password"}'), 'key field masked');
  assert.ok(card.includes('stored on the server only'));
  assert.ok(card.includes('never sent back to the browser'));
  assert.ok(card.includes('Leave the field blank to'));
  assert.ok(card.includes('data-image-finder-settings'));
  assert.ok(card.includes('no Google API key needed'));
  assert.ok(card.includes('both DuckDuckGo and Gemini'));
  assert.ok(card.includes('cannot return image URLs'));
  assert.ok(card.includes('data-image-finder-chain-sources'));
  assert.ok(card.includes('How the no-API chain searches (no key required)'));
  assert.ok(card.includes('CHAIN_SOURCES'));
  assert.ok(card.includes('data-image-finder-provider={prov.value}'));
  // Google is optional + collapsed by default.
  assert.ok(card.includes('data-image-finder-google-optional'));
  assert.ok(card.includes('Google Images API (optional — not required)'));
  assert.ok(card.includes('data-image-finder-google-toggle'));
  assert.ok(card.includes('useState(false)'), 'google section starts collapsed');
  assert.ok(card.includes('{googleOpen && ('), 'cx/key/guide only render when opened');
  assert.ok(card.includes('You do not need this'));
  assert.ok(card.includes('settingsNeedsGoogleKey'));
  assert.ok(card.includes('Search Engine ID (cx)'));
  assert.ok(card.includes('Custom Search API'));
  // In-page guide: how to get cx + API key, official links, test button.
  assert.ok(card.includes('data-image-finder-google-guide'));
  assert.ok(card.includes('How to get the Search Engine ID (cx) and Google API key'));
  for (const link of [
    'https://programmablesearchengine.google.com/controlpanel/create',
    'https://console.cloud.google.com/projectcreate',
    'https://console.cloud.google.com/apis/library/customsearch.googleapis.com',
    'https://console.cloud.google.com/apis/credentials',
  ]) assert.ok(card.includes(link), link);
  for (const step of ['Sites to search', '50 domains', '*.naheed.pk/*', '*.dvago.pk/*', 'whole domain', 'chemistdirect.pk', 'khalidpharmacy.com', 'servaid.com.pk', 'gsk.com', 'abbott.com.pk', 'Copy sites list', 'data-image-finder-sites-to-search', 'only these domains', 'Image search ON',
                      'Create credentials → API key', 'Restrict key → Custom Search API',
                      'Paste it into', 'Test Google connection', '100 free searches per day',
                      '1 Jan 2027', 'data-image-finder-test-connection',
                      '/api/image-finder/test-connection', 'data-image-finder-test-result']) {
    assert.ok(card.includes(step), step);
  }
  // The card never renders a full key value from the server.
  assert.ok(!card.includes('data.api_key') && !card.includes('settings.apiKey}'));
});

test('no sidebar entry; Products tabs host the batch; /image-finder redirects', () => {
  const routes = read('resources/js/routes/index.jsx');
  assert.ok(routes.includes(
    '<Route path="/image-finder" element={<LegacyRedirect to="/products?tab=images" />} />'),
    'old route redirects to the Product Images tab');
  assert.ok(!routes.includes('ImageFinderPage'), 'no standalone image-finder page route');
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.ok(!sidebar.includes('name: "Image Finder"'), 'sidebar entry removed');
  assert.ok(!sidebar.includes('path: "/image-finder"'));
  const products = read('resources/js/pages/Products/index.jsx');
  for (const bit of ['data-products-tabs', 'data-products-tab={value}',
                     '"Product Images"', 'searchParams.get("tab") === "images"', 'SettingsGearLink tab="products"',
                     'import("../ImageFinder/index.jsx")', 'm.ImageFinderBatch',
                     '<ProductImagesBatch embedded />']) {
    assert.ok(products.includes(bit), bit);
  }
  // Embedded queue: products-only by default, clearly labelled toggle.
  const page = read('resources/js/pages/ImageFinder/index.jsx');
  assert.ok(page.includes('export function ImageFinderBatch({ embedded = false }'));
  assert.ok(page.includes('useState(embedded ? "product" : "all")'),
    'embedded default is products only');
  for (const label of ['Find images for:', 'Products only', 'Brands only',
                       'All (products + brands)', 'data-image-queue-toggle']) {
    assert.ok(page.includes(label), label);
  }
  const setting = read('resources/js/pages/Setting.jsx');
  assert.ok(setting.includes('ImageFinderSetting'));
  assert.ok(read('resources/js/components/settings/settingsCatalog.js').includes('image photo picture'));
  const card = read('resources/js/components/settings/ImageFinderSetting.jsx');
  assert.ok(card.includes('to="/products?tab=images"'), 'settings links to new home');
  assert.ok(!card.includes('to="/image-finder"'));
});

test('candidate provider badge labels + providers tried/errors normalisation', async () => {
  const { normalizeCandidate, providerLabel, normalizeBatchItem,
          normalizeProviderErrors, providersTriedLabel, batchCounts } = await util();
  const cases = {
    cache: 'Your approved image', dvago: 'DVago', naheed: 'Naheed',
    servaid: 'Servaid', chemistdirect: 'ChemistDirect', healthwire: 'Healthwire',
    duckduckgo: 'DuckDuckGo', google: 'Google Images',
    gemini: 'Gemini queries',
    gemini_query_duckduckgo: 'Gemini query → DuckDuckGo',
    'chemistdirect+duckduckgo+gemini_query_duckduckgo':
      'ChemistDirect + DuckDuckGo + Gemini query → DuckDuckGo',
    manual_google: 'Manual Google pick', wikimedia: 'Wikimedia logo',
    openfoodfacts: 'Open Food Facts', upcitemdb: 'UPCitemdb (barcode)',
  };
  for (const [provider, label] of Object.entries(cases)) {
    assert.equal(providerLabel(provider), label, provider);
    const c = normalizeCandidate({ id: 1, image_url: 'https://x.example/a.jpg', provider, score: 80 });
    assert.equal(c.provider, provider);
    assert.equal(c.providerLabel, label);
  }
  assert.equal(providerLabel(''), 'Unknown source');
  assert.equal(providersTriedLabel(['cache', 'dvago', 'duckduckgo']),
    'Your approved image · DVago · DuckDuckGo');
  assert.equal(providersTriedLabel(['gemini', 'duckduckgo', 'gemini_query_duckduckgo']),
    'Gemini queries · DuckDuckGo · Gemini query → DuckDuckGo');
  const dual = normalizeCandidate({
    id: 9, image_url: 'https://x.example/dual.jpg',
    provider: 'chemistdirect+duckduckgo', agreement_count: 2,
    source_providers: ['chemistdirect', 'duckduckgo'], score: 93,
    score_reasons: ['dual_source_agreement', 'found_by_gemini_query_duckduckgo'],
  });
  assert.equal(dual.agreementCount, 2);
  assert.deepEqual(dual.sourceProviders, ['chemistdirect', 'duckduckgo']);
  assert.ok(dual.reasons[0].includes('2 independent sources'));
  assert.ok(dual.reasons[1].includes('Gemini-written query'));
  assert.deepEqual(
    normalizeProviderErrors([{ provider: 'naheed', code: 'robots_disallowed', message: 'robots' }, null]),
    [{ provider: 'naheed', providerLabel: 'Naheed', code: 'robots_disallowed', message: 'robots' }],
  );
  const card = normalizeBatchItem({
    entity: { entity_type: 'product', id: 5, name: 'Panadol Extra 500mg' },
    candidates: [{ id: 50, image_url: 'https://dvago.pk/a.jpg', provider: 'dvago', score: 90 }],
    providers_tried: ['cache', 'dvago'],
    provider_errors: [{ provider: 'naheed', code: 'robots_disallowed', message: 'robots' }],
  });
  assert.deepEqual(card.providersTried, ['cache', 'dvago']);
  assert.equal(card.providerErrors[0].providerLabel, 'Naheed');
  assert.deepEqual(batchCounts([card]).byProvider, { dvago: 1 });
  // Chain reason codes read as plain English.
  const reasons = normalizeCandidate({
    id: 2, image_url: 'https://x.example/b.jpg', provider: 'cache', score: 95,
    score_reasons: ['cache_same_barcode', 'barcode_exact_match', 'manual_google_pick', 'wikimedia_logo'],
  }).reasons;
  assert.ok(reasons[0].includes('already approved'));
  assert.ok(reasons[1].includes('barcode'));
  assert.ok(reasons[2].includes('picked this image yourself'));
});

test('manual Google candidate: URL validation + card merge, never auto-applied', async () => {
  const { normalizeBatchItem, validateManualImageUrl, withManualCandidate,
          buildBatchApplyPayload } = await util();
  assert.equal(validateManualImageUrl('https://cdn.example.pk/pack.jpg'), '');
  assert.ok(validateManualImageUrl('').includes('Paste the image URL'));
  assert.ok(validateManualImageUrl('not a url').includes('not a valid URL'));
  assert.ok(validateManualImageUrl('ftp://x.example/a.jpg').includes('http'));
  assert.ok(validateManualImageUrl('https://example.pk/product.html').includes('web page URL'));

  const card = normalizeBatchItem({
    entity: { entity_type: 'product', id: 9, name: 'Brufen 400mg' },
    candidates: [{ id: 90, image_url: 'https://dvago.pk/brufen.jpg', provider: 'dvago', score: 88 }],
  });
  card.manualUrl = 'https://cdn.example.pk/manual-brufen.jpg';
  const patch = withManualCandidate(card, {
    id: 91, image_url: 'https://cdn.example.pk/manual-brufen.jpg',
    provider: 'manual_google', score: 60, low_confidence: false,
    score_reasons: ['manual_google_pick'],
  });
  assert.equal(patch.candidates.length, 2);
  assert.equal(patch.candidateIdx, 0, 'manual pick is selected');
  assert.equal(patch.candidates[0].providerLabel, 'Manual Google pick');
  assert.equal(patch.checked, true, 'medium manual pick pre-ticked like other candidates');
  assert.equal(patch.manualUrl, '');
  // Still only a candidate: payload applies it only via Accept batch, and
  // unticking removes it — there is no auto-apply path.
  const merged = { ...card, ...patch };
  assert.deepEqual(buildBatchApplyPayload([merged]).approve.map((a) => a.candidate_id), [91]);
  merged.checked = false;
  assert.deepEqual(buildBatchApplyPayload([merged]).approve, []);
  // Re-adding the same image dedupes instead of duplicating the card.
  const again = withManualCandidate(merged, {
    id: 91, image_url: 'https://cdn.example.pk/manual-brufen.jpg',
    provider: 'manual_google', score: 60,
  });
  assert.equal(again.candidates.length, 2);
  // A low-confidence manual candidate would start unticked (normal rule).
  const lowPatch = withManualCandidate(card, {
    id: 92, image_url: 'https://cdn.example.pk/low.jpg',
    provider: 'manual_google', score: 30, low_confidence: true,
  });
  assert.equal(lowPatch.checked, false);
});

test('agent verdict fields: normalised when present, graceful when absent', async () => {
  const { normalizeCandidate, normalizeAiVerdict, isAiMismatch, sortCandidates,
          normalizeBatchItem, buildBatchApplyPayload, batchCounts,
          defaultBatchChecked } = await util();
  // Absent (today's backend): empty fields, no badge data, normal ticking.
  const plain = normalizeCandidate({ id: 1, image_url: 'https://x.example/a.jpg', score: 90 });
  assert.equal(plain.aiVerdict, '');
  assert.equal(plain.aiExplanation, '');
  assert.equal(plain.aiChecked, false);
  assert.equal(defaultBatchChecked(plain), true);
  assert.deepEqual(normalizeAiVerdict({}), {
    aiVerdict: '', aiVerdictLabel: '', aiVerdictTone: '',
    aiExplanation: '', aiChecked: false, aiCheckedAt: '',
  });
  // Present: match / mismatch / uncertain + explanation + checked stamp.
  const match = normalizeCandidate({ id: 2, image_url: 'https://x.example/b.jpg', score: 70,
    ai_verdict: 'match', ai_explanation: 'Pack shows Panadol Extra 500mg, 100 tablets.',
    ai_checked: '2026-12-15T10:00:00Z' });
  assert.equal(match.aiVerdictLabel, 'Agent: Match');
  assert.equal(match.aiVerdictTone, 'positive');
  assert.ok(match.aiExplanation.includes('Panadol Extra'));
  assert.equal(match.aiChecked, true);
  assert.equal(match.aiCheckedAt, '2026-12-15T10:00:00Z');
  const wrong = normalizeCandidate({ id: 3, image_url: 'https://x.example/c.jpg', score: 95,
    ai_verdict: 'mismatch', ai_explanation: 'This is the syrup, not tablets.', ai_checked: true });
  assert.equal(wrong.aiVerdictLabel, 'Agent: Mismatch');
  assert.equal(isAiMismatch(wrong), true);
  assert.equal(defaultBatchChecked(wrong), false, 'agent mismatch never pre-ticked');
  const unsure = normalizeCandidate({ id: 4, image_url: 'https://x.example/d.jpg',
    ai_verdict: 'uncertain', ai_checked: 1 });
  assert.equal(unsure.aiVerdictTone, 'uncertain');
  assert.equal(defaultBatchChecked(unsure), false, 'agent uncertain never pre-ticked');
  assert.equal(unsure.aiChecked, true);
  // Free-form verdict still displays (humanised, neutral tone).
  const odd = normalizeAiVerdict({ ai_verdict: 'needs-review', ai_explanation: 'Blurry pack.' });
  assert.equal(odd.aiVerdictLabel, 'Agent: Needs review');
  assert.equal(odd.aiVerdictTone, 'neutral');
  // Explanation alone (no verdict) still surfaces.
  const noteOnly = normalizeAiVerdict({ ai_explanation: 'Same brand, strength unreadable.' });
  assert.equal(noteOnly.aiExplanation, 'Same brand, strength unreadable.');
  // Sorting: agent match beats higher score; mismatch sinks last.
  assert.deepEqual(sortCandidates([wrong, plain, match]).map((c) => c.id), [2, 1, 3]);
  // Batch: mismatch card unticked, held out of payload until human override.
  const card = normalizeBatchItem({
    entity: { entity_type: 'product', id: 9, name: 'Panadol Extra' },
    candidates: [{ id: 90, image_url: 'https://x.example/c.jpg', score: 95,
      ai_verdict: 'mismatch', ai_explanation: 'Syrup, not tablets.', ai_checked: true }],
  });
  assert.equal(card.checked, false);
  card.checked = true; // force-tick without the confirm override
  assert.deepEqual(buildBatchApplyPayload([card]).approve, []);
  card.lowConfirmed = true; // human confirmed in the tick dialog
  assert.deepEqual(buildBatchApplyPayload([card]).approve.map((a) => a.candidate_id), [90]);
  const counts = batchCounts([card]);
  assert.equal(counts.agentChecked, 1);
  assert.equal(counts.agentMismatch, 1);
  // Page renders badge/reason only when present.
  const page = read('resources/js/pages/ImageFinder/index.jsx');
  for (const bit of ['function AgentVerdict', 'data-ai-verdict', 'data-ai-explanation',
                     'Checked by the agent', 'data-agent-summary',
                     'Agent says this is a different product']) {
    assert.ok(page.includes(bit), bit);
  }
  assert.ok(page.includes('(!candidate.aiVerdict && !candidate.aiExplanation && !candidate.aiChecked)'),
    'badge hidden when agent fields absent');
});

test('two-source single-go fill: panel wiring, review rows unticked for wrong strength/variant/disagreement', async () => {
  const { normalizeDvagoStatus, buildDvagoReviewPayload, dvagoProgressPercent } = await util();
  const status = normalizeDvagoStatus({
    run: { id: 5, status: 'done', total: 20 },
    counts: { total: 20, done: 20, filled: 11, review: 6, not_found: 3, pending: 0 },
    review: [
      { item_id: 1, product_id: 11, product_name: 'Brufen 400mg Tablet', status: 'review',
        reason: 'wrong_strength', message: 'Strength does not match',
        candidates: [
          { id: 101, title: 'Brufen Tablets 200mg', image_url: 'https://dvago.pk/b.jpg', score: 90, provider: 'dvago' },
          { id: 105, title: 'Brufen 600mg', image_url: 'https://product.dawaai.pk/400/b.webp', score: 88, provider: 'dawaai' },
        ] },
      { item_id: 2, product_id: 12, product_name: 'Glucophage 500mg Tablet', status: 'review',
        reason: 'variant', message: 'Different variant',
        candidate: { id: 102, title: 'Glucophage-XR Tablets 500mg', image_url: 'https://dvago.pk/g.jpg', score: 90 } },
      { item_id: 3, product_id: 13, product_name: 'Ventolin Inhaler', status: 'not_found',
        reason: 'not_found', message: 'Not found on DVago.', candidate: null },
      { item_id: 4, product_id: 14, product_name: 'Panadol 500mg Tablet', status: 'review',
        reason: 'download_failed', message: 'Exact match, save failed',
        candidate: { id: 104, title: 'Panadol Tablets 500mg', image_url: 'https://dvago.pk/p.jpg', score: 95 } },
    ],
  });
  assert.equal(status.counts.filled, 11);
  assert.equal(dvagoProgressPercent(status.counts), 100);
  assert.equal(status.review[0].checked, false, 'wrong strength starts unticked');
  assert.equal(status.review[1].checked, false, 'variant starts unticked');
  assert.equal(status.review[2].candidate, null, 'not found has no candidate');
  assert.equal(status.review[3].checked, true, 'exact-but-unsaved starts ticked');
  // Both sources side by side, labelled, neither pre-ticked.
  assert.deepEqual(status.review[0].candidates.map((c) => c.providerLabel), ['DVago', 'Dawaai']);
  assert.equal(status.review[0].checkedCandidateId, null);
  // Ticking the Dawaai candidate puts ITS id in the payload.
  status.review[0].checkedCandidateId = 105;
  status.review[2].skip = true;
  assert.deepEqual(buildDvagoReviewPayload(status.review), { approve: [105, 104], skip: [3] });

  const page = read('resources/js/pages/ImageFinder/index.jsx');
  assert.ok(page.indexOf('<DvagoFillPanel') > page.indexOf('export function ImageFinderBatch'),
    'panel is rendered by the main tab component, not inside itself');
  for (const bit of ['Fill all images', 'DVago and Dawaai', 'No system is 100%',
                     'data-dvago-fill', 'data-dvago-fill-start',
                     'data-dvago-fill-progress', 'data-dvago-review-list',
                     'data-dvago-review-candidates',
                     '/api/image-finder/dvago-fill/start', '/api/image-finder/dvago-fill/status',
                     '/api/image-finder/dvago-fill/cancel', '/api/image-finder/dvago-fill/review/apply',
                     'Exact matches fill', 'one review list', 'Cancel fill']) {
    assert.ok(!page.includes('100% accurate') && !page.includes('100 accurate'),
      'panel never claims 100% accuracy');
    assert.ok(page.includes(bit), bit);
  }
});

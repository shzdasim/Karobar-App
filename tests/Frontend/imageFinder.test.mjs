// AI Image Finder frontend helpers + wiring.
// Core safety rule: an image is only applied by a person clicking Approve
// on one candidate. No auto-apply, no bulk-approve anywhere.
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
    score_reasons: ['exact_name_match', 'pack_size_match', 'partial_name_match_2_of_3'],
  });
  assert.equal(c.score, 0.88);
  assert.equal(c.sourceName, 'pharmacy.example.com');
  assert.deepEqual(c.reasons, [
    'Product name matches exactly', 'Pack size matches',
    'Name partly matches (2 of 3 words)',
  ]);

  const sorted = sortCandidates([
    normalizeCandidate({ id: 1, score: null }),
    normalizeCandidate({ id: 2, score: 0.5 }),
    normalizeCandidate({ id: 3, score: 0.95 }),
  ]);
  assert.deepEqual(sorted.map((x) => x.id), [3, 2, 1]);
});

test('settings parse: disabled by default, real provider list, key write-only', async () => {
  const { parseImageFinderSettings, providerMeta } = await util();
  const d = parseImageFinderSettings({});
  assert.equal(d.enabled, false);
  assert.equal(d.provider, 'google');
  assert.equal(d.hasApiKey, false);
  assert.deepEqual(d.providers.map((p) => p.value), ['google'],
    'Google only — no DuckDuckGo/Bing/custom provider');

  const on = parseImageFinderSettings({
    image_finder_enabled: 1, image_finder_provider: 'google', has_api_key: true, image_finder_google_cx: 'cx-123',
  });
  assert.equal(on.enabled, true);
  assert.equal(providerMeta(on).needs_key, true);
  assert.equal(providerMeta(on).needs_cx, true);
  assert.equal(on.googleCx, 'cx-123');
});

test('settings payload: blank key keeps stored key, clear flag explicit', async () => {
  const { buildSettingsPayload } = await util();
  // Blank key = omitted (backend keeps stored key); clear = "" explicitly.
  assert.deepEqual(
    buildSettingsPayload({ enabled: true, maxResults: 12, apiKey: '  ', googleCx: ' cx-9 ' }),
    { image_finder_enabled: 1, image_finder_provider: 'google', image_finder_google_cx: 'cx-9', image_finder_max_results: 12 },
  );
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
                    '/api/image-finder/search', '/reject', '/skip']) {
    assert.ok(page.includes(ep), ep);
  }
  for (const label of ['Batch mode', 'Accept batch', 'load next', 'Search again',
                       'Reject', 'Skip', 'Apply this Google image', 'Apply name placeholder',
                       'Google Images only', 'data-name-placeholder', 'Low-confidence match',
                       'Nothing is applied automatically', 'data-image-finder-batch-grid',
                       'sessionStorage']) {
    assert.ok(page.includes(label), label);
  }
  assert.ok(page.includes('size: BATCH_SIZE'));
  assert.ok(page.includes('buildBatchApplyPayload'));
  assert.ok(!/auto[- ]?(apply|approve)/i.test(page.replace('Nothing is applied automatically','')), 'no auto approve');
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
  // No Google image -> black/white name placeholder, pre-ticked, in payload.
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
    candidates: [], error: 'Google Images search failed', no_image_found: false,
  });
  assert.equal(errCard.checked, false);
});

test('settings card: Google only, cx + masked key, setup steps', () => {
  const card = read('resources/js/components/settings/ImageFinderSetting.jsx');
  assert.ok(card.includes('/api/image-finder/settings'));
  assert.ok(card.includes('type={showKey ? "text" : "password"}'), 'key field masked');
  assert.ok(card.includes('stored on the server only'));
  assert.ok(card.includes('never sent back to the browser'));
  assert.ok(card.includes('Leave the field blank to'));
  assert.ok(card.includes('data-image-finder-settings'));
  assert.ok(card.includes('Google Images only'));
  assert.ok(card.includes('Search Engine ID (cx)'));
  assert.ok(card.includes('Custom Search API'));
  assert.ok(!/DuckDuckGo|Bing/.test(card), 'no other search engine in settings');
  // In-page guide: how to get cx + API key, official links, test button.
  assert.ok(card.includes('data-image-finder-google-guide'));
  assert.ok(card.includes('How to get the Search Engine ID (cx) and Google API key'));
  for (const link of [
    'https://programmablesearchengine.google.com/controlpanel/create',
    'https://console.cloud.google.com/projectcreate',
    'https://console.cloud.google.com/apis/library/customsearch.googleapis.com',
    'https://console.cloud.google.com/apis/credentials',
  ]) assert.ok(card.includes(link), link);
  for (const step of ['Sites to search', '50 domains', 'naheed.pk', 'dvago.pk', 'chemistdirect.pk', 'khalidpharmacy.com', 'servaid.com.pk', 'gsk.com', 'abbott.com.pk', 'Copy sites list', 'data-image-finder-sites-to-search', 'only these domains', 'Image search ON',
                      'Create credentials → API key', 'Restrict key → Custom Search API',
                      'Paste it into', 'Test connection', '100 free searches per day',
                      '1 Jan 2027', 'data-image-finder-test-connection',
                      '/api/image-finder/test-connection', 'data-image-finder-test-result']) {
    assert.ok(card.includes(step), step);
  }
  // The card never renders a full key value from the server.
  assert.ok(!card.includes('data.api_key') && !card.includes('settings.apiKey}'));
});

test('route + sidebar + settings tab wiring', () => {
  const routes = read('resources/js/routes/index.jsx');
  assert.ok(routes.includes('path="/image-finder"'));
  assert.ok(routes.includes('pages/ImageFinder/index.jsx'));
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.ok(sidebar.includes('name: "Image Finder"'));
  assert.ok(sidebar.includes('path: "/image-finder"'));
  const setting = read('resources/js/pages/Setting.jsx');
  assert.ok(setting.includes('ImageFinderSetting'));
  assert.ok(setting.includes('image finder photo picture'));
});

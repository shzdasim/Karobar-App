// Perf Batch 5 lane 1 (audit M1+M2): memoised retail invoice row +
// signal-aware GET dedupe/cache. No functionality change: qty preset
// select (type 4 = 4, not 14), keyboard flow, live Avail and
// money/stock freshness must be exactly as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  mappedRowBatches,
  computeUsedBatchesByRow,
  retailRowPropsEqual,
} from '../../resources/js/utils/invoiceRowCore.js';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

/* ---------- M1: usedBatches equivalence with the old inline code ---------- */

function oldUsedBatches(items, i) {
  const eqId = (a, b) => String(a ?? '') === String(b ?? '');
  const it = items[i];
  return items
    .filter((row, idx) => idx !== i && eqId(row.product_id, it.product_id))
    .map((row) => (row.batch_number ? String(row.batch_number).trim() : (row.is_unbatched ? '__unbatched__' : '')))
    .filter(Boolean);
}

test('computeUsedBatchesByRow matches the old per-row inline expression', () => {
  const items = [
    { product_id: 5, batch_number: ' B1 ', is_unbatched: false },
    { product_id: '5', batch_number: 'B2', is_unbatched: false },
    { product_id: 5, batch_number: '', is_unbatched: true },
    { product_id: 9, batch_number: 'B1', is_unbatched: false },
    { product_id: '', batch_number: 'BX', is_unbatched: false },
    { product_id: null, batch_number: '', is_unbatched: true },
    { product_id: 9, batch_number: '', is_unbatched: false },
    { product_id: 5, batch_number: 'B1', is_unbatched: false },
  ];
  const got = computeUsedBatchesByRow(items);
  items.forEach((_, i) => assert.deepEqual(got[i], oldUsedBatches(items, i), `row ${i}`));
  assert.deepEqual(computeUsedBatchesByRow([]), []);
  assert.deepEqual(computeUsedBatchesByRow(null), []);
});

test('mappedRowBatches: in-stock only, normalised, identity-stable per source', () => {
  const source = [
    { batch_number: 'B1', available_units: 5 },
    { batch: 'B2', available_units: 0 },
    { batch: 'B3', available_units: 2 },
    { batch_number: '', is_unbatched: true, available_units: 7 },
  ];
  const a = mappedRowBatches(source);
  // '' || undefined === undefined: identical to the old inline map.
  assert.deepEqual(a.map((b) => b.batch_number), ['B1', 'B3', undefined]);
  assert.equal(mappedRowBatches(source), a, 'same source array -> same mapped array');
  assert.notEqual(mappedRowBatches([...source]), a, 'refetched list -> new array');
  assert.deepEqual(mappedRowBatches(undefined), []);
  assert.equal(mappedRowBatches([]), mappedRowBatches(null), 'shared empty array');
});

test('retailRowPropsEqual: untouched row skips, real changes render', () => {
  const refs = { current: [] };
  const cb = () => {};
  const base = {
    it: { id: 'r1', quantity: 2 }, i: 3, isDark: false, rowId: 'row-3',
    products: [], batches: [], productRefs: refs, batchRefs: refs,
    qtyRefs: refs, priceRefs: refs, discRefs: refs,
    onRemoveRow: cb, onProductSelect: cb, onBatchSelect: cb, onItemChange: cb,
    onAddRow: cb, onRefreshProducts: cb, onKeyNav: cb, onFocusRow: cb, onSubstitute: cb,
    rowMessages: [], usedBatches: ['B1'], productValue: { id: 5, name: 'Panadol' },
  };
  // Recreated-but-equal small arrays / fallback object: skip render.
  assert.equal(retailRowPropsEqual(base, {
    ...base, rowMessages: [], usedBatches: ['B1'], productValue: { id: '5', name: 'Panadol' },
  }), true);
  // Edited row (new item object): render.
  assert.equal(retailRowPropsEqual(base, { ...base, it: { ...base.it, quantity: 4 } }), false);
  // Avail refresh replaces the item: render (live Avail must show).
  assert.equal(retailRowPropsEqual(base, { ...base, it: { ...base.it, current_quantity: '15' } }), false);
  // Index shift after remove, theme, picker list, batch list, errors: render.
  assert.equal(retailRowPropsEqual(base, { ...base, i: 2 }), false);
  assert.equal(retailRowPropsEqual(base, { ...base, isDark: true }), false);
  assert.equal(retailRowPropsEqual(base, { ...base, products: [] }), false);
  assert.equal(retailRowPropsEqual(base, { ...base, batches: [] }), false);
  assert.equal(retailRowPropsEqual(base, { ...base, rowMessages: ['bad qty'] }), false);
  assert.equal(retailRowPropsEqual(base, { ...base, usedBatches: ['B2'] }), false);
});

/* ---------- M1: retail form wiring (source guards) ---------- */

test('retail form: memo row, stable callbacks, qty-select + keyboard preserved', () => {
  const src = readSrc('resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx');
  assert.match(src, /export const RetailInvoiceRow = memo\(function RetailInvoiceRow/);
  assert.match(src, /\}, retailRowPropsEqual\);/);
  assert.match(src, /const onItemChange = useCallback\(/);
  assert.match(src, /rowHandlersRef\.current\.handleItemChange/);
  assert.match(src, /usedBatchesByRow = useMemo\(\(\) => computeUsedBatchesByRow\(form\.items\)/);
  // No per-row O(n) work left in the render map.
  assert.doesNotMatch(src, /usedBatches=\{form\.items/);
  assert.doesNotMatch(src, /productIndex\(products\)\.get/);
  // Qty preset select fix untouched: product/batch select focus qty with select.
  assert.match(src, /focusSoon\(\s*\(\) => qtyRefs\.current\[rowIndex\], \{ select: true \}\)/);
  assert.match(src, /\{ select: !hasAssignedBatches \}/);
  // Qty/disc focus still selects the field text (type-over).
  const rowSection = src.slice(src.indexOf('RetailInvoiceRow = memo'), src.indexOf('export default function SaleInvoiceRetailForm'));
  assert.equal((rowSection.match(/e\.target\.select\(\)/g) || []).length, 2);
  assert.match(rowSection, /name="quantity"/);
  assert.match(rowSection, /data-label="Available"/);
  // Live Avail window-return refresh untouched.
  assert.match(src, /window\.addEventListener\("focus", onReturn\)/);
  assert.match(src, /refreshRowsCurrentQuantity\(prev\.items, batchMap\)/);
});

/* ---------- M2: cache freshness rules ---------- */

// axiosSetup reads localStorage/window only inside init/handlers.
globalThis.localStorage = { getItem: () => 'test-token', removeItem: () => {} };
globalThis.window = { addEventListener: () => {}, dispatchEvent: () => {}, location: { pathname: '/x' } };
const axios = (await import('axios')).default;
const { getCacheTtlForUrl, isFreshnessCriticalUrl, initAxiosAuth, clearApiCache } =
  await import('../../resources/js/context/axiosSetup.js');

test('freshness: dashboard/ledger/cash/credit GETs are never cached', () => {
  const neverCached = [
    '/api/dashboard/overview?range=today',
    '/api/dashboard/near-expiry',
    '/api/customer-ledger?customer_id=7',
    '/api/supplier-ledger?supplier_id=7',
    '/api/cash-drawer/session',
    '/api/customers/7/credit-summary',
    // pre-existing stock/price rules still hold
    '/api/products/search?q=panadol',
    '/api/products/123/batches?include_unbatched=1',
  ];
  for (const url of neverCached) {
    assert.equal(isFreshnessCriticalUrl(url), true, url);
    assert.equal(getCacheTtlForUrl(url), 0, url);
  }
  // Session config + ordinary burst cache unchanged.
  assert.equal(getCacheTtlForUrl('/api/settings'), 60_000);
  assert.equal(getCacheTtlForUrl('/api/customers/search?limit=50'), 5_000);
  assert.equal(getCacheTtlForUrl('/api/accounts?active_only=1'), 5_000);
});

/* ---------- M2: signal requests dedupe/cache with per-caller abort ---------- */

let underlying = 0;
let underlyingConfigs = [];
axios.get = (url, config) => {
  underlying += 1;
  underlyingConfigs.push({ url, signal: config?.signal ?? null });
  return new Promise((resolve) =>
    setTimeout(() => resolve({ status: 200, data: { url, n: underlying } }), 15)
  );
};
initAxiosAuth();

test('signal GETs: concurrent identical requests share one underlying fetch', async () => {
  clearApiCache();
  underlying = 0; underlyingConfigs = [];
  const c1 = new AbortController();
  const c2 = new AbortController();
  const [a, b] = await Promise.all([
    axios.get('/api/brands/search', { params: { q: 'x' }, signal: c1.signal }),
    axios.get('/api/brands/search', { params: { q: 'x' }, signal: c2.signal }),
  ]);
  assert.equal(underlying, 1, 'one network request for two signal callers');
  assert.equal(underlyingConfigs[0].signal, null, 'shared request carries no caller signal');
  assert.deepEqual(a.data, b.data);
  assert.notEqual(a.data, b.data, 'each caller gets its own clone');
});

test('signal GETs: repeat within TTL served from cache, still abortable', async () => {
  const before = underlying;
  const c = new AbortController();
  const res = await axios.get('/api/brands/search', { params: { q: 'x' }, signal: c.signal });
  assert.equal(underlying, before, 'no new network request within TTL');
  assert.equal(res.data.url, '/api/brands/search');

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    axios.get('/api/brands/search', { params: { q: 'x' }, signal: aborted.signal }),
    (err) => axios.isCancel(err),
    'already-aborted caller rejects as canceled, even on a cache hit'
  );
  assert.equal(underlying, before);
});

test('signal GETs: aborting one caller does not cancel the shared fetch', async () => {
  clearApiCache();
  underlying = 0;
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = axios.get('/api/suppliers/search', { params: { q: 'y' }, signal: c1.signal });
  const p2 = axios.get('/api/suppliers/search', { params: { q: 'y' }, signal: c2.signal });
  c1.abort();
  await assert.rejects(p1, (err) => axios.isCancel(err));
  const res = await p2;
  assert.equal(res.status, 200);
  assert.equal(underlying, 1);
  // The completed shared fetch populated the cache for the next caller.
  const c3 = new AbortController();
  await axios.get('/api/suppliers/search', { params: { q: 'y' }, signal: c3.signal });
  assert.equal(underlying, 1, 'cache populated despite the other caller aborting');
});

test('freshness-critical GETs pass through with caller signal untouched', async () => {
  underlying = 0; underlyingConfigs = [];
  const c = new AbortController();
  await axios.get('/api/products/search', { params: { q: 'panadol' }, signal: c.signal });
  await axios.get('/api/products/search', { params: { q: 'panadol' }, signal: c.signal });
  await axios.get('/api/dashboard/overview', { signal: c.signal });
  await axios.get('/api/dashboard/overview', { signal: c.signal });
  assert.equal(underlying, 4, 'stock/dashboard GETs are never deduped or cached');
  assert.ok(underlyingConfigs.every((cfg) => cfg.signal === c.signal), 'signal passed through');
});

test('cache:false still bypasses; clearApiCache forces refetch', async () => {
  clearApiCache();
  underlying = 0;
  await axios.get('/api/brands/search', { params: { q: 'z' } });
  await axios.get('/api/brands/search', { params: { q: 'z' } });
  assert.equal(underlying, 1);
  await axios.get('/api/brands/search', { params: { q: 'z' }, cache: false });
  assert.equal(underlying, 2);
  clearApiCache();
  await axios.get('/api/brands/search', { params: { q: 'z' } });
  assert.equal(underlying, 3);
});

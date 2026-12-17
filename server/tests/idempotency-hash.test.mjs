// Server idempotency fingerprint contract (companion to
// tests/Frontend/financialIdempotency.test.mjs): the frontend mints a
// fresh key exactly when this hash would change, and reuses the key
// exactly when it would not. Pins the hash inputs so the two sides
// cannot drift into false 409s (same key, hash differs) or false
// replays (different payload, hash same).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `idem-hash-${process.pid}-`));
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');

const require = createRequire(import.meta.url);
const { fingerprint, canonicalize, matchOperation } = require('../src/services/idempotency.js');

const req = (over = {}) => ({
  method: 'PUT',
  path: '/api/sale-invoices/7',
  query: {},
  body: { items: [{ product_id: 1, quantity: 1 }], total: 100 },
  ...over,
});

test('hash changes when the edited product changes, stable on identical retry', () => {
  assert.equal(fingerprint(req()), fingerprint(req()));
  assert.notEqual(
    fingerprint(req()),
    fingerprint(req({ body: { items: [{ product_id: 2, quantity: 1 }], total: 100 } })),
  );
  assert.notEqual(fingerprint(req()), fingerprint(req({ path: '/api/sale-invoices/8' })));
  assert.notEqual(fingerprint(req()), fingerprint(req({ method: 'DELETE' })));
});

test('hash ignores the key itself, method spoof, key order and numeric-string form', () => {
  const a = req({ body: { total: '100', idempotency_key: 'k1', _method: 'PUT', items: [{ quantity: '1', product_id: 1 }] } });
  const b = req({ body: { items: [{ product_id: 1, quantity: 1 }], total: 100, idempotency_key: 'k2' } });
  assert.equal(fingerprint(a), fingerprint(b));
  assert.deepEqual(canonicalize({ b: '42', a: 1 }), { a: 1, b: 42 });
});

test('hash includes the query string (frontend fingerprint must too)', () => {
  assert.notEqual(
    fingerprint(req({ query: { account_id: '1' } })),
    fingerprint(req({ query: { account_id: '2' } })),
  );
  assert.equal(
    fingerprint(req({ query: { _method: 'PUT' } })),
    fingerprint(req()),
    '_method spoof field is excluded',
  );
});

test('uploaded-file paths normalise so a re-upload retry hashes equal', () => {
  const a = req({ body: { image: 'uploads/1734000000000-abc123-pack.png' } });
  const b = req({ body: { image: 'uploads/1734000009999-xyz789-pack.png' } });
  assert.equal(fingerprint(a), fingerprint(b));
});

test('edit operations are covered; entity-create ops are mutex-only', () => {
  assert.equal(matchOperation('PUT', '/api/sale-invoices/7')?.name, 'PUT /api/sale-invoices/:id');
  assert.equal(matchOperation('PUT', '/api/purchase-invoices/7')?.name, 'PUT /api/purchase-invoices/:id');
  assert.equal(matchOperation('POST', '/api/sale-invoices')?.record, false);
  assert.equal(matchOperation('POST', '/api/payments')?.record, false);
  assert.equal(matchOperation('POST', '/api/home-issues')?.name, 'POST /api/home-issues');
});

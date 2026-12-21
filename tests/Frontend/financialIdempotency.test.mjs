// Multi-terminal Phase 0.5 frontend pins: every financial mutation sends
// an idempotency key, generated per user action, reused on retry of the
// same action, fresh for a new action (incl. an identical repeat after
// success). Behavioural tests import the util directly; wiring is pinned
// by source contract (no DOM harness in this repo).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  attachIdempotencyKey,
  clearIdempotencySlotOnSuccess,
  isFinancialMutation,
  _resetIdempotencySlots,
} from '../../resources/js/utils/idempotency.js';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('covered financial mutations are recognised, others are not', () => {
  for (const [method, url] of [
    ['post', '/api/sale-invoices'],
    ['post', '/api/purchase-invoices'],
    ['post', '/api/purchase-invoices/12?_method=PUT'],
    ['delete', '/api/purchase-invoices/12'],
    ['post', '/api/payments'],
    ['post', '/api/payments/3/reverse'],
    ['post', '/api/sale-returns'],
    ['post', '/api/purchase-returns/4?_method=PUT'],
    ['post', '/api/cash-drawer/transaction'],
    ['post', '/api/cash-drawer/close'],
    ['post', '/api/expenses'],
    ['post', '/api/accounts/transfer'],
    ['post', '/api/accounts/2/adjust'],
    ['post', '/api/accounting/journal-entries'],
    ['post', '/api/stock-adjustments'],
    ['post', '/api/supplier-ledger/settle-invoice'],
    ['post', '/api/hr/payroll-runs/1/pay-all'],
    // Full-page test: HR advance edit/delete move treasury money and
    // are covered server-side; the frontend mirror must send keys.
    ['put', '/api/hr/advances/7'],
    ['delete', '/api/hr/advances/7'],
    ['post', '/api/sale-invoices/9/convert-home-use'],
    ['post', '/api/invoice-drafts/9/post'],
    // Phase 1A: PO receive carries a header key too (server-mode
    // mandatory idempotency); receipt_key mechanism unchanged.
    ['post', '/api/purchase-orders/3/receive'],
  ]) {
    assert.equal(isFinancialMutation({ method, url, data: {} }), true, `${method} ${url}`);
  }
  for (const [method, url] of [
    ['get', '/api/sale-invoices'],
    ['post', '/api/login'],
    ['post', '/api/customers'],
    ['put', '/api/products/3'],
    ['post', '/api/whatsapp/send'],
    ['post', '/api/settings'],
    ['post', '/api/purchase-orders'],
  ]) {
    assert.equal(isFinancialMutation({ method, url, data: {} }), false, `${method} ${url}`);
  }
});

test('key lifecycle: per action, reused on retry, fresh after success or new payload', () => {
  _resetIdempotencySlots();
  const cfg = () => ({ method: 'post', url: '/api/expenses', data: { amount: 50, date: '2026-12-12' }, headers: {} });
  const first = cfg();
  const key1 = attachIdempotencyKey(first);
  assert.ok(key1);
  assert.equal(first.headers['Idempotency-Key'], key1);
  // Retry of the same action (failure / lost response): same key.
  const retry = cfg();
  assert.equal(attachIdempotencyKey(retry), key1);
  // Different payload = different action: fresh key, no false 409.
  const other = { method: 'post', url: '/api/expenses', data: { amount: 60, date: '2026-12-12' }, headers: {} };
  const keyOther = attachIdempotencyKey(other);
  assert.notEqual(keyOther, key1);
  // Success ends the action: an identical repeat is a new action.
  clearIdempotencySlotOnSuccess(other);
  const repeat = { method: 'post', url: '/api/expenses', data: { amount: 60, date: '2026-12-12' }, headers: {} };
  assert.notEqual(attachIdempotencyKey(repeat), keyOther);
});

test('existing body/header keys are left untouched (sale POS + payment modal)', () => {
  _resetIdempotencySlots();
  const sale = { method: 'post', url: '/api/sale-invoices', data: { idempotency_key: 'pos-key-1', total: 10 }, headers: {} };
  assert.equal(attachIdempotencyKey(sale), 'pos-key-1');
  assert.equal(sale.headers['Idempotency-Key'], undefined);
  const pay = { method: 'post', url: '/api/payments', data: { amount: 5 }, headers: { 'Idempotency-Key': 'given' } };
  assert.equal(attachIdempotencyKey(pay), 'given');
  const get = { method: 'get', url: '/api/expenses', headers: {} };
  assert.equal(attachIdempotencyKey(get), null);
});

test('axios interceptor attaches keys and clears slots on success', () => {
  const src = readSrc('resources/js/context/axiosSetup.js');
  assert.match(src, /attachIdempotencyKey\(config\)/);
  assert.match(src, /clearIdempotencySlotOnSuccess\(r\?\.config\)/);
  assert.match(src, /from "\.\.\/utils\/idempotency\.js"/);
});

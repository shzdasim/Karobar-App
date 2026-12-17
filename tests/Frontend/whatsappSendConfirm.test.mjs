// Audit 2026-12-17 lane: WhatsApp bulk/refill confirm+preview+agent
// warning, labelled/searchable caps (Refills 200/100, Insurance 100),
// search debounce, global typeset/contrast floor, detector violet/bounce.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  summarizeRecipients,
  canConfirmSend,
} from '../../resources/js/utils/whatsappSendConfirm.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('summarizeRecipients counts phone / no-phone', () => {
  assert.deepEqual(
    summarizeRecipients([
      { name: 'A', phone: '0300' },
      { name: 'B', phone: '' },
      { name: 'C' },
      { name: 'D', phone: '  ' },
    ]),
    { total: 4, withPhone: 1, withoutPhone: 3 },
  );
  assert.deepEqual(summarizeRecipients(), { total: 0, withPhone: 0, withoutPhone: 0 });
});

test('canConfirmSend: only with agent ok, a reachable recipient, not busy', () => {
  const rcpts = [{ name: 'A', phone: '0300' }];
  assert.equal(canConfirmSend({ agentCheck: { ok: true }, recipients: rcpts }), true);
  assert.equal(canConfirmSend({ agentCheck: { ok: false }, recipients: rcpts }), false);
  assert.equal(canConfirmSend({ agentCheck: null, recipients: rcpts }), false);
  assert.equal(canConfirmSend({ agentCheck: { ok: true }, recipients: [{ name: 'B' }] }), false);
  assert.equal(canConfirmSend({ agentCheck: { ok: true }, recipients: rcpts, sending: true }), false);
  assert.equal(canConfirmSend({ agentCheck: { ok: true }, recipients: rcpts, checking: true }), false);
});

test('confirm modal checks agent, previews, blocks blind send', () => {
  const modal = read('resources/js/components/WhatsAppSendConfirm.jsx');
  assert.ok(modal.includes('/api/settings/whatsapp-agent/status'));
  assert.ok(modal.includes('interpretAgentStatus'));
  assert.ok(modal.includes('role="dialog"'));
  assert.ok(modal.includes('aria-modal="true"'));
  assert.ok(modal.includes('Message preview'));
  assert.ok(modal.includes('Nothing will be sent until WhatsApp is'));
  assert.ok(modal.includes('disabled={!canSend}'));
  assert.ok(modal.includes('aria-label="Close without sending"'));
});

test('customers bulk: button opens confirm, send only from confirm', () => {
  const page = read('resources/js/pages/Customers/index.jsx');
  assert.ok(page.includes('onClick={openBulkConfirm}'));
  assert.ok(!page.includes('onClick={() => handleBulkSendReminders(true)}'));
  assert.ok(page.includes('<WhatsAppSendConfirm'));
  assert.ok(page.includes('/refill-reminder-preview'));
  // The POST still exists, reached via onConfirm.
  assert.ok(page.includes('/api/customers/send-bulk-refill-reminders'));
});

test('refills: WhatsApp opens confirm with server preview; preview shares send builder', () => {
  const page = read('resources/js/pages/Refills/index.jsx');
  assert.ok(page.includes('onClick={() => openWaConfirm(plan)}'));
  assert.ok(!page.includes('onClick={() => act(plan, "whatsapp")}'));
  assert.ok(page.includes('/whatsapp-preview'));
  const route = read('server/src/routes/refill.js');
  assert.ok(route.includes("'/refills/plans/:id/whatsapp-preview'"));
  assert.ok(route.includes('planWhatsAppMessage(plan, settings)'));
  // Preview is read-only: no send/record in that handler.
  const handler = route.split('whatsapp-preview')[1].split('router.post')[0];
  assert.ok(!handler.includes('sendWhatsAppMessage'));
  assert.ok(!handler.includes('recordEvent'));
});

test('caps labelled + searchable: refills selects, insurance claims', () => {
  const refills = read('resources/js/pages/Refills/index.jsx');
  assert.ok(refills.includes('type above to search all'));
  assert.ok(refills.includes('per_page: 200, search:'));
  assert.ok(refills.includes('per_page: 100, search:'));
  assert.ok(refills.includes('customersTotal'));
  assert.ok(refills.includes('productsTotal'));
  const ins = read('resources/js/pages/Insurance/index.jsx');
  assert.ok(ins.includes('list is capped; search or filter to narrow it'));
  assert.ok(ins.includes('claimsTotal'));
  assert.ok(ins.includes('Show up to 200'));
});

test('search debounce + stale guard on refills and insurance', () => {
  for (const f of ['resources/js/pages/Refills/index.jsx', 'resources/js/pages/Insurance/index.jsx']) {
    const page = read(f);
    assert.ok(page.includes('useDebouncedValue'), f);
    assert.ok(page.includes('loadSeq'), f);
    assert.ok(page.includes('stale response'), f);
  }
  const hook = read('resources/js/hooks/useDebouncedValue.js');
  assert.ok(hook.includes('setTimeout'));
  assert.ok(hook.includes('clearTimeout'));
});

test('global typeset/contrast floor in shared CSS, screen only', () => {
  const css = read('resources/css/app.css');
  const lane = css.split('Audit 2026-12-17 typeset/contrast floor')[1];
  assert.ok(lane.includes('@media screen'));
  assert.ok(lane.includes('font-size: 12px'));
  for (const cls of ['text-\\[9px\\]', 'text-\\[10px\\]', 'text-\\[11px\\]']) {
    assert.ok(lane.includes(cls), cls);
  }
  assert.ok(lane.includes('html:not(.dark) .text-gray-400'));
  assert.ok(lane.includes('#5b6a7e'));
  assert.ok(lane.includes('.bg-teal-600 { background-color: #0f766e; }'));
  assert.ok(lane.includes('.bg-emerald-500 { background-color: #047857; }'));
  assert.ok(lane.includes('.ui-btn-icon-only { min-width: 32px; min-height: 32px; }'));
});

test('shared Button: icon-only aria-label falls back to title', () => {
  const btn = read('resources/js/components/ui/Button.jsx');
  assert.ok(btn.includes('aria-label={ariaLabel || (iconOnly ? title : undefined)}'));
});

test('detector: no violet/purple in PartyCredits/Accounting, no bounce in Backups', () => {
  for (const f of ['resources/js/pages/Payments/PartyCredits.jsx', 'resources/js/pages/Accounting/index.jsx']) {
    assert.ok(!/\b(violet|purple)-/.test(read(f)), f);
  }
  assert.ok(!read('resources/js/pages/Backups/Index.jsx').includes('animate-bounce'));
});

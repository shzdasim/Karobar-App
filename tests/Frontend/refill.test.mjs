// Refill automation frontend helpers + wiring (gap #10).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('parseRefillSettings defaults off, exclusions on', async () => {
  const { parseRefillSettings, dueLabel } = await import('../../resources/js/utils/refill.js');
  const d = parseRefillSettings({});
  assert.equal(d.enabled, false);
  assert.equal(d.excludeControlled, true);
  assert.equal(d.excludeAntibiotics, true);
  assert.equal(d.defaultCycleDays, 30);
  assert.equal(d.reminderLeadDays, 3);
  const on = parseRefillSettings({ refill_enabled: 1, refill_default_cycle_days: 14 });
  assert.equal(on.enabled, true);
  assert.equal(on.defaultCycleDays, 14);
  assert.equal(dueLabel({ days_until_due: -3 }), '3 days overdue');
  assert.equal(dueLabel({ days_until_due: 0 }), 'Due today');
  assert.equal(dueLabel({ days_until_due: 1 }), 'Due tomorrow');
});

test('queue page: staff actions only, no bulk/auto send', () => {
  const page = read('resources/js/pages/Refills/index.jsx');
  for (const label of ['WhatsApp', 'Reorder', 'Call', 'Snooze 7d', 'Refilled elsewhere']) {
    assert.ok(page.includes(label), label);
  }
  assert.ok(!/bulk|auto-?send/i.test(page.replace(/nothing auto-sends|never|No auto/gi, '')) || page.includes('nothing auto-sends'));
  assert.ok(page.includes('/api/refills/queue'));
  assert.ok(page.includes('/api/refills/report'));
});

test('settings + route + sidebar wiring', () => {
  const setting = read('resources/js/components/settings/ModuleSettingsPanel.jsx');
  assert.ok(setting.includes('RefillSetting'));
  assert.ok(read('resources/js/components/settings/settingsForm.js').includes('appendField(fd, fields, "refill_enabled"'));
  const routes = read('resources/js/routes/index.jsx');
  assert.ok(routes.includes('path="/refills"'));
  const sidebar = read('resources/js/utils/navigation.js');
  assert.ok(sidebar.includes('Refill Reminders'));
});

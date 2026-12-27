// Backup encryption Phase 1 frontend wiring: card states, restore
// secret field only for encrypted backups, settings status tile.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('encryption card: two-step setup, recovery once, honest warnings', () => {
  const card = read('resources/js/components/settings/BackupEncryptionCard.jsx');
  for (const label of [
    'Backup Encryption',
    'Encryption ON',
    'Encryption OFF — backups are plain',
    'Recovery key — shown only once',
    'I have saved the recovery key somewhere safe.',
    'Confirm & turn encryption ON',
    'cannot be opened by anyone',
    'does not encrypt the live database',
    '/api/backups/encryption/setup',
    '/api/backups/encryption/confirm',
    '/api/backups/encryption/disable',
    '/api/backups/encryption/change-password',
    '/api/backups/encryption/rotate-recovery',
  ]) assert.ok(card.includes(label), label);
});

test('backup encryption card in Settings Backup tab; restore secret gated on Backups page', () => {
  const page = read('resources/js/pages/Backups/Index.jsx');
  assert.ok(!page.includes('BackupEncryptionCard'), 'configuration moved to Settings');
  assert.ok(read('resources/js/components/settings/BackupScheduleSetting.jsx').includes('BackupEncryptionCard'));
  assert.ok(page.includes('Encrypted'));
  assert.ok(page.includes('backupToRestore.encrypted &&'));
  assert.ok(page.includes('Backup password or recovery key'));
  assert.ok(page.includes('encryption_secret: encryptionSecret || undefined'));
  assert.ok(page.includes('const filename = backup.filename;'));
});

test('settings Backup & System shows encryption status', () => {
  const dash = read('resources/js/pages/ServerDashboard.jsx');
  assert.ok(dash.includes('/api/backups/encryption'));
  assert.ok(dash.includes('Backup Encryption'));
  assert.ok(dash.includes('ON (AES-256-GCM)'));
  assert.ok(dash.includes('OFF — backups plain'));
});

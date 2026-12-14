// Regression (2026-12-14 full-suite run): `node --test server/tests/*`
// runs files in parallel, but several files hard-coded the same
// SERVER/STUB ports (3499/3498 history-sync vs inbox-supervisor,
// 3698 lid-send vs history-sync-sweep, 3401, 3441, 3453, 3454,
// 3599/3598). Cross-talk made inbox-supervisor + lid-send hang until
// killed (13+ min, promise never resolved) and can 401 logins against
// a neighbour's scratch DB. Every hard-coded test port must be unique
// across the suite; server-mode tests must also pin KAROBAR_TLS_PORT
// (default 3443 is the loyalty test's server port).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.mjs'));

test('hard-coded test ports are unique across server/tests', () => {
  const owners = new Map();
  const dupes = [];
  for (const file of files) {
    const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const ports = [
      ...src.matchAll(/const [A-Z_]*PORT[A-Z_]* = (\d+);/g),
      ...src.matchAll(/process\.env\.KAROBAR_(?:TLS|DISCOVERY)_PORT = '(\d+)';/g),
    ].map((m) => m[1]);
    for (const port of ports) {
      if (owners.has(port)) dupes.push(`${port}: ${owners.get(port)} + ${file}`);
      else owners.set(port, file);
    }
  }
  assert.deepEqual(dupes, []);
  assert.ok(owners.size > 50, `expected full port table, got ${owners.size}`);
});

test('server-mode tests pin a unique TLS port (not the 3443 default)', () => {
  const offenders = [];
  for (const file of files) {
    const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const enablesServerMode = /\/api\/server-mode'[^)]*enabled: true/.test(src)
      || /server_mode\s*=\s*1/.test(src);
    if (enablesServerMode && !/KAROBAR_TLS_PORT/.test(src)) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

// Regression: /batches crashed with "Cannot access 'z' before
// initialization" because useDirtyFormGuard referenced batchForm above
// its useState declaration (TDZ). Every guard's value/setValue must be
// declared before the guard call in the same file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function jsxFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return jsxFiles(p);
    return e.name.endsWith('.jsx') ? [p] : [];
  });
}

test('useDirtyFormGuard value is declared before the guard call (no TDZ)', () => {
  const offenders = [];
  for (const file of jsxFiles(path.join(root, 'resources/js'))) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/useDirtyFormGuard\(\{/g)) {
      const block = src.slice(m.index, m.index + 800);
      const vm = block.match(/value:\s*([A-Za-z_$][\w$]*)/);
      if (!vm) continue;
      const before = src.slice(0, m.index);
      const declared = new RegExp(
        `(?:const|let|var)\\s*(?:\\[\\s*)?${vm[1]}\\b`
      ).test(before);
      if (!declared) {
        offenders.push(`${path.relative(root, file)} value=${vm[1]}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

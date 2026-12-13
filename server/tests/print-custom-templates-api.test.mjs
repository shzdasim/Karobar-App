// Custom print templates API (2026-12-13 print popup redesign):
// CRUD over HTTP, duplicate via POST copy, selecting a custom template
// as the thermal default via Settings, loud 422s, delete resetting a
// dangling default, preview + share print-url accepting the custom id.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3433;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `print-custom-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let bearer;

async function api(pathname, { method = 'GET', body = null, auth = true } = {}) {
  const headers = {};
  if (auth) headers.Authorization = `Bearer ${bearer}`;
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: resp.status, json, text };
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const json = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(json));
  bearer = json.token;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('CRUD: create/list/update/duplicate/delete custom templates', async () => {
  const empty = await api('/api/print-templates');
  assert.equal(empty.status, 200, JSON.stringify(empty.json));
  assert.deepEqual(empty.json.templates, []);
  assert.ok(empty.json.builtins.includes('detailed'));

  const created = await api('/api/print-templates', {
    method: 'POST',
    body: {
      name: 'Counter Fast', base: 'detailed',
      options: { headerStyle: 'band', showCustomer: false, footerNote: 'Get well soon' },
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.id, 'custom:counter-fast');
  assert.equal(created.json.options.showCustomer, false);
  assert.equal(created.json.options.showCode, true); // detailed default filled

  const updated = await api('/api/print-templates/custom%3Acounter-fast', {
    method: 'PUT',
    body: { name: 'Counter Fast v2', base: 'bold', options: { density: 'bold', showTax: false } },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));
  assert.equal(updated.json.id, 'custom:counter-fast'); // id kept
  assert.equal(updated.json.base, 'bold');
  assert.equal(updated.json.options.showTax, false);

  // Duplicate = POST a copy (copy_of, and POST of the full def).
  const dup1 = await api('/api/print-templates', {
    method: 'POST', body: { copy_of: 'custom:counter-fast' },
  });
  assert.equal(dup1.status, 201, JSON.stringify(dup1.json));
  assert.notEqual(dup1.json.id, 'custom:counter-fast');
  assert.match(dup1.json.name, /copy/);
  const dup2 = await api('/api/print-templates', { method: 'POST', body: created.json });
  assert.equal(dup2.status, 201, JSON.stringify(dup2.json));
  assert.notEqual(dup2.json.id, 'custom:counter-fast');

  const list = await api('/api/print-templates');
  assert.equal(list.json.templates.length, 3);

  const missing = await api('/api/print-templates/custom%3Anope', { method: 'DELETE' });
  assert.equal(missing.status, 404);
  const del = await api(`/api/print-templates/${encodeURIComponent(dup1.json.id)}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal(del.json.ok, true);
});

test('validation: bad defs and unknown copy_of are 422; unauthenticated is 401', async () => {
  const bad = await api('/api/print-templates', {
    method: 'POST', body: { name: 'X', base: 'fancy' },
  });
  assert.equal(bad.status, 422);
  assert.ok(bad.json.errors.base);
  const badOpt = await api('/api/print-templates', {
    method: 'POST', body: { name: 'X', base: 'standard', options: { headerStyle: 'neon' } },
  });
  assert.equal(badOpt.status, 422);
  assert.ok(badOpt.json.errors['options.headerStyle']);
  const badCopy = await api('/api/print-templates', {
    method: 'POST', body: { copy_of: 'custom:ghost' },
  });
  assert.equal(badCopy.status, 422);
  const noAuth = await api('/api/print-templates', { auth: false });
  assert.equal(noAuth.status, 401);
});

test('settings: custom id selectable as default, unknown custom is loud 422', async () => {
  const ok = await api('/api/settings', {
    method: 'POST', body: { thermal_template: 'custom:counter-fast' },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.thermal_template, 'custom:counter-fast');

  const bad = await api('/api/settings', {
    method: 'POST', body: { thermal_template: 'custom:ghost' },
  });
  assert.equal(bad.status, 422, JSON.stringify(bad.json));
  assert.ok(bad.json.errors.thermal_template);

  const badList = await api('/api/settings', {
    method: 'POST', body: { print_custom_templates_json: '[{"id":"custom:x"}]' },
  });
  assert.equal(badList.status, 422, JSON.stringify(badList.json));
});

test('preview + print-url accept the custom id; delete resets the default', async () => {
  // Signed preview URL minted for the custom template path.
  const mint2 = await api(`/print/preview-url?path=${encodeURIComponent('/print/thermal-preview/custom:counter-fast')}`);
  assert.equal(mint2.status, 200, JSON.stringify(mint2.json));
  const preview = await fetch(`http://127.0.0.1:${SERVER_PORT}${mint2.json.url}`);
  const html = await preview.text();
  assert.equal(preview.status, 200, html.slice(0, 200));
  assert.match(html, /karobar-template" content="custom:counter-fast"/);
  assert.match(html, /print-color-adjust:exact/);

  // Share print-url carries the custom template through.
  const cust = await api('/api/customers', {
    method: 'POST', body: { name: 'TEST PRINT CUST', phone: '03001112223' },
  });
  assert.ok([200, 201].includes(cust.status), JSON.stringify(cust.json));
  const custId = cust.json.id || cust.json.data?.id;
  const printUrl = await api(
    `/api/share/print-url?type=customer_ledger&customer_id=${custId}&paper=thermal&template=custom%3Acounter-fast`);
  assert.equal(printUrl.status, 200, JSON.stringify(printUrl.json));
  assert.equal(printUrl.json.template, 'custom:counter-fast');
  const badPrintUrl = await api(
    `/api/share/print-url?type=customer_ledger&customer_id=${custId}&template=custom%3Aghost`);
  assert.equal(badPrintUrl.status, 422, JSON.stringify(badPrintUrl.json));

  // Deleting the selected default resets it to the base design.
  const del = await api('/api/print-templates/custom%3Acounter-fast', { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.deepEqual(del.json.reset_defaults, ['thermal_template']);
  const settings = await api('/api/settings');
  assert.equal(settings.json.thermal_template, 'bold'); // base after PUT
});

// --- P0 enum + hardening (2026-12-13): the gallery dropdown values are
// imported from the frontend utils, so a frontend/backend enum drift
// fails here instead of 422ing in the shop.
import {
  TEMPLATE_OPTION_SELECTS, CUSTOM_OPTION_DEFAULTS, defaultOptionsForBase,
  BUILTIN_TEMPLATES as FRONTEND_BUILTINS,
} from '../../resources/js/utils/printTemplates.js';

test('round-trip: EVERY frontend dropdown value saves, reloads, edits, re-saves', async () => {
  assert.ok(TEMPLATE_OPTION_SELECTS.length >= 4);
  for (const [key, , values] of TEMPLATE_OPTION_SELECTS) {
    assert.ok(values.length >= 2, key);
    for (const [value] of values) {
      const options = { ...defaultOptionsForBase('standard'), [key]: value };
      const created = await api('/api/print-templates', {
        method: 'POST',
        body: { name: `RT ${key} ${value}`, base: 'standard', options },
      });
      assert.equal(created.status, 201, `${key}=${value}: ${JSON.stringify(created.json)}`);
      assert.equal(created.json.options[key], value);
      // Reload from the list endpoint (what the gallery/popup read).
      const list1 = await api('/api/print-templates');
      const reloaded = list1.json.templates.find((t) => t.id === created.json.id);
      assert.ok(reloaded, `${key}=${value} missing after reload`);
      assert.deepEqual(reloaded.options, options);
      // Edit (rename + footer) keeping the dropdown value, save again.
      const edited = await api(`/api/print-templates/${encodeURIComponent(created.json.id)}`, {
        method: 'PUT',
        body: {
          name: `RT ${key} ${value} v2`, base: 'standard',
          options: { ...reloaded.options, footerNote: 'Edited' },
        },
      });
      assert.equal(edited.status, 200, `${key}=${value} edit: ${JSON.stringify(edited.json)}`);
      assert.equal(edited.json.options[key], value);
      const list2 = await api('/api/print-templates');
      const reloaded2 = list2.json.templates.find((t) => t.id === created.json.id);
      assert.equal(reloaded2.name, `RT ${key} ${value} v2`);
      assert.equal(reloaded2.options[key], value);
      assert.equal(reloaded2.options.footerNote, 'Edited');
      const del = await api(`/api/print-templates/${encodeURIComponent(created.json.id)}`,
        { method: 'DELETE' });
      assert.equal(del.status, 200, JSON.stringify(del.json));
    }
  }
});

test('defaults: CUSTOM_OPTION_DEFAULTS and every base default are accepted', async () => {
  const std = await api('/api/print-templates', {
    method: 'POST',
    body: { name: 'RT defaults', base: 'classic', options: { ...CUSTOM_OPTION_DEFAULTS } },
  });
  assert.equal(std.status, 201, JSON.stringify(std.json));
  assert.deepEqual(std.json.options, CUSTOM_OPTION_DEFAULTS);
  await api(`/api/print-templates/${encodeURIComponent(std.json.id)}`, { method: 'DELETE' });

  for (const { id: base } of FRONTEND_BUILTINS) {
    const created = await api('/api/print-templates', {
      method: 'POST',
      body: { name: `RT base ${base}`, base, options: defaultOptionsForBase(base) },
    });
    assert.equal(created.status, 201, `${base}: ${JSON.stringify(created.json)}`);
    assert.deepEqual(created.json.options, defaultOptionsForBase(base));
    const del = await api(`/api/print-templates/${encodeURIComponent(created.json.id)}`,
      { method: 'DELETE' });
    assert.equal(del.status, 200, JSON.stringify(del.json));
  }
});

test('hardening: strict schema, builtin protection, oversized payload', async () => {
  const cases = [
    // [body, expected error field]
    [{ name: 'X', base: 'standard', sparkle: true }, 'sparkle'], // unknown top-level
    [{ name: 'X', base: 'standard', options: { headerStyle: 'centered' } }, 'options.headerStyle'],
    [{ name: 'X', base: 'standard', options: { detailLevel: 'detailed' } }, 'options.detailLevel'],
    [{ name: 'X', base: 'standard', options: { fontSize: 'normal' } }, 'options.fontSize'],
    [{ name: 'X', base: 'standard', options: { density: 'roomy' } }, 'options.density'],
    [{ name: 42, base: 'standard' }, 'name'],
    [{ name: 'X', base: 42 }, 'base'],
    [{ name: 'X', base: 'standard', options: [] }, 'options'],
    [{ name: 'X', base: 'standard', options: 'fast' }, 'options'],
    [{ name: 'X', base: 'standard', options: { footerNote: 42 } }, 'options.footerNote'],
    [{ name: 'X', base: 'standard', options: { showLogo: 'yes' } }, 'options.showLogo'],
    [{ copy_of: 42 }, 'copy_of'],
    [{ copy_of: 'standard', sparkle: true }, 'sparkle'],
  ];
  for (const [body, field] of cases) {
    const r = await api('/api/print-templates', { method: 'POST', body });
    assert.equal(r.status, 422, `${field}: ${JSON.stringify(r.json)}`);
    assert.ok(r.json.errors?.[field], `${field}: ${JSON.stringify(r.json)}`);
  }
  // Non-object body (array reaches the route; primitives are refused
  // by the JSON parser before routing).
  const arr = await api('/api/print-templates', { method: 'POST', body: [{ name: 'X' }] });
  assert.equal(arr.status, 422, JSON.stringify(arr.json));
  assert.ok(arr.json.errors?.body);
  const arrPut = await api('/api/print-templates/custom%3Anope', { method: 'PUT', body: [] });
  assert.equal(arrPut.status, 422, JSON.stringify(arrPut.json));

  // Built-ins are protected on every verb; clone (copy_of) still works.
  for (const builtin of ['standard', 'detailed', 'bold']) {
    const put = await api(`/api/print-templates/${builtin}`, {
      method: 'PUT', body: { name: 'Hacked', base: 'standard', options: {} },
    });
    assert.equal(put.status, 403, `PUT ${builtin}: ${JSON.stringify(put.json)}`);
    const del = await api(`/api/print-templates/${builtin}`, { method: 'DELETE' });
    assert.equal(del.status, 403, `DELETE ${builtin}: ${JSON.stringify(del.json)}`);
    const post = await api('/api/print-templates', {
      method: 'POST', body: { id: builtin, name: 'Hacked', base: 'standard' },
    });
    assert.equal(post.status, 403, `POST id=${builtin}: ${JSON.stringify(post.json)}`);
  }
  const clone = await api('/api/print-templates', {
    method: 'POST', body: { copy_of: 'detailed' },
  });
  assert.equal(clone.status, 201, JSON.stringify(clone.json));
  assert.equal(clone.json.base, 'detailed');
  assert.deepEqual(clone.json.options, defaultOptionsForBase('detailed'));
  await api(`/api/print-templates/${encodeURIComponent(clone.json.id)}`, { method: 'DELETE' });

  // PUT is equally strict on an existing custom template.
  const victim = await api('/api/print-templates', {
    method: 'POST', body: { name: 'RT victim', base: 'standard' },
  });
  assert.equal(victim.status, 201, JSON.stringify(victim.json));
  const badPut = await api(`/api/print-templates/${encodeURIComponent(victim.json.id)}`, {
    method: 'PUT', body: { name: 'RT victim', base: 'standard', sparkle: true },
  });
  assert.equal(badPut.status, 422, JSON.stringify(badPut.json));
  assert.ok(badPut.json.errors?.sparkle);
  await api(`/api/print-templates/${encodeURIComponent(victim.json.id)}`, { method: 'DELETE' });

  // Oversized payload (~32KB cap) is 413, on create and update alike.
  const big = {
    name: 'Big', base: 'standard',
    options: { footerNote: 'x'.repeat(40 * 1024) },
  };
  const bigPost = await api('/api/print-templates', { method: 'POST', body: big });
  assert.equal(bigPost.status, 413, JSON.stringify(bigPost.json).slice(0, 200));
  const bigPut = await api('/api/print-templates/custom%3Anope', { method: 'PUT', body: big });
  assert.equal(bigPut.status, 413, JSON.stringify(bigPut.json).slice(0, 200));
});

test('hardening: corrupted stored JSON still GETs 200, bad rows dropped', async () => {
  const beforeList = await api('/api/print-templates');
  assert.equal(beforeList.status, 200);
  const original = beforeList.json.templates;
  const { pool } = (await import('../src/db.js')).default;
  try {
    await pool.query(
      'UPDATE settings SET print_custom_templates_json = ? WHERE id = 1',
      ['{{{not json at all']);
    const corrupt = await api('/api/print-templates');
    assert.equal(corrupt.status, 200, JSON.stringify(corrupt.json));
    assert.deepEqual(corrupt.json.templates, []);

    await pool.query(
      'UPDATE settings SET print_custom_templates_json = ? WHERE id = 1',
      [JSON.stringify([
        { id: 'custom:survivor', name: 'Survivor', base: 'standard', options: { density: 'bold' } },
        { id: 'custom:bad-enum', name: 'Bad', base: 'standard', options: { density: 'compact' } },
        { junk: true },
      ])]);
    const mixed = await api('/api/print-templates');
    assert.equal(mixed.status, 200, JSON.stringify(mixed.json));
    assert.deepEqual(mixed.json.templates.map((t) => t.id), ['custom:survivor']);
    assert.equal(mixed.json.templates[0].options.density, 'bold');
  } finally {
    await pool.query(
      'UPDATE settings SET print_custom_templates_json = ? WHERE id = 1',
      [JSON.stringify(original)]);
  }
  const restored = await api('/api/print-templates');
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.json.templates.map((t) => t.id), original.map((t) => t.id));
});

test('hardening: 50-template cap is enforced', async () => {
  const start = await api('/api/print-templates');
  const existing = start.json.templates.length;
  const createdIds = [];
  try {
    for (let i = existing; i < 50; i += 1) {
      const r = await api('/api/print-templates', {
        method: 'POST', body: { name: `RT fill ${i}`, base: 'standard' },
      });
      assert.equal(r.status, 201, `fill ${i}: ${JSON.stringify(r.json)}`);
      createdIds.push(r.json.id);
    }
    const over = await api('/api/print-templates', {
      method: 'POST', body: { name: 'RT one too many', base: 'standard' },
    });
    assert.equal(over.status, 422, JSON.stringify(over.json));
    assert.ok(over.json.errors?.templates);
  } finally {
    for (const id of createdIds) {
      await api(`/api/print-templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }
  }
  const end = await api('/api/print-templates');
  assert.equal(end.json.templates.length, existing);
});

test('builder: sections/blocks/dimensions API round-trip + unsaved preview', async () => {
  const options = {
    alignment: 'left', showThankYou: true, thankYouText: 'Shukriya',
    sections: [{ id: 'header', type: 'section' }, { id: 'promo', type: 'text', text: 'Eid Sale', align: 'center' },
      { id: 'items', type: 'section' }, { id: 'totals', type: 'section' }, { id: 'footer', type: 'section' }],
    dimensions: { paperPreset: '76', paperWidthMm: 76, paperHeightMm: 0, contentWidthMm: 66, leftOffsetMm: 1 },
  };
  const created = await api('/api/print-templates', {
    method: 'POST', body: { name: 'RT Builder', base: 'standard', options },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.options.dimensions.paperWidthMm, 76);
  assert.equal(created.json.options.sections[1].text, 'Eid Sale');
  const list = await api('/api/print-templates');
  const found = list.json.templates.find((t) => t.id === created.json.id);
  assert.deepEqual(found.options.sections, created.json.options.sections);
  // Unsaved live preview (builder): template_def renders before saving.
  const def = encodeURIComponent(JSON.stringify({ name: 'Unsaved', base: 'standard', options }));
  const mint = await api(`/print/preview-url?path=${encodeURIComponent(`/print/thermal-preview/standard?template_def=${def}`)}`);
  assert.equal(mint.status, 200, JSON.stringify(mint.json));
  const preview = await fetch(`http://127.0.0.1:${SERVER_PORT}${mint.json.url}`);
  const html = await preview.text();
  assert.equal(preview.status, 200);
  assert.ok(html.includes('Eid Sale') && html.includes('width:66mm'), 'live preview = print HTML');
  await api(`/api/print-templates/${encodeURIComponent(created.json.id)}`, { method: 'DELETE' });
});

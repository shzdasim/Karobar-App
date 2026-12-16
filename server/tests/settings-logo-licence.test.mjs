// Settings logo + licence (2026-12-16, Malik): logo upload appeared
// to do nothing — multipart mirrors the file to req.body.logo while
// the column is logo_path (ignored), and GET/POST /api/settings never
// returned logo_url so the UI cleared the preview on save/reload.
// Licence field duplicated in General vs Sale/POS retail+wholesale:
// General field removed (frontend), retail/wholesale must persist.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3497;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `settings-logo-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratch, 'storage');
process.env.KAROBAR_UPLOAD_DIR = path.join(scratch, 'storage', 'uploads');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratch, 'karobar.sqlite');
process.env.PORT = String(PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';

let server; let token;
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
  + '0000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');

before(async () => {
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env: process.env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env: process.env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/system/version`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  const r = await fetch(`http://127.0.0.1:${PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  token = (await r.json()).token;
  assert.ok(token);
});
after(async () => { server?.close?.(); fs.rmSync(scratch, { recursive: true, force: true }); });

async function postSettings(fields, file) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append('logo', new Blob([PNG], { type: 'image/png' }), 'shop-logo.png');
  const r = await fetch(`http://127.0.0.1:${PORT}/api/settings`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd,
  });
  return { status: r.status, json: await r.json() };
}
async function getSettings() {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/settings`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: r.status, json: await r.json() };
}

test('logo upload saves, returns logo_url, persists on reload, file serves', async () => {
  const saved = await postSettings({
    store_name: 'City Pharmacy',
    retail_license_number: 'RET-111',
    wholesale_license_number: 'WHO-222',
  }, true);
  assert.equal(saved.status, 200, JSON.stringify(saved.json).slice(0, 300));
  assert.ok(saved.json.logo_path?.startsWith('uploads/'), saved.json.logo_path);
  assert.ok(saved.json.logo_url?.includes('/storage/uploads/'), saved.json.logo_url);

  const reloaded = await getSettings();
  assert.equal(reloaded.json.logo_path, saved.json.logo_path);
  assert.ok(reloaded.json.logo_url, 'logo_url must survive reload');
  assert.equal(reloaded.json.retail_license_number, 'RET-111');
  assert.equal(reloaded.json.wholesale_license_number, 'WHO-222');

  const img = await fetch(`http://127.0.0.1:${PORT}${reloaded.json.logo_url}`);
  assert.equal(img.status, 200);
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(PNG));
});

test('licence edit persists; remove_logo clears; stray logo_path refused', async () => {
  const edited = await postSettings({ retail_license_number: 'RET-999', wholesale_license_number: '' });
  assert.equal(edited.json.retail_license_number, 'RET-999');
  assert.equal(edited.json.wholesale_license_number, '');
  assert.ok(edited.json.logo_url, 'logo untouched by licence-only save');

  const stray = await postSettings({ logo_path: '../../etc/passwd' });
  assert.ok(stray.json.logo_path?.startsWith('uploads/'), 'stray path must not replace logo');

  const removed = await postSettings({ remove_logo: '1' });
  assert.equal(removed.json.logo_path, null);
  assert.equal(removed.json.logo_url, null);
  assert.equal((await getSettings()).json.logo_url, null);
});

test('frontend: no General licence duplicate; branding + packaging', () => {
  const general = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/components/settings/GeneralSetting.jsx'), 'utf8');
  assert.ok(!general.includes('setting-licence'), 'General licence field removed');
  assert.ok(!general.includes('name="license_number"'));
  const sale = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/components/settings/SaleSystemSetting.jsx'), 'utf8');
  assert.match(sale, /retail_license_number/);
  assert.match(sale, /wholesale_license_number/);
  // Desktop branding = Karobar-App; City logo only Online Orders/settings.
  const cityYml = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.city.yml'), 'utf8');
  assert.ok(!cityYml.includes('city-pharmacy-icon'), 'installer icon back to Karobar');
  assert.match(cityYml, /icon: DATA\/karobar-app\.png/);
  const baseYml = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
  assert.match(baseYml, /public\/city-pharmacy-logo\.png/, 'city logo packaged');
  const sidebar = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/components/sidebar-templates/ClassicSidebar.jsx'), 'utf8');
  assert.ok(!sidebar.includes('city-pharmacy-logo'));
  const online = fs.readFileSync(path.join(REPO_ROOT, 'resources/js/pages/CustomerApp/OnlineOrders.jsx'), 'utf8');
  assert.match(online, /\/city-pharmacy-logo\.png/);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'public/city-pharmacy-logo.png')));
});

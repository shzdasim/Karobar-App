// Prescription uploader API (2026-12-13): staged upload on create,
// attach, direct upload on show, list with signed URLs, delete, type
// validation (magic bytes), WhatsApp source tagging, orphan sweep.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3437;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `rx-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_UPLOAD_DIR = path.join(scratchDir, 'storage', 'uploads');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let bearer;
let invoiceId;

// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

async function api(pathname, { method = 'GET', body = null, auth = true } = {}) {
  const headers = {};
  if (auth) headers.Authorization = `Bearer ${bearer}`;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: resp.status, json, text };
}
function uploadForm(buf, name, type, extra = {}) {
  const form = new FormData();
  form.append('prescription', new Blob([buf], { type }), name);
  for (const [k, v] of Object.entries(extra)) form.append(k, String(v));
  return form;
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
  // Minimal invoice row to attach to (full create flow is covered elsewhere).
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(process.env.SQLITE_PATH);
  let cust = db.prepare('SELECT id FROM customers LIMIT 1').get();
  if (!cust) {
    const c = db.prepare("INSERT INTO customers (name) VALUES ('Rx Test Customer')").run();
    cust = { id: Number(c.lastInsertRowid) };
  }
  const ins = db.prepare(
    `INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total, total_receive, sale_type)
     VALUES (?, 'SI-RXTEST', '2026-12-13', 100, 100, 100, 'retail')`).run(cust.id);
  invoiceId = Number(ins.lastInsertRowid);
  db.close();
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

test('stage -> attach -> list with signed url -> file served', async () => {
  const staged = await api('/api/sale-invoices/prescriptions/stage', {
    method: 'POST', body: uploadForm(PNG, 'rx.png', 'image/png', { source: 'whatsapp', whatsapp_message_id: 42 }),
  });
  assert.equal(staged.status, 201, JSON.stringify(staged.json));
  const rx = staged.json.prescription;
  assert.equal(rx.source, 'whatsapp');
  assert.equal(rx.whatsapp_message_id, 42);
  assert.equal(rx.sale_invoice_id, null);
  assert.ok(rx.url.includes('/storage/prescriptions/'), rx.url);

  const attached = await api(`/api/sale-invoices/${invoiceId}/prescriptions/attach`, {
    method: 'POST', body: { prescription_upload_ids: [rx.id] },
  });
  assert.equal(attached.status, 200, JSON.stringify(attached.json));
  assert.equal(attached.json.attached, 1);
  assert.equal(attached.json.prescriptions.length, 1);
  assert.equal(attached.json.prescriptions[0].uploaded_by_name, 'Admin User');

  // Signed URL serves the bytes without a bearer token.
  const fileResp = await fetch(`http://127.0.0.1:${SERVER_PORT}${attached.json.prescriptions[0].url}`);
  assert.equal(fileResp.status, 200);
  const bytes = Buffer.from(await fileResp.arrayBuffer());
  assert.ok(bytes.equals(PNG));
});

test('direct upload PDF on show page + delete', async () => {
  const up = await api(`/api/sale-invoices/${invoiceId}/prescriptions`, {
    method: 'POST', body: uploadForm(PDF, 'doctor-rx.pdf', 'application/pdf'),
  });
  assert.equal(up.status, 201, JSON.stringify(up.json));
  assert.equal(up.json.prescription.is_pdf, true);
  assert.equal(up.json.prescription.sale_invoice_id, invoiceId);

  const list = await api(`/api/sale-invoices/${invoiceId}/prescriptions`);
  assert.equal(list.json.prescriptions.length, 2);

  const del = await api(`/api/sale-invoices/${invoiceId}/prescriptions/${up.json.prescription.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  const after2 = await api(`/api/sale-invoices/${invoiceId}/prescriptions`);
  assert.equal(after2.json.prescriptions.length, 1);
});

test('rejects non-image/pdf and spoofed content', async () => {
  const exe = await api('/api/sale-invoices/prescriptions/stage', {
    method: 'POST', body: uploadForm(Buffer.from('MZ....'), 'rx.exe', 'application/octet-stream'),
  });
  assert.equal(exe.status, 422, JSON.stringify(exe.json));
  const spoof = await api('/api/sale-invoices/prescriptions/stage', {
    method: 'POST', body: uploadForm(Buffer.from('not a png at all'), 'rx.png', 'image/png'),
  });
  assert.equal(spoof.status, 422, JSON.stringify(spoof.json));
  const noFile = await api('/api/sale-invoices/prescriptions/stage', { method: 'POST', body: new FormData() });
  assert.equal(noFile.status, 422);
});

test('staged delete own + orphan sweep removes stale staged', async () => {
  const staged = await api('/api/sale-invoices/prescriptions/stage', {
    method: 'POST', body: uploadForm(PNG, 'abandoned.png', 'image/png'),
  });
  assert.equal(staged.status, 201);
  const id = staged.json.prescription.id;
  // Age it past the TTL; next list call sweeps row + file.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(process.env.SQLITE_PATH);
  db.prepare("UPDATE sale_invoice_prescriptions SET created_at = datetime('now','-2 days') WHERE id = ?").run(id);
  const row = db.prepare('SELECT stored_path FROM sale_invoice_prescriptions WHERE id = ?').get(id);
  db.close();
  const filePath = path.join(process.env.KAROBAR_STORAGE_DIR, row.stored_path);
  assert.ok(fs.existsSync(filePath));
  await api(`/api/sale-invoices/${invoiceId}/prescriptions`);
  assert.ok(!fs.existsSync(filePath), 'stale staged file swept');
  const del = await api(`/api/sale-invoices/prescriptions/staged/${id}`, { method: 'DELETE' });
  assert.equal(del.status, 404);
});

test('unauthenticated + unknown invoice refused', async () => {
  const noAuth = await api(`/api/sale-invoices/${invoiceId}/prescriptions`, { auth: false });
  assert.equal(noAuth.status, 401);
  const missing = await api('/api/sale-invoices/999999/prescriptions');
  assert.equal(missing.status, 404);
});

// Prescriptions report API (2026-12-13): attached prescriptions only,
// drug filter exactness (product_id vs name search vs controlled-only,
// same-line semantics), patient/doctor/customer/invoice/date/source/
// file-type filters, pagination, CSV export, 401/403.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3439;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `rxrep-${process.pid}-`));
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
let noPermBearer;
const ids = {};

async function api(pathname, { auth = true, token = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (auth) headers.Authorization = `Bearer ${bearer}`;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { headers });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: resp.status, json, text, headers: resp.headers };
}
const report = (qs = '') => api(`/api/reports/prescriptions${qs ? `?${qs}` : ''}`);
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

  // First report call creates sale_invoice_prescriptions (ensure table).
  const warm = await report();
  assert.equal(warm.status, 200, JSON.stringify(warm.json));
  assert.equal(warm.json.total, 0);

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(process.env.SQLITE_PATH);
  const ins = (sql, ...args) => Number(db.prepare(sql).run(...args).lastInsertRowid);
  const adminId = db.prepare("SELECT id FROM users WHERE email = 'admin@example.com'").get().id;

  const catId = ins("INSERT INTO categories (name) VALUES ('Rx Report Cat')");
  const brandId = ins("INSERT INTO brands (name) VALUES ('Rx Report Brand')");
  const product = (code, name, narcotic, schedule) => ins(
    `INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price,
       pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode,
       narcotic, drug_schedule)
     VALUES (?, ?, 10, 1000, 100, 150, 10, 15, ?, ?, ?, ?, ?)`,
    code, name, catId, brandId, `BC-${code}`, narcotic, schedule);
  ids.alp = product('RXREP-ALP', 'ALP 5MG', 'yes', 'narcotic');        // controlled
  ids.alpha = product('RXREP-ALPHA', 'ALPHA SYRUP', 'no', 'otc');      // q=alp decoy
  ids.panadol = product('RXREP-PAN', 'PANADOL 500MG', 'no', 'otc');
  ids.lexotan = product('RXREP-LEX', 'LEXOTAN 3MG', 'no', 'schedule_h'); // Rx, NOT controlled

  ids.custAhmed = ins("INSERT INTO customers (name) VALUES ('Ahmed Khan RxRep')");
  ids.custBilal = ins("INSERT INTO customers (name) VALUES ('Bilal Ahmed RxRep')");

  const invoice = (posted, date, customerId, patient, doctor) => ins(
    `INSERT INTO sale_invoices (customer_id, posted_number, date, gross_amount, total,
       total_receive, sale_type, patient_name, doctor_name)
     VALUES (?, ?, ?, 100, 100, 100, 'retail', ?, ?)`,
    customerId, posted, date, patient, doctor);
  const item = (invId, productId, qty) => ins(
    `INSERT INTO sale_invoice_items (sale_invoice_id, product_id, pack_size, quantity, price, sub_total)
     VALUES (?, ?, 10, ?, 15, ?)`, invId, productId, qty, qty * 15);
  const rx = (invId, name, mime, source) => ins(
    `INSERT INTO sale_invoice_prescriptions
       (sale_invoice_id, original_name, stored_path, mime_type, size_bytes, source, uploaded_by, attached_at)
     VALUES (?, ?, ?, ?, 1234, ?, ?, CURRENT_TIMESTAMP)`,
    invId, name, `prescriptions/${name}`, mime, source, adminId);

  // Inv1: ALP on two batch lines (6+4) + PANADOL; whatsapp image.
  ids.inv1 = invoice('SI-RXREP-001', '2026-12-10', ids.custAhmed, 'Fatima Noor', 'Dr. Sara Malik');
  item(ids.inv1, ids.alp, 6); item(ids.inv1, ids.alp, 4); item(ids.inv1, ids.panadol, 20);
  ids.rx1 = rx(ids.inv1, 'rx1.png', 'image/png', 'whatsapp');
  // Inv2: ALPHA SYRUP only; upload PDF.
  ids.inv2 = invoice('SI-RXREP-002', '2026-12-11', ids.custBilal, 'Fatima Noor', 'Dr. Omar Farooq');
  item(ids.inv2, ids.alpha, 2);
  ids.rx2 = rx(ids.inv2, 'rx2.pdf', 'application/pdf', 'upload');
  // Inv3: PANADOL + Schedule-H LEXOTAN; upload image.
  ids.inv3 = invoice('SI-RXREP-003', '2026-12-12', ids.custAhmed, 'Hassan Ali', 'Dr. Sara Malik');
  item(ids.inv3, ids.panadol, 5); item(ids.inv3, ids.lexotan, 3);
  ids.rx3 = rx(ids.inv3, 'rx3.png', 'image/png', 'upload');
  // Inv4: ALP, TWO prescriptions attached (whatsapp PDF + upload image).
  ids.inv4 = invoice('SI-RXREP-004', '2026-12-12', ids.custBilal, 'Zainab Bibi', 'Dr. Omar Farooq');
  item(ids.inv4, ids.alp, 5);
  ids.rx4 = rx(ids.inv4, 'rx4.pdf', 'application/pdf', 'whatsapp');
  ids.rx5 = rx(ids.inv4, 'rx5.png', 'image/png', 'upload');
  // Staged (unattached) prescription: must NEVER appear in the report.
  ins(`INSERT INTO sale_invoice_prescriptions
         (sale_invoice_id, staged_by, original_name, stored_path, mime_type, size_bytes, source, uploaded_by)
       VALUES (NULL, ?, 'staged.png', 'prescriptions/staged.png', 'image/png', 10, 'upload', ?)`,
    adminId, adminId);

  // A signed-in user with no permissions, for the 403 check.
  const plainId = ins(
    "INSERT INTO users (name, email, password) VALUES ('No Perm', 'noperm-rxrep@example.com', 'x')");
  const plain = 'rxrep-plain-token';
  const tokenId = ins(
    `INSERT INTO personal_access_tokens (tokenable_type, tokenable_id, name, token, abilities, expires_at)
     VALUES ('App\\Models\\User', ?, 'api_token', ?, '["*"]', '2999-01-01 00:00:00')`,
    plainId, crypto.createHash('sha256').update(plain).digest('hex'));
  noPermBearer = `${tokenId}|${plain}`;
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

test('seed created the report.prescriptions permissions', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(process.env.SQLITE_PATH);
  const rows = db.prepare(
    "SELECT name FROM permissions WHERE name LIKE 'report.prescriptions.%' ORDER BY name").all();
  db.close();
  assert.deepEqual(rows.map((r) => r.name),
    ['report.prescriptions.export', 'report.prescriptions.view']);
});

test('unfiltered: attached only, summary counts, row shape, drug aggregation', async () => {
  const r = await report('per_page=100');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.total, 5); // staged row excluded
  assert.deepEqual(r.json.summary,
    { total: 5, whatsapp: 2, upload: 3, images: 3, pdfs: 2, controlled: 3 });
  assert.equal(r.json.data.length, 5);
  const row1 = r.json.data.find((d) => d.id === ids.rx1);
  assert.ok(row1.thumb_url.includes('/storage/prescriptions/rx1.png'), row1.thumb_url);
  assert.equal(row1.url, row1.thumb_url);
  assert.equal(row1.original_name, 'rx1.png');
  assert.equal(row1.display_name, "Fatima Noor's prescription");
  assert.equal(row1.download_name, "Fatima Noor's prescription.png");
  const row5 = r.json.data.find((d) => d.id === ids.rx5);
  assert.equal(row5.display_name, "Zainab Bibi's prescription 2");
  assert.equal(row1.mime_type, 'image/png');
  assert.equal(row1.size_bytes, 1234);
  assert.equal(row1.source, 'whatsapp');
  assert.equal(row1.uploaded_by_name, 'Admin User');
  assert.ok(row1.created_at);
  assert.equal(row1.invoice.id, ids.inv1);
  assert.equal(row1.invoice.posted_no, 'SI-RXREP-001');
  assert.equal(row1.invoice.date, '2026-12-10');
  assert.equal(row1.posted_no, 'SI-RXREP-001');
  assert.equal(row1.patient_name, 'Fatima Noor');
  assert.equal(row1.doctor_name, 'Dr. Sara Malik');
  assert.equal(row1.customer_name, 'Ahmed Khan RxRep');
  // No drug filter: all invoice drugs, ALP batch lines summed 6+4=10.
  const alp = row1.matched_drugs.find((d) => d.product_id === ids.alp);
  assert.deepEqual(alp, { product_id: ids.alp, name: 'ALP 5MG', qty: 10, controlled: true });
  assert.equal(row1.matched_drugs.length, 2);
  assert.equal(row1.matched_drugs_count, 2);
});

test('drug filter exact: product_id, q search, controlled_only same-line', async () => {
  const byId = await report(`product_id=${ids.alp}`);
  assert.equal(byId.json.total, 3); // inv1 + both inv4 prescriptions
  for (const row of byId.json.data) {
    assert.equal(row.matched_drugs.length, 1);
    assert.equal(row.matched_drugs[0].product_id, ids.alp);
    assert.equal(row.matched_drugs[0].controlled, true);
  }
  assert.deepEqual(byId.json.data.map((d) => d.matched_drugs[0].qty).sort((a, b) => a - b), [5, 5, 10]);

  const byQ = await report('q=alp');
  assert.equal(byQ.json.total, 4); // ALP invoices + ALPHA SYRUP invoice
  const byQExact = await report(`q=${encodeURIComponent('ALP 5MG')}`);
  assert.equal(byQExact.json.total, 3);
  const wildcard = await report(`q=${encodeURIComponent('%')}`);
  assert.equal(wildcard.json.total, 0); // % is literal, not a wildcard

  const controlled = await report('controlled_only=1');
  assert.equal(controlled.json.total, 3); // Schedule-H LEXOTAN invoice excluded
  assert.ok(controlled.json.data.every((d) => d.sale_invoice_id !== ids.inv3));
  // Same-line semantics: inv1 has PANADOL (not controlled) + ALP
  // (controlled) on different lines, so controlled+panadol matches nothing.
  const both = await report('controlled_only=1&q=panadol');
  assert.equal(both.json.total, 0);
  const alpControlled = await report(`controlled_only=true&product_id=${ids.alp}`);
  assert.equal(alpControlled.json.total, 3);
});

test('patient / doctor / customer / invoice / date / source / file_type filters', async () => {
  assert.equal((await report('patient=fatima')).json.total, 2);
  assert.equal((await report('patient=HASSAN')).json.total, 1);
  assert.equal((await report(`doctor=${encodeURIComponent('sara malik')}`)).json.total, 2);
  assert.equal((await report('customer=bilal')).json.total, 3); // inv2 + both inv4 prescriptions
  assert.equal((await report(`customer_id=${ids.custAhmed}`)).json.total, 2);
  assert.equal((await report('invoice_no=RXREP-003')).json.total, 1);
  assert.equal((await report(`invoice_no=${ids.inv2}`)).json.total, 1);
  assert.equal((await report('from=2026-12-11&to=2026-12-11')).json.total, 1);
  assert.equal((await report('from=2026-12-12')).json.total, 3);
  assert.equal((await report('to=2026-12-10')).json.total, 1);
  assert.equal((await report('source=whatsapp')).json.total, 2);
  assert.equal((await report('source=upload')).json.total, 3);
  assert.equal((await report('file_type=pdf')).json.total, 2);
  assert.equal((await report('file_type=image')).json.total, 3);
  // Combined: Fatima + whatsapp = inv1 only.
  assert.equal((await report('patient=fatima&source=whatsapp')).json.total, 1);
});

test('pagination: pages partition the set, per_page capped', async () => {
  const seen = [];
  for (const page of [1, 2, 3]) {
    const r = await report(`per_page=2&page=${page}`);
    assert.equal(r.json.total, 5);
    assert.equal(r.json.page, page);
    assert.equal(r.json.per_page, 2);
    assert.equal(r.json.last_page, 3);
    seen.push(...r.json.data.map((d) => d.id));
  }
  assert.equal(seen.length, 5);
  assert.equal(new Set(seen).size, 5);
  const capped = await report('per_page=500');
  assert.equal(capped.json.per_page, 100);
  assert.equal(capped.json.data.length, 5);
});

test('CSV export honours filters', async () => {
  const all = await api('/api/reports/prescriptions/export.csv');
  assert.equal(all.status, 200);
  assert.match(all.headers.get('content-type'), /text\/csv/);
  assert.match(all.headers.get('content-disposition'), /prescriptions-report\.csv/);
  const lines = all.text.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines.length, 6); // header + 5
  assert.ok(lines[0].startsWith('Prescription ID,Invoice No,'));
  assert.ok(all.text.includes('SI-RXREP-001'));
  assert.ok(all.text.includes('ALP 5MG x10 (controlled)'));

  const filtered = await api(`/api/reports/prescriptions/export.csv?product_id=${ids.alp}`);
  assert.equal(filtered.text.replace(/^\uFEFF/, '').trim().split('\r\n').length, 4); // header + 3
  assert.ok(!filtered.text.includes('ALPHA SYRUP'));
});

test('401 unauthenticated, 403 without permission', async () => {
  assert.equal((await api('/api/reports/prescriptions', { auth: false })).status, 401);
  assert.equal((await api('/api/reports/prescriptions/export.csv', { auth: false })).status, 401);
  assert.equal((await api('/api/reports/prescriptions', { token: noPermBearer })).status, 403);
  assert.equal((await api('/api/reports/prescriptions/export.csv', { token: noPermBearer })).status, 403);
});

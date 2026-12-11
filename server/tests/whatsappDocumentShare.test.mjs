// POST /api/share/whatsapp — drag-and-drop document sharing to WhatsApp
// (2026-12-11 test pass). The route itself predates drag-and-drop, but it
// had NO server test coverage at all; these tests pin the error paths the
// Playwright pass depends on, plus the happy path through a stub sidecar.
//
// Pattern follows server/tests/whatsapp-phase1.test.mjs: migrate + seed a
// scratch SQLite DB, stub sidecar, import the real server, log in as admin.
// Minimal fixture rows (customer + sale invoice) are inserted with the
// sqlite3 CLI after migrate, since seed creates no invoices.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3401;
const STUB_PORT = 3400;
const AGENT_KEY = 'wa-share-test-key-0123456789abcdef';
const TEST_RUN = `wa-share-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const AGENT_STORAGE = path.join(scratchDir, 'agent-storage');
process.env.KAROBAR_STORAGE_DIR = AGENT_STORAGE;
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

// Stub sidecar state — reset per test.
const stub = {
  server: null,
  sendCalls: [],
  failSend: null, // null | 'http500'
};

function stubHandler(req, res) {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers['x-api-key'] !== AGENT_KEY) {
    sendJson(401, { ok: false, message: 'Unauthorized' });
    return;
  }
  if (req.method === 'GET' && req.url === '/status') {
    return sendJson(200, {
      ok: true, status: 'connected', running: true,
      user: { phone: '923000000001', name: 'Test Shop' },
      qr_data_url: null, pairing_code: null, last_error: null,
      outbox_pending: 0, outbox_dead: 0,
    });
  }
  if (req.method === 'POST' && req.url === '/send-document') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (stub.failSend === 'http500') return sendJson(500, { ok: false, message: 'stub send failed' });
      let parsed = {};
      try { parsed = JSON.parse(body); } catch {}
      stub.sendCalls.push(parsed);
      sendJson(200, { ok: true, sent: true, message_id: `STUB-DOC-${Date.now()}-${stub.sendCalls.length}`, recipient: `${parsed.phone}@s.whatsapp.net` });
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/shutdown') return sendJson(200, { ok: true, stopped: true });
  if (req.method === 'POST' && req.url === '/restart') return sendJson(200, { ok: true, status: 'connected' });
  sendJson(404, { ok: false, message: 'Not found' });
}

let server;
let agent;
let bearer;

async function api(pathname, { method = 'GET', token = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, {
    method, headers, body: body !== null ? JSON.stringify(body) : undefined,
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json, headers: resp.headers };
}

async function waitFor(fn, { timeoutMs = 15000, label = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  // Fixture rows: one customer + one sale invoice with one line item.
  execFileSync('sqlite3', [SQLITE_PATH], {
    input: [
      `INSERT INTO customers (id, name, phone, email) VALUES (9001, 'Share Test Customer', '03001234567', 'sharetest@example.com');`,
      `INSERT INTO sale_invoices (id, user_id, customer_id, posted_number, date, gross_amount, total, total_receive) VALUES (9001, 1, 9001, 'SI-SHARE-9001', '2026-12-11', 1000, 1000, 0);`,
      `INSERT INTO sale_invoice_items (sale_invoice_id, product_id, pack_size, quantity, price, sub_total) VALUES (9001, 1, 10, 2, 500, 1000);`,
    ].join('\n'),
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  stub.server = http.createServer(stubHandler);
  await new Promise((r) => stub.server.listen(STUB_PORT, '127.0.0.1', r));

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
    return r.ok;
  }, { label: 'server version endpoint' });

  const login = await api('/api/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, `login must succeed, got ${login.status}: ${JSON.stringify(login.json)}`);
  bearer = login.json.token;
  assert.ok(bearer, 'login must return a bearer <redacted>');
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try {
    const { getApps, deleteApp } = await import('firebase-admin/app');
    for (const app of getApps()) {
      try { await deleteApp(app); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { stub.server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => stub.server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function resetStub() {
  stub.sendCalls = [];
  stub.failSend = null;
}

const share = (body) => api('/api/share/whatsapp', { method: 'POST', token: bearer, body });

test('unknown document type -> 422', async () => {
  resetStub();
  const r = await share({ type: 'bogus_type', message: 'x', phone: '923001234567' });
  assert.equal(r.status, 422);
  assert.match(JSON.stringify(r.json), /type is invalid/);
  assert.equal(stub.sendCalls.length, 0);
});

test('unknown sale invoice id -> 404, no send', async () => {
  resetStub();
  const r = await share({ type: 'sale_invoice', id: 999999999, message: 'x', phone: '923001234567' });
  assert.equal(r.status, 404);
  assert.equal(r.json.message, 'Not found');
  assert.equal(stub.sendCalls.length, 0);
});

test('unknown customer_ledger party -> 404, no send', async () => {
  resetStub();
  const r = await share({ type: 'customer_ledger', customer_id: 999999, message: 'x', phone: '923001234567' });
  assert.equal(r.status, 404);
  assert.equal(stub.sendCalls.length, 0);
});

test('missing message -> 422; oversized message (>5000 chars) -> 422', async () => {
  resetStub();
  const missing = await share({ type: 'sale_invoice', id: 9001, phone: '923001234567' });
  assert.equal(missing.status, 422);
  assert.match(JSON.stringify(missing.json), /message/);
  const big = await share({ type: 'sale_invoice', id: 9001, message: 'x'.repeat(5001), phone: '923001234567' });
  assert.equal(big.status, 422);
  assert.equal(stub.sendCalls.length, 0);
});

test('happy path sale_invoice -> 200 ok:true, stub gets a real PDF, outbound document row recorded', async () => {
  resetStub();
  const before = Number(dbq(`SELECT COUNT(*) FROM whatsapp_messages WHERE direction='outbound' AND message_type='document';`));
  const r = await share({ type: 'sale_invoice', id: 9001, message: 'Sale Invoice SI-SHARE-9001', phone: '923001234567', size: 'a4', template: 'standard' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.status, 'sent');
  assert.equal(stub.sendCalls.length, 1);
  const call = stub.sendCalls[0];
  assert.equal(call.phone, '923001234567');
  assert.match(call.filename, /^sale_invoice-/);
  assert.equal(call.caption, 'Sale Invoice SI-SHARE-9001');
  const pdf = Buffer.from(call.document_base64 || '', 'base64');
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.length > 1000, `PDF should be non-trivial, got ${pdf.length} bytes`);
  const after = Number(dbq(`SELECT COUNT(*) FROM whatsapp_messages WHERE direction='outbound' AND message_type='document' AND status='sent';`));
  assert.equal(after, before + 1);
  const lastBody = dbq(`SELECT body FROM whatsapp_messages WHERE direction='outbound' AND message_type='document' ORDER BY id DESC LIMIT 1;`);
  assert.equal(lastBody, 'Sale Invoice SI-SHARE-9001');
});

test('customer_ledger with queryParams (customer_id + date range) -> 200 ok:true', async () => {
  resetStub();
  const r = await share({ type: 'customer_ledger', customer_id: 9001, from: '2026-01-01', to: '2026-12-11', message: 'Customer Ledger', phone: '923001234567', size: 'a4', template: 'standard' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(stub.sendCalls.length, 1);
  assert.match(stub.sendCalls[0].filename, /^customer_ledger-/);
  const pdf = Buffer.from(stub.sendCalls[0].document_base64 || '', 'base64');
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});

test('sidecar send failure -> HTTP 200 with ok:false (contract the modal must handle) + failed row recorded', async () => {
  resetStub();
  stub.failSend = 'http500';
  const before = Number(dbq(`SELECT COUNT(*) FROM whatsapp_messages WHERE direction='outbound' AND message_type='document' AND status='failed';`));
  const r = await share({ type: 'sale_invoice', id: 9001, message: 'Sale Invoice SI-SHARE-9001', phone: '923001234567' });
  // Deliberate: the route does NOT map a failed sidecar send to a non-2xx.
  // Callers must check data.ok — the confirm modal does since 2026-12-11.
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  assert.match(String(r.json.message || ''), /stub send failed/);
  const after = Number(dbq(`SELECT COUNT(*) FROM whatsapp_messages WHERE direction='outbound' AND message_type='document' AND status='failed';`));
  assert.equal(after, before + 1);
});

test('API GET responses carry Cache-Control: no-store (no stale cached status/conversations)', async () => {
  const r = await api('/api/settings/whatsapp-agent/status', { token: bearer });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const c = await api('/api/whatsapp/conversations', { token: bearer });
  assert.equal(c.status, 200);
  assert.equal(c.headers.get('cache-control'), 'no-store');
});

test('sent PDF is stored locally: media fields on the row, file on disk, media route serves it', async () => {
  resetStub();
  const r = await share({ type: 'sale_invoice', id: 9001, message: 'Sale Invoice SI-SHARE-9001', phone: '923001234567', size: 'a4', template: 'standard' });
  assert.equal(r.json.ok, true);
  assert.match(stub.sendCalls[0].filename, /\.pdf$/);
  const row = dbq(`SELECT id||'|'||COALESCE(media_path,'NULL')||'|'||COALESCE(media_mime,'NULL')||'|'||COALESCE(media_name,'NULL')||'|'||COALESCE(media_size,'NULL') FROM whatsapp_messages WHERE direction='outbound' AND message_type='document' AND status='sent' ORDER BY id DESC LIMIT 1;`);
  const [id, mediaPath, mediaMime, mediaName, mediaSize] = row.split('|');
  assert.match(mediaPath, /^media\/\d{4}-\d{2}-\d{2}\/outbound-[^/]+\.pdf$/);
  assert.equal(mediaMime, 'application/pdf');
  assert.equal(mediaName, stub.sendCalls[0].filename);
  assert.ok(Number(mediaSize) > 1000);
  const onDisk = path.join(AGENT_STORAGE, 'app', 'whatsapp-agent', mediaPath);
  assert.equal(fs.readFileSync(onDisk).subarray(0, 5).toString(), '%PDF-');
  // The in-chat viewer path: authed media route returns the same PDF.
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/whatsapp/media/${id}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get('content-type'), 'application/pdf');
  const buf = Buffer.from(await resp.arrayBuffer());
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(buf.length, Number(mediaSize));
});

test('manual-format number (03xx) normalises, creates the contact so the thread exists', async () => {
  resetStub();
  const r = await share({ type: 'sale_invoice', id: 9001, message: 'Sale Invoice SI-SHARE-9001', phone: '0321-765 4321', size: 'a4', template: 'standard' });
  assert.equal(r.json.ok, true);
  assert.equal(stub.sendCalls[0].phone, '923217654321');
  assert.equal(r.json.normalized_phone, '923217654321');
  assert.equal(dbq(`SELECT COUNT(*) FROM whatsapp_contacts WHERE phone='923217654321';`), '1');
  const row = dbq(`SELECT phone||'|'||remote_jid||'|'||COALESCE(media_mime,'NULL') FROM whatsapp_messages WHERE direction='outbound' AND message_type='document' ORDER BY id DESC LIMIT 1;`);
  assert.equal(row, '923217654321|923217654321@s.whatsapp.net|application/pdf');
  const convs = await api('/api/whatsapp/conversations', { token: bearer });
  assert.ok((convs.json.data || []).some((c) => c.phone === '923217654321'), 'manual-number conversation listed');
});

// ---- Share PDF template (2026-12-11): the PDF must render with the
// template selected in Settings, as a proper document — never a raw
// database field dump (Malik: "this is the garbe you send").
function pdfText(buf) {
  const tmp = path.join(scratchDir, `pdf-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
  fs.writeFileSync(tmp, buf);
  try {
    return execFileSync('pdftotext', [tmp, '-'], { encoding: 'utf8' });
  } catch {
    return null; // pdftotext unavailable — byte-level asserts still run
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

async function sharePdf(params) {
  const qs = new URLSearchParams(params).toString();
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/share/pdf?${qs}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  return { status: resp.status, buf: Buffer.from(await resp.arrayBuffer()) };
}

test('share PDF honours Settings template selection; changing it changes the PDF', async () => {
  dbq(`UPDATE settings SET share_paper_size='a4', a4_template='bold', thermal_template='minimal', store_name='Template Test Pharmacy', address='1 Template Road', phone_number='0300-0000000' WHERE id=1;`);
  const meta = await api('/api/share/metadata?type=sale_invoice&id=9001', { token: bearer });
  assert.equal(meta.status, 200);
  assert.equal(meta.json.paper_size, 'a4');
  assert.equal(meta.json.pdf_template, 'bold', 'metadata must report the Settings-selected design');

  const bold = await sharePdf({ type: 'sale_invoice', id: 9001 });
  assert.equal(bold.status, 200);
  assert.equal(bold.buf.subarray(0, 5).toString(), '%PDF-');
  const text = pdfText(bold.buf);
  if (text !== null) {
    assert.match(text, /Template Test Pharmacy/);
    assert.match(text, /SALE INVOICE/);
    assert.match(text, /SI-SHARE-9001/);
    assert.match(text, /Share Test Customer/);
    assert.match(text, /Total/);
    // No raw database dump may reach a customer.
    for (const raw of ['user id', 'customer id', 'account id', 'posted number', 'gross amount', 'discount percentage', 'c name', 'Summary']) {
      assert.ok(!text.toLowerCase().includes(raw), `PDF must not contain raw field "${raw}"`);
    }
  }

  dbq(`UPDATE settings SET a4_template='minimal' WHERE id=1;`);
  const meta2 = await api('/api/share/metadata?type=sale_invoice&id=9001', { token: bearer });
  assert.equal(meta2.json.pdf_template, 'minimal');
  const minimal = await sharePdf({ type: 'sale_invoice', id: 9001 });
  assert.equal(minimal.status, 200);
  assert.ok(!minimal.buf.equals(bold.buf), 'changing the selected template must change the PDF');

  // Thermal paper selection picks the thermal template.
  dbq(`UPDATE settings SET share_paper_size='thermal' WHERE id=1;`);
  const meta3 = await api('/api/share/metadata?type=sale_invoice&id=9001', { token: bearer });
  assert.equal(meta3.json.paper_size, 'thermal');
  assert.equal(meta3.json.pdf_template, 'minimal', 'thermal paper must use thermal_template');
  dbq(`UPDATE settings SET share_paper_size='a4', a4_template='standard' WHERE id=1;`);
});

test('purchase_order, sale_return, purchase_return and ledgers render real documents', async () => {
  execFileSync('sqlite3', [SQLITE_PATH], {
    input: [
      `INSERT INTO suppliers (id, name, phone) VALUES (9001, 'Share Test Supplier', '03007654321');`,
      `INSERT INTO purchase_orders (id, number, date, supplier_id, status) VALUES (9001, 'PO-SHARE-9001', '2026-12-11', 9001, 'ordered');`,
      `INSERT INTO purchase_order_items (purchase_order_id, product_id, ordered_quantity, pack_size, unit_purchase_price) VALUES (9001, 1, 5, 10, 100);`,
      `INSERT INTO sale_returns (id, sale_invoice_id, user_id, customer_id, posted_number, date, gross_total, total, credited_amount) VALUES (9001, 9001, 1, 9001, 'SR-SHARE-9001', '2026-12-11', 500, 500, 500);`,
      `INSERT INTO sale_return_items (sale_return_id, product_id, unit_sale_quantity, unit_return_quantity, unit_sale_price, sub_total) VALUES (9001, 1, 2, 1, 500, 500);`,
      `INSERT INTO purchase_returns (id, supplier_id, posted_number, date, gross_total, total, credited_amount) VALUES (9001, 9001, 'PR-SHARE-9001', '2026-12-11', 300, 300, 300);`,
      `INSERT INTO purchase_return_items (purchase_return_id, product_id, pack_size, pack_purchased_quantity, return_pack_quantity, return_unit_quantity, pack_purchase_price, unit_purchase_price, sub_total) VALUES (9001, 1, 10, 1, 0, 3, 1000, 100, 300);`,
      `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_date, posted_number, invoice_total, total_received, balance_remaining, description, entry_type) VALUES (9001, 9001, '2026-12-11', 'SI-SHARE-9001', 1000, 0, 1000, 'Sale Invoice SI-SHARE-9001', 'invoice');`,
    ].join('\n'),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  for (const [type, params, expect] of [
    ['purchase_order', { type: 'purchase_order', id: 9001 }, /PURCHASE ORDER/],
    ['sale_return', { type: 'sale_return', id: 9001 }, /SALE RETURN/],
    ['purchase_return', { type: 'purchase_return', id: 9001 }, /PURCHASE RETURN/],
    ['customer_ledger', { type: 'customer_ledger', customer_id: 9001 }, /CUSTOMER LEDGER/],
    ['supplier_ledger', { type: 'supplier_ledger', supplier_id: 9001 }, /SUPPLIER LEDGER/],
  ]) {
    const r = await sharePdf(params);
    assert.equal(r.status, 200, `${type} share PDF status`);
    assert.equal(r.buf.subarray(0, 5).toString(), '%PDF-', `${type} must be a PDF`);
    assert.ok(r.buf.length > 1000, `${type} PDF non-trivial`);
    const text = pdfText(r.buf);
    if (text !== null) {
      assert.match(text, expect, `${type} title`);
      assert.ok(!text.toLowerCase().includes('user id'), `${type} no raw dump`);
    }
  }
  const ledger = await sharePdf({ type: 'customer_ledger', customer_id: 9001 });
  const ledgerText = pdfText(ledger.buf);
  if (ledgerText !== null) {
    assert.match(ledgerText, /SI-SHARE-9001/, 'ledger must carry entries, not just title+party');
    assert.match(ledgerText, /Closing balance/);
  }
});
